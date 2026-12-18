import type { EventSource, EventType, Medicine, Need, ParentProfile, Prisma, Routine, RoutineOccurrence, RoutineType } from '@prisma/client';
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
import { payload, strings, todayList } from './copy.js';
import { isAsk } from './asks.js';
import type { Finding } from './findings.js';
import { isDueOn } from '../routines/schedule.js';
import { llmEnabled, understandWithLlm } from './llm.js';
import { consentAnswer, isEmergencyRequest, isListenRequest, isStopRequest, parseWithRules } from './rules.js';
import { expireWaiting, hasWaitingVoice } from '../whatsapp/voice.js';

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

  // `understood`: what the assistant took from the message and did, shown to the family under it.
  const markHandled = (tx: Tx, handledBy: string, understood?: string[]) =>
    tx.message.update({ where: { id: msg.id }, data: { handledBy, ...(understood?.length && { understood }) } });

  // 1. Emergency: explicit button or a message that is only "HELP". Works even before consent.
  if (msg.payload === payload.emergency || isEmergencyRequest(msg.body)) {
    const alert = await prisma.$transaction(async (tx) => {
      const a = await tx.alert.create({ data: { parentId: parent.id, kind: 'EMERGENCY', messageId: msg.id } });
      await markHandled(tx, 'RULES', ['HELP: everyone was told right away']);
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
      await markHandled(tx, consentTap ? 'BUTTON' : 'RULES', answer === 'yes' ? ['Said yes to reminders'] : answer === 'no' ? ['Said no to reminders'] : undefined);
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
      await markHandled(tx, 'RULES', ['Stopped the reminders']);
    });
    await expireWaiting({ parentId: parent.id });
    reply({ text: t.stopped });
    return flush(outbox);
  }

  // From here on the parent has written, so WhatsApp's window is open: any voice from the child
  // that was waiting goes right after our reply (see whatsapp/voice.ts).
  const waiting = await hasWaitingVoice(parent.id);

  // "▶️ Suniye": play the child's voice that was waiting. Typing "suno" counts too, if something waits.
  if (msg.payload === payload.listen || (waiting && isListenRequest(msg.body))) {
    await prisma.message.update({ where: { id: msg.id }, data: { handledBy: msg.payload ? 'BUTTON' : 'RULES', understood: ['Asked to hear your voice note'] } });
    if (!waiting) reply({ text: t.voiceAbove });
    return flush(outbox, waiting ? { parent, mode: 'asked' } : undefined);
  }

  const thenVoice = waiting ? { parent, mode: 'reply' as const } : undefined;

  if (msg.kind === 'voice') return handleVoiceNote(msg.id, msg.mediaId, parent, childName, t, reply).then(() => flush(outbox, thenVoice));

  // A one-tap answer to the child's check-in: record how they feel and tell the family.
  const ci = msg.payload?.match(/^ci:([^:]+):(good|okay|low)$/);
  if (ci) {
    const level = ci[2] as 'good' | 'okay' | 'low';
    const checkIn = await prisma.checkIn.findFirst({ where: { id: ci[1], parentId: parent.id }, include: { from: true } });
    await prisma.$transaction(async (tx) => {
      if (checkIn && !checkIn.answeredAt) await tx.checkIn.update({ where: { id: checkIn.id }, data: { answer: level, answeredAt: msg.createdAt } });
      await tx.healthEvent.create({ data: { parentId: parent.id, type: 'WELLBEING', valueText: level, occurredAt: msg.createdAt, source: 'BUTTON', messageId: msg.id } });
      await markHandled(tx, 'BUTTON', [`Feeling ${{ good: 'good', okay: 'okay', low: 'not so good' }[level]}: answered your check-in`]);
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
    return flush(outbox, thenVoice);
  }

  // 3. Understand. Buttons are unambiguous; text goes rules-first, model only when rules aren't sure.
  // Open questions: unanswered reminders, plus today's "not yet" answers we've since followed up on
  // (an old day's "not yet" stays as it was said; a "haan" today is never counted against it).
  const now = DateTime.fromJSDate(msg.createdAt).setZone(parent.timezone);
  const pending: Pending[] = await prisma.routineOccurrence.findMany({
    where: { parentId: parent.id, OR: [{ status: 'SENT' }, { status: 'NOT_DONE', followUpAt: { not: null }, localDate: now.toISODate()! }] },
    include: { routine: true },
    orderBy: { scheduledFor: 'desc' },
  });
  const medicines = await prisma.medicine.findMany({ where: { parentId: parent.id, active: true }, include: { routines: { select: { name: true } } } });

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
    const rules = parseWithRules(msg.body, pending.map((p) => p.routine.type), {
      medicines: medicines.map((m) => ({ id: m.id, name: m.name, aliases: m.routines.map((r) => r.name) })),
      now,
    });
    findings = rules.findings;
    source = 'RULES';
    // Asks ("dawa khatam", "call karna") are fixed phrases the family can rely on, so a message
    // with one is never handed to the model.
    if (!rules.confident && llmEnabled() && !rules.findings.some(isAsk)) {
      const llm = await understandWithLlm(msg.body, pending.map((p) => ({ type: p.routine.type, name: p.routine.name })));
      if (llm) {
        modelRan = true;
        // A model that sees nothing doesn't overrule rules that saw something.
        if (llm.length || !rules.findings.length) {
          findings = [...llm, ...rules.findings.filter(isAsk)];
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

  // Anything they say about how they feel physically reaches the child promptly, in their own
  // words. Serious signs (fixed word list, no AI) always go to WhatsApp and remind the parent
  // that HELP and the emergency number are there. Nothing here diagnoses or declares an emergency.
  const symptoms = findings.filter((f): f is Extract<Finding, { kind: 'symptom' }> => f.kind === 'symptom').map((f) => f.name);
  const flags = tap ? [] : [...new Set([...redFlags(msg.body), ...symptoms.flatMap(redFlags)])];

  // 4. Store, do what was asked, and decide the reply.
  const result = await prisma.$transaction(async (tx) => {
    const r = await applyFindings(tx, {
      parent,
      childName,
      t,
      messageId: msg.id,
      quote: msg.body,
      at: msg.createdAt,
      now,
      source,
      pending: buttonTarget ? [buttonTarget] : pending,
      findings,
      medicines,
    });
    const passOn = !flags.length && !r.acks.length && !r.answers.length && !r.greeting && !r.clarify;
    const did = [...(flags.length ? [`Told you right away: ${flags.join(', ')}`] : []), ...r.did, ...(passOn ? ['Passed to you'] : [])];
    // A greeting on its own still gets a line, so the family sees it was answered.
    if (!did.length && r.greetingType && r.greetingType !== 'blessing') did.push(GREETED[r.greetingType]);
    await markHandled(tx, findings.length ? source : 'NONE', did);
    return { ...r, passOn };
  });

  const clock = (d: Date) => DateTime.fromJSDate(d).setZone(parent.timezone).toFormat('h:mm a');
  const today = now.toISODate();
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

  // What they asked for, on the family's list: one notification each (and again if they ask again).
  for (const { need, repeat, help } of result.needs) {
    await notifyChild({
      parentId: parent.id,
      kind: 'NEED',
      urgent: help,
      title: repeat ? `Asked again: ${need.title}` : need.title,
      body: `At ${clock(msg.createdAt)}: ${quote}`,
      dedupeKey: `need:${need.id}:${need.mentions}`,
    });
  }
  // Nothing recognised: it's for the family anyway, so it goes to them as it is.
  if (result.passOn || result.blessing) {
    await notifyChild({
      parentId: parent.id,
      kind: 'SAID',
      title: result.blessing ? `${parent.name} sent you a blessing` : `${parent.name} wrote to you`,
      body: `At ${clock(msg.createdAt)}: ${quote}`,
      dedupeKey: result.blessing ? `blessing:${parent.id}:${today}` : `said:${parent.id}:${now.toFormat('yyyy-LL-dd-HH')}`,
    });
  }

  // A serious mention, or a plain "madad chahiye", gets one clear safety line instead of the usual acks.
  const help = result.needs.some((n) => n.help);
  const safety = flags.length || help ? [t.redFlag(childName, parent.emergencyNumber)] : [];
  const acks = [...new Set(result.acks)].filter(
    (a) => !(flags.length && a.startsWith(t.symptomAck(''))) && !(safety.length && a === t.toldFamily(childName)) && !(result.snoozed && a === t.ackNotYet),
  );
  const lead = result.greeting && result.greetingType !== 'thanks' && result.greetingType !== 'blessing' ? [result.greeting] : [];
  const tail = result.greeting && (result.greetingType === 'blessing' || (result.greetingType === 'thanks' && !acks.length && !result.answers.length)) ? [result.greeting] : [];
  const head = [...lead, ...acks, ...safety, ...tail].join(' ');
  const text = [head, ...result.answers].filter(Boolean).join('\n\n');
  if (result.clarify) reply({ text: [text, t.clarify].filter(Boolean).join(' '), buttons: result.clarify });
  else if (text) reply({ text });
  else reply({ text: modelRan ? '❤️' : t.passedOn(childName) });
  // After a serious mention the safety reply stands alone; a waiting voice stays for the Listen tap.
  return flush(outbox, flags.length || help ? undefined : thenVoice);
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
    await tx.message.update({ where: { id: messageId }, data: { handledBy: 'VOICE', understood: ['Voice note, for you on Today'] } });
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

/**
 * Queue the replies. With `voice`, the child's waiting voices go right after the last reply, in
 * the same job, so they arrive in order.
 */
async function flush(outbox: OutboundJob[], voice?: { parent: ParentProfile; mode: 'asked' | 'reply' }) {
  if (voice) {
    const last = outbox[outbox.length - 1];
    if (last) last.deliverWaiting = voice.mode;
    else outbox.push({ parentId: voice.parent.id, toPhone: voice.parent.phone, deliverWaiting: voice.mode });
  }
  for (const job of outbox) await enqueueOutbound(job);
}

interface ApplyContext {
  parent: ParentProfile;
  childName: string;
  t: ReturnType<typeof strings>;
  messageId: string;
  /** The parent's own words, kept with anything they asked for. */
  quote: string;
  at: Date;
  /** `at` in the parent's timezone. */
  now: DateTime;
  source: EventSource;
  pending: Pending[];
  findings: Finding[];
  medicines: Medicine[];
}

interface Applied {
  acks: string[];
  /** Longer replies that go on their own lines, like today's list of medicines. */
  answers: string[];
  clarify?: Button[];
  resolved: Pending[];
  /** What was done, in the family's words, shown under the message: "BP 138/85 saved". */
  did: string[];
  needs: { need: Need; repeat: boolean; help?: boolean }[];
  greeting?: string;
  greetingType?: Extract<Finding, { kind: 'greeting' }>['type'];
  blessing?: boolean;
  snoozed?: boolean;
}

const WELL_WORD = { good: 'good', okay: 'okay', low: 'not so good' } as const;
const GREETED = { hello: 'Said hello back', morning: 'Said good morning back', night: 'Said good night back', thanks: 'Replied to the thanks' } as const;
// Greetings said back as they were said ("Radhe Radhe 🙏"); anything else gets a plain hello.
const DEVOTIONAL = new Set([
  'ram ram', 'radhe radhe', 'radhey radhey', 'jai shri krishna', 'jai shree krishna', 'jai shri ram', 'jai shree ram', 'jai siya ram',
  'sat sri akal', 'sat shri akal', 'राम राम', 'राधे राधे', 'जय श्री कृष्ण', 'जय श्री राम',
]);
const titleCase = (s: string) => s.replace(/(^|\s)([a-z])/g, (_m, sp: string, c: string) => sp + c.toUpperCase());

async function applyFindings(tx: Tx, ctx: ApplyContext): Promise<Applied> {
  const acks: string[] = [];
  const answers: string[] = [];
  const did: string[] = [];
  const resolved: Pending[] = [];
  const needs: Applied['needs'] = [];
  const used = new Set<string>();
  const name = ctx.parent.name;
  const zone = ctx.parent.timezone;
  let clarify: Button[] | undefined;
  let greeting: string | undefined;
  let greetingType: Applied['greetingType'];
  let blessing = false;
  let snoozed = false;
  let lastNotYet: Pending | undefined;

  const unused = () => ctx.pending.filter((p) => !used.has(p.id));
  const resolve = async (type: RoutineType, done: boolean, note?: string) => {
    let occ: Pending | null | undefined = unused().find((p) => p.routine.type === type);
    // A reading sent before its reminder answers today's question, so don't ask later.
    // Water is a running total and keeps its evening check.
    if (!occ && done && (type === 'BP' || type === 'SUGAR' || type === 'WELLBEING')) {
      occ = await tx.routineOccurrence.findFirst({
        where: { parentId: ctx.parent.id, status: 'SCHEDULED', routine: { type } },
        include: { routine: true },
      });
    }
    return occ ? settle(occ, done, note) : undefined;
  };
  const settle = async (occ: Pending, done: boolean, note?: string) => {
    used.add(occ.id);
    await tx.routineOccurrence.update({
      where: { id: occ.id },
      data: { status: done ? 'DONE' : 'NOT_DONE', respondedAt: ctx.at, note: note ?? null, ...(done && { snoozedUntil: null }) },
    });
    if (done && occ.childAlertedAt) resolved.push(occ);
    if (!done) lastNotYet = occ;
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
      data: { parentId: ctx.parent.id, type, occurredAt: ctx.at, source: ctx.source, messageId: ctx.messageId, occurrenceId, ...data },
    });
  const listed = async (n: NeedInput, help?: boolean) => {
    const r = await upsertNeed(tx, ctx, n);
    needs.push({ ...r, help });
    acks.push(ctx.t.toldFamily(ctx.childName));
    did.push(`${r.repeat ? 'Asked again' : 'On your list'}: ${r.need.title}`);
  };

  for (const f of ctx.findings) {
    switch (f.kind) {
      case 'bp': {
        const occ = await resolve('BP', true);
        await event('BP', { valueNum: f.systolic, valueNum2: f.diastolic, unit: 'mmHg' }, occ?.id);
        acks.push(ctx.t.ackBp(f.systolic, f.diastolic));
        did.push(`BP ${f.systolic}/${f.diastolic} saved`);
        break;
      }
      case 'sugar': {
        const occ = await resolve('SUGAR', true);
        await event('SUGAR', { valueNum: f.value, unit: 'mg/dL', context: f.context }, occ?.id);
        acks.push(ctx.t.ackSugar(f.value));
        did.push(`Sugar ${f.value}${f.context ? ` (${f.context})` : ''} saved`);
        break;
      }
      case 'water': {
        const occ = await resolve('WATER', true);
        await event('WATER', { valueNum: f.glasses, unit: 'glasses' }, occ?.id);
        const target = occ?.routine.target;
        acks.push(target && f.glasses >= target ? ctx.t.ackWaterGoal(f.glasses) : ctx.t.ackWater(f.glasses));
        did.push(`${f.glasses} glass${f.glasses === 1 ? '' : 'es'} of water saved`);
        break;
      }
      case 'weight':
        await event('WEIGHT', { valueNum: f.kg, unit: 'kg' });
        acks.push(ctx.t.ackWeight(f.kg));
        did.push(`Weight ${f.kg} kg saved`);
        break;
      case 'wellbeing': {
        const occ = await resolve('WELLBEING', true);
        await event('WELLBEING', { valueText: f.level }, occ?.id);
        acks.push(f.level === 'good' ? ctx.t.ackFeelGood : ctx.t.ackFeelOther(ctx.childName));
        did.push(`Feeling ${WELL_WORD[f.level]}`);
        break;
      }
      case 'symptom':
        await event('SYMPTOM', { valueText: f.name, context: f.since });
        acks.push(ctx.t.symptomAck(ctx.childName));
        did.push(`Noted: ${f.name}${f.since ? `, ${f.since}` : ''}`);
        break;
      case 'confirm': {
        let candidates = unused().filter((p) => !f.routine || p.routine.type === f.routine);
        // "le li" is about a medicine, when one is open.
        if (!f.routine && f.likely && candidates.some((p) => p.routine.type === f.likely)) candidates = candidates.filter((p) => p.routine.type === f.likely);
        // "Abhi nahi, 1 ghante baad yaad dilana": about the reminder that came last.
        if (!f.routine && candidates.length > 1 && ctx.findings.some((x) => x.kind === 'snooze')) {
          candidates = [candidates.reduce((a, b) => ((b.sentAt ?? b.scheduledFor) > (a.sentAt ?? a.scheduledFor) ? b : a))];
        }
        if (candidates.length > 1 && !f.routine) {
          // Several questions are open and the reply doesn't say which: ask, don't guess.
          clarify = candidates.slice(0, 3).map((p) => ({
            id: payload.occurrence(p.id, f.done ? 'done' : 'not_done'),
            title: p.routine.name.slice(0, 20),
          }));
          did.push('Asked which reminder it was about');
          break;
        }
        const chosen = candidates[0];
        const type = f.routine ?? chosen?.routine.type;
        const occ = chosen ? await settle(chosen, f.done, f.note) : type ? await resolve(type, f.done, f.note) : undefined;
        if (type === 'MEDICINE' || type === 'WALK') {
          await event(type, { valueText: f.done ? 'done' : 'not done', context: f.note }, occ?.id);
        }
        if (type && f.done && occ) {
          const days = await streak(tx, occ.routineId);
          acks.push(days >= STREAK_FROM ? ctx.t.ackStreak(days, ctx.childName) : ctx.t.ackDone);
        } else if (type) acks.push(f.done ? ctx.t.ackDone : ctx.t.ackNotYet);
        else acks.push(ctx.t.noted);
        did.push(occ ? `${occ.routine.name}: ${f.done ? 'done' : 'not yet'}${f.note ? ` (${f.note})` : ''}` : f.done ? 'Said done' : 'Said not yet');
        break;
      }

      // ── Asks: things for the family to sort, or for the assistant to handle itself ──
      case 'need': {
        const med = f.medicineId ? ctx.medicines.find((m) => m.id === f.medicineId) : undefined;
        await listed({
          kind: f.need,
          title: needTitle(f, name, med),
          item: f.need === 'MEDICINE' ? med?.name ?? null : f.item ?? null,
          medicineId: med?.id,
          label: f.label,
        });
        // They said it has run out: the family's tablet count follows their word.
        if (med && f.need === 'MEDICINE' && f.state === 'out' && f.named && med.pillsLeft) {
          await tx.medicine.update({ where: { id: med.id }, data: { pillsLeft: 0 } });
        }
        break;
      }
      case 'doctor': {
        if (f.past) {
          await listed({ kind: 'VISITED', title: f.report ? `Ask ${name} about the report` : `Ask ${name} how the doctor’s visit went` });
          break;
        }
        const day = f.date ? DateTime.fromISO(f.date, { zone }) : undefined;
        // Already noted by the family? Then just tell them so.
        const known = day && await tx.appointment.findFirst({
          where: { parentId: ctx.parent.id, status: 'UPCOMING', at: { gte: day.startOf('day').toJSDate(), lte: day.endOf('day').toJSDate() } },
          orderBy: { at: 'asc' },
        });
        if (known) {
          const when = DateTime.fromJSDate(known.at).setZone(zone);
          acks.push(ctx.t.apptKnown(ctx.t.when(when, ctx.now), known.title, known.remindParent));
          did.push(`Already noted: ${known.title}, ${when.toFormat('ccc d LLL, h:mm a')}`);
          break;
        }
        // The day they said, with the time if they said one (midnight when they didn't).
        const at = day && (f.time ? DateTime.fromISO(`${f.date}T${f.time}`, { zone }) : day.startOf('day'));
        await listed({ kind: 'DOCTOR', title: `Add ${name}’s doctor’s visit`, at: at?.toJSDate() });
        break;
      }
      case 'call':
        await listed({ kind: f.help ? 'HELP' : 'CALL', title: f.help ? `${name} asked for help` : `Call ${name} back` }, f.help);
        break;
      case 'visit':
        await listed({ kind: 'VISIT', title: `${name} asked when you’re coming` });
        break;
      case 'missing':
        await listed({ kind: 'MISSING', title: f.how === 'miss' ? `${name} is missing you` : `${name} is feeling lonely` });
        break;
      case 'snooze': {
        // The reminder they just said "not yet" to, else the latest one still open today.
        const occ = lastNotYet ?? await tx.routineOccurrence.findFirst({
          where: { parentId: ctx.parent.id, localDate: ctx.now.toISODate()!, status: { in: ['SENT', 'NOT_DONE'] } },
          include: { routine: true },
          orderBy: { scheduledFor: 'desc' },
        });
        if (!occ) {
          acks.push(ctx.t.noted);
          break;
        }
        const until = ctx.now.plus({ minutes: f.minutes });
        await tx.routineOccurrence.update({
          where: { id: occ.id },
          // Said "later": not done yet, and the usual follow-up gives way to the time they asked for.
          data: { status: 'NOT_DONE', respondedAt: ctx.at, snoozedUntil: until.toJSDate(), followUpAt: occ.followUpAt ?? ctx.at },
        });
        snoozed = true;
        acks.push(ctx.t.snoozed(ctx.t.time(until)));
        did.push(`Will ask about ${occ.routine.name} again at ${until.toFormat('h:mm a')}`);
        break;
      }
      case 'question': {
        if (f.about === 'doctor') {
          const next = await tx.appointment.findFirst({ where: { parentId: ctx.parent.id, status: 'UPCOMING', at: { gte: ctx.at } }, orderBy: { at: 'asc' } });
          const when = next && DateTime.fromJSDate(next.at).setZone(zone);
          answers.push(next && when ? ctx.t.nextAppt(ctx.t.when(when, ctx.now), next.title, next.place ? ` (${next.place})` : '') : ctx.t.noAppt);
          did.push(next && when ? `Answered: next visit is ${next.title}, ${when.toFormat('ccc d LLL, h:mm a')}` : 'Answered: no visit is noted');
          break;
        }
        const routines = await tx.routine.findMany({
          where: { parentId: ctx.parent.id, active: true, ...(f.about === 'medicine' && { type: 'MEDICINE' as const }) },
          include: { medicine: true },
          orderBy: { timeOfDay: 'asc' },
        });
        const occs = await tx.routineOccurrence.findMany({ where: { parentId: ctx.parent.id, localDate: ctx.now.toISODate()! } });
        const items = routines.filter((r) => isDueOn(r, ctx.now)).map((r) => {
          const [hour, minute] = r.timeOfDay.split(':').map(Number);
          return { routine: r, at: ctx.now.set({ hour, minute }), status: occs.find((o) => o.routineId === r.id)?.status };
        });
        answers.push(todayList(ctx.parent, f.about === 'medicine' ? 'medicine' : 'today', items));
        did.push(f.about === 'medicine' ? 'Answered: today’s medicines' : 'Answered: today’s reminders');
        break;
      }
      case 'greeting': {
        const t = ctx.t;
        greetingType = f.type;
        greeting =
          f.type === 'morning' ? t.morning(name)
          : f.type === 'night' ? t.night(name)
          : f.type === 'thanks' ? t.thanks
          : f.type === 'blessing' ? t.blessing(ctx.childName)
          : DEVOTIONAL.has(f.words) ? `${titleCase(f.words)} 🙏` : t.hello(name);
        if (f.type === 'blessing') {
          blessing = true;
          did.push('Blessing passed to you');
        }
        break;
      }
    }
  }
  return { acks, answers, clarify, resolved, did, needs, greeting, greetingType, blessing, snoozed };
}

interface NeedInput {
  kind: string;
  title: string;
  item?: string | null;
  medicineId?: string;
  label?: string;
  at?: Date;
}

// Asked again while still open: one to-do with their latest words, not two.
const SAME_DAY_KINDS = new Set(['HELP', 'CALL', 'VISIT', 'MISSING', 'VISITED']);

async function upsertNeed(tx: Tx, ctx: ApplyContext, n: NeedInput): Promise<{ need: Need; repeat: boolean }> {
  const quote = ctx.quote.length > 300 ? `${ctx.quote.slice(0, 297)}…` : ctx.quote;
  const since = DateTime.fromJSDate(ctx.at).minus({ days: SAME_DAY_KINDS.has(n.kind) ? 1 : 7 }).toJSDate();
  // Something unnamed ("ek cheez mangwa do") is never the same as another unnamed thing.
  const comparable = n.kind === 'MEDICINE' || n.kind === 'DOCTOR' || SAME_DAY_KINDS.has(n.kind) || Boolean(n.label);
  const same = comparable
    ? await tx.need.findFirst({
        where: {
          parentId: ctx.parent.id,
          kind: n.kind,
          status: 'open',
          updatedAt: { gte: since },
          ...(n.kind === 'MEDICINE' && n.medicineId && { OR: [{ medicineId: n.medicineId }, { medicineId: null }] }),
          ...((n.kind === 'BUY' || n.kind === 'FIX' || n.kind === 'BILL') && { title: n.title }),
        },
        orderBy: { updatedAt: 'desc' },
      })
    : null;
  if (same) {
    const need = await tx.need.update({
      where: { id: same.id },
      data: {
        quote,
        messageId: ctx.messageId,
        mentions: { increment: 1 },
        // "dawa khatam" after "Telma khatam" keeps the name.
        title: n.medicineId || !same.medicineId ? n.title : same.title,
        ...(n.medicineId && { medicineId: n.medicineId, item: n.item ?? null }),
        ...(n.at && { at: n.at }),
      },
    });
    return { need, repeat: true };
  }
  const need = await tx.need.create({
    data: { parentId: ctx.parent.id, kind: n.kind, title: n.title, quote, item: n.item ?? null, medicineId: n.medicineId ?? null, at: n.at ?? null, messageId: ctx.messageId },
  });
  return { need, repeat: false };
}

/** The to-do as the family reads it: "Order more Telma 40", "Get Mummy’s glasses fixed". */
function needTitle(f: Extract<Finding, { kind: 'need' }>, name: string, med?: Medicine): string {
  const soon = f.state === 'low' ? ' soon' : '';
  // "Glasses" reads as "glasses" mid-sentence; "TV" and "BP machine" stay as they are.
  const thing = (l: string) => (/^[A-Z][a-z]/.test(l) ? l.toLowerCase() : l);
  switch (f.need) {
    case 'MEDICINE':
      return med ? `Order more ${med.name}${soon}` : `Order ${name}’s medicine${soon}`;
    case 'BUY':
      return f.label ? `${f.label} for ${name}` : `${name} asked for something`;
    case 'FIX':
      return `Get ${name}’s ${thing(f.label ?? 'thing')} fixed`;
    case 'BILL':
      return `${f.label ?? 'A bill'} for ${name}`;
  }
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
