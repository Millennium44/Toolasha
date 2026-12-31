/**
 * Guild Credit Value Display
 *
 * Injects cost-efficiency tables into guild credit exchange modals and shrine
 * upgrade modals. Shows both sell-side (opportunity cost) and buy-side
 * (acquisition cost) columns. Pricing mode is taken from the user's profit
 * calculation settings.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { getItemPrice, getItemPriceInfo, getItemPrices } from '../../utils/market-data.js';
import { cannotBuy, isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { formatKMB, formatWithSeparator } from '../../utils/formatters.js';
import { MARKET_TAX, floorPriceAfterTax } from '../../utils/profit-constants.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';
import { MENU_SELECTOR, tileItemHrid, menuTiles } from '../../utils/item-selector-dom.js';
import { sameOrder } from '../../utils/item-picker-pins.js';
import webSocketHook from '../../core/websocket.js';
import {
    navigateToMarketplace,
    createMaterialTab,
    createClearAllTabsControl,
    insertTabInOrder,
    removeShrineMarketTabs,
    navigateToMarketListingsTab,
    updateTabBadge,
    visibleTabsContainer,
} from '../../utils/marketplace-tabs.js';
import { createAutofillManager } from '../../utils/marketplace-autofill.js';

/**
 * This feature's owner id, stamped on the clear-all control it draws beside
 * its shrine tabs. The shrine tabs themselves opt out of the owner system
 * entirely (see the `removeAttribute` call below) — they are swept by
 * `removeShrineMarketTabs()`, not by an owner-scoped `removeMaterialTabs()` —
 * so this id has nothing to do with material-tab cleanup; it only tags the
 * control.
 */
const TAB_OWNER = 'guild-credit';
import { openShoppingList } from '../../utils/shopping-list.js';
import { createCuratedRecord, mergeMaps } from '../../utils/persisted-record.js';
import { heldInInventory } from '../../utils/dungeon-key-forecast.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { parseItemCount } from '../../utils/number-parser.js';
import { walkForQuantity, walkForBudget, estimateFillSeconds } from '../../utils/order-book.js';
import { craftPlannerHandoff, estimatedListingAge, queueLengthEstimator } from '../../utils/bundle-bridge.js';
import { onServerNotice, SALE_REFUSAL_KEYS } from '../../utils/server-notices.js';
import { renderTierBadge, TIER_BADGE_CLASS } from './guild-trial-tier-badge.js';
import { maxGuildShrineLevel } from '../../utils/game-maximums.js';
import {
    DEFAULT_TOKEN_RATES,
    defaultTokenRate,
    describeGuildTokenGold,
    exchangesFromClientData,
    explainGuildTokenValue,
} from './guild-token-value.js';
import { BUTTON_LOOK, GAME_COLORS, GAME_TILE_CSS, gameButtonCss } from '../../utils/game-look.js';
import { ShrineWalker, buildWalkSteps, findCreditTiles, SHOP_TAB_SELECTOR } from './guild-shrine-walk.js';
import { openShrinePlannerPopout } from './guild-shrine-popout.js';
import { bringPanelToFront } from '../../utils/panel-z-index.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';

/** The Ctrl+K entry that opens the planner's pop-out */
const PLANNER_COMMAND = 'Shrine Upgrade Planner';

const CSS_CLASS = 'mwi-guild-credit-value';

// The table lives with the token valuation, so the planner and the upgrade advisor read one copy
export { DEFAULT_TOKEN_RATES, defaultTokenRate };

/**
 * One side of an item's order book, from the listing tracker's persisted cache.
 *
 * Guild conversion items are not the item whose marketplace panel is open, so
 * the only depth available anywhere is what that cache kept from earlier
 * browsing (a week, top rows per side). Null means no book has been seen — not
 * that the book is empty.
 *
 * @param {string} itemHrid - Conversion item
 * @param {boolean} isSell - True for the asks, false for the bids
 * @returns {Array<{price: number, quantity: number}>|null} Listings, best first
 */
function cachedListings(itemHrid, isSell, enhancementLevel = 0) {
    if (!itemHrid) return null;
    return estimatedListingAge()?.cachedBookSide?.(itemHrid, enhancementLevel, isSell)?.listings || null;
}

/**
 * What selling a quantity would gross, against the book where one is known.
 *
 * A short book is answered with what it does cover rather than extrapolated:
 * the game sends twenty listings a side and says nothing about the rest, so the
 * units past the end have no price to quote. {@link describeBookShortfall}
 * turns that into the caveat the panel shows.
 *
 * @param {string} itemHrid - Item being sold
 * @param {number} quantity - Units on the table
 * @param {number} topBid - Best bid, the fallback when no book has been seen
 * @returns {{gold: number, filled: number, quantity: number, source: 'book'|'top'}} Gross proceeds
 */
export function quoteSaleAgainstBook(itemHrid, quantity, topBid, enhancementLevel = 0) {
    const bids = cachedListings(itemHrid, false, enhancementLevel);
    if (!bids) {
        return {
            gold: quantity * topBid,
            net: quantity * floorPriceAfterTax(topBid, MARKET_TAX),
            filled: quantity,
            quantity,
            source: 'top',
        };
    }

    const { filled, gold } = walkForQuantity(bids, quantity);
    // Each unit sold nets floor(price * 0.96) at the rung it fills on, so the tax is cut per unit, not off the total
    let net = 0;
    let left = filled;
    for (const rung of bids) {
        if (left <= 0) break;
        const price = Number(rung?.price);
        const available = Number(rung?.quantity);
        if (!(price > 0) || !(available > 0)) continue;
        const take = Math.min(left, available);
        net += take * floorPriceAfterTax(price, MARKET_TAX);
        left -= take;
    }
    return { gold, net, filled, quantity, source: 'book' };
}

/**
 * How many units a budget buys, against the book where one is known.
 *
 * `units` is null when no book has been seen, which is the caller's signal to
 * fall back to dividing by the top ask.
 *
 * @param {string} itemHrid - Item being bought
 * @param {number} budget - Gold available
 * @param {number} topAsk - Best ask, used only to decide the fallback is viable
 * @returns {{units: number|null, exhausted: boolean, source: 'book'|'top'}} Units affordable
 */
function quotePurchaseAgainstBook(itemHrid, budget, topAsk) {
    const asks = cachedListings(itemHrid, true);
    if (!asks || !(topAsk > 0)) return { units: null, exhausted: false, source: 'top' };

    const { units, exhausted } = walkForBudget(asks, budget);
    return { units, exhausted, source: 'book' };
}

/**
 * Why the sell → rebuy comparison is a bound rather than a quote, if it is.
 *
 * @param {{filled: number, quantity: number, source: string}} sale - From {@link quoteSaleAgainstBook}
 * @param {{exhausted: boolean, source: string}} purchase - From {@link quotePurchaseAgainstBook}
 * @param {{name: string}} selectedRow - The row being sold
 * @param {{name: string}} bestRow - The row being bought
 * @param {number} quantity - Units on the table
 * @returns {string|null} A sentence for the panel, or null when both legs are covered
 */
function describeBookShortfall(sale, purchase, selectedRow, bestRow, quantity) {
    if (sale.source === 'book' && sale.filled < quantity) {
        return (
            `The visible book bids for only ${formatWithSeparator(Math.floor(sale.filled))} of ` +
            `${formatWithSeparator(quantity)} ${selectedRow.name} — the proceeds above are for those alone.`
        );
    }
    if (purchase.source === 'book' && purchase.exhausted) {
        return `The visible asks for ${bestRow.name} run out before the proceeds do — the rebuy count is a floor.`;
    }
    return null;
}

/**
 * The shrine planner's saved state, per character.
 *
 * A curated record, not a plain one: the targets are a list the user edits, and
 * a target they cleared must not come back from storage on the next save.
 * Scoped (the default) because a plan for which shrine levels to chase is one
 * character's business — the guild-shared trial plan is the unscoped case.
 *
 * Shape: `{ targets: { [buffHrid]: number }, collapsed: boolean,
 * suggestionsCollapsed: boolean, spendMode: 'auto'|'tokens'|'gold',
 * tokenCredits: { [creditHrid]: true } }`.
 * Stored key: `guildShrinePlan_<characterId>` in the `settings` store.
 *
 * `empty()` is a bare `{}` rather than the shape with its defaults filled in:
 * the pre-load merge is a shallow one with memory winning per key, so an
 * `empty()` carrying `targets: {}` would shadow the stored targets on the first
 * load and hand back an empty plan. Defaults are applied where the plan is
 * read instead ({@link planState}).
 */
const SHRINE_PLAN_KEY = 'guildShrinePlan';

/**
 * Fold a stored plan under the one in memory, for a save made before this character's plan has been read back
 * (or after a read that failed): the plan's own keys with memory winning, and the two maps entry by entry, so a
 * target typed in before the read is kept and no stored target is dropped.
 * @param {Object} stored - The plan as stored
 * @param {Object} memory - The plan as held
 * @returns {Object} The merged plan
 */
function mergeShrinePlans(stored, memory) {
    const maps = mergeMaps();
    const theirs = stored && typeof stored === 'object' ? stored : {};
    const ours = memory && typeof memory === 'object' ? memory : {};
    const merged = maps(theirs, ours);
    for (const key of ['targets', 'tokenCredits']) {
        if (theirs[key] || ours[key]) merged[key] = maps(theirs[key], ours[key]);
    }
    return merged;
}

const shrinePlanRecord = createCuratedRecord({
    base: SHRINE_PLAN_KEY,
    empty: () => ({}),
    merge: mergeShrinePlans,
    // Read when the planner opens and saved on every edit, so a second tab's target or ticked color would be
    // erased by this tab's whole copy. Each target is its own buff's level and each tick its own color, so
    // two tabs' edits to different ones do not conflict; a save writes this tab's changes and follows the
    // stored plan for the rest.
    threeWay: true,
    label: 'GuildShrinePlanner',
});

// A character switch re-initializes this feature (see feature-registry.js's
// character_switching / character_switched handlers) without a page reload,
// but the record is a module-level singleton: nothing else clears its
// in-memory copy between characters. Left alone, the next `load()` — a
// curated-record merge until the first readable load completes — would fold
// the departing character's still-resident targets, spend mode and fold
// state OVER the arriving character's own stored plan (memory wins per key),
// the same class of leak `loot-log-history.js` guards against for its own
// record. `reset()` is exactly what a character switch calls for — see its
// docstring in persisted-record.js.
//
// The pending edit is flushed *first*, and this is why the listener is async.
// This module's listener is registered at import time, which is before
// entrypoint.js installs feature-registry's — so on a switch it runs first,
// and a bare `reset()` here emptied the record before the registry's teardown
// could reach `cleanup()`'s "a plan edited in the last few hundred
// milliseconds is written now rather than dropped with the timer". Nothing was
// corrupted (an empty memory merges to whatever is stored, and `reset()`'s
// generation bump stands the save down rather than letting it write under the
// wrong key) — the edit was simply lost. Flushing here, before the reset,
// keeps that promise; `character_switching` is awaited by data-manager and
// fires before `currentCharacterId` moves, so the write lands under the
// departing character's key.
dataManager.on('character_switching', async () => {
    // A walk is one character's: a press in flight stands down and its done lines go
    guildCreditValue._walker?.reset();
    await guildCreditValue.flushPendingPlanSave();
    shrinePlanRecord.reset();
});

/**
 * The saved plan with its shape guaranteed — `targets` always an object.
 * @returns {{targets: Object<string, number>, collapsed: boolean}} The live record
 */
function planState() {
    const plan = shrinePlanRecord.get();
    if (!plan.targets || typeof plan.targets !== 'object') plan.targets = {};
    return plan;
}

/**
 * The three ways the planner may be told to settle a credit shortfall.
 *
 * `auto` is the recommendation — cheapest path per color
 * ({@link chooseCreditPath}). The other two are the player overriding it: one
 * pocket for everything, because "spend tokens" and "spend gold" are real
 * positions to take (a token hoard with nothing else to buy, a gold pile and no
 * patience) that a per-color cost comparison cannot know about.
 */
export const SPEND_MODES = ['auto', 'tokens', 'gold'];

/** What each mode is called on its button */
const SPEND_MODE_LABELS = { auto: 'Auto', tokens: 'Tokens', gold: 'Gold' };

/**
 * The saved spend mode, normalised.
 *
 * A plan written before this option existed carries no `spendMode` at all, and
 * `auto` — the only behaviour it could have been saved under — is what it means.
 * Read rather than defaulted into the record, so a plan is not rewritten with a
 * key the player never chose.
 *
 * @returns {string} One of {@link SPEND_MODES}
 */
function spendMode() {
    const mode = planState().spendMode;
    return SPEND_MODES.includes(mode) ? mode : 'auto';
}

/**
 * The credit colors the player has marked "cover with tokens", as a Set.
 *
 * A per-color override over the spend mode, not a fourth mode: the player
 * knows they will exchange tokens for a color — a hoard earmarked for it, or
 * simply a decision already made — and every one of that color's credits is
 * then an exchange to make rather than materials to shop for, whatever the
 * per-color price comparison says. Only an explicit `true` counts, so a
 * record touched by an older write (or a merge) cannot cover a color the
 * player never ticked.
 *
 * @param {Object|null} plan - The live plan record, from {@link planState}
 * @returns {Set<string>} Credit hrids covered with tokens
 */
export function tokenCoveredCredits(plan) {
    const covered = plan?.tokenCredits;
    if (!covered || typeof covered !== 'object') return new Set();
    return new Set(Object.keys(covered).filter((creditHrid) => covered[creditHrid] === true));
}

/**
 * Split a bill of owed credits by the path each color is settled down.
 *
 * The token side is what the guild shop exchanges for; the market side is what
 * the shopping list and the conversion steps are drawn from. A color with no
 * usable path at all lands on the market side — the same rule as
 * {@link planNextBuys}: the shopping list skips what nothing converts into,
 * which is the same silence it gave before, and the token side must not claim
 * an exchange it cannot price.
 *
 * @param {Object<string, number>} owedCredits - creditHrid → credits still owed
 * @param {Function} pathFor - creditHrid → decision from {@link chooseCreditPath}
 * @returns {{marketOwed: Object<string, number>, tokenOwed: Object<string, number>}} The two bills
 */
export function splitOwedCredits(owedCredits, pathFor = () => ({ path: 'tokens' })) {
    const marketOwed = {};
    const tokenOwed = {};
    for (const [itemHrid, owed] of Object.entries(owedCredits || {})) {
        if ((pathFor(itemHrid) || {}).path === 'tokens') tokenOwed[itemHrid] = owed;
        else marketOwed[itemHrid] = owed;
    }
    return { marketOwed, tokenOwed };
}

/**
 * What one token spent on a color saves against buying its materials.
 *
 * A token buys `1 / tokensPerCredit` credits of the color, and the alternative
 * to having them is paying `marketGold` per credit for the conversion materials,
 * so the gold a token displaces here is the one divided by the other. The token's
 * own worth (`tokenGold`) is deliberately not subtracted: it is the same number
 * for every color — the best gold-per-token across all of them — so subtracting
 * it cannot reorder the list, and leaving it out keeps the figure something the
 * row can state plainly ("1 tok here saves X gold") rather than a margin over an
 * average the player never sees.
 *
 * @param {Object|null} decision - From {@link chooseCreditPath}/{@link applySpendMode}
 * @returns {number|null} Gold saved per token, or null when the color is unpriceable
 */
export function goldSavedPerToken(decision) {
    const perCredit = Number(decision?.tokensPerCredit);
    const market = Number(decision?.marketGold);
    if (!(perCredit > 0) || !(market > 0)) return null;
    return market / perCredit;
}

/** How close two gold-per-token figures have to be to share the crown */
const TOKEN_VALUE_TIE_TOLERANCE = 1e-9;

/**
 * Rank the colors by how well a token is spent on each.
 *
 * The question the per-color token toggles raise and never answered: tokens are
 * finite, every color will take them, and the exchange rates are asymmetric
 * enough that the same token buys ten blue credits or a sixtieth of a gold one.
 * Ranking by {@link goldSavedPerToken} answers it in the only currency both sides
 * share.
 *
 * A color whose materials have no market price is not ranked last — it is not
 * ranked at all (`unpriced`), because "no price seen" is not "worth nothing" and
 * guessing one would be the same invention the rest of this file refuses.
 *
 * @param {Array<string>} creditHrids - The colors to rank
 * @param {Function} decisionFor - creditHrid → decision from {@link chooseCreditPath}
 * @returns {Array<{itemHrid: string, goldPerToken: number|null, unpriced: boolean, best: boolean}>}
 *   Best first, unpriced colors last
 */
export function rankTokenCoverValue(creditHrids, decisionFor = () => null) {
    const rows = (Array.isArray(creditHrids) ? creditHrids : []).map((itemHrid) => {
        const value = goldSavedPerToken(decisionFor(itemHrid));
        return { itemHrid, goldPerToken: value, unpriced: value === null, best: false };
    });
    rows.sort((a, b) => {
        if (a.unpriced !== b.unpriced) return a.unpriced ? 1 : -1;
        if (!a.unpriced && a.goldPerToken !== b.goldPerToken) return b.goldPerToken - a.goldPerToken;
        return a.itemHrid.localeCompare(b.itemHrid);
    });
    const top = rows.find((row) => !row.unpriced)?.goldPerToken;
    if (top > 0)
        for (const row of rows)
            if (!row.unpriced && row.goldPerToken >= top * (1 - TOKEN_VALUE_TIE_TOLERANCE)) row.best = true;
    return rows;
}

/** How long the target inputs sit still before the plan is written */
const PLAN_SAVE_DEBOUNCE_MS = 400;
/**
 * How long the shrine block waits for the modal to settle before recomputing.
 * An upgrade lands as a burst — the game rewrites the requirement rows and the
 * deduction arrives as its own `items_updated` — and the block is a full
 * re-render, so the two are coalesced the way the advisor's redraw is.
 */
const SHRINE_RERENDER_DEBOUNCE_MS = 50;

/**
 * Where the caret sits in an input. A number input reports none (its selection is not exposed), so the
 * result is then empty and the caret is left where focus puts it.
 * @param {HTMLInputElement} input
 * @returns {{start?: number, end?: number}}
 */
function caretOf(input) {
    try {
        const { selectionStart: start, selectionEnd: end } = input;
        return Number.isInteger(start) && Number.isInteger(end) ? { start, end } : {};
    } catch {
        return {};
    }
}

/**
 * Put a caret read by {@link caretOf} back; a field that refuses a selection keeps the one focus gave it.
 * @param {HTMLInputElement} input
 * @param {{start?: number, end?: number}} caret
 */
function restoreCaret(input, caret) {
    if (!Number.isInteger(caret?.start)) return;
    try {
        input.setSelectionRange(caret.start, caret.end);
    } catch {
        // number inputs have no selection to set
    }
}

/**
 * Walk a token-cost-ascending list of single-level buys, taking each one the
 * remaining balance still covers.
 *
 * Deliberately single-level-ahead: buying a level changes what that buff's
 * *next* level costs, so this is an "if you spent everything right now" figure
 * and not a claim about an optimal spend.
 *
 * @param {Array<{tokenCost: number}>} options - Sorted by `tokenCost` ascending
 * @param {number} balance - Guild tokens held
 * @returns {{count: number, spent: number}} How many are covered and what they cost
 */
export function greedyAffordable(options, balance) {
    let spent = 0;
    let count = 0;
    for (const option of Array.isArray(options) ? options : []) {
        const cost = Number(option?.tokenCost) || 0;
        // Ascending order means the first miss is the last: nothing further down
        // the list is cheaper than the one that just failed to fit.
        if (spent + cost > balance) break;
        spent += cost;
        count += 1;
    }
    return { count, spent };
}

/**
 * A credit's name with the word "Credit" taken off, for a dense list that is
 * entirely about guild credits.
 *
 * "12,000 Blue Guild Credit, 1,200 Purple Guild Credit" is four fifths the same
 * two words repeated, and it was that repetition — not the numbers — that pushed
 * the suggestion rows past the modal's right edge. The full name still travels
 * with every shortened one, in a `title`.
 *
 * @param {string} name - The credit's display name
 * @returns {string} The distinguishing part of it, or the whole name when
 *   shortening would leave nothing
 */
export function shortCreditName(name) {
    const full = String(name || '').trim();
    const short = full
        .replace(/\s*guild\s+credits?$/i, '')
        .replace(/\s*credits?$/i, '')
        .trim();
    return short || full;
}

/**
 * How close the two paths may be and still count as level.
 *
 * `0.1 × 1500` is `150.00000000000003`, and the color a token is worth the most
 * on prices out at exactly that against its own market cost — so without a
 * tolerance the recommendation would turn on the last bit of a double.
 */
const PATH_TIE_TOLERANCE = 1e-9;

/**
 * The Guild Shop's token→credit rate for one color: what the game publishes, else what is
 * standard.
 *
 * The game publishes every rate in the guild token's own `guildCreditConversions`; the table is
 * a reading of the shop as it was when the rates were written down, and the game can rebalance,
 * so the published one wins and the table fills any color it does not name.
 *
 * @param {string} creditHrid - Credit hrid
 * @returns {Object|null} The rate, tagged with its `source`, or null
 */
export function tokenRateFor(creditHrid) {
    try {
        const published = exchangesFromClientData(dataManager.getInitClientData?.()).find(
            (exchange) => exchange.creditItemHrid === creditHrid && Number(exchange.creditsPerToken) > 0
        );
        if (published) return { ...published, source: 'client' };
    } catch {
        // Client data that cannot be read is not a reason to lose the default
    }
    return defaultTokenRate(creditHrid);
}

/**
 * What a token is worth in gold, so a token cost and a gold cost can be compared.
 *
 * Not computed here: `guild-token-value.js` already answers exactly this
 * question — the best gold-per-token across colors, `credits per token × that
 * color's cheapest gold-per-credit`, maximised — and answering it twice is how
 * two parts of one modal end up disagreeing. All this adds is the exchange list
 * to maximise over, which is the game's published rates over this file's defaults.
 *
 * The pricing side is `ask` to match everything else the planner buys with: the
 * alternative to spending a token is buying the materials at their ask price, so
 * the token has to be valued against the same side of the book.
 *
 * @param {Object} itemDetailMap - The game's items
 * @param {string} [pricingMode='ask'] - Pricing side for the credit half
 * @returns {number|null} Gold per token, or null when nothing is priceable
 */
export function goldPerTokenFor(itemDetailMap, pricingMode = 'ask') {
    try {
        const valuation = explainGuildTokenValue(pricingMode, {
            clientData: { itemDetailMap },
            defaultRates: true,
        });
        return Number(valuation?.gold) > 0 ? valuation.gold : null;
    } catch {
        return null;
    }
}

/**
 * Tokens per single credit at a rate, un-rounded.
 *
 * The marginal cost, which is the figure a comparison wants —
 * {@link tokensForCredits} rounds up to whole exchanges, and rounding a single
 * blue credit up to a whole token would price it at ten times what the next one
 * costs.
 *
 * @param {Object|null} rate - A rate, published or standard
 * @returns {number|null} Tokens per credit, or null without a usable rate
 */
export function tokensPerCredit(rate) {
    const tokens = Number(rate?.tokensPerExchange);
    const credits = Number(rate?.creditsPerExchange);
    if (tokens > 0 && credits > 0) return tokens / credits;
    const perToken = Number(rate?.creditsPerToken);
    return perToken > 0 ? 1 / perToken : null;
}

/**
 * The cheaper of the two ways to get one credit of a color.
 *
 * The rates make token costs wildly asymmetric — a blue credit is a tenth of a
 * token and a gold one is sixty — so a flat "convert tokens" assumption is a
 * recommendation to burn sixty tokens on something the market sells for less
 * than one is worth. Both paths are priced in gold: the token path through the
 * token's own opportunity cost, the market path through the cheapest conversion
 * into that color.
 *
 * Ties go to the token, and a tie is not a rare case: the token is valued at its
 * *best* use, so the color that best use names prices out exactly level with
 * its own market cost. Sending that color through the shop and every other one
 * to the market is the whole recommendation in one sentence — spend tokens where
 * they buy the most, buy the rest with gold — and it falls out of the comparison
 * rather than being asserted over it. Breaking the tie the other way would send
 * every color to the market and leave the tokens with nothing to do; a token
 * cannot be sold, so at equal value the one already held beats gold that has to
 * be found. The tolerance is there because the tie is a floating-point one.
 *
 * @param {Object} [options]
 * @param {Object|null} [options.rate] - The color's token→credit rate
 * @param {number|null} [options.marketGoldPerCredit] - Cheapest gold per credit on the market
 * @param {number|null} [options.goldPerToken] - What a token is worth, from {@link goldPerTokenFor}
 * @returns {{path: string, tokensPerCredit: number|null, tokenGold: number|null,
 *   marketGold: number|null}} `path` is `'tokens'`, `'market'` or `'unknown'`
 */
export function chooseCreditPath({ rate = null, marketGoldPerCredit = null, goldPerToken = null } = {}) {
    const perCredit = tokensPerCredit(rate);
    const market = Number(marketGoldPerCredit) > 0 ? Number(marketGoldPerCredit) : null;
    const perToken = Number(goldPerToken) > 0 ? Number(goldPerToken) : null;

    // No rate: the market is the only path there is, and when it has no price
    // either there is nothing to recommend and the row says so
    if (!(perCredit > 0))
        return {
            path: market === null ? 'unknown' : 'market',
            tokensPerCredit: null,
            tokenGold: null,
            marketGold: market,
        };

    // No price for this color's conversions, or no token valuation to compare
    // against: fall back to the token path rather than invent a gold figure
    if (market === null || perToken === null)
        return {
            path: 'tokens',
            tokensPerCredit: perCredit,
            tokenGold: perToken === null ? null : perCredit * perToken,
            marketGold: market,
        };

    const tokenGold = perCredit * perToken;
    return {
        path: tokenGold <= market * (1 + PATH_TIE_TOLERANCE) ? 'tokens' : 'market',
        tokensPerCredit: perCredit,
        tokenGold,
        marketGold: market,
    };
}

