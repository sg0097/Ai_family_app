import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, getToken } from '../api';
import { useApi } from '../hooks';
import type { VoiceClip } from '../types';
import { Icon } from './Icon';

// The child's own voice, recorded in the browser and played to the parent on WhatsApp.

const MAX_SECONDS = 60;
// WhatsApp takes MP4/AAC and OGG/Opus. Chrome records WebM, which plays here but needs converting before a live WhatsApp send (see README).
const MIME_PREFERENCE = ['audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/webm'];
const pickMime = () => (typeof MediaRecorder === 'undefined' ? null : MIME_PREFERENCE.find((m) => MediaRecorder.isTypeSupported(m)) ?? '');

const fmtSecs = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

/** Audio needs the sign-in header, so it's fetched as a blob instead of pointing <audio> at the URL. */
function useClipUrl(path: string | null) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!path) return;
    let made: string | null = null;
    let live = true;
    fetch(`/api${path}`, { headers: { Authorization: `Bearer ${getToken()}` } })
      .then((r) => (r.ok ? r.blob() : null))
      .then((b) => {
        if (b && live) setUrl((made = URL.createObjectURL(b)));
      });
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [path]);
  return url;
}

/** A small round play button with a progress ring, WhatsApp-voice-note style. */
export function VoicePlay({ id, src, seconds, label, onPlay }: { id?: string; src?: string; seconds: number; label: string; onPlay?: () => void }) {
  const [load, setLoad] = useState(false);
  const url = useClipUrl(load ? src ?? `/voice/${id}/audio` : null);
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [t, setT] = useState(0);

  useEffect(() => {
    if (url && load && audio.current?.paused) audio.current.play().catch(() => setPlaying(false));
  }, [url, load]);

  const toggle = () => {
    if (!url) return setLoad(true);
    const a = audio.current!;
    if (a.paused) a.play();
    else a.pause();
  };
  const p = seconds ? Math.min(1, t / seconds) : 0;
  return (
    <span className="voice-play">
      <button type="button" className={`vp-btn${playing ? ' on' : ''}`} onClick={toggle} aria-label={`${playing ? 'Pause' : 'Play'} ${label}`}>
        <Icon name={playing ? 'stop' : 'play'} size={13} />
      </button>
      <span className="vp-track" aria-hidden><span style={{ width: `${p * 100}%` }} /></span>
      <span className="tiny num">{playing || t ? fmtSecs(t) : seconds ? fmtSecs(seconds) : 'Voice note'}</span>
      {url && <audio ref={audio} src={url} onPlay={() => { setPlaying(true); onPlay?.(); }} onPause={() => setPlaying(false)} onEnded={() => { setPlaying(false); setT(0); }} onTimeUpdate={(e) => setT(e.currentTarget.currentTime)} />}
    </span>
  );
}

const toBase64 = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1]);
    fr.onerror = reject;
    fr.readAsDataURL(blob);
  });

/** The microphone, as a small state machine: idle → recording → a finished clip. */
export function useRecorder(onDone: (clip: { blob: Blob; seconds: number; base64: () => Promise<string> }) => void) {
  const [recording, setRecording] = useState(false);
  const [secs, setSecs] = useState(0);
  const [error, setError] = useState('');
  const rec = useRef<MediaRecorder | null>(null);
  const timer = useRef<number>();
  const done = useRef(onDone);
  done.current = onDone;
  const mime = pickMime();

  useEffect(() => () => { window.clearInterval(timer.current); rec.current?.stream.getTracks().forEach((t) => t.stop()); }, []);

  const stop = () => {
    window.clearInterval(timer.current);
    if (rec.current?.state === 'recording') rec.current.stop();
  };

  async function start() {
    setError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const r = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      const chunks: Blob[] = [];
      const began = Date.now();
      r.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      r.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        setRecording(false);
        const blob = new Blob(chunks, { type: r.mimeType || mime || 'audio/webm' });
        const seconds = Math.max(1, Math.min(MAX_SECONDS, Math.round((Date.now() - began) / 1000)));
        if (blob.size) done.current({ blob, seconds, base64: () => toBase64(blob) });
      };
      rec.current = r;
      r.start();
      setSecs(0);
      setRecording(true);
      timer.current = window.setInterval(() => {
        const s = Math.floor((Date.now() - began) / 1000);
        setSecs(s);
        if (s >= MAX_SECONDS) stop();
      }, 250);
    } catch {
      setError('Microphone access is needed to record. Allow it in the browser’s address bar and try again.');
    }
  }
  return { supported: mime !== null, recording, secs, error, start, stop };
}

/** Live recording: pulse, time, a moving wave, and stop. */
function RecLive({ secs, onStop }: { secs: number; onStop: () => void }) {
  return (
    <div className="rec-live">
      <span className="rec-pulse" aria-hidden />
      <span className="num"><b>{fmtSecs(secs)}</b> <span className="tiny">/ 1:00</span></span>
      <span className="rec-wave" aria-hidden>{Array.from({ length: 18 }, (_, i) => <i key={i} style={{ animationDelay: `${(i % 6) * 90}ms` }} />)}</span>
      <button type="button" className="btn sm" onClick={onStop}><Icon name="stop" size={12} /> Stop</button>
    </div>
  );
}

/**
 * Record → listen back → save to the library, or (reply) send straight to the parent's WhatsApp.
 */
