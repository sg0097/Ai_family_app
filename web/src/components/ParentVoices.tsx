import { useState } from 'react';
import { api } from '../api';
import { fmtClock, fmtDate } from '../format';
import { useApi } from '../hooks';
import type { ParentVoiceNotes } from '../types';
import { Icon } from './Icon';
import { VoicePlay, VoiceRecorder } from './Voice';

/**
 * The parent's own voice, as they sent it on WhatsApp. Nothing transcribes or reads it: the
 * family listens, and can answer in their own voice.
 */
export function ParentVoices({ parentId, parentName, timeZone }: { parentId: string; parentName: string; timeZone: string }) {
  const { data, reload } = useApi<ParentVoiceNotes>(`/parents/${parentId}/voice-notes`, 15000);
  const [replyTo, setReplyTo] = useState<string | null | undefined>(undefined);
  const [sent, setSent] = useState(false);
  const notes = data?.notes.slice(0, 3) ?? [];
  const fresh = data?.notes.filter((n) => !n.listenedAt).length ?? 0;

  const listened = (id: string) => api(`/parent-voice/${id}/listened`, { method: 'POST' }).then(reload);

  if (!data) return null;
  if (!notes.length) {
    return (
      <p id="voices" className="tiny voice-hint"><Icon name="mic" size={13} /> When {parentName} sends a voice note on WhatsApp, you’ll hear it here.</p>
    );
  }
  return (
    <div className="pv" id="voices">
      <div className="pv-head">
        <span className="h-ic t-violet"><Icon name="mic" size={14} /></span>
        <b>{parentName}’s voice</b>
        {fresh > 0 && <span className="pv-new">{fresh} new</span>}
      </div>
      <ul className="pv-list">
        {notes.map((n) => (
          <li key={n.id} className={n.listenedAt ? '' : 'unheard'}>
            <VoicePlay src={`/parent-voice/${n.id}/audio`} seconds={n.seconds} label={`${parentName}’s voice note`} onPlay={() => !n.listenedAt && listened(n.id)} />
            <span className="tiny pv-when">
              {fmtDate(n.createdAt, { weekday: 'short' }, timeZone)} {fmtClock(n.createdAt, timeZone)}
              {n.after && ` · after ${n.after}`}
              {n.repliedAt && ' · you replied'}
            </span>
            {data.canReply && replyTo === undefined && !n.repliedAt && (
              <button className="link-btn small" onClick={() => { setSent(false); setReplyTo(n.id); }}>Reply</button>
            )}
          </li>
        ))}
      </ul>
      {replyTo !== undefined ? (
        <div className="pv-reply">
          <VoiceRecorder parentId={parentId} parentName={parentName} reply={{ noteId: replyTo }}
            onSaved={() => { setReplyTo(undefined); setSent(true); reload(); }} />
          <button className="link-btn small" onClick={() => setReplyTo(undefined)}>Cancel</button>
        </div>
      ) : sent ? (
        <p className="tiny pv-sent"><Icon name="check" size={13} /> Sent. {parentName} will hear you on WhatsApp.</p>
      ) : data.canReply ? (
        <button className="btn ghost sm pv-cta" onClick={() => setReplyTo(notes[0]?.id ?? null)}><Icon name="mic" size={14} /> Reply in your voice</button>
      ) : (
        <p className="tiny">WhatsApp carries voice replies only within a day of {parentName}’s last message.</p>
      )}
    </div>
  );
}
