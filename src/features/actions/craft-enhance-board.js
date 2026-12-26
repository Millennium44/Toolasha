/**
 * Craft & Enhance window
 *
 * Gear whose recipe takes dungeon drops or dungeon-token shop items, crafted, enhanced to a target
 * level (+5 unless the player picks another) and sold. One table, one row per recipe, rated at the target
 * and at +0 beside it: what the craft costs, what the enhancement run costs on the player's own bench, what
 * it sells for after tax, the profit per item and per hour, and the crafting and enhancing XP an hour.
 *
 * The ranking is `craft-enhance.js` (the game-facing half) over `craft-enhance-rank.js` (the arithmetic).
 * What is here is the window: the shared `simple-panel` shell, the controls, the table, and the button on
 * the cheesesmithing, crafting and tailoring pages that opens it. It is its own window, not a mode of the
 * Production Arbitrage board, and is opened the same way that board is.
 *
 * ## An unpriced figure is shown as one
 *
 * A cell whose price is missing reads "—" and says why in its tooltip; the row's Data column names what is
 * missing. The ranking never gives such a row a profit, so it cannot be sorted above one that has a full
 * figure and the "Profitable only" filter drops it. An owned input counted at 0 on purpose (the Sunk
 * switch) is a different thing and is badged "sunk" beside the name.
 *
 * ## Volume is asked for visible rows only
 *
 * Daily volume at the target level reads the pooled market history that is already set up, one lookup per
 * row, so it is requested for the rows currently on screen and cached per item and level. A volume that
 * could not be measured is "?", apart from a measured 0. A row past the first {@link VOLUME_ROWS} is never asked
 * for: it reads "?" too, and its tooltips say why, rather than "…" for a lookup that is not coming.
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import { formatKMB } from '../../utils/formatters.js';
import { createPanel } from '../../utils/simple-panel.js';
import { GAME_COLORS, styleGameButton } from '../../utils/game-look.js';
import { navigateToAction, navigateToItem } from '../../utils/item-navigation.js';
import { itemDailyVolume } from '../../utils/liquidity-cap.js';
import { liquidityShare } from '../planner/market-liquidity.js';
import { itemLabel } from '../../utils/overlay-format.js';
import { getIconHref, getSkillHridFromIconHref } from '../../utils/game-lookups.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { PRODUCTION_SKILLS } from './production-arbitrage.js';
import {
    CRAFT_ENHANCE_SETTING,
    OWNED_MODE_SETTING,
    TARGET_LEVEL_SETTING,
    clearCraftEnhanceCache,
    craftEnhanceAvailable,
    craftEnhanceStateKey,
    dungeonForToken,
    rankCraftEnhance,
} from './craft-enhance.js';
import {
    MAX_TARGET_LEVEL,
    OWNED_MODES,
    arrangeCraftEnhanceRows,
    bestLevelByVolume,
    capProfitByVolume,
    capBestVariant,
    normalizeOwnedMode,
    normalizeTargetLevel,
} from './craft-enhance-rank.js';

export { CRAFT_ENHANCE_SETTING };

/** The open button's class, for not adding it twice and for the title bar's mobile fold */
export const OPEN_BUTTON_CLASS = 'mwi-craft-enhance-open';

const PANEL_ID = 'craft-enhance';
/** The command palette entry's name */
const COMMAND_NAME = 'Craft & Enhance';
const MAX_ROWS = 100;
/** Rows whose volume is looked up; the rest are off the first screen */
const VOLUME_ROWS = 40;
/** Why a row past them has no volume, and what that means for its hourly figures */
const NOT_LOOKED_UP_NOTE =
    `Traded volume is looked up for the first ${VOLUME_ROWS} rows only, so this row's hourly figures are not held to ` +
    'what the market trades. Filter or sort the table to bring it up.';

/** The share of an item's traded volume the hourly figures assume you sell, as the hovers say it */
const shareText = () => `${Math.round(liquidityShare() * 10000) / 100}%`;

/** The skills whose pages carry the button: the ones that make gear */
const BUTTON_SKILLS = PRODUCTION_SKILLS.filter((skill) =>
    ['/skills/cheesesmithing', '/skills/crafting', '/skills/tailoring'].includes(skill.skillHrid)
);

const MUTED = 'rgba(232, 236, 245, 0.55)';
const INK = '#e8ecf5';
const GOOD = '#4ade80';
const BAD = '#f87171';
const WARN = '#ffb74d';

/** What each owned-drops mode means, for the status line */
const OWNED_NOTES = {
    market: 'Dungeon inputs you hold are valued at what they would sell for after tax; the rest are bought at their buy price.',
    buy: 'Dungeon inputs are valued at their buy price, untaxed (you buy them all; what you hold is ignored); a token-shop item takes the cheaper of that and its token value.',
    sunk: 'Dungeon inputs you hold are counted at 0 (already owned, sunk); the rest are bought at their buy price.',
};

const REASON_LABELS = {
    input: 'input unpriced',
    'dungeon-input': 'drop unpriced',
    tea: 'drink unpriced',
    enhance: 'enhance unpriced',
    sale: 'no sale quote',
    rate: 'no output rate',
};

/**
 * @param {HTMLElement} titleElement - A skill page's title
 * @returns {boolean} Whether it is a gear-making skill page
 */
function isGearSkillTitle(titleElement) {
    // The title's skill icon sprite is the same in every game language; the English name is the fallback
    const hrid = getSkillHridFromIconHref(getIconHref(titleElement, 'skills_sprite'));
    if (hrid) return BUTTON_SKILLS.some((skill) => skill.skillHrid === hrid);
    const text = titleElement?.textContent || '';
    return BUTTON_SKILLS.some((skill) => text.includes(skill.label));
}

/**
 * @param {string} label - Text
 * @param {Function} onClick - Handler
 * @param {boolean} [active=false] - Drawn pressed
 * @returns {HTMLButtonElement}
 */
