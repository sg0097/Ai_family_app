import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { refreshMemory } from '../care/memory.js';
import { checkIn, strings, voiceReply } from '../conversation/copy.js';
import { accessibleBy } from '../lib/access.js';
import { prisma } from '../lib/db.js';
import { env, isDemo, isDev, labs, razorpayOn } from '../lib/env.js';
import { HttpError, notFound } from '../lib/http.js';
import { enqueueOutbound } from '../lib/queues.js';
import { planOf, requirePremium } from '../lib/plan.js';
import { activatePayment, amountPaise } from '../lib/billing.js';
import { createOrder, verifyCheckoutSignature } from '../lib/razorpay.js';

// Voice notes, check-ins, memory and the plan: the parts of care that carry the child's own voice.

const MAX_CLIP_BYTES = 1_000_000;
const MAX_CLIP_SECONDS = 60;
const MAX_CLIPS = 20;
const MAX_CHECKINS_PER_DAY = 5;
const SESSION_WINDOW_MS = 24 * 60 * 60 * 1000;
const AUDIO = /^audio\/(mp4|ogg|webm|mpeg|aac)(;.*)?$/;

const clipBody = z.object({
  label: z.string().trim().min(1).max(60),
  mime: z.string().regex(AUDIO, 'Unsupported audio format'),
  seconds: z.number().int().min(1).max(MAX_CLIP_SECONDS),
  data: z.string().min(1), // base64
});
const checkInBody = z.object({ text: z.string().trim().min(1).max(200), voiceClipId: z.string().nullish() });

