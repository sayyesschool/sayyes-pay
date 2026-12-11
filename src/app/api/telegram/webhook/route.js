import { NextResponse } from 'next/server';
import { LESSON_RESET, rescheduleNote } from '@/lib/lessonReset';
import { sendBookingConfirmation, mailProvider, sendIntroOfferEmail, sendLateNudgeEmail } from '@/lib/email';
import { getProducts, stripe } from '@/services/stripe';
import { getIntroProducts, getIntroProduct, introActive, introExpiry, nextIntroExpiry, introSendPatch, introUsedByPerson, introDeadlineFor } from '@/services/intro';
import { isSlotClosed } from '@/lib/capacity';
import { addMessage } from '@/lib/thread';
import { botTouch, logTouch } from '@/lib/touch';
import { reviveTelegram, reviveKeyboard, reviveDueAt } from '@/lib/revive';
import { clientTimeLine, clientDateLine, clientWhen, localTimeString, localSlot, slotKeyToDate } from '@/lib/time';
import { sendSchedule, sendTrialAttended, sendTrialConfirmed, sendPurchase } from '@/lib/meta';
import { countEventsByDay } from '@/lib/metaEvents';
import { payerEmail, skippedIds } from '@/lib/stripePayments';
import { restoreBooking, offerReschedule } from '@/lib/adminActions';
import { launchOffer, stopOffer, pauseOfferForChat, saveOfferReason, OFFER_REASONS } from '@/lib/offerChain';
import { getProfiles } from '@/lib/access';
import {
  getBooking, updateBooking, getBookedSlots, removeBookedSlot, addBookedSlot,
  setUserBooking, getUserBooking, clearUserBooking,
  getPendingBooking, clearPendingBooking,
  setManagerChatId, getManagerChatId,
  getAllActiveBookings, kvSet, kvGet, kvMGet, kvDel, kvKeys,
  createBooking, setPendingBooking
} from '@/lib/redis';
import {
  sendMessage, editMessage, answerCallback, forwardMessage,
  bookingActionsKeyboard, confirmCancelKeyboard, slotsKeyboard,
  managerActionsKeyboard, formatBookingConfirmation, formatBookingForManager,
  formatReminder, attendanceKeyboard, makeDeepLink, MANAGER_USERNAME,
  formatManagerCard, formatLateNudge, lateNudgeKeyboard, editReplyMarkup, hostButton, hostLabel, hostListLabel, hostCallback
} from '@/lib/telegram';
import { notifyManagers, isManagerChat, getManagerChatIds, getManagerChatMap } from '@/lib/managers';
import { isBotManager, managerUsernames, superUsernames, isHost, hostUsernames } from '@/lib/access';
import { claimContact, askConfirmList } from '@/lib/contactList';

// Verify webhook secret (optional extra security)
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;

// --- Available slots generation ---
function generateAvailableSlots(bookedSlots) {
  const slots = [];
  const now = new Date();
  const mskOffset = 3 * 60; // UTC+3

  // Горизонт записи три недели — столько же показывает воронка,
  // иначе при переносе человек видел бы меньше вариантов, чем при записи.
  // 10.11.2026: две недели вперёд, как в воронке (getNextWeekdays(12)).
  for (let dayOffset = 0; dayOffset < 14; dayOffset++) {
    const date = new Date(now);
    date.setDate(date.getDate() + dayOffset);

    // Рабочие дни школы: понедельник–суббота. Сетка здесь должна совпадать
    // с воронкой (getNextWeekdays в learn_easy.html) — иначе при переносе
    // человек видит не те дни, что при записи.
    const dow = date.getDay();
    if (dow === 0) continue;

    const dateStr = date.toISOString().split('T')[0]; // 2026-06-15

    // Slot times in MSK
    const times = ['10:30', '11:00', '11:30', '12:00', '13:00', '14:00',
                   '14:30', '15:00', '15:30', '16:00', '16:30', '17:00',
                   '17:30', '18:00', '18:30', '19:00', '19:30'];

    for (const time of times) {
      const slotKey = `${dateStr}_${time}`;

      // Дни с ограниченным расписанием: при переносе тоже нельзя предлагать часы,
      // когда вести урок некому.
      if (isSlotClosed(slotKey)) continue;
      if (bookedSlots.includes(slotKey)) continue;

      // Не ближе 30 минут (11.11.2026, как в воронке; раньше 2 часа).
      const [h, m] = time.split(':').map(Number);
      const slotDate = new Date(date);
      slotDate.setUTCHours(h - 3, m, 0, 0); // Convert MSK to UTC
      if (slotDate - now < 30 * 60 * 1000) continue;

      // Format label
      const dayNames = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
      const monthNames = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
      const dayName = dayNames[date.getDay()];
      const monthName = monthNames[date.getMonth()];
      const label = `${dayName}, ${date.getDate()} ${monthName} ${time}`;

      slots.push({ key: slotKey, label });
    }
  }
  return slots.slice(0, 20); // Max 20 slots to show
}

// --- Command handlers ---

// Schedule для Meta — этап 2 оптимизации: человек дошёл до бота по своей ссылке
// и увидел подтверждение записи. Шлём один раз на заявку: повторный /start по той
// же ссылке не должен плодить события. Аналитика никогда не роняет обработчик.
async function fireSchedule(booking) {
  if (!booking || !booking.id || booking.scheduleSent) return;
  try {
    const extra = {};
    const date = slotKeyToDate(booking.slot);
    if (date) {
      extra.slotIso = date.toISOString();
      extra.hoursToLesson = Math.round((date.getTime() - Date.now()) / 3600000);
    }
    const res = await sendSchedule(booking, extra);
    if (res && res.ok) await updateBooking(booking.id, { scheduleSent: true });
  } catch (e) {
    console.error('CAPI schedule error:', e);
  }
}

// Короткий статус вместо повторного «Запись подтверждена!». Полное подтверждение
// человек уже получал при первой привязке, второе читается как новая запись.
function bookingStatusText(booking) {
  return `📋 <b>Ваша запись на месте</b>\n\n` +
    `${clientDateLine(booking)}\n${clientTimeLine(booking)}\n` +
    `📹 Формат: Пробный урок · 30 мин · Zoom\n\n` +
    `Ничего делать не нужно — ссылку на Zoom пришлём за час до начала.`;
}

// Телеграм-контакт из заявки и username в чате приводим к одному виду:
// «@Ivan», «ivan», «t.me/ivan» → «ivan».
function normHandle(value) {
  if (!value) return '';
  let s = String(value).trim().toLowerCase();
  const cut = s.lastIndexOf('/');
  if (cut >= 0) s = s.slice(cut + 1);
  if (s.startsWith('@')) s = s.slice(1);
  return s;
}

// Telegram отдаёт payload диплинка только при первом запуске чата: у того, кто
// когда-то уже писал боту, кнопки «Начать» нет, payload не приходит, и заявка
// остаётся без chat_id — ни подтверждения, ни напоминаний, ни Schedule.
// Поэтому при любом обращении непривязанного человека ищем его свежую заявку
// по username и связываем сами.
async function linkByUsername(chatId, username) {
  const handle = normHandle(username);
  if (!handle) return null;
  try {
    const all = await getAllActiveBookings();
    const mine = all
      .filter(b => b && b.id && !b.chatId && normHandle(b.telegram) === handle)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const booking = mine[0];
    if (!booking) return null;

    // У повторного клиента чат уже привязан к старой записи. Перепривязываем
    // только если найденная заявка новее той, что висит на чате.
    const currentId = await getUserBooking(chatId);
    if (currentId) {
      const current = await getBooking(currentId);
      if (current && current.status === 'confirmed' && String(current.createdAt || '') >= String(booking.createdAt || '')) return null;
    }

    await updateBooking(booking.id, { chatId: String(chatId) });
    await setUserBooking(chatId, booking.id);
    await clearPendingBooking(booking.id);
    const linked = { ...booking, chatId: String(chatId) };

    await sendMessage(chatId, formatBookingConfirmation(linked), bookingActionsKeyboard(booking.id));
    await fireSchedule(linked);

    await notifyManagers(formatBookingForManager(linked, 'new'));
    return booking.id;
  } catch (e) {
    console.error('linkByUsername error:', e);
    return null;
  }
}

async function handleStart(chatId, username, args) {
  // Вход в админку: одноразовый код из браузера. Пускаем только менеджеров —
  // сам по себе код ничего не открывает, пока бот не подтвердит, кто его принёс.
  if (args && String(args).startsWith('adm_')) {
    const nonce = String(args).slice(4);
    const pending = await kvGet('adminlogin:' + nonce);

    if (!pending) {
      await sendMessage(chatId, 'Код входа устарел. Обновите страницу админки и нажмите кнопку заново.');

      return;
    }

    if (!(await isBotManager(username))) {
      // 12.11.2026: раньше страница входа в этом случае ждала вечно, и казалось,
      // что «кнопка не работает». Теперь страница сразу показывает отказ.
      await kvSet('adminlogin:' + nonce, { ...pending, denied: true, username: username ? String(username).toLowerCase() : null }, 600);
      await sendMessage(chatId, username
        ? 'Аккаунт @' + username + ' не в списке сотрудников школы, в админку он не пускает. Попросите супер-админа добавить его в разделе «Доступы».'
        : 'У этого телеграм-аккаунта нет имени пользователя (@username), поэтому войти нельзя. Задайте его в настройках Telegram и попробуйте снова.');

      return;
    }

    await kvSet('adminlogin:' + nonce, {
      ...pending,
      username: String(username).toLowerCase(),
      chatId: String(chatId)
    }, 600);

    // Заодно запоминаем чат менеджера: человек всё равно только что открыл бота.
    await kvSet('manager_chat:' + String(username).toLowerCase(), String(chatId));

    await sendMessage(chatId, '✅ Вход подтверждён. Возвращайтесь в браузер — страница откроется сама.');

    return;
  }

  // Check if manager
  if ((await isBotManager(username))) {
    // Персональный ключ: раньше был один общий слот, и каждый новый
    // менеджер выталкивал из уведомлений предыдущего.
    await kvSet(`manager_chat:${String(username).toLowerCase()}`, String(chatId));
    await setManagerChatId(chatId);
    await sendMessage(chatId,
      'Вы зарегистрированы как менеджер SAY YES!\n\n' +
      'Вы будете получать уведомления о новых заявках, отменах и переносах.\n\n' +
      'Когда ученик напишет через бота, его сообщения будут пересылаться вам сюда. ' +
      'Ответьте на пересланное сообщение, и ваш ответ будет отправлен ученику.'
    );
    return;
  }

  // Deep link with booking ID
  if (args) {
    const bookingId = args;
    const booking = await getBooking(bookingId);

    if (booking) {
      // Уже привязан к этому же чату — значит человек просто зашёл по ссылке снова
      const alreadyLinked = String(booking.chatId || '') === String(chatId);

      // Link chat to booking
      await updateBooking(bookingId, { chatId: String(chatId) });
      await setUserBooking(chatId, bookingId);
      await clearPendingBooking(bookingId);

      // Meta: запись подтверждена в боте
      await fireSchedule({ ...booking, chatId: String(chatId) });

      // Send confirmation to user
      await sendMessage(chatId,
        alreadyLinked ? bookingStatusText(booking) : formatBookingConfirmation(booking),
        bookingActionsKeyboard(bookingId)
      );
      // Note: manager notification is already sent by /api/book/route.js at booking time
      return;
    }

    // Токен с лендинга: заявки ещё нет, есть только идентификаторы клика. Заводим
    // запись без времени — время подберёт менеджер, а атрибуция уже привязана к человеку.
    const landing = await kvGet(`landing:${bookingId}`);
    if (landing) {
      const existing = landing.bookingId ? await getBooking(landing.bookingId) : null;
      if (existing) {
        // Повторный переход по той же ссылке: связка не одноразовая
        await updateBooking(existing.id, { chatId: String(chatId) });
        await setUserBooking(chatId, existing.id);
        await sendMessage(chatId, bookingStatusText({ ...existing, chatId: String(chatId) }), bookingActionsKeyboard(existing.id));
        return;
      }

      const handle = username ? '@' + username : '';
      const newId = generateBookingId();
      const landingBooking = {
        id: newId,
        name: handle || 'Заявка с лендинга',
        telegram: handle,
        email: '',
        slot: 'no_time',
        slotMsk: '',
        slotDate: '',
        slotLocal: '',
        chatId: String(chatId),
        status: 'confirmed',
        reminded24h: false,
        reminded1h: false,
        quizAnswers: {},
        attribution: landing.attribution || {},
        leadEventId: landing.leadEventId || '',
        tz: (landing.attribution && landing.attribution.tz) || '',
        createdAt: new Date().toISOString()
      };
      await createBooking(landingBooking);
      await setUserBooking(chatId, newId);
      await kvSet(`landing:${bookingId}`, { ...landing, bookingId: newId }, 90 * 24 * 60 * 60);

      await sendMessage(chatId, 'Здравствуйте! Заявка принята — менеджер школы напишет вам здесь и подберёт время пробного урока.\n\nМожно сразу написать, в какие дни и часы вам удобно.');

      await notifyManagers(formatBookingForManager(landingBooking, 'new'), managerActionsKeyboard(newId));
      return;
    }

    // Booking not found - maybe expired
    await sendMessage(chatId,
      'Добро пожаловать в SAY YES! English School!\n\n' +
      'К сожалению, эта ссылка устарела. Пожалуйста, запишитесь заново на нашем сайте.\n\n' +
      'Если у вас есть активная запись, она появится здесь автоматически.'
    );
    return;
  }

  // Regular /start without deep link
  // Ссылка открылась в старом чате — payload не пришёл, ищем заявку сами
  const linkedId = await linkByUsername(chatId, username);
  if (linkedId) return;

  const existingBookingId = await getUserBooking(chatId);
  if (existingBookingId) {
    const booking = await getBooking(existingBookingId);
    if (booking && booking.status === 'confirmed') {
      await sendMessage(chatId,
        `Добро пожаловать в SAY YES! English School!\n\n` +
        `У вас есть активная запись:\n` +
        `${clientDateLine(booking)}\n` +
        `${clientTimeLine(booking)}\n\n` +
        `Что хотите сделать?`,
        bookingActionsKeyboard(existingBookingId)
      );
      return;
    }
  }

  await sendMessage(chatId,
    'Добро пожаловать в SAY YES! English School!\n\n' +
    'Чтобы записаться на бесплатную консультацию, перейдите на наш сайт:\n' +
    'https://www.sayyestoenglish.com/learn_easy\n\n' +
    'После записи вы получите подтверждение здесь.'
  );
}

async function handleCancel(chatId, bookingId, callbackQueryId) {
  const booking = await getBooking(bookingId);
  if (!booking || booking.status !== 'confirmed') {
    await answerCallback(callbackQueryId, 'Запись не найдена');
    return;
  }

  await answerCallback(callbackQueryId);
  await sendMessage(chatId,
    `Вы уверены, что хотите отменить запись?\n\n` +
    `${clientDateLine(booking)}\n${clientTimeLine(booking)}`,
    confirmCancelKeyboard(bookingId)
  );
}

async function handleConfirmCancel(chatId, bookingId, callbackQueryId, messageId) {
  const booking = await getBooking(bookingId);
  if (!booking) {
    await answerCallback(callbackQueryId, 'Запись не найдена');
    return;
  }

  // Повторное «Да, отменить» (08.12.2026, Нора av0hpzxn: менеджерам пришло 3 уведомления).
  // Ученик жал «Да» в нескольких вопросах «Вы уверены?» или Telegram повторил нажатие.
  // Повтор ничего не делает: иначе он снова освобождал слот (который мог уже занять
  // другой ученик) и снова слал уведомление.
  if (booking.status === 'cancelled') {
    await answerCallback(callbackQueryId, 'Запись уже отменена');
    try {
      await editMessage(chatId, messageId,
        'Ваша запись уже отменена.\n\nЕсли захотите записаться снова:\nhttps://www.sayyestoenglish.com/learn_easy');
    } catch (e) {
      console.error('Cancel repeat edit error:', e);
    }
    return;
  }

  // Free the slot
  if (booking.slot && booking.slot !== 'no_time') {
    await removeBookedSlot(booking.slot);
  }

  // Update booking status. Кто и когда отменил, пишем в саму заявку: до 26.09.2026
  // отмена учеником в боте и отмена менеджером выглядели в базе одинаково,
  // и разобрать 113 отмен за месяц по причинам было нельзя.
  await updateBooking(bookingId, {
    status: 'cancelled',
    cancelledAt: new Date().toISOString(),
    cancelledBy: 'student',
    cancelSource: 'bot_student'
  });
  await clearUserBooking(chatId);

  await answerCallback(callbackQueryId, 'Запись отменена');
  await editMessage(chatId, messageId,
    'Ваша запись отменена.\n\n' +
    'Если захотите записаться снова:\nhttps://www.sayyestoenglish.com/learn_easy'
  );

  // Отмена учеником видна в переписке карточки (08.12.2026).
  await addMessage(bookingId, {
    from: 'system', by: 'бот',
    text: '❌ Ученик отменил запись в боте' + (booking.slotDate ? ' (урок ' + booking.slotDate + ' ' + (booking.slotMsk || '') + ' МСК)' : '')
  });

  // Notify manager
  await notifyManagers(formatBookingForManager(booking, 'cancel'));
}

