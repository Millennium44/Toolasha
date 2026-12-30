/**
 * The upgrade slot of an action panel.
 *
 * A production recipe with an upgrade slot (a staff, a charm) draws its upgrade item from the
 * stack the slot currently shows: one item at one enhancement level. The slot's icon carries the
 * item in its sprite id, and the enhancement badge is present only on an enhanced copy ("+7"),
 * absent on +0. An empty slot shows a warning instead of an item. None of this depends on the
 * game language.
 */

import dataManager from '../core/data-manager.js';
import { getIconHref } from './game-lookups.js';
import { parseItemHash } from './item-hash.js';
import { runningAction } from './combat-actions.js';

const SLOT_SELECTOR = '[class*="SkillActionDetail_upgradeItemSelectorInput"]';

/**
 * @param {Element|null|undefined} panel - An action panel
 * @returns {{present: boolean, itemHrid: string|null, level: number}} `present` is whether the
 *   panel has an upgrade slot at all; `itemHrid` is null when the slot is empty (or unreadable);
 *   `level` is the selected stack's enhancement level (0 when unenhanced)
 */
export function readUpgradeSlot(panel) {
    const slot = panel?.querySelector?.(SLOT_SELECTOR);
    if (!slot) return { present: false, itemHrid: null, level: 0 };

    // No icon at all is an empty slot; an icon this cannot read is an unreadable one, which
    // callers treat as no slot rather than as an empty one
    if (!slot.querySelector('svg use')) return { present: true, itemHrid: null, level: 0 };
    const href = getIconHref(slot, 'items_sprite');
    const tail = href?.split('#')[1];
    if (!tail) return { present: false, itemHrid: null, level: 0 };

    const badge = slot.querySelector('[class*="Item_enhancementLevel"]')?.textContent ?? '';
    const level = Number(/\+\s*(\d+)/.exec(badge)?.[1]) || 0;
    return { present: true, itemHrid: `/items/${tail}`, level };
}

/**
 * The enhancement level a panel's upgrade slot draws from, for stock counts.
 *
 * @param {Element|null|undefined} panel - An action panel
 * @param {string|undefined} upgradeItemHrid - The action's upgrade item
 * @returns {number|null} The selected stack's level; 0 when the action has no upgrade slot, the
 *   panel does not show one, or it names some other item (an unread slot leaves the +0 stack);
 *   `null` when the slot is empty and affords nothing
 */
export function upgradeLevelForPanel(panel, upgradeItemHrid) {
    if (!upgradeItemHrid) return 0;
    const slot = readUpgradeSlot(panel);
    if (slot.present && slot.itemHrid === null) return null;
    if (slot.present && slot.itemHrid === upgradeItemHrid) return slot.level;
    return 0;
}

/**
 * Call back when a panel's upgrade slot shows something else: another item, another enhancement level, emptied or
 * filled. The pick is made in a popup outside the panel, so no click or input in the panel reports it.
 *
 * The whole panel is watched, as the game may replace the slot's node, and with no `attributeFilter`, which never
 * matches the `xlink:href` an icon can carry. Anything that leaves the shown slot as it was is ignored.
 *
 * @param {Element|null|undefined} panel - An action panel
 * @param {() => void} onChange - Redraws what reads the slot
 * @returns {() => void} Stops watching
 */
export function watchUpgradeSlot(panel, onChange) {
    if (!panel || typeof MutationObserver === 'undefined') return () => {};
    const shownNow = () => {
        const { present, itemHrid, level } = readUpgradeSlot(panel);
        return `${present}|${itemHrid}|${level}`;
    };
    let shown = shownNow();
    const observer = new MutationObserver(() => {
        const next = shownNow();
        if (next === shown) return;
        shown = next;
        onChange();
    });
    observer.observe(panel, { childList: true, subtree: true, attributes: true, characterData: true });
    return () => observer.disconnect();
}

/**
 * Enhancement level of the upgrade stack the character's own queued copy of this action draws.
 *
 * Mirrors the action bar's `getProductionUpgradeLevel`: the action names its upgrade stack in
 * `primaryItemHash`, and a hash naming some other item (or none) means the +0 stack. Of several
 * queued copies of the action, the one the game runs first wins (`runningAction`, never `[0]`).
 *
 * @param {string} actionHrid - The panel's action
 * @returns {number} Enhancement level, 0 when no queued copy selects an upgrade stack
 */
export function queuedUpgradeLevel(actionHrid) {
    const upgradeHrid = dataManager.getActionDetails(actionHrid)?.upgradeItemHrid;
    if (!upgradeHrid) return 0;
    const copies = (dataManager.getCurrentActions?.() || []).filter((a) => a?.actionHrid === actionHrid);
    const action = runningAction(copies);
    if (!action?.primaryItemHash) return 0;
    const { itemHrid, level } = parseItemHash(action.primaryItemHash);
    return itemHrid === upgradeHrid && Number.isFinite(level) && level > 0 ? level : 0;
}

export default { readUpgradeSlot, upgradeLevelForPanel, watchUpgradeSlot, queuedUpgradeLevel };
