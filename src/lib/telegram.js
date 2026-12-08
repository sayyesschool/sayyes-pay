import { sourceLine, leadSourceOf } from '@/lib/leadSource';
import { ZOOM_JOIN_URL, ZOOM_MEETING_ID, ZOOM_PASSCODE } from '@/lib/zoom';
// Telegram Bot API helpers

import { clientTimeLine, clientDateLine, clientWhen, localSlot, tzLabel, tzNoteFor } from '@/lib/time';

const BOT_TOKEN = () => process.env.TELEGRAM_BOT_TOKEN;
const BOT_USERNAME = 'SY_school_bot';
// Менеджеры: первый в списке — основной, остальные получают те же уведомления.
const MANAGER_USERNAMES = (
  process.env.MANAGER_TG_USERNAMES ||
  process.env.MANAGER_TG_USERNAME ||
  'sayesstephanie,sayyes_kristina,sayyes_roman,sayesviktoria,dp_1988,olia_pi'
)
  .split(',')
  .map(name => name.trim().replace(/^@/, '').toLowerCase())
  .filter(Boolean);
const MANAGER_USERNAME = MANAGER_USERNAMES[0];

function apiUrl(method) {
  return `https://api.telegram.org/bot${BOT_TOKEN()}/${method}`;
}

// Клавиатура у Telegram живёт внутри reply_markup. Если передать inline_keyboard
// верхним уровнем, Telegram просто игнорирует поле: сообщение уходит без кнопок
// и без единой ошибки. Приводим к правильной форме здесь, а не в каждом вызове.
function normalizeOptions(options) {
  if (!options || !options.inline_keyboard) return options || {};

  const { inline_keyboard, ...rest } = options;

  return { ...rest, reply_markup: { inline_keyboard } };
}

export async function sendMessage(chatId, text, options = {}) {
  try {
    const body = {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      ...normalizeOptions(options)
    };
    const resp = await fetch(apiUrl('sendMessage'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return await resp.json();
  } catch (e) {
    console.error('Telegram sendMessage error:', e);
    return null;
  }
}

export async function editMessage(chatId, messageId, text, options = {}) {
  try {
    const body = {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
      ...options
    };
    const resp = await fetch(apiUrl('editMessageText'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return await resp.json();
  } catch (e) {
    console.error('Telegram editMessage error:', e);
    return null;
  }
}

export async function deleteMessage(chatId, messageId) {
  try {
    const resp = await fetch(apiUrl('deleteMessage'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId })
    });
    return await resp.json();
  } catch (e) {
    console.error('Telegram deleteMessage error:', e);
    return null;
  }
}

// Файл ученику из карточки (26.11.2026). file: { name, type, buffer }. Картинку шлём как фото
// (видна сразу в чате), остальное документом. Подпись до 1024 знаков - ограничение Telegram.
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

export async function sendFile(chatId, file, caption = '') {
  try {
    const asPhoto = PHOTO_TYPES.includes(file.type) && file.buffer.length <= 10 * 1024 * 1024;
    const form = new FormData();

    form.append('chat_id', String(chatId));
    if (caption) {
      form.append('caption', caption);
      form.append('parse_mode', 'HTML');
    }
    form.append(asPhoto ? 'photo' : 'document', new Blob([file.buffer], { type: file.type || 'application/octet-stream' }), file.name || 'file');

    const resp = await fetch(apiUrl(asPhoto ? 'sendPhoto' : 'sendDocument'), { method: 'POST', body: form });
    const data = await resp.json();

    if (data && data.ok) {
      const r = data.result || {};
      const fileId = asPhoto ? (r.photo && r.photo.length ? r.photo[r.photo.length - 1].file_id : null) : (r.document ? r.document.file_id : null);

      data.fileId = fileId;
      data.kind = asPhoto ? 'photo' : 'document';
    }

    return data;
  } catch (e) {
    console.error('Telegram sendFile error:', e);
    return null;
  }
}

export async function editCaption(chatId, messageId, caption, options = {}) {
  try {
    const resp = await fetch(apiUrl('editMessageCaption'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId, caption, parse_mode: 'HTML', ...options })
    });
    return await resp.json();
  } catch (e) {
    console.error('Telegram editCaption error:', e);
    return null;
  }
}

