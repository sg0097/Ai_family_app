import { DateTime } from 'luxon';
import { daysLeft } from '../care/refill.js';
import { occursOn } from '../care/specialDays.js';
import { prisma } from '../lib/db.js';
import { expectedGapDays } from '../routines/schedule.js';

// "What to do": the next useful things for the child, each with one button. Fixed rules over
// what the parent actually said, no AI. These are things the *family* can do (call, remind,
// refill, tell the doctor). Never medical advice, never a judgement of a reading.

export type SuggestionAction =
  | { kind: 'call'; label: string }
  | { kind: 'remind'; label: string; routineId: string }
  | { kind: 'open'; label: string; to: string }
  | { kind: 'add'; label: string; type: 'WATER' | 'BP' | 'SUGAR' | 'MEDICINE' | 'WALK' | 'WELLBEING'; time: string };

export interface Suggestion {
  id: string; // stable, so the child can hide it for today
  icon: string; // web Icon name
  title: string;
  why: string; // the facts it comes from
  tone: 'needs' | 'care' | 'nice';
  action: SuggestionAction;
}

const MAX = 4;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export async function suggestions(parentId: string): Promise<Suggestion[]> {
  const parent = await prisma.parentProfile.findUniqueOrThrow({
    where: { id: parentId },
    include: { routines: { where: { active: true } } },
  });
  const zone = parent.timezone;
  const now = DateTime.now().setZone(zone);
  const weekAgo = now.minus({ days: 7 }).startOf('day');
  const day = (d: Date | string) => (typeof d === 'string' ? DateTime.fromISO(d, { zone }) : DateTime.fromJSDate(d).setZone(zone));
  const short = (d: Date | string) => day(d).toFormat('ccc');
  const name = parent.name;
  const out: (Suggestion & { rank: number })[] = [];
  const add = (rank: number, s: Suggestion) => out.push({ ...s, rank });

  if (parent.consentStatus !== 'GRANTED') return [];

  const [occs, events, medicines, appointments, specialDays, unheard, waitingVoice, needs] = await Promise.all([
    prisma.routineOccurrence.findMany({
      where: { parentId, localDate: { gte: weekAgo.toISODate()! } },
      include: { routine: true },
    }),
    prisma.healthEvent.findMany({ where: { parentId, occurredAt: { gte: weekAgo.toJSDate() } }, orderBy: { occurredAt: 'asc' } }),
    prisma.medicine.findMany({ where: { parentId, active: true, pillsLeft: { not: null } }, include: { routines: true } }),
    prisma.appointment.findMany({ where: { parentId, status: 'UPCOMING', at: { gte: now.startOf('day').toJSDate(), lte: now.plus({ days: 14 }).toJSDate() } }, orderBy: { at: 'asc' } }),
    prisma.specialDay.findMany({ where: { parentId } }),
    prisma.parentVoiceNote.count({ where: { parentId, listenedAt: null } }),
    prisma.voiceWaiting.findFirst({ where: { parentId, status: 'waiting' }, orderBy: { createdAt: 'asc' } }),
    // What they asked for is shown above these, with its own buttons (web: WhatToDo).
    prisma.need.findMany({ where: { parentId, status: 'open' }, select: { kind: true, medicineId: true } }),
  ]);
  const nextVisit = appointments[0];
  const visitWhen = nextVisit ? day(nextVisit.at).toFormat('cccc') : '';

  // 1. She said she isn't feeling good.
  const lows = events.filter((e) => e.type === 'WELLBEING' && e.valueText === 'low');
  const lowToday = lows.some((e) => day(e.occurredAt).hasSame(now, 'day'));
  if (lowToday || lows.length >= 2) {
    add(10, {
      id: `feel-low:${now.toISODate()}`, icon: 'phone', tone: 'needs',
      title: `Call ${name}${lowToday ? ' today' : ''}`,
      why: lowToday ? `${name} said they’re not feeling good today.` : `${name} said “not good” on ${lows.map((e) => short(e.occurredAt)).join(' and ')}.`,
      action: { kind: 'call', label: `Call ${name}` },
    });
  }

  // 2. Something about her body keeps coming up.
  const symptoms = new Map<string, Set<string>>();
  for (const e of events.filter((x) => x.type === 'SYMPTOM' && x.valueText)) {
    const set = symptoms.get(e.valueText!) ?? new Set<string>();
    set.add(day(e.occurredAt).toISODate()!);
    symptoms.set(e.valueText!, set);
  }
  for (const [what, days] of symptoms) {
    if (days.size < 2) continue;
    const when = [...days].sort().map(short).join(', ');
    if (nextVisit) {
      add(20, {
        id: `symptom-visit:${what}:${nextVisit.id}`, icon: 'report', tone: 'care',
        title: `Tell the doctor about ${what} on ${visitWhen}`,
        why: `${name} mentioned it on ${when}. It’s in the doctor visit report.`,
        action: { kind: 'open', label: 'Open the report', to: 'doctor-report' },
      });
    } else {
      add(25, {
        id: `symptom:${what}:${now.toISODate()}`, icon: 'phone', tone: 'care',
        title: `Ask ${name} about the ${what}`,
        why: `Mentioned on ${when}. If it keeps coming up, a doctor’s visit can be added in Care.`,
        action: { kind: 'call', label: `Call ${name}` },
      });
    }
  }

  // 3. Tablets running out.
  for (const m of medicines) {
    const left = daysLeft(m, m.routines);
    if (left == null || left > m.refillAlertDays || needs.some((n) => n.medicineId === m.id)) continue;
    add(left <= 2 ? 15 : 30, {
      id: `refill:${m.id}:${m.pillsLeft}`, icon: 'pill', tone: left <= 2 ? 'needs' : 'care',
      title: left === 0 ? `${m.name} has run out` : `Order more ${m.name}`,
      why: left === 0 ? 'No tablets left by our count.' : `About ${plural(left, 'day')} of tablets left. Mark it refilled once it arrives.`,
      action: { kind: 'open', label: 'Medicines', to: 'care' },
    });
  }

  // 4. A reminder she rarely answers at this time: suggest moving it, not pushing harder.
  const byRoutine = new Map<string, typeof occs>();
  for (const o of occs) byRoutine.set(o.routineId, [...(byRoutine.get(o.routineId) ?? []), o]);
  for (const [, list] of byRoutine) {
    const r = list[0]!.routine;
    if (!r.active) continue;
    const silent = list.filter((o) => o.status === 'NO_RESPONSE');
    const notYet = list.filter((o) => o.status === 'NOT_DONE');
    if (silent.length >= 3 && silent.length >= list.length / 2) {
      add(40, {
        id: `move:${r.id}:${now.weekNumber}`, icon: 'clock', tone: 'care',
        title: `Try a different time for ${r.name}`,
        why: `No reply on ${silent.map((o) => short(o.localDate)).join(', ')} at ${DateTime.fromFormat(r.timeOfDay, 'HH:mm').toFormat('h:mm a')}. It may be a busy time for ${name}.`,
        action: { kind: 'open', label: 'Change time', to: 'reminders' },
      });
    } else if (r.type === 'MEDICINE' && notYet.length >= 2) {
      add(35, {
        id: `notyet:${r.id}:${now.weekNumber}`, icon: r.voiceClipId ? 'phone' : 'mic', tone: 'care',
        title: r.voiceClipId ? `Talk to ${name} about ${r.name}` : `Add your voice to ${r.name}`,
        why: `${name} said “not yet” ${plural(notYet.length, 'time')} this week.${r.voiceClipId ? '' : ' A reminder in your own voice is harder to put off.'}`,
        action: r.voiceClipId ? { kind: 'call', label: `Call ${name}` } : { kind: 'open', label: 'Record', to: 'reminders' },
      });
    }
  }

  // 5. A reading she hasn't sent in a while.
  for (const r of parent.routines.filter((x) => x.type === 'BP' || x.type === 'SUGAR')) {
    const last = await prisma.healthEvent.findFirst({ where: { parentId, type: r.type }, orderBy: { occurredAt: 'desc' } });
    const gap = expectedGapDays(r) + 2;
    const since = last ? Math.floor(now.startOf('day').diff(day(last.occurredAt).startOf('day'), 'days').days) : null;
    if (since == null ? now.diff(day(r.createdAt), 'days').days < gap : since < gap) continue;
    add(45, {
      id: `stale:${r.id}:${now.toISODate()}`, icon: r.type === 'BP' ? 'heart' : 'drop', tone: 'care',
      title: `Ask for a ${r.type === 'BP' ? 'BP' : 'sugar'} reading`,
      why: since == null ? 'None sent yet.' : `The last one was ${plural(since, 'day')} ago.`,
      action: { kind: 'remind', label: 'Remind now', routineId: r.id },
    });
  }

  // 6. A doctor's visit soon.
  if (nextVisit && day(nextVisit.at).diff(now.startOf('day'), 'days').days <= 3 && !out.some((s) => s.id.startsWith('symptom-visit'))) {
    add(50, {
      id: `visit:${nextVisit.id}`, icon: 'report', tone: 'care',
      title: `Take the report to ${nextVisit.title} on ${visitWhen}`,
      why: 'One page with her medicines, readings and what she said. Print it or send it.',
      action: { kind: 'open', label: 'Open the report', to: 'doctor-report' },
    });
  }

  // 7. Her voice, waiting to be heard.
  if (unheard) {
    add(55, {
      id: `voice:${unheard}:${now.toISODate()}`, icon: 'mic', tone: 'nice',
      title: `Listen to ${name}’s voice note${unheard === 1 ? '' : 's'}`,
      why: `${plural(unheard, 'new voice note')} on this page. You can answer in your own voice.`,
      action: { kind: 'open', label: 'Listen', to: '#voices' },
    });
  }

  // 7b. Your voice, still waiting: WhatsApp holds it until they tap ▶ or write, and they haven't yet.
  if (waitingVoice && now.diff(day(waitingVoice.createdAt), 'hours').hours >= 12) {
    add(38, {
      id: `voice-waiting:${waitingVoice.id}`, icon: 'phone', tone: 'care',
      title: `${name} hasn’t heard your voice note yet`,
      why: `It’s waiting since ${day(waitingVoice.createdAt).toFormat('ccc h:mm a')} for ${name} to open WhatsApp and tap ▶. A call works too.`,
      action: { kind: 'call', label: `Call ${name}` },
    });
  }

  // 8. A birthday or anniversary coming up.
  for (let d = 0; d <= 7; d++) {
    const date = now.plus({ days: d });
    for (const sd of specialDays.filter((x) => occursOn(x, date))) {
      add(d <= 1 ? 22 : 60, {
        id: `special:${sd.id}:${date.year}`, icon: 'gift', tone: 'nice',
        title: d === 0 ? `It’s ${sd.label} today` : d === 1 ? `${sd.label} is tomorrow` : `${sd.label} in ${d} days`,
        why: sd.wish ? `Your wish goes at 8 AM. A call will make the day.` : 'Write a wish and it goes to them at 8 AM, signed by you.',
        action: sd.wish || d === 0 ? { kind: 'call', label: `Call ${name}` } : { kind: 'open', label: 'Add a wish', to: 'care' },
      });
    }
  }

  // 9. Water below the goal the family set (a fact against their own goal, not a judgement).
  const water = parent.routines.find((r) => r.type === 'WATER');
  if (water?.target) {
    const byDay = new Map<string, number>();
    for (const e of events.filter((x) => x.type === 'WATER')) {
      const k = day(e.occurredAt).toISODate()!;
      byDay.set(k, Math.max(byDay.get(k) ?? 0, e.valueNum ?? 0));
    }
    const vals = [...byDay.values()];
    const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    const hasMidday = parent.routines.filter((r) => r.type === 'WATER').length > 1;
    if (avg != null && vals.length >= 3 && avg < water.target - 1 && !hasMidday) {
      add(65, {
        id: `water:${now.weekNumber}`, icon: 'glass', tone: 'care',
        title: 'Add a midday water reminder',
        why: `About ${Math.round(avg * 10) / 10} glasses a day against your goal of ${water.target}. One more nudge at 1 PM can help.`,
        action: { kind: 'add', label: 'Add 1 PM reminder', type: 'WATER', time: '13:00' },
      });
    }
  }

  // 10. Quiet for a while.
  const silentDays = parent.lastInboundAt ? Math.floor(now.diff(day(parent.lastInboundAt), 'days').days) : null;
  if (silentDays != null && silentDays >= 2) {
    add(12, {
      id: `silent:${now.toISODate()}`, icon: 'phone', tone: 'needs',
      title: `${name} hasn’t written for ${plural(silentDays, 'day')}`,
      why: 'A call is the quickest way to know all is well.',
      action: { kind: 'call', label: `Call ${name}` },
    });
  }

  // One call suggestion is enough, and none when they've asked for a call themselves.
  const sorted = out.sort((a, b) => a.rank - b.rank);
  const seenCall = new Set<string>(needs.some((n) => ['HELP', 'CALL', 'MISSING', 'VISIT'].includes(n.kind)) ? ['call'] : []);
  const unique = sorted.filter((s) => {
    if (s.action.kind !== 'call' || s.tone === 'nice') return true;
    if (seenCall.has('call')) return false;
    seenCall.add('call');
    return true;
  });
  return unique.slice(0, MAX).map(({ rank: _r, ...s }) => s);
}
