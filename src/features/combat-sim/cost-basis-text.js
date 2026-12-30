import { formatKMB } from '../../utils/formatters.js';
import { mirrorsToBuy } from '../../utils/mirror-route.js';

/**
 * The mirrors a build spends, by count: the route's built copies can use mirrors of their own.
 * @param {{mirrorPrice: number, mirrorCount?: number}|undefined} mirror - A ladder's `mirror`
 * @returns {string} Plain text, e.g. "3 Philosopher's Mirrors at 1.2B each"
 */
function mirrorsPhrase(mirror) {
    const count = mirrorsToBuy(mirror?.mirrorCount);
    const each = formatKMB(mirror?.mirrorPrice);
    return count > 1 ? `${count} Philosopher's Mirrors at ${each} each` : `a ${each} Philosopher's Mirror`;
}

/**
 * The clause naming the held copies a mirror build uses as inputs instead of buying them.
 * @param {number[]|undefined} heldLevels - Levels of the held copies used
 * @returns {string} Plain text, empty when none are used
 */
function heldMirrorInputsNote(heldLevels) {
    if (!Array.isArray(heldLevels) || heldLevels.length === 0) return '';
    return `, using the ${heldLevels.map((level) => `+${level}`).join(' and ')} you hold`;
}

/**
 * The clause for a held copy a build spends out of another loadout: its resale is part of the total, and
 * without this the parts named fall short of it.
 * @param {number|undefined} forfeit - Resale given up, already inside the price
 * @returns {string} Plain text, empty when no such copy is used
 */
function claimedCopyNote(forfeit) {
    return forfeit > 0 ? ` + ${formatKMB(Math.round(forfeit))} resale of a copy another loadout wears` : '';
}

/**
 * Held levels a mirror uses that are not already named by the forgone-sale sentence (a worn piece the row
 * takes off is named there), so the "using the +10 you hold" note never repeats it.
 * @param {number[]|undefined} heldLevels - Levels of the held copies used
 * @param {Array<{enhancementLevel: number}>|undefined} forgone - `costDetail.forgone`
 * @returns {number[]}
 */
function unnamedHeldLevels(heldLevels, forgone) {
    const named = (forgone || []).map((entry) => entry.enhancementLevel);
    const left = [];
    for (const level of heldLevels || []) {
        const at = named.indexOf(level);
        if (at >= 0) named.splice(at, 1);
        else left.push(level);
    }
    return left;
}

/**
 * The sentence for a mirror route that spends the row's own worn piece: what is paid, what sale that
 * gives up, and the two together. The Cost stays the cash figure (the lost sale is the missing credit).
 * @param {Array<{name: string, enhancementLevel: number, value: number}>|undefined} forgone - `costDetail.forgone`
 * @param {number|null} pay - What the route pays (the gross)
 * @returns {string} Plain text starting with a space, empty when nothing is given up
 */
export function forgoneSentence(forgone, pay) {
    if (!forgone?.length || !Number.isFinite(pay)) return '';
    const given = forgone.reduce((sum, entry) => sum + (Number.isFinite(entry.value) ? entry.value : 0), 0);
    const used = forgone.map((entry) => `+${entry.enhancementLevel} ${entry.name}`).join(' and ');
    return ` You pay ${money(pay)} and use your ${used}, giving up ${money(given)} of sale: ${money(pay + given)} in all.`;
}

/**
 * The one-line account of a laddered price: which copy it enhances from, and
 * whether a fresh base is in the figure.
 * @param {Object} ladder - `costDetail.ladder` from the advisor
 * @param {number|null} [total] - The row's figure, to name in the sentence
 * @returns {string} Plain text
 */
