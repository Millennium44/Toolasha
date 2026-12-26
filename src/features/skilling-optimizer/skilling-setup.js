/**
 * The setups the Optimizer tab can start from: a saved loadout, the gear worn now, or nothing.
 *
 * A choice is a plain key, not the loadout object: the store reloads its objects on every change, and two loadouts may
 * share a name, so only the id says which one was meant.
 */

import loadoutSnapshotLocal from '../combat/loadout-snapshot.js';
import { loadoutSnapshot, dataManager as sharedDataManager } from '../../utils/bundle-bridge.js';
import { attachTalismanBonuses, talismanBonusesOf } from '../../utils/talisman-bonuses.js';
import { gearAbovePlannedLevel, gearRemovedNote } from './skilling-gear-level.js';

/** The key of "the gear worn now, with the skill's own drinks" */
export const WORN_GEAR = 'worn';
export const WORN_GEAR_LABEL = 'Worn gear';

const DRINK_SLOTS = 3;

/** @returns {Object} The loadout store this build reads */
export function loadoutStore() {
    return loadoutSnapshot() || loadoutSnapshotLocal;
}

/**
 * @param {Object} snap - A saved loadout
 * @returns {string} What a choice of it is remembered as
 */
export function loadoutKey(snap) {
    return String(snap.id ?? snap.name);
}

/**
 * @param {string|null} key
 * @returns {Object|null} The loadout a key names, or null when it names none (or it is gone)
 */
export function findLoadout(key) {
    if (!key || key === WORN_GEAR) return null;
    return (
        loadoutStore()
            .getAllSnapshots()
            .find((snap) => loadoutKey(snap) === key) || null
    );
}

/**
 * Whether a saved loadout other than this one wears the item: replacing it here does not free it to be sold.
 * @param {string} itemHrid
 * @param {string|null} exceptKey
 * @returns {boolean}
 */
export function wornByAnotherLoadout(itemHrid, exceptKey) {
    return loadoutStore()
        .getAllSnapshots()
        .some(
            (snap) =>
                loadoutKey(snap) !== exceptKey && (snap.equipment || []).some((item) => item.itemHrid === itemHrid)
        );
}

/**
 * What a skill starts from: its default loadout, else the gear worn now. A combat loadout is never a skill's default.
 * @param {string} skillName
 * @returns {string} A key
 */
export function defaultSetupKey(skillName) {
    const snap = loadoutStore().findSnapshotForSkill?.(actionTypeOf(skillName));
    return snap ? loadoutKey(snap) : WORN_GEAR;
}

/**
 * The gear and teas behind a key, at the levels owned now.
 * @param {string|null} key - Null or a loadout that is gone gives null
 * @param {string} skillName
 * @returns {{equipment: Map<string, {itemHrid: string, enhancementLevel: number}>, teas: Array<string|null>}|null}
 *   A fresh Map each call, with the setup's talisman bonuses tied to it. A loadout that names no teas is worn with
 *   the skill's active ones, as the game does
 */
export function setupFor(key, skillName) {
    if (!key) return null;
    const store = loadoutStore();
    const actionType = actionTypeOf(skillName);
    const active = () =>
        (sharedDataManager()?.getActionDrinkSlots?.(actionType) || []).filter((drink) => drink?.itemHrid);

    if (key === WORN_GEAR) {
        const drinks = store.getSnapshotDrinksForSkill?.(actionType) ?? active();
        return { equipment: plainGear(sharedDataManager()?.getEquipment?.()), teas: teaRow(drinks) };
    }
    const snap = findLoadout(key);
    if (!snap) return null;
    const gear =
        store.equipmentMapOf?.(snap) ??
        new Map(store.resolveEquipment(snap).map((item) => [item.itemLocationHrid, item]));
    const named = (snap.drinks || []).filter((drink) => drink?.itemHrid);
    return { equipment: plainGear(gear), teas: teaRow(named.length ? named : active()) };
}

/**
 * Take off, in place, what the planned level cannot wear.
 * @param {{equipment: Map}} setup
 * @param {string} skillName
 * @param {number} level
 * @returns {string} The line naming what came off, or ''
 */
export function fitToLevel(setup, skillName, level) {
    const removed = gearAbovePlannedLevel(setup.equipment, skillName, level);
    for (const { locationHrid } of removed) setup.equipment.delete(locationHrid);
    return gearRemovedNote(removed, level);
}

/**
 * Two setups that score the same have the same signature.
 * @param {{equipment: Map, teas: Array<string|null>}|null} setup
 * @returns {string|null}
 */
export function setupSignature(setup) {
    if (!setup) return null;
    const gear = [...setup.equipment].map(([slot, item]) => `${slot}=${item.itemHrid}+${item.enhancementLevel || 0}`);
    return JSON.stringify([gear.sort(), setup.teas, talismanBonusesOf(setup.equipment)]);
}

function actionTypeOf(skillName) {
    return `/action_types/${skillName.toLowerCase()}`;
}

function teaRow(drinks) {
    return Array.from({ length: DRINK_SLOTS }, (_, index) => drinks[index]?.itemHrid || null);
}

function plainGear(gear) {
    const plain = new Map();
    for (const [locationHrid, item] of gear || []) {
        if (!item?.itemHrid) continue;
        plain.set(locationHrid, { itemHrid: item.itemHrid, enhancementLevel: item.enhancementLevel || 0 });
    }
    return attachTalismanBonuses(plain, talismanBonusesOf(gear));
}
