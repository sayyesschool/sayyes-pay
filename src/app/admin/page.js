import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { SESSION_COOKIE, readSession, can } from '@/lib/adminAuth';
import { buildAnalytics, shiftDay, today, loadBookings, slotStartMs } from '@/lib/analytics';
import { OFFER_REASONS } from '@/lib/offerChain';
import { getAdsInsights } from '@/lib/metaAds';
import { Shell } from '@/lib/adminShell';
import { buildCreatives, CREATIVES_SINCE } from '@/lib/creatives';
import { CreativesTab } from '@/lib/creativesView';
import { buildTgPerformance } from '@/lib/tgPerformance';
import { TgPerformanceTab } from '@/lib/tgPerformanceView';
import { buildGooglePerformance } from '@/lib/googlePerformance';
import { GooglePerformanceTab } from '@/lib/googlePerformanceView';
import { buildCohorts } from '@/lib/cohorts';
import { CohortsTab } from '@/lib/cohortsView';
import { buildTests } from '@/lib/abTests';
import { TestsTab } from '@/lib/testsView';

export const dynamic = 'force-dynamic';

// Счётчик открытий страницы появился 12 сентября: до этого верх воронки
// не считался вовсе, и доля «открыли от кликов» за такой период — выдумка.
const TRACKING_SINCE = '2026-09-12';

// Дни, когда воронка была сломана и цифры за них ничего не значат. 21.09 правка
// в learn_easy.html уронила JS на первом экране: страница открывалась, шаги
// не считались, заявок не было вовсе. Реклама при этом шла — 237 кликов и €82
// в никуда. Без этой пометки провал читается как падение конверсии, и через
// месяц кто-нибудь сделает из него неверный вывод.
const BROKEN_DAYS = [
  { from: '2026-09-22', to: '2026-09-23', why: 'воронка не работала: ошибка в скрипте, заявки не создавались' }
];

function brokenInRange(from, to) {
  return BROKEN_DAYS.filter(span => span.from <= to && span.to >= from);
}

const TABS = [
  { key: 'meta', label: 'Перформанс на Мете', owner: true },
  { key: 'telegram', label: 'Перформанс TG', owner: true },
  { key: 'google', label: 'Перформанс Google', owner: true },
  { key: 'creatives', label: 'Креативы', owner: true },
  { key: 'funnel', label: 'Воронка', owner: false },
  { key: 'work', label: 'Заявки и уроки', owner: false },
  { key: 'money', label: 'Финансы', owner: true },
  { key: 'cohorts', label: 'Когорты', owner: true },
  { key: 'tests', label: 'Тесты', owner: true }
];

function money(cents) {
  return Math.round(Number(cents || 0) / 100).toLocaleString('ru-RU') + ' EUR';
}

function euro(value) {
  return Math.round(Number(value || 0)).toLocaleString('ru-RU') + ' EUR';
}

function price(total, count) {
  if (total === null || !count) return '—';

  return euro(total / count);
}

function short(date) {
  return date.slice(8) + '.' + date.slice(5, 7);
}

function link(tab, from, to, source) {
  return '/admin?tab=' + tab + '&from=' + from + '&to=' + to
    + (source && source !== 'all' ? '&source=' + source : '');
}

function monthEdges(back) {
  const now = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
  const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back + 1, 0));

  return { from: first.toISOString().slice(0, 10), to: last.toISOString().slice(0, 10) };
}

