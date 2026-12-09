// Текст сообщений менеджеров с оформлением (09.12.2026).
//
// Менеджеры вставляли в поле карточки шаблоны из Telegram, а поле было простым
// textarea: скрытые адреса ссылок срезались, ученик получал «оплатить здесь» без ссылки.
// Теперь поле в карточке хранит оформление (RichText), а здесь мы превращаем его HTML
// в то, что умеет Telegram: ссылки, жирный, курсив, подчёркнутый, зачёркнутый, код.
// Всё остальное (цвета, шрифты, картинки из вставки) отбрасывается, текст экранируется:
// знак «<» в тексте больше не ломает отправку.

export function escapeHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/"/g, '&quot;');
}

const NAMED = { nbsp: '\u00a0', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", laquo: '«', raquo: '»', mdash: '-', ndash: '-', hellip: '…' };

function decode(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);

      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    }

    return NAMED[code.toLowerCase()] ?? m;
  });
}

const BLOCK = new Set(['div', 'p', 'li', 'ul', 'ol', 'tr', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'section', 'article', 'header', 'footer']);
const SIMPLE = { b: 'b', strong: 'b', i: 'i', em: 'i', u: 'u', ins: 'u', s: 's', strike: 's', del: 's', code: 'code' };

function attr(tag, name) {
  const m = tag.match(new RegExp('\\s' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i'));

  return m ? decode(m[2] ?? m[3] ?? m[4] ?? '') : '';
}

function styleTags(tag) {
  const style = attr(tag, 'style').toLowerCase();
  const out = [];

  if (!style) return out;
  if (/font-weight\s*:\s*(bold|bolder|[6-9]00)/.test(style)) out.push('b');
  if (/font-style\s*:\s*italic/.test(style)) out.push('i');
  if (/text-decoration[^;]*underline/.test(style)) out.push('u');
  if (/text-decoration[^;]*line-through/.test(style)) out.push('s');

  return out;
}

function goodHref(href) {
  const h = String(href || '').trim();

  return /^(https?:\/\/|tg:\/\/|mailto:)/i.test(h) ? h : '';
}

// HTML из поля → { tg: HTML для Telegram, plain: текст без оформления }.
export function sanitizeRich(html) {
  const src = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|script|head|title)[^>]*>[\s\S]*?<\/\1>/gi, '');
  // Кавычки внутри тега учитываем: Telegram Web кладёт в атрибуты JSON с текстом сообщения,
  // и знак «>» в нём не должен обрывать тег.
  const parts = src.split(/(<(?:[^>"']|"[^"]*"|'[^']*')*>)/);
  let out = '';
  // Открытые элементы: { name, tags: [теги Telegram, которые мы для него открыли] }.
  const stack = [];
  let brPending = false;
  let inLink = 0;

  const openTag = t => (t.startsWith('a ') ? '<' + t + '>' : '<' + t + '>');
  const closeTag = t => '</' + (t.startsWith('a ') ? 'a' : t) + '>';
  const newline = () => { if (out && !out.endsWith('\n')) out += '\n'; };

  const isBlockTag = t => {
    const mm = String(t || '').match(/^<\s*\/?\s*([a-z0-9]+)/i);

    return Boolean(mm && (BLOCK.has(mm[1].toLowerCase()) || mm[1].toLowerCase() === 'br'));
  };

  for (let pi = 0; pi < parts.length; pi++) {
    const part = parts[pi];

    if (!part) continue;

    if (part[0] !== '<') {
      // Поле в карточке и Telegram Web хранят переводы строк прямо в тексте (white-space: pre-wrap),
      // поэтому \n внутри текста сохраняем. Кусок из одних пробелов и переводов строк между
      // тегами - это отступы в разметке вставленной страницы, его выбрасываем.
      if (/^[ \t\r\n]*$/.test(part) && /\n/.test(part)) {
        const prev = parts[pi - 1] || parts[pi - 2];
        const next = parts[pi + 1] || parts[pi + 2];

        if (!out || isBlockTag(prev) || isBlockTag(next) || pi >= parts.length - 2) continue;
      }

      let text = decode(part.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' '));

      // После блока перевод строки уже стоит: отступ разметки перед текстом его не удваивает.
      if (out.endsWith('\n') && isBlockTag(parts[pi - 1])) text = text.replace(/^[ \n]+/, '');

      if (!text) continue;
      if (text === ' ' && (!out || out.endsWith('\n'))) continue;
      out += escapeHtml(out.endsWith('\n') ? text.replace(/^ /, '') : text);
      brPending = false;
      continue;
    }

    const m = part.match(/^<\s*(\/?)\s*([a-z0-9]+)/i);

    if (!m) continue;

    const closing = Boolean(m[1]);
    const name = m[2].toLowerCase();

    if (name === 'br') {
      out += '\n';
      brPending = true;
      continue;
    }

    if (!closing) {
      if (BLOCK.has(name)) {
        newline();
        if (name === 'li') out += '• ';
      }
      if (/\/\s*>$/.test(part) || ['img', 'meta', 'input', 'hr', 'link', 'wbr', 'col'].includes(name)) continue;

      const tags = [];

      if (SIMPLE[name]) tags.push(SIMPLE[name]);
      if (name === 'a') {
        const href = goodHref(attr(part, 'href'));

        if (href && !inLink) { tags.push('a href="' + escapeAttr(href) + '"'); inLink++; }
      }
      if (name === 'span' || name === 'font' || name === 'b' || name === 'p' || name === 'div') {
        for (const t of styleTags(part)) if (!tags.includes(t)) tags.push(t);
      }
      // Google Docs оборачивает весь текст в <b style="font-weight:normal">: это не жирный.
      if (name === 'b' && /font-weight\s*:\s*(normal|[1-5]00)/i.test(attr(part, 'style'))) tags.splice(tags.indexOf('b'), 1);

      for (const t of tags) out += openTag(t);
      stack.push({ name, tags });
      continue;
    }

    // Закрывающий тег: закрываем всё выше него и открываем обратно, чтобы вложенность была ровной.
    let idx = -1;

    for (let k = stack.length - 1; k >= 0; k--) if (stack[k].name === name) { idx = k; break; }

    if (BLOCK.has(name)) {
      if (brPending && out.endsWith('\n') && out.length > 1 && out[out.length - 2] !== '\n') out = out.slice(0, -1);
      brPending = false;
    }

    if (idx >= 0) {
      const above = stack.slice(idx + 1);

      for (const e of [...above].reverse()) for (const t of [...e.tags].reverse()) out += closeTag(t);
      for (const t of [...stack[idx].tags].reverse()) {
        out += closeTag(t);
        if (t.startsWith('a ')) inLink--;
      }
      for (const e of above) for (const t of e.tags) out += openTag(t);
      stack.splice(idx, 1);
    }

    if (BLOCK.has(name)) newline();
  }

  for (const e of [...stack].reverse()) for (const t of [...e.tags].reverse()) out += closeTag(t);

  let tg = out;

  // Пустые пары тегов и лишние переводы строк.
  for (let i = 0; i < 3; i++) tg = tg.replace(/<(b|i|u|s|code)>(\s*)<\/\1>/g, '$2').replace(/<a href="[^"]*">(\s*)<\/a>/g, '$1');
  tg = tg.replace(/[ \t\u00a0]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

  return { tg, plain: plainOf(tg) };
}

// Текст для переписки в админке и для уведомлений: без тегов.
export function plainOf(tg) {
  return String(tg || '').replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

// Поле из формы: если в браузере сработало поле с оформлением, берём его HTML,
// иначе обычный текст (старый телефон, не загрузился скрипт).
export function richFromForm(form, name = 'text') {
  const html = String(form.get(name + '_html') || '');

  if (html.trim()) return sanitizeRich(html);

  const plain = String(form.get(name) || '').trim();

  return { tg: escapeHtml(plain), plain };
}
