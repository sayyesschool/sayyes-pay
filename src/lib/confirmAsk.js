import { getBooking, updateBooking } from '@/lib/redis';
import { sendMessage } from '@/lib/telegram';
import { addMessage, tgRef } from '@/lib/thread';
import { localSlot, isClientNight, clientHour, clientDayKey, slotKeyToDate } from '@/lib/time';
import { sendConfirmAskEmail } from '@/lib/email';

// Запрос подтверждения урока кнопкой из списка «не подтвердили» (11.12.2026, макет согласован Димой).
//
// Раньше после списка менеджеры писали каждому руками одно и то же. Теперь кнопка
// «📨 Подтвердить всем» шлёт это сообщение сама: в бот с кнопками «Подтвердить»,
// «Перенести», «Отменить», без бота - письмом с теми же кнопками. У кого ночь
// (22:00-9:00 по его времени), получит в 9:00 утра. Сообщение пишется в переписку
// как сообщение менеджера: от него крон считает 2 дневных часа до снятия брони.

const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function firstName(b) {
  const n = String((b && b.name) || '').trim().split(/\s+/)[0];

  // Ник или почта вместо имени: без обращения по имени.
  return n && !/[@\d_]/.test(n) && n.length <= 20 ? n : '';
}

// «Завтра в 13:00 по вашему времени» / «Сегодня в 15:00 по московскому времени».
function whenPhrase(b, now) {
  const local = localSlot(b);
  const lessonDate = slotKeyToDate(b.slot);
  const msk = String(b.slot || '').split('_')[1] || '';

  if (!local || !lessonDate) return 'В ' + msk + ' по московскому времени';

  // Пояс неизвестен: время по CET, как во всех сообщениях ученикам (11.12.2026, Дима).

  const dayOf = key => Date.UTC(...key.split('-').map((x, i) => (i === 1 ? Number(x) - 1 : Number(x))));
  const diff = Math.round((dayOf(clientDayKey(b, lessonDate)) - dayOf(clientDayKey(b, now))) / 86400000);
  const day = diff === 0 ? 'Сегодня' : diff === 1 ? 'Завтра' : local.date;

  return local.assumed
    ? day + ' в ' + local.time + ' (CET)'
    : day + ' в ' + local.time + ' по вашему времени';
}

// Текст сообщения. channel: 'bot' | 'email' (в письме «ответьте на это письмо»).
export function askText(b, now = new Date(), channel = 'bot') {
  const name = firstName(b);
  const hello = clientHour(b, now) >= 18 ? 'добрый вечер' : 'добрый день';
  const greet = name ? name + ', ' + hello + '!' : hello[0].toUpperCase() + hello.slice(1) + '!';
  // В письме только кнопки (11.12.2026, Дима): «ответьте на письмо» не предлагаем.
  const email = channel === 'email';
  const reply = email
    ? 'просто нажмите кнопку ниже в течение 2 часов'
    : 'просто ответьте на это сообщение в течение 2 часов';

  return [
    greet,
    whenPhrase(b, now) + ' у вас пробный урок. Подтвердите, пожалуйста, что получится прийти: ' + reply + '. '
      + 'Места на пробные уроки ограничены, поэтому без подтверждения бронь, к сожалению, снимается.',
    email ? 'Если время неудобно, нажмите «Перенести» и выберите другое.' : 'Если время неудобно, напишите, и мы подберём другое.'
  ];
}

export function askKeyboard(bookingId) {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: '✅ Подтвердить', callback_data: 'confirm:' + bookingId }],
        [
          { text: '📅 Перенести', callback_data: 'reschedule:' + bookingId },
          { text: '❌ Отменить', callback_data: 'cancel:' + bookingId }
        ]
      ]
    }
  };
}

// Ближайшее утро у ученика (первые 15 минут после 9:00 по его времени).
export function nextMorning(b, now = new Date()) {
  let t = now.getTime();

  for (let i = 0; i < 4 * 24 && isClientNight(b, new Date(t)); i++) t += 15 * 60 * 1000;

  return new Date(t);
}

// Можно ли ещё просить: урок впереди, не подтверждён, не снят, не просили.
export function canAsk(b, now = new Date()) {
  const lesson = b && slotKeyToDate(b.slot);

  return Boolean(b && lesson && lesson.getTime() > now.getTime()
    && !b.confirmed && b.status !== 'cancelled' && !b.releasedUnconfirmed
    && !b.confirmAskAt && (b.chatId || b.email));
}

// Отправить сейчас. by - кто нажал кнопку ('@user').
export async function sendAsk(b, by, now = new Date()) {
  const who = (by || 'менеджер') + ', кнопка «Подтвердить всем»';

  if (b.chatId) {
    const lines = askText(b, now, 'bot');
    const text = lines.map(esc).join('\n');
    const res = await sendMessage(b.chatId, text, askKeyboard(b.id));

    if (res && res.ok) {
      await addMessage(b.id, { from: 'manager', by: who, text: lines.join('\n'), tg: tgRef(res, b.chatId, text, askKeyboard(b.id).reply_markup) });
      await updateBooking(b.id, { confirmAskAt: now.toISOString(), confirmAskBy: by, confirmAskVia: 'bot', confirmAskDueAt: null });

      return 'bot';
    }

    console.error('Confirm ask bot failed:', b.id, res && res.description);
  }

  if (b.email) {
    const res = await sendConfirmAskEmail(b, askText(b, now, 'email'), whenPhrase(b, now));

    if (res && res.ok !== false && !res.skipped) {
      await addMessage(b.id, { from: 'manager', by: who, channel: 'email', subject: 'Подтвердите пробный урок', text: askText(b, now, 'email').join('\n') });
      await updateBooking(b.id, { confirmAskAt: now.toISOString(), confirmAskBy: by, confirmAskVia: 'email', confirmAskDueAt: null });

      return 'email';
    }

    console.error('Confirm ask email failed:', b.id, res);
  }

  await updateBooking(b.id, { confirmAskDueAt: null, confirmAskFailedAt: now.toISOString() });

  return null;
}

// Отправить или отложить до утра. Возвращает 'bot' | 'email' | 'morning' | null.
export async function askOrDefer(b, by, now = new Date()) {
  if (!canAsk(b, now) || b.confirmAskDueAt) return null;

  if (isClientNight(b, now)) {
    await updateBooking(b.id, { confirmAskDueAt: nextMorning(b, now).toISOString(), confirmAskBy: by });

    return 'morning';
  }

  return sendAsk(b, by, now);
}

// Крон: отложенные до утра запросы, у которых наступило утро.
export async function sendDueAsks(bookings, now = new Date()) {
  let sent = 0;

  for (const b0 of bookings) {
    if (!b0 || !b0.confirmAskDueAt || Date.parse(b0.confirmAskDueAt) > now.getTime()) continue;

    const b = await getBooking(b0.id);

    if (!b || !b.confirmAskDueAt) continue;
    if (!canAsk(b, now)) {
      await updateBooking(b.id, { confirmAskDueAt: null });
      continue;
    }
    if (await sendAsk(b, b.confirmAskBy, now)) sent++;
  }

  return sent;
}
