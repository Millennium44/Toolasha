/**
 * Marketplace Custom Tabs Utility
 * Provides shared functionality for creating and managing custom marketplace tabs
 * Used by missing materials features (actions, houses, etc.)
 */

import dataManager from '../core/data-manager.js';
import webSocketHook from '../core/websocket.js';
import { formatWithSeparator, formatKMB } from './formatters.js';
import { getItemPriceInfo, onProfitPriceInputsChange } from './market-data.js';
import { isIronCowCharacter } from './ironcow-valuation.js';
import { GAME } from './selectors.js';
import { addStyles } from './dom.js';
import { hasCoarsePointer } from './mobile.js';

/**
 * What this module's API supports, for an outside caller to check before it
 * relies on a feature — rather than the only alternative, reading this file's
 * own source text for a keyword, which breaks the moment a build minifies or
 * renames anything.
 *
 * `tabOwner` is true as of the `owner` option on `createMaterialTab` /
 * `createClearAllTabsControl` and the matching `removeMaterialTabs({ owner })`
 * — an installed build older than that silently ignores an `owner` an outside
 * caller passes (unknown options are just extra object keys), so a caller that
 * wants scoped removal should check this rather than assume it. A fact about
 * the API's shape, not a version number: it never goes back to `false` once
 * shipped, and nothing here increments for changes that aren't "can I now pass
 * an owner and expect it to be honored."
 *
 * Frozen so a caller cannot accidentally (or a hostile one, deliberately)
 * mutate the flag a different caller reads next.
 */
export const CAPABILITIES = Object.freeze({
    tabOwner: true,
    // `insertTabInOrder(container, tab, key)` is published: a companion script can
    // place its own tab (key `'companion'`) in the fixed order instead of appending
    insertTabInOrder: true,
});

/**
 * Tabs currently watching their item for acquisition, keyed by the tab element,
 * value is `{ unsubscribe, onRetire }` — `unsubscribe` drops the
 * `webSocketHook.on('*', …)` subscription, `onRetire` is the caller's callback,
 * kept alongside it so a teardown path that never reaches the normal "item
 * acquired" flow (character switch) can still invoke it.
 * A tab in here is a tab `watchTabForAcquisition` is still tracking; removing it
 * from the map is how every retirement path — auto, manual dismiss, "× All",
 * marketplace close, character switch — agrees the watch is over.
 */
const acquisitionWatchers = new Map();

/**
 * The "show a ✓ for a moment, then remove the tab" timeout for a tab that just
 * got retired, keyed by tab, value is `{ timeoutId, onRetire }`. Tracked
 * separately from `acquisitionWatchers` so a dismiss that lands during the
 * brief ✓ window can cancel the pending removal and `onRetire` call instead of
 * racing them. `onRetire` is kept here too so a character switch that lands
 * inside this window can still hand it to the caller.
 */
const pendingRetireTimeouts = new Map();

/** How long the ✓ badge stays up before the tab is actually removed. */
const ACQUIRED_BADGE_DELAY_MS = 900;

/** Whether the character-switch teardown below has been hooked up yet. */
let characterSwitchHookRegistered = false;

/**
 * The material line each tab last drew and the badge HTML it drew, so its
 * `Missing: N · cost` tail can be re-priced without its owner: the cost follows
 * the pricing mode and the market feed, neither of which redraws a tab on its
 * own. The HTML is how a tab whose owner later drew its own badge (the house
 * panel's "Complete", the sell queue's count) is told apart and left alone.
 */
const tabMaterials = new WeakMap();

/** The badge span of a material tab. */
function badgeOf(tab) {
    return tab.querySelector('[class*="TabsComponent_badge"]');
}

/** Record what this module just drew on a tab. */
function rememberDrawn(tab, material) {
    tabMaterials.set(tab, { material, html: badgeOf(tab)?.innerHTML ?? null });
}

/** Whether the re-price hooks below have been hooked up yet. */
let priceHooksRegistered = false;

/** A pending re-price, so a burst of feed updates redraws once. */
let repriceTimer = null;

/**
 * Re-draw every material tab on screen from the line it last drew, so its
 * cost tail matches the current pricing mode and prices. Tabs showing their
 * brief ✓ before removal, and tabs whose badge or count no longer match what
 * this module drew (their owner redrew them), are left alone.
 */
function refreshMaterialTabCosts() {
    if (typeof document === 'undefined') return;
    for (const tab of document.querySelectorAll('[data-mwi-custom-tab="true"]')) {
        const drawn = tabMaterials.get(tab);
        if (!drawn || pendingRetireTimeouts.has(tab)) continue;
        if (badgeOf(tab)?.innerHTML !== drawn.html) continue;
        if (tab.getAttribute('data-missing-quantity') !== String(drawn.material.missing)) continue;
        updateTabBadge(tab, drawn.material);
    }
}

function scheduleMaterialTabReprice() {
    if (repriceTimer !== null) return;
    repriceTimer = setTimeout(() => {
        repriceTimer = null;
        refreshMaterialTabCosts();
    }, 250);
}

function ensurePriceHooks() {
    if (priceHooksRegistered) return;
    priceHooksRegistered = true;
    onProfitPriceInputsChange(scheduleMaterialTabReprice);
}

/**
 * Drop every acquisition watch — and its tab — when the character switches.
 *
 * A watcher's `check()` reads whatever `dataManager.getInventory()` currently
 * holds, which after a switch is the *new* character's inventory. Left alive, a
 * tab pinned for character A retires as "✓ Acquired" the moment character B's
 * init data arrives, if B happens to own the item. `character_switching` is
 * emitted (and awaited) before data-manager swaps `characterItems`, so tearing
 * down synchronously here means no watcher can ever see the wrong character's
 * inventory. Registered lazily by `watchTabForAcquisition` rather than at
 * import time, and only when the real dataManager (not a test stub) exposes
 * `on`.
 *
 * Pending ✓-window removals are cancelled too rather than left to fire into
 * the new character's session, but `onRetire` still fires for every tab torn
 * down here (immediately, with the tab, same as a normal retirement) — unlike
 * `onDismiss`, it carries no inventory state of its own, only "this tab is
 * gone now," which is exactly what a character switch makes true. A caller
 * that uses `onRetire` to prune its own bookkeeping array (as
 * `lab-sim-ui.js`'s `openPlanInMarketplace` does) would otherwise go stale
 * silently across a switch, same as the marketplace-tabs owner bug this fixes
 * alongside. `onDismiss` is a different, unrelated callback — it belongs to
 * `createMaterialTab`'s own dismiss (×) button and is not reachable from here.
 */
function retireAllWatchesForCharacterSwitch() {
    if (repriceTimer !== null) {
        clearTimeout(repriceTimer);
        repriceTimer = null;
    }
    const tabs = new Set([...acquisitionWatchers.keys(), ...pendingRetireTimeouts.keys()]);
    for (const tab of tabs) {
        const onRetire = acquisitionWatchers.get(tab)?.onRetire ?? pendingRetireTimeouts.get(tab)?.onRetire;
        unwatchTabAcquisition(tab);
        tab.remove();
        if (onRetire) onRetire(tab);
    }
}

