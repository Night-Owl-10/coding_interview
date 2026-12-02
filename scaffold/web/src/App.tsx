import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import {
  decryptNote,
  deriveWorkspaceKeyFromPassphrase,
  encryptNote,
  exportWorkspaceKeyB64,
  generateWorkspaceNoteKey,
  getOrCreateIdentityKeyPair,
  importWorkspaceKeyB64,
  loadLocalWorkspaceKeyB64,
  saveLocalWorkspaceKeyB64,
  unwrapWorkspaceKeyFromPeer,
  wrapWorkspaceKeyForPeer,
} from './crypto/e2ee';
import type {
  Conversation,
  KeyEnvelope,
  Message,
  PrivateNote,
  UserMe,
  WorkspaceAgent,
  WsEventFrame,
} from './types';

function formatTime(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function App() {
  const [user, setUser] = useState<UserMe | null | undefined>(undefined);
  const [workspace, setWorkspace] = useState<string>('');
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'all' | 'open' | 'closed'>('all');
  const [assigneeFilter, setAssigneeFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Message[] | null>(null);

  const [selectedContact, setSelectedContact] = useState<string | null>(null);
  const [activeConversation, setActiveConversation] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [loadingThread, setLoadingThread] = useState(false);
  const [composerText, setComposerText] = useState('');
  const [sending, setSending] = useState(false);

  const [agents, setAgents] = useState<WorkspaceAgent[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // WebSocket state
  const [wsState, setWsState] = useState<'disconnected' | 'live' | 'reconnecting'>('disconnected');
  const [lastSeq, setLastSeq] = useState<number>(0);
  const lastSeqRef = useRef<number>(0);

  // New Outbound Modal
  const [showNewModal, setShowNewModal] = useState(false);
  const [newContact, setNewContact] = useState('');
  const [newMessageText, setNewMessageText] = useState('');

  // Private Notes + E2EE
  const [notes, setNotes] = useState<PrivateNote[]>([]);
  const [decryptedNotes, setDecryptedNotes] = useState<Record<string, string>>({});
  const [noteInput, setNoteInput] = useState('');
  const [wsNoteKey, setWsNoteKey] = useState<CryptoKey | null>(null);
  const [envelopes, setEnvelopes] = useState<KeyEnvelope[]>([]);
  const [passphraseInput, setPassphraseInput] = useState('');
  const [e2eeStatus, setE2eeStatus] = useState<string>('');

  const selectedContactRef = useRef<string | null>(null);
  selectedContactRef.current = selectedContact;

  // Load current user
  useEffect(() => {
    api
      .getMe()
      .then((me) => {
        setUser(me);
        if (me.workspaces.length > 0) {
          setWorkspace((prev) =>
            prev && me.workspaces.some((w) => w.id === prev) ? prev : me.workspaces[0].id,
          );
        }
      })
      .catch((err) => {
        if (err?.status === 401) {
          setUser(null);
        } else {
          setErrorMsg(`Failed to load profile: ${err?.message || 'unknown error'}`);
          setUser(null);
        }
      });
  }, []);

  const currentRole = useMemo(() => {
    if (!user || !workspace) return 'agent';
    return user.workspaces.find((w) => w.id === workspace)?.role || 'agent';
  }, [user, workspace]);

  const loadConversations = useCallback(
    async (append = false, cursorOverride?: string | null) => {
      if (!workspace) return;
      setLoadingList(true);
      try {
        const res = await api.listConversations({
          workspace,
          cursor: append ? cursorOverride : null,
          status: statusFilter,
          assignee: assigneeFilter,
          limit: 25,
        });
        setConversations((prev) => (append ? [...prev, ...res.items] : res.items));
        setNextCursor(res.nextCursor);
      } catch (err) {
        setErrorMsg((err as Error).message);
      } finally {
        setLoadingList(false);
      }
    },
    [workspace, statusFilter, assigneeFilter],
  );

  const loadThread = useCallback(
    async (contact: string) => {
      if (!workspace) return;
      setLoadingThread(true);
      try {
        const [convRes, notesRes] = await Promise.all([
          api.getConversation(workspace, contact),
          api.listNotes(workspace, contact),
        ]);
        setActiveConversation(convRes.conversation);
        setMessages(convRes.messages);
        setNotes(notesRes.items);
      } catch (err) {
        setErrorMsg((err as Error).message);
      } finally {
        setLoadingThread(false);
      }
    },
    [workspace],
  );

  // Reset state when workspace changes
  useEffect(() => {
    if (!workspace || !user) return;
    setSelectedContact(null);
    setActiveConversation(null);
    setMessages([]);
    setNotes([]);
    setSearchResults(null);
    setSearchQuery('');
    lastSeqRef.current = 0;
    setLastSeq(0);

    void loadConversations(false);
    void api
      .listAgents(workspace)
      .then((r) => setAgents(r.items))
      .catch(() => {});
  }, [workspace, user, loadConversations]);

  // Reload selected conversation
  useEffect(() => {
    if (selectedContact && workspace) {
      void loadThread(selectedContact);
    }
  }, [selectedContact, workspace, loadThread]);

  // E2EE key setup & auto-unwrap per workspace
  const syncE2eeKeys = useCallback(async () => {
    if (!user || !workspace) return;
    try {
      const { publicKeyJwk, privateKey } = await getOrCreateIdentityKeyPair(user.sub, workspace);
      await api.registerPublicKey(workspace, publicKeyJwk);
      const { items } = await api.listKeyEnvelopes(workspace);
      setEnvelopes(items);

      const localB64 = loadLocalWorkspaceKeyB64(workspace);
      if (localB64) {
        const key = await importWorkspaceKeyB64(localB64);
        setWsNoteKey(key);
        setE2eeStatus('Unlocked (local device key)');
        return;
      }

      const myEnv = items.find((e) => e.sub === user.sub);
      if (myEnv?.wrappedWorkspaceKey && myEnv.wrappedBySub) {
        const senderEnv = items.find((e) => e.sub === myEnv.wrappedBySub);
        if (senderEnv?.publicKeyJwk) {
          const { key, rawB64 } = await unwrapWorkspaceKeyFromPeer({
            workspace,
            wrappedPayload: myEnv.wrappedWorkspaceKey,
            myPrivateKey: privateKey,
            senderPublicKeyJwk: senderEnv.publicKeyJwk,
          });
          saveLocalWorkspaceKeyB64(workspace, rawB64);
          setWsNoteKey(key);
          setE2eeStatus('Unlocked via peer key envelope');
          return;
        }
      }

      setWsNoteKey(null);
      setE2eeStatus('Locked — initialize key or enter workspace passphrase');
    } catch (err) {
      setE2eeStatus(`Key sync warning: ${(err as Error).message}`);
    }
  }, [user, workspace]);

  useEffect(() => {
    void syncE2eeKeys();
  }, [syncE2eeKeys]);

  // Decrypt notes whenever notes or wsNoteKey change
  useEffect(() => {
    let cancelled = false;
    async function runDecrypt() {
      if (!wsNoteKey) {
        setDecryptedNotes({});
        return;
      }
      const next: Record<string, string> = {};
      for (const n of notes) {
        if (!n.encrypted || !n.iv) {
          next[n._id] = n.ciphertext;
          continue;
        }
        try {
          next[n._id] = await decryptNote({
            workspace: n.workspace,
            contact: n.contact,
            authorSub: n.authorSub,
            iv: n.iv,
            ciphertext: n.ciphertext,
            workspaceKey: wsNoteKey,
          });
        } catch {
          next[n._id] = '[Unable to decrypt with current workspace key]';
        }
      }
      if (!cancelled) setDecryptedNotes(next);
    }
    void runDecrypt();
    return () => {
      cancelled = true;
    };
  }, [notes, wsNoteKey]);

  // WebSocket live connection + replay on reconnect
  useEffect(() => {
    if (!user || !workspace) return;
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const connect = () => {
      if (closed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const afterPart = lastSeqRef.current > 0 ? `&after=${lastSeqRef.current}` : '';
      const url = `${proto}//${window.location.host}/ws?workspace=${encodeURIComponent(workspace)}${afterPart}`;
      ws = new WebSocket(url);

      ws.onopen = () => {
        attempt = 0;
        setWsState('live');
      };

      ws.onmessage = (ev) => {
        try {
          const frame = JSON.parse(String(ev.data)) as WsEventFrame;
          if (typeof frame.seq !== 'number') return;
          if (frame.seq > lastSeqRef.current) {
            lastSeqRef.current = frame.seq;
            setLastSeq(frame.seq);
          }

          if (frame.type === 'message.inbound') {
            void loadConversations(false);
            if (selectedContactRef.current === frame.contact) {
              setMessages((prev) => {
                if (prev.some((m) => m.pigeonMessageId && m.pigeonMessageId === frame.message_id)) {
                  return prev;
                }
                return [
                  ...prev,
                  {
                    workspace,
                    contact: frame.contact,
                    direction: 'inbound',
                    text: frame.text || '',
                    occurredAt: frame.occurred_at || new Date().toISOString(),
                    pigeonMessageId: frame.message_id || null,
                    clientRef: null,
                    status: 'received',
                    senderSub: null,
                  },
                ];
              });
            }
          } else if (frame.type === 'message.outbound') {
            void loadConversations(false);
            if (selectedContactRef.current === frame.contact) {
              setMessages((prev) => {
                if (prev.some((m) => m.clientRef && m.clientRef === frame.client_ref)) {
                  return prev;
                }
                return [
                  ...prev,
                  {
                    workspace,
                    contact: frame.contact,
                    direction: 'outbound',
                    text: frame.text || '',
                    occurredAt: frame.occurred_at || new Date().toISOString(),
                    pigeonMessageId: null,
                    clientRef: frame.client_ref || null,
                    status: frame.status || 'queued',
                    senderSub: null,
                  },
                ];
              });
            }
          } else if (frame.type === 'message.status') {
            if (selectedContactRef.current === frame.contact && frame.client_ref && frame.status) {
              setMessages((prev) =>
                prev.map((m) =>
                  m.clientRef === frame.client_ref
                    ? { ...m, status: frame.status!, pigeonMessageId: frame.message_id || m.pigeonMessageId }
                    : m,
                ),
              );
            }
          } else if (frame.type === 'conversation.assigned') {
            setConversations((prev) =>
              prev.map((c) => (c.contact === frame.contact ? { ...c, assignee: frame.assignee ?? null } : c)),
            );
            if (selectedContactRef.current === frame.contact) {
              setActiveConversation((prev) => (prev ? { ...prev, assignee: frame.assignee ?? null } : prev));
            }
          } else if (frame.type === 'conversation.updated') {
            setConversations((prev) =>
              prev.map((c) =>
                c.contact === frame.contact && frame.conversation_status
                  ? { ...c, status: frame.conversation_status }
                  : c,
              ),
            );
            if (selectedContactRef.current === frame.contact && frame.conversation_status) {
              setActiveConversation((prev) =>
                prev ? { ...prev, status: frame.conversation_status! } : prev,
              );
            }
          } else if (frame.type === 'note.created') {
            if (selectedContactRef.current === frame.contact) {
              void api.listNotes(workspace, frame.contact).then((r) => setNotes(r.items));
            }
          }
        } catch {
          // ignore malformed frame
        }
      };

      ws.onclose = () => {
        if (closed) return;
        setWsState('reconnecting');
        const delay = Math.min(8000, 500 * Math.pow(1.5, attempt++));
        retryTimer = setTimeout(connect, delay);
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();
    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      ws?.close();
    };
  }, [user, workspace, loadConversations]);

  // Search handler
  useEffect(() => {
    if (!workspace || !searchQuery.trim()) {
      setSearchResults(null);
      return;
    }
    const t = setTimeout(() => {
      void api
        .searchMessages(workspace, searchQuery.trim())
        .then((r) => setSearchResults(r.items))
        .catch(() => {});
    }, 250);
    return () => clearTimeout(t);
  }, [workspace, searchQuery]);

  async function handleSendReply(e?: React.FormEvent) {
    if (e) e.preventDefault();
    if (!workspace || !selectedContact || !composerText.trim() || sending) return;
    const text = composerText.trim();
    const clientRef = `ui_${crypto.randomUUID()}`;
    setSending(true);
    setErrorMsg(null);
    try {
      await api.sendReply(workspace, selectedContact, text, clientRef);
      setComposerText('');
      setMessages((prev) => {
        if (prev.some((m) => m.clientRef === clientRef)) return prev;
        return [
          ...prev,
          {
            workspace,
            contact: selectedContact,
            direction: 'outbound',
            text,
            occurredAt: new Date().toISOString(),
            pigeonMessageId: null,
            clientRef,
            status: 'queued',
            senderSub: user?.sub || null,
          },
        ];
      });
      void loadConversations(false);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setSending(false);
    }
  }

  async function handleNewOutboundSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!workspace || !newContact.trim() || !newMessageText.trim()) return;
    const contact = newContact.trim();
    const text = newMessageText.trim();
    const clientRef = `ui_${crypto.randomUUID()}`;
    setErrorMsg(null);
    try {
      await api.sendReply(workspace, contact, text, clientRef);
      setShowNewModal(false);
      setNewContact('');
      setNewMessageText('');
      setSelectedContact(contact);
      await loadConversations(false);
      await loadThread(contact);
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  }

  async function handleClaim(assignee?: string) {
    if (!workspace || !selectedContact) return;
    setErrorMsg(null);
    try {
      const res = await api.claimConversation(workspace, selectedContact, assignee);
      setActiveConversation((prev) => (prev ? { ...prev, assignee: res.assignee } : prev));
      void loadConversations(false);
    } catch (err) {
      setErrorMsg(
        (err as Error & { status?: number }).status === 409
          ? 'Conversation was already claimed by another agent.'
          : (err as Error).message,
      );
    }
  }

  async function handleRelease() {
    if (!workspace || !selectedContact) return;
    setErrorMsg(null);
    try {
      await api.releaseConversation(workspace, selectedContact);
      setActiveConversation((prev) => (prev ? { ...prev, assignee: null } : prev));
      void loadConversations(false);
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  }

  async function handleToggleStatus() {
    if (!workspace || !activeConversation) return;
    const next = activeConversation.status === 'open' ? 'closed' : 'open';
    try {
      await api.setStatus(workspace, activeConversation.contact, next);
      setActiveConversation((prev) => (prev ? { ...prev, status: next } : prev));
      void loadConversations(false);
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  }

  async function handleInitWorkspaceKey() {
    if (!user || !workspace) return;
    const { privateKey } = await getOrCreateIdentityKeyPair(user.sub, workspace);
    const { key, rawB64 } = await generateWorkspaceNoteKey();
    saveLocalWorkspaceKeyB64(workspace, rawB64);
    setWsNoteKey(key);
    setE2eeStatus('Unlocked (generated new workspace key)');

    for (const env of envelopes) {
      const wrapped = await wrapWorkspaceKeyForPeer({
        workspace,
        workspaceKey: key,
        myPrivateKey: privateKey,
        peerPublicKeyJwk: env.publicKeyJwk,
      });
      await api.storeWrappedKey(workspace, env.sub, wrapped, 1);
    }
    await syncE2eeKeys();
  }

  async function handleUnlockPassphrase(e: React.FormEvent) {
    e.preventDefault();
    if (!user || !workspace || !passphraseInput.trim()) return;
    const key = await deriveWorkspaceKeyFromPassphrase(passphraseInput.trim(), workspace);
    const rawB64 = await exportWorkspaceKeyB64(key);
    saveLocalWorkspaceKeyB64(workspace, rawB64);
    setWsNoteKey(key);
    setPassphraseInput('');
    setE2eeStatus('Unlocked via workspace passphrase');
  }

  async function handleShareKeyWithPeers() {
    if (!user || !workspace || !wsNoteKey) return;
    const { privateKey } = await getOrCreateIdentityKeyPair(user.sub, workspace);
    const { items } = await api.listKeyEnvelopes(workspace);
    for (const env of items) {
      if (!env.wrappedWorkspaceKey) {
        const wrapped = await wrapWorkspaceKeyForPeer({
          workspace,
          workspaceKey: wsNoteKey,
          myPrivateKey: privateKey,
          peerPublicKeyJwk: env.publicKeyJwk,
        });
        await api.storeWrappedKey(workspace, env.sub, wrapped, 1);
      }
    }
    await syncE2eeKeys();
    setE2eeStatus('Shared wrapped key with registered workspace agents');
  }

  async function handleAddNote(e: React.FormEvent) {
    e.preventDefault();
    if (!user || !workspace || !selectedContact || !noteInput.trim() || !wsNoteKey) return;
    const text = noteInput.trim();
    const { iv, ciphertext } = await encryptNote({
      workspace,
      contact: selectedContact,
      authorSub: user.sub,
      plaintext: text,
      workspaceKey: wsNoteKey,
    });
    const res = await api.createNote(workspace, selectedContact, {
      encrypted: true,
      alg: 'AES-256-GCM',
      iv,
      ciphertext,
      keyVersion: 1,
    });
    setNoteInput('');
    setNotes((prev) => (prev.some((n) => n._id === res.note._id) ? prev : [...prev, res.note]));
  }

  if (user === undefined) {
    return (
      <div className="login-shell">
        <div className="login-card">Loading Switchboard…</div>
      </div>
    );
  }

  if (user === null) {
    return (
      <div className="login-shell">
        <div className="login-card">
          <div className="brand-mark">S</div>
          <h1>Switchboard</h1>
          <p>
            Multi-tenant customer support inbox. Sign in through your OpenID Connect identity provider to access
            assigned workspaces.
          </p>
          {errorMsg && <p style={{ color: '#dc2626' }}>{errorMsg}</p>}
          <a className="btn btn-primary" style={{ width: '100%', textDecoration: 'none' }} href="/auth/login">
            Sign in with SSO (OIDC + PKCE)
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="app-layout">
      {/* Sidebar */}
      <aside className="sidebar">
        <div className="sidebar-brand">
          <div className="brand-mark">S</div>
          <span>Switchboard</span>
        </div>

        <div className="sidebar-section-title">Workspaces</div>
        {user.workspaces.map((w) => (
          <button
            key={w.id}
            type="button"
            className={`ws-btn ${workspace === w.id ? 'active' : ''}`}
            onClick={() => setWorkspace(w.id)}
          >
            <span>{w.id}</span>
            <span className="role-pill">{w.role}</span>
          </button>
        ))}

        <div className="sidebar-footer">
          <div className="user-chip">
            <strong>{user.name}</strong>
            <small>{user.email || user.sub}</small>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            style={{ background: '#1e293b', color: '#e2e8f0', borderColor: '#334155' }}
            onClick={() => {
              void api.logout().then(() => setUser(null));
            }}
          >
            Sign out
          </button>
        </div>
      </aside>

      {/* Conversations List */}
      <section className="list-pane">
        <div className="pane-header">
          <div className="pane-title-row">
            <h2>Inbox</h2>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowNewModal(true)}>
              + New Message
            </button>
          </div>

          <input
            className="search-input"
            placeholder="Search messages or contact…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />

          <div className="filter-row">
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as 'all' | 'open' | 'closed')}>
              <option value="all">All statuses</option>
              <option value="open">Open</option>
              <option value="closed">Closed</option>
            </select>
            <select value={assigneeFilter} onChange={(e) => setAssigneeFilter(e.target.value)}>
              <option value="all">All owners</option>
              <option value={user.sub}>Assigned to me</option>
              <option value="unassigned">Unassigned</option>
            </select>
          </div>
        </div>

        <div className="conv-scroll">
          {searchResults ? (
            searchResults.length === 0 ? (
              <div className="empty-state">No matching messages in {workspace}.</div>
            ) : (
              searchResults.map((m, idx) => (
                <button
                  key={`${m.contact}-${idx}`}
                  type="button"
                  className={`conv-item ${selectedContact === m.contact ? 'active' : ''}`}
                  onClick={() => setSelectedContact(m.contact)}
                >
                  <div className="conv-top">
                    <span className="conv-contact">{m.contact}</span>
                    <span className="conv-time">{formatTime(m.occurredAt)}</span>
                  </div>
                  <div className="conv-preview">{m.text}</div>
                </button>
              ))
            )
          ) : loadingList && conversations.length === 0 ? (
            <div className="empty-state">Loading conversations…</div>
          ) : conversations.length === 0 ? (
            <div className="empty-state">No conversations yet in {workspace}.</div>
          ) : (
            <>
              {conversations.map((c) => (
                <button
                  key={c._id}
                  type="button"
                  className={`conv-item ${selectedContact === c.contact ? 'active' : ''}`}
                  onClick={() => setSelectedContact(c.contact)}
                >
                  <div className="conv-top">
                    <span className="conv-contact">{c.contact}</span>
                    <span className="conv-time">{formatTime(c.lastMessageAt)}</span>
                  </div>
                  <div className="conv-preview">{c.lastMessagePreview || '(No messages yet)'}</div>
                  <div className="conv-badges">
                    <span className={`badge ${c.status === 'open' ? 'badge-open' : 'badge-closed'}`}>{c.status}</span>
                    {c.assignee && (
                      <span className={`badge ${c.assignee === user.sub ? 'badge-mine' : ''}`}>
                        {c.assignee === user.sub ? 'You' : c.assignee}
                      </span>
                    )}
                  </div>
                </button>
              ))}
              {nextCursor && (
                <div style={{ padding: 12, textAlign: 'center' }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={loadingList}
                    onClick={() => void loadConversations(true, nextCursor)}
                  >
                    {loadingList ? 'Loading…' : 'Load more'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </section>

      {/* Main Message Thread */}
      <main className="thread-pane">
        {errorMsg && (
          <div className="error-banner">
            <span>{errorMsg}</span>
            <button type="button" className="btn btn-sm" onClick={() => setErrorMsg(null)}>
              Dismiss
            </button>
          </div>
        )}

        <div className="thread-header">
          <div className="thread-header-meta">
            <h3>{activeConversation ? activeConversation.contact : 'Select a conversation'}</h3>
            <small>
              {activeConversation
                ? `${workspace} · ${activeConversation.assignee ? `Assigned to ${activeConversation.assignee}` : 'Unassigned'}`
                : `Workspace: ${workspace}`}
            </small>
          </div>

          <div className="thread-actions">
            <span className="ws-status" title={`Last sequence: ${lastSeq}`}>
              <span className={`dot ${wsState === 'live' ? 'live' : wsState === 'reconnecting' ? 'reconnecting' : ''}`} />
              {wsState === 'live' ? `Live (#${lastSeq})` : wsState}
            </span>

            {activeConversation && (
              <>
                {!activeConversation.assignee && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleClaim()}>
                    Claim
                  </button>
                )}
                {(activeConversation.assignee === user.sub || (currentRole === 'admin' && activeConversation.assignee)) && (
                  <button type="button" className="btn btn-sm" onClick={() => void handleRelease()}>
                    Release
                  </button>
                )}
                {currentRole === 'admin' && agents.length > 0 && (
                  <select
                    aria-label="Reassign conversation"
                    className="btn btn-sm"
                    value=""
                    onChange={(e) => {
                      if (e.target.value) void handleClaim(e.target.value);
                    }}
                  >
                    <option value="">Reassign…</option>
                    {agents.map((a) => (
                      <option key={a._id} value={a._id}>
                        {a.name} ({a._id})
                      </option>
                    ))}
                  </select>
                )}
                <button type="button" className="btn btn-sm" onClick={() => void handleToggleStatus()}>
                  {activeConversation.status === 'open' ? 'Close' : 'Reopen'}
                </button>
              </>
            )}
          </div>
        </div>

        <div className="messages-scroll">
          {!selectedContact ? (
            <div className="empty-state">Choose a conversation from the inbox or start a new outbound message.</div>
          ) : loadingThread ? (
            <div className="empty-state">Loading messages…</div>
          ) : messages.length === 0 ? (
            <div className="empty-state">No messages yet. Send the first reply below.</div>
          ) : (
            messages.map((m, idx) => (
              <div key={m.clientRef || m.pigeonMessageId || idx} className={`msg-row ${m.direction}`}>
                <div className="msg-bubble">{m.text}</div>
                <div className="msg-meta">
                  <span>{formatTime(m.occurredAt)}</span>
                  {m.direction === 'outbound' && (
                    <span className={`status-${m.status}`}>{m.status}</span>
                  )}
                </div>
              </div>
            ))
          )}
        </div>

        {selectedContact && (
          <form className="composer" onSubmit={(e) => void handleSendReply(e)}>
            <textarea
              placeholder="Write a reply to the customer…"
              value={composerText}
              onChange={(e) => setComposerText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSendReply();
                }
              }}
            />
            <button type="submit" className="btn btn-primary" disabled={sending || !composerText.trim()}>
              {sending ? 'Sending…' : 'Send'}
            </button>
          </form>
        )}
      </main>

      {/* Contact Info & E2EE Private Notes */}
      <aside className="details-pane">
        <div className="details-card">
          <h4>Contact Details</h4>
          {activeConversation ? (
            <>
              <div className="kv-row">
                <span>Number</span>
                <strong>{activeConversation.contact}</strong>
              </div>
              <div className="kv-row">
                <span>Workspace</span>
                <span>{activeConversation.workspace}</span>
              </div>
              <div className="kv-row">
                <span>Status</span>
                <span>{activeConversation.status}</span>
              </div>
              <div className="kv-row">
                <span>Assignee</span>
                <span>{activeConversation.assignee || 'Unassigned'}</span>
              </div>
            </>
          ) : (
            <small style={{ color: '#64748b' }}>No contact selected.</small>
          )}
        </div>

        <div className="notes-panel">
          <div className="notes-header">
            <h4>Private Notes (E2EE)</h4>
            <span className="badge">{wsNoteKey ? 'Unlocked' : 'Locked'}</span>
          </div>

          <div className="e2ee-box">
            <small style={{ color: '#475569' }}>{e2eeStatus}</small>
            {!wsNoteKey ? (
              <>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleInitWorkspaceKey()}>
                  Initialize Workspace Key
                </button>
                <form onSubmit={(e) => void handleUnlockPassphrase(e)} style={{ display: 'flex', gap: 6 }}>
                  <input
                    className="input-field"
                    type="password"
                    placeholder="Or shared passphrase…"
                    value={passphraseInput}
                    onChange={(e) => setPassphraseInput(e.target.value)}
                  />
                  <button type="submit" className="btn btn-sm">
                    Unlock
                  </button>
                </form>
              </>
            ) : (
              envelopes.some((e) => !e.wrappedWorkspaceKey) && (
                <button type="button" className="btn btn-sm" onClick={() => void handleShareKeyWithPeers()}>
                  Share Key With Teammates
                </button>
              )
            )}
          </div>

          <div className="notes-scroll">
            {!selectedContact ? (
              <div className="empty-state">Select a conversation to view internal notes.</div>
            ) : notes.length === 0 ? (
              <div className="empty-state">No private notes yet. Never sent to customers.</div>
            ) : (
              notes.map((n) => (
                <div key={n._id} className="note-card">
                  <div className="note-card-head">
                    <strong>{n.authorName}</strong>
                    <span>{formatTime(n.createdAt)}</span>
                  </div>
                  <div>
                    {wsNoteKey
                      ? decryptedNotes[n._id] || 'Decrypting…'
                      : `[Encrypted ${n.alg}: ${n.ciphertext.slice(0, 22)}…]`}
                  </div>
                </div>
              ))
            )}
          </div>

          {selectedContact && (
            <form onSubmit={(e) => void handleAddNote(e)} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <textarea
                className="input-field"
                rows={2}
                disabled={!wsNoteKey}
                placeholder={
                  wsNoteKey
                    ? 'Add encrypted internal note (never sent to customer)…'
                    : 'Unlock workspace E2EE key above to add notes'
                }
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
              />
              <button type="submit" className="btn btn-primary btn-sm" disabled={!wsNoteKey || !noteInput.trim()}>
                Save Encrypted Note
              </button>
            </form>
          )}
        </div>
      </aside>

      {/* New Outbound Message Modal */}
      {showNewModal && (
        <div className="modal-backdrop" onClick={() => setShowNewModal(false)}>
          <form
            className="modal-card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleNewOutboundSubmit(e)}
          >
            <h3>New Outbound Message ({workspace})</h3>
            <input
              className="input-field"
              placeholder="Customer phone, e.g. +14155550101"
              value={newContact}
              onChange={(e) => setNewContact(e.target.value)}
              required
            />
            <textarea
              className="input-field"
              rows={3}
              placeholder="Message text…"
              value={newMessageText}
              onChange={(e) => setNewMessageText(e.target.value)}
              required
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn" onClick={() => setShowNewModal(false)}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary">
                Send Message
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