function controlButton(label, onClick, active = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    styleGameButton(button, active ? 'primary' : 'quiet', true);
    button.addEventListener('click', onClick);
    return button;
}

/**
 * @param {string|number} text - Content
 * @param {Object} [style] - Extra styles
 * @returns {HTMLTableCellElement}
 */
function cell(text, style = {}) {
    const td = document.createElement('td');
    td.textContent = text;
    Object.assign(td.style, { padding: '3px 6px', whiteSpace: 'nowrap' }, style);
    return td;
}

/**
 * A gold cell that is "—" when the figure is missing, colored by its sign otherwise.
 * @param {number|null} value - Gold, or null when it could not be priced
 * @param {string} [missingNote] - Why it is missing, for the tooltip
 * @param {boolean} [signed=true] - Color by sign
 * @returns {HTMLTableCellElement}
 */
function goldCell(value, missingNote = '', signed = true) {
    if (value === null || value === undefined || !Number.isFinite(value)) {
        const td = cell('—', { textAlign: 'right', color: MUTED });
        td.setAttribute('data-ce-missing', 'true');
        if (missingNote) td.title = missingNote;
        return td;
    }
    const rounded = Math.round(value);
    return cell(formatKMB(rounded), {
        textAlign: 'right',
        color: !signed ? INK : rounded >= 0 ? GOOD : BAD,
    });
}

/**
 * A profit/hr cell held to what the market trades: the capped figure, muted, with the uncapped one in the tooltip.
 * Falls back to the ordinary cell when the volume does not cap it.
 * @param {Object} level - A row's `base` or `target`
 * @param {{known?: boolean, unitsPerDay?: number}|undefined} volume - The measured volume at that level, if asked
 * @param {number} atLevel - The level the volume is for
 * @param {Object|null} [sweepEntry] - The level's sweep entry, whose variants are each held to the volume
 * @returns {HTMLTableCellElement}
 */
function profitPerHourCell(level, volume, atLevel, sweepEntry = null) {
    // Held to the volume, the best variant can be another route than the one that won uncapped
    const choice = sweepEntry
        ? capBestVariant(sweepEntry, volume)
        : { entry: level, cap: capProfitByVolume(level, volume) };
    const cap = choice.cap;
    const other = !cap.capped && cap.profitPerHour !== level.profitPerHour;
    if (!cap.capped && !other) return goldCell(level.profitPerHour, reasonText(level));
    const td = cell(formatKMB(Math.round(cap.profitPerHour)), { textAlign: 'right', color: MUTED });
    td.setAttribute('data-ce-capped', 'true');
    td.title = cappedNote(choice.entry, volume, cap, atLevel, level.profitPerHour);
    return td;
}

/**
 * The tooltip text of a figure held to the market's volume.
 * @param {Object} level - The level's figures
 * @param {{unitsPerDay: number}} volume - The measured volume
 * @param {Object} cap - From capProfitByVolume
 * @param {number} atLevel - The level the volume is for
 * @param {number} [bestUncapped] - The row's uncapped figure, when another variant is shown
 * @returns {string}
 */
function cappedNote(level, volume, cap, atLevel, bestUncapped) {
    const head = cap.capped
        ? `Capped by the market: about ${Math.round(volume.unitsPerDay)} traded a day at +${atLevel}, and your ` +
          `${shareText()} share is ${Math.round(cap.unitsPerHourCap * 100) / 100} an hour, fewer than the ` +
          `${Math.round(level.unitsPerHour * 100) / 100} an hour you could make.\n`
        : `Held to your ${shareText()} share of about ${Math.round(volume.unitsPerDay)} traded a day at ` +
          `+${atLevel}; another route earns more an hour once the volume is counted.\n`;
    return `${head}Uncapped: ${formatKMB(Math.round(bestUncapped ?? cap.uncappedPerHour))} an hour. Sorting uses the uncapped figure.`;
}

/** How a sweep level's route reads in the tooltip */
const SWEEP_ROUTE_LABELS = { craft: '', 'refine-base': ' (via base)', 'held-base': ' (via a held base)' };

/**
 * The best of the usual sale levels (+0, the item's breakpoints, the target), each held to what the market trades
 * there, and every candidate's figure on hover. A level with no full figure is listed with why and is never counted
 * as 0 or chosen. A volume not looked up yet, or not measurable, leaves that level uncapped and says so.
 * @param {Object} row - A ranking row
 * @param {Function} volumeOf - `(level) => {known, unitsPerDay}|undefined`
 * @returns {HTMLTableCellElement}
 */
function bestLevelCell(row, volumeOf) {
    const { best, entries } = bestLevelByVolume(row.sweep || [], row.candidateLevels, volumeOf);
    const lines = entries.map((item) => {
        const { entry, cap } = item;
        const mark = best && best.level === item.level ? '  ← best' : '';
        if (!Number.isFinite(entry.profitPerHour) || entry.status !== 'ok') {
            return `+${item.level}: no figure (${reasonText(entry) || 'unpriced'})`;
        }
        const route = SWEEP_ROUTE_LABELS[entry.route] || '';
        let volumeNote = '';
        if (item.volumeState === 'pending') volumeNote = ' (volume not checked yet)';
        else if (item.volumeState === 'unknown') volumeNote = ' (volume unknown)';
        const volume = volumeOf(item.level);
        const figure = cap.capped
            ? `${formatKMB(Math.round(cap.profitPerHour))} an hour, held to ${shareText()} of about ` +
              `${Math.round(volume.unitsPerDay)} traded a day (uncapped ${formatKMB(Math.round(cap.uncappedPerHour))})`
            : `${formatKMB(Math.round(entry.profitPerHour))} an hour`;
        return `+${item.level}: ${figure}${route}${volumeNote}${mark}`;
    });
    const note =
        'Each level is crafted, enhanced from +0 and sold at that level, on the route with the best hour. Only +0, the ' +
        `usual breakpoints and the target are considered, each held to your ${shareText()} share of the volume ` +
        'traded at that level.';
    if (!best) {
        const td = cell('—', { textAlign: 'right', color: MUTED });
        td.setAttribute('data-ce-missing', 'true');
        td.setAttribute('data-ce-best', 'none');
        td.title = [...lines, note].join('\n');
        return td;
    }
    const rounded = Math.round(best.profitPerHour);
    const td = cell(`+${best.level} ${formatKMB(rounded)}`, {
        textAlign: 'right',
        color: best.cap.capped ? MUTED : rounded >= 0 ? GOOD : BAD,
    });
    td.setAttribute('data-ce-best', String(best.level));
    if (best.cap.capped) td.setAttribute('data-ce-capped', 'true');
    if (best.volumeState === 'pending') td.setAttribute('data-ce-volume', 'pending');
    td.title = [...lines, note].join('\n');
    return td;
}

