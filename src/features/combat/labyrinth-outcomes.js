/**
 * Labyrinth Fight Outcomes — predicted against actual
 *
 * A simulation can converge on a precise wrong answer, and no number of
 * extra trials will say so — only the game can. The server counts the
 * fights for us: a room beaten on the fifth try is one clear in five, and a
 * room walked away from is nought in however many. Set beside the rate the
 * sim predicted, that is a test the sim can fail.
 *
 * Mixed into LabyrinthClearRate, so every method here reads and writes the
 * singleton's own state (`this._outcomes`, `this._baseline`) and leans on its
 * forecasting methods for the prediction each observation is judged against.
 */

import dataManager from '../../core/data-manager.js';
import { wilsonInterval } from '../combat-sim/engine/wilson.js';
import {
    readFloorRooms,
    foldFloorOutcomes,
    outcomeKey,
    accuracyRows,
    sortAccuracyRows,
    accuracySummary,
    accuracyBySubject,
    totalsSince,
    totalsUnderRules,
    totalsBesides,
    entriesLeftOut,
    foldRoomResult,
    floorScope,
    supplySighting,
    onlyShroudSpent,
    judgedThen,
} from './labyrinth-outcome-log.js';
import labFightRecorder from './labyrinth-fight-recorder.js';
import { labyrinthRulesNow, countingRules, countedBeforePatch, leftOutText, rulesServer } from './labyrinth-rules.js';
import { createPersistedRecord } from '../../utils/persisted-record.js';
import { yieldToBrowser } from '../../utils/yield-to-browser.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { simBuild } from '../../utils/script-version.js';
import { CLEAR_FOLD_LIMIT } from '../../utils/cleared-record.js';

/**
 * Deciding a side needs far fewer fights than measuring a rate
 *
 * Both this and the sim cache below are scoped per character and *discarded*
 * rather than adopted on migration: a win rate and a cached clear chance are
 * measurements of one character's power against a room, and handing the iron
 * cow the market cow's numbers would poison every verdict from there on. Keys
 * are resolved at each read and write — the user switches characters without
 * reloading the page.
 */
const OUTCOME_STORAGE_KEY = 'labyrinthFightOutcomes';
/** Bumped when the stored shape changes; older documents are read as bare totals */
const OUTCOME_STORAGE_VERSION = 2;
/** Legacy global values are dropped, not inherited — see OUTCOME_STORAGE_KEY */
export const DISCARD_LEGACY = { migrate: 'discard' };

/**
 * Fold the stored fight record under the one in memory.
 *
 * The totals are counters that only ever grow, so per room the bucket that
 * has counted more fights (`outweighs`) is the more complete one and wins whole — never a
 * field-by-field max, which would stitch clears from one count onto attempts
 * from another. A tab that recorded fights before its read landed keeps them
 * only when its bucket is the larger; the alternative, summing, would double
 * every fight both sides already share. The seen-set is one tab's working
 * state and memory's copy wins, except that an entry's judged and cleared notes go with the counts kept (`notedWithBuckets`). The baseline is the user's mark, and the newer
 * mark wins whichever side holds it: a save after a sync pull must not put this
 * tab's older mark back over a peer's. Forgetting the mark stamps
 * `baselineClearedAt`, unioned as a max, so a fold cannot restore a mark the
 * user took away.
 *
 * The counts a bucket keeps per set of game rules (`byRules`) are merged one by one, each by the same rule, and
 * not with the bucket: the fuller copy may come from a device whose build does not keep them, and taking it whole
 * would forget which fights were fought under the current rules.
 *
 * A stored document of another version is not merged at all: the version bump
 * exists to drop it, and that drop is the one intentional overwrite here.
 *
 * Reset is the exception to "fuller wins", and the reason for `clearedAt`. An
 * emptied record loses that comparison every time - the peer's fuller bucket
 * wins the pull, and the fights the user explicitly disowned come back to both
 * devices, leaving the panel's accuracy verdict a statement about runs the user
 * threw away. So the reset stamps a single epoch on the document, unioned as a
 * max, and any bucket that stopped counting before it is dropped rather than
 * weighed. Each bucket carries `updatedAt` (`stampOutcomeUpdates`), so a bucket
 * the other device counted into *after* the reset outlives it - the ordering
 * hazard the epoch exists to answer, and what a boolean could not.
 *
 * `stored` is this device's copy in the save fold, the load and the plain pull fold, which is what the refusal
 * assumes. It is not always: a pull where this device's copy wins ties, and the upload fold, pass the gist's copy
 * first (`sync-payload.js`).
 *
 * @param {Object|null} stored - The stored document
 * @param {Object} memory - The in-memory document
 * @returns {Object}
 */