/**
 * How much dearer the forced path has to be before the row says so.
 *
 * A percent, not {@link PATH_TIE_TOLERANCE}'s float epsilon: the disclosure is
 * about a decision the player would want to reconsider, and a rounding-error
 * difference is not one. It is deliberately low all the same — the point is that
 * an overpay is never silent, not that only large ones are mentioned.
 */
const OVERPAY_TOLERANCE = 0.01;

/**
 * The recommendation, bent to the mode the player picked.
 *
 * `auto` hands the decision straight back. The forced modes take the path they
 * are named after *when that path exists for the color*, and fall back to the
 * other one when it does not — never to nothing. A color with no token rate
 * (the ninth color nobody has opened the exchange for) cannot be converted no
 * matter how firmly Tokens is selected, and a color nothing on the market
 * converts into at a known price cannot be bought; dropping either from the plan
 * would make an unaffordable buy look affordable, which is the one thing this
 * section must never do. The fallback is recorded rather than hidden
 * (`fallback`), and so is the fact that the mode overrode the cheaper path
 * (`forced`, with `autoPath` naming what the recommendation would have done) —
 * both are said out loud in the row's tooltip.
 *
 * @param {Object} decision - From {@link chooseCreditPath}
 * @param {string} [mode='auto'] - One of {@link SPEND_MODES}
 * @returns {{path: string, tokensPerCredit: number|null, tokenGold: number|null,
 *   marketGold: number|null, mode: string, autoPath: string, forced: boolean,
 *   fallback: boolean}} The decision the whole section is then drawn from
 */
export function applySpendMode(decision, mode = 'auto') {
    const base = decision || { path: 'unknown', tokensPerCredit: null, tokenGold: null, marketGold: null };
    const autoPath = base.path;
    if (mode !== 'tokens' && mode !== 'gold')
        return { ...base, mode: 'auto', autoPath, forced: false, fallback: false };

    // What each path needs to be usable at all: a rate to exchange at, and a
    // priced conversion to shop for. The same two tests `buyTokenCost` makes.
    const canTokens = Number(base.tokensPerCredit) > 0;
    const canMarket = Number(base.marketGold) > 0;
    const wanted = mode === 'tokens' ? 'tokens' : 'market';
    const wantedUsable = wanted === 'tokens' ? canTokens : canMarket;
    const otherUsable = wanted === 'tokens' ? canMarket : canTokens;
    const other = wanted === 'tokens' ? 'market' : 'tokens';

    const path = wantedUsable ? wanted : otherUsable ? other : 'unknown';
    return { ...base, path, mode, autoPath, forced: path !== autoPath, fallback: !wantedUsable };
}

/**
 * The guild tokens it takes to buy a number of credits at a known rate.
 *
 * The guild shop trades in whole exchanges — "1 → 10" is one token for ten green
 * credits, and there is no way to hand over a third of a token — so a part-filled
 * exchange costs a whole one. When the reading kept both sides
 * (`tokensPerExchange`/`creditsPerExchange`) that granularity is honoured
 * exactly; a reading that only carries a ratio is rounded up to whole tokens,
 * which is the same rule at a batch size of one.
 *
 * @param {number} credits - Credits wanted
 * @param {Object|null} rate - An exchange, or null when none is known
 * @returns {number|null} Tokens needed, or null when no rate is known
 */
export function tokensForCredits(credits, rate) {
    const wanted = Number(credits) || 0;
    if (wanted <= 0) return 0;
    if (!rate) return null;

    const perExchange = Number(rate.creditsPerExchange);
    const tokensPer = Number(rate.tokensPerExchange);
    if (perExchange > 0 && tokensPer > 0) return Math.ceil(wanted / perExchange) * tokensPer;

    const perToken = Number(rate.creditsPerToken);
    if (perToken > 0) return Math.ceil(wanted / perToken);
    return null;
}

/**
 * The credits a token budget actually buys, in whole exchanges.
 *
 * The inverse of {@link tokensForCredits} and rounded the opposite way for the
 * same reason: the counter does not make change, so a budget that covers three
 * and a half exchanges buys three.
 *
 * @param {number} tokens - Tokens available to spend
 * @param {Object|null} rate - The color's token→credit rate
 * @returns {number} Credits obtainable, 0 when the budget or the rate buys nothing
 */
export function creditsForTokens(tokens, rate) {
    const budget = Number(tokens) || 0;
    if (budget <= 0 || !rate) return 0;

    const perExchange = Number(rate.creditsPerExchange);
    const tokensPer = Number(rate.tokensPerExchange);
    if (perExchange > 0 && tokensPer > 0) return Math.floor(budget / tokensPer) * perExchange;

    const perToken = Number(rate.creditsPerToken);
    return perToken > 0 ? Math.floor(budget * perToken) : 0;
}

/**
 * Hold the token half of a plan to the tokens the player actually has spare.
 *
 * The token bill and the plan's own `guildTokenCost` come out of one pocket, and
 * nothing was making them share it: the still-needed box would net the level
 * costs against the balance, then recommend conversions worth multiples of that
 * same balance on top — a plan unaffordable in tokens before the first exchange.
 * The budget is therefore what is left *after* the levels take their cut, which
 * is the `spare` the row notes were already measured against.
 *
 * A color the recommendation chose (`auto`) is advice, and advice that cannot be
 * taken is worse than none: it is capped to whole exchanges the budget covers and
 * the remainder goes back to the market side, where the shopping list can price
 * it. A color the *player* chose — a ticked cover, or Tokens mode — is not
 * advice and is not overruled: it keeps its whole exchange, takes the budget
 * first, and is flagged so the step can say how far past the spare it reaches.
 *
 * @param {Object<string, number>} tokenOwed - creditHrid → credits owed on the token path
 * @param {number} budget - Tokens spare after the plan's own token cost
 * @param {Object} [options]
 * @param {Function} [options.rateFor] - creditHrid → token→credit rate
 * @param {Function} [options.decisionFor] - creditHrid → decision, for the ordering and `mode`
 * @returns {{tokenOwed: Object<string, number>, marketOwed: Object<string, number>,
 *   capped: Object<string, {chosen: boolean, tokens: number, credits: number, remainder: number,
 *   over: number}>}} The two bills and what had to be cut back
 */
export function capTokenPlanToBudget(tokenOwed, budget, { rateFor = tokenRateFor, decisionFor = () => null } = {}) {
    const keptTokenOwed = {};
    const marketOwed = {};
    const capped = {};
    let left = Math.max(0, Number(budget) || 0);

    const chosenHere = (hrid) => (decisionFor(hrid) || {}).mode === 'tokens';
    // Chosen colors first — they are not competing for the budget, they are
    // claiming it — then best value per token, then the hrid so the order is
    // stable when two colors are worth the same
    const entries = Object.entries(tokenOwed || {}).filter(([, owed]) => Number(owed) > 0);
    entries.sort(([aHrid], [bHrid]) => {
        if (chosenHere(aHrid) !== chosenHere(bHrid)) return chosenHere(aHrid) ? -1 : 1;
        const a = goldSavedPerToken(decisionFor(aHrid));
        const b = goldSavedPerToken(decisionFor(bHrid));
        if (a !== b) return (b === null ? -Infinity : b) - (a === null ? -Infinity : a);
        return aHrid.localeCompare(bHrid);
    });

    for (const [itemHrid, owed] of entries) {
        const rate = rateFor(itemHrid);
        const tokens = tokensForCredits(owed, rate);
        // No rate to exchange at: there is no token figure to hold to a budget,
        // and the conversion plan drops it anyway
        if (!(tokens > 0)) {
            keptTokenOwed[itemHrid] = owed;
            continue;
        }
        if (chosenHere(itemHrid)) {
            keptTokenOwed[itemHrid] = owed;
            if (tokens > left)
                capped[itemHrid] = { chosen: true, tokens, credits: owed, remainder: 0, over: tokens - left };
            left = Math.max(0, left - tokens);
            continue;
        }
        if (tokens <= left) {
            keptTokenOwed[itemHrid] = owed;
            left -= tokens;
            continue;
        }
        const credits = Math.min(creditsForTokens(left, rate), owed);
        const spent = credits > 0 ? tokensForCredits(credits, rate) || 0 : 0;
        if (credits > 0) keptTokenOwed[itemHrid] = credits;
        marketOwed[itemHrid] = owed - credits;
        capped[itemHrid] = { chosen: false, tokens: spent, credits, remainder: owed - credits, over: 0 };
        left = Math.max(0, left - spent);
    }

    return { tokenOwed: keptTokenOwed, marketOwed, capped };
}

/**
 * What one single-level buy costs under its cheapest acquisition plan.
 *
 * The level's own `guildTokenCost` is unavoidable. Its credit shortfall — what
 * is left after the inventory is netted off — is not: each color is settled the
 * cheaper of the two ways, and `pathFor` is what says which
 * ({@link chooseCreditPath}). A color the plan sends through the guild shop adds
 * its whole-exchange token cost to `effective`; a color it sends to the market
 * adds gold to `marketGold` and nothing to the token bill.
 *
 * `effective` stays a *token* figure on purpose: it is what the token balance is
 * spent against, so it is what the ✓ and the ranking can honestly be judged on.
 * The gold half is carried beside it rather than folded in, because gold and
 * tokens are not the same pocket.
 *
 * A color with neither a rate nor a market price adds nothing to either total
 * and is reported in `unknown` instead, to be said out loud on the row — a
 * guessed rate would turn a number this script does not have into one it appears
 * to. Such a buy is then judged on its direct token cost alone; declaring it
 * unaffordable would be its own overclaim from the same ignorance.
 *
 * @param {{tokenCost: number, creditCosts: Array<{itemHrid: string, count: number}>}} buy - One buy
 * @param {Object<string, number>} creditBalances - creditHrid → credits on hand
 * @param {Function} rateFor - creditHrid → token→credit rate or null
 * @param {Function} [pathFor] - creditHrid → decision from {@link chooseCreditPath};
 *   defaults to the token path, which is what a caller with no market data has
 * @returns {{direct: number, conversionTokens: number, effective: number, marketGold: number,
 *   conversions: Array<Object>, market: Array<Object>, unknown: Array<Object>}} The breakdown
 */
export function buyTokenCost(buy, creditBalances = {}, rateFor = () => null, pathFor = () => ({ path: 'tokens' })) {
    const direct = Number(buy?.tokenCost) || 0;
    const conversions = [];
    const market = [];
    const unknown = [];
    let conversionTokens = 0;
    let marketGold = 0;

    for (const { itemHrid, count } of buy?.creditCosts || []) {
        const gap = Math.max(0, (Number(count) || 0) - (Number(creditBalances?.[itemHrid]) || 0));
        if (gap <= 0) continue;
        const rate = rateFor(itemHrid) || null;
        const decision = pathFor(itemHrid) || { path: 'tokens' };

        if (decision.path === 'market' && Number(decision.marketGold) > 0) {
            const gold = decision.marketGold * gap;
            marketGold += gold;
            market.push({ itemHrid, gap, goldPerCredit: decision.marketGold, gold, decision });
            continue;
        }

        const tokens = tokensForCredits(gap, rate);
        if (!(tokens > 0)) {
            unknown.push({ itemHrid, gap });
            continue;
        }
        conversionTokens += tokens;
        conversions.push({ itemHrid, gap, tokens, rate, decision });
    }

    return {
        direct,
        conversionTokens,
        effective: direct + conversionTokens,
        marketGold,
        conversions,
        market,
        unknown,
    };
}

/**
 * Rank the single-level buys by what they genuinely cost in tokens, and walk the
 * balance down that ranking.
 *
 * The ranking is by *effective* token cost — the level's own token price plus
 * whatever the guild shop would charge in tokens to make up its credit shortfall
 * — because that is the number the token balance is actually spent against. A
 * cheap level whose credits you do not hold can easily cost more than a dearer
 * one whose credits you do.
 *
 * The walk then re-prices each buy against the balances the buys before it left
 * behind, so two levels wanting the same credit do not both claim the same stack.
 * A buy the remaining balance cannot cover is skipped, not the end of the walk:
 * the rows are ranked on their cost before any repricing, and a buy whose held
 * credits an earlier one used up costs more than it was ranked at, so a later
 * row can still fit what is left. The result stays greedy, not optimal.
 *
 * What the taken buys are still short of comes back split by which path the
 * recommendation sends it down: `owedCredits` for the colors the market wins —
 * the bill the marketplace hand-off under the list is drawn from — and
 * `owedTokenCredits` for the colors the guild shop wins, which the hand-off
 * lists as exchanges rather than shopping. The same arithmetic feeds both, so
 * the list and the plan under it cannot disagree.
 *
 * Still deliberately single-level-ahead: buying a level changes what that buff's
 * next level costs, so this is "if you spent everything right now" and not a
 * claim about an optimal spend.
 *
 * @param {Array<Object>} buys - Single-level buys, as `renderSuggestions` builds them
 * @param {Object} [context] - What is held and what is known
 * @param {number} [context.tokenBalance=0] - Guild tokens on hand
 * @param {Object<string, number>} [context.creditBalances={}] - creditHrid → credits on hand
 * @param {Function} [context.rateFor] - creditHrid → token→credit rate or null
 * @param {Function} [context.pathFor] - creditHrid → decision from {@link chooseCreditPath}
 * @returns {{rows: Array<Object>, count: number, spent: number, conversionSpent: number,
 *   directSpent: number, marketSpent: number, owedCredits: Object<string, number>,
 *   owedTokenCredits: Object<string, number>}} The ranked rows and the walk
 */
export function planNextBuys(
    buys,
    { tokenBalance = 0, creditBalances = {}, rateFor = () => null, pathFor = () => ({ path: 'tokens' }) } = {}
) {
    const rows = (Array.isArray(buys) ? buys : []).map((buy) => ({
        buy,
        ...buyTokenCost(buy, creditBalances, rateFor, pathFor),
        affordable: false,
    }));
    rows.sort(
        (a, b) => a.effective - b.effective || String(a.buy?.label ?? '').localeCompare(String(b.buy?.label ?? ''))
    );

    const remaining = { ...creditBalances };
    const owedCredits = {};
    const owedTokenCredits = {};
    let tokens = Number(tokenBalance) || 0;
    let count = 0;
    let spent = 0;
    let conversionSpent = 0;
    let marketSpent = 0;

    for (const row of rows) {
        const cost = buyTokenCost(row.buy, remaining, rateFor, pathFor);
        if (cost.effective > tokens) continue;

        tokens -= cost.effective;
        spent += cost.effective;
        conversionSpent += cost.conversionTokens;
        marketSpent += cost.marketGold;
        count += 1;
        row.affordable = true;

        for (const { itemHrid, count: needed } of row.buy?.creditCosts || []) {
            const held = Number(remaining[itemHrid]) || 0;
            const used = Math.min(held, Number(needed) || 0);
            remaining[itemHrid] = held - used;
            const gap = (Number(needed) || 0) - used;
            if (gap <= 0) continue;
            // A color with no path at all lands on the market side: the shopping
            // list skips what nothing converts into, which is the same silence it
            // gave before, and the token side must not claim a conversion it
            // cannot price
            const owed = (pathFor(itemHrid) || {}).path === 'tokens' ? owedTokenCredits : owedCredits;
            owed[itemHrid] = (owed[itemHrid] || 0) + gap;
        }
    }

    return {
        rows,
        count,
        spent,
        conversionSpent,
        directSpent: spent - conversionSpent,
        marketSpent,
        owedCredits,
        owedTokenCredits,
    };
}

/**
 * A price with an order book (or the player's own override) behind it. An item whose book side is empty is still
 * priced by `getItemPrice`, off the game's official value map; nothing is on sale at that figure, so a plan that
 * buys the item, or weighs a token against it, must not use it. The same gate `guild-credit-pricing.js` applies,
 * so the planner, net worth and the upgrade advisor agree on what a credit costs.
 * @param {string} itemHrid - Item
 * @param {Object} options - As `getItemPrice` takes them
 * @returns {number|null} The price, or null when unpriced or only estimated
 */
function quotedPrice(itemHrid, options) {
    const { price, estimated } = getItemPriceInfo(itemHrid, options);
    return estimated ? null : price;
}

/**
 * Build cheapest-gold-per-credit maps for both sell and buy sides.
 * @param {Object} itemDetailMap
 * @returns {{ sell: Object, buy: Object }}
 */
function buildCheapestPerCredit(itemDetailMap) {
    const sell = {};
    const buy = {};
    for (const [hrid, item] of Object.entries(itemDetailMap)) {
        for (const conv of item.guildCreditConversions || []) {
            const creditHrid = conv.creditItemHrid;
            const sellPrice = quotedPrice(hrid, { mode: 'ask', side: 'buy' });
            const buyPrice = quotedPrice(hrid, { mode: 'bid', side: 'buy' });
            if (sellPrice > 0) {
                const gpc = (sellPrice * conv.itemCount) / conv.creditCount;
                if (!sell[creditHrid] || gpc < sell[creditHrid]) sell[creditHrid] = gpc;
            }
            if (buyPrice > 0) {
                const gpc = (buyPrice * conv.itemCount) / conv.creditCount;
                if (!buy[creditHrid] || gpc < buy[creditHrid]) buy[creditHrid] = gpc;
            }
        }
    }
    return { sell, buy };
}

/**
 * Build top-N conversion options per credit type, ranked by gold per credit ascending on one side.
 * @param {Object} itemDetailMap
 * @param {number} n
 * @param {'askGPC'|'bidGPC'} [rankBy='askGPC'] - The side the N cheapest are picked on
 * @returns {Object} Map of creditHrid → array of up to n options
 */
function buildTopConversions(itemDetailMap, n, rankBy = 'askGPC') {
    const byCredit = {};
    for (const [hrid, item] of Object.entries(itemDetailMap)) {
        for (const conv of item.guildCreditConversions || []) {
            const creditHrid = conv.creditItemHrid;
            const askPrice = quotedPrice(hrid, { mode: 'ask', side: 'buy' });
            const bidPrice = quotedPrice(hrid, { mode: 'bid', side: 'buy' });
            if (!askPrice && !bidPrice) continue;
            const askGPC = askPrice > 0 ? (askPrice * conv.itemCount) / conv.creditCount : null;
            const bidGPC = bidPrice > 0 ? (bidPrice * conv.itemCount) / conv.creditCount : null;
            if (!byCredit[creditHrid]) byCredit[creditHrid] = [];
            byCredit[creditHrid].push({
                hrid,
                name: item.name,
                itemCount: conv.itemCount,
                creditCount: conv.creditCount,
                askPrice,
                bidPrice,
                askGPC,
                bidGPC,
            });
        }
    }
    for (const creditHrid of Object.keys(byCredit)) {
        byCredit[creditHrid].sort((a, b) => {
            if (a[rankBy] === null && b[rankBy] === null) return 0;
            if (a[rankBy] === null) return 1;
            if (b[rankBy] === null) return -1;
            return a[rankBy] - b[rankBy];
        });
        byCredit[creditHrid] = byCredit[creditHrid].slice(0, n);
    }
    return byCredit;
}

/**
 * The upgrade cost table of a character that cannot buy.
 * @param {Array<{itemName: string, required: number, owned: number}>} rows
 * @returns {HTMLTableElement}
 */
function neededTable(rows) {
    const table = document.createElement('table');
    table.style.cssText = 'width:100%; border-collapse:collapse;';
    const addRow = (cells, tag, color) => {
        const tr = table.insertRow();
        cells.forEach((text, index) => {
            const cell = document.createElement(tag);
            cell.style.cssText = `padding:3px 6px; text-align:${index ? 'right' : 'left'}; color:${color};`;
            cell.textContent = text;
            tr.appendChild(cell);
        });
    };
    addRow(['Item', 'Needed', 'Held'], 'th', '#6b7280');
    for (const row of rows) {
        addRow([row.itemName, row.required.toLocaleString(), row.owned.toLocaleString()], 'td', '#e0e0e0');
    }
    return table;
}

/**
 * The raw materials to buy for a bill of still-owed credits.
 *
 * The same walk the shrine cost table does for one upgrade, applied to the
 * planner's whole target list: each credit is bought through its cheapest
 * conversion (`buildTopConversions` has already ranked them ask-per-credit
 * ascending, so `[0]` is that one), the conversion is a fixed
 * `itemCount → creditCount` trade so a part-filled trade still costs a whole
 * one, and what is already sitting in the inventory comes off the end.
 *
 * Materials are pooled by hrid before the inventory is subtracted — two credits
 * whose cheapest conversion is the same bar want one number, not two competing
 * ones each claiming the whole stack.
 *
 * A credit with no conversion at all is skipped. Nothing is lost by that: the
 * amount is still owed and still listed in the totals above, it just has no
 * market item behind it to go and buy, so there is no tab to open for it.
 *
 * Guild tokens never appear here. They are not a market item and have no
 * `guildCreditConversions` entry — they come from trials — so they are the
 * planner's one cost the marketplace cannot answer.
 *
 * @param {Object<string, number>} owedCredits - creditHrid → credits still owed
 * @param {Object} topConversions - From {@link buildTopConversions}
 * @param {Array<Object>} inventory - The character's items
 * @returns {Array<{itemHrid: string, name: string, count: number}>} Shopping-list shape
 */
export function creditShortfallMaterials(owedCredits, topConversions, inventory) {
    const wanted = new Map();
    for (const [creditHrid, owed] of Object.entries(owedCredits || {})) {
        if (!(owed > 0)) continue;
        const top = (topConversions?.[creditHrid] || [])[0];
        if (!top?.hrid || !(top.creditCount > 0) || !(top.itemCount > 0)) continue;
        const qtyNeeded = Math.ceil(owed / top.creditCount) * top.itemCount;
        const prior = wanted.get(top.hrid);
        if (prior) prior.count += qtyNeeded;
        else wanted.set(top.hrid, { itemHrid: top.hrid, name: top.name, count: qtyNeeded });
    }

    const mats = [];
    for (const mat of wanted.values()) {
        const missing = mat.count - heldInInventory(inventory, mat.itemHrid);
        if (missing > 0) mats.push({ ...mat, count: missing });
    }
    return mats;
}

/**
 * The exchanges to make once the shortfall's materials are in the bag.
 *
 * `creditShortfallMaterials` answers "what do I buy"; this answers the step
 * after it, and off the same conversion option — `topConversions[hrid][0]`, the
 * cheapest ask-per-credit route — so the two can never name different items for
 * the same credit. The quantities are the *whole* trade, not the shopping list's:
 * a stack already in the inventory comes off what has to be bought and does not
 * come off what has to be handed over the counter.
 *
 * The rounding is the same part-filled-trade rule: 10 credits bought 4 at a time
 * is three trades, which is 12 credits, and the plan says 12 rather than pretend
 * the counter will make change.
 *
 * @param {Object<string, number>} owedCredits - creditHrid → credits still owed
 * @param {Object} topConversions - From {@link buildTopConversions}
 * @param {Object} [itemDetailMap] - The game's items, for display names
 * @returns {Array<{creditItemHrid: string, creditName: string, itemHrid: string, itemName: string,
 *   itemCount: number, creditCount: number, owed: number}>} One step per credit
 */
export function creditConversionPlan(owedCredits, topConversions, itemDetailMap = {}) {
    const steps = [];
    for (const [creditHrid, owed] of Object.entries(owedCredits || {})) {
        if (!(owed > 0)) continue;
        const top = (topConversions?.[creditHrid] || [])[0];
        if (!top?.hrid || !(top.creditCount > 0) || !(top.itemCount > 0)) continue;
        const trades = Math.ceil(owed / top.creditCount);
        steps.push({
            creditItemHrid: creditHrid,
            creditName: itemDetailMap?.[creditHrid]?.name || creditHrid.split('/').pop().replace(/_/g, ' '),
            itemHrid: top.hrid,
            itemName: top.name,
            itemCount: trades * top.itemCount,
            creditCount: trades * top.creditCount,
            owed,
        });
    }
    steps.sort((a, b) => a.creditName.localeCompare(b.creditName));
    return steps;
}

/**
 * The exchanges to make with tokens rather than with gold.
 *
 * The token-path twin of {@link creditConversionPlan}: same rounding rule —
 * whole exchanges, so a part-filled one costs a full one — applied to the
 * shortfall the recommendation sends through the guild shop instead of the
 * marketplace. The credits handed back are the whole trade's, not the owed
 * amount, for the same reason the market plan quotes the whole trade: the
 * counter does not make change.
 *
 * @param {Object<string, number>} owedTokenCredits - creditHrid → credits owed on the token path
 * @param {Object} [itemDetailMap] - The game's items, for display names
 * @param {Function} [rateFor] - creditHrid → token→credit rate
 * @returns {Array<{creditItemHrid: string, creditName: string, tokens: number, credits: number,
 *   owed: number, rate: Object}>} One step per credit
 */
export function tokenConversionPlan(owedTokenCredits, itemDetailMap = {}, rateFor = tokenRateFor) {
    const steps = [];
    for (const [creditHrid, owed] of Object.entries(owedTokenCredits || {})) {
        if (!(owed > 0)) continue;
        const rate = rateFor(creditHrid);
        const tokens = tokensForCredits(owed, rate);
        if (!(tokens > 0)) continue;
        const perExchange = Number(rate.creditsPerExchange);
        const tokensPer = Number(rate.tokensPerExchange);
        const credits = perExchange > 0 && tokensPer > 0 ? Math.ceil(owed / perExchange) * perExchange : owed;
        steps.push({
            creditItemHrid: creditHrid,
            creditName: itemDetailMap?.[creditHrid]?.name || creditHrid.split('/').pop().replace(/_/g, ' '),
            tokens,
            credits,
            owed,
            rate,
        });
    }
    steps.sort((a, b) => a.creditName.localeCompare(b.creditName));
    return steps;
}

