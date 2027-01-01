// Заявки с сайта -> Telegram. Vercel запускает этот файл на своём сервере по адресу /api/telegram.
//
// Токен и Chat ID сюда НЕ вписывать. Они хранятся в Vercel -> Settings -> Environment Variables:
//   TELEGRAM_BOT_TOKEN   токен от @BotFather
//   TELEGRAM_CHAT_ID     куда присылать заявки (у группы число начинается с минуса)
//   SUPABASE_SECRET_KEY  секретный ключ Supabase (sb_secret_...), чтобы показывать фото документов в Telegram.
//                        Без него заявка придёт без фото, а бот напишет об этом в чат
// SUPABASE_URL уже задан там же для самого сайта.
//
// Проверка настройки: откройте в браузере https://адрес-сайта/api/telegram

// Номер виден на странице проверки: по нему понятно, дошёл ли новый файл до сайта
const VERSION = '3 (фото отправляются файлами)';

const settings = () => ({
  token: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  chatId: (process.env.TELEGRAM_CHAT_ID || '').trim()
});
const storageSettings = () => ({
  url: (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, ''),
  key: (process.env.SUPABASE_SECRET_KEY || '').trim()
});

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
});
const page = (text) => new Response(text, {
  headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
});
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// body: обычный объект или FormData, если отправляем сам файл
async function callTelegram(token, method, body, timeout = 8000) {
  const isFile = body instanceof FormData;
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: isFile ? {} : { 'Content-Type': 'application/json' },
      body: isFile ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout)
    });
  } catch {
    return { ok: false, error_code: 0, description: 'нет ответа от Telegram' }; // без адреса запроса, чтобы токен не попал в логи
  }
  return response.json().catch(() => ({ ok: false, error_code: response.status, description: 'непонятный ответ Telegram' }));
}

// ==================== ФОТО ДОКУМЕНТОВ ====================
const BUCKET = 'documents';
const ALBUMS = [['license', 'Водительские права'], ['tech', 'Техпаспорт']]; // имя файла в Storage и подпись
const PHOTO_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }; // остальное, например HEIC, отправляем файлом

// Понятная причина, если переменные в Vercel не заданы или перепутаны. Пустая строка: всё на месте
function storageProblem() {
  const { url, key } = storageSettings();
  if (!url) return 'в Vercel нет переменной SUPABASE_URL';
  if (!key) return 'в Vercel нет переменной SUPABASE_SECRET_KEY. Если вы её только что добавили, сделайте Redeploy';
  if (key.startsWith('sb_publishable_')) return 'в SUPABASE_SECRET_KEY вписан публичный ключ, а нужен секретный, он начинается с sb_secret_';
  return '';
}

async function callStorage(path, body) {
  const { url, key } = storageSettings();
  let response;
  try {
    response = await fetch(url + '/storage/v1' + path, {
      method: body ? 'POST' : 'GET',
      headers: { apikey: key, Authorization: 'Bearer ' + key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10000)
    });
  } catch {
    throw new Error('Supabase не ответил'); // без подробностей запроса, чтобы ключ не попал в чат
  }
  if (!response.ok) {
    const details = await response.json().catch(() => ({}));
    throw new Error(`Supabase ответил ${response.status} ${details.message || details.error || ''}`.trim());
  }
  return response;
}

// Скачивает файлы из закрытой папки заявки. То же, что supabase.storage.from('documents').download(...)
async function downloadPhotos(app, problems) {
  const list = await (await callStorage('/object/list/' + BUCKET, { prefix: app.folder, limit: 20, sortBy: { column: 'name', order: 'asc' } })).json();
  const found = list.filter((file) => /^(license|tech)-\d+$/.test(file.name));
  if (found.length < app.photos) problems.push(`в Supabase найдено фото: ${found.length} из ${app.photos}`);
  const photos = await Promise.all(found.map(async ({ name }) => {
    try {
      const blob = await (await callStorage(`/object/${BUCKET}/${app.folder}/${name}`)).blob();
      const type = blob.type.split(';')[0].toLowerCase();
      return { kind: name.split('-')[0], blob, isPhoto: type in PHOTO_TYPES, filename: name + '.' + (PHOTO_TYPES[type] || (type === 'image/heif' ? 'heif' : 'heic')) };
    } catch (error) {
      problems.push(`${name} не скачалось, ${error.message}`);
      return null;
    }
  }));
  return photos.filter(Boolean);
}

