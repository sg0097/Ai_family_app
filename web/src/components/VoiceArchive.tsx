import { useState } from 'react';
import { api } from '../api';
import { fmtClock, fmtDate } from '../format';
import { useApi } from '../hooks';
import type { ParentVoiceNote, ParentVoiceNotes, SentVoice } from '../types';
import { Icon } from './Icon';
import { Skeleton } from './ui';
import { downloadAudio, sentStatus, voiceTitle, VoicePlay } from './Voice';

type Row = { at: string } & ({ note: ParentVoiceNote } | { mine: SentVoice });

/** Every voice note, both ways, by day. The parent's can be saved to keep. */
export function VoiceArchive({ parentId, parentName, timeZone }: { parentId: string; parentName: string; timeZone: string }) {
  const { data, reload } = useApi<ParentVoiceNotes>(`/parents/${parentId}/voice-notes?limit=200`);
  const [error, setError] = useState('');
  if (!data) return <Skeleton h={220} />;

  const rows: Row[] = [...data.notes.map((note) => ({ at: note.createdAt, note })), ...data.sent.map((mine) => ({ at: mine.at, mine }))]
    .sort((a, b) => b.at.localeCompare(a.at));
  const days: { day: string; rows: Row[] }[] = [];
  for (const r of rows) {
    const day = fmtDate(r.at, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }, timeZone);
    if (days[days.length - 1]?.day !== day) days.push({ day, rows: [] });
    days[days.length - 1]!.rows.push(r);
  }

  const save = (id: string) => downloadAudio(`/parent-voice/${id}/audio`).catch((e) => setError((e as Error).message));
  const listened = (n: ParentVoiceNote) => !n.listenedAt && api(`/parent-voice/${n.id}/listened`, { method: 'POST' }).then(reload);

  return (
    <section className="card va">
      <div className="card-head" style={{ marginBottom: 6 }}>
        <div>
          <h2><span className="h-ic t-violet"><Icon name="mic" size={15} /></span>Voices</h2>
          <p className="tiny" style={{ marginTop: 2 }}>{parentName}’s voice notes are kept here. Save any of them to your phone or computer.</p>
        </div>
      </div>
      {error && <p className="error small">{error}</p>}
      {!rows.length && <p className="tiny empty-line">No voice notes yet. When {parentName} speaks on WhatsApp, or you send your voice, it shows here.</p>}
      {days.map((d) => (
        <div key={d.day} className="va-day">
          <div className="va-date tiny">{d.day}</div>
          <ul className="va-list">
            {d.rows.map((r) =>
              'note' in r ? (
                <li key={r.note.id} className={`va-row theirs${r.note.listenedAt ? '' : ' unheard'}`}>
                  <VoicePlay src={`/parent-voice/${r.note.id}/audio`} seconds={r.note.seconds} label={`${parentName}’s voice note`} onPlay={() => listened(r.note)} />
                  <span className="va-who"><b>{parentName}</b>{r.note.after ? <span className="tiny"> · after {r.note.after}</span> : null}</span>
                  <span className="tiny num">{fmtClock(r.note.createdAt, timeZone)}</span>
                  <button className="icon-btn va-save" aria-label={`Save ${parentName}’s voice note from ${fmtClock(r.note.createdAt, timeZone)}`} title="Save to keep" onClick={() => save(r.note.id)}>
                    <Icon name="download" size={15} />
                  </button>
                </li>
              ) : (
                <MineRow key={r.mine.id} v={r.mine} parentName={parentName} timeZone={timeZone} />
              ),
            )}
          </ul>
        </div>
      ))}
    </section>
  );
}

function MineRow({ v, parentName, timeZone }: { v: SentVoice; parentName: string; timeZone: string }) {
  const s = sentStatus(v, parentName);
  return (
    <li className="va-row mine">
      {v.clipId ? <VoicePlay id={v.clipId} seconds={v.seconds} label={v.label} /> : <span className="tiny va-gone">Recording deleted</span>}
      <span className="va-who">
        <b>{v.by ?? 'You'}</b>
        <span className="tiny"> · {voiceTitle(v)}{v.reminder ? ` · with ${v.reminder}` : ''}</span>
      </span>
      <span className="tiny num">{fmtClock(v.at, timeZone)}</span>
      <span className={`v-status ${s.tone}`}><Icon name={s.icon} size={12} /> {s.text}</span>
    </li>
  );
}
