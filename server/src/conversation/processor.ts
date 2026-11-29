import type { EventSource, EventType, ParentProfile, Prisma, Routine, RoutineOccurrence, RoutineType } from '@prisma/client';
import { toPlayback } from '../lib/audio.js';
import { whatsapp } from '../whatsapp/index.js';
import { prisma } from '../lib/db.js';
import { enqueueOutbound } from '../lib/queues.js';
import type { Button, SessionMessage } from '../whatsapp/types.js';
import type { OutboundJob } from '../whatsapp/outbound.js';
import { DateTime } from 'luxon';
import { notifyChild } from '../care/notify.js';
import { redFlags } from '../care/redflags.js';
import { canonicalSymptom, isGenericSymptom } from './symptoms.js';
import { careTeam, teamNames } from '../lib/access.js';
import { payload, strings } from './copy.js';
import type { Finding } from './findings.js';
import { llmEnabled, understandWithLlm } from './llm.js';
import { consentAnswer, isEmergencyRequest, isStopRequest, parseWithRules } from './rules.js';

type Pending = RoutineOccurrence & { routine: Routine };
type Tx = Prisma.TransactionClient;

/**
 * Handle one inbound parent message: work out what it refers to, store the facts, reply.
 * Understanding happens first (rules, then the model if needed); all writes then run in one transaction.
 */
