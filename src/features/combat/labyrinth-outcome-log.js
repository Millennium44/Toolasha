/**
 * Labyrinth Outcome Log
 *
 * Records how labyrinth fights actually go, so the simulated clear rates can be
 * checked against reality rather than trusted.
 *
 * The sim is a model, and a model can be wrong in ways no amount of extra
 * trials will reveal — it will happily converge to a precise wrong answer. The
 * only test is the game itself: a room says 24% and you lose it twenty-one
 * times running, which is a 1-in-350 event if the 24% is right.
 *
 * The server counts the fights for us. Every room carries `entryCount`, and a
 * cleared room carries `isCleared`, so a room you eventually beat on the fifth
 * try is one clear in five attempts. Accumulating that per monster and level
 * gives a measured rate to set beside the predicted one.
 *
 * The accumulation is pure and lives here; the storage and the display are the
 * caller's business.
 *
 * ## Cohorts, and what a bucket can and cannot be split by
 *
 * A bucket is a running sum, not a list of fights, so it can only be split
 * along a boundary it was told about while it was accumulating. Two such
 * boundaries exist. The sim model is one — `fullKit*` counts only what was
 * folded under the full-ability sim. The build fingerprint is the other:
 * `cohortFingerprintVersion` records which fingerprint definition the current
 * `fullKit*` sums were built under, and when that definition changes the sums
 * are retired rather than added to, because a counter accumulated against a
 * fingerprint that could not see combat levels is a counter over a character
 * the current one no longer describes.
 *
 * Retired, not deleted: `legacyCohortJudged` keeps the count, so the panel says
 * how much history the migration set aside instead of appearing to lose it.
 * The raw `attempts`/`clears` are untouched by any of this — they are the
 * server's own count of what happened in a room and belong to no cohort.
 *
 * ## The game's rules
 *
 * The third boundary, and one the sums above cannot carry: a patch moves what a room *is*, so its win rate, its
 * time and its action rates from before are all evidence about another room. A bucket therefore counts twice. Its
 * own fields stay what they always were, everything that ever happened, which is also what an older build reads
 * and what two devices weigh a merge by. `byRules` holds the same counters again for what was counted under one
 * known set of rules, by the key `countingRules()` gives. Anything a build without `byRules` counted, or that
 * may have happened on either side of a patch, is in the totals and in no such count: it is left out and said so,
 * never taken for current.
 */

import { FINGERPRINT_VERSION } from './labyrinth-fingerprint.js';
import { CALIBRATION_BANDS, MIN_CALIBRATION_FIGHTS, calibrationBandIndex } from './labyrinth-calibration.js';
import { labyrinthRunStamp } from '../../utils/labyrinth-session.js';

/**
 * Key an accumulator bucket. Level matters as much as what is in the room — the
 * same creature at level 200 and level 260 are different fights, and the same
 * skill at two levels is two different rooms.
 * @param {string} subjectHrid - Monster or skill
 * @param {number} roomLevel - Room level
 * @returns {string}
 */
export function outcomeKey(subjectHrid, roomLevel) {
    return `${subjectHrid}@${Math.max(0, Math.floor(Number(roomLevel) || 0))}`;
}

/**
 * What a bucket is about. Older records only ever held fights and named the
 * field `monsterHrid`; reading through both keeps them working rather than
 * throwing away a record to rename a key.
 * @param {Object} bucket - Accumulator bucket
 * @returns {string}
 */
export function bucketSubject(bucket) {
    return bucket?.subjectHrid || bucket?.monsterHrid || '';
}

/**
 * A clear rate, or NaN when there isn't one.
 *
 * `Number(null)` is 0, and 0 is a rate a room can genuinely have — one you
 * cannot win at all. So "no prediction" has to be rejected before the coercion
 * rather than after it, or every unsimmed room would be recorded as a sim
 * claiming certain defeat.
 * @param {*} value - Raw
 * @returns {number} The rate, or NaN
 */
function rateOrNaN(value) {
    if (value === null || value === undefined || value === '') return NaN;
    return Number(value);
}

/**
 * Read every room out of a floor's grid.
 *
 * Deliberately not just the combat rooms. **Clearing a room strips it**: the
 * server stops sending its monster, its skill and its type, leaving a cell that
 * says only `isCleared`. Scanning for `monsterHrid` therefore sees a room for
 * every attempt you lose and never once for the attempt you win, which counts
 * every defeat and no victory at all — a record that can only ever say the sim
 * is too optimistic.
 *
 * So every cell comes back, and working out which of the stripped ones used to
 * be a fight is the fold's job, since only it remembers what was there before.
 *
 * @param {Array<Array<Object|null>>} roomData - Floor grid
 * @returns {Array<Object>} { coord, monsterHrid, skillHrid, roomLevel, entryCount, isCleared }
 */
export function readFloorRooms(roomData) {
    if (!Array.isArray(roomData)) return [];
    const rooms = [];
    for (let y = 0; y < roomData.length; y++) {
        const row = roomData[y];
        if (!Array.isArray(row)) continue;
        for (let x = 0; x < row.length; x++) {
            const room = row[x];
            if (!room) continue;
            rooms.push({
                coord: `${x},${y}`,
                monsterHrid: room.monsterHrid || '',
                skillHrid: room.skillHrid || '',
                roomLevel: Math.max(0, Math.floor(Number(room.recommendedLevel) || 0)),
                entryCount: Math.max(0, Math.floor(Number(room.entryCount) || 0)),
                isCleared: !!room.isCleared,
            });
        }
    }
    return rooms;
}

/**
 * Which floor of which run a payload is about.
 * @param {Object} labyrinth - The labyrinth payload
 * @returns {string}
 */
export function floorScope(labyrinth) {
    return `${labyrinthRunStamp(labyrinth?.startedAt)}|${Math.floor(Number(labyrinth?.currentFloor) || 0)}`;
}

/**
 * The supply counts a payload carries, with the floor they were seen on, for `onlyShroudSpent`.
 * @param {Object} labyrinth - The labyrinth payload
 * @returns {{scope: string, shroud: number, torch: number}}
 */
export function supplySighting(labyrinth) {
    return { scope: floorScope(labyrinth), shroud: labyrinth?.shroudCount, torch: labyrinth?.torchCount };
}

/**
 * Whether a shroud and no torch went between two sightings of one floor. False with nothing to compare.
 * A preserved Expert shroud leaves the count as it was and cannot be seen here.
 * @param {Object|null} before - Earlier `supplySighting`
 * @param {Object} now - Later `supplySighting`
 * @returns {boolean}
 */
export function onlyShroudSpent(before, now) {
    return before?.scope === now.scope && now.shroud < before.shroud && now.torch >= before.torch;
}

/**
 * Whether the room that cleared in an update was shrouded rather than won: only a shroud was spent and one room
 * cleared. With more than one the update spans several events (a gap in the messages) and cannot be told apart.
 * @param {boolean} shroudOnly - `onlyShroudSpent` for the update
 * @param {Array<Object>} rooms - Output of readFloorRooms
 * @param {function(string): boolean} wasCleared - Whether the room at a coord was already cleared
 * @returns {boolean}
 */
export function clearWasShroud(shroudOnly, rooms, wasCleared) {
    return shroudOnly && rooms.filter((room) => room.isCleared && !wasCleared(room.coord)).length === 1;
}

/**
 * A bucket with its full-kit cohort retired when the fingerprint definition it
 * accumulated under is no longer the current one.
 *
 * The cohort is a set of running sums — judged fights, expected clears, their
 * variance — accumulated against the predictions in effect at the time. Those
 * predictions were made for a character the old fingerprint described and the
 * new one does not: v1 hashed gear alone, so folds from either side of a combat
 * level-up went into the same sums as though nothing had changed, and v2 did
 * the same across an ability swap or a house room. There is no way to unpick
 * which fold belongs to which side, so the whole cohort is retired and a fresh
 * one starts. Averaging across the boundary is the one outcome not on offer.
 *
 * `legacyCohortJudged` accumulates what has been retired, so the count is
 * reported rather than lost. `attempts` and `clears` are the server's own count
 * of what happened in the room and belong to no cohort — they are never touched
 * here, which is why the record's raw win rates survive a migration intact.
 *
 * A bucket written before the field existed carries no version and is treated
 * as v1, which is what it is: folded under the gear-only fingerprint.
 *
 * @param {Object} bucket - An accumulator bucket
 * @param {number} [version=FINGERPRINT_VERSION] - The definition in force
 * @returns {Object} The bucket unchanged, or a copy with the cohort rotated
 */
export function rotateCohortForFingerprint(bucket, version = FINGERPRINT_VERSION) {
    const stamped = bucket?.cohortFingerprintVersion;
    const was = Number.isInteger(stamped) && stamped > 0 ? stamped : 1;
    if (was === version) return bucket;

    const judged = Math.max(0, Number(bucket?.fullKitJudged) || 0);
    const expected = Math.max(0, Number(bucket?.fullKitExpected) || 0);
    // Nothing accumulated under the old definition, so only the stamp moves.
    // The counters are left absent rather than written as zeros: absent is how
    // a bucket that never had a cohort has always read, and writing zeros would
    // make a room never simmed indistinguishable from one whose cohort was
    // retired — and would put four new fields on every bucket in the record.
    if (judged <= 0 && expected <= 0) return { ...bucket, cohortFingerprintVersion: version };

    return {
        ...bucket,
        cohortFingerprintVersion: version,
        legacyCohortJudged: (Number(bucket?.legacyCohortJudged) || 0) + judged,
        fullKitJudged: 0,
        fullKitJudgedClears: 0,
        fullKitExpected: 0,
        fullKitVariance: 0,
    };
}

