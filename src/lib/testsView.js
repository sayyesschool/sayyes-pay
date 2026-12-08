// Вкладка «Аналитика → Тесты» (макет согласован Димой 08.12.2026, снимки вариантов - по его просьбе).
const CSS = [
  '.syad .thead{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap}',
  '.syad .thead h2{margin:0 0 2px}',
  '.syad .ab td .p{color:#71717a;font-weight:400;margin-left:4px}',
  '.syad .ab td:first-child{white-space:normal}',
  '.syad .ab tr.main td{background:#faf5ff;font-weight:700}',
  '.syad .delta.up{color:#15803d;font-weight:700}.syad .delta.dn{color:#b91c1c;font-weight:700}.syad .delta.eq{color:#71717a}',
  '.syad .prog{margin:12px 0 4px}.syad .prog .line{display:flex;justify-content:space-between;font-size:13px}',
  '.syad .prog .bar{height:8px;border-radius:6px;background:#ececf0;overflow:hidden}.syad .prog .bar i{display:block;height:100%;background:#6d28d9}',
  '.syad .verdict{border-radius:12px;padding:10px 12px;font-size:14px;margin-top:12px}',
  '.syad .verdict b{display:block;margin-bottom:2px}',
  '.syad .verdict.wait{background:#fef9c3;color:#713f12}.syad .verdict.ok{background:#dcfce7;color:#166534}.syad .verdict.bad{background:#fee2e2;color:#991b1b}',
  '.syad .rules{font-size:12px;color:#71717a;margin-top:8px}',
  '.syad .seg{display:inline-flex;border:1px solid #e4e4e7;border-radius:9px;overflow:hidden;font-size:13px}',
  '.syad .seg a{padding:5px 10px;color:#3f3f46}.syad .seg a.on{background:#16161a;color:#fff}',
  '.syad .shots{display:flex;gap:14px;flex-wrap:wrap;margin:12px 0 4px}',
  '.syad .shots .grp{display:flex;flex-direction:column;gap:6px}',
  '.syad .shots .grp > b{font-size:13px}',
  '.syad .shots .imgs{display:flex;gap:8px}',
  '.syad .shots a{display:block;width:120px;color:#71717a;font-size:11px;line-height:1.3}',
  '.syad .shots img{display:block;width:120px;height:auto;border:1px solid #e4e4e7;border-radius:12px;margin-bottom:4px}',
  '.syad .daybars{display:grid;grid-template-columns:52px 1fr 1fr;gap:4px 10px;font-size:12px;align-items:center;padding:10px 12px}',
  '.syad .daybars .h{color:#71717a}',
  '.syad .daybars .cell{display:flex;gap:6px;align-items:center}',
  '.syad .mini{flex:1;height:8px;border-radius:4px;background:#ececf0;overflow:hidden}.syad .mini i{display:block;height:100%}',
  '.syad .mini.a i{background:#a1a1aa}.syad .mini.b i{background:#6d28d9}',
  '@media (max-width:640px){.syad .ab td,.syad .ab th{padding:6px 3px;font-size:12.5px}.syad .ab td .p{display:block;margin:0}.syad .shots a,.syad .shots img{width:96px}}'
].join('\n');

const pctOf = (x, n) => n ? Math.round(x / n * 100) : null;
const short = d => d.slice(8) + '.' + d.slice(5, 7);

function Cell({ x, n, bold }) {
  const p = pctOf(x, n);

  return <td>{bold ? <b>{x}</b> : x}{p !== null && <span className="p">{p}%</span>}</td>;
}

function Delta({ a, na, b, nb, few }) {
  const pa = pctOf(a, na);
  const pb = pctOf(b, nb);

  if (few) return <td className="delta eq">мало</td>;
  if (pa === null || pb === null) return <td className="delta eq">-</td>;
  const d = pb - pa;

  return <td className={'delta ' + (d >= 3 ? 'up' : d <= -3 ? 'dn' : 'eq')}>{(d > 0 ? '+' : '') + d} п.п.</td>;
}

