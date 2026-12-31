// ИИ-бот команды: курсы и сводка, свои и чужие чаты, ежедневная сетка, вопросы, память.
// В сеть тест не ходит: и биржи, и Telegram, и OpenAI подменены.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

process.env.TG_AI_BOT_TOKEN = '1:' + crypto.randomBytes(12).toString('hex');
process.env.OPENAI_API_KEY = 'test-key';
delete process.env.TG_AI_CHATS;

const lib = require('../ai-bot/rates');
const brain = require('../ai-bot/brain');
const { openStore } = require('../ai-bot/store');
const aiBot = require('../ai-bot');

const BOT = { id: 900, username: 'KometaTestBot', first_name: 'Комета', is_bot: true };
const OWNER = { id: 11, username: 'boss', first_name: 'Босс' };
const CHANNEL = { id: -1001, title: 'Реклама Kometa Exchange', type: 'channel' };
const GROUP = { id: -1002, title: 'Рабочий чат', type: 'supergroup' };
const at = (iso) => Date.parse(iso);

// Настоящие курсы ЦБ: дата, на которую выставлен, и сам курс
const CBR = { '2026-12-18': 83.2852, '2026-12-19': 83.4458, '2026-12-22': 83.2114, '2026-12-26': 81.904, '2026-12-29': 81.9726 };
const cbrOn = (day) => Object.entries(CBR).filter(([d]) => d <= day).at(-1);

let store, dbFile, net, realFetch;

const sitePrices = (time) => [
  ['USDT', 'RUB', 86.02], ['RUB', 'USDT', 1 / 87.59], ['RUB', 'THB', 1 / 2.64], ['THB', 'RUB', 2.48], ['USDT', 'THB', 33.2],
  ['THB', 'USDT', 1 / 34.8], ['RUB', 'CNY', null], ['KEY', 'USDT', 1.63], ['KEY', 'RUB', 136.66],
].map(([from, to, rate]) => ({ from, to, rate, at: time }));

beforeEach(() => {
  dbFile = path.join(os.tmpdir(), `kometa-ai-${crypto.randomBytes(6).toString('hex')}.db`);
  store = openStore(dbFile);
  net = { cbr: true, bitkub: { bid: 34.04, ask: 34.05 }, ai: [], asked: [], files: {}, inMain: 'left', site: sitePrices('2026-12-29T08:00:00Z') };
  realFetch = global.fetch;
  global.fetch = async (url, options = {}) => {
    const json = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });
    url = String(url);
    if (url.startsWith('http://127.0.0.1')) return realFetch(url, options);
    if (url.includes('XML_daily')) {
      if (!net.cbr) throw new Error('банк молчит');
      const [date, rate] = cbrOn(url.split('date_req=')[1].split('/').reverse().join('-'));
      const xml = `<ValCurs Date="${date.split('-').reverse().join('.')}"><Valute><CharCode>USD</CharCode><Nominal>1</Nominal><Value>${String(rate).replace('.', ',')}</Value></Valute></ValCurs>`;
      return { ok: true, arrayBuffer: async () => Buffer.from(xml) };
    }
    if (url.includes('daily_json')) {
      if (!net.mirror) throw new Error('зеркало молчит');
      return json(net.mirror);
    }
    if (url.includes('XML_dynamic')) return { ok: true, arrayBuffer: async () => Buffer.from(Object.entries(CBR).map(([d, v]) => `<Record Date="${d.split('-').reverse().join('.')}"><Nominal>1</Nominal><Value>${v}</Value></Record>`).join('')) };
    if (url.includes('tradingview')) return json({ s: 'ok', t: [1, 2], c: [34, 34.1], l: [33.9, 34], h: [34.1, 34.2] });
    if (url.includes('bitkub')) {
      if (!net.bitkub) throw new Error('биржа молчит');
      return json([{ highest_bid: String(net.bitkub.bid), lowest_ask: String(net.bitkub.ask), low_24_hr: '33.9', high_24_hr: '34.2' }]);
    }
    if (url.includes('indodax')) return json({ ticker: { buy: '18533', sell: '18534', low: '18489', high: '18550' } });
    if (url.includes('openai.com/v1/responses')) {
      net.asked.push(JSON.parse(options.body));
      return json(net.ai.shift() || say('ответ модели'));
    }
    if (url.includes('/getFile')) return json({ ok: true, result: { file_path: 'f.txt' } });
    if (url.includes('/file/bot')) return { ok: true, arrayBuffer: async () => Buffer.from('Сумма 150000 рублей') };
    throw new Error('нет сети: ' + url);
  };
});

afterEach(() => {
  global.fetch = realFetch;
  store.close();
  for (const suffix of ['', '-wal', '-shm']) { try { fs.unlinkSync(dbFile + suffix); } catch (_) { /* уже нет */ } }
});

