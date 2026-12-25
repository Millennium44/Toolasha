/**
 * Sell Queue
 * Shift+RightClick inventory items to queue them for selling.
 * Creates marketplace tabs for each queued item; tabs auto-close when item count hits 0.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import tooltipObserver from '../../core/tooltip-observer.js';
import webSocketHook from '../../core/websocket.js';
import { getIconHref, getItemHridFromIconHref } from '../../utils/game-lookups.js';
import {
    createMaterialTab,
    removeMaterialTabs,
    setupMarketplaceCleanupObserver,
    navigateToMarketplace,
    visibleTabsContainer,
    insertTabInOrder,
} from '../../utils/marketplace-tabs.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { release, reserve } from '../../utils/inventory-reservations.js';

const timerRegistry = createTimerRegistry();

/**
 * The owner the queue holds its stock under.
 *
 * The queue is the one consumer that RELEASES stock rather than planning to
 * spend it: an item queued for sale is on its way out of the bag, and a
 * crafting plan that counts it as a material is planning against something that
 * will not be there. So the whole held count of every queued item is claimed —
 * not a part of it — for as long as the queue stands.
 */
const RESERVATION_OWNER = 'sellQueue';

/**
 * This module's owner id for the marketplace tabs it pins, passed to
 * `createMaterialTab` and `removeMaterialTabs({ owner })` so the queue's own
 * tab-strip rebuilds and teardowns never sweep up another feature's pinned
 * tabs.
 */
const TAB_OWNER = 'sell-queue';

/**
 * The only enhancement level the queue can sell.
 *
 * A queue entry is `{itemHrid, itemName}` and nothing else, and every
 * navigation it makes is `navigateToMarketplace(hrid, 0)` — so shift-right-
 * clicking an item queues its plain copies, never the +5 sitting beside them.
 * Everything the queue counts is counted at this level: the claim, the tab
 * badge's "In bag", the sold-out check that retires a tab, and the guard that
 * refuses to queue an item there is nothing to sell of. Counting all levels
 * anywhere else strands the queue — a player holding 1 plain and 5 enhanced
 * sells the plain one and the count stays at 5, so the tab never retires and
 * the queue never advances.
 */
const QUEUED_ENHANCEMENT_LEVEL = 0;

/** @type {Array<{itemHrid: string, itemName: string}>} */
const queue = [];

/** @type {HTMLElement[]} */
const currentTabs = [];

let cleanupObserver = null;
let inventoryUpdateHandler = null;
let currentItemHrid = null;
let tooltipObserverUnregister = null;
let contextMenuHandler = null;
let isActive = false;

/**
 * Bumped by every teardown, so work that awaited across one can tell.
 *
 * `addToQueue` awaits the marketplace opening (up to five seconds) and then the
 * reservation write, and the queue it is building is module state anybody can
 * tear down meanwhile — the setting toggled off, or the cleanup observer firing
 * because the player left the marketplace. Resuming blind re-armed the websocket
 * listener and the cleanup observer that teardown had just removed, on a feature
 * that is no longer running, and yanked the panel to an item nobody is queueing
 * any more. Capture the era before the await, verify it after.
 */
let generation = 0;

/** The item an auto-advance is waiting to navigate to, once the way is clear */
let pendingNavigationHrid = null;
/** The poller watching for the obstruction to clear */
let pendingNavigationPoll = null;
/** How often the deferred navigation re-checks */
const NAV_DEFER_POLL_MS = 400;
/** How long it waits before giving up rather than yanking the panel later */
const NAV_DEFER_GIVE_UP_MS = 20000;

/**
 * Whether now is a bad moment to change what the marketplace panel is showing.
 *
 * The auto-advance is driven by websocket messages, so it fires whenever the
 * server says an item ran out — which can be in the middle of the player typing
 * a price into a modal for something else entirely. Navigating then throws away
 * what they were doing. The two things worth not interrupting are a modal being
 * open and a text or number field having focus.
 *
 * @param {Document} [doc] - Injectable for tests
 * @returns {boolean} True while navigation should wait
 */
export function navigationBlocked(doc = typeof document !== 'undefined' ? document : null) {
    if (!doc) return false;
    if (doc.querySelector('[class*="Modal_modalContainer"]')) return true;

    const active = doc.activeElement;
    if (!active) return false;
    if (active.isContentEditable) return true;
    const tag = active.tagName;
    if (tag === 'TEXTAREA') return true;
    if (tag !== 'INPUT') return false;
    const type = (active.getAttribute('type') || 'text').toLowerCase();
    return type === 'text' || type === 'number' || type === 'search';
}

