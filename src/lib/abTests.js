import { kvMGet } from '@/lib/redis';
import { loadBookings, loadPayments, slotStartMs, dayKey, dayList, today, shiftDay } from '@/lib/analytics';
import { leadSourceOf } from '@/lib/leadSource';
import { isZeroLevel } from '@/lib/telegram';
import { getAdsMeta } from '@/lib/metaAds';

// Вкладка «Аналитика → Тесты» (макет согласован Димой 08.12.2026).
// Новый тест = одна запись в TESTS. A/B читает счётчики воронки вида
// g27a_s13 / g27b_contacts (их пишет learn_easy.html) и заявки с attribution.<key> = 'a' | 'b'.
// До/после сравнивает заявки сегмента по времени урока до и после выкладки.
export const TESTS = [
  {
    key: 'g27',
    kind: 'ab',
    title: 'G27. Экран времени двумя экранами',
    note: 'A/B 50/50 по посетителю · только сайт (бот и перенос не участвуют)',
    start: '2026-12-09',
    plannedDays: 14,
    armLabels: { a: 'как было', b: 'два экрана' },
    entry: 's13',
    entryLabel: 'Дошли до экрана времени',
    main: 'contacts',
    mainLabel: 'Оставили контакты',
    need: 140,
    keepPp: 8,
    rollbackPp: 3,
    rule: 'B выше A на 8 п.п. и больше при явке не ниже - оставляем B. Меньше 3 п.п. - откат. Между - продлить до 4 недель.',
    // Как выглядят варианты (снимки телефона 390x844, public/admin-tests).
    images: [
      { group: 'A', src: '/admin-tests/g27-a.jpg', label: 'A: экран времени, первый экран телефона' },
      { group: 'B', src: '/admin-tests/g27-b1.jpg', label: 'B, экран 1: урок собран' },
      { group: 'B', src: '/admin-tests/g27-b2.jpg', label: 'B, экран 2: расписание' }
    ]
  },
  {
    key: 'g29',
    kind: 'prepost',
    title: 'G29. Напоминание «можно прийти с нуля»',
    note: 'До/после, без деления · только уровень «Почти с нуля»',
    deployed: '2026-12-09',
    beforeDays: 30,
    segment: isZeroLevel,
    need: 30,
    keepPct: 35,
    dropPct: 25,
    rule: 'Явка 35% и выше - оставляем. Ниже 25% - убираем.',
    images: [
      { group: 'После', src: '/admin-tests/g29.jpg', label: 'Напоминание за сутки, новый блок выделен' }
    ]
  }
];

export const CLOSED_TESTS = [
  { title: 'G9. Бот главной кнопкой на экране записи', sub: '27.09-12.10 · бот 86% записей при пороге 80%', result: 'принято' },
  { title: 'G1. Первый экран', sub: 'до 30.09 · 82% против 61%', result: 'принято' },
  { title: 'G15. test5 в отдельной группе', sub: 'снят 31.10', result: 'снято' },
  { title: 'G28. Сообщение «урок через N дней»', sub: '08.12, не запускали', result: 'отклонено' }
];

const isCheck = b => String((b.attribution && b.attribution.utm_source) || '').toLowerCase() === 'check';
const isPast = b => { const s = slotStartMs(b); return s !== null && s < Date.now(); };
const hasSlot = b => b.slot && b.slot !== 'no_time';

// Вероятность, что доля B выше доли A (нормальное приближение).
function probBBetter(xa, na, xb, nb) {
  if (!na || !nb) return null;
  const pa = xa / na;
  const pb = xb / nb;
  const se = Math.sqrt(pa * (1 - pa) / na + pb * (1 - pb) / nb);

  if (!se) return pb > pa ? 1 : pb < pa ? 0 : 0.5;
  const z = (pb - pa) / se;
  // Φ(z) через erf
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);

  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

function bookingStats(list, payerIds) {
  const booked = list.length;
  const confirmed = list.filter(b => b.confirmed || b.confirmedAt || b.attended === true).length;
  const live = list.filter(b => b.status !== 'cancelled');
  const past = live.filter(isPast);
  const attended = past.filter(b => b.attended === true).length;
  const ahead = live.filter(b => !isPast(b)).length;
  const paid = list.filter(b => payerIds.has(b.id)).length;

  return { booked, confirmed, past: past.length, attended, ahead, paid };
}