const say = (text) => ({ output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });
const call = (name, args = {}) => ({ output: [{ type: 'function_call', name, call_id: 'c1', arguments: JSON.stringify(args) }] });

/** Бот с подменённым Telegram: всё отправленное видно в sent */
function makeBot({ roles = {}, fail = {} } = {}) {
  const sent = [];
  const posts = [];
  const left = [];
  const tg = async (method, body) => {
    if (method === 'leaveChat') left.push(body.chat_id);
    if (method === 'getChat') return MAIN;
    if (method === 'getChatMember' && body.user_id === BOT.id) return { status: net.inMain };
    if (method === 'getChatMember' && body.chat_id === '@Kometa_Exchange') return { status: body.user_id === OWNER.id ? 'creator' : 'member' };
    if (method === 'getChatMember') return { status: roles[body.user_id] || 'left' };
    if (fail.send && method === 'sendMessage') throw new Error('Telegram sendMessage: сбой');
    if (method === 'sendMessage') sent.push(body);
    if (method === 'sendAnimation') {
      if (fail.post) throw new Error('Telegram sendAnimation: сбой');
      posts.push(body);
    }
    return {};
  };
  const bot = aiBot.createBot({ store, rates: lib.createRates(store), tg, siteContact: () => 'Kometa_ex', sitePrices: () => net.site });
  bot.setMe(BOT);
  return { bot, sent, posts, left, fail };
}
const added = (chat, from = OWNER, state = { status: 'administrator', can_post_messages: true }) => ({ my_chat_member: { chat, from, new_chat_member: state } });
let nextId = 1;
const message = (chat, text, from = OWNER, extra = {}) => ({ message: { message_id: nextId++, date: Math.floor(Date.now() / 1000), chat, from, text, ...extra } });
const post = (text) => ({ channel_post: { message_id: nextId++, date: Math.floor(Date.now() / 1000), chat: CHANNEL, sender_chat: CHANNEL, text } });
const MAIN = { id: -1003, title: 'Kometa Exchange', username: 'Kometa_Exchange', type: 'supergroup', is_forum: true };
/** Владелец добавил бота и включил чат команды; сетка — только в первый */
async function join(bot, chat) {
  await bot.handleUpdate(added(chat));
  store.setTeam(chat.id);
  if (store.chats().length === 1) store.setMorning(chat.id, true);
}
const dm = (user) => ({ id: user.id, type: 'private' });

// ---------- курсы ----------

const SAMPLE = `Баты сейчас:

Себестоимость QR: 87,4908 ₽/USDT.

Bitkub: 34,04 bid / 34,05 ask THB за USDT, замер 17.12 в 12:29 по Таиланду — свежий.

Себестоимость с учётом комиссии покупки бата −0,25%: 2,5767 ₽/THB.
Нулевой курс USDT → бат с учётом комиссии покупки бата −0,25%: 33,9549 THB за USDT.

Предлагаемая сетка:
2% → 2,6282 ₽
3% → 2,6540 ₽
4% → 2,6798 ₽
5% → 2,7055 ₽

Предлагаемая сетка по крипте (THB за 1 USDT):
2% → 33,27 ฿
3% → 32,93 ฿
4% → 32,59 ฿
5% → 32,25 ฿`;

test('сводка совпадает с образцом владельца до знака', () => {
  const now = at('2026-12-17T05:29:00Z');
  const quote = { bid: 34.04, ask: 34.05, at: new Date(now).toISOString() };
  assert.equal(lib.bahtReport({ now, qr: { value: 87.4908 }, thb: lib.bahtOffer(quote, 87.4908) }), SAMPLE);
});

test('QR живёт по фиксации: пятничный курс — до понедельника, сутки — по Таиланду', async () => {
  const qrAt = async (iso) => (await lib.createRates(store).collect({ now: at(iso), rupiah: false })).qr.value.toFixed(2);
  assert.equal(await qrAt('2026-12-18T05:00:00Z'), '87.24');   // пятница — взятый в четверг
  // Пятница 23:59 по Таиланду — ещё старый; через минуту суббота, хотя в Москве 20:00 пятницы
  assert.equal(await qrAt('2026-12-18T16:59:00Z'), '87.24');
  for (const iso of ['2026-12-18T17:00:00Z', '2026-12-20T05:00:00Z', '2026-12-21T05:00:00Z']) assert.equal(await qrAt(iso), '87.41');
  assert.equal(await qrAt('2026-12-22T05:00:00Z'), '87.16');
});

