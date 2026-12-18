import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { useApi } from '../hooks';
import type { SpecialDay } from '../types';
import { Icon } from './Icon';
import { VoicePlay, VoiceRecorder } from './Voice';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS_IN = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const EMOJI: Record<SpecialDay['kind'], string> = { BIRTHDAY: '🎂', ANNIVERSARY: '💐', OTHER: '🗓️' };

const blank = (name: string) => ({
  kind: 'BIRTHDAY' as SpecialDay['kind'],
  label: `${name}’s birthday`,
  month: 1,
  day: 1,
  wish: '',
  voiceClipId: null as string | null,
  voiceSeconds: null as number | null,
});

/** Birthdays and anniversaries: a nudge the evening before, and a wish signed by you that morning. */
export function SpecialDays({ parentId, parentName, notify }: { parentId: string; parentName: string; notify: (m: string) => void }) {
  const days = useApi<SpecialDay[]>(`/parents/${parentId}/special-days`);
  const [form, setForm] = useState<(ReturnType<typeof blank> & { id?: string }) | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  // Wish recordings made while this form is open; the ones not kept are deleted when it closes.
  const [recorded, setRecorded] = useState<string[]>([]);
  const discard = (keep: string | null) => {
    for (const id of recorded) if (id !== keep) api(`/voice/${id}`, { method: 'DELETE' }).catch(() => {});
    setRecorded([]);
  };
  const close = () => { discard(null); setForm(null); setError(''); };

  const labelFor = (kind: SpecialDay['kind']) =>
    kind === 'BIRTHDAY' ? `${parentName}’s birthday` : kind === 'ANNIVERSARY' ? 'Their anniversary' : '';
  const wishIdea = (kind: SpecialDay['kind']) =>
    kind === 'BIRTHDAY' ? `Happy birthday ${parentName}! 🎂 Aaj ka din aapka hai. Bahut pyaar ❤️` : kind === 'ANNIVERSARY' ? `Happy anniversary! 💐 Aap dono ko bahut pyaar ❤️` : '';

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!form) return;
    setSaving(true);
    setError('');
    try {
      const body = { kind: form.kind, label: form.label, month: form.month, day: form.day, wish: form.wish.trim() || null, voiceClipId: form.voiceClipId };
      if (form.id) await api(`/special-days/${form.id}`, { method: 'PUT', body });
      else await api(`/parents/${parentId}/special-days`, { body });
      discard(form.voiceClipId);
      setForm(null);
      days.reload();
      notify('Saved. We’ll remind you the evening before.');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function remove(d: SpecialDay) {
    if (!window.confirm(`Remove “${d.label}”?`)) return;
    await api(`/special-days/${d.id}`, { method: 'DELETE' });
    days.reload();
  }

  return (
    <section className="card">
      <div className="card-head" style={{ marginBottom: 4 }}>
        <div>
          <h2><span className="h-ic t-amber"><Icon name="gift" size={15} /></span>Special days</h2>
          <p className="tiny" style={{ marginTop: 2 }}>We remind you the evening before. Add a wish and it reaches {parentName} at 8 AM, signed by you.</p>
        </div>
        {!form && <button className="btn ghost sm" onClick={() => setForm(blank(parentName))}><Icon name="plus" size={14} /> Add</button>}
      </div>

      {days.data && days.data.length > 0 && (
        <ul className="sd-list">
          {days.data.map((d) => (
            <li key={d.id} className={`sd${d.inDays <= 7 ? ' soon' : ''}`}>
              <span className="sd-date"><b>{d.day}</b><span className="tiny">{MONTHS[d.month - 1]}</span></span>
              <div style={{ minWidth: 0 }}>
                <div className="sd-title">{EMOJI[d.kind]} {d.label}</div>
                <div className="tiny">
                  <span className="sd-in">{d.inDays === 0 ? 'Today' : d.inDays === 1 ? 'Tomorrow' : `In ${d.inDays} days`}</span>
                  {' · '}{d.wish ? (d.voiceClipId ? 'wish in your voice at 8 AM' : 'wish goes at 8 AM') : 'reminder only'}
                </div>
              </div>
              <span className="row" style={{ gap: 2 }}>
                <button className="icon-btn" aria-label={`Change ${d.label}`}
                  onClick={() => setForm({ id: d.id, kind: d.kind, label: d.label, month: d.month, day: d.day, wish: d.wish ?? '', voiceClipId: d.voiceClipId, voiceSeconds: d.voiceSeconds })}>
                  <Icon name="gear" size={15} />
                </button>
                <button className="icon-btn" aria-label={`Remove ${d.label}`} onClick={() => remove(d)}><Icon name="trash" size={15} /></button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {days.data?.length === 0 && !form && <p className="tiny empty-line" style={{ marginTop: 8 }}>No birthdays yet. Start with {parentName}’s.</p>}

      {form && (
        <form className="sd-form" onSubmit={save}>
          <div className="row">
            {(['BIRTHDAY', 'ANNIVERSARY', 'OTHER'] as const).map((k) => (
              <button type="button" key={k} className={`chip${form.kind === k ? ' on' : ''}`} aria-pressed={form.kind === k}
                onClick={() => setForm({ ...form, kind: k, label: form.id ? form.label : labelFor(k), wish: form.wish || wishIdea(k) })}>
                {EMOJI[k]} {k === 'BIRTHDAY' ? 'Birthday' : k === 'ANNIVERSARY' ? 'Anniversary' : 'Other'}
              </button>
            ))}
          </div>
          <input className="input" aria-label="Name" placeholder="e.g. Papa’s retirement day" value={form.label} maxLength={60} required onChange={(e) => setForm({ ...form, label: e.target.value })} />
          <div className="row">
            <select className="input" aria-label="Day" style={{ width: 'auto' }} value={form.day} onChange={(e) => setForm({ ...form, day: Number(e.target.value) })}>
              {Array.from({ length: DAYS_IN[form.month - 1] }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
            </select>
            <select className="input" aria-label="Month" style={{ width: 'auto' }} value={form.month}
              onChange={(e) => { const month = Number(e.target.value); setForm({ ...form, month, day: Math.min(form.day, DAYS_IN[month - 1]) }); }}>
              {MONTHS.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
            </select>
          </div>
          <textarea className="input" rows={2} maxLength={300} aria-label="Wish"
            placeholder={`Your wish for ${parentName} (optional). Leave empty to only remind yourself.`}
            value={form.wish} onChange={(e) => setForm({ ...form, wish: e.target.value })} />
          {(form.wish.trim() || form.voiceClipId) && (
            <div className="sd-voice">
              {form.voiceClipId ? (
                <div className="sd-voice-on">
                  <VoicePlay key={form.voiceClipId} id={form.voiceClipId} seconds={form.voiceSeconds ?? 0} label="Your wish" />
                  <span className="tiny">Your voice goes with the wish</span>
                  <button type="button" className="link-btn small" onClick={() => setForm({ ...form, voiceClipId: null, voiceSeconds: null })}>Remove</button>
                </div>
              ) : (
                <VoiceRecorder compact parentId={parentId} parentName={parentName} mode={{ kind: 'wish' }}
                  onSaved={({ id, seconds }) => { setRecorded((r) => [...r, id]); setForm((f) => f && { ...f, voiceClipId: id, voiceSeconds: seconds }); }} />
              )}
            </div>
          )}
          {error && <p className="error small">{error}</p>}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn quiet sm" onClick={close}>Cancel</button>
            <button className="btn sm" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
          </div>
        </form>
      )}
    </section>
  );
}