function ensureCharacterSwitchHook() {
    if (characterSwitchHookRegistered) return;
    if (typeof dataManager.on !== 'function') return;
    characterSwitchHookRegistered = true;
    dataManager.on('character_switching', retireAllWatchesForCharacterSwitch);
}

/** How often the cleanup watchdog checks that its tabs are still on screen */
const POLL_MS = 3000;

/**
 * Create a custom material tab for the marketplace
 * @param {Object} material - Material data object
 * @param {string} material.itemHrid - Item HRID
 * @param {string} material.itemName - Display name for the item
 * @param {number} material.missing - Amount missing (0 if sufficient)
 * @param {number} [material.queued=0] - Amount reserved by queue
 * @param {boolean} material.isTradeable - Whether item can be traded
 * @param {HTMLElement} referenceTab - Tab element to clone structure from
 * @param {Function} onClickCallback - Callback when tab is clicked, receives (e, material)
 * @param {Object} [options] - Optional extras
 * @param {Function} [options.onDismiss] - Called with `material` when the tab's own
 *   dismiss (×) button is used, right before the tab is removed from the DOM. Lets a
 *   caller prune whatever list of its own it is keeping alongside the tab.
 * @param {string} [options.owner] - Which feature this tab belongs to. Stamped as
 *   `data-mwi-tab-owner` so `removeMaterialTabs({ owner })` can clear this caller's
 *   tabs without also clearing every other feature's — see that function's doc for
 *   why an owner-less tab is still swept by an owner-less (global) clear.
 * @param {Function} [options.onToggleOrders] - Called with `material` when the "on order" words of a line with
 *   `orderSwitch` are pressed. That press does nothing else
 * @returns {HTMLElement} Created tab element
 */
/**
 * The extra badge line naming who claimed the stock, when a material line
 * carries one.
 *
 * Only `calculateMaterialRequirements` attaches `reservedNote`, and only when
 * another owner's claim is what put the line short — so a tab built from a line
 * without one is the tab it has always been.
 *
 * @param {Object} material - A material line
 * @returns {string} An HTML fragment, or `''`
 */
function reservedBadgeLine(material) {
    if (!material?.reservedNote) return '';
    const escaped = String(material.reservedNote).replace(
        /[&<>"']/g,
        (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]
    );
    return `<div style="font-size: 0.7em; color: #e8a87c;">${escaped}</div>`;
}

/**
 * What buying the missing amount of a material costs, as a short tail for its
 * Missing line (` · 1.2M`), or '' when there is no honest figure: an unpriced
 * item (never shown as 0), an Iron Cow character (no market to buy from), or a
 * line with nothing missing. The unit price is the buy side of the player's
 * pricing mode off the order book, at the line's own enhancement level; a figure
 * built on the official value map rather than a live book is marked `~`.
 *
 * @param {Object} material - A material line
 * @returns {string} HTML-safe text, empty when nothing should be shown
 */
export function missingCostSuffix(material) {
    try {
        // Units already on a buy order are not costed again
        const missing = material?.missing - (material?.orderedUnits || 0);
        if (!material?.itemHrid || !(missing > 0) || material.isTradeable === false) return '';
        if (isIronCowCharacter()) return '';
        // A line that names its price is costed at it
        if (material.unitPrice > 0) return ` · ${formatKMB(material.unitPrice * missing)}`;
        const level = Math.max(0, Math.floor(Number(material.enhancementLevel) || 0));
        const info = getItemPriceInfo(material.itemHrid, {
            enhancementLevel: level,
            context: 'profit',
            side: 'buy',
            marketQuote: true,
        });
        if (!(info?.price > 0)) return '';
        // A line with only a maximum never costs more than that
        const capped = material.maxUnitPrice > 0 && material.maxUnitPrice < info.price;
        if (capped) return ` · ${formatKMB(material.maxUnitPrice * missing)}`;
        return ` · ${info.estimated ? '~' : ''}${formatKMB(info.price * missing)}`;
    } catch (error) {
        console.error('[MarketplaceTabs] Could not price a missing line:', error);
        return '';
    }
}

/**
 * What to call a material line on its tab.
 *
 * A line may name an enhancement level — the piece a refinement is made FROM,
 * or a gear swap from the simulators' Upgrade tab — and the tab then opens that
 * level's order book. Saying the level is what stops the tab reading as the +0
 * item whose price is a fifth of what is about to be spent.
 *
 * @param {Object} material - A material line
 * @returns {string} Title-cased name, with `+N` when the line names a level
 */
export function materialTabName(material) {
    const titleCase = String(material?.itemName || '')
        .split(' ')
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
        .join(' ');
    const level = Math.max(0, Math.floor(Number(material?.enhancementLevel) || 0));
    // A caller's name may already end in its level
    return level > 0 && !titleCase.endsWith(` +${level}`) ? `${titleCase} +${level}` : titleCase;
}

const ORDER_SWITCH = '[data-mwi-order-switch]';

/**
 * The words of a status line that switch the line's open orders off and on again. Nothing reaches above them: the
 * item name is there, and a press on it opens the item. Under a cursor the padding below is the tap area and the
 * matching negative margin keeps the tab its height; a finger needs a real 32 px box, which the tab grows for. In the
 * middle of a line that wraps, such a box leaves a hole and a stray dot, so a finger gets it on a line of its own.
 */
function orderSwitch(material, text) {
    if (!material.orderSwitch) return text;
    const title = material.ordersOff
        ? 'Press to count your buy orders for this item again'
        : 'Press to stop counting your buy orders for this item on this list';
    const area = hasCoarsePointer()
        ? 'min-height:32px; line-height:32px; padding:0 6px; vertical-align:top;'
        : 'padding:0 6px 12px; margin:0 -6px -12px;';
    return (
        `<span data-mwi-order-switch role="button" tabindex="0" title="${title}" style="display:inline-block; ` +
        `position:relative; ${area} cursor:pointer; text-decoration:underline dotted;">${text}</span>`
    );
}

/**
 * The colored status line of a material tab. `orderedUnits` is how many of the missing units are already on the
 * player's own buy orders, for a line that counts them. `orderSwitch` makes the words about orders pressable, and
 * `ordersOff` says open orders are being left out.
 * @param {Object} material - A material line
 * @returns {{statusColor: string, statusText: string}}
 */
function materialStatus(material) {
    if (!material.isTradeable) return { statusColor: '#888888', statusText: 'Not Tradeable' };
    if (!(material.missing > 0)) {
        return { statusColor: '#4ade80', statusText: `Sufficient (${formatWithSeparator(material.required)})` };
    }
    const ordered = material.orderedUnits || 0;
    if (ordered >= material.missing) {
        const words = `On order: ${formatWithSeparator(material.missing)}`;
        return { statusColor: '#60a5fa', statusText: orderSwitch(material, words) };
    }
    // Show queued amount if any materials are reserved by queue
    const queuedText = material.queued > 0 ? ` (${formatWithSeparator(material.queued)} Q'd)` : '';
    const ownLine = Boolean(material.orderSwitch) && hasCoarsePointer();
    const join = ownLine ? '<br>' : ' · ';
    const orderedText =
        ordered > 0 ? `${join}${orderSwitch(material, `${formatWithSeparator(ordered)} on order`)}` : '';
    const offText = material.ordersOff ? `${join}${orderSwitch(material, 'not counted')}` : '';
    const costText = missingCostSuffix(material);
    return {
        statusColor: '#ef4444',
        statusText:
            `Missing: ${formatWithSeparator(material.missing - ordered)}${queuedText}` +
            (ownLine ? costText + orderedText : orderedText + costText) +
            offText,
    };
}

/** The attributes beside the badge: units on order for other readers, and the line's price terms as a tooltip */
function markMaterialTab(tab, material) {
    if (material.orderedUnits > 0) tab.setAttribute('data-on-order', String(material.orderedUnits));
    else tab.removeAttribute('data-on-order');
    // The game gives a tab a fixed height, which would cut off the finger-sized switch
    if (material.orderSwitch && hasCoarsePointer()) {
        tab.style.height = 'auto';
        tab.style.maxHeight = 'none';
    }
    // Only a tooltip this put there is taken away again: a caller's own stays
    if (material.lineTitle) {
        tab.title = material.lineTitle;
        tab.setAttribute('data-mwi-line-title', 'true');
    } else if (tab.hasAttribute('data-mwi-line-title')) {
        tab.removeAttribute('title');
        tab.removeAttribute('data-mwi-line-title');
    }
}

export function createMaterialTab(material, referenceTab, onClickCallback, options = {}) {
    // Clone reference tab structure
    const tab = referenceTab.cloneNode(true);

    // Mark as custom tab for later identification
    tab.setAttribute('data-mwi-custom-tab', 'true');
    tab.setAttribute('data-item-hrid', material.itemHrid);
    tab.setAttribute('data-missing-quantity', material.missing.toString());
    if (options.owner) tab.setAttribute('data-mwi-tab-owner', options.owner);
    ensurePriceHooks();

    // Red: missing. Blue: on order. Green: sufficient. Gray: not tradeable
    const { statusColor, statusText } = materialStatus(material);
    markMaterialTab(tab, material);

    // Update text content
    const badgeSpan = tab.querySelector('[class*="TabsComponent_badge"]');
    if (badgeSpan) {
        const titleCaseName = materialTabName(material);

        badgeSpan.innerHTML = `
            <div style="text-align: center;">
                <div>${titleCaseName}</div>
                <div style="font-size: 0.75em; color: ${statusColor};">
                    ${statusText}
                </div>
                ${reservedBadgeLine(material)}
            </div>
        `;
    }

    // Gray out if not tradeable
    if (!material.isTradeable) {
        tab.style.opacity = '0.5';
        tab.style.cursor = 'not-allowed';
    }

    // Remove selected state
    tab.classList.remove('Mui-selected');
    tab.setAttribute('aria-selected', 'false');
    tab.setAttribute('tabindex', '-1');

    // Add click handler
    tab.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();

        if (e.target.closest?.(ORDER_SWITCH)) {
            // The second click of a double click would only switch it back
            if (!(e.detail > 1)) options.onToggleOrders?.(material);
            return;
        }

        if (!material.isTradeable) {
            // Not tradeable - do nothing
            return;
        }

        // Call the provided callback
        if (onClickCallback) {
            onClickCallback(e, material);
        }
    });

    tab.addEventListener('keydown', (e) => {
        if ((e.key !== 'Enter' && e.key !== ' ') || !e.target.closest?.(ORDER_SWITCH)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;
        options.onToggleOrders?.(material);
        // The redraw replaced the words that had focus
        tab.querySelector(ORDER_SWITCH)?.focus();
    });

    attachDismissButton(tab, material, options.onDismiss);
    rememberDrawn(tab, { ...material });

    return tab;
}

