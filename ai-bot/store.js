'use strict';

/**
 * Память ИИ-бота: переписка рабочих чатов и его настройки.
 *
 * База своя, отдельная от базы сайта: бот не должен даже технически видеть
 * клиентов, заявки и паспорта — в его ответы попадает только то, что лежит здесь.
 */

const Database = require('better-sqlite3');

const THAI_MS = 7 * 60 * 60 * 1000;

function openStore(file) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY,
      title TEXT,
      type TEXT NOT NULL,
      morning INTEGER NOT NULL DEFAULT 0   -- присылать ли сюда ежедневную сетку
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      msg_id INTEGER,
      sent_at TEXT NOT NULL,               -- ISO, UTC
      author TEXT,
      text TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_once ON messages(chat_id, msg_id);
    CREATE INDEX IF NOT EXISTS idx_messages_time ON messages(chat_id, sent_at);
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      text, content='messages', content_rowid='id', tokenize='unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS messages_added AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
    END;
  `);

  // Чат, добавленный раньше этого деления, командным не считаем: сетку включат заново
  if (!db.prepare('PRAGMA table_info(chats)').all().some((c) => c.name === 'team')) {
    db.exec(`
      ALTER TABLE chats ADD COLUMN team INTEGER NOT NULL DEFAULT 0;   -- чат команды: здесь можно говорить о себестоимости
      ALTER TABLE chats ADD COLUMN post INTEGER NOT NULL DEFAULT 0;   -- публиковать ли сюда ежедневный курс для клиентов
      ALTER TABLE chats ADD COLUMN topic INTEGER;                     -- тема группы, в которую идёт этот курс
      UPDATE chats SET morning = 0;
    `);
  }

  const row = (r) => ({ at: r.sent_at, author: r.author, text: r.text });
  const clamp = (n, def, max) => Math.min(Math.max(Math.trunc(Number(n)) || def, 1), max);
  const marks = (ids) => ids.map(() => '?').join(', ');

  return {
    get: (key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null,
    set: (key, value) => {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
    },

    chats: () => db.prepare('SELECT * FROM chats ORDER BY rowid').all(),
    chat: (id) => db.prepare('SELECT * FROM chats WHERE id = ?').get(String(id)) || null,
    addChat: ({ id, title, type }) => {
      db.prepare(`INSERT INTO chats (id, title, type) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET title = excluded.title, type = excluded.type`).run(String(id), title || null, type);
    },
    removeChat: (id) => { db.prepare('DELETE FROM chats WHERE id = ?').run(String(id)); },
    setTeam: (id) => { db.prepare('UPDATE chats SET team = 1 WHERE id = ?').run(String(id)); },
    setPost: (id, on, topic = null) => { db.prepare('UPDATE chats SET post = ?, topic = ? WHERE id = ?').run(on ? 1 : 0, topic, String(id)); },
    setMorning: (id, on) => { db.prepare('UPDATE chats SET morning = ? WHERE id = ?').run(on ? 1 : 0, String(id)); },
    /** Группу превратили в супергруппу — у неё новый номер, а память и настройки прежние */
    moveChat: db.transaction((from, to) => {
      db.prepare('DELETE FROM chats WHERE id = ?').run(String(to));
      db.prepare("UPDATE chats SET id = ?, type = 'supergroup' WHERE id = ?").run(String(to), String(from));
      // Нумерация сообщений начинается заново: старые номера стираем, чтобы не совпали с новыми
      db.prepare('UPDATE messages SET chat_id = ?, msg_id = NULL WHERE chat_id = ?').run(String(to), String(from));
    }),

    /** Запомнить сообщение; true — если такого ещё не было */
    save: ({ chatId, msgId = null, at, author, text }) => {
      const clean = String(text || '').trim();
      if (!clean) return false;
      return db.prepare('INSERT OR IGNORE INTO messages (chat_id, msg_id, sent_at, author, text) VALUES (?, ?, ?, ?, ?)')
        .run(String(chatId), msgId, at || new Date().toISOString(), author || null, clean).changes > 0;
    },

    recent: (chatId, limit) => db.prepare('SELECT * FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?')
      .all(String(chatId), clamp(limit, 30, 100)).reverse().map(row),

    /** Поиск только по перечисленным чатам: личка одного не должна всплыть у другого */
    search: (chatIds, query, limit) => {
      const ids = chatIds.map(String);
      const n = clamp(limit, 20, 50);
      // Слова в кавычках, чтобы знаки в вопросе не сломали запрос. Звёздочка — по
      // началу слова: «лимит» найдёт и «лимиты», и «лимитов».
      const words = (String(query || '').toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []).slice(0, 8);
      if (!words.length) return [];
      return db.prepare(`SELECT m.* FROM messages_fts f JOIN messages m ON m.id = f.rowid
        WHERE messages_fts MATCH ? AND m.chat_id IN (${marks(ids)}) ORDER BY bm25(messages_fts) LIMIT ?`)
        .all(words.map((w) => `"${w}"*`).join(' OR '), ...ids, n).map(row);
    },

    /** Разговор за дни по Таиланду, включая оба края */
    period: (chatIds, from, to, limit) => {
      const ids = chatIds.map(String);
      const edge = (day, end) => {
        const t = Date.parse(String(day).slice(0, 10) + (end ? 'T23:59:59.999Z' : 'T00:00:00.000Z'));
        if (!Number.isFinite(t)) throw new Error('дата нужна в виде 2026-08-20');
        return new Date(t - THAI_MS).toISOString();
      };
      return db.prepare(`SELECT * FROM messages WHERE chat_id IN (${marks(ids)}) AND sent_at BETWEEN ? AND ? ORDER BY sent_at, id LIMIT ?`)
        .all(...ids, edge(from, false), edge(to || from, true), clamp(limit, 200, 400)).map(row);
    },

    close: () => db.close(),
  };
}

module.exports = { openStore };
