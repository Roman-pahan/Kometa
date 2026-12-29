// Заявка по вопросам: порядок вопросов, проверки и готовый текст оператору.

const { test } = require('node:test');
const assert = require('node:assert');
const W = require('../public/order-wizard.js');

const RUB = { min_from: 3000, rate: 1 / 2.65 };
const USDT = { min_from: 30, rate: 33.2 };
const dirFor = a => (a.give === 'RUB' ? RUB : USDT);
const rubles = { give: 'RUB', amount: '50000', payout: 'transfer', details: 'Kasikorn 123' };
const wallet = { give: 'USDT', source: 'wallet', address: 'TQ1abc', network: 'TRC20', amount: '1000', payout: 'atm' };
const exchange = { give: 'USDT', source: 'exchange', exchange: 'Bybit', amount: '1000', payout: 'delivery', details: 'Паттайя', comment: 'меняю TON' };

test('про кошелёк и биржу спрашиваем только за крипту', () => {
  assert.deepEqual(W.steps({ give: 'RUB' }), ['give', 'amount', 'payout', 'comment', 'review']);
  assert.deepEqual(W.steps({ give: 'USDT' }), ['give', 'source', 'amount', 'payout', 'comment', 'review']);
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
  assert.match(W.problem('amount', { give: 'RUB', amount: '100' }, RUB), /Минимальная сумма: 3.000 ₽/);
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
    'Меняю: Рубли → баты', 'Сумма: 50 000 ₽ ≈ 18 867 ฿', 'Получу: перевод: Kasikorn 123',
    'Курс на сайте: 1 ฿ = 2,65 ₽', '',
    'Рубли отправлю со своего счёта. О верификации знаю.',
  ].join('\n'));
  assert.match(W.message(wallet, USDT, ''), /Крипта: кошелёк TQ1abc, сеть TRC20\n[^]*Получу: банкомат$/);
  assert.match(W.message(exchange, USDT, ''), /Крипта: биржа Bybit\n[^]*Получу: доставка: Паттайя\nКомментарий: меняю TON$/);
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
  for (const raw of [null, '', '{', '[]', '{"give":"BTC"}', JSON.stringify({ give: 'USDT', amount: '5' })]) assert.equal(W.restore(raw), null);
});

test('сменили валюту — недостающее спросят заново', () => {
  assert.equal(W.firstOpen({ ...rubles, give: 'USDT' }, dirFor), 'source');
  assert.equal(W.firstOpen({ give: 'RUB', payout: 'atm' }, dirFor), 'amount');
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
