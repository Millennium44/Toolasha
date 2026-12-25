/**
 * The error for a build that names an item, ability or house room the game data does not have (renamed or removed
 * since the build was saved). Every panel shows a simulation's error as it is, so it is written for the player:
 * what is missing, and what to do about it.
 * @param {string} hrid - The missing part, e.g. `/items/old_sword`
 * @returns {Error}
 */
export function missingPartError(hrid) {
    const words = String(hrid || '')
        .split('/')
        .pop()
        .split('_')
        .filter(Boolean);
    const name = words.map((word) => word[0].toUpperCase() + word.slice(1)).join(' ');
    const what = name ? `${name} (${hrid})` : 'something with no name';
    return new Error(
        `A build in this run uses ${what}, which is not in the game data. Replace or remove it, then run again.`
    );
}