// Ссылка на скачивание файла с серверов Telegram (живёт около часа). Наружу не отдаём:
// в ней токен бота, файл проксирует /api/admin/tgfile.
export async function fileDownloadUrl(fileId) {
  const resp = await fetch(apiUrl('getFile') + '?file_id=' + encodeURIComponent(fileId));
  const data = await resp.json();

  if (!data || !data.ok || !data.result || !data.result.file_path) return null;

  return `https://api.telegram.org/file/bot${BOT_TOKEN()}/${data.result.file_path}`;
}

export async function editReplyMarkup(chatId, messageId, replyMarkup) {
  try {
    const resp = await fetch(apiUrl('editMessageReplyMarkup'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId, reply_markup: replyMarkup })
    });
    return await resp.json();
  } catch (e) {
    console.error('Telegram editReplyMarkup error:', e);
    return null;
  }
}

// Ведущий урока (17.11.2026): кто ведёт, имя из «Доступов» или @username.
export function hostLabel(booking) {
  if (!booking || !booking.hostUsername) return null;

  return booking.hostName || '@' + booking.hostUsername;
}

// Кнопка урока в напоминании «уроки без ведущего»: «🙋 16:00 Анна» / «✅ 16:00 Анна · Роман».
export function hostListLabel(booking) {
  const who = hostLabel(booking);
  const name = String(booking.name || 'ученик').trim().split(/\s+/)[0];

  const time = String(booking.slot || '').split('_')[1] || booking.slotMsk || '';

  return (who ? '✅ ' : '🙋 ') + time + ' ' + name + (who ? ' · ' + who : '');
}

// В кнопке ведущего зашито время урока (17.11.2026): если урок перенесли, старая
// кнопка не назначит ведущего на новое время. 16.11 Анастасия нажала «14:00 Светлана»
// в списке на 17.11, а запись уже переехала на 23.11 10:00 - урок 23.11 стал её.
export function hostCallback(booking, bookingId) {
  const slot = booking && booking.slot && booking.slot !== 'no_time' ? ':' + booking.slot : '';

  return 'host:' + (bookingId || (booking && booking.id)) + slot;
}

export function hostButton(booking, bookingId) {
  const name = hostLabel(booking);

  return { text: name ? '👤 Ведущий: ' + name : '👤 Ведущий: не назначен', callback_data: hostCallback(booking, bookingId) };
}

export async function answerCallback(callbackQueryId, text) {
  try {
    await fetch(apiUrl('answerCallbackQuery'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text
      })
    });
  } catch (e) {
    console.error('Telegram answerCallback error:', e);
  }
}

export async function forwardMessage(chatId, fromChatId, messageId) {
  try {
    const resp = await fetch(apiUrl('forwardMessage'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        from_chat_id: fromChatId,
        message_id: messageId
      })
    });
    return await resp.json();
  } catch (e) {
    console.error('Telegram forwardMessage error:', e);
    return null;
  }
}

// --- Inline keyboards ---

// Второй аргумент необязательный. Пока запись не подтверждена, первой кнопкой
// идёт «Буду на уроке»: без явного «да» мы не знаем, кто реально придёт.
export function bookingActionsKeyboard(bookingId, booking) {
  const confirmRow = booking && booking.confirmed
    ? []
    : [[{ text: '✅ Буду на уроке', callback_data: `confirm:${bookingId}` }]];

  return {
    reply_markup: {
      inline_keyboard: confirmRow.concat([
        [
          { text: 'Перенести запись', callback_data: `reschedule:${bookingId}` },
          { text: 'Отменить запись', callback_data: `cancel:${bookingId}` }
        ],
        [
          { text: 'Связаться с менеджером', callback_data: `contact:${bookingId}` }
        ],
        [
          { text: '💰 Посмотреть стоимость обучения', callback_data: `pricing:${bookingId}` }
        ]
      ])
    }
  };
}

export function confirmCancelKeyboard(bookingId) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: 'Да, отменить', callback_data: `confirm_cancel:${bookingId}` },
          { text: 'Нет, оставить', callback_data: `keep:${bookingId}` }
        ]
      ]
    }
  };
}

