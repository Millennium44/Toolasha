/**
 * Cheapest Viable Food Solver
 *
 * Finds the cheapest food setup that still keeps you alive and out of mana
 * trouble at a zone — without changing what *kind* of food you run. Each of your
 * equipped food slots is a template: an HP-instant slot only ever tries other
 * HP-instant foods, an MP-over-time slot only other MP-over-time drinks, and
 * buff-only foods are never touched. The search varies the tier within each
 * type, so the slot structure that made your current setup work is preserved.
 *
 * The search is anchored at what you have equipped. If the current setup
 * survives, each slot walks DOWN one tier at a time within its type until
 * survival breaks, then settles on the last tier that held — so the answer is
 * always a downgrade path from your own setup, never a rebuild from scratch. If
 * the current setup does not survive, the failing dimension's slots (HP slots
 * for deaths, mana slots for running dry) climb a tier at a time until it does;
 * only when even the top tiers can't meet the bar do the targets relax to the
 * best achievable. Slots are walked in order, each fixed before the next moves,
 * so slots feeding the same budget (two mana sources) are measured against each
 * other's real choices. The final combination is one the search itself simmed
 * and passed. Cost gets one final say: within a type, anything restoring at
 * least the settled amount is equally survivable, so the cheapest per point
 * wins, with a confirming sim guarding the swap. And keeping your current food
 * always competes — if it's viable and no more expensive, that's the answer.
 *
 * Every rung is judged on one run, and the search keeps going down for as long as
 * a run comes back clean, so the tier it stops on is partly the one that got
 * lucky. The pick is therefore run again, longer, on random draws the search
 * never saw, before it is reported. A pick that does not hold there is given up
 * for the step before it, and the figures shown are the check's, not the search's.
 */

import { runSimulation } from './combat-sim-runner.js';
import { deriveSeed } from './engine/rng.js';
import { resolveItemPrice } from '../../utils/profit-helpers.js';

/** Food slot count for combat */
const FOOD_SLOTS = 3;

/** Out-of-mana time above this fraction of the run counts as running out */
const OOM_TOLERANCE = 0.005;

/** Deaths per hour under this count as not dying */
const DEATH_TOLERANCE = 0.005;

/** How many times longer than a search run the check of the pick simulates, and the least it does */
const CHECK_HOURS_MULTIPLIER = 2;
const CHECK_MIN_HOURS = 100;

/** Seed index of the first check run. A run's own chunks use indices from 0, so the check never replays them */
const CHECK_SEED_INDEX = 1000;

/**
 * Classify what a consumable restores and how it delivers it.
 * Two foods are interchangeable candidates only when they share this signature —
 * swapping an instant heal for a heal-over-time changes survival mechanics, not
 * just the amount, so tiers are only compared within a signature.
 * @param {Object} detail - consumableDetail from game data
 * @returns {string|null} e.g. 'hp_instant', 'mp_overtime', 'hpmp_instant'; null for buff-only
 */
export function restoreSignature(detail) {
    const hp = Number(detail?.hitpointRestore) > 0;
    const mp = Number(detail?.manapointRestore) > 0;
    if (!hp && !mp) return null;
    const overTime = (Number(detail?.recoveryDuration) || 0) > 0;
    return `${hp ? 'hp' : ''}${mp ? 'mp' : ''}_${overTime ? 'overtime' : 'instant'}`;
}

/**
 * Whether a resolved price is a figure to search on. A zero is unpriced (nothing quoted it) unless the player
 * typed it as a custom price: a farmed or gifted food really is free to them.
 * @param {number|null} price - `resolveItemPrice().price`
 * @param {boolean} custom - `resolveItemPrice().custom`
 * @returns {boolean}
 */
function isKnownPrice(price, custom) {
    if (!Number.isFinite(price)) return false;
    return price > 0 || (price === 0 && custom === true);
}

/**
 * Under test-server rules prices are the live market's and the live recipes': a food that costs something else there
 * (or only exists there) has no figure and is left unpriced, like an upgrade row. An overlay without its list of such
 * items counts as every item differing.
 * @param {Object} gameData - Game data payload
 * @param {string} hrid - Item hrid
 * @returns {boolean} True when the live price does not apply
 */
function testRulesUnpriced(gameData, hrid) {
    const preview = gameData?.testRulesPreview;
    if (!preview) return false;
    const divergent = preview.costDivergent;
    return !(divergent instanceof Set) || divergent.has(hrid);
}

