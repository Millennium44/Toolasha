/**
 * Which builds the devices writing a sync gist run, recorded in its manifest.
 *
 * Each write by this build carries the base manifest's `devices` map forward and puts the writer in it:
 * `devices: {<deviceId>: {build, seenAt}}`, with `devicesSince` the time the record began and `devicesBasedOn`
 * the version the stamping write listed (its `basedOn`). A device that never chose a layout reads it to switch a
 * chunk gist to the split layout once every device writing it reads that layout (gist-client `writeSyncGist`,
 * {@link SPLIT_READABLE_FROM}).
 *
 * A build that does not stamp (every build before this one) writes its manifest from scratch and drops both
 * fields, so a gist an older build wrote last has no record, and the next stamping write starts a new one: an
 * older device that writes is noticed. One that only reads never writes and is never seen, which is why the
 * record must have run for a whole window before {@link allDevicesAtLeast} answers yes. A missing record, a
 * missing `devicesSince` or a build that could not be read is "unknown", never "all new".
 *
 * A build before this one that puts a revision back (a restore after a race) keeps the revision's manifest,
 * record included, but writes its own `basedOn`: the record's `devicesBasedOn` then no longer matches, and the
 * record counts as damaged, so the next stamping write starts a new one rather than carry a record that never
 * saw that build. A record stamped before `devicesBasedOn` existed (3.98.0) is not trusted either, once. The
 * writer also hands a record over only when the version it lists sits right on that manifest's `basedOn`
 * (gist-client `writeSyncGist`): a write that replaced another device's push and never folded it back (a pressed
 * Push) carries a record that never saw that writer, and the next write starts a new one.
 *
 * Every time in the record is GitHub's, never a device's clock: the commit time of the gist version the stamping
 * write listed (gist-client `writeSyncGist`), and the record is judged at the commit time of the version a write
 * lists. A device whose clock is off by months can neither age a record nor judge one old. A write with no server
 * time (a new gist, an answer without history) stamps no times (`null`); the next write that has one fills them.
 *
 * Old readers: a build before this one checks only `toolashaSync` and `chunks` (`readSyncGist`, see
 * gist-client.js `parseSyncGist`), so the fields cost it nothing.
 */

/** The first build that reads the split layout: a gist is switched to it only once every writer runs this or newer */
export const SPLIT_READABLE_FROM = '3.97.0';

/**
 * How long a device may go without writing before it drops out of the record, and how long a record must have run
 * before {@link allDevicesAtLeast} answers yes. Two months: a device on an older build that is silent for longer
 * than this is not seen (see the known limits there)
 */
export const DEVICE_SEEN_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;

/**
 * The first build whose uploads leave a trade-ledger row out when the gist's own listing log proves it was recorded
 * twice. 3.111.0 and older upload the plain union, so they would put back every row a newer build took out
 */
export const LEDGER_CLEAN_FROM = '3.111.1';

/**
 * How long the record must have run before {@link gistCleanable} answers yes. Short, unlike the layout's window: a
 * build that stamps (3.98.0 on) shows itself with its first write and closes the gate again, so an old device that was
 * quiet for longer costs one round of uploads, not a gist it cannot read
 */
export const LEDGER_CLEAN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** At most this many devices are kept; past it the oldest go and the record starts its window again */
export const MAX_DEVICES = 16;

/**
 * A plain object, not an array or null.
 * @param {*} value - Anything
 * @returns {boolean} True for a plain object
 */
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * The time a stamp names, in milliseconds, or NaN.
 * @param {*} at - An ISO time
 * @returns {number} Milliseconds
 */
const timeOf = (at) => (typeof at === 'string' ? Date.parse(at) : NaN);

/**
 * A stamp that is either unknown (`null`, stamped with no server time) or a readable time.
 * @param {*} at - A stamp
 * @returns {boolean} True when null or readable
 */
const nullOrTime = (at) => at === null || Number.isFinite(timeOf(at));

