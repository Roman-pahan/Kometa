'use strict';

/**
 * Курсы ИИ-бота: QR, бат и рупия.
 *
 * Рубли принимаем одной приёмкой, команда зовёт её «QR»:
 *   QR = курс ЦБ × 1,0475, ₽ за USDT.
 * Курс ЦБ берётся в 23:00 по Таиланду (19:00 по Москве) каждый будний день и
 * действует весь следующий день; пятничный — субботу, воскресенье и понедельник.
 * К этому часу ЦБ уже выставил курс на завтра, поэтому «взятый вчера в 23:00» —
 * это курс, который у ЦБ стоит на сегодняшнюю дату. Его и спрашиваем по дате:
 * число то же, но не зависит от того, работал ли сервер в 23:00.
 *
 * Сутки — по Таиланду. По московской дате нельзя: с полуночи до четырёх утра
 * по Таиланду в Москве ещё вчера.
 */

const QR_MARKUP = 1.0475;
/**
 * Временно, по указанию команды (31.12.2026): QR — это самая дешёвая из двух
 * платёжек. Курс, который прислали вручную, действует по день to включительно,
 * дальше платёжка считается от ЦБ; у кого наценки нет — та выбывает.
 * После последнего дня всё само возвращается к ЦБ × QR_MARKUP.
 */
const TEMP_QR = {
  from: '2026-12-31', to: '2027-01-11',
  desks: [
    { name: 'Asia', value: 87.15, to: '2027-01-11' },
    { name: 'Platino', value: 88.05, to: '2027-01-04', markup: 1.04 },
  ],
};
const THB_FEE = 0.0025;   // комиссия Bitkub на продажу USDT
const IDR_FEE = 0.005;    // комиссия покупки рупий
const GRID = [2, 3, 4, 5];
const FRESH_MIN = 15;     // замер биржи свежее этого — «свежий»
const TIMEOUT_MS = 12000;

const CBR_DAY = 'https://www.cbr.ru/scripts/XML_daily.asp?date_req=';
const CBR_RANGE = 'https://www.cbr.ru/scripts/XML_dynamic.asp?VAL_NM_RQ=R01235';
const CBR_MIRROR = 'https://www.cbr-xml-daily.ru/daily_json.js';
const BITKUB = 'https://api.bitkub.com/api/v3/market/ticker?sym=usdt_thb';
const BITKUB_HISTORY = 'https://api.bitkub.com/tradingview/history?symbol=USDT_THB&resolution=60';

const DAY_MS = 24 * 60 * 60 * 1000;
const THAI_MS = 7 * 60 * 60 * 1000;

// ---------- числа и время ----------

const num = (v, digits) => Number(v).toFixed(digits).replace('.', ',');
// Разряды через пробел: «18 452,28» — рупии иначе не прочитать
const spaced = (s) => s.replace(/^\d+/, (d) => d.replace(/\B(?=(\d{3})+$)/g, ' '));
const feeLabel = (f) => `−${num(f * 100, 2)}%`;
const round = (v, digits) => Math.round(v * 10 ** digits) / 10 ** digits;
/** Вниз: клиент не получает больше, чем посчитано. Запас — от погрешности дробей. */
const floor = (v, digits) => Math.floor(v * 10 ** digits + 1e-6) / 10 ** digits;
const positive = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);

/** День по Таиланду: «2026-12-29» */
const thaiDay = (now = Date.now()) => new Date(now + THAI_MS).toISOString().slice(0, 10);
const thaiHour = (now = Date.now()) => new Date(now + THAI_MS).getUTCHours();
/** Время по Таиланду: «15:30» */
const thaiTime = (now = Date.now()) => new Date(now + THAI_MS).toISOString().slice(11, 16);
const shiftDay = (day, n) => new Date(Date.parse(day) + n * DAY_MS).toISOString().slice(0, 10);
const isWeekend = (day) => [0, 6].includes(new Date(day).getUTCDay());
/** «2026-12-29» → «29.12» */
const shortDay = (day) => `${day.slice(8, 10)}.${day.slice(5, 7)}`;
const ruDate = (s) => String(s).split('.').reverse().join('-');   // «29.12.2026» → «2026-12-29»