/**
 * Pin a small × in the corner of a tab, visible on hover, that removes just that
 * tab. It never got one, which is why the fix for "I don't want this pinned
 * anymore" was always "wait for the whole strip to be replaced or the
 * marketplace to close" — the only two things that called `removeMaterialTabs`.
 *
 * @param {HTMLElement} tab - Tab element (mutated in place)
 * @param {Object} material - The material this tab represents, handed to `onDismiss`
 * @param {Function} [onDismiss] - Called with `material` right before the tab is removed
 */
function attachDismissButton(tab, material, onDismiss) {
    // Absolute-positioned inside the tab, so the tab needs to anchor it. MUI tabs
    // are not positioned by default; only take over `position` when nothing else
    // already claimed it.
    if (!tab.style.position) {
        tab.style.position = 'relative';
    }

    const dismissBtn = document.createElement('span');
    dismissBtn.setAttribute('data-mwi-tab-dismiss', 'true');
    dismissBtn.title = 'Remove this tab';
    dismissBtn.textContent = '×';
    dismissBtn.style.cssText = `
        position: absolute;
        top: 1px;
        right: 1px;
        width: 14px;
        height: 14px;
        line-height: 13px;
        text-align: center;
        font-size: 12px;
        font-weight: 700;
        border-radius: 50%;
        color: #ddd;
        background: rgba(0, 0, 0, 0.45);
        cursor: pointer;
        opacity: 0;
        transition: opacity 0.12s ease;
        z-index: 1;
    `;

    tab.addEventListener('mouseenter', () => {
        dismissBtn.style.opacity = '1';
    });
    tab.addEventListener('mouseleave', () => {
        dismissBtn.style.opacity = '0';
    });

    dismissBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        unwatchTabAcquisition(tab);
        if (onDismiss) onDismiss(material);
        tab.remove();
    });

    tab.appendChild(dismissBtn);
}

/**
 * Build a small "clear all" control shaped like the other tabs, so it sits in the
 * strip rather than floating above it. Clicking it removes every custom material
 * tab currently pinned (the same set `removeMaterialTabs` clears) — including
 * itself, since it is tagged `data-mwi-custom-tab` too.
 *
 * @param {HTMLElement} referenceTab - Tab element to clone structure from
 * @param {Function} [onClearAll] - Called after the tabs are removed, so a caller
 *   can prune whatever list of its own it was keeping alongside them
 * @param {Object} [options] - Optional extras
 * @param {string} [options.owner] - Same meaning as `createMaterialTab`'s `owner`:
 *   stamped on this control so an owner-scoped `removeMaterialTabs({ owner })`
 *   sweeps up a caller's *previous* "× All" control on rebuild, not just its
 *   material tabs. The control's own click always clears every owner's tabs —
 *   see `removeMaterialTabs` for why "× All" stays a global gesture regardless
 *   of who drew the button.
 * @returns {HTMLElement} The control element, not yet attached anywhere
 */
