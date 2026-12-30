/**
 * The gold source attribution panel.
 *
 * A stacked bar per day and a totals table, opened from the coin button beside
 * the net worth history chart.
 *
 * ## What the drawing is trying to say
 *
 * Each day's bar is the day's *measured* net worth change, cut into the pieces
 * the recordings can account for — plus one grey piece, the residual, which is
 * everything they cannot. The grey is not an error bar and not a rounding
 * remainder: it is market movement, activity older than a recorder's window,
 * and activity nothing records. Drawing it at the same weight as the rest is
 * the whole point of the panel; a chart whose colors summed to the total would
 * be claiming a certainty that does not exist.
 *
 * Sources that cost coins — consumables burned, market tax paid — are negative,
 * and are drawn at the left of the bar and dimmed, so a day where the food bill
 * ate the drops looks like what it was rather than like a shorter good day.
 *
 * ## Tooltips
 *
 * Every source names the recording it came from and the date that recording
 * starts, because "you earned nothing from production last week" and "nothing
 * was recording production last week" are completely different statements and
 * the numbers alone cannot tell them apart.
 *
 * That distinction is why the combat row's Basis cell no longer says a flat
 * "Measured": combat is fed by the loot log where it spoke and by the archived
 * battle runs where it did not, and a day neither covered is a gap the row says
 * out loud rather than a zero it reports with confidence.
 */

import config from '../../core/config.js';
import { networthFormatter } from '../../utils/formatters.js';
import { spriteIcon } from '../../utils/overlay-format.js';
import { createPanel, panelNote } from '../../utils/simple-panel.js';
import { styleGameButton } from '../../utils/game-look.js';
import { registerCommand } from '../../utils/command-registry.js';
import {
    attributeGoldSources,
    SOURCE_KEYS,
    SOURCE_META,
    PRICED_SOURCE_KINDS,
    ALCHEMY_KIND_LABELS,
    CATEGORY_KEYS,
    dayEnd,
    windowStart,
    localDayId,
} from './gold-sources.js';
import dataManager from '../../core/data-manager.js';
import { collectGoldSourceInputs } from './gold-sources-collect.js';
import { repricedInWindow } from './networth-repriced.js';
import networthHistory from './networth-history.js';
import tradeLedgerStore from '../market/trade-ledger-store.js';
import { buildNetworthCalendar, CALENDAR_WEEKS } from './networth-calendar.js';

export const MODAL_ID = 'toolasha-goldSources-panel';
export const BUTTON_ID = 'mwi-gold-sources-btn';

/** The windows the panel offers */
export const WINDOWS = [
    { key: 'day', label: 'Day', days: 1 },
    { key: 'week', label: 'Week', days: 7 },
    { key: 'month', label: '30 days', days: 30 },
];

/** One color per source, warm for income and cold for costs */
const SOURCE_COLORS = {
    combat: '#ef4444',
    labyrinth: '#0ea5e9',
    gathering: '#22c55e',
    production: '#3b82f6',
    tasks: '#f472b6',
    taskRerolls: '#9d174d',
    chests: '#c084fc',
    alchemy: '#a855f7',
    enhancement: '#f97316',
    marketplace: '#eab308',
    offline: '#14b8a6',
    consumables: '#94a3b8',
    dungeonKeys: '#78716c',
    skillingDrinks: '#a8a29e',
    marketTax: '#64748b',
    residual: '#4b5563',
    settingChange: '#b45309',
    repriced: '#6366f1',
    own: '#92400e',
    apart: '#7c3aed',
    overlap: '#365314',
};

/** What the parts of a change that are no source are called in the table and on the bars */
const PART_LABELS = {
    settingChange: 'Setting change',
    repriced: 'Prices moved',
    own: 'Repriced by your own changes',
    apart: 'Prices appeared or vanished',
    overlap: 'Price changes after a trade',
    residual: 'Not explained',
};

const PART_NOTES = {
    repriced:
        'What price changes alone did to net worth: the units you held at two hourly readings, times how far the price ' +
        'moved in between. Houses, abilities and shrines are in it.',
    own:
        'A custom price, a net worth setting, a script update, or your own enhancing stats or Artisan bonus changed, and ' +
        'with it what your things are valued at. Nobody earned it and the market did not move.',
    apart: 'Items that had a price at only one of two readings, or an incomplete one. It is not a price change.',
    overlap:
        'The Marketplace row counts what you bought and sold at today’s price, so what the price did since the trade is in ' +
        'it. This takes the recorded part of that out again: no trade earned or lost it.',
};

/**
 * The parts of a change that are no source, as signed amounts that go with the source rows.
 * @param {Object|null} parts - `changeParts`
 * @returns {Array<[string, number]>} Key and coins, without the ones at 0
 */
function extraParts(parts) {
    if (!parts) return [];
    return [
        ['repriced', parts.moved ?? 0],
        ['own', parts.own],
        ['apart', parts.apart],
        ['overlap', -parts.overlap],
    ].filter(([, value]) => Math.round(value) !== 0);
}

/**
 * An item's name in the game, or one made from its hrid while the game's list is not known (a `+N` enhancement level
 * kept), for the notes that name what had no price.
 * @param {string} key - `/items/foo_bar` or `/items/foo_bar+3`
 * @returns {string} `Foo Bar` or `Foo Bar +3`
 */
function itemLabel(key) {
    const [hrid, level] = String(key).split('+');
    const name =
        dataManager.getItemDetails?.(hrid)?.name ||
        (hrid.split('/').pop() || hrid).replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
    return level ? `${name} +${level}` : name;
}

/**
 * The mark a priced row carries when some item in it had no price and was counted at nothing: "≥" on an income row
 * (at least that much), "~" on a cost row (that cost is understated, so a net built on it is too good) and on a row
 * that holds both.
 * @param {Object} attribution - From `attributeGoldSources`
 * @param {string} key - A source key
 * @returns {string} '≥', '~' or ''
 */
export function sourceShortMark(attribution, key) {
    // Welcome Back sessions leave unpriced items out on either side (gained or consumed), so the net is
    // an estimate in neither direction
    if (key === 'offline' && attribution?.partialOfflineSessions > 0) return '~ ';
    // Opened chests come off at what net worth carried them at, here a minimum: a cost that is understated
    if (key === 'chests' && attribution?.partlyPricedChests > 0) return '~ ';
    if (key === 'labyrinth' && labyrinthShort(attribution)) {
        const { noSupplies = 0, partSupplies = 0 } = attribution.labyrinthBasis;
        // Rewards nobody saw make it too low, supplies nobody recorded too high
        return noSupplies + partSupplies > 0 || shortOfItems(attribution, key) ? '~ ' : '≥ ';
    }
    if (!shortOfItems(attribution, key)) return '';
    return PRICED_SOURCE_KINDS[key] === 'income' ? '≥ ' : '~ ';
}

/**
 * @param {Object} attribution - From `attributeGoldSources`
 * @param {string} key - A source key
 * @returns {boolean} Whether the row counted an item at nothing, or at a value that is only a minimum
 */
function shortOfItems(attribution, key) {
    if (!PRICED_SOURCE_KINDS[key]) return false;
    return attribution?.unpricedSourceItems?.[key]?.length > 0 || attribution?.minimumSourceItems?.[key]?.length > 0;
}

/**
 * @param {Object} attribution - From `attributeGoldSources`
 * @returns {boolean} Whether a counted labyrinth run is short of rewards or of supplies
 */
function labyrinthShort(attribution) {
    const { partRewards = 0, noSupplies = 0, partSupplies = 0 } = attribution?.labyrinthBasis || {};
    return partRewards + noSupplies + partSupplies > 0;
}

/**
 * The mark on a figure built from several rows (the explained total, the residual): "~" when any row is short,
 * because a short income and a short cost pull it in opposite directions and neither is a bound.
 * @param {Object} attribution - From `attributeGoldSources`
 * @returns {string} '~ ' or ''
 */
export function netShortMark(attribution) {
    return Object.keys(PRICED_SOURCE_KINDS).some((key) => shortOfItems(attribution, key)) ||
        attribution?.partialOfflineSessions > 0 ||
        attribution?.partlyPricedChests > 0 ||
        labyrinthShort(attribution)
        ? '~ '
        : '';
}

/** A figure that can be off by more than this part of itself carries "~" */
const UNSURE_SHARE = 0.05;

/** @returns {boolean} Whether `parts` cannot say well what prices did to the traded items after their trades */
const isEarnedUnsure = (parts) =>
    Boolean(parts) && (parts.unseen || parts.unsure > Math.abs(parts.earned) * UNSURE_SHARE);

/**
 * The mark on what the rows add up to and on what is left of the change: also "~" where too much was traded between two
 * readings with different prices, or could not be followed.
 * @param {Object} attribution - From `attributeGoldSources`
 * @param {Object|null} parts - Of the window or of one of its days
 * @returns {string} '~ ' or ''
 */
function earnedMark(attribution, parts) {
    return isEarnedUnsure(parts) ? '~ ' : netShortMark(attribution);
}

/**
 * The mark on what prices did: "~" where the record does not cover all of the change, or too many units were traded
 * between two readings with different prices, which count as held at neither or at both.
 * @param {Object|null} parts - Of the window or of one of its days
 * @param {Array<string>} [unrecordedDays] - The days without a record
 * @returns {string} '~ ' or ''
 */
function movedMark(parts, unrecordedDays = []) {
    if (!Number.isFinite(parts?.moved)) return '';
    const isOff = parts.unsureMoves > Math.abs(parts.moved) * UNSURE_SHARE;
    return isOff || !parts.exact || unrecordedDays.length > 0 ? '~ ' : '';
}

/**
 * What each short row left out, as lines for the panel's warning and the copied text.
 * @param {Object} attribution - From `attributeGoldSources`
 * @returns {Array<string>} One line per row with unpriced items, in table order
 */
export function unpricedSourceLines(attribution) {
    const lines = [];
    for (const key of SOURCE_KEYS) {
        if (!PRICED_SOURCE_KINDS[key]) continue;
        const minimum = attribution?.minimumSourceItems?.[key] || [];
        if (minimum.length > 0) {
            lines.push(
                `${SOURCE_META[key].label}: ${plural(minimum.length, 'item')} counted at a value net worth holds only ` +
                    `as a minimum (${minimum.map(itemLabel).join(', ')}), so this row is ` +
                    (PRICED_SOURCE_KINDS[key] === 'income' ? 'at least that much' : 'only an estimate')
            );
        }
        const items = attribution?.unpricedSourceItems?.[key] || [];
        if (items.length === 0) continue;
        const names = items.map(itemLabel).join(', ');
        const label = SOURCE_META[key].label;
        if (PRICED_SOURCE_KINDS[key] === 'both') {
            lines.push(
                `${label}: ${plural(items.length, 'item')} had no price and counted as nothing (${names}), so this row is only an estimate`
            );
            continue;
        }
        lines.push(
            PRICED_SOURCE_KINDS[key] === 'income'
                ? `${label}: ${plural(items.length, 'item')} had no price and counted as nothing (${names}), so this row is at least that much`
                : `${label}: ${plural(items.length, 'item')} had no price and counted as free (${names}), so this cost is understated`
        );
    }
    const partial = attribution?.partialOfflineSessions || 0;
    if (partial > 0) lines.push(offlinePartialLine(partial));
    if (attribution?.partlyPricedChests > 0) lines.push(chestPartialLine(attribution.partlyPricedChests));
    return lines;
}

