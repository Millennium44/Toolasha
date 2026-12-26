/**
 * Enhancement carried through an upgrade craft.
 *
 * Crafting an upgrade item (a recipe with an `upgradeItemHrid`) from an enhanced copy carries
 * part of that copy's level to the output. The game's own recipe panel states the rule: "70% of
 * enhancement levels transferred. Decimals grant chance of 1 extra level", and for a recipe
 * flagged `retainAllEnhancement` (refining) "All enhancement levels transferred". The panel
 * shows `floor(0.7 × level)`; the fractional part is the chance of one more level.
 *
 * Rule adapted from Milkonomy by luyh7 (MIT) - `src/calculator/manufacture.ts`, `targetLevel` and
 * `productList` - and checked against the game client's recipe panel. See
 * docs/THIRD-PARTY-LICENSES.md.
 */

/**
 * The levels an upgrade craft can output and how likely each is.
 *
 * @param {number} inputLevel - Enhancement level of the upgrade item consumed
 * @param {Object} [options]
 * @param {boolean} [options.retainAll=false] - The recipe keeps the full level (`retainAllEnhancement`)
 * @returns {Array<{level: number, weight: number}>} One entry for a whole target level, two
 *   (floor and ceil) when the target has a fractional part; weights sum to 1
 */
export function upgradeOutputLevels(inputLevel, { retainAll = false } = {}) {
    const level = Number.isFinite(inputLevel) && inputLevel > 0 ? inputLevel : 0;
    if (level === 0) return [{ level: 0, weight: 1 }];
    if (retainAll) return [{ level, weight: 1 }];

    // Two decimals, as the 70% of a whole level only ever has one and float noise should not
    // turn 2.1 into 2.0999999 and a chance of 0.0999999
    const target = Math.round(level * 0.7 * 100) / 100;
    const floor = Math.floor(target);
    const chanceUp = Math.round((target - floor) * 100) / 100;
    if (chanceUp === 0) return [{ level: floor, weight: 1 }];
    return [
        { level: floor, weight: 1 - chanceUp },
        { level: floor + 1, weight: chanceUp },
    ];
}

/** The highest base level a craft is priced from */
const MAX_BASE_LEVEL = 20;

/**
 * What an upgrade craft costs to finish at a target level, for each level it can land on.
 *
 * Landing below the target leaves an enhance from there (`finishCost`), at the target nothing. Landing
 * above it counts as reaching it, with no credit for the extra levels.
 *
 * @param {number} baseLevel - Level of the base consumed
 * @param {number} targetLevel - Level wanted
 * @param {function(number): (number|null)} finishCost - Cost of enhancing the crafted item from a level to the target
 * @returns {{baseLevel: number, targetLevel: number, landings: Array<{level: number, weight: number,
 *   finishCost: number}>, finish: number, worstFinish: number, noEnhanceChance: number}|null} `finish` is the
 *   weighted cost; null when a landing's finish has no price (unknown, never free)
 */
export function upgradeLandingCosts(baseLevel, targetLevel, finishCost) {
    const landings = [];
    let finish = 0;
    let worstFinish = 0;
    let noEnhanceChance = 0;
    for (const { level, weight } of upgradeOutputLevels(baseLevel)) {
        const cost = level >= targetLevel ? 0 : finishCost(level);
        if (!Number.isFinite(cost) || cost < 0) return null;
        landings.push({ level, weight, finishCost: cost });
        finish += weight * cost;
        worstFinish = Math.max(worstFinish, cost);
        if (level >= targetLevel) noEnhanceChance += weight;
    }
    return { baseLevel, targetLevel, landings, finish, worstFinish, noEnhanceChance };
}

/**
 * The cheapest level to buy the base of a non-retaining upgrade craft at, for an enhanced target.
 *
 * Pure: every price is the caller's, so each surface keeps its own bench, protection rule and book side.
 * A level with no base price, or one landing that cannot be priced, is skipped. A level whose base and
 * inputs alone reach the best total is not finished, so the enhancing runs are only solved where they count.
 *
 * @param {Object} args
 * @param {number} args.targetLevel - Level wanted, above 0
 * @param {number|null} args.inputsCost - The craft's other inputs, for one output
 * @param {function(number): (number|null)} args.basePrice - Price of the base at a level, for one output
 * @param {function(number): (number|null)} args.finishCost - See {@link upgradeLandingCosts}
 * @param {number} [args.minBaseLevel=1] - 0 to let the plain base compete too
 * @param {number} [args.below=Infinity] - Only a total under this is of interest
 * @returns {Object|null} {@link upgradeLandingCosts} plus `basePrice`, `inputsCost`, `cost` (expected) and
 *   `worstCost`; null when nothing is priced under `below`
 */
export function cheapestEnhancedBase({
    targetLevel,
    inputsCost,
    basePrice,
    finishCost,
    minBaseLevel = 1,
    below = Infinity,
}) {
    if (!(targetLevel > 0) || !Number.isFinite(inputsCost) || inputsCost < 0) return null;
    const solved = new Map();
    const finishFrom = (level) => {
        if (!solved.has(level)) solved.set(level, finishCost(level));
        return solved.get(level);
    };
    let best = null;
    for (let level = minBaseLevel; level <= MAX_BASE_LEVEL; level++) {
        const price = basePrice(level);
        if (!Number.isFinite(price) || !(price > 0)) continue;
        const spent = price + inputsCost;
        if (spent >= (best?.cost ?? below)) continue;
        const landed = upgradeLandingCosts(level, targetLevel, finishFrom);
        const cost = landed ? spent + landed.finish : null;
        if (cost === null || cost >= (best?.cost ?? below)) continue;
        best = { ...landed, basePrice: price, inputsCost, cost, worstCost: spent + landed.worstFinish };
    }
    return best;
}

/**
 * Where an upgrade craft lands, in words: "always +7", "30% +7, else enhance from +6".
 * @param {{targetLevel: number, landings: Array<{level: number, weight: number}>}} landed - From
 *   {@link upgradeLandingCosts}
 * @returns {string} Plain text
 */
export function upgradeLandingText({ targetLevel, landings }) {
    const [low, high] = landings;
    const odds = ({ level, weight }) => `${Math.round(weight * 100)}% +${level}`;
    if (!high) {
        if (low.level >= targetLevel) return `always +${low.level}`;
        return low.level > 0 ? `always +${low.level}, then enhance from there` : 'then enhance from +0';
    }
    if (low.level >= targetLevel) return `${odds(low)}, ${odds(high)}`;
    if (high.level >= targetLevel) {
        return `${odds(high)}, else enhance from +${low.level}`;
    }
    return `${odds(low)}, ${odds(high)}, then enhance from there`;
}
