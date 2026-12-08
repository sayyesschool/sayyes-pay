import { NextResponse } from 'next/server';
import { kvSet, kvGet, kvSeenFirstTime } from '@/lib/redis';

// Сутки считаем в базовом поясе расписания (UTC+3) — в нём живут слоты,
// сводка бота и аналитика админки. Раньше здесь стояла дата UTC, и всё,
// что случалось с 00:00 до 03:00 МСК, ложилось во вчерашний день:
// экраны воронки и заявки разъезжались на ровном месте.
const TZ_OFFSET_MS = 3 * 60 * 60 * 1000;

// Источник приходит из воронки (VISIT_SOURCE в learn_easy.html). Чистим его
// сами: в счётчик попадает только то, что мы сами и записали бы, — иначе любой
// желающий сможет насыпать в отчёт произвольных ключей.
function cleanSource(value) {
  const src = String(value || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 20);

  return src || 'unknown';
}

export async function POST(request) {
  try {
    const { step, src, ad, vid, ch } = await request.json();

    if (!step) return NextResponse.json({ error: 'Missing step' }, { status: 400 });

    let name = String(step).slice(0, 40);
    const day = new Date(Date.now() + TZ_OFFSET_MS).toISOString().slice(0, 10);

    // Открытие страницы и человек — не одно и то же. За 17–21 сентября Мета
    // насчитала 441 клик, а счётчик — 597 открытий: один человек открывает
    // ссылку во встроенном браузере Instagram, потом жмёт «открыть в Safari»,
    // перезагружает, возвращается назад. Метка в самой странице этого не ловит:
    // в другом браузере своё хранилище. Зато fbclid переезжает вместе со ссылкой,
    // поэтому считаем по нему — а у заходов без него берём метку из localStorage.
    //
    // Повторный заход не пропадает: он пишется как landing_repeat, и видно,
    // сколько раз люди возвращались.
    //
    // 08.12.2026: эта проверка не работала с 21.09 - воронка шлёт имя шага ('landing'),
    // а здесь сравнивалось с '1'. Открытий из Меты выходило в 1,4-1,8 раза больше кликов.
    // Теперь каждый шаг считается один раз на человека в сутки (по fbclid или метке
    // из localStorage): в аналитике - уникальные люди, а не загрузки страницы.
    // Повтор первого экрана пишется как landing_repeat, повторы остальных шагов не считаем.
    if (vid && name !== 'landing_repeat') {
      const visitor = String(vid).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);

      if (visitor) {
        const stepKey = name === '1' ? 'landing' : name;
        const first = await kvSeenFirstTime('track:u:' + day + ':' + stepKey, visitor, 60 * 60 * 48);

        if (!first) {
          if (stepKey !== 'landing') return NextResponse.json({ ok: true, repeat: true });
          name = 'landing_repeat';
        }
      }
    }
    const key = 'track:' + day;
    const data = await kvGet(key) || {};

    // Общий счётчик остаётся прежним: на него смотрят админка и старые отчёты.
    // Разрез по источнику пишем рядом отдельными ключами вида landing|meta.
    data[name] = (data[name] || 0) + 1;

    const bucket = name + '|' + cleanSource(src);

    data[bucket] = (data[bucket] || 0) + 1;

    // Разрез по объявлению — третий набор ключей, через собаку: landing@120253052490740019.
    // Появляется только у тех объявлений, где в параметрах ссылки есть макрос ad_id.
    const adId = String(ad || '').replace(/[^0-9]/g, '').slice(0, 20);

    if (adId) {
      const adBucket = name + '@' + adId;

      data[adBucket] = (data[adBucket] || 0) + 1;
    }

    // Разрез по каналу Telegram (посевы, с 10.10.2026): landing#cyprus_kipr.
    // Канал приходит из параметра startapp ссылки t.me/SY_school_bot/app?startapp=<канал>.
    const channel = String(ch || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);

    if (channel) {
      const chBucket = name + '#' + channel;

      data[chBucket] = (data[chBucket] || 0) + 1;
    }

    await kvSet(key, data, 60 * 60 * 24 * 90);

    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error('Track error:', e);

    // Трекер никогда не должен ронять воронку: молча отвечаем ok.
    return NextResponse.json({ ok: true });
  }
}