/** What a color with no rate at all is annotated with, and why */
const NO_RATE_NOTE = 'rate not seen yet';
const NO_RATE_TITLE =
    'No token→credit rate is known for this credit: it is not one of the eight colors whose standard rate ' +
    'is built in, and its exchange has never been opened here. Open it once with Guild Token selected on the ' +
    'give side and the rate is recorded — until then it is left out of the affordability math rather than ' +
    'guessed at.';

/**
 * How a rate should be spoken about, which depends on where it came from.
 *
 * A rate the game publishes (`source: 'client'`) and a **standard** rate from
 * {@link DEFAULT_TOKEN_RATES} are both exact — it is the rate the game charges — so figures
 * derived from one drop the `≈`. The tooltip still names a standard rate as the standard rate
 * rather than as something published, because the game can rebalance. Any other rate is an
 * approximation and says so.
 *
 * @param {Object|null} rate - A rate, published or standard
 * @returns {{rateText: string, title: string, approx: boolean}|null} Captions, or null without a rate
 */
function describeRate(rate) {
    if (!rate || !(Number(rate.creditsPerToken) > 0)) return null;

    const per = Number(rate.creditsPerToken);
    const rateText =
        Number(rate.tokensPerExchange) > 0 && Number(rate.creditsPerExchange) > 0
            ? `${rate.tokensPerExchange} token${rate.tokensPerExchange === 1 ? '' : 's'} → ${rate.creditsPerExchange}`
            : `${Number(per.toPrecision(3))} credits per token`;

    if (rate.source === 'client') {
        return {
            rateText,
            approx: false,
            title: `Exchange rate: the guild shop trades ${rateText}. Whole exchanges only, so a part-filled one costs a full one.`,
        };
    }

    if (rate.source === 'default') {
        return {
            rateText,
            approx: false,
            title: `Standard exchange rate: the guild shop trades ${rateText}. Whole exchanges only, so a part-filled one costs a full one.`,
        };
    }

    return {
        rateText,
        approx: true,
        title: `Approximate: the guild shop was seen exchanging ${rateText}. Whole exchanges only, so a part-filled one costs a full one.`,
    };
}

/**
 * What a forced mode could not honour, for a tooltip.
 *
 * Said because the alternative is a section that quietly disagrees with the
 * button the player pressed: in Tokens mode a color on the market side looks
 * like a bug unless the row explains that there is no rate to convert at.
 *
 * @param {string} label - The credit's short name
 * @param {Object} decision - From {@link applySpendMode}
 * @returns {string} One sentence, or '' when the mode was honoured
 */
function describeFallback(label, decision) {
    if (!decision?.fallback || decision.path === 'unknown') return '';
    return decision.mode === 'tokens'
        ? `${label} — no token→credit rate is known for it, so Tokens mode buys this one on the market instead.`
        : `${label} — nothing on the market converts into it at a known price, so Gold mode exchanges tokens for this one instead.`;
}

/**
 * What the forced path costs over the recommended one, for a tooltip.
 *
 * The player is allowed to overpay — that is what the mode is for — but not
 * unknowingly, so a forced path that is meaningfully dearer names the path it
 * displaced and the difference. Both figures are the ones the comparison was
 * already made on, so the sentence cannot drift from the decision above it.
 *
 * @param {Object} decision - From {@link applySpendMode}
 * @returns {string} One sentence, or '' when nothing was overridden or nothing was lost
 */
function describeOverpay(decision) {
    if (!decision?.forced) return '';
    if (!(Number(decision.tokenGold) > 0) || !(Number(decision.marketGold) > 0)) return '';
    const chosen = decision.path === 'tokens' ? decision.tokenGold : decision.marketGold;
    const auto = decision.autoPath === 'tokens' ? decision.tokenGold : decision.marketGold;
    if (!(chosen > auto * (1 + OVERPAY_TOLERANCE))) return '';
    const would = decision.autoPath === 'tokens' ? 'convert tokens for it' : 'buy it on the market';
    return `Auto would ${would}: this mode pays about ${formatKMB(chosen - auto)} more gold-equivalent per credit.`;
}

/**
 * Why one path beat the other, for a tooltip — and, in a forced mode, what
 * taking the other one costs.
 * @param {string} label - The credit's short name
 * @param {Object} decision - From {@link chooseCreditPath}, possibly through {@link applySpendMode}
 * @returns {string} One to three sentences, or '' when there was nothing to say
 */
function describeDecision(label, decision) {
    const parts = [];
    if (Number(decision?.tokenGold) > 0 && Number(decision?.marketGold) > 0) {
        parts.push(
            `${label} — tokens: ${formatKMB(decision.tokenGold)} gold-equiv/credit vs market: ${formatKMB(decision.marketGold)}/credit.`
        );
        const overpay = describeOverpay(decision);
        if (overpay) parts.push(overpay);
    }
    const fallback = describeFallback(label, decision);
    if (fallback) parts.push(fallback);
    return parts.join(' ');
}

/**
 * The comparator the credit table sorts by — shared with the item picker
 * below so the two can never rank a color's conversions differently.
 *
 * `sortKey` mirrors the table's own local variable: `'bid'` compares
 * `buyGPC`, anything else (the table's default, `'ask'`) compares `sellGPC`.
 * Unpriced rows (`null`) sort last rather than first — a missing price must
 * never look like the cheapest option.
 *
 * @param {{sellGPC: number|null, buyGPC: number|null}} a
 * @param {{sellGPC: number|null, buyGPC: number|null}} b
 * @param {string} sortKey - `'ask'` or `'bid'`
 * @returns {number}
 */
export function compareGoldPerCredit(a, b, sortKey) {
    const aVal = sortKey === 'bid' ? a.buyGPC : a.sellGPC;
    const bVal = sortKey === 'bid' ? b.buyGPC : b.sellGPC;
    if (aVal === null && bVal === null) return 0;
    if (aVal === null) return 1;
    if (bVal === null) return -1;
    return aVal - bVal;
}

/**
 * An item tile's `+N` enhancement badge, read the same class the rest of the
 * script already reads it from elsewhere (`Item_enhancementLevel`).
 * @param {HTMLElement} tile - An item tile
 * @returns {number} The level, or 0 for an unenhanced tile or one with none
 */
function pickerTileEnhancementLevel(tile) {
    const text = tile?.querySelector?.('[class*="Item_enhancementLevel"]')?.textContent || '';
    const level = parseInt(text.replace(/\D/g, ''), 10);
    return Number.isFinite(level) ? level : 0;
}

/**
 * A row's gold-per-credit as it applies to one particular tile's enhancement
 * level.
 *
 * `item.guildCreditConversions` carries no enhancement dimension at all — a
 * refined variant is a separate item hrid with its own conversion entry, but
 * a level is the same hrid priced differently. The exchange still hands over
 * the same `itemCount`/`creditCount` regardless of level (that part of the
 * row is unchanged), only the price side needs re-reading — at the tile's
 * own level, through the same `getItemPrice` the table itself is built from.
 *
 * @param {{hrid: string, itemCount: number, creditCount: number}} row - The base row
 * @param {number} level - The tile's enhancement level (> 0)
 * @returns {{sellGPC: number|null, buyGPC: number|null}}
 */
function pricedAtLevel(row, level) {
    const askPrice = getItemPrice(row.hrid, { mode: 'ask', side: 'buy', enhancementLevel: level });
    const bidPrice = getItemPrice(row.hrid, { mode: 'bid', side: 'buy', enhancementLevel: level });
    return {
        sellGPC: askPrice > 0 ? (askPrice * row.itemCount) / row.creditCount : null,
        buyGPC: bidPrice > 0 ? (bidPrice * row.itemCount) / row.creditCount : null,
    };
}

/**
 * Reorder the guild credit item picker's tiles to match the table's current
 * sort — the maintainer's decision is that the picker follows the table,
 * never a sort rule of its own, so the two surfaces cannot disagree.
 *
 * Shares {@link compareGoldPerCredit} with the table rather than a second
 * copy of the comparator.
 *
 * Enhancement levels are real and rankable here, unlike the table: the
 * credits an exchange pays are level-independent (see {@link pricedAtLevel}),
 * so a +10's gold-per-credit is worse than the same item's +0 by exactly how
 * much the +10 costs to replace, and that is a figure this can compute, not
 * a guess. An unenhanced tile keeps the table's own `sellGPC`/`buyGPC`
 * unchanged; an enhanced one is re-priced at its own level. Only a tile with
 * no market data *at that level* — or with no row at all, for a credit this
 * item does not convert into — is genuinely unpriced, and lands at the end,
 * after everything that could actually be priced, in original relative
 * order, exactly as the table's own null handling does. Nothing is ever
 * hidden.
 *
 * A tile with no item at all (the picker's own "Remove" option) is left in
 * place at the front rather than swept into the ranking — the same rule
 * {@link orderTiles} in `item-picker-pins.js` uses for it.
 *
 * @param {HTMLElement[]} tiles - Tiles in their current DOM order
 * @param {Array<{hrid: string, itemCount: number, creditCount: number, sellGPC: number|null,
 *   buyGPC: number|null}>} rows - The table's rows
 * @param {string} sortKey - `'ask'` or `'bid'`, mirroring the table's sortKey
 * @returns {HTMLElement[]} The tiles, reordered
 */
export function orderPickerTiles(tiles, rows, sortKey) {
    const list = Array.isArray(tiles) ? tiles : [];
    const byHrid = new Map((rows || []).map((row) => [row.hrid, row]));
    const UNPRICED = { sellGPC: null, buyGPC: null };

    const fixed = [];
    const ranked = [];
    for (const tile of list) {
        if (!tileItemHrid(tile)) fixed.push(tile);
        else ranked.push(tile);
    }

    const rowFor = (tile) => {
        const row = byHrid.get(tileItemHrid(tile));
        if (!row) return UNPRICED;
        const level = pickerTileEnhancementLevel(tile);
        return level > 0 ? pricedAtLevel(row, level) : row;
    };

    ranked.sort((a, b) => compareGoldPerCredit(rowFor(a), rowFor(b), sortKey));

    return [...fixed, ...ranked];
}

/** The guild exchange modal's item-to-convert selector — the only ItemSelector in this modal */
const GUILD_PICKER_SELECTOR = '[class*="GuildPanel_exchangeModalContent"] [class*="ItemSelector_itemContainer"]';

/**
 * Whether the guild credit picker (rather than some other item selector on
 * the page) was the one just clicked open. Needed because the menu it opens
 * is portalled away from the selector that owns it — see
 * `enhancement-item-selector.js`'s docstring for the fuller explanation of
 * why the DOM position alone cannot answer this.
 */
let lastGuildPickerOpened = { guildCredit: false, at: 0 };
let trackingGuildPickerClicks = false;

function trackGuildPickerClicks() {
    if (trackingGuildPickerClicks || typeof document === 'undefined') return;
    trackingGuildPickerClicks = true;

    document.addEventListener(
        'click',
        (event) => {
            const target = event.target;
            if (!(target instanceof Element)) return;
            // A click inside an open menu is picking an item, not opening a
            // selector, and must not overwrite which selector we are in
            if (target.closest(MENU_SELECTOR)) return;

            const guildCredit = !!target.closest(GUILD_PICKER_SELECTOR);
            if (guildCredit || target.closest('[class*="ItemSelector"]')) {
                lastGuildPickerOpened = { guildCredit, at: Date.now() };
            }
        },
        true
    );
}

/**
 * The open guild credit item picker, if one is open.
 * @returns {HTMLElement|null}
 */
function findGuildCreditPickerMenu() {
    trackGuildPickerClicks();
    if (!document.querySelector(GUILD_PICKER_SELECTOR)) return null;

    for (const menu of document.querySelectorAll(MENU_SELECTOR)) {
        // Kept in case a future layout nests the menu after all; today it is
        // portalled and never matches
        if (menu.closest(GUILD_PICKER_SELECTOR)) return menu;
        if (lastGuildPickerOpened.guildCredit) return menu;
    }
    return null;
}

/**
 * The credit an exchange window hands out, from the icons in it.
 * @param {Element} modalEl - The exchange modal
 * @param {Object} itemDetailMap - The game's items
 * @returns {string|null} Credit hrid
 */
function creditHridFromIcons(modalEl, itemDetailMap) {
    for (const svg of modalEl.querySelectorAll('svg')) {
        const hrid = itemHridFromIcon(svg.parentElement, itemDetailMap);
        if (hrid?.includes('guild_credit')) return hrid;
    }
    return null;
}

class GuildCreditValue {
    constructor() {
        this.initialized = false;
        this.unregisterObservers = [];
        this.autofillManager = createAutofillManager('GuildCreditValue-MissingMats');
        this._shrineTabCleanup = null;
        this._advisorObserver = null; // Re-renders the exchange advisor when the selected item changes
        this._advisorTimer = null;
        this._advisorAmountOff = null;
        this._planSaveTimer = null;
        // Keeps the shrine cost table and its Missing Mats button current while
        // the modal stays open — see `_armShrineObservers`.
        this._shrineObserver = null;
        this._shrineTimer = null;
        this._shrineItemsHandler = null;
        // Keeps the shrine planner's owed rows, shopping list and conversion
        // steps current while purchases land — see `_armPlannerObservers`.
        // One set of hooks per copy of the planner: 'modal' (inside the
        // exchange window) and 'popout' (its own panel).
        this._plannerHooks = {};
        /** The planner's "Next step" walker, shared by both copies so a press outlives the window closing */
        // Asked at every press and after every await of one: the module keeps running with its setting off (the
        // registry's customCheck), so the walker has to check both switches itself
        this._walker = new ShrineWalker({
            isAllowed: () =>
                Boolean(config.getSetting('guildCreditValue', true)) &&
                Boolean(config.getSetting('guildShrineUpgradePlanner', true)),
            market: this._walkerMarket(),
            // Opening the marketplace closes the exchange window and its copy of the walker; the pop-out stays up
            // for the confirm press
            onBuyOpen: (slot) => {
                if (slot !== 'popout') this.openPlannerPopout();
            },
        });
        // A level the walker saw confirmed moves the targets' starting levels: both copies redraw from it
        this._walker.onLevelConfirmed = () => {
            for (const hook of Object.values(this._plannerHooks)) {
                if (hook?.rebuild && hook.wrapper?.isConnected) hook.rebuild();
            }
        };
        /** The pop-out panel's handle, while it is open */
        this._popout = null;
        /** Debounces the redraw of the other planner copy after an edit in one */
        this._planSyncTimer = null;
        /** Item hrids whose holdings the last shrine render depended on */
        this._shrineWatchedHrids = null;
        /** Signature of the costs+holdings the last shrine render was built from */
        this._shrineSignature = null;
        /**
         * Bumped in `cleanup()` — a character switch tearing this feature down
         * mid-poll. The "Missing Mats Marketplace" click handler below waits up
         * to ~2s (polling for the marketplace tablist to render) before it
         * builds tabs from the `missingMats` it closed over at click time. A
         * switch landing inside that window leaves the handler's poll running:
         * `cleanup()` has already cleared this instance's own tab-tracking
         * state, but nothing stopped the poll itself, and when it finally finds
         * a tabsContainer — now the *arriving* character's — it would still
         * create tabs from the *departed* character's stale mats. Captured at
         * the top of the handler and checked again once the poll resolves, the
         * same generation-counter shape `production-arbitrage-board.js` uses
         * against its own in-flight async work.
         */
        this._switchGeneration = 0;
        /** Re-applies the current render's picker order — set fresh by every `_render()` */
        this._pickerApply = null;
        /** Watches the open picker menu's tiles for the game's own Item Filter re-rendering them */
        this._pickerTileObserver = null;
        /** The menu `_pickerTileObserver` is currently attached to */
        this._pickerWatchedMenu = null;
        /** Guards the picker reorder against reacting to its own DOM writes */
        this._pickerApplying = false;
    }

    initialize() {
        if (this.initialized) return;

        this.autofillManager.initialize();

        // The saved shrine plan, read once so the synchronous planner render can
        // see it. Nothing waits on it: a modal opened before it lands restores
        // its inputs when the load finishes (see `_renderShrinePlanner`).
        shrinePlanRecord.load();

        const unregister = domObserver.onClass('GuildCreditValue', 'GuildPanel_exchangeModalContent', (el) => {
            this._render(el);
        });
        this.unregisterObservers.push(unregister);

        const unregisterShrine = domObserver.onClass('GuildCreditValue-Shrine', 'GuildPanel_guildModalContent', (el) =>
            this._renderShrine(el)
        );
        this.unregisterObservers.push(unregisterShrine);

        const unregisterTrial = domObserver.onClass('GuildCreditValue-Trial', 'GuildPanel_signupModal', (el) =>
            this._renderTrialSignup(el)
        );
        this.unregisterObservers.push(unregisterTrial);

        // Guild > Shop: a "⧉ Shrine planner" button beside the Guild Credits heading, opening the pop-out
        // Coming back to the shop also makes its tiles reachable: every open copy of the walker redraws, or a step
        // drawn while another page was up keeps saying to open the Guild Shop first
        const unregisterShop = domObserver.onClass('GuildCreditValue-ShopPlanner', 'GuildPanel_shopTab', (el) => {
            this._mountShopPlannerButton(el);
            this._walker.rerender();
        });
        this.unregisterObservers.push(unregisterShop);
        // The credits grid can render after the tab itself (live: the tab's first sighting found no heading row), so
        // the heading row is watched too, and the shop already on screen is caught up now
        const unregisterShopRow = domObserver.onClass(
            'GuildCreditValue-ShopPlannerRow',
            'GuildPanel_sectionLabelRow',
            (row) => {
                const shop = row.closest?.(SHOP_TAB_SELECTOR);
                if (!shop) return;
                this._mountShopPlannerButton(shop);
                this._walker.rerender();
            }
        );
        this.unregisterObservers.push(unregisterShopRow);
        for (const shop of document.querySelectorAll(SHOP_TAB_SELECTOR)) this._mountShopPlannerButton(shop);
        this.unregisterObservers.push(() => this._removeShopPlannerButtons());

        const unregisterTileSummary = domObserver.onClass(
            'GuildCreditValue-TileSummary',
            'GuildPanel_tileSummary',
            (el) => this._renderTrialTier(el)
        );
        this.unregisterObservers.push(unregisterTileSummary);

        // Fires whenever any item picker opens (the menu is portalled, so this
        // is the only reliable "something opened" signal — see
        // `findGuildCreditPickerMenu`). `_pickerApply` itself checks whether it
        // was the guild credit picker's own selector that opened it, so this
        // is a harmless no-op for every other picker on the page.
        const unregisterPicker = domObserver.onClass('GuildCreditValue-Picker', 'ItemSelector_menu', () => {
            this._pickerApply?.();
        });
        this.unregisterObservers.push(unregisterPicker);

        // The pop-out outlives the exchange window, and the module keeps running with either switch off (its
        // registry entry's customCheck), so turning either off closes the pop-out and stops a walk mid-press here
        for (const key of ['guildCreditValue', 'guildShrineUpgradePlanner']) {
            const unregister = config.onSettingChange?.(key, (enabled) => {
                if (enabled) {
                    for (const shop of document.querySelectorAll(SHOP_TAB_SELECTOR)) this._mountShopPlannerButton(shop);
                    return;
                }
                this.closePlannerPopout();
                this._walker.reset();
                this._removeShopPlannerButtons();
            });
            if (unregister) this.unregisterObservers.push(unregister);
        }

        // The planner's words follow Iron Cow Mode, so switching it redraws every open copy
        const unregisterMode = config.onSettingChange?.('ironCow_enabled', () => {
            for (const hook of Object.values(this._plannerHooks)) if (hook.wrapper.isConnected) hook.rebuild?.();
            // And an open upgrade window's cost table
            if (this._shrineModal?.isConnected) this._renderShrine(this._shrineModal);
        });
        if (unregisterMode) this.unregisterObservers.push(unregisterMode);

        // The pop-out does not need the exchange window to show the plan or open the marketplace, only to exchange
        registerCommand({
            name: PLANNER_COMMAND,
            hint: 'Shrine targets, what they still cost, and a step-by-step walk',
            run: () => this.openPlannerPopout(),
            when: () =>
                config.getSetting('guildCreditValue', true) && config.getSetting('guildShrineUpgradePlanner', true),
        });
        this.unregisterObservers.push(() => unregisterCommand(PLANNER_COMMAND));

        this.initialized = true;
    }

    _render(modalEl) {
        if (!config.getSetting('guildCreditValue', true)) return;

        modalEl.querySelectorAll(`.${CSS_CLASS}`).forEach((el) => el.remove());

        const gameData = dataManager.getInitClientData();
        if (!gameData) return;

        const titleEl = modalEl.querySelector('[class*="GuildPanel_header"]');
        const titleText = titleEl?.textContent?.trim() || '';

        // The title is the credit's name in the player's language, so off English it is read from the credit's icon
        // on the receive side instead (no credit can be given, so it is the only credit icon in the window)
        const creditHrid =
            Object.keys(gameData.itemDetailMap || {}).find(
                (hrid) => hrid.includes('guild_credit') && gameData.itemDetailMap[hrid].name === titleText
            ) || creditHridFromIcons(modalEl, gameData.itemDetailMap);
        if (!creditHrid) return;

        const rows = [];
        for (const [hrid, item] of Object.entries(gameData.itemDetailMap)) {
            const conv = (item.guildCreditConversions || []).find((c) => c.creditItemHrid === creditHrid);
            if (!conv) continue;

            const { price: sellPrice, estimated, source } = getItemPriceInfo(hrid, { mode: 'ask', side: 'buy' });
            const { price: buyPrice, estimated: buyEstimated } = getItemPriceInfo(hrid, { mode: 'bid', side: 'buy' });
            if (!sellPrice && !buyPrice) continue;

            const sellGPC = sellPrice > 0 ? (sellPrice * conv.itemCount) / conv.creditCount : null;
            const buyGPC = buyPrice > 0 ? (buyPrice * conv.itemCount) / conv.creditCount : null;

            rows.push({
                hrid,
                name: item.name,
                itemCount: conv.itemCount,
                creditCount: conv.creditCount,
                sellPrice,
                buyPrice,
                sellGPC,
                buyGPC,
                // Whether anybody bids `buyPrice`, or it is the game's value for an empty side
                buyQuoted: buyGPC !== null && !buyEstimated,
                // Whether anything is actually on sale at `sellPrice`, or it is the game's value for an empty book
                sellQuoted: sellGPC !== null && !estimated,
                // The player's own price, which the order book has no say over
                sellCustom: source === 'custom',
            });
        }

        if (rows.length === 0) return;

        const exchangeBtn = modalEl.querySelector('button');
        if (!exchangeBtn) return;

        let sortKey = 'ask';

        // What is on hand, once per build rather than once per row — the held
        // figure beside each name is what turns "cheapest per credit" into
        // "cheapest per credit that I can actually feed"
        const inventoryForCounts = dataManager.getInventory?.() || [];

        const buildTbody = () => {
            const sorted = [...rows].sort((a, b) => compareGoldPerCredit(a, b, sortKey));
            const tbody = document.createElement('tbody');
            // The row picked out is the cheapest with a price somebody is asking or bidding, on the sorted side
            const top = sorted.find((row) => (sortKey === 'ask' ? row.sellQuoted : row.buyQuoted));
            sorted.forEach((row) => {
                const isTop = row === top;
                const unsold = row.sellGPC !== null && !row.sellQuoted;
                const unsoldNote = unsold ? ` <span style="color:#6b7280; font-size:10px;">not on sale</span>` : '';
                const estimate = unsold ? '~' : '';
                const bidEstimate = row.buyGPC !== null && !row.buyQuoted ? '~' : '';
                const tr = document.createElement('tr');
                tr.style.cssText = `border-bottom:1px solid rgba(255,255,255,0.05); color:${isTop ? '#4ade80' : '#e0e0e0'};`;
                const rate = row.creditCount === 1 ? `${row.itemCount} → 1` : `${row.itemCount} → ${row.creditCount}`;
                const held = heldInInventory(inventoryForCounts, row.hrid);
                const heldNote =
                    held > 0 ? ` <span style="color:#6b7280; font-size:10px;">${formatKMB(held)}</span>` : '';
                tr.innerHTML = `
                    <td style="padding:4px 6px; text-align:left;">${row.name}${heldNote}${unsoldNote}</td>
                    <td style="padding:4px 6px; text-align:center; color:#9ca3af;">${rate}</td>
                    <td style="padding:4px 6px; text-align:right; color:#9ca3af;">${row.sellPrice ? estimate + formatKMB(row.sellPrice) : '–'}</td>
                    <td style="padding:4px 6px; text-align:right; color:#9ca3af;">${row.buyPrice ? bidEstimate + formatKMB(row.buyPrice) : '–'}</td>
                    <td style="padding:4px 6px; text-align:right; ${sortKey === 'bid' ? 'color:#9ca3af;' : `font-weight:${isTop ? '700' : '400'};`}">${row.sellGPC ? estimate + formatKMB(row.sellGPC) : '–'}</td>
                    <td style="padding:4px 6px; text-align:right; ${sortKey === 'ask' ? 'color:#9ca3af;' : `font-weight:${isTop ? '700' : '400'};`}">${row.buyGPC ? bidEstimate + formatKMB(row.buyGPC) : '–'}</td>
                `;
                tbody.appendChild(tr);
            });
            return tbody;
        };

        const wrapper = document.createElement('div');
        wrapper.className = CSS_CLASS;
        wrapper.style.cssText = 'margin-top:12px; font-size:12px; width:100%; max-height:260px; overflow-y:auto;';

        const hdr = document.createElement('div');
        hdr.style.cssText = 'font-size:11px; color:#9ca3af; margin-bottom:6px; text-align:center;';
        hdr.textContent = 'Gold cost per credit — click to sort';
        wrapper.appendChild(hdr);

        const table = document.createElement('table');
        table.style.cssText = 'width:100%; border-collapse:collapse;';

        const thead = document.createElement('thead');
        const thRow = document.createElement('tr');
        thRow.style.cssText = 'font-size:11px; border-bottom:1px solid rgba(255,255,255,0.1);';

        [
            { text: 'Item', align: 'left' },
            { text: 'Rate', align: 'center' },
            { text: 'Ask ea.', align: 'right' },
            { text: 'Bid ea.', align: 'right' },
        ].forEach(({ text, align }) => {
            const th = document.createElement('th');
            th.style.cssText = `text-align:${align}; padding:3px 6px; font-weight:500; color:#6b7280;`;
            th.textContent = text;
            thRow.appendChild(th);
        });

        const askTh = document.createElement('th');
        askTh.textContent = 'Ask/credit';
        const bidTh = document.createElement('th');
        bidTh.textContent = 'Bid/credit';
        thRow.appendChild(askTh);
        thRow.appendChild(bidTh);
        thead.appendChild(thRow);
        table.appendChild(thead);

        const updateThStyles = () => {
            const isAsk = sortKey === 'ask';
            const active = 'font-weight:600; color:#e0e0e0; text-decoration:underline;';
            const inactive = 'font-weight:500; color:#6b7280;';
            askTh.style.cssText = `text-align:right; padding:3px 6px; cursor:pointer; ${isAsk ? active : inactive}`;
            bidTh.style.cssText = `text-align:right; padding:3px 6px; cursor:pointer; ${!isAsk ? active : inactive}`;
        };
        updateThStyles();

        let currentTbody = buildTbody();
        table.appendChild(currentTbody);

        const setSort = (key) => {
            sortKey = key;
            updateThStyles();
            const newTbody = buildTbody();
            table.replaceChild(newTbody, currentTbody);
            currentTbody = newTbody;
            this._pickerApply?.();
        };

        askTh.addEventListener('click', () => setSort('ask'));
        bidTh.addEventListener('click', () => setSort('bid'));

        wrapper.appendChild(table);
        exchangeBtn.insertAdjacentElement('afterend', wrapper);

        // Item picker ordering — always matches whatever sort the table above
        // is on. `sortKey` is read through this closure rather than copied, so
        // a later sort click (which reassigns the outer `let`) is picked up by
        // every future call, including the ones the picker's own tile-change
        // observer makes.
        this._disconnectPickerObserver();
        this._pickerApply = () => this._applyPickerOrder(rows, sortKey);
        this._pickerApply();

        // Exchange advisor — initial render + re-render on item selection change
        if (config.getSetting('guildCreditExchangeAdvisor', true) && !isIronCowCharacter()) {
            this._renderExchangeAdvisor(modalEl, creditHrid, rows);

            const itemSelector = modalEl.querySelector('[class*="ItemSelector_itemContainer"]');
            if (itemSelector) {
                // One observer at a time, released with the feature: a modal
                // reopened a few times used to leave each one's observer behind.
                // Debounced, since a selection change lands as a burst of
                // mutations and the advisor is a full re-render.
                this._disconnectAdvisorObserver();
                this._advisorObserver = new MutationObserver(() => {
                    if (this._advisorTimer) clearTimeout(this._advisorTimer);
                    this._advisorTimer = setTimeout(() => {
                        this._advisorTimer = null;
                        if (!modalEl.isConnected) return;
                        this._renderExchangeAdvisor(modalEl, creditHrid, rows);
                    }, 50);
                });
                this._advisorObserver.observe(itemSelector, {
                    subtree: true,
                    childList: true,
                    characterData: true,
                    attributes: true,
                    attributeFilter: ['href', 'aria-label', 'class'],
                });
                this._watchExchangeAmount(modalEl, () => this._renderExchangeAdvisor(modalEl, creditHrid, rows));
            }
        }

        // Shrine upgrade planner
        if (config.getSetting('guildShrineUpgradePlanner', true)) {
            this._renderShrinePlanner(modalEl);
        }
        // An exchange window opening is what unblocks the pop-out's exchange steps
        this._walker.rerender();
    }