// Отправляет сами файлы (FormData), а не ссылки
async function sendFiles(token, common, method, field, photos, caption) {
  const form = new FormData();
  form.set('chat_id', common.chat_id);
  form.set('reply_parameters', JSON.stringify(common.reply_parameters));
  if (method === 'sendMediaGroup') {
    form.set('media', JSON.stringify(photos.map((photo, i) => ({ type: 'photo', media: 'attach://file' + i, ...(i ? {} : { caption }) }))));
    photos.forEach((photo, i) => form.set('file' + i, photo.blob, photo.filename));
  } else {
    form.set('caption', caption);
    form.set(field, photos[0].blob, photos[0].filename);
  }
  return callTelegram(token, method, form, 20000);
}

async function sendAlbum(token, common, photos, caption, problems) {
  let asDocuments = photos.filter((photo) => !photo.isPhoto);
  const pictures = photos.filter((photo) => photo.isPhoto);
  if (pictures.length) {
    // sendMediaGroup принимает от 2 до 10 фото, одно фото отправляется через sendPhoto
    const method = pictures.length > 1 ? 'sendMediaGroup' : 'sendPhoto';
    const result = await sendFiles(token, common, method, 'photo', pictures, caption);
    if (!result.ok) {
      problems.push(`${method}: ${result.error_code || ''} ${result.description}`.replace('  ', ' '));
      // Код 400: Telegram точно ничего не отправил, присылаем эти снимки обычными файлами
      if (result.error_code === 400) asDocuments = photos;
    }
  }
  for (const photo of asDocuments) {
    const result = await sendFiles(token, common, 'sendDocument', 'document', [photo], caption);
    if (!result.ok) problems.push(`sendDocument: ${result.error_code || ''} ${result.description}`.replace('  ', ' '));
  }
}

// Отправляет фото ответом на сообщение с заявкой: права и техпаспорт отдельными альбомами.
// Сама заявка к этому моменту уже доставлена. О любой ошибке бот пишет в тот же чат
async function sendPhotos(token, chatId, app, messageId) {
  const common = { chat_id: chatId, reply_parameters: { message_id: messageId, allow_sending_without_reply: true } };
  const problems = [];
  try {
    const problem = storageProblem();
    if (problem) throw new Error(problem);
    const photos = await downloadPhotos(app, problems);
    for (const [kind, title] of ALBUMS) {
      const album = photos.filter((photo) => photo.kind === kind);
      if (album.length) await sendAlbum(token, common, album, title + ': ' + app.name, problems);
    }
  } catch (error) {
    problems.push(error.message);
  }
  if (!problems.length) return;
  console.error('Ошибка отправки фото:', problems.join('; '));
  await callTelegram(token, 'sendMessage', { ...common, text: ('⚠️ Ошибка отправки фото: ' + problems.join('; ')).slice(0, 3500) });
}

// Простая защита от потока поддельных заявок: не больше 15 за 10 минут с одного адреса
const recent = new Map();
function tooMany(ip) {
  const now = Date.now();
  if (recent.size > 1000) recent.clear();
  const times = (recent.get(ip) || []).filter((time) => now - time < 10 * 60 * 1000);
  times.push(now);
  recent.set(ip, times);
  return times.length > 15;
}

// Проверяем всё, что пришло из браузера
function readApplication(data) {
  if (!data || typeof data !== 'object') return null;
  const { source, phone, format, lang, photos, folder, saved } = data;
  if (!['form', 'chat'].includes(source) || !/^\+996\d{9}$/.test(phone)) return null;
  const app = { source, phone, lang: lang === 'kg' ? 'kg' : 'ru' };
  if (source === 'chat') return app;

  const name = typeof data.name === 'string' ? data.name.trim().replace(/\s+/g, ' ') : '';
  if (name.length < 2 || name.length > 150 || !['own', 'rent'].includes(format)) return null;
  return {
    ...app, name, format,
    photos: Number.isInteger(photos) && photos >= 0 && photos <= 20 ? photos : 0,
    folder: /^996\d{9}_[0-9a-f-]{36}$/.test(folder) && folder.startsWith(phone.slice(1)) ? folder : '',
    saved: saved === true
  };
}

