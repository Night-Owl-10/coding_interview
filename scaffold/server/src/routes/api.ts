import crypto from 'node:crypto';
import express, { type NextFunction, type Response } from 'express';
import {
  type AuthenticatedRequest,
  handleMe,
  requireAuth,
  requireWorkspaceMember,
  resolveWorkspaceParam,
} from '../auth.js';
import { collections, getDb } from '../db.js';
import {
  claimConversation,
  enqueueOutboundReply,
  getConversationMessages,
  listConversations,
  releaseConversation,
  setConversationStatus,
} from '../services/conversations.js';
import {
  createPrivateNote,
  listPrivateNotes,
  listWorkspaceKeyEnvelopes,
  setWrappedWorkspaceKey,
  upsertPublicKeyEnvelope,
} from '../services/notes.js';
import type { ConversationStatus } from '../types.js';

export function createApiRouter() {
  const router = express.Router();

  router.get('/me', requireAuth, handleMe);

  // All remaining /api routes require authentication and workspace membership
  router.use(requireAuth, requireWorkspaceMember);

  router.get('/conversations', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspace = resolveWorkspaceParam(req);
      const limit = req.query.limit ? Number(req.query.limit) : 25;
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
      const statusRaw = typeof req.query.status === 'string' ? req.query.status : 'all';
      const status: ConversationStatus | 'all' =
        statusRaw === 'open' || statusRaw === 'closed' ? statusRaw : 'all';
      const assignee = typeof req.query.assignee === 'string' ? req.query.assignee : 'all';

      const data = await listConversations({
        workspace,
        limit: Number.isFinite(limit) ? limit : 25,
        cursor,
        status,
        assignee,
      });

      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  router.get('/conversations/:contact', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspace = resolveWorkspaceParam(req);
      const contact = decodeURIComponent(req.params.contact);
      const data = await getConversationMessages(workspace, contact);
      if (!data.conversation) {
        res.status(404).json({ error: 'conversation_not_found' });
        return;
      }
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  router.post('/conversations/:contact/messages', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspace = resolveWorkspaceParam(req);
      const contact = decodeURIComponent(req.params.contact).trim();
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      const clientRef =
        typeof req.body?.client_ref === 'string' && req.body.client_ref.trim()
          ? req.body.client_ref.trim()
          : `ui_${crypto.randomUUID()}`;

      if (!contact || !text) {
        res.status(400).json({ error: 'contact_and_text_required' });
        return;
      }

      const result = await enqueueOutboundReply({
        workspace,
        contact,
        text,
        clientRef,
        senderSub: req.user!.sub,
      });

      res.status(202).json({
        ok: true,
        client_ref: result.clientRef,
        status: result.status,
        duplicate: result.duplicate,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/conversations/:contact/claim', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspace = resolveWorkspaceParam(req);
      const contact = decodeURIComponent(req.params.contact).trim();
      const requestedAgent =
        typeof req.body?.assignee === 'string' && req.body.assignee.trim()
          ? req.body.assignee.trim()
          : req.user!.sub;

      const isForce = requestedAgent !== req.user!.sub || req.body?.force === true;
      if (isForce && req.workspaceRole !== 'admin') {
        res.status(403).json({ error: 'admin_required_for_reassignment' });
        return;
      }

      const result = await claimConversation({
        workspace,
        contact,
        agent: requestedAgent,
        actor: req.user!.sub,
        force: isForce && req.workspaceRole === 'admin',
      });

      if (!result.ok) {
        res.status(409).json({ error: 'already_claimed' });
        return;
      }
      res.json({ ok: true, assignee: result.assignee });
    } catch (err) {
      next(err);
    }
  });

  router.post('/conversations/:contact/release', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspace = resolveWorkspaceParam(req);
      const contact = decodeURIComponent(req.params.contact).trim();
      const result = await releaseConversation({
        workspace,
        contact,
        actorSub: req.user!.sub,
        isAdmin: req.workspaceRole === 'admin',
      });
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      res.json({ ok: true, assignee: null });
    } catch (err) {
      next(err);
    }
  });

  router.post('/conversations/:contact/status', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspace = resolveWorkspaceParam(req);
      const contact = decodeURIComponent(req.params.contact).trim();
      const status = req.body?.status;
      if (status !== 'open' && status !== 'closed') {
        res.status(400).json({ error: 'invalid_status' });
        return;
      }
      const result = await setConversationStatus({ workspace, contact, status });
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      res.json({ ok: true, status: result.status });
    } catch (err) {
      next(err);
    }
  });

  router.get('/conversations/:contact/notes', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspace = resolveWorkspaceParam(req);
      const contact = decodeURIComponent(req.params.contact).trim();
      const notes = await listPrivateNotes(workspace, contact);
      res.json({ items: notes });
    } catch (err) {
      next(err);
    }
  });

  router.post('/conversations/:contact/notes', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspace = resolveWorkspaceParam(req);
      const contact = decodeURIComponent(req.params.contact).trim();
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const ciphertext = typeof body.ciphertext === 'string' ? body.ciphertext : '';
      const iv = typeof body.iv === 'string' ? body.iv : null;
      const alg = typeof body.alg === 'string' ? body.alg : 'AES-256-GCM';
      const encrypted = body.encrypted !== false;
      const keyVersion = typeof body.keyVersion === 'number' ? body.keyVersion : 1;

      if (!contact || !ciphertext) {
        res.status(400).json({ error: 'ciphertext_required' });
        return;
      }

      const note = await createPrivateNote({
        workspace,
        contact,
        authorSub: req.user!.sub,
        authorName: req.user!.name,
        encrypted,
        alg,
        iv,
        ciphertext,
        keyVersion,
      });

      res.status(201).json({ note });
    } catch (err) {
      next(err);
    }
  });

  router.get('/e2ee/keys', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspace = resolveWorkspaceParam(req);
      const envelopes = await listWorkspaceKeyEnvelopes(workspace);
      res.json({ items: envelopes });
    } catch (err) {
      next(err);
    }
  });

  router.post('/e2ee/keys', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspace = resolveWorkspaceParam(req);
      const publicKeyJwk = req.body?.publicKeyJwk;
      if (!publicKeyJwk || typeof publicKeyJwk !== 'object') {
        res.status(400).json({ error: 'publicKeyJwk_required' });
        return;
      }
      const doc = await upsertPublicKeyEnvelope({
        workspace,
        sub: req.user!.sub,
        publicKeyJwk: publicKeyJwk as Record<string, unknown>,
      });
      res.json({ envelope: doc });
    } catch (err) {
      next(err);
    }
  });

  router.post('/e2ee/wrap', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspace = resolveWorkspaceParam(req);
      const targetSub = typeof req.body?.targetSub === 'string' ? req.body.targetSub : '';
      const wrappedWorkspaceKey =
        typeof req.body?.wrappedWorkspaceKey === 'string' ? req.body.wrappedWorkspaceKey : '';
      const keyVersion = typeof req.body?.keyVersion === 'number' ? req.body.keyVersion : 1;

      if (!targetSub || !wrappedWorkspaceKey) {
        res.status(400).json({ error: 'targetSub_and_wrappedWorkspaceKey_required' });
        return;
      }

      const ok = await setWrappedWorkspaceKey({
        workspace,
        targetSub,
        wrappedWorkspaceKey,
        wrappedBySub: req.user!.sub,
        keyVersion,
      });
      if (!ok) {
        res.status(404).json({ error: 'target_key_not_registered' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.get('/search', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspace = resolveWorkspaceParam(req);
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (!q) {
        res.json({ items: [] });
        return;
      }
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      const db = await getDb();
      const items = await collections(db)
        .messages.find({
          workspace,
          $or: [{ text: regex }, { contact: regex }],
        })
        .sort({ occurredAt: -1 })
        .limit(40)
        .toArray();
      res.json({ items });
    } catch (err) {
      next(err);
    }
  });

  router.get('/agents', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspace = resolveWorkspaceParam(req);
      const db = await getDb();
      const users = await collections(db)
        .users.find({ 'workspaces.id': workspace })
        .project({ _id: 1, name: 1, email: 1, workspaces: 1 })
        .toArray();
      res.json({ items: users });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
