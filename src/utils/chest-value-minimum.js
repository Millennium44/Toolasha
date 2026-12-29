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
    "A minimum: anything with no price counts as 0, and a chest counts only the contents priced from real listings or custom prices, not from the game's value map alone.";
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

const ASSUMED_TITLE =
    'An item here cannot be sold, so it is counted at the value Toolasha assumes for it (the untradable cape value setting, plus refining and enhancing): an estimate.';
const ESTIMATED_USE_TITLE =
    'The catalysts used are an estimate: an output of this item is also a bonus drop, so the successes cannot be counted exactly.';
const CONSERVED_TITLE =
    'At least this: Conservation (on the talismans worn now) may have kept some catalysts, which are all counted as spent.';

/**
 * The mark and tooltip for a figure built from chests and tokens.
 * @param {{minimum?: boolean, guess?: boolean, unpricedInput?: boolean, keyGuess?: boolean}} flags - `minimum`: a
 *   chest was valued on real-priced contents alone; `guess`: a guessed dungeon token price is counted in the figure;
 *   `unpricedInput`: a cost input has no price and counted as nothing, so a profit is overstated (not a floor, so
 *   `~`, never `≥`); `keyGuess`: a dungeon key's cost rests on crafting materials priced from the game's value map,
 *   so a profit built on it is an estimate (`~`); `catalystsEstimated`: the catalysts charged are an estimate (`~`)
 * @returns {{prefix: string, title: string}} `prefix` is '' when the figure is whole
 */
export function valueMark({
    minimum = false,
    guess = false,
    unpricedInput = false,
    keyGuess = false,
    assumed = false,
    conserved = false,
    catalystsEstimated = false,
} = {}) {
    if (assumed || conserved) {
        const base = valueMark({ minimum, guess, unpricedInput, keyGuess, catalystsEstimated });
        const title = [base.title, assumed && ASSUMED_TITLE, conserved && CONSERVED_TITLE].filter(Boolean).join(' ');
        const floor = minimum || conserved ? MINIMUM_MARK : GUESS_MARK;
        return { prefix: unpricedInput || keyGuess || catalystsEstimated ? GUESS_MARK : floor, title };
    }
    if (unpricedInput || keyGuess || catalystsEstimated) {
        const parts = [];
        if (catalystsEstimated) parts.push(ESTIMATED_USE_TITLE);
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

/**
 * Which side of an ask/bid figure is a floor. A figure with one `minimum` flag and no per-side ones marks both.
 * @param {{minimum?: boolean, minimumAsk?: boolean, minimumBid?: boolean}} flags
 * @returns {{ask: boolean, bid: boolean}}
 */
export function sideMinimums({ minimum = false, minimumAsk, minimumBid } = {}) {
    return { ask: Boolean(minimumAsk ?? minimum), bid: Boolean(minimumBid ?? minimum) };
}

/**
 * An ask/bid pair as text with each side marked on its own, so a side holding everything is not shown as a floor
 * and a side missing a price is not shown as whole. One mark leads the pair when both sides carry the same one.
 * @param {string} askText - Formatted ask figure
 * @param {string} bidText - Formatted bid figure
 * @param {{minimum?: boolean, minimumAsk?: boolean, minimumBid?: boolean, guess?: boolean, unpricedAsk?: boolean,
 *   unpricedBid?: boolean}} [flags] - As for {@link valueMark}; `unpricedAsk`/`unpricedBid` are its `unpricedInput`
 * @param {string} [separator] - Between the two sides
 * @returns {{text: string, title: string}} The marked pair and its tooltip ('' when both are whole)
 */
export function markedPair(askText, bidText, flags = {}, separator = '/') {
    const sides = sideMinimums(flags);
    const { guess, assumed, conserved, catalystsEstimated } = flags;
    const shared = { guess, assumed, conserved, catalystsEstimated };
    const askMark = valueMark({ ...shared, minimum: sides.ask, unpricedInput: flags.unpricedAsk });
    const bidMark = valueMark({ ...shared, minimum: sides.bid, unpricedInput: flags.unpricedBid });
    const bidPrefix = askMark.prefix === bidMark.prefix ? '' : bidMark.prefix;
    return {
        text: `${askMark.prefix}${askText}${separator}${bidPrefix}${bidText}`,
        // "≥ a/b" reads the same whether one side or both are floors, so the hover says which
        title: [
            ...new Set([askMark.title, bidMark.title].filter(Boolean)),
            ...(sides.ask === sides.bid
                ? []
                : [`Only the ${sides.ask ? 'ask (first)' : 'bid (second)'} figure is short a price.`]),
        ].join(' '),
    };
}