function message(app) {
  const time = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Asia/Bishkek', dateStyle: 'short', timeStyle: 'short' }).format(new Date());
  const lines = ['🚕 <b>Новая заявка водителя</b>', ''];
  if (app.name) lines.push(`👤 <b>ФИО:</b> ${escapeHtml(app.name)}`);
  lines.push(`📞 <b>Телефон:</b> ${app.phone}`);
  if (app.format) lines.push(`🚗 <b>Авто:</b> ${app.format === 'own' ? 'своё' : 'нужна аренда'}`);
  lines.push(`🌐 <b>Язык:</b> ${app.lang === 'kg' ? 'кыргызский' : 'русский'}`);
  lines.push(`📍 <b>Откуда:</b> ${app.source === 'chat' ? 'чат на сайте (только номер)' : 'форма регистрации'}`);
  lines.push(`🕒 <b>Время:</b> ${time}`);
  if (app.source === 'form') {
    lines.push('');
    if (app.saved && app.photos) lines.push(`📎 <b>Загружено фото:</b> ${app.photos}`, 'Supabase → Storage → documents:', `<code>${app.folder}</code>`);
    else if (app.saved) lines.push('📎 Фото не загрузились, попросите водителя прислать их в WhatsApp');
    else lines.push('⚠️ В Supabase заявка не сохранена, фото попросите прислать в WhatsApp');
  }
  return lines.join('\n');
}

export async function POST(request) {
  if (!(request.headers.get('content-type') || '').startsWith('application/json')) return json(415, { ok: false });
  const text = await request.text();
  if (text.length > 4000) return json(413, { ok: false });
  let data;
  try { data = JSON.parse(text); } catch { return json(400, { ok: false }); }
  const app = readApplication(data);
  if (!app) return json(400, { ok: false });

  const { token, chatId } = settings();
  if (!token || !chatId) {
    console.error('Не заданы TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID');
    return json(503, { ok: false });
  }
  if (tooMany((request.headers.get('x-forwarded-for') || '').split(',')[0].trim())) return json(429, { ok: false });

  const result = await callTelegram(token, 'sendMessage', {
    chat_id: chatId,
    text: message(app),
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [[{ text: 'Написать водителю в WhatsApp', url: 'https://wa.me/' + app.phone.slice(1) }]] }
  });
  if (!result.ok) {
    console.error('Telegram не принял заявку:', result.error_code, result.description);
    return json(502, { ok: false });
  }
  if (app.saved && app.photos && app.folder) await sendPhotos(token, chatId, app, result.result.message_id);
  return json(200, { ok: true });
}

// Страница проверки: ничего не отправляет и не показывает ни токен, ни Chat ID
export async function GET() {
  const { token, chatId } = settings();
  if (!token) return page('Не подключено: в Vercel нет переменной TELEGRAM_BOT_TOKEN. Если вы её только что добавили, сделайте Redeploy.');
  if (!chatId) return page('Не подключено: в Vercel нет переменной TELEGRAM_CHAT_ID. Если вы её только что добавили, сделайте Redeploy.');
  const me = await callTelegram(token, 'getMe', {});
  if (me.error_code === 0) return page('Telegram сейчас не отвечает. Обновите страницу через минуту.');
  if (!me.ok) return page('Не подключено: Telegram не принял токен. Скопируйте его из @BotFather заново.');
  const chat = await callTelegram(token, 'getChat', { chat_id: chatId });
  if (!chat.ok) return page('Токен верный, но бот не видит чат. Откройте своего бота, нажмите «Запустить» и проверьте TELEGRAM_CHAT_ID.');
  return page('Всё подключено: заявки с сайта приходят в Telegram.\n' + await photosStatus() + '\nВерсия api/telegram.js: ' + VERSION);
}

async function photosStatus() {
  const problem = storageProblem();
  if (problem) return `Фото документов: не подключены, ${problem}.`;
  try {
    await callStorage('/bucket/' + BUCKET);
    return 'Фото документов: подключены.';
  } catch (error) {
    return `Фото документов: не подключены, ${error.message}. Скопируйте секретный ключ заново в SUPABASE_SECRET_KEY и сделайте Redeploy.`;
  }
}