export async function processInbound(messageId: string) {
  const msg = await prisma.message.findUnique({ where: { id: messageId }, include: { parent: { include: { user: true } } } });
  if (!msg?.parent || msg.direction !== 'IN' || msg.handledBy) return; // unknown sender, or already handled on a retry
  const parent = msg.parent;
  const t = strings(parent.language);
  // Who the parent is told will see their replies: "Priya" or "Priya aur Rahul".
  const childName = teamNames(await careTeam(parent.id), { HINGLISH: 'aur', HINDI: 'और', ENGLISH: 'and' }[parent.language]);
  const outbox: OutboundJob[] = [];
  const reply = (session: SessionMessage) => outbox.push({ parentId: parent.id, toPhone: parent.phone, session });

  const markHandled = (tx: Tx, handledBy: string) => tx.message.update({ where: { id: msg.id }, data: { handledBy } });

  // 1. Emergency: explicit button or a message that is only "HELP". Works even before consent.
  if (msg.payload === payload.emergency || isEmergencyRequest(msg.body)) {
    const alert = await prisma.$transaction(async (tx) => {
      const a = await tx.alert.create({ data: { parentId: parent.id, kind: 'EMERGENCY', messageId: msg.id } });
      await markHandled(tx, 'RULES');
      return a;
    });
    await notifyChild({
      parentId: parent.id,
      kind: 'HELP',
      title: `🚨 ${parent.name} sent HELP`,
      body: `Please call them now: +${parent.phone}`,
      dedupeKey: `help:${alert.id}`,
    });
    reply({ text: t.emergency(childName, parent.emergencyNumber) });
    return flush(outbox);
  }

  // 2. Consent: nothing else happens until the parent has said yes.
  const consentTap = msg.payload?.startsWith('consent:') ? (msg.payload.slice(8) as 'yes' | 'no') : null;
  if (parent.consentStatus !== 'GRANTED' || consentTap) {
    const answer = consentTap ?? consentAnswer(msg.body);
    await prisma.$transaction(async (tx) => {
      if (answer === 'yes') await tx.parentProfile.update({ where: { id: parent.id }, data: { consentStatus: 'GRANTED', consentAt: new Date() } });
      if (answer === 'no' && parent.consentStatus !== 'GRANTED') await tx.parentProfile.update({ where: { id: parent.id }, data: { consentStatus: 'DECLINED' } });
      await markHandled(tx, consentTap ? 'BUTTON' : 'RULES');
    });
    if (answer === 'yes' && parent.consentStatus !== 'GRANTED') reply({ text: t.welcome(childName) });
    else if (answer === 'no' && parent.consentStatus !== 'GRANTED') reply({ text: t.declined });
    else if (parent.consentStatus === 'PENDING') reply({ text: t.askConsentAgain });
    return flush(outbox);
  }

  if (isStopRequest(msg.body)) {
    await prisma.$transaction(async (tx) => {
      await tx.parentProfile.update({ where: { id: parent.id }, data: { consentStatus: 'REVOKED' } });
      await tx.routineOccurrence.updateMany({ where: { parentId: parent.id, status: { in: ['SCHEDULED', 'SENT'] } }, data: { status: 'NO_RESPONSE' } });
      await markHandled(tx, 'RULES');
    });
    reply({ text: t.stopped });
    return flush(outbox);
  }

  if (msg.kind === 'voice') return handleVoiceNote(msg.id, msg.mediaId, parent, childName, t, reply).then(() => flush(outbox));

  // A one-tap answer to the child's check-in: record how they feel and tell the family.
  const ci = msg.payload?.match(/^ci:([^:]+):(good|okay|low)$/);
  if (ci) {
    const level = ci[2] as 'good' | 'okay' | 'low';
    const checkIn = await prisma.checkIn.findFirst({ where: { id: ci[1], parentId: parent.id }, include: { from: true } });
    await prisma.$transaction(async (tx) => {
      if (checkIn && !checkIn.answeredAt) await tx.checkIn.update({ where: { id: checkIn.id }, data: { answer: level, answeredAt: msg.createdAt } });
      await tx.healthEvent.create({ data: { parentId: parent.id, type: 'WELLBEING', valueText: level, occurredAt: msg.createdAt, source: 'BUTTON', messageId: msg.id } });
      await markHandled(tx, 'BUTTON');
    });
    if (checkIn) {
      const word = { good: 'good', okay: 'okay', low: 'not so good' }[level];
      await notifyChild({
        parentId: parent.id,
        kind: 'CHECKIN',
        title: `${parent.name} replied to ${checkIn.from.name}: feeling ${word}`,
        body: `To “${checkIn.text}”.${level === 'low' ? ' A call might help.' : ''}`,
        dedupeKey: `checkin:${checkIn.id}`,
      });
    }
    reply({ text: level === 'good' ? t.ackFeelGood : t.ackCheckIn(checkIn?.from.name ?? childName) });
    return flush(outbox);
  }

  // 3. Understand. Buttons are unambiguous; text goes rules-first, model only when rules aren't sure.
  // Open questions: unanswered reminders, plus "not yet" answers we've since followed up on.
  const pending: Pending[] = await prisma.routineOccurrence.findMany({
    where: { parentId: parent.id, OR: [{ status: 'SENT' }, { status: 'NOT_DONE', followUpAt: { not: null } }] },
    include: { routine: true },
    orderBy: { scheduledFor: 'desc' },
  });

  let findings: Finding[];
  let source: EventSource;
  let modelRan = false;
  let buttonTarget: Pending | undefined;

  const tap = msg.payload?.match(/^(occ|wb):([^:]+):(\w+)$/);
  if (tap) {
    const occ = await prisma.routineOccurrence.findFirst({ where: { id: tap[2], parentId: parent.id }, include: { routine: true } });
    if (!occ) return prisma.message.update({ where: { id: msg.id }, data: { handledBy: 'NONE' } });
    buttonTarget = occ;
    findings = tap[1] === 'wb'
      ? [{ kind: 'wellbeing', level: tap[3] as 'good' | 'okay' | 'low' }]
      : [{ kind: 'confirm', done: tap[3] === 'done', routine: occ.routine.type }];
    source = 'BUTTON';
  } else {
    const rules = parseWithRules(msg.body, pending.map((p) => p.routine.type));
    findings = rules.findings;
    source = 'RULES';
    if (!rules.confident && llmEnabled()) {
      const llm = await understandWithLlm(msg.body, pending.map((p) => ({ type: p.routine.type, name: p.routine.name })));
      if (llm) {
        modelRan = true;
        // A model that sees nothing doesn't overrule rules that saw something.
        if (llm.length || !rules.findings.length) {
          findings = llm;
          source = 'LLM';
        }
      }
    }
  }

  // One name per symptom; if the model only said "pain" but rules saw "knee pain", keep the specific one.
  const ruleSymptoms = tap ? [] : parseWithRules(msg.body).findings.filter((f) => f.kind === 'symptom').map((f) => (f as { name: string }).name);
  findings = findings.map((f) => {
    if (f.kind !== 'symptom') return f;
    const name = canonicalSymptom(f.name);
    return { ...f, name: isGenericSymptom(name) && ruleSymptoms.length && !isGenericSymptom(ruleSymptoms[0]) ? ruleSymptoms[0] : name };
  });

  // 4. Store and decide the reply.
  const result = await prisma.$transaction(async (tx) => {
    const r = await applyFindings(tx, {
      parentId: parent.id,
      childName,
      t,
      messageId: msg.id,
      at: msg.createdAt,
      source,
      pending: buttonTarget ? [buttonTarget] : pending,
      findings,
    });
    await markHandled(tx, findings.length ? source : 'NONE');
    return r;
  });

  const clock = (d: Date) => DateTime.fromJSDate(d).setZone(parent.timezone).toFormat('h:mm a');

  // Anything they say about how they feel physically reaches the child promptly, in their own
  // words. Serious signs (fixed word list, no AI) always go to WhatsApp and remind the parent
  // that HELP and the emergency number are there. Nothing here diagnoses or declares an emergency.
  const symptoms = findings.filter((f): f is Extract<Finding, { kind: 'symptom' }> => f.kind === 'symptom').map((f) => f.name);
  const flags = [...new Set([...redFlags(msg.body), ...symptoms.flatMap(redFlags)])];
  const today = DateTime.fromJSDate(msg.createdAt).setZone(parent.timezone).toISODate();
  const quote = `“${msg.body.length > 160 ? `${msg.body.slice(0, 157)}…` : msg.body}”`;
  if (flags.length) {
    await notifyChild({
      parentId: parent.id,
      kind: 'SYMPTOM',
      urgent: true,
      title: `${parent.name} mentioned ${flags.join(' and ')}`,
      body: `At ${clock(msg.createdAt)}: ${quote} Please call them.`,
      dedupeKey: `redflag:${msg.id}`,
    });
  } else {
    for (const name of new Set(symptoms)) {
      await notifyChild({
        parentId: parent.id,
        kind: 'SYMPTOM',
        title: `${parent.name} mentioned ${name}`,
        body: `At ${clock(msg.createdAt)}: ${quote}`,
        dedupeKey: `symptom:${parent.id}:${name}:${today}`,
      });
    }
  }

  // The child was told this wasn't done: let them know it's sorted.
  for (const occ of result.resolved) {
    await notifyChild({
      parentId: parent.id,
      kind: 'RESOLVED',
      title: `Update: ${parent.name} ${occ.routine.type === 'MEDICINE' || occ.routine.type === 'WALK' ? 'confirmed' : 'sent'} ${occ.routine.name}`,
      body: `At ${clock(msg.createdAt)}.`,
      dedupeKey: `resolved:${occ.id}`,
      routineId: occ.routineId,
      occurrenceId: occ.id,
    });
  }

  // A serious mention gets one clear reply instead of the usual "noted" for symptoms.
  const acks = flags.length ? result.acks.filter((a) => !a.startsWith(t.symptomAck(''))) : result.acks;
  const safety = flags.length ? [t.redFlag(childName, parent.emergencyNumber)] : [];
  if (result.clarify) reply({ text: [...acks, ...safety, t.clarify].join(' '), buttons: result.clarify });
  else if (acks.length || safety.length) reply({ text: [...new Set(acks), ...safety].join(' ') });
  else reply({ text: modelRan ? '❤️' : t.notUnderstood });
  return flush(outbox);
}

