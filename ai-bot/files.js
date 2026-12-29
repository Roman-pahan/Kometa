'use strict';

/**
 * Файлы рабочего чата: каждый разбирается сразу, как пришёл.
 *
 * Содержание ложится строкой «[файл …]» в память чата, где его находит обычный
 * поиск по переписке. Сам файл на диск не сохраняем: он и так лежит в Telegram,
 * а на диске сайта — база и паспорта клиентов, и место там конечное.
 *
 * Разбор идёт в фоне по одному файлу за раз: альбом из десяти фото не должен
 * разом бить в лимиты OpenAI.
 */

const TG_API = 'https://api.telegram.org';
const OPENAI_RESPONSES = 'https://api.openai.com/v1/responses';
const OPENAI_TRANSCRIBE = 'https://api.openai.com/v1/audio/transcriptions';

// Больше этого Telegram боту файл не отдаёт
const MAX_BYTES = 20 * 1024 * 1024;
// Столько символов текстового файла уходит на разбор
const TEXT_LIMIT = 20000;
// Столько содержания ложится в память одной строкой
const NOTE_LIMIT = 3000;

const KIND_LABELS = {
  photo: 'фото', document: 'документ', voice: 'голосовое', audio: 'аудио', video: 'видео',
  video_note: 'кружок', animation: 'гифка', sticker: 'стикер',
};

const TEXT_EXT = /\.(txt|csv|tsv|json|md|xml|html?|log|ya?ml)$/i;
const OFFICE_EXT = /\.(docx?|xlsx?|pptx?|rtf|odt|ods)$/i;

const ANALYZE_PROMPT = [
  'Это файл из рабочего чата команды обменника. Кратко изложи его для памяти команды:',
  'что это за файл, ключевые цифры, суммы, курсы, имена, даты, реквизиты, договорённости.',
  'Чек или перевод — сумма, дата, отправитель, получатель, банк. Таблица — что в ней и итоги.',
  'По-русски, без вступлений, до 800 символов. Ничего не выдумывай: чего не видно — не пиши.',
].join(' ');

/** Какой файл в сообщении: вид, file_id, имя, тип, размер. Нет файла — null. */
function pickFile(msg) {
  if (!msg) return null;
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const best = msg.photo.slice().sort((a, b) => (b.file_size || b.width * b.height) - (a.file_size || a.width * a.height))[0];
    return { kind: 'photo', fileId: best.file_id, name: `photo_${msg.message_id}.jpg`, mime: 'image/jpeg', size: best.file_size || 0 };
  }
  // Гифка приходит и как animation, и как document — смотрим её первой
  for (const kind of ['animation', 'video_note', 'voice', 'audio', 'video', 'sticker', 'document']) {
    const f = msg[kind];
    if (!f || !f.file_id) continue;
    return {
      kind,
      fileId: f.file_id,
      name: f.file_name || defaultName(kind, msg.message_id, f.mime_type),
      mime: f.mime_type || '',
      size: f.file_size || 0,
      emoji: f.emoji || '',
    };
  }
  return null;
}

function defaultName(kind, msgId, mime) {
  const ext = { voice: 'ogg', video_note: 'mp4', video: 'mp4', animation: 'mp4', sticker: 'webp', audio: 'mp3' }[kind]
    || (mime && mime.split('/')[1]) || 'bin';
  return `${kind}_${msgId}.${ext}`;
}

/** Имя файла без опасных символов: путь на диске строится из него */
function safeName(name) {
  return String(name || 'file').replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^\.+/, '').slice(0, 80) || 'file';
}

function sizeLabel(bytes) {
  if (!bytes) return '';
  if (bytes < 1024 * 1024) return `, ${Math.max(1, Math.round(bytes / 1024))} КБ`;
  return `, ${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} МБ`;
}

