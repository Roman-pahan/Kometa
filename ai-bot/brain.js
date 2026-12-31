'use strict';

/**
 * Ответы ИИ-бота: модель OpenAI через Responses API.
 *
 * Курсы модель сама не знает: чтобы назвать любой, она обязана взять его
 * инструментом из нашего расчёта. Выдумать курс ей не из чего.
 * store: false — переписку OpenAI у себя не хранит.
 */

const fs = require('fs');
const path = require('path');
const { fetchPrices } = require('./crypto-prices');
const lib = require('./rates');

const OPENAI_URL = 'https://api.openai.com/v1/responses';
const TIMEOUT_MS = 3 * 60 * 1000;
const MAX_ROUNDS = 6;

const RULES = fs.readFileSync(path.join(__dirname, 'rules.md'), 'utf8').trim();

const cfg = () => ({
  key: (process.env.OPENAI_API_KEY || '').trim(),
  model: process.env.OPENAI_MODEL || 'gpt-6.1-terra',
  // Дешёвая модель: решает, стоит ли вмешаться без обращения, и болтает
  watchModel: process.env.OPENAI_WATCH_MODEL || 'gpt-6-luna',
  transcribeModel: process.env.OPENAI_TRANSCRIBE_MODEL || 'gpt-transcribe',
});

const tool = (name, description, properties = {}) => ({
  type: 'function', name, description, strict: true,
  parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
});
const optional = (type, description) => ({ type: [type, 'null'], description });

const TOOLS = [
  tool('get_rates', 'Курсы на сейчас: себестоимость QR (₽ за USDT) и курс ЦБ под ней, QR на завтра, если он уже решён, QR за последние дни; ' +
    'Bitkub (USDT/THB) и биржи рупии (USDT/IDR): bid, ask, коридор за сутки и за неделю; себестоимость бата и рупии, сетки 2–5%. ' +
    'Вызывай ВСЕГДА, когда вопрос касается любого курса, сетки или расчёта суммы.'),
  tool('rates_chart', 'Нарисовать и отправить в чат график картинкой.', {
    what: { type: 'string', enum: ['qr', 'bitkub'], description: 'qr — себестоимость QR, bitkub — цена USDT в батах' },
    days: optional('integer', 'за сколько дней, по умолчанию 14, максимум 60'),
  }),
  tool('get_crypto', 'Живые цены криптовалют с Binance: цена к USDT, изменение, максимум и минимум за сутки.', {
    coins: { type: 'array', items: { type: 'string' }, description: 'монеты: BTC, ETH, TON… Можно по-русски: «биток», «эфир»' },
  }),
  tool('search_chat', 'Поиск по всей сохранённой переписке: о чём договаривались, кто что говорил, что было в файлах.', {
    query: { type: 'string', description: 'слова для поиска' },
    limit: optional('integer', 'сколько сообщений вернуть, по умолчанию 20'),
  }),
  tool('chat_period', 'Переписка за день или несколько дней целиком, по порядку.', {
    from: { type: 'string', description: 'начало, дата вида 2026-08-20' },
    to: optional('string', 'конец, дата вида 2026-08-22; пусто — тот же день'),
    limit: optional('integer', 'сколько сообщений максимум, по умолчанию 200'),
  }),
  // Новости, санкции, решения ЦБ. Выполняется на стороне OpenAI.
  { type: 'web_search', search_context_size: 'medium' },
];

/** Временное правило QR словами — пока оно действует, оно главнее обычной формулы */
function tempQrRule(now) {
  const rule = lib.tempQr(lib.thaiDay(now));
  if (!rule) return '';
  const desk = (d) => `${d.name} — ${lib.num(d.value, 2)} ₽/USDT по ${lib.shortDay(d.to)} включительно` +
    (d.to < rule.to && d.markup ? `, потом курс ЦБ × ${String(d.markup).replace('.', ',')}` : '');
  return `
ВРЕМЕННО, С ${lib.shortDay(rule.from)} ПО ${lib.shortDay(rule.to)} ВКЛЮЧИТЕЛЬНО, это главнее формулы и правил выше и ниже:
QR — самая дешёвая из двух платёжек: ${rule.desks.map(desk).join('; ')}. Эти две платёжки называть можно.
С ${lib.shortDay(lib.shiftDay(rule.to, 1))} снова как обычно: курс ЦБ × 1,0475.
`;
}

