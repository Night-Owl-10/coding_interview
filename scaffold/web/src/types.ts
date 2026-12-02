export interface WorkspaceMembership {
  id: string;
  role: 'admin' | 'agent';
}

export interface UserMe {
  sub: string;
  name: string;
  email: string;
  workspaces: WorkspaceMembership[];
}

export interface Conversation {
  _id: string;
  workspace: string;
  contact: string;
  status: 'open' | 'closed';
  assignee: string | null;
  assignedAt: string | null;
  lastMessageAt: string;
  lastMessagePreview: string;
  lastMessageDirection: 'inbound' | 'outbound' | null;
}

export interface Message {
  _id?: string;
  workspace: string;
  contact: string;
  direction: 'inbound' | 'outbound';
  text: string;
  occurredAt: string;
  pigeonMessageId: string | null;
  clientRef: string | null;
  status: 'received' | 'queued' | 'sent' | 'delivered' | 'failed';
  senderSub: string | null;
  error?: string | null;
}

export interface PrivateNote {
  _id: string;
  workspace: string;
  contact: string;
  authorSub: string;
  authorName: string;
  encrypted: boolean;
  alg: string;
  iv: string | null;
  ciphertext: string;
  keyVersion: number;
  createdAt: string;
}

export interface KeyEnvelope {
  _id: string;
  workspace: string;
  sub: string;
  publicKeyJwk: JsonWebKey;
  wrappedWorkspaceKey: string | null;
  wrappedBySub: string | null;
  keyVersion: number;
}

export interface WorkspaceAgent {
  _id: string;
  name: string;
  email: string;
}

export interface WsEventFrame {
  seq: number;
  workspace: string;
  type:
    | 'message.inbound'
    | 'message.outbound'
    | 'message.status'
    | 'conversation.assigned'
    | 'conversation.updated'
    | 'note.created';
  contact: string;
  message_id?: string;
  client_ref?: string;
  status?: Message['status'];
  assignee?: string | null;
  conversation_status?: 'open' | 'closed';
  text?: string;
  occurred_at?: string;
  note_id?: string;
}
