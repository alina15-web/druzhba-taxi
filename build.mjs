// Сборка сайта для Vercel: index.html -> dist/index.html
//   1) стили Tailwind собираются заранее, без cdn.tailwindcss.com
//   2) иконки Lucide встраиваются в страницу, без unpkg.com
//   3) ключи Supabase берутся из переменных окружения
//   4) в теги превью подставляется полный адрес сайта
import fs from 'node:fs';
import vm from 'node:vm';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';

const env = (name) => (process.env[name] || '').trim();
const fail = (message) => { console.error('ОШИБКА СБОРКИ: ' + message); process.exit(1); };
const warn = (message) => console.warn('ВНИМАНИЕ: ' + message);

let html = fs.readFileSync('index.html', 'utf8').replaceAll('\r\n', '\n');

// Замена с проверкой: если index.html изменился и место не найдено, сборка остановится
function replaceOnce(pattern, value) {
  const found = html.match(new RegExp(pattern, 'g')) || [];
  if (found.length !== 1) fail(`в index.html ожидалось одно место ${pattern}, найдено: ${found.length}`);
  html = html.replace(pattern, () => value);
}

// ==================== SUPABASE ====================
const url = env('SUPABASE_URL').replace(/\/+$/, '');
const key = env('SUPABASE_KEY');
if (Boolean(url) !== Boolean(key)) fail('нужны обе переменные: SUPABASE_URL и SUPABASE_KEY');
if (url) {
  if (!/^https:\/\/[^/\s]+$/.test(url)) fail('SUPABASE_URL должен быть вида https://xxxx.supabase.co, без пути после домена');
  let role = '';
  try { role = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString()).role; } catch { /* новый формат ключа */ }
  if (key.startsWith('sb_secret_') || role === 'service_role') {
    fail('в SUPABASE_KEY секретный ключ. Впишите публичный (publishable или anon), а секретный перевыпустите');
  }
  if (!key.startsWith('sb_publishable_') && role !== 'anon') fail('SUPABASE_KEY не похож на публичный ключ (sb_publishable_... или anon)');
  replaceOnce(/const SUPABASE_URL = '[^']*';/, `const SUPABASE_URL = ${JSON.stringify(url)};`);
  replaceOnce(/const SUPABASE_KEY = '[^']*';/, `const SUPABASE_KEY = ${JSON.stringify(key)};`);
} else if (/const SUPABASE_URL = '';/.test(html)) {
  warn('SUPABASE_URL и SUPABASE_KEY не заданы, заявки будут уходить в WhatsApp');
}

// ==================== АДРЕС САЙТА И ПРЕВЬЮ ====================
// SITE_URL можно задать вручную, иначе Vercel сам сообщает основной адрес проекта
let site = env('SITE_URL') || env('VERCEL_PROJECT_PRODUCTION_URL');
if (site) {
  if (!/^https?:\/\//.test(site)) site = 'https://' + site;
  try { site = new URL(site).origin; } catch { fail('SITE_URL записан неверно, нужен вид https://druzhba.kg'); }
  replaceOnce(/<meta property="og:image" content="[^"]*">/,
    `<meta property="og:url" content="${site}/">\n  <meta property="og:image" content="${site}/preview.png">`);
  replaceOnce(/<meta name="theme-color"/, `<link rel="canonical" href="${site}/">\n  <meta name="theme-color"`);
} else {
  warn('адрес сайта неизвестен, превью ссылки может не показать картинку. Задайте SITE_URL');
}

// ==================== ИКОНКИ ====================
html = html.replace(/<i data-lucide="([\w-]+)" class="([^"]*)"><\/i>/g, (_, name, classes) => {
  const file = `node_modules/lucide-static/icons/${name}.svg`;
  if (!fs.existsSync(file)) fail('нет иконки ' + name);
  const inner = fs.readFileSync(file, 'utf8').replace(/^[\s\S]*?<svg[^>]*>|<\/svg>\s*$/g, '').replace(/\s*\n\s*/g, '');
  return `<svg class="${classes}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
});
if (html.includes('<i data-lucide')) fail('не все иконки встроены');
replaceOnce(/ *<!-- Lucide Icons -->\n *<script src="https:\/\/unpkg\.com\/lucide[^\n]*\n/, '');

// ==================== СТИЛИ ====================
const configBlock = /<script>\s*(tailwind\.config = \{[\s\S]*?\};)\s*<\/script>/;
const match = html.match(configBlock);
if (!match) fail('не найдены настройки Tailwind');
const sandbox = { tailwind: {} };
vm.runInNewContext(match[1], sandbox);
const config = JSON.parse(JSON.stringify(sandbox.tailwind.config));
replaceOnce(/ *<!-- Tailwind CSS -->\n *<script src="https:\/\/cdn\.tailwindcss\.com"><\/script>\n/, '');
replaceOnce(configBlock, '');
const css = await postcss([tailwindcss({ ...config, content: [{ raw: html, extension: 'html' }] })])
  .process('@tailwind base;@tailwind components;@tailwind utilities;', { from: undefined });
replaceOnce(/<\/head>/, `<style>${css.css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s*\n\s*/g, ' ')}</style>\n</head>`);

// ==================== РЕЗУЛЬТАТ ====================
if (!fs.existsSync('preview.png')) fail('нет файла preview.png');
fs.rmSync('dist', { recursive: true, force: true });
fs.mkdirSync('dist');
fs.writeFileSync('dist/index.html', html);
fs.copyFileSync('preview.png', 'dist/preview.png');
console.log(`Готово: dist/index.html, ${Math.round(html.length / 1024)} тыс. символов`);
console.log('Адрес для превью: ' + (site || 'не задан'));
console.log('Заявки: ' + (/const SUPABASE_URL = ['"]https/.test(html) ? 'Supabase' : 'WhatsApp'));
