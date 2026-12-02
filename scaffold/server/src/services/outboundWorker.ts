import { config } from '../config.js';
import { collections, getDb } from '../db.js';
import { emitWorkspaceEvent } from '../events.js';
import {
  acquirePigeonSlot,
  clearPigeon503,
  getSubscriber,
  recordPigeon503,
  setPigeonCoolOff,
} from '../redis.js';
import { OUTBOUND_STATUS_RANK, type OutboundJobDoc } from '../types.js';
import { OUTBOX_WAKE_CHANNEL } from './conversations.js';

const LEASE_MS = 12_000;
const HTTP_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 350;
const MAX_CONCURRENCY = 4;
const MAX_ATTEMPTS = 50;

let running = false;
let pollTimer: NodeJS.Timeout | undefined;
let inFlight = 0;
let waking = false;

async function claimNextJob(): Promise<OutboundJobDoc | null> {
  const db = await getDb();
  const cols = collections(db);
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + LEASE_MS);

  return cols.outboundJobs.findOneAndUpdate(
    {
      $or: [
        { status: 'pending', nextAttemptAt: { $lte: now } },
        { status: 'processing', lockedUntil: { $lte: now } },
      ],
    },
    {
      $set: {
        status: 'processing',
        lockedUntil: leaseUntil,
        lockedBy: config.instanceId,
        updatedAt: now,
      },
    },
    {
      sort: { nextAttemptAt: 1, createdAt: 1 },
      returnDocument: 'after',
    },
  );
}

async function rescheduleJob(job: OutboundJobDoc, delayMs: number, errorMsg: string, incrementAttempt: boolean): Promise<void> {
  const db = await getDb();
  const cols = collections(db);
  const now = new Date();
  const nextAttempts = incrementAttempt ? job.attempts + 1 : job.attempts;

  if (nextAttempts >= MAX_ATTEMPTS) {
    await failJobPermanently(job, `Max attempts exceeded: ${errorMsg}`);
    return;
  }

  await cols.outboundJobs.updateOne(
    { _id: job._id, status: 'processing', lockedBy: config.instanceId },
    {
      $set: {
        status: 'pending',
        attempts: nextAttempts,
        nextAttemptAt: new Date(now.getTime() + delayMs),
        lockedUntil: null,
        lockedBy: null,
        lastError: errorMsg,
        updatedAt: now,
      },
    },
  );
}

async function failJobPermanently(job: OutboundJobDoc, errorMsg: string): Promise<void> {
  const db = await getDb();
  const cols = collections(db);
  const now = new Date();

  await cols.outboundJobs.updateOne(
    { _id: job._id },
    {
      $set: {
        status: 'failed',
        lockedUntil: null,
        lockedBy: null,
        lastError: errorMsg,
        updatedAt: now,
      },
    },
  );

  const updated = await cols.messages.findOneAndUpdate(
    { workspace: job.workspace, clientRef: job.clientRef, statusRank: { $lt: OUTBOUND_STATUS_RANK.failed } },
    {
      $set: {
        status: 'failed',
        statusRank: OUTBOUND_STATUS_RANK.failed,
        error: errorMsg,
        updatedAt: now,
      },
    },
    { returnDocument: 'after' },
  );

  if (updated) {
    await emitWorkspaceEvent(job.workspace, {
      type: 'message.status',
      contact: job.contact,
      client_ref: job.clientRef,
      status: 'failed',
    });
  }
}

async function completeJob(job: OutboundJobDoc, pigeonMessageId: string): Promise<void> {
  const db = await getDb();
  const cols = collections(db);
  const now = new Date();

  await cols.outboundJobs.updateOne(
    { _id: job._id },
    {
      $set: {
        status: 'done',
        pigeonMessageId,
        lockedUntil: null,
        lockedBy: null,
        lastError: null,
        updatedAt: now,
      },
    },
  );

  await cols.messages.updateOne(
    { workspace: job.workspace, clientRef: job.clientRef, pigeonMessageId: null },
    { $set: { pigeonMessageId, updatedAt: now } },
  );
}

