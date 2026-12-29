// Автоматическое получение базовых курсов.
// Официальные курсы: open.er-api.com (бесплатно, без ключа) — валюты к USD.
// Реальные рыночные курсы THB и RUB присылает бот оператора (Bitkub и стакан Bybit P2P),
// потому что официальный курс рубля далёк от того, по которому идут сделки.
// USDT считается равным USD (1:1).

const { getSetting, setSetting } = require('./db');

const REFRESH_MS = 15 * 60 * 1000; // раз в 15 минут

let baseRates = null;   // { THB: 36.2, RUB: 79.5, CNY: 7.1, USD: 1, USDT: 1, ... }
let updatedAt = null;
let marketInfo = { used: false, usdt_thb: null, rub_usdt: null, at: null, error: null };
let marketMargins = null;   // { qr, tbank, global } — проценты, заданные в боте

// Закупочная цена ключей TF2, посчитанная ботом: цена на китайской площадке,
// делённая на курс юаня с маржой. Сайт её не считает и не применяет к
// направлениям — держит, чтобы оператор видел цифру там же, где остальные курсы.
let keysPrice = null;
// Готовые цены клиенту по направлениям: { RUB_THB: { rate: 0.369, at: '…' } }.
// Каждая цена помнит, когда её подтвердил оператор.
let clientRates = null;

// Цены по каналам оплаты: { RUB_THB: { qr: {rate, at}, tbank: …, bank: … } }.
// Клиент присылает рубли одним из трёх способов, и каждый стоит по-своему.
let channelRates = null;

// Каналы приёма рублей, которые сейчас скрыты: Т-Банк и «любой банк» (GlobalTrade).
// С 29.12.2026 рубли принимаем только через QR СБП. Чтобы вернуть канал, нужно
// убрать его отсюда и включить в боте (ACTIVE_RUB_CHANNELS в rules/deal_rules.py).
const HIDDEN_CHANNELS = new Set(['tbank', 'bank']);
const channelVisible = channel => !HIDDEN_CHANNELS.has(channel);

// Валюты, себестоимость которых известна от бота: батовая нога от биржи,
// рублёвая от Т-Банка, юаневая от стакана. USDT тут всегда — он единица счёта.
//
// Остальное в таблице курсов приходит из справочника валют и к тому, почём
// стол реально покупает, отношения не имеет. Считать от такого «курса» свою
// маржу — тот же способ уйти в минус, от которого мы избавлялись.
// Ноги себестоимости, как их присылает бот: сколько единиц валюты в одном USDT.
// Держим отдельно от справочной таблицы курсов, и вот почему: справочник тянется
// из внешнего источника, а он бывает недоступен. Пока себестоимость лежала там,
// вместе с ним отваливался и расчёт по своей марже — хотя все нужные числа
// уже пришли от бота и никакого справочника не требуют.
let marketLegs = { USDT: 1, USD: 1 };

function noteMarketCurrency(code, value) {
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) marketLegs[code] = num;
}

// Известна ли настоящая себестоимость этой валюты. Справочный курс сюда не
// годится: он говорит о мировом рынке, а не о том, почём покупает стол.
function hasRealCost(code) {
  return Object.prototype.hasOwnProperty.call(marketLegs, code);
}

// Направления, где старая цена бессмысленна. Юань стол не котирует постоянно:
// курс называется по запросу, и показывать вчерашний — обманывать клиента.
// Юань стол не котирует постоянно: курс называется по запросу.
//
// Выкуп ключей сюда не входит намеренно. Цену ключа на площадке держит
// маркетмейкер, и она стоит неделями — прошлая цена остаётся верной куда
// дольше, чем живёт объявление юаневого мейкера.
const PERISHABLE_DIRECTIONS = ['RUB_CNY', 'USDT_CNY', 'THB_CNY', 'CNY_RUB', 'CNY_USDT', 'CNY_THB'];

// Восстановление после перезапуска
try {
  const saved = getSetting('base_rates');
  if (saved) {
    const parsed = JSON.parse(saved);
    baseRates = parsed.rates;
    updatedAt = parsed.updatedAt;
  }
} catch (_) { /* игнорируем битые данные */ }

// Цены оператора переживают перезапуск: они хранятся отдельно от последнего
// присланного набора, потому что накапливаются от отправки к отправке.
try {
  const saved = getSetting('client_rates');
  if (saved) clientRates = JSON.parse(saved);
  const savedChannels = getSetting('client_channel_rates');
  if (savedChannels) channelRates = JSON.parse(savedChannels);
} catch (_) { /* игнорируем битые данные */ }