/**
 * @param {number} count - Welcome Back sessions in the window with an unpriced item
 * @returns {string} The line the panel, the hover and the copied text share
 */
function offlinePartialLine(count) {
    return `${SOURCE_META.offline.label}: ${plural(count, 'Welcome Back session')} had an item with no price that counted as nothing, so this row is only an estimate`;
}

/**
 * @param {number} count - Chests opened in the window that net worth carried at a minimum
 * @returns {string} The line the panel, the hover and the copied text share
 */
function chestPartialLine(count) {
    return `${SOURCE_META.chests.label}: ${plural(count, 'chest')} had contents or a key not fully priced, so net worth held ${count === 1 ? 'it' : 'them'} at a minimum and this row takes off that same minimum`;
}

/**
 * @param {Object} attribution - The attribution on screen
 * @returns {string|null} What the marketplace row is missing because the trade ledger could not be read whole
 */
function unreadTradesLine(attribution) {
    if (!attribution?.tradesUnread) return null;
    return (
        `${attribution.tradesUnread} could not be read, so those trades are in the residual rather than the ` +
        `${SOURCE_META.marketplace.label} row. Reload the page to try again.`
    );
}

const RESIDUAL_NOTE =
    'Everything the recordings cannot account for (the residual): price moves on days they were not recorded, ' +
    'activity older than a recorder’s window or from while it was not running, and activity nothing records ' +
    '(gifts, guild contributions, trades with the game’s shops). It is shown as it falls out, never spread over ' +
    'the other rows.';

const UNSURE_NOTE =
    '“~”: too much was traded within an hour in which its price moved, or its price moves were too small to be listed, ' +
    'to say this to within 5%.';

/** What each reason for a price change of our own is called on screen */
const OWN_REASONS = {
    settings: 'net worth settings',
    version: 'a script update',
    'custom prices': 'custom prices',
    'enhancing stats': 'enhancing stats',
    'Artisan bonus': 'Artisan bonus',
};

/** How many of the biggest price moves are listed */
const TOP_MOVERS = 5;

/** `+1.20M`, `-300.00K` */
const signed = (value) => (value > 0 ? '+' : '') + networthFormatter(Math.round(value));

/**
 * What a price move is of, by its hrid: an item, a house, an ability or a guild shrine.
 * @param {{hrid: string, kind: string, level: number}} mover - From `totals.movers`
 * @returns {string} Its name with the enhancement or room level
 */
function moverName({ hrid, kind, level }) {
    const game = dataManager.getInitClientData?.();
    const details = {
        item: () => dataManager.getItemDetails?.(hrid),
        house: () => game?.houseRoomDetailMap?.[hrid],
        ability: () => game?.abilityDetailMap?.[hrid],
    }[kind]?.();
    const name = details?.name || itemLabel(hrid);
    if (!(level > 0)) return name;
    return kind === 'item' ? `${name} +${level}` : `${name} ${level}`;
}

/**
 * What is known of the price behind a move: the best offers of its last reading. How many sellers there are is not.
 * @param {Object} mover - From `totals.movers`
 * @returns {string} A few words, or '' when there is nothing odd to say
 */
function moverHint({ restsOnAsk, oddAsk, bid }) {
    if (!restsOnAsk) return '';
    if (!(bid > 0)) return 'a seller’s price, no buyer';
    return oddAsk ? `a seller’s price, no buyer near (best offer ${networthFormatter(Math.round(bid))})` : '';
}

/** The old and new price of a move, '' where the two do not explain it */
const eachText = ({ oldPrice, newPrice }) =>
    Number.isFinite(oldPrice) && Number.isFinite(newPrice)
        ? `${networthFormatter(oldPrice)} → ${networthFormatter(newPrice)} each`
        : '';

/** How much of the change was earned, '' where a share says nothing */
const shareText = (totals) => {
    const share = shareOfChange(totals.parts.earned, totals);
    return share === null ? '' : `Earned is ${Math.round(share)}% of the change.`;
};

/**
 * The parts of the change that nobody earned and the market did not do, in one line; '' when there are none.
 * @param {Object} totals - `attribution.totals`
 * @returns {string}
 */
export function otherPartsText({ parts, ownWhy = [] }) {
    const why = ownWhy.map((reason) => OWN_REASONS[reason] || reason).join(', ');
    return [
        ['a setting switched on or off', parts.settingChange],
        [`changed by ${why || 'your settings'}`, parts.own],
        ['prices that appeared or vanished', parts.apart],
        ['price changes after a trade, which Earned counts too', -parts.overlap],
    ]
        .filter(([, value]) => Math.round(value) !== 0)
        .map(([label, value]) => `${signed(value)} ${label}`)
        .join(' · ');
}

/**
 * Since when prices are recorded, where that is not from the start of the change: the day, or in a window of one day the
 * time, since its day says nothing there.
 * @param {Object} attribution - From `attributeGoldSources`
 * @returns {string} `since 12-30`, or ''
 */
function sinceText({ totals, days = [] }) {
    if (!Number.isFinite(totals?.recordedSince)) return '';
    const day = localDayId(totals.recordedSince);
    if (days.length !== 1 || days[0].day !== day) return `since ${shortDay(day)}`;
    const time = new Date(totals.recordedSince);
    return `since ${[time.getHours(), time.getMinutes()].map((part) => String(part).padStart(2, '0')).join(':')}`;
}

/** What stands in place of the figure where no price moves were recorded */
const unrecordedText = (totals) => (totals.pricesPending ? 'not recorded yet' : 'not recorded');

/**
 * What the three parts cannot say exactly, in plain words.
 * @param {Object} attribution - From `attributeGoldSources`; its days name the recorded ones
 * @returns {Array<string>} Sentences
 */
export function partsCaveats(attribution) {
    const { totals, days = [] } = attribution;
    const { parts, pricesPending } = totals;
    if (pricesPending) return ['Price moves show here after an hour of them; until then they are in “Not explained”.'];
    if (parts.moved === null) {
        return ['Price moves were not recorded for these days, so they are in “Not explained”.'];
    }
    const lines = [];
    const recorded = days.filter((row) => Number.isFinite(row.parts?.moved)).map((row) => shortDay(row.day));
    // The figure itself says since when: only a day missing after that is still to be named
    const since = sinceText(attribution);
    const unrecordedDays = (totals.unrecordedDays || []).filter(
        (day) => !since || day > localDayId(totals.recordedSince)
    );
    if (since) lines.push('Earlier price moves are in “Not explained”.');
    if (unrecordedDays.length > 0) {
        // Whichever list is the shorter one
        lines.push(
            recorded.length > 0 && recorded.length < unrecordedDays.length
                ? `Price moves are recorded for ${recorded.join(', ')} only; those of the other days are in “Not explained”.`
                : `Price moves are not recorded for ${unrecordedDays.map(shortDay).join(', ')}; those of ` +
                      `${unrecordedDays.length === 1 ? 'that day' : 'these days'} are in “Not explained”.`
        );
    } else if (!since && !parts.exact) {
        lines.push('Some price moves could not be recorded; they are in “Not explained”.');
    }
    lines.push(
        'Earned counts most items at today’s price, also on past days. For what you bought or sold, most of what the ' +
            'price did since is taken out; for drops it is not.'
    );
    return lines;
}

/**
 * The top of the panel: the measured change, the parts that add up to it, and the items whose price moved it most.
 * @param {Object} attribution - From `attributeGoldSources`, with `totals.parts`
 * @returns {HTMLElement} The block
 */
export function buildParts(attribution) {
    const { totals } = attribution;
    const { parts } = totals;
    const block = document.createElement('div');
    block.className = 'mwi-gold-sources-parts';
    block.style.cssText = 'margin: 8px 0; font-size: 12px; color: #d1d5db;';
    const line = (className, text, css) => {
        const element = document.createElement('div');
        element.className = className;
        element.style.cssText = css;
        element.textContent = text;
        block.appendChild(element);
        return element;
    };

    const net = line('mwi-gold-sources-parts-net', 'Net worth ', 'font-size: 15px; font-weight: 700;');
    net.appendChild(goldCell(parts.net));

    // Three across, or all under each other where the panel is narrower than 440px
    const row = document.createElement('div');
    row.style.cssText = 'display: flex; flex-wrap: wrap; gap: 4px 12px; margin: 6px 0;';
    const mark = earnedMark(attribution, parts);
    const cells = [
        [
            'earned',
            'Earned',
            parts.earned,
            mark,
            `What the source rows of the table below add up to.${isEarnedUnsure(parts) ? ` ${UNSURE_NOTE}` : ''}`,
        ],
        [
            'moved',
            'Prices moved',
            parts.moved,
            movedMark(parts, totals.unrecordedDays),
            'What price changes alone did to the things you kept holding.',
        ],
        ['rest', 'Not explained', parts.notExplained, mark, RESIDUAL_NOTE],
    ];
    for (const [key, label, value, short, title] of cells) {
        const cell = document.createElement('div');
        cell.className = `mwi-gold-sources-part-${key}`;
        cell.style.cssText = 'flex: 1 1 calc((440px - 100%) * 999); min-width: 0; max-width: 100%;';
        cell.title = title;
        const name = document.createElement('div');
        name.style.cssText = 'font-size: 11px; color: #9ca3af;';
        name.textContent = label;
        const figure = document.createElement('div');
        figure.style.cssText = 'font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums;';
        if (value === null) {
            figure.textContent = unrecordedText(totals);
            figure.style.color = '#9ca3af';
        } else figure.appendChild(goldCell(value, short));
        const since = key === 'moved' ? sinceText(attribution) : '';
        if (since) {
            // Beside the figure, or right under it where the cell is too narrow for both
            const note = document.createElement('span');
            note.style.cssText = 'display: inline-block; font-size: 11px; font-weight: 400; color: #9ca3af;';
            note.textContent = since;
            figure.append(' ', note);
        }
        cell.append(name, figure);
        row.appendChild(cell);
    }
    block.appendChild(row);

    const small = 'font-size: 10px; color: #9ca3af; margin-top: 2px;';
    const share = shareText(totals);
    if (share) line('mwi-gold-sources-parts-share', share, small);
    const others = otherPartsText(totals);
    if (others) line('mwi-gold-sources-parts-others', `Also: ${others}`, small);
    for (const text of partsCaveats(attribution)) line('mwi-gold-sources-parts-caveat', text, small);

    const movers = (totals.movers || []).slice(0, TOP_MOVERS);
    if (movers.length > 0) {
        const hint = movers.some(eachText) ? ' (tap for the price)' : '';
        line('mwi-gold-sources-movers-title', `Biggest price moves${hint}:`, 'margin-top: 8px;');
    }
    for (const mover of movers) block.appendChild(buildMover(mover));
    return block;
}

/**
 * One price move: icon, name and amount, what is known of the price under it, and the old and new price on a press.
 * @param {Object} mover - From `totals.movers`
 * @returns {HTMLElement} A button, or a plain line where there are no two prices to show
 */
