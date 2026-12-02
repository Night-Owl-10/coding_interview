import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { getSessionFromCookieHeader } from './auth.js';
import { isKnownWorkspace, KNOWN_WORKSPACES } from './config.js';
import { collections, getDb } from './db.js';
import { wsChannel } from './events.js';
import { getSubscriber } from './redis.js';

interface WsFrame {
  seq: number;
  [key: string]: unknown;
}

interface ClientState {
  ws: WebSocket;
  workspace: string;
  ready: boolean;
  lastSentSeq: number;
  buffer: WsFrame[];
  alive: boolean;
}

const clientsByWorkspace = new Map<string, Set<ClientState>>();
for (const wsId of KNOWN_WORKSPACES) {
  clientsByWorkspace.set(wsId, new Set());
}

let wss: WebSocketServer | undefined;
let heartbeatTimer: NodeJS.Timeout | undefined;
let subInitialized = false;

function rejectUpgrade(socket: Duplex, statusCode: number, message: string): void {
  try {
    socket.write(`HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // ignore socket write errors
  }
  socket.destroy();
}

function sendFrame(client: ClientState, frame: WsFrame): void {
  if (client.ws.readyState !== WebSocket.OPEN) return;
  if (typeof frame.seq !== 'number' || frame.seq <= client.lastSentSeq) return;
  client.lastSentSeq = frame.seq;
  client.ws.send(JSON.stringify(frame));
}

export async function initWebSockets(server: Server): Promise<void> {
  if (!subInitialized) {
    const sub = getSubscriber();
    const channels = KNOWN_WORKSPACES.map(wsChannel);
    await sub.subscribe(...channels);
    sub.on('message', (channel, raw) => {
      const prefix = 'ws:events:';
      if (!channel.startsWith(prefix)) return;
      const workspace = channel.slice(prefix.length);
      const set = clientsByWorkspace.get(workspace);
      if (!set || set.size === 0) return;

      let frame: WsFrame;
      try {
        frame = JSON.parse(raw) as WsFrame;
      } catch {
        return;
      }

      for (const client of set) {
        if (!client.ready) {
          client.buffer.push(frame);
        } else {
          sendFrame(client, frame);
        }
      }
    });
    subInitialized = true;
  }

  wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname !== '/ws') {
        rejectUpgrade(socket, 404, 'Not Found');
        return;
      }

      const workspace = url.searchParams.get('workspace') || '';
      if (!isKnownWorkspace(workspace)) {
        rejectUpgrade(socket, 400, 'Bad Request');
        return;
      }

      const session = await getSessionFromCookieHeader(req.headers.cookie);
      if (!session) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }

      const isMember = session.workspaces.some((w) => w.id === workspace);
      if (!isMember) {
        rejectUpgrade(socket, 403, 'Forbidden');
        return;
      }

      const afterParam = url.searchParams.get('after');
      const hasAfter = afterParam !== null && afterParam !== '';
      const afterSeq = hasAfter ? Number(afterParam) : null;
      if (hasAfter && (!Number.isFinite(afterSeq) || (afterSeq as number) < 0)) {
        rejectUpgrade(socket, 400, 'Bad Request');
        return;
      }

      wss!.handleUpgrade(req, socket, head, (ws) => {
        void handleConnection(ws, workspace, afterSeq);
      });
    } catch (err) {
      console.error('[ws] upgrade error:', err);
      rejectUpgrade(socket, 500, 'Internal Server Error');
    }
  });

  heartbeatTimer = setInterval(() => {
    for (const set of clientsByWorkspace.values()) {
      for (const client of set) {
        if (!client.alive) {
          client.ws.terminate();
          set.delete(client);
          continue;
        }
        client.alive = false;
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.ping();
        }
      }
    }
  }, 25000);
  heartbeatTimer.unref();
}

async function handleConnection(ws: WebSocket, workspace: string, afterSeq: number | null): Promise<void> {
  const set = clientsByWorkspace.get(workspace)!;
  const client: ClientState = {
    ws,
    workspace,
    ready: afterSeq === null,
    lastSentSeq: afterSeq === null ? -1 : afterSeq,
    buffer: [],
    alive: true,
  };
  set.add(client);

  ws.on('pong', () => {
    client.alive = true;
  });

  ws.on('close', () => {
    set.delete(client);
  });

  ws.on('error', () => {
    set.delete(client);
  });

  if (afterSeq !== null) {
    try {
      const db = await getDb();
      const cols = collections(db);
      const missed = await cols.events
        .find({ workspace, seq: { $gt: afterSeq } })
        .sort({ seq: 1 })
        .toArray();

      for (const ev of missed) {
        const frame: WsFrame = {
          seq: ev.seq,
          workspace: ev.workspace,
          type: ev.type,
          contact: ev.contact,
          ...(ev.message_id !== undefined ? { message_id: ev.message_id } : {}),
          ...(ev.client_ref !== undefined ? { client_ref: ev.client_ref } : {}),
          ...(ev.status !== undefined ? { status: ev.status } : {}),
          ...(ev.assignee !== undefined ? { assignee: ev.assignee } : {}),
          ...(ev.conversation_status !== undefined ? { conversation_status: ev.conversation_status } : {}),
          ...(ev.text !== undefined ? { text: ev.text } : {}),
          ...(ev.occurred_at !== undefined ? { occurred_at: ev.occurred_at } : {}),
          ...(ev.note_id !== undefined ? { note_id: ev.note_id } : {}),
        };
        sendFrame(client, frame);
      }

      // Drain any live frames buffered while querying MongoDB
      client.buffer.sort((a, b) => a.seq - b.seq);
      for (const frame of client.buffer) {
        sendFrame(client, frame);
      }
      client.buffer = [];
      client.ready = true;
    } catch (err) {
      console.error('[ws] replay error:', err);
      client.ready = true;
      client.buffer = [];
    }
  }
}

export async function closeWebSockets(): Promise<void> {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }
  if (wss) {
    for (const set of clientsByWorkspace.values()) {
      for (const client of set) {
        client.ws.close();
      }
      set.clear();
    }
    await new Promise<void>((resolve) => wss!.close(() => resolve()));
    wss = undefined;
  }
}