export async function familyRoutes(app: FastifyInstance) {
  app.addHook('preHandler', app.authenticate);

  const parentFor = async (req: FastifyRequest, id: string) => {
    const p = await prisma.parentProfile.findFirst({ where: { id, ...accessibleBy(req.user.sub) } });
    if (!p) throw notFound();
    return p;
  };
  const clipFor = async (req: FastifyRequest, id: string) => {
    const c = await prisma.voiceClip.findFirst({ where: { id, parent: accessibleBy(req.user.sub) } });
    if (!c) throw notFound();
    return c;
  };

  // ── Voice library ──
  app.get<{ Params: { id: string } }>('/parents/:id/voice', async (req) => {
    const parent = await parentFor(req, req.params.id);
    const clips = await prisma.voiceClip.findMany({
      where: { parentId: parent.id, kind: 'library' },
      select: { id: true, label: true, seconds: true, mime: true, createdAt: true, author: { select: { name: true } }, routines: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return clips.map(({ author, ...c }) => ({ ...c, author: author.name }));
  });

  app.post<{ Params: { id: string } }>('/parents/:id/voice', { bodyLimit: 2_000_000 }, async (req, reply) => {
    const parent = await parentFor(req, req.params.id);
    await requirePremium('voice', { parentId: parent.id });
    const body = clipBody.parse(req.body);
    const data = Buffer.from(body.data, 'base64');
    if (!data.length) throw new HttpError(400, 'That recording is empty');
    if (data.length > MAX_CLIP_BYTES) throw new HttpError(413, 'Keep voice notes under a minute');
    if ((await prisma.voiceClip.count({ where: { parentId: parent.id, kind: 'library' } })) >= MAX_CLIPS) throw new HttpError(409, `Up to ${MAX_CLIPS} voice notes; delete one to add another`);
    const clip = await prisma.voiceClip.create({ data: { parentId: parent.id, authorId: req.user.sub, label: body.label, mime: body.mime, seconds: body.seconds, data } });
    return reply.code(201).send({ id: clip.id });
  });

  app.get<{ Params: { id: string } }>('/voice/:id/audio', async (req, reply) => {
    const clip = await clipFor(req, req.params.id);
    return reply.header('Content-Type', clip.mime).header('Cache-Control', 'private, max-age=3600').send(Buffer.from(clip.data));
  });

  app.delete<{ Params: { id: string } }>('/voice/:id', async (req, reply) => {
    const clip = await clipFor(req, req.params.id);
    await prisma.voiceClip.delete({ where: { id: clip.id } }); // reminders using it go back to text only
    return reply.code(204).send();
  });

  // ── The parent's voice notes, and the child's spoken replies ──
  const noteFor = async (req: FastifyRequest, id: string) => {
    const n = await prisma.parentVoiceNote.findFirst({ where: { id, parent: accessibleBy(req.user.sub) } });
    if (!n) throw notFound();
    return n;
  };

  // Hearing your parent is never behind a plan.
  app.get<{ Params: { id: string } }>('/parents/:id/voice-notes', async (req) => {
    const parent = await parentFor(req, req.params.id);
    const notes = await prisma.parentVoiceNote.findMany({
      where: { parentId: parent.id },
      select: { id: true, seconds: true, createdAt: true, listenedAt: true, repliedAt: true, occurrenceId: true },
      orderBy: { createdAt: 'desc' },
      take: 12,
    });
    const occs = await prisma.routineOccurrence.findMany({
      where: { id: { in: notes.flatMap((n) => (n.occurrenceId ? [n.occurrenceId] : [])) } },
      select: { id: true, routine: { select: { name: true } } },
    });
    const after = new Map(occs.map((o) => [o.id, o.routine.name]));
    const windowOpen = !!parent.lastInboundAt && Date.now() - parent.lastInboundAt.getTime() < SESSION_WINDOW_MS;
    return {
      canReply: windowOpen && parent.consentStatus === 'GRANTED',
      notes: notes.map(({ occurrenceId, ...n }) => ({ ...n, after: occurrenceId ? after.get(occurrenceId) ?? null : null })),
    };
  });

  app.get<{ Params: { id: string } }>('/parent-voice/:id/audio', async (req, reply) => {
    const note = await noteFor(req, req.params.id);
    return reply.header('Content-Type', note.mime).header('Cache-Control', 'private, max-age=3600').send(Buffer.from(note.data));
  });

  app.post<{ Params: { id: string } }>('/parent-voice/:id/listened', async (req) => {
    const note = await noteFor(req, req.params.id);
    if (!note.listenedAt) await prisma.parentVoiceNote.update({ where: { id: note.id }, data: { listenedAt: new Date() } });
    return { ok: true };
  });

  /** Answer in your own voice. WhatsApp only carries audio inside the 24h window, so it's refused outside it. */
  app.post<{ Params: { id: string } }>('/parents/:id/voice-reply', { bodyLimit: 2_000_000, config: { rateLimit: { max: 30, timeWindow: '1 hour' } } }, async (req, reply) => {
    const parent = await parentFor(req, req.params.id);
    if (parent.consentStatus !== 'GRANTED') throw new HttpError(409, `${parent.name} hasn’t said yes on WhatsApp yet`);
    await requirePremium('voice', { parentId: parent.id });
    const body = clipBody.omit({ label: true }).extend({ noteId: z.string().nullish() }).parse(req.body);
    const windowOpen = !!parent.lastInboundAt && Date.now() - parent.lastInboundAt.getTime() < SESSION_WINDOW_MS;
    if (!windowOpen) throw new HttpError(409, `WhatsApp only carries voice notes within a day of ${parent.name}’s last message. Say hi first, then reply once they answer.`);
    const data = Buffer.from(body.data, 'base64');
    if (!data.length) throw new HttpError(400, 'That recording is empty');
    if (data.length > MAX_CLIP_BYTES) throw new HttpError(413, 'Keep voice notes under a minute');
    const note = body.noteId ? await noteFor(req, body.noteId) : null;
    if (note && note.parentId !== parent.id) throw notFound();
    const me = await prisma.user.findUniqueOrThrow({ where: { id: req.user.sub } });
    const family = me.name.trim().split(/\s+/)[0]!;
    const clip = await prisma.voiceClip.create({
      data: { parentId: parent.id, authorId: me.id, kind: 'reply', label: `Reply from ${family}`, mime: body.mime, seconds: body.seconds, data },
    });
    if (note) await prisma.parentVoiceNote.update({ where: { id: note.id }, data: { repliedAt: new Date(), listenedAt: note.listenedAt ?? new Date() } });
    await enqueueOutbound({ parentId: parent.id, toPhone: parent.phone, voiceClipId: clip.id, ...voiceReply(parent, family) });
    return reply.code(201).send({ id: clip.id });
  });

  // ── Special days ──
  const specialBody = z.object({
    kind: z.enum(['BIRTHDAY', 'ANNIVERSARY', 'OTHER']),
    label: z.string().trim().min(1).max(60),
    month: z.number().int().min(1).max(12),
    day: z.number().int().min(1).max(31),
    wish: z.string().trim().max(300).nullish(),
  }).refine((b) => b.day <= DateTime.local(2024, b.month).daysInMonth!, { message: 'That date doesn’t exist', path: ['day'] });

  app.get<{ Params: { id: string } }>('/parents/:id/special-days', async (req) => {
    const parent = await parentFor(req, req.params.id);
    const days = await prisma.specialDay.findMany({ where: { parentId: parent.id } });
    const today = DateTime.utc().setZone(parent.timezone).startOf('day');
    const next = (d: { month: number; day: number }) => {
      for (const y of [today.year, today.year + 1]) {
        const day = d.month === 2 && d.day === 29 && !DateTime.local(y).isInLeapYear ? 28 : d.day;
        const at = DateTime.fromObject({ year: y, month: d.month, day }, { zone: parent.timezone });
        if (at >= today) return { date: at.toISODate()!, inDays: Math.round(at.diff(today, 'days').days) };
      }
      return { date: '', inDays: 366 };
    };
    return days
      .map(({ lastSentYear: _l, ...d }) => ({ ...d, ...next(d) }))
      .sort((a, b) => a.inDays - b.inDays);
  });

  app.post<{ Params: { id: string } }>('/parents/:id/special-days', async (req, reply) => {
    const parent = await parentFor(req, req.params.id);
    if ((await prisma.specialDay.count({ where: { parentId: parent.id } })) >= 20) throw new HttpError(409, 'Up to 20 special days');
    const b = specialBody.parse(req.body);
    const row = await prisma.specialDay.create({ data: { ...b, wish: b.wish || null, parentId: parent.id } });
    return reply.code(201).send(row);
  });

  app.put<{ Params: { id: string } }>('/special-days/:id', async (req) => {
    const sd = await prisma.specialDay.findFirst({ where: { id: req.params.id, parent: accessibleBy(req.user.sub) } });
    if (!sd) throw notFound();
    const b = specialBody.parse(req.body);
    return prisma.specialDay.update({ where: { id: sd.id }, data: { ...b, wish: b.wish || null } });
  });

  app.delete<{ Params: { id: string } }>('/special-days/:id', async (req, reply) => {
    const sd = await prisma.specialDay.findFirst({ where: { id: req.params.id, parent: accessibleBy(req.user.sub) } });
    if (!sd) throw notFound();
    await prisma.specialDay.delete({ where: { id: sd.id } });
    return reply.code(204).send();
  });

  /** Play this clip with a reminder (or stop, with null). */
  app.put<{ Params: { id: string } }>('/routines/:id/voice', async (req) => {
    const { voiceClipId } = z.object({ voiceClipId: z.string().nullable() }).parse(req.body);
    const routine = await prisma.routine.findFirst({ where: { id: req.params.id, parent: accessibleBy(req.user.sub) } });
    if (!routine) throw notFound();
    if (voiceClipId) {
      const clip = await clipFor(req, voiceClipId);
      if (clip.parentId !== routine.parentId) throw notFound();
      await requirePremium('voice', { parentId: routine.parentId });
    }
    await prisma.routine.update({ where: { id: routine.id }, data: { voiceClipId } });
    return { ok: true };
  });

  // ── Check-ins ──
  app.get<{ Params: { id: string } }>('/parents/:id/check-ins', async (req) => {
    const parent = await parentFor(req, req.params.id);
    const recent = await prisma.checkIn.findMany({
      where: { parentId: parent.id },
      include: { from: { select: { name: true } }, voiceClip: { select: { label: true } } },
      orderBy: { createdAt: 'desc' },
      take: 8,
    });
    return {
      ideas: strings(parent.language).checkInIdeas(parent.name),
      recent: recent.map((c) => ({ id: c.id, text: c.text, from: c.from.name, voice: c.voiceClip?.label ?? null, answer: c.answer, answeredAt: c.answeredAt, createdAt: c.createdAt })),
    };
  });

  app.post<{ Params: { id: string } }>('/parents/:id/check-ins', { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req, reply) => {
    const parent = await parentFor(req, req.params.id);
    if (parent.consentStatus !== 'GRANTED') throw new HttpError(409, `${parent.name} hasn’t said yes on WhatsApp yet`);
    await requirePremium('checkin', { parentId: parent.id });
    const body = checkInBody.parse(req.body);
    if (body.voiceClipId) {
      const clip = await clipFor(req, body.voiceClipId);
      if (clip.parentId !== parent.id) throw notFound();
      await requirePremium('voice', { parentId: parent.id });
    }
    const startOfDay = DateTime.utc().setZone(parent.timezone).startOf('day').toJSDate();
    if ((await prisma.checkIn.count({ where: { parentId: parent.id, createdAt: { gte: startOfDay } } })) >= MAX_CHECKINS_PER_DAY) {
      throw new HttpError(429, `${MAX_CHECKINS_PER_DAY} check-ins already went today. A call might be nicer now.`);
    }
    const me = await prisma.user.findUniqueOrThrow({ where: { id: req.user.sub } });
    const family = me.name.trim().split(/\s+/)[0];
    const row = await prisma.checkIn.create({ data: { parentId: parent.id, fromId: me.id, text: body.text, voiceClipId: body.voiceClipId ?? null } });
    await enqueueOutbound({ parentId: parent.id, toPhone: parent.phone, voiceClipId: body.voiceClipId ?? undefined, ...checkIn(parent, family, row.id, body.text) });
    return reply.code(201).send({ id: row.id });
  });

  // ── Memory ──
  app.get<{ Params: { id: string } }>('/parents/:id/memory', async (req) => {
    const parent = await parentFor(req, req.params.id);
    if (!labs) throw notFound();
    await refreshMemory(parent.id);
    return prisma.memory.findMany({ where: { parentId: parent.id, status: { not: 'DISMISSED' } }, orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }] });
  });

  app.patch<{ Params: { id: string } }>('/memory/:id', async (req) => {
    const { status } = z.object({ status: z.enum(['KEPT', 'DISMISSED']) }).parse(req.body);
    const m = await prisma.memory.findFirst({ where: { id: req.params.id, parent: accessibleBy(req.user.sub) } });
    if (!m) throw notFound();
    return prisma.memory.update({ where: { id: m.id }, data: { status } });
  });

  // ── Plan ──
  const planFor = async (userId: string) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    return planOf(user, new Date(), await prisma.parentProfile.count({ where: { userId } }));
  };

  app.get('/plan', async (req) => ({ ...(await planFor(req.user.sub)), payments: razorpayOn ? 'razorpay' : isDemo || isDev ? 'demo' : 'unavailable', razorpayKeyId: razorpayOn ? env.RAZORPAY_KEY_ID : null }));

  // Real payment: create a Razorpay order; the browser opens Checkout (UPI, cards) with it.
  app.post('/plan/checkout', { config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req) => {
    if (!razorpayOn) throw new HttpError(503, 'Payments aren’t set up yet');
    const { plan } = z.object({ plan: z.enum(['BASIC', 'PREMIUM']) }).parse(req.body);
    const parents = Math.max(await prisma.parentProfile.count({ where: { userId: req.user.sub } }), 1);
    const amount = amountPaise(plan, parents);
    const row = await prisma.payment.create({ data: { userId: req.user.sub, plan, parents, amountPaise: amount, orderId: `pending_${Date.now()}_${Math.random()}` } });
    try {
      const order = await createOrder(amount, row.id);
      await prisma.payment.update({ where: { id: row.id }, data: { orderId: order.id } });
      return { orderId: order.id, amount, currency: 'INR', keyId: env.RAZORPAY_KEY_ID, plan, parents };
    } catch (err) {
      await prisma.payment.update({ where: { id: row.id }, data: { status: 'FAILED' } });
      req.log.error(err);
      throw new HttpError(502, 'Couldn’t start the payment. Please try again.');
    }
  });

  // The browser reports a finished payment; trust only a correctly signed one.
  app.post('/plan/verify', async (req) => {
    const b = z.object({ orderId: z.string(), paymentId: z.string(), signature: z.string() }).parse(req.body);
    const pay = await prisma.payment.findUnique({ where: { orderId: b.orderId } });
    if (!pay || pay.userId !== req.user.sub) throw new HttpError(404, 'Payment not found');
    if (!verifyCheckoutSignature(b.orderId, b.paymentId, b.signature)) throw new HttpError(400, 'Payment could not be verified');
    await activatePayment(b.orderId, b.paymentId);
    return planFor(req.user.sub);
  });

  // Payments (Razorpay) aren't connected yet. In the demo, choosing a plan is simulated and free.
  app.post('/plan/upgrade', async (req) => {
    if (razorpayOn || (!isDemo && !isDev)) throw new HttpError(503, 'Use the payment page to choose a plan');
    const { plan } = z.object({ plan: z.enum(['BASIC', 'PREMIUM']) }).parse(req.body);
    await prisma.user.update({ where: { id: req.user.sub }, data: { plan, planRenewsAt: DateTime.utc().plus({ months: 1 }).toJSDate() } });
    return planFor(req.user.sub);
  });

  // Demo only, like upgrading. Nothing already set up is deleted; paid features just stop.
  app.post('/plan/cancel', async (req) => {
    // With real payments nothing renews by itself: a plan simply ends on its date.
    if (razorpayOn) return planFor(req.user.sub);
    if (!isDemo && !isDev) throw new HttpError(503, 'Payments aren’t set up yet');
    await prisma.user.update({ where: { id: req.user.sub }, data: { plan: 'FREE', planRenewsAt: null, trialEndsAt: null } });
    return planFor(req.user.sub);
  });
}
