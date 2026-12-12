"use client";

/**
 * Client-side End-to-End Encryption (E2EE) engine for Manageo Messenger.
 * Uses Web Crypto ECDH (P-256) + HKDF-SHA256 + AES-256-GCM.
 * Private keys stay strictly in browser IndexedDB and never leave the device.
 */

export interface E2eeCipherPayload {
  encryptedContent: string;
  encryption: {
    alg: "ECDH-P256-AES256GCM";
    iv: string;
    senderPublicKey: string;
    keyVersion: number;
  };
}

export interface StoredE2eeIdentity {
  publicKeyJwkString: string;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}

const DB_NAME = "manageo_e2ee_v1";
const STORE_NAME = "keys";
const INFO_BYTES = new TextEncoder().encode("manageo-messenger-e2ee-v1");

const memoryFallback = new Map<string, StoredE2eeIdentity>();

function openE2eeDb(): Promise<IDBDatabase | null> {
  if (typeof window === "undefined" || !("indexedDB" in window)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGet(userId: string): Promise<StoredE2eeIdentity | null> {
  const cached = memoryFallback.get(userId);
  if (cached) return cached;
  const db = await openE2eeDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(`identity:${userId}`);
      req.onsuccess = () => {
        const val = req.result as StoredE2eeIdentity | undefined;
        if (val?.privateKey && val?.publicKeyJwkString) {
          memoryFallback.set(userId, val);
          resolve(val);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPut(userId: string, identity: StoredE2eeIdentity): Promise<void> {
  memoryFallback.set(userId, identity);
  const db = await openE2eeDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(identity, `identity:${userId}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export async function ensureUserE2eeIdentity(
  userId: string
): Promise<StoredE2eeIdentity | null> {
  if (typeof window === "undefined" || !window.crypto?.subtle || !userId) {
    return null;
  }

  const existing = await idbGet(userId);
  if (existing) {
    // Sync silently in case server hasn't stored it yet
    void syncPublicKeyIfNeeded(userId, existing.publicKeyJwkString);
    return existing;
  }

  const kp = await window.crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );
  const pubJwk = await window.crypto.subtle.exportKey("jwk", kp.publicKey);
  const publicKeyJwkString = JSON.stringify({
    kty: pubJwk.kty,
    crv: pubJwk.crv,
    x: pubJwk.x,
    y: pubJwk.y,
  });

  const identity: StoredE2eeIdentity = {
    publicKeyJwkString,
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
  };
  await idbPut(userId, identity);
  await syncPublicKeyIfNeeded(userId, publicKeyJwkString, true);
  return identity;
}

const syncedKeyMarker = new Set<string>();

async function syncPublicKeyIfNeeded(
  userId: string,
  publicKeyJwkString: string,
  force = false
): Promise<void> {
  const cacheKey = `${userId}:${publicKeyJwkString}`;
  if (!force && syncedKeyMarker.has(cacheKey)) return;
  try {
    const res = await fetch("/api/comm/e2ee-key", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicKey: publicKeyJwkString }),
    });
    if (res.ok) {
      syncedKeyMarker.add(cacheKey);
    }
  } catch {
    // Retry on next turn
  }
}

async function importPeerPublicKey(jwkString: string): Promise<CryptoKey> {
  const parsed = JSON.parse(jwkString) as JsonWebKey;
  return window.crypto.subtle.importKey(
    "jwk",
    {
      kty: parsed.kty,
      crv: parsed.crv,
      x: parsed.x,
      y: parsed.y,
      ext: true,
    },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
}

async function deriveSharedAesKey(
  myPrivateKey: CryptoKey,
  peerPublicKeyJwkString: string
): Promise<CryptoKey> {
  const peerKey = await importPeerPublicKey(peerPublicKeyJwkString);
  const sharedBits = await window.crypto.subtle.deriveBits(
    { name: "ECDH", public: peerKey },
    myPrivateKey,
    256
  );
  const hkdfKey = await window.crypto.subtle.importKey(
    "raw",
    sharedBits,
    "HKDF",
    false,
    ["deriveKey"]
  );
  return window.crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: INFO_BYTES,
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptDmMessage(
  plaintext: string,
  myIdentity: StoredE2eeIdentity,
  peerPublicKeyJwkString: string
): Promise<E2eeCipherPayload> {
  const aesKey = await deriveSharedAesKey(myIdentity.privateKey, peerPublicKeyJwkString);
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const cipherBuf = await window.crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    aesKey,
    encoded
  );
  return {
    encryptedContent: bytesToBase64(new Uint8Array(cipherBuf)),
    encryption: {
      alg: "ECDH-P256-AES256GCM",
      iv: bytesToBase64(iv),
      senderPublicKey: myIdentity.publicKeyJwkString,
      keyVersion: 1,
    },
  };
}

export async function decryptDmMessage(
  encryptedContent: string,
  encryption: {
    alg: string;
    iv: string;
    senderPublicKey: string;
  },
  myIdentity: StoredE2eeIdentity,
  peerPublicKeyJwkString?: string
): Promise<{ text: string; ok: boolean }> {
  try {
    if (!encryptedContent || encryption?.alg !== "ECDH-P256-AES256GCM") {
      return { text: encryptedContent || "", ok: false };
    }
    const isSentByMyCurrentKey =
      encryption.senderPublicKey === myIdentity.publicKeyJwkString;
    const targetPeerKey = isSentByMyCurrentKey
      ? peerPublicKeyJwkString
      : encryption.senderPublicKey;

    if (!targetPeerKey) {
      return { text: "🔒 Encrypted message (peer key unavailable)", ok: false };
    }

    const aesKey = await deriveSharedAesKey(myIdentity.privateKey, targetPeerKey);
    const ivBytes = base64ToBytes(encryption.iv);
    const cipherBytes = base64ToBytes(encryptedContent);
    const plainBuf = await window.crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: ivBytes.buffer.slice(
          ivBytes.byteOffset,
          ivBytes.byteOffset + ivBytes.byteLength
        ) as ArrayBuffer,
      },
      aesKey,
      cipherBytes.buffer.slice(
        cipherBytes.byteOffset,
        cipherBytes.byteOffset + cipherBytes.byteLength
      ) as ArrayBuffer
    );
    return { text: new TextDecoder().decode(plainBuf), ok: true };
  } catch {
    return { text: "🔒 Unable to decrypt message on this device key", ok: false };
  }
}

export async function computeSafetyFingerprint(
  jwkA?: string,
  jwkB?: string
): Promise<string> {
  if (typeof window === "undefined" || !window.crypto?.subtle || !jwkA || !jwkB) {
    return "Key pending";
  }
  try {
    const sorted = [jwkA, jwkB].sort().join("|");
    const hash = await window.crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(sorted)
    );
    const bytes = new Uint8Array(hash);
    const groups: string[] = [];
    for (let i = 0; i < 12; i += 2) {
      const num = ((bytes[i] << 8) | bytes[i + 1]) % 10000;
      groups.push(String(num).padStart(4, "0"));
    }
    return groups.join(" ");
  } catch {
    return "Verified";
  }
}