export function mergeOutcomeDocuments(stored, memory) {
    const mine = memory || emptyOutcomeDocument();
    if (!stored || stored.version !== OUTCOME_STORAGE_VERSION) return mine;

    // Each copy answers to the reset before the two are weighed: a fuller one from before it would win, be dropped,
    // and take what the other device has counted since with it
    const foldSince = (epoch) =>
        fuller(dropClearedBuckets(stored.totals || {}, epoch), dropClearedBuckets(mine.totals || {}, epoch));

    const ourClear = Number(stored.clearedAt) || 0;
    const theirClear = Number(mine.clearedAt) || 0;
    let clearedAt = Math.max(ourClear, theirClear);
    let kept = foldSince(clearedAt);

    // The mass-delete refusal from custom-tabs-data.js: a fold must never be the
    // thing that empties the record. Held back whole - the epoch is not carried
    // either, so the next fold does not quietly finish what this one refused -
    // and only ever against a reset from elsewhere, since a device that already
    // holds the epoch is one that made or took the reset itself.
    // It counts the rooms a reset takes a history from, those fought in again since included.
    const whole = fuller(stored.totals || {}, mine.totals || {});
    const dropped = clearedAt > 0 ? Object.values(whole).filter((bucket) => !outlived(bucket, clearedAt)).length : 0;
    if (ourClear < theirClear && dropped > CLEAR_FOLD_LIMIT) {
        console.warn(
            `[LabyrinthClearRate] Refusing a fold that would drop ${dropped} outcome buckets at once on a reset ` +
                'this device did not make; every bucket is kept. Reset here to clear them.'
        );
        clearedAt = ourClear;
        kept = foldSince(clearedAt);
    }

    const fromMine = !!(mine.seen && Object.keys(mine.seen).length);
    const seen = notedWithBuckets(
        kept,
        fromMine ? mine : stored,
        fromMine ? stored : mine,
        fromMine ? mine.seen : stored.seen || {}
    );
    const markedAt = (mark) => Number(mark?.at) || 0;
    const ours = mine.baseline ?? null;
    const theirs = stored.baseline ?? null;
    const baseline = ours && (!theirs || markedAt(ours) >= markedAt(theirs)) ? ours : theirs;
    const baselineClearedAt = Math.max(Number(stored.baselineClearedAt) || 0, Number(mine.baselineClearedAt) || 0);
    // A baseline marked before the reset is a mark into a record that no longer
    // exists, and subtracting it from what has been counted since is nonsense
    const cutoff = Math.max(clearedAt, baselineClearedAt);
    const document = {
        version: OUTCOME_STORAGE_VERSION,
        totals: kept,
        seen,
        baseline: baseline && (cutoff === 0 || markedAt(baseline) > cutoff) ? baseline : null,
    };
    // Not written unless something asked for it, so a record that has never been
    // reset stores exactly the shape it always did
    if (clearedAt > 0) document.clearedAt = clearedAt;
    if (baselineClearedAt > 0) document.baselineClearedAt = baselineClearedAt;
    return document;
}

/** What tells whether a kept count is one copy's or the other's */
const COPY_FIELDS = [
    'attempts',
    'clears',
    'rooms',
    'updatedAt',
    'fullKitJudged',
    'fullKitJudgedClears',
    'fullKitExpected',
];

/** Whether two counts are the same one */
function sameCount(a, b) {
    return !!a && !!b && COPY_FIELDS.every((field) => a[field] === b[field]);
}

/** Whether a kept count has judged more of the same attempts than another, with a win still possible */
function judgedMore(kept, other) {
    return (
        !!kept &&
        !!other &&
        kept.attempts === other.attempts &&
        kept.clears < kept.attempts &&
        (kept.fullKitJudged || 0) > (other.fullKitJudged || 0)
    );
}

/** Whether the main bucket of a square's room holds its clear, and its judgement (true, false, or unsaid) */
const bucketClear = (square) => !!(square.isCleared || square.bucketCleared);
const bucketJudged = (square) => (square.bucketUnjudged ? false : square.judged);

/**
 * The seen-set of one copy, with each entry's notes matching the counts the merge kept.
 *
 * An entry is counted unjudged and judged when its fight begins, and cleared later still, so two copies can know the
 * same entry (square, run, floor, subject and entry count) and disagree. The bucket and its rules shares are each kept
 * from one copy or the other, and need not be from the same one. `judged` and `isCleared` speak for both; where only
 * the bucket differs, `bucketUnjudged` and `bucketCleared` say so: a later clear is then judged, or counted, for the
 * shares alone. A note is only changed on a count positively taken from the copy that says so, and `judged` is never
 * withdrawn: a bucket can hold a judgement its copy's note does not say, so taking it back could judge a win as a loss.
 * An entry only one copy knows, or one of another run or try, is left as it is.
 *
 * A build from before these two fields ignores them, and drops them at its next floor update.
 *
 * @param {Object} kept - The merged buckets
 * @param {Object} chosen - The document the seen-set is taken from
 * @param {Object} other - The other document
 * @param {Object} seen - `chosen`'s seen-set
 * @returns {Object} `seen` itself when nothing changes
 */