export function ladderSentence(ladder, total = null, detail = null) {
    if (!ladder) return '';
    const forgone = detail?.forgone;
    const gives = forgoneSentence(forgone, total);
    // A route that sells the replaced piece lands on the Cost through the resale, so the sentence says so
    const resale = ladder.mirror || ladder.refine?.mirror ? resaleClause(detail) : '';
    if (ladder.mirror) {
        return (
            `Mirror a +${ladder.toLevel - 1} and a +${ladder.toLevel - 2} copy into a +${ladder.toLevel} with ` +
            mirrorsPhrase(ladder.mirror) +
            (Number.isFinite(total) && !gives ? ` for ${formatKMB(total)}` : '') +
            heldMirrorInputsNote(unnamedHeldLevels(ladder.mirror.heldLevels, forgone)) +
            (gives ? '' : resale) +
            '.' +
            gives +
            (gives && resale ? `${resale.replace(/^,\s*/, ' Also ')}.` : '')
        );
    }
    if (ladder.refine?.mirror) {
        return (
            `Mirror a +${ladder.toLevel - 1} and a +${ladder.toLevel - 2} base copy into a +${ladder.toLevel} ` +
            `(${formatKMB(ladder.refine.mirror.baseCost)} with ${mirrorsPhrase(ladder.refine.mirror)}` +
            `${heldMirrorInputsNote(unnamedHeldLevels(ladder.refine.mirror.heldLevels, forgone))}), then refine it: ` +
            `${(ladder.refine.lines || []).join(' + ')} = ${formatKMB(ladder.refine.materialCost)}.` +
            gives +
            (resale ? `${resale.replace(/^,\s*/, ' Also ')}.` : '')
        );
    }
    if (ladder.refine) {
        const where = ladder.fromEquipped ? 'the one you are wearing' : 'your spare';
        const enhance =
            ladder.refine.enhanceCost > 0
                ? `, then enhance the star item +${ladder.fromLevel} to +${ladder.toLevel} for ` +
                  `${formatKMB(ladder.refine.enhanceCost)}`
                : '';
        return (
            `Refine ${where} +${ladder.fromLevel} (all levels transfer): ` +
            `${(ladder.refine.lines || []).join(' + ')} = ${formatKMB(ladder.refine.materialCost)}${enhance}` +
            `${resaleClause(detail)}.`
        );
    }
    // A spare another loadout wears is not a free one: using it takes it off that loadout, which gives up its resale
    const forfeitNote = ladder.claimed ? `; using it gives up its resale, ${formatKMB(ladder.claimedForfeit)}` : '';
    if (ladder.alreadyHeld) {
        // Nothing is bought, but the piece taken off is still sold, and that sale is what the Cost shows
        const sold = resaleClause(detail);
        if (ladder.claimed) {
            return `You hold a spare at +${ladder.fromLevel}, which meets +${ladder.toLevel}, but another loadout wears it${forfeitNote}${sold}.`;
        }
        if (ladder.owned) return `You already own it at +${ladder.fromLevel}, which meets +${ladder.toLevel}${sold}.`;
        return `You already hold a spare at +${ladder.fromLevel}, which meets +${ladder.toLevel}${sold}.`;
    }
    const span =
        `Enhance from +${ladder.fromLevel} to +${ladder.toLevel}` +
        (Number.isFinite(total) ? ` for ${formatKMB(total)}` : '');
    const credit = resaleClause(detail);
    if (ladder.fresh) {
        const stonesOnly = ladder.baseStonesOnly
            ? ' (the refinement stones alone: your Untradable capes setting counts the base cape as nothing)'
            : '';
        return `${span}: you hold no spare copy, so this includes a fresh base at ${formatKMB(ladder.baseCost)}${stonesOnly}${credit}.`;
    }
    if (ladder.fromEquipped) return `${span}, on the copy you are wearing${credit}.`;
    if (ladder.claimed) return `${span}, on a spare copy another loadout wears${forfeitNote}${credit}.`;
    return `${span}, on the spare copy you hold${credit}.`;
}

const money = (value) => formatKMB(Math.round(value));

/**
 * The mirrors a build spends, in a short form.
 * @param {{mirrorPrice: number, mirrorCount?: number}|undefined} mirror - A ladder's `mirror`
 * @returns {string} Plain text, e.g. "2 Philosopher's Mirrors (612.5M each)"
 */
