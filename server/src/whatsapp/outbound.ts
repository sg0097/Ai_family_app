import { prisma } from '../lib/db.js';
import { maskPhone } from '../lib/phone.js';
import { whatsapp } from './index.js';
import type { SessionMessage, TemplateMessage } from './types.js';
import { deliverWaiting, holdVoice, sendClip } from './voice.js';

export interface OutboundJob {
  parentId?: string; // conversation this belongs to
  toPhone: string;
  /** The message. Absent on a job that only delivers voices that were waiting. */
  session?: SessionMessage;
  template?: TemplateMessage; // needed when the 24h window is closed
  alwaysTemplate?: boolean; // recipient's window is unknown (e.g. alerts to the child)
  windowKnownOpen?: boolean; // caller checked the 24h window itself (e.g. the profile is being deleted)
  occurrenceId?: string;
  checkInId?: string;
  /** The child's voice note, sent just before the text. */
  voiceClipId?: string;
  /**
   * Sent instead when the 24h window is closed and audio can't go: the words plus a Listen
   * button. The voice then waits for the parent's tap (whatsapp/voice.ts).
   */
  voiceInvite?: { session: SessionMessage; template: TemplateMessage };
  /** After this job's message, send the child's voices that were waiting for the parent to write. */
  deliverWaiting?: 'asked' | 'reply';
}

const SESSION_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Send one message, picking a free-form session message or a paid template depending on the 24h window. */
export async function sendOutbound(job: OutboundJob) {
  const parent = job.parentId ? await prisma.parentProfile.findUnique({ where: { id: job.parentId } }) : null;
  // The parent was removed after this was queued (or they said STOP): send nothing.
  if (job.parentId && !parent) return;
  if (parent && parent.consentStatus !== 'GRANTED' && job.occurrenceId) return;
  const windowOpen =
    !job.alwaysTemplate && (job.windowKnownOpen || (!!parent?.lastInboundAt && Date.now() - parent.lastInboundAt.getTime() < SESSION_WINDOW_MS));

  const log = (msg: SessionMessage, kind: string, waMessageId: string | null) =>
    prisma.message.create({
      data: {
        parentId: job.parentId,
        direction: 'OUT',
        toPhone: job.toPhone,
        body: msg.text,
        kind,
        buttons: msg.buttons ? (msg.buttons as object[]) : undefined,
        waMessageId,
        occurrenceId: job.occurrenceId,
      },
    });

  if (job.session) {
    let voiceWaits = false;
    const clip = job.voiceClipId ? await prisma.voiceClip.findUnique({ where: { id: job.voiceClipId } }) : null;
    if (clip && windowOpen) {
      try {
        await sendClip(job.parentId, job.toPhone, clip, job.occurrenceId);
      } catch (err) {
        // A voice note that can't be converted or sent must not stop the reminder text.
        console.error('[outbound] voice note failed, sending text only:', (err as Error).message);
      }
    } else if (clip && parent && job.voiceInvite) {
      // Audio can't go now. Say a voice is waiting (one tap to hear it), and keep it for that tap.
      const invite = job.voiceInvite;
      await log(invite.session, 'template', await whatsapp.sendTemplate(job.toPhone, invite.template, invite.session));
      await holdVoice(parent.id, clip.id, job);
      voiceWaits = true;
    }

    if (voiceWaits) {
      // The question follows the voice, once they tap.
    } else if (windowOpen) {
      await log(job.session, 'session', await whatsapp.sendSession(job.toPhone, job.session));
    } else if (job.template) {
      await log(job.session, 'template', await whatsapp.sendTemplate(job.toPhone, job.template, job.session));
    } else {
      // Free-form text outside the window would be rejected by WhatsApp.
      console.warn(`[outbound] dropped message to ${maskPhone(job.toPhone)}: session window closed and no template`);
      await log(job.session, 'dropped', null);
    }
  }

  if (job.deliverWaiting && parent?.consentStatus === 'GRANTED') await deliverWaiting(parent, job.deliverWaiting);
}
