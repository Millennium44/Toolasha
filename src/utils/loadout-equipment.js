/**
 * Pure helpers for what a saved loadout actually equips.
 *
 * Split out of `features/combat/loadout-snapshot.js` so a caller outside the
 * combat bundle can answer "what level of this item would that loadout wear"
 * without importing that module's snapshot store — a module-level cache with
 * its own WebSocket subscription — across a bundle boundary (see
 * `scripts/check-bundle-sharing.mjs`, which polices exactly that). These three
 * functions hold no state of their own: `highestOwnedEnhancements` reads
 * whatever inventory it is handed (or the live one, as a default) and returns
 * a fresh Map every call; the other two are pure over their arguments. A
 * second inlined copy in another bundle is only weight, never a second truth.
 *
 * `loadout-snapshot.js` re-exports `highestOwnedEnhancements` and
 * `resolveEnhancementLevel` for its own existing callers/tests; new code
 * should import from here.
 */

import dataManager from '../core/data-manager.js';

/**
 * Parse a wearable hash string into itemLocationHrid, itemHrid, and enhancementLevel.
 * Format: "characterId::/item_locations/location::/items/item_hrid::enhancementLevel"
 * Empty string means no item in that slot.
 * @param {string} itemLocationHrid - The equipment slot key (e.g. "/item_locations/body")
 * @param {string} wearableHash - The wearable hash value
 * @returns {{ itemLocationHrid: string, itemHrid: string, enhancementLevel: number }|null}
 */
export function parseWearable(itemLocationHrid, wearableHash) {
    if (!wearableHash) return null;

    const parts = wearableHash.split('::');
    const itemHrid = parts.find((p) => p.startsWith('/items/'));
    if (!itemHrid) return null;

    const lastPart = parts[parts.length - 1];
    const enhancementLevel = !lastPart.startsWith('/') ? parseInt(lastPart, 10) || 0 : 0;

    return { itemLocationHrid, itemHrid, enhancementLevel };
}

/**
 * The best enhancement level owned of every item, from the inventory.
 *
 * Equipped pieces are in `characterItems` alongside the loose ones, so this
 * covers what is worn as well as what is in the bag — which is what "highest
 * owned" means to the game.
 *
 * @param {Array<Object>} [items] - Defaults to the live inventory
 * @returns {Map<string, number>} Item hrid → highest enhancement level owned
 */
export function highestOwnedEnhancements(items) {
    const inventory = items || dataManager.characterItems || dataManager.characterData?.characterItems || [];
    const highest = new Map();
    for (const item of inventory) {
        // Equipped items don't reliably carry a count field the way stacked
        // inventory items do — requiring count > 0 dropped them, letting a
        // lower-enhancement duplicate in the bag outrank the actually-equipped
        // higher copy. Skip only an explicit zero (a stack that was consumed).
        if (!item?.itemHrid || item.count === 0) continue;
        const level = item.enhancementLevel || 0;
        if (!highest.has(item.itemHrid) || level > highest.get(item.itemHrid)) {
            highest.set(item.itemHrid, level);
        }
    }
    return highest;
}

/**
 * What one slot of a loadout is really wearing.
 *
 * A loadout pinned with "use exact enhancement" wears what it says. Every other
 * loadout wears the best copy owned, so a stored level is a stale reading of
 * that rather than a fact — it is the level at the moment the loadout was last
 * saved, and neither enhancing the item since nor selling that copy rewrites it.
 *
 * The stored level stands in only when no copy is known: an inventory that has not
 * arrived yet is an empty map, and dropping a known +10 to 0 on the strength of it
 * would be worse than the staleness this is here to fix.
 *
 * @param {Object} snapshot - The loadout (or a raw `characterLoadoutMap` entry
 *   — both carry `useExactEnhancement`)
 * @param {Object} equip - One parsed equipment entry ({itemHrid, enhancementLevel})
 * @param {Map<string, number>} owned - From `highestOwnedEnhancements`
 * @returns {number} Enhancement level
 */
export function resolveEnhancementLevel(snapshot, equip, owned) {
    const stored = equip?.enhancementLevel || 0;
    if (snapshot?.useExactEnhancement) return stored;
    const highest = owned?.get(equip?.itemHrid);
    return highest === undefined ? stored : highest;
}

const HAND_SLOTS = ['/item_locations/main_hand', '/item_locations/off_hand'];
const TWO_HAND_SLOT = '/item_locations/two_hand';

/**
 * The gear worn after a loadout is put on over what is worn now (measured live): the slots the loadout names take its
 * pieces, every slot it leaves blank keeps the worn piece. A two-handed piece takes both hands, and a one-hand or
 * off-hand piece puts a worn two-hander away.
 *
 * `worn` must be the gear of the character the loadout belongs to.
 *
 * @param {Map<string, Object>|null|undefined} worn - itemLocationHrid to item
 * @param {Array<Object>} pieces - The loadout's pieces, each with its itemLocationHrid
 * @param {Object} [itemDetailMap] - For which pieces are two-handed
 * @returns {Map<string, Object>} A new Map
 */
export function overlayLoadoutOnWorn(worn, pieces, itemDetailMap) {
    const twoHanded = (item) => itemDetailMap?.[item?.itemHrid]?.equipmentDetail?.type === '/equipment_types/two_hand';
    const gear = new Map(worn || []);
    const named = new Set(pieces.map((piece) => piece.itemLocationHrid));
    const both = named.has(TWO_HAND_SLOT) || pieces.some(twoHanded);
    const hand = pieces.some((piece) => HAND_SLOTS.includes(piece.itemLocationHrid) && !twoHanded(piece));
    for (const [slot, item] of gear) {
        if (named.has(slot)) continue;
        const inHands = HAND_SLOTS.includes(slot) || slot === TWO_HAND_SLOT;
        if ((both && inHands) || (hand && (slot === TWO_HAND_SLOT || twoHanded(item)))) gear.delete(slot);
    }
    for (const piece of pieces) gear.set(piece.itemLocationHrid, piece);
    return gear;
}

const COMBAT_ACTION_TYPE = '/action_types/combat';

/**
 * The combat loadout a saved "Combat Simulator: Default loadout" name stands for. A name that is not one of the
 * combat loadouts (an All Skills or skilling one saved earlier, or one since deleted) stands for none.
 * @param {Array<Object>} snapshots - Saved loadouts
 * @param {string} name - The setting's value
 * @returns {Object|null} The snapshot
 */
export function savedCombatLoadout(snapshots, name) {
    if (!name) return null;
    return (snapshots || []).find((s) => s.actionTypeHrid === COMBAT_ACTION_TYPE && s.name === name) ?? null;
}

/**
 * The loadout a combat estimate wears when nothing was picked for it: the setting's, else the game's default combat
 * loadout, else none (what is worn now).
 * @param {{getAllSnapshots: Function, findSnapshotForSkill?: Function}} store - The loadout store
 * @param {string} saved - The "Combat Simulator: Default loadout" setting's value
 * @returns {{snapshot: Object|null, source: 'setting'|'default'|'worn'}}
 */
export function resolveCombatLoadout(store, saved) {
    const set = savedCombatLoadout(store.getAllSnapshots(), saved);
    if (set) return { snapshot: set, source: 'setting' };
    const byDefault = store.findSnapshotForSkill?.(COMBAT_ACTION_TYPE) ?? null;
    if (byDefault) return { snapshot: byDefault, source: 'default' };
    return { snapshot: null, source: 'worn' };
}
