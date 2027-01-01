/**
 * Dungeon key cost
 *
 * What one entry key or chest key costs, given that there are two ways to get
 * one: buy it off the market, or craft it from materials.
 *
 * ## Why both numbers, always
 *
 * A dungeon profit figure that prices keys at the market ask is answering "what
 * would it cost me to replace these keys right now, impatiently". That is a
 * real question, but it is not the only one, and when a key's materials are
 * cheaper than the key the answer overstates the cost of running the dungeon —
 * sometimes badly, because keys are thin markets and the ask drifts far above
 * what the recipe implies.
 *
 * So this reports both sides and names the cheaper one rather than picking
 * silently. The caller gets `unitCost` (the cheaper), and `buyPrice`,
 * `craftCost` and `cheaper` next to it, so a display can show the choice it made
 * instead of presenting one number as if it were the only one.
 *
 * ## Time is reported, not priced
 *
 * Crafting a key costs materials *and* time, and the time has no honest gold
 * value — it depends entirely on what the player would otherwise be doing.
 * `craftSeconds` is therefore handed back as seconds and never folded into
 * `craftCost`. A caller that wants to say "cheaper, but it costs you twelve
 * minutes" has what it needs; nothing here invents an hourly wage to make the
 * comparison come out one way.
 *
 * `craftSeconds` is the time for the key's own crafting action, per key, at this
 * character's efficiency.
 *
 * ## Direct recipe only
 *
 * `craftCost` prices the key's own recipe and nothing below it: every input is
 * bought at the market, never crafted, even when crafting that input would be
 * cheaper. A player who crafts entry keys buys lumber and essence; they do not
 * also fell logs and refine lumber to save a further few percent, and a craft
 * cost that assumed they did was overstating what the key actually costs them
 * by however much cheaper the deepest raw materials were. `describeDirectCraft`
 * (in the crafting-plan feature's arbitrage adapter) does the summing; this
 * module supplies the per-material price. The crafting-plan feature's own
 * recursive planner (`describeCraft` / `computeBestCraftingPlan`) is unchanged
 * and still answers its own question correctly — it is simply not what a key
 * cost uses.
 *
 * A material with no market price at all makes the whole `craftCost` null
 * rather than a total with a free ingredient in it; `describeKeyCost` and
 * `getKeyUnitCost` then fall back to the market price of the key itself, same
 * as a key with no recipe.
 *
 * ## Whose cost this is
 *
 * A crafting cost is personal — artisan tea removes materials, efficiency gives
 * free actions, gear changes the action time. Everything here is costed
 * against the logged-in character, so two players reading the same dungeon get
 * different and correct answers.
 */

import config from '../core/config.js';
import dataManager from '../core/data-manager.js';
import marketAPI from '../api/marketplace.js';
import { describeDirectCraft } from '../features/crafting-plan/craft-arbitrage-adapter.js';
import { getItemPriceInfo, getPricingMode } from './market-data.js';
import { cannotBuy, getIronCowValuationMode, ironCowBook } from './ironcow-valuation.js';
import { isPatientTickOn, patientTickPrice } from './patient-tick.js';
import { coinFormatter, timeReadable } from './formatters.js';
import { absurdAsksHeld } from './market-values.js';

/** The setting that says how a key is valued */
export const KEY_PRICING_SETTING = 'profitCalc_keyPricingMode';

/**
 * What the key pricing setting can be stored as.
 *
 * `ask` and `bid` are the two the setting shipped with and are never given new
 * meanings: a profile carrying either must keep valuing keys exactly as it did.
 * `synced` and `craft` are the additions.
 */
export const KEY_PRICING_MODES = ['ask', 'bid', 'synced', 'craft'];

/** Where an unrecognised stored value lands, and the setting's own default */
const DEFAULT_KEY_PRICING_MODE = 'ask';

