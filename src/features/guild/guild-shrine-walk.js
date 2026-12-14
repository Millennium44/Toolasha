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
 */

import dataManager from '../../core/data-manager.js';
import { clickThroughReact, fiberFor } from '../../utils/react-click.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { openShoppingList } from '../../utils/shopping-list.js';

export const EXCHANGE_MODAL_SELECTOR = '[class*="GuildPanel_exchangeModalContent"]';
const INVENTORY = '/item_locations/inventory';

/** How long to wait for the game to re-render after a selection or a typed count */
export const WAIT_MAX_MS = 2000;
const WAIT_STEP_MS = 40;
/** How long an exchange has to show up in the inventory before it is reported as not seen */
export const CONFIRM_TIMEOUT_MS = 10000;
/** Done lines kept on screen */
const LOG_LIMIT = 12;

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
        const buyBatches = remaining > 0 ? Math.ceil(remaining / top.creditCount) : 0;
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
        out.push({
            id: `unpriced:${creditHrid}`,
            kind: 'unpriced',
            creditHrid,
            creditName,
            owed,
            blocked: {
                code: 'unpriced',
                text: `unpriced: nothing on the market converts into ${shortName(creditName)} at a known price`,
            },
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
            current.key.includes('guild_credit') &&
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
    constructor({ isAllowed = () => true } = {}) {
        this.isAllowed = isAllowed;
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
        /** How long a sent exchange has to show up in the inventory */
        this.confirmTimeoutMs = CONFIRM_TIMEOUT_MS;
    }

    /** Forget everything: a character switch, the feature turned off */
    reset() {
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
            if (step.blocked) return step;
            const block = contextBlock(step, context, plan.itemDetailMap);
            if (!block) return step;
            // A window the walker can reach itself is a press of its own: open the color's tile, or close the
            // other color's window first (one game action a press either way)
            if (block.code === 'closed') {
                tiles ??= findCreditTiles();
                if (tiles.has(step.creditHrid)) return { ...step, opener: 'open' };
            }
            if (block.code === 'color' && context.closable) return { ...step, opener: 'close' };
            return { ...step, blocked: block };
        });
        // A step the open window can take now goes before one that needs another window
        const next = steps.find((step) => !step.blocked && !step.opener) || steps.find((step) => !step.blocked) || null;
        return { steps, next, plan };
    }

    _noteBuys(steps) {
        if (!this.pendingBuy) return;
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
            'margin-top:8px; padding:6px; border-radius:4px; border:1px solid rgba(196,181,253,0.3); ' +
            'background:rgba(0,0,0,0.2); font-size:11px; white-space:normal; overflow-wrap:anywhere;';
        if (mount.bar) {
            // Kept at the top of the planner's scroll box, so the button is never a scroll away
            mount.bar.style.cssText =
                'display:block; position:sticky; top:0; z-index:2; margin-bottom:6px; padding:5px 6px; ' +
                'border-radius:4px; border:1px solid rgba(196,181,253,0.4); background:rgb(19, 20, 25); ' +
                'font-size:11px; white-space:normal; overflow-wrap:anywhere;';
        }
        const listEl = el;

        const head = document.createElement('div');
        head.style.cssText = 'display:flex; align-items:center; gap:6px; margin-bottom:4px;';
        const title = document.createElement('span');
        title.style.cssText = 'flex:1; color:#c4b5fd; font-weight:600;';
        title.textContent = 'Walk this plan';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'mwi-shrine-walk-next';
        button.textContent = 'Next step';
        const enabled = !!next && !this.busy && !this.pending;
        button.disabled = !enabled;
        button.style.cssText =
            'padding:3px 10px; border-radius:4px; font-size:11px; font-weight:600; ' +
            `cursor:${enabled ? 'pointer' : 'not-allowed'}; color:${enabled ? '#fff' : '#6b7280'}; ` +
            `background:${enabled ? 'rgba(74,222,128,0.25)' : 'rgba(255,255,255,0.05)'}; ` +
            `border:1px solid ${enabled ? 'rgba(74,222,128,0.5)' : 'rgba(255,255,255,0.1)'};`;
        button.title = next
            ? 'One press, one step: the marked step below. Buys open the marketplace; exchanges press the ' +
              "game's Exchange button once."
            : 'Nothing can be pressed right now; the status line says why.';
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
        let tone = '#9ca3af';
        if (this.busy) statusText = 'Working… (selecting and filling in the exchange)';
        else if (this.pending) {
            statusText = `Exchange sent: waiting for ${this.pending.label} to reach your inventory…`;
        } else if (this.message) {
            statusText = this.message.text;
            tone = this.message.tone === 'warn' ? '#fbbf24' : '#9ca3af';
        } else if (steps.length === 0 && plan.levelTokensShort > 0) {
            statusText =
                `Nothing to buy or convert, but the levels need ${plan.levelTokensShort.toLocaleString()} more ` +
                'guild tokens, which only trials give.';
            tone = '#fbbf24';
        } else if (steps.length === 0) {
            statusText = 'Nothing to buy and nothing to convert: the plan is covered.';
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
        listTitle.style.cssText = 'color:#c4b5fd; font-weight:600; margin-bottom:3px;';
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
            const color = step === next ? '#e0e0e0' : step.blocked ? '#9ca3af' : '#9ca3af';
            row.style.cssText = `color:${color}; padding:1px 0;`;
            let text = `${marker} ${openerText(step)}${describeStep(step)}`;
            if (step.blocked) text += ` (${step.blocked.text})`;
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
        const buy = this.pendingBuy;
        if (buy && !steps.some((s) => s.kind === 'buy' && s.itemHrid === buy.itemHrid)) {
            const held = heldAtLevelZero(dataManager.getInventory?.() || [], buy.itemHrid);
            const bought = Math.max(0, held - buy.heldBefore);
            const row = document.createElement('div');
            row.className = 'mwi-shrine-walk-step';
            row.dataset.stepId = `bought:${buy.itemHrid}`;
            row.dataset.state = 'note';
            row.style.cssText = 'color:#fbbf24; padding:1px 0;';
            row.textContent =
                `⏸ ${buy.itemName}: bought ${bought.toLocaleString()} of ${buy.wanted.toLocaleString()} so far, ` +
                `${(buy.wanted - bought).toLocaleString()} still short (the plan now covers the rest another way)`;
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
        if (this.busy || this.pending) return 'busy';
        if (!this.isAllowed()) return 'aborted';
        this._checkCharacter();
        const { next, plan } = this.current(slot);
        if (!next || !plan) {
            this.rerender();
            return 'blocked';
        }
        this.message = null;

        if (next.kind === 'buy') {
            const heldBefore = heldAtLevelZero(dataManager.getInventory?.() || [], next.itemHrid);
            this.pendingBuy = { itemHrid: next.itemHrid, itemName: next.itemName, heldBefore, wanted: next.count };
            openShoppingList([{ itemHrid: next.itemHrid, name: next.itemName, count: next.count }], {
                heading: 'Shrine plan',
            });
            this._setMessage(
                `Opened the marketplace on ${next.itemName}: buy ${next.count.toLocaleString()}, then press Next step.`
            );
            this.rerender();
            return 'buy';
        }

        if (next.opener) return this._pressOpen(next);
        return this._pressExchange(next);
    }

    /**
     * The press before an exchange whose window is not open: close another color's window, or click this color's
     * tile in the Guild Shop. Client state only (no message to the server), and still one press for one action.
     * @param {Object} step - The exchange step, with `opener` 'open' or 'close'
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
            const tile = findCreditTiles().get(step.creditHrid);
            if (!tile) return fail(`Open Guild → Shop: the ${color} credit tile is not on screen.`);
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
/** What the press before an exchange does, said ahead of the exchange it leads to */
function openerText(step) {
    if (step.opener === 'open') return `open the ${shortName(step.creditName)} exchange, then `;
    if (step.opener === 'close') return `close the open exchange window, then `;
    return '';
}

export function describeStep(step) {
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