/**
 * Fold a floor's current state into the running totals.
 *
 * Counted as differences against what was last seen for each room, so the same
 * floor can be folded in repeatedly — `labyrinth_updated` arrives many times
 * per room — without inflating anything.
 *
 * A clear is counted once, on the transition. Attempts are counted as the
 * entry count rises. A room abandoned without a clear still contributes its
 * attempts, which is what stops the measured rate flattering itself: only
 * counting rooms you finished would drop every fight you gave up on.
 *
 * Because a cleared room is stripped of its contents, the monster credited with
 * a clear is the one last seen on that square rather than the one the room
 * still names — a cleared room names nothing. That memory is scoped to a run
 * and floor: coordinates repeat on every floor, and without the scope the first
 * update after descending would credit a fresh floor's already-cleared square
 * to whatever the last floor had standing in the same spot.
 *
 * The prediction is stamped on the bucket as the fights land, not looked up
 * when the record is read. A sim result lives in a cache keyed by loadout and
 * crates and does not survive a refresh, so a record read a week later would
 * mostly say "not simmed" — which is the one thing the record exists to avoid.
 * Comparing a fight to the number that was on screen when you walked into it is
 * also the honest comparison: that is the claim the sim actually made.
 *
 * Skilling and enhancing rooms are counted exactly like fights. A skilling room
 * is failed by running out of the two minutes rather than by dying, but it is
 * still a room the calculator gave a chance of clearing and still a room you
 * either cleared or did not, so the same entry counting answers the same
 * question about it.
 *
 * @param {Object} totals - { [key]: { attempts, clears, subjectHrid, roomLevel } }
 * @param {Object} seen - Per-room state from the last fold, keyed by coord
 * @param {Array<Object>} rooms - Output of readFloorRooms
 * @param {Object} [options] - { scope, predictedFor, shroudOnly }
 * @param {string} [options.scope] - Run-and-floor identity of this grid
 * @param {boolean} [options.shroudOnly] - The shroud count fell and the torch count did not since the last grid
 *   of this floor, so a room that cleared was shrouded rather than won
 * @param {Function} [options.predictedFor] - (subjectHrid, roomLevel, kind) => rate or null
 * @param {Object|null} [options.rules] - `countingRules()`, or null while the game's rules cannot be told
 * @param {string|null} [options.simVersion] - `simBuild()`, stamped beside the prediction as `predictedBy`
 * @param {boolean} [options.hold] - Count a single new entry of a fight without judging it, for `judgeLateEntries`
 *   once the fight has begun: the game may put other gear on in between
 * @returns {{totals: Object, seen: Object, changed: boolean, seenChanged: boolean, fights: Array<Object>}} New state.
 *   `fights` is what was counted, one entry per room; `held` ones carry the odds they were entered at as `odds`
 */
export function foldFloorOutcomes(totals, seen, rooms, options = {}) {
    const { scope = '', predictedFor, shroudOnly = false, rules = null, simVersion = null, hold = false } = options;
    const nextTotals = { ...totals };
    // Rebuilt from this grid rather than merged into the old one, so descending
    // a floor drops the previous floor's squares instead of accumulating a map
    // of every room of the whole run
    const nextSeen = {};
    const fights = [];
    // What this grid adds happened since the last one was read, so it belongs to these rules only if that one was
    // read under them too: the entries of a run that spans a patch, read after it, may be from either side
    const sameRules = !!rules && Object.values(seen || {})[0]?.rules === rules.sighting;
    let changed = false;
    // Reported separately because the room state has to be saved even when no
    // fight was counted — it is the only thing stopping the next session
    // counting every room's whole entry history over again
    let seenChanged = Object.keys(seen || {}).length !== rooms.length;
    const shrouded = clearWasShroud(
        shroudOnly,
        rooms,
        (coord) => seen?.[coord]?.scope === scope && seen[coord].isCleared
    );

    for (const room of rooms) {
        const before = seen?.[room.coord];
        // The same square on the same floor of the same run. A room that still
        // names a monster must name the same one; a stripped room names none,
        // and the scope is what stops that matching anything at all.
        const roomSubject = room.monsterHrid || room.skillHrid || '';
        const continuing =
            !!before &&
            before.scope === scope &&
            (!roomSubject || !before.subjectHrid || before.subjectHrid === roomSubject);

        const subjectHrid = roomSubject || (continuing ? before.subjectHrid : '');
        const kind = room.monsterHrid ? 'combat' : room.skillHrid ? 'skilling' : continuing ? before.kind : '';
        const roomLevel = room.roomLevel || (continuing ? before.roomLevel : 0);
        const priorEntries = continuing ? before.entryCount : 0;
        const priorCleared = continuing ? before.isCleared : false;

        const next = {
            scope,
            subjectHrid,
            kind,
            roomLevel,
            // A stripped room reports no entries. Keeping the count we had stops
            // the next fold reading that drop to zero as a fresh run of attempts
            entryCount: Math.max(room.entryCount, priorEntries),
            isCleared: room.isCleared || priorCleared,
            ...(rules ? { rules: rules.sighting } : {}),
        };
        // Whether an entry of this room was counted under these rules. A clear whose entries were not is no
        // sample of them: counted alone it would be a room won every time it was tried
        const countedEntry =
            sameRules &&
            (room.entryCount > priorEntries || (continuing && before.rules === next.rules && !!before.counted));
        if (countedEntry) next.counted = true;
        // Whether the entry now being fought was judged against a prediction, for the clear that may follow it in a
        // later update. Absent on a room last seen by a build that did not note it
        if (continuing && typeof before.judged === 'boolean') next.judged = before.judged;
        // Set by a merge whose main bucket and rules shares came from different copies (`notedWithBuckets`)
        if (continuing && before.bucketUnjudged && room.entryCount <= priorEntries) next.bucketUnjudged = true;
        if (continuing && before.bucketCleared && !next.isCleared) next.bucketCleared = true;
        if (continuing && before.clearCarried && room.entryCount <= priorEntries) next.clearCarried = true;
        nextSeen[room.coord] = next;
        if (
            !before ||
            before.scope !== next.scope ||
            before.subjectHrid !== next.subjectHrid ||
            before.entryCount !== next.entryCount ||
            before.isCleared !== next.isCleared ||
            before.rules !== next.rules
        ) {
            seenChanged = true;
        }
        if (!subjectHrid) continue;

        const newEntries = Math.max(0, room.entryCount - priorEntries);
        // A clear only counts for a room you actually entered. A revealed tile
        // can be cleared without a fight — a shroud, a beacon, a floor skip — and
        // the server marks it `isCleared` with `entryCount` still zero; counting
        // that booked a 1/1 at levels far above anything you could clear and
        // dragged the whole record toward "sim too low". A genuine first-try win
        // has its entry counted in the same update, so `room.entryCount` is
        // already at least one there. (The same guard the best-level tracker
        // applies in labyrinth-tracker.js.)
        // A room fought and lost earlier, then shrouded, does carry entries; `shrouded` is what rules it out.
        const entered = room.entryCount > 0 || priorEntries > 0;
        const newClear = room.isCleared && !priorCleared && entered && !shrouded ? 1 : 0;
        if (newEntries === 0 && newClear === 0) continue;

        const key = outcomeKey(subjectHrid, roomLevel);
        const odds = predictedFor ? rateOrNaN(predictedFor(subjectHrid, roomLevel, kind)) : NaN;
        // Several at once were fought while nobody looked: there is no fight to wait for
        const held = hold && kind === 'combat' && newEntries === 1;
        const predicted = held ? NaN : odds;
        if (newEntries > 0) next.judged = Number.isFinite(predicted);
        const entryJudged = next.judged;
        const countWith = (clear, judged) => (bucket) =>
            countEntries(
                bucket,
                { subjectHrid, kind, roomLevel },
                { newEntries, newClear: clear, predicted, entryJudged: judged, simVersion }
            );
        const count = countWith(newClear, entryJudged);
        // A clear the main bucket already holds is for the shares alone, as is the judgement of an entry it lacks
        const mainClear = continuing && before.bucketCleared ? 0 : newClear;
        const countMain =
            newEntries === 0 && mainClear === 0 && nextTotals[key]
                ? (bucket) => bucket
                : countWith(mainClear, next.bucketUnjudged ? false : entryJudged);
        const rulesKey = countedEntry ? rules.keyFor(subjectHrid) : null;
        nextTotals[key] = countUnderRules(nextTotals[key], countMain, rulesKey, count);
        fights.push({
            scope,
            coord: room.coord,
            key,
            subjectHrid,
            kind,
            roomLevel,
            entryCount: next.entryCount,
            newEntries,
            newClear,
            rulesKey,
            held,
            odds: Number.isFinite(odds) ? odds : null,
        });
        changed = true;
    }

    return { totals: nextTotals, seen: nextSeen, changed, seenChanged, fights };
}

/**
 * Judge entries already counted, by a prediction whose sim finished after they were.
 *
 * All or nothing: when the record no longer holds that many unjudged entries (a Reset, a copy taken in from another
 * device), none of it is judged, since a fight left out is mild and one judged twice is not.
 *
 * @param {Object} totals - The record
 * @param {Object} seen - The last sighting of each square
 * @param {{key: string, scope: string, coord: string, subjectHrid: string, entryCount: number, entries: number,
 *   won: number, rulesKey: string|null}} late - The entries, and whether the last of them has already cleared
 * @param {number} predicted - The chance they were fought at
 * @param {string|null} simVersion - `simBuild()`
 * @returns {{totals: Object, seen: Object}|null} New state, or null when nothing could be judged
 */
export function judgeLateEntries(totals, seen, late, predicted, simVersion) {
    const { key, entries, rulesKey } = late;
    const p = rateOrNaN(predicted);
    const { bucketUnjudged: _judgedNow, ...square } = seen?.[late.coord] ?? {};
    const same =
        square.scope === late.scope && square.subjectHrid === late.subjectHrid && square.entryCount === late.entryCount;
    // A clear a merge brought in is one the caller never saw happen
    const won = same && square.clearCarried ? 1 : late.won;
    const fits = (held) => {
        if (!held) return false;
        const { judged, clears } = judgedThen(held);
        return (Number(held.attempts) || 0) - judged >= entries && (Number(held.clears) || 0) - clears >= won;
    };
    const held = totals?.[key];
    if (!Number.isFinite(p) || !fits(held) || (rulesKey && !fits(held.byRules?.[rulesKey]))) return null;

    const judge = (one) => {
        const bucket = rotateCohortForFingerprint(one);
        const next = {
            ...bucket,
            predicted: p,
            fullKitJudged: (Number(bucket.fullKitJudged) || 0) + entries,
            fullKitJudgedClears: (Number(bucket.fullKitJudgedClears) || 0) + won,
            fullKitExpected: (Number(bucket.fullKitExpected) || 0) + p * entries,
            fullKitVariance: (Number(bucket.fullKitVariance) || 0) + p * (1 - p) * entries,
        };
        if (simVersion) next.predictedBy = simVersion;
        else delete next.predictedBy;
        return next;
    };
    // The clear of the entry still being fought comes in a later update, and goes by this note
    return {
        totals: { ...totals, [key]: countUnderRules(held, judge, rulesKey) },
        seen: same ? { ...seen, [late.coord]: { ...square, judged: true } } : seen,
    };
}

/**
 * Apply one count to a bucket, and again to its count under the rules it happened under.
 * @param {Object|undefined} held - The bucket so far
 * @param {function(Object|undefined): Object} count - Bucket => bucket with the count added
 * @param {string|null} rulesKey - Null when nothing says which rules it was
 * @param {function(Object|undefined): Object} [countShare] - For the share, where it differs
 * @returns {Object} The new bucket
 */