function expBackoffMs(attempts: number): number {
  const base = Math.min(8000, 400 * Math.pow(1.6, Math.min(attempts, 8)));
  const jitter = Math.floor(Math.random() * 250);
  return Math.round(base + jitter);
}

async function processJob(job: OutboundJobDoc): Promise<void> {
  const apiKey = config.pigeon.apiKeys[job.workspace];
  if (!apiKey) {
    await failJobPermanently(job, `Missing API key for workspace ${job.workspace}`);
    return;
  }

  // Check if message status webhook already completed delivery while job was pending/retrying
  const db = await getDb();
  const existingMsg = await collections(db).messages.findOne(
    { workspace: job.workspace, clientRef: job.clientRef },
    { projection: { statusRank: 1, pigeonMessageId: 1 } },
  );
  if (existingMsg && existingMsg.statusRank >= 1) {
    await completeJob(job, existingMsg.pigeonMessageId || '');
    return;
  }

  // Distributed per-workspace rate limit & cool-off check in Redis
  const slot = await acquirePigeonSlot(job.workspace);
  if (!slot.allowed) {
    await rescheduleJob(job, Math.max(50, slot.waitMs), `deferred:${slot.reason}`, false);
    return;
  }

  try {
    const res = await fetch(`${config.pigeon.url.replace(/\/$/, '')}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        'idempotency-key': job.idempotencyKey,
      },
      body: JSON.stringify({
        to: job.contact,
        text: job.text,
        client_ref: job.clientRef,
      }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

    if (res.status >= 200 && res.status < 300) {
      await clearPigeon503(job.workspace);
      const data = (await res.json().catch(() => ({}))) as { id?: string };
      await completeJob(job, data.id || '');
      return;
    }

    if (res.status === 429) {
      const retryAfterRaw = res.headers.get('retry-after');
      const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : 2;
      const waitMs = await setPigeonCoolOff(job.workspace, Number.isFinite(retryAfterSec) ? retryAfterSec : 2);
      await rescheduleJob(job, waitMs, '429 rate limited', true);
      return;
    }

    if (res.status === 503 || res.status >= 500) {
      const outageWait = await recordPigeon503(job.workspace);
      const waitMs = Math.max(outageWait, expBackoffMs(job.attempts));
      await rescheduleJob(job, waitMs, `HTTP ${res.status}`, true);
      return;
    }

    // Other 4xx (400, 401, 403, 404) are permanent failures
    const errText = await res.text().catch(() => '');
    await failJobPermanently(job, `HTTP ${res.status}: ${errText.slice(0, 200)}`);
  } catch (err) {
    // Timeout (AbortError / TimeoutError) or network error:
    // Pigeon may have accepted the message (12s slow response), so ALWAYS retry with the SAME idempotencyKey!
    const msg = err instanceof Error ? err.message : String(err);
    const waitMs = expBackoffMs(job.attempts);
    await rescheduleJob(job, waitMs, `network/timeout: ${msg}`, true);
  }
}

async function pump(): Promise<void> {
  if (!running || waking) return;
  waking = true;
  try {
    while (running && inFlight < MAX_CONCURRENCY) {
      const job = await claimNextJob();
      if (!job) break;
      inFlight++;
      void processJob(job)
        .catch((err) => console.error('[outbox] job error:', err))
        .finally(() => {
          inFlight--;
          if (running) {
            setImmediate(() => {
              void pump();
            });
          }
        });
    }
  } catch (err) {
    console.error('[outbox] pump error:', err);
  } finally {
    waking = false;
  }
}

export async function startOutboundWorker(): Promise<void> {
  if (running) return;
  running = true;

  const sub = getSubscriber();
  await sub.subscribe(OUTBOX_WAKE_CHANNEL);
  sub.on('message', (channel) => {
    if (channel === OUTBOX_WAKE_CHANNEL && running) {
      void pump();
    }
  });

  pollTimer = setInterval(() => {
    void pump();
  }, POLL_INTERVAL_MS);
  pollTimer.unref();

  void pump();
}

export async function stopOutboundWorker(): Promise<void> {
  running = false;
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = undefined;
  }
  const deadline = Date.now() + 5000;
  while (inFlight > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
}
