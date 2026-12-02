import crypto from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { config, isKnownWorkspace } from '../config.js';
import { collections, getDb } from '../db.js';
import { applyMessageStatus, recordInboundMessage } from '../services/conversations.js';

const FIVE_MINUTES_SEC = 300;

export function verifyPigeonSignature(
  signatureHeader: string | undefined,
  rawBody: Buffer,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): { ok: true; timestamp: number } | { ok: false; reason: string } {
  if (!signatureHeader || typeof signatureHeader !== 'string') {
    return { ok: false, reason: 'missing_signature' };
  }

  let tStr: string | undefined;
  let v1Str: string | undefined;

  for (const part of signatureHeader.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') tStr = v;
    if (k === 'v1') v1Str = v;
  }

  if (!tStr || !v1Str || !/^\d+$/.test(tStr) || !/^[0-9a-fA-F]{64}$/.test(v1Str)) {
    return { ok: false, reason: 'malformed_signature' };
  }

  const timestamp = Number(tStr);
  if (!Number.isSafeInteger(timestamp)) {
    return { ok: false, reason: 'invalid_timestamp' };
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${tStr}.${rawBody.toString('utf8')}`)
    .digest('hex');

  const sigBuf = Buffer.from(v1Str.toLowerCase(), 'hex');
  const expBuf = Buffer.from(expectedHex, 'hex');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { ok: false, reason: 'signature_mismatch' };
  }

  if (nowSec - timestamp > FIVE_MINUTES_SEC || timestamp - nowSec > FIVE_MINUTES_SEC) {
    return { ok: false, reason: 'timestamp_expired' };
  }

  return { ok: true, timestamp };
}

export function createWebhookRouter() {
  const router = express.Router();

  router.post(
    '/pigeon',
    express.raw({ type: '*/*', limit: '2mb' }),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const rawBody = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(typeof req.body === 'string' ? req.body : '', 'utf8');

        const sigCheck = verifyPigeonSignature(
          req.header('x-pigeon-signature'),
          rawBody,
          config.pigeon.webhookSecret,
        );

        if (!sigCheck.ok) {
          res.status(401).json({ error: sigCheck.reason });
          return;
        }

        let payload: unknown;
        try {
          payload = JSON.parse(rawBody.toString('utf8'));
        } catch {
          res.status(400).json({ error: 'invalid_json' });
          return;
        }

        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          res.status(400).json({ error: 'invalid_payload' });
          return;
        }

        const ev = payload as {
          id?: unknown;
          type?: unknown;
          workspace?: unknown;
          occurred_at?: unknown;
          data?: unknown;
        };

        const eventId =
          typeof ev.id === 'string' && ev.id
            ? ev.id
            : req.header('x-pigeon-event-id') || `anon_${crypto.createHash('sha256').update(rawBody).digest('hex').slice(0, 16)}`;
        const type = typeof ev.type === 'string' ? ev.type : '';
        const workspace = typeof ev.workspace === 'string' ? ev.workspace : '';

        if (!isKnownWorkspace(workspace)) {
          res.status(200).json({ ok: true, ignored: 'unknown_workspace' });
          return;
        }

        const occurredAtParsed =
          typeof ev.occurred_at === 'string' ? new Date(ev.occurred_at) : new Date();
        const occurredAt = Number.isNaN(occurredAtParsed.getTime()) ? new Date() : occurredAtParsed;

        const data = ev.data && typeof ev.data === 'object' ? (ev.data as Record<string, unknown>) : {};

        if (type === 'message.inbound') {
          const messageId = typeof data.message_id === 'string' ? data.message_id : '';
          const from = typeof data.from === 'string' ? data.from : '';
          const text = typeof data.text === 'string' ? data.text : '';
          if (!messageId || !from) {
            res.status(400).json({ error: 'missing_inbound_fields' });
            return;
          }

          await recordInboundMessage({
            workspace,
            contact: from,
            messageId,
            text,
            occurredAt,
          });
        } else if (type === 'message.status') {
          const status = typeof data.status === 'string' ? data.status : '';
          const clientRef = typeof data.client_ref === 'string' ? data.client_ref : undefined;
          const messageId = typeof data.message_id === 'string' ? data.message_id : undefined;

          await applyMessageStatus({
            workspace,
            clientRef,
            pigeonMessageId: messageId,
            status,
          });
        } else {
          // Unknown event type: acknowledge with 2xx so Pigeon does not retry
          res.status(200).json({ ok: true, ignored: 'unknown_event_type' });
          return;
        }

        const db = await getDb();
        await collections(db).webhookEvents.updateOne(
          { _id: `pigeon:${eventId}` },
          {
            $set: {
              provider: 'pigeon',
              eventId,
              type,
              workspace,
              occurredAt,
              processedAt: new Date(),
            },
          },
          { upsert: true },
        );

        res.status(200).json({ ok: true });
      } catch (err) {
        console.error('[webhook] pigeon processing error:', err);
        // Never ack an event that has not been safely stored
        res.status(500).json({ error: 'internal_error' });
      }
    },
  );

  return router;
}