async function handleReschedule(chatId, bookingId, callbackQueryId) {
  const booking = await getBooking(bookingId);
  if (!booking || booking.status !== 'confirmed') {
    await answerCallback(callbackQueryId, 'Запись не найдена');
    return;
  }

  await answerCallback(callbackQueryId);
  const rescheduleUrl = `https://www.sayyestoenglish.com/learn_easy?reschedule=${bookingId}`;
  await sendMessage(chatId,
    `🔄 <b>Перенос записи</b>\n\n` +
    `Текущее время: ${clientWhen(booking)}\n\n` +
    `Нажмите кнопку ниже, чтобы выбрать новое время в полном календаре:`,
    { reply_markup: { inline_keyboard: [
      [{ text: '📅 Выбрать новое время', url: rescheduleUrl }],
      [{ text: '↩️ Отмена', callback_data: `keep:${bookingId}` }]
    ]}}
  );
}

// Перенос: одна механика для ученика и для менеджера, чтобы они не разъезжались.
async function applyNewSlot(bookingId, newSlotKey, actorChatId, how) {
  const booking = await getBooking(bookingId);
  if (!booking) return null;

  const who = how || (actorChatId && String(actorChatId) === String(booking.chatId) ? 'ученик в боте' : 'менеджер в боте');

  await addMessage(bookingId, { from: 'system', by: 'система', text: rescheduleNote(booking, newSlotKey, who) });

  // Free old slot
  if (booking.slot && booking.slot !== 'no_time') {
    await removeBookedSlot(booking.slot);
  }

  await addBookedSlot(newSlotKey);

  const [dateStr, time] = newSlotKey.split('_');
  const slotDateObj = new Date(dateStr + 'T00:00:00');
  const dayNames = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
  const monthNames = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  const newSlotDate = `${dayNames[slotDateObj.getDay()]}, ${slotDateObj.getDate()} ${monthNames[slotDateObj.getMonth()]}`;

  const updated = await updateBooking(bookingId, {
    slot: newSlotKey,
    slotMsk: time,
    slotDate: newSlotDate,
    slotLocal: localTimeString(booking, newSlotKey),
    // От этого момента крон считает защиту от автоснятия: после переноса
    // человек получает просьбу подтвердить заново и времени у него столько же,
    // сколько у только что записавшегося.
    rescheduledAt: new Date().toISOString(),
    ...LESSON_RESET,
    reminded24h: false,
    reminded1h: false,
    mailed24h: false,
    mailed1h: false,
    attendanceAskedStage: 0,
    // Урок переехал — карточка ведущей должна прийти заново перед новым временем.
    hostBriefed: false,
    // Перенос создаёт новый урок, и старые отметки к нему не относятся.
    // Человек, который не пришёл и перенёс запись, оставался с отметкой
    // «не пришёл»: он портил доходимость и получал письма реанимации,
    // хотя просто ждал следующего урока.
    attended: null,
    attendedBy: null,
    attendanceMarkedAt: null,
    attendedSent: false,
    introExpiresAt: null,
    confirmed: false,
    confirmedAt: null,
    confirmedVia: null,
    reviveStopped: true,
    reviveStopReason: 'rebooked'
  });

  if (updated) await fireSchedule(updated);

  return { booking, updated, newSlotDate };
}

function clientRescheduledText(booking, newSlotKey, newSlotDate) {
  return `Запись перенесена!\n\n` +
    `Новая дата: ${(localSlot(booking, newSlotKey) || {}).date || newSlotDate}\n` +
    `${clientTimeLine(booking, newSlotKey)}\n` +
    `Формат: Пробный урок · 30 мин · Zoom`;
}

async function handleNewSlot(chatId, bookingId, newSlotKey, callbackQueryId, messageId) {
  const result = await applyNewSlot(bookingId, newSlotKey, chatId);
  if (!result) {
    await answerCallback(callbackQueryId, 'Запись не найдена');
    return;
  }

  const { booking, updated, newSlotDate } = result;
  await answerCallback(callbackQueryId, 'Запись перенесена!');

  // Кто нажал: сам ученик или менеджер за него. Во втором случае ученик
  // обязан узнать о новом времени — иначе он придёт к старому.
  const byManager = String(chatId) !== String(booking.chatId || '');

  if (byManager) {
    await editMessage(chatId, messageId,
      `🔄 Перенесено за ученика.\n\n` + formatManagerCard(updated || booking),
      managerActionsKeyboard(bookingId)
    );

    if (booking.chatId) {
      await sendMessage(booking.chatId,
        clientRescheduledText(booking, newSlotKey, newSlotDate),
        bookingActionsKeyboard(bookingId)
      );
    }
  } else {
    await editMessage(chatId, messageId,
      clientRescheduledText(booking, newSlotKey, newSlotDate),
      bookingActionsKeyboard(bookingId)
    );
  }

  if (updated) {
    await notifyManagers(formatBookingForManager(updated, 'reschedule'));
  }
}

async function handleMgrCancel(chatId, bookingId, callbackQueryId, messageId, from) {
  const booking = await getBooking(bookingId);
  if (!booking) {
    await answerCallback(callbackQueryId, 'Запись не найдена');
    return;
  }

  // Free the slot
  if (booking.slot && booking.slot !== 'no_time') {
    await removeBookedSlot(booking.slot);
  }

  // Update booking status
  await updateBooking(bookingId, {
    status: 'cancelled',
    cancelledAt: new Date().toISOString(),
    cancelledBy: from && from.username ? '@' + from.username : 'manager',
    cancelSource: 'bot_manager'
  });

  await answerCallback(callbackQueryId, 'Запись отменена');
  await editMessage(chatId, messageId,
    `❌ Запись отменена менеджером.\n\n` +
    `Ученик: ${booking.name} (${booking.telegram || '—'})\n` +
    `Дата: ${booking.slotDate || '—'}, ${booking.slotMsk || '—'} (МСК)`
  );

  // Notify student
  if (booking.chatId) {
    await sendMessage(booking.chatId,
      `Ваша запись была отменена менеджером.\n\n` +
      `Если хотите записаться снова:\nhttps://www.sayyestoenglish.com/learn_easy`
    );
  }
}

async function handleMgrReschedule(chatId, bookingId, callbackQueryId) {
  const booking = await getBooking(bookingId);
  if (!booking) {
    await answerCallback(callbackQueryId, 'Запись не найдена');
    return;
  }

  const bookedSlots = await getBookedSlots();
  const available = generateAvailableSlots(bookedSlots);

  if (available.length === 0) {
    await answerCallback(callbackQueryId, 'Нет доступных слотов');
    return;
  }

  await answerCallback(callbackQueryId);
  // К сетке добавляем ручной ввод: договорённости бывают вне расписания.
  const keyboard = slotsKeyboard(available, bookingId);
  keyboard.reply_markup.inline_keyboard.push([{ text: '✏️ Другое время', callback_data: `mgr_time:${bookingId}` }]);

  await sendMessage(chatId,
    `Перенос записи для: ${booking.name}\n` +
    `Текущее время: ${booking.slotDate || '—'}, ${booking.slotMsk || '—'} (МСК)\n\n` +
    `Выберите новое время:`,
    keyboard
  );
}

async function handleContact(chatId, bookingId, callbackQueryId) {
  await answerCallback(callbackQueryId);

  // Store relay mode
  await kvSet(`relay:${chatId}`, bookingId);

  await sendMessage(chatId,
    'Напишите ваше сообщение, и мы передадим его менеджеру.\n\n' +
    'Менеджер ответит вам здесь, в этом чате.\n\n' +
    '<i>Чтобы выйти из режима связи, отправьте /cancel</i>'
  );
}

async function handleKeep(chatId, bookingId, callbackQueryId, messageId) {
  const booking = await getBooking(bookingId);
  await answerCallback(callbackQueryId, 'Хорошо, запись сохранена');

  if (booking) {
    await editMessage(chatId, messageId,
      formatBookingConfirmation(booking),
      bookingActionsKeyboard(bookingId)
    );
  }
}

// --- Manager /book command ---

function generateBookingId() {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  for (let i = 0; i < 8; i++) id += chars[Math.floor(Math.random() * chars.length)];
  return id;
}

async function handleBookCommand(chatId) {
  const bookedSlots = await getBookedSlots();
  const available = generateAvailableSlots(bookedSlots);

  if (available.length === 0) {
    await sendMessage(chatId, 'Нет доступных слотов для записи.');
    return;
  }

  const rows = [];
  for (let i = 0; i < available.length; i += 2) {
    const row = [{ text: available[i].label, callback_data: `book_slot:${available[i].key}` }];
    if (available[i + 1]) row.push({ text: available[i + 1].label, callback_data: `book_slot:${available[i + 1].key}` });
    rows.push(row);
  }
  rows.push([{ text: '❌ Отмена', callback_data: 'book_cancel' }]);

  await sendMessage(chatId,
    '📅 <b>Запись клиента</b>\n\nВыберите время:',
    { reply_markup: { inline_keyboard: rows } }
  );
}

async function handleBookSlot(chatId, slotKey, callbackId, messageId) {
  const [dateStr, time] = slotKey.split('_');
  const slotDateObj = new Date(dateStr + 'T00:00:00');
  const dayNames = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
  const monthNames = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  const slotDate = `${dayNames[slotDateObj.getDay()]}, ${slotDateObj.getDate()} ${monthNames[slotDateObj.getMonth()]}`;

  await kvSet(`mgr_booking:${chatId}`, JSON.stringify({ step: 'name', slot: slotKey, slotMsk: time, slotDate }), 1800);
  await answerCallback(callbackId);
  await editMessage(chatId, messageId,
    `📅 Выбрано: <b>${slotDate} в ${time} (МСК)</b>\n\nВведите имя клиента:`
  );
}

async function handleManagerBookingState(chatId, text) {
  const stateRaw = await kvGet(`mgr_booking:${chatId}`);
  if (!stateRaw) return false;

  let state;
  try { state = JSON.parse(stateRaw); } catch { return false; }

  if (state.step === 'name') {
    state.name = text;
    state.step = 'contact';
    await kvSet(`mgr_booking:${chatId}`, JSON.stringify(state), 1800);
    await sendMessage(chatId, `Имя: <b>${text}</b>\n\nВведите Telegram-ник или номер телефона клиента:`);
    return true;
  }

  if (state.step === 'contact') {
    const { name, slot, slotMsk, slotDate } = state;
    const contact = text;

    const bookedSlots = await getBookedSlots();
    if (bookedSlots.includes(slot)) {
      await kvDel(`mgr_booking:${chatId}`);
      await sendMessage(chatId, '❌ Это время уже занято. Начните заново: /book');
      return true;
    }

    await addBookedSlot(slot);

    const bookingId = generateBookingId();
    const booking = {
      id: bookingId, name, telegram: contact, email: '',
      slot, slotMsk, slotDate, slotLocal: '',
      chatId: null, status: 'confirmed',
      reminded24h: false, reminded1h: false,
      quizAnswers: {}, createdAt: new Date().toISOString()
    };

    await createBooking(booking);
    await setPendingBooking(bookingId, booking);
    await kvDel(`mgr_booking:${chatId}`);

    const botLink = makeDeepLink(bookingId);
    await sendMessage(chatId,
      `✅ <b>Клиент записан!</b>\n\n` +
      `Имя: ${name}\nКонтакт: ${contact}\n` +
      `Дата: ${slotDate}\nВремя (МСК): ${slotMsk}\n\n` +
      `Отправьте клиенту ссылку:\n${botLink}`,
      { reply_markup: { inline_keyboard: [[{ text: '🔗 Открыть ссылку', url: botLink }]] } }
    );
    return true;
  }

  return false;
}

// Менеджер отмечает, состоялся ли урок. Приход — то событие, на которое имеет смысл
// оптимизировать рекламу: запись без прихода алгоритму знать бесполезно.
// Подтверждение от самого ученика. Это первое действие, которое чего-то стоит:
// заявку оставляют между делом, а «буду» жмёт тот, кто действительно собирается прийти.
async function handleConfirmAttendance(chatId, bookingId, callbackQueryId, messageId) {
  const booking = await getBooking(bookingId);

  if (!booking) {
    await answerCallback(callbackQueryId, 'Запись не найдена');
    return;
  }

  // Человек жмёт «Буду» уже после того, как автоматика сняла его запись
  // за неподтверждённость. Раньше кнопка просто ставила отметку: статус
  // оставался «отменена», слот — свободным, и запись пропадала из «сегодня»
  // и из бота. 22.09.2026 так потерялась ученица, которая пришла на урок,
  // а школа не смогла взять с неё оплату. Подтверждение возвращает запись.
  if (booking.status === 'cancelled' && booking.attended !== true) {
    const hasSlot = booking.slot && booking.slot !== 'no_time';
    const taken = hasSlot ? (await getBookedSlots()).includes(booking.slot) : false;

    if (taken) {
      await answerCallback(callbackQueryId, 'Это время уже занято');
      await sendMessage(chatId,
        'К сожалению, это время мы уже отдали другому ученику — подтверждения не было слишком долго.\n\n' +
        'Выберите новое, это минута:\nhttps://www.sayyestoenglish.com/learn_easy?reschedule=' + bookingId
      );

      return;
    }

    await updateBooking(bookingId, {
      status: 'confirmed',
      releasedUnconfirmed: false,
      releasedAt: null,
      cancelledAt: null,
      cancelSource: null,
      restoredFrom: booking.cancelSource || (booking.releasedUnconfirmed ? 'auto_unconfirmed' : 'unknown'),
      // Та же метка, что у возврата из админки: иначе крон снимет запись снова.
      restoredAt: new Date().toISOString()
    });

    if (hasSlot) await addBookedSlot(booking.slot);

    await notifyManagers('↩️ Подтвердил(а) после снятия — запись вернули: ' +
      (booking.name || 'ученик') + ' · <code>' + bookingId + '</code>');
  }

  if (!booking.confirmed) {
    await updateBooking(bookingId, {
      confirmed: true,
      confirmedAt: new Date().toISOString()
    });

    try {
      await sendTrialConfirmed(booking);
    } catch (e) {
      console.error('CAPI confirm error:', e);
    }
  }

  await answerCallback(callbackQueryId, 'Спасибо! Ждём вас');
  await sendMessage(chatId,
    'Спасибо, ждём вас на уроке! Пришлём ссылку ещё раз за час до начала.\n\n' +
    'Если планы поменяются — перенесите запись, это нормально.'
  );
}

// Карточка после отметки: раньше оставались только имя и телефон, и код заявки
// приходилось искать через /find — а он нужен для /paid, /testintro и любого разбора.
// Код отдаём тегом <code>: в Telegram он копируется одним касанием.
function attendanceCardLine(booking) {
  const when = booking.slotDate || booking.slotMsk
    ? `\n${[booking.slotDate, booking.slotMsk].filter(Boolean).join(', ')}`
    : '';

  return `${booking.name || '—'} (${booking.telegram || booking.email || '—'})` + when
    + `\nКод: <code>${booking.id}</code>`;
}