export function createClearAllTabsControl(referenceTab, onClearAll, options = {}) {
    const control = referenceTab.cloneNode(true);

    control.setAttribute('data-mwi-custom-tab', 'true');
    control.setAttribute('data-mwi-clear-all-tab', 'true');
    if (options.owner) control.setAttribute('data-mwi-tab-owner', options.owner);
    control.classList.remove('Mui-selected');
    control.setAttribute('aria-selected', 'false');
    control.setAttribute('tabindex', '-1');
    control.title = 'Clear all pinned tabs';
    control.style.opacity = '0.7';
    control.style.flex = '0 0 auto';

    const badgeSpan = control.querySelector('[class*="TabsComponent_badge"]');
    if (badgeSpan) {
        badgeSpan.innerHTML = `
            <div style="text-align: center; font-weight: 700; font-size: 13px;">
                &times; All
            </div>
        `;
    }

    control.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        removeMaterialTabs();
        if (onClearAll) onClearAll();
    });

    return control;
}

/**
 * Append a `createClearAllTabsControl` to `container`, unless one is already
 * there. Kept idempotent so callers can invoke it every time they add tabs
 * without needing to track whether they already have one.
 *
 * @param {HTMLElement} container - The visible tab bar
 * @param {HTMLElement} referenceTab - Tab element to clone structure from
 * @param {Function} [onClearAll] - Forwarded to `createClearAllTabsControl`
 * @param {Object} [options] - Forwarded to `createClearAllTabsControl` (e.g. `owner`)
 */
export function ensureClearAllTabsControl(container, referenceTab, onClearAll, options = {}) {
    if (!container || container.querySelector('[data-mwi-clear-all-tab="true"]')) return;
    insertTabInOrder(container, createClearAllTabsControl(referenceTab, onClearAll, options), 'close-all');
}

/**
 * The attribute `insertTabInOrder` stamps on a tab it places, and reads back
 * off every tab already in the strip to decide where a new one belongs. A
 * label is not a safe key: the game's own tabs and ours both carry counts and
 * badges in their text (`My Listings0`, `Overbid 3`), so two features racing to
 * add "the same" tab by name alone would either duplicate it or misfile it.
 * The key is a plain string a feature picks once, e.g. `'ledger'`, and is
 * unrelated to the tab's visible text.
 */
const TAB_ORDER_ATTR = 'data-mwi-tab-key';

/**
 * The fixed left-to-right order the tabs after the game's own are kept in.
 *
 * `'companion'` is a tab another userscript adds through this function, ranked first after the game's own tabs.
 * `'history'` is the price-history toggle. `'material'` is every pinned item
 * tab (Missing Materials, house, guild shrine, lab plan, shopping list, sell
 * queue) and the small indicators beside them; they keep the order they were
 * pinned in. `'return'`, `'next'` and `'close-all'` close the row, in that order.
 *
 * A key with no entry here (or no key at all) ranks as `'material'`.
 */
const TAB_ORDER = [
    'companion',
    'market-history',
    'ledger',
    'stale',
    'overbid',
    'bulk-sell',
    'history',
    'material',
    'return',
    'next',
    'close-all',
];

/** Where a tab with no recognizable key sorts: with the pinned material tabs. */
const DEFAULT_RANK = TAB_ORDER.indexOf('material');

/**
 * @param {string|null|undefined} key
 * @returns {number} The key's position in `TAB_ORDER`; an unknown or missing key ranks with the pinned material tabs.
 */
function tabRank(key) {
    const index = key ? TAB_ORDER.indexOf(key) : -1;
    return index === -1 ? DEFAULT_RANK : index;
}

/**
 * The ordering key of one of our tabs, read from its markers: an explicit
 * `data-mwi-tab-key`, else the "x All"
 * control's marker, else null (a pinned material tab or indicator).
 * @param {Element} el
 * @returns {string|null}
 */
function tabKeyOf(el) {
    const explicit = el.getAttribute(TAB_ORDER_ATTR);
    if (explicit) return explicit;
    if (el.hasAttribute('data-mwi-clear-all-tab')) return 'close-all';
    return null;
}

/**
 * Whether `el` is one of ours (a tab this module or a feature built, or one
 * companion script's tab) as opposed to one of the game's own. Matched by marker
 * attribute rather than visible text so a game tab whose label happens to
 * contain "Ledger" (it never has, but nothing guarantees it never will) can't
 * be mistaken for one of ours, and so a game tab is never a candidate for
 * repositioning.
 * @param {Element} el
 * @returns {boolean}
 */
function isOwnTab(el) {
    return (
        el.hasAttribute(TAB_ORDER_ATTR) ||
        el.hasAttribute('data-mwi-custom-tab') ||
        el.hasAttribute('data-mwi-shrine-tab')
    );
}

/** Id of the one stylesheet that lets a strip carrying our tabs wrap. */
export const TAB_STRIP_WRAP_STYLE_ID = 'toolasha-tab-strip-wrap';

/**
 * The rule. Scoped with `:has()` to a strip that currently holds one of our
 * tabs (the same markers `isOwnTab` reads), so it reverts by itself the
 * moment the last of them is removed, by whichever path removes it: a feature's
 * disable(), `removeMaterialTabs`, a dismiss button, or the game rebuilding the
 * strip. Nothing is written onto the game's element, so nothing needs undoing.
 * A browser without `:has()` drops the rule and keeps the old single row.
 */
const TAB_STRIP_WRAP_CSS = `
    .MuiTabs-flexContainer[role="tablist"]:has(> [${TAB_ORDER_ATTR}], > [data-mwi-custom-tab], > [data-mwi-shrine-tab]) {
        flex-wrap: wrap;
    }
`;

/**
 * Let a tab strip we add tabs to wrap onto a second row.
 *
 * The marketplace's own tab strip is a MUI `Tabs` the game renders without its
 * `isWrappable` option (every other crowded strip in the game has it), so its
 * scroller carries MUI's inline `overflow: hidden` and nothing in it scrolls.
 * With our persistent tabs added (Market History, Ledger, Stale, Bulk Sell) the
 * row is ~500px of tabs; a phone's marketplace window is ~345–375px, so the
 * tabs past the right edge were clipped away with no way to reach them.
 * Wrapping is the game's own answer (`TabsComponent_wrap` sets exactly this
 * on the flex container); a desktop-width strip never needs a second row, so
 * nothing changes there.
 *
 * MUI's `.MuiTabs-indicator` is placed from the selected tab's offsetLeft and
 * knows nothing of rows, but the game hides it in every TabsComponent strip
 * (`TabsComponent_tabsContainer [class*=MuiTabs-root] [class*=MuiTabs-indicator]
 * {display:none}`) and marks the selected tab by its background instead; the
 * scroller has no fixed height, so it grows to show the second row. Both
 * measured with a second-row tab selected, in Firefox, Chromium and WebKit.
 */
function allowTabStripToWrap() {
    if (typeof document === 'undefined' || document.getElementById(TAB_STRIP_WRAP_STYLE_ID)) return;
    addStyles(TAB_STRIP_WRAP_CSS, TAB_STRIP_WRAP_STYLE_ID);
}

