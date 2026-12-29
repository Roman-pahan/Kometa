// Заявка на баты: по одному вопросу за раз, в конце — готовое сообщение в Telegram.
//
// На сервере заявка не хранится. Клиент отвечает на вопросы и отправляет текст
// оператору сам, со своего аккаунта: так у оператора сразу есть с кем говорить.
// Последняя заявка запоминается в браузере клиента, чтобы её можно было повторить.
//
// Наверху — правила без разметки, их проверяют тесты. Ниже — отрисовка.

const OrderWizard = (() => {
  const GIVE = {
    RUB: { label: 'Рубли', sign: '₽' },
    USDT: { label: 'USDT', sign: '₮' },
  };
  const SOURCE = { wallet: 'Кошелёк', exchange: 'Биржа' };
  const PAYOUT = { atm: 'Банкомат', delivery: 'Доставка', transfer: 'Перевод' };
  // Подсказка к комментарию: про другую криптовалюту — только тем, кто меняет крипту
  const COMMENT = {
    RUB: { hint: 'Необязательно. Всё, что важно знать оператору.', example: 'Например: баты нужны сегодня до 18:00' },
    USDT: { hint: 'Необязательно. Если меняете другую криптовалюту — напишите, какую.', example: 'Например: меняю TON' },
  };
  const NETWORKS = ['TRC20', 'ERC20', 'BEP20', 'TON', 'SOL'];

  const text = value => String(value ?? '').trim();

  // Вопросы зависят от ответов: про кошелёк и биржу спрашиваем только за крипту
  function steps(a) {
    return ['give', ...(a.give === 'USDT' ? ['source'] : []), 'amount', 'payout', 'comment', 'review'];
  }

  // Чего не хватает на этом вопросе. Пустая строка — можно идти дальше.
  function problem(step, a, dir) {
    if (step === 'give') return GIVE[a.give] ? '' : 'Выберите, что меняете';
    if (step === 'source') {
      if (!SOURCE[a.source]) return 'Выберите, где лежит крипта';
      if (a.source === 'exchange') return text(a.exchange) ? '' : 'Напишите название биржи';
      if (!text(a.address)) return 'Вставьте адрес кошелька';
      return text(a.network) ? '' : 'Укажите сеть';
    }
    if (step === 'amount') {
      const amount = Number(a.amount);
      if (!Number.isFinite(amount) || amount <= 0) return 'Введите сумму';
      const min = dir ? Number(dir.min_from) || 0 : 0;
      return amount < min ? `Минимальная сумма: ${number(min)} ${GIVE[a.give].sign}` : '';
    }
    if (step === 'payout') return PAYOUT[a.payout] ? '' : 'Выберите, как получить баты';
    return '';
  }

  // Сменили валюту: сумма в рублях и в USDT — разные числа, а «меняю TON» к рублям не относится
  function changeGive(a, give) {
    const next = { ...a, give };
    if (a.give && a.give !== give) { delete next.amount; delete next.comment; }
    return next;
  }

  // Первый вопрос, на который ответа ещё нет: у готовой заявки это сверка
  function firstOpen(a, dirFor) {
    return steps(a).find(step => step !== 'review' && problem(step, a, dirFor(a))) || 'review';
  }

  const number = n => Number(n).toLocaleString('ru-RU', { maximumFractionDigits: 2 });

  // Сколько батов выйдет по курсу витрины. Копейки не обещаем, поэтому вниз.
  const baht = (a, dir) => (dir && dir.rate != null ? Math.floor(Number(a.amount) * dir.rate) : null);

  // Строки сверки: что показать человеку и что уйдёт в сообщении
  function summary(a, dir) {
    const rows = [['give', 'Меняю', `${GIVE[a.give].label} → баты`]];
    if (a.give === 'USDT') {
      rows.push(['source', 'Крипта', a.source === 'exchange'
        ? `биржа ${text(a.exchange)}`
        : `кошелёк ${text(a.address)}, сеть ${text(a.network)}`]);
    }
    const out = baht(a, dir);
    rows.push(['amount', 'Сумма', `${number(a.amount)} ${GIVE[a.give].sign}` +
      (out == null ? ' (курс назовёт оператор)' : ` ≈ ${number(out)} ฿`)]);
    const place = a.payout === 'atm' ? '' : text(a.details);
    rows.push(['payout', 'Получу', PAYOUT[a.payout].toLowerCase() + (place ? `: ${place}` : '')]);
    if (text(a.comment)) rows.push(['comment', 'Комментарий', text(a.comment)]);
    return rows;
  }

  // Готовый текст для оператора
  function message(a, dir, rateText) {
    const lines = ['Здравствуйте! Заявка с сайта:', ''];
    for (const [, label, value] of summary(a, dir)) lines.push(`${label}: ${value}`);
    if (rateText) lines.push(`Курс на сайте: ${rateText}`);
    if (a.give === 'RUB') lines.push('', 'Рубли отправлю со своего счёта. О верификации знаю.');
    return lines.join('\n');
  }

  const telegramLink = (username, body) =>
    `https://t.me/${encodeURIComponent(String(username || '').replace(/^@/, ''))}?text=${encodeURIComponent(body)}`;

  // Что именно запоминаем: только ответы, ничего лишнего
  const FIELDS = ['give', 'source', 'exchange', 'address', 'network', 'amount', 'payout', 'details', 'comment'];
  const pick = a => Object.fromEntries(FIELDS.filter(key => a && a[key] !== undefined && a[key] !== '').map(key => [key, a[key]]));

  // Испорченную или чужую запись не показываем: повторять можно только полную заявку
  function restore(raw) {
    try {
      const a = pick(JSON.parse(raw));
      return a.give && firstOpen(a, () => null) === 'review' ? a : null;
    } catch (_) { return null; }
  }

  return { GIVE, SOURCE, PAYOUT, COMMENT, NETWORKS, steps, problem, changeGive, firstOpen, summary, message, telegramLink, pick, restore, number, baht };
})();

