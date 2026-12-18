import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { useApi } from '../../hooks';
import type { CheckIns, ParentVoiceNotes } from '../../types';
import { Icon } from '../Icon';
import { PLAY, VoiceRecorder } from '../Voice';

/** One click to send a warm "how are you?" with one-tap answers, or to say it in your own voice. */
export function SayHi({ parentId, parentName, onSent }: { parentId: string; parentName: string; onSent: () => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [state, setState] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [speak, setSpeak] = useState(false);
  const [sentNote, setSentNote] = useState('');
  const [error, setError] = useState('');
  const { data } = useApi<CheckIns>(open ? `/parents/${parentId}/check-ins` : null);
  const voices = useApi<ParentVoiceNotes>(open ? `/parents/${parentId}/voice-notes` : null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);

  const done = (note: string) => {
    setSentNote(note);
    setState('sent');
    onSent();
    setTimeout(() => { setOpen(false); setState('idle'); setText(''); setSpeak(false); }, note.length > 30 ? 2400 : 1300);
  };

  async function send(message: string) {
    setState('sending');
    setError('');
    try {
      await api(`/parents/${parentId}/check-ins`, { body: { text: message } });
      done(`Sent to ${parentName}`);
    } catch (e) {
      setError((e as Error).message);
      setState('idle');
    }
  }

  return (
    <div className="sayhi" ref={box}>
      <button className="btn ghost" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="message" size={15} /> Say hi</button>
      {open && (
        <div className="sayhi-pop" role="dialog" aria-label={`Say hi to ${parentName}`}>
          {state === 'sent' ? (
            <div className="sayhi-sent"><span className="sent-check"><Icon name="check" size={20} stroke={3} /></span>{sentNote}</div>
          ) : speak ? (
            <div className="sayhi-voice">
              <VoiceRecorder compact parentId={parentId} parentName={parentName} mode={{ kind: 'send', noteId: null, windowOpen: voices.data?.windowOpen ?? true }}
                onSaved={(r) => done(r.waiting ? `${parentName} gets a ${PLAY} button and hears you on tapping it` : `Sent to ${parentName}`)} />
              <button className="link-btn small" onClick={() => setSpeak(false)}>Back</button>
            </div>
          ) : (
            <>
              <p className="tiny" style={{ margin: '0 0 8px' }}>{parentName} answers with one tap</p>
              {(data?.ideas ?? []).map((i) => (
                <button key={i} className="sayhi-idea" disabled={state === 'sending'} onClick={() => send(i)}>{i}<Icon name="send" size={13} /></button>
              ))}
              <form className="sayhi-own" onSubmit={(e) => { e.preventDefault(); if (text.trim()) send(text.trim()); }}>
                <input className="input" placeholder="Or your own words…" value={text} maxLength={200} onChange={(e) => setText(e.target.value)} />
                <button className="btn sm" disabled={!text.trim() || state === 'sending'} aria-label="Send"><Icon name="send" size={13} /></button>
              </form>
              <button className="sayhi-mic" onClick={() => setSpeak(true)}><Icon name="mic" size={14} /> Say it in your voice</button>
              {error && <p className="error small" style={{ marginTop: 6 }}>{error}</p>}
            </>
          )}
        </div>
      )}
    </div>
  );
}
