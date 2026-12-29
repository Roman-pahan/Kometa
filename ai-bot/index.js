'use strict';

/**
 * ИИ-бот команды Kometa: курсы, сетка, переписка, файлы, вопросы.
 *
 * Сделан по образцу Страшилы, но полностью отдельный: свой токен, своя база,
 * свои правила. Живёт в процессе сайта, клиентов и заявок сайта не касается.
 *
 * Переменные окружения:
 *   TG_AI_BOT_TOKEN — токен от @BotFather; без него бот выключен
 *   OPENAI_API_KEY  — ключ OpenAI; без него работают только курсы и сетка
 *   TG_AI_CHATS     — необязательно: номера чатов через запятую, если хочется
 *                     задать их руками, а не добавлением бота в чат
 *
 * Свои чаты бот узнаёт сам: это главная группа @Kometa_Exchange и чаты, куда его
 * добавил её админ или аккаунт оператора с сайта. Первый из них — владелец. Из
 * остальных чатов бот сразу выходит: посторонний не должен им распоряжаться.
 *
 * Чаты бывают двух видов. В новом чате бот молчит и команд от участников не
 * слушает: там могут быть клиенты, а он знает себестоимость. Админ включает
 * либо /grid on — чат команды, с сеткой и ответами, либо /post on — курс для
 * клиентов раз в день. В главной группе @Kometa_Exchange курс включён сразу.
 */

const crypto = require('crypto');
const brain = require('./brain');
const clientPost = require('./client-post');
const files = require('./files');
const lib = require('./rates');
const { openStore } = require('./store');

const TG_API = 'https://api.telegram.org/bot';
const WEBHOOK_PATH = '/tg/ai-webhook';
const TG_MAX_LEN = 4000;                      // предел Telegram — 4096
const CONTEXT_MESSAGES = 40;                  // столько последних сообщений видит модель
const CONTEXT_LEN = 300;                      // длинные реплики в них обрезаем
const STALE_MS = 10 * 60 * 1000;              // на то, что пролежало дольше, уже не отвечаем
// Время по Таиланду
const GRID_TIME = '14:00';                    // сетка команде
const POST_TIME = '15:30';                    // курс клиентам
const TEAM_CHAT = '-5513316242';              // «Реклама Kometa Exchange»: чат команды, сетка включена сразу
const MORNING_RETRY_MS = 5 * 60 * 1000;
const MEMBER_CACHE_MS = 10 * 60 * 1000;
const BUSINESS_PAUSE_MS = 5 * 60 * 1000;      // без обращения: по делу — не чаще
const SMALLTALK_PAUSE_MS = 20 * 60 * 1000;    // без обращения: поболтать — не чаще
const STRANGER_PAUSE_MS = 30 * 1000;

const HELP = `Я помощник команды Kometa.

КАК СПРОСИТЬ
/ask вопрос — или упомяните меня, или ответьте на моё сообщение. В личке можно просто писать.

КОМАНДЫ
/rates — QR, бат и сетка одним сообщением
/chart — график QR за две недели
/grid on | off — присылать ли сюда сетку каждый день в ${GRID_TIME} по Таиланду. В ней себестоимость, поэтому только для чата команды
/post on | off — публиковать ли сюда каждый день в ${POST_TIME} по Таиланду курс для клиентов: видео и цены с сайта
/post now — опубликовать этот курс прямо сейчас: в группе — сюда, в личке — во все группы, где он включён
/smalltalk on | off — болтать ли мне в этом чате
/help — эта справка

ЧТО УМЕЮ
Курсы: QR по фиксации ЦБ, Bitkub, рупия, сетки 2–5%, расчёт суммы с наценкой
Крипта: живые цены Binance
Переписка: помню всё, что пишут в чате при мне, и ищу по ней
Файлы: фото, PDF, таблицы, документы, голосовые — разбираю сразу. Ответьте на файл и спросите, что в нём
Новости и решения ЦБ: проверяю в интернете и называю источник

Курсы беру только из источников. Не ответили — так и скажу, число не придумаю.`;