/**
 * The stored setting turned into the two things a costing actually needs.
 *
 * The setting answers two separate questions that used to be one: *which side
 * of the book* a key's market price comes from, and *whether a market price is
 * the basis at all*. Splitting them here means every consumer resolves them the
 * same way instead of each reading the raw string and indexing a price map with
 * it — which is what `synced` and `craft` would have silently broken, since
 * `prices['craft']` is `undefined` and the `?? prices.ask` fallbacks would have
 * hidden that behind a plausible number.
 *
 * `synced` follows `profitCalc_pricingMode`'s **buy** side through
 * `getPricingMode`, the one authority on that setting. Keys are only ever
 * bought, so the general setting's sell side has nothing to say here.
 *
 * `craft` resolves a market side too: the recipe's materials still have to be
 * priced off one side of the book, and it follows the general setting's buy
 * side for the same reason `synced` does — the user expressed a basis
 * preference there and none here.
 *
 * A player who cannot buy (`cannotBuy`) is costed by crafting whatever is stored; the stored value is left alone.
 *
 * An unrecognised stored value falls back to `ask` rather than being passed
 * through. Five features value keys through this; a typo in a hand-edited
 * profile must not take all five out.
 *
 * @returns {{setting: string, priceSide: 'ask'|'bid', basis: 'market'|'craft'}}
 */
export function resolveKeyPricing() {
    const stored = config.getSettingValue(KEY_PRICING_SETTING);
    const setting = KEY_PRICING_MODES.includes(stored) ? stored : DEFAULT_KEY_PRICING_MODE;

    const noMarket = cannotBuy();

    if (!noMarket && (setting === 'ask' || setting === 'bid')) {
        return { setting, priceSide: setting, basis: 'market' };
    }

    // `getPricingMode` can answer 'average' for modes this setting has no
    // equivalent of; a key is bought at one side or the other, so anything that
    // is not 'bid' buys at the ask.
    const side = getPricingMode('profit', 'buy') === 'bid' ? 'bid' : 'ask';
    return { setting, priceSide: side, basis: noMarket || setting === 'craft' ? 'craft' : 'market' };
}

/**
 * Which market price a key's materials and market quote are taken at.
 *
 * Always a real side of the book — never the raw setting — so a caller can hand
 * it straight to a price map without the lookup coming back undefined.
 *
 * @returns {string} 'ask' (instant buy) or 'bid' (patient buy)
 */
export function getKeyPricingMode() {
    return resolveKeyPricing().priceSide;
}

/**
 * The market price of a key in the caller's pricing mode.
 *
 * Deliberately the same lookup the key-cost callers already used — `marketAPI`
 * directly, falling back to the ask when the chosen side is missing — so that
 * turning the craft comparison on cannot move the buy figure underneath it.
 *
 * With `followsGlobal` — the key setting is `synced` or `craft`, which take their
 * side from `profitCalc_pricingMode` — a bid quote gets the patient +1 tick the
 * way every other profit price does. An explicit `ask` or `bid` setting is the
 * user picking an exact side, so it is never moved.
 *
 * A custom buy price the player set for the key wins over all of it, as it does for the recipe's materials.
 *
 * @param {string} keyHrid - Key item HRID
 * @param {string} mode - 'ask' or 'bid'
 * @param {boolean} [followsGlobal=false] - Whether the side came from the global pricing mode
 * @returns {{price: number|null, estimated: boolean}} `price` is null when the market has nothing; `estimated` when
 *   the side is held at the usual price rather than read off an order (see `getPrice`), which takes no tick
 */
function buyPriceFor(keyHrid, mode, followsGlobal = false) {
    const configured = getItemPriceInfo(keyHrid, { mode, context: 'profit', side: 'buy' });
    if (configured?.source === 'custom') return { price: configured.price, estimated: false };

    // No book for an Iron Cow valuation, so no side to pick and no tick to take
    const ironCow = ironCowBook(keyHrid);
    if (ironCow) return { price: ironCow.ask, estimated: false };

    const prices = marketAPI.getPrice(keyHrid);
    if (!prices) return { price: null, estimated: false };

    const basis = prices[mode] != null ? mode : 'ask';
    const price = prices[basis];
    if (!(Number.isFinite(price) && price > 0)) return { price: null, estimated: false };
    if (basis === 'ask' ? prices.askEstimated : prices.bidEstimated) return { price, estimated: true };
    if (!followsGlobal) return { price, estimated: false };
    const ticked = patientTickPrice(price, 'buy', basis, {
        ask: prices.ask,
        bid: prices.bid,
        askEstimated: prices.askEstimated === true,
        itemHrid: keyHrid,
    });
    return { price: ticked, estimated: false };
}