function buildMover(mover) {
    const prices = eachText(mover);
    const button = document.createElement(prices ? 'button' : 'div');
    button.className = 'mwi-gold-sources-mover';
    button.style.cssText = `display: flex; align-items: flex-start; gap: 6px; width: 100%; padding: 3px 0; border: none;
        background: none; color: inherit; font: inherit; text-align: left;`;

    const sheet = { item: 'items', ability: 'abilities' }[mover.kind];
    if (sheet) {
        const icon = spriteIcon(mover.hrid, 18, sheet);
        icon.setAttribute('aria-hidden', 'true');
        button.appendChild(icon);
    }

    const text = document.createElement('span');
    text.style.cssText = 'flex: 1; min-width: 0; overflow-wrap: anywhere;';
    const name = document.createElement('span');
    name.textContent = moverName(mover);
    text.appendChild(name);
    const under = (className, content) => {
        const element = document.createElement('span');
        element.className = className;
        element.style.cssText = 'display: block; font-size: 10px; color: #9ca3af;';
        element.textContent = content;
        text.appendChild(element);
        return element;
    };
    const hint = moverHint(mover);
    if (hint) under('mwi-gold-sources-mover-hint', hint);
    if (prices) {
        button.type = 'button';
        button.title = prices;
        button.style.cursor = 'pointer';
        button.setAttribute('aria-expanded', 'false');
        const price = under('mwi-gold-sources-mover-price', prices);
        price.style.display = 'none';
        button.addEventListener('click', () => {
            const open = price.style.display === 'none';
            price.style.display = open ? 'block' : 'none';
            button.setAttribute('aria-expanded', String(open));
        });
    }

    const amount = goldCell(mover.change);
    amount.style.flex = '0 0 auto';
    button.append(text, amount);
    return button;
}

/**
 * The same parts and moves as text, for Copy.
 * @param {Object} attribution - From `attributeGoldSources`
 * @returns {Array<string>} Lines, none without a measured change
 */
function partsAsText(attribution) {
    const totals = attribution?.totals;
    const parts = totals?.parts;
    if (!parts) return [];
    const mark = earnedMark(attribution, parts);
    const since = sinceText(attribution);
    const moved =
        parts.moved === null
            ? unrecordedText(totals)
            : movedMark(parts, totals.unrecordedDays) + signed(parts.moved) + (since && ` ${since}`);
    const lines = [
        `Net worth ${signed(parts.net)}`,
        `  Earned: ${mark}${signed(parts.earned)}`,
        `  Prices moved: ${moved}`,
        `  Not explained: ${mark}${signed(parts.notExplained)}`,
    ];
    const share = shareText(totals);
    if (share) lines.push(`  ${share}`);
    const others = otherPartsText(totals);
    if (others) lines.push(`  Also: ${others}`);
    lines.push(...partsCaveats(attribution).map((text) => `  ${text}`));
    const movers = (totals.movers || []).slice(0, TOP_MOVERS);
    if (movers.length > 0) lines.push('Biggest price moves:');
    for (const mover of movers) {
        const known = [eachText(mover), moverHint(mover)].filter(Boolean).join('; ');
        lines.push(`  ${moverName(mover)}: ${signed(mover.change)}${known ? ` (${known})` : ''}`);
    }
    lines.push('');
    return lines;
}

/** What each category of the residual decomposition is called on screen */
const CATEGORY_LABELS = { gold: 'gold', items: 'items', fixed: 'fixed' };

/**
 * The residual decomposition, as one line.
 *
 * The residual is one grey number and it cannot say which of its four causes it
 * was. These three can: the same two snapshots the day's delta is measured from
 * also carry the coins, the item valuations and the house-and-abilities cost
 * separately, so a residual that is all `items` is the market repricing stock
 * that never moved, and one that is all `gold` is coins arriving from something
 * nothing here records.
 *
 * Nothing is subtracted from them — a marketplace fill moves gold and items at
 * once, and splitting the sources across the three would be an invention. A
 * category the snapshots cannot measure says so rather than reading zero.
 *
 * @param {Object|null} categories - A row's or the totals' `categories`
 * @returns {string} The line, or '' when there is nothing measurable to say
 */
export function categoryLineText(categories) {
    if (!categories) return '';
    const parts = [];
    for (const key of CATEGORY_KEYS) {
        const value = categories[key];
        parts.push(
            `${CATEGORY_LABELS[key]} ` +
                (Number.isFinite(value)
                    ? (value > 0 ? '+' : '') + networthFormatter(Math.round(value))
                    : 'not recorded')
        );
    }
    const excluded = excludedChange(categories);
    if (excluded !== 0) parts.push(`excluded ${excluded > 0 ? '+' : ''}${networthFormatter(Math.round(excluded))}`);
    return `Measured change by asset: ${parts.join(' · ')}`;
}

/** Each asset figure is stored rounded, so a difference of a few coins is not an excluded asset */
const ROUNDING_COINS = 10;

/**
 * What the assets left out of net worth moved by: the total carries them and the three categories do not.
 * @param {Object|null} categories - A row's or the totals' `categories`
 * @returns {number} Coins, 0 when there is none or it cannot be told
 */
function excludedChange(categories) {
    if (!Number.isFinite(categories?.sum) || !Number.isFinite(categories?.total)) return 0;
    const difference = categories.total - categories.sum;
    return Math.abs(difference) > ROUNDING_COINS ? difference : 0;
}

/**
 * How much of the window's change one figure is, as a percentage. The part a net worth setting moved is nobody's
 * income, so it is not in the change being explained. A figure running the other way explains none of the change
 * and has no share: 5M earned in a week that lost 20M is not 25% of the loss. A setting that repriced everything moved
 * the change by an unknown amount, and then nothing has one.
 * @param {number|null} value - Coins
 * @param {Object|null} totals - `attribution.totals`
 * @returns {number|null} 0 or more, or null when it has no share
 */
export function shareOfChange(value, totals) {
    if (!Number.isFinite(value) || !Number.isFinite(totals?.delta)) return null;
    if (totals.repricingChanges?.length > 0) return null;
    const change = totals.delta - (totals.settingChange || 0);
    if (change === 0 || value * change < 0) return null;
    return Math.abs(value / change) * 100;
}

/**
 * The longer version, for a tooltip: what the three are and why they may not
 * add up to the figure beside them.
 * @param {Object|null} categories - A row's or the totals' `categories`
 * @returns {string} Tooltip text, or '' when there is nothing to say
 */
export function categoryTooltipText(categories) {
    if (!categories) {
        return (
            'There is no pair of net worth snapshots to difference here, so the change cannot be split by asset ' +
            'category. It is not a change of zero in each.'
        );
    }

    const lines = [
        'Where the measured change actually sat, from the same two snapshots the change itself is measured from.',
        'gold — coins on hand. items — inventory without the coins, equipment and open listings. fixed — houses, ' +
            'abilities and shrines.',
        'These are the raw category changes, not the residual split up: no source is subtracted from them, because ' +
            'a marketplace fill moves gold and items at once and any split would be invented.',
    ];

    const unmeasured = CATEGORY_KEYS.filter((key) => !Number.isFinite(categories[key]));
    if (unmeasured.length > 0) {
        lines.push(
            `${unmeasured.map((key) => CATEGORY_LABELS[key]).join(' and ')} could not be measured — one of the two ` +
                'snapshots predates the field, so it is left blank rather than counted as no change.'
        );
    }

    if (excludedChange(categories) !== 0) {
        lines.push(
            `The three add to ${networthFormatter(Math.round(categories.sum))} against a total change of ` +
                `${networthFormatter(Math.round(categories.total))}; the difference is assets you excluded from ` +
                'net worth, which the total carries and the categories do not.'
        );
    }

    return lines.join('\n');
}

/**
 * @param {Object|null} attribution - From `attributeGoldSources`
 * @returns {boolean} Whether "Prices moved" has a figure, which the older market line would only repeat
 */
const pricesRecorded = (attribution) => Number.isFinite(attribution?.totals?.parts?.moved);

/**
 * The market movement line: price drift on stock held through the detail
 * snapshots' own window.
 *
 * Scoped out loud to the hours it actually covers, because that window is
 * whatever the tab has been open for and is not one of the local days in the
 * table above.
 *
 * @param {Object|null} movement - `attribution.marketMovement`
 * @returns {string} The line, or '' when there is nothing to report
 */
export function marketMovementText(movement) {
    if (!movement || !Number.isFinite(movement.value)) {
        return (
            'Market movement: not enough recorded — item-level snapshots are taken hourly while the game is open, ' +
            'and two of them are needed to compare a price against itself.'
        );
    }
    const hours = movement.hours >= 1 ? Math.round(movement.hours) : Math.round(movement.hours * 10) / 10;
    const amount = (movement.value > 0 ? '+' : '') + networthFormatter(Math.round(movement.value));
    return (
        `Market movement (last ${hours}h): ${amount} on ${plural(movement.heldItems, 'item')} held right ` +
        'through that window'
    );
}

/**
 * Both sides of the chest row: what came out of what was opened, and what net worth held it at.
 * @param {Object|null} attribution - From `attributeGoldSources`
 * @returns {string} The line, or '' when nothing was opened
 */
export function chestSidesText(attribution) {
    const { loot = 0, worth = 0 } = attribution?.totals?.chests || {};
    if (loot === 0 && worth === 0) return '';
    const out = attribution.unpricedChestItems > 0 ? '≥ ' : '';
    const held = attribution.partlyPricedChests > 0 || attribution.unpricedChestKeys > 0 ? '≥ ' : '';
    return (
        `Came out ${out}${networthFormatter(Math.round(loot))} · ` +
        `boxes and keys were worth ${held}${networthFormatter(Math.round(worth))}`
    );
}

/**
 * What the labyrinth row does not have, in one sentence each.
 * @param {Object|null} basis - `attribution.labyrinthBasis`
 * @returns {string} The sentences, or '' when every run has its rewards and supplies
 */
export function labyrinthCoverageText(basis) {
    const parts = [];
    if (basis?.noRewards > 0) {
        parts.push(
            basis.noRewards === 1
                ? '1 run without recorded rewards is left out.'
                : `${basis.noRewards} runs without recorded rewards are left out.`
        );
    }
    if (basis?.partRewards > 0) {
        parts.push(
            `${plural(basis.partRewards, 'run')} not seen to the end (or still going), so ` +
                `${basis.partRewards === 1 ? 'it' : 'they'} brought at least what is counted.`
        );
    }
    if (basis?.noSupplies > 0) {
        parts.push(
            `${plural(basis.noSupplies, 'run')} with no record of supplies used (a run still going has none until it ` +
                'ends), so what they cost is not taken off and this row is too high.'
        );
    }
    if (basis?.partSupplies > 0) {
        parts.push(
            `${plural(basis.partSupplies, 'run')} with only part of the supplies recorded: they cost more than is ` +
                'taken off here, so this row is too high.'
        );
    }
    if (basis?.runs > 0 && config.getSetting('labyrinthRunLedger') === false) {
        parts.push(
            'Supplies are not being recorded: the “Labyrinth: record what each run leaves unspent” setting is off.'
        );
    }
    if (basis?.ambiguousEntries > 0) {
        parts.push(
            `${plural(basis.ambiguousEntries, 'loot log record')} lay across a different run and ` +
                `${basis.ambiguousEntries === 1 ? 'was' : 'were'} set aside rather than counted twice.`
        );
    }
    return parts.join(' ');
}