test('с 31.12 по 11.01 QR — самая дешёвая из двух платёжек, потом снова от ЦБ', async () => {
  const on = (day, cbr) => { const q = lib.qrOn(day, cbr); return q && [q.desk, Number(q.value.toFixed(4))]; };
  assert.deepEqual(on('2026-12-30', 83), [undefined, 86.9425]);
  assert.deepEqual(on('2026-12-31', 83), ['Asia', 87.15]);
  assert.deepEqual(on('2027-01-04', 80), ['Asia', 87.15], 'ЦБ не влияет, пока оба курса заданы вручную');
  assert.deepEqual(on('2027-01-05', 83), ['Platino', 86.32]);   // Platino снова ЦБ + 4%
  assert.deepEqual(on('2027-01-05', 85), ['Asia', 87.15]);
  assert.deepEqual(on('2027-01-11', 85), ['Asia', 87.15]);
  assert.deepEqual(on('2027-01-12', 83), [undefined, 86.9425]);
  // ЦБ молчит: ручные курсы работают, а по формуле считать не из чего
  assert.deepEqual(on('2026-12-31'), ['Asia', 87.15]);
  assert.equal(lib.qrOn('2027-01-01').sure, true);
  assert.equal(lib.qrOn('2027-01-05').sure, false);
  assert.equal(lib.qrOn('2027-01-12'), null);

  const now = at('2026-12-31T07:00:00Z');
  const quote = { bid: 33.84, ask: 33.85, at: new Date(now).toISOString() };
  const qr = lib.qrOn('2026-12-31', 83.0028);
  const text = lib.bahtReport({ now, qr, thb: lib.bahtOffer(quote, qr.value) });
  assert.match(text, /^Баты сейчас:\n\nСебестоимость QR: 87,1500 ₽\/USDT \(Asia; Platino 88,0500\)\.\n\nBitkub: /);
  assert.match(text, /покупки бата −0,25%: 2,5818 ₽\/THB\./);

  const rule = (iso) => brain.instructions('Галлей', at(iso)).match(/ВРЕМЕННО[^]*?1,0475\./)?.[0];
  assert.match(rule('2026-12-31T07:00:00Z'), /С 31\.12 ПО 11\.01 .*\n.*Asia — 87,15 .* по 11\.01 включительно; Platino — 88,05 .* по 04\.01 включительно, потом курс ЦБ × 1,04\. .*\nС 12\.01 снова/);
  assert.equal(rule('2026-12-30T07:00:00Z'), undefined);
  assert.equal(rule('2027-01-11T17:00:00Z'), undefined, 'по Таиланду уже 12.01');
});

test('QR на завтра называется, только когда он решён', async () => {
  const rates = lib.createRates(store);
  assert.equal(await rates.tomorrow(at('2026-12-29T05:00:00Z')), null);               // ЦБ ещё не выставил
  assert.equal((await rates.tomorrow(at('2026-12-21T11:00:00Z'))).rate, 83.2114);      // уже выставил на 22-е
  assert.equal((await rates.tomorrow(at('2026-12-20T05:00:00Z'))).rate, 83.4458);      // воскресенье: до понедельника не изменится
  assert.equal((await rates.tomorrow(at('2026-12-29T16:00:00Z'))).rate, 81.9726);      // 23:00 — фиксация состоялась
  net.cbr = false;
  const next = await rates.collect({ now: at('2026-12-30T05:00:00Z'), rupiah: false });
  assert.equal(next.qr.cbr, 81.9726, 'взятая в 23:00 фиксация работает и без ЦБ');
});

test('ЦБ молчит — берём зеркало, но не запоминаем его', async () => {
  net.cbr = false;
  net.mirror = { Date: '2026-12-29T11:30:00+03:00', PreviousDate: '2026-12-26T11:30:00+03:00', Valute: { USD: { Nominal: 1, Value: 81.9726, Previous: 81.904 } } };
  const rates = lib.createRates(store);
  assert.equal((await rates.cbrFor('2026-12-28')).rate, 81.904, 'завтрашний курс раньше времени не берём');
  net.cbr = true;
  assert.equal((await rates.cbrFor('2026-12-28')).mirror, undefined);
});

test('нет источника — нет числа', async () => {
  const now = at('2026-12-22T05:00:00Z');
  net.cbr = false; net.bitkub = null;
  assert.match(lib.bahtReport(await lib.createRates(store).collect({ now, rupiah: false })), /нет курса ЦБ/);
  net.cbr = true;
  assert.match(lib.bahtReport(await lib.createRates(store).collect({ now, rupiah: false })), /Bitkub не отвечает/);
});

test('общий вопрос — готовая сводка, частный — модели', () => {
  for (const q of ['какой курс', 'дай сетку', 'что по бату?', 'курс биткуба']) assert.equal(lib.rateQuestion(q), 'thb', q);
  assert.equal(lib.rateQuestion('что по рупии'), 'idr');
  for (const q of ['посчитай 300000 рублей в баты', 'какой QR завтра', 'почему курс вырос', 'курс биткоина', 'привет']) assert.equal(lib.rateQuestion(q), null, q);
});

