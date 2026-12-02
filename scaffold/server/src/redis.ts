import crypto from 'node:crypto';
import { Redis } from 'ioredis';
import { config } from './config.js';

let redis: Redis | undefined;
let subscriber: Redis | undefined;

export function getRedis(): Redis {
  if (!redis) {
    redis = new Redis(config.redisUrl, {
      lazyConnect: false,
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
    });
    redis.on('error', (err) => {
      console.error('[redis] error:', err.message);
    });
  }
  return redis;
}

export function getSubscriber(): Redis {
  if (!subscriber) {
    subscriber = new Redis(config.redisUrl, {
      lazyConnect: false,
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });
    subscriber.on('error', (err) => {
      console.error('[redis-sub] error:', err.message);
    });
  }
  return subscriber;
}

export async function closeRedis(): Promise<void> {
  await Promise.all([
    redis ? redis.quit().catch(() => redis?.disconnect()) : Promise.resolve(),
    subscriber ? subscriber.quit().catch(() => subscriber?.disconnect()) : Promise.resolve(),
  ]);
  redis = undefined;
  subscriber = undefined;
}

// Atomic distributed lock acquire/release
const RELEASE_LOCK_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
else
  return 0
end
`;

export async function acquireLock(key: string, ttlMs: number, waitMs = 1500): Promise<string | null> {
  const r = getRedis();
  const token = crypto.randomBytes(12).toString('hex');
  const deadline = Date.now() + waitMs;
  while (true) {
    const ok = await r.set(key, token, 'PX', ttlMs, 'NX');
    if (ok === 'OK') return token;
    if (Date.now() >= deadline) return null;
    await new Promise((res) => setTimeout(res, 4 + Math.floor(Math.random() * 6)));
  }
}

export async function releaseLock(key: string, token: string): Promise<void> {
  const r = getRedis();
  await r.eval(RELEASE_LOCK_LUA, 1, key, token).catch(() => {});
}

// Atomic shared per-workspace Pigeon rate limiter + Retry-After cool-off check.
// Pigeon allows bucket=8, refill=4/sec, and enforces a 2s cool-off on 429.
// We use slightly conservative bucket=7, refill=3.6/sec across all instances
// so normal bursts never even trigger a 429, while still draining fast.
const PIGEON_RATE_LUA = `
local bucketKey = KEYS[1]
local coolOffKey = KEYS[2]
local outageKey = KEYS[3]
local now = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local refillPerSec = tonumber(ARGV[3])

local coolUntil = tonumber(redis.call('get', coolOffKey) or '0')
if coolUntil > now then
  return {0, coolUntil - now, 'cooloff'}
end

local outageUntil = tonumber(redis.call('get', outageKey) or '0')
if outageUntil > now then
  return {0, outageUntil - now, 'outage'}
end

local data = redis.call('hmget', bucketKey, 'tokens', 'at')
local tokens = tonumber(data[1])
local at = tonumber(data[2])

if tokens == nil or at == nil then
  tokens = capacity
  at = now
else
  local elapsed = math.max(0, now - at) / 1000.0
  tokens = math.min(capacity, tokens + elapsed * refillPerSec)
  at = now
end

if tokens < 1.0 then
  redis.call('hmset', bucketKey, 'tokens', tokens, 'at', at)
  redis.call('pexpire', bucketKey, 60000)
  local waitMs = math.ceil(((1.0 - tokens) / refillPerSec) * 1000)
  return {0, math.max(50, waitMs), 'ratelimit'}
end

tokens = tokens - 1.0
redis.call('hmset', bucketKey, 'tokens', tokens, 'at', at)
redis.call('pexpire', bucketKey, 60000)
return {1, 0, 'ok'}
`;

export async function acquirePigeonSlot(workspace: string): Promise<{ allowed: boolean; waitMs: number; reason: string }> {
  const r = getRedis();
  const now = Date.now();
  const res = (await r.eval(
    PIGEON_RATE_LUA,
    3,
    `pigeon:bucket:${workspace}`,
    `pigeon:cooloff:${workspace}`,
    `pigeon:outage:${workspace}`,
    String(now),
    '7',
    '3.6',
  )) as [number, number, string];
  return {
    allowed: Number(res[0]) === 1,
    waitMs: Number(res[1]) || 0,
    reason: String(res[2] || 'ok'),
  };
}

export async function setPigeonCoolOff(workspace: string, retryAfterSeconds: number): Promise<number> {
  const r = getRedis();
  const waitMs = Math.max(1000, Math.ceil(retryAfterSeconds * 1000)) + 200; // +200ms safety buffer
  const until = Date.now() + waitMs;
  // Set cool-off timestamp atomically to max(existing, until)
  const lua = `
    local cur = tonumber(redis.call('get', KEYS[1]) or '0')
    local nxt = tonumber(ARGV[1])
    if nxt > cur then
      redis.call('set', KEYS[1], tostring(nxt), 'PX', tonumber(ARGV[2]))
      redis.call('hset', KEYS[2], 'tokens', '0', 'at', ARGV[3])
      return nxt
    end
    return cur
  `;
  await r.eval(lua, 2, `pigeon:cooloff:${workspace}`, `pigeon:bucket:${workspace}`, String(until), String(waitMs + 1000), String(Date.now()));
  return waitMs;
}

export async function recordPigeon503(workspace: string): Promise<number> {
  const r = getRedis();
  const streak = await r.incr(`pigeon:outage_streak:${workspace}`);
  await r.expire(`pigeon:outage_streak:${workspace}`, 30);
  // First 503 might be random 7% glitch: wait 400ms.
  // Consecutive 503s indicate an outage: shared backoff 1s -> 2s -> 3s across all instances.
  if (streak >= 2) {
    const backoffMs = Math.min(3000, streak * 700);
    const until = Date.now() + backoffMs;
    await r.set(`pigeon:outage:${workspace}`, String(until), 'PX', backoffMs + 500);
    return backoffMs;
  }
  return 400;
}

export async function clearPigeon503(workspace: string): Promise<void> {
  const r = getRedis();
  await r.del(`pigeon:outage_streak:${workspace}`, `pigeon:outage:${workspace}`).catch(() => {});
}

export async function clearAppRedisKeys(): Promise<void> {
  const r = getRedis();
  const prefixes = ['pigeon:*', 'lock:*', 'oidc:*'];
  for (const pattern of prefixes) {
    let cursor = '0';
    do {
      const [next, keys] = await r.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
      cursor = next;
      if (keys.length > 0) {
        await r.del(...keys);
      }
    } while (cursor !== '0');
  }
}
