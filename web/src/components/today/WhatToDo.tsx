import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { fmtAgo, fmtClock, fmtDate } from '../../format';
import { useApi } from '../../hooks';
import type { Need, NeedKind, RoutineType } from '../../types';
import { AppointmentDialog, toLocalInput } from '../AppointmentDialog';
import { Icon, type IconName } from '../Icon';
import { openVoice } from '../ParentVoices';

// What to do for them, in two parts. First what they asked for on WhatsApp in their own words
// ("dawa khatam ho gayi", "beta call karna"), each with the one button that sorts it, and a
// message back to them once it's done. Then suggestions built on the server from what they said
// (insights/suggest.ts). Fixed rules, no AI, no medical advice.

type Action =
  | { kind: 'call'; label: string }
  | { kind: 'remind'; label: string; routineId: string }
  | { kind: 'open'; label: string; to: string }
  | { kind: 'add'; label: string; type: RoutineType; time: string };

interface Suggestion { id: string; icon: IconName; title: string; why: string; tone: 'needs' | 'care' | 'nice'; action: Action }

const HIDDEN_KEY = 'afc_hidden_suggestions';
const hiddenIds = (): string[] => {
  try { return JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? '[]'); } catch { return []; }
};

const NEED_ICON: Record<NeedKind, IconName> = {
  MEDICINE: 'pill', BUY: 'bag', FIX: 'tool', BILL: 'receipt', DOCTOR: 'calendar', VISITED: 'report', HELP: 'alert', CALL: 'phone', VISIT: 'home', MISSING: 'heart',
};
/** Sorting these tells the parent ("Priya ne aapki dawa ka intezaam kar diya hai ❤️"). */
const TELLS = new Set<NeedKind>(['MEDICINE', 'BUY', 'FIX', 'BILL']);
/** Most pressing first: help, then medicine, a call back, the doctor; errands last. Newest first within a kind. */
const ORDER: NeedKind[] = ['HELP', 'MEDICINE', 'CALL', 'DOCTOR', 'VISITED', 'MISSING', 'VISIT', 'BILL', 'FIX', 'BUY'];
const byImportance = (a: Need, b: Need) =>
  ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
const DAY = 86_400_000;

