// Проверка учёта рекламного трафика от начала до конца: сервер поднимается
// на временной базе, запросы идут по HTTP, как из настоящего браузера.
// Боевые данные не затрагиваются: путь к базе подменяется через DB_FILE.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 3987;
const BASE = `http://127.0.0.1:${PORT}`;
const DB_FILE = path.join(os.tmpdir(), `kometa-test-${crypto.randomBytes(6).toString('hex')}.db`);
const UPLOADS_DIR = path.join(os.tmpdir(), `kometa-uploads-${crypto.randomBytes(6).toString('hex')}`);
// Учётка администратора создаётся только внутри временной базы
const ADMIN_EMAIL = 'stats-test@example.invalid';
const ADMIN_PASSWORD = crypto.randomBytes(18).toString('hex');
// Обычный браузерный User-Agent: без него запрос считается ботом
const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36';

let server;
let adminCookie = '';

// Запросы с сохранением куков: так ведёт себя браузер одного посетителя
function visitor() {
  const jar = new Map();
  return async function request(url, options = {}) {
    const headers = { 'User-Agent': BROWSER, ...(options.headers || {}) };
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (options.body) headers['Content-Type'] = 'application/json';
    const res = await fetch(BASE + url, { ...options, headers, redirect: 'manual' });
    for (const raw of res.headers.getSetCookie?.() || []) {
      const [pair] = raw.split(';');
      const index = pair.indexOf('=');
      jar.set(pair.slice(0, index), pair.slice(index + 1));
    }
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data, jar };
  };
}

before(async () => {
  server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, UPLOADS_DIR, PORT: String(PORT), DB_FILE, ADMIN_EMAIL, ADMIN_PASSWORD, NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Ждём, пока сервер сообщит, что слушает порт
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('сервер не запустился за 15 секунд')), 15000);
    server.stdout.on('data', chunk => {
      if (String(chunk).includes('http://localhost')) { clearTimeout(timer); resolve(); }
    });
    server.on('exit', code => { clearTimeout(timer); reject(new Error('сервер завершился с кодом ' + code)); });
  });

  // Вход администратора: дальше все запросы к статистике идут с его кукой
  const admin = visitor();
  const login = await admin('/api/login', { method: 'POST', body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }) });
  assert.equal(login.status, 200, 'администратор должен войти');
  adminCookie = [...login.jar].map(([k, v]) => `${k}=${v}`).join('; ');
});

after(() => {
  if (server) server.kill();
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(DB_FILE + suffix); } catch (_) { /* файла может не быть */ }
  }
  try { fs.rmSync(UPLOADS_DIR, { recursive: true, force: true }); } catch (_) { /* её могло и не быть */ }
});

