import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { SESSION_COOKIE, readSession, can } from '@/lib/adminAuth';
import { kvKeys, kvMGet } from '@/lib/redis';
import { moveThreadItem } from '@/lib/thread';

// Разовый разбор (09.12.2026, только супер-админ): до e67c148 ответ менеджера из бота
// («✍️ Написать ученику») уходил нужному ученику, а в переписку админки записывался в карточку
// того, кому менеджер отвечал перед этим. GET ищет такие сообщения: ответ менеджера из бота
// (без канала и без tg), где имя из приветствия не совпадает с именем в карточке.
// POST {from, item, to} переносит одно сообщение. После разбора эндпоинт можно удалить.

const first = name => String(name || '').trim().split(/\s+/)[0].toLowerCase().replace(/[^a-zа-яё]/gi, '');
const stem = n => n.slice(0, Math.max(3, Math.min(5, n.length - 1)));

async function guard() {
  const store = await cookies();
  const session = await readSession(store.get(SESSION_COOKIE)?.value);

  return session && can(session, 'super');
}

export async function GET() {
  if (!(await guard())) return NextResponse.json({ error: 'forbidden' }, { status: 403 });

  const keys = await kvKeys('booking:*');
  const bookings = (await kvMGet(keys)).filter(b => b && b.id);
  const threads = await kvMGet(bookings.map(b => 'thread:' + b.id));
  const byId = {};

  bookings.forEach((b, i) => { byId[b.id] = { b, thread: Array.isArray(threads[i]) ? threads[i] : [] }; });

  const out = [];

  for (const { b, thread } of Object.values(byId)) {
    for (const item of thread) {
      if (!item || item.from !== 'manager' || item.tg || item.channel || !item.text) continue;

      const head = String(item.text).slice(0, 90).toLowerCase();
      const own = first(b.name);

      if (own && own.length >= 3 && head.includes(stem(own))) continue;

      const at = Date.parse(item.at || '') || 0;
      const words = head.match(/[a-zа-яё]{3,}/gi) || [];
      const matches = [];

      for (const { b: o, thread: ot } of Object.values(byId)) {
        if (o.id === b.id || !o.chatId) continue;

        const n = first(o.name);

        if (!n || n.length < 3 || !words.some(w => w.startsWith(stem(n)))) continue;

        // Рядом по времени: заявка, урок или переписка в пределах 10 дней.
        const times = [o.createdAt, o.slotDate, ...ot.map(x => x && x.at)].map(x => Date.parse(x || '')).filter(Boolean);
        const near = times.some(t => Math.abs(t - at) < 10 * 86400000);

        if (!near) continue;

        const sameMgr = ot.some(x => x && x.by && x.by === item.by && Math.abs(Date.parse(x.at || '') - at) < 2 * 86400000);

        matches.push({ id: o.id, name: o.name, sameMgrNear: sameMgr });
      }

      if (matches.length) out.push({ from: b.id, fromName: b.name, item: item.id, at: item.at, by: item.by, text: String(item.text).slice(0, 140), matches });
    }
  }

  out.sort((a, b) => String(a.at).localeCompare(String(b.at)));

  return NextResponse.json({ count: out.length, items: out });
}

export async function POST(request) {
  if (!(await guard())) return NextResponse.json({ error: 'forbidden' }, { status: 403 });

  const { from, item, at, to } = await request.json();

  if (!from || (!item && !at) || !to) return NextResponse.json({ ok: false, error: 'from, item|at, to' }, { status: 400 });

  return NextResponse.json(await moveThreadItem(String(from), item ? String(item) : null, String(to), at ? String(at) : null));
}
