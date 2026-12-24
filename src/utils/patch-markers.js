/**
 * Pure, dependency-light markers of the talisman features in the game data, safe to import from a sim worker
 * (no data manager).
 *
 * Talismans: `talismanModifierDetailMap` is the table of every talisman line. The belt hrids were renamed between test builds (BELT_ITEMS vs RENAMED_BELT_ITEMS), so an item
 * hrid is not a stable marker; the line table is what every talisman feature reads and cannot work without.
 * Absent or empty reads as data that has not loaded.
 */

/**
 * @param {Object|null|undefined} modifierDetailMap - `talismanModifierDetailMap` from init_client_data
 * @returns {boolean} True when the game data carries at least one talisman line
 */
export function hasTalismanData(modifierDetailMap) {
    return (
        Boolean(modifierDetailMap) && typeof modifierDetailMap === 'object' && Object.keys(modifierDetailMap).length > 0
    );
}