function notedWithBuckets(kept, chosen, other, seen) {
    let out = seen;
    for (const [coord, square] of Object.entries(seen)) {
        const theirs = other.seen?.[coord];
        const sameEntry =
            !!theirs &&
            theirs.scope === square.scope &&
            theirs.subjectHrid === square.subjectHrid &&
            theirs.entryCount === square.entryCount;
        const key = outcomeKey(square.subjectHrid, square.roomLevel);
        if (!sameEntry) {
            // The other copy no longer knows the square, and its bucket is kept with a judgement more over the same
            // attempts, with nothing to say whose: an open entry this copy calls unjudged goes as judged, since the reverse could judge a win a loss
            const mine = chosen.totals?.[key];
            const gone = !theirs || theirs.scope !== square.scope || theirs.entryCount < square.entryCount;
            if (gone && square.judged === false && !square.isCleared && judgedMore(kept[key], mine)) {
                out = { ...out, [coord]: { ...square, judged: true } };
            }
            continue;
        }
        const sides = [
            { note: square, bucket: chosen.totals?.[key] },
            { note: theirs, bucket: other.totals?.[key] },
        ];
        const holds = (side) => sameCount(kept[key], side.bucket);
        // The kept shares that are one side's and not the other's
        const sharesFrom = (side) => {
            const rest = sides.find((one) => one !== side);
            return Object.entries(kept[key]?.byRules || {}).filter(
                ([id, share]) =>
                    sameCount(share, side.bucket?.byRules?.[id]) && !sameCount(share, rest.bucket?.byRules?.[id])
            );
        };
        const note = { ...square };

        // A judgement their note gives the shares alone is copied with that said, never as the bucket's too
        const sharesOnly = !!theirs.bucketUnjudged && holds(sides[1]);
        if (square.judged !== true && theirs.judged === true) {
            if (holds(sides[1]) && !theirs.bucketUnjudged) {
                note.judged = true;
            } else if (sharesOnly || (square.judged === false && sharesFrom(sides[1]).length)) {
                // For the share that holds the judgement; the bucket goes on as this copy had it
                note.judged = true;
                note.bucketUnjudged = true;
            }
        } else if (note.judged === true && sharesOnly && !holds(sides[0])) {
            note.bucketUnjudged = true;
        }
        if (note.bucketUnjudged && sides.some((side) => bucketJudged(side.note) === true && holds(side))) {
            delete note.bucketUnjudged;
        }

        if (sides.some((side) => bucketClear(side.note) && holds(side))) {
            // A kept share that no copy which counted the clear into its shares holds, with an attempt still to be won
            const uncounted = Object.entries(kept[key]?.byRules || {}).filter(
                ([id, share]) =>
                    share.clears < share.attempts &&
                    !sides.some((side) => side.note.isCleared && sameCount(share, side.bucket?.byRules?.[id]))
            );
            const lacking = sides.find(
                (side) =>
                    !side.note.isCleared &&
                    uncounted.some(([id, share]) => sameCount(share, side.bucket?.byRules?.[id]))
            );
            if (lacking) {
                note.isCleared = false;
                note.bucketCleared = true;
                if (lacking.note.counted) Object.assign(note, { counted: true, rules: lacking.note.rules });
            } else {
                note.isCleared = true;
                delete note.bucketCleared;
            }
        }

        if (Object.keys({ ...square, ...note }).some((field) => square[field] !== note[field])) {
            out = { ...out, [coord]: note };
        }
    }
    return out;
}

/**
 * Every bucket of two records, the fuller copy of the ones both hold.
 * @param {Object} stored - One record's buckets
 * @param {Object} mine - The other's, which wins a tie `outweighs` cannot break
 * @returns {Object}
 */
function fuller(stored, mine) {
    const totals = { ...stored };
    for (const [key, bucket] of Object.entries(mine)) {
        const theirs = totals[key];
        totals[key] = withRulesOf(theirs && outweighs(theirs, bucket) ? theirs : bucket, theirs, bucket);
    }
    return totals;
}

/**
 * Drop every bucket that stopped counting before the reset.
 *
 * An unstamped bucket is one written before `updatedAt` existed - every fight in
 * it predates any reset that could be pending, so it goes, which is also the
 * bias a Reset behind a confirmation deserves.
 *
 * A count under one set of rules is a whole bucket with a clock of its own, and an earlier merge may have put one
 * from after the reset inside a fuller bucket from before it. It then stands alone, as the device that counted it
 * would have had it.
 * @param {Object} totals - The merged buckets
 * @param {number} clearedAt - The reset epoch, 0 for a record never reset
 * @returns {Object} The buckets that outlived it
 */
function dropClearedBuckets(totals, clearedAt) {
    if (!(clearedAt > 0)) return totals;
    const kept = {};
    for (const [key, bucket] of Object.entries(totals)) {
        const byRules = Object.entries(bucket.byRules || {});
        const left = byRules.filter(([, counted]) => outlived(counted, clearedAt));
        if (outlived(bucket, clearedAt)) {
            // A count under one set of rules can have stopped before the reset in a bucket that went on after it
            kept[key] = left.length === byRules.length ? bucket : { ...bucket, byRules: Object.fromEntries(left) };
        } else if (left.length) {
            const fullest = left.map(([, counted]) => counted).reduce((a, b) => (outweighs(b, a) ? b : a));
            kept[key] = { ...fullest, byRules: Object.fromEntries(left) };
        }
    }
    return kept;
}

/** Whether something was still being counted after a reset */
function outlived(counted, clearedAt) {
    return (Number(counted?.updatedAt) || 0) > clearedAt;
}

/** What decides between two counts of equal weight, in order; the clock last, since a clear counts no new attempt */
const TIE_BREAKS = ['clears', 'attempts', 'fullKitJudgedClears', 'updatedAt'];

/**
 * Whether a count is the fuller of two: the one that has counted more, and between equals the one with more wins,
 * then attempts, then judged wins, then the later one.
 */
function outweighs(a, b) {
    let more = bucketWeight(a) - bucketWeight(b);
    for (const field of TIE_BREAKS) more ||= (Number(a?.[field]) || 0) - (Number(b?.[field]) || 0);
    return more > 0;
}

/**
 * The copy of a bucket a merge kept, with what both copies knew of the rules its fights were fought under.
 * @param {Object} winner - The fuller copy
 * @param {Object|undefined} a - One copy
 * @param {Object|undefined} b - The other
 * @returns {Object} `winner` itself when it lacks nothing
 */
function withRulesOf(winner, a, b) {
    const other = winner === a ? b : a;
    if (!other) return winner;
    let out = winner;
    if (!winner.attemptsBeforePatch && other.attemptsBeforePatch) {
        out = { ...out, attemptsBeforePatch: other.attemptsBeforePatch };
    }
    for (const [id, counted] of Object.entries(other.byRules || {})) {
        const held = out.byRules?.[id];
        if (held && !outweighs(counted, held)) continue;
        out = { ...out, byRules: { ...out.byRules, [id]: counted } };
    }
    return out;
}

