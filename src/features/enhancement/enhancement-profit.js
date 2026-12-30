/**
 * Enhancement profit / luck math
 *
 * Two readings of an enhancement session, kept as pure functions so the
 * arithmetic can be tested without a DOM:
 *
 *  - cost vs expected (luck): what this run actually paid against what the
 *    prediction expected it to pay, holding unit prices at this run's own — so
 *    the gap is attempt/protection luck, not market drift.
 *  - value vs cost (worth it): the +N item's resale value minus the +0 base you
 *    gave up minus what you spent — did enhancing it pay off.
 */

import { MARKET_TAX, floorPriceAfterTax } from '../../utils/profit-constants.js';
import { deriveUnpricedInput, getGapAttempts, getMirrorUsage, getProtectionUsage } from './enhancement-session.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';

/**
 * Whether any consumed material or protection was recorded with no price. Tracking
 * retains consumed quantities when a market, production, and vendor price are all
 * absent, so the tracked total leaves that input out and every figure built on it
 * (cost vs expected, value vs cost) would be wrong in the player's favor. One
 * check shared by both so they cannot drift.
 *
 * @param {Object} session - Live enhancement session
 * @returns {boolean}
 */
export function hasUnpricedInput(session) {
    return deriveUnpricedInput(session);
}

/**
 * Cost this run paid vs the prediction's expected cost, at this run's own unit
 * prices. Whole-session; returns null when it cannot be read honestly:
 *  - no attempts or no stored prediction,
 *  - an extended (multi-leg) session, where the prediction covers only the last
 *    leg but the tracked cost covers every leg.
 *
 * @param {Object} session - Live enhancement session
 * @param {{attempts: number, protections: number}} [leg] - current-leg counters
 * @param {{expectedAttempts: number, expectedProtections: number}|null} [summed] - expectation
 *   summed over a multi-leg session's legs (see summedLegPredictions); it covers the whole session
 * @returns {{actualCost:number, expectedCost:number, diff:number, factor:number,
 *   materialActual:number, materialExpected:number, protActual:number,
 *   protExpected:number, hasProt:boolean}|null}
 */
export function costVsExpected(session, leg = null, summed = null) {
    const predictions = summed || session?.predictions;
    const totalAttempts = session?.totalAttempts || 0;
    if (!predictions || totalAttempts <= 0) return null;
    // Cost is tracked per session, not per leg — only compare when the whole
    // session is a single leg, or the expected (one leg) undercounts the actual.
    if (!summed && leg && leg.attempts !== totalAttempts) return null;

    // Unrounded where the prediction carries it: a short run's 1.4 attempts or 0.4 protections, read as 1 and 0,
    // put its expected cost well off
    const expAtt = predictions.expectedAttemptsExact ?? (predictions.expectedAttempts || 0);
    const expProt = predictions.expectedProtectionsExact ?? (predictions.expectedProtections || 0);
    if (expAtt <= 0) return null;

    const materialActual = Object.values(session.materialCosts || {}).reduce((sum, m) => sum + (m.totalCost || 0), 0);
    const coinActual = session.coinCost || 0;
    // Mirrors are spent per attempt like the base-item copy beside them; only protections are per protect
    const mirrorActual = getMirrorUsage(session).cost;
    const { cost: protActual, count: protCount } = getProtectionUsage(session);

    if (hasUnpricedInput(session)) return null;

    // Materials and coins are spent per attempt; protection per protect.
    const perAttempt = (materialActual + coinActual + mirrorActual) / totalAttempts;
    const protUnit = protCount > 0 ? protActual / protCount : 0;

    const materialExpected = perAttempt * expAtt;
    const protExpected = protUnit * expProt;
    const expectedCost = materialExpected + protExpected;
    const actualCost = materialActual + coinActual + mirrorActual + protActual;
    if (expectedCost <= 0) return null;

    return {
        actualCost,
        expectedCost,
        diff: expectedCost - actualCost, // positive → came in below expected (lucky)
        factor: actualCost / expectedCost,
        materialActual: materialActual + coinActual + mirrorActual,
        materialExpected,
        protActual,
        protExpected,
        hasProt: protCount > 0 || expProt > 0,
    };
}