    /**
     * Write the shrine plan, once the inputs have sat still.
     *
     * The number input fires `input` on every keystroke — typing "12" is a pass
     * through "1" — and each write is a probe-merge-write against IndexedDB, so
     * they are coalesced the way the advisor's re-render is.
     * @returns {void}
     */
    _savePlanSoon() {
        if (this._planSaveTimer) clearTimeout(this._planSaveTimer);
        this._planSaveTimer = setTimeout(() => {
            this._planSaveTimer = null;
            shrinePlanRecord.save();
        }, PLAN_SAVE_DEBOUNCE_MS);
    }

    /**
     * Write a debounced plan edit that has not landed yet, and wait for it.
     *
     * The shared step behind `cleanup()`'s flush and the module-level
     * character-switch listener's. The trailing `flushed()` is not redundant:
     * the two run concurrently during a switch — the listener starts first,
     * `disableAllFeatures()` reaches `cleanup()` on its own chain — so
     * whichever of them finds the timer already cleared still has to wait for
     * the save the other one started before the record may be reset.
     *
     * @returns {Promise<void>} Settles once nothing is left to write
     */
    async flushPendingPlanSave() {
        if (this._planSaveTimer) {
            clearTimeout(this._planSaveTimer);
            this._planSaveTimer = null;
            await shrinePlanRecord.save();
        }
        await shrinePlanRecord.flushed();
    }

    /**
     * Keep the planner's numbers current while the exchange modal stays open.
     *
     * The plan's owed rows, the shopping-list button and the conversion steps
     * are all drawn from the live inventory, and until this hook existed they
     * were drawn exactly once per modal render: buy 40,000 Red Tea Leaf from
     * the plan's own shopping list and the plan still billed you for them until
     * something else redrew the modal. `items_updated` is when purchases are
     * claimed and exchanges hand their credits over, so it is the moment every
     * one of those figures changes. Debounced like the shrine block's redraw —
     * a claim lands as a burst — and self-releasing: a fire that finds the
     * planner gone from the document lets the hook go rather than keep a dead
     * closure on the listener list.
     *
     * One hook at a time, released with the feature — the exchange advisor's
     * rule, for the same reason.
     *
     * @param {Element} wrapper - The planner's root element
     * @param {Function} refresh - Redraws the totals and the suggestions
     * @param {Function} [rebuild] - Rebuilds the whole planner; shrine and buff levels arriving after the
     *   planner opened change its rows, caps and "not built" notes, which `refresh` does not redraw
     * @private
     */
    _armPlannerObservers(wrapper, refresh, rebuild, slot = 'modal') {
        this._disconnectPlannerObservers(slot);
        const hook = { wrapper, rebuild, timer: null, itemsHandler: null, levelsHandler: null };
        hook.itemsHandler = () => {
            if (hook.timer) clearTimeout(hook.timer);
            hook.timer = setTimeout(() => {
                hook.timer = null;
                if (!wrapper.isConnected) {
                    this._disconnectPlannerObservers(slot, hook);
                    return;
                }
                refresh();
            }, SHRINE_RERENDER_DEBOUNCE_MS);
        };
        dataManager.on('items_updated', hook.itemsHandler);
        if (rebuild) {
            hook.levelsHandler = () => {
                if (!wrapper.isConnected) {
                    this._disconnectPlannerObservers(slot, hook);
                    return;
                }
                // A level the stored map has caught up with is the map's again; the redraw reads the trimmed set
                this._walker.forgetConfirmedLevels((buffHrid) => dataManager.getCharacterGuildBuffLevel(buffHrid));
                rebuild();
            };
            dataManager.on('guild_shrine_levels_updated', hook.levelsHandler);
        }
        this._plannerHooks[slot] = hook;
    }

    /**
     * Release a planner copy's inventory hook and any pending refresh.
     * @param {string} [slot] - 'modal' or 'popout'; every copy when left out
     * @param {Object} [only] - Release only if this is still the slot's hook (a stale copy must not drop a newer one)
     */
    _disconnectPlannerObservers(slot, only) {
        const slots = slot ? [slot] : Object.keys(this._plannerHooks);
        for (const key of slots) {
            const hook = this._plannerHooks[key];
            if (!hook || (only && hook !== only)) continue;
            if (hook.timer) clearTimeout(hook.timer);
            hook.timer = null;
            if (hook.itemsHandler) dataManager.off('items_updated', hook.itemsHandler);
            if (hook.levelsHandler) dataManager.off('guild_shrine_levels_updated', hook.levelsHandler);
            delete this._plannerHooks[key];
        }
        if (!slot && this._planSyncTimer) {
            clearTimeout(this._planSyncTimer);
            this._planSyncTimer = null;
        }
    }

    /**
     * A plan edit in one copy of the planner (a target, a token cover, the spend mode) redraws the other copy, so
     * the window and the pop-out never show two different plans.
     * @param {string} slot - The copy that was edited
     */
    _planEdited(slot) {
        const other = slot === 'popout' ? 'modal' : 'popout';
        if (!this._plannerHooks[other]) return;
        if (this._planSyncTimer) clearTimeout(this._planSyncTimer);
        this._planSyncTimer = setTimeout(() => {
            this._planSyncTimer = null;
            const hook = this._plannerHooks[other];
            if (!hook?.rebuild) return;
            if (!hook.wrapper.isConnected) {
                this._disconnectPlannerObservers(other, hook);
                return;
            }
            hook.rebuild();
        }, SHRINE_RERENDER_DEBOUNCE_MS);
    }

    /**
     * The character's level in a shrine buff and the highest level a target for it may be, as the planner reads them.
     * A level not read yet comes out as 0, so only a level at or above a target says anything.
     * @param {string} buffHrid - Guild buff hrid
     * @param {Object} buff - Its `guildBuffDetailMap` entry
     * @returns {{currentLevel: number, capLevel: number}}
     * @private
     */
    _shrineLevels(buffHrid, buff) {
        // The stored map can lag a level the walker saw the game confirm this session
        const currentLevel = this._walker.levelOf(buffHrid, dataManager.getCharacterGuildBuffLevel(buffHrid));
        const maxLevel = Math.max(...Object.keys(buff.levelCosts).map(Number));
        // Buildings and shrines cap at level 20 in-game (Buildings tab: "Lv. x / 20") — a different ladder from
        // the 21 trial tiers, and a shrine level or levelCosts table that claims more than that is not one to
        // plan an upgrade past.
        return { currentLevel, capLevel: Math.min(maxLevel, maxGuildShrineLevel()) };
    }

    /**
     * Whether the planner can take a target for this shrine buff right now.
     * @param {string} buffHrid - Guild buff hrid
     * @returns {boolean}
     */
    canPlan(buffHrid) {
        return Boolean(
            config.getSetting('guildCreditValue', true) &&
            config.getSetting('guildShrineUpgradePlanner', true) &&
            dataManager.getInitClientData()?.guildBuffDetailMap?.[buffHrid]?.levelCosts
        );
    }

    /**
     * Set one shrine buff's target (every other saved target is kept) and open the planner on it, for a button
     * outside the guild screens. A local plan edit and a panel: nothing is sent to the game.
     * @param {string} buffHrid - Guild buff hrid
     * @param {number} targetLevel - Wanted level, clamped to the cap as the planner's own input does
     * @returns {{status: 'opened'|'already'|'failed', level?: number}} 'already' when the live level is at or
     *   above the target; the plan is untouched then and on 'failed'
     */
    openPlannerFor(buffHrid, targetLevel) {
        // Mid-switch the plan record is being written out and reset for the departing character
        // Not asked at draw time: a remembered table can draw before this module's init, and keeps its buttons
        if (!this.initialized || !this.canPlan(buffHrid) || dataManager.isCharacterSwitching) {
            return { status: 'failed' };
        }
        const buff = dataManager.getInitClientData().guildBuffDetailMap[buffHrid];
        const { currentLevel, capLevel } = this._shrineLevels(buffHrid, buff);
        const level = Math.min(Math.floor(Number(targetLevel)), capLevel);
        if (!(level > 0)) return { status: 'failed' };
        if (currentLevel >= level) return { status: 'already', level };

        // Opened before the write, so a pop-out that cannot open leaves the targets as they were
        this.openPlannerPopout();
        if (!this._popout?.isOpen()) return { status: 'failed' };
        planState().targets[buffHrid] = level;
        this._savePlanSoon();
        if (!this._plannerHooks.popout) this._renderShrinePlanner(null, { host: this._popout.body });
        for (const hook of Object.values(this._plannerHooks)) {
            if (hook?.rebuild && hook.wrapper?.isConnected) hook.rebuild();
        }
        // A new pop-out opens at the floating panels' base depth, under the panel the button was pressed in
        bringPanelToFront(this._popout.panel);
        return { status: 'opened', level };
    }

    /**
     * Open the planner in its own panel (or raise it). The copy in the exchange window stays.
     * @returns {void}
     */
    /**
     * The marketplace side of the walker's buy press, with the Consumables panel's Buy all rules: offered when the
     * "open the recommended buy form" setting is on, the market bundle's shortcuts are loaded and the character is
     * not an Iron Cow; the same market_consumableBuy* settings decide Buy Now or a buy order.
     * @returns {Object}
     */
    _walkerMarket() {
        const pressAllowed = () =>
            Boolean(config.getSetting('market_consumableBuyOpenRecommended')) && !isIronCowCharacter();
        return {
            pressAllowed,
            available: () => pressAllowed() && Boolean(window.Toolasha?.Market?.marketplaceShortcuts),
            shortcuts: () => window.Toolasha?.Market?.marketplaceShortcuts || null,
            navigate: (itemHrid) => navigateToMarketplace(itemHrid, 0),
            autofill: this.autofillManager,
            prices: (itemHrid) => getItemPrices(itemHrid),
            settingValue: (key, fallback) => config.getSettingValue(key, fallback),
            fillSeconds: (itemHrid, count) => {
                try {
                    const cached = queueLengthEstimator()?.orderBooksCache?.[itemHrid];
                    // A buy order joins the bid side, so that is the queue it waits in
                    return estimateFillSeconds((cached?.data || cached)?.orderBooks?.[0]?.bids, count);
                } catch (error) {
                    console.error('[Guild Credit Value] Reading the order book failed:', error);
                    return null;
                }
            },
            listings: () => dataManager.getMarketListings?.() || null,
            onNotice: (handler) => onServerNotice(handler),
            refusalKeys: SALE_REFUSAL_KEYS,
        };
    }

