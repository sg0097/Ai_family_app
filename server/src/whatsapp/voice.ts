import type { ParentProfile, VoiceClip } from '@prisma/client';
import { forWhatsApp } from '../lib/audio.js';
import { prisma } from '../lib/db.js';
import { whatsapp } from './index.js';
import type { SessionMessage } from './types.js';

// The child's voice, delivered. WhatsApp only carries audio within 24 hours of the parent's last
// message and no template can hold audio, so outside that window the parent gets the words and
// a "▶️ Suniye" button instead (copy.ts voiceInvite), and the voice waits in VoiceWaiting. It goes
// the moment the parent taps or writes. Nothing is dropped silently: the child sees it waiting.

/** A voice still waiting after this long is given up; the child sees it didn't reach them. */
export const WAIT_DAYS = 7;
/** At most this many waiting voices go in a row, oldest first. */
const MAX_PER_DELIVERY = 5;
/** A reminder still being asked about. */
const OPEN = new Set(['SCHEDULED', 'SENT', 'NOT_DONE']);

export interface WaitingRow {
  createdAt: Date;
  /** null: not a reminder's voice. Otherwise whether that reminder is still unanswered today. */
  reminderOpen: boolean | null;
}

/**
 * Which waiting voices go now. Tapping Listen sends everything still waiting. Any other message
 * sends them too, except a reminder's voice once that reminder is answered or over ("take your
 * medicine" right after "taken" would only confuse); that one stays for the Listen tap.
 */
export function deliverable<T extends WaitingRow>(rows: T[], mode: 'asked' | 'reply', now: Date): T[] {
  const since = now.getTime() - WAIT_DAYS * 86_400_000;
  return rows
    .filter((r) => r.createdAt.getTime() >= since)
    .filter((r) => mode === 'asked' || r.reminderOpen !== false)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .slice(0, MAX_PER_DELIVERY);
}

/** Send one of the child's clips as a WhatsApp voice note, and keep it in the conversation. */
export async function sendClip(parentId: string | undefined, toPhone: string, clip: VoiceClip, occurrenceId?: string | null) {
  const audio = await forWhatsApp(Buffer.from(clip.data), clip.mime);
  const waMessageId = await whatsapp.sendAudio(toPhone, audio);
  await prisma.message.create({
    data: { parentId, direction: 'OUT', toPhone, body: `🎤 ${clip.label}`, kind: 'audio', voiceClipId: clip.id, waMessageId, occurrenceId: occurrenceId ?? undefined },
  });
}

/** Keep the voice until the parent opens the window. `then` is the question that follows it, if it has buttons. */
export async function holdVoice(parentId: string, voiceClipId: string, from: { occurrenceId?: string; checkInId?: string; session?: SessionMessage }) {
  await prisma.voiceWaiting.create({
    data: {
      parentId,
      voiceClipId,
      occurrenceId: from.occurrenceId,
      checkInId: from.checkInId,
      then: from.session?.buttons?.length ? (from.session as object) : undefined,
    },
  });
}

/** Are we still waiting for an answer to what came with the voice? */
async function stillAsking(w: { occurrenceId: string | null; checkInId: string | null }) {
  if (w.occurrenceId) {
    const occ = await prisma.routineOccurrence.findUnique({ where: { id: w.occurrenceId }, select: { status: true } });
    return occ?.status === 'SENT' || occ?.status === 'NOT_DONE';
  }
  if (w.checkInId) {
    const ci = await prisma.checkIn.findUnique({ where: { id: w.checkInId }, select: { answeredAt: true } });
    return !!ci && !ci.answeredAt;
  }
  return true;
}

export const hasWaitingVoice = (parentId: string) => prisma.voiceWaiting.count({ where: { parentId, status: 'waiting' } });

/**
 * The parent just wrote, so WhatsApp's window is open: send the voices that were waiting, each
 * followed by its question if that's still unanswered. Returns how many went.
 */
export async function deliverWaiting(parent: ParentProfile, mode: 'asked' | 'reply', now = new Date()): Promise<number> {
  const rows = await prisma.voiceWaiting.findMany({
    where: { parentId: parent.id, status: 'waiting' },
    include: { voiceClip: true },
    orderBy: { createdAt: 'asc' },
    take: 20,
  });
  if (!rows.length) return 0;
  const occs = await prisma.routineOccurrence.findMany({
    where: { id: { in: rows.flatMap((r) => (r.occurrenceId ? [r.occurrenceId] : [])) } },
    select: { id: true, status: true },
  });
  const status = new Map(occs.map((o) => [o.id, o.status]));
  const rowsWithState = rows.map((r) => ({ ...r, reminderOpen: r.occurrenceId ? OPEN.has(status.get(r.occurrenceId) ?? '') : null }));

  let sent = 0;
  const played = new Set<string>();
  for (const w of deliverable(rowsWithState, mode, now)) {
    // Claim it first, so a second message from the parent can't send it twice.
    const claimed = await prisma.voiceWaiting.updateMany({ where: { id: w.id, status: 'waiting' }, data: { status: 'sent', sentAt: new Date() } });
    if (claimed.count !== 1) continue;
    try {
      if (!played.has(w.voiceClipId)) {
        await sendClip(parent.id, parent.phone, w.voiceClip, w.occurrenceId);
        played.add(w.voiceClipId);
      }
      const then = w.then as SessionMessage | null;
      if (then && (await stillAsking(w))) {
        const waMessageId = await whatsapp.sendSession(parent.phone, then);
        await prisma.message.create({
          data: { parentId: parent.id, direction: 'OUT', toPhone: parent.phone, body: then.text, kind: 'session', buttons: then.buttons as object[] | undefined, waMessageId, occurrenceId: w.occurrenceId },
        });
      }
      sent++;
    } catch (err) {
      // Keep it waiting: it goes with their next message or tap, instead of being lost.
      await prisma.voiceWaiting.update({ where: { id: w.id }, data: { status: 'waiting', sentAt: null } });
      console.error('[voice] waiting voice not sent, kept for later:', (err as Error).message);
    }
  }
  return sent;
}

/** Give up on voices nobody opened for a week, or on every waiting voice once the parent says STOP. */
export async function expireWaiting(where: { before?: Date; parentId?: string }) {
  const res = await prisma.voiceWaiting.updateMany({
    where: { status: 'waiting', ...(where.before && { createdAt: { lt: where.before } }), ...(where.parentId && { parentId: where.parentId }) },
    data: { status: 'expired' },
  });
  return res.count;
}