/**
 * Build the candidate pools from game data, one per restore signature, each
 * sorted by restore amount ascending (the axis the binary search runs on).
 * @param {Object} gameData - Game data payload (itemDetailMap)
 * @returns {Map<string, Array<Object>>} signature → sorted priced entries
 */
export function buildConsumablePools(gameData) {
    const pools = new Map();

    for (const [hrid, item] of Object.entries(gameData?.itemDetailMap || {})) {
        const detail = item?.consumableDetail;
        if (!detail) continue;
        if (!(item.categoryHrid || '').includes('food')) continue;

        const signature = restoreSignature(detail);
        if (!signature) continue;

        if (testRulesUnpriced(gameData, hrid)) continue;
        const { price, custom, partial } = resolveItemPrice(hrid, { side: 'buy', context: 'profit' });
        // A partial craft cost counted an unpriced input as 0: not a price the search may rank on
        if (partial || !isKnownPrice(price, custom)) continue;

        const hpRestore = Number(detail.hitpointRestore) || 0;
        const mpRestore = Number(detail.manapointRestore) || 0;
        const totalRestore = hpRestore + mpRestore;

        if (!pools.has(signature)) pools.set(signature, []);
        pools.get(signature).push({
            hrid,
            name: item.name || hrid.split('/').pop().replace(/_/g, ' '),
            signature,
            hpRestore,
            mpRestore,
            totalRestore,
            price,
            pricePerPoint: price / totalRestore,
            triggers: detail.defaultCombatTriggers || null,
        });
    }

    for (const pool of pools.values()) {
        pool.sort((a, b) => a.totalRestore - b.totalRestore || a.pricePerPoint - b.pricePerPoint);
    }
    return pools;
}

/**
 * Build the buff-drink pools, one per buff family, each ordered weakest first.
 *
 * The food search above is a *cost floor* problem: keep the character alive,
 * pay as little as possible. Drinks are the opposite question — nothing about
 * them keeps you alive, they buy damage or drops or experience, and the answer
 * is a simulation rather than a survival threshold. So they do not belong in
 * the descent search; they belong in the candidate list, where an upgrade is
 * simulated and ranked against everything else you could change. This builds
 * the raw material for that, and the advisor decides what is combat-relevant.
 *
 * Families are keyed by the buff's `uniqueHrid`, which is exactly the game's
 * own rule for which drinks conflict: two coffees sharing a unique cannot both
 * be up, so "Attack Coffee → Super Attack Coffee" is a tier walk within one
 * family and never an extra slot.
 *
 * @param {Object} gameData - Game data payload (itemDetailMap)
 * @returns {Map<string, Array<Object>>} buff uniqueHrid → entries, ascending by item level
 */
export function buildBuffDrinkPools(gameData) {
    const pools = new Map();

    for (const [hrid, item] of Object.entries(gameData?.itemDetailMap || {})) {
        const detail = item?.consumableDetail;
        if (!detail) continue;
        const category = item.categoryHrid || '';
        if (!category.includes('drink') && !hrid.includes('coffee')) continue;
        // A drink with a restore is food wearing a drink's category; the food
        // search owns those, and they carry no buff to rank anyway
        if (Number(detail.hitpointRestore) > 0 || Number(detail.manapointRestore) > 0) continue;
        // A skilling tea cannot be drunk in combat (Wisdom Tea has a wisdom buff, but only Wisdom Coffee is a
        // combat drink); it also has no default combat triggers, which the sim engine needs
        const usableIn = detail.usableInActionTypeMap;
        if (usableIn && !usableIn['/action_types/combat']) continue;

        const buffs = (detail.buffs || []).filter(Boolean);
        if (buffs.length === 0) continue;
        const family = buffs[0].uniqueHrid;
        if (!family) continue;

        const { price, custom, partial } = resolveItemPrice(hrid, { side: 'buy', context: 'profit' });

        if (!pools.has(family)) pools.set(family, []);
        pools.get(family).push({
            hrid,
            name: item.name || hrid.split('/').pop().replace(/_/g, ' '),
            family,
            itemLevel: item.itemLevel || 0,
            buffTypes: buffs.map((buff) => buff.typeHrid).filter(Boolean),
            price: !testRulesUnpriced(gameData, hrid) && !partial && isKnownPrice(price, custom) ? price : null,
            triggers: detail.defaultCombatTriggers || null,
        });
    }

    for (const pool of pools.values()) {
        pool.sort((a, b) => a.itemLevel - b.itemLevel || a.hrid.localeCompare(b.hrid));
    }
    return pools;
}