/**
 * Stamp the buckets a fold just changed with the moment it changed them.
 *
 * The stamp is what `mergeOutcomeDocuments` compares a reset against, and it
 * has to be per bucket rather than per document: the whole point is that a
 * bucket counted into after the reset survives one counted into before it.
 *
 * @param {Object} before - The totals as they were
 * @param {Object} after - The totals as the fold left them
 * The first change since the patch also writes down how many entries the bucket held from before it
 * (`attemptsBeforePatch`): the clock that says so is the one being overwritten.
 *
 * @param {number} [now] - The stamp to write; injectable for tests
 * @returns {Object} `after`, with the changed buckets stamped
 */
export function stampOutcomeUpdates(before, after, now = Date.now()) {
    const at = Number(now) || 0;
    const server = rulesServer();
    const stamped = {};
    for (const [key, bucket] of Object.entries(after || {})) {
        const was = (before || {})[key];
        if (was === bucket) {
            stamped[key] = bucket;
            continue;
        }
        stamped[key] = { ...bucket, updatedAt: at };
        if (was?.attempts > 0 && countedBeforePatch(was.updatedAt, server) && !countedBeforePatch(at, server)) {
            stamped[key].attemptsBeforePatch = was.attempts;
        }
        if (!bucket.byRules) continue;
        stamped[key].byRules = {};
        for (const [id, counted] of Object.entries(bucket.byRules)) {
            stamped[key].byRules[id] = was?.byRules?.[id] === counted ? counted : { ...counted, updatedAt: at };
        }
    }
    return stamped;
}

/** How many things a bucket has counted — the measure of which copy is fuller */
function bucketWeight(bucket) {
    return (Number(bucket?.attempts) || 0) + (Number(bucket?.rooms) || 0);
}

/** A fresh document of the current shape */
function emptyOutcomeDocument() {
    return { version: OUTCOME_STORAGE_VERSION, totals: {}, seen: {}, baseline: null };
}

/**
 * The singleton the record belongs to, for a sync pull to find. The record is module-level while the totals
 * live on the singleton's fields; `loadOutcomes()` names the owner and `forgetOutcomes()` lets it go.
 */
let outcomeOwner = null;

/** Who wants to hear that a sync pull changed the totals (the room log's Accuracy view) */
const outcomeListeners = new Set();

/**
 * Be told when a sync pull brought fight outcomes in.
 * @param {() => void} listener - Called after the totals in memory changed
 * @returns {() => void} Unsubscribe
 */
export function onOutcomesChanged(listener) {
    outcomeListeners.add(listener);
    return () => outcomeListeners.delete(listener);
}

/**
 * The record on disk, kept through the shared load/save discipline: an
 * unreadable probe keeps the totals in memory, and a save folds in what
 * another tab stored rather than overwriting it.
 */
const outcomeRecord = createPersistedRecord({
    base: OUTCOME_STORAGE_KEY,
    store: 'settings',
    empty: emptyOutcomeDocument,
    merge: mergeOutcomeDocuments,
    migrate: 'discard',
    label: 'LabyrinthClearRate',
    onPulled: () => outcomeOwner?.refreshOutcomesFromPull(),
});

/*
 * Registered so a cross-device sync PULL combines this record instead of
 * overwriting it. The totals only ever grow, so a whole-key write — which is
 * what `importEverything` does to every key it is not told about — throws away
 * every fight the receiving device recorded and the sending one never saw, and
 * a clear rate is only as good as the fights behind it. The fold is the same
 * pure `(base, fresh)` function two tabs on one machine already share.
 *
 * Registration runs at import time, which is long before the earliest pull (the
 * staggered startup pull, 20s+ after load), so the registry is complete by the
 * time sync consults it. See utils/sync-merge-registry.js.
 */
registerSyncMerge({
    store: 'settings',
    base: OUTCOME_STORAGE_KEY,
    merge: mergeOutcomeDocuments,
    label: 'Labyrinth fight outcomes',
    // Every write goes through `outcomeRecord`, a plain persisted record; only the user's reset overwrites
    liveSafe: true,
});

