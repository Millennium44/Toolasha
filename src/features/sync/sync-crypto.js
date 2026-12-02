/**
 * Passphrase encryption for the sync payload.
 *
 * What this protects, and what it cannot: a "secret" gist is unlisted, not
 * access-controlled — anyone holding the URL (or a leaked token) can read it,
 * and the payload is otherwise plain JSON of everything the script knows.
 * Encrypting with a passphrase makes the gist side unreadable without it. The
 * passphrase itself is a setting, stored in this browser's database in plain
 * text exactly like the token — so this is protection for the *GitHub* side,
 * not against something that can already read the page.
 *
 * AES-256-GCM under a PBKDF2-SHA-256 key. GCM because its auth tag turns a
 * wrong passphrase (or a tampered gist) into a clean failure instead of
 * plausible-looking garbage being fed to the importer. The KDF parameters ride
 * in the manifest so they can be raised later without stranding old gists.
 */

import { GistError } from './gist-client.js';

/** PBKDF2 rounds for newly written gists (OWASP's SHA-256 floor) */
export const KDF_ITERATIONS = 310_000;

/** Accepted PBKDF2 range for pulled gists, bounded to prevent a hostile manifest freezing the page. */
export const MIN_KDF_ITERATIONS = 100_000;
export const MAX_KDF_ITERATIONS = 2_000_000;

const SALT_BYTES = 16;
const IV_BYTES = 12;

/** The one WebCrypto handle, or null where the API is missing */
function subtle() {
    return globalThis.crypto?.subtle ?? null;
}

/**
 * Bytes to base64, in slices — `String.fromCharCode(...whole)` overflows the
 * argument limit on a payload of any real size.
 * @param {Uint8Array} bytes - Raw bytes
 * @returns {string} Base64 text
 */
export function bytesToBase64(bytes) {
    let binary = '';
    const SLICE = 0x8000;
    for (let start = 0; start < bytes.length; start += SLICE) {
        binary += String.fromCharCode(...bytes.subarray(start, start + SLICE));
    }
    return btoa(binary);
}

/**
 * Base64 to bytes.
 * @param {string} text - Base64 text
 * @returns {Uint8Array} Raw bytes
 */
export function base64ToBytes(text) {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
}

/**
 * Derive the AES key for one passphrase + salt.
 * @param {string} passphrase - The shared secret
 * @param {Uint8Array} salt - Random per-encryption salt
 * @param {number} iterations - PBKDF2 rounds
 * @returns {Promise<CryptoKey>} AES-GCM key
 */