/**
 * Cheapest entry (per restore point) that restores at least as much as a
 * reference, on every stat the reference restores. More restore never hurts
 * survival, so a higher tier that costs less per point is still viable — this is
 * where cost finally decides.
 * @param {Array<Object>} pool - Same-signature pool
 * @param {Object} reference - Minimum viable entry
 * @returns {Object} Chosen entry
 */
export function cheapestAtLeast(pool, reference) {
    let best = reference;
    for (const entry of pool) {
        if (entry.hpRestore < reference.hpRestore || entry.mpRestore < reference.mpRestore) continue;
        if (entry.pricePerPoint < best.pricePerPoint) best = entry;
    }
    return best;
}

/**
 * The strongest entry in a pool: most restored, ties to the cheaper per point.
 *
 * Ties are real — several foods restore the same amount at different prices —
 * and since more restore is the only thing being asked for, the tie has to be
 * broken by something. Cost is the same tiebreak the descent search ends on.
 *
 * @param {Array<Object>} pool - Same-signature pool from `buildConsumablePools`
 * @returns {Object|null} The top entry, or null for an empty pool
 */
export function strongestInPool(pool) {
    let best = null;
    for (const entry of pool || []) {
        if (!best) {
            best = entry;
            continue;
        }
        if (entry.totalRestore > best.totalRestore) best = entry;
        else if (entry.totalRestore === best.totalRestore && entry.pricePerPoint < best.pricePerPoint) best = entry;
    }
    return best;
}

/**
 * The same food you run, at the top of its tier.
 *
 * ## Why this exists
 *
 * Ranking every zone against the food you happen to be carrying does not answer
 * "which zone is best for me" — it answers "which zone tolerates my cheese".
 * A zone that would be excellent with proper food ranks badly because you died
 * in it eleven times, and the ranking then reads as a fact about the zone. This
 * substitutes the best food of each kind you already run, so the comparison is
 * about the zones.
 *
 * ## What "max tier" means here
 *
 * Per slot, and only within the slot's own restore signature — an HP-instant
 * slot gets the biggest HP-instant food, an MP slot the biggest MP food, and a
 * buff-only food is not touched at all, because it has no tier to climb and
 * swapping it would change what the loadout does rather than how strong it is.
 * Empty slots stay empty: an empty slot is a decision, not a low tier.
 *
 * Candidates come from {@link buildConsumablePools}, which is priced-only, so
 * the substitute is always something with a market — a food nobody sells would
 * both be unbuyable and cost the run nothing, quietly inflating profit/hr.
 *
 * Drinks are deliberately untouched. In this game's data the restoring
 * consumables — hitpoints and manapoints alike — are all `/item_categories/food`
 * and ride in the food slots; drinks are buff coffees with no restore, so they
 * have nothing to do with dying, which is the distortion being corrected. A
 * "best drink" is a damage/drops question the Upgrade tab already ranks.
 *
 * ## Level requirements
 *
 * There are none to respect. Consumables in this game's item data carry no
 * `levelRequirements` — that field lives on `equipmentDetail` and
 * `abilityBookDetail` only — so any food can be eaten by any character and the
 * substitute is never something the character could not actually use. Nothing
 * is capped, and nothing needs to be.
 *
 * Never a downgrade: a slot already at the top of its pool is left alone.
 * Triggers are the player's own where the slot had them, so only the tier
 * changes and not when the character eats.
 *
 * @param {Array<Object|null>} originalFood - The player's configured food slots
 * @param {Object} gameData - Game data payload (itemDetailMap)
 * @returns {{food: Array<Object|null>, swaps: Array<Object>}} New slots and what changed
 */
export function maxTierFoodSlots(originalFood, gameData) {
    const itemDetailMap = gameData?.itemDetailMap || {};
    const pools = buildConsumablePools(gameData);
    const food = Array.isArray(originalFood) ? [...originalFood] : [];
    const swaps = [];

    food.forEach((slot, index) => {
        const detail = slot?.hrid ? itemDetailMap[slot.hrid]?.consumableDetail : null;
        if (!detail) return; // empty slot, or an item this build knows nothing about
        const signature = restoreSignature(detail);
        if (!signature) return; // buff-only food: no tier to climb

        const equippedRestore = (Number(detail.hitpointRestore) || 0) + (Number(detail.manapointRestore) || 0);
        const best = strongestInPool(pools.get(signature));
        if (!best || best.hrid === slot.hrid || best.totalRestore <= equippedRestore) return;

        food[index] = { hrid: best.hrid, triggers: slot.triggers || best.triggers || null };
        swaps.push({
            index,
            signature,
            fromHrid: slot.hrid,
            fromName: itemDetailMap[slot.hrid]?.name || slot.hrid.split('/').pop().replace(/_/g, ' '),
            toHrid: best.hrid,
            toName: best.name,
        });
    });

    return { food, swaps };
}

