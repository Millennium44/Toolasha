/**
 * Custom tabs that fill by mark ("rule tabs").
 *
 * A companion script supplies the marks through `Toolasha.Market.inventoryTabs.setRules`. A tab stores only the id of
 * the rules that fill it (`marksOf`: `tab.rule` and any beside it) and whether the player's picks are in it too; what a
 * rule names is held here, in memory, for one character, and never reaches storage, sync or `tab.items`.
 *
 * Market bundle only: the walks, which are in the actions bundle, are handed a predicate instead of importing this.
 */

import dataManager from '../../../core/data-manager.js';
import { otherBeltHrid } from '../../../utils/talisman-belt-aliases.js';
import {
    claimedBeforeTab,
    collectItemsAboveTab,
    collectTabItems,
    findTab,
    getAssignedItemSet,
    getBaseHrid,
    isRuleId,
    LINEBREAK_HRID,
    marksOf,
    picksShown,
    shownTabEntries,
    tabClaimPlan,
} from './custom-tabs-data.js';
import { LOADOUT_RULE_ID, loadoutRule } from './custom-tabs-loadout-mark.js';

const ITEM_KEY = /^\/items\/[a-z0-9_]+(\+[1-9]\d*)?$/;
const MAX_LABEL = 40;
const MAX_GLYPH = 4;

/** The supplied rules as `{characterId, raw, byId}`, or null when there are none. The built-in one is not in it */
let held = null;
let version = 0;
/** The built-in loadout rule as last looked at, and the supplied rules with it added */
let builtin = null;
let merged = null;
const listeners = new Set();

const playing = () => {
    const id = dataManager.getCurrentCharacterId?.();
    return id === null || id === undefined ? null : String(id);
};

/** @returns {?{id: string, label: string, glyph: string, items: string[]}} The rule made safe, or null */
function cleanRule(rule) {
    if (!rule || typeof rule !== 'object') return null;
    const { id, label, glyph = '', items } = rule;
    if (!isRuleId(id) || id === LOADOUT_RULE_ID || !Array.isArray(items)) return null;
    if (typeof label !== 'string' || !label.trim() || label.length > MAX_LABEL) return null;
    if (typeof glyph !== 'string' || [...glyph].length > MAX_GLYPH) return null;
    const keys = [...new Set(items.filter((key) => typeof key === 'string' && ITEM_KEY.test(key)))];
    const counts = cleanCounts(rule.counts, keys);
    return { id, label, glyph, items: keys, ...(counts ? { counts } : {}) };
}

/** @returns {?Object} The whole counts of keys the rule names, in the order of `keys`; null when there are none */
function cleanCounts(given, keys) {
    if (!given || typeof given !== 'object' || Array.isArray(given)) return null;
    const kept = keys.filter((key) => Object.hasOwn(given, key) && Number.isInteger(given[key]) && given[key] >= 0);
    return kept.length ? Object.fromEntries(kept.map((key) => [key, given[key]])) : null;
}

/**
 * Take the whole set of rules for the character playing. An unchanged set does nothing and tells nobody, so a caller
 * may send it after every game action. Never throws.
 * @param {string} characterId
 * @param {?Array<{id: string, label: string, glyph: string, items: string[]}>} rules - null or [] withdraws
 * @returns {{ok: boolean, why?: string}}
 */
export function setRules(characterId, rules) {
    try {
        const who = playing();
        if (who === null || String(characterId) !== who || dataManager.getIsCharacterSwitching?.() === true) {
            return { ok: false, why: 'not the character playing' };
        }
        if (rules !== null && rules !== undefined && !Array.isArray(rules)) {
            return { ok: false, why: 'rules is not a list' };
        }
        const mine = held?.characterId === who ? held : null;
        const raw = JSON.stringify(rules ?? []);
        if (mine ? mine.raw === raw : raw === '[]') return { ok: true };

        const byId = new Map();
        for (const rule of rules ?? []) {
            const clean = cleanRule(rule);
            if (clean && !byId.has(clean.id)) byId.set(clean.id, clean);
        }
        const same = JSON.stringify([...byId.values()]) === JSON.stringify([...(mine?.byId.values() ?? [])]);
        held = byId.size ? { characterId: who, raw, byId } : null;
        if (same) return { ok: true };
        version += 1;
        for (const listener of [...listeners]) {
            try {
                listener();
            } catch (error) {
                console.error('[CustomTabs] A rules listener failed:', error);
            }
        }
        return { ok: true };
    } catch (error) {
        console.error('[CustomTabs] Reading the supplied rules failed:', error);
        return { ok: false, why: 'the rules could not be read' };
    }
}

