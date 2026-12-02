import { MongoClient, type Collection, type Db } from 'mongodb';
import { config, KNOWN_WORKSPACES, WORKSPACE_META } from './config.js';
import type {
  AssignmentLogDoc,
  ConversationDoc,
  MessageDoc,
  OutboundJobDoc,
  PrivateNoteDoc,
  WebhookEventDoc,
  WorkspaceDoc,
  WorkspaceEventDoc,
  WorkspaceKeyEnvelopeDoc,
  WorkspaceSequenceDoc,
} from './types.js';

let client: MongoClient | undefined;
let initialized = false;

export async function getDb(): Promise<Db> {
  if (!client) {
    client = new MongoClient(config.mongoUrl, {
      maxPoolSize: 30,
      serverSelectionTimeoutMS: 5000,
    });
    await client.connect();
  }
  return client.db();
}

export async function closeDb(): Promise<void> {
  if (client) {
    await client.close();
    client = undefined;
    initialized = false;
  }
}

export function collections(db: Db) {
  return {
    workspaces: db.collection<WorkspaceDoc>('workspaces'),
    conversations: db.collection<ConversationDoc>('conversations'),
    messages: db.collection<MessageDoc>('messages'),
    webhookEvents: db.collection<WebhookEventDoc>('webhook_events'),
    outboundJobs: db.collection<OutboundJobDoc>('outbound_jobs'),
    assignments: db.collection<AssignmentLogDoc>('conversation_assignments'),
    notes: db.collection<PrivateNoteDoc>('private_notes'),
    keyEnvelopes: db.collection<WorkspaceKeyEnvelopeDoc>('workspace_key_envelopes'),
    sequences: db.collection<WorkspaceSequenceDoc>('workspace_sequences'),
    events: db.collection<WorkspaceEventDoc>('workspace_events'),
    users: db.collection<{ _id: string; name: string; email: string; workspaces: unknown[]; updatedAt: Date }>('users'),
  };
}

export type Collections = ReturnType<typeof collections>;

export async function seedWorkspaces(db: Db): Promise<void> {
  const cols = collections(db);
  const now = new Date();
  for (const id of KNOWN_WORKSPACES) {
    await cols.workspaces.updateOne(
      { _id: id },
      { $setOnInsert: { _id: id, name: WORKSPACE_META[id].name, createdAt: now } },
      { upsert: true },
    );
    await cols.sequences.updateOne(
      { _id: id },
      { $setOnInsert: { _id: id, seq: 0 } },
      { upsert: true },
    );
  }
}

export async function initDb(): Promise<Db> {
  const db = await getDb();
  if (initialized) return db;

  const cols = collections(db);

  await Promise.all([
    cols.conversations.createIndex({ workspace: 1, contact: 1 }, { unique: true }),
    cols.conversations.createIndex({ workspace: 1, lastMessageAt: -1, _id: -1 }),
    cols.conversations.createIndex({ workspace: 1, status: 1, lastMessageAt: -1 }),

    cols.messages.createIndex(
      { workspace: 1, pigeonMessageId: 1 },
      {
        unique: true,
        partialFilterExpression: { direction: 'inbound', pigeonMessageId: { $type: 'string' } },
      },
    ),
    cols.messages.createIndex(
      { workspace: 1, clientRef: 1 },
      {
        unique: true,
        partialFilterExpression: { clientRef: { $type: 'string' } },
      },
    ),
    cols.messages.createIndex({ workspace: 1, contact: 1, direction: 1, occurredAt: 1, pigeonMessageId: 1 }),
    cols.messages.createIndex({ workspace: 1, contact: 1, occurredAt: 1, createdAt: 1 }),

    cols.webhookEvents.createIndex({ workspace: 1, processedAt: -1 }),

    cols.outboundJobs.createIndex({ status: 1, nextAttemptAt: 1 }),
    cols.outboundJobs.createIndex({ status: 1, lockedUntil: 1 }),
    cols.outboundJobs.createIndex({ workspace: 1, clientRef: 1 }, { unique: true }),

    cols.assignments.createIndex({ workspace: 1, contact: 1, createdAt: -1 }),

    cols.notes.createIndex({ workspace: 1, contact: 1, createdAt: 1 }),
    cols.keyEnvelopes.createIndex({ workspace: 1, sub: 1 }, { unique: true }),

    cols.events.createIndex({ workspace: 1, seq: 1 }, { unique: true }),
  ]);

  await seedWorkspaces(db);
  initialized = true;
  return db;
}