/**
 * The Alchemy row by action: what each kind made, which add up to the row.
 * @param {Object|null} attribution - From `attributeGoldSources`
 * @returns {Array<{kind: string, label: string, value: number}>} The kinds that moved anything, biggest first
 */
export function alchemyKindLines(attribution) {
    return Object.entries(attribution?.totals?.alchemyKinds || {})
        .filter(([, value]) => Math.round(value) !== 0)
        .map(([kind, value]) => ({ kind, label: ALCHEMY_KIND_LABELS[kind] || kind, value }))
        .sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
}

/**
 * The settings that repriced what is owned inside the window, one line each.
 * @param {Object|null} totals - `attribution.totals`
 * @returns {Array<string>} Lines, empty when there was none
 */
export function repricingLines(totals) {
    return (totals?.repricingChanges || []).map(
        ({ day, text }) =>
            `${day}: ${text}. This repriced what you own, by an amount that cannot be told apart from the market, ` +
            'so it is in the residual.'
    );
}

/**
 * The one line saying which days the totals span, when that is fewer than the window shows.
 * @param {Object|null} totals - `attribution.totals`
 * @returns {string} The line, or '' when every day is covered or nothing was measured
 */
export function coveredDaysText(totals) {
    const covered = totals?.coveredDays;
    if (!covered) return '';
    return (
        `Totals cover ${covered.first} to ${covered.last}, the days between the first and last net worth ` +
        'readings. The bars show every day.'
    );
}

/**
 * The whole attribution as plain text, for pasting into a chat or a note.
 *
 * Mirrors what the bars and table already draw — the same day rows, the same
 * source order, the same residual — so what a user copies out says exactly
 * what the panel on screen said, not a re-derived summary that could drift
 * from it.
 *
 * @param {Object} attribution - From `attributeGoldSources`
 * @returns {string} Plain text block
 */
export function formatAttributionAsText(attribution) {
    const lines = [];
    const from = attribution?.from;
    const to = attribution?.to;
    lines.push(
        Number.isFinite(from) && Number.isFinite(to)
            ? `Where the gold came from — ${localDayId(from)} to ${localDayId(to)}`
            : 'Where the gold came from'
    );
    lines.push('');
    lines.push(...partsAsText(attribution));

    const rows = attribution?.days || [];
    if (rows.length > 0) {
        lines.push('By day:');
        for (const row of rows) {
            const figure = (value) => (value > 0 ? '+' : '') + networthFormatter(Math.round(value));
            const mark = earnedMark(attribution, row.parts);
            const parts = [`explained ${mark}${figure(row.explained || 0)}`];
            if (row.settingChange) parts.push(`setting change ${figure(row.settingChange)}`);
            for (const [key, value] of extraParts(row.parts)) {
                const short = key === 'repriced' ? movedMark(row.parts) : '';
                parts.push(`${PART_LABELS[key].toLowerCase()} ${short}${figure(value)}`);
            }
            if (Number.isFinite(row.residual))
                parts.push(`${PART_LABELS.residual.toLowerCase()} ${mark}${figure(row.residual)}`);
            const value = Number.isFinite(row.delta) ? figure(row.delta) : 'no data';
            lines.push(`  ${row.day}: ${value} (${parts.join(', ')})`);
        }
        lines.push('');
    }

    const coveredLine = coveredDaysText(attribution?.totals);
    if (coveredLine) {
        lines.push(coveredLine);
        lines.push('');
    }

    lines.push('By source:');
    const totals = attribution?.totals?.sources || {};
    for (const key of SOURCE_KEYS) {
        const meta = SOURCE_META[key];
        const value = totals[key] || 0;
        lines.push(
            `  ${meta.label}: ${sourceShortMark(attribution, key)}${value > 0 ? '+' : ''}${networthFormatter(Math.round(value))}`
        );
        const chestSides = key === 'chests' ? chestSidesText(attribution) : '';
        if (chestSides) lines.push(`    ${chestSides}`);
        const labyrinthNote = key === 'labyrinth' ? labyrinthCoverageText(attribution?.labyrinthBasis) : '';
        if (labyrinthNote) lines.push(`    ${labyrinthNote}`);
        for (const line of key === 'alchemy' ? alchemyKindLines(attribution) : []) {
            lines.push(`    ${line.label}: ${line.value > 0 ? '+' : ''}${networthFormatter(Math.round(line.value))}`);
        }
    }
    const settingStep = attribution?.totals?.settingChange ?? 0;
    if (settingStep !== 0) {
        lines.push(`  Setting change: ${settingStep > 0 ? '+' : ''}${networthFormatter(Math.round(settingStep))}`);
    }
    const measured = attribution?.totals?.parts;
    for (const [key, value] of extraParts(measured)) {
        const short = key === 'repriced' ? movedMark(measured, attribution.totals.unrecordedDays) : '';
        lines.push(`  ${PART_LABELS[key]}: ${short}${signed(value)}`);
    }
    const residual = attribution?.totals?.residual;
    lines.push(
        `  ${PART_LABELS.residual} (residual): ${
            Number.isFinite(residual)
                ? earnedMark(attribution, measured) +
                  (residual > 0 ? '+' : '') +
                  networthFormatter(Math.round(residual))
                : '—'
        }`
    );
    const unreadTrades = unreadTradesLine(attribution);
    if (unreadTrades) {
        lines.push('');
        lines.push(unreadTrades);
    }
    const unpricedLines = unpricedSourceLines(attribution);
    if (unpricedLines.length > 0) {
        lines.push('');
        lines.push('Not fully priced (≥ at least, ~ estimate or understated cost):');
        for (const line of unpricedLines) lines.push(`  ${line}`);
    }
    lines.push('');

    const delta = attribution?.totals?.delta;
    lines.push(
        `Measured net worth change: ${
            Number.isFinite(delta) ? (delta > 0 ? '+' : '') + networthFormatter(Math.round(delta)) : 'not measured'
        }`
    );
    lines.push(...repricingLines(attribution?.totals));
    if (!pricesRecorded(attribution)) lines.push(marketMovementText(attribution?.marketMovement));

    return lines.join('\n');
}

/**
 * A day id as `MM-DD`, which is what a per-day axis needs.
 * @param {string} dayId - `YYYY-MM-DD`
 * @returns {string} Short label
 */
function shortDay(dayId) {
    return String(dayId || '').slice(5);
}

/**
 * When a recording starts, phrased for a tooltip.
 * @param {number|null} since - Milliseconds since the epoch, or null
 * @returns {string} A sentence
 */
export function coverageText(since) {
    if (!Number.isFinite(since)) return 'Nothing has been recorded for this source yet.';
    return `Covers activity since ${localDayId(since)}, when recording began.`;
}

/** `n thing` / `n things` */
function plural(count, word, many = `${word}s`) {
    return `${count} ${count === 1 ? word : many}`;
}

/**
 * What the combat row's Basis cell says.
 *
 * "Measured" alone was the whole bug in one word: it read the same whether the
 * loot log had recorded the week, whether the archived runs had filled in for
 * it, or whether nothing had recorded anything and the zero was ignorance. The
 * vocabulary is kept — a measured figure still says Measured — and what
 * measured it is said after it.
 *
 * @param {Object|null} basis - `attribution.combatBasis`
 * @returns {string|null} The cell text, or null when there is nothing extra to say
 */
export function combatBasisLabel(basis) {
    if (!basis) return null;
    const loot = basis.lootLogDays || 0;
    const feed = basis.sessionDays || 0;
    if (loot > 0 && feed > 0) return `Measured — loot log ${loot}d, battle feed ${feed}d`;
    if (loot > 0) return 'Measured — loot log';
    if (feed > 0) return 'Measured — battle feed';
    return basis.combatRan ? 'Not recorded' : 'Measured';
}

/**
 * The combat row's coverage sentences: which recording spoke, when it last did,
 * and what neither of them covers.
 *
 * @param {Object|null} basis - `attribution.combatBasis`
 * @returns {string} A sentence or three, or '' when there is nothing to add
 */
export function combatCoverageText(basis) {
    if (!basis) return '';
    const parts = [];

    parts.push(
        Number.isFinite(basis.lastLootLog)
            ? `The loot log last recorded combat on ${localDayId(basis.lastLootLog)}.`
            : 'The loot log has never recorded combat — the game only sends it while its own panel is open.'
    );

    if (basis.sessionDays > 0) {
        const live = basis.liveDays > 0 ? `, ${plural(basis.liveDays, 'day')} of it recorded live as it happened` : '';
        parts.push(`The battle feed filled ${plural(basis.sessionDays, 'day')}${live}.`);
    }
    if (basis.emptySessions > 0) {
        parts.push(`${plural(basis.emptySessions, 'recorded run')} carried no loot of your own.`);
    }
    // An attribution from before the live record existed has no `capReached`
    if (basis.capReached ?? basis.sessionsHeld >= basis.sessionCap) {
        parts.push(
            Number.isFinite(basis.liveSince)
                ? `Only the ${basis.sessionCap} most recent runs are archived and the live record starts on ` +
                      `${localDayId(basis.liveSince)}, so days before both are not covered by the feed.`
                : `Only the ${basis.sessionCap} most recent runs are kept, so days before them are not covered by ` +
                      'the feed.'
        );
    }
    if (basis.offlineCombat > 0) {
        parts.push(
            'Combat loot that fell while you were offline is left to the offline row, which already counts it ' +
                'from the Welcome Back summary.'
        );
    }
    if (basis.ambiguousEntries > 0) {
        parts.push(
            `${plural(basis.ambiguousEntries, 'loot log record')} lay across a different run and ` +
                `${basis.ambiguousEntries === 1 ? 'was' : 'were'} set aside rather than counted twice.`
        );
    }
    if (basis.uncoveredDays > 0) {
        parts.push(
            `${plural(basis.uncoveredDays, 'day')} in this window have neither recording, so whatever combat ` +
                'earned on them is in the residual.'
        );
    }

    return parts.join(' ');
}

/**
 * The tooltip for one source row.
 * @param {string} key - Source key
 * @param {Object} coverage - `attributeGoldSources` coverage map
 * @param {Object} [combatBasis] - `attribution.combatBasis`, for the combat row
 * @returns {string} Tooltip text
 */
export function sourceTooltip(key, coverage, combatBasis = null) {
    const meta = SOURCE_META[key];
    if (!meta) return '';
    const kind =
        (key === 'combat' ? combatBasisLabel(combatBasis) : null) || (meta.measured ? 'Measured' : 'Estimated');
    const extra = key === 'combat' ? combatCoverageText(combatBasis) : '';
    return (
        `${meta.label} — ${kind}\nData source: ${meta.source}\n${meta.note}\n${coverageText(coverage?.[key])}` +
        (extra ? ` ${extra}` : '')
    );
}

/**
 * A signed gold figure, colored.
 * @param {number|null} value - Coins
 * @param {string} [mark] - A "≥ " or "~ " in front, for a figure short of an unpriced item
 * @returns {HTMLElement} A span
 */
function goldCell(value, mark = '') {
    const span = document.createElement('span');
    if (!Number.isFinite(value)) {
        span.textContent = '—';
        span.style.color = '#6b7280';
        return span;
    }
    span.textContent = mark + (value > 0 ? '+' : '') + networthFormatter(Math.round(value));
    span.style.color = value > 0 ? '#22c55e' : value < 0 ? '#f87171' : '#9ca3af';
    return span;
}