function countUnderRules(held, count, rulesKey, countShare = count) {
    const bucket = count(held);
    if (!rulesKey) return bucket;
    return { ...bucket, byRules: { ...held?.byRules, [rulesKey]: countShare(held?.byRules?.[rulesKey]) } };
}

/**
 * A bucket with one room's new entries and clear added.
 * @param {Object|undefined} held - The bucket so far
 * @param {{subjectHrid: string, kind: string, roomLevel: number}} room
 * @param {{newEntries: number, newClear: number, predicted: number, entryJudged: boolean|undefined,
 *   simVersion: string|null}} seen -
 *   `predicted` is NaN without a sim. `entryJudged` says whether the room's latest entry was judged
 * @returns {Object}
 */
function countEntries(
    held,
    { subjectHrid, kind, roomLevel },
    { newEntries, newClear, predicted, entryJudged, simVersion }
) {
    const bucket = rotateCohortForFingerprint(held || { subjectHrid, kind, roomLevel, attempts: 0, clears: 0 });
    const clears = bucket.clears + newClear;
    // The full-kit cohort: attempts folded with a prediction in effect at
    // fold time, under the current (full-ability) sim model. Expected clears
    // and their variance accumulate per fold at that moment's rate, so the
    // headline judges each fight against the claim actually on screen —
    // never against one recomputed later by a newer engine. Buckets written
    // before these counters existed carry none and read as the legacy
    // cohort, which the headline excludes rather than deletes.
    //
    // Judged moves in lockstep with `attempts` below — the SAME delta, not
    // `max(newEntries, newClear)`. An entry and its clear usually arrive in
    // separate floor updates, so the old max counted every such clear as a
    // second judged attempt and banked a second expected clear for it;
    // a real record read "expected 3296 over 3927" against 2601 actual
    // fights and called itself 109 sd below the sim (2026-08-29).
    const nextAttempts = Math.max(bucket.attempts + newEntries, clears);
    const counted = nextAttempts - bucket.attempts;
    const priorJudged = Number(bucket.fullKitJudged) || 0;
    const judgedNow = Number.isFinite(predicted) ? counted : 0;
    // A clear is judged when its own attempt was, and only then. The sim often finishes, or its result is lost to a
    // reload, between the entry and the clear: going by the prediction at the clear added wins no judged attempt had
    // made, and dropped wins of attempts that stayed judged as losses. Without a note on the entry (an attempt first
    // counted here, or a room last seen by an older build) the prediction at the clear is all there is
    const clearJudged =
        newClear > 0 && (counted > 0 || entryJudged === undefined ? Number.isFinite(predicted) : entryJudged);
    const cohort =
        Number.isFinite(predicted) || (clearJudged && priorJudged > 0)
            ? {
                  fullKitJudged: priorJudged + judgedNow,
                  // Clears can never outnumber the attempts they are judged against
                  fullKitJudgedClears: Math.min(
                      (Number(bucket.fullKitJudgedClears) || 0) + (clearJudged ? newClear : 0),
                      priorJudged + judgedNow
                  ),
                  fullKitExpected: (Number(bucket.fullKitExpected) || 0) + (judgedNow ? predicted * judgedNow : 0),
                  fullKitVariance:
                      (Number(bucket.fullKitVariance) || 0) + (judgedNow ? predicted * (1 - predicted) * judgedNow : 0),
              }
            : {};
    const next = {
        ...bucket,
        subjectHrid,
        kind: kind || bucket.kind || '',
        // A room won on the first try can clear before any update showed it
        // being entered, and a clear that outran its own attempt would give
        // a rate above 100%. The victory was an attempt whether or not the
        // entry count was ever seen to rise.
        attempts: nextAttempts,
        clears,
        ...(Number.isFinite(predicted) ? { predicted } : {}),
        ...cohort,
    };
    // Written with the prediction it names, and gone with it when the version cannot be told
    if (Number.isFinite(predicted)) {
        if (simVersion) next.predictedBy = simVersion;
        else delete next.predictedBy;
    }
    return next;
}

/**
 * Fold one finished room into the record.
 *
 * The floor's entry counts answer "did it clear", which is all a fight will
 * tell you. A skilling room says far more: the server states the success and
 * double chance it is using, and then plays out every action, so three numbers
 * can be set beside each other — what Toolasha's formula predicted, what the
 * server says the rate is, and what actually happened. The first two
 * disagreeing is a bug in the formula and needs no statistics at all; the last
 * two disagreeing needs a sample.
 *
 * Time and experience are folded in the same pass because they are only
 * knowable per finished room: the floor never says how long anything took.
 *
 * Rooms you gave up on are folded in too, for their time. A labyrinth room pays
 * only when it is completed, so an abandoned one is time spent for nothing —
 * and leaving it out would quietly raise the measured experience per hour every
 * time you walked away from a room, which is precisely backwards. Its duration
 * is kept apart from the cleared rooms' so it cannot distort what a room takes
 * to finish, which is a different question.
 *
 * @param {Object} totals - The record
 * @param {Object} result - { subjectHrid, roomLevel, kind, cleared, seconds, xp,
 *   actions, successes, doubles, predictedSeconds, predictedSuccess,
 *   predictedDouble, serverSuccess, serverDouble }
 * @param {string|null} [rulesKey] - `countingRules().keyFor(...)` when the whole visit was under the current rules
 * @returns {Object} New totals
 */
export function foldRoomResult(totals, result, rulesKey = null) {
    const subjectHrid = result?.subjectHrid;
    if (!subjectHrid) return totals || {};

    const roomLevel = Math.max(0, Math.floor(Number(result.roomLevel) || 0));
    const key = outcomeKey(subjectHrid, roomLevel);
    return {
        ...totals,
        [key]: countUnderRules((totals || {})[key], (held) => countVisit(held, result, roomLevel), rulesKey),
    };
}

/**
 * A bucket with one finished visit added.
 * @param {Object|undefined} held - The bucket so far
 * @param {Object} result - See {@link foldRoomResult}
 * @param {number} roomLevel - The room's level, as the bucket holds it
 * @returns {Object}
 */
function countVisit(held, result, roomLevel) {
    const subjectHrid = result.subjectHrid;
    const bucket = held || { subjectHrid, kind: result.kind || '', roomLevel, attempts: 0, clears: 0 };
    const add = (field, value) => (bucket[field] || 0) + Math.max(0, Number(value) || 0);

    // Each room's own rate, kept as a running sum and sum of squares so a mean
    // and a spread can be recovered without storing every room.
    //
    // Pooling every action across every room is what the per-action figures used
    // to do, and a skilling room ends the moment you clear it — so a lucky room
    // contributes ten actions and an unlucky one contributes the full two
    // minutes of them. The pool is then mostly made of unlucky rooms and reads
    // several points below the rate the server states, for no reason but the
    // stopping rule.
    //
    // Doubles are counted against *successes*, because that is what they roll
    // on. Against all actions they read about a quarter of the stated rate,
    // which looked like the loudest fault in the record and was only ever a
    // denominator.
    const actions = Math.max(0, Number(result.actions) || 0);
    const successes = Math.max(0, Number(result.successes) || 0);
    const doubles = Math.max(0, Number(result.doubles) || 0);
    const ratios = {};
    if (actions > 0) {
        const rate = successes / actions;
        ratios.successRatioSum = add('successRatioSum', rate);
        ratios.successRatioSquares = add('successRatioSquares', rate * rate);
        ratios.successRatioRooms = add('successRatioRooms', 1);
    }
    if (successes > 0) {
        const rate = doubles / successes;
        ratios.doubleRatioSum = add('doubleRatioSum', rate);
        ratios.doubleRatioSquares = add('doubleRatioSquares', rate * rate);
        ratios.doubleRatioRooms = add('doubleRatioRooms', 1);
    }

    // Predictions are last-write-wins rather than averaged. They are what the
    // calculator says for the gear you have on now, and averaging today's
    // prediction with one made for gear you have since replaced produces a
    // number nothing ever claimed.
    const stamp = {};
    for (const field of [
        'predictedSeconds',
        'predictedFightSeconds',
        'predictedSuccess',
        'predictedDouble',
        'serverSuccess',
        'serverDouble',
    ]) {
        const value = rateOrNaN(result[field]);
        if (Number.isFinite(value)) stamp[field] = value;
    }

    return {
        ...bucket,
        subjectHrid,
        kind: result.kind || bucket.kind || '',
        roomLevel,
        rooms: add('rooms', 1),
        seconds: add('seconds', result.seconds),
        clearedRooms: add('clearedRooms', result.cleared ? 1 : 0),
        clearedSeconds: add('clearedSeconds', result.cleared ? result.seconds : 0),
        xp: add('xp', result.xp),
        actions: add('actions', result.actions),
        successes: add('successes', result.successes),
        doubles: add('doubles', result.doubles),
        fights: add('fights', result.fights),
        fightSeconds: add('fightSeconds', result.fightSeconds),
        fightSquares: add('fightSquares', result.fightSquares),
        ...ratios,
        ...stamp,
    };
}

/** What a bucket last heard of a room's rates: a claim about the game as it was when it was written */
const CLAIMS = [
    'predicted',
    'predictedBy',
    'predictedSeconds',
    'predictedFightSeconds',
    'predictedSuccess',
    'predictedDouble',
    'serverSuccess',
    'serverDouble',
];

/**
 * The record as counted under the current rules alone.
 * @param {Object} totals - The record
 * @param {{keyFor: function(string): string}|null} rules - `countingRules()`; null gives an empty record, since
 *   nothing can then be called current
 * @returns {Object} Buckets of the usual shape
 */
export function totalsUnderRules(totals, rules) {
    const out = {};
    if (!rules) return out;
    for (const [key, bucket] of Object.entries(totals || {})) {
        const counted = bucket?.byRules?.[rules.keyFor(bucketSubject(bucket))];
        if (counted) out[key] = counted;
    }
    return out;
}

/**
 * What the record holds besides the current rules' share: the fights from before a patch, and the ones that
 * nothing places on either side of it.
 *
 * Each room keeps the claims made at the time. Where the room was also counted under the current rules its last
 * stamped claims are today's, so they go, and the clear chance is the mean of the ones its fights were judged by.
 *
 * @param {Object} totals - The record
 * @param {Object} current - The same record through {@link totalsUnderRules}
 * @returns {Object} Buckets of the usual shape
 */
