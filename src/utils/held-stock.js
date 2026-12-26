/**
 * How a held stack counts against an hourly use, for the volume cap's buying side.
 */

/** A held stack is spread over this many hours of running: what is held counts, in full, towards one day's use */
export const HELD_STOCK_HOURS = 24;

/**
 * Whether held stock covers a day of a bought item's use, so the market is not asked about it.
 * @param {{unitsPerHour: number, held?: number}} bought
 * @returns {boolean}
 */
export function heldCoversBuy(bought) {
    return (Number(bought.held) || 0) >= (Number(bought.unitsPerHour) || 0) * HELD_STOCK_HOURS;
}