/**
 * Whether a manifest's device record is whole and was stamped by the write that produced the manifest: a map, a
 * start that is readable or unknown (`null`), and `devicesBasedOn` the manifest's own `basedOn` (both absent for a
 * gist's first write). An older build's put-back keeps the record but writes a `basedOn` of its own, so it fails
 * here.
 * @param {Object|null|undefined} manifest - A manifest
 * @returns {boolean} True when the record can be carried
 */
function recordIntact(manifest) {
    if (!isRecord(manifest?.devices) || !nullOrTime(manifest?.devicesSince)) return false;
    return (manifest.devicesBasedOn ?? null) === (manifest.basedOn ?? null);
}

/**
 * The manifest without the device record.
 * @param {Object} manifest - A manifest
 * @returns {Object} The manifest without `devices`, `devicesSince` and `devicesBasedOn`
 */
export function withoutDevices(manifest) {
    const { devices: _devices, devicesSince: _devicesSince, devicesBasedOn: _basedOn, ...rest } = manifest || {};
    return rest;
}

/**
 * The device record a write carries: the base manifest's, carried forward with the writer in it, or a new one.
 *
 * A new record starts (`devicesSince` now, the writer alone) when the base has none or a damaged one (an older
 * build wrote last or put a revision back, the manifest went unread, the gist is new), and when `reset` asks (this
 * write replaced
 * another device's push, whose writer the base never saw). Devices not seen for {@link DEVICE_SEEN_WINDOW_MS}
 * drop out. Past {@link MAX_DEVICES} the oldest go too, and the record's window starts again, since a device
 * dropped that way may still be in use.
 * @param {Object|null|undefined} base - The manifest the write is based on, or null when unknown or none
 * @param {{id: string, build: string|null, reset?: boolean}} writer - This device
 * @param {number|null} now - GitHub's time of the gist version the write listed (its commit time), or null when
 *   the write has none: the times it stamps are then unknown (`null`)
 * @param {string|null} [basedOn] - The `basedOn` the written manifest carries (the version the write listed)
 * @returns {{devices: Record<string, {build: string|null, seenAt: string|null}>, devicesSince: string|null,
 *   devicesBasedOn: string|null}} The fields
 */
export function stampDevices(base, writer, now, basedOn = null) {
    const known = Number.isFinite(now);
    const nowIso = known ? new Date(now).toISOString() : null;
    const own = { build: typeof writer?.build === 'string' && writer.build ? writer.build : null, seenAt: nowIso };
    const devicesBasedOn = typeof basedOn === 'string' && basedOn ? basedOn : null;
    const carried = !writer?.reset && recordIntact(base);
    if (!carried) return { devices: { [writer.id]: own }, devicesSince: nowIso, devicesBasedOn };

    // A start stamped with no server time takes this write's: later than the record really began, so its age only
    // reads shorter
    let since = base.devicesSince ?? nowIso;
    const kept = [];
    for (const [id, entry] of Object.entries(base.devices)) {
        if (id === writer.id) continue;
        // A damaged entry names a device nobody can now account for: it goes, and the window starts again
        if (!isRecord(entry) || !nullOrTime(entry.seenAt)) {
            since = nowIso;
            continue;
        }
        // Seen with no server time: taken as seen now, which keeps it in the record longer, never shorter
        const seenIso = entry.seenAt ?? nowIso;
        if (known && seenIso !== null && now - timeOf(seenIso) > DEVICE_SEEN_WINDOW_MS) continue;
        kept.push([
            id,
            { build: typeof entry.build === 'string' && entry.build ? entry.build : null, seenAt: seenIso },
        ]);
    }
    kept.sort((a, b) => (timeOf(b[1].seenAt) || Infinity) - (timeOf(a[1].seenAt) || Infinity));
    if (kept.length > MAX_DEVICES - 1) {
        kept.length = MAX_DEVICES - 1;
        since = nowIso;
    }
    return { devices: Object.fromEntries([[writer.id, own], ...kept]), devicesSince: since, devicesBasedOn };
}