/** Prototype methods mixed into LabyrinthClearRate */
export const outcomeMethods = {
    /**
     * Bring the record in from storage.
     *
     * Separate from recording because reading it is not the same event as
     * adding to it. Loading only on the way in meant the record existed but
     * nothing that merely *reads* it — the console table, a tile's tooltip —
     * could see it until a labyrinth message happened to arrive, so a session
     * that had not entered the labyrinth yet reported nothing recorded.
     */
    async loadOutcomes() {
        if (this._outcomesLoaded) return;
        try {
            // Anything written before the stripped-room fix counted defeats and
            // nothing else — a cleared room stops naming its monster, so the
            // scan that looked for one never saw a single win. Those totals are
            // not a small sample of the truth, they are every loss and no
            // victory, so they are dropped rather than carried forward and
            // quietly poisoning every verdict from here on (the merge declines
            // any stored document of another version).
            //
            // A read that could not be made leaves memory alone and is retried
            // at the next call, so no record is ever written over on the
            // strength of a failed read.
            outcomeOwner = this;
            outcomeRecord.set(this._outcomeDocument());
            const readable = await outcomeRecord.load();
            this._adoptOutcomeDocument(outcomeRecord.get());
            this._outcomesLoaded = readable;
        } catch (error) {
            console.error('[LabyrinthClearRate] Loading fight outcomes failed:', error);
        }
    },

    /**
     * Write the record and the per-room state it is counted against.
     *
     * Folds in whatever another tab stored meanwhile and is skipped when
     * storage cannot be read first; `overwrite` is for the reset, which means
     * to lose the record.
     * @param {{overwrite?: boolean}} [options]
     * @returns {Promise<boolean>} Whether a write landed
     */
    async saveOutcomes({ overwrite = false } = {}) {
        try {
            outcomeRecord.set(this._outcomeDocument());
            const landed = await outcomeRecord.save({ overwrite });
            this._adoptOutcomeDocument(outcomeRecord.get());
            return landed;
        } catch (error) {
            console.error('[LabyrinthClearRate] Saving fight outcomes failed:', error);
            return false;
        }
    },

    /**
     * Take in totals a sync pull wrote under the running page.
     *
     * The held document goes back into the record so the load folds the stored one under it. A fight folded in
     * while the read was out replaced one of the fields, so the adoption would have dropped it; the fields are
     * compared and the round repeated (a few times at most) until nothing moved during one.
     * @returns {Promise<void>}
     */
    async refreshOutcomesFromPull() {
        if (!this._outcomesLoaded) return;
        const started = this._outcomeGeneration || 0;
        for (let attempt = 0; attempt < 3; attempt++) {
            const fields = [this._outcomes, this._outcomesSeen, this._baseline];
            outcomeRecord.set(this._outcomeDocument());
            if (!(await outcomeRecord.load())) return;
            if ((this._outcomeGeneration || 0) !== started) return;
            if (fields.some((value, at) => value !== [this._outcomes, this._outcomesSeen, this._baseline][at])) {
                continue;
            }
            const before = JSON.stringify(this._outcomeDocument());
            this._adoptOutcomeDocument(outcomeRecord.get());
            if (JSON.stringify(this._outcomeDocument()) === before) return;
            for (const listener of [...outcomeListeners]) {
                try {
                    listener();
                } catch (error) {
                    console.error('[LabyrinthClearRate] An outcomes listener threw:', error);
                }
            }
            return;
        }
    },

    /** The record as stored, from the singleton's fields */
    _outcomeDocument() {
        const document = {
            version: OUTCOME_STORAGE_VERSION,
            totals: this._outcomes || {},
            seen: this._outcomesSeen || {},
            baseline: this._baseline || null,
        };
        if (this._outcomesClearedAt > 0) document.clearedAt = this._outcomesClearedAt;
        if (this._baselineClearedAt > 0) document.baselineClearedAt = this._baselineClearedAt;
        return document;
    },

    /** Take a (merged) document back into the singleton's fields */
    _adoptOutcomeDocument(doc) {
        this._outcomes = doc?.totals || {};
        this._outcomesSeen = doc?.seen || {};
        this._baseline = doc?.baseline || null;
        this._outcomesClearedAt = Number(doc?.clearedAt) || 0;
        this._baselineClearedAt = Number(doc?.baselineClearedAt) || 0;
    },

    /**
     * Forget the record in memory without touching storage — for a character
     * switch, so the next load reads the arriving character's record.
     */
    forgetOutcomes() {
        outcomeRecord.reset();
        outcomeOwner = null;
        this._outcomes = {};
        this._outcomesSeen = {};
        this._outcomeSupplies = null;
        this._baseline = null;
        this._outcomesClearedAt = 0;
        this._baselineClearedAt = 0;
        this._outcomesLoaded = false;
        this.dropHiddenSims?.({ left: true });
        // Another character's run of past sims: it ends by itself, and is not this one's to show
        this._pastRun = null;
        // The record's own generation covers what it holds; this one covers the
        // singleton's copy of it. A fold that started before the switch resumes
        // holding the departing character's rooms and, without this, adds them
        // to whatever `this._outcomes` is by then — the arriving character's.
        this._outcomeGeneration = (this._outcomeGeneration || 0) + 1;
    },

    /**
     * Which floor of which run the grid in hand belongs to.
     *
     * Attempts are counted as differences against the last sighting of each
     * square, so the sighting has to know which floor it was of. Coordinates
     * repeat on every floor.
     * @param {Object} labyrinth - The labyrinth payload
     * @returns {string}
     */
    outcomeScope(labyrinth) {
        return floorScope(labyrinth);
    },

    /**
     * Everything the calculator claims about a room before you enter it.
     *
     * A fight's claim comes out of the sim cache and only exists once that tile
     * has been calculated. A skilling or enhancing room's is closed-form maths
     * and can be worked out on demand, which is why those rooms can be judged
     * from the first one you walk into while a fight cannot.
     *
     * @param {string} subjectHrid - Monster or skill
     * @param {number} roomLevel - Room level
     * @param {string} [kind] - 'combat' or 'skilling'; inferred from the hrid otherwise
     * @returns {Object|null} { clearChance, expectedSeconds, successChance, doubleChance, xpPerRoom, xpPerHour }
     */
    roomForecast(subjectHrid, roomLevel, kind) {
        const hrid = String(subjectHrid || '');
        const level = Math.max(0, Math.floor(Number(roomLevel) || 0));
        if (!hrid || level <= 0) return null;

        const skilling = kind === 'skilling' || hrid.startsWith('/skills/');
        if (!skilling) return this.getCachedCombatResult(hrid, level);

        try {
            return hrid === '/skills/enhancing'
                ? this.computeEnhancingClear(level)
                : this.computeSkillingClear(hrid, level);
        } catch (error) {
            console.error('[LabyrinthClearRate] Forecasting a skilling room failed:', error);
            return null;
        }
    },

    /** The clear chance the calculator is currently claiming for a room, or null */
    predictedClearChance(subjectHrid, roomLevel, kind) {
        const forecast = this.roomForecast(subjectHrid, roomLevel, kind);
        return forecast && Number.isFinite(forecast.clearChance) ? forecast.clearChance : null;
    },

    /**
     * Fold one finished room — its duration, experience and action outcomes —
     * into the record the accuracy view reads.
     * @param {Object} result - See foldRoomResult; `rulesSighting` is `rulesSighting()` as the room was entered
     */
    async recordRoomResult(result) {
        if (!result?.subjectHrid) return;
        const started = this._outcomeGeneration || 0;
        // Before the await, with the room: data swapped in while the record loads is not what it was fought under
        const rules = countingRules(this.labyrinthRules());
        const rulesKey =
            rules && result.rulesSighting === rules.sighting ? rules.keyFor(String(result.subjectHrid)) : null;
        await this.loadOutcomes();
        // The room was finished by the character this call started under. A
        // switch during the load means the totals now in memory are somebody
        // else's, and folding into them files one character's room under the
        // other's record.
        if ((this._outcomeGeneration || 0) !== started) return;
        this._outcomes = stampOutcomeUpdates(this._outcomes, foldRoomResult(this._outcomes, result, rulesKey));
        await this.saveOutcomes();
    },

    /**
     * Take the supply counts the login carries as the first sighting. The rooms seen before a reload are stored
     * but the counts were not, so a room lost before it and shrouded in the first update after it read as won.
     * Has to run before that update: the character data holds the update itself from then on.
     */
    seedOutcomeSupplies() {
        const characterData = dataManager.characterData;
        const labyrinth = characterData?.characterLabyrinth || characterData?.labyrinth;
        if (!this._outcomeSupplies && labyrinth?.isActive === true) this._outcomeSupplies = supplySighting(labyrinth);
    },

    /**
     * Fold the current floor into the running record of how fights went.
     * @param {Object} labyrinth - The labyrinth payload, for its grid and floor
     */
    async recordOutcomes(labyrinth) {
        const roomData = labyrinth?.roomData;
        if (!roomData) return;
        const started = this._outcomeGeneration || 0;
        const scope = this.outcomeScope(labyrinth);
        // Read before the await, so each grid is compared with the one that arrived just before it
        const supplies = supplySighting(labyrinth);
        const shroudOnly = onlyShroudSpent(this._outcomeSupplies, supplies);
        this._outcomeSupplies = supplies;
        const rules = countingRules(this.labyrinthRules());
        await this.loadOutcomes();
        // This grid is the departing character's floor if a switch landed in
        // the load — `forgetOutcomes()` emptied the totals for the arriving
        // character and this fold would put the departing one's rooms straight
        // back into them, under the arriving character's key
        if ((this._outcomeGeneration || 0) !== started) return;

        const folded = foldFloorOutcomes(this._outcomes, this._outcomesSeen, readFloorRooms(roomData), {
            scope,
            shroudOnly,
            rules,
            predictedFor: (hrid, level, kind) => this.predictedClearChance(hrid, level, kind),
            // The sims behind it are this build's: the cache takes back no result of another one
            simVersion: simBuild(),
            // An entry is judged when its fight begins, by the odds of the gear it is then fought in
            hold: typeof this.holdEntries === 'function',
        });
        this._outcomes = stampOutcomeUpdates(this._outcomes, folded.totals);
        this._outcomesSeen = folded.seen;
        const settled = this.holdEntries?.(folded.fights) ?? false;

        if (!folded.changed && !folded.seenChanged && !settled) return;
        await this.saveOutcomes();
    },

    /** The game rules now loaded, which every reading here is held to */
    labyrinthRules() {
        return labyrinthRulesNow(dataManager.getInitClientData?.());
    },

    /** The exact game data in use, for a room to be entered with and compared again when it is finished */
    rulesSighting() {
        return countingRules(this.labyrinthRules())?.sighting ?? null;
    },

    /**
     * What was actually observed for a monster at a level under the current game rules, if anything.
     * @returns {{attempts: number, clears: number, then: {judged: number, clears: number, expected: number, variance: number, later: number},
     *   leftOut: {older: number, earlierVersion: number, unknown: number, text: string}}|null}
     *   `then` covers the attempts with a prediction from when they were fought, which is what they are judged by, and
     *   `later` of them with one worked out since from the gear they were fought in.
     *   `leftOut` counts the fights not included
     */
    observedOutcome(monsterHrid, roomLevel) {
        const key = outcomeKey(monsterHrid, roomLevel);
        const bucket = this._outcomes[key];
        if (!bucket) return null;
        const now = this.labyrinthRules();
        const rules = countingRules(now);
        const counted = totalsUnderRules({ [key]: bucket }, rules);
        const current = this.withLaterOdds?.(counted, now) ?? counted;
        const left = entriesLeftOut({ [key]: bucket }, current, rules, (at) => countedBeforePatch(at, now.server));
        const then = { ...judgedThen(current[key]), later: current[key]?.later ?? 0 };
        return { attempts: 0, clears: 0, ...current[key], then, leftOut: { ...left, text: leftOutText(left, now) } };
    },

    /**
     * Print the current floor exactly as the server describes it, so what a
     * room looks like before and after it is cleared can be read rather than
     * inferred.
     *
     * Console: `Toolasha.Debug.labRooms()`
     * @returns {Array<Object>} One row per room cell
     */
    labRooms() {
        const rows = [];
        const grid = this.roomData;
        for (let y = 0; Array.isArray(grid) && y < grid.length; y++) {
            for (let x = 0; Array.isArray(grid[y]) && x < grid[y].length; x++) {
                const room = grid[y][x];
                if (!room) continue;
                rows.push({
                    coord: `${x},${y}`,
                    monster:
                        String(room.monsterHrid || '')
                            .split('/')
                            .pop() || '',
                    skill:
                        String(room.skillHrid || '')
                            .split('/')
                            .pop() || '',
                    type:
                        String(room.roomType || '')
                            .split('/')
                            .pop() || '',
                    level: room.recommendedLevel ?? '',
                    entries: room.entryCount ?? '',
                    cleared: !!room.isCleared,
                    keys: Object.keys(room).join(' '),
                });
            }
        }
        console.log(
            `[Toolasha] Floor ${this.currentFloor ?? '?'}: ${rows.length} rooms. ` +
                'Compare a cleared row against an uncleared one — "keys" shows what the server still sends for each.'
        );
        console.table(rows);
        return rows;
    },

    /**
     * The record judged, for anything that wants to show it.
     *
     * The rows, summary and groups cover the fights counted under the game's current rules. `leftOut` counts the
     * ones they do not cover. With `earlier` it is the other way round: everything besides the current rules'
     * share. Either way each attempt is judged by what was predicted when it was fought; the rows of the current
     * rules carry today's odds beside that.
     *
     * @param {{since?: boolean, earlier?: boolean}} [options]
     * @returns {Promise<{rows: Array<Object>, summary: Object, earlier: boolean,
     *   leftOut: {older: number, earlierVersion: number, unknown: number, text: string}}>}
     */
    async accuracySnapshot({ since = false, earlier = false } = {}) {
        await this.loadOutcomes();
        const generation = this._outcomeGeneration || 0;
        // Sorting compares two rooms at a time and asks each for its place in
        // the game's order, so the same few dozen subjects were looked up tens of
        // thousands of times; one lookup each is the same answer
        const order = new Map();
        const orderOf = (hrid) => {
            if (!order.has(hrid)) order.set(hrid, this.subjectSortIndex(hrid));
            return order.get(hrid);
        };
        const now = this.labyrinthRules();
        const rules = countingRules(now);
        const all = since && this._baseline ? totalsSince(this._outcomes, this._baseline.totals) : this._outcomes;
        let current = totalsUnderRules(this._outcomes, rules);
        if (since && this._baseline) {
            current = totalsSince(current, totalsUnderRules(this._baseline.totals, rules));
        }
        const leftOutOf = (record) =>
            entriesLeftOut(record, totalsUnderRules(record, rules), rules, (at) => countedBeforePatch(at, now.server));
        const left = leftOutOf(this._outcomes);
        if (since && this._baseline) {
            // What was left out by the mark already is no part of the period
            const marked = leftOutOf(this._baseline.totals);
            for (const reason of Object.keys(left)) left[reason] = Math.max(0, left[reason] - marked[reason]);
        }
        let totals = current;
        if (earlier) {
            totals = totalsBesides(all, current);
        } else if (this.withLaterOdds) {
            await labFightRecorder.load();
            if ((this._outcomeGeneration || 0) !== generation) return this.accuracySnapshot({ since, earlier });
            totals = this.withLaterOdds(
                current,
                now,
                since && this._baseline
                    ? { whole: totalsUnderRules(this._outcomes, rules), since: this._baseline.at }
                    : undefined
            );
        }

        // Every room in the record is scored against the sim — thousands of
        // them — and on a live record that was over a second of one frame.
        // The rows are built a slice at a time with the browser handed a frame
        // between slices, then sorted exactly as a single pass sorts them.
        const rows = await this._accuracyRowsSliced(totals, orderOf, !earlier);
        // A character switch landed while the slices yielded: the totals in
        // hand are the departing character's. Start over on the arriving one's.
        if ((this._outcomeGeneration || 0) !== generation) return this.accuracySnapshot({ since, earlier });

        return {
            rows,
            summary: accuracySummary(rows, wilsonInterval),
            bySubject: accuracyBySubject(rows, wilsonInterval, orderOf),
            baselineAt: this._baseline?.at || null,
            since: !!(since && this._baseline),
            earlier,
            leftOut: { ...left, text: leftOutText(left, now) },
        };
    },

    /**
     * `accuracyRows` over a record, built a bucket at a time in time slices
     * with a frame handed back between them, then sorted as one pass sorts.
     * Each row depends only on its own bucket, so the result is the same rows
     * in the same order.
     *
     * The per-skill metrics memo lives for one slice only — never across a
     * yield, where another caller could read it.
     *
     * A skilling room's clear chance is a pure function of its skill's inputs
     * (level, metrics, labyrinth upgrades — the tile signature) and its level,
     * so it is kept across opens under that signature: reopening the tab, or a
     * redraw while it is open, reuses it until one of those inputs changes.
     * Combat predictions are a cache lookup already and are read fresh.
     *
     * @private
     * @param {Object} totals - The record
     * @param {Function} orderOf - (subjectHrid) => sort key
     * @param {boolean} [live=true] - Whether to look up today's odds, which are shown and never judged by
     * @returns {Promise<Array<Object>>}
     */
    async _accuracyRowsSliced(totals, orderOf, live = true) {
        if (!this._skillPredictionCache || this._skillPredictionCache.size > 20000) {
            this._skillPredictionCache = new Map();
        }
        const cache = this._skillPredictionCache;
        let signatureOf = null;
        const predictedFor = (hrid, level, kind) => {
            if (!live) return null;
            if (kind !== 'skilling' && !String(hrid).startsWith('/skills/')) {
                return this.predictedClearChance(hrid, level, kind);
            }
            signatureOf = signatureOf || this._tileInputsReader();
            const signature = signatureOf({ skillHrid: hrid }, level);
            if (!cache.has(signature)) cache.set(signature, this.predictedClearChance(hrid, level, kind));
            return cache.get(signature);
        };

        const rows = [];
        let sliceStart = performance.now();
        this._skillingMetricsMemo = new Map();
        try {
            for (const [key, bucket] of Object.entries(totals || {})) {
                rows.push(...accuracyRows({ [key]: bucket }, { predictedFor, interval: wilsonInterval }));
                if (performance.now() - sliceStart > 12) {
                    this._skillingMetricsMemo = null;
                    await yieldToBrowser();
                    this._skillingMetricsMemo = new Map();
                    // Fresh per slice too: the reader holds the inputs it read
                    signatureOf = null;
                    sliceStart = performance.now();
                }
            }
        } finally {
            this._skillingMetricsMemo = null;
        }
        return sortAccuracyRows(rows, orderOf);
    },

    /**
     * Where the game itself puts a monster or a skill.
     *
     * Read from the client data rather than listed here, so a monster added by
     * an update lands where the game puts it rather than at the bottom. A
     * subject the data has never heard of returns null and sorts last, which is
     * better than sorting to the top on an undefined.
     *
     * @param {string} subjectHrid - Monster or skill
     * @returns {number|string|null}
     */
    subjectSortIndex(subjectHrid) {
        const data = dataManager.getInitClientData();
        const details = data?.combatMonsterDetailMap?.[subjectHrid] || data?.skillDetailMap?.[subjectHrid];
        if (Number.isFinite(details?.sortIndex)) return details.sortIndex;
        // No index, but a name still orders better than nothing
        return details?.name || null;
    },

    /** Throw the fight record away and start counting again */
    async resetOutcomes() {
        this.dropHiddenSims?.();
        this._outcomes = {};
        // `_outcomesSeen` stays: it is what stops the next update counting this floor's earlier entries again
        this._baseline = null;
        this._outcomesLoaded = true;
        // Stamped, so a peer that still holds the old buckets cannot restate
        // them on the next pull - see mergeOutcomeDocuments
        this._outcomesClearedAt = Date.now();
        // The one write meant to lose the record
        await this.saveOutcomes({ overwrite: true });
    },

    /**
     * Mark here, and keep everything before it.
     *
     * The question Reset was being used to answer — "has it been right *since* I
     * changed something?" — does not actually need the history destroyed. A copy
     * of the totals as they stand is enough to subtract later.
     *
     * @returns {Promise<Object>} The baseline that was set
     */
    async markOutcomeBaseline() {
        await this.loadOutcomes();
        // An entry from before the mark judged after it would leave the period with more judged than fought
        this.dropHiddenSims?.();
        this._baseline = { at: Date.now(), totals: structuredClone(this._outcomes) };
        await this.saveOutcomes();
        return this._baseline;
    },

    /** Forget the mark; the record itself is untouched either way */
    async clearOutcomeBaseline() {
        await this.loadOutcomes();
        this._baseline = null;
        // Stamped, or the fold takes the stored mark back
        this._baselineClearedAt = Date.now();
        await this.saveOutcomes();
    },

    /**
     * Set every predicted rate beside the rate actually observed, and say which
     * ones the record will not support.
     *
     * Console: `await Toolasha.Debug.labAccuracy()`
     * @returns {Promise<Array<Object>>} One row per monster and level seen
     */
    async labAccuracy() {
        const { rows, summary, leftOut } = await this.accuracySnapshot();
        const pct = (v, places = 1) => (Number.isFinite(v) ? `${(v * 100).toFixed(places)}%` : '');

        console.log(
            `[Toolasha] ${summary.attempts} labyrinth ${summary.attempts === 1 ? 'fight' : 'fights'} across ` +
                `${summary.buckets} monster/level ${summary.buckets === 1 ? 'bucket' : 'buckets'}.` +
                (summary.expected === null
                    ? ''
                    : ` Over the ${summary.judged} of them that had a rate when they were fought, the sim predicted ` +
                      `${summary.expected.toFixed(1)} clears and you got ${summary.judgedClears}.`) +
                `\n"likelihood" is how often the sim's own rate would produce a record this lopsided — a small number ` +
                'means the sim is being contradicted. "predicted", "observedPct" and the verdict cover only the attempts ' +
                'that had a prediction when they were fought ("judged"), and "later" of them had it worked out since from ' +
                'the gear saved with the fight; "now" is today\'s odds. Calculate a "not judged" ' +
                "room's tile before entering it and the next fights will be judged." +
                (leftOut.text ? `\n${leftOut.text}.` : '')
        );
        console.table(
            rows.map((row) => ({
                room: row.monster,
                kind: row.kind,
                level: row.level,
                observed: `${row.clears}/${row.attempts}`,
                judged: `${row.cohort.clears}/${row.cohort.judged}`,
                later: row.later || '',
                predicted: row.predicted === null ? 'not judged' : pct(row.predicted),
                now: pct(row.now),
                observedPct: pct(row.observed),
                range: `${pct(row.low, 0)}-${pct(row.high, 0)}`,
                verdict: row.verdict,
                likelihood: row.likelihood === null ? '' : pct(row.likelihood, 2),
                // Skilling rooms only: the server states the rate it is using,
                // so the formula can be checked against the truth rather than
                // only against a sample of outcomes
                calcSuccess: row.rates?.success ? pct(row.rates.success.predicted) : '',
                serverSuccess: row.rates?.success ? pct(row.rates.success.server) : '',
                hitSuccess: row.rates?.success ? pct(row.rates.success.observed) : '',
                formulaOff: row.rates?.success?.formulaOff ? 'YES' : '',
                seconds: row.timing ? `${Math.round(row.timing.actual)}s vs ${Math.round(row.timing.predicted)}s` : '',
                xpPerHour: row.measured?.xpPerHour ? Math.round(row.measured.xpPerHour).toLocaleString() : '',
            }))
        );
        return rows;
    },
};
