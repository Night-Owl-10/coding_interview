import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { verifyPigeonSignature } from '../routes/webhooks.js';
import { OUTBOUND_STATUS_RANK } from '../types.js';

const SECRET = 'whsec_pigeon_dev';

function sign(body: string, ts: number, secret = SECRET): string {
  const mac = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  return `t=${ts},v1=${mac}`;
}

test('verifyPigeonSignature accepts valid signature within 5 minutes', () => {
  const now = 1_700_000_000;
  const body = JSON.stringify({ id: 'evt_1', type: 'message.inbound' });
  const header = sign(body, now - 120);
  const res = verifyPigeonSignature(header, Buffer.from(body, 'utf8'), SECRET, now);
  assert.equal(res.ok, true);
});

test('verifyPigeonSignature accepts exact 300s boundary and rejects 301s old', () => {
  const now = 1_700_000_000;
  const body = Buffer.from('{"id":"evt_2"}', 'utf8');
  const atBoundary = verifyPigeonSignature(sign(body.toString('utf8'), now - 300), body, SECRET, now);
  assert.equal(atBoundary.ok, true);

  const stale = verifyPigeonSignature(sign(body.toString('utf8'), now - 301), body, SECRET, now);
  assert.deepEqual(stale, { ok: false, reason: 'timestamp_expired' });
});

test('verifyPigeonSignature rejects forged, tampered, missing, and malformed signatures', () => {
  const now = 1_700_000_000;
  const body = '{"id":"evt_3"}';

  assert.equal(verifyPigeonSignature(undefined, Buffer.from(body), SECRET, now).ok, false);
  assert.equal(verifyPigeonSignature('t=abc,v1=123', Buffer.from(body), SECRET, now).ok, false);
  assert.equal(verifyPigeonSignature(sign(body, now, 'wrong-secret'), Buffer.from(body), SECRET, now).ok, false);
  assert.equal(verifyPigeonSignature(sign(body, now), Buffer.from('{"id":"evt_4"}'), SECRET, now).ok, false);
});

test('outbound status ranks prevent delivered from regressing to sent', () => {
  assert.ok(OUTBOUND_STATUS_RANK.queued < OUTBOUND_STATUS_RANK.sent);
  assert.ok(OUTBOUND_STATUS_RANK.sent < OUTBOUND_STATUS_RANK.delivered);
  assert.equal(OUTBOUND_STATUS_RANK.delivered, OUTBOUND_STATUS_RANK.failed);
});