    /**
     * Put the "⧉ Shrine planner" button right of the Guild Shop's Guild Credits heading. The heading is the section
     * header of the tile grid holding the credit tiles (found by their React keys, the credit hrids), or of the
     * shop tab's first grid (where the game renders the credits) when the tree cannot be read; never by its text.
     * One button per heading.
     * @param {Element} shopEl - The `GuildPanel_shopTab` element
     */
    _mountShopPlannerButton(shopEl) {
        if (!config.getSetting('guildCreditValue', true) || !config.getSetting('guildShrineUpgradePlanner', true)) {
            return;
        }
        if (!shopEl?.isConnected) return;
        const tile = [...findCreditTiles().values()].find((el) => shopEl.contains(el));
        const grid =
            tile?.closest('[class*="GuildPanel_tileGrid"]') || shopEl.querySelector('[class*="GuildPanel_tileGrid"]');
        const row = grid?.querySelector('[class*="GuildPanel_sectionLabelRow"]');
        if (!row || row.querySelector('.mwi-shrine-shop-btn')) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'mwi-shrine-shop-btn';
        button.textContent = '⧉ Shrine planner';
        button.title = 'Open the shrine upgrade planner in its own panel';
        button.style.cssText =
            `${gameButtonCss()} margin-left:8px; padding:1px 8px; cursor:pointer; ` +
            'font-size:12px; line-height:18px; vertical-align:middle;';
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.openPlannerPopout();
        });
        row.appendChild(button);
    }

    _removeShopPlannerButtons() {
        if (typeof document === 'undefined') return;
        for (const button of document.querySelectorAll('.mwi-shrine-shop-btn')) button.remove();
    }

    openPlannerPopout() {
        if (!config.getSetting('guildCreditValue', true) || !config.getSetting('guildShrineUpgradePlanner', true)) {
            return;
        }
        const wasOpen = this._popout?.isOpen();
        this._popout = openShrinePlannerPopout(
            {
                onClose: () => {
                    this._disconnectPlannerObservers('popout');
                    this._walker.unmount('popout');
                    this._popout = null;
                },
            },
            this._popout
        );
        if (!wasOpen) this._renderShrinePlanner(null, { host: this._popout.body });
    }

    /** Close the pop-out, if open */
    closePlannerPopout() {
        this._popout?.close();
        this._popout = null;
    }

    /**
     * Reorder the open guild credit picker to match the table's current sort,
     * and keep watching it for as long as it stays open.
     *
     * The game's Item Filter box redraws the picker's tiles without replacing
     * the menu itself, so a one-shot reorder on open would survive exactly one
     * keystroke. The `MutationObserver` below is what keeps the order
     * re-applied after that — the same shape `alchemy-item-pins.js`'s
     * `watchMenu` uses for its own picker.
     *
     * @param {Array<Object>} rows - The credit table's rows, for this render
     * @param {string} sortKey - The table's current sortKey ('ask' or 'bid')
     * @private
     */
    _applyPickerOrder(rows, sortKey) {
        if (this._pickerApplying) return;

        const menu = findGuildCreditPickerMenu();
        if (!menu) {
            this._pickerTileObserver?.disconnect();
            this._pickerTileObserver = null;
            this._pickerWatchedMenu = null;
            return;
        }

        if (this._pickerWatchedMenu !== menu || !this._pickerTileObserver) {
            this._pickerTileObserver?.disconnect();
            this._pickerWatchedMenu = menu;
            // Children only, like the advisor's own selector observer — this
            // reorder writes to the same subtree, and reacting to its own
            // writes would never stop.
            this._pickerTileObserver = new MutationObserver(() => this._applyPickerOrder(rows, sortKey));
            this._pickerTileObserver.observe(menu, { childList: true, subtree: true });
        }

        const { grid, tiles } = menuTiles(menu);
        if (!grid || !tiles.length) return;

        const desired = orderPickerTiles(tiles, rows, sortKey);
        if (sameOrder(tiles, desired)) return;

        this._pickerApplying = true;
        try {
            // Anchored on the first tile so the "Remove" option — which
            // `orderPickerTiles` keeps ahead of every item tile — stays put
            const marker = document.createComment('mwi-guild-credit-picker-sort');
            grid.insertBefore(marker, tiles[0]);
            const fragment = document.createDocumentFragment();
            for (const tile of desired) fragment.appendChild(tile);
            grid.insertBefore(fragment, marker);
            marker.remove();
        } finally {
            this._pickerApplying = false;
        }
    }

    /** Release the picker's tile-change observer and forget which render it belongs to */
    _disconnectPickerObserver() {
        this._pickerTileObserver?.disconnect();
        this._pickerTileObserver = null;
        this._pickerWatchedMenu = null;
        this._pickerApply = null;
    }

    /**
     * Redraw the exchange advice when the amount changes. Picking an item resets the window to one exchange, so
     * advice drawn only then would go on quoting one exchange after the player typed (or pressed Max for) more.
     * Leaving a box counts too: the game then rounds what was typed to whole exchanges held.
     * @param {Element} modalEl - The exchange modal
     * @param {Function} render - Redraws the advice
     * @private
     */
    _watchExchangeAmount(modalEl, render) {
        const onAmount = (event) => {
            // The planner's own target boxes sit in the same window
            if (event.target?.tagName !== 'INPUT' || event.target.closest('.mwi-shrine-planner')) return;
            if (this._advisorTimer) clearTimeout(this._advisorTimer);
            this._advisorTimer = setTimeout(() => {
                this._advisorTimer = null;
                if (modalEl.isConnected) render();
            }, 50);
        };
        modalEl.addEventListener('input', onAmount);
        modalEl.addEventListener('focusout', onAmount);
        this._advisorAmountOff = () => {
            modalEl.removeEventListener('input', onAmount);
            modalEl.removeEventListener('focusout', onAmount);
        };
    }

    /** Release the exchange advisor's selection observer, its amount listeners and any pending re-render */
    _disconnectAdvisorObserver() {
        this._advisorAmountOff?.();
        this._advisorAmountOff = null;
        this._advisorObserver?.disconnect();
        this._advisorObserver = null;
        if (this._advisorTimer) {
            clearTimeout(this._advisorTimer);
            this._advisorTimer = null;
        }
    }

    /**
     * Build the shrine upgrade planner.
     * @param {Element|null} modalEl - The exchange window, for the copy inside it
     * @param {Object} [options]
     * @param {Element} [options.host] - Build into this element instead (the pop-out's body)
     */
    _renderShrinePlanner(modalEl, { host = null } = {}) {
        const slot = host ? 'popout' : 'modal';
        const scope = host || modalEl;
        if (!scope) return;
        // A rebuild (shrine levels arriving, the modal redrawing) replaces every input; one the player is typing
        // in is found again afterward, so its focus, the text typed so far and the caret survive
        const active = document.activeElement;
        const typing =
            active?.dataset?.buffHrid && scope.querySelector('.mwi-shrine-planner')?.contains(active)
                ? { buffHrid: active.dataset.buffHrid, value: active.value, ...caretOf(active) }
                : null;
        scope.querySelectorAll('.mwi-shrine-planner').forEach((el) => el.remove());

        const gameData = dataManager.getInitClientData();
        if (!gameData?.guildBuffDetailMap) return;
        // Told to the other copy, which redraws from the saved plan
        const planEdited = () => this._planEdited(slot);

        // Group buffs by shrine
        const byShrine = {};
        for (const [buffHrid, buff] of Object.entries(gameData.guildBuffDetailMap)) {
            const shrineHrid = buff.shrineHrid;
            if (!byShrine[shrineHrid]) byShrine[shrineHrid] = [];
            byShrine[shrineHrid].push({ buffHrid, buff });
        }
        if (Object.keys(byShrine).length === 0) return;

        const SHRINE_LABELS = {
            '/guild_shrines/force': 'Force',
            '/guild_shrines/tempo': 'Tempo',
            '/guild_shrines/rarity': 'Rarity',
            '/guild_shrines/scholar': 'Scholar',
            '/guild_shrines/spirit': 'Spirit',
        };

        // Aggregate total costs across all target levels selected
        const aggregateCosts = (plans) => {
            const tokens = { total: 0 };
            const credits = {};
            for (const { buffHrid, fromLevel, toLevel } of plans) {
                const levelCosts = gameData.guildBuffDetailMap[buffHrid]?.levelCosts || {};
                for (let lvl = fromLevel + 1; lvl <= toLevel; lvl++) {
                    const cost = levelCosts[String(lvl)];
                    if (!cost) continue;
                    tokens.total += cost.guildTokenCost || 0;
                    for (const { itemHrid, count } of cost.creditCosts || []) {
                        credits[itemHrid] = (credits[itemHrid] || 0) + count;
                    }
                }
            }
            return { tokens, credits };
        };

        const wrapper = document.createElement('div');
        wrapper.className = 'mwi-shrine-planner';
        // `box-sizing` and `max-width` together are what keep the whole planner
        // inside the modal's fixed width: the game's exchange modal does not grow
        // for injected content, so anything wider than 100% is a horizontal
        // scrollbar on the modal rather than a wider planner.
        wrapper.style.cssText = 'margin-top:10px; font-size:12px; width:100%; max-width:100%; box-sizing:border-box;';

        // Collapsible header
        const header = document.createElement('div');
        header.style.cssText = `
            display:flex; justify-content:space-between; align-items:center;
            padding:5px 6px; ${GAME_TILE_CSS}
            cursor:pointer; font-size:11px; color:${GAME_COLORS.textDim}; user-select:none;
            margin-bottom:4px;
        `;
        const headerTitle = document.createElement('span');
        headerTitle.textContent = 'Shrine Upgrade Planner';
        headerTitle.style.flex = '1';
        const headerArrow = document.createElement('span');
        headerArrow.textContent = '▶';
        // The pop-out: the same planner in a movable, resizable panel that stays open when this window closes
        const popoutBtn = document.createElement('button');
        popoutBtn.type = 'button';
        popoutBtn.className = 'mwi-shrine-popout-btn';
        popoutBtn.textContent = '⧉';
        popoutBtn.title = 'Open the planner in its own panel (it stays open when this window closes)';
        popoutBtn.style.cssText =
            'margin-right:6px; padding:0 5px; background:none; border:1px solid rgba(255,255,255,0.15); ' +
            `border-radius:3px; color:${GAME_COLORS.heading}; cursor:pointer; font-size:11px; line-height:16px;`;
        popoutBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.openPlannerPopout();
        });
        header.appendChild(headerTitle);
        header.appendChild(popoutBtn);
        header.appendChild(headerArrow);
        wrapper.appendChild(header);
        // The pop-out has its own title bar and room to show everything: no fold, no 260px box
        if (host) header.style.display = 'none';

        const body = document.createElement('div');
        // Bounded like the ranking table above: the game's exchange modal does not grow
        // for injected content, so an unbounded planner body renders past the modal's
        // bottom edge instead of scrolling within it
        // `overflow-x:hidden` is the backstop, not the mechanism: every row inside
        // wraps rather than extends, and this is here so a row that one day forgets
        // to still cannot put a horizontal scrollbar on the modal.
        // In the pop-out the panel body is the scroller: this one stays overflow:visible, since any other overflow
        // (overflow-x:hidden included) would make it the sticky walker bar's scroll container and the bar would
        // scroll away with it
        body.style.cssText = host
            ? 'display:block; overflow:visible; width:100%; box-sizing:border-box;'
            : 'display:none; max-height:260px; overflow-y:auto; overflow-x:hidden; width:100%; box-sizing:border-box;';
        wrapper.appendChild(body);

        const applyCollapsed = (collapsed) => {
            if (host) return;
            body.style.display = collapsed ? 'none' : 'block';
            headerArrow.textContent = collapsed ? '▶' : '▼';
        };

        header.addEventListener('click', () => {
            const isOpen = body.style.display !== 'none';
            applyCollapsed(isOpen);
            planState().collapsed = isOpen;
            this._savePlanSoon();
        });

        // The suggestion section is built before the manual rows so it sits at
        // the top of the body, but its contents come from the same per-buff walk
        // below — so it is filled in afterwards.
        const suggestEl = document.createElement('div');
        suggestEl.className = 'mwi-shrine-next-buys';
        // The walker's Next step button and status line go first, kept in view while the planner scrolls;
        // filled in by recalculate(), below
        const walkBarEl = document.createElement('div');
        walkBarEl.className = 'mwi-shrine-walk-bar';
        walkBarEl.style.display = 'none';
        body.appendChild(walkBarEl);
        suggestEl.style.cssText = `margin-bottom:8px; padding:6px; ${GAME_TILE_CSS}`;
        body.appendChild(suggestEl);

        const noMarket = cannotBuy();
        const effectiveMode = () => (noMarket && spendMode() === 'auto' ? 'gold' : spendMode());

        // Track target inputs for cost recalculation
        const planInputs = []; // [{buffHrid, currentLevel, capLevel, builtLevel, label, inputEl}]

        const totalsEl = document.createElement('div');
        totalsEl.style.cssText = `margin-top:8px; padding:6px; ${GAME_TILE_CSS}`;

        // The whole bill for the targets, before anything held comes off it
        const grossEl = document.createElement('div');
        grossEl.className = 'mwi-shrine-plan-total';

        // The marketplace hand-off for whatever the totals still owe. Its own
        // element rather than part of `totalsEl`, so the button is not rebuilt
        // by the innerHTML wipe that clears the rows above it.
        const matsEl = document.createElement('div');
        matsEl.className = 'mwi-shrine-plan-mats';

        // The "Next step" walker over the plan below the totals: its own element, drawn by the shared walker
        const walkEl = document.createElement('div');
        walkEl.className = 'mwi-shrine-walk';

        const recalculate = () => {
            for (const { currentLevel, inputEl, planButton } of planInputs) {
                if (planButton) planButton.disabled = !(parseInt(inputEl.value, 10) > currentLevel);
            }
            const plans = planInputs
                .map(({ buffHrid, currentLevel, builtLevel, label, inputEl }) => ({
                    buffHrid,
                    fromLevel: currentLevel,
                    toLevel: Math.min(parseInt(inputEl.value, 10) || currentLevel, parseInt(inputEl.max, 10)),
                    builtLevel,
                    label,
                }))
                .filter(({ fromLevel, toLevel }) => toLevel > fromLevel);

            grossEl.innerHTML = '';
            grossEl.style.cssText = '';
            totalsEl.innerHTML = '';
            matsEl.innerHTML = '';

            if (plans.length === 0) {
                totalsEl.innerHTML = `<div style="color:${GAME_COLORS.textDim}; text-align:center; font-size:11px;">Set target levels above current to see costs</div>`;
                this._walker.mount(slot, walkEl, null, walkBarEl);
                return;
            }

            const { tokens, credits } = aggregateCosts(plans);
            const itemDetailMap = gameData.itemDetailMap || {};
            const inventory = dataManager.getInventory();

            // What the plan costs, less what is already in the bag. The shrine
            // cost table nets the same way for a single upgrade, and the two
            // reading differently for the same buy was the confusing part: the
            // planner asked for 50 credits you were holding 50 of.
            //
            // Netting is why the heading no longer says "Total upgrade cost".
            // That phrase was true of the gross figure and would be a lie about
            // this one, so the box says what it now shows, and every row that
            // had something come off it says how much.
            const owedRow = (itemHrid, gross) => {
                const owned = heldInInventory(inventory, itemHrid);
                return { owed: Math.max(0, gross - owned), owned };
            };
            const ownedNote = (owned) =>
                owned > 0
                    ? ` <span style="color:${GAME_COLORS.textDim}; font-weight:400;">(own ${owned.toLocaleString()})</span>`
                    : '';

            const titleEl = document.createElement('div');
            titleEl.style.cssText = `color:${GAME_COLORS.textDim}; font-size:11px; margin-bottom:6px;`;
            titleEl.textContent = 'Still needed for these targets';
            totalsEl.appendChild(titleEl);

            // Guild tokens row. Tokens are not listed on the market, but the
            // guild shop trades them for credits and credits have a gold value,
            // so the row can carry an approximate one — labelled as derived,
            // never presented as a price
            const tokenHrid = Object.keys(itemDetailMap).find((hrid) => hrid.includes('guild_token'));
            const tokenRow = owedRow(tokenHrid, tokens.total);
            if (tokenRow.owed > 0) {
                const tokenGold = noMarket ? null : describeGuildTokenGold(tokenRow.owed, 'ask');
                const goldStr = tokenGold
                    ? ` <span style="color:${GAME_COLORS.textDim}; font-weight:400;" title="${tokenGold.title.replace(/"/g, '&quot;')}">(${tokenGold.text})</span>`
                    : '';
                const row = document.createElement('div');
                row.style.cssText = 'display:flex; justify-content:space-between; padding:2px 0; font-size:12px;';
                row.innerHTML = `<span style="color:${GAME_COLORS.textDim};">Guild Tokens</span><span style="color:#e0e0e0; font-weight:600;">${tokenRow.owed.toLocaleString()}${goldStr}${ownedNote(tokenRow.owned)}</span>`;
                totalsEl.appendChild(row);
            }

            // Tokens the plan does not already spend on itself — the only ones
            // there are to convert into credits. Against the plan's gross token
            // cost, not the netted `owed`: the tokens the plan consumes are spent
            // whether or not they were already in the bag.
            const heldTokens = tokenHrid ? heldInInventory(inventory, tokenHrid) : 0;
            const spareTokens = Math.max(0, heldTokens - tokens.total);

            // Which way each color is cheapest to get, for the annotation below.
            // Built here rather than per row so the button under the box and the
            // notes inside it are drawn from the same prices.
            //
            // Through the selected spend mode, like every other part of the
            // section: the box above the suggestions and the suggestions
            // themselves settle the same shortfall, so they cannot be allowed to
            // settle it two different ways.
            const topConversions = buildTopConversions(itemDetailMap, 1);
            const goldPerToken = goldPerTokenFor(itemDetailMap);
            const mode = effectiveMode();
            renderPlanTotal(plans, tokens.total, credits, topConversions, goldPerToken);
            // A ticked color is settled with tokens whatever the mode says —
            // per color, through the same applySpendMode the mode goes
            // through, so a covered color with no rate still falls back to the
            // market rather than dropping off the plan.
            const covered = tokenCoveredCredits(planState());
            const pathFor = (creditHrid) =>
                applySpendMode(
                    chooseCreditPath({
                        rate: tokenRateFor(creditHrid),
                        marketGoldPerCredit: (topConversions?.[creditHrid] || [])[0]?.askGPC ?? null,
                        goldPerToken,
                    }),
                    covered.has(creditHrid) ? 'tokens' : mode
                );

            // Credit costs. Netted first, then drawn: the value ranking beside
            // the toggles compares the colors this plan still owes, so it has
            // to see all of them before the first row is written.
            const owedCredits = {};
            for (const [itemHrid, count] of Object.entries(credits))
                owedCredits[itemHrid] = owedRow(itemHrid, count).owed;
            const ranked = rankTokenCoverValue(
                Object.keys(owedCredits).filter((itemHrid) => owedCredits[itemHrid] > 0),
                pathFor
            );
            const valueByHrid = new Map(ranked.map((row) => [row.itemHrid, row]));
            const bestValue = ranked.find((row) => row.best) || null;

            for (const [itemHrid, count] of Object.entries(credits)) {
                const { owed, owned } = owedRow(itemHrid, count);
                if (owed <= 0) continue;
                const name = itemDetailMap[itemHrid]?.name || itemHrid.split('/').pop();
                const price = quotedPrice(itemHrid, { mode: 'ask', side: 'buy' });
                const goldStr = price > 0 && !noMarket ? ` (${formatKMB(price * owed)})` : '';
                const rate = tokenRateFor(itemHrid);
                const described = describeRate(rate);
                const row = document.createElement('div');
                row.style.cssText =
                    'display:flex; justify-content:space-between; gap:6px; padding:2px 0; font-size:12px;';
                row.innerHTML = `<span style="color:${GAME_COLORS.textDim};">${name}</span><span style="color:#e0e0e0; font-weight:600;">${owed.toLocaleString()}<span style="color:${GAME_COLORS.textDim}; font-weight:400;">${goldStr}</span>${ownedNote(owned)}</span>`;
                totalsEl.appendChild(row);

                // The per-color token cover. Ticked before buying, so the
                // shopping list is not padded with materials for a color the
                // player already means to exchange tokens for. Persisted on the
                // same per-character plan record as the targets; the cost on
                // the label is the whole-exchange bill for what is still owed,
                // so it falls as credits land. A color with no rate has
                // nothing to exchange at, so its box is disabled rather than
                // silently ignored when ticked.
                const cover = document.createElement('label');
                cover.className = 'mwi-shrine-token-cover';
                cover.dataset.creditHrid = itemHrid;
                cover.style.cssText =
                    'display:inline-flex; align-items:center; gap:3px; margin-left:6px; cursor:pointer; ' +
                    `color:${GAME_COLORS.heading}; font-size:10px; user-select:none; vertical-align:middle;`;
                const coverBox = document.createElement('input');
                coverBox.type = 'checkbox';
                coverBox.style.cssText = 'margin:0; cursor:pointer;';
                coverBox.checked = covered.has(itemHrid);
                const coverCost = described ? tokensForCredits(owed, rate) : null;
                const coverText = document.createElement('span');
                coverText.textContent = `🪙${coverCost > 0 ? ` ${coverCost.toLocaleString()} tok` : ''}`;
                cover.appendChild(coverBox);
                cover.appendChild(coverText);
                if (!described) {
                    coverBox.disabled = true;
                    cover.style.cursor = 'not-allowed';
                    cover.style.color = GAME_COLORS.textDim;
                    cover.title = NO_RATE_TITLE;
                } else {
                    cover.title =
                        `Cover ${name} with guild tokens: its materials come off the ` +
                        `${noMarket ? 'list' : 'shopping list'} and the ` +
                        `${owed.toLocaleString()} still owed is exchanged for ${described.approx ? '≈' : ''}` +
                        `${(coverCost || 0).toLocaleString()} tokens instead, whatever the spend mode says. ` +
                        `Saved with this character's plan. ${described.title}`;
                }
                coverBox.addEventListener('change', () => {
                    const plan = planState();
                    if (!plan.tokenCredits || typeof plan.tokenCredits !== 'object') plan.tokenCredits = {};
                    if (coverBox.checked) plan.tokenCredits[itemHrid] = true;
                    else delete plan.tokenCredits[itemHrid];
                    savePlanSoon();
                    planEdited();
                    // Both halves, like the spend-mode buttons: the still-needed
                    // box and the suggestions settle the same shortfall
                    recalculate();
                    renderSuggestions();
                });
                row.querySelector('span').appendChild(cover);

                // Which colors are worth the tokens. The toggles above made
                // every color equally tickable and said nothing about which
                // tick is a good idea; this is the comparison, in gold, next to
                // the switch it applies to. A sibling of the label rather than a
                // child of it, so reading the number does not toggle the box.
                if (described && !noMarket) {
                    const value = valueByHrid.get(itemHrid);
                    const worth = document.createElement('span');
                    worth.className = 'mwi-shrine-token-worth';
                    worth.dataset.creditHrid = itemHrid;
                    if (!value || value.unpriced) {
                        worth.textContent = 'unpriced';
                        worth.style.cssText = `margin-left:4px; font-size:10px; color:${GAME_COLORS.textDim};`;
                        worth.title =
                            `Nothing on the market converts into ${shortCreditName(name)} at a known price, so ` +
                            'there is nothing to weigh a token against here. Unpriced rather than guessed.';
                    } else {
                        const saved = formatKMB(value.goldPerToken);
                        worth.textContent = `${value.best ? '★ ' : ''}${saved}/tok`;
                        worth.style.cssText =
                            `margin-left:4px; font-size:10px; color:${value.best ? '#4ade80' : GAME_COLORS.textDim};` +
                            (value.best ? ' font-weight:600;' : '');
                        const lead = `1 tok here saves ${saved} gold vs buying ${shortCreditName(name)}'s mats.`;
                        worth.title = value.best
                            ? `${lead} Best use of your tokens on this plan.`
                            : `${lead} Best here is ${shortCreditName(
                                  itemDetailMap[bestValue.itemHrid]?.name || bestValue.itemHrid
                              )} at ${formatKMB(bestValue.goldPerToken)}/tok.`;
                    }
                    row.querySelector('span').appendChild(worth);
                }

                // The other way to settle this row: the guild shop sells credits
                // for tokens. Only said where that is the *cheaper* way — a gold
                // credit costs sixty tokens and the market sells its materials
                // for a fraction of what sixty tokens are worth, so offering the
                // exchange there would be advice to lose money — and only when
                // the tokens the plan is not already spending cover it. Where the
                // market wins, the row above it already says what the gold costs.
                const note = document.createElement('div');
                note.className = 'mwi-shrine-credit-convert';
                note.dataset.creditHrid = itemHrid;
                note.style.cssText = `padding:0 0 2px 0; font-size:10px; color:${GAME_COLORS.textDim}; white-space:normal; overflow-wrap:anywhere;`;
                if (!described) {
                    note.textContent = `${shortCreditName(name)}: token ${NO_RATE_NOTE}`;
                    note.title = NO_RATE_TITLE;
                    totalsEl.appendChild(note);
                    continue;
                }
                const decision = pathFor(itemHrid);
                if (decision.path !== 'tokens') continue;
                const tokensNeeded = tokensForCredits(owed, rate);
                if (!(tokensNeeded > 0)) continue;
                // The spare-token guard is advice, and advice is what `auto` is
                // for: offering an exchange the plan's own tokens cannot cover
                // would be a suggestion to go and find more. A mode the player
                // chose is not advice — the line stays and says the shortfall,
                // rather than vanishing and leaving this box disagreeing with
                // the button that put it here. A ticked token cover is the same
                // kind of choice, made per color.
                const beyondSpare = tokensNeeded > spareTokens;
                if (beyondSpare && mode !== 'tokens' && !covered.has(itemHrid)) continue;
                const spareNote = beyondSpare ? ' (more than this plan leaves spare)' : '';
                note.textContent = `or convert ${described.approx ? '≈' : ''}${tokensNeeded.toLocaleString()} tokens${spareNote}`;
                note.title = [described.title, noMarket ? '' : describeDecision(shortCreditName(name), decision)]
                    .filter(Boolean)
                    .join(' ');
                totalsEl.appendChild(note);
            }

            if (totalsEl.childElementCount === 1) {
                const none = document.createElement('div');
                none.style.cssText = 'color:#4ade80; text-align:center; font-size:11px;';
                none.textContent = 'Everything these targets cost is already held';
                totalsEl.appendChild(none);
            }

            // Only the colors this mode (and the token covers) send to the
            // market go shopping. A color settled with tokens has an exchange
            // to make rather than a shopping trip, and the note under its row
            // above already says so — putting its materials on the shopping
            // list too would be the same shortfall billed twice, in two
            // different currencies. The token side still gets its exchange
            // listed below, so covering a color does not make its cost vanish.
            const { marketOwed, tokenOwed } = splitOwedCredits(owedCredits, pathFor);
            // The tokens the levels themselves need are already spoken for, so
            // the conversions get what is left and no more. What the budget will
            // not stretch to comes back here as materials to buy, which is why
            // the shopping bill is the sum of the two sides.
            const budgeted = capTokenPlanToBudget(tokenOwed, spareTokens, {
                rateFor: tokenRateFor,
                decisionFor: pathFor,
            });
            const shoppingOwed = { ...marketOwed };
            for (const [itemHrid, owed] of Object.entries(budgeted.marketOwed))
                shoppingOwed[itemHrid] = (shoppingOwed[itemHrid] || 0) + owed;
            const flow = renderPlanFlow(shoppingOwed, budgeted.tokenOwed, itemDetailMap, inventory, budgeted.capped);
            // The walker walks exactly what was just drawn: the shopping list, then the conversions
            this._walker.mount(
                slot,
                walkEl,
                {
                    ...flow,
                    // Every priced route into each credit, so the walk can spend held stock of any of them first
                    conversions: buildTopConversions(itemDetailMap, Infinity),
                    shoppingOwed,
                    tokenOwed: budgeted.tokenOwed,
                    levelTokens: tokens.total,
                    levelTokensShort: tokenRow.owed,
                    tokenHrid: tokenHrid || null,
                    itemDetailMap,
                    // The levels themselves, bought one a press once their costs are held
                    levels: plans,
                    guildBuffDetailMap: gameData.guildBuffDetailMap,
                },
                walkBarEl
            );
        };

        /**
         * The "go and buy the shortfall" button under the totals, and the
         * conversion steps that follow the shopping trip.
         *
         * Rebuilt by `recalculate()` rather than kept in step, because what is
         * missing is a function of the targets, the inventory and the ask prices
         * all at once — the same three the totals above are drawn from, so the
         * two cannot disagree if they are drawn together. (`recalculate` itself
         * is now re-run on `items_updated` — see `_armPlannerObservers` — which
         * is what keeps all of this current while the purchases land.)
         *
         * The conversion half is the planner's twin of the suggestions'
         * `renderNextBuyFlow`, and off the same option — `topConversions[..][0]`
         * — so the list bought and the list handed over the counter cannot name
         * different items. The steps are guidance rather than navigation: the
         * exchange this modal *is* is where they happen, and the quantities are
         * whole trades of what is still owed, so each line ticks down as the
         * exchanged credits land in the bag and disappears at zero.
         *
         * @param {Object<string, number>} marketOwed - creditHrid → credits bought via materials
         * @param {Object<string, number>} tokenOwed - creditHrid → credits exchanged for tokens
         * @param {Object} itemDetailMap - The game's items
         * @param {Array<Object>} inventory - The character's items
         * @param {Object} [capped] - From {@link capTokenPlanToBudget}, what the token budget cut back
         */
        function renderPlanFlow(marketOwed, tokenOwed, itemDetailMap, inventory, capped = {}) {
            // Fresh per recalculation: the ranking is by live ask price, and a
            // cached one would send the user after yesterday's cheapest bar
            const topConversions = buildTopConversions(itemDetailMap, 1);
            // With nothing to buy, only held stock is exchanged and the rest of the credits are just named
            const held = noMarket ? heldExchanges(marketOwed, itemDetailMap, inventory) : null;
            const missingMats = held ? [] : creditShortfallMaterials(marketOwed, topConversions, inventory);
            const steps = held ? held.steps : creditConversionPlan(marketOwed, topConversions, itemDetailMap);
            const tokenSteps = tokenConversionPlan(tokenOwed, itemDetailMap);
            const flow = { missingMats, steps, tokenSteps, topConversions };

            if (missingMats.length > 0) renderMissingMatsButton(missingMats);
            if (held) appendGatherLine(matsEl, held.owed, itemDetailMap);

            if (steps.length === 0 && tokenSteps.length === 0) return flow;

            const title = document.createElement('div');
            title.style.cssText = `margin-top:5px; font-size:10px; color:${GAME_COLORS.textDim};`;
            title.textContent = noMarket ? 'convert:' : 'then convert:';
            matsEl.appendChild(title);

            for (const step of tokenSteps) {
                const described = describeRate(step.rate);
                const line = document.createElement('div');
                line.className = 'mwi-shrine-plan-token-step';
                line.dataset.creditHrid = step.creditItemHrid;
                line.style.cssText = `font-size:10px; color:${GAME_COLORS.heading}; white-space:normal; overflow-wrap:anywhere; padding:1px 0;`;
                const cap = capped?.[step.creditItemHrid];
                const held = cap && !cap.chosen ? ' (token cap)' : '';
                line.textContent = `convert ${step.tokens.toLocaleString()} tok → ${step.credits.toLocaleString()} ${shortCreditName(step.creditName)}${held}`;
                line.title = [
                    `${step.tokens.toLocaleString()} guild tokens exchange here for ${step.credits.toLocaleString()} ${step.creditName} — ${
                        held
                            ? // `step.owed` is what survived the cap, so the owed figure is put back together here
                              `as much of the ${(cap.credits + cap.remainder).toLocaleString()} owed as the tokens this plan leaves spare will buy`
                            : `the ${step.owed.toLocaleString()} still owed, rounded up to whole exchanges`
                    }.`,
                    held &&
                        (noMarket
                            ? `The other ${cap.remainder.toLocaleString()} are left to gather or get.`
                            : `The other ${cap.remainder.toLocaleString()} are on the shopping list as materials instead.`),
                    cap?.chosen &&
                        `${cap.over.toLocaleString()} tokens more than this plan leaves spare — you picked this color's exchange, so it stays.`,
                    described?.title,
                ]
                    .filter(Boolean)
                    .join(' ');
                matsEl.appendChild(line);
            }

            for (const step of steps) {
                const line = document.createElement('div');
                line.className = 'mwi-shrine-plan-convert-step';
                line.dataset.creditHrid = step.creditItemHrid;
                line.style.cssText = `font-size:10px; color:${GAME_COLORS.heading}; white-space:normal; overflow-wrap:anywhere; padding:1px 0;`;
                line.textContent = `convert ${step.itemCount.toLocaleString()}× ${step.itemName} → ${step.creditCount.toLocaleString()} ${shortCreditName(step.creditName)}`;
                line.title = exchangeTitle(step);
                matsEl.appendChild(line);
            }
            return flow;
        }

        /**
         * The exchanges held stock already covers, and the credits still to gather or get: the walk's own split.
         */
        function heldExchanges(owedCredits, itemDetailMap, inventory) {
            const walk = buildWalkSteps(
                {
                    shoppingOwed: owedCredits,
                    conversions: buildTopConversions(itemDetailMap, Infinity),
                    itemDetailMap,
                },
                inventory
            );
            const owed = {};
            const steps = [];
            for (const step of walk) {
                if (step.kind === 'unpriced') owed[step.creditHrid] = step.owed;
                else if (step.kind === 'exchange') {
                    steps.push({
                        creditItemHrid: step.creditHrid,
                        creditName: step.creditName,
                        itemHrid: step.itemHrid,
                        itemName: step.itemName,
                        itemCount: step.batches * step.perItems,
                        creditCount: step.batches * step.perCredits,
                        owed: owedCredits[step.creditHrid],
                    });
                }
            }
            return { owed, steps };
        }

        /** What one material exchange line says on hover */
        function exchangeTitle(step) {
            const trade = `${step.itemCount.toLocaleString()} ${step.itemName} exchanges here for ${step.creditCount.toLocaleString()} ${step.creditName}`;
            return noMarket
                ? `${trade}, from what you hold`
                : `${trade} — the ${step.owed.toLocaleString()} still owed, rounded up to whole exchanges`;
        }

        /** Under the totals: the credits whose materials are gathered or got */
        function appendGatherLine(host, owed, itemDetailMap) {
            const parts = Object.entries(owed || {})
                .filter(([, count]) => count > 0)
                .map(
                    ([hrid, count]) => `${count.toLocaleString()} ${shortCreditName(itemDetailMap[hrid]?.name || hrid)}`
                );
            if (parts.length === 0) return;
            const line = document.createElement('div');
            line.className = 'mwi-shrine-plan-gather';
            line.style.cssText = `font-size:10px; color:${GAME_COLORS.heading}; white-space:normal; overflow-wrap:anywhere; margin-top:5px;`;
            line.textContent = `Gather or get items that exchange for ${parts.join(', ')}.`;
            host.appendChild(line);
        }

        /**
         * The whole bill for the targets: every token and credit the levels cost, nothing held taken off,
         * with the credits at the gold their cheapest materials ask and the tokens through the shop exchange.
         * Under it, each target the guild's shrine is not yet built for.
         *
         * @param {Array<Object>} plans - The targets above their current level
         * @param {number} tokenTotal - Guild tokens the levels cost
         * @param {Object<string, number>} credits - creditHrid → credits the levels cost
         * @param {Object} topConversions - From `buildTopConversions`
         * @param {number|null} goldPerToken - From `goldPerTokenFor`
         */
        function renderPlanTotal(plans, tokenTotal, credits, topConversions, goldPerToken) {
            let creditGold = 0;
            let unpriced = false;
            for (const [itemHrid, count] of Object.entries(credits)) {
                const perCredit = (topConversions?.[itemHrid] || [])[0]?.askGPC ?? null;
                if (perCredit > 0) creditGold += perCredit * count;
                else unpriced = true;
            }
            const tokenGold = goldPerToken > 0 ? tokenTotal * goldPerToken : null;
            if (tokenTotal > 0 && tokenGold === null) unpriced = true;
            if (noMarket) {
                renderCountTotal(tokenTotal, credits);
                renderShrineNeeds(plans);
                return;
            }
            const atLeast = unpriced ? '≥' : '≈';
            const parts = [];
            if (tokenTotal > 0) {
                parts.push(
                    `${tokenTotal.toLocaleString()} tokens${tokenGold === null ? '' : ` (≈${formatKMB(tokenGold)})`}`
                );
            }
            if (Object.keys(credits).length > 0) parts.push(`credits ${atLeast}${formatKMB(creditGold)}`);
            const allIn = creditGold + (tokenGold || 0);

            grossEl.style.cssText = `margin-top:8px; padding:6px; ${GAME_TILE_CSS}`;
            const line = document.createElement('div');
            line.className = 'mwi-shrine-plan-total-line';
            line.style.cssText = 'font-size:12px; color:#e0e0e0; white-space:normal; overflow-wrap:anywhere;';
            line.textContent = `Total cost: ${parts.join(' + ')} = ${atLeast}${formatKMB(allIn)} gold`;
            line.title =
                'Everything these targets cost from your current levels, before anything you hold is taken off. ' +
                'Credits at the ask price of the cheapest materials that exchange for them; tokens at their gold ' +
                'value through the guild shop exchange.' +
                (unpriced ? ' Something here has no price, so the gold figure is a lower bound.' : '');
            grossEl.appendChild(line);
            renderShrineNeeds(plans);
        }

        /** The whole bill as counts, for a character that cannot buy */
        function renderCountTotal(tokenTotal, credits) {
            const itemDetailMap = gameData.itemDetailMap || {};
            const parts = tokenTotal > 0 ? [`${tokenTotal.toLocaleString()} tokens`] : [];
            for (const [itemHrid, count] of Object.entries(credits)) {
                parts.push(`${count.toLocaleString()} ${shortCreditName(itemDetailMap[itemHrid]?.name || itemHrid)}`);
            }
            const line = document.createElement('div');
            line.className = 'mwi-shrine-plan-total-line';
            line.style.cssText = 'font-size:12px; color:#e0e0e0; white-space:normal; overflow-wrap:anywhere;';
            line.textContent = `Total cost: ${parts.join(' + ')}`;
            line.title =
                'Everything these targets cost from your current levels, before anything you hold is taken off.';
            grossEl.appendChild(line);
        }

        /** Each target the guild's shrine is not yet built for */
        function renderShrineNeeds(plans) {
            for (const plan of plans) {
                if (!(plan.toLevel > plan.builtLevel)) continue;
                const note = document.createElement('div');
                note.className = 'mwi-shrine-plan-needs-shrine';
                note.style.cssText = 'font-size:10px; color:#fbbf24; white-space:normal; overflow-wrap:anywhere;';
                const state = plan.builtLevel > 0 ? `is built to ${plan.builtLevel}` : 'is not built';
                note.textContent = `${plan.label} to ${plan.toLevel}: the guild's shrine ${state} and has to reach ${plan.toLevel} first.`;
                grossEl.appendChild(note);
            }
        }

        /**
         * @param {Array<{itemHrid: string, name: string, count: number}>} missingMats - What to buy
         */
        function renderMissingMatsButton(missingMats) {
            const button = document.createElement('button');
            button.className = 'mwi-shrine-plan-mats-btn';
            button.style.cssText = `
                width:100%; padding:8px 12px; margin-top:8px;
                ${gameButtonCss()} font-size:12px;
            `;
            button.textContent = 'Missing Mats Marketplace';
            button.addEventListener('mouseenter', () => {
                button.style.background = BUTTON_LOOK.primary.hover;
            });
            button.addEventListener('mouseleave', () => {
                button.style.background = BUTTON_LOOK.primary.rest;
            });
            // The shared list, not this file's older hand-rolled tab code above:
            // one module owns the marketplace tab bar, and a second watcher on it
            // is what the shopping list's own docstring is a note about. It also
            // takes its own tabs away when the marketplace closes, so the button
            // needs no teardown hooked into the modal's lifecycle.
            button.addEventListener('click', () => openShoppingList(missingMats, { heading: 'Shrine plan' }));
            matsEl.appendChild(button);
        }

        // Single-level-ahead buys, filled by the per-shrine walk below
        const nextBuys = [];

        // A level of 0 is "not built" only once some shrine's level has reached the client; with no
        // building data at all it means "unknown", and nothing is claimed about the shrine
        const shrineLevelsKnown = Object.keys(byShrine).some(
            (shrineHrid) => dataManager.getGuildBuildingLevel(shrineHrid) > 0
        );

        // Build rows per shrine
        for (const [shrineHrid, buffs] of Object.entries(byShrine).sort()) {
            const shrineLabel = SHRINE_LABELS[shrineHrid] || shrineHrid.split('/').pop();
            const shrineCapLevel = dataManager.getGuildBuildingLevel(shrineHrid);

            const shrineSection = document.createElement('div');
            shrineSection.style.cssText = 'margin-bottom:6px;';

            const shrineTitleEl = document.createElement('div');
            shrineTitleEl.style.cssText = `color:${GAME_COLORS.heading}; font-size:11px; font-weight:600; margin-bottom:3px; padding:2px 0;`;
            const builtNote =
                shrineCapLevel > 0 ? ` (built to ${shrineCapLevel})` : shrineLevelsKnown ? ' (not built)' : '';
            shrineTitleEl.textContent = `${shrineLabel} Shrine${builtNote}`;
            shrineSection.appendChild(shrineTitleEl);

            for (const { buffHrid, buff } of buffs.sort((a, b) => a.buffHrid.localeCompare(b.buffHrid))) {
                const isCombat = buff.isCombat;
                const buffLabel = isCombat ? 'Combat' : 'Skilling';
                const { currentLevel, capLevel } = this._shrineLevels(buffHrid, buff);
                // What the guild's shrine lets a member buy today. A target may go past it — the plan
                // then says which shrine the guild has to build first — but a next buy may not.
                let builtLevel = capLevel;
                if (shrineCapLevel > 0) builtLevel = Math.min(shrineCapLevel, capLevel);
                else if (shrineLevelsKnown) builtLevel = 0;

                const row = document.createElement('div');
                row.style.cssText = 'display:flex; align-items:center; gap:6px; padding:2px 0; font-size:11px;';

                const label = document.createElement('span');
                label.style.cssText = `flex:1; color:${GAME_COLORS.textDim};`;
                label.textContent = `${buffLabel} (lvl ${currentLevel})`;

                const input = document.createElement('input');
                input.type = 'number';
                input.min = String(currentLevel);
                input.max = String(capLevel);
                input.value = String(currentLevel);
                input.dataset.buffHrid = buffHrid;
                input.style.cssText = `
                    width:52px; padding:2px 4px; background:${GAME_COLORS.inputBackground}; border:1px solid ${GAME_COLORS.inputBorder};
                    border-radius:3px; color:#e0e0e0; font-size:11px; text-align:center;
                `;
                input.addEventListener('input', () => {
                    recalculate();
                    const targets = planState().targets;
                    const value = parseInt(input.value, 10);
                    if (Number.isFinite(value) && value > currentLevel) targets[buffHrid] = Math.min(value, capLevel);
                    else delete targets[buffHrid];
                    this._savePlanSoon();
                    planEdited();
                });

                // The cost of this buff's next level only, for the suggestions
                // above — a buff already at its shrine's cap has no next level
                // and is left out.
                if (currentLevel < builtLevel) {
                    const nextCost = buff.levelCosts?.[String(currentLevel + 1)];
                    if (nextCost) {
                        nextBuys.push({
                            buffHrid,
                            label: `${shrineLabel} · ${buffLabel}`,
                            fromLevel: currentLevel,
                            toLevel: currentLevel + 1,
                            tokenCost: nextCost.guildTokenCost || 0,
                            creditCosts: nextCost.creditCosts || [],
                        });
                    }
                }

                const capLabel = document.createElement('span');
                capLabel.style.cssText = `color:${GAME_COLORS.textDim}; font-size:10px;`;
                capLabel.textContent = `/ ${capLevel}`;

                row.appendChild(label);
                row.appendChild(input);
                row.appendChild(capLabel);
                let planButton = null;
                if (craftPlannerHandoff()?.isAvailable()) {
                    planButton = document.createElement('button');
                    planButton.type = 'button';
                    planButton.className = 'mwi-shrine-craft-plan';
                    planButton.textContent = 'Plan';
                    planButton.title = 'Add to the Craft Planner and open it';
                    planButton.style.cssText = `${gameButtonCss('quiet')} padding:1px 8px; font-size:10px;`;
                    planButton.addEventListener('click', () => {
                        const level = Math.min(parseInt(input.value, 10), capLevel);
                        if (level > currentLevel) craftPlannerHandoff()?.plan(buffHrid, level);
                    });
                    row.appendChild(planButton);
                }
                shrineSection.appendChild(row);

                planInputs.push({
                    planButton,
                    buffHrid,
                    currentLevel,
                    capLevel,
                    builtLevel,
                    label: `${shrineLabel} ${buffLabel}`,
                    inputEl: input,
                });
            }

            body.appendChild(shrineSection);
        }

        body.appendChild(grossEl);
        body.appendChild(totalsEl);
        body.appendChild(matsEl);
        body.appendChild(walkEl);

        /**
         * "What should I buy next" — every buff's single next level, cheapest
         * *effective* guild-token cost first.
         *
         * Ranked on tokens alone, and deliberately not on any blended score:
         * Force, Rarity and Scholar buy different things (combat power, loot,
         * experience) with no exchange rate between them, so a "best value"
         * number across shrines would be an invented one. Cheapest-unlock-first
         * is objective, and which of the cheap ones is worth having stays the
         * player's call.
         *
         * What changed is what "cheapest" counts. A level whose credits are short
         * is not simply unaffordable: the shortfall can be settled two ways, and
         * each row shows the cheaper one. The guild shop sells credits for
         * tokens, and the marketplace sells the materials that convert into them,
         * so every color is a small comparison — tokens-per-credit times what a
         * token is worth in gold, against the cheapest gold-per-credit on the
         * market. The rates make that comparison lopsided and worth making: a
         * blue credit is a tenth of a token and a gold one is sixty, so burning
         * tokens on gold credits is almost never right while its materials are
         * buyable. What the row then prices, ranks and ticks is that one
         * recommended plan — the tokens it really needs, with the gold half said
         * beside it. See {@link planNextBuys} and {@link chooseCreditPath}. A
         * color with neither a rate nor a market price is left out of the
         * arithmetic entirely and said so on the row, because a guess there makes
         * an unaffordable buy look affordable.
         *
         * ## Layout
         *
         * Each row is a wrapping flex line, not a two-column split: the label and
         * the token figure share the first line (the label on one line, clipped
         * rather than stacked), and the credit list and any conversion note take
         * whole continuation lines of their own (`flex:1 1 100%`). That is the
         * fix for the rows running past the modal's right edge — the modal has a
         * fixed width and does not grow, so the only place a long credit list can
         * go is downwards. Credit names are shortened here, where the whole
         * section is about guild credits, with the full name in a `title`.
         */
        // renderSuggestions is a plain function, so the instance's debounced
        // plan save has to be captured here where `this` still means the panel
        const savePlanSoon = () => this._savePlanSoon();

        function renderSuggestions() {
            const itemDetailMap = gameData.itemDetailMap || {};
            const tokenHrid = Object.keys(itemDetailMap).find((hrid) => hrid.includes('guild_token'));
            const tokenName = (tokenHrid && itemDetailMap[tokenHrid]?.name) || 'Guild Tokens';
            const inventory = dataManager.getInventory();
            const balance = tokenHrid ? heldInInventory(inventory, tokenHrid) : 0;

            suggestEl.innerHTML = '';

            const mode = effectiveMode();

            const heading = document.createElement('div');
            heading.style.cssText = `display:flex; justify-content:space-between; align-items:center; gap:6px; font-size:11px; color:${GAME_COLORS.textDim}; margin-bottom:5px;`;
            // The ranking is by effective *token* cost in every mode — tokens are
            // the scarce pocket, and the gold figure rides alongside rather than
            // being blended into it. What changes per mode is which colors
            // contribute to which half.
            const RANKING_TITLE =
                'Cheapest first by effective token cost: the level’s own token price plus the tokens its ' +
                'plan spends converting credits, with the gold half named beside it. Colors ' +
                'with neither a rate nor a market price are left out of the sum.';
            // Without a market there is nothing to weigh or buy, so the wording names neither
            const gatherTitles = {
                tokens:
                    'Cheapest first by token cost. Tokens: every color with a known rate is exchanged for; a ' +
                    'color with no rate is gathered or got.',
                gold:
                    'Cheapest first by token cost. Materials: every color that items exchange into is gathered ' +
                    'or got; a color nothing converts into is exchanged for tokens.',
            };
            const marketTitle =
                {
                    auto:
                        `${RANKING_TITLE} Auto: each color goes whichever way is cheaper — credits the ` +
                        'marketplace supplies more cheaply than the guild shop are bought there, and cost gold ' +
                        'rather than tokens.',
                    tokens:
                        `${RANKING_TITLE} Tokens: every color with a known rate is exchanged for, however ` +
                        'dear — a color with no rate is still bought on the market, since there is nothing to ' +
                        'exchange at.',
                    gold:
                        `${RANKING_TITLE} Gold: every color with a priced conversion is bought, so the token ` +
                        'figure falls to the levels themselves — a color nothing converts into is still ' +
                        'exchanged for tokens, since there is nothing to buy.',
                }[mode] || RANKING_TITLE;
            heading.title = noMarket ? gatherTitles[mode] : marketTitle;
            heading.className = 'mwi-shrine-suggest-heading';
            heading.style.cursor = 'pointer';
            heading.style.userSelect = 'none';
            const collapsed = planState().suggestionsCollapsed === true;
            heading.innerHTML =
                `<span>${collapsed ? '▶' : '▼'} Suggested Next ${noMarket ? 'Upgrades' : 'Buys'}</span>` +
                `<span style="color:#e0e0e0; white-space:nowrap;">${tokenName}: <b>${balance.toLocaleString()}</b></span>`;
            suggestEl.appendChild(heading);

            // Everything below the heading folds as one block; the collapsed
            // state rides the same per-character plan record as the panel's own
            const suggestBody = document.createElement('div');
            suggestBody.className = 'mwi-shrine-suggest-body';
            suggestBody.style.display = collapsed ? 'none' : 'block';
            suggestEl.appendChild(suggestBody);
            heading.addEventListener('click', () => {
                const isOpen = suggestBody.style.display !== 'none';
                suggestBody.style.display = isOpen ? 'none' : 'block';
                heading.querySelector('span').textContent =
                    `${isOpen ? '▶' : '▼'} Suggested Next ${noMarket ? 'Upgrades' : 'Buys'}`;
                planState().suggestionsCollapsed = isOpen;
                savePlanSoon();
            });

            // How the credit gaps are settled, for the whole section. Inside the
            // folding body rather than in the heading, so it is out of the way
            // when the section is folded and its clicks cannot be mistaken for
            // the fold's. Pills in the shape the other panels' range selectors
            // use, in the game's own blues.
            const modeRow = document.createElement('div');
            modeRow.className = 'mwi-shrine-spend-mode';
            modeRow.style.cssText = 'display:flex; gap:4px; align-items:center; margin-bottom:5px;';
            const modeLabel = document.createElement('span');
            modeLabel.style.cssText = `font-size:10px; color:${GAME_COLORS.textDim}; margin-right:2px;`;
            modeLabel.textContent = 'Missing credits:';
            modeRow.appendChild(modeLabel);
            // Without a market there is no price to weigh, so Auto is left out
            for (const option of noMarket ? ['tokens', 'gold'] : SPEND_MODES) {
                const active = option === mode;
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'mwi-shrine-spend-mode-btn';
                button.dataset.mode = option;
                button.dataset.active = active ? 'yes' : 'no';
                button.textContent = noMarket && option === 'gold' ? 'Materials' : SPEND_MODE_LABELS[option];
                button.style.cssText =
                    gameButtonCss(active ? 'primary' : 'quiet', active ? undefined : GAME_COLORS.heading) +
                    ' padding:3px 9px; font-size:10px;';
                button.title = {
                    auto: 'Cheapest way per color — the recommendation.',
                    tokens: 'Exchange guild tokens for every color that has a known rate, cheaper or not.',
                    gold: noMarket
                        ? 'Gather or get the materials that exchange for every color.'
                        : 'Buy every color that has a priced conversion on the marketplace, cheaper or not.',
                }[option];
                button.addEventListener('click', () => {
                    if (effectiveMode() === option) return;
                    planState().spendMode = option;
                    savePlanSoon();
                    planEdited();
                    // Both halves, because both are drawn from the mode: the
                    // suggestions below and the still-needed box above
                    renderSuggestions();
                    recalculate();
                });
                modeRow.appendChild(button);
            }
            suggestBody.appendChild(modeRow);

            if (nextBuys.length === 0) {
                const none = document.createElement('div');
                none.style.cssText = `color:${GAME_COLORS.textDim}; text-align:center; font-size:11px;`;
                none.textContent = 'Every buff is at its shrine cap';
                suggestBody.appendChild(none);
                return;
            }

            const creditBalances = {};
            for (const buy of nextBuys) {
                for (const { itemHrid } of buy.creditCosts || []) {
                    if (!(itemHrid in creditBalances)) creditBalances[itemHrid] = heldInInventory(inventory, itemHrid);
                }
            }

            // The market half of every comparison, built once: the same ranked
            // conversions the hand-off below buys from, so the path a row
            // recommends and the shopping list it produces are one decision.
            const topConversions = buildTopConversions(itemDetailMap, 1);
            const goldPerToken = goldPerTokenFor(itemDetailMap);
            // The same per-color token covers the still-needed box honours —
            // the two settle the same shortfall and must route it the same way
            const covered = tokenCoveredCredits(planState());
            const decisions = {};
            const pathFor = (creditHrid) => {
                if (!(creditHrid in decisions))
                    decisions[creditHrid] = applySpendMode(
                        chooseCreditPath({
                            rate: tokenRateFor(creditHrid),
                            marketGoldPerCredit: (topConversions?.[creditHrid] || [])[0]?.askGPC ?? null,
                            goldPerToken,
                        }),
                        covered.has(creditHrid) ? 'tokens' : mode
                    );
                return decisions[creditHrid];
            };

            const plan = planNextBuys(nextBuys, {
                tokenBalance: balance,
                creditBalances,
                rateFor: tokenRateFor,
                pathFor,
            });

            const creditLabel = (itemHrid, short) => {
                const name = itemDetailMap[itemHrid]?.name || itemHrid.split('/').pop().replace(/_/g, ' ');
                return short ? shortCreditName(name) : name;
            };
            const creditText = (itemHrid, n, short) => `${Number(n).toLocaleString()} ${creditLabel(itemHrid, short)}`;

            plan.rows.forEach((entry) => {
                const { buy, affordable } = entry;
                const row = document.createElement('div');
                row.className = 'mwi-shrine-next-buy';
                row.dataset.affordable = affordable ? 'yes' : 'no';
                row.style.cssText =
                    'display:flex; flex-wrap:wrap; align-items:baseline; column-gap:6px; padding:2px 0; ' +
                    'font-size:11px; width:100%; max-width:100%; box-sizing:border-box;';

                // One line, always: a shrine and buff name that wrapped turned
                // into a tall vertical stack down the left of the row
                const label = document.createElement('span');
                label.className = 'mwi-shrine-next-buy-label';
                label.style.cssText =
                    'flex:0 1 auto; min-width:0; max-width:62%; white-space:nowrap; overflow:hidden; ' +
                    `text-overflow:ellipsis; color:${affordable ? '#4ade80' : GAME_COLORS.textDim};`;
                label.textContent = `${affordable ? '✓ ' : ''}${buy.label} · ${buy.fromLevel}→${buy.toLevel}`;
                label.title = label.textContent;
                row.appendChild(label);

                const tok = document.createElement('span');
                tok.className = 'mwi-shrine-next-buy-tok';
                tok.style.cssText = `margin-left:auto; flex:0 0 auto; white-space:nowrap; color:${affordable ? '#e0e0e0' : GAME_COLORS.textDim};`;
                tok.textContent = `${entry.effective.toLocaleString()} tok`;
                // "about" only where an approximate rate is doing the converting:
                // a published or standard rate is exact, so hedging it would be a caveat about
                // nothing. The gold half is named too, so the token figure is not
                // mistaken for the whole bill.
                const hedged = entry.conversions.some((c) => describeRate(c.rate)?.approx);
                const parts = [`${entry.direct.toLocaleString()} tokens for the level`];
                if (entry.conversionTokens > 0)
                    parts.push(
                        `plus ${hedged ? 'about ' : ''}${entry.conversionTokens.toLocaleString()} to convert into the credits it is short`
                    );
                if (entry.marketGold > 0) {
                    parts.push(
                        noMarket
                            ? 'plus materials to gather or get'
                            : `plus ≈${formatKMB(entry.marketGold)} gold of materials bought on the market`
                    );
                }
                tok.title = parts.join(', ');
                row.appendChild(tok);

                if (buy.creditCosts?.length) {
                    const credits = document.createElement('span');
                    credits.className = 'mwi-shrine-next-buy-credits';
                    // A whole line of its own, wrapping within it — this is the
                    // half that used to run off the right of the modal
                    credits.style.cssText = `flex:1 1 100%; min-width:0; white-space:normal; overflow-wrap:anywhere; color:${GAME_COLORS.textDim};`;
                    credits.textContent = `+ ${buy.creditCosts.map(({ itemHrid, count: n }) => creditText(itemHrid, n, true)).join(', ')}`;
                    credits.title = buy.creditCosts
                        .map(({ itemHrid, count: n }) => creditText(itemHrid, n, false))
                        .join(', ');
                    row.appendChild(credits);
                }

                if (entry.conversions.length > 0 || entry.market.length > 0 || entry.unknown.length > 0) {
                    const note = document.createElement('span');
                    note.className = 'mwi-shrine-next-buy-convert';
                    note.style.cssText =
                        'flex:1 1 100%; min-width:0; white-space:normal; overflow-wrap:anywhere; font-size:10px;';
                    const noteParts = [];
                    const titles = [];
                    if (entry.conversions.length > 0) {
                        const covered = entry.conversions
                            .map(({ itemHrid, gap }) => creditText(itemHrid, gap, true))
                            .join(', ');
                        noteParts.push(`convert ${entry.conversionTokens.toLocaleString()} tok → ${covered}`);
                        for (const { itemHrid, rate, decision } of entry.conversions) {
                            const described = describeRate(rate);
                            if (described) titles.push(described.title);
                            const why = noMarket ? '' : describeDecision(creditLabel(itemHrid, true), decision);
                            if (why) titles.push(why);
                        }
                    }
                    if (entry.market.length > 0) {
                        const covered = entry.market
                            .map(({ itemHrid, gap }) => creditText(itemHrid, gap, true))
                            .join(', ');
                        noteParts.push(
                            noMarket
                                ? `gather or get → ${covered}`
                                : `buy ≈${formatKMB(entry.marketGold)} gold of mats → ${covered}`
                        );
                        for (const { itemHrid, decision } of noMarket ? [] : entry.market) {
                            const why = noMarket ? '' : describeDecision(creditLabel(itemHrid, true), decision);
                            if (why) titles.push(why);
                        }
                    }
                    if (entry.unknown.length > 0) {
                        noteParts.push(
                            `${entry.unknown.map(({ itemHrid }) => creditLabel(itemHrid, true)).join(', ')}: ${NO_RATE_NOTE} — select Guild Token in this exchange once to record it`
                        );
                        titles.push(NO_RATE_TITLE);
                    }
                    note.textContent = noteParts.join(' · ');
                    note.title = titles.join(' ');
                    note.style.color = entry.unknown.length > 0 ? GAME_COLORS.textDim : GAME_COLORS.heading;
                    row.appendChild(note);
                }

                suggestBody.appendChild(row);
            });

            const walk = document.createElement('div');
            walk.className = 'mwi-shrine-spend-all';
            walk.style.cssText = `margin-top:5px; padding-top:4px; border-top:1px solid rgba(255,255,255,0.1); font-size:11px; color:${GAME_COLORS.textDim}; white-space:normal; overflow-wrap:anywhere;`;
            const converted =
                plan.conversionSpent > 0
                    ? `, ${plan.conversionSpent.toLocaleString()} of them converted into credits`
                    : '';
            // The gold half of the same walk. Named separately because it is a
            // different pocket: the token figure is what the balance covers, this
            // is what the marketplace charges on top.
            const bought =
                plan.marketSpent > 0 && !noMarket ? ` plus ≈${formatKMB(plan.marketSpent)} gold of mats` : '';
            walk.textContent =
                plan.count === 0
                    ? `Nothing on this list is affordable with ${balance.toLocaleString()} tokens`
                    : `Spending everything now: ${plan.count} of ${plan.rows.length} next levels for ${plan.spent.toLocaleString()} tokens${converted}${bought}`;
            suggestBody.appendChild(walk);

            renderNextBuyFlow(plan.owedCredits, plan.owedTokenCredits, itemDetailMap, inventory, suggestBody);
        }

        /**
         * The step after the suggestions: buy the credits these buys are short
         * of, then exchange them.
         *
         * Scoped to the affordable (✓) set, because that is the list the player
         * can act on this minute — the rest of the list is a wish, and a
         * marketplace tab for a level no amount of shopping unlocks is noise.
         * The credits it covers are the ones the ✓ walk found short after the
         * inventory was netted off and the earlier buys had taken their share.
         *
         * Scoped, too, to the colors the recommendation actually sends to the
         * marketplace. A color the guild shop supplies more cheaply has no
         * materials to go and buy — it has an exchange to make — so it is listed
         * as one instead of turned into a shopping trip that costs more than the
         * tokens it saves.
         *
         * Three parts, all from the same decision so they cannot disagree: the
         * marketplace hand-off for the raw materials
         * ({@link creditShortfallMaterials}, inventory netted off), the exchange
         * that follows it ({@link creditConversionPlan}, whole trades), and the
         * token exchanges for the colors that went the other way
         * ({@link tokenConversionPlan}). The last two are guidance, not navigation
         * — this modal *is* the exchange, so there is nowhere to send the player.
         *
         * @param {Object<string, number>} owedCredits - creditHrid → credits the ✓ set buys on the market
         * @param {Object<string, number>} owedTokenCredits - creditHrid → credits it converts with tokens
         * @param {Object} itemDetailMap - The game's items
         * @param {Array<Object>} inventory - The character's items
         * @returns {void}
         */
        function renderNextBuyFlow(owedCredits, owedTokenCredits, itemDetailMap, inventory, host) {
            const topConversions = buildTopConversions(itemDetailMap, 1);
            const held = noMarket ? heldExchanges(owedCredits, itemDetailMap, inventory) : null;
            const mats = held ? [] : creditShortfallMaterials(owedCredits, topConversions, inventory);
            const steps = held ? held.steps : creditConversionPlan(owedCredits, topConversions, itemDetailMap);
            const tokenSteps = tokenConversionPlan(owedTokenCredits, itemDetailMap);
            const toGather = held && Object.keys(held.owed).length > 0;
            if (mats.length === 0 && steps.length === 0 && tokenSteps.length === 0 && !toGather) return;

            const flow = document.createElement('div');
            flow.className = 'mwi-shrine-next-buy-flow';
            flow.style.cssText = 'margin-top:6px;';
            if (held) appendGatherLine(flow, held.owed, itemDetailMap);

            if (mats.length > 0) {
                const button = document.createElement('button');
                button.className = 'mwi-shrine-next-buy-mats-btn';
                button.style.cssText = `
                    width:100%; box-sizing:border-box; padding:6px 10px;
                    ${gameButtonCss()} font-size:11px;
                `;
                button.textContent = 'Missing Mats Marketplace';
                button.title = 'The raw materials the affordable buys above are short of, at the cheapest conversion';
                button.addEventListener('mouseenter', () => {
                    button.style.background = BUTTON_LOOK.primary.hover;
                });
                button.addEventListener('mouseleave', () => {
                    button.style.background = BUTTON_LOOK.primary.rest;
                });
                button.addEventListener('click', () => openShoppingList(mats, { heading: 'Next buys' }));
                flow.appendChild(button);
            }

            if (steps.length > 0 || tokenSteps.length > 0) {
                const title = document.createElement('div');
                title.style.cssText = `margin-top:5px; font-size:10px; color:${GAME_COLORS.textDim};`;
                title.textContent = noMarket ? 'convert:' : 'then convert:';
                flow.appendChild(title);

                for (const step of tokenSteps) {
                    const described = describeRate(step.rate);
                    const line = document.createElement('div');
                    line.className = 'mwi-shrine-token-convert-step';
                    line.dataset.creditHrid = step.creditItemHrid;
                    line.style.cssText = `font-size:10px; color:${GAME_COLORS.heading}; white-space:normal; overflow-wrap:anywhere; padding:1px 0;`;
                    line.textContent = `convert ${step.tokens.toLocaleString()} tok → ${step.credits.toLocaleString()} ${shortCreditName(step.creditName)}`;
                    line.title = [
                        `${step.tokens.toLocaleString()} guild tokens exchange here for ${step.credits.toLocaleString()} ${step.creditName} — the ${step.owed.toLocaleString()} still owed, rounded up to whole exchanges.${noMarket ? '' : ' Cheaper than buying its materials.'}`,
                        described?.title,
                    ]
                        .filter(Boolean)
                        .join(' ');
                    flow.appendChild(line);
                }

                for (const step of steps) {
                    const line = document.createElement('div');
                    line.className = 'mwi-shrine-convert-step';
                    line.dataset.creditHrid = step.creditItemHrid;
                    line.style.cssText = `font-size:10px; color:${GAME_COLORS.heading}; white-space:normal; overflow-wrap:anywhere; padding:1px 0;`;
                    line.textContent = `convert ${step.itemCount.toLocaleString()}× ${step.itemName} → ${step.creditCount.toLocaleString()} ${shortCreditName(step.creditName)}`;
                    line.title = exchangeTitle(step);
                    flow.appendChild(line);
                }
            }

            host.appendChild(flow);
        }

        /**
         * Put the saved plan back into the inputs.
         *
         * Two things are pruned rather than restored, so the record does not
         * accumulate cruft as levels rise: a target at or below the buff's
         * current level (already met — a no-op), and a target above what the
         * input now accepts is clamped to the cap (the shrine may have been
         * upgraded, or its `levelCosts` table changed, since the plan was made).
         */
        const restorePlan = () => {
            const plan = planState();
            const targets = plan.targets;
            let pruned = false;
            for (const { buffHrid, currentLevel, capLevel, inputEl } of planInputs) {
                const saved = Number(targets[buffHrid]);
                if (!Number.isFinite(saved)) continue;
                if (saved <= currentLevel) {
                    delete targets[buffHrid];
                    pruned = true;
                    continue;
                }
                const clamped = Math.min(saved, capLevel);
                inputEl.value = String(clamped);
                if (clamped !== saved) {
                    targets[buffHrid] = clamped;
                    pruned = true;
                }
            }
            applyCollapsed(plan.collapsed !== false);
            recalculate();
            if (pruned) this._savePlanSoon();
        };

        restorePlan();
        renderSuggestions();

        // A modal opened before the record's initial read landed shows the
        // defaults; when the read finishes, the inputs it belongs in are filled.
        //
        // Both halves, like the spend-mode buttons and the token covers: the
        // plan carries the spend mode and the per-color covers, and
        // `restorePlan` only redraws the still-needed box. Redrawing that alone
        // left the suggestions still routing a color the box above them had
        // just been told to settle the other way.
        if (!shrinePlanRecord.isLoaded()) {
            (async () => {
                const readable = await shrinePlanRecord.load();
                if (!readable || !wrapper.isConnected) return;
                restorePlan();
                renderSuggestions();
            })();
        }

        if (host) {
            host.appendChild(wrapper);
        } else {
            // Insert after the advisor (or after the ranking table if no advisor)
            const advisorEl = modalEl.querySelector('.mwi-exchange-advisor');
            const rankingEl = modalEl.querySelector(`.${CSS_CLASS}`);
            const insertAfter = advisorEl || rankingEl;
            insertAfter?.insertAdjacentElement('afterend', wrapper);
        }
        // Drawn before the wrapper was in the document; now it is, the walker can keep it
        this._walker.rerender();

        if (typing) {
            const again = planInputs.find((p) => p.buffHrid === typing.buffHrid)?.inputEl;
            if (again && wrapper.isConnected) {
                // Not through restorePlan: a half-typed value is not a plan yet (an emptied box is not a target)
                if (again.value !== typing.value) {
                    again.value = typing.value;
                    recalculate();
                }
                again.focus();
                restoreCaret(again, typing);
            }
        }

        // Both halves are redrawn together, because both are drawn from the
        // inventory: the still-needed box (owed rows, shopping list, conversion
        // steps) and the suggestions (token balance, ✓ walk, its own flow)
        this._armPlannerObservers(
            wrapper,
            () => {
                recalculate();
                renderSuggestions();
            },
            () => this._renderShrinePlanner(modalEl, { host }),
            slot
        );
    }

    /**
     * A Max button beside the exchange's "You give" input.
     *
     * The game caps the give amount at what is held, but typing the figure in
     * means reading it off the label and getting the multiple right. The button
     * fills in the largest amount the held stock covers, floored to a whole
     * number of exchanges so the game accepts it as-is.
     *
     * @param {Element} modalEl - The exchange modal
     * @param {Element|null} giveInput - The "You give" input
     * @param {Array<Object>} rows - Conversion rows from the table render
     * @param {{selectedItemHrid: string|null, selectedItemName: string|null}} selected - The chosen item
     * @private
     */
    _injectExchangeMaxButton(modalEl, giveInput, rows, { selectedItemHrid, selectedItemName }) {
        const old = [...modalEl.querySelectorAll('.mwi-exchange-max')];
        const clearOld = () => old.forEach((el) => el.remove());
        if (!giveInput) return clearOld();

        const row = selectedItemHrid
            ? rows.find((r) => r.hrid === selectedItemHrid)
            : rows.find((r) => r.name === selectedItemName);
        if (!row?.hrid) return clearOld();

        const held = heldInInventory(dataManager.getInventory?.() || [], row.hrid);
        const per = Math.max(1, row.itemCount || 1);
        const max = Math.floor(held / per) * per;
        if (max <= 0) return clearOld();

        // An unchanged button stays: pressing it takes the focus off the amount box, which redraws the advice, and a
        // button replaced between mouse-down and mouse-up never gets its click
        const title = `Give ${formatWithSeparator(max)} — everything held, in whole exchanges of ${per}.`;
        if (old.length === 1 && old[0].title === title && old[0].previousElementSibling === giveInput) return;
        clearOld();

        const button = document.createElement('button');
        button.className = 'mwi-exchange-max';
        button.textContent = 'Max';
        button.title = title;
        button.style.cssText =
            'margin-left:6px; padding:2px 8px; border-radius:4px; font-size:11px; cursor:pointer; ' +
            'background:rgba(255,255,255,0.08); border:1px solid rgba(255,255,255,0.2); color:#e8ecf5; ' +
            'vertical-align:middle;';
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            setReactInputValue(giveInput, String(max));
        });
        giveInput.insertAdjacentElement('afterend', button);
    }

    _renderExchangeAdvisor(modalEl, creditHrid, rows) {
        modalEl.querySelectorAll('.mwi-exchange-advisor').forEach((el) => el.remove());

        // The source item is inside ItemSelector_itemContainer. Its identity comes from
        // the icon's <use> sprite reference (locale independent); the SVG's aria-label
        // is the translated display name and only backs it up.
        const selectorContainer = modalEl.querySelector('[class*="ItemSelector_itemContainer"]');
        const selectedItemHrid = itemHridFromIcon(selectorContainer, dataManager.getInitClientData()?.itemDetailMap);
        const selectedEnhancementLevel = pickerTileEnhancementLevel(selectorContainer);
        const itemSvg = selectorContainer?.querySelector('svg[aria-label]');
        const selectedItemName = itemSvg?.getAttribute('aria-label') || null;

        // The "You give" field holds a raw item count, not a count of whole
        // exchanges — confirmed by the Max button, which fills it with
        // `held` floored to a multiple of `itemCount` rather than with a
        // batch number. Both input types: the marketplace's inputs moved to
        // type="text" in a game update, and this dialog may follow.
        const quantityInput = modalEl.querySelector('input[type="number"], input[type="text"]');
        // The box takes the game's short forms ("10K") while it is being typed in
        const rawQuantity = Math.max(1, Math.floor(parseItemCount(quantityInput?.value, 1)) || 1);

        this._injectExchangeMaxButton(modalEl, quantityInput, rows, { selectedItemHrid, selectedItemName });

        // Find best and selected rows (rows are pre-built from _render)
        const validRows = rows.filter((r) => r.sellGPC !== null || r.buyGPC !== null);
        if (validRows.length === 0) return;

        // The advice says to go and buy the best row, so it has to be one somebody is selling
        const bestRow = validRows.filter((r) => r.sellQuoted).sort((a, b) => a.sellGPC - b.sellGPC)[0] || null;

        const advisor = document.createElement('div');
        advisor.className = 'mwi-exchange-advisor';
        advisor.style.cssText = `
            margin-top:8px; padding:8px 10px; border-radius:6px; font-size:12px;
            border:1px solid rgba(255,255,255,0.1); background:rgba(0,0,0,0.2);
        `;

        if (!selectedItemHrid && !selectedItemName) {
            // No item selected yet
            advisor.innerHTML = `<div style="color:#6b7280; text-align:center;">Select an item to see exchange advice</div>`;
            modalEl.querySelector(`.${CSS_CLASS}`)?.insertAdjacentElement('afterend', advisor);
            return;
        }

        const selectedRow = selectedItemHrid
            ? validRows.find((r) => r.hrid === selectedItemHrid)
            : validRows.find((r) => r.name === selectedItemName);

        if (!selectedRow) {
            // No conversion for this credit type, or one whose item has no price at all
            const details = dataManager.getInitClientData()?.itemDetailMap || {};
            const item = selectedItemHrid
                ? details[selectedItemHrid]
                : Object.values(details).find((detail) => detail?.name === selectedItemName);
            const converts = (item?.guildCreditConversions || []).some((c) => c.creditItemHrid === creditHrid);
            advisor.innerHTML = `<div style="color:#6b7280; text-align:center;">${
                converts ? 'Selected item has no price to compare' : 'Selected item has no conversion for this credit'
            }</div>`;
            modalEl.querySelector(`.${CSS_CLASS}`)?.insertAdjacentElement('afterend', advisor);
            return;
        }

        if (selectedRow === bestRow && selectedEnhancementLevel === 0) {
            advisor.style.borderColor = 'rgba(74,222,128,0.4)';
            advisor.innerHTML = `<div style="color:#4ade80; font-weight:600; text-align:center;">✓ Optimal choice for this credit type</div>`;
            modalEl.querySelector(`.${CSS_CLASS}`)?.insertAdjacentElement('afterend', advisor);
            return;
        }

        // Calculate sell → rebuy scenario
        // A selected enhanced copy is a distinct marketplace quote. Missing
        // data at that level must stay unknown instead of inheriting the base
        // item's bid.
        // Nor is the game's value for an item nobody bids on: it cannot be sold at that.
        const sellQuote = getItemPriceInfo(selectedRow.hrid, {
            mode: 'bid',
            enhancementLevel: selectedEnhancementLevel,
        });
        const sellPrice = sellQuote.estimated ? null : sellQuote.price;
        // The exchange only ever redeems whole conversions — a typed quantity
        // that is not a multiple of `itemCount` still floors to the last one
        // the game would actually honour.
        const perExchange = Math.max(1, selectedRow.itemCount || 1);
        const exchanges = Math.floor(rawQuantity / perExchange);
        const directCredits = exchanges * selectedRow.creditCount;
        // What the exchange would take; the rest stays in the inventory, so selling it is no part of the comparison
        const quantity = exchanges * perExchange;

        if (!(sellPrice > 0) || !bestRow) {
            const best = bestRow ? `Best: <b style="color:#e0e0e0;">${bestRow.name}</b> — ` : '';
            advisor.innerHTML = `<div style="color:#6b7280; text-align:center;">${best}no price data for comparison</div>`;
            modalEl.querySelector(`.${CSS_CLASS}`)?.insertAdjacentElement('afterend', advisor);
            return;
        }

        if (quantity === 0) {
            advisor.innerHTML = `<div style="color:#6b7280; text-align:center;">One exchange takes ${formatWithSeparator(perExchange)} ${selectedRow.name}</div>`;
            modalEl.querySelector(`.${CSS_CLASS}`)?.insertAdjacentElement('afterend', advisor);
            return;
        }

        // Both legs are batch-sized, so both are walked against the book rather
        // than multiplied by the top of it: the Max button fills this field with
        // everything held, and a thousand units quoted at the best bid is a
        // number the book cannot honour. Where no book has been seen the top of
        // book is still all there is — the figures then say so. A custom price is the
        // player's own statement of what a leg trades at, as in the table above, so it
        // is used as it stands.
        const sellCustom = sellQuote.source === 'custom';
        const sale = sellCustom
            ? {
                  net: quantity * floorPriceAfterTax(sellPrice, MARKET_TAX),
                  filled: quantity,
                  quantity,
                  source: 'custom',
              }
            : quoteSaleAgainstBook(selectedRow.hrid, quantity, sellPrice, selectedEnhancementLevel);
        const net = sale.net;

        // How many batches of the best item can we buy with net proceeds?
        const bestBatchCost = bestRow.itemCount * bestRow.sellPrice;
        const purchase = bestRow.sellCustom
            ? { units: null, exhausted: false, source: 'custom' }
            : quotePurchaseAgainstBook(bestRow.hrid, net, bestRow.sellPrice);
        const bestBatches = Math.floor(
            purchase.units === null ? net / bestBatchCost : purchase.units / Math.max(1, bestRow.itemCount || 1)
        );
        const bestCredits = bestBatches * bestRow.creditCount;
        const creditDiff = bestCredits - directCredits;
        // A leg the book could not answer in full makes the comparison a bound,
        // not a quote. The rows are still shown — they are what the visible book
        // says — but the verdict line refuses to rank on them.
        const bookNote = describeBookShortfall(sale, purchase, selectedRow, bestRow, quantity);

        const diffColor = creditDiff > 0 ? '#4ade80' : '#ff6b6b';
        const diffSign = creditDiff > 0 ? '+' : '';
        const diffLabel = creditDiff > 0 ? '↑ better' : '↓ worse';

        advisor.style.borderColor = bookNote
            ? 'rgba(255,255,255,0.15)'
            : creditDiff > 0
              ? 'rgba(74,222,128,0.3)'
              : 'rgba(255,107,107,0.3)';
        const customFor = [sellCustom && selectedRow, bestRow.sellCustom && bestRow].filter(Boolean);
        const depth = sale.source === 'top' || purchase.source === 'top' ? ', top of book' : ', order book depth';
        // With one leg on a custom price, the other still says what it was read from
        const priced = customFor.length
            ? `, your custom price for ${customFor.map((row) => row.name).join(' and ')}` +
              (customFor.length === 1 ? `${depth} for the other` : '')
            : depth;
        advisor.innerHTML = `
            <div style="color:#9ca3af; margin-bottom:6px; font-size:11px;">Sell → rebuy best item (${Math.round(MARKET_TAX * 100)}% tax)${priced}</div>
            <div style="display:flex; justify-content:space-between; margin-bottom:3px;">
                <span style="color:#aaa;">Direct exchange</span>
                <span style="color:#e0e0e0; font-weight:600;">${directCredits.toLocaleString()} credits</span>
            </div>
            <div style="display:flex; justify-content:space-between; margin-bottom:3px;">
                <span style="color:#aaa;">Sell proceeds (after tax)</span>
                <span style="color:#e0e0e0;">${formatKMB(net)}</span>
            </div>
            <div style="display:flex; justify-content:space-between; margin-bottom:6px;">
                <span style="color:#aaa;">Buy <b style="color:#e0e0e0;">${bestRow.name}</b> → credits</span>
                <span style="color:#e0e0e0; font-weight:600;">${bestCredits.toLocaleString()} credits</span>
            </div>
            <div style="display:flex; justify-content:space-between; border-top:1px solid rgba(255,255,255,0.1); padding-top:6px;">
                <span style="color:#aaa;">Difference</span>
                ${
                    bookNote
                        ? `<span style="color:#9ca3af; font-weight:600;">not comparable</span>`
                        : `<span style="color:${diffColor}; font-weight:700;">${diffSign}${creditDiff.toLocaleString()} credits ${diffLabel}</span>`
                }
            </div>
            ${bookNote ? `<div style="color:#9ca3af; font-size:11px; margin-top:6px;">${bookNote}</div>` : ''}
        `;

        modalEl.querySelector(`.${CSS_CLASS}`)?.insertAdjacentElement('afterend', advisor);
    }

    _renderTrialSignup(modalEl) {
        modalEl.querySelectorAll('.mwi-trial-copy-btn').forEach((el) => el.remove());

        const memberList = modalEl.querySelector('[class*="GuildPanel_memberList"]');
        if (!memberList) return;

        const buttonsContainer = modalEl.querySelector('[class*="GuildPanel_buttonsContainer"]');
        if (!buttonsContainer) return;

        const copyBtn = document.createElement('button');
        copyBtn.className = 'mwi-trial-copy-btn';
        copyBtn.style.cssText = `
            width:100%; padding:8px 12px; margin-bottom:6px;
            background:linear-gradient(180deg,rgba(91,141,239,0.2) 0%,rgba(91,141,239,0.1) 100%);
            color:#fff; border:1px solid rgba(91,141,239,0.4); border-radius:6px;
            cursor:pointer; font-size:12px; font-weight:600;
        `;
        copyBtn.textContent = 'Copy List';
        copyBtn.addEventListener('mouseenter', () => {
            copyBtn.style.background = 'linear-gradient(180deg,rgba(91,141,239,0.35) 0%,rgba(91,141,239,0.25) 100%)';
        });
        copyBtn.addEventListener('mouseleave', () => {
            copyBtn.style.background = 'linear-gradient(180deg,rgba(91,141,239,0.2) 0%,rgba(91,141,239,0.1) 100%)';
        });
        copyBtn.addEventListener('click', () => {
            const names = Array.from(memberList.querySelectorAll('[class*="GuildPanel_memberName"]'))
                .map((el) => el.textContent.trim())
                .filter(Boolean)
                .join('\n');
            if (!names) return;
            navigator.clipboard.writeText(names).then(() => {
                copyBtn.textContent = 'Copied!';
                setTimeout(() => {
                    copyBtn.textContent = 'Copy List';
                }, 1500);
            });
        });

        buttonsContainer.insertAdjacentElement('beforebegin', copyBtn);
    }

    /**
     * A cheap signature of everything `_renderShrine` computes from: the costs
     * the modal is currently stating, and the holdings those costs are measured
     * against.
     *
     * Used as the loop guard for the re-render triggers. Only the item hrids the
     * last render actually depended on are read — the required materials and the
     * conversion items behind the credit rows — so an unrelated inventory change
     * is not mistaken for a reason to redraw.
     *
     * @param {Element} modalEl - The shrine modal content
     * @returns {string|null} The signature, or null when the modal has no cost area
     * @private
     */
    _shrineSignatureOf(modalEl) {
        const requirements = modalEl.querySelector?.('[class*="GuildPanel_itemRequirements"]');
        if (!requirements) return null;

        const containers = Array.from(requirements.querySelectorAll('[class*="Item_itemContainer"]'));
        const counts = Array.from(requirements.querySelectorAll('[class*="GuildPanel_inputCount"]'));
        const costs = containers
            .map((container, i) => {
                const use = container.querySelector('use');
                const sprite = (use?.getAttribute('href') || use?.getAttribute('xlink:href'))?.split('#')[1] || '?';
                return `${sprite}:${(counts[i]?.textContent || '').trim()}`;
            })
            .join('|');

        const watched = this._shrineWatchedHrids;
        if (!watched?.size) return `${costs}#`;

        const owned = new Map();
        for (const inv of dataManager.getInventory() || []) {
            if (inv.itemLocationHrid !== '/item_locations/inventory') continue;
            if (!watched.has(inv.itemHrid)) continue;
            owned.set(inv.itemHrid, (owned.get(inv.itemHrid) || 0) + (inv.count || 0));
        }
        const holdings = [...watched]
            .sort()
            .map((hrid) => `${hrid}:${owned.get(hrid) || 0}`)
            .join('|');
        return `${costs}#${holdings}`;
    }

    /**
     * Re-render the shrine block, but only when its inputs actually moved.
     *
     * The observers below watch the very modal this feature injects into, so an
     * unguarded re-render would feed itself. The signature comparison is what
     * makes the loop impossible: a redraw that changes no cost and no holding
     * produces the same signature and stops here.
     *
     * @param {Element} modalEl - The shrine modal content
     * @private
     */
    _renderShrineIfChanged(modalEl) {
        if (!modalEl?.isConnected) {
            this._disconnectShrineObservers();
            return;
        }
        const signature = this._shrineSignatureOf(modalEl);
        if (signature !== null && signature === this._shrineSignature) return;
        this._renderShrine(modalEl);
    }

    /** Coalesce a burst of mutations into one re-render, as the advisor does */
    _scheduleShrineRerender(modalEl) {
        if (this._shrineTimer) clearTimeout(this._shrineTimer);
        this._shrineTimer = setTimeout(() => {
            this._shrineTimer = null;
            this._renderShrineIfChanged(modalEl);
        }, SHRINE_RERENDER_DEBOUNCE_MS);
    }

    /**
     * Keep the injected block current for as long as the modal is open.
     *
     * Two things move under it. The game rewrites the requirement rows in place
     * after an upgrade — the next level's costs, which the first render knew
     * nothing about — and the upgrade's own deduction lands separately as an
     * `items_updated`. Watching only one of them is what left the maintainer
     * looking at a red "144K / 156K Blue Guild Credit" with no Missing Mats
     * button under it: the block had been computed while the holdings were still
     * enough, and nothing recomputed it.
     *
     * One set of observers at a time, released with the feature — the exchange
     * advisor's rule, for the same reason (a modal opened a few times used to
     * leave each one's observer behind).
     *
     * @param {Element} modalEl - The shrine modal content
     * @private
     */
    _armShrineObservers(modalEl) {
        this._disconnectShrineObservers();

        const requirements = modalEl.querySelector('[class*="GuildPanel_itemRequirements"]');
        if (requirements) {
            this._shrineObserver = new MutationObserver(() => this._scheduleShrineRerender(modalEl));
            this._shrineObserver.observe(requirements, {
                subtree: true,
                childList: true,
                characterData: true,
            });
        }

        this._shrineItemsHandler = () => this._scheduleShrineRerender(modalEl);
        dataManager.on('items_updated', this._shrineItemsHandler);
    }

    /** Release the shrine block's re-render triggers and any pending redraw */
    _disconnectShrineObservers() {
        this._shrineObserver?.disconnect();
        this._shrineObserver = null;
        if (this._shrineTimer) {
            clearTimeout(this._shrineTimer);
            this._shrineTimer = null;
        }
        if (this._shrineItemsHandler) {
            dataManager.off('items_updated', this._shrineItemsHandler);
            this._shrineItemsHandler = null;
        }
    }

    _renderShrine(modalEl) {
        if (!config.getSetting('guildCreditValue', true)) return;

        this._shrineModal = modalEl;

        // Any previously armed triggers belong to the render being replaced; the
        // fresh ones go on at the end, once there is something to keep current.
        this._disconnectShrineObservers();
        this._shrineWatchedHrids = null;
        this._shrineSignature = null;

        modalEl.querySelectorAll('.mwi-shrine-cost').forEach((el) => el.remove());

        const requirements = modalEl.querySelector('[class*="GuildPanel_itemRequirements"]');
        if (!requirements) return;

        const upgradeBtn = modalEl.querySelector('button');
        if (!upgradeBtn) return;

        const gameData = dataManager.getInitClientData();
        if (!gameData) return;

        const topConversions = buildTopConversions(gameData.itemDetailMap, 3);
        // The cheapest to bid for are often not among the three cheapest to buy outright
        const topByBid = buildTopConversions(gameData.itemDetailMap, 3, 'bidGPC');
        // Still need cheapest sell/buy for the credit row's own cost columns
        const { sell: cheapestSell, buy: cheapestBuy } = buildCheapestPerCredit(gameData.itemDetailMap);

        const itemContainers = Array.from(requirements.querySelectorAll('[class*="Item_itemContainer"]'));
        const inputCounts = Array.from(requirements.querySelectorAll('[class*="GuildPanel_inputCount"]'));
        if (itemContainers.length === 0) return;

        const inventory = dataManager.getInventory();
        const rows = [];
        let totalSell = 0;
        let totalBuy = 0;
        let allSellPriced = true;
        let allBuyPriced = true;
        // Guild tokens have no market price, so a token still owed is left out of the totals. That is marked
        // apart from an unpriced item: the total is short by the tokens, not by a missing quote
        let tokensLeftOut = false;

        itemContainers.forEach((container, i) => {
            const use = container.querySelector('use');
            const spriteId = (use?.getAttribute('href') || use?.getAttribute('xlink:href'))?.split('#')[1];
            if (!spriteId) return;

            const itemHrid = `/items/${spriteId}`;
            // "/ 240K": the game shortens a cost from 100,000 up. Every such cost is a whole thousand, so it is exact
            const required = parseItemCount((inputCounts[i]?.textContent || '').split('/').pop().trim(), 0);
            const owned = inventory
                .filter((inv) => inv.itemHrid === itemHrid && inv.itemLocationHrid === '/item_locations/inventory')
                .reduce((sum, inv) => sum + (inv.count || 0), 0);
            const effectiveRequired = Math.max(0, required - owned);
            const itemName = gameData.itemDetailMap?.[itemHrid]?.name || spriteId.replace(/_/g, ' ');
            const isToken = itemHrid.includes('guild_token');
            const isCredit = itemHrid.includes('guild_credit');

            // A credit has no listing of its own; a value-map figure for one is not a price (see quotedPrice)
            const priceOf = isCredit ? quotedPrice : getItemPrice;
            let sellEach = priceOf(itemHrid, { mode: 'ask', side: 'buy' });
            let buyEach = priceOf(itemHrid, { mode: 'bid', side: 'buy' });

            if (isCredit) {
                if (!sellEach || sellEach <= 0) sellEach = cheapestSell[itemHrid] || null;
                if (!buyEach || buyEach <= 0) buyEach = cheapestBuy[itemHrid] || null;
            }

            let sellSub = sellEach && effectiveRequired ? sellEach * effectiveRequired : null;
            let buySub = buyEach && effectiveRequired ? buyEach * effectiveRequired : null;

            if (isCredit && effectiveRequired > 0) {
                const askTop = (topConversions[itemHrid] || [])[0];
                const bidTop = (topByBid[itemHrid] || [])[0];
                sellSub = askTop?.askPrice
                    ? Math.ceil(effectiveRequired / askTop.creditCount) * askTop.itemCount * askTop.askPrice
                    : null;
                buySub = bidTop?.bidPrice
                    ? Math.ceil(effectiveRequired / bidTop.creditCount) * bidTop.itemCount * bidTop.bidPrice
                    : null;
            }

            if (sellSub !== null) totalSell += sellSub;
            else if (isToken && effectiveRequired > 0) tokensLeftOut = true;
            else if (effectiveRequired > 0) allSellPriced = false;

            if (buySub !== null) totalBuy += buySub;
            else if (isToken && effectiveRequired > 0) tokensLeftOut = true;
            else if (effectiveRequired > 0) allBuyPriced = false;

            rows.push({
                itemHrid,
                itemName,
                required,
                effectiveRequired,
                owned,
                sellEach,
                buyEach,
                sellSub,
                buySub,
                isCredit,
                creditHrid: isCredit ? itemHrid : null,
            });
        });

        if (rows.length === 0) return;

        let sortKey = 'ask';

        const buildTbody = () => {
            const tbody = document.createElement('tbody');
            rows.forEach((row) => {
                const tr = document.createElement('tr');
                tr.style.cssText = 'border-bottom:1px solid rgba(255,255,255,0.05); color:#e0e0e0;';
                tr.innerHTML = `
                    <td style="padding:4px 6px; text-align:left;">${row.itemName}</td>
                    <td style="padding:4px 6px; text-align:right; color:#9ca3af;">${row.effectiveRequired.toLocaleString()}${row.owned > 0 ? ` <span style="color:#6b7280;font-size:10px;">(own ${row.owned.toLocaleString()})</span>` : ''}</td>
                    <td style="padding:4px 6px; text-align:right; color:#9ca3af;">${row.sellEach ? formatKMB(row.sellEach) : '–'}</td>
                    <td style="padding:4px 6px; text-align:right; color:#9ca3af;">${row.buyEach ? formatKMB(row.buyEach) : '–'}</td>
                    <td style="padding:4px 6px; text-align:right;">${row.sellSub ? formatKMB(row.sellSub) : '–'}</td>
                    <td style="padding:4px 6px; text-align:right; color:#9ca3af;">${row.buySub ? formatKMB(row.buySub) : '–'}</td>
                `;
                tbody.appendChild(tr);

                if (row.isCredit && row.creditHrid) {
                    const options = (sortKey === 'bid' ? topByBid : topConversions)[row.creditHrid] || [];
                    options.forEach((opt, idx) => {
                        const qtyNeeded = Math.ceil(row.effectiveRequired / opt.creditCount) * opt.itemCount;
                        const askTotal = opt.askPrice ? opt.askPrice * qtyNeeded : null;
                        const bidTotal = opt.bidPrice ? opt.bidPrice * qtyNeeded : null;
                        const isTop = idx === 0;
                        const nameColor = isTop ? '#4ade80' : '#9ca3af';
                        const rankPrefix = `↳ #${idx + 1}`;
                        const subTr = document.createElement('tr');
                        subTr.style.cssText = `border-bottom:1px solid rgba(255,255,255,0.03); font-size:11px;`;
                        const askStyle = `color:${sortKey === 'bid' ? '#6b7280' : isTop ? '#4ade80' : '#9ca3af'}; font-weight:${sortKey === 'ask' && isTop ? '600' : '400'};`;
                        const bidStyle = `color:${sortKey === 'ask' ? '#6b7280' : isTop ? '#4ade80' : '#9ca3af'}; font-weight:${sortKey === 'bid' && isTop ? '600' : '400'};`;
                        subTr.innerHTML = `
                            <td style="padding:2px 6px 2px 16px; text-align:left; color:${nameColor};">${rankPrefix} ${opt.name}</td>
                            <td style="padding:2px 6px; text-align:right; color:${nameColor};">${qtyNeeded.toLocaleString()}</td>
                            <td style="padding:2px 6px; text-align:right; color:#6b7280;">${opt.askPrice ? formatKMB(opt.askPrice) : '–'}</td>
                            <td style="padding:2px 6px; text-align:right; color:#6b7280;">${opt.bidPrice ? formatKMB(opt.bidPrice) : '–'}</td>
                            <td style="padding:2px 6px; text-align:right; ${askStyle}">${askTotal ? formatKMB(askTotal) : '–'}</td>
                            <td style="padding:2px 6px; text-align:right; ${bidStyle}">${bidTotal ? formatKMB(bidTotal) : '–'}</td>
                        `;
                        tbody.appendChild(subTr);
                    });
                }
            });

            const totalRow = document.createElement('tr');
            totalRow.style.cssText = 'border-top:1px solid rgba(255,255,255,0.2); color:#4ade80; font-weight:700;';
            totalRow.innerHTML = `
                <td style="padding:5px 6px;" colspan="4">Total</td>
                <td style="padding:5px 6px; text-align:right;">${totalSell > 0 ? formatKMB(totalSell) : '–'}${!allSellPriced ? '*' : ''}${tokensLeftOut ? '†' : ''}</td>
                <td style="padding:5px 6px; text-align:right;">${totalBuy > 0 ? formatKMB(totalBuy) : '–'}${!allBuyPriced ? '*' : ''}${tokensLeftOut ? '†' : ''}</td>
            `;
            tbody.appendChild(totalRow);
            return tbody;
        };

        const wrapper = document.createElement('div');
        wrapper.className = 'mwi-shrine-cost';
        // overflow-x: a six-column table is wider than a phone-width modal; scroll it sideways
        // rather than clip the Bid columns
        wrapper.style.cssText =
            'margin-top:12px; font-size:12px; width:100%; max-width:100%; box-sizing:border-box; overflow-x:auto;';

        const hdr = document.createElement('div');
        hdr.style.cssText = 'font-size:11px; color:#9ca3af; margin-bottom:6px; text-align:center;';
        hdr.textContent = 'Gold cost of upgrade — click to sort';
        wrapper.appendChild(hdr);

        const table = document.createElement('table');
        table.style.cssText = 'width:100%; border-collapse:collapse;';

        const thead = document.createElement('thead');
        const thRow = document.createElement('tr');
        thRow.style.cssText = 'font-size:11px; border-bottom:1px solid rgba(255,255,255,0.1);';

        [
            { text: 'Item', align: 'left' },
            { text: 'Qty', align: 'right' },
            { text: 'Ask ea.', align: 'right' },
            { text: 'Bid ea.', align: 'right' },
        ].forEach(({ text, align }) => {
            const th = document.createElement('th');
            th.style.cssText = `text-align:${align}; padding:3px 6px; font-weight:500; color:#6b7280;`;
            th.textContent = text;
            thRow.appendChild(th);
        });

        const askTh = document.createElement('th');
        askTh.textContent = 'Ask cost';
        const bidTh = document.createElement('th');
        bidTh.textContent = 'Bid cost';
        thRow.appendChild(askTh);
        thRow.appendChild(bidTh);
        thead.appendChild(thRow);
        table.appendChild(thead);

        const updateThStyles = () => {
            const isAsk = sortKey === 'ask';
            const active = 'font-weight:600; color:#e0e0e0; text-decoration:underline;';
            const inactive = 'font-weight:500; color:#6b7280;';
            askTh.style.cssText = `text-align:right; padding:3px 6px; cursor:pointer; ${isAsk ? active : inactive}`;
            bidTh.style.cssText = `text-align:right; padding:3px 6px; cursor:pointer; ${!isAsk ? active : inactive}`;
        };
        updateThStyles();

        let currentTbody = buildTbody();
        table.appendChild(currentTbody);

        const setSort = (key) => {
            sortKey = key;
            updateThStyles();
            const newTbody = buildTbody();
            table.replaceChild(newTbody, currentTbody);
            currentTbody = newTbody;
        };

        askTh.addEventListener('click', () => setSort('ask'));
        bidTh.addEventListener('click', () => setSort('bid'));

        wrapper.appendChild(table);

        if (!allSellPriced || !allBuyPriced) {
            const note = document.createElement('div');
            note.style.cssText = 'font-size:10px; color:#6b7280; margin-top:4px; text-align:center;';
            note.textContent = '* some items have no market price data';
            wrapper.appendChild(note);
        }
        if (tokensLeftOut) {
            const note = document.createElement('div');
            note.className = 'mwi-shrine-cost-tokens-note';
            note.style.cssText = 'font-size:10px; color:#6b7280; margin-top:4px; text-align:center;';
            note.textContent = '† guild tokens still needed are not included (they have no market price)';
            wrapper.appendChild(note);
        }

        // Nothing to buy: what the upgrade needs and what is held, with no gold figure
        if (cannotBuy()) wrapper.replaceChildren(neededTable(rows));

        // Build missing mats list from top-1 conversion per credit row
        // Added up by item first: two credits can share their cheapest item (gold and red both take charms), and
        // each taking the whole held stack off its own share would leave one of them short
        const neededByItem = new Map();
        for (const row of rows) {
            if (!row.isCredit || !row.creditHrid) continue;
            const top = (topConversions[row.creditHrid] || [])[0];
            if (!top?.hrid) continue;
            const qtyNeeded = Math.ceil(row.effectiveRequired / top.creditCount) * top.itemCount;
            const entry = neededByItem.get(top.hrid) || { top, qtyNeeded: 0 };
            entry.qtyNeeded += qtyNeeded;
            neededByItem.set(top.hrid, entry);
        }
        const missingMats = [];
        for (const { top, qtyNeeded } of neededByItem.values()) {
            const have = inventory
                .filter((i) => i.itemHrid === top.hrid && i.itemLocationHrid === '/item_locations/inventory')
                .reduce((sum, i) => sum + (i.count || 0), 0);
            const missing = Math.max(0, qtyNeeded - have);
            if (missing > 0) {
                missingMats.push({
                    itemHrid: top.hrid,
                    itemName: top.name,
                    missing,
                    required: qtyNeeded,
                    isTradeable: true,
                });
            }
        }

        if (missingMats.length > 0 && !cannotBuy()) {
            const missingBtn = document.createElement('button');
            missingBtn.style.cssText = `
                width:100%; padding:8px 12px; margin-top:8px;
                ${gameButtonCss()} font-size:12px;
            `;
            missingBtn.textContent = 'Missing Mats Marketplace';
            missingBtn.addEventListener('mouseenter', () => {
                missingBtn.style.background = BUTTON_LOOK.primary.hover;
            });
            missingBtn.addEventListener('mouseleave', () => {
                missingBtn.style.background = BUTTON_LOOK.primary.rest;
            });
            missingBtn.addEventListener('click', async () => {
                // Captured before the poll below: a character switch mid-poll
                // bumps this in `cleanup()`, and the check right after the poll
                // is what stops the departed character's mats from becoming
                // tabs in the arriving character's marketplace.
                const switchGeneration = this._switchGeneration;

                navigateToMarketplace(missingMats[0].itemHrid, 0);

                // Tear down any previous shrine tab listener before creating new tabs
                if (this._shrineTabCleanup) {
                    this._shrineTabCleanup();
                    this._shrineTabCleanup = null;
                }

                // Wait for the marketplace tablist to render
                let tabsContainer = null;
                let referenceTab = null;
                for (let i = 0; i < 20; i++) {
                    await new Promise((r) => setTimeout(r, 100));
                    tabsContainer = visibleTabsContainer();
                    referenceTab = tabsContainer
                        ? Array.from(tabsContainer.children).find((btn) => btn.textContent.includes('My Listings'))
                        : null;
                    if (referenceTab) break;
                }
                if (!referenceTab) return;
                // The feature was torn down (or re-initialized for a different
                // character) while this poll was running — the mats and the
                // container it just found both belong to a character this
                // click handler is no longer speaking for.
                if (switchGeneration !== this._switchGeneration) return;

                // Allow tabs to wrap and make the scroller visible
                const scroller = tabsContainer.closest('[class*="MuiTabs-scroller"]');
                const muiRoot = scroller?.closest('[class*="MuiTabs-root"]');
                tabsContainer.style.flexWrap = 'wrap';
                if (scroller) scroller.style.overflow = 'visible';
                if (muiRoot) muiRoot.style.height = 'auto';

                // Remove any existing shrine tabs before inserting new ones. Shrine
                // tabs opt out of the shared `data-mwi-custom-tab` cleanup (below)
                // precisely so they survive tab-to-tab navigation, so
                // `removeMaterialTabs({ owner: TAB_OWNER })` never matches any of
                // them — `removeShrineMarketTabs()` is the only sweep that does.
                removeShrineMarketTabs();

                for (const mat of missingMats) {
                    let tabEl = null;
                    const tab = createMaterialTab(mat, referenceTab, (_e, m) => {
                        // Armed for this tab's item. These tabs outlive the
                        // marketplace deliberately (see the opt-out below) and
                        // nothing here clears the arming, so without the item
                        // an armed count went on filling every later buy box.
                        this.autofillManager.setPendingCalculation(
                            () => parseInt(tabEl?.getAttribute('data-missing-quantity') || '0', 10),
                            { itemHrid: m.itemHrid }
                        );
                        navigateToMarketplace(m.itemHrid, 0);
                    });
                    // Opt out of global removeMaterialTabs() cleanup so tabs survive tab-to-tab navigation
                    tab.removeAttribute('data-mwi-custom-tab');
                    tab.setAttribute('data-mwi-shrine-tab', 'true');
                    tab.setAttribute('data-required-quantity', mat.required.toString());
                    tab.setAttribute('data-item-name', mat.itemName);
                    tabEl = tab;
                    insertTabInOrder(tabsContainer, tab, 'material');
                }

                // One click, every shrine tab gone. Shrine tabs opt out of the
                // shared `data-mwi-custom-tab` cleanup entirely (see the
                // `removeAttribute` call above), so `removeMaterialTabs()` could
                // never reach them either way — this control calls
                // `removeShrineMarketTabs()` itself, explicitly.
                const clearAllControl = createClearAllTabsControl(
                    referenceTab,
                    () => {
                        removeShrineMarketTabs();
                        if (this._shrineTabCleanup) {
                            this._shrineTabCleanup();
                            this._shrineTabCleanup = null;
                        }
                        this.autofillManager.clearQuantity();
                        navigateToMarketListingsTab();
                    },
                    { owner: TAB_OWNER }
                );
                insertTabInOrder(tabsContainer, clearAllControl, 'close-all');

                // Watch for inventory/market changes and update shrine tabs accordingly
                const shrineTabs = Array.from(document.querySelectorAll('[data-mwi-shrine-tab="true"]'));
                const inventoryUpdateHandler = (message) => {
                    const msgType = message?.type || '';
                    if (
                        !msgType.includes('item') &&
                        !msgType.includes('inventory') &&
                        !msgType.includes('market') &&
                        !message?.inventory &&
                        !message?.characterItems
                    )
                        return;

                    // One pass over the inventory for every tab, not one per tab
                    const haveByHrid = new Map();
                    for (const i of dataManager.getInventory() || []) {
                        if (i.itemLocationHrid !== '/item_locations/inventory') continue;
                        haveByHrid.set(i.itemHrid, (haveByHrid.get(i.itemHrid) || 0) + (i.count || 0));
                    }
                    let anyRemaining = false;

                    for (const tab of shrineTabs) {
                        if (!tab.isConnected) continue;
                        const itemHrid = tab.getAttribute('data-item-hrid');
                        const required = parseInt(tab.getAttribute('data-required-quantity') || '0', 10);
                        const itemName = tab.getAttribute('data-item-name') || '';
                        const have = haveByHrid.get(itemHrid) || 0;
                        const missing = Math.max(0, required - have);

                        if (missing === 0) {
                            tab.remove();
                        } else {
                            updateTabBadge(tab, { itemHrid, itemName, missing, required, isTradeable: true });
                            anyRemaining = true;
                        }
                    }

                    if (!anyRemaining) {
                        webSocketHook.off('*', inventoryUpdateHandler);
                        this._shrineTabCleanup = null;
                    }
                };

                webSocketHook.on('*', inventoryUpdateHandler);
                this._shrineTabCleanup = () => webSocketHook.off('*', inventoryUpdateHandler);
            });
            wrapper.appendChild(missingBtn);
        }

        upgradeBtn.insertAdjacentElement('afterend', wrapper);

        // What this render depended on, recorded before the triggers go on: the
        // required materials, plus every conversion item a credit row was priced
        // through (the missing-mats list is built from those holdings).
        const watched = new Set(rows.map((row) => row.itemHrid).filter(Boolean));
        for (const row of rows) {
            if (!row.isCredit || !row.creditHrid) continue;
            for (const option of topConversions[row.creditHrid] || []) {
                if (option?.hrid) watched.add(option.hrid);
            }
        }
        this._shrineWatchedHrids = watched;
        this._shrineSignature = this._shrineSignatureOf(modalEl);
        this._armShrineObservers(modalEl);

        const levelEl = modalEl.querySelector('[class*="GuildPanel_level"]');
        if (!levelEl) return;

        // `upgradeBtn` is the game's own button and survives every re-render of
        // this block while the modal stays open — a requirement-row mutation, an
        // `items_updated` tick — so re-adding this listener on every
        // `_renderShrine` call stacked one `{once: true}` handler per render onto
        // the same node. A single click then fired all of them, each arming its
        // own `MutationObserver` on the same level line and each calling
        // `_renderShrine` once the level changed. The flag lives on the button
        // itself, the same way `guild-xp-display.js` tags a table element with
        // `_mwiTabObserver` to guard against a re-registration.
        if (!upgradeBtn._mwiShrineClickArmed) {
            upgradeBtn._mwiShrineClickArmed = true;
            upgradeBtn.addEventListener(
                'click',
                () => {
                    // Re-render on the next click cycles back through here and
                    // arms it again — this only stands the render being drawn
                    // now down from re-arming a second time before that click
                    upgradeBtn._mwiShrineClickArmed = false;
                    const observer = new MutationObserver(() => {
                        observer.disconnect();
                        this._renderShrine(modalEl);
                    });
                    observer.observe(levelEl, { subtree: true, childList: true, characterData: true });
                },
                { once: true }
            );
        }
    }

    _renderTrialTier(el) {
        // The badge itself, its ladder and its level cap all live in
        // `guild-trial-tier-badge.js`, because the trials feature draws the
        // same marker from its own tile pass and two copies of the rule would
        // drift. This tab observer is what puts one on every card, including
        // the ones the trials feature is not rendering a block beside.
        //
        // Guarded by the badge's own presence rather than a `data-` flag: React
        // reuses the level line and replaces its children on every redraw, so
        // the flag survived the span and the marker never came back. That is
        // why the maintainer's card read "Lv.260" with no tier on it.
        //
        // `GuildPanel_tileSummary` is not exclusive to trial tiles — the same
        // class also carries a guild building's "Lv. x / 20"
        // (GUILD_BUILDING_MAX_LEVEL, from guild-trials-store.js). The badge
        // helper keeps the two apart: a level below the first trial level
        // (100) resolves to no tier and gets no badge.
        const owner = el.closest?.('[data-mwi-trial-banked]');
        const banked = Number(owner?.dataset?.mwiTrialBanked);
        renderTierBadge(el, { bankedTiers: Number.isFinite(banked) ? banked : null });
    }

    cleanup() {
        // Invalidate any Missing Mats Marketplace click still polling for the
        // marketplace tablist — see `_switchGeneration`'s docstring.
        this._switchGeneration++;
        this._shrineModal = null;
        this.autofillManager.cleanup();
        this.unregisterObservers.forEach((fn) => fn());
        this.unregisterObservers = [];
        this._disconnectAdvisorObserver();
        this._disconnectShrineObservers();
        this._disconnectPlannerObservers();
        this._disconnectPickerObserver();
        this.closePlannerPopout();
        this._walker.reset();
        this._shrineWatchedHrids = null;
        this._shrineSignature = null;
        // A plan edited in the last few hundred milliseconds is written now
        // rather than dropped with the timer
        if (this._planSaveTimer) {
            clearTimeout(this._planSaveTimer);
            this._planSaveTimer = null;
            shrinePlanRecord.save();
        }
        if (this._shrineTabCleanup) {
            this._shrineTabCleanup();
            this._shrineTabCleanup = null;
        }
        removeShrineMarketTabs();
        document.querySelectorAll(`.${CSS_CLASS}`).forEach((el) => el.remove());
        document.querySelectorAll('.mwi-shrine-cost').forEach((el) => el.remove());
        document.querySelectorAll('.mwi-trial-copy-btn').forEach((el) => el.remove());
        document.querySelectorAll(`.${TIER_BADGE_CLASS}`).forEach((el) => el.remove());
        document.querySelectorAll('.mwi-exchange-advisor').forEach((el) => el.remove());
        document.querySelectorAll('.mwi-exchange-max').forEach((el) => el.remove());
        document.querySelectorAll('.mwi-shrine-planner').forEach((el) => el.remove());
        this.initialized = false;
    }
}

