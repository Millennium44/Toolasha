/**
 * What a Craft & Enhance row says when it is opened: every figure of +0 and of each ticked level, and in words
 * everything a player has to know about them (which route won, what is estimated or counted at 0, what is missing,
 * what the market volume holds back).
 */

import { formatKMB } from '../../utils/formatters.js';
import { absorbablePerHour, liquidityShare } from '../planner/market-liquidity.js';
import { STALE_PRICE_MS } from './production-arbitrage.js';
import { capBestVariant, hourOfWork } from './craft-enhance-rank.js';
import { goldText } from './craft-enhance-ui.js';

const REASON_LABELS = {
    input: 'input unpriced',
    'dungeon-input': 'drop unpriced',
    tea: 'drink unpriced',
    enhance: 'enhance unpriced',
    sale: 'no sale quote',
    rate: 'no output rate',
};

/** The share of an item's traded volume the hourly figures assume you sell, in words */
export const shareText = () => `${Math.round(liquidityShare() * 10000) / 100}%`;

/**
 * @param {string|null|undefined} hrid - An item hrid
 * @returns {string} Its last part as words
 */
const plainName = (hrid) => (hrid || '').split('/').pop().replace(/_/g, ' ');

/**
 * @param {Object|null|undefined} level - A level's figures
 * @returns {string} The reasons it has no profit, in words
 */
export function reasonText(level) {
    return (level?.reasons ?? []).map((reason) => REASON_LABELS[reason] || reason).join(', ');
}

/**
 * @param {number} perDay - Items a day
 * @returns {string} "about 3 a day", or under one a day "about 1 every 4 days"
 */
function rateText(perDay) {
    if (perDay >= 10) return `about ${Math.round(perDay)} a day`;
    if (perDay >= 1) return `about ${Math.round(perDay * 10) / 10} a day`;
    const days = Math.round(1 / perDay);
    return days <= 1 ? 'about 1 a day' : `about 1 every ${days} days`;
}

/**
 * How much of a gaining level the market takes: your share of what trades, and what that is worth a day. The hourly
 * figure beside it is an hour of work and is not held to this.
 *
 * @param {Object} level - The level's shown figures
 * @param {{known?: boolean, unitsPerDay?: number}|undefined} volume - The measured volume
 * @returns {string} Empty for a level with no gain
 */
export function marketLine(level, volume) {
    if (level?.status !== 'ok' || !(level.profitPerUnit > 0)) return '';
    if (!volume) return 'Looking up how many the market buys a day.';
    const perDay = absorbablePerHour(volume) * 24;
    if (!volume.known || !Number.isFinite(perDay)) {
        return 'The market limit is not known: how many trade a day could not be measured.';
    }
    if (!(perDay > 0)) return `No +${level.level} has traded, so the market buys none from you.`;
    const takes = `The market buys ${rateText(perDay)} from you`;
    return perDay >= level.unitsPerHour * 24
        ? `${takes}, more than you can make.`
        : `${takes}: about ${formatKMB(Math.round(perDay * level.profitPerUnit))} a day.`;
}

/**
 * The route that won and the one that lost, so a figure from the base route is not an unexplained one.
 * @param {Object|null|undefined} route - A level's `routeInfo`
 * @param {number} target - The level
 * @returns {string} Empty when there is no base route to compare
 */
