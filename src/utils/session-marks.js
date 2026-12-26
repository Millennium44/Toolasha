/**
 * Deletion marks for a synced map of records, one small map of numbers per character.
 *
 * Written by `features/enhancement/enhancement-storage.js` under `enhancementTracker_sessionTombstones`, and read by
 * a backup restore, so it lives in utils. Every value is a time in epoch ms, which is all an older build keeps:
 *
 * - `<id>`: the record is deleted, last at that time. The only entry an older build reads or writes, and the only one
 *   it hides a record by.
 * - `through:<attempts>:<id>`: a copy with that many attempts was deleted at that time. It hides every copy no
 *   further along; one with more attempts outlives it, since it holds attempts the player who deleted it never saw.
 *   Several are kept when a later deletion saw fewer attempts than an earlier one.
 * - `restored:<id>`: every deletion up to that time was undone on purpose, by putting the record back.
 *
 * The `<id>` entry is written only while the record is hidden. Without it, a record further along than every deletion
 * outlived them, and they still stand against a copy that is not. One they would hide was put back by an older build,
 * which restores by taking the `<id>` entry off (see {@link resolveMarks}).
 *
 * A deletion with no `through` entry was made by an older build. It says nothing of how far the copy was, and a
 * restore of it leaves nothing behind.
 */

const THROUGH = 'through:';
const RESTORED = 'restored:';

/**
 * @typedef {Object} Mark
 * @property {number} at - When the last thing in it happened, epoch ms
 * @property {boolean} dead - Whether the record is deleted
 * @property {Map<number, number>} cuts - Deletions not undone: attempts of the deleted copy (Infinity when not known,
 *   an older build's) to when
 * @property {number} restored - Until when every deletion was undone; 0 when never
 */

/** @returns {Array<Object>} The records merged into this one by hand, as they were (see `foldSessions`) */
export function partsOf(record) {
    return Array.isArray(record?.mergedParts) ? record.mergedParts.filter((part) => part?.id) : [];
}