function thaiStamp(at) {
  const d = new Date(new Date(at).getTime() + THAI_MS).toISOString();
  return `${shortDay(d)} в ${d.slice(11, 16)}`;
}

function freshness(at, now) {
  const minutes = Math.round((now - new Date(at).getTime()) / 60000);
  if (minutes <= FRESH_MIN) return 'свежий';
  if (minutes < 120) return `устарел, ${minutes} мин назад`;
  return `устарел, ${Math.round(minutes / 60)} ч назад`;
}

// ---------- источники ----------

async function get(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r;
}
const getJson = async (url) => (await get(url)).json();

/** Курс ЦБ, который действует на день: { rate, date }. Банк молчит — зеркало. */
async function fetchCbr(day) {
  try {
    const [y, m, d] = day.split('-');
    // Ответ в windows-1251, но нужные поля — латиница и цифры
    const xml = Buffer.from(await (await get(`${CBR_DAY}${d}/${m}/${y}`)).arrayBuffer()).toString('latin1');
    const usd = xml.split('<Valute').find((v) => v.includes('<CharCode>USD<'));
    const value = usd && positive((usd.match(/<Value>([\d.,]+)</) || [])[1]?.replace(',', '.'));
    const nominal = usd && positive((usd.match(/<Nominal>(\d+)</) || [])[1]);
    const date = (xml.match(/<ValCurs Date="([\d.]+)"/) || [])[1];
    if (!value || !date) throw new Error('в ответе нет доллара');
    return { rate: value / (nominal || 1), date: ruDate(date) };
  } catch (err) {
    try {
      const j = await getJson(CBR_MIRROR);
      const usd = j.Valute.USD;
      // Вечером зеркало уже показывает курс на завтра — тогда нужен предыдущий
      const found = [[j.Date, usd.Value], [j.PreviousDate, usd.Previous]]
        .map(([stamp, value]) => ({ date: stamp.slice(0, 10), rate: value / (usd.Nominal || 1) }))
        .find((r) => r.date <= day);
      if (found) return { ...found, mirror: true };
    } catch (_) { /* ниже скажем про сам банк */ }
    throw new Error('ЦБ не отвечает: ' + err.message);
  }
}

/** Лучшие заявки Bitkub: bid — по нему продаём USDT за баты */
async function fetchBitkub(now = Date.now()) {
  const t = (await getJson(BITKUB))[0] || {};
  const bid = positive(t.highest_bid);
  if (!bid) throw new Error('нет цены');
  return { bid, ask: positive(t.lowest_ask), low24: positive(t.low_24_hr), high24: positive(t.high_24_hr), at: new Date(now).toISOString() };
}

/** Часовые цены Bitkub за N дней: [{ at, value, low, high }] */
async function bitkubHistory(days, now = Date.now()) {
  const to = Math.floor(now / 1000);
  const j = await getJson(`${BITKUB_HISTORY}&from=${to - days * 86400}&to=${to}`);
  if (j.s !== 'ok' || !j.t.length) throw new Error('Bitkub не отдал историю');
  return j.t.map((t, i) => ({ at: new Date(t * 1000).toISOString(), value: j.c[i], low: j.l[i], high: j.h[i] }));
}

const IDR_VENUES = [
  ['Reku', async () => {
    const t = (await getJson('https://api.reku.id/v2/ticker/USDT')).ticker.find((x) => x.symbol === 'USDT_IDR');
    // У Reku sell — лучшая заявка на покупку (bid), buy — лучшая на продажу (ask)
    return { bid: t.sell, ask: t.buy, low24: t.low, high24: t.high };
  }],
  ['Tokocrypto', async () => {
    const t = await getJson('https://www.tokocrypto.site/api/v3/ticker/24hr?symbol=USDTIDR');
    return { bid: t.bidPrice, ask: t.askPrice, low24: t.lowPrice, high24: t.highPrice };
  }],
  ['Indodax', async () => {
    const t = (await getJson('https://indodax.com/api/ticker/usdtidr')).ticker;
    return { bid: t.buy, ask: t.sell, low24: t.low, high24: t.high };
  }],
];