// Цены, присланные ботом, действуют и сразу после перезапуска: они не зависят
// от того, удалось ли сходить за справочными курсами.
try { applyPushedBoard(); } catch (_) { /* пустой или битый набор */ }

// Последний набор курсов, присланный ботом оператора
function pushedBoard() {
  try {
    const saved = getSetting('agent_board');
    return saved ? JSON.parse(saved) : null;
  } catch (_) {
    return null;
  }
}

// Курсы, присланные ботом, живут до следующей проверки оператора и не зависят
// от того, доступен ли агент снаружи.
// Слияние присланного набора с тем, что уже стоит на витрине.
// Цена, которой в новом наборе нет, остаётся прежней: бот мог не достучаться
// до биржи, и это не повод убирать направление. Исключение — юань: там курс
// называется по запросу, и вчерашнее число только введёт клиента в заблуждение.
function mergeClientRates(fresh, receivedAt) {
  // Начинаем с того, что уже показывается.
  const merged = { ...(clientRates || {}) };
  // Скоропортящиеся направления живут только в текущем наборе.
  for (const key of PERISHABLE_DIRECTIONS) delete merged[key];
  // Записываем присланные цены вместе с моментом проверки.
  for (const [key, value] of Object.entries(fresh || {})) {
    const rate = Number(value);
    if (Number.isFinite(rate) && rate > 0) merged[key] = { rate, at: receivedAt };
  }
  // Сохраняем, чтобы витрина пережила перезапуск сервера.
  setSetting('client_rates', JSON.stringify(merged));
  return merged;
}

// То же слияние для цен по каналам оплаты: канал, которого нет в новом наборе,
// сохраняет прежнюю цену, а исчезнувшее направление — прежние каналы.
function mergeChannelRates(fresh, receivedAt) {
  const merged = { ...(channelRates || {}) };
  for (const key of PERISHABLE_DIRECTIONS) delete merged[key];
  for (const [direction, byChannel] of Object.entries(fresh || {})) {
    // Цена скрытого канала в запасе не нужна: к его возвращению она устареет
    const kept = Object.fromEntries(Object.entries(merged[direction] || {}).filter(([channel]) => channelVisible(channel)));
    for (const [channel, value] of Object.entries(byChannel || {})) {
      if (!channelVisible(channel)) continue;
      const rate = Number(value);
      if (Number.isFinite(rate) && rate > 0) kept[channel] = { rate, at: receivedAt };
    }
    merged[direction] = kept;
  }
  setSetting('client_channel_rates', JSON.stringify(merged));
  return merged;
}

// ---------- Маржа из админки ----------
//
// Цены считает бот, и маржа живёт у него. Админка только просит её поменять:
// бот забирает просьбу, пересчитывает цены и присылает новый набор. Так в
// Telegram и на сайте всегда одна и та же цифра.
//
// Ключ — имя маржи у бота. Одна маржа может стоять в двух направлениях сразу.
const MARGINS = [
  { key: 'margin_qr2', current: m => m.qr2, pairs: ['RUB_THB'] },
  { key: 'margin_rub_sale', current: m => m.rub_sale, pairs: ['THB_RUB'] },
  { key: 'margin_usdt_qr', current: m => m.usdt_qr, pairs: ['RUB_USDT'] },
  { key: 'margin_usdt_buy', current: m => m.usdt_buy, pairs: ['USDT_RUB'] },
  { key: 'margin_thb_usdt', current: m => m.thb_usdt, pairs: ['USDT_THB', 'THB_USDT'] },
  { key: 'margin_cny_usdt', current: m => m.cny_sale, pairs: ['USDT_CNY'] },
  { key: 'margin_cny_fiat', current: m => m.cny_fiat, pairs: ['RUB_CNY', 'THB_CNY'] },
  { key: 'margin_keys', current: () => keysPrice?.margin_percent, pairs: ['KEY_USDT', 'KEY_RUB'] },
];
// Больше половины цены маржой не бывает: такое число — опечатка
const MARGIN_MAX = 50;

function marginRequests() {
  try { return JSON.parse(getSetting('margin_requests') || '{}') || {}; } catch (_) { return {}; }
}

function currentMargin(margin) {
  const value = marketMargins ? margin.current(marketMargins) : null;
  return value != null && Number.isFinite(Number(value)) ? Number(value) : null;
}

