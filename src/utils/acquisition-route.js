/**
 * Pure acquisition accounting shared by Equipment Watch and advisor comparisons.
 * Callers own recipe/enhancement/Mirror generation. This module never reads a
 * character, inventory, settings, or a panel, and never reserves live inventory.
 */

/**
 * Price a route against an explicit set of physical copies. Sale values are
 * after tax. `consumed` contains { id, share } (an expected share for Blessed Tea).
 * Unknown owned sales stay unknown; a consumed trade-in cancels its own sale.
 * @param {Object} route - id, gross cash outlay, consumed copies and optional bill
 * @param {Object} context - copies ({id, sale}), sellIds and optional keep flag
 * @returns {Object} Route with cash, real, forgone, credit and priced fields
 */
export function priceAcquisitionRoute(route, { copies = [], sellIds = [], keep = false } = {}) {
    const stock = new Map(copies.map((copy) => [copy.id, copy]));
    const sold = new Set(keep ? [] : sellIds);
    const consumed = new Map();
    let valid = stock.size === copies.length;
    for (const use of route.consumed || []) {
        const share = use.share ?? 1;
        const total = (consumed.get(use.id) || 0) + share;
        if (!stock.has(use.id) || !Number.isFinite(share) || share < 0 || total > 1 + 1e-9) valid = false;
        consumed.set(use.id, total);
    }
    if ([...sold].some((id) => !stock.has(id))) valid = false;
    let credit = 0;
    let forgone = 0;
    let realKnown = true;
    const warnings = [];
    for (const [id, copy] of stock) {
        const share = consumed.get(id) || 0;
        const saleKnown = Number.isFinite(copy.sale) && copy.sale >= 0;
        // Only a known quote can fund a purchase. An absent sale remains a warning,
        // never an invented zero-price sale or a credit from another character.
        if (sold.has(id)) {
            if (saleKnown) credit += (1 - share) * copy.sale;
            else if (share < 1) warnings.push('A replaced copy has no sale quote; no credit was applied.');
        } else if (share > 0) {
            if (saleKnown) forgone += share * copy.sale;
            else realKnown = false;
        }
    }
    const gross = Number.isFinite(route.gross) && route.gross >= 0 ? route.gross : null;
    const cash = valid && gross !== null ? Math.max(0, gross - credit) : null;
    const real = valid && gross !== null && realKnown ? gross + forgone - credit : null;
    return {
        ...route,
        cash,
        real,
        credit,
        forgone: realKnown ? forgone : null,
        priced: cash !== null && real !== null,
        warnings,
    };
}

/** What a bought copy is counted above a held one's sale by, so that a tie keeps the held copy */
const HELD_TIE = 0.01;

/**
 * What a bought copy is counted at on top of its price, against a copy of that level or lower the player holds: it
 * is never counted as cheaper than what the held one sells for. For comparing only; the price to pay stays
 * the market's.
 * @param {number|null|undefined} sale - After-tax sale of the held copy; none or 0 leaves the price as it is
 * @param {number} price - The bought copy's market price
 * @returns {number}
 */
export function heldCopyPremium(sale, price) {
    return sale > 0 && price <= sale ? sale - price + HELD_TIE : 0;
}

/**
 * The figure a route is weighed on: its real cost, or `counted` where a rule weighs it above that. Only choosing
 * between routes reads it; what is shown stays `real`.
 * @param {{real: number|null, counted?: number}} route
 * @returns {number|null}
 */
export function countedCost(route) {
    return route.counted ?? route.real;
}

/**
 * Select a route without throwing away its cash, real cost, copy IDs or bill.
 * A pin may show a known cash bill with unknown real cost or blocked eligibility.
 * Auto/Prefer cannot. Equal real costs retain caller order (Buy before Craft).
 * @param {Array<Object>} routes - Priced route records
 * @param {Object} options - pin, preference, eligible route IDs and allowMirror
 * @returns {{chosen: Object|null, pin: string|null, pinUnavailable: boolean}}
 */
export function selectAcquisitionRoute(
    routes,
    { pin = null, preference = 'auto', eligible = ['buy', 'craft', 'mirror'], allowMirror = true } = {}
) {
    const allowed = (route) => allowMirror || route.id !== 'mirror';
    const usable = (route) =>
        allowed(route) &&
        Number.isFinite(route.cash) &&
        Number.isFinite(route.real) &&
        route.eligibility?.status !== 'blocked';
    const standing = pin && routes.find((route) => route.id === pin && allowed(route) && Number.isFinite(route.cash));
    let chosen = standing || null;
    if (!chosen && !pin && preference !== 'auto') {
        chosen =
            routes.find((route) => route.id === preference && eligible.includes(route.id) && usable(route)) || null;
    }
    if (!chosen) {
        for (const id of eligible) {
            for (const route of routes) {
                if (route.id === id && usable(route) && (!chosen || countedCost(route) < countedCost(chosen)))
                    chosen = route;
            }
        }
    }
    return { chosen, pin, pinUnavailable: Boolean(pin && !standing) };
}

