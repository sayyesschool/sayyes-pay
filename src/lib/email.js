import { ZOOM_JOIN_URL, ZOOM_MEETING_ID, ZOOM_PASSCODE } from '@/lib/zoom';
// Письмо с подтверждением записи.
//
// Раньше подтверждение существовало только двумя способами: экран после записи и
// сообщение в Telegram — а Telegram доходил лишь до тех, кто нажал «Начать» в боте.
// Почта закрывает этот разрыв: письмо уходит сразу и не зависит ни от чего.
//
// Провайдер выбирается по тому, какой ключ задан. Сделано так, потому что домен
// сейчас на DNS Wix, где нельзя завести MX на субдомене, а Resend его требует.
// Postmark, ZeptoMail и SendGrid обходятся TXT и CNAME и работают уже сегодня;
// после переезда зоны на Cloudflare достаточно задать RESEND_API_KEY — код тот же.
//
// Приоритет: POSTMARK_TOKEN → ZEPTOMAIL_TOKEN → SENDGRID_API_KEY → RESEND_API_KEY.
// Не задан ни один — модуль молча ничего не делает и никогда не роняет запись.

import { localSlot, tzNoteFor, yourTime, yourTimeInline } from '@/lib/time';
import { reviveEmailBody, reviveSubject } from '@/lib/revive';
import { kvSet, kvGet, kvDel } from '@/lib/redis';

const BOT_LINK_BASE = 'https://t.me/SY_school_bot';

const MAIL_FROM = () => process.env.MAIL_FROM || 'SAY YES <hello@sayyestoenglish.com>';
const MAIL_REPLY_TO = () => process.env.MAIL_REPLY_TO || '';

const KEY_FOR = {
  postmark: () => process.env.POSTMARK_TOKEN,
  zeptomail: () => process.env.ZEPTOMAIL_TOKEN,
  sendgrid: () => process.env.SENDGRID_API_KEY,
  resend: () => process.env.RESEND_API_KEY
};

// Порядок по умолчанию. Но когда провайдер ломается (18.09.2026 у ZeptoMail
// кончились кредиты, а пополнение упёрлось в трёхдневную проверку аккаунта),
// переключиться нужно за минуту — а старый ключ из Vercel никто удалять не захочет:
// он ещё пригодится. Поэтому есть прямое указание MAIL_PROVIDER, оно сильнее порядка.
const ORDER = ['postmark', 'zeptomail', 'sendgrid', 'resend'];

function provider() {
  const forced = String(process.env.MAIL_PROVIDER || '').trim().toLowerCase();

  // Указали провайдера, но забыли положить его ключ — молча свалиться на другого
  // хуже: письма пойдут не от того отправителя и без нужной подписи домена.
  if (forced) return KEY_FOR[forced] && KEY_FOR[forced]() ? forced : null;

  for (const name of ORDER) {
    if (KEY_FOR[name]()) return name;
  }

  return null;
}

export function emailEnabled() {
  return !!provider();
}

// Нужно для диагностики: молчаливый отказ отправки иначе никак не виден снаружи.
export function mailProvider() {
  return provider();
}

// «SAY YES <hello@sayyestoenglish.com>» → { name, email }
function parseFrom(value) {
  const m = String(value).match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  if (m) return { name: m[1].replace(/^"|"$/g, ''), email: m[2] };
  return { name: '', email: String(value).trim() };
}

