'use strict';

/**
 * Живые цены криптовалют для ИИ-помощника.
 * Источник — публичный API Binance (без ключа и регистрации).
 * Берём последнюю цену к USDT и изменение за сутки.
 */

const API = 'https://api.binance.com/api/v3/ticker/24hr';

// Как люди пишут монеты в чате → тикер Binance
const ALIASES = {
  BITCOIN: 'BTC', БИТКОИН: 'BTC', БИТОК: 'BTC', БТС: 'BTC',
  ETHEREUM: 'ETH', ЭФИР: 'ETH', ЭФИРИУМ: 'ETH',
  TETHER: 'USDT', ЮСДТ: 'USDT',
  TONCOIN: 'TON', ТОН: 'TON',
  SOLANA: 'SOL', TRON: 'TRX', ТРОН: 'TRX',
  DOGECOIN: 'DOGE', RIPPLE: 'XRP',
};

function ticker(coin) {
  const c = String(coin || '').trim().toUpperCase().replace(/[^A-ZА-Я0-9]/g, '');
  return ALIASES[c] || c;
}

const num = (v) => (v == null || v === '' ? null : Number(v));

/**
 * Цены монет. Возвращает массив: {монета, цена_usdt, изменение_24ч, максимум_24ч, минимум_24ч}.
 * USDT сам по себе — это и есть единица, для него отдаём 1.
 */
async function fetchPrices(coins) {
  const list = [...new Set((coins || []).map(ticker).filter(Boolean))].slice(0, 10);
  if (!list.length) return [];

  const out = [];
  const pairs = [];
  for (const c of list) {
    if (c === 'USDT') out.push({ монета: 'USDT', цена_usdt: 1 });
    else pairs.push(c);
  }
  if (!pairs.length) return out;

  const symbols = JSON.stringify(pairs.map((c) => c + 'USDT'));
  const r = await fetch(`${API}?symbols=${encodeURIComponent(symbols)}`, { signal: AbortSignal.timeout(12000) });
  if (!r.ok) {
    // Неизвестный тикер валит весь запрос — пробуем по одному, чтобы отдать хоть что-то
    for (const c of pairs) {
      try {
        const one = await fetch(`${API}?symbol=${c}USDT`, { signal: AbortSignal.timeout(12000) });
        if (!one.ok) { out.push({ монета: c, ошибка: 'нет такой пары на Binance' }); continue; }
        out.push(format(c, await one.json()));
      } catch (err) {
        out.push({ монета: c, ошибка: err.message });
      }
    }
    return out;
  }
  const data = await r.json();
  for (const d of Array.isArray(data) ? data : [data]) {
    out.push(format(String(d.symbol).replace(/USDT$/, ''), d));
  }
  return out;
}

function format(coin, d) {
  return {
    монета: coin,
    цена_usdt: num(d.lastPrice),
    изменение_24ч_процент: num(d.priceChangePercent),
    максимум_24ч: num(d.highPrice),
    минимум_24ч: num(d.lowPrice),
  };
}

module.exports = { fetchPrices, ticker };