export function totalsBesides(totals, current) {
    const out = {};
    for (const [key, bucket] of Object.entries(totals || {})) {
        const now = current?.[key];
        if (!now) {
            out[key] = bucket;
            continue;
        }
        // A merge can leave the share the fuller of the two; there is nothing besides it then
        if ((Number(now.attempts) || 0) >= (Number(bucket.attempts) || 0)) continue;
        const rest = totalsSince({ [key]: bucket }, { [key]: now })[key];
        if (!rest) continue;
        const { judged, expected } = repairedCohort(rest);
        const past = { ...rest };
        for (const field of CLAIMS) delete past[field];
        if (judged > 0) past.predicted = expected / judged;
        out[key] = past;
    }
    return out;
}

/**
 * How many entries a reading under the current rules leaves out, and how many of them are surely from before.
 *
 * An entry counts as from before when it was counted under other rules, or when the room had not been counted
 * into since the patch the last time anything could tell (`attemptsBeforePatch`, or the bucket's own clock).
 *
 * @param {Object} totals - The record
 * @param {Object} current - The same record through {@link totalsUnderRules}
 * @param {{keyFor: function(string): string}|null} rules - `countingRules()`
 * @param {function(number): boolean} isBefore - Whether a moment is before the patch
 * @returns {{older: number, earlierVersion: number, unknown: number}} `earlierVersion`: filed since the patch, under
 *   another release or other monster numbers
 */
export function entriesLeftOut(totals, current, rules, isBefore) {
    const out = { older: 0, earlierVersion: 0, unknown: 0 };
    for (const [key, bucket] of Object.entries(totals || {})) {
        const attempts = Math.max(0, Number(bucket?.attempts) || 0);
        const left = Math.max(0, attempts - (Number(current?.[key]?.attempts) || 0));
        if (!left) continue;
        const own = rules?.keyFor(bucketSubject(bucket));
        // What was filed under the rules from before the patch is part of what the room held when it landed
        let filedBefore = 0;
        let filedOther = 0;
        for (const [id, counted] of Object.entries(bucket.byRules || {})) {
            if (!rules || id === own) continue;
            if (id.startsWith('before|')) filedBefore += Number(counted?.attempts) || 0;
            else filedOther += Number(counted?.attempts) || 0;
        }
        let older = Math.max(filedBefore, Number(bucket.attemptsBeforePatch) || 0);
        if (isBefore(Number(bucket.updatedAt) || 0)) older = left;
        older = Math.min(left, older);
        const earlierVersion = Math.min(left - older, filedOther);
        out.older += older;
        out.earlierVersion += earlierVersion;
        out.unknown += left - older - earlierVersion;
    }
    return out;
}

/**
 * What one bucket's finished rooms measured, or null where nothing was.
 * @param {Object} bucket - Accumulator bucket
 * @returns {Object|null} { rooms, secondsPerRoom, xpPerHour, success, double, actions }
 */
export function roomMeasurements(bucket) {
    const rooms = Math.max(0, Math.floor(Number(bucket?.rooms) || 0));
    if (!rooms) return null;

    const seconds = Math.max(0, Number(bucket.seconds) || 0);
    const actions = Math.max(0, Math.floor(Number(bucket.actions) || 0));
    const xp = Math.max(0, Number(bucket.xp) || 0);
    // Older records predate the split and counted only completed rooms
    const clearedRooms = Math.max(0, Math.floor(Number(bucket.clearedRooms ?? rooms) || 0));
    const clearedSeconds = Math.max(0, Number(bucket.clearedSeconds ?? seconds) || 0);

    return {
        rooms,
        clearedRooms,
        actions,
        seconds,
        // How long the room takes to finish — a question only the rooms you
        // finished can answer
        secondsPerRoom: clearedRooms > 0 && clearedSeconds > 0 ? clearedSeconds / clearedRooms : null,
        // How long a clear costs: every second spent in the room, whether the
        // visit ended in a clear or not, divided by the clears it bought. This
        // is the figure the calculator's `expectedSeconds` is, and it is the one
        // that can be compared with it — see `roomTiming`.
        secondsPerClear: clearedRooms > 0 && seconds > 0 ? seconds / clearedRooms : null,
        // Measured throughput: real experience over all the time it cost,
        // including the attempts that paid nothing
        xpPerHour: seconds > 0 && xp > 0 ? (xp / seconds) * 3600 : null,
        successCount: Math.max(0, Math.floor(Number(bucket.successes) || 0)),
        success: actions > 0 ? (Number(bucket.successes) || 0) / actions : null,
        // Against successes, which is what a double rolls on. Against every
        // action it read about a quarter of the stated rate — a denominator
        // rather than a fault.
        double:
            Number(bucket.successes) > 0 ? (Number(bucket.doubles) || 0) / Math.max(1, Number(bucket.successes)) : null,
        perRoom: {
            success: roomMean(bucket, 'successRatio', actions),
            double: roomMean(bucket, 'doubleRatio', Math.max(0, Math.floor(Number(bucket.successes) || 0))),
        },
    };
}

/**
 * The mean of one rate across rooms, with the spread of that mean.
 *
 * A room is the unit that was actually sampled. The actions inside it are not
 * independent of how it went — a skilling room ends the moment you clear it, so
 * a lucky room contributes few actions and an unlucky one contributes the full
 * budget of them, and pooling actions therefore weights the unlucky rooms
 * heavily enough to drag the figure several points below the truth.
 *
 * The interval is the standard error of the mean rather than a Wilson interval,
 * because what is being averaged is a set of rates and not a set of coin flips.
 * One room can produce a mean but not a spread, so it gets no interval — which
 * is right: one room says nothing about how much rooms vary.
 *
 * @param {Object} bucket - Accumulator bucket
 * @param {string} prefix - `successRatio` or `doubleRatio`
 * @param {number} trials - Underlying draws, for the floor on the interval
 * @returns {{rate: number, rooms: number, low: number, high: number}|null}
 */
function roomMean(bucket, prefix, trials) {
    const rooms = Math.max(0, Math.floor(Number(bucket?.[`${prefix}Rooms`]) || 0));
    // Records predate this and hold no per-room sums; there is nothing to
    // recover them from, so the caller falls back to the pooled figure
    if (!rooms) return null;

    const sum = Number(bucket[`${prefix}Sum`]) || 0;
    const squares = Number(bucket[`${prefix}Squares`]) || 0;
    const rate = sum / rooms;

    if (rooms < 2) return { rate, rooms, low: null, high: null };

    // Sample variance from the running sums, floored at zero against the
    // rounding that the subtraction can produce when every room agreed
    const variance = Math.max(0, (squares - rooms * rate * rate) / (rooms - 1));
    const between = Math.sqrt(variance / rooms);

    // Rooms that happen to agree exactly give a variance of zero, and a
    // zero-width interval would call any difference at all a contradiction —
    // six rooms that each went 4-for-22 do not pin the rate to nine decimal
    // places. The floor is the ordinary binomial error over the same draws, so
    // the interval can never be narrower than the sample itself allows.
    const within = trials > 0 ? Math.sqrt((rate * (1 - rate)) / trials) : Infinity;
    const margin = 1.96 * Math.max(between, within);
    return { rate, rooms, low: Math.max(0, rate - margin), high: Math.min(1, rate + margin) };
}

/** Lost fights a sim that won every one of its own still allows for, 19 times in 20 (the rule of three) */
const RULE_OF_THREE = 3;
/** The fewest fights a room sim is taken to have run (`DECISION_MIN_TRIALS`) */
const FEWEST_SIM_FIGHTS = 40;
/**
 * The fights a room sim runs before it stops at 100%: what the default precision of 1 point asks for. The record does
 * not keep the count, and a player's own precision setting moves it (100 at the least).
 */
const USUAL_SIM_FIGHTS = 189;

/**
 * The odds a set of attempts is held to, once a simulated near-certainty is allowed its sampling error.
 *
 * A sim that won all N of its fights has not shown a sure win: a loss rate up to about 3/N would often have given the
 * same result. N is not on record, so the allowance is 3 in 40 for a small record and shrinks as the real fights grow,
 * down to 3 in 189. Real fights cannot make the sim's own sample larger than it was, so it stops there.
 *
 * Only what the near-certain attempts missed themselves is allowed for, and only up to the allowance: ones that lost
 * nothing keep their odds, or they would hide a miss of the uncertain ones beside them. They share one allowance, since
 * one each would let fifty levels of ten fights lose one in ten everywhere. At the edge of the allowance nothing
 * changes, so there is no jump between a mean of 100% and one just under it.
 *
 * @param {Array<{attempts: number, clears: number, rate: number}>} parts - Attempts that shared a rate
 * @param {boolean} short - The record fell short of the odds; otherwise it beat them, and near 0% is what is eased
 * @returns {Array<{attempts: number, clears: number, rate: number}>}
 */
function easedParts(parts, short) {
    /** How likely the outcome was that did not come */
    const claim = (rate) => (short ? rate : 1 - rate);
    const isSure = (part) => claim(part.rate) > 1 - RULE_OF_THREE / FEWEST_SIM_FIGHTS;
    let attempts = 0;
    let missed = 0;
    for (const part of parts) {
        if (!isSure(part)) continue;
        attempts += part.attempts;
        missed += part.attempts * claim(part.rate) - (short ? part.clears : part.attempts - part.clears);
    }
    if (!(attempts > 0) || !(missed > 0)) return parts;
    const least = 1 - RULE_OF_THREE / Math.min(Math.max(attempts, FEWEST_SIM_FIGHTS), USUAL_SIM_FIGHTS);
    return parts.map((part) => {
        if (!isSure(part)) return part;
        const stated = claim(part.rate);
        return { ...part, rate: claim(Math.max(Math.min(stated, least), stated - missed / attempts)) };
    });
}

/**
 * Compare a measured rate against a predicted one.
 *
 * "Off" means the measurement's own interval excludes the prediction — the
 * sample is saying something the model does not allow for. Small samples say
 * nothing, which is the point: twenty-one fights can condemn a 24% claim but
 * cannot condemn a 5% one.
 *
 * @param {number} clears - Fights won
 * @param {number} attempts - Fights had
 * @param {number} predicted - The simulated clear rate, 0..1
 * @param {Function} interval - wilsonInterval, injected to keep this pure
 * @param {boolean} [simulated] - The rate came from simulated fights, not from a formula or the server
 * @returns {Object} { observed, low, high, verdict, likelihood }
 */