async function deriveKey(passphrase, salt, iterations) {
    const api = subtle();
    if (!api) {
        throw new GistError('passphrase', 'This browser does not expose WebCrypto, so encrypted sync cannot run.');
    }
    const material = await api.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
    return api.deriveKey(
        { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
        material,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
    );
}

/**
 * Encrypt a payload for upload.
 *
 * Salt and IV are fresh every time, so two pushes of identical plaintext
 * produce unrelated ciphertexts — which is also why change detection hashes
 * the plaintext, never this.
 *
 * @param {string} plaintext - The payload JSON
 * @param {string} passphrase - The shared secret
 * @returns {Promise<{ciphertext: string, salt: string, iv: string, iterations: number,
 *   algorithm: string, kdf: string}>} Everything the manifest needs, base64-encoded
 */
export async function encryptText(plaintext, passphrase) {
    return encryptBytes(new TextEncoder().encode(plaintext), passphrase);
}

/**
 * Encrypt raw bytes — the path a compressed payload takes, since gzip output
 * is not text. Same envelope as {@link encryptText}.
 * @param {Uint8Array} bytes - The payload bytes
 * @param {string} passphrase - The shared secret
 * @returns {Promise<{ciphertext: string, salt: string, iv: string, iterations: number,
 *   algorithm: string, kdf: string}>} Everything the manifest needs, base64-encoded
 */
export async function encryptBytes(bytes, passphrase) {
    const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const key = await deriveKey(passphrase, salt, KDF_ITERATIONS);

    const sealed = await subtle().encrypt({ name: 'AES-GCM', iv }, key, bytes);

    return {
        ciphertext: bytesToBase64(new Uint8Array(sealed)),
        salt: bytesToBase64(salt),
        iv: bytesToBase64(iv),
        iterations: KDF_ITERATIONS,
        algorithm: 'AES-256-GCM',
        kdf: 'PBKDF2-SHA-256',
    };
}

/**
 * Decrypt a pulled payload.
 *
 * A wrong passphrase and a tampered gist are indistinguishable here — GCM's
 * auth check fails for both — so the error says to check the passphrase first,
 * that being overwhelmingly the actual cause.
 *
 * @param {{ciphertext: string, salt: string, iv: string, iterations: number}} sealed - From the manifest + chunks
 * @param {string} passphrase - The shared secret
 * @returns {Promise<string>} The payload JSON
 */
export async function decryptText(sealed, passphrase) {
    return new TextDecoder().decode(await decryptBytes(sealed, passphrase));
}

/**
 * Decrypt to raw bytes — what a compressed payload needs, since the plaintext
 * under the seal is gzip, not text. Same failure semantics as
 * {@link decryptText}.
 * @param {{ciphertext: string, salt: string, iv: string, iterations: number}} sealed - From the manifest + chunks
 * @param {string} passphrase - The shared secret
 * @returns {Promise<Uint8Array>} The payload bytes
 */
export async function decryptBytes(sealed, passphrase) {
    const { ciphertext, salt, iv } = sealed || {};
    const iterations = Number(sealed?.iterations);
    const algorithm = sealed?.algorithm;
    const kdf = sealed?.kdf;
    if (
        typeof ciphertext !== 'string' ||
        typeof salt !== 'string' ||
        typeof iv !== 'string' ||
        !Number.isSafeInteger(iterations) ||
        iterations < MIN_KDF_ITERATIONS ||
        iterations > MAX_KDF_ITERATIONS ||
        (algorithm !== undefined && algorithm !== 'AES-256-GCM') ||
        (kdf !== undefined && kdf !== 'PBKDF2-SHA-256')
    ) {
        throw new GistError('parse', 'The sync gist’s encryption record is incomplete. Push again to replace it.');
    }

    let saltBytes, ivBytes, cipherBytes;
    try {
        saltBytes = base64ToBytes(salt);
        ivBytes = base64ToBytes(iv);
        cipherBytes = base64ToBytes(ciphertext);
    } catch {
        throw new GistError('parse', 'The sync gist’s encrypted payload is corrupt. Push again to replace it.');
    }

    // Exact nonce sizes are part of the envelope format. AES-GCM ciphertext
    // must also contain at least its 16-byte authentication tag.
    if (saltBytes.length !== SALT_BYTES || ivBytes.length !== IV_BYTES || cipherBytes.length < 16) {
        throw new GistError('parse', 'The sync gist’s encrypted payload is corrupt. Push again to replace it.');
    }

    const key = await deriveKey(passphrase, saltBytes, iterations);
    try {
        const opened = await subtle().decrypt({ name: 'AES-GCM', iv: ivBytes }, key, cipherBytes);
        return new Uint8Array(opened);
    } catch {
        throw new GistError(
            'passphrase',
            'The gist could not be decrypted — the sync passphrase here does not match the one it was pushed with.'
        );
    }
}

/**
 * Keys a split gist was derived for, by iterations, salt and passphrase: one PBKDF2 run per salt for the
 * life of the page, not one per part (a split gist has dozens) and not one per push.
 */
const splitKeyCache = new Map();

/** How many derivations {@link splitKeyCache} keeps */
const SPLIT_KEY_CACHE_MAX = 4;

/** What a split manifest's key check is the MAC of */
const SPLIT_CHECK_LABEL = 'toolasha-split-check';

/**
 * Hex of a byte buffer.
 * @param {ArrayBuffer|Uint8Array} buffer - Bytes
 * @returns {string} Lowercase hex
 */
function toHex(buffer) {
    return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The keys of a split gist, from one PBKDF2 run: an AES-GCM key that seals every part, and an HMAC key that
 * names them. The part hashes are keyed so that a gist's file names and manifest say nothing about a
 * plaintext anyone could guess and hash, and so that a different passphrase names every part differently
 * (nothing sealed under another key is ever taken as already uploaded). `check` is a MAC of a fixed label,
 * kept in the manifest: a passphrase that does not match is caught before any part is downloaded.
 *
 * The salt is kept from one push to the next (the writer passes the gist's own), so the part names stay
 * stable; a fresh salt names every part anew.
 * @param {string} passphrase - The shared secret
 * @param {string|null} [salt] - Base64 salt to derive with; null draws a fresh one
 * @param {number} [iterations] - PBKDF2 rounds
 * @returns {Promise<{aes: CryptoKey, mac: CryptoKey, salt: string, iterations: number, check: string}>} Keys
 * @throws {GistError} `parse` for a salt or round count outside the format, `passphrase` without WebCrypto
 */
export async function deriveSplitKeys(passphrase, salt = null, iterations = KDF_ITERATIONS) {
    const api = subtle();
    if (!api) {
        throw new GistError('passphrase', 'This browser does not expose WebCrypto, so encrypted sync cannot run.');
    }
    if (!Number.isSafeInteger(iterations) || iterations < MIN_KDF_ITERATIONS || iterations > MAX_KDF_ITERATIONS) {
        throw new GistError('parse', 'The sync gist’s encryption record is incomplete. Push again to replace it.');
    }
    let saltBytes;
    if (salt === null) {
        saltBytes = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    } else {
        try {
            saltBytes = base64ToBytes(String(salt));
        } catch {
            saltBytes = null;
        }
        if (!saltBytes || saltBytes.length !== SALT_BYTES) {
            throw new GistError('parse', 'The sync gist’s encryption record is incomplete. Push again to replace it.');
        }
    }
    const saltText = bytesToBase64(saltBytes);
    const cacheKey = `${iterations}|${saltText}|${passphrase}`;
    const cached = splitKeyCache.get(cacheKey);
    if (cached) return cached;

    const pending = (async () => {
        const material = await api.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, [
            'deriveBits',
        ]);
        // One PBKDF2 block (256 bits), then HKDF for the two keys: an attacker testing a guess pays the same
        // rounds the defender did, where a 512-bit output costs the defender two blocks and the attacker one
        const bits = await api.deriveBits(
            { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations },
            material,
            256
        );
        const root = await api.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
        const hkdf = (info) => ({
            name: 'HKDF',
            hash: 'SHA-256',
            salt: new Uint8Array(0),
            info: new TextEncoder().encode(info),
        });
        const aes = await api.deriveKey(hkdf('toolasha-split/aes'), root, { name: 'AES-GCM', length: 256 }, false, [
            'encrypt',
            'decrypt',
        ]);
        const mac = await api.deriveKey(
            hkdf('toolasha-split/mac'),
            root,
            { name: 'HMAC', hash: 'SHA-256', length: 256 },
            false,
            ['sign']
        );
        const check = toHex(await api.sign('HMAC', mac, new TextEncoder().encode(SPLIT_CHECK_LABEL))).slice(0, 32);
        return { aes, mac, salt: saltText, iterations, check };
    })();
    splitKeyCache.set(cacheKey, pending);
    while (splitKeyCache.size > SPLIT_KEY_CACHE_MAX) splitKeyCache.delete(splitKeyCache.keys().next().value);
    try {
        return await pending;
    } catch (error) {
        splitKeyCache.delete(cacheKey);
        throw error;
    }
}

/** Forget every derived split key (sync switched off, another passphrase). */
export function clearSplitKeys() {
    splitKeyCache.clear();
}

/**
 * SHA-256 of a text, keyed (HMAC) when keys are given.
 * @param {string} text - Text
 * @param {{mac: CryptoKey}|null} keys - Split keys, or null for a plain hash
 * @returns {Promise<string>} 64 hex characters
 */
export async function partDigest(text, keys = null) {
    const api = subtle();
    if (!api)
        throw new GistError('passphrase', 'This browser does not expose WebCrypto, so the split sync cannot run.');
    const bytes = new TextEncoder().encode(text);
    return toHex(keys ? await api.sign('HMAC', keys.mac, bytes) : await api.digest('SHA-256', bytes));
}

/**
 * Seal one part's bytes under the split key: a fresh IV, carried in the file itself (`<iv>:<ciphertext>`, both
 * base64), so the file reads the same whichever device wrote it last.
 * @param {Uint8Array} bytes - The part's bytes
 * @param {{aes: CryptoKey}} keys - Split keys
 * @returns {Promise<string>} The file's content
 */
export async function sealPart(bytes, keys) {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const sealed = await subtle().encrypt({ name: 'AES-GCM', iv }, keys.aes, bytes);
    return `${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(sealed))}`;
}

/**
 * Open a part sealed by {@link sealPart}.
 * @param {string} content - The file's content
 * @param {{aes: CryptoKey}} keys - Split keys
 * @returns {Promise<Uint8Array>} The part's bytes
 * @throws {GistError} `parse` for a file not in the format, `passphrase` when the seal does not open
 */
export async function openPart(content, keys) {
    const text = typeof content === 'string' ? content : '';
    const colon = text.indexOf(':');
    let ivBytes, cipherBytes;
    try {
        if (colon < 0) throw new Error('no separator');
        ivBytes = base64ToBytes(text.slice(0, colon));
        cipherBytes = base64ToBytes(text.slice(colon + 1));
    } catch {
        throw new GistError(
            'parse',
            'A part of the sync gist is not in the encrypted format. Push again to replace it.'
        );
    }
    if (ivBytes.length !== IV_BYTES || cipherBytes.length < 16) {
        throw new GistError(
            'parse',
            'A part of the sync gist is not in the encrypted format. Push again to replace it.'
        );
    }
    try {
        return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: ivBytes }, keys.aes, cipherBytes));
    } catch {
        throw new GistError(
            'passphrase',
            'The gist could not be decrypted — the sync passphrase here does not match the one it was pushed with.'
        );
    }
}

export default {
    KDF_ITERATIONS,
    MIN_KDF_ITERATIONS,
    MAX_KDF_ITERATIONS,
    encryptText,
    encryptBytes,
    decryptText,
    decryptBytes,
    bytesToBase64,
    base64ToBytes,
    deriveSplitKeys,
    clearSplitKeys,
    partDigest,
    sealPart,
    openPart,
};