/** Forget any deferred navigation and stop watching for its moment. */
function clearPendingNavigation() {
    if (pendingNavigationPoll) {
        clearInterval(pendingNavigationPoll);
        pendingNavigationPoll = null;
    }
    pendingNavigationHrid = null;
}

/**
 * Auto-advance to an item, waiting out anything the player is in the middle of.
 *
 * Never synthesizes a click: this is the same programmatic navigation the queue
 * already did, only deferred. If the way has not cleared within
 * NAV_DEFER_GIVE_UP_MS the advance is dropped rather than sprung on the player
 * long after the fill that caused it.
 *
 * @param {string} itemHrid - Where to go
 */
function navigateWhenClear(itemHrid) {
    if (!navigationBlocked()) {
        clearPendingNavigation();
        navigateToMarketplace(itemHrid, 0);
        return;
    }

    pendingNavigationHrid = itemHrid;
    if (pendingNavigationPoll) return;

    const startedAt = Date.now();
    pendingNavigationPoll = setInterval(() => {
        const hrid = pendingNavigationHrid;
        // Gone from the queue, or waited too long to still be what the player expects
        if (!hrid || !queue.some((entry) => entry.itemHrid === hrid) || Date.now() - startedAt > NAV_DEFER_GIVE_UP_MS) {
            clearPendingNavigation();
            return;
        }
        if (navigationBlocked()) return;
        clearPendingNavigation();
        navigateToMarketplace(hrid, 0);
    }, NAV_DEFER_POLL_MS);
    timerRegistry.registerInterval(pendingNavigationPoll);
}

/**
 * Get inventory count for an item hrid, across every enhancement level or at one.
 * @param {string} itemHrid - The item
 * @param {number|null} [enhancementLevel] - Count only this level; null sums them all
 * @returns {number} Units in the bag
 */
function getInventoryCount(itemHrid, enhancementLevel = null) {
    const inventory = dataManager.getInventory();
    if (!inventory) return 0;
    return inventory
        .filter(
            (i) =>
                i.itemHrid === itemHrid &&
                i.itemLocationHrid === '/item_locations/inventory' &&
                (enhancementLevel === null || (i.enhancementLevel || 0) === enhancementLevel)
        )
        .reduce((sum, i) => sum + (i.count || 0), 0);
}

/**
 * Hold everything on the queue back from every plan that would craft with it.
 *
 * Re-stated whenever the queue changes, which includes a partial sale: an item
 * half sold is half still in the bag, and the claim shrinks with it. An empty
 * queue claims nothing, which `reserve` treats as a release.
 *
 * The era is captured before the write and verified after it, for the same
 * reason `addToQueue` does: the ledger resolves whose record it is when the
 * write lands, not when it is asked for. A websocket message arriving a beat
 * before `character_switching` starts a claim for the departing character's
 * queue that can settle after the teardown's release — writing the departing
 * character's claim into the ARRIVING character's ledger, where it holds their
 * stock back from every crafting plan until the seven-day sweep.
 *
 * @returns {Promise<boolean>} Whether a write landed
 */
async function claimQueue() {
    const era = generation;
    const landed = await reserve(
        RESERVATION_OWNER,
        queue.map((entry) => ({
            itemHrid: entry.itemHrid,
            enhancementLevel: QUEUED_ENHANCEMENT_LEVEL,
            count: getInventoryCount(entry.itemHrid, QUEUED_ENHANCEMENT_LEVEL),
        })),
        { label: 'Queued for selling' }
    );
    if (era !== generation) {
        await reconcileStaleClaim();
        return false;
    }
    return landed;
}

/**
 * What a call whose era has gone stale owes the shared reservation, in place
 * of the unconditional `release()` a live call would run.
 *
 * A stale call cannot tell whether the current generation's own claim has
 * already landed by the time it notices it is stale — only that the queue it
 * read is not necessarily the one standing now. Releasing unconditionally can
 * erase a claim a surviving call just wrote: the first add's post-marketplace
 * lock-filter loop can remove a locked entry and bump `generation`, making a
 * concurrent add's earlier, still-in-flight `reserve()` stale; if that
 * `reserve()` lands after the surviving queue has already restated its own
 * claim under the new generation, an unconditional release here would wipe it
 * out from under a queue that is still standing. So a stale call reconciles
 * instead of blindly releasing: release only when the current queue is
 * actually empty (nothing left to hold back), otherwise restate the current
 * queue's claim so the ledger matches what actually survived.
 *
 * @returns {Promise<void>}
 */
