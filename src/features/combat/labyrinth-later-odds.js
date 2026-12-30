/**
 * Labyrinth odds worked out after the fight
 *
 * A recorded fight keeps the build it was fought in, so one that had no odds at the time can still be simmed. Its odds
 * are kept on the fight itself as `predictedLater: { chance, trials, by, at }`, apart from `predicted`, which stays
 * what the sim said at the time.
 *
 * Nothing is ever added to the running record. That record merges a room at a time, taking one copy whole, while
 * fights merge one by one, so a sum and the mark saying it was added could part ways and the same fight be added again.
 * Here the sums are worked out from the fights at every reading, so a fight counts once however often it was filled,
 * merged, dropped by an older build or restored.
 *
 * Pure: fights and the record in, a copy out.
 */

import { judgedThen, outcomeKey, rotateCohortForFingerprint } from './labyrinth-outcome-log.js';
import { CLEAN_START_HP_FRACTION } from './labyrinth-replay-check.js';
import { copyReplayInputs } from './labyrinth-replay-inputs.js';
import { countedUnder, countingRules, poolRulesReader } from './labyrinth-rules.js';

/** Whether a stored value is a clear chance */
export const isChance = (value) => typeof value === 'number' && value >= 0 && value <= 1;

/** The odds worked out for a fight afterwards, or null. Read only for a fight without odds of its own time */
export function laterOdds(fight) {
    const later = fight?.predictedLater;
    if (!isChance(later?.chance) || !(later.trials > 0)) return null;
    return later;
}

/** Saved builds already checked, by the object they are: the fights of one build share it */
const usable = new WeakMap();

/** Whether a fight without odds was seen whole, from full health, with everything its sim needs saved */
function canBeSimmed(fight) {
    const { recordId, replayInputs, playerMaxHp, playerHpStart, roomLevel, outcome } = fight;
    if (!recordId || !fight.complete || !['clear', 'death', 'timeout'].includes(outcome) || !(roomLevel > 0))
        return false;
    if (!(playerHpStart >= playerMaxHp * CLEAN_START_HP_FRACTION)) return false;
    if (!replayInputs || typeof replayInputs !== 'object') return false;
    if (!usable.has(replayInputs)) usable.set(replayInputs, copyReplayInputs(replayInputs) !== null);
    return usable.get(replayInputs);
}

/**
 * The fights the record counts under the current game rules, by room and level. A fight that only reads as current,
 * from before its stamp was kept or from another release with the same numbers, is in no share of the record that is
 * read, so it has nothing to be judged in.
 * @param {Array<Object>} fights - The whole pool
 * @param {Object} now - `labyrinthRulesNow()`
 * @param {number} [clearedAt] - When the record was last emptied: it holds nothing of the fights begun before
 * @returns {Map<string, {lacking: number, unmatched: number, later: Array<Object>, open: Array<Object>}>} `lacking`
 *   had no odds at the time; of those `later` have been simmed since, `open` can be, and for `unmatched` nothing says
 *   whether the record judged them
 */
export function indexFights(fights, now, clearedAt = 0) {
    const rulesOf = poolRulesReader(fights, now);
    const keyFor = countingRules(now)?.keyFor;
    const rooms = new Map();
    if (!keyFor) return rooms;
    for (const fight of fights) {
        if (!fight?.monsterHrid || countedUnder(fight) !== keyFor(fight.monsterHrid)) continue;
        if (clearedAt > 0 && !(Number(fight.battleStartedAt) > clearedAt)) continue;
        // Judged as it was entered, by odds that were gone when it began: in the record already
        if (isChance(fight.predicted) || fight.recordJudged === true) continue;
        const key = outcomeKey(fight.monsterHrid, fight.roomLevel);
        if (!rooms.has(key)) rooms.set(key, { lacking: 0, unmatched: 0, later: [], open: [] });
        const room = rooms.get(key);
        room.lacking += 1;
        if (fight.recordJudged !== false) room.unmatched += 1;
        // The gear's own numbers are no part of the record's key
        if (rulesOf(fight) !== 'current') continue;
        if (laterOdds(fight)) room.later.push(fight);
        else if (canBeSimmed(fight)) room.open.push(fight);
    }
    return rooms;
}

