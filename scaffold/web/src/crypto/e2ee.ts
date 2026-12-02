// Client-side End-to-End Encryption (Web Crypto API) for Workspace Private Notes.
// The server only ever stores AES-256-GCM ciphertext + IV + ECDH-wrapped key envelopes.
// Plaintext notes and raw workspace keys never leave the browser.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function getOrCreateIdentityKeyPair(sub: string, workspace: string): Promise<{
  publicKeyJwk: JsonWebKey;
  privateKey: CryptoKey;
}> {
  const storageKey = `sb_e2ee_id_${sub}_${workspace}`;
  const existingRaw = localStorage.getItem(storageKey);
  if (existingRaw) {
    try {
      const parsed = JSON.parse(existingRaw) as { publicKeyJwk: JsonWebKey; privateKeyJwk: JsonWebKey };
      const privateKey = await crypto.subtle.importKey(
        'jwk',
        parsed.privateKeyJwk,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        ['deriveKey'],
      );
      return { publicKeyJwk: parsed.publicKeyJwk, privateKey };
    } catch {
      // regenerate if corrupted
    }
  }

  const pair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveKey'],
  );
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privateKeyJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  localStorage.setItem(storageKey, JSON.stringify({ publicKeyJwk, privateKeyJwk }));
  return { publicKeyJwk, privateKey: pair.privateKey };
}

export async function generateWorkspaceNoteKey(): Promise<{ key: CryptoKey; rawB64: string }> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
  return { key, rawB64: toBase64(raw) };
}

export async function deriveWorkspaceKeyFromPassphrase(passphrase: string, workspace: string): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: encoder.encode(`switchboard-e2ee-notes-v1:${workspace}`),
      iterations: 100_000,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  );
}

export async function exportWorkspaceKeyB64(key: CryptoKey): Promise<string> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
  return toBase64(raw);
}

export async function importWorkspaceKeyB64(rawB64: string): Promise<CryptoKey> {
  const bytes = fromBase64(rawB64);
  return crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

export function loadLocalWorkspaceKeyB64(workspace: string): string | null {
  return localStorage.getItem(`sb_ws_notekey_${workspace}`);
}

export function saveLocalWorkspaceKeyB64(workspace: string, rawB64: string): void {
  localStorage.setItem(`sb_ws_notekey_${workspace}`, rawB64);
}

async function deriveSharedWrapKey(myPrivateKey: CryptoKey, peerPublicKeyJwk: JsonWebKey, workspace: string): Promise<CryptoKey> {
  const peerPub = await crypto.subtle.importKey(
    'jwk',
    peerPublicKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  return crypto.subtle.deriveKey(
    { name: 'ECDH', public: peerPub },
    myPrivateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function wrapWorkspaceKeyForPeer(params: {
  workspace: string;
  workspaceKey: CryptoKey;
  myPrivateKey: CryptoKey;
  peerPublicKeyJwk: JsonWebKey;
}): Promise<string> {
  const wrapKey = await deriveSharedWrapKey(params.myPrivateKey, params.peerPublicKeyJwk, params.workspace);
  const rawWsKey = new Uint8Array(await crypto.subtle.exportKey('raw', params.workspaceKey));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(params.workspace) },
      wrapKey,
      rawWsKey,
    ),
  );
  return JSON.stringify({ iv: toBase64(iv), ct: toBase64(ct) });
}

export async function unwrapWorkspaceKeyFromPeer(params: {
  workspace: string;
  wrappedPayload: string;
  myPrivateKey: CryptoKey;
  senderPublicKeyJwk: JsonWebKey;
}): Promise<{ key: CryptoKey; rawB64: string }> {
  const { iv, ct } = JSON.parse(params.wrappedPayload) as { iv: string; ct: string };
  const wrapKey = await deriveSharedWrapKey(params.myPrivateKey, params.senderPublicKeyJwk, params.workspace);
  const plainRaw = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(iv), additionalData: encoder.encode(params.workspace) },
      wrapKey,
      fromBase64(ct),
    ),
  );
  const key = await crypto.subtle.importKey('raw', plainRaw, { name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ]);
  return { key, rawB64: toBase64(plainRaw) };
}

export async function encryptNote(params: {
  workspace: string;
  contact: string;
  authorSub: string;
  plaintext: string;
  workspaceKey: CryptoKey;
}): Promise<{ iv: string; ciphertext: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = encoder.encode(`${params.workspace}|${params.contact}|${params.authorSub}`);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad },
      params.workspaceKey,
      encoder.encode(params.plaintext),
    ),
  );
  return { iv: toBase64(iv), ciphertext: toBase64(ct) };
}

export async function decryptNote(params: {
  workspace: string;
  contact: string;
  authorSub: string;
  iv: string;
  ciphertext: string;
  workspaceKey: CryptoKey;
}): Promise<string> {
  const aad = encoder.encode(`${params.workspace}|${params.contact}|${params.authorSub}`);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(params.iv), additionalData: aad },
    params.workspaceKey,
    fromBase64(params.ciphertext),
  );
  return decoder.decode(plain);
}