/** Биржи рупии, от лучшего bid к худшему. Молчащие пропускаются. */
async function fetchRupiah(now = Date.now()) {
  const found = await Promise.all(IDR_VENUES.map(async ([venue, load]) => {
    try {
      const q = await load();
      const bid = positive(q.bid);
      return bid && { venue, bid, ask: positive(q.ask), low24: positive(q.low24), high24: positive(q.high24), at: new Date(now).toISOString() };
    } catch (_) { return null; }
  }));
  return found.filter(Boolean).sort((a, b) => b.bid - a.bid);
}

/** Курсы ЦБ по датам, на которые банк их выставлял: [{ date, rate }] */
async function fetchCbrRange(from, to) {
  const ru = (day) => day.split('-').reverse().join('/');
  const xml = Buffer.from(await (await get(`${CBR_RANGE}&date_req1=${ru(from)}&date_req2=${ru(to)}`)).arrayBuffer()).toString('latin1');
  return xml.split('<Record ').slice(1).map((r) => ({
    date: ruDate((r.match(/Date="([\d.]+)"/) || [])[1]),
    rate: Number((r.match(/<Value>([\d.,]+)</) || [])[1].replace(',', '.')) / Number((r.match(/<Nominal>(\d+)</) || [, 1])[1]),
  }));
}

// ---------- расчёт ----------

/** Временное правило, если оно действует в этот день; иначе null */
const tempQr = (day) => (day >= TEMP_QR.from && day <= TEMP_QR.to ? TEMP_QR : null);

/**
 * QR на день, ₽ за USDT: { value, desk, desks, sure }. cbr — курс ЦБ на этот день, может быть неизвестен.
 * desk и desks есть только во время временного правила; sure: false — курс не всех платёжек известен.
 */
function qrOn(day, cbr) {
  const rule = tempQr(day);
  if (!rule) return cbr ? { value: cbr * QR_MARKUP, sure: true } : null;
  const live = rule.desks.filter((d) => day <= d.to || d.markup);
  const desks = live
    .map((d) => ({ name: d.name, value: day <= d.to ? d.value : cbr ? cbr * d.markup : null }))
    .filter((d) => d.value)
    .sort((a, b) => a.value - b.value);
  return desks.length ? { value: desks[0].value, desk: desks[0].name, desks, sure: desks.length === live.length } : null;
}

/**
 * Сборщик курсов. store — настройки бота (get/set): там живут взятые фиксации
 * ЦБ и последний ответ Bitkub на случай, если источник замолчит.
 */
