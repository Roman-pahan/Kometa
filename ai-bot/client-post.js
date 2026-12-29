'use strict';

/**
 * Пост с курсом для клиентов: видео и под ним цены с сайта.
 *
 * Текст и видео — те, что команда раньше публиковала в группе руками. Сюда
 * приходят только цены сайта: себестоимости и наценки здесь нет и быть не может.
 */

const fs = require('fs');
const path = require('path');
const lib = require('./rates');

// Главная группа: курс всегда публикуется в одной и той же её теме
const GROUP = 'Kometa_Exchange';
const TOPIC = 5;

const VIDEO = path.join(__dirname, 'client-post.mp4');
// Цены приходят раз в час. Старше — значит, бот курсов молчит, и такой пост обманет клиента
const STALE_MS = 6 * 60 * 60 * 1000;

// Анимированные эмодзи видны, если у владельца бота есть Telegram Premium, иначе — обычные
const emoji = (id, plain) => `<tg-emoji emoji-id="${id}">${plain}</tg-emoji>`;
const num = (n) => n.toLocaleString('ru-RU', { maximumFractionDigits: 2 });

/** Подпись к видео. prices — направления сайта: { from, to, rate, at } */
function caption(prices, { now = Date.now(), contact }) {
  const find = (from, to) => prices.find((p) => p.from === from && p.to === to && p.rate > 0);
  // perGiven — цена за единицу того, что клиент отдаёт, иначе за единицу того, что получает
  const price = (from, to, perGiven) => {
    const p = find(from, to);
    if (!p) throw new Error(`на сайте нет курса ${from} → ${to}`);
    if (p.at && now - Date.parse(p.at) > STALE_MS) throw new Error(`курс ${from} → ${to} на сайте устарел`);
    return num(perGiven ? p.rate : 1 / p.rate);
  };
  const [, month, day] = lib.thaiDay(now).split('-');
  const keyUsdt = find('KEY', 'USDT');
  const keyRub = find('KEY', 'RUB');
  return [
    `${emoji('5224607267797606837', '☄️')} Курс на ${day}.${month}`,
    '',
    `USDT → рубли: 1 USDT = ${price('USDT', 'RUB', true)}₽`,
    `Рубли → USDT: 1 USDT = ${price('RUB', 'USDT')}₽`,
    `Рубли → баты: 1 ฿ = ${price('RUB', 'THB')}₽`,
    `Баты → рубли: 1 ฿ = ${price('THB', 'RUB', true)}₽`,
    `USDT → баты: 1 USDT = ${price('USDT', 'THB', true)}฿`,
    `Баты → USDT: 1 USDT = ${price('THB', 'USDT')}฿`,
    'Рубли → юани: 1 ¥ = курс по запросу',
    'USDT → юани: 1 ₮ = курс по запросу',
    'Баты → юани: 1 ¥ = курс по запросу',
    '',
    `${emoji('5215706742645599766', '💲')} Баты выдаём через банкомат по QR-коду, переводом или доставкой по Паттайе. ` +
      'Рубли отправляем на карту любого банка РФ. Юани уходят моментально на Alipay.',
    '',
    ...(keyUsdt && keyRub ? [
      `${emoji('5440642430569306180', '✔️')} Выкупаем ключи TF2 (Team Fortress 2 — Mann Co. Supply Crate Key): ` +
        `1 ключ = ${num(keyUsdt.rate)} USDT или ${num(keyRub.rate)} ₽. Передача через обмен в Steam, оплата после получения.`,
      '',
    ] : []),
    `${emoji('5868710160125398213', '🚀')} Менеджер @${contact}`,
    `${emoji('5213176268173881445', '❤️')} Отзывы и обсуждения — здесь`,
    '',
    `${emoji('5451667298085541815', '🤩')} Kometa Exchange — деньги на нужной орбите.`,
  ].join('\n');
}

/** Ответ постороннему в личке: к кому обращаться по обмену */
function greeting(contact) {
  const link = `https://t.me/${contact}`;
  return {
    text: [
      `${emoji('5224607267797606837', '☄️')} <b>Kometa Exchange</b>`,
      '',
      'Здравствуйте! По вопросам обмена обращайтесь к нашему менеджеру:',
      `${emoji('5868710160125398213', '🚀')} ${link}`,
      '',
      `${emoji('5215706742645599766', '💲')} Рубли, USDT и баты: подскажем курс и поможем с обменом.`,
      '',
      `${emoji('5451667298085541815', '🤩')} Деньги на нужной орбите.`,
    ].join('\n'),
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [[{ text: '🚀 Написать менеджеру', url: link }]] },
  };
}

/** Сам пост: видео без звука Telegram показывает как гифку, по кругу */
function build(chatId, topic, text) {
  const form = new FormData();
  form.set('chat_id', String(chatId));
  if (topic) form.set('message_thread_id', String(topic));
  form.set('caption', text);
  form.set('parse_mode', 'HTML');
  form.set('animation', new Blob([fs.readFileSync(VIDEO)], { type: 'video/mp4' }), 'kurs.mp4');
  return form;
}

const isMain = (chat) => String(chat.username || '').toLowerCase() === GROUP.toLowerCase();

module.exports = { caption, build, greeting, isMain, GROUP, TOPIC };
