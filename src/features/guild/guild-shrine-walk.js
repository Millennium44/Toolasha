/**
 * Shrine plan walker: the shrine upgrade planner's "Next step" button.
 *
 * The planner already says what to do — buy these materials, then convert these items (and tokens) into credits.
 * This walks that list one player press at a time: a buy step opens the marketplace on the item with the quantity
 * filled in and the player buys; an exchange step selects the item in the guild credit exchange, fills the count and
 * presses the game's Exchange button. Never more than one game action per press, and never a press the player did
 * not make: after each step the inventory is read again and the plan redrawn, and the next step waits for the next
 * press.
 *
 * ## The exchange window (read from the game client, 2026-12-13 bundle)
 *
 * The window is the guild panel component's `renderExchangeModal`, one credit color at a time
 * (`state.exchangeCreditTypeHrid`). Its handlers are instance fields: `exchangeItemSelected(itemHash)` picks the item
 * to give (client state), `exchangeItemsInputChanged` takes the "items to give" draft, and Exchange's `onClick` is
 * `confirmExchangeClicked`, which commits the draft (rounded to whole exchanges and clamped to what is held) and sends
 * `exchange_guild_credits`, then closes the window. So:
 *  - controls are found by handler identity through the React tree, never by position or text;
 *  - the count is checked here before the press, because the game clamps rather than refuses;
 *  - only the +0 stack is selected (the game asks to confirm a +2 or above);
 *  - the window closing after a press is expected, not a failure;
 *  - a refused exchange is silent, so success is the credit count rising in the inventory, with a time-out.
 *
 * With no window open and the Guild Shop not on screen, the press before an exchange or upgrade goes there first: the
 * game's `handleGoToNavTarget('guild')`, then the guild panel's `tabChanged('shop')` (tabs are named by key, so no
 * label or position is read), then the tile. All client state; the exchange or upgrade still takes its own press.
 */

import dataManager from '../../core/data-manager.js';
import { clickThroughReact, fiberFor } from '../../utils/react-click.js';
import { blockHeldKey } from '../../utils/action-press.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { openShoppingList } from '../../utils/shopping-list.js';
import { getGameObject } from '../../utils/item-navigation.js';
import { cannotBuy } from '../../utils/ironcow-valuation.js';
import {
    MODAL_SELECTOR,
    isButtonDisabled,
    modalQuantity,
    buyFormKind,
    findBuyConfirmButton,
    walkPostAllowed,
    buyModalIdentityProblem,
} from '../../utils/market-modal.js';
import { buyStrategy, ownBuyOrders } from '../../utils/consumable-forecast.js';
import { GAME_COLORS, GAME_TILE_CSS, gameButtonCss } from '../../utils/game-look.js';

export const EXCHANGE_MODAL_SELECTOR = '[class*="GuildPanel_exchangeModalContent"]';
const INVENTORY = '/item_locations/inventory';

/** How long each part of the way to the Guild Shop (the page, the tab, the tile) has to appear */
export const SHOP_WAIT_MS = 5000;
/** How long to wait for the game to re-render after a selection or a typed count */
export const WAIT_MAX_MS = 2000;
const WAIT_STEP_MS = 40;
/** How long an exchange has to show up in the inventory before it is reported as not seen */
export const CONFIRM_TIMEOUT_MS = 10000;
/** Done lines kept on screen */
const LOG_LIMIT = 12;

// The buy press: the Consumables panel's Buy all walk timings (consumables-panel.js, BUY_*), kept the same
/** The button stays disabled this long after it turns into the confirm, so a double press cannot open and buy */
export const BUY_ARM_MS = 500;
const BUY_STEP_POLL_MS = 200;
/** How long the buy form has to open */
export const BUY_FORM_WAIT_MS = 8000;
/** How long after a confirm a refusal, a purchase or a posted order is looked for */
export const BUY_RESULT_WINDOW_MS = 10000;
/** The navigation's beat before the item page's Buy / New Buy Listing button is looked for */
export const BUY_OPEN_DELAY_MS = 400;

/**
 * Units of an item held at +0 in the inventory. Unlike `heldInInventory`, enhanced copies are left out: the
 * exchange gives one stack, and the walker only ever selects the +0 one.
 * @param {Array<Object>} inventory - The character's items
 * @param {string} itemHrid - Item
 * @returns {number}
 */
export function heldAtLevelZero(inventory, itemHrid) {
    if (!Array.isArray(inventory) || !itemHrid) return 0;
    let held = 0;
    for (const item of inventory) {
        if (item?.itemHrid !== itemHrid) continue;
        if (item.itemLocationHrid && item.itemLocationHrid !== INVENTORY) continue;
        if (Number(item.enhancementLevel) > 0) continue;
        const count = Number(item.count);
        if (Number.isFinite(count) && count > 0) held += count;
    }
    return held;
}

/** Units held in the inventory at every enhancement level */
function heldAllLevels(inventory, itemHrid) {
    if (!Array.isArray(inventory)) return 0;
    let held = 0;
    for (const item of inventory) {
        if (item?.itemHrid !== itemHrid) continue;
        if (item.itemLocationHrid && item.itemLocationHrid !== INVENTORY) continue;
        const count = Number(item.count);
        if (Number.isFinite(count) && count > 0) held += count;
    }
    return held;
}

function itemName(itemDetailMap, hrid) {
    return (
        itemDetailMap?.[hrid]?.name ||
        String(hrid || '')
            .split('/')
            .pop()
            .replace(/_/g, ' ')
    );
}

/** "Blue Guild Credit" → "Blue", the way the planner shortens credit names */
function shortName(name) {
    const full = String(name || '').trim();
    const short = full
        .replace(/\s*guild\s+credits?$/i, '')
        .replace(/\s*credits?$/i, '')
        .trim();
    return short || full;
}

/**
 * The most exchanges one press can make: the game clamps `batchCount` to its MAX_GUILD_CREDIT_EXCHANGE_BATCH_COUNT
 * (1e6 in the 2026-12-13 bundle), so a bigger step is walked in several presses.
 */
export const MAX_EXCHANGE_BATCHES = 1_000_000;

/**
 * Whether a held source other than the plan's own is worth handing over: selling it would not fetch more than
 * buying the plan's source costs, per credit (bid against ask). A source with no bid cannot be sold at a known price,
 * so it is used; one the plan's source has no ask to compare with is used too.
 * @param {Object} option - A conversion option (`bidGPC`)
 * @param {Object} top - The plan's cheapest option (`askGPC`)
 * @returns {boolean}
 */
export function heldSourceWorthGiving(option, top) {
    if (!(option?.bidGPC > 0) || !(top?.askGPC > 0)) return true;
    return option.bidGPC <= top.askGPC;
}

/**
 * The plan's steps in the order they are walked, each with why it cannot be pressed right now.
 *
 * Buys first, then the token exchanges, then the material exchanges, then any owed credit nothing priced converts
 * into. Held stock goes before buying: for each credit the plan settles on the market, the plan's own (cheapest)
 * source is exchanged from what is held, then any other held item that converts into it (cheapest per credit
 * first, and only where selling it would not fetch more than the plan's source costs, see
 * {@link heldSourceWorthGiving}); only what is still owed after that is bought, from the plan's source. So a
 * source the player already holds is never dropped because the market's cheapest moved mid-walk. The held stock
 * is shared out down the list, so two exchanges that give the same item do not both count the same stack, and
 * token exchanges only spend tokens the levels themselves do not need.
 *
 * @param {Object} plan
 * @param {Object} plan.conversions - Every priced conversion per credit, cheapest ask per credit first
 *   (`buildTopConversions` with no limit); falls back to `topConversions`
 * @param {Object} plan.topConversions - Cheapest conversion per credit, `[credit][0]`
 * @param {Array<Object>} plan.tokenSteps - From tokenConversionPlan
 * @param {Object<string, number>} plan.shoppingOwed - Credits settled through the market, net of held credits
 * @param {Object<string, number>} plan.tokenOwed - Credits settled with tokens
 * @param {number} plan.levelTokens - Tokens the levels themselves cost
 * @param {string|null} plan.tokenHrid - The guild token's hrid
 * @param {Object} plan.itemDetailMap - The game's items
 * @param {Array<Object>} inventory - The character's items, read now
 * @returns {Array<Object>} Steps: `{id, kind, ..., blocked: null|{code, text}}`
 */
