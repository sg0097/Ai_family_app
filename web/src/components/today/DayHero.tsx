import { useEffect, useState } from 'react';
import { api } from '../../api';
import { fmtAgo, fmtTime } from '../../format';
import { useApi } from '../../hooks';
import type { DayStatus } from '../../status';
import type { ChatMessage } from '../../types';
import { Icon } from '../Icon';
import { VoicePlay } from '../Voice';
import { STATUS_WORD, cap, hoursOf, nowIn, type DayItem } from './model';

// The top of Today: her day as the sun's path from morning to night, with what happened at
// each reminder on it, next to the plain answer and her own last words. Black and white;
// colour only where something needs you.

const W = 440;
const R = 182;
const CX = W / 2;
const CY = 206;
const H = 236;

const point = (t: number, lift = 0) => {
  const a = Math.PI * (1 - Math.min(1, Math.max(0, t)));
  return { x: CX + (R + lift) * Math.cos(a), y: CY - (R + lift) * Math.sin(a) };
};
const label = (h: number) => (h === 12 ? '12 PM' : h === 0 || h === 24 ? '12 AM' : h > 12 ? `${h - 12} PM` : `${h} AM`);

function DayArc({ items, timeZone, onOpen }: { items: DayItem[]; timeZone: string; onOpen: (i: DayItem) => void }) {
  const [now, setNow] = useState(() => nowIn(timeZone));
  useEffect(() => {
    const t = setInterval(() => setNow(nowIn(timeZone)), 30_000);
    return () => clearInterval(t);
  }, [timeZone]);

  const hours = items.map((i) => hoursOf(i.time));
  const start = Math.min(6, Math.floor(Math.min(...hours, 24)));
  const end = Math.max(22, Math.ceil(Math.max(...hours, 0)));
  const t = (h: number) => (h - start) / (end - start);
  const sun = point(t(now));
  const night = now < start || now > end;
  const done = items.filter((i) => i.status === 'done').length;

  // Reminders at the same time sit one above the other.
  const seen = new Map<string, number>();
  const lift = (i: DayItem) => {
    const n = seen.get(i.time) ?? 0;
    seen.set(i.time, n + 1);
    return n * 20;
  };
  const ticks = [start, 12, 18, end].filter((h, i, a) => a.indexOf(h) === i && h >= start && h <= end);

  return (
    <svg className="arc" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${done} of ${items.length} done today`}>
      <path className="arc-track" d={`M ${CX - R} ${CY} A ${R} ${R} 0 0 1 ${CX + R} ${CY}`} />
      {!night && now > start && <path className="arc-past" pathLength={1} d={`M ${CX - R} ${CY} A ${R} ${R} 0 0 1 ${sun.x} ${sun.y}`} />}
      {ticks.map((h) => {
        const p = point(t(h), -22);
        return <text key={h} className="arc-tick" x={p.x} y={p.y + 4} textAnchor={h === start ? 'start' : h === end ? 'end' : 'middle'}>{label(h)}</text>;
      })}
      {!night && (
        <g className="arc-sun" style={{ transformOrigin: `${sun.x}px ${sun.y}px` }}>
          <circle cx={sun.x} cy={sun.y} r={17} className="arc-halo" />
          <circle cx={sun.x} cy={sun.y} r={7} className="arc-now" />
        </g>
      )}
      {items.map((i, n) => {
        const p = point(t(hoursOf(i.time)), lift(i));
        return (
          <g key={i.routineId} className={`arc-dot ${i.status}`} style={{ animationDelay: `${300 + n * 70}ms`, transformOrigin: `${p.x}px ${p.y}px` }}
            onClick={() => onOpen(i)} role="button" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && onOpen(i)}>
            <title>{`${cap(i.name)} · ${fmtTime(i.time)} · ${STATUS_WORD[i.status]}`}</title>
            <circle cx={p.x} cy={p.y} r={14} className="arc-hit" />
            <circle cx={p.x} cy={p.y} r={8} />
            {i.status === 'done' && <path d={`M ${p.x - 3.5} ${p.y} l 2.4 2.4 l 4.6 -4.8`} className="arc-check" />}
          </g>
        );
      })}
      <text x={CX} y={CY - 46} className="arc-big" textAnchor="middle">{items.length ? `${done} of ${items.length}` : '—'}</text>
      <text x={CX} y={CY - 20} className="arc-sub" textAnchor="middle">{items.length ? 'done today' : 'no reminders today'}</text>
    </svg>
  );
}

/** What the parent last said, in their own words or their own voice. */
function LastWords({ parentId, name, timeZone: _tz }: { parentId: string; name: string; timeZone: string }) {
  const { data } = useApi<ChatMessage[]>(`/parents/${parentId}/messages?limit=30`, 10_000);
  const last = [...(data ?? [])].reverse().find((m) => m.direction === 'IN' && (m.kind === 'text' || m.voiceNote));
  if (!last) return null;
  return (
    <figure className="lastwords">
      {last.voiceNote
        ? <VoicePlay src={`/parent-voice/${last.voiceNote.id}/audio`} seconds={last.voiceNote.seconds} label={`${name}’s voice note`} />
        : <blockquote>“{last.body.length > 120 ? `${last.body.slice(0, 117)}…` : last.body}”</blockquote>}
      <figcaption>— {name}, {fmtAgo(last.createdAt)}</figcaption>
    </figure>
  );
}

export function DayHero({ status, items, parentId, name, phone, timeZone, alertId, onAck, sayHi, onOpen }: {
  status: DayStatus;
  items: DayItem[];
  parentId: string;
  name: string;
  phone: string;
  timeZone: string;
  alertId?: string;
  onAck: () => void;
  sayHi?: React.ReactNode;
  onOpen: (i: DayItem) => void;
}) {
  const clock = new Intl.DateTimeFormat('en-IN', { timeZone, weekday: 'long', hour: 'numeric', minute: '2-digit' }).format(new Date());
  return (
    <section className={`dayhero ${status.tone}`} aria-live="polite">
      <DayArc items={items} timeZone={timeZone} onOpen={onOpen} />
      <div className="hero-text">
        <p className="hero-eyebrow">{clock} at {name}’s</p>
        <h1>{status.title}</h1>
        <p className="hero-detail">{status.detail}</p>
        {status.needs.length > 0 && <ul className="hero-needs">{status.needs.map((n) => <li key={n}>{n}</li>)}</ul>}
        <LastWords parentId={parentId} name={name} timeZone={timeZone} />
        <div className="hero-actions">
          <a className="btn hero-call" href={`tel:+${phone}`}><Icon name="phone" size={16} /> Call {name}</a>
          {status.tone === 'help' && alertId
            ? <button className="btn ghost" onClick={() => api(`/alerts/${alertId}/ack`, { method: 'POST' }).then(onAck)}>I’ve called</button>
            : sayHi}
        </div>
      </div>
    </section>
  );
}