async function reconcileStaleClaim() {
    if (queue.length === 0) {
        release(RESERVATION_OWNER);
        return;
    }
    await claimQueue();
}

/**
 * Navigate to the marketplace by clicking its navbar button.
 * @returns {Promise<boolean>}
 */
async function openMarketplacePage() {
    const navButtons = document.querySelectorAll('.NavigationBar_nav__3uuUl');
    const marketplaceButton = Array.from(navButtons).find((nav) =>
        nav.querySelector('svg[aria-label="navigationBar.marketplace"]')
    );
    if (!marketplaceButton) return false;
    marketplaceButton.click();
    return await waitForMarketplace();
}

/**
 * Wait for the marketplace tabs container to appear.
 * @returns {Promise<boolean>}
 */
async function waitForMarketplace() {
    for (let i = 0; i < 50; i++) {
        const tabsContainer = visibleTabsContainer();
        if (tabsContainer) {
            const hasMarket = Array.from(tabsContainer.children).some((btn) =>
                btn.textContent.includes('Market Listings')
            );
            if (hasMarket) return true;
        }
        await new Promise((resolve) => {
            timerRegistry.scheduleTimeout(resolve, 100);
        });
    }
    return false;
}

/**
 * Inject tabs for all queued items into the marketplace tab strip.
 */
function injectTabs() {
    const tabsContainer = visibleTabsContainer();
    if (!tabsContainer) return;

    removeMaterialTabs({ owner: TAB_OWNER });
    currentTabs.length = 0;

    const referenceTab = Array.from(tabsContainer.children).find((btn) => btn.textContent.includes('My Listings'));
    if (!referenceTab) return;

    tabsContainer.style.flexWrap = 'wrap';

    for (const entry of queue) {
        const count = getInventoryCount(entry.itemHrid, QUEUED_ENHANCEMENT_LEVEL);
        const material = {
            itemHrid: entry.itemHrid,
            itemName: entry.itemName,
            missing: 0,
            required: count,
            isTradeable: true,
        };

        const tab = createMaterialTab(
            material,
            referenceTab,
            (_e, mat) => {
                navigateToMarketplace(mat.itemHrid, 0);
            },
            { owner: TAB_OWNER }
        );

        const badgeSpan = tab.querySelector('[class*="TabsComponent_badge"]');
        if (badgeSpan) {
            badgeSpan.innerHTML = buildBadgeHtml(entry.itemName, count);
        }

        // Keyed as a pinned material tab: these sort after the named tabs, in the order
        // they were pinned — see marketplace-tabs.js
        insertTabInOrder(tabsContainer, tab, 'material');
        currentTabs.push(tab);
    }
}

/**
 * Build badge HTML for a queued item tab.
 * @param {string} itemName
 * @param {number} count
 * @returns {string}
 */
function buildBadgeHtml(itemName, count) {
    const titleCase = itemName
        .split(' ')
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join(' ');
    const color = count > 0 ? '#4ade80' : '#6b7280';
    const sub = count > 0 ? `In bag: ${count.toLocaleString()}` : 'Sold out';
    return `<div style="text-align:center;"><div>${titleCase}</div><div style="font-size:0.75em;color:${color};">${sub}</div></div>`;
}

/**
 * Update tab badges and remove tabs for items that have sold out.
 * Auto-navigates to the next queued item when the current one sells out.
 */
