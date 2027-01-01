/**
 * The player's custom inventory tabs, for another script on the page.
 *
 * Published as `Toolasha.Market.inventoryTabs`. It reads the layout and edits it through the panel's own held copy
 * and the panel's own save, so the panel redraws at once and the save merges with other tabs and devices as the
 * player's edits do.
 *
 * - Every call names the character it is about. Feature off, a layout not read back from storage, or another
 *   character: refused, `ready: false`.
 * - `apply` takes the fingerprint its operations were planned against. It first writes any save still waiting here,
 *   reads the stored layout and refuses when that is not what this page holds (another browser tab has edited it:
 *   reload the page), then checks every operation on a copy and commits all of them or none, with nothing
 *   awaited between the checks and the edit.
 * - A tab never changes parent (the sync merge pairs tabs by place, so a moved one would come back at its old one),
 *   and only an empty tab can be removed.
 * - A tab that fills by mark (`rule` in `read`) takes no item edits and is never removed.
 * - A loadout binding keeps its items: in the tab that holds the binding, an item the binding lists (at any level)
 *   cannot be added, removed or moved out. Reordering inside the tab is allowed.
 * - Only so many item removals are remembered for sync (`removalRoom` in `read`); a call that would push an older
 *   one out, or leave no room to undo itself, is refused, since a forgotten removal comes back from another device.
 * - An answer's `undo` is more operations for `apply`, planned against the new arrangement, so it is refused once
 *   tabs or their entries have changed again (a collapse alone does not void it). The stored layout is never put back
 *   wholesale: its old stamps would lose every sync.
 *
 * Known limits, which the stored read cannot see: an edit on a device not yet synced, or one another browser tab has
 * not written yet (a few seconds). Removing a tab can take such an edit with it, as the panel's own delete does. And a
 * sync brings back items this call removed when an out-of-date copy of that tab was edited afterwards: the merge
 * keeps both lists then, for these removals as for the player's.
 *
 * Answers are plain data: `{ok: true, ...}` or `{ok: false, why}`. `saved: false` on an `ok` edit means the edit is
 * held and drawn but its write failed; the panel's next save carries it (the next `apply` tries one). A page reload
 * before that save lands, or a restore that latched the key, can lose it.
 */

import config from '../../../core/config.js';
import dataManager from '../../../core/data-manager.js';
import { maxEnhancementLevel } from '../../../utils/game-maximums.js';
import { stableStringify } from '../../../utils/stable-stringify.js';
import { otherBeltHrid } from '../../../utils/talisman-belt-aliases.js';
import {
    LINEBREAK_HRID,
    MAX_ITEM_TOMBSTONES,
    addItem,
    addTab,
    claimedBeforeTab,
    findTab,
    getBaseHrid,
    insertItem,
    moveItem,
    moveTab,
    readStoredTabs,
    removeItem,
    removeTab,
    renameTab,
    reorderItem,
    setTabAlchemySort,
    setTabColor,
    setTabOpen,
    setTabSellButton,
    setTabOpenLootButton,
    setTabReadBooksButton,
    setTabTransmuteButton,
    tabClaimPlan,
} from './custom-tabs-data.js';
import {
    isMarkKey,
    isRuleTab,
    liveRules,
    marksOf,
    picksShown,
    resolveRuleTabs,
    setRules,
} from './custom-tabs-rules.js';
import { customTabsPanel } from './custom-tabs-feature.js';

const NOT_LOADED = 'not loaded';
const NOT_SAVED = 'the last edit is not saved yet';
const ELSEWHERE = 'the saved tabs were changed elsewhere; reload the page';
/** The most edits one call takes (an added tab's items count one each): deletions are remembered only so many at once */
const MAX_EDITS = 200;
const MAX_NAME = 100;
const COLOR = /^#[0-9a-fA-F]{6}$/;

/** A reason one operation is refused */
class Refused extends Error {}
const refuse = (why) => {
    throw new Refused(why);
};
const no = (why) => ({ ok: false, ready: false, why });

/**
 * The panel and its layout, or why there is none to use.
 * @param {string} characterId - Who the caller means
 * @returns {{panel: Object, held: Object}|{why: string}}
 */