// Кнопки живут на каждой карточке записи: менеджеру нужен весь набор действий сразу,
// а не только в момент, когда пришло уведомление.
// Второй аргумент необязательный: без него клавиатура ведёт себя как раньше.
// С ним кнопки показывают, какая отметка уже стоит — иначе по кнопкам не понять,
// отмечали урок или нет.
export function managerActionsKeyboard(bookingId, booking, options = {}) {
  const attended = booking && booking.attended;
  const cameText = attended === true ? '✅ Пришёл ✓' : '✅ Пришёл';
  const missedText = attended === false ? '🚫 Не пришёл ✓' : '🚫 Не пришёл';

  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: '🔄 Перенести', callback_data: `mgr_reschedule:${bookingId}` },
          { text: '❌ Отменить', callback_data: `mgr_cancel:${bookingId}` }
        ],
        [
          { text: cameText, callback_data: `attended:${bookingId}` },
          { text: missedText, callback_data: `noshow:${bookingId}` }
        ],
        [
          { text: '💳 Ссылка на оплату', callback_data: `mgr_pay:${bookingId}` }
        ],
        [
          { text: '📅 Предложить перенос', callback_data: `mgr_offresch:${bookingId}` }
        ],
        // Цепочка после пробного: запуск возможен после «Пришёл» и только один раз.
        ...(booking && booking.attended === true && !booking.offer && !booking.introPaid
          ? [[{ text: '🎁 Запустить оффер', callback_data: `offstart:${bookingId}` }]]
          : []),
        ...(booking && booking.offer && !booking.offer.stopped && !booking.offer.done
          ? [[{ text: '⏹ Остановить цепочку', callback_data: `offstop:${bookingId}` }]]
          : []),
        [
          { text: '✍️ Написать ученику', callback_data: `mgr_write:${bookingId}` }
        ],
        [hostButton(booking, bookingId)]
      ].concat(options.late
        // Только в брифе ведущей перед уроком (04.11.2026): ученик не вышел вовремя.
        ? [[{ text: '⏰ Не вышел, напомнить', callback_data: `mgr_late:${bookingId}` }]]
        : [])
    }
  };
}

// Ученик не вышел на урок вовремя: ведущая жмёт «Не вышел, напомнить» (04.11.2026,
// тексты согласованы Димой). Имя без фамилии, ссылка та же, что в напоминаниях.
export function formatLateNudge(booking) {
  const name = String(booking.name || '').trim().split(' ')[0];
  const hi = name && !name.includes('@') ? name + ', мы' : 'Мы';

  return `${hi} уже в Zoom и ждём вас на пробном уроке 🙂\n\n` +
    `🔗 <a href="${ZOOM_JOIN_URL}">Подключиться к уроку</a>\n` +
    `Идентификатор ${ZOOM_MEETING_ID}, код доступа ${ZOOM_PASSCODE}\n\n` +
    `Если сейчас не получается, нажмите «Перенести», подберём другое время.`;
}

export function lateNudgeKeyboard(bookingId) {
  return {
    reply_markup: {
      inline_keyboard: [[
        { text: '🔄 Перенести', callback_data: `reschedule:${bookingId}` },
        { text: '✍️ Написать менеджеру', callback_data: `contact:${bookingId}` }
      ]]
    }
  };
}

// Карточка записи для менеджера: всё, что нужно для решения, в одном сообщении.
// Начало урока в миллисекундах. Ключ слота хранится в базовом поясе
// расписания (UTC+3), поэтому час уменьшаем на три — и только арифметикой:
// у ночных слотов вычитание прямо в строке давало невалидную дату.
function slotStartMs(booking) {
  if (!booking || !booking.slot || booking.slot === 'no_time') return null;

  const [dateStr, time] = String(booking.slot).split('_');
  const [h, m] = String(time).split(':').map(Number);
  const at = new Date(dateStr + 'T00:00:00Z');

  if (Number.isNaN(at.getTime()) || Number.isNaN(h) || Number.isNaN(m)) return null;

  return at.getTime() + ((h - 3) * 60 + m) * 60 * 1000;
}