// ---------- свои и чужие чаты ----------

test('чужой добавил бота первым — бот выходит, владельцем его не считает и курсов не даёт', async () => {
  const { bot, sent, left } = makeBot({ roles: { 66: 'creator' } });
  const foreign = { id: -5, title: 'Чужой', type: 'group' };
  const stranger = { id: 66, username: 'thief' };
  await bot.handleUpdate(added(foreign, stranger));
  assert.deepEqual([left, store.chats().length, store.get('owner')], [[-5], 0, null]);
  for (const text of ['/grid on', '/post on', '/rates']) await bot.handleUpdate(message(foreign, text, stranger));
  assert.equal(sent.length, 0);
  for (const text of ['/start', '/rates', 'какой курс', '/grid on']) {
    await bot.handleUpdate(message(dm(stranger), text, stranger));
  }
  assert.equal(sent.length, 1, 'на поток сообщений — один ответ в полминуты');
  assert.equal(sent[0].text.replace(/<[^>]+>/g, ''), `☄️ Kometa Exchange

Здравствуйте! По вопросам обмена обращайтесь к нашему менеджеру:
🚀 https://t.me/Kometa_ex

💲 Рубли, USDT и баты: подскажем курс и поможем с обменом.

🤩 Деньги на нужной орбите.`);
  assert.equal(sent[0].reply_markup.inline_keyboard[0][0].url, 'https://t.me/Kometa_ex');
  assert.equal(store.recent(66, 10).length, 0, 'чужую переписку не храним');
  // Аккаунт оператора с сайта — свой, даже если он не админ группы
  await bot.handleUpdate(added(GROUP, { id: 12, username: 'kometa_EX' }));
  assert.deepEqual([store.chats().length, store.get('owner')], [1, '12']);
});

test('первый свой — владелец, его первый чат получает сетку, чужие чаты не подключаются', async () => {
  const { bot, sent } = makeBot();
  await join(bot, CHANNEL);
  await bot.handleUpdate(added({ id: -5, title: 'Чужой', type: 'group' }, { id: 66 }));
  await join(bot, GROUP);
  assert.deepEqual(store.chats().map((c) => [c.title, c.morning]), [['Реклама Kometa Exchange', 1], ['Рабочий чат', 0]]);
  await bot.handleUpdate(message({ id: -5, type: 'group' }, '/rates', { id: 66 }));
  assert.equal(sent.length, 0, 'в чужом чате бот молчит');
  await bot.handleUpdate(added(CHANNEL, OWNER, { status: 'left' }));
  assert.equal(store.chat(CHANNEL.id), null);
});

test('анонимного админа не узнать: чат не подключаем', async () => {
  const { bot, left } = makeBot();
  const anonymous = { id: 1087968824, is_bot: true, username: 'GroupAnonymousBot' };
  await bot.handleUpdate(added(GROUP, anonymous));
  assert.deepEqual([left, store.chats().length], [[GROUP.id], 0]);
  // Кроме главной группы: она своя, кто бы ни добавил
  await bot.handleUpdate(added(MAIN, anonymous));
  assert.deepEqual([store.chat(MAIN.id).post, store.get('owner')], [1, null]);
});

test('в личке отвечаем команде; посторонний и подписчик канала курсов не видят', async () => {
  const { bot, sent } = makeBot({ roles: { 21: 'administrator', 22: 'member' } });
  await join(bot, CHANNEL);
  await bot.handleUpdate(message(dm({ id: 21 }), 'какой курс', { id: 21 }));
  assert.match(sent.pop().text, /^Баты сейчас/);
  for (const id of [22, 23]) {
    await bot.handleUpdate(message(dm({ id }), 'какой курс', { id }));
    const { text } = sent.pop();
    assert.match(text, /t\.me\/Kometa_ex/);
    assert.doesNotMatch(text, /₽/);
  }
  assert.equal(net.asked.length, 0);
});

// ---------- ежедневная сетка ----------

test('сетка — в 14:00 по Таиланду, один раз, только в свой чат', async () => {
  const { bot, sent } = makeBot();
  await join(bot, CHANNEL);
  await join(bot, GROUP);
  await bot.morningPost(at('2026-12-29T06:59:00Z'));
  assert.equal(sent.length, 0, '13:59 — рано');
  await bot.morningPost(at('2026-12-29T07:00:00Z'));
  await bot.morningPost(at('2026-12-29T07:10:00Z'));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat_id, String(CHANNEL.id));
  assert.match(sent[0].text, /^Баты сейчас:\n\nСебестоимость QR: 85,8663 ₽\/USDT\./);
  await bot.morningPost(at('2026-12-30T07:00:00Z'));
  assert.equal(sent.length, 2, 'назавтра — снова');
});

