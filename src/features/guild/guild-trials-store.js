/**
 * What the trial panel has to remember.
 *
 * Two separate problems, kept in one place because both are "state the panel
 * needs and cannot compute".
 *
 * ## Rate samples
 *
 * A fill rate or a DPS reading needs two observations spread over real time, and
 * the guild panel is a tab a player flicks through. Keeping samples only in
 * memory meant every visit to the tab started from nothing and showed "measuring
 * …" for as long as the player was willing to sit and stare at it. They are
 * written down instead, keyed by guild name — following the `guildXP_<name>`
 * precedent in `guild-xp-tracker.js`, because trial state belongs to the guild
 * and not to whichever alt happened to look at it — and put into the history
 * when the week rolls over, since last week's trials are a different ladder
 * (see `rollRecordToWeek`).
 *
 * ## Building bonuses
 *
 * Guild Points and token payouts both scale with a building level (Builders Hall
 * and the Treasury respectively), and those levels are only on the wire when
 * guild traffic carries them — the same problem `guild-shrine-store.js` solves
 * for shrines, and it is already solving it here: `guildBuildingLevelMap` is
 * captured and persisted by the data manager, so the level survives the session
 * it was seen in.
 *
 * The *bonus per level* is read three ways, in order. A manual override in
 * settings wins, for the player who knows their own guild's numbers. Then the
 * client's own detail map, if it turns out to publish one — the hrid spellings
 * and the map name have not been verified against a live client, so every lookup
 * there is a probe: several plausible map names, matched by shape. Failing both,
 * the confirmed rule: 2% per level, read off the in-game Build dialog, which
 * shows "Level 10 → Level 11, Guild Points: +20% → +22%" for the Builders Hall
 * and the same pattern for the Treasury.
 *
 * Only a building whose *level* never reached the client is reported as unknown,
 * and only then does the panel fall back to un-bonused figures with a note.
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { isTestServer } from '../../utils/game-server.js';
import { registerSyncMerge, registerSyncRetention } from '../../utils/sync-merge-registry.js';
import config from '../../core/config.js';
import {
    BUILDING_BONUS_PER_LEVEL,
    fullerSavedFight,
    GUILD_BUILDING_MAX_LEVEL,
    isTrialName,
    MAX_TRIAL_NAME_CHARS,
    TRIAL_ACTIVE_MS,
    TRIAL_BUDGET_MS,
    TRIAL_MAX_TIER,
    trialFromHrid,
    trialWeekStart,
} from './guild-trials-math.js';
import { isPlausibleReading } from './guild-trials-scrape.js';
import { FOREIGN_CYCLE_REASON, statesAsMuch } from './guild-trial-history.js';
import {
    boundSignupLevels,
    cleanScheduled,
    cycleTrialsFromHistory,
    cycleTrialsOf,
    isPartialWaveReading,
    mergeCycleTrials,
    mergeResults,
    mergeScheduled,
    mergeTrialFacts,
    resultsFromHistory,
    sameScheduleCycle,
    splitScheduled,
    trialResultsOf,
    withTrialResults,
} from './guild-trial-results.js';

/** Object store the records live in — shared with the guild XP history */
const STORE_NAME = 'guildHistory';

/** Key prefix; the guild name is appended, as `guildXP_<name>` does */
const KEY_PREFIX = 'guildTrials';

/** Samples kept per tile. An hour of trial at one sample every five seconds is 720. */
export const MAX_SAMPLES = 800;

/**
 * How long before a badge moved the card must last have been read for the move
 * to count as *watched*.
 *
 * A badge that changed while the Trials tab was shut is first seen when it is
 * reopened, and that moment is not when the tier banked — pairing it with the
 * next clear measures a slice of the real interval, exactly as a first sighting
 * would. Ninety seconds covers a background tab's once-a-minute timer, and is
 * the most a stamp can then lag the clear it records.
 */
export const TIER_WATCH_GAP_MS = 90_000;

/**
 * Storage key for a guild's trial record.
 *
 * By guild name where it is known, because trial state belongs to the guild and
 * not to whichever alt happened to look at it — two characters in one guild are
 * two views of the same trial.
 *
 * Before the name is known the key falls back to the **character**, not to a
 * single shared bucket. That bucket was reported as a data leak and it is
 * exactly one: switching characters in the same tab left the previous guild's
 * finished trial on screen — "Guild Points banked 2,880" against a guild whose
 * own header read 0 — because both characters wrote to and read from
 * `guildTrials_default`. A per-character fallback cannot collide that way, and
 * the moment the guild's name arrives the record is merged onto the guild's key
 * as before.
 *
 * @param {string|null} guildName - Guild name, or null before it is known
 * @param {string|number|null} [characterId] - The viewing character, for the fallback key
 * @returns {string} Storage key
 */
export function guildTrialsStorageKey(guildName, characterId = null) {
    if (guildName) return `${KEY_PREFIX}_${guildName}`;
    return characterId === null || characterId === undefined
        ? `${KEY_PREFIX}_default`
        : `${KEY_PREFIX}_char_${characterId}`;
}

/**
 * The slot a character's own action stats live in, inside a tile.
 *
 * The record itself is keyed by guild and must stay that way — two characters
 * in one guild are two views of the same trial, and the samples, the tiers and
 * the points are the guild's. The footer's figures are not: Work Power and
 * Success Rate are the *reader's* own, and they were being merged field by
 * field into one shared `personal` block. Two alts in one guild overwrote each
 * other's every time either opened the tab, and the forecast — which fits a
 * success-rate decline across tiers from exactly these numbers — was fitting a
 * curve through two characters' readings at once. The provenance guard could
 * not see it: both records are the same guild's, which is all it checks.
 *
 * So the guild half stays shared and the personal half is split by character
 * underneath it.
 *
 * @param {string|number|null} [characterId] - The viewing character
 * @returns {string} Slot name inside `tile.personalByCharacter`
 */
export function personalSlot(characterId) {
    return characterId === null || characterId === undefined ? 'default' : String(characterId);
}

/** A plain object, or an empty one */
const asObject = (value) => (value && typeof value === 'object' ? value : {});

/**
 * One character's action stats off a tile.
 *
 * A tile written before the split carries its figures at the top level and has
 * no `personalByCharacter` at all; those are read as-is until somebody adopts
 * them ({@link adoptPersonalStats}), because a legacy record's personal half is
 * almost certainly the reader's own and dropping it would cost a forecast that
 * has been building all hour. Once the split exists, a character that is not in
 * it has no readings — which is the correct answer, not a gap to be filled from
 * somebody else's.
 *
 * @param {Object|null} tile - A stored tile
 * @param {string|number|null} [characterId] - The viewing character
 * @returns {{personal: Object, personalByTier: Object}} That character's figures
 */
export function tilePersonalStats(tile, characterId = null) {
    const byCharacter = tile?.personalByCharacter;
    if (byCharacter && typeof byCharacter === 'object') {
        const slice = asObject(byCharacter[personalSlot(characterId)]);
        return { personal: asObject(slice.personal), personalByTier: asObject(slice.personalByTier) };
    }
    return { personal: asObject(tile?.personal), personalByTier: asObject(tile?.personalByTier) };
}

/**
 * Move a tile's un-split figures under one character, once.
 *
 * Two sources are claimed: the top-level `personal`/`personalByTier` of a tile
 * written before the split, and the `default` slot a tile sampled before the
 * character's id was known wrote to. Both are claimed only by a character that
 * has no slot of its own yet — a character with its own readings has nothing to
 * inherit, and taking the shared block on top of them would be the original bug
 * running in the other direction.
 *
 * @param {Object} tile - A stored tile (not mutated)
 * @param {string|number|null} characterId - The viewing character
 * @returns {{tile: Object, changed: boolean}} The tile, and whether anything moved
 */
export function adoptTilePersonal(tile, characterId) {
    const slot = personalSlot(characterId);
    if (slot === 'default') return { tile, changed: false };

    const byCharacter = { ...asObject(tile?.personalByCharacter) };
    // A character with its own readings has nothing to inherit. The shared
    // block is left where it is rather than swept up, so the *other* character
    // in the guild can still claim it on its own first read
    if (byCharacter[slot]) return { tile, changed: false };

    const legacyPersonal = asObject(tile?.personal);
    const legacyByTier = asObject(tile?.personalByTier);
    const orphan = asObject(byCharacter.default);
    const populated = (block) =>
        Object.keys(asObject(block?.personal)).length > 0 || Object.keys(asObject(block?.personalByTier)).length > 0;
    if (!populated({ personal: legacyPersonal, personalByTier: legacyByTier }) && !populated(orphan)) {
        return { tile, changed: false };
    }

    byCharacter[slot] = {
        // The top-level block is the newer statement of the two: it is what
        // every build wrote last, `default` only ever held the pre-id window
        personal: { ...asObject(orphan.personal), ...legacyPersonal },
        personalByTier: { ...asObject(orphan.personalByTier), ...legacyByTier },
    };
    delete byCharacter.default;

    const adopted = { ...tile, personalByCharacter: byCharacter };
    delete adopted.personal;
    delete adopted.personalByTier;
    return { tile: adopted, changed: true };
}

/**
 * {@link adoptTilePersonal} across a record's live tiles.
 *
 * The archived cycles are deliberately left alone: they are a finished week's
 * figures nothing forecasts from, and re-attributing them would put a name on
 * numbers that never carried one.
 *
 * @param {Object} record - A stored record (not mutated)
 * @param {string|number|null} characterId - The viewing character
 * @returns {{record: Object, changed: boolean}} The record, and whether anything moved
 */
export function adoptPersonalStats(record, characterId) {
    if (personalSlot(characterId) === 'default') return { record, changed: false };

    const tiles = {};
    let changed = false;
    for (const [key, tile] of Object.entries(asObject(record?.tiles))) {
        const result = adoptTilePersonal(tile, characterId);
        tiles[key] = result.tile;
        changed = changed || result.changed;
    }
    return changed ? { record: { ...record, tiles }, changed } : { record, changed };
}

/**
 * An empty record for a week.
 * @param {number} weekStart - Week start, in ms
 * @param {Object} [provenance] - `{guildId, guildName}` the record belongs to
 * @returns {{weekStart: number, tiles: Object, guildId: string|null, guildName: string|null}} Fresh record
 */
export function emptyRecord(weekStart, { guildId = null, guildName = null } = {}) {
    return { weekStart, tiles: {}, guildId, guildName, history: [], trialResults: [] };
}

/**
 * Whether a stored record can possibly belong to the guild now on screen.
 *
 * The reported failure this exists for: a character switched inside one tab
 * wrote the previous guild's trial into the shared fallback key, that record was
 * then adopted onto the *new* guild's own key, and every build since has
 * faithfully rendered a finished trial from a guild the player had left —
 * "banked 2,880" against a guild whose own header read 0. Keying the storage
 * correctly stops it happening again and does nothing at all about the copy
 * already on disk. Provenance is what lets the code throw that copy away.
 *
 * Three answers, and the third is the one that matters. A record that names a
 * different guild is `'foreign'` and is discarded outright. One that names this
 * guild is `'own'`. One that names no guild at all was written before this
 * field existed — `'unknown'`, which is not enough to discard on by itself but
 * is enough to *believe the game over the record* when the two disagree; see
 * the lifecycle check in `guild-trials.js`.
 *
 * @param {Object|null} record - A stored record
 * @param {Object} [context] - `{guildId, guildName}` as currently known
 * @returns {'own'|'foreign'|'unknown'} What the record's provenance says
 */
export function recordProvenance(record, { guildId = null, guildName = null } = {}) {
    const storedId = record?.guildId ?? null;
    const storedName = record?.guildName ?? null;
    if (!storedId && !storedName) return 'unknown';

    if (storedId && guildId) return String(storedId) === String(guildId) ? 'own' : 'foreign';
    if (storedName && guildName) {
        return String(storedName).toLowerCase() === String(guildName).toLowerCase() ? 'own' : 'foreign';
    }

    // The record knows which guild it belongs to and the page has not said yet.
    // Not foreign — that would throw away a correct record on every cold load
    // before the socket has spoken
    return 'unknown';
}

/**
 * Put this week's tiles away and start the next cycle empty.
 *
 * Archived rather than deleted: the figures were real when they were taken, and
 * a player who wants last cycle's numbers has nowhere else to get them. Bounded
 * to {@link MAX_ARCHIVED_CYCLES}, oldest dropped first.
 *
 * ## The accuracy fold
 *
 * `accuracy` is the compact per-trial attribution summary from
 * `guild-trial-accuracy.js`. It is folded in here because this is the last
 * moment the week's measured-vs-reported pairs are still readable: they live in
 * a week-guarded blob (see {@link loadTrialStats}) that the next cycle
 * discards, so an accuracy figure not carried into the archive is gone. Only
 * the medians, the worsts and the counts travel — never the per-player table,
 * which would multiply this record by the party size for a detail nobody reads
 * a month later.
 *
 * @param {Object} record - The record (not mutated)
 * @param {string} reason - Why the cycle was closed, for the archive entry
 * @param {number} [at] - Clock
 * @param {Object} [options] - Extras folded into the entry
 * @param {Object|null} [options.accuracy] - Compact per-trial accuracy, keyed by encounter
 * @param {number|null} [options.cycleFrom] - Start of the cycle that closed this one, for a week with several
 * @returns {Object} The record with its tiles moved into `history`
 */
export function archiveCycle(record, reason, at = Date.now(), { accuracy = null, cycleFrom = null } = {}) {
    const tiles = record?.tiles && typeof record.tiles === 'object' ? record.tiles : {};
    const foreign = reason === FOREIGN_CYCLE_REASON;
    // A record put away as another guild's brings its earlier archive with it,
    // and that archive is the other guild's weeks too: marked as such, so Past
    // weeks labels them and no trial result is read off them. What they were
    // archived for is kept beside the mark
    const history = (Array.isArray(record?.history) ? record.history : []).map((cycle) =>
        foreign && cycle && typeof cycle === 'object' && cycle.reason !== FOREIGN_CYCLE_REASON
            ? { ...cycle, reason: FOREIGN_CYCLE_REASON, archivedReason: cycle.reason ?? null }
            : cycle
    );

    // Read before the dedupe below, which keeps one copy of a cycle whole by its
    // total: a copy it drops can hold the only statement of another trial, or a
    // newer tier of the same one. Results are per trial, so every copy is folded
    const cyclesToFold = [...history];

    if (Object.keys(tiles).length) {
        const entry = { archivedAt: at, reason, weekStart: record?.weekStart ?? null, tiles };
        // The game's list of what the cycle ran goes with its tiles: what was seen of it is only
        // readable against what ran. A foreign cycle is another guild's and keeps none
        const scheduled = foreign ? null : cleanScheduled(record?.scheduled);
        if (scheduled) entry.scheduled = scheduled;
        cyclesToFold.push(entry);
        // Additive: written only when there is something to write, so an entry
        // with no `accuracy` key is an archive from before this existed rather
        // than a cycle that attributed nothing. `archivedAccuracyTrend` keeps
        // those two apart and says "no accuracy data" for the former
        if (accuracy && typeof accuracy === 'object' && Object.keys(accuracy).length) entry.accuracy = accuracy;
        if (Number.isFinite(cycleFrom)) entry.cycleFrom = cycleFrom;
        // One entry per week, reason and cycle. Archiving a week already held
        // keeps whichever copy states more: appending let a week archived over
        // and over push every real week out of the capped history. A test-server
        // week's cycles each get their own, or each replaced the last
        const same = Number.isFinite(entry.weekStart)
            ? history.findIndex(
                  (held) =>
                      held?.weekStart === entry.weekStart &&
                      held?.reason === reason &&
                      (held?.cycleFrom ?? null) === (entry.cycleFrom ?? null)
              )
            : -1;
        if (same === -1) history.push(entry);
        else if (statesAsMuch(entry, history[same])) history[same] = withScheduled(entry, history[same]);
        else history[same] = withScheduled(history[same], entry);
    }

    // A cycle with no tiles has nothing to file its running list with, but the list can still be the fuller
    // statement of a cycle this week's archive already holds
    const unfiled =
        !foreign && !Object.keys(tiles).length && Number.isFinite(record?.weekStart)
            ? foldRunningLists([record.scheduled], history, record.weekStart)
            : null;
    // What the lists say of the archive, taken before the dedupe and the cap as the results are
    const cycleTrials = foreign
        ? []
        : mergeCycleTrials(record?.cycleTrials, cycleTrialsFromHistory(cyclesToFold), unfiled?.cycleTrials);
    const archived = {
        ...record,
        weekStart: record?.weekStart ?? trialWeekStart(at),
        tiles: {},
        history: capHistory(unfiled ? unfiled.history : history),
        // Read off the whole archive before the dedupe and the cap, so a copy
        // either drops has its results kept here first (see guild-trial-results.js). A
        // record put away as another guild's takes its results with it: they
        // were folded off that guild's weeks, and kept they would draw and save
        // as this guild's
        trialResults: foreign ? [] : mergeResults(record?.trialResults, resultsFromHistory(cyclesToFold)),
    };
    // The running cycle's lists went into the archive (or, with no tiles, belonged to nothing worth keeping)
    delete archived.scheduled;
    delete archived.cycleTrials;
    return cycleTrials.length ? { ...archived, cycleTrials } : archived;
}

/**
 * An archived cycle with the lists another copy of it holds folded in.
 *
 * Two copies of one cycle are kept as one entry whole, and the one dropped can
 * hold a list the kept one lacks.
 *
 * @param {Object} kept - The archive that is kept
 * @param {Object|null} other - The other copy
 * @returns {Object} `kept`, the same object when the other adds nothing
 */
function withScheduled(kept, other) {
    const merged = mergeScheduled(kept?.scheduled, other?.scheduled);
    if (!merged) return kept;
    if (JSON.stringify(merged) === JSON.stringify(cleanScheduled(kept?.scheduled))) return kept;
    return { ...kept, scheduled: merged };
}

/** How many finished cycles are kept beside the live one */
export const MAX_ARCHIVED_CYCLES = 4;

/**
 * When an archived cycle happened, for ordering: its week, then within the week
 * the cycle it closed (test server) or when it was archived.
 * @param {Object} cycle - An archived cycle
 * @returns {number[]} `[week, within]`, compared in that order
 */
function cycleOrder(cycle) {
    const week = Number.isFinite(cycle?.weekStart)
        ? cycle.weekStart
        : Number.isFinite(cycle?.archivedAt)
          ? trialWeekStart(cycle.archivedAt)
          : -Infinity;
    const within = Number.isFinite(cycle?.cycleFrom)
        ? cycle.cycleFrom
        : Number.isFinite(cycle?.archivedAt)
          ? cycle.archivedAt
          : -Infinity;
    return [week, within];
}

/**
 * The archived cycles, oldest first, capped to the newest {@link MAX_ARCHIVED_CYCLES}.
 *
 * Sorted before the cap rather than trusting insertion order: a merge appends
 * one side's history after the other's, and a stale device's record from weeks
 * ago appended its older weeks last — the cap then kept those and dropped the
 * newer weeks for good.
 *
 * @param {Array<Object>} history - Archived cycles, any order
 * @returns {Array<Object>} A new array
 */
function capHistory(history) {
    const sorted = [...history].sort((a, b) => {
        const [aw, ai] = cycleOrder(a);
        const [bw, bi] = cycleOrder(b);
        return aw !== bw ? aw - bw : ai !== bi ? ai - bi : 0;
    });
    return sorted.slice(-MAX_ARCHIVED_CYCLES);
}

/** The reason stamped on tiles archived by {@link archiveEarlierCycles} */
const EARLIER_CYCLE_REASON = 'an earlier cycle of this week';

/** How long a test-server cycle runs, start to start: one a day */
const TEST_CYCLE_SPAN_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a week's rollover leaves the record's tiles in place rather than archiving them.
 *
 * On live the weekly reset is the cycle boundary. The test server runs a cycle a day, and its weekly
 * reset falls inside one: archiving there cut the running cycle in two, a piece with no `cycleFrom`
 * ("Last week") and the rest archived again when the next cycle began. So on the test server tiles
 * stamped within a cycle of the rollover stay with the record. Older tiles cannot be a running cycle's
 * and are archived as before, so a record left untouched for days is not folded into the next cycle.
 *
 * @param {Object} record - A record of an earlier week
 * @param {number} weekStart - The week being started, ms
 * @returns {boolean}
 */
