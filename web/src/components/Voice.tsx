import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, getToken } from '../api';
import { useApi } from '../hooks';
import type { SentVoice, VoiceClip } from '../types';
import { Icon, type IconName } from './Icon';

// The child's own voice, recorded in the browser and played to the parent on WhatsApp.

const MAX_SECONDS = 60;
// WhatsApp takes MP4/AAC and OGG/Opus. Chrome records WebM; the server converts it before sending.
const MIME_PREFERENCE = ['audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/webm'];
const pickMime = () => (typeof MediaRecorder === 'undefined' ? null : MIME_PREFERENCE.find((m) => MediaRecorder.isTypeSupported(m)) ?? '');

export const fmtSecs = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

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

/** Save a voice note to the device, with the name the server gives it ("Mummy 12 Dec 2026, 8.14 PM.mp3"). */
export async function downloadAudio(path: string) {
  const res = await fetch(`/api${path}?download=1`, { headers: { Authorization: `Bearer ${getToken()}` } });
  if (!res.ok) throw new Error('Couldn’t save that voice note. Try again.');
  const cd = res.headers.get('Content-Disposition') ?? '';
  const star = cd.match(/filename\*=UTF-8''([^;]+)/);
  const name = star ? decodeURIComponent(star[1]) : cd.match(/filename="([^"]+)"/)?.[1] ?? 'voice-note';
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** ▶ drawn as text, not the blue emoji: colour stays for meaning. */
export const PLAY = '▶\uFE0E';

/** How a voice the family sent is named in lists: what it was, without repeating who sent it. */
export const voiceTitle = (v: Pick<SentVoice, 'kind' | 'label'>) => (v.kind === 'reply' ? 'Reply' : v.kind === 'hello' ? 'Hello' : v.kind === 'wish' ? 'Wish' : `“${v.label}”`);

/** Where the family's voice is: waiting for the parent's tap, sent, seen (WhatsApp's read receipt), or not reached. */
export function sentStatus(v: Pick<SentVoice, 'status'>, parentName: string): { text: string; tone: 'ok' | 'wait' | 'muted' | 'bad'; icon: IconName } {
  switch (v.status) {
    case 'waiting': return { text: `Waiting for ${parentName} to tap ${PLAY}`, tone: 'wait', icon: 'clock' };
    case 'expired': return { text: `Didn’t reach ${parentName}`, tone: 'muted', icon: 'x' };
    case 'failed': return { text: 'Couldn’t be sent', tone: 'bad', icon: 'alert' };
    case 'read': return { text: 'Seen', tone: 'ok', icon: 'check' };
    case 'delivered': return { text: 'Delivered', tone: 'muted', icon: 'check' };
    default: return { text: 'Sent', tone: 'muted', icon: 'check' };
  }
}

/** A small round play button with a progress line, WhatsApp-voice-note style. */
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
 * What a recording is for:
 *  - library: kept, to play with reminders and check-ins
 *  - send: straight to the parent now (a hello, or a reply to their voice note)
 *  - wish: goes with a birthday or anniversary wish
 *  - reminder: kept in the library and played with the reminder being edited
 */
export type RecorderMode =
  | { kind: 'library' }
  | { kind: 'send'; noteId: string | null; windowOpen: boolean }
  | { kind: 'wish' }
  | { kind: 'reminder'; label: string };

export interface Recorded { id: string; seconds: number; waiting?: boolean }