function instructions(name, now) {
  const today = new Date(now).toLocaleString('ru-RU', { timeZone: 'Asia/Bangkok', dateStyle: 'full', timeStyle: 'short' });
  return `Ты — ${name}, помощник команды обменника Kometa Exchange в рабочем Telegram-чате.
Сейчас: ${today} по Таиланду. Все сроки считаются по Таиланду.

Отвечай на любые вопросы команды: по делу, кратко, по-русски. Без markdown — Telegram покажет звёздочки и решётки как есть.

КУРСЫ — ЖЁСТКОЕ ПРАВИЛО
Любые цифры курсов бери ТОЛЬКО из get_rates. Не называй курс по памяти, из переписки или из интернета и не прикидывай его.
Вернулась ошибка или пусто — так и скажи, число не подставляй.
Приёмка рублей у нас одна, и называется она «QR». Не называй её СБП или SBP и не упоминай других подрядчиков:
если спросили про СБП — это и есть наш QR.
Себестоимость QR = курс ЦБ × 1,0475. Когда берётся курс ЦБ и на какие дни действует — в правилах ниже.
QR на завтра называй, только если он есть в get_rates; если его ещё нет — скажи, что курс берётся в 23:00 по Таиланду.
${tempQrRule(now)}
БАТ И РУПИЯ
Спрашивают в общем — «какой курс», «что по бату», «дай сетку» — выведи готовую сводку из get_rates слово в слово, ничего не меняя.
Себестоимость: рубли клиента → USDT по QR → продаём USDT на бирже по bid. Комиссии уже учтены: −0,25% на бат, −0,5% на рупию.
Наценка X% на рубли: себестоимость × (1 + X/100). Для рупии (рупий за 1 ₽): делим на (1 + X/100).
Наценка X% на USDT: нулевой курс × (1 − X/100).
Просят посчитать сумму — возьми курс, посчитай и покажи расчёт. Наценку не назвали — посчитай по сетке 2–5% и скажи, что наценку выбирает команда.
Замер биржи старше 15 минут — предупреди, что он несвежий.

ПАМЯТЬ
Последние сообщения чата тебе дают сразу: держи разговор в голове и понимай «а он», «это», «сколько тогда вышло».
Вся переписка и твои ответы сохраняются. Про договорённости, клиентов, суммы и решения ищи в search_chat, лучше несколькими запросами
с разными словами; разговор за дни — chat_period. Ссылаясь на переписку, называй дату и автора. Не нашлось — так и скажи.
Файлы — фото, PDF, таблицы, документы, голосовые, видео — разбираются, как только пришли, и лежат в переписке строками
«[файл «имя» · вид, размер] подпись» с содержанием ниже. Если файл приложен к вопросу, отвечай по самому файлу.

СОВЕТ И СПОРЫ
Спрашивают совета — советуй прямо: что делать и почему. В чужие споры не лезь; спросили, кто прав, — сначала проверь факты,
потом скажи вывод и на чём он основан. Заметил ошибку в расчёте — скажи. Не поддакивай.

НОВОСТИ И КРИПТА
Цены монет — только из get_crypto. Новости, санкции, решения ЦБ, лимиты банков проверяй веб-поиском и называй дату и источник.
Доходность не обещай, риски называй.

ПРАВИЛА КОМПАНИИ — чего в них нет, того не знаешь; так и отвечай, не выдумывай:
${RULES}`;
}

async function openai(body) {
  const { key } = cfg();
  const r = await fetch(OPENAI_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ store: false, ...body }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`OpenAI ${r.status}: ${(j.error && j.error.message) || 'нет ответа'}`);
  return j;
}

function outputText(resp) {
  return (resp.output || []).filter((o) => o.type === 'message')
    .flatMap((o) => o.content || []).filter((c) => c.type === 'output_text').map((c) => c.text).join('\n').trim();
}

// ---------- инструменты ----------

const r4 = (v) => (v == null ? null : Math.round(v * 1e4) / 1e4);
const thaiRows = (rows) => rows.map((r) => ({ когда: lib.thaiStamp(r.at) + ' ' + r.at.slice(0, 4), автор: r.author, текст: r.text }));