export function formatManagerCard(booking) {
  if (!booking) return "Запись не найдена";

  const when = booking.slot && booking.slot !== 'no_time'
    ? `${booking.slotDate || '—'}, ${booking.slotMsk || '—'} (МСК)`
    : 'время не выбрано';

  const marks = [];
  if (booking.status === 'cancelled') marks.push('❌ запись отменена');
  // Кто поставил отметку — чтобы не выяснять это по чатам.
  const by = booking.attendedBy ? ` (отметил(а) ${booking.attendedBy})` : '';
  if (booking.archived) marks.push('🗃 архив (до запуска рекламы)');
  if (booking.confirmed) marks.push('🙋 подтвердил(а), что придёт');
  // Если письмо не ушло, менеджер должен увидеть это сразу, а не от клиента.
  if (booking.emailOk === false) marks.push('✉️ письмо не ушло');
  // Оплата видна прямо в карточке: раньше о ней знала только почта,
  // и менеджер не мог понять, кто уже заплатил.
  if (booking.paid) {
    const sum = booking.paidAmount
      ? ` — ${Math.round(Number(booking.paidAmount) / 100)} ${String(booking.paidCurrency || '').toUpperCase()}`
      : '';
    marks.push(`💰 оплачено: ${booking.paidPack || 'пакет'}${sum}`);
  }

  // Ответы из воронки: без них ведущая шла на урок вслепую.
  const answers = booking.quizAnswers || {};
  const quizLine = ['Уровень', 'Цель', 'Страна', 'Формат']
    .map(key => (answers[key] ? `${key}: ${answers[key]}` : null))
    .filter(Boolean)
    .join(' · ');

  // Статус — первой строкой. Внизу, в общем списке пометок, его не замечали:
  // отмеченная запись выглядела так же, как та, где никто ничего не ставил.
  // «Отметки нет» на будущем уроке читалось как «человек не подтвердил» — это
  // разные вещи, и из-за путаницы возникал вопрос, почему запись не снята.
  // До начала урока пишем прямо: урок ещё не прошёл, и есть ли подтверждение.
  const startsAt = slotStartMs(booking);
  const notYet = startsAt !== null && Date.now() < startsAt;
  const pending = notYet
    ? (booking.confirmed ? '🕓 урок ещё не прошёл · 🙋 подтвердил(а)' : '🕓 урок ещё не прошёл · подтверждения нет')
    : '⏳ отметки нет';
  const status = booking.attended === true
    ? `✅ <b>ПРИШЁЛ</b>${by}`
    : booking.attended === false
      ? `🚫 <b>НЕ ПРИШЁЛ</b>${by}`
      : pending;

  return `${status}\n` +
    `<b>${booking.name || 'Без имени'}</b>\n` +
    `${when}\n` +
    `TG: ${booking.telegram || '—'} · тел.: ${booking.phone || '—'}\n` +
    `${booking.email || '—'}\n` +
    `Код: <code>${booking.id}</code>` +
    (booking.slot && booking.slot !== 'no_time'
      ? (hostLabel(booking) ? `\n👤 Ведёт: ${hostLabel(booking)}` : '\n👤 Ведущий не назначен')
      : '') +
    (quizLine ? `\n${quizLine}` : '') +
    (marks.length ? `\n${marks.join(', ')}` : '');
}

export function slotsKeyboard(slots, bookingId) {
  // slots: array of { key: "2026-06-15_11:00", label: "Пн, 15 июн 11:00 (МСК)" }
  const rows = [];
  for (let i = 0; i < slots.length; i += 2) {
    const row = [{ text: slots[i].label, callback_data: `newslot:${bookingId}:${slots[i].key}` }];
    if (slots[i + 1]) {
      row.push({ text: slots[i + 1].label, callback_data: `newslot:${bookingId}:${slots[i + 1].key}` });
    }
    rows.push(row);
  }
  rows.push([{ text: 'Отмена', callback_data: `keep:${bookingId}` }]);
  return { reply_markup: { inline_keyboard: rows } };
}

// --- Message formatting ---

