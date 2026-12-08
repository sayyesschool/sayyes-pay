import { getBooking, updateBooking, addBookedSlot, removeBookedSlot, getBookedSlots, kvSet, kvGet, kvKeys } from '@/lib/redis';
import { LESSON_RESET, rescheduleNote } from '@/lib/lessonReset';
import { isHost } from '@/lib/access';
import { sendMessage, editMessage, deleteMessage, sendFile, editCaption, formatManagerCard, bookingActionsKeyboard } from '@/lib/telegram';
import { clientWhen } from '@/lib/time';
import { notifyManagers } from '@/lib/managers';
import { sendTrialAttended, sendPurchase } from '@/lib/meta';
import { getIntroProduct, getIntroProducts, introActive, nextIntroExpiry, introCanSend, introSendPatch, introUsedByPerson, introDeadlineFor } from '@/services/intro';
import { getProducts } from '@/services/stripe';
import { sendIntroOfferEmail, sendBookingConfirmation, sendRescheduleOfferEmail, sendManagerReplyEmail } from '@/lib/email';
import { getProfiles } from '@/lib/access';
import { getAllActiveBookings } from '@/lib/redis';
import { addMessage, getThread, updateThreadItem, tgRef } from '@/lib/thread';
import { getBlocked, openSlots, whoClosed } from '@/lib/schedule';

// Действия менеджера из веба. Делают ровно то же, что кнопки бота, и теми же
// полями заявки: иначе две половины системы начнут расходиться в цифрах.
// Каждое действие уведомляет менеджеров в Telegram — бот остаётся общим чатом,
// даже если работа идёт в браузере.

const SITE = () => process.env.PUBLIC_BASE_URL || 'https://www.sayyestoenglish.com';

export function payLink(bookingId, externalId) {
  return SITE() + '/?b=' + encodeURIComponent(bookingId) + '&p=' + encodeURIComponent(externalId);
}

function slotStartMs(booking) {
  if (!booking || !booking.slot || booking.slot === 'no_time') return null;

  const [date, time] = String(booking.slot).split('_');
  const [h, m] = String(time || '').split(':').map(Number);
  const base = new Date(date + 'T00:00:00Z').getTime();

  if (!base || Number.isNaN(base) || Number.isNaN(h) || Number.isNaN(m)) return null;

  return base + ((h - 3) * 60 + m) * 60 * 1000;
}