async function handleAttendance(chatId, bookingId, attended, callbackQueryId, messageId, from) {
  const booking = await getBooking(bookingId);
  if (!booking) {
    await answerCallback(callbackQueryId, 'Запись не найдена');
    return;
  }

  // Повторное нажатие уже стоящей отметки снимает её. Без этого ошибочную
  // отметку было не убрать вообще, а она тянет за собой и доходимость в сводках,
  // и трёхсуточное окно спецпредложения.
  if (booking.attended === attended) {
    await updateBooking(bookingId, {
      attended: null,
      attendedBy: null,
      attendanceMarkedAt: null,
      introExpiresAt: null,
      // Сняли отметку — значит и «уже отправлено в рекламу» больше не верно.
      // От дублей защищает event_id, а вот повторить неудавшуюся отправку
      // без этого было невозможно вообще.
      attendedSent: false
    });

    await answerCallback(callbackQueryId, 'Отметка снята');
    await editMessage(chatId, messageId,
      '⏳ Отметка снята\n\n' + attendanceCardLine(booking)
    );

    return;
  }

  // Отметить урок состоявшимся можно только после его начала. Нажатие по будущей
  // записи уходило в Мету как StartTrial и запускало трёхсуточное окно оффера —
  // оно сгорало ещё до самого урока.
  const slotStart = slotTimestamp(booking);

  if (attended && slotStart && Date.now() < slotStart) {
    await answerCallback(callbackQueryId, 'Урок ещё не начался — отметить можно после начала');
    return;
  }

  // Отсчёт спецпредложения начинается здесь: трое суток с момента,
  // когда урок отметили состоявшимся.
  // Повторное нажатие «Пришёл» не должно молча продлевать спецпредложение,
  // а «Не пришёл» обязан его закрыть: оффер — за состоявшийся урок.
  const introPatch = attended
    ? (booking.introExpiresAt ? {} : { introExpiresAt: introDeadlineFor(booking) })
    : { introExpiresAt: null };

  // Кто нажал — раньше не сохранялось нигде, и вопрос «кто отметил?»
  // оставался без ответа.
  const markedBy = from && from.username ? '@' + from.username : (from && from.first_name) || null;

  await updateBooking(bookingId, {
    attended,
    attendanceMarkedAt: new Date().toISOString(),
    attendedBy: markedBy,
    ...introPatch
  });

  if (attended && !booking.attendedSent && booking.status !== 'cancelled') {
    try {
      const res = await sendTrialAttended({ ...booking, attended: true });
      if (res && res.ok) await updateBooking(bookingId, { attendedSent: true });
    } catch (e) {
      console.error('CAPI attended error:', e);
    }
  }

  await answerCallback(callbackQueryId, attended ? 'Отмечено: урок состоялся' : 'Отмечено: не пришёл');
  await editMessage(chatId, messageId,
    (attended ? '✅ Урок состоялся\n\n' : '🚫 Не пришёл\n\n') + attendanceCardLine(booking)
  );

  // Напоминание, а не автоотправка: формат выбирает ведущая,
  // она только что говорила с человеком.
  if (attended) {
    await sendMessage(
      chatId,
      '🎁 Спецпредложение для этого ученика активно трое суток. Отправить — кнопкой ниже.',
      { inline_keyboard: [[{ text: '💳 Ссылка на оплату', callback_data: `mgr_pay:${bookingId}` }]] }
    );
  }
}

// --- Пульт менеджера ---

// Сводка по заявкам считается по базе, а не по событиям Меты: в пикселе Lead
// дублируется браузером и сервером, поэтому как счётчик людей он не годится.
// Заявки без выбранного времени не попадают ни в /today, ни в /bookings —
// там фильтр по дате слота. Без отдельной команды они просто теряются.
async function handlePendingCommand(chatId) {
  const all = await getAllActiveBookings();
  const list = all.filter(b => !b.slot || b.slot === 'no_time');

  list.sort((a, b) => String(b.createdAt || 0).localeCompare(String(a.createdAt || 0)));
  await sendBookingCards(chatId, list, 'Ждут подбора времени');
}

// Границы суток считаем в базовом поясе расписания (UTC+3) — том же,
// в котором живёт «сегодня» у /today. Иначе вечерние заявки уезжают в соседний день.
function statsWindow(text) {
  const parts = String(text || '').trim().split(/\s+/);
  const command = parts[0].toLowerCase();
  const day = 24 * 60 * 60 * 1000;
  const shift = 3 * 60 * 60 * 1000;
  const startOfToday = Math.floor((Date.now() + shift) / day) * day - shift;

  if (command === '/stats_today') {
    return { from: startOfToday, to: Date.now(), label: 'сегодня' };
  }

  if (command === '/stats_yesterday') {
    return { from: startOfToday - day, to: startOfToday, label: 'вчера' };
  }

  const days = Math.min(Math.max(parseInt(parts[1], 10) || 7, 1), 90);
  return { from: Date.now() - days * day, to: Date.now(), label: `за ${days} дн.` };
}

// Кто из менеджеров реально получает уведомления. Без этой команды
// молчание бота у конкретного человека никак не видно со стороны.
async function handleWhoCommand(chatId) {
  const map = await getManagerChatMap();
  const lines = (await managerUsernames()).map(username => {
    const id = map[username];
    return `${id ? '✅' : '⛔️'} @${username}${id ? '' : ' — не нажал «Начать», уведомления не идут'}`;
  });

  await sendMessage(chatId,
    '<b>Кому бот шлёт уведомления</b>\n\n' + lines.join('\n') +
    '\n\nЧтобы появиться в списке, достаточно отправить боту любое сообщение.'
  );
}

async function handleStatsCommand(chatId, text) {
  const { from, to, label } = statsWindow(text);

  const keys = await kvKeys('booking:*');
  const all = [];

  // Пачкой: раньше каждая заявка стоила отдельного обращения к хранилищу.
  for (const booking of await kvMGet(keys)) {
    if (!booking) continue;
    // Архив — это заявки до запуска рекламы. Они портили доходимость
    // фальшивыми отметками «пришёл» из старого бага.
    if (booking.archived) continue;

    all.push(booking);
  }

  const hasSlot = b => b.slot && b.slot !== 'no_time';

  // Момент урока в UTC. Ключ слота записан в базовом поясе расписания (UTC+3).
  const slotTime = booking => {
    if (!hasSlot(booking)) return null;

    const [dateStr, time] = String(booking.slot).split('_');
    const [h, m] = String(time).split(':').map(Number);
    const date = new Date(`${dateStr}T00:00:00Z`);

    if (Number.isNaN(date.getTime())) return null;

    date.setTime(date.getTime() + ((h - 3) * 60 + m) * 60 * 1000);

    return date.getTime();
  };

  // Заявки считаем по дате создания, а уроки — по дате урока. Раньше всё
  // считалось по созданию, поэтому «не пришёл», отмеченный сегодня по заявке
  // позавчерашнего дня, не попадал в /stats_today вообще.
  const bookings = all.filter(b => {
    if (!b.createdAt) return false;
    const created = new Date(b.createdAt).getTime();
    return created >= from && created < to;
  });

  const lessons = all.filter(b => {
    const at = slotTime(b);
    return at !== null && at >= from && at < to;
  });

  if (!bookings.length && !lessons.length) {
    await sendMessage(chatId, `Ни заявок, ни уроков ${label} нет.`);
    return;
  }

  const gaps = [];

  for (const booking of bookings) {
    const at = slotTime(booking);

    if (at === null) continue;

    const gap = (at - new Date(booking.createdAt).getTime()) / (1000 * 60 * 60);

    if (gap > 0) gaps.push(Math.round(gap * 10) / 10);
  }

  const total = bookings.length;
  const openedBot = bookings.filter(b => b.chatId).length;
  const cancelled = bookings.filter(b => b.status === 'cancelled').length;
  const noTime = bookings.filter(b => !hasSlot(b)).length;
  const share = n => (total ? Math.round((n / total) * 100) : 0);
  const avgGap = gaps.length ? Math.round((gaps.reduce((a, b) => a + b, 0) / gaps.length) * 10) / 10 : null;

  // Тестовые отметки (/testintro) не считаются доходимостью.
  const came = lessons.filter(b => b.attended === true && !b.introTest);
  const missed = lessons.filter(b => b.attended === false);
  const waiting = lessons.filter(b => b.attended !== true && b.attended !== false && b.status !== 'cancelled');
  const paid = lessons.filter(b => b.paid);

  await sendMessage(chatId,
    `<b>Заявки ${label}</b>\n\n` +
    `Всего: ${total}\n` +
    `Открыли бота: ${openedBot} (${share(openedBot)}%)\n` +
    `Без бота: ${total - openedBot}\n` +
    `Без выбранного времени: ${noTime}\n` +
    `Отменено: ${cancelled}\n\n` +
    `<b>Уроки ${label}</b> — ${lessons.length}\n` +
    `Пришли: ${came.length}\n` +
    `Не пришли: ${missed.length}\n` +
    `Без отметки: ${waiting.length}\n` +
    `Оплатили: ${paid.length}\n\n` +
    (avgGap === null ? '' : `Средний разрыв заявка → урок: ${avgGap} ч\n`) +
    `<i>Заявки — по дате заявки, уроки — по дате урока.</i>`
  );

  // Цифра «пришли: 1» без имени бесполезна — сразу показываем, кто это и кто отметил.
  const named = list => list
    .map(b => `• ${b.name || 'без имени'} · ${b.slotMsk || '—'} · <code>${b.id}</code>${b.attendedBy ? ' · отметил(а) ' + b.attendedBy : ''}`)
    .join('\n');

  if (came.length || missed.length || waiting.length) {
    await sendMessage(chatId,
      (came.length ? `<b>Пришли</b>\n${named(came)}\n\n` : '') +
      (missed.length ? `<b>Не пришли</b>\n${named(missed)}\n\n` : '') +
      (waiting.length ? `<b>Без отметки</b>\n${named(waiting)}` : '')
    );
  }
}

// Проверка почты. Отказ провайдера раньше был виден только в логах хостинга,
// поэтому «письмо не пришло» выяснялось только жалобой клиента.
// Сухой прогон реанимации: кто в очереди, когда уйдёт следующее касание и как
// выглядит текст. Ничего не отправляет ученикам — цепочка пишет живым людям сразу
// в два канала, и посмотреть её глазами нужно до включения, а не после.
function reviveStartOf(booking, now) {
  if (booking.reviveStartAt) return new Date(booking.reviveStartAt).getTime();

  const marked = booking.attendanceMarkedAt ? new Date(booking.attendanceMarkedAt).getTime() : now;

  return (now - marked) > 24 * 60 * 60 * 1000 ? now - 24 * 60 * 60 * 1000 : marked;
}

async function handleReviveCommand(chatId, text) {
  const args = String(text || '').trim().split(/\s+/).slice(1);
  const now = Date.now();
  const enabled = process.env.REVIVE_ENABLED === '1';

  // /revive text 1|2|3 [код] — прислать себе то, что увидит ученик
  if (args[0] === 'text') {
    const step = Math.min(Math.max(Number(args[1]) || 1, 1), 3);
    const code = args[2];
    let booking = code ? await getBooking(code) : null;

    if (!booking) {
      const keys = await kvKeys('booking:*');

      for (const b of await kvMGet(keys)) {
        if (b && b.attended === false && !b.reviveStopped) { booking = b; break; }
      }
    }

    if (!booking) {
      await sendMessage(chatId, 'Не на ком показать: нет ни одной заявки с отметкой «не пришёл».');

      return;
    }

    const parts = reviveTelegram(booking, step, reviveStartOf(booking, now));

    await sendMessage(chatId, 'Так это увидит ' + (booking.name || 'ученик') +
      ' (<code>' + booking.id + '</code>), касание ' + step + ' из 3:');

    for (let i = 0; i < parts.length; i++) {
      await sendMessage(chatId, parts[i], i === parts.length - 1 ? reviveKeyboard(booking) : {});
    }

    await sendMessage(chatId, 'Письмо по этому же касанию уходит отдельно, текст развёрнутее.');

    return;
  }

  const keys = await kvKeys('booking:*');
  const rows = [];
  let stopped = 0;
  let done = 0;

  for (const b of await kvMGet(keys)) {
    if (!b || b.attended !== false || b.archived) continue;
    if (b.reviveStopped) { stopped++; continue; }
    if ((b.reviveStep || 0) >= 3) { done++; continue; }

    const step = (b.reviveStep || 0) + 1;
    const due = reviveDueAt(reviveStartOf(b, now), step);
    const channel = [b.chatId ? 'бот' : null, b.email ? 'почта' : null].filter(Boolean).join(' + ') || 'некуда';
    const when = due <= now ? 'сейчас' : new Date(due).toLocaleString('ru-RU', {
      day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow'
    });

    rows.push('• ' + (b.name || 'без имени') + ' · касание ' + step + ' · ' + when + ' · ' + channel +
      ' · <code>' + b.id + '</code>');
  }

  const head = (enabled ? '🟢 Цепочка ВКЛЮЧЕНА' : '⏸ Цепочка ВЫКЛЮЧЕНА (REVIVE_ENABLED не задан)') +
    '\n\nВ очереди: ' + rows.length + ' · остановлено: ' + stopped + ' · прошли все три: ' + done;

  await sendMessage(chatId, head + (rows.length ? '\n\n' + rows.slice(0, 40).join('\n') : '') +
    '\n\nПосмотреть текст: <code>/revive text 1</code> (или 2, 3). Можно с кодом заявки: <code>/revive text 1 код</code>.');
}

// Все оплаты одним списком: кто, что, сколько и через какую платформу.
//
// Источников два, и это важно. Записи payment:* пишет вебхук Stripe и команда
// /paid — там есть даже оплаты без кода заявки, сделанные прямо с сайта.
// Флаги в самих заявках остались от прежних оплат, до появления этих записей,
// поэтому берём и их, а дубли по коду заявки убираем.
function paymentMonthKey(iso) {
  const t = new Date(iso).getTime();

  if (Number.isNaN(t)) return '';

  return new Date(t + 3 * 60 * 60 * 1000).toISOString().slice(0, 7);
}

// Сверка с Stripe. Вебхук работает на push: если его не существовало (так было
// до 8 сентября) или доставка не прошла, оплата остаётся только в Stripe, а в боте
// её нет — и менеджер проводит её руками как «мимо кассы». Команда ходит в Stripe
// сама и подтягивает недостающее, привязывая платёж к заявке по почте.
async function handleSyncStripeCommand(chatId, text) {
  const parts = String(text || '').trim().split(/\s+/);
  const apply = parts.includes('yes');
  const days = Number(parts.find(p => /^\d+$/.test(p))) || 30;
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  let list;

  try {
    list = await stripe.paymentIntents.list({ limit: 100, created: { gte: since } });
  } catch (e) {
    await sendMessage(chatId, 'Stripe не ответил: ' + e.message);

    return;
  }

  const paid = (list.data || []).filter(pi => pi.status === 'succeeded');

  // Что уже есть в базе, сверяем по идентификатору платежа, а не по сумме:
  // две оплаты по 30 евро в один день — обычное дело.
  const known = new Set();
  const keys = await kvKeys('payment:*');

  for (const rec of await kvMGet(keys)) {
    if (rec && rec.pi) known.add(String(rec.pi));
  }

  // Отвязанные руками оплаты школы: сверка не должна тащить их обратно.
  for (const id of await skippedIds()) known.add(id);

  const bookingKeys = await kvKeys('booking:*');
  const bookings = [];

  for (const b of await kvMGet(bookingKeys)) {
    if (b && b.status !== 'cancelled') bookings.push(b);
  }

  const lines = [];
  let added = 0;
  let foreign = 0;

  for (const pi of paid) {
    if (known.has(pi.id)) continue;

    // Счета больше не выбрасываем: школа выставляет их и людям из воронки.
    // Лишнее отсекает проверка по заявке ниже — нет заявки с такой почтой,
    // значит оплата не наша. При оплате по счёту receipt_email пуст, почту
    // знают только сам счёт и карточка клиента: за ней и идём.
    const email = String(await payerEmail(pi)).trim().toLowerCase();
    let match = null;

    for (const b of bookings) {
      if (!email || String(b.email || '').trim().toLowerCase() !== email) continue;
      if (!match || String(b.createdAt || '') > String(match.createdAt || '')) match = b;
    }

    // Заявки нет — значит, платил не человек из воронки.
    if (!match) {
      foreign++;
      continue;
    }

    const when = new Date(pi.created * 1000).toLocaleString('ru-RU', {
      day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow'
    });
    const sum = Math.round(Number(pi.amount_received || pi.amount || 0) / 100) + ' ' +
      String(pi.currency || '').toUpperCase();

    lines.push('• ' + when + ' — <b>' + (match ? (match.name || 'без имени') : (email || 'без почты')) + '</b>\n  ' +
      sum + (match ? ' · заявка <code>' + match.id + '</code>' : ' · заявки не нашлось'));

    if (!apply) continue;

    await kvSet('payment:pi_' + pi.id, {
      at: new Date(pi.created * 1000).toISOString(),
      bookingId: match ? match.id : null,
      pi: pi.id,
      email,
      label: pi.description || 'Оплата в Stripe',
      amount: pi.amount_received || pi.amount || 0,
      currency: pi.currency || 'eur',
      via: 'Stripe'
    });

    // Заявка могла быть отмечена руками как «мимо кассы» — теперь она честная.
    if (match) {
      await updateBooking(match.id, {
        paid: true,
        paidAt: match.paidAt || new Date(pi.created * 1000).toISOString(),
        paidAmount: match.paidAmount || pi.amount_received || pi.amount || 0,
        paidCurrency: match.paidCurrency || pi.currency || 'eur',
        paidVia: 'stripe',
        paidPi: pi.id
      });
    }

    added++;
  }

  if (!lines.length) {
    await sendMessage(chatId, 'Сверка со Stripe за ' + days + ' дн.: расхождений нет.' +
      (foreign ? '\nПлатежей школы не из воронки: ' + foreign + ' — они сюда не идут.' : ''));

    return;
  }

  await sendMessage(chatId,
    '🔄 <b>Оплаты в Stripe, которых нет в боте</b> — за ' + days + ' дн.\n\n' +
    lines.join('\n') +
    (apply
      ? '\n\nЗаписано: ' + added + '. Проверить: /payments'
      : '\n\nЭто только показ, ничего не изменилось. Записать: <code>/syncstripe yes</code>') +
    (foreign ? '\n\nПлатежей школы не из воронки: ' + foreign + ' — пропущены.' : '')
  );
}