if (typeof module !== 'undefined') module.exports = OrderWizard;

// ---------- Отрисовка ----------

function initOrderWizard(root, { directions, telegram, rublesNotice }) {
  const W = OrderWizard;
  const STORAGE = 'kometa_last_order';
  const dirFor = a => directions.find(d => d.from_cur === a.give && d.to_cur === 'THB') || null;
  // Хранилище браузера может быть закрыто — тогда просто нечего повторять
  const last = () => { try { return W.restore(localStorage.getItem(STORAGE)); } catch (_) { return null; } };
  const remember = a => { try { localStorage.setItem(STORAGE, JSON.stringify(W.pick(a))); } catch (_) { /* повторить не выйдет */ } };
  const forget = () => { try { localStorage.removeItem(STORAGE); } catch (_) { /* уже пусто */ } };

  let a = {};
  let step = 'give';
  // Пришли на вопрос со сверки кнопкой «Изменить» — после ответа туда и вернёмся
  let editing = false;

  const TITLES = {
    give: 'Что меняете на баты?',
    source: 'Где лежит крипта?',
    amount: 'Сколько меняете?',
    payout: 'Как получить баты?',
    comment: 'Комментарий',
    review: 'Проверьте заявку',
  };

  function go(next) { step = next; render(); }

  async function forward() {
    const error = W.problem(step, a, dirFor(a));
    if (error) {
      const msg = root.querySelector('.msg');
      showMsg(msg, error);
      return;
    }
    // О верификации говорим сразу, как только понятно, что платить будут рублями
    if (step === 'give' && a.give === 'RUB') await rublesNotice();
    if (editing) {
      editing = false;
      // Сменили валюту — могли появиться новые вопросы
      return go(W.firstOpen(a, dirFor));
    }
    const list = W.steps(a);
    go(list[list.indexOf(step) + 1]);
  }

  function back() {
    if (editing) { editing = false; return go('review'); }
    const list = W.steps(a);
    go(list[Math.max(0, list.indexOf(step) - 1)]);
  }

  async function repeat() {
    const saved = last();
    if (!saved) return;
    a = saved;
    editing = false;
    trackEvent('exchange_click');
    if (a.give === 'RUB') await rublesNotice();
    go(W.firstOpen(a, dirFor));
  }

  // Большие кнопки ответа. Выбор без уточнений сразу ведёт к следующему вопросу.
  const choices = (name, options, chosen) => `<div class="choices" role="group">${options.map(([key, label, note]) =>
    `<button type="button" class="choice ${chosen === key ? 'active' : ''}" aria-pressed="${chosen === key}" data-${name}="${key}">
      <b>${esc(label)}</b>${note ? `<span>${esc(note)}</span>` : ''}</button>`).join('')}</div>`;
  const input = (key, label, attrs = '') =>
    `<label class="field"><span>${label}</span><input type="text" data-field="${key}" value="${esc(a[key] || '')}" ${attrs}></label>`;

  const BODY = {
    give: () => {
      const saved = last();
      return (saved ? `<div class="repeat">
          <div><b>Прошлая заявка</b><span class="muted small">${esc(W.number(saved.amount))} ${W.GIVE[saved.give].sign} → ${esc(W.PAYOUT[saved.payout].toLowerCase())}</span></div>
          <button type="button" class="btn small primary" data-act="repeat">🔁 Повторить</button>
          <button type="button" class="btn small" data-act="forget" title="Заявка хранится только в этом браузере">Забыть</button>
        </div>` : '') +
        choices('give', [['RUB', 'Рубли', 'оплата по QR СБП'], ['USDT', 'USDT', 'другая криптовалюта — отметьте её в комментарии']]
          .filter(([key]) => dirFor({ give: key })), a.give);
    },
    source: () => choices('source', [
      ['wallet', 'Кошелёк', 'обычный: Trust Wallet, Tonkeeper, Ledger'],
      ['exchange', 'Биржа', 'например Bybit, Binance, OKX'],
    ], a.source) +
      (a.source === 'exchange' ? input('exchange', 'Какая биржа?', 'placeholder="Bybit" autocomplete="off"') : '') +
      (a.source === 'wallet' ? `<div class="form-grid">
          ${input('address', 'Адрес кошелька', 'placeholder="с которого отправите" autocomplete="off" spellcheck="false"')}
          ${input('network', 'Сеть', 'placeholder="TRC20" list="networks" autocomplete="off"')}
          <datalist id="networks">${W.NETWORKS.map(n => `<option value="${n}">`).join('')}</datalist>
        </div>` : ''),
    amount: () => `<label class="field"><span>Отдаёте</span>
        <span class="amount-input"><input type="number" inputmode="decimal" min="0" step="any" data-field="amount" value="${esc(a.amount || '')}" placeholder="0">
        <b>${W.GIVE[a.give].sign}</b></span></label>
      <p class="wizard-result" data-result></p>`,
    payout: () => choices('payout', [
      ['atm', 'Банкомат', 'снимете наличные сами'],
      ['delivery', 'Доставка', 'привезём наличные'],
      ['transfer', 'Перевод', 'на тайский счёт'],
    ], a.payout) +
      (a.payout === 'delivery' ? input('details', 'Куда привезти (можно уточнить в чате)', 'placeholder="Город, улица, дом"') : '') +
      (a.payout === 'transfer' ? input('details', 'Банк и номер счёта (можно уточнить в чате)', 'placeholder="Kasikorn, 123-4-56789-0"') : ''),
    comment: () => `<label class="field"><span>${W.COMMENT[a.give].hint}</span>
        <textarea data-field="comment" rows="3" placeholder="${W.COMMENT[a.give].example}">${esc(a.comment || '')}</textarea></label>`,
    review: () => {
      const dir = dirFor(a);
      const link = W.telegramLink(telegram, body());
      return `<dl class="review">${W.summary(a, dir).map(([key, label, value]) =>
        `<div><dt>${label}</dt><dd>${esc(value)}</dd><button type="button" class="link" data-edit="${key}">Изменить</button></div>`).join('')}</dl>
        <p class="muted small">${dir && dir.rate != null ? `Курс: ${esc(rateText(dir))}. ` : ''}Точную сумму и реквизиты подтвердит оператор.</p>
        <div class="wizard-send">
          <a class="btn success" id="submitOrderBtn" href="${esc(link)}" target="_blank" rel="noopener">✈️ Отправить в Telegram</a>
          <button type="button" class="btn" data-act="copy">Скопировать текст</button>
        </div>
        <p class="muted small" data-sent>Откроется чат с оператором, текст уже будет вставлен. Заявка уйдёт, когда вы нажмёте там «Отправить».</p>`;
    },
  };

  const body = () => { const dir = dirFor(a); return W.message(a, dir, dir && dir.rate != null ? rateText(dir) : ''); };

  function showResult() {
    const out = root.querySelector('[data-result]');
    if (!out) return;
    const dir = dirFor(a);
    if (!dir || dir.rate == null) { out.textContent = 'Курс назовёт оператор в чате.'; return; }
    const amount = Number(a.amount) || 0;
    out.innerHTML = `Получите ≈ <b>${W.number(W.baht({ ...a, amount }, dir))} ฿</b> <span class="muted small">${esc(rateText(dir))}</span>`;
  }

  function render(focus = true) {
    const list = W.steps(a);
    const index = list.indexOf(step);
    root.innerHTML = `
      <div class="wizard-bar"><i style="width:${(index + 1) / list.length * 100}%"></i></div>
      <p class="muted small">${step === 'review' ? 'Готово, остался последний шаг' : `Вопрос ${index + 1} из ${list.length - 1}`}</p>
      <h3 tabindex="-1">${TITLES[step]}</h3>
      ${BODY[step]()}
      <div class="msg"></div>
      <div class="flex wizard-nav">
        ${index > 0 || editing ? '<button type="button" class="btn" data-act="back">Назад</button>' : ''}
        ${step === 'review' ? '<button type="button" class="btn" data-act="restart">Начать заново</button>'
          : `<button type="button" class="btn primary" data-act="next">${step === 'comment' && !a.comment && !editing ? 'Пропустить' : 'Дальше'}</button>`}
      </div>`;
    showResult();
    wire();
    if (focus) {
      const target = root.querySelector('[data-field]') || root.querySelector('h3');
      target.focus({ preventScroll: true });
      const top = root.getBoundingClientRect().top;
      // На телефоне следующий вопрос может оказаться выше экрана
      if (top < 0) root.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function wire() {
    root.querySelectorAll('[data-field]').forEach(field => {
      field.oninput = () => {
        a[field.dataset.field] = field.value;
        hideMsg(root.querySelector('.msg'));
        showResult();
        const next = root.querySelector('[data-act="next"]');
        if (step === 'comment' && next && !editing) next.textContent = field.value.trim() ? 'Дальше' : 'Пропустить';
      };
      field.onkeydown = e => { if (e.key === 'Enter' && field.tagName === 'INPUT') { e.preventDefault(); forward(); } };
    });
    root.querySelectorAll('[data-give]').forEach(btn => {
      btn.onclick = () => {
        a = W.changeGive(a, btn.dataset.give);
        trackEvent('exchange_click');
        forward();
      };
    });
    root.querySelectorAll('[data-source]').forEach(btn => { btn.onclick = () => { a.source = btn.dataset.source; render(); }; });
    root.querySelectorAll('[data-payout]').forEach(btn => {
      btn.onclick = () => {
        if (a.payout !== btn.dataset.payout) delete a.details;
        a.payout = btn.dataset.payout;
        if (a.payout === 'atm') forward(); else render();
      };
    });
    root.querySelectorAll('[data-edit]').forEach(btn => { btn.onclick = () => { editing = true; go(btn.dataset.edit); }; });
    const acts = {
      next: forward, back, repeat,
      forget: () => { forget(); render(); },
      restart: () => { a = {}; editing = false; go('give'); },
      copy: async btn => {
        remember(a);
        try { await navigator.clipboard.writeText(body()); btn.textContent = 'Скопировано'; }
        catch (_) { prompt('Скопируйте текст заявки', body()); }
      },
    };
    root.querySelectorAll('[data-act]').forEach(btn => { btn.onclick = () => acts[btn.dataset.act](btn); });
    const send = document.getElementById('submitOrderBtn');
    if (send) {
      send.onclick = () => {
        remember(a);
        root.querySelector('[data-sent]').innerHTML =
          '<b>Telegram открылся?</b> Нажмите там «Отправить» — без этого оператор заявку не увидит. Не открылся — скопируйте текст и отправьте сами.';
      };
    }
  }

  render(false);
  return {
    repeat,
    hasLast: () => !!last(),
    // Из калькулятора: валюта и сумма уже выбраны
    async start(give, amount) {
      a = { give, ...(Number(amount) > 0 ? { amount: String(amount) } : {}) };
      editing = false;
      trackEvent('exchange_click');
      if (give === 'RUB') await rublesNotice();
      go(W.firstOpen(a, dirFor));
    },
  };
}
