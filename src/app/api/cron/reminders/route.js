import { NextResponse } from 'next/server';
import { getCronBookings, updateBooking, getManagerChatId, removeBookedSlot, kvGet, kvSet, acquireCronLock, releaseCronLock } from '@/lib/redis';
import { sendMessage, formatReminder, isZeroLevel, formatHandout, bookingActionsKeyboard, formatAttendanceAsk, attendanceKeyboard, formatManagerCard, managerActionsKeyboard, hostListLabel, hostCallback } from '@/lib/telegram';
import { notifyManagers, notifyHost, hostChatId, notifyUsers } from '@/lib/managers';
import { hostUsernames, superUsernames } from '@/lib/access';
import { buildReview } from '@/lib/threadReview';
import { sendMorningReminderEmail, sendHandoutEmail, sendConfirmRequestEmail, sendLessonReminderEmail, sendReviveEmail, sendSlotReleasedEmail } from '@/lib/email';
import { reviveTelegram, reviveKeyboard, reviveDueAt } from '@/lib/revive';
import { isClientNight, clientDayHoursBetween, clientHour, clientDayKey, clientTimeWithZone } from '@/lib/time';
import { processOffer, offerReminderDue } from '@/lib/offerChain';
import { syncInbox } from '@/lib/mailbox';
import { remindReturns } from '@/lib/training';
import { botTouch, logTouch } from '@/lib/touch';
import { verifyQstash } from '@/lib/qstashAuth';
import { getThread } from '@/lib/thread';
import { isContactCandidate, postContactList, refreshContactLists } from '@/lib/contactList';
import { sendDueAsks } from '@/lib/confirmAsk';
import { kvGet as kvGetRaw } from '@/lib/redis';

// Protect cron endpoint
const CRON_SECRET = process.env.CRON_SECRET;

// Сторож воронки. 21.09.2026 правка в learn_easy.html уронила JS на первом же
// экране: страница открывалась, но ни один шаг не считался и ни одна заявка
// не доходила. Реклама крутилась двое суток вхолостую — 237 кликов, 0 заявок,
// и заметили это только потому, что Дима посмотрел на цифры руками.
//
// Признак поломки простой и не требует браузера: у живой воронки открытия
// страницы идут весь день. Ноль открытий с начала суток при живом вчера —
// это не «плохой день», это сломанная страница.
async function watchFunnel() {
  try {
    const now = new Date(Date.now() + 3 * 60 * 60 * 1000);
    const hour = now.getUTCHours();

    // Ночью трафика нет и без поломки. Проверяем в те часы, когда реклама
    // заведомо крутится: 11:00–23:00 по расписанию школы.
    if (hour < 11) return null;

    const today = now.toISOString().slice(0, 10);
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const alertKey = 'funnel_alert:' + today;

    if (await kvGet(alertKey)) return null;

    const [rowToday, rowYesterday] = await Promise.all([
      kvGet('track:' + today),
      kvGet('track:' + yesterday)
    ]);

    const opened = Number((rowToday && rowToday.landing) || 0);
    const openedBefore = Number((rowYesterday && rowYesterday.landing) || 0);

    // Вчера тоже ноль — значит либо реклама выключена, либо поломка уже
    // не новость: об этом сообщили вчера. Второй раз не шумим.
    if (opened > 0 || openedBefore < 20) return null;

    await kvSet(alertKey, new Date().toISOString(), 60 * 60 * 48);

    await notifyManagers(
      '⚠️ <b>Воронка молчит</b>\n\n' +
      'С начала суток ноль открытий страницы, вчера их было ' + openedBefore + '.\n' +
      'Скорее всего страница сломана и реклама идёт впустую.\n\n' +
      'Проверить: откройте https://www.sayyestoenglish.com/learn_easy и посмотрите, ' +
      'листаются ли экраны.'
    );

    return { opened, openedBefore, alerted: true };
  } catch (e) {
    console.error('Funnel watch error:', e);

    return null;
  }
}

// Причина автоснятия - для уведомления менеджерам (11.11.2026).
const RELEASE_REASON_TEXT = {
  manager_no_reply: 'Не подтвердил и 2 часа (днём по его времени) не отвечает на сообщение менеджера.',
  short_lead: 'Записался сегодня, не подтвердил и 2 часа (днём по его времени) не отвечает на сообщение менеджера.'
};

// Переписка по заявке с момента записи: когда последний раз писал менеджер
// и когда ученик. Читается только для записей, которые уже подходят под снятие.
async function threadSince(bookingId, sinceMs) {
  const out = { managerAt: 0, studentAt: 0 };

  try {
    for (const m of await getThread(bookingId)) {
      const at = m && m.at ? new Date(m.at).getTime() : 0;

      if (!at || (sinceMs && at < sinceMs)) continue;
      if (m.from === 'manager') out.managerAt = Math.max(out.managerAt, at);
      if (m.from === 'student') out.studentAt = Math.max(out.studentAt, at);
    }
  } catch (e) {
    console.error('Thread read error:', bookingId, e);
  }

  return out;
}

