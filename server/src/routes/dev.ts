import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/db.js';
import { accessibleBy } from '../lib/access.js';
import { notFound } from '../lib/http.js';
import { tick } from '../routines/scheduler.js';
import { receiveInbound } from '../whatsapp/inbound.js';
import { putFakeMedia } from '../whatsapp/fake.js';
import { seedDemoParent } from './demo-seed.js';

const inboundBody = z.object({ parentId: z.string(), text: z.string().min(1).max(2000), payload: z.string().optional() });

/** Only registered with the fake WhatsApp provider: lets the simulator play the parent's phone. */
export async function devRoutes(app: FastifyInstance) {
  app.addHook('preHandler', app.authenticate);

  app.post('/dev/inbound', async (req) => {
    const body = inboundBody.parse(req.body);
    const parent = await prisma.parentProfile.findFirst({ where: { id: body.parentId, ...accessibleBy(req.user.sub) } });
    if (!parent) throw notFound();
    const status = await receiveInbound({
      waMessageId: `fake-in-${randomUUID()}`,
      from: parent.phone,
      text: body.text,
      buttonPayload: body.payload,
      timestamp: new Date(),
    });
    return { status };
  });

  // The parent records a voice note on the simulated phone.
  app.post('/dev/inbound-voice', { bodyLimit: 2_000_000 }, async (req) => {
    const body = z.object({ parentId: z.string(), mime: z.string().regex(/^audio\//), data: z.string().min(1) }).parse(req.body);
    const parent = await prisma.parentProfile.findFirst({ where: { id: body.parentId, ...accessibleBy(req.user.sub) } });
    if (!parent) throw notFound();
    const mediaId = putFakeMedia({ data: Buffer.from(body.data, 'base64'), mime: body.mime });
    const status = await receiveInbound({ waMessageId: `fake-in-${randomUUID()}`, from: parent.phone, text: '🎤 Voice note', mediaId, timestamp: new Date() });
    return { status };
  });

  app.post('/dev/tick', async () => tick());

  app.post('/dev/seed-demo', async (req, reply) => reply.code(201).send({ id: (await seedDemoParent(req.user.sub)).id }));
}
