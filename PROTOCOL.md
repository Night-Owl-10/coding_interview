# End-to-End Encrypted Private Notes Protocol

Switchboard supports client-side end-to-end encrypted (E2EE) internal notes on conversations so that support agents in a workspace can collaborate without exposing note plaintext to the Switchboard server or database.

## 1. Key Hierarchy & Who Holds Which Key

| Key | Type | Where Generated & Held | Purpose |
| --- | --- | --- | --- |
| **Agent Identity Keypair** (`K_id_priv`, `K_id_pub`) | ECDH P-256 | Generated in the browser (`crypto.subtle`) and stored in `localStorage` (`sb_e2ee_id_<sub>_<workspace>`). Private key never leaves the browser. Public key JWK is uploaded to `/api/e2ee/keys`. | Enables asynchronous key sharing of the workspace note key between agents in the same workspace. |
| **Workspace Note Key** (`K_ws`) | AES-256-GCM (256-bit) | Generated in an agent's browser (`crypto.subtle`) or derived client-side from a shared workspace passphrase via PBKDF2-SHA256 (100,000 iterations, salt `switchboard-e2ee-notes-v1:<workspace>`). Held only in browser memory and `localStorage`. | Encrypts and decrypts all private notes in that workspace. |
| **Pairwise Wrap Key** (`K_wrap`) | AES-256-GCM (256-bit) | Derived ephemerally in the browser via ECDH between sender's `K_id_priv` and recipient's `K_id_pub`. | Wraps `K_ws` for another workspace member so they can unwrap it locally and store it on their device. |

## 2. Encryption & Key Sharing Flow

1. **Key Registration**: On loading a workspace, each agent's browser ensures an ECDH P-256 keypair exists locally and publishes `K_id_pub` to `POST /api/e2ee/keys`.
2. **Workspace Key Creation / Recovery**:
   - An agent initializes a random 256-bit `K_ws` (or unlocks using an out-of-band workspace passphrase via PBKDF2-SHA256).
   - To share `K_ws` with teammates, the unlocked agent's browser fetches registered `K_id_pub` entries from `GET /api/e2ee/keys`, derives a pairwise ECDH AES-GCM wrap key for each teammate, encrypts `K_ws` with a fresh 96-bit IV and AAD `workspace`, and uploads the wrapped envelope to `POST /api/e2ee/wrap`.
3. **Note Encryption**:
   - Before calling `POST /api/conversations/:contact/notes`, the browser generates a fresh random 96-bit `iv` and encrypts the UTF-8 plaintext with `AES-256-GCM` using `K_ws` and Additional Authenticated Data `AAD = "${workspace}|${contact}|${authorSub}"` (binding ciphertext to the workspace, conversation, and author).
4. **Note Decryption**:
   - The browser fetches ciphertext envelopes from `GET /api/conversations/:contact/notes` and decrypts locally with `K_ws` and matching `AAD`.

## 3. What the Server Stores

In MongoDB (`private_notes` and `workspace_key_envelopes`), the server stores ONLY:
- `private_notes`: `{ _id, workspace, conversationId, contact, authorSub, authorName, encrypted: true, alg: "AES-256-GCM", iv, ciphertext, keyVersion, createdAt }`.
- `workspace_key_envelopes`: `{ _id, workspace, sub, publicKeyJwk, wrappedWorkspaceKey, wrappedBySub, keyVersion, updatedAt }`.

The server **never** receives plaintext note contents, `K_ws`, `K_id_priv`, or any workspace passphrase.

## 4. Three Attacks This Scheme Does NOT Stop

1. **Compromised Server / Malicious JavaScript Delivery (Active Server Attack)**: Because the web client JavaScript is served by the Switchboard server (and lacks Subresource Integrity / independent client binary verification), a compromised server could serve modified JS to exfiltrate `K_ws`, `K_id_priv`, or plaintext notes from agents' browsers.
2. **XSS or Local Device Compromise**: `K_ws` and `K_id_priv` are stored in browser `localStorage` and memory. Any Cross-Site Scripting (XSS) vulnerability or malicious browser extension running on the origin can read those keys and decrypt all workspace notes.
3. **Malicious Insider / Post-Revocation Access & Lack of Forward Secrecy**: Any agent who has previously been granted `K_ws` can copy and retain it (and all notes encrypted under that `keyVersion`). Removing an agent from the workspace in the IdP revokes future API access, but does not cryptographically rotate `K_ws` for historical notes or prevent an insider from leaking notes they already read.
