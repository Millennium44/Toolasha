/**
 * The "Enhance & decompose" table of the Craft & Enhance window: gear enhanced to a ticked level and then decomposed.
 *
 * The window (`craft-enhance-board.js`) owns what both tables share: the ticks, the hides, the skill and name filters,
 * the opened rows and the traded volumes. This holds the ranking of this table, its order, and what its rows say.
 *
 * It ranks every piece of gear, so nothing is costed until the table is first opened.
 */

import { formatKMB } from '../../utils/formatters.js';
import { liquidityShare } from '../planner/market-liquidity.js';
import { navigateToItem } from '../../utils/item-navigation.js';
import { enhanceDecomposeStateKey, rankEnhanceDecompose } from './enhance-decompose.js';
import {
    arrangeDecomposeRows,
    bestPaced,
    bestTickedLevel,
    costPerXp,
    entryAt,
    lossChance,
    paceVariant,
} from './enhance-decompose-rank.js';
import { planNote, shareText } from './craft-enhance-details.js';
import {
    controlButton,
    element,
    goldFigure,
    goldText,
    itemRow,
    levelCard,
    noteLines,
    volumeFigure,
} from './craft-enhance-ui.js';

/** The hides' list for this table (see craft-enhance-prefs.js) */
export const DECOMPOSE_HIDDEN_VIEW = 'decompose';

export const DECOMPOSE_COLUMNS = [
    {
        key: 'xpCost',
        label: 'Cost/XP',
        title: 'Gold lost for each XP of both skills. Each row shows the cheapest XP; within 5%, the faster one.',
    },
    { key: 'cost', label: 'Cost' },
    { key: 'net', label: 'Net/h' },
    { key: 'enhanceXp', label: 'Enh. XP/h' },
    // The smaller of the two XPs, so the one a phone leaves to the opened row
    { key: 'alchemyXp', label: 'Alch. XP/h', wide: true },
    { key: 'volume', label: 'Buy/day', sort: false },
];

/** Every order this table offers */
export const DECOMPOSE_ORDERS = [
    ['xpCost', 'Cost/XP'],
    ['net', 'Net/h'],
    ['unit', 'Net per item'],
    ['cost', 'Cost'],
    ['enhanceXp', 'Enhancing XP/h'],
    ['alchemyXp', 'Alchemy XP/h'],
];

const REASONS = {
    piece: 'the item has no price to buy it and cannot be made at a known cost',
    enhance: 'the enhancement run could not be priced (a material, protection or drink has no price)',
    output: 'something it decomposes into has no price',
    decompose: 'the decompose could not be rated',
};

const VIA = { buy: 'Bought on the market', shop: 'Bought at the shop', make: 'Made yourself' };

/**
 * @param {string} key - An order
 * @returns {boolean} Whether it starts highest first; the cheapest XP is the best one
 */
export const startsDescending = (key) => key !== 'xpCost';

/**
 * @param {Object} variant - The way a level is done
 * @returns {string} Its gold per XP; "free" when it does not lose
 */
function xpCostText(variant) {
    if (variant.netPerUnit >= 0) return 'free';
    const cost = costPerXp(variant);
    // Under 100 a rounded coin is a visible part of it
    return cost < 100 ? String(Math.round(cost * 10) / 10) : goldText(cost);
}

const plainName = (hrid) => (hrid || '').split('/').pop().replace(/_/g, ' ');
const percent = (fraction) => `${Math.round(fraction * 1000) / 10}%`;
const whyMissing = (entry) => entry.reasons.map((reason) => REASONS[reason]).join('; ');

/**
 * Which closed-row figures rest on something that is not a live price.
 * @param {Object} entry - A level of a ranking row
 * @param {Object} variant - The way it is done
 * @returns {{cost: boolean, net: boolean}}
 */
function marksOf(entry, { piece, run }) {
    const cost = Boolean(piece.estimated || run.estimatedMaterials?.length);
    return {
        cost,
        net: cost || Boolean(piece.partial || entry.estimatedOutputs.length || entry.unpricedBonus.length),
    };
}