/**
 * Insert `tab` into `container` at its preferred position instead of
 * appending, so the marketplace tab strip reads in a fixed left-to-right
 * order — `Market History`, `Ledger`, `Stale`, `Bulk Sell`, then anything
 * else in the order it arrived — no matter which feature's `ensureTabExists`
 * happens to run first or how many times a `MutationObserver` re-runs it
 * after the game rebuilds the strip.
 *
 * The game's own tabs (`Market Listings`, `My Listings`) are never inspected
 * for repositioning, never detached, and never re-appended — only elements
 * already marked as ours (`data-mwi-tab-key`, `data-mwi-custom-tab`, or
 * `data-mwi-shrine-tab`) are candidates to insert before. Because the game
 * always adds its own tabs first and this function never moves anything that
 * isn't already one of ours, our tabs settle after the game's regardless of
 * call order.
 *
 * Idempotent: if `tab` is already exactly where this ordering puts it — right
 * before the same next sibling, or already last when nothing should follow it
 * — nothing is touched. A `MutationObserver` calling this on every rebuild
 * does not thrash the DOM once the strip has converged.
 *
 * @param {HTMLElement} container - The tab strip (from `visibleTabsContainer`)
 * @param {HTMLElement} tab - The tab to place. Mutated: stamped with `key` via
 *   `data-mwi-tab-key` when `key` is given.
 * @param {string} [key] - Stable identifier from `TAB_ORDER`, e.g. `'ledger'`.
 *   Omit for a tab that should sort after every named tab, in arrival order
 *   (what every `createMaterialTab` pinned tab already wants, and what an
 *   unrecognized tab — including one added by a companion script through this
 *   module's published surface — gets automatically without special-casing it).
 */
export function insertTabInOrder(container, tab, key) {
    if (!container || !tab) return;
    if (key) tab.setAttribute(TAB_ORDER_ATTR, key);
    allowTabStripToWrap();

    const myRank = tabRank(tabKeyOf(tab));
    // Already where the order allows: leave it. Without this a pinned tab
    // re-inserted among peers of its own rank would move behind them on
    // every pass.
    if (tab.parentElement === container && isInPlace(container, tab, myRank)) {
        settleOwnTabs(container);
        return;
    }
    let nextSibling = null;
    let seenOwnTab = false;
    for (const el of container.children) {
        if (el === tab) continue;

        if (!isOwnTab(el)) {
            // A tab that is neither ours nor the game's: another script adds one
            // to this same strip. It carries none of our markers, so it cannot be
            // ranked — but it must still be ordered AFTER our named tabs, or a
            // keyed tab arriving later appends past it and the strip reads
            // "Market History, <theirs>, Ledger, Stale" (observed in game).
            //
            // The game's own tabs are told apart from a foreign one by position
            // rather than by label: the game renders its tabs before anything is
            // injected, so a non-ours tab with none of ours before it is the
            // game's and is skipped, while one that follows a tab of ours was
            // injected and ranks unnamed. Matching on text would put our tabs in
            // front of a game tab the day the game renames one.
            if (!seenOwnTab) continue;
            if (myRank < DEFAULT_RANK) {
                nextSibling = el;
                break;
            }
            continue;
        }

        seenOwnTab = true;
        if (tabRank(tabKeyOf(el)) > myRank) {
            nextSibling = el;
            break;
        }
    }

    if (nextSibling) {
        if (tab.nextElementSibling !== nextSibling || tab.parentElement !== container) {
            container.insertBefore(tab, nextSibling);
        }
    } else if (tab.parentElement !== container || container.lastElementChild !== tab) {
        container.appendChild(tab);
    }

    settleOwnTabs(container);
}

/**
 * Whether a tab already in the strip sits where the order allows: no tab of
 * ours ranked after it comes before it, none ranked before it comes after it,
 * and a named tab is not behind a foreign tab that follows one of ours.
 * @param {HTMLElement} container
 * @param {HTMLElement} tab - A child of `container`
 * @param {number} myRank - The tab's rank
 * @returns {boolean}
 */
function isInPlace(container, tab, myRank) {
    let before = true;
    let seenOwnTab = false;
    for (const el of container.children) {
        if (el === tab) {
            before = false;
            continue;
        }
        if (!isOwnTab(el)) {
            if (before && seenOwnTab && myRank < DEFAULT_RANK) return false;
            continue;
        }
        seenOwnTab = true;
        const rank = tabRank(tabKeyOf(el));
        if (before ? rank > myRank : rank < myRank) return false;
    }
    return true;
}

/**
 * Put every tab of ours (and a companion script's) that is out of order back in
 * order, so a tab that landed in the wrong place by another route (an older
 * companion build that appends its own, a feature that mounted before this
 * ordering existed) is settled by the next insert.
 *
 * Only our own tabs move: they swap among the slots they already occupy, so the
 * game's tabs, and any foreign tab, keep their exact positions. Equal ranks keep
 * their DOM order, which is what keeps pinned material tabs in the order they
 * were pinned. Does nothing when the order is already right.
 * @param {HTMLElement} container
 */
function settleOwnTabs(container) {
    const children = Array.from(container.children);
    const slots = [];
    const own = [];
    children.forEach((el, index) => {
        if (isOwnTab(el)) {
            slots.push(index);
            own.push(el);
        }
    });
    const sorted = own.slice().sort((a, b) => tabRank(tabKeyOf(a)) - tabRank(tabKeyOf(b)));
    if (sorted.every((el, i) => el === own[i])) return;

    const target = children.slice();
    slots.forEach((slot, i) => {
        target[slot] = sorted[i];
    });
    target.forEach((el, i) => {
        if (container.children[i] !== el) container.insertBefore(el, container.children[i] || null);
    });
}

/**
 * The marketplace tab bar you can actually see.
 *
 * There can be more than one. The marketplace opens as a popout over whatever
 * you were doing, and the full marketplace page keeps its own tab bar in the
 * document behind it — so `querySelector` returns whichever comes first, which
 * is frequently the hidden one. Tabs added there are added correctly and are
 * invisible, which is the worst shape a bug can take: nothing appears, and
 * visiting the real marketplace first "fixes" it by making the bar that was
 * already being picked the one on screen.
 *
 * Every candidate is checked and the displayed one wins.
 *
 * The strip is found by the label first and, failing that (a game client in
 * another language), by sitting inside the marketplace panel with at least two tabs.
 *
 * @param {string} [contains] - Text a tab must contain, to tell a marketplace bar
 *   from any other tab strip on the page. The positional fallback applies only to the default
 * @returns {HTMLElement|null} The visible tab bar
 */
export function visibleTabsContainer(contains = 'My Listings') {
    const strips = Array.from(document.querySelectorAll('.MuiTabs-flexContainer[role="tablist"]'));
    const onScreen = (container) => {
        // `offsetParent` is null under any `display: none` ancestor, which is how
        // the game parks the panel you are not looking at
        if (container.offsetParent === null) return false;
        return Boolean(container.getBoundingClientRect().width);
    };

    // The English label is the exact match and goes first
    for (const container of strips) {
        if (contains && !Array.from(container.children).some((tab) => tab.textContent.includes(contains))) continue;
        if (onScreen(container)) return container;
    }

    // A game client in another language has no such label, so fall back to where the strip sits: the marketplace's
    // own tab strip is inside its panel (the class every marketplace feature already keys on) and holds several tabs
    if (contains === 'My Listings') {
        for (const container of strips) {
            if (!container.closest(GAME.MARKETPLACE_PANEL)) continue;
            if (Array.from(container.children).filter((tab) => tab.getAttribute('role') === 'tab').length < 2) continue;
            if (onScreen(container)) return container;
        }
    }
    return null;
}

