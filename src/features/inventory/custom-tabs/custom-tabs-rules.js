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
} from './custom-tabs-data.js';

const ITEM_KEY = /^\/items\/[a-z0-9_]+(\+[1-9]\d*)?$/;
const MAX_LABEL = 40;
const MAX_GLYPH = 4;

/** `{characterId, raw, byId}`, or null when no rules are supplied */
let held = null;
let version = 0;
const listeners = new Set();

const playing = () => {
    const id = dataManager.getCurrentCharacterId?.();
    return id === null || id === undefined ? null : String(id);
};

/** @returns {?{id: string, label: string, glyph: string, items: string[]}} The rule made safe, or null */
function cleanRule(rule) {
    if (!rule || typeof rule !== 'object') return null;
    const { id, label, glyph = '', items } = rule;
    if (!isRuleId(id) || !Array.isArray(items)) return null;
    if (typeof label !== 'string' || !label.trim() || label.length > MAX_LABEL) return null;
    if (typeof glyph !== 'string' || [...glyph].length > MAX_GLYPH) return null;
    const keys = items.filter((key) => typeof key === 'string' && ITEM_KEY.test(key));
    return { id, label, glyph, items: [...new Set(keys)] };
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

/** @returns {?Map<string, Object>} The rules supplied for the character playing, by id; null when there are none */
export function liveRules() {
    return held && held.characterId === playing() ? held.byId : null;
}

/** @returns {number} A count that moves whenever the supplied rules do */
export function rulesVersionNow() {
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
            const marked = keys.filter((key) => !takenAbove(key, above) && !isPick(key));
            const missing = supplied.length < marks.size;
            return {
                ...tab,
                items: [...picks, ...marked],
                markKeys: new Set(marked),
                children,
                ...(missing ? { missing } : {}),
                ...(supplied.length === 0 && !picksShown(tab) ? { waiting: true } : {}),
            };
        });
    return { ...config, tabs: filled(config.tabs) };
}

/**
 * The entries a button on a tab may act on: those the tab holds both as it was last drawn and by the live rules.
 * @param {Object} config - The stored config
 * @param {string} tabId
 * @param {{drawn?: ?Map, live: ?Map, topTabPriority: boolean}} options - `drawn` undefined: nothing drawn yet
 * @returns {string[]}
 */
export function actableEntries(config, tabId, { drawn, live, topTabPriority }) {
    const entries = (rules) => {
        const view = resolveRuleTabs(config, rules, topTabPriority);
        const tab = findTab(view, tabId)?.tab;
        return tab ? shownTabEntries(view, tab, { topTabPriority }) : [];
    };
    const now = entries(live);
    if (drawn === undefined || !hasRuleTab(config?.tabs)) return now;
    const seen = new Set(entries(drawn));
    return now.filter((key) => seen.has(key));
}

/**
 * What a bulk sell of a tab takes: the tab's items (child tabs included) and, kept back, those of every tab above.
 * A tab with nothing to fill from (`waiting`) sells nothing, its child tabs included.
 * @param {Object} config - The stored config
 * @param {string} tabId
 * @param {{drawn?: ?Map, live: ?Map, topTabPriority: boolean}} options - As for {@link actableEntries}
 * @returns {?{tab: Object, tabItems: Set<string>, aboveItems: Set<string>}} Null when there is no such tab
 */
export function tabSellSets(config, tabId, { drawn, live, topTabPriority }) {
    const found = findTab(config, tabId);
    if (!found) return null;
    if (!hasRuleTab(config.tabs)) {
        return {
            tab: found.tab,
            tabItems: collectTabItems(found.tab),
            aboveItems: collectItemsAboveTab(config, tabId),
        };
    }
    const sets = (rules) => {
        const view = resolveRuleTabs(config, rules, topTabPriority);
        const tab = findTab(view, tabId).tab;
        return {
            tabItems: tab.waiting ? new Set() : collectTabItems(tab),
            aboveItems: collectItemsAboveTab(view, tabId),
        };
    };
    let { tabItems, aboveItems } = sets(live);
    if (drawn !== undefined) {
        const seen = sets(drawn);
        tabItems = new Set([...tabItems].filter((key) => seen.tabItems.has(key)));
        aboveItems = new Set([...aboveItems, ...seen.aboveItems]);
    }
    return { tab: found.tab, tabItems, aboveItems };
}