export function compareToPrediction(clears, attempts, predicted, interval, simulated = false) {
    const n = Math.max(0, Math.floor(attempts));
    const wins = Math.min(Math.max(0, Math.floor(clears)), n);
    if (n === 0) return { observed: null, verdict: 'no data' };

    const observed = wins / n;
    const { low, high } = interval(wins, n);
    const stated = Math.min(1, Math.max(0, Number(predicted) || 0));
    const p = simulated ? easedParts([{ attempts: n, clears: wins, rate: stated }], observed < stated)[0].rate : stated;

    let verdict = 'consistent';
    if (Number.isFinite(predicted)) {
        if (p < low) verdict = 'sim too low';
        else if (p > high) verdict = 'sim too high';
    }

    // `p` reads a missing prediction as 0, which would then be a claim to contradict
    const claim = Number.isFinite(predicted) ? p : NaN;
    return { observed, low, high, verdict, likelihood: binomialTailLikelihood(wins, n, claim) };
}

/**
 * One room's judged attempts against what they were predicted, under the minimum every reading of the record has.
 *
 * @param {{judged: number, clears: number, expected: number}} cohort - From {@link judgedThen}, with something judged
 * @param {Function} interval - wilsonInterval, injected to keep this pure
 * @param {boolean} simulated - The odds came from simulated fights
 * @returns {Object} What {@link compareToPrediction} returns, 'too few to call' below the minimum, and `predicted`
 */
export function judgeRoom({ judged, clears, expected }, interval, simulated) {
    const predicted = Math.min(1, expected / judged);
    const reading = compareToPrediction(clears, judged, predicted, interval, simulated);
    if (judged < MIN_CALIBRATION_FIGHTS) reading.verdict = 'too few to call';
    return { ...reading, predicted };
}

/** A sum left a hair off a whole number by floating point, put back on it */
const snapped = (value) => (Math.abs(value - Math.round(value)) < 1e-9 ? Math.round(value) : value);

/**
 * A bucket's full-kit cohort, with the double-count already on disk undone.
 *
 * Counters written before the lockstep fix judged most clears twice — once at
 * the entry that raised the count, once at the clear that flipped in a later
 * update — so a stored `fullKitJudged` can exceed the bucket's own attempts,
 * and `fullKitExpected` carries an extra predicted clear for each. Judged can
 * never truly exceed attempts, so the overrun IS the double-count: judged is
 * clamped to attempts and expected/variance are scaled down with it. The scale
 * assumes the doubled folds accrued at roughly the bucket's own rate — exact
 * for a bucket whose prediction held still, approximate where it drifted, and
 * either is far nearer the truth than a headline 109 sd below the sim
 * (2026-08-29). New folds count in lockstep and pass through untouched.
 *
 * @param {Object} bucket - A stored outcome bucket
 * @returns {{judged: number, clears: number, expected: number, variance: number}}
 */
function repairedCohort(bucket) {
    const judged = Math.max(0, Number(bucket.fullKitJudged) || 0);
    const clears = Math.max(0, Number(bucket.fullKitJudgedClears) || 0);
    // Subtracting a mark leaves residues, and 0.9999999999999998 is not the certainty it was
    const expected = Math.max(0, snapped(Number(bucket.fullKitExpected) || 0));
    const variance = Math.max(0, snapped(Number(bucket.fullKitVariance) || 0));
    const attempts = Math.max(0, Number(bucket.attempts) || 0);
    if (judged <= attempts || judged <= 0) {
        return { judged, clears: Math.min(clears, judged), expected, variance };
    }
    const scale = attempts / judged;
    return {
        judged: attempts,
        clears: Math.min(clears, attempts),
        expected: expected * scale,
        variance: variance * scale,
    };
}

/**
 * The attempts of one bucket that had a prediction when they were fought, and what those predictions add up to.
 * @param {Object} bucket - A stored outcome bucket
 * @returns {{judged: number, clears: number, expected: number, variance: number}} All zero when none had one
 */
export function judgedThen(bucket) {
    return repairedCohort(rotateCohortForFingerprint(bucket || {}));
}

/**
 * The whole record, one row per monster and level, worst-sampled last.
 *
 * Attempts are judged by the odds they were fought at, never by today's: gear bought since raises today's odds, and
 * old losses set against them read as a sim that was too high when it was not. `predicted` is therefore the mean of
 * the predictions in effect at each judged attempt, and `observed` and its band cover those attempts alone.
 * An attempt with no prediction from its time is not judged; `attempts - cohort.judged` says how many. Today's odds
 * ride along as `now`, for showing beside the verdict.
 *
 * @param {Object} totals - The record
 * @param {Object} [options] - { predictedFor, interval, orderOf }
 * @param {Function} [options.predictedFor] - (monsterHrid, roomLevel, kind) => today's rate or null
 * @param {Function} options.interval - wilsonInterval, injected to keep this pure
 * @param {Function} [options.orderOf] - (subjectHrid) => sort key, so the list can
 *   follow the game's own order rather than the size of the sample
 * @returns {Array<Object>} Rows, in the game's order when one is given and
 *   most-fought first otherwise. A row with nothing judged has a null `predicted`, and `observed` over every attempt
 */
export function accuracyRows(totals, { predictedFor, interval, orderOf } = {}) {
    const rows = [];
    for (const bucket of Object.values(totals || {})) {
        const subjectHrid = bucketSubject(bucket);
        // The cohort as the current fingerprint definition sees it — see the
        // `cohort` field below for why the read path rotates too
        const current = rotateCohortForFingerprint(bucket);
        const cohort = repairedCohort(current);
        const now = predictedFor ? rateOrNaN(predictedFor(subjectHrid, bucket.roomLevel, bucket.kind)) : NaN;
        const known = cohort.judged > 0;
        const kind = bucket.kind || (subjectHrid.startsWith('/skills/') ? 'skilling' : 'combat');
        // A skilling room's rate is worked out, not sampled. The record keeps no fight count beside a simulated one
        const verdict = known
            ? judgeRoom(cohort, interval, kind === 'combat')
            : { ...compareToPrediction(bucket.clears, bucket.attempts, null, interval), predicted: null };
        const measured = roomMeasurements(bucket);

        rows.push({
            subjectHrid,
            kind,
            monster: subjectHrid.split('/').pop(),
            level: bucket.roomLevel,
            attempts: bucket.attempts,
            clears: bucket.clears,
            predicted: verdict.predicted,
            now: Number.isFinite(now) ? now : null,
            // Which sim made the last stored prediction; absent on a record from before that was kept
            predictedBy: bucket.predictedBy ?? null,
            observed: verdict.observed,
            low: verdict.low,
            high: verdict.high,
            likelihood: known ? verdict.likelihood : null,
            verdict: known ? verdict.verdict : 'not judged',
            measured,
            timing: roomTiming(bucket, measured),
            fightLength: fightLength(bucket),
            rates: actionRates(bucket, measured, interval),
            // The full-kit cohort's share of this bucket, with expected clears
            // summed at the prediction in effect when each fight was folded. A
            // bucket predating the counters reads all zeros — the legacy cohort.
            //
            // Rotated on the way out as well as on the way in: a room not
            // fought since the fingerprint changed has never been through the
            // fold, so its stored cohort is still the old definition's, and
            // reading it here would put pre-migration sums into a current-
            // version headline. Rotation is idempotent, so a bucket the fold
            // already rotated passes straight through.
            cohort,
            // How many of the judged ones were simmed afterwards, from the build saved with the fight
            later: Math.max(0, Number(bucket.later) || 0),
            // How many judged fights the fingerprint migration set aside for
            // this room — reported so a thinned cohort is explained rather than
            // looking like history that vanished
            legacyCohortJudged: Math.max(0, Number(current.legacyCohortJudged) || 0),
        });
    }
    return sortAccuracyRows(rows, orderOf);
}

/**
 * Put accuracy rows in the order `accuracyRows` returns them, in place.
 *
 * Exported so a caller that builds the rows a bucket at a time — the Accuracy
 * tab spreads the work over several frames — gets exactly the order a single
 * pass gives. The sort is stable, so rows built in the record's own order end
 * up where they would have.
 *
 * @param {Array<Object>} rows - From `accuracyRows`
 * @param {Function} [orderOf] - (subjectHrid) => sort key
 * @returns {Array<Object>} The same array
 */
export function sortAccuracyRows(rows, orderOf) {
    // The game's order, and within a room type by level, so a subject's rooms
    // read as a progression rather than being scattered through the list by how
    // often each happened to be fought
    if (orderOf) {
        rows.sort(
            (a, b) =>
                compareOrder(orderOf(a.subjectHrid), orderOf(b.subjectHrid)) ||
                a.level - b.level ||
                a.subjectHrid.localeCompare(b.subjectHrid)
        );
    } else {
        rows.sort((a, b) => b.attempts - a.attempts || b.clears - a.clears);
    }
    return rows;
}

/**
 * Compare two order keys, whatever the game gave us.
 *
 * `sortIndex` is a number when the client data has one and a name when it does
 * not, and a room type the data has never heard of has neither — those go last
 * rather than to the top, which is where an undefined would otherwise sort.
 *
 * @param {number|string|null} a - Order key
 * @param {number|string|null} b - Order key
 * @returns {number}
 */
function compareOrder(a, b) {
    const missing = (value) => value === null || value === undefined;
    if (missing(a) && missing(b)) return 0;
    if (missing(a)) return 1;
    if (missing(b)) return -1;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a).localeCompare(String(b));
}

/**
 * How long the calculator said a clear costs, against how long one cost.
 *
 * The prediction is `expectedSeconds`, and what that means is the whole of this
 * function. It is **time per clear including the attempts you lose** — for a
 * fight, the average fight length divided by the win rate; for a skilling room,
 * the expected time of an attempt divided by the clear chance. A room you clear
 * one time in five is predicted to cost roughly five attempts' worth of
 * seconds, not one.
 *
 * It used to be compared against the mean duration of the visits that ended in
 * a clear, which is a different quantity in two compounding ways. It threw away
 * every second spent on visits that ended in defeat — the exact term the
 * prediction is mostly made of — and then it selected on the outcome, keeping
 * the visits that happened to go well. The two errors do not cancel; they point
 * opposite ways depending on how the room went, which is why the same record
 * showed first-try clears finishing in a third of the predicted time and
 * multi-attempt rooms taking three times it.
 *
 * The comparable measurement is every second spent in the room, whatever came
 * of the visit, divided by the clears those seconds bought. Nothing is
 * conditioned on and nothing is discarded, so it estimates the same ratio the
 * prediction is: total time ÷ total clears.
 *
 * A room never cleared has no figure — the cost of a clear you have not had is
 * not zero and not the time you wasted, it is unknown — and the prediction for
 * such a room is infinite anyway.
 *
 * @param {Object} bucket - Accumulator bucket
 * @param {Object} measured - From `roomMeasurements`
 * @returns {Object|null}
 */