/**
 * The parent spoke instead of typing. Nothing transcribes it (v1 has no AI): the family hears it
 * as it is. The parent is told it reached them and, if a reminder is open, gets the usual
 * one-tap answer so the day still adds up.
 */
async function handleVoiceNote(
  messageId: string,
  mediaId: string | null,
  parent: ParentProfile,
  childName: string,
  t: ReturnType<typeof strings>,
  reply: (s: SessionMessage) => void,
) {
  if (!mediaId) return prisma.message.update({ where: { id: messageId }, data: { handledBy: 'NONE' } });
  // Throws on a network error so the queue retries; WhatsApp keeps media for 30 days.
  const raw = await whatsapp.downloadMedia(mediaId);
  const audio = await toPlayback(raw.data).catch((err) => {
    console.error('[voice] conversion failed, keeping the original:', (err as Error).message);
    return { data: raw.data, mime: raw.mime.split(';')[0]!, seconds: 0 };
  });
  const open = await prisma.routineOccurrence.findFirst({
    where: { parentId: parent.id, status: 'SENT' },
    include: { routine: true },
    orderBy: { scheduledFor: 'desc' },
  });
  const note = await prisma.$transaction(async (tx) => {
    const n = await tx.parentVoiceNote.create({
      data: { parentId: parent.id, messageId, mime: audio.mime, data: new Uint8Array(audio.data), seconds: audio.seconds, occurrenceId: open?.id },
    });
    await tx.message.update({ where: { id: messageId }, data: { handledBy: 'VOICE' } });
    return n;
  });

  const at = DateTime.fromJSDate(note.createdAt).setZone(parent.timezone).toFormat('h:mm a');
  const len = audio.seconds ? ` (${audio.seconds < 60 ? `${audio.seconds}s` : `${Math.floor(audio.seconds / 60)}:${String(audio.seconds % 60).padStart(2, '0')}`})` : '';
  await notifyChild({
    parentId: parent.id,
    kind: 'VOICE',
    title: `🎤 ${parent.name} sent you a voice note`,
    body: `At ${at}${len}${open ? `, after the ${open.routine.name} reminder` : ''}. Listen on Today.`,
    dedupeKey: `voice:${note.id}`,
  });

  // Only yes/no reminders get buttons; readings still need the number typed.
  const ask = open && (open.routine.type === 'MEDICINE' || open.routine.type === 'WALK');
  if (ask) {
    reply({
      text: `${t.voiceReceived(childName)} ${t.voiceAsk(open.routine.name)}`,
      buttons: [
        { id: payload.occurrence(open.id, 'done'), title: open.routine.type === 'WALK' ? t.btnWalked : t.btnTook },
        { id: payload.occurrence(open.id, 'not_done'), title: t.btnNotYet },
      ],
    });
  } else reply({ text: t.voiceReceived(childName) });
}

