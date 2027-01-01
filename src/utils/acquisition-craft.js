/** Craft and enhance-a-lower-copy candidates for one target, with explicit inventory and injected services. */
import { heldCopyPremium, priceAcquisitionRoute } from './acquisition-route.js';
import { cheapestEnhancedBase, upgradeLandingCosts } from './upgrade-enhancement.js';

/**
 * Whether a copy already held at a level makes buying another there ambiguous to shop for: the missing count
 * would take the held one.
 * @param {Array<Object>} copies - The context's copies
 * @param {string} itemHrid - Item bought
 * @param {number} level - Level bought
 * @returns {boolean}
 */
function heldAtLevel(copies, itemHrid, level) {
    return copies.some((copy) => copy.itemHrid === itemHrid && copy.level === level && copy.usable !== false);
}

/**
 * The held copy at or below a level that sells for the most, among those a route could spend: one marked `kept`,
 * worn and staying on, or with no sale figure sets no floor.
 */
function floorCopyUpTo(copies, itemHrid, level) {
    let best = null;
    for (const copy of copies) {
        if (copy.itemHrid !== itemHrid || copy.usable === false || copy.kept || !(copy.level <= level)) continue;
        if (copy.sale > (best?.sale ?? 0)) best = copy;
    }
    return best;
}

/**
 * A priced route whose bought copy is counted no cheaper than a held one of that level or lower: `counted`, which only choosing
 * between routes reads, is raised. `cash`, `gross`, `real` and the bill stay at the market's price. `heldFloor`
 * names the held copy even when it raises nothing, as a caller with its own sale figure applies the same rule.
 */
function withHeldFloor(route, floor) {
    if (!floor?.copy || !Number.isFinite(route.real)) return route;
    const { copy, price, premium, share = 1 } = floor;
    return {
        ...route,
        counted: route.real + premium,
        heldFloor: { itemHrid: copy.itemHrid, level: copy.level, price, share },
    };
}

/**
 * The ways to an enhanced target from a lower copy of the same item, bought or held, and the enhance from there.
 *
 * Every price is the caller's: `listed` answers only what is really for sale, and `enhance` is the same expected
 * cost the Craft routes finish with. A copy marked `kept` is never spent, and `canBuyBase` false buys nothing.
 * When the cheapest one to buy sits at a level already held, the cheapest clear one is returned beside it.
 * @param {Object} context - target {itemHrid, level}, copies, sellIds and `canBuyBase`
 * @param {Object} services - listed (or buy) and enhance callbacks, and optionally `opensCopy`: whether the player
 *   can be taken to that held copy (one they cannot is `ambiguous`)
 * @returns {Array<Object>} Priced `enhance` routes, each with `fromLevel`, `finish` and `baseAcquisition`
 */
export function lowerCopyRoutes(context, services) {
    const { target, copies = [] } = context;
    if (!(target.level > 0)) return [];
    const { itemHrid } = target;
    const priceOf = services.listed || services.buy;
    const finishes = new Map();
    const finishFrom = (from) => {
        if (!finishes.has(from)) finishes.set(from, services.enhance(itemHrid, from, target.level));
        const cost = finishes.get(from);
        return Number.isFinite(cost) && cost >= 0 ? cost : null;
    };
    const floorAt = (level, price) => {
        const copy = floorCopyUpTo(copies, itemHrid, level);
        return copy ? { copy, price, premium: heldCopyPremium(copy.sale, price) } : null;
    };
    const cheapest = (skip) => {
        let best = null;
        let bestCounted = Infinity;
        for (let level = 0; level < target.level; level++) {
            if (skip(level)) continue;
            const price = priceOf(itemHrid, level);
            if (!Number.isFinite(price) || !(price > 0)) continue;
            const floor = floorAt(level, price);
            const counted = price + (floor?.premium || 0);
            // A copy that alone reaches the best total is not worth solving the enhance for
            if (counted >= bestCounted) continue;
            const finish = finishFrom(level);
            if (finish === null || counted + finish >= bestCounted) continue;
            bestCounted = counted + finish;
            best = { gross: price + finish, finish, fromLevel: level, ...(floor ? { floor } : {}) };
        }
        return best;
    };
    const options = [];
    if (context.canBuyBase !== false) {
        const held = (level) => heldAtLevel(copies, itemHrid, level);
        const best = cheapest(() => false);
        if (best) options.push({ ...best, consumed: [], baseAcquisition: 'buy', ambiguous: held(best.fromLevel) });
        const clear = best && held(best.fromLevel) ? cheapest(held) : null;
        if (clear) options.push({ ...clear, consumed: [], baseAcquisition: 'buy', ambiguous: false });
    }
    for (const copy of copies) {
        if (copy.itemHrid !== itemHrid || copy.usable === false || copy.kept || !(copy.level < target.level)) continue;
        const finish = finishFrom(copy.level);
        if (finish === null) continue;
        options.push({
            gross: finish,
            finish,
            fromLevel: copy.level,
            consumed: [{ id: copy.id, share: 1 }],
            baseAcquisition: 'owned',
            ambiguous: services.opensCopy?.(copy) === false,
        });
    }
    return options.map(({ floor, ...option }) =>
        withHeldFloor(priceAcquisitionRoute({ id: 'enhance', ...option }, context), floor)
    );
}