test('чат команды: сетка сразу, дальше каждый день в 14:00; выключенная сама не включается', async () => {
  const { bot, sent, fail } = makeBot();
  const team = { id: -5513316242, title: 'Реклама Kometa Exchange', type: 'group' };
  await bot.firstGrid(at('2026-12-29T00:00:00Z'));
  assert.equal(sent.length, 0, 'бота там ещё нет');
  await bot.handleUpdate(added(team));
  await bot.handleUpdate(added(GROUP));
  fail.send = true;
  await bot.firstGrid(at('2026-12-29T00:01:00Z'));
  fail.send = false;
  await bot.firstGrid(at('2026-12-29T00:06:00Z'));
  await bot.firstGrid(at('2026-12-29T00:20:00Z'));
  assert.deepEqual(sent.map((m) => m.chat_id), ['-5513316242']);
  assert.match(sent[0].text, /^Баты сейчас:/);
  await bot.morningPost(at('2026-12-29T07:00:00Z'));
  assert.deepEqual(sent.map((m) => m.chat_id), ['-5513316242', '-5513316242'], 'в 14:00 — по расписанию и только туда');
  await bot.handleUpdate(message(team, '/grid off'));
  await bot.firstGrid(at('2026-12-30T00:20:00Z'));
  assert.equal(store.chat(team.id).morning, 0);
});

test('не вышло — повтор через пять минут, без свежих курсов не публикуем', async () => {
  const { bot, sent, fail } = makeBot({ fail: { send: true } });
  await join(bot, CHANNEL);
  await bot.morningPost(at('2026-12-29T07:00:00Z'));
  fail.send = false;
  net.bitkub = null;   // остался только ответ биржи пятиминутной давности и старше
  await assert.rejects(bot.morningPost(at('2026-12-29T07:20:00Z')), /нет свежих курсов/);
  assert.equal(sent.length, 0);
  net.bitkub = { bid: 34, ask: 34.01 };
  await bot.morningPost(at('2026-12-29T07:22:00Z'));
  assert.equal(sent.length, 0, 'пять минут ещё не прошли');
  await bot.morningPost(at('2026-12-29T07:25:00Z'));
  assert.equal(sent.length, 1);
});

test('/grid выключает и включает сетку; включённая днём придёт завтра', async () => {
  const { bot, sent } = makeBot();
  await join(bot, CHANNEL);
  await bot.handleUpdate(post('/grid off'));
  assert.equal(store.chat(CHANNEL.id).morning, 0);
  await join(bot, GROUP);
  await bot.handleUpdate(message(GROUP, '/grid@KometaTestBot on'));
  assert.equal(store.chat(GROUP.id).morning, 1);
  assert.match(sent.at(-1).text, /включена/);
  await bot.handleUpdate(message(GROUP, '/grid@OtherBot off'));
  assert.equal(store.chat(GROUP.id).morning, 1, 'команда другому боту');
});

test('новый чат: бот молчит, ничего не запоминает и слушает только админа', async () => {
  const { bot, sent, posts } = makeBot({ roles: { 21: 'administrator', 22: 'member' } });
  await bot.handleUpdate(added(GROUP));
  for (const text of ['/rates', '/chart', '/help', '@KometaTestBot какой курс', 'Комета, какая себестоимость?', '/grid', '/grid on']) {
    await bot.handleUpdate(message(GROUP, text, { id: 22 }));
  }
  await bot.handleUpdate(message(GROUP, '/rates', { id: 21 }));
  await bot.morningPost(at('2026-12-29T07:00:00Z'));
  await bot.clientRates(at('2026-12-29T08:30:00Z'));
  assert.equal(sent.length + posts.length + net.asked.length, 0);
  assert.equal(store.recent(GROUP.id, 10).length, 0, 'переписку клиентов не храним');
  // Участник такого чата и в личке курсов команды не получит
  await bot.handleUpdate(message(dm({ id: 21 }), 'какой курс', { id: 21 }));
  assert.doesNotMatch(sent.pop().text, /₽/);
  await bot.handleUpdate(message(GROUP, '/grid on', { id: 21 }));
  assert.deepEqual([store.chat(GROUP.id).team, store.chat(GROUP.id).morning], [1, 1]);
  await bot.handleUpdate(message(GROUP, '/rates', { id: 22 }));
  assert.match(sent.at(-1).text, /^Баты сейчас/);
});

// ---------- курс для клиентов ----------