// Три точки списка «не подтвердили» и обновление уже отправленных списков.
async function sendContactLists({ contactEvening, contactMorning, contactPing, mskToday, mskTomorrow, now, bookings }) {
  const out = { evening: 0, morning: 0, ping: 0, refreshed: 0 };
  const bySlot = (a, b) => String(a.slot).localeCompare(String(b.slot));

  if (contactEvening.length && !(await kvGet('clist:sent:evening:' + mskTomorrow))) {
    await kvSet('clist:sent:evening:' + mskTomorrow, now.toISOString(), 60 * 60 * 48);
    if (await postContactList('evening', mskTomorrow, contactEvening.sort(bySlot), now)) out.evening = contactEvening.length;
  }

  if (contactMorning.length && !(await kvGet('clist:sent:morning:' + mskToday))) {
    await kvSet('clist:sent:morning:' + mskToday, now.toISOString(), 60 * 60 * 48);
    if (await postContactList('morning', mskToday, contactMorning.sort(bySlot), now)) out.morning = contactMorning.length;
  }

  for (const b of contactPing) {
    if (b.contactListAt) continue;
    if (await postContactList('ping', mskToday, [b], now)) out.ping++;
  }

  // Статусы в уже отправленных списках: раз в ~15 минут, чтобы не тратить запросы к базе.
  if (now.getUTCMinutes() % 15 < 5) {
    out.refreshed = await refreshContactLists(new Map(bookings.map(b => [b.id, b])));
  }

  return out;
}

// Уроки без ведущего: одно сообщение каждому ведущему, кнопка на каждый урок.
async function remindHosts(kind, dateKey, list) {
  if (!list.length) return 0;

  const flag = 'hostremind:' + kind + ':' + dateKey;

  if (await kvGet(flag)) return 0;
  await kvSet(flag, new Date().toISOString(), 60 * 60 * 48);

  const [, m, d] = dateKey.split('-').map(Number);
  const MONTHS = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  const day = d + ' ' + MONTHS[m - 1];
  const sorted = [...list].sort((a, b) => String(a.slot).localeCompare(String(b.slot)));
  const text = '👤 <b>Уроки ' + (kind === 'evening' ? 'на завтра' : 'сегодня') + ' без ведущего, ' + day + '</b>\n\n'
    + 'Нажмите на урок, чтобы взять его себе. Время МСК.';
  const keyboard = { inline_keyboard: sorted.map(b => [{ text: hostListLabel(b), callback_data: hostCallback(b) }]) };
  let sent = 0;

  for (const username of await hostUsernames()) {
    const chat = await hostChatId(username);

    if (!chat) continue;

    const r = await sendMessage(chat, text, keyboard);

    if (r && r.ok) sent++;
  }

  // Ни одному ведущему не дошло - пусть увидят менеджеры.
  if (!sent) sent = await notifyManagers(text + '\n\nВедущие не запускали бота: сообщение не дошло до них.', keyboard);

  return sent;
}

export const maxDuration = 300;

