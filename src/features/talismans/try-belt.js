/**
 * Try a belt
 *
 * The talisman tools measure lines on the belt a build wears. With no belt worn they can measure on one the character
 * does not wear: this module lists the belts on offer, picks the one to start on, and says what it costs. Results are
 * then compared with wearing no belt at all.
 *
 * The rules:
 * - A belt already held (in the bag, or worn while the measured build has none) costs nothing and comes first.
 * - Else the cheapest belt the character's levels allow, at +0, by the belt advisor's own quotes (`quoteBelt`): the
 *   lowest one for sale, or the player's own price. The profit pricing mode does not apply: belts trade a few a day, so
 *   the best buy offer is no price anyone sells at (Dragon Belt on 2026-12-24: offers at 20M, for sale at 996M). An
 *   estimate is not a quote, a missing price is never zero, and a level with none for sale never uses the +0 price.
 * - With no quote (or for an Iron Cow, who cannot buy), the lowest belt the levels allow, with no market cost.
 * - No belt the levels allow: nothing is picked for the player, who can still pick one.
 *
 * Nothing is stored and nothing on the character changes: a tried belt only ever goes on a copy of the build.
 */

import dataManager from '../../core/data-manager.js';
import { formatKMB } from '../../utils/formatters.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { beltLabel, resolveBeltHrid } from '../../utils/talisman-belt-aliases.js';
import { BELT_LOCATION, getBeltSlotCount } from '../../utils/talisman-bonuses.js';
import { getItemPriceInfo } from '../../utils/market-data.js';
import { MAX_BELT_LEVEL, listBelts, quoteBelt } from './talisman-belt-advisor.js';

/** Where a sim build (a player DTO) carries its belt */
export const SIM_BELT_SLOT = '/equipment_types/belt';

const INVENTORY = '/item_locations/inventory';

/**
 * @typedef {Object} BeltFacts
 * @property {boolean} isSelf - The measured build is the live character's
 * @property {Array<{hrid: string, level: number, where: 'bag'|'worn'}>} held - Belts the character holds
 * @property {Object<string, number>|null} levels - Skill hrid to level, null when not known
 * @property {boolean} ironCow
 */

/**
 * What the live character holds and may wear. A teammate's bag, levels and game mode are not known here, so nothing of
 * the live character's is applied to them. Read only when a build wears no belt.
 * @param {boolean} isSelf
 * @param {Object} itemDetailMap
 * @returns {BeltFacts}
 */
export function readBeltFacts(isSelf, itemDetailMap) {
    if (!isSelf) return { isSelf: false, held: [], levels: null, ironCow: false };
    const held = [];
    const add = (hrid, level, where) => {
        const resolved = resolveBeltHrid(hrid, itemDetailMap);
        if (getBeltSlotCount({ itemHrid: resolved }, itemDetailMap) > 0) {
            held.push({ hrid: resolved, level: level || 0, where });
        }
    };
    for (const row of dataManager.getInventory?.() || []) {
        if (row?.itemLocationHrid === INVENTORY && row.count > 0) add(row.itemHrid, row.enhancementLevel, 'bag');
    }
    const worn = dataManager.getEquipment?.()?.get?.(BELT_LOCATION);
    if (worn?.itemHrid) add(worn.itemHrid, worn.enhancementLevel, 'worn');
    const skills = dataManager.getSkills?.() || [];
    const levels = skills.length ? Object.fromEntries(skills.map((s) => [s.skillHrid, s.level])) : null;
    return { isSelf: true, held, levels, ironCow: isIronCowCharacter() };
}

/**
 * Whether the character's levels allow a belt.
 * @param {string} hrid
 * @param {Object} itemDetailMap
 * @param {Object<string, number>|null} levels
 * @returns {{usable: boolean|null, needs: Array<{skillHrid: string, level: number, have: number}>, asks: string}}
 *   `usable` null: the belt asks for a level that is not known. `asks`: every requirement in words
 */