const CLIENT_POST = `☄️ Курс на 29.12

USDT → рубли: 1 USDT = 86,02₽
Рубли → USDT: 1 USDT = 87,59₽
Рубли → баты: 1 ฿ = 2,64₽
Баты → рубли: 1 ฿ = 2,48₽
USDT → баты: 1 USDT = 33,2฿
Баты → USDT: 1 USDT = 34,8฿
Рубли → юани: 1 ¥ = курс по запросу
USDT → юани: 1 ₮ = курс по запросу
Баты → юани: 1 ¥ = курс по запросу

💲 Баты выдаём через банкомат по QR-коду, переводом или доставкой по Паттайе. Рубли отправляем на карту любого банка РФ. Юани уходят моментально на Alipay.

✔️ Выкупаем ключи TF2 (Team Fortress 2 — Mann Co. Supply Crate Key): 1 ключ = 1,63 USDT или 136,66 ₽. Передача через обмен в Steam, оплата после получения.

🚀 Менеджер @Kometa_ex
❤️ Отзывы и обсуждения — здесь

🤩 Kometa Exchange — деньги на нужной орбите.`;
const plain = (html) => html.replace(/<[^>]+>/g, '');

test('главная группа: каждый день в 15:30 видео и цены сайта в теме 5, слово в слово по образцу', async () => {
  const { bot, sent, posts } = makeBot();
  await bot.handleUpdate(added(MAIN));
  await bot.clientRates(at('2026-12-29T08:29:00Z'));
  assert.equal(posts.length, 0, '15:29 — рано');
  await bot.clientRates(at('2026-12-29T08:30:00Z'));
  await bot.clientRates(at('2026-12-29T08:40:00Z'));
  assert.equal(posts.length, 1);
  const form = posts[0];
  assert.deepEqual([form.get('chat_id'), form.get('message_thread_id'), form.get('parse_mode')], [String(MAIN.id), '5', 'HTML']);
  assert.equal(plain(form.get('caption')), CLIENT_POST);
  assert.ok(plain(form.get('caption')).length <= 1024, 'предел подписи в Telegram');
  assert.ok(form.get('animation').size > 100000);
  // Сетке с себестоимостью здесь не место, даже если её попросят
  await bot.morningPost(at('2026-12-29T07:00:00Z'));
  await bot.handleUpdate(message(MAIN, '/grid on', undefined, { sender_chat: MAIN }));
  assert.equal(store.chat(MAIN.id).team, 0);
  assert.ok(sent.every((m) => !/Себестоимость QR/.test(m.text)));
  net.site = sitePrices('2026-12-30T08:00:00Z');
  await bot.clientRates(at('2026-12-30T08:30:00Z'));
  assert.match(plain(posts[1].get('caption')), /Курс на 30\.12/);
});

test('нет курса или он устарел — поста нет, пока сайт не обновится', async () => {
  const { bot, posts, fail } = makeBot();
  await bot.handleUpdate(added(MAIN));
  net.site = sitePrices('2026-12-28T19:00:00Z');
  await assert.rejects(bot.clientRates(at('2026-12-29T08:30:00Z')), /устарел/);
  net.site = sitePrices('2026-12-29T08:00:00Z').filter((p) => p.from !== 'THB');
  await assert.rejects(bot.clientRates(at('2026-12-29T08:35:00Z')), /нет курса THB → RUB/);
  net.site = sitePrices('2026-12-29T08:00:00Z').filter((p) => p.from !== 'KEY');
  fail.post = true;
  await bot.clientRates(at('2026-12-29T08:40:00Z'));
  fail.post = false;
  await bot.clientRates(at('2026-12-29T08:42:00Z'));
  assert.equal(posts.length, 0, 'пять минут ещё не прошли');
  await bot.clientRates(at('2026-12-29T08:45:00Z'));
  assert.equal(posts.length, 1);
  assert.doesNotMatch(posts[0].get('caption'), /ключ/, 'ключи сняты с сайта — нет их и в посте');
});

test('главную группу бот находит сам и сразу выкладывает первый пост — один раз', async () => {
  const { bot, posts, fail } = makeBot();
  const early = (m) => at('2026-12-29T01:00:00Z') + m * 60000;   // 8:00 по Таиланду
  net.site = sitePrices('2026-12-29T00:30:00Z');
  await bot.findMain();
  await bot.firstPost(early(0));
  assert.deepEqual([store.chats().length, posts.length], [0, 0], 'бота в группе нет');
  net.inMain = 'administrator';
  await bot.findMain();
  await bot.findMain();
  assert.deepEqual(store.chats().map((c) => [c.id, c.post, c.topic, c.team]), [[String(MAIN.id), 1, 5, 0]]);
  fail.post = true;
  await bot.firstPost(early(1));
  fail.post = false;
  await bot.firstPost(early(2));
  assert.equal(posts.length, 0, 'повтор — через пять минут');
  await bot.firstPost(early(6));
  await bot.firstPost(early(20));
  assert.equal(posts.length, 1);
  await bot.clientRates(at('2026-12-29T08:30:00Z') - 7200000);
  net.site = sitePrices('2026-12-29T08:00:00Z');
  await bot.clientRates(at('2026-12-29T08:30:00Z'));
  assert.equal(posts.length, 2, 'в 15:30 — обычный пост');
});