/**
 * Choose one recipe's base alternative before competing against Buy and Mirror.
 * Keep a blocked hypothetical bill only when there is no executable alternative.
 * @param {Array<Object>} options - Alternatives with cash, real and eligibility
 * @param {boolean} requireAvailable - Alternatives require proven startability
 * @returns {Object|null} The original option, including its shopping level/bill
 */
export function chooseCraftAcquisition(options, requireAvailable = false) {
    const startable = options.filter((option) =>
        requireAvailable ? option.eligibility?.status === 'available' : option.eligibility?.status !== 'blocked'
    );
    const candidates = startable.length ? startable : requireAvailable ? [] : options;
    if (!candidates.length) return null;
    const priced = candidates.filter((option) => Number.isFinite(option.real));
    const cashKnown = candidates.filter((option) => Number.isFinite(option.cash));
    return priced.length
        ? priced.reduce((best, option) => (countedCost(option) < countedCost(best) ? option : best))
        : cashKnown.length
          ? cashKnown.reduce((best, option) => (option.cash < best.cash ? option : best))
          : candidates[0];
}

/**
 * What a priced crafting plan makes itself, for a shopping list to follow: each crafted item to its action.
 * @param {Object|null} plan - A node from the crafting planner
 * @returns {Object<string, string>|null} Null when the plan buys the item, or does not say how it is made
 */
export function plannedCrafts(plan) {
    if (plan?.strategy !== 'craft' || !plan.actionHrid) return null;
    const crafts = {};
    (function walk(node) {
        if (node?.strategy !== 'craft') return;
        crafts[node.itemHrid] = node.actionHrid;
        for (const child of node.children || []) walk(child);
    })(plan);
    return crafts;
}

/**
 * Whether an action turns one material into another (milk into cheese, log into lumber, fiber into fabric), by its
 * category: as opposed to making equipment.
 * @param {{category?: string}|null|undefined} action - From the game's action map
 * @returns {boolean}
 */
export function isProcessingAction(action) {
    return Boolean(action?.category?.endsWith('/material') || action?.category?.endsWith('/lumber'));
}

/**
 * What it takes to have some items their plan crafts, in whole crafts, down to what the plan buys.
 *
 * Stock of anything crafted on the way is used before more is made, so a craft already done is never asked for
 * again. Every material is answered, at 0 when nothing more is needed: an open tab is redrawn only from its line.
 * @param {Array<[string, number]>} roots - The items wanted and the units of each
 * @param {Object} rules
 * @param {(itemHrid: string) => {actionHrid: string, action: Object, perCraft: number}|null} rules.craftOf - How an
 *   item is made; null for one the plan buys
 * @param {(craft: Object, actions: number) => Array<[string, number]>} rules.inputsOf - A run's recipe inputs
 * @param {(itemHrid: string) => number} [rules.stockOf] - Held units of a crafted item the plan may use
 * @returns {{bought: Map<string, number>, coins: number, used: Map<string, Object<string, number>>,
 *   drawn: Map<string, number>, steps: Array<{itemHrid: string, count: number, actions: number}>, nodes: Array<Object>}}
 *   Units to buy, coins the crafts take, units each craft uses of an item, held units of crafted items used, the
 *   crafts to do in an order that works, and each root as a tree of `{itemHrid, quantity, actionHrid, actions, children}`
 */
