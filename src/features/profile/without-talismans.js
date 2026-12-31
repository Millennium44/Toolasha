/**
 * The build score total without its talismans, as every place that shows a total words it.
 */

/**
 * @param {Object|null|undefined} score - Result of `calculateCombatScore`
 * @param {'combat'|'skiller'} scope - Which total
 * @param {function(number): string} [format] - How the site around it writes the total
 * @returns {string} "Without talismans: X", or '' when the talismans are unknown or add nothing
 */
export function withoutTalismansText(score, scope, format = (value) => value.toFixed(1)) {
    const combat = scope === 'combat';
    const share = (combat ? score?.talismanCombat : score?.skillerTalisman) || 0;
    if (!score?.talismanKnown || !(share > 0)) return '';
    const total = (combat ? score.total : score.skillerTotal) || 0;
    const floor = (combat ? score.incomplete : score.skillerIncomplete) ? '≥ ' : '';
    return `Without talismans: ${floor}${format(total - share)}`;
}
