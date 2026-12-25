/**
 * Dungeon ROI board
 *
 * Every dungeon at every tier, side by side, in gold per hour.
 *
 * The run history answers "how fast do I clear this", the combat sim answers
 * "how fast would I clear that", the key costing says what a door costs, the
 * chest EV says what a chest is worth and the shop valuation says what a token
 * buys. Each lives in its own module and each is right about its own thing;
 * what nobody did was put them in one row. This does, and says for every
 * figure where it came from — a measured clear time and a simulated one do not
 * carry the same weight, and a board that blurred them would be confidently
 * wrong about the dungeons the player has never run.
 *
 * ## Measured against simulated
 *
 * - **Clear time**: the median of recorded runs for the dungeon and tier, by
 *   the party size the row prices. The median rather than the mean because a run
 *   where somebody went for dinner is in the history too. With no runs, the all-zones snapshot's completions per
 *   simulated hour, marked `sim`. With neither, nothing — per-run economics
 *   still show, the hourly ones do not.
 * - **Consumables and XP**: the combat stats session history, where a session
 *   in this dungeon has been archived (measured, at the row's tier where the
 *   sessions recorded one); else the snapshot's simulated figures, marked `sim`.
 * - **Keys, tokens, chests**: always priced — these depend on the reward table
 *   and the market, not on having run the place.
 *
 * ## What this does not re-derive
 *
 * Reward counts per completion come through the same expected-drop routine the
 * sim's revenue uses, handed in by the caller; chest value is the expected-value
 * calculator's; a token is worth its best shop line; a key costs the cheaper of
 * buying and crafting. This module only multiplies and divides.
 *
 * Pure and DOM-free so the arithmetic is testable: every price and every
 * reward table arrives through `input`, and the DOM side (`dungeon-roi-board-ui.js`)
 * is only responsible for gathering them.
 */

import { DUNGEON_CHEST_CHEST_KEYS, DUNGEON_CHEST_ENTRY_KEYS } from '../../utils/dungeon-keys.js';
import { isRefinementChest } from '../../utils/dungeon-chest-luck.js';
import { ownPlayer } from '../../utils/combat-players.js';

/** Every key a dungeon or its chests take: priced by the board itself, so never part of a food bill */
const DUNGEON_KEYS = new Set([...Object.values(DUNGEON_CHEST_ENTRY_KEYS), ...Object.values(DUNGEON_CHEST_CHEST_KEYS)]);

/** Runs at or above which a measured figure is treated as settled */
export const HIGH_CONFIDENCE_RUNS = 20;
/** Runs at or above which a measured figure is more than anecdote */
export const MEDIUM_CONFIDENCE_RUNS = 5;

/** Sort keys the board understands, with the direction a first click should take */
export const ROI_SORT_COLUMNS = {
    dungeon: { asc: true },
    runs: { asc: false },
    clearSeconds: { asc: true },
    wavesPerMinute: { asc: false },
    keyCostPerRun: { asc: true },
    tokenValuePerRun: { asc: false },
    chestEvPerRun: { asc: false },
    consumableCostPerRun: { asc: true },
    netPerRun: { asc: false },
    netPerHour: { asc: false },
    xpPerHour: { asc: false },
};

/**
 * The median of a list of numbers, ignoring anything that is not one.
 * @param {Array<number>} values - Samples
 * @returns {number|null} Null when there is nothing to take a median of
 */
