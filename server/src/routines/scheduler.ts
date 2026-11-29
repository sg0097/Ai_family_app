import type { Medicine, ParentProfile, Routine } from '@prisma/client';
import { DateTime } from 'luxon';
import { prisma } from '../lib/db.js';
import { enqueueOutbound } from '../lib/queues.js';
import { reminder } from '../conversation/copy.js';
import { runCareRules } from '../care/rules.js';
import { HttpError } from '../lib/http.js';
import { isDueOn } from './schedule.js';
import { planOf } from '../lib/plan.js';
import { runSpecialDays } from '../care/specialDays.js';

/** Don't send a reminder that is this late (e.g. a routine created at 11:00 for 08:00 starts tomorrow). */
const STALE_AFTER_MINUTES = 120;

/**
 * Runs every minute. No AI here, just four steps:
 *  1. create today's occurrence for each routine due today (in the parent's timezone)
 *  2. send reminders that are due
 *  3. close yesterday's unanswered questions as NO_RESPONSE (missing data, not a missed dose)
 *  4. care rules: follow-ups to the parent, alerts to the child
 */
export async function tick(now: DateTime = DateTime.utc()) {
  const parents = await prisma.parentProfile.findMany({
    where: { consentStatus: 'GRANTED' },
    include: { routines: { where: { active: true } }, user: true },
  });

  // After the 7-day trial, reminders only run for accounts that pay (each message costs money).
  for (const parent of parents.filter((p) => !p.user.suspended && planOf(p.user, now.toJSDate()).active)) {
    const local = now.setZone(parent.timezone);
    const today = local.toISODate()!;

    for (const routine of parent.routines) await materialize(routine, local, now);

    await prisma.routineOccurrence.updateMany({
      where: { parentId: parent.id, status: { in: ['SCHEDULED', 'SENT'] }, localDate: { lt: today } },
      data: { status: 'NO_RESPONSE' },
    });

    // A birthday must never be missed because of another parent's error.
    await runSpecialDays(parent, now).catch((err) => console.error('[special days]', (err as Error).message));
  }

  const due = await prisma.routineOccurrence.findMany({
    where: {
      status: 'SCHEDULED',
      scheduledFor: { lte: now.toJSDate(), gte: now.minus({ minutes: STALE_AFTER_MINUTES }).toJSDate() },
      parent: { consentStatus: 'GRANTED', user: { OR: [{ plan: { in: ['BASIC', 'PREMIUM'] }, OR: [{ planRenewsAt: null }, { planRenewsAt: { gt: now.toJSDate() } }] }, { trialEndsAt: { gt: now.toJSDate() } }] } },
      routine: { active: true },
    },
    include: { routine: { include: { medicine: true } }, parent: true },
  });
  for (const occ of due) await sendReminder(occ.id, occ.parent, occ.routine, now.toJSDate());
  const care = await runCareRules(now);
  return { parents: parents.length, sent: due.length, ...care };
}

async function materialize(routine: Routine, local: DateTime, now: DateTime) {
  if (!isDueOn(routine, local)) return;
  const [hour, minute] = routine.timeOfDay.split(':').map(Number);
  const scheduled = local.set({ hour, minute, second: 0, millisecond: 0 });
  const localDate = local.toISODate()!;

  // Too late to remind today (routine added or consent given after the slot): start tomorrow
  // instead of creating a question that could only ever show as unanswered.
  if (scheduled < now.minus({ minutes: STALE_AFTER_MINUTES })) return;
  await prisma.routineOccurrence.createMany({
    data: [{ routineId: routine.id, parentId: routine.parentId, localDate, scheduledFor: scheduled.toJSDate() }],
    skipDuplicates: true,
  });
}

/** Claim the occurrence (SCHEDULED → SENT) so overlapping ticks can't double-send, then queue the message. */
export async function sendReminder(occurrenceId: string, parent: ParentProfile, routine: Routine & { medicine?: Medicine | null }, at: Date = new Date()) {
  const claimed = await prisma.routineOccurrence.updateMany({
    where: { id: occurrenceId, status: 'SCHEDULED' },
    data: { status: 'SENT', sentAt: at, followUpAt: null, childAlertedAt: null },
  });
  if (claimed.count !== 1) return;
  await enqueueOutbound({ parentId: parent.id, toPhone: parent.phone, occurrenceId, voiceClipId: routine.voiceClipId ?? undefined, ...reminder(parent, routine, occurrenceId, await signature(parent)) });
}

/** The child's first name that signs every reminder: whoever added the parent. */
export async function signature(parent: Pick<ParentProfile, 'userId'> & { signAs?: string | null }) {
  if (parent.signAs?.trim()) return parent.signAs.trim();
  const owner = await prisma.user.findUnique({ where: { id: parent.userId }, select: { name: true } });
  return owner?.name.trim().split(/\s+/)[0] ?? '';
}

/** One-tap nudge: (re)open today's occurrence for a routine and send its reminder immediately. */
export async function sendNow(routineId: string) {
  const routine = await prisma.routine.findUniqueOrThrow({ where: { id: routineId }, include: { parent: true, medicine: true } });
  const localDate = DateTime.utc().setZone(routine.parent.timezone).toISODate()!;
  const existing = await prisma.routineOccurrence.findUnique({ where: { routineId_localDate: { routineId, localDate } } });
  if (existing?.status === 'DONE') throw new HttpError(409, 'Already done today');
  const occ = await prisma.routineOccurrence.upsert({
    where: { routineId_localDate: { routineId, localDate } },
    create: { routineId, parentId: routine.parentId, localDate, scheduledFor: new Date() },
    update: { status: 'SCHEDULED', respondedAt: null, note: null },
  });
  await sendReminder(occ.id, routine.parent, routine);
}
