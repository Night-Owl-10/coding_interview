# Switchboard

Multi-tenant customer support inbox built with Express + TypeScript, React + Vite, MongoDB, Redis, and WebSockets.

## Prerequisites

- Node.js 22+
- Docker & Docker Compose (for MongoDB, Redis, Pigeon, Mock IdP, Paybox)

## Quick Start (Clean Clone)

```bash
# 1. Start MongoDB, Redis, Pigeon (:4010), Mock IdP (:4020), Paybox (:4030)
npm run up

# 2. Verify services
npm run doctor

# 3. Install dependencies and build the frontend
npm run scaffold:install && npm --prefix scaffold/web run build

# 4. Start Switchboard server (defaults to PORT=4000)
npm run start:server
```

Open `http://localhost:4000` (or run `npm run scaffold:web` for Vite dev server on `http://localhost:5173`).

## Running Checks & Tests

Stop any running Switchboard dev server before running the automated assessment checks (the harness starts its own instances behind a load balancer on `:4000`):

```bash
npm --prefix scaffold/server test   # Unit tests for signature verification and status ordering
npm run check                        # Level 1 automated check
npm run check:full                   # Levels 1, 2, 3, and 5; writes CHECK_REPORT.json
```

## Architecture Summary

- **Authentication**: OpenID Connect Authorization Code Flow + PKCE (`S256`), RS256 ID token verification via JWKS, Redis-backed sessions (`session:<sid>`), HMAC-signed HttpOnly cookies.
- **Tenant Isolation**: Every conversation, message, assignment, private note, key envelope, and WebSocket stream is scoped by `workspace` and enforced against the authenticated user's `workspaces` claim.
- **Webhook Reliability (`POST /webhooks/pigeon`)**: Raw-body HMAC-SHA256 verification (`t=<sec>,v1=<hex>`), 5-minute replay window, `400` on invalid JSON, `200` on unknown workspace/type/unknown status message, unique MongoDB indexes preventing duplicates and enforcing monotonic status transitions (`queued < sent < delivered|failed`).
- **Durable Outbox (`outbound_jobs`)**: Outbound replies are persisted to MongoDB (`messages` + `outbound_jobs`) before `202` is returned. Workers coordinate across instances via Redis Lua per-workspace token-bucket rate limiting, shared `Retry-After` cool-off, outage backoff, 12-second lease recovery (`lockedUntil`), and Pigeon `Idempotency-Key`.
- **Real-time & Replay (`GET /ws?workspace=<id>&after=<seq>`)**: Monotonically increasing per-workspace sequence numbers guarded by a Redis mutex, persisted in `workspace_events` for replay, and broadcast across instances via Redis Pub/Sub.
- **E2EE Private Notes**: Browser-side AES-256-GCM encryption + ECDH P-256 key wrapping (`PROTOCOL.md`).
