import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { handleCallback, handleLogin, handleLogout } from './auth.js';
import { config } from './config.js';
import { closeDb, initDb } from './db.js';
import { closeRedis, getRedis } from './redis.js';
import { createApiRouter } from './routes/api.js';
import { createGraderRouter } from './routes/grader.js';
import { createWebhookRouter } from './routes/webhooks.js';
import { startOutboundWorker, stopOutboundWorker } from './services/outboundWorker.js';
import { closeWebSockets, initWebSockets } from './ws.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
let ready = false;

app.disable('x-powered-by');

app.get('/healthz', async (_req: Request, res: Response) => {
  if (!ready) {
    res.status(503).json({ ok: false, status: 'starting' });
    return;
  }
  res.status(200).json({ ok: true, instanceId: config.instanceId });
});

// Mount webhooks BEFORE express.json() so rawBody HMAC verification uses exact bytes
app.use('/webhooks', createWebhookRouter());

app.use(express.json({ limit: '1mb' }));

// Return 400 on malformed JSON in API/grader requests
app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (err && typeof err === 'object' && 'type' in err && (err as { type?: string }).type === 'entity.parse.failed') {
    res.status(400).json({ error: 'invalid_json' });
    return;
  }
  next(err);
});

app.get('/auth/login', (req, res) => {
  void handleLogin(req, res);
});
app.get('/auth/callback', (req, res) => {
  void handleCallback(req, res);
});
app.post('/auth/logout', (req, res) => {
  void handleLogout(req, res);
});
app.get('/auth/logout', (req, res) => {
  void handleLogout(req, res);
});

app.use('/api', createApiRouter());
app.use('/__grader', createGraderRouter());

// Serve built React app if present (used when running server standalone)
const webDistDir = path.resolve(__dirname, '../../web/dist');
if (fs.existsSync(webDistDir)) {
  app.use(express.static(webDistDir));
  app.get('*', (req: Request, res: Response, next: NextFunction) => {
    if (
      req.path.startsWith('/api') ||
      req.path.startsWith('/auth') ||
      req.path.startsWith('/webhooks') ||
      req.path.startsWith('/__grader') ||
      req.path.startsWith('/ws') ||
      req.path === '/healthz'
    ) {
      next();
      return;
    }
    res.sendFile(path.join(webDistDir, 'index.html'));
  });
}

app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: 'not_found' });
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[server] unhandled error:', err);
  if (!res.headersSent) {
    res.status(500).json({ error: 'internal_server_error' });
  }
});

const server = createServer(app);

async function bootstrap() {
  await initDb();
  const redis = getRedis();
  await redis.ping();
  await initWebSockets(server);
  await startOutboundWorker();

  ready = true;
  await new Promise<void>((resolve) => {
    server.listen(config.port, '0.0.0.0', () => {
      console.log(`[switchboard] ${config.instanceId} listening on :${config.port}`);
      resolve();
    });
  });
}

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  ready = false;
  console.log(`[switchboard] shutting down (${signal})`);
  await stopOutboundWorker().catch(() => {});
  await closeWebSockets().catch(() => {});
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeRedis().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

bootstrap().catch((err) => {
  console.error('[switchboard] startup failed:', err);
  process.exit(1);
});