function mirrorsShort(mirror) {
    const count = mirrorsToBuy(mirror?.mirrorCount);
    const each = formatKMB(mirror?.mirrorPrice);
    return count > 1 ? `${count} Philosopher's Mirrors (${each} each)` : `a Philosopher's Mirror (${each})`;
}

/**
 * The resale clause that follows a gross figure: what comes back from the piece the purchase
 * replaces, so the reader sees how the Cost cell is reached. Empty when no resale is credited.
 * @param {Object} detail - `costDetail`
 * @param {boolean} market - True for a listing purchase, which reads "sell ... after tax"
 * @returns {string} Plain text starting with a comma, or empty
 */
function creditClause(detail, market) {
    const credits = detail.credits || [];
    const priced = credits.filter((credit) => Number.isFinite(credit.price) && credit.price > 0 && !credit.noSalePrice);
    const unsold = credits.filter((credit) => credit.noSalePrice);
    let out = '';
    if (Number.isFinite(detail.net) && Number.isFinite(detail.gross) && detail.net !== detail.gross) {
        const amount = Number.isFinite(detail.credit) && detail.credit > 0 ? detail.credit : detail.gross - detail.net;
        const levels = priced.map((credit) => `+${credit.enhancementLevel}`).join(' and ');
        out += market
            ? `, sell your ${levels || 'current piece'} for ${money(amount)} after tax = ${money(detail.net)}`
            : `, less ${money(amount)}${levels ? ` for your ${levels} sold` : ' resale'} = ${money(detail.net)}`;
        // `freedCreditCapped`: the pieces an enhance frees, held to what the row costs in the same way
        if (detail.creditCapped || detail.freedCreditCapped) out += ' (resale capped at the purchase)';
    }
    const levelsOf = (entries) => entries.map((credit) => `+${credit.enhancementLevel}`).join(' and ');
    const unbid = unsold.filter((credit) => credit.noBuyers);
    const unquoted = unsold.filter((credit) => !credit.noBuyers);
    if (unbid.length) out += `, no buyers for your ${levelsOf(unbid)}, so nothing back`;
    if (unquoted.length) out += `, nothing credited for your ${levelsOf(unquoted)} (no sale price)`;
    return out;
}

/**
 * The hover sentence for pieces a row takes off that nobody is bidding on.
 * @param {Object|null} detail - `costDetail`
 * @returns {string} Plain text, empty when every piece has a buyer
 */
export function noBuyersSentence(detail) {
    const unbid = (detail?.credits || []).filter((credit) => credit.noBuyers);
    if (!unbid.length) return '';
    const names = unbid.map((credit) => `+${credit.enhancementLevel} ${credit.name}`).join(' and ');
    return `No buyers for your ${names}, so nothing back.`;
}

/**
 * {@link creditClause} for a Details sentence: the resale that lands a gross figure on the Cost.
 * @param {Object|null} detail - `costDetail`
 * @returns {string} Plain text starting with a comma, or empty
 */
export function resaleClause(detail) {
    return detail ? creditClause(detail, false) : '';
}

/**
 * A compact account of how a gold row's Cost cell was reached, for the all-fights detail: one idea per
 * line, short figures, the basis folded into the wording. Long titles ride in `title` for a tooltip.
 * Never says "buy" for something enhanced, refined or mirror-built, and a held spare buys nothing.
 * @param {Object} detail - `costDetail` from the advisor (already checked to agree with the Cost cell)
 * @param {Object} [options] - Wording inputs
 * @param {string} [options.basisTitle] - Long title of the cost basis, for the first line's tooltip
 * @param {string} [options.keptWhy] - Short reason a kept piece is not sold
 * @param {string} [options.keptTitle] - Full wording (settings hint included) for the kept line's tooltip
 * @param {number} [options.fromLevel] - Candidate's current level, for a path with no ladder
 * @param {number} [options.toLevel] - Candidate's target level
 * @param {boolean} [options.isEnhancement] - The candidate enhances a piece
 * @param {string} [options.kind] - The candidate's type (`house` gets its own wording)
 * @param {boolean} [options.showAcquisitionComparison=false] - Current opt-in; a row that kept the advisor's
 *   quote says why only while it is on (a route-priced row always names its route)
 * @returns {Array<{text: string, title?: string, tone: string}>} Lines, tone one of main|warn|kept
 */
