/**
 * Production gear left in the bag
 *
 * Which piece belongs to which action, and whether the bag holds one that should be on. The header pill
 * (`equipment-mismatch-warning.js`) says so, and the saved-loadout warning reads the same answer so the two never
 * point different ways.
 */

import dataManager from '../core/data-manager.js';
import { enhancementBonusAt } from './enhancement-multipliers.js';
import { unmetItemRequirements } from './item-requirements.js';

/**
 * The production pieces worth warning about, and what each one is for.
 *
 * `stats` is the claim being made about the piece — the check below requires the
 * game data to carry at least one of them with a positive value before the rule
 * is allowed to fire. Note that the gloves' enhancing bonus is a *speed* stat,
 * not an efficiency one; the data says so and the table follows the data.
 *
 * `pieces` is one family for one slot: the Explorer pieces (test server,
 * 2026-12-19) replace the older ones. A piece the game data does not
 * have is passed over.
 */
export const GEAR_RULES = [
    {
        code: 'production-hat',
        pieces: ['/items/explorers_hat_refined', '/items/explorers_hat', '/items/red_culinary_hat'],
        stats: ['cookingEfficiency', 'brewingEfficiency'],
        actionPrefixes: ['/actions/cooking/', '/actions/brewing/'],
    },
    {
        code: 'production-off-hand',
        pieces: ['/items/explorers_watch_refined', '/items/explorers_watch', '/items/eye_watch'],
        stats: ['cheesesmithingEfficiency', 'craftingEfficiency', 'tailoringEfficiency'],
        actionPrefixes: ['/actions/cheesesmithing/', '/actions/crafting/', '/actions/tailoring/'],
    },
    {
        code: 'production-boots',
        pieces: ['/items/explorers_boots_refined', '/items/explorers_boots', '/items/collectors_boots'],
        stats: ['milkingEfficiency', 'foragingEfficiency', 'woodcuttingEfficiency'],
        actionPrefixes: ['/actions/milking/', '/actions/foraging/', '/actions/woodcutting/'],
    },
    {
        code: 'enhancing-gloves',
        pieces: ['/items/explorers_gloves_refined', '/items/explorers_gloves', '/items/enchanted_gloves'],
        stats: ['enhancingSpeed'],
        actionPrefixes: ['/actions/enhancing'],
    },
];

/**
 * The pieces of a rule whose claim the game's own item data backs.
 *
 * Fails closed: an unknown hrid, a piece with no `equipmentDetail`, or one whose
 * non-combat stats carry none of the rule's bonuses is left out rather than
 * warned about when it no longer helps.
 *
 * @param {Object} rule - An entry of GEAR_RULES
 * @returns {string[]} Item hrids; empty when the data confirms none
 */
export function confirmedPieces(rule) {
    return rule.pieces.filter((itemHrid) => {
        const stats = dataManager.getItemDetails(itemHrid)?.equipmentDetail?.noncombatStats;
        if (!stats || typeof stats !== 'object') return false;
        return rule.stats.some((stat) => Number(stats[stat]) > 0);
    });
}

/**
 * What a copy is worth to a rule: its best claimed bonus at its enhancement level.
 * @param {Object} rule - An entry of GEAR_RULES
 * @param {Object} item - `{itemHrid, enhancementLevel}`
 * @returns {number}
 */
function pieceValue(rule, item) {
    const stats = dataManager.getItemDetails(item.itemHrid)?.equipmentDetail?.noncombatStats || {};
    const base = Math.max(...rule.stats.map((stat) => Number(stats[stat]) || 0));
    const level = Number(item.enhancementLevel) || 0;
    return base * (1 + (level > 0 ? enhancementBonusAt(level) || 0 : 0));
}

/**
 * The bag's copy that should be on instead, or null.
 *
 * Nothing of the family worn: the best wearable copy in the bag. One worn: only a better copy of another piece,
 * because wearing Explorer's Hat with an old Red Culinary Hat in the bag is right and the other way around is not.
 * A higher enhancement of the same piece is left to the player, as it always was.
 * @param {Object} rule - An entry of GEAR_RULES, its pieces confirmed
 * @param {Map} equipment - dataManager.getEquipment()
 * @param {Array|null} inventory - dataManager.getInventory()
 * @returns {Object|null} The inventory row
 */
export function betterInBag(rule, equipment, inventory) {
    if (!Array.isArray(inventory)) return null;
    const worn = [...equipment.values()].find((item) => rule.pieces.includes(item?.itemHrid));
    let best = null;
    for (const item of inventory) {
        if (!rule.pieces.includes(item?.itemHrid) || item.itemHrid === worn?.itemHrid) continue;
        if (item.itemLocationHrid !== '/item_locations/inventory' || !((item.count || 0) > 0)) continue;
        if (unmetItemRequirements(item.itemHrid).length > 0) continue;
        if (!best || pieceValue(rule, item) > pieceValue(rule, best)) best = item;
    }
    if (best && worn && pieceValue(rule, best) <= pieceValue(rule, worn)) return null;
    return best;
}

/**
 * The bag piece the running action is missing.
 * @param {string} actionHrid - The running action
 * @returns {{rule: Object, better: Object}|null}
 */
export function bagPieceNamed(actionHrid) {
    const found = GEAR_RULES.find((rule) => rule.actionPrefixes.some((prefix) => actionHrid.startsWith(prefix)));
    if (!found) return null;
    const rule = { ...found, pieces: confirmedPieces(found) };
    if (!rule.pieces.length) return null;
    const better = betterInBag(rule, dataManager.getEquipment() || new Map(), dataManager.getInventory());
    return better && { rule, better };
}

/**
 * Whether a gear set wears the named piece, or one of its family at least as good.
 * @param {{rule: Object, better: Object}} named - From {@link bagPieceNamed}
 * @param {Map} gear
 * @returns {boolean}
 */
export function wearsAsGood({ rule, better }, gear) {
    return [...gear.values()].some(
        (item) => rule.pieces.includes(item?.itemHrid) && pieceValue(rule, item) >= pieceValue(rule, better)
    );
}