export class EnhanceDecomposeView {
    /**
     * @param {Object} host - What the window gives it
     * @param {() => number[]} host.ticked - The ticked levels
     * @param {() => Promise<void>} host.ready - Resolves once the saved ticks and hides have been read
     * @param {() => void} host.redraw - Redraw the window
     * @param {() => void} host.redrawStatus - Redraw its status line only
     */
    constructor(host) {
        this.host = host;
        this.sort = 'xpCost';
        this.descending = startsDescending(this.sort);
        this.profitableOnly = false;
        this.generation = 0;
        this.clear();
    }

    /** Forget the ranking; one that is running answers nobody */
    clear() {
        this.generation++;
        this.rows = null;
        this.levels = null;
        this.key = null;
        this.computing = false;
        this.error = null;
        this.progress = { done: 0, total: 0 };
    }

    /** @returns {string} What a run started now would be for: the held levels when they cover the ticked ones */
    currentKey() {
        const ticked = this.host.ticked();
        const covered = ticked.every((level) => this.levels?.includes(level));
        return enhanceDecomposeStateKey(covered ? this.levels : ticked);
    }

    /** Rank if nothing is held, and again when what is held (or what failed) was for another state */
    ensure() {
        if (this.computing) return;
        if (!this.rows && !this.error) void this.run();
        else if (this.key !== this.currentKey()) {
            this.clear();
            void this.run();
        }
    }

    async run() {
        const generation = ++this.generation;
        const isCurrent = () => generation === this.generation;
        this.computing = true;
        try {
            await this.host.ready();
            if (!isCurrent()) return;
            this.levels = this.host.ticked();
            this.key = this.currentKey();
            const rows = await rankEnhanceDecompose({
                levels: this.levels,
                isCurrent,
                onProgress: (done, total) => {
                    if (!isCurrent()) return;
                    this.progress = { done, total };
                    this.host.redrawStatus();
                },
            });
            if (rows === null || !isCurrent()) return;
            this.rows = rows;
        } catch (error) {
            if (!isCurrent()) return;
            console.error('[EnhanceDecompose] Ranking failed:', error);
            this.error = error;
        } finally {
            if (isCurrent()) {
                this.computing = false;
                this.host.redraw();
            }
        }
    }

    /** @returns {Array<Object>} The columns; the one sorted by is never left to the opened row */
    columns() {
        return DECOMPOSE_COLUMNS.map((column) => (column.key === this.sort ? { ...column, wide: false } : column));
    }

    /** @returns {string} How the table reads */
    legend() {
        const label = DECOMPOSE_ORDERS.find(([key]) => key === this.sort)?.[1];
        return (
            'Buy or make it, enhance it, decompose it: both skills’ time is in every hour. Each row is its best ' +
            'ticked level (when all lose, the cheapest XP; within 5%, the faster one); tap it for the rest. ' +
            `Sorted by ${label}, before the market volume is counted. ` +
            '"—": a price is missing. "*": see why in the row.'
        );
    }

    /**
     * @param {{skillHrid: string|null, query: string, hidden: Set<string>}} filters - The window's
     * @returns {Array<Object>} The rows to draw, in order
     */
    arranged({ skillHrid, query, hidden }) {
        return arrangeDecomposeRows(
            (this.rows || []).filter((row) => !hidden.has(row.itemHrid)),
            {
                levels: this.host.ticked(),
                sort: this.sort,
                descending: this.descending,
                profitableOnly: this.profitableOnly,
                skillHrid,
                query,
            }
        );
    }