const guildCreditValue = new GuildCreditValue();

/**
 * The shrine plan record, for a character switch to `reset()` and for tests to
 * drive. Everything else goes through the planner.
 */
export { shrinePlanRecord };

/**
 * Which of these credit colors the saved shrine plan pays with tokens, by the player's own choice: a ticked "cover
 * with tokens" box or the Tokens spend mode. Nothing priced is consulted. For the Craft Planner.
 * @param {Array<string>} creditHrids
 * @returns {Promise<Array<string>>}
 */
export async function savedTokenPicks(creditHrids) {
    if (!shrinePlanRecord.isLoaded()) await shrinePlanRecord.load();
    const ticked = tokenCoveredCredits(planState());
    return creditHrids.filter((creditHrid) => spendMode() === 'tokens' || ticked.has(creditHrid));
}

/** What the sims' shrine rows reach the planner through (`Toolasha.Guild.shrinePlanner`, via bundle-bridge) */
export const shrinePlanner = {
    isAvailable: (buffHrid) => guildCreditValue.canPlan(buffHrid),
    openFor: (buffHrid, targetLevel) => guildCreditValue.openPlannerFor(buffHrid, targetLevel),
    tokenPicks: savedTokenPicks,
    // The level the planner shows, which counts a buy the stored map has not caught up with
    level: (buffHrid) => guildCreditValue._walker?.levelOf(buffHrid, dataManager.getCharacterGuildBuffLevel(buffHrid)),
};

/**
 * The planner's shared walker, for tests that drive a confirmed shrine level through it.
 * @returns {import('./guild-shrine-walk.js').ShrineWalker}
 */
export const shrineWalkerForTests = () => guildCreditValue._walker;

export default {
    name: 'Guild Credit Value',
    initialize: () => guildCreditValue.initialize(),
    cleanup: () => {
        try {
            return guildCreditValue.cleanup();
        } catch (error) {
            console.error('[Guild Credit Value] Disable failed part-way:', error);
        } finally {
            guildCreditValue.initialized = false;
        }
    },
};