function open(characterId) {
    const who = dataManager.getCurrentCharacterId?.();
    if (typeof characterId !== 'string' || !who || String(who) !== characterId) return { why: NOT_LOADED };
    if (dataManager.getIsCharacterSwitching?.() === true) return { why: NOT_LOADED };
    if (!config.getSetting('inventoryTabs')) return { why: 'the custom inventory tabs are off' };
    const panel = customTabsPanel();
    if (!panel) return { why: NOT_LOADED };
    const { config: held, why } = panel.layoutFor(who);
    return held ? { panel, held } : { why };
}

/** `/items/x+5` as `{itemHrid: '/items/x', level: 5}` */
function parse(stored) {
    const itemHrid = getBaseHrid(stored);
    return { itemHrid, level: Number(stored.slice(itemHrid.length + 1)) || 0 };
}

const storedName = (itemHrid, level) => (level > 0 ? `${itemHrid}+${level}` : itemHrid);

/** The names an item goes by (a renamed belt has two) */
const namesOf = (itemHrid) => [itemHrid, otherBeltHrid(itemHrid)].filter(Boolean);

/** @returns {Array<{tab: Object, parentId: string|null}>} Every tab, in the panel's top-to-bottom order */
function flatten(tabs, parentId = null, into = []) {
    for (const tab of tabs) {
        into.push({ tab, parentId });
        flatten(tab.children, tab.id, into);
    }
    return into;
}

/** What fills a marked tab: `rule` is its first mark, and the rest is named only when there is more to say */
function fillOf(tab) {
    if (!isRuleTab(tab)) return {};
    const [rule, ...alsoRules] = marksOf(tab);
    return { rule, ...(alsoRules.length ? { alsoRules } : {}), ...(picksShown(tab) ? { picks: true } : {}) };
}

/** What the layout holds, without what is only where the player is looking or when it was edited */
function arrangement(tabs) {
    return tabs.map((tab) => ({
        id: tab.id,
        name: tab.name ?? null,
        color: tab.color || null,
        transmuteButton: tab.transmuteButton === true,
        ...(tab.alchemySort === true ? { alchemySort: true } : {}),
        sellButton: tab.sellButton === true,
        // Only when on: a mark taken before the field existed still matches a tab that never turned it on
        ...(tab.openLootButton === true ? { openLootButton: true } : {}),
        ...(tab.readBooksButton === true ? { readBooksButton: true } : {}),
        ...fillOf(tab),
        items: tab.items,
        bindings: tab.loadoutBindings ?? {},
        children: arrangement(tab.children),
    }));
}

/** @returns {string} A short text that changes when the value does (two FNV-1a hashes of it) */
function hashOf(value) {
    const text = stableStringify(value);
    let a = 0x811c9dc5;
    let b = 0xcbf29ce4;
    for (let i = 0; i < text.length; i++) {
        a = Math.imul(a ^ text.charCodeAt(i), 0x01000193) >>> 0;
        b = Math.imul(b ^ text.charCodeAt(text.length - 1 - i), 0x01000193) >>> 0;
    }
    return `${text.length.toString(36)}-${a.toString(36)}-${b.toString(36)}`;
}

/** @returns {string} The arrangement's mark: what an undo is planned against */
const arrangementMark = (tabs) => hashOf(arrangement(tabs));

/** @returns {boolean} The `inventoryTabs_topTabPriority` setting */
const topmostOnly = () => Boolean(config.getSetting('inventoryTabs_topTabPriority'));

/** The arrangement's mark, and one for what else decides where items are drawn: open tabs and the topmost setting */
function fingerprintOf(held) {
    const openTabs = flatten(held.tabs)
        .filter(({ tab }) => tab.open === true)
        .map(({ tab }) => tab.id);
    return `${arrangementMark(held.tabs)}.${hashOf([openTabs, topmostOnly()])}`;
}

/** The names of the loadouts bound to a tab that list this item at any level */
function boundTo(tab, itemHrid) {
    const names = namesOf(itemHrid);
    return Object.entries(tab.loadoutBindings ?? {})
        .filter(([, items]) => items.some((stored) => names.includes(getBaseHrid(stored))))
        .map(([name]) => name);
}