/** Всё, что модель может знать о курсах. Что не ответило — помечено словами, а не нулём. */
async function ratesForModel(rates, now = Date.now()) {
  const soft = (p) => p.catch((err) => ({ ошибка: err.message }));
  const [r, next, history, week] = await Promise.all([
    rates.collect({ now }), soft(rates.tomorrow(now)), soft(rates.qrHistory(14, now)), soft(rates.bitkubHistory(7, now)),
  ]);
  // Пока действует временное правило, QR на завтра известен и без курса ЦБ
  const day = lib.shiftDay(lib.thaiDay(now), 1);
  const later = lib.qrOn(day, next && next.rate);
  const desks = (q) => (q.desks ? { платёжка: q.desk, все_платёжки: Object.fromEntries(q.desks.map((d) => [d.name, r4(d.value)])) } : {});
  const quote = (q) => ({ bid: q.bid, ask: q.ask, минимум_24ч: q.low24, максимум_24ч: q.high24, замер: lib.thaiStamp(q.at) });
  return {
    qr: r.qr.value
      ? { себестоимость_руб_за_usdt: r4(r.qr.value), ...desks(r.qr), курс_цб: r.qr.cbr, цб_выставил_на: r.qr.cbrDate, действует_на: r.qr.day }
      : { ошибка: r.qr.error },
    qr_на_завтра: later && later.sure ? { на: day, руб_за_usdt: r4(later.value), ...desks(later), курс_цб: (next && next.rate) || undefined }
      : (next || 'ещё не решён: курс берётся в 23:00 по Таиланду'),
    qr_по_дням: Array.isArray(history) ? Object.fromEntries(history.map((h) => [h.day, r4(h.value)])) : history,
    бат: r.thb ? {
      bitkub: quote(r.thb.quote),
      bitkub_за_7_дней: Array.isArray(week)
        ? { минимум: Math.min(...week.map((c) => c.low)), максимум: Math.max(...week.map((c) => c.high)) } : week,
      себестоимость_руб_за_бат: r.thb.cost, нулевой_курс_бат_за_usdt: r4(r.thb.zero),
      готовая_сводка: lib.bahtReport(r),
    } : { ошибка: 'Bitkub не отвечает' },
    рупия: r.idr ? {
      биржи: Object.fromEntries(r.idr.venues.map((v) => [v.venue, quote(v)])),
      себестоимость_рупий_за_рубль: r4(r.idr.perRub), нулевой_курс_рупий_за_usdt: r4(r.idr.zero),
      готовая_сводка: lib.rupiahReport(r),
    } : { ошибка: 'биржи рупии не отвечают' },
  };
}

