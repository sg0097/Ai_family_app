import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { useApi } from '../../hooks';
import type { RoutineType } from '../../types';
import { Icon, type IconName } from '../Icon';

// The next useful things to do for her, each with one button. Built on the server from what
// she said (insights/suggest.ts); no AI, no medical advice.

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

export function WhatToDo({ parentId, name, phone, onAdd, notify }: {
  parentId: string;
  name: string;
  phone: string;
  onAdd: (type: RoutineType, time: string) => void;
  notify: (m: string) => void;
}) {
  const { data, reload } = useApi<Suggestion[]>(`/parents/${parentId}/suggestions`, 60_000);
  const [hidden, setHidden] = useState(hiddenIds);
  const [busy, setBusy] = useState<string | null>(null);
  if (!data) return null;
  const list = data.filter((s) => !hidden.includes(s.id));

  const hide = (id: string) => {
    const next = [...hidden, id].slice(-60);
    localStorage.setItem(HIDDEN_KEY, JSON.stringify(next));
    setHidden(next);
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
    <section className="card todo">
      <div className="todo-head">
        <h2>What to do</h2>
        <span className="tiny">From what {name} told us this week</span>
      </div>
      {list.length === 0 ? (
        <p className="todo-empty"><Icon name="check" size={15} /> Nothing needs doing. A call this evening would still make {name}’s day.</p>
      ) : (
        <ol className="todo-list">
          {list.map((s, i) => (
            <li key={s.id} className={`todo-item ${s.tone}`} style={{ animationDelay: `${i * 60}ms` }}>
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
      )}
    </section>
  );
}
