import { kvGet, kvSet, getBookedSlots, addBookedSlot, removeBookedSlot } from '@/lib/redis';

// Ручное управление расписанием для управляющих.
//
// Закрытие слота реализовано через тот же список занятых времён, что и записи:
// тогда воронка, бот и серверная проверка при брони начинают считать его занятым
// сразу, без правки кода в трёх местах. Отдельный список нужен только затем,
// чтобы отличать «закрыто руками» от «занято учеником» и уметь открывать обратно.
const KEY = 'schedule:blocked';

export async function getBlocked() {
  const stored = await kvGet(KEY);

  return Array.isArray(stored) ? stored : [];
}

async function saveBlocked(list) {
  await kvSet(KEY, list);
}

// --- Журнал расписания ---
// 08.12.2026 у Яны (6yzv73eu) нельзя было вернуть запись: её 19:00 кто-то закрыл
// вручную, а кто и когда, система не знала. Теперь каждое закрытие, открытие
// и смена часов работы пишется сюда: кто, когда, какие слоты.
const LOG_KEY = 'schedule:log';
const LOG_MAX = 500;

export async function getScheduleLog() {
  const stored = await kvGet(LOG_KEY);

  return Array.isArray(stored) ? stored : [];
}

async function logSchedule(entry) {
  try {
    const log = await getScheduleLog();

    log.unshift({ at: new Date().toISOString(), ...entry });
    await kvSet(LOG_KEY, log.slice(0, LOG_MAX));
  } catch (e) {
    console.error('Schedule log error:', e);
  }
}

// Кто последним закрыл слот: запись журнала или null, если закрыли до журнала.
export async function whoClosed(slotKey) {
  const log = await getScheduleLog();

  return log.find(item => (item.action === 'close' || item.action === 'hours') && (item.slots || []).includes(slotKey)) || null;
}

export async function isBlocked(slotKey) {
  return (await getBlocked()).includes(slotKey);
}

export async function blockSlots(slotKeys, by, { log = true } = {}) {
  const blocked = await getBlocked();
  const booked = await getBookedSlots();
  let closed = 0;
  const changed = [];

  for (const key of slotKeys) {
    if (booked.includes(key)) continue;

    if (!blocked.includes(key)) blocked.push(key);

    await addBookedSlot(key);
    changed.push(key);
    closed++;
  }

  await saveBlocked(blocked);
  if (log && changed.length) await logSchedule({ action: 'close', by: by || '?', slots: changed });

  return { ok: true, message: 'Закрыто слотов: ' + closed, by };
}

export async function openSlots(slotKeys, by, { log = true } = {}) {
  const blocked = await getBlocked();
  let opened = 0;
  const changed = [];

  for (const key of slotKeys) {
    // Открываем только то, что сами закрывали: чужая запись так не исчезнет.
    if (!blocked.includes(key)) continue;

    await removeBookedSlot(key);
    changed.push(key);
    opened++;
  }

  await saveBlocked(blocked.filter(key => !slotKeys.includes(key)));
  if (log && changed.length) await logSchedule({ action: 'open', by: by || '?', slots: changed });

  return { ok: true, message: 'Открыто слотов: ' + opened };
}

// --- Часы работы по дням недели ---
//
// Раньше расписание правилось только поштучно и только на конкретную дату:
// чтобы суббота работала с 15:00, приходилось закрывать тринадцать слотов,
// и на следующую субботу всё заново. Здесь задаётся правило на день недели,
// а закрытия раскладываются вперёд на несколько недель тем же механизмом,
// что и ручные — через общий список занятых времён. Поэтому воронка, бот
// и серверная проверка при брони узнают о нём без единой правки кода.
const WEEK_KEY = 'schedule:weekhours';

// Та же сетка, что в админке и в воронке.
const GRID = [];

for (let h = 10; h <= 20; h++) {
  GRID.push(String(h).padStart(2, '0') + ':00');
  if (h < 20) GRID.push(String(h).padStart(2, '0') + ':30');
}

export async function getWeekHours() {
  const stored = await kvGet(WEEK_KEY);

  return stored && typeof stored === 'object' ? stored : {};
}

// dow: 0 — воскресенье, 6 — суббота. Пустые from/to снимают правило.
export async function setWeekHours(dow, from, to, weeks = 8, by) {
  const hours = await getWeekHours();
  const key = String(Number(dow));

  if (!from || !to) delete hours[key];
  else hours[key] = { from, to };

  await kvSet(WEEK_KEY, hours);

  return applyWeekHours(hours, weeks, { by, dow: key, from, to });
}

// Раскладываем правило на ближайшие недели. Слот вне интервала закрываем,
// слот внутри — открываем, но только если его закрывали мы сами: чужую запись
// и ручное закрытие менеджера правило не трогает.
export async function applyWeekHours(hours, weeks = 8, meta = null) {
  const rules = hours || (await getWeekHours());
  const days = Object.keys(rules);

  if (!days.length) return { ok: true, message: 'Правил по дням недели нет' };

  const toClose = [];
  const toOpen = [];
  const today = new Date();

  for (let i = 0; i < weeks * 7; i++) {
    const date = new Date(today.getTime() + i * 24 * 60 * 60 * 1000);
    const rule = rules[String(date.getDay())];

    if (!rule) continue;

    const ymd = date.getFullYear() + '-'
      + String(date.getMonth() + 1).padStart(2, '0') + '-'
      + String(date.getDate()).padStart(2, '0');

    for (const time of GRID) {
      const slot = ymd + '_' + time;

      if (time < rule.from || time >= rule.to) toClose.push(slot);
      else toOpen.push(slot);
    }
  }

  // Слоты, которые правило закрыло бы и которые уже закрыты, в журнал не пишем:
  // в журнале только то, что правило действительно поменяло.
  const before = await getBlocked();
  const opened = await openSlots(toOpen, null, { log: false });
  const closed = await blockSlots(toClose, 'расписание', { log: false });

  if (meta) {
    const after = await getBlocked();

    await logSchedule({
      action: 'hours', by: meta.by || '?', dow: meta.dow,
      from: meta.from || '', to: meta.to || '',
      slots: after.filter(key => !before.includes(key)),
      openedSlots: before.filter(key => !after.includes(key))
    });
  }

  return { ok: true, message: 'Часы применены. ' + closed.message };
}