export function buildWalkSteps(plan, inventory) {
    if (!plan) return [];
    const {
        tokenSteps = [],
        topConversions = {},
        shoppingOwed = {},
        tokenOwed = {},
        levelTokens = 0,
        tokenHrid = null,
        itemDetailMap = {},
    } = plan;
    const conversions = plan.conversions || topConversions || {};
    const out = [];
    const canBuy = !cannotBuy();

    // What each item has left once earlier steps have taken their share
    const left = new Map();
    const available = (hrid) => {
        if (!left.has(hrid)) left.set(hrid, heldAtLevelZero(inventory, hrid));
        return left.get(hrid);
    };

    // The market half, worked out first because the buys (drawn first) are what the held stock leaves over
    const exchanges = [];
    const wanted = new Map(); // itemHrid → {name, units, priced}
    const creditOrder = Object.keys(shoppingOwed || {})
        .filter((hrid) => shoppingOwed[hrid] > 0)
        .sort((a, b) => itemName(itemDetailMap, a).localeCompare(itemName(itemDetailMap, b)));
    for (const creditHrid of creditOrder) {
        const list = (conversions?.[creditHrid] || []).filter((o) => o?.hrid && o.itemCount > 0 && o.creditCount > 0);
        const top = list[0];
        if (!top) continue;
        const creditName = itemName(itemDetailMap, creditHrid);
        let remaining = shoppingOwed[creditHrid];
        const take = (option) => {
            const free = available(option.hrid);
            const batches = Math.max(
                0,
                Math.min(Math.ceil(remaining / option.creditCount), Math.floor(free / option.itemCount))
            );
            if (batches > 0) {
                left.set(option.hrid, free - batches * option.itemCount);
                remaining -= batches * option.creditCount;
            }
            return batches;
        };
        const stepFor = (option, batches, pressBatches) => ({
            id: `exchange:${creditHrid}:${option.hrid}`,
            kind: 'exchange',
            viaTokens: false,
            creditHrid,
            creditName,
            itemHrid: option.hrid,
            itemName: option.name || itemName(itemDetailMap, option.hrid),
            perItems: option.itemCount,
            perCredits: option.creditCount,
            batches,
            pressBatches: Math.min(pressBatches, MAX_EXCHANGE_BATCHES),
            heldSource: option !== top,
            blocked: null,
        });

        const topHeld = take(top);
        const heldSteps = [];
        const others = list
            .slice(1)
            .filter((o) => o.hrid !== top.hrid && heldSourceWorthGiving(o, top))
            .sort((a, b) => (a.askGPC ?? a.bidGPC ?? Infinity) - (b.askGPC ?? b.bidGPC ?? Infinity));
        for (const option of others) {
            if (remaining <= 0) break;
            const batches = take(option);
            if (batches > 0) heldSteps.push(stepFor(option, batches, batches));
        }
        const buyBatches = canBuy && remaining > 0 ? Math.ceil(remaining / top.creditCount) : 0;
        // Nothing can be bought: what held stock does not cover is left as credits to get, naming no item
        if (!canBuy && remaining > 0) {
            out.push({
                id: `get:${creditHrid}`,
                kind: 'unpriced',
                creditHrid,
                creditName,
                owed: remaining,
                blocked: { code: 'get', text: 'gather or get items that exchange for them' },
            });
        }
        if (buyBatches > 0) {
            const entry = wanted.get(top.hrid) || {
                name: top.name || itemName(itemDetailMap, top.hrid),
                units: 0,
                priced: top.askPrice > 0,
            };
            entry.units += buyBatches * top.itemCount;
            wanted.set(top.hrid, entry);
        }
        if (topHeld + buyBatches > 0) exchanges.push(stepFor(top, topHeld + buyBatches, topHeld));
        exchanges.push(...heldSteps);
    }

    for (const [itemHrid, entry] of wanted) {
        // Units held but not yet spoken for count toward the buy (a part-filled exchange's remainder)
        const count = entry.units - (left.get(itemHrid) || 0);
        if (!(count > 0)) continue;
        out.push({
            id: `buy:${itemHrid}`,
            kind: 'buy',
            itemHrid,
            itemName: entry.name,
            count,
            blocked: entry.priced
                ? null
                : { code: 'unpriced', text: `unpriced: no sell listing seen for ${entry.name}; buy it by hand` },
        });
    }

    const tokenConversions = (tokenHrid && itemDetailMap?.[tokenHrid]?.guildCreditConversions) || [];
    if (tokenHrid && !left.has(tokenHrid)) {
        left.set(tokenHrid, Math.max(0, heldAtLevelZero(inventory, tokenHrid) - Math.max(0, levelTokens || 0)));
    }
    for (const step of tokenSteps) {
        const conv = tokenConversions.find((c) => c.creditItemHrid === step.creditItemHrid);
        const perItems = Number(conv?.itemCount ?? step.rate?.tokensPerExchange);
        const perCredits = Number(conv?.creditCount ?? step.rate?.creditsPerExchange);
        const creditName = step.creditName || itemName(itemDetailMap, step.creditItemHrid);
        const base = {
            id: `tokens:${step.creditItemHrid}`,
            kind: 'exchange',
            viaTokens: true,
            creditHrid: step.creditItemHrid,
            creditName,
            itemHrid: tokenHrid,
            itemName: itemName(itemDetailMap, tokenHrid) || 'Guild Token',
        };
        if (!tokenHrid || !(perItems > 0) || !(perCredits > 0)) {
            out.push({
                ...base,
                perItems: 0,
                perCredits: 0,
                batches: 0,
                pressBatches: 0,
                blocked: { code: 'norate', text: 'token rate not seen yet; select Guild Token in this exchange once' },
            });
            continue;
        }
        const batches = Math.ceil(step.owed / perCredits);
        const spare = available(tokenHrid);
        const pressBatches = Math.min(batches, Math.floor(spare / perItems), MAX_EXCHANGE_BATCHES);
        left.set(tokenHrid, spare - pressBatches * perItems);
        out.push({
            ...base,
            perItems,
            perCredits,
            batches,
            pressBatches,
            blocked:
                pressBatches > 0
                    ? null
                    : {
                          code: 'short',
                          text: `not enough tokens: ${(batches * perItems).toLocaleString()} needed, ${spare.toLocaleString()} spare after the levels`,
                      },
        });
    }

    const buying = new Set(out.filter((s) => s.kind === 'buy').map((s) => s.itemHrid));
    for (const step of exchanges) {
        if (step.pressBatches <= 0) {
            const held = heldAtLevelZero(inventory, step.itemHrid);
            // The planner counts enhanced copies as held (so no buy step), but the walker only gives the +0 stack
            const enhanced = heldAllLevels(inventory, step.itemHrid) - held;
            step.blocked = {
                code: 'short',
                text:
                    `not enough held: ${(step.batches * step.perItems).toLocaleString()} ${step.itemName} needed, ` +
                    `${(left.get(step.itemHrid) || 0).toLocaleString()} free` +
                    (buying.has(step.itemHrid) ? '; buy them first' : '') +
                    (enhanced > 0
                        ? `; ${enhanced.toLocaleString()} enhanced ones are held: exchange those by hand`
                        : ''),
            };
        }
        out.push(step);
    }

    const tokenStepCredits = new Set(tokenSteps.map((step) => step.creditItemHrid));
    for (const [creditHrid, owed] of Object.entries(tokenOwed || {})) {
        if (!(owed > 0) || tokenStepCredits.has(creditHrid)) continue;
        const creditName = itemName(itemDetailMap, creditHrid);
        out.push({
            id: `norate:${creditHrid}`,
            kind: 'unpriced',
            creditHrid,
            creditName,
            owed,
            blocked: { code: 'norate', text: `no token rate seen for ${shortName(creditName)}` },
        });
    }

    for (const [creditHrid, owed] of Object.entries(shoppingOwed || {})) {
        if (!(owed > 0)) continue;
        const top = (conversions?.[creditHrid] || [])[0];
        if (top?.hrid && top.itemCount > 0 && top.creditCount > 0) continue;
        const creditName = itemName(itemDetailMap, creditHrid);
        const text = `unpriced: nothing on the market converts into ${shortName(creditName)} at a known price`;
        out.push({
            id: `unpriced:${creditHrid}`,
            kind: 'unpriced',
            creditHrid,
            creditName,
            owed,
            blocked: canBuy
                ? { code: 'unpriced', text }
                : { code: 'get', text: 'gather or get items that exchange for them' },
        });
    }
    return out;
}

/**
 * The open exchange window's color, read from the DOM (cheap enough for every redraw). The press reads the game's
 * own state instead.
 * @param {Object} itemDetailMap - The game's items
 * @returns {{open: boolean, creditHrid: string|null}}
 */
export function openExchangeColor(itemDetailMap) {
    if (typeof document === 'undefined') return { open: false, creditHrid: null, closable: false };
    const modal = document.querySelector(EXCHANGE_MODAL_SELECTOR);
    if (!modal) return { open: false, creditHrid: null, closable: false };
    // The window's own state first (any language); the header's English name only when the tree cannot be read
    const { instance } = findExchangeControls();
    const fromState = instance?.state?.exchangeCreditTypeHrid || null;
    const title = modal.querySelector('[class*="GuildPanel_header"]')?.textContent?.trim() || '';
    const creditHrid =
        fromState ||
        Object.keys(itemDetailMap || {}).find(
            (hrid) => hrid.includes('guild_credit') && itemDetailMap[hrid]?.name === title
        ) ||
        null;
    return { open: true, creditHrid, closable: typeof instance?.closeExchangeModal === 'function' };
}

/** The Guild Shop tab, whose first tile grid holds the credit tiles */
export const SHOP_TAB_SELECTOR = '[class*="GuildPanel_shopTab"]';

/**
 * The Guild Shop's credit tiles on screen, by credit hrid. A tile is the game's `renderGuildTile` div, keyed by the
 * credit's hrid and clicked through `creditTileClicked.bind(null, hrid)`; it is found by that React key, never by
 * its (translated) name.
 * @returns {Map<string, Element>}
 */
export function findCreditTiles() {
    return findShopTiles((key) => key.includes('guild_credit'));
}

/**
 * The Guild Shop's shrine buff tiles on screen, by guild buff hrid (`renderGuildTile` keyed by the buff's hrid, its
 * onClick `guildBuffTileClicked.bind(null, hrid)`).
 * @returns {Map<string, Element>}
 */
export function findBuffTiles() {
    return findShopTiles((key) => key.startsWith('/guild_buffs/'));
}

/** The shop tab's tiles whose React key passes `match` */
function findShopTiles(match) {
    const tiles = new Map();
    if (typeof document === 'undefined') return tiles;
    const shop = document.querySelector(SHOP_TAB_SELECTOR);
    if (!shop) return tiles;
    const own = fiberFor(shop);
    if (!own) return tiles;
    const stack = [own.child];
    let guard = 0;
    while (stack.length && guard++ < 20000) {
        const current = stack.pop();
        if (!current) continue;
        const node = current.stateNode;
        if (
            node?.nodeType === 1 &&
            typeof current.key === 'string' &&
            match(current.key) &&
            typeof current.memoizedProps?.onClick === 'function' &&
            String(node.className || '').includes('GuildPanel_guildTile') &&
            node.isConnected
        ) {
            tiles.set(current.key, node);
        }
        if (current.child) stack.push(current.child);
        if (current.sibling) stack.push(current.sibling);
    }
    return tiles;
}

/**
 * The Guild Shop when the player can see it. Another script's guild tab hides the game's page under its own
 * (`display: none`) and leaves the game's picked tab alone, so a shop in the page is not always one on screen: a tile
 * clicked there opens its window unseen.
 * @returns {Element|null}
 */
function shownShop() {
    const shop = typeof document === 'undefined' ? null : document.querySelector(SHOP_TAB_SELECTOR);
    for (let node = shop; node; node = node.parentElement) {
        if (getComputedStyle(node).display === 'none') return null;
    }
    return shop;
}

/** `findCreditTiles` or `findBuffTiles`, with nothing found in a shop that is covered */
function shownTiles(findTiles) {
    return shownShop() ? findTiles() : new Map();
}

/**
 * Bring the game's own guild tab back from under another script's: a click on the tab the game has picked, which is
 * what such a tab listens for to step aside. The other script's tab can read as selected too, but React does not own it.
 */
function pressGameGuildTab() {
    const picked = document.querySelectorAll(`${GUILD_TABS_SELECTOR} [role="tab"][aria-selected="true"]`);
    [...picked].find((tab) => fiberFor(tab))?.click();
}

/** The guild page's own tab bar, whose owner is the guild panel component */
const GUILD_TABS_SELECTOR = '[class*="GuildPanel_tabsComponentContainer"]';

/**
 * The guild panel component, found from its tab bar by its own fields: `tabChanged(key)` picks a tab,
 * `state.selectedTabKey` holds it, and `creditTileClicked` tells it from the other panels with tabs.
 * @returns {Object|null}
 */
