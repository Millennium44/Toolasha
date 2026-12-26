/**
 * Dungeon Chest Risk-of-Ruin Adapter
 *
 * Builds a per-open cost/payout model for a dungeon chest, for the risk-of-ruin engine.
 *
 * A single chest open's payout is the SUM of many independent per-drop-entry
 * Bernoulli(dropRate) x Uniform(minCount, maxCount) draws (openableLootDropMap) - not one
 * categorical pick. The exact combined distribution has combinatorially many outcomes and
 * isn't enumerable in closed form, so a large empirical sample of realized payouts (drawn via
 * sampleChestPayouts) stands in as the outcome distribution for both:
 * - The Monte Carlo simulation itself (a bootstrap resample of the true distribution, valid
 *   for a large enough sample size, and the only form that's plain structured-clone-safe data
 *   a Web Worker can consume without access to dataManager/marketAPI/expectedValueCalculator).
 * - The Lundberg bound, which needs a discrete outcome-distribution input.
 *
 * Every real dungeon chest has at least one dropRate === 1 entry (essence + tokens on regular
 * chests, a refinement shard on refinement chests), so the payout floor is never actually 0 —
 * getMinimumGuaranteedPayout() computes that floor from the drop table directly rather than
 * assuming it.
 */

import dataManager from '../../core/data-manager.js';
import { getKeyUnitCost } from '../key-cost.js';
import { expectedValueCalculator } from '../bundle-bridge.js';
import { calculatePriceAfterTax } from '../profit-helpers.js';
import { createSeededRng, drawFromDistribution } from '../risk-of-ruin-engine.js';
import {
    DUNGEON_CHEST_ENTRY_KEYS as DUNGEON_ENTRY_KEYS,
    DUNGEON_CHEST_CHEST_KEYS as DUNGEON_CHEST_KEYS,
} from '../dungeon-keys.js';

const COIN_HRID = '/items/coin';
/** Large enough that every live chest drop rate (the rarest is 0.03%) is a whole number of opens in it */
const DEFAULT_EMPIRICAL_SAMPLE_SIZE = 10000;

/**
 * What one key costs the player, per the key pricing setting.
 *
 * Zero only when nothing can price the key at all — `getKeyUnitCost` already
 * refuses to invent a number, and a chest whose key is unpriceable is better
 * modelled as free than as an arbitrary guess at its cost.
 *
 * @param {string} keyHrid - Key item HRID
 * @returns {number} Gold per key
 */
function getKeyPrice(keyHrid) {
    return getKeyUnitCost(keyHrid) ?? 0;
}

/**
 * The keys one chest needs that nothing can price (no quote, no recipe). Their cost is modelled as
 * free above, which understates the loss per open, so a caller that reports a ruin probability
 * refuses to run while this is not empty rather than showing an optimistic figure.
 * @param {string} containerHrid
 * @returns {string[]} Display names of the unpriced keys
 */
export function getUnpricedChestKeys(containerHrid) {
    const unpriced = [];
    for (const keyHrid of [DUNGEON_ENTRY_KEYS[containerHrid], DUNGEON_CHEST_KEYS[containerHrid]]) {
        if (keyHrid && getKeyUnitCost(keyHrid) === null) {
            unpriced.push(dataManager.getItemDetails(keyHrid)?.name || keyHrid);
        }
    }
    return unpriced;
}

/**
 * Gold cost to open one chest: entry key (regular, non-refinement chests only) + chest key,
 * priced via the existing profitCalc_keyPricingMode setting — the same model
 * combat-stats-calculator.js's calculateKeyCosts() already uses, resolved through
 * `utils/key-cost.js` so the craft and synced modes mean here what they mean there.
 * @param {string} containerHrid
 * @returns {number}
 */
export function getChestOpenCost(containerHrid) {
    let cost = 0;

    const entryKeyHrid = DUNGEON_ENTRY_KEYS[containerHrid];
    if (entryKeyHrid) cost += getKeyPrice(entryKeyHrid);

    const chestKeyHrid = DUNGEON_CHEST_KEYS[containerHrid];
    if (chestKeyHrid) cost += getKeyPrice(chestKeyHrid);

    return cost;
}

/**
 * Breaks getChestOpenCost() down into its individual key line items, for display in a
 * cost-transparency UI.
 * @param {string} containerHrid
 * @returns {{
 *   entryKey: {hrid: string, name: string, price: number}|null,
 *   chestKey: {hrid: string, name: string, price: number}|null,
 *   total: number,
 * }}
 */
export function getChestCostBreakdown(containerHrid) {
    const entryKeyHrid = DUNGEON_ENTRY_KEYS[containerHrid];
    const chestKeyHrid = DUNGEON_CHEST_KEYS[containerHrid];

    const entryKey = entryKeyHrid
        ? {
              hrid: entryKeyHrid,
              name: dataManager.getItemDetails(entryKeyHrid)?.name || entryKeyHrid,
              price: getKeyPrice(entryKeyHrid),
          }
        : null;
    const chestKey = chestKeyHrid
        ? {
              hrid: chestKeyHrid,
              name: dataManager.getItemDetails(chestKeyHrid)?.name || chestKeyHrid,
              price: getKeyPrice(chestKeyHrid),
          }
        : null;

    return {
        entryKey,
        chestKey,
        total: (entryKey?.price || 0) + (chestKey?.price || 0),
    };
}

/**
 * Price a realized drop (a specific item + count that has already been determined to occur),
 * applying the same coin/tradeable/tax rules expected-value-calculator.js uses.
 * @param {string} itemHrid
 * @param {number} count
 * @returns {number|null} Gold value, or null if no price data is available for this item.
 */
