/**
 * Inputs of a Compare zones reuse key that the advisor reads from live character and guild data rather than
 * from the build or the options. Kept out of combat-sim-ui.js so each can be tested on its own.
 */

import dataManager from '../../core/data-manager.js';
import { isStarterAbility } from '../../utils/ability-cost-calculator.js';
import { readTokenCreditExchange, hydrateTokenExchangeCaptures } from '../guild/guild-token-value.js';

/** The share of a level's experience that moves the key, where that is more than one book */
const BOOK_STEP_SHARE = 0.01;

/**
 * One owned ability as a Compare zones reuse-key entry: its level, and its experience since that level in steps of
 * one book or a hundredth of the level, whichever is more.
 *
 * `explainAbilityCandidateCost` (upgrade-advisor.js) prices `ceil((targetXp - xp) / xpPerBook)` books from the
 * experience on the owned ability, and equipped abilities gain a fraction of a book on every fight. Raw experience
 * in the key would make every zone read as changed (the #547 bug); whole books move it only when a book's worth
 * has been gained. The count the cost function uses is a ceiling taken against each row's own target, so a
 * step's edge is not exactly where a row's book count steps: a row can lag by at most one book, or a hundredth of
 * a level where that is more. The level floor stands in for a position below it, as the cost function does.
 * @param {Object} entry - A `characterAbilities` entry (`abilityHrid`, `level`, `experience`)
 * @returns {string}
 */
export function abilityBookKey(entry) {
    const level = Math.floor(Number(entry?.level) || 0);
    const perBook = isStarterAbility(String(entry?.abilityHrid || '')) ? 50 : 500;
    const table = dataManager.getInitClientData?.()?.levelExperienceTable;
    const floor = Number(table?.[level]) || 0;
    const span = (Number(table?.[level + 1]) || 0) - floor;
    // At a high level one book is a tiny part of the cost: a hundredth of the level, when that is more than a book
    const step = Math.max(perBook, span * BOOK_STEP_SHARE);
    const xp = Math.max(Number(entry?.experience) || 0, floor);
    return `${entry?.abilityHrid}|${level}|${Math.floor((xp - floor) / step)}`;
}

/**
 * The live character's books as the reuse key reads them, sorted.
 * @returns {string[]}
 */
export function abilityBookKeys() {
    const read = (dataManager.characterData?.characterAbilities || []).map((entry) => abilityBookKey(entry));
    return [...read, ...heldBookKeys()].sort();
}

/**
 * The ability books in the bag, one entry per book with its count. An ability row's cost takes the held books off
 * what it buys (`heldBookCount`), so buying or reading a book moves every row of that ability, whether or not the
 * ability is learned. Listed copies are not held, as in `heldBookCount`.
 * @returns {string[]}
 */
export function heldBookKeys() {
    const details = dataManager.getInitClientData?.()?.itemDetailMap || {};
    const held = new Map();
    for (const item of dataManager.getInventory?.() || []) {
        if (item?.itemLocationHrid !== '/item_locations/inventory' || !details[item.itemHrid]?.abilityBookDetail)
            continue;
        held.set(item.itemHrid, (held.get(item.itemHrid) || 0) + (Number(item.count) || 0));
    }
    return [...held.entries()].filter(([, count]) => count > 0).map(([hrid, count]) => `held|${hrid}|${count}`);
}

/**
 * The guild inputs a shrine row reads that no build carries: the guild's shrine building levels (the cap and
 * `needsShrineLevel`, read through `getGuildBuildingLevel`) and the token to credit exchange the token cost is
 * valued at (client data, the readings taken off the Guild Shop dialog, the game's per-color table, the rate
 * setting), read the way the advisor reads them (`defaultRates`). The credit prices are in the price stamp.
 * @returns {{buildings: string[], exchange: string[]}}
 */
export function guildZoneInputs() {
    const levels = dataManager.guildBuildingLevelMap || {};
    const buildings = Object.keys(levels)
        .sort()
        .map((hrid) => `${hrid}|${Math.floor(Number(levels[hrid]) || 0)}`);
    let exchange = [];
    try {
        exchange = (readTokenCreditExchange({ defaultRates: true }).exchanges || [])
            .map((e) => `${e.creditItemHrid || ''}|${e.creditsPerToken}|${e.via}`)
            .sort();
    } catch (error) {
        console.error('[ZoneRunKey] Could not read the guild token exchange:', error);
    }
    return { buildings, exchange };
}

/**
 * Load the stored Guild Shop readings so a key built now matches the one the run builds after the advisor
 * loads them itself; the key reads memory and the advisor awaits the same load first.
 * @returns {Promise<void>}
 */
export async function loadZoneRunInputs() {
    await hydrateTokenExchangeCaptures();
}
