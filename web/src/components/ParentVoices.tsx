import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { fmtAgo, fmtClock, fmtDate } from '../format';
import { useApi } from '../hooks';
import type { ParentVoiceNotes } from '../types';
import { Icon } from './Icon';
import { PLAY, sentStatus, voiceTitle, VoicePlay, VoiceRecorder } from './Voice';

/** Open the voice recorder from anywhere on the page ("Send your voice" in What to do). */
export const openVoice = () => window.dispatchEvent(new CustomEvent('afc:voice'));

/**
 * Voices, both ways. The parent's own voice, as they sent it on WhatsApp (nothing transcribes or
 * reads it: the family listens), where the family's last voice note is, and one button to send yours.
 */
export function ParentVoices({ parentId, parentName, timeZone }: { parentId: string; parentName: string; timeZone: string }) {
  const { data, reload } = useApi<ParentVoiceNotes>(`/parents/${parentId}/voice-notes`, 15000);
  const [recording, setRecording] = useState<{ noteId: string | null } | null>(null);
  const [sent, setSent] = useState<'now' | 'waiting' | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const canSend = data?.canSend;
  useEffect(() => {
    const open = () => {
      if (!canSend) return;
      setSent(null);
      setRecording({ noteId: null });
      box.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    window.addEventListener('afc:voice', open);
    return () => window.removeEventListener('afc:voice', open);
  }, [canSend]);

  const listened = (id: string) => api(`/parent-voice/${id}/listened`, { method: 'POST' }).then(reload);

  if (!data) return null;
  const notes = data.notes.slice(0, 3);
  const fresh = data.notes.filter((n) => !n.listenedAt).length;
  const unreplied = notes.find((n) => !n.repliedAt);
  const mine = data.sent[0];
  const mineStatus = mine && sentStatus(mine, parentName);

  return (
    <div className="pv" id="voices" ref={box}>
      <div className="pv-head">
        <span className="h-ic t-violet"><Icon name="mic" size={14} /></span>
        <b>Voices</b>
        {fresh > 0 && <span className="pv-new">{fresh} new</span>}
        {(notes.length > 0 || mine) && <Link to="history?view=voices" className="link-btn small pv-all">All →</Link>}
      </div>

      {notes.length === 0 && <p className="tiny pv-empty">When {parentName} sends a voice note on WhatsApp, you’ll hear it here.</p>}
      {notes.length > 0 && (
        <ul className="pv-list">
          {notes.map((n) => (
            <li key={n.id} className={n.listenedAt ? '' : 'unheard'}>
              <VoicePlay src={`/parent-voice/${n.id}/audio`} seconds={n.seconds} label={`${parentName}’s voice note`} onPlay={() => !n.listenedAt && listened(n.id)} />
              <span className="tiny pv-when">
                {fmtDate(n.createdAt, { weekday: 'short' }, timeZone)} {fmtClock(n.createdAt, timeZone)}
                {n.after && ` · after ${n.after}`}
                {n.repliedAt && ' · you replied'}
              </span>
              {data.canSend && !recording && !n.repliedAt && (
                <button className="link-btn small" onClick={() => { setSent(null); setRecording({ noteId: n.id }); }}>Reply</button>
              )}
            </li>
          ))}
        </ul>
      )}

      {mine && mineStatus && !recording && (
        <p className="pv-mine tiny">
          <span className="pv-mine-who">You · {voiceTitle(mine)}{mine.reminder ? ` with ${mine.reminder}` : ''} · {fmtAgo(mine.at)}</span>
          <span className={`v-status ${mineStatus.tone}`}><Icon name={mineStatus.icon} size={12} /> {mineStatus.text}</span>
        </p>
      )}

      {recording ? (
        <div className="pv-reply">
          <VoiceRecorder parentId={parentId} parentName={parentName} mode={{ kind: 'send', noteId: recording.noteId, windowOpen: data.windowOpen }}
            onSaved={(r) => { setRecording(null); setSent(r.waiting ? 'waiting' : 'now'); reload(); }} />
          <button className="link-btn small" onClick={() => setRecording(null)}>Cancel</button>
        </div>
      ) : sent ? (
        <p className="tiny pv-sent">
          <Icon name="check" size={13} /> {sent === 'now' ? `Sent. ${parentName} will hear you on WhatsApp.` : `On its way. ${parentName} gets a ${PLAY} button and hears you on tapping it.`}
        </p>
      ) : data.canSend ? (
        <button className="btn ghost sm pv-cta" onClick={() => setRecording({ noteId: unreplied?.id ?? null })}>
          <Icon name="mic" size={14} /> {unreplied ? 'Reply in your voice' : 'Send your voice'}
        </button>
      ) : null}
    </div>
  );
}