// Маржи для админки: что стоит сейчас и что ещё ждёт бота
function marginsInfo() {
  const asked = marginRequests();
  return MARGINS.map(margin => ({
    key: margin.key,
    pairs: margin.pairs,
    value: currentMargin(margin),
    requested: asked[margin.key]?.value ?? null,
    requested_at: asked[margin.key]?.at ?? null,
  }));
}

function requestMargins(changes) {
  const asked = marginRequests();
  const entries = Object.entries(changes || {});
  if (!entries.length) throw new Error('Нечего сохранять');
  for (const [key, raw] of entries) {
    const margin = MARGINS.find(m => m.key === key);
    if (!margin) throw new Error('Такой маржи нет');
    const value = raw === '' || raw === null ? NaN : Number(raw);
    if (!Number.isFinite(value) || value < 0 || value > MARGIN_MAX) throw new Error(`Маржа — число от 0 до ${MARGIN_MAX}`);
    // Вернули то, что и так стоит, — просить не о чем
    if (value === currentMargin(margin)) delete asked[key];
    else asked[key] = { value, at: new Date().toISOString() };
  }
  setSetting('margin_requests', JSON.stringify(asked));
}

// Бот прислал набор уже с новой маржой — просьба выполнена
function settleMarginRequests() {
  const asked = marginRequests();
  const waiting = Object.fromEntries(Object.entries(asked).filter(([key, request]) => {
    const margin = MARGINS.find(m => m.key === key);
    return margin && currentMargin(margin) !== request.value;
  }));
  if (Object.keys(waiting).length !== Object.keys(asked).length) setSetting('margin_requests', JSON.stringify(waiting));
}

function applyPushedBoard() {
  const board = pushedBoard();
  if (!board) return false;
  // Цены клиенту приходят готовыми — сайт их не пересчитывает
  const receivedAt = board.received_at || new Date().toISOString();
  clientRates = board.client && typeof board.client === 'object'
    ? mergeClientRates(board.client, receivedAt)
    : clientRates;
  channelRates = board.client_channels && typeof board.client_channels === 'object'
    ? mergeChannelRates(board.client_channels, receivedAt)
    : channelRates;
  noteMarketCurrency('THB', board.usdt_thb);
  noteMarketCurrency('RUB', board.rub_usdt);
  noteMarketCurrency('CNY', board.cny_per_usdt);
  if (baseRates) {
    if (board.usdt_thb) baseRates.THB = board.usdt_thb;
    if (board.rub_usdt) baseRates.RUB = board.rub_usdt;
    if (board.cny_per_usdt) baseRates.CNY = board.cny_per_usdt;
  }
  marketMargins = board.margins || null;
  keysPrice = board.keys || null;
  settleMarginRequests();
  marketInfo = {
    used: true,
    source: 'bot',
    usdt_thb: board.usdt_thb ?? null,
    rub_usdt: board.rub_usdt ?? null,
    margins: marketMargins,
    at: board.received_at || null,
    error: null,
  };
  if (baseRates) setSetting('base_rates', JSON.stringify({ rates: baseRates, updatedAt: new Date().toISOString() }));
  return true;
}

// Подмена официальных курсов THB и RUB рыночными данными агента.
// Курсы у агента выражены в единицах за 1 USDT, а базовая таблица — за 1 USD,
// и поскольку USDT считается равным USD, значения подставляются напрямую.
async function applyMarketRates(rates) {
  // Присланный ботом набор важнее опроса: оператор подтвердил его вручную
  const board = pushedBoard();
  if (board && (board.usdt_thb || board.rub_usdt)) {
    if (board.usdt_thb) rates.THB = board.usdt_thb;
    if (board.rub_usdt) rates.RUB = board.rub_usdt;
    if (board.cny_per_usdt) rates.CNY = board.cny_per_usdt;
    noteMarketCurrency('THB', board.usdt_thb);
    noteMarketCurrency('RUB', board.rub_usdt);
    noteMarketCurrency('CNY', board.cny_per_usdt);
    // Цены оператора здесь уже применены при получении набора, повторно их
    // сливать не нужно: иначе у каждой сменится отметка времени.
    marketMargins = board.margins || null;
    marketInfo = {
      used: true, source: 'bot',
      usdt_thb: board.usdt_thb ?? null, rub_usdt: board.rub_usdt ?? null,
      margins: marketMargins, at: board.received_at || null, error: null,
    };
    return rates;
  }
  // Бот ещё ничего не прислал — остаёмся на официальных курсах
  marketInfo = { used: false, usdt_thb: null, rub_usdt: null, at: null, error: null };
  return rates;
}