/** One tab as `read` answers it */
function view(tab) {
    return {
        id: tab.id,
        name: tab.name,
        color: tab.color || null,
        transmuteButton: tab.transmuteButton === true,
        ...(tab.alchemySort === true ? { alchemySort: true } : {}),
        sellButton: tab.sellButton === true,
        openLootButton: tab.openLootButton === true,
        readBooksButton: tab.readBooksButton === true,
        ...fillOf(tab),
        open: tab.open === true,
        entries: tab.items.map((stored) => {
            if (stored === LINEBREAK_HRID) return { lineBreak: true };
            const entry = parse(stored);
            const loadouts = boundTo(tab, entry.itemHrid);
            return loadouts.length ? { ...entry, loadouts } : entry;
        }),
        bindings: Object.entries(tab.loadoutBindings ?? {}).map(([loadout, items]) => ({
            loadout,
            items: items.map(parse),
        })),
        children: tab.children.map(view),
    };
}

/**
 * The tab that takes an item's tiles when several list it, by the renderer's own claim rule. A collapsed tab (or one
 * under a collapsed tab) can take them and show nothing.
 * @param {Object} held - The layout
 * @param {Array<Object>} listing - The tabs listing it, in display order
 * @param {string[]} keys - The stored names that mean it
 * @param {boolean} topTabPriority - The `inventoryTabs_topTabPriority` setting
 * @returns {string|null} Its id; null when every listing tab releases it
 */
function claimant(held, listing, keys, topTabPriority) {
    for (const tab of listing) {
        const before = claimedBeforeTab(held, tab.id, topTabPriority);
        // Not drawn: the collapsed tab above keeps it
        if (!before) return tab.id;
        if (!keys.some((key) => before.has(key)) && tabClaimPlan(tab, topTabPriority).own) return tab.id;
    }
    return null;
}

/** Held items in no tab, and items several tabs list. A rule tab lists what its rule names, each at that level */
function placement(stored, topTabPriority) {
    const held = resolveRuleTabs(stored, liveRules(), topTabPriority);
    const all = flatten(held.tabs).map(({ tab }) => tab);
    const listing = (keys) => all.filter((tab) => tab.items.some((stored) => keys.includes(stored)));

    const counts = new Map();
    for (const item of dataManager.getInventory?.() || []) {
        if (item.itemLocationHrid !== '/item_locations/inventory' || item.count === 0) continue;
        const key = storedName(item.itemHrid, item.enhancementLevel || 0);
        counts.set(key, (counts.get(key) || 0) + (item.count ?? 1));
    }

    // Each held item and each listed one, under its current name
    const wanted = new Set(counts.keys());
    for (const tab of all) {
        for (const stored of tab.items) {
            if (stored === LINEBREAK_HRID) continue;
            const { itemHrid, level } = parse(stored);
            const other = otherBeltHrid(itemHrid);
            const otherKey = other ? storedName(other, level) : null;
            if (!otherKey || !counts.has(otherKey)) wanted.add(stored);
        }
    }

    const unassigned = [];
    const duplicates = [];
    const seen = new Set();
    for (const key of wanted) {
        const { itemHrid, level } = parse(key);
        const exactKeys = namesOf(itemHrid).map((name) => storedName(name, level));
        if (exactKeys.some((name) => seen.has(name))) continue;
        for (const name of exactKeys) seen.add(name);
        // A tab naming this very level comes before any tab naming the item without one
        const exact = listing(exactKeys);
        const any =
            level > 0
                ? listing(namesOf(itemHrid)).filter((tab) =>
                      namesOf(itemHrid).some((name) => tab.items.includes(name) && !isMarkKey(tab, name))
                  )
                : [];
        const tabs = all.filter((tab) => exact.includes(tab) || any.includes(tab));
        if (tabs.length === 0) {
            if (counts.has(key)) unassigned.push({ itemHrid, level, count: counts.get(key) });
        } else if (tabs.length > 1) {
            const shownIn = exact.length
                ? claimant(held, exact, exactKeys, topTabPriority)
                : claimant(held, any, namesOf(itemHrid), topTabPriority);
            duplicates.push({ itemHrid, level, tabIds: tabs.map((tab) => tab.id), shownIn });
        }
    }
    return { unassigned, duplicates };
}

