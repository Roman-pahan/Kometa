// Заявка по вопросам: порядок вопросов, проверки и готовый текст оператору.

const { test } = require('node:test');
const assert = require('node:assert');
const W = require('../public/order-wizard.js');

const RUB = { min_from: 3000, rate: 1 / 2.65 };
const USDT = { min_from: 30, rate: 33.2 };
const YUAN = { min_from: 3000, rate: 1 / 13.5 };
const PAUSED = { min_from: 3000, rate: null, paused: true };
const dirFor = a => (a.give === 'RUB' ? RUB : USDT);
const rubles = { give: 'RUB', get: 'THB', amount: '50000', payout: 'transfer', details: 'Kasikorn 123' };
const wallet = { give: 'USDT', get: 'THB', source: 'wallet', address: 'TQ1abc', network: 'TRC20', amount: '1000', payout: 'atm' };
const yuan = { give: 'RUB', get: 'CNY', amount: '50000', payout: 'alipay', details: '138 0000 0000' };
const buyUsdt = { give: 'RUB', get: 'USDT', amount: '50000', source: 'wallet', address: 'TQ1abc', network: 'TRC20' };
const exchange = { give: 'USDT', get: 'THB', source: 'exchange', exchange: 'Bybit', amount: '1000', payout: 'delivery', details: 'Паттайя', comment: 'меняю TON' };

test('про кошелёк и биржу спрашиваем только за крипту', () => {
  assert.deepEqual(W.steps(rubles), ['give', 'get', 'amount', 'payout', 'comment', 'review']);
  assert.deepEqual(W.steps(wallet), ['give', 'get', 'source', 'amount', 'payout', 'comment', 'review']);
  // Покупает USDT — кошелёк нужен, чтобы знать, куда их прислать
  assert.deepEqual(W.steps(buyUsdt), ['give', 'get', 'amount', 'source', 'comment', 'review']);
});

test('что получить: баты, юани или USDT за рубли, баты или юани за USDT', () => {
  assert.deepEqual(W.PAIRS, { RUB: ['THB', 'CNY', 'USDT'], USDT: ['THB', 'CNY'] });
  assert.match(W.problem('get', { give: 'RUB' }, null), /что хотите получить/);
  assert.match(W.problem('get', { give: 'USDT', get: 'USDT' }, null), /что хотите получить/);
  assert.equal(W.problem('get', yuan, YUAN), '');
});

test('минимум задан в батах: называем баты и сколько это в рублях', () => {
  const dir = { min_from: 7950, min_to: 3000, rate: Number((1 / 2.65).toFixed(8)) };
  const clean = t => t.replace(/\u00a0/g, ' ');
  assert.match(W.problem('amount', { ...rubles, amount: '7949' }, dir), /меньше минимальной/);
  assert.equal(clean(W.minText(rubles, dir)), 'Минимум 3 000 ฿ — это 7 950 ₽');
  assert.equal(W.problem('amount', { ...rubles, amount: '7950' }, dir), '');
  // Ровно минимум — это 3 000 батов, а не 2 999 из-за обрезанного курса
  assert.equal(W.receive({ ...rubles, amount: '7950' }, dir), 3000);
});

test('доставка — от 10 000 ฿', () => {
  const dir = { min_from: 7920, min_to: 3000, rate: Number((1 / 2.64).toFixed(8)) };
  const order = amount => ({ ...rubles, amount, payout: 'delivery', details: 'Паттайя' });
  assert.equal(W.canDeliver(order('26399'), dir), false);
  assert.equal(W.canDeliver(order('26400'), dir), true, 'ровно 10 000 ฿ уже везём');
  assert.match(W.problem('payout', order('26399'), dir), /Доставка — от/);
  assert.equal(W.problem('payout', { ...order('26399'), payout: 'atm' }, dir), '');
  // Уменьшили сумму после выбора доставки — вопрос о получении открывается снова
  assert.equal(W.firstOpen(order('26399'), () => dir), 'payout');
  assert.equal(W.firstOpen(order('26400'), () => dir), 'review');
  // Без курса сумму не знаем: решит оператор
  assert.equal(W.canDeliver(order('100'), { rate: null }), true);
});

test('нет наших продавцов юаня — юань не продаём', () => {
  assert.match(W.problem('get', yuan, PAUSED), /Технические работы/);
  // Повтор старой заявки на юани останавливается на выборе, а не уходит оператору
  assert.equal(W.firstOpen(yuan, () => PAUSED), 'get');
  assert.equal(W.firstOpen(yuan, () => YUAN), 'review');
});

test('юани и USDT в сообщении: сумма в своей валюте и куда прислать', () => {
  const clean = t => t.replace(/\u00a0/g, ' ');
  assert.match(clean(W.message(yuan, YUAN, '')), /Отдаю: Рубли\nПолучаю: Юани\nСумма: 50 000 ₽ ≈ 3 703 ¥\nКуда: Alipay: 138 0000 0000\n/);
  assert.match(W.message({ ...yuan, payout: 'alipay_qr' }, YUAN, ''), /Куда: Alipay, QR-код пришлю в чате\n/);
  assert.match(clean(W.message(buyUsdt, { rate: 1 / 89.31 }, '')), /Сумма: 50 000 ₽ ≈ 559,84 ₮\nКуда: кошелёк TQ1abc, сеть TRC20\n/);
  const onExchange = { ...buyUsdt, source: 'exchange', exchange: 'Bybit', details: 'UID 77' };
  assert.match(W.message(onExchange, null, ''), /Куда: биржа Bybit, UID 77\n/);
});