/**
 * Whether a costing at `mode` is following the global pricing mode, and so
 * takes the patient tick: the setting is `synced` or `craft` and the side asked
 * for is the one that setting resolved to. Callers that echo
 * `getKeyPricingMode()` back as `mode` still follow it; a caller asking for the
 * other side has asked for an exact book price.
 * @param {{setting: string, priceSide: string}} resolved - From `resolveKeyPricing`
 * @param {string} mode - The side being costed
 * @returns {boolean}
 */
function followsGlobalMode(resolved, mode) {
    return (resolved.setting === 'synced' || resolved.basis === 'craft') && mode === resolved.priceSide;
}

/**
 * What one key costs, bought and crafted, and which of those the setting takes.
 *
 * Either side may be missing and the result is still usable: a key with no
 * recipe reports `craftCost: null` and settles on buying, a key nobody is
 * selling reports `buyPrice: null` and settles on crafting. When both are
 * missing `unitCost` is null, which is the caller's signal that this key cannot
 * be costed at all rather than that it is free.
 *
 * ## What the basis changes
 *
 * On the `market` basis — `ask`, `bid`, and `synced` once it has resolved to a
 * side — `unitCost` is the market price of the key, full stop. The user picked
 * a side of the book on purpose; the recipe is never consulted to override it,
 * even when crafting would be cheaper. `craftCost` and `savings` are still
 * computed and returned so a display can *say* crafting would be cheaper, but
 * the number actually charged is the market one. The one exception is a key
 * nobody is selling: with no market price to report, the craft cost is used
 * instead so a costable key is never left uncosted.
 *
 * On the `craft` basis `unitCost` is the craft cost even when the market is
 * cheaper, because the user has said they make their own keys and wants them
 * valued at what they actually pay. Two things that basis does **not** do:
 *
 * - It never part-prices a recipe. `describeDirectCraft` rejects a recipe
 *   outright when a material has no price, so `craftCost` is null rather than
 *   a total with a free material in it. A missing material is unknown, never
 *   zero, and it is never priced by recursing into how that material might
 *   itself be crafted either.
 * - It never leaves a costable key uncosted. When the recipe is missing or
 *   unpriceable the market quote is used instead and `cheaper` reports `'buy'`,
 *   so a display and a net worth both get the honest replacement cost rather
 *   than a null that every `?? 0` downstream would turn into a free key. Only
 *   when the market has nothing either is `unitCost` null.
 *
 * `cheaper` names the route actually used (`'buy'`/`'craft'`), not which side
 * happens to be less gold right now — those differ exactly when the market
 * basis is charging the market price while the recipe would have been
 * cheaper. Compare `craftCost` and `buyPrice` directly for the economic
 * comparison; `formatKeyCostNote` does this to phrase it without claiming the
 * figure charged is the cheaper one when it isn't.
 *
 * @param {string} keyHrid - Key item HRID
 * @param {Object} [options] - Costing options
 * @param {string} [options.mode] - Market side ('ask'/'bid'); defaults to the resolved setting
 * @param {string} [options.basis] - 'market' or 'craft'; defaults to the resolved setting, and
 *   to 'market' when `mode` was given on its own
 * @param {Map} [options.memo] - Accepted for callers costing several keys at once;
 *   unused now that a key's own recipe is priced directly with no sub-crafting
 *   to memoize
 * @param {Map} [options.actionStats] - Shared action-stats cache, for costing
 *   several keys' craft times in one pass
 * @returns {{itemHrid: string, itemName: string, pricingMode: string, basis: string,
 *   buyPrice: number|null, craftCost: number|null, craftSeconds: number|null,
 *   craftActionHrid: string|null, cheaper: string|null, unitCost: number|null, savings: number,
 *   estimated: boolean, estimatedMaterials: string[]}} `estimated`: the key is costed by crafting and a material is
 *   priced from the game's value map, not a quote, or it is bought and no offer stands near its usual price; `estimatedMaterials`: the recipe's such materials, on either route
 */