function admin(url, options = {}) {
  return fetch(BASE + url, {
    ...options,
    headers: { Cookie: adminCookie, 'User-Agent': BROWSER, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
  }).then(async res => ({ status: res.status, data: await res.json().catch(() => ({})) }));
}

test('переход по рекламной ссылке записывается и источник сохраняется', async () => {
  const user = visitor();
  const first = await user('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'ru_thailand', event: 'visit', path: '/' }) });
  assert.equal(first.status, 200);
  assert.equal(first.data.recorded, true, 'первое посещение должно записаться');

  const stats = await admin('/api/admin/stats');
  const row = stats.data.sources.find(s => s.ref === 'ru_thailand');
  assert.ok(row, 'источник должен появиться в таблице');
  assert.equal(row.visits, 1);
  assert.equal(row.visitors, 1);
});

test('источник переживает переход на другую страницу сайта', async () => {
  const user = visitor();
  await user('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'blockside', event: 'visit', path: '/' }) });
  // Вторая страница открыта уже без параметра в адресе
  await new Promise(r => setTimeout(r, 3100));
  await user('/api/track', { method: 'POST', body: JSON.stringify({ event: 'visit', path: '/cabinet.html' }) });

  const stats = await admin('/api/admin/stats');
  const row = stats.data.sources.find(s => s.ref === 'blockside');
  assert.equal(row.visits, 2, 'оба просмотра принадлежат одному источнику');
  assert.equal(row.visitors, 1, 'это один и тот же посетитель');
});

test('повторное посещение не создаёт нового уникального посетителя', async () => {
  const user = visitor();
  await user('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'p2p_channel_01', event: 'visit', path: '/' }) });
  await new Promise(r => setTimeout(r, 3100));
  await user('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'p2p_channel_01', event: 'visit', path: '/' }) });

  const stats = await admin('/api/admin/stats');
  const row = stats.data.sources.find(s => s.ref === 'p2p_channel_01');
  assert.equal(row.visits, 2, 'обновление страницы — это повторный просмотр');
  assert.equal(row.visitors, 1, 'но не новый посетитель');
  assert.equal(row.repeat, 1);
});

test('обновление страницы подряд не считается отдельным посещением', async () => {
  const user = visitor();
  await user('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'dedupe_ref', event: 'visit', path: '/' }) });
  const again = await user('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'dedupe_ref', event: 'visit', path: '/' }) });
  assert.equal(again.data.recorded, false, 'технический повтор запроса не пишется');

  const stats = await admin('/api/admin/stats');
  assert.equal(stats.data.sources.find(s => s.ref === 'dedupe_ref').visits, 1);
});

test('переход без ref учитывается как прямой трафик', async () => {
  const user = visitor();
  await user('/api/track', { method: 'POST', body: JSON.stringify({ event: 'visit', path: '/' }) });

  const stats = await admin('/api/admin/stats');
  const direct = stats.data.sources.find(s => s.ref === '');
  assert.ok(direct, 'прямой трафик показывается отдельной строкой');
  assert.equal(direct.title, 'Прямой трафик');
  assert.ok(stats.data.summary.direct >= 1);
});

test('запросы ботов не попадают в статистику', async () => {
  const before = (await admin('/api/admin/stats')).data.summary.visits;
  await fetch(BASE + '/api/track', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' },
    body: JSON.stringify({ ref: 'ru_thailand', event: 'visit', path: '/' }),
  });
  const after = (await admin('/api/admin/stats')).data.summary.visits;
  assert.equal(after, before, 'обходчик не увеличивает счётчик');
});

test('нажатия на обмен и на Telegram считаются с тем же источником', async () => {
  const user = visitor();
  await user('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'clicks_ref', event: 'visit', path: '/' }) });
  await user('/api/track', { method: 'POST', body: JSON.stringify({ event: 'exchange_click', path: '/' }) });
  await user('/api/track', { method: 'POST', body: JSON.stringify({ event: 'telegram_click', path: '/' }) });

  const detail = (await admin('/api/admin/stats/source/clicks_ref')).data;
  assert.equal(detail.exchange_clicks, 1, 'нажатие на обмен записано');
  assert.equal(detail.telegram_clicks, 1, 'переход в Telegram записан');
  assert.equal(detail.visitors, 1);
  assert.equal(detail.telegram_rate, 100, 'сто процентов посетителей ушли в Telegram');
});

test('рекламная ссылка создаётся и её ref нельзя повторить', async () => {
  const created = await admin('/api/admin/sources', {
    method: 'POST',
    body: JSON.stringify({ ref: 'ru_thailand', title: 'Русские в Таиланде', comment: 'закреп', cost: 5000, placed_on: '2026-08-04' }),
  });
  assert.equal(created.status, 200);
  assert.match(created.data.link, /\?ref=ru_thailand$/, 'ссылка формируется автоматически');

  const twice = await admin('/api/admin/sources', {
    method: 'POST', body: JSON.stringify({ ref: 'ru_thailand', title: 'Дубль' }),
  });
  assert.equal(twice.status, 400, 'второй источник с тем же ref не создаётся');
});

test('правка источника не стирает накопленную статистику', async () => {
  const { sources } = (await admin('/api/admin/sources')).data;
  const source = sources.find(s => s.ref === 'ru_thailand');
  const before = (await admin('/api/admin/stats/source/ru_thailand')).data.visits;

  const patched = await admin('/api/admin/sources/' + source.id, {
    method: 'PATCH', body: JSON.stringify({ title: 'Русские в Таиланде — переименован', cost: 7000, enabled: false }),
  });
  assert.equal(patched.status, 200);

  const after = (await admin('/api/admin/stats/source/ru_thailand')).data;
  assert.equal(after.visits, before, 'посещения на месте');
  assert.equal(after.cost, 7000, 'новая стоимость применилась');
  assert.equal(after.cost_per_visitor, Math.round(7000 / after.visitors * 100) / 100, 'цена посетителя пересчитана');
});

test('стоимостные показатели не считаются без стоимости рекламы', async () => {
  await admin('/api/admin/sources', { method: 'POST', body: JSON.stringify({ ref: 'no_cost', title: 'Без цены' }) });
  const user = visitor();
  await user('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'no_cost', event: 'visit', path: '/' }) });

  const detail = (await admin('/api/admin/stats/source/no_cost')).data;
  assert.equal(detail.cost, null);
  assert.equal(detail.cost_per_visitor, null, 'без цены размещения показатель не выводится');
});

test('фильтр по источнику и по периоду сужает сводку', async () => {
  const all = (await admin('/api/admin/stats')).data.summary;
  const one = (await admin('/api/admin/stats?ref=p2p_channel_01')).data.summary;
  assert.ok(one.visits < all.visits, 'по одному каналу посещений меньше, чем по всем');
  assert.equal(one.visits, 2);

  const future = (await admin('/api/admin/stats?from=2099-01-01')).data.summary;
  assert.equal(future.visits, 0, 'в будущем периоде посещений нет');
});

test('моменты переходов отдаются в UTC, без второго сдвига часового пояса', async () => {
  const stats = await admin('/api/admin/stats');
  const row = stats.data.sources.find(s => s.ref === 'ru_thailand');
  const stamp = new Date(row.first_visit.replace(' ', 'T') + 'Z');
  // Записи сделаны только что: расхождение с текущим временем не больше часа
  const diffHours = Math.abs(Date.now() - stamp.getTime()) / 3600000;
  assert.ok(diffHours < 1, `первый переход показан со сдвигом ${diffHours.toFixed(1)} ч`);
});

test('график по дням приходит вместе со сводкой', async () => {
  const stats = await admin('/api/admin/stats');
  assert.ok(Array.isArray(stats.data.daily) && stats.data.daily.length, 'дни для гистограммы должны быть');
  const day = stats.data.daily.at(-1);
  assert.match(day.day, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(day.visits > 0);
});

test('маркетолог видит статистику и не видит остального', async () => {
  // Администратор выдаёт доступ по почте
  const invited = await admin('/api/admin/staff', {
    method: 'POST', body: JSON.stringify({ email: 'marketer@example.invalid' }),
  });
  assert.equal(invited.status, 200);
  assert.match(invited.data.link, /reset\.html\?token=[a-f0-9]{64}/, 'ссылка для установки пароля создаётся');
  // Почта не настроена, значит письмо не ушло — и отчитываться об отправке нельзя
  assert.equal(invited.data.mailed, false, 'без SMTP сервер не докладывает об отправленном письме');

  // До установки пароля войти нельзя
  const early = visitor();
  const noPassword = await early('/api/login', { method: 'POST', body: JSON.stringify({ email: 'marketer@example.invalid', password: '' }) });
  assert.equal(noPassword.status, 400, 'учётка без пароля не пускает');

  // Маркетолог сам задаёт пароль по ссылке из письма
  const token = invited.data.link.split('token=')[1];
  const own = visitor();
  const password = crypto.randomBytes(12).toString('hex');
  const set = await own('/api/reset-password', { method: 'POST', body: JSON.stringify({ token, password }) });
  assert.equal(set.status, 200, 'пароль устанавливается по ссылке');

  const login = await own('/api/login', { method: 'POST', body: JSON.stringify({ email: 'marketer@example.invalid', password }) });
  assert.equal(login.status, 200);
  assert.equal(login.data.role, 'marketer', 'вход возвращает роль, по ней страница ведёт в кабинет');

  // Статистика открыта
  const stats = await own('/api/admin/stats');
  assert.equal(stats.status, 200);
  assert.ok(stats.data.summary.visits > 0);

  // Всё остальное закрыто
  for (const url of ['/api/admin/orders', '/api/admin/clients', '/api/admin/verifications', '/api/admin/staff']) {
    const res = await own(url);
    assert.equal(res.status, 403, url + ' маркетологу недоступен');
  }
  // А рекламным экраном он распоряжается наравне с владельцем: заводит ссылку,
  // правит её и удаляет вместе со статистикой
  const create = await own('/api/admin/sources', { method: 'POST', body: JSON.stringify({ ref: 'from_marketer', title: 'Ссылка маркетолога' }) });
  assert.equal(create.status, 200, 'маркетолог заводит рекламные ссылки');

  const edit = await own('/api/admin/sources/' + create.data.id, { method: 'PATCH', body: JSON.stringify({ title: 'Переименована' }) });
  assert.equal(edit.status, 200, 'и правит их');

  const drop = await own('/api/admin/sources/from_marketer', { method: 'DELETE' });
  assert.equal(drop.status, 200, 'и удаляет их');
});

test('доступ маркетолога снимается вместе с сессиями', async () => {
  const { staff } = (await admin('/api/admin/staff')).data;
  const marketer = staff.find(s => s.email === 'marketer@example.invalid');
  assert.ok(marketer, 'маркетолог есть в списке сотрудников');

  const removed = await admin('/api/admin/staff/' + marketer.id, { method: 'DELETE' });
  assert.equal(removed.status, 200);

  const after = (await admin('/api/admin/staff')).data.staff;
  assert.ok(!after.some(s => s.email === 'marketer@example.invalid'), 'роль снята');
});

test('API статистики закрыто от посторонних', async () => {
  // Сервер отвечает 403 «Только для администратора» — как и на остальные админские адреса
  for (const url of ['/api/admin/stats', '/api/admin/stats/source/ru_thailand', '/api/admin/sources']) {
    const res = await fetch(BASE + url, { headers: { 'User-Agent': BROWSER } });
    assert.equal(res.status, 403, url + ' должен требовать вход администратора');
    const body = await res.json().catch(() => ({}));
    assert.ok(!body.sources && !body.summary, 'данные наружу не отдаются');
  }
  const created = await fetch(BASE + '/api/admin/sources', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': BROWSER },
    body: JSON.stringify({ ref: 'hacker', title: 'Чужой' }),
  });
  assert.equal(created.status, 403, 'создать ссылку без входа нельзя');

  // Источник действительно не появился в базе
  const { sources } = (await admin('/api/admin/sources')).data;
  assert.ok(!sources.some(s => s.ref === 'hacker'), 'чужая ссылка не создана');
});

test('дни разложены по каждой ссылке отдельно', async () => {
  // Два канала и прямой заход в один и тот же день
  const first = visitor();
  await first('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'razbivka_a', event: 'visit', path: '/' }) });
  await first('/api/track', { method: 'POST', body: JSON.stringify({ event: 'telegram_click', path: '/' }) });

  const second = visitor();
  await second('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'razbivka_b', event: 'visit', path: '/' }) });

  const { data } = await admin('/api/admin/stats');
  assert.ok(Array.isArray(data.daily_by_ref), 'разбивка по ссылкам приходит с сервера');

  const rowsOf = ref => data.daily_by_ref.filter(row => row.ref === ref);
  const a = rowsOf('razbivka_a');
  const b = rowsOf('razbivka_b');

  assert.equal(a.length, 1, 'у первой ссылки один день');
  assert.equal(a[0].visits, 1);
  assert.equal(a[0].visitors, 1);
  assert.equal(a[0].telegram_clicks, 1, 'переход в Telegram отнесён к своей ссылке');

  assert.equal(b.length, 1, 'у второй ссылки свой день');
  assert.equal(b[0].visits, 1);
  assert.equal(b[0].telegram_clicks, 0, 'чужой переход во вторую ссылку не попал');
});

test('ссылка удаляется вместе со своей статистикой, чужую не трогает', async () => {
  await admin('/api/admin/sources', { method: 'POST', body: JSON.stringify({ ref: 'udalim', title: 'На удаление' }) });
  await admin('/api/admin/sources', { method: 'POST', body: JSON.stringify({ ref: 'ostanem', title: 'Остаётся' }) });

  const doomed = visitor();
  await doomed('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'udalim', event: 'visit', path: '/' }) });
  await doomed('/api/track', { method: 'POST', body: JSON.stringify({ event: 'telegram_click', path: '/' }) });
  const keeper = visitor();
  await keeper('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'ostanem', event: 'visit', path: '/' }) });

  const before = (await admin('/api/admin/stats')).data;
  const target = before.sources.find(s => s.ref === 'udalim');
  assert.ok(target.id, 'у заведённой ссылки есть номер, по которому её удалять');
  assert.equal(target.visits, 1);

  const removed = await admin('/api/admin/sources/udalim', { method: 'DELETE' });
  assert.equal(removed.status, 200, removed.data.error);
  assert.equal(removed.data.deleted_visits, 2, 'стёрты и посещение, и переход в Telegram');

  const after = (await admin('/api/admin/stats')).data;
  assert.equal(after.sources.find(s => s.ref === 'udalim'), undefined, 'ссылки в таблице больше нет');
  assert.equal(after.daily_by_ref.filter(r => r.ref === 'udalim').length, 0, 'и в разбивке по дням тоже');

  const kept = after.sources.find(s => s.ref === 'ostanem');
  assert.equal(kept.visits, 1, 'соседняя ссылка осталась нетронутой');

  const gone = await admin('/api/admin/sources/udalim', { method: 'DELETE' });
  assert.equal(gone.status, 404, 'повторное удаление отвечает, что метки нет');
});

test('посторонний ссылки не трогает', async () => {
  // Ни входа, ни роли — рекламный экран закрыт целиком
  for (const [method, url] of [['POST', '/api/admin/sources'], ['DELETE', '/api/admin/sources/1']]) {
    const res = await fetch(BASE + url, {
      method,
      headers: { 'User-Agent': BROWSER, 'Content-Type': 'application/json' },
      body: method === 'POST' ? JSON.stringify({ ref: 'chuzhoy', title: 'Чужая' }) : undefined,
    });
    assert.equal(res.status, 403, method + ' ' + url + ' закрыт для посторонних');
  }
});

test('пустой срок хранения означает «не удалять с сервера ничего»', async () => {
  const Database = require('better-sqlite3');

  // Кладём завершённую заявку месячной давности — ровно то, что раньше стиралось
  const raw = new Database(DB_FILE);
  const dir = raw.prepare('SELECT id FROM directions LIMIT 1').get();
  const user = raw.prepare('SELECT id FROM users LIMIT 1').get();
  const ins = raw.prepare(`INSERT INTO orders (user_id, direction_id, amount_from, amount_to, rate, status, contact, created_at)
    VALUES (?, ?, 1000, 10, 0.01, 'done', 'test', datetime('now', '-40 days'))`);
  const orderId = ins.run(user.id, dir.id).lastInsertRowid;
  raw.close();

  const settings = await admin('/api/admin/settings');
  const token = settings.data.backup_token;
  const confirm = body => fetch(BASE + '/api/admin/backup/confirm', {
    method: 'POST',
    headers: { 'X-Backup-Token': token, 'Content-Type': 'application/json', 'User-Agent': BROWSER },
    body: JSON.stringify(body),
  }).then(async r => ({ status: r.status, data: await r.json().catch(() => ({})) }));

  // Пустое значение — «не удалять»
  const off = await admin('/api/admin/settings', { method: 'PATCH', body: JSON.stringify({ purge_after_days: '' }) });
  assert.equal(off.status, 200);
  assert.equal((await admin('/api/admin/settings')).data.purge_after_days, null, 'сервер сообщает «не удалять»');

  const kept = await confirm({ snapshot_at: new Date().toISOString(), files: [] });
  assert.equal(kept.status, 200, kept.data.error);
  assert.equal(kept.data.purge_after_days, null);
  assert.equal(kept.data.deleted_orders, 0, 'при пустом сроке подтверждение ничего не стирает');

  const check = new Database(DB_FILE, { readonly: true });
  const alive = check.prepare('SELECT id FROM orders WHERE id = ?').get(orderId);
  check.close();
  assert.ok(alive, 'заявка осталась на сервере');
});

test('заданный срок хранения по-прежнему убирает старое', async () => {
  const Database = require('better-sqlite3');
  const raw = new Database(DB_FILE);
  const dir = raw.prepare('SELECT id FROM directions LIMIT 1').get();
  const user = raw.prepare('SELECT id FROM users LIMIT 1').get();
  const orderId = raw.prepare(`INSERT INTO orders (user_id, direction_id, amount_from, amount_to, rate, status, contact, created_at)
    VALUES (?, ?, 1000, 10, 0.01, 'cancelled', 'test', datetime('now', '-40 days'))`).run(user.id, dir.id).lastInsertRowid;
  raw.close();

  const token = (await admin('/api/admin/settings')).data.backup_token;
  await admin('/api/admin/settings', { method: 'PATCH', body: JSON.stringify({ purge_after_days: 7 }) });

  const done = await fetch(BASE + '/api/admin/backup/confirm', {
    method: 'POST',
    headers: { 'X-Backup-Token': token, 'Content-Type': 'application/json', 'User-Agent': BROWSER },
    body: JSON.stringify({ snapshot_at: new Date().toISOString(), files: [] }),
  }).then(async r => r.json());
  assert.equal(done.purge_after_days, 7);
  assert.ok(done.deleted_orders >= 1, 'старая завершённая заявка убрана с сервера');

  const check = new Database(DB_FILE, { readonly: true });
  const gone = check.prepare('SELECT id FROM orders WHERE id = ?').get(orderId);
  check.close();
  assert.equal(gone, undefined, 'её действительно нет');
});

test('метку без заведённой ссылки тоже можно убрать', async () => {
  // Так появляется мусор: параметр ref дописывает кто угодно, ссылку никто не заводил
  const guest = visitor();
  await guest('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'levaya', event: 'visit', path: '/' }) });

  const before = (await admin('/api/admin/stats')).data;
  const row = before.sources.find(s => s.ref === 'levaya');
  assert.ok(row, 'метка видна в таблице');
  assert.equal(row.known, false, 'ссылка под неё не заведена');
  assert.equal(row.id, null, 'и номера у неё нет — удалять придётся по самой метке');

  const removed = await admin('/api/admin/sources/levaya', { method: 'DELETE' });
  assert.equal(removed.status, 200, removed.data.error);
  assert.equal(removed.data.deleted_visits, 1);
  assert.equal(removed.data.title, null, 'названия у неё не было');

  const after = (await admin('/api/admin/stats')).data;
  assert.equal(after.sources.find(s => s.ref === 'levaya'), undefined, 'строка пропала');
});

test('прямой трафик удалить нельзя', async () => {
  // Пустая метка — это все заходы без рекламы, отдельной строкой её не сносят
  const res = await admin('/api/admin/sources/%20', { method: 'DELETE' });
  assert.equal(res.status, 400, 'сервер отказывается стирать прямой трафик');
});

test('удалённая метка больше не возвращается', async () => {
  await admin('/api/admin/sources', { method: 'POST', body: JSON.stringify({ ref: 'zombi', title: 'Зомби' }) });

  // Клиент перешёл по ссылке — метка запомнилась у него в браузере
  const guest = visitor();
  await guest('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'zombi', event: 'visit', path: '/' }) });
  let rows = (await admin('/api/admin/stats')).data.sources;
  assert.equal(rows.find(s => s.ref === 'zombi').visits, 1);

  // Удаляем ссылку
  const removed = await admin('/api/admin/sources/zombi', { method: 'DELETE' });
  assert.equal(removed.status, 200, removed.data.error);

  // Тот же браузер заходит снова — куку он всё ещё несёт
  await guest('/api/track', { method: 'POST', body: JSON.stringify({ event: 'visit', path: '/' }) });
  rows = (await admin('/api/admin/stats')).data.sources;
  assert.equal(rows.find(s => s.ref === 'zombi'), undefined, 'метка не вернулась в таблицу');

  // И переход по самой старой ссылке тоже её не воскрешает
  const stranger = visitor();
  await stranger('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'zombi', event: 'visit', path: '/' }) });
  rows = (await admin('/api/admin/stats')).data.sources;
  assert.equal(rows.find(s => s.ref === 'zombi'), undefined, 'и по прямому переходу тоже');

  // Эти заходы не потерялись — они просто считаются прямыми
  const direct = rows.find(s => s.ref === '');
  assert.ok(direct && direct.visits >= 2, 'заходы учтены как прямой трафик');
});

test('заведённая заново ссылка снова работает', async () => {
  await admin('/api/admin/sources', { method: 'POST', body: JSON.stringify({ ref: 'vernuli', title: 'Вернули' }) });
  const guest = visitor();
  await guest('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'vernuli', event: 'visit', path: '/' }) });
  await admin('/api/admin/sources/vernuli', { method: 'DELETE' });

  // Пока метка в отставке — заходы по ней прямые
  const after = visitor();
  await after('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'vernuli', event: 'visit', path: '/' }) });
  assert.equal((await admin('/api/admin/stats')).data.sources.find(s => s.ref === 'vernuli'), undefined);

  // Завели ту же метку заново — она снова считается
  const again = await admin('/api/admin/sources', { method: 'POST', body: JSON.stringify({ ref: 'vernuli', title: 'Вернули снова' }) });
  assert.equal(again.status, 200, again.data.error);
  const back = visitor();
  await back('/api/track', { method: 'POST', body: JSON.stringify({ ref: 'vernuli', event: 'visit', path: '/' }) });
  const row = (await admin('/api/admin/stats')).data.sources.find(s => s.ref === 'vernuli');
  assert.ok(row, 'метка вернулась в строй');
  assert.equal(row.visits, 1, 'и считает заново, без старых заходов');
});

// ---------- Один вход в статистику у каждой роли ----------

const read = file => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');

// Общий скрипт страниц в песочнице: так, будто открыта указанная страница
function commonJs(pathname = '/admin.html', fetch = async () => ({})) {
  const context = { location: { pathname, search: '' }, document: { addEventListener() {} }, fetch, URLSearchParams };
  require('node:vm').runInNewContext(read('common.js'), context);
  return context;
}

test('в шапке у каждой роли своё: статистика не двоится и ни у кого не пропала', () => {
  const { navLinks } = commonJs();
  const hrefs = me => Array.from(navLinks(me), ([href]) => href);

  assert.deepEqual(hrefs({ is_admin: 1, role: '' }), ['/', '/cabinet.html', '/admin.html'],
    'администратор открывает статистику вкладкой в админке');
  assert.deepEqual(hrefs({ is_admin: 0, role: 'marketer' }), ['/', '/cabinet.html', '/chat.html', '/marketing.html'],
    'маркетолога в админку не пускают, его ссылка остаётся');
  assert.deepEqual(hrefs({ is_admin: 0, role: '' }), ['/', '/cabinet.html', '/chat.html'],
    'клиент статистики не видит');
  assert.deepEqual(hrefs(null), ['/'], 'гость тоже');
  // Обе роли сразу: доступ есть через админку, второй ссылки не нужно
  assert.deepEqual(hrefs({ is_admin: 1, role: 'marketer' }), ['/', '/cabinet.html', '/admin.html']);
});

test('экран статистики один и тот же у администратора и маркетолога', () => {
  const calls = ['admin.html', 'marketing.html'].map(file => {
    const html = read(file);
    assert.match(html, /<script src="\/stats-ui\.js"><\/script>/, file + ' берёт общий экран');
    return html.match(/initStats\(document\.getElementById\('[^']+'\), (\{[^}]*\})\)/)[1];
  });
  assert.equal(calls[0], calls[1], 'права на экране у них равные');
  assert.match(read('admin.html'), /data-tab="stats"/, 'вкладка в админке на месте');
  assert.match(read('stats-ui.js'), /renderRatesTable\(/, 'курсы витрины входят в общий экран');
});

test('просмотр статистики не засчитывается как посещение сайта', () => {
  const sent = page => { let n = 0; commonJs(page, async () => { n++; return {}; }); return n; };
  assert.equal(sent('/'), 1, 'страница сайта считается');
  assert.equal(sent('/marketing.html'), 0);
  assert.equal(sent('/admin.html'), 0);
});
