/**
 * Deletion marks for a synced map of records, one small map of numbers per character.
 *
 * Written by `features/enhancement/enhancement-storage.js` under `enhancementTracker_sessionTombstones`, and read by
 * a backup restore, so it lives in utils. Every value is a time in epoch ms, which is all an older build keeps:
 *
 * - `<id>`: the record was deleted at that time. The only entry an older build reads or writes, and the only one
 *   it hides a record by.
 * - `through:<attempts>:<id>`: every deletion of the record up to that time is accounted for. Written beside each
 *   deletion with the same time; `<attempts>` is how far along the deleted copy was.
 *
 * So a `through` entry with no `<id>` entry (or an older one) says those deletions were undone. Taking the `<id>`
 * entry off is how every build, old ones included, restores a record: an older build's restore leaves the mark that
 * tells this one about it.
 *
 * The later time wins per id. At the same time an undone deletion beats the deletion it undid, whatever any clock
 * says. A copy with more attempts than the deleted one outlives the deletion: it holds attempts the player who
 * deleted it never saw.
 *
 * A deletion with no `through` entry was made by an older build. It says nothing of how far the copy was, and a
 * restore of it leaves nothing behind (see {@link resolveMarks}).
 */

const THROUGH = 'through:';

/**
 * @typedef {Object} Mark
 * @property {number} at - When it was deleted, or up to when its deletions were undone; epoch ms
 * @property {boolean} dead - Whether the record is deleted
 * @property {number} attempts - How far the deleted copy was; Infinity when not known (an older build's deletion)
 */