/**
 * The layout as it is held now.
 *
 * An entry's level 0 means the item without a level: it takes every level no tab names exactly.
 * @param {string} characterId - Whose layout
 * @returns {Object} `{ok, ready, characterId, fingerprint, tabs, unassigned, duplicates, topTabPriority,
 *   removalRoom}`
 */
function read(characterId) {
    const { held, why } = open(characterId);
    if (!held) return no(why);
    const topTabPriority = topmostOnly();
    return structuredClone({
        ok: true,
        ready: true,
        characterId,
        fingerprint: fingerprintOf(held),
        topTabPriority,
        removalRoom: Math.max(0, MAX_ITEM_TOMBSTONES - removals(held).length),
        tabs: held.tabs.map(view),
        ...placement(held, topTabPriority),
    });
}

// ---------------------------------------------------------------------------
// Checks, each answering the value or refusing the operation
// ---------------------------------------------------------------------------

function itemOf(op) {
    const { itemHrid, level = 0 } = op;
    const known =
        typeof itemHrid === 'string' &&
        // A tab may still hold a renamed belt under the name the game no longer knows
        namesOf(itemHrid).some((name) => dataManager.getItemDetails?.(name)) &&
        Number.isInteger(level) &&
        level >= 0 &&
        level <= maxEnhancementLevel();
    return known ? { itemHrid, level } : refuse('no such item');
}

function nameOf(name) {
    const text = typeof name === 'string' ? name.trim() : '';
    return text && text.length <= MAX_NAME ? text : refuse('no such name');
}

const isColor = (color) => typeof color === 'string' && COLOR.test(color);
const colorOf = (color) => (color === null || isColor(color) ? color : refuse('no such color'));

function indexOf(index, max) {
    return Number.isInteger(index) && index >= 0 && index <= max ? index : refuse('no such position');
}

/** A rule tab has no list to edit: what it holds comes from its rule */
function listed(tab) {
    if (!picksShown(tab)) refuse(`"${tab.name}" fills by mark`);
}

/** An item with no stored pick: say so where a mark of the tab is what shows it */
function absent(tab, { itemHrid, level }) {
    const names = namesOf(itemHrid).map((name) => storedName(name, level));
    const marked = marksOf(tab).some((id) =>
        liveRules()
            ?.get(id)
            ?.items.some((key) => names.includes(key))
    );
    return refuse(marked ? `"${tab.name}" fills by mark` : 'not in that tab');
}

/** The one stored name a tab holds an item under, or null */
function heldAs(tab, { itemHrid, level }) {
    const held = namesOf(itemHrid)
        .map((name) => storedName(name, level))
        .filter((name) => tab.items.includes(name));
    if (held.length > 1) refuse('the tab holds it under both of its names');
    return held[0] ?? null;
}

function unbound(tab, itemHrid) {
    const loadouts = boundTo(tab, itemHrid);
    if (loadouts.length) refuse(`bound to loadout ${loadouts.join(', ')} in "${tab.name}"`);
}

// ---------------------------------------------------------------------------
// The operations. Each takes the scratch layout and answers {next, inverse, created?}; `inverse` is in the order to
// run it. No inverse means nothing changed.
// ---------------------------------------------------------------------------

/**
 * @param {Object} scratch - The layout as the earlier operations left it
 * @param {Object} op - One operation
 * @param {function(*): {tab: Object, parent: Object|null}} find - The tab an id or ref names, or refuse
 * @param {function(string): string} openStamp - The panel's mark of the player's opening and closing of a tab
 * @returns {{next: Object, inverse: Array<Object>, created?: string}}
 */
