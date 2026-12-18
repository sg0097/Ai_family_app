import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { refreshMemory } from '../care/memory.js';
import { checkIn, strings, voiceInvite, voiceMessage } from '../conversation/copy.js';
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
  // library: kept to play with reminders. wish: goes with one birthday or anniversary wish.
  kind: z.enum(['library', 'wish']).default('library'),
});

const EXT: Record<string, string> = { 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/webm': 'webm' };
/** "Mummy 12 Dec 2026, 8.14 PM.mp3": a name that still makes sense in a folder years later. */
const fileName = (who: string, at: Date, zone: string, mime: string) =>
  `${who} ${DateTime.fromJSDate(at).setZone(zone).toFormat('d LLL yyyy, h.mm a')}.${EXT[mime.split(';')[0]!] ?? 'audio'}`.replace(/[^\p{L}\p{N} ,.\-]/gu, '');
const attachment = (name: string) => `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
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
    if (body.kind === 'library' && (await prisma.voiceClip.count({ where: { parentId: parent.id, kind: 'library' } })) >= MAX_CLIPS) {
      throw new HttpError(409, `Up to ${MAX_CLIPS} voice notes; delete one to add another`);
    }
    const clip = await prisma.voiceClip.create({ data: { parentId: parent.id, authorId: req.user.sub, kind: body.kind, label: body.label, mime: body.mime, seconds: body.seconds, data } });
    return reply.code(201).send({ id: clip.id });
  });

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>('/voice/:id/audio', async (req, reply) => {
    const clip = await clipFor(req, req.params.id);
    if (req.query.download) {
      const parent = await prisma.parentProfile.findUniqueOrThrow({ where: { id: clip.parentId } });
      reply.header('Content-Disposition', attachment(fileName(clip.label, clip.createdAt, parent.timezone, clip.mime)));
    }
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

  // Voices both ways: the parent's notes, and the family's voice that went to them (or is waiting).
  // Hearing your parent is never behind a plan.
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>('/parents/:id/voice-notes', async (req) => {
    const parent = await parentFor(req, req.params.id);
    const take = Math.min(Math.max(Number(req.query.limit) || 12, 1), 200);
    const notes = await prisma.parentVoiceNote.findMany({
      where: { parentId: parent.id },
      select: { id: true, seconds: true, mime: true, createdAt: true, listenedAt: true, repliedAt: true, occurrenceId: true },
      orderBy: { createdAt: 'desc' },
      take,
    });

    // What went out: every voice note sent to the parent, with WhatsApp's receipt, plus the ones still waiting or given up.
    const [audio, waiting] = await Promise.all([
      prisma.message.findMany({
        where: { parentId: parent.id, direction: 'OUT', kind: 'audio', toPhone: parent.phone, voiceClipId: { not: null } },
        select: { id: true, body: true, voiceClipId: true, deliveryStatus: true, occurrenceId: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take,
      }),
      prisma.voiceWaiting.findMany({
        where: { parentId: parent.id, status: { in: ['waiting', 'expired'] } },
        select: { id: true, status: true, occurrenceId: true, createdAt: true, voiceClip: { select: { id: true, label: true, seconds: true, kind: true, author: { select: { name: true } } } } },
        orderBy: { createdAt: 'desc' },
        take,
      }),
    ]);
    const clips = await prisma.voiceClip.findMany({
      where: { id: { in: audio.flatMap((m) => (m.voiceClipId ? [m.voiceClipId] : [])) } },
      select: { id: true, label: true, seconds: true, kind: true, author: { select: { name: true } } },
    });
    const clipById = new Map(clips.map((c) => [c.id, c]));
    const occIds = [...notes, ...audio, ...waiting].flatMap((n) => (n.occurrenceId ? [n.occurrenceId] : []));
    const occs = await prisma.routineOccurrence.findMany({ where: { id: { in: occIds } }, select: { id: true, routine: { select: { name: true } } } });
    const after = new Map(occs.map((o) => [o.id, o.routine.name]));
    const forWhat = (occurrenceId: string | null) => (occurrenceId ? after.get(occurrenceId) ?? null : null);

    const sent = [
      ...audio.map((m) => {
        const c = m.voiceClipId ? clipById.get(m.voiceClipId) : undefined;
        return {
          id: m.id,
          clipId: c ? c.id : null, // null: the clip was deleted since
          label: c?.label ?? m.body.replace(/^🎤\s*/, ''),
          seconds: c?.seconds ?? 0,
          kind: c?.kind ?? 'library',
          by: c?.author.name.split(/\s+/)[0] ?? null,
          reminder: forWhat(m.occurrenceId),
          status: (m.deliveryStatus ?? 'sent') as string,
          at: m.createdAt,
        };
      }),
      ...waiting.map((w) => ({
        id: w.id,
        clipId: w.voiceClip.id,
        label: w.voiceClip.label,
        seconds: w.voiceClip.seconds,
        kind: w.voiceClip.kind,
        by: w.voiceClip.author.name.split(/\s+/)[0] ?? null,
        reminder: forWhat(w.occurrenceId),
        status: w.status, // waiting | expired
        at: w.createdAt,
      })),
    ]
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .slice(0, take);

    const windowOpen = !!parent.lastInboundAt && Date.now() - parent.lastInboundAt.getTime() < SESSION_WINDOW_MS;
    const granted = parent.consentStatus === 'GRANTED';
    return {
      /** A voice can be sent (it goes now, or waits for the parent's tap). */
      canSend: granted,
      /** WhatsApp's 24h window: voice goes straight away. Otherwise the parent taps Listen first. */
      windowOpen: granted && windowOpen,
      /** @deprecated kept for older pages: same as windowOpen. */
      canReply: granted && windowOpen,
      notes: notes.map(({ occurrenceId, mime: _m, ...n }) => ({ ...n, after: forWhat(occurrenceId) })),
      sent,
    };
  });

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>('/parent-voice/:id/audio', async (req, reply) => {
    const note = await noteFor(req, req.params.id);
    if (req.query.download) {
      const parent = await prisma.parentProfile.findUniqueOrThrow({ where: { id: note.parentId } });
      reply.header('Content-Disposition', attachment(fileName(parent.name, note.createdAt, parent.timezone, note.mime)));
    }
    return reply.header('Content-Type', note.mime).header('Cache-Control', 'private, max-age=3600').send(Buffer.from(note.data));
  });

  app.post<{ Params: { id: string } }>('/parent-voice/:id/listened', async (req) => {
    const note = await noteFor(req, req.params.id);
    if (!note.listenedAt) await prisma.parentVoiceNote.update({ where: { id: note.id }, data: { listenedAt: new Date() } });
    return { ok: true };
  });

  /**
   * Say something in your own voice, now: a hello, or a reply to the parent's voice note. Inside
   * WhatsApp's 24h window it goes straight away; outside it the parent gets your words and a
   * Listen button, and the voice follows their tap (whatsapp/voice.ts).
   */
  const sendVoice = async (req: FastifyRequest<{ Params: { id: string } }>) => {
    const parent = await parentFor(req, req.params.id);
    if (parent.consentStatus !== 'GRANTED') throw new HttpError(409, `${parent.name} hasn’t said yes on WhatsApp yet`);
    await requirePremium('voice', { parentId: parent.id });
    const body = clipBody.omit({ label: true, kind: true }).extend({ noteId: z.string().nullish() }).parse(req.body);
    const data = Buffer.from(body.data, 'base64');
    if (!data.length) throw new HttpError(400, 'That recording is empty');
    if (data.length > MAX_CLIP_BYTES) throw new HttpError(413, 'Keep voice notes under a minute');
    const note = body.noteId ? await noteFor(req, body.noteId) : null;
    if (note && note.parentId !== parent.id) throw notFound();
    const me = await prisma.user.findUniqueOrThrow({ where: { id: req.user.sub } });
    const family = me.name.trim().split(/\s+/)[0]!;
    const kind = note ? 'reply' : 'hello';
    const clip = await prisma.voiceClip.create({
      data: { parentId: parent.id, authorId: me.id, kind, label: note ? `Reply from ${family}` : `Hello from ${family}`, mime: body.mime, seconds: body.seconds, data },
    });
    if (note) await prisma.parentVoiceNote.update({ where: { id: note.id }, data: { repliedAt: new Date(), listenedAt: note.listenedAt ?? new Date() } });
    const windowOpen = !!parent.lastInboundAt && Date.now() - parent.lastInboundAt.getTime() < SESSION_WINDOW_MS;
    await enqueueOutbound({ parentId: parent.id, toPhone: parent.phone, voiceClipId: clip.id, ...voiceMessage(parent, family, kind) });
    return { id: clip.id, waiting: !windowOpen };
  };
  const voiceLimit = { bodyLimit: 2_000_000, config: { rateLimit: { max: 30, timeWindow: '1 hour' } } };
  app.post<{ Params: { id: string } }>('/parents/:id/voice-send', voiceLimit, async (req, reply) => reply.code(201).send(await sendVoice(req)));
  app.post<{ Params: { id: string } }>('/parents/:id/voice-reply', voiceLimit, async (req, reply) => reply.code(201).send(await sendVoice(req)));

  // ── Special days ──
  const specialBody = z.object({
    kind: z.enum(['BIRTHDAY', 'ANNIVERSARY', 'OTHER']),
    label: z.string().trim().min(1).max(60),
    month: z.number().int().min(1).max(12),
    day: z.number().int().min(1).max(31),
    wish: z.string().trim().max(300).nullish(),
    voiceClipId: z.string().nullish(),
  }).refine((b) => b.day <= DateTime.local(2024, b.month).daysInMonth!, { message: 'That date doesn’t exist', path: ['day'] })
    .refine((b) => !b.voiceClipId || !!b.wish?.trim(), { message: 'Write a few words to go with your voice', path: ['wish'] });

  /** The voice for a wish: one of this parent's clips, and Premium like all voice. */
  const wishVoice = async (req: FastifyRequest, parentId: string, voiceClipId: string | null | undefined) => {
    if (!voiceClipId) return null;
    const clip = await clipFor(req, voiceClipId);
    if (clip.parentId !== parentId) throw notFound();
    await requirePremium('voice', { parentId });
    return clip.id;
  };
  /** A wish's own recording goes with it when it's replaced or the day is removed. Library clips stay. */
  const dropWishClip = async (voiceClipId: string | null, keep?: string | null) => {
    if (!voiceClipId || voiceClipId === keep) return;
    await prisma.voiceClip.deleteMany({ where: { id: voiceClipId, kind: 'wish' } });
  };

  app.get<{ Params: { id: string } }>('/parents/:id/special-days', async (req) => {
    const parent = await parentFor(req, req.params.id);
    const days = await prisma.specialDay.findMany({ where: { parentId: parent.id }, include: { voiceClip: { select: { seconds: true } } } });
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
      .map(({ lastSentYear: _l, voiceClip, ...d }) => ({ ...d, voiceSeconds: voiceClip?.seconds ?? null, ...next(d) }))
      .sort((a, b) => a.inDays - b.inDays);
  });

  app.post<{ Params: { id: string } }>('/parents/:id/special-days', async (req, reply) => {
    const parent = await parentFor(req, req.params.id);
    if ((await prisma.specialDay.count({ where: { parentId: parent.id } })) >= 20) throw new HttpError(409, 'Up to 20 special days');
    const b = specialBody.parse(req.body);
    const voiceClipId = await wishVoice(req, parent.id, b.voiceClipId);
    const row = await prisma.specialDay.create({ data: { ...b, wish: b.wish || null, voiceClipId, parentId: parent.id } });
    return reply.code(201).send(row);
  });

  app.put<{ Params: { id: string } }>('/special-days/:id', async (req) => {
    const sd = await prisma.specialDay.findFirst({ where: { id: req.params.id, parent: accessibleBy(req.user.sub) } });
    if (!sd) throw notFound();
    const b = specialBody.parse(req.body);
    const voiceClipId = await wishVoice(req, sd.parentId, b.voiceClipId);
    const row = await prisma.specialDay.update({ where: { id: sd.id }, data: { ...b, wish: b.wish || null, voiceClipId } });
    await dropWishClip(sd.voiceClipId, voiceClipId);
    return row;
  });

  app.delete<{ Params: { id: string } }>('/special-days/:id', async (req, reply) => {
    const sd = await prisma.specialDay.findFirst({ where: { id: req.params.id, parent: accessibleBy(req.user.sub) } });
    if (!sd) throw notFound();
    await prisma.specialDay.delete({ where: { id: sd.id } });
    await dropWishClip(sd.voiceClipId);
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
    const family = me.name.trim().split(/\s+/)[0]!;
    const row = await prisma.checkIn.create({ data: { parentId: parent.id, fromId: me.id, text: body.text, voiceClipId: body.voiceClipId ?? null } });
    await enqueueOutbound({
      parentId: parent.id,
      toPhone: parent.phone,
      checkInId: row.id,
      ...checkIn(parent, family, row.id, body.text),
      ...(body.voiceClipId && { voiceClipId: body.voiceClipId, voiceInvite: voiceInvite(parent, body.text, family) }),
    });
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