function updateTabsOnInventoryChange() {
    if (currentTabs.length === 0) return;

    const toRemove = [];

    currentTabs.forEach((tab) => {
        const itemHrid = tab.getAttribute('data-item-hrid');
        const entry = queue.find((e) => e.itemHrid === itemHrid);
        if (!entry) return;

        // A player can lock an item after it is already queued. `item_marks_updated`
        // reaches this same listener (its type contains "item", the filter below),
        // so this is where a newly-locked entry has to be caught — the sold-out check
        // just below only ever fires at count 0, and a locked item can sit at a
        // nonzero count forever, keeping its tab and its reservation (and holding that
        // stock back from every crafting plan) for something that can never sell.
        if (dataManager.isItemLocked(entry.itemHrid, QUEUED_ENHANCEMENT_LEVEL)) {
            toRemove.push(itemHrid);
            return;
        }

        const count = getInventoryCount(entry.itemHrid, QUEUED_ENHANCEMENT_LEVEL);
        const badgeSpan = tab.querySelector('[class*="TabsComponent_badge"]');
        if (badgeSpan) {
            badgeSpan.innerHTML = buildBadgeHtml(entry.itemName, count);
        }

        if (count === 0) {
            toRemove.push(itemHrid);
        }
    });

    for (const hrid of toRemove) {
        const idx = queue.findIndex((e) => e.itemHrid === hrid);
        if (idx !== -1) queue.splice(idx, 1);

        const tabIdx = currentTabs.findIndex((t) => t.getAttribute('data-item-hrid') === hrid);
        if (tabIdx !== -1) {
            currentTabs[tabIdx].remove();
            currentTabs.splice(tabIdx, 1);
        }
    }

    // What is left in the bag for the queue has moved, so what it is holding
    // back from everything else moves with it
    claimQueue();

    // After removing sold-out tabs, navigate to the first remaining queued item —
    // but not out from under a modal or a half-typed field
    if (toRemove.length > 0 && queue.length > 0) {
        navigateWhenClear(queue[0].itemHrid);
    }
}

/**
 * Set up WebSocket listener to update tabs when inventory changes.
 */
function setupInventoryListener() {
    if (inventoryUpdateHandler) {
        webSocketHook.off('*', inventoryUpdateHandler);
    }
    inventoryUpdateHandler = (data) => {
        if (
            data.type?.includes('item') ||
            data.type?.includes('inventory') ||
            data.type?.includes('market') ||
            data.inventory ||
            data.characterItems
        ) {
            updateTabsOnInventoryChange();
        }
    };
    webSocketHook.on('*', inventoryUpdateHandler);
}

/**
 * Handle cleanup when user leaves the marketplace.
 */
/**
 * Tear the queue's session down and give its stock back.
 *
 * @returns {Promise<boolean>} The release write, so a caller that must not let
 *   the session outlive it — the character switch below — can await it
 */
function handleMarketplaceCleanup() {
    // Anything mid-await belongs to the session being torn down, not the next one
    generation += 1;
    clearPendingNavigation();
    removeMaterialTabs({ owner: TAB_OWNER });
    currentTabs.length = 0;
    queue.length = 0;
    // Nothing is queued any more, so nothing is on its way out of the bag
    const released = release(RESERVATION_OWNER);
    // The watchdog goes with the session it was watching. Left running, the next
    // queued item took the first-item path again and registered a second one over
    // the top of it — the first was then unreachable, polling `currentTabs`
    // (a module-level array, refilled by that very queue) forever, and surviving
    // the feature being disabled. Safe to call from the poll's own callback.
    if (cleanupObserver) {
        cleanupObserver();
        cleanupObserver = null;
    }
    if (inventoryUpdateHandler) {
        webSocketHook.off('*', inventoryUpdateHandler);
        inventoryUpdateHandler = null;
    }
    return released;
}

/**
 * Add an item to the queue and inject/update tabs.
 * @param {string} itemHrid
 * @param {string} itemName
 */
