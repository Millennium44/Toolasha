/**
 * The one meeting point of the price slip check and Bulk Sell, with no imports of its own so neither pulls the other in.
 * Both live in the market library.
 */
export const priceSlipHooks = {
    /** @type {((modal: Element) => string|null)|null} Asked before a press sent through the game's handler */
    hold: null,
    /** @type {((modal: Element, price: number) => boolean)|null} Whether the player was already shown this price */
    agrees: null,
};