/**
 * Attach (once) a delegated click listener to a tab strip that fires when the
 * user picks a *different* native tab — meaning "never mind, I'm not buying
 * that", which is when a quantity armed for a pinned material tab should be
 * dropped.
 *
 * Matches on `[role="tab"]` rather than any `button`. Tab strips this is used
 * on (the marketplace's, the Tester shop's) also hold action buttons in the
 * same row — "+ New Buy Listing" / "+ New Sell Listing" are `Button_buy` /
 * `Button_sell` components, not MUI Tabs, so they carry no `role="tab"`.
 * Matching on `button` used to catch those too and clear the just-armed
 * quantity a beat before their dialog opened, so the buy dialog you reached by
 * clicking "+ New Buy Listing" right after a missing-material tab always
 * landed on the default quantity of 1 instead of the missing count.
 *
 * Idempotent via `data-mwi-delegated-listener`, so a caller that rebuilds its
 * tabs on every open (as the missing-materials features do) never stacks a
 * second listener on the same container.
 *
 * @param {HTMLElement} tabsContainer - The tab strip to delegate from
 * @param {Function} onOtherTabClick - Called with no args when a genuine other tab is clicked
 */
export function attachRegularTabClearListener(tabsContainer, onOtherTabClick) {
    if (!tabsContainer || tabsContainer.hasAttribute('data-mwi-delegated-listener')) return;
    tabsContainer.setAttribute('data-mwi-delegated-listener', 'true');
    tabsContainer.addEventListener('click', (e) => {
        const clickedTab = e.target.closest('[role="tab"]');
        if (clickedTab && !clickedTab.hasAttribute('data-mwi-custom-tab')) {
            onOtherTabClick();
        }
    });
}

/**
 * Remove custom material tabs from the marketplace.
 *
 * With no `owner`, this removes every custom tab regardless of who drew it —
 * the deliberately global "clear everything" gesture the "× All" control
 * (`createClearAllTabsControl`) is built for, and the shape every caller of
 * this function used before owners existed. Passing an `owner` narrows the
 * sweep to tabs stamped with that same owner by `createMaterialTab` or
 * `createClearAllTabsControl`, so one feature rebuilding or tearing down its
 * own strip does not take another feature's pinned tabs with it — the bug
 * this option exists to fix (missing-materials and the shopping list both
 * called the unscoped version, so closing one cleared the other's tabs too).
 *
 * A tab created without an `owner` carries no `data-mwi-tab-owner` attribute
 * and so only ever matches the unscoped (global) call, never an owner-scoped
 * one — the same as before this option existed.
 *
 * @param {Object} [options]
 * @param {string} [options.owner] - Only remove tabs stamped with this owner.
 *   Omit for the previous "remove everything" behavior.
 */
export function removeMaterialTabs(options = {}) {
    const { owner } = options;
    const selector = owner
        ? `[data-mwi-custom-tab="true"][data-mwi-tab-owner="${owner}"]`
        : '[data-mwi-custom-tab="true"]';
    const customTabs = document.querySelectorAll(selector);
    customTabs.forEach((tab) => {
        unwatchTabAcquisition(tab);
        tab.remove();
    });
}

/**
 * Remove all shrine-specific material tabs from the marketplace
 */
export function removeShrineMarketTabs() {
    document.querySelectorAll('[data-mwi-shrine-tab="true"]').forEach((tab) => tab.remove());
}

/**
 * Update the badge content and quantity attribute on an existing material tab
 * @param {HTMLElement} tab - Tab element created by createMaterialTab
 * @param {Object} update - Updated material data; without an itemHrid it is merged over the tab's last line
 * @param {string} update.itemName - Display name
 * @param {number} update.missing - Current missing quantity
 * @param {number} [update.required] - Total required quantity
 * @param {boolean} update.isTradeable - Whether tradeable
 * @param {number} [update.queued] - Queued quantity
 */
export function updateTabBadge(tab, update) {
    const badgeSpan = tab.querySelector('[class*="TabsComponent_badge"]');
    if (!badgeSpan) return;

    // A full line (with its itemHrid) replaces the last one. A partial update
    // (the acquisition watch passes only counts and a name) keeps the item,
    // level and owner note the tab was built with, so its cost tail and +N stay.
    const material = update?.itemHrid ? { ...update } : { ...tabMaterials.get(tab)?.material, ...update };

    const { statusColor, statusText } = materialStatus(material);
    markMaterialTab(tab, material);

    const titleCaseName = materialTabName(material);

    badgeSpan.innerHTML = `
        <div style="text-align: center;">
            <div>${titleCaseName}</div>
            <div style="font-size: 0.75em; color: ${statusColor};">
                ${statusText}
            </div>
            ${reservedBadgeLine(material)}
        </div>
    `;

    tab.setAttribute('data-missing-quantity', material.missing.toString());
    rememberDrawn(tab, material);

    if (!material.isTradeable) {
        tab.style.opacity = '0.5';
        tab.style.cursor = 'not-allowed';
    } else {
        tab.style.opacity = '1';
        tab.style.cursor = 'pointer';
    }
}

/**
 * Setup marketplace cleanup observer
 * Watches for marketplace panel removal and calls cleanup callback
 * @param {Function} onCleanup - Callback when marketplace closes, receives no args
 * @param {Array} tabsArray - Array reference to track tabs (will be checked for length)
 * @returns {Function} Unregister function to stop observing
 */
export function setupMarketplaceCleanupObserver(onCleanup, tabsArray) {
    let pollInterval = null;

    function poll() {
        if (!tabsArray || tabsArray.length === 0) return;
        // Nobody can navigate away from a tab they are not looking at, and every
        // check below is a layout read
        if (document.hidden) return;

        // If custom tabs were removed from DOM, clean up
        const hasCustomTabsInDOM = tabsArray.some((tab) => document.body.contains(tab));
        if (!hasCustomTabsInDOM) {
            if (onCleanup) onCleanup();
            return;
        }

        // If the panel the tabs sit in is hidden (navigated away), clean up.
        // Read off the tabs themselves rather than the marketplace panel, so
        // tabs pinned into the Shop's strip (the Tester shop hand-off) are
        // governed the same way: out of view is out of play
        const anyVisible = tabsArray.some((tab) => tab.offsetParent !== null);
        if (!anyVisible) {
            if (onCleanup) onCleanup();
            return;
        }
        const marketplacePanel = document.querySelector(GAME.MARKETPLACE_PANEL);
        const subPanelContainer = marketplacePanel?.closest(GAME.SUBPANEL_CONTAINER);
        const inMarketplace = tabsArray.some((tab) => marketplacePanel?.contains(tab));
        if (inMarketplace && subPanelContainer && getComputedStyle(subPanelContainer).display === 'none') {
            if (onCleanup) onCleanup();
        }
    }

    // Three seconds rather than one: every pass forces layout (`offsetParent` per
    // tab, then `getComputedStyle` on the sub-panel container), and the thing it
    // is waiting for is a person navigating away — noticing that a couple of
    // seconds later costs nothing, since the tabs are already off screen by then.
    pollInterval = setInterval(poll, POLL_MS);

    return () => {
        if (pollInterval) {
            clearInterval(pollInterval);
            pollInterval = null;
        }
    };
}