function roomTiming(bucket, measured) {
    const predicted = rateOrNaN(bucket.predictedSeconds);
    if (!measured?.secondsPerClear || !Number.isFinite(predicted) || predicted <= 0) return null;

    const actual = measured.secondsPerClear;
    return {
        predicted,
        actual,
        ratio: actual / predicted,
        // What the figure is made of, because a ratio from two clears is a
        // different claim from one built out of forty
        clears: measured.clearedRooms,
        visits: measured.rooms,
        seconds: measured.seconds,
        // The old reading, kept so the two can be seen apart. Where they differ
        // a lot, the room is one you have been losing.
        perFinishedVisit: measured.secondsPerRoom,
    };
}

/**
 * How long a fight ran, against how long the sim thought it would.
 *
 * The sharpest thing a combat room can say. Its clear rate needs hundreds of
 * fights before an interval closes far enough to contradict anything, and a
 * room gives you ten — but every attempt has a duration, win or lose, and the
 * sim predicts one. A model that has the fight itself wrong shows up here long
 * before it does there.
 *
 * Nothing is conditioned on: `avgFightSeconds` is the mean over every simulated
 * fight including the losses, and this is the mean over every attempt including
 * the losses. The spread is the sample's own, and that of a few fights is no
 * spread, so the verdict waits for as many as every other one here.
 *
 * @param {Object} bucket - Accumulator bucket
 * @returns {Object|null}
 */
function fightLength(bucket) {
    const predicted = rateOrNaN(bucket?.predictedFightSeconds);
    const fights = Math.max(0, Math.floor(Number(bucket?.fights) || 0));
    const total = Math.max(0, Number(bucket?.fightSeconds) || 0);
    if (!fights || !total || !Number.isFinite(predicted) || predicted <= 0) return null;

    const actual = total / fights;
    const squares = Math.max(0, Number(bucket.fightSquares) || 0);
    const variance = fights > 1 ? Math.max(0, (squares - fights * actual * actual) / (fights - 1)) : 0;
    const margin = fights > 1 ? 1.96 * Math.sqrt(variance / fights) : null;

    const low = margin === null ? null : Math.max(0, actual - margin);
    const high = margin === null ? null : actual + margin;

    let verdict = 'consistent';
    if (fights < MIN_CALIBRATION_FIGHTS) verdict = 'too few to call';
    else if (predicted < low) verdict = 'sim too fast';
    else if (predicted > high) verdict = 'sim too slow';

    return { predicted, actual, fights, low, high, verdict, ratio: actual / predicted };
}

/**
 * Per-action success and double: what the calculator predicted, what the server
 * says it is using, and what the actions actually did.
 *
 * The server's own figure is the sharpest test in the whole record. It arrives
 * with every action, it needs no sample at all, and if the calculator disagrees
 * with it the formula is simply wrong — no amount of play will make a wrong
 * formula right, and no amount will reveal it either unless the two are set
 * side by side.
 */
function actionRates(bucket, measured, interval) {
    if (!measured?.actions) return null;

    const out = {};
    for (const [name, field, pooledRate, trials] of [
        ['success', 'Success', measured.success, measured.actions],
        ['double', 'Double', measured.double, measured.successCount],
    ]) {
        const predicted = rateOrNaN(bucket[`predicted${field}`]);
        const server = rateOrNaN(bucket[`server${field}`]);
        const perRoom = measured.perRoom?.[name] || null;

        // The per-room mean is the reading, and the pooled one is the fallback
        // for records written before rooms were measured separately. Where both
        // exist the pooled figure is still carried, because the gap between them
        // is itself the size of the stopping-rule bias.
        const observed = perRoom ? perRoom.rate : pooledRate;
        const pooledCheck = compareToPrediction(Math.round(pooledRate * trials), trials, server, interval);
        const low = perRoom ? perRoom.low : pooledCheck.low;
        const high = perRoom ? perRoom.high : pooledCheck.high;

        let verdict = 'consistent';
        // Both shapes of "no reading" have to be caught. A per-room mean too
        // thin to band stores null; `compareToPrediction` given no trials at all
        // returns before it computes an interval, so its bounds come back
        // undefined — and `undefined === null` is false, while `server < undefined`
        // and `server > undefined` are both false, so a strict null test let a
        // row that measured nothing fall through and print as agreeing with the
        // server. That is exactly a double rate on a room with actions but no
        // successes: no trials, no interval, and nothing to be consistent with.
        if (!Number.isFinite(server)) verdict = 'no server rate';
        else if (!Number.isFinite(low) || !Number.isFinite(high)) verdict = 'too few rooms';
        else if (server < low) verdict = 'sim too low';
        else if (server > high) verdict = 'sim too high';

        out[name] = {
            predicted: Number.isFinite(predicted) ? predicted : null,
            server: Number.isFinite(server) ? server : null,
            observed,
            pooled: pooledRate,
            rooms: perRoom ? perRoom.rooms : 0,
            trials,
            low,
            high,
            verdict,
            // A formula that disagrees with the rate the server states is wrong
            // outright, which is a different and much louder problem than a run
            // of bad luck
            formulaOff:
                Number.isFinite(predicted) && Number.isFinite(server) ? Math.abs(predicted - server) > 0.005 : false,
        };
    }
    return out;
}

/**
 * The record in one line: how many fights, and how many clears the sim owed you
 * against how many you got.
 *
 * Expected clears are summed only over the attempts that had a prediction when they were fought, each at that
 * prediction, so the comparison is like for like — folding in unjudged ones would credit the sim with nought
 * expected clears for fights it never made a claim about. `unjudged` counts those instead.
 *
 * `cohort` holds the same figures under the names older readers know. Its `legacyExcluded` is the part of
 * `unjudged` that did have a prediction, from a sim model or build reading since replaced.
 *
 * @param {Array<Object>} rows - Output of accuracyRows
 * @param {Function} [interval] - wilsonInterval, for the chance-level figures
 * @returns {{buckets: number, attempts: number, clears: number, judged: number, unjudged: number,
 *   judgedClears: number, expected: number|null, sd: number|null, sigma: number|null,
 *   contested: number, contestedByChance: number|null,
 *   cohort: {judged: number, judgedClears: number, expected: number|null,
 *   sd: number|null, sigma: number|null, legacyExcluded: number}}}
 */
export function accuracySummary(rows, interval) {
    const list = Array.isArray(rows) ? rows : [];
    const total = (of) => list.reduce((sum, row) => sum + (of(row) || 0), 0);

    const attempts = total((row) => row.attempts);
    const judged = total((row) => row.cohort?.judged);
    const judgedClears = total((row) => row.cohort?.clears);
    const expected = judged > 0 ? total((row) => row.cohort?.expected) : null;

    // How far the total is allowed to wander if every prediction is right. Most
    // rooms are near-certain and contribute almost nothing, so nearly all of it
    // comes from the handful that are genuinely uncertain — which is why "ten
    // clears below" can be a shrug or a finding and the figure alone cannot say
    // which.
    const variance = total((row) => row.cohort?.variance);
    const sd = judged > 0 && variance > 0 ? Math.sqrt(variance) : null;
    const sigma = sd ? (judgedClears - expected) / sd : null;

    return {
        // Every chance next to 0% or 100%: a spread that reads as 0.0 says nothing beside a figure
        nearCertain: judged > 0 && !(sd >= 0.05),
        buckets: list.length,
        attempts,
        clears: total((row) => row.clears),
        judged,
        later: total((row) => row.later),
        judgedClears,
        unjudged: Math.max(0, attempts - judged),
        expected,
        sd,
        sigma,
        contested: list.filter((row) => row.verdict === 'sim too high' || row.verdict === 'sim too low').length,
        contestedByChance: interval ? total((row) => flagChance(row, interval)) : null,
        cohort: {
            judged,
            judgedClears,
            expected,
            sd,
            sigma,
            legacyExcluded: total((row) => row.legacyCohortJudged),
        },
    };
}

/**
 * The chance this room would be flagged even though its prediction is right.
 *
 * A 95% interval is wrong one time in twenty by construction, so a record of two
 * hundred rooms is *expected* to contradict a handful of them and a raw count of
 * contradictions says nothing on its own. This is what that count has to be read
 * against.
 *
 * Computed rather than assumed at one in twenty, because most rooms cannot be
 * flagged at all: a room entered twice has an interval so wide that no
 * prediction falls outside it, and counting it as a test would overstate the
 * chance level several times over. Summed across rooms it gives the number of
 * false alarms to expect from this particular record.
 *
 * @param {Object} row - A row from `accuracyRows`
 * @param {Function} interval - wilsonInterval
 * @returns {number} 0..1
 */
function flagChance(row, interval) {
    const n = Math.max(0, Math.floor(row.cohort?.judged || 0));
    const p = Math.min(1, Math.max(0, row.predicted));
    if (n < MIN_CALIBRATION_FIGHTS || !(p > 0) || !(p < 1)) return 0;
    const simulated = row.kind === 'combat';

    let chance = 0;
    // In logs: (1 - p)^n is too small for a number at 99% over 162 fights, and every step after it stayed zero
    let logPmf = n * Math.log1p(-p);
    const logOdds = Math.log(p) - Math.log1p(-p);
    for (let k = 0; k <= n; k++) {
        const { low, high } = interval(k, n);
        // The rate the row's own verdict would hold this result to
        const held = simulated ? easedParts([{ attempts: n, clears: k, rate: p }], k / n < p)[0].rate : p;
        if (held < low || held > high) chance += Math.exp(logPmf);
        // Step the binomial rather than recomputing the coefficient each time
        logPmf += Math.log((n - k) / (k + 1)) + logOdds;
    }
    return chance;
}

/**
 * Every counter in the record, so a baseline can be subtracted field by field.
 *
 * Named rather than inferred: the buckets also carry the stamped predictions and
 * the room's identity, and subtracting a prediction from a prediction would be
 * nonsense.
 */
const COUNTERS = [
    'attempts',
    'clears',
    'rooms',
    'seconds',
    'clearedRooms',
    'clearedSeconds',
    'xp',
    'actions',
    'successes',
    'doubles',
    'fights',
    'fightSeconds',
    // The sum of squares behind the fight-length band. Left off this list, a
    // since-view kept the whole record's squares over a since-view fight count,
    // and the variance came out ~15x too wide — which is a band nothing can
    // ever fall outside, so the sharpest test in the record was silently dead
    // in exactly the view that asked for a fresh reading.
    'fightSquares',
    'successRatioSum',
    'successRatioSquares',
    'successRatioRooms',
    'doubleRatioSum',
    'doubleRatioSquares',
    'doubleRatioRooms',
    'fullKitJudged',
    'fullKitJudgedClears',
    'fullKitExpected',
    'fullKitVariance',
    // Also a running sum, so a since-view must subtract it: a migration that
    // happened before the mark is not something the period since it set aside.
    'attemptsBeforePatch',
    // `cohortFingerprintVersion` is deliberately NOT here — it is a stamp, not
    // a counter, and differencing it would produce a version number of zero.
    'legacyCohortJudged',
];