async function buildAb(test, source, bookings, payerIds) {
  const days = dayList(test.start, today());
  const values = await kvMGet(days.map(d => 'track:' + d));
  const suffix = source === 'all' ? '' : '|' + source;
  const counts = { a: { entry: 0, main: 0 }, b: { entry: 0, main: 0 } };
  const byDay = [];
  const byAd = {};

  days.forEach((day, i) => {
    const data = values[i] || {};
    const row = { day, a: { entry: 0, main: 0 }, b: { entry: 0, main: 0 } };

    for (const arm of ['a', 'b']) {
      const p = test.key + arm + '_';
      const e = Number(data[p + test.entry + suffix] || 0);
      const m = Number(data[p + test.main + suffix] || 0);

      row[arm] = { entry: e, main: m };
      counts[arm].entry += e;
      counts[arm].main += m;

      // Разрез по объявлению: ключи вида g27a_s13@<ad_id> (только Мета).
      for (const [k, v] of Object.entries(data)) {
        const at = k.indexOf('@');

        if (at < 0) continue;
        const step = k.slice(0, at);
        const ad = k.slice(at + 1);

        if (step !== p + test.entry && step !== p + test.main) continue;
        const r = byAd[ad] || (byAd[ad] = { a: { entry: 0, main: 0 }, b: { entry: 0, main: 0 } });

        r[arm][step === p + test.entry ? 'entry' : 'main'] += Number(v || 0);
      }
    }
    byDay.push(row);
  });

  const startMs = new Date(test.start + 'T00:00:00+03:00').getTime();
  const inTest = bookings.filter(b => !isCheck(b) && new Date(b.createdAt).getTime() >= startMs
    && (source === 'all' || leadSourceOf(b) === source) && b.attribution && (b.attribution[test.key] === 'a' || b.attribution[test.key] === 'b'));
  const arms = {};

  for (const arm of ['a', 'b']) {
    arms[arm] = { ...counts[arm], ...bookingStats(inTest.filter(b => b.attribution[test.key] === arm), payerIds) };
  }

  const a = arms.a;
  const b = arms.b;
  const rate = (x, n) => n ? x / n : null;
  const diffPp = (rate(b.main, b.entry) !== null && rate(a.main, a.entry) !== null)
    ? Math.round((rate(b.main, b.entry) - rate(a.main, a.entry)) * 100) : null;
  const nMin = Math.min(a.entry, b.entry);
  const prob = probBBetter(a.main, a.entry, b.main, b.entry);
  const attA = rate(a.attended, a.past);
  const attB = rate(b.attended, b.past);
  let verdict = { kind: 'wait', title: 'Пока рано' };

  if (nMin >= test.need && diffPp !== null) {
    const attendOk = attA === null || attB === null || attB >= attA - 0.02;

    if (diffPp >= test.keepPp && attendOk) verdict = { kind: 'ok', title: 'Оставляем B' };
    else if (diffPp < test.rollbackPp) verdict = { kind: 'bad', title: 'Откат' };
    else verdict = { kind: 'wait', title: 'Продлить до 4 недель' };
  }

  let adNames = {};

  if (Object.keys(byAd).length) {
    try { adNames = (await getAdsMeta(Object.keys(byAd))).ads || {}; } catch (e) { adNames = {}; }
  }

  const ads = Object.entries(byAd)
    .map(([id, r]) => ({ id, name: (adNames[id] && adNames[id].name) || '…' + id.slice(-6), ...r }))
    .sort((x, y) => (y.a.entry + y.b.entry) - (x.a.entry + x.b.entry));
  const dayN = Math.max(0, days.length);

  return { ...test, arms, diffPp, nMin, prob, verdict, byDay, ads, dayN, end: shiftDay(test.start, test.plannedDays - 1) };
}

function buildPrepost(test, source, bookings, payerIds) {
  const deployMs = new Date(test.deployed + 'T00:00:00+03:00').getTime();
  const fromMs = deployMs - test.beforeDays * 86400000;
  const seg = bookings.filter(b => hasSlot(b) && !isCheck(b) && test.segment(b) && (source === 'all' || leadSourceOf(b) === source));
  const startOf = b => slotStartMs(b) || 0;
  const before = bookingStats(seg.filter(b => startOf(b) >= fromMs && startOf(b) < deployMs), payerIds);
  const after = bookingStats(seg.filter(b => startOf(b) >= deployMs), payerIds);
  const pct = s => s.past ? s.attended / s.past : null;
  const diffPp = pct(before) !== null && pct(after) !== null ? Math.round((pct(after) - pct(before)) * 100) : null;
  let verdict = { kind: 'wait', title: 'Пока рано' };

  if (after.past >= test.need) {
    const p = Math.round(pct(after) * 100);

    verdict = p >= test.keepPct ? { kind: 'ok', title: 'Оставляем' } : p < test.dropPct ? { kind: 'bad', title: 'Убираем' } : { kind: 'wait', title: 'Между порогами: решение за Димой' };
  }

  return { ...test, segment: undefined, before, after, diffPp, verdict };
}

export async function buildTests({ source = 'meta' } = {}) {
  const [bookings, payments] = await Promise.all([loadBookings(), loadPayments()]);
  const payerIds = new Set(payments.filter(p => p.bookingId).map(p => String(p.bookingId)));
  const out = [];

  for (const test of TESTS) {
    if (test.kind === 'ab') out.push(await buildAb(test, source, bookings, payerIds));
    else out.push(buildPrepost(test, source, bookings, payerIds));
  }

  return { source, tests: out, closed: CLOSED_TESTS, at: new Date().toISOString() };
}
