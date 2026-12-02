import { isKnownWorkspace, KNOWN_WORKSPACES } from '../config.js';
import { collections, getDb } from '../db.js';
import { emitWorkspaceEvent } from '../events.js';
import { getRedis } from '../redis.js';
import {
  OUTBOUND_STATUS_RANK,
  type ConversationDoc,
  type ConversationStatus,
  type MessageDoc,
} from '../types.js';

export const OUTBOX_WAKE_CHANNEL = 'outbox:wake';

function isDupKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;
}

export async function ensureConversation(
  workspace: string,
  contact: string,
  now: Date,
  initialPreview?: { text: string; direction: 'inbound' | 'outbound' },
): Promise<void> {
  const db = await getDb();
  const cols = collections(db);
  try {
    await cols.conversations.updateOne(
      { workspace, contact },
      {
        $setOnInsert: {
          _id: `${workspace}:${contact}`,
          workspace,
          contact,
          status: 'open',
          assignee: null,
          assignedAt: null,
          lastMessageAt: now,
          lastMessagePreview: initialPreview?.text || '',
          lastMessageDirection: initialPreview?.direction || null,
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true },
    );
  } catch (err) {
    if (!isDupKeyError(err)) throw err;
  }
}

export async function recordInboundMessage(params: {
  workspace: string;
  contact: string;
  messageId: string;
  text: string;
  occurredAt: Date;
}): Promise<{ inserted: boolean }> {
  const { workspace, contact, messageId, text, occurredAt } = params;
  const db = await getDb();
  const cols = collections(db);
  const now = new Date();

  await ensureConversation(workspace, contact, occurredAt, { text, direction: 'inbound' });

  try {
    await cols.messages.insertOne({
      workspace,
      conversationId: `${workspace}:${contact}`,
      contact,
      direction: 'inbound',
      text,
      occurredAt,
      pigeonMessageId: messageId,
      clientRef: null,
      status: 'received',
      statusRank: 2,
      senderSub: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    });
  } catch (err) {
    if (isDupKeyError(err)) {
      return { inserted: false };
    }
    throw err;
  }

  await cols.conversations.updateOne(
    { workspace, contact },
    {
      $max: { lastMessageAt: occurredAt },
      $set: { status: 'open', updatedAt: now },
    },
  );
  await cols.conversations.updateOne(
    { workspace, contact, lastMessageAt: { $lte: occurredAt } },
    { $set: { lastMessagePreview: text, lastMessageDirection: 'inbound' } },
  );

  await emitWorkspaceEvent(workspace, {
    type: 'message.inbound',
    contact,
    message_id: messageId,
    text,
    occurred_at: occurredAt.toISOString(),
  });

  return { inserted: true };
}

export async function enqueueOutboundReply(params: {
  workspace: string;
  contact: string;
  text: string;
  clientRef: string;
  senderSub: string | null;
}): Promise<{ status: string; clientRef: string; duplicate: boolean }> {
  const { workspace, contact, text, clientRef, senderSub } = params;
  const db = await getDb();
  const cols = collections(db);
  const now = new Date();

  await ensureConversation(workspace, contact, now, { text, direction: 'outbound' });

  let wasInserted = false;
  try {
    await cols.messages.insertOne({
      workspace,
      conversationId: `${workspace}:${contact}`,
      contact,
      direction: 'outbound',
      text,
      occurredAt: now,
      pigeonMessageId: null,
      clientRef,
      status: 'queued',
      statusRank: OUTBOUND_STATUS_RANK.queued,
      senderSub,
      error: null,
      createdAt: now,
      updatedAt: now,
    });
    wasInserted = true;
  } catch (err) {
    if (!isDupKeyError(err)) throw err;
  }

  const jobId = `${workspace}:${clientRef}`;
  try {
    await cols.outboundJobs.updateOne(
      { _id: jobId },
      {
        $setOnInsert: {
          _id: jobId,
          workspace,
          contact,
          text,
          clientRef,
          idempotencyKey: jobId,
          status: 'pending',
          attempts: 0,
          nextAttemptAt: now,
          lockedUntil: null,
          lockedBy: null,
          pigeonMessageId: null,
          lastError: null,
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true },
    );
  } catch (err) {
    if (!isDupKeyError(err)) throw err;
  }

  if (wasInserted) {
    await cols.conversations.updateOne(
      { workspace, contact },
      {
        $max: { lastMessageAt: now },
        $set: { updatedAt: now },
      },
    );
    await cols.conversations.updateOne(
      { workspace, contact, lastMessageAt: { $lte: now } },
      { $set: { lastMessagePreview: text, lastMessageDirection: 'outbound' } },
    );

    await emitWorkspaceEvent(workspace, {
      type: 'message.outbound',
      contact,
      client_ref: clientRef,
      text,
      status: 'queued',
      occurred_at: now.toISOString(),
    });
  }

  await getRedis().publish(OUTBOX_WAKE_CHANNEL, workspace).catch(() => {});

  const existing = wasInserted
    ? null
    : await cols.messages.findOne({ workspace, clientRef }, { projection: { status: 1 } });

  return {
    status: existing?.status ?? 'queued',
    clientRef,
    duplicate: !wasInserted,
  };
}

export async function applyMessageStatus(params: {
  workspace: string;
  clientRef?: string;
  pigeonMessageId?: string;
  status: string;
}): Promise<{ found: boolean; updated: boolean }> {
  const { workspace, clientRef, pigeonMessageId, status } = params;
  const newRank = OUTBOUND_STATUS_RANK[status];
  if (newRank === undefined) {
    return { found: false, updated: false };
  }

  const db = await getDb();
  const cols = collections(db);
  const now = new Date();

  const existing = clientRef
    ? await cols.messages.findOne({ workspace, clientRef })
    : pigeonMessageId
      ? await cols.messages.findOne({ workspace, direction: 'outbound', pigeonMessageId })
      : null;

  if (!existing) {
    return { found: false, updated: false };
  }

  const updated = await cols.messages.findOneAndUpdate(
    { _id: existing._id, statusRank: { $lt: newRank } },
    {
      $set: {
        status: status as MessageDoc['status'],
        statusRank: newRank,
        ...(pigeonMessageId ? { pigeonMessageId } : {}),
        updatedAt: now,
      },
    },
    { returnDocument: 'after' },
  );

  // If Pigeon already sent a status webhook, the send succeeded at Pigeon; mark outbox job done.
  if (existing.clientRef && newRank >= 1) {
    await cols.outboundJobs.updateOne(
      { _id: `${workspace}:${existing.clientRef}`, status: { $in: ['pending', 'processing'] } },
      {
        $set: {
          status: 'done',
          lockedUntil: null,
          lockedBy: null,
          ...(pigeonMessageId ? { pigeonMessageId } : {}),
          updatedAt: now,
        },
      },
    );
  }

  if (updated && updated.clientRef) {
    await emitWorkspaceEvent(workspace, {
      type: 'message.status',
      contact: updated.contact,
      client_ref: updated.clientRef,
      ...(updated.pigeonMessageId ? { message_id: updated.pigeonMessageId } : {}),
      status: updated.status,
    });
    return { found: true, updated: true };
  }

  return { found: true, updated: false };
}

export async function claimConversation(params: {
  workspace: string;
  contact: string;
  agent: string;
  actor?: string;
  force?: boolean;
}): Promise<{ ok: true; assignee: string } | { ok: false; conflict: true }> {
  const { workspace, contact, agent, actor = agent, force = false } = params;
  const db = await getDb();
  const cols = collections(db);
  const now = new Date();

  await ensureConversation(workspace, contact, now);

  const filter = force
    ? { workspace, contact }
    : { workspace, contact, $or: [{ assignee: null }, { assignee: agent }] };

  const before = await cols.conversations.findOneAndUpdate(
    filter,
    {
      $set: {
        assignee: agent,
        assignedAt: now,
        updatedAt: now,
      },
    },
    { returnDocument: 'before' },
  );

  if (!before) {
    return { ok: false, conflict: true };
  }

  if (before.assignee !== agent) {
    await cols.assignments.insertOne({
      workspace,
      conversationId: before._id,
      contact,
      action: before.assignee ? 'reassign' : 'claim',
      agent,
      previousAgent: before.assignee,
      actor,
      createdAt: now,
    });

    await emitWorkspaceEvent(workspace, {
      type: 'conversation.assigned',
      contact,
      assignee: agent,
    });
  }

  return { ok: true, assignee: agent };
}

export async function releaseConversation(params: {
  workspace: string;
  contact: string;
  actorSub: string;
  isAdmin: boolean;
}): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const { workspace, contact, actorSub, isAdmin } = params;
  const db = await getDb();
  const cols = collections(db);
  const now = new Date();

  const filter = isAdmin
    ? { workspace, contact }
    : { workspace, contact, $or: [{ assignee: actorSub }, { assignee: null }] };

  const before = await cols.conversations.findOneAndUpdate(
    filter,
    { $set: { assignee: null, assignedAt: null, updatedAt: now } },
    { returnDocument: 'before' },
  );

  if (!before) {
    const exists = await cols.conversations.findOne({ workspace, contact }, { projection: { _id: 1 } });
    if (!exists) return { ok: false, status: 404, error: 'conversation_not_found' };
    return { ok: false, status: 403, error: 'assigned_to_another_agent' };
  }

  if (before.assignee !== null) {
    await cols.assignments.insertOne({
      workspace,
      conversationId: before._id,
      contact,
      action: 'release',
      agent: null,
      previousAgent: before.assignee,
      actor: actorSub,
      createdAt: now,
    });

    await emitWorkspaceEvent(workspace, {
      type: 'conversation.assigned',
      contact,
      assignee: null,
    });
  }

  return { ok: true };
}

export async function setConversationStatus(params: {
  workspace: string;
  contact: string;
  status: ConversationStatus;
}): Promise<{ ok: true; status: ConversationStatus } | { ok: false; status: number; error: string }> {
  const { workspace, contact, status } = params;
  const db = await getDb();
  const cols = collections(db);
  const now = new Date();

  const before = await cols.conversations.findOneAndUpdate(
    { workspace, contact },
    { $set: { status, updatedAt: now } },
    { returnDocument: 'before' },
  );

  if (!before) {
    return { ok: false, status: 404, error: 'conversation_not_found' };
  }

  if (before.status !== status) {
    await emitWorkspaceEvent(workspace, {
      type: 'conversation.updated',
      contact,
      conversation_status: status,
    });
  }

  return { ok: true, status };
}

export async function listConversations(params: {
  workspace: string;
  limit?: number;
  cursor?: string | null;
  status?: ConversationStatus | 'all';
  assignee?: string | 'unassigned' | 'all';
}): Promise<{ items: ConversationDoc[]; nextCursor: string | null }> {
  const { workspace, limit = 25, cursor, status = 'all', assignee = 'all' } = params;
  const cappedLimit = Math.max(1, Math.min(100, limit));
  const db = await getDb();
  const cols = collections(db);

  const filter: Record<string, unknown> = { workspace };
  if (status === 'open' || status === 'closed') {
    filter.status = status;
  }
  if (assignee === 'unassigned') {
    filter.assignee = null;
  } else if (assignee && assignee !== 'all') {
    filter.assignee = assignee;
  }

  if (cursor) {
    const sep = cursor.indexOf('|');
    if (sep > 0) {
      const ts = Number(cursor.slice(0, sep));
      const id = cursor.slice(sep + 1);
      if (Number.isFinite(ts) && id) {
        const cursorDate = new Date(ts);
        filter.$or = [
          { lastMessageAt: { $lt: cursorDate } },
          { lastMessageAt: cursorDate, _id: { $lt: id } },
        ];
      }
    }
  }

  const rows = await cols.conversations
    .find(filter)
    .sort({ lastMessageAt: -1, _id: -1 })
    .limit(cappedLimit + 1)
    .toArray();

  const hasMore = rows.length > cappedLimit;
  const items = hasMore ? rows.slice(0, cappedLimit) : rows;
  const last = items[items.length - 1];
  const nextCursor = hasMore && last ? `${last.lastMessageAt.getTime()}|${last._id}` : null;

  return { items, nextCursor };
}

export async function getConversationMessages(workspace: string, contact: string): Promise<{
  conversation: ConversationDoc | null;
  messages: MessageDoc[];
}> {
  const db = await getDb();
  const cols = collections(db);
  const conversation = await cols.conversations.findOne({ workspace, contact });
  if (!conversation) return { conversation: null, messages: [] };

  const messages = await cols.messages
    .find({ workspace, contact })
    .sort({ occurredAt: 1, pigeonMessageId: 1, createdAt: 1 })
    .toArray();

  return { conversation, messages };
}

export async function buildGraderSnapshot() {
  const db = await getDb();
  const cols = collections(db);

  const [convs, inboundMsgs, outboundMsgs] = await Promise.all([
    cols.conversations.find({}).toArray(),
    cols.messages
      .find({ direction: 'inbound' })
      .sort({ occurredAt: 1, pigeonMessageId: 1 })
      .toArray(),
    cols.messages.find({ direction: 'outbound' }).toArray(),
  ]);

  const workspaces: Record<
    string,
    {
      contacts: Record<string, { inbound: string[]; assignee: string | null }>;
      outbound: Record<string, string>;
    }
  > = {};

  for (const ws of KNOWN_WORKSPACES) {
    workspaces[ws] = { contacts: {}, outbound: {} };
  }

  for (const c of convs) {
    if (!isKnownWorkspace(c.workspace)) continue;
    workspaces[c.workspace].contacts[c.contact] = {
      inbound: [],
      assignee: c.assignee ?? null,
    };
  }

  for (const m of inboundMsgs) {
    if (!isKnownWorkspace(m.workspace) || !m.pigeonMessageId) continue;
    const wsObj = workspaces[m.workspace];
    if (!wsObj.contacts[m.contact]) {
      wsObj.contacts[m.contact] = { inbound: [], assignee: null };
    }
    wsObj.contacts[m.contact].inbound.push(m.pigeonMessageId);
  }

  for (const m of outboundMsgs) {
    if (!isKnownWorkspace(m.workspace) || !m.clientRef) continue;
    workspaces[m.workspace].outbound[m.clientRef] = m.status;
  }

  return { workspaces };
}