/** Record → listen back → save, or send straight to the parent's WhatsApp. */
export function VoiceRecorder({ parentId, parentName, mode, onSaved, compact }: {
  parentId: string;
  parentName: string;
  mode: RecorderMode;
  onSaved: (r: Recorded) => void;
  compact?: boolean;
}) {
  const [clip, setClip] = useState<{ blob: Blob; seconds: number; base64: () => Promise<string> } | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [label, setLabel] = useState('');
  const [error, setError] = useState<{ text: string; plan?: boolean } | null>(null);
  const mic = useRecorder((c) => { setClip(c); setPreview(URL.createObjectURL(c.blob)); });

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  const prompt: Record<RecorderMode['kind'], [string, string]> = {
    library: ['Record a voice note', `Up to a minute. “${parentName}, dawai le lo, main yaad kar raha hoon.”`],
    send: [
      mode.kind === 'send' && mode.noteId ? 'Reply in your voice' : 'Say it in your voice',
      mode.kind === 'send' && !mode.windowOpen ? `${parentName} gets a ${PLAY} button on WhatsApp, and hears you on tapping it.` : `It reaches ${parentName} on WhatsApp now.`,
    ],
    wish: ['Record your wish', `${parentName} hears it that morning, with your words.`],
    reminder: ['Record it in your voice', 'Plays just before this reminder.'],
  };
  const [title, sub] = prompt[mode.kind];

  async function save() {
    if (!clip) return;
    setSaving(true);
    setError(null);
    try {
      const data = await clip.base64();
      const body = { mime: clip.blob.type, seconds: clip.seconds, data };
      let res: { id: string; waiting?: boolean };
      if (mode.kind === 'send') res = await api(`/parents/${parentId}/voice-send`, { body: { ...body, noteId: mode.noteId } });
      else if (mode.kind === 'wish') res = await api(`/parents/${parentId}/voice`, { body: { ...body, kind: 'wish', label: `Wish for ${parentName}` } });
      else if (mode.kind === 'reminder') res = await api(`/parents/${parentId}/voice`, { body: { ...body, label: mode.label.trim().slice(0, 60) || `For ${parentName}` } });
      else res = await api(`/parents/${parentId}/voice`, { body: { ...body, label: label.trim() || `For ${parentName}` } });
      const seconds = clip.seconds;
      setClip(null);
      setLabel('');
      onSaved({ ...res, seconds });
    } catch (e) {
      setError({ text: (e as Error).message, plan: e instanceof ApiError && e.status === 402 });
    } finally {
      setSaving(false);
    }
  }

  if (!mic.supported) return <p className="tiny">This browser can’t record audio. Try Chrome or Safari.</p>;
  const state = mic.recording ? 'recording' : clip ? 'review' : 'idle';
  const send = mode.kind === 'send';

  return (
    <div className={`recorder ${state}${send ? ' reply' : ''}${compact ? ' compact' : ''}`}>
      {state === 'idle' && (
        <button type="button" className="rec-btn" onClick={mic.start}>
          <span className="rec-dot"><Icon name="mic" size={compact ? 15 : 18} /></span>
          <span><b>{title}</b><span className="tiny" style={{ display: 'block' }}>{sub}</span></span>
        </button>
      )}
      {state === 'recording' && <RecLive secs={mic.secs} onStop={mic.stop} />}
      {state === 'review' && preview && (
        <div className="rec-review">
          <audio src={preview} controls />
          {mode.kind === 'library' && <input className="input" placeholder={`Name it, e.g. “Good morning, ${parentName}”`} value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} />}
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn quiet sm" onClick={() => setClip(null)}>{send ? 'Record again' : 'Discard'}</button>
            <button type="button" className="btn sm" disabled={saving} onClick={save}>
              {saving ? (send ? 'Sending…' : 'Saving…') : send ? `Send to ${parentName}` : mode.kind === 'library' ? 'Save' : 'Use this'}
            </button>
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
          <p className="tiny" style={{ marginTop: 2 }}>A reminder in your own voice is the one {parentName} won’t ignore. Add one to any reminder.</p>
        </div>
      </div>
      <VoiceRecorder parentId={parentId} parentName={parentName} mode={{ kind: 'library' }} onSaved={() => { clips.reload(); notify('Voice note saved'); }} />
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

/**
 * Which clip plays with a reminder: pick a saved one or record it right here. With `routineId`
 * the choice is saved at once; without (a reminder not created yet) the dialog saves it after.
 */
export function VoicePicker({ parentId, parentName, routineId, routineName, value, onChange }: {
  parentId: string;
  parentName: string;
  routineId?: string;
  routineName: string;
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  const clips = useApi<VoiceClip[]>(`/parents/${parentId}/voice`);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState('');

  async function choose(id: string | null) {
    setError('');
    try {
      if (routineId) await api(`/routines/${routineId}/voice`, { method: 'PUT', body: { voiceClipId: id } });
      onChange(id);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  if (!clips.data) return null;
  const none = clips.data.length === 0;
  const chosen = clips.data.find((c) => c.id === value);
  return (
    <div className="voice-picker">
      {!none && (
        <div className="vpk-row">
          <select className="input" aria-label="Voice note" value={value ?? ''} onChange={(e) => choose(e.target.value || null)}>
            <option value="">Text only</option>
            {clips.data.map((c) => <option key={c.id} value={c.id}>{c.label} ({fmtSecs(c.seconds)})</option>)}
          </select>
          {chosen && <VoicePlay key={chosen.id} id={chosen.id} seconds={chosen.seconds} label={chosen.label} />}
        </div>
      )}
      {none || recording ? (
        <div className="vpk-rec">
          <VoiceRecorder compact parentId={parentId} parentName={parentName} mode={{ kind: 'reminder', label: routineName || `For ${parentName}` }}
            onSaved={async ({ id }) => { setRecording(false); await clips.reload(); await choose(id); }} />
          {recording && <button type="button" className="link-btn small" onClick={() => setRecording(false)}>Cancel</button>}
        </div>
      ) : (
        <button type="button" className="link-btn small vpk-new" onClick={() => setRecording(true)}><Icon name="mic" size={13} /> Record a new one</button>
      )}
      {error && <p className="error small" style={{ marginTop: 6 }}>{error}</p>}
    </div>
  );
}