export function VoiceRecorder({ parentId, parentName, onSaved, reply }: { parentId: string; parentName: string; onSaved: () => void; reply?: { noteId: string | null } }) {
  const [clip, setClip] = useState<{ blob: Blob; seconds: number; base64: () => Promise<string> } | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [label, setLabel] = useState('');
  const [error, setError] = useState<{ text: string; plan?: boolean } | null>(null);
  const mic = useRecorder((c) => { setClip(c); setPreview(URL.createObjectURL(c.blob)); });

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  async function save() {
    if (!clip) return;
    setSaving(true);
    setError(null);
    try {
      const data = await clip.base64();
      const body = { mime: clip.blob.type, seconds: clip.seconds, data };
      if (reply) await api(`/parents/${parentId}/voice-reply`, { body: { ...body, noteId: reply.noteId } });
      else await api(`/parents/${parentId}/voice`, { body: { ...body, label: label.trim() || `For ${parentName}` } });
      setClip(null);
      setLabel('');
      onSaved();
    } catch (e) {
      setError({ text: (e as Error).message, plan: e instanceof ApiError && e.status === 402 });
    } finally {
      setSaving(false);
    }
  }

  if (!mic.supported) return <p className="tiny">This browser can’t record audio. Try Chrome or Safari.</p>;
  const state = mic.recording ? 'recording' : clip ? 'review' : 'idle';

  return (
    <div className={`recorder ${state}${reply ? ' reply' : ''}`}>
      {state === 'idle' && (
        <button type="button" className="rec-btn" onClick={mic.start}>
          <span className="rec-dot"><Icon name="mic" size={18} /></span>
          {reply
            ? <span><b>Reply in your voice</b><span className="tiny" style={{ display: 'block' }}>It reaches {parentName} on WhatsApp as a voice note.</span></span>
            : <span><b>Record a voice note</b><span className="tiny" style={{ display: 'block' }}>Up to a minute. “{parentName}, dawai le lo, main yaad kar raha hoon.”</span></span>}
        </button>
      )}
      {state === 'recording' && <RecLive secs={mic.secs} onStop={mic.stop} />}
      {state === 'review' && preview && (
        <div className="rec-review">
          <audio src={preview} controls />
          {!reply && <input className="input" placeholder={`Name it, e.g. “Good morning, ${parentName}”`} value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} />}
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn quiet sm" onClick={() => setClip(null)}>{reply ? 'Record again' : 'Discard'}</button>
            <button type="button" className="btn sm" disabled={saving} onClick={save}>{saving ? (reply ? 'Sending…' : 'Saving…') : reply ? `Send to ${parentName}` : 'Save'}</button>
          </div>
        </div>
      )}
      {(error || mic.error) && <p className="error small" style={{ marginTop: 8 }}>{error?.text ?? mic.error}{error?.plan && <> · <Link to="/app/plan">See Premium</Link></>}</p>}
    </div>
  );
}

/** The library: every clip, what it's used with, and the recorder. */
export function VoiceLibrary({ parentId, parentName, notify }: { parentId: string; parentName: string; notify: (m: string) => void }) {
  const clips = useApi<VoiceClip[]>(`/parents/${parentId}/voice`);
  async function remove(c: VoiceClip) {
    if (!window.confirm(`Delete “${c.label}”?${c.routines.length ? ' Reminders using it will go back to text only.' : ''}`)) return;
    await api(`/voice/${c.id}`, { method: 'DELETE' });
    clips.reload();
    notify('Voice note deleted');
  }
  return (
    <section className="card">
      <div className="card-head" style={{ marginBottom: 10 }}>
        <div>
          <h2><span className="h-ic t-violet"><Icon name="mic" size={15} /></span>Your voice</h2>
          <p className="tiny" style={{ marginTop: 2 }}>A reminder in your own voice is the one {parentName} won’t ignore. Add one to any reminder, or send it with a check-in.</p>
        </div>
      </div>
      <VoiceRecorder parentId={parentId} parentName={parentName} onSaved={() => { clips.reload(); notify('Voice note saved'); }} />
      {clips.data && clips.data.length > 0 && (
        <ul className="clip-list">
          {clips.data.map((c) => (
            <li key={c.id}>
              <VoicePlay id={c.id} seconds={c.seconds} label={c.label} />
              <div style={{ minWidth: 0 }}>
                <div className="clip-label">{c.label}</div>
                <div className="tiny">{c.routines.length ? `Plays with ${c.routines.map((r) => r.name).join(', ')}` : 'Not on a reminder yet'} · by {c.author}</div>
              </div>
              <button className="icon-btn" aria-label={`Delete ${c.label}`} onClick={() => remove(c)}><Icon name="trash" size={15} /></button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Pick which clip plays with a reminder. */
export function VoicePicker({ parentId, routineId, value, onChange }: { parentId: string; routineId: string; value: string | null; onChange: (id: string | null) => void }) {
  const clips = useApi<VoiceClip[]>(`/parents/${parentId}/voice`);
  const [error, setError] = useState('');
  if (!clips.data?.length) return <p className="tiny">Record a voice note in the Care tab to play it with this reminder.</p>;
  return (
    <div>
      <select
        className="input"
        value={value ?? ''}
        onChange={async (e) => {
          const id = e.target.value || null;
          setError('');
          try {
            await api(`/routines/${routineId}/voice`, { method: 'PUT', body: { voiceClipId: id } });
            onChange(id);
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      >
        <option value="">Text only</option>
        {clips.data.map((c) => <option key={c.id} value={c.id}>{c.label} ({fmtSecs(c.seconds)})</option>)}
      </select>
      {error && <p className="error small" style={{ marginTop: 6 }}>{error}</p>}
    </div>
  );
}