function Shots({ images }) {
  if (!images || !images.length) return null;
  const groups = [];

  for (const img of images) {
    let g = groups.find(x => x.name === img.group);

    if (!g) groups.push(g = { name: img.group, items: [] });
    g.items.push(img);
  }

  return (
    <div className="shots">
      {groups.map(g => (
        <div className="grp" key={g.name}>
          <b>{g.name}</b>
          <div className="imgs">
            {g.items.map(img => (
              <a key={img.src} href={img.src} target="_blank" rel="noreferrer">
                <img src={img.src} alt={img.label} loading="lazy" />
                {img.label}
              </a>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function AbCard({ t }) {
  const { a, b } = t.arms;
  const progress = Math.min(100, Math.round(t.nMin / t.need * 100));
  const prob = t.prob === null ? null : Math.round(t.prob * 100);
  const day = Math.min(t.dayN, t.plannedDays);
  let text;

  if (t.verdict.title === 'Пока рано') {
    text = a.entry + b.entry === 0
      ? 'Данных пока нет.'
      : 'B ' + (t.diffPp >= 0 ? 'впереди' : 'позади') + ' на ' + Math.abs(t.diffPp || 0) + ' п.п.'
        + (prob !== null ? ', вероятность, что B лучше A, - ' + prob + '%' : '')
        + '. Решение после ' + t.need + ' на ветку (~' + short(t.end) + ').';
  } else {
    text = 'Разница ' + (t.diffPp > 0 ? '+' : '') + t.diffPp + ' п.п.' + (prob !== null ? ', вероятность, что B лучше A, - ' + prob + '%.' : '.');
  }

  return (
    <div className="card">
      <div className="thead">
        <div>
          <h2>{t.title}</h2>
          <div className="muted">{t.note} · старт {short(t.start)} · день {day} из {t.plannedDays} · вердикт ~{short(t.end)}</div>
        </div>
        <span className={'tag ' + t.verdict.kind}>{t.verdict.kind === 'wait' ? 'идёт' : t.verdict.title}</span>
      </div>

      <Shots images={t.images} />

      <div className="muted" style={{ marginTop: 8 }}>A - {t.armLabels.a}, B - {t.armLabels.b}</div>
      <div className="scroll">
        <table className="ab" style={{ marginTop: 4 }}>
          <thead><tr><th></th><th>A</th><th>B</th><th>±</th></tr></thead>
          <tbody>
            <tr><td>{t.entryLabel}</td><td>{a.entry}</td><td>{b.entry}</td><td className="delta eq">-</td></tr>
            <tr className="main"><td>{t.mainLabel}</td><Cell x={a.main} n={a.entry} /><Cell x={b.main} n={b.entry} /><Delta a={a.main} na={a.entry} b={b.main} nb={b.entry} /></tr>
            <tr><td>Записались</td><Cell x={a.booked} n={a.entry} /><Cell x={b.booked} n={b.entry} /><Delta a={a.booked} na={a.entry} b={b.booked} nb={b.entry} /></tr>
            <tr><td>Подтвердили</td><Cell x={a.confirmed} n={a.booked} /><Cell x={b.confirmed} n={b.booked} /><Delta a={a.confirmed} na={a.booked} b={b.confirmed} nb={b.booked} /></tr>
            <tr><td>Прошло уроков · пришли</td><td>{a.past} · <Pct x={a.attended} n={a.past} /></td><td>{b.past} · <Pct x={b.attended} n={b.past} /></td><Delta a={a.attended} na={a.past} b={b.attended} nb={b.past} few={a.past < 7 || b.past < 7} /></tr>
            <tr><td>Оплатили пакет</td><td>{a.paid}</td><td>{b.paid}</td><td className="delta eq">{a.paid + b.paid < 7 ? 'мало' : ''}</td></tr>
            <tr><td>Впереди уроков</td><td>{a.ahead}</td><td>{b.ahead}</td><td></td></tr>
          </tbody>
        </table>
      </div>

      <div className="prog">
        <div className="line"><span>Набрано: {a.entry} и {b.entry} из {t.need} на ветку</span><span className="muted">{progress}%</span></div>
        <div className="bar"><i style={{ width: progress + '%' }} /></div>
      </div>
      <div className={'verdict ' + t.verdict.kind}><b>{t.verdict.title}</b>{text}</div>
      <div className="rules">Правило: {t.rule}</div>

      <details className="sub" style={{ marginTop: 12 }}>
        <summary>По дням: {t.mainLabel.toLowerCase()} / {t.entryLabel.toLowerCase()}</summary>
        <div className="daybars">
          <span className="h">день</span><span className="h">A</span><span className="h">B</span>
          {t.byDay.map(r => {
            const pa = pctOf(r.a.main, r.a.entry);
            const pb = pctOf(r.b.main, r.b.entry);

            return [
              <span key={r.day + 'd'}>{short(r.day)}</span>,
              <span key={r.day + 'a'} className="cell"><span className="mini a"><i style={{ width: (pa || 0) + '%' }} /></span>{pa === null ? '-' : pa + '%'} <span className="muted">({r.a.entry})</span></span>,
              <span key={r.day + 'b'} className="cell"><span className="mini b"><i style={{ width: (pb || 0) + '%' }} /></span>{pb === null ? '-' : pb + '%'} <span className="muted">({r.b.entry})</span></span>
            ];
          })}
        </div>
      </details>

      <details className="sub">
        <summary>По объявлениям</summary>
        {t.ads.length ? (
          <div className="scroll" style={{ padding: '6px 12px 10px' }}>
            <table>
              <thead><tr><th>Объявление</th><th>A: экран → контакты</th><th>B: экран → контакты</th></tr></thead>
              <tbody>
                {t.ads.map(ad => (
                  <tr key={ad.id}>
                    <td>{ad.name}</td>
                    <td>{ad.a.entry} → {ad.a.main} <span className="muted">{pctOf(ad.a.main, ad.a.entry) === null ? '' : pctOf(ad.a.main, ad.a.entry) + '%'}</span></td>
                    <td>{ad.b.entry} → {ad.b.main} <span className="muted">{pctOf(ad.b.main, ad.b.entry) === null ? '' : pctOf(ad.b.main, ad.b.entry) + '%'}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <div className="muted" style={{ padding: '10px 12px' }}>Пока нет данных по объявлениям.</div>}
      </details>
    </div>
  );
}

function Pct({ x, n }) {
  const p = pctOf(x, n);

  return <>{x}{p !== null && <span className="p">{p}%</span>}</>;
}

function PrepostCard({ t }) {
  const bf = t.before;
  const af = t.after;
  const progress = Math.min(100, Math.round(af.past / t.need * 100));

  return (
    <div className="card">
      <div className="thead">
        <div>
          <h2>{t.title}</h2>
          <div className="muted">{t.note} · уроки с {short(t.deployed)} против {t.beforeDays} дней до</div>
        </div>
        <span className={'tag ' + t.verdict.kind}>{t.verdict.kind === 'wait' ? 'идёт' : t.verdict.title}</span>
      </div>

      <Shots images={t.images} />

      <div className="scroll">
        <table className="ab" style={{ marginTop: 10 }}>
          <thead><tr><th></th><th>До</th><th>После</th><th>±</th></tr></thead>
          <tbody>
            <tr className="main"><td>Пришли на урок</td><td>{bf.attended} из {bf.past}<span className="p">{pctOf(bf.attended, bf.past) ?? '-'}%</span></td><td>{af.attended} из {af.past}<span className="p">{pctOf(af.attended, af.past) ?? '-'}%</span></td><Delta a={bf.attended} na={bf.past} b={af.attended} nb={af.past} /></tr>
            <tr><td>Подтвердили</td><td>{bf.confirmed} из {bf.booked}</td><td>{af.confirmed} из {af.booked}</td><Delta a={bf.confirmed} na={bf.booked} b={af.confirmed} nb={af.booked} /></tr>
            <tr><td>Оплатили пакет</td><td>{bf.paid}</td><td>{af.paid}</td><td className="delta eq">{bf.paid + af.paid < 7 ? 'мало' : ''}</td></tr>
            <tr><td>Впереди уроков</td><td></td><td>{af.ahead}</td><td></td></tr>
          </tbody>
        </table>
      </div>

      <div className="prog">
        <div className="line"><span>Набрано: {af.past} уроков из {t.need}</span><span className="muted">{progress}%</span></div>
        <div className="bar"><i style={{ width: progress + '%' }} /></div>
      </div>
      <div className={'verdict ' + t.verdict.kind}><b>{t.verdict.title}</b>{t.verdict.kind === 'wait' && af.past < t.need ? 'Решение на ' + t.need + ' уроках.' : ''}</div>
      <div className="rules">Правило: {t.rule}</div>
    </div>
  );
}

export function TestsTab({ data, linkFor }) {
  const at = new Date(new Date(data.at).getTime() + 3 * 3600 * 1000).toISOString();

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: CSS }} />
      <div className="dates">
        <span className="muted">Источник</span>
        <span className="seg">
          <a className={data.source === 'meta' ? 'on' : ''} href={linkFor('meta')}>Мета</a>
          <a className={data.source === 'all' ? 'on' : ''} href={linkFor('all')}>Все</a>
        </span>
        <span className="muted" style={{ marginLeft: 8 }}>Обновлено {at.slice(8, 10)}.{at.slice(5, 7)}, {at.slice(11, 16)} МСК</span>
      </div>

      {data.tests.map(t => t.kind === 'ab' ? <AbCard key={t.key} t={t} /> : <PrepostCard key={t.key} t={t} />)}

      <details className="block">
        <summary>Закрытые тесты <span className="count">{data.closed.length}</span></summary>
        <div className="body">
          {data.closed.map(c => (
            <div className="row" key={c.title}>
              <div><div className="name">{c.title}</div><div className="sub">{c.sub}</div></div>
              <span className={'tag ' + (c.result === 'принято' ? 'ok' : c.result === 'отклонено' ? 'bad' : '')}>{c.result}</span>
            </div>
          ))}
        </div>
      </details>
    </>
  );
}