async function flush(outbox: OutboundJob[]) {
  for (const job of outbox) await enqueueOutbound(job);
}

interface ApplyContext {
  parentId: string;
  childName: string;
  t: ReturnType<typeof strings>;
  messageId: string;
  at: Date;
  source: EventSource;
  pending: Pending[];
  findings: Finding[];
}

async function applyFindings(tx: Tx, ctx: ApplyContext): Promise<{ acks: string[]; clarify?: Button[]; resolved: Pending[] }> {
  const acks: string[] = [];
  const resolved: Pending[] = [];
  const used = new Set<string>();
  let clarify: Button[] | undefined;

  const unused = () => ctx.pending.filter((p) => !used.has(p.id));
  const resolve = async (type: RoutineType, done: boolean, note?: string) => {
    let occ: Pending | null | undefined = unused().find((p) => p.routine.type === type);
    // A reading sent before its reminder answers today's question, so don't ask later.
    // Water is a running total and keeps its evening check.
    if (!occ && done && (type === 'BP' || type === 'SUGAR' || type === 'WELLBEING')) {
      occ = await tx.routineOccurrence.findFirst({
        where: { parentId: ctx.parentId, status: 'SCHEDULED', routine: { type } },
        include: { routine: true },
      });
    }
    if (!occ) return undefined;
    used.add(occ.id);
    await tx.routineOccurrence.update({
      where: { id: occ.id },
      data: { status: done ? 'DONE' : 'NOT_DONE', respondedAt: ctx.at, note: note ?? null },
    });
    if (done && occ.childAlertedAt) resolved.push(occ);
    // A confirmed dose uses up tablets from the stock, if the family is tracking it.
    if (done && occ.status !== 'DONE' && occ.routine.medicineId) {
      const med = await tx.medicine.findUnique({ where: { id: occ.routine.medicineId } });
      if (med?.pillsLeft != null) {
        await tx.medicine.update({ where: { id: med.id }, data: { pillsLeft: Math.max(0, med.pillsLeft - med.pillsPerDose) } });
      }
    }
    return occ;
  };
  const event = (type: EventType, data: Partial<Prisma.HealthEventUncheckedCreateInput>, occurrenceId?: string) =>
    tx.healthEvent.create({
      data: { parentId: ctx.parentId, type, occurredAt: ctx.at, source: ctx.source, messageId: ctx.messageId, occurrenceId, ...data },
    });

  for (const f of ctx.findings) {
    switch (f.kind) {
      case 'bp': {
        const occ = await resolve('BP', true);
        await event('BP', { valueNum: f.systolic, valueNum2: f.diastolic, unit: 'mmHg' }, occ?.id);
        acks.push(ctx.t.ackBp(f.systolic, f.diastolic));
        break;
      }
      case 'sugar': {
        const occ = await resolve('SUGAR', true);
        await event('SUGAR', { valueNum: f.value, unit: 'mg/dL', context: f.context }, occ?.id);
        acks.push(ctx.t.ackSugar(f.value));
        break;
      }
      case 'water': {
        const occ = await resolve('WATER', true);
        await event('WATER', { valueNum: f.glasses, unit: 'glasses' }, occ?.id);
        const target = occ?.routine.target;
        acks.push(target && f.glasses >= target ? ctx.t.ackWaterGoal(f.glasses) : ctx.t.ackWater(f.glasses));
        break;
      }
      case 'weight':
        await event('WEIGHT', { valueNum: f.kg, unit: 'kg' });
        acks.push(ctx.t.ackWeight(f.kg));
        break;
      case 'wellbeing': {
        const occ = await resolve('WELLBEING', true);
        await event('WELLBEING', { valueText: f.level }, occ?.id);
        acks.push(f.level === 'good' ? ctx.t.ackFeelGood : ctx.t.ackFeelOther(ctx.childName));
        break;
      }
      case 'symptom':
        await event('SYMPTOM', { valueText: f.name, context: f.since });
        acks.push(ctx.t.symptomAck(ctx.childName));
        break;
      case 'confirm': {
        const candidates = unused().filter((p) => !f.routine || p.routine.type === f.routine);
        if (candidates.length > 1 && !f.routine) {
          // Several questions are open and the reply doesn't say which: ask, don't guess.
          clarify = candidates.slice(0, 3).map((p) => ({
            id: payload.occurrence(p.id, f.done ? 'done' : 'not_done'),
            title: p.routine.name.slice(0, 20),
          }));
          break;
        }
        const type = f.routine ?? candidates[0]?.routine.type;
        const occ = type ? await resolve(type, f.done, f.note) : undefined;
        if (type === 'MEDICINE' || type === 'WALK') {
          await event(type, { valueText: f.done ? 'done' : 'not done', context: f.note }, occ?.id);
        }
        if (type && f.done && occ) {
          const days = await streak(tx, occ.routineId);
          acks.push(days >= STREAK_FROM ? ctx.t.ackStreak(days, ctx.childName) : ctx.t.ackDone);
        } else if (type) acks.push(f.done ? ctx.t.ackDone : ctx.t.ackNotYet);
        else acks.push(ctx.t.noted);
        break;
      }
    }
  }
  return { acks, clarify, resolved };
}

/** Celebrate from this many days running; fewer is just "Shabash". */
export const STREAK_FROM = 3;

/** How many of this reminder's most recent days were all answered "done", counting today. Skipped days don't exist, so weekly checks count in weeks. */
export async function streak(tx: Pick<Prisma.TransactionClient, 'routineOccurrence'>, routineId: string): Promise<number> {
  const recent = await tx.routineOccurrence.findMany({ where: { routineId }, orderBy: { localDate: 'desc' }, take: 60, select: { status: true } });
  let n = 0;
  for (const o of recent) {
    if (o.status !== 'DONE') break;
    n++;
  }
  return n;
}