test('/post now публикует сразу: из лички — во все группы с курсом, чужому — нет', async () => {
  const { bot, sent, posts, fail } = makeBot({ roles: { 22: 'member' } });
  net.site = sitePrices(new Date().toISOString());
  await bot.handleUpdate(message(dm(OWNER), '/post now'));
  assert.match(sent.pop().text, /некуда/);
  await bot.handleUpdate(added(MAIN));
  await bot.handleUpdate(added(GROUP));
  await bot.handleUpdate(added(CHANNEL));
  store.setPost(CHANNEL.id, true);
  const stranger = { id: 66, username: 'thief' };
  await bot.handleUpdate(message(dm(stranger), '/post now', stranger));
  await bot.handleUpdate(message(MAIN, '/post now', { id: 22 }));
  assert.equal(posts.length, 0);
  assert.match(sent.pop().text, /менеджеру/);
  await bot.handleUpdate(message(dm(OWNER), '/post now'));
  assert.deepEqual(posts.map((f) => [f.get('chat_id'), f.get('message_thread_id')]), [[String(MAIN.id), '5'], [String(CHANNEL.id), null]]);
  assert.match(sent.pop().text, /Опубликовал: «Kometa Exchange», «Реклама Kometa Exchange»/);
  // Из самой группы — только в неё и без лишнего ответа клиентам; тема у главной своя
  await bot.handleUpdate(message(MAIN, '/post now', undefined, { sender_chat: MAIN, is_topic_message: true, message_thread_id: 9 }));
  assert.deepEqual([posts.length, posts[2].get('message_thread_id'), sent.length], [3, '5', 0]);
  fail.post = true;
  await bot.handleUpdate(message(dm(OWNER), '/post now'));
  assert.match(sent.pop().text, /Не получилось: «Kometa Exchange» — .*сбой/);
  assert.equal(store.get('post:' + MAIN.id), null, 'ежедневный пост в 15:30 остаётся');
});

test('/post on включает курс в теме, где написана команда', async () => {
  const { bot, sent, posts } = makeBot({ roles: { 22: 'member' } });
  await bot.handleUpdate(added(GROUP));
  await bot.handleUpdate(message(GROUP, '/post on', { id: 22 }));
  assert.equal(store.chat(GROUP.id).post, 0, 'не админ');
  await bot.handleUpdate(message(GROUP, '/post on', OWNER, { is_topic_message: true, message_thread_id: 77 }));
  assert.deepEqual([store.chat(GROUP.id).post, store.chat(GROUP.id).topic, store.chat(GROUP.id).team], [1, 77, 0]);
  assert.equal(sent.at(-1).message_thread_id, 77);
  await bot.clientRates(at('2026-12-29T08:30:00Z'));
  assert.equal(posts.at(-1).get('message_thread_id'), '77');
  await bot.handleUpdate(message(GROUP, '/post off'));
  assert.equal(store.chat(GROUP.id).post, 0);
});

// ---------- вопросы и память ----------

test('канал: на обращение отвечает, посты без обращения не комментирует', async () => {
  const { bot, sent } = makeBot();
  await join(bot, CHANNEL);
  await bot.handleUpdate(post('Новая реклама: меняем рубли на баты за 15 минут'));
  assert.equal(sent.length + net.asked.length, 0);
  await bot.handleUpdate(post('@KometaTestBot какой курс'));
  assert.match(sent[0].text, /^Баты сейчас/);
});

test('модель получает курсы инструментом, приёмка для неё — только QR', async () => {
  const { bot, sent } = makeBot();
  await join(bot, GROUP);
  net.ai = [call('get_rates'), say('Себестоимость 10 000 ฿ — 25 288 ₽')];
  await bot.handleUpdate(message(GROUP, '/ask посчитай 10000 бат'));
  assert.equal(sent[0].text, 'Себестоимость 10 000 ฿ — 25 288 ₽');
  const [first, second] = net.asked;
  assert.equal(first.store, false);
  assert.match(first.input[0].content[0].text, /Вопрос: посчитай 10000 бат/);
  const facts = JSON.parse(second.input.at(-1).output);
  assert.ok(facts.qr['себестоимость_руб_за_usdt'] > 80);
  assert.equal(facts['бат'].bitkub_за_7_дней['максимум'], 34.2);
  assert.match(facts['рупия']['готовая_сводка'], /Indodax/);
  assert.doesNotMatch(JSON.stringify(facts), /SBP|СБП|MG_Asia|Каньон|Rapira/i);
  // Названия платёжек — только на время временного правила
  const usual = await brain.ratesForModel(lib.createRates(store), at('2026-12-22T05:00:00Z'));
  assert.doesNotMatch(JSON.stringify(usual), /Asia|Platino|платёжк/i);
  assert.ok(usual.qr['себестоимость_руб_за_usdt'] > 80);
});