// --- .ics ---
// Ключ слота — «2026-08-28_19:00» в базовом поясе расписания (UTC+3) → в UTC минус 3 часа.
// В ICS запятая, точка с запятой и перевод строки — служебные символы, их экранируем.
function icsEscape(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

export function buildIcs(slotKey, bookingId) {
  if (!slotKey || slotKey === 'no_time') return null;
  const [datePart, timePart] = String(slotKey).split('_');
  if (!datePart || !timePart) return null;
  const [y, mo, d] = datePart.split('-').map(Number);
  const [hh, mm] = timePart.split(':').map(Number);
  if ([y, mo, d, hh, mm].some(n => Number.isNaN(n))) return null;

  const startUtc = new Date(Date.UTC(y, mo - 1, d, hh - 3, mm));
  const endUtc = new Date(startUtc.getTime() + 30 * 60 * 1000);
  const stamp = dt => dt.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SAY YES English School//learn_easy//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    'UID:' + (bookingId || 'sayyes') + '@sayyestoenglish.com',
    'DTSTAMP:' + stamp(new Date()),
    'DTSTART:' + stamp(startUtc),
    'DTEND:' + stamp(endUtc),
    'SUMMARY:Пробный урок английского — SAY YES',
    'DESCRIPTION:' + icsEscape(
      'Пробный урок 30 минут в Zoom.\n' +
      'Подключиться: ' + ZOOM_JOIN_URL + '\n' +
      'Идентификатор конференции: ' + ZOOM_MEETING_ID + '\n' +
      'Код доступа: ' + ZOOM_PASSCODE
    ),
    'LOCATION:' + icsEscape(ZOOM_JOIN_URL),
    'URL:' + ZOOM_JOIN_URL,
    'BEGIN:VALARM',
    'TRIGGER:-PT1H',
    'ACTION:DISPLAY',
    'DESCRIPTION:Пробный урок английского через час',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
}

// Ответы из воронки лежат в booking.quizAnswers с теми же ключами, что на экранах.
// Общая фраза «аптека, врач, школа ребёнка или работа» звучала странно именно потому,
// что перечисляла всё сразу. Берём цель человека и говорим про неё одну.
const GOAL_LINES = [
  [/карьер|работ/i, 'разберём рабочую ситуацию: созвон, письмо или короткая презентация'],
  [/переезд|за границей/i, 'разберём бытовую ситуацию: приём у врача, аренда, школа ребёнка'],
  [/свободное общение/i, 'поговорим на бытовые темы — те, что встречаются каждый день'],
  [/уч[её]б/i, 'разберём учебную ситуацию: лекция, статья или экзамен'],
  [/закрыть этот вопрос/i, 'начнём с того, что даётся тяжелее всего']
];

function lessonLine(booking) {
  const goal = (booking.quizAnswers && booking.quizAnswers['Цель']) || '';
  for (const [re, line] of GOAL_LINES) {
    if (re.test(goal)) return line;
  }
  return 'разберём ситуацию, которая ближе всего к вашей задаче';
}

// «Преподаватель заранее знает ваш уровень» — только если уровень действительно есть
function levelLine(booking) {
  const level = (booking.quizAnswers && booking.quizAnswers['Уровень']) || '';
  if (!level) return '';
  return `Ваши ответы мы передадим преподавателю — на уроке он определит ваш текущий уровень и цели.`;
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function layout(inner) {
  return `<!DOCTYPE html><html lang="ru"><body style="margin:0;padding:0;background:#f7f7f7">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f7f7;padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fff;border-radius:16px;padding:28px 24px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1a1a1a">
<tr><td style="font-size:18px;font-weight:800;color:#5B2D8E;letter-spacing:.02em;padding-bottom:18px">SAY YES! <span style="font-weight:500;color:#666;font-size:13px">English School</span></td></tr>
${inner}
<tr><td style="padding-top:22px;border-top:1px solid #eee;font-size:12px;color:#888;line-height:1.6">
Если письмо пришло по ошибке — просто не отвечайте на него.<br>
SAY YES English School · <a href="https://www.sayyestoenglish.com/" style="color:#5B2D8E">sayyestoenglish.com</a>
</td></tr>
</table></td></tr></table></body></html>`;
}

function confirmationHtml(booking, mode) {
  const hasSlot = booking.slot && booking.slot !== 'no_time';
  const name = booking.name ? String(booking.name).split(' ')[0] : '';
  const greeting = name ? `, ${esc(name)}` : '';
  // Время всегда в поясе клиента. Пояс неизвестен — считаем по CET и помечаем это.
  const local = localSlot(booking);
  const clientTime = (local && local.time) || booking.slotLocal || '';
  const clientDate = (local && local.date) || booking.slotDate || '—';
  const timeLabel = (local && local.assumed) ? 'Время (CET)' : 'Время';
  const tzNote = tzNoteFor(booking);
  const botLink = `${BOT_LINK_BASE}?start=${encodeURIComponent(booking.id || '')}`;

  const when = hasSlot
    ? `<tr><td style="padding-bottom:18px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F3EDFA;border-radius:14px;padding:16px">
<tr><td style="font-size:13px;color:#3D1B5E;line-height:1.9">
<b>Дата:</b> ${esc(clientDate)}<br>
<b>${timeLabel}:</b> ${esc(clientTime || '—')}${local && !local.assumed && clientTime ? ' (' + esc(yourTimeInline(booking)) + ')' : ''}<br>
<b>Формат:</b> пробный урок · 30 минут · Zoom${tzNote ? `<br>
<span style="color:#6b4b8a">Время указано ${esc(tzNote)}</span>` : ''}
</td></tr></table></td></tr>`
    : `<tr><td style="padding-bottom:18px;font-size:14px;line-height:1.6;color:#444">
Мы подберём удобное время и напишем вам в течение рабочего дня.</td></tr>`;

  const title = mode === 'reschedule'
    ? `Запись перенесена${greeting}!`
    : (hasSlot ? `Вы записаны${greeting}!` : `Заявка принята${greeting}!`);

  return layout(`
<tr><td style="font-size:22px;font-weight:800;line-height:1.3;padding-bottom:14px">${title}</td></tr>
${when}
<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:18px">
<b>Что дальше</b><br>
✔ Ссылка на урок: <a href="${ZOOM_JOIN_URL}" style="color:#5B2D8E;font-weight:700">подключиться в Zoom</a><br>
<span style="color:#6b4b8a">Идентификатор ${ZOOM_MEETING_ID}, код доступа ${ZOOM_PASSCODE} — если заходите из приложения</span><br>
✔ Перенести или отменить можно в любой момент
</td></tr>
${levelLine(booking) ? `<tr><td style="padding-bottom:18px;font-size:13px;color:#666;line-height:1.6">${levelLine(booking)}</td></tr>` : ''}
${hasSlot ? `<tr><td style="padding-bottom:18px;font-size:13px;color:#666;line-height:1.6">
Файл во вложении добавляет урок в календарь с напоминанием за час.</td></tr>` : ''}
<tr><td style="padding-bottom:6px">
<a href="${botLink}" style="display:inline-block;padding:13px 22px;background:#5B2D8E;color:#fff;border-radius:100px;font-size:14px;font-weight:700;text-decoration:none">Открыть чат с нами в Telegram</a>
</td></tr>
<tr><td style="font-size:12px;color:#888;line-height:1.6;padding-bottom:4px">
Необязательно — запись уже подтверждена. В боте удобно перенести урок и напомнить себе ссылку.
</td></tr>`);
}

// Вложения письма (25.11.2026): календарь .ics и файлы, которые менеджер прикрепил в карточке.
// Каждый адаптер берёт общий список и раскладывает его в свой формат.
function mailFiles(msg) {
  const list = [];

  if (msg.ics) {
    list.push({ name: 'say-yes-probny-urok.ics', type: 'text/calendar', base64: Buffer.from(msg.ics, 'utf-8').toString('base64') });
  }

  for (const f of msg.files || []) {
    if (f && f.base64) list.push({ name: f.name || 'file', type: f.type || 'application/octet-stream', base64: f.base64 });
  }

  return list;
}

// --- адаптеры провайдеров ---
// Каждый получает одинаковый msg: { from:{name,email}, to, replyTo, subject, html, ics }

async function sendPostmark(msg) {
  const body = {
    From: msg.from.name ? `${msg.from.name} <${msg.from.email}>` : msg.from.email,
    To: msg.to,
    Subject: msg.subject,
    HtmlBody: msg.html,
    MessageStream: process.env.POSTMARK_STREAM || 'outbound'
  };
  if (msg.replyTo) body.ReplyTo = msg.replyTo;
  if (msg.headers) body.Headers = Object.entries(msg.headers).map(([Name, Value]) => ({ Name, Value }));
  if (mailFiles(msg).length) {
    body.Attachments = mailFiles(msg).map(f => ({
      Name: f.name,
      Content: f.base64,
      ContentType: f.type === 'text/calendar' ? 'text/calendar; charset=utf-8; method=PUBLISH' : f.type
    }));
  }
  return fetch('https://api.postmarkapp.com/email', {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'X-Postmark-Server-Token': process.env.POSTMARK_TOKEN
    },
    body: JSON.stringify(body)
  });
}

async function sendZeptoMail(msg) {
  const body = {
    from: { address: msg.from.email, name: msg.from.name || undefined },
    to: [{ email_address: { address: msg.to } }],
    subject: msg.subject,
    htmlbody: msg.html
  };
  if (msg.replyTo) body.reply_to = [{ address: msg.replyTo }];
  if (msg.headers) body.mime_headers = msg.headers;
  if (mailFiles(msg).length) {
    body.attachments = mailFiles(msg).map(f => ({ name: f.name, content: f.base64, mime_type: f.type }));
  }
  // Домен и почта школы в европейском датацентре Zoho, поэтому по умолчанию .eu
  const url = process.env.ZEPTOMAIL_URL || 'https://api.zeptomail.eu/v1.1/email';
  return fetch(url, {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'Authorization': `Zoho-enczapikey ${process.env.ZEPTOMAIL_TOKEN}`
    },
    body: JSON.stringify(body)
  });
}