export function WhatToDo({ parentId, name, phone, timeZone, needs, onChanged, onAdd, notify }: {
  parentId: string;
  name: string;
  phone: string;
  timeZone: string;
  /** Open asks, live from Today. */
  needs: Need[];
  onChanged: () => void;
  onAdd: (type: RoutineType, time: string) => void;
  notify: (m: string) => void;
}) {
  const { data, reload } = useApi<Suggestion[]>(`/parents/${parentId}/suggestions`, 60_000);
  const closed = useApi<Need[]>(`/parents/${parentId}/needs?status=closed&limit=8`, 60_000);
  const [hidden, setHidden] = useState(hiddenIds);
  const [busy, setBusy] = useState<string | null>(null);
  const [gone, setGone] = useState<Set<string>>(new Set());
  const [called, setCalled] = useState<Set<string>>(new Set());
  const [visitFor, setVisitFor] = useState<Need | null>(null);

  const list = (data ?? []).filter((s) => !hidden.includes(s.id));
  const asks = needs.filter((n) => !gone.has(n.id)).sort(byImportance);
  const recent = (closed.data ?? []).filter((n) => n.status === 'done' && n.doneAt && Date.now() - new Date(n.doneAt).getTime() < 3 * DAY);
  if (!data && !asks.length) return null;

  const hide = (id: string) => {
    const next = [...hidden, id].slice(-60);
    localStorage.setItem(HIDDEN_KEY, JSON.stringify(next));
    setHidden(next);
  };

  /** Done (optionally telling them), or put aside. Leaves the list at once; the server catches up. */
  const settle = async (n: Need, status: 'done' | 'dismissed', tell = false, extra: { appointmentId?: string } = {}, said?: string) => {
    setBusy(n.id);
    try {
      const r = await api<{ toldParent: boolean }>(`/needs/${n.id}`, { method: 'PATCH', body: { status, tellParent: tell, ...extra } });
      setGone((g) => new Set(g).add(n.id));
      notify(said ?? (status === 'dismissed' ? 'Taken off the list' : r.toldParent ? `Done. ${name} was told on WhatsApp ❤️` : 'Marked as done'));
      onChanged();
      closed.reload();
    } catch (e) {
      notify((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const when = (iso: string) => {
    const today = fmtDate(new Date().toISOString(), { day: 'numeric', month: 'numeric' }, timeZone) === fmtDate(iso, { day: 'numeric', month: 'numeric' }, timeZone);
    return today ? fmtClock(iso, timeZone) : `${fmtDate(iso, { weekday: 'short' }, timeZone)} ${fmtClock(iso, timeZone)}`;
  };
  /** The day of a visit they mentioned, and the time if they said one (stored as midnight when they didn't). */
  const visitWhen = (n: Need) => {
    if (!n.at) return 'Day not said';
    const day = fmtDate(n.at, { weekday: 'short', day: 'numeric', month: 'short' }, timeZone);
    return toLocalInput(n.at, timeZone).endsWith('T00:00') ? `${day} · time not said` : `${day}, ${fmtClock(n.at, timeZone)}`;
  };

  const askActions = (n: Need) => {
    const saving = busy === n.id;
    if (TELLS.has(n.kind)) {
      return (
        <button className="btn sm" disabled={saving} onClick={() => settle(n, 'done', true)} data-tip={`Marks it done and tells ${name} on WhatsApp`}>
          <Icon name="check" size={13} /> {saving ? 'Saving…' : `Done · tell ${name}`}
        </button>
      );
    }
    if (n.kind === 'DOCTOR') {
      return <button className="btn sm" onClick={() => setVisitFor(n)}><Icon name="calendar" size={13} /> Add the visit</button>;
    }
    // Calls: ring them, then one tap to say it's done.
    return (
      <>
        {called.has(n.id) ? (
          <button className="btn sm" disabled={saving} onClick={() => settle(n, 'done')}><Icon name="check" size={13} /> Mark as done</button>
        ) : (
          <a className="btn sm" href={`tel:+${phone}`} onClick={() => setCalled((c) => new Set(c).add(n.id))}><Icon name="phone" size={13} /> Call {name}</a>
        )}
        {(n.kind === 'VISIT' || n.kind === 'MISSING') && (
          <button className="btn ghost sm" onClick={openVoice} data-tip={`Send ${name} a voice note`}><Icon name="mic" size={13} /> Voice</button>
        )}
        {!called.has(n.id) && <button className="link-btn small" disabled={saving} onClick={() => settle(n, 'done')}>Done</button>}
      </>
    );
  };

  const button = (s: Suggestion) => {
    const a = s.action;
    if (a.kind === 'call') return <a className="btn sm" href={`tel:+${phone}`}><Icon name="phone" size={13} /> {a.label}</a>;
    if (a.kind === 'remind') {
      return (
        <button className="btn sm" disabled={busy === s.id} onClick={async () => {
          setBusy(s.id);
          try {
            await api(`/routines/${a.routineId}/send-now`, { method: 'POST' });
            notify(`Reminder sent to ${name}`);
            hide(s.id);
          } catch (e) { notify((e as Error).message); } finally { setBusy(null); reload(); }
        }}>{busy === s.id ? 'Sending…' : a.label}</button>
      );
    }
    if (a.kind === 'add') return <button className="btn sm" onClick={() => onAdd(a.type, a.time)}><Icon name="plus" size={13} /> {a.label}</button>;
    if (a.to.startsWith('#')) {
      return <button className="btn sm" onClick={() => document.getElementById(a.to.slice(1))?.scrollIntoView({ behavior: 'smooth', block: 'center' })}>{a.label}</button>;
    }
    return <Link className="btn sm" to={a.to}>{a.label} <Icon name="arrow" size={13} /></Link>;
  };

  return (
    <section className="card todo" id="what-to-do">
      <div className="todo-head">
        <h2>What to do</h2>
        <span className="tiny">From what {name} told us this week</span>
      </div>

      {asks.length > 0 && (
        <>
          <div className="todo-group"><span>{name} asked</span><b>{asks.length}</b></div>
          <ol className="todo-list asks">
            {asks.map((n, i) => (
              <li key={n.id} className={`todo-item ${n.kind === 'HELP' ? 'urgent' : n.kind === 'MEDICINE' ? 'needs' : 'care'}`} style={{ animationDelay: `${i * 60}ms` }}>
                <span className="todo-ic" aria-hidden><Icon name={NEED_ICON[n.kind]} size={16} /></span>
                <div className="todo-text">
                  <b>{n.title}</b>
                  {n.kind === 'DOCTOR' && <span className="todo-when"><Icon name="clock" size={12} /> {visitWhen(n)}</span>}
                  <span className="todo-quote">
                    <q>{n.quote}</q>
                    <em> · {when(n.updatedAt)}{n.mentions > 1 ? ` · asked ${n.mentions} times` : ''}</em>
                  </span>
                </div>
                <div className="todo-act">
                  {askActions(n)}
                  <button className="icon-btn todo-x" aria-label={`Take “${n.title}” off the list`} title="Not needed" disabled={busy === n.id} onClick={() => settle(n, 'dismissed')}><Icon name="x" size={14} /></button>
                </div>
              </li>
            ))}
          </ol>
        </>
      )}

      {list.length > 0 && (
        <>
          {asks.length > 0 && <div className="todo-group"><span>Also</span></div>}
          <ol className="todo-list">
            {list.map((s, i) => (
              <li key={s.id} className={`todo-item ${s.tone}`} style={{ animationDelay: `${(asks.length + i) * 60}ms` }}>
                <span className="todo-ic" aria-hidden><Icon name={s.icon} size={16} /></span>
                <div className="todo-text">
                  <b>{s.title}</b>
                  <span>{s.why}</span>
                </div>
                <div className="todo-act">
                  {button(s)}
                  <button className="icon-btn todo-x" aria-label={`Hide “${s.title}”`} title="Hide" onClick={() => hide(s.id)}><Icon name="x" size={14} /></button>
                </div>
              </li>
            ))}
          </ol>
        </>
      )}

      {asks.length === 0 && list.length === 0 && (
        <p className="todo-empty"><Icon name="check" size={15} /> Nothing needs doing. A call this evening would still make {name}’s day.</p>
      )}

      {recent.length > 0 && (
        <details className="todo-done">
          <summary>Sorted lately · {recent.length}</summary>
          <ul>
            {recent.map((n) => (
              <li key={n.id}>
                <Icon name="check" size={13} />
                <span>{n.title}</span>
                <em>{n.doneBy ? `${n.doneBy} · ` : ''}{fmtAgo(n.doneAt!)}{n.toldParentAt ? ` · ${name} was told` : ''}</em>
              </li>
            ))}
          </ul>
        </details>
      )}

      {visitFor && (
        <AppointmentDialog
          parentId={parentId}
          parentName={name}
          tz={timeZone}
          appointment={null}
          start={{
            title: 'Doctor’s visit',
            // A time they didn't say starts at 10 AM, to be changed.
            localAt: visitFor.at ? toLocalInput(visitFor.at, timeZone).replace(/T00:00$/, 'T10:00') : '',
            notes: `${name} said: “${visitFor.quote}”`,
          }}
          onClose={() => setVisitFor(null)}
          onSaved={(_m, saved) => {
            const n = visitFor;
            setVisitFor(null);
            settle(n, 'done', saved.remindParent, { appointmentId: saved.id },
              saved.remindParent ? `Visit added. ${name} was told and is reminded the evening before.` : 'Visit added');
          }}
        />
      )}
    </section>
  );
}