/**
 * {@link maxTierFoodSlots} across a whole party, without touching the input.
 *
 * The DTOs handed in are the ones the panel will keep using and may well be the
 * editor's own objects, so players that change get a shallow copy with a new
 * food array and players that do not are passed through untouched.
 *
 * @param {Array<Object>} playerDTOs - Player DTOs bound for a simulation
 * @param {Object} gameData - Game data payload (itemDetailMap)
 * @returns {{playerDTOs: Array<Object>, swaps: Array<Object>}} Substituted DTOs and what changed
 */
export function applyMaxTierFood(playerDTOs, gameData) {
    const players = Array.isArray(playerDTOs) ? playerDTOs : [];
    const swaps = [];

    const substituted = players.map((dto) => {
        if (!dto) return dto;
        const { food, swaps: slotSwaps } = maxTierFoodSlots(dto.food, gameData);
        if (!slotSwaps.length) return dto;
        for (const swap of slotSwaps) swaps.push({ ...swap, playerHrid: dto.hrid || 'player1' });
        return { ...dto, food };
    });

    return { playerDTOs: substituted, swaps };
}

/**
 * Map the player's equipped food onto searchable slots. Each restore food slot
 * becomes a template bound to its signature's pool; buff-only foods and slots
 * whose type has no priced alternatives are left exactly as equipped.
 * @param {Array<Object|null>} originalFood - The player's configured food slots
 * @param {Object} itemDetailMap - Game item details
 * @param {Map<string, Array<Object>>} pools - From buildConsumablePools
 * @returns {Array<Object>} [{ index, signature, currentHrid, pool }]
 */
export function buildSearchSlots(originalFood, itemDetailMap, pools) {
    const slots = [];
    (originalFood || []).forEach((slot, index) => {
        const detail = slot?.hrid ? itemDetailMap?.[slot.hrid]?.consumableDetail : null;
        if (!detail) return;
        const signature = restoreSignature(detail);
        if (!signature) return; // buff-only food: never touched
        const pool = pools.get(signature) || [];
        if (pool.length === 0) return; // nothing priced of this type: keep as equipped
        slots.push({ index, signature, currentHrid: slot.hrid, pool });
    });
    return slots;
}

/**
 * Read the survival verdict out of a sim result.
 * @param {Object} simResult - SimResult
 * @param {string} playerHrid - Player HRID
 * @returns {{deathsPerHour: number, oomFraction: number}}
 */
export function readViability(simResult, playerHrid) {
    const simHours = (simResult?.simulatedTime || 0) / (3600 * 1e9) || 1;
    const deathsPerHour = (simResult?.deaths?.[playerHrid] || 0) / simHours;

    const oomStat = simResult?.playerRanOutOfManaTime?.[playerHrid];
    let oomTime = oomStat?.totalTimeForOutOfMana || 0;
    if (oomStat?.isOutOfMana) {
        oomTime += (simResult.simulatedTime || 0) - (oomStat.startTimeForOutOfMana || 0);
    }
    const oomFraction = simResult?.simulatedTime > 0 ? oomTime / simResult.simulatedTime : 0;

    return { deathsPerHour, oomFraction };
}

/**
 * Whether two death rates differ by more than their Poisson error, at 95%: the rule the Upgrade rows use
 * (`deathCountsDiffer`), for runs that need not be equally long.
 * @param {{deathsPerHour: number, hours: number}} a
 * @param {{deathsPerHour: number, hours: number}} b
 * @returns {boolean}
 */
export function deathRatesDiffer(a, b) {
    const variance = a.deathsPerHour / a.hours + b.deathsPerHour / b.hours;
    return Math.abs(a.deathsPerHour - b.deathsPerHour) > 1.96 * Math.sqrt(variance);
}