function carriesOverRollover(record, weekStart) {
    if (!isTestServer()) return false;
    const tiles = Object.values(record?.tiles || {});
    if (!tiles.length) return false;
    const newest = tiles.reduce((most, tile) => Math.max(most, newestTileStamp(tile)), 0);
    if (newest < weekStart - TEST_CYCLE_SPAN_MS) return false;
    // A day reaches back into the cycle before the running one (the test cycle starts hours before the reset),
    // so the record must show it saw the running cycle begin: a cycle start within a day of the reset, and reads
    // since then. A device that slept through a cycle still holds the one before it; carried, those tiles would be
    // archived under the running cycle's key and fold into another device's real result for it on sync.
    const cycleStart = record?.cycleStart;
    return (
        Number.isFinite(cycleStart) &&
        cycleStart > weekStart - TEST_CYCLE_SPAN_MS &&
        newest >= cycleStart - CYCLE_START_SLACK_MS
    );
}

/** The reason stamped on a week's tiles archived by {@link rollRecordToWeek} */
export const WEEK_ROLLOVER_REASON = 'the week rolled over';

/**
 * Start a later week's record from an earlier week's, keeping the earlier week.
 *
 * Every rollover path — the panel's render, the guild payload's filing, a load
 * of last week's stored record, and a merge of two records from different weeks
 * — used to replace the earlier week with an empty record, history and all, so
 * a guild's own finished week was never archived and "Past weeks" only ever
 * showed another guild's cycles or a test-server earlier cycle. The week's tiles
 * now go into `history` through {@link archiveCycle}, under one reason and
 * stamped as archived the moment the week rolled: two tabs or devices rolling
 * the same week write the same entry, and the archive's own rule keeps the copy
 * that states more of it. The history cap ({@link MAX_ARCHIVED_CYCLES}) holds.
 *
 * The test server's earlier-cycle stamp (`cycleStart`) is the earlier week's
 * and is not carried — except where the running cycle is carried whole
 * ({@link carriesOverRollover}): there the record goes on as it is, under the new week.
 *
 * @param {Object} record - A record of an earlier week (not mutated)
 * @param {number} weekStart - The week to start, in ms
 * @param {Object} [options] - Context
 * @param {string|null} [options.guildId] - Provenance for a record that has none
 * @param {string|null} [options.guildName] - Provenance for a record that has none
 * @param {Object|null} [options.accuracy] - The week's attribution accuracy, see {@link archiveCycle}
 * @returns {Object} The new week's record; the same object when it is not an earlier week's
 */
export function rollRecordToWeek(record, weekStart, { guildId = null, guildName = null, accuracy = null } = {}) {
    if (!record || !Number.isFinite(record.weekStart) || !Number.isFinite(weekStart) || record.weekStart >= weekStart) {
        return record;
    }
    if (carriesOverRollover(record, weekStart)) {
        // The running cycle goes on: its tiles, lists and cycle start stay on the record, and
        // `archiveEarlierCycles` archives it whole when the next cycle starts, under its own `cycleFrom`
        return {
            ...record,
            weekStart,
            guildId: record.guildId ?? guildId ?? null,
            guildName: record.guildName ?? guildName ?? null,
        };
    }
    const archived = archiveCycle(record, WEEK_ROLLOVER_REASON, weekStart, { accuracy });
    return {
        weekStart,
        tiles: {},
        guildId: record.guildId ?? guildId ?? null,
        guildName: record.guildName ?? guildName ?? null,
        history: archived.history,
        trialResults: archived.trialResults,
        ...(archived.cycleTrials ? { cycleTrials: archived.cycleTrials } : {}),
    };
}

/**
 * How far before an hour's stated start a stamp may sit and still be that
 * hour's: the start is derived through the client-server offset, which is an
 * upper bound and can place it a trip late.
 */
const CYCLE_START_SLACK_MS = 60_000;

/**
 * When a trial hour started on this client's clock, as the guild payload states it.
 *
 * A party's `tierStartedAtMs + budgetRemainingMs` is the hour's end, the same
 * instant for every party, so the start is that less the whole budget. Null
 * unless the kind is `in_progress` and a party carries both stamps and the
 * offset is known: a kind-level countdown is as of an unknown clear, and would
 * place the start minutes late.
 *
 * @param {Object|null} entry - One kind from `parseCurrentTrialsData`
 * @param {number|null} offset - From `serverClockOffset`
 * @returns {number|null} Client ms
 */
export function trialHourStartedAt(entry, offset) {
    if (!entry?.inProgress || !Number.isFinite(offset)) return null;
    // Both stamps, each: the parse states a missing one as null, and null adds as 0
    const ends = Object.values(entry.trials || {})
        .filter((party) => Number.isFinite(party?.tierStartedAtMs) && Number.isFinite(party?.budgetRemainingMs))
        .map((party) => party.tierStartedAtMs + party.budgetRemainingMs)
        .sort((a, b) => a - b);
    if (!ends.length) return null;
    return ends[Math.floor(ends.length / 2)] - TRIAL_BUDGET_MS + offset;
}

/**
 * How far before a cycle's start a finished kind's oldest stamp may sit and still be that cycle's.
 * Stamps and the cycle start are placed through the same clock offset, so only the offset's drift
 * between two readings (a trip or so) separates them; a stale list's oldest stamp is an hour back.
 */
const FINISHED_LIST_SLACK_MS = 10_000;

/**
 * Where a finished kind's list is placed, when its stamps say it belongs to the running cycle.
 *
 * A finished payload outlives its cycle: at the next cycle's skilling hour the combat side still
 * states the last cycle's trials, finished a moment before the new cycle began. The list is placed
 * at its newest stamp, but only when every stamp it carries lies inside the cycle's own span
 * (its start to two hours on), which a list from the cycle before never does: its oldest stamp
 * is an hour before the new cycle began, however close its newest sits to the boundary.
 *
 * With no cycle start to hold the stamps against, the test server (a cycle a day, the previous
 * one a few stamps away) is unknown; live runs one cycle a week, and the week the stamps share
 * is the check.
 *
 * @param {number[]} stamps - Client ms, one per stamp the kind's parties carry
 * @param {number|null} cycleStart - Client ms the running cycle's skilling hour began (test server)
 * @returns {number|null} Client ms, or null when unsure
 */
function finishedListAt(stamps, cycleStart) {
    if (!stamps.length) return null;
    const newest = Math.max(...stamps);
    const oldest = Math.min(...stamps);
    if (Number.isFinite(cycleStart)) {
        if (oldest < cycleStart - FINISHED_LIST_SLACK_MS) return null;
        if (newest > cycleStart + 2 * TRIAL_BUDGET_MS + CYCLE_START_SLACK_MS) return null;
        return newest;
    }
    if (isTestServer()) return null;
    return trialWeekStart(oldest) === trialWeekStart(newest) ? newest : null;
}

/**
 * The trial keys of each kind the game's own draw for the cycle names.
 *
 * `guildWeeklyTrialSet` (`{skillHrids, combatHrids}`) sits beside `guild` on `guild_updated` and on
 * the login payload. It names the trials the cycle runs before any party exists, but carries no
 * stamp and outlives its cycle, so it can place nothing in a cycle by itself.
 *
 * @param {Object|null} data - A `guild_updated` or login payload
 * @returns {{skilling: string[], combat: string[]}|null} Null when the payload carries no draw
 */
export function weeklyTrialSetFrom(data) {
    const set = data?.guildWeeklyTrialSet;
    if (!set || typeof set !== 'object' || (!Array.isArray(set.skillHrids) && !Array.isArray(set.combatHrids))) {
        return null;
    }
    const keys = (hrids, kind) =>
        [
            ...new Set(
                (Array.isArray(hrids) ? hrids : [])
                    .map((hrid) => trialFromHrid(hrid))
                    .filter((trial) => trial && trial.kind === kind)
                    .map((trial) => trial.key)
            ),
        ].sort();
    return { skilling: keys(set.skillHrids, 'skilling'), combat: keys(set.combatHrids, 'combat') };
}

/**
 * The trial keys a kind's parties name, for the kind.
 * @param {Object|null} entry - `parseCurrentTrialsData(...)[kind]`
 * @param {string} kind - `skilling` or `combat`
 * @returns {string[]} Sorted, once each
 */
function namedTrialKeys(entry, kind) {
    return [
        ...new Set(
            Object.keys(entry?.trials || {})
                .map((hrid) => trialFromHrid(hrid))
                .filter((trial) => trial && trial.kind === kind)
                .map((trial) => trial.key)
        ),
    ].sort();
}

/**
 * Which of the game's draws a message states can be told to belong to the cycle its parties are in, and
 * what the next message should be held against.
 *
 * The draw carries no stamp and outlives its cycle, so a draw read beside a running hour is no proof of
 * that hour's trials: one left over from the cycle before can cover the parties named so far by chance
 * and omit a trial that really ran, and a list filed from it would read that trial as "did not run". It
 * is taken for this cycle's only when this session has the evidence:
 *
 * - the baseline is the draw this session read beside the same kind's last finished parties (it covered
 *   them), that is, the cycle before the running one's draw;
 * - the running hour's parties name a trial that baseline does not, so the baseline is not this hour's;
 * - the draw now stated covers every party named.
 *
 * Anything short of that, a login mid-hour (no baseline), the same trials two cycles running (nothing
 * outside the baseline), a draw missing a party the hour has, is no evidence, and the kind has no draw.
 *
 * @param {Object|null} read - `parseCurrentTrialsData` of the message
 * @param {{skilling: string[], combat: string[]}|null} draw - From {@link weeklyTrialSetFrom}
 * @param {{skilling?: string[], combat?: string[]}|null} baseline - The previous message's baseline
 * @returns {{fresh: {skilling?: string[], combat?: string[]}, baseline: {skilling?: string[], combat?: string[]}}}
 *   The draws proven this cycle's (per kind, absent when unproven), and the baseline to hold for the next message
 */
export function weeklyTrialsAfter(read, draw, baseline) {
    const fresh = {};
    const next = {};
    for (const kind of ['skilling', 'combat']) {
        if (Array.isArray(baseline?.[kind]) && baseline[kind].length) next[kind] = baseline[kind];
        const entry = read?.[kind];
        const named = namedTrialKeys(entry, kind);
        const drawn = Array.isArray(draw?.[kind]) ? draw[kind] : [];
        if (!entry || !named.length || !drawn.length || !named.every((key) => drawn.includes(key))) continue;
        if (!entry.inProgress) {
            // A kind that is over: the draw beside its parties is the cycle that just ended
            next[kind] = drawn;
            continue;
        }
        const before = next[kind];
        if (before && !named.every((key) => before.includes(key))) fresh[kind] = drawn;
    }
    return { fresh, baseline: next };
}

/**
 * The lists of trials the guild payload says are running, per kind, placed on this client's clock.
 *
 * A kind is read only when its `parties` name at least one known trial — an empty
 * record is one not filled in yet, not a cycle that ran nothing — and each kind on
 * its own: combat's hour starts an hour after skilling's, so one kind's list says
 * nothing of the other's, and a kind with no list here is unknown.
 *
 * A list is placed at its hour's start while that kind is `in_progress`, and is the trials the
 * game's own draw names for that kind (`held.weeklyTrials`, only a draw {@link weeklyTrialsAfter}
 * proved this cycle's) with the parties' own: `parties` may fill in as the hour goes, and a trial
 * it has not named yet must not read as one that did not run. A running kind with no proven draw,
 * or one that omits a party, writes nothing and reads as unknown: its cell stays "—" until the
 * kind is over. A kind that is over is placed at its parties' newest stamp instead
 * ({@link finishedListAt}, needs the clock offset), from its parties alone: a finished payload
 * outlives its cycle, and so does the draw.
 *
 * @param {Object|null} held - `currentTrials`: the parsed payload with `at`, when this client had it
 * @param {Object} [options] - Context
 * @param {number|null} [options.offset] - From `serverClockOffset`, client minus server
 * @param {number|null} [options.cycleStart] - Client ms the running cycle's skilling hour began (test server)
 * @returns {Object} `{skilling?: {trials, at}, combat?: {trials, at}}`; empty when nothing is known
 */
export function scheduledFromPayload(held, { offset = null, cycleStart = null } = {}) {
    const out = {};
    for (const kind of ['skilling', 'combat']) {
        const entry = held?.[kind];
        const named = Object.keys(entry?.trials || {})
            .map((hrid) => trialFromHrid(hrid))
            .filter((trial) => trial && trial.kind === kind)
            .map((trial) => trial.key);
        if (!named.length) continue;

        let at = null;
        let drawn = [];
        if (entry.inProgress) {
            const start = trialHourStartedAt(entry, offset);
            at = Number.isFinite(start) ? start : held.at;
            drawn = Array.isArray(held?.weeklyTrials?.[kind]) ? held.weeklyTrials[kind] : [];
            // A running hour is listed only beside a draw proven to be this cycle's that covers its parties:
            // parties alone may not have filled in, and a draw of unknown age may be last cycle's
            if (!drawn.length || !named.every((key) => drawn.includes(key))) continue;
        } else if (Number.isFinite(offset)) {
            const stamps = Object.values(entry.trials)
                .flatMap((party) => [party?.highestTierReachedAtMs, party?.tierStartedAtMs])
                .filter((stamp) => Number.isFinite(stamp))
                .map((stamp) => stamp + offset);
            at = finishedListAt(stamps, cycleStart);
        }
        const trials = [...new Set([...named, ...drawn])].sort();
        if (Number.isFinite(at)) out[kind] = { trials, at };
    }
    return out;
}

/**
 * File the lists the payload states into a record, whichever tab is open.
 *
 * Only a list placed inside the record's own week: a payload read across a rollover
 * belongs to the week it was placed in, and the record in hand may already be the next.
 * A list is added to the record's by {@link mergeScheduled}; one the record already
 * holds, or a subset of it from the same cycle, changes nothing and the same record comes back.
 *
 * @param {Object|null} record - The week's record
 * @param {Object|null} scheduled - From {@link scheduledFromPayload}
 * @returns {Object|null} The record, the same object when nothing was written
 */
export function recordScheduled(record, scheduled) {
    if (!record || !Number.isFinite(record.weekStart)) return record;
    const held = cleanScheduled(record.scheduled);
    const incoming = {};
    for (const kind of ['skilling', 'combat']) {
        const side = cleanScheduled(scheduled)?.[kind];
        if (!side || trialWeekStart(side.at) !== record.weekStart) continue;
        const have = held?.[kind];
        const sameCycle = have && sameScheduleCycle(have, side);
        if (sameCycle && side.trials.every((trial) => have.trials.includes(trial))) continue;
        incoming[kind] = side;
    }
    if (!Object.keys(incoming).length) return record;
    const merged = mergeScheduled(held, incoming);
    // A list from an earlier cycle than the one held loses the merge and adds nothing
    return JSON.stringify(merged) === JSON.stringify(held) ? record : { ...record, scheduled: merged };
}

/**
 * Whether a stamp is a finite moment at or after another.
 * @param {*} stamp - A stored timestamp
 * @param {number} from - Client ms
 * @returns {boolean} True when it is
 */
function stampedSince(stamp, from) {
    return stamp !== null && stamp !== undefined && Number.isFinite(Number(stamp)) && Number(stamp) >= from;
}

/**
 * Whether a tile holds anything stamped before a moment.
 * @param {Object} tile - A tile record
 * @param {number} from - Client ms
 * @returns {boolean} True when any sample, clear, badge read or server statement predates it
 */
function tileStampedBefore(tile, from) {
    return tileStamps(tile).some((stamp) => !stampedSince(stamp, from));
}

/**
 * Every finite moment a tile is stamped with: its samples, point samples, tier
 * clears, badge read and server statement.
 * @param {Object} tile - A tile record
 * @returns {number[]} Client ms, unordered
 */
function tileStamps(tile) {
    return [
        ...(tile?.samples || []).map((sample) => sample?.t),
        ...(tile?.pointSamples || []).map((sample) => sample?.t),
        ...Object.values(tile?.tierSeenAt || {}),
        tile?.tierReadAt,
        tile?.serverTierAt,
        tile?.endedAt,
        tile?.runSeenAt,
        tile?.signupLevelsAt,
        tile?.levelProgress?.at,
        tile?.serverProgress?.at,
    ]
        .filter((stamp) => stamp !== null && stamp !== undefined && Number.isFinite(Number(stamp)))
        .map(Number);
}

/**
 * A tile's newest stamp of any kind, 0 when it has none.
 * @param {Object} tile - A tile record
 * @returns {number} Client ms
 */
function newestTileStamp(tile) {
    return tileStamps(tile).reduce((newest, stamp) => Math.max(newest, stamp), 0);
}

/**
 * Whether the newest card read on a tile is at or after a moment.
 *
 * Ladder observations, points per tier, the reader's stats and the socket's tier
 * statement carry no stamp of their own, and a card read rewrites them: when the
 * newest read is past a boundary, what they hold was last written by the new
 * cycle, and the earlier part has no claim on it.
 *
 * @param {Object} tile - A tile record
 * @param {number} from - Client ms
 * @returns {boolean} True when a sample, point sample or badge read is at or after it
 */
function lastReadSince(tile, from) {
    return [
        ...(tile.samples || []).map((s) => s?.t),
        ...(tile.pointSamples || []).map((s) => s?.t),
        tile.tierReadAt,
    ].some((stamp) => stampedSince(stamp, from));
}

/**
 * What of a tile belongs to the cycle that started at `from`.
 *
 * The timed parts are kept where they are stamped since: this cycle's clears
 * and samples are the only history a mates' trial's timing has, and the guild
 * payload restates just the newest clear. Nothing unstamped can be told apart,
 * so `completed` starts over, as do points per tier, ladder observations, the
 * reader's stats and the socket's tier statement, unless the tile was read at or
 * after `from` ({@link lastReadSince}): then that read wrote them and they stay
 * (points per tier keeps only the badge's own tier). The card's badge, level, points and sign-ups are kept only when
 * it was read this cycle, since a badge from the last one outranks the payload.
 *
 * @param {Object} tile - A tile record
 * @param {number} from - Client ms
 * @returns {Object|null} The tile's current part, or null when it has none
 */
function currentCyclePart(tile, from) {
    const since = (stamp) => stampedSince(stamp, from);
    const samples = (tile.samples || []).filter((sample) => since(sample?.t));
    const pointSamples = (tile.pointSamples || []).filter((sample) => since(sample?.t));
    const tierSeenAt = Object.fromEntries(Object.entries(tile.tierSeenAt || {}).filter(([, when]) => since(when)));
    const read = since(tile.tierReadAt);
    const stated = since(tile.serverTierAt);
    // The end and the sign-up levels are stamped, so they go with the cycle they were taken in
    const ended = since(tile.endedAt);
    const signedUp = since(tile.signupLevelsAt);
    const watched = since(tile.runSeenAt);
    if (
        !samples.length &&
        !pointSamples.length &&
        !Object.keys(tierSeenAt).length &&
        !read &&
        !stated &&
        !ended &&
        !watched &&
        !signedUp
    ) {
        return null;
    }

    const kept = lastReadSince(tile, from);
    const badgePoints = kept && read && Number.isFinite(tile.tier) ? tile.pointsByTier?.[tile.tier] : undefined;

    return {
        name: tile.name,
        kind: tile.kind,
        ...(read
            ? {
                  level: tile.level,
                  tier: tile.tier,
                  points: tile.points,
                  signups: tile.signups ?? null,
                  tierReadAt: tile.tierReadAt,
              }
            : {}),
        completed: false,
        samples,
        pointSamples,
        // Accumulated across every sample, so they cannot be split by a read's
        // time: the archive keeps them and the new cycle rebuilds its own
        tiers: [],
        pointsByTier: Number.isFinite(badgePoints) ? { [tile.tier]: badgePoints } : {},
        tierSeenAt,
        ...(stated
            ? {
                  serverTier: tile.serverTier,
                  serverTierAt: tile.serverTierAt,
                  serverDone: Boolean(tile.serverDone),
                  ...(Number.isFinite(tile.serverPoints) ? { serverPoints: tile.serverPoints } : {}),
              }
            : {}),
        ...(ended ? { endedAt: tile.endedAt, ...(tile.endReason ? { endReason: tile.endReason } : {}) } : {}),
        ...(watched ? { runSeenAt: tile.runSeenAt } : {}),
        ...(signedUp ? { signupLevels: tile.signupLevels, signupLevelsAt: tile.signupLevelsAt } : {}),
        ...(since(tile.levelProgress?.at) ? { levelProgress: tile.levelProgress } : {}),
        ...(since(tile.serverProgress?.at) ? { serverProgress: tile.serverProgress } : {}),
    };
}

/**
 * What of a tile belongs to the cycles before the one that started at `from`.
 *
 * The complement of {@link currentCyclePart}: everything that part does not
 * claim. Timed entries stay where they are stamped before `from`; everything
 * unstamped (`completed`, ladder observations, points per tier, the reader's
 * stats) is the earlier cycle's, since the current part starts it over. The
 * card's badge, level, points and sign-ups and the server's tier statement go to
 * the current part when read at or after `from`, and are left out here so a
 * new cycle's badge is never archived as the old one's.
 *
 * @param {Object} tile - A tile record
 * @param {number} from - Client ms
 * @returns {Object} The tile's earlier part
 */
