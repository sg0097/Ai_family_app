import type { ParentProfile, Routine } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { payload, reminderLead, voiceInvite, voiceMessage } from '../src/conversation/copy.js';
import { isListenRequest } from '../src/conversation/rules.js';
import { templateParam } from '../src/whatsapp/meta.js';
import { deliverable, WAIT_DAYS } from '../src/whatsapp/voice.js';

const parent = (language: ParentProfile['language']) => ({ id: 'p1', name: 'Mummy', language }) as ParentProfile;
const routine = (over: Partial<Routine> = {}) => ({ id: 'r1', type: 'MEDICINE', name: 'morning wali dawa', frequency: 'DAILY', message: null, ...over }) as Routine;

const now = new Date('2026-12-13T10:00:00Z');
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);

describe('which waiting voices go', () => {
  const rows = [
    { id: 'hello', createdAt: hoursAgo(30), reminderOpen: null },
    { id: 'answered', createdAt: hoursAgo(5), reminderOpen: false },
    { id: 'open', createdAt: hoursAgo(2), reminderOpen: true },
    { id: 'old', createdAt: hoursAgo(WAIT_DAYS * 24 + 1), reminderOpen: null },
  ];

  it('tapping Listen sends everything still waiting, oldest first', () => {
    expect(deliverable(rows, 'asked', now).map((r) => r.id)).toEqual(['hello', 'answered', 'open']);
  });

  it('any other message sends them too, but not the voice of a reminder already answered', () => {
    expect(deliverable(rows, 'reply', now).map((r) => r.id)).toEqual(['hello', 'open']);
  });

  it('gives up after a week', () => {
    expect(deliverable([rows[3]!], 'asked', now)).toEqual([]);
  });

  it('sends at most five in a row', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ id: String(i), createdAt: hoursAgo(i + 1), reminderOpen: null }));
    expect(deliverable(many, 'asked', now)).toHaveLength(5);
  });
});

describe('the Listen invite', () => {
  it('says who it is from and offers one tap, in each language', () => {
    for (const [lang, button] of [['HINGLISH', '▶️ Suniye'], ['HINDI', '▶️ सुनिए'], ['ENGLISH', '▶️ Listen']] as const) {
      const out = voiceInvite(parent(lang), 'Mummy, dawa le li? ❤️', 'Priya');
      expect(out.session.text).toContain('Mummy, dawa le li? ❤️');
      expect(out.session.text).toContain('Priya');
      expect(out.session.buttons).toEqual([{ id: payload.listen, title: button }]);
      expect(out.template).toMatchObject({ name: 'child_voice', params: ['Mummy, dawa le li? ❤️', 'Priya'], buttonPayloads: [payload.listen] });
      expect(button.length).toBeLessThanOrEqual(20); // WhatsApp's button limit
    }
  });

  it('a hello and a reply each get their own first line', () => {
    expect(voiceMessage(parent('HINGLISH'), 'Priya', 'hello').voiceInvite.session.text).toMatch(/^Namaste Mummy/);
    expect(voiceMessage(parent('ENGLISH'), 'Priya', 'reply').voiceInvite.session.text).toMatch(/^Mummy, a reply to your voice note/);
    expect(voiceMessage(parent('ENGLISH'), 'Priya', 'hello').session.text).toBe('A voice note from Priya 🎤❤️');
  });

  it('starts from the reminder as written, or the standard words', () => {
    expect(reminderLead(parent('HINGLISH'), routine({ message: 'Mummy, dawai time ❤️' }))).toBe('Mummy, dawai time ❤️');
    expect(reminderLead(parent('HINGLISH'), routine())).toBe('Mummy, morning wali dawa le li? ❤️');
  });
});

describe('the parent asking to hear it', () => {
  it('understands the button and the word typed', () => {
    for (const t of ['▶️ Suniye', 'suno', 'Suno ji', 'सुनिए', 'Listen', 'play']) expect(isListenRequest(t)).toBe(true);
  });
  it('does not mistake other replies for it', () => {
    for (const t of ['haan', 'suno beta kal baat karte hain', 'BP 130/80', 'sunday']) expect(isListenRequest(t)).toBe(false);
  });
});

describe('template parameters', () => {
  it('have no line breaks, tabs or long runs of spaces (WhatsApp rejects them)', () => {
    expect(templateParam('Mummy,\ndawai le lo\t❤️')).toBe('Mummy, dawai le lo ❤️');
    expect(templateParam('a        b')).toBe('a    b');
    expect(templateParam('  ')).toBe('-');
  });
});
