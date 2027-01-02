/**
 * Custom Inventory Tabs — UI Module
 * Injects a "Toolasha" tab: into the inventory's own tab strip where the game has one
 * (game patch 2026-09), otherwise into the character panel tab bar. When active,
 * uses CSS `display: contents` + `order` to visually reorganize game tiles
 * into accordion sections without moving them out of their React-managed container.
 *
 * Key insight: physically moving React-owned tiles destroys them permanently.
 * Instead we flatten the DOM hierarchy with `display: contents` on wrapper divs,
 * inject accordion headers directly into Inventory_items, and use CSS `order`
 * to visually group tiles under headers. Tiles never leave Inventory_items.
 */

import config from '../../../core/config.js';
import domObserver from '../../../core/dom-observer.js';
import dataManager from '../../../core/data-manager.js';
import storage from '../../../core/storage.js';
import { serverNow } from '../../../core/server-clock.js';
import inventorySort from '../inventory-sort.js';
import { stackBadgeValueKey, totalValueKey } from '../inventory-badge-mode.js';
import { summarizeTileValues, unpricedTitle, totalMark } from '../inventory-unpriced.js';
import inventoryBadgeManager from '../inventory-badge-manager.js';
// Lazy accessor: in production multi-bundle builds, the Market bundle can't statically import
// from Combat (it loads first). Resolve at runtime through the bundle bridge, with a fallback
// to the static import for dev single-bundle builds.
import loadoutSnapshotLocal from '../../combat/loadout-snapshot.js';
import {
    bulkSellAssistant,
    loadoutSnapshot,
    openLootWalk,
    readBooksWalk,
    transmuteQueueWalk,
} from '../../../utils/bundle-bridge.js';
import { hasTransmutableEntry } from '../../../utils/transmute-queue-items.js';
import AlchemySortPicks, { anyAlchemySorted, isAlchemySorted } from './custom-tabs-alchemy-sort.js';
import { hasCoarsePointer } from '../../../utils/mobile.js';
import { showToast } from '../../../utils/toast.js';
import { hasOpenableEntry } from '../../../utils/open-loot-items.js';
import { blockHeldKey } from '../../../utils/action-press.js';
import { hasReadableEntry } from '../../../utils/read-book-items.js';
import { itemHridFromIcon } from '../../../utils/item-icon.js';
function getLoadoutSnapshot() {
    return loadoutSnapshot() || loadoutSnapshotLocal;
}
import { formatKMB, gameShortNumber } from '../../../utils/formatters.js';
import { PANEL_Z_CAP } from '../../../utils/panel-z-index.js';
import { GAME_COLORS, BUTTON_LOOK } from '../../../utils/game-look.js';
import { captureOwner, stillOurs, noteTeardown } from '../../../utils/init-ownership.js';
import { onSyncPullApplied } from '../../../utils/sync-merge-registry.js';
import {
    loadConfig,
    saveConfig,
    pullWroteConfig,
    configWasRead,
    adoptConfigBaseline,
    addTab,
    removeTab,
    clearAllTabs,
    importCategoryTabs,
    renameTab,
    setTabColor,
    setTabTransmuteButton,
    setTabAlchemySort,
    setTabSellButton,
    setTabOpenLootButton,
    setTabReadBooksButton,
    moveTab,
    addItem,
    moveItem,
    addLineBreak,
    removeItem,
    removeItemAtIndex,
    reorderItem,
    setTabOpen,
    setAllTabsOpen,
    findTab,
    getAssignedItemSet,
    shownTabEntries,
    claimedBeforeTab,
    setTabFill,
    tabClaimPlan,
    addLoadoutBinding,
    syncLoadoutBinding,
    cleanOrphanedBindings,
    snapshotForBinding,
    getBaseHrid,
    importLayout,
    tombstoneItem,
    clearItemTombstone,
    stampItems,
    LINEBREAK_HRID,
} from './custom-tabs-data.js';
import {
    actableEntries,
    bagCounts,
    shareOut,
    splitEntries,
    hasRuleTab,
    isMarkKey,
    isRuleTab,
    marksOf,
    picksShown,
    wantedKeys,
    liveRules,
    markedKeys,
    onRulesChange,
    resolveRuleTabs,
    rulesVersionNow,
} from './custom-tabs-rules.js';
import { LOADOUT_RULE_ID } from './custom-tabs-loadout-mark.js';
import { markToolashaSurface } from '../../../utils/surface-marker.js';
import { otherBeltHrid, resolveStoredHrid, withBeltAliases } from '../../../utils/talisman-belt-aliases.js';

/** Icon id (`<use href="…#inventory_all">`) of the native inventory's "All" tab */
const NATIVE_ALL_TAB_ICON = 'inventory_all';
/** Per-character, device-local (not synced) key: the native inventory tab to restore on leaving the Toolasha view */
const NATIVE_TAB_STORAGE_PREFIX = 'toolasha_local_inventoryNativeTab_';
/** Clicks on the native "All" tab per activation before the layout proceeds with what is rendered */
const MAX_NATIVE_ALL_TAB_CLICKS = 2;
/** Marks the Toolasha tab placed in the inventory's own tab strip */
const STRIP_TAB_ATTR = 'data-mwi-toolasha-inv-tab';
/** Marks the TabsComponent_tabsContainer holding that tab, so the view keeps the strip visible */
const STRIP_CONTAINER_ATTR = 'data-mwi-toolasha-inv-strip';
/**
 * Unregisters a restore left behind by a UI torn down while its inventory was unmounted (see
 * `_deferNativeTabRestore`). Module-level because it outlives the instance that made it.
 * @type {Function|null}
 */
let cancelDetachedNativeRestore = null;
/** A tile map's `+N` keys by base hrid (see `levelKeys`); keyed on the map, which lives for one pass */
const levelKeyCache = new WeakMap();

/**
 * A tile map's `+N` keys by base hrid, listed once per map: scanning every key for every claim made the pass grow
 * with tabbed items times owned items. Claiming only removes `+N` keys, so the list stays a superset.
 * @param {Map<string, HTMLElement[]>} tileMap
 * @returns {Map<string, string[]>}
 */
function levelKeys(tileMap) {
    let levels = levelKeyCache.get(tileMap);
    if (levels) return levels;
    levels = new Map();
    for (const key of tileMap.keys()) {
        const plus = key.indexOf('+');
        if (plus < 0) continue;
        const base = key.slice(0, plus);
        if (!levels.has(base)) levels.set(base, []);
        levels.get(base).push(key);
    }
    levelKeyCache.set(tileMap, levels);
    return levels;
}

/** How long after a finger leaves the bag the drawn marks still hold */
const TOUCH_HOLD_MS = 1500;

/**
 * The tiles of one exact level a rule key names: a bare hrid is level 0 alone, where a hand tab's takes every level.
 * @param {string} key
 * @param {Map<string, HTMLElement[]>} tileMap - Only read
 * @returns {HTMLElement[]}
 */
function exactTiles(key, tileMap) {
    const hrid = resolveStoredHrid(key, (other) => tileMap.has(other));
    const entries = tileMap.get(hrid) || [];
    if (/\+\d+$/.test(hrid)) return entries;
    const levelled = new Set((levelKeys(tileMap).get(hrid) ?? []).flatMap((level) => tileMap.get(level) || []));
    return entries.filter((tile) => !levelled.has(tile));
}

/**
 * The item hrids of a loadout snapshot, as a tab's binding lists them.
 * @param {Object} snapshot - A loadout snapshot
 * @param {boolean} includeConsumables - Whether food and drinks count
 * @returns {string[]} Item hrids, equipment with its "+N"
 */
function snapshotItemHrids(snapshot, includeConsumables) {
    const worn = (snapshot.equipment || [])
        .filter((eq) => eq.itemHrid)
        .map((eq) => (eq.enhancementLevel > 0 ? `${eq.itemHrid}+${eq.enhancementLevel}` : eq.itemHrid));
    if (!includeConsumables) return worn;
    const used = [...(snapshot.food || []), ...(snapshot.drinks || [])].map((entry) => entry.itemHrid);
    return [...worn, ...used.filter(Boolean)];
}

/**
 * How alike two sets are, from 0 to 1.
 * @param {Set<string>} a - One set
 * @param {Set<string>} b - The other
 * @returns {number} What they share over what they hold together
 */
function overlap(a, b) {
    const shared = [...a].filter((entry) => b.has(entry)).length;
    return shared / (a.size + b.size - shared || 1);
}

/** @param {string} hrid - An item hrid, "+N" or not. @returns {number} Its enhancement level */
const levelOf = (hrid) => Number(hrid.slice(getBaseHrid(hrid).length + 1)) || 0;

/**
 * How many levels a list is from the bound copies of the same items, each item against its nearest copy.
 * @param {string[]} items - Item hrids
 * @param {string[]} boundItems - The binding's
 * @returns {number} Levels, summed
 */
function levelGap(items, boundItems) {
    let gap = 0;
    for (const hrid of items) {
        const copies = boundItems.filter((other) => getBaseHrid(other) === getBaseHrid(hrid));
        if (copies.length) gap += Math.min(...copies.map((other) => Math.abs(levelOf(other) - levelOf(hrid))));
    }
    return gap;
}

/**
 * The items in the order the binding lists them, a copy at a new level in its old one's place, new ones last.
 * The sync pairs one copy per item, the last, so another order reads as a change and drops a copy.
 * @param {string[]} items - Item hrids
 * @param {string[]} boundItems - The binding's
 * @returns {string[]} The same items, ordered
 */
function inBoundOrder(items, boundItems) {
    const left = new Set(items.filter((hrid) => !boundItems.includes(hrid)));
    const ordered = [];
    for (const hrid of boundItems) {
        if (items.includes(hrid)) {
            ordered.push(hrid);
            continue;
        }
        const moved = [...left].find((other) => getBaseHrid(other) === getBaseHrid(hrid));
        if (moved) {
            left.delete(moved);
            ordered.push(moved);
        }
    }
    return [...ordered, ...left];
}

/**
 * What a loadout bound to a tab holds now.
 *
 * A binding knows its loadout by name only, and the game allows two loadouts of one name ("Main" for
 * Milking and for Foraging). Taking the first would swap the tab's items for the other loadout's, so the one
 * most like what was bound is taken. That is a guess, so the tab is left as it is when two are equally like it
 * or none is at least half like it, and a bound item another loadout of the name still holds is never dropped.
 *
 * @param {Object} snapshots - The loadout snapshots, by loadout id
 * @param {string} loadoutName - The bound name
 * @param {string[]} boundItems - What the binding listed when it last synced
 * @param {boolean} includeConsumables - Whether food and drinks count
 * @param {Object|null} [tab] - The tab holding the binding, for the loadout id it recorded
 * @returns {string[]|null} Its item hrids, or null when there is none or no telling which
 */
function loadoutItemsFor(snapshots, loadoutName, boundItems, includeConsumables, tab = null) {
    // By the recorded id when there is one and it still names a loadout: no guessing between same-named loadouts
    const byId = snapshotForBinding(snapshots, tab, loadoutName);
    if (byId) return snapshotItemHrids(byId, includeConsumables);
    const lists = Object.values(snapshots)
        .filter((snapshot) => snapshot.name === loadoutName)
        .map((snapshot) => snapshotItemHrids(snapshot, includeConsumables));
    if (lists.length <= 1) return lists[0] || null;
    // A tab both were added to holds them under the one name
    lists.push(inBoundOrder([...new Set(lists.flat())], boundItems));

    const bound = new Set(boundItems.map(getBaseHrid));
    const scored = lists.map((items) => {
        const bases = new Set(items.map(getBaseHrid));
        const likeness = overlap(bases, bound);
        // The same items at other levels: the copy listing the very "+N", else the one nearest to it
        return {
            items,
            likeness,
            exact: overlap(new Set(items), new Set(boundItems)),
            near: -levelGap(items, boundItems),
        };
    });
    const closer = (a, b) => b.likeness - a.likeness || b.exact - a.exact || b.near - a.near;
    scored.sort(closer);
    const matches = scored.filter((entry) => closer(scored[0], entry) === 0).map((entry) => entry.items);
    const first = new Set(matches[0]);
    const same = matches.every((items) => overlap(new Set(items), first) === 1);
    if (!same || scored[0].likeness < 0.5) return null;

    const taken = new Set(matches[0].map(getBaseHrid));
    const elsewhere = new Set(lists.flat().map(getBaseHrid));
    const kept = boundItems.filter((hrid) => !taken.has(getBaseHrid(hrid)) && elsewhere.has(getBaseHrid(hrid)));
    return [...matches[0], ...kept];
}

/**
 * The loadout a binding with no usable id means, for an item's level sync: the same-named loadout that holds the
 * item. The first loadout of the name could be the other one ("Main" for Milking and for Foraging), and its exact or
 * highest-owned mode would decide this tab's level. When several hold the item and disagree on the mode there is no
 * telling which, so none is returned and the tab is left as it is, as {@link loadoutItemsFor} does.
 * @param {Object} snapshots - The loadout snapshots, by loadout id
 * @param {string} loadoutName - The bound name
 * @param {string} baseHrid - The item being synced
 * @returns {Object|null} The snapshot, or null when there is none or no telling which
 */
function sameNamedHolding(snapshots, loadoutName, baseHrid) {
    const named = Object.values(snapshots).filter((snapshot) => snapshot.name === loadoutName);
    if (named.length <= 1) return named[0] || null;
    const holding = named.filter((snapshot) =>
        snapshotItemHrids(snapshot, true).some((hrid) => getBaseHrid(hrid) === baseHrid)
    );
    if (holding.length === 0) return null;
    const exact = Boolean(holding[0].useExactEnhancement);
    return holding.every((snapshot) => Boolean(snapshot.useExactEnhancement) === exact) ? holding[0] : null;
}

// ---------------------------------------------------------------------------
// CSS
// ---------------------------------------------------------------------------

/** Game's own Inventory grids, inside the same Inventory_items container the Toolasha tab drives */
export const NATIVE_GAP_SEL = '[class*="Inventory_items"] [class*="Inventory_itemGrid"]';
/** The game's tab panels that hold the inventory grids (they sit inside Inventory_items, so no other panel matches) */
export const NATIVE_PANEL_SEL = '[class*="Inventory_items"] [class*="TabPanel_tabPanel"]';

/**
 * Stylesheet injected while the feature is on; exported so tests can apply it to a fixture.
 * @type {string}
 */
export const PANEL_CSS = `
/* ---------- Toolasha-active mode on Inventory_items ---------- */
/* When our tab is active, Inventory_items becomes a flex container.
   The game's tabs component and the item grids get display:contents so tiles become
   direct flex children and can be reordered with CSS order. */
.toolasha-ct-active {
    display: flex !important;
    flex-wrap: wrap;
    align-content: flex-start;
    gap: 0;
    padding-top: 0 !important;
}
/* Flatten the game's own tabs component so its tiles become direct flex children.
   Scoped to that wrapper class, not a catch-all for every non-Toolasha child: an element
   another userscript injects into this container stays in normal flow instead of being
   flattened into the layout. */
.toolasha-ct-active > [class*="TabsComponent_tabsComponent"],
/* Pre-patch DOM: classless category wrappers directly under the container, identified by
   the item grid they hold so a foreign classless element is not caught. */
.toolasha-ct-active > div:not([class]):has([class*="Inventory_itemGrid"]) {
    display: contents;
}
.toolasha-ct-active [class*="Inventory_itemGrid"] {
    display: contents;
}

/* Native-inventory-tabs DOM (game patch 2026-09): Inventory_items holds a
   TabsComponent (flattened by the direct-child rule above) whose panels hold
   the category wrappers. Flatten the panel chain down to the grids; hidden
   panels keep the game's display:none, and the tab row is hidden because the
   Toollennium view always shows the whole inventory. None of these selectors
   match inside the pre-patch DOM. */
.toolasha-ct-active [class*="TabsComponent_tabPanelsContainer"],
.toolasha-ct-active [class*="TabPanel_tabPanel"]:not([class*="TabPanel_hidden"]),
.toolasha-ct-active [class*="TabPanel_tabPanel"]:not([class*="TabPanel_hidden"]) > div,
.toolasha-ct-active [class*="TabPanel_tabPanel"]:not([class*="TabPanel_hidden"]) > div > div {
    display: contents;
}
.toolasha-ct-active [class*="TabsComponent_tabsContainer"]:not([data-mwi-toolasha-inv-strip]) {
    display: none !important;
}
/* ...unless the Toollennium tab lives in it: then it is how the player leaves the view,
   so it stays, as a full-width row above the layout. The selection indicator would sit
   under the game's (visually cleared) tab, not ours. */
.toolasha-ct-active [data-mwi-toolasha-inv-strip] {
    order: -1;
    flex: 0 0 100%;
    max-width: 100%;
    /* The flattened view makes Inventory_items itself the scroller, strip included; the
       game's own tabs scroll only the panel under the strip. Pinned, the strip stays in
       reach on a long layout as it does there. Opaque, so tiles pass under it unseen. */
    position: sticky;
    top: 0;
    z-index: 2;
    background: rgb(19, 20, 25);
}
.toolasha-ct-active [data-mwi-toolasha-inv-strip] [class*="MuiTabs-indicator"] {
    display: none;
}

/* Hide game category labels and buttons exposed by display:contents */
.toolasha-ct-active [class*="Inventory_label"],
.toolasha-ct-active [class*="Inventory_categoryButton"] {
    display: none !important;
}

/* The sort bar's own Collapse all folds the native category headings, which are hidden here, so it
   has nothing to do and would sit beside our Collapse All. The bar is the inventory's previous sibling. */
.mwi-inventory-sort-controls:has(+ .toolasha-ct-active) .mwi-inventory-collapse-all {
    display: none;
}

/* When active, hide ALL tiles by default — _applyLayout selectively shows them.
   This prevents flash of unstyled tiles when React re-renders new elements. */
.toolasha-ct-active [class*="Item_itemContainer"] {
    display: none !important;
}
/* Tiles we explicitly want visible get this class */
.toolasha-ct-active [class*="Item_itemContainer"].toolasha-ct-visible {
    display: flex !important;
}

/* A divided stack: the game's own text stays as it is and this tab's share is drawn over it */
.toolasha-ct-active [data-toolasha-ct-count] {
    font-size: 0 !important;
}
.toolasha-ct-active [data-toolasha-ct-count]::after {
    content: attr(data-toolasha-ct-count);
    font-size: var(--toolasha-ct-count-size, 0.75rem);
}
.toolasha-ct-share {
    position: relative;
    display: flex;
    cursor: pointer;
}

/* ---------- Top bar (injected into Inventory_items, Toollennium tab only) ---------- */
.toolasha-ct-topbar {
    display: flex;
    align-items: center;
    padding: 2px 0 4px;
    flex-basis: 100%;
    flex-shrink: 0;
    box-sizing: border-box;
    gap: 4px;
}
.toolasha-ct-add-btn {
    background: ${BUTTON_LOOK.quiet.rest};
    color: ${GAME_COLORS.text};
    border: none;
    border-radius: 4px;
    padding: 2px 8px;
    cursor: pointer;
    font-size: 12px;
}
.toolasha-ct-add-btn:hover { background: ${BUTTON_LOOK.quiet.hover}; }
/* Expand/Collapse all: same look, icon-sized */
.toolasha-ct-add-btn.toolasha-ct-icon-btn {
    padding: 0 5px;
    font-size: 14px;
    line-height: 18px;
}

/* ---------- Accordion header (injected into Inventory_items) ---------- */
.toolasha-ct-section-header {
    position: relative;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 2px 10px 2px calc(10px + var(--depth, 0) * 20px);
    cursor: pointer;
    user-select: none;
    flex-basis: 100%;
    flex-shrink: 0;
    box-sizing: border-box;
    border-bottom: 1px solid #2a2a2a;
    color: #d4d4d4;
    font-family: inherit;
    font-size: 12px;
}
.toolasha-ct-section-header:hover { background: rgba(255,255,255,0.04); }
.toolasha-ct-chevron {
    width: 14px;
    text-align: center;
    font-size: 10px;
    color: #888;
    flex-shrink: 0;
}
.toolasha-ct-section-name {
    position: absolute;
    left: 0;
    right: 0;
    text-align: center;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 13px;
    font-weight: 500;
    color: #e0e0e0;
    pointer-events: none;
}
.toolasha-ct-section-right {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
    z-index: 1;
}
.toolasha-ct-section-count {
    font-size: 11px;
    color: ${GAME_COLORS.textDim};
}
.toolasha-ct-section-value {
    font-size: 11px;
    color: #aaa;
}
.toolasha-ct-transmute-btn,
.toolasha-ct-loot-btn,
.toolasha-ct-books-btn,
.toolasha-ct-sell-btn {
    background: ${GAME_COLORS.raisedMore};
    border: 1px solid ${GAME_COLORS.border};
    border-radius: 3px;
    color: #d4d4d4;
    cursor: pointer;
    font-family: inherit;
    font-size: 11px;
    line-height: 1.3;
    padding: 0 6px;
    white-space: nowrap;
    flex-shrink: 0;
    /* Above the tab name, which is laid over the whole header */
    z-index: 1;
}
.toolasha-ct-transmute-btn:hover,
.toolasha-ct-loot-btn:hover,
.toolasha-ct-books-btn:hover,
.toolasha-ct-sell-btn:hover { color: #fff; border-color: #6b6fa8; }
/* With a Bulk sell or Open loot button the name takes the room left between the buttons and the totals, and shortens
   there, rather than being centered across the header underneath them */
.toolasha-ct-section-header--books .toolasha-ct-section-name,
.toolasha-ct-section-header--loot .toolasha-ct-section-name,
.toolasha-ct-section-header--waiting .toolasha-ct-section-name,
.toolasha-ct-section-header--sell .toolasha-ct-section-name {
    position: static;
    flex: 1 1 0;
    min-width: 0;
}
.toolasha-ct-section-header--books .toolasha-ct-section-right,
.toolasha-ct-section-header--loot .toolasha-ct-section-right,
.toolasha-ct-section-header--sell .toolasha-ct-section-right,
.toolasha-ct-section-header--waiting .toolasha-ct-section-right { margin-left: 0; }
.toolasha-ct-section-actions {
    /* Takes no room until hover, so the count and value sit at the right edge */
    display: none;
    gap: 2px;
    flex-shrink: 0;
}
.toolasha-ct-section-header:hover .toolasha-ct-section-actions { display: flex; }
/* ---------- Inventory icon strip with our tab in it ---------- */
/* The game wraps this strip (!important) and sizes each tab at a fixed 36px, so our
   extra tab pushes it onto a second row on a narrow screen. Keep one row and let the
   tabs and their icons shrink instead; at full width nothing changes. Keyed on the icon-row
   tab's own attribute: the character-panel tab shares the class, and these rules there
   squeezed the text tabs to 36px. */
[class*="MuiTabs-flexContainer"]:has(> [data-mwi-toolasha-inv-tab]) { flex-wrap: nowrap !important; }
[class*="MuiTabs-flexContainer"]:has(> [data-mwi-toolasha-inv-tab]) > [role="tab"] {
    flex: 0 1 auto !important;
    min-width: 0 !important;
    padding-left: min(4px, 0.6vw) !important;
    padding-right: min(4px, 0.6vw) !important;
}
[class*="MuiTabs-flexContainer"]:has(> [data-mwi-toolasha-inv-tab]) > [role="tab"] > .MuiBadge-root,
[class*="MuiTabs-flexContainer"]:has(> [data-mwi-toolasha-inv-tab]) > [role="tab"] [class*="Inventory_tabIcon"] {
    width: 28px !important;
    max-width: 100% !important;
    min-width: 0 !important;
    height: auto !important;
    aspect-ratio: 1 / 1;
    flex-shrink: 1 !important;
}
[class*="MuiTabs-flexContainer"]:has(> [data-mwi-toolasha-inv-tab]) > [role="tab"] svg {
    width: 100% !important;
    height: 100% !important;
}
/* No hover on a touchscreen — actions hidden behind it would not exist there */
@media (pointer: coarse) {
    .toolasha-ct-section-actions { display: flex; }
}
.toolasha-ct-node-btn {
    background: none;
    border: none;
    color: #888;
    cursor: pointer;
    font-size: 12px;
    padding: 0 2px;
    line-height: 1;
}
.toolasha-ct-node-btn:hover { color: #ddd; }
/* Finger-sized tab actions; the name leaves the middle of the row so they cannot cover it. It keeps a readable
   width: a row too full for that puts its actions on a second line instead of past the screen edge */
@media (pointer: coarse) {
    .toolasha-ct-node-btn { min-width: 28px; min-height: 28px; flex-shrink: 0; }
    .toolasha-ct-transmute-btn,
    .toolasha-ct-loot-btn,
    .toolasha-ct-books-btn,
    .toolasha-ct-sell-btn { min-height: 28px; }
    .toolasha-ct-section-header { flex-wrap: wrap; }
    .toolasha-ct-section-name,
    .toolasha-ct-section-header--books .toolasha-ct-section-name,
    .toolasha-ct-section-header--loot .toolasha-ct-section-name,
    .toolasha-ct-section-header--waiting .toolasha-ct-section-name,
    .toolasha-ct-section-header--sell .toolasha-ct-section-name { position: static; flex: 1 1 64px; min-width: 64px; }
    .toolasha-ct-section-right { margin-left: 0; }
    .toolasha-ct-section-actions { margin-left: auto; }
}

/* ---------- Unorganized bucket header ---------- */
.toolasha-ct-unorg-header {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 10px 4px;
    margin-top: 4px;
    border-top: 1px solid #333;
    cursor: pointer;
    color: #888;
    font-size: 12px;
    flex-basis: 100%;
    flex-shrink: 0;
    box-sizing: border-box;
}
.toolasha-ct-unorg-header:hover { color: #aaa; }

.toolasha-ct-empty {
    color: #666;
    font-style: italic;
    padding: 12px 10px;
    text-align: center;
    font-size: 12px;
    flex-basis: 100%;
}

/* Drag indicator */
.toolasha-ct-section-header.toolasha-ct-section--drag-over {
    border-top: 2px solid #4a9eff;
}

/* Line break injected between tiles to force a flex row wrap */
.toolasha-ct-linebreak {
    flex-basis: 100%;
    width: 100%;
    height: 0;
    flex-shrink: 0;
}

/* ---------- Editor modal ---------- */
.toolasha-ct-modal-overlay {
    position: fixed;
    inset: 0;
    background: rgba(0,0,0,0.6);
    z-index: ${PANEL_Z_CAP + 1};
    display: flex;
    align-items: center;
    justify-content: center;
}
.toolasha-ct-modal {
    background: ${GAME_COLORS.background};
    border: 1px solid ${GAME_COLORS.frame};
    box-shadow: ${GAME_COLORS.frameGlow};
    border-radius: var(--radius-sm, 0.25rem);
    padding: 16px;
    width: min(380px, 92vw);
    max-height: 80vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    color: ${GAME_COLORS.text};
}
.toolasha-ct-modal-body {
    overflow-y: auto;
    flex: 1;
    min-height: 0;
}
.toolasha-ct-modal * { box-sizing: border-box; }
.toolasha-ct-modal h3 {
    margin: 0 0 12px;
    font-size: 15px;
    color: ${GAME_COLORS.text};
}
.toolasha-ct-modal label {
    display: block;
    font-size: 12px;
    color: ${GAME_COLORS.textDim};
    margin-bottom: 4px;
}
.toolasha-ct-modal input[type="text"],
.toolasha-ct-modal input[type="search"] {
    width: 100%;
    padding: 6px 8px;
    border: 1px solid ${GAME_COLORS.border};
    border-radius: 4px;
    background: #111;
    color: ${GAME_COLORS.text};
    font-size: 13px;
    margin-bottom: 8px;
}
.toolasha-ct-swatches {
    display: flex;
    gap: 6px;
    align-items: center;
    margin-bottom: 12px;
}
.toolasha-ct-swatch {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    border: 2px solid transparent;
    cursor: pointer;
}
.toolasha-ct-swatch--active { border-color: #fff; }
.toolasha-ct-swatch-divider {
    width: 1px;
    height: 18px;
    background: #555;
    margin: 0 2px;
}
.toolasha-ct-color-picker {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    border: 2px solid transparent;
    cursor: pointer;
    padding: 0;
    appearance: none;
    -webkit-appearance: none;
    background: none;
    overflow: hidden;
}
.toolasha-ct-color-picker--active { border-color: #fff; }
.toolasha-ct-color-picker::-webkit-color-swatch-wrapper { padding: 0; }
.toolasha-ct-color-picker::-webkit-color-swatch { border: none; border-radius: 50%; }
.toolasha-ct-color-picker::-moz-color-swatch { border: none; border-radius: 50%; }
.toolasha-ct-modal input.toolasha-ct-hex-input {
    width: 72px;
    height: 22px;
    box-sizing: border-box;
    background: #333;
    border: 1px solid #555;
    border-radius: 3px;
    color: #eee;
    font-size: 11px;
    padding: 0 5px;
    font-family: monospace;
    margin: 0;
}
.toolasha-ct-search-results {
    max-height: 160px;
    overflow-y: auto;
    margin-bottom: 8px;
}
.toolasha-ct-search-result {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 6px;
    cursor: pointer;
    border-radius: 3px;
}
.toolasha-ct-search-result:hover { background: rgba(255,255,255,0.08); }
.toolasha-ct-search-result svg {
    width: 24px;
    height: 24px;
    flex-shrink: 0;
}
.toolasha-ct-search-group-header { font-weight: 500; }
.toolasha-ct-search-level-row { padding-left: 32px; }
.toolasha-ct-level-badges {
    color: #888;
    font-size: 11px;
    margin-left: 4px;
    flex-shrink: 0;
}
.toolasha-ct-expand-btn {
    margin-left: auto;
    color: ${GAME_COLORS.textDim};
    font-size: 11px;
    flex-shrink: 0;
    padding: 0 2px;
}
.toolasha-ct-assigned-list {
    margin-top: 8px;
}
.toolasha-ct-assigned-item {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 3px 4px;
    border-radius: 3px;
}
.toolasha-ct-assigned-item:hover { background: rgba(255,255,255,0.05); }
.toolasha-ct-assigned-item.toolasha-ct-drag-over { background: rgba(255,255,255,0.12); outline: 1px dashed #888; }
.toolasha-ct-assigned-item svg {
    width: 20px;
    height: 20px;
    flex-shrink: 0;
}
.toolasha-ct-assigned-item .toolasha-ct-node-btn {
    margin-left: auto;
}
.toolasha-ct-drag-handle {
    cursor: grab;
    color: ${GAME_COLORS.textDim};
    font-size: 14px;
    flex-shrink: 0;
    user-select: none;
    padding: 0 2px;
}
.toolasha-ct-drag-handle:active { cursor: grabbing; }
.toolasha-ct-modal-footer {
    display: flex;
    justify-content: space-between;
    margin-top: 12px;
    padding-top: 8px;
    border-top: 1px solid ${GAME_COLORS.border};
}
.toolasha-ct-delete-btn {
    background: #5a1a1a;
    color: #faa;
    border: 1px solid #8a2a2a;
    border-radius: 4px;
    padding: 4px 10px;
    cursor: pointer;
    font-size: 12px;
}
.toolasha-ct-delete-btn:hover { background: #7a2a2a; }
.toolasha-ct-close-btn {
    background: ${BUTTON_LOOK.quiet.rest};
    color: ${GAME_COLORS.text};
    border: none;
    border-radius: 4px;
    padding: 4px 10px;
    cursor: pointer;
    font-size: 12px;
}
.toolasha-ct-close-btn:hover { background: ${BUTTON_LOOK.quiet.hover}; }
.toolasha-ct-clear-btn {
    background: #3a2a0a;
    color: #f0b040;
    border: 1px solid #6a4a10;
    border-radius: 4px;
    padding: 4px 10px;
    cursor: pointer;
    font-size: 12px;
}
.toolasha-ct-clear-btn:hover { background: #5a3a10; }

/* ---------- Category buttons ---------- */
.toolasha-ct-addall-label {
    margin-left: 6px;
    color: #aaa;
    cursor: pointer;
}
.toolasha-ct-categories {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-bottom: 10px;
}
.toolasha-ct-cat-btn {
    background: ${BUTTON_LOOK.quiet.rest};
    color: ${GAME_COLORS.text};
    border: 1px solid transparent;
    border-radius: 4px;
    padding: 3px 8px;
    cursor: pointer;
    font-size: 11px;
    white-space: nowrap;
}
.toolasha-ct-cat-btn:hover { background: ${BUTTON_LOOK.quiet.hover}; }
.toolasha-ct-cat-btn--added {
    background: #1a3a2a;
    color: #6c6;
    border-color: #2a5a3a;
    cursor: pointer;
}
.toolasha-ct-cat-btn--added:hover { background: #2a5a3a; }
.toolasha-ct-add-linebreak-btn {
    background: ${BUTTON_LOOK.quiet.rest};
    color: ${GAME_COLORS.text};
    border: none;
    border-radius: 4px;
    padding: 3px 10px;
    cursor: pointer;
    font-size: 11px;
}
.toolasha-ct-add-linebreak-btn:hover { background: ${BUTTON_LOOK.quiet.hover}; }

/* ---------- Category filter ---------- */
.toolasha-ct-search-row {
    display: flex;
    gap: 4px;
    margin-bottom: 8px;
}
.toolasha-ct-search-row input[type="search"] {
    flex: 1;
    margin-bottom: 0;
}
.toolasha-ct-modal .toolasha-ct-fill-line {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 6px 8px;
    border: 1px solid ${GAME_COLORS.border};
    border-radius: 4px;
    background: #111;
    color: ${GAME_COLORS.text};
    font-size: 13px;
    margin-bottom: 8px;
    text-align: left;
    cursor: pointer;
}
.toolasha-ct-fill-line-text { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.toolasha-ct-fill-line:focus-visible { outline: 2px solid ${GAME_COLORS.text}; outline-offset: 2px; }
/* Fixed, so neither the editor body nor the modal's edge clips it */
.toolasha-ct-fill {
    position: fixed;
    z-index: 1;
    overflow-y: auto;
    padding: 4px 8px;
    border: 1px solid ${GAME_COLORS.frame};
    border-radius: 4px;
    background: ${GAME_COLORS.background};
    box-shadow: ${GAME_COLORS.frameGlow};
}
.toolasha-ct-fill[hidden] { display: none; }
.toolasha-ct-modal .toolasha-ct-fill-opt {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 28px;
    margin: 0;
    color: ${GAME_COLORS.text};
    font-size: 13px;
    cursor: pointer;
}
.toolasha-ct-fill-opt input { width: 18px; height: 18px; margin: 0; flex-shrink: 0; cursor: pointer; }
.toolasha-ct-fill-opt input:focus-visible { outline: 2px solid ${GAME_COLORS.text}; outline-offset: 2px; }
@media (pointer: coarse) {
    .toolasha-ct-modal .toolasha-ct-fill-opt { min-height: 40px; }
}
.toolasha-ct-fill-note { font-size: 12px; color: ${GAME_COLORS.textDim}; margin: 4px 0 8px; }
.toolasha-ct-cat-filter {
    padding: 4px 6px;
    border: 1px solid ${GAME_COLORS.border};
    border-radius: 4px;
    background: #111;
    color: ${GAME_COLORS.text};
    font-size: 12px;
    min-width: 100px;
}

/* ---------- Tile drag & drop ---------- */
.toolasha-ct-tile-dragging { opacity: 0.4; }
.toolasha-ct-section-header.toolasha-ct-tile-drop-target,
.toolasha-ct-unorg-header.toolasha-ct-tile-drop-target {
    background: rgba(74, 158, 255, 0.15) !important;
    box-shadow: inset 0 0 0 1px rgba(74, 158, 255, 0.4);
}
.toolasha-ct-active [class*="Item_itemContainer"].toolasha-ct-drop-before {
    box-shadow: -2px 0 0 0 #4a9eff;
}
.toolasha-ct-active [class*="Item_itemContainer"].toolasha-ct-drop-after {
    box-shadow: 2px 0 0 0 #4a9eff;
}
`;

