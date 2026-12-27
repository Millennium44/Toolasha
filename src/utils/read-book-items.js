/**
 * Which ability books of a custom inventory tab the Read books walk can read, and how many of each.
 *
 * Read by two bundles: the tab header (market) asks whether to draw its "Read books" button, and the walk (actions)
 * builds its steps from the same answer. Pure reads of the data manager; no module state, so a copy per bundle is
 * harmless. No price is looked at: choosing the tab is the player's choice.
 */

import dataManager from '../core/data-manager.js';
import { runningAction, runningCombatAction } from './combat-actions.js';
import { heldLoot, lootName } from './open-loot-items.js';

export const BOOK_CATEGORY = '/item_categories/ability_book';
const LINEBREAK_HRID = '__linebreak__';

/** @returns {boolean} Whether the character is fighting: the game does not let a book be read then */
export function isFighting() {
    return Boolean(runningCombatAction(dataManager.getCurrentActions?.()));
}

/**
 * Whether a labyrinth run is going on. Its rooms are fights too, but its one action is not a combat action and does
 * not say whether a room is being fought right now: only the game's own button does.
 * @returns {boolean}
 */
export function isInLabyrinth() {
    const hrid = runningAction(dataManager.getCurrentActions?.() || [])?.actionHrid;
    return String(hrid || '').startsWith('/actions/labyrinth');
}

/**
 * The level of an ability already learned, or null.
 * @param {string} abilityHrid
 * @returns {number|null}
 */
export function abilityLevel(abilityHrid) {
    const owned = dataManager.characterData?.characterAbilities;
    const found = (owned || []).find((ability) => ability?.abilityHrid === abilityHrid);
    return found ? Number(found.level) || 0 : null;
}

/** The first level requirement not met, as words, or ''. Skills not loaded yet leave it to the game */
function missingLevel(requirements) {
    const skills = dataManager.getSkills?.();
    if (!skills?.length) return '';
    for (const { skillHrid, level } of requirements || []) {
        if ((skills.find((skill) => skill.skillHrid === skillHrid)?.level || 0) >= level) continue;
        const name =
            dataManager.getInitClientData?.()?.skillDetailMap?.[skillHrid]?.name ||
            String(skillHrid).replace('/skills/', '');
        return `needs ${name} ${level}`;
    }
    return '';
}

/**
 * What can be read of one book right now: every check the walk makes at a step's arrival and again at the press.
 * @param {string} hrid
 * @returns {{count: number, held: number, abilityHrid: string|null, reason: string}} `count` is 0 when `reason` says
 *   why
 */
export function readableNow(hrid) {
    const details = dataManager.getItemDetails?.(hrid);
    const book = details?.abilityBookDetail;
    const held = heldLoot(hrid);
    const answer = (count, reason) => ({ count, held, abilityHrid: book?.abilityHrid || null, reason });
    if (details?.categoryHrid !== BOOK_CATEGORY || !book?.abilityHrid) return answer(0, 'is not an ability book');
    if (dataManager.isItemLocked?.(hrid, 0)) return answer(0, 'marked Lock');
    if (dataManager.isItemFavorite?.(hrid, 0)) return answer(0, 'marked Favorite');
    if (held <= 0) return answer(0, 'not in the inventory');
    const level = missingLevel(book.levelRequirements);
    if (level) return answer(0, level);
    return answer(held, '');
}

/**
 * Sort a tab's entries, in tab order, into books to read and held books left out (with the reason). Anything that is
 * not an ability book, and a book not held, is not mentioned.
 *
 * @param {Array<string>} entries - The tab's own `items`
 * @returns {{items: Array<{hrid: string, name: string}>, skipped: Array<{hrid: string, name: string, reason: string}>}}
 */
export function classifyBookEntries(entries) {
    const items = [];
    const skipped = [];
    const seen = new Set();
    for (const raw of entries || []) {
        if (typeof raw !== 'string' || !raw || raw === LINEBREAK_HRID || seen.has(raw)) continue;
        seen.add(raw);
        if (dataManager.getItemDetails?.(raw)?.categoryHrid !== BOOK_CATEGORY) continue;
        const { count, held, reason } = readableNow(raw);
        if (count > 0) items.push({ hrid: raw, name: lootName(raw) });
        else if (held > 0) skipped.push({ hrid: raw, name: lootName(raw), reason });
    }
    return { items, skipped };
}

/**
 * Whether a tab holds at least one book the walk could read: the header's test for drawing its button.
 * @param {Array<string>} entries - The tab's own `items`
 * @returns {boolean}
 */
export function hasReadableEntry(entries) {
    return classifyBookEntries(entries).items.length > 0;
}
