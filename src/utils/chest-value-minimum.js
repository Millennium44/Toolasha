/**
 * How a screen reports a chest whose contents are not all priced from real orders.
 *
 * A content priced only from the game's value map (`estimated`) is a guess: the map follows the book, so one
 * lone order on a thin book can set it. A chest holding one is therefore valued on its real-priced contents
 * alone (`calculateFirmContainerValue`) and the figure is flagged a minimum, as the Combat Sim does. Pure
 * functions with no state, shared by the loot log and the dungeon ROI board so both apply one rule.
 */

/** Prefix for a figure that is a lower bound */
export const MINIMUM_MARK = '≥ ';
/** Prefix for a figure that counts a guessed price but is otherwise whole */
export const GUESS_MARK = '~';

const MINIMUM_TITLE =
    "A minimum: a chest counts only the contents priced from real listings or custom prices. Contents priced only from the game's value map, or with no price at all, are left out.";
const GUESS_TITLE = "Counts a dungeon token priced from the game's value map, not from a live listing.";
const KEY_GUESS_TITLE =
    "A dungeon key is costed from crafting materials priced from the game's value map, not from live listings, so the cost is an estimate.";
const UNPRICED_INPUT_TITLE = 'An input has no price, so its cost is left out: the real profit is lower than this.';

/**
 * What one chest is worth to a total, and whether that is a minimum.
 *
 * - Any estimated content (or a nested chest holding one): the firm value, which is 0 when every content is
 *   estimated. It is a minimum and never falls through to the chest's own market price, because the chest was
 *   opened, not sold.
 * - Otherwise a positive expected value stands; it is a minimum only when some content has no price at all.
 * - Otherwise null: nothing priced the chest, so the caller falls back to its own rule (the market price).
 *
 * The figure is already net of market tax, so callers never tax it again.
 *
 * @param {{expectedValue?: number, estimatedCount?: number, isPartial?: boolean}|null|undefined} evData -
 *   From `calculateExpectedValue`
 * @param {() => number|null} firmValueOf - The chest's `calculateFirmContainerValue`; only called when needed
 * @returns {{value: number, minimum: boolean}|null}
 */
export function describeChestValue(evData, firmValueOf) {
    if (!evData) return null;
    if (evData.estimatedCount > 0) {
        const firm = Number(firmValueOf());
        return { value: Number.isFinite(firm) && firm > 0 ? firm : 0, minimum: true };
    }
    if (evData.expectedValue > 0) return { value: evData.expectedValue, minimum: Boolean(evData.isPartial) };
    return null;
}

/**
 * The mark and tooltip for a figure built from chests and tokens.
 * @param {{minimum?: boolean, guess?: boolean, unpricedInput?: boolean, keyGuess?: boolean}} flags - `minimum`: a
 *   chest was valued on real-priced contents alone; `guess`: a guessed dungeon token price is counted in the figure;
 *   `unpricedInput`: a cost input has no price and counted as nothing, so a profit is overstated (not a floor, so
 *   `~`, never `≥`); `keyGuess`: a dungeon key's cost rests on crafting materials priced from the game's value map,
 *   so a profit built on it is an estimate (`~`)
 * @returns {{prefix: string, title: string}} `prefix` is '' when the figure is whole
 */
export function valueMark({ minimum = false, guess = false, unpricedInput = false, keyGuess = false } = {}) {
    if (unpricedInput || keyGuess) {
        const parts = [];
        if (unpricedInput) parts.push(UNPRICED_INPUT_TITLE);
        if (keyGuess) parts.push(KEY_GUESS_TITLE);
        if (minimum) parts.push(MINIMUM_TITLE);
        if (guess) parts.push(GUESS_TITLE);
        return { prefix: GUESS_MARK, title: parts.join(' ') };
    }
    if (minimum) return { prefix: MINIMUM_MARK, title: guess ? `${MINIMUM_TITLE} ${GUESS_TITLE}` : MINIMUM_TITLE };
    if (guess) return { prefix: GUESS_MARK, title: GUESS_TITLE };
    return { prefix: '', title: '' };
}