function createRates(store) {
  const key = (day) => 'cbr:' + day;
  const saved = (k) => { try { return JSON.parse(store.get(k) || 'null'); } catch (_) { return null; } };

  /** Запоминаем только ответ самого банка: зеркало может отстать, и ошибка осталась бы на весь день */
  const keep = (day, found) => { if (!found.mirror) store.set(key(day), JSON.stringify(found)); };

  /** Курс ЦБ на день. День наступил — курс уже не изменится, поэтому запоминаем. */
  async function cbrFor(day) {
    const known = saved(key(day));
    if (known) return known;
    const found = await fetchCbr(day);
    keep(day, found);
    return found;
  }

  /**
   * Курс на завтра, если он уже решён; иначе null. Решён он, когда ЦБ выставил
   * курс ровно на завтра, когда прошла фиксация в 23:00 или когда сегодня
   * суббота или воскресенье: в выходные ЦБ новых курсов не ставит.
   */
  async function tomorrow(now = Date.now()) {
    const today = thaiDay(now), day = shiftDay(today, 1);
    const known = saved(key(day));
    if (known) return { day, ...known };
    const found = await fetchCbr(day);
    if (found.date !== day && thaiHour(now) < 23 && !isWeekend(today)) return null;
    // Запоминаем только сам час фиксации: до него ЦБ ещё может поправить число
    if (thaiHour(now) >= 23) keep(day, found);
    return { day, ...found };
  }

  async function bitkub(now = Date.now()) {
    try {
      const q = await fetchBitkub(now);
      store.set('bitkub', JSON.stringify(q));
      return q;
    } catch (err) {
      console.error('[ai-bot] Bitkub:', err.message);
      return saved('bitkub');   // последний ответ, его возраст видно в сводке
    }
  }

  /** Всё, из чего собираются ответы. rupiah: false — не ходить на биржи рупии. */
  async function collect({ now = Date.now(), rupiah = true } = {}) {
    const day = thaiDay(now);
    const [cbr, thb, idr] = await Promise.all([
      cbrFor(day).catch((err) => ({ error: err.message })),
      bitkub(now),
      rupiah ? fetchRupiah(now) : [],
    ]);
    const found = qrOn(day, cbr.rate);
    const qr = found ? { ...found, cbr: cbr.rate, cbrDate: cbr.date, day } : { value: null, day, error: cbr.error };
    return { now, qr, thb: thb && bahtOffer(thb, qr.value), idr: idr.length ? rupiahOffer(idr, qr.value) : null };
  }

  /** QR по дням: [{ day, value }] за последние N дней, выходные — по пятничной фиксации */
  async function qrHistory(days, now = Date.now()) {
    const to = thaiDay(now), from = shiftDay(to, 1 - days);
    // С запасом: перед первым днём могли быть выходные или праздники
    const set = await fetchCbrRange(shiftDay(from, -14), to);
    const out = [];
    for (let day = from; day <= to; day = shiftDay(day, 1)) {
      const last = set.filter((r) => r.date <= day).at(-1);
      if (last) out.push({ day, value: qrOn(day, last.rate).value });
    }
    return out;
  }

  return { collect, tomorrow, cbrFor, qrHistory, bitkubHistory };
}

/** Бат: сколько батов выходит за USDT, во что обходится бат и обе сетки */
function bahtOffer(quote, qr) {
  const zero = quote.bid * (1 - THB_FEE);
  // Сетка — от себестоимости, как она написана в сводке: пересчитав на
  // калькуляторе, человек получит те же цифры
  const cost = qr ? round(qr / zero, 4) : null;
  return {
    quote, zero, cost,
    rub: cost && GRID.map((m) => ({ m, value: round(cost * (1 + m / 100), 4) })),
    usdt: GRID.map((m) => ({ m, value: floor(zero * (1 - m / 100), 2) })),
  };
}

/** Рупия — по лучшей бирже; команда считает её в рупиях за 1 рубль */
function rupiahOffer(venues, qr) {
  const zero = venues[0].bid * (1 - IDR_FEE);
  const perRub = qr ? zero / qr : null;
  return {
    quote: venues[0], venues, zero, perRub,
    rub: perRub && GRID.map((m) => ({ m, value: floor(perRub / (1 + m / 100), 2) })),
    usdt: GRID.map((m) => ({ m, value: floor(zero * (1 - m / 100), 0) })),
  };
}

// ---------- готовые ответы ----------

const grid = (rows, digits, sign) => rows.map(({ m, value }) => `${m}% → ${spaced(num(value, digits))} ${sign}`);
const bidAsk = (q, digits, unit) =>
  `${spaced(num(q.bid, digits))} bid / ${q.ask == null ? '—' : spaced(num(q.ask, digits))} ask ${unit} за USDT`;

/** Строка QR. Пока действует временное правило, в скобках видно, кого выбрали и из кого */
function qrLine({ value, desks }) {
  if (!desks) return `Себестоимость QR: ${num(value, 4)} ₽/USDT.`;
  const [best, ...rest] = desks;
  return `Себестоимость QR: ${num(value, 4)} ₽/USDT (${[best.name, ...rest.map((d) => `${d.name} ${num(d.value, 4)}`)].join('; ')}).`;
}