// Досыл Purchase в рекламу по уже отмеченной оплате.
//
// Оплаты начала сентября помечались, когда отправки Purchase из ручной отметки
// ещё не было: в базе они есть, в пикселе их нет. Для обучения это дороже, чем
// для отчётности — покупок в датасете единицы, и каждая потерянная заметна.
//
// Время события Мета принимает не старше семи дней, поэтому досыл уходит
// сегодняшним числом. Для отчётов по дням это неточно, зато идентификаторы
// клика (fbc/fbp) берутся из самой заявки — те же, что были в день клика,
// так что человека и объявление Мета узнает.
async function handleCapiCommand(chatId, text) {
  const code = String(text || '').trim().split(/\s+/)[1];

  if (!code) {
    await sendMessage(chatId,
      'Досыл покупки в рекламу: <code>/capi код</code>\n\n' +
      'Нужен, только если оплата отмечена в базе, а Purchase в пиксель не ушёл. ' +
      'Обычные оплаты уходят сами.'
    );

    return;
  }

  if (code === 'list') {
    // Сутки считаем в поясе расписания — в том же, в котором сворачиваем
    // события Меты, иначе оплата ночью уедет на день и сравнение соврёт.
    const dayOfIso = value => {
      const ms = new Date(value || 0).getTime();

      if (!ms || Number.isNaN(ms)) return '';

      return new Date(ms + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
    };

    const keys = await kvKeys('booking:*');
    const rows = [];

    for (const b of await kvMGet(keys)) {
      if (!b || !b.paid || b.archived) continue;

      rows.push({
        id: b.id,
        name: b.name || 'без имени',
        when: dayOfIso(b.paidAt),
        amount: Math.round(Number(b.paidAmount || 0) / 100),
        done: Boolean(b.capiResent),
        canMatch: Boolean(b.email || b.telegram || (b.attribution && (b.attribution.fbc || b.attribution.fbp)))
      });
    }

    rows.sort((a, b) => String(a.when).localeCompare(String(b.when)));

    if (!rows.length) {
      await sendMessage(chatId, 'Оплат в базе нет.');

      return;
    }

    // Спрашиваем у Меты, сколько Purchase она приняла в эти дни. Сравниваем
    // не по одной оплате (событие по идентификатору не запросишь), а по суткам:
    // если за день оплат больше, чем событий, значит какая-то не дошла.
    const times = rows.map(r => new Date(r.when + 'T00:00:00Z').getTime()).filter(ms => ms && !Number.isNaN(ms));
    const stats = await countEventsByDay('Purchase', Math.min(...times) - 2 * 86400000, Date.now());
    const main = stats.ok ? (stats.pixels.find(p => p.main && p.ok) || stats.pixels.find(p => p.ok)) : null;

    const paidPerDay = {};

    for (const r of rows) paidPerDay[r.when] = (paidPerDay[r.when] || 0) + 1;

    const lines = rows.map(r => {
      let mark = '❓';

      if (main) {
        const inPixel = Number((main.byDay || {})[r.when] || 0);

        mark = inPixel >= paidPerDay[r.when] ? '✅' : '⚠️';
      }

      return mark + ' <code>' + r.id + '</code> · ' + r.when + ' · ' + r.amount + ' € · ' + r.name +
        (r.canMatch ? '' : ' · нечем сматчить') +
        (r.done ? ' · досылали' : '');
    });

    const misses = main
      ? Object.keys(paidPerDay).filter(day => Number((main.byDay || {})[day] || 0) < paidPerDay[day])
      : [];

    const tail = main
      ? (misses.length
        ? '\n\n⚠️ — за этот день оплат больше, чем Purchase в пикселе. Дослать: <code>/capi код</code>'
        : '\n\n✅ Все оплаты есть в пикселе, досылать нечего.')
      : '\n\n❓ Мету спросить не удалось: ' +
        ((stats.pixels || []).map(p => p.reason).filter(Boolean)[0] || stats.reason || 'нет ответа') +
        '\nБез этого сказать, дошло событие или нет, нельзя — гадать не буду.';

    await sendMessage(chatId,
      '<b>Оплаты в базе: ' + rows.length + '</b>' +
      (main ? ' · пиксель ' + main.id : '') + '\n\n' +
      lines.join('\n') + tail
    );

    return;
  }

  const booking = await getBooking(code);

  if (!booking) {
    await sendMessage(chatId, 'Заявка не найдена: ' + code);

    return;
  }

  if (!booking.paid) {
    await sendMessage(chatId, 'По этой заявке оплаты нет. Сначала отметьте её: <code>/paid ' + code + ' сумма</code>');

    return;
  }

  if (booking.capiResent) {
    await sendMessage(chatId, 'Покупку по этой заявке уже досылали ' + booking.capiResent + '. Второй раз не шлю.');

    return;
  }

  let result = null;

  try {
    result = await sendPurchase({
      bookingId: booking.id,
      eventId: 'repur_' + booking.id,
      email: booking.email,
      phone: booking.telegram,
      value: Number(booking.paidAmount || 0) / 100,
      currency: booking.paidCurrency || 'EUR',
      contentName: booking.paidPack || 'intro',
      orderId: booking.id
    });
  } catch (e) {
    await sendMessage(chatId, 'Не отправилось: ' + e.message);

    return;
  }

  const ok = result && !result.skipped && !result.error;

  if (ok) await updateBooking(booking.id, { capiResent: new Date().toISOString() });

  await sendMessage(chatId,
    (ok ? 'Покупка ушла в рекламу' : 'Мета не приняла') + ': ' + (booking.name || code) + ' — ' +
    Math.round(Number(booking.paidAmount || 0) / 100) + ' ' + String(booking.paidCurrency || 'EUR').toUpperCase() +
    '\n' + JSON.stringify(result).slice(0, 300)
  );
}

async function handlePaymentsCommand(chatId) {
  const keys = await kvKeys('payment:*');
  const bookingKeys = await kvKeys('booking:*');

  // Четыре запроса к хранилищу вместо трёх сотен. Раньше читалась каждая оплата,
  // каждая заявка, да ещё и отдельный getBooking на каждую строку ради имени.
  const payments = await kvMGet(keys);
  const bookings = await kvMGet(bookingKeys);
  const byId = new Map();

  for (const b of bookings) if (b && b.id) byId.set(b.id, b);

  let rows = [];
  const seen = new Set();

  for (const p of payments) {
    if (!p || !p.at) continue;

    let name = '';

    if (p.bookingId) {
      const b = byId.get(p.bookingId);

      if (b) name = b.name || '';
      seen.add(p.bookingId);
    }

    rows.push({
      at: p.at,
      name: name || p.email || 'без имени',
      label: p.label || 'пакет',
      amount: Number(p.amount || 0),
      currency: String(p.currency || 'eur').toUpperCase(),
      via: p.via || 'Stripe',
      bookingId: p.bookingId || null
    });
  }

  for (const b of bookings) {
    if (!b || !b.paid || !b.paidAt) continue;
    if (seen.has(b.id)) continue;

    rows.push({
      at: b.paidAt,
      name: b.name || b.email || 'без имени',
      label: b.paidPack || 'пакет',
      amount: Number(b.paidAmount || 0),
      currency: String(b.paidCurrency || 'eur').toUpperCase(),
      via: b.paidVia === 'manual' ? 'Мимо кассы' : 'Stripe',
      bookingId: b.id
    });
  }

  // Одна и та же оплата может лежать дважды: менеджер отметил её руками, а потом
  // дошло событие Stripe. Прямая запись главнее — иначе оплата попадала и в список,
  // и в сумму месяца дважды. Ручную в этом случае просто не показываем.
  const byBooking = new Map();

  for (const row of rows) {
    if (!row.bookingId) continue;

    const kept = byBooking.get(row.bookingId);

    if (!kept || (kept.via === 'Мимо кассы' && row.via !== 'Мимо кассы')) {
      byBooking.set(row.bookingId, row);
    }
  }

  rows = rows.filter(row => !row.bookingId || byBooking.get(row.bookingId) === row);

  if (!rows.length) {
    await sendMessage(chatId, 'Оплат пока нет.');

    return;
  }

  rows.sort((a, b) => String(b.at).localeCompare(String(a.at)));

  const thisMonth = paymentMonthKey(new Date().toISOString());
  const totals = {};
  let monthCount = 0;

  for (const r of rows) {
    if (paymentMonthKey(r.at) !== thisMonth) continue;

    totals[r.currency] = (totals[r.currency] || 0) + r.amount;
    monthCount++;
  }

  const lines = rows.slice(0, 40).map(r => {
    const when = new Date(r.at).toLocaleString('ru-RU', {
      day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow'
    });

    return '• ' + when + ' — <b>' + r.name + '</b>\n  ' + r.label + ' · ' +
      Math.round(r.amount / 100) + ' ' + r.currency + ' · ' + r.via +
      (r.bookingId ? ' · <code>' + r.bookingId + '</code>' : ' · без заявки');
  });

  const sum = Object.keys(totals).map(c => Math.round(totals[c] / 100) + ' ' + c).join(', ') || '0';
  // Прямые оплаты ценнее ручных: их видно в Stripe и по ним работает вся аналитика.
  const direct = rows.filter(row => row.via !== 'Мимо кассы').length;

  await sendMessage(chatId,
    '💰 <b>Оплаты</b> — всего ' + rows.length + '\n\n' +
    lines.join('\n') +
    (rows.length > 40 ? '\n\n…показаны последние 40.' : '') +
    '\n\n<b>За текущий месяц: ' + sum + '</b> (' + monthCount + ' шт.)' +
    '\nПрямых через Stripe: ' + direct + ' из ' + rows.length + '.'
  );
}

// Оплата мимо Stripe — переводом или наличными. Без этой команды такая покупка
// не попадала ни в карточку, ни в сводку, ни в рекламу, а Purchase — единственное событие,
// по которому Мета может учиться на деньгах, а не на заявках.
async function handlePaidCommand(chatId, text) {
  const args = String(text || '').trim().split(/\s+/).slice(1);
  const code = args[0];
  const amount = Number(String(args[1] || '').replace(',', '.'));
  const pack = args[2] || null;

  if (!code || !amount) {
    await sendMessage(chatId,
      'Как пользоваться: <code>/paid код сумма</code>\n\n' +
      'Например: <code>/paid tfl1mrpg 30</code> — отметить оплату 30 € мимо Stripe.\n' +
      'Третьим аргументом можно указать пакет: <code>/paid код 30 INTRO_IND</code>.\n\n' +
      'Покупка попадёт в карточку, в сводку и в рекламу как Purchase.'
    );

    return;
  }

  const booking = await getBooking(code);

  if (!booking) {
    await sendMessage(chatId, 'Заявка не найдена: ' + code);

    return;
  }

  // Два Purchase по одной оплате исказят обучение сильнее, чем отсутствие одного.
  if (booking.paid) {
    await sendMessage(chatId, 'По этой заявке оплата уже отмечена: ' + (booking.paidPack || 'пакет') + '. Повторно в рекламу не шлю.');

    return;
  }

  const isIntro = !pack || String(pack).toUpperCase().indexOf('INTRO') === 0;

  await updateBooking(booking.id, {
    paid: true,
    paidAt: new Date().toISOString(),
    paidPack: pack || 'INTRO_MANUAL',
    paidAmount: Math.round(amount * 100),
    paidCurrency: 'EUR',
    paidVia: 'manual',
    ...(isIntro ? { introPaid: true } : {})
  });

  try {
    await kvSet('payment:manual_' + booking.id + '_' + Date.now(), {
      at: new Date().toISOString(),
      bookingId: booking.id,
      email: booking.email || '',
      label: pack || 'INTRO_MANUAL',
      amount: Math.round(amount * 100),
      currency: 'eur',
      via: 'Мимо кассы'
    });
  } catch (e) {
    console.error('Payment record error:', e);
  }

  let capi = null;

  try {
    capi = await sendPurchase({
      eventId: 'pur_' + booking.id,
      email: booking.email,
      phone: booking.telegram,
      value: amount,
      currency: 'EUR',
      contentName: pack || 'intro_manual',
      orderId: booking.id
    });
  } catch (e) {
    console.error('CAPI purchase error:', e);
  }

  await notifyManagers('💰 Оплата вне Stripe: ' + (booking.name || 'ученик') + ' — ' + amount + ' €' + (pack ? ' (' + pack + ')' : '') + '.');

  await sendMessage(chatId, 'Отмечено. Purchase в рекламу: ' + (capi && capi.ok ? 'отправлен' : 'не ушёл, смотрите /api/health/meta') + '.');
}

// «Напишу позже» в реанимационной цепочке. Это не отказ, а просьба не давить:
// цепочка останавливается, человек остаётся в базе для касания через пару месяцев.
async function handleReviveLater(chatId, bookingId, callbackQueryId, messageId) {
  const booking = await getBooking(bookingId);

  if (booking) {
    await updateBooking(bookingId, {
      reviveStopped: true,
      reviveStopReason: 'later',
      reviveStoppedAt: new Date().toISOString()
    });
  }

  await answerCallback(callbackQueryId, 'Хорошо, не буду беспокоить');
  await editMessage(chatId, messageId,
    'Поняла, спасибо, что ответили. Напишу через пару месяцев, раньше беспокоить не буду.\n\n' +
    'Если понадобимся раньше, я на связи 🙂'
  );

  if (booking) {
    await notifyManagers('⏸ Просил(а) не беспокоить: ' + (booking.name || 'ученик') +
      ' · <code>' + booking.id + '</code>. Реанимация остановлена, вернуться через 2 месяца.');
  }
}

// Возврат записей, снятых автоматикой. Само правило выключено 1 сентября,
// но снять двух живых учеников оно успело — команда возвращает и запись, и слот.
async function handleRestoreCommand(chatId, text) {
  const args = String(text || '').trim().split(/\s+/).slice(1);

  // /restore код — вернуть ровно одного человека. Так нужно чаще всего:
  // автоматика сняла нескольких, а вернуть просят одного. Без кода команда
  // работает как раньше — возвращает всех снятых за период.
  if (args[0] && /^[a-z0-9]{4,16}$/.test(args[0]) && args[0] !== 'yes') {
    const result = await restoreBooking(args[0], 'бот');

    await sendMessage(chatId, (result.ok ? '↩️ ' : '⚠️ ') + (result.ok ? result.message : result.error));

    return;
  }

  const apply = args[0] === 'yes';
  const hours = Number(args[apply ? 1 : 0]) || 48;
  const since = Date.now() - hours * 60 * 60 * 1000;
  const keys = await kvKeys('booking:*');
  const found = [];

  for (const b of await kvMGet(keys)) {
    if (!b || !b.releasedUnconfirmed) continue;
    if (b.releasedAt && new Date(b.releasedAt).getTime() < since) continue;

    found.push(b);
  }

  if (!found.length) {
    await sendMessage(chatId, 'Автоматика ничего не снимала за последние ' + hours + ' ч.');
    return;
  }

  if (!apply) {
    await sendMessage(chatId,
      'Снято автоматикой за ' + hours + ' ч: ' + found.length + '\n\n' +
      found.map(b => '• ' + (b.name || 'без имени') + ' · ' + (b.slotDate || '') + ' ' + (b.slotMsk || '') + ' · <code>' + b.id + '</code>').join('\n') +
      '\n\nВернуть: <code>/restore yes</code>'
    );
    return;
  }

  const taken = await getBookedSlots();
  const skipped = [];
  let restored = 0;

  for (const b of found) {
    const hasSlot = b.slot && b.slot !== 'no_time';

    if (hasSlot && taken.includes(b.slot)) {
      skipped.push(b);
      continue;
    }

    await updateBooking(b.id, {
      status: 'confirmed',
      releasedUnconfirmed: false,
      releasedAt: null,
      cancelledAt: null,
      cancelSource: null,
      restoredFrom: b.cancelSource || 'auto_unconfirmed',
      restoredAt: new Date().toISOString()
    });

    if (hasSlot) await addBookedSlot(b.slot);

    if (b.chatId) {
      await sendMessage(
        b.chatId,
        'Ваше время снова за вами — мы освободили его по ошибке, извините.\n\n' + clientWhen(b),
        bookingActionsKeyboard(b.id, b)
      );
    }

    restored++;
  }

  if (restored) {
    await notifyManagers('↩️ Возвращено записей, снятых автоматикой: ' + restored + '. Слоты снова заняты.');
  }

  await sendMessage(chatId,
    'Возвращено записей: ' + restored +
    (skipped.length
      ? '\n\nСлот уже занят другим учеником, вернуть не удалось:\n' + skipped.map(b => '• ' + (b.name || '—') + ' · <code>' + b.id + '</code>').join('\n')
      : '')
  );
}

// Проверка спецпредложения на будущей записи. Кнопка «Пришёл» до начала урока
// теперь не работает, а тестировать оплату надо заранее — поэтому отдельная
// команда: она открывает окно на трое суток, но НЕ шлёт StartTrial в рекламу
// и помечает заявку тестовой, чтобы та не попала в доходимость.
async function handleTestIntroCommand(chatId, text) {
  const args = String(text || '').trim().split(/\s+/).slice(1);
  const off = args[0] === 'off';
  const code = off ? args[1] : args[0];

  if (!code) {
    await sendMessage(chatId,
      'Как пользоваться:\n' +
      '<code>/testintro код</code> — открыть спецпредложение по заявке на трое суток\n' +
      '<code>/testintro off код</code> — снять тестовую отметку\n\n' +
      'В рекламу ничего не уходит, в статистику доходимости заявка не попадает.'
    );
    return;
  }

  const booking = await getBooking(code);

  if (!booking) {
    await sendMessage(chatId, 'Заявка не найдена: ' + code);
    return;
  }

  if (off) {
    await updateBooking(booking.id, { attended: null, introExpiresAt: null, introTest: false });
    await sendMessage(chatId, '🧪 Тестовая отметка снята: ' + code);
    return;
  }

  await updateBooking(booking.id, {
    attended: true,
    introExpiresAt: nextIntroExpiry(),
    introTest: true
  });

  const fresh = await getBooking(booking.id);
  const menu = await introMenu(fresh);

  await sendMessage(
    chatId,
    '🧪 Тест спецпредложения: ' + (fresh.name || '—') + ' (' + code + ').' + menu.note +
    '\n\nStartTrial в рекламу не отправлен. Снять: <code>/testintro off ' + code + '</code>',
    menu.rows.length ? { inline_keyboard: menu.rows } : {}
  );
}

async function handleTestMailCommand(chatId, text) {
  const args = String(text || '').trim().split(/\s+/).slice(1);
  const provider = mailProvider();

  if (!provider) {
    await sendMessage(chatId, 'Отправка писем выключена: ни один ключ провайдера не задан.');
    return;
  }

  if (!args.length) {
    await sendMessage(chatId,
      'Как пользоваться:\n' +
      '<code>/testmail код</code> — отправить то же самое письмо по настоящей заявке\n' +
      '<code>/testmail код почта</code> — то же, но на ваш адрес\n' +
      '<code>/testmail почта</code> — упрощённая проба'
    );
    return;
  }

  // Главный режим: берём НАСТОЯЩУЮ заявку и шлём то же письмо, что ушло бы клиенту.
  // Искусственная проба не доказывала ничего: тема и тело строятся из полей заявки.
  const booking = await getBooking(args[0]);

  if (booking) {
    const override = args[1] && args[1].includes('@') ? args[1] : null;
    const target = override || booking.email;

    if (!target) {
      await sendMessage(chatId, 'У этой заявки нет почты — поэтому письмо и не уходило.');
      return;
    }

    const res = await sendBookingConfirmation({ ...booking, email: target });

    await sendMessage(chatId,
      (res && res.ok ? 'Письмо по заявке отправлено.' : 'Письмо НЕ ушло.') + '\n' +
      `Заявка: ${booking.name || '—'}, код ${booking.id}\n` +
      `Почта в заявке: ${booking.email || 'нет'}\n` +
      `Куда отправляли: ${target}\n` +
      `Провайдер: ${provider}\n` +
      `Код ответа: ${(res && res.status) || '—'}\n` +
      `Ошибка: ${(res && (res.error || res.skipped)) || 'нет'}`
    );
    return;
  }

  const to = args.find(a => a.includes('@'));

  if (!to) {
    await sendMessage(chatId, 'Заявка с таким кодом не найдена. Пришлите код заявки или адрес почты.');
    return;
  }

  const day = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const res = await sendBookingConfirmation({
    id: 'testmail',
    name: 'Проверка почты',
    email: to,
    slot: `${day}_12:00`,
    slotDate: 'завтра',
    slotMsk: '12:00'
  });

  await sendMessage(chatId,
    (res && res.ok ? 'Пробное письмо отправлено.' : 'Письмо НЕ ушло.') + '\n' +
    `Это упрощённая проба, не равная боевому письму. Для точной проверки: /testmail код_заявки\n` +
    `Провайдер: ${provider}, код ответа: ${(res && res.status) || '—'}`
  );
}

// Расчистка расписания по географии: кампания на СНГ остановлена, но её записи
// продолжают занимать слоты и время ведущей. Снимаем неподтверждённые из тех стран,
// куда она вела. Записи не удаляем — отменяем и освобождаем слот.
const CLEAN_COUNTRIES = ['Казахстан', 'Друг'];

// Момент урока в UTC. Ключ слота записан в базовом поясе расписания (UTC+3).
function slotTimestamp(booking) {
  if (!booking.slot || booking.slot === 'no_time') return null;

  const [dateStr, time] = String(booking.slot).split('_');
  const [h, m] = String(time).split(':').map(Number);
  const at = new Date(`${dateStr}T00:00:00Z`);

  if (Number.isNaN(at.getTime())) return null;

  at.setTime(at.getTime() + ((h - 3) * 60 + m) * 60 * 1000);

  return at.getTime();
}

function isCleanupCountry(booking) {
  const answers = booking.quizAnswers || {};
  const country = String(answers['Страна'] || '');

  return CLEAN_COUNTRIES.some(part => country.includes(part));
}

async function handleCleanSlotsCommand(chatId, text) {
  const apply = String(text || '').trim().split(/\s+/)[1] === 'yes';
  const all = await getAllActiveBookings();
  const now = Date.now();

  const list = all.filter(booking => {
    if (booking.confirmed) return false;
    if (booking.status === 'cancelled') return false;
    if (!booking.slot || booking.slot === 'no_time') return false;
    if (!isCleanupCountry(booking)) return false;

    const [dateStr, time] = String(booking.slot).split('_');
    const [h, m] = String(time).split(':').map(Number);
    const at = new Date(`${dateStr}T00:00:00Z`);

    if (Number.isNaN(at.getTime())) return false;

    at.setTime(at.getTime() + ((h - 3) * 60 + m) * 60 * 1000);

    return at.getTime() > now;
  });

  if (!list.length) {
    await sendMessage(chatId, 'Нечего снимать: неподтверждённых записей из этих стран нет.');
    return;
  }

  const lines = list.slice(0, 30).map(booking =>
    `• ${booking.name || 'без имени'} · ${booking.slotDate || ''} ${booking.slotMsk || ''} · ${(booking.quizAnswers || {})['Страна'] || '—'}`
  );

  if (!apply) {
    // Главный вопрос перед чисткой — сколько живого останется, а не сколько снимем.
    const doomed = new Set(list.map(b => b.id));
    const staying = all.filter(booking => {
      if (doomed.has(booking.id)) return false;
      if (booking.status === 'cancelled') return false;
      if (!booking.slot || booking.slot === 'no_time') return false;

      const at = slotTimestamp(booking);

      return at !== null && at > now;
    });

    const stayingConfirmed = staying.filter(b => b.confirmed).length;
    const noTime = all.filter(b => b.status !== 'cancelled' && (!b.slot || b.slot === 'no_time')).length;

    await sendMessage(chatId,
      `<b>Снимем записей: ${list.length}</b>\nНеподтверждённые, страна — Казахстан/Армения/Грузия или «Другая».\n\n` +
      lines.join('\n') +
      (list.length > 30 ? `\n… и ещё ${list.length - 30}` : '') +
      `\n\n<b>Останется будущих уроков: ${staying.length}</b>, из них подтверждено ${stayingConfirmed}.` +
      `\nЗаявок без выбранного времени: ${noTime}.` +
      '\n\nСлоты освободятся, ученикам уйдёт сообщение со ссылкой записаться заново.\nПрименить: /cleanslots yes'
    );
    return;
  }

  let done = 0;

  for (const booking of list) {
    try {
      await removeBookedSlot(booking.slot);
      await updateBooking(booking.id, {
        status: 'cancelled',
        releasedByManager: true,
        releasedAt: new Date().toISOString(),
        cancelledAt: new Date().toISOString(),
        cancelSource: 'cleanslots'
      });

      if (booking.chatId) {
        await sendMessage(
          booking.chatId,
          'Мы не получили подтверждения, что вы будете на уроке, и освободили ваше время.\n\n' +
          'Если планы в силе — выберите новое время: https://www.sayyestoenglish.com/learn_easy'
        );
      }

      done++;
    } catch (e) {
      console.error('Clean slots error:', booking.id, e);
    }
  }

  await sendMessage(chatId, `Снято записей: ${done}. Слоты свободны.`);
}

// Разовая расчистка расписания: просим подтвердить всех, кто записан вперёд.
// Записи набирались до того, как на воронке появилась цена, и заняли неделю вперёд.
async function handleConfirmAllCommand(chatId) {
  const all = await getAllActiveBookings();
  const now = Date.now();

  const list = all.filter(booking => {
    if (!booking.chatId || booking.confirmed) return false;
    if (!booking.slot || booking.slot === 'no_time') return false;

    const [dateStr, time] = String(booking.slot).split('_');
    const [h, m] = String(time).split(':').map(Number);
    const at = new Date(`${dateStr}T00:00:00Z`);

    if (Number.isNaN(at.getTime())) return false;

    at.setTime(at.getTime() + ((h - 3) * 60 + m) * 60 * 1000);

    return at.getTime() > now;
  });

  if (!list.length) {
    await sendMessage(chatId, 'Все будущие записи уже подтверждены или без чата с ботом.');
    return;
  }

  let sent = 0;

  for (const booking of list) {
    try {
      await sendMessage(
        booking.chatId,
        `Здравствуйте! Подтвердите, пожалуйста, что будете на пробном уроке ${booking.slotDate || ''} в ${booking.slotLocal || booking.slotMsk || ''}.\n\n` +
        'Преподаватель готовится к каждому уроку лично, поэтому неподтверждённые времена мы освобождаем заранее.',
        bookingActionsKeyboard(booking.id, booking)
      );
      sent++;
    } catch (e) {
      console.error('Confirm sweep error:', booking.id, e);
    }
  }

  await sendMessage(chatId, `Просьба подтвердить отправлена: ${sent} из ${list.length}.\nНеподтверждённую запись снимаем, только если менеджер написал ученику по списку «не подтвердили» и тот 2 дневных часа молчит, не раньше чем за 12 ч до урока.`);
}

// Расписание живёт в UTC+3, поэтому и «сегодня» считаем в нём:
// иначе вечерние уроки уезжают на другую дату.
function scheduleDayKey(daysAhead) {
  const shifted = new Date(Date.now() + 3 * 60 * 60 * 1000 + (daysAhead || 0) * 24 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

async function sendBookingCards(chatId, bookings, title) {
  if (!bookings.length) {
    await sendMessage(chatId, `${title}: пусто.`);
    return;
  }

  // Шапка со статусами: без неё приходилось глазами перебирать все карточки,
  // чтобы понять, по кому отметки уже стоят.
  const came = bookings.filter(b => b.attended === true).length;
  const missed = bookings.filter(b => b.attended === false).length;
  const waiting = bookings.length - came - missed;
  const parts = [];

  const confirmed = bookings.filter(b => b.confirmed).length;

  if (confirmed) parts.push(`🙋 подтвердили: ${confirmed}`);
  if (came) parts.push(`✅ пришли: ${came}`);
  if (missed) parts.push(`🚫 не пришли: ${missed}`);
  if (waiting) parts.push(`⏳ без отметки: ${waiting}`);

  await sendMessage(chatId,
    `<b>${title}</b> — ${bookings.length}` +
    (parts.length ? `\n${parts.join(' · ')}` : '')
  );

  for (const booking of bookings.slice(0, 20)) {
    await sendMessage(chatId, formatManagerCard(booking), managerActionsKeyboard(booking.id, booking));
  }

  if (bookings.length > 20) {
    await sendMessage(chatId, `Показал первые 20 из ${bookings.length}.`);
  }
}

function bySlot(a, b) {
  return String(a.slot || '').localeCompare(String(b.slot || ''));
}

async function handleTodayCommand(chatId) {
  const today = scheduleDayKey(0);
  const all = await getAllActiveBookings();
  const list = all.filter(b => String(b.slot || '').slice(0, 10) === today).sort(bySlot);

  // Неотмеченные — наверх: это то, с чем нужно что-то делать.
  list.sort((a, b) => Number(a.attended !== undefined && a.attended !== null) - Number(b.attended !== undefined && b.attended !== null));

  await sendBookingCards(chatId, list, 'Уроки сегодня');
}

async function handleBookingsCommand(chatId) {
  const from = scheduleDayKey(0);
  const to = scheduleDayKey(7);
  const all = await getAllActiveBookings();
  const list = all.filter(b => {
    const day = String(b.slot || '').slice(0, 10);
    return day >= from && day <= to;
  }).sort(bySlot);
  await sendBookingCards(chatId, list, 'Записи на ближайшую неделю');
}

// Поиск идёт по всем записям, включая отменённые: менеджеру часто нужна именно та,
// которую отменили по ошибке.
async function handleFindCommand(chatId, query) {
  const needle = String(query || '').trim().toLowerCase();

  if (needle.length < 2) {
    await sendMessage(chatId, 'Что искать? Например: /find оля или /find fkpvscvn');
    return;
  }

  const keys = await kvKeys('booking:*');
  const found = [];

  for (const booking of await kvMGet(keys)) {
    if (!booking) continue;

    const haystack = [booking.id, booking.name, booking.telegram, booking.phone, booking.email]
      .filter(Boolean).join(' ').toLowerCase();

    if (haystack.includes(needle)) found.push(booking);
  }

  await sendBookingCards(chatId, found.sort(bySlot), `Найдено по «${needle}»`);
}

// Ссылка на оплату с кодом записи. Без кода оплата искалась по совпадению почты
// и терялась, если человек платил с другого адреса.
// Прайс для меню тянется из Stripe — того же источника, что и страница оплаты.
// Жёсткий список в боте разъехался бы с прайсом при первом же изменении цен.
async function loadPriceGroups() {
  const products = await getProducts({ limit: 100, active: true });
  const groups = [];

  for (const product of products) {
    let group = groups.find(item => item.id === product.group_id);

    if (!group) {
      group = { id: product.group_id, name: product.name, items: [] };
      groups.push(group);
    }

    group.items.push(product);
  }

  return groups;
}

function priceLabel(product) {
  return `${product.description} — ${Math.round(product.price / 100)} €`;
}

// Шаг 1: формат. Пакетов полтора десятка, в одну клавиатуру они не лезут,
// поэтому сначала формат, потом пакет внутри него.
async function handleMgrPayLink(chatId, bookingId, callbackQueryId) {
  const booking = await getBooking(bookingId);

  if (!booking) {
    await answerCallback(callbackQueryId, 'Запись не найдена');
    return;
  }

  // Нет чата с ботом — не отказ, а другой канал: ссылку отправим на почту.
  if (!booking.chatId && !booking.email) {
    await answerCallback(callbackQueryId, 'У ученика нет ни чата с ботом, ни почты');
    return;
  }

  if (booking.status === 'cancelled') {
    await answerCallback(callbackQueryId, 'Запись отменена');
    return;
  }

  let groups;

  try {
    groups = await loadPriceGroups();
  } catch (e) {
    console.error('Price list error:', e);
    await answerCallback(callbackQueryId, 'Прайс недоступен, попробуйте ещё раз');
    return;
  }

  const intro = await introMenu(booking);

  await answerCallback(callbackQueryId);
  await sendMessage(
    chatId,
    `💳 <b>Что оплачивает ученик</b>\n${booking.name || 'Ученик'}, код <code>${booking.id}</code>${intro.note}\n\nВыберите формат:`,
    {
      inline_keyboard: intro.rows.concat(groups.map(group => [{
        text: group.name,
        callback_data: `mgr_payg:${bookingId}:${group.id}`
      }]))
    }
  );
}

// Шаг 2: пакет внутри формата.
async function handleMgrPayGroup(chatId, bookingId, groupId, callbackQueryId) {
  let groups;

  try {
    groups = await loadPriceGroups();
  } catch (e) {
    console.error('Price list error:', e);
    await answerCallback(callbackQueryId, 'Прайс недоступен, попробуйте ещё раз');
    return;
  }

  const group = groups.find(item => item.id === groupId);

  if (!group) {
    await answerCallback(callbackQueryId, 'Формат не найден');
    return;
  }

  await answerCallback(callbackQueryId);
  await sendMessage(
    chatId,
    `💳 <b>${group.name}</b>\n\nВыберите пакет:`,
    {
      inline_keyboard: group.items
        .map(product => [{
          text: priceLabel(product),
          callback_data: `mgr_payp:${bookingId}:${product.external_id}`
        }])
        .concat([[{ text: '‹ Назад к форматам', callback_data: `mgr_pay:${bookingId}` }]])
    }
  );
}

// Шаг 3: ссылка ученику. В ней и код записи, и выбранный пакет:
// клиенту остаётся ввести почту и заплатить.
async function handleMgrPaySend(chatId, bookingId, packId, callbackQueryId) {
  const booking = await getBooking(bookingId);

  if (!booking) {
    await answerCallback(callbackQueryId, 'Запись не найдена');
    return;
  }

  // Раньше отсутствие чата с ботом читалось как «запись не найдена», и человеку
  // без телеграма отправить ссылку было нельзя вообще. Теперь запасной канал — почта.
  if (!booking.chatId && !booking.email) {
    await answerCallback(callbackQueryId, 'Некуда отправить: нет ни телеграма, ни почты');
    return;
  }

  if (booking.status === 'cancelled') {
    await answerCallback(callbackQueryId, 'Запись отменена');
    return;
  }

  let product = null;

  try {
    const groups = await loadPriceGroups();

    for (const group of groups) {
      const found = group.items.find(item => item.external_id === packId);
      if (found) product = found;
    }
  } catch (e) {
    console.error('Price list error:', e);
  }

  if (!product) {
    await answerCallback(callbackQueryId, 'Пакет не найден');
    return;
  }

  const link = `https://www.sayyestoenglish.com/?b=${encodeURIComponent(booking.id)}&p=${encodeURIComponent(product.external_id)}`;
  const price = `${Math.round(product.price / 100)} €`;

  if (!booking.chatId) {
    await answerCallback(callbackQueryId);
    await sendIntroOfferEmail(booking, link, product.name + ' · ' + product.description, null);
    await sendMessage(chatId, 'Ссылка отправлена письмом: ' + (booking.name || 'ученик') + ' — ' + product.name + ', ' + price + '.');
    return;
  }

  await answerCallback(callbackQueryId);
  await sendMessage(
    booking.chatId,
    '💳 <b>Оплата обучения</b>\n\n' +
    `${product.name} · ${product.description}\nСтоимость: <b>${price}</b>\n\n` +
    `<a href="${link}">Перейти к оплате</a>\n\n` +
    'Пакет уже выбран — на странице нужно только указать почту и оплатить. После оплаты менеджер подберёт группу или преподавателя.'
  );

  await sendMessage(chatId, `Ссылка отправлена: ${booking.name || 'ученик'} — ${product.name} · ${product.description}, ${price}.`);
  await updateBooking(booking.id, { payLinkSentAt: new Date().toISOString(), lastManualPayLinkAt: new Date().toISOString() });
}

// Дедлайн для менеджера: базовый пояс расписания, тот же, в котором работает /today.
function introDeadlineText(value) {
  return new Date(value).toLocaleString('ru-RU', {
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Moscow'
  });
}

// Спецпредложение показываем только после отметки «Пришёл»: это оффер
// за состоявшийся урок, а не за запись.
async function introMenu(booking) {
  if (!booking.attended) return { rows: [], note: '' };

  let items = [];

  try {
    items = await getIntroProducts();
  } catch (e) {
    console.error('Intro products error:', e);
    return { rows: [], note: '' };
  }

  if (!items.length) return { rows: [], note: '' };

  const rows = items.map(item => [{
    text: `🎁 ${item.name} — ${Math.round(item.price / 100)} €`,
    callback_data: `mgr_payi:${booking.id}:${item.external_id}`
  }]);

  const expiry = introExpiry(booking);
  const note = booking.introPaid
    ? '\n\n🎁 Спецпредложение уже оплачено.'
    : booking.introNoExpiry
      ? '\n\n🎁 Ссылка на спецпредложение отправлена без срока, действует до оплаты.'
      : introActive(booking)
        ? `\n\n🎁 Спецпредложение действует до ${introDeadlineText(expiry)}.`
        : '\n\n🎁 Трое суток прошли. Можно отправить ссылку ещё раз: она будет без срока, купить пакет можно один раз.';

  return { rows, note };
}

// Интро-оффер: цена и срок. Отправка запускает отсчёт заново, поэтому этой же
// кнопкой менеджер продлевает предложение, если человек не успел.
async function handleMgrPayIntro(chatId, bookingId, packId, callbackQueryId) {
  const booking = await getBooking(bookingId);

  if (!booking) {
    await answerCallback(callbackQueryId, 'Запись не найдена');
    return;
  }

  // Раньше отсутствие чата с ботом читалось как «запись не найдена», и человеку
  // без телеграма отправить ссылку было нельзя вообще. Теперь запасной канал — почта.
  if (!booking.chatId && !booking.email) {
    await answerCallback(callbackQueryId, 'Некуда отправить: нет ни телеграма, ни почты');
    return;
  }

  // Кнопка живёт в переписке вечно: старое сообщение можно нажать через неделю.
  if (booking.status === 'cancelled') {
    await answerCallback(callbackQueryId, 'Запись отменена');
    return;
  }

  if (!booking.attended) {
    await answerCallback(callbackQueryId, 'Сначала отметьте «Пришёл»');
    return;
  }

  if (booking.introPaid) {
    await answerCallback(callbackQueryId, 'Спецпредложение уже оплачено');
    return;
  }

  const product = await getIntroProduct(packId);

  if (!product) {
    await answerCallback(callbackQueryId, 'Спецпредложение недоступно');
    return;
  }

  if (await introUsedByPerson(booking)) {
    await answerCallback(callbackQueryId, 'Этот человек уже покупал спецпредложение');
    return;
  }

  // Внутри трёх суток срок прежний; после них ссылка бессрочная (05.11.2026).
  // Отсчёт заново не начинается: продления оффера нет.
  const patch = introSendPatch(booking);
  const noExpiry = Boolean(patch.introNoExpiry || booking.introNoExpiry);
  const expiresAt = noExpiry ? null : (introExpiry(booking) || new Date(nextIntroExpiry())).toISOString();

  await updateBooking(bookingId, {
    ...patch,
    ...(expiresAt ? { introExpiresAt: expiresAt } : {}),
    introPack: product.external_id,
    introSentAt: new Date().toISOString(),
    payLinkSentAt: new Date().toISOString(),
    lastManualPayLinkAt: new Date().toISOString()
  });

  const untilText = noExpiry ? 'Без срока, до оплаты.' : 'Действует до ' + introDeadlineText(expiresAt) + '.';

  const link = `https://www.sayyestoenglish.com/?b=${encodeURIComponent(booking.id)}&p=${encodeURIComponent(product.external_id)}`;
  const price = `${Math.round(product.price / 100)} €`;

  if (!booking.chatId) {
    await answerCallback(callbackQueryId);
    await sendIntroOfferEmail(booking, link, product.name + ' · ' + product.description, noExpiry ? null : introDeadlineText(expiresAt));
    await sendMessage(chatId, '🎁 Спецпредложение отправлено письмом: ' + (booking.name || 'ученик') + ' — ' + product.name + ', ' + price + '.\n' + untilText);
    return;
  }

  await answerCallback(callbackQueryId);
  await sendMessage(
    booking.chatId,
    '🎁 <b>Специальное предложение после пробного урока</b>\n\n' +
    `${product.name}\n${product.description}\nЦена: <b>${price}</b>\n\n` +
    `<a href="${link}">Перейти к оплате</a>\n\n` +
    (noExpiry ? '' : 'Предложение действует трое суток. ') +
    'Заполнять ничего не нужно — чек придёт на почту, которую вы указали при записи.'
  );

  await sendMessage(
    chatId,
    `🎁 Спецпредложение отправлено: ${booking.name || 'ученик'} — ${product.name}, ${price}.\n${untilText}`
  );
}

// Ученик не вышел на урок вовремя (04.11.2026, макет согласован Димой).
// Ведущая жмёт кнопку в брифе: ученику уходит «мы уже в Zoom и ждём вас»,
// ведущей подтверждение с кнопками отметки. Через 10 минут крон напомнит ведущей
// отметить приход, если отметки так и нет. «Не пришёл» ведущая ставит сама:
// с этой отметки запускается реанимационная цепочка.
function mskTime(ms) {
  return new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' });
}

async function handleMgrLate(chatId, bookingId, callbackQueryId, from) {
  const booking = await getBooking(bookingId);

  if (!booking) {
    await answerCallback(callbackQueryId, 'Запись не найдена');
    return;
  }

  if (booking.status === 'cancelled') {
    await answerCallback(callbackQueryId, 'Запись отменена');
    return;
  }

  if (booking.attended === true || booking.attended === false) {
    await answerCallback(callbackQueryId, 'Отметка уже стоит');
    return;
  }

  const start = slotTimestamp(booking);
  const now = Date.now();

  if (!start || now < start) {
    await answerCallback(callbackQueryId, 'Урок ещё не начался');
    return;
  }

  if (now > start + 30 * 60 * 1000) {
    await answerCallback(callbackQueryId, 'Прошло больше 30 минут после начала урока');
    return;
  }

  // Напоминание по прошлому времени урока (до переноса) не считается.
  if (booking.lateNudgedAt && !(booking.rescheduledAt && booking.rescheduledAt > booking.lateNudgedAt)) {
    await answerCallback(callbackQueryId, 'Уже отправлено в ' + mskTime(new Date(booking.lateNudgedAt).getTime()));
    return;
  }

  let channel = '';
  let bot = null;
  let mailOk = null;

  // 02.12.2026: раньше «отправлено» писалось без проверки ответа Telegram (Малика e5amnclz).
  if (booking.chatId) {
    bot = await botTouch(booking, formatLateNudge(booking), lateNudgeKeyboard(booking.id));
    if (bot.ok) channel = 'Telegram';
  }

  if (!channel && booking.email) {
    const mail = await sendLateNudgeEmail(booking);

    mailOk = Boolean(mail && mail.ok);
    if (mailOk) channel = bot ? 'почта, Telegram не доставил: ' + bot.error : 'почта';
  }

  await logTouch(booking.id, '«Не вышел, напомнить» от ' + (from && from.username ? '@' + from.username : 'ведущего'), bot, mailOk, bot && bot.ok ? formatLateNudge(booking) : '');

  if (!channel) {
    const why = bot && !bot.ok ? 'Telegram не доставил (' + bot.error + ')' + (booking.email ? ', письмо тоже не ушло' : ', почты нет') : 'нет ни чата с ботом, ни рабочей почты';

    await answerCallback(callbackQueryId, 'Не доставлено: ' + why.slice(0, 150));
    await sendMessage(chatId, '⚠️ Напоминание ' + String(booking.name || 'ученику').trim().split(' ')[0] + ' НЕ доставлено: ' + why + '. Напишите ученику сами.');
    return;
  }

  await updateBooking(booking.id, {
    lateNudgedAt: new Date(now).toISOString(),
    lateNudgedBy: from && from.username ? '@' + from.username : null,
    lateNudgeChat: String(chatId),
    lateFollowupSent: false
  });

  await answerCallback(callbackQueryId, 'Напоминание отправлено');

  const name = String(booking.name || 'ученику').trim().split(' ')[0];

  await sendMessage(chatId,
    `⏰ Напоминание отправлено ${name} в ${mskTime(now)} (${channel}).\n` +
    `Если не подключится до ${mskTime(now + 10 * 60 * 1000)}, отметьте «Не пришёл»: запустится реанимационная цепочка.`,
    attendanceKeyboard(booking.id)
  );
}

// Ведущий урока (17.11.2026, решение Димы): ведущие (Роман, Анастасия, право «Ведущий»
// в «Доступах») берут уроки себе сами. Нажатие на свою кнопку снимает с урока.
// Кнопка обновляется в том сообщении, где её нажали: в карточке урока и в напоминании.
async function handleHostPick(chatId, messageId, message, bookingId, callbackQueryId, from, buttonSlot) {
  const username = from && from.username ? String(from.username).toLowerCase() : '';

  if (!username || !(await isHost(username))) {
    const names = (await hostUsernames()).map(u => '@' + u).join(', ');

    await answerCallback(callbackQueryId, 'Ведущие берут уроки себе сами (' + names + ')');
    return;
  }

  const booking = await getBooking(bookingId);

  if (!booking || !booking.slot || booking.slot === 'no_time') {
    await answerCallback(callbackQueryId, 'У записи нет времени урока');
    return;
  }

  if (booking.status === 'cancelled') {
    await answerCallback(callbackQueryId, 'Запись отменена');
    if (message) message.__hostData = 'host:' + bookingId + (buttonSlot ? ':' + buttonSlot : '');
    await markHostButton(chatId, messageId, message, '❌ отменена');
    return;
  }

  // Кнопка из сообщения, отправленного до переноса: урок уже в другое время.
  // У кнопок до 17.11.2026 времени в данных нет: сверяем со временем в подписи.
  const pressedData = 'host:' + bookingId + (buttonSlot ? ':' + buttonSlot : '');
  const pressed = message && message.reply_markup && message.reply_markup.inline_keyboard
    ? message.reply_markup.inline_keyboard.flat().find(b => b.callback_data === pressedData) : null;
  const labelTime = pressed ? (String(pressed.text).match(/\b(\d{1,2}:\d{2})\b/) || [])[1] : null;
  const slotTime = String(booking.slot).split('_')[1];
  const staleOld = !buttonSlot && labelTime && labelTime.padStart(5, '0') !== slotTime;

  if (message) message.__hostData = pressedData;

  if ((buttonSlot && buttonSlot !== booking.slot) || staleOld) {
    const [d, t] = String(booking.slot).split('_');

    await answerCallback(callbackQueryId, 'Урок перенесён на ' + d.slice(8) + '.' + d.slice(5, 7) + ' ' + t + ' МСК. Возьмите его из карточки урока');
    await markHostButton(chatId, messageId, message, '📅 перенесён на ' + d.slice(8) + '.' + d.slice(5, 7) + ' ' + t);
    return;
  }

  let patch;
  let note;

  if (booking.hostUsername === username) {
    patch = { hostUsername: null, hostName: null, hostAssignedAt: null };
    note = 'Вы сняты с урока';
  } else if (booking.hostUsername) {
    await answerCallback(callbackQueryId, 'Урок уже ведёт ' + hostLabel(booking));
    return;
  } else {
    const profile = (await getProfiles()).find(p => p.username === username);

    patch = { hostUsername: username, hostName: (profile && profile.name) || null, hostAssignedAt: new Date().toISOString() };
    note = 'Урок ваш: ' + (booking.slotDate || '') + ' ' + (booking.slotMsk || '') + ' МСК';
  }

  const updated = await updateBooking(booking.id, patch) || { ...booking, ...patch };

  await answerCallback(callbackQueryId, note);

  // Подменяем кнопку этого урока в сообщении, остальные кнопки не трогаем.
  const markup = message && message.reply_markup;

  if (markup && Array.isArray(markup.inline_keyboard)) {
    const isCard = markup.inline_keyboard.some(row => row.some(b => String(b.callback_data || '').startsWith('attended:')));
    const rows = markup.inline_keyboard.map(row => row.map(b => {
      if (!String(b.callback_data || '').startsWith('host:' + booking.id)) return b;
      if (isCard) return hostButton(updated, booking.id);

      return { text: hostListLabel(updated), callback_data: hostCallback(updated) };
    }));

    await editReplyMarkup(chatId, messageId, { inline_keyboard: rows });
  }
}

// Устаревшая кнопка ведущего: дописываем к ней, что с уроком, и больше не даём нажать по старому времени.
async function markHostButton(chatId, messageId, message, note) {
  const markup = message && message.reply_markup;
  const data = message && message.__hostData;

  if (!markup || !Array.isArray(markup.inline_keyboard) || !data) return;

  const rows = markup.inline_keyboard.map(row => row.map(b => {
    if (!String(b.callback_data || '').startsWith('host:') || b.callback_data !== data) return b;

    return { text: String(b.text).replace(/^(🙋|✅) /, '').split(' · ')[0] + ' · ' + note, callback_data: 'noop' };
  }));

  await editReplyMarkup(chatId, messageId, { inline_keyboard: rows });
}

async function handleMgrWrite(chatId, bookingId, callbackQueryId) {
  const booking = await getBooking(bookingId);

  if (!booking) {
    await answerCallback(callbackQueryId, 'Запись не найдена');
    return;
  }

  if (!booking.chatId) {
    await answerCallback(callbackQueryId, 'У ученика нет чата с ботом');
    return;
  }

  await answerCallback(callbackQueryId);
  await kvSet(`mgr_reply:${chatId}`, String(booking.chatId), 86400);
  // 09.12.2026: здесь не обновлялся mgr_last, и ответ уходил нужному ученику, а в переписку
  // админки записывался в карточку того, кому менеджер отвечал до этого (Виктория писала
  // qgamwzfh, а сообщение легло к 7tnde2w4). Кому пишем и куда записываем - всегда одна запись.
  await kvSet(`mgr_last:${chatId}`, String(booking.id), 86400);
  // Ответ из личной карточки, а не из группы: отметку в группу не ставим.
  await kvDel(`mgr_from_group:${chatId}`);
  await sendMessage(chatId,
    `Пишите сообщение — отправлю его ученику ${booking.name || ''}.\n` +
    '/done — закончить диалог.'
  );
}

// Менеджеру нужно ставить и время вне сетки: договорённости бывают любые.
async function handleMgrManualTimeAsk(chatId, bookingId, callbackQueryId) {
  const booking = await getBooking(bookingId);

  if (!booking) {
    await answerCallback(callbackQueryId, 'Запись не найдена');
    return;
  }

  await answerCallback(callbackQueryId);
  await kvSet(`mgr_time:${chatId}`, bookingId, 3600);
  await sendMessage(chatId,
    `Новое время для: ${booking.name || '—'}\n` +
    `Сейчас: ${booking.slotDate || '—'}, ${booking.slotMsk || '—'} (МСК)\n\n` +
    'Пришлите дату и время: 03.09 15:30 — можно любое, вне сетки.\n' +
    '/cancel — выйти.'
  );
}

// Принимаем «03.09 15:30», «3.9.2026 15:30» и «2026-09-03 15:30».
function parseManualSlot(input) {
  const value = String(input || '').trim();

  let m = value.match(/^(\d{4})-(\d{2})-(\d{2})[ T]+(\d{1,2})[:.](\d{2})$/);
  if (m) return buildSlotKey(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));

  m = value.match(/^(\d{1,2})[.\/](\d{1,2})(?:[.\/](\d{2,4}))?\s+(\d{1,2})[:.](\d{2})$/);
  if (!m) return null;

  const day = Number(m[1]);
  const month = Number(m[2]);
  let year = m[3] ? Number(m[3]) : new Date().getFullYear();
  if (year < 100) year += 2000;

  const key = buildSlotKey(year, month, day, Number(m[4]), Number(m[5]));
  if (!key) return null;

  // Год не назвали, а дата уже прошла — значит имели в виду следующий год.
  if (!m[3] && new Date(`${key.slice(0, 10)}T00:00:00Z`).getTime() < Date.now() - 24 * 60 * 60 * 1000) {
    return buildSlotKey(year + 1, month, day, Number(m[4]), Number(m[5]));
  }

  return key;
}

function buildSlotKey(year, month, day, hour, minute) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59) return null;

  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;

  const pad = n => String(n).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}_${pad(hour)}:${pad(minute)}`;
}

async function handleManagerManualTime(chatId, text) {
  const bookingId = await kvGet(`mgr_time:${chatId}`);
  if (!bookingId) return false;

  if (text === '/cancel' || text === '/done') {
    await kvDel(`mgr_time:${chatId}`);
    await sendMessage(chatId, 'Перенос отменён.');
    return true;
  }

  const slotKey = parseManualSlot(text);

  if (!slotKey) {
    await sendMessage(chatId,
      'Не разобрал время. Формат: 03.09 15:30 или 2026-09-03 15:30.\n' +
      '/cancel — выйти.'
    );
    return true;
  }

  await kvDel(`mgr_time:${chatId}`);
  const result = await applyNewSlot(bookingId, slotKey, chatId, 'менеджер в боте, другое время');

  if (!result) {
    await sendMessage(chatId, 'Запись не найдена.');
    return true;
  }

  const { booking, updated, newSlotDate } = result;

  await sendMessage(chatId,
    `🔄 Перенесено за ученика.\n\n` + formatManagerCard(updated || booking),
    managerActionsKeyboard(bookingId)
  );

  if (booking.chatId) {
    await sendMessage(booking.chatId,
      clientRescheduledText(booking, slotKey, newSlotDate),
      bookingActionsKeyboard(bookingId)
    );
  }

  if (updated) {
    await notifyManagers(formatBookingForManager(updated, 'reschedule'));
  }

  return true;
}

// --- Relay messages ---

async function handleRelayFromUser(chatId, message) {
  let relayBookingId = await kvGet(`relay:${chatId}`);

  // 20.11.2026: ученик отвечал прямо на сообщение бота (оффер, извинение, «ответьте на это
  // сообщение»), не нажимая «Связаться с менеджером», и получал меню «Что хотите сделать?»,
  // а менеджеры его ответ не видели. Теперь любой текст ученика с записью уходит в группу.
  if (!relayBookingId && !(message.text && message.text.trim().startsWith('/'))) {
    const own = await getUserBooking(chatId);

    if (own) {
      relayBookingId = own;
      await kvSet(`relay:${chatId}`, own);
    }
  }

  if (!relayBookingId) return false;

  const booking = await getBooking(relayBookingId);
  const managerChatIds = await getManagerChatIds();

  // Пишем сообщение в переписку заявки — в админке оно видно в карточке,
  // а не только в общем чате, где оно теряется за полчаса.
  if (message.text) await addMessage(relayBookingId, { from: 'student', text: message.text });

  // Человек ответил — реанимационная цепочка дальше идти не должна:
  // дальше работает менеджер, а автоматическое «вы не пришли» поверх живого диалога
  // выглядит как безразличие.
  if (booking && booking.attended === false && !booking.reviveStopped) {
    await updateBooking(booking.id, { reviveStopped: true, reviveStopReason: 'replied' });
  }

  if (!managerChatIds.length) {
    await sendMessage(chatId, 'Напишите менеджеру напрямую: @sayesstephanie');
    return true;
  }

  // Forward message to manager with context
  const header = `Сообщение от ${booking?.name || 'ученика'} (${booking?.telegram || ''}):\n` +
    `Запись: ${booking?.slotDate || '—'}, ${booking?.slotMsk || '—'} МСК\n` +
    `────────────────`;

  // Ответить может любой менеджер, но кнопкой: без неё он писал ответ прямо в чат,
  // а бот не знал, кому его передавать, и отвечал подсказкой про карточку.
  const replyKeyboard = relayBookingId
    ? { inline_keyboard: [[{ text: '✍️ Ответить ученику', callback_data: `mgr_write:${relayBookingId}` }]] }
    : undefined;

  // Есть привязанная группа «вопросы клиентов» - сообщение уходит только туда,
  // отвечают кнопкой «Ответить ученику». Не дошло (бота удалили из группы) -
  // по-старому в личные чаты менеджеров, чтобы вопрос не потерялся.
  let clientsChat = await kvGet(CLIENTS_CHAT_KEY);

  if (clientsChat) {
    const deliver = async target => {
      if (message.text) return sendMessage(target, `${header}\n\n${message.text}`, replyKeyboard);
      await forwardMessage(target, chatId, message.message_id);
      return sendMessage(target, header, replyKeyboard);
    };
    let sent = await deliver(clientsChat);

    // 06.11.2026: группу превратили в супергруппу (добавили участника), у неё новый id.
    // Telegram сообщает его в ошибке - запоминаем и отправляем туда же ещё раз.
    const migrated = sent && sent.parameters && sent.parameters.migrate_to_chat_id;

    if (migrated) {
      clientsChat = String(migrated);
      await kvSet(CLIENTS_CHAT_KEY, clientsChat);
      sent = await deliver(clientsChat);
    }

    if (sent && sent.ok) {
      await sendMessage(chatId,
        'Сообщение отправлено менеджеру. Ожидайте ответа.\n\n' +
        '<i>Отправьте /done чтобы закончить диалог</i>'
      );
      return true;
    }

    console.error('Clients group send failed, falling back to managers:', sent);
  }

  for (const managerChatId of managerChatIds) {
    if (message.text) {
      await sendMessage(managerChatId, `${header}\n\n${message.text}`, replyKeyboard);
    } else {
      // Forward non-text messages directly
      await forwardMessage(managerChatId, chatId, message.message_id);
      await sendMessage(managerChatId, header);
    }

    // Store mapping for manager reply
    await kvSet(`mgr_reply:${managerChatId}`, String(chatId), 86400);
    // Отдельно помним, чьё это обращение: ключ выше может быть сброшен командой
    // /done, и тогда ответ менеджера было бы некуда девать.
    if (relayBookingId) await kvSet(`mgr_last:${managerChatId}`, String(relayBookingId), 86400);
  }

  await sendMessage(chatId,
    'Сообщение отправлено менеджеру. Ожидайте ответа.\n\n' +
    '<i>Отправьте /done чтобы закончить диалог</i>'
  );
  return true;
}

async function handleRelayFromManager(managerChatId, message) {
  // Check if manager is replying to a user
  const targetChatId = await kvGet(`mgr_reply:${managerChatId}`);
  if (!targetChatId) return false;

  // Команда — это команда, а не сообщение ученику. Иначе ученик получал
  // «Ответ менеджера: /today» со всем содержимым чужой карточки.
  if (message.text && message.text.trim().startsWith('/')) return false;

  // Ответ менеджера тоже попадает в переписку заявки: карточка должна показывать
  // диалог целиком, а не половину.
  let lastBooking = await kvGet('mgr_last:' + managerChatId);

  // Страховка: в переписку пишем, только если запись действительно этого ученика.
  // Не совпало - ищем запись по его чату, иначе не пишем никуда, но не в чужую карточку.
  if (lastBooking) {
    const lb = await getBooking(lastBooking);

    if (!lb || String(lb.chatId) !== String(targetChatId)) lastBooking = (await getUserBooking(targetChatId)) || null;
  } else {
    lastBooking = (await getUserBooking(targetChatId)) || null;
  }

  if (lastBooking && message.text) {
    await addMessage(lastBooking, {
      from: 'manager',
      text: message.text,
      by: message.from && message.from.username ? '@' + message.from.username : null
    });
  }

  if (message.text) {
    await sendMessage(targetChatId, `Ответ менеджера:\n\n${message.text}`);
  } else {
    await forwardMessage(targetChatId, managerChatId, message.message_id);
  }

  await sendMessage(managerChatId, 'Ответ отправлен ученику.');

  // Если вопрос пришёл через группу, отмечаем там, что ответ ушёл: остальные
  // видят, что вопрос закрыт, и не отвечают второй раз.
  const fromGroup = await kvGet('mgr_from_group:' + managerChatId);

  if (fromGroup) {
    const who = message.from && message.from.username ? '@' + message.from.username : 'менеджер';
    const lastB = lastBooking ? await getBooking(lastBooking) : null;

    // 11.11.2026 (Дима): в группе виден и сам ответ, а не только факт отправки.
    const body = message.text
      ? '\n\n' + String(message.text).slice(0, 1500).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      : '\n\n(вложение)';

    await sendMessage(fromGroup, `✅ Ответ отправлен: ${who} → ${(lastB && lastB.name) || 'ученику'}` + body);
  }

  return true;
}

// --- Группа «вопросы клиентов» (05.11.2026) ---
const CLIENTS_CHAT_KEY = 'clients_chat_id';

async function handleGroupMessage(chat, text, from) {
  const command = text.trim().split(/[\s@]/)[0].toLowerCase();
  const username = from && from.username ? from.username.toLowerCase() : '';

  if (command !== '/clients_here' && command !== '/clients_off') return;

  if (!username || !(await superUsernames()).includes(username)) {
    await sendMessage(chat.id, 'Привязать группу может только супер-админ.');
    return;
  }

  if (command === '/clients_here') {
    await kvSet(CLIENTS_CHAT_KEY, String(chat.id));
    await sendMessage(chat.id,
      'Сообщения учеников теперь приходят сюда.\n\n' +
      'Ответить: кнопка «✍️ Ответить ученику» под сообщением, бот попросит текст в личке.\n' +
      'Вернуть сообщения в личные чаты: /clients_off'
    );
  } else {
    await kvDel(CLIENTS_CHAT_KEY);
    await sendMessage(chat.id, 'Сообщения учеников снова приходят в личные чаты менеджеров.');
  }
}

// «Ответить ученику» нажали в группе: диалог ведём в личке нажавшего,
// иначе при двух одновременных ответах бот не поймёт, чей текст кому.
async function handleMgrWriteFromGroup(groupChatId, bookingId, callbackQueryId, from) {
  const username = from && from.username;

  if (!(await isBotManager(username))) {
    await answerCallback(callbackQueryId, 'Отвечать могут только менеджеры школы');
    return;
  }

  const booking = await getBooking(bookingId);

  if (!booking || !booking.chatId) {
    await answerCallback(callbackQueryId, booking ? 'У ученика нет чата с ботом' : 'Запись не найдена');
    return;
  }

  const personal = String(from.id);
  const res = await sendMessage(personal,
    `Пишите ответ для ${booking.name || 'ученика'}, отправлю его ученику.\n/done — закончить диалог.`
  );

  if (!res || !res.ok) {
    await answerCallback(callbackQueryId, 'Сначала откройте бота в личке и нажмите «Начать»');
    return;
  }

  await kvSet(`mgr_reply:${personal}`, String(booking.chatId), 86400);
  await kvSet(`mgr_last:${personal}`, String(booking.id), 86400);
  await kvSet(`mgr_from_group:${personal}`, String(groupChatId), 86400);
  await answerCallback(callbackQueryId, 'Напишите ответ боту в личку');

  // Из списка «не подтвердили» (contactList.js): «пишет @…» появляется в самом списке.
  if (booking.contactList) await claimContact(booking, username);
  else await sendMessage(groupChatId, `✍️ @${username} отвечает ${booking.name || 'ученику'}`);
}

// --- Main webhook handler ---

export async function POST(request) {
  try {
    // Optional: verify webhook secret
    if (WEBHOOK_SECRET) {
      const secret = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
      if (secret !== WEBHOOK_SECRET) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
    }

    const update = await request.json();

    // Handle callback queries (inline keyboard buttons)
    if (update.callback_query) {
      const { id: callbackId, data, message, from } = update.callback_query;
      const chatId = message.chat.id;
      const messageId = message.message_id;

      const [action, ...params] = data.split(':');
      const bookingId = params[0];

      switch (action) {
        case 'revive_later':
          await handleReviveLater(chatId, bookingId, callbackId, messageId);
          break;
        case 'cancel':
          await handleCancel(chatId, bookingId, callbackId);
          break;
        case 'confirm_cancel':
          await handleConfirmCancel(chatId, bookingId, callbackId, messageId);
          break;
        case 'reschedule':
          await handleReschedule(chatId, bookingId, callbackId);
          break;
        case 'newslot':
          const newSlot = params.slice(1).join(':'); // rejoin in case time has ':'
          await handleNewSlot(chatId, bookingId, newSlot, callbackId, messageId);
          break;
        case 'book_slot':
          const bookSlotKey = params.join(':'); // rejoin for colon in time
          await handleBookSlot(chatId, bookSlotKey, callbackId, messageId);
          break;
        case 'book_cancel':
          await answerCallback(callbackId, 'Отменено');
          await editMessage(chatId, messageId, 'Запись клиента отменена.');
          break;
        case 'mgr_cancel':
          await handleMgrCancel(chatId, bookingId, callbackId, messageId, from);
          break;
        case 'mgr_time':
          await handleMgrManualTimeAsk(chatId, bookingId, callbackId);
          break;
        case 'mgr_pay':
          await handleMgrPayLink(chatId, bookingId, callbackId);
          break;
        case 'mgr_payg':
          await handleMgrPayGroup(chatId, bookingId, params[1], callbackId);
          break;
        case 'mgr_payp':
          await handleMgrPaySend(chatId, bookingId, params[1], callbackId);
          break;
        case 'mgr_payi':
          await handleMgrPayIntro(chatId, bookingId, params[1], callbackId);
          break;
        // «📨 Подтвердить всем» в списке «не подтвердили» (11.12.2026).
        case 'clist_ask': {
          const username = from && from.username;

          if (!(await isBotManager(username))) {
            await answerCallback(callbackId, 'Отправлять могут только менеджеры школы');
            break;
          }

          const r = await askConfirmList(params.join(':'), '@' + username);

          await answerCallback(callbackId, r.ok
            ? 'Отправлено: ' + (r.bot + r.email) + (r.morning ? ', утром уйдёт: ' + r.morning : '') + (r.failed ? ', не ушло: ' + r.failed : '')
            : r.error);
          break;
        }
        case 'mgr_write':
          if (message.chat.type !== 'private') {
            await handleMgrWriteFromGroup(chatId, bookingId, callbackId, from);
          } else {
            await handleMgrWrite(chatId, bookingId, callbackId);
          }
          break;
        // Цепочка после пробного (06.11.2026): запуск, выбор имени, стоп, ответ клиента кнопкой.
        case 'offstart': {
          const profiles = (await getProfiles()).filter(p => p.name);

          if (!profiles.length) {
            await answerCallback(callbackId, 'Заполните «Имя для клиентов» в разделе «Доступы»');
            break;
          }

          await answerCallback(callbackId);
          await sendMessage(chatId, '🎁 От чьего имени отправить оффер?', {
            reply_markup: { inline_keyboard: profiles.map(p => [{ text: p.name, callback_data: `offgo:${bookingId}:${p.username}` }]) }
          });
          break;
        }
        case 'offgo': {
          const r = await launchOffer(bookingId, params[1], (from && from.username) || 'manager');

          await answerCallback(callbackId, r.ok ? 'Запущено' : r.error);
          await sendMessage(chatId, r.ok ? r.message : '⚠️ ' + r.error);
          break;
        }
        case 'offstop': {
          const r = await stopOffer(bookingId, (from && from.username) || 'manager');

          await answerCallback(callbackId, r.ok ? r.message : r.error);
          break;
        }
        case 'offr': {
          const b = await saveOfferReason(bookingId, params[1]);

          await answerCallback(callbackId, b ? 'Спасибо!' : 'Не получилось сохранить');
          if (b) {
            await sendMessage(chatId, 'Спасибо, что ответили! Если захотите вернуться к обучению, просто напишите сюда 🙂');
            await notifyManagers('🎁 Причина после оффера: ' + (b.name || 'ученик') + ' — ' + OFFER_REASONS[params[1]]);
          }
          break;
        }
        case 'mgr_offresch': {
          const r = await offerReschedule(bookingId, (from && from.username) || 'manager');

          await answerCallback(callbackId, r.ok ? 'Отправлено' : r.error);
          if (r.ok) await sendMessage(chatId, r.message);
          break;
        }
        case 'mgr_late':
          await handleMgrLate(chatId, bookingId, callbackId, from);
          break;
        case 'noop':
          await answerCallback(callbackId, 'Неактуально');
          break;
        case 'host':
          await handleHostPick(chatId, messageId, message, bookingId, callbackId, from, params.slice(1).join(':'));
          break;
        case 'mgr_reschedule':
          await handleMgrReschedule(chatId, bookingId, callbackId);
          break;
        case 'contact':
          await handleContact(chatId, bookingId, callbackId);
          break;
        case 'keep':
          await handleKeep(chatId, bookingId, callbackId, messageId);
          break;
        case 'confirm':
          await handleConfirmAttendance(chatId, bookingId, callbackId, messageId);
          break;
        case 'attended':
          await handleAttendance(chatId, bookingId, true, callbackId, messageId, from);
          break;
        case 'noshow':
          await handleAttendance(chatId, bookingId, false, callbackId, messageId, from);
          break;
        case 'pricing':
          await answerCallback(callbackId);
          await sendMessage(chatId,
            `💰 <b>Стоимость обучения SAY YES!</b>\n\n` +
            `<b>Онлайн-группы:</b> (8 занятий × 1,5 ч/мес)\n` +
            `• 1 мес — 140 EUR\n` +
            `• 3 мес — 370 EUR\n` +
            `• 6 мес — 650 EUR\n\n` +
            `<b>Пакеты с русскоязычным преподавателем</b> (1 занятие = 50 мин)\n` +
            `• 10 занятий — 210 EUR\n` +
            `• 20 занятий — 380 EUR\n` +
            `• 40 занятий — 690 EUR\n` +
            `• 60 занятий — 920 EUR\n\n` +
            `<b>Пакеты с носителем / спец-курс</b> (1 занятие = 50 мин)\n` +
            `• 10 занятий — 255 EUR\n` +
            `• 20 занятий — 460 EUR\n` +
            `• 40 занятий — 850 EUR\n` +
            `• 60 занятий — 1 150 EUR`,
            bookingId ? bookingActionsKeyboard(bookingId) : {}
          );
          break;
        default:
          await answerCallback(callbackId);
      }
      return NextResponse.json({ ok: true });
    }

    // Handle messages
    if (update.message) {
      const { chat, text, from } = update.message;
      const chatId = chat.id;
      const username = from?.username;

      // Групповые чаты (05.11.2026: группа «вопросы клиентов»). Обрабатываем раньше
      // всего остального: иначе сообщение из группы записало бы её id как личный чат
      // менеджера (user_chat), и уведомления ушли бы в группу, а не человеку.
      if (chat.type !== 'private') {
        // Группа стала супергруппой: переносим привязку на новый id.
        const newId = update.message.migrate_to_chat_id;
        const oldId = update.message.migrate_from_chat_id;
        const bound = await kvGet(CLIENTS_CHAT_KEY);

        if (newId && bound === String(chatId)) await kvSet(CLIENTS_CHAT_KEY, String(newId));
        if (oldId && bound === String(oldId)) await kvSet(CLIENTS_CHAT_KEY, String(chatId));

        await handleGroupMessage(chat, text || '', from);
        return NextResponse.json({ ok: true });
      }

      // Save username→chatId mapping for daily summaries
      if (username) {
        await kvSet(`user_chat:${username.toLowerCase()}`, String(chatId));
      }

      // Command: /book (manager only)
      if (text === '/book') {
        if (await isManagerChat(chatId)) {
          await handleBookCommand(chatId);
          return NextResponse.json({ ok: true });
        }
      }

      // Пульт менеджера: список записей, поиск и ручной ввод времени.
      if (await isManagerChat(chatId)) {
        if (await handleManagerManualTime(chatId, text || '')) {
          return NextResponse.json({ ok: true });
        }

        if (text === '/today') {
          await handleTodayCommand(chatId);
          return NextResponse.json({ ok: true });
        }

        if (text === '/bookings') {
          await handleBookingsCommand(chatId);
          return NextResponse.json({ ok: true });
        }

        if (text === '/who') {
          await handleWhoCommand(chatId);
          return NextResponse.json({ ok: true });
        }

        if (text === '/pending') {
          await handlePendingCommand(chatId);
          return NextResponse.json({ ok: true });
        }

        if (text && text.startsWith('/stats')) {
          await handleStatsCommand(chatId, text);
          return NextResponse.json({ ok: true });
        }

        if (text && text.startsWith('/cleanup')) {
          await handleCleanupCommand(chatId, text);
          return NextResponse.json({ ok: true });
        }

        if (text === '/confirmall') {
          await handleConfirmAllCommand(chatId);
          return NextResponse.json({ ok: true });
        }

        if (text && text.startsWith('/cleanslots')) {
          await handleCleanSlotsCommand(chatId, text);
          return NextResponse.json({ ok: true });
        }

        if (text && text.startsWith('/testmail')) {
          await handleTestMailCommand(chatId, text);
          return NextResponse.json({ ok: true });
        }

        if (text && text.startsWith('/testintro')) {
          await handleTestIntroCommand(chatId, text);
          return NextResponse.json({ ok: true });
        }

        if (text && text.startsWith('/restore')) {
          await handleRestoreCommand(chatId, text);
          return NextResponse.json({ ok: true });
        }

        if (text && text.startsWith('/revive')) {
          await handleReviveCommand(chatId, text);
          return NextResponse.json({ ok: true });
        }

        if (text && text.startsWith('/syncstripe')) {
          await handleSyncStripeCommand(chatId, text);
          return NextResponse.json({ ok: true });
        }

        if (text && text.startsWith('/capi')) {
          await handleCapiCommand(chatId, text);
          return NextResponse.json({ ok: true });
        }

        if (text && text.startsWith('/payments')) {
          await handlePaymentsCommand(chatId);
          return NextResponse.json({ ok: true });
        }

        if (text && text.startsWith('/paid')) {
          await handlePaidCommand(chatId, text);
          return NextResponse.json({ ok: true });
        }

        if (text && text.startsWith('/find')) {
          await handleFindCommand(chatId, text.slice(5));
          return NextResponse.json({ ok: true });
        }

        if (text === '/help') {
          await sendMessage(chatId,
            '<b>Команды менеджера</b>\n' +
            '/today — уроки на сегодня\n' +
            '/bookings — записи на ближайшую неделю\n' +
            '/find запрос — поиск по имени, телефону, почте или коду\n' +
            '/stats — сводка по заявкам за 7 дней, /stats 30 — за месяц\n' +
            '/stats_today и /stats_yesterday — за сегодня и за вчера\n' +
            '/pending — заявки без выбранного времени\n' +
            '/who — кто из менеджеров получает уведомления\n' +
            '/book — записать ученика самому\n\n' +
            'На каждой карточке: перенести, отменить, отметить приход и написать ученику.'
          );
          return NextResponse.json({ ok: true });
        }
      }

      // Command: /start
      if (text?.startsWith('/start')) {
        const args = text.split(' ')[1]; // deep link parameter
        await handleStart(chatId, username, args);
        return NextResponse.json({ ok: true });
      }

      // Command: /done or /cancel (exit relay mode)
      if (text === '/done' || text === '/cancel') {
        // У менеджера свой режим переписки. Раньше /done его не закрывал, а сама
        // команда уезжала ученику текстом «Ответ менеджера: /done».
        const mgrTarget = await kvGet(`mgr_reply:${chatId}`);

        if (mgrTarget) {
          await kvDel(`mgr_reply:${chatId}`);
          await sendMessage(chatId, 'Режим переписки с учеником закрыт.');
          return NextResponse.json({ ok: true });
        }

        const relayActive = await kvGet(`relay:${chatId}`);
        if (relayActive) {
          await kvDel(`relay:${chatId}`);
          const bookingId = await getUserBooking(chatId);
          if (bookingId) {
            const booking = await getBooking(bookingId);
            if (booking && booking.status === 'confirmed') {
              await sendMessage(chatId,
                'Диалог с менеджером завершён.\n\nВаша запись:',
              );
              await sendMessage(chatId,
                formatBookingConfirmation(booking),
                bookingActionsKeyboard(bookingId)
              );
              return NextResponse.json({ ok: true });
            }
          }
          await sendMessage(chatId, 'Диалог с менеджером завершён.');
          return NextResponse.json({ ok: true });
        }
        // If no relay active, treat as regular message
      }

      // Command: /myrecord - show current booking
      if (text === '/myrecord' || text === '/mybooking') {
        const bookingId = await getUserBooking(chatId);
        if (bookingId) {
          const booking = await getBooking(bookingId);
          if (booking && booking.status === 'confirmed') {
            await sendMessage(chatId,
              formatBookingConfirmation(booking),
              bookingActionsKeyboard(bookingId)
            );
            return NextResponse.json({ ok: true });
          }
        }
        await sendMessage(chatId,
          'У вас нет активных записей.\n\n' +
          'Записаться: https://www.sayyestoenglish.com/learn_easy'
        );
        return NextResponse.json({ ok: true });
      }

      // Запасной путь для тех, у кого чат с ботом уже был: payload диплинка Telegram
      // им не отправляет. Сначала пробуем связать по username, затем принимаем код
      // заявки, отправленный текстом.
      // Команда со слешем, до которой мы дошли сюда, — либо незнакомая, либо
      // менеджерская от обычного человека. Раньше она проваливалась дальше и
      // превращалась в чужой ответ: «/stats» отдавал карточку собственной записи.
      if (text && text.startsWith('/')) {
        const command = text.split(/\s+/)[0].toLowerCase();
        const managerCommands = ['/book', '/today', '/bookings', '/find', '/stats', '/pending', '/who', '/cleanup', '/confirmall', '/cleanslots', '/testmail', '/testintro', '/restore', '/paid', '/payments', '/syncstripe', '/revive', '/help'];

        if (managerCommands.includes(command)) {
          await sendMessage(chatId, 'Эта команда доступна только менеджерам школы.');
        } else {
          await sendMessage(chatId,
            'Такой команды нет.\n\n' +
            '/myrecord — показать вашу запись\n' +
            'Записаться: https://www.sayyestoenglish.com/learn_easy'
          );
        }

        return NextResponse.json({ ok: true });
      }

      if (!(await isBotManager(username))) {
        const autoLinkedId = await linkByUsername(chatId, username);
        if (autoLinkedId) return NextResponse.json({ ok: true });

        const typed = (text || '').trim().toLowerCase();
        const code = typed.startsWith('/') ? typed.slice(1) : typed;
        const isCode = code.length === 8 && [...code].every(ch => (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9'));
        if (isCode && await getBooking(code)) {
          await handleStart(chatId, username, code);
          return NextResponse.json({ ok: true });
        }
      }

      // Кто пишет, выясняем до того, как решать, чей это сценарий. Менеджер со своей
      // тестовой записью попадал в клиентскую пересылку: его «привет» уходил всем
      // менеджерам с шапкой «Сообщение от …». Режим пересылки у менеджеров гасим.
      const senderIsManager = (await isBotManager(username)) || await isManagerChat(chatId);

      if (senderIsManager) {
        await kvDel(`relay:${chatId}`);
      } else {
        // Любой ответ клиента в боте ставит цепочку оффера на паузу: дальше пишет менеджер.
        try { await pauseOfferForChat(chatId); } catch (e) { console.error('Offer pause error:', e); }

        const relayHandled = await handleRelayFromUser(chatId, update.message);
        if (relayHandled) return NextResponse.json({ ok: true });
      }

      // Check if manager is in booking flow or replying
      if (await isManagerChat(chatId)) {
        const bookingHandled = await handleManagerBookingState(chatId, text || '');
        if (bookingHandled) return NextResponse.json({ ok: true });

        const relayFromMgr = await handleRelayFromManager(chatId, update.message);
        if (relayFromMgr) return NextResponse.json({ ok: true });
      }

      // Менеджеру клиентский текст «запишитесь на пробный урок» показывать нельзя:
      // именно его получила Оля, когда написала сообщение, не открыв карточку.
      if (await isManagerChat(chatId)) {
        // Если ученик недавно писал — не отфутболиваем менеджера, а даём кнопку ответа.
        const lastBookingId = await kvGet(`mgr_last:${chatId}`);
        const lastBooking = lastBookingId ? await getBooking(lastBookingId) : null;

        if (lastBooking) {
          await sendMessage(chatId,
            `Чтобы ответить ${lastBooking.name || 'ученику'}, нажмите кнопку ниже и отправьте сообщение ещё раз.`,
            { inline_keyboard: [[{ text: `✍️ Ответить ${lastBooking.name || 'ученику'}`, callback_data: `mgr_write:${lastBooking.id}` }]] }
          );
          return NextResponse.json({ ok: true });
        }

        await sendMessage(chatId,
          'Чтобы написать ученику, откройте его карточку (/today, /find) и нажмите «✍️ Написать ученику».\n\n' +
          'Команды: /today, /bookings, /pending, /find, /stats, /who, /help'
        );
        return NextResponse.json({ ok: true });
      }

      // Default response for unknown messages
      const bookingId = await getUserBooking(chatId);
      if (bookingId) {
        const booking = await getBooking(bookingId);
        if (booking && booking.status === 'confirmed') {
          await sendMessage(chatId,
            'У вас есть активная запись. Что хотите сделать?',
            bookingActionsKeyboard(bookingId)
          );
          return NextResponse.json({ ok: true });
        }
      }

      await sendMessage(chatId,
        'Чтобы записаться на бесплатную консультацию:\n' +
        'https://www.sayyestoenglish.com/learn_easy\n\n' +
        'Команды:\n/myrecord — показать вашу запись'
      );
    }

    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error('Webhook error:', e);
    return NextResponse.json({ ok: true }); // Always return 200 to Telegram
  }
}

// GET handler for webhook verification
export async function GET() {
  return NextResponse.json({ status: 'Bot webhook is active' });
}
