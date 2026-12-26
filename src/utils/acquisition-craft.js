/** Craft candidates for one target, with explicit inventory and injected services. */
import { priceAcquisitionRoute } from './acquisition-route.js';
import { cheapestEnhancedBase, upgradeLandingCosts } from './upgrade-enhancement.js';

/**
 * Calculate Craft alternatives, retaining bought and owned bases until real-cost
 * comparison. Recipes arrive with Artisan-adjusted inputs, never live state.
 * `material` returns {cost, eligibility}; `enhance` returns number|null.
 *
 * A recipe that keeps only part of the base's level makes an enhanced target too: from a base bought or held
 * at some level, plus the enhance from wherever the craft lands. Those routes carry `landing`. The plain +0
 * base competes with the enhanced ones there, bought or held; a base crafted fresh for it is not weighed.
 * @param {Object} context - target {itemHrid, level}, recipe, copies and sellIds. A copy marked `kept` is
 *   never spent on an enhanced target; `canBuyBase` false (no market) leaves held bases only
 * @param {Object} services - buy, material, enhance, combineEligibility callbacks
 * @returns {Array<Object>} All priced or explicitly unknown craft alternatives
 */
export function craftAcquisitionRoutes(context, services) {
    const { target, recipe, copies = [], eligibility = { status: 'unknown' } } = context;
    if (!recipe) return [];
    const partialTransfer = target.level > 0 && !recipe.retainAllEnhancement;
    if (partialTransfer && !recipe.upgradeItemHrid) return [];
    const outputCount = recipe.outputCount > 0 ? recipe.outputCount : 1;
    const checks = [eligibility];
    let materials = 0;
    // Whether every input is bought as it stands (no intermediate crafted). Only then is the input
    // bill a shopping list; a caller that shops a craft must check this, never infer it from the bill.
    let inputsBought = true;
    const bill = [];
    for (const input of recipe.inputItems || []) {
        const count = input.count || 0;
        if (!(count > 0)) continue;
        const priced = services.material(input.itemHrid, count);
        if (priced?.bought !== true) inputsBought = false;
        if (!Number.isFinite(priced?.cost)) materials = null;
        else if (materials !== null) materials += priced.cost;
        checks.push(priced?.eligibility || { status: 'unknown' });
        if (input.itemHrid !== '/items/coin')
            bill.push({ itemHrid: input.itemHrid, enhancementLevel: 0, count: count / outputCount });
    }
    const available = services.combineEligibility(checks);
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
        const bought =
            context.canBuyBase === false
                ? null
                : cheapestEnhancedBase({
                      targetLevel: target.level,
                      inputsCost: materials / outputCount,
                      basePrice: (level) => {
                          const price = services.buy(baseHrid, level);
                          return Number.isFinite(price) ? price / outputCount : null;
                      },
                      finishCost,
                      minBaseLevel: 0,
                  });
        // `gross` is per craft, and the enhancing is per copy: the division below undoes the product
        if (bought) {
            bases.push({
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
    } else {
        // Keep the directly shoppable alternative first, including when a base
        // is already owned: the forgone sale can make buying a second one cheaper.
        bases.push({
            gross: services.buy(baseHrid, needsLevel),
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
    return bases.map((base) =>
        priceAcquisitionRoute(
            {
                id: 'craft',
                gross:
                    materials !== null && Number.isFinite(base.gross) ? (materials + base.gross) / outputCount : null,
                consumed: base.consumed,
                upgradeBaseLevel: base.baseLevel,
                // How the base is had: 'none' (no base), 'buy' (listed at the level), 'owned' (a held
                // copy, enhanced if short) or 'craft' (made fresh, then enhanced)
                baseAcquisition: base.acquisition,
                ...(base.landing ? { landing: base.landing } : {}),
                inputsBought,
                eligibility: base.eligibility || available,
                // An input bill, not a cart: expected counts may be fractional and an
                // intermediate may be crafted. Consumers must not turn it into a buy bill.
                materialBill: [...bill, ...base.bill],
            },
            context
        )
    );
}