/** Сводка по бату — форму утвердил владелец, слова и порядок строк не менять */
function bahtReport(r) {
  if (!r.qr.value) return 'Баты сейчас: нет курса ЦБ — QR посчитать не могу.';
  if (!r.thb) return `${qrLine(r.qr)}\n\nBitkub не отвечает — бат посчитать не могу.`;
  const { quote, zero, cost, rub, usdt } = r.thb;
  return [
    'Баты сейчас:',
    '',
    qrLine(r.qr),
    '',
    `Bitkub: ${bidAsk(quote, 2, 'THB')}, замер ${thaiStamp(quote.at)} по Таиланду — ${freshness(quote.at, r.now)}.`,
    '',
    `Себестоимость с учётом комиссии покупки бата ${feeLabel(THB_FEE)}: ${num(cost, 4)} ₽/THB.`,
    `Нулевой курс USDT → бат с учётом комиссии покупки бата ${feeLabel(THB_FEE)}: ${num(zero, 4)} THB за USDT.`,
    '',
    'Предлагаемая сетка:',
    ...grid(rub, 4, '₽'),
    '',
    'Предлагаемая сетка по крипте (THB за 1 USDT):',
    ...grid(usdt, 2, '฿'),
  ].join('\n');
}

/** Рупия — по тому же образцу, когда о ней спросили */
function rupiahReport(r) {
  if (!r.qr.value) return 'Рупии сейчас: нет курса ЦБ — QR посчитать не могу.';
  if (!r.idr) return 'Биржи рупии не отвечают — посчитать не могу.';
  const { quote, venues, zero, perRub, rub, usdt } = r.idr;
  return [
    'Рупии сейчас:',
    '',
    qrLine(r.qr),
    '',
    `${quote.venue} (лучший bid из ${venues.map((v) => v.venue).join(', ')}): ${bidAsk(quote, 0, 'IDR')}, ` +
      `замер ${thaiStamp(quote.at)} по Таиланду — ${freshness(quote.at, r.now)}.`,
    '',
    `Себестоимость с учётом комиссии покупки рупий ${feeLabel(IDR_FEE)}: ${num(perRub, 2)} IDR за 1 ₽.`,
    `Нулевой курс USDT → рупия с учётом комиссии покупки рупий ${feeLabel(IDR_FEE)}: ${spaced(num(zero, 2))} IDR за USDT.`,
    '',
    'Предлагаемая сетка (IDR за 1 ₽):',
    ...grid(rub, 2, 'Rp'),
    '',
    'Предлагаемая сетка по крипте (IDR за 1 USDT):',
    ...grid(usdt, 0, 'Rp'),
  ].join('\n');
}

/**
 * Общий вопрос о курсе — на него отвечает готовая сводка: 'thb', 'idr' или null.
 * Спросили про сумму, прошлое, причину или другую валюту — отвечает модель.
 */
function rateQuestion(question) {
  const q = String(question || '').toLowerCase();
  if (!/курс|сетк|бат|thb|рупи|idr/.test(q)) return null;
  if (/сбп|sbp|qr|(^|[^а-яё])цб([^а-яё]|$)|рапир|rapira|бит(?!куб)|btc|эфир|eth|юан|cny|доллар|евро/.test(q)) return null;
  if (/посчитай|сколько|почему|зачем|объясни|прогноз|будет|завтра|вырос|упал|вчера|недел|месяц|график|истори|\d{3,}/.test(q)) return null;
  if (!/рупи|idr/.test(q)) return 'thb';
  return /бат|thb/.test(q) ? null : 'idr';
}

module.exports = {
  createRates, bahtReport, rupiahReport, rateQuestion, bahtOffer, rupiahOffer,
  qrOn, tempQr, thaiDay, thaiHour, thaiTime, thaiStamp, shiftDay, shortDay, num, GRID, QR_MARKUP, THB_FEE, IDR_FEE,
};