/**
 * A "↩ Return" tab in the marketplace's tab strip, leading back to the window that sent the player there. Each caller
 * has its own `owner`, so two callers' tabs stand side by side and clearing one leaves the other.
 *
 * @param {Object} options
 * @param {string} options.owner - Stamped on the tab; only this owner's tab is removed by `clear`
 * @param {string} options.attribute - A `data-` attribute marking the caller's tab
 * @param {(fn: Function, ms: number) => void} [options.schedule] - Waits for the strip on the caller's timers
 * @returns {{arm: (tab: {label: string, onPress: Function}) => Promise<void>, clear: () => void,
 *   armed: boolean}} `arm` puts the tab up once the strip exists, replacing an earlier one
 */
export function createMarketplaceReturnTab({ owner, attribute, schedule = (fn, ms) => setTimeout(fn, ms) }) {
    let token = 0;
    let current = null;
    let stopWatching = null;

    function clear() {
        token++;
        stopWatching?.();
        stopWatching = null;
        removeMaterialTabs({ owner });
        current?.remove();
        current = null;
    }

    async function arm({ label, onPress }) {
        clear();
        const mine = ++token;
        let container = visibleTabsContainer();
        for (let i = 0; i < 30 && !container; i++) {
            await new Promise((resolve) => {
                schedule(resolve, 100);
            });
            if (mine !== token) return;
            container = visibleTabsContainer();
        }
        if (mine !== token || !container) return;
        // "My Listings" by name first; any native tab on a client in another language, since only its look is copied
        const native = Array.from(container.children).filter((tab) => !tab.hasAttribute('data-mwi-custom-tab'));
        const reference = native.find((tab) => tab.textContent?.includes('My Listings')) || native[native.length - 1];
        if (!reference) return;

        const tab = reference.cloneNode(true);
        tab.setAttribute('data-mwi-custom-tab', 'true');
        tab.setAttribute('data-mwi-tab-owner', owner);
        tab.setAttribute(attribute, 'true');
        tab.classList.remove('Mui-selected');
        tab.setAttribute('aria-selected', 'false');
        tab.setAttribute('tabindex', '-1');
        const badge = tab.querySelector('[class*="TabsComponent_badge"]') || tab;
        badge.textContent = '';
        const box = document.createElement('div');
        box.style.textAlign = 'center';
        const top = document.createElement('div');
        top.textContent = '↩ Return';
        const sub = document.createElement('div');
        sub.style.cssText = 'font-size: 0.75em; color: #60a5fa;';
        sub.textContent = label;
        box.append(top, sub);
        badge.appendChild(box);
        tab.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            onPress();
        });

        container.style.flexWrap = 'wrap';
        insertTabInOrder(container, tab, 'return');
        current = tab;
        // Leaving the marketplace (or another feature's "clear all") retires the tab
        stopWatching = setupMarketplaceCleanupObserver(clear, [tab]);
    }

    return {
        arm,
        clear,
        get armed() {
            return Boolean(current || stopWatching);
        },
    };
}

/**
 * Get game object via React fiber
 * @returns {Object|null} Game component instance
 */
function getGameObject() {
    const rootEl = document.getElementById('root');
    const rootFiber = rootEl?._reactRootContainer?.current || rootEl?._reactRootContainer?._internalRoot?.current;
    if (!rootFiber) return null;

    function find(fiber) {
        if (!fiber) return null;
        if (fiber.stateNode?.handleGoToMarketplace) return fiber.stateNode;
        return find(fiber.child) || find(fiber.sibling);
    }

    return find(rootFiber);
}

/**
 * Whether an item may be opened in the Marketplace. The game only links tradable
 * items (untradable ones carry no `isTradable` field at all); opening one would
 * expose listing dialogs the game never offers for it. Unknown items are allowed.
 * @param {string} itemHrid - Item HRID
 * @returns {boolean} False when the item is known and not tradable
 */
export function canOpenInMarketplace(itemHrid) {
    const itemDetails = dataManager.getItemDetails(itemHrid);
    return !itemDetails || itemDetails.isTradable === true;
}

/**
 * Navigate to marketplace for a specific item. Untradable items are refused.
 * @param {string} itemHrid - Item HRID to navigate to
 * @param {number} enhancementLevel - Enhancement level (default 0)
 * @returns {boolean} True when the native Marketplace handler was invoked
 */
export function navigateToMarketplace(itemHrid, enhancementLevel = 0) {
    if (!canOpenInMarketplace(itemHrid)) return false;
    const game = getGameObject();
    if (game?.handleGoToMarketplace) {
        game.handleGoToMarketplace(itemHrid, enhancementLevel);
        return true;
    }
    return false;
    // Silently fail if game API unavailable - feature still provides value without auto-navigation
}

// Lets a link builder (linkToMarketplace) skip an item the Marketplace would refuse, instead of
// drawing a pointer and a tooltip over a click that does nothing
navigateToMarketplace.canOpen = canOpenInMarketplace;

/**
 * How many of `itemHrid` at `enhancementLevel` currently sit in inventory.
 *
 * `characterItems` rows carry an `enhancementLevel` field for anything that can
 * be enhanced (0/absent otherwise), the same field `material-calculator.js`
 * checks to tell raw stock apart from a copy the player already improved. That
 * makes an exact match possible here too — a pinned "+5" tab is only retired by
 * a +5 in inventory, not by three +0 copies sitting next to it.
 *
 * The one gap: if a future inventory row ever omitted `enhancementLevel`
 * entirely for an item that actually has one, this would read it as level 0 and
 * could retire a tab against the wrong copy. Nothing observed in
 * `data-manager.js` does that today, so this is a documented risk, not a known bug.
 *
 * @param {string} itemHrid - Item HRID to count
 * @param {number} enhancementLevel - Enhancement level to match exactly (0 for unenhanced)
 * @returns {number} Total count in inventory
 */
function currentAcquiredCount(itemHrid, enhancementLevel) {
    const inventory = dataManager.getInventory?.() || [];
    return inventory
        .filter((item) => item.itemHrid === itemHrid && (item.enhancementLevel || 0) === (enhancementLevel || 0))
        .reduce((sum, item) => sum + (item.count || 0), 0);
}

/**
 * Swap a tab's badge to a brief "✓ Acquired" before it is removed, so retiring
 * a tab reads as "got it" rather than as the tab silently vanishing.
 * @param {HTMLElement} tab - Tab element
 * @param {string} itemName - Display name to keep on the badge
 */
function showAcquiredBadge(tab, itemName) {
    const badgeSpan = tab.querySelector('[class*="TabsComponent_badge"]');
    if (badgeSpan) {
        badgeSpan.innerHTML = `
            <div style="text-align: center;">
                <div>${itemName}</div>
                <div style="font-size: 0.75em; color: #4ade80;">
                    ✓ Acquired
                </div>
            </div>
        `;
    }
    tab.style.opacity = '1';
    tab.style.cursor = 'default';
}