test('сбой инструмента и сбой модели не роняют бота', async () => {
  const { bot, sent } = makeBot();
  await join(bot, GROUP);
  net.ai = [call('chat_period', { from: 'вчера', to: null, limit: null }), say('Уточните дату')];
  await bot.handleUpdate(message(GROUP, '/ask что было вчера?'));
  assert.match(JSON.parse(net.asked[1].input.at(-1).output)['ошибка'], /дата нужна/);
  net.ai = [{ get output() { throw new Error('сломано'); } }];
  await bot.handleUpdate(message(GROUP, '/ask ещё вопрос'));
  assert.match(sent.at(-1).text, /Не получилось ответить/);
});

test('переписка находится по началу слова и не утекает в чужой чат', async () => {
  const other = { id: -1003, title: 'Второй чат', type: 'supergroup' };
  const { bot } = makeBot({ roles: {} });
  await join(bot, GROUP);
  await join(bot, other);
  store.set('smalltalk:' + GROUP.id, 'off');
  net.ai = [say('{"влезать": false}')];
  await bot.handleUpdate(message(GROUP, 'договорились: лимиты по QR 300 тысяч', { id: 31, username: 'anna' }));
  const search = async (chat) => {
    net.asked = [];
    net.ai = [call('search_chat', { query: 'лимит', limit: null }), say('ок')];
    await bot.handleUpdate(message(chat, '/ask какие у нас ограничения?'));
    return net.asked[1].input.at(-1).output;
  };
  assert.match(await search(GROUP), /@anna.*300 тысяч/);
  assert.match(await search(other), /ничего_не_найдено/);
  assert.match(await search(dm(OWNER)), /300 тысяч/, 'владелец в личке видит свои чаты');
});

test('файл разбирается сразу, а вопрос ответом на него получает сам файл', async () => {
  const { bot } = makeBot();
  await join(bot, GROUP);
  const doc = { file_id: 'f1', file_name: 'чек.txt', mime_type: 'text/plain', file_size: 40 };
  net.ai = [say('Чек на 150 000 рублей')];
  const sentFile = message(GROUP, undefined, { id: 31, username: 'anna' }, { document: doc });
  await bot.handleUpdate(sentFile);
  for (let i = 0; i < 50 && !store.recent(GROUP.id, 5).length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.match(store.recent(GROUP.id, 5)[0].text, /^\[файл «чек\.txt».*\n?Чек на 150 000/s);
  net.asked = [];
  await bot.handleUpdate(message(GROUP, '@KometaTestBot', OWNER, { reply_to_message: sentFile.message }));
  assert.match(JSON.stringify(net.asked[0].input[0].content[1]), /Сумма 150000 рублей/);
});

test('повторное и залежавшееся сообщение второй раз не отвечаем', async () => {
  const { bot, sent } = makeBot();
  await join(bot, GROUP);
  const update = message(GROUP, '/rates');
  await bot.handleUpdate(update);
  await bot.handleUpdate(update);
  assert.equal(sent.length, 1);
  await bot.handleUpdate(message(GROUP, '/rates'), Date.now() + 20 * 60 * 1000);
  assert.equal(sent.length, 1);
});

test('группа стала супергруппой — настройки и память переезжают', async () => {
  const { bot } = makeBot();
  await join(bot, { ...GROUP, type: 'group' });
  store.save({ chatId: GROUP.id, msgId: 1, author: 'a', text: 'старое' });
  await bot.handleUpdate(message(GROUP, undefined, OWNER, { migrate_to_chat_id: -100777 }));
  assert.equal(store.chat(-100777).morning, 1);
  assert.equal(store.recent(-100777, 5)[0].text, 'старое');
});

// ---------- сервер ----------

test('адрес бота принимает только запросы Telegram', async () => {
  const app = express();
  app.use(express.json());
  const file = dbFile + '.web';
  aiBot.mount(app, { baseUrl: 'http://127.0.0.1', dbFile: file, siteContact: () => '' });
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const hit = async (secret) => (await fetch(`http://127.0.0.1:${server.address().port}${aiBot.WEBHOOK_PATH}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret }, body: '{}',
  })).status;
  assert.equal(await hit('wrong'), 401);
  assert.equal(await hit(aiBot.secretFor(process.env.TG_AI_BOT_TOKEN)), 200);
  server.close();
});