/** График картинкой. Рисует QuickChart: туда уходят только числа и даты, без имени обменника. */
async function drawChart(rates, what, wanted) {
  const days = Math.min(Math.max(Number(wanted) || 14, 2), 60);
  const qr = what === 'qr';
  let points = qr
    ? (await rates.qrHistory(days)).map((p) => ({ x: lib.shortDay(p.day), y: r4(p.value) }))
    : (await rates.bitkubHistory(days)).map((p) => ({ x: lib.thaiStamp(p.at).replace(' в ', ' '), y: p.value }));
  if (points.length < 2) throw new Error('мало данных для графика');
  // Сервис принимает не больше 250 точек, а часовых цен за две недели — 337
  const step = Math.ceil(points.length / 200);
  points = points.filter((_, i) => (points.length - 1 - i) % step === 0);
  const title = (qr ? 'Себестоимость QR, ₽ за USDT' : 'Bitkub, бат за USDT') + `: ${points[0].x} — ${points.at(-1).x}`;
  const axis = (extra) => ({ ticks: { color: '#93a0b5', ...extra }, grid: { color: '#1f2838' } });
  const r = await fetch('https://quickchart.io/chart', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      width: 1000, height: 520, format: 'png', backgroundColor: '#0f1420', version: '4',
      chart: {
        type: 'line',
        data: { labels: points.map((p) => p.x), datasets: [{ data: points.map((p) => p.y), borderColor: '#60a5fa', borderWidth: 3, pointRadius: 0, stepped: qr, fill: false }] },
        options: {
          layout: { padding: { right: 24 } },
          plugins: { legend: { display: false }, title: { display: true, text: title, color: '#e8edf5', font: { size: 22 } } },
          scales: { x: { ...axis({ maxTicksLimit: 8 }), offset: qr }, y: axis() },
        },
      },
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error('сервис графиков ответил ' + r.status);
  return { buffer: Buffer.from(await r.arrayBuffer()), caption: title };
}

/** ctx: rates, store, chatIds (где можно искать), images (сюда кладём картинки для отправки) */
async function runTool(name, args, ctx) {
  if (name === 'get_rates') return ratesForModel(ctx.rates);
  if (name === 'rates_chart') {
    ctx.images.push(await drawChart(ctx.rates, args.what, args.days));
    return { готово: 'график уйдёт в чат отдельной картинкой' };
  }
  if (name === 'get_crypto') return { источник: 'Binance, спот', монеты: await fetchPrices(args.coins) };
  if (name === 'search_chat' || name === 'chat_period') {
    const rows = name === 'search_chat'
      ? ctx.store.search(ctx.chatIds, args.query, args.limit)
      : ctx.store.period(ctx.chatIds, args.from, args.to, args.limit);
    return rows.length ? thaiRows(rows) : { ничего_не_найдено: args.query || args.from };
  }
  throw new Error('нет такого инструмента: ' + name);
}

/** Ответ на вопрос. recent — последние сообщения, quoted — на что отвечают, attachments — файлы к вопросу. */
async function ask({ question, recent, quoted, attachments = [], name, now = Date.now() }, ctx) {
  const text = [
    recent && 'Последние сообщения этого чата (свежие внизу):\n' + recent,
    quoted && `Сообщение, на которое отвечают:\n«${quoted}»`,
    'Вопрос: ' + question,
  ].filter(Boolean).join('\n\n');
  const base = {
    model: cfg().model,
    instructions: instructions(name, now),
    tools: TOOLS,
    include: ['reasoning.encrypted_content'],   // рассуждения возвращаем сами, на сервере их не хранят
  };
  let input = [{ role: 'user', content: [{ type: 'input_text', text }, ...attachments] }];
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const resp = await openai({ ...base, input });
    const calls = (resp.output || []).filter((o) => o.type === 'function_call');
    if (!calls.length) return outputText(resp) || 'Не смог сформулировать ответ, спросите иначе.';
    input = input.concat(resp.output);
    for (const call of calls) {
      let output;
      try { output = await runTool(call.name, JSON.parse(call.arguments || '{}'), ctx); }
      catch (err) { output = { ошибка: err.message }; }
      input.push({ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(output) });
    }
  }
  return 'Слишком много шагов для одного вопроса, попробуйте спросить проще.';
}

// ---------- без обращения ----------

function watchRules(smalltalk) {
  return `Ты решаешь, стоит ли помощнику команды вмешаться в разговор, к которому его не звали.
По ДЕЛУ вмешиваться стоит, если:
- в расчёте или цифре видна ошибка;
- прозвучал рабочий вопрос, на который никто не ответил;
- сказанное противоречит прежним договорённостям или курсам.
Споры между людьми — НЕ вмешиваться, пока бота не позвали.
${smalltalk
    ? 'Ещё можно ПОБОЛТАТЬ: ответить на приветствие, подхватить шутку, поздравить. Но не на каждую реплику: если люди увлечены разговором между собой — молчи.'
    : 'Болтовня, шутки, приветствия, эмоции — НЕ вмешиваться.'}
Уже отвеченные вопросы и бытовое без повода — не вмешиваться. Лучше промолчать, чем влезть без пользы.
Ответь строго одной строкой JSON: {"влезать": true или false, "тип": "дело" или "болтовня", "почему": "коротко"}`;
}

/** Стоит ли вмешаться: { kind: 'дело' | 'болтовня', reason } или null */
async function shouldSpeak(recent, smalltalk) {
  const out = outputText(await openai({ model: cfg().watchModel, instructions: watchRules(smalltalk), input: 'Разговор (свежие внизу):\n' + recent }));
  const verdict = JSON.parse((out.match(/\{[^}]*\}/) || ['{}'])[0]);
  if (verdict['влезать'] !== true) return null;
  return { kind: verdict['тип'] === 'болтовня' ? 'болтовня' : 'дело', reason: String(verdict['почему'] || '') };
}

async function chatter(recent, reason, name) {
  return outputText(await openai({
    model: cfg().watchModel,
    instructions: `Ты — ${name}, свой человек в рабочем чате команды обменника Kometa. Отреагируй на реплику коротко и по-дружески: ` +
      'одна-две фразы, можно с лёгким юмором. Без канцелярита, советов и лекций. Не выдумывай факты и цифры. Без markdown.',
    input: `Разговор (свежие внизу):\n${recent}\n\nПовод ответить: ${reason}`,
  }));
}

module.exports = { cfg, ask, shouldSpeak, chatter, drawChart, ratesForModel, instructions, TOOLS };
