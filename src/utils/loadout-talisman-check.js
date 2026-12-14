/**
 * Loadout talisman checks (test server only)
 *
 * Starting an action re-equips its loadout, talismans included. A loadout can name talismans that will not
 * do what the player expects:
 *  - `deleted`: the id it names is no longer owned (the slot is skipped silently);
 *  - `slot`: the talisman sits in a slot its own belt does not have (a Small belt has one slot);
 *  - `type`: a combat loadout holds a skilling talisman, or a skilling loadout a combat one. The type decides
 *    which kind of action the talisman's lines apply to, so it does nothing for this loadout;
 *  - `duplicate`: a Special line (any line of the game's Special group, combat or skilling) that another slot of the loadout already
 *    carries at an equal or higher grade. A second copy adds nothing (measured), so that line does nothing.
 *
 * The same talisman in several loadouts is normal and is not reported.
 *
 * Fails quiet: anything the data does not settle (talisman list not delivered, belt not in the loadout, belt
 * without a slot count, a talisman type this code does not know) reports nothing rather than a false warning.
 */

import { talismansActive } from './patch-gate.js';
import { parseWearable } from './loadout-equipment.js';
import { BELT_LOCATION, deadSpecialLines } from './talisman-bonuses.js';
import { getItemDetailResolved } from './talisman-belt-aliases.js';
import { talismanMarkerNote } from './talisman-appearance.js';

export const COMBAT_ACTION_TYPE = '/action_types/combat';
const TYPE_COMBAT = '/talisman_types/combat';
const TYPE_SKILLING = '/talisman_types/skilling';

/**
 * @typedef {Object} LoadoutTalismanWarning
 * @property {'deleted'|'slot'|'type'|'duplicate'} code
 * @property {number} slot - The loadout slot (1..3)
 * @property {string} text - Why, in a short sentence
 */

/**
 * Check one loadout's talisman setup.
 * @param {Object} params
 * @param {Object|null} params.loadout - A `characterLoadoutMap` entry (`talismanIdMap`, `wearableMap`, `actionTypeHrid`)
 * @param {Array<Object>|null} params.ownedTalismans - `characterData.characterTalismans`; null when not delivered
 * @param {Object} params.itemDetailMap - Item details from init_client_data
 * @param {Object} [params.modifierDetailMap] - `talismanModifierDetailMap`; without it duplicate Special lines are not checked
 * @returns {LoadoutTalismanWarning[]} Empty off the test server and when all is well
 */
export function checkLoadoutTalismans({ loadout, ownedTalismans, itemDetailMap, modifierDetailMap }) {
    if (!talismansActive()) return [];
    const idMap = loadout?.talismanIdMap;
    if (!idMap || typeof idMap !== 'object' || !Array.isArray(ownedTalismans)) return [];

    const byId = new Map(ownedTalismans.map((row) => [String(row.id), row]));
    const beltHash = loadout.wearableMap?.[BELT_LOCATION];
    const belt = beltHash ? parseWearable(BELT_LOCATION, beltHash) : null;
    const rawSlots = belt
        ? getItemDetailResolved(itemDetailMap, belt.itemHrid)?.equipmentDetail?.combatStats?.talismanSlots
        : undefined;
    const beltSlots = Number.isFinite(rawSlots) && rawSlots > 0 ? Math.floor(rawSlots) : null;
    const wantedType = loadout.actionTypeHrid === COMBAT_ACTION_TYPE ? TYPE_COMBAT : TYPE_SKILLING;
    const wantedName = wantedType === TYPE_COMBAT ? 'combat' : 'skilling';
    const otherName = wantedType === TYPE_COMBAT ? 'skilling' : 'combat';

    const out = [];
    // The talismans that will be worn and apply to this loadout: the duplicate check looks only at these
    const applying = [];
    const ownedBySlot = new Map();
    // " (marker 3)" after the slot, so a warning names the talisman the player marked; the game's icon cannot go in a tooltip
    const noteOf = (row) => (talismanMarkerNote(row) ? ` (${talismanMarkerNote(row)})` : '');
    for (const [slotKey, id] of Object.entries(idMap)) {
        const slot = Number(slotKey);
        if (!Number.isInteger(slot) || slot < 1 || !id) continue;
        const owned = byId.get(String(id));
        if (!owned) {
            out.push({ code: 'deleted', slot, text: `Slot ${slot}: the talisman no longer exists.` });
            continue;
        }
        if (beltSlots !== null && slot > beltSlots) {
            out.push({
                code: 'slot',
                slot,
                text: `Slot ${slot}${noteOf(owned)}: this loadout's belt has ${beltSlots} slot${beltSlots === 1 ? '' : 's'}, so this talisman does nothing.`,
            });
        }
        const type = owned.talismanTypeHrid;
        if ((type === TYPE_COMBAT || type === TYPE_SKILLING) && type !== wantedType) {
            out.push({
                code: 'type',
                slot,
                text: `Slot ${slot}${noteOf(owned)}: a ${otherName} talisman does nothing in a ${wantedName} loadout.`,
            });
        }
        const beltHasSlot = beltSlots === null || slot <= beltSlots;
        if (beltHasSlot && (type === wantedType || (type !== TYPE_COMBAT && type !== TYPE_SKILLING))) {
            applying.push({ slotIndex: slot, modifiers: owned.modifiers });
            ownedBySlot.set(slot, owned);
        }
    }
    for (const dead of deadSpecialLines(applying, modifierDetailMap)) {
        const name = modifierDetailMap?.[dead.hrid]?.name || 'A Special line';
        out.push({
            code: 'duplicate',
            slot: dead.slotIndex,
            text: `Slot ${dead.slotIndex}${noteOf(ownedBySlot.get(dead.slotIndex))}: ${name} does nothing here, since slot ${dead.winnerSlot} already carries it at an equal or higher grade (a second copy of a Special line adds nothing).`,
        });
    }
    return out.sort((a, b) => a.slot - b.slot);
}

/**
 * Warnings that hold for every one of several loadouts (loadouts are told apart by name in the panel, and
 * names are not unique): only what all of them agree on is shown, so a namesake never causes a false warning.
 * @param {LoadoutTalismanWarning[][]} lists
 * @returns {LoadoutTalismanWarning[]}
 */
export function commonWarnings(lists) {
    if (lists.length === 0) return [];
    const [first, ...rest] = lists;
    // The whole warning must match, reason text included: two namesakes can share a code and slot for different
    // causes (a Small and a Medium belt both lack slot 3), and the shown text must hold for the selected one
    return first.filter((w) =>
        rest.every((l) => l.some((x) => x.code === w.code && x.slot === w.slot && x.text === w.text))
    );
}