export function findGuildPanel() {
    if (typeof document === 'undefined') return null;
    const bar = document.querySelector(GUILD_TABS_SELECTOR);
    for (let fiber = bar ? fiberFor(bar) : null; fiber; fiber = fiber.return) {
        const node = fiber.stateNode;
        if (typeof node?.tabChanged === 'function' && typeof node.creditTileClicked === 'function') return node;
    }
    return null;
}

/** Whether the character is known to have no guild (`null` or `{}`; not loaded yet is not "none") */
function isGuildless() {
    const guild = dataManager.characterData?.guild;
    return guild === null || (typeof guild === 'object' && Object.keys(guild).length === 0);
}

/**
 * What a step whose window is closed and whose tile is not on screen gets: an opener that goes to the Guild Shop, or
 * why there is none. With the shop on screen (a tile missing from it) the step keeps the block it had.
 * @param {string} opener - 'shop' or 'shopBuff'
 * @param {{code: string, text: string}} blocked - The block to keep
 * @returns {{opener: string}|{blocked: {code: string, text: string}}}
 */
function viaShop(opener, blocked) {
    if (shownShop()) return { blocked };
    if (isGuildless())
        return { blocked: { code: 'noGuild', text: 'you are not in a guild, so there is no Guild Shop' } };
    return { opener };
}

/**
 * Why an exchange step cannot be pressed from here, given which exchange window is open.
 * @param {Object} step
 * @param {{open: boolean, creditHrid: string|null}} context
 * @param {Object} itemDetailMap
 * @returns {{code: string, text: string}|null}
 */
export function contextBlock(step, context, itemDetailMap) {
    if (step.kind !== 'exchange') return null;
    if (!context?.open) {
        return { code: 'closed', text: `open Guild → Shop for the ${shortName(step.creditName)} exchange` };
    }
    if (context.creditHrid && context.creditHrid !== step.creditHrid) {
        return {
            code: 'color',
            text: `open the ${shortName(step.creditName)} exchange; this one is ${shortName(itemName(itemDetailMap, context.creditHrid))}`,
        };
    }
    return null;
}

/** The shrine buff window (the one a shrine tile opens; the buildings tab's windows share the class) */
export const BUFF_MODAL_SELECTOR = '[class*="GuildPanel_guildModalContent"]';

/**
 * The open shrine buff window's game controls, by handler identity: the guild panel component (it holds
 * `buyGuildBuffClicked`, which sends `buy_guild_buff` for the selected buff at the level its props say) and the
 * Upgrade button whose onClick is that handler. Refund is another handler and is never matched.
 * @returns {{modal: Element|null, instance: Object|null, button: Element|null, buffHrid: string|null}}
 */
export function findBuffControls() {
    const found = { modal: null, instance: null, button: null, buffHrid: null };
    if (typeof document === 'undefined') return found;
    for (const modal of document.querySelectorAll(BUFF_MODAL_SELECTOR)) {
        const own = fiberFor(modal);
        let fiber = own;
        let instance = null;
        for (let hops = 0; fiber && hops < 60; hops++, fiber = fiber.return) {
            const node = fiber.stateNode;
            if (node && typeof node.buyGuildBuffClicked === 'function') {
                instance = node;
                break;
            }
        }
        if (!instance?.state?.selectedGuildBuffHrid) continue;
        found.modal = modal;
        found.instance = instance;
        found.buffHrid = instance.state.selectedGuildBuffHrid;
        const stack = [own.child];
        let guard = 0;
        while (stack.length && guard++ < 20000) {
            const current = stack.pop();
            if (!current) continue;
            if (current.memoizedProps?.onClick === instance.buyGuildBuffClicked) {
                const host = hostElement(current);
                found.button = host?.tagName === 'BUTTON' ? host : host?.querySelector?.('button') || host;
                break;
            }
            if (current.child) stack.push(current.child);
            if (current.sibling) stack.push(current.sibling);
        }
        return found;
    }
    return found;
}

/**
 * The level the game shows for a buff in its open window: the panel's own props (what the window draws from),
 * else the first number of the window's "Level 14 → Level 15" line.
 * @returns {number|null}
 */
function shownBuffLevel(controls, buffHrid) {
    const fromProps = controls.instance?.props?.characterGuildBuffDict;
    if (fromProps && typeof fromProps === 'object') return Number(fromProps[buffHrid]?.level) || 0;
    const text = controls.modal?.querySelector('[class*="GuildPanel_level"]')?.textContent || '';
    const match = text.match(/\d+/);
    return match ? Number(match[0]) : null;
}

/** The host DOM element under a fiber */
function hostElement(fiber) {
    const stack = [fiber];
    let guard = 0;
    while (stack.length && guard++ < 200) {
        const current = stack.pop();
        if (!current) continue;
        if (current.stateNode && current.stateNode.nodeType === 1) return current.stateNode;
        if (current.sibling && current !== fiber) stack.push(current.sibling);
        if (current.child) stack.push(current.child);
    }
    return null;
}

/**
 * The open exchange window's game controls, found by handler identity through the React tree.
 * @returns {{modal: Element|null, instance: Object|null, button: Element|null, giveInput: Element|null}}
 */
export function findExchangeControls() {
    const found = { modal: null, instance: null, button: null, giveInput: null };
    if (typeof document === 'undefined') return found;
    const modal = document.querySelector(EXCHANGE_MODAL_SELECTOR);
    if (!modal) return found;
    found.modal = modal;
    const own = fiberFor(modal);
    let fiber = own;
    for (let hops = 0; fiber && hops < 60; hops++, fiber = fiber.return) {
        const node = fiber.stateNode;
        if (
            node &&
            typeof node.exchangeItemSelected === 'function' &&
            typeof node.confirmExchangeClicked === 'function'
        ) {
            found.instance = node;
            break;
        }
    }
    if (!own || !found.instance) return found;
    const instance = found.instance;
    const stack = [own.child];
    let guard = 0;
    while (stack.length && guard++ < 20000) {
        const current = stack.pop();
        if (!current) continue;
        const props = current.memoizedProps;
        if (props && typeof props === 'object') {
            if (!found.button && props.onClick === instance.confirmExchangeClicked) {
                const host = hostElement(current);
                found.button = host?.tagName === 'BUTTON' ? host : host?.querySelector?.('button') || host;
            }
            if (!found.giveInput && props.onChange === instance.exchangeItemsInputChanged) {
                const host = hostElement(current);
                found.giveInput = host?.tagName === 'INPUT' ? host : host?.querySelector?.('input') || null;
            }
        }
        if (current.child) stack.push(current.child);
        if (current.sibling) stack.push(current.sibling);
    }
    return found;
}

/**
 * The hash of the +0 inventory stack of an item, as the window's item picker would pass it.
 * @param {Object} instance - The guild panel component
 * @param {string} itemHrid
 * @returns {{hash: string, count: number}|null}
 */
export function exchangeStackFor(instance, itemHrid) {
    const map = instance?.props?.characterItemMap;
    if (!map || typeof map.forEach !== 'function') return null;
    let found = null;
    map.forEach((item, hash) => {
        if (found || item?.itemHrid !== itemHrid) return;
        if (item.itemLocationHrid && item.itemLocationHrid !== INVENTORY) return;
        if (Number(item.enhancementLevel) > 0) return;
        if (!(Number(item.count) > 0)) return;
        found = { hash: typeof item.hash === 'string' && item.hash ? item.hash : hash, count: Number(item.count) };
    });
    return found;
}

/**
 * What a plan asks for, as a string: the credits owed each way and the levels' token cost.
 * @param {Object|null} plan
 * @returns {string}
 */
function planSignature(plan) {
    if (!plan) return 'none';
    return JSON.stringify([plan.shoppingOwed || {}, plan.tokenOwed || {}, plan.levelTokens || 0]);
}

/** Whether a game button is disabled right now */
function isDisabled(button) {
    if (!button) return true;
    return (
        button.disabled === true ||
        button.getAttribute?.('aria-disabled') === 'true' ||
        (typeof button.className === 'string' && button.className.includes('Mui-disabled'))
    );
}

const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitFor(condition, maxMs = WAIT_MAX_MS) {
    const until = Date.now() + maxMs;
    for (;;) {
        if (condition()) return true;
        if (Date.now() >= until) return false;
        await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
    }
}

/**
 * The walker. One per feature instance, shared by the planner in the exchange window and its pop-out, so the state
 * of a press survives the window closing (which it does after every exchange).
 */
export class ShrineWalker {
    /**
     * @param {Object} [options]
     * @param {Function} [options.isAllowed] - Whether the feature may act at all (its settings), asked at every
     *   press and again after every await of one
     */
    constructor({ isAllowed = () => true, market = null, onBuyOpen = null } = {}) {
        this.isAllowed = isAllowed;
        /**
         * The marketplace side of a buy step, from the caller (null: buys only open the shopping list):
         * {available(), pressAllowed(), shortcuts(), navigate(itemHrid), autofill, prices(itemHrid),
         *  settingValue(key, fallback), fillSeconds(itemHrid, count), listings(), onNotice(handler) → unsubscribe,
         *  refusalKeys}
         */
        this.market = market;
        /** Called with the pressed slot when a buy form is opened (the window's copy goes when the marketplace opens) */
        this.onBuyOpen = onBuyOpen;
        /** The buy form a press opened: opening → ready (the confirm) → sent */
        this.buyStep = null;
        /** A sent shrine upgrade waiting for its level to show */
        this.pendingLevel = null;
        /** Levels the walker saw the game confirm this session, by buff (the stored map can lag) */
        this.confirmedLevels = new Map();
        /** Told when a confirmed level changes the plan (the planner redraws its targets from it) */
        this.onLevelConfirmed = null;
        /** slot → {el, plan} — where the walker is drawn and the plan each copy last drew */
        this.mounts = new Map();
        this.generation = 0;
        this.busy = false;
        /** A sent exchange waiting to show up in the inventory */
        this.pending = null;
        /** The last buy the walker opened the marketplace for */
        this.pendingBuy = null;
        /** Done steps, newest last */
        this.log = [];
        /** {text, tone} — the last outcome that was not a done step */
        this.message = null;
        this.characterId = null;
        this._itemsHandler = null;
        this._timeout = null;
        /** How long each part of the way to the Guild Shop has to appear */
        this.shopWaitMs = SHOP_WAIT_MS;
        /** How long a sent exchange has to show up in the inventory */
        this.confirmTimeoutMs = CONFIRM_TIMEOUT_MS;
    }