/**
 * The per-day stacked bars.
 *
 * Scaled to the largest single day in the window, so the bars are comparable
 * with each other rather than each being full width.
 *
 * @param {Object} attribution - From `attributeGoldSources`
 * @returns {HTMLElement} The chart block
 */
export function buildBars(attribution) {
    const block = document.createElement('div');
    block.className = 'mwi-gold-sources-bars';
    block.style.cssText = 'display: flex; flex-direction: column; gap: 3px; margin: 10px 0;';

    const rows = attribution?.days || [];

    // The scale is the biggest one-sided total any day reaches, so a day of
    // pure income and a day of pure loss are drawn at the same weight
    let scale = 0;
    for (const row of rows) {
        let positive = 0;
        let negative = 0;
        for (const key of SOURCE_KEYS) {
            const value = row.sources[key];
            if (value > 0) positive += value;
            else negative -= value;
        }
        if (Number.isFinite(row.residual)) {
            if (row.residual > 0) positive += row.residual;
            else negative -= row.residual;
        }
        for (const [, value] of [['settingChange', row.settingChange || 0], ...extraParts(row.parts)]) {
            if (value > 0) positive += value;
            else negative -= value;
        }
        scale = Math.max(scale, positive, negative);
    }
    if (scale <= 0) scale = 1;

    for (const row of rows) {
        const line = document.createElement('div');
        line.style.cssText = 'display: flex; align-items: center; gap: 6px; font-size: 11px;';

        const label = document.createElement('span');
        label.textContent = shortDay(row.day);
        label.style.cssText = 'width: 38px; flex: 0 0 38px; color: #9ca3af;';
        line.appendChild(label);

        const track = document.createElement('div');
        track.className = 'mwi-gold-sources-track';
        track.style.cssText = 'flex: 1; display: flex; height: 14px; background: rgba(255,255,255,0.04);';

        const segments = [];
        for (const key of SOURCE_KEYS) segments.push([key, row.sources[key]]);
        if (row.settingChange) segments.push(['settingChange', row.settingChange]);
        segments.push(...extraParts(row.parts));
        if (Number.isFinite(row.residual)) segments.push(['residual', row.residual]);

        // Costs first so they read as a block on the left, then income
        const ordered = [...segments.filter(([, value]) => value < 0), ...segments.filter(([, value]) => value > 0)];

        for (const [key, value] of ordered) {
            const segment = document.createElement('div');
            const width = (Math.abs(value) / scale) * 100;
            const meta = SOURCE_META[key];
            segment.className = `mwi-gold-sources-seg mwi-gold-sources-seg-${key}`;
            segment.style.cssText = [
                `width: ${width.toFixed(2)}%`,
                `background: ${SOURCE_COLORS[key] || '#6b7280'}`,
                value < 0 ? 'opacity: 0.55' : 'opacity: 0.9',
            ].join('; ');
            const short = sourceShortMark(attribution, key);
            const partMark =
                { repriced: movedMark(row.parts), residual: earnedMark(attribution, row.parts) }[key] || '';
            segment.title =
                `${meta?.label || PART_LABELS[key]} on ${row.day}: ${short || partMark}${value > 0 ? '+' : ''}` +
                `${networthFormatter(Math.round(value))}` +
                (short
                    ? `\n${short.trim()} ${
                          PRICED_SOURCE_KINDS[key] === 'income'
                              ? 'At least this much: some items in this row had no price, or only a minimum'
                              : PRICED_SOURCE_KINDS[key] === 'both'
                                ? 'Some items in this row had no price, or only a minimum'
                                : 'Some items in this row had no price and counted as free'
                      }.`
                    : '');
            track.appendChild(segment);
        }

        line.appendChild(track);

        const total = document.createElement('span');
        total.style.cssText = 'width: 74px; flex: 0 0 74px; text-align: right;';
        total.appendChild(goldCell(row.delta));
        const categoryLine = categoryLineText(row.categories);
        total.title =
            row.delta === null
                ? 'No net worth snapshot on this day, so there is no measured change to split.'
                : `Measured net worth change on ${row.day}` + (categoryLine ? `\n${categoryLine}` : '');
        line.appendChild(total);

        block.appendChild(line);
    }

    if (rows.length === 0) {
        const empty = document.createElement('div');
        empty.textContent = 'No days in this window yet.';
        empty.style.cssText = 'color: #9ca3af; font-size: 11px;';
        block.appendChild(empty);
    }

    return block;
}

/** Rows that are not part of the change being explained, or only put a double count right */
const NOT_IN_SHARE = new Set(['settingChange', 'own', 'apart', 'overlap']);

/**
 * The totals table, residual included as a row of its own.
 * @param {Object} attribution - From `attributeGoldSources`
 * @returns {HTMLElement} The table block
 */
export function buildTotalsTable(attribution) {
    const table = document.createElement('table');
    table.className = 'mwi-gold-sources-table';
    table.style.cssText = 'width: 100%; border-collapse: collapse; font-size: 12px;';

    const head = document.createElement('tr');
    for (const [text, align] of [
        ['Source', 'left'],
        ['Total', 'right'],
        ['Share of change', 'right'],
        ['Basis', 'left'],
    ]) {
        const cell = document.createElement('th');
        cell.textContent = text;
        if (text === 'Share of change') {
            cell.title =
                'How much of the measured change this row is, with what a net worth setting moved left out. A row ' +
                'that ran against the change has no share of it, and none has one when a setting repriced what you own.';
        }
        cell.style.cssText = `text-align: ${align}; padding: 3px 6px; color: #9ca3af; font-weight: 600;
            border-bottom: 1px solid rgba(255,255,255,0.12);`;
        head.appendChild(cell);
    }
    table.appendChild(head);

    const totals = attribution?.totals?.sources || {};
    const delta = attribution?.totals?.delta ?? null;
    const residual = attribution?.totals?.residual ?? null;

    // A loss explained by a loss is a positive share of it, a row running against the change has none (its direction
    // is on the amount beside it), and the setting-change row is not part of what is being explained
    const share = (key, value) => {
        const percent = NOT_IN_SHARE.has(key) ? null : shareOfChange(value, attribution?.totals);
        return percent === null ? '—' : `${percent.toFixed(0)}%`;
    };

    const addRow = (key, label, value, tooltip, basis, emphasis = false, mark = '') => {
        const tr = document.createElement('tr');
        tr.className = `mwi-gold-sources-row mwi-gold-sources-row-${key}`;
        tr.title = tooltip;

        const name = document.createElement('td');
        name.style.cssText = `padding: 3px 6px; ${emphasis ? 'font-weight: 700;' : ''}`;
        const swatch = document.createElement('span');
        swatch.style.cssText = `display: inline-block; width: 8px; height: 8px; margin-right: 6px;
            background: ${SOURCE_COLORS[key] || '#6b7280'};`;
        name.appendChild(swatch);
        name.appendChild(document.createTextNode(label));
        tr.appendChild(name);

        const amount = document.createElement('td');
        amount.style.cssText = 'padding: 3px 6px; text-align: right; font-variant-numeric: tabular-nums;';
        amount.appendChild(goldCell(value, mark));
        tr.appendChild(amount);

        const shareCell = document.createElement('td');
        shareCell.textContent = share(key, value);
        shareCell.style.cssText = 'padding: 3px 6px; text-align: right; color: #9ca3af;';
        tr.appendChild(shareCell);

        const basisCell = document.createElement('td');
        basisCell.textContent = basis;
        basisCell.style.cssText = 'padding: 3px 6px; color: #9ca3af;';
        tr.appendChild(basisCell);

        table.appendChild(tr);
    };

    // A line under a row, across the whole table so that a phone can read it without a hover
    const addSubLine = (key, text, tooltip) => {
        const tr = document.createElement('tr');
        tr.className = `mwi-gold-sources-row-${key}`;
        tr.title = tooltip;
        const cell = document.createElement('td');
        cell.colSpan = 4;
        cell.style.cssText = 'padding: 0 6px 4px 20px; font-size: 10px; color: #9ca3af;';
        cell.textContent = text;
        tr.appendChild(cell);
        table.appendChild(tr);
    };

    // A part of the row above: its name indented, its figure in the same column, no share or basis of its own
    const addSubRow = (key, label, value) => {
        const tr = document.createElement('tr');
        tr.className = `mwi-gold-sources-row-${key}`;
        const name = document.createElement('td');
        name.style.cssText = 'padding: 0 6px 2px 20px; font-size: 10px; color: #9ca3af;';
        name.textContent = label;
        const amount = document.createElement('td');
        amount.style.cssText =
            'padding: 0 6px 2px; font-size: 10px; text-align: right; font-variant-numeric: tabular-nums;';
        amount.appendChild(goldCell(value));
        const rest = document.createElement('td');
        rest.colSpan = 2;
        tr.append(name, amount, rest);
        table.appendChild(tr);
    };

    const combatBasis = attribution?.combatBasis || null;
    for (const key of SOURCE_KEYS) {
        const meta = SOURCE_META[key];
        const basis =
            (key === 'combat' ? combatBasisLabel(combatBasis) : null) || (meta.measured ? 'Measured' : 'Estimated');
        const mark = sourceShortMark(attribution, key);
        addRow(
            key,
            meta.label,
            totals[key] || 0,
            sourceTooltip(key, attribution?.coverage, combatBasis) +
                (mark
                    ? `\n${mark.trim()} ${
                          key === 'offline'
                              ? offlinePartialLine(attribution.partialOfflineSessions)
                              : key === 'chests'
                                ? chestPartialLine(attribution.partlyPricedChests)
                                : unpricedSourceLines({
                                      unpricedSourceItems: { [key]: attribution.unpricedSourceItems?.[key] },
                                      minimumSourceItems: { [key]: attribution.minimumSourceItems?.[key] },
                                  }).join('. ')
                      }.`
                    : ''),
            basis,
            false,
            mark
        );
        const chestSides = key === 'chests' ? chestSidesText(attribution) : '';
        if (chestSides) addSubLine('chest-sides', chestSides, meta.note);
        const labyrinthNote = key === 'labyrinth' ? labyrinthCoverageText(attribution?.labyrinthBasis) : '';
        if (labyrinthNote) addSubLine('labyrinth-note', labyrinthNote, meta.note);
        if (key === 'alchemy') {
            for (const line of alchemyKindLines(attribution)) addSubRow(`alchemy-${line.kind}`, line.label, line.value);
        }
    }

    // Present only when a net worth setting was changed inside the window: its step is not income and not
    // the market, so it is named here instead of sitting in the residual
    const settingChange = attribution?.totals?.settingChange ?? 0;
    if (settingChange !== 0) {
        addRow(
            'settingChange',
            'Setting change',
            settingChange,
            'Turning a net worth setting on or off (for example including a token) changed the total without anything being earned. The step is taken out of the residual below.',
            'Not income'
        );
    }

    const parts = attribution?.totals?.parts;
    for (const [key, value] of extraParts(parts)) {
        const isMoved = key === 'repriced';
        const short = isMoved ? movedMark(parts, attribution.totals.unrecordedDays) : '';
        addRow(key, PART_LABELS[key], value, PART_NOTES[key], isMoved ? 'Measured' : 'Not income', false, short);
    }

    const netMark = earnedMark(attribution, parts);
    addRow(
        'residual',
        `${PART_LABELS.residual} (residual)`,
        residual,
        RESIDUAL_NOTE +
            (netShortMark(attribution)
                ? ' Some priced rows are short of an unpriced item, so this residual is not exact either.'
                : '') +
            (isEarnedUnsure(parts) ? ` ${UNSURE_NOTE}` : ''),
        'Not attributed',
        true,
        netMark
    );

    // The sub-line under the residual: not a split of the residual, but the
    // same window's change read off the snapshots by asset category, which is
    // what separates "the market repriced the vault" from "coins appeared"
    const categories = attribution?.totals?.categories || null;
    addSubLine(
        'categories',
        categoryLineText(categories) ||
            'No pair of snapshots in this window, so the change cannot be split by asset category.',
        categoryTooltipText(categories)
    );

    const totalRow = document.createElement('tr');
    totalRow.className = 'mwi-gold-sources-row-total';
    totalRow.title = 'The net worth history’s own figure for this window: the last snapshot against the one before it.';
    const totalName = document.createElement('td');
    totalName.textContent = 'Measured net worth change';
    totalName.style.cssText = `padding: 5px 6px; font-weight: 700;
        border-top: 1px solid rgba(255,255,255,0.12);`;
    totalRow.appendChild(totalName);
    const totalValue = document.createElement('td');
    totalValue.style.cssText = `padding: 5px 6px; text-align: right; font-weight: 700;
        border-top: 1px solid rgba(255,255,255,0.12); font-variant-numeric: tabular-nums;`;
    totalValue.appendChild(goldCell(delta));
    totalRow.appendChild(totalValue);
    for (let i = 0; i < 2; i += 1) {
        const filler = document.createElement('td');
        filler.style.cssText = 'border-top: 1px solid rgba(255,255,255,0.12);';
        totalRow.appendChild(filler);
    }
    table.appendChild(totalRow);

    return table;
}