// Sprite URL cache — needed for editor modal item search results
let _spriteBaseUrl = null;

/**
 * Discover the game's items SVG sprite URL
 * @returns {string|null}
 */
function getSpriteBaseUrl() {
    if (_spriteBaseUrl) return _spriteBaseUrl;
    const allUses = document.querySelectorAll('svg use');
    for (const useEl of allUses) {
        const href = useEl.getAttribute('href') || useEl.getAttribute('xlink:href') || '';
        if (href.includes('items_sprite')) {
            const hashIdx = href.indexOf('#');
            if (hashIdx > 0) {
                _spriteBaseUrl = href.slice(0, hashIdx);
                return _spriteBaseUrl;
            }
        }
    }
    return null;
}

/** Press events kept inside the portaled Add to Tab panel so the game's click-away closer never sees them. */
const PANEL_PRESS_EVENTS = ['touchstart', 'touchend', 'mousedown', 'mouseup', 'pointerdown', 'pointerup'];

// Color presets for tab accents
/** Classes a drag leaves on the tile it hovers */
const DROP_MARKERS = ['toolasha-ct-drop-before', 'toolasha-ct-drop-after'];

const COLOR_PRESETS = ['#e06060', '#e0a030', '#40c060', '#40a0e0', '#a060e0', '#e060c0'];

/**
 * What the item-count badge on a tab header means, as a hover explanation.
 *
 * The count is how many items the tab is *configured* to hold, not how many
 * tiles are currently drawn. Custom Tabs normally expands a native category
 * when its collapsed state omits owned tiles; the ⚠ beside the tab's name is
 * the fallback when the game exposes no usable category toggle.
 *
 * @param {number} count - Configured item count, line breaks excluded
 * @returns {string}
 */
export function tabItemCountTooltip(count) {
    return `${count} item${count === 1 ? '' : 's'} assigned to this tab`;
}

/**
 * The tiles a collapsed tab's rolled-up total counts: its own items' and every descendant's, still in `tileMap`.
 * Enhanced tiles are registered under both their base and +N keys, and an hrid can repeat across parent and child
 * tabs, so each tile is listed once.
 * @param {object} tab
 * @param {Map<string, HTMLElement[]>} tileMap - Only read
 * @returns {HTMLElement[]}
 */
export function rollupTiles(tab, tileMap) {
    const counted = new Set();
    const collect = (node) => {
        for (const hrid of node.items) {
            if (hrid === LINEBREAK_HRID) continue;
            const tiles = isMarkKey(node, hrid)
                ? exactTiles(hrid, tileMap)
                : tileMap.get(resolveStoredHrid(hrid, (key) => tileMap.has(key))) || [];
            for (const tile of tiles) counted.add(tile);
        }
        for (const child of node.children) collect(child);
    };
    collect(tab);
    return [...counted];
}

/**
 * What the value badge on a tab header means, as a hover explanation.
 *
 * States which price it is summed at — ask, bid, or whatever the "badges on
 * none" sort mode is set to — and across how many tiles, since that can run
 * short of the configured item count when the game has not exposed a usable
 * tile for an owned item.
 *
 * @param {string} valueKey - Tile dataset key the total was summed from,
 *   e.g. `askValue`; the tooltip names the price by stripping the suffix
 * @param {number} tileCount - How many tiles the total was summed across
 * @returns {string}
 */
export function tabValueTooltip(valueKey, tileCount) {
    const priceWord = valueKey.replace(/Value$/, '');
    return (
        `Total ${priceWord} value of the ${tileCount} item${tileCount === 1 ? '' : 's'} shown in this tab, ` +
        `from Toollennium's inventory badges.`
    );
}

/** How many times a pulled config is read before giving up, and the wait that grows between reads */
const PULL_READ_ATTEMPTS = 4;
const PULL_READ_BACKOFF_MS = 400;

/**
 * A header button that starts a walk over the tab's items, or null when the tab has it off, the walk is absent or
 * nothing in the tab suits it.
 */