    /** Forget everything: a character switch, the feature turned off */
    reset() {
        this._stopBuyWatch(this.buyStep);
        this.buyStep = null;
        if (this.pendingLevel) clearInterval(this.pendingLevel.poll);
        this.pendingLevel = null;
        this.confirmedLevels = new Map();
        this.generation++;
        this._disarm();
        this.busy = false;
        this.pending = null;
        this.pendingBuy = null;
        this.log = [];
        this.message = null;
        this.characterId = null;
        for (const { el, bar } of this.mounts.values()) {
            if (el?.isConnected) el.innerHTML = '';
            if (bar?.isConnected) {
                bar.innerHTML = '';
                bar.style.display = 'none';
            }
        }
        this.mounts.clear();
    }

    /** Stop drawing into a slot */
    unmount(slot) {
        this.mounts.delete(slot);
    }

    /**
     * Draw the walker for one copy of the planner.
     * @param {string} slot - 'modal' or 'popout'
     * @param {Element} el - Where to draw
     * @param {Object|null} plan - Inputs for {@link buildWalkSteps}; null when the planner has no targets
     * @param {Element} [bar] - Where the Next step button and status line go (the top of the planner, kept in view);
     *   with `el` when left out
     */
    mount(slot, el, plan, bar = null) {
        this._checkCharacter();
        // A different plan (targets, spend mode, covers, what is owed) makes the last outcome line stale
        const signature = planSignature(plan);
        if (signature !== this._planSignature) {
            if (this._planSignature !== undefined && !this.busy && !this.pending) this.message = null;
            this._planSignature = signature;
        }
        this.mounts.set(slot, { el, plan, bar });
        this._draw(slot);
    }

    /** Redraw every copy still in the document */
    rerender() {
        for (const [slot, { el }] of [...this.mounts]) {
            if (!el?.isConnected) this.mounts.delete(slot);
            else this._draw(slot);
        }
    }

    _checkCharacter() {
        const id = dataManager.getCurrentCharacterId?.() ?? null;
        if (this.characterId !== null && id !== this.characterId) {
            const mounts = new Map(this.mounts);
            this.reset();
            this.mounts = mounts;
        }
        this.characterId = id;
    }

    /**
     * Steps and the next one to press, for a slot's plan, against the inventory now.
     * @returns {{steps: Array, next: Object|null, plan: Object|null}}
     */
    current(slot) {
        const plan = this.mounts.get(slot)?.plan || null;
        if (!plan) return { steps: [], next: null, plan: null };
        const inventory = dataManager.getInventory?.() || [];
        const context = openExchangeColor(plan.itemDetailMap);
        let tiles = null;
        const steps = buildWalkSteps(plan, inventory).map((step) => {
            if (step.kind === 'buy') return this._netOrders(step);
            if (step.blocked) return step;
            const block = contextBlock(step, context, plan.itemDetailMap);
            if (!block) return step;
            // A window the walker can reach itself is a press of its own: open the color's tile, or close the
            // other color's window first (one game action a press either way)
            if (block.code === 'closed') {
                tiles ??= shownTiles(findCreditTiles);
                if (tiles.has(step.creditHrid)) return { ...step, opener: 'open' };
                return { ...step, ...viaShop('shop', block) };
            }
            if (block.code === 'color' && context.closable) return { ...step, opener: 'close' };
            return { ...step, blocked: block };
        });
        steps.push(...this._levelSteps(plan, inventory, context));
        // A step the open window can take now goes before one that needs another window, and one that stays on this
        // page before one that leaves for the Guild Shop
        const next =
            steps.find((step) => !step.blocked && !step.opener) ||
            steps.find((step) => !step.blocked && !step.opener.startsWith('shop')) ||
            steps.find((step) => !step.blocked) ||
            null;
        return { steps, next, plan };
    }

    /** A buff's level: the planner's (stored) level, or a higher one the walker saw the game confirm */
    levelOf(buffHrid, stored = 0) {
        return Math.max(Number(stored) || 0, this.confirmedLevels.get(buffHrid) || 0);
    }

    /**
     * Drop the confirmed levels the stored map has caught up with. One the map is still below stays: the game's
     * own window is read again before any upgrade, so a level held too high here refuses rather than overspends.
     * @param {Function} storedLevel - buffHrid → the stored level
     */
    forgetConfirmedLevels(storedLevel) {
        for (const [buffHrid, level] of [...this.confirmedLevels]) {
            if ((Number(storedLevel(buffHrid)) || 0) >= level) this.confirmedLevels.delete(buffHrid);
        }
    }

    /**
     * One step per planned buff: its next level, pressable once its costs are held and its window can be reached.
     * @returns {Array<Object>}
     */
    _levelSteps(plan, inventory, exchangeContext) {
        const out = [];
        if (!Array.isArray(plan.levels) || plan.levels.length === 0) return out;
        const buffWindow = findBuffControls();
        let tiles = null;
        const tokenHrid = plan.tokenHrid || '/items/guild_token';
        for (const entry of plan.levels) {
            const current = this.levelOf(entry.buffHrid, entry.fromLevel);
            if (current >= entry.toLevel) continue;
            const level = current + 1;
            const step = {
                kind: 'level',
                id: `level:${entry.buffHrid}`,
                buffHrid: entry.buffHrid,
                label: entry.label || itemName(null, entry.buffHrid),
                level,
                target: entry.toLevel,
                blocked: null,
            };
            const cost = plan.guildBuffDetailMap?.[entry.buffHrid]?.levelCosts?.[String(level)];
            if (Number.isFinite(entry.builtLevel) && level > entry.builtLevel) {
                step.blocked = { code: 'cap', text: `the guild's shrine is built to level ${entry.builtLevel}` };
            } else if (!cost) {
                step.blocked = { code: 'cost', text: 'the game lists no cost for this level' };
            } else {
                const short = levelShortfall(cost, inventory, tokenHrid, plan.itemDetailMap);
                if (short) step.blocked = { code: 'cost', text: `still short: ${short}` };
            }
            if (!step.blocked) {
                if (exchangeContext.open) {
                    if (exchangeContext.closable) step.opener = 'close';
                    else step.blocked = { code: 'window', text: 'close the exchange window first' };
                } else if (buffWindow.modal && buffWindow.buffHrid !== step.buffHrid) {
                    step.opener = 'closeBuff';
                } else if (!buffWindow.modal) {
                    tiles ??= shownTiles(findBuffTiles);
                    if (tiles.has(step.buffHrid)) step.opener = 'openBuff';
                    else {
                        const text = `open Guild → Shop for the ${step.label} shrine`;
                        Object.assign(step, viaShop('shopBuff', { code: 'closed', text }));
                    }
                }
            }
            out.push(step);
        }
        return out;
    }

    _noteBuys(steps) {
        if (!this.pendingBuy) return;
        // A buy form of the walker's own is standing for it: that step credits what it buys
        if (this.buyStep?.itemHrid === this.pendingBuy.itemHrid) return;
        const stillShort = steps.find((s) => s.kind === 'buy' && s.itemHrid === this.pendingBuy.itemHrid);
        if (stillShort) return;
        const held = heldAtLevelZero(dataManager.getInventory?.() || [], this.pendingBuy.itemHrid);
        const bought = Math.max(0, held - this.pendingBuy.heldBefore);
        // Bought part of it and the plan now buys something else: kept, so the shortfall stays on screen (as a note
        // row) until the rest is bought or another buy is opened
        if (bought > 0 && bought < this.pendingBuy.wanted) return;
        // The step can also leave the plan without a purchase (a lower target, another spend mode, a token cover,
        // a cheaper conversion): only a rise in what is held is a buy
        if (bought > 0) this._done(`Bought ${bought.toLocaleString()} ${this.pendingBuy.itemName}`);
        this.pendingBuy = null;
    }

    _done(text) {
        this.log.push(text);
        if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
        this.message = null;
    }

