import { ObjectId } from 'mongodb';
import { collections, getDb } from '../db.js';
import { emitWorkspaceEvent } from '../events.js';
import type { PrivateNoteDoc, WorkspaceKeyEnvelopeDoc } from '../types.js';
import { ensureConversation } from './conversations.js';

export async function listPrivateNotes(workspace: string, contact: string): Promise<PrivateNoteDoc[]> {
  const db = await getDb();
  return collections(db)
    .notes.find({ workspace, contact })
    .sort({ createdAt: 1 })
    .toArray();
}

export async function createPrivateNote(params: {
  workspace: string;
  contact: string;
  authorSub: string;
  authorName: string;
  encrypted: boolean;
  alg: string;
  iv: string | null;
  ciphertext: string;
  keyVersion: number;
}): Promise<PrivateNoteDoc> {
  const db = await getDb();
  const cols = collections(db);
  const now = new Date();

  await ensureConversation(params.workspace, params.contact, now);

  const doc: PrivateNoteDoc = {
    _id: new ObjectId(),
    workspace: params.workspace,
    conversationId: `${params.workspace}:${params.contact}`,
    contact: params.contact,
    authorSub: params.authorSub,
    authorName: params.authorName,
    encrypted: params.encrypted,
    alg: params.alg,
    iv: params.iv,
    ciphertext: params.ciphertext,
    keyVersion: params.keyVersion,
    createdAt: now,
  };

  await cols.notes.insertOne(doc);

  await emitWorkspaceEvent(params.workspace, {
    type: 'note.created',
    contact: params.contact,
    note_id: String(doc._id),
  });

  return doc;
}

export async function upsertPublicKeyEnvelope(params: {
  workspace: string;
  sub: string;
  publicKeyJwk: Record<string, unknown>;
}): Promise<WorkspaceKeyEnvelopeDoc> {
  const db = await getDb();
  const cols = collections(db);
  const now = new Date();
  const id = `${params.workspace}:${params.sub}`;

  const doc = await cols.keyEnvelopes.findOneAndUpdate(
    { _id: id },
    {
      $set: {
        publicKeyJwk: params.publicKeyJwk,
        updatedAt: now,
      },
      $setOnInsert: {
        _id: id,
        workspace: params.workspace,
        sub: params.sub,
        wrappedWorkspaceKey: null,
        wrappedBySub: null,
        keyVersion: 1,
      },
    },
    { upsert: true, returnDocument: 'after' },
  );

  return doc!;
}

export async function listWorkspaceKeyEnvelopes(workspace: string): Promise<WorkspaceKeyEnvelopeDoc[]> {
  const db = await getDb();
  return collections(db).keyEnvelopes.find({ workspace }).toArray();
}

export async function setWrappedWorkspaceKey(params: {
  workspace: string;
  targetSub: string;
  wrappedWorkspaceKey: string;
  wrappedBySub: string;
  keyVersion: number;
}): Promise<boolean> {
  const db = await getDb();
  const res = await collections(db).keyEnvelopes.updateOne(
    { _id: `${params.workspace}:${params.targetSub}` },
    {
      $set: {
        wrappedWorkspaceKey: params.wrappedWorkspaceKey,
        wrappedBySub: params.wrappedBySub,
        keyVersion: params.keyVersion,
        updatedAt: new Date(),
      },
    },
  );
  return res.matchedCount > 0;
}