export function compactCostLines(
    detail,
    { basisTitle, keptWhy, keptTitle, fromLevel, toLevel, isEnhancement, kind, showAcquisitionComparison = false } = {}
) {
    const lines = [];
    if (!detail) return lines;
    const ladder = detail.ladder;
    const source = detail.source;
    const built = source === 'enhance' || source === 'sim' || source === 'refine' || source === 'mirror';
    const rates = detail.enhanceSource;
    const ratesTitle = rates ? `Enhance rates: ${rates.label}${rates.detail ? ` — ${rates.detail}` : ''}.` : '';
    const ratesTail = rates && rates.label !== 'Yours' ? ` ${rates.label} enhance rates.` : '';
    const title = [basisTitle, ratesTitle].filter(Boolean).join(' ');
    const main = (text) => lines.push({ text, title: title || undefined, tone: 'main' });
    const hasGross = Number.isFinite(detail.gross);

    if (detail.unpriced?.length > 0) {
        const why = detail.books ? 'no market listing' : 'no market listing or priced path to reach it';
        main(`No price for ${detail.unpriced.join(' and ')}: ${why}, so Cost shows as —.`);
    } else if (ladder && (hasGross || ladder.alreadyHeld)) {
        const total = detail.gross;
        const levels = `+${ladder.fromLevel} → +${ladder.toLevel}`;
        if (ladder.alreadyHeld) {
            if (ladder.claimed) {
                main(
                    `You hold a +${ladder.fromLevel} spare that meets +${ladder.toLevel}, but another loadout wears it: ` +
                        `using it gives up ${money(ladder.claimedForfeit)} of resale${creditClause(detail, false)}.`
                );
            } else {
                main(
                    ladder.owned
                        ? `You already own it at +${ladder.fromLevel}, which meets +${ladder.toLevel}: nothing to buy${creditClause(detail, false)}.`
                        : `You already hold a +${ladder.fromLevel} spare that meets +${ladder.toLevel}: nothing to buy${creditClause(detail, false)}.`
                );
            }
        } else if (ladder.mirror) {
            const held = heldMirrorInputsNote(unnamedHeldLevels(ladder.mirror.heldLevels, detail.forgone));
            main(
                `Mirror build, estimate: +${ladder.toLevel - 1} and +${ladder.toLevel - 2} copies + ` +
                    `${mirrorsShort(ladder.mirror)}${held}${claimedCopyNote(ladder.mirror.claimedForfeit)} = ${money(total)}${creditClause(detail, false)}.${ratesTail}` +
                    forgoneSentence(detail.forgone, total)
            );
        } else if (ladder.refine?.mirror) {
            main(
                `Mirror build and refine, estimate: base ${money(ladder.refine.mirror.baseCost)}, refining ` +
                    `${money(ladder.refine.materialCost)}${claimedCopyNote(ladder.refine.mirror.claimedForfeit)} = ${money(total)}${creditClause(detail, false)}.${ratesTail}` +
                    forgoneSentence(detail.forgone, total)
            );
        } else if (ladder.refine) {
            const where = ladder.fromEquipped ? 'the one you wear' : 'your spare';
            const enhance = ladder.refine.enhanceCost > 0 ? `, then ${levels} ${money(ladder.refine.enhanceCost)}` : '';
            main(
                `Refined${ladder.refine.enhanceCost > 0 ? ', expected' : ''}: ${where} +${ladder.fromLevel}, ` +
                    `materials ${money(ladder.refine.materialCost)}${enhance}${claimedCopyNote(ladder.claimedForfeit)} = ${money(total)}${creditClause(detail, false)}.${ratesTail}`
            );
        } else if (ladder.fresh) {
            const base = ladder.baseStonesOnly ? 'stones for a base' : 'fresh base';
            main(
                `Enhanced, expected: ${base} ${money(ladder.baseCost)}, then ${levels} = ${money(total)}` +
                    `${creditClause(detail, false)}.${ratesTail}`
            );
        } else {
            let on = 'on your spare';
            if (ladder.fromEquipped) on = 'on the copy you wear';
            else if (ladder.claimed)
                on = `on a spare another loadout wears (gives up ${money(ladder.claimedForfeit)} of its resale)`;
            main(`Enhanced, expected: ${levels} ${on} = ${money(total)}${creditClause(detail, false)}.${ratesTail}`);
        }
    } else if (detail.books) {
        const books = detail.books;
        const each = books.bookPrice === null ? 'no price' : `${money(books.bookPrice)} each`;
        const learn = books.learnBook ? ' (the learn book included)' : '';
        const sum = hasGross ? ` = ${money(detail.gross)}` : '';
        main(
            `Ability books: ${Math.ceil(books.books)} × ${books.bookName} at ${each}${learn}${sum}. ` +
                'Abilities cannot be resold.'
        );
    } else if (detail.enhancementPath || (isEnhancement && !detail.buys?.length)) {
        if (!hasGross || toLevel == null) {
            main(`Enhanced +${fromLevel ?? 0} → +${toLevel ?? '?'}: no priced path to get there.`);
        } else {
            const kind = source === 'sim' ? 'estimate' : 'expected';
            main(
                `Enhanced, ${kind}: +${fromLevel ?? 0} → +${toLevel} = ${money(detail.gross)}` +
                    `${creditClause(detail, false)}.${ratesTail}`
            );
        }
    } else if (detail.buys?.length && detail.buys.every((buy) => buy.owned)) {
        const names = detail.buys.map((buy) => `${buy.name} +${buy.enhancementLevel}`).join(' and ');
        main(`You already own ${names}: nothing to buy${creditClause(detail, false)}.`);
    } else if (detail.buys?.length) {
        let verb = 'buy';
        let label = 'Market';
        if (built) {
            verb = 'build';
            label = 'Built, estimate';
        } else if (source === 'craft') {
            verb = 'make';
            label = 'Crafted';
        }
        const what = detail.buys
            .map((buy) =>
                buy.forgone
                    ? `your ${buy.name} +${buy.enhancementLevel} (gives up ${money(buy.price)} of sale)`
                    : buy.owned
                      ? `your ${buy.name} +${buy.enhancementLevel} (owned)`
                      : `${buy.name} +${buy.enhancementLevel} for ${buy.price === null ? 'no price' : money(buy.price)}`
            )
            .join(' and ');
        main(`${label}: ${verb} ${what}${creditClause(detail, verb === 'buy')}.${ratesTail}`);
    } else if (kind === 'house' && hasGross) {
        // A house level lists no purchases, but its bill is coins plus materials at their buy prices, and
        // materials already in the inventory are not taken off it: an empty buy list is not "nothing to buy"
        main(`House construction: coins and materials at market buy prices = ${money(detail.gross)}.`);
    } else if (Number.isFinite(detail.net)) {
        // Neutral: an empty buy list alone does not establish that nothing has to be bought
        main(`Cost ${money(detail.net)}.`);
    }

    // A refine the advisor weighed and passed over, so the player sees what refining their base would cost
    for (const buy of detail.buys || []) {
        const text = refineQuoteSentence(buy, (detail.buys || []).length > 1);
        if (text) lines.push({ text, tone: 'main', plainText: true });
    }

    if (detail.kept?.length) {
        const names = detail.kept.map((k) => `${k.name} +${k.enhancementLevel}`).join(', ');
        let resale = '';
        if (Number.isFinite(detail.keptValue) && detail.keptValue > 0) {
            resale = `${money(detail.keptValue)} resale not credited`;
        } else if (detail.kept.some((k) => k.priced === false)) {
            resale = 'no resale credit, no price';
        }
        if (resale) lines.push({ text: `Keeps ${names} (${resale}: ${keptWhy}).`, title: keptTitle, tone: 'kept' });
    }
    const route = sharedRouteText(detail, { showKept: showAcquisitionComparison });
    // The route that set the figure comes first; a kept quote's reason is a note after the account
    if (route && detail.sharedRoute?.applied) lines.unshift({ text: route, tone: 'main', plainText: true });
    else if (route) lines.push({ text: route, tone: 'warn', plainText: true });
    for (const note of detail.ownershipNotes || []) lines.push({ text: note, tone: 'warn' });
    return lines;
}