/** @returns {number} Attempts of a record; 0 when it has none */
export function attemptsOf(record) {
    const n = Number(record?.totalAttempts);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * When a session last moved — the same reading the tracker's "most recent" uses.
 * @param {Object} session
 * @returns {number}
 */
export function activityOf(session) {
    return Math.max(
        session?.endTime || 0,
        session?.lastAttempt?.timestamp || 0,
        session?.lastUpdateTime || 0,
        session?.startTime || 0
    );
}

/**
 * The mark that stands of two for one id. Commutative and associative.
 * @param {Mark|undefined} one
 * @param {Mark|undefined} two
 * @returns {Mark|undefined}
 */
function laterMark(one, two) {
    if (!one || !two) return one || two;
    if (one.at !== two.at) return one.at > two.at ? one : two;
    if (one.dead !== two.dead) return one.dead ? two : one;
    // The same deletion twice, or two at the same moment: the one a further copy more easily outlives
    return one.attempts <= two.attempts ? one : two;
}

/**
 * @param {*} map - A stored marks map
 * @returns {Map<string, Mark>} Its marks by record id
 */
export function readMarks(map) {
    const plain = new Map();
    const through = new Map();
    for (const [key, at] of Object.entries(map && typeof map === 'object' && !Array.isArray(map) ? map : {})) {
        if (!Number.isFinite(at)) continue;
        const parsed = key.startsWith(THROUGH) ? /^through:(\d+):(.+)$/.exec(key) : null;
        if (!parsed) {
            plain.set(key, at);
            continue;
        }
        const mark = { at, dead: false, attempts: Number(parsed[1]) };
        through.set(parsed[2], laterMark(through.get(parsed[2]), mark));
    }
    const marks = new Map();
    for (const id of new Set([...plain.keys(), ...through.keys()])) {
        const at = plain.get(id);
        const known = through.get(id);
        if (at === undefined || known?.at > at) marks.set(id, known);
        else marks.set(id, { at, dead: true, attempts: known?.at === at ? known.attempts : Infinity });
    }
    return marks;
}

/**
 * Put one mark in a raw map, in place of whatever the map says of that id.
 * @param {Object} map - A marks map, mutated
 * @param {string} id
 * @param {Mark|null} mark - Null takes the id out
 */
export function putMark(map, id, mark) {
    for (const key of Object.keys(map)) {
        if (key === id || (key.startsWith(THROUGH) && /^through:\d+:(.+)$/.exec(key)?.[1] === id)) delete map[key];
    }
    if (mark) addMark(map, id, mark);
}

function addMark(map, id, { at, dead, attempts }) {
    if (dead) map[id] = at;
    if (Number.isFinite(attempts)) map[`${THROUGH}${attempts}:${id}`] = at;
}

/**
 * @param {Map<string, Mark>} marks
 * @returns {Object} The map to store
 */
export function writeMarks(marks) {
    const map = {};
    for (const [id, mark] of marks) addMark(map, id, mark);
    return map;
}

/**
 * @param {Map<string, Mark>} one
 * @param {Map<string, Mark>} two
 * @returns {Map<string, Mark>} Both, the later act winning per id
 */
export function mergeMarks(one, two) {
    const out = new Map(one);
    for (const [id, mark] of two) out.set(id, laterMark(out.get(id), mark));
    return out;
}

/**
 * Whether a mark hides this copy of the record.
 * @param {Mark|undefined} mark
 * @param {*} record
 * @returns {boolean}
 */
export function hides(mark, record) {
    return Boolean(mark?.dead) && !(attemptsOf(record) > mark.attempts);
}

/** The mark of a deletion that was undone */
export function undone(mark) {
    return { at: mark.at, dead: false, attempts: Number.isFinite(mark.attempts) ? mark.attempts : 0 };
}

/**
 * Two devices' marks folded, judged against the records each side holds.
 *
 * A deletion is taken as undone when a side holds a copy it does not hide. It is also taken as undone when it came
 * from an older build (no `through` entry) and the other side holds the record with no mark for it at all: that is
 * what the older build's restore leaves, and it looks the same as a copy from before the deletion. Showing a deleted
 * record once more is the mild mistake of the two. So is one worked on after such a deletion, by its activity stamp,
 * since that deletion does not say how far the copy was.
 * @param {[Object, Object]} maps - Each side's marks map
 * @param {[Object, Object]} records - Each side's records by id
 * @param {(id: string, mark: Mark, side: number) => boolean} [keep] - Whether to take a side's mark at all
 * @returns {Map<string, Mark>}
 */
export function resolveMarks(maps, records, keep = null) {
    const sides = maps.map((map, side) => {
        const marks = readMarks(map);
        if (keep) for (const [id, mark] of marks) if (!keep(id, mark, side)) marks.delete(id);
        return marks;
    });
    const has = (side, id) => Boolean(records[side]) && Object.hasOwn(records[side], id) && records[side][id] != null;
    const out = mergeMarks(sides[0], sides[1]);
    for (const [id, mark] of out) {
        if (!mark.dead) continue;
        const holding = [0, 1].filter((side) => has(side, id));
        const outlived = holding.some((side) => !hides(mark, records[side][id]));
        const cleared =
            mark.attempts === Infinity &&
            holding.some((side) => !sides[side].has(id) || activityOf(records[side][id]) > mark.at);
        if (outlived || cleared) out.set(id, undone(mark));
    }
    return out;
}

/**
 * The marks map to store beside records put back on purpose: every deletion of them made until now is undone,
 * wherever it was made, and the rest stands.
 * @param {*} carried - The marks the backup carries, or this device's when it carries none
 * @param {*} held - This device's marks, for the ids put back
 * @param {Object} restored - The records put back, by id
 * @param {number} now - Epoch ms
 * @returns {Object}
 */
export function marksAfterRestore(carried, held, restored, now) {
    const marks = readMarks(carried);
    const own = readMarks(held);
    for (const id of Object.keys(restored)) {
        const known = laterMark(marks.get(id), own.get(id));
        marks.set(id, { ...undone(known || { at: 0, attempts: 0 }), at: Math.max(known?.at ?? 0, now) });
    }
    return writeMarks(marks);
}
