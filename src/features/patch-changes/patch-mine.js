/**
 * What the character logged in now wears, uses, plans and has queued, as the patch panel matches it.
 *
 * The saved plans are read from their stored records rather than through their features, whose modules hold state in
 * other bundles. A record that cannot be read is named, never taken for an empty one.
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { parseItemHash } from '../../utils/item-hash.js';
import { highestOwnedEnhancements, parseWearable, resolveEnhancementLevel } from '../../utils/loadout-equipment.js';

const hrids = (list) => (Array.isArray(list) ? list : []).map((row) => row?.itemHrid ?? row).filter(Boolean);

/** Every monster a combat action can spawn */
function monstersOf(action) {
    const found = new Set();
    const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        if (typeof node.combatMonsterHrid === 'string' && node.combatMonsterHrid) found.add(node.combatMonsterHrid);
        Object.values(node).forEach(walk);
    };
    walk(action?.combatZoneInfo);
    return [...found];
}

/** @returns {Promise<{ok: boolean, value: *}>} A stored record, which may be kept as JSON text */
async function readStored(key) {
    const read = await storage.tryGet(key, 'settings');
    if (!read) return { ok: false, value: null };
    if (typeof read.value !== 'string') return { ok: true, value: read.value ?? null };
    try {
        return { ok: true, value: JSON.parse(read.value) };
    } catch {
        return { ok: false, value: null };
    }
}

/** The Goal Planner's goals and the savings goals, as {kind, hrid, level, target} */
function goalsOf(planner, savings) {
    const roomLevel = (hrid) => dataManager.getHouseRoomLevel(hrid) || 0;
    const room = (hrid, target) => ({ kind: 'room', hrid, level: roomLevel(hrid), target: Number(target) || 0 });
    const goals = [];
    for (const goal of Array.isArray(planner) ? planner : []) {
        if (goal?.type === 'equipment' && goal.itemHrid) goals.push({ kind: 'item', hrid: goal.itemHrid });
        if (goal?.type === 'house' && goal.roomHrid) goals.push(room(goal.roomHrid, goal.targetLevel));
    }
    for (const [key, target] of Object.entries(savings?.targets || {})) {
        if (target) goals.push({ kind: 'item', hrid: target.itemHrid || key.split('::')[0] });
    }
    for (const [hrid, goal] of Object.entries(savings?.abilities || {}))
        if (goal) goals.push({ kind: 'ability', hrid });
    for (const [hrid, goal] of Object.entries(savings?.houses || {}))
        if (goal) goals.push(room(hrid, goal.targetLevel));
    return goals;
}

/**
 * @param {string} characterId - Whose records to read; the live state is the character logged in
 * @returns {Promise<Object>} See the fields below; `unchecked` names what could not be read
 */
export async function collectMine(characterId) {
    const [planner, savings, pinned, alchemyPins] = await Promise.all(
        ['goalPlannerGoals', 'equipmentSavings', 'pinnedActions', 'alchemyItemPins'].map((base) =>
            readStored(`${base}_${characterId}`)
        )
    );
    const unchecked = [];
    if (!planner.ok) unchecked.push('Goal Planner goals');
    if (!savings.ok) unchecked.push('savings goals');
    if (!pinned.ok) unchecked.push('pinned actions');
    if (!alchemyPins.ok) unchecked.push('pinned alchemy items');

    const character = dataManager.characterData || {};
    const owned = highestOwnedEnhancements();
    const loadouts = Object.values(character.characterLoadoutMap || {})
        .filter(Boolean)
        .map((loadout) => ({
            name: loadout.name || 'Unnamed',
            gear: Object.entries(loadout.wearableMap || {})
                .map(([slot, hash]) => parseWearable(slot, hash))
                .filter(Boolean)
                .map((piece) => ({ hrid: piece.itemHrid, level: resolveEnhancementLevel(loadout, piece, owned) })),
            abilities: Object.values(loadout.abilityMap || {}).filter(Boolean),
            consumables: [...hrids(loadout.foodItemHrids), ...hrids(loadout.drinkItemHrids)],
        }));
    const slots = [character.actionTypeFoodSlotsMap, character.actionTypeDrinkSlotsMap];

    return {
        worn: [...dataManager.getEquipment().values()]
            .filter((item) => item?.itemHrid)
            .map((item) => ({ hrid: item.itemHrid, level: item.enhancementLevel || 0 })),
        abilities: dataManager
            .getEquippedAbilities()
            .map((ability) => ability.abilityHrid)
            .filter(Boolean),
        consumables: [...new Set(slots.flatMap((map) => Object.values(map || {}).flatMap(hrids)))],
        loadouts,
        talismans: dataManager
            .getSlottedTalismans()
            .flatMap((talisman) => talisman.modifiers || [])
            .map(({ hrid, grade }) => ({ hrid, grade })),
        skills: new Map((dataManager.getSkills() || []).map((skill) => [skill.skillHrid, skill.level])),
        queue: dataManager
            .getCurrentActions()
            .filter((row) => row?.actionHrid && !row.isDone)
            .map((row) => ({
                actionHrid: row.actionHrid,
                itemHrid: parseItemHash(row.primaryItemHash)?.itemHrid || null,
                alchemy: row.actionHrid.startsWith('/actions/alchemy/'),
                monsters: monstersOf(dataManager.getActionDetails(row.actionHrid)),
            })),
        pinned: (Array.isArray(pinned.value) ? pinned.value : []).filter((hrid) => typeof hrid === 'string'),
        // Kept by action, `{coinify: [hrid], ...}`
        alchemyPins: Object.values(alchemyPins.value || {}).flatMap(hrids),
        held: [...new Set((dataManager.getInventory() || []).filter(({ count }) => count > 0).map((i) => i.itemHrid))],
        goals: goalsOf(planner.value, savings.value),
        unchecked,
    };
}
