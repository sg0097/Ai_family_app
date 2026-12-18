import type { ParentProfile, SpecialDay } from '@prisma/client';
import { DateTime } from 'luxon';
import { voiceInvite, wish } from '../conversation/copy.js';
import { prisma } from '../lib/db.js';
import { enqueueOutbound } from '../lib/queues.js';
import { signature, voiceAllowed } from '../routines/scheduler.js';
import { notifyChild } from './notify.js';

/** The child hears about it the evening before, from this hour (parent's time). */
const EVE_HOUR = 18;
/** The wish goes to the parent at this hour on the day. */
const WISH_HOUR = 8;

/** Does this birthday or anniversary fall on that date? 29 February is kept on the 28th in other years. */
export function occursOn(sd: Pick<SpecialDay, 'month' | 'day'>, d: DateTime): boolean {
  if (sd.month !== d.month) return false;
  if (sd.day === d.day) return true;
  return sd.month === 2 && sd.day === 29 && !d.isInLeapYear && d.day === 28;
}

const KIND_EMOJI: Record<string, string> = { BIRTHDAY: '🎂', ANNIVERSARY: '💐', OTHER: '🗓️' };

/** Runs with the scheduler every minute; every step is idempotent. */
export async function runSpecialDays(parent: ParentProfile, now: DateTime) {
  const days = await prisma.specialDay.findMany({ where: { parentId: parent.id } });
  if (!days.length) return;
  const local = now.setZone(parent.timezone);
  const tomorrow = local.plus({ days: 1 });

  for (const sd of days) {
    const emoji = KIND_EMOJI[sd.kind] ?? '🗓️';
    if (local.hour >= EVE_HOUR && occursOn(sd, tomorrow)) {
      await notifyChild({
        parentId: parent.id,
        kind: 'SPECIAL_DAY',
        title: `${emoji} Tomorrow: ${sd.label}`,
        body: sd.wish
          ? `Your wish${sd.voiceClipId ? ', in your voice,' : ''} goes to ${parent.name} at ${WISH_HOUR}:00 AM, signed by you. A call would make the day.`
          : `A call or a voice note in the morning would make the day.`,
        dedupeKey: `special:${sd.id}:${tomorrow.year}:eve`,
      });
    }
    if (local.hour >= WISH_HOUR && occursOn(sd, local)) {
      let sent = false;
      if (sd.wish) {
        // Claim this year's wish first, so overlapping ticks can't send it twice.
        const claimed = await prisma.specialDay.updateMany({
          where: { id: sd.id, OR: [{ lastSentYear: null }, { lastSentYear: { not: local.year } }] },
          data: { lastSentYear: local.year },
        });
        if (claimed.count === 1) {
          const family = await signature(parent);
          await enqueueOutbound({
            parentId: parent.id,
            toPhone: parent.phone,
            ...wish(parent, sd.wish, family),
            ...(sd.voiceClipId && (await voiceAllowed(parent)) && { voiceClipId: sd.voiceClipId, voiceInvite: voiceInvite(parent, sd.wish, family) }),
          });
          sent = true;
        }
      }
      await notifyChild({
        parentId: parent.id,
        kind: 'SPECIAL_DAY',
        title: `${emoji} Today: ${sd.label}`,
        body: sent || sd.lastSentYear === local.year ? `Your wish went to ${parent.name} this morning. Call when you can ❤️` : `Call ${parent.name} today ❤️`,
        dedupeKey: `special:${sd.id}:${local.year}:day`,
      });
    }
  }
}