function earlierCyclePart(tile, from) {
    const before = (stamp) => !stampedSince(stamp, from);
    const part = {
        ...tile,
        samples: (tile.samples || []).filter((sample) => before(sample?.t)),
        pointSamples: (tile.pointSamples || []).filter((sample) => before(sample?.t)),
        tierSeenAt: Object.fromEntries(Object.entries(tile.tierSeenAt || {}).filter(([, when]) => before(when))),
    };
    if (stampedSince(tile.tierReadAt, from)) {
        for (const field of ['level', 'tier', 'points', 'signups', 'tierReadAt']) delete part[field];
    }
    if (stampedSince(tile.serverTierAt, from)) {
        for (const field of ['serverTier', 'serverTierAt', 'serverDone', 'serverPoints']) delete part[field];
    }
    if (stampedSince(tile.endedAt, from)) {
        for (const field of ['endedAt', 'endReason']) delete part[field];
    }
    if (stampedSince(tile.runSeenAt, from)) delete part.runSeenAt;
    if (stampedSince(tile.levelProgress?.at, from)) delete part.levelProgress;
    if (stampedSince(tile.serverProgress?.at, from)) delete part.serverProgress;
    if (stampedSince(tile.signupLevelsAt, from)) {
        for (const field of ['signupLevels', 'signupLevelsAt']) delete part[field];
    }
    if (lastReadSince(tile, from)) {
        // The current part took the badge tier's points; see currentCyclePart.
        // The accumulated ladder, personal stats and the unstamped live tier stay
        // with the archive — the socket restates the live tier within the cycle
        if (stampedSince(tile.tierReadAt, from) && Number.isFinite(tile.tier)) {
            part.pointsByTier = Object.fromEntries(
                Object.entries(tile.pointsByTier || {}).filter(([tier]) => Number(tier) !== tile.tier)
            );
        }
    }
    return part;
}

/**
 * The lists that sit in the cycle some tiles' stamps are from.
 * @param {Object|null} scheduled - Lists placed before the current cycle
 * @param {number[]} stamps - Every moment the tiles are stamped with, client ms
 * @returns {Object|null} The kinds whose list is within a cycle window of one of the stamps; null when none
 */
function listsOfTheirCycle(scheduled, stamps) {
    if (!scheduled) return null;
    const kept = {};
    for (const [kind, side] of Object.entries(scheduled)) {
        if (stamps.some((stamp) => sameScheduleCycle({ at: stamp }, side))) kept[kind] = side;
    }
    return Object.keys(kept).length ? kept : null;
}

/**
 * Archive what an earlier cycle of this week left on the record.
 *
 * The record is the week's, and the test server runs several cycles in one:
 * without a boundary, `completed` stayed set, and points, samples and clears
 * carried into the next cycle's card. A cycle is a skilling hour then a combat
 * hour, so once a skilling hour is under way anything stamped before it is an
 * earlier cycle's; once a combat hour is, anything on a combat tile stamped
 * before it is. Each such tile is split at the boundary: its earlier part
 * ({@link earlierCyclePart}) is archived through {@link archiveCycle} and it is
 * replaced by its current part ({@link currentCyclePart}), or dropped when it
 * has none, so the next sample starts it afresh.
 *
 * @param {Object} record - The week's record (not mutated)
 * @param {Object|null} read - From `parseCurrentTrialsData`
 * @param {Object} [options] - Context
 * @param {number|null} [options.offset] - From `serverClockOffset`
 * @param {number} [options.at] - Clock, for the archive entry
 * @param {Object|null} [options.accuracy] - The archived cycle's attribution accuracy, see {@link archiveCycle}
 * @param {number|null} [options.cycleStart] - Client ms the cycle's skilling hour was last seen to start
 * @returns {Object} The record, the same object when nothing was earlier
 */
export function archiveEarlierCycles(
    record,
    read,
    { offset = null, at = Date.now(), accuracy = null, cycleStart = null } = {}
) {
    const skillingStart = trialHourStartedAt(read?.skilling, offset);
    const combatStart = trialHourStartedAt(read?.combat, offset);
    if (!Number.isFinite(skillingStart) && !Number.isFinite(combatStart)) return record;

    // A cycle begins with its skilling hour, so that is the cut for a combat
    // tile too: the combat hour's own start would file this cycle's scheduled-
    // phase reads as an earlier cycle's. Once the skilling hour is over the
    // payload no longer states it, so the caller's last observation stands in
    // while it is within a cycle of the combat hour; with none the combat hour's
    // start is all there is
    const observed =
        Number.isFinite(cycleStart) &&
        Number.isFinite(combatStart) &&
        combatStart - cycleStart >= 0 &&
        combatStart - cycleStart <= 2 * TRIAL_BUDGET_MS
            ? cycleStart
            : null;
    const cycleBegan = Number.isFinite(skillingStart) ? skillingStart : (observed ?? combatStart);

    const earlier = {};
    const tiles = {};
    for (const [key, tile] of Object.entries(record?.tiles || {})) {
        const start = tile?.kind === 'combat' ? cycleBegan : skillingStart;
        const from = Number.isFinite(start) ? start - CYCLE_START_SLACK_MS : null;
        if (from === null || !tileStampedBefore(tile, from)) {
            tiles[key] = tile;
            continue;
        }
        earlier[key] = earlierCyclePart(tile, from);
        const current = currentCyclePart(tile, from);
        if (current) tiles[key] = current;
    }
    // The game's lists are cut at the same boundary, kind by kind: a list placed before the cycle
    // began is an earlier cycle's. One that outlived its tiles has nothing to be archived with and
    // is dropped here, or it would be filed with the next cycle's tiles as that cycle's own
    const lists = splitScheduled(record?.scheduled, {
        skilling: Number.isFinite(skillingStart) ? skillingStart - CYCLE_START_SLACK_MS : null,
        combat: Number.isFinite(cycleBegan) ? cycleBegan - CYCLE_START_SLACK_MS : null,
    });
    if (!Object.keys(earlier).length) {
        if (!lists.earlier) return record;
        const kept = withListsFolded({ ...record }, lists.earlier);
        delete kept.scheduled;
        return lists.current ? { ...kept, scheduled: lists.current } : kept;
    }

    // To the minute: the offset the start is derived through tightens by a trip
    // or so between messages, and one boundary must stay one archive. The cycle may have been put away
    // already when the game posted this one's schedule ({@link archiveFinishedCycle}): its key is reused
    const cycleFrom = heldCycleFrom(record, Math.round(cycleBegan / 60_000) * 60_000);
    // …and a list goes with these tiles only when it sits in their own cycle. One a cycle or more
    // older (this record kept it, or a stored copy brought it back) is not what ran when they did
    const archivedLists = listsOfTheirCycle(
        lists.earlier,
        Object.values(earlier).flatMap((tile) => tileStamps(tile))
    );
    const archived = archiveCycle({ ...record, tiles: earlier, scheduled: archivedLists }, EARLIER_CYCLE_REASON, at, {
        cycleFrom,
        accuracy,
    });
    // A list too old for these tiles is dropped from the running record, but it may state more of its own
    // cycle than that cycle's archive does
    const older = Object.fromEntries(Object.entries(lists.earlier || {}).filter(([kind]) => !archivedLists?.[kind]));
    return withListsFolded({ ...archived, tiles, ...(lists.current ? { scheduled: lists.current } : {}) }, older);
}

/**
 * How far apart two stamps of one cycle boundary may sit and still be one boundary. The boundary is
 * stamped from the header's countdown when the game posts the next schedule, and from the guild
 * payload's running hour when that cycle starts: both name the same minute, give or take the
 * countdown's rounding. Cycles are a day apart, so nothing else is this close.
 */
const CYCLE_BOUNDARY_SNAP_MS = 5 * 60_000;

/**
 * The `cycleFrom` an earlier-cycle archive of this week already holds near a boundary, or the boundary itself.
 *
 * One cycle is one archive: the cycle put away when the next one's schedule was posted is put away again,
 * by a tab that kept some of its tiles, when the next one starts, and both must land on one key.
 *
 * @param {Object} record - The week's record
 * @param {number} cycleFrom - The boundary, to the minute
 * @returns {number} The held key when one is within {@link CYCLE_BOUNDARY_SNAP_MS}, else `cycleFrom`
 */
function heldCycleFrom(record, cycleFrom) {
    const held = (Array.isArray(record?.history) ? record.history : []).find(
        (cycle) =>
            cycle?.reason === EARLIER_CYCLE_REASON &&
            cycle.weekStart === (record?.weekStart ?? null) &&
            Number.isFinite(cycle.cycleFrom) &&
            Math.abs(cycle.cycleFrom - cycleFrom) <= CYCLE_BOUNDARY_SNAP_MS
    );
    return held ? held.cycleFrom : cycleFrom;
}

/**
 * Archive the record's finished cycle when the game has posted the next one's schedule (test server).
 *
 * The test server posts the next cycle's trial list hours before that cycle starts, and {@link archiveEarlierCycles}
 * only cuts once it starts: until then the finished cycle stayed on the record, out of the history, and a trial
 * that runs again had its new card read onto the old tile (the old banked tier under the new "0 pts").
 *
 * The record's tiles go into the archive whole, under the key {@link archiveEarlierCycles} gives the same cycle when
 * the next one starts: the earlier-cycle reason and `cycleFrom` the next cycle's start, so a tab or device that
 * archives it then folds into this entry rather than adding a second. The caller decides the cycle is over.
 * The record's cycle start moves to the next cycle's, so a finished payload of the archived cycle is not filed
 * back onto the record as the running cycle's list.
 *
 * @param {Object} record - The week's record (not mutated)
 * @param {number} nextStart - Client ms the next cycle is scheduled to start
 * @param {Object} [options] - Context
 * @param {number} [options.at] - Clock, for the archive entry
 * @param {Object|null} [options.accuracy] - The archived cycle's attribution accuracy, see {@link archiveCycle}
 * @returns {Object} The record, the same object when it holds no tiles
 */
export function archiveFinishedCycle(record, nextStart, { at = Date.now(), accuracy = null } = {}) {
    const tiles = record?.tiles && typeof record.tiles === 'object' ? record.tiles : {};
    if (!Object.keys(tiles).length || !Number.isFinite(nextStart)) return record;
    const cycleFrom = heldCycleFrom(record, Math.round(nextStart / 60_000) * 60_000);
    // The lists of the tiles' own cycle go with them; an older one is folded into its own cycle's archive
    const held = cleanScheduled(record.scheduled);
    const lists = listsOfTheirCycle(
        held,
        Object.values(tiles).flatMap((tile) => tileStamps(tile))
    );
    const archived = archiveCycle({ ...record, scheduled: lists }, EARLIER_CYCLE_REASON, at, { cycleFrom, accuracy });
    const older = Object.fromEntries(Object.entries(held || {}).filter(([kind]) => !lists?.[kind]));
    return withListsFolded({ ...archived, cycleStart: cycleFrom, cycleStartAt: at }, older);
}

/**
 * The `cycleStart` field of a record, or nothing.
 *
 * `cycleStart` is the client ms the running cycle's skilling hour was last seen
 * to start (test server only; live never writes it). It is persisted because the
 * combat hour's payload no longer states it, and a reload between the two hours
 * would otherwise cut same-cycle skilling-hour samples as an earlier cycle.
 * Records rebuilt field by field must pass it through this to keep it.
 *
 * @param {*} value - A stored or merged value
 * @param {*} [writtenAt] - Client ms the value was written; kept beside it when finite
 * @returns {{cycleStart: number, cycleStartAt?: number}|{}} The field when it is a finite number
 */
function cycleStartField(value, writtenAt) {
    if (!Number.isFinite(value)) return {};
    return Number.isFinite(writtenAt) ? { cycleStart: value, cycleStartAt: writtenAt } : { cycleStart: value };
}

/**
 * The `cycleTrials` field of a record, or nothing.
 *
 * Absent rather than empty when no cycle kept a list, so a record that never had one is not
 * rewritten into a different shape.
 *
 * @param {Array<Object>} list - From `cycleTrialsOf`
 * @returns {{cycleTrials: Array<Object>}|{}} Spreadable
 */
function cycleTrialsField(list) {
    return Array.isArray(list) && list.length ? { cycleTrials: list } : {};
}

/**
 * The `scheduled` field of a record, or nothing: the kinds that hold a usable list.
 * @param {*} value - A stored or merged value
 * @returns {{scheduled: Object}|{}} Spreadable
 */
function scheduledField(value) {
    const scheduled = cleanScheduled(value);
    return scheduled ? { scheduled } : {};
}

/**
 * Running lists folded into the archived cycle that already holds them, and what is left running.
 *
 * A list of the same cycle as an archived one's, or an earlier cycle's, is that cycle's own, seen
 * again by a copy that had not archived yet. The test server's cycles carry `cycleFrom`; live's
 * single cycle is the week itself, so any archive of the week holds it. Another week's archive
 * says nothing about this week's lists.
 *
 * Dropping the copy was not enough: it can be the fuller statement. A device that has not archived
 * yet may hold a list that has filled in since the archive was taken (an archive of Alchemy beside
 * a running Alchemy and Brewing), and a list the archive lacks reads as "n/r" for a trial that
 * ran. So a list of the archived cycle's own is unioned into that archive and into the slim lists
 * first, kind by kind. An earlier cycle's list is dropped as before and adds nothing: it belongs to
 * no archive in hand, and the list's absence reads "—".
 *
 * Each device's lists are folded on their own, before they are merged with each other: a later
 * cycle's list would win the merge whole, and the earlier cycle's keys would be gone before the
 * archive saw them. The archive is read as it came in, never as folded so far, so the result does
 * not depend on the order the lists are taken in.
 *
 * @param {Array<Object|null>} runningLists - Each side's running lists, kept apart
 * @param {Array<Object>} history - The merged archive (not mutated)
 * @param {number} week - The record's week
 * @returns {{scheduled: Object|null, history: Array<Object>, cycleTrials: Array<Object>}} The lists still
 *   running (null when nothing is left), the archive with the lists folded in, and the keys folded in as
 *   slim `cycleTrials` entries
 */
function foldRunningLists(runningLists, history, week) {
    const folded = [...history];
    const cycleTrials = [];
    let left = null;
    for (const running of runningLists) {
        const kept = {};
        for (const [kind, side] of Object.entries(cleanScheduled(running) || {})) {
            let archived = false;
            history.forEach((cycle, index) => {
                if (!cycle || cycle.weekStart !== week || cycle.reason === FOREIGN_CYCLE_REASON) return;
                const held = cleanScheduled(cycle.scheduled)?.[kind];
                if (!held) return;
                const sameCycle = sameScheduleCycle(held, side);
                if (!sameCycle && held.at < side.at) return;
                archived = true;
                if (!sameCycle) return;
                const current = cleanScheduled(folded[index].scheduled);
                const trials = [...new Set([...current[kind].trials, ...side.trials])].sort();
                if (trials.length !== current[kind].trials.length) {
                    const at = Math.max(current[kind].at, side.at);
                    folded[index] = { ...folded[index], scheduled: { ...current, [kind]: { trials, at } } };
                }
                cycleTrials.push({
                    weekStart: week,
                    cycleFrom: Number.isFinite(cycle.cycleFrom) ? cycle.cycleFrom : null,
                    [kind]: side.trials,
                });
            });
            if (!archived) kept[kind] = side;
        }
        left = mergeScheduled(left, kept);
    }
    return { scheduled: left, history: folded, cycleTrials };
}

/**
 * A record with lists that are leaving it folded into the archived cycle that holds their own.
 *
 * For the places a running list is dropped because it has no tiles or is too old to go with the tiles
 * in hand: see {@link foldRunningLists}.
 *
 * @param {Object} record - The record (not mutated)
 * @param {Object|null} lists - The lists leaving the record, per kind
 * @returns {Object} The record, the same object when nothing was added
 */
function withListsFolded(record, lists) {
    if (!lists || !Object.keys(lists).length || !Number.isFinite(record?.weekStart)) return record;
    const history = Array.isArray(record.history) ? record.history : [];
    const folded = foldRunningLists([lists], history, record.weekStart);
    if (!folded.cycleTrials.length) return record;
    return {
        ...record,
        history: folded.history,
        cycleTrials: mergeCycleTrials(record.cycleTrials, folded.cycleTrials),
    };
}

/**
 * The boundary two copies of a record agree on.
 *
 * Usually the later one: it is the running cycle's, and an older one is a cycle ago. But the writer moves the
 * boundary backward on purpose when a tighter clock-offset bound corrects it, and a max would keep the stale
 * value still on disk. Within one cycle's length the two are one boundary stated twice, so the most recently
 * written (`cycleStartAt`) wins; further apart they are different cycles, and the later cycle wins. A side
 * with no write stamp (written before it existed) falls back to the later value.
 *
 * @param {Object} base - The stored record
 * @param {Object} incoming - The record in hand
 * @returns {{cycleStart: number, cycleStartAt?: number}|{}} The field, or nothing when neither side has one
 */
function mergedCycleStart(base, incoming) {
    const a = { start: base.cycleStart, at: base.cycleStartAt };
    const b = { start: incoming.cycleStart, at: incoming.cycleStartAt };
    if (!Number.isFinite(a.start)) return cycleStartField(b.start, b.at);
    if (!Number.isFinite(b.start)) return cycleStartField(a.start, a.at);

    const sameCycle = Math.abs(a.start - b.start) <= 2 * TRIAL_BUDGET_MS;
    const stamped = Number.isFinite(a.at) && Number.isFinite(b.at) && a.at !== b.at;
    const winner = sameCycle && stamped ? (a.at > b.at ? a : b) : a.start >= b.start ? a : b;
    return cycleStartField(winner.start, winner.at);
}

/**
 * The key a tile's history is stored under.
 *
 * Name plus kind rather than name alone: two trials could in principle share a
 * name across the skilling and combat halves of a week, and a merged history
 * would fit a growth curve across two different ladders.
 *
 * @param {{name: string, kind: string}} tile - A scraped tile
 * @returns {string} Stable key
 */
export function tileKey(tile) {
    return `${tile?.kind || 'unknown'}::${String(tile?.name || '')
        .trim()
        .toLowerCase()}`;
}

/**
 * Fold a scraped tile into a record, in place on a copy.
 *
 * Three things are written: the sample itself, the tile's identity, and — when
 * the tile is showing a total for a tier that has not been seen before — a tier
 * observation, which is what the growth fit is later built from. Repeat samples
 * with an identical timestamp are dropped, because the panel's observer fires
 * several times for one React render and a zero-span pair reads as an infinite
 * rate.
 *
 * **A card with nothing moving on it updates the identity and adds no sample.**
 * That is what makes the two trial tabs add up. The Trials tab's card carries
 * the level, the tier, what the trial is worth and how many members signed up,
 * and no progress bar at all; the In Progress tab's card carries the reading and
 * neither a level nor a tier. Both write here under the same key, and a sample
 * with an empty `readings` array would be worse than useless — `ratePerMs` would
 * fit a rate across a series with holes in it, and the overlay tile would report
 * a trial as freshly read when all that was seen was its sign-up sheet.
 *
 * @param {Object} record - Existing record (not mutated)
 * @param {Object} tile - A tile from `readTrialTiles`
 * @param {number} at - Sample time, in ms
 * @param {string|number|null} [characterId] - Whose footer the personal figures were read off
 * @returns {Object} The updated record
 */
