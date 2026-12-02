import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { config, isKnownWorkspace } from '../config.js';
import { collections, getDb, seedWorkspaces } from '../db.js';
import { clearAppRedisKeys } from '../redis.js';
import { buildGraderSnapshot, claimConversation, enqueueOutboundReply } from '../services/conversations.js';

function requireGraderToken(req: Request, res: Response, next: NextFunction): void {
  const provided = req.header('x-grader-token');
  if (!provided || !config.graderToken) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  const a = Buffer.from(provided);
  const b = Buffer.from(config.graderToken);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  next();
}

export function createGraderRouter() {
  const router = express.Router();
  router.use(requireGraderToken);

  router.post('/reset', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const db = await getDb();
      const cols = collections(db);
      await Promise.all([
        cols.conversations.deleteMany({}),
        cols.messages.deleteMany({}),
        cols.webhookEvents.deleteMany({}),
        cols.outboundJobs.deleteMany({}),
        cols.assignments.deleteMany({}),
        cols.notes.deleteMany({}),
        cols.keyEnvelopes.deleteMany({}),
        cols.sequences.deleteMany({}),
        cols.events.deleteMany({}),
      ]);
      await seedWorkspaces(db);
      await clearAppRedisKeys();
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/snapshot', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const snap = await buildGraderSnapshot();
      res.status(200).json(snap);
    } catch (err) {
      next(err);
    }
  });

  router.post('/reply', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const workspace = typeof body.workspace === 'string' ? body.workspace : '';
      const contact = typeof body.contact === 'string' ? body.contact.trim() : '';
      const text = typeof body.text === 'string' ? body.text : '';
      const clientRef = typeof body.client_ref === 'string' ? body.client_ref.trim() : '';

      if (!isKnownWorkspace(workspace)) {
        res.status(400).json({ error: 'unknown_workspace' });
        return;
      }
      if (!contact || !text || !clientRef) {
        res.status(400).json({ error: 'contact_text_client_ref_required' });
        return;
      }

      const result = await enqueueOutboundReply({
        workspace,
        contact,
        text,
        clientRef,
        senderSub: null,
      });

      res.status(202).json({ ok: true, client_ref: result.clientRef, status: result.status });
    } catch (err) {
      next(err);
    }
  });

  router.post('/claim', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const workspace = typeof body.workspace === 'string' ? body.workspace : '';
      const contact = typeof body.contact === 'string' ? body.contact.trim() : '';
      const agent = typeof body.agent === 'string' ? body.agent.trim() : '';

      if (!isKnownWorkspace(workspace)) {
        res.status(400).json({ error: 'unknown_workspace' });
        return;
      }
      if (!contact || !agent) {
        res.status(400).json({ error: 'contact_and_agent_required' });
        return;
      }

      const result = await claimConversation({ workspace, contact, agent });
      if (!result.ok) {
        res.status(409).json({ error: 'already_claimed' });
        return;
      }
      res.status(200).json({ ok: true, assignee: result.assignee });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