/**
 * @param {Object} level - A row's `base` or `target`
 * @returns {string} The reasons it has no profit, in words
 */
function reasonText(level) {
    return level.reasons.map((reason) => REASON_LABELS[reason] || reason).join(', ');
}

/**
 * The Enhance cell's tooltip: the route that won and the one that lost, so a figure from the base route is
 * not an unexplained one. Empty for a row with no base route to compare.
 * @param {Object} row - A ranking row
 * @param {number} target - The target level
 * @returns {string}
 */
function routeTooltip(row, target) {
    const route = row.route;
    if (!route?.offered) return '';
    const name = (hrid) => (hrid || '').split('/').pop().replace(/_/g, ' ');
    const money = (value) =>
        value === null || value === undefined ? 'could not be priced' : formatKMB(Math.round(value));
    const lines = [
        `Enhance the star item itself to +${target}: ${money(route.directCost)}`,
        `Enhance ${name(route.baseHrid)} to +${target}, then refine it (refining keeps the level): ${money(route.baseCost)}`,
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
            `Starts from your held +${held.level} ${name(route.baseHrid)} (you hold ${Math.floor(held.count)}), ${value}, ` +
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
 * The Enhance cell's note about protection copies crafted at craft price: they are extra crafts, so their time and
 * XP are in the row's per-hour figures. Empty when the run spends none.
 * @param {Object} row - A ranking row
 * @returns {string}
 */
function selfCopyTooltip(row) {
    const run = row.route?.enhance;
    const crafts = Number(run?.selfCopyCrafts) || 0;
    if (!(crafts > 0)) return '';
    const base =
        row.route.route === 'craft' ? row.itemName : (row.route.baseHrid || '').split('/').pop().replace(/_/g, ' ');
    return (
        `Protects with about ${Math.round(crafts * 100) / 100} copies of ${base} crafted at craft cost (cheaper ` +
        `than buying one): that many extra crafts per item, ${Math.round(Number(run.extraCraftSeconds) || 0)} s more ` +
        'per item in the hourly figures.'
    );
}

/**
 * The Enhance cell's note when the hour is best on a protect-from plan that is not the cheapest: which one it is, since
 * the player has to set it. Empty on the cheapest plan.
 * @param {Object} row - A ranking row
 * @returns {string}
 */
function planTooltip(row) {
    const run = row.route?.enhance;
    if (!run?.forTheHour) return '';
    const plan =
        run.protectFrom > 0
            ? `Protects from +${run.protectFrom} with ${(run.protectionItemHrid || '').split('/').pop().replace(/_/g, ' ')}`
            : 'Uses no protection';
    return `${plan}: not the cheapest way to enhance, but quicker, and the whole hour earns more.`;
}

class CraftEnhanceBoard {
    constructor() {
        this.initialized = false;
        this.panel = null;
        this.unregisterTitleObserver = null;
        this.rows = null;
        this.computing = false;
        this.progress = { done: 0, total: 0 };
        this.sort = 'hour';
        this.descending = true;
        this.profitableOnly = false;
        this.craftableOnly = false;
        this.skillHrid = null;
        /** A dungeon name: only rows with an input from it */
        this.dungeon = null;
        this.query = '';
        this.error = null;
        /** Bumped whenever a run is abandoned (a character switch, a recompute, a changed target or mode) */
        this.generation = 0;
        /** `${itemHrid}:${level}` to a measured volume, `{known, unitsPerDay}` */
        this.volumes = new Map();
        /** `${itemHrid}:${level}` to the token of the lookup in flight, so a stale one cannot clear a newer marker */
        this.volumePending = new Map();
        /** The target and mode the held rows were costed for; a settings change from elsewhere makes them stale */
        this.rowsKey = null;
    }

    /** The target level in force */
    get targetLevel() {
        return normalizeTargetLevel(config.getSettingValue(TARGET_LEVEL_SETTING, 5));
    }

    /** The owned-drops mode in force */
    get ownedMode() {
        return normalizeOwnedMode(config.getSettingValue(OWNED_MODE_SETTING, OWNED_MODES.MARKET));
    }

    /**
     * What the held rows were costed for: the whole state a run depends on (target, owned-drops mode, market
     * data age, skill levels, gear, drinks, pricing mode, enhancing bench), so a change to any of them is seen.
     * @returns {string}
     */
    currentKey() {
        return craftEnhanceStateKey();
    }

    /** Feature-registry entry point */
    initialize() {
        if (this.initialized) return;
        if (!config.getSetting(CRAFT_ENHANCE_SETTING)) return;
        // No market, no sale, no tax: nothing here to rank for an Iron Cow character
        if (!craftEnhanceAvailable()) return;
        this.initialized = true;

        // Volumes are cached uncapped and capped as they are drawn, so a new share only needs a redraw
        this.offShareChange = config.onSettingChange?.('profitCalc_liquidityShare', () => this.panel?.render());

        this.panel = createPanel({
            id: PANEL_ID,
            title: 'Craft & Enhance',
            size: { width: 1100, height: 560 },
            refreshMs: 10 * 60_000,
            draw: (body) => this.draw(body),
        });

        this.unregisterTitleObserver = domObserver.onClass(
            'CraftEnhance-Title',
            'GatheringProductionSkillPanel_title',
            (titleElement) => this.injectOpenButton(titleElement)
        );
        document
            .querySelectorAll('[class*="GatheringProductionSkillPanel_title"]')
            .forEach((titleElement) => this.injectOpenButton(titleElement));

        // The button lives only on three skill pages; the palette reaches the window from anywhere
        registerCommand({
            name: COMMAND_NAME,
            hint: 'Gear from dungeon drops and token-shop items, crafted, enhanced and sold',
            run: () => this.open(),
        });
    }

    /** Feature-registry teardown */
    disable() {
        try {
            this.generation++;
            unregisterCommand(COMMAND_NAME);
            this.unregisterTitleObserver?.();
            this.unregisterTitleObserver = null;
            this.offShareChange?.();
            this.offShareChange = null;
            document.querySelectorAll(`.${OPEN_BUTTON_CLASS}`).forEach((button) => button.remove());
            this.panel?.destroy();
        } catch (error) {
            console.error('[CraftEnhance] Disable failed part-way:', error);
        } finally {
            this.panel = null;
            this.rows = null;
            this.computing = false;
            this.error = null;
            this.dungeon = null;
            // Nothing measured for one character is another's
            this.volumes.clear();
            this.volumePending.clear();
            clearCraftEnhanceCache();
            this.initialized = false;
        }
    }

    /**
     * Put a "Craft & Enhance" button on a gear-making skill page's title bar.
     * @param {HTMLElement} titleElement - The page's title element
     */
    injectOpenButton(titleElement) {
        if (!titleElement || !isGearSkillTitle(titleElement)) return;
        if (titleElement.querySelector(`.${OPEN_BUTTON_CLASS}`)) return;

        const button = document.createElement('button');
        button.type = 'button';
        button.className = OPEN_BUTTON_CLASS;
        button.textContent = 'Craft & Enhance';
        button.title = 'Gear made from dungeon drops or token-shop items, enhanced and sold: ranked by profit and XP';
        button.style.cssText = `
            padding: 8px 12px;
            font-size: 14px;
            border: 1px solid rgba(255, 255, 255, 0.23);
            border-radius: 4px;
            background: transparent;
            color: inherit;
            cursor: pointer;
            font-family: inherit;
            flex-shrink: 0;
        `;
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.open();
        });
        const controlsRow = titleElement.querySelector(':scope > #mwi-action-controls');
        if (controlsRow) {
            controlsRow.appendChild(button);
            return;
        }
        const skillName = [...titleElement.children].find((child) => child.tagName === 'DIV');
        titleElement.insertBefore(button, skillName || null);
    }

    /** Show the window, computing the ranking if it is not already known */
    open() {
        // Not started: the setting is off, or this character has no market
        if (!this.initialized) return;
        this.panel?.show();
        this.ensureRows();
    }

    /**
     * The best crafts for one dungeon token, for its tooltip: the window's own rows, filtered to recipes with an input
     * from the token's dungeon. Only finished rows for the current state are used; otherwise the window's normal run
     * is started (or restarted, for stale rows) and the answer is that it is computing.
     *
     * Per item, not per hour: the hourly figure is uncapped until the window looks up volume for the rows it shows.
     *
     * @param {string} tokenHrid - A dungeon token
     * @param {number} [count=3] - Rows per list
     * @returns {{status: 'off'|'unknown'|'computing'|'error'|'ok', dungeon?: string, targetLevel?: number,
     *   ownedMode?: string, craft?: Array<Object>, enhance?: Array<Object>, recipes?: number, unpriced?: number}}
     *   `craft` sells at +0 and `enhance` at the target level, each the profitable rows only, best per item first
     */
    suggestionsFor(tokenHrid, count = 3) {
        if (!this.initialized) return { status: 'off' };
        const dungeon = dungeonForToken(tokenHrid);
        if (!dungeon) return { status: 'unknown' };
        const targetLevel = this.targetLevel;
        const ownedMode = this.ownedMode;
        // A failure stands only for the inputs it failed on: a changed target, mode or price starts one more run
        if (this.error && !this.computing && this.rowsKey !== this.currentKey()) {
            this.error = null;
            this.ensureRows();
            return { status: 'computing', dungeon, targetLevel, ownedMode };
        }
        if (this.error && !this.computing) return { status: 'error', dungeon };
        if (!this.rows || this.computing || this.rowsKey !== this.currentKey()) {
            if (!this.computing) {
                if (this.rows) this.recompute();
                else this.ensureRows();
            }
            return { status: 'computing', dungeon, targetLevel, ownedMode };
        }

        const mine = arrangeCraftEnhanceRows(this.rows, { dungeon, sort: 'unit' });
        const top = (level) =>
            mine
                .filter((row) => row[level]?.status === 'ok' && row[level].profitPerUnit > 0)
                .sort((a, b) => b[level].profitPerUnit - a[level].profitPerUnit)
                .slice(0, count)
                .map((row) => ({
                    itemHrid: row.itemHrid,
                    itemName: row.itemName,
                    profitPerUnit: row[level].profitPerUnit,
                    levelMet: row.levelMet,
                    // An input priced only from the game's value estimate: the window marks it, so must a reader
                    estimated:
                        (row.estimatedInputs?.length ?? 0) > 0 ||
                        (level === 'target' && (row.estimatedMaterials?.length ?? 0) > 0),
                }));
        return {
            status: 'ok',
            dungeon,
            targetLevel,
            ownedMode,
            craft: top('base'),
            enhance: top('target'),
            recipes: mine.length,
            // Rows with no full figure at either level: their profit is unknown, not absent
            unpriced: mine.filter((row) => row.base?.status !== 'ok' && row.target?.status !== 'ok').length,
        };
    }

    /** Forget the ranking and cost everything again */
    recompute() {
        clearCraftEnhanceCache();
        this.volumes.clear();
        this.volumePending.clear();
        this.generation++;
        this.rows = null;
        this.computing = false;
        this.error = null;
        this.ensureRows();
    }

    /**
     * Start the ranking if nothing is known yet; redraw as it lands.
     * @returns {Promise<void>}
     */
    async ensureRows() {
        if (this.rows || this.computing) return;
        const generation = ++this.generation;
        const isCurrent = () => generation === this.generation;
        this.rowsKey = this.currentKey();
        this.computing = true;
        this.error = null;
        this.progress = { done: 0, total: 0 };
        this.panel?.render();

        try {
            const rows = await rankCraftEnhance({
                targetLevel: this.targetLevel,
                ownedMode: this.ownedMode,
                isCurrent,
                onProgress: (done, total, partial) => {
                    if (!isCurrent()) return;
                    this.progress = { done, total };
                    this.rows = partial;
                    this.panel?.render();
                },
            });
            // null: superseded while it ran, so these rows are not for what is on screen
            if (rows === null || !isCurrent()) return;
            this.rows = rows;
        } catch (error) {
            if (!isCurrent()) return;
            console.error('[CraftEnhance] Ranking failed:', error);
            this.error = error;
        } finally {
            if (isCurrent()) {
                this.computing = false;
                this.panel?.render();
            }
        }
    }

    /**
     * Change a setting the ranking depends on and cost again.
     * @param {string} key - Setting id
     * @param {*} value - New value
     */
    changeSetting(key, value) {
        config.setSettingValue(key, value);
        this.recompute();
    }

    /**
     * @param {HTMLElement} body - The panel's body
     */
    draw(body) {
        // The target or the owned-drops mode was changed somewhere else (the settings panel), or the market data
        // has refreshed since: the rows held are for the old one
        // (started on a microtask: both paths render the panel, and a render inside a draw would paint twice)
        if (this.rows && !this.computing && this.rowsKey !== this.currentKey()) {
            queueMicrotask(() => this.recompute());
        } else if (!this.rows && !this.computing && !this.error) {
            queueMicrotask(() => this.ensureRows());
        } else if (this.error && !this.computing && this.rowsKey !== this.currentKey()) {
            // A failed ranking is retried once when an input or price it depended on changes. `rowsKey` still holds
            // the key the failure was for, so the same inputs failing again do not loop: only a further change retries.
            queueMicrotask(() => {
                if (this.error && !this.computing && this.rowsKey !== this.currentKey()) {
                    this.error = null;
                    this.ensureRows();
                }
            });
        }

        body.appendChild(this.drawControls());

        const status = document.createElement('div');
        Object.assign(status.style, { color: MUTED, fontSize: '11px' });
        if (this.computing) {
            const { done, total } = this.progress;
            status.textContent = total ? `Costing recipes… ${done}/${total}` : 'Costing recipes…';
        } else if (this.error) {
            status.textContent = `The ranking could not be computed: ${this.error.message}`;
            status.style.color = BAD;
        } else {
            status.textContent =
                `${OWNED_NOTES[this.ownedMode]} ` +
                'Enhancing uses your own detected bench and counts its drinks. A "—" is a price that is missing, never a 0.';
        }
        body.appendChild(status);

        body.appendChild(this.drawTable());
    }

    /**
     * @returns {HTMLElement}
     */
    drawControls() {
        const controls = document.createElement('div');
        Object.assign(controls.style, { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' });

        const label = (text) => {
            const span = document.createElement('span');
            span.textContent = text;
            span.style.color = MUTED;
            return span;
        };

        controls.appendChild(label('Enhance to:'));
        const levelSelect = document.createElement('select');
        levelSelect.classList.add('toolasha-select');
        levelSelect.setAttribute('data-ce-level', 'true');
        this.styleSelect(levelSelect);
        for (let level = 1; level <= MAX_TARGET_LEVEL; level++) {
            const option = document.createElement('option');
            option.value = String(level);
            option.textContent = `+${level}`;
            levelSelect.appendChild(option);
        }
        levelSelect.value = String(this.targetLevel);
        levelSelect.addEventListener('change', () =>
            this.changeSetting(TARGET_LEVEL_SETTING, normalizeTargetLevel(levelSelect.value))
        );
        controls.appendChild(levelSelect);

        controls.appendChild(label('Owned drops:'));
        const owned = this.ownedMode;
        const modes = [
            [
                OWNED_MODES.MARKET,
                'Sale value',
                'Count the dungeon drops and token-shop inputs you hold at what they would sell for after tax (the cost of using them); any a recipe needs beyond what you hold are bought at the buy price',
            ],
            [
                OWNED_MODES.BUY,
                'Buy price',
                'You buy them all: count each at the buy side of your pricing mode, with no tax, whatever you hold. A token-shop item takes the cheaper of that and its token value.',
            ],
            [
                OWNED_MODES.SUNK,
                'Sunk (0)',
                'Count the units you hold at 0 (already owned, not worth selling); any a recipe needs beyond what you hold are bought at the buy price. Rows using held units are badged "sunk".',
            ],
        ];
        for (const [mode, text, title] of modes) {
            const button = controlButton(text, () => this.changeSetting(OWNED_MODE_SETTING, mode), owned === mode);
            button.title = title;
            button.setAttribute('data-ce-owned', mode);
            controls.appendChild(button);
        }

        const skillSelect = document.createElement('select');
        skillSelect.classList.add('toolasha-select');
        skillSelect.setAttribute('data-ce-skill', 'true');
        this.styleSelect(skillSelect);
        skillSelect.style.marginLeft = '8px';
        const all = document.createElement('option');
        all.value = '';
        all.textContent = 'All skills';
        skillSelect.appendChild(all);
        for (const skill of BUTTON_SKILLS) {
            const option = document.createElement('option');
            option.value = skill.skillHrid;
            option.textContent = skill.label;
            skillSelect.appendChild(option);
        }
        skillSelect.value = this.skillHrid || '';
        skillSelect.addEventListener('change', () => {
            this.skillHrid = skillSelect.value || null;
            this.panel?.render();
        });
        controls.appendChild(skillSelect);

        const dungeonSelect = document.createElement('select');
        dungeonSelect.classList.add('toolasha-select');
        dungeonSelect.setAttribute('data-ce-dungeon', 'true');
        dungeonSelect.title =
            'Only recipes with an input from this dungeon: a drop, or a shop item bought with its token';
        this.styleSelect(dungeonSelect);
        const anyDungeon = document.createElement('option');
        anyDungeon.value = '';
        anyDungeon.textContent = 'All dungeons';
        dungeonSelect.appendChild(anyDungeon);
        const dungeons = new Set((this.rows || []).flatMap((row) => row.dungeons || []));
        // Keep the choice listed while the rows that name it are still being costed
        if (this.dungeon) dungeons.add(this.dungeon);
        for (const name of [...dungeons].sort()) {
            const option = document.createElement('option');
            option.value = name;
            option.textContent = name;
            dungeonSelect.appendChild(option);
        }
        dungeonSelect.value = this.dungeon || '';
        dungeonSelect.addEventListener('change', () => {
            this.dungeon = dungeonSelect.value || null;
            this.panel?.render();
        });
        controls.appendChild(dungeonSelect);

        const search = document.createElement('input');
        search.type = 'text';
        search.placeholder = 'Filter items…';
        search.value = this.query;
        search.setAttribute('data-ce-search', 'true');
        this.styleSelect(search);
        search.style.width = '140px';
        search.addEventListener('input', () => {
            this.query = search.value;
            this.redrawTable();
        });
        controls.appendChild(search);

        const profitable = controlButton(
            'Profitable only',
            () => {
                this.profitableOnly = !this.profitableOnly;
                this.panel?.render();
            },
            this.profitableOnly
        );
        profitable.setAttribute('data-ce-profitable', 'true');
        profitable.title = 'Hide rows that lose money or have any price missing';
        controls.appendChild(profitable);

        const craftable = controlButton(
            'Only craftable now',
            () => {
                this.craftableOnly = !this.craftableOnly;
                this.panel?.render();
            },
            this.craftableOnly
        );
        craftable.setAttribute('data-ce-craftable', 'true');
        controls.appendChild(craftable);

        const spacer = document.createElement('span');
        spacer.style.flex = '1';
        controls.appendChild(spacer);

        const recompute = controlButton('Recompute', () => this.recompute());
        recompute.setAttribute('data-ce-recompute', 'true');
        recompute.title = 'Throw the ranking away and cost everything again';
        controls.appendChild(recompute);

        return controls;
    }

    /**
     * @param {HTMLElement} element - A select or input
     */
    styleSelect(element) {
        Object.assign(element.style, {
            padding: '2px 6px',
            borderRadius: '4px',
            border: '1px solid rgba(255,255,255,0.25)',
            background: GAME_COLORS.background,
            color: INK,
            fontSize: '11px',
        });
    }

    /** Replace just the table, so typing in the filter box does not rebuild the box being typed in */
    redrawTable() {
        const old = this.panel?.panel?.querySelector('[data-ce-table]');
        if (!old) {
            this.panel?.render();
            return;
        }
        old.replaceWith(this.drawTable());
    }

    /**
     * Redraw once for every volume that lands in the same turn: a row asks for several levels at once.
     * @param {number} generation - The run the lookup belongs to
     */
    scheduleRedraw(generation) {
        if (this.redrawQueued) return;
        this.redrawQueued = true;
        queueMicrotask(() => {
            this.redrawQueued = false;
            if (generation === this.generation && this.panel) this.redrawTable();
        });
    }

    /**
     * Ask for the volume of the rows on screen, once each, and redraw as they land.
     * @param {Array<Object>} visible - The rows being drawn
     */
    requestVolumes(visible) {
        const generation = this.generation;
        const target = this.targetLevel;
        for (const row of visible.slice(0, VOLUME_ROWS)) {
            // The target's, and every level Best considers (+0 and the item's breakpoints)
            for (const level of new Set([target, ...(row.candidateLevels || [])])) {
                const key = `${row.itemHrid}:${level}`;
                if (this.volumes.has(key) || this.volumePending.has(key)) continue;
                const token = {};
                this.volumePending.set(key, token);
                this.loadVolume(key, row.itemHrid, level, token, generation);
            }
        }
    }

    /**
     * One volume lookup. Only the lookup that still holds the marker for its key may clear it or store a result.
     * @param {string} key - `${itemHrid}:${level}`
     * @param {string} itemHrid - The item
     * @param {number} level - Enhancement level
     * @param {Object} token - The marker this lookup set
     * @param {number} generation - The run this lookup belongs to
     */
    async loadVolume(key, itemHrid, level, token, generation) {
        try {
            const volume = await itemDailyVolume(itemHrid, level);
            // A run abandoned since (character switch, new target) leaves this answer unused
            if (generation !== this.generation || this.volumePending.get(key) !== token) return;
            this.volumes.set(key, volume);
            this.scheduleRedraw(generation);
        } catch (error) {
            console.error('[CraftEnhance] Reading volume failed:', error);
        } finally {
            if (this.volumePending.get(key) === token) this.volumePending.delete(key);
        }
    }

    /**
     * @param {string} key - Sort key
     * @param {string} label - Header text
     * @param {string} align - Alignment
     * @returns {HTMLTableCellElement}
     */
    headerCell(key, label, align) {
        const th = document.createElement('th');
        const sortable = Boolean(key);
        const arrow = sortable && this.sort === key ? (this.descending ? ' ▼' : ' ▲') : '';
        th.textContent = label + arrow;
        th.style.cssText = `padding: 4px 6px; text-align: ${align}; color: ${MUTED}; font-weight: 500; white-space: nowrap;${
            sortable ? ' cursor: pointer;' : ''
        }`;
        if (sortable) {
            th.setAttribute('data-ce-sort', key);
            th.addEventListener('click', () => {
                if (this.sort === key) this.descending = !this.descending;
                else {
                    this.sort = key;
                    this.descending = true;
                }
                this.panel?.render();
            });
        }
        return th;
    }

    /**
     * @returns {HTMLElement}
     */
    drawTable() {
        const wrap = document.createElement('div');
        wrap.setAttribute('data-ce-table', 'true');
        wrap.style.overflow = 'auto';

        const arranged = arrangeCraftEnhanceRows(this.rows || [], {
            sort: this.sort,
            descending: this.descending,
            profitableOnly: this.profitableOnly,
            craftableOnly: this.craftableOnly,
            skillHrid: this.skillHrid,
            dungeon: this.dungeon,
            query: this.query,
        });

        if (!arranged.length) {
            const empty = document.createElement('div');
            empty.style.cssText = `color: ${MUTED}; padding: 16px; text-align: center;`;
            empty.textContent = this.computing
                ? 'Costing recipes…'
                : this.rows?.length
                  ? 'No recipes match'
                  : 'No recipe of yours takes a dungeon drop or token-shop item and makes gear that can be enhanced';
            wrap.appendChild(empty);
            return wrap;
        }

        const shown = arranged.slice(0, MAX_ROWS);
        if (!this.computing) this.requestVolumes(shown);
        const target = this.targetLevel;

        const table = document.createElement('table');
        table.style.cssText = 'width: 100%; border-collapse: collapse; font-size: 11px;';

        const thead = document.createElement('thead');
        const head = document.createElement('tr');
        head.style.borderBottom = '1px solid rgba(255,255,255,0.2)';
        const columns = [
            [null, '#', 'center'],
            [null, 'Item', 'left'],
            [null, 'Lvl', 'center'],
            ['craft', 'Craft cost', 'right'],
            [null, `Enhance to +${target}`, 'right'],
            [null, `Sale +${target} (after tax)`, 'right'],
            ['unit', `Profit/item +${target}`, 'right'],
            ['hour', `Profit/hr +${target}`, 'right'],
            [null, 'Profit/item +0', 'right'],
            ['base', 'Profit/hr +0', 'right'],
            [null, 'Best level', 'right'],
            ['craftXp', 'Craft XP/hr', 'right'],
            ['enhanceXp', 'Enhance XP/hr', 'right'],
            [null, `Vol/day +${target}`, 'right'],
            [null, 'Data', 'left'],
        ];
        for (const [key, label, align] of columns) head.appendChild(this.headerCell(key, label, align));
        thead.appendChild(head);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        shown.forEach((row, index) => tbody.appendChild(this.drawRow(row, index, target)));
        table.appendChild(tbody);
        wrap.appendChild(table);

        if (arranged.length > MAX_ROWS) {
            const more = document.createElement('div');
            more.style.cssText = `color: ${MUTED}; text-align: center; padding: 6px; font-size: 11px;`;
            more.textContent = `Showing top ${MAX_ROWS} of ${arranged.length} recipes`;
            wrap.appendChild(more);
        }
        return wrap;
    }

    /**
     * @param {Object} row - A ranking row
     * @param {number} index - Position
     * @param {number} target - The target level
     * @returns {HTMLTableRowElement}
     */
    drawRow(row, index, target) {
        const tr = document.createElement('tr');
        tr.setAttribute('data-ce-row', row.actionHrid);
        tr.style.cssText = 'border-bottom: 1px solid rgba(255,255,255,0.07); cursor: pointer;';
        tr.title = `${row.actionName} (${row.skillLabel}) — click to open the action`;
        tr.addEventListener('mouseenter', () => (tr.style.background = 'rgba(255,255,255,0.05)'));
        tr.addEventListener('mouseleave', () => (tr.style.background = ''));
        tr.addEventListener('click', () => {
            if (!navigateToAction(row.actionHrid)) navigateToItem(row.itemHrid);
        });

        const t = row.target;
        const b = row.base;

        tr.appendChild(cell(index + 1, { textAlign: 'center', color: MUTED }));

        const name = cell('', { color: '#93c5fd' });
        name.appendChild(itemLabel(row.itemHrid, row.itemName));
        if (row.sunkInputs.length > 0) {
            const badge = document.createElement('span');
            badge.textContent = ' sunk';
            badge.setAttribute('data-ce-sunk', 'true');
            badge.style.cssText = `color: ${WARN}; font-size: 10px;`;
            badge.title = `The units you hold are counted at 0 because the Sunk switch is on: ${row.sunkInputs
                .map((hrid) => hrid.split('/').pop().replace(/_/g, ' '))
                .join(', ')}`;
            name.appendChild(badge);
        }
        tr.appendChild(name);

        const level = cell(row.levelMet ? row.requiredLevel : `${row.requiredLevel} ✗`, {
            textAlign: 'center',
            color: row.levelMet ? MUTED : BAD,
        });
        level.title = row.levelMet
            ? `Requires ${row.requiredLevel}, you are ${row.level}`
            : `Requires ${row.requiredLevel}, you are ${row.level} — not craftable yet`;
        tr.appendChild(level);

        // Held to a measured volume, +N reports the best variant after the cap, the same one the Best cell uses. When
        // that is not the uncapped winner every +N cell of the row describes the chosen run, marked as capped.
        const targetEntry = (row.sweep || []).find((entry) => entry.level === target) || null;
        const targetVolume = this.volumes.get(`${row.itemHrid}:${target}`);
        const targetChoice = targetEntry ? capBestVariant(targetEntry, targetVolume) : null;
        const switched = Boolean(targetChoice?.entry.routeInfo) && targetChoice.entry.winner === false;
        const uncappedT = t;
        const shownT = switched ? { ...t, ...targetChoice.entry } : t;
        const shownRow = switched ? { ...row, route: targetChoice.entry.routeInfo } : row;
        const markSwitched = (td) => {
            if (!switched) return td;
            td.style.color = MUTED;
            td.setAttribute('data-ce-capped', 'true');
            td.title = [td.title, 'Shown for the route that earns most once the market volume is counted.']
                .filter(Boolean)
                .join('\n');
            return td;
        };
        // A full hourly figure nothing will hold to the market says so
        const markNotAsked = (td, volumeAt) => {
            if (index >= VOLUME_ROWS && !volumeAt && !td.title) td.title = NOT_LOOKED_UP_NOTE;
            return td;
        };
        const inputNote = shownT.unpricedInputs.length
            ? `No price for: ${shownT.unpricedInputs.map((input) => input.itemHrid.split('/').pop().replace(/_/g, ' ')).join(', ')}`
            : '';
        const craftCell = goldCell(shownT.craftCostPerUnit, inputNote, false);
        // What the stack covers, for a cost that rests on held units: the next craft, not every craft of the hour
        const heldLines = (row.heldInputs || [])
            .filter((input) => input.held > 0)
            .map((input) => {
                return (
                    `${input.itemHrid.split('/').pop().replace(/_/g, ' ')}: holds ${Math.round(input.stock * 100) / 100}, ` +
                    `an hour of crafts needs ${Math.round(input.needed * 100) / 100} ` +
                    `(${Math.round(input.bought * 100) / 100} bought); the stock is spread over that hour`
                );
            });
        if (heldLines.length > 0 && shownT.craftCostPerUnit !== null) craftCell.title = heldLines.join('\n');
        tr.appendChild(markSwitched(craftCell));
        const enhanceCell = goldCell(
            shownT.enhanceCost,
            'The enhancement run could not be priced (a material or protection has no price)',
            false
        );
        if (
            (shownRow.route?.route === 'refine-base' || shownRow.route?.route === 'held-base') &&
            shownT.enhanceCost !== null
        ) {
            const via = document.createElement('span');
            via.textContent =
                shownRow.route.route === 'held-base'
                    ? ` via held +${shownRow.route.heldBase?.level} base`
                    : ' via base';
            via.setAttribute('data-ce-route', shownRow.route.route);
            via.style.cssText = `color: ${MUTED}; font-size: 10px;`;
            enhanceCell.appendChild(via);
        }
        const routeNote = [routeTooltip(shownRow, target), planTooltip(shownRow), selfCopyTooltip(shownRow)]
            .filter(Boolean)
            .join('\n');
        if (routeNote) enhanceCell.title = routeNote;
        tr.appendChild(markSwitched(enhanceCell));
        tr.appendChild(markSwitched(goldCell(shownT.saleAfterTax, `No real sell quote at +${target}`, false)));
        tr.appendChild(markSwitched(goldCell(shownT.profitPerUnit, reasonText(shownT))));
        tr.appendChild(markNotAsked(profitPerHourCell(uncappedT, targetVolume, target, targetEntry), targetVolume));
        tr.appendChild(goldCell(b.profitPerUnit, reasonText(b)));
        // +0 is one of Best's candidate levels, so its volume is looked up too; until it lands +0 stays uncapped
        const baseVolume = this.volumes.get(`${row.itemHrid}:0`);
        tr.appendChild(markNotAsked(profitPerHourCell(b, baseVolume, 0), baseVolume));
        tr.appendChild(bestLevelCell(row, (lvl) => this.volumes.get(`${row.itemHrid}:${lvl}`)));
        tr.appendChild(markSwitched(goldCell(shownT.craftXpPerHour, 'Not known', false)));
        tr.appendChild(markSwitched(goldCell(shownT.enhanceXpPerHour, 'Not known', false)));

        const volume = this.volumes.get(`${row.itemHrid}:${target}`);
        const notAsked = !volume && index >= VOLUME_ROWS;
        const volumeCell = !volume
            ? cell(notAsked ? '?' : '…', { textAlign: 'right', color: MUTED })
            : volume.known
              ? cell(formatKMB(Math.round(volume.unitsPerDay)), { textAlign: 'right' })
              : cell('?', { textAlign: 'right', color: MUTED });
        const volumeState = volume ? (volume.known ? 'known' : 'unknown') : notAsked ? 'not-asked' : 'pending';
        volumeCell.setAttribute('data-ce-volume', volumeState);
        volumeCell.title = !volume
            ? notAsked
                ? NOT_LOOKED_UP_NOTE
                : 'Looking up traded volume'
            : volume.known
              ? `About ${Math.round(volume.unitsPerDay)} traded a day at +${target}; hourly figures assume you ` +
                `sell ${shareText()} of it`
              : 'Traded volume could not be measured (not a measured 0)';
        tr.appendChild(volumeCell);

        const flags = [...new Set([...t.reasons, ...b.reasons])];
        const labels = flags.map((reason) => REASON_LABELS[reason] || reason);
        // An input priced from the game's value estimate is usable but not a live order
        const estimated = Boolean(row.estimatedInputs?.length || row.estimatedMaterials?.length);
        if (estimated) labels.push('price estimated');
        const data = cell(labels.join(', '), { color: labels.length ? WARN : MUTED });
        data.setAttribute('data-ce-data', flags.length ? 'unpriced' : estimated ? 'estimated' : 'ok');
        data.title = [
            ...row.notes,
            reasonText(t) ? `+${target}: ${reasonText(t)}` : '',
            reasonText(b) ? `+0: ${reasonText(b)}` : '',
        ]
            .filter(Boolean)
            .join('\n');
        tr.appendChild(data);

        return tr;
    }
}

const craftEnhanceBoard = new CraftEnhanceBoard();

export default craftEnhanceBoard;