const token = () => (process.env.TG_AI_BOT_TOKEN || '').trim();
const secretFor = (t) => crypto.createHmac('sha256', 'kometa-ai-webhook').update(t).digest('hex');

async function telegram(method, body) {
  let r;
  for (let attempt = 1; ; attempt++) {
    try {
      r = body instanceof FormData
        ? await fetch(`${TG_API}${token()}/${method}`, { method: 'POST', body })
        : await fetch(`${TG_API}${token()}/${method}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
        });
      break;
    } catch (err) {
      // Запрос не ушёл вовсе — сеть до Telegram иногда рвётся
      if (attempt >= 3) throw new Error(`Telegram ${method}: нет связи`);
      await new Promise((ok) => setTimeout(ok, 2000 * attempt));
    }
  }
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description || r.status}`);
  return j.result;
}

/**
 * Сам бот. Всё внешнее передаётся: store — память, rates — курсы, tg — вызов
 * Telegram, siteContact — ник оператора для посторонних, sitePrices — цены сайта.
 */
function createBot({ store, rates, tg = telegram, siteContact = () => '', sitePrices = () => [] }) {
  let me = { id: 0, username: '', first_name: 'Помощник' };
  const members = new Map();       // «чат:человек» → { ok, at }
  const strangers = new Map();     // человек → когда отвечали
  const spoke = new Map();         // «вид:чат» → когда вмешивались
  const morningTry = new Map();    // чат → когда пробовать снова
  const postTry = new Map();       // то же для курса клиентам
  const queue = files.createQueue();

  const pinned = () => String(process.env.TG_AI_CHATS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const isPrivate = (chat) => chat.type === 'private';
  const authorOf = (msg) => {
    const f = msg.from;
    if (f && !msg.sender_chat) return f.username ? '@' + f.username : [f.first_name, f.last_name].filter(Boolean).join(' ');
    return msg.author_signature || (msg.sender_chat && msg.sender_chat.title) || msg.chat.title || '';
  };

  // ---------- чьи чаты ----------

  function connect(chat) {
    store.addChat({ id: chat.id, title: chat.title, type: chat.type });
    if (clientPost.isMain(chat)) {
      store.setPost(chat.id, true, clientPost.TOPIC);
      store.set('main', chat.id);
    }
    console.log(`[ai-bot] подключён чат «${chat.title}» (${chat.type}, ${chat.id})${store.chat(chat.id).post ? ', курс для клиентов — сюда' : ''}`);
  }

  let mainStatus = '';
  /** Главную группу ищем сами: Telegram не всегда сообщает, что бота в неё добавили */
  async function findMain() {
    if (store.chat(store.get('main'))) return;
    const chat = await tg('getChat', { chat_id: '@' + clientPost.GROUP });
    const { status } = await tg('getChatMember', { chat_id: chat.id, user_id: me.id });
    if (['member', 'administrator'].includes(status)) return connect(chat);
    if (status !== mainStatus) console.log(`[ai-bot] в главной группе «${chat.title}» меня нет (${status})`);
    mainStatus = status;
  }

  /** Командует ли сообщением админ чата. Канал и анонимный админ пишут от имени самого чата. */
  async function byAdmin(msg) {
    if (msg.sender_chat) return msg.sender_chat.id === msg.chat.id;
    if (String(msg.from.id) === store.get('owner')) return true;
    const m = await tg('getChatMember', { chat_id: msg.chat.id, user_id: msg.from.id }).catch(() => ({}));
    return ['creator', 'administrator'].includes(m.status);
  }

  /** Свой ли человек: аккаунт оператора с сайта или админ главной группы. Анонима не узнать — не свой. */
  async function isOurs(user) {
    if (user.is_bot) return false;
    const contact = siteContact();
    if (contact && String(user.username || '').toLowerCase() === contact.toLowerCase()) return true;
    const m = await tg('getChatMember', { chat_id: '@' + clientPost.GROUP, user_id: user.id }).catch(() => ({}));
    return ['creator', 'administrator'].includes(m.status);
  }

  /** Бота добавили в чат, убрали из него или сменили права */
  async function onMembership({ chat, from, new_chat_member: state }) {
    if (isPrivate(chat)) return;
    const inside = ['member', 'administrator'].includes(state.status);
    if (!inside) {
      if (store.chat(chat.id)) console.log(`[ai-bot] убрали из чата «${chat.title}» (${chat.id})`);
      return store.removeChat(chat.id);
    }
    if (chat.type === 'channel' && state.can_post_messages === false) {
      console.error(`[ai-bot] в канале «${chat.title}» нет права публиковать`);
    }
    if (store.chat(chat.id)) return;
    // Главная группа своя, кто бы ни добавил туда бота; владельцем это не делает
    if (clientPost.isMain(chat)) return connect(chat);
    if (pinned().includes(String(chat.id)) || String(from.id) === store.get('owner')) return connect(chat);
    if (await isOurs(from)) {
      if (store.get('owner') === null) store.set('owner', from.id);
      return connect(chat);
    }
    console.log(`[ai-bot] чужой чат «${chat.title}» (${chat.id}) — выхожу`);
    await tg('leaveChat', { chat_id: chat.id });
  }

  /** Чаты команды, в которых состоит человек; владельцу — все. Пусто и не владелец — посторонний. */
  async function chatsOf(userId) {
    const team = store.chats().filter((c) => c.team);
    if (String(userId) === store.get('owner')) return team.map((c) => c.id);
    const own = [];
    for (const chat of team) {
      const key = `${chat.id}:${userId}`;
      let known = members.get(key);
      if (!known || Date.now() - known.at > MEMBER_CACHE_MS) {
        const m = await tg('getChatMember', { chat_id: chat.id, user_id: userId }).catch(() => ({}));
        // Подписчик канала — ещё не команда: на канал может подписаться и клиент
        const roles = chat.type === 'channel' ? ['creator', 'administrator'] : ['creator', 'administrator', 'member'];
        known = { ok: roles.includes(m.status) || (m.status === 'restricted' && m.is_member && chat.type !== 'channel'), at: Date.now() };
        members.set(key, known);
      }
      if (known.ok) own.push(chat.id);
    }
    return own;
  }

  // ---------- отправка ----------

  async function send(chatId, text, extra = {}) {
    for (let rest = String(text).trim() || '…'; rest; rest = rest.slice(TG_MAX_LEN)) {
      await tg('sendMessage', { chat_id: chatId, text: rest.slice(0, TG_MAX_LEN), link_preview_options: { is_disabled: true }, ...extra });
    }
    store.save({ chatId, author: '@' + me.username, text });
  }
  const reply = (msg, text) => send(msg.chat.id, text, { ...(msg.is_topic_message ? { message_thread_id: msg.message_thread_id } : {}), reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } });

  async function sendPicture(msg, { buffer, caption }) {
    const form = new FormData();
    form.set('chat_id', String(msg.chat.id));
    form.set('caption', caption);
    form.set('photo', new Blob([buffer], { type: 'image/png' }), 'chart.png');
    await tg('sendPhoto', form);
  }

  // ---------- вопросы ----------

  /** Обращаются ли к боту */
  function addressed(msg) {
    if (isPrivate(msg.chat) || /^\/ask(@|\s|$)/i.test(msg.text)) return true;
    if (me.username && msg.text.toLowerCase().includes('@' + me.username.toLowerCase())) return true;
    const r = msg.reply_to_message;
    return !!(r && r.from && r.from.id === me.id);
  }

  const cleanQuestion = (text) => text.replace(/^\/ask(@\w+)?/i, '').replace(new RegExp('@' + me.username, 'ig'), '').trim();

  function recentContext(chatId, except) {
    return store.recent(chatId, CONTEXT_MESSAGES).filter((r) => r.text !== except).map((r) => {
      const text = r.text.replace(/\s+/g, ' ');
      // Содержание файла — целиком: сумма и реквизиты бывают и в конце
      return `[${lib.thaiStamp(r.at)}] ${r.author || '?'}: ${text.startsWith('[файл «') ? text : text.slice(0, CONTEXT_LEN)}`;
    }).join('\n');
  }

  // Каждый видит только то, где состоит сам: группа — свою переписку, человек в личке —
  // свою личку и свои рабочие чаты. Чужая группа и чужая личка наружу не всплывут.
  const searchable = async (msg) => [msg.chat.id, ...(isPrivate(msg.chat) ? await chatsOf(msg.from.id) : [])];

  async function answer(msg, question, attachments) {
    const images = [];
    const r = msg.reply_to_message;
    // На своё сообщение не ссылаемся: оно и так в последних
    const quoted = r && !(r.from && r.from.id === me.id) ? String(r.text || r.caption || '').slice(0, 1500) : '';
    const text = await brain.ask(
      { question, recent: recentContext(msg.chat.id, msg.text), quoted, attachments, name: me.first_name },
      { rates, store, images, chatIds: await searchable(msg) },
    );
    await reply(msg, text);
    for (const picture of images) await sendPicture(msg, picture);
  }

  /** Без обращения: сначала дешёвая модель решает, есть ли что сказать */
  async function maybeSpeak(msg) {
    const id = String(msg.chat.id);
    const smalltalk = store.get('smalltalk:' + id) !== 'off';
    const ready = (kind, pause, minLen) => Date.now() - (spoke.get(kind + id) || 0) >= pause && msg.text.length >= minLen;
    const business = ready('дело', BUSINESS_PAUSE_MS, 12);
    const chatty = smalltalk && ready('болтовня', SMALLTALK_PAUSE_MS, 3);
    if (!business && !chatty) return;
    const recent = recentContext(id);
    const verdict = await brain.shouldSpeak(recent, smalltalk);
    if (!verdict || !(verdict.kind === 'дело' ? business : chatty)) return;
    spoke.set(verdict.kind + id, Date.now());
    if (verdict.kind === 'болтовня') {
      const text = await brain.chatter(recent, verdict.reason, me.first_name);
      if (text) await reply(msg, text);
      return;
    }
    await answer(msg, `Тебя не звали, но есть повод вмешаться: ${verdict.reason}. Ответь коротко и только если это поможет: факт, расчёт или вывод.`, []);
  }

  // ---------- команды ----------

  const toggle = (arg) => (/^(on|вкл)$/i.test(arg) ? true : /^(off|выкл)$/i.test(arg) ? false : null);

  /** Курс для клиентов прямо сейчас. Ежедневный пост это не отменяет. */
  async function postNow(msg) {
    const here = store.chat(msg.chat.id);
    const chats = isPrivate(msg.chat) ? store.chats().filter((c) => c.post)
      : [here.post ? here : { ...here, topic: msg.is_topic_message ? msg.message_thread_id : null }];
    if (!chats.length) return reply(msg, 'Публиковать пока некуда: добавьте меня админом в группу.');
    const { done, failed } = await publish(chats, Date.now()).catch((err) => ({ done: [], failed: [err.message] }));
    // В группе виден сам пост, отвечать под ним клиентам незачем
    if (!failed.length && !isPrivate(msg.chat)) return;
    await reply(msg, [
      done.length ? `Опубликовал: ${done.map((c) => `«${c.title}»`).join(', ')}` : '',
      failed.length ? `Не получилось: ${failed.join('; ')}` : '',
    ].filter(Boolean).join('\n'));
  }

  async function command(msg, name, arg) {
    const id = msg.chat.id;
    if (name === 'help' || name === 'start') return reply(msg, HELP);
    if (name === 'rates') return reply(msg, lib.bahtReport(await rates.collect({ rupiah: false })));
    if (name === 'chart') return sendPicture(msg, await brain.drawChart(rates, 'qr', 14));
    if (name === 'grid') {
      if (isPrivate(msg.chat)) return reply(msg, 'Сетка по расписанию — для групп и каналов. Здесь есть /rates.');
      const on = toggle(arg);
      if (on && msg.chat.username) return reply(msg, 'Этот чат открытый, а сетка — для команды. Сюда её не публикую. Курс для клиентов — /post on');
      if (on !== null) {
        if (on) store.setTeam(id);
        store.setMorning(id, on);
        // Включили позже этого времени — первая придёт завтра, а не сразу
        if (on && lib.thaiTime() >= GRID_TIME) store.set('morning:' + id, lib.thaiDay());
      }
      return reply(msg, store.chat(id).morning
        ? `Сетка сюда включена: каждый день в ${GRID_TIME} по Таиланду. Выключить — /grid off`
        : 'Сетка сюда выключена. Включить — /grid on');
    }
    if (name === 'post') {
      if (/^(now|сейчас)$/i.test(arg)) return postNow(msg);
      if (isPrivate(msg.chat)) return reply(msg, 'Во все группы сразу — /post now. Включить в новой группе — напишите /post on там.');
      const on = toggle(arg);
      if (on !== null) {
        store.setPost(id, on, msg.is_topic_message ? msg.message_thread_id : null);
        if (on && lib.thaiTime() >= POST_TIME) store.set('post:' + id, lib.thaiDay());
      }
      return reply(msg, store.chat(id).post
        ? `Курс буду публиковать сюда каждый день в ${POST_TIME} по Таиланду. Выключить — /post off`
        : 'Курс сюда не публикую. Включить — /post on');
    }
    if (name === 'smalltalk') {
      const on = toggle(arg);
      if (on !== null) store.set('smalltalk:' + id, on ? 'on' : 'off');
      return reply(msg, store.get('smalltalk:' + id) !== 'off'
        ? 'Болтовня включена. Выключить — /smalltalk off'
        : 'Болтовня выключена, вмешиваюсь только по делу. Включить — /smalltalk on');
    }
  }

  // ---------- входящее ----------

  async function onStranger(msg) {
    const id = msg.from && msg.from.id;
    if (!id || Date.now() - (strangers.get(id) || 0) < STRANGER_PAUSE_MS) return;
    strangers.set(id, Date.now());
    const contact = siteContact();
    if (contact) await tg('sendMessage', { chat_id: msg.chat.id, ...clientPost.greeting(contact) });
  }

  async function onMessage(msg, now) {
    if (msg.migrate_to_chat_id) return store.moveChat(msg.chat.id, msg.migrate_to_chat_id);
    if (msg.from && msg.from.is_bot && !msg.sender_chat) return;   // с другими ботами не разговариваем
    if (isPrivate(msg.chat)) {
      const owner = String(msg.from.id) === store.get('owner');
      if (/^\/post\s+(now|сейчас)$/i.test(String(msg.text || '').trim()) && now - msg.date * 1000 <= STALE_MS && (owner || await isOurs(msg.from))) {
        return postNow(msg);
      }
      if (!owner && !(await chatsOf(msg.from.id)).length) return onStranger(msg);
    } else if (!store.chat(msg.chat.id)) {
      if (!pinned().includes(String(msg.chat.id))) return;
      connect(msg.chat);
      if (!msg.chat.username) store.setTeam(msg.chat.id);
    }
    // Не чат команды: ничего не читаем и не запоминаем, кроме двух команд админа
    if (!isPrivate(msg.chat) && !store.chat(msg.chat.id).team) {
      const cmd = String(msg.text || '').trim().match(/^\/(grid|post)(?:@(\w+))?(?:\s+(\S+))?/i);
      if (!cmd || (cmd[2] && cmd[2].toLowerCase() !== me.username.toLowerCase())) return;
      if (now - msg.date * 1000 > STALE_MS || !(await byAdmin(msg))) return;
      return command(msg, cmd[1].toLowerCase(), cmd[3] || '');
    }

    const file = files.pickFile(msg);
    msg.text = String(msg.text || msg.caption || '').trim();
    const at = new Date(msg.date * 1000).toISOString();
    if (file) {
      const c = brain.cfg();
      queue(() => files.ingest({ token: token(), openaiKey: c.key, model: c.model, transcribeModel: c.transcribeModel, save: store.save }, msg, file, authorOf(msg)))
        .catch((err) => console.error('[ai-bot] файл:', err.message));
    } else if (!store.save({ chatId: msg.chat.id, msgId: msg.message_id, at, author: authorOf(msg), text: msg.text })) {
      return;   // пустое служебное или уже обработанное: Telegram иногда присылает повторно
    }
    if (now - msg.date * 1000 > STALE_MS) return;

    const cmd = msg.text.match(/^\/(\w+)(?:@(\w+))?(?:\s+(\S+))?/);
    if (cmd && cmd[2] && cmd[2].toLowerCase() !== me.username.toLowerCase()) return;   // команда другому боту
    if (cmd && ['help', 'start', 'rates', 'chart', 'grid', 'post', 'smalltalk'].includes(cmd[1].toLowerCase())) {
      return command(msg, cmd[1].toLowerCase(), cmd[3] || '');
    }

    const hasKey = !!brain.cfg().key;
    if (!addressed(msg)) {
      // В канале бот не комментирует чужие посты — только отвечает, когда позвали
      if (hasKey && msg.text && !cmd && msg.chat.type !== 'channel') await maybeSpeak(msg);
      return;
    }

    const attached = [file, files.pickFile(msg.reply_to_message)].filter(Boolean);
    const question = cleanQuestion(msg.text) || (attached.length ? 'Что в этом файле? Разбери по делу.' : '');
    if (!question) return reply(msg, 'Напишите вопрос после /ask или ответом на это сообщение.');
    // «Какой курс» — готовая сводка, всегда одной формой: модель каждый раз пересказывала бы по-новому
    const plain = attached.length ? null : lib.rateQuestion(question);
    if (plain) return reply(msg, plain === 'thb' ? lib.bahtReport(await rates.collect({ rupiah: false })) : lib.rupiahReport(await rates.collect()));
    if (!hasKey) return reply(msg, 'Пока отвечаю только про курсы: не задан ключ OpenAI. Сетка — /rates');

    await tg('sendChatAction', { chat_id: msg.chat.id, action: 'typing' }).catch(() => {});
    const deps = { token: token(), openaiKey: brain.cfg().key, transcribeModel: brain.cfg().transcribeModel };
    await answer(msg, question, await Promise.all(attached.map((f) => files.forModel(deps, f))));
  }

  async function handleUpdate(update, now = Date.now()) {
    if (update.my_chat_member) return onMembership(update.my_chat_member);
    const msg = update.message || update.channel_post;   // в канале сообщения приходят отдельным видом
    if (!msg) return;
    try {
      await onMessage(msg, now);
    } catch (err) {
      console.error('[ai-bot] не ответил:', err.message);
      if (addressed(msg) || /^\//.test(msg.text || '')) {
        await reply(msg, 'Не получилось ответить — попробуйте ещё раз чуть позже.').catch(() => {});
      }
    }
  }

  // ---------- по расписанию ----------

  /** Отправить сетку в эти чаты; вернёт те, куда дошло */
  async function sendGrid(chats, now) {
    const r = await rates.collect({ now, rupiah: false });
    // Без курса или со старым замером не публикуем: через пять минут попробуем ещё раз
    if (!r.qr.value || !r.thb || now - Date.parse(r.thb.quote.at) > MORNING_RETRY_MS) throw new Error('нет свежих курсов для сетки');
    const done = [];
    for (const c of chats) {
      try {
        await send(c.id, lib.bahtReport(r));
        done.push(c);
        console.log(`[ai-bot] сетка отправлена в «${c.title}»`);
      } catch (err) {
        console.error(`[ai-bot] сетка в «${c.title}»:`, err.message);
      }
    }
    return done;
  }

  /** Чат команды: включаем ежедневную сетку и первую шлём сразу. Один раз: выключат — не вернём. */
  async function firstGrid(now = Date.now()) {
    const team = store.chat(TEAM_CHAT);
    if (!team || store.get('first_grid') !== null || (morningTry.get('first') || 0) > now) return;
    morningTry.set('first', now + MORNING_RETRY_MS);
    store.setTeam(team.id);
    store.setMorning(team.id, true);
    if ((await sendGrid([team], now)).length) store.set('first_grid', lib.thaiDay(now));
  }

  /** Раз в день в GRID_TIME — сетка. Не вышло — повторяем, пока день не кончился. */
  async function morningPost(now = Date.now()) {
    if (lib.thaiTime(now) < GRID_TIME) return;
    const day = lib.thaiDay(now);
    const due = store.chats().filter((c) => c.morning && store.get('morning:' + c.id) !== day && (morningTry.get(c.id) || 0) <= now);
    if (!due.length) return;
    for (const c of due) morningTry.set(c.id, now + MORNING_RETRY_MS);
    for (const c of await sendGrid(due, now)) store.set('morning:' + c.id, day);
  }

  /** Отправить курс для клиентов в эти чаты. Нет свежих цен на сайте — ошибка, и никуда не уходит. */
  async function publish(chats, now) {
    const text = clientPost.caption(sitePrices(), { now, contact: siteContact() });
    const done = [], failed = [];
    for (const c of chats) {
      try {
        await tg('sendAnimation', clientPost.build(c.id, c.topic, text));
        done.push(c);
        console.log(`[ai-bot] курс для клиентов опубликован в «${c.title}»`);
      } catch (err) {
        failed.push(`«${c.title}» — ${err.message}`);
        console.error(`[ai-bot] курс для клиентов в «${c.title}»:`, err.message);
      }
    }
    return { done, failed };
  }

  /** Раз в день в POST_TIME — курс для клиентов. Повторы — как у сетки. */
  async function clientRates(now = Date.now()) {
    if (lib.thaiTime(now) < POST_TIME) return;
    const day = lib.thaiDay(now);
    const due = store.chats().filter((c) => c.post && store.get('post:' + c.id) !== day && (postTry.get(c.id) || 0) <= now);
    if (!due.length) return;
    for (const c of due) postTry.set(c.id, now + MORNING_RETRY_MS);
    for (const c of (await publish(due, now)).done) store.set('post:' + c.id, day);
  }

  /** Первый пост в главную группу — сразу, как она нашлась, не дожидаясь POST_TIME. Один раз. */
  async function firstPost(now = Date.now()) {
    const main = store.chat(store.get('main'));
    if (!main || !main.post || store.get('first_post') !== null || (postTry.get('first') || 0) > now) return;
    postTry.set('first', now + MORNING_RETRY_MS);
    const done = store.get('post:' + main.id) === lib.thaiDay(now) || (await publish([main], now)).done.length;
    if (done) store.set('first_post', lib.thaiDay(now));
  }

  async function tick(now = Date.now()) {
    await findMain().catch((err) => console.error('[ai-bot] главная группа:', err.message));
    await morningPost(now).catch((err) => console.error('[ai-bot] сетка:', err.message));
    await clientRates(now).catch((err) => console.error('[ai-bot] курс для клиентов:', err.message));
    await firstGrid(now).catch((err) => console.error('[ai-bot] первая сетка:', err.message));
    await firstPost(now).catch((err) => console.error('[ai-bot] первый пост:', err.message));
    // 23:00 по Таиланду — час фиксации: берём курс ЦБ на завтра
    if (lib.thaiHour(now) === 23) await rates.tomorrow(now).catch((err) => console.error('[ai-bot] фиксация:', err.message));
  }

  return { handleUpdate, morningPost, clientRates, findMain, firstPost, firstGrid, tick, setMe: (user) => { me = user; } };
}

/** Подключает бота к серверу. Без токена выключен, сайт работает как раньше. */
function mount(app, { baseUrl, dbFile, siteContact, sitePrices }) {
  if (!token()) {
    console.log('[ai-bot] выключен: нет TG_AI_BOT_TOKEN');
    return;
  }
  const store = openStore(dbFile);
  const bot = createBot({ store, rates: lib.createRates(store), siteContact, sitePrices });

  app.post(WEBHOOK_PATH, (req, res) => {
    const given = Buffer.from(String(req.get('X-Telegram-Bot-Api-Secret-Token') || ''));
    const expected = Buffer.from(secretFor(token()));
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return res.sendStatus(401);
    res.sendStatus(200);   // Telegram ждёт быстрый ответ, работаем после него
    bot.handleUpdate(req.body || {}).catch((err) => console.error('[ai-bot]', err.message));
  });

  // Локальный запуск и тесты не трогают боевой вебхук и не шлют сетку в канал
  if (!/^https:\/\//.test(baseUrl)) {
    console.log(`[ai-bot] нужен https-адрес сайта в PUBLIC_URL (сейчас «${baseUrl}»), к Telegram не подключаюсь`);
    return;
  }

  const start = async (attempt) => {
    try {
      const me = await telegram('getMe');
      bot.setMe(me);
      const commands = [
        { command: 'rates', description: 'QR, бат и сетка' },
        { command: 'ask', description: 'задать вопрос' },
        { command: 'chart', description: 'график QR за две недели' },
        { command: 'grid', description: `сетка сюда в ${GRID_TIME}: on / off` },
        { command: 'post', description: `курс для клиентов: now — сейчас, on / off — каждый день в ${POST_TIME}` },
        { command: 'smalltalk', description: 'болтовня в чате: on / off' },
        { command: 'help', description: 'что я умею' },
      ];
      // Меню — в личке и у админов: клиентам в группе рабочие команды показывать незачем
      await telegram('deleteMyCommands');
      for (const type of ['all_private_chats', 'all_chat_administrators']) await telegram('setMyCommands', { commands, scope: { type } });
      // Очередь не сбрасываем: в ней может лежать «бота добавили в канал»
      await telegram('setWebhook', {
        url: baseUrl + WEBHOOK_PATH, secret_token: secretFor(token()),
        allowed_updates: ['message', 'channel_post', 'my_chat_member'],
      });
      const chats = store.chats().map((c) => `«${c.title}»${c.morning ? ' (сетка)' : ''}${c.post ? ' (курс для клиентов)' : ''}`).join(', ');
      console.log(`[ai-bot] @${me.username} подключён, чаты: ${chats || 'пока нет — добавьте бота в чат'}` +
        `${me.can_read_all_group_messages ? '' : '; режим приватности включён: в группах вижу только обращения'}` +
        `${brain.cfg().key ? '' : '; нет OPENAI_API_KEY — отвечаю только про курсы'}`);
      setInterval(() => bot.tick(), 60 * 1000).unref();
      bot.tick();
    } catch (err) {
      const wait = Math.min(30 * attempt, 300);
      console.error(`[ai-bot] не подключился: ${err.message} — повторю через ${wait} с`);
      setTimeout(() => start(attempt + 1), wait * 1000).unref();
    }
  };
  start(1);
}

module.exports = { mount, createBot, secretFor, WEBHOOK_PATH };