export function expandCrafts(roots, { craftOf, inputsOf, stockOf = () => 0 }) {
    const bought = new Map();
    const used = new Map();
    const drawn = new Map();
    const steps = new Map();
    // Whole crafts can make more than their own step needs; another step that needs the item takes it from here
    const spare = new Map();
    let coins = 0;
    const add = (map, key, units) => map.set(key, (map.get(key) || 0) + units);

    const need = (itemHrid, quantity, making) => {
        const node = { itemHrid, quantity, actionHrid: null, actions: 0, children: [] };
        if (itemHrid === '/items/coin') {
            coins += quantity;
            return node;
        }
        // The planner's own rule: an item needed to make itself is bought
        const craft = making.includes(itemHrid) ? null : craftOf(itemHrid);
        if (!craft) {
            add(bought, itemHrid, quantity);
            return node;
        }
        const held = Math.min(Math.max(0, stockOf(itemHrid) - (drawn.get(itemHrid) || 0)), quantity);
        add(drawn, itemHrid, held);
        const fromSpare = Math.min(spare.get(itemHrid) || 0, quantity - held);
        add(spare, itemHrid, -fromSpare);
        const short = quantity - held - fromSpare;
        const actions = Math.ceil(short / craft.perCraft);
        add(spare, itemHrid, actions * craft.perCraft - short);

        const inputs = inputsOf(craft, actions);
        // One per craft, never reduced
        if (craft.action.upgradeItemHrid) inputs.push([craft.action.upgradeItemHrid, actions]);
        for (const [hrid, units] of inputs) {
            const uses = used.get(hrid) || {};
            uses[craft.actionHrid] = (uses[craft.actionHrid] || 0) + units;
            used.set(hrid, uses);
            node.children.push(need(hrid, units, [...making, itemHrid]));
        }
        if (actions > 0) {
            const step = steps.get(itemHrid) || { itemHrid, count: 0, actions: 0, parts: inputs.map(([hrid]) => hrid) };
            step.count += actions * craft.perCraft;
            step.actions += actions;
            steps.set(itemHrid, step);
        }
        return { ...node, actionHrid: craft.actionHrid, actions };
    };
    const nodes = roots.map(([rootHrid, count]) => need(rootHrid, count, []));

    // An item needed again after its first craft was named still comes before what it goes into
    const ordered = new Set();
    const visit = (step, making = []) => {
        if (!step || ordered.has(step) || making.includes(step)) return;
        for (const part of step.parts) visit(steps.get(part), [...making, step]);
        ordered.add(step);
    };
    for (const step of steps.values()) visit(step);
    return {
        bought,
        coins,
        used,
        drawn,
        steps: [...ordered].map(({ itemHrid, count, actions }) => ({ itemHrid, count, actions })),
        nodes,
    };
}

/**
 * The coins a priced plan spends. The time it charges decides what it crafts, and is not money to find.
 * @param {Object|null} plan - A node from the crafting planner
 * @returns {number|undefined}
 */
export function planCoins(plan) {
    return plan?.totalCoins ?? plan?.totalCost;
}

/**
 * A craft's base descriptor with the crafts its plan makes for the recipe's other materials, for a list to follow.
 * @param {Object|null|undefined} acquisition - How the base is had; none for a recipe without one
 * @param {Object<string, string>|null|undefined} inputCrafts - Each such item to the action that makes it
 * @returns {Object|null|undefined} The descriptor as it was when nothing else is crafted
 */
export function withInputCrafts(acquisition, inputCrafts) {
    if (!inputCrafts || !Object.keys(inputCrafts).length) return acquisition;
    return { ...(acquisition || { kind: 'none', itemHrid: null, startLevel: 0, targetLevel: 0 }), inputCrafts };
}

/**
 * What a priced crafting plan buys, coins aside: one line per item.
 * @param {Object|null} plan - A node from the crafting planner
 * @returns {Array<{itemHrid: string, enhancementLevel: number, count: number}>}
 */
export function plannedPurchases(plan) {
    const counts = new Map();
    (function walk(node) {
        if (!node || node.itemHrid === '/items/coin') return;
        if (node.strategy === 'craft') for (const child of node.children || []) walk(child);
        else counts.set(node.itemHrid, (counts.get(node.itemHrid) || 0) + node.quantity);
    })(plan);
    return [...counts].map(([itemHrid, count]) => ({ itemHrid, enhancementLevel: 0, count }));
}

/**
 * Watch's book-side quote, shared with comparisons. Estimates are not ticked.
 * @param {Object|null} prices - Existing market snapshot
 * @param {Object} context - itemHrid, level, transaction and side
 * @param {Function} tick - Existing patient-tick service
 * @returns {number} Positive quote or 0 for no quote
 */
export function acquisitionBookPrice(prices, { itemHrid, level = 0, transaction, side }, tick) {
    const value = Number(prices?.[side]) || 0;
    if (!(value > 0) || prices.source || prices[`${side}Estimated`]) return value;
    return (
        tick(value, transaction, side, {
            ask: prices.ask,
            bid: prices.bid,
            askEstimated: prices.askEstimated,
            bidEstimated: prices.bidEstimated,
            itemHrid,
            enhancementLevel: level,
        }) || value
    );
}