// --- Отметка о приходе ---
// Повтор той же отметки снимает её, отметить будущий урок нельзя — как в боте.
export async function markAttendance(bookingId, attended, by) {
  const booking = await getBooking(bookingId);

  if (!booking) return { ok: false, error: 'Запись не найдена' };

  if (booking.attended === attended) {
    await updateBooking(bookingId, {
      attended: null,
      attendedBy: null,
      attendanceMarkedAt: null,
      introExpiresAt: null,
      attendedSent: false
    });

    return { ok: true, message: 'Отметка снята' };
  }

  const start = slotStartMs(booking);

  if (attended && start && Date.now() < start) {
    return { ok: false, error: 'Урок ещё не начался — отметить можно после начала' };
  }

  const introPatch = attended
    ? (booking.introExpiresAt ? {} : { introExpiresAt: introDeadlineFor(booking) })
    : { introExpiresAt: null };

  await updateBooking(bookingId, {
    attended,
    attendanceMarkedAt: new Date().toISOString(),
    attendedBy: by ? '@' + by : null,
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

  await notifyManagers(
    (attended ? '✅ Отмечен приход' : '🚫 Отмечен неприход') + ' · из админки, @' + by + '\n\n'
    + formatManagerCard({ ...booking, attended, attendedBy: '@' + by })
  );

  return { ok: true, message: attended ? 'Урок отмечен состоявшимся' : 'Отмечено: не пришёл' };
}

// --- Отмена ---
export async function cancelBooking(bookingId, by) {
  const booking = await getBooking(bookingId);

  if (!booking) return { ok: false, error: 'Запись не найдена' };
  if (booking.status === 'cancelled') return { ok: false, error: 'Запись уже отменена' };

  await updateBooking(bookingId, {
    status: 'cancelled',
    cancelledAt: new Date().toISOString(),
    cancelledBy: '@' + by,
    cancelSource: 'admin'
  });

  if (booking.slot && booking.slot !== 'no_time') await removeBookedSlot(booking.slot);

  if (booking.chatId) {
    await sendMessage(booking.chatId,
      'Ваша запись на пробный урок отменена. Если это ошибка или хотите выбрать другое время — напишите нам, вернём.');
  }

  await notifyManagers('❌ Запись отменена из админки, @' + by + '\n\n' + formatManagerCard(booking));

  return { ok: true, message: 'Запись отменена, слот свободен' };
}

// --- Письма, которые не ушли ---
// Когда почтовый провайдер лежит, подтверждение записи не доходит, а человек
// об этом не знает: в боте его может не быть вовсе. Результат отправки пишется
// в саму заявку (emailOk), поэтому список пострадавших у нас точный.
//
// Шлём только по будущим живым урокам: письмо «вы записаны» по уроку, который
// уже прошёл или чьё время мы освободили, хуже молчания.
export function needsMailResend(booking, now = Date.now()) {
  if (!booking || booking.emailOk !== false) return false;
  if (!booking.email) return false;
  if (booking.status === 'cancelled' || booking.releasedUnconfirmed) return false;
  if (booking.archived || booking.introTest) return false;

  const start = slotStartMs(booking);

  return Boolean(start && start > now);
}

export async function listMailResend() {
  const bookings = await getAllActiveBookings();
  const now = Date.now();

  return bookings
    .filter(booking => needsMailResend(booking, now))
    .sort((a, b) => slotStartMs(a) - slotStartMs(b));
}

export async function resendConfirmation(bookingId, by) {
  const booking = await getBooking(bookingId);

  if (!booking) return { ok: false, error: 'Запись не найдена' };
  if (!booking.email) return { ok: false, error: 'У этой заявки нет почты' };

  const mail = await sendBookingConfirmation(booking);
  const ok = Boolean(mail && mail.ok);

  const patch = {
    emailOk: ok,
    emailNote: (mail && (mail.skipped || mail.error)) || null
  };

  // Просьбу подтвердить крон пометил отправленной, хотя она упала вместе
  // с остальными. Снимаем метки — и он дошлёт её сам в своё окно, за сутки
  // и за 12 часов до урока, когда человек ещё может среагировать.
  if (!booking.confirmed) {
    patch.mailed24h = false;
    patch.mailed12h = false;
  }

  await updateBooking(bookingId, patch);

  if (!ok) {
    return { ok: false, error: 'Письмо снова не ушло: ' + ((mail && (mail.error || mail.status)) || 'причина неизвестна') };
  }

  return { ok: true, message: 'Письмо отправлено на ' + booking.email };
}

// Пачкой, но не обязательно всем: менеджер отмечает галочками, кому слать.
// Без списка ids шлём всем подходящим. Счёт небольшой — это разовая уборка
// после аварии, а не рассылка: шлём по одному и честно считаем неудачи.
export async function resendAllConfirmations(by, ids = null) {
  const all = await listMailResend();
  const picked = Array.isArray(ids) && ids.length ? ids.map(String) : null;
  const list = picked ? all.filter(booking => picked.includes(booking.id)) : all;

  if (!all.length) return { ok: true, message: 'Некому отправлять: все письма дошли' };
  if (!list.length) return { ok: false, error: 'Никто не отмечен' };

  let sent = 0;
  const failed = [];

  for (const booking of list) {
    const result = await resendConfirmation(booking.id, by);

    if (result.ok) sent++;
    else failed.push(booking.id);
  }

  await notifyManagers('✉️ Повторная отправка писем, @' + by +
    '\nОтправлено: ' + sent + ' из ' + list.length +
    (failed.length ? '\nНе ушло: ' + failed.map(id => '<code>' + id + '</code>').join(', ') : ''));

  return {
    ok: true,
    message: 'Отправлено: ' + sent + ' из ' + list.length + (failed.length ? ', не ушло ' + failed.length : '')
  };
}

// --- Возврат одной записи ---
// Автоматика снимает неподтверждённые за 6 часов до урока, и иногда снимает зря.
// В боте есть /restore, но он возвращает ВСЕ снятые за период разом — а вернуть
// нужно обычно одного человека. Здесь возврат ровно одной записи, из её карточки.
// Кто и когда закрыл слот, одной строкой для сообщения менеджеру.
export async function closedByText(slotKey) {
  const entry = await whoClosed(slotKey);

  if (!entry) return 'кто закрыл, не записано (закрыли до 08.12.2026, когда появился журнал)';

  const when = new Date(entry.at).toLocaleString('ru-RU', {
    timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
  });

  return (entry.action === 'hours' ? 'часами работы, ' : '') + '@' + String(entry.by).replace(/^@/, '') + ', ' + when + ' МСК';
}

export async function restoreBooking(bookingId, by, { openSlot = false } = {}) {
  const booking = await getBooking(bookingId);

  if (!booking) return { ok: false, error: 'Запись не найдена' };

  const released = Boolean(booking.releasedUnconfirmed);
  const cancelled = booking.status === 'cancelled';

  if (!released && !cancelled) return { ok: false, error: 'Эта запись в силе, возвращать нечего' };

  const hasSlot = booking.slot && booking.slot !== 'no_time';

  // Слот мог уйти другому ученику, пока запись была снята. Тогда возвращать
  // некуда: две записи на одно время — худшее, что можно сделать с расписанием.
  // 08.12.2026: слот Яны был закрыт вручную, а кнопка писала «занято другим
  // учеником», хотя на это время никого не было. Закрытый слот и чужая запись
  // теперь различаются: закрытый можно открыть и вернуть одной кнопкой.
  if (hasSlot && (await getBlocked()).includes(booking.slot)) {
    if (!openSlot) {
      return {
        ok: false,
        error: 'Это время не занято учеником, оно закрыто в расписании (' + (await closedByText(booking.slot)) +
          '). Если ведущий есть, нажмите «Открыть слот и вернуть»; если нет, перенесите запись'
      };
    }

    await openSlots([booking.slot], by);
  }

  if (hasSlot) {
    const taken = await getBookedSlots();

    if (taken.includes(booking.slot)) {
      return { ok: false, error: 'Это время уже занято другим учеником, перенесите запись на свободное' };
    }
  }

  const patch = {
    status: 'confirmed',
    releasedUnconfirmed: false,
    releasedAt: null,
    cancelledAt: null,
    cancelledBy: null,
    cancelSource: null,
    restoredFrom: booking.cancelSource || (booking.releasedUnconfirmed ? 'auto_unconfirmed' : 'unknown'),
    // Метка защищает от повторного снятия автоматикой: без неё крон увидит
    // неподтверждённую запись за 6 часов до урока и снимет её снова.
    restoredAt: new Date().toISOString(),
    restoredBy: '@' + by
  };

  await updateBooking(bookingId, patch);

  // Карточку и кнопки строим по записи ПОСЛЕ возврата. 24.09.2026 уведомление
  // «Запись возвращена» пришло с хвостом «запись отменена»: карточка рисовалась
  // по объекту, прочитанному до обновления.
  const restored = { ...booking, ...patch };

  if (hasSlot) await addBookedSlot(booking.slot);

  // Извинение «мы освободили ваше время по ошибке» уместно, только пока урок
  // впереди. Если он уже прошёл — а так и бывает, когда автоматика сняла запись,
  // а человек всё равно пришёл, — такое письмо в спину только запутает.
  // Возвращаем тихо: статус чиним, ученика не трогаем.
  const lessonAhead = !hasSlot || slotStartMs(booking) > Date.now();
  const silent = booking.attended === true || !lessonAhead;

  if (booking.chatId && !silent) {
    await sendMessage(booking.chatId,
      'Ваше время снова за вами — мы освободили его по ошибке, извините.\n\n' + clientWhen(booking),
      bookingActionsKeyboard(booking.id, restored)
    );
  }

  await notifyManagers('↩️ Запись возвращена из админки, @' + by +
    (silent ? ' (ученику не писали: урок уже прошёл)' : '') +
    '\n\n' + formatManagerCard(restored));

  return {
    ok: true,
    message: 'Запись возвращена' + (openSlot ? ', закрытый слот открыт' : '') + (hasSlot ? ', слот снова занят' : '') +
      (silent ? '. Ученику не писали — урок уже прошёл' : '')
  };
}

// --- Перенос ---
// Слот в базовом поясе расписания: 2026-09-15_17:00.
export async function rescheduleBooking(bookingId, slotKey, by) {
  const booking = await getBooking(bookingId);

  if (!booking) return { ok: false, error: 'Запись не найдена' };
  if (!/^\d{4}-\d{2}-\d{2}_\d{2}:\d{2}$/.test(String(slotKey || ''))) {
    return { ok: false, error: 'Время указано неверно. Формат: 2026-09-15_17:00' };
  }

  const taken = await getBookedSlots();

  if (taken.includes(slotKey) && slotKey !== booking.slot) {
    return { ok: false, error: 'Это время уже занято' };
  }

  const [date, time] = slotKey.split('_');

  await addMessage(bookingId, { from: 'system', by: 'система', text: rescheduleNote(booking, slotKey, '@' + by + ', админка') });

  if (booking.slot && booking.slot !== 'no_time') await removeBookedSlot(booking.slot);
  await addBookedSlot(slotKey);

  const updated = await updateBooking(bookingId, {
    slot: slotKey,
    slotDate: date,
    slotMsk: time,
    status: 'confirmed',
    rescheduledAt: new Date().toISOString(),
    ...LESSON_RESET,
    rescheduledBy: '@' + by,
    // Новое время — новая цепочка касаний: старые флаги напоминаний сбрасываем.
    reminded24h: false,
    reminded1h: false,
    mailed24h: false,
    mailed1h: false,
    hostBriefed: false,
    attendanceAskedStage: 0,
    // Перенос — это новый урок: старые отметки снимаем, иначе человек
    // остаётся «не пришедшим» по уроку, которого больше нет.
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

  if (booking.chatId) {
    await sendMessage(booking.chatId,
      'Мы перенесли ваш пробный урок.\n\nНовое время: ' + clientWhen(updated) + '\n\n'
      + 'Если время не подходит — напишите, подберём другое.');
  }

  try {
    await sendBookingConfirmation(updated, 'reschedule');
  } catch (e) {
    console.error('Reschedule email error:', e);
  }

  await notifyManagers('🔄 Перенос из админки, @' + by + '\n\n' + formatManagerCard(updated));

  return { ok: true, message: 'Перенесено на ' + date + ' ' + time };
}

// --- Ссылка на оплату ---
// Интро-пакеты доступны после отметки «Пришёл», пока пакет не куплен. После трёх суток
// ссылка уходит бессрочной (05.11.2026), продления оффера нет.
export async function listPacks(booking) {
  const packs = [];

  if (introCanSend(booking)) {
    const intro = await getIntroProducts();

    for (const item of intro) {
      packs.push({ id: item.external_id, name: item.name, amount: item.amount, intro: true });
    }
  }

  try {
    const products = await getProducts();

    for (const item of products) {
      packs.push({ id: item.external_id, name: item.name, amount: item.amount, group: item.group_id });
    }
  } catch (e) {
    console.error('Products error:', e);
  }

  return packs;
}

export async function sendPayLink(bookingId, packId, by) {
  const booking = await getBooking(bookingId);

  if (!booking) return { ok: false, error: 'Запись не найдена' };
  if (!packId) return { ok: false, error: 'Не выбран пакет' };

  const intro = await getIntroProduct(packId);

  if (intro && !introCanSend(booking)) {
    return { ok: false, error: booking.introPaid ? 'Спецпредложение уже оплачено' : 'Спецпредложение доступно только после отметки «Пришёл»' };
  }

  if (intro && await introUsedByPerson(booking)) {
    return { ok: false, error: 'Этот человек уже покупал спецпредложение' };
  }

  const introPatch = intro ? introSendPatch(booking) : {};
  const noExpiry = Boolean(intro && (introPatch.introNoExpiry || booking.introNoExpiry));
  const link = payLink(bookingId, packId);
  const name = intro ? intro.name : packId;
  const text = 'Ссылка на оплату: ' + name + '\n' + link
    + (intro && !noExpiry ? '\n\nПредложение действует трое суток после урока.' : '');

  let sent = null;
  let tg = null;

  if (booking.chatId) {
    const res = await sendMessage(booking.chatId, text);

    tg = tgRef(res, booking.chatId, text);
    sent = 'в Telegram';
  } else if (booking.email) {
    await sendIntroOfferEmail(booking, link, name, null);
    sent = 'письмом';
  }

  await updateBooking(bookingId, {
    ...introPatch,
    ...(intro ? { introPack: packId, introSentAt: new Date().toISOString() } : {}),
    payLinkSentAt: new Date().toISOString(),
    // Ручная ссылка после запуска цепочки отменяет её сообщение 4 (итоговая цепочка 06.11.2026).
    lastManualPayLinkAt: new Date().toISOString(),
    payLinkPack: packId,
    payLinkBy: '@' + by
  });

  // 24.11.2026: отправленная ссылка видна в переписке карточки (раньше не писалась никуда).
  if (sent) {
    await addMessage(bookingId, {
      from: 'manager', by: '@' + by,
      text: '💳 Ссылка на оплату (' + (sent === 'письмом' ? 'почта' : 'бот') + '):\n\n' + text,
      ...(sent === 'письмом' ? { channel: 'email' } : {}),
      tg
    });
  }

  if (!sent) return { ok: true, message: 'Ссылка готова, но отправить некуда: ни чата, ни почты', link };

  return { ok: true, message: 'Ссылка отправлена ' + sent, link };
}

// --- Оплата мимо кассы ---
// Повторные оплаты по одной заявке нормальны: после интро за 30 EUR человек покупает пакет.
// Решение Димы 31.08: запрещена только повторная оплата интро, стандартные пакеты можно
// покупать сколько угодно (Stripe так и работает). До 25.09 здесь стоял запрет на любую
// вторую оплату, и оплату Клары 5n1arl1u на 210 EUR провести было нельзя.
// Каждая оплата пишется отдельной записью payment:*, из них собирается выручка.
// В заявке остаются поля последней оплаты плюс счётчик и сумма всех.
export async function markPaid(bookingId, amountEuro, packId, by) {
  const booking = await getBooking(bookingId);

  if (!booking) return { ok: false, error: 'Запись не найдена' };

  const amount = Math.round(Number(amountEuro) * 100);

  if (!amount || amount < 0) return { ok: false, error: 'Сумма указана неверно' };

  // Пакет выбирается из списка (решение Димы 25.09): интро индивидуально, интро группа,
  // индивидуальные, группа. Коды те же, что у Stripe-ссылок, чтобы отчёты не разъезжались.
  const MANUAL_PACKS = ['INTRO_IND', 'INTRO_GRP', 'IND', 'GRP'];
  const pack = String(packId || '').trim().toUpperCase();

  if (!MANUAL_PACKS.includes(pack)) return { ok: false, error: 'Выберите пакет из списка' };

  const isIntro = pack.startsWith('INTRO');

  if (isIntro && booking.introPaid) {
    return { ok: false, error: 'Интро по этой заявке уже оплачено, повторно его провести нельзя' };
  }

  // Защита от двойного нажатия: та же сумма мимо кассы за последние 10 минут.
  if (booking.paidVia === 'manual' && booking.paidAmount === amount && booking.paidAt
      && Date.now() - new Date(booking.paidAt).getTime() < 10 * 60 * 1000) {
    return { ok: false, error: 'Такая же оплата уже проведена несколько минут назад' };
  }

  const at = new Date().toISOString();
  const previousTotal = booking.paid
    ? Number(booking.paidTotal || booking.paidAmount || 0)
    : 0;
  const previousCount = booking.paid ? Number(booking.paymentsCount || 1) : 0;

  const patch = {
    paid: true,
    paidAt: at,
    paidPack: pack,
    paidAmount: amount,
    paidCurrency: 'eur',
    paidVia: 'manual',
    paidBy: '@' + by,
    paidTotal: previousTotal + amount,
    paymentsCount: previousCount + 1,
    ...(isIntro ? { introPaid: true } : {})
  };

  await updateBooking(bookingId, patch);

  const recordId = 'manual_' + bookingId + '_' + Date.now();

  await kvSet('payment:' + recordId, {
    at,
    bookingId,
    email: booking.email || '',
    label: pack,
    amount,
    currency: 'eur',
    via: 'Мимо кассы'
  });

  // До 25.09 сюда передавалась сама заявка, и Purchase уходил в Мету с суммой 0
  // и без eventId. Передаём поля, которые ждёт sendPurchase.
  try {
    await sendPurchase({
      bookingId,
      email: booking.email,
      phone: booking.phone,
      value: amount / 100,
      currency: 'EUR',
      contentName: pack,
      orderId: recordId,
      eventId: 'pur_' + recordId
    });
  } catch (e) {
    console.error('CAPI purchase error:', e);
  }

  const repeat = previousCount > 0
    ? '\nПовторная оплата: всего ' + (previousCount + 1) + ' на ' + Math.round((previousTotal + amount) / 100) + ' EUR'
    : '';

  await notifyManagers('💰 Оплата мимо кассы, провёл @' + by + repeat + '\n\n'
    + formatManagerCard({ ...booking, ...patch }));

  return { ok: true, message: previousCount > 0 ? 'Повторная оплата проведена' : 'Оплата проведена' };
}

// --- Убрать старые хвосты ---
// Не удаление, а архив: запись пропадает из списков, сводок и аналитики,
// но остаётся в поиске и возвращается командой /cleanup undo. Ученикам и в общий
// чат ничего не уходит намеренно: это уборка, а не событие.
export async function archiveUnmarked(olderThanDays, by) {
  const days = Number(olderThanDays) || 30;
  const edge = Date.now() - days * 24 * 60 * 60 * 1000;
  const keys = await kvKeys('booking:*');
  let archived = 0;

  for (const key of keys) {
    const booking = await kvGet(key);

    if (!booking || booking.archived) continue;
    if (booking.attended === true || booking.attended === false) continue;

    const start = slotStartMs(booking);

    if (!start || start > edge) continue;

    await updateBooking(booking.id, {
      archived: true,
      archivedAt: new Date().toISOString(),
      archivedBy: '@' + by,
      archivedReason: 'старые уроки без отметки'
    });

    archived++;
  }

  return { ok: true, message: 'В архив ушло записей: ' + archived };
}

// --- Файл из формы карточки (26.11.2026) ---
// Файл идёт через функцию Vercel, у которой потолок тела запроса 4,5 МБ, поэтому 4 МБ.
export const MAX_UPLOAD = 4 * 1024 * 1024;

export async function readUpload(file) {
  if (!file || typeof file === 'string' || !file.size) return { file: null };
  if (file.size > MAX_UPLOAD) return { error: 'Файл больше 4 МБ: отправьте его сами в Telegram или почтой' };

  const buffer = Buffer.from(await file.arrayBuffer());

  return { file: { name: String(file.name || 'file').slice(0, 120), type: file.type || 'application/octet-stream', size: file.size, buffer } };
}

function sizeLabel(bytes) {
  return bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + ' МБ' : Math.max(1, Math.round(bytes / 1024)) + ' КБ';
}

// --- Сообщение ученику ---
export async function messageStudent(bookingId, text, by, file = null) {
  const booking = await getBooking(bookingId);
  const body = String(text || '').trim();

  if (!booking) return { ok: false, error: 'Запись не найдена' };
  if (!body && !file) return { ok: false, error: 'Пустое сообщение' };
  if (!booking.chatId) return { ok: false, error: 'У ученика нет чата с ботом — напишите на почту' };
  if (file && body.length > 1024) return { ok: false, error: 'С файлом подпись до 1024 знаков (ограничение Telegram). Отправьте текст отдельным сообщением' };

  const res = file ? await sendFile(booking.chatId, file, body) : await sendMessage(booking.chatId, body);

  if (!res || !res.ok) return { ok: false, error: 'Telegram не принял сообщение' + (res && res.description ? ': ' + res.description : '') };

  const tg = tgRef(res, booking.chatId, body);

  if (tg && file) tg.kind = 'file';

  await addMessage(bookingId, {
    from: 'manager', text: body, by: '@' + by, tg,
    ...(file ? { file: { name: file.name, size: file.size, type: file.type, fileId: res.fileId || null } } : {})
  });
  await updateBooking(bookingId, { lastManagerMessageAt: new Date().toISOString() });
  await notifyManagers('✍️ @' + by + ' написал(а) ученику ' + (booking.name || booking.id) + ':\n\n'
    + (file ? '📎 ' + file.name + ' (' + sizeLabel(file.size) + ')' + (body ? '\n' : '') : '') + body);

  return { ok: true, message: file ? 'Сообщение с файлом отправлено' : 'Сообщение отправлено' };
}

// «📅 Предложить перенос» (06.11.2026, макет согласован Димой): после неявки ученик
// получает кнопку выбора нового времени. 05.11 ученица «перезаписалась» без записи в
// системе и пришла не в своё время: перенос текстом из переписки терялся.
// Одна функция для бота и админки.
export function rescheduleLink(bookingId) {
  return 'https://www.sayyestoenglish.com/learn_easy?reschedule=' + encodeURIComponent(bookingId);
}

export async function offerReschedule(bookingId, by) {
  const booking = await getBooking(bookingId);

  if (!booking) return { ok: false, error: 'Запись не найдена' };
  if (booking.status === 'cancelled') return { ok: false, error: 'Запись отменена, перенос по ней не пройдёт: пусть запишется заново' };
  if (booking.attended === true) return { ok: false, error: 'Урок уже отмечен состоявшимся' };

  const link = rescheduleLink(booking.id);
  const name = String(booking.name || '').trim().split(' ')[0];
  const hi = name && !name.includes('@') ? name + ', жаль' : 'Жаль';
  const text = hi + ', что не получилось встретиться 🙂 Ваше место за вами: выберите новое время'
    + ' для пробного урока, это займёт минуту.';
  let channel = '';
  let tg = null;

  if (booking.chatId) {
    const markup = { inline_keyboard: [[{ text: '📅 Выбрать новое время', url: link }]] };
    const res = await sendMessage(booking.chatId, text, { reply_markup: markup });

    if (res && res.ok) {
      channel = 'Telegram';
      tg = tgRef(res, booking.chatId, text, markup);
    }
  }

  if (!channel && booking.email) {
    const mail = await sendRescheduleOfferEmail(booking, link);

    if (mail && mail.ok) channel = 'почта';
  }

  if (!channel) return { ok: false, error: 'Некуда отправить: нет ни чата с ботом, ни рабочей почты', link };

  await addMessage(bookingId, {
    from: 'manager', by: '@' + by, tg,
    ...(tg ? { text: '📅 Предложение перенести урок (бот):\n\n' + text + '\n\n[Кнопка: 📅 Выбрать новое время → ' + link + ']' }
      : { text: '📅 Предложение перенести урок (почта): ' + link, channel: 'email' })
  });
  await updateBooking(bookingId, { rescheduleOfferedAt: new Date().toISOString(), rescheduleOfferedBy: '@' + by });

  return { ok: true, message: '📅 Ссылка на перенос отправлена ' + (booking.name || 'ученику') + ' (' + channel + ')', link };
}

// Ответ ученику письмом из карточки (10.11.2026). Уходит от info@ с именем
// менеджера, запустившего оффер («Кристина | Say Yes!»), а если оффер не запускали,
// с именем того, кто отвечает. Продолжает ту же цепочку писем (In-Reply-To).
export async function replyByEmail(bookingId, text, by, file = null) {
  const booking = await getBooking(bookingId);

  if (!booking) return { ok: false, error: 'Запись не найдена' };
  if (!booking.email) return { ok: false, error: 'У ученика нет почты' };
  if (!text || !String(text).trim()) return { ok: false, error: 'Пустое письмо: напишите хотя бы пару слов к файлу' };

  let managerName = booking.offer && booking.offer.manager ? booking.offer.manager.name : '';

  if (!managerName) {
    const me = (await getProfiles()).find(p => p.username === String(by || '').toLowerCase());

    managerName = (me && me.name) || '';
  }

  const base = booking.mailLastSubject || 'Say Yes!';
  const subject = /^re:/i.test(base) ? base : 'Re: ' + base;
  const res = await sendManagerReplyEmail(booking, {
    text: String(text).trim(),
    managerName,
    subject,
    inReplyTo: booking.mailLastInboundId || booking.mailLastOutId || null,
    references: booking.mailLastReferences || null,
    files: file ? [{ name: file.name, type: file.type, base64: file.buffer.toString('base64') }] : []
  });

  if (!res || !res.ok) return { ok: false, error: 'Письмо не ушло: проблема на стороне почты, попробуйте позже' };

  await addMessage(booking.id, {
    from: 'manager', by: '@' + by, channel: 'email', subject, text: String(text).trim(),
    ...(file ? { file: { name: file.name, size: file.size, type: file.type } } : {})
  });
  await updateBooking(booking.id, { mailThread: true, mailLastOutId: res.messageId, mailLastSubject: subject.replace(/^re:\s*/i, '') });

  return { ok: true, message: 'Письмо отправлено от ' + (managerName ? managerName + ' | ' : '') + 'Say Yes!' };
}


// Ведущий берёт урок себе или снимается с него из карточки в админке (17.11.2026).
// Та же логика, что у кнопки «👤 Ведущий» в боте.
export async function hostPick(bookingId, by) {
  const username = String(by || '').replace(/^@/, '').toLowerCase();

  if (!(await isHost(username))) return { ok: false, error: 'Брать уроки могут только ведущие' };

  const booking = await getBooking(bookingId);

  if (!booking || !booking.slot || booking.slot === 'no_time') return { ok: false, error: 'У записи нет времени урока' };
  if (booking.status === 'cancelled') return { ok: false, error: 'Запись отменена' };

  if (booking.hostUsername === username) {
    await updateBooking(booking.id, { hostUsername: null, hostName: null, hostAssignedAt: null });
    return { ok: true, message: 'Вы сняты с урока' };
  }

  if (booking.hostUsername) return { ok: false, error: 'Урок уже ведёт ' + (booking.hostName || '@' + booking.hostUsername) };

  const profile = (await getProfiles()).find(p => p.username === username);

  await updateBooking(booking.id, { hostUsername: username, hostName: (profile && profile.name) || null, hostAssignedAt: new Date().toISOString() });

  return { ok: true, message: 'Урок ваш' };
}

// --- Изменить / удалить сообщение у ученика (25.11.2026, макет согласован Димой) ---
// Работает только для сообщений в бот, отправленных после 25.11.2026: у них в переписке
// сохранён номер сообщения в Telegram. Письма отозвать нельзя.
const DELETE_WINDOW_MS = 48 * 60 * 60 * 1000;

export function canDeleteTg(item, nowMs = Date.now()) {
  return Boolean(item && item.tg && !item.deletedAt && nowMs - Date.parse(item.at) < DELETE_WINDOW_MS - 5 * 60 * 1000);
}

async function threadItem(bookingId, itemId) {
  const item = (await getThread(bookingId)).find(x => x && x.id === itemId);

  if (!item) return { error: 'Сообщение не найдено' };
  if (!item.tg) return { error: 'Это сообщение нельзя изменить: оно ушло письмом или до 25.11.2026' };
  if (item.deletedAt) return { error: 'Сообщение уже удалено у ученика' };

  return { item };
}

export async function editStudentMessage(bookingId, itemId, text, by) {
  const booking = await getBooking(bookingId);

  if (!booking) return { ok: false, error: 'Запись не найдена' };

  const next = String(text || '').trim();

  const { item, error } = await threadItem(bookingId, itemId);

  if (error) return { ok: false, error };
  if (!next && item.tg.kind !== 'file') return { ok: false, error: 'Пустой текст. Чтобы убрать сообщение, нажмите «Удалить»' };
  if (next === item.tg.text) return { ok: true, message: 'Текст не изменился' };

  if (item.tg.kind === 'file' && next.length > 1024) return { ok: false, error: 'Подпись к файлу до 1024 знаков' };

  const opts = item.tg.markup ? { reply_markup: item.tg.markup } : {};
  const res = item.tg.kind === 'file'
    ? await editCaption(item.tg.chatId, item.tg.messageId, next, opts)
    : await editMessage(item.tg.chatId, item.tg.messageId, next, opts);

  if (!res || !res.ok) {
    return { ok: false, error: 'Telegram не дал изменить' + (res && res.description ? ': ' + res.description : '') };
  }

  const at = new Date().toISOString();

  await updateThreadItem(bookingId, itemId, cur => ({
    ...cur,
    text: next,
    tg: { ...cur.tg, text: next },
    history: [...(cur.history || []), { text: cur.text, at, by: '@' + by }],
    editedAt: at,
    editedBy: '@' + by
  }));
  await notifyManagers('✏️ @' + by + ' изменил(а) сообщение ученику ' + (booking.name || booking.id) + ':\n\n' + next);

  return { ok: true, message: 'Сообщение у ученика изменено' };
}

export async function deleteStudentMessage(bookingId, itemId, by) {
  const booking = await getBooking(bookingId);

  if (!booking) return { ok: false, error: 'Запись не найдена' };

  const { item, error } = await threadItem(bookingId, itemId);

  if (error) return { ok: false, error };
  if (!canDeleteTg(item)) return { ok: false, error: 'Прошло больше 48 часов: Telegram не даёт удалить. Можно изменить текст' };

  const res = await deleteMessage(item.tg.chatId, item.tg.messageId);

  if (!res || !res.ok) {
    return { ok: false, error: 'Telegram не дал удалить' + (res && res.description ? ': ' + res.description : '') };
  }

  await updateThreadItem(bookingId, itemId, { deletedAt: new Date().toISOString(), deletedBy: '@' + by });
  await notifyManagers('🗑 @' + by + ' удалил(а) у ученика ' + (booking.name || booking.id) + ' сообщение:\n\n' + (item.tg.text || item.text));

  return { ok: true, message: 'Сообщение удалено у ученика' };
}