export function formatBookingConfirmation(booking) {
  const firstName = booking.name ? booking.name.split(' ')[0] : '';
  const greeting = firstName ? `, ${firstName}` : '';

  // Время всегда в поясе клиента: он бронировал в своём, а не в базовом.
  // Пояса нет — считаем по CET и помечаем; базовый пояс школы клиенту не показываем.
  const timeInfo = (!booking.slot || booking.slot === 'no_time')
    ? '📅 Время: уточним с вами в ближайшее время'
    : `📅 ${clientDateLine(booking)}\n🕐 ${clientTimeLine(booking)}` +
      `\n🌍 Время указано ${tzNoteFor(booking)}`;

  return `✅ <b>Запись подтверждена${greeting}!</b>\n\n` +
    `${timeInfo}\n` +
    `📹 Формат: Пробный урок · 30 мин · Zoom\n\n` +
    `🔗 <a href="${ZOOM_JOIN_URL}">Подключиться к уроку</a>\n` +
    `Идентификатор ${ZOOM_MEETING_ID}, код доступа ${ZOOM_PASSCODE}\n\n` +
    `<b>Важно:</b> Пробный урок — это знакомство со школой, преподавателем и нашей методикой обучения. Он будет полезен, если вы действительно рассматриваете изучение английского языка у нас.\n\n` +
    `Если ваша цель — просто посетить бесплатное занятие без намерения продолжать обучение, пожалуйста, отмените запись. Давайте бережно относиться ко времени друг друга — вашему и нашему. Спасибо за понимание!\n\n` +
    `Кнопки ниже — перенести, отменить или задать вопрос менеджеру 👇`;
}

export function formatBookingForManager(booking, action = 'new') {
  // Это сообщение видит только менеджер, поэтому здесь базовое время расписания.
  // Рядом — время клиента, чтобы не пересчитывать в уме перед звонком.
  const local = localSlot(booking);
  const timeInfo = booking.slot === 'no_time'
    ? 'Время: не выбрано'
    : `Дата: ${booking.slotDate}\nВремя (МСК): ${booking.slotMsk}` +
      (local && !local.assumed ? ` · у клиента ${local.time} (${tzLabel(booking)})` : '');

  const icons = { new: 'Новая заявка', cancel: 'Отмена записи', reschedule: 'Перенос записи' };
  const emoji = { new: '📝', cancel: '❌', reschedule: '🔄' };

  let answersText = '';
  if (booking.quizAnswers && Object.keys(booking.quizAnswers).length > 0) {
    answersText = '\n\n📋 <b>Ответы на вопросы:</b>\n' +
      Object.entries(booking.quizAnswers)
        .map(([q, a]) => `• ${q}: ${a}`)
        .join('\n');
  }

  // Источник в заголовке: менеджер сразу видит, Мета это или Telegram (с 10.10.2026).
  const src = leadSourceOf(booking);
  const srcTag = src === 'telegram' ? ' · TG' : src === 'meta' ? ' · Мета' : src === 'google' ? ' · Google' : '';

  return `${emoji[action]} ${icons[action]}${srcTag} SAY YES!\n\n` +
    `Источник: ${sourceLine(booking)}\n` +
    `Имя: ${booking.name}\n` +
    `Telegram: ${booking.telegram || '—'}\n` +
    `Email: ${booking.email || '—'}\n` +
    `${timeInfo}` +
    `${answersText}\n\n` +
    `ID: ${booking.id}`;
}