function walkHeaderButton(ui, tab, { field, walk: getWalk, has, className, label, title }) {
    const entries = () => ui._walkEntries(tab);
    try {
        if (tab[field] !== true) return null;
        const walk = getWalk();
        // Kept while its own walk runs, though the stacks it has finished are gone
        if (!walk || !(walk.isRunningFor?.(tab.id) || has([...entries(), ...ui._splitEntries(tab)]))) return null;
    } catch (error) {
        console.error(`[CustomTabs] ${label} check failed:`, error);
        return null;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = label;
    button.dataset.tabId = tab.id;
    button.title = title + ui._leftOutNote(tab);
    button.draggable = false;
    // The press may open a chest: a held Enter is one press
    blockHeldKey(button);
    button.addEventListener('click', (event) => {
        // The header's own click opens and closes the tab; the game's popups close on a press outside them
        event.stopPropagation();
        if (!has(entries()) && has(ui._splitEntries(tab))) {
            ui._sayLeftOut(button, label);
            return;
        }
        const result = getWalk()?.start({
            tabId: tab.id,
            anchor: button,
            ...ui._asShown(tab, entries()),
            ...ui._walkGuard(tab),
            holds: (hrid) => {
                const now = findTab(ui._config, tab.id)?.tab;
                return Boolean(now) && ui._walkEntries(now).includes(hrid);
            },
        });
        if (result && !result.started && result.message) {
            button.textContent = result.message;
            setTimeout(() => {
                if (button.isConnected) button.textContent = label;
            }, 3000);
        }
    });
    return button;
}

/** @returns {Set<string>} The bag's stacks as rule keys: the hrid, with `+N` above level 0 */
function bagKeys() {
    return new Set(
        (dataManager.getInventory() || [])
            .filter((item) => item.itemLocationHrid === '/item_locations/inventory' && item.count > 0)
            .map((item) => item.itemHrid + (item.enhancementLevel > 0 ? `+${item.enhancementLevel}` : ''))
    );
}

/** @returns {boolean} Whether the tab with this id takes no items by hand: it fills by mark alone */
const isRuleAt = (config, tabId) => {
    const tab = tabId && config ? findTab(config, tabId)?.tab : null;
    return Boolean(tab) && !picksShown(tab);
};

/** @returns {boolean} Whether a tile is in this tab by a mark and no pick, so it cannot be taken out by hand */
const isMarkTile = (config, tabId, hrid) => {
    const tab = tabId && config ? findTab(config, tabId)?.tab : null;
    if (!tab || !isRuleTab(tab)) return false;
    if (!picksShown(tab)) return true;
    const holds = (key) => tab.items.includes(resolveStoredHrid(key, (other) => tab.items.includes(other)));
    return !holds(hrid) && !holds(getBaseHrid(hrid));
};

/**
 * Whether a tab's tiles stand in alchemy order: it asks to, and has no line breaks (such a section keeps the
 * player's arrangement, as under the value sort).
 * @param {Object|null} config
 * @param {string} tabId
 * @returns {boolean}
 */
function ordersByAlchemy(config, tabId) {
    const tab = tabId && config ? findTab(config, tabId)?.tab : null;
    // A rule tab's stored line breaks are not drawn
    return isAlchemySorted(tab) && (!picksShown(tab) || !tab.items.includes(LINEBREAK_HRID));
}

export default class CustomTabsUI {
    constructor() {
        this._isActive = false;
        this._config = null;
        // Which character `_config` was loaded for. Every write and every render
        // is checked against this rather than against "whoever is current now" —
        // see `_isConfigForCurrentCharacter`.
        this._configCharId = null;
        // Whether `_config` came out of a readable store, and how many sync pulls are still being taken in: an edit
        // from another script on the page is refused without the first or during the second
        this._configRead = false;
        this._pullsPending = 0;
        // Whether the last save asked for has yet to land (waiting out its debounce, or failed)
        this._saveAsks = 0;
        this._unwritten = false;
        // How often the player has opened or closed tabs, so an undo does not close one they have since chosen
        this._openEpoch = Math.random().toString(36).slice(2);
        this._openToggles = new Map();
        this._openAllToggles = 0;
        // The supplied rules as the tabs are drawn from them, held while the player is on the bag
        this._drawn = undefined;
        this._lastTouchEnd = 0;
        this._touching = false;
        // Bumped by every `_reloadForCurrentCharacter`; only the newest reload
        // is allowed to set `_configCharId`, and it always does
        this._reloadGeneration = 0;
        this._onCharacterInitialized = null;
        this._tabBtn = null;
        this._invContainer = null;
        this._injectedEls = []; // Elements we injected into Inventory_items (headers, topbar)
        this._unregisterHandlers = [];
        this._onItemsUpdated = null;
        this._styleEl = null;
        this._shareStyleEl = null;
        this._unorgOpen = true;
        this._editorTabId = null;
        this._deleteConfirmId = null;
        this._dragInProgress = false; // Suppress click-toggles immediately after a drag-drop
        this._dragSource = null; // The element the running drag started on
        this._inventoryTabEl = null; // Ref to native Inventory tab button (for restore on cleanup)
        this._expandedSearchHrids = null; // Set of base hrids expanded in the item picker
        this._isApplying = false; // Guard against concurrent _applyLayout calls
        this._needsAnotherPass = false; // Deferred layout re-run flag
        this._badgeRefreshRunning = false; // A post-layout badge render is waiting or rendering
        this._badgeRefreshWanted = false; // Another badge render was requested meanwhile
        this._lastRebuildTileCount = 0; // Tile count at last full rebuild (detects inventory changes)
        this._overflowMenu = null; // {close, remove} for the "⋯" menu
        this._actionBtnsEl = null; // +Tab/Export/Import appended to sort controls row on Toolasha tab
        this._tileObserver = null; // MutationObserver for instant tile visibility on React swaps
        this._layoutSnapshot = null; // What the last completed pass drew, or null
        this._sortedGroups = []; // Runs of tiles the last pass ordered by value
        this._alchemyPicks = new AlchemySortPicks(); // For tabs sorted by alchemy profit
        this._hiddenPanel = null; // The hidden panel whose showing is being waited for
        this._hiddenPanelObserver = null;
        this._observedContainer = null; // Container currently being observed by _tileObserver
        this._dragBoundTiles = new WeakSet();
        // Divided stacks, as the last pass drew them
        this._shares = new Map();
        this._tileShares = new WeakMap();
        this._shareTiles = new Map();
        this._shareEls = new Map();
        this._shareOrigin = new WeakMap();
        this._shareParts = new WeakMap();
        this._usedShareEls = null;
        this._placedTiles = null; // Tiles the running layout pass has shown (Set), null outside one
        this._headerTotals = []; // What each injected header's total is summed from, see _drawHeaderTotal
        this._headerTotalsState = null; // The tiles and values those totals were drawn from
        this._unlistenPulls = null; // Unsubscribe from sync pulls, while initialized
        this._relayoutAfterDrag = false; // A pulled config arrived mid-drag; redraw once the drag ends
        // Clicking a native collapsed-category toggle schedules a React render. Keep that
        // exact button latched until its label changes so tile-observer passes fired by the
        // same render cannot click it a second time and toggle the category closed again.
        this._nativeCategoryExpandRequests = new WeakSet();
        // Native inventory tabs (game patch 2026-09): the game renders tiles only for the selected
        // tab, so the Toolasha view selects "All" and hands the player's own choice back on leaving.
        this._nativeAllTabClicks = 0;
        this._savedNativeInvTab = null; // { charId, key } — the tab selected before "All" was forced
        // A choice stored by an earlier page whose Toolasha view was still open at reload. Consumed
        // once, when the native strip first exists, unless the view opens first (its exit restores).
        this._storedNativeTabPending = false;
        // Toolasha tab in the inventory's own strip (layouts with an "All" native tab)
        this._invTabBtn = null;
        this._invTabList = null; // The strip it was placed in
        this._invStripObserver = null; // Re-inserts it when React rebuilds the strip
        this._invStripClickHandler = null; // Capture-phase listener: a native tab click leaves the view
        this._invStripRoot = null; // The tabs container both of those are attached to
        this._hiddenNativeTabindex = null; // The hidden tab's own tabindex, put back with its marks
        this._sawInventoryStrip = false; // Sticky: once seen, the character-panel button is never used
        this._hiddenNativeSelection = null; // The native tab the game has selected, visually cleared
        this._issuingNativeClick = false; // Our own .click() on a native tab is not the player's
        // Character-panel placement: the tab the game has selected there, visually cleared by the view
        this._hiddenCharPanelSelection = null;
        this._hiddenCharPanelLabel = null; // Its label, to find React's replacement for it
    }

    // -----------------------------------------------------------------------
    // Lifecycle
    // -----------------------------------------------------------------------

    async initialize() {
        const charId = dataManager.getCurrentCharacterId();
        // The ticket has to live here rather than in the feature wrapper, and
        // this is the one site in the class where a guard in the wrapper could
        // not stand in for it. `CustomTabsFeature.disable()` runs
        // `this.ui?.cleanup(); this.ui = null;` — so a teardown landing inside
        // the read below cleans a half-built instance and then drops the only
        // reference to it, while this call is still suspended on `this`. The
        // resumed tail used to inject its stylesheet, both `domObserver.onClass`
        // watchers, the `onReady` catch-up and its retry interval, two
        // `config.onSettingChange` subscriptions, the `items_updated` rAF loop,
        // the sort-mode subscription, the `character_initialized` reload and the
        // loadout-snapshot subscription — all onto an instance no future
        // `cleanup()` can ever reach, because nothing holds it any more. Every
        // other site in this class self-heals on the next switch; this one is
        // the only leak that is permanent for the life of the tab, and it keeps
        // rewriting inventory DOM off a departed character's config.
        const ticket = captureOwner(this);
        this._config = await loadConfig(charId);
        // Gates the whole tail — there is only one await in this body, and the
        // registrations below run in sequence off it.
        if (!stillOurs(ticket)) return;
        adoptConfigBaseline(charId, this._config);
        this._configRead = configWasRead(this._config);
        this._configCharId = charId;
        this._storedNativeTabPending = true;
        this._unlistenPulls = onSyncPullApplied((written) => this._adoptPulledConfig(written));
        this._unregisterHandlers.push(
            onRulesChange(() => this._onRulesChange()),
            () => this._unbindRulesHold?.()
        );
        const assistant = bulkSellAssistant();
        if (assistant) {
            this._unregisterHandlers.push(
                assistant.setTabConfigSource(() => ({
                    characterId: this._configCharId,
                    config: this._config,
                    drawnRules: this._drawnRules(),
                    why: this._sellRefusal(),
                })),
                assistant.onReadyChange((ready) => this._onBulkSellReady(ready))
            );
        }

        // Inject CSS
        this._styleEl = document.createElement('style');
        this._styleEl.textContent = PANEL_CSS;
        document.head.appendChild(this._styleEl);
        this._syncNativeGapStyle();

        // Also fires for the inventory's own strip (post-2026-09 DOM), which is when a stored
        // native tab choice can first be handed back — and, with the view already open, when the
        // "All" switch can first happen. The tile observer cannot stand in for this: a selected
        // native tab with no tiles mounts no Item_itemContainer for it to see.
        const unregister = domObserver.onClass('CustomTabs', 'TabsComponent_tabsContainer', (el) => {
            this._tryInjectTabButton();
            this._consumeStoredNativeTab();
            if (this._isActive && el?.closest?.('[class*="Inventory_items"]')) this._applyLayout();
        });
        this._unregisterHandlers.push(unregister);

        // Inject tab button into character panel tab bar. @run-at document-start: a tab bar
        // rendered before the shared observer attaches to document.body is invisible to the
        // class watcher, so the catch-up (and its retry fallback) waits for the observer's
        // actual-ready signal (immediate if it is already attached).
        this._unregisterHandlers.push(
            domObserver.onReady('CustomTabsCatchUp', () => {
                this._tryInjectTabButton();
                this._consumeStoredNativeTab();

                if (!this._tabBtn) {
                    let retries = 0;
                    const retryInterval = setInterval(() => {
                        retries++;
                        this._tryInjectTabButton();
                        this._consumeStoredNativeTab();
                        if (this._tabBtn || this._invTabBtn || retries >= 20) clearInterval(retryInterval);
                    }, 500);
                    this._unregisterHandlers.push(() => clearInterval(retryInterval));
                }
            })
        );

        // Live setting change for default-tab behaviour
        const unregisterDefaultTab = config.onSettingChange('inventoryTabs_defaultTab', () => {
            this._applyDefaultTabSetting();
        });
        this._unregisterHandlers.push(unregisterDefaultTab);

        // Live setting change for where the Toolasha tab goes
        const unregisterPlacement = config.onSettingChange('inventoryTabs_iconRowTab', () => {
            this._switchTabPlacement();
        });
        this._unregisterHandlers.push(unregisterPlacement);

        // Live setting change for the section totals (they are only drawn on a full rebuild)
        const unregisterCategoryTotals = config.onSettingChange('invCategoryTotals', () =>
            this._onCategoryTotalsChange()
        );
        this._unregisterHandlers.push(unregisterCategoryTotals);

        // Live setting change for tile gap
        const unregisterTileGap = config.onSettingChange('inventoryTabs_tileGap', () => {
            if (this._isActive) this._applyTileGap();
            this._syncNativeGapStyle();
        });
        this._unregisterHandlers.push(unregisterTileGap);

        // The built-in loadout mark comes and goes with Loadout Snapshot, and once its store is read
        this._unregisterHandlers.push(config.onSettingChange('loadoutSnapshot', () => this._releaseRules()));

        // Re-apply layout when inventory changes.
        // Uses requestAnimationFrame instead of a long debounce — rAF fires at the next frame
        // boundary (~16ms), by which point React has finished swapping tile elements for
        // enhancement level changes. A 200ms debounce caused the enhanced item to disappear
        // from the custom tab for ~200ms while the new tile had no toolasha-ct-visible class.
        // Only this trigger may skip the layout, and only while nothing but counts and values moved (see
        // `_layoutUnchanged`). A hidden browser tab runs no animation frames, so an update that arrives there is
        // remembered and the frame that fires on return runs in full.
        let rafId = null;
        let arrivedHidden = false;
        this._onItemsUpdated = (data) => {
            arrivedHidden ||= document.visibilityState === 'hidden';
            if (rafId) cancelAnimationFrame(rafId);
            rafId = requestAnimationFrame(() => {
                rafId = null;
                const ifUnchanged = !arrivedHidden;
                arrivedHidden = false;
                if (this._isActive && !this._deferWhileHidden()) this._applyLayout({ ifUnchanged });
            });
            // Check if any changed items have a higher enhancement than bound items
            this._checkBindingEnhancements(data);
        };
        dataManager.on('items_updated', this._onItemsUpdated);

        // Re-apply layout when sort mode changes
        const unregisterSort = inventorySort.onModeChange(() => {
            if (this._isActive) this._applyLayout();
        });
        this._unregisterHandlers.push(unregisterSort);

        // A forced reprice rewrites the tiles' values; the section totals and the value-sorted order
        // are computed here, not by the native category pass, so they are redone through the guarded path
        const redrawSorted = () => {
            if (this._isActive && anyAlchemySorted(this._config?.tabs)) this._applyLayout();
        };
        this._unregisterHandlers.push(
            ...this._alchemyPicks.listen(redrawSorted),
            () => this._alchemyPicks.reset(),
            () => this._unbindGridLeave?.()
        );

        const unregisterReprice = inventoryBadgeManager.onRepriced(() => {
            if (this._isActive) this._applyLayout();
        });
        this._unregisterHandlers.push(unregisterReprice);

        // Inject "Add to Tab" button into item action menus
        const unregisterItemAction = domObserver.onClass('CustomTabs_itemAction', 'Item_actionMenu', (menu) => {
            this._injectAddToTabButton(menu);
        });
        this._unregisterHandlers.push(unregisterItemAction);

        // Reload the config when the character changes, without waiting for the
        // feature registry to tear this UI down and build a new one.
        //
        // `character_initialized` rather than `character_switched`: it is emitted
        // only once the arriving character's data is actually in place, which is
        // the first moment a re-render has the right inventory to draw against.
        // `character_switched` fires before that, so a re-render on it would draw
        // the arriving character's tabs against the departing one's inventory.
        //
        // This listener used to be justified by a second claim as well — that the
        // data manager skipped both `character_switching` and `character_switched`
        // inside its rapid-switch window, taking the disable()/initialize() cycle
        // with them. That is no longer true: both halves of the lifecycle now
        // always fire, in the same order as a slow switch, and only the feature
        // teardown is coalesced (`data-manager.js`, the block above
        // `isRapidSwitch`, which now drives nothing but a warning). The reason
        // above stands on its own and is the one that matters.
        // The returned promise is what an awaiting emitter (and the tests) can
        // wait on; the data manager does not await this event, and does not
        // need to — until it resolves, `_configCharId` is null and every write
        // and render is refused.
        this._onCharacterInitialized = () =>
            this._reloadForCurrentCharacter().catch((error) => {
                console.error('[CustomTabs] Reloading tabs after a character switch failed:', error);
            });
        dataManager.on('character_initialized', this._onCharacterInitialized);

        // Subscribe to loadout snapshot updates for auto-sync of loadout bindings
        this._loadoutBindingHandler = () => this._onLoadoutSnapshotUpdate();
        getLoadoutSnapshot().onUpdate(this._loadoutBindingHandler);
        this._unregisterHandlers.push(() => {
            getLoadoutSnapshot().offUpdate(this._loadoutBindingHandler);
        });
        this._releaseRulesWhenLoadoutsRead();
    }

    cleanup() {
        noteTeardown(this);
        this._unwatchHiddenPanel();
        // The game's own selection goes back before the restore below reads it
        if (this._isActive && this._invTabBtn) this._restoreHiddenNativeSelection();
        if (this._isActive && this._tabBtn) {
            this._markCharPanelTab(this._hiddenCharPanelSelection, this._hiddenCharPanelLabel);
        }
        this._hiddenCharPanelSelection = null;
        this._hiddenCharPanelLabel = null;
        // Memory-only: a stored choice is left for the next instance, which may be drawing a
        // different character by the time a storage read would return.
        const held = this._savedNativeInvTab;
        if (this._isActive && held && !this._findNativeInventoryTabList(this._findInvContainer())) {
            // The inventory is unmounted (character panel on another tab): nothing to click now,
            // and with the feature off no instance would ever hand the choice back
            this._savedNativeInvTab = null;
            this._deferNativeTabRestore(held);
        } else if (this._isActive) {
            this._restoreNativeInventoryTab({ allowStored: false }).catch((error) => {
                console.error('[CustomTabs] Restoring the native inventory tab failed:', error);
            });
        }
        if (this._inventoryTabEl) {
            this._inventoryTabEl.style.display = '';
            this._inventoryTabEl = null;
        }

        this._clearLayout();
        this._removeStripTab();

        if (this._onItemsUpdated) {
            dataManager.off('items_updated', this._onItemsUpdated);
            this._onItemsUpdated = null;
        }
        if (this._onCharacterInitialized) {
            dataManager.off('character_initialized', this._onCharacterInitialized);
            this._onCharacterInitialized = null;
        }
        for (const unreg of this._unregisterHandlers) {
            if (typeof unreg === 'function') unreg();
        }
        this._unregisterHandlers = [];
        this._unlistenPulls?.();
        this._unlistenPulls = null;

        this._tabBtn?.remove();
        this._actionBtnsEl?.remove();
        this._actionBtnsEl = null;
        this._overflowMenu?.remove();
        this._overflowMenu = null;
        this._styleEl?.remove();
        this._shareStyleEl?.remove();
        this._shareStyleEl = null;
        document.querySelectorAll('.toolasha-ct-add-to-tab').forEach((el) => el.remove());
        document.querySelectorAll('.toolasha-ct-add-to-tab-panel').forEach((el) => el.remove());
        // The editor hangs off document.body, so `_clearLayout`'s sweep of the
        // inventory container never sees it. Left standing it is a live dialog
        // wired to a UI that no longer exists — every button edits the discarded
        // `_config` and `_save()` refuses the write, and re-enabling the feature
        // builds a second UI underneath it.
        document.querySelectorAll('.toolasha-ct-modal-overlay').forEach((el) => el.remove());
        this._editorTabId = null;
        this._isActive = false;
        this._configCharId = null;
        this._configRead = false;
        this._drawn = undefined;
    }

    /**
     * Whether the config in hand belongs to the character that is current now.
     *
     * The safety net the whole fix hangs off. `_config` is loaded once and kept
     * for the UI's lifetime, and that lifetime is NOT guaranteed to end at a
     * character switch, so "current character" and "the character these tabs
     * came from" are two different questions and every write has to ask the
     * second one.
     * @returns {boolean}
     */
    _isConfigForCurrentCharacter() {
        return this._configCharId === dataManager.getCurrentCharacterId();
    }

    /**
     * A sync pull wrote this character's tab config: take it in, and redraw only if it changed.
     *
     * The key is live-safe: a save made before this has taken the pull in finds the stored copy moved off the
     * panel's baseline and folds it under the edit rather than writing over it (`saveConfig`), so nothing the pull
     * brought is lost meanwhile. Taking it in also moves the baseline, so later saves are written whole again. The
     * redraw waits out a drag, since rebuilding the headers under one cancels it.
     * @param {Record<string, Array<string>>} written - The keys the pull wrote, by store
     * @returns {Promise<void>}
     */
    async _adoptPulledConfig(written) {
        const charId = this._configCharId;
        if (!charId || !this._isConfigForCurrentCharacter() || !pullWroteConfig(charId, written)) return;
        this._pullsPending++;
        try {
            await this._takeInPull(charId);
        } finally {
            this._pullsPending--;
        }
    }

    /**
     * The read and the adoption `_adoptPulledConfig` counts as pending.
     * @param {string} charId - Whose config the pull wrote
     * @returns {Promise<void>}
     */
    async _takeInPull(charId) {
        const generation = this._reloadGeneration;
        let loaded = null;
        for (let attempt = 0; attempt < PULL_READ_ATTEMPTS && !loaded; attempt++) {
            if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, PULL_READ_BACKOFF_MS * attempt));
            if (generation !== this._reloadGeneration || this._configCharId !== charId) return;
            try {
                loaded = await loadConfig(charId, { strict: true, over: this._config });
            } catch (error) {
                console.warn(`[CustomTabs] Reading the pulled tabs failed (attempt ${attempt + 1}):`, error);
            }
        }
        if (!loaded) {
            console.error('[CustomTabs] Gave up reading the pulled tabs; the tabs in hand stay until a reload');
            // Only for the config the pull was about: a switch during the last read has loaded another
            if (generation === this._reloadGeneration && this._configCharId === charId) this._configRead = false;
            return;
        }
        if (generation !== this._reloadGeneration || this._configCharId !== charId) return;
        this._configRead = true;
        if (JSON.stringify(loaded) === JSON.stringify(this._config)) {
            adoptConfigBaseline(charId, loaded);
            return;
        }
        this._config = loaded;
        adoptConfigBaseline(charId, loaded);
        this._boundBaseHrids = null;
        if (!this._isActive) return;
        if (this._isDragging()) {
            this._relayoutAfterDrag = true;
            return;
        }
        this._removeInjectedEls();
        await this._applyLayout();
    }

    /**
     * The layout in hand, for another script on the page.
     * @param {string} characterId - Whose layout is expected
     * @returns {{config: Object}|{why: string}} The held config itself (not a copy), or why it cannot be used
     */
    layoutFor(characterId) {
        if (!this._config || this._configCharId !== characterId || !this._isConfigForCurrentCharacter()) {
            return { why: 'not loaded' };
        }
        if (!this._configRead) return { why: 'the saved tabs could not be read' };
        return { config: this._config };
    }

    /**
     * @returns {boolean} Whether the layout in hand holds a save that has not landed
     */
    hasUnwrittenSave() {
        return this._unwritten;
    }

    /**
     * @param {string} tabId
     * @returns {string} A mark that changes when the player opens or closes this tab, or all of them
     */
    openStamp(tabId) {
        return `${this._openEpoch}:${this._openAllToggles}:${this._openToggles.get(tabId) || 0}`;
    }

    /**
     * Write the layout in hand now, for a caller that needs the stored copy to match it.
     * @returns {Promise<boolean|undefined>} The save
     */
    saveHeld() {
        return this._save();
    }

    /**
     * Why the layout cannot be edited from outside the panel right now.
     * @returns {string|null}
     */
    outsideEditRefusal() {
        if (this._pullsPending > 0) return 'a sync is being taken in';
        // The editor holds what the player is typing; `_editorTabId` stays set after it closes, so ask the page
        if (document.querySelector('.toolasha-ct-modal-overlay')) return 'a tab editor is open';
        if (this._isDragging()) return 'the player is dragging';
        return null;
    }

    /**
     * Take in a layout edited outside the panel: held, drawn and saved as the player's own edits are.
     * @param {Object} next - The edited copy of the held config
     * @returns {Promise<boolean|undefined>} The save
     */
    commitOutsideEdit(next) {
        this._config = next;
        this._boundBaseHrids = null;
        const saved = this._save();
        if (this._isActive) {
            this._removeInjectedEls();
            this._applyLayout();
        }
        return saved;
    }

    /**
     * Whether a tile or a tab header is being dragged. A dragged element a redraw removed never fires `dragend`, so
     * one that has left the page ends its drag here.
     * @returns {boolean}
     */
    _isDragging() {
        if (!this._dragInProgress && !this._tileDragData) return false;
        if (this._dragSource && !this._dragSource.isConnected) {
            this._dragSource = null;
            this._dragInProgress = false;
            this._tileDragData = null;
            return false;
        }
        return true;
    }

    // -----------------------------------------------------------------------
    // Tabs that fill by mark
    // -----------------------------------------------------------------------

    /** Whether the player is on the bag (mouse over it, a drag, a touch just made), so nothing may move */
    _bagHeld() {
        return (
            (!hasCoarsePointer() && !this._pointerLeft && Boolean(this._invContainer?.matches(':hover'))) ||
            this._touching ||
            Date.now() - this._lastTouchEnd < TOUCH_HOLD_MS ||
            Boolean(this._isDragging())
        );
    }

    /** Whether the drawn rules are behind the supplied ones and may be brought up, the player not being on the bag */
    _rulesStale() {
        const drawn = this._drawn;
        if (drawn?.characterId !== dataManager.getCurrentCharacterId()) return true;
        return drawn.version !== rulesVersionNow() && !this._bagHeld();
    }

    /**
     * Take the supplied rules in for drawing. Only a layout pass does, so what counts as drawn is on screen; or
     * anything while none of the tabs are showing.
     * @param {boolean} [force] - Nothing is on screen to hold still
     */
    _adoptRules(force = false) {
        if (!force && !this._rulesStale()) return;
        const characterId = dataManager.getCurrentCharacterId();
        this._drawn = { characterId, version: rulesVersionNow(), rules: liveRules() };
    }

    /** @returns {?Map|undefined} The rules the tabs are drawn from; undefined when none have been drawn */
    _drawnRules() {
        return this._drawn && this._drawn.characterId === dataManager.getCurrentCharacterId()
            ? this._drawn.rules
            : undefined;
    }

    /** The layout as drawn: rule tabs holding their rule's keys. The stored config, which edits go to, otherwise */
    _view() {
        if (!hasRuleTab(this._config?.tabs)) return this._config;
        const drawn = this._drawnRules();
        return resolveRuleTabs(
            this._config,
            drawn === undefined ? liveRules() : drawn,
            config.getSetting('inventoryTabs_topTabPriority')
        );
    }

    _onRulesChange() {
        if (!this._isActive) {
            this._adoptRules(true);
            return;
        }
        if (!hasRuleTab(this._config?.tabs)) {
            this._adoptRules(true);
            return;
        }
        if (!this._rulesStale() || this._deferWhileHidden()) return;
        this._applyLayout().catch((error) => console.error('[CustomTabs] Redrawing for new marks failed:', error));
    }

    /** The player has let go of the bag: draw what arrived meanwhile */
    _releaseRules() {
        if (this._drawn && this._drawn.version !== rulesVersionNow()) this._onRulesChange();
    }

    /** The loadout store fills after start and says nothing when it has: draw its mark then */
    async _releaseRulesWhenLoadoutsRead() {
        const ticket = captureOwner(this);
        try {
            await getLoadoutSnapshot().whenReady?.();
            if (stillOurs(ticket)) this._releaseRules();
        } catch (error) {
            console.error('[CustomTabs] Waiting for the loadouts failed:', error);
        }
    }

    /** @param {HTMLElement} invContainer */
    _watchRulesHold(invContainer) {
        if (this._rulesHoldBound === invContainer) return;
        this._unbindRulesHold?.();
        let timer = null;
        const passive = { passive: true };
        const down = (event) => {
            clearTimeout(timer);
            this._touching = true;
            // A tile the game replaces under the finger sends its touch end nowhere but to itself
            event?.target?.addEventListener('touchend', up, { passive: true, once: true });
            event?.target?.addEventListener('touchcancel', up, { passive: true, once: true });
        };
        const up = () => {
            this._touching = false;
            this._lastTouchEnd = Date.now();
            clearTimeout(timer);
            timer = setTimeout(() => {
                this._lastTouchEnd = 0;
                this._releaseRules();
            }, TOUCH_HOLD_MS);
        };
        // The leave itself ends the hold: `:hover` may still read true inside the event
        const left = () => {
            this._pointerLeft = true;
            this._releaseRules();
        };
        const entered = () => {
            this._pointerLeft = false;
        };
        this._pointerLeft = false;
        invContainer.addEventListener('mouseenter', entered);
        // A pointer already there when this is bound, or one whose enter was missed
        invContainer.addEventListener('mousemove', entered, passive);
        invContainer.addEventListener('touchstart', down, passive);
        invContainer.addEventListener('touchend', up, passive);
        invContainer.addEventListener('touchcancel', up, passive);
        invContainer.addEventListener('mouseleave', left);
        this._rulesHoldBound = invContainer;
        this._unbindRulesHold = () => {
            clearTimeout(timer);
            this._touching = false;
            invContainer.removeEventListener('touchstart', down);
            invContainer.removeEventListener('touchend', up);
            invContainer.removeEventListener('touchcancel', up);
            invContainer.removeEventListener('mouseleave', left);
            invContainer.removeEventListener('mouseenter', entered);
            invContainer.removeEventListener('mousemove', entered);
            this._rulesHoldBound = null;
            this._unbindRulesHold = null;
        };
    }

    /** The entries a button may act on: held by the tab both as drawn and by the live rules */
    _walkEntries(tab) {
        const topTabPriority = config.getSetting('inventoryTabs_topTabPriority');
        if (!hasRuleTab(this._config?.tabs)) return shownTabEntries(this._config, tab, { topTabPriority });
        return actableEntries(this._config, tab.id, {
            drawn: this._drawnRules(),
            live: liveRules(),
            topTabPriority,
        });
    }

    /** @returns {string[]} What a walk on this tab leaves out: shared stacks and loadout copies */
    _splitEntries(tab) {
        return splitEntries(this._config, tab.id, {
            live: liveRules(),
            topTabPriority: config.getSetting('inventoryTabs_topTabPriority'),
        });
    }

    /** @returns {string} A walk button's hover line about what it leaves out, or nothing */
    _leftOutNote(tab) {
        const names = this._splitEntries(tab).map((key) => {
            const base = getBaseHrid(key);
            const name = dataManager.getInitClientData()?.itemDetailMap?.[base]?.name ?? base.split('/').pop();
            return name + key.slice(base.length).replace('+', ' +');
        });
        return names.length ? `. Left out, shared or kept for loadouts: ${names.join(', ')}` : '';
    }

    /** Say on a walk's button that it has nothing but what it does not take */
    _sayLeftOut(button, label) {
        button.textContent = 'Shared or in loadouts, left out';
        setTimeout(() => {
            if (button.isConnected) button.textContent = label;
        }, 3000);
    }

    /**
     * What this tab would hold, by hand or by its rule, that another tab shows instead. Named only where the tabs as
     * drawn and the live rules agree on which tab that is.
     * @param {Object} tab
     * @returns {Array<{entry: string, tabName: string}>}
     */
    _walkElsewhere(tab) {
        const topTabPriority = config.getSetting('inventoryTabs_topTabPriority');
        const under = (rules) => {
            const view = resolveRuleTabs(this._config, rules, topTabPriority);
            const owners = new Map();
            // Null: the tab is not drawn, and the owners gathered would include the tabs below it
            const claimed = claimedBeforeTab(view, tab.id, topTabPriority, owners);
            const wanted = wantedKeys(tab, rules);
            const ownerOf = (key) => owners.get(key) ?? owners.get(otherBeltHrid(key));
            return new Map(claimed ? wanted.map((key) => [key, ownerOf(key)]).filter(([, name]) => name) : []);
        };
        let shown;
        if (hasRuleTab(this._config?.tabs)) {
            const live = liveRules();
            const drawn = this._drawnRules();
            const now = under(live);
            const seen = drawn === undefined ? now : under(drawn);
            shown = [...seen].filter(([key, name]) => now.get(key) === name);
        } else {
            shown = [...under(null)];
        }
        return shown.map(([entry, tabName]) => ({ entry, tabName }));
    }

    /**
     * What a walk is started with so it never acts on an item that has left its tab: asked again before every act.
     * With no rule tab, at the start or since, a walk keeps the list it started with.
     * @param {Object} tab
     * @returns {{allows: function(string): boolean}}
     */
    _walkGuard(tab) {
        const characterId = this._configCharId;
        const ruled = hasRuleTab(this._config?.tabs);
        return {
            allows: (hrid) => {
                if (!ruled && !hasRuleTab(this._config?.tabs)) return true;
                if (this._configCharId !== characterId || !this._isConfigForCurrentCharacter()) return false;
                // As the tab stands now: switched to or from a rule, or deleted, since the start
                const now = findTab(this._config, tab.id)?.tab;
                if (!now) return false;
                const held = new Set(this._walkEntries(now));
                return held.has(resolveStoredHrid(hrid, (key) => held.has(key)));
            },
        };
    }

    /** Redraw a pulled config that arrived mid-drag, now the drag has ended. */
    _flushPullRelayout() {
        this._releaseRules();
        if (!this._relayoutAfterDrag || this._isDragging()) return;
        this._relayoutAfterDrag = false;
        if (!this._isActive) return;
        this._removeInjectedEls();
        this._applyLayout();
    }

    /**
     * Load the current character's config and redraw, if what is held is
     * someone else's. Idempotent: called on every `character_initialized`,
     * including the ones that are not switches.
     * @returns {Promise<void>}
     */
    async _reloadForCurrentCharacter() {
        const charId = dataManager.getCurrentCharacterId();
        if (charId === this._configCharId) return;

        // An open tab editor is wired to the departing character's tab: once the arriving config is in hand its
        // Confirm Delete (or any other button) would edit that config instead. Closed before anything loads
        document.querySelectorAll('.toolasha-ct-modal-overlay').forEach((el) => el.remove());
        this._editorTabId = null;
        this._deleteConfirmId = null;

        // Every reload takes a generation. Two rules hang off it, and together
        // they are what guarantees the latch always ends up SET:
        //
        //  - the bail-out below stands down only for a reload that is genuinely
        //    newer than this one, so the newest reload always runs to
        //    completion and sets `_configCharId`. It used to bail on
        //    "the current character is not the one I loaded", which is also
        //    true when the newer reload has already finished — both reloads
        //    then returned without setting the latch and the panel drew
        //    nothing until the page was reloaded;
        //  - a failure restores the latch it found rather than leaving null.
        const generation = ++this._reloadGeneration;
        const previousCharId = this._configCharId;

        // Nulled for the duration of the load, not left pointing at the old
        // character: a save landing mid-load would otherwise be waved through
        // against the departed id and then merged under the arriving one when
        // `saveConfig` looks the record up. Nothing matches null, so the window
        // is closed rather than narrowed.
        this._configCharId = null;

        let loaded;
        try {
            loaded = await loadConfig(charId);
        } catch (error) {
            // A rejected load must not leave the panel dead. Retry once — the
            // usual cause is a transient IndexedDB failure — and if that fails
            // too, hand the latch back to whatever it was, so the panel keeps
            // drawing the config it already has instead of nothing at all.
            console.error('[CustomTabs] Loading tabs failed; retrying once:', error);
            try {
                loaded = await loadConfig(charId);
            } catch (retryError) {
                console.error('[CustomTabs] Tab reload failed again; keeping the previous config:', retryError);
                if (generation === this._reloadGeneration && this._configCharId === null) {
                    this._configCharId = previousCharId;
                }
                return;
            }
        }

        // A LATER reload is the authority on what ends up in `_config`; this one
        // stands down for it and for nothing else. When this is still the newest
        // reload it finishes even if the character moved on under it — its own
        // successor is already queued behind the same event and will correct it.
        if (generation !== this._reloadGeneration) return;

        this._config = loaded;
        this._unwritten = false;
        adoptConfigBaseline(charId, loaded);
        this._configRead = configWasRead(loaded);
        this._configCharId = charId;
        // `_boundBaseHrids` is derived from `_config`'s loadoutBindings and is
        // rebuilt only when it is null, so a config swap has to drop it. Left
        // standing, the departed character's cache decided which changed items
        // `_checkBindingEnhancements` even considers: the arriving character's
        // bound items are absent from it, so their bindings stopped syncing for
        // the rest of the session (and a departed character with no bindings at
        // all left a zero-size cache that short-circuits the check outright),
        // while the levels it does carry are the departed character's.
        this._boundBaseHrids = null;
        this._drawn = undefined;

        // The headers encode the departed character's tabs and their order
        // values, so they are torn down rather than updated — the same path the
        // Import button takes when it swaps the whole config out.
        this._removeInjectedEls();
        const invContainer = this._findInvContainer();
        if (invContainer) invContainer.scrollTop = 0;
        if (this._isActive) await this._applyLayout();
    }

    // -----------------------------------------------------------------------
    // Tab button injection
    // -----------------------------------------------------------------------

    _findCharacterTabList() {
        const allTabLists = document.querySelectorAll('[role="tablist"]');
        for (const tl of allTabLists) {
            // The inventory has its own tab strip since the 2026-09 patch; the Toolasha button
            // and the panel switching belong to the character panel's strip only.
            if (tl.closest('[class*="Inventory_items"]')) continue;
            for (const tab of tl.querySelectorAll('[role="tab"]')) {
                if (tab.textContent.trim() === 'Inventory') return tl;
            }
        }
        // A game in another language has no tab labelled "Inventory": the strip holding Toolasha's own
        // Optimizer tab, else the first strip in the character panel (as utils/character-panel.js finds it)
        const own = document.querySelector('.toolasha-skilling-opt-tab')?.closest('[role="tablist"]');
        if (own && !own.closest('[class*="Inventory_items"]')) return own;
        const panelList = document
            .querySelector('[class*="GamePage_characterManagementPanel"]')
            ?.querySelector('[role="tablist"]');
        return panelList && !panelList.closest('[class*="Inventory_items"]') ? panelList : null;
    }

    /**
     * The Inventory tab in a character-panel strip: the one labelled "Inventory", else (a game in another
     * language) the first tab that is not one Toolasha added, since the game always lists Inventory first.
     * @param {Element[]} tabs - The strip's tabs
     * @returns {Element|undefined}
     */
    _pickInventoryTab(tabs) {
        return (
            tabs.find((t) => t.textContent.trim() === 'Inventory') ??
            tabs.find((t) => ![...t.classList].some((c) => c.startsWith('toolasha-')))
        );
    }

    _tryInjectTabButton() {
        try {
            // Recorded whatever the placement setting says, so switching it on later knows the layout
            const strip = this._findIconRowLayoutStrip();
            if (strip) this._sawInventoryStrip = true;
            if (config.getSetting('inventoryTabs_iconRowTab')) {
                // Inventory with its own tab strip: the Toolasha tab goes there instead
                if (strip) {
                    const reopen = this._retireCharacterPanelTab();
                    this._ensureStripTab(strip);
                    if (reopen && !this._isActive) this._activatePanel();
                    return;
                }
                // Layouts do not change within a page: a strip that is merely unmounted right now
                // (character panel on another tab) is not a reason to fall back.
                if (this._sawInventoryStrip) return;
            }

            const tabList = this._findCharacterTabList();
            if (!tabList) return;
            if (tabList.querySelector('.toolasha-inv-tab')) return;

            const existingTab = tabList.querySelector('[role="tab"]');
            const btn = document.createElement('button');
            btn.className =
                'toolasha-inv-tab ' + (existingTab ? existingTab.className.replace(/Mui-selected/g, '') : '');
            btn.setAttribute('role', 'tab');
            btn.setAttribute('type', 'button');
            btn.textContent = 'Toollennium';
            btn.style.minWidth = 'auto';
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                this._activatePanel();
            });

            const inventoryTab = this._pickInventoryTab([...tabList.querySelectorAll('[role="tab"]')]);
            if (inventoryTab) this._inventoryTabEl = inventoryTab;
            if (inventoryTab?.nextSibling) {
                tabList.insertBefore(btn, inventoryTab.nextSibling);
            } else {
                tabList.appendChild(btn);
            }
            this._tabBtn = btn;

            const scroller = tabList.parentElement;
            if (scroller && scroller.className.includes('MuiTabs-scroller')) {
                scroller.style.overflow = 'auto';
            }

            for (const tab of tabList.querySelectorAll('[role="tab"]:not(.toolasha-inv-tab)')) {
                tab.addEventListener('click', () => this._deactivatePanel(tab));
            }

            this._applyDefaultTabSetting();
        } catch (err) {
            console.error('[CustomTabs] _tryInjectTabButton failed:', err);
        }
    }

    // -----------------------------------------------------------------------
    // Panel activation / deactivation
    // -----------------------------------------------------------------------

    /**
     * Apply (or remove) the "show Toolasha tab by default" behaviour.
     * Called when the tab button is first injected and on live setting changes.
     */
    _applyDefaultTabSetting() {
        // Inventory strip: "by default" means the inventory opens on the Toolasha tab. Nothing
        // is hidden; the player leaves through any native tab.
        if (this._invTabBtn) {
            if (config.getSetting('inventoryTabs_defaultTab') && !this._isActive) this._activatePanel();
            return;
        }
        if (!this._tabBtn) return;
        const enabled = config.getSetting('inventoryTabs_defaultTab');
        this._refreshInventoryTabEl();
        if (this._inventoryTabEl) {
            this._inventoryTabEl.style.display = enabled ? 'none' : '';
        }
        if (enabled && !this._isActive) {
            // Only in place of an Inventory the character panel is showing: the button standing in
            // for a hidden Inventory is what opens the view otherwise
            if (this._characterPanelShowsInventory()) this._activatePanel();
        } else if (enabled && this._isActive) {
            // Tab bar was reconstructed by React; re-hide content and re-apply layout
            this._hideGameContent();
            this._applyLayout();
        }
    }

    /**
     * Point `_inventoryTabEl` at the live Inventory tab when React has replaced the one captured at
     * injection (the injection does not run again while our button stands).
     * @returns {HTMLElement|null} The live tab, or null when none can be found
     */
    _refreshInventoryTabEl() {
        if (this._inventoryTabEl?.isConnected) return this._inventoryTabEl;
        const tabList = this._findCharacterTabList();
        const live = tabList
            ? this._pickInventoryTab([...tabList.querySelectorAll('[role="tab"]:not(.toolasha-inv-tab)')])
            : null;
        if (live) this._inventoryTabEl = live;
        return live || null;
    }

    /**
     * Whether the character panel has its Inventory tab selected (true when that tab is unknown,
     * the layout the default has always opened on).
     * @returns {boolean}
     */
    _characterPanelShowsInventory() {
        const tab = this._refreshInventoryTabEl();
        if (!tab) return true;
        return tab.classList.contains('Mui-selected') || tab.getAttribute('aria-selected') === 'true';
    }

    /**
     * Apply tile gap to the active inventory container based on the setting.
     * @param {HTMLElement} [container]
     */
    _applyTileGap(container) {
        const el = container || this._invContainer;
        if (!el) return;
        el.style.gap = `${config.getSettingValue('inventoryTabs_tileGap', 4)}px`;
    }

    /**
     * Apply the item spacing setting to the game's own Inventory view as well. One rule appended to
     * the feature's stylesheet (removed with it in cleanup()) rather than inline styles, so a React re-render of the grids cannot drop it. Scoped
     * under Inventory_items, the same container the Toolasha tab drives, so another grid sharing
     * the Inventory_itemGrid class outside it is untouched. The Toolasha tab flattens these grids
     * (display: contents), so the rule has no effect there.
     */
    _syncNativeGapStyle() {
        const raw = Number(config.getSettingValue('inventoryTabs_tileGap', 4));
        const gap = Number.isFinite(raw) ? Math.min(20, Math.max(0, Math.round(raw))) : 4;
        if (!this._styleEl) return;
        this._styleEl.textContent = `${PANEL_CSS}
/* native Inventory item spacing */
${NATIVE_GAP_SEL} { gap: ${gap}px; }${
            gap < 4
                ? `
/* below the game's 4 px the panel's 2 px side padding costs a column (7 instead of 8) */
${NATIVE_PANEL_SEL} { padding-left: 0; padding-right: 0; }`
                : ''
        }`;
    }

    _activatePanel() {
        if (this._isActive) return;
        this._isActive = true;
        // The stored choice is now this view's to restore on exit
        this._storedNativeTabPending = false;

        if (this._invTabBtn) {
            // Our tab takes the selection; the game's stays selected in its own state (it is
            // forced to "All" below) and is only cleared visually. The character panel is left alone.
            this._setStripTabSelected(true);
            if (this._invTabList?.isConnected) this._hideNativeSelection(this._invTabList);
            this._applyLayout();
            return;
        }

        if (this._tabBtn) this._tabBtn.classList.add('Mui-selected');
        const tabList = this._tabBtn?.parentElement;
        if (tabList) {
            for (const tab of tabList.querySelectorAll('[role="tab"]:not(.toolasha-inv-tab)')) {
                if (tab.classList.contains('Mui-selected') || tab.getAttribute('aria-selected') === 'true') {
                    this._hiddenCharPanelSelection = tab;
                    this._hiddenCharPanelLabel = tab.textContent.trim();
                }
                tab.classList.remove('Mui-selected');
                tab.setAttribute('aria-selected', 'false');
            }
        }

        // Hide the game's content panels (Equipment, Abilities, etc.)
        this._hideGameContent();

        this._applyLayout();
    }

    _deactivatePanel(clickedTab = null) {
        if (!this._isActive) return;
        if (this._invTabBtn) {
            this._deactivateStripView(clickedTab);
            return;
        }
        this._isActive = false;
        if (this._tabBtn) this._tabBtn.classList.remove('Mui-selected');
        this._clearLayout();
        this._showGameContent();
        this._restoreNativeInventoryTab().catch((error) => {
            console.error('[CustomTabs] Restoring the native inventory tab failed:', error);
        });
        // Restore the selected state on the clicked native tab. React won't re-render because
        // MUI still thinks this tab was selected (we bypassed its state when activating Toolasha).
        // Without a click (the placement setting moved the tab) the game's selection never changed.
        if (clickedTab) this._markCharPanelTab(clickedTab);
        else this._markCharPanelTab(this._hiddenCharPanelSelection, this._hiddenCharPanelLabel);
        this._hiddenCharPanelSelection = null;
        this._hiddenCharPanelLabel = null;
    }

    /**
     * Put the selected marks back on a character-panel tab the view cleared them from, unless the
     * game has marked another tab since (its selection moved while the view was open). A tab React
     * has replaced meanwhile is found again in the live tablist by its label, else Inventory stands in.
     * @param {HTMLElement|null} remembered
     * @param {string|null} [label] - The remembered tab's label when it was captured
     */
    _markCharPanelTab(remembered, label = null) {
        if (!remembered) return;
        let tab = remembered;
        if (!tab.isConnected) {
            const liveList = this._findCharacterTabList();
            const live = liveList ? [...liveList.querySelectorAll('[role="tab"]:not(.toolasha-inv-tab)')] : [];
            const name = label ?? remembered.textContent.trim();
            tab = live.find((t) => t.textContent.trim() === name) || this._pickInventoryTab(live);
            if (!tab) return;
        }
        const tabList = tab.closest('[role="tablist"]');
        const others = tabList ? tabList.querySelectorAll('[role="tab"]:not(.toolasha-inv-tab)') : [];
        for (const other of others) {
            if (other === tab) continue;
            if (other.classList.contains('Mui-selected') || other.getAttribute('aria-selected') === 'true') return;
        }
        tab.classList.add('Mui-selected');
        tab.setAttribute('aria-selected', 'true');
    }

    /**
     * Hide the game's TabsComponent_tabPanelsContainer content
     * (the content for Inventory/Equipment/etc.)
     */
    _hideGameContent() {
        const contentContainer = this._findContentContainer();
        if (contentContainer) {
            contentContainer.style.display = 'none';
        }
    }

    /**
     * Restore the game's TabsComponent_tabPanelsContainer content
     */
    _showGameContent() {
        const contentContainer = this._findContentContainer();
        if (contentContainer) {
            contentContainer.style.display = '';
        }
    }

    /**
     * Find the TabsComponent_tabPanelsContainer that holds game content
     * @returns {HTMLElement|null}
     */
    _findContentContainer() {
        const tabList = this._findCharacterTabList();
        if (!tabList) return null;
        const wrapper = tabList.closest('[class*="TabsComponent_tabsContainer"]');
        return wrapper?.nextElementSibling || null;
    }

    // -----------------------------------------------------------------------
    // Layout: CSS order approach — tiles stay in Inventory_items
    // -----------------------------------------------------------------------

    /**
     * Find the game's Inventory_items element
     * @returns {HTMLElement|null}
     */
    _findInvContainer() {
        return document.querySelector('[class*="Inventory_items"]');
    }

    // -----------------------------------------------------------------------
    // Native inventory tabs (game patch 2026-09)
    // -----------------------------------------------------------------------

    /**
     * The inventory's own tab strip, present only in the post-patch DOM. Detected by structure
     * so the pre-patch DOM (still on the main server until it updates) takes the old path.
     * @param {HTMLElement|null} invContainer
     * @returns {HTMLElement|null}
     */
    _findNativeInventoryTabList(invContainer) {
        return invContainer?.querySelector('[class*="TabsComponent_tabsContainer"] [role="tablist"]') || null;
    }

    /**
     * Stable identity of a native inventory tab: its icon id, which survives React re-rendering
     * the strip; position as the fallback for a tab without one.
     * @param {HTMLElement} tab
     * @param {number} index
     * @returns {string}
     */
    _nativeInventoryTabKey(tab, index) {
        const use = tab.querySelector('use');
        const href = use?.getAttribute('href') || use?.getAttribute('xlink:href') || '';
        const icon = href.includes('#') ? href.slice(href.lastIndexOf('#') + 1) : '';
        return icon || `index:${index}`;
    }

    /**
     * @param {HTMLElement} tab
     * @returns {boolean}
     */
    _isNativeTabSelected(tab) {
        return tab.getAttribute('aria-selected') === 'true' || tab.classList.contains('Mui-selected');
    }

    /**
     * The native tabs and which of them is "All" (by icon; first tab if no icon matches).
     * @param {HTMLElement} tabList
     * @returns {{tabs: HTMLElement[], allTab: HTMLElement|undefined}}
     */
    _nativeInventoryTabs(tabList) {
        const tabs = [...tabList.querySelectorAll('[role="tab"]')].filter((t) => !t.hasAttribute(STRIP_TAB_ATTR));
        const allTab = tabs.find((t, i) => this._nativeInventoryTabKey(t, i) === NATIVE_ALL_TAB_ICON) || tabs[0];
        return { tabs, allTab };
    }

    /**
     * Select the native "All" tab when another one is selected, remembering the player's choice
     * in memory and per character in storage, so a reload inside the Toolasha view keeps it.
     * Clicks are capped per activation: if the game ignores them the layout proceeds with the
     * tiles it has rather than looping.
     * @param {HTMLElement} invContainer
     * @returns {boolean} true when a click was issued and the caller should wait for the re-render
     */
    _selectNativeAllTab(invContainer) {
        const wanted = this._nativeAllTabWanted(invContainer);
        if (!wanted) return false;
        const { tabs, allTab, selected } = wanted;

        const selectedIndex = selected ? tabs.indexOf(selected) : -1;
        const charId = dataManager.getCurrentCharacterId();
        if (selectedIndex >= 0 && !this._savedNativeInvTab && charId) {
            const key = this._nativeInventoryTabKey(tabs[selectedIndex], selectedIndex);
            this._savedNativeInvTab = { charId, key };
            this._persistNativeTabChoice(`${NATIVE_TAB_STORAGE_PREFIX}${charId}`, key);
        }

        this._nativeAllTabClicks++;
        this._clickNativeTab(allTab);
        return true;
    }

    /**
     * The native strip when a layout pass would still click "All" in it.
     * @param {HTMLElement} invContainer
     * @returns {{tabs: HTMLElement[], allTab: HTMLElement, selected: ?HTMLElement}|null}
     */
    _nativeAllTabWanted(invContainer) {
        const tabList = this._findNativeInventoryTabList(invContainer);
        if (!tabList) return null;
        const { tabs, allTab } = this._nativeInventoryTabs(tabList);
        const selected = this._selectedNativeTab(tabs);
        if (!allTab || selected === allTab) return null;
        if (this._nativeAllTabClicks >= MAX_NATIVE_ALL_TAB_CLICKS) return null;
        return { tabs, allTab, selected };
    }

    /**
     * Write (or, with a null key, delete) the stored native tab choice without blocking a
     * layout pass.
     * @param {string} storageKey
     * @param {string|null} key
     * @returns {Promise<void>}
     */
    async _persistNativeTabChoice(storageKey, key) {
        try {
            if (key === null) await storage.delete(storageKey, 'settings');
            else await storage.set(storageKey, key, 'settings');
        } catch (error) {
            console.error('[CustomTabs] Saving the native inventory tab failed:', error);
        }
    }

    /**
     * After a reload that happened inside the Toolasha view, the game shows "All" and the player's
     * choice survives only in storage. When this page starts outside the view, hand it back as
     * soon as the native strip exists (the restore itself checks the character and clears the key).
     */
    _consumeStoredNativeTab() {
        if (!this._storedNativeTabPending || this._isActive) return;
        if (!this._findNativeInventoryTabList(this._findInvContainer())) return;
        this._storedNativeTabPending = false;
        this._restoreNativeInventoryTab().catch((error) => {
            console.error('[CustomTabs] Restoring the native inventory tab failed:', error);
        });
    }

    /**
     * Hand the native inventory tab back to the player's choice after the Toolasha view forced
     * "All". Acts only while "All" is still selected (anything else is a choice made since) and
     * only for the character the choice was made on.
     * @param {Object} [options]
     * @param {boolean} [options.allowStored=true] - fall back to the stored choice, left by a
     *   reload inside the Toolasha view, when none is held in memory
     * @returns {Promise<void>}
     */
    async _restoreNativeInventoryTab({ allowStored = true } = {}) {
        const charId = dataManager.getCurrentCharacterId();
        const held = this._savedNativeInvTab;
        this._savedNativeInvTab = null;
        if (!charId) return;
        if (!this._findNativeInventoryTabList(this._findInvContainer())) {
            // Inventory unmounted (the view closed by a placement switch while the character panel
            // shows another tab): the stored copy is handed back when the strip next mounts
            if (held?.charId === charId) this._storedNativeTabPending = true;
            // Pre-patch DOM: nothing to restore, and no storage read on every exit
            return;
        }
        const storageKey = `${NATIVE_TAB_STORAGE_PREFIX}${charId}`;

        let key = held?.charId === charId ? held.key : null;
        if (key) {
            this._persistNativeTabChoice(storageKey, null);
        } else {
            if (!allowStored) return;
            key = await storage.get(storageKey, 'settings', null);
            // Re-entered the Toolasha view or switched character during the read: the stored
            // choice stays for the next exit.
            if (!key || this._isActive || dataManager.getCurrentCharacterId() !== charId) return;
            await this._persistNativeTabChoice(storageKey, null);
        }

        const tabList = this._findNativeInventoryTabList(this._findInvContainer());
        if (!tabList) return;
        const { tabs, allTab } = this._nativeInventoryTabs(tabList);
        if (!allTab || this._selectedNativeTab(tabs) !== allTab) return;
        const target = tabs.find((t, i) => this._nativeInventoryTabKey(t, i) === key);
        if (target && target !== allTab) this._clickNativeTab(target);
    }

    /**
     * The native tab the game has selected: one still carrying its selected marks, else the one
     * whose marks the Toolasha view cleared (the game's state never changed for it).
     * @param {HTMLElement[]} tabs - Native tabs only
     * @returns {HTMLElement|undefined}
     */
    _selectedNativeTab(tabs) {
        const marked = tabs.find((t) => this._isNativeTabSelected(t));
        if (marked) return marked;
        const hidden = this._hiddenNativeSelection;
        return hidden && tabs.includes(hidden) ? hidden : undefined;
    }

    /**
     * Click a native tab on our own behalf. The strip's capture listener takes every other click
     * on a native tab as the player leaving the Toolasha view.
     * @param {HTMLElement} tab
     */
    _clickNativeTab(tab) {
        this._issuingNativeClick = true;
        try {
            tab.click();
        } finally {
            this._issuingNativeClick = false;
        }
    }

    // -----------------------------------------------------------------------
    // Toolasha tab inside the inventory's own strip
    // -----------------------------------------------------------------------

    /**
     * The inventory's native tab strip when it is the layout the Toolasha tab belongs in: one
     * holding an "All" tab (identified by icon). Checked on every pass, never by server name.
     * @returns {HTMLElement|null}
     */
    _findInventoryStrip() {
        // Off: the character-panel button on every layout (the view handles native tabs either way)
        if (!config.getSetting('inventoryTabs_iconRowTab')) return null;
        return this._findIconRowLayoutStrip();
    }

    /**
     * The inventory's native tab strip if the page has the icon-row layout, whatever the
     * placement setting says.
     * @returns {HTMLElement|null}
     */
    _findIconRowLayoutStrip() {
        const tabList = this._findNativeInventoryTabList(this._findInvContainer());
        if (!tabList) return null;
        const { tabs } = this._nativeInventoryTabs(tabList);
        const hasAll = tabs.some((t, i) => this._nativeInventoryTabKey(t, i) === NATIVE_ALL_TAB_ICON);
        return hasAll ? tabList : null;
    }

    /**
     * Make sure the strip holds exactly one Toolasha tab, before its first native tab, and that the
     * strip is watched. Idempotent, so the observer can call it on every mutation it causes.
     * @param {HTMLElement} tabList
     */
    _ensureStripTab(tabList) {
        this._sawInventoryStrip = true;
        const isNewStrip = tabList !== this._invTabList;
        // A restore left by a torn-down instance is this one's job once it actually has a strip
        // to act on (it reads the stored choice). Not earlier: an instance that never sees one
        // before its own teardown would otherwise drop the only restorer.
        // A new tabs container is a freshly mounted inventory; a tablist React replaced inside
        // the container we already watch is not
        const inventoryRoot = tabList.closest('[class*="TabsComponent_tabsContainer"]') || tabList;
        const isNewInventory = inventoryRoot !== this._invStripRoot;
        if (isNewStrip) cancelDetachedNativeRestore?.();
        if (isNewStrip) this._watchStrip(tabList);

        let btn = tabList.querySelector(`[${STRIP_TAB_ATTR}]`);
        if (btn && btn !== this._invTabBtn) {
            // Left behind by another instance: its click handler belongs to a dead UI
            btn.remove();
            btn = null;
        }
        if (!btn) {
            btn = this._buildStripTab(tabList);
            if (!btn) return;
            this._invTabBtn?.remove();
            this._invTabBtn = btn;
            this._setStripTabSelected(this._isActive);
        }
        this._placeStripTab(tabList, btn);

        const container = tabList.closest('[class*="TabsComponent_tabsContainer"]');
        if (container && !container.hasAttribute(STRIP_CONTAINER_ATTR)) {
            container.setAttribute(STRIP_CONTAINER_ATTR, 'true');
        }
        if (this._isActive) this._hideNativeSelection(tabList);

        // A freshly mounted inventory is where "open on the Toolasha tab" applies. Not a tablist
        // swap: the player may just have left the view for a native tab.
        if (isNewInventory) this._applyDefaultTabSetting();
    }

    /**
     * Observe a strip (React rebuilding its tabs, re-marking its selection) and take native tab
     * clicks in the capture phase, before the game handles them. Drops the previous strip's.
     * @param {HTMLElement} tabList
     */
    _watchStrip(tabList) {
        this._unwatchStrip();
        this._invTabList = tabList;
        // The tabs container outlives the tablist: React can replace the tablist inside it, and
        // an observer on the old one would sit on a detached node while our tab is gone
        const root = tabList.closest('[class*="TabsComponent_tabsContainer"]') || tabList;
        this._invStripRoot = root;
        const stripObserver = new MutationObserver(() => {
            if (this._invStripObserver !== stripObserver || !root.isConnected) return;
            const current = root.querySelector('[role="tablist"]');
            if (!current) return;
            // A replaced tablist re-attaches here (as a new strip) through _ensureStripTab
            this._ensureStripTab(current);
        });
        this._invStripObserver = stripObserver;
        stripObserver.observe(root, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['class', 'aria-selected'],
        });
        this._invStripClickHandler = (e) => {
            if (this._issuingNativeClick || !this._isActive) return;
            const tab = e.target?.closest?.('[role="tab"]');
            if (!tab || tab.hasAttribute(STRIP_TAB_ATTR) || !this._invTabList?.contains(tab)) return;
            this._deactivatePanel(tab);
        };
        root.addEventListener('click', this._invStripClickHandler, true);
    }

    _unwatchStrip() {
        this._invStripObserver?.disconnect();
        this._invStripObserver = null;
        if (this._invStripRoot && this._invStripClickHandler) {
            this._invStripRoot.removeEventListener('click', this._invStripClickHandler, true);
        }
        this._invStripClickHandler = null;
        this._invStripRoot = null;
        this._invTabList?.closest('[class*="TabsComponent_tabsContainer"]')?.removeAttribute(STRIP_CONTAINER_ATTR);
        this._invTabList = null;
    }

    /**
     * Remove the strip tab and stop watching the strip (disable, character switch, feature off).
     */
    /**
     * Move the Toolasha tab between the inventory's icon row and the character panel after the
     * setting changes: close the view (handing the native tab back), drop whichever placement is
     * in use, then place it afresh.
     */
    _switchTabPlacement() {
        try {
            if (this._isActive) this._deactivatePanel();
            this._retireCharacterPanelTab();
            this._removeStripTab();
            this._tryInjectTabButton();
        } catch (error) {
            console.error('[CustomTabs] Moving the Toollennium tab failed:', error);
        }
    }

    _removeStripTab() {
        this._unwatchStrip();
        this._invTabBtn?.remove();
        this._invTabBtn = null;
        this._hiddenNativeSelection = null;
        this._hiddenNativeTabindex = null;
    }

    /**
     * The Toolasha tab, modelled on a native one: same classes (minus the selection), same
     * wrapper structure, the icon swapped for ours and any copied text dropped.
     * @param {HTMLElement} tabList
     * @returns {HTMLElement|null}
     */
    _buildStripTab(tabList) {
        const model = this._nativeInventoryTabs(tabList).tabs.find((t) => t.style.display !== 'none');
        if (!model) return null;

        const btn = model.cloneNode(true);
        for (const attr of ['id', 'aria-controls', 'draggable']) btn.removeAttribute(attr);
        btn.style.display = '';
        btn.style.order = '';
        btn.classList.remove('Mui-selected');
        btn.classList.add('toolasha-inv-tab');
        btn.setAttribute(STRIP_TAB_ATTR, 'true');
        btn.setAttribute('role', 'tab');
        btn.setAttribute('type', 'button');
        btn.setAttribute('title', 'Toollennium');
        btn.setAttribute('aria-label', 'Toollennium');

        // A count or label copied from the model would be the model's
        const walker = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
        const texts = [];
        while (walker.nextNode()) texts.push(walker.currentNode);
        for (const text of texts) text.textContent = '';

        const modelIcon = btn.querySelector('svg');
        const icon = this._buildStripTabIcon(modelIcon);
        if (modelIcon) modelIcon.replaceWith(icon);
        else btn.prepend(icon);

        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this._activatePanel();
        });
        return btn;
    }

    /**
     * A "T" glyph sized like the native tab icons (their class and size attributes carried over).
     * @param {SVGElement|null} modelIcon
     * @returns {SVGElement}
     */
    _buildStripTabIcon(modelIcon) {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        for (const attr of ['class', 'width', 'height']) {
            const value = modelIcon?.getAttribute(attr);
            if (value) svg.setAttribute(attr, value);
        }
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        const text = document.createElementNS(ns, 'text');
        text.setAttribute('x', '12');
        text.setAttribute('y', '18');
        text.setAttribute('text-anchor', 'middle');
        text.setAttribute('font-size', '18');
        text.setAttribute('font-weight', '700');
        text.setAttribute('font-family', 'sans-serif');
        text.setAttribute('fill', 'currentColor');
        text.textContent = 'T';
        svg.appendChild(text);
        return svg;
    }

    /**
     * Put the Toolasha tab first, right before the first native tab (found by icon id rather than
     * by position), so a tab React inserts ahead of it never keeps it out of first place for long.
     * @param {HTMLElement} tabList
     * @param {HTMLElement} btn
     */
    _placeStripTab(tabList, btn) {
        const { tabs } = this._nativeInventoryTabs(tabList);
        const iconTabs = tabs.filter((t, i) => !this._nativeInventoryTabKey(t, i).startsWith('index:'));
        let anchor = iconTabs[0];
        if (!anchor) return;
        // A tab wrapped by the game (e.g. a tooltip span) is placed by its wrapper
        while (anchor.parentElement && anchor.parentElement !== tabList) anchor = anchor.parentElement;
        if (anchor.parentElement !== tabList) return;
        if (btn.parentElement === tabList && btn.nextElementSibling === anchor) return;
        tabList.insertBefore(btn, anchor);
    }

    /**
     * @param {boolean} selected
     */
    _setStripTabSelected(selected) {
        const btn = this._invTabBtn;
        if (!btn) return;
        btn.classList.toggle('Mui-selected', selected);
        btn.setAttribute('aria-selected', String(selected));
        btn.setAttribute('tabindex', selected ? '0' : '-1');
    }

    /**
     * Clear the game's selected tab visually while the Toolasha view is open, remembering which
     * one it was. React re-marks a tab only when its selection changes, which the observer sees.
     * @param {HTMLElement} tabList
     */
    _hideNativeSelection(tabList) {
        for (const tab of this._nativeInventoryTabs(tabList).tabs) {
            if (!this._isNativeTabSelected(tab)) continue;
            this._hiddenNativeSelection = tab;
            this._hiddenNativeTabindex = tab.getAttribute('tabindex');
            tab.classList.remove('Mui-selected');
            tab.setAttribute('aria-selected', 'false');
            // Ours is the tab stop now (MUI gives only the selected tab tabindex 0)
            tab.setAttribute('tabindex', '-1');
        }
    }

    /**
     * Put the selection marks back on the tab the game still has selected, unless the game has
     * marked another one since.
     */
    _restoreHiddenNativeSelection() {
        const tab = this._hiddenNativeSelection;
        const tabindex = this._hiddenNativeTabindex;
        this._hiddenNativeSelection = null;
        this._hiddenNativeTabindex = null;
        if (!tab?.isConnected) return;
        const tabList = this._invTabList;
        if (tabList && this._nativeInventoryTabs(tabList).tabs.some((t) => this._isNativeTabSelected(t))) return;
        tab.classList.add('Mui-selected');
        tab.setAttribute('aria-selected', 'true');
        if (tabindex === null) tab.removeAttribute('tabindex');
        else tab.setAttribute('tabindex', tabindex);
    }

    /**
     * Leave the Toolasha view in the inventory-strip layout. A native tab click is the player's
     * own choice: the game handles it once this returns, so the choice saved on entry is dropped
     * rather than clicked back. Any other exit hands the saved choice back.
     * @param {HTMLElement|null} clickedTab
     */
    _deactivateStripView(clickedTab) {
        // Character panel tabs do not leave the view here; it lives inside the Inventory panel
        const clickedNative = !!clickedTab && !!this._invTabList?.contains(clickedTab);
        if (clickedTab && !clickedNative) return;

        this._isActive = false;
        this._setStripTabSelected(false);
        this._restoreHiddenNativeSelection();
        this._clearLayout();
        if (clickedNative) {
            this._discardNativeTabChoice();
        } else {
            this._restoreNativeInventoryTab().catch((error) => {
                console.error('[CustomTabs] Restoring the native inventory tab failed:', error);
            });
        }
    }

    /**
     * Hand a saved native tab back the next time the inventory strip mounts, after this instance
     * is gone. One-shot: gives up on another character (its stored copy stays for that character),
     * and is cancelled by the next instance's initialize(), which restores from storage itself.
     * @param {{charId: string, key: string}} held
     */
    _deferNativeTabRestore(held) {
        cancelDetachedNativeRestore?.();
        const storageKey = `${NATIVE_TAB_STORAGE_PREFIX}${held.charId}`;
        let unregister = null;
        const finish = () => {
            unregister?.();
            if (cancelDetachedNativeRestore === finish) cancelDetachedNativeRestore = null;
        };
        unregister = domObserver.onClass('CustomTabs_detachedRestore', 'TabsComponent_tabsContainer', (el) => {
            const invContainer = el?.closest?.('[class*="Inventory_items"]');
            const tabList = invContainer && this._findNativeInventoryTabList(invContainer);
            if (!tabList) return;
            finish();
            if (dataManager.getCurrentCharacterId() !== held.charId) return;
            this._persistNativeTabChoice(storageKey, null);
            const { tabs, allTab } = this._nativeInventoryTabs(tabList);
            if (!allTab || this._selectedNativeTab(tabs) !== allTab) return;
            const target = tabs.find((t, i) => this._nativeInventoryTabKey(t, i) === held.key);
            if (target && target !== allTab) this._clickNativeTab(target);
        });
        cancelDetachedNativeRestore = finish;
    }

    /**
     * Forget the native tab saved on entering the view, in memory and in storage.
     */
    _discardNativeTabChoice() {
        this._savedNativeInvTab = null;
        const charId = dataManager.getCurrentCharacterId();
        if (charId) this._persistNativeTabChoice(`${NATIVE_TAB_STORAGE_PREFIX}${charId}`, null);
    }

    /**
     * Undo the character-panel button once the inventory's own strip turns up (a page whose
     * inventory mounted after the character panel). Returns whether its view was open, so the
     * caller can reopen it from the strip.
     * @returns {boolean}
     */
    _retireCharacterPanelTab() {
        const btn = this._tabBtn;
        if (!btn) return false;
        const wasActive = this._isActive;
        if (wasActive) {
            this._isActive = false;
            btn.classList.remove('Mui-selected');
            this._clearLayout();
            this._showGameContent();
            const hidden = this._hiddenCharPanelSelection;
            if (hidden) this._markCharPanelTab(hidden, this._hiddenCharPanelLabel);
            else this._markCharPanelTab(this._inventoryTabEl);
        }
        this._hiddenCharPanelSelection = null;
        this._hiddenCharPanelLabel = null;
        if (this._inventoryTabEl) {
            this._inventoryTabEl.style.display = '';
            this._inventoryTabEl = null;
        }
        const scroller = btn.parentElement?.parentElement;
        if (scroller?.className?.includes?.('MuiTabs-scroller')) scroller.style.overflow = '';
        btn.remove();
        this._tabBtn = null;
        return wasActive;
    }

    /**
     * Everything the headers were built from besides the tiles: the tabs themselves and the settings that decide
     * who claims a tile. The headers, their totals and their order values only hold while this stays the same.
     * @returns {string}
     */
    _headerPlan() {
        const view = this._view();
        const plan = [
            view?.tabs || [],
            config.getSetting('inventoryTabs_showUnorganized'),
            config.getSetting('inventoryTabs_topTabPriority'),
        ];
        if (hasRuleTab(this._config?.tabs)) {
            // A header built while the bag was held asked the live rules for its buttons, so it is rebuilt once the
            // rules are taken in, the same marks or not. And a rule tab's count follows the bag
            const bag = bagKeys();
            plan.push(
                this._drawn?.version,
                [...markedKeys(view)].filter((key) => bag.has(key)),
                [...this._sharesOf(view)].map(([key, s]) => [key, s.total, s.real, ...s.units])
            );
        }
        return JSON.stringify(plan);
    }

    /**
     * Synchronous layout pass — applies CSS order and visibility to all tiles.
     * Extracted from _applyLayout so it can also be called from a MutationObserver
     * callback (which fires before the browser paints, eliminating flicker when
     * React swaps tile elements during enhancement).
     * @param {HTMLElement} invContainer
     * @returns {boolean} false when the pass handed off to a native re-render (a tab or category
     *   click) instead of laying out; the caller must not hold the layout lock waiting on badges
     */
    _applyLayoutSync(invContainer) {
        // Recorded again at the end; a pass that hands off or throws leaves nothing to skip against
        this._layoutSnapshot = null;
        this._sortedGroups = [];
        this._refreshAlchemyPicks(invContainer);

        // Compare BEFORE assignment — otherwise isSameNode is always true
        const isSameNode = invContainer === this._invContainer;
        const injectedStillPresent =
            this._injectedEls.length > 0 && this._injectedEls[0].parentElement === invContainer;
        let needsFullRebuild = !isSameNode || !injectedStillPresent;

        this._invContainer = invContainer;

        // Add the active class — this makes Inventory_items a flex container,
        // applies display:contents to category wrappers, hides category labels,
        // and hides ALL tiles by default (via CSS).
        invContainer.classList.add('toolasha-ct-active');
        this._applyTileGap(invContainer);

        // Ensure the Inventory panel is visible. Not with the inventory's own strip: the view
        // then lives inside the Inventory panel and the character panel is the game's.
        if (!this._invTabBtn) this._showInventoryPanel();

        // Native inventory tabs render tiles for the selected tab only. Switch to "All" and let
        // the re-render drive the real pass, the same hand-off as the collapsed-category path.
        // The tile observer goes on first so the re-render's tile mutations lay out before paint.
        this._observeTiles(invContainer);
        if (this._selectNativeAllTab(invContainer)) {
            requestAnimationFrame(() => {
                if (this._isActive && this._findInvContainer() === invContainer) this._applyLayout();
            });
            return false;
        }

        this._adoptRules();
        const view = this._view();
        if (hasRuleTab(this._config?.tabs)) this._watchRulesHold(invContainer);

        // Every hrid any hand tab asks for, this pass. `_claimTilesForHrid` needs it to
        // tell an enhancement level a tab actually named from one that merely
        // exists in the inventory. A rule tab's claims are exact and reserve nothing
        this._assignedHrids = getAssignedItemSet(resolveRuleTabs(this._config, null, true));
        this._markedKeys = markedKeys(view);
        this._shares = this._sharesOf(view);

        if (needsFullRebuild) {
            this._removeInjectedEls();
        }

        // Build tile map from all tiles currently in invContainer
        const tileMap = this._buildTileMap(invContainer);
        this._indexShares(invContainer);
        this._usedShareEls = new Set();

        // The game removes every tile in a collapsed native category from the DOM. If one of
        // those omitted tiles is owned, ask the game's own category controls to reveal it and
        // let React's resulting tile mutation drive the real layout pass. Keep the existing
        // per-section warning as a fallback when no collapsed control is available.
        const missingCategoryHrids = this._getMissingOwnedCategoryHrids(tileMap);
        if (
            missingCategoryHrids.size > 0 &&
            this._expandCollapsedNativeCategories(invContainer, missingCategoryHrids) > 0
        ) {
            requestAnimationFrame(() => {
                if (this._isActive && this._findInvContainer() === invContainer) this._applyLayout();
            });
            return false;
        }

        // Tiles are only written where they differ from what this pass wants (see _placeTile), and the ones no tab
        // shows are cleared at the end: rewriting every tile made each loot drop restyle the whole inventory.
        const allTiles = invContainer.querySelectorAll('[class*="Item_itemContainer"]');
        this._placedTiles = new Set();

        // Force full rebuild when the tile count or the tabs changed — the lightweight path
        // reuses stale header order values that don't have enough order-space
        // for new tiles, causing items to visually cascade into wrong sections.
        const headerPlan = this._headerPlan();
        if (
            !needsFullRebuild &&
            (allTiles.length !== this._lastRebuildTileCount || headerPlan !== this._lastHeaderPlan)
        ) {
            needsFullRebuild = true;
            this._removeInjectedEls();
        }

        // The +Tab/Export/Import/Expand group is merged into the game's
        // .mwi-inventory-sort-controls row and is not tracked in _injectedEls, so
        // its presence check above cannot see it. When InventorySort removes that
        // row the buttons silently vanish and never come back on the lightweight
        // path; a direct connectivity check heals them (ported from upstream
        // Celasha/Toolasha#632).
        if (!needsFullRebuild && this._actionBtnsEl && !this._actionBtnsEl.isConnected) {
            needsFullRebuild = true;
            this._removeInjectedEls();
        }

        if (needsFullRebuild) {
            // Full rebuild: inject action buttons + headers
            let orderCounter = 0;

            const topbar = this._injectActionButtons();
            if (topbar) {
                topbar.style.order = orderCounter++;
                invContainer.appendChild(topbar);
                this._injectedEls.push(topbar);
            }

            if (this._config.tabs.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'toolasha-ct-empty';
                empty.textContent = 'No custom tabs yet. Click "+ Tab" to create one.';
                empty.style.order = orderCounter++;
                invContainer.appendChild(empty);
                this._injectedEls.push(empty);
            } else {
                this._allClaimedHrids = new Set();
                orderCounter = this._injectAccordionHeaders(invContainer, view.tabs, 0, tileMap, orderCounter);
            }

            // getSetting (not getSettingValue) so a character switch, which clears
            // the per-character cache mid-layout-pass, reads the schema default
            // (true) instead of null and does not drop the Unorganized bucket
            // until the cache reloads (ported from upstream Celasha/Toolasha#636).
            if (config.getSetting('inventoryTabs_showUnorganized')) {
                orderCounter = this._injectUnorganized(invContainer, tileMap, orderCounter);
            }

            this._lastRebuildTileCount = allTiles.length;
            this._lastHeaderPlan = headerPlan;
            // What the headers' totals were summed from, so a later price write can tell they are stale
            this._headerTotalsState = this._tileValueState(invContainer);
        } else {
            // Lightweight update: headers already exist, just re-apply tile order/visibility
            this._updateTileVisibility(invContainer, tileMap);
        }

        for (const tile of allTiles) this._clearTile(tile, this._placedTiles.has(tile));
        this._placedTiles = null;
        for (const [id, el] of this._shareEls) {
            if (this._usedShareEls.has(el)) continue;
            el.remove();
            this._shareEls.delete(id);
        }
        this._paintShares();

        this._observeTiles(invContainer);
        this._recordLayout(invContainer, [...allTiles]);
        return true;
    }

    /** What a tile shows that decides where it goes: the sprite, the label and the enhancement level. */
    _tileKey(tile) {
        // The same two elements `_tileBaseHrid` reads
        const use = tile.querySelector('svg use');
        const href = use?.getAttribute('href') || use?.getAttribute('xlink:href') || '';
        const label = tile.querySelector('svg[aria-label]')?.getAttribute('aria-label') || '';
        const level = tile.querySelector('[class*="Item_enhancementLevel"]')?.textContent.trim() ?? '';
        return `${href}|${label}|${level}`;
    }

    /** What a pass writes on a tile, so a re-render that dropped any of it is seen. */
    _tilePlacement(tile) {
        const marks = ['toolasha-ct-visible', ...DROP_MARKERS].map((name) => (tile.classList.contains(name) ? 1 : 0));
        return `${marks.join('')}|${tile.style.order}|${tile.draggable ? 1 : 0}|${tile.dataset.toolashaTabId ?? ''}`;
    }

    /** The layout's inputs that are not on a tile: tabs and settings, sort, the open state and what is owned. */
    _layoutInputs() {
        const alchemy = anyAlchemySorted(this._config?.tabs) ? this._alchemyPicks.version : '';
        const stacks = (dataManager.getInventory() || [])
            .filter((item) => item.itemLocationHrid === '/item_locations/inventory')
            .map((item) => `${item.itemHrid}+${item.enhancementLevel || 0}:${item.count > 0 ? 1 : 0}`)
            .sort();
        return JSON.stringify([
            this._headerPlan(),
            inventorySort.currentMode || 'none',
            this._unorgOpen,
            this._sectionTotalKey(),
            stacks,
            alchemy,
        ]);
    }

    /**
     * Remember what a completed pass drew and from what.
     * @param {HTMLElement} invContainer
     * @param {HTMLElement[]} tiles
     */
    _recordLayout(invContainer, tiles) {
        this._layoutSnapshot = {
            container: invContainer,
            itemDetailMap: dataManager.getInitClientData()?.itemDetailMap,
            inputs: this._layoutInputs(),
            tiles,
            keys: tiles.map((tile) => this._tileKey(tile)),
            placements: tiles.map((tile) => this._tilePlacement(tile)),
        };
    }

    /**
     * Whether a full pass would draw what is already drawn: the same tiles showing the same items, placed as
     * the last pass left them, from the same inputs, and a value sort still in order. Counts and values are
     * not inputs except through that order; the badge refresh writes them and corrects the totals.
     * @param {HTMLElement} invContainer
     * @returns {boolean} false when anything differs or cannot be told
     */
    _layoutUnchanged(invContainer) {
        const drawn = this._layoutSnapshot;
        if (!drawn || drawn.container !== invContainer || this._invContainer !== invContainer) return false;
        if (this._observedContainer !== invContainer || !this._tileObserver) return false;
        if (!invContainer.classList.contains('toolasha-ct-active')) return false;
        if (this._injectedEls.length === 0 || this._injectedEls.some((el) => el.parentElement !== invContainer)) {
            return false;
        }
        if (this._actionBtnsEl && !this._actionBtnsEl.isConnected) return false;
        if (this._nativeAllTabWanted(invContainer)) return false;
        if (drawn.itemDetailMap !== dataManager.getInitClientData()?.itemDetailMap) return false;
        const tiles = invContainer.querySelectorAll('[class*="Item_itemContainer"]');
        if (tiles.length !== drawn.tiles.length) return false;
        for (let i = 0; i < tiles.length; i++) {
            const tile = tiles[i];
            if (tile !== drawn.tiles[i] || this._tileKey(tile) !== drawn.keys[i]) return false;
            if (this._tilePlacement(tile) !== drawn.placements[i]) return false;
        }
        this._refreshAlchemyPicks(invContainer);
        if (hasRuleTab(this._config?.tabs) && this._rulesStale()) return false;
        return this._layoutInputs() === drawn.inputs && this._sortOrderHolds();
    }

    /** Whether each value-sorted run of tiles is still in the order a fresh sort would give it. */
    _sortOrderHolds() {
        return this._sortedGroups.every(({ tiles, claimed, valueKey, byAlchemy }) => {
            if (byAlchemy) {
                const again = this._orderSection([...claimed.keys()], valueKey, true);
                return again.every((tile, i) => tile === tiles[i]);
            }
            return tiles.every((tile, i) => {
                if (i === 0) return true;
                const before = parseFloat(this._valued(tiles[i - 1]).dataset[valueKey]) || 0;
                const value = parseFloat(this._valued(tile).dataset[valueKey]) || 0;
                return before > value || (before === value && claimed.get(tiles[i - 1]) < claimed.get(tile));
            });
        });
    }

    /**
     * Put the layout off while the game hides the panel holding the view, and run a full pass when it shows.
     * Only for the view in the inventory's own strip: the character-panel view shows its panel itself.
     * @returns {boolean} Whether it was put off
     */
    _deferWhileHidden() {
        if (!this._invTabBtn) return false;
        const panel = this._findInvContainer()?.closest('[class*="TabPanel_hidden"]');
        if (!panel) return false;
        if (this._hiddenPanel === panel) return true;
        this._unwatchHiddenPanel();
        this._hiddenPanel = panel;
        this._hiddenPanelObserver = new MutationObserver(() => {
            if (panel.matches('[class*="TabPanel_hidden"]')) return;
            this._unwatchHiddenPanel();
            if (this._isActive) this._applyLayout();
        });
        this._hiddenPanelObserver.observe(panel, { attributes: true, attributeFilter: ['class'] });
        return true;
    }

    _unwatchHiddenPanel() {
        this._hiddenPanelObserver?.disconnect();
        this._hiddenPanelObserver = null;
        this._hiddenPanel = null;
    }

    /**
     * Show a tile at a place in the order, for the running layout pass. Writes only what differs.
     * @param {HTMLElement} tile
     * @param {number} order
     * @param {string} [tabId] - Tab id to stamp on the tile (empty string for Unorganized)
     */
    _placeTile(tile, order, tabId) {
        // A drawn share is ours: it takes its place and nothing else
        if (tile.classList.contains('toolasha-ct-share')) {
            if (tile.style.order !== String(order)) tile.style.order = String(order);
            return;
        }
        this._placedTiles?.add(tile);
        if (!tile.classList.contains('toolasha-ct-visible')) tile.classList.add('toolasha-ct-visible');
        const wanted = String(order);
        if (tile.style.order !== wanted) tile.style.order = wanted;
        if (tabId !== undefined && tile.dataset.toolashaTabId !== tabId) tile.dataset.toolashaTabId = tabId;
        this._setupTileDrag(tile);
    }

    /**
     * Drop what earlier passes left on a tile: its drop markers always, and its place unless this pass gave it one.
     * @param {HTMLElement} tile
     * @param {boolean} placed - Whether this pass showed it
     */
    _clearTile(tile, placed) {
        for (const name of placed ? DROP_MARKERS : ['toolasha-ct-visible', ...DROP_MARKERS]) {
            if (tile.classList.contains(name)) tile.classList.remove(name);
        }
        if (placed) return;
        if (tile.style.order !== '') tile.style.order = '';
        if (tile.draggable) tile.draggable = false;
        if (tile.dataset.toolashaTabId !== undefined) delete tile.dataset.toolashaTabId;
    }

    /**
     * Attach the tile observer if not already watching this container.
     * The observer fires as a microtask after React swaps a tile element, BEFORE the browser
     * paints — so toolasha-ct-visible is restored with zero visible frames of invisibility.
     * @param {HTMLElement} invContainer
     */
    _observeTiles(invContainer) {
        if (this._tileObserver === null || this._observedContainer !== invContainer) {
            this._tileObserver?.disconnect();
            this._observedContainer = invContainer;
            this._tileObserver = new MutationObserver((mutations) => {
                if (!this._isActive) return;
                const hasTileChange = mutations.some((m) =>
                    [...m.addedNodes, ...m.removedNodes].some(
                        (n) =>
                            n.nodeType === Node.ELEMENT_NODE &&
                            (n.className?.includes?.('Item_itemContainer') ||
                                n.querySelector?.('[class*="Item_itemContainer"]'))
                    )
                );
                if (hasTileChange) this._applyLayoutSync(invContainer);
            });
            this._tileObserver.observe(invContainer, { childList: true, subtree: true });
        }
    }

    /**
     * Apply the CSS order layout. Tiles never leave Inventory_items.
     * We add `display: contents` to flatten wrapper divs, inject accordion
     * headers, and set CSS `order` on each tile to group them visually.
     *
     * Tiles are hidden by default via the CSS rule on .toolasha-ct-active,
     * then selectively shown by adding .toolasha-ct-visible.
     *
     * @param {{ifUnchanged?: boolean}} [options] - `ifUnchanged`: leave the drawn layout alone when nothing it
     *   is made from has moved (the items_updated frame), and only refresh the badges and totals
     */
    async _applyLayout({ ifUnchanged = false } = {}) {
        // A pass deferred across a character switch (the rAF below, the tile
        // MutationObserver, a sort-mode change) would draw the departed
        // character's tabs over the arriving character's tiles, and claim
        // their items into sections that are not theirs. The reload triggered
        // by `character_initialized` redraws once the right config is in hand.
        if (!this._isConfigForCurrentCharacter()) return;

        // React may have rebuilt the inventory strip since the observer last ran
        if (this._sawInventoryStrip) {
            const strip = this._findInventoryStrip();
            if (strip) this._ensureStripTab(strip);
        }

        // Guard against re-entry from inside the synchronous pass — defer and re-run after it
        if (this._isApplying) {
            this._needsAnotherPass = true;
            return;
        }
        this._isApplying = true;
        this._needsAnotherPass = false;

        // The lock covers the synchronous layout only. It used to be held across the badge wait
        // below as well, so any pass arriving while the badge manager was busy (pricing tiles a
        // native tab switch had just re-rendered, for seconds) queued behind it and left the view
        // blank. A hand-off to a native re-render (false) draws nothing and needs no badges.
        let invContainer = null;
        let laidOut = false;
        try {
            invContainer = this._findInvContainer();
            if (invContainer && ifUnchanged && this._layoutUnchanged(invContainer)) {
                this._applyTileGap(invContainer);
                if (!this._invTabBtn) this._showInventoryPanel();
                laidOut = true;
            } else if (invContainer) {
                laidOut = this._applyLayoutSync(invContainer);
            }
        } finally {
            this._isApplying = false;
            if (this._needsAnotherPass) {
                this._needsAnotherPass = false;
                this._applyLayout();
            }
        }
        if (laidOut) await this._refreshBadgesWhenSettled(invContainer);
    }

    /**
     * Re-render inventory badges once the badge manager is idle, after a layout pass. Runs
     * outside the layout lock; requests arriving while one is waiting or rendering are folded
     * into one more render, so the newest layout always gets badges.
     *
     * Runs AFTER visibility is restored — badges are independent of tile order/visibility, and
     * running them before caused React tile replacements (on enhancement level changes) to
     * appear as a ~16ms flicker in the custom tab.
     * @param {HTMLElement} invContainer
     * @returns {Promise<void>}
     */
    async _refreshBadgesWhenSettled(invContainer) {
        this._badgeRefreshWanted = true;
        // A folded request may come from a container that replaced the one the running loop began on
        this._badgeRefreshContainer = invContainer;
        if (this._badgeRefreshRunning) return;
        this._badgeRefreshRunning = true;
        try {
            while (this._badgeRefreshWanted) {
                const container = this._badgeRefreshContainer;
                if (!inventoryBadgeManager.currentInventoryElem) {
                    inventoryBadgeManager.currentInventoryElem = container;
                }
                // Deadline-capped wait — if the badge manager's guard flags ever stick
                // (e.g. an uncaught throw), give up instead of spinning forever.
                const waitDeadline = Date.now() + 5000;
                while (
                    (inventoryBadgeManager.isRendering || inventoryBadgeManager.isCalculating) &&
                    Date.now() < waitDeadline
                ) {
                    await new Promise((resolve) => setTimeout(resolve, 20));
                }
                if (!this._isActive) return;
                // Requests made during the wait are served by this render
                this._badgeRefreshWanted = false;
                inventoryBadgeManager.lastRenderTime = 0;
                inventoryBadgeManager.lastCalculationTime = 0;
                await inventoryBadgeManager.renderAllBadges();
                this._refreshStaleHeaderTotals(this._badgeRefreshContainer);
            }
        } finally {
            this._badgeRefreshRunning = false;
            this._badgeRefreshContainer = null;
        }
    }

    /**
     * "Show category totals in inventory" changed: the headers carry the totals and are only drawn on a
     * full rebuild, so drop them and lay out again.
     */
    _onCategoryTotalsChange() {
        if (!this._isActive) return;
        this._removeInjectedEls();
        this._applyLayout();
    }

    /**
     * Which tile value the section totals add up, or null when "Show category totals in inventory" is
     * off. A summary total is not a per-item badge, so the badge settings do not decide it: the sorted
     * side when a sort is live, ask otherwise.
     * @returns {?string} dataset key ('askValue' | 'bidValue'), or null when totals are off
     */
    _sectionTotalKey() {
        if (!config.getSetting('invCategoryTotals')) return null;
        return totalValueKey(inventorySort.currentMode);
    }

    /**
     * What the section header totals are summed from: the tiles, which item each shows, and the side and values
     * added up. Headers are summed from tile datasets at layout time, and the badge render that writes those
     * datasets runs after the layout, so a header built before it carries whatever the previous render left (zero
     * on a first open).
     * @param {HTMLElement} invContainer
     * @returns {{tiles: HTMLElement[], items: string, side: string, values: string[]}}
     */
    _tileValueState(invContainer) {
        const tiles = [...invContainer.querySelectorAll('[class*="Item_itemContainer"]')];
        // Identity too: an item swapped for one of equal value can belong to another section
        const items = tiles.map((tile) => {
            const level = tile.querySelector('[class*="Item_enhancementLevel"]')?.textContent.trim() ?? '';
            return `${this._tileBaseHrid(tile) ?? ''}${level}`;
        });
        // Per tile, not summed: two sections changing by opposite amounts leave the sums alone
        const values = tiles.map(
            ({ dataset }) =>
                `${dataset.askValue ?? ''},${dataset.bidValue ?? ''},${dataset.expectPrice ? 'p' : ''}${dataset.partialValue ? 'c' : ''}${dataset.keyUnpricedAsk || dataset.keyUnpricedBid ? 'k' : ''}`
        );
        return { tiles, items: items.join(';'), side: this._sectionTotalKey() ?? 'off', values };
    }

    /**
     * Correct the headers when a badge render has changed the values their totals were summed from.
     * The headers are built once per full rebuild and the lightweight pass leaves them alone, so
     * without this a total drawn before the prices arrived stays wrong until a collapse and reopen
     * forces another rebuild.
     *
     * With the same tiles showing the same items (a stack that grew, a price that moved) only the totals holding
     * a changed tile are written, and a value-sorted view whose order moved is put back in order by the
     * lightweight pass. Anything else rebuilds. Converges either way: the redraw's own badge refresh finds the
     * state equal.
     * @param {HTMLElement} invContainer
     */
    _refreshStaleHeaderTotals(invContainer) {
        const drawn = this._headerTotalsState;
        if (!this._isActive || !drawn || this._invContainer !== invContainer) return;
        // A badge render may have added or rewritten a stack value
        this._paintShares();
        const now = this._tileValueState(invContainer);
        const sameTiles =
            now.items === drawn.items &&
            now.tiles.length === drawn.tiles.length &&
            now.tiles.every((tile, i) => tile === drawn.tiles[i]);
        const changed = sameTiles ? new Set(now.tiles.filter((_tile, i) => now.values[i] !== drawn.values[i])) : null;
        if (sameTiles && now.side === drawn.side && changed.size === 0) return;
        const headersInPlace = this._injectedEls.length > 0 && this._injectedEls[0].parentElement === invContainer;
        if (!sameTiles || !headersInPlace) {
            this._removeInjectedEls();
            this._applyLayout();
            return;
        }
        this._headerTotalsState = now;
        for (const entry of this._headerTotals) {
            const moved = (tile) => changed.has(this._shareOrigin?.get(tile) ?? tile);
            if (now.side !== drawn.side || entry.tiles.some(moved)) this._drawHeaderTotal(entry);
        }
        if (!this._sortOrderHolds()) this._applyLayout();
    }

    /**
     * Write one header's total: add it, change it, or take it away when there is nothing to show.
     * This is a summary total, not a per-item badge: it follows "Show category totals in inventory", not the badge
     * settings, and uses the sorted side when a sort is live and ask otherwise.
     * @param {{host: HTMLElement, tiles: HTMLElement[], rollup?: boolean, alignRight?: boolean}} entry - `rollup`: a
     *   collapsed tab's total, whose hover only names what was left out
     */
    _drawHeaderTotal({ host, tiles, rollup = false, alignRight = false }) {
        const valueKey = this._sectionTotalKey();
        const { total, unpriced } = valueKey
            ? summarizeTileValues(
                  tiles.map((tile) => this._valued(tile)),
                  valueKey
              )
            : { total: 0 };
        let badge = host.querySelector(':scope > .toolasha-ct-section-value');
        if (!(total > 0)) {
            badge?.remove();
            return;
        }
        if (!badge) {
            badge = document.createElement('span');
            badge.className = 'toolasha-ct-section-value';
            if (alignRight) badge.style.marginLeft = 'auto';
            host.appendChild(badge);
        }
        const text = `${totalMark(unpriced)}${formatKMB(total, 2)}`;
        if (badge.textContent !== text) badge.textContent = text;
        const lines = [];
        if (!rollup) lines.push(tabValueTooltip(valueKey, tiles.length));
        if (unpriced.length > 0) lines.push(unpricedTitle(unpriced));
        badge.title = lines.join('\n');
    }

    /**
     * Draw a header's total and remember what it was summed from, so it can be redrawn alone.
     * @param {{host: HTMLElement, tiles: HTMLElement[], rollup?: boolean, alignRight?: boolean}} entry
     */
    _addHeaderTotal(entry) {
        this._headerTotals.push(entry);
        this._drawHeaderTotal(entry);
    }

    /**
     * Lightweight tile update — headers are already injected with correct order values.
     * Re-apply toolasha-ct-visible and style.order to tiles based on current config.
     * @param {HTMLElement} invContainer
     * @param {Map} tileMap
     */
    _updateTileVisibility(invContainer, tileMap) {
        // Walk through injected headers to read their order values and match tiles
        const headers = invContainer.querySelectorAll('.toolasha-ct-section-header');
        const headerOrderMap = new Map();
        for (const header of headers) {
            headerOrderMap.set(header.dataset.tabId, parseInt(header.style.order, 10));
        }

        // Show tiles for open tabs, assigning order values after their header
        this._applyTileOrderForTabs(this._view().tabs, tileMap, headerOrderMap);

        // Handle unorganized bucket
        const unorgHeader = invContainer.querySelector('.toolasha-ct-unorg-header');
        if (unorgHeader && this._unorgOpen) {
            const unorgOrder = parseInt(unorgHeader.style.order, 10);
            const unorgTiles = this._sortUnorganized(this._collectUnassignedTileEntries(tileMap)).flatMap(
                ({ tiles }) => tiles
            );
            this._assignTileOrders(unorgTiles, unorgOrder + 1, '');
        }
    }

    /**
     * Recursively apply tile visibility/order for tabs using existing header order values
     * @param {Array} tabs
     * @param {Map} tileMap
     * @param {Map} headerOrderMap - tabId → order number from injected headers
     */
    _applyTileOrderForTabs(tabs, tileMap, headerOrderMap) {
        for (const tab of tabs) {
            const headerOrder = headerOrderMap.get(tab.id);
            if (headerOrder === undefined) continue;

            if (tab.open) {
                const hasLineBreaks = tab.items.includes(LINEBREAK_HRID);

                if (hasLineBreaks) {
                    let currentOrder = headerOrder + 1;
                    let lbIndex = 0;
                    for (const hrid of tab.items) {
                        if (hrid === LINEBREAK_HRID) {
                            const lb = this._invContainer?.querySelector(
                                `.toolasha-ct-linebreak[data-tab-id="${tab.id}"][data-lb-index="${lbIndex}"]`
                            );
                            if (lb) lb.style.order = String(currentOrder);
                            currentOrder++;
                            lbIndex++;
                        } else {
                            for (const tile of this._claimForTab(tab, hrid, tileMap)) {
                                this._placeTile(tile, currentOrder++, tab.id);
                            }
                        }
                    }
                } else {
                    const sectionTiles = [];
                    for (const hrid of tab.items) {
                        for (const tile of this._claimForTab(tab, hrid, tileMap)) sectionTiles.push(tile);
                    }
                    this._assignTileOrders(sectionTiles, headerOrder + 1, tab.id);
                }

                if (tab.children.length > 0) {
                    this._applyTileOrderForTabs(tab.children, tileMap, headerOrderMap);
                }
            } else {
                // Collapsed — claim own items if topTabPriority so lower tabs can't show them.
                const plan = tabClaimPlan(tab, config.getSetting('inventoryTabs_topTabPriority'));
                if (plan.own) {
                    for (const hrid of tab.items) {
                        if (hrid !== LINEBREAK_HRID) this._claimForTab(tab, hrid, tileMap);
                    }
                }
                // Remove children's items only.
                if (plan.descendants) this._removeTilesFromMapForChildren(tab.children, tileMap);
            }
        }
    }

    /**
     * Ensure the Inventory panel (first tab panel) is visible while hiding others.
     * The content container was hidden on activation; we need to un-hide it but
     * only show the Inventory panel.
     */
    _showInventoryPanel() {
        const contentContainer = this._findContentContainer();
        if (!contentContainer) return;

        // Show the content container itself
        contentContainer.style.display = '';

        // Hide all child panels, then show only the first one (Inventory)
        for (const child of contentContainer.children) {
            child.style.display = 'none';
        }
        if (contentContainer.children[0]) {
            contentContainer.children[0].style.display = 'block';
        }
    }

    /**
     * Remove all CSS classes and injected elements; restore normal game layout.
     */
    _clearLayout() {
        this._tileObserver?.disconnect();
        this._tileObserver = null;
        this._observedContainer = null;
        // A category click whose React update did not land before deactivation must be allowed
        // to retry the next time Custom Tabs opens, even if the game reuses the button node.
        this._nativeCategoryExpandRequests = new WeakSet();

        this._unwatchHiddenPanel();
        this._removeInjectedEls();
        this._headerTotalsState = null;

        this._nativeAllTabClicks = 0;

        this._shares = new Map();
        this._tileShares = new WeakMap();
        this._paintShares();

        if (this._invContainer) {
            this._invContainer.classList.remove('toolasha-ct-active');
            this._invContainer.style.gap = '';

            // Remove visible class and inline order from all tiles
            const tiles = this._invContainer.querySelectorAll('[class*="Item_itemContainer"]');
            for (const tile of tiles) {
                tile.classList.remove('toolasha-ct-visible');
                tile.style.order = '';
            }
        }

        // Restore content container panels visibility (never touched with the inventory strip)
        const contentContainer = this._invTabBtn ? null : this._findContentContainer();
        if (contentContainer) {
            for (const child of contentContainer.children) {
                child.style.display = '';
            }
        }
    }

    /**
     * Remove all elements we injected into invContainer
     */
    _removeInjectedEls() {
        this._actionBtnsEl?.remove();
        this._actionBtnsEl = null;
        this._overflowMenu?.remove();
        this._overflowMenu = null;
        for (const el of this._injectedEls) {
            el.remove();
        }
        this._injectedEls = [];
        this._headerTotals = [];
        this._removeShareEls();
        this._layoutSnapshot = null;
    }
    /**
     * Create the top bar with sort proxy buttons and tab action buttons.
     * Shown only on the Toolasha tab; hides the external sort controls row.
     * @returns {HTMLElement}
     */
    /**
     * Create the tab action buttons and place them to the right of the sort controls row.
     * Falls back to a topbar inside the inventory container if sort controls aren't present.
     * @param {HTMLElement} invContainer
     * @returns {HTMLElement|null} topbar element if fallback was used, null if appended to sort controls
     */
    _injectActionButtons() {
        this._actionBtnsEl?.remove();
        this._overflowMenu?.remove();

        const actionsDiv = document.createElement('div');
        actionsDiv.className = 'toolasha-ct-action-btns';
        // Wraps rather than overflowing: on a narrow inventory the last button pushed the panel into a side scroll
        actionsDiv.style.cssText = 'display:flex;flex-wrap:wrap;justify-content:flex-end;gap:4px;min-width:0;';

        const addBtn = document.createElement('button');
        addBtn.className = 'toolasha-ct-add-btn';
        addBtn.textContent = '+ Tab';
        addBtn.addEventListener('click', () => this._onAddTab(null));

        actionsDiv.appendChild(addBtn);

        // Compact icon buttons; the label lives in the tooltip and for screen readers
        const expandBtn = document.createElement('button');
        expandBtn.className = 'toolasha-ct-add-btn toolasha-ct-icon-btn';
        expandBtn.dataset.ctAction = 'expand-all';
        expandBtn.textContent = '⊞';
        expandBtn.title = 'Expand all tabs';
        expandBtn.setAttribute('aria-label', 'Expand all tabs');
        expandBtn.addEventListener('click', () => this._onSetAllTabsOpen(true));
        actionsDiv.appendChild(expandBtn);

        const collapseBtn = document.createElement('button');
        collapseBtn.className = 'toolasha-ct-add-btn toolasha-ct-icon-btn';
        collapseBtn.dataset.ctAction = 'collapse-all';
        collapseBtn.textContent = '⊟';
        collapseBtn.title = 'Collapse all tabs';
        collapseBtn.setAttribute('aria-label', 'Collapse all tabs');
        collapseBtn.addEventListener('click', () => this._onSetAllTabsOpen(false));
        actionsDiv.appendChild(collapseBtn);

        // Rarely used actions share one "⋯" menu so the row stays short on a narrow inventory
        const importInput = document.createElement('input');
        importInput.type = 'file';
        importInput.accept = '.json,application/json';
        importInput.style.display = 'none';
        importInput.addEventListener('change', () => {
            const file = importInput.files?.[0];
            if (file) this._handleImportFile(file);
            importInput.value = '';
        });
        actionsDiv.appendChild(importInput);

        const moreBtn = document.createElement('button');
        moreBtn.className = 'toolasha-ct-add-btn toolasha-ct-icon-btn';
        moreBtn.dataset.ctAction = 'more';
        moreBtn.textContent = '⋯';
        moreBtn.title = 'Export, import and clear tabs';
        moreBtn.setAttribute('aria-label', 'More tab actions');
        moreBtn.setAttribute('aria-haspopup', 'menu');
        this._bindOverflowMenu(moreBtn, [
            {
                action: 'export',
                label: 'Export',
                title: 'Download the tab layout as a file',
                run: () => this._exportLayout(),
            },
            { action: 'import', label: 'Import', title: 'Load a tab layout file', run: () => importInput.click() },
            {
                action: 'import-categories',
                label: 'Import Categories',
                title: "Create one tab per native item category, filled with that category's items",
                run: () => this._onImportNativeCategories(),
            },
            {
                action: 'clear-all',
                label: 'Clear All',
                title: 'Delete every custom tab',
                run: () => this._onClearAllTabs(),
            },
        ]);
        actionsDiv.appendChild(moreBtn);

        this._actionBtnsEl = actionsDiv;

        const sortControls = document.querySelector('.mwi-inventory-sort-controls');
        if (sortControls) {
            actionsDiv.style.marginLeft = 'auto';
            sortControls.appendChild(actionsDiv);
            return null; // no topbar needed
        }

        // Fallback: no sort controls — use a topbar inside the container
        const topbar = document.createElement('div');
        topbar.className = 'toolasha-ct-topbar';
        topbar.appendChild(actionsDiv);
        return topbar;
    }

    /**
     * Wire a button to a small dropdown menu. The panel is portaled to <body> and fixed-positioned from the
     * button's rect so the panel's overflow cannot clip it. Document listeners exist only while it is open.
     * @param {HTMLElement} button
     * @param {Array<{action: string, label: string, title: string, run: Function}>} entries
     */
    _bindOverflowMenu(button, entries) {
        const panel = document.createElement('div');
        panel.className = 'toolasha-ct-overflow-menu';
        panel.setAttribute('role', 'menu');
        panel.style.cssText = `
            display: none;
            position: fixed;
            z-index: ${config.Z_POPUP};
            flex-direction: column;
            background: ${GAME_COLORS.background};
            border: 1px solid ${GAME_COLORS.frame};
            border-radius: var(--radius-sm, 0.25rem);
            overflow-x: hidden;
            overflow-y: auto;
            box-shadow: ${GAME_COLORS.frameGlow};
            padding: 4px;
            gap: 3px;
            box-sizing: border-box;
        `;
        const outsideClick = (e) => {
            if (!panel.contains(e.target) && !button.contains(e.target)) close();
        };
        const onKeydown = (e) => {
            if (e.key !== 'Escape') return;
            e.preventDefault(); // spent: a panel behind this stays open
            close();
        };
        const onResize = () => close();
        // A fixed panel does not follow its button: close when the page, or a box holding the button, scrolls
        const onScroll = (e) => {
            const t = e.target;
            if (panel.contains(t)) return;
            const pageScrolled = t === document || t === document.documentElement || t === document.body;
            if (pageScrolled || (t instanceof Node && t.contains(button))) close();
        };
        let bound = false;
        const close = () => {
            panel.style.display = 'none';
            if (bound) {
                document.removeEventListener('click', outsideClick, true);
                document.removeEventListener('keydown', onKeydown, true);
                document.removeEventListener('scroll', onScroll, true);
                window.removeEventListener('resize', onResize);
                bound = false;
            }
        };
        for (const entry of entries) {
            const row = document.createElement('button');
            row.dataset.ctAction = entry.action;
            row.setAttribute('role', 'menuitem');
            row.textContent = entry.label;
            row.title = entry.title;
            row.style.cssText = `display: block; width: 100%; padding: 6px 12px; border: none; border-radius: 4px;
                cursor: pointer; font-size: 0.85rem; font-weight: 600; text-align: left; white-space: nowrap;
                color: #fff; background: rgba(255,255,255,0.08);`;
            row.addEventListener('click', (e) => {
                e.stopPropagation();
                close();
                entry.run();
            });
            panel.appendChild(row);
        }
        button.addEventListener('click', (e) => {
            e.stopPropagation();
            if (panel.style.display !== 'none') {
                close();
                return;
            }
            panel.style.display = 'flex';
            const rect = button.getBoundingClientRect();
            const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
            const width = panel.getBoundingClientRect().width || 0;
            panel.style.left = `${Math.max(0, Math.min(rect.left, viewportWidth - width))}px`;
            panel.style.top = `${rect.bottom + 4}px`;
            if (!bound) {
                document.addEventListener('click', outsideClick, true);
                document.addEventListener('keydown', onKeydown, true);
                document.addEventListener('scroll', onScroll, true);
                window.addEventListener('resize', onResize);
                bound = true;
            }
        });
        markToolashaSurface(panel, 'popover');
        document.body.appendChild(panel);
        this._overflowMenu?.remove();
        this._overflowMenu = {
            close,
            remove: () => {
                close();
                panel.remove();
            },
        };
    }

    /**
     * Serialize the current layout to a JSON file and trigger a download.
     *
     * `removed`, `removedItems`, `orderUpdatedAt` and `clearedAll` are stripped. All are sync
     * bookkeeping
     * about THIS config's history on THIS device, and neither survives the trip
     * usefully: a shared file carrying a tombstone map is a file that deletes
     * tabs on whoever imports it, and an `orderUpdatedAt` from another device's
     * clock outranks the importer's own ordering for no reason. A layout file
     * is the tabs and where they sit — nothing else.
     */
    /**
     * Build the export download name: character, game-mode tag and date keep
     * files from different characters (or days) from overwriting each other.
     * Any half that isn't known yet is simply left off.
     * @returns {string} e.g. "toolasha-tabs-Millennium44-IC-2026-08-27.json"
     */
    _exportFileName() {
        const modeCodes = { standard: 'MC', ironcow: 'IC', legacy_ironcow: 'LC' };
        const modeKey = (dataManager.getCurrentCharacterGameMode() || '').split('/').pop();
        const name = (dataManager.getCurrentCharacterName() || '').replace(/[^\w-]+/g, '');
        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
        return ['toolasha-tabs', name || null, modeCodes[modeKey] || null, date].filter(Boolean).join('-') + '.json';
    }

    _exportLayout() {
        const {
            removed: _removed,
            removedItems: _removedItems,
            orderUpdatedAt: _orderUpdatedAt,
            clearedAll: _clearedAll,
            ...config
        } = this._config || {};
        const payload = { _toolasha: 'tabs-v1', ...config };
        const json = JSON.stringify(payload, null, 2);
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = this._exportFileName();
        a.click();
        URL.revokeObjectURL(url);
    }

    /**
     * Process an imported JSON layout file and apply it.
     * @param {File} file
     */
    async _handleImportFile(file) {
        try {
            const text = await file.text();
            const parsed = JSON.parse(text);
            if (parsed._toolasha !== 'tabs-v1' || !Array.isArray(parsed.tabs)) {
                alert('[Toolasha] Invalid layout file.');
                console.error('[CustomTabs] Import failed: missing _toolasha marker or tabs array', parsed);
                return;
            }
            const { _toolasha: _, ...raw } = parsed;
            // The import replaces the layout on every synced device too (importLayout records the old tabs as
            // removed), so it asks first, as Clear All does. Cancel writes nothing
            const replacing = this._config?.tabs?.length || 0;
            if (replacing > 0) {
                const message =
                    `Replace your ${replacing} custom tab${replacing === 1 ? '' : 's'} with the imported layout?\n\n` +
                    'This also replaces them on your other synced devices and cannot be undone. ' +
                    'To keep a copy, cancel and use Export first.';
                if (!confirm(message)) return;
            }
            // Never adopt a file verbatim, and record the replaced layout as removed — see importLayout
            this._config = importLayout(this._config, raw);
            // Apply layout immediately — save to IndexedDB in the background
            this._removeInjectedEls();
            const invContainer = this._findInvContainer();
            if (invContainer) invContainer.scrollTop = 0;
            await this._applyLayout();
            this._save();
        } catch (err) {
            alert('[Toolasha] Failed to read layout file.');
            console.error('[CustomTabs] Import error:', err);
        }
    }

    /**
     * Build a map of itemHrid → array of game tile elements in the inventory DOM.
     * @param {HTMLElement} invContainer
     * @returns {Map<string, HTMLElement[]>}
     */
    _buildTileMap(invContainer) {
        const map = new Map();
        const tiles = invContainer.querySelectorAll('[class*="Item_itemContainer"]');
        for (const tile of tiles) {
            const hrid = this._tileBaseHrid(tile);
            if (!hrid) continue;
            // Always register under base hrid (matches all enhancement levels)
            if (!map.has(hrid)) map.set(hrid, []);
            map.get(hrid).push(tile);
            // Check for enhancement level badge element
            const enhEl = tile.querySelector('[class*="Item_enhancementLevel"]');
            if (enhEl) {
                const level = parseInt(enhEl.textContent.trim().replace('+', ''), 10);
                if (!isNaN(level) && level > 0) {
                    const enhancedHrid = `${hrid}+${level}`;
                    if (!map.has(enhancedHrid)) map.set(enhancedHrid, []);
                    map.get(enhancedHrid).push(tile);
                }
            }
        }
        return map;
    }

    /**
     * Find native categories containing owned, layout-relevant items whose tiles are absent.
     * When Unorganized is hidden, inventory that no custom tab requests is deliberately outside
     * this layout and must not force unrelated native categories open.
     * @param {Map<string, HTMLElement[]>} tileMap
     * @returns {Set<string>} Missing item-category HRIDs
     */
    _getMissingOwnedCategoryHrids(tileMap) {
        const missingCategoryHrids = new Set();
        const showUnorganized = config.getSetting('inventoryTabs_showUnorganized');
        const assignedHrids = this._assignedHrids || getAssignedItemSet(this._config || { tabs: [] });
        const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};

        for (const item of dataManager.getInventory() || []) {
            if (item.itemLocationHrid !== '/item_locations/inventory') continue;
            const count = Number(item.count);
            if (!Number.isFinite(count) || count <= 0) continue;
            const level = Number(item.enhancementLevel ?? 0);
            const hrid = level > 0 ? `${item.itemHrid}+${level}` : item.itemHrid;
            // A tab may hold a belt under its name from before the 2026-12-13 rename
            const alias = otherBeltHrid(item.itemHrid);
            const isLayoutRelevant =
                showUnorganized ||
                assignedHrids.has(hrid) ||
                assignedHrids.has(item.itemHrid) ||
                this._markedKeys?.has(hrid) ||
                (alias !== null &&
                    (assignedHrids.has(level > 0 ? `${alias}+${level}` : alias) || assignedHrids.has(alias)));
            if (isLayoutRelevant && !tileMap.has(hrid)) {
                const categoryHrid = itemDetailMap[item.itemHrid]?.categoryHrid;
                if (categoryHrid) missingCategoryHrids.add(categoryHrid);
            }
        }
        return missingCategoryHrids;
    }

    /**
     * Click each collapsed native inventory category at most once for its current collapsed
     * state. The game labels collapsed controls `+ Category (N)` and expanded controls without
     * the leading plus. A WeakSet latch prevents observer-driven rerenders from clicking the same
     * still-collapsed DOM node twice; seeing its expanded label clears the latch for a later
     * player-initiated collapse.
     * @param {HTMLElement} invContainer
     * @param {Set<string>} missingCategoryHrids - Only categories containing missing relevant items
     * @returns {number} number of expansion requests made
     */
    _expandCollapsedNativeCategories(invContainer, missingCategoryHrids) {
        let expanded = 0;
        const categoryDetailMap = dataManager.getInitClientData()?.itemCategoryDetailMap || {};
        const normalizeLabel = (value) =>
            (value || '')
                .trim()
                .replace(/^[+\-−▶▼▷▽]\s*/, '')
                .replace(/\s*\([\d,.]+\)\s*$/, '')
                .trim()
                .toLocaleLowerCase();
        const categoryHridByName = new Map(
            Object.entries(categoryDetailMap).map(([hrid, details]) => [normalizeLabel(details?.name), hrid])
        );
        const buttons = invContainer.querySelectorAll('[class*="Inventory_categoryButton"], button[aria-expanded]');
        for (const button of buttons) {
            if (button.closest('[class*="TabsComponent_tabsContainer"]')) continue;
            const label = button.getAttribute('aria-label') || button.getAttribute('title') || button.textContent;
            const categoryHrid = button.dataset.categoryHrid || categoryHridByName.get(normalizeLabel(label));
            if (!categoryHrid || !missingCategoryHrids.has(categoryHrid)) continue;

            const ariaExpanded = button.getAttribute('aria-expanded');
            const isCollapsed =
                ariaExpanded === 'false' || (ariaExpanded === null && button.textContent.trim().startsWith('+'));
            if (!isCollapsed) {
                this._nativeCategoryExpandRequests.delete(button);
                continue;
            }
            if (this._nativeCategoryExpandRequests.has(button)) continue;
            this._nativeCategoryExpandRequests.add(button);
            button.click();
            expanded++;
        }
        return expanded;
    }

    /**
     * Claim tiles for a given hrid from the tileMap.
     * - Base hrid (/items/foo): claims all tiles (all enhancement levels)
     * - Enhanced hrid (/items/foo+3): claims only +3 tiles and removes them from the base key too
     * @param {string} hrid
     * @param {Map} tileMap
     * @returns {HTMLElement[]}
     */
    _claimTilesForHrid(storedHrid, tileMap) {
        // A belt kept in a tab under its other hrid (the 2026-12-13 rename) claims the tiles of the name the inventory
        // has now. A tab holding both names: the one met first claims the tiles, the other finds none left
        const hrid = resolveStoredHrid(storedHrid, (key) => tileMap.has(key));
        const entries = tileMap.get(hrid);
        if (!entries) return [];
        const levels = levelKeys(tileMap);
        tileMap.delete(hrid);
        if (/\+\d+$/.test(hrid)) {
            // Enhanced hrid: also remove these tiles from the base key to prevent double-claim
            const baseHrid = hrid.replace(/\+\d+$/, '');
            const baseEntries = tileMap.get(baseHrid);
            if (baseEntries) {
                const claimedSet = new Set(entries);
                const remaining = baseEntries.filter((t) => !claimedSet.has(t));
                if (remaining.length > 0) tileMap.set(baseHrid, remaining);
                else tileMap.delete(baseHrid);
            }
        } else {
            // Base hrid: hold back the tiles a tab that named their exact level is
            // still waiting for — specificity beats the base hrid even from a tab
            // further down.
            //
            // Only a level SOME tab actually asked for reserves anything.
            // `_buildTileMap` registers every enhanced tile under its `+N` key
            // whether or not a tab wants that level, so treating the key's mere
            // presence as a reservation withheld EVERY enhanced copy from the tab
            // that assigned the base hrid — which this method is documented to
            // match all levels of — and dropped it into Unorganized instead.
            const ownLevels = levels.get(hrid) ?? [];
            const reservedTiles = new Set();
            // A level asked for under a belt's other hrid reserves too
            const asked = (k) => this._assignedHrids?.has(k);
            const otherBase = otherBeltHrid(hrid);
            for (const key of ownLevels) {
                const keyTiles = tileMap.get(key);
                const otherKey = otherBase ? otherBase + key.slice(hrid.length) : null;
                if (keyTiles && (asked(key) || (otherKey && asked(otherKey)))) {
                    for (const t of keyTiles) reservedTiles.add(t);
                }
            }
            const claimable = reservedTiles.size > 0 ? entries.filter((t) => !reservedTiles.has(t)) : entries;
            if (claimable.length < entries.length) {
                // Put the reserved tiles back so their enhanced-hrid tab can claim them
                const reserved = entries.filter((t) => reservedTiles.has(t));
                tileMap.set(hrid, reserved);
            }
            // Mirror of what the enhanced branch does to the base key: a claimed
            // tile is still reachable through its own `+N` key, and the Unorganized
            // bucket collects by key — so without this the tile is placed twice,
            // once by its tab and once, later in the order, by Unorganized.
            if (claimable.length > 0) {
                const claimedSet = new Set(claimable);
                for (const key of ownLevels) {
                    if (!tileMap.has(key)) continue;
                    const remaining = tileMap.get(key).filter((t) => !claimedSet.has(t));
                    if (remaining.length > 0) tileMap.set(key, remaining);
                    else tileMap.delete(key);
                }
            }
            return claimable;
        }
        return entries;
    }

    /**
     * The tiles a tab takes for one of its entries: a rule tab the exact level alone.
     * @param {Object} tab
     * @param {string} key
     * @param {Map<string, HTMLElement[]>} tileMap
     * @returns {HTMLElement[]}
     */
    _claimForTab(tab, key, tileMap) {
        const divided = (tile) => this._tileShares?.get(tile)?.share;
        if (isMarkKey(tab, key)) {
            const share = this._shares?.get(resolveStoredHrid(key, (other) => this._shares?.has(other)));
            // The game's tile is another tab's: this one draws its own part, if it has one
            if (share && share.real !== tab.id) {
                const drawn = this._drawShare(tab, key, share);
                return drawn ? [drawn] : [];
            }
        }
        const others = (tiles) => tiles.filter((tile) => !divided(tile) || divided(tile).real === tab.id);
        if (!isMarkKey(tab, key) || /\+\d+$/.test(key)) return others(this._claimTilesForHrid(key, tileMap));
        const hrid = resolveStoredHrid(key, (other) => tileMap.has(other));
        const claimed = exactTiles(hrid, tileMap);
        if (claimed.length === 0) return claimed;
        const taken = new Set(claimed);
        const remaining = tileMap.get(hrid).filter((tile) => !taken.has(tile));
        if (remaining.length > 0) tileMap.set(hrid, remaining);
        else tileMap.delete(hrid);
        return claimed;
    }

    // -----------------------------------------------------------------------
    // Divided stacks: a counted mark draws its part, the game's tile shows the rest
    // -----------------------------------------------------------------------

    /** @returns {Map} How the drawn view divides each pile, empty with no counted mark */
    _sharesOf(view) {
        if (!hasRuleTab(this._config?.tabs)) return new Map();
        return shareOut(view, bagCounts(), config.getSetting('inventoryTabs_topTabPriority'));
    }

    /** Note which of the game's tiles show a divided pile */
    _indexShares(invContainer) {
        this._tileShares = new WeakMap();
        this._shareTiles = new Map();
        if (!this._shares.size) return;
        for (const tile of invContainer.querySelectorAll('[class*="Item_itemContainer"]')) {
            const key = this._getHridFromTile(tile);
            const share = this._shares?.get(key);
            if (!share) continue;
            this._tileShares.set(tile, { key, share });
            this._shareTiles.set(key, tile);
        }
    }

    /** @returns {number} The copies the game's own tile stands for */
    _realUnits(share) {
        return share.real === '' ? share.rest : (share.units.get(share.real) ?? share.total);
    }

    /** @returns {HTMLElement|{dataset: Object}} A tile as a total counts it: a divided stack at its part's value */
    _valued(tile) {
        const held = this._tileShares?.get(tile);
        if (!held) return tile;
        const part = this._realUnits(held.share) / held.share.total;
        return { dataset: this._scaled(tile.dataset, part) };
    }

    /** @returns {Object} A tile's data with its stack values cut to a part */
    _scaled(dataset, part) {
        const scaled = { ...dataset };
        for (const key of ['askValue', 'bidValue']) {
            if (scaled[key] !== undefined) scaled[key] = String((parseFloat(scaled[key]) || 0) * part);
        }
        return scaled;
    }

    /** A collapsed header's tiles, each divided pile at what the tabs under it hold */
    _rollup(tab, tileMap) {
        const tiles = rollupTiles(tab, tileMap).filter((tile) => !this._tileShares?.has(tile));
        const ids = new Set();
        const collect = (node) => {
            ids.add(node.id);
            node.children.forEach(collect);
        };
        collect(tab);
        for (const [key, share] of this._shares ?? []) {
            const real = this._shareTiles.get(key);
            let units = 0;
            for (const [id, count] of share.units) if (ids.has(id)) units += count;
            if (!real || !units) continue;
            // Read at each redraw of the total: a price can arrive after the layout
            const scale = () => this._scaled(real.dataset, units / share.total);
            const part = {
                get dataset() {
                    return scale();
                },
            };
            this._shareOrigin?.set(part, real);
            tiles.push(part);
        }
        return tiles;
    }

    /**
     * This tab's drawn part of a divided pile, made from the game's tile. Not an `Item_itemContainer`, so nothing
     * that reads the bag's tiles counts it.
     * @returns {HTMLElement|null}
     */
    _drawShare(tab, key, share) {
        const units = share.units.get(tab.id);
        const bagKey = resolveStoredHrid(key, (other) => this._shares?.has(other));
        const real = this._shareTiles.get(bagKey);
        if (!units || !real || !this._invContainer || !tab.open) return null;
        const id = `${tab.id}|${bagKey}`;
        let el = this._shareEls.get(id);
        if (!el) {
            this._styleShares();
            el = document.createElement('div');
            el.className = 'toolasha-ct-share';
            el.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                // After this press has finished, so the game does not close what the next one opens
                setTimeout(() => this._pressRealTile(el.dataset.key, el), 0);
            });
            this._invContainer.appendChild(el);
            this._shareEls.set(id, el);
        }
        el.dataset.key = bagKey;
        el.dataset.tabId = tab.id;
        el.title = this._shareTitle(tab, key, units, share);
        this._shareOrigin.set(el, real);
        this._shareParts.set(el, { units, total: share.total });
        this._usedShareEls?.add(el);
        this._fillShare(el);
        return el;
    }

    /**
     * The game styles a tile only inside its own container class, which a drawn part cannot wear without being counted
     * as a tile. So the game's rules are given again under the part's own class.
     */
    _styleShares() {
        if (this._shareStyleEl?.textContent) return;
        const rules = [];
        const collect = (list) => {
            for (const rule of list) {
                if (rule.cssRules?.length && rule.media) {
                    const before = rules.length;
                    collect(rule.cssRules);
                    const inner = rules.splice(before);
                    if (inner.length) rules.push(`@media ${rule.conditionText} { ${inner.join('\n')} }`);
                } else if (/\.Item_itemContainer__/.test(rule.selectorText || '')) {
                    rules.push(rule.cssText.replace(/\.Item_itemContainer__[\w-]+/g, '.toolasha-ct-share'));
                }
            }
        };
        for (const sheet of document.styleSheets) {
            try {
                collect(sheet.cssRules);
            } catch {
                // A sheet from another site cannot be read, and the game's are not
            }
        }
        if (!rules.length) return;
        this._shareStyleEl ??= document.head.appendChild(document.createElement('style'));
        this._shareStyleEl.textContent = rules.join('\n');
    }

    /** Copy the game's tile into a drawn part, when what it shows has changed */
    _fillShare(el) {
        const real = this._shareOrigin.get(el);
        const { units, total } = this._shareParts.get(el);
        const scaled = this._scaled(real.dataset, units / total);
        // With the marks of a price missing or partial, which the totals read beside the value
        for (const key of ['askValue', 'bidValue', 'expectPrice', 'partialValue', 'keyUnpricedAsk', 'keyUnpricedBid']) {
            if (scaled[key] === undefined) delete el.dataset[key];
            else if (el.dataset[key] !== scaled[key]) el.dataset[key] = scaled[key];
        }
        const worth = parseFloat(scaled[stackBadgeValueKey(inventorySort.currentMode)]);
        const signature = [real.innerHTML.length, this._tileKey(real), units, worth, real.textContent].join('|');
        if (el.dataset.signature === signature) return;
        el.dataset.signature = signature;
        const copy = (real.querySelector('[class*="Item_item__"]') || real.firstElementChild || real).cloneNode(true);
        for (const node of [copy, ...copy.querySelectorAll('*')]) {
            const ours = node.getAttribute('class')?.match(/(^|\s)(mwi-|toolasha-)/);
            if (ours && !node.matches('.mwi-stack-price, .mwi-badge-price-ask, .mwi-badge-price-bid')) {
                node.remove();
                continue;
            }
            for (const { name } of [...node.attributes]) {
                if (name === 'id' || name === 'draggable' || name.startsWith('data-')) node.removeAttribute(name);
            }
            for (const name of [...node.classList]) {
                if (name.startsWith('Item_selected') || name.startsWith('Item_itemContainer')) {
                    node.classList.remove(name);
                }
            }
        }
        const count = copy.querySelector('[class*="Item_count"]');
        if (count) count.textContent = gameShortNumber(units);
        const price = copy.querySelector('.mwi-stack-price');
        if (price && worth >= 0) price.textContent = formatKMB(Math.round(worth), 0);
        el.replaceChildren(copy);
    }

    /** @returns {string} What a drawn part's hover says */
    _shareTitle(tab, key, units, share) {
        const rules = this._drawnRules() ?? liveRules();
        const labels = marksOf(tab)
            .map((id) => rules?.get(id))
            .filter((rule) => rule?.items.includes(key))
            .map((rule) => rule.label);
        const view = this._view();
        const others = [...share.units.keys()].filter((id) => id !== tab.id).map((id) => findTab(view, id)?.tab.name);
        if (share.rest > 0) others.push('Unorganized');
        const rest = others.length ? `; the rest is in ${[...new Set(others)].join(', ')}` : '';
        return `${units} of ${share.total}: ${labels.join(', ')}${rest}`;
    }

    /** Press the game's own tile for a drawn part, which opens the game's menu for the stack */
    _pressRealTile(key, drawn) {
        const tiles = this._invContainer?.querySelectorAll('[class*="Item_itemContainer"]') || [];
        const tile = [...tiles].find((each) => this._getHridFromTile(each) === key);
        if (!tile) return;
        this._standIn(tile, drawn);
        (tile.querySelector('[class*="Item_item__"]') || tile).dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true })
        );
    }

    /**
     * The game puts its menu beside its own tile, which may be out of sight or hidden in a closed tab. Until the next
     * press outside the menu, or the pointer on that tile, it answers with the place of the drawn part pressed.
     */
    _standIn(tile, drawn) {
        this._standInOff?.();
        const nodes = [tile, ...tile.querySelectorAll('div')];
        for (const node of nodes) {
            const own = node.getBoundingClientRect;
            node.getBoundingClientRect = () => (drawn.isConnected ? drawn.getBoundingClientRect() : own.call(node));
        }
        const off = (event) => {
            if (event?.type === 'pointerdown' && event.target.closest?.('[class*="Item_actionMenu"]')) return;
            for (const node of nodes) delete node.getBoundingClientRect;
            document.removeEventListener('pointerdown', off, true);
            tile.removeEventListener('pointerover', off);
            this._standInOff = null;
        };
        document.addEventListener('pointerdown', off, true);
        tile.addEventListener('pointerover', off);
        this._standInOff = off;
    }

    /**
     * Cover the count and stack value of each divided pile's tile with this tile's part, and take the cover off any
     * other. The text underneath is the game's and stays whole. Brings the drawn parts up to the tiles' badges.
     */
    _paintShares() {
        const wanted = new Map();
        for (const [key, tile] of this._shareTiles ?? []) {
            const share = this._shares?.get(key);
            if (!share) continue;
            const units = this._realUnits(share);
            if (units === share.total) continue;
            const count = tile.querySelector('[class*="Item_count"]');
            if (count) wanted.set(count, gameShortNumber(units));
            const price = tile.querySelector('.mwi-stack-price');
            const value = parseFloat(tile.dataset[stackBadgeValueKey(inventorySort.currentMode)]);
            if (price && value >= 0) wanted.set(price, formatKMB(Math.round((value * units) / share.total), 0));
        }
        for (const el of this._invContainer?.querySelectorAll('[data-toolasha-ct-count]') || []) {
            if (!wanted.has(el)) delete el.dataset.toolashaCtCount;
        }
        for (const [el, text] of wanted) {
            // The size it has now, read before the cover takes it away
            if (el.dataset.toolashaCtCount === undefined) {
                el.style.setProperty('--toolasha-ct-count-size', getComputedStyle(el).fontSize || '0.75rem');
            }
            if (el.dataset.toolashaCtCount !== text) el.dataset.toolashaCtCount = text;
        }
        for (const el of this._shareEls?.values() ?? []) this._fillShare(el);
    }

    _removeShareEls() {
        this._standInOff?.();
        for (const el of this._shareEls?.values() ?? []) el.remove();
        this._shareEls?.clear();
    }

    /**
     * Lazy-build a name→hrid lookup map
     * @param {string} name
     * @returns {string|null}
     */
    _nameToHrid(name) {
        const initData = dataManager.getInitClientData();
        // A game patch swaps a new copy into the data manager mid-session: rebuild from it
        if (!this._nameHridCache || this._nameHridSource !== (initData?.itemDetailMap ?? null)) {
            this._nameHridCache = new Map();
            this._nameHridSource = initData?.itemDetailMap ?? null;
            if (initData?.itemDetailMap) {
                for (const [hrid, details] of Object.entries(initData.itemDetailMap)) {
                    if (details.name) {
                        this._nameHridCache.set(details.name, hrid);
                        // Add ★ ↔ (R) variants so both display formats resolve
                        if (details.name.includes('(R)')) {
                            this._nameHridCache.set(details.name.replace(/\s*\(R\)/, ' ★'), hrid);
                        } else if (details.name.includes('★')) {
                            this._nameHridCache.set(details.name.replace(/\s*★/, ' (R)'), hrid);
                        }
                    }
                }
            }
        }
        return this._nameHridCache.get(name) || null;
    }

    /**
     * The base item HRID a tile shows — from the icon's `<use>` sprite reference
     * first (locale independent), falling back to the translatable aria-label
     * through the name map.
     * @param {HTMLElement} tile - Item tile element
     * @returns {string|null} Base HRID like "/items/sword", or null
     */
    _tileBaseHrid(tile) {
        const spriteHrid = itemHridFromIcon(tile, dataManager.getInitClientData()?.itemDetailMap);
        if (spriteHrid) return spriteHrid;
        const baseName = tile.querySelector('svg[aria-label]')?.getAttribute('aria-label');
        return baseName ? this._nameToHrid(baseName) : null;
    }

    /**
     * Extract the full HRID (including enhancement level) from a tile DOM element.
     * @param {HTMLElement} tile - Item tile element
     * @returns {string|null} HRID like "/items/sword" or "/items/sword+3", or null
     */
    _getHridFromTile(tile) {
        const hrid = this._tileBaseHrid(tile);
        if (!hrid) return null;
        const enhEl = tile.querySelector('[class*="Item_enhancementLevel"]');
        if (enhEl) {
            const level = parseInt(enhEl.textContent.trim().replace('+', ''), 10);
            if (!isNaN(level) && level > 0) {
                return `${hrid}+${level}`;
            }
        }
        return hrid;
    }

    // -----------------------------------------------------------------------
    // Accordion headers — injected into Inventory_items with CSS order
    // -----------------------------------------------------------------------

    /**
     * Inject accordion headers into invContainer for the given tabs.
     * Show/hide tiles using CSS class + order.
     * @param {HTMLElement} invContainer
     * @param {Array} tabs
     * @param {number} depth
     * @param {Map} tileMap
     * @param {number} orderCounter
     * @returns {number} updated orderCounter
     */
    _injectAccordionHeaders(invContainer, tabs, depth, tileMap, orderCounter) {
        for (const tab of tabs) {
            orderCounter = this._injectSectionHeader(invContainer, tab, depth, tileMap, orderCounter);
        }
        return orderCounter;
    }

    /**
     * A tab's entries in the order its tiles stand on screen. One with no tile there goes last; a closed tab shows
     * none, so its entries stay as saved.
     * @param {Object} tab
     * @param {Array<string>} entries
     * @returns {{entries: Array<string>, sorted: boolean}} `sorted`: a value sort put the tiles in that order
     */
    _asShown(tab, entries) {
        const places = new Map();
        const place = (hrid, order) => places.set(hrid, Math.min(order, places.get(hrid) ?? order));
        for (const tile of this._invContainer?.querySelectorAll('[class*="Item_itemContainer"]') || []) {
            if (tile.dataset.toolashaTabId !== tab.id) continue;
            const hrid = this._getHridFromTile(tile);
            const order = parseInt(tile.style.order, 10);
            if (!hrid || Number.isNaN(order)) continue;
            place(hrid, order);
            // An entry saved without a level shows every level of its item
            if (getBaseHrid(hrid) !== hrid) place(getBaseHrid(hrid), order);
        }
        if (places.size === 0) return { entries, sorted: false };
        const at = (hrid) => places.get(hrid) ?? Number.MAX_SAFE_INTEGER;
        return {
            entries: [...entries].sort((a, b) => at(a) - at(b)),
            // A tab sorted by alchemy profit does not stand in value order
            sorted: !ordersByAlchemy(this._config, tab.id) && ['ask', 'bid'].includes(inventorySort.currentMode),
        };
    }

    /**
     * The header's "Queue alchemy" button, for a tab the player turned it on for (the editor's "Show a Queue
     * alchemy button", off by default; stored as `transmuteButton`) that holds at least one item the alchemy queue
     * walk can take.
     * The walk lives in the actions bundle and is reached through the bundle bridge when pressed.
     * @param {Object} tab
     * @returns {HTMLButtonElement|null}
     */
    _transmuteButton(tab) {
        try {
            if (tab.transmuteButton !== true) return null;
            const offered = [...this._walkEntries(tab), ...this._splitEntries(tab)];
            if (!transmuteQueueWalk() || !hasTransmutableEntry(offered)) return null;
        } catch (error) {
            console.error('[CustomTabs] Transmute check failed:', error);
            return null;
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'toolasha-ct-transmute-btn';
        button.textContent = 'Queue alchemy';
        button.title =
            "Walk this tab's items through the best Alchemy action for each, one Add Queue press each" +
            this._leftOutNote(tab);
        button.draggable = false;
        button.addEventListener('click', (event) => {
            // The header's own click opens and closes the tab
            event.stopPropagation();
            const walk = transmuteQueueWalk();
            const entries = this._walkEntries(tab);
            if (!hasTransmutableEntry(entries) && hasTransmutableEntry(this._splitEntries(tab))) {
                this._sayLeftOut(button, 'Queue alchemy');
                return;
            }
            const elsewhere = this._walkElsewhere(tab);
            const result = walk?.start({
                tabName: tab.name,
                entries: this._asShown(tab, entries).entries,
                ...this._walkGuard(tab),
                ...(elsewhere.length && { elsewhere }),
            });
            if (result && !result.started && !result.shown && result.message) {
                button.textContent = result.message;
                setTimeout(() => {
                    if (button.isConnected) button.textContent = 'Queue alchemy';
                }, 3000);
            }
        });
        return button;
    }

    /**
     * The header's "Open loot" button, for a tab the player turned it on for (stored as `openLootButton`) that
     * holds at least one stack the walk can open. A press starts the walk: it opens a single first chest, else
     * brings up the first stack's popup. The walk lives in the actions bundle and is reached through the bundle bridge.
     * @param {Object} tab
     * @returns {HTMLButtonElement|null}
     */
    _openLootButton(tab) {
        return walkHeaderButton(this, tab, {
            field: 'openLootButton',
            walk: openLootWalk,
            has: hasOpenableEntry,
            className: 'toolasha-ct-loot-btn',
            label: 'Open loot',
            title: "Walk this tab's chests and crates, one Open press each",
        });
    }

    /**
     * The header's "Read books" button, as {@link CustomTabsUI#_openLootButton} (stored as `readBooksButton`).
     * @param {Object} tab
     * @returns {HTMLButtonElement|null}
     */
    _readBooksButton(tab) {
        return walkHeaderButton(this, tab, {
            field: 'readBooksButton',
            walk: readBooksWalk,
            has: hasReadableEntry,
            className: 'toolasha-ct-books-btn',
            label: 'Read books',
            title: "Read this tab's ability books, one Learn press each. Reading uses the books up",
        });
    }

    /**
     * The header's "Bulk sell" button, for a tab the player turned it on for (stored as `sellButton`), while the
     * Bulk Sell Assistant is running and the tab holds something it could look at. A press opens the assistant
     * on this tab and starts nothing.
     * @param {Object} tab
     * @returns {HTMLButtonElement|null}
     */
    _sellButton(tab) {
        try {
            if (tab.sellButton !== true) return null;
            const assistant = bulkSellAssistant();
            if (!assistant?.isReady() || !assistant.hasSellableItem(this._config, tab.id)) return null;
        } catch (error) {
            console.error('[CustomTabs] Bulk sell check failed:', error);
            return null;
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'toolasha-ct-sell-btn';
        button.textContent = 'Bulk sell';
        button.title = 'Open Bulk Sell with this tab picked. Nothing is sold until you start it there';
        button.draggable = false;
        button.addEventListener('click', (event) => {
            // The header's own click opens and closes the tab
            event.stopPropagation();
            const result = bulkSellAssistant()?.openForTab(tab.id);
            if (result && !result.ok && result.message) {
                button.textContent = result.message;
                setTimeout(() => {
                    if (button.isConnected) button.textContent = 'Bulk sell';
                }, 3000);
            }
        });
        return button;
    }

    /**
     * Why the tabs in hand must not decide what is sold: they may lack a tab that keeps an item, or an item's
     * removal on another device.
     * @returns {string|null}
     */
    _sellRefusal() {
        if (this._pullsPending > 0) return 'Tabs are still syncing, try again in a moment';
        if (!this._configRead) return 'Your saved tabs could not be read, reload the page';
        return null;
    }

    /**
     * Add or drop the Bulk sell buttons when the assistant is switched on or off under a drawn panel.
     * @param {boolean} ready
     */
    _onBulkSellReady(ready) {
        if (!ready) {
            document.querySelectorAll('.toolasha-ct-sell-btn').forEach((button) => {
                button.parentElement?.classList.remove('toolasha-ct-section-header--sell');
                button.remove();
            });
            return;
        }
        if (!this._isActive || !this._isConfigForCurrentCharacter()) return;
        if (this._isDragging()) {
            this._relayoutAfterDrag = true;
            return;
        }
        this._removeInjectedEls();
        this._applyLayout();
    }

    /**
     * Inject a single section header + show its tiles via CSS order
     * @param {HTMLElement} invContainer
     * @param {Object} tab
     * @param {number} depth
     * @param {Map} tileMap
     * @param {number} orderCounter
     * @returns {number} updated orderCounter
     */
    _injectSectionHeader(invContainer, tab, depth, tileMap, orderCounter) {
        // Create and inject the header element
        const header = document.createElement('div');
        header.className = 'toolasha-ct-section-header';
        header.dataset.tabId = tab.id;
        header.style.setProperty('--depth', depth);
        header.style.order = orderCounter++;
        if (tab.color) header.style.background = `${tab.color}60`;

        // Drag for reordering
        header.draggable = true;
        header.addEventListener('dragstart', (e) => {
            this._dragInProgress = true;
            this._dragSource = header;
            e.dataTransfer.setData('text/plain', tab.id);
            e.dataTransfer.effectAllowed = 'move';
            header.style.opacity = '0.4';
        });
        header.addEventListener('dragend', () => {
            header.style.opacity = '';
            // Use a microtask delay so any click that fires immediately after dragend
            // (before the event queue clears) is still suppressed by the flag.
            setTimeout(() => {
                this._dragInProgress = false;
                this._flushPullRelayout();
            }, 0);
        });
        header.addEventListener('dragover', (e) => {
            // A tab that fills by mark alone takes no tile
            if (this._tileDragData && !picksShown(tab)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            // Show different visual for tile drop vs tab reorder
            if (this._tileDragData) {
                header.classList.add('toolasha-ct-tile-drop-target');
            } else {
                header.classList.add('toolasha-ct-section--drag-over');
            }
        });
        header.addEventListener('dragleave', () => {
            header.classList.remove('toolasha-ct-section--drag-over', 'toolasha-ct-tile-drop-target');
        });
        header.addEventListener('drop', (e) => {
            e.preventDefault();
            header.classList.remove('toolasha-ct-section--drag-over', 'toolasha-ct-tile-drop-target');
            // Check for tile drop first
            const tileData = e.dataTransfer.getData('application/x-toolasha-tile');
            if (tileData) {
                const { hrid, sourceTabId } = JSON.parse(tileData);
                this._onTileDropOnTab(hrid, sourceTabId, tab.id);
                return;
            }
            // Otherwise handle tab reorder
            const draggedId = e.dataTransfer.getData('text/plain');
            if (draggedId && draggedId !== tab.id) this._onReorderTab(draggedId, tab.id);
        });

        const chevron = document.createElement('span');
        chevron.className = 'toolasha-ct-chevron';
        chevron.textContent = tab.open ? '▼' : '▶';
        header.appendChild(chevron);

        // Left of the name, so the edit icons that appear on hover at the right never move it
        const transmuteButton = this._transmuteButton(tab);
        if (transmuteButton) header.appendChild(transmuteButton);
        const lootButton = this._openLootButton(tab);
        if (lootButton) {
            header.classList.add('toolasha-ct-section-header--loot');
            header.appendChild(lootButton);
        }
        const booksButton = this._readBooksButton(tab);
        if (booksButton) {
            header.classList.add('toolasha-ct-section-header--books');
            header.appendChild(booksButton);
        }
        const sellButton = this._sellButton(tab);
        if (sellButton) {
            header.classList.add('toolasha-ct-section-header--sell');
            header.appendChild(sellButton);
        }

        const name = document.createElement('span');
        name.className = 'toolasha-ct-section-name';
        name.textContent = tab.name;
        header.appendChild(name);

        const rightGroup = document.createElement('span');
        rightGroup.className = 'toolasha-ct-section-right';

        // A rule names items that need not be in the bag: marked ones count while held there, picks always
        const bag = isRuleTab(tab) ? bagKeys() : null;
        const picked = picksShown(tab) ? tab.items.filter((h) => h !== LINEBREAK_HRID && !tab.markKeys?.has(h)) : [];
        const pickedSet = new Set(picked);
        const markedHeld = [...(tab.markKeys ?? [])].filter((key) => {
            if (pickedSet.has(getBaseHrid(key))) return false;
            const held = resolveStoredHrid(key, (other) => bag.has(other));
            const share = this._shares?.get(held);
            return bag.has(held) && (!share || share.units.has(tab.id));
        });
        const configuredItemCount = picked.length + markedHeld.length;
        const marksOnly = Boolean(bag) && !picksShown(tab);
        if (marksOnly ? !tab.waiting : configuredItemCount > 0) {
            const countBadge = document.createElement('span');
            countBadge.className = 'toolasha-ct-section-count';
            countBadge.textContent = `(${configuredItemCount})`;
            countBadge.title = marksOnly
                ? `${configuredItemCount} marked item${configuredItemCount === 1 ? '' : 's'} in your bag`
                : tabItemCountTooltip(configuredItemCount);
            rightGroup.appendChild(countBadge);
        }
        if (tab.missing) {
            header.classList.add('toolasha-ct-section-header--waiting');
            const waiting = document.createElement('span');
            waiting.className = 'toolasha-ct-section-count toolasha-ct-section-waiting';
            waiting.textContent = 'Waiting for marks';
            waiting.title = picksShown(tab)
                ? 'This tab also fills by mark. Marked items stay in their other tabs until the marks arrive'
                : 'This tab fills by mark. Its items stay in their other tabs until the marks arrive';
            rightGroup.appendChild(waiting);
        }

        header.appendChild(rightGroup);

        const actions = document.createElement('span');
        actions.className = 'toolasha-ct-section-actions';

        const editBtn = document.createElement('button');
        editBtn.className = 'toolasha-ct-node-btn';
        editBtn.textContent = '✏';
        editBtn.title = 'Edit tab';
        editBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._openEditor(tab.id);
        });
        actions.appendChild(editBtn);

        const addSubBtn = document.createElement('button');
        addSubBtn.className = 'toolasha-ct-node-btn';
        addSubBtn.textContent = '+';
        addSubBtn.title = 'Add subtab';
        addSubBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._onAddTab(tab.id);
        });
        actions.appendChild(addSubBtn);

        const delBtn = document.createElement('button');
        delBtn.className = 'toolasha-ct-node-btn';
        delBtn.textContent = '×';
        delBtn.title = 'Delete tab';
        delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            this._onDeleteTab(tab.id);
        });
        actions.appendChild(delBtn);

        header.appendChild(actions);
        // A walk over this tab says what it has to say on a line of the header
        for (const walk of [openLootWalk(), readBooksWalk()]) {
            const line = walk?.headerLine?.(tab.id);
            if (line) header.appendChild(line);
        }
        header.addEventListener('click', () => {
            if (this._dragInProgress) return;
            this._onToggleTabOpen(tab.id, !tab.open);
        });

        invContainer.appendChild(header);
        this._injectedEls.push(header);

        if (tab.open) {
            const hasLineBreaks = tab.items.includes(LINEBREAK_HRID);
            const sectionTiles = [];

            if (hasLineBreaks) {
                // Inline assignment: preserve user-specified positions and line breaks.
                // Price-sort is intentionally skipped when line breaks are present, since
                // the user has explicitly arranged their items.
                let lbIndex = 0;
                for (const hrid of tab.items) {
                    if (hrid === LINEBREAK_HRID) {
                        const lb = document.createElement('div');
                        lb.className = 'toolasha-ct-linebreak';
                        lb.dataset.tabId = tab.id;
                        lb.dataset.lbIndex = String(lbIndex++);
                        lb.style.order = String(orderCounter++);
                        invContainer.appendChild(lb);
                        this._injectedEls.push(lb);
                    } else {
                        this._allClaimedHrids?.add(hrid);
                        for (const tile of this._claimForTab(tab, hrid, tileMap)) {
                            this._placeTile(tile, orderCounter++, tab.id);
                            sectionTiles.push(tile);
                        }
                    }
                }
            } else {
                // Collect all tiles, then sort by price and assign orders
                for (const hrid of tab.items) {
                    this._allClaimedHrids?.add(hrid);
                    for (const tile of this._claimForTab(tab, hrid, tileMap)) sectionTiles.push(tile);
                }
            }

            // Warn when items are owned but missing from the DOM (collapsed game category).
            // Do NOT warn when the items simply aren't in the inventory.
            const realItems = tab.items.filter((h) => h !== LINEBREAK_HRID);
            if (realItems.length > 0 && sectionTiles.length === 0) {
                const ownedHrids = new Set(
                    (dataManager.getInventory() || [])
                        .filter((i) => i.itemLocationHrid === '/item_locations/inventory')
                        .map((i) => {
                            const base = i.itemHrid;
                            const lvl = i.enhancementLevel || 0;
                            return lvl > 0 ? `${base}+${lvl}` : base;
                        })
                );
                const anyOwned = realItems.some((hrid) => {
                    // Skip items already claimed by a higher tab — not a DOM issue
                    if (this._allClaimedHrids?.has(hrid)) return false;
                    if (ownedHrids.has(hrid)) return true;
                    // Base hrid matches any owned enhanced variant, except in a rule tab, whose key is one level
                    if (!isMarkKey(tab, hrid) && !/\+\d+$/.test(hrid)) {
                        for (const owned of ownedHrids) {
                            if (owned.startsWith(hrid + '+')) return true;
                        }
                    }
                    return false;
                });
                if (anyOwned) {
                    const warn = document.createElement('span');
                    warn.textContent = '⚠';
                    warn.title =
                        'Items are hidden — expand the relevant categories in the Inventory tab to show them here.';
                    warn.style.cssText = 'color:#ff3333;margin-left:4px;cursor:default;font-size:13px;flex-shrink:0;';
                    const actionsEl = header.querySelector('.toolasha-ct-section-actions');
                    if (actionsEl) header.insertBefore(warn, actionsEl);
                    else header.appendChild(warn);
                }
            }

            // Sum totals across all tiles in this section
            this._addHeaderTotal({ host: rightGroup, tiles: sectionTiles });

            // For sections without line breaks, sort tiles by price and assign orders now
            if (!hasLineBreaks) {
                orderCounter = this._assignTileOrders(sectionTiles, orderCounter, tab.id);
            }

            // Recurse into children
            if (tab.children.length > 0) {
                orderCounter = this._injectAccordionHeaders(
                    invContainer,
                    tab.children,
                    depth + 1,
                    tileMap,
                    orderCounter
                );
            }
        } else {
            // Collapsed — leave this tab's own items in tileMap so that any
            // sibling/parent open tab sharing those items can still display them.
            // Unorganized bucket already filters assigned items via getAssignedItemSet,
            // so we don't need to delete them here to keep them out of unorganized.
            // Children are still hidden (parent is closed), so remove them.

            // Show rolled-up value on the collapsed header (own items + all descendants)
            // Must be read BEFORE claiming tiles so they are still in the map.
            this._addHeaderTotal({ host: rightGroup, tiles: this._rollup(tab, tileMap), rollup: true });

            // Consume own items so lower tabs cannot claim them (topmost-tab-wins priority)
            const plan = tabClaimPlan(tab, config.getSetting('inventoryTabs_topTabPriority'));
            if (plan.own) {
                for (const hrid of tab.items) {
                    if (hrid !== LINEBREAK_HRID) {
                        this._claimForTab(tab, hrid, tileMap);
                        this._allClaimedHrids?.add(hrid);
                    }
                }
            }

            if (plan.descendants) this._removeTilesFromMapForChildren(tab.children, tileMap);
        }

        return orderCounter;
    }

    /**
     * Remove tiles from the tileMap for all descendant tabs (used when a parent is collapsed)
     * @param {Array} tabs
     * @param {Map} tileMap
     */
    _removeTilesFromMapForChildren(tabs, tileMap) {
        for (const tab of tabs) {
            // Closed with its parent, whatever its own state: nothing is drawn for it
            for (const hrid of tab.items) this._claimForTab({ ...tab, open: false }, hrid, tileMap);
            if (tab.children.length > 0) this._removeTilesFromMapForChildren(tab.children, tileMap);
        }
    }

    /**
     * Keep the alchemy picks current for the tabs that sort by them, and ask for the values some need.
     * @param {HTMLElement|null} invContainer
     * @private
     */
    _refreshAlchemyPicks(invContainer) {
        if (!anyAlchemySorted(this._config?.tabs)) return;
        const redraw = () => {
            if (this._isActive) this._applyLayout();
        };
        // A finger's hover sticks after the tap, so only a mouse holds the order still
        const isHeld = () =>
            (!hasCoarsePointer() && Boolean(invContainer?.matches(':hover'))) || Boolean(this._isDragging());
        this._watchGridLeave(invContainer, redraw);
        this._alchemyPicks.refresh(isHeld, redraw);
        this._alchemyPicks.requestValues(redraw);
    }

    /**
     * A ranking held under a resting mouse is laid out as soon as the mouse leaves the grid.
     * @param {HTMLElement} invContainer
     * @param {Function} redraw
     * @private
     */
    _watchGridLeave(invContainer, redraw) {
        if (!invContainer || this._leaveBound === invContainer) return;
        this._unbindGridLeave?.();
        const left = () => {
            if (this._alchemyPicks.takeOwed()) redraw();
        };
        invContainer.addEventListener('mouseleave', left);
        this._leaveBound = invContainer;
        this._unbindGridLeave = () => {
            invContainer.removeEventListener('mouseleave', left);
            this._leaveBound = null;
            this._unbindGridLeave = null;
        };
    }

    /**
     * One section's tiles in the order it shows them: by ask/bid value when the inventory sorts, then, for a tab
     * sorted by alchemy profit, the alchemy order (which keeps that order for ties and for what it cannot rank).
     * @param {HTMLElement[]} tiles - In claim order; not changed
     * @param {string|null} valueKey - The dataset key of the live value sort
     * @param {boolean} byAlchemy
     * @returns {HTMLElement[]}
     * @private
     */
    _orderSection(tiles, valueKey, byAlchemy) {
        const ordered = [...tiles];
        if (valueKey) {
            const worth = (tile) => parseFloat(this._valued(tile).dataset[valueKey]) || 0;
            ordered.sort((a, b) => worth(b) - worth(a));
        }
        return byAlchemy ? this._alchemyPicks.order(ordered, (tile) => this._getHridFromTile(tile)) : ordered;
    }

    /**
     * Mark tiles as visible and assign sequential CSS order values,
     * sorting by ask/bid value if inventory sort is active.
     * @param {HTMLElement[]} tiles
     * @param {number} startOrder
     * @param {string} [tabId] - Tab ID to stamp on tiles (empty string for unorganized)
     * @returns {number} next available order counter
     */
    _assignTileOrders(tiles, startOrder, tabId) {
        if (tiles.length === 0) return startOrder;

        const mode = inventorySort.currentMode;
        const valueKey = mode && mode !== 'none' ? mode + 'Value' : null;
        const byAlchemy = ordersByAlchemy(this._config, tabId);
        if (valueKey || byAlchemy) {
            const claimed = new Map(tiles.map((tile, i) => [tile, i]));
            tiles.splice(0, tiles.length, ...this._orderSection(tiles, valueKey, byAlchemy));
            this._sortedGroups.push({ tiles: [...tiles], claimed, valueKey, byAlchemy });
        }

        for (const tile of tiles) {
            this._placeTile(tile, startOrder++, tabId);
        }
        return startOrder;
    }

    /**
     * Make a tile draggable and attach drag/drop event handlers.
     * Uses a WeakSet to prevent duplicate listeners (immune to layout resets).
     * @param {HTMLElement} tile
     */
    _setupTileDrag(tile) {
        if (!tile.draggable) tile.draggable = true;
        if (this._dragBoundTiles.has(tile)) return;
        this._dragBoundTiles.add(tile);

        tile.addEventListener('dragstart', (e) => {
            const hrid = this._getHridFromTile(tile);
            if (!hrid) return;
            const sourceTabId = tile.dataset.toolashaTabId || '';
            // A tile held by a mark is not dragged: the mark says where it is
            if (isMarkTile(this._config, sourceTabId, hrid)) {
                e.preventDefault();
                return;
            }
            const payload = JSON.stringify({ hrid, sourceTabId });
            e.dataTransfer.setData('application/x-toolasha-tile', payload);
            e.dataTransfer.effectAllowed = 'move';
            tile.classList.add('toolasha-ct-tile-dragging');
            this._refusedReorder = false;
            this._tileDragData = { hrid, sourceTabId };
            this._dragSource = tile;
        });

        tile.addEventListener('dragend', (e) => {
            // A drop elsewhere (another tab) reports 'move'; released on its own tab reports 'none'
            if (this._refusedReorder && e.dataTransfer?.dropEffect !== 'move') {
                showToast('This tab is sorted by alchemy profit, so its items cannot be moved within it.');
            }
            this._refusedReorder = false;
            tile.classList.remove('toolasha-ct-tile-dragging');
            this._tileDragData = null;
            this._flushPullRelayout();
            // Clean up all drop indicators
            if (this._invContainer) {
                for (const el of this._invContainer.querySelectorAll(
                    '.toolasha-ct-drop-before, .toolasha-ct-drop-after, .toolasha-ct-tile-drop-target'
                )) {
                    el.classList.remove(
                        'toolasha-ct-drop-before',
                        'toolasha-ct-drop-after',
                        'toolasha-ct-tile-drop-target'
                    );
                }
            }
        });

        // Within-tab reorder: dragover on tiles
        tile.addEventListener('dragover', (e) => {
            if (!this._tileDragData) return;
            const targetTabId = tile.dataset.toolashaTabId || '';
            // Only allow reorder within the same tab (and not unorganized)
            if (!targetTabId || targetTabId !== this._tileDragData.sourceTabId) return;
            // Not accepted: the cursor shows it cannot be dropped, and the drag's end says why
            if (ordersByAlchemy(this._config, targetTabId)) {
                e.dataTransfer.dropEffect = 'none';
                // Back over itself is a drag being put down, not a move to explain
                this._refusedReorder = tile !== this._dragSource;
                return;
            }
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            // Determine left/right insertion based on cursor position
            const rect = tile.getBoundingClientRect();
            const midX = rect.left + rect.width / 2;
            if (e.clientX < midX) {
                tile.classList.add('toolasha-ct-drop-before');
                tile.classList.remove('toolasha-ct-drop-after');
            } else {
                tile.classList.add('toolasha-ct-drop-after');
                tile.classList.remove('toolasha-ct-drop-before');
            }
        });

        tile.addEventListener('dragleave', () => {
            tile.classList.remove('toolasha-ct-drop-before', 'toolasha-ct-drop-after');
        });

        tile.addEventListener('drop', (e) => {
            e.preventDefault();
            tile.classList.remove('toolasha-ct-drop-before', 'toolasha-ct-drop-after');
            const raw = e.dataTransfer.getData('application/x-toolasha-tile');
            if (!raw) return;
            const { hrid: draggedHrid, sourceTabId } = JSON.parse(raw);
            const targetTabId = tile.dataset.toolashaTabId || '';
            if (!targetTabId || targetTabId !== sourceTabId) return;
            // Compute target index in items array from tile order position
            const targetHrid = this._getHridFromTile(tile);
            if (!targetHrid || targetHrid === draggedHrid) return;
            const rect = tile.getBoundingClientRect();
            const insertAfter = e.clientX >= rect.left + rect.width / 2;
            this._onTileReorder(targetTabId, draggedHrid, targetHrid, insertAfter);
        });
    }

    // -----------------------------------------------------------------------
    // Unorganized bucket
    // -----------------------------------------------------------------------

    /**
     * The tiles that belong in the Unorganized bucket — everything left in the
     * tile map that no tab has claimed — grouped by key, each physical tile
     * counted at most once.
     *
     * A tile is registered in the map under both its base hrid and its enhanced
     * `hrid+level` key (see {@link _buildTileMap}), so an unassigned enhanced item
     * is reachable through two keys. Without the `seenTiles` guard it is collected
     * twice: the "Unorganized (N)" header over-counts it and the tile is placed
     * twice. Base keys are inserted before their enhanced keys, so a deduped tile
     * stays grouped with its base item. Ported from upstream Celasha/Toolasha#627.
     *
     * @param {Map<string, HTMLElement[]>} tileMap - tiles not placed in any tab
     * @returns {Array<{hrid: string, tiles: HTMLElement[]}>} deduped unorganized entries
     */
    _collectUnassignedTileEntries(tileMap) {
        const assignedSet = getAssignedItemSet(resolveRuleTabs(this._config, null, true));
        // Set by the layout pass
        const untaken = [...(this._shares ?? [])].filter(([, share]) => share.real === '').map(([key]) => key);
        const marked = new Set([...(this._markedKeys ?? [])].filter((key) => !untaken.includes(key)));
        const remainingEntries = [];
        const seenTiles = new Set();
        for (const [hrid, tiles] of tileMap) {
            if (/\+\d+$/.test(hrid)) {
                // Enhanced key still present means no tab claimed it; skip only if
                // the exact enhanced hrid is assigned to a tab.
                if (assignedSet.has(hrid) || marked.has(hrid)) continue;
                const fresh = tiles.filter((tile) => !seenTiles.has(tile));
                if (fresh.length > 0) {
                    for (const tile of fresh) seenTiles.add(tile);
                    remainingEntries.push({ hrid, tiles: fresh });
                }
            } else {
                // Base key: skip if the base hrid is assigned; otherwise keep only
                // the tiles whose specific enhancement level is not assigned.
                if (assignedSet.has(hrid)) continue;
                const unassignedTiles = tiles.filter((tile) => {
                    if (seenTiles.has(tile)) return false;
                    const enhEl = tile.querySelector('[class*="Item_enhancementLevel"]');
                    const level = enhEl ? parseInt(enhEl.textContent.trim().replace('+', ''), 10) : 0;
                    const tileHrid = level > 0 ? `${hrid}+${level}` : hrid;
                    return !assignedSet.has(tileHrid) && !marked.has(tileHrid);
                });
                if (unassignedTiles.length > 0) {
                    for (const tile of unassignedTiles) seenTiles.add(tile);
                    remainingEntries.push({ hrid, tiles: unassignedTiles });
                }
            }
        }
        return remainingEntries;
    }

    /**
     * Put the Unorganized entries in category order, then item order, as the game lists them.
     * @param {Array<{hrid: string, tiles: HTMLElement[]}>} entries - Sorted in place
     * @returns {Array<{hrid: string, tiles: HTMLElement[]}>} The same array
     */
    _sortUnorganized(entries) {
        const initData = dataManager.getInitClientData();
        const itemDetailMap = initData?.itemDetailMap || {};
        const categoryDetailMap = initData?.itemCategoryDetailMap || {};
        return entries.sort((a, b) => {
            const baseA = a.hrid.replace(/\+\d+$/, '');
            const baseB = b.hrid.replace(/\+\d+$/, '');
            const detA = itemDetailMap[baseA];
            const detB = itemDetailMap[baseB];
            const catSortA = categoryDetailMap[detA?.categoryHrid]?.sortIndex ?? 9999;
            const catSortB = categoryDetailMap[detB?.categoryHrid]?.sortIndex ?? 9999;
            if (catSortA !== catSortB) return catSortA - catSortB;
            const itemSortA = detA?.sortIndex ?? 9999;
            const itemSortB = detB?.sortIndex ?? 9999;
            return itemSortA - itemSortB;
        });
    }

    /**
     * Inject the unorganized bucket header and show unassigned tiles
     * @param {HTMLElement} invContainer
     * @param {Map} tileMap - remaining tiles not placed in any tab
     * @param {number} orderCounter
     * @returns {number} updated orderCounter
     */
    _injectUnorganized(invContainer, tileMap, orderCounter) {
        const remainingEntries = this._collectUnassignedTileEntries(tileMap);
        if (remainingEntries.length === 0) return orderCounter;

        const totalTiles = remainingEntries.reduce((sum, e) => sum + e.tiles.length, 0);

        const headerEl = document.createElement('div');
        headerEl.className = 'toolasha-ct-unorg-header';
        headerEl.innerHTML = `<span>${this._unorgOpen ? '▼' : '▶'}</span> <span>Unorganized (${totalTiles})</span>`;
        this._addHeaderTotal({
            host: headerEl,
            tiles: remainingEntries.flatMap(({ tiles }) => tiles),
            alignRight: true,
        });
        headerEl.style.order = orderCounter++;
        headerEl.addEventListener('click', () => {
            this._unorgOpen = !this._unorgOpen;
            headerEl.querySelector('span').textContent = this._unorgOpen ? '▼' : '▶';
            this._applyLayout();
        });
        // Drop target: remove item from its tab (return to unorganized)
        headerEl.addEventListener('dragover', (e) => {
            if (!this._tileDragData || !this._tileDragData.sourceTabId) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            headerEl.classList.add('toolasha-ct-tile-drop-target');
        });
        headerEl.addEventListener('dragleave', () => {
            headerEl.classList.remove('toolasha-ct-tile-drop-target');
        });
        headerEl.addEventListener('drop', (e) => {
            e.preventDefault();
            headerEl.classList.remove('toolasha-ct-tile-drop-target');
            const raw = e.dataTransfer.getData('application/x-toolasha-tile');
            if (!raw) return;
            const { hrid, sourceTabId } = JSON.parse(raw);
            this._onTileDropOnUnorganized(hrid, sourceTabId);
        });
        invContainer.appendChild(headerEl);
        this._injectedEls.push(headerEl);

        if (this._unorgOpen) {
            const unorgTiles = this._sortUnorganized(remainingEntries).flatMap(({ tiles }) => tiles);
            orderCounter = this._assignTileOrders(unorgTiles, orderCounter, '');
        }

        return orderCounter;
    }

    // -----------------------------------------------------------------------
    // Tile drag & drop action handlers
    // -----------------------------------------------------------------------

    /**
     * Handle a tile dropped onto a tab header (add or move item to that tab)
     * @param {string} hrid
     * @param {string} sourceTabId - empty string if from unorganized
     * @param {string} targetTabId
     */
    async _onTileDropOnTab(hrid, sourceTabId, targetTabId) {
        this._refusedReorder = false; // Dropped somewhere that takes it: nothing to explain
        if (sourceTabId === targetTabId || isMarkTile(this._config, sourceTabId, hrid)) return;
        if (isRuleAt(this._config, targetTabId)) return;
        let newConfig;
        if (!sourceTabId) {
            // From unorganized → add to target tab
            newConfig = addItem(this._config, targetTabId, hrid);
        } else {
            // From another tab → move
            newConfig = moveItem(this._config, sourceTabId, targetTabId, hrid);
        }
        this._config = newConfig;
        this._removeInjectedEls();
        this._applyLayout();
        this._save().catch((error) => {
            console.error('[CustomTabs] Failed to persist tile drop on tab:', error);
        });
    }

    /**
     * Handle a tile dropped onto the unorganized header (remove from tab)
     * @param {string} hrid
     * @param {string} sourceTabId
     */
    async _onTileDropOnUnorganized(hrid, sourceTabId) {
        this._refusedReorder = false;
        if (!sourceTabId || isMarkTile(this._config, sourceTabId, hrid)) return;
        const newConfig = removeItem(this._config, sourceTabId, hrid);
        this._config = newConfig;
        this._removeInjectedEls();
        this._applyLayout();
        this._save().catch((error) => {
            console.error('[CustomTabs] Failed to persist tile drop on unorganized:', error);
        });
    }

    /**
     * Handle a tile reordered within its tab via drag & drop
     * @param {string} tabId
     * @param {string} draggedHrid
     * @param {string} targetHrid
     * @param {boolean} insertAfter - true to insert after target, false for before
     */
    async _onTileReorder(tabId, draggedHrid, targetHrid, insertAfter) {
        if (draggedHrid === targetHrid || isRuleAt(this._config, tabId) || ordersByAlchemy(this._config, tabId)) return;
        const result = findTab(this._config, tabId);
        if (!result) return;
        const items = result.tab.items;
        // A tile names a belt by its current hrid; the tab may hold it under the old one (never rewritten)
        const stored = (hrid) => resolveStoredHrid(hrid, (key) => items.includes(key));
        // Find indices (skip LINEBREAK_HRID for matching, but preserve them in array)
        const fromIndex = items.indexOf(stored(draggedHrid));
        const targetIndex = items.indexOf(stored(targetHrid));
        if (fromIndex === targetIndex) return;
        if (fromIndex === -1 || targetIndex === -1) return;
        // Calculate destination: after removing source, where does target land?
        let toIndex = targetIndex;
        if (insertAfter) toIndex++;
        // If dragging forward, adjust for removal shift
        if (fromIndex < toIndex) toIndex--;
        const newConfig = reorderItem(this._config, tabId, fromIndex, toIndex);
        this._config = newConfig;
        this._removeInjectedEls();
        this._applyLayout();
        this._save().catch((error) => {
            console.error('[CustomTabs] Failed to persist tile reorder:', error);
        });
    }

    // -----------------------------------------------------------------------
    // Tab editor modal
    // -----------------------------------------------------------------------

    _openEditor(tabId) {
        this._editorTabId = tabId;
        this._deleteConfirmId = null;
        this._expandedSearchHrids = new Set();
        const result = findTab(this._config, tabId);
        if (!result) return;
        const tab = result.tab;
        // The character whose tab this editor edits; a delete for anyone else's config is refused
        const editorCharId = this._configCharId;

        const overlay = document.createElement('div');
        overlay.className = 'toolasha-ct-modal-overlay';
        let mousedownOnOverlay = false;
        overlay.addEventListener('mousedown', (e) => {
            mousedownOnOverlay = e.target === overlay;
        });
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay && mousedownOnOverlay) {
                overlay.remove();
                this._removeInjectedEls();
                this._applyLayout();
            }
        });

        const modal = document.createElement('div');
        modal.className = 'toolasha-ct-modal';

        modal.innerHTML = `
            <div class="toolasha-ct-modal-body">
                <h3>Edit Tab</h3>
                <label>Name</label>
                <input type="text" class="toolasha-ct-editor-name" >

                <label>Color</label>
                <div class="toolasha-ct-swatches"></div>

                <div class="toolasha-ct-fill-row"></div>

                <label class="toolasha-ct-transmute-opt"><input type="checkbox" class="toolasha-ct-transmute-cb"${tab.transmuteButton === true ? ' checked' : ''}> Show a Queue alchemy button (best action per item)</label>
                <label class="toolasha-ct-transmute-opt toolasha-ct-alchsort-opt" style="margin-left:22px${tab.transmuteButton === true ? '' : ';display:none'}"><input type="checkbox" class="toolasha-ct-alchsort-cb"${tab.alchemySort === true ? ' checked' : ''}> Sort this tab by that profit, best first, real buyers ahead</label>
                <label class="toolasha-ct-transmute-opt"><input type="checkbox" class="toolasha-ct-loot-cb"${tab.openLootButton === true ? ' checked' : ''}> Show an Open loot button</label>
                <label class="toolasha-ct-transmute-opt"><input type="checkbox" class="toolasha-ct-books-cb"${tab.readBooksButton === true ? ' checked' : ''}> Show a Read books button</label>
                <label class="toolasha-ct-transmute-opt"><input type="checkbox" class="toolasha-ct-sell-cb"${tab.sellButton === true ? ' checked' : ''}> Show a Bulk sell button</label>

                <div class="toolasha-ct-editor-picks">
                <label>Add Category <span class="toolasha-ct-addall-label"><input type="checkbox" class="toolasha-ct-addall-cb"${config.getSetting('inventoryTabs_categoryAddAll') ? ' checked' : ''}> All items</span></label>
                <div class="toolasha-ct-categories"></div>

                <label>From Loadout</label>
                <div class="toolasha-ct-loadouts"></div>

                <label>Items</label>
                <div class="toolasha-ct-search-row">
                    <input type="search" class="toolasha-ct-editor-search" placeholder="Search items to add...">
                    <select class="toolasha-ct-cat-filter toolasha-select">
                        <option value="">All</option>
                    </select>
                </div>
                <div class="toolasha-ct-search-results"></div>
                <div class="toolasha-ct-assigned-list"></div>
                <div style="margin-top:6px;">
                    <button class="toolasha-ct-add-linebreak-btn">+ Line Break</button>
                </div>
                </div>
            </div>

            <div class="toolasha-ct-modal-footer">
                <button class="toolasha-ct-delete-btn">Delete Tab</button>
                <button class="toolasha-ct-clear-btn">Clear All</button>
                <button class="toolasha-ct-close-btn">Close</button>
            </div>
        `;

        overlay.appendChild(modal);
        markToolashaSurface(overlay, 'modal');
        document.body.appendChild(overlay);

        const nameInput = modal.querySelector('.toolasha-ct-editor-name');
        // As a property, not markup: a name may hold quotes
        nameInput.value = tab.name ?? '';
        nameInput.focus();
        nameInput.addEventListener('change', () => {
            this._config = renameTab(this._config, tabId, nameInput.value.trim() || 'Untitled');
            this._save();
        });

        modal.querySelector('.toolasha-ct-transmute-cb').addEventListener('change', (event) => {
            this._config = setTabTransmuteButton(this._config, tabId, event.target.checked);
            modal.querySelector('.toolasha-ct-alchsort-opt').style.display = event.target.checked ? '' : 'none';
            this._save();
            this._applyLayout();
        });

        modal.querySelector('.toolasha-ct-alchsort-cb').addEventListener('change', (event) => {
            this._config = setTabAlchemySort(this._config, tabId, event.target.checked);
            this._save();
            this._applyLayout();
        });

        modal.querySelector('.toolasha-ct-loot-cb').addEventListener('change', (event) => {
            this._config = setTabOpenLootButton(this._config, tabId, event.target.checked);
            this._save();
            this._applyLayout();
        });

        modal.querySelector('.toolasha-ct-books-cb').addEventListener('change', (event) => {
            this._config = setTabReadBooksButton(this._config, tabId, event.target.checked);
            this._save();
            this._applyLayout();
        });

        modal.querySelector('.toolasha-ct-sell-cb').addEventListener('change', (event) => {
            this._config = setTabSellButton(this._config, tabId, event.target.checked);
            this._save();
            this._applyLayout();
        });

        const swatchContainer = modal.querySelector('.toolasha-ct-swatches');
        const isPreset = (color) => color === null || COLOR_PRESETS.includes(color);

        const applyColor = (color) => {
            this._config = setTabColor(this._config, tabId, color);
            this._save();
            this._applyLayout();
        };

        const updateActiveStates = (activeColor) => {
            swatchContainer.querySelectorAll('.toolasha-ct-swatch').forEach((s) => {
                s.classList.toggle('toolasha-ct-swatch--active', s.dataset.color === (activeColor ?? '__null__'));
            });
            colorPicker.classList.toggle('toolasha-ct-color-picker--active', !!activeColor && !isPreset(activeColor));
        };

        // Preset swatches (null = clear)
        for (const color of [null, ...COLOR_PRESETS]) {
            const sw = document.createElement('span');
            sw.className = 'toolasha-ct-swatch';
            sw.dataset.color = color ?? '__null__';
            sw.style.background = color || '#555';
            if (!color) {
                sw.textContent = '×';
                sw.style.textAlign = 'center';
                sw.style.lineHeight = '18px';
                sw.style.fontSize = '12px';
            }
            sw.addEventListener('click', () => {
                applyColor(color);
                colorPicker.value = color || '#555555';
                hexInput.value = color || '';
                updateActiveStates(color);
            });
            swatchContainer.appendChild(sw);
        }

        // Divider
        const divider = document.createElement('span');
        divider.className = 'toolasha-ct-swatch-divider';
        swatchContainer.appendChild(divider);

        // Native color picker
        const colorPicker = document.createElement('input');
        colorPicker.type = 'color';
        colorPicker.className = 'toolasha-ct-color-picker';
        colorPicker.title = 'Custom color';
        colorPicker.value = tab.color && tab.color.startsWith('#') ? tab.color : '#888888';
        colorPicker.addEventListener('input', () => {
            const hex = colorPicker.value;
            hexInput.value = hex;
            applyColor(hex);
            updateActiveStates(hex);
        });
        swatchContainer.appendChild(colorPicker);

        // Hex text input
        const hexInput = document.createElement('input');
        hexInput.type = 'text';
        hexInput.className = 'toolasha-ct-hex-input';
        hexInput.placeholder = '#rrggbb';
        hexInput.maxLength = 7;
        hexInput.value = tab.color || '';
        hexInput.addEventListener('input', () => {
            const val = hexInput.value.trim();
            if (/^#[0-9a-fA-F]{6}$/.test(val)) {
                colorPicker.value = val;
                applyColor(val);
                updateActiveStates(val);
            }
        });
        swatchContainer.appendChild(hexInput);

        // Set initial active state
        updateActiveStates(tab.color);

        this._renderCategoryButtons(modal.querySelector('.toolasha-ct-categories'), tabId);

        const addAllCb = modal.querySelector('.toolasha-ct-addall-cb');
        addAllCb.addEventListener('change', () => {
            config.setSetting('inventoryTabs_categoryAddAll', addAllCb.checked);
            this._renderCategoryButtons(modal.querySelector('.toolasha-ct-categories'), tabId);
        });

        this._renderLoadoutButtons(modal.querySelector('.toolasha-ct-loadouts'), tabId);
        this._populateCategoryFilter(modal.querySelector('.toolasha-ct-cat-filter'));

        const searchInput = modal.querySelector('.toolasha-ct-editor-search');
        const catFilter = modal.querySelector('.toolasha-ct-cat-filter');
        const resultsDiv = modal.querySelector('.toolasha-ct-search-results');
        let searchTimeout = null;
        const doSearch = () => {
            clearTimeout(searchTimeout);
            searchTimeout = setTimeout(() => {
                this._renderSearchResults(resultsDiv, searchInput.value.trim(), tabId, catFilter.value);
            }, 150);
        };
        searchInput.addEventListener('input', doSearch);
        catFilter.addEventListener('change', doSearch);

        this._renderAssignedItems(modal.querySelector('.toolasha-ct-assigned-list'), tabId);
        this._renderFill(modal, tabId);

        modal.querySelector('.toolasha-ct-add-linebreak-btn').addEventListener('click', () => {
            this._config = addLineBreak(this._config, tabId);
            this._save();
            this._renderAssignedItems(modal.querySelector('.toolasha-ct-assigned-list'), tabId);
            if (this._isActive) this._applyLayout();
        });

        const deleteBtn = modal.querySelector('.toolasha-ct-delete-btn');
        deleteBtn.addEventListener('click', () => {
            if (this._configCharId !== editorCharId || !this._isConfigForCurrentCharacter()) {
                console.warn('[CustomTabs] Refusing a delete from an editor opened for another character');
                overlay.remove();
                return;
            }
            if (this._deleteConfirmId === tabId) {
                this._config = removeTab(this._config, tabId);
                this._save();
                overlay.remove();
                this._removeInjectedEls();
                this._applyLayout();
            } else {
                this._deleteConfirmId = tabId;
                deleteBtn.textContent = 'Confirm Delete?';
                deleteBtn.style.background = '#a03030';
            }
        });

        let clearConfirm = false;
        const clearBtn = modal.querySelector('.toolasha-ct-clear-btn');
        clearBtn.addEventListener('click', () => {
            if (clearConfirm) {
                const currentTab = findTab(this._config, tabId)?.tab;
                if (currentTab) {
                    for (const hrid of [...currentTab.items]) {
                        this._config = removeItem(this._config, tabId, hrid);
                    }
                    this._save();
                    this._renderCategoryButtons(modal.querySelector('.toolasha-ct-categories'), tabId);
                    this._renderAssignedItems(modal.querySelector('.toolasha-ct-assigned-list'), tabId);
                    if (this._isActive) this._applyLayout();
                }
                clearBtn.textContent = 'Clear All';
                clearBtn.style.background = '';
                clearConfirm = false;
            } else {
                clearConfirm = true;
                clearBtn.textContent = 'Confirm Clear?';
                clearBtn.style.background = '#6a3a00';
            }
        });

        modal.querySelector('.toolasha-ct-close-btn').addEventListener('click', () => {
            overlay.remove();
            this._removeInjectedEls();
            this._applyLayout();
        });
    }

    /**
     * The editor's "Fill with" line and the boxes it opens, offered while rules are supplied or the tab has a mark: one for the player's
     * picks and one for each mark. With no mark ticked the tab is its picks, so that box ticks itself again. A tab
     * of marks alone has no list to edit, so the item controls go away; the picked items stay stored.
     * @param {HTMLElement} modal
     * @param {string} tabId
     */
    _renderFill(modal, tabId) {
        const tabNow = () => findTab(this._config, tabId)?.tab;
        const showPicks = () => {
            const display = picksShown(tabNow()) ? '' : 'none';
            modal.querySelector('.toolasha-ct-editor-picks').style.display = display;
            modal.querySelector('.toolasha-ct-clear-btn').style.display = display;
            // A marked tab takes no loadout
            const loadouts = modal.querySelector('.toolasha-ct-loadouts');
            const hidden = isRuleTab(tabNow()) ? 'none' : '';
            loadouts.style.display = hidden;
            loadouts.previousElementSibling.style.display = hidden;
        };
        showPicks();
        const tab = tabNow();
        const supplied = [...(liveRules()?.values() ?? [])];
        if (!tab || (!supplied.length && !isRuleTab(tab))) return;

        const bound = () => Object.keys(tabNow()?.loadoutBindings ?? {}).length > 0;
        const group = document.createElement('div');
        group.className = 'toolasha-ct-fill';
        group.setAttribute('role', 'group');
        group.setAttribute('aria-label', 'Fill with');
        group.hidden = true;
        const option = (value, text) => {
            const label = document.createElement('label');
            label.className = 'toolasha-ct-fill-opt';
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.value = value;
            const words = document.createElement('span');
            // The label and glyph come from another script: text only
            words.textContent = text;
            label.append(box, words);
            group.appendChild(label);
        };
        option('', 'Items I pick');
        for (const rule of supplied) option(rule.id, `${rule.glyph ? `${rule.glyph} ` : ''}${rule.label}`);
        for (const id of marksOf(tab)) {
            if (supplied.some((rule) => rule.id === id)) continue;
            // Its label comes with the marks, so until then the id is read as words
            const words = (id === LOADOUT_RULE_ID ? 'in loadouts' : id).replace(/-+/g, ' ').trim();
            option(id, `${words.charAt(0).toUpperCase()}${words.slice(1)} (no marks yet)`);
        }
        const [picksBox, ...markBoxes] = group.querySelectorAll('input');
        const line = this._createFillDropdown(group);

        const note = document.createElement('div');
        note.className = 'toolasha-ct-fill-note';
        const refused = 'A tab with loadouts can only fill by In loadouts.';
        const showState = () => {
            const marks = marksOf(tabNow());
            picksBox.checked = picksShown(tabNow());
            for (const box of markBoxes) {
                box.checked = marks.includes(box.value);
                box.disabled = !box.checked && bound() && box.value !== LOADOUT_RULE_ID;
            }
            line.setText(
                [picksBox, ...markBoxes]
                    .filter((box) => box.checked)
                    .map((box) => box.parentElement.textContent)
                    .join(', ')
            );
            if (!marks.length) note.textContent = bound() ? refused : '';
            else if (picksShown(tabNow()) && bound()) {
                note.textContent =
                    'Items I pick holds whole stacks. Untick it to keep only the copies your loadouts use.';
            } else if (picksShown(tabNow())) {
                note.textContent =
                    'Marked items stay while they are marked: removing your pick of one does not take it out.';
            } else {
                note.textContent =
                    'Items with a ticked mark fill the tab by themselves. Your own picks are kept: tick Items I pick to get them back.';
            }
        };
        showState();

        group.addEventListener('change', ({ target }) => {
            // Only the pressed box, on the fill as it is now: a sync may have changed it since the boxes were drawn
            const held = marksOf(tabNow());
            const others = held.filter((id) => id !== target.value);
            const wanted = target === picksBox ? held : target.checked ? [...others, target.value] : others;
            // Stored in the order of the boxes; a mark without one keeps its place after them
            const boxed = markBoxes.map((box) => box.value);
            const marks = [...boxed.filter((id) => wanted.includes(id)), ...wanted.filter((id) => !boxed.includes(id))];
            const picks = target === picksBox ? target.checked : picksShown(tabNow());
            const before = this._config;
            this._config = setTabFill(this._config, tabId, marks, picks);
            if (marksOf(tabNow()).length !== marks.length) {
                showState();
                note.textContent = refused;
                line.place();
                return;
            }
            // Nothing to change: a tab of picks alone stays one
            if (marks.length || marksOf(findTab(before, tabId)?.tab).length) this._save();
            showState();
            showPicks();
            this._renderAssignedItems(modal.querySelector('.toolasha-ct-assigned-list'), tabId);
            this._applyLayout();
            // The editor is centered: what the tick showed or hid has moved the line
            line.place();
        });
        const label = document.createElement('label');
        label.textContent = 'Fill with';
        modal.querySelector('.toolasha-ct-fill-row').append(label, line.button, group, note);
    }

    /**
     * The one line that opens a list of boxes over the editor. The list stays beside its button in the editor, so
     * Tab reaches it next and it goes with the editor; document listeners exist only while it is open.
     * @param {HTMLElement} list - Hidden until the line is pressed
     * @returns {{button: HTMLButtonElement, setText: (text: string) => void, place: () => void}}
     */
    _createFillDropdown(list) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'toolasha-ct-fill-line';
        button.setAttribute('aria-expanded', 'false');
        const words = document.createElement('span');
        words.className = 'toolasha-ct-fill-line-text';
        const arrow = document.createElement('span');
        arrow.textContent = '\u25be';
        arrow.setAttribute('aria-hidden', 'true');
        button.append(words, arrow);

        const place = () => {
            if (list.hidden) return;
            const scrolled = list.scrollTop;
            list.style.maxHeight = '';
            const rect = button.getBoundingClientRect();
            const height = list.offsetHeight;
            const below = window.innerHeight - rect.bottom - 8;
            const above = rect.top - 8;
            const upward = height > below && above > below;
            const room = Math.max(0, upward ? above : below);
            list.style.left = `${rect.left}px`;
            list.style.width = `${rect.width}px`;
            list.style.maxHeight = `${room}px`;
            list.style.top = `${upward ? rect.top - 4 - Math.min(height, room) : rect.bottom + 4}px`;
            list.scrollTop = scrolled;
        };
        const within = (node) => button.contains(node) || list.contains(node);
        // A tick shows and hides parts of the editor, which is centered: kept at its height while the list is open, so
        // the boxes stay under the pointer for the next press
        let held = null;
        const hold = () => {
            held = button.closest('.toolasha-ct-modal');
            if (held) held.style.height = getComputedStyle(held).height;
        };
        const release = () => {
            if (held && list.hidden) held.style.height = '';
        };
        // Not before the press that closed the list has reached what it was on
        const releaseLater = () => setTimeout(release, 0);
        const onPress = (e) => {
            // The editor may have gone without the list being closed
            if (button.isConnected && within(e.target)) return;
            document.addEventListener('pointerup', releaseLater, { capture: true, once: true });
            document.addEventListener('pointercancel', releaseLater, { capture: true, once: true });
            close();
        };
        const onKeydown = (e) => {
            if (!button.isConnected) return close();
            if (e.key !== 'Escape') return;
            // Spent on the list: nothing behind it closes too
            e.preventDefault();
            e.stopPropagation();
            if (list.contains(document.activeElement)) button.focus();
            close();
            release();
        };
        const onMove = (e) => {
            if (!button.isConnected) close();
            else if (!list.contains(e.target)) place();
        };
        const onFocusOut = (e) => {
            if (list.hidden || !e.relatedTarget || within(e.relatedTarget)) return;
            close();
            release();
        };
        const close = () => {
            list.hidden = true;
            button.setAttribute('aria-expanded', 'false');
            document.removeEventListener('pointerdown', onPress, true);
            document.removeEventListener('keydown', onKeydown, true);
            document.removeEventListener('scroll', onMove, true);
            window.removeEventListener('resize', onMove);
        };
        button.addEventListener('click', () => {
            if (!list.hidden) {
                close();
                release();
                return;
            }
            hold();
            list.hidden = false;
            button.setAttribute('aria-expanded', 'true');
            place();
            document.addEventListener('pointerdown', onPress, true);
            document.addEventListener('keydown', onKeydown, true);
            document.addEventListener('scroll', onMove, true);
            window.addEventListener('resize', onMove);
        });
        button.addEventListener('focusout', onFocusOut);
        list.addEventListener('focusout', onFocusOut);

        const setText = (text) => {
            words.textContent = text;
            button.title = text;
            button.setAttribute('aria-label', `Fill with: ${text}`);
        };
        return { button, setText, place };
    }

    _renderSearchResults(container, query, tabId, categoryFilter) {
        container.innerHTML = '';
        if ((!query || query.length < 2) && !categoryFilter) return;

        const initData = dataManager.getInitClientData();
        if (!initData?.itemDetailMap) return;

        const lowerQuery = query ? query.toLowerCase() : '';
        const currentTab = findTab(this._config, tabId)?.tab;
        // A belt the tab holds under its old name counts as held under the name the game lists now
        const currentItems = withBeltAliases(currentTab?.items || []);
        // Build map: baseHrid → Set<enhancementLevel> from current inventory
        const levelMap = new Map();
        for (const item of dataManager.getInventory() || []) {
            if (item.itemLocationHrid === '/item_locations/inventory') {
                if (!levelMap.has(item.itemHrid)) levelMap.set(item.itemHrid, new Set());
                levelMap.get(item.itemHrid).add(item.enhancementLevel || 0);
            }
        }

        let count = 0;

        for (const [hrid, details] of Object.entries(initData.itemDetailMap)) {
            if (count >= 30) break;
            if (!details.name) continue;
            if (currentItems.has(hrid)) continue;
            if (categoryFilter && details.categoryHrid !== categoryFilter) continue;
            if (lowerQuery && !details.name.toLowerCase().includes(lowerQuery)) continue;

            const iconId = hrid.replace('/items/', '');
            const spriteUrl = getSpriteBaseUrl();
            const iconHref = spriteUrl ? `${spriteUrl}#${iconId}` : `#${iconId}`;

            const ownedLevels = levelMap.get(hrid);
            const maxLevel = details.equipmentDetail ? 20 : 0;
            const isExpandable = maxLevel > 0;
            const isExpanded = this._expandedSearchHrids?.has(hrid);

            if (isExpandable) {
                if (isExpanded) {
                    // Collapse header row
                    const headerRow = document.createElement('div');
                    headerRow.className = 'toolasha-ct-search-result toolasha-ct-search-group-header';
                    headerRow.innerHTML = `<svg viewBox="0 0 32 32"><use href="${iconHref}"></use></svg><span>${this._escHtml(details.name)}</span><span class="toolasha-ct-expand-btn">▲</span>`;
                    headerRow.addEventListener('click', () => {
                        this._expandedSearchHrids.delete(hrid);
                        this._renderSearchResults(container, query, tabId, categoryFilter);
                    });
                    container.appendChild(headerRow);

                    // "Add all levels" shortcut row
                    const addAllRow = document.createElement('div');
                    addAllRow.className = 'toolasha-ct-search-result toolasha-ct-search-level-row';
                    addAllRow.innerHTML = `<span style="color:#7dcea0;font-size:12px;padding-left:4px;">+ Add all levels (+0–+${maxLevel})</span>`;
                    addAllRow.addEventListener('click', () => {
                        for (let level = 0; level <= maxLevel; level++) {
                            const levelHrid = level === 0 ? hrid : `${hrid}+${level}`;
                            if (!currentItems.has(levelHrid)) {
                                this._config = addItem(this._config, tabId, levelHrid);
                            }
                        }
                        this._save();
                        this._renderSearchResults(container, query, tabId, categoryFilter);
                        this._renderAssignedItems(
                            container.parentElement.querySelector('.toolasha-ct-assigned-list'),
                            tabId
                        );
                        if (this._isActive) this._applyLayout();
                    });
                    container.appendChild(addAllRow);

                    // All levels 0–maxLevel; mark owned with a dot
                    for (let level = 0; level <= maxLevel; level++) {
                        const levelHrid = level === 0 ? hrid : `${hrid}+${level}`;
                        if (currentItems.has(levelHrid)) continue;

                        const owned = ownedLevels?.has(level);
                        const levelRow = document.createElement('div');
                        levelRow.className = 'toolasha-ct-search-result toolasha-ct-search-level-row';
                        const displayName = level === 0 ? details.name : `${details.name} +${level}`;
                        const ownedDot = owned
                            ? `<span style="color:#7dcea0;margin-left:4px;" title="In inventory">●</span>`
                            : '';
                        levelRow.innerHTML = `<svg viewBox="0 0 32 32"><use href="${iconHref}"></use></svg><span>${this._escHtml(displayName)}</span>${ownedDot}`;
                        levelRow.addEventListener('click', () => {
                            this._config = addItem(this._config, tabId, levelHrid);
                            this._save();
                            this._renderSearchResults(container, query, tabId, categoryFilter);
                            this._renderAssignedItems(
                                container.parentElement.querySelector('.toolasha-ct-assigned-list'),
                                tabId
                            );
                            if (this._isActive) this._applyLayout();
                        });
                        container.appendChild(levelRow);
                    }
                } else {
                    // Collapsed group row — clicking name adds base item, ▶ expands to show levels
                    const ownedBadges = ownedLevels
                        ? [...ownedLevels]
                              .sort((a, b) => a - b)
                              .map((l) => `+${l}`)
                              .join(' ')
                        : '';

                    const row = document.createElement('div');
                    row.className = 'toolasha-ct-search-result toolasha-ct-search-group-header';
                    row.innerHTML = `<svg viewBox="0 0 32 32"><use href="${iconHref}"></use></svg><span>${this._escHtml(details.name)}</span>${ownedBadges ? `<span class="toolasha-ct-level-badges">${this._escHtml(ownedBadges)}</span>` : ''}<span class="toolasha-ct-expand-btn">▶</span>`;
                    // Clicking the expand button expands the group
                    row.querySelector('.toolasha-ct-expand-btn').addEventListener('click', (e) => {
                        e.stopPropagation();
                        if (!this._expandedSearchHrids) this._expandedSearchHrids = new Set();
                        this._expandedSearchHrids.add(hrid);
                        this._renderSearchResults(container, query, tabId, categoryFilter);
                    });
                    // Clicking the item name/icon adds the base (unenhanced) item
                    row.addEventListener('click', () => {
                        this._config = addItem(this._config, tabId, hrid);
                        this._save();
                        this._renderSearchResults(container, query, tabId, categoryFilter);
                        this._renderAssignedItems(
                            container.parentElement.querySelector('.toolasha-ct-assigned-list'),
                            tabId
                        );
                        if (this._isActive) this._applyLayout();
                    });
                    container.appendChild(row);
                }
            } else {
                // Flat row — no enhanced variants in inventory
                const row = document.createElement('div');
                row.className = 'toolasha-ct-search-result';
                row.innerHTML = `<svg viewBox="0 0 32 32"><use href="${iconHref}"></use></svg><span>${this._escHtml(details.name)}</span>`;
                row.addEventListener('click', () => {
                    this._config = addItem(this._config, tabId, hrid);
                    this._save();
                    row.remove();
                    this._renderAssignedItems(
                        container.parentElement.querySelector('.toolasha-ct-assigned-list'),
                        tabId
                    );
                    if (this._isActive) this._applyLayout();
                });
                container.appendChild(row);
            }

            count++;
        }

        if (count === 0) {
            container.innerHTML = '<div style="color:#666;padding:6px;font-size:12px;">No matching items found</div>';
        }
    }

    _renderAssignedItems(container, tabId) {
        const scrollParent = container.closest('.toolasha-ct-modal-body');
        const scrollPos = scrollParent?.scrollTop ?? 0;

        container.innerHTML = '';
        const tab = findTab(this._config, tabId)?.tab;
        if (!tab || tab.items.length === 0) {
            container.innerHTML = '<div style="color:#555;font-size:12px;padding:4px;">No items assigned</div>';
            if (scrollParent) scrollParent.scrollTop = scrollPos;
            return;
        }

        // Each row names its entry by hrid (a line break by which line break it is), and every button asks where that
        // entry is now: the tab can change under an open editor (a sync pull, a loadout sync) without a redraw, and the
        // index the row was drawn at then names another item, which × removed and the arrows moved
        let dragFrom = null;
        let lineBreaks = 0;

        tab.items.forEach((hrid, index) => {
            const entry = { hrid, lineBreak: hrid === LINEBREAK_HRID ? lineBreaks++ : -1 };
            /** Where this row's entry is in the tab now, -1 when it is gone */
            const at = () => this._assignedEntryIndex(tabId, entry);
            /** The entry is gone or the tab is: draw the list as it stands rather than act on another item */
            const redraw = () => this._renderAssignedItems(container, tabId);
            const row = document.createElement('div');
            row.className = 'toolasha-ct-assigned-item';
            row.draggable = true;

            const handle = document.createElement('span');
            handle.className = 'toolasha-ct-drag-handle';
            handle.textContent = '⠿';
            row.appendChild(handle);

            if (hrid === LINEBREAK_HRID) {
                const label = document.createElement('span');
                label.textContent = '─── Line Break ───';
                label.style.cssText = 'color:#555;font-style:italic;font-size:11px;flex:1;text-align:center;';
                row.appendChild(label);
            } else {
                const enhanceMatch = hrid.match(/\+(\d+)$/);
                const baseHrid = enhanceMatch ? hrid.slice(0, hrid.length - enhanceMatch[0].length) : hrid;
                const level = enhanceMatch ? parseInt(enhanceMatch[1], 10) : 0;
                const details = dataManager.getItemDetails(baseHrid);
                const baseName = details?.name || baseHrid;
                const name = level > 0 ? `${baseName} +${level}` : baseName;
                const iconId = baseHrid.replace('/items/', '');
                const spriteUrl = getSpriteBaseUrl();
                const iconHref = spriteUrl ? `${spriteUrl}#${iconId}` : `#${iconId}`;

                const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
                icon.setAttribute('viewBox', '0 0 32 32');
                icon.innerHTML = `<use href="${iconHref}"></use>`;
                row.appendChild(icon);

                const label = document.createElement('span');
                label.textContent = name;
                row.appendChild(label);
            }

            row.addEventListener('dragstart', (e) => {
                dragFrom = entry;
                e.dataTransfer.effectAllowed = 'move';
                row.style.opacity = '0.4';
            });
            row.addEventListener('dragend', () => {
                row.style.opacity = '';
                container
                    .querySelectorAll('.toolasha-ct-drag-over')
                    .forEach((el) => el.classList.remove('toolasha-ct-drag-over'));
            });
            row.addEventListener('dragover', (e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                container
                    .querySelectorAll('.toolasha-ct-drag-over')
                    .forEach((el) => el.classList.remove('toolasha-ct-drag-over'));
                row.classList.add('toolasha-ct-drag-over');
            });
            row.addEventListener('dragleave', () => {
                row.classList.remove('toolasha-ct-drag-over');
            });
            row.addEventListener('drop', (e) => {
                e.preventDefault();
                row.classList.remove('toolasha-ct-drag-over');
                const from = dragFrom ? this._assignedEntryIndex(tabId, dragFrom) : -1;
                const to = at();
                if (dragFrom && dragFrom !== entry && (from === -1 || to === -1)) redraw();
                else if (dragFrom && from !== to) {
                    this._config = reorderItem(this._config, tabId, from, to);
                    this._save();
                    this._renderAssignedItems(container, tabId);
                    if (this._isActive) this._applyLayout();
                }
                dragFrom = null;
            });

            const toTopBtn = document.createElement('button');
            toTopBtn.className = 'toolasha-ct-node-btn';
            toTopBtn.textContent = '⇈';
            toTopBtn.title = 'Move to top';
            toTopBtn.style.marginLeft = '0';
            if (index === 0) {
                toTopBtn.style.visibility = 'hidden';
            } else {
                toTopBtn.addEventListener('click', () => {
                    const from = at();
                    if (from === -1) return redraw();
                    this._config = reorderItem(this._config, tabId, from, 0);
                    this._save();
                    this._renderAssignedItems(container, tabId);
                    if (this._isActive) this._applyLayout();
                });
            }
            row.appendChild(toTopBtn);

            const toBottomBtn = document.createElement('button');
            toBottomBtn.className = 'toolasha-ct-node-btn';
            toBottomBtn.textContent = '⇊';
            toBottomBtn.title = 'Move to bottom';
            toBottomBtn.style.marginLeft = '0';
            if (index >= tab.items.length - 1) {
                toBottomBtn.style.visibility = 'hidden';
            } else {
                toBottomBtn.addEventListener('click', () => {
                    const from = at();
                    if (from === -1) return redraw();
                    // The tab's length now, not when the list was drawn
                    this._config = reorderItem(this._config, tabId, from, Number.MAX_SAFE_INTEGER);
                    this._save();
                    this._renderAssignedItems(container, tabId);
                    if (this._isActive) this._applyLayout();
                });
            }
            row.appendChild(toBottomBtn);

            const removeBtn = document.createElement('button');
            removeBtn.className = 'toolasha-ct-node-btn';
            removeBtn.textContent = '×';
            removeBtn.title = 'Remove';
            removeBtn.addEventListener('click', () => {
                // Bindings stay as they are: a binding is the loadout as last synced, and an item
                // missing from it reads as newly added to the loadout, which puts it back
                const where = at();
                if (where === -1) return redraw();
                this._config = removeItemAtIndex(this._config, tabId, where);
                this._save();
                this._renderAssignedItems(container, tabId);
                if (this._isActive) this._applyLayout();
            });
            row.appendChild(removeBtn);
            container.appendChild(row);
        });

        if (scrollParent) scrollParent.scrollTop = scrollPos;
    }

    /**
     * Where an editor row's entry sits in the tab now.
     * @param {string} tabId
     * @param {{hrid: string, lineBreak: number}} entry - The row's hrid; for a line break, which one (0 for the first)
     * @returns {number} Its index in the tab's items, -1 when the tab or the entry is gone
     */
    _assignedEntryIndex(tabId, entry) {
        const items = findTab(this._config, tabId)?.tab?.items;
        if (!Array.isArray(items)) return -1;
        if (entry.hrid !== LINEBREAK_HRID) return items.indexOf(entry.hrid);
        let seen = 0;
        for (let i = 0; i < items.length; i++) {
            if (items[i] !== LINEBREAK_HRID) continue;
            if (seen === entry.lineBreak) return i;
            seen++;
        }
        return -1;
    }

    // -----------------------------------------------------------------------
    // Category helpers
    // -----------------------------------------------------------------------

    _getCategories() {
        const initData = dataManager.getInitClientData();
        if (!initData?.itemCategoryDetailMap) return [];
        const categories = [];
        for (const [hrid, detail] of Object.entries(initData.itemCategoryDetailMap)) {
            if (detail?.name) categories.push({ hrid, name: detail.name, sortIndex: detail.sortIndex ?? 9999 });
        }
        return categories.sort((a, b) => a.sortIndex - b.sortIndex);
    }

    _getItemsInCategory(categoryHrid) {
        const initData = dataManager.getInitClientData();
        if (!initData?.itemDetailMap) return [];
        const addAllItems = config.getSettingValue('inventoryTabs_categoryAddAll');
        const ownedHrids = addAllItems ? null : this._getOwnedItemHrids();
        const items = [];
        for (const [hrid, details] of Object.entries(initData.itemDetailMap)) {
            if (details.categoryHrid === categoryHrid) {
                if (!ownedHrids || ownedHrids.has(hrid)) items.push({ hrid, sortIndex: details.sortIndex ?? 9999 });
            }
        }
        items.sort((a, b) => a.sortIndex - b.sortIndex);
        return items.map((item) => item.hrid);
    }

    _getOwnedItemHrids() {
        const inventory = dataManager.getInventory() || [];
        const set = new Set();
        for (const item of inventory) {
            if (item.itemLocationHrid === '/item_locations/inventory') {
                set.add(item.itemHrid);
                if (item.enhancementLevel > 0) {
                    set.add(`${item.itemHrid}+${item.enhancementLevel}`);
                }
            }
        }
        return set;
    }

    _renderCategoryButtons(container, tabId) {
        container.innerHTML = '';
        const categories = this._getCategories();
        const currentTab = findTab(this._config, tabId)?.tab;
        // A belt the tab holds under its old name counts as held under the name the game lists now
        const currentItems = withBeltAliases(currentTab?.items || []);

        for (const cat of categories) {
            const catItems = this._getItemsInCategory(cat.hrid);
            if (catItems.length === 0) continue;

            const allAlreadyAdded = catItems.every((hrid) => currentItems.has(hrid));
            const btn = document.createElement('button');
            btn.className = 'toolasha-ct-cat-btn' + (allAlreadyAdded ? ' toolasha-ct-cat-btn--added' : '');
            btn.textContent = cat.name;
            btn.title = allAlreadyAdded
                ? `Click to remove ${catItems.length} items from ${cat.name}`
                : `Add ${catItems.length} items from ${cat.name}`;

            if (allAlreadyAdded) {
                btn.addEventListener('click', () => {
                    for (const hrid of catItems) {
                        if (currentItems.has(hrid)) {
                            this._config = removeItem(this._config, tabId, hrid);
                            currentItems.delete(hrid);
                        }
                    }
                    this._save();
                    this._renderCategoryButtons(container, tabId);
                    const modal = container.closest('.toolasha-ct-modal');
                    if (modal) this._renderAssignedItems(modal.querySelector('.toolasha-ct-assigned-list'), tabId);
                    if (this._isActive) this._applyLayout();
                });
            } else {
                btn.addEventListener('click', () => {
                    for (const hrid of catItems) {
                        if (!currentItems.has(hrid)) {
                            this._config = addItem(this._config, tabId, hrid);
                            currentItems.add(hrid);
                        }
                    }
                    this._save();
                    this._renderCategoryButtons(container, tabId);
                    const modal = container.closest('.toolasha-ct-modal');
                    if (modal) this._renderAssignedItems(modal.querySelector('.toolasha-ct-assigned-list'), tabId);
                    if (this._isActive) this._applyLayout();
                });
            }
            container.appendChild(btn);
        }
    }

    /**
     * Check if any changed items have a higher enhancement level than what's in bindings.
     * Runs on every items_updated tick but only does cheap Set lookups for the changed items.
     * @param {Object} data - The items_updated event data
     */
    _checkBindingEnhancements(data) {
        // Reads `dataManager.characterItems` — the CURRENT character's inventory —
        // and rewrites bindings in `_config`. Across a switch that is one
        // character's equipment levels written into another's tabs, so it waits
        // for the reload rather than running against a mismatched pair.
        if (!this._isConfigForCurrentCharacter()) return;

        const changedItems = data?.endCharacterItems;
        if (!changedItems || changedItems.length === 0) return;

        // Build set of bound base HRIDs and their current enhancement levels
        if (!this._boundBaseHrids) this._rebuildBoundBaseHrids();
        if (this._boundBaseHrids.size === 0) return;

        // Collect unique base HRIDs from the changed items that match bindings
        const relevantBases = new Set();
        for (const item of changedItems) {
            if (!item.itemHrid) continue;
            if (this._boundBaseHrids.has(item.itemHrid)) {
                relevantBases.add(item.itemHrid);
            }
        }
        if (relevantBases.size === 0) return;

        const inventory = dataManager.characterItems || [];
        let anyChanged = false;
        const loadoutSnapshot = getLoadoutSnapshot();
        const snapshots = loadoutSnapshot.snapshots || {};

        for (const baseHrid of relevantBases) {
            // Cache may have been invalidated by a prior iteration's snapshot update
            if (!this._boundBaseHrids) break;
            const boundEntries = this._boundBaseHrids.get(baseHrid);
            if (!boundEntries) continue;

            // Find highest enhancement level of this item in current inventory (computed once per base)
            // Equipped copies don't reliably carry a count field the way stacked
            // inventory items do — requiring count > 0 dropped them, so enhancing
            // the worn copy synced bindings (and the snapshot's stored level) to a
            // lower duplicate in the bag instead. Skip only an explicit zero (a
            // consumed stack), matching highestOwnedEnhancements in loadout-snapshot.
            let highestOwned = -1;
            for (const item of inventory) {
                if (item.itemHrid === baseHrid && item.count !== 0) {
                    const level = item.enhancementLevel || 0;
                    if (level > highestOwned) highestOwned = level;
                }
            }

            // If player owns none, skip (don't remove — they might just be mid-trade)
            if (highestOwned < 0) continue;

            // Process each loadout binding independently — exact-mode loadouts stay
            // frozen, highest-mode loadouts update to the highest owned level.
            for (const entry of boundEntries) {
                const { loadoutName, tabId } = entry;
                const currentLevel = entry.level;
                // The loadout this tab's binding means: by its recorded id, so a renamed loadout is not read as the
                // one that took its name; by name only for a binding with no usable id
                const tab = findTab(this._config, tabId)?.tab;
                const snap =
                    snapshotForBinding(snapshots, tab, loadoutName) ||
                    sameNamedHolding(snapshots, loadoutName, baseHrid);
                if (!snap || snap.useExactEnhancement) continue;
                if (highestOwned === currentLevel) continue;

                const oldHrid = currentLevel > 0 ? `${baseHrid}+${currentLevel}` : baseHrid;
                const newHrid = highestOwned > 0 ? `${baseHrid}+${highestOwned}` : baseHrid;

                this._walkAndSwapBinding(oldHrid, newHrid, loadoutName, tabId);
                anyChanged = true;

                // Update cached level for this specific binding (cache may have been
                // nulled by the snapshot update listener below).
                entry.level = highestOwned;
            }

            // Sync snapshot equipment levels — updateEnhancementLevel skips exact-mode
            // snapshots internally, so it only touches highest-mode ones.
            loadoutSnapshot.updateEnhancementLevel(baseHrid, highestOwned);
        }

        if (anyChanged) {
            this._save();
            if (this._isActive) this._applyLayout();
        }
    }

    /**
     * Build a Map of baseHrid → [{tabId, loadoutName, level}] across all bindings, one entry per
     * tab's binding (two tabs may bind one name to different loadouts). Per-binding granularity lets
     * us update each independently based on its own snapshot's useExactEnhancement flag. Cached and invalidated when
     * bindings change.
     */
    _rebuildBoundBaseHrids() {
        this._boundBaseHrids = new Map(); // baseHrid → [{tabId, loadoutName, level}]
        const walk = (tabs) => {
            for (const tab of tabs) {
                if (tab.loadoutBindings) {
                    for (const [loadoutName, items] of Object.entries(tab.loadoutBindings)) {
                        for (const hrid of items) {
                            const base = getBaseHrid(hrid);
                            const plusIdx = hrid.lastIndexOf('+');
                            const level =
                                plusIdx !== -1 && /^\d+$/.test(hrid.substring(plusIdx + 1))
                                    ? parseInt(hrid.substring(plusIdx + 1), 10)
                                    : 0;
                            if (!this._boundBaseHrids.has(base)) {
                                this._boundBaseHrids.set(base, []);
                            }
                            const entries = this._boundBaseHrids.get(base);
                            const existing = entries.find((e) => e.tabId === tab.id && e.loadoutName === loadoutName);
                            if (!existing) entries.push({ tabId: tab.id, loadoutName, level });
                            else if (level > existing.level) existing.level = level;
                        }
                    }
                }
                if (tab.children.length > 0) walk(tab.children);
            }
        };
        walk(this._config.tabs);
    }

    /**
     * Swap an old HRID for a new one in loadout bindings across all tabs.
     * @param {string} oldHrid
     * @param {string} newHrid
     * @param {string|null} restrictToLoadoutName - When set, only swap inside
     *   bindings for this loadout. tab.items is swapped only if no other
     *   loadout on the same tab still references oldHrid.
     * @param {string|null} [restrictToTabId] - When set, only this tab's binding is swapped: the caller
     *   resolved that binding's loadout by id, which another tab's same-named binding need not share.
     */
    _walkAndSwapBinding(oldHrid, newHrid, restrictToLoadoutName = null, restrictToTabId = null) {
        const walk = (tabs) => {
            for (const tab of tabs) {
                if (tab.loadoutBindings && (!restrictToTabId || tab.id === restrictToTabId)) {
                    let swappedInLoadout = false;
                    let oldHridStillReferenced = false;
                    for (const [name, items] of Object.entries(tab.loadoutBindings)) {
                        if (restrictToLoadoutName && name !== restrictToLoadoutName) {
                            if (items.includes(oldHrid)) oldHridStillReferenced = true;
                            continue;
                        }
                        const idx = items.indexOf(oldHrid);
                        if (idx !== -1) {
                            items[idx] = newHrid;
                            swappedInLoadout = true;
                        }
                    }
                    if (swappedInLoadout && !oldHridStillReferenced) {
                        // Also swap in tab.items — mirror syncLoadoutBinding: if the tab
                        // already contains newHrid, remove the old entry instead of
                        // overwriting it, which would create a duplicate.
                        const itemIdx = tab.items.indexOf(oldHrid);
                        if (itemIdx !== -1) {
                            if (tab.items.includes(newHrid)) {
                                tab.items.splice(itemIdx, 1);
                            } else {
                                tab.items[itemIdx] = newHrid;
                                clearItemTombstone(this._config, tab.id, newHrid);
                            }
                            // The old hrid is gone from this tab: without a
                            // tombstone the item union folds it straight back
                            // in from the stored copy on the next save. Dated by the
                            // items stamp alone, as syncLoadoutBinding
                            const now = serverNow();
                            tombstoneItem(this._config, tab.id, oldHrid, now);
                            stampItems(tab, now);
                        }
                    }
                }
                if (tab.children.length > 0) walk(tab.children);
            }
        };
        walk(this._config.tabs);
    }

    /**
     * Handle loadout snapshot updates — sync bound tabs automatically.
     * Called whenever any loadout is created/updated/deleted in-game.
     */
    _onLoadoutSnapshotUpdate() {
        // Loadout snapshots are per character; syncing the arriving character's
        // loadouts into the departing character's bindings is the same
        // contamination `_save` refuses, caught one step earlier.
        if (!this._isConfigForCurrentCharacter()) return;

        // What the built-in loadout mark names may have moved with them
        this._releaseRules();

        const loadoutSnapshot = getLoadoutSnapshot();
        const snapshots = loadoutSnapshot.snapshots;
        const currentSnapshotNames = new Set(Object.values(snapshots).map((s) => s.name));
        const includeConsumables = config.getSetting('inventoryTabs_loadoutIncludeConsumables');

        let anyChanged = false;

        // Walk all tabs looking for loadoutBindings
        const walkAndSync = (tabs) => {
            for (const tab of tabs) {
                if (tab.loadoutBindings && Object.keys(tab.loadoutBindings).length > 0) {
                    // Sync each binding against current snapshot
                    for (const [loadoutName, boundItems] of Object.entries(tab.loadoutBindings)) {
                        const newItems = loadoutItemsFor(snapshots, loadoutName, boundItems, includeConsumables, tab);
                        if (!newItems) continue; // Gone (the orphan logic below cleans it up) or ambiguous

                        const result = syncLoadoutBinding(this._config, tab.id, loadoutName, newItems);
                        if (result.changed || result.bindingChanged) {
                            this._config = result.config;
                            anyChanged = true;
                        }
                    }

                    // Clean orphaned bindings (loadout deleted); one still found by its id is only renamed
                    const alive = new Set(currentSnapshotNames);
                    for (const name of Object.keys(tab.loadoutBindings)) {
                        if (snapshotForBinding(snapshots, tab, name)) alive.add(name);
                    }
                    const orphanResult = cleanOrphanedBindings(this._config, tab.id, alive);
                    if (orphanResult.changed) {
                        this._config = orphanResult.config;
                        anyChanged = true;
                    }
                }

                if (tab.children.length > 0) walkAndSync(tab.children);
            }
        };

        walkAndSync(this._config.tabs);

        if (anyChanged) {
            this._boundBaseHrids = null; // Invalidate cache
            this._save();
            if (this._isActive) this._applyLayout();
        }
    }

    _renderLoadoutButtons(container, tabId) {
        container.innerHTML = '';
        const loadoutSnapshot = getLoadoutSnapshot();
        const snapshots = loadoutSnapshot.snapshots;
        // The key is the loadout's id, which the binding records beside the name
        const entries = Object.entries(snapshots).map(([id, snapshot]) =>
            snapshot.id == null ? { ...snapshot, id } : snapshot
        );

        if (entries.length === 0) {
            const msg = document.createElement('span');
            msg.style.cssText = 'font-size:11px;color:#888;';
            msg.textContent = 'No loadout snapshots — open your loadout panel first.';
            container.appendChild(msg);
            return;
        }

        const includeConsumables = config.getSetting('inventoryTabs_loadoutIncludeConsumables');
        const currentTab = findTab(this._config, tabId)?.tab;
        // A belt the tab holds under its old name counts as held under the name the game lists now
        const currentItems = withBeltAliases(currentTab?.items || []);

        entries.sort((a, b) => a.name.localeCompare(b.name));

        for (const snapshot of entries) {
            const skillLabel = snapshot.actionTypeHrid
                ? snapshot.actionTypeHrid
                      .split('/')
                      .pop()
                      .replace(/_/g, ' ')
                      .replace(/\b\w/g, (c) => c.toUpperCase())
                : 'All Skills';

            const loadoutItems = [];
            for (const eq of snapshot.equipment || []) {
                if (!eq.itemHrid) continue;
                const hrid = eq.enhancementLevel > 0 ? `${eq.itemHrid}+${eq.enhancementLevel}` : eq.itemHrid;
                loadoutItems.push(hrid);
            }
            if (includeConsumables) {
                for (const f of snapshot.food || []) {
                    if (f.itemHrid) loadoutItems.push(f.itemHrid);
                }
                for (const d of snapshot.drinks || []) {
                    if (d.itemHrid) loadoutItems.push(d.itemHrid);
                }
            }

            const newItems = loadoutItems.filter((h) => !currentItems.has(h));
            const allAdded = newItems.length === 0 && loadoutItems.length > 0;

            const btn = document.createElement('button');
            btn.className = 'toolasha-ct-cat-btn' + (allAdded ? ' toolasha-ct-cat-btn--added' : '');
            btn.textContent = `${snapshot.name} (${skillLabel})`;
            btn.title = allAdded
                ? `All items from "${snapshot.name}" already added`
                : `Add ${newItems.length} item(s) from "${snapshot.name}"`;

            btn.addEventListener('click', () => {
                for (const hrid of newItems) {
                    this._config = addItem(this._config, tabId, hrid);
                    currentItems.add(hrid);
                }
                // Record binding so this tab auto-syncs with loadout changes
                if (loadoutItems.length > 0) {
                    this._config = addLoadoutBinding(this._config, tabId, snapshot.name, loadoutItems, snapshot.id);
                    this._boundBaseHrids = null; // Invalidate cache
                }
                this._save();
                this._renderLoadoutButtons(container, tabId);
                const modal = container.closest('.toolasha-ct-modal');
                if (modal) this._renderAssignedItems(modal.querySelector('.toolasha-ct-assigned-list'), tabId);
                if (this._isActive) this._applyLayout();
            });

            container.appendChild(btn);
        }
    }

    _populateCategoryFilter(select) {
        for (const cat of this._getCategories()) {
            const opt = document.createElement('option');
            opt.value = cat.hrid;
            opt.textContent = cat.name;
            select.appendChild(opt);
        }
    }

    // -----------------------------------------------------------------------
    // Event handlers
    // -----------------------------------------------------------------------

    _onAddTab(parentId) {
        const result = addTab(this._config, parentId, 'New Tab');
        this._config = result.config;
        this._config = setTabOpen(this._config, result.tabId, true);
        this._removeInjectedEls();
        this._applyLayout();
        this._openEditor(result.tabId);
        this._save();
    }

    _onDeleteTab(tabId) {
        this._config = removeTab(this._config, tabId);
        this._save();
        this._removeInjectedEls();
        this._applyLayout();
    }

    _onToggleTabOpen(tabId, open) {
        this._openToggles.set(tabId, (this._openToggles.get(tabId) || 0) + 1);
        this._config = setTabOpen(this._config, tabId, open);
        this._save();
        this._removeInjectedEls();
        this._applyLayout();
    }

    _onSetAllTabsOpen(open) {
        this._openAllToggles++;
        this._config = setAllTabsOpen(this._config, open);
        this._removeInjectedEls();
        this._applyLayout();
        this._save().catch((error) => {
            console.error('[CustomTabs] Failed to persist expand/collapse all:', error);
        });
    }

    /**
     * Delete every tab after the player confirms. The clear reaches every synced device, so the
     * confirm says so and points at Export as the only way back.
     */
    _onClearAllTabs() {
        if (!this._config?.tabs?.length) return;
        const message =
            'Delete ALL custom tabs?\n\n' +
            'This also clears them on your other synced devices and cannot be undone. ' +
            'To keep a copy, cancel and use Export first.';
        if (!confirm(message)) return;
        this._config = clearAllTabs(this._config);
        this._removeInjectedEls();
        this._applyLayout();
        this._save().catch((error) => {
            console.error('[CustomTabs] Failed to persist clear all tabs:', error);
        });
    }

    /**
     * Create one top-level tab per native item category (empty categories and categories that
     * already have a same-named tab are skipped), each filled through the category helper that
     * the tab editor uses. Safe to click repeatedly.
     */
    _onImportNativeCategories() {
        const categories = this._getCategories().map((cat) => ({
            name: cat.name,
            items: this._getItemsInCategory(cat.hrid),
        }));
        const { config: next, added } = importCategoryTabs(this._config, categories);
        if (!added) return;
        this._config = next;
        this._removeInjectedEls();
        this._applyLayout();
        this._save().catch((error) => {
            console.error('[CustomTabs] Failed to persist imported native categories:', error);
        });
    }

    _onReorderTab(draggedId, targetId) {
        const dragResult = findTab(this._config, draggedId);
        const targetResult = findTab(this._config, targetId);
        if (!dragResult || !targetResult) return;

        const dragParent = dragResult.parent;
        const targetParent = targetResult.parent;
        if (dragParent !== targetParent) return;

        const arr = dragParent ? dragParent.children : this._config.tabs;
        const targetIndex = arr.findIndex((t) => t.id === targetId);
        this._config = moveTab(this._config, draggedId, targetIndex);
        this._save();
        this._removeInjectedEls();
        this._applyLayout();
    }

    // -----------------------------------------------------------------------
    // Persistence
    // -----------------------------------------------------------------------

    /**
     * Persist the config — under the character it was loaded for, or not at all.
     *
     * `saveConfig` folds what it is given into whatever is already stored under
     * that key, so writing the wrong character's config here does not merely
     * overwrite: it unions the departed character's tabs into the arriving
     * character's list, and a tombstone the departed character wrote can delete
     * a same-id tab the arriving one still has (an import made before imports
     * re-id'd every tab left two characters sharing ids). Refusing is safe — the edit is lost, the tabs
     * are not — and the reload that follows a switch brings the right config in.
     * @returns {Promise<boolean|undefined>}
     */
    async _save() {
        if (!this._isConfigForCurrentCharacter()) {
            console.warn(
                `[CustomTabs] Refusing to save: tabs in hand belong to ${this._configCharId}, current character is ${dataManager.getCurrentCharacterId()}`
            );
            return;
        }
        const ask = ++this._saveAsks;
        this._unwritten = true;
        const written = await saveConfig(this._configCharId, this._config);
        if (written === true && ask === this._saveAsks) this._unwritten = false;
        return written;
    }

    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------

    // -----------------------------------------------------------------------
    // Item action menu: "Add to Tab" button
    // -----------------------------------------------------------------------

    /**
     * Inject an "Add to Tab" dropdown into the game's item action menu.
     * @param {HTMLElement} actionMenu
     */
    _injectAddToTabButton(actionMenu) {
        if (actionMenu.querySelector('.toolasha-ct-add-to-tab')) return;
        if (!Array.isArray(this._config?.tabs)) return;

        // A panel lives in <body>, so it outlasts the native menu React removed under it
        document.querySelectorAll('.toolasha-ct-add-to-tab-panel').forEach((el) => {
            if (!el._ctOwner?.isConnected) el.remove();
        });

        // Resolve item HRID and enhancement level from the action menu DOM. The menu
        // shows the item's own tile, so its icon sprite resolves the identity locale
        // independently; the translated Item_name text is only the fallback. Scoped to
        // the item container so an unrelated icon in the menu can't be mistaken for it.
        const itemContainer = actionMenu.querySelector('[class*="Item_itemContainer"]');
        const nameEl = actionMenu.querySelector('[class*="Item_name"]');
        const hrid =
            itemHridFromIcon(itemContainer, dataManager.getInitClientData()?.itemDetailMap) ||
            (nameEl ? this._nameToHrid(nameEl.textContent.trim()) : null);
        if (!hrid) return;

        const enhEl = actionMenu.querySelector('[class*="Item_enhancementLevel"]');
        const enhLevel = enhEl ? parseInt(enhEl.textContent.trim().replace('+', ''), 10) : 0;
        const itemHrid = !isNaN(enhLevel) && enhLevel > 0 ? `${hrid}+${enhLevel}` : hrid;

        // Build wrapper in the same style as marketplace shortcuts
        const wrapper = document.createElement('div');
        wrapper.className = 'toolasha-ct-add-to-tab';
        wrapper.style.cssText = 'position: relative; width: 100%;';

        const toggle = document.createElement('button');
        const existingBtn = actionMenu.querySelector('button');
        if (existingBtn) toggle.className = existingBtn.className;
        toggle.style.cssText = 'display: flex; justify-content: space-between; align-items: center; width: 100%;';

        const label = document.createElement('span');
        label.style.cssText = 'flex: 1; text-align: center;';
        label.textContent = 'Add to Tab';
        const chevron = document.createElement('span');
        chevron.style.cssText = 'font-size: 0.65em; transition: transform 0.15s; display: inline-block;';
        chevron.textContent = '▼';
        toggle.appendChild(label);
        toggle.appendChild(chevron);

        // The game's action menu is a short, overflow-clipped box, so a panel nested in it cuts the
        // tab list off. Portal the panel to <body> and position it from the toggle's rect, the way
        // the marketplace dropdown does (marketplace-shortcuts.js).
        const panel = document.createElement('div');
        panel.className = 'toolasha-ct-add-to-tab-panel';
        panel._ctOwner = wrapper;
        panel.style.cssText = `
            display: none;
            position: fixed;
            z-index: ${config.Z_POPUP};
            flex-direction: column;
            background: ${GAME_COLORS.background};
            border: 1px solid ${GAME_COLORS.frame};
            border-radius: var(--radius-sm, 0.25rem);
            overflow-x: hidden;
            overflow-y: auto;
            box-shadow: ${GAME_COLORS.frameGlow};
            padding: 4px;
            gap: 3px;
            box-sizing: border-box;
        `;

        const closeNativeMenu = () => {
            document.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'Escape',
                    code: 'Escape',
                    keyCode: 27,
                    which: 27,
                    bubbles: true,
                    cancelable: true,
                })
            );
        };

        const styleRow = (btn, extra = '') => {
            btn.style.cssText = `
                display: block;
                width: 100%;
                padding: 6px 12px;
                border: none;
                border-radius: 4px;
                cursor: pointer;
                font-size: 0.85rem;
                font-weight: 600;
                text-align: left;
                transition: opacity 0.15s;
                ${extra}
            `;
            btn.addEventListener('mouseenter', () => {
                btn.style.opacity = '0.8';
            });
            btn.addEventListener('mouseleave', () => {
                btn.style.opacity = '1';
            });
        };

        // Every tab (depth-first) plus a trailing "+ New Tab". Re-rendered after each toggle so the
        // checkmarks follow the item's membership and one visit can add it to several tabs.
        const renderRows = () => {
            panel.innerHTML = '';
            for (const { tab, depth } of this._flattenTabs(this._config.tabs)) {
                if (!picksShown(tab)) continue;
                // Held under either belt name; removeItem takes off whichever the tab stores
                const alreadyAdded = tab.items.includes(resolveStoredHrid(itemHrid, (key) => tab.items.includes(key)));
                const btn = document.createElement('button');
                btn.textContent = (alreadyAdded ? '\u2713 ' : '') + '\u00a0'.repeat(depth * 2) + tab.name;
                styleRow(
                    btn,
                    `color: ${alreadyAdded ? '#ccc' : '#fff'};
                    background: ${tab.color ? tab.color + '55' : 'rgba(255,255,255,0.08)'};`
                );
                if (tab.color) btn.style.borderLeft = `3px solid ${tab.color}`;
                btn.title = alreadyAdded ? 'Remove from this tab' : 'Add to this tab';
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    this._config = alreadyAdded
                        ? removeItem(this._config, tab.id, itemHrid)
                        : addItem(this._config, tab.id, itemHrid);
                    this._save().catch((error) => {
                        console.error('[CustomTabs] Failed to persist Add to Tab change:', error);
                    });
                    if (this._isActive) {
                        this._removeInjectedEls();
                        this._applyLayout();
                    }
                    renderRows();
                });
                panel.appendChild(btn);
            }

            const newTabBtn = document.createElement('button');
            newTabBtn.textContent = '+ New Tab';
            styleRow(
                newTabBtn,
                `color: #fff; background: rgba(255,255,255,0.08);
                border-top: 1px solid rgba(255,255,255,0.15); margin-top: 2px;`
            );
            newTabBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                e.preventDefault();
                const result = addTab(this._config, null, 'New Tab');
                this._config = addItem(result.config, result.tabId, itemHrid);
                this._save().catch((error) => {
                    console.error('[CustomTabs] Failed to persist new tab from Add to Tab:', error);
                });
                if (this._isActive) {
                    this._removeInjectedEls();
                    this._applyLayout();
                }
                closePanel();
                closeNativeMenu();
                this._openEditor(result.tabId);
            });
            panel.appendChild(newTabBtn);
        };

        renderRows();

        let open = false;
        let outsideBound = false;
        let outsideTimer = null;
        let portalObserver = null;
        const outsideClick = (e) => {
            if (!wrapper.contains(e.target) && !panel.contains(e.target)) {
                closePanel();
            }
        };
        // A fixed panel does not follow its toggle: close it when the page or the menu scrolls
        // (but not for unrelated boxes the game scrolls on its own) or the window resizes
        const onScroll = (e) => {
            const t = e.target;
            if (panel.contains(t)) return;
            const pageScrolled = t === document || t === document.documentElement || t === document.body;
            if (pageScrolled || (t instanceof Node && t.contains(wrapper))) closePanel();
        };
        const onResize = () => closePanel();
        const closePanel = () => {
            open = false;
            panel.style.display = 'none';
            chevron.style.transform = '';
            if (outsideTimer !== null) {
                clearTimeout(outsideTimer);
                outsideTimer = null;
            }
            if (outsideBound) {
                document.removeEventListener('click', outsideClick);
                document.removeEventListener('scroll', onScroll, true);
                window.removeEventListener('resize', onResize);
                outsideBound = false;
            }
            portalObserver?.disconnect();
            portalObserver = null;
        };

        const positionPanel = () => {
            const GAP = 4;
            const rect = toggle.getBoundingClientRect();
            const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
            const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
            panel.style.minWidth = `${rect.width}px`;
            const width = Math.max(rect.width, panel.getBoundingClientRect().width || 0);
            panel.style.left = `${Math.max(0, Math.min(rect.left, viewportWidth - width))}px`;
            // Measured uncapped; a long tab list that fits neither side takes the roomier one and scrolls,
            // so its last rows (+ New Tab among them) stay reachable
            panel.style.maxHeight = '';
            const height = panel.getBoundingClientRect().height || 0;
            const below = viewportHeight - rect.bottom - GAP * 2;
            const above = rect.top - GAP * 2;
            let top;
            if (height <= below) {
                top = rect.bottom + GAP;
            } else if (height <= above) {
                top = rect.top - GAP - height;
            } else if (below >= above) {
                panel.style.maxHeight = `${Math.max(0, below)}px`;
                top = rect.bottom + GAP;
            } else {
                panel.style.maxHeight = `${Math.max(0, above)}px`;
                top = GAP;
            }
            panel.style.top = `${top}px`;
        };

        toggle.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            if (open) {
                closePanel();
                return;
            }
            open = true;
            panel.style.display = 'flex';
            positionPanel();
            chevron.style.transform = 'rotate(180deg)';
            if (!outsideBound && outsideTimer === null) {
                outsideTimer = setTimeout(() => {
                    outsideTimer = null;
                    if (!open || outsideBound) return;
                    document.addEventListener('click', outsideClick);
                    document.addEventListener('scroll', onScroll, true);
                    window.addEventListener('resize', onResize);
                    outsideBound = true;
                }, 0);
            }
            // React removing the native menu does not take the portaled panel along
            if (!portalObserver && document.body) {
                portalObserver = new MutationObserver(() => {
                    if (!wrapper.isConnected) {
                        closePanel();
                        panel.remove();
                    }
                });
                portalObserver.observe(document.body, { childList: true, subtree: true });
            }
        });

        wrapper.appendChild(toggle);
        // The panel lives outside the game's item menu, which closes on a touchend that reaches
        // document from outside it. Keep presses inside the panel from bubbling out, or a phone tap
        // removes the menu (and this panel) before the click lands. `click` is left alone.
        for (const type of PANEL_PRESS_EVENTS) panel.addEventListener(type, (e) => e.stopPropagation());
        markToolashaSurface(panel, 'popover');
        document.body.appendChild(panel);
        actionMenu.appendChild(wrapper);
    }

    /**
     * Flatten the tab tree depth-first into [{tab, depth}] pairs.
     * @param {Array} tabs
     * @param {number} depth
     * @returns {Array<{tab: Object, depth: number}>}
     */
    _flattenTabs(tabs, depth = 0) {
        const result = [];
        for (const tab of tabs) {
            result.push({ tab, depth });
            if (tab.children.length > 0) {
                result.push(...this._flattenTabs(tab.children, depth + 1));
            }
        }
        return result;
    }

    _escHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }
}