    /**
     * @param {Object} row - A ranking row
     * @param {Object} state - What the window knows about it
     * @param {Object|undefined} state.volume - What trades of it at +0
     * @param {boolean} state.asked - Whether that is looked up
     * @param {boolean} state.open - Whether the row is opened
     * @param {Function} state.onToggle - Open or close it
     * @param {Function|null} state.onHide - Hide it
     * @returns {HTMLElement}
     */
    drawRow(row, { volume, asked, open, onToggle, onHide }) {
        const ticked = this.host.ticked();
        const best = bestTickedLevel(row, ticked, volume);
        const level = best?.level ?? ticked[0];
        const entry = entryAt(row, level);
        const variant = best?.paced.variant ?? null;
        const marks = variant ? marksOf(entry, variant) : {};
        const capped = Boolean(best?.paced.capped);
        const why = !best
            ? entry
                ? `No figure: ${whyMissing(entry)}.`
                : ''
            : [
                  capped ? this.cappedNote(best.paced, volume) : '',
                  !volume && !asked && variant.copies > 0
                      ? 'Traded volume is looked up for the first rows and for opened ones, so this is not held to it.'
                      : '',
                  marks.net ? 'Rests on an estimated or partial figure: open the row.' : '',
              ]
                  .filter(Boolean)
                  .join('\n');
        const hourly = (key, value, signed) =>
            goldFigure(key, best ? value : null, {
                signed,
                marked: capped || (signed && marks.net),
                muted: capped,
                why,
            });
        const unrated = ticked.filter((tick) => entryAt(row, tick)?.status !== 'ok').map((tick) => `+${tick}`);
        const extra = this.sort === 'unit' && variant ? `Net per item ${goldText(variant.netPerUnit)}` : '';
        return itemRow({
            id: row.itemHrid,
            itemHrid: row.itemHrid,
            itemName: row.itemName,
            note: extra,
            levelText: `+${level}${best && unrated.length ? '*' : ''}`,
            levelWhy: best && unrated.length ? `No full figure at ${unrated.join(', ')}` : '',
            columns: this.columns(),
            figures: [
                best
                    ? { key: 'xpCost', text: xpCostText(variant), marked: marks.net, why }
                    : goldFigure('xpCost', null, { why }),
                goldFigure('cost', variant?.cost ?? null, { marked: marks.cost, why: best ? '' : why }),
                hourly('net', best?.paced.netPerHour, true),
                hourly('enhanceXp', best?.paced.enhanceXpPerHour, false),
                hourly('alchemyXp', best?.paced.alchemyXpPerHour, false),
                volumeFigure('volume', volume, asked, (units) => units * liquidityShare()),
            ],
            open,
            onToggle,
            onHide,
            details: () => this.drawDetails(row, ticked, best?.level ?? null, volume),
        });
    }

    /**
     * @param {Object} paced - From paceVariant, held back by the market
     * @param {Object} volume - What trades at +0
     * @returns {string}
     */
    cappedNote({ variant, unitsPerHour }, volume) {
        const round = (value) => Math.round(value * 100) / 100;
        return (
            `Capped by the market: about ${round(volume.unitsPerDay)} trade a day at +0, and your ${shareText()} share ` +
            `makes ${round(unitsPerHour)} an hour, fewer than the ${round(variant.unitsPerHour)} you could do ` +
            `(${round(variant.copies)} bought for each). Uncapped: ${goldText(variant.netPerHour)} an hour.`
        );
    }

    /**
     * @param {Object} row - A ranking row
     * @param {number[]} ticked - The ticked levels
     * @param {number|null} bestLevel - The level the closed row shows
     * @param {Object|undefined} volume - What trades of it at +0
     * @returns {HTMLElement}
     */
    drawDetails(row, ticked, bestLevel, volume) {
        const box = element('div');
        box.style.cssText = 'display: flex; flex-direction: column; gap: 6px; padding: 4px 0 10px;';
        const cards = element('div', 'mwi-ce-cards');
        for (const level of [0, ...ticked]) {
            const entry = entryAt(row, level);
            if (!entry) continue;
            const title = `+${level}${level === bestLevel ? ' · best ticked' : level === 0 ? ' · not enhanced' : ''}`;
            cards.appendChild(levelCard({ title, level, ...this.levelDetails(entry, volume) }));
        }
        const go = controlButton('Open the item', () => navigateToItem(row.itemHrid));
        go.setAttribute('data-ce-open-item', row.itemHrid);
        go.style.alignSelf = 'flex-start';
        const share = volume?.known
            ? `About ${formatKMB(Math.round(volume.unitsPerDay))} trade a day at +0; ${shareText()} of that is yours to buy.`
            : volume
              ? 'Traded volume could not be measured (not a measured 0), so nothing is held to it.'
              : '';
        box.append(
            cards,
            ...noteLines([
                {
                    level: `Making it needs ${row.skillLabel} ${row.requiredLevel}, so it is only bought.`,
                    unpriced: 'Making it could not be priced, so it was not compared.',
                }[row.notMade] ?? '',
                share,
                'What you hold is not counted, and only the volume of the item itself holds a figure back.',
                bestLevel === null ? 'No ticked level has a full figure.' : '',
            ]),
            go
        );
        return box;
    }