// После того как окна напоминаний расширили, «за сутки» перестало значить «завтра»:
// заявка может прийти ночью на сегодняшнее утро. Смотрим на реальную дату урока.
function reminderWhenLabel(booking, hoursLeft) {
  // 03.11.2026 (Дима): напоминание «за час» уходит в окне до 2 часов до урока,
  // и «через час» за 1:50 путает. Пишем время урока в поясе ученика.
  if (hoursLeft <= 2) {
    const local = localSlot(booking);
    const time = local ? local.time : booking.slotLocal;

    if (!time) return 'скоро';

    // «по вашему времени» стоит в строке «Время:» ниже, в заголовке не повторяем.
    return 'в ' + time + (local && local.assumed ? ' (CET)' : '');
  }

  const start = slotStartMs(booking);

  if (start === null) return 'скоро';

  const day = ms => new Date(ms + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const lesson = day(start);

  if (lesson === day(Date.now())) return 'сегодня';
  if (lesson === day(Date.now() + 86400000)) return 'завтра';

  return 'скоро';
}

export function formatReminder(booking, hoursLeft, options = {}) {
  const timeLabel = reminderWhenLabel(booking, hoursLeft);
  // Показываем время в поясе клиента — он выбирал слот именно в нём.
  // Раньше здесь был slotMsk, из-за чего человек видел час, отличный от забронированного.
  return `Напоминание: ваш пробный урок ${timeLabel}!\n\n` +
    `${clientDateLine(booking)}\n` +
    `${clientTimeLine(booking)}\n` +
    `Формат: Zoom · 30 мин\n` +
    `🔗 <a href="${ZOOM_JOIN_URL}">Подключиться к уроку</a>\n` +
    `Идентификатор ${ZOOM_MEETING_ID}, код доступа ${ZOOM_PASSCODE}\n\n` +
    (hoursLeft <= 2 && !options.skipBonusLine ? `После урока преподаватель соберёт для вас подборку материалов под вашу цель.\n\n` : '') +
    (options.zeroLevel ? zeroLevelBlock() + '\n\n' : '') +
    `Если нужно перенести или отменить, нажмите кнопку ниже.`;
}

// G29 (08.12.2026, решение Димы: без теста). Ответившие «Почти с нуля» приходят на пробный
// в 22% против 42-56% у остальных: боятся, что ничего не скажут. В напоминании за сутки
// снимаем этот страх. На пробном преподаватель всегда объясняет по-русски (Дима, 08.12).
export function isZeroLevel(booking) {
  const level = String((booking && booking.quizAnswers && booking.quizAnswers['Уровень']) || '');

  return level.indexOf('Почти с нуля') >= 0;
}

export function zeroLevelBlock() {
  return `Вы отметили, что начинаете почти с нуля. Это нормально, готовиться не нужно:\n` +
    `• преподаватель объясняет по-русски;\n` +
    `• начнём с самых простых фраз, и вы скажете их уже на уроке;\n` +
    `• ошибаться можно, оценок нет.`;
}

// Касание перед уроком: напоминание плюс анонс бонуса. Отдельным сообщением, а не
// строкой в подтверждении — там его не замечали. Задача одна: довести до урока.
// Содержательная часть памятки — без ссылки на урок и без прощания.
// Вынесена отдельно, чтобы её можно было приклеить к напоминанию за час одним
// сообщением: тем, кто записался впритык, два сообщения подряд не нужны, а сама
// памятка нужна — она единственное, что объясняет ценность урока и обещает бонус.
export function handoutBody() {
  return `Во время пробного занятия преподаватель:\n` +
    `• определит ваш уровень и обозначит сильные стороны и области для развития\n` +
    `• познакомит вас с полезными разговорными конструкциями, которые вы сможете сразу использовать в речи\n` +
    `• составит план обучения под вашу цель: что подтянуть в первую очередь и в каком темпе двигаться\n\n` +
    `<b>💡 Бонус: после урока — подборка ресурсов под ваши цели: что смотреть, слушать и читать именно на вашем уровне. Преподаватель соберёт её лично для вас.</b>`;
}

export function formatHandout(booking) {
  return `Ждём вас на уроке ${clientWhen(booking)}.\n\n` +
    handoutBody() + `\n\n` +
    `🔗 <a href="${ZOOM_JOIN_URL}">Подключиться к уроку</a>\n` +
    `Идентификатор ${ZOOM_MEETING_ID}, код доступа ${ZOOM_PASSCODE}\n\n` +
    `Если планы изменятся, напишите нам или перенесите урок сами — кнопки ниже.\n\n` +
    `See you soon! Школа английского языка Say Yes! 💜`;
}

// Спросить менеджера, состоялся ли урок. Ответ становится событием TrialAttended:
// оптимизация на «записался» приводит тех, кто легко записывается и не доходит,
// поэтому Мете нужно знать именно про приход.
export function formatAttendanceAsk(booking) {
  return `❓ <b>Урок закончился</b>\n\n` +
    `Ученик: ${booking.name || '—'} (${booking.telegram || booking.email || '—'})\n` +
    `${clientDateLine(booking)}, ${clientTimeLine(booking)}\n\n` +
    `Отметьте, что произошло — это влияет на то, каких людей будет приводить реклама.`;
}

export function attendanceKeyboard(bookingId) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: '✅ Урок состоялся', callback_data: `attended:${bookingId}` },
          { text: '🚫 Не пришёл', callback_data: `noshow:${bookingId}` }
        ]
      ]
    }
  };
}

// --- Deep link ---

export function makeDeepLink(bookingId) {
  return `https://t.me/${BOT_USERNAME}?start=${bookingId}`;
}

// --- Check if user is manager ---

export function isManager(username) {
  if (!username) return false;
  return MANAGER_USERNAMES.includes(username.toLowerCase());
}

export { BOT_USERNAME, MANAGER_USERNAME, MANAGER_USERNAMES };