/**
 * The error of a run's out-of-mana share, from how it varied over the run: batch means over the run's equal time
 * chunks. Out-of-mana spells are short against a chunk, so the chunks are near enough independent.
 * @param {Object} simResult - SimResult with `timeChunks`
 * @param {string} playerHrid - Player HRID
 * @returns {number|null} Variance of the share, or null when the run has no chunks to measure it from
 */
export function oomShareVariance(simResult, playerHrid) {
    const chunks = simResult?.timeChunks;
    if (!Array.isArray(chunks) || chunks.length < 2) return null;
    const total = chunks.reduce((sum, chunk) => sum + (Number(chunk?.t) || 0), 0);
    if (!(total > 0)) return null;
    const out = (chunk) => Number(chunk?.oom?.[playerHrid]) || 0;
    const share = chunks.reduce((sum, chunk) => sum + out(chunk), 0) / total;
    const squares = chunks.reduce((sum, chunk) => sum + (out(chunk) - share * (Number(chunk?.t) || 0)) ** 2, 0);
    return ((chunks.length / (chunks.length - 1)) * squares) / total ** 2;
}

/**
 * Whether two out-of-mana shares differ by more than their run-to-run spread, at 95%. A run whose spread could not
 * be measured has nothing to allow for, so any difference counts.
 * @param {{oomFraction: number, oomVariance: number|null}} a
 * @param {{oomFraction: number, oomVariance: number|null}} b
 * @returns {boolean}
 */
export function oomSharesDiffer(a, b) {
    if (!Number.isFinite(a.oomVariance) || !Number.isFinite(b.oomVariance)) return a.oomFraction !== b.oomFraction;
    return Math.abs(a.oomFraction - b.oomFraction) > 1.96 * Math.sqrt(a.oomVariance + b.oomVariance);
}

/**
 * Consumable spend per hour implied by a sim result.
 * @param {Object} simResult - SimResult
 * @param {string} playerHrid - Player HRID
 * @param {Object} priceCache - hrid → unit price, or null when unresolved
 * @returns {number|null} Gold per hour, or null when positive spend is unpriced
 */
function consumableCostPerHour(simResult, playerHrid, priceCache) {
    const simHours = (simResult?.simulatedTime || 0) / (3600 * 1e9) || 1;
    const used = simResult?.consumablesUsed?.[playerHrid] || {};
    let total = 0;
    for (const [hrid, count] of Object.entries(used)) {
        if (!(count > 0)) continue;
        if (priceCache[hrid] === undefined) {
            const resolved = resolveItemPrice(hrid, { side: 'buy', context: 'profit' });
            priceCache[hrid] = !resolved.partial && Number.isFinite(resolved.price) ? resolved.price : null;
        }
        if (priceCache[hrid] === null) return null;
        total += (count / simHours) * priceCache[hrid];
    }
    return total;
}

/**
 * Slot payload for a chosen consumable. The slot keeps the triggers the player set on it (the tier changes, not
 * when the character eats, as {@link maxTierFoodSlots} does); a slot with none of its own gets the item's default
 * combat triggers so the sim eats it the way the game would out of the box.
 * @param {Object|null} entry - Pool entry
 * @param {Array<Object>|null} [ownTriggers] - The triggers on the player's slot, when it has any
 * @returns {Object|null} Food slot DTO
 */
function toSlot(entry, ownTriggers = null) {
    if (!entry) return null;
    return { hrid: entry.hrid, triggers: ownTriggers || entry.triggers };
}

/**
 * How many sims the food search will need, for progress accounting: the descent
 * from each equipped tier (worst case: every rung below it, plus the empty
 * rung), with slack for the repair climb, the price-swap confirmation and the
 * check of the pick.
 * @param {Object} gameData - Game data payload
 * @param {Array<Object|null>} [playerFood] - The player's configured food slots
 * @returns {number} Estimated sim count
 */
export function estimateFoodSimCount(gameData, playerFood = []) {
    const itemDetailMap = gameData?.itemDetailMap || {};
    const pools = buildConsumablePools(gameData);
    const slots = buildSearchSlots(playerFood, itemDetailMap, pools);
    const descentSteps = slots.reduce((sum, slot) => {
        const detail = itemDetailMap[slot.currentHrid]?.consumableDetail;
        const equippedRestore = (Number(detail?.hitpointRestore) || 0) + (Number(detail?.manapointRestore) || 0);
        const below = slot.pool.filter((entry) => entry.totalRestore < equippedRestore).length;
        return sum + below + 1;
    }, 0);
    return 3 + descentSteps;
}