export function beltRequirement(hrid, itemDetailMap, levels) {
    const reqs = itemDetailMap?.[hrid]?.equipmentDetail?.levelRequirements || [];
    const asks = reqs.map((r) => `${skillWords(r.skillHrid)} ${r.level}`).join(', ');
    const known = reqs.every((r) => Number.isFinite(levels?.[r.skillHrid]));
    const needs = reqs
        .filter((r) => Number.isFinite(levels?.[r.skillHrid]) && levels[r.skillHrid] < r.level)
        .map((r) => ({ skillHrid: r.skillHrid, level: r.level, have: levels[r.skillHrid] }));
    return { usable: needs.length ? false : known ? true : null, needs, asks };
}

/** @returns {string} "/skills/total_level" as "total level" */
function skillWords(skillHrid) {
    return String(skillHrid || '')
        .split('/')
        .pop()
        .replace(/_/g, ' ');
}

/**
 * Every belt the game lists, smallest first, with what the character's levels say and the ones held.
 * @param {Object} itemDetailMap
 * @param {BeltFacts} facts
 * @returns {Array<Object>} `{hrid, name, slots, base, usable, needs, asks, held: [{level, where}]}`
 */
export function beltChoices(itemDetailMap, facts) {
    return listBelts(itemDetailMap).map((belt) => ({
        ...belt,
        ...beltRequirement(belt.hrid, itemDetailMap, facts.levels),
        held: facts.held.filter((h) => h.hrid === belt.hrid).sort((a, b) => b.level - a.level),
    }));
}

/**
 * What a belt can be bought for now: the lowest one for sale, or the player's own price.
 * @param {string} hrid
 * @param {number} level
 * @param {Function} [priceInfo] - getItemPriceInfo-shaped; injectable for tests
 * @returns {number|null} Null when none is for sale
 */
function buyNowPrice(hrid, level, priceInfo = getItemPriceInfo) {
    return quoteBelt(hrid, level, 'buy', (itemHrid, options) => priceInfo(itemHrid, { ...options, mode: 'ask' }));
}

/**
 * What trying this belt costs.
 * @param {{hrid: string, level: number}} belt
 * @param {BeltFacts} facts
 * @param {Function} [priceInfo] - getItemPriceInfo-shaped; injectable for tests
 * @returns {{kind: 'bag'|'worn'|'ironcow'|'priced'|'unpriced', price: number|null}} A price only for a held belt (0)
 *   or a quoted one
 */
export function triedBeltCost(belt, facts, priceInfo) {
    const own = facts.held.filter((h) => h.hrid === belt.hrid && h.level === belt.level);
    if (own.length) return { kind: own.some((h) => h.where === 'bag') ? 'bag' : 'worn', price: 0 };
    if (facts.ironCow) return { kind: 'ironcow', price: null };
    const price = buyNowPrice(belt.hrid, belt.level, priceInfo);
    return price === null ? { kind: 'unpriced', price: null } : { kind: 'priced', price };
}

/**
 * The belt to start on, or null when the levels allow none. A level that is not known does not rule a belt out.
 * @param {Array<Object>} choices - From {@link beltChoices}
 * @param {BeltFacts} facts
 * @param {Function} [priceInfo]
 * @returns {{hrid: string, level: number}|null}
 */
export function defaultTriedBelt(choices, facts, priceInfo) {
    const allowed = choices.filter((c) => c.usable !== false);
    // `choices` runs from the smallest belt up, so the last one held is the best one
    const own = allowed.filter((c) => c.held.length).pop();
    if (own) return { hrid: own.hrid, level: own.held[0].level };
    if (!allowed.length) return null;
    let best = null;
    if (!facts.ironCow) {
        for (const c of allowed) {
            const price = buyNowPrice(c.hrid, 0, priceInfo);
            // At one price the later (larger) belt is the better buy
            if (price !== null && (!best || price <= best.price)) best = { hrid: c.hrid, price };
        }
    }
    return { hrid: (best || allowed[0]).hrid, level: 0 };
}

/**
 * Put a tried belt on a copy of a sim build.
 * @param {Object} dto - Not changed
 * @param {{hrid: string, level: number}} belt
 * @returns {Object}
 */
export function withTriedBelt(dto, belt) {
    return {
        ...dto,
        equipment: { ...dto.equipment, [SIM_BELT_SLOT]: { hrid: belt.hrid, enhancementLevel: belt.level } },
    };
}

/** @returns {string} The key a tried belt has in stale checks, signatures and saved runs */
export function triedBeltKey(belt) {
    return belt ? `${belt.hrid}@${belt.level}` : '';
}