export function describeKeyCost(keyHrid, options = {}) {
    const resolved = resolveKeyPricing();
    const mode = options.mode || resolved.priceSide;
    // An explicit `mode` with no `basis` is a caller asking for a market side,
    // which is what every pre-existing caller of this meant.
    const basis = options.basis || (options.mode ? 'market' : resolved.basis);
    const itemName = dataManager.getItemDetails(keyHrid)?.name || keyHrid;

    const empty = {
        itemHrid: keyHrid,
        itemName,
        pricingMode: mode,
        basis,
        buyPrice: null,
        craftCost: null,
        craftSeconds: null,
        craftActionHrid: null,
        cheaper: null,
        unitCost: null,
        savings: 0,
        estimated: false,
        estimatedMaterials: [],
    };

    if (!keyHrid) return empty;

    const followsGlobal = followsGlobalMode(resolved, mode);
    const { price: buyPrice, estimated: buyEstimated } = buyPriceFor(keyHrid, mode, followsGlobal);

    let craft = null;
    // Materials priced only from the game's value map (an empty book): the craft cost counts them, but it is a guess
    const estimatedMaterials = new Set();
    try {
        // The key's own recipe only — each material priced at the market by the
        // same side/tick rule `buyPriceFor` already applies to the key itself,
        // never recursed into how a material might itself be crafted. That
        // recursion is `describeCraft`'s job for the crafting-plan feature; a
        // key cost is a player who buys materials and crafts one step on top.
        craft = describeDirectCraft(keyHrid, {
            // Through the canonical buy-side resolver the tooltip's own-use figure uses:
            // custom overrides, the value-map fill and the price-band clamp all apply.
            // Following the global mode leaves `mode` unset so the patient tick applies.
            getMaterialPrice: (materialHrid) => {
                const info = getItemPriceInfo(materialHrid, {
                    mode: followsGlobal ? undefined : mode,
                    context: 'profit',
                    side: 'buy',
                });
                if (info?.estimated && info.price != null) estimatedMaterials.add(materialHrid);
                return info?.price ?? null;
            },
            actionStats: options.actionStats,
        });
    } catch (error) {
        console.error(`[KeyCost] Could not cost the recipe for ${keyHrid}:`, error);
    }

    // `describeDirectCraft` already rejects a recipe whose materials cannot be
    // priced, so anything finite here is a cost somebody could actually pay.
    const craftCost = Number.isFinite(craft?.unitCost) && craft.unitCost > 0 ? craft.unitCost : null;
    const craftSeconds = Number.isFinite(craft?.secondsPerUnit) ? craft.secondsPerUnit : null;

    if (buyPrice === null && craftCost === null) return empty;

    // The route actually used to price the key. On the `market` basis — every
    // mode but `craft` — the key is valued at the market price, full stop: no
    // comparison against the recipe, because the user picked a market side on
    // purpose. The `craft` basis is the one place a recipe wins even when the
    // market is cheaper, because the user said they make their own. Either
    // basis falls back to the other route when its preferred side cannot be
    // priced at all (see the fallback rule in the docstring above).
    const route = basis === 'craft' ? (craftCost !== null ? 'craft' : 'buy') : buyPrice !== null ? 'buy' : 'craft';

    const unitCost = route === 'craft' ? craftCost : buyPrice;
    const savings = buyPrice !== null && craftCost !== null ? Math.abs(buyPrice - craftCost) : 0;

    return {
        itemHrid: keyHrid,
        itemName,
        pricingMode: mode,
        basis,
        buyPrice,
        craftCost,
        craftSeconds,
        craftActionHrid: craft?.actionHrid ?? null,
        cheaper: route,
        unitCost,
        savings,
        // The craft route is a guess when a material is; the bought one only when its quote was held at the usual
        // price. `estimatedMaterials` names the
        // recipe's materials priced from the game's value map, whichever route is charged, so a display of the craft
        // cost beside a market price can mark it
        estimated: route === 'craft' ? estimatedMaterials.size > 0 : buyEstimated,
        estimatedMaterials: craftCost !== null ? [...estimatedMaterials] : [],
    };
}