const OPERATIONS = {
    addTab(scratch, op, find, openStamp) {
        const parent = op.parentId == null ? null : find(op.parentId).tab;
        const siblings = parent ? parent.children : scratch.tabs;
        const name = nameOf(op.name);
        const color = colorOf(op.color ?? null);
        const index = op.index === undefined ? siblings.length : indexOf(op.index, siblings.length);
        if (op.items !== undefined && !Array.isArray(op.items)) refuse('items is not a list');
        const items = (op.items ?? []).map((item) => itemOf(item ?? {}));
        const added = addTab(scratch, parent?.id ?? null, name);
        const { tabId } = added;
        let next = added.config;
        if (color !== null) next = setTabColor(next, tabId, color);
        if (op.transmuteButton === true) next = setTabTransmuteButton(next, tabId, true);
        if (op.alchemySort === true) next = setTabAlchemySort(next, tabId, true);
        if (op.sellButton === true) next = setTabSellButton(next, tabId, true);
        if (op.openLootButton === true) next = setTabOpenLootButton(next, tabId, true);
        if (op.readBooksButton === true) next = setTabReadBooksButton(next, tabId, true);
        if (op.open === true) next = setTabOpen(next, tabId, true);
        const inverse = [];
        for (const { itemHrid, level } of items) {
            if (heldAs(findTab(next, tabId).tab, { itemHrid, level })) refuse('listed twice');
            next = addItem(next, tabId, storedName(itemHrid, level));
            inverse.unshift({ op: 'removeItem', tabId, itemHrid, level });
        }
        if (index < siblings.length) next = moveTab(next, tabId, index);
        // Adding opens the parent. Taking back a removal does not; taking back this add closes it again
        if (parent && op.keepParent === true) next = setTabOpen(next, parent.id, parent.open === true);
        const opened = parent && !parent.open && op.keepParent !== true;
        inverse.push({ op: 'removeTab', tabId, ...(opened ? { closeParent: openStamp(parent.id) } : {}) });
        return { next, inverse, created: tabId };
    },

    renameTab(scratch, op, find) {
        const { tab } = find(op.tabId);
        const name = nameOf(op.name);
        if (name === tab.name) return { next: scratch, inverse: [] };
        if (nameOf(tab.name) !== tab.name) refuse('its present name could not be put back');
        return {
            next: renameTab(scratch, tab.id, name),
            inverse: [{ op: 'renameTab', tabId: tab.id, name: tab.name }],
        };
    },

    setColor(scratch, op, find) {
        const { tab } = find(op.tabId);
        const color = colorOf(op.color);
        const was = tab.color || null;
        if (color === was) return { next: scratch, inverse: [] };
        if (was !== null && !isColor(was)) refuse('its present color could not be put back');
        return {
            next: setTabColor(scratch, tab.id, color),
            inverse: [{ op: 'setColor', tabId: tab.id, color: was }],
        };
    },

    moveTab(scratch, op, find) {
        const { tab, parent } = find(op.tabId);
        if (op.parentId !== undefined && op.parentId !== (parent?.id ?? null)) {
            refuse('a tab cannot be moved to another parent');
        }
        const siblings = parent ? parent.children : scratch.tabs;
        const from = siblings.indexOf(tab);
        const to = indexOf(op.index, siblings.length - 1);
        if (from === to) return { next: scratch, inverse: [] };
        return { next: moveTab(scratch, tab.id, to), inverse: [{ op: 'moveTab', tabId: tab.id, index: from }] };
    },

    addItem(scratch, op, find) {
        const { tab } = find(op.tabId);
        listed(tab);
        const { itemHrid, level } = itemOf(op);
        unbound(tab, itemHrid);
        if (heldAs(tab, { itemHrid, level })) refuse('already in that tab');
        const stored = storedName(itemHrid, level);
        const next =
            op.index === undefined
                ? addItem(scratch, tab.id, stored)
                : insertItem(scratch, tab.id, stored, indexOf(op.index, tab.items.length));
        return { next, inverse: [{ op: 'removeItem', tabId: tab.id, itemHrid, level }] };
    },

    removeItem(scratch, op, find) {
        const { tab } = find(op.tabId);
        listed(tab);
        const item = itemOf(op);
        unbound(tab, item.itemHrid);
        const stored = heldAs(tab, item) ?? absent(tab, item);
        return {
            next: removeItem(scratch, tab.id, stored),
            inverse: [{ op: 'addItem', tabId: tab.id, ...parse(stored), index: tab.items.indexOf(stored) }],
        };
    },

    moveItem(scratch, op, find) {
        const source = find(op.fromTabId).tab;
        const target = find(op.toTabId).tab;
        listed(source);
        listed(target);
        const item = itemOf(op);
        const stored = heldAs(source, item) ?? absent(source, item);
        const from = source.items.indexOf(stored);
        const back = { op: 'moveItem', fromTabId: target.id, toTabId: source.id, ...parse(stored), index: from };
        if (source === target) {
            const to = indexOf(op.index, source.items.length - 1);
            if (to === from) return { next: scratch, inverse: [] };
            return { next: reorderItem(scratch, source.id, from, to), inverse: [back] };
        }
        unbound(source, item.itemHrid);
        unbound(target, item.itemHrid);
        if (heldAs(target, item)) refuse('already in that tab');
        const index = op.index === undefined ? undefined : indexOf(op.index, target.items.length);
        return { next: moveItem(scratch, source.id, target.id, stored, index), inverse: [back] };
    },

    removeTab(scratch, op, find, openStamp) {
        const { tab, parent } = find(op.tabId);
        if (
            isRuleTab(tab) ||
            tab.items.length ||
            tab.children.length ||
            Object.keys(tab.loadoutBindings ?? {}).length
        ) {
            refuse('the tab is not empty');
        }
        if (nameOf(tab.name) !== tab.name || (tab.color && !isColor(tab.color))) {
            refuse('the tab could not be put back as it is');
        }
        const siblings = parent ? parent.children : scratch.tabs;
        const again = {
            op: 'addTab',
            // Its id is gone for good; the later operations of an undo name the new tab by the old id
            ref: tab.id,
            parentId: parent?.id ?? null,
            index: siblings.indexOf(tab),
            name: tab.name,
            color: tab.color || null,
            transmuteButton: tab.transmuteButton === true,
            ...(tab.alchemySort === true ? { alchemySort: true } : {}),
            sellButton: tab.sellButton === true,
            openLootButton: tab.openLootButton === true,
            readBooksButton: tab.readBooksButton === true,
            open: tab.open === true,
            ...(parent ? { keepParent: true } : {}),
        };
        let next = removeTab(scratch, tab.id);
        // Only while the player has not opened or closed it since the add that opened it
        if (parent && op.closeParent === openStamp(parent.id)) next = setTabOpen(next, parent.id, false);
        return { next, inverse: [again] };
    },
};