/**
 * The whole body of the panel for one attribution.
 *
 * Split out from the modal so a test can render it without opening anything.
 *
 * @param {Object} attribution - From `attributeGoldSources`
 * @param {Object} [options] - Extras the attribution does not carry
 * @param {Array<Object>} [options.series] - Net worth snapshots, for the calendar section
 * @param {number} [options.now] - Clock, injectable for tests
 * @param {Function|null} [options.onSelectDay] - Called with a calendar cell's `day` id when clicked
 * @returns {HTMLElement} The body element
 */
export function buildPanelBody(attribution, { series = null, now = undefined, onSelectDay = null } = {}) {
    const body = document.createElement('div');
    body.className = 'mwi-gold-sources-body';

    if (attribution?.totals?.parts) body.appendChild(buildParts(attribution));
    else {
        const summary = document.createElement('div');
        summary.className = 'mwi-gold-sources-summary';
        summary.style.cssText = 'font-size: 12px; color: #d1d5db; margin-bottom: 4px;';
        summary.textContent =
            'There are not two net worth snapshots in this window, so there is no measured change to split. ' +
            'The sources below still show what was recorded.';
        body.appendChild(summary);
    }

    const note = document.createElement('div');
    note.className = 'mwi-gold-sources-note';
    note.style.cssText = 'font-size: 10px; color: #9ca3af; margin-bottom: 6px;';
    note.textContent =
        'Days run midnight to midnight in your local time. Rows are priced at today’s market, not the day’s, except ' +
        'production, offline progress and what enhancing spent, which keep the price they were recorded at.';
    body.appendChild(note);

    const coveredLine = coveredDaysText(attribution?.totals);
    if (coveredLine) {
        const covered = document.createElement('div');
        covered.className = 'mwi-gold-sources-covered';
        covered.style.cssText = 'font-size: 10px; color: #9ca3af; margin-bottom: 6px;';
        covered.textContent = coveredLine;
        body.appendChild(covered);
    }

    body.appendChild(buildBars(attribution));
    body.appendChild(buildTotalsTable(attribution));

    // Deliberately outside the table and outside the per-day bars: the detail
    // snapshots cover whatever the tab has been open for, which is not a local
    // day, and folding this figure into a day row would claim an alignment it
    // does not have
    if (!pricesRecorded(attribution)) {
        const movement = document.createElement('div');
        movement.className = 'mwi-gold-sources-market-movement';
        movement.style.cssText = 'font-size: 11px; color: #d1d5db; margin-top: 8px;';
        movement.textContent = marketMovementText(attribution?.marketMovement);
        movement.title =
            'The one thing the today’s-prices caveat says this panel cannot see. Each item-level snapshot recorded ' +
            'both a count and a value, so value ÷ count is that holding’s price at the time. This is the shares held ' +
            'through the whole window times the change in their price — quantity changes are excluded. Houses, abilities ' +
            'and open listings move with the market too, but a snapshot has no price per piece for them, so their part ' +
            'is not in this figure. It overlaps the days above rather than being one of them, so it is not added to ' +
            'anything.';
        body.appendChild(movement);
    }

    const repriced = repricingLines(attribution?.totals);
    if (repriced.length > 0) {
        const block = document.createElement('div');
        block.className = 'mwi-gold-sources-repriced';
        block.style.cssText = 'font-size: 10px; color: #9ca3af; margin-top: 6px;';
        block.textContent = repriced.join(' ');
        body.appendChild(block);
    }

    const unreadTrades = unreadTradesLine(attribution);
    if (unreadTrades) {
        const warning = document.createElement('div');
        warning.className = 'mwi-gold-sources-unread-trades';
        warning.style.cssText = 'font-size: 10px; color: #fbbf24; margin-top: 6px;';
        warning.textContent = unreadTrades;
        body.appendChild(warning);
    }

    const unpricedAlchemy = attribution?.unpricedAlchemySessions || 0;
    if (unpricedAlchemy > 0) {
        const warning = document.createElement('div');
        warning.className = 'mwi-gold-sources-unpriced-alchemy';
        warning.style.cssText = 'font-size: 10px; color: #fbbf24; margin-top: 6px;';
        warning.textContent =
            `${unpricedAlchemy} alchemy session${unpricedAlchemy === 1 ? '' : 's'} could not be valued — the ` +
            'input consumed has no market price and no material cost to fall back to — so they are in the ' +
            'residual rather than the alchemy row.';
        body.appendChild(warning);
    }

    const unpriced = attribution?.unpricedEnhancementSessions || 0;
    if (unpriced > 0) {
        const warning = document.createElement('div');
        warning.className = 'mwi-gold-sources-unpriced';
        warning.style.cssText = 'font-size: 10px; color: #fbbf24; margin-top: 6px;';
        warning.textContent =
            `${unpriced} enhancement session${unpriced === 1 ? '' : 's'} could not be valued — the item has no ` +
            'price at one of its two levels, or an input it consumed had none — so they are in the ' +
            'residual rather than the enhancement row.';
        body.appendChild(warning);
    }

    // A merged or resumed session is valued leg by leg; a leg the market cannot price is left out
    // on its own while the session's other legs are counted
    const partlyPriced = attribution?.partlyPricedEnhancementSessions || 0;
    if (partlyPriced > 0) {
        const warning = document.createElement('div');
        warning.className = 'mwi-gold-sources-partly-priced';
        warning.style.cssText = 'font-size: 10px; color: #fbbf24; margin-top: 6px;';
        warning.textContent =
            `${partlyPriced} enhancement session${partlyPriced === 1 ? ' was' : 's were'} only partly valued — ` +
            'one of its runs has no market price at one of its levels and no material cost to fall back to — ' +
            'so that run is in the residual while the others are in the enhancement row.';
        body.appendChild(warning);
    }

    // The marketplace row's own version of the same warning: a fill nothing
    // could price never reaches `add()` at all, so it is not short in the row —
    // it is entirely absent from it, and silently so without this line
    const unpricedMarketFills = attribution?.unpricedMarketFills || 0;
    if (unpricedMarketFills > 0) {
        const warning = document.createElement('div');
        warning.className = 'mwi-gold-sources-unpriced-market';
        warning.style.cssText = 'font-size: 10px; color: #fbbf24; margin-top: 6px;';
        warning.textContent =
            `${unpricedMarketFills} market fill${unpricedMarketFills === 1 ? '' : 's'} could not be valued — the ` +
            'item has no market price and no net worth valuation to fall back to — so they are left out of the ' +
            'marketplace row and the difference sits in the residual; their tax still counts either way.';
        body.appendChild(warning);
    }

    // The combat row's own version of the unpriced-production warning: a day
    // neither recording covers is not a day of no combat, and a zero on the row
    // without this line said it was
    const combatBasis = attribution?.combatBasis || null;
    if (combatBasis?.combatRan && (combatBasis.uncoveredDays > 0 || combatBasis.emptySessions > 0)) {
        const warning = document.createElement('div');
        warning.className = 'mwi-gold-sources-combat-gap';
        warning.style.cssText = 'font-size: 10px; color: #fbbf24; margin-top: 6px;';
        const pieces = [];
        if (combatBasis.uncoveredDays > 0) {
            pieces.push(
                `${plural(combatBasis.uncoveredDays, 'day')} in this window have no combat record at all — the ` +
                    'live record was not running, the loot log was closed and the archived runs do not reach ' +
                    'back that far'
            );
        }
        if (combatBasis.emptySessions > 0) {
            pieces.push(`${plural(combatBasis.emptySessions, 'recorded run')} carried no loot of your own`);
        }
        warning.textContent =
            `${pieces.join(', and ')} — so the combat row is short by whatever they earned and the ` +
            'difference sits in the residual. Only the ' +
            `${combatBasis.sessionCap} most recent runs are kept.`;
        body.appendChild(warning);
    }

    const unpricedProduction = attribution?.unpricedProductionActions || 0;
    if (unpricedProduction > 0) {
        const warning = document.createElement('div');
        warning.className = 'mwi-gold-sources-unpriced-production';
        warning.style.cssText = 'font-size: 10px; color: #fbbf24; margin-top: 6px;';
        warning.textContent =
            `${unpricedProduction} production action${unpricedProduction === 1 ? '' : 's'} could not be valued — ` +
            'an input or output has no market price — so the production row is short by whatever they were worth ' +
            'and the difference sits in the residual.';
        body.appendChild(warning);
    }

    // The chest row's own version of the same warning: an opening nothing could
    // price is not an opening that paid nothing
    const unpricedChests = attribution?.unpricedChests || 0;
    const unpricedChestItems = attribution?.unpricedChestItems || 0;
    const unpricedChestKeys = attribution?.unpricedChestKeys || 0;
    if (unpricedChests > 0 || unpricedChestItems > 0 || unpricedChestKeys > 0) {
        const warning = document.createElement('div');
        warning.className = 'mwi-gold-sources-unpriced-chests';
        warning.style.cssText = 'font-size: 10px; color: #fbbf24; margin-top: 6px;';
        const pieces = [];
        if (unpricedChests > 0) {
            pieces.push(
                `${plural(unpricedChests, 'chest')} had no market price, expected value, or material cost of their own, so what they paid ` +
                    'could not be netted against what they were worth and the whole opening was left out'
            );
        }
        if (unpricedChestItems > 0) {
            pieces.push(`${plural(unpricedChestItems, 'item')} that came out of a chest could not be priced`);
        }
        if (unpricedChestKeys > 0) {
            pieces.push(`${plural(unpricedChestKeys, 'chest key')} spent opening chests could not be priced`);
        }
        warning.textContent = `${pieces.join(', and ')} — the chest row is short by that much, and it sits in the residual.`;
        body.appendChild(warning);
    }

    // The priced rows' own version of the same warning: an item with no price is counted at nothing, so an income
    // row is at least its figure and a cost row is understated
    const unpricedLines = unpricedSourceLines(attribution);
    if (unpricedLines.length > 0) {
        const warning = document.createElement('div');
        warning.className = 'mwi-gold-sources-unpriced-sources';
        warning.style.cssText = 'font-size: 10px; color: #fbbf24; margin-top: 6px;';
        warning.textContent = `${unpricedLines.join('. ')}. The difference sits in the residual.`;
        body.appendChild(warning);
    }

    if (Array.isArray(series)) {
        body.appendChild(buildCalendarSection(series, now === undefined ? {} : { now }, onSelectDay));
    }

    return body;
}

