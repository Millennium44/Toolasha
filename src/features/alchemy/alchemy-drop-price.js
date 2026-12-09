/**
 * The per-unit price an alchemy drop line shows.
 */

/**
 * What one drop actually realizes per unit, the figure its "→ /hr" total is built from.
 * `drop.price` is the raw quote (other readers need it that way); the total beside it is after market
 * tax, or a container's expected value that already paid its contents' tax. Dividing the total by the
 * drops gives the taxed unit price whichever way the drop was priced.
 * @param {{price: number, revenuePerHour: number, dropsPerHour: number}} drop - A dropRevenues entry
 * @returns {number} Net price per unit, or the raw price when there are no drops to divide by
 */
export function netUnitPrice(drop) {
    return drop.dropsPerHour > 0 && Number.isFinite(drop.revenuePerHour)
        ? drop.revenuePerHour / drop.dropsPerHour
        : drop.price;
}
