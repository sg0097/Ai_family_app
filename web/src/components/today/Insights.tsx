import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ChartCard, ColumnChart, Heatmap, LineChart } from '../charts';
import { Icon, RoutineIcon, type IconName } from '../Icon';
import { PlanNote, Skeleton } from '../ui';
import { fmtDate } from '../../format';
import { useApi } from '../../hooks';
import type { DayStatus, Today, Trends } from '../../types';
import { RecordTable } from '../../pages/parent/TrendsTab';

const DAY_TEXT: Record<DayStatus, string> = { done: 'Done', not_done: 'Said “not yet”', no_response: 'No reply', waiting: 'Waiting', upcoming: 'Later', none: 'Not that day' };
const FEEL = [
  { key: 'good', label: 'Good', color: 'var(--heat-done)' },
  { key: 'okay', label: 'Okay', color: 'var(--heat-okay)' },
  { key: 'low', label: 'Not good', color: 'var(--heat-low)' },
] as const;

type Mark = 'good' | 'mid' | 'bad' | 'none';

/**
 * Her week in plain words: one line per part of her health, each with the last seven days as
 * dots. Readings are shown as she sent them, never judged. Colour only means "needs a look".
 */
export function Kpis({ parentId, today }: { parentId: string; today: Today }) {
  const { data: t } = useApi<Trends>(`/parents/${parentId}/trends?days=7`, 60_000);
  const name = today.parent.name;
  const tz = today.parent.timezone;
  if (!t) return <Skeleton h={250} />;
  const short = (iso: string) => fmtDate(iso, { weekday: 'short' }, tz);

  // Medicine: per day, all confirmed = good, any "not yet" = bad, otherwise unknown.
  const medRows = t.adherence.filter((r) => r.type === 'MEDICINE');
  const medDots: Mark[] = t.dates.map((d) => {
    const st = medRows.map((r) => r.days.find((x) => x.date === d)?.status).filter((x) => x && x !== 'none' && x !== 'upcoming');
    if (!st.length) return 'none';
    if (st.every((x) => x === 'done')) return 'good';
    return st.some((x) => x === 'not_done') ? 'bad' : 'mid';
  });
  const med = t.stats.medicine;
  const prev = t.stats.medicinePrev;
  const missed = medRows.reduce((n, r) => n + r.days.filter((d) => d.status === 'not_done').length, 0);

  const bp = t.bp;
  const range = (xs: number[]) => (xs.length ? (Math.min(...xs) === Math.max(...xs) ? `${xs[0]}` : `${Math.min(...xs)}–${Math.max(...xs)}`) : '');
  const sugar = t.sugar;
  const feelDots: Mark[] = t.wellbeing.map((w) => (w.level === 'good' ? 'good' : w.level === 'okay' ? 'mid' : w.level === 'low' ? 'bad' : 'none'));
  const lows = t.wellbeing.filter((w) => w.level === 'low').length;
  const goods = t.wellbeing.filter((w) => w.level === 'good').length;
  const okays = t.wellbeing.filter((w) => w.level === 'okay').length;
  const heardDots: Mark[] = t.dates.map((d) => {
    const any = t.adherence.some((r) => r.days.find((x) => x.date === d && (x.status === 'done' || x.status === 'not_done'))) || t.bp.some((b) => b.date === d) || t.wellbeing.some((w) => w.date === d && w.level);
    return any ? 'good' : 'none';
  });

  const rows: { icon: IconName; label: string; value: string; detail: string; dots?: Mark[]; flag?: boolean; to: string }[] = [];
  if (med) rows.push({
    icon: 'pill', label: 'Medicine', to: 'care',
    value: `${med.done} of ${med.closed} doses`,
    detail: missed ? `Said “not yet” ${missed} time${missed === 1 ? '' : 's'}` : prev && prev.closed ? (Math.round((med.done / med.closed) * 100) >= Math.round((prev.done / prev.closed) * 100) ? 'As good as last week or better' : 'A little less than last week') : 'Confirmed on WhatsApp',
    dots: medDots, flag: missed > 0,
  });
  rows.push({
    icon: 'heart', label: 'Blood pressure', to: 'history',
    value: bp.length ? `${bp[bp.length - 1].systolic}/${bp[bp.length - 1].diastolic}` : 'No reading',
    detail: bp.length ? `${short(bp[bp.length - 1].at)}${bp.length > 1 ? ` · ${bp.length} readings, ${range(bp.map((b) => b.systolic))} / ${range(bp.map((b) => b.diastolic))}` : ''}` : 'None sent this week',
  });
  if (sugar.length || t.adherence.some((r) => r.type === 'SUGAR')) rows.push({
    icon: 'drop', label: 'Blood sugar', to: 'history',
    value: sugar.length ? `${sugar[sugar.length - 1].value} mg/dL` : 'No reading',
    detail: sugar.length ? `${short(sugar[sugar.length - 1].at)}${sugar[sugar.length - 1].context ? `, ${sugar[sugar.length - 1].context}` : ''}${sugar.length > 1 ? ` · ${sugar.length} readings` : ''}` : 'None sent this week',
  });
  if (t.stats.waterDays || t.waterTarget) rows.push({
    icon: 'glass', label: 'Water', to: 'history',
    value: t.stats.waterAvg != null ? `${t.stats.waterAvg} glasses a day` : 'Not reported',
    detail: t.waterTarget ? `Goal ${t.waterTarget} · told us on ${t.stats.waterDays} of 7 days` : `Told us on ${t.stats.waterDays} of 7 days`,
  });
  if (t.wellbeing.some((w) => w.level)) rows.push({
    icon: 'smile', label: 'How she felt', to: 'history',
    value: lows ? `Not good on ${lows} day${lows === 1 ? '' : 's'}` : goods >= okays ? 'Mostly good' : 'Mostly okay',
    detail: [goods && `good ${goods}`, okays && `okay ${okays}`, lows && `not good ${lows}`].filter(Boolean).join(' · '),
    dots: feelDots, flag: lows > 0,
  });
  rows.push({
    icon: 'bandage', label: 'Said about her body', to: 'history',
    value: t.symptoms.length ? t.symptoms.slice(0, 2).map((x) => x.name).join(', ') : 'Nothing',
    detail: t.symptoms.length ? t.symptoms.slice(0, 2).map((x) => `${x.name}: ${x.days.map(short).join(', ')}`).join(' · ') : `${name} didn’t mention any pain or problem`,
    flag: t.symptoms.length > 0,
  });
  rows.push({
    icon: 'message', label: 'Heard from her', to: 'history?view=messages',
    value: `${t.stats.daysHeardFrom} of 7 days`,
    detail: t.stats.streak > 1 ? `Replied ${t.stats.streak} days in a row` : 'Days she replied',
    dots: heardDots,
  });

  return (
    <section className="card hweek">
      <div className="hweek-head">
        <h2>{name}’s health this week</h2>
        <span className="tiny">Last 7 days · as {name} sent it on WhatsApp</span>
      </div>
      <ul className="hweek-list">
        {rows.map((r) => (
          <li key={r.label}>
            <Link to={r.to} className={`hw-row${r.flag ? ' flag' : ''}`}>
              <span className="hw-ic" aria-hidden><Icon name={r.icon} size={16} /></span>
              <span className="hw-label">{r.label}</span>
              <span className="hw-main">
                <b>{r.value}</b>
                <span className="tiny">{r.detail}</span>
              </span>
              {r.dots ? (
                <span className="hw-dots" role="img" aria-label={`Last 7 days: ${r.dots.join(', ')}`}>
                  {r.dots.map((m, i) => <i key={i} className={m} title={`${short(t.dates[i])}`} />)}
                </span>
              ) : <span />}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The charts: one range control for all of them, each with hover and a table view. */
export function Insights({ parentId, today }: { parentId: string; today: Today }) {
  const [days, setDays] = useState(14);
  const { data, loading, error } = useApi<Trends>(`/parents/${parentId}/trends?days=${days}`, 60_000);
  const tz = today.parent.timezone;
  const day = (iso: string) => fmtDate(iso, { weekday: 'short', day: 'numeric', month: 'short' }, tz);
  const feel = data ? FEEL.map((f) => ({ ...f, n: data.wellbeing.filter((w) => w.level === f.key).length })) : [];
  const feelTotal = feel.reduce((a, f) => a + f.n, 0);

  return (
    <section className="insights">
      <div className="insights-head">
        <h2>Her health, at a glance</h2>
        <div className="segmented" role="group" aria-label="Date range">
          {[7, 14, 30].map((d) => <button key={d} className={days === d ? 'on' : ''} onClick={() => setDays(d)}>{d} days</button>)}
        </div>
      </div>
      {error && <PlanNote text={error} />}
      {!data ? <Skeleton h={320} /> : (
        <div className="insights-grid" style={{ opacity: loading ? 0.6 : 1 }}>
          <ChartCard
            title="Blood pressure"
            sub={`${data.bp.length} reading${data.bp.length === 1 ? '' : 's'} · mmHg · as she sent them`}
            legend={<><span className="key"><i style={{ background: 'var(--series-1)' }} />Upper</span><span className="key"><i style={{ background: 'var(--series-2)' }} />Lower</span></>}
            table={<RecordTable head={['Date', 'Reading']} rows={data.bp.slice().reverse().map((b) => [day(b.at), `${b.systolic}/${b.diastolic}`])} />}
          >
            <LineChart dates={data.dates} unit="mmHg" height={220} minSpan={40} series={[
              { key: 'sys', label: 'Upper', color: 'var(--series-1)', points: data.bp.map((b) => ({ date: b.date, value: b.systolic })) },
              { key: 'dia', label: 'Lower', color: 'var(--series-2)', points: data.bp.map((b) => ({ date: b.date, value: b.diastolic })) },
            ]} />
          </ChartCard>

          <ChartCard
            title="Blood sugar"
            sub={`${data.sugar.length} reading${data.sugar.length === 1 ? '' : 's'} · mg/dL`}
            table={<RecordTable head={['Date', 'Reading', 'When']} rows={data.sugar.slice().reverse().map((s) => [day(s.at), String(s.value), s.context ?? '—'])} />}
          >
            <LineChart dates={data.dates} unit="mg/dL" height={220} minSpan={40} series={[{ key: 'sugar', label: 'Sugar', color: 'var(--series-1)', points: data.sugar.map((s) => ({ date: s.date, value: s.value })) }]} />
          </ChartCard>

          <div className="wide">
            <ChartCard
              title="Reminders calendar"
              sub="Each square is one day. Hover for details."
              legend={<>
                <span className="key"><i className="sq" style={{ background: 'var(--heat-done)' }} />Done</span>
                <span className="key"><i className="sq" style={{ background: 'var(--heat-notyet)' }} />Said “not yet”</span>
                <span className="key"><i className="sq" style={{ background: 'var(--neutral)' }} />No reply</span>
              </>}
              table={<RecordTable head={['Reminder', 'Done', '“Not yet”', 'No reply']} rows={data.adherence.map((r) => [r.name, ...(['done', 'not_done', 'no_response'] as const).map((s) => String(r.days.filter((d) => d.status === s).length))])} />}
            >
              <Heatmap
                labelWidth={170}
                rows={data.adherence.map((r) => ({
                  key: r.id,
                  label: <span className="row" style={{ gap: 8 }}><RoutineIcon type={r.type} size={24} />{r.name}</span>,
                  cells: r.days.map((d) => ({ date: d.date, cls: d.status, tip: `${day(d.date)} · ${r.name}: ${DAY_TEXT[d.status]}${d.note ? ` (${d.note})` : ''}` })),
                }))}
              />
              <p className="tiny" style={{ marginTop: 10 }}>“No reply” means we didn’t hear back. It’s missing information, not a missed dose.</p>
            </ChartCard>
          </div>

          <ChartCard
            title="Water"
            sub={data.stats.waterDays ? `Average ${data.stats.waterAvg} glasses a day${data.waterTarget ? `, goal ${data.waterTarget}` : ''}` : 'Not reported in this period'}
            table={<RecordTable head={['Date', 'Glasses']} rows={data.water.slice().reverse().map((w) => [day(w.date), w.glasses == null ? 'Not reported' : String(w.glasses)])} />}
          >
            <ColumnChart data={data.water.map((w) => ({ date: w.date, value: w.glasses }))} color="var(--series-1)" unit="glasses" target={data.waterTarget} height={200} />
          </ChartCard>

          <ChartCard
            title="How she felt"
            sub={feelTotal ? `${feelTotal} daily check-ins` : 'No check-ins in this period'}
            table={<RecordTable head={['Date', 'Felt']} rows={data.wellbeing.filter((w) => w.level).slice().reverse().map((w) => [day(w.date), FEEL.find((f) => f.key === w.level)!.label])} />}
          >
            {feelTotal > 0 && (
              <>
                <div className="feel-bar" role="img" aria-label={feel.map((f) => `${f.label} ${f.n}`).join(', ')}>
                  {feel.filter((f) => f.n).map((f) => <span key={f.key} style={{ flex: f.n, background: f.color }} title={`${f.label}: ${f.n} day${f.n === 1 ? '' : 's'}`} />)}
                </div>
                <ul className="feel-legend">
                  {feel.map((f) => <li key={f.key}><i style={{ background: f.color }} />{f.label}<b>{f.n}</b></li>)}
                </ul>
                <div className="feel-days" aria-hidden>
                  {data.wellbeing.map((w) => <span key={w.date} title={`${day(w.date)}: ${w.level ? FEEL.find((f) => f.key === w.level)!.label : 'no check-in'}`} style={{ background: w.level ? FEEL.find((f) => f.key === w.level)!.color : undefined }} />)}
                </div>
              </>
            )}
          </ChartCard>
        </div>
      )}
    </section>
  );
}