export function recordTileSample(record, tile, at, characterId = null) {
    const weekStart = record?.weekStart ?? trialWeekStart(at);
    const tiles = { ...(record?.tiles || {}) };
    const key = tileKey(tile);
    // The sampling character claims an un-split tile's figures on its way past,
    // so a record that reaches here without having been adopted on load does
    // not strand them
    const existing = adoptTilePersonal(
        tiles[key] || { name: tile?.name || '', kind: tile?.kind || 'skilling', samples: [], tiers: [] },
        characterId
    ).tile;

    const readings = tile?.readings || [];
    const samples = existing.samples.filter((sample) => sample?.t !== at);
    if (readings.length) samples.push({ t: at, readings: readings.map((reading) => ({ ...reading })) });
    samples.sort((a, b) => a.t - b.t);

    // A timestamped series of the card's stated *total points*, kept even when no
    // progress bar is present. A trial this character did not join never sends a
    // bar reading, so `samples` above stays empty and no rate can be fitted — but
    // the Trials tab still states the running total, and watching that total tick
    // up across refreshes is a loose fill rate for a trial you are not in. Only
    // the Trials card carries points; the In Progress card does not, so a reading
    // without one must not erase the series.
    const pointSamples = (existing.pointSamples || []).filter((sample) => sample?.t !== at);
    if (Number.isFinite(tile?.points)) pointSamples.push({ t: at, points: tile.points });
    pointSamples.sort((a, b) => a.t - b.t);

    // The tier the reading belongs to may have come from the *other* tab: the In
    // Progress card carries a total and no tier, the Trials card carries a tier
    // and no total, and a tier observation needs both. Taking the tier already
    // on the record is what lets the growth curve be fitted at all — requiring
    // one card to carry both means no observation is ever recorded.
    const tier = Number.isFinite(tile?.tier) ? tile.tier : existing.tier;

    // Which tier the *reading* belongs to, which is not the tier the card is
    // badged with. The badge counts tiers finished, so a live pool on a card
    // badged T2 is T3's pool — filing it under the badge put two different
    // tiers' pool sizes under one number and broke the ladder that is fitted
    // from them. The caller says so explicitly rather than this file guessing.
    const observationTier = Number.isFinite(tile?.readingTier) ? tile.readingTier : tier;

    // Which tier the footer's stats describe. Stated by the caller when it can —
    // the stats are read on a live card, a card between tiers and a completed
    // card alike, and only the first of those has a reading tier at all. Riding
    // on `observationTier` meant a skilling trial's whole run of Success Rate
    // readings landed in the flat `personal` and nothing in `personalByTier`.
    const personalTier = Number.isFinite(tile?.personalTier) ? tile.personalTier : observationTier;
    const personalSlotKey = personalSlot(characterId);
    const mine = asObject(existing.personalByCharacter?.[personalSlotKey]);
    const tiers = [...(existing.tiers || [])];
    // A reading of part of a wave (one Badger card of two) is no tier's total,
    // so it files nothing — the sample itself is still kept for its rate
    if (Number.isFinite(observationTier) && !isPartialWaveReading(readings[0])) {
        // A combat sample's boss reading says what it summed, and its
        // observations carry that along: an untagged observation on a
        // multi-monster wave may be the old bug's (a T12 filed off a
        // one-Badger base), and is what `scrubWaveObservations` drops
        const boss = readings[0];
        const source = typeof boss?.source === 'string' ? boss.source : null;
        const scale = source
            ? {
                  source,
                  ...(Number.isFinite(boss.slots) ? { slots: boss.slots } : {}),
                  ...(Number.isFinite(boss.waveCount) ? { waveCount: boss.waveCount } : {}),
              }
            : null;
        for (const reading of readings) {
            if (!(reading.max > 0)) continue;
            const observation = scale ? { tier: observationTier, total: reading.max, ...scale } : null;
            const at = tiers.findIndex((entry) => entry.tier === observationTier && entry.total === reading.max);
            if (at === -1) tiers.push(observation ?? { tier: observationTier, total: reading.max });
            else if (observation && typeof tiers[at]?.source !== 'string') tiers[at] = observation;
        }
    }

    // What the game itself says clearing this tier is worth, kept per tier as the
    // trial climbs. The ladder in `guild-trials-math.js` derives the same figure
    // from the guide's prose, and where the two disagree this one is right — but
    // only a card that carried *both* a tier and a points line can be filed, so
    // the tier here is the tile's own rather than the record's carried-over one.
    // Attaching the In Progress tab's reading to a stale tier is tolerable for a
    // total that is checked against movement; attaching a points figure to the
    // wrong tier would silently corrupt the payout.
    const pointsByTier = { ...(existing.pointsByTier || {}) };
    if (Number.isFinite(tile?.tier) && Number.isFinite(tile?.points)) {
        pointsByTier[tile.tier] = tile.points;
    }

    // When each tier badge was *watched appearing*, which is the only rate
    // signal a trial nobody here joined ever gives. The card's stated points
    // are a step function — flat between tiers, a jump at each one — so fitting
    // a rate across them measured nothing; the badge moving is a timestamped
    // event, and the pool behind it has a known size.
    //
    // Only a badge seen to *move* is written. A card first opened already
    // reading T16 says nothing about when T16 banked — possibly an hour before
    // this tab opened — and pairing that timestamp with the next badge measures
    // a slice of the real interval and reports a rate several times too high.
    // So the first sighting only establishes where the card is, and the clock
    // starts at the next transition.
    //
    // The same holds for a badge that moved while nobody was looking: it is
    // only a watched move when the card was read shortly before it.
    const tierSeenAt = { ...(existing.tierSeenAt || {}) };
    const watched = Number.isFinite(existing.tierReadAt) && at - existing.tierReadAt <= TIER_WATCH_GAP_MS;
    if (
        Number.isFinite(tile?.tier) &&
        Number.isFinite(existing.tier) &&
        tile.tier > existing.tier &&
        watched &&
        // A stamp from another cycle of the same week is not this clear, and
        // must not stop it being written. Only the test server runs more than
        // one cycle a week; live keeps the first stamp, as it always has
        !(Number.isFinite(tierSeenAt[tile.tier]) && (!isTestServer() || at - tierSeenAt[tile.tier] <= TRIAL_ACTIVE_MS))
    ) {
        tierSeenAt[tile.tier] = at;
    }

    tiles[key] = {
        name: tile?.name || existing.name,
        kind: tile?.kind || existing.kind,
        level: Number.isFinite(tile?.level) ? tile.level : existing.level,
        tier: Number.isFinite(tile?.tier) ? tile.tier : existing.tier,
        // The tier the socket stated for the trial *in progress*
        // (`guild_skilling_updated.tier`), kept apart from `tier` because the
        // two count different things: the badge counts tiers finished. Without
        // this the socket's own statement reached the observation filing and
        // never the analysis, and the panel said "tier not known yet" over a
        // stream that was stating the tier several times a second.
        liveTier: Number.isFinite(tile?.socketTier) ? tile.socketTier : existing.liveTier,
        // …and the pool target it was stated with, written as a pair: the
        // statement expires the moment the bar's target moves on to the next
        // tier's, and without this a `liveTier` persisted early in a trial
        // outranked the bar for the rest of the hour — "Banked 8 tiers" over a
        // bar only T15 produces. An update that states a tier without a pool
        // clears the target rather than inheriting one from another tier.
        liveTierTarget: Number.isFinite(tile?.socketTier)
            ? Number.isFinite(tile?.socketTierTarget)
                ? tile.socketTierTarget
                : null
            : existing.liveTierTarget,
        // Both come off the Trials tab and are absent from the In Progress one,
        // so a card that does not carry them must not erase what the other tab
        // already said
        points: Number.isFinite(tile?.points) ? tile.points : existing.points,
        // Sticky: a finished trial does not become unfinished, and the In
        // Progress card that carries the reading does not carry the word
        completed: Boolean(tile?.completed) || Boolean(existing.completed),
        // The reader's own action stats, from the In Progress footer, filed
        // under the character that read them — see {@link personalSlot}. Merged
        // rather than replaced: the footer shows what it shows, and a redraw
        // that omits one stat is not the stat going away. Kept per tier as
        // well, because they are not constant across one: the same character's
        // success rate fell eight points a tier through a watched trial, which
        // is a thing the forecast has to model rather than a reading it can
        // overwrite
        personalByCharacter: {
            ...(existing.personalByCharacter || {}),
            [personalSlotKey]: {
                personal: { ...(mine.personal || {}), ...(tile?.personal || {}) },
                personalByTier: {
                    ...(mine.personalByTier || {}),
                    ...(Number.isFinite(personalTier) && tile?.personal && Object.keys(tile.personal).length
                        ? { [personalTier]: { ...(mine.personalByTier?.[personalTier] || {}), ...tile.personal } }
                        : {}),
                },
            },
        },
        signups: tile?.signups || existing.signups || null,
        pointsByTier,
        tierSeenAt,
        // When a badge was last read off the card, whatever it said — what
        // decides whether the next move of it was watched
        tierReadAt: Number.isFinite(tile?.tier)
            ? Math.max(at, Number.isFinite(existing.tierReadAt) ? existing.tierReadAt : at)
            : existing.tierReadAt,
        // The game's "+64%" beside the card's level, kept only once the trial is over — a running card's percent is
        // live progress, not the result. The newest finished read is kept; a card that shows no percent says nothing
        // and leaves the last one alone
        ...latestLevelProgress(
            existing,
            tile?.levelProgress && trialOverAt(tile, existing, at)
                ? { levelProgress: { level: tile.levelProgress.level, pct: tile.levelProgress.pct, at } }
                : null
        ),
        // Written by `recordServerTiers` only; a card sample says nothing about them
        ...latestServerTier(existing, null),
        ...latestServerProgress(existing, null),
        // …nor about how the trial ended or who signed up: carried through, not rebuilt
        ...mergeTrialFacts(existing, null),
        samples: samples.slice(-MAX_SAMPLES),
        pointSamples: pointSamples.slice(-MAX_SAMPLES),
        tiers,
    };

    // Everything else on the record is carried through: a sample must not strip
    // the provenance stamp or the archived cycles off it, which is a thing this
    // returned-a-fresh-object shape did quietly for both
    return { ...(record || {}), weekStart, tiles };
}

/**
 * Write what the guild payload says about one trial onto its tile.
 *
 * The payload states, for every party including the ones this character did not
 * join, how many tiers it has banked and when each banked. That is what
 * `tierSeenAt` otherwise has to learn by watching a badge move with the Trials
 * tab open, and the server's stamp is the clear itself rather than when a
 * render noticed it — so a stated stamp is written over a watched one. Tiers
 * the payload does not state keep whatever was watched.
 *
 * `serverTier`/`serverTierAt` are the banked count and when that tier banked,
 * for the analysis to read as a tier rung on any tab: the card that carries the
 * badge need not be on screen.
 *
 * A tile already on the record is written as it stands; the payload's keys are
 * trial hrids and the record is keyed by what the cards are called, so the
 * caller joins the two. With `create` the tile is started when the record has
 * none — a trial whose card was never read, because nobody had the Trials tab
 * open — under the same name and kind a card scrape files it by, so a later
 * scrape lands on the same tile. Only `server*` fields and `tierSeenAt` are
 * written either way: the card's own `tier`, `points` and `completed` stay the
 * card's, and the readers that report a result take the higher of the two tiers.
 *
 * @param {Object} record - The week's record
 * @param {string} key - The tile's key on it
 * @param {Object} stated - What the payload says
 * @param {number|null} stated.bankedTier - The party's `highestTier`
 * @param {boolean} [stated.done] - The party is finished
 * @param {Object} [stated.clears] - `{[tier]: clientMs}`, each tier's bank time on this client's clock
 * @param {number} stated.at - When the banked tier banked, on this client's clock; the payload's
 *   arrival only where no server stamp can be placed
 * @param {{name: string, kind: string}|null} [stated.create] - Start the tile when the record has none
 * @param {number|null} [stated.points] - The payload's Guild Points for the trial (`serverPoints`). Written
 *   with a tier, or alone onto a tile that already carries this cycle's tier statement; never starts a tile
 * @param {{tier: number, nextTierProgress: number}|null} [stated.endProgress] - A finished party's `highestTier`
 *   and `nextTierProgress` (a fraction), the caller having checked `done`: kept as `serverProgress`, the trial's
 *   end percent, never for the last tier. Stamped `seenAt`, else `at`; the newest kept
 * @returns {Object} The record, unchanged when there was nothing to write
 */
export function recordServerTiers(
    record,
    key,
    {
        bankedTier = null,
        done = false,
        clears = {},
        at,
        create = null,
        seenAt = null,
        deadlineAt = null,
        signupLevels = null,
        points = null,
        endProgress = null,
    } = {}
) {
    if (!record || !Number.isFinite(at)) return record;
    const tierStated = Number.isFinite(bankedTier) && bankedTier >= 0;
    let existing = record.tiles?.[key];
    if (!existing) {
        // Started only with a tier to put on it: a tile holding nothing is a
        // card nobody saw a result on, which is what the archive must not fill with
        if (!create?.name || !create?.kind || !tierStated) return record;
        // The shape a card scrape starts a tile with, so `recordTileSample` can fold into it
        existing = { name: create.name, kind: create.kind, samples: [], tiers: [], pointsByTier: {}, tierSeenAt: {} };
    }

    // Alone, points are believed only for a tile this cycle's statement is already on:
    // a payload that still reads `completed` outlives its cycle, and the statement's
    // stamp is what tells which cycle a tile is in
    const pointsStated =
        Number.isFinite(points) && points > 0 && (tierStated || Number.isFinite(existing.serverTierAt));
    const pointsChanged = pointsStated && existing.serverPoints !== points;

    const tierSeenAt = { ...(existing.tierSeenAt || {}) };
    let changed = false;
    for (const [tier, when] of Object.entries(clears || {})) {
        if (!(Number(tier) >= 1) || !Number.isFinite(when) || tierSeenAt[tier] === when) continue;
        tierSeenAt[tier] = when;
        changed = true;
    }
    const ended = endFacts(existing, { tierStated, bankedTier, done, at, seenAt, deadlineAt });
    // A party read running now: the moment, so a later "done" can tell a watched ending from a late open.
    // Seen running after a stated end, the end belongs to an earlier cycle and is dropped
    const runningNow = tierStated && !done && Number.isFinite(seenAt);
    const lastSeen = Number.isFinite(existing.runSeenAt) ? existing.runSeenAt : -Infinity;
    // Refreshed only every few minutes so a stream of identical readings does not rewrite the record; the held
    // stamp can only lag the true last reading, so a window measured from it is never too generous
    const runSeenAt = runningNow && seenAt - lastSeen >= RUN_SEEN_REFRESH_MS ? seenAt : null;
    const staleEnd = runningNow && Number.isFinite(existing.endedAt) && seenAt > existing.endedAt;
    const signedUp = signupFacts(existing, signupLevels, Number.isFinite(seenAt) ? seenAt : at);
    const stated = serverProgressOf(endProgress, Number.isFinite(seenAt) ? seenAt : at);
    const progress = stated ? latestServerProgress(existing, { serverProgress: stated }) : {};
    const progressChanged =
        Boolean(progress.serverProgress) &&
        JSON.stringify(progress.serverProgress) !== JSON.stringify(existing.serverProgress ?? null);
    if (
        record.tiles?.[key] &&
        !progressChanged &&
        !changed &&
        !ended &&
        runSeenAt === null &&
        !staleEnd &&
        !signedUp &&
        !pointsChanged &&
        (!tierStated ||
            (existing.serverTier === bankedTier &&
                existing.serverTierAt === at &&
                Boolean(existing.serverDone) === Boolean(done)))
    ) {
        return record;
    }

    const base = staleEnd ? omitKeys(existing, ['endedAt', 'endReason']) : existing;
    return {
        ...record,
        tiles: {
            ...(record.tiles || {}),
            [key]: {
                ...base,
                tierSeenAt,
                ...(runSeenAt !== null ? { runSeenAt } : {}),
                ...(tierStated ? { serverTier: bankedTier, serverTierAt: at, serverDone: Boolean(done) } : {}),
                ...(ended || {}),
                ...(signedUp || {}),
                ...(pointsStated ? { serverPoints: points } : {}),
                ...(progressChanged ? progress : {}),
            },
        },
    };
}

/**
 * A finished party's end percent as stored: `{tier, pct, at}`, the whole percent floored as the card prints it.
 * @param {{tier: number, nextTierProgress: number}|null} endProgress - The party's `highestTier` and fraction
 * @param {number} at - When it was read, client ms
 * @returns {{tier: number, pct: number, at: number}|null} Null for the last tier or anything malformed
 */
function serverProgressOf(endProgress, at) {
    const tier = endProgress?.tier;
    const fraction = endProgress?.nextTierProgress;
    if (!Number.isInteger(tier) || tier < 0 || tier >= TRIAL_MAX_TIER || !Number.isFinite(at)) return null;
    if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction >= 1) return null;
    return { tier, pct: Math.min(99, Math.floor(fraction * 100 + 1e-9)), at };
}

/**
 * Copy of an object without some keys.
 * @param {Object} object - Source
 * @param {string[]} keys - Keys to leave out
 * @returns {Object} The copy
 */
function omitKeys(object, keys) {
    return Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));
}

/**
 * How recent the reading that showed a party running must be for its ending to count as watched.
 *
 * One payload interval: `guild_updated` arrives on guild events, at the top tiers
 * one every ten minutes or more, so fifteen minutes is that cadence with a
 * margin. A party last seen running longer ago than this (a tab closed through
 * the end, a game reopened hours later) has an end that happened somewhere in
 * the gap, and stamping the reload as the end, or judging clock-versus-early
 * from it, would be a guess. The end then stays unknown.
 */
export const END_SEEN_RUNNING_MS = 15 * 60_000;

/** How much newer a running reading must be than the held `runSeenAt` before it is written again */
export const RUN_SEEN_REFRESH_MS = 5 * 60_000;

/**
 * Within this of a party's own deadline, a trial that ended did so on the clock.
 *
 * The payload that first shows a party finished arrives within a second or two
 * of the end; a party seen finished with more than this still on its clock
 * stopped early.
 */
export const END_CLOCK_SLACK_MS = 30_000;

/**
 * What the payload lets a party's ending be stated as, once.
 *
 * Never guessed. A finished ladder is stated outright (the top tier banked and
 * the party done), with the final clear as the end. Otherwise the end is the
 * moment this client saw the party go from running to done — a party first seen
 * already done states no end at all — and its reason is `clock` or `early` only
 * where the party's own deadline is known: seen done at or after it less
 * {@link END_CLOCK_SLACK_MS} is the clock, before it the trial stopped with time
 * left (a wipe, a party giving up: the payload does not say which). A trial
 * with no known deadline gets the end time and no reason.
 *
 * @param {Object} existing - The tile before this statement
 * @param {Object} stated - What the payload says now
 * @returns {{endedAt: number, endReason?: string}|null} Fields to write, or null when nothing new is stated
 */
function endFacts(existing, { tierStated, bankedTier, done, at, seenAt, deadlineAt }) {
    if (!tierStated || !done || Number.isFinite(existing?.endedAt)) return null;
    if (bankedTier >= TRIAL_MAX_TIER) return Number.isFinite(at) ? { endedAt: at, endReason: 'ladder' } : null;

    // Seen running recently, by a stamp of the reading itself: `serverTierAt` is when a tier banked, not
    // when the party was last looked at, and says nothing about how stale the running reading is
    const lastRunning = existing?.runSeenAt;
    const wasRunning =
        Number.isFinite(lastRunning) &&
        !existing.serverDone &&
        Number.isFinite(seenAt) &&
        seenAt >= lastRunning &&
        seenAt - lastRunning <= END_SEEN_RUNNING_MS;
    if (!wasRunning) return null;
    if (!Number.isFinite(deadlineAt)) return { endedAt: seenAt };
    return { endedAt: seenAt, endReason: seenAt >= deadlineAt - END_CLOCK_SLACK_MS ? 'clock' : 'early' };
}

/**
 * The sign-up level map to write onto a tile, set once.
 *
 * `null` in is a map that was never loaded and writes nothing, so the tile
 * reads as unknown. A map stated empty (nobody signed up for this trial) is
 * written as `{}` and replaced by the first non-empty one, since sign-ups can
 * land after the first message that names the trial.
 *
 * @param {Object} existing - The tile before this statement
 * @param {Object|null} levels - `{characterId: level}` for the members signed up to this trial, or null
 * @param {number} at - When it was read, client ms
 * @returns {{signupLevels: Object, signupLevelsAt: number}|null} Fields to write, or null
 */
function signupFacts(existing, levels, at) {
    if (!levels || typeof levels !== 'object' || !Number.isFinite(at)) return null;
    const held = existing?.signupLevels;
    if (held && typeof held === 'object' && Object.keys(held).length > 0) return null;
    const incoming = boundSignupLevels(levels);
    if (!Object.keys(incoming).length && held && typeof held === 'object') return null;
    return { signupLevels: incoming, signupLevelsAt: at };
}

/**
 * Carry an un-split tile's top-level figures through a merge, when there are
 * any. Omitted entirely otherwise, so a split tile never grows an empty legacy
 * block for {@link adoptTilePersonal} to trip over.
 * @param {Object} staler - The older side
 * @param {Object} fresher - The newer side
 * @returns {{personal?: Object, personalByTier?: Object}} Fields to spread onto the merged tile
 */
function mergeLegacyPersonal(staler, fresher) {
    const personal = { ...asObject(staler?.personal), ...asObject(fresher?.personal) };
    const personalByTier = { ...asObject(staler?.personalByTier), ...asObject(fresher?.personalByTier) };
    const merged = {};
    if (Object.keys(personal).length) merged.personal = personal;
    if (Object.keys(personalByTier).length) merged.personalByTier = personalByTier;
    return merged;
}

/**
 * Union two tiles' per-character figures, one character at a time.
 * @param {Object} staler - The older side
 * @param {Object} fresher - The newer side
 * @returns {Object} One `personalByCharacter` map
 */