/**
 * Compare two dotted version strings numerically ("3.100.0" is above "3.97.0").
 * @param {string} a - A version
 * @param {string} b - Another
 * @returns {number|null} Negative, zero or positive; null when either does not parse
 */
export function compareVersions(a, b) {
    const parse = (text) =>
        typeof text === 'string' && /^\d+(\.\d+)*$/.test(text.trim()) ? text.trim().split('.').map(Number) : null;
    const left = parse(a);
    const right = parse(b);
    if (!left || !right) return null;
    for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
        const diff = (left[index] ?? 0) - (right[index] ?? 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

/**
 * Whether every device writing this gist runs `version` or newer, as far as the manifest can tell. Yes only
 * when the record has run unbroken for a whole window (so a device that writes at least that often has written
 * since it began) and every device in it names a build at or above `version`. A missing or damaged record (one an
 * older build put back, see {@link recordIntact}), a record younger than the window, or a build that could not be
 * read answers no.
 * @param {Object|null|undefined} manifest - A gist's manifest
 * @param {string} version - The lowest build wanted
 * @param {Object} [options] - Options
 * @param {number|null} options.now - GitHub's time to judge at: the commit time of the gist version the manifest
 *   belongs to. None answers no
 * @param {number} [options.windowMs] - How long the record must have run
 *
 * Known limits: a device on an older build that only reads (or writes less often than once a window) is never
 * seen, so the answer can be yes while it still reads the gist; a record survives only
 * writes by builds that stamp `devicesBasedOn`, so in practice every writer must run this build or newer, not
 * merely `version`; and every rewrite after a replaced push resets
 * the record (`reset`), so a gist with frequent races restarts `devicesSince` often and may rarely reach the
 * window (it then stays in its layout, the mild side).
 * @returns {boolean} True only when every recorded device is known to be at or above `version`
 */
export function allDevicesAtLeast(manifest, version, { now = null, windowMs = DEVICE_SEEN_WINDOW_MS } = {}) {
    if (!Number.isFinite(now) || !recordIntact(manifest)) return false;
    const since = timeOf(manifest.devicesSince);
    // An unknown start, or one after the time judged at (a record from some other clock), is never old enough
    if (!Number.isFinite(since) || since > now || now - since < windowMs) return false;
    const entries = Object.values(manifest.devices);
    if (entries.length === 0) return false;
    return entries.every((entry) => {
        if (!isRecord(entry)) return false;
        const compared = compareVersions(entry.build, version);
        return compared !== null && compared >= 0;
    });
}

/**
 * Whether an upload may take rows out of the gist that its own evidence proves were recorded twice: every device in
 * the record is on {@link LEDGER_CLEAN_FROM} or newer, over an unbroken {@link LEDGER_CLEAN_WINDOW_MS}.
 *
 * Judged at the newest write the record names, which is GitHub's time too and never later than now, so a gist nobody
 * wrote for a while only reads younger than it is.
 * @param {Object|null|undefined} manifest - The gist's manifest
 * @returns {boolean} True when no device known to write it would put the rows back
 */
export function gistCleanable(manifest) {
    if (!recordIntact(manifest)) return false;
    const seen = Object.values(manifest.devices)
        .map((entry) => timeOf(entry?.seenAt))
        .filter(Number.isFinite);
    if (seen.length === 0) return false;
    return allDevicesAtLeast(manifest, LEDGER_CLEAN_FROM, {
        now: Math.max(...seen),
        windowMs: LEDGER_CLEAN_WINDOW_MS,
    });
}

export default {
    LEDGER_CLEAN_FROM,
    LEDGER_CLEAN_WINDOW_MS,
    gistCleanable,
    DEVICE_SEEN_WINDOW_MS,
    MAX_DEVICES,
    SPLIT_READABLE_FROM,
    withoutDevices,
    stampDevices,
    compareVersions,
    allDevicesAtLeast,
};