/**
 * How long a craft-basis unit cost is reused before the recipe is walked again.
 *
 * Only the craft basis is cached. A market lookup is a map read; a craft cost
 * reads action stats (efficiency, artisan bonus) against this character, which
 * is more than a badge pass over an inventory or a panel that redraws on a
 * timer should redo every time.
 */
const CRAFT_COST_TTL_MS = 60_000;

/**
 * `keyHrid|priceSide|characterId` to `{at, unitCost}`.
 *
 * The side is in the key so a setting change misses. The character is in it
 * for a stronger reason: a craft cost is personal — artisan tea removes
 * materials, efficiency gives free actions, gear moves the action time — so a
 * figure priced for one character is simply wrong for the next, and this cache
 * outlives a character switch. Net worth, the inventory badges, the item
 * tooltip and the chest model all read through here; without the character in
 * the key an alt spends its first minute deducting somebody else's key cost.
 */
const craftCostCache = new Map();

/**
 * What one key is worth under the user's setting, and whether that figure is a guess.
 *
 * `estimated` is true when the key is costed by crafting and a material is priced only from the game's value map.
 * A market price is estimated only when the quote was too far from the usual price to count (the game's ranges off).
 *
 * @param {string} keyHrid - Key item HRID
 * @returns {{unitCost: number|null, estimated: boolean}} `unitCost` is null when neither route can be priced
 */
export function getKeyCostInfo(keyHrid) {
    if (!keyHrid) return { unitCost: null, estimated: false };

    const resolved = resolveKeyPricing();
    const { priceSide, basis } = resolved;
    if (basis !== 'craft') {
        const { price: market, estimated: held } = buyPriceFor(
            keyHrid,
            priceSide,
            followsGlobalMode(resolved, priceSide)
        );
        // No quote falls through to the recipe, as `describeKeyCost` does; a
        // null here reaches callers that read it as a free key
        if (market !== null) return { unitCost: market, estimated: held };
    }

    // The tick is in the key for the same reason the side is: toggling it must miss
    const tick = isPatientTickOn('buy') ? 'tick' : '';
    // And the Iron Cow valuation, which reprices the recipe's materials without moving anything else here
    const cacheKey = `${keyHrid}|${priceSide}|${tick}|${dataManager.getCurrentCharacterId?.() ?? '?'}|${getIronCowValuationMode()}${cannotBuy() ? '|nobuy' : ''}${absurdAsksHeld() ? '|held' : ''}`;
    const cached = craftCostCache.get(cacheKey);
    if (cached && Date.now() - cached.at < CRAFT_COST_TTL_MS) {
        return { unitCost: cached.unitCost, estimated: Boolean(cached.estimated) };
    }

    const { unitCost, estimated } = describeKeyCost(keyHrid, { mode: priceSide, basis: 'craft' });
    // A null is "nothing could price this yet", not an answer worth keeping.
    // The market snapshot loads asynchronously at start-up, so the first pass
    // over an inventory can legitimately see an empty book; caching that for a
    // minute would leave every `?? 0` downstream deducting a free key long
    // after the prices arrived. The market basis has no cache and self-heals on
    // the next read; the craft basis has to be told to.
    if (unitCost === null) return { unitCost: null, estimated: false };
    craftCostCache.set(cacheKey, { at: Date.now(), unitCost, estimated });
    return { unitCost, estimated };
}

/**
 * What one key is worth under the user's setting, as a single number.
 *
 * For the callers that only ever wanted "what does this key cost me" — the
 * chest-key deductions in net worth, the inventory badges and the item tooltip,
 * and the chest risk-of-ruin model. Each used to read the raw setting and index
 * a price map with it, which resolves nothing: `prices['synced']` is undefined
 * and the `?? ask` beside it would have answered every non-market mode with the
 * ask while looking like it had honoured the setting. A caller that shows the
 * figure also asks {@link getKeyCostInfo} whether it is a guess.
 *
 * @param {string} keyHrid - Key item HRID
 * @returns {number|null} Gold per key, or null when neither route can be priced
 */