async function refreshRates() {
  const res = await fetch('https://open.er-api.com/v6/latest/USD');
  if (!res.ok) throw new Error(`rates API HTTP ${res.status}`);
  const data = await res.json();
  if (data.result !== 'success' || !data.rates) throw new Error('rates API: bad payload');
  baseRates = await applyMarketRates({ ...data.rates, USDT: 1 });
  updatedAt = new Date().toISOString();
  setSetting('base_rates', JSON.stringify({ rates: baseRates, updatedAt }));
  return { updatedAt, market: marketInfo };
}

function startAutoRefresh() {
  refreshRates().catch(err => console.error('[rates] первичная загрузка не удалась:', err.message));
  setInterval(() => {
    refreshRates().catch(err => console.error('[rates] обновление не удалось:', err.message));
  }, REFRESH_MS).unref();
}

// Кросс-курс: сколько to_cur даёт 1 единица from_cur (без наценки)
// Сколько единиц валюты приходится на один USDT. Сначала смотрим ноги от бота,
// и только если их нет — справочную таблицу.
function unitsPerUsdt(code) {
  if (marketLegs[code]) return marketLegs[code];
  return baseRates ? baseRates[code] : null;
}

function crossRate(fromCur, toCur) {
  const from = unitsPerUsdt(fromCur);
  const to = unitsPerUsdt(toCur);
  if (!from || !to) return null;
  return to / from;
}

// Цена клиенту по направлению, посчитанная оператором в боте.
// Где направление обслуживают несколько каналов, бот уже выбрал самый дешёвый
// для клиента, поэтому здесь ничего не пересчитывается.
function pushedRate(dir) {
  if (!clientRates) return null;
  const saved = clientRates[`${dir.from_cur}_${dir.to_cur}`];
  if (!saved) return null;
  const value = Number(saved.rate);
  return Number.isFinite(value) && value > 0 ? { rate: value, at: saved.at || null } : null;
}

// Итоговый курс направления.
// Порядок один и тот же везде: ручной курс из админки, затем цена оператора.
// Своего курса сайт не выдумывает: справочные курсы валют не имеют отношения
// к тому, почём стол реально покупает и продаёт, и по ним легко уйти в минус.
// Маржа, которую бот заложил в цену этого направления.
//
// Сайт её не применяет: цена приходит уже посчитанной, и второй раз наценивать
// нельзя. Это справка оператору — из чего сложилось число, не открывая Telegram.
// Задаётся маржа там же, в боте, поэтому здесь она только для чтения.
function directionMargin(dir) {
  if (!marketMargins) return null;
  const m = marketMargins;
  const num = value => (value != null && Number.isFinite(Number(value)) ? Number(value) : null);
  const pair = `${dir.from_cur}_${dir.to_cur}`;

  // Ключи: их маржа приходит вместе с ценой
  if (dir.from_cur === 'KEY') return { all: num(keysPrice?.margin_percent) };
  // Юань: за USDT маржа одна, за рубли и баты — другая
  if (dir.to_cur === 'CNY') return { all: num(dir.from_cur === 'USDT' ? m.cny_sale : m.cny_fiat) };
  // Рубли клиенту: за USDT и за баты маржа разная
  if (dir.to_cur === 'RUB') return { all: num(dir.from_cur === 'USDT' ? m.usdt_buy : m.rub_sale) };
  // Бат и тезер между собой
  if ((dir.from_cur === 'THB' && dir.to_cur === 'USDT') || pair === 'USDT_THB') return { all: num(m.thb_usdt) };
  // Рубли клиента: у каждого способа отправки своя наценка
  if (dir.from_cur === 'RUB') {
    // У продажи тезера по QR маржа своя, не батовая
    const qr = (dir.to_cur === 'USDT' ? [m.usdt_qr] : [m.qr1, m.qr2]).map(num).filter(v => v !== null);
    const byChannel = { tbank: num(m.tbank), bank: num(m.global), qr: qr.length ? Math.min(...qr) : null };
    const visible = Object.entries(byChannel).filter(([channel, value]) => channelVisible(channel) && value !== null);
    return visible.length ? Object.fromEntries(visible) : null;
  }
  return null;
}