function mergePersonalByCharacter(staler, fresher) {
    const a = asObject(staler?.personalByCharacter);
    const b = asObject(fresher?.personalByCharacter);
    const merged = {};
    for (const slot of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const older = asObject(a[slot]);
        const newer = asObject(b[slot]);
        merged[slot] = {
            personal: { ...asObject(older.personal), ...asObject(newer.personal) },
            personalByTier: { ...asObject(older.personalByTier), ...asObject(newer.personalByTier) },
        };
    }
    return merged;
}

/**
 * Union two tier-clear timestamp maps, keeping the earlier sighting of each
 * clear — and, on the test server, for a tier two cycles of one week both
 * cleared, the later cycle's. Live runs one cycle a week, where two stamps of
 * one tier an hour apart are one clear and a late one is a bogus sighting.
 * @param {Object} [a] - One side's `tierSeenAt`
 * @param {Object} [b] - The other side's
 * @returns {Object} One map
 */
function mergeTierSeenAt(a, b) {
    const merged = {};
    for (const source of [a, b]) {
        for (const [tier, at] of Object.entries(source || {})) {
            const when = Number(at);
            if (!Number.isFinite(when)) continue;
            const held = Number(merged[tier]);
            // Two sightings of one clear keep the earlier; on the test server,
            // two more than a trial's hour apart are two cycles' clears, and the
            // later cycle's is current
            merged[tier] = !Number.isFinite(held)
                ? when
                : Math.abs(held - when) > TRIAL_ACTIVE_MS && isTestServer()
                  ? Math.max(held, when)
                  : Math.min(held, when);
        }
    }
    return merged;
}

/**
 * When a tile's Trials-tab badge was last read; for a card that never showed one, when it last stated points. An In
 * Progress reading says nothing about it.
 * @param {Object} tile - One side's tile
 * @returns {number} Client ms, 0 for a card never read
 */
function cardReadAt(tile) {
    if (Number.isFinite(tile?.tierReadAt)) return tile.tierReadAt;
    const pointsAt = tile?.pointSamples?.[tile.pointSamples.length - 1]?.t;
    return Number.isFinite(pointsAt) ? pointsAt : 0;
}

/**
 * Two copies of one tile, the one whose card is believed first.
 *
 * What the Trials card says goes by when it was read, not by the bar: a trial nobody here joined has no bar sample at
 * all, and a tab watching the bar may not have read the card since an earlier tier. A card stating nothing banked
 * never outranks one that does, however new: the cards are zeroed once the cycle is over, and that zero is not what
 * the trial reached.
 * @param {Object} fresher - The copy to believe at a tie
 * @param {Object} staler - The other
 * @returns {[Object, Object]} The card to read, then the one to fill in from
 */
function cardOrder(fresher, staler) {
    const banked = (tile) => tile?.tier > 0 || tile?.points > 0;
    if (banked(fresher) !== banked(staler)) return banked(fresher) ? [fresher, staler] : [staler, fresher];
    return cardReadAt(staler) > cardReadAt(fresher) ? [staler, fresher] : [fresher, staler];
}

/**
 * The later of two tiles' last "seen running" readings, omitted when neither has one.
 * @param {Object} a - One side's tile
 * @param {Object} b - The other side's tile
 * @returns {{runSeenAt?: number}} Spreadable
 */
function latestRunSeenAt(a, b) {
    const reads = [a?.runSeenAt, b?.runSeenAt].filter(Number.isFinite);
    return reads.length ? { runSeenAt: Math.max(...reads) } : {};
}

/**
 * Whether a card read at `at` was read on a finished trial: the card says Completed, or the record already knows
 * the trial is over — finished (the same rule `_phaseFor` reads), the guild payload stated the party done, or the
 * end it recorded is at or before the read.
 * @param {Object|null} tile - The card being read
 * @param {Object|null} existing - The tile's record so far
 * @param {number} at - When the card was read, client ms
 * @returns {boolean}
 */
function trialOverAt(tile, existing, at) {
    if (tile?.completed || existing?.completed || existing?.serverDone) return true;
    return Number.isFinite(existing?.endedAt) && Number.isFinite(at) && at >= existing.endedAt;
}

/**
 * Whether a stored card figure is whole: a level, a whole percent 0-99 and when it was read.
 * @param {*} value - A tile's `levelProgress`
 * @returns {boolean}
 */
function isLevelProgress(value) {
    return (
        Boolean(value) &&
        typeof value === 'object' &&
        Number.isFinite(value.level) &&
        Number.isInteger(value.pct) &&
        value.pct >= 0 &&
        value.pct <= 99 &&
        Number.isFinite(value.at)
    );
}

/**
 * The newer of two tiles' end percents from the guild payload (`serverProgress`), omitted when neither has a whole
 * one. Newest read wins, never the higher percent; the tier travels with the percent.
 * @param {Object|null} a - One side's tile
 * @param {Object|null} b - The other side's tile
 * @returns {{serverProgress?: {tier: number, pct: number, at: number}}} Spreadable
 */
function latestServerProgress(a, b) {
    const whole = (value) =>
        Boolean(value) &&
        typeof value === 'object' &&
        Number.isInteger(value.tier) &&
        Number.isInteger(value.pct) &&
        value.pct >= 0 &&
        value.pct <= 99 &&
        Number.isFinite(value.at);
    const figures = [a?.serverProgress, b?.serverProgress].filter(whole);
    if (!figures.length) return {};
    const newest = figures.reduce((best, figure) => (figure.at > best.at ? figure : best));
    return { serverProgress: { tier: newest.tier, pct: newest.pct, at: newest.at } };
}

/**
 * The newer of two tiles' card figures (`Lv.280 +64%`), omitted when neither has a whole one; see
 * {@link latestServerProgress} for the payload's figure, merged the same way.
 * @param {Object|null} a - One side's tile
 * @param {Object|null} b - The other side's tile
 * @returns {{levelProgress?: {level: number, pct: number, at: number}}} Spreadable
 */
function latestLevelProgress(a, b) {
    const figures = [a?.levelProgress, b?.levelProgress].filter(isLevelProgress);
    if (!figures.length) return {};
    const newest = figures.reduce((best, figure) => (figure.at > best.at ? figure : best));
    return { levelProgress: { level: newest.level, pct: newest.pct, at: newest.at } };
}

/**
 * The later of two tiles' guild-payload statements, omitted when neither has one.
 * @param {Object} a - One side's tile
 * @param {Object} b - The other side's tile
 * @returns {{serverTier?: number, serverTierAt?: number, serverDone?: boolean, serverPoints?: number}} Spreadable.
 *   `serverPoints` rides with the statement it was written beside, and a tie goes to the higher figure: points
 *   only climb within a cycle
 */
function latestServerTier(a, b) {
    const stated = [a, b].filter((tile) => Number.isFinite(tile?.serverTier) && Number.isFinite(tile?.serverTierAt));
    if (!stated.length) return {};
    // One clear stated twice ties; the later statement is the one that banked
    // more or found the party done
    const rank = (tile) => [
        tile.serverTierAt,
        tile.serverTier,
        tile.serverDone ? 1 : 0,
        Number.isFinite(tile.serverPoints) ? tile.serverPoints : -1,
    ];
    const newer = (x, y) => {
        const [a, b] = [rank(x), rank(y)];
        const at = a.findIndex((value, index) => value !== b[index]);
        return at >= 0 && a[at] > b[at];
    };
    const newest = stated.reduce((best, tile) => (newer(tile, best) ? tile : best));
    return {
        serverTier: newest.serverTier,
        serverTierAt: newest.serverTierAt,
        serverDone: Boolean(newest.serverDone),
        ...(Number.isFinite(newest.serverPoints) ? { serverPoints: newest.serverPoints } : {}),
    };
}

/**
 * Two archives of the same week, reason and cycle, as one.
 *
 * The copy that states more is kept whole ({@link statesAsMuch}), but the guild
 * payload can go on writing into an archived week after it is put away — the
 * last hour of a cycle that ran past the rollover — and those statements are
 * not what `statesAsMuch` weighs. So each tile takes the newer server
 * statement of the two ({@link latestServerTier}) and both sides' clear
 * stamps, and a tile only the other copy holds is kept.
 *
 * @param {Object} kept - The archive that states more
 * @param {Object} other - The other copy
 * @returns {Object} The archive
 */
function foldArchivedCycle(kept, other) {
    const otherTiles = other?.tiles || {};
    if (!Object.keys(otherTiles).length) return kept;
    const tiles = { ...(kept.tiles || {}) };
    let changed = false;
    for (const [key, tile] of Object.entries(otherTiles)) {
        const held = tiles[key];
        if (!held) {
            tiles[key] = tile;
            changed = true;
            continue;
        }
        const server = latestServerTier(held, tile);
        const tierSeenAt = mergeTierSeenAt(held.tierSeenAt, tile.tierSeenAt);
        const facts = mergeTrialFacts(held, tile);
        const figure = { ...latestLevelProgress(held, tile), ...latestServerProgress(held, tile) };
        const same =
            JSON.stringify(mergeTrialFacts(held, null)) === JSON.stringify(facts) &&
            JSON.stringify({ ...latestLevelProgress(held, null), ...latestServerProgress(held, null) }) ===
                JSON.stringify(figure) &&
            held.serverTier === server.serverTier &&
            held.serverTierAt === server.serverTierAt &&
            Boolean(held.serverDone) === Boolean(server.serverDone) &&
            held.serverPoints === server.serverPoints &&
            JSON.stringify(held.tierSeenAt || {}) === JSON.stringify(tierSeenAt || {});
        if (same) continue;
        tiles[key] = { ...held, ...server, tierSeenAt, ...facts, ...figure };
        changed = true;
    }
    return changed ? { ...kept, tiles } : kept;
}

/**
 * Fold two records for the same week into one.
 *
 * Needed because the guild's name arrives *after* this feature starts. The
 * record is keyed by guild name following the `guildXP_<name>` precedent, but
 * `guildXPTracker` has usually not seen the guild yet when the trials feature
 * initialises, so the first samples of a session are written under `default`.
 * When the real name turns up there are then two records — this session's under
 * `default` and previous sessions' under the name — and picking either one
 * throws away readings that were correctly taken. So they are merged.
 *
 * Samples are unioned by timestamp, which is exactly right: two records of the
 * same trial are two views of one series, a repeated timestamp is the same
 * observation seen twice, and `ratePerMs` wants them in order. Records from
 * different weeks are not merged at all — the newer week wins whole, because
 * last week's trials are a different ladder and splicing them together would
 * fit a growth curve across both.
 *
 * Same week is not same cycle on the test server, and this does not tell them
 * apart: a tab still holding an earlier cycle's tiles puts `completed` and its
 * samples back over a record {@link archiveEarlierCycles} cleaned. That is left
 * to heal rather than guarded here — the next pass that holds an hour in
 * progress archives them again, under the same `cycleFrom` — because a merge
 * has no per-kind cycle boundary to cut on: a combat hour's start would cut the
 * same cycle's skilling tiles.
 *
 * @param {Object|null} base - The stored record
 * @param {Object|null} incoming - The record in hand
 * @returns {Object} One record
 */
function mergeTrialRecordsCore(base, incoming) {
    const baseWeek = Number.isFinite(base?.weekStart) ? base.weekStart : null;
    const incomingWeek = Number.isFinite(incoming?.weekStart) ? incoming.weekStart : null;

    // Whole-record wins carry their archive and provenance with them: a record
    // that has just archived a cycle is mostly its history, and the save that
    // merges it over last week's stored copy must not strip that off
    const whole = (record) => ({
        weekStart: record.weekStart,
        tiles: record.tiles || {},
        guildId: record.guildId ?? null,
        guildName: record.guildName ?? null,
        history: Array.isArray(record.history) ? record.history : [],
        trialResults: trialResultsOf(record),
        ...cycleTrialsField(cycleTrialsOf(record)),
        ...scheduledField(record.scheduled),
        ...cycleStartField(record.cycleStart, record.cycleStartAt),
    });
    if (baseWeek === null) return incoming ? whole(incoming) : emptyRecord(0);
    if (incomingWeek === null) return whole(base);
    if (baseWeek !== incomingWeek) {
        // The earlier week is archived onto the later one rather than dropped:
        // a stale tab's or another device's copy of last week is that week's
        // result, and the later side may never have seen it
        const week = Math.max(baseWeek, incomingWeek);
        return mergeTrialRecordsCore(rollRecordToWeek(base, week), rollRecordToWeek(incoming, week));
    }

    // Archived cycles unioned, not concatenated: both sides usually hold the
    // same cycles, and doubling them up would push the oldest past the cap. One
    // entry per week, reason and cycle, as `archiveCycle` keeps them — the copy
    // that states more wins — so two sides archiving the same week at different
    // moments are one archive, not two
    //
    // A side naming another guild than the record's brings no archive and no
    // results: its finished weeks are that guild's, and folded in here they
    // would be filed as this guild's results on every later save. The record
    // in hand is the base, as it is in every caller that knows which side is
    // its own (a save drops a stored copy naming another guild before this —
    // see `saveTrialRecord`)
    const guild = { guildId: base.guildId ?? null, guildName: base.guildName ?? null };
    const incomingForeign = recordProvenance(incoming, guild) === 'foreign';
    const history = [];
    const seenCycles = new Map();
    for (const cycle of [...(base.history || []), ...(incomingForeign ? [] : incoming.history || [])]) {
        if (!cycle) continue;
        if (Number.isFinite(cycle.weekStart)) {
            const same = history.findIndex(
                (held) =>
                    held.weekStart === cycle.weekStart &&
                    held.reason === cycle.reason &&
                    (held.cycleFrom ?? null) === (cycle.cycleFrom ?? null)
            );
            if (same === -1) history.push(cycle);
            else if (statesAsMuch(history[same], cycle)) {
                history[same] = withScheduled(foldArchivedCycle(history[same], cycle), cycle);
            } else history[same] = withScheduled(foldArchivedCycle(cycle, history[same]), history[same]);
            continue;
        }
        const mark = `${cycle.archivedAt ?? ''}:${cycle.weekStart ?? ''}:${cycle.reason ?? ''}:${cycle.cycleFrom ?? ''}`;
        // The copy seen again is the same archive, and it can hold a list the first lacks
        if (seenCycles.has(mark)) {
            const first = seenCycles.get(mark);
            history[first] = withScheduled(history[first], cycle);
            continue;
        }
        seenCycles.set(mark, history.length);
        history.push(cycle);
    }
    // The running cycle's lists, unless a cycle of this week already holds them: a stale copy's list is
    // the archived cycle's, and kept live it would be filed with the next cycle's tiles. What the stale
    // copy states beyond the archive's list is added to the archive first
    const running = foldRunningLists([base.scheduled, incomingForeign ? null : incoming.scheduled], history, baseWeek);
    // Each side's results with its own archive folded in. Known limit: the
    // foreign check above trusts the base, and sync calls this in both orders,
    // so of two sides naming different guilds the base's stands either way
    const provenance = {
        guildId: base.guildId ?? incoming.guildId ?? null,
        guildName: base.guildName ?? incoming.guildName ?? null,
        history: capHistory(running.history),
        trialResults: mergeResults(trialResultsOf(base), incomingForeign ? [] : trialResultsOf(incoming)),
        ...cycleTrialsField(
            mergeCycleTrials(cycleTrialsOf(base), incomingForeign ? [] : cycleTrialsOf(incoming), running.cycleTrials)
        ),
    };
    const scheduled = running.scheduled;
    const tiles = { ...(base.tiles || {}) };
    for (const [key, tile] of Object.entries(incoming.tiles || {})) {
        const existing = tiles[key];
        if (!existing) {
            tiles[key] = tile;
            continue;
        }

        const byTime = new Map();
        for (const sample of [...(existing.samples || []), ...(tile.samples || [])]) {
            if (Number.isFinite(sample?.t)) byTime.set(sample.t, sample);
        }
        const samples = [...byTime.values()].sort((a, b) => a.t - b.t).slice(-MAX_SAMPLES);

        const byPointTime = new Map();
        for (const sample of [...(existing.pointSamples || []), ...(tile.pointSamples || [])]) {
            if (Number.isFinite(sample?.t)) byPointTime.set(sample.t, sample);
        }
        const pointSamples = [...byPointTime.values()].sort((a, b) => a.t - b.t).slice(-MAX_SAMPLES);

        const tiers = [...(existing.tiers || [])];
        for (const entry of tile.tiers || []) {
            const at = tiers.findIndex((seen) => seen.tier === entry.tier && seen.total === entry.total);
            if (at === -1) tiers.push(entry);
            // The tagged copy of the same observation wins over the untagged one
            else if (typeof entry?.source === 'string' && typeof tiers[at]?.source !== 'string') tiers[at] = entry;
        }

        // The newer record's identity wins: a tile that has moved on a tier is
        // describing the trial as it is now
        const newest = (record) => record.samples?.[record.samples.length - 1]?.t ?? 0;
        const fresher = newest(tile) >= newest(existing) ? tile : existing;
        const staler = fresher === tile ? existing : tile;
        const [cardOf, cardAfter] = cardOrder(fresher, staler);
        const badgeOf = Number.isFinite(cardOf.tier) || !Number.isFinite(cardAfter.tier) ? cardOf : cardAfter;

        tiles[key] = {
            name: fresher.name || existing.name,
            kind: fresher.kind || existing.kind,
            completed: Boolean(existing.completed) || Boolean(tile.completed),
            // Per character, slot by slot: merging the two sides' blocks flat
            // is what this file's split exists to stop. An un-split side keeps
            // its top-level copy through the merge rather than being folded
            // into anybody's slot — the merge does not know whose it is, and
            // the next load by a character without one will claim it
            ...mergeLegacyPersonal(staler, fresher),
            personalByCharacter: mergePersonalByCharacter(staler, fresher),
            level: Number.isFinite(cardOf.level) ? cardOf.level : cardAfter.level,
            tier: badgeOf.tier,
            // Both halves of the socket statement travel together: a liveTier
            // paired with another record's target would defeat the staleness
            // check that the pairing exists for
            liveTier: Number.isFinite(fresher.liveTier) ? fresher.liveTier : staler.liveTier,
            liveTierTarget: Number.isFinite(fresher.liveTier) ? fresher.liveTierTarget : staler.liveTierTarget,
            // Carried across rather than dropped. Both come off the Trials tab
            // and only ever off the Trials tab, and the merge that runs when the
            // guild's name arrives happens on a record built from whichever tab
            // was open — so dropping them here erased the sign-up count and the
            // game's stated points on the first render of every session, which
            // is exactly the data the payout block was found showing as zero.
            points: Number.isFinite(cardOf.points) ? cardOf.points : cardAfter.points,
            signups: cardOf.signups || cardAfter.signups || null,
            pointsByTier: { ...(cardAfter.pointsByTier || {}), ...(cardOf.pointsByTier || {}) },
            // Both sides' tier-clear timestamps, earliest wins. Two records of
            // one week are two views of the same badges, and the merge that
            // runs when the guild's name arrives must not drop the half that
            // was written under `default` — that is a measured interval gone,
            // and with only a handful ever taken losing one is losing the model.
            // Earliest rather than freshest because a later sighting of the same
            // badge is the same clear seen again, and the first one is closest
            // to when it actually happened.
            tierSeenAt: mergeTierSeenAt(existing.tierSeenAt, tile.tierSeenAt),
            // How the trial ended and who signed up: the earlier observation of
            // each, from whichever side has it — one copy kept whole must not
            // drop what only the other saw
            ...mergeTrialFacts(existing, tile),
            ...latestRunSeenAt(existing, tile),
            // The kept badge's own read time, never the other copy's: the stamp decides which cycle the badge is
            // filed under, and a later read of a zeroed card would carry a finished cycle's badge into the next
            ...(Number.isFinite(badgeOf.tierReadAt) ? { tierReadAt: badgeOf.tierReadAt } : {}),
            // The game's "+64%" by its own read time, never an older read over a newer
            ...latestLevelProgress(existing, tile),
            // …and the payload's end percent the same way
            ...latestServerProgress(existing, tile),
            // The newer statement of the guild payload, all three fields together
            ...latestServerTier(existing, tile),
            samples,
            pointSamples,
            tiers,
        };
    }

    // A live tile that one side has already put away is the archived tile seen
    // from a copy that had not archived yet — a stale tab's, or one written
    // before this side's archive landed. It is not brought back to life; the
    // archive holds it. Only a tile with nothing newer than its archived copy
    // is dropped, so a genuinely new trial under the same key survives.
    //
    // Against an earlier cycle of this week (test server only, the one archive
    // with a `cycleFrom`) every stamp counts: the current cycle's part of a
    // mates' trial can hold clears, point samples, a badge read or a server
    // statement and no bar sample. Against any other archive only bar samples
    // count, as live has always had it: after a scheduled-phase archive the
    // zeroed cards are read again, and a badge read of one must not carry a
    // stale copy's tile back past its archive. A server statement of a tier
    // banked after the archive was taken is the one exception: it is the party's
    // own clear stamp, and a trial filed off the guild payload alone has no bar
    // sample to be kept by. Only what is stamped since the archive stays, so a
    // stale copy that heard the statement keeps none of its archived readings.
    // An archive of another week is another week's trials, never a stale copy
    // of this one's: the same trial runs under the same key every week
    const newestSample = (tile) => tile?.samples?.[tile.samples.length - 1]?.t ?? 0;
    for (const cycle of provenance.history) {
        if (Number.isFinite(cycle?.weekStart) && cycle.weekStart !== baseWeek) continue;
        const newestOf = Number.isFinite(cycle?.cycleFrom) ? newestTileStamp : newestSample;
        for (const [key, archived] of Object.entries(cycle?.tiles || {})) {
            if (!tiles[key] || newestOf(tiles[key]) > newestOf(archived)) continue;
            const statedSince =
                !Number.isFinite(cycle?.cycleFrom) &&
                Number.isFinite(cycle?.archivedAt) &&
                Number.isFinite(tiles[key].serverTierAt) &&
                tiles[key].serverTierAt > cycle.archivedAt;
            const since = statedSince ? currentCyclePart(tiles[key], cycle.archivedAt) : null;
            if (since) tiles[key] = since;
            else delete tiles[key];
        }
    }

    return {
        weekStart: baseWeek,
        tiles,
        ...provenance,
        ...scheduledField(scheduled),
        ...mergedCycleStart(base, incoming),
    };
}