export function routeNote(route, target) {
    if (!route?.offered) return '';
    const money = (value) =>
        value === null || value === undefined ? 'could not be priced' : formatKMB(Math.round(value));
    const lines = [
        `Enhance the star item itself to +${target}: ${money(route.directCost)}`,
        `Enhance ${plainName(route.baseHrid)} to +${target}, then refine it (refining keeps the level): ${money(route.baseCost)}`,
    ];
    if (route.route === 'held-base' && route.heldBase) {
        const held = route.heldBase;
        const value =
            held.via === null
                ? 'counted at 0 (sunk)'
                : held.via === 'token'
                  ? `counted at ${money(held.unitValue)} (its value through the tokens it costs)`
                  : `counted at ${money(held.unitValue)} (what it would sell for)`;
        const coverage = held.coverage ?? 1;
        lines.push(
            `Starts from your held +${held.level} ${plainName(route.baseHrid)} (you hold ${Math.floor(held.count)}), ${value}, ` +
                `enhanced to +${target}, then refined. ` +
                (coverage >= 1
                    ? "It covers a full hour's crafts."
                    : `It serves ${Math.round(coverage * 100)}% of an hour's crafts; the rest start from a bought base ` +
                      'and the figures are blended.')
        );
        lines.push(
            held.saved === null
                ? 'The routes from a bought base could not be priced, so nothing was compared.'
                : `Craft plus enhancement is ${money(held.saved)} cheaper per item than the best route from a bought base.`
        );
        return lines.join('\n');
    }
    // A saving is claimed only when both routes were priced: with one side unpriced nothing was compared
    const compared = Number.isFinite(route.directCost) && Number.isFinite(route.baseCost);
    const forTheHour =
        'It costs more to enhance, but the whole hour (crafts, enhancing and any crafted protection copies) earns more.';
    if (route.route === 'refine-base')
        lines.push(
            compared
                ? route.saved > 0
                    ? `Cheaper by enhancing the base first: saves ${money(route.saved)}`
                    : forTheHour
                : 'Only the base route could be priced.'
        );
    else if (route.route === 'craft' && compared)
        lines.push(route.saved > 0 ? 'Enhancing the star item itself is cheaper.' : route.saved < 0 ? forTheHour : '');
    return lines.filter(Boolean).join('\n');
}

/**
 * Protection copies crafted at craft price: they are extra crafts, so their time and XP are in the hourly figures.
 * @param {Object|null|undefined} route - A level's `routeInfo`
 * @param {string} itemName - The item, whose own copies protect it on the direct route
 * @returns {string} Empty when the run spends none
 */
export function selfCopyNote(route, itemName) {
    const run = route?.enhance;
    const crafts = Number(run?.selfCopyCrafts) || 0;
    if (!(crafts > 0)) return '';
    const base = route.route === 'craft' ? itemName : plainName(route.baseHrid);
    return (
        `Protects with about ${Math.round(crafts * 100) / 100} copies of ${base} crafted at craft cost (cheaper ` +
        `than buying one): that many extra crafts per item, ${Math.round(Number(run.extraCraftSeconds) || 0)} s more ` +
        'per item in the hourly figures.'
    );
}

/**
 * How the run protects: the player has to set it, so it is said, and when it is not the cheapest way, why it is used.
 * @param {Object|null|undefined} run - An enhancement run
 * @returns {string}
 */
export function planNote(run) {
    if (!run) return '';
    const plan =
        run.protectFrom > 0
            ? `Protects from +${run.protectFrom} with ${plainName(run.protectionItemHrid)}`
            : 'Uses no protection';
    return run.forTheHour
        ? `${plan}: not the cheapest way to enhance, but quicker, and the whole hour earns more.`
        : `${plan}.`;
}

/**
 * Whether a figure of the shown run rests on something that is not a live price: an estimate, or a unit at 0.
 * @param {Object} row - A ranking row
 * @param {Object} entry - The level's shown run
 * @returns {{cost: boolean, profit: boolean}}
 */
export function figureMarks(row, entry) {
    const enhance = entry?.level > 0 ? (entry.routeInfo?.enhance ?? null) : null;
    const cost = Boolean(
        row.caveats?.cost ||
        row.estimatedInputs?.length ||
        row.sunkInputs?.length ||
        enhance?.estimatedMaterials?.length
    );
    return { cost, profit: cost || Boolean(row.caveats?.profit) };
}