/** Как файл разбирать — по виду, типу и расширению */
function analysisMode(file) {
  if (file.kind === 'sticker') return 'none';
  if (file.kind === 'animation') return 'none';
  if (file.kind === 'photo' || /^image\//.test(file.mime)) return 'image';
  if (file.mime === 'application/pdf' || /\.pdf$/i.test(file.name)) return 'pdf';
  if (['voice', 'audio', 'video', 'video_note'].includes(file.kind) || /^(audio|video)\//.test(file.mime)) return 'transcribe';
  // Офис раньше текста: у xlsx и docx в типе есть «xml» (openxmlformats), но это архив, а не текст
  if (OFFICE_EXT.test(file.name)) return 'office';
  if (/^text\//.test(file.mime) || /json|xml|csv/.test(file.mime) || TEXT_EXT.test(file.name)) return 'text';
  return 'none';
}

async function download(deps, file) {
  const fetchImpl = deps.fetchImpl || fetch;
  const info = await (await fetchImpl(`${TG_API}/bot${deps.token}/getFile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_id: file.fileId }),
  })).json();
  if (!info.ok) throw new Error('Telegram getFile: ' + (info.description || 'ошибка'));
  const r = await fetchImpl(`${TG_API}/file/bot${deps.token}/${info.result.file_path}`);
  if (!r.ok) throw new Error('Telegram не отдал файл: ' + r.status);
  return Buffer.from(await r.arrayBuffer());
}

async function responses(deps, content) {
  const fetchImpl = deps.fetchImpl || fetch;
  const r = await fetchImpl(OPENAI_RESPONSES, {
    method: 'POST',
    headers: { Authorization: `Bearer ${deps.openaiKey}`, 'Content-Type': 'application/json' },
    // Переписка не сохраняется на стороне OpenAI — как и у остальных запросов бота
    body: JSON.stringify({ model: deps.model, store: false, max_output_tokens: 900, input: [{ role: 'user', content }] }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`OpenAI ${r.status}: ${(j.error && j.error.message) || 'нет ответа'}`);
  if (typeof j.output_text === 'string' && j.output_text.trim()) return j.output_text.trim();
  const parts = [];
  for (const item of j.output || []) {
    if (item.type !== 'message') continue;
    for (const c of item.content || []) if ((c.type === 'output_text' || c.type === 'text') && c.text) parts.push(c.text);
  }
  return parts.join('\n').trim();
}

async function transcribe(deps, file, buf) {
  const fetchImpl = deps.fetchImpl || fetch;
  // Голосовые Telegram — это .oga, а OpenAI узнаёт формат по расширению: даём .ogg
  const filename = file.kind === 'voice' ? `voice_${Date.now()}.ogg` : safeName(file.name);
  const form = new FormData();
  form.append('model', deps.transcribeModel);
  form.append('file', new Blob([buf], { type: file.mime || 'application/octet-stream' }), filename);
  const r = await fetchImpl(OPENAI_TRANSCRIBE, { method: 'POST', headers: { Authorization: `Bearer ${deps.openaiKey}` }, body: form });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`OpenAI ${r.status}: ${(j.error && j.error.message) || 'нет ответа'}`);
  return String(j.text || '').trim();
}

/** Картинка или документ как часть запроса к модели */
function attachPart(file, buf, mode) {
  const b64 = buf.toString('base64');
  if (mode === 'image') {
    return { type: 'input_image', image_url: `data:${/^image\//.test(file.mime) ? file.mime : 'image/jpeg'};base64,${b64}` };
  }
  return { type: 'input_file', filename: safeName(file.name), file_data: `data:${file.mime || 'application/octet-stream'};base64,${b64}` };
}

/** Разбирает файл и возвращает его содержание для памяти */
async function analyze(deps, file, buf) {
  const mode = analysisMode(file);
  if (mode === 'image' || mode === 'pdf' || mode === 'office') {
    return responses(deps, [{ type: 'input_text', text: ANALYZE_PROMPT }, attachPart(file, buf, mode)]);
  }
  if (mode === 'text') {
    const text = buf.toString('utf8').slice(0, TEXT_LIMIT);
    return responses(deps, [{ type: 'input_text', text: `${ANALYZE_PROMPT}\n\nФайл «${file.name}»:\n${text}` }]);
  }
  if (mode === 'transcribe') {
    const text = await transcribe(deps, file, buf);
    return text ? 'Расшифровка: ' + text : 'Расшифровка пустая — слов не разобрать.';
  }
  return null;
}

/**
 * Кладёт содержание файла в память чата.
 *
 * deps: token, openaiKey, model, transcribeModel, save, fetchImpl.
 * Строка в памяти появляется всегда — даже если файл не скачался или не
 * разобрался: помощник должен хотя бы знать, что файл был и от кого.
 */
async function ingest(deps, msg, file, author) {
  const caption = String(msg.caption || '').trim();
  const head = `[файл «${file.name}» · ${KIND_LABELS[file.kind] || file.kind}${sizeLabel(file.size)}]` +
    (caption ? ` Подпись: ${caption}` : '');
  const remember = (body) => deps.save({
    chatId: msg.chat.id, at: new Date(msg.date * 1000).toISOString(), author, text: `${head}\n${body}`.slice(0, NOTE_LIMIT),
  });

  // Стикер разбирать нечего, его смысл — в эмодзи
  if (file.kind === 'sticker') return remember(`Стикер ${file.emoji}`.trim());
  if (file.size > MAX_BYTES) return remember('Больше 20 МБ — Telegram не даёт боту его скачать, содержание неизвестно.');
  if (!deps.openaiKey || analysisMode(file) === 'none') return remember('Содержимое не разбиралось.');
  try {
    return remember(await analyze(deps, file, await download(deps, file)) || 'Содержимое разобрать не удалось.');
  } catch (err) {
    return remember('Не удалось разобрать: ' + err.message);
  }
}

// Картинки, которые модель читает; остальные (heic, bmp…) передаём описанием
const MODEL_IMAGE_MIME = /^image\/(jpeg|png|webp|gif)$/;

/**
 * Файл как часть вопроса к модели — когда к боту обращаются, отвечая на
 * сообщение с файлом или прикладывая его к вопросу.
 *
 * Модель получает сам файл, а не пересказ из памяти: пересказ короткий, а
 * спросить могут о любой мелочи — номере счёта в чеке, строке в таблице.
 * Голос и видео модель слушать не умеет — для них отдаём расшифровку.
 * Не бросает: не вышло — модель получает объяснение, почему файла нет.
 */
async function forModel(deps, file) {
  const label = `«${file.name}» (${KIND_LABELS[file.kind] || file.kind})`;
  const note = (text) => ({ type: 'input_text', text: `Приложенный файл ${label}: ${text}` });
  const mode = analysisMode(file);
  if (mode === 'none') return note(file.kind === 'sticker' ? `стикер ${file.emoji}`.trim() : 'содержимое этого вида не читается.');
  if (mode === 'image' && !MODEL_IMAGE_MIME.test(file.mime)) return note(`картинка в формате ${file.mime || 'неизвестном'} — такой модель не читает.`);
  if (file.size > MAX_BYTES) return note('больше 20 МБ — Telegram не даёт боту его скачать.');
  try {
    const buf = await download(deps, file);
    if (mode === 'image' || mode === 'pdf' || mode === 'office') return attachPart(file, buf, mode);
    if (mode === 'text') return note('содержимое:\n' + buf.toString('utf8').slice(0, TEXT_LIMIT));
    const text = await transcribe(deps, file, buf);
    return note(text ? 'расшифровка: ' + text : 'расшифровка пустая — слов не разобрать.');
  } catch (err) {
    return note('открыть не удалось — ' + err.message);
  }
}

/**
 * Очередь разбора: по одному файлу за раз. Ошибка одного файла остальные не
 * останавливает — её получает тот, кто ставил задачу.
 */
function createQueue() {
  let tail = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.catch(() => {});
    return run;
  };
}

module.exports = { pickFile, ingest, forModel, analysisMode, safeName, createQueue, MAX_BYTES };