/** What the judged attempts add up to: four figures that mean something only together */
const JUDGED_SUMS = ['fullKitJudged', 'fullKitJudgedClears', 'fullKitExpected', 'fullKitVariance'];

/**
 * The record since a mark, rather than since the beginning.
 *
 * The buckets are running totals with no timestamps in them, so "since Tuesday"
 * cannot be filtered out of them — but it can be subtracted, because every
 * figure in a bucket is a sum. A baseline is a copy of the totals taken at the
 * moment it was marked, and the difference between then and now is the record
 * since.
 *
 * That is what makes a baseline better than the Reset it sits beside: Reset
 * answers "start measuring from here" by destroying everything that came
 * before, and this answers it while keeping it.
 *
 * The stamped predictions are carried through unchanged. They are the claim
 * being tested rather than a quantity, and last-write-wins is already how they
 * behave.
 *
 * @param {Object} totals - The record now
 * @param {Object} baseline - The record when the mark was made
 * @returns {Object} Totals covering the period since
 */
export function totalsSince(totals, baseline) {
    if (!baseline) return totals || {};

    const out = {};
    for (const [key, held] of Object.entries(totals || {})) {
        // Both on the current definition: a cohort retired since the mark is no part of the one that replaced it
        const bucket = rotateCohortForFingerprint(held);
        const before = baseline[key] && rotateCohortForFingerprint(baseline[key]);
        if (!before) {
            // A room first entered after the mark belongs to the period whole
            out[key] = bucket;
            continue;
        }

        // The record has gone backwards, so the mark is describing a record
        // that no longer exists — imported over, or wiped and rebuilt. Taking
        // the difference would subtract a history this bucket never had and
        // leave it looking empty, so the mark is treated as stale for it.
        if ((Number(bucket.attempts) || 0) < (Number(before.attempts) || 0)) {
            out[key] = bucket;
            continue;
        }

        const since = { ...bucket };
        for (const field of COUNTERS) {
            const now = Number(bucket[field]) || 0;
            const then = Number(before[field]) || 0;
            // Floored at zero even so: individual counters were added at
            // different times and an old record may not carry all of them
            if (now || then) since[field] = Math.max(0, now - then);
        }

        // A field-wise difference does not preserve the record's own pairings.
        // An entry and the clear that answers it arrive in separate floor
        // updates, so a mark taken between them puts the clear inside the period
        // and the attempt outside it — a bucket with more clears than attempts,
        // which the pooled headline then reports as "0 fights, expected 0.0
        // clears, got 1". A clear whose attempt is not in the period is not in
        // the period either.
        const clamp = (won, tried) => {
            const cap = Number(since[tried]) || 0;
            if ((Number(since[won]) || 0) > cap) since[won] = cap;
        };
        clamp('clears', 'attempts');
        clamp('fullKitJudgedClears', 'fullKitJudged');
        // The mark and the record can come from two copies that judged different attempts, and then the difference
        // describes no set of attempts at all. Such a room is not judged for the period, rather than misjudged
        const judged = Number(since.fullKitJudged) || 0;
        const expected = (Number(bucket.fullKitExpected) || 0) - (Number(before.fullKitExpected) || 0);
        const mixed =
            judged > (Number(since.attempts) || 0) ||
            expected > judged + 1e-9 ||
            JUDGED_SUMS.some((field) => (Number(bucket[field]) || 0) - (Number(before[field]) || 0) < -1e-9);
        if (mixed) for (const field of JUDGED_SUMS) if (since[field]) since[field] = 0;

        // Nothing has happened here since the mark, so it is not part of the
        // period at all — listing it would fill the panel with empty rooms
        if (!(since.attempts > 0) && !(since.rooms > 0)) continue;
        out[key] = since;
    }
    return out;
}

/**
 * The record pooled by what is in the room, across every level of it.
 *
 * A per-level row is the honest unit — Crafting at 190 and Crafting at 202 are
 * different fights — but it is also a small sample, and small samples say
 * nothing. Twenty rooms of Crafting spread over six levels can be twenty rooms
 * of "consistent" while the sim is quietly ten points high on every one of
 * them, because no single level ever gathers enough fights to prove it.
 *
 * Pooling asks the other question: over everything you have ever done in a
 * Crafting room, did the sim's claims add up? Each attempt counts at the odds it was fought at, and an attempt
 * without any is left out of both sides.
 *
 * `bands` splits the same attempts by how likely the clear was, since a sim can be right about the easy rooms of a
 * monster and wrong about the hard ones. The record keeps sums and not single attempts, so a level goes whole into
 * the band of the mean prediction its attempts had.
 *
 * Dozens of these are read at once, and at one in twenty each some would call a miss on a perfect sim. The room types
 * therefore share one twentieth between them, and so do the bands: with every prediction right, either list calls a
 * miss about one time in twenty (Bonferroni). Two lists and not one, since a room type is the sum of its own bands and
 * one list of both would allow for the same fights twice. See {@link clearsTail} for the likelihood itself.
 *
 * @param {Array<Object>} rows - Output of `accuracyRows`
 * @param {Function} interval - wilsonInterval, injected to keep this pure
 * @param {Function} [orderOf] - (subjectHrid) => sort key, for the game's order
 * @returns {Array<Object>} One per subject
 */
export function accuracyBySubject(rows, interval, orderOf) {
    const groups = new Map();
    const emptyPool = () => ({ judged: 0, judgedClears: 0, expected: 0, variance: 0, parts: [] });
    const pool = (into, cohort, predicted) => {
        into.judged += cohort.judged;
        into.judgedClears += cohort.clears;
        into.expected += cohort.expected;
        into.variance += cohort.variance;
        into.parts.push({ attempts: cohort.judged, clears: cohort.clears, rate: predicted });
    };

    for (const row of Array.isArray(rows) ? rows : []) {
        if (!groups.has(row.subjectHrid)) {
            groups.set(row.subjectHrid, {
                subjectHrid: row.subjectHrid,
                kind: row.kind,
                monster: row.monster,
                levels: 0,
                attempts: 0,
                clears: 0,
                later: 0,
                ...emptyPool(),
                lowestLevel: row.level,
                highestLevel: row.level,
                bands: CALIBRATION_BANDS.map((band) => ({ ...band, ...emptyPool() })),
            });
        }

        const group = groups.get(row.subjectHrid);
        group.levels += 1;
        group.attempts += row.attempts;
        group.clears += row.clears;
        group.later += row.later || 0;
        group.lowestLevel = Math.min(group.lowestLevel, row.level);
        group.highestLevel = Math.max(group.highestLevel, row.level);

        if (row.predicted !== null && row.cohort?.judged > 0) {
            pool(group, row.cohort, row.predicted);
            pool(group.bands[calibrationBandIndex(row.predicted)], row.cohort, row.predicted);
        }
    }

    const verdictsIn = (pools) => pools.filter((one) => one.judged >= MIN_CALIBRATION_FIGHTS).length;
    const subjectVerdicts = verdictsIn([...groups.values()]);
    const bandVerdicts = verdictsIn([...groups.values()].flatMap((group) => group.bands));

    const judge = ({ parts, ...one }, kind, verdicts) => {
        if (!(one.judged > 0)) {
            return { ...one, predicted: null, observed: null, likelihood: null, offBy: null, verdict: 'not judged' };
        }
        const observed = one.judgedClears / one.judged;
        const offBy = one.judgedClears - one.expected;
        const short = offBy < 0;
        // A simulated near-certainty still allows for a few misses; a worked-out one does not
        const held = kind === 'combat' ? easedParts(parts, short) : parts;
        const likelihood = clearsTail(held, one.judgedClears, short);
        let verdict = 'consistent';
        if (one.judged < MIN_CALIBRATION_FIGHTS) verdict = 'too few to call';
        else if (likelihood < 0.05 / 2 / verdicts) verdict = short ? 'sim too high' : 'sim too low';
        return { ...one, predicted: Math.min(1, one.expected / one.judged), observed, likelihood, offBy, verdict };
    };

    const out = [...groups.values()].map((group) => {
        const judged = judge(group, group.kind, subjectVerdicts);
        const { low, high } = judged.judged > 0 ? interval(judged.judgedClears, judged.judged) : {};
        return {
            ...judged,
            // Nothing judged: how it went is still worth reading
            observed: judged.observed ?? (group.attempts > 0 ? group.clears / group.attempts : null),
            low,
            high,
            bands: group.bands.filter((band) => band.judged > 0).map((band) => judge(band, group.kind, bandVerdicts)),
        };
    });

    if (orderOf) {
        out.sort(
            (a, b) =>
                compareOrder(orderOf(a.subjectHrid), orderOf(b.subjectHrid)) ||
                a.subjectHrid.localeCompare(b.subjectHrid)
        );
    } else {
        out.sort((a, b) => b.attempts - a.attempts || b.clears - a.clears);
    }
    return out;
}

/**
 * The chance of a total at least this far out, on the side it lies, if every attempt had the odds it was given.
 *
 * The spread of such a total is the sum of p(1 - p) over the attempts, which is less than a single rate at their
 * mean would give, and near 0% and 100% it leans to one side too far for a normal curve to be trusted at the odds
 * asked about here. So the distribution is built attempt by attempt. Ends too unlikely to matter are dropped on
 * the way, which keeps a pool of thousands to a few hundred steps each.
 *
 * @param {Array<{attempts: number, rate: number}>} parts - Attempts that shared a rate
 * @param {number} clears - How many of them were cleared
 * @param {boolean} short - The chance of this many or fewer; otherwise of this many or more
 * @returns {number} 0..1
 */
export function clearsTail(parts, clears, short) {
    /** The least number of clears still possible, and the chance of it and of each one above it */
    let least = 0;
    let chances = [1];
    for (const { attempts, rate } of parts) {
        if (rate >= 1) least += attempts;
        if (!(rate > 0) || rate >= 1) continue;
        for (let i = 0; i < attempts; i++) {
            const next = new Array(chances.length + 1).fill(0);
            for (let k = 0; k < chances.length; k++) {
                next[k] += chances[k] * (1 - rate);
                next[k + 1] += chances[k] * rate;
            }
            let from = 0;
            let to = next.length;
            while (next[from] < 1e-15) from++;
            while (next[to - 1] < 1e-15) to--;
            least += from;
            chances = from > 0 || to < next.length ? next.slice(from, to) : next;
        }
    }
    let tail = 0;
    for (let k = 0; k < chances.length; k++) {
        const wins = least + k;
        if (short ? wins <= clears : wins >= clears) tail += chances[k];
    }
    return Math.min(1, tail);
}