export async function GET(request, rawBody = '') {
  // Пускаем по секрету крона (Vercel, GitHub Actions) или по подписи QStash.
  const authHeader = request.headers.get('authorization');
  const bySecret = !CRON_SECRET || authHeader === `Bearer ${CRON_SECRET}`;
  const byQstash = !bySecret && verifyQstash(request.headers.get('upstash-signature'), typeof rawBody === 'string' ? rawBody : '');

  if (!bySecret && !byQstash) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  if (!(await acquireCronLock('reminders', 240))) {
    return NextResponse.json({ ok: true, skipped: 'another run in progress' });
  }

  try {
    // Раз в час читается вся база, в остальные запуски только заявки с уроком рядом
    // (getCronBookings в redis.js, 02.11.2026: так счёт Upstash падает в ~8 раз).
    const { bookings, full } = await getCronBookings();
    const now = new Date();
    let sent24h = 0;
    let sent1h = 0;
    let sentHandout = 0;
    let askedAttendance = 0;
    let briefedHost = 0;
    let released = 0;
    let mailed = 0;
    let revived = 0;
    let offersSent = 0;
    let sentMorning = 0;
    const contactEvening = [];
    const hostlessTomorrow = [];
    const hostlessToday = [];
    const contactMorning = [];
    const contactPing = [];
    const mskNowDate = new Date(now.getTime() + 3 * 60 * 60 * 1000);
    const mskHourNow = mskNowDate.getUTCHours();
    const mskToday = mskNowDate.toISOString().slice(0, 10);
    const mskTomorrow = new Date(mskNowDate.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    for (const booking of bookings) {
      if (!booking.slot || booking.slot === 'no_time') continue;

      // Время слота в базовом поясе расписания (UTC+3).
      const [dateStr, time] = booking.slot.split('_');
      const [h, m] = time.split(':').map(Number);

      // Вычитать 3 из часа прямо в строке нельзя: у ночных слотов получалось
      // «T-2:30:00Z», Date выходил невалидным, и по такой записи молча
      // переставали уходить и напоминания, и вопрос о явке. Считаем в миллисекундах.
      const slotDate = new Date(`${dateStr}T00:00:00Z`);

      if (Number.isNaN(slotDate.getTime())) continue;

      slotDate.setTime(slotDate.getTime() + ((h - 3) * 60 + m) * 60 * 1000);

      const hoursUntil = (slotDate - now) / (1000 * 60 * 60);

      // Ночью по времени клиента (22:00-9:00) ему не пишем: ни просьб подтвердить,
      // ни памяток, ни реанимации. Касание дожидается утра. Исключение одно:
      // напоминание за час до урока, человек в это время уже собирается на урок.
      const clientNight = isClientNight(booking, now);

      // Окна намеренно широкие, а не «ровно за сутки». GitHub Actions на бесплатном
      // тарифе выполняет расписание не каждые 15 минут, как записано, а раз в 4–5 часов:
      // 2 сентября запуски были в 07:06, 11:39 и 15:52. Узкое двухчасовое окно такой
      // планировщик просто перепрыгивает, и напоминание не уходит вообще.
      // От повторов защищает флаг reminded24h, а не ширина окна.
      if (booking.chatId && !booking.reminded24h && !clientNight && hoursUntil > 1.5 && hoursUntil < 25) {
        // За сутки просим явного «буду»: без него мы не знаем, кто придёт,
        // а человек не делает ни одного действия между заявкой и уроком.
        const text24 = formatReminder(booking, 24, { zeroLevel: isZeroLevel(booking) }) +
          (booking.confirmed ? '' : '\n\nНажмите «Буду на уроке» - так мы поймём, что время в силе, и не отдадим его другому.');
        const bot24 = await botTouch(booking, text24, bookingActionsKeyboard(booking.id, booking));
        let mail24 = null;

        // Telegram не принял (бот заблокирован, чат удалён) - то же письмом (02.12.2026).
        if (!bot24.ok && booking.email && !booking.mailed24h) {
          const m = await sendConfirmRequestEmail(booking);

          mail24 = Boolean(m && m.ok);
        }

        await updateBooking(booking.id, {
          reminded24h: true,
          ...(mail24 ? { mailed24h: true } : {}),
          ...(bot24.ok ? {} : { botFailedAt: new Date().toISOString(), botError: bot24.error })
        });
        if (mail24) booking.mailed24h = true;
        await logTouch(booking.id, 'Напоминание за сутки', bot24, mail24, text24);
        sent24h++;
      }

      // Утро дня урока (11.11.2026, п.3, макет согласован Димой): в 9-12 по времени
      // ученика, если урок сегодня с 12:00 по его времени и записался он не сегодня.
      // У тех, кто только с почтой, письмо заменяет второе «подтвердите» (mailed12h).
      if (!booking.morningSent && !clientNight && booking.status !== 'cancelled' && hoursUntil > 2
        && (booking.chatId || booking.email)
        && clientHour(booking, now) < 12
        && clientDayKey(booking, slotDate) === clientDayKey(booking, now)
        && clientHour(booking, slotDate) >= 12
        && (booking.rescheduledAt || booking.createdAt)
        && clientDayKey(booking, new Date(booking.rescheduledAt || booking.createdAt)) !== clientDayKey(booking, now)) {
        let delivered = false;

        if (booking.chatId) {
          const when = clientTimeWithZone(booking);
          const text = booking.confirmed
            ? 'Доброе утро! Ждём вас сегодня на пробном уроке в ' + when + '.\n\nСсылку на Zoom пришлём за час до начала.'
            : 'Доброе утро! Сегодня ваш пробный урок английского в ' + when + '.\n\nВсё в силе? Нажмите «Буду на уроке», и время останется за вами.';
          const kb = booking.confirmed
            ? { inline_keyboard: [[{ text: 'Перенести запись', callback_data: 'reschedule:' + booking.id }]] }
            : { inline_keyboard: [
              [{ text: '✅ Буду на уроке', callback_data: 'confirm:' + booking.id }],
              [{ text: 'Перенести запись', callback_data: 'reschedule:' + booking.id }, { text: 'Отменить запись', callback_data: 'cancel:' + booking.id }]
            ] };
          const botM = await botTouch(booking, text, kb);
          let mailM = null;

          delivered = botM.ok;
          if (!botM.ok && booking.email) {
            try {
              const mail = await sendMorningReminderEmail(booking);

              mailM = Boolean(mail && mail.ok);
              delivered = mailM;
            } catch (e) {
              console.error('Morning email fallback error:', booking.id, e);
              mailM = false;
            }
          }
          await logTouch(booking.id, 'Утреннее напоминание', botM, mailM, text);
        } else {
          try {
            const mail = await sendMorningReminderEmail(booking);

            delivered = Boolean(mail && mail.ok);
          } catch (e) {
            console.error('Morning email error:', booking.id, e);
          }
        }

        if (delivered) {
          const patch = { morningSent: new Date().toISOString() };

          if (!booking.chatId) patch.mailed12h = true;
          await updateBooking(booking.id, patch);
          Object.assign(booking, patch);
          sentMorning++;
        }
      }

      // Уроки без ведущего: напоминание ведущим в 20:00 (на завтра) и 10:00 МСК (на сегодня).
      if (!booking.hostUsername && booking.status !== 'cancelled' && !booking.archived && !booking.introTest
        && hoursUntil > 0.5) {
        if (dateStr === mskTomorrow && mskHourNow >= 20 && mskHourNow < 22) hostlessTomorrow.push(booking);
        if (dateStr === mskToday && mskHourNow >= 10 && mskHourNow < 12) hostlessToday.push(booking);
      }

      // Кому написать менеджеру (contactList.js): копим кандидатов, отправляем после цикла.
      if (isContactCandidate(booking) && (booking.reminded24h || booking.mailed24h)) {
        const startedMs = new Date(booking.rescheduledAt || booking.createdAt || 0).getTime();
        const settled = now.getTime() - startedMs >= 60 * 60 * 1000;

        // 02.12.2026 (Дима): вечерний список в 18:00 МСК вместо 20:00 - менеджеры успевают написать до утренних уроков.
        if (dateStr === mskTomorrow && mskHourNow >= 18 && mskHourNow < 20) contactEvening.push(booking);
        else if (dateStr === mskToday && mskHourNow >= 10 && mskHourNow < 12 && hoursUntil >= 3 && settled) contactMorning.push(booking);
        else if (hoursUntil <= 4 && hoursUntil >= 2.5 && mskHourNow >= 9 && mskHourNow < 21 && settled) contactPing.push(booking);
      }

      // Тем, у кого нет чата с ботом, то же самое письмом. Без этого человек
      // между заявкой и уроком не получал от нас ни одного касания.
      if (!booking.chatId && booking.email && !booking.mailed24h && !clientNight && hoursUntil > 1.5 && hoursUntil < 25) {
        // Флаг ставим только если письмо реально ушло. 18.09.2026 у почтового
        // провайдера кончились кредиты — письма падали, а флаг вставал, и крон
        // к этим людям больше не возвращался. Поломка почты не должна навсегда
        // съедать касание.
        const mail = await sendConfirmRequestEmail(booking);

        if (mail && mail.ok) {
          await updateBooking(booking.id, { mailed24h: true });
          await logTouch(booking.id, 'Письмо «подтвердите урок» за сутки', null, true, '');
          mailed++;
        }
      }

      // Второе касание для тех, у кого только почта. По данным за 19 сентябрьских
      // дней они подтверждают втрое хуже владельцев бота — 18% против 61%, — но
      // если всё-таки подтвердили, доходят почти так же (50% против 63%).
      // То есть теряем мы их на канале, а не на нежелании: одного письма за сутки
      // им мало. Окно 6,5–14 часов подобрано так, чтобы письмо успело уйти
      // ДО автоснятия неподтверждённых, которое срабатывает за 6 часов до урока.
      if (!booking.chatId && booking.email && !booking.confirmed && !booking.mailed12h && !clientNight
        && hoursUntil > 6.5 && hoursUntil < 14) {
        const mail = await sendConfirmRequestEmail(booking);

        if (mail && mail.ok) {
          await updateBooking(booking.id, { mailed12h: true });
          mailed++;
        }
      }


      // Send 1h reminder (between 0.5-1.5 hours before)
      // Записался впритык — шлём ПАМЯТКУ вместо напоминания, а не оба сразу.
      // В памятке есть всё то же — время, ссылка, кнопки — плюс причина прийти.
      // Напоминание без памятки — это те же строки минус единственное, ради чего стоит писать.
      if (booking.chatId && !booking.reminded1h && hoursUntil > 0 && hoursUntil < 2) {
        const handoutInstead = !booking.handoutSent;
        const text1 = handoutInstead ? formatHandout(booking) : formatReminder(booking, 1);
        const bot1 = await botTouch(booking, text1, bookingActionsKeyboard(booking.id, booking));
        let mail1 = null;

        // Ссылка на Zoom должна дойти хоть как-то: Telegram отказал - письмом (02.12.2026).
        if (!bot1.ok && booking.email && !booking.mailed1h) {
          try {
            const m = handoutInstead ? await sendHandoutEmail(booking) : await sendLessonReminderEmail(booking, 1);

            mail1 = Boolean(m && m.ok);
          } catch (e) {
            console.error('1h email fallback error:', booking.id, e);
            mail1 = false;
          }
        }

        await updateBooking(booking.id, {
          reminded1h: true,
          ...(handoutInstead ? { handoutSent: true } : {}),
          ...(mail1 ? { mailed1h: true } : {}),
          ...(bot1.ok ? {} : { botFailedAt: new Date().toISOString(), botError: bot1.error })
        });
        if (mail1) booking.mailed1h = true;
        await logTouch(booking.id, handoutInstead ? 'Памятка с Zoom за час' : 'Напоминание за час с Zoom', bot1, mail1, text1);
        sent1h++;
      }

      if (!booking.chatId && booking.email && !booking.mailed1h && hoursUntil > 0 && hoursUntil < 2) {
        const handoutInstead = !booking.handoutSent;

        let m1 = null;

        try {
          m1 = handoutInstead ? await sendHandoutEmail(booking) : await sendLessonReminderEmail(booking, 1);
        } catch (e) {
          console.error('1h email error:', booking.id, e);
        }

        await updateBooking(booking.id, handoutInstead
          ? { mailed1h: true, handoutSent: true }
          : { mailed1h: true });
        await logTouch(booking.id, handoutInstead ? 'Памятка с Zoom за час (почта)' : 'Напоминание за час с Zoom (почта)', null, Boolean(m1 && m1.ok), '');
        mailed++;
      }

      // Памятка «Как заговорить без стеснения» — отдельное касание перед уроком.
      // Оно не зависит от того, открыл ли человек бота: у кого есть только почта,
      // письмо всё равно уйдёт.
      // Записался заранее — шлём за сутки до урока. Записался впритык — через 2,5 часа
      // после записи. Ближе чем за полтора часа до начала уже не шлём: это спам.
      if (!booking.handoutSent && !clientNight && hoursUntil > 1.5) {
        const createdAt = booking.createdAt ? new Date(booking.createdAt) : null;
        const leadHours = createdAt ? (slotDate - createdAt) / (1000 * 60 * 60) : 0;
        const dueAt = leadHours > 24
          ? new Date(slotDate.getTime() - 24 * 60 * 60 * 1000)
          : (createdAt ? new Date(createdAt.getTime() + 2.5 * 60 * 60 * 1000) : null);

        if (dueAt && now >= dueAt) {
          let delivered = false;

          let botH = null;
          let mailH = null;

          if (booking.chatId) {
            botH = await botTouch(booking, formatHandout(booking), bookingActionsKeyboard(booking.id, booking));
            if (botH.ok) delivered = true;
          }

          if (booking.email) {
            try {
              const mail = await sendHandoutEmail(booking);

              mailH = Boolean(mail && mail.ok);
              if (mailH) delivered = true;
            } catch (e) {
              console.error('Handout email error:', e);
              mailH = false;
            }
          }

          await logTouch(booking.id, 'Памятка с Zoom', botH, mailH, '');

          // Хотя бы один канал сработал — касание состоялось. Если не сработал
          // ни один, флаг не ставим: крон попробует снова в следующий час.
          if (delivered) {
            await updateBooking(booking.id, { handoutSent: true });
            sentHandout++;
          }
        }
      }

      // Бриф ведущей за 15 минут до звонка: карточка с ответами из воронки,
      // чтобы на урок не заходили вслепую. Окно широкое (5–40 минут), потому что
      // крон дёргается раз в 15 минут и GitHub Actions регулярно опаздывает.
      const minutesUntil = hoursUntil * 60;
      if (!booking.hostBriefed && minutesUntil > -15 && minutesUntil < 90) {
        // Есть ведущий - бриф только ему, нет - всем ведущим (17.11.2026).
        const briefed = await notifyHost(
          `⏰ <b>Пробный урок через ${Math.round(minutesUntil)} мин</b>\n\n` + formatManagerCard(booking),
          managerActionsKeyboard(booking.id, booking, { late: true }),
          booking
        );
        if (briefed) {
          await updateBooking(booking.id, { hostBriefed: true });
          briefedHost++;
        }
      }

      // Цепочка после пробного урока (offerChain.js, 06.11.2026).
      if (booking.offer) {
        try {
          offersSent += await processOffer(booking, now.getTime());
        } catch (e) {
          console.error('Offer chain error:', booking.id, e);
        }
      }

      // Оффер не запущен: напомнить тому, кто отметил «Пришёл» (через 2 часа и утром).
      const offerRemind = offerReminderDue(booking, now.getTime());

      if (offerRemind) {
        const marker = String(booking.attendedBy || '').replace(/^@/, '').toLowerCase();
        const markerChat = marker ? ((await kvGetRaw('manager_chat:' + marker)) || (await kvGetRaw('user_chat:' + marker))) : null;
        const text = '🎁 Оффер после пробного не запущен: ' + (booking.name || 'ученик')
          + ' (урок ' + (booking.slotDate || '') + ' ' + (booking.slotMsk || '') + ' МСК). Если он нужен, запустите.';
        const kb = { reply_markup: { inline_keyboard: [[{ text: '🎁 Запустить оффер', callback_data: 'offstart:' + booking.id }]] } };

        if (markerChat) await sendMessage(markerChat, text, kb);
        else await notifyManagers(text, kb);

        await updateBooking(booking.id, { offerRemindStage: offerRemind });
      }

      // Ведущая нажала «Не вышел, напомнить» (handleMgrLate), прошло 10 минут,
      // а отметки всё нет: напоминаем ей отметить приход или неприход (04.11.2026).
      if (booking.lateNudgedAt && !booking.lateFollowupSent && booking.lateNudgeChat
        && !(booking.rescheduledAt && booking.rescheduledAt > booking.lateNudgedAt)
        && (booking.attended === undefined || booking.attended === null)
        && now.getTime() - new Date(booking.lateNudgedAt).getTime() >= 10 * 60 * 1000) {
        const name = String(booking.name || '').trim().split(' ')[0];

        // Без рода в тексте: учатся и мужчины, а «не вышла» им приходило бы неверно.
        await sendMessage(booking.lateNudgeChat,
          '⏰ ' + (name ? name + ': у' : 'У') + 'рок без отметки, ученик так и не вышел? Отметьте приход или неприход.\n\n' + formatManagerCard(booking),
          attendanceKeyboard(booking.id));
        await updateBooking(booking.id, { lateFollowupSent: true });
      }

      // Автоснятие неподтверждённых записей за 6 часов до урока. Правило отключали
      // 1 сентября: оно сняло двух живых учеников, которые просто не нажали кнопку.
      // 9 сентября вернули с оговоркой — если человек записался меньше чем за
      // 8 часов до урока (с 24.09 порог 12 часов, см. ниже), снимать нельзя: просьбу подтвердить шлют за сутки,
      // и подтвердить он физически не успевал.
      // Отсчёт ведём от последнего действия с записью, а не от первой заявки.
      // 22.09.2026 ученица записалась 5 сентября и перенесла урок на тот же день:
      // разница «заявка — урок» вышла в сотни часов, защита не сработала,
      // и автоматика сняла запись, на которую человек в итоге пришёл.
      // После переноса человек в том же положении, что и при новой записи:
      // просьбу подтвердить он получает заново, и времени у него столько же.
      // 24.09.2026 порог поднят с 8 до 12 часов. Лариса из Нью-Йорка записалась
      // в полночь по своему времени на урок через 9 часов, проспала просьбу
      // подтвердить, и запись сняли утром. 12 часов покрывают ночь в любом поясе.
      const startedAt = booking.rescheduledAt || booking.createdAt;
      const createdAtMs = startedAt ? new Date(startedAt).getTime() : null;
      const leadHours = createdAtMs ? (slotDate.getTime() - createdAtMs) / (1000 * 60 * 60) : 999;

      // 23.10.2026: порога «12 часов от записи» мало, если эти часы ночные. Кристина
      // записалась в 22:30 по своему времени, запись сняли в 06:00 МСК, пока она спала.
      // Снимаем, только если с момента записи у человека было не меньше 6 дневных часов
      // (9:00-22:00 по его поясу) и сейчас у него не ночь.
      // Считается только когда остальные условия снятия уже сошлись (см. ниже).

      // Вернули руками — больше не трогаем. 16.09.2026 это стоило трёх живых уроков:
      // Дима вернул записи через /restore, а крон в ту же минуту снял их снова — урок
      // ближе шести часов, подтверждения нет, условие сошлось. Получилась петля,
      // и ученикам каждый раз уходило письмо «мы освободили ваше время».
      // Решение человека всегда старше автоматики.
      //
      // 11.11.2026 (решение Димы). Ближние дни забиты, а освобождённое за 5-6 часов
      // время висело в воронке 2-3 часа и занималось лишь в 15% случаев. Прежнее
      // правило «за 6 часов без подтверждения» снято: теперь сначала касания
      // (просьба бота, сообщение менеджера по списку из contactList.js), потом снятие,
      // не раньше чем за 12 часов до урока. Просьба подтвердить должна реально уйти,
      // у ученика не ночь, ответил после менеджера - не снимаем.
      let releaseReason = null;
      const releaseBase = !booking.confirmed
        && !booking.releasedUnconfirmed
        && !booking.restoredAt
        && booking.status !== 'cancelled'
        && (booking.reminded24h || booking.mailed24h)
        && hoursUntil > 0
        && !clientNight;

      // 11.11.2026 (Дима: «сначала касания, потом снятие»): снимаем только после
      // сообщения менеджера по списку «не подтвердили» и 2 дневных часов тишины.
      // Без сообщения менеджера запись не снимается. Ближе часа до урока не снимаем.
      if (releaseBase && booking.contactListAt && hoursUntil > 1 && hoursUntil < 12) {
        const t = await threadSince(booking.id, createdAtMs);

        if (t.managerAt && !(t.studentAt > t.managerAt)
          // Дневные часы ученика: сообщение поздно вечером он увидит только утром.
          && clientDayHoursBetween(booking, t.managerAt, now.getTime()) >= 2) {
          releaseReason = leadHours >= 12 ? 'manager_no_reply' : 'short_lead';
        }
      }

      if (releaseReason) {
        await updateBooking(booking.id, {
          status: 'cancelled',
          releasedUnconfirmed: true,
          releasedAt: new Date().toISOString(),
          cancelledAt: new Date().toISOString(),
          cancelSource: 'auto_unconfirmed',
          releaseReason
        });
        Object.assign(booking, { status: 'cancelled', releasedUnconfirmed: true });

        if (booking.slot && booking.slot !== 'no_time') await removeBookedSlot(booking.slot);

        // Человеку — не выговор, а способ вернуться: ссылка открывает воронку
        // сразу на выборе времени, квиз он проходить второй раз не будет.
        const again = 'https://www.sayyestoenglish.com/learn_easy?reschedule=' + booking.id;

        if (booking.chatId) {
          await sendMessage(booking.chatId,
            'Мы освободили ваше время: подтверждения так и не было, а желающих на пробный урок больше, чем мест.\n\n' +
            'Если планы в силе, выберите новое время - это минута:\n' + again);
        } else if (booking.email) {
          try {
            await sendSlotReleasedEmail(booking, again);
          } catch (e) {
            console.error('Release email error:', e);
          }
        }

        await notifyManagers(
          '🕕 <b>Снята неподтверждённая запись</b>\n' + RELEASE_REASON_TEXT[releaseReason] + '\n\n' + formatManagerCard(booking) +
          '\n\nВернуть: <code>/restore</code>'
        );

        released++;

        continue;
      }

      // Спрашиваем трижды: через час, через четыре и через сутки. Одного вопроса
      // не хватало — 31 августа из 19 уроков десять остались без отметки, а без неё
      // нет ни StartTrial в рекламе, ни окна спецпредложения у ученика.
      const noMark = booking.attended === undefined || booking.attended === null;

      if (noMark && hoursUntil < -1 && hoursUntil > -72) {
        const stage = hoursUntil <= -24 ? 3 : (hoursUntil <= -4 ? 2 : 1);

        if ((booking.attendanceAskedStage || 0) < stage) {
          // Первый вопрос - ведущему урока, если он назначен; дальше, если отметки
          // так и нет, - всем менеджерам (17.11.2026).
          const askText = formatAttendanceAsk(booking) + (stage > 1 ? '\n\n⚠️ Урок до сих пор без отметки.' : '');
          const hostChat = booking.hostUsername ? await hostChatId(booking.hostUsername) : null;
          let asked = 0;

          if (hostChat) {
            const r = await sendMessage(hostChat, askText, attendanceKeyboard(booking.id));

            if (r && r.ok) asked = 1;
          }

          if (!hostChat || stage > 1) asked += await notifyManagers(askText, attendanceKeyboard(booking.id));

          if (asked) {
            await updateBooking(booking.id, { attendanceAsked: true, attendanceAskedStage: stage });
            askedAttendance++;
          }
        }
      }

      // Реанимация не пришедших: три касания от МОМЕНТА ОТМЕТКИ, +1, +4 и +11 дней.
      // Отсчёт от отметки, а не от урока, потому что отмечают руками и с задержкой —
      // иначе у поздно отмеченных первые два письма ушли бы одной пачкой.
      // Цепочка пишет живым людям сразу в два канала, поэтому включается отдельно:
      // REVIVE_ENABLED=1 в переменных окружения. Без неё код живёт, но молчит —
      // тексты сначала смотрят глазами через /revive в боте.
      // Реанимация только в полных запусках: ей нужна вся база (проверка «записался
      // заново»), а касания у неё через дни, часовой шаг ничего не меняет.
      if (full && process.env.REVIVE_ENABLED === '1'
        && booking.attended === false && !booking.reviveStopped && (booking.reviveStep || 0) < 3 && !clientNight) {
        let startedAt = booking.reviveStartAt ? new Date(booking.reviveStartAt).getTime() : 0;

        if (!startedAt) {
          const marked = booking.attendanceMarkedAt
            ? new Date(booking.attendanceMarkedAt).getTime()
            : now.getTime();

          // Накопленная база: отметка стоит давно, но цепочка для неё начинается сейчас.
          startedAt = (now.getTime() - marked) > 24 * 60 * 60 * 1000
            ? now.getTime() - 24 * 60 * 60 * 1000
            : marked;

          await updateBooking(booking.id, { reviveStartAt: new Date(startedAt).toISOString() });
        }

        // Записался заново — цепочка про «ваше место осталось за вами» становится ложью.
        const mail = String(booking.email || '').trim().toLowerCase();
        const tg = String(booking.telegram || '').trim().toLowerCase();
        const rebooked = bookings.some(other => other.id !== booking.id
          && other.status !== 'cancelled'
          && new Date(other.createdAt || 0).getTime() > startedAt
          && ((mail && String(other.email || '').trim().toLowerCase() === mail)
            || (tg && String(other.telegram || '').trim().toLowerCase() === tg)));

        if (rebooked) {
          await updateBooking(booking.id, { reviveStopped: true, reviveStopReason: 'rebooked' });
        } else {
          const step = (booking.reviveStep || 0) + 1;

          if (now.getTime() >= reviveDueAt(startedAt, step)) {
            if (booking.chatId) {
              const parts = reviveTelegram(booking, step, startedAt);

              for (let i = 0; i < parts.length; i++) {
                const last = i === parts.length - 1;

                await sendMessage(booking.chatId, parts[i], last ? reviveKeyboard(booking) : {});
              }
            }

            if (booking.email) await sendReviveEmail(booking, step, startedAt);

            await updateBooking(booking.id, {
              reviveStep: step,
              reviveSentAt: new Date().toISOString()
            });

            revived++;
          }
        }
      }
    }

    // Разбор переписки менеджеров раз в неделю, понедельник 10-12 МСК (19.11.2026):
    // лично супер-админам. Не дольше одного раза в неделю.
    let review = null;

    if (mskNowDate.getUTCDay() === 1 && mskHourNow >= 10 && mskHourNow < 12 && !(await kvGet('review:sent:' + mskToday))) {
      await kvSet('review:sent:' + mskToday, now.toISOString(), 60 * 60 * 24 * 8);

      try {
        const r = await buildReview(7);
        const esc = t => String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const text = r.ok
          ? '🗣 <b>Разбор переписки с учениками за неделю</b>\n'
            + 'Ответили на ' + r.speed.answered + ' из ' + r.speed.questions + ', медиана ожидания '
            + (r.speed.medianMin === null ? '-' : r.speed.medianMin + ' мин') + ', без ответа: ' + r.speed.unanswered.length + '\n\n'
            + esc(r.text) + '\n\nПодробно: https://www.sayyestoenglish.com/admin/review'
          : '🗣 Разбор переписки не собрался: ' + esc(r.error);
        const supers = await superUsernames();

        // Режем по строкам, чтобы не разорвать тег или &amp;.
        const parts = [];
        let cur = '';

        for (const line of text.split('\n')) {
          if ((cur + '\n' + line).length > 3800 && cur) { parts.push(cur); cur = line; } else cur = cur ? cur + '\n' + line : line;
        }
        if (cur) parts.push(cur);
        for (const part of parts) await notifyUsers(supers, part);
        review = r.ok ? 'sent' : r.error;
      } catch (e) {
        console.error('Weekly review error:', e);
      }
    }

    // Напоминание ведущим про уроки без ведущего (17.11.2026).
    let hostReminders = 0;

    try {
      hostReminders += await remindHosts('evening', mskTomorrow, hostlessTomorrow);
      hostReminders += await remindHosts('morning', mskToday, hostlessToday);
    } catch (e) {
      console.error('Host reminder error:', e);
    }

    // Запросы подтверждения, отложенные до утра ученика (кнопка «Подтвердить всем», 11.12.2026).
    let confirmAsks = 0;

    try {
      confirmAsks = await sendDueAsks(bookings, now);
    } catch (e) {
      console.error('Confirm asks error:', e);
    }

    // Списки «не подтвердили» в группу менеджеров (11.11.2026).
    let contactLists = null;

    try {
      contactLists = await sendContactLists({ contactEvening, contactMorning, contactPing, mskToday, mskTomorrow, now, bookings });
    } catch (e) {
      console.error('Contact lists error:', e);
    }

    // «Вернуться к клиенту» по статусу обучения (26.11.2026), с 10:00 МСК.
    let trainingReturns = 0;

    if (mskHourNow >= 10) {
      try {
        trainingReturns = await remindReturns(mskToday);
      } catch (e) {
        console.error('Training return reminder error:', e);
      }
    }

    // Когда и кто запускал крон: видно в /api/health/cron (17.11.2026, переход на QStash).
    const ua = String(request.headers.get('user-agent') || '');
    const via = request.headers.get('upstash-schedule-id') || /upstash|qstash/i.test(ua) ? 'qstash'
      : /vercel-cron/i.test(ua) ? 'vercel' : /curl|github/i.test(ua) ? 'github' : 'other';

    await kvSet('cron:reminders:lastRun', { at: now.toISOString(), via, checked: bookings.length }, 60 * 60 * 24 * 7);

    const funnelAlert = await watchFunnel();

    // Ответы учеников на письма (ящик info@ по IMAP, src/lib/mailbox.js).
    let mail = null;

    try {
      mail = await syncInbox();
    } catch (e) {
      console.error('Mailbox sync failed:', e);
    }

    return NextResponse.json({
      ok: true,
      checked: bookings.length,
      full,
      offersSent,
      sentMorning,
      contactLists,
      confirmAsks,
      hostReminders,
      review,
      funnelAlert,
      mail,
      sent24h,
      sent1h,
      sentHandout,
      askedAttendance,
      mailed,
      revived,
      briefedHost,
      released,
      timestamp: now.toISOString()
    });
  } catch (e) {
    console.error('Reminder cron error:', e);
    return NextResponse.json({ error: e.message }, { status: 500 });
  } finally {
    await releaseCronLock('reminders');
  }
}

// QStash по умолчанию шлёт POST (17.11.2026): тот же запуск, та же проверка секрета.
export async function POST(request) {
  const raw = await request.text().catch(() => '');

  return GET(request, raw);
}
