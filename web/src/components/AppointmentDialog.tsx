import { useState, type FormEvent } from 'react';
import { api } from '../api';
import type { Appointment } from '../types';
import { Modal, Switch } from './ui';

/** "2026-10-25T11:00" in the parent's timezone, for a datetime-local input. */
export function toLocalInput(iso: string, timeZone: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** Add or change a doctor's visit. The parent is reminded on WhatsApp the evening before and on the day. */
export function AppointmentDialog({ parentId, parentName, tz, appointment, start, onClose, onSaved, onCancelVisit }: {
  parentId: string; parentName: string; tz: string; appointment: Appointment | null;
  /** Filled in from what the parent said ("kal 11 baje doctor ke paas jaana hai"). */
  start?: { title?: string; localAt?: string; notes?: string };
  onClose: () => void; onSaved: (m: string, saved: Appointment) => void; onCancelVisit?: () => void;
}) {
  const [f, setF] = useState({
    title: appointment?.title ?? start?.title ?? '',
    place: appointment?.place ?? '',
    localAt: appointment ? toLocalInput(appointment.at, tz) : start?.localAt ?? '',
    notes: appointment?.notes ?? start?.notes ?? '',
    remindParent: appointment?.remindParent ?? true,
  });
  const [err, setErr] = useState('');
  async function save(e: FormEvent) {
    e.preventDefault();
    setErr('');
    try {
      const saved = appointment
        ? await api<Appointment>(`/appointments/${appointment.id}`, { method: 'PATCH', body: f })
        : await api<Appointment>(`/parents/${parentId}/appointments`, { body: f });
      onSaved(appointment ? 'Visit updated' : 'Visit added', saved);
    } catch (e2) {
      setErr((e2 as Error).message);
    }
  }
  return (
    <Modal title={appointment ? 'Change visit' : 'Add a doctor visit'} onClose={onClose}>
      <form onSubmit={save} className="stack" style={{ gap: 14 }}>
        <div><label className="field-label" htmlFor="ap-t">Who or what</label><input className="input" id="ap-t" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="Dr. Mehta (heart)" required autoFocus /></div>
        <div className="grid-2">
          <div><label className="field-label" htmlFor="ap-when">When ({parentName}’s time)</label><input className="input" id="ap-when" type="datetime-local" value={f.localAt} onChange={(e) => setF({ ...f, localAt: e.target.value })} required /></div>
          <div><label className="field-label" htmlFor="ap-p">Where <span className="muted">(optional)</span></label><input className="input" id="ap-p" value={f.place} onChange={(e) => setF({ ...f, place: e.target.value })} placeholder="Fortis, Noida" /></div>
        </div>
        <div><label className="field-label" htmlFor="ap-n">Notes <span className="muted">(optional)</span></label><input className="input" id="ap-n" value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} placeholder="Take the last reports and the BP diary" /></div>
        <label className="row" style={{ gap: 10, cursor: 'pointer' }}>
          <Switch on={f.remindParent} label={`Remind ${parentName}`} onChange={(remindParent) => setF({ ...f, remindParent })} />
          <span className="small">Remind {parentName} on WhatsApp the evening before and on the day</span>
        </label>
        {err && <p className="error">{err}</p>}
        <div className="spread">
          {onCancelVisit ? <button type="button" className="btn danger sm" onClick={onCancelVisit}>Cancel this visit</button> : <span />}
          <div className="row">
            <button type="button" className="btn quiet" onClick={onClose}>Close</button>
            <button className="btn" disabled={!f.title.trim() || !f.localAt}>Save</button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