/** @returns {number} Attempts of a record, those of the records merged into it included; 0 when it has none */
export function attemptsOf(record) {
    const n = Number(record?.totalAttempts);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

/** When a session began, as its id says: a merge moves its start time. NaN for an id that does not say */
const startedAt = (id) => Number(/^session_(\d+)$/.exec(id)?.[1] ?? NaN);

/**
 * The runs merged into a record that it only names (`mergedFrom`): builds up to 3.105.0 kept no record of them, just
 * their sum in its totals. What such a merge does leave of each is its forecast legs, with the attempts it had then,
 * and its stretches of time, with what they cost. A copy of the run elsewhere says nothing of that: it may have gone
 * on since.
 *
 * The attempts are exact when the legs cover every attempt the merges added. They do not where a run went on without a
 * forecast; the attempts are then estimated, from what the run cost.
 * @param {Object} record
 * @returns {Map<string, {attempts: number, exact: boolean, legs: Array<Object>, spans: Array<Object>}>} By id, in the
 *   order named
 */
export function unrecordedRuns(record) {
    const runs = new Map();
    if (!Array.isArray(record?.mergedFrom) || record.mergedFrom.length === 0) return runs;
    const recorded = new Set();
    const note = (part) => {
        for (const id of [part.id, ...(Array.isArray(part.mergedFrom) ? part.mergedFrom : [])]) recorded.add(id);
        partsOf(part).forEach(note);
    };
    partsOf(record).forEach(note);
    const names = [...new Set(record.mergedFrom)].filter((id) => id && id !== record.id && !recorded.has(id));
    if (names.length === 0) return runs;

    const legs = Array.isArray(record.legPredictions) ? record.legPredictions.filter(Boolean) : [];
    const sum = (list) => list.reduce((all, leg) => all + (Number(leg.attempts) || 0), 0);
    const total = attemptsOf(record);
    // A session merged into while it ran without a forecast has a leg up to then, and went on in none
    const ran = legs.filter((leg) => leg.sessionId === record.id).pop();
    const exact =
        [total, record.extensionBaseline?.totalAttempts].includes(sum(legs)) ||
        (Boolean(ran) && !ran.predictions && sum(legs) < total);
    // Runs are merged in the order they ran, so one's stretches are those up to when the next began
    const starts = [...new Set([record.id, ...record.mergedFrom])].map(startedAt);
    const told = starts.every(Number.isFinite);
    const past = Array.isArray(record.pastActiveSpans) ? record.pastActiveSpans : [];
    let left = partsOf(record).reduce((rest, part) => rest - attemptsOf(part), total);
    for (const id of names) {
        const own = legs.filter((leg) => leg.sessionId === id);
        const from = startedAt(id);
        const until = Math.min(...starts.filter((at) => at > from));
        const spans = told ? past.filter((span) => span?.start >= from && span.start < until) : [];
        let attempts = sum(own);
        if (!exact) {
            const cost = spans.reduce((all, span) => all + (span.cost || 0), 0);
            const share = cost > 0 && record.totalCost > 0 ? cost / record.totalCost : 1 / starts.length;
            attempts = Math.max(attempts, Math.round(total * Math.min(1, share)));
        }
        attempts = Math.max(0, Math.min(left, attempts));
        left -= attempts;
        runs.set(id, { attempts, exact, legs: own, spans });
    }
    return runs;
}

/**
 * Attempts of the record's own run. Two copies of one record compare by these: the total of a copy others were merged
 * into says nothing of how far its own run got.
 * @returns {number}
 */
export function ownAttemptsOf(record) {
    const recorded = partsOf(record).reduce((left, part) => left - attemptsOf(part), attemptsOf(record));
    return Math.max(
        0,
        [...unrecordedRuns(record).values()].reduce((left, { attempts }) => left - attempts, recorded)
    );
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
 * A mark without what says nothing more: deletions undone since, and any that a later one saw at least as much as.
 * @param {Iterable<[number, number]>} deletions - `[attempts, at]`
 * @param {number} restored
 * @param {boolean} dead
 * @returns {Mark}
 */
function makeMark(deletions, restored, dead) {
    const list = [...deletions].filter(([, at]) => at > restored);
    // How far an older build's deletion got is not known: a later one that says so takes its place
    const known = Math.max(0, ...list.filter(([n]) => n !== Infinity).map(([, at]) => at));
    const standing = list.filter(
        ([n, at]) =>
            !(n === Infinity && known >= at) &&
            !list.some(([m, t]) => m !== Infinity && m >= n && t >= at && (m > n || t > at))
    );
    const cuts = new Map(standing);
    return { at: Math.max(restored, ...cuts.values()), dead: dead && cuts.size > 0, cuts, restored };
}

/**
 * Both marks of one id as one. Commutative and associative.
 * @param {Mark|undefined} one
 * @param {Mark|undefined} two
 * @returns {Mark|undefined}
 */
function joinMarks(one, two) {
    if (!one || !two) return one || two;
    const cuts = new Map(one.cuts);
    for (const [n, at] of two.cuts) cuts.set(n, Math.max(at, cuts.get(n) ?? 0));
    const dead = one.at === two.at ? one.dead && two.dead : (one.at > two.at ? one : two).dead;
    return makeMark(cuts, Math.max(one.restored, two.restored), dead);
}

/**
 * @param {*} map - A stored marks map
 * @returns {Map<string, Mark>} Its marks by record id
 */
export function readMarks(map) {
    const raw = new Map();
    const of = (id) => raw.get(id) || raw.set(id, { plain: 0, cuts: new Map(), restored: 0 }).get(id);
    for (const [key, at] of Object.entries(map && typeof map === 'object' && !Array.isArray(map) ? map : {})) {
        if (!Number.isFinite(at)) continue;
        const through = key.startsWith(THROUGH) ? /^through:(\d+):(.+)$/.exec(key) : null;
        if (through) of(through[2]).cuts.set(Number(through[1]), at);
        else if (key.startsWith(RESTORED)) of(key.slice(RESTORED.length)).restored = at;
        else of(key).plain = at;
    }
    const marks = new Map();
    for (const [id, { plain, cuts, restored }] of raw) {
        const latest = Math.max(restored, ...cuts.values());
        if (plain && ![...cuts.values()].includes(plain)) cuts.set(Infinity, plain);
        marks.set(id, makeMark(cuts, restored, plain > 0 && plain >= latest));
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
        const own = key === id || key === RESTORED + id;
        if (own || (key.startsWith(THROUGH) && /^through:\d+:(.+)$/.exec(key)?.[1] === id)) delete map[key];
    }
    if (mark) addMark(map, id, mark);
}

function addMark(map, id, { dead, cuts, restored }) {
    if (dead) map[id] = Math.max(...cuts.values());
    for (const [n, at] of cuts) if (n !== Infinity) map[`${THROUGH}${n}:${id}`] = at;
    if (restored > 0) map[RESTORED + id] = restored;
}

/**
 * @param {Map<string, Mark>} marks
 * @returns {Object} The map to store
 */
export function writeMarks(marks) {
    const map = {};
    // In one order whoever folds them, so two devices' maps of the same marks are the same payload
    for (const id of [...marks.keys()].sort()) addMark(map, id, marks.get(id));
    return map;
}

/**
 * @param {Map<string, Mark>} one
 * @param {Map<string, Mark>} two
 * @returns {Map<string, Mark>} Both, joined per id
 */
export function mergeMarks(one, two) {
    const out = new Map(one);
    for (const [id, mark] of two) out.set(id, joinMarks(out.get(id), mark));
    return out;
}

/**
 * Whether one of the mark's deletions saw as many attempts as this copy has. A record can say itself that it was kept
 * over the ones up to a time (`keptOver`): it and the marks are two stored keys, and one can land without the other.
 */
function seenBy(mark, record) {
    return deletionsOf(mark, record).length > 0;
}

/** @returns {number[]} When each deletion was made that saw as many attempts as this copy has */
export function deletionsOf(mark, record) {
    const own = ownAttemptsOf(record);
    return [...(mark?.cuts ?? [])].filter(([n, at]) => n >= own && !(record?.keptOver >= at)).map(([, at]) => at);
}

/**
 * Whether a mark hides this copy of the record.
 * @param {Mark|undefined} mark
 * @param {*} record
 * @returns {boolean}
 */
export function hides(mark, record) {
    return Boolean(mark?.dead) && seenBy(mark, record);
}

/**
 * The mark with one more deletion.
 * @param {Mark|undefined} mark
 * @param {Object|null} record - The copy deleted; null for one known only by what was deleted of it before
 * @param {number} at - Epoch ms, later than anything the mark knows of
 * @returns {Mark|undefined}
 */
export function withDeletion(mark, record, at) {
    const attempts = record ? ownAttemptsOf(record) : Math.max(...(mark?.cuts.keys() ?? []));
    if (attempts === -Infinity) return mark;
    return joinMarks(mark, makeMark([[attempts, at]], 0, true));
}

/** The mark once every deletion in it was undone */
export function undone(mark) {
    return makeMark([], mark.at, false);
}

/**
 * The mark of a record that is there after all: its deletions are undone if they would hide it, and otherwise stand
 * against a copy not as far along.
 * @param {Mark} mark
 * @param {Object} record
 * @returns {Mark}
 */
export function outlivedBy(mark, record) {
    return seenBy(mark, record) ? undone(mark) : { ...mark, dead: false };
}

/**
 * The mark of a record merged into another, which is no record of its own any more: deleted when it was merged, as the
 * merge itself writes it. That write follows the record's, so a page that closed in between left it out, and an older
 * build goes by nothing else. A restore since stands.
 * @param {Mark|undefined} mark
 * @param {Object} part - The record as merged, with `mergedAt`
 * @returns {Mark|undefined}
 */
export function mergedAway(mark, part) {
    const restored = mark?.restored ?? 0;
    if (!(part.mergedAt > restored)) return mark;
    const cuts = new Map(mark?.cuts);
    const own = ownAttemptsOf(part);
    if (![...cuts].some(([n, at]) => n >= own && at >= part.mergedAt)) cuts.set(own, part.mergedAt);
    return makeMark(cuts, restored, true);
}

/**
 * Two devices' marks folded, judged against the records each side holds.
 *
 * A side that shows a record its own deletions would hide had it put back by an older build. An older build's deletion
 * is also taken as undone when the other side holds the record with no mark for it at all: that is what the older
 * build's restore leaves, and it looks the same as a copy from before the deletion. Showing a deleted record once more
 * is the mild mistake of the two. So is one worked on after such a deletion, by its activity stamp, since that
 * deletion does not say how far the copy was.
 * @param {[Object, Object]} maps - Each side's marks map
 * @param {[Object, Object]} records - Each side's records by id
 * @param {(id: string, mark: Mark, side: number) => boolean} [keep] - Whether to take a side's mark at all
 * @returns {Map<string, Mark>}
 */
export function resolveMarks(maps, records, keep = null) {
    const has = (side, id) => Boolean(records[side]) && Object.hasOwn(records[side], id) && records[side][id] != null;
    const sides = maps.map((map, side) => {
        const marks = readMarks(map);
        for (const [id, mark] of marks) {
            if (keep && !keep(id, mark, side)) marks.delete(id);
            else if (!mark.dead && (!has(side, id) || seenBy(mark, records[side][id]))) marks.set(id, undone(mark));
        }
        return marks;
    });
    const out = mergeMarks(sides[0], sides[1]);
    for (const [id, joined] of out) {
        let mark = joined;
        const holding = [0, 1].filter((side) => has(side, id));
        const legacy = mark.cuts.get(Infinity);
        if (
            legacy !== undefined &&
            holding.some((side) => !sides[side].has(id) || activityOf(records[side][id]) > legacy)
        ) {
            mark = undone(mark);
        }
        const shown = holding.find((side) => !seenBy(mark, records[side][id]));
        out.set(id, { ...mark, dead: shown === undefined && mark.cuts.size > 0 });
    }
    return out;
}

/**
 * This device's mark of an id the gist has one of too, less its old parts the gist lacks. A build that knows nothing
 * of `restored:` and `through:` keys prunes each by its own age, also under a mark that is still new; put back, it
 * would prune them again, and the two would upload for ever. A part that still decides something about the gist's
 * mark stays: an undoing of one of its deletions, and how far a deletion got that it only knows the time of.
 * @param {Mark} mark
 * @param {Mark} theirs - The gist's
 * @param {number} before - Epoch ms
 * @returns {Mark}
 */
export function withoutOldParts(mark, theirs, before) {
    const undoes = [...theirs.cuts.values()].some((at) => at <= mark.restored);
    const restored = mark.restored < before && !theirs.restored && !undoes ? 0 : mark.restored;
    const cuts = [...mark.cuts].filter(
        ([n, at]) => at >= before || theirs.cuts.has(n) || theirs.cuts.get(Infinity) === at
    );
    return makeMark(cuts, restored, mark.dead);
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
    const inside = (record) => [
        ...(Array.isArray(record?.mergedFrom) ? record.mergedFrom : []),
        ...partsOf(record).flatMap((part) => [part.id, ...inside(part)]),
    ];
    // What was merged into one put back is put back with it, or it would count as deleted should its session be
    // replaced by another device's copy
    for (const id of new Set([...Object.keys(restored), ...Object.values(restored).flatMap(inside)])) {
        const known = joinMarks(marks.get(id), own.get(id));
        marks.set(id, undone({ at: Math.max(known?.at ?? 0, now) }));
    }
    return writeMarks(marks);
}
