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
 * saw that build. A record stamped before `devicesBasedOn` existed (3.98.0) is not trusted either, once.
 *
 * Old readers: a build before this one checks only `toolashaSync` and `chunks` (`readSyncGist`, see
 * gist-client.js `parseSyncGist`), so the fields cost it nothing.
 */

/** The first build that reads the split layout: a gist is switched to it only once every writer runs this or newer */
export const SPLIT_READABLE_FROM = '3.97.0';

/** How long a device may go without writing before it drops out of the record */
export const DEVICE_SEEN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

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
 * Whether a manifest's device record is whole and was stamped by the write that produced the manifest: a map, a
 * readable start, and `devicesBasedOn` the manifest's own `basedOn` (both absent for a gist's first write). An
 * older build's put-back keeps the record but writes a `basedOn` of its own, so it fails here.
 * @param {Object|null|undefined} manifest - A manifest
 * @returns {boolean} True when the record can be carried and believed
 */
function recordIntact(manifest) {
    if (!isRecord(manifest?.devices) || !Number.isFinite(timeOf(manifest?.devicesSince))) return false;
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
 * @param {number} [now] - The time of the write
 * @param {string|null} [basedOn] - The `basedOn` the written manifest carries (the version the write listed)
 * @returns {{devices: Record<string, {build: string|null, seenAt: string}>, devicesSince: string,
 *   devicesBasedOn: string|null}} The fields
 */
export function stampDevices(base, writer, now = Date.now(), basedOn = null) {
    const nowIso = new Date(now).toISOString();
    const own = { build: typeof writer?.build === 'string' && writer.build ? writer.build : null, seenAt: nowIso };
    const devicesBasedOn = typeof basedOn === 'string' && basedOn ? basedOn : null;
    const carried = !writer?.reset && recordIntact(base);
    if (!carried) return { devices: { [writer.id]: own }, devicesSince: nowIso, devicesBasedOn };

    let since = base.devicesSince;
    const kept = [];
    for (const [id, entry] of Object.entries(base.devices)) {
        if (id === writer.id) continue;
        const seenAt = timeOf(entry?.seenAt);
        // A damaged entry names a device nobody can now account for: it goes, and the window starts again
        if (!isRecord(entry) || !Number.isFinite(seenAt)) {
            since = nowIso;
            continue;
        }
        if (now - seenAt > DEVICE_SEEN_WINDOW_MS) continue;
        kept.push([
            id,
            { build: typeof entry.build === 'string' && entry.build ? entry.build : null, seenAt: entry.seenAt },
        ]);
    }
    kept.sort((a, b) => timeOf(b[1].seenAt) - timeOf(a[1].seenAt));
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
 * @param {number} [options.now] - The time to judge at
 * @param {number} [options.windowMs] - How long the record must have run
 *
 * Known limits: a device on an older build that only reads (or writes less often than once a window) is never
 * seen, so the answer can be yes while it still reads the gist; `devicesSince` is one device's clock judged by
 * another's, so a clock a window or more ahead can answer yes for a record just restarted; a record survives only
 * writes by builds that stamp `devicesBasedOn`, so in practice every writer must run this build or newer, not
 * merely `version`; and every rewrite after a replaced push resets
 * the record (`reset`), so a gist with frequent races restarts `devicesSince` often and may rarely reach the
 * window (it then stays in its layout, the mild side).
 * @returns {boolean} True only when every recorded device is known to be at or above `version`
 */
export function allDevicesAtLeast(manifest, version, { now = Date.now(), windowMs = DEVICE_SEEN_WINDOW_MS } = {}) {
    if (!recordIntact(manifest)) return false;
    const since = timeOf(manifest.devicesSince);
    if (now - since < windowMs) return false;
    const entries = Object.values(manifest.devices);
    if (entries.length === 0) return false;
    return entries.every((entry) => {
        if (!isRecord(entry)) return false;
        const compared = compareVersions(entry.build, version);
        return compared !== null && compared >= 0;
    });
}

export default {
    DEVICE_SEEN_WINDOW_MS,
    MAX_DEVICES,
    SPLIT_READABLE_FROM,
    withoutDevices,
    stampDevices,
    compareVersions,
    allDevicesAtLeast,
};