/**
 * The whole record as text, for pasting somewhere it can be looked at.
 *
 * Plain text rather than JSON: the point of handing this over is that a person
 * reads it, and a wall of braces is a worse answer to "does anything look off"
 * than a table is. Everything needed to check the arithmetic is in it — the
 * counts, not just the rates.
 *
 * @param {Object} snapshot - `{rows, summary, bySubject, earlier, leftOut}`
 * @param {Object} [options] - `{ name }` for what to call each subject, `{ meta }`
 *   for provenance — `{toolashaVersion, host, isTestServer, fullKit}`
 * @returns {string}
 */
export function accuracyReport(
    { rows = [], summary = {}, bySubject = [], earlier = false, leftOut = null } = {},
    { name, meta } = {}
) {
    const label = name || ((hrid) => hrid.split('/').pop());
    const pct = (value, places = 1) => (Number.isFinite(value) ? `${(value * 100).toFixed(places)}%` : '—');
    // The raw probability, for checking the arithmetic — the pct columns round
    const raw = (value) => (Number.isFinite(value) ? String(value) : '—');
    const out = [];

    out.push('Toollennium — labyrinth sim accuracy');
    if (meta) {
        out.push(
            `Toollennium ${meta.toolashaVersion || 'unknown version'} · ${meta.host || 'unknown host'}` +
                (meta.isTestServer ? ' (test server)' : '') +
                (meta.fullKit ? ' · full-kit sim model' : '')
        );
    }
    if (earlier) {
        out.push('EARLIER RULES: fights from before the game last changed, or that nothing places after it.');
        out.push('Judged by the predictions made at the time. They say nothing about the current rules.');
    } else if (leftOut?.text) {
        out.push(`Current game rules only: ${leftOut.text}`);
    }
    const fights = summary.attempts ?? 0;
    const buckets = summary.buckets ?? 0;
    out.push(
        `${fights} ${fights === 1 ? 'fight' : 'fights'} over ${buckets} room/level ${buckets === 1 ? 'bucket' : 'buckets'}`
    );
    if (summary.expected === null || summary.expected === undefined) {
        out.push('None is judged: no prediction from the current sim model was on record when they were fought.');
    } else {
        const off = (summary.judgedClears ?? 0) - summary.expected;
        const spread = summary.sd ? `, ${summary.sigma.toFixed(1)} sd on a spread of ${summary.sd.toFixed(1)}` : '';
        out.push(
            (summary.later > 0
                ? `Judged: ${summary.judged} fights, ${summary.judged - summary.later} by the odds at the time and ` +
                  `${summary.later} by odds worked out later from the gear saved with the fight; expected `
                : `Judged by the odds at the time: ${summary.judged} fights, expected `) +
                `${summary.expected.toFixed(1)} clears, got ${summary.judgedClears} ` +
                (Math.abs(off) < 0.05 ? '(as expected' : `(${off >= 0 ? '+' : ''}${off.toFixed(1)}`) +
                (summary.nearCertain ? '; the sim was near certain of every one)' : `${spread})`)
        );
    }
    if (summary.unjudged > 0) {
        out.push(
            `${summary.unjudged} not judged: no prediction from the current sim model was on record when they were fought`
        );
    }
    out.push(
        `Rooms the record contradicts: ${summary.contested ?? 0}` +
            (summary.contestedByChance === null || summary.contestedByChance === undefined
                ? ''
                : ` (about ${summary.contestedByChance.toFixed(1)} expected by chance)`)
    );

    out.push('');
    out.push('BY ROOM TYPE (pooled across levels)');
    out.push(
        '"sim" is what was predicted at the time, and it, "actual" and the verdict cover the judged attempts only.'
    );
    out.push('Verdicts here and in the next table allow for how many each table has.');
    out.push(`No verdict on clears or fight length is given on fewer than ${MIN_CALIBRATION_FIGHTS} fights.`);
    out.push(
        'subject\tkind\tlevels\tattempts\tclears\tjudged\tjudged clears\texpected\toff by\tsim\tactual\t95% band\tverdict\tworked out later'
    );
    for (const group of bySubject) {
        out.push(
            [
                label(group.subjectHrid),
                group.kind,
                `${group.levels} (${group.lowestLevel}-${group.highestLevel})`,
                group.attempts,
                group.clears,
                group.judged,
                group.judgedClears,
                group.judged > 0 ? group.expected.toFixed(1) : '—',
                group.offBy === null ? '—' : `${group.offBy >= 0 ? '+' : ''}${group.offBy.toFixed(1)}`,
                pct(group.predicted),
                pct(group.observed),
                group.judged > 0 ? `${pct(group.low)}-${pct(group.high)}` : '—',
                group.verdict,
                group.later || 0,
            ].join('\t')
        );
    }

    const banded = bySubject.filter((group) => group.bands?.length);
    if (banded.length) {
        out.push('');
        out.push('BY ROOM TYPE AND PREDICTED CHANCE (each level in the band of its mean prediction)');
        out.push('subject\tpredicted\tjudged\tjudged clears\texpected\tspread\tsim\tactual\tverdict\tlikelihood');
        for (const group of banded) {
            for (const band of group.bands) {
                out.push(
                    [
                        label(group.subjectHrid),
                        band.label,
                        band.judged,
                        band.judgedClears,
                        band.expected.toFixed(1),
                        Math.sqrt(band.variance).toFixed(1),
                        pct(band.predicted),
                        pct(band.observed),
                        band.verdict,
                        band.likelihood.toFixed(4),
                    ].join('\t')
                );
            }
        }
    }

    out.push('');
    out.push('BY ROOM AND LEVEL');
    out.push('Seconds are per clear and include the attempts you lose, on both sides — that is');
    out.push('what the calculator predicts, so it is what the measurement has to be.');
    out.push(
        'subject\tlevel\tattempts\tclears\tjudged\tjudged clears\tsim\tactual\tsim raw\tactual raw\t95% band\t' +
            'verdict\tlikelihood\tsim now\tlast known sim version\t' +
            'sim secs/clear\treal secs/clear\tsecs in a winning visit\tworked out later'
    );
    for (const row of rows) {
        out.push(
            [
                label(row.subjectHrid),
                row.level,
                row.attempts,
                row.clears,
                row.cohort?.judged ?? 0,
                row.cohort?.clears ?? 0,
                pct(row.predicted),
                pct(row.observed),
                // Unrounded, so the arithmetic can be checked from the file
                raw(row.predicted),
                raw(row.observed),
                `${pct(row.low)}-${pct(row.high)}`,
                row.verdict,
                row.likelihood === null ? '—' : row.likelihood.toFixed(4),
                pct(row.now),
                row.predictedBy || '—',
                row.timing ? row.timing.predicted.toFixed(0) : '—',
                row.timing ? row.timing.actual.toFixed(0) : '—',
                row.timing?.perFinishedVisit ? row.timing.perFinishedVisit.toFixed(0) : '—',
                row.later || 0,
            ].join('\t')
        );
    }

    const withFights = rows.filter((row) => row.fightLength);
    if (withFights.length) {
        out.push('');
        out.push('FIGHT LENGTH (combat rooms)');
        out.push('Every attempt counts, won or lost, and the sim predicts the same kind of average —');
        out.push(
            `so this says something about a room in ${MIN_CALIBRATION_FIGHTS} fights where a clear rate needs hundreds.`
        );
        out.push('subject\tlevel\tfights\tsim secs\tran secs\t95% band\tratio\tverdict');
        for (const row of withFights) {
            const fl = row.fightLength;
            out.push(
                [
                    label(row.subjectHrid),
                    row.level,
                    fl.fights,
                    fl.predicted.toFixed(0),
                    fl.actual.toFixed(0),
                    fl.low === null ? '—' : `${fl.low.toFixed(0)}-${fl.high.toFixed(0)}`,
                    fl.ratio.toFixed(2),
                    fl.verdict,
                ].join('\t')
            );
        }
    }

    // The per-action rates are the sharpest test in the record — the server
    // states its own figure, so a calculator that disagrees is wrong outright
    // rather than unlucky — and they are worth their own table for it
    const withRates = rows.filter((row) => row.rates);
    if (withRates.length) {
        out.push('');
        out.push('PER-ACTION RATES (calc vs server vs observed)');
        out.push('Success is the mean across rooms, not pooled over actions: a room ends when you');
        out.push('clear it, so pooling weights the rooms that went badly. Doubles are counted');
        out.push('against successes, which is what they roll on. "pooled" is the old reading.');
        out.push(
            'subject\tlevel\trooms\tactions\tsuccesses\t' +
                'success calc\tsuccess server\tsuccess seen\tsuccess pooled\tsuccess verdict\t' +
                'double calc\tdouble server\tdouble seen\tdouble pooled\tdouble verdict\tformula off'
        );
        for (const row of withRates) {
            const { success, double } = row.rates;
            out.push(
                [
                    label(row.subjectHrid),
                    row.level,
                    success.rooms || '—',
                    row.measured?.actions ?? 0,
                    row.measured?.successCount ?? 0,
                    pct(success.predicted),
                    pct(success.server),
                    pct(success.observed),
                    pct(success.pooled),
                    success.verdict,
                    pct(double.predicted),
                    pct(double.server),
                    pct(double.observed),
                    pct(double.pooled),
                    double.verdict,
                    success.formulaOff || double.formulaOff ? 'YES' : '',
                ].join('\t')
            );
        }
    }

    return out.join('\n');
}

/**
 * How surprising this many wins would be if the prediction were right — the
 * probability of a result at least this extreme, in the direction observed.
 * @param {number} wins - Fights won
 * @param {number} n - Fights had
 * @param {number} p - Predicted rate
 * @returns {number} 0..1
 */
export function binomialTailLikelihood(wins, n, p) {
    if (n <= 0 || !Number.isFinite(p)) return 1;
    // A certain prediction allows one record only: every fight won, or none
    if (p >= 1) return wins >= n ? 1 : 0;
    if (p <= 0) return wins > 0 ? 0 : 1;
    const pmf = (k) => {
        let logC = 0;
        for (let i = 1; i <= k; i++) logC += Math.log((n - k + i) / i);
        return Math.exp(logC + k * Math.log(p) + (n - k) * Math.log(1 - p));
    };
    const expected = n * p;
    let tail = 0;
    if (wins <= expected) {
        for (let k = 0; k <= wins; k++) tail += pmf(k);
    } else {
        for (let k = wins; k <= n; k++) tail += pmf(k);
    }
    return Math.min(1, tail);
}