/**
 * One line on the refine a row passed over for a purchase: the materials (Artisan already taken off, as the
 * refine price counts them), any enhancing after, and how much dearer it came out, the resale of a worn base
 * it would use up included.
 * @param {Object} buy - A `costDetail.buys` entry
 * @param {boolean} named - Whether to name the piece (a row buying several)
 * @returns {string} Plain text, empty when the buy carries no refine quote
 */
export function refineQuoteSentence(buy, named = false) {
    const quote = buy?.refineQuote;
    if (!quote || !Number.isFinite(quote.price)) return '';
    const piece = named ? ` for ${buy.name}` : '';
    let how;
    if (quote.mirror) {
        how = `mirror-build a base and refine it = ${money(quote.price)}`;
    } else {
        const where = quote.fromEquipped ? 'the one you wear' : 'your spare';
        const parts = [...quote.lines];
        if (quote.enhanceCost > 0) parts.push(`+${quote.fromLevel} → +${quote.toLevel} ${money(quote.enhanceCost)}`);
        // The total is spelled out when the parts are several, or do not add up to it alone (a base another loadout
        // wears is refined at its resale, which no part names)
        const listed = (Number(quote.materialCost) || 0) + (Number(quote.enhanceCost) || 0);
        const sum = parts.length !== 1 || Math.abs(listed - quote.price) > 0.5 ? ` = ${money(quote.price)}` : '';
        how = `${where} +${quote.fromLevel}, ${parts.join(' + ') || 'materials'}${sum}`;
        if (quote.forfeited > 0) how += `, and that +${quote.fromLevel} is not sold`;
    }
    const verdict =
        quote.extra > 0 ? `${money(quote.extra)} more than buying` : 'no cheaper than buying, so the buy stands';
    return `Refine instead${piece}: ${how}. ${verdict[0].toUpperCase()}${verdict.slice(1)}.`;
}