export default async function AdminPage({ searchParams }) {
  const store = await cookies();
  const session = await readSession(store.get(SESSION_COOKIE)?.value);

  if (!session) redirect('/admin/login');

  const owner = can(session, 'finance');

  // Аналитика — только для управляющих. Менеджерам туда не нужно,
  // и скрыть пункт в меню недостаточно: адрес можно набрать руками.
  if (!owner) redirect('/admin/work');
  const params = await searchParams;
  const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
  const to = valid(params?.to) ? params.to : today();
  const visible = TABS.filter(tab => owner || !tab.owner);
  const tab = visible.some(item => item.key === params?.tab) ? params.tab : visible[0].key;
  const fallbackFrom = shiftDay(to, -29);
  const from = valid(params?.from) ? params.from : fallbackFrom;
  const sort = ['spend', 'lesson', 'bookings', 'attended'].includes(params?.sort) ? params.sort : 'spend';
  const creatives = tab === 'creatives' ? await buildCreatives({ from, to }) : null;
  const tgPerf = tab === 'telegram' ? await buildTgPerformance({ from, to }) : null;
  const gPerf = tab === 'google' ? await buildGooglePerformance({ from, to }) : null;
  const cohortStep = ['day', 'week', 'month'].includes(params?.step) ? params.step : 'week';
  const cohortSource = ['all', 'meta', 'telegram', 'google', 'organic'].includes(params?.csrc) ? params.csrc : 'all';
  const testsSource = params?.tsrc === 'all' ? 'all' : 'meta';
  const tests = tab === 'tests' ? await buildTests({ source: testsSource }) : null;
  const cohorts = tab === 'cohorts' ? await buildCohorts({ from, to, step: cohortStep, source: cohortSource }) : null;
  const cohortLink = change => '/admin?tab=cohorts&from=' + from + '&to=' + to
    + '&step=' + (change.step || cohortStep) + '&csrc=' + (change.csrc || cohortSource);
  // Ответы «что помешало» из цепочки после пробного (06.11.2026), по дате ответа.
  let offerReasons = null;

  if (tab === 'money') {
    offerReasons = { total: 0, byCode: {} };

    for (const b of await loadBookings()) {
      const r = b.offerReason;
      const day = r && r.at ? String(new Date(new Date(r.at).getTime() + 3 * 3600 * 1000).toISOString()).slice(0, 10) : '';

      if (!r || day < from || day > to) continue;
      offerReasons.total++;
      offerReasons.byCode[r.code] = (offerReasons.byCode[r.code] || 0) + 1;
    }
  }

  // Ведущие (17.11.2026): прошедшие уроки периода по тому, кто их вёл.
  let hostStats = null;

  if (tab === 'work') {
    const rows = {};
    const nowMs = Date.now();

    for (const b of await loadBookings()) {
      if (!b.slot || b.slot === 'no_time' || b.status === 'cancelled') continue;

      const day = String(b.slot).slice(0, 10);
      const start = slotStartMs(b);

      if (day < from || day > to || !start || start > nowMs) continue;

      const key = b.hostUsername || '';
      const r = rows[key] || (rows[key] = { name: b.hostUsername ? (b.hostName || '@' + b.hostUsername) : 'Без ведущего', lessons: 0, attended: 0, noshow: 0, offers: 0, paid: 0 });

      r.lessons++;
      if (b.attended === true) r.attended++;
      if (b.attended === false) r.noshow++;
      if (b.attended === true && b.offer) r.offers++;
      if (b.attended === true && (b.paid || b.introPaid)) r.paid++;
    }

    hostStats = Object.values(rows).sort((a, b) => (a.name === 'Без ведущего') - (b.name === 'Без ведущего') || b.lessons - a.lessons);
  }

  const source = ['meta', 'telegram', 'google', 'organic'].includes(params?.source) ? params.source : 'all';
  const data = await buildAnalytics({ from, to, source });
  const needAds = owner && (tab === 'meta' || tab === 'funnel');
  const ads = needAds ? await getAdsInsights({ from, to }) : null;

  // Верхняя точка воронки — клик по рекламе, если кабинет доступен. Иначе
  // открытие страницы: выше этого мы ничего не видим.
  // Берём именно клики по ссылке. Поле clicks у Меты — это всё вместе с лайками
  // и тапами по профилю, оно раздувало верх воронки почти вдвое.
  const adClicks = ads && ads.ok ? Number(ads.linkClicks || 0) : 0;
  const steps = (ads && ads.ok ? [{ key: 'clicks', label: 'Клик по ссылке в рекламе', value: adClicks }] : [])
    .concat(data.funnel);
  const head = steps[0] ? steps[0].value || 1 : 1;
  const chain = steps.map((step, index) => ({
    ...step,
    prevPct: index === 0 ? null : (steps[index - 1].value ? Math.round((step.value / steps[index - 1].value) * 1000) / 10 : null),
    topPct: index === 0 ? 100 : Math.round((step.value / head) * 1000) / 10
  }));
  const spend = ads && ads.ok ? ads.spend : null;
  const thisMonth = monthEdges(0);
  const prevMonth = monthEdges(1);

  return (
    <Shell session={session} active="admin" activeTab={tab} title={tab === 'tests' ? 'Тесты' : 'Аналитика'}>
        {tab === 'tests' && tests && <TestsTab data={tests} linkFor={src => '/admin?tab=tests&tsrc=' + src} />}
        {tab !== 'tests' && <form className="dates" method="get">
          <input type="hidden" name="tab" value={tab} />
          {tab === 'cohorts' && <input type="hidden" name="step" value={cohortStep} />}
          {tab === 'cohorts' && <input type="hidden" name="csrc" value={cohortSource} />}
          <label className="muted">с</label>
          <input type="date" name="from" defaultValue={from} />
          <label className="muted">по</label>
          <input type="date" name="to" defaultValue={to} />
          {tab === 'money' && (
            <select name="source" defaultValue={source}>
              <option value="all">все источники</option>
              <option value="meta">воронка (Мета)</option>
              <option value="telegram">Telegram</option>
              <option value="google">Google</option>
              <option value="organic">органика</option>
            </select>
          )}
          <button type="submit">Показать</button>
          <span className="quick">
            <a href={link(tab, shiftDay(today(), -6), today(), source)}>7 дней</a>
            <a href={link(tab, shiftDay(today(), -29), today(), source)}>30 дней</a>
            <a href={link(tab, thisMonth.from, thisMonth.to, source)}>этот месяц</a>
            <a href={link(tab, prevMonth.from, prevMonth.to, source)}>прошлый</a>
          </span>
        </form>}

        {tab === 'meta' && (
          <>
            {ads && !ads.ok && (
              <div className="card warn">
                <h2>Кабинет недоступен</h2>
                <p className="muted">{ads.reason}</p>
              </div>
            )}

            {ads && ads.ok && (
              <>
                <div className="card">
                  <h2>Реклама за период</h2>
                  <div className="kpis">
                    <div className="kpi"><b>{euro(ads.spend)}</b><span>расход</span></div>
                    <div className="kpi"><b>{ads.impressions.toLocaleString('ru-RU')}</b><span>показов</span></div>
                    <div className="kpi"><b>{ads.clicks.toLocaleString('ru-RU')}</b><span>кликов</span></div>
                    <div className="kpi"><b>{ads.ctr === null ? '—' : ads.ctr + '%'}</b><span>CTR</span></div>
                    <div className="kpi"><b>{ads.cpc === null ? '—' : ads.cpc + ' EUR'}</b><span>цена клика</span></div>
                    <div className="kpi"><b>{ads.cpm === null ? '—' : ads.cpm + ' EUR'}</b><span>CPM</span></div>
                  </div>
                </div>

                <div className="card">
                  <h2>Что стоят наши цифры</h2>
                  <div className="kpis">
                    <div className="kpi"><b>{price(spend, data.totals.bookings)}</b><span>заявка ({data.totals.bookings} в базе)</span></div>
                    <div className="kpi"><b>{price(spend, data.totals.attended)}</b><span>дошедший ({data.totals.attended})</span></div>
                    <div className="kpi"><b>{price(spend, data.totals.paid)}</b><span>оплата ({data.totals.paid})</span></div>
                    <div className="kpi"><b>{spend ? (data.money.bySource.meta.revenue / 100 / spend).toFixed(2) : '—'}</b><span>окупаемость воронки, EUR на EUR</span></div>
                    <div className="kpi"><b>{ads.leads}</b><span>лидов по данным Меты</span></div>
                    <div className="kpi"><b>{money(data.money.bySource.meta.revenue)}</b><span>выручка с воронки</span></div>
                  </div>
                  <p className="muted">
                    Лиды Меты и заявки в базе почти никогда не совпадают: пиксель считает браузеры,
                    база — людей. Расхождение в полтора-два раза нормально, в разы — повод смотреть события.
                  </p>
                </div>

                <div className="card">
                  <h2>Кампании</h2>
                  <div className="scroll">
                    <table>
                      <thead><tr><th>Кампания</th><th>Расход</th><th>Клики</th><th>Лиды</th><th>Цена лида</th></tr></thead>
                      <tbody>
                        {ads.campaigns.map(row => (
                          <tr key={row.name}>
                            <td>{row.name}</td>
                            <td>{euro(row.spend)}</td>
                            <td>{row.clicks}</td>
                            <td>{row.leads}</td>
                            <td>{row.leads ? euro(row.spend / row.leads) : '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="card">
                  <h2>По дням</h2>
                  <div className="scroll">
                    <table>
                      <thead><tr><th>Дата</th><th>Расход</th><th>Клики</th><th>Лиды Меты</th><th>Заявки в базе</th></tr></thead>
                      <tbody>
                        {data.daily.slice().reverse().map(row => {
                          const day = ads.byDay[row.date];

                          if (!day && !row.bookings) return null;

                          return (
                            <tr key={row.date}>
                              <td>{short(row.date)}</td>
                              <td>{day ? euro(day.spend) : '—'}</td>
                              <td>{day ? day.clicks : '—'}</td>
                              <td>{day ? day.leads : '—'}</td>
                              <td><b>{row.bookings}</b></td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )}
          </>
        )}

        {tab === 'telegram' && tgPerf && (
          <TgPerformanceTab
            data={tgPerf}
            back={link('telegram', from, to)}
            channelForLink={typeof params?.ch === 'string' ? params.ch : ''}
          />
        )}

        {tab === 'google' && gPerf && <GooglePerformanceTab data={gPerf} />}

        {tab === 'cohorts' && cohorts && <CohortsTab data={cohorts} linkFor={cohortLink} />}

        {tab === 'creatives' && creatives && (
          <CreativesTab
            data={creatives}
            sort={sort}
            since={CREATIVES_SINCE}
            sortLink={key => link('creatives', from, to) + '&sort=' + key}
          />
        )}

        {tab === 'funnel' && (
          <>
            <div className="card">
              <h2>Путь от клика до оплаты <span className="muted">· {short(from)} — {short(to)}</span></h2>
              {chain.map(step => (
                <div className="step" key={step.key}>
                  <div className="line">
                    <span>{step.label}</span>
                    <span>
                      <b>{step.value}</b>
                      <span className="muted">
                        {step.prevPct === null ? '' : ' · ' + step.prevPct + '% с прошлого шага'}
                      </span>
                      <b className="topshare">{step.topPct}%</b>
                    </span>
                  </div>
                  <div className="bar"><i style={{ width: Math.max(1, Math.round((step.value / head) * 100)) + '%' }} /></div>
                </div>
              ))}
              <p className="muted">
                Жирный процент справа — доля от самой верхней точки: сколько людей из ста дошло
                до этого шага. Серый — переход с предыдущего шага.
                {ads && ads.ok ? ' Верх воронки — клики по ссылке в объявлении, без лайков и тапов по профилю.' : ' Кабинет недоступен, верх воронки — открытия страницы.'}
                {data.totals.organic > 0 && ' Шаги воронки — только заходы с рекламы; из других источников за период пришло ещё ' + data.totals.organic + '.'}
              </p>
              {brokenInRange(from, to).map(span => (
              <p className="muted bad" key={span.from}>
                {short(span.from)} — {short(span.to)}: {span.why}. Эти дни в расчёте
                участвуют, но переходы за них смысла не имеют — при сравнении периодов
                держите их в уме.
              </p>
            ))}
            {from < TRACKING_SINCE && (
              <p className="muted bad">
                В период попадают дни до {short(TRACKING_SINCE)} — тогда открытия страницы
                не считались вовсе, счётчик стоял только на переходах между экранами.
                Первый шаг за такой период занижен, а его доля от кликов ничего не значит.
                Берите период с {short(TRACKING_SINCE)}.
              </p>
            )}
            </div>

            <div className="card">
              <h2>Экран за экраном</h2>
              <div className="scroll">
                <table>
                  <thead><tr><th>Экран</th><th>Людей</th><th>От первого</th><th>С прошлого</th></tr></thead>
                  <tbody>
                    {data.screens.map((row, index) => {
                      const first = data.screens[0].value;
                      const prev = index === 0 ? null : data.screens[index - 1].value;

                      if (!row.value && index > 2) return null;

                      return (
                        <tr key={row.key}>
                          <td>{row.label}</td>
                          <td><b>{row.value}</b></td>
                          <td>{first ? Math.round((row.value / first) * 1000) / 10 + '%' : '—'}</td>
                          <td>{prev ? Math.round((row.value / prev) * 1000) / 10 + '%' : '—'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className="muted">
                Каждая строка — экран, который человек реально увидел. Здесь видно, какой именно
                экран съедает людей: до 12 сентября первый экран не считался, в старых периодах
                проценты от него смысла не имеют.
              </p>
            </div>

            <div className="card">
              <h2>Шаги воронки по дням</h2>
              <div className="scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Дата</th><th>Люди, кликнули</th><th>Открыли 1-й экран</th><th>Прошли 1-й экран</th><th>Время</th><th>Контакты</th>
                      <th>Записались</th><th>Подтвердили в боте</th><th>Пришли на урок</th><th>Оплатили</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.daily.filter(row => row.visits || row.metaBookings).reverse().map(row => {
                      // Сквозная конверсия от клика по ссылке в рекламе (08.12.2026, решение Димы).
                      const day = ads && ads.ok && ads.byDay ? ads.byDay[row.date] : null;
                      const clicks = day ? Number(day.uniqueLinkClicks || day.linkClicks || 0) : 0;
                      const cp = v => (clicks ? (Math.round((v / clicks) * 1000) / 10).toLocaleString('ru-RU') + '%' : '—');
                      const ahead = row.metaLessonsAhead > 0;

                      return (
                        <tr key={row.date}>
                          <td>{short(row.date)}</td>
                          <td>{day ? clicks : '—'}</td>
                          <td>{cp(row.visits)}</td>
                          <td>{cp(row.passedFirst)}</td>
                          <td>{cp(row.slots)}</td>
                          <td>{cp(row.contacts)}</td>
                          <td><b>{cp(row.metaBookings)}</b></td>
                          <td>{cp(row.metaConfirmed)}{ahead ? '…' : ''}</td>
                          <td>{cp(row.metaAttended)}{ahead ? '…' : ''}</td>
                          <td>{cp(row.metaPaid)}{ahead ? '…' : ''}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className="muted">
                Все проценты - от уникальных людей, кликнувших по ссылке в рекламе Meta за этот день (Meta: unique link clicks).
                Экраны с 08.12.2026 считаются один раз на человека в сутки; до этого первый экран считал загрузки страницы,
                поэтому «открыли» в старых днях больше 100%.
                Экраны - только заходы из Меты. Записались, подтвердили, пришли, оплатили - судьба заявок из Меты, созданных в этот день.
                «…» - у части заявок дня урок ещё впереди, цифра будет расти. Без доступа к кабинету Meta проценты не считаются.
              </p>
            </div>

            {Object.entries(data.segments).map(([field, rows]) => rows.length > 0 && (
              <div className="card" key={field}>
                <h2>{field}</h2>
                <div className="scroll">
                  <table>
                    <thead><tr><th>{field}</th><th>Заявок</th><th>Дошли</th><th>Доходимость</th><th>Оплат</th></tr></thead>
                    <tbody>
                      {rows.map(row => (
                        <tr key={row.value}>
                          <td>{row.value}</td>
                          <td>{row.bookings}</td>
                          <td>{row.attended}</td>
                          <td>{row.attendedPct === null ? '—' : row.attendedPct + '%'}</td>
                          <td>{row.paid}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ))}
          </>
        )}

        {tab === 'work' && (
          <>
            <div className="card">
              <h2>Итоги периода</h2>
              <div className="kpis">
                <div className="kpi"><b>{data.totals.bookings}</b><span>заявок</span></div>
                <div className="kpi"><b>{data.totals.lessons}</b><span>уроков в расписании</span></div>
                <div className="kpi"><b className="ok">{data.totals.attended}</b><span>пришли</span></div>
                <div className="kpi"><b>{data.totals.noshow}</b><span>не пришли</span></div>
                <div className="kpi"><b className={data.totals.unmarked ? 'bad' : ''}>{data.totals.unmarked}</b><span>без отметки</span></div>
                <div className="kpi"><b>{data.totals.cancelled}</b><span>отмен</span></div>
                {owner && <div className="kpi"><b>{money(data.money.revenue)}</b><span>выручка, {data.money.payments} оплат</span></div>}
                {owner && <div className="kpi"><b>{data.money.direct} из {data.money.payments}</b><span>прямых через Stripe</span></div>}
              </div>
            </div>

            <div className="card">
              <h2>Уроки по дням</h2>
              <div className="scroll">
                <table>
                  <thead>
                    <tr><th>Дата</th><th>Уроков</th><th>Пришли</th><th>Не пришли</th><th>Без отметки</th><th>Оплат</th></tr>
                  </thead>
                  <tbody>
                    {data.lessons.filter(row => row.lessons > 0).reverse().map(row => (
                      <tr key={row.date}>
                        <td>{short(row.date)}</td>
                        <td>{row.lessons}</td>
                        <td className={row.attended ? 'ok' : ''}>{row.attended}</td>
                        <td>{row.noshow}</td>
                        <td className={row.unmarked ? 'bad' : ''}>{row.unmarked}</td>
                        <td>{row.paid}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {hostStats && (
              <div className="card">
                <h2>По ведущим</h2>
                {hostStats.length === 0 ? (
                  <p className="muted">За период прошедших уроков нет.</p>
                ) : (
                  <div className="scroll">
                    <table>
                      <thead>
                        <tr>
                          <th>Ведущий</th><th>Уроков</th><th>Пришли</th><th>Не пришли</th><th>Доходимость</th>
                          <th>Оффер запущен</th>{owner && <th>Оплатили</th>}{owner && <th>Оплата от пришедших</th>}
                        </tr>
                      </thead>
                      <tbody>
                        {hostStats.map(r => (
                          <tr key={r.name}>
                            <td>{r.name}</td>
                            <td>{r.lessons}</td>
                            <td className={r.attended ? 'ok' : ''}>{r.attended}</td>
                            <td>{r.noshow}</td>
                            <td>{r.attended + r.noshow ? Math.round(r.attended / (r.attended + r.noshow) * 100) + '%' : '—'}</td>
                            <td>{r.offers} из {r.attended}</td>
                            {owner && <td>{r.paid}</td>}
                            {owner && <td>{r.attended ? Math.round(r.paid / r.attended * 100) + '%' : '—'}</td>}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <p className="muted">
                  Ведущих отмечают с 17.11.2026: более ранние уроки попадают в «Без ведущего». Доходимость считается
                  от отмеченных уроков (пришёл или не пришёл), оплата - любая оплата пришедших на пробный.
                </p>
              </div>
            )}

            <div className={'card' + (data.health.unmarkedOld ? ' warn' : '')}>
              <h2>Что требует внимания</h2>
              {/* Каждая цифра — ссылка в «Управление» с тем же фильтром:
                  увидеть счётчик мало, нужно посмотреть, кто за ним стоит. */}
              <div className="kpis">
                <a className="kpi" href="/admin/work?filter=unmarked-old"><b className={data.health.unmarkedOld ? 'bad' : ''}>{data.health.unmarkedOld}</b><span>уроков без отметки старше суток</span></a>
                <a className="kpi" href="/admin/work?filter=pending"><b>{data.health.pending}</b><span>заявок без времени</span></a>
                <a className="kpi" href="/admin/work?filter=revive"><b>{data.health.reviveQueue}</b><span>в очереди реанимации</span></a>
                <a className="kpi" href="/admin/work?filter=no-chat"><b>{data.health.noChat}</b><span>без чата с ботом</span></a>
                <a className="kpi" href="/admin/work?filter=no-email"><b>{data.health.noEmail}</b><span>без почты</span></a>
                <a className="kpi" href="/admin/work?filter=no-contact"><b className={data.health.noContact ? 'bad' : ''}>{data.health.noContact}</b><span>вообще без контактов</span></a>
              </div>
              <p className="muted">Эти счётчики — по всей базе, а не только за выбранный период. Нажмите на число, чтобы увидеть список.</p>
            </div>
          </>
        )}

        {tab === 'money' && offerReasons && (
          <div className="card">
            <h2>Почему не купили спецпредложение</h2>
            {offerReasons.total === 0 ? (
              <p className="muted">За период ответов на вопрос «что помешало» нет.</p>
            ) : (
              <table>
                <tbody>
                  {Object.entries(OFFER_REASONS).map(([code, text]) => (
                    <tr key={code}><td>{text}</td><td>{offerReasons.byCode[code] || 0}</td></tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="muted">Ответы кнопками на сообщение 4 цепочки после пробного урока (только в боте; ответы на письма сюда не попадают).</p>
          </div>
        )}

        {tab === 'money' && (
          <>
            <div className="card">
              <h2>Откуда деньги</h2>
              <div className="kpis">
                <div className="kpi">
                  <b>{money(data.money.bySource.meta.revenue)}</b>
                  <span>воронка, {data.money.bySource.meta.count} оплат</span>
                </div>
                <div className="kpi">
                  <b>{money(data.money.bySource.telegram.revenue)}</b>
                  <span>Telegram, {data.money.bySource.telegram.count} оплат</span>
                </div>
                <div className="kpi">
                  <b>{money(data.money.bySource.google.revenue)}</b>
                  <span>Google, {data.money.bySource.google.count} оплат</span>
                </div>
                <div className="kpi">
                  <b>{money(data.money.bySource.organic.revenue)}</b>
                  <span>органика, {data.money.bySource.organic.count} оплат</span>
                </div>
              </div>
              <p className="muted">
                Воронка — оплаты, привязанные к заявке: эти люди пришли с рекламы, и только они
                имеют отношение к её окупаемости. Органика — старые ученики, счета и переводы
                мимо воронки. Ниже всё считается по выбранному источнику
                {source === 'all' ? ' (сейчас по всем).' : source === 'meta' ? ' (сейчас только Мета).' : source === 'telegram' ? ' (сейчас только Telegram).' : source === 'google' ? ' (сейчас только Google).' : ' (сейчас только органика).'}
              </p>
            </div>

            <div className="card">
              <h2>Деньги за период</h2>
              <div className="kpis">
                <div className="kpi"><b>{money(data.money.revenue)}</b><span>выручка</span></div>
                <div className="kpi"><b>{data.money.payments}</b><span>оплат</span></div>
                <div className="kpi"><b>{money(data.money.averageCheck)}</b><span>средний чек</span></div>
                <div className="kpi"><b>{data.money.direct} из {data.money.payments}</b><span>прямых через Stripe</span></div>
                <div className="kpi"><b>{money(data.money.monthRevenue)}</b><span>за текущий месяц, {data.money.monthPayments} шт.</span></div>
                <div className="kpi"><b>{data.money.attendedToPaid === null ? '—' : data.money.attendedToPaid + '%'}</b><span>дошли и оплатили</span></div>
              </div>
              <p className="muted">
                Прямая оплата — по ссылке из бота: она видна в Stripe и уходит в рекламу как Purchase.
                «Мимо кассы» проводит менеджер руками, и в аналитике рекламы её нет.
              </p>
            </div>

            <div className="card">
              <h2>Когда платят</h2>
              <div className="kpis">
                <div className="kpi">
                  <b>{data.money.medianHoursToPay === null ? '—' : data.money.medianHoursToPay + ' ч'}</b>
                  <span>медиана от урока до первой оплаты</span>
                </div>
                <div className="kpi"><b>{data.money.paidWithinDay}</b><span>первых оплат в первые сутки после урока</span></div>
              </div>
              <p className="muted">
                Спецпредложение живёт трое суток. Если медиана уезжает к концу окна, ссылку отправляют поздно.
              </p>
            </div>

            {data.money.byPack.length > 0 && (
              <div className="card">
                <h2>Что покупают</h2>
                <div className="scroll">
                  <table>
                    <thead><tr><th>Пакет</th><th>Оплат</th><th>Сумма</th><th>Средний чек</th></tr></thead>
                    <tbody>
                      {data.money.byPack.map(row => (
                        <tr key={row.label}>
                          <td>{row.label}</td>
                          <td>{row.count}</td>
                          <td>{money(row.amount)}</td>
                          <td>{money(row.amount / row.count)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="card">
              <h2>Деньги по дням</h2>
              <div className="scroll">
                <table>
                  <thead><tr><th>Дата</th><th>Оплат</th><th>Сумма</th></tr></thead>
                  <tbody>
                    {data.money.byDay.filter(row => row.count > 0).reverse().map(row => (
                      <tr key={row.date}>
                        <td>{short(row.date)}</td>
                        <td>{row.count}</td>
                        <td><b>{money(row.amount)}</b></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="card">
              <h2>Все оплаты периода</h2>
              <div className="scroll">
                <table>
                  <thead><tr><th>Когда</th><th>Пакет</th><th>Сумма</th><th>Как</th><th>Заявка</th></tr></thead>
                  <tbody>
                    {data.money.list.map(row => (
                      <tr key={row.at + (row.pi || row.bookingId || '')}>
                        <td>{String(row.at).slice(8, 10)}.{String(row.at).slice(5, 7)}</td>
                        <td>{row.label || 'пакет'}</td>
                        <td>{money(row.amount)}</td>
                        <td>{row.via || 'Stripe'}</td>
                        <td>{row.bookingId || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {data.money.list.length === 0 && <p className="muted">За этот период оплат не было.</p>}
            </div>
          </>
        )}

        {tab !== 'tests' && (
          <p className="muted">
            Период: {data.range.from} — {data.range.to} ({data.range.days} дн.). Границы суток — в поясе
            расписания (UTC+3), как в боте. Архивные и тестовые заявки в расчёт не идут.
          </p>
        )}
    </Shell>
  );
}