/**
 * Profit per action for the level shown, saying what was counted. An action here is one craft, or one expected
 * enhancing attempt, so at +0 it is the item's own figure unless its upgrade item is crafted on the way.
 *
 * Empty when the count cannot be told: the row does not know its crafts, the run does not know its attempts, or
 * protection copies are crafted beside a crafted upgrade item (their own chain is not counted anywhere).
 *
 * @param {Object} row - A ranking row, with `craftsPerItem`
 * @param {Object} entry - The level's shown run
 * @returns {string}
 */
export function perActionNote(row, entry) {
    const chain = Number(row.craftsPerItem);
    if (!(chain > 0) || !Number.isFinite(entry?.profitPerUnit)) return '';
    const round = (value) => Math.round(value * 10) / 10;
    // A held base has no chain to craft: that share of the items takes one craft
    const held = entry.routeInfo?.heldBase;
    const share = held ? Math.min(1, Math.max(0, Number(held.coverage ?? 1))) : 0;
    const crafts = share + (1 - share) * chain;
    const parts = [`${round(crafts)} ${round(crafts) === 1 ? 'craft' : 'crafts'}`];
    let actions = crafts;
    if (entry.level > 0) {
        const run = entry.routeInfo?.enhance;
        const attempts = run?.attempts;
        const copies = Number(run?.selfCopyCrafts) || 0;
        if (!(attempts >= 0) || (copies > 0 && chain > 1)) return '';
        actions += attempts + copies;
        parts.push(`${round(attempts)} enhancing attempts on average`);
        if (copies > 0) parts.push(`${round(copies)} crafted protection copies`);
    }
    const each = goldText(entry.profitPerUnit / actions);
    return `Profit per action: ${each} (an item takes ${parts.join(', ')}).`;
}

/**
 * That a level's sale price is above what a higher level is offered for, in words. The row counts it at that offer
 * (a custom price excepted), so a counted one is said for as long as the row holds it, however old the prices grow.
 *
 * @param {Object} row - A ranking row, with `outpriced`
 * @param {number} level - The level
 * @param {number} [now] - The time: a custom price's note is dropped once the offer has grown old
 * @returns {string} Empty when there is nothing to say
 */
export function outpricedNote(row, level, now = Date.now()) {
    const found = row.outpriced?.[level];
    const old = (at) => at > 0 && now - at > STALE_PRICE_MS;
    if (!found) return '';
    if (found.custom) {
        if (old(found.at) || old(found.higherAt)) return '';
        return (
            `A +${found.higherLevel} is offered for ${goldText(found.higherPrice)}, less than this +${level} price ` +
            `of ${goldText(found.price)}: it is unlikely to sell at that.`
        );
    }
    const counted =
        `Counted at ${goldText(found.higherPrice)} before tax: a +${found.higherLevel} is offered for that, so ` +
        (found.basis === 'bid'
            ? `the ${goldText(found.price)} buy order is unlikely to last.`
            : `${goldText(found.price)} is unlikely to sell.`);
    return counted;
}

/**
 * Whether buying the +0 item ready-made costs less than crafting it, in words.
 *
 * Only a real, current price is read as cheaper, and only against a crafting cost that is itself certain: a missing,
 * estimated, old or barely traded price, and an unknown or estimated crafting cost, are said and not compared. With
 * owned drops counted at 0 (Sunk), the shown cost is a floor: below it, buying is cheaper however they are counted;
 * above it but below the cost with every input bought, both figures are said.
 *
 * @param {Object} row - A ranking row, with `baseQuote`, `boughtCraftCost` and `inputsAt`
 * @param {{known?: boolean, unitsPerDay?: number}|undefined} volume - The +0 traded volume
 * @param {number} [now] - The time, for the price's age
 * @returns {{text: string, offer: boolean}|null} `offer` is whether buying it is worth working out; null when there is
 *   nothing to say (crafting is as cheap or cheaper)
 */