/** Row labels down the side of the grid, Sunday first */
const WEEKDAY_LABELS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

/** Color classing is by sign; the depth of the color is by magnitude */
const CALENDAR_COLORS = { gain: '#22c55e', loss: '#f87171' };

/**
 * Which of the four kinds of cell a day is.
 * @param {Object|null} cell - A calendar cell
 * @returns {string} `gain`, `loss`, `flat` or `nodata`
 */
export function calendarCellKind(cell) {
    if (!cell || !Number.isFinite(cell.delta)) return 'nodata';
    if (cell.delta > 0) return 'gain';
    if (cell.delta < 0) return 'loss';
    return 'flat';
}

/**
 * The tooltip on one day cell.
 * @param {Object} cell - A calendar cell
 * @returns {string} Tooltip text
 */
export function calendarCellTitle(cell) {
    if (!cell) return '';
    if (!Number.isFinite(cell.delta)) {
        return (
            `${cell.day} — no data. There is no snapshot on this day and an earlier one to measure it against, ` +
            'so no change can be shown. It is not a day of zero change.'
        );
    }
    const amount = (cell.delta > 0 ? '+' : '') + networthFormatter(Math.round(cell.delta));
    let text = `${cell.day} — ${amount}`;
    if (cell.settingChange) {
        const step = (cell.settingChange > 0 ? '+' : '') + networthFormatter(Math.round(cell.settingChange));
        text += `\nLeaves out a setting change of ${step}, which nobody earned or lost.`;
    }
    if (cell.spansGap) {
        text +=
            `\nThe snapshot before this one is ${cell.gapDays} days back, so this cell holds the whole change ` +
            'since then rather than one day of it.';
    }
    return text;
}

/**
 * The one line above the grid: the two extremes and the up/down split.
 * @param {Object} summary - From `buildNetworthCalendar`
 * @returns {string} The line
 */
export function calendarSummaryText(summary) {
    if (!summary || !summary.measured) {
        return 'No day in this window has a measured change yet.';
    }
    const figure = (cell) => (cell.delta > 0 ? '+' : '') + networthFormatter(Math.round(cell.delta));
    return (
        `Best ${figure(summary.best)} on ${summary.best.day} · ` +
        `worst ${figure(summary.worst)} on ${summary.worst.day} · ` +
        `${summary.positive} up / ${summary.negative} down`
    );
}

/**
 * The grid itself, one column per week and one cell per day.
 * @param {Object} calendar - From `buildNetworthCalendar`
 * @param {Function|null} [onSelectDay] - Called with a cell's `day` id when it is clicked
 * @returns {HTMLElement} The grid block
 */
export function buildCalendarGrid(calendar, onSelectDay = null) {
    const block = document.createElement('div');
    block.className = 'mwi-nw-calendar-grid';
    block.style.cssText = 'display: flex; gap: 3px; margin: 6px 0;';

    const labels = document.createElement('div');
    labels.className = 'mwi-nw-calendar-labels';
    labels.style.cssText = 'display: flex; flex-direction: column; gap: 3px;';
    for (const label of WEEKDAY_LABELS) {
        const cell = document.createElement('div');
        cell.textContent = label;
        cell.style.cssText = 'width: 12px; height: 12px; font-size: 9px; line-height: 12px; color: #6b7280;';
        labels.appendChild(cell);
    }
    block.appendChild(labels);

    const scale = calendar?.maxMagnitude > 0 ? calendar.maxMagnitude : 1;

    for (const week of calendar?.weeks || []) {
        const column = document.createElement('div');
        column.className = 'mwi-nw-calendar-week';
        column.style.cssText = 'display: flex; flex-direction: column; gap: 3px;';

        for (const cell of week) {
            const box = document.createElement('div');
            const kind = calendarCellKind(cell);
            box.className = `mwi-nw-calendar-cell mwi-nw-calendar-cell-${kind}`;
            // A floor under the opacity so a small but real day is still
            // visibly colored rather than fading into the no-data grey
            const weight = kind === 'gain' || kind === 'loss' ? 0.28 + 0.72 * (Math.abs(cell.delta) / scale) : 1;
            const background =
                CALENDAR_COLORS[kind] || (kind === 'flat' ? 'rgba(156,163,175,0.45)' : 'rgba(255,255,255,0.05)');
            box.style.cssText = [
                'width: 12px; height: 12px; border-radius: 2px',
                `background: ${background}`,
                `opacity: ${weight.toFixed(2)}`,
                cell?.isToday ? 'outline: 1px solid rgba(255,255,255,0.45)' : '',
            ]
                .filter(Boolean)
                .join('; ');
            if (cell) {
                box.dataset.day = cell.day;
                box.title = calendarCellTitle(cell);
                if (cell.spansGap) {
                    // The mark says "this is more than one day of change", which
                    // is the only thing separating it from a spectacular day
                    box.classList.add('mwi-nw-calendar-cell-gap');
                    box.textContent = '·';
                    box.style.cssText += '; font-size: 12px; line-height: 9px; text-align: center; color: #111827';
                }
                // The calendar and the day-by-day gold breakdown are two views of
                // the same history; a cell that already names its own day is the
                // natural door from one into the other
                if (typeof onSelectDay === 'function') {
                    box.style.cursor = 'pointer';
                    box.title += '\nClick to open the gold breakdown for this day.';
                    box.addEventListener('click', () => onSelectDay(cell.day));
                }
            }
            column.appendChild(box);
        }

        block.appendChild(column);
    }

    return block;
}

/**
 * The calendar section's contents: summary line, grid, and what a cell means.
 * @param {Array<Object>} series - Net worth snapshots `{t, total}`
 * @param {Object} [options] - Passed through to `buildNetworthCalendar`
 * @param {Function|null} [onSelectDay] - Called with a cell's `day` id when it is clicked
 * @returns {HTMLElement} The block
 */
export function buildCalendarBody(series, options = {}, onSelectDay = null) {
    const holder = document.createElement('div');
    holder.className = 'mwi-nw-calendar';

    const calendar = buildNetworthCalendar(series, options);

    const summary = document.createElement('div');
    summary.className = 'mwi-nw-calendar-summary';
    summary.style.cssText = 'font-size: 11px; color: #d1d5db;';
    summary.textContent = calendarSummaryText(calendar.summary);
    holder.appendChild(summary);

    holder.appendChild(buildCalendarGrid(calendar, onSelectDay));

    const note = document.createElement('div');
    note.className = 'mwi-nw-calendar-note';
    note.style.cssText = 'font-size: 10px; color: #9ca3af;';
    note.textContent =
        'One cell per day in your own timezone, the day’s last snapshot against the previous day’s. ' +
        'Dim means no data, never a day of zero change; a dot means the snapshot before it is more than a day ' +
        'back, so that cell carries the whole change across the gap.';
    holder.appendChild(note);

    return holder;
}

/**
 * The collapsible calendar section.
 *
 * Collapsed until asked for, and the grid is built on expand rather than with
 * the rest of the body: the panel is redrawn whenever it opens or the window
 * changes, and a section nobody has opened should not cost a pass over the
 * whole history each time.
 *
 * @param {Array<Object>} series - Net worth snapshots `{t, total}`
 * @param {Object} [options] - Passed through to `buildNetworthCalendar`
 * @param {Function|null} [onSelectDay] - Called with a cell's `day` id when it is clicked
 * @returns {HTMLElement} The section
 */
export function buildCalendarSection(series, options = {}, onSelectDay = null) {
    const section = document.createElement('div');
    section.className = 'mwi-nw-calendar-section';
    section.style.cssText = 'margin-top: 10px; border-top: 1px solid rgba(255,255,255,0.12); padding-top: 6px;';

    const weeks = Math.round(options.weeks || CALENDAR_WEEKS);
    const toggle = document.createElement('button');
    toggle.className = 'mwi-nw-calendar-toggle';
    toggle.type = 'button';
    toggle.style.cssText = `background: none; border: none; padding: 0; cursor: pointer; color: #d1d5db;
        font-size: 12px; font-weight: 600;`;

    const body = document.createElement('div');
    body.className = 'mwi-nw-calendar-holder';
    body.style.display = 'none';

    let drawn = false;
    const label = (open) => `${open ? '▾' : '▸'} Daily net worth calendar (last ${weeks} weeks)`;
    toggle.textContent = label(false);

    toggle.addEventListener('click', () => {
        const open = body.style.display === 'none';
        body.style.display = open ? '' : 'none';
        toggle.textContent = label(open);
        if (open && !drawn) {
            drawn = true;
            try {
                body.appendChild(buildCalendarBody(series, options, onSelectDay));
            } catch (error) {
                console.error('[GoldSources] The calendar could not be drawn:', error);
                body.textContent = 'The calendar could not be drawn.';
            }
        }
    });

    section.appendChild(toggle);
    section.appendChild(body);
    return section;
}

const PANEL_ID = 'goldSources';
// The figures here are all read once per load rather than kept live, and a
// fast redraw would rebuild the calendar section from scratch on its own
// timer and fold it back up under whoever had just opened it — see
// `buildCalendarSection`, whose open/closed state lives in the DOM it draws
// rather than up here. A long interval keeps that from being noticeable
// without lifting the fold state out, which the bespoke modal this replaced
// never needed to do because it never redrew itself on a timer at all.
const REFRESH_MS = 10 * 60_000;

/** Which window's data is on screen: `day`, `week` or `month` */
let activeWindow = 'week';
/**
 * Set when a calendar cell is clicked: the end of that local day, so the
 * active window is read relative to the day chosen rather than to now. Null
 * means "now", which is what every window button resets it to.
 */
let anchorTo = null;

/** The attribution currently on screen, so the Copy button can format exactly what is drawn */
let lastAttribution = null;
/** The net worth snapshots behind it, for the calendar section */
let lastSeries = [];
/** Whether the last load attempt failed */
let loadFailed = false;

/** Bumped by `invalidate()` so a load already in flight for a superseded question is ignored when it lands */
let fetchToken = 0;
/** The load in flight, if any — `openModal` awaits this so opening still means "opened and drawn" */
let loadingPromise = null;

/** Stops waiting for the trade ledger, while an answer drawn without it is on screen */
let stopAwaitingTrades = null;