/**
 * Calculate Craft alternatives, retaining bought and owned bases until real-cost
 * comparison. Recipes arrive with Artisan-adjusted inputs, never live state.
 * `material` returns {cost, eligibility}; `enhance` returns number|null.
 *
 * A recipe that keeps only part of the base's level makes an enhanced target too: from a base bought or held
 * at some level, plus the enhance from wherever the craft lands. Those routes carry `landing`. The plain +0
 * base competes with the enhanced ones there, bought or held. So does a +0 crafted fresh for it (`freshBase`),
 * whose bill is what its own plan buys. It is `unshoppable` when that craft is not known to be possible, or a +0
 * is held, which the shopping would use instead (`ambiguous` too then). It comes last, so a tie keeps the bought
 * base, and it is left out when it cannot be made or priced. Enhancing it before the craft is not weighed.
 * @param {Object} context - target {itemHrid, level}, recipe, copies and sellIds. A copy marked `kept` is
 *   never spent on an enhanced target; `canBuyBase` false (no market) buys no base. A bought base at a
 *   level already held is `ambiguous`, and the cheapest one that is not comes beside it
 * @param {Object} services - buy, material, enhance, combineEligibility callbacks, and optionally `listed`: what
 *   the base of an enhanced target is really for sale at, and `freshBase`: {cost, eligibility} of crafting one
 *   base from its own recipe, with the plan's `crafts` and `bill`, null when that recipe cannot be used, and
 *   optionally `materials`: the recipe's inputs as that same plan has them, in its order
 * @returns {Array<Object>} All priced or explicitly unknown craft alternatives
 */