/** The item removals a layout remembers, as `[tabId, stored name]` */
function removals(held) {
    return Object.entries(held.removedItems ?? {}).flatMap(([tabId, bucket]) =>
        Object.keys(bucket).map((stored) => [tabId, stored])
    );
}

/** Whether going from `held` to `next` pushed a remembered removal out without its item being back */
function forgets(held, next) {
    return removals(held).some(
        ([tabId, stored]) =>
            next.removedItems?.[tabId]?.[stored] === undefined && !findTab(next, tabId)?.tab.items.includes(stored)
    );
}

/** How many edits an operation amounts to */
const weight = (op) => 1 + (Array.isArray(op?.items) ? op.items.length : 0);

/**
 * Edit the layout, all of it or none of it.
 *
 * Operations (`tabId`, `parentId` and the like take a tab id, or the `ref` an earlier `addTab` of this call gave):
 * - `{op: 'addTab', ref?, name, parentId?, index?, color?, items?: [{itemHrid, level?}]}`
 * - `{op: 'renameTab', tabId, name}`, `{op: 'setColor', tabId, color}` (`#rrggbb` or null)
 * - `{op: 'moveTab', tabId, index}`: among its siblings
 * - `{op: 'addItem', tabId, itemHrid, level?, index?}`, `{op: 'removeItem', tabId, itemHrid, level?}`
 * - `{op: 'moveItem', fromTabId, toTabId, itemHrid, level?, index?}`: one tab as both reorders it
 * - `{op: 'removeTab', tabId}`: empty tabs only
 *
 * A position counts every entry, line breaks included.
 * @param {string} characterId - Whose layout
 * @param {string} fingerprint - The `read` the operations were planned against
 * @param {Array<Object>} operations - In order
 * @returns {Promise<Object>} `{ok, saved, fingerprint, refs, undo: {fingerprint, operations}}`, or
 *   `{ok: false, why, problems?}` where `problems` is `[{index, why}]` by operation
 */
