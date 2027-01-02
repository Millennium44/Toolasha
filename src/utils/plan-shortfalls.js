/**
 * Hand a shortfall to the Craft Planner and say what became of it, for the surfaces an Iron Cow cannot buy from.
 */

import dataManager from '../core/data-manager.js';

/**
 * Save each item's shortfall as a Craft Planner target. A second press raises a target to what is short now and
 * never adds it twice (see the planner's `planStock`). Opens the planner when a target was saved or found.
 *
 * @param {Object} planner - `craftPlannerHandoff()`
 * @param {Map<string, number>} wanted - Item hrid to how many are short
 * @param {string} who - The character who pressed
 * @param {{unrated?: number, sections?: number}} [shown] - Items left out for having no rate, and sections drawn
 * @returns {Promise<string|null>} The line to show, or null when the character changed meanwhile
 */
export async function planShortfalls(planner, wanted, who, { unrated = 0, sections = 1 } = {}) {
    const done = { added: [], raised: [], there: [], fewer: [], paused: [], unmade: [], failed: [] };
    try {
        for (const [itemHrid, count] of wanted) {
            const result = await planner.planStock(itemHrid, count);
            // The rest of the list is the character's who pressed
            if ((dataManager.getCurrentCharacterId?.() ?? null) !== who) return null;
            const name = dataManager.getItemDetails?.(itemHrid)?.name || itemHrid.split('/').pop();
            if (!result) done.failed.push(name);
            else if (result.unmade) done.unmade.push(name);
            else if (result.added) done.added.push(name);
            else if (result.raised) done.raised.push(name);
            else if (result.paused) done.paused.push(name);
            else if (result.covers) done.there.push(name);
            else done.fewer.push(name);
        }
    } catch (error) {
        console.error('[PlanShortfalls] Planning the shortfall failed:', error);
        done.failed.push('the rest');
    }

    const parts = [];
    // The planner is named once; later sentences point back to it
    let named = false;
    const place = () => {
        const words = named ? 'there' : 'in the Craft Planner';
        named = true;
        return words;
    };
    if (done.added.length) {
        parts.push(`Added ${done.added.length} to the Craft Planner.`);
        named = true;
    }
    if (done.raised.length) parts.push(`Raised ${done.raised.length} ${place()}.`);
    if (done.there.length) parts.push(`${done.there.length} already ${place()}.`);
    if (done.fewer.length) parts.push(`Planned for fewer, so change the number there: ${done.fewer.join(', ')}.`);
    if (done.paused.length) parts.push(`Paused ${place()}: ${done.paused.join(', ')}.`);
    if (done.unmade.length) parts.push(`No recipe: ${done.unmade.join(', ')}.`);
    if (done.failed.length) parts.push(`Not saved, press again: ${done.failed.join(', ')}.`);
    if (!wanted.size) {
        const nothing = unrated ? 'Nothing else is short.' : 'Nothing short.';
        parts.push(sections ? nothing : 'Nothing here to plan yet.');
    }
    if (unrated) parts.push(`${unrated} left out: no use rate yet.`);
    const text = parts.join(' ');
    if ([done.added, done.raised, done.there, done.fewer, done.paused].some((list) => list.length)) planner.open(text);
    return text;
}