    _draw(slot) {
        const mount = this.mounts.get(slot);
        if (!mount?.el) return;
        const { el, plan } = mount;
        const barEl = mount.bar || el;
        el.innerHTML = '';
        if (mount.bar) mount.bar.innerHTML = '';
        if (!plan) {
            if (mount.bar) mount.bar.style.display = 'none';
            return;
        }
        const { steps, next } = this.current(slot);
        this._noteBuys(steps);

        el.style.cssText =
            `margin-top:8px; padding:6px; ${GAME_TILE_CSS} ` +
            'font-size:11px; white-space:normal; overflow-wrap:anywhere;';
        if (mount.bar) {
            // Kept at the top of the planner's scroll box, so the button is never a scroll away
            mount.bar.style.cssText =
                'display:block; position:sticky; top:0; z-index:2; margin-bottom:6px; padding:5px 6px; ' +
                // The boxes scrolling under it have the same fill, so a shadow marks its lower edge
                `${GAME_TILE_CSS} box-shadow:0 6px 8px -2px rgba(0,0,0,0.6); ` +
                'font-size:11px; white-space:normal; overflow-wrap:anywhere;';
        }
        const listEl = el;

        const head = document.createElement('div');
        head.style.cssText = 'display:flex; align-items:center; gap:6px; margin-bottom:4px;';
        const title = document.createElement('span');
        title.style.cssText = `flex:1; color:${GAME_COLORS.heading}; font-weight:600;`;
        title.textContent = 'Walk this plan';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'mwi-shrine-walk-next';
        button.textContent = 'Next step';
        const buy = this.buyStep;
        let enabled = !!next && !this.busy && !this.pending && !this.pendingLevel;
        if (buy) {
            const verb = (buy.kind || buy.mode) === 'order' ? 'Post buy order' : 'Buy';
            if (buy.phase === 'opening') button.textContent = `Opening ${buy.name}…`;
            else if (buy.phase === 'sent') button.textContent = buy.mode === 'order' ? 'Order sent…' : 'Sent…';
            else button.textContent = `${verb} ${buy.name} ×${buy.count.toLocaleString()}`;
            enabled = buy.phase === 'ready' && !buy.pressed && Date.now() >= buy.armedAt;
        }
        button.disabled = !enabled;
        button.style.cssText =
            gameButtonCss(enabled ? 'primary' : 'quiet', enabled ? undefined : GAME_COLORS.textDim) +
            ` padding:3px 10px; font-size:11px; cursor:${enabled ? 'pointer' : 'not-allowed'};`;
        button.title = buy
            ? "Press the game's own confirm for you, once. Refuses unless the open form is for exactly this item, " +
              '+0 and this quantity.'
            : next
              ? `One press, one step: the marked step below. ${cannotBuy() ? 'E' : 'Buys open the marketplace; e'}` +
                "xchanges press the game's Exchange button once."
              : 'Nothing can be pressed right now; the status line says why.';
        blockHeldKey(button);
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.pressNext(slot);
        });
        head.appendChild(title);
        head.appendChild(button);
        barEl.appendChild(head);

        const status = document.createElement('div');
        status.className = 'mwi-shrine-walk-status';
        status.style.cssText = 'margin-bottom:4px;';
        let statusText;
        let tone = GAME_COLORS.textDim;
        if (buy) {
            const form = (buy.kind || buy.mode) === 'order' ? 'buy order' : 'Buy Now';
            const qty = buy.count.toLocaleString();
            if (buy.phase === 'opening') statusText = `Opening the ${form} form for ${qty} ${buy.name}…`;
            else if (buy.phase === 'sent') statusText = `Confirm sent for ${qty} ${buy.name}: waiting for the game…`;
            else {
                statusText =
                    `The ${form} form for ${qty} ${buy.name} is open: press the button to confirm it, or close the ` +
                    'form to skip.';
                if (buy.note) {
                    statusText = `Can't confirm: ${buy.note}.`;
                    tone = '#fbbf24';
                } else tone = '#e0e0e0';
            }
        } else if (this.busy) statusText = 'Working…';
        else if (this.pendingLevel) {
            statusText = `Upgrade sent: waiting for ${this.pendingLevel.label} to show level ${this.pendingLevel.level}…`;
        } else if (this.pending) {
            statusText = `Exchange sent: waiting for ${this.pending.label} to reach your inventory…`;
        } else if (this.message) {
            statusText = this.message.text;
            tone = this.message.tone === 'warn' ? '#fbbf24' : GAME_COLORS.textDim;
        } else if (
            !next &&
            plan.levelTokensShort > 0 &&
            steps.every((step) => step.kind === 'level' && step.blocked?.code === 'cost')
        ) {
            statusText =
                `Nothing to ${cannotBuy() ? '' : 'buy or '}convert, but the levels need ${plan.levelTokensShort.toLocaleString()} more ` +
                'guild tokens, which only trials give.';
            tone = '#fbbf24';
        } else if (steps.length === 0) {
            statusText = `Nothing ${cannotBuy() ? '' : 'to buy and nothing '}to convert: the plan is covered.`;
            tone = '#4ade80';
        } else if (next) {
            statusText = `Next: ${openerText(next)}${describeStep(next)}`;
            tone = '#e0e0e0';
        } else {
            statusText = `Blocked: ${describeStep(steps[0])} (${steps[0].blocked.text})`;
            tone = '#fbbf24';
        }
        status.textContent = statusText;
        status.style.color = tone;
        barEl.appendChild(status);

        const listTitle = document.createElement('div');
        listTitle.style.cssText = `color:${GAME_COLORS.heading}; font-weight:600; margin-bottom:3px;`;
        listTitle.textContent = 'Plan steps';
        if (mount.bar) listEl.appendChild(listTitle);
        for (const line of this.log) {
            const row = document.createElement('div');
            row.className = 'mwi-shrine-walk-done';
            row.style.cssText = 'color:#4ade80;';
            row.textContent = `✓ ${line}`;
            listEl.appendChild(row);
        }

        for (const step of steps) {
            const row = document.createElement('div');
            row.className = 'mwi-shrine-walk-step';
            row.dataset.stepId = step.id;
            row.dataset.state = step === next ? 'next' : step.blocked ? 'blocked' : 'later';
            const marker = step === next ? '▶' : step.blocked ? '⏸' : '·';
            const color = step === next ? '#e0e0e0' : GAME_COLORS.textDim;
            row.style.cssText = `color:${color}; padding:1px 0;`;
            let text = `${marker} ${openerText(step)}${describeStep(step)}`;
            if (step.blocked) text += ` (${step.blocked.text})`;
            else if (step.onOrder > 0) text += ` (${step.onOrder.toLocaleString()} more on your buy orders)`;
            if (step.kind === 'buy' && this.pendingBuy?.itemHrid === step.itemHrid) {
                const held = heldAtLevelZero(dataManager.getInventory?.() || [], step.itemHrid);
                const bought = Math.max(0, held - this.pendingBuy.heldBefore);
                if (bought > 0)
                    text += ` (bought ${bought.toLocaleString()} so far, ${step.count.toLocaleString()} still short)`;
            }
            row.textContent = text;
            listEl.appendChild(row);
        }

        // A part-filled buy the plan no longer lists (it re-planned onto another material): still said
        const partBuy = this.pendingBuy;
        if (partBuy && !steps.some((s) => s.kind === 'buy' && s.itemHrid === partBuy.itemHrid)) {
            const held = heldAtLevelZero(dataManager.getInventory?.() || [], partBuy.itemHrid);
            const bought = Math.max(0, held - partBuy.heldBefore);
            const row = document.createElement('div');
            row.className = 'mwi-shrine-walk-step';
            row.dataset.stepId = `bought:${partBuy.itemHrid}`;
            row.dataset.state = 'note';
            row.style.cssText = 'color:#fbbf24; padding:1px 0;';
            row.textContent =
                `⏸ ${partBuy.itemName}: bought ${bought.toLocaleString()} of ${partBuy.wanted.toLocaleString()} so far, ` +
                `${(partBuy.wanted - bought).toLocaleString()} still short (the plan now covers the rest another way)`;
            listEl.appendChild(row);
        }
    }

    _setMessage(text, tone = 'info') {
        this.message = { text, tone };
    }

    /** Whether a press that started at `gen` for `characterId` may still act */
    _stillOurs(gen, characterId) {
        return (
            gen === this.generation &&
            (dataManager.getCurrentCharacterId?.() ?? null) === characterId &&
            Boolean(this.isAllowed())
        );
    }

    /**
     * One player press: do the next step, and nothing after it.
     * @param {string} slot - Which copy was pressed
     * @returns {Promise<string>} What happened, for tests: 'buy', 'sent', 'blocked', 'aborted', 'failed', 'busy'
     */
    async pressNext(slot) {
        if (this.busy || this.pending || this.pendingLevel) return 'busy';
        if (!this.isAllowed()) return 'aborted';
        // A buy form opened for another character (or before the feature was turned off) is never confirmed, and
        // this press does nothing else either
        if (this.buyStep && !this._stillOurs(this.buyStep.gen, this.buyStep.characterId)) {
            this._endBuyStep(this.buyStep, null);
            this._checkCharacter();
            this.rerender();
            return 'aborted';
        }
        this._checkCharacter();
        // A buy form is standing: the button is its confirm, or waits
        if (this.buyStep) return this._pressBuyConfirm();
        const { next, plan } = this.current(slot);
        if (!next || !plan) {
            this.rerender();
            return 'blocked';
        }
        this.message = null;

        if (next.kind === 'buy') {
            const heldBefore = heldAtLevelZero(dataManager.getInventory?.() || [], next.itemHrid);
            this.pendingBuy = { itemHrid: next.itemHrid, itemName: next.itemName, heldBefore, wanted: next.count };
            if (this.market?.available?.()) return this._openBuyForm(next, slot, heldBefore);
            openShoppingList([{ itemHrid: next.itemHrid, name: next.itemName, count: next.count }], {
                heading: 'Shrine plan',
            });
            this._setMessage(
                `Opened the marketplace on ${next.itemName}: buy ${next.count.toLocaleString()}, then press Next step.`
            );
            this.rerender();
            return 'buy';
        }

        if (next.kind === 'level') return next.opener ? this._pressLevelOpen(next) : this._pressUpgrade(next);
        if (next.opener) return this._pressOpen(next);
        return this._pressExchange(next);
    }

    /**
     * The tile a press is about to click, going to the Guild Shop first when it is not on screen. Each part is
     * skipped when the game is already there, so a press after a failed one carries on. Sends no spend: a page and
     * a tab are picked.
     * @param {Function} findTiles - findCreditTiles or findBuffTiles
     * @param {string} hrid - The tile's credit or shrine
     * @param {string} missing - What to say when the shop is up without that tile
     * @param {Function} still - Whether the press may still act
     * @returns {Promise<{tile?: Element, failure?: string}|null>} Null when the press was stood down
     */
    async _reachTile(findTiles, hrid, missing, still) {
        const shown = () => shownTiles(findTiles).get(hrid);
        const arrives = async (condition) => {
            const met = await waitFor(() => !still() || condition(), this.shopWaitMs);
            return still() ? met : null;
        };
        const stop = (met, failure) => (met === null ? null : { failure });
        if (shown()) return { tile: shown() };
        const inPage = () => document.querySelector(SHOP_TAB_SELECTOR);
        if (!inPage()) {
            if (isGuildless()) return { failure: 'You are not in a guild, so there is no Guild Shop.' };
            if (!document.querySelector(GUILD_TABS_SELECTOR)) {
                const game = getGameObject();
                if (typeof game?.handleGoToNavTarget !== 'function') {
                    return { failure: 'The Guild page could not be opened; open Guild → Shop yourself.' };
                }
                game.handleGoToNavTarget('guild');
                const there = await arrives(() => document.querySelector(GUILD_TABS_SELECTOR));
                if (!there) return stop(there, 'The Guild page did not open; open Guild → Shop yourself.');
            }
            const panel = findGuildPanel();
            if (!panel) return { failure: 'The Shop tab could not be picked; open Guild → Shop yourself.' };
            panel.tabChanged('shop');
            const open = await arrives(inPage);
            if (!open) return stop(open, 'The Guild Shop did not open; open Guild → Shop yourself.');
        }
        if (!shownShop()) {
            pressGameGuildTab();
            const uncovered = await arrives(shownShop);
            if (!uncovered) return stop(uncovered, 'Another tab covers the Guild Shop; open Guild → Shop yourself.');
        }
        // The tiles can render after the tab
        const found = await arrives(shown);
        return found ? { tile: shown() } : stop(found, missing);
    }

    /**
     * The press before an exchange whose window is not open: close another color's window, or click this color's
     * tile in the Guild Shop, going there first when needed. Client state only (nothing is spent), and the exchange
     * itself takes the next press.
     * @param {Object} step - The exchange step, with `opener` 'open', 'shop' or 'close'
     * @returns {Promise<string>} 'opened', 'closed', 'aborted' or 'failed'
     */
    async _pressOpen(step) {
        const gen = this.generation;
        const characterId = dataManager.getCurrentCharacterId?.() ?? null;
        const color = shortName(step.creditName);
        this.busy = true;
        this.rerender();
        const fail = (text) => {
            this._setMessage(text, 'warn');
            return 'failed';
        };
        try {
            await nextTask();
            if (!this._stillOurs(gen, characterId)) return 'aborted';
            const { modal, instance } = findExchangeControls();
            if (modal) {
                const openColor = instance?.state?.exchangeCreditTypeHrid;
                if (openColor === step.creditHrid) return 'opened';
                if (!instance || typeof instance.closeExchangeModal !== 'function') {
                    return fail(`Another exchange window is open; close it to open the ${color} one.`);
                }
                const detailMap = [...this.mounts.values()].find((mount) => mount.plan)?.plan.itemDetailMap;
                const was = shortName(itemName(detailMap, openColor));
                instance.closeExchangeModal();
                const closed = await waitFor(
                    () => !this._stillOurs(gen, characterId) || !document.querySelector(EXCHANGE_MODAL_SELECTOR)
                );
                if (!this._stillOurs(gen, characterId)) return 'aborted';
                if (!closed) return fail(`The ${was} exchange did not close; close it yourself.`);
                this._setMessage(`Closed the ${was} exchange: press Next step to open the ${color} one.`);
                return 'closed';
            }
            const reached = await this._reachTile(
                findCreditTiles,
                step.creditHrid,
                `Open Guild → Shop: the ${color} credit tile is not on screen.`,
                () => this._stillOurs(gen, characterId)
            );
            if (!reached) return 'aborted';
            if (reached.failure) return fail(reached.failure);
            const { tile } = reached;
            const how = clickThroughReact(tile, { reactFirst: true });
            if (how === 'none') return fail(`Could not click the ${color} credit tile; click it yourself.`);
            const opened = await waitFor(
                () =>
                    !this._stillOurs(gen, characterId) ||
                    findExchangeControls().instance?.state?.exchangeCreditTypeHrid === step.creditHrid
            );
            if (!this._stillOurs(gen, characterId)) return 'aborted';
            if (!opened) return fail(`The ${color} exchange did not open; click its tile yourself.`);
            this._setMessage(`Opened the ${color} exchange: press Next step to exchange.`);
            return 'opened';
        } finally {
            this.busy = false;
            this.rerender();
        }
    }

    async _pressExchange(step) {
        const gen = this.generation;
        const characterId = dataManager.getCurrentCharacterId?.() ?? null;
        this.busy = true;
        this.rerender();
        try {
            // Never inside Toolasha's own click handler
            await nextTask();
            if (!this._stillOurs(gen, characterId)) return 'aborted';

            const controls = findExchangeControls();
            const fail = (text) => {
                this._setMessage(text, 'warn');
                return 'failed';
            };
            if (!controls.modal) return fail('The exchange window closed before the press; nothing was exchanged.');
            const { instance } = controls;
            if (!instance) return fail("Could not find the game's exchange controls; exchange this one by hand.");
            if (instance.state?.exchangeCreditTypeHrid !== step.creditHrid) {
                return fail(`This exchange window is not the ${shortName(step.creditName)} one; nothing was pressed.`);
            }
            const stack = exchangeStackFor(instance, step.itemHrid);
            const batches = stack
                ? Math.min(step.pressBatches, Math.floor(stack.count / step.perItems), MAX_EXCHANGE_BATCHES)
                : 0;
            if (!(batches > 0)) {
                return fail(`Not enough ${step.itemName} in the inventory for one exchange; nothing was pressed.`);
            }
            const items = batches * step.perItems;
            const modal = controls.modal;
            const valid = () =>
                this._stillOurs(gen, characterId) &&
                modal.isConnected &&
                instance.state?.exchangeCreditTypeHrid === step.creditHrid;

            if (instance.state?.exchangeItemHash !== stack.hash) instance.exchangeItemSelected(stack.hash);
            const selected = await waitFor(
                () =>
                    !valid() || (instance.state?.exchangeItemHash === stack.hash && !!findExchangeControls().giveInput)
            );
            if (!this._stillOurs(gen, characterId)) return 'aborted';
            if (!modal.isConnected) return fail('The exchange window closed before the press; nothing was exchanged.');
            if (!valid() || !selected)
                return fail(`Could not select ${step.itemName} in the exchange; select it yourself.`);

            const input = findExchangeControls().giveInput;
            setReactInputValue(input, String(items), { focus: false });
            const filled = await waitFor(() => {
                if (!valid()) return true;
                const draft = instance.state?.exchangeDraft;
                const draftOk =
                    draft === String(items) ||
                    (!instance.state?.exchangeEditingField && instance.state?.exchangeBatchCount === batches);
                const button = findExchangeControls().button;
                return draftOk && !!button && !isDisabled(button);
            });
            if (!this._stillOurs(gen, characterId)) return 'aborted';
            if (!modal.isConnected) return fail('The exchange window closed before the press; nothing was exchanged.');
            if (!valid() || instance.state?.exchangeItemHash !== stack.hash) {
                return fail('The exchange changed while it was being filled in; nothing was pressed.');
            }
            const button = findExchangeControls().button;
            if (!filled || !button) {
                return fail(
                    `The game's Exchange button did not enable for ${items.toLocaleString()} ${step.itemName}.`
                );
            }

            const inventory = dataManager.getInventory?.() || [];
            const creditsBefore = heldAtLevelZero(inventory, step.creditHrid);
            const itemsBefore = heldAtLevelZero(inventory, step.itemHrid);
            const how = clickThroughReact(button, { reactFirst: true });
            if (how === 'none') return fail("Could not press the game's Exchange button; press it yourself.");
            const credits = batches * step.perCredits;
            this.pending = {
                creditHrid: step.creditHrid,
                creditsBefore,
                itemHrid: step.itemHrid,
                itemName: step.itemName,
                itemsBefore,
                plannedItems: items,
                plannedCredits: credits,
                creditName: shortName(step.creditName),
                label: `${credits.toLocaleString()} ${shortName(step.creditName)}`,
                how,
                gen,
                characterId,
            };
            this._arm();
            return 'sent';
        } finally {
            this.busy = false;
            this.rerender();
        }
    }

    /**
     * The press before a shrine upgrade: close the exchange window or another buff's window, or click this buff's
     * tile in the Guild Shop. Client state only, one action a press.
     * @returns {Promise<string>} 'opened', 'closed', 'aborted' or 'failed'
     */
    async _pressLevelOpen(step) {
        const gen = this.generation;
        const characterId = dataManager.getCurrentCharacterId?.() ?? null;
        this.busy = true;
        this.rerender();
        const fail = (text) => {
            this._setMessage(text, 'warn');
            return 'failed';
        };
        const still = () => this._stillOurs(gen, characterId);
        try {
            await nextTask();
            if (!still()) return 'aborted';
            if (step.opener === 'close') {
                const { instance } = findExchangeControls();
                if (typeof instance?.closeExchangeModal !== 'function') {
                    return fail('Close the exchange window to upgrade the shrine.');
                }
                instance.closeExchangeModal();
                const closed = await waitFor(() => !still() || !document.querySelector(EXCHANGE_MODAL_SELECTOR));
                if (!still()) return 'aborted';
                if (!closed) return fail('The exchange window did not close; close it yourself.');
                this._setMessage(`Closed the exchange window: press Next step to open the ${step.label} shrine.`);
                return 'closed';
            }
            if (step.opener === 'closeBuff') {
                const { instance } = findBuffControls();
                if (typeof instance?.closeGuildBuffModal !== 'function') {
                    return fail(`Close the open shrine window to open the ${step.label} one.`);
                }
                instance.closeGuildBuffModal();
                const closed = await waitFor(() => !still() || !findBuffControls().modal);
                if (!still()) return 'aborted';
                if (!closed) return fail('The shrine window did not close; close it yourself.');
                this._setMessage(`Closed the other shrine window: press Next step to open the ${step.label} one.`);
                return 'closed';
            }
            const reached = await this._reachTile(
                findBuffTiles,
                step.buffHrid,
                `Open Guild → Shop: the ${step.label} shrine tile is not on screen.`,
                still
            );
            if (!reached) return 'aborted';
            if (reached.failure) return fail(reached.failure);
            const { tile } = reached;
            if (clickThroughReact(tile, { reactFirst: true }) === 'none') {
                return fail(`Could not click the ${step.label} shrine tile; click it yourself.`);
            }
            const opened = await waitFor(() => !still() || findBuffControls().buffHrid === step.buffHrid);
            if (!still()) return 'aborted';
            if (!opened) return fail(`The ${step.label} shrine window did not open; click its tile yourself.`);
            this._setMessage(`Opened the ${step.label} shrine: press Next step to upgrade it to level ${step.level}.`);
            return 'opened';
        } finally {
            this.busy = false;
            this.rerender();
        }
    }

    /**
     * Press the game's Upgrade for one level of the buff whose window is open, after checking the window is this
     * buff at the level before the planned one, the target is not reached, the costs are held and the game's button
     * is enabled. The window stays open on the next level; the level showing there (or the stored map) confirms it.
     * @returns {Promise<string>} 'sent', 'blocked', 'aborted' or 'failed'
     */
    async _pressUpgrade(step) {
        const gen = this.generation;
        const characterId = dataManager.getCurrentCharacterId?.() ?? null;
        this.busy = true;
        this.rerender();
        const refuse = (text) => {
            this._setMessage(`Not upgrading ${step.label}: ${text}.`, 'warn');
            return 'blocked';
        };
        try {
            await nextTask();
            if (!this._stillOurs(gen, characterId)) return 'aborted';
            const controls = findBuffControls();
            if (!controls.modal) return refuse('its shrine window closed');
            if (controls.buffHrid !== step.buffHrid) return refuse('the open shrine window is another buff');
            const shown = shownBuffLevel(controls, step.buffHrid);
            if (shown === null) return refuse('the window does not say which level it is at');
            if (shown >= step.level) {
                // Further on than the plan knew (a level bought elsewhere, or a map that lagged): redrawn, not bought
                this._confirmLevel(step.buffHrid, shown);
                this._setMessage(`${step.label} is already at level ${shown}; the plan is redrawn.`);
                return 'blocked';
            }
            if (shown !== step.level - 1) return refuse(`the window shows level ${shown}, not ${step.level - 1}`);
            const plan = this._planWith();
            const cost = plan?.guildBuffDetailMap?.[step.buffHrid]?.levelCosts?.[String(step.level)];
            const inventory = dataManager.getInventory?.() || [];
            const tokenHrid = plan?.tokenHrid || '/items/guild_token';
            const short = cost ? levelShortfall(cost, inventory, tokenHrid, plan?.itemDetailMap) : 'no cost listed';
            if (short) return refuse(`still short: ${short}`);
            const button = controls.button;
            if (!button) return refuse("the game's Upgrade button was not found");
            if (isDisabled(button))
                return refuse("the game's Upgrade is disabled (costs not held, or the shrine caps it)");
            const how = clickThroughReact(button, { reactFirst: true });
            if (how === 'none') {
                this._setMessage("Could not press the game's Upgrade; press it yourself.", 'warn');
                return 'failed';
            }
            this._awaitLevel(step, gen, characterId);
            return 'sent';
        } finally {
            this.busy = false;
            this.rerender();
        }
    }

    /** The plan a step came from (any mounted copy draws the same plan) */
    _planWith() {
        for (const mount of this.mounts.values()) if (mount.plan) return mount.plan;
        return null;
    }

    _awaitLevel(step, gen, characterId) {
        const pending = { buffHrid: step.buffHrid, label: step.label, level: step.level, gen, characterId, poll: null };
        const startedAt = Date.now();
        pending.poll = setInterval(() => {
            if (this.pendingLevel !== pending) {
                clearInterval(pending.poll);
                return;
            }
            const finish = (message) => {
                clearInterval(pending.poll);
                this.pendingLevel = null;
                if (message) this._setMessage(message.text, message.tone);
                this.rerender();
            };
            if (!this._stillOurs(gen, characterId)) {
                finish(null);
                return;
            }
            const controls = findBuffControls();
            const shown = controls.buffHrid === step.buffHrid ? shownBuffLevel(controls, step.buffHrid) : null;
            const stored = dataManager.getCharacterGuildBuffLevel?.(step.buffHrid) || 0;
            const now = Math.max(shown ?? 0, stored);
            if (now >= step.level) {
                this._done(`Upgraded ${step.label} to level ${now}`);
                this._confirmLevel(step.buffHrid, now);
                finish(null);
                return;
            }
            if (Date.now() - startedAt > this.confirmTimeoutMs) {
                finish({
                    text: `No level change seen for ${step.label}; check the shrine before pressing again.`,
                    tone: 'warn',
                });
            }
        }, BUY_STEP_POLL_MS);
        this.pendingLevel = pending;
    }

    _confirmLevel(buffHrid, level) {
        if (level <= (this.confirmedLevels.get(buffHrid) || 0)) return;
        this.confirmedLevels.set(buffHrid, level);
        this.onLevelConfirmed?.(buffHrid, level);
    }

    // -----------------------------------------------------------------------------------------------------------
    // The buy press. A copy of the Consumables panel's Buy all walk (consumables-panel.js: _beginBuyStep,
    // _openRecommendedForm, _pollBuyStep, _buyConfirmTarget, _onBuyConfirmClick, _watchNativeBuyConfirm,
    // _watchBuyRefusal), whose state lives on that panel; a rule changed in one belongs in the other. Its rules:
    // one press opens one form (Buy Now or a buy order, as buyStrategy says, with the quantity filled in); the next
    // press confirms it once, only for exactly this item at +0, this form kind and this quantity, with the game's
    // confirm enabled; the button is disabled for a moment after it turns into the confirm; the player's own
    // confirm counts as the press; a refusal ends the step with its text; a closed form ends it unbought.

    /** Own buy orders' units for an item: open (unfilled) plus bought and waiting to be collected */
    _ordersOf(itemHrid) {
        const listings = this.market?.listings?.();
        if (!listings) return { open: 0, unclaimed: 0 };
        return ownBuyOrders(listings, itemHrid);
    }

    /**
     * A buy step net of the player's own buy orders for the item, so a posted order is never offered again.
     * @param {Object} step - A buy step
     * @returns {Object}
     */
    _netOrders(step) {
        const { open, unclaimed } = this._ordersOf(step.itemHrid);
        const onOrder = open + unclaimed;
        if (!(onOrder > 0)) return step;
        if (onOrder >= step.count) {
            const parts = [];
            if (open > 0) parts.push(`${open.toLocaleString()} on a buy order`);
            if (unclaimed > 0) parts.push(`${unclaimed.toLocaleString()} bought, to collect from My Listings`);
            return { ...step, blocked: { code: 'ordered', text: parts.join('; ') } };
        }
        return { ...step, count: step.count - onOrder, onOrder };
    }

    _openBuyForm(next, slot, heldBefore) {
        const market = this.market;
        const prices = market.prices?.(next.itemHrid) || {};
        const ask = Number(prices.ask) > 0 ? Number(prices.ask) : null;
        const bid = Number(prices.bid) > 0 ? Number(prices.bid) : null;
        const number = (key, fallback) => {
            const raw = Number(market.settingValue?.(key, fallback) ?? fallback);
            return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
        };
        const fillSeconds = market.fillSeconds?.(next.itemHrid, next.count);
        const strategy = buyStrategy({
            count: next.count,
            ask,
            bid,
            // The shrine has no running-out clock
            secondsLeft: Infinity,
            fillSeconds: Number.isFinite(fillSeconds) ? fillSeconds : null,
            maxSpreadPct: number('market_consumableBuyMaxSpreadPct', 2),
            minSavingCoins: number('market_consumableBuyMinSaving', 0),
            minOrderValue: number('market_consumableBuyMinOrderValue', 0),
            instantWithinHours: number('market_consumableBuyInstantWithinHours', 24),
        });
        const orders = this._ordersOf(next.itemHrid);
        const step = {
            itemHrid: next.itemHrid,
            name: next.itemName,
            count: next.count,
            mode: strategy.mode === 'instant' ? 'instant' : 'order',
            phase: 'opening',
            pressed: false,
            seen: false,
            seenAt: 0,
            armedAt: Infinity,
            sentAt: 0,
            kind: null,
            note: '',
            gen: this.generation,
            characterId: dataManager.getCurrentCharacterId?.() ?? null,
            heldBefore,
            ordersBefore: orders.open + orders.unclaimed,
            deadline: 0,
            poll: null,
            openTimer: null,
            armTimer: null,
            nativeStop: null,
            refusalUnsub: null,
        };
        this.buyStep = step;
        this.message = null;
        // The marketplace takes the exchange window, and the window's copy of the walker, away: the pop-out stays
        this.onBuyOpen?.(slot);
        market.autofill?.setQuantity?.(next.count, { itemHrid: next.itemHrid });
        market.navigate(next.itemHrid);
        step.openTimer = setTimeout(() => this._clickFormButton(step), BUY_OPEN_DELAY_MS);
        this.rerender();
        return 'buy';
    }

    async _clickFormButton(step) {
        step.openTimer = null;
        const isCancelled = () => this.buyStep !== step || !this._stillOurs(step.gen, step.characterId);
        if (isCancelled()) return;
        const shortcuts = this.market.shortcuts?.();
        const openListing = async () => {
            if (typeof shortcuts?.clickListingButton !== 'function') throw new Error('No listing shortcut');
            await shortcuts.clickListingButton('+ New Buy Listing', 'Button_buy', 3000, isCancelled);
        };
        try {
            if (step.mode === 'instant') {
                try {
                    if (typeof shortcuts?.clickInstantActionButton !== 'function') throw new Error('No Buy shortcut');
                    await shortcuts.clickInstantActionButton('Buy', 3000, isCancelled);
                } catch (error) {
                    if (error?.message === 'Cancelled') throw error;
                    // An empty book has no Buy Now: a buy order instead. The step reads the kind from what opens
                    if (isCancelled()) return;
                    await openListing();
                }
            } else {
                await openListing();
            }
        } catch (error) {
            if (isCancelled()) return;
            if (error?.message === 'Cancelled') {
                this._endBuyStep(step, null);
                return;
            }
            this._endBuyStep(step, {
                text: `Could not open the buy form for ${step.name}; buy ${step.count.toLocaleString()} by hand.`,
                tone: 'warn',
            });
            return;
        }
        if (isCancelled()) return;
        step.deadline = Date.now() + BUY_FORM_WAIT_MS;
        step.poll = setInterval(() => this._pollBuyStep(step), BUY_STEP_POLL_MS);
        this._pollBuyStep(step);
    }

    _pollBuyStep(step) {
        if (this.buyStep !== step) {
            this._stopBuyWatch(step);
            return;
        }
        if (!this._stillOurs(step.gen, step.characterId)) {
            this._endBuyStep(step, null);
            return;
        }
        if (step.pressed) {
            this._checkBuyResult(step);
            return;
        }
        const modal = document.querySelector(MODAL_SELECTOR);
        const problem = buyModalIdentityProblem(modal, step.itemHrid, step.name);
        if (!problem) {
            if (!step.seen) {
                step.seen = true;
                step.seenAt = Date.now();
                step.kind = buyFormKind(modal);
                if (step.kind) step.mode = step.kind;
                this._watchNativeBuyConfirm(step);
            }
            // Ready once the quantity is in (or a moment has passed, so a form being edited gets the press-time reason)
            if (step.phase === 'opening' && (modalQuantity(modal) === step.count || Date.now() - step.seenAt > 1500)) {
                step.phase = 'ready';
                step.armedAt = Date.now() + BUY_ARM_MS;
                this.rerender();
                step.armTimer = setTimeout(() => {
                    if (this.buyStep === step && step.phase === 'ready') this.rerender();
                }, BUY_ARM_MS + 10);
            }
            return;
        }
        if (step.seen) {
            this._endBuyStep(step, { text: `The ${step.name} form was closed without buying.`, tone: 'warn' });
            return;
        }
        if (Date.now() > step.deadline) {
            this._endBuyStep(step, {
                text: `The buy form for ${step.name} did not open; buy ${step.count.toLocaleString()} by hand.`,
                tone: 'warn',
            });
        }
    }

    /** After a confirm: a rise in what is held is a purchase, a new or grown buy order is an order */
    _checkBuyResult(step) {
        const held = heldAtLevelZero(dataManager.getInventory?.() || [], step.itemHrid);
        const bought = held - step.heldBefore;
        if (bought > 0) {
            this._done(`Bought ${bought.toLocaleString()} ${step.name}`);
            // The plan's buy line goes on from here: what is left of it is still owed, and ticked when bought
            if (this.pendingBuy?.itemHrid === step.itemHrid) {
                this.pendingBuy.heldBefore += bought;
                this.pendingBuy.wanted -= bought;
                if (this.pendingBuy.wanted <= 0) this.pendingBuy = null;
            }
            this._endBuyStep(step, null);
            return;
        }
        const orders = this._ordersOf(step.itemHrid);
        const posted = orders.open + orders.unclaimed - step.ordersBefore;
        if (posted > 0) {
            this._done(`Posted a buy order for ${posted.toLocaleString()} ${step.name}`);
            this._endBuyStep(step, null);
            return;
        }
        if (Date.now() - step.sentAt > BUY_RESULT_WINDOW_MS) {
            this._endBuyStep(step, {
                text: `No purchase or order seen for ${step.name}; check My Listings and your inventory.`,
                tone: 'warn',
            });
        }
    }

    /**
     * The game's confirm for this step, or why it may not be pressed (a copy of `_buyConfirmTarget` in
     * consumables-panel.js).
     * @returns {{button: HTMLButtonElement}|{why: string}}
     */
    _buyConfirmTarget(step) {
        const modal = document.querySelector(MODAL_SELECTOR);
        const wrong = buyModalIdentityProblem(modal, step.itemHrid, step.name);
        if (wrong) return { why: wrong };
        if (step.kind && buyFormKind(modal) !== step.kind) return { why: 'the buy form changed kind' };
        const quantity = modalQuantity(modal);
        if (quantity === null) return { why: 'the form quantity cannot be read' };
        if (quantity !== step.count) return { why: `the form says ${quantity}, not ${step.count}` };
        const button = findBuyConfirmButton(modal);
        if (!button) return { why: "the form's own confirm button was not found" };
        if (isButtonDisabled(button)) {
            return { why: "the game's confirm is disabled (not enough coins, or nothing for sale at this price)" };
        }
        return { button };
    }

    _refuseBuy(step, why) {
        step.note = why;
        this.rerender();
        return 'blocked';
    }

    _markBuySent(step) {
        // Judged from the confirm, not from when the form was opened: stock that moved in between (an action making
        // the item, a sale) is not this purchase
        step.heldBefore = heldAtLevelZero(dataManager.getInventory?.() || [], step.itemHrid);
        const orders = this._ordersOf(step.itemHrid);
        step.ordersBefore = orders.open + orders.unclaimed;
        step.pressed = true;
        step.phase = 'sent';
        step.sentAt = Date.now();
        step.note = '';
        this._watchBuyRefusal(step);
        this.rerender();
    }

    async _pressBuyConfirm() {
        const step = this.buyStep;
        if (step.phase !== 'ready' || step.pressed) return 'busy';
        if (!this._stillOurs(step.gen, step.characterId)) {
            this._endBuyStep(step, null);
            return 'aborted';
        }
        // Inside the arm delay: an impatient second press of the button that was Next step a moment ago
        if (Date.now() < step.armedAt) return 'busy';
        if (!this.market?.pressAllowed?.()) {
            return this._refuseBuy(step, 'the "open the recommended buy form" setting is off, or this is an Iron Cow');
        }
        const target = this._buyConfirmTarget(step);
        if (target.why) return this._refuseBuy(step, target.why);
        // Marked before anything is pressed: a second click lands on a step that is already sent
        this._markBuySent(step);
        // After Toolasha's own click handler has returned, on the live button re-found and checked again
        await nextTask();
        if (this.buyStep !== step || !step.pressed) return 'aborted';
        const again =
            this._stillOurs(step.gen, step.characterId) && this.market?.pressAllowed?.()
                ? this._buyConfirmTarget(step)
                : { why: 'the setting was turned off, or the character changed' };
        const undo = (why) => {
            step.pressed = false;
            step.phase = 'ready';
            this._stopBuyRefusal(step);
            return this._refuseBuy(step, why);
        };
        if (again.why) return undo(again.why);
        if (!walkPostAllowed(again.button))
            return undo('the price you typed is far off: see the form, then press again');
        // The handler or nothing: a fallback click the price check holds would be recorded here as sent
        const how = clickThroughReact(again.button, { reactFirst: true, ownHandlerOnly: true });
        if (how === 'none') {
            undo("the game's confirm could not be pressed; press it yourself");
            return 'failed';
        }
        return 'sent';
    }

    /** The player's own press of the game's confirm is this step's purchase too: never followed by ours */
    _watchNativeBuyConfirm(step) {
        step.nativeStop?.();
        const submitsHere = (modal, button) => {
            if (!button || button !== findBuyConfirmButton(modal) || isButtonDisabled(button)) return false;
            if (buyModalIdentityProblem(modal, step.itemHrid, step.name)) return false;
            const quantity = modalQuantity(modal);
            return !(quantity !== null && quantity <= 0);
        };
        const onClick = (event) => {
            if (this.buyStep !== step || step.pressed) return;
            const modal = event.target?.closest?.(MODAL_SELECTOR);
            if (modal && submitsHere(modal, event.target.closest('button'))) this._markBuySent(step);
        };
        document.addEventListener('click', onClick, true);
        step.nativeStop = () => {
            document.removeEventListener('click', onClick, true);
        };
    }

    /** A server refusal after the confirm ends the step with its text; never re-armed */
    _watchBuyRefusal(step) {
        this._stopBuyRefusal(step);
        const keys = this.market?.refusalKeys || [];
        step.refusalUnsub =
            this.market?.onNotice?.((notice) => {
                if (this.buyStep !== step || !step.pressed) return;
                if (notice?.level !== 'error' || !keys.includes(notice.key)) return;
                this._endBuyStep(step, {
                    text:
                        `The game answered ${step.name} with an error (${notice.key.replace('errorNotification.', '')}). ` +
                        'Check My Listings and your inventory, and finish by hand if needed.',
                    tone: 'warn',
                });
            }) || null;
    }

    _stopBuyRefusal(step) {
        step.refusalUnsub?.();
        step.refusalUnsub = null;
    }

    _stopBuyWatch(step) {
        if (!step) return;
        clearInterval(step.poll);
        step.poll = null;
        clearTimeout(step.openTimer);
        step.openTimer = null;
        clearTimeout(step.armTimer);
        step.armTimer = null;
        step.nativeStop?.();
        step.nativeStop = null;
        this._stopBuyRefusal(step);
    }

    /**
     * End a buy step; the button goes back to Next step.
     * @param {Object} step
     * @param {{text: string, tone: string}|null} message - The outcome to show, or null to leave the status alone
     */
    _endBuyStep(step, message) {
        this._stopBuyWatch(step);
        if (this.buyStep !== step) return;
        this.buyStep = null;
        if (message) this.message = message;
        this.rerender();
    }

    _arm() {
        this._disarm();
        this._itemsHandler = () => this._checkPending();
        dataManager.on?.('items_updated', this._itemsHandler);
        this._timeout = setTimeout(() => {
            this._timeout = null;
            const pending = this.pending;
            if (!pending) return;
            this._disarm();
            this.pending = null;
            if (!this._stillOurs(pending.gen, pending.characterId)) return;
            this._setMessage(
                `No ${pending.label} reached the inventory within ${Math.round(this.confirmTimeoutMs / 1000)} s: the game may have ` +
                    'refused the exchange. Check the inventory, then press Next step again.' +
                    (pending.how === 'dom'
                        ? ' (The press went through a plain click, which the game can ignore.)'
                        : ''),
                'warn'
            );
            this.rerender();
        }, this.confirmTimeoutMs);
    }

    _disarm() {
        if (this._itemsHandler) dataManager.off?.('items_updated', this._itemsHandler);
        this._itemsHandler = null;
        if (this._timeout) clearTimeout(this._timeout);
        this._timeout = null;
    }

    _checkPending() {
        const pending = this.pending;
        if (!pending) return;
        if (!this._stillOurs(pending.gen, pending.characterId)) {
            this._disarm();
            this.pending = null;
            return;
        }
        const now = heldAtLevelZero(dataManager.getInventory?.() || [], pending.creditHrid);
        if (now <= pending.creditsBefore) return;
        this._disarm();
        this.pending = null;
        // What the inventory says went through, never the planned amount: the game clamps a count it will not take
        const credits = now - pending.creditsBefore;
        const itemsNow = heldAtLevelZero(dataManager.getInventory?.() || [], pending.itemHrid);
        const spent = Math.max(0, pending.itemsBefore - itemsNow);
        const line = `Exchanged ${spent.toLocaleString()} ${pending.itemName} → ${credits.toLocaleString()} ${pending.creditName}`;
        if (credits < pending.plannedCredits) {
            const ofItems = spent > 0 ? spent : Math.round((credits / pending.plannedCredits) * pending.plannedItems);
            this._done(
                `${line} (partly: ${ofItems.toLocaleString()} of ${pending.plannedItems.toLocaleString()}; ` +
                    'press Next step for the rest)'
            );
        } else {
            this._done(line);
        }
        this.rerender();
    }
}

