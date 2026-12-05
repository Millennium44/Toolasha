/**
 * Which builds the devices writing a sync gist run, recorded in its manifest.
 *
 * Each write by this build carries the base manifest's `devices` map forward and puts the writer in it:
 * `devices: {<deviceId>: {build, seenAt}}`, with `devicesSince` the time the record began. It exists so a later
 * release can tell when every device on a gist reads the split layout (3.97.0) and switch the existing players
 * on, once; nothing reads it to decide anything yet.
 *
 * A build that does not stamp (every build before this one) writes its manifest from scratch and drops both
 * fields, so a gist an older build wrote last has no record, and the next stamping write starts a new one: an
 * older device that writes is noticed. One that only reads never writes and is never seen, which is why the
 * record must have run for a whole window before {@link allDevicesAtLeast} answers yes. A missing record, a
 * missing `devicesSince` or a build that could not be read is "unknown", never "all new".
 *
 * Old readers: a build before this one checks only `toolashaSync` and `chunks` (`readSyncGist`, see
 * gist-client.js `parseSyncGist`), so the two fields cost it nothing.
 */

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
 * The manifest without the device record.
 * @param {Object} manifest - A manifest
 * @returns {Object} The manifest without `devices` and `devicesSince`
 */
export function withoutDevices(manifest) {
    const { devices: _devices, devicesSince: _devicesSince, ...rest } = manifest || {};
    return rest;
}

/**
 * The device record a write carries: the base manifest's, carried forward with the writer in it, or a new one.
 *
 * A new record starts (`devicesSince` now, the writer alone) when the base has none or a damaged one (an older
 * build wrote last, the manifest went unread, the gist is new), and when `reset` asks (this write replaced
 * another device's push, whose writer the base never saw). Devices not seen for {@link DEVICE_SEEN_WINDOW_MS}
 * drop out. Past {@link MAX_DEVICES} the oldest go too, and the record's window starts again, since a device
 * dropped that way may still be in use.
 * @param {Object|null|undefined} base - The manifest the write is based on, or null when unknown or none
 * @param {{id: string, build: string|null, reset?: boolean}} writer - This device
 * @param {number} [now] - The time of the write
 * @returns {{devices: Record<string, {build: string|null, seenAt: string}>, devicesSince: string}} The fields
 */
export function stampDevices(base, writer, now = Date.now()) {
    const nowIso = new Date(now).toISOString();
    const own = { build: typeof writer?.build === 'string' && writer.build ? writer.build : null, seenAt: nowIso };
    const carried = !writer?.reset && isRecord(base?.devices) && Number.isFinite(timeOf(base?.devicesSince));
    if (!carried) return { devices: { [writer.id]: own }, devicesSince: nowIso };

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
    return { devices: Object.fromEntries([[writer.id, own], ...kept]), devicesSince: since };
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
 * since it began) and every device in it names a build at or above `version`. A missing or damaged record, a
 * record younger than the window, or a build that could not be read answers no.
 * @param {Object|null|undefined} manifest - A gist's manifest
 * @param {string} version - The lowest build wanted
 * @param {Object} [options] - Options
 * @param {number} [options.now] - The time to judge at
 * @param {number} [options.windowMs] - How long the record must have run
 *
 * Known limits, for the release that acts on this: a put-back by a 3.96 or 3.97 build (a restore of a revision)
 * carries the revision's manifest forward, record included, so a record can survive an older build's write; and
 * every rewrite after a replaced push resets the record (`reset`), so a gist with frequent races restarts
 * `devicesSince` often and may rarely reach the window.
 * @returns {boolean} True only when every recorded device is known to be at or above `version`
 */
export function allDevicesAtLeast(manifest, version, { now = Date.now(), windowMs = DEVICE_SEEN_WINDOW_MS } = {}) {
    if (!isRecord(manifest?.devices)) return false;
    const since = timeOf(manifest.devicesSince);
    if (!Number.isFinite(since) || now - since < windowMs) return false;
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
    withoutDevices,
    stampDevices,
    compareVersions,
    allDevicesAtLeast,
};