export function craftAcquisitionRoutes(context, services) {
    const { target, recipe, copies = [], eligibility = { status: 'unknown' } } = context;
    if (!recipe) return [];
    const partialTransfer = target.level > 0 && !recipe.retainAllEnhancement;
    if (partialTransfer && !recipe.upgradeItemHrid) return [];
    const outputCount = recipe.outputCount > 0 ? recipe.outputCount : 1;
    // What each input comes to and whether the plan crafts it, and every craft under them, for a list to follow
    const priceInputs = (materialAt) => {
        const priced = { materials: 0, inputCosts: {}, inputCrafts: {}, bill: [] };
        const checks = [eligibility];
        for (const [index, input] of (recipe.inputItems || []).entries()) {
            const count = input.count || 0;
            if (!(count > 0)) continue;
            const made = materialAt(input.itemHrid, count, index);
            priced.inputCosts[input.itemHrid] = {
                cost: made?.cost ?? null,
                crafted: Boolean(made?.crafts),
                units: count,
            };
            Object.assign(priced.inputCrafts, made?.crafts);
            if (!Number.isFinite(made?.cost)) priced.materials = null;
            else if (priced.materials !== null) priced.materials += made.cost;
            checks.push(made?.eligibility || { status: 'unknown' });
            if (made?.crafts)
                for (const line of made.bill) priced.bill.push({ ...line, count: line.count / outputCount });
            else if (input.itemHrid !== '/items/coin')
                priced.bill.push({ itemHrid: input.itemHrid, enhancementLevel: 0, count: count / outputCount });
        }
        return { ...priced, available: services.combineEligibility(checks) };
    };
    const inputs = priceInputs((itemHrid, count) => services.material(itemHrid, count));
    const { materials, available } = inputs;
    const bases = [];
    const baseHrid = recipe.upgradeItemHrid;
    const needsLevel = recipe.retainAllEnhancement ? target.level : 0;
    if (!baseHrid) bases.push({ gross: 0, consumed: [], baseLevel: 0, bill: [], acquisition: 'none' });
    else if (partialTransfer) {
        if (materials === null) return [];
        const finishes = new Map();
        const finishCost = (from) => {
            if (!finishes.has(from)) finishes.set(from, services.enhance(target.itemHrid, from, target.level));
            return finishes.get(from);
        };
        const held = (level) => heldAtLevel(copies, baseHrid, level);
        const cheapest = (skip) => {
            const floors = new Map();
            const found = cheapestEnhancedBase({
                targetLevel: target.level,
                inputsCost: materials / outputCount,
                basePrice: (level) => {
                    const listed = skip(level) ? null : (services.listed || services.buy)(baseHrid, level);
                    if (!Number.isFinite(listed)) return null;
                    const price = listed / outputCount;
                    const copy = floorCopyUpTo(copies, baseHrid, level);
                    const premium = heldCopyPremium(copy ? copy.sale / outputCount : null, price);
                    floors.set(level, { copy, price, share: 1 / outputCount, premium });
                    return price + premium;
                },
                finishCost,
                minBaseLevel: 0,
            });
            if (!found) return null;
            // The levels are weighed at the counted price; what is bought costs the market's
            const floor = floors.get(found.baseLevel);
            return { ...found, basePrice: floor.price, floor };
        };
        const best = context.canBuyBase === false ? null : cheapest(() => false);
        const clear = best && held(best.baseLevel) ? cheapest(held) : null;
        // `gross` is per craft, and the enhancing is per copy: the division below undoes the product
        for (const { floor, ...bought } of [best, clear].filter(Boolean)) {
            bases.push({
                floor,
                ambiguous: held(bought.baseLevel),
                gross: (bought.basePrice + bought.finish) * outputCount,
                consumed: [],
                baseLevel: bought.baseLevel,
                bill: [{ itemHrid: baseHrid, enhancementLevel: bought.baseLevel, count: 1 / outputCount }],
                acquisition: 'buy',
                landing: bought,
            });
        }
        for (const copy of copies) {
            if (copy.itemHrid !== baseHrid || copy.usable === false || copy.kept) continue;
            const landed = upgradeLandingCosts(copy.level, target.level, finishCost);
            if (!landed) continue;
            bases.push({
                gross: landed.finish * outputCount,
                consumed: [{ id: copy.id, share: 1 / outputCount }],
                baseLevel: copy.level,
                bill: [],
                acquisition: 'owned',
                landing: landed,
            });
        }
        const fresh = services.freshBase?.(baseHrid);
        const landed = Number.isFinite(fresh?.cost) ? upgradeLandingCosts(0, target.level, finishCost) : null;
        if (landed) {
            // Planned with the materials, whose crafts can differ beside it
            const beside = fresh.materials ? priceInputs((_itemHrid, _count, index) => fresh.materials[index]) : inputs;
            const startable = services.combineEligibility([
                beside.available,
                fresh.eligibility || { status: 'unknown' },
            ]);
            bases.push({
                // Beside a held +0 the shopping would use that one, which is a route of its own
                unshoppable: !fresh.crafts || startable.status !== 'available' || held(0),
                ambiguous: held(0),
                gross: fresh.cost + landed.finish * outputCount,
                consumed: [],
                baseLevel: 0,
                bill: (fresh.bill || []).map((line) => ({ ...line, count: line.count / outputCount })),
                eligibility: startable,
                acquisition: 'craft',
                crafts: fresh.crafts,
                inputs: beside,
                landing: { ...landed, basePrice: fresh.cost / outputCount },
            });
        }
    } else {
        // Keep the directly shoppable alternative first, including when a base
        // is already owned: the forgone sale can make buying a second one cheaper.
        const listedAt = services.buy(baseHrid, needsLevel);
        const lower = floorCopyUpTo(copies, baseHrid, needsLevel);
        const premium = heldCopyPremium(lower ? lower.sale / outputCount : null, listedAt / outputCount);
        bases.push({
            floor: { copy: lower, price: listedAt / outputCount, share: 1 / outputCount, premium },
            gross: listedAt,
            consumed: [],
            baseLevel: needsLevel,
            bill: [{ itemHrid: baseHrid, enhancementLevel: needsLevel, count: 1 / outputCount }],
            acquisition: 'buy',
        });
        for (const copy of copies.filter((copy) => copy.itemHrid === baseHrid && copy.usable !== false)) {
            const run = copy.level < needsLevel ? services.enhance(baseHrid, copy.level, needsLevel) : 0;
            bases.push({
                gross: run,
                consumed: [{ id: copy.id, share: 1 / outputCount }],
                baseLevel: 0,
                bill: [],
                acquisition: 'owned',
            });
        }
        {
            const fresh = services.material(baseHrid, 1);
            const run = needsLevel > 0 ? services.enhance(baseHrid, 0, needsLevel) : 0;
            bases.push({
                gross: Number.isFinite(fresh?.cost) && Number.isFinite(run) ? fresh.cost + run : null,
                consumed: [],
                baseLevel: 0,
                bill: [{ itemHrid: baseHrid, enhancementLevel: 0, count: 1 / outputCount }],
                eligibility: services.combineEligibility([available, fresh?.eligibility || { status: 'unknown' }]),
                acquisition: 'craft',
            });
        }
    }
    return bases.map((base) => {
        const { materials: inputsCost, inputCosts, inputCrafts, bill } = base.inputs || inputs;
        const priced = priceAcquisitionRoute(
            {
                id: 'craft',
                gross:
                    inputsCost !== null && Number.isFinite(base.gross) ? (inputsCost + base.gross) / outputCount : null,
                consumed: base.consumed,
                upgradeBaseLevel: base.baseLevel,
                // How the base is had: 'none' (no base), 'buy' (listed at the level), 'owned' (a held
                // copy, enhanced if short) or 'craft' (made fresh, then enhanced)
                baseAcquisition: base.acquisition,
                ...(base.landing ? { landing: base.landing, ambiguous: Boolean(base.ambiguous) } : {}),
                ...(base.unshoppable ? { unshoppable: true } : {}),
                ...(base.crafts ? { baseCrafts: base.crafts } : {}),
                inputCosts,
                ...(Object.keys(inputCrafts).length ? { inputCrafts } : {}),
                eligibility: base.eligibility || available,
                // What the plan buys, for one of the recipe's outputs: it may be fractional
                materialBill: [...bill, ...base.bill],
            },
            context
        );
        return withHeldFloor(priced, base.floor);
    });
}