    /**
     * @param {Object} entry - A level of a ranking row
     * @param {Object|undefined} volume - What trades of the item at +0
     * @returns {{pairs: Array<[string, string]>, notes: string[]}}
     */
    levelDetails(entry, volume) {
        const paced = bestPaced(entry, volume);
        if (!paced) {
            const names = entry.unpricedOutputs.map(plainName).join(', ');
            return {
                pairs: [['Net an hour', '—']],
                notes: [`No figure: ${whyMissing(entry)}${names ? ` (${names})` : ''}.`],
            };
        }
        const { variant } = paced;
        const { piece, run, decompose } = variant;
        const enhanced = entry.level > 0;
        const loss = lossChance(variant);
        const uncapped = paceVariant(entry.best, undefined);
        const pairs = [
            [VIA[piece.via], goldText(piece.cost)],
            ...(enhanced ? [['Enhancing, with its drinks', goldText(run.cost)]] : []),
            ['Decomposing it', goldText(decompose.catalyst + decompose.overhead)],
            ['Worth decomposed (after tax)', goldText(variant.worth)],
            ['Net per item', goldText(variant.netPerUnit)],
            ['Net an hour', goldText(paced.netPerHour)],
            ['Gold lost for each XP', xpCostText(variant)],
            [
                'Chance an item loses money',
                loss ? `${loss.approximate ? '~' : ''}${percent(loss.chance)}` : 'not known',
            ],
            ...(enhanced ? [['Enhancing XP an hour', goldText(paced.enhanceXpPerHour)]] : []),
            ['Alchemy XP an hour', goldText(paced.alchemyXpPerHour)],
            ['Time per item', `${Math.round(variant.secondsPerUnit)} s`],
        ];
        const copies = Number(run.selfCopyCrafts) || 0;
        const notes = [
            paced.capped ? this.cappedNote(paced, volume) : '',
            variant !== uncapped.variant ? 'Shown the way that is best once the market volume is counted.' : '',
            enhanced ? planNote({ ...run, forTheHour: false }) : '',
            copies > 0 ? `About ${Math.round(copies * 100) / 100} copies of it are made to protect it.` : '',
            `Decomposes ${percent(decompose.successRate)} of the time with ` +
                `${decompose.catalystHrid ? plainName(decompose.catalystHrid) : 'no catalyst'}` +
                `${decompose.usesTea ? ' and your alchemy drinks' : ''}.`,
            run.shopCopies
                ? 'The copies that protect it are bought at the shop, so the market does not hold them back.'
                : '',
            piece.estimated ? 'The cost of the item rests on an estimate, not a live order.' : '',
            piece.partial ? 'A bonus drop of making it has no price and is left out.' : '',
            run.estimatedMaterials?.length
                ? `Priced by an estimate: ${run.estimatedMaterials.map(plainName).join(', ')}.`
                : '',
            entry.estimatedOutputs.length
                ? `Valued by an estimate: ${entry.estimatedOutputs.map(plainName).join(', ')}.`
                : '',
            entry.unpricedBonus.length ? `No price, left out: ${entry.unpricedBonus.map(plainName).join(', ')}.` : '',
            entry.unpricedCatalysts.length
                ? `No price, not compared: ${entry.unpricedCatalysts.map(plainName).join(', ')}.`
                : '',
            entry.drinksLeftOut ? 'An alchemy drink has no price, so this is without your drinks.' : '',
            loss?.approximate ? 'The chance is approximate: protection is not spent on every attempt.' : '',
        ];
        return { pairs, notes };
    }
}
