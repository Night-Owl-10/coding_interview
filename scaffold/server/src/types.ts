import type { ObjectId } from 'mongodb';

export type WorkspaceRole = 'admin' | 'agent';

export interface WorkspaceMembership {
  id: string;
  role: WorkspaceRole;
}

export interface SessionUser {
  sub: string;
  name: string;
  email: string;
  workspaces: WorkspaceMembership[];
}

export interface SessionRecord extends SessionUser {
  sid: string;
  createdAt: number;
  expiresAt: number;
}

export interface WorkspaceDoc {
  _id: string;
  name: string;
  createdAt: Date;
}

export type ConversationStatus = 'open' | 'closed';

export interface ConversationDoc {
  _id: string; // `${workspace}:${contact}`
  workspace: string;
  contact: string;
  status: ConversationStatus;
  assignee: string | null;
  assignedAt: Date | null;
  lastMessageAt: Date;
  lastMessagePreview: string;
  lastMessageDirection: 'inbound' | 'outbound' | null;
  createdAt: Date;
  updatedAt: Date;
}

export type MessageDirection = 'inbound' | 'outbound';
export type MessageStatus = 'received' | 'queued' | 'sent' | 'delivered' | 'failed';

export const OUTBOUND_STATUS_RANK: Record<string, number> = {
  queued: 0,
  sent: 1,
  delivered: 2,
  failed: 2,
};

export interface MessageDoc {
  _id?: ObjectId;
  workspace: string;
  conversationId: string;
  contact: string;
  direction: MessageDirection;
  text: string;
  occurredAt: Date;
  pigeonMessageId: string | null;
  clientRef: string | null;
  status: MessageStatus;
  statusRank: number;
  senderSub: string | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface WebhookEventDoc {
  _id: string; // `${provider}:${eventId}`
  provider: 'pigeon' | 'paybox';
  eventId: string;
  type: string;
  workspace: string;
  occurredAt: Date;
  processedAt: Date;
}

export type OutboundJobStatus = 'pending' | 'processing' | 'done' | 'failed';

export interface OutboundJobDoc {
  _id: string; // `${workspace}:${clientRef}`
  workspace: string;
  contact: string;
  text: string;
  clientRef: string;
  idempotencyKey: string;
  status: OutboundJobStatus;
  attempts: number;
  nextAttemptAt: Date;
  lockedUntil: Date | null;
  lockedBy: string | null;
  pigeonMessageId: string | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AssignmentLogDoc {
  workspace: string;
  conversationId: string;
  contact: string;
  action: 'claim' | 'release' | 'reassign';
  agent: string | null;
  previousAgent: string | null;
  actor: string;
  createdAt: Date;
}

export interface PrivateNoteDoc {
  _id?: ObjectId;
  workspace: string;
  conversationId: string;
  contact: string;
  authorSub: string;
  authorName: string;
  encrypted: boolean;
  alg: string;
  iv: string | null;
  ciphertext: string;
  keyVersion: number;
  createdAt: Date;
}

export interface WorkspaceKeyEnvelopeDoc {
  _id: string; // `${workspace}:${sub}`
  workspace: string;
  sub: string;
  publicKeyJwk: Record<string, unknown>;
  wrappedWorkspaceKey: string | null;
  wrappedBySub: string | null;
  keyVersion: number;
  updatedAt: Date;
}

export interface WorkspaceSequenceDoc {
  _id: string; // workspace
  seq: number;
}

export interface WorkspaceEventDoc {
  workspace: string;
  seq: number;
  type: string;
  contact: string;
  message_id?: string;
  client_ref?: string;
  status?: string;
  assignee?: string | null;
  conversation_status?: ConversationStatus;
  text?: string;
  occurred_at?: string;
  note_id?: string;
  createdAt: Date;
}