/** Stops waiting for the net worth history, while it is loading or its first reading is still to come */
let stopAwaitingHistory = null;

/** Whether an empty history only means that it is not loaded: with its setting off it never is */
const isHistoryPending = () =>
    config.getSetting('networth') && config.getSetting('networth_historyChart') && !networthHistory.isReady();

/** Ask again at the next news of the history. Whose it is by then is asked again too. */
function awaitHistory() {
    stopAwaitingHistory?.();
    stopAwaitingHistory = networthHistory.onceUpdated(() => {
        invalidate();
        goldSourcesPanel.render();
    });
}

/**
 * Ask again once the trade ledger is ready: a panel reopened at page load reads before it is.
 */
function awaitTrades() {
    const characterId = dataManager.getCurrentCharacterId?.() ?? null;
    const reload = () => {
        if ((dataManager.getCurrentCharacterId?.() ?? null) !== characterId) return;
        invalidate();
        goldSourcesPanel.render();
    };
    // It may have become ready while the other recordings were still being read
    if (tradeLedgerStore.isReady()) reload();
    else stopAwaitingTrades = tradeLedgerStore.onceLoaded(reload);
}

/**
 * Drop whatever is on screen and cancel any load in flight for it.
 *
 * Called whenever the question changes — a different window, a different
 * anchored day, the panel closing, or a character switch — so the next draw
 * asks it again rather than showing an answer to a question nobody is asking
 * anymore.
 */
function invalidate() {
    lastAttribution = null;
    lastSeries = [];
    loadFailed = false;
    fetchToken += 1;
    loadingPromise = null;
    stopAwaitingTrades?.();
    stopAwaitingTrades = null;
    stopAwaitingHistory?.();
    stopAwaitingHistory = null;
}

/**
 * Read the attribution for the active window, unless a load for it is already
 * in flight.
 *
 * Fire-and-forget from `draw()`'s point of view — it calls this and moves on,
 * and the panel redraws itself once the promise settles. `openModal` also
 * awaits `loadingPromise` directly, so the historical "opened once drawn"
 * contract still holds for callers — and tests — that want to wait for it.
 *
 * @returns {Promise<void>}
 */
function ensureLoaded() {
    if (loadingPromise) return loadingPromise;
    // Already answered (or already given up on) the question currently on
    // screen — called again from `show()` on a panel `draw()` has already
    // loaded, this must not start a second read for nothing
    if (lastAttribution || loadFailed) return Promise.resolve();
    // A panel reopened at page load, or after a character switch, is there before the history
    if (isHistoryPending()) {
        if (goldSourcesPanel.isOpen()) awaitHistory();
        return Promise.resolve();
    }

    const token = fetchToken;
    loadingPromise = (async () => {
        try {
            const days = WINDOWS.find((entry) => entry.key === activeWindow)?.days || 7;
            const to = Number.isFinite(anchorTo) ? anchorTo : Date.now();
            // localDayId, not toISOString(): the ISO slice is the UTC date, and
            // feeding a UTC id to a LOCAL dayStart put the window's start in the
            // future for any evening west of Greenwich — an empty Day view
            const from = windowStart(to, days);
            const inputs = await collectGoldSourceInputs();
            // Superseded by a newer window/day/character while this was in
            // flight — its answer is about a question nobody is asking anymore
            if (token !== fetchToken) return;
            // The same history, so that the record and the attribution measure the same change
            const repriced = await repricedInWindow({ from, to, series: inputs?.series || [] });
            if (token !== fetchToken) return;
            lastAttribution = {
                ...attributeGoldSources({ ...inputs, from, to, repriced }),
                tradesUnread: inputs?.tradesUnread || null,
            };
            lastSeries = Array.isArray(inputs?.series) ? inputs.series : [];
            // A window that ends now has no close of today until the first reading
            if (networthHistory.isReady() && !networthHistory.hasReading() && goldSourcesPanel.isOpen()) awaitHistory();
            if (inputs?.tradesPending && goldSourcesPanel.isOpen()) awaitTrades();
        } catch (error) {
            if (token !== fetchToken) return;
            console.error('[GoldSources] The panel could not be drawn:', error);
            loadFailed = true;
        } finally {
            if (token === fetchToken) loadingPromise = null;
            goldSourcesPanel.render();
        }
    })();
    return loadingPromise;
}

/**
 * Switch to one of the window buttons. A named function rather than a closure
 * built inside the buttons' loop, which `activeWindow`/`anchorTo` being
 * reassigned elsewhere makes eslint's `no-loop-func` flag as unsafe even
 * though each button's own `window.key` is captured correctly by `const`.
 * @param {string} key - `WINDOWS[].key`
 */
function selectWindow(key) {
    activeWindow = key;
    // A window button is an explicit choice of "the current N days"; it
    // always overrides a day picked from the calendar
    anchorTo = null;
    invalidate();
    goldSourcesPanel.render();
}

/**
 * Jump the whole panel to one day picked from the calendar.
 * @param {string} dayId - `YYYY-MM-DD`
 */
function onSelectDay(dayId) {
    activeWindow = 'day';
    // The end of that local day, so the "Day" window's own now-minus-(days-1)
    // arithmetic lands on exactly that day
    anchorTo = dayEnd(dayId);
    invalidate();
    goldSourcesPanel.render();
}

/**
 * The window buttons, the "back to today" escape hatch and the Copy button.
 *
 * Rebuilt on every draw, the same as every other control row drawn inside a
 * `createPanel` body (see `combat-replay-check.js`'s Run/Forget row) — the
 * panel's own header has no room to grow beyond a title and a close button.
 *
 * @param {HTMLElement} body - Where it goes
 */
function drawControls(body) {
    const controls = document.createElement('div');
    controls.className = 'mwi-gold-sources-controls';
    Object.assign(controls.style, { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' });

    for (const window of WINDOWS) {
        const button = document.createElement('button');
        button.textContent = window.label;
        button.dataset.window = window.key;
        // The chosen window is the primary blue, the others the quiet blue
        styleGameButton(button, window.key === activeWindow ? 'primary' : 'quiet', true);
        button.addEventListener('click', () => selectWindow(window.key));
        controls.appendChild(button);
    }

    if (Number.isFinite(anchorTo)) {
        const today = document.createElement('button');
        today.textContent = 'Back to today';
        today.title = 'Drop the day picked from the calendar and go back to what the window buttons mean by default.';
        styleGameButton(today, 'quiet', true);
        today.addEventListener('click', () => {
            anchorTo = null;
            invalidate();
            goldSourcesPanel.render();
        });
        controls.appendChild(today);
    }

    const spacer = document.createElement('div');
    spacer.style.flex = '1';
    controls.appendChild(spacer);

    const copyBtn = document.createElement('button');
    copyBtn.id = 'mwi-gold-sources-copy';
    copyBtn.textContent = 'Copy';
    copyBtn.title = 'Copy this breakdown as text';
    styleGameButton(copyBtn, 'quiet', true);
    copyBtn.addEventListener('click', async () => {
        const text = formatAttributionAsText(lastAttribution);
        const original = copyBtn.textContent;
        try {
            await navigator.clipboard.writeText(text);
            copyBtn.textContent = 'Copied!';
        } catch (error) {
            console.error('[GoldSources] Copy to clipboard failed:', error);
            copyBtn.textContent = 'Copy failed';
        }
        setTimeout(() => {
            copyBtn.textContent = original;
        }, 1500);
    });
    controls.appendChild(copyBtn);

    body.appendChild(controls);
}

/**
 * Draw the panel body: the controls row, then whatever is on screen for the
 * active window — the reading note, the failure note, or the attribution.
 * @param {HTMLElement} body - The panel's body element
 */
function draw(body) {
    goldSourcesPanel.setTitle(
        Number.isFinite(anchorTo) ? `Where the gold came from — ${localDayId(anchorTo)}` : 'Where the gold came from'
    );

    drawControls(body);

    if (loadFailed) {
        body.appendChild(panelNote('The attribution could not be drawn.'));
        return;
    }
    if (!lastAttribution) {
        body.appendChild(panelNote('Loading…'));
        ensureLoaded();
        return;
    }

    body.appendChild(buildPanelBody(lastAttribution, { series: lastSeries, onSelectDay }));
}

/**
 * The gold source attribution panel, on the same floating-panel shell every
 * other panel in this script uses — dragging, resizing, remembered geometry,
 * Escape-to-close and teardown on character switch, all for free.
 */
export const goldSourcesPanel = createPanel({
    id: PANEL_ID,
    title: 'Where the gold came from',
    size: { width: 640, height: 560 },
    refreshMs: REFRESH_MS,
    draw,
});

const rawShow = goldSourcesPanel.show;
const rawHide = goldSourcesPanel.hide;

// `show`/`hide` are called from more places than the wrappers below: Escape
// closes through its own registration, and a character switch hides and
// reopens the panel through `reopenIfLeftOpen` — both straight through the
// shell's own `api.hide`/`api.show`, never through `openModal`/`closeModal`.
// Patching the shell's own methods, rather than only wrapping them here, is
// what keeps every one of those paths loading fresh data for whoever the
// panel is open for instead of carrying a stale or another character's
// attribution across them.
goldSourcesPanel.show = function show(...args) {
    rawShow(...args);
    ensureLoaded();
};
goldSourcesPanel.hide = function hide(...args) {
    // A day picked from the calendar belongs to the opening it was picked in: reopened later, or for another
    // character after a switch, the panel would otherwise open on that old day instead of now
    anchorTo = null;
    invalidate();
    rawHide(...args);
};

/**
 * Open the panel, or bring it to front — and wait for the first real draw,
 * the way the bespoke modal this replaced always made its callers do.
 * @returns {Promise<void>}
 */
goldSourcesPanel.openModal = async function openModal() {
    goldSourcesPanel.show();
    if (loadingPromise) await loadingPromise;
};

/**
 * Close the panel, forgetting whatever was on screen.
 * @param {{remember?: boolean}} [options] - `remember: false` for a teardown, which is not the player closing it
 */
goldSourcesPanel.closeModal = function closeModal(options) {
    goldSourcesPanel.hide(options);
};

// Turning the feature off is the player closing the panel. It is recorded here, since the teardown is not
// remembered and a panel left recorded as open would come back with the feature off.
for (const key of ['networth', 'networth_goldSources']) {
    config.onSettingChange?.(key, (on) => {
        if (!on) goldSourcesPanel.closeModal();
    });
}

/**
 * Open the panel, or close it if it is already open.
 * @returns {Promise<void>}
 */
goldSourcesPanel.toggleModal = async function toggleModal() {
    if (goldSourcesPanel.isOpen()) goldSourcesPanel.closeModal();
    else await goldSourcesPanel.openModal();
};

// Module scope, like the 💰 button that has always been its only signpost:
// the panel has no feature-registry lifecycle of its own — `networth`'s owns
// the recorders behind the figures, not the panel — so there is no state in
// which it is imported but the button unavailable. `when` mirrors the same
// setting the button itself is drawn behind, so a switched-off feature does
// not get a command that opens a panel with no gold sources feeding it.
registerCommand({
    name: 'Where the Gold Came From',
    hint: 'Net worth change, split by source, day by day',
    run: () => goldSourcesPanel.toggleModal(),
    when: () => config.getSetting('networth_goldSources'),
});

export default goldSourcesPanel;
