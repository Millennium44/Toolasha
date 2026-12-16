/**
 * Loot log analytics
 *
 * What the actions in the loot log actually paid, added up.
 *
 * Every other XP/hr and gold/hr figure in this script is *predicted*: a rate the
 * action calculators derive from game data and a character's buffs. This is the
 * one view built the other way round — from what the game recorded happening,
 * across the current session and everything storage still holds. When the two
 * disagree the calibration panel says whether the model is wrong; this says what
 * the action paid, which is a different question and the one asked first.
 *
 * Aggregation only. Nothing here touches the DOM, storage or game data — callers
 * resolve names, icons and prices from the hrids on the rows that come back — so
 * the arithmetic can be tested without a page around it.
 */

/** Total Level is the sum of the others; counting it would double every XP figure */
const EXCLUDED_XP_SKILL_HRID = '/skills/total_level';

/**
 * Real elapsed time for one loot log entry.
 *
 * `totalActiveMillis` is what the game's own Duration display uses, and it
 * excludes the gaps where the action was queued but not running — so a run
 * paused overnight does not read as twelve hours of zero income. Older entries
 * predate the field, hence the wall-clock fallback.
 *
 * @param {Object} entry - A loot log entry as the game sent it
 * @returns {number} Milliseconds, or 0 when neither is resolvable
 */
function getEntryDurationMs(entry) {
    if (entry?.totalActiveMillis > 0) return entry.totalActiveMillis;
    if (!entry?.startTime || !entry?.endTime) return 0;
    const ms = new Date(entry.endTime) - new Date(entry.startTime);
    return ms > 0 ? ms : 0;
}

/**
 * What makes two loot log entries the same entry.
 *
 * Not `characterActionId`: the game can reissue it mid-session for one
 * continuous action (upstream saw it on labyrinth runs spanning an
 * interrupt/resume) while `startTime` stays put, and keying on it stored one
 * run as several partial rows. These are the fields the game's own loot log
 * panel tells its rows apart by. An entry missing the action or the start time
 * falls back to its `characterActionId`, so it is still told apart from others.
 *
 * @param {Object} entry - A loot log entry as the game sent it
 * @returns {string|undefined} The identity, or undefined for an entry with none
 */
function lootEntryIdentity(entry) {
    if (!entry || typeof entry !== 'object') return undefined;
    if (entry.actionHrid && entry.startTime) {
        return [
            entry.actionHrid,
            entry.difficultyTier ?? '',
            entry.primaryItemHash ?? '',
            entry.secondaryItemHash ?? '',
            entry.partyId ?? '',
            entry.startTime,
        ].join('::');
    }
    return entry.characterActionId != null ? `id:${entry.characterActionId}` : undefined;
}

/**
 * Whether `candidate` is further along than `existing`, for two copies of one
 * entry: the higher action count, then the later end time. Anything beats
 * nothing.
 * @param {Object} candidate - One copy
 * @param {Object|undefined} existing - The other
 * @returns {boolean} True when `candidate` should replace `existing`
 */
function isMoreCompleteEntry(candidate, existing) {
    if (!existing) return true;
    const candidateCount = Number(candidate?.actionCount) || 0;
    const existingCount = Number(existing?.actionCount) || 0;
    if (candidateCount !== existingCount) return candidateCount > existingCount;
    return (Date.parse(candidate?.endTime) || 0) > (Date.parse(existing?.endTime) || 0);
}

/**
 * Union the current session's entries with stored history, one row per entry
 * (`lootEntryIdentity`).
 *
 * The copy further along wins on overlap — usually the live one, since a
 * still-running action has its `endTime` and `actionCount` rewritten with every
 * loot message and the stored copy is however stale the last debounced write
 * left it. The live copy also wins a tie.
 *
 * @param {Array} currentEntries - From the live `loot_log_updated` message
 * @param {Array} historicalEntries - From `lootLogHistory`
 * @returns {Array} One entry per action
 */