/**
 * The base an enhanced target is crafted from, and where the craft lands.
 * @param {Object|undefined} base - `sharedRoute.craftBase`
 * @returns {string} Plain text without a full stop, e.g. "from Chrono Gloves +9, 30% +7, else enhance from +6"
 */
function craftBaseText(base) {
    const made = base.crafted ? ' you craft first' : '';
    return `from ${base.owned ? 'your ' : ''}${base.name} +${base.level}${made}, ${base.odds}`;
}

/** Route ids as the row names them */
const ROUTE_NAMES = { buy: 'Buy', craft: 'Craft', mirror: 'Mirror', enhance: 'Enhance' };

/**
 * A route in words, with what it starts from when that is known.
 * @param {Object} stamp - `sharedRoute`, or one of its `passed` entries
 * @returns {string} e.g. "Craft from Chrono Gloves +10, always +7" or "Buy at +0 and enhance to +7"
 */
function routeLabel(stamp) {
    if (stamp.craftBase) return `Craft ${craftBaseText(stamp.craftBase)}`;
    const lower = stamp.lowerCopy;
    if (!lower) return ROUTE_NAMES[stamp.route] || '';
    return lower.owned
        ? `Enhance your +${lower.level} to +${lower.target}`
        : `Buy at +${lower.level} and enhance to +${lower.target}`;
}

