// Заявки с сайта -> Telegram. Vercel запускает этот файл на своём сервере по адресу /api/telegram.
//
// Токен и Chat ID сюда НЕ вписывать. Они хранятся в Vercel -> Settings -> Environment Variables:
//   TELEGRAM_BOT_TOKEN   токен от @BotFather
//   TELEGRAM_CHAT_ID     куда присылать заявки (у группы число начинается с минуса)
//
// Проверка настройки: откройте в браузере https://адрес-сайта/api/telegram

const settings = () => ({
  token: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  chatId: (process.env.TELEGRAM_CHAT_ID || '').trim()
});

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
});
const page = (text) => new Response(text, {
  headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
});
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function callTelegram(token, method, body) {
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000)
    });
  } catch {
    return { ok: false, error_code: 0, description: 'нет ответа от Telegram' }; // без адреса запроса, чтобы токен не попал в логи
  }
  return response.json().catch(() => ({ ok: false, error_code: response.status, description: 'непонятный ответ Telegram' }));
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
    folder: /^996\d{9}_[0-9a-f-]{36}$/.test(folder) ? folder : '',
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
  return page('Всё подключено: заявки с сайта приходят в Telegram.');
}