export function getKeyUnitCost(keyHrid) {
    return getKeyCostInfo(keyHrid).unitCost;
}

/** Drop the craft-basis cache, for a surface that has just changed the setting. */
export function invalidateKeyCostCache() {
    craftCostCache.clear();
}

/**
 * Cost several keys in one pass.
 *
 * `actionStats` is shared across the keys because reading a recipe's action
 * time is not free and several dungeon keys can share a producing action;
 * `memo` is accepted for the same call shape but no longer does anything (see
 * `describeKeyCost`'s `options.memo`).
 *
 * @param {Array<string>} keyHrids - Key item HRIDs
 * @param {Object} [options] - Same options as `describeKeyCost`, minus the caches
 * @returns {Map<string, Object>} keyHrid → `describeKeyCost` result
 */
export function describeKeyCosts(keyHrids, options = {}) {
    const memo = options.memo ?? new Map();
    const actionStats = options.actionStats ?? new Map();
    const results = new Map();

    for (const keyHrid of keyHrids || []) {
        if (!keyHrid || results.has(keyHrid)) continue;
        results.set(keyHrid, describeKeyCost(keyHrid, { ...options, memo, actionStats }));
    }

    return results;
}

/**
 * One line saying what the key cost and why.
 *
 * Written for a breakdown row that has already shown the price being used, so
 * this is the justification rather than the figure: both sides, the time the
 * craft takes, and which one the number above it came from.
 *
 * @param {Object} cost - From `describeKeyCost`
 * @param {Object} [options] - Formatting options
 * @param {Function} [options.formatNumber] - Gold formatter, defaults to `coinFormatter`
 * @param {Function} [options.formatSeconds] - Time formatter, defaults to `timeReadable`
 * @returns {string} Empty when there is nothing worth saying
 */
export function formatKeyCostNote(cost, options = {}) {
    if (!cost || cost.unitCost === null || cost.unitCost === undefined) return '';

    const money = options.formatNumber || ((value) => coinFormatter(Math.round(value)));
    const time = options.formatSeconds || ((seconds) => timeReadable(Math.round(seconds)));

    const craftPart =
        cost.craftCost !== null && cost.craftCost !== undefined
            ? `craft ${money(cost.craftCost)}${cost.craftSeconds ? ` (${time(cost.craftSeconds)})` : ''}`
            : null;
    // No buy figure beside a craft cost for a player who cannot buy
    const quoted = cost.buyPrice !== null && cost.buyPrice !== undefined && !(craftPart && cannotBuy());
    const buyPart = quoted ? `buy ${money(cost.buyPrice)}` : null;

    if (craftPart && buyPart) {
        const using = cost.cheaper === 'craft' ? 'crafted' : 'bought';

        // `cost.cheaper` is the route actually charged, not necessarily the
        // side that is cheaper right now — the market basis charges the
        // market price even when the recipe is cheaper. When the route and
        // the actual comparison agree, say the savings plainly; when they
        // don't, say what the other side would have saved without implying
        // the figure charged is the cheaper one.
        const actuallyCheaper = cost.craftCost < cost.buyPrice ? 'craft' : 'buy';
        if (actuallyCheaper === cost.cheaper || cost.savings <= 0) {
            const saved = cost.savings > 0 ? `, saves ${money(cost.savings)} ea` : '';
            return `${craftPart} ea vs ${buyPart} — using ${using}${saved}`;
        }

        const otherWord = actuallyCheaper === 'craft' ? 'crafting' : 'buying';
        return `${craftPart} ea vs ${buyPart} — using ${using}, ${otherWord} would save ${money(cost.savings)} ea`;
    }
    if (craftPart) return `${craftPart} ea — ${cannotBuy() ? 'crafted' : 'not on the market, using crafted'}`;
    return `${buyPart} ea — no recipe, using bought`;
}

export default {
    KEY_PRICING_SETTING,
    KEY_PRICING_MODES,
    resolveKeyPricing,
    getKeyPricingMode,
    getKeyUnitCost,
    getKeyCostInfo,
    invalidateKeyCostCache,
    describeKeyCost,
    describeKeyCosts,
    formatKeyCostNote,
};