export function median(values) {
    const sorted = (values || []).filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
    if (!sorted.length) return null;
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * How much to trust a row, from how many runs stand behind it.
 *
 * @param {number} runs - Recorded runs on the row
 * @param {boolean} hasSim - Whether the sim had anything to say when runs did not
 * @param {Object} [options]
 * @param {boolean} [options.tierKnown=true] - False for runs recorded without a tier, capped at low
 * @returns {{label: string, tone: 'good'|'ok'|'dim'|'sim'|'none'}}
 */
export function confidenceTag(runs, hasSim, { tierKnown = true } = {}) {
    // Runs of unknown tier can be any mix of tiers, however many there are
    if (!tierKnown && runs > 0) return { label: 'low', tone: 'dim' };
    if (runs >= HIGH_CONFIDENCE_RUNS) return { label: 'high', tone: 'good' };
    if (runs >= MEDIUM_CONFIDENCE_RUNS) return { label: 'medium', tone: 'ok' };
    if (runs > 0) return { label: 'low', tone: 'dim' };
    if (hasSim) return { label: 'sim', tone: 'sim' };
    return { label: 'none', tone: 'none' };
}

/**
 * A run's tier, where the record carries one.
 * @param {Object} run - A stored run
 * @returns {number|null}
 */
function runTier(run) {
    if (run?.tier === null || run?.tier === undefined || run.tier === '') return null;
    const tier = Number(run.tier);
    return Number.isInteger(tier) && tier >= 0 ? tier : null;
}

/**
 * How many were in the party for a run.
 * @param {Object} run - A stored run
 * @returns {number} At least 1
 */
export function runPartySize(run) {
    if (Array.isArray(run?.team) && run.team.length) return run.team.length;
    if (typeof run?.teamKey === 'string' && run.teamKey) return run.teamKey.split(',').filter(Boolean).length || 1;
    return 1;
}

/**
 * A run's length in milliseconds, whichever field the recording route used.
 * @param {Object} run - A stored run
 * @returns {number|null}
 */
function runDurationMs(run) {
    const ms = Number(run?.duration ?? run?.totalTime);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * The most common value in a list, ties to the larger.
 * @param {Array<number>} values - Samples
 * @returns {number|null}
 */
function mode(values) {
    const counts = new Map();
    for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
    let best = null;
    for (const [value, count] of counts) {
        if (best === null || count > best.count || (count === best.count && value > best.value)) {
            best = { value, count };
        }
    }
    return best ? best.value : null;
}

/**
 * Group stored runs by dungeon name and tier.
 *
 * Runs recorded without a tier (the chat backfill route never sees one) go under
 * `null`, which the board draws as its own "T?" row rather than guessing which
 * tier they were.
 *
 * @param {Array<Object>} runs - Stored runs, already narrowed to the character
 * @returns {Map<string, Map<number|null, Array<Object>>>} dungeonName → tier → runs
 */
export function groupRunsByDungeonTier(runs) {
    const byName = new Map();
    for (const run of runs || []) {
        if (!run?.dungeonName || run.dungeonName === 'Unknown') continue;
        if (!byName.has(run.dungeonName)) byName.set(run.dungeonName, new Map());
        const byTier = byName.get(run.dungeonName);
        const tier = runTier(run);
        if (!byTier.has(tier)) byTier.set(tier, []);
        byTier.get(tier).push(run);
    }
    return byName;
}

/** Sessions at a row's own tier stand alone from this many seconds; under it, sessions of unknown tier join in */
const OWN_TIER_SECONDS = 3600;

/**
 * What the session history measured for one dungeon: consumables and XP per
 * hour for the character, over every archived session in that zone.
 *
 * With `tier`, sessions known to be of another tier, or of two, are left out.
 * Older sessions recorded no tier: they count until an hour of this tier's own
 * is on record. Sessions carry the whole party, so with `partySize` only sessions run in a party of
 * that size count: a food bill per hour is divided by the row's clear pace, and
 * a solo session's bill over a party's pace (or the reverse) is the bill of no
 * real run.
 *
 * @param {Array<Object>} sessions - From `combat-session-history`'s `loadSessions`
 * @param {string} dungeonHrid - The dungeon action
 * @param {Function} consumablePrice - `(itemHrid) => number|null`
 * @param {number|null} [partySize] - Count only sessions with exactly this many players; null counts all
 * @param {number|null} [tier] - The row's difficulty tier; null counts every tier
 * @returns {{hours: number, consumableCostPerHour: number|null, xpPerHour: number, sessions: number}|null}
 *   `consumableCostPerHour` is null when anything consumed has no price
 */
export function measuredSessionRates(sessions, dungeonHrid, consumablePrice, partySize = null, tier = null) {
    let seconds = 0;
    let cost = 0;
    let costKnown = true;
    let xp = 0;
    let count = 0;

    let counted = (sessions || []).filter(
        (session) =>
            session?.actionHrid === dungeonHrid &&
            Number(session.durationSeconds) > 0 &&
            (partySize === null || (Array.isArray(session.players) && session.players.length === partySize)) &&
            ownPlayer(session.players)
    );
    if (tier !== null) {
        const own = counted.filter((session) => session.difficultyTier === tier);
        const ownSeconds = own.reduce((sum, session) => sum + Number(session.durationSeconds), 0);
        counted =
            ownSeconds >= OWN_TIER_SECONDS
                ? own
                : counted.filter((session) => session.difficultyTier === undefined || session.difficultyTier === tier);
    }

    for (const session of counted) {
        const duration = Number(session.durationSeconds);
        const me = ownPlayer(session.players);

        seconds += duration;
        count += 1;
        // No consumables list at all is "not recorded", not "ate nothing"
        if (!Array.isArray(me.consumables)) costKnown = false;
        for (const consumable of me.consumables || []) {
            const consumed = Number(consumable?.consumed) || 0;
            if (consumed <= 0) continue;
            const price = consumablePrice(consumable.itemHrid);
            if (price === null || price === undefined || !Number.isFinite(Number(price)) || Number(price) < 0) {
                costKnown = false;
            } else {
                cost += consumed * Number(price);
            }
        }
        for (const value of Object.values(me.experience || {})) xp += Number(value) || 0;
    }

    if (!(seconds > 0)) return null;
    const hours = seconds / 3600;
    return { hours, consumableCostPerHour: costKnown ? cost / hours : null, xpPerHour: xp / hours, sessions: count };
}

/**
 * The snapshot's simulated reading for one dungeon and tier, when the run that
 * made it recorded the dungeon figures (older snapshots carry only profit and XP).
 *
 * @param {Object|null} snapshot - From `loadAllZonesSnapshot`
 * @param {string} dungeonHrid - The dungeon action
 * @param {number} tier - Difficulty tier
 * @returns {{clearSeconds: number|null, partySize: number|null, consumableCostPerHour: number|null,
 *   xpPerHour: number|null, deathsPerHour: number|null, consumableUnpriced: boolean}|null} `consumableUnpriced`: the
 *   run used food or drink nothing priced, which it counted as free, so its bill is not known (null) here. A
 *   snapshot saved before that was recorded says nothing either way and keeps its figure
 */
export function simReading(snapshot, dungeonHrid, tier) {
    const zone = (snapshot?.zones || []).find(
        (entry) => entry?.zoneHrid === dungeonHrid && (entry.difficultyTier ?? 0) === tier
    );
    if (!zone) return null;

    const dungeon = zone.dungeon || null;
    const completions = Number(dungeon?.completions) || 0;
    const simHours = Number(dungeon?.simHours) || 0;
    // `unpricedCosts` holds the unpriced keys as well; the board prices those itself
    const consumableUnpriced =
        Array.isArray(zone.unpricedCosts) && zone.unpricedCosts.some((itemHrid) => !DUNGEON_KEYS.has(itemHrid));

    return {
        clearSeconds: completions > 0 && simHours > 0 ? (simHours * 3600) / completions : null,
        partySize: Number.isFinite(dungeon?.partySize) && dungeon.partySize > 0 ? dungeon.partySize : null,
        consumableCostPerHour:
            Number.isFinite(dungeon?.consumableCostPerHour) && !consumableUnpriced
                ? dungeon.consumableCostPerHour
                : null,
        consumableUnpriced,
        xpPerHour: Number.isFinite(zone.xpPerHour) ? zone.xpPerHour : null,
        deathsPerHour: Number.isFinite(dungeon?.deathsPerHour) ? dungeon.deathsPerHour : null,
    };
}

/**
 * Price one completion's rewards: tokens, chests and anything else the table pays.
 *
 * @param {Map<string, number>} rewards - itemHrid → expected count per completion
 * @param {Object} pricing - The caller's price functions
 * @param {Function} pricing.valueOf - `(itemHrid) => number|null`, net sell value of a reward
 * @param {Function} pricing.tokenValue - `(itemHrid) => number|null`, shop valuation of a token
 * @param {Function} pricing.isToken - `(itemHrid) => boolean`
 * @param {Function} [pricing.isMinimum] - `(itemHrid) => boolean`, the reward's value counts only the real-priced
 *   contents of a chest, so it is a floor
 * @param {Function} [pricing.isGuess] - `(itemHrid) => boolean`, a token's value rests on a price the game's value
 *   map supplied rather than a listing
 * @returns {{tokensPerRun: number, tokenHrid: string|null, tokenValuePerRun: number, chestsPerRun: number,
 *   refinementChestsPerRun: number, chestEvPerRun: number, otherValuePerRun: number, tokenGuess: boolean,
 *   chestMinimum: boolean, otherMinimum: boolean,
 *   items: Array<{itemHrid: string, count: number, unitValue: number|null, value: number, kind: string,
 *   minimum: boolean, guess: boolean}>}}
 */
export function priceRewards(rewards, pricing) {
    const out = {
        tokensPerRun: 0,
        tokenHrid: null,
        tokenValuePerRun: 0,
        chestsPerRun: 0,
        refinementChestsPerRun: 0,
        chestEvPerRun: 0,
        otherValuePerRun: 0,
        tokenGuess: false,
        chestMinimum: false,
        otherMinimum: false,
        items: [],
    };

    for (const [itemHrid, count] of rewards || []) {
        if (!(count > 0)) continue;

        let kind = 'other';
        let unitValue = null;
        if (pricing.isToken?.(itemHrid)) {
            kind = 'token';
            unitValue = pricing.tokenValue?.(itemHrid) ?? null;
            out.tokensPerRun += count;
            out.tokenHrid = out.tokenHrid || itemHrid;
        } else if (DUNGEON_CHEST_CHEST_KEYS[itemHrid]) {
            kind = 'chest';
            unitValue = pricing.valueOf?.(itemHrid) ?? null;
            if (isRefinementChest(itemHrid)) out.refinementChestsPerRun += count;
            else out.chestsPerRun += count;
        } else {
            unitValue = pricing.valueOf?.(itemHrid) ?? null;
        }

        // A zero that is a minimum (every content guessed) is a value of nothing real, not an unpriced reward
        const value = Number.isFinite(unitValue) && unitValue > 0 ? unitValue * count : 0;
        const guess = kind === 'token' && Boolean(pricing.isGuess?.(itemHrid));
        // A chest or other reward with no value at all counted as nothing, so what it is summed into is a floor
        const minimum = kind !== 'token' && (Boolean(pricing.isMinimum?.(itemHrid)) || !Number.isFinite(unitValue));
        if (kind === 'token') {
            out.tokenValuePerRun += value;
            if (guess) out.tokenGuess = true;
        } else if (kind === 'chest') {
            out.chestEvPerRun += value;
            if (minimum) out.chestMinimum = true;
        } else {
            out.otherValuePerRun += value;
            if (minimum) out.otherMinimum = true;
        }

        out.items.push({ itemHrid, count, unitValue, value, kind, minimum, guess });
    }

    return out;
}

/**
 * What the keys for one completion cost: one entry key per reward chest, and one
 * chest key per chest the completion pays (refinement chests included — they take
 * a chest key to open like any other).
 *
 * The entry key is charged against the **reward chests**, not once a run. The
 * Game Guide: "Each person must have a key, which will be consumed after beating
 * the final boss for the dungeon reward chest. If you complete a dungeon with
 * fewer players, you will have a chance of looting an additional chest at the
 * cost of an extra key." A solo run is paid five shares of the chest and pays
 * five keys for them; a full party is paid one and pays one. This used to charge
 * one key whatever the party size, which credited a solo run about five chests
 * against a single door — and entry keys are the largest cost line a solo run
 * has, so the board and the simulator's Results view reported different nets for
 * the same dungeon. `calculateDungeonKeyCosts` in the sim adapter already
 * charged them 1:1; this is the same rule.
 *
 * Refinement chests are excluded, through the same distinction
 * `dungeon-chest-luck.js` draws: a refinement chest takes a chest key like any
 * other, but it is not the per-completion payout, so no entry key was spent on
 * it.
 *
 * @param {string} dungeonHrid - The dungeon action
 * @param {Object} rewards - From `priceRewards`
 * @param {Object} input - Key lookups
 * @param {Function} input.entryKeyFor - `(dungeonHrid) => itemHrid|null`
 * @param {Function} input.keyCost - `(keyHrid) => number|null`
 * @param {Function} [input.keyEstimated] - `(keyHrid) => boolean`, the key is costed from materials priced from the
 *   game's value map
 * @returns {{total: number|null, entries: Array<{itemHrid: string, count: number, unitCost: number|null,
 *   estimated: boolean}>, complete: boolean, estimated: boolean}} `estimated`: a priced key in the total is a guess
 */
export function priceKeys(dungeonHrid, rewards, { entryKeyFor, keyCost, keyEstimated }) {
    const entries = [];
    let total = 0;
    let anyPriced = false;
    // An entry key is consumed only with a regular completion chest. A missing
    // key for a positive chest count still leaves this estimate incomplete.
    let unresolvedEntryKey = false;

    const entryKey = entryKeyFor?.(dungeonHrid) ?? null;
    if (entryKey && rewards.chestsPerRun > 0) {
        const entryKeys = rewards.chestsPerRun;
        const unitCost = keyCost?.(entryKey) ?? null;
        entries.push({
            itemHrid: entryKey,
            count: entryKeys,
            unitCost,
            estimated: Number.isFinite(unitCost) && Boolean(keyEstimated?.(entryKey)),
        });
        if (Number.isFinite(unitCost)) {
            total += unitCost * entryKeys;
            anyPriced = true;
        }
    } else if (!entryKey && rewards.chestsPerRun > 0) {
        unresolvedEntryKey = true;
    }

    // Which chest key: every chest this dungeon pays answers to the same one
    let chestKeyHrid = null;
    for (const item of rewards.items) {
        const key = DUNGEON_CHEST_CHEST_KEYS[item.itemHrid];
        if (key) {
            chestKeyHrid = key;
            break;
        }
    }
    const chests = rewards.chestsPerRun + rewards.refinementChestsPerRun;
    if (chestKeyHrid && chests > 0) {
        const unitCost = keyCost?.(chestKeyHrid) ?? null;
        entries.push({
            itemHrid: chestKeyHrid,
            count: chests,
            unitCost,
            estimated: Number.isFinite(unitCost) && Boolean(keyEstimated?.(chestKeyHrid)),
        });
        if (Number.isFinite(unitCost)) {
            total += unitCost * chests;
            anyPriced = true;
        }
    }

    // Complete only when nothing was left out: an entry with no price is a cost
    // the total does not carry, and a net built on it would read as profit.
    // An empty `entries` array is vacuously "every priced", so an unresolved
    // entry key (no entry pushed for it at all) must fail this explicitly.
    const complete = !unresolvedEntryKey && entries.every((entry) => Number.isFinite(entry.unitCost));
    return {
        total: anyPriced || complete ? total : null,
        entries,
        complete,
        estimated: entries.some((entry) => entry.estimated),
    };
}

/**
 * Build the board.
 *
 * @param {Object} input - Everything the board reads
 * @param {Array<{hrid: string, name: string, maxWaves: number, maxDifficulty: number}>} input.dungeons -
 *   Every dungeon the game data knows, in display order
 * @param {Array<Object>} input.runs - Stored runs, already narrowed to the character
 * @param {Array<Object>} [input.sessions] - Combat session history, for measured consumables and XP
 * @param {Object|null} [input.snapshot] - The all-zones sim snapshot, for the simulated side
 * @param {Object} [input.filters] - `{tier: 'all'|number, partySize: 'all'|number}`
 * @param {number} [input.dropQuantity] - The character's combat drop quantity bonus, as a fraction
 * @param {Object} input.pricing - Price and reward functions
 * @param {Function} input.pricing.rewardsPerRun - `(dungeonHrid, tier, partySize, dropQuantity) => Map<itemHrid, count>`
 * @param {Function} input.pricing.valueOf - `(itemHrid) => number|null`
 * @param {Function} input.pricing.tokenValue - `(itemHrid) => number|null`
 * @param {Function} input.pricing.isToken - `(itemHrid) => boolean`
 * @param {Function} input.pricing.keyCost - `(keyHrid) => number|null`
 * @param {Function} input.pricing.entryKeyFor - `(dungeonHrid) => itemHrid|null`
 * @param {Function} input.pricing.consumablePrice - `(itemHrid) => number|null`
 * @returns {Array<Object>} Rows, sorted by net gold per hour, best first
 */
export function buildDungeonRoiRows(input) {
    const {
        dungeons = [],
        runs = [],
        sessions = [],
        snapshot = null,
        filters = {},
        dropQuantity = 0,
        pricing = {},
    } = input || {};

    const tierFilter = filters.tier === 'all' || filters.tier === undefined ? 'all' : Number(filters.tier);
    const partyFilter =
        filters.partySize === 'all' || filters.partySize === undefined ? 'all' : Number(filters.partySize);

    const narrowed = partyFilter === 'all' ? runs : runs.filter((run) => runPartySize(run) === partyFilter);
    const grouped = groupRunsByDungeonTier(narrowed);
    const rows = [];

    for (const dungeon of dungeons) {
        if (!dungeon?.hrid) continue;
        const byTier = grouped.get(dungeon.name) || new Map();
        const measuredByRow = new Map();
        const measuredFor = (size, tier) => {
            const key = `${size}|${tier}`;
            if (!measuredByRow.has(key)) {
                measuredByRow.set(
                    key,
                    measuredSessionRates(sessions, dungeon.hrid, pricing.consumablePrice || (() => null), size, tier)
                );
            }
            return measuredByRow.get(key);
        };

        const tiers = [];
        for (let tier = 0; tier <= (dungeon.maxDifficulty || 0); tier++) tiers.push(tier);
        // Runs recorded without a tier get a row of their own, priced as T0
        if (byTier.has(null)) tiers.push(null);

        for (const tier of tiers) {
            if (tierFilter !== 'all' && tier !== tierFilter) continue;

            const tierRuns = byTier.get(tier) || [];
            const economicsTier = tier ?? 0;
            const sim = tier === null ? null : simReading(snapshot, dungeon.hrid, tier);
            // Asked for and lost, unlike a tier that run never covered
            const simFailed =
                !sim &&
                (snapshot?.failedZones || []).some(
                    (failed) => failed.zoneHrid === dungeon.hrid && (failed.difficultyTier ?? 0) === tier
                );

            let partySize;
            let partySizeSource;
            if (partyFilter !== 'all') {
                partySize = partyFilter;
                partySizeSource = 'filter';
            } else if (tierRuns.length) {
                partySize = mode(tierRuns.map(runPartySize)) || 1;
                partySizeSource = 'runs';
            } else if (sim?.partySize) {
                partySize = sim.partySize;
                partySizeSource = 'sim';
            } else {
                partySize = 1;
                partySizeSource = 'default';
            }

            // The clear time of the party this row prices. A solo clear and a party
            // clear of five can differ twofold, and a median across them is the time
            // of no real run, charged against rewards split for one size.
            const clearRuns = tierRuns.filter((run) => runPartySize(run) === partySize);
            const durations = clearRuns.map(runDurationMs).filter(Boolean);
            const measuredClearSeconds = durations.length ? median(durations) / 1000 : null;
            const clearSeconds = measuredClearSeconds ?? sim?.clearSeconds ?? null;
            const clearSource = measuredClearSeconds !== null ? 'measured' : sim?.clearSeconds ? 'sim' : null;

            // Null means the table could not be read. An actual empty Map is a
            // known payout with no chests, and correctly spends no entry keys.
            // Food and XP are per-hour figures of one party: sessions of this row's
            // party size, and a sim reading only when it simulated that size (an
            // unrecorded sim size is trusted only beside the sim's own clear time)
            const measured = measuredFor(partySize, tier);
            const simParty =
                sim && (sim.partySize ? sim.partySize === partySize : clearSource !== 'measured') ? sim : null;

            let rewardMap = null;
            try {
                rewardMap = pricing.rewardsPerRun?.(dungeon.hrid, economicsTier, partySize, dropQuantity) ?? null;
            } catch (error) {
                console.error(`[DungeonRoiBoard] Reward table for ${dungeon.hrid} T${economicsTier} failed:`, error);
            }
            const rewardsKnown = rewardMap !== null;
            const rewards = priceRewards(rewardMap, pricing);
            const keys = rewardsKnown
                ? priceKeys(dungeon.hrid, rewards, pricing)
                : { total: null, entries: [], complete: false };

            const revenuePerRun = rewardsKnown
                ? rewards.tokenValuePerRun + rewards.chestEvPerRun + rewards.otherValuePerRun
                : null;

            let consumableCostPerHour = null;
            let consumableSource = null;
            if (measured && Number.isFinite(measured.consumableCostPerHour)) {
                consumableCostPerHour = measured.consumableCostPerHour;
                consumableSource = 'measured';
            } else if (simParty && Number.isFinite(simParty.consumableCostPerHour)) {
                consumableCostPerHour = simParty.consumableCostPerHour;
                consumableSource = 'sim';
            }
            // Sessions were recorded here but something they consumed has no
            // price: the food cell has to say that, not "nothing was measured"
            const consumableUnpriced = Boolean(measured) && measured.consumableCostPerHour === null;
            // The same of the simulated bill, when that is what the row would have fallen back on
            const simConsumableUnpriced = consumableCostPerHour === null && simParty?.consumableUnpriced === true;

            let xpPerHour = null;
            let xpSource = null;
            if (measured && Number.isFinite(measured.xpPerHour) && measured.xpPerHour > 0) {
                xpPerHour = measured.xpPerHour;
                xpSource = 'measured';
            } else if (simParty && Number.isFinite(simParty.xpPerHour)) {
                xpPerHour = simParty.xpPerHour;
                xpSource = 'sim';
            }

            const runsPerHour = clearSeconds > 0 ? 3600 / clearSeconds : null;
            const consumableCostPerRun =
                consumableCostPerHour !== null && runsPerHour ? consumableCostPerHour / runsPerHour : null;

            // Net per run is what a completion leaves after its keys and its
            // consumables — and only when both are actually known. Treating an
            // unpriced key or an unknown food bill as zero turned a cost the
            // board could not see into profit it reported, which is the one
            // number nobody should have to second-guess.
            const costGap = !rewardsKnown
                ? 'rewards'
                : !keys.complete
                  ? 'keys'
                  : consumableCostPerRun === null
                    ? 'consumables'
                    : null;
            const costComplete = costGap === null;
            const netPerRun = costComplete ? revenuePerRun - (keys.total || 0) - consumableCostPerRun : null;
            const netPerHour = costComplete && runsPerHour ? netPerRun * runsPerHour : null;
            const wavesPerMinute =
                clearSeconds > 0 && dungeon.maxWaves > 0 ? dungeon.maxWaves / (clearSeconds / 60) : null;

            rows.push({
                key: `${dungeon.hrid}::T${tier === null ? '?' : tier}`,
                dungeonHrid: dungeon.hrid,
                dungeonName: dungeon.name,
                tier,
                tierLabel: tier === null ? 'T?' : `T${tier}`,
                tierAssumed: tier === null,
                maxWaves: dungeon.maxWaves || 0,
                runs: tierRuns.length,
                clearRuns: durations.length,
                partySize,
                partySizeSource,
                clearSeconds,
                clearSource,
                simFailed,
                wavesPerMinute,
                keyCostPerRun: keys.total,
                keyEntries: keys.entries,
                // The key cost (and the net and gold/hr built on it) rests on materials priced from the value map
                keyCostEstimated: keys.estimated === true,
                rewardsKnown,
                tokenHrid: rewards.tokenHrid,
                tokensPerRun: rewards.tokensPerRun,
                tokenValuePerRun: rewardsKnown ? rewards.tokenValuePerRun : null,
                chestsPerRun: rewards.chestsPerRun,
                refinementChestsPerRun: rewards.refinementChestsPerRun,
                chestEvPerRun: rewardsKnown ? rewards.chestEvPerRun : null,
                otherValuePerRun: rewardsKnown ? rewards.otherValuePerRun : null,
                // What the revenue (and the net and gold/hr built from it) rests on: a chest counted on its
                // real-priced contents alone makes them a floor; a guessed token price is counted in them
                tokenGuess: rewardsKnown && rewards.tokenGuess,
                chestMinimum: rewardsKnown && rewards.chestMinimum,
                revenueMinimum: rewardsKnown && (rewards.chestMinimum || rewards.otherMinimum),
                revenueGuess: rewardsKnown && rewards.tokenGuess,
                rewardItems: rewards.items,
                revenuePerRun,
                consumableCostPerHour,
                consumableCostPerRun,
                consumableSource,
                consumableUnpriced,
                simConsumableUnpriced,
                netPerRun,
                runsPerHour,
                netPerHour,
                costComplete,
                costGap,
                xpPerHour,
                xpSource,
                simDeathsPerHour: sim?.deathsPerHour ?? null,
                // What stands behind the row's figures: the runs its Clear is the median of
                confidence: confidenceTag(durations.length, Boolean(sim?.clearSeconds), { tierKnown: tier !== null }),
            });
        }
    }

    return sortRoiRows(rows, 'netPerHour', false);
}

const MINUTES_PER_DAY = 1440;

/**
 * A typed pace applied to one board row: net per run and per day at a run length and a runs-per-day count
 * the player chose, rather than the measured or simulated clear time.
 *
 * Nothing is priced again. A row's revenue and keys per completion do not depend on how long a run takes, so
 * they are taken as the row has them (drops, tax and key pricing all came through the board's own functions).
 * Only food scales with pace: the row's consumable cost per hour is spent over the typed minutes. A cost the
 * row could not see (no reward table, an unpriced key, an unknown food bill) stays unknown here too, never zero.
 *
 * Either input may be left out: no minutes uses the row's own clear time, no runs per day fills the day with
 * back-to-back runs at that pace. Typed runs per day are cut to the most that fit in 24 h at the run time
 * (the same 1440 / minutes the blank box uses, not floored); `runsCappedFrom` carries what was typed when that happened.
 *
 * @param {Object} row - From `buildDungeonRoiRows`
 * @param {Object} [what] - The player's figures
 * @param {number|null} [what.minutesPerRun] - Minutes one run takes
 * @param {number|null} [what.runsPerDay] - Runs in a day
 * @returns {{minutesPerRun: number|null, runsPerDay: number|null, runsCappedFrom: number|null, consumableCostPerRun: number|null,
 *   netPerRun: number|null, netPerDay: number|null, costGap: string|null}|null} Null when neither figure was
 *   typed, or the typed ones are not positive numbers
 */
export function whatIfFigures(row, { minutesPerRun = null, runsPerDay = null } = {}) {
    const typedMinutes = Number(minutesPerRun);
    const typedRuns = Number(runsPerDay);
    const hasMinutes = minutesPerRun !== null && minutesPerRun !== '' && Number.isFinite(typedMinutes);
    const hasRuns = runsPerDay !== null && runsPerDay !== '' && Number.isFinite(typedRuns);
    if (!hasMinutes && !hasRuns) return null;
    if ((hasMinutes && !(typedMinutes > 0)) || (hasRuns && !(typedRuns > 0))) return null;

    const minutes = hasMinutes ? typedMinutes : row.clearSeconds > 0 ? row.clearSeconds / 60 : null;
    // Runs typed for a day cannot exceed what fits in 24 h at this run time; with no run time there is nothing to
    // cap against, so the typed number stands
    // Not floored: the blank box fills the day with 1440 / minutes runs, and the cap is that same figure
    const maxRunsPerDay = minutes ? MINUTES_PER_DAY / minutes : null;
    const runsCapped = hasRuns && maxRunsPerDay !== null && typedRuns > maxRunsPerDay + 1e-9;
    const perDay = hasRuns ? (runsCapped ? maxRunsPerDay : typedRuns) : minutes ? MINUTES_PER_DAY / minutes : null;

    const consumableCostPerRun =
        minutes !== null && row.consumableCostPerHour !== null && row.consumableCostPerHour !== undefined
            ? (row.consumableCostPerHour * minutes) / 60
            : null;
    const costGap = !row.rewardsKnown ? 'rewards' : !row.costGap || row.costGap === 'consumables' ? null : row.costGap;
    // Food is judged on the typed pace: a row with no clear time can still be priced once minutes are typed
    const foodGap = consumableCostPerRun === null ? 'consumables' : null;
    const gap = costGap || foodGap;
    const netPerRun = gap === null ? row.revenuePerRun - (row.keyCostPerRun || 0) - consumableCostPerRun : null;
    return {
        minutesPerRun: minutes,
        runsPerDay: perDay,
        // What was typed, when it was cut to the most that fit in a day; null otherwise
        runsCappedFrom: runsCapped ? typedRuns : null,
        consumableCostPerRun,
        netPerRun,
        netPerDay: netPerRun !== null && perDay !== null ? netPerRun * perDay : null,
        costGap: gap,
    };
}

/**
 * Order rows by a column, nulls last whichever way the sort runs.
 *
 * @param {Array<Object>} rows - From `buildDungeonRoiRows`
 * @param {string} column - A key of `ROI_SORT_COLUMNS`
 * @param {boolean} asc - Ascending
 * @returns {Array<Object>} A new array
 */
export function sortRoiRows(rows, column, asc) {
    const list = [...(rows || [])];
    const dir = asc ? 1 : -1;

    list.sort((a, b) => {
        if (column === 'dungeon') {
            const byName = String(a.dungeonName).localeCompare(String(b.dungeonName));
            if (byName !== 0) return byName * dir;
            return ((a.tier ?? 99) - (b.tier ?? 99)) * dir;
        }

        const av = a[column];
        const bv = b[column];
        const aMissing = !Number.isFinite(av);
        const bMissing = !Number.isFinite(bv);
        if (aMissing && bMissing) return 0;
        if (aMissing) return 1;
        if (bMissing) return -1;
        if (av === bv) return 0;
        return (av - bv) * dir;
    });

    return list;
}
