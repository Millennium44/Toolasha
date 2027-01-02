/**
 * The built-in mark `loadouts`: the gear the character's saved loadouts wear, as many copies as one loadout needs
 * at once, less the copies worn now. It needs no companion script. Gear only: no food, drinks or abilities.
 *
 * Worked out when asked, from the Loadout Snapshot store. With that feature off, or its store not yet read, there is
 * no rule at all, so a tab filled by it waits rather than reading as empty.
 */

import config from '../../../core/config.js';
import dataManager from '../../../core/data-manager.js';
import loadoutSnapshotLocal from '../../combat/loadout-snapshot.js';
import { loadoutSnapshot } from '../../../utils/bundle-bridge.js';
import { holdKey, loadoutGear } from '../../market/bulk-sell-holds.js';
import { LOADOUT_RULE_ID } from './custom-tabs-data.js';

export { LOADOUT_RULE_ID };

let signature = null;
let rule = null;

/** @returns {?Map<string, number>} Copies to hold by key; null while the loadouts cannot be told */
function wanted() {
    if (!config.getSetting?.('loadoutSnapshot') || dataManager.getIsCharacterSwitching?.() === true) return null;
    const store = loadoutSnapshot?.() || loadoutSnapshotLocal;
    const inventory = dataManager.getInventory?.();
    if (!store?.getAllSnapshots || store.snapshotsReady === false || !inventory) return null;

    const need = new Map();
    for (const snapshot of store.getAllSnapshots()) {
        const mine = new Map();
        for (const piece of loadoutGear(store, snapshot).resolved) {
            const key = holdKey(piece.itemHrid, piece.enhancementLevel);
            mine.set(key, (mine.get(key) || 0) + 1);
        }
        for (const [key, count] of mine) need.set(key, Math.max(count, need.get(key) || 0));
    }
    for (const item of inventory) {
        if (item.itemLocationHrid === '/item_locations/inventory' || !(item.count > 0)) continue;
        const key = holdKey(item.itemHrid, item.enhancementLevel);
        if (need.has(key)) need.set(key, Math.max(0, need.get(key) - item.count));
    }
    return need;
}

/**
 * @returns {?{id: string, label: string, glyph: string, items: string[], counts: Object}} The rule as it stands, the
 *   same object until what it names changes; null while it cannot be told
 */
export function loadoutRule() {
    let need = null;
    try {
        need = wanted();
    } catch (error) {
        console.error('[CustomTabs] Reading the loadouts for their mark failed:', error);
    }
    const items = need ? [...need.keys()].sort() : null;
    const now = items ? JSON.stringify(items.map((key) => [key, need.get(key)])) : null;
    if (now !== signature) {
        signature = now;
        rule = items && {
            id: LOADOUT_RULE_ID,
            label: 'In loadouts',
            glyph: '\u2694',
            items,
            counts: Object.fromEntries(need),
        };
    }
    return rule;
}