export function buyInsteadHint(row, volume, now = Date.now()) {
    const quote = row.baseQuote;
    if (!quote) return null;
    const say = (text, offer = false) => ({ text, offer });
    const order = quote.basis !== 'ask';
    if (!(quote.price > 0)) return say(`Buying it at +0: no ${order ? 'buy order' : 'sell offer'} to compare with.`);
    if (quote.estimated) return say('Buying it at +0: its price is only an estimate, so it is not compared.');

    const custom = quote.source === 'custom';
    const booked = { ask: 'the lowest sell offer', bid: 'the top buy order', tick: 'one tick above the top buy order' };
    const what = custom ? 'your custom price' : booked[quote.basis];
    const price = `${goldText(quote.price)} (${what})`;
    if (!custom && quote.at > 0 && now - quote.at > STALE_PRICE_MS) {
        return say(`Buying it at +0: the price, ${price}, is over an hour old, so it is not compared.`);
    }
    const craft = row.base?.craftCostPerUnit;
    if (!Number.isFinite(craft)) {
        return say(`Buying it at +0 costs ${price}. The crafting cost is not known, so they are not compared.`);
    }
    if (row.estimatedInputs?.length || row.caveats?.cost) {
        return say(`Buying it at +0 costs ${price}. The crafting cost is not certain, so they are not compared.`);
    }
    if (row.inputsAt > 0 && now - row.inputsAt > STALE_PRICE_MS) {
        return say(
            `Buying it at +0 costs ${price}. A price behind the crafting cost is over an hour old, so they are not ` +
                'compared.'
        );
    }

    const sunk = row.sunkInputs?.length > 0;
    const bought = row.boughtCraftCost;
    let text = '';
    if (quote.price < craft) {
        text = `Cheaper to buy than to craft: buying it at +0 costs ${price}, crafting it ${goldText(craft)}.`;
    } else if (sunk && Number.isFinite(bought) && quote.price < bought) {
        text =
            `Buying it at +0 costs ${price}: less than the ${goldText(bought)} of crafting it with every input ` +
            `bought, but not less than ${goldText(craft)} with the drops you hold counted at 0.`;
    } else {
        return null;
    }
    // Cheaper is only said once the +0 is known to trade: a price nobody can buy at is no saving
    if (!volume) {
        return say(`Buying it at +0 costs ${price}. Looking up how many trade a day before comparing.`);
    }
    if (!volume.known || volume.unitsPerDay < 1) {
        const traded = volume.known ? 'less than one a day trades' : 'how many trade a day is not known';
        return say(
            `Buying it at +0 costs ${price}, but ${traded}, so it is not counted as cheaper than crafting it ` +
                `(${goldText(craft)}).`
        );
    }
    return say(text, true);
}

/**
 * The craft-or-buy letter of a closed row: B only when buying the +0 is surely cheaper (the rules of
 * {@link buyInsteadHint}), a sure C when crafting is as cheap or cheaper, else an unsure C that says why.
 *
 * @param {Object} row - A ranking row
 * @param {{known?: boolean, unitsPerDay?: number}|undefined} volume - The +0 traded volume
 * @param {boolean} asked - Whether that volume is, or will be, looked up
 * @param {number} [now] - The time, for a price's age
 * @returns {{letter: 'C'|'B', sure: boolean, text: string}}
 */
export function buyMarkFor(row, volume, asked, now = Date.now()) {
    const quote = row.baseQuote;
    if (!quote) return { letter: 'C', sure: false, text: 'Not compared with buying it: there is no price for that.' };
    const both = `Buying it at +0 costs ${goldText(quote.price)}, crafting it ${goldText(row.base?.craftCostPerUnit)}.`;
    const hint = buyInsteadHint(row, volume, now);
    if (!hint) {
        // Sunk, with the cost of buying every input unknown: the shown cost is a floor, so crafting was not compared
        if (row.sunkInputs?.length && !Number.isFinite(row.boughtCraftCost)) {
            const text = `${both} That counts the drops you hold at 0; the cost with every input bought is not known.`;
            return { letter: 'C', sure: false, text };
        }
        return { letter: 'C', sure: true, text: both };
    }
    if (hint.offer && quote.price < row.base?.craftCostPerUnit) {
        return { letter: 'B', sure: true, text: `${both} The row's figures are for crafting it.` };
    }
    // The hint waits on the volume; a row nothing looks it up for is not waiting
    if (!volume && !asked && quote.price < row.base?.craftCostPerUnit) {
        return { letter: 'C', sure: false, text: `${both} Open the row to check that it trades before comparing.` };
    }
    return { letter: 'C', sure: false, text: hint.text };
}