// Цены направления по каналам оплаты, если стол их различает.
function directionChannels(dir) {
  // Каналы бывают только у ботовой цены: своя маржа и ручной курс — одно
  // число на все способы отправки.
  if (dir && dir.price_mode && dir.price_mode !== 'bot') return null;
  if (!channelRates) return null;
  const saved = channelRates[`${dir.from_cur}_${dir.to_cur}`];
  if (!saved) return null;
  // Оставляем только каналы с пригодной ценой.
  const usable = {};
  for (const [channel, value] of Object.entries(saved)) {
    if (!channelVisible(channel)) continue;
    const rate = Number(value && value.rate);
    if (Number.isFinite(rate) && rate > 0) usable[channel] = { rate, at: value.at || null };
  }
  return Object.keys(usable).length ? usable : null;
}

// Итоговый курс направления. Канал оплаты, если он выбран и стол различает
// каналы, задаёт свою цену: QR, Т-Банк и любой банк стоят по-разному.
// Цена направления. Способов три, и они не смешиваются: либо цену прислал бот,
// либо сайт считает её от себестоимости с вашей маржой, либо курс вписан руками.
// Смешение и было прежней бедой — витрина показывала не то, что подтвердил оператор.
function directionRate(dir, channel) {
  const base = crossRate(dir.from_cur, dir.to_cur);
  const mode = dir.price_mode || (dir.manual_rate != null && dir.manual_rate > 0 ? 'manual' : 'bot');

  if (mode === 'manual') {
    if (dir.manual_rate != null && dir.manual_rate > 0) {
      return { rate: dir.manual_rate, source: 'manual', base, at: null };
    }
    // Режим выбран, а курс не вписан — врать числом нельзя
    return { rate: null, source: 'on_request', base, at: null };
  }

  if (mode === 'margin') {
    // Себестоимость — тот самый справочный кросс-курс из присланных ботом
    // ног: батовой от биржи, рублёвой от приёмки рублей, юаневой от стакана.
    const percent = Number(dir.markup_pct);
    const realCost = hasRealCost(dir.from_cur) && hasRealCost(dir.to_cur);
    if (base && realCost && Number.isFinite(percent) && percent >= 0 && percent < 100) {
      // Клиент получает меньше, чем по себестоимости, — разница и есть маржа
      return { rate: base * (1 - percent / 100), source: 'margin', base, at: null };
    }
    return { rate: null, source: 'on_request', base, at: null };
  }

  const byChannel = directionChannels(dir);
  if (channel && byChannel && byChannel[channel]) {
    return { rate: byChannel[channel].rate, source: 'bot', base, at: byChannel[channel].at };
  }
  // Канал не подходит этому направлению — считать по чужой цене нельзя.
  if (channel && byChannel) {
    return { rate: null, source: 'channel_unavailable', base, at: null };
  }
  const pushed = pushedRate(dir);
  // Лучшая цена направления приходит одним числом и могла сложиться по каналу,
  // который сейчас скрыт. Поэтому там, где цены разделены по каналам, лучшую
  // берём из видимых, а если видимых нет — называем курс в чате.
  if (dir.from_cur === 'RUB' && channelRates && channelRates[`${dir.from_cur}_${dir.to_cur}`]) {
    const best = Object.values(byChannel || {}).sort((a, b) => b.rate - a.rate)[0];
    if (!best) return { rate: null, source: 'on_request', base, at: null };
    // Набор без разбивки по каналам свежее — значит, верить надо ему
    if (!pushed || String(best.at) >= String(pushed.at)) return { rate: best.rate, source: 'bot', base, at: best.at };
  }
  if (pushed) return { rate: pushed.rate, source: 'bot', base, at: pushed.at };
  // Направление, которое стол не котирует, честно считается «по запросу»
  return { rate: null, source: 'on_request', base, at: null };
}

function keysInfo() {
  return keysPrice;
}

function ratesInfo() {
  // Возраст цены — это момент проверки курса оператором, а не время,
  // когда сайт последний раз ходил за справочными курсами
  const at = (clientRates && marketInfo.at) || updatedAt;
  return { updatedAt: at, hasRates: !!(clientRates || baseRates), market: marketInfo };
}

module.exports = { refreshRates, startAutoRefresh, directionRate, directionChannels, directionMargin, crossRate, ratesInfo, keysInfo, applyPushedBoard, channelVisible, marginsInfo, marginRequests, requestMargins };