/**
 * What a crafted or enhanced route's Cost is made of, in pieces that add up to it.
 * @param {Object} stamp - `sharedRoute`; `pieces` is absent on one saved before they were kept
 * @returns {string} A sentence with a leading space, empty when nothing is known or one piece is the whole
 */
function piecesText(stamp) {
    const pieces = stamp.pieces;
    if (!pieces) return '';
    const start = stamp.craftBase || stamp.lowerCopy;
    const copy = stamp.craftBase ? `${start.name} +${start.level}` : `+${start.level}`;
    const listed = [];
    if (pieces.base > 0) listed.push(`${start.crafted ? 'crafting ' : ''}the ${copy} for ${money(pieces.base)}`);
    if (pieces.inputs > 0) listed.push(`${money(pieces.inputs)} of other materials`);
    if (pieces.finish > 0) listed.push(`about ${money(pieces.finish)} of enhancing`);
    if (pieces.forgone > 0) listed.push(`${money(pieces.forgone)} for not selling your ${copy}`);
    if (!listed.length) return '';
    if (pieces.credit > 0)
        listed.push(`less ${money(pieces.credit)} from selling ${pieces.sold || 'what it replaces'}`);
    const text = listed.join(', ');
    // A held copy enhanced has no shopping list to leave it out of
    const left = pieces.finish > 0 && !stamp.lowerCopy?.owned ? ' The shopping list leaves out the enhancing.' : '';
    return ` That is ${text}.${left}`;
}

/**
 * One short sentence on which route set a row's Cost.
 *
 * A row the shared route priced always says so, whatever the setting is now: the figure on screen came
 * from it. A row that kept the advisor's own quote says why only while the setting is on, and an
 * analysis saved before route pricing (a bare `acquisitionComparison`) says nothing, since its Cost was
 * never route-priced.
 * @param {Object|null} detail - `costDetail`
 * @param {Object} [options]
 * @param {boolean} [options.showKept=false] - Whether to explain a row that kept the advisor's quote
 * @returns {string} Plain text, empty when there is nothing to say
 */
export function sharedRouteText(detail, { showKept = false } = {}) {
    const stamp = detail?.sharedRoute;
    if (!stamp) return '';
    const name = ROUTE_NAMES[stamp.route] || '';
    const base = stamp.craftBase;
    // Cheaper routes the row could not shop for: what each costs, and why
    const passed = (stamp.passed || [])
        .map((other) => {
            const { credit, sold } = other.pieces || {};
            const after = credit > 0 ? ` after selling ${sold || 'what it replaces'}` : '';
            return ` ${routeLabel(other)}: ${money(other.real)}${after}, cheaper but not used. ${other.reason}`;
        })
        .join('');
    if (stamp.applied) {
        const why =
            stamp.preference && stamp.preference !== 'auto' && stamp.preference === stamp.route
                ? 'your preferred route'
                : 'the cheapest usable route compared';
        const own = Number.isFinite(stamp.advisorNet) ? stamp.real - stamp.advisorNet : null;
        const versus =
            own === null
                ? '; the advisor had no quote of its own'
                : `, ${money(Math.abs(own))} ${own < 0 ? 'below' : 'above'} the advisor's own quote`;
        const from = base ? ` Craft ${craftBaseText(base)}.` : '';
        const parts = piecesText(stamp);
        if (stamp.lowerCopy) return `${routeLabel(stamp)}: ${money(stamp.real)}, ${why}${versus}.${parts}${passed}`;
        return `Priced by ${name}, ${why}: ${money(stamp.real)}${versus}.${from}${parts}${passed}`;
    }
    if (!showKept) return '';
    if (stamp.agrees)
        return `${stamp.lowerCopy ? routeLabel(stamp) : `${name} route`}, the same as the advisor's own quote.${passed}`;
    const detailed = base || stamp.lowerCopy ? ':' : '';
    const cheaper = Number.isFinite(stamp.advisorNet) && stamp.real < stamp.advisorNet ? ', cheaper but' : '';
    const route =
        name && Number.isFinite(stamp.real)
            ? ` (${routeLabel(stamp)}${detailed} ${money(stamp.real)}${cheaper} not used)`
            : '';
    return `Advisor's own quote${route}: ${stamp.reason}${passed}`;
}