test('сменили, что получить, — прежние реквизиты не остаются', () => {
  const toBaht = W.changeGet(buyUsdt, 'THB');
  assert.deepEqual([toBaht.address, toBaht.source, toBaht.amount], [undefined, undefined, '50000']);
  assert.equal(W.changeGet(yuan, 'THB').details, undefined);
  // Отдают USDT: кошелёк, откуда шлют, от смены получаемого не меняется
  assert.equal(W.changeGet(wallet, 'CNY').address, 'TQ1abc');
  // USDT на USDT не меняем, а чужой кошелёк в новую заявку не попадает
  const swapped = W.changeGive(buyUsdt, 'USDT');
  assert.deepEqual([swapped.get, swapped.address], [undefined, undefined]);
});

test('с биржи нужно название, с кошелька — адрес и сеть', () => {
  assert.match(W.problem('source', { give: 'USDT' }), /где лежит/);
  assert.match(W.problem('source', { source: 'exchange', exchange: '  ' }), /название биржи/);
  assert.match(W.problem('source', { source: 'wallet' }), /адрес/);
  assert.match(W.problem('source', { source: 'wallet', address: 'TQ1' }), /сеть/);
  assert.equal(W.problem('source', wallet), '');
  assert.equal(W.problem('source', exchange), '');
});

test('сумма: пустая, меньше минимума и без известного минимума', () => {
  assert.match(W.problem('amount', { give: 'RUB' }, RUB), /Введите сумму/);
  assert.match(W.problem('amount', { give: 'RUB', amount: '100' }, RUB), /меньше минимальной/);
  assert.equal(W.problem('amount', { give: 'RUB', amount: '3000' }, RUB), '');
  assert.equal(W.problem('amount', { give: 'RUB', amount: '1' }, null), '');
});

test('верификация заявку не останавливает', () => {
  // Среди вопросов и проверок её нет: о ней говорит окно, а не запрет
  for (const step of W.steps(rubles)) assert.equal(W.problem(step, rubles, RUB), '');
  assert.equal(W.firstOpen(rubles, dirFor), 'review');
});

test('сообщение оператору собирается из ответов', () => {
  const text = W.message(rubles, RUB, '1 ฿ = 2,65 ₽').replace(/\u00a0/g, ' ');
  assert.equal(text, [
    'Здравствуйте! Заявка с сайта:', '',
    'Отдаю: Рубли', 'Получаю: Баты', 'Сумма: 50 000 ₽ ≈ 18 867 ฿', 'Куда: перевод: Kasikorn 123',
    'Курс на сайте: 1 ฿ = 2,65 ₽', '',
    'Рубли отправлю со своего счёта. О верификации знаю.',
  ].join('\n'));
  assert.match(W.message(wallet, USDT, ''), /Крипта: кошелёк TQ1abc, сеть TRC20\n[^]*Куда: банкомат$/);
  assert.match(W.message(exchange, USDT, ''), /Крипта: биржа Bybit\n[^]*Куда: доставка: Паттайя\nКомментарий: меняю TON$/);
  assert.doesNotMatch(W.message(wallet, USDT, ''), /Рубли|верификации/);
});

test('без курса число не выдумываем', () => {
  assert.match(W.message(wallet, { min_from: 30, rate: null }, ''), /курс назовёт оператор/);
});

test('ссылка открывает чат оператора с готовым текстом', () => {
  const link = new URL(W.telegramLink('@Kometa_ex', 'a & b\n?'));
  assert.equal(link.origin + link.pathname, 'https://t.me/Kometa_ex');
  assert.equal(link.searchParams.get('text'), 'a & b\n?');
});

test('повторить можно только полную заявку, чужое и битое отбрасываем', () => {
  assert.deepEqual(W.restore(JSON.stringify(exchange)), exchange);
  assert.deepEqual(W.restore(JSON.stringify({ ...rubles, extra: '<b>', token: 'x' })), rubles, 'лишние поля не переживают');
  // Заявка, сохранённая до вопроса «что получить», была на баты
  const { get, ...old } = rubles;
  assert.deepEqual(W.restore(JSON.stringify(old)), rubles);
  for (const raw of [null, '', '{', '[]', '{"give":"BTC"}', JSON.stringify({ give: 'USDT', amount: '5' })]) assert.equal(W.restore(raw), null);
});

test('сменили валюту — недостающее спросят заново', () => {
  assert.equal(W.firstOpen({ ...rubles, give: 'USDT' }, dirFor), 'source');
  assert.equal(W.firstOpen({ give: 'RUB', get: 'THB', payout: 'atm' }, dirFor), 'amount');
});

test('в рублёвой заявке про криптовалюту не спрашиваем', () => {
  assert.doesNotMatch(Object.values(W.COMMENT.RUB).join(' '), /крипт|TON|USDT/i);
  assert.match(W.COMMENT.USDT.hint, /другую криптовалюту/);
  // Вернулись и выбрали рубли — комментарий о крипте и прежняя сумма не остаются
  const switched = W.changeGive(exchange, 'RUB');
  assert.equal(switched.comment, undefined);
  assert.equal(switched.amount, undefined);
  assert.equal(switched.payout, 'delivery');
  assert.deepEqual(W.changeGive(exchange, 'USDT'), exchange, 'та же валюта — ответы на месте');
});
