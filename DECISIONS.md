# Architectural Decisions & Notes

## What Was Built

1. **Backend (`scaffold/server/src/`)**:
   - **Express + TypeScript + `ws`** listening on `process.env.PORT` (`0.0.0.0`), reading all URLs, keys, and secrets from environment variables (`config.ts`).
   - **MongoDB (`db.ts`)**: Collections for `workspaces`, `conversations`, `messages`, `webhook_events`, `outbound_jobs`, `conversation_assignments`, `private_notes`, `workspace_key_envelopes`, `workspace_sequences`, `workspace_events`, and `users`, with unique compound indexes to enforce deduplication, chronological tie-breaking, and tenant scoping.
   - **Redis (`redis.ts`)**: Used for shared multi-instance sessions (`session:<sid>`), OIDC PKCE transaction state (`oidc:tx:<state>`), distributed locks (`lock:ws_seq:<workspace>`), shared per-workspace Pigeon token-bucket rate limiting and `Retry-After` cool-off enforcement via atomic Lua scripts, shared 503 outage backoff, and cross-instance Pub/Sub for WebSocket frames (`ws:events:<workspace>`) and outbox wakeups (`outbox:wake`).
   - **OIDC + PKCE Authentication (`auth.ts`)**: Implements Authorization Code Flow with S256 PKCE against Mock IdP discovery/JWKS, verifies RS256 `id_token` signatures and nonce, persists sessions in Redis across instances, and signs `HttpOnly` session cookies with HMAC-SHA256.
   - **Webhook Reliability (`routes/webhooks.ts`)**: Verifies `x-pigeon-signature` (`t=<sec>,v1=<hex>`) over raw request bytes using `crypto.timingSafeEqual`, rejects missing/malformed/forged signatures and >5-minute-old timestamps with `401`, returns `400` on invalid JSON, returns `200` for unknown workspaces, unknown event types, and unknown status messages, and persists inbound/status updates before returning `200`.
   - **Durable Outbox (`services/outboundWorker.ts`)**: Persists outbound messages (`messages`) and jobs (`outbound_jobs`) in MongoDB before returning `202`. Uses `Idempotency-Key`, 5-second HTTP timeout (safe against Pigeon's 12-second slow responses), 12-second MongoDB lease (`lockedUntil`) for crash/failover recovery, shared Redis rate limiting/cool-off, exponential backoff, and permanent failure handling on non-429 4xx responses.
   - **WebSockets + Replay (`ws.ts`, `events.ts`)**: Authenticates upgrades via session cookie and workspace membership, assigns strictly monotonic workspace-scoped `seq` numbers under a Redis lock, persists history in `workspace_events`, and seamlessly replays missed frames (`?after=<seq>`) while buffering live Pub/Sub frames to prevent gaps or duplicates.
   - **Frontend (`scaffold/web/src/`)**: React + TypeScript + Vite SaaS support inbox with OIDC login, workspace switcher, conversation list with cursor pagination and filters, live WebSocket updates with reconnection replay, message composer with delivery status badges, atomic claim/release/reassign/close/reopen controls, search, and E2EE private notes (`PROTOCOL.md`).
   - **Tests (`scaffold/server/src/tests/webhook.test.ts`)**: Unit tests for webhook signature verification, timestamp boundaries, and monotonic status rank ordering.

## Key Assumptions & Tradeoffs

- **Standalone MongoDB**: Because `docker-compose.yml` runs MongoDB as a single node (not a replica set), multi-document transactions are unavailable. Crash safety and concurrency are achieved through single-document atomic operations (`findOneAndUpdate`, `insertOne` with unique indexes) and idempotent upserts (`messages` + `outbound_jobs` before `202`; `messages` before `webhook_events` and `200`).
- **Rate Limiter Margin**: Pigeon enforces a bucket of 8 sends refilling at 4/sec per workspace. Our Redis Lua limiter uses capacity 7 and refill 3.6/sec across all instances to avoid hitting 429s under normal bursts while respecting `Retry-After` + 200ms buffer whenever a 429 occurs.
- **Search**: Implemented workspace-scoped message/contact search directly in MongoDB so search works reliably without requiring the optional 1.5 GB Elasticsearch container.
- **Cut / Deferred**: Paybox bonus billing (`BONUS_BILLING.md`) and Elasticsearch indexing were intentionally deferred to prioritize core reliability, tenant isolation, and assessment readiness.

## Verification & Known Limitations

- **Official Assessment (`npm run check:full`)**: Executed in WSL2 Ubuntu (Node.js v22.21.1) against the Docker Compose services (`mongo`, `redis`, `pigeon`, `idp`, `paybox`). Scored **75 of 75** (`level 1: 24/24`, `level 2: 14/14`, `level 3: 22/22`, `level 5: 15/15`), recorded in `CHECK_REPORT.json`.
- **Unit & Type Checks**: `npm --prefix scaffold/server test` (4/4 passing), `npm --prefix scaffold/server run typecheck`, `npm --prefix scaffold/web run typecheck`, and `npm --prefix scaffold/web run build` all pass.
- **Windows Harness Note**: `harness/check.js` uses `sh` and POSIX process-group killing (`process.kill(-pid, 'SIGKILL')`), which is supported on Linux/WSL2 but throws `ESRCH` on native Windows Node.js; running `npm run check:full` in WSL2 Ubuntu (with Node 22 and port `4001` free) exercises the exact unmodified harness cleanly while keeping the Windows host workflow intact.
- **E2EE Key Rotation**: Removing an agent from a workspace in the IdP revokes future server API access, not previously unwrapped workspace keys (`PROTOCOL.md`).