/** Marketplace sell fee — the cut taken when a listing fills. */
export const MARKET_SELL_TAX = MARKET_TAX;

/**
 * Whether the enhanced item is worth more than it cost to make: the +N resale
 * value (after the market sell fee) minus the piece the session started from
 * minus what was spent. Answers "was enhancing this worth it vs just selling
 * what I put on the bench?".
 *
 * The piece given up is the one at the session's start level, not +0: a session
 * that picks up a +5 only spends from +5, so netting that spend against a +0
 * leaves the +0 to +5 path out of the cost entirely.
 *
 * @param {Object} session - Live enhancement session
 * @param {(hrid: string, level: number) => ({price:number|null, estimated?:boolean}|null)} getPrices
 *   - What the piece sells for at a level on the player's own Sell side (profit pricing mode, patient tick),
 *   injected for testability; `estimated` marks a price filled in from the official value map
 * @param {number} [sellTax] - Fraction taken on a sale; `MARKET_SELL_TAX`, or `0` for the
 *   current Iron Cow character, which has no market access to sell an enhanced piece on
 * @param {Object} [options]
 * @param {number} [options.level] - Where the piece stands, when that is not the session's `currentLevel`
 * @param {boolean} [options.anyLevel] - Read a piece at +0, and one back at its start level, too. The latter is the
 *   same piece whatever it sells for, so its net is what was spent, prices or none (`flat` is set)
 * @returns {{level:number, baseLevel:number, spent:number, valueN:number|null, value0:number|null,
 *   netN:number, net0:number, net:number|null, sellTax:number, gapAttempts:number}|null} null when an input was unpriced; `value0` is the sale price at `baseLevel`, the session's start level; `gapAttempts` is how many attempts a
 *   reload gap missed, whose cost is not in `spent` (so `net` is at most the true figure)
 */
export function valueVsCost(
    session,
    getPrices,
    sellTax = isIronCowCharacter() ? 0 : MARKET_SELL_TAX,
    { level = session?.currentLevel || 0, anyLevel = false } = {}
) {
    if (!session?.itemHrid) return null;
    if (level <= 0 && !anyLevel) return null;
    // The spent figure would leave the unpriced input out and overstate the net
    if (hasUnpricedInput(session)) return null;

    const baseLevel = Math.max(0, Number(session.startLevel) || 0);
    const spent = session.totalCost || 0;
    // Attempts made while no page was watching are neither counted nor costed, so `spent` is short by their cost
    const gapAttempts = getGapAttempts(session);
    if (anyLevel && level === baseLevel) {
        return {
            level,
            baseLevel,
            spent,
            valueN: null,
            value0: null,
            net: 0 - spent,
            sellTax,
            gapAttempts,
            flat: true,
        };
    }
    const nPrices = getPrices?.(session.itemHrid, level) || null;
    const basePrices = getPrices?.(session.itemHrid, baseLevel) || null;
    // A price filled in from the official value map (nobody lists on that side) is an estimate, not what the
    // piece would fetch: a net built on it would read as a sale price. It counts as no price.
    const valueN = nPrices?.estimated === true ? null : (nPrices?.price ?? null);
    const value0 = basePrices?.estimated === true ? null : (basePrices?.price ?? null);

    if (valueN == null || value0 == null)
        return { level, baseLevel, spent, valueN, value0, net: null, sellTax, gapAttempts };
    // Each piece is one listing, and the game pays floor(price * 0.96) for it
    const netN = floorPriceAfterTax(valueN, sellTax);
    const net0 = floorPriceAfterTax(value0, sellTax);
    return {
        level,
        baseLevel,
        spent,
        valueN,
        value0,
        netN,
        net0,
        net: netN - net0 - spent,
        sellTax,
        gapAttempts,
    };
}
