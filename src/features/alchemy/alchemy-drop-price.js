/**
 * The per-unit price an alchemy drop line shows.
 */

/**
 * What one drop actually realizes per unit, the figure its "→ /hr" total is built from.
 * `drop.price` is the raw quote (other readers need it that way); the total beside it is after market
 * tax, or a container's expected value that already paid its contents' tax. Dividing the total by the
 * drops gives the taxed unit price whichever way the drop was priced. A drop that earns nothing (a
 * self-return is counted at 0 so it is not paid twice) has no total to divide, so it keeps showing
 * the price the item is worth.
 * @param {{price: number, revenuePerHour: number, dropsPerHour: number}} drop - A dropRevenues entry
 * @returns {number} Net price per unit, or the raw price when the line earns nothing or has no drops
 */
export function netUnitPrice(drop) {
    if (!(drop.dropsPerHour > 0) || !(drop.revenuePerHour > 0)) return drop.price;
    return drop.revenuePerHour / drop.dropsPerHour;
}