function priceRealizedDrop(itemHrid, count) {
    if (count <= 0) return 0;

    const resolved = expectedValueCalculator()?.resolveSellSideValue(itemHrid) ?? null;
    if (resolved === null) return null;

    if (itemHrid === COIN_HRID) return count * resolved.value;

    const itemDetails = dataManager.getItemDetails(itemHrid);
    const canBeSold = itemDetails?.isTradable === true;
    return canBeSold && resolved.needsTax ? calculatePriceAfterTax(resolved.value) * count : count * resolved.value;
}

/**
 * Draw realized payouts for opening the given chest `sampleSize` times. Prices each triggered drop
 * the same way expected-value-calculator.js's getDropBreakdown() prices its average — tax-aware
 * sell side, with coin/cowbell/dungeon-token/nested-container special cases handled by
 * resolveSellSideValue() — but against the actually-realized random count, not the average.
 *
 * Each drop row is stratified: its rolls are spread evenly over [0, 1) and dealt to the opens in a
 * random order, so a row lands within one hit of its exact share of the sample. Independent rolls left
 * a 1-in-1,000 drop at anywhere from 1 to 10 hits in 5,000, which moved a chest's average payout by up
 * to 8%, with nothing on screen to say so.
 * @param {string} containerHrid
 * @param {number} sampleSize
 * @param {function(): number} rng
 * @returns {Float64Array} One payout per open
 */
function sampleChestPayouts(containerHrid, sampleSize, rng) {
    const payouts = new Float64Array(sampleSize);
    const dropTable = dataManager.getInitClientData()?.openableLootDropMap?.[containerHrid];
    if (!dropTable) return payouts;

    const strata = Array.from({ length: sampleSize }, (_, i) => i);
    for (const drop of dropTable) {
        const dropRate = drop.dropRate || 0;
        const minCount = drop.minCount || 0;
        const maxCount = drop.maxCount || 0;
        if (dropRate <= 0 || (minCount <= 0 && maxCount <= 0)) continue;
        const unitValue = priceRealizedDrop(drop.itemHrid, 1) || 0;

        for (let i = sampleSize - 1; i > 0; i--) {
            const j = Math.floor(rng() * (i + 1));
            [strata[i], strata[j]] = [strata[j], strata[i]];
        }
        for (let i = 0; i < sampleSize; i++) {
            const roll = (strata[i] + rng()) / sampleSize;
            if (roll >= dropRate) continue;
            // Given a hit, roll / dropRate is itself uniform on [0, 1): the count comes from the same roll
            const share = dropRate < 1 ? roll / dropRate : roll;
            payouts[i] += unitValue * (minCount + Math.floor(share * (maxCount - minCount + 1)));
        }
    }

    return payouts;
}

/**
 * Draw one realized payout value for opening the given chest once.
 * @param {string} containerHrid
 * @param {function(): number} rng
 * @returns {number}
 */
export function drawChestPayout(containerHrid, rng) {
    return sampleChestPayouts(containerHrid, 1, rng)[0];
}

/**
 * The lowest payout a single chest open can ever produce: the sum of every drop table entry
 * that's guaranteed (dropRate === 1) at its minimum count, since a real chest's guaranteed
 * drops (essence + tokens on regular chests, a refinement shard on refinement chests) mean the
 * true floor is never 0 — every drop entry with dropRate < 1 is assumed to whiff in the
 * worst case, but the dropRate === 1 entries always fire.
 * @param {string} containerHrid
 * @returns {number}
 */
export function getMinimumGuaranteedPayout(containerHrid) {
    const initData = dataManager.getInitClientData();
    const dropTable = initData?.openableLootDropMap?.[containerHrid];
    if (!dropTable) return 0;

    let payout = 0;
    for (const drop of dropTable) {
        if (drop.dropRate !== 1) continue;
        payout += priceRealizedDrop(drop.itemHrid, drop.minCount || 0) || 0;
    }

    return payout;
}

/**
 * Build the full risk-of-ruin model for repeatedly opening one chest type. The Monte Carlo
 * simulation draws from the same empirical outcomeDistribution used for the Lundberg bound,
 * rather than rolling the drop table live every step (see module docblock for why).
 * @param {string} containerHrid
 * @param {Object} [options]
 * @param {number} [options.sampleSize] - Empirical sample count backing both the simulation and
 *   the Lundberg bound.
 * @param {number} [options.rngSeed] - Seed for the empirical sample.
 * @returns {{
 *   cost: number,
 *   minimumGuaranteedPayout: number,
 *   maxSinglePossibleLoss: number,
 *   stepFn: function(state: Object, rng: function(): number): Object,
 *   outcomeDistribution: Array<{prob: number, net: number}>,
 * }}
 */
export function buildDungeonChestModel(
    containerHrid,
    { sampleSize = DEFAULT_EMPIRICAL_SAMPLE_SIZE, rngSeed = 1 } = {}
) {
    const cost = getChestOpenCost(containerHrid);
    const minimumGuaranteedPayout = getMinimumGuaranteedPayout(containerHrid);

    const outcomeDistribution = Array.from(
        sampleChestPayouts(containerHrid, sampleSize, createSeededRng(rngSeed)),
        (payout) => ({ prob: 1 / sampleSize, net: payout - cost })
    );

    return {
        cost,
        minimumGuaranteedPayout,
        maxSinglePossibleLoss: Math.max(0, cost - minimumGuaranteedPayout),
        stepFn: (state, rng) => ({ balance: state.balance + drawFromDistribution(outcomeDistribution, rng).net }),
        outcomeDistribution,
    };
}