/**
 * Stop watching a tab for acquisition: cancel any pending retirement and drop
 * the websocket subscription. Safe to call on a tab that was never watched.
 *
 * Called automatically by `removeMaterialTabs` and the per-tab dismiss (×)
 * button, so callers of `watchTabForAcquisition` do not need to remember to
 * unwind it themselves on every removal path — only on paths that bypass both
 * (there are none in this module).
 *
 * @param {HTMLElement} tab - Tab element
 */
function unwatchTabAcquisition(tab) {
    const pending = pendingRetireTimeouts.get(tab);
    if (pending) {
        clearTimeout(pending.timeoutId);
        pendingRetireTimeouts.delete(tab);
    }

    const watcher = acquisitionWatchers.get(tab);
    if (watcher) {
        watcher.unsubscribe();
        acquisitionWatchers.delete(tab);
    }
}

/**
 * Auto-retire a pinned material tab once its item shows up in inventory.
 *
 * Reuses the exact mechanism `missing-materials-button.js` already uses to
 * notice inventory changes — a `webSocketHook.on('*', …)` listener filtered to
 * messages shaped like an inventory update (`type` containing "item",
 * "inventory", or "market", or a top-level `inventory`/`characterItems` field).
 * That filter is intentionally identical to the one in `missing-materials-button.js`
 * rather than a second guess at which message types matter — see that file's
 * `setupInventoryListener` for the original.
 *
 * @param {HTMLElement} tab - Tab element, e.g. one made by `createMaterialTab`
 * @param {Object} options
 * @param {string} options.itemHrid - Item HRID to watch for
 * @param {number} [options.enhancementLevel=0] - Enhancement level to match exactly
 *   (see `currentAcquiredCount` for how/when that match is exact)
 * @param {number} [options.requiredCount=1] - Quantity that counts as "acquired"
 * @param {string} [options.itemName] - Display name for badge updates; falls back to
 *   the game's item name lookup, then to the HRID's last path segment
 * @param {boolean} [options.gainsOnly=false] - `requiredCount` is a number still to buy, net of
 *   what is held: only copies gained while the tab watches count toward it (spending copies,
 *   such as reading held ability books, does not raise it again)
 * @param {Function} [options.onRetire] - Called with `tab` right after it is removed
 *   from the DOM because the item was acquired, or because the character switched
 *   (see `retireAllWatchesForCharacterSwitch`). Not called on manual dismiss or
 *   "× All"/marketplace close (`removeMaterialTabs`) — those retire the watch
 *   without this callback, since a caller's own action already knows the tab is gone.
 * @returns {Function} Unwatch function. Also invoked automatically by the tab's own
 *   dismiss button, `removeMaterialTabs`, and therefore marketplace-close cleanup
 *   (both of which route through `removeMaterialTabs`).
 */
export function watchTabForAcquisition(tab, options) {
    const noop = () => {};
    if (!tab || !options?.itemHrid) return noop;

    const { itemHrid, enhancementLevel = 0, requiredCount = 1, gainsOnly = false, onRetire } = options;

    // A watch must not outlive its character — see retireAllWatchesForCharacterSwitch.
    ensureCharacterSwitchHook();

    // Re-registering (e.g. the same tab watched twice) replaces the old watch
    // rather than stacking a second subscription on top of it.
    unwatchTabAcquisition(tab);

    const itemName =
        options.itemName || dataManager.getItemDetails?.(itemHrid)?.name || itemHrid.split('/').pop() || itemHrid;

    const retire = () => {
        showAcquiredBadge(tab, itemName);
        // Stop listening immediately — only the DOM removal + onRetire are delayed,
        // so a second inventory event during the ✓ window can't retire it twice.
        const watcher = acquisitionWatchers.get(tab);
        if (watcher) {
            watcher.unsubscribe();
            acquisitionWatchers.delete(tab);
        }

        const timeoutId = setTimeout(() => {
            pendingRetireTimeouts.delete(tab);
            tab.remove();
            if (onRetire) onRetire(tab);
        }, ACQUIRED_BADGE_DELAY_MS);
        pendingRetireTimeouts.set(tab, { timeoutId, onRetire });
    };

    let lastHeld = currentAcquiredCount(itemHrid, enhancementLevel);
    let gained = 0;
    const check = () => {
        const held = currentAcquiredCount(itemHrid, enhancementLevel);
        gained += Math.max(0, held - lastHeld);
        lastHeld = held;
        const acquired = gainsOnly ? gained : held;
        if (acquired >= requiredCount) {
            retire();
        } else {
            updateTabBadge(tab, {
                itemName,
                missing: requiredCount - acquired,
                required: requiredCount,
                isTradeable: true,
                queued: 0,
            });
        }
    };

    const handler = (data) => {
        if (
            data.type?.includes('item') ||
            data.type?.includes('inventory') ||
            data.type?.includes('market') ||
            data.inventory ||
            data.characterItems
        ) {
            check();
        }
    };

    webSocketHook.on('*', handler);
    acquisitionWatchers.set(tab, { unsubscribe: () => webSocketHook.off('*', handler), onRetire });

    // Cover the case where the item was already sitting in inventory before
    // this tab started watching (e.g. a stale plan reopened after buying).
    check();

    return () => unwatchTabAcquisition(tab);
}

/**
 * Navigate back to the native "My Listings" tab from a specific listing's order-book page.
 *
 * Only the tab bar actually on screen is searched (`visibleTabsContainer`), and our own injected
 * tabs are skipped so a pinned material tab whose item name happens to contain the phrase can
 * never be clicked instead.
 *
 * @returns {boolean} True when the tab was found and clicked.
 */
export function navigateToMyListings() {
    const tabContainer = visibleTabsContainer();
    if (!tabContainer) return false;

    const tab = Array.from(tabContainer.children).find((el) => {
        if (el.getAttribute('role') !== 'tab') return false;
        if (el.hasAttribute('data-mwi-custom-tab') || el.hasAttribute('data-mwi-shrine-tab')) return false;
        return el.textContent.includes('My Listings');
    });

    if (!tab) return false;
    tab.click();
    return true;
}

/**
 * Navigate back to the native "Market Listings" tab — the marketplace's default
 * item order-book view. Used after a "clear all" wipes every pinned material
 * tab, so the player is not left looking at a strip that just lost the tab it
 * was on rather than the ordinary marketplace.
 *
 * Same skip rules as `navigateToMyListings`: only the visible tab bar, and only
 * a real native tab — never one of our own.
 *
 * @returns {boolean} True when the tab was found and clicked.
 */
export function navigateToMarketListingsTab() {
    const tabContainer = visibleTabsContainer();
    if (!tabContainer) return false;

    const tab = Array.from(tabContainer.children).find((el) => {
        if (el.getAttribute('role') !== 'tab') return false;
        if (el.hasAttribute('data-mwi-custom-tab') || el.hasAttribute('data-mwi-shrine-tab')) return false;
        return el.textContent.includes('Market Listings');
    });

    if (!tab) return false;
    tab.click();
    return true;
}
