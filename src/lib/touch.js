import { sendMessage } from '@/lib/telegram';
import { addMessage } from '@/lib/thread';

// Касания ученика перед уроком (02.12.2026). До этого напоминания и «Не вышел, напомнить»
// считались отправленными без проверки ответа Telegram: Малика (e5amnclz) подтвердила урок,
// не пришла, а бот писал «Напоминание отправлено», хотя доставку никто не проверял.
// Теперь: ответ Telegram проверяется, при отказе уходит письмо, и каждое касание
// записывается в переписку карточки с итогом доставки.

export async function botTouch(booking, text, keyboard) {
  if (!booking || !booking.chatId) return null;

  const res = await sendMessage(booking.chatId, text, keyboard);
  const ok = Boolean(res && res.ok);

  return { ok, error: ok ? null : ((res && res.description) || 'нет ответа от Telegram') };
}

function plain(text) {
  return String(text || '')
    .replace(/<a\s+href="([^"]+)"[^>]*>([^<]*)<\/a>/g, '$2 ($1)')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .trim();
}

// bot: результат botTouch или null; mail: true / false / null (не пробовали).
export function touchStatus(bot, mail) {
  const parts = [];

  if (bot) parts.push(bot.ok ? 'бот: доставлено' : 'бот: Telegram отказал (' + bot.error + ')');
  if (mail === true) parts.push(bot && !bot.ok ? 'отправлено письмом вместо бота' : 'письмо: отправлено');
  if (mail === false) parts.push('письмо: не ушло');
  if (bot && !bot.ok && mail === null) parts.push('почты нет, ученик ничего не получил');

  return parts.join(' · ');
}

export async function logTouch(bookingId, label, bot, mail, text) {
  try {
    const body = plain(text);

    await addMessage(bookingId, {
      from: 'system',
      by: 'бот',
      text: '🔔 ' + label + ' - ' + touchStatus(bot, mail) + (body ? '\n\n' + body.slice(0, 700) : '')
    });
  } catch (e) {
    console.error('Touch log error:', bookingId, e);
  }
}