/**
 * How far before the moment of a clear its epoch is set. Samples from a device whose clock runs behind this one
 * by less than this are kept; a few minutes of cleared data may come back instead, which is the mild side.
 */
export const CLEAR_MARGIN_MS = 5 * 60_000;

/**
 * When a record was last cleared by the player.
 * @param {Object|null} record - A trial record
 * @returns {number} Client ms, 0 for a record no clear has touched
 */
export function trialClearedAt(record) {
    const at = Number(record?.clearedAt);
    return Number.isFinite(at) && at > 0 ? at : 0;
}

/**
 * A record without what a clear at `at` was asking to forget.
 *
 * Tiles stamped only at or before it go, and a tile with something newer keeps just its newer samples; archived
 * cycles and results archived at or before it go, and so do the cleared tiles of one archived later (a tab that
 * held them in memory), with the cycle itself once it is left empty. A tile with no stamp at all, or an archive with none, is kept:
 * nothing says it predates the clear, and losing what was recorded after one is the worse mistake.
 * @param {Object|null} record - A trial record
 * @param {number} at - The clear epoch, client ms
 * @returns {Object|null} The record with the cleared part dropped
 */
function dropClearedBy(record, at) {
    if (!record || !(at > 0)) return record;
    const tiles = dropClearedTiles(record.tiles, at);
    // An archive is judged by its newest observation, not by when it was filed: a later payload folds newer
    // statements into an earlier archive, and one filed after the clear can hold only cleared tiles
    const keepCycle = (cycle) => {
        const early = Number.isFinite(cycle?.archivedAt) && cycle.archivedAt <= at;
        const held = cycle?.tiles && typeof cycle.tiles === 'object' ? cycle.tiles : null;
        if (!held) return early ? null : cycle;
        const kept = dropClearedTiles(held, at);
        if (Object.keys(held).length && !Object.keys(kept).length) return null;
        const newer = Object.values(kept).some((tile) => tileStamps(tile).some((stamp) => stamp > at));
        return early && !newer ? null : { ...cycle, tiles: kept };
    };
    const keepResult = (result) => {
        const stamps = [result?.serverTierAt, result?.endProgressAt].filter(Number.isFinite);
        if (stamps.length) return stamps.some((stamp) => stamp > at);
        return !(Number.isFinite(result?.archivedAt) && result.archivedAt <= at);
    };
    return {
        ...record,
        tiles,
        history: Array.isArray(record.history) ? record.history.map(keepCycle).filter(Boolean) : record.history,
        trialResults: Array.isArray(record.trialResults) ? record.trialResults.filter(keepResult) : record.trialResults,
    };
}

/**
 * A record without what a clear at `at` removed, for a record held in memory.
 * @param {Object|null} record - A trial record
 * @param {number} at - The clear epoch, client ms; 0 returns the record as it is
 * @returns {Object|null} The record, filtered
 */
export function applyTrialClear(record, at) {
    return dropClearedBy(record, at);
}

/**
 * The clear epoch stored on a key, for a caller that holds a record in memory and must filter it.
 * @param {string|null} guildName - Guild name
 * @param {string|number|null} [characterId] - The viewing character, for the fallback key
 * @returns {Promise<number>} Client ms, 0 for none or an unreadable key
 */
export async function loadTrialClearedAt(guildName, characterId = null) {
    try {
        const probe = await storage.tryGet(guildTrialsStorageKey(guildName, characterId), STORE_NAME);
        return probe?.found ? trialClearedAt(probe.value) : 0;
    } catch (error) {
        console.error('[GuildTrialsStore] Failed to read the clear epoch:', error);
        return 0;
    }
}

/**
 * The tiles a clear at `at` leaves: those with something stamped after it, holding only their newer samples.
 * @param {Object|undefined} tiles - Tiles by key
 * @param {number} at - The clear epoch, client ms
 * @returns {Object} A new tiles object
 */
function dropClearedTiles(tiles, at) {
    const after = (stamp) => !Number.isFinite(stamp) || stamp > at;
    const kept = {};
    for (const [key, tile] of Object.entries(tiles || {})) {
        const stamps = tileStamps(tile);
        if (stamps.length && !stamps.some((stamp) => stamp > at)) continue;
        kept[key] = {
            ...tile,
            ...(Array.isArray(tile?.samples) ? { samples: tile.samples.filter((sample) => after(sample?.t)) } : {}),
            ...(Array.isArray(tile?.pointSamples)
                ? { pointSamples: tile.pointSamples.filter((sample) => after(sample?.t)) }
                : {}),
        };
    }
    return kept;
}

/**
 * An as-is write folded against what is stored when it lands: only the clear epoch is taken from the stored copy.
 * @param {*} stored - The stored value
 * @param {Object} held - The value being written
 * @returns {Object} The value, carrying and honoring a larger stored epoch
 */
function carryStoredClear(stored, held) {
    const at = trialClearedAt(stored);
    return at > trialClearedAt(held) ? { ...dropClearedBy(held, at), clearedAt: at } : held;
}

/**
 * A record whose new archive also holds the samples a stored copy has on the tiles it put away.
 *
 * The merge drops a live tile one side has archived when it holds nothing newer than the archived copy
 * (`mergeTrialRecordsCore`). An archive built before a pull lacks the other device's samples from inside the
 * archived cycle, so a merge of the pulled copy under it would drop the live tile with them and file them
 * nowhere. A tile the merge will drop is folded into the archived copy whole (samples, stamps, tier statements,
 * lists); one it keeps live gives the archived copy only its samples no newer than that copy, which is what the
 * merge's drop weighs. Only the archives the overwrite made: an entry the basis already held is left alone.
 * @param {Object} record - The overwrite's value
 * @param {*} stored - The stored copy it is about to be merged under
 * @param {Object|null} basis - What the overwrite was derived from
 * @returns {Object} The record, the same object when nothing was added
 */
function archiveStoredSamples(record, stored, basis) {
    const live = asObject(stored?.tiles);
    if (!Object.keys(live).length || !Array.isArray(record?.history)) return record;
    const held = new Set(Array.isArray(basis?.history) ? basis.history : []);
    const newestSample = (tile) => (tile?.samples || []).reduce((most, s) => Math.max(most, s?.t ?? 0), 0);
    const union = (mine, theirs, limit) => {
        const list = Array.isArray(mine) ? mine : [];
        const times = new Set(list.map((sample) => sample?.t));
        const extra = (Array.isArray(theirs) ? theirs : []).filter(
            (sample) => Number.isFinite(sample?.t) && !times.has(sample.t) && sample.t <= limit
        );
        if (!extra.length) return mine;
        return [...list, ...extra].sort((a, b) => a.t - b.t).slice(-MAX_SAMPLES);
    };
    let changed = false;
    const history = record.history.map((cycle) => {
        if (!cycle?.tiles || held.has(cycle)) return cycle;
        if (Number.isFinite(cycle.weekStart) && cycle.weekStart !== stored.weekStart) return cycle;
        const newestOf = Number.isFinite(cycle.cycleFrom) ? newestTileStamp : newestSample;
        let tiles = null;
        for (const [key, copy] of Object.entries(cycle.tiles)) {
            const theirs = live[key];
            if (!theirs) continue;
            const limit = newestOf(copy);
            if (!(newestOf(theirs) > limit)) {
                // The merge will drop this live tile whole: everything it states (stamps, tier statements, lists,
                // as well as samples) is folded into the archived copy, as the merge folds two copies of one tile
                const folded = mergeTrialRecordsCore(
                    { weekStart: 0, tiles: { [key]: copy } },
                    { weekStart: 0, tiles: { [key]: theirs } }
                ).tiles[key];
                if (!folded || canonicalText(folded) === canonicalText(copy)) continue;
                tiles = tiles || { ...cycle.tiles };
                tiles[key] = folded;
                continue;
            }
            // The live tile stays (it has something newer): only what it sampled inside the archived cycle is filed
            const samples = union(copy?.samples, theirs.samples, limit);
            const pointSamples = union(copy?.pointSamples, theirs.pointSamples, limit);
            if (samples === copy?.samples && pointSamples === copy?.pointSamples) continue;
            tiles = tiles || { ...cycle.tiles };
            tiles[key] = {
                ...copy,
                ...(samples ? { samples } : {}),
                ...(pointSamples ? { pointSamples } : {}),
            };
        }
        if (!tiles) return cycle;
        changed = true;
        return { ...cycle, tiles };
    });
    return changed ? { ...record, history } : record;
}

/**
 * A value as canonical text: object keys sorted, array members sorted by their own text, `undefined` left out. Two
 * records that state the same thing in another order read the same.
 * @param {*} value - Any JSON-shaped value
 * @returns {string} The text
 */