async function sendSendGrid(msg) {
  const body = {
    personalizations: [{ to: [{ email: msg.to }] }],
    from: { email: msg.from.email, name: msg.from.name || undefined },
    subject: msg.subject,
    content: [{ type: 'text/html', value: msg.html }]
  };
  if (msg.replyTo) body.reply_to = { email: msg.replyTo };
  if (msg.headers) body.headers = msg.headers;
  if (mailFiles(msg).length) {
    body.attachments = mailFiles(msg).map(f => ({ content: f.base64, filename: f.name, type: f.type, disposition: 'attachment' }));
  }
  return fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${process.env.SENDGRID_API_KEY}`
    },
    body: JSON.stringify(body)
  });
}

async function sendResend(msg) {
  const body = {
    from: msg.from.name ? `${msg.from.name} <${msg.from.email}>` : msg.from.email,
    to: [msg.to],
    subject: msg.subject,
    html: msg.html
  };
  if (msg.replyTo) body.reply_to = msg.replyTo;
  if (msg.headers) body.headers = msg.headers;
  if (mailFiles(msg).length) {
    body.attachments = mailFiles(msg).map(f => ({ filename: f.name, content: f.base64 }));
  }
  return fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
}

const ADAPTERS = {
  postmark: sendPostmark,
  zeptomail: sendZeptoMail,
  sendgrid: sendSendGrid,
  resend: sendResend
};

// Отправка. Никогда не бросает наружу: запись важнее письма.
// Последняя ошибка почты хранится неделю: без неё молчаливый отказ провайдера
// обнаруживается только жалобой клиента «письмо не пришло».
async function storeMailError(info) {
  try {
    await kvSet('last_mail_error', JSON.stringify({ ...info, at: new Date().toISOString() }), 604800);
  } catch (e) {
    console.error('Cannot store mail error:', e);
  }

  await alertManagers(info);
}

// Письмо ушло — значит поломка кончилась. Без этого ошибка лежит в базе неделю,
// и админка честно, но бесполезно пугает плашкой ещё сутки после починки.
async function clearMailError() {
  try {
    await kvDel('last_mail_error');
  } catch (e) {
    console.error('Cannot clear mail error:', e);
  }
}

// 18.09.2026 у ZeptoMail кончились кредиты, и почта не уходила полдня: ошибка
// честно писалась в лог и в last_mail_error, но туда никто не смотрит.
// Молчаливый отказ обнаруживается жалобой клиента — а до неё успевает пройти день
// записей без подтверждений. Поэтому о первом же отказе узнают менеджеры в чате.
//
// Не чаще раза в час: при массовой рассылке провалится каждое письмо, и без
// заглушки бот завалит чат сотней одинаковых сообщений.
const ALERT_KEY = 'mail_alert_sent';
const ALERT_EVERY_MS = 60 * 60 * 1000;

function alertText(info) {
  const reason = String(info.text || info.error || '');
  // У провайдеров причина лежит в JSON: вытаскиваем человеческую часть,
  // чтобы в чат не падала простыня с request_id.
  const match = reason.match(/"message"\s*:\s*"([^"]+)"/);
  const short = (match ? match[1] : reason).slice(0, 160);

  return '✉️ <b>Почта не отправляется</b>\n\n' +
    'Провайдер: ' + (info.provider || '—') +
    (info.status ? ' · ответ ' + info.status : '') + '\n' +
    (short ? short + '\n\n' : '\n') +
    'Не уходят подтверждения записи, просьбы подтвердить, напоминания и спецпредложения. ' +
    'Проверить: /testmail';
}

async function alertManagers(info) {
  try {
    const last = Number(await kvGet(ALERT_KEY)) || 0;

    if (Date.now() - last < ALERT_EVERY_MS) return;

    // Метку ставим ДО отправки: если уведомление упадёт, второй попытки
    // в этот час не будет, но и потока сообщений тоже.
    await kvSet(ALERT_KEY, String(Date.now()), 86400);

    const { notifyManagers } = await import('@/lib/managers');

    await notifyManagers(alertText(info));
  } catch (e) {
    console.error('Cannot alert about mail error:', e);
  }
}

export async function sendBookingConfirmation(booking, mode = 'new') {
  const which = provider();
  if (!which) return { skipped: 'no mail provider configured' };
  if (!booking || !booking.email) return { skipped: 'no email' };

  const hasSlot = booking.slot && booking.slot !== 'no_time';
  const localForSubject = localSlot(booking);
  const when = localForSubject
    ? `${localForSubject.date} ${localForSubject.time}`
    : `${booking.slotDate || ''} ${booking.slotLocal || ''}`.trim();
  const subject = mode === 'reschedule'
    ? `Запись перенесена — ${when}`.trim()
    : (hasSlot
      ? `Вы записаны на пробный урок — ${when}`.trim()
      : 'Заявка принята — подберём время для пробного урока');

  const msg = {
    from: parseFrom(MAIL_FROM()),
    to: booking.email,
    replyTo: MAIL_REPLY_TO(),
    subject,
    html: confirmationHtml(booking, mode),
    ics: hasSlot ? buildIcs(booking.slot, booking.id) : null
  };

  try {
    const resp = await ADAPTERS[which](msg);
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      console.error(`Mail (${which}) error:`, resp.status, text.slice(0, 400));
      // Ошибка отправки раньше видна была только в логах Vercel, то есть практически
      // никому. Кладём последнюю в базу — её видно через /api/health/email.
      await storeMailError({ provider: which, status: resp.status, text: text.slice(0, 300) });
      return { ok: false, provider: which, status: resp.status };
    }

    await clearMailError();

    return { ok: true, provider: which };
  } catch (e) {
    console.error(`Mail (${which}) request failed:`, e);
    await storeMailError({ provider: which, error: String(e).slice(0, 300) });
    return { ok: false, provider: which, error: String(e) };
  }
}

// Касание перед уроком: напоминание и анонс бонуса. Отдельным письмом, а не строкой
// в подтверждении — там его не замечали. Задача одна: довести человека до урока.
// Единственное выделение в письме — абзац с бонусом, так просил клиент.
function handoutSubject(booking) {
  const local = localSlot(booking);
  return local ? `Ждём вас на пробном уроке ${local.date}` : 'Что вас ждёт на пробном уроке';
}

function handoutHtml(booking) {
  const local = localSlot(booking);
  const when = local ? `${local.date}, ${local.time}${local.assumed ? ' (CET)' : ' ' + yourTime(booking)}` : `${booking.slotDate || ''} ${booking.slotLocal || ''}`.trim();
  const botLink = `${BOT_LINK_BASE}?start=${encodeURIComponent(booking.id || '')}`;
  return layout(`
<tr><td style="font-size:22px;font-weight:800;line-height:1.3;padding-bottom:14px">Ждём вас на уроке ${esc(when)}</td></tr>
<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:10px">
Во время пробного занятия преподаватель:
</td></tr>
<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:18px">
• определит ваш уровень и обозначит сильные стороны и области для развития<br>
• познакомит вас с полезными разговорными конструкциями, которые вы сможете сразу использовать в речи<br>
• составит план обучения под вашу цель: что подтянуть в первую очередь и в каком темпе двигаться
</td></tr>
<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:18px">
Ссылка на урок: <a href="${ZOOM_JOIN_URL}" style="color:#5B2D8E;font-weight:700">подключиться в Zoom</a><br>
<span style="color:#6b4b8a">Идентификатор ${ZOOM_MEETING_ID}, код доступа ${ZOOM_PASSCODE}</span>
</td></tr>
<tr><td style="font-size:14px;line-height:1.7;color:#1a1a1a;font-weight:700;background:#f5f0fb;border-radius:12px;padding:14px 16px">
💡 Бонус: после урока — подборка ресурсов под ваши цели: что смотреть, слушать и читать именно на вашем уровне. Преподаватель соберёт её лично для вас.
</td></tr>
<tr><td style="height:18px"></td></tr>
<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:18px">
Если ваши планы изменятся, пожалуйста, заранее сообщите менеджеру или <a href="${botLink}" style="color:#5B2D8E">перенесите урок самостоятельно</a>.
</td></tr>
<tr><td style="font-size:14px;line-height:1.7;color:#444">
See you soon! Школа английского языка Say Yes! 💜
</td></tr>`);
}

export async function sendHandoutEmail(booking) {
  const which = provider();
  if (!which) return { skipped: 'no mail provider configured' };
  if (!booking || !booking.email) return { skipped: 'no email' };

  const msg = {
    from: parseFrom(MAIL_FROM()),
    to: booking.email,
    replyTo: MAIL_REPLY_TO(),
    subject: handoutSubject(booking),
    html: handoutHtml(booking),
    ics: null
  };

  try {
    const resp = await ADAPTERS[which](msg);
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      console.error(`Mail handout (${which}) error:`, resp.status, text.slice(0, 400));
      return { ok: false, provider: which, status: resp.status };
    }
    return { ok: true, provider: which };
  } catch (e) {
    console.error(`Mail handout (${which}) request failed:`, e);
    return { ok: false, provider: which, error: String(e) };
  }
}

// Письмо о переносе — то же подтверждение, другой заголовок и тема.
export async function sendRescheduleConfirmation(booking) {
  return sendBookingConfirmation(booking, 'reschedule');
}


// --- Письма тем, у кого нет Telegram ---
//
// Без чата с ботом человек выпадал из всего: ни подтверждения, ни напоминаний,
// ни спецпредложения после урока. Почта есть почти у каждой заявки, поэтому
// весь тот же путь дублируется письмами. Подтверждение — ссылкой: она ставит
// ту же отметку, что кнопка в боте, и уходит в рекламу тем же событием.

const SITE = () => process.env.PUBLIC_BASE_URL || 'https://www.sayyestoenglish.com';

export function confirmLink(booking) {
  return SITE() + '/api/confirm?b=' + encodeURIComponent((booking && booking.id) || '');
}

// Тот же путь отправки, что у подтверждения записи, но для любого письма.
async function deliver(msg, tag) {
  const which = provider();

  if (!which) return { skipped: 'no mail provider configured' };

  try {
    const resp = await ADAPTERS[which](msg);

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');

      console.error('Mail ' + tag + ' (' + which + ') error:', resp.status, text.slice(0, 400));
      await storeMailError({ provider: which, tag, status: resp.status, text: text.slice(0, 300) });

      return { ok: false, provider: which, status: resp.status };
    }

    await clearMailError();

    return { ok: true, provider: which };
  } catch (e) {
    console.error('Mail ' + tag + ' (' + which + ') failed:', e);
    await storeMailError({ provider: which, tag, error: String(e).slice(0, 300) });

    return { ok: false, provider: which, error: String(e) };
  }
}

function whenText(booking) {
  const local = localSlot(booking);

  // 05.11.2026: прямо пишем, чьё это время, иначе ученики путают пояса.
  if (local) return local.date + ', ' + local.time + (local.assumed ? ' (CET)' : ' ' + yourTime(booking));

  return (String(booking.slotDate || '') + ' ' + String(booking.slotLocal || '')).trim() || 'по расписанию';
}

function button(href, label) {
  return '<tr><td style="padding-bottom:6px">'
    + '<a href="' + href + '" style="display:inline-block;padding:13px 22px;background:#5B2D8E;'
    + 'color:#fff;border-radius:100px;font-size:14px;font-weight:700;text-decoration:none">'
    + label + '</a></td></tr>';
}

function baseMsg(booking, subject, html) {
  return {
    from: parseFrom(MAIL_FROM()),
    to: booking.email,
    replyTo: MAIL_REPLY_TO(),
    subject,
    html,
    ics: null
  };
}

// Просьба подтвердить за сутки — почтовый двойник кнопки «Буду на уроке».
export async function sendConfirmRequestEmail(booking) {
  if (!booking || !booking.email) return { skipped: 'no email' };

  const when = whenText(booking);
  const html = layout(
    '<tr><td style="font-size:22px;font-weight:800;line-height:1.3;padding-bottom:14px">'
    + 'Подтвердите пробный урок</td></tr>'
    + '<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:18px">'
    + 'Ваш урок ' + esc(when) + '. Нажмите кнопку — так мы поймём, что время в силе, '
    + 'и преподаватель будет ждать именно вас.</td></tr>'
    + button(confirmLink(booking), 'Буду на уроке')
    + '<tr><td style="font-size:12px;color:#888;line-height:1.6;padding-top:10px">'
    + 'Планы изменились? Ответьте на это письмо, и мы перенесём урок.</td></tr>'
  );

  return deliver(baseMsg(booking, 'Подтвердите пробный урок — ' + when, html), 'confirm-request');
}

// Запрос подтверждения по кнопке «📨 Подтвердить всем» (11.12.2026, макет согласован Димой).
// Тот же текст, что в боте (confirmAsk.js), и три кнопки: подтвердить, перенести, отменить.
// Отмена ведёт на страницу с вопросом «Отменить?»: почтовые сканеры открывают ссылки сами.
export async function sendConfirmAskEmail(booking, lines, when) {
  if (!booking || !booking.email) return { skipped: 'no email' };

  const id = encodeURIComponent(booking.id);
  const small = (href, label) => '<a href="' + href + '" style="color:#5B2D8E;font-size:14px;font-weight:700;margin-right:18px">' + label + '</a>';
  const html = layout(
    lines.map(p => '<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:14px">' + esc(p) + '</td></tr>').join('')
    + button(confirmLink(booking), 'Подтвердить')
    + '<tr><td style="padding-top:12px">'
    + small(SITE() + '/learn_easy?reschedule=' + id, 'Перенести')
    + small(SITE() + '/api/confirm?b=' + id + '&a=cancel', 'Отменить')
    + '</td></tr>'
  );

  return deliver(baseMsg(booking, 'Подтвердите пробный урок: ' + String(when || '').replace(/^В /, 'в '), html), 'confirm-ask');
}

// Утро дня урока (11.11.2026, макет согласован Димой). Только почта: заменяет
// второе письмо «подтвердите», чтобы двух писем подряд не было.
export async function sendMorningReminderEmail(booking) {
  if (!booking || !booking.email) return { skipped: 'no email' };

  const local = localSlot(booking);
  const time = local ? local.time + (local.assumed ? ' (CET)' : ' ' + yourTime(booking)) : String(booking.slotLocal || '');
  const html = booking.confirmed
    ? layout(
      '<tr><td style="font-size:22px;font-weight:800;line-height:1.3;padding-bottom:14px">'
      + 'Доброе утро!</td></tr>'
      + '<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:18px">'
      + 'Ждём вас сегодня на пробном уроке в ' + esc(time) + '.<br><br>'
      + 'Ссылку на Zoom пришлём за час до начала.</td></tr>'
      + '<tr><td style="font-size:12px;color:#888;line-height:1.6;padding-top:10px">'
      + 'Планы изменились? Ответьте на это письмо, и мы перенесём урок.</td></tr>'
    )
    : layout(
      '<tr><td style="font-size:22px;font-weight:800;line-height:1.3;padding-bottom:14px">'
      + 'Доброе утро!</td></tr>'
      + '<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:18px">'
      + 'Сегодня ваш пробный урок английского в ' + esc(time) + '.<br><br>'
      + 'Всё в силе? Нажмите «Буду на уроке», и время останется за вами.</td></tr>'
      + button(confirmLink(booking), 'Буду на уроке')
      + '<tr><td style="font-size:12px;color:#888;line-height:1.6;padding-top:10px">'
      + 'Планы изменились? Ответьте на это письмо, и мы перенесём урок.</td></tr>'
    );
  const subject = 'Сегодня в ' + (local ? local.time : String(booking.slotLocal || '')) + ' ваш пробный урок';

  return deliver(baseMsg(booking, subject, html), 'morning-reminder');
}

// Слот сняли за неподтверждённость. Письмо не про наказание, а про возврат:
// единственное, что человеку нужно, — ссылка на выбор нового времени.
export async function sendSlotReleasedEmail(booking, link) {
  if (!booking || !booking.email) return { skipped: 'no email' };

  const when = whenText(booking);
  const html = layout(
    '<tr><td style="font-size:22px;font-weight:800;line-height:1.3;padding-bottom:14px">'
    + 'Мы освободили ваше время</td></tr>'
    + '<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:18px">'
    + 'Урок ' + esc(when) + ' ждал подтверждения, но его не было, а желающих на пробный урок '
    + 'больше, чем мест. Если планы в силе, выберите новое время — это займёт минуту.</td></tr>'
    + button(link, 'Выбрать новое время')
    + '<tr><td style="font-size:12px;color:#888;line-height:1.6;padding-top:10px">'
    + 'Если удобнее, просто ответьте на это письмо — подберём время вместе.</td></tr>'
  );

  return deliver(baseMsg(booking, 'Ваше время освободилось — выберите новое', html), 'slot-released');
}

// Напоминание за сутки и за час.
export async function sendLessonReminderEmail(booking, hours, withHandout) {
  if (!booking || !booking.email) return { skipped: 'no email' };

  const when = whenText(booking);
  const soon = hours <= 1;
  // Не пишем «завтра»: напоминание уходит и тем, кто записался ночью на сегодня.
  const local = localSlot(booking);
  const at = local ? local.time + (local.assumed ? ' (CET)' : ' по вашему времени') : String(booking.slotLocal || '');
  // Как в боте: не «через час», а время урока в поясе ученика (03.11.2026).
  const soonText = at ? 'Пробный урок в ' + at : 'Пробный урок скоро';
  const title = soon ? soonText : 'Напоминание об уроке: ' + esc(when);
  const html = layout(
    '<tr><td style="font-size:22px;font-weight:800;line-height:1.3;padding-bottom:14px">'
    + title + '</td></tr>'
    + '<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:18px">'
    + 'Пробный урок — 30 минут в Zoom.<br>'
    + '<span style="color:#6b4b8a">Идентификатор ' + ZOOM_MEETING_ID
    + ', код доступа ' + ZOOM_PASSCODE + '</span></td></tr>'
    + (withHandout
      ? '<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:18px">'
        + 'Во время пробного занятия преподаватель:<br>'
        + '• определит ваш уровень и обозначит сильные стороны<br>'
        + '• даст разговорные конструкции, которые можно сразу использовать<br>'
        + '• составит план обучения под вашу цель</td></tr>'
        + '<tr><td style="font-size:14px;line-height:1.7;color:#1a1a1a;font-weight:700;'
        + 'background:#f5f0fb;border-radius:12px;padding:14px 16px">'
        + '💡 Бонус: после урока — подборка ресурсов под ваши цели, преподаватель соберёт её лично для вас.</td></tr>'
        + '<tr><td style="height:18px"></td></tr>'
      : '')
    + button(ZOOM_JOIN_URL, 'Подключиться в Zoom')
    + '<tr><td style="font-size:12px;color:#888;line-height:1.6;padding-top:10px">'
    + 'Не получается прийти? Ответьте на это письмо — перенесём.</td></tr>'
  );

  return deliver(
    baseMsg(booking, soon ? soonText : 'Напоминание: пробный урок ' + when, html),
    'reminder-' + hours + 'h'
  );
}

// Спецпредложение после урока — для тех, кому его некуда прислать в боте.
export async function sendIntroOfferEmail(booking, link, offerName, deadline) {
  if (!booking || !booking.email || !link) return { skipped: 'no email or link' };

  const html = layout(
    '<tr><td style="font-size:22px;font-weight:800;line-height:1.3;padding-bottom:14px">'
    + 'Спасибо за урок!</td></tr>'
    + '<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:18px">'
    + 'Следующий шаг — ' + esc(offerName || 'специальное предложение') + '.'
    + (deadline ? ' Предложение действует до ' + esc(deadline) + '.' : '')
    + '</td></tr>'
    + button(link, 'Перейти к оплате')
    + '<tr><td style="font-size:12px;color:#888;line-height:1.6;padding-top:10px">'
    + 'Есть вопросы — просто ответьте на это письмо.</td></tr>'
  );

  return deliver(baseMsg(booking, 'Ваше предложение после пробного урока', html), 'intro-offer');
}


// Письмо реанимационной цепочки. Тексты живут в revive.js рядом с телеграм-версией:
// обещания в двух каналах должны совпадать, а разнесённые по файлам тексты расходятся.
export async function sendReviveEmail(booking, step, startedAt) {
    if (!booking || !booking.email) return { skipped: 'no email' };

    return deliver(
        baseMsg(booking, reviveSubject(booking, step), layout(reviveEmailBody(booking, step, startedAt))),
        'revive-' + step
    );
}

// Заявка с формы на главной странице. Письмо уходит в школу, а не клиенту:
// форма собирает только имя, телефон и удобный способ связи — почты человека
// там нет. Адрес переопределяется REQUEST_NOTIFY_EMAIL.
const REQUEST_CHANNELS = {
  whatsapp: 'Написать в WhatsApp',
  'whatsapp-call': 'Позвонить в WhatsApp',
  telegram: 'Написать в Telegram',
  'telegram-call': 'Позвонить в Telegram'
};

export async function sendSiteRequestEmail(lead) {
  const to = process.env.REQUEST_NOTIFY_EMAIL || 'info@sayyes.school';
  const name = String((lead && lead.name) || '').trim().slice(0, 120);
  const phone = String((lead && lead.phone) || '').trim().slice(0, 60);
  const raw = String((lead && lead.channel) || '').trim();
  const channel = REQUEST_CHANNELS[raw] || (raw ? raw : 'не выбран');

  // Время в поясе расписания — в нём живут бот, сводка и админка.
  const when = new Date(Date.now() + 3 * 60 * 60 * 1000)
    .toISOString().replace('T', ' ').slice(0, 16);

  const html = layout(
    '<tr><td style="font-size:20px;font-weight:800;padding-bottom:16px">Заявка с сайта</td></tr>'
    + '<tr><td style="font-size:15px;line-height:2;color:#333">'
    + '<b>Имя:</b> ' + esc(name || 'не указано') + '<br>'
    + '<b>Телефон:</b> ' + esc(phone || 'не указан') + '<br>'
    + '<b>Как связаться:</b> ' + esc(channel) + '<br>'
    + '<b>Когда оставлена:</b> ' + esc(when) + ' (МСК)'
    + '</td></tr>'
    + '<tr><td style="font-size:12px;color:#888;line-height:1.6;padding-top:16px">'
    + 'Письмо отправлено формой на главной странице sayyestoenglish.com.</td></tr>'
  );

  return deliver({
    from: parseFrom(MAIL_FROM()),
    to,
    replyTo: MAIL_REPLY_TO(),
    subject: 'Заявка с сайта: ' + (name || 'без имени') + ', ' + (phone || 'без телефона'),
    html,
    ics: null
  }, 'site-request');
}

// Ученик не вышел на урок вовремя, чата с ботом нет (04.11.2026). Текст как в боте.
export async function sendLateNudgeEmail(booking) {
  if (!booking || !booking.email) return { skipped: 'no email' };

  const name = String(booking.name || '').trim().split(' ')[0];
  const hi = name && !name.includes('@') ? esc(name) + ', мы' : 'Мы';
  const html = layout(
    '<tr><td style="font-size:22px;font-weight:800;line-height:1.3;padding-bottom:14px">'
    + 'Ждём вас на пробном уроке сейчас</td></tr>'
    + '<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:18px">'
    + hi + ' уже в Zoom и ждём вас на пробном уроке 🙂<br>'
    + '<span style="color:#6b4b8a">Идентификатор ' + ZOOM_MEETING_ID
    + ', код доступа ' + ZOOM_PASSCODE + '</span></td></tr>'
    + button(ZOOM_JOIN_URL, 'Подключиться в Zoom')
    + '<tr><td style="font-size:13px;color:#888;line-height:1.6;padding-top:10px">'
    + 'Если сейчас не получается, ответьте на это письмо, подберём другое время.</td></tr>'
  );

  return deliver(baseMsg(booking, 'Ждём вас на пробном уроке сейчас', html), 'late-nudge');
}

// Предложение перенести урок после неявки (06.11.2026, макет согласован). Текст как в боте.
export async function sendRescheduleOfferEmail(booking, link) {
  if (!booking || !booking.email || !link) return { skipped: 'no email' };

  const name = String(booking.name || '').trim().split(' ')[0];
  const hi = name && !name.includes('@') ? esc(name) + ', жаль' : 'Жаль';
  const html = layout(
    '<tr><td style="font-size:22px;font-weight:800;line-height:1.3;padding-bottom:14px">'
    + 'Выберите новое время для пробного урока</td></tr>'
    + '<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:18px">'
    + hi + ', что не получилось встретиться 🙂 Ваше место за вами: выберите новое время'
    + ' для пробного урока, это займёт минуту.</td></tr>'
    + button(link, 'Выбрать новое время')
  );

  return deliver(baseMsg(booking, 'Выберите новое время для пробного урока', html), 'reschedule-offer');
}

// Письма цепочки после пробного (06.11.2026). Тексты собирает offerChain.js,
// здесь только оформление: абзацы, кнопка «Забронировать», подпись менеджера,
// ответ уходит на «Почту для ответов» менеджера из «Доступов».
// Письма цепочки и ответы менеджеров идут от общего ящика info@ с именем менеджера
// в строке «От кого»: «Кристина | Say Yes!» <info@sayyestoenglish.com> (10.11.2026).
// Ответы ученика приходят в тот же ящик, сайт забирает их по IMAP (src/lib/mailbox.js).
export const INFO_MAIL = () => process.env.MAIL_INFO_ADDRESS || 'info@sayyestoenglish.com';

// Message-ID с кодом заявки: почтовые программы возвращают его в In-Reply-To
// и References, и ответ привязывается к ученику даже с другого адреса.
export function mailMessageId(bookingId) {
  return '<sy.' + bookingId + '.' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) + '@sayyestoenglish.com>';
}

function infoFrom(managerName) {
  return { name: (managerName ? managerName + ' | ' : '') + 'Say Yes!', email: INFO_MAIL() };
}

export async function sendOfferChainEmail(booking, { subject, paragraphs, link, managerName }) {
  if (!booking || !booking.email) return { skipped: 'no email' };

  const body = (paragraphs || []).map(p =>
    '<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:14px">' + p + '</td></tr>'
  ).join('');
  const html = layout(
    body
    + (link ? button(link, 'Забронировать') : '')
    + '<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-top:14px">'
    + esc(managerName || 'Команда') + ', Say Yes!</td></tr>'
  );
  const messageId = mailMessageId(booking.id);
  const msg = { ...baseMsg(booking, subject, html), from: infoFrom(managerName), replyTo: INFO_MAIL(), headers: { 'Message-ID': messageId } };
  const res = await deliver(msg, 'offer-chain');

  return { ...res, messageId };
}

// Ответ менеджера из карточки ученика: продолжает ту же цепочку писем.
// html: текст с оформлением из поля админки (richText.js), уже очищенный и экранированный.
export async function sendManagerReplyEmail(booking, { text, html: richHtml, managerName, subject, inReplyTo, references, files }) {
  if (!booking || !booking.email || !text) return { skipped: 'no email or text' };

  const body = richHtml
    ? String(richHtml).trim().replace(/<a href=/g, '<a style="color:#6d28d9" href=')
    : esc(String(text).trim());
  const paragraphs = body.split(/\n{2,}/).map(p =>
    '<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-bottom:14px">' + p.replace(/\n/g, '<br>') + '</td></tr>'
  ).join('');
  const html = layout(
    paragraphs
    + '<tr><td style="font-size:14px;line-height:1.7;color:#444;padding-top:6px">'
    + esc(managerName || 'Команда') + ', Say Yes!</td></tr>'
  );
  const messageId = mailMessageId(booking.id);
  const headers = { 'Message-ID': messageId };

  if (inReplyTo) headers['In-Reply-To'] = inReplyTo;
  if (references || inReplyTo) headers.References = [references, inReplyTo].filter(Boolean).join(' ').slice(-900);

  const msg = { ...baseMsg(booking, subject || 'Say Yes!: ответ на ваше письмо', html), from: infoFrom(managerName), replyTo: INFO_MAIL(), headers, files: files || [] };
  const res = await deliver(msg, 'manager-reply');

  return { ...res, messageId };
}