/**
 * One line for a step.
 * @param {Object} step
 * @returns {string}
 */
/**
 * What one shrine level still needs beyond what is held, or '' when it is covered.
 * @param {{guildTokenCost?: number, creditCosts?: Array<{itemHrid: string, count: number}>}} cost - levelCosts entry
 * @returns {string}
 */
export function levelShortfall(cost, inventory, tokenHrid, itemDetailMap) {
    const needs = [];
    if (Number(cost.guildTokenCost) > 0) needs.push([tokenHrid, Number(cost.guildTokenCost)]);
    for (const credit of cost.creditCosts || []) needs.push([credit.itemHrid, Number(credit.count) || 0]);
    const short = [];
    for (const [hrid, count] of needs) {
        const missing = count - heldAtLevelZero(inventory, hrid);
        if (missing > 0) short.push(`${missing.toLocaleString()} ${shortName(itemName(itemDetailMap, hrid))}`);
    }
    return short.join(', ');
}

/** What the press before an exchange does, said ahead of the exchange it leads to */
function openerText(step) {
    if (step.opener === 'open') return `open the ${shortName(step.creditName)} exchange, then `;
    if (step.opener === 'close') return `close the open exchange window, then `;
    if (step.opener === 'shop' || step.opener === 'shopBuff') return 'open the Guild Shop, then ';
    if (step.opener === 'openBuff') return `open the ${step.label} shrine, then `;
    if (step.opener === 'closeBuff') return `close the other shrine window, then `;
    return '';
}

export function describeStep(step) {
    if (step.kind === 'level') return `upgrade ${step.label} to level ${step.level} (target ${step.target})`;
    if (step.kind === 'buy') return `buy ${step.count.toLocaleString()} ${step.itemName} on the marketplace`;
    if (step.kind === 'unpriced') return `${step.owed.toLocaleString()} ${shortName(step.creditName)} credits`;
    const batches = step.pressBatches > 0 ? step.pressBatches : step.batches;
    const items = batches * step.perItems;
    const credits = batches * step.perCredits;
    const presses =
        step.batches > MAX_EXCHANGE_BATCHES
            ? `; the game takes up to ${MAX_EXCHANGE_BATCHES.toLocaleString()} exchanges a press, so ` +
              `${Math.ceil(step.batches / MAX_EXCHANGE_BATCHES)} presses`
            : '';
    const held = step.heldSource ? ' (from held stock)' : '';
    const partial =
        step.pressBatches > 0 && step.pressBatches < step.batches
            ? ` (${(step.batches * step.perCredits).toLocaleString()} owed${presses})`
            : '';
    return `exchange ${items.toLocaleString()} ${step.itemName}${held} → ${credits.toLocaleString()} ${shortName(step.creditName)}${partial}`;
}