/**
 * Find the cheapest food setup — keeping the player's food types per slot — that
 * avoids deaths and mana starvation.
 * @param {Object} params - { gameData, playerDTOs, playerIndex, zoneHrid, difficultyTier,
 *   hours, communityBuffs, seed, baselineResult }
 * @param {Function} [onProgress] - Called with { description }
 * @param {Object} [options] - { abortSignal: () => boolean }
 * @returns {Promise<Object|null>} Recommendation, or null when there is nothing to search
 */
export async function runFoodOptimization(params, onProgress, options = {}) {
    const { gameData, playerDTOs, playerIndex, zoneHrid, difficultyTier, hours, communityBuffs, seed, baselineResult } =
        params;
    const { abortSignal } = options;

    const playerHrid = playerDTOs[playerIndex].hrid;
    const itemDetailMap = gameData?.itemDetailMap || {};
    const originalFood = playerDTOs[playerIndex].food || [];
    const pools = buildConsumablePools(gameData);
    const searchSlots = buildSearchSlots(originalFood, itemDetailMap, pools);
    if (searchSlots.length === 0) return null;

    // Every price the search reads, taken now: sims finish over minutes, and a food priced when the sim that
    // used it finished could read a refresh as the cheaper setup
    const priceCache = {};
    for (const hrid of [
        ...originalFood.map((slot) => slot?.hrid),
        ...(playerDTOs[playerIndex].drinks || []).map((slot) => slot?.hrid),
        ...[...pools.values()].flatMap((pool) => pool.map((entry) => entry.hrid)),
    ]) {
        if (!hrid || priceCache[hrid] !== undefined) continue;
        if (testRulesUnpriced(gameData, hrid)) {
            priceCache[hrid] = null;
            continue;
        }
        const resolved = resolveItemPrice(hrid, { side: 'buy', context: 'profit' });
        priceCache[hrid] = !resolved.partial && Number.isFinite(resolved.price) ? resolved.price : null;
    }
    let simCount = 0;

    /**
     * Sim one assignment of the searchable slots. Untouched slots (buff foods,
     * types with no alternatives) always stay exactly as equipped.
     * @param {Map<number, Object|null>} choices - slot index → pool entry or null (slot emptied)
     * @param {string} label - Progress label
     * @param {Object} [run] - A run of its own length and seed; the search's when omitted
     * @returns {Promise<Object|null>} Trial record
     */
    const trial = async (choices, label, run = { hours, seed }) => {
        if (abortSignal?.()) return null;
        onProgress?.({ description: `Food: ${label}` });

        const dtos = JSON.parse(JSON.stringify(playerDTOs));
        const food = dtos[playerIndex].food || [];
        while (food.length < FOOD_SLOTS) food.push(null);
        for (const slot of searchSlots) {
            food[slot.index] = toSlot(choices.get(slot.index), originalFood[slot.index]?.triggers);
        }
        dtos[playerIndex].food = food;

        const simResult = await runSimulation(
            { gameData, playerDTOs: dtos, zoneHrid, difficultyTier, communityBuffs, ...run },
            null,
            // The analysis took over when its baseline started; preempting on every food trial would cancel
            // whatever else is simulating by now, a Lab room's badge for one
            { preempt: false }
        );
        simCount++;

        const { deathsPerHour, oomFraction } = readViability(simResult, playerHrid);
        return {
            label,
            hours: run.hours,
            deathsPerHour,
            oomFraction,
            oomVariance: oomShareVariance(simResult, playerHrid),
            costPerHour: consumableCostPerHour(simResult, playerHrid, priceCache),
        };
    };

    /**
     * The equipped item as a pool entry — the real entry when it's priced, or a
     * pseudo-entry (infinite price per point) when it isn't, so the search can
     * still anchor on it and any priced same-type equivalent wins the price pass.
     * @param {Object} slot - Search slot
     * @returns {Object} Entry for the equipped item
     */
    const equippedEntry = (slot) => {
        const inPool = slot.pool.find((entry) => entry.hrid === slot.currentHrid);
        if (inPool) return inPool;
        const detail = itemDetailMap[slot.currentHrid]?.consumableDetail || {};
        const hpRestore = Number(detail.hitpointRestore) || 0;
        const mpRestore = Number(detail.manapointRestore) || 0;
        return {
            hrid: slot.currentHrid,
            name: itemDetailMap[slot.currentHrid]?.name || slot.currentHrid.split('/').pop().replace(/_/g, ' '),
            signature: slot.signature,
            hpRestore,
            mpRestore,
            totalRestore: hpRestore + mpRestore,
            price: null,
            pricePerPoint: Infinity,
            triggers: detail.defaultCombatTriggers || null,
        };
    };

    // Anchor: every slot starts at exactly what's equipped
    const choices = new Map();
    for (const slot of searchSlots) choices.set(slot.index, equippedEntry(slot));

    let deathTarget = DEATH_TOLERANCE;
    let oomTarget = OOM_TOLERANCE;
    const viable = (record) => record.deathsPerHour <= deathTarget && record.oomFraction <= oomTarget;

    // Trial 0 is the current setup — free when the analysis baseline is available,
    // since the baseline sim ran this exact food on the same seed
    let record;
    if (baselineResult) {
        const viability = readViability(baselineResult, playerHrid);
        record = {
            label: 'current food',
            hours: (baselineResult.simulatedTime || 0) / (3600 * 1e9) || hours,
            deathsPerHour: viability.deathsPerHour,
            oomFraction: viability.oomFraction,
            oomVariance: oomShareVariance(baselineResult, playerHrid),
            costPerHour: consumableCostPerHour(baselineResult, playerHrid, priceCache),
        };
    } else {
        record = await trial(choices, 'current food');
        if (!record) return null;
    }
    const currentRecord = record;
    const trials = [record];

    // Repair climb: if the current setup fails, raise the failing dimension's
    // slots (HP types for deaths, mana types for running dry) one tier at a time
    // until it holds. Only when nothing is left to raise do the targets relax to
    // the best this food structure can do.
    let ceilingDies = false;
    let ceilingOoms = false;
    while (!viable(record)) {
        if (abortSignal?.()) return null;
        const needHp = record.deathsPerHour > deathTarget;
        const needMp = record.oomFraction > oomTarget;
        let raised = false;
        for (const slot of searchSlots) {
            if (!((needHp && slot.signature.includes('hp')) || (needMp && slot.signature.includes('mp')))) continue;
            const current = choices.get(slot.index);
            const next = slot.pool.find((entry) => entry.totalRestore > (current?.totalRestore ?? 0));
            if (next) {
                choices.set(slot.index, next);
                raised = true;
            }
        }
        if (!raised) {
            ceilingDies = record.deathsPerHour > DEATH_TOLERANCE;
            ceilingOoms = record.oomFraction > OOM_TOLERANCE;
            deathTarget = Math.max(deathTarget, record.deathsPerHour);
            oomTarget = Math.max(oomTarget, record.oomFraction);
            break;
        }
        record = await trial(choices, 'raising tiers to survive');
        if (!record) return null;
        trials.push(record);
    }
    let finalRecord = record;
    // Every combination that held, in order: what the check steps back through
    const held = [{ choices: new Map(choices), record }];

    // Descent: slot by slot, step down one tier at a time (ending at empty) until
    // survival breaks, then settle on the last tier that held. Slots are walked in
    // order and fixed as they settle, so a shared budget like mana is always
    // measured against the other slots' real choices — and every accepted step is
    // a combination that was actually simmed.
    for (const slot of searchSlots) {
        if (abortSignal?.()) break;
        const start = choices.get(slot.index);
        const ladder = [
            ...slot.pool.filter((entry) => entry.totalRestore < (start?.totalRestore ?? 0)).reverse(),
            null,
        ];
        for (const entry of ladder) {
            if (abortSignal?.()) break;
            const candidate = new Map(choices);
            candidate.set(slot.index, entry);
            const stepRecord = await trial(candidate, entry ? `trying ${entry.name}` : `slot ${slot.index + 1} empty`);
            if (!stepRecord) break;
            trials.push(stepRecord);
            if (!viable(stepRecord)) break;
            choices.set(slot.index, entry);
            finalRecord = stepRecord;
            held.push({ choices: new Map(choices), record: stepRecord });
        }
    }
    if (abortSignal?.()) return null;

    // Price pass: within each slot's type, anything restoring at least the settled
    // amount is equally survivable — swap to the cheapest per point. Swaps leave
    // the proven combination, so they get one confirming sim; if that fails
    // (noise), revert to the tiers the descent actually proved.
    const provenChoices = new Map(choices);
    let swapped = false;
    for (const slot of searchSlots) {
        const entry = choices.get(slot.index);
        if (!entry) continue;
        const cheaper = cheapestAtLeast(slot.pool, entry);
        if (cheaper.hrid !== entry.hrid) {
            choices.set(slot.index, cheaper);
            swapped = true;
        }
    }

    let final = finalRecord;
    if (swapped) {
        const confirm = await trial(choices, 'cheapest viable combination');
        if (!confirm && abortSignal?.()) return null;
        if (confirm) {
            trials.push(confirm);
            if (viable(confirm)) {
                final = confirm;
                held.push({ choices: new Map(choices), record: confirm });
            } else {
                // The cheaper same-or-better swap didn't hold up — keep the tiers
                // the descent actually proved
                for (const [index, entry] of provenChoices) choices.set(index, entry);
            }
        }
    }
    if (!final) return null;
    let finalChoices = choices;

    // The check: the pick again, longer, on draws the search never saw. The step it stopped on is partly the one
    // whose run came back clean by luck, so one that does not hold is given up for the step before it. When the
    // bar had to be relaxed, it is one run's own figure: there a pick fails only on clearly more deaths, or clearly
    // more time out of mana, whichever was relaxed.
    const isCurrent = (set) => searchSlots.every((slot) => set.get(slot.index)?.hrid === slot.currentHrid);
    const relaxed = deathTarget > DEATH_TOLERANCE;
    const oomRelaxed = oomTarget > OOM_TOLERANCE;
    const holds = (check) =>
        (check.oomFraction <= oomTarget || (oomRelaxed && !oomSharesDiffer(check, held[0].record))) &&
        (check.deathsPerHour <= deathTarget || (relaxed && !deathRatesDiffer(check, held[0].record)));
    let check = null;
    let checkFailed = false;
    let steppedBack = 0;
    for (let step = held.length - 1; step >= 0; step--) {
        finalChoices = held[step].choices;
        final = held[step].record;
        check = null;
        // The player's own food was not picked by a lucky run: nothing to check
        if (isCurrent(finalChoices)) break;
        check = await trial(finalChoices, 'checking the pick on fresh draws', {
            hours: Math.max(CHECK_MIN_HOURS, hours * CHECK_HOURS_MULTIPLIER),
            seed: deriveSeed(seed, CHECK_SEED_INDEX + steppedBack),
        });
        // Stopped before the pick was checked: no unchecked figure is handed out
        if (!check || abortSignal?.()) return null;
        trials.push(check);
        checkFailed = !holds(check);
        if (!checkFailed) break;
        if (step > 0) steppedBack++;
    }
    if (check) final = check;

    const slotName = (hrid) => itemDetailMap[hrid]?.name || hrid.split('/').pop().replace(/_/g, ' ');
    const currentItems = originalFood.filter(Boolean).map((slot) => slotName(slot.hrid));

    // Keeping the current food is always a candidate: if it's viable and no more
    // expensive than the searched pick, recommend leaving things alone.
    const keepCurrent =
        currentRecord.deathsPerHour <= deathTarget &&
        currentRecord.oomFraction <= oomTarget &&
        Number.isFinite(currentRecord.costPerHour) &&
        Number.isFinite(final.costPerHour) &&
        currentRecord.costPerHour <= final.costPerHour;

    const slots = searchSlots.map((slot) => {
        const choice = finalChoices.get(slot.index) ?? null;
        return {
            index: slot.index,
            fromHrid: slot.currentHrid,
            fromName: slotName(slot.currentHrid),
            hrid: choice?.hrid ?? null,
            name: choice?.name ?? null,
            hpRestore: choice?.hpRestore ?? 0,
            mpRestore: choice?.mpRestore ?? 0,
            changed: choice?.hrid !== slot.currentHrid,
        };
    });

    return {
        simCount,
        deathTarget,
        oomTarget,
        ceilingDies,
        ceilingOoms,
        keepCurrent,
        // How the pick was checked: null when it is the player's own food
        check: check
            ? {
                  hours: check.hours,
                  steppedBack,
                  failed: checkFailed,
                  // A pick that costs more is worth it only for the deaths it saves
                  fewerDeaths:
                      check.deathsPerHour < currentRecord.deathsPerHour && deathRatesDiffer(check, currentRecord),
              }
            : null,
        recommendation: {
            slots,
            costPerHour: final.costPerHour,
            deathsPerHour: final.deathsPerHour,
            oomFraction: final.oomFraction,
        },
        current: {
            items: currentItems,
            costPerHour: currentRecord.costPerHour,
            deathsPerHour: currentRecord.deathsPerHour,
            oomFraction: currentRecord.oomFraction,
        },
        trials,
    };
}