/**
 * A room's fights that the record surely did not judge, so that odds of theirs count them once.
 *
 * The record and the recorded fights do not always agree: gear put on or a level gained between entering and the
 * first blow left some fights judged in the one and without odds in the other, and a sim done in that time the other
 * way round. Counts cannot tell those apart, since one of each cancels out, so each fight has to say for itself that
 * its entry was not judged (`recordJudged` false). Fights from before that was noted say nothing. They are sure while
 * the record has judged none at all in their room, and are noted as such when they get their odds then; once it has
 * judged one they are left out, each by itself, since any of them may be that one.
 *
 * @param {{lacking: number, unmatched: number, later: Array<Object>, open: Array<Object>}} room - From
 *   {@link indexFights}
 * @param {Object|undefined} bucket - The room's record under the current rules, from its beginning
 * @returns {{later: Array<Object>, open: Array<Object>}}
 */
export function sureFights(room, bucket) {
    const none = { later: [], open: [] };
    if (!bucket) return none;
    const { judged } = judgedThen(bucket);
    const noted = judged > 0;
    const sure = noted ? room.lacking - room.unmatched : room.lacking;
    // The record holds fewer unjudged attempts than there are such fights: it has not counted them all
    if ((Number(bucket.attempts) || 0) - judged < sure) return none;
    const pick = (fights) => (noted ? fights.filter((fight) => fight.recordJudged === false) : fights);
    return { later: pick(room.later), open: pick(room.open) };
}

/**
 * The record with the later odds counted in, for reading only: the buckets it changes are copies.
 *
 * @param {Object} totals - The record under the current rules, or its part since a mark
 * @param {Map} rooms - From {@link indexFights}
 * @param {Object} [options]
 * @param {Object} [options.whole] - The same record from its beginning, when `totals` is a part
 * @param {number} [options.since] - Only fights that began after this moment
 * @returns {Object} Buckets of the usual shape; `later` says how many of a bucket's judged attempts are these
 */
export function withLaterOdds(totals, rooms, { whole = totals, since = 0 } = {}) {
    const out = { ...totals };
    for (const [key, room] of rooms) {
        const bucket = totals?.[key];
        if (!bucket || !room.later.length) continue;
        const { later } = sureFights(room, whole?.[key]);
        const fights = since > 0 ? later.filter((fight) => Number(fight.battleStartedAt) > since) : later;
        const won = fights.filter((fight) => fight.cleared).length;
        const held = judgedThen(bucket);
        const spare = (Number(bucket.attempts) || 0) - held.judged;
        const spareWins = (Number(bucket.clears) || 0) - held.clears;
        // The part since a mark may hold fewer than began after it. Leaving out some of them would mean choosing
        // which, by how they ended
        if (!fights.length || won > spareWins || fights.length - won > spare - spareWins) continue;

        let expected = 0;
        let variance = 0;
        /** How many fights one sim speaks for: its own error is shared by all of them */
        const sims = new Map();
        for (const fight of fights) {
            const { chance, trials, at } = fight.predictedLater;
            expected += chance;
            variance += chance * (1 - chance);
            const sim = `${at}|${chance}|${trials}`;
            sims.set(sim, { chance, trials, count: (sims.get(sim)?.count || 0) + 1 });
        }
        for (const { chance, trials, count } of sims.values())
            variance += (count ** 2 * chance * (1 - chance)) / trials;

        out[key] = {
            ...rotateCohortForFingerprint(bucket),
            fullKitJudged: held.judged + fights.length,
            fullKitJudgedClears: held.clears + won,
            fullKitExpected: held.expected + expected,
            fullKitVariance: held.variance + variance,
            later: fights.length,
            predictedBy: bucket.predictedBy ?? fights[fights.length - 1].predictedLater.by ?? undefined,
        };
    }
    return out;
}
