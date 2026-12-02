import type { Conversation, KeyEnvelope, Message, PrivateNote, UserMe, WorkspaceAgent } from './types';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    headers: {
      'content-type': 'application/json',
      ...(init?.headers || {}),
    },
    ...init,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    const err = new Error(body.error || `HTTP ${res.status}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return res.json() as Promise<T>;
}

export const api = {
  getMe: () => request<UserMe>('/api/me'),
  logout: () => request<{ ok: boolean }>('/auth/logout', { method: 'POST' }),

  listConversations: (params: {
    workspace: string;
    cursor?: string | null;
    status?: string;
    assignee?: string;
    limit?: number;
  }) => {
    const qs = new URLSearchParams({ workspace: params.workspace });
    if (params.cursor) qs.set('cursor', params.cursor);
    if (params.status && params.status !== 'all') qs.set('status', params.status);
    if (params.assignee && params.assignee !== 'all') qs.set('assignee', params.assignee);
    if (params.limit) qs.set('limit', String(params.limit));
    return request<{ items: Conversation[]; nextCursor: string | null }>(`/api/conversations?${qs.toString()}`);
  },

  getConversation: (workspace: string, contact: string) =>
    request<{ conversation: Conversation; messages: Message[] }>(
      `/api/conversations/${encodeURIComponent(contact)}?workspace=${encodeURIComponent(workspace)}`,
    ),

  sendReply: (workspace: string, contact: string, text: string, clientRef: string) =>
    request<{ ok: boolean; client_ref: string; status: string }>(
      `/api/conversations/${encodeURIComponent(contact)}/messages?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ workspace, text, client_ref: clientRef }),
      },
    ),

  claimConversation: (workspace: string, contact: string, assignee?: string) =>
    request<{ ok: boolean; assignee: string }>(
      `/api/conversations/${encodeURIComponent(contact)}/claim?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ workspace, ...(assignee ? { assignee } : {}) }),
      },
    ),

  releaseConversation: (workspace: string, contact: string) =>
    request<{ ok: boolean; assignee: null }>(
      `/api/conversations/${encodeURIComponent(contact)}/release?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ workspace }),
      },
    ),

  setStatus: (workspace: string, contact: string, status: 'open' | 'closed') =>
    request<{ ok: boolean; status: 'open' | 'closed' }>(
      `/api/conversations/${encodeURIComponent(contact)}/status?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ workspace, status }),
      },
    ),

  listNotes: (workspace: string, contact: string) =>
    request<{ items: PrivateNote[] }>(
      `/api/conversations/${encodeURIComponent(contact)}/notes?workspace=${encodeURIComponent(workspace)}`,
    ),

  createNote: (
    workspace: string,
    contact: string,
    payload: { encrypted: boolean; alg: string; iv: string | null; ciphertext: string; keyVersion: number },
  ) =>
    request<{ note: PrivateNote }>(
      `/api/conversations/${encodeURIComponent(contact)}/notes?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ workspace, ...payload }),
      },
    ),

  listKeyEnvelopes: (workspace: string) =>
    request<{ items: KeyEnvelope[] }>(`/api/e2ee/keys?workspace=${encodeURIComponent(workspace)}`),

  registerPublicKey: (workspace: string, publicKeyJwk: JsonWebKey) =>
    request<{ envelope: KeyEnvelope }>(`/api/e2ee/keys?workspace=${encodeURIComponent(workspace)}`, {
      method: 'POST',
      body: JSON.stringify({ workspace, publicKeyJwk }),
    }),

  storeWrappedKey: (workspace: string, targetSub: string, wrappedWorkspaceKey: string, keyVersion: number) =>
    request<{ ok: boolean }>(`/api/e2ee/wrap?workspace=${encodeURIComponent(workspace)}`, {
      method: 'POST',
      body: JSON.stringify({ workspace, targetSub, wrappedWorkspaceKey, keyVersion }),
    }),

  searchMessages: (workspace: string, q: string) =>
    request<{ items: Message[] }>(
      `/api/search?workspace=${encodeURIComponent(workspace)}&q=${encodeURIComponent(q)}`,
    ),

  listAgents: (workspace: string) =>
    request<{ items: WorkspaceAgent[] }>(`/api/agents?workspace=${encodeURIComponent(workspace)}`),
};