/** Look at the loadouts again; a change in what they name moves the version */
function builtinRule() {
    const now = loadoutRule();
    if (now !== builtin) {
        builtin = now;
        merged = null;
        version += 1;
    }
    return builtin;
}

/**
 * @returns {?Map<string, Object>} The rules for the character playing, by id: those supplied and the built-in loadout
 *   one. Null when there are none
 */
export function liveRules() {
    const supplied = held && held.characterId === playing() ? held.byId : null;
    const gear = builtinRule();
    if (!gear) return supplied;
    if (!merged || merged.supplied !== supplied) {
        merged = { supplied, byId: new Map([...(supplied ?? []), [gear.id, gear]]) };
    }
    return merged.byId;
}

/** @returns {number} A count that moves whenever the rules do */
export function rulesVersionNow() {
    builtinRule();
    return version;
}

/**
 * @param {Function} listener - Called after the rules change
 * @returns {Function} Unsubscribes
 */
export function onRulesChange(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

// Only a change of character drops the rules: turning the panel off and on, a re-init or a reconnect of the same
// character must not, since the supplier sends nothing new to replace them with
dataManager.on?.('character_switching', () => {
    held = null;
    version += 1;
});

export { marksOf, picksShown };

/**
 * @returns {boolean} Whether a tab fills by mark, alone or beside picks. Any non-empty id counts, so one this build
 *   cannot read leaves the tab waiting rather than acting on its stored items
 */
export const isRuleTab = (tab) => marksOf(tab).length > 0;

/** @returns {boolean} Whether a drawn tab holds this key by a mark, which names one exact level */
export const isMarkKey = (tab, key) => isRuleTab(tab) && (tab.markKeys ? tab.markKeys.has(key) : !picksShown(tab));

/** @returns {?string} A text that changes when what a tab fills with does; null for a tab of picks alone */
export const fillKey = (tab) => (isRuleTab(tab) ? JSON.stringify([marksOf(tab).sort(), picksShown(tab)]) : null);

/** What the supplied rules name for a tab's marks, each once, in the order the rules are listed */
function markedBy(tab, rules) {
    const marks = new Set(marksOf(tab));
    const supplied = [...(rules ?? [])].filter(([id]) => marks.has(id)).map(([, rule]) => rule);
    return { marks, supplied, keys: [...new Set(supplied.flatMap((rule) => rule.items))] };
}

/** @returns {?number} How many copies a tab's marks are about; null when any mark naming the key takes them all */
function countFor(supplied, key) {
    let most = 0;
    for (const rule of supplied) {
        if (!rule.items.includes(key)) continue;
        if (rule.counts?.[key] === undefined) return null;
        most = Math.max(most, rule.counts[key]);
    }
    return most;
}

/** @returns {string[]} Every entry a tab would hold were none taken above it: picks first, then marks */
export function wantedKeys(tab, rules) {
    const picks = picksShown(tab) ? tab.items.filter((key) => key !== LINEBREAK_HRID) : [];
    return [...new Set([...picks, ...markedBy(tab, rules).keys])];
}

/** @returns {Set<string>} Every key the tabs of a resolved view hold by a mark */
export function markedKeys(view) {
    const keys = new Set();
    const walk = (tabs) => {
        for (const tab of tabs || []) {
            if (isRuleTab(tab)) for (const key of tab.markKeys ?? tab.items) keys.add(key);
            walk(tab.children);
        }
    };
    walk(view?.tabs);
    return keys;
}

/** @returns {boolean} Whether any tab, nested ones included, fills by mark */
export const hasRuleTab = (tabs) => (tabs || []).some((tab) => isRuleTab(tab) || hasRuleTab(tab.children));

/**
 * The layout as it is drawn and acted on: each marked tab holding its picks (if they are in it) and then the keys its
 * supplied rules name, also listed in `markKeys`. It is marked `missing` while a mark of it is not supplied, and
 * `waiting` when it then has nothing at all to fill from. A rule key is one exact level; a tab above claims it by
 * `claimedBeforeTab`, and one thing that cannot see: a hand tab's bare hrid takes every level no hand tab names, so
 * `X+5` is dropped from a rule tab below a hand tab holding `X`, as its tile is. A key that is also a pick stays a
 * pick.
 *
 * The stored config is never changed. With no rule tab it is returned as it is.
 * @param {Object} config
 * @param {?Map<string, {items: string[]}>} rules
 * @param {boolean} topTabPriority - The `inventoryTabs_topTabPriority` setting
 * @returns {Object}
 */
export function resolveRuleTabs(config, rules, topTabPriority) {
    if (!hasRuleTab(config?.tabs)) return config;
    const emptied = (tabs) =>
        tabs.map((tab) => ({ ...tab, items: picksShown(tab) ? tab.items : [], children: emptied(tab.children) }));
    const hand = { ...config, tabs: emptied(config.tabs) };
    const named = getAssignedItemSet(hand);

    const takenAbove = (key, above) => {
        const base = getBaseHrid(key);
        const level = key.slice(base.length);
        const names = [base, otherBeltHrid(base)].filter(Boolean);
        if (names.some((name) => above.has(name + level))) return true;
        // A hand tab's bare hrid takes this level unless some hand tab names it
        return names.some((name) => above.has(name)) && !names.some((name) => named.has(name + level));
    };
    const filled = (tabs) =>
        tabs.map((tab) => {
            const children = filled(tab.children);
            if (!isRuleTab(tab)) return { ...tab, children };
            const { marks, supplied, keys } = markedBy(tab, rules);
            // Null under a collapsed tab, which draws nothing: every tab above counts then
            const above = claimedBeforeTab(hand, tab.id, topTabPriority) ?? collectItemsAboveTab(hand, tab.id);
            const picks = picksShown(tab) ? tab.items : [];
            const picked = new Set(picks);
            const isPick = (key) => {
                const base = getBaseHrid(key);
                const level = key.slice(base.length);
                return [base, otherBeltHrid(base)].some((name) => name && picked.has(name + level));
            };
            // A count of no copies names nothing
            const marked = keys.filter(
                (key) => !takenAbove(key, above) && !isPick(key) && countFor(supplied, key) !== 0
            );
            const counts = new Map(
                marked.map((key) => [key, countFor(supplied, key)]).filter(([, count]) => count !== null)
            );
            const gear = supplied.find((rule) => rule.id === LOADOUT_RULE_ID);
            // A loadout's piece that is also a pick stays a pick, and is protected all the same
            const gearKeys = new Set(
                (gear?.items ?? [])
                    .filter((key) => marked.includes(key) || (isPick(key) && countFor([gear], key) !== 0))
                    .flatMap((key) => [key, otherKey(key)])
                    .filter(Boolean)
            );
            const missing = supplied.length < marks.size;
            return {
                ...tab,
                items: [...picks, ...marked],
                markKeys: new Set(marked),
                children,
                ...(counts.size ? { counts } : {}),
                ...(gearKeys.size ? { gearKeys } : {}),
                ...(missing ? { missing } : {}),
                ...(supplied.length === 0 && !picksShown(tab) ? { waiting: true } : {}),
            };
        });
    return { ...config, tabs: filled(config.tabs) };
}

/** @returns {Map<string, number>} The bag's copies by rule key: the hrid, with `+N` above level 0 */
export function bagCounts() {
    const counts = new Map();
    for (const item of dataManager.getInventory?.() || []) {
        if (item.itemLocationHrid !== '/item_locations/inventory' || !(item.count > 0)) continue;
        const key = item.itemHrid + (item.enhancementLevel > 0 ? `+${item.enhancementLevel}` : '');
        counts.set(key, (counts.get(key) || 0) + item.count);
    }
    return counts;
}

const otherKey = (key) => {
    const base = getBaseHrid(key);
    const other = otherBeltHrid(base);
    return other ? other + key.slice(base.length) : null;
};

/**
 * How each pile a counted mark names is divided. The tabs take from it in the order they are drawn: a counted mark
 * takes up to its count, a hand listing or a mark with no count takes all that is left. What nobody takes is left for
 * Unorganized. A pile no counted mark names is not listed.
 * @param {Object} view - From `resolveRuleTabs`
 * @param {Map<string, number>} bag - From `bagCounts`
 * @param {boolean} topTabPriority
 * @returns {Map<string, {total: number, units: Map<string, number>, real: string, rest: number}>} By bag key.
 *   `units`: copies by tab id. `real`: the tab shown the game's own tile, '' for Unorganized. `rest`: untaken copies
 */
export function shareOut(view, bag, topTabPriority) {
    const shares = new Map();
    const tabs = [];
    const walk = (list, hidden) => {
        for (const tab of list || []) {
            const plan = tabClaimPlan(tab, topTabPriority);
            tabs.push({ tab, claims: hidden || plan.own });
            walk(tab.children, hidden || plan.descendants);
        }
    };
    walk(view?.tabs, false);
    const counted = tabs.flatMap(({ tab }) => [...(tab.counts?.keys() ?? [])]);
    if (counted.length === 0) return shares;

    const byHand = (tab) => tab.items.filter((key) => key !== LINEBREAK_HRID && !tab.markKeys?.has(key));
    const named = new Set(tabs.flatMap(({ tab }) => byHand(tab)));
    for (const stored of new Set(counted)) {
        const key = bag.has(stored) ? stored : otherKey(stored);
        const total = bag.get(key);
        if (!total || shares.has(key)) continue;
        const names = [key, otherKey(key)].filter(Boolean);
        const base = getBaseHrid(key);
        const bases = [base, otherBeltHrid(base)].filter(Boolean);
        const handLists = (tab) => {
            const hand = byHand(tab);
            if (names.some((name) => hand.includes(name))) return true;
            return !names.some((name) => named.has(name)) && bases.some((name) => hand.includes(name));
        };
        const units = new Map();
        let left = total;
        let uncounted = null;
        let released = null;
        let last = null;
        for (const { tab, claims } of tabs) {
            const mark = names.find((name) => tab.markKeys?.has(name));
            if (!mark && !handLists(tab)) continue;
            const wanted = mark ? tab.counts?.get(mark) : undefined;
            if (wanted !== undefined) {
                const taken = Math.min(wanted, left);
                if (taken > 0) {
                    units.set(tab.id, taken);
                    left -= taken;
                    last = tab.id;
                }
            } else if (claims) {
                if (left > 0) {
                    units.set(tab.id, left);
                    uncounted = tab.id;
                    left = 0;
                }
                break;
            } else released ??= tab.id;
        }
        // A closed tab that let its items go keeps them when no tab below takes them, as with no marks
        if (left > 0 && released) {
            units.set(released, left);
            uncounted = released;
            left = 0;
        }
        shares.set(key, { total, units, real: uncounted ?? (left > 0 ? '' : last), rest: left });
    }
    return shares;
}

/** @returns {Set<string>} The ids of a tab and every tab below it */
const subtreeIds = (tab, ids = new Set()) => {
    ids.add(tab.id);
    for (const child of tab.children) subtreeIds(child, ids);
    return ids;
};

/** @returns {boolean} Whether any tab is filled by the loadout mark */
const fillsByLoadouts = (tabs) =>
    (tabs || []).some((tab) => marksOf(tab).includes(LOADOUT_RULE_ID) || fillsByLoadouts(tab.children));

/**
 * The entries a tab's walk may act on under one set of rules, and those left out: a pile the tab holds only part of
 * (a walk acts on a whole stack), and, while any tab keeps the loadouts' copies, every piece a loadout needs, whichever
 * tab it shows in. All gear counts as needed while the loadouts cannot be told.
 */
function tabEntries(config, tabId, rules, topTabPriority, bag) {
    const view = resolveRuleTabs(config, rules, topTabPriority);
    const tab = findTab(view, tabId)?.tab;
    if (!tab) return { entries: [], left: [] };
    const shown = shownTabEntries(view, tab, { topTabPriority });
    const shares = shareOut(view, bag, topTabPriority);
    const loadouts = rules?.get(LOADOUT_RULE_ID);
    const needed = (key) => loadouts.items.includes(key) && loadouts.counts?.[key] !== 0;
    const gear = !fillsByLoadouts(config.tabs)
        ? () => false
        : loadouts
          ? (key) => needed(key) || needed(otherKey(key))
          : (key) => Boolean(dataManager.getItemDetails?.(getBaseHrid(key))?.equipmentDetail);
    const whole = shown.filter((key) => !shares.has(key) && !shares.has(otherKey(key)));
    const entries = whole.filter((key) => !gear(key));
    const left = whole.filter((key) => gear(key) && (bag.has(key) || bag.has(otherKey(key))));
    for (const [key, share] of shares) {
        const units = share.units.get(tabId);
        if (!units) continue;
        const name = [key, otherKey(key)].find((other) => tab.items.includes(other));
        const listed = name ?? (tab.items.includes(getBaseHrid(key)) ? getBaseHrid(key) : null);
        if (!listed) continue;
        if (units === share.total && !gear(listed)) entries.push(listed);
        else left.push(listed);
    }
    // In the tab's own order
    const held = new Set(entries);
    return { entries: tab.items.filter((key) => held.has(key)), left };
}

/**
 * The entries a button on a tab may act on: those the tab holds both as it was last drawn and by the live rules.
 * @param {Object} config - The stored config
 * @param {string} tabId
 * @param {{drawn?: ?Map, live: ?Map, topTabPriority: boolean}} options - `drawn` undefined: nothing drawn yet
 * @returns {string[]}
 */
export function actableEntries(config, tabId, { drawn, live, topTabPriority }) {
    const bag = bagCounts();
    const now = tabEntries(config, tabId, live, topTabPriority, bag).entries;
    if (drawn === undefined || !hasRuleTab(config?.tabs)) return now;
    const seen = new Set(tabEntries(config, tabId, drawn, topTabPriority, bag).entries);
    return now.filter((key) => seen.has(key));
}

/** @returns {string[]} The entries a walk on this tab leaves out: shared stacks and loadout copies */
export function splitEntries(config, tabId, { live, topTabPriority }) {
    if (!hasRuleTab(config?.tabs)) return [];
    return tabEntries(config, tabId, live, topTabPriority, bagCounts()).left;
}

/**
 * What a bulk sell of a tab takes: the tab's items (child tabs included) and, kept back, those of every tab above.
 * A tab with nothing to fill from (`waiting`) sells nothing, its child tabs included. Of a divided pile, `keep` is
 * the copies that are not this tab's to sell; copies a tab holds for a loadout are never its to sell.
 * @param {Object} config - The stored config
 * @param {string} tabId
 * @param {{drawn?: ?Map, live: ?Map, topTabPriority: boolean}} options - As for {@link actableEntries}
 * @returns {?{tab: Object, tabItems: Set<string>, aboveItems: Set<string>, keep: Map<string, number>}} Null when there
 *   is no such tab
 */
export function tabSellSets(config, tabId, { drawn, live, topTabPriority }) {
    const found = findTab(config, tabId);
    if (!found) return null;
    if (!hasRuleTab(config.tabs)) {
        return {
            tab: found.tab,
            tabItems: collectTabItems(found.tab),
            aboveItems: collectItemsAboveTab(config, tabId),
            keep: new Map(),
        };
    }
    const bag = bagCounts();
    const sets = (rules) => {
        const view = resolveRuleTabs(config, rules, topTabPriority);
        const tab = findTab(view, tabId).tab;
        const tabItems = tab.waiting ? new Set() : collectTabItems(tab);
        const shares = shareOut(view, bag, topTabPriority);
        const keep = new Map();
        const mine = subtreeIds(tab);
        const byId = new Map();
        const index = (list) => {
            for (const each of list) {
                byId.set(each.id, each);
                index(each.children);
            }
        };
        index(view.tabs);
        for (const [key, share] of shares) {
            let units = 0;
            for (const [id, count] of share.units) {
                if (mine.has(id) && !byId.get(id).gearKeys?.has(key)) units += count;
            }
            if (units > 0) keep.set(key, share.total - units);
            else tabItems.delete(key);
        }
        // A tab that only shares a divided pile does not keep the rest of it from the tabs below
        const freed = (list) =>
            list.map((each) => ({
                ...each,
                items: each.items.filter(
                    (key) => !(keep.has(key) && (each.counts?.has(key) || shares.get(key).units.has(each.id)))
                ),
                children: freed(each.children),
            }));
        const aboveItems = collectItemsAboveTab({ ...view, tabs: freed(view.tabs) }, tabId);
        return { tabItems, aboveItems, keep };
    };
    const held = sets(live);
    const { keep } = held;
    let { tabItems, aboveItems } = held;
    if (drawn !== undefined) {
        const seen = sets(drawn);
        tabItems = new Set([...tabItems].filter((key) => seen.tabItems.has(key)));
        aboveItems = new Set([...aboveItems, ...seen.aboveItems]);
        for (const [key, count] of seen.keep) keep.set(key, Math.max(count, keep.get(key) ?? 0));
    }
    return { tab: found.tab, tabItems, aboveItems, keep };
}