async function apply(characterId, fingerprint, operations) {
    const asked = open(characterId);
    if (!asked.held) return no(asked.why);
    const { panel } = asked;
    const generation = panel._reloadGeneration;
    const answer = (reason, extra) => ({ ok: false, ready: true, why: reason, ...extra });
    /** Why the layout in hand cannot take an edit planned against `fingerprint`, or null */
    const stale = (layout) => {
        const busy = panel.outsideEditRefusal();
        if (busy) return busy;
        // An undo is planned against the arrangement alone
        const planned = [fingerprintOf(layout), arrangementMark(layout.tabs)];
        return planned.includes(fingerprint) ? null : 'the layout has changed';
    };
    const early = stale(asked.held);
    if (early) return answer(early);
    if (!Array.isArray(operations)) return answer('operations is not a list');
    if (operations.reduce((sum, op) => sum + weight(op), 0) > MAX_EDITS) return answer('too many operations at once');

    // A save still waiting (a hand edit inside its debounce, or one that failed) is written first
    if (panel.hasUnwrittenSave()) {
        try {
            await panel.saveHeld();
        } catch (error) {
            console.error('[CustomTabs] Failed to persist the tabs before an edit from another script:', error);
        }
    }
    const stored = await readStoredTabs(characterId);
    // Everything may have moved during the read. Nothing is awaited from here until the edit is held and asked saved
    const now = open(characterId);
    if (!now.held) return no(now.why);
    if (now.panel !== panel || panel._reloadGeneration !== generation) return no(NOT_LOADED);
    const late = stale(now.held);
    if (late) return answer(late);
    if (!stored) return answer('the saved tabs could not be read');
    const { held } = now;
    if (arrangementMark(stored) !== arrangementMark(held.tabs)) {
        return answer(panel.hasUnwrittenSave() ? NOT_SAVED : ELSEWHERE);
    }

    const refs = new Map();
    const problems = [];
    const undo = [];
    let scratch = held;
    let changed = false;
    const find = (id) => findTab(scratch, refs.get(id) ?? id) ?? refuse('unknown tab');

    operations.forEach((op, index) => {
        try {
            if (!op || !Object.hasOwn(OPERATIONS, op.op)) refuse('unknown operation');
            if (op.ref !== undefined && (op.op !== 'addTab' || typeof op.ref !== 'string' || !op.ref)) {
                refuse('no such ref');
            }
            if (op.ref !== undefined && (refs.has(op.ref) || findTab(scratch, op.ref))) refuse('that ref is taken');
            const { next, inverse, created } = OPERATIONS[op.op](scratch, op, find, (id) => panel.openStamp(id));
            if (op.ref !== undefined) refs.set(op.ref, created);
            scratch = next;
            if (inverse.length) changed = true;
            undo.unshift(...inverse);
        } catch (error) {
            if (!(error instanceof Refused)) throw error;
            problems.push({ index, why: error.message });
        }
    });
    if (problems.length) return answer('refused', { problems });
    // The undo of an add is a removal too
    const toUndo = undo.filter((op) => op.op === 'removeItem').length;
    if (forgets(held, scratch) || removals(scratch).length + toUndo > MAX_ITEM_TOMBSTONES) {
        return answer('too many recent removals', { removalRoom: MAX_ITEM_TOMBSTONES - removals(held).length });
    }

    const saving = changed ? panel.commitOutsideEdit(scratch) : Promise.resolve(true);
    // Read off before the write is waited for: the layout may be edited again meanwhile
    const done = structuredClone({
        ok: true,
        fingerprint: fingerprintOf(scratch),
        refs: Object.fromEntries(refs),
        undo: { fingerprint: arrangementMark(scratch.tabs), operations: undo },
    });
    let saved = false;
    try {
        saved = (await saving) === true;
    } catch (error) {
        console.error('[CustomTabs] Failed to persist an edit from another script:', error);
    }
    // Not put back on a failed write: the player may have edited on top of it, and the next save carries both
    return { ...done, saved };
}

export default {
    /** Raised when a call changes what it takes or answers */
    version: 1,
    read,
    apply,
    /** Marks for the tabs that fill by mark, from a companion script: see `custom-tabs-rules.js` */
    setRules,
    /** Raised when `setRules` changes what it takes */
    rulesVersion: 2,
};
