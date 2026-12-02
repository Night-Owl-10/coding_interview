import { collections, getDb } from './db.js';
import { acquireLock, getRedis, releaseLock } from './redis.js';
import type { ConversationStatus, WorkspaceEventDoc } from './types.js';

export type WorkspaceEventInput =
  | {
      type: 'message.inbound';
      contact: string;
      message_id: string;
      text: string;
      occurred_at: string;
    }
  | {
      type: 'message.status';
      contact: string;
      client_ref: string;
      message_id?: string;
      status: string;
    }
  | {
      type: 'message.outbound';
      contact: string;
      client_ref: string;
      text: string;
      status: string;
      occurred_at: string;
    }
  | {
      type: 'conversation.assigned';
      contact: string;
      assignee: string | null;
    }
  | {
      type: 'conversation.updated';
      contact: string;
      conversation_status: ConversationStatus;
    }
  | {
      type: 'note.created';
      contact: string;
      note_id: string;
    };

export function wsChannel(workspace: string): string {
  return `ws:events:${workspace}`;
}

export async function emitWorkspaceEvent(workspace: string, input: WorkspaceEventInput): Promise<WorkspaceEventDoc> {
  const db = await getDb();
  const cols = collections(db);
  const redis = getRedis();
  const lockKey = `lock:ws_seq:${workspace}`;
  const token = await acquireLock(lockKey, 3000, 3000);

  try {
    const seqDoc = await cols.sequences.findOneAndUpdate(
      { _id: workspace },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: 'after' },
    );
    const seq = seqDoc?.seq ?? 1;
    const now = new Date();
    const doc: WorkspaceEventDoc = {
      workspace,
      seq,
      ...input,
      createdAt: now,
    };

    await cols.events.insertOne(doc);

    const frame = {
      seq: doc.seq,
      workspace: doc.workspace,
      type: doc.type,
      contact: doc.contact,
      ...(doc.message_id !== undefined ? { message_id: doc.message_id } : {}),
      ...(doc.client_ref !== undefined ? { client_ref: doc.client_ref } : {}),
      ...(doc.status !== undefined ? { status: doc.status } : {}),
      ...(doc.assignee !== undefined ? { assignee: doc.assignee } : {}),
      ...(doc.conversation_status !== undefined ? { conversation_status: doc.conversation_status } : {}),
      ...(doc.text !== undefined ? { text: doc.text } : {}),
      ...(doc.occurred_at !== undefined ? { occurred_at: doc.occurred_at } : {}),
      ...(doc.note_id !== undefined ? { note_id: doc.note_id } : {}),
    };

    await redis.publish(wsChannel(workspace), JSON.stringify(frame));
    return doc;
  } finally {
    if (token) {
      await releaseLock(lockKey, token);
    }
  }
}
