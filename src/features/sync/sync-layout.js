/**
 * How a sync gist's files are laid out: the names and the manifest shape the
 * split layout adds. No imports, so the transport (`gist-client.js`) and the
 * packer (`sync-split.js`) can both read it without importing each other.
 *
 * Two layouts exist. The chunk layout (the only one before 3.97) cuts the
 * packed payload by position into `toolasha-data-NNN.json` files, so every push
 * sends the whole backup again. The split layout cuts the plaintext payload at
 * record boundaries into parts, packs each on its own, and names each file by
 * the hash of its plaintext: a push then sends only the parts whose text
 * changed, and the manifest lists the exact file of every part in order.
 *
 * A split manifest keeps `toolashaSync: 1` and writes `chunks: 0`. A build that
 * predates the split layout requires `chunks >= 1` before it reads anything, so
 * it stops at the manifest ("not one this script wrote") and never reads a part
 * file as payload; it fails closed.
 */

/** `manifest.layout` of a split gist */
export const SPLIT_LAYOUT = 2;

/**
 * Part files: `toolasha-vol-<store>-<hash>.json`. The prefix sorts after
 * `toolasha-sync.json` (in byte order and letter by letter), so the manifest
 * comes before every part in a gist's file list. GitHub fills in file contents
 * in that order until a response's budget runs out (measured 2026-12-02), so the
 * manifest's content is the one a listing still carries.
 */
export const PART_PREFIX = 'toolasha-vol-';

/**
 * GitHub's API lists at most 300 files of a gist; a file past that is invisible
 * to a reader. A write that would leave more than this many is refused.
 */
export const MAX_GIST_FILES = 250;

/** Hex characters of a part's hash that go in its file name */
const NAME_HASH_CHARS = 20;

/**
 * Whether a gist file is a split part.
 * @param {string} name - Gist file name
 * @returns {boolean} True for a part file
 */
export function isPartFileName(name) {
    return typeof name === 'string' && name.startsWith(PART_PREFIX) && name.endsWith('.json');
}

/**
 * A part's file name: a readable slug of its store, then its hash.
 * @param {string|null} store - The store it holds records of, or null for the payload's header
 * @param {string} hash - Its hash, lowercase hex
 * @returns {string} File name
 */
export function partFileName(store, hash) {
    const slug =
        store === null
            ? 'head'
            : String(store)
                  .replace(/[^A-Za-z0-9]/g, '')
                  .slice(0, 24) || 'store';
    return `${PART_PREFIX}${slug}-${String(hash).slice(0, NAME_HASH_CHARS)}.json`;
}

/**
 * Whether a manifest describes a split gist whose part list is well formed:
 * every entry names a part file, a 64-hex hash and a plaintext length.
 * @param {*} manifest - A parsed manifest
 * @returns {boolean} True for a usable split manifest
 */
export function isSplitManifest(manifest) {
    if (!manifest || typeof manifest !== 'object' || manifest.layout !== SPLIT_LAYOUT) return false;
    const parts = manifest.parts;
    if (!Array.isArray(parts) || parts.length < 1) return false;
    return parts.every(
        (part) =>
            part &&
            isPartFileName(part.f) &&
            typeof part.h === 'string' &&
            /^[0-9a-f]{64}$/.test(part.h) &&
            Number.isSafeInteger(part.n) &&
            part.n >= 0
    );
}

/**
 * Whether a manifest is one a sync build wrote, in either layout: the marker, and a chunk count or a split
 * part list. Anything else (a backup pasted in by hand) is not read as a manifest.
 * @param {*} manifest - A parsed manifest
 * @returns {boolean} True for a sync manifest
 */
export function isSyncManifest(manifest) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.toolashaSync !== 1) {
        return false;
    }
    return manifest.layout === SPLIT_LAYOUT ? isSplitManifest(manifest) : Number(manifest.chunks) >= 1;
}

/**
 * The part file names a manifest references, in order (a name a manifest lists twice is listed once).
 * @param {*} manifest - A parsed manifest
 * @returns {Array<string>} File names; empty for a chunk manifest or none
 */
export function referencedParts(manifest) {
    if (!isSplitManifest(manifest)) return [];
    return [...new Set(manifest.parts.map((part) => part.f))];
}

/**
 * The manifest fields that describe one layout's files, which a write in either layout replaces.
 * @param {Object} manifest - A manifest
 * @returns {Object} The manifest without them
 */
export function withoutLayoutFields(manifest) {
    const {
        chunks: _chunks,
        compressed: _compressed,
        encrypted: _encrypted,
        layout: _layout,
        parts: _parts,
        divisors: _divisors,
        target: _target,
        ...rest
    } = manifest || {};
    return rest;
}

export default {
    SPLIT_LAYOUT,
    PART_PREFIX,
    MAX_GIST_FILES,
    isPartFileName,
    partFileName,
    isSplitManifest,
    isSyncManifest,
    referencedParts,
    withoutLayoutFields,
};