function canonicalText(value) {
    if (Array.isArray(value)) return `[${value.map(canonicalText).sort().join(',')}]`;
    if (value && typeof value === 'object') {
        const fields = Object.keys(value)
            .filter((key) => value[key] !== undefined)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${canonicalText(value[key])}`);
        return `{${fields.join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

/**
 * Whether a stored trial record holds nothing a record in hand lacks.
 *
 * What an `overwrite` save asks before it writes as-is: its value is the basis with some tiles put away, and only
 * what the basis held may be lost. The merge is the check, so every field it folds counts by construction (a
 * sample, a stamp, a tier statement, a list, a result): the stored copy adds nothing when folding it under the
 * basis changes nothing. Both sides are first put through the merge on their own, so a field the merge only
 * normalizes is not read as a difference, and the stored copy's clear is applied to the basis as the merge would.
 * Errs toward "no": a "no" costs only a merge (an archive left to the next pass), where a wrong "yes" writes over
 * another device's data.
 * @param {Object|null} basis - What the overwrite was derived from
 * @param {*} stored - The stored copy
 * @returns {boolean} True when writing as-is loses nothing the basis did not hold
 */
export function trialRecordAbsorbs(basis, stored) {
    if (!stored || typeof stored !== 'object') return true;
    if (!basis || typeof basis !== 'object') return false;
    const own = { ...basis };
    delete own.clearedAt;
    let reference = mergeTrialRecords(own, own);
    const at = trialClearedAt(stored);
    if (at > 0) reference = mergeTrialRecords({ ...reference, clearedAt: at }, reference);
    const settled = (record) => mergeTrialRecords(record, record);
    return canonicalText(settled(mergeTrialRecords(stored, reference))) === canonicalText(settled(reference));
}

/**
 * Fold two trial records, honoring a clear either side holds.
 *
 * A clear is a `clearedAt` epoch on the record, unioned as a max, and everything stamped at or before it is dropped
 * from both sides before the union (see {@link dropClearedBy}), so a copy written before the clear cannot bring it
 * back and a sample recorded after the clear is untouched. The epoch rides on the result. A record no clear has
 * touched folds exactly as before, with no field added. A build that does not know the epoch keeps the data it
 * holds and drops the field: the clear is undone there, never widened.
 *
 * @param {Object|null} base - The stored record
 * @param {Object|null} incoming - The record in hand
 * @returns {Object} One record
 */
export function mergeTrialRecords(base, incoming) {
    const at = Math.max(trialClearedAt(base), trialClearedAt(incoming));
    if (!at) return mergeTrialRecordsCore(base, incoming);
    const merged = mergeTrialRecordsCore(dropClearedBy(base, at), dropClearedBy(incoming, at));
    return { ...merged, clearedAt: at };
}

/*
 * Registered so a cross-device sync PULL combines this record instead of
 * overwriting it. Registration runs at import time, which is long before the
 * earliest pull (the staggered startup pull, 20s+ after load), so the registry
 * is complete by the time sync consults it. See utils/sync-merge-registry.js.
 */
registerSyncMerge({
    store: STORE_NAME,
    // `guildTrials_<guild>` and its per-character fallbacks, but NOT the
    // sibling keys built without the underscore (`guildTrialsRoster` and
    // friends), which are caches rather than history
    prefix: `${KEY_PREFIX}_`,
    merge: mergeTrialRecords,
    label: 'Guild trial records',
    // Every save re-reads storage and folds it under memory (`probeMergeWrite`, again inside the write's own
    // transaction), and the panel folds a pulled copy into memory (`GuildTrials._adoptPulledRecord`). Latching
    // the key instead refused every trial save in the tab until a reload, losing its samples meanwhile. The
    // `overwrite` saves (heal, cycle archive) land as-is only over a stored copy their basis holds, checked again
    // as the write lands, so one held through a pull merges rather than writes over it (#1234).
    liveSafe: true,
});

/*
 * The shared bucket an older build wrote, which `purgeLegacyTrialRecord` deletes on every start. Absence is not a
 * deletion to sync: the gist kept the key an old build uploaded, every pull wrote it back, and the next start
 * purged it again. Retired by exact key (not by prefix: a guild named "defaultGuild" is a real record), so it is
 * left out of an upload and a download alike; a guild literally named "default" shares the key and is purged
 * locally anyway.
 */
registerSyncRetention({
    store: STORE_NAME,
    prefix: `${KEY_PREFIX}_default`,
    parse: () => null,
    supersededBy: (key) => key === `${KEY_PREFIX}_default`,
});

/**
 * Read a guild's record, archiving one from a previous week into this week's history.
 *
 * "Absent" and "unreadable" are different answers. No record, or last week's,
 * is a fresh week and says so; a read that could not be made (the connection
 * dropped, the transaction failed) is `null`, and the caller keeps whatever it
 * holds in memory rather than starting the week over — a fresh record taken
 * for the truth and then written back is how a week of samples used to vanish.
 * @param {string|null} guildName - Guild name
 * @param {number} [now] - Clock, in ms
 * @param {string|number|null} [characterId] - The viewing character, for the fallback key
 * @returns {Promise<Object|null>} The record, a fresh one when absent, or null when the read cannot be trusted
 */
export async function loadTrialRecord(guildName, now = Date.now(), characterId = null, { guildId = null } = {}) {
    const weekStart = trialWeekStart(now);
    const fresh = () => emptyRecord(weekStart, { guildId, guildName });

    try {
        const probe = await storage.tryGet(guildTrialsStorageKey(guildName, characterId), STORE_NAME);
        if (probe === null) {
            console.warn('[GuildTrialsStore] The trial record could not be read; keeping the in-memory copy');
            return null;
        }
        const stored = probe.found ? probe.value : null;
        if (!stored || typeof stored !== 'object') return fresh();
        // What a clear removed is not shown, whatever else has been written since. The stamp itself stays on the
        // stored copy: a record in memory that carried it would impose it on another key it is folded into
        const record = dropClearedBy(stored, trialClearedAt(stored));

        // A record that names another guild cannot be this guild's, whatever key
        // it was filed under — which is exactly how the reported one survived
        if (recordProvenance(record, { guildId, guildName }) === 'foreign') {
            console.warn('[GuildTrialsStore] Discarding a trial record belonging to another guild');
            return fresh();
        }

        // A record from a previous week is last week's ladder, not this one's —
        // but it is last week's result, and goes into the history on the way
        // (see `rollRecordToWeek` below). One with no week, or a later one, is
        // nothing this week can use
        if (!Number.isFinite(record.weekStart) || record.weekStart > weekStart) return fresh();

        // Self-heal on the way in. What is already stored was written by an
        // older build with a looser card filter, and a filter fixed today does
        // nothing about a notice board that is already on disk being sampled,
        // exported and paid out every week from now on
        const cleaned = purgeJunkTiles({
            weekStart: record.weekStart,
            tiles: record.tiles || {},
            history: Array.isArray(record.history) ? record.history : [],
            trialResults: Array.isArray(record.trialResults) ? record.trialResults : [],
            ...cycleTrialsField(Array.isArray(record.cycleTrials) ? record.cycleTrials : []),
            ...scheduledField(record.scheduled),
            guildId: record.guildId ?? guildId,
            guildName: record.guildName ?? guildName,
            ...cycleStartField(record.cycleStart, record.cycleStartAt),
        });

        // The other half of the way in: a record written before the personal
        // figures were split by character carries them at the top level, and
        // they are almost certainly this reader's — nobody else has opened the
        // tab in this build. Handing them to the first character to read them
        // keeps the forecast it has been building all hour; leaving them shared
        // is the bug. A character that already has its own slot inherits
        // nothing, so the second alt through does not take the first one's.
        const adopted = adoptPersonalStats(cleaned.record, characterId);

        if (cleaned.purged.length || adopted.changed) {
            if (cleaned.purged.length) {
                console.warn(
                    '[GuildTrialsStore] Dropping stored tiles that are not trials:',
                    cleaned.purged.join(', ')
                );
            }
            // As-is: the record was read a moment ago, and the heal is meant to
            // lose tiles a merge would bring straight back. Only against that read, though: a copy a sync pull
            // stores before the write lands is merged, with the same heal run over the result
            await saveTrialRecord(guildName, adopted.record, characterId, {
                guildId,
                overwrite: true,
                basis: stored,
                scrub: (merged) => adoptPersonalStats(purgeJunkTiles(merged).record, characterId).record,
            });
        }
        // Not written here: the next save merges the stored copy, which rolls it the same way
        // The results are brought up to date with the archive on the way in, so a
        // record written before they existed shows its archived weeks at once
        return withTrialResults(rollRecordToWeek(adopted.record, weekStart, { guildId, guildName }));
    } catch (error) {
        console.error('[GuildTrialsStore] Failed to load trial samples:', error);
        return null;
    }
}

/**
 * One save at a time per key, in order. Two interleaved read-merge-writes to
 * the same key could each miss what the other merged in.
 * @type {Map<string, Promise<boolean>>}
 */
const saveChains = new Map();

/**
 * Re-read a key, fold what is stored under the value in hand, and write.
 *
 * The write is refused when the read cannot be trusted — a blind write from a
 * copy that may be missing everything is precisely the accident this exists to
 * prevent — and the caller's next save retries. The probe is a single key read,
 * which is what makes it cheap enough for the five-second sampler.
 * @param {string} key - Storage key
 * @param {*} value - The in-memory value
 * @param {function(*, *): *} merge - `(stored, memory) → merged`, memory winning
 * @param {Object} [options]
 * @param {boolean} [options.overwrite=false] - Write as-is; for intentional losses only
 * @param {function(*, *): *} [options.overwriteFold] - `(stored, value) → next` for an as-is write: run on the
 *   probe and again as the write lands, so what is stored then decides (see `saveTrialRecord`)
 * @returns {Promise<boolean>} Whether the write was queued
 */
function probeMergeWrite(key, value, merge, { overwrite = false, overwriteFold = null } = {}) {
    const run = async () => {
        try {
            let toWrite = value;
            if (overwrite && overwriteFold) {
                const probe = await storage.tryGet(key, STORE_NAME);
                if (probe?.found) toWrite = overwriteFold(probe.value, value);
            }
            if (!overwrite) {
                const probe = await storage.tryGet(key, STORE_NAME);
                if (probe === null) {
                    console.warn(`[GuildTrialsStore] ${key} not saved: storage could not be read first`);
                    return false;
                }
                if (probe.found && probe.value && typeof probe.value === 'object') {
                    toWrite = merge(probe.value, value);
                }
            }
            // The write is debounced, and the probe above is only as fresh as the moment it ran: a sync pull can
            // store a copy in the seconds before this lands. The fold is run again inside the transaction that
            // lands it, so that copy is merged rather than written over. An overwrite's fold decides again there:
            // a pull applied while it was debounced (one held through the pull lands as the pull ends) is in
            // what it is handed.
            await storage.set(
                key,
                toWrite,
                STORE_NAME,
                false,
                overwrite
                    ? overwriteFold
                        ? { fold: overwriteFold }
                        : {}
                    : {
                          fold: (stored, held) => (stored && typeof stored === 'object' ? merge(stored, held) : held),
                      }
            );
            return true;
        } catch (error) {
            console.error(`[GuildTrialsStore] Failed to save ${key}:`, error);
            return false;
        }
    };
    const chain = (saveChains.get(key) || Promise.resolve()).then(run, run);
    saveChains.set(key, chain);
    return chain;
}

/**
 * Delete the legacy shared record.
 *
 * `guildTrials_default` was one bucket for every character in the tab, which is
 * the bug two of these fixes exist for. Nothing writes to it any more; this
 * removes what is left so it cannot be adopted onto a guild's key by an older
 * build's leftovers.
 *
 * @returns {Promise<boolean>} True when the key was removed or already absent
 */
export async function purgeLegacyTrialRecord() {
    try {
        await storage.delete(`${KEY_PREFIX}_default`, STORE_NAME);
        return true;
    } catch (error) {
        console.error('[GuildTrialsStore] Failed to purge the legacy trial record:', error);
        return false;
    }
}

/**
 * How a stored tile is shown not to be a trial.
 *
 * The rules the scrape now applies at read time, applied again to what is
 * already written down. A guild's **notice board** became a tile on a live
 * client — key
 * `skilling::[braille art]\nWelcome to Creamland!\n\nJOIN DISCORD: …`, 987
 * characters of it — because two Discord channel ids in the text have exactly
 * the shape of a progress bar:
 *
 * ```
 * https://discord.com/channels/1234500000000000001/1525000000000000321
 * ```
 *
 * It was then sampled every five seconds, the Overview tab's guild statistics
 * were attached to it as the player's own action stats, and it was live enough
 * to start the recorder — the session in that export reads `startedBy:
 * "tab-reading"`. None of that is fixed by a filter that only runs on new cards.
 *
 * @param {Object} tile - A stored tile
 * @param {string} key - The key it is filed under
 * @returns {boolean} True when it must not be kept
 */
export function isJunkTile(tile, key = '') {
    const name = String(tile?.name ?? '');
    if (!isTrialName(name)) return true;
    // The key is derived from the name, so a key the name would not produce is a
    // record written before the name was checked at all
    if (/[\r\n]/.test(String(key)) || String(key).length > MAX_TRIAL_NAME_CHARS + 16) return true;

    return (tile?.samples || []).some((sample) =>
        (sample?.readings || []).some((reading) => !isPlausibleReading(reading?.current, reading?.max))
    );
}

/**
 * Drop stored tiles that are not trials, and say which went.
 *
 * The same one-time, self-healing shape the monster-loadout purge uses: the
 * record comes back untouched — the same object — when there is nothing to
 * purge, so a caller can tell whether a write is needed.
 *
 * `history` is cleaned too. An archived cycle carrying a notice board is an
 * export full of it and a payout computed from it, a week after the fact.
 *
 * @param {Object|null} record - A stored record
 * @returns {{record: Object|null, purged: string[]}} The clean record and what left
 */
export function purgeJunkTiles(record) {
    if (!record || typeof record !== 'object') return { record, purged: [] };

    const purged = [];
    const clean = (tiles) => {
        const kept = {};
        for (const [key, tile] of Object.entries(tiles || {})) {
            if (isJunkTile(tile, key)) {
                // One short line of it, so a log line stays a log line
                purged.push(
                    `${String(tile?.name ?? key)
                        .slice(0, 40)
                        .replace(/\s+/g, ' ')}…`
                );
                continue;
            }
            kept[key] = tile;
        }
        return kept;
    };

    const tiles = clean(record.tiles);
    const history = Array.isArray(record.history)
        ? record.history.map((cycle) => (cycle?.tiles ? { ...cycle, tiles: clean(cycle.tiles) } : cycle))
        : record.history;

    if (!purged.length) return { record, purged };
    return { record: { ...record, tiles, history }, purged };
}

/**
 * Delete every trial record and session this script has stored.
 *
 * The escape hatch. Everything above heals itself on the next render, and this
 * is here for the case where it does not — one call, no arguments, and the
 * feature rebuilds from the panel within a sampler tick.
 *
 * Only the trial keys: `guildHistory` is shared with the guild XP history, which
 * is months of data and nothing to do with trials.
 *
 * @param {number} [now] - The moment of the clear, client ms
 * @returns {Promise<{removed: string[]}>} Which keys went
 */
export async function clearTrialStorage(now = Date.now()) {
    // Back-dated: a clock running ahead of another device's would otherwise drop what that device records next
    const clearedAt = now - CLEAR_MARGIN_MS;
    const removed = [];
    try {
        const keys = await storage.getAllKeys(STORE_NAME);
        for (const key of keys || []) {
            const name = String(key);
            if (!name.startsWith(KEY_PREFIX) && !name.startsWith('guildTrialSession')) continue;
            // A guild's record is cleared by a stamp rather than deleted: the records sync as a union, so a bare
            // deletion is written back by the next pull and never reaches another device. The stub keeps who it
            // belongs to and nothing else; every reader sees a record with no week as an empty one
            if (name.startsWith(`${KEY_PREFIX}_`) && name !== `${KEY_PREFIX}_default`) {
                const held = await storage.get(name, STORE_NAME, null);
                await storage.set(
                    name,
                    {
                        weekStart: null,
                        tiles: {},
                        guildId: held?.guildId ?? null,
                        guildName: held?.guildName ?? null,
                        history: [],
                        trialResults: [],
                        clearedAt: Math.max(clearedAt, trialClearedAt(held)),
                    },
                    STORE_NAME,
                    true
                );
                removed.push(name);
                continue;
            }
            await storage.delete(name, STORE_NAME);
            removed.push(name);
        }
    } catch (error) {
        console.error('[GuildTrialsStore] Failed to clear trial storage:', error);
    }
    return { removed };
}

/**
 * What an ordinary save writes, and how it folds the stored copy under it.
 * @param {string|null} guildName - Guild name
 * @param {Object} record - The record
 * @param {Object} [options]
 * @param {string|null} [options.guildId] - The guild's id
 * @param {function(Object): Object} [options.scrub] - Applied to every merged record
 * @returns {{stamped: Object, isForeign: function(Object): boolean, fold: function(Object, Object): Object}}
 */
function trialRecordWrite(guildName, record, { guildId = null, scrub = null } = {}) {
    // Stamped on the way out, so the next session can tell whose it is
    // …with its results folded from its archive, so an as-is write carries them too
    // Memory's own epoch never counts: it can have come from another key, and only the stored copy's applies
    const withoutClear = { ...withTrialResults(record) };
    delete withoutClear.clearedAt;
    const stamped = {
        ...withoutClear,
        guildId: record?.guildId ?? guildId ?? null,
        guildName: record?.guildName ?? guildName ?? null,
    };
    // A stored copy naming another guild is not folded in, as a load
    // discards it: merged under this record, its archive and results
    // would be filed as this guild's weeks
    const isForeign = (stored) =>
        recordProvenance(stored, { guildId: stamped.guildId, guildName: stamped.guildName }) === 'foreign';
    const fold = (stored, memory) => {
        const foreign = isForeign(stored);
        // The merge is a union, so anything retired in memory would come
        // straight back from the stored copy without this
        const unioned = foreign ? mergeTrialRecords(memory, null) : mergeTrialRecords(stored, memory);
        const merged = typeof scrub === 'function' ? scrub(unioned) : unioned;
        return {
            ...merged,
            guildId: merged.guildId ?? stamped.guildId,
            guildName: merged.guildName ?? stamped.guildName,
        };
    };
    return { stamped, isForeign, fold };
}

/**
 * Write a guild's record as the page closes: the ordinary save's fold, in one read-merge-write transaction that is
 * opened before this returns, so a `storage.onBeforeTeardown` listener can call it and still land. Nothing is
 * awaited first, unlike {@link saveTrialRecord}, whose read happens on a later task the closing page never runs.
 * @param {string|null} guildName - Guild name
 * @param {Object} record - The record
 * @param {string|number|null} [characterId] - The viewing character, for the fallback key
 * @param {Object} [options]
 * @param {string|null} [options.guildId] - The guild's id
 * @param {function(Object): Object} [options.scrub] - Applied to the merged record before it is written
 * @returns {Promise<Object|null>|null} What `storage.update` answers; null when it cannot be asked
 */
export function saveTrialRecordBeforeTeardown(
    guildName,
    record,
    characterId = null,
    { guildId = null, scrub = null } = {}
) {
    if (!record || typeof storage.update !== 'function') return null;
    const { stamped, fold } = trialRecordWrite(guildName, record, { guildId, scrub });
    return storage.update(
        guildTrialsStorageKey(guildName, characterId),
        (stored) => (stored && typeof stored === 'object' ? fold(stored, stamped) : stamped),
        STORE_NAME
    );
}

/**
 * Write a guild's record.
 *
 * What is stored is re-read and folded under the record in hand first
 * ({@link mergeTrialRecords}: samples unioned, the fresher tile's identity
 * standing), so samples another tab took, or that were written before a read
 * failed, survive; and the write is refused outright when storage cannot be
 * read. Writes to one key run in order.
 * @param {string|null} guildName - Guild name
 * @param {Object} record - The record
 * @param {string|number|null} [characterId] - The viewing character, for the fallback key
 * @param {Object} [options]
 * @param {boolean} [options.overwrite=false] - Write the record as-is. For the
 *   one write that is meant to lose tiles: archiving a finished cycle.
 * @param {Object|null} [options.basis] - For an overwrite, the record it was derived from (memory before the
 *   archive, or the copy a load just read). The write lands as-is only while what is stored holds nothing the
 *   basis lacks ({@link trialRecordAbsorbs}); a stored copy with more (a sync pull applied in between, with another
 *   device's samples, archive or results) is folded like an ordinary save instead, and the archive is left to the
 *   next pass. Without one the write is as-is, carrying only the stored clear.
 * @param {function(Object): Object} [options.scrub] - Applied to every merged record before it is written
 * @returns {Promise<boolean>} True when the write was queued
 */
export async function saveTrialRecord(
    guildName,
    record,
    characterId = null,
    { guildId = null, overwrite = false, scrub = null, basis = null } = {}
) {
    const { stamped, isForeign, fold } = trialRecordWrite(guildName, record, { guildId, scrub });
    // An as-is write may lose tiles, never a clear: the stored epoch is carried onto it, and what it clears is left
    // out. Nor another device's data: a stored copy the basis does not hold is merged, never written over. A fold
    // that throws writes its value as given, which is that loss, so a failure here merges, or keeps what is stored.
    // The merge drops a live tile its archive covers, so what the stored copy sampled inside the archived cycle
    // goes into the new archive first
    const overwriteFold = (stored, held) => {
        if (!stored || typeof stored !== 'object') return held;
        try {
            if (basis && !trialRecordAbsorbs(basis, stored)) {
                // Never another guild's tiles: the same guard as `fold`, before anything is filed in this archive
                return fold(stored, isForeign(stored) ? held : archiveStoredSamples(held, stored, basis));
            }
            return carryStoredClear(stored, held);
        } catch (error) {
            console.error('[GuildTrialsStore] Checking an as-is write against the stored copy failed:', error);
            try {
                return fold(stored, held);
            } catch {
                return stored;
            }
        }
    };
    return probeMergeWrite(guildTrialsStorageKey(guildName, characterId), stamped, fold, {
        overwrite,
        overwriteFold,
    });
}

// Defined beside the history's percent, which skips the same readings; kept exported from here for its callers
export { isPartialWaveReading };

/**
 * Drop the untagged and partial tier observations of multi-monster combat waves.
 *
 * Before readings said what they summed, a two-Badger wave's 971,520 was read
 * against a one-Badger base and filed as T12 — and the bad observation fed the
 * growth fit the damage rate's multi-tier check is built on, long after the
 * tier itself was fixed. On a multi-monster wave an untagged observation cannot
 * be told from that, so it goes; single-boss and skilling records are untouched.
 *
 * @param {Object|null} record - A trial record
 * @param {Function} waveCountOf - `(name) => number|null`, the wave's monster count from the game data
 * @returns {Object|null} The record, the same object when nothing was dropped
 */
export function scrubWaveObservations(record, waveCountOf) {
    if (!record?.tiles || typeof waveCountOf !== 'function') return record;
    const countOf = (tile) => {
        const count = Number(waveCountOf(tile.name));
        return Number.isFinite(count) && count > 0 ? count : null;
    };
    // A tagged partial observation says it is one itself, whatever the game
    // data has or has not said about its wave yet
    let changed = false;
    const tiles = {};
    for (const [key, tile] of Object.entries(record.tiles)) {
        if (tile?.kind !== 'combat' || !Array.isArray(tile.tiers)) {
            tiles[key] = tile;
            continue;
        }
        const count = countOf(tile);
        if (!(count > 1) && !tile.tiers.some((entry) => isPartialWaveReading(entry))) {
            tiles[key] = tile;
            continue;
        }
        const tiers = tile.tiers.filter(
            (entry) => typeof entry?.source === 'string' && !isPartialWaveReading(entry, count)
        );
        if (tiers.length === tile.tiers.length) {
            tiles[key] = tile;
            continue;
        }
        changed = true;
        tiles[key] = { ...tile, tiers };
    }
    return changed ? { ...record, tiles } : record;
}

// ─── Learned work bases ─────────────────────────────────────────────────────

/**
 * The key the learned per-skill work bases live under.
 *
 * Deliberately **not** scoped by guild or character, unlike the trial records
 * above, and the exception is earned rather than an oversight: a skill's base
 * work is a property of the game's ladder, not of anyone's guild. The crafting
 * base of 40,000 is confirmed across two different guilds — 49,920 with 4
 * participants at T3 in one, 88,920 with 17 at T10 in another, both exactly
 * `40,000 × (1 + 0.1 × (tier − 1)) × (1 + 0.01 × participants)` — so a base
 * learned watching one guild's trial is precisely what identifies the tier in
 * the next guild's. Scoping it would relearn a constant per guild and leave a
 * mid-trial join blind in every guild the player had not taught it in yet.
 *
 * Still under the `guildTrials` prefix, so {@link clearTrialStorage} — the
 * escape hatch — takes it with everything else.
 */
const WORK_BASES_KEY = `${KEY_PREFIX}WorkBases`;

/**
 * The learned first-tier work per skill.
 * @returns {Promise<Object<string, {baseWork: number, tier: number, target: number,
 *   participants: number, learnedAt: number}>>} Skill key (`crafting`) → what was learned
 */
export async function loadWorkBases() {
    try {
        const held = await storage.get(WORK_BASES_KEY, STORE_NAME, null);
        return held && typeof held === 'object' && !Array.isArray(held) ? held : {};
    } catch (error) {
        console.error('[GuildTrialsStore] Failed to load the learned work bases:', error);
        return {};
    }
}

/**
 * Write the learned work bases down.
 *
 * A base another tab learned is kept, so dropping one from memory alone never
 * removes it from storage — the merge would put it straight back. `keep` is
 * the way to retire entries: it is asked of every entry of the merged map,
 * stored and held alike, inside the same fold that lands the write.
 *
 * @param {Object} bases - The map {@link loadWorkBases} returns
 * @param {Object} [options] - Options
 * @param {Function} [options.keep] - `(key, entry) => boolean`; an entry it refuses is dropped
 * @returns {Promise<boolean>} True when the write was queued
 */
export async function saveWorkBases(bases, { keep = null } = {}) {
    // Stored under memory, per skill: a base another tab learned is kept
    return probeMergeWrite(WORK_BASES_KEY, bases || {}, (stored, memory) => {
        const merged = { ...stored, ...memory };
        if (typeof keep !== 'function') return merged;
        return Object.fromEntries(Object.entries(merged).filter(([key, entry]) => keep(key, entry)));
    });
}

// ─── The spectated fight's roster ───────────────────────────────────────────

/**
 * The key the last-seen trial fight roster lives under.
 *
 * `new_guild_battle` states the party in slot order — the join every
 * spectated tick's `pMap` indexes into — and it fires once per tier and never
 * again. A page refresh mid-tier therefore lost every name until the next
 * tier began: "Player 2" and "Player 3" on a leaderboard whose names had been
 * on the wire minutes earlier. The roster is written down with the battle id
 * it belongs to, and a refreshed session adopts it back the moment the stream
 * shows the same battle id — the id is the guard, so another fight's roster
 * can never be borrowed.
 *
 * One key per guild AND character ({@link trialRosterStorageKey}): two alts in one guild used to share the
 * single `guildTrialsRoster` key, and whichever wrote last replaced the other's roster.
 *
 * Under the `guildTrials` prefix, so {@link clearTrialStorage} takes it too.
 */
const ROSTER_KEY = `${KEY_PREFIX}Roster`;

/**
 * Storage key for a character's last-seen trial fight roster in a guild.
 *
 * `guildTrialsRoster_<guild>__<characterId>`, or `guildTrialsRoster_char_<characterId>` before the guild's name is
 * known. With no character id it is the shared key builds before this one used ({@link ROSTER_KEY}).
 *
 * @param {string|null} guildName - Guild name, or null before it is known
 * @param {string|number|null} [characterId] - The character the roster was written by
 * @returns {string} Storage key
 */
export function trialRosterStorageKey(guildName, characterId = null) {
    const hasCharacter = characterId !== null && characterId !== undefined && characterId !== '';
    if (!hasCharacter) return ROSTER_KEY;
    return guildName ? `${ROSTER_KEY}_${guildName}__${characterId}` : `${ROSTER_KEY}_char_${characterId}`;
}

/**
 * Whether a roster read from a key that is not the character's own may be taken as theirs: written by this
 * character (`ownerId`, which must be recorded), in this guild where both sides know it.
 * @param {Object|null} held - The stored entry
 * @param {string|null} guildName - The reading character's guild
 * @param {string|number|null} characterId - The reading character
 * @returns {boolean} True when it is provably this character's
 */
function rosterIsOwnedBy(held, guildName, characterId) {
    if (!held || typeof held !== 'object' || !held.roster || typeof held.roster !== 'object') return false;
    if (held.ownerId === null || held.ownerId === undefined || held.ownerId === '') return false;
    if (String(held.ownerId) !== String(characterId)) return false;
    const heldGuild = held.guildName ?? null;
    return !heldGuild || !guildName || heldGuild === guildName;
}

/**
 * The last trial fight roster this character wrote down in this guild.
 *
 * A character with nothing under its own key yet is answered from the key it wrote before the guild's name was
 * known (`_char_<id>`), then from the shared key of builds before rosters were kept per character, each only when
 * the entry names this character as its writer and no other guild. An entry taken that way is written under the
 * character's own key (folded under anything that landed there meanwhile); the shared key is left as it is for
 * an older build.
 *
 * @param {string|null} [guildName] - The reading character's guild, or null before it is known
 * @param {string|number|null} [characterId] - The reading character
 * @returns {Promise<{battleId: *, roster: Object, at: number}|null>} The entry, or null
 */
export async function loadTrialRoster(guildName = null, characterId = null) {
    try {
        const ownKey = trialRosterStorageKey(guildName, characterId);
        const held = await storage.get(ownKey, STORE_NAME, null);
        if (held && typeof held === 'object') {
            return held.roster && typeof held.roster === 'object' ? held : null;
        }
        if (ownKey === ROSTER_KEY) return null;
        const fallbacks = [];
        if (guildName) fallbacks.push(trialRosterStorageKey(null, characterId));
        fallbacks.push(ROSTER_KEY);
        for (const key of fallbacks) {
            const older = await storage.get(key, STORE_NAME, null);
            if (!rosterIsOwnedBy(older, guildName, characterId)) continue;
            // Under the character's own key from now on; what landed there since the read stands
            probeMergeWrite(ownKey, older, (stored, memory) =>
                stored && stored.roster && typeof stored.roster === 'object' ? stored : memory
            ).catch(() => {});
            return older;
        }
        return null;
    } catch (error) {
        console.error('[GuildTrialsStore] Failed to load the trial roster:', error);
        return null;
    }
}

/**
 * Write a trial fight's roster down, keyed to its battle, under the key of the guild and character it names.
 * @param {{battleId: *, roster: Object, at: number, ownerId?: *, guildName?: string|null}} entry - The roster and
 *   whose fight it is
 * @returns {Promise<boolean>} True when the write was queued
 */
export async function saveTrialRoster(entry) {
    // The roster in hand is the fight on screen; the stored one only fills
    // fields it does not state. Refused, not written blind, when storage
    // cannot be read
    const key = trialRosterStorageKey(entry?.guildName ?? null, entry?.ownerId ?? null);
    return probeMergeWrite(key, entry, (stored, memory) => ({ ...stored, ...memory }));
}

// ─── Measured-vs-reported trial stats ───────────────────────────────────────

/**
 * Base of the key the week's measured-vs-game-reported comparison is kept under.
 *
 * Under the `guildTrials` prefix, so {@link clearTrialStorage} takes it too, and
 * week-guarded on the way in exactly as {@link loadTrialRecord} is: a blob from a
 * previous week is last week's trial, and the comparison resets with the ladder.
 * The unscoped key this base once was is no longer read.
 */
const STATS_KEY = `${KEY_PREFIX}Stats`;

/**
 * Storage key for a guild's measured-vs-reported trial stats.
 *
 * Scoped exactly as {@link guildTrialsStorageKey} is, and for the same reason:
 * the blob names members and feeds the attendance ledger and the accuracy card,
 * so one guild's trial must never be read back by an alt in another guild.
 *
 * @param {string|null} guildName - Guild name, or null before it is known
 * @param {string|number|null} [characterId] - The viewing character, for the fallback key
 * @returns {string} Storage key
 */
export function trialStatsStorageKey(guildName, characterId = null) {
    if (guildName) return `${STATS_KEY}_${guildName}`;
    return characterId === null || characterId === undefined
        ? `${STATS_KEY}_default`
        : `${STATS_KEY}_char_${characterId}`;
}

/**
 * How far apart two fights may start and still be one cycle's: a trial's hour
 * plus a quarter. The same span the ledger groups fights into cycles by.
 */
const STATS_CYCLE_SPAN_MS = TRIAL_ACTIVE_MS + 15 * 60_000;

/** Earlier cycles' comparisons kept beside the current one, on the test server */
const MAX_EARLIER_STATS_CYCLES = MAX_ARCHIVED_CYCLES;

/**
 * The cycle a stats read or write is for, where cycles are kept apart at all.
 *
 * Live runs one cycle a week, so its blob is the week's and a cycle means
 * nothing: null there, whatever was passed, and every key and shape stays as
 * it always was. The test server runs several, and a later cycle's pair for
 * the same encounter overwrote the earlier one's.
 *
 * @param {*} cycleAt - The caller's cycle anchor
 * @returns {number|null} Client ms, or null
 */
function statsCycle(cycleAt) {
    return isTestServer() && Number.isFinite(cycleAt) ? cycleAt : null;
}

/**
 * The cycle a stored blob holds: its stamp, or for a blob written before there
 * was one, its newest entry's arrival.
 * @param {Object|null} blob - A stored blob
 * @returns {number|null} Client ms, or null
 */
function storedStatsCycle(blob) {
    if (Number.isFinite(blob?.cycleAt)) return blob.cycleAt;
    const arrivals = Object.values(blob?.trials || {})
        .map((entry) => entry?.at)
        .filter(Number.isFinite);
    return arrivals.length ? Math.max(...arrivals) : null;
}

/**
 * Whether a stored blob is another cycle's than `cycle`.
 * @param {Object|null} blob - A stored blob
 * @param {number|null} cycle - From {@link statsCycle}
 * @returns {boolean} True only when both are known and further apart than a cycle
 */
function otherStatsCycle(blob, cycle) {
    const held = storedStatsCycle(blob);
    return Number.isFinite(cycle) && Number.isFinite(held) && Math.abs(cycle - held) > STATS_CYCLE_SPAN_MS;
}

/**
 * Read the week's saved measured-vs-reported trial stats.
 *
 * With `scope.cycleAt` on the test server, a blob holding another cycle's
 * comparisons reads as fresh: `trials` is always one cycle's.
 *
 * @param {number} [now=Date.now()] - Clock, in ms
 * @param {Object} [scope] - Whose stats
 * @param {string|null} [scope.guildName] - Guild name, or null before it is known
 * @param {string|number|null} [scope.characterId] - The viewing character, for the fallback key
 * @param {number|null} [scope.cycleAt] - The cycle wanted: its fight's start, client ms. Ignored on live
 * @returns {Promise<{weekStart: number, trials: Object, cycleAt?: number, unreconciled?: Object}>} The blob, or a
 *   fresh one. `unreconciled` is there only when the blob holds an ended fight still waiting for the game's totals
 */
export async function loadTrialStats(now = Date.now(), { guildName = null, characterId = null, cycleAt = null } = {}) {
    const weekStart = trialWeekStart(now);
    const cycle = statsCycle(cycleAt);
    const fresh = cycle === null ? { weekStart, trials: {} } : { weekStart, trials: {}, cycleAt: cycle };
    try {
        const held = await storage.get(trialStatsStorageKey(guildName, characterId), STORE_NAME, null);
        if (!held || typeof held !== 'object' || held.weekStart !== weekStart) return fresh;
        if (otherStatsCycle(held, cycle)) return fresh;
        const trials = held.trials && typeof held.trials === 'object' ? held.trials : {};
        const waiting = held.unreconciled && Object.keys(held.unreconciled).length ? held.unreconciled : null;
        return {
            weekStart,
            trials,
            ...(cycle === null ? {} : { cycleAt: storedStatsCycle(held) ?? cycle }),
            ...(waiting ? { unreconciled: waiting } : {}),
        };
    } catch (error) {
        console.error('[GuildTrialsStore] Failed to load trial stats:', error);
        return fresh;
    }
}

/**
 * Write the week's measured-vs-reported trial stats.
 *
 * With a cycle (`scope.cycleAt`, or the blob's own `cycleAt` from
 * {@link loadTrialStats}) on the test server, a stored blob of another cycle is
 * not unioned in: its comparisons move to `earlierCycles`, newest last, and
 * this cycle's become `trials`.
 *
 * `unreconciled` holds ended fights still waiting for the game's totals, by encounter: `{measured, endedAt, ...}`,
 * as `guild-trial-damage.js` writes them. Beside `trials` rather than in it, because every reader of `trials`
 * (an older build's included) takes an entry there as the game's figures. It has the same scope, week and cycle
 * as the blob, and goes with it. Unioned, the fuller measurement of an encounter standing
 * ({@link fullerSavedFight}); a null in the copy being written withdraws an encounter.
 *
 * @param {{weekStart: number, trials: Object, cycleAt?: number, unreconciled?: Object}} blob - The comparison, keyed
 *   by encounter
 * @param {Object} [scope] - Whose stats; see {@link trialStatsStorageKey}
 * @param {string|null} [scope.guildName] - Guild name, or null before it is known
 * @param {string|number|null} [scope.characterId] - The viewing character, for the fallback key
 * @param {number|null} [scope.cycleAt] - The cycle these are: its fight's start, client ms. Ignored on live
 * @returns {Promise<boolean>} True when the write was queued
 */
export async function saveTrialStats(blob, { guildName = null, characterId = null, cycleAt = null } = {}) {
    const cycle = statsCycle(cycleAt ?? blob?.cycleAt);
    const memory = settledUnreconciled(cycle === null ? blob : { ...blob, cycleAt: cycle });
    // Named here: the fold runs again as the write lands, on a copy that no longer carries the nulls
    const withdrawn = Object.entries(blob?.unreconciled || {})
        .filter(([, fight]) => !fight)
        .map(([encounter]) => encounter);
    // Same week: the encounters are unioned, this copy's winning; another
    // week's stored blob is last week's trial and the new one replaces it
    const fold = (stored, held) => {
        if (stored?.weekStart !== held?.weekStart) return settledUnreconciled(held);
        if (otherStatsCycle(stored, cycle)) {
            const earlier = { cycleAt: storedStatsCycle(stored), trials: stored.trials || {} };
            return settledUnreconciled({
                ...held,
                earlierCycles: [...(stored.earlierCycles || []), earlier].slice(-MAX_EARLIER_STATS_CYCLES),
            });
        }
        const merged = { ...stored, ...held, trials: { ...(stored.trials || {}), ...(held.trials || {}) } };
        // One cycle is anchored at its first fight, so the anchor cannot creep
        // forward a fight at a time into the next cycle's
        if (Number.isFinite(stored.cycleAt) && Number.isFinite(held.cycleAt)) {
            merged.cycleAt = Math.min(stored.cycleAt, held.cycleAt);
        }
        merged.unreconciled = { ...(stored.unreconciled || {}) };
        for (const [encounter, fight] of Object.entries(held.unreconciled || {})) {
            merged.unreconciled[encounter] = fullerSavedFight(merged.unreconciled[encounter], fight);
        }
        for (const encounter of withdrawn) delete merged.unreconciled[encounter];
        return settledUnreconciled(merged);
    };
    return probeMergeWrite(trialStatsStorageKey(guildName, characterId), memory, fold);
}

/**
 * A stats blob with its withdrawn fights gone, and no `unreconciled` field at all when none are left.
 * @param {Object} blob - A stats blob
 * @returns {Object} The blob to store
 */
function settledUnreconciled(blob) {
    if (!blob || !('unreconciled' in blob)) return blob;
    const { unreconciled, ...rest } = blob;
    const open = Object.entries(unreconciled || {}).filter(([, fight]) => fight);
    return open.length ? { ...rest, unreconciled: Object.fromEntries(open) } : rest;
}

// ─── Building bonuses ───────────────────────────────────────────────────────

/**
 * Highest level a guild building or shrine can reach.
 *
 * Confirmed against the in-game Buildings tab, which shows "Lv. 10 / 20" — a
 * different ladder from the 21 trial tiers `guild-trials-math.js` encodes
 * ({@link module:./guild-trials-math.TRIAL_MAX_TIER}), and the two must never be
 * conflated. A level read off `guildBuildingLevelMap` above this is stale or
 * corrupt data, not a building the confirmed 2%-per-level formula should be
 * extrapolated past, so {@link readBuildingBonus} clamps to it rather than
 * trusting the raw number.
 */
export { GUILD_BUILDING_MAX_LEVEL };

/** The buildings whose levels change a payout, and how their hrids are spelled */
export const BUILDING_PATTERNS = {
    buildersHall: /buildershall/,
    treasury: /treasury/,
    archives: /archives/,
    skillingEncampment: /skillingencampment/,
    combatEncampment: /combatencampment/,
};

/** Client-data maps that might describe guild buildings, most likely first */
const DETAIL_MAP_KEYS = ['guildBuildingDetailMap', 'guildBuildingDetailDict', 'guildShrineDetailMap'];

/**
 * The per-level fields the game's own building entries carry.
 *
 * Read out of `initClientData` by the player and confirmed against the two
 * upgrade popups this file already quotes: the Builder's Hall entry carries
 * `guildPointsBonusPerLevel: 0.02` and the Treasury `guildTokenBonusPerLevel:
 * 0.02`. Each entry carries only its own, so "whichever of these is present" is
 * unambiguous and no caller has to say which building it is holding.
 *
 * Reading them beats the constant: it is the same number today, and it is
 * whatever the number becomes after a rebalance.
 */
const PER_LEVEL_FIELDS = ['guildPointsBonusPerLevel', 'guildTokenBonusPerLevel', 'guildExperienceBonusPerLevel'];

/** Remembered once found: `initClientData` is large and its shape does not change mid-session */
let detailMapKey = null;

/**
 * An hrid reduced to its comparable letters.
 * @param {string} hrid - An hrid
 * @returns {string} Lowercase letters only
 */
function normaliseHrid(hrid) {
    return String(hrid || '')
        .toLowerCase()
        .replace(/[^a-z]/g, '');
}

/**
 * Find the hrid a building is spelled with, from whatever the guild has built.
 * @param {Object} levelMap - `guildBuildingLevelMap`
 * @param {RegExp} pattern - One of {@link BUILDING_PATTERNS}
 * @returns {string|null} The hrid, or null when the guild has no such building
 */
export function findBuildingHrid(levelMap, pattern) {
    for (const hrid of Object.keys(levelMap || {})) {
        if (pattern.test(normaliseHrid(hrid))) return hrid;
    }
    return null;
}

/**
 * The bonus a building's detail entry grants at a level.
 *
 * Reads the buff shape the rest of the codebase already reads — `ratioBoost`
 * plus `(level - 1) × ratioBoostLevelBonus`, as `combat-sim-adapter.js`
 * resolves shrine buffs — and falls back to a flat `bonusPerLevel` field for a
 * detail entry that carries one instead. Anything else returns null.
 *
 * @param {Object} detail - A guild building detail entry
 * @param {number} level - Built level
 * @returns {number|null} Bonus as a fraction, or null when the entry says nothing usable
 */
export function buildingBonusFromDetail(detail, level) {
    if (!detail || !Number.isFinite(level) || level <= 0) return null;

    // The game's own per-level figure first, where the entry carries one
    for (const field of PER_LEVEL_FIELDS) {
        const perLevel = Number(detail[field]);
        if (Number.isFinite(perLevel)) return perLevel * level;
    }

    const buffs = Array.isArray(detail.buffs) ? detail.buffs : [];
    for (const buff of buffs) {
        const base = Number(buff?.ratioBoost);
        const perLevel = Number(buff?.ratioBoostLevelBonus);
        if (Number.isFinite(base) || Number.isFinite(perLevel)) {
            return (Number.isFinite(base) ? base : 0) + (level - 1) * (Number.isFinite(perLevel) ? perLevel : 0);
        }
    }

    const perLevel = Number(detail.bonusPerLevel ?? detail.ratioBoostLevelBonus);
    if (Number.isFinite(perLevel)) return perLevel * level;

    return null;
}

/**
 * Bonus a payout building grants per level.
 *
 * Confirmed against both in-game upgrade popups — "Level 10 → Level 11, Guild
 * Points: +20% → +22%" on the Builder's Hall and "Level 5 → Level 6, Guild Token
 * Rewards: +10% → +12%" on the Treasury — so the bonus is level × 0.02 on both,
 * and not a per-level step on top of a base. Pinned in `guild-trials-math.js`
 * beside the payout arithmetic that uses it, and re-exported here because this
 * is the file that resolves a building's level.
 *
 * This is the game's own rule rather than a guess, so it beats reporting the
 * bonus as unknown: a guild whose Builders Hall level reached the client is not
 * a guild whose Guild Points multiplier is a mystery. What remains genuinely
 * unknowable is the *level* — that only arrives on guild traffic — and that is
 * what the unknown case is now reserved for.
 */
export { BUILDING_BONUS_PER_LEVEL };

/**
 * Everything known about one payout-relevant building.
 *
 * `source` is what the panel needs to caption itself: `'manual'` when the player
 * typed the number in, `'client'` when the game's own detail map described the
 * building, `'formula'` when the level is known and the confirmed
 * 2%-per-level rule was applied to it, and `'unknown'` when not even the level
 * is — in which case `bonus` is null and the caller must show un-bonused figures
 * rather than treat it as zero.
 *
 * @param {Object} input - Inputs
 * @param {RegExp} input.pattern - Which building
 * @param {number|null} input.override - Manual bonus as a percentage, or null
 * @param {Object} [input.levelMap] - `guildBuildingLevelMap`; read from the data manager when omitted
 * @param {Object} [input.detailMap] - Building detail map; probed from client data when omitted
 * @returns {{hrid: string|null, level: number, bonus: number|null, source: string,
 *   rules: {bonusPerLevel: number, maxLevel: number, source: string}}} What is known
 */
export function readBuildingBonus({ pattern, override = null, levelMap, detailMap }) {
    const levels = levelMap || dataManager.guildBuildingLevelMap || {};
    const details = detailMap || probeBuildingDetailMap();

    const rules = readBuildingRules(pattern, { levelMap: levels, detailMap: details });
    const hrid = findBuildingHrid(levels, pattern);
    // Clamped to the building's own cap — 20 in the game's data — so anything
    // higher on the wire is bad data, not a level to trust or to extrapolate the
    // per-level rule past.
    const level = hrid ? Math.min(Number(levels[hrid]) || 0, rules.maxLevel) : 0;

    if (Number.isFinite(override) && override > 0) {
        return { hrid, level, bonus: override / 100, source: 'manual', rules };
    }

    const bonus = hrid ? buildingBonusFromDetail(details?.[hrid], level) : null;
    if (Number.isFinite(bonus)) return { hrid, level, bonus, source: 'client', rules };

    // The level is the hard part; once it is in hand the multiplier is arithmetic
    if (level > 0) return { hrid, level, bonus: level * rules.bonusPerLevel, source: 'formula', rules };

    return { hrid, level, bonus: null, source: 'unknown', rules };
}

/**
 * The client-data map describing guild buildings, whichever it is called.
 * @returns {Object} The map, or an empty object
 */
export function probeBuildingDetailMap() {
    const clientData = dataManager.getInitClientData?.() || {};

    if (detailMapKey && isBuildingDetailMap(clientData[detailMapKey])) return clientData[detailMapKey];

    for (const key of DETAIL_MAP_KEYS) {
        const candidate = clientData[key];
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
            detailMapKey = key;
            return candidate;
        }
    }

    // Named guesses exhausted. Rather than give up on a map that is provably
    // there — the player read it out of `initClientData` — find it by what it
    // contains: entries keyed `/guild_buildings/<name>` carrying the per-level
    // fields above. A renamed map then costs nothing.
    for (const [key, value] of Object.entries(clientData)) {
        if (!isBuildingDetailMap(value)) continue;
        detailMapKey = key;
        return value;
    }

    return {};
}

/**
 * Whether a client-data value looks like the guild building detail map.
 * @param {*} value - A candidate
 * @returns {boolean} True when it is one
 */
function isBuildingDetailMap(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;

    for (const [hrid, entry] of Object.entries(value)) {
        if (!entry || typeof entry !== 'object') continue;
        if (PER_LEVEL_FIELDS.some((field) => Number.isFinite(Number(entry[field])))) return true;
        if (/^\/guild_buildings?\//.test(hrid) && Number.isFinite(Number(entry.maxLevel))) return true;
    }
    return false;
}

/**
 * The rules a building runs on, from the game's own data where it has them.
 *
 * Both figures are confirmed twice over — `guildPointsBonusPerLevel: 0.02` and
 * `maxLevel: 20` in client data, and the upgrade popups that quote the same
 * numbers back — so this is not a probe for something unverified. It exists so
 * that a rebalance changes the panel rather than making it quietly wrong, and it
 * falls back to the constants when there is no client data to read, which is the
 * state every test and every pre-login moment is in.
 *
 * @param {RegExp} pattern - One of {@link BUILDING_PATTERNS}
 * @param {Object} [options] - Overrides, for tests
 * @param {Object} [options.levelMap] - `guildBuildingLevelMap`
 * @param {Object} [options.detailMap] - Building detail map
 * @returns {{bonusPerLevel: number, maxLevel: number, source: 'client'|'constant'}} The rules
 */
export function readBuildingRules(pattern, { levelMap, detailMap } = {}) {
    const levels = levelMap || dataManager.guildBuildingLevelMap || {};
    const details = detailMap || probeBuildingDetailMap();

    // By level map first, because that is the spelling this guild's own data
    // uses; by the detail map's own keys when the guild has never built one
    const hrid = findBuildingHrid(levels, pattern) || findBuildingHrid(details, pattern) || null;
    const entry = hrid ? details?.[hrid] : null;

    const perLevel = PER_LEVEL_FIELDS.map((field) => Number(entry?.[field])).find((value) => Number.isFinite(value));
    const maxLevel = Number(entry?.maxLevel);

    return {
        bonusPerLevel: Number.isFinite(perLevel) ? perLevel : BUILDING_BONUS_PER_LEVEL,
        maxLevel: Number.isFinite(maxLevel) && maxLevel > 0 ? maxLevel : GUILD_BUILDING_MAX_LEVEL,
        source: Number.isFinite(perLevel) ? 'client' : 'constant',
    };
}

/**
 * Both payout bonuses, with their provenance.
 * @param {Object} [options] - Overrides, for tests
 * @param {Object} [options.levelMap] - `guildBuildingLevelMap`
 * @param {Object} [options.detailMap] - Building detail map
 * @param {Function} [options.getSetting] - Settings reader
 * @returns {{buildersHall: Object, treasury: Object}} Bonus info per building
 */
export function readPayoutBonuses({ levelMap, detailMap, getSetting } = {}) {
    const read = getSetting || ((key, fallback) => config.getSettingValue?.(key, fallback) ?? fallback);
    return {
        buildersHall: readBuildingBonus({
            pattern: BUILDING_PATTERNS.buildersHall,
            override: Number(read('guildTrialsBuildersHallBonus', 0)),
            levelMap,
            detailMap,
        }),
        treasury: readBuildingBonus({
            pattern: BUILDING_PATTERNS.treasury,
            override: Number(read('guildTrialsTreasuryBonus', 0)),
            levelMap,
            detailMap,
        }),
    };
}