function mergeCurrentAndHistoricalEntries(currentEntries, historicalEntries) {
    const seen = new Map();
    for (const entry of historicalEntries || []) {
        const id = lootEntryIdentity(entry);
        if (id === undefined) continue;
        const held = seen.get(id);
        if (isMoreCompleteEntry(entry, held)) seen.set(id, entry);
    }
    for (const entry of currentEntries || []) {
        const id = lootEntryIdentity(entry);
        if (id === undefined) continue;
        const held = seen.get(id);
        if (!held || !isMoreCompleteEntry(held, entry)) seen.set(id, entry);
    }
    return Array.from(seen.values());
}

const LABYRINTH_ACTION_PREFIX = '/actions/labyrinth/';

/**
 * Whether a loot log entry is a Labyrinth run.
 * @param {Object} entry - A loot log entry
 * @returns {boolean}
 */
function isLabyrinthEntry(entry) {
    return typeof entry?.actionHrid === 'string' && entry.actionHrid.startsWith(LABYRINTH_ACTION_PREFIX);
}

/**
 * The run a Labyrinth entry gets its own row for, when runs are split: its
 * start time. Null for every other entry, for a Labyrinth entry with no start
 * time (it stays in the run-less row), and whenever runs are not split.
 * @param {Object} entry - A loot log entry
 * @param {Object} [options] - `{splitLabyrinthRuns}`
 * @returns {string|null}
 */
function labyrinthRunStart(entry, options = {}) {
    if (!options.splitLabyrinthRuns || !isLabyrinthEntry(entry)) return null;
    return entry.startTime || null;
}

/**
 * The grouping key: the action, kept separate per difficulty tier.
 *
 * A dungeon's tiers are the same action hrid at wildly different rates, and
 * folding them into one row would report an average nobody can run. With
 * `splitLabyrinthRuns`, a Labyrinth entry is also kept apart by its start time,
 * so each run is its own row instead of one total over every run.
 *
 * @param {Object} entry - A loot log entry
 * @param {Object} [options] - `{splitLabyrinthRuns}`
 * @returns {string}
 */
function buildActionGroupKey(entry, options = {}) {
    const base = `${entry.actionHrid}::${entry.difficultyTier ?? ''}`;
    const runStart = labyrinthRunStart(entry, options);
    return runStart ? `${base}::${runStart}` : base;
}

/**
 * Group loot log entries by action (and difficulty tier) and sum time, actions,
 * drops and XP.
 *
 * Enhancing is excluded, as it is everywhere else in the loot log feature: an
 * enhancing entry's "drops" are the one item that came back out, and averaging
 * that against elapsed time says nothing.
 *
 * @param {Array} entries - Merged current + historical entries
 * @param {Object} [options] - `{splitLabyrinthRuns}`: one row per Labyrinth run
 *   rather than one total. Every other action groups as before.
 * @returns {Array<Object>} One row per distinct action/tier combination (and
 *   per Labyrinth run when split, with `runStartTime` set on those rows)
 */