async function addToQueue(itemHrid, itemName) {
    if (queue.some((e) => e.itemHrid === itemHrid)) return;

    const count = getInventoryCount(itemHrid, QUEUED_ENHANCEMENT_LEVEL);
    if (count === 0) return;

    const isFirstItem = queue.length === 0;
    let era = generation;
    // Whether the lock-filter loop below removed THIS call's own entry, not one a
    // concurrent add contributed. Only the first-item call ever sets this — a
    // non-first call never runs that loop — so it decides whether the trailing
    // navigate below still points at this call's own item or has to fall back to
    // whatever else survived.
    let ownEntryRemoved = false;
    queue.push({ itemHrid, itemName });

    if (isFirstItem) {
        const tabsContainer = visibleTabsContainer();
        const alreadyInMarket =
            tabsContainer &&
            Array.from(tabsContainer.children).some((btn) => btn.textContent.includes('Market Listings'));

        if (!alreadyInMarket) {
            const success = await openMarketplacePage();
            if (era !== generation) return;
            if (!success) {
                // Not just the entries: an item queued while this one waited has claimed its stock already
                handleMarketplaceCleanup();
                return;
            }
            await new Promise((resolve) => {
                timerRegistry.scheduleTimeout(resolve, 200);
            });
            if (era !== generation) return;
        }

        // Locked while the marketplace was opening: the inventory listener that drops newly
        // locked entries is not installed until just below, so that lock would go unseen. The
        // whole queue is checked — more items can be Shift+RightClicked in during the wait, and
        // one of THEM can already have run its own (non-first-item) claimQueue()/injectTabs()/
        // navigate before this loop runs.
        let anyRemoved = false;
        for (let i = queue.length - 1; i >= 0; i--) {
            if (dataManager.isItemLocked(queue[i].itemHrid, QUEUED_ENHANCEMENT_LEVEL)) {
                if (queue[i].itemHrid === itemHrid) ownEntryRemoved = true;
                queue.splice(i, 1);
                anyRemoved = true;
            }
        }
        if (anyRemoved) {
            // Fences off a concurrent add's in-flight claim the same way a real
            // teardown does: claimQueue() (and the check just below) compare their own
            // captured era against `generation`, so bumping it here makes a claim or a
            // navigate from one of the entries this loop just pruned land as stale —
            // it releases instead of resurrecting a stack just decided unsellable. This
            // call's own work continues, under the new era.
            generation += 1;
            era = generation;
        }
        if (queue.length === 0) {
            // Nothing left to hold back for. Reconciles away whatever a concurrent
            // add already injected before this loop pruned its entry too — injectTabs()
            // is a full rebuild from the (now empty) queue, so this clears every tab
            // TAB_OWNER holds rather than leaving one behind with nothing claiming it
            injectTabs();
            release(RESERVATION_OWNER);
            return;
        }

        // A queue that sold out emptied itself without a teardown, so its watchdog is still polling
        cleanupObserver?.();
        cleanupObserver = setupMarketplaceCleanupObserver(handleMarketplaceCleanup, currentTabs);
        setupInventoryListener();
    }

    injectTabs();
    await claimQueue();
    if (era !== generation) {
        // The claim was in flight while something else moved the era on — a
        // teardown, or the lock-filter loop pruning a locked entry — so it can
        // have landed on top of whatever that did. Reconcile rather than blindly
        // release: an empty queue (a teardown, or every entry turning out
        // unsellable) gives everything back, but a queue that still has surviving
        // entries gets its claim restated instead of wiped out from under it.
        await reconcileStaleClaim();
        return;
    }
    // This call's own item can have been the one the lock-filter loop just pruned,
    // while other entries (its own or a concurrent add's) survived — navigating to
    // it anyway would override whichever surviving entry the player should land on
    // with an item the game will refuse to sell. queue.length is at least 1 here;
    // the empty case already returned above.
    navigateToMarketplace(ownEntryRemoved ? queue[0].itemHrid : itemHrid, 0);
}

/**
 * Track the hovered item HRID via tooltip observer (same strategy as alt-click-navigation).
 * @param {HTMLElement} tooltipElement
 * @param {import('../../core/tooltip-observer.js').TooltipInfo} [info] - The popper's classification
 *   (probed here when a caller has none)
 */
function handleTooltipAppear(tooltipElement, info = tooltipObserver.classify(tooltipElement)) {
    currentItemHrid = null;
    try {
        // An item link or sprite reference, as read once by the observer
        if (info.itemHrid) {
            currentItemHrid = info.itemHrid;
            return;
        }
        const nameEl = info.nameEl?.querySelector('span');
        if (nameEl) {
            const itemName = nameEl.textContent.trim();
            currentItemHrid = `/items/${itemName.toLowerCase().replace(/\s+/g, '_')}`;
        }
    } catch (error) {
        console.error('[SellQueue] Error parsing tooltip:', error);
    }
}

/**
 * The item under a right-click in the inventory.
 *
 * The tile that was clicked decides. The hovered tooltip is not cleared when it closes, so a
 * click on a gap, a category header or a tile whose tooltip has not opened yet would otherwise
 * queue whatever was hovered last.
 *
 * @param {Element} target - The event target, inside the inventory
 * @returns {string|null} The item hrid, or null when the click was not on an item
 */
function clickedItemHrid(target) {
    const tile = target.closest('[class*="Item_itemContainer"]');
    if (!tile) return null;
    const href = getIconHref(tile, 'items_sprite');
    // A tile with no readable icon still has its own tooltip to go by
    return href ? getItemHridFromIconHref(href) : currentItemHrid;
}