/**
 * One level of an opened row.
 * @param {Object} row - A ranking row
 * @param {Object} entry - Its sweep entry
 * @param {{known?: boolean, unitsPerDay?: number}|undefined} volume - The measured volume at that level
 * @returns {{level: number, pairs: Array<[string, string]>, notes: string[]}}
 */
export function levelDetails(row, entry, volume) {
    const { entry: shown, cap } = capBestVariant(entry, volume);
    const route = entry.level > 0 ? (shown.routeInfo ?? entry.routeInfo) : null;
    const enhanced = entry.level > 0;
    const via =
        route?.route === 'held-base'
            ? ` via held +${route.heldBase?.level} base`
            : route?.route === 'refine-base'
              ? ' via base'
              : '';
    const known = (value) => (Number.isFinite(value) ? goldText(value) : 'not known');
    const pairs = [
        ['Craft', goldText(shown.craftCostPerUnit)],
        ...(enhanced
            ? [['Enhancing', `${goldText(shown.enhanceCost)}${Number.isFinite(shown.enhanceCost) ? via : ''}`]]
            : []),
        ['Sells for (after tax)', goldText(shown.saleAfterTax)],
        ['Profit per item', goldText(shown.profitPerUnit)],
        ['Profit an hour', goldText(hourOfWork(cap.uncappedPerHour))],
        ['Crafting XP an hour', known(shown.craftXpPerHour)],
        ...(enhanced ? [['Enhancing XP an hour', known(shown.enhanceXpPerHour)]] : []),
        ['Traded a day', volume?.known ? formatKMB(Math.round(volume.unitsPerDay)) : volume ? 'not known' : '…'],
    ];
    const notes = [];
    const reasons = reasonText(entry);
    if (reasons) notes.push(`No full figure: ${reasons}.`);
    if (entry.reasons?.includes('sale')) notes.push(`No real sell quote at +${entry.level}.`);
    if (entry.reasons?.includes('enhance')) {
        notes.push('The enhancement run could not be priced (a material or protection has no price).');
    }
    const unpriced = (shown.unpricedInputs ?? []).map((input) => plainName(input.itemHrid));
    if (unpriced.length > 0) notes.push(`No price for: ${unpriced.join(', ')}.`);
    notes.push(marketLine(shown, volume));
    if (shown.winner === false) notes.push('Shown for the route that earns most once the market volume is counted.');
    notes.push(outpricedNote(row, entry.level));
    if (enhanced)
        notes.push(routeNote(route, entry.level), planNote(route?.enhance), selfCopyNote(route, row.itemName));
    return { level: entry.level, pairs, notes };
}

/**
 * What an opened row says about the item as a whole.
 * @param {Object} row - A ranking row
 * @returns {string[]}
 */
export function rowNotes(row) {
    const sunk = row.sunkInputs?.length
        ? `Sunk: the units you hold are counted at 0, as Owned drops says: ${row.sunkInputs.map(plainName).join(', ')}.`
        : '';
    return [
        `${row.actionName} (${row.skillLabel}): requires ${row.requiredLevel}, you are ${row.level}` +
            (row.levelMet ? '.' : ', so it cannot be crafted yet.'),
        sunk,
        ...(row.notes ?? []),
    ];
}