/**
 * A tried belt with everything a result says about it.
 * @param {{hrid: string, level: number}} belt
 * @param {Object} itemDetailMap
 * @param {BeltFacts} facts
 * @param {Function} [priceInfo]
 * @returns {{hrid: string, level: number, label: string, slots: number, cost: Object, needs: string}}
 */
export function describeTriedBelt(belt, itemDetailMap, facts, priceInfo) {
    return {
        hrid: belt.hrid,
        level: belt.level,
        label: beltLabel(itemDetailMap, belt.hrid, belt.level),
        slots: getBeltSlotCount({ itemHrid: belt.hrid }, itemDetailMap),
        cost: triedBeltCost(belt, facts, priceInfo),
        needs: needsText(beltRequirement(belt.hrid, itemDetailMap, facts.levels)),
    };
}

/** @returns {string} What the character lacks for a belt ("needs total level 1000, you have 812"), or '' */
export function needsText(requirement) {
    return requirement.needs.length
        ? `needs ${requirement.needs.map((n) => `${skillWords(n.skillHrid)} ${n.level}, you have ${n.have}`).join('; ')}`
        : '';
}

/**
 * A tried belt's cost in words, for a sentence.
 * @param {{level: number, cost: {kind: string, price: number|null}}} tried
 * @returns {string}
 */
export function triedCostText(tried) {
    switch (tried.cost.kind) {
        case 'bag':
            return 'you have one in your bag, so it costs nothing';
        case 'worn':
            return 'you wear one now, so it costs nothing';
        case 'ironcow':
            return 'no market cost: an Iron Cow cannot buy it';
        case 'priced':
            return `${formatKMB(tried.cost.price)} coins to buy now`;
        default:
            return `belt price not known: none for sale at +${tried.level}`;
    }
}

/**
 * A tried belt as the Upgrade tab's rows carry it: plain data, with the cost in words.
 * @param {Object|null} tried - From {@link describeTriedBelt}
 * @returns {Object|null}
 */
export function triedBeltForRows(tried) {
    return tried ? { ...tried, costText: triedCostText(tried) } : null;
}

/**
 * The belt the live character would start on, for a caller with no picker on screen.
 * @param {Object} itemDetailMap
 * @returns {Object|null} From {@link describeTriedBelt}; null when their levels allow none
 */
export function startingTriedBelt(itemDetailMap) {
    const facts = readBeltFacts(true, itemDetailMap);
    const belt = defaultTriedBelt(beltChoices(itemDetailMap, facts), facts);
    return belt ? describeTriedBelt(belt, itemDetailMap, facts) : null;
}

/**
 * The picker's note: the cost, then what stands in the way of wearing it.
 * @param {{hrid: string, level: number}} belt
 * @param {Array<Object>} choices
 * @param {BeltFacts} facts
 * @param {Object} tried - From {@link describeTriedBelt}
 * @returns {string}
 */
export function pickerNote(belt, choices, facts, tried) {
    const choice = choices.find((c) => c.hrid === belt.hrid);
    const parts = [triedCostText(tried)];
    if (choice?.held.length && !choice.held.some((h) => h.level === belt.level)) {
        const own = choice.held[0];
        parts.push(`you ${own.where === 'bag' ? 'have' : 'wear'} one at +${own.level}`);
    }
    if (tried.needs) parts.push(tried.needs);
    else if (choice?.usable === null) {
        parts.push(
            `needs ${choice.asks}${facts.isSelf ? ' (your level has not loaded)' : ' (their level is not known here)'}`
        );
    }
    const text = parts.join('; ');
    return `${text[0].toUpperCase()}${text.slice(1)}.`;
}

/**
 * Why no belt was picked, when the levels allow none.
 * @param {Array<Object>} choices - Not empty, none usable
 * @returns {string}
 */
export function noUsableBeltText(choices) {
    const lowest = choices[0];
    return `No belt fits your level yet: ${lowest.name} ${needsText(lowest)}. Pick one to try it anyway.`;
}

/** @returns {number[]} The enhancement levels on offer */
export function triedBeltLevels() {
    return Array.from({ length: MAX_BELT_LEVEL + 1 }, (_, i) => i);
}