function initialize() {
    if (isActive) return;
    if (!config.getSetting('sellQueue')) return;

    tooltipObserver.subscribe('SellQueue-Tooltip', (el, eventType, info) => {
        if (eventType !== 'opened' || !info?.isTooltipPopper) return;
        handleTooltipAppear(el, info);
    });
    tooltipObserverUnregister = () => tooltipObserver.unsubscribe('SellQueue-Tooltip');

    contextMenuHandler = (event) => {
        if (!event.shiftKey) return;

        const inventoryEl = event.target.closest('[class*="Inventory_items"], [class*="Inventory_inventory"]');
        if (!inventoryEl) return;
        const itemHrid = clickedItemHrid(event.target);
        if (!itemHrid) return;

        event.preventDefault();
        event.stopPropagation();

        const gameData = dataManager.getInitClientData();
        const itemDetails = gameData?.itemDetailMap?.[itemHrid];
        if (!itemDetails) return;
        if (!itemDetails.isTradable) return;
        // The queue only ever sells the plain (+0) copy — see QUEUED_ENHANCEMENT_LEVEL —
        // so that is the only level worth checking here. A Locked item cannot be sold or
        // listed at all; `isItemLocked` reports false on a server that has not shipped
        // item marks yet, so this is a no-op there.
        if (dataManager.isItemLocked(itemHrid, QUEUED_ENHANCEMENT_LEVEL)) return;

        addToQueue(itemHrid, itemDetails.name);
    };

    document.addEventListener('contextmenu', contextMenuHandler, true);
    isActive = true;
}

function cleanup() {
    try {
        if (contextMenuHandler) {
            document.removeEventListener('contextmenu', contextMenuHandler, true);
            contextMenuHandler = null;
        }
        if (tooltipObserverUnregister) {
            tooltipObserverUnregister();
            tooltipObserverUnregister = null;
        }
        if (cleanupObserver) {
            cleanupObserver();
            cleanupObserver = null;
        }
        handleMarketplaceCleanup();
        clearPendingNavigation();
        timerRegistry.clearAll();
        currentItemHrid = null;
        isActive = false;
    } catch (error) {
        console.error('[Sell Queue] Disable failed part-way:', error);
    } finally {
        isActive = false;
    }
}

/*
 * A queue belongs to the character that built it.
 *
 * Everything the queue holds is module state — the entries, the injected tabs,
 * the websocket subscriber and the claim it publishes into the shared
 * reservation ledger under `sellQueue` — and none of it is keyed by character.
 * Nothing announced a switch to it, so a queue built on one character survived
 * onto the next: the arriving character's marketplace strip carried the
 * departing one's tabs, and the departing one's claim held the ARRIVING
 * character's stock back from every crafting plan, until the ledger's seven-day
 * sweep or a marketplace-leave that might never come.
 *
 * `character_switching`, not `character_switched`, for two reasons that point
 * the same way. The ledger resolves whose record it is from
 * `getCurrentCharacterId()` at the moment of the call, and that id has already
 * moved by `character_switched` — a release then deletes the `sellQueue` owner
 * from the ARRIVING character's ledger and leaves the departing character's
 * claim exactly where it was. And `character_switched` is deferred a macrotask
 * (see data-manager's `emit`), which is long enough for the arriving
 * character's data to land and for the websocket subscriber still installed
 * here to act on it. `inventory-reservations.js` subscribes to the other event
 * for the mirrored reason — it is re-reading the arriving character's ledger,
 * and says in as many words that a departing teardown's release is expected to
 * have run against theirs already.
 *
 * The promise is returned because `character_switching` is data-manager's one
 * awaited emit: the release must land before the switch moves the ledger's
 * idea of whose record is open.
 */
dataManager.on?.('character_switching', () => {
    clearPendingNavigation();
    // The tracked hover belongs to the departing character's tooltip
    currentItemHrid = null;
    // Bumps `generation`, so a claim still awaiting inside `addToQueue` sees a
    // dead era, releases what it wrote and does not navigate — the arriving
    // character must not have the panel yanked to an item they never queued
    return handleMarketplaceCleanup();
});

config.onSettingChange('sellQueue', (value) => {
    if (value) initialize();
    else cleanup();
});

export default {
    name: 'Sell Queue',
    initialize,
    cleanup,
};