/**
 * What a row's price leaves out or guesses at, when it does.
 *
 * Today only a guild shrine row carries it: its guild tokens either have no exchange rate (the price is the
 * credits alone, a floor) or are valued at the `guildTokenCreditRate` setting's guess (neither a floor nor a
 * ceiling). The advisor stamps it on the row (`partialCost`, `partialCostKind`) or, for a row built with a
 * cost breakdown, on that breakdown; every reader of the price goes through this one lookup.
 * @param {Object|null} row - An upgrade result row
 * @returns {{reason: string, kind: 'floor'|'assumed'}|null} Null for a whole, exact price
 */
export function partialCostOf(row) {
    const reason = row?.partialCost || row?.costDetail?.partialCost;
    if (!reason) return null;
    const kind = (row.partialCostKind || row.costDetail?.partialCostKind) === 'assumed' ? 'assumed' : 'floor';
    return { reason, kind };
}

/**
 * Escape text for a double-quoted attribute.
 * @param {string} text - Any text
 * @returns {string}
 */
function attr(text) {
    return String(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Mark a figure built on a partial or guessed price, so it is not read as the whole price.
 *
 * A price with a half left out is a floor: the real cost, hours to afford it and cost per percent are higher
 * (`≥`); the return on it is lower (`≤`, with `inverse`). A guessed half could land on either side (`≈`).
 * A row with a whole price comes back unchanged.
 * @param {Object|null} row - An upgrade result row
 * @param {string} html - The figure as it would be drawn
 * @param {Object} [options]
 * @param {boolean} [options.inverse=false] - The figure falls as the price rises (a return on it)
 * @returns {string} HTML
 */
export function partialCostMarkHtml(row, html, { inverse = false } = {}) {
    const partial = partialCostOf(row);
    if (!partial) return html;
    if (partial.kind === 'assumed') {
        const title = `Built on a guessed price: ${partial.reason}. The real figure could be either side of this.`;
        return `<span data-cost-partial title="${attr(title)}" style="color:#ff9800;">≈ ${html}</span>`;
    }
    const title =
        `Built on part of the price: ${partial.reason}, so it is left out. ` +
        `The real figure is ${inverse ? 'lower' : 'higher'} than this.`;
    return `<span data-cost-partial title="${attr(title)}" style="color:#ff9800;">${inverse ? '≤' : '≥'} ${html}</span>`;
}

/**
 * A short flag for a figure that is derived from the price but is not itself a price (a score).
 * @param {Object|null} row - An upgrade result row
 * @returns {string} HTML, empty for a whole, exact price
 */
export function partialCostFlagHtml(row) {
    const partial = partialCostOf(row);
    if (!partial) return '';
    const title = `Built on ${partial.kind === 'assumed' ? 'a guessed' : 'a partial'} price: ${partial.reason}.`;
    return `<span data-cost-partial title="${attr(title)}" style="color:#ff9800;">*</span>`;
}

/**
 * What a budget plan's footer says about a total built on partial or guessed prices.
 * @param {Object} plan - From `planWithinBudget`
 * @returns {string} Plain text: "+ guild tokens not priced" for a floor, "(...)" for a guess
 */
export function budgetPartialCostText(plan) {
    const notes = plan?.partialCostNotes?.length
        ? plan.partialCostNotes
        : [{ reason: 'guild tokens not priced', kind: 'floor' }];
    return notes.map((note) => (note.kind === 'assumed' ? `(${note.reason})` : `+ ${note.reason}`)).join(' ');
}