function aggregatePivotRows(entries, options = {}) {
    const rows = new Map();

    for (const entry of entries || []) {
        if (!entry?.actionHrid) continue;
        if (entry.actionHrid === '/actions/enhancing/enhance') continue;

        const key = buildActionGroupKey(entry, options);
        let row = rows.get(key);
        if (!row) {
            row = {
                actionHrid: entry.actionHrid,
                difficultyTier: entry.difficultyTier ?? null,
                runStartTime: labyrinthRunStart(entry, options),
                entryCount: 0,
                actionCount: 0,
                totalTimeMs: 0,
                drops: {},
                xpGains: {},
                // The same sums over only the entries that have a duration: the per-hour rates divide by
                // totalTimeMs, so an untimed entry's drops and XP must not sit in their numerators
                timedDrops: {},
                timedXpGains: {},
                earliestStartMs: null,
                latestEndMs: null,
            };
            rows.set(key, row);
        }

        row.entryCount += 1;
        row.actionCount += entry.actionCount || 0;
        const durationMs = getEntryDurationMs(entry);
        row.totalTimeMs += durationMs;

        for (const [dropHrid, count] of Object.entries(entry.drops || {})) {
            row.drops[dropHrid] = (row.drops[dropHrid] || 0) + count;
            if (durationMs > 0) row.timedDrops[dropHrid] = (row.timedDrops[dropHrid] || 0) + count;
        }

        for (const [skillHrid, amount] of Object.entries(entry.xpGains || {})) {
            if (skillHrid === EXCLUDED_XP_SKILL_HRID) continue;
            row.xpGains[skillHrid] = (row.xpGains[skillHrid] || 0) + amount;
            if (durationMs > 0) row.timedXpGains[skillHrid] = (row.timedXpGains[skillHrid] || 0) + amount;
        }

        if (entry.startTime) {
            const startMs = new Date(entry.startTime).getTime();
            if (!Number.isNaN(startMs) && (row.earliestStartMs == null || startMs < row.earliestStartMs)) {
                row.earliestStartMs = startMs;
            }
        }
        if (entry.endTime) {
            const endMs = new Date(entry.endTime).getTime();
            if (!Number.isNaN(endMs) && (row.latestEndMs == null || endMs > row.latestEndMs)) {
                row.latestEndMs = endMs;
            }
        }
    }

    return Array.from(rows.values());
}

/**
 * Per-hour rates for one aggregated row.
 *
 * A row with no resolvable elapsed time reports zeroes rather than infinities:
 * an entry the game has not yet given a duration is common (a run that started
 * this second), and one of them must not turn every rate in the table into
 * `Infinity`.
 *
 * @param {Object} row - From `aggregatePivotRows`
 * @param {number} askTotal - Drop value at ask, resolved by the caller
 * @param {number} bidTotal - Drop value at bid
 * @param {Function} [sortIndexOf] - `(skillHrid) => number`, the game's own display order
 * @param {{askTotal: number, bidTotal: number}} [timedTotals] - Drop value of only the entries that have a
 *   duration (from `row.timedDrops`); the gold rates use it, defaulting to the full totals
 * @returns {Object} `{hours, goldPerHourAsk, goldPerHourBid, xpEntries, totalXp, totalXpPerHour}`
 */
function computeRowRates(row, askTotal, bidTotal, sortIndexOf = () => 0, timedTotals = null) {
    const hours = (row?.totalTimeMs || 0) / 3_600_000;
    const perHour = (amount) => (hours > 0 ? amount / hours : 0);

    const xpEntries = Object.entries(row?.xpGains || {})
        .sort(([a], [b]) => sortIndexOf(a) - sortIndexOf(b))
        .map(([skillHrid, amount]) => ({
            skillHrid,
            amount,
            // A row built without timedXpGains (older callers) counts every entry, as before
            perHour: perHour(row?.timedXpGains ? row.timedXpGains[skillHrid] || 0 : amount),
        }));

    // Combat and Labyrinth pay several skills per run, and no single skill's
    // line answers "what is this worth per hour" for them
    const totalXp = xpEntries.reduce((sum, xp) => sum + xp.amount, 0);
    const timedXp = row?.timedXpGains
        ? Object.values(row.timedXpGains).reduce((sum, amount) => sum + amount, 0)
        : totalXp;

    return {
        hours,
        goldPerHourAsk: perHour(timedTotals ? timedTotals.askTotal || 0 : askTotal || 0),
        goldPerHourBid: perHour(timedTotals ? timedTotals.bidTotal || 0 : bidTotal || 0),
        xpEntries,
        totalXp,
        totalXpPerHour: perHour(timedXp),
    };
}

export {
    EXCLUDED_XP_SKILL_HRID,
    getEntryDurationMs,
    lootEntryIdentity,
    isMoreCompleteEntry,
    mergeCurrentAndHistoricalEntries,
    isLabyrinthEntry,
    buildActionGroupKey,
    aggregatePivotRows,
    computeRowRates,
};
