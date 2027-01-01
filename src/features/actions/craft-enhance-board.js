/**
 * Craft & Enhance window
 *
 * Two tables. "Enhance & decompose" is `enhance-decompose-view.js`; the first one, and what both share, is here.
 *
 * Gear whose recipe takes dungeon drops or dungeon-token shop items, crafted, enhanced and sold. One row per
 * recipe, at the ticked level that earns most an hour, or at +0 when selling it unenhanced earns more; opening the
 * row shows +0 and every ticked level, with what each figure is made of.
 *
 * The ranking is `craft-enhance.js` (the game-facing half) over `craft-enhance-rank.js` (the arithmetic).
 * What is here is the window: the shared `simple-panel` shell, the controls, the table, and the button on
 * the cheesesmithing, crafting, tailoring and enhancing pages that opens it. The table is drawn with `craft-enhance-ui.js`,
 * the opened row is worded in `craft-enhance-details.js`, and the ticks and hides are kept by
 * `craft-enhance-prefs.js`.
 *
 * ## What the window does to the rows, and what it does not
 *
 * Ticks, hides and filters are the window's own. The cost limits are applied here, after a row's shown level is
 * known, and a row whose cost is not known is never hidden by them. The dungeon-token tooltip reads the same ranking
 * ({@link CraftEnhanceBoard#suggestionsFor}) at the Target level setting, and none of them reach it.
 *
 * ## An unpriced figure is shown as one
 *
 * A figure whose price is missing reads "—". One that is estimated, partial, counted at 0 on purpose (the Sunk
 * switch) or held to the market volume carries "*" on the closed row. The opened row says why. The ranking never
 * gives an unpriced level a profit, so it cannot be sorted above one that has a full figure and the "Profitable
 * only" filter drops it.
 *
 * ## Volume is asked for visible rows only
 *
 * Daily volume reads the pooled market history that is already set up, one lookup per row and ticked level, and one
 * for +0 where that can be sold, so it is requested for the first rows in the order and cached per item and level. A volume that
 * could not be measured is "?", apart from a measured 0. A closed row past the first {@link VOLUME_ROWS} is never
 * asked for: it reads "?" too rather than "…" for a lookup that is not coming.
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import { createPanel } from '../../utils/simple-panel.js';
import { navigateToAction, navigateToItem } from '../../utils/item-navigation.js';
import { createMarketplaceReturnTab, navigateToMarketplace } from '../../utils/marketplace-tabs.js';
import { showToast } from '../../utils/toast.js';
import { itemDailyVolume } from '../../utils/liquidity-cap.js';
import { parseKMB } from '../../utils/formatters.js';
import { getIconHref, getSkillHridFromIconHref } from '../../utils/game-lookups.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { xphCalculator } from '../../utils/bundle-bridge.js';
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
    OWNED_MODES,
    arrangeCraftEnhanceRows,
    bestLevelByVolume,
    costOf,
    hourOfWork,
    normalizeOwnedMode,
    normalizeTargetLevel,
} from './craft-enhance-rank.js';
import { absorbablePerHour } from '../planner/market-liquidity.js';
import { LEVEL_CHOICES, MAX_LEVEL, createCraftEnhancePrefs } from './craft-enhance-prefs.js';
import {
    buyInsteadHint,
    buyMarkFor,
    figureMarks,
    levelDetails,
    marketLine,
    outpricedNote,
    perActionNote,
    reasonText,
    rowNotes,
    shareText,
} from './craft-enhance-details.js';
import {
    DECOMPOSE_HIDDEN_VIEW,
    DECOMPOSE_ORDERS,
    EnhanceDecomposeView,
    SCARCE_NOTE,
    startsDescending,
} from './enhance-decompose-view.js';
import {
    BAD,
    MUTED,
    controlButton,
    element,
    goldFigure,
    goldText,
    headerLine,
    hiddenFoot,
    itemRow,
    levelCard,
    noteLines,
    selectField,
    styleField,
    toggleButton,
    volumeFigure,
    windowBody,
} from './craft-enhance-ui.js';

export { CRAFT_ENHANCE_SETTING };

/** The open button's class, for not adding it twice and for the title bar's mobile fold */
export const OPEN_BUTTON_CLASS = 'mwi-craft-enhance-open';

const PANEL_ID = 'craft-enhance';
/** The command palette entry's name */
const COMMAND_NAME = 'Craft & Enhance';
/** The second table's own entry */
const DECOMPOSE_COMMAND_NAME = 'Enhance & Decompose';
/** The two tables */
const VIEWS = [
    ['craft', 'Craft & enhance'],
    ['decompose', 'Enhance & decompose'],
];
const MAX_ROWS = 100;
/** The least time between two redraws for progress or landed volumes, in ms */
const REDRAW_MS = 250;
/** How long nothing may be drawn before a held scroll place is let go */
const HOLD_SETTLE_MS = 2000;
/** Rows whose volume is looked up; the rest are off the first screen */
const VOLUME_ROWS = 40;
/** Why a closed row past them has no volume, and what that means for its hourly figure */
const NOT_LOOKED_UP_NOTE =
    `Traded volume is looked up for the first ${VOLUME_ROWS} rows and for opened ones, so this row's level was not ` +
    'chosen by what the market buys.';

/** What the Profit/h figure is, said on its header */
const HOUR_TITLE =
    'Profit for an hour of crafting and enhancing. What the market buys a day is in the opened row. A losing level ' +
    'shows none.';

/** The two cost limits: the stored field, its label and what a hidden row is called */
const COST_FIELDS = [
    ['maxCost', 'Max cost', 'max-cost'],
    ['minCost', 'Min cost', 'min-cost'],
];

const RETURN_TAB_OWNER = 'craft-enhance';

/** How far a pointer may move between down and up and still be a press, not a drag or a scroll */
const PRESS_SLOP = 8;

/**
 * Presses that are not "outside" the window: other Toolasha windows, menus and popups (the Enhancing Calculator opened
 * from here among them), toasts, the game's tooltips, menus and dialogs (the item dictionary opened from here) and
 * the button that opens this window
 */
const NOT_OUTSIDE = [
    '[data-toolasha-surface]',
    '#toolasha-toasts',
    '.MuiTooltip-popper',
    '.MuiPopover-root',
    '.MuiModal-root',
    '[class*="Modal_modalContainer"]',
    `.${OPEN_BUTTON_CLASS}`,
].join(', ');

const ENHANCING_PANEL = '[class*="EnhancingPanel_enhancingPanel"]';

/**
 * The strip holding the Enhancing page's own tabs, found by role so any game language works.
 * @returns {HTMLElement|null}
 */
function findEnhancingTablist() {
    let node = document.querySelector(ENHANCING_PANEL);
    for (let depth = 0; node && depth < 5; depth++) {
        const tablist = node.querySelector('[role="tablist"]');
        if (tablist) return tablist;
        if (node.matches('[class*="MainPanel_mainPanel"]')) return null;
        node = node.parentElement;
    }
    return null;
}

/** Why the filters that are kept cannot be changed yet */
const FILTERS_UNREAD = 'The saved filters have not been read, so they cannot be changed yet';

/**
 * A typed amount.
 * @param {string} text - What is in the field
 * @returns {{value: number|null, bad: boolean}} Null for an empty field (no limit) and for one that cannot be read
 */
function readAmount(text) {
    const typed = text.trim();
    if (!typed) return { value: null, bad: false };
    const value = parseKMB(typed);
    return Number.isFinite(value) ? { value, bad: false } : { value: null, bad: true };
}

/** The table's figure columns; the volume is not a sort key */
const COLUMNS = [
    { key: 'cost', label: 'Cost' },
    { key: 'sale', label: 'Sells for' },
    { key: 'hour', label: 'Profit/h', title: HOUR_TITLE },
    { key: 'unit', label: 'Profit/item' },
    { key: 'volume', label: 'Sells/day', sort: false },
];

/** The narrow column after Level */
const BUY_COLUMN = {
    label: 'C/B',
    title: 'Whether crafting (C) or buying (B) the +0 item is cheaper. A faded C was not compared.',
};

/** Every order the window offers; the ones that are no column are picked in Filters and drawn beside the name */
const SORTS = [
    ['hour', 'Profit/h'],
    ['unit', 'Profit per item'],
    ['cost', 'Cost'],
    ['sale', 'Sells for'],
    ['craft', 'Craft cost'],
    ['craftXp', 'Crafting XP/h'],
    ['enhanceXp', 'Enhancing XP/h'],
    ['base', 'Profit/h at +0'],
];

/** Why no level can be ticked */
const LEVELS_UNREAD = 'The saved levels have not been read, so none can be ticked yet';

/**
 * @param {Object} row - A ranking row
 * @param {number} level - A level
 * @returns {Object|undefined} The row's figures at it
 */
const sweepEntry = (row, level) => (row.sweep || []).find((entry) => entry.level === level);

/** The hides' list for this table (see craft-enhance-prefs.js) */
const HIDDEN_VIEW = 'craft';

/** The skills whose pages carry the button: the ones that make gear */
const BUTTON_SKILLS = PRODUCTION_SKILLS.filter((skill) =>
    ['/skills/cheesesmithing', '/skills/crafting', '/skills/tailoring'].includes(skill.skillHrid)
);

/** What each owned-drops mode means, for the status line */
const OWNED_NOTES = {
    market: 'Dungeon and labyrinth inputs you hold are valued at what they would sell for after tax; the rest are bought at their buy price.',
    buy: 'Dungeon and labyrinth inputs are valued at their buy price, untaxed (you buy them all; what you hold is ignored); a token-shop item takes the cheaper of that and its token value.',
    sunk: 'Dungeon and labyrinth inputs you hold are counted at 0 (already owned, sunk); the rest are bought at their buy price.',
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
        /** The levels the held rows were rated at; unticking one needs no new run */
        this.ratedLevels = null;
        /** Opened rows, by recipe */
        this.opened = new Set();
        this.showHidden = false;
        this.showFilters = false;
        this.redrawTimer = null;
        /** The place being held after a return from the Marketplace, until the player touches the window */
        this.hold = null;
        this.lastScheduled = -Infinity;
        /** Ticked levels and hidden items */
        this.prefs = createCraftEnhancePrefs({
            onChange: () => {
                if (this.panel?.panel?.querySelector('[data-ce-table]')) this.redraw();
            },
        });
        this.unregisterTabObserver = null;
        /** The Enhancing page's tab strip and the styles it had before this added to it */
        this.styledTablist = null;
        /** The marketplace's way back here, made on first use */
        this.returnTab = null;
        /** The panel's scrolling body, as last drawn */
        this.body = null;
        /** Removes the outside-press listeners */
        this.unwatchPresses = null;
        /** Which table is shown */
        this.view = 'craft';
        this.decompose = new EnhanceDecomposeView({
            ticked: () => this.ticked,
            ready: () => this.prefs.load(),
            redraw: () => this.redraw(),
            redrawStatus: () => this.redrawStatus(),
        });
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
     * A ticked level the rows are not rated at is one too; an unticked one is not.
     * @returns {string}
     */
    currentKey() {
        return craftEnhanceStateKey({ levels: this.levelsNeeded() });
    }

    /** The ticked levels, never empty */
    get ticked() {
        return this.prefs.levels(this.targetLevel);
    }

    /** @returns {number[]} The levels a run has to rate: the held rows' own when they cover the ticked ones */
    levelsNeeded() {
        const ticked = this.ticked;
        return ticked.every((level) => this.ratedLevels?.includes(level)) ? this.ratedLevels : ticked;
    }

    /** Feature-registry entry point */
    initialize() {
        if (this.initialized) return;
        if (!config.getSetting(CRAFT_ENHANCE_SETTING)) return;
        // No market, no sale, no tax: nothing here to rank for an Iron Cow character
        this.hiddenByMode = !craftEnhanceAvailable();
        if (this.hiddenByMode) return;
        this.initialized = true;
        void this.prefs.load();

        // Volumes are cached uncapped and capped as they are drawn, so a new share only needs a redraw
        this.offShareChange = config.onSettingChange?.('profitCalc_liquidityShare', () => this.panel?.render());

        this.panel = createPanel({
            id: PANEL_ID,
            title: 'Craft & Enhance',
            size: { width: 1100, height: 560 },
            refreshMs: 10 * 60_000,
            draw: (body) => this.draw(body),
            header: (slot) => slot.appendChild(this.drawPin()),
        });
        this.unwatchPresses = this.watchOutsidePresses();

        this.unregisterTitleObserver = domObserver.onClass(
            'CraftEnhance-Title',
            'GatheringProductionSkillPanel_title',
            (titleElement) => this.injectOpenButton(titleElement)
        );
        document
            .querySelectorAll('[class*="GatheringProductionSkillPanel_title"]')
            .forEach((titleElement) => this.injectOpenButton(titleElement));

        this.unregisterTabObserver = domObserver.onClass(
            'CraftEnhance-EnhancingTab',
            ['EnhancingPanel_enhancingPanel', 'MuiTabs-flexContainer'],
            () => this.addEnhancingTab()
        );
        this.addEnhancingTab();

        // The button lives only on three skill pages and the Enhancing page; the palette reaches the window from anywhere
        registerCommand({
            name: COMMAND_NAME,
            hint: 'Gear from dungeon drops, token-shop items and labyrinth materials, enhanced and sold',
            run: () => this.open('craft'),
        });
        registerCommand({
            name: DECOMPOSE_COMMAND_NAME,
            hint: 'Gear enhanced and then decomposed: net and XP an hour',
            run: () => this.open('decompose'),
        });
    }

    /** Feature-registry teardown */
    disable() {
        try {
            this.generation++;
            clearTimeout(this.redrawTimer);
            this.hold?.end();
            unregisterCommand(COMMAND_NAME);
            unregisterCommand(DECOMPOSE_COMMAND_NAME);
            this.decompose.clear();
            this.unregisterTitleObserver?.();
            this.unregisterTitleObserver = null;
            this.unregisterTabObserver?.();
            this.unregisterTabObserver = null;
            this.restoreTablist();
            this.offShareChange?.();
            this.offShareChange = null;
            this.unwatchPresses?.();
            this.unwatchPresses = null;
            this.returnTab?.clear();
            document.querySelectorAll(`.${OPEN_BUTTON_CLASS}`).forEach((button) => button.remove());
            this.panel?.destroy();
        } catch (error) {
            console.error('[CraftEnhance] Disable failed part-way:', error);
        } finally {
            this.panel = null;
            this.redrawTimer = null;
            this.lastScheduled = -Infinity;
            this.rows = null;
            this.rowsKey = null;
            this.ratedLevels = null;
            this.computing = false;
            this.error = null;
            this.dungeon = null;
            this.opened.clear();
            this.showHidden = false;
            this.prefs.clear();
            // Nothing measured for one character is another's
            this.volumes.clear();
            this.volumePending.clear();
            clearCraftEnhanceCache();
            this.initialized = false;
        }
    }

    /** @returns {HTMLButtonElement} The title bar's pin */
    drawPin() {
        const pinned = this.prefs.pinned();
        const pin = element('button', '', '📌');
        pin.type = 'button';
        pin.disabled = !this.prefs.canPin();
        pin.style.cssText =
            'background: none; border: 1px solid transparent; border-radius: 4px; cursor: pointer; padding: 0 4px; ' +
            'font-size: 13px; min-height: 26px; min-width: 28px;';
        pin.style.opacity = pinned ? '1' : '0.45';
        if (pinned) pin.style.borderColor = 'currentColor';
        pin.setAttribute('aria-pressed', String(pinned));
        pin.setAttribute('aria-label', 'Keep the window open');
        pin.setAttribute('data-ce-pin', 'true');
        pin.title = pin.disabled
            ? 'The saved pin has not been read yet'
            : pinned
              ? 'Pinned: the window stays open until you close it'
              : 'A press outside closes the window. Press to keep it open.';
        pin.addEventListener('click', (event) => {
            event.stopPropagation();
            if (this.prefs.setPinned(!this.prefs.pinned())) this.panel?.render();
        });
        return pin;
    }

    /**
     * Close the window on a press outside it, unless it is pinned or folded. A press is a pointer that went down and up
     * outside without moving: a drag that began inside, and a touch scroll, close nothing. The press is left alone, so it
     * still does its thing in the game. The press that opened the window began while it was not there, so it is no press.
     *
     * @returns {Function} Stop watching
     */
    watchOutsidePresses() {
        let press = null;
        const closes = () =>
            Boolean(this.panel?.isOpen()) && !this.panel.isMinimized() && this.prefs.canPin() && !this.prefs.pinned();
        const outside = (target) =>
            target instanceof Element && !this.panel.panel.contains(target) && !target.closest(NOT_OUTSIDE);
        const listeners = {
            pointerdown: (event) => {
                press = null;
                if (event.button !== 0 || !closes() || !outside(event.target)) return;
                press = { id: event.pointerId, x: event.clientX, y: event.clientY };
            },
            pointerup: (event) => {
                const from = press;
                press = null;
                if (!from || event.pointerId !== from.id || !closes() || !outside(event.target)) return;
                if (Math.hypot(event.clientX - from.x, event.clientY - from.y) > PRESS_SLOP) return;
                this.panel.hide();
            },
            // The browser took the pointer for a scroll
            pointercancel: () => {
                press = null;
            },
        };
        // Capture: a game handler that stops the event cannot keep the window from hearing it
        for (const [type, listener] of Object.entries(listeners)) document.addEventListener(type, listener, true);
        return () => {
            for (const [type, listener] of Object.entries(listeners)) {
                document.removeEventListener(type, listener, true);
            }
        };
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
        button.title =
            'Gear made from dungeon drops, token-shop items or labyrinth materials, enhanced and sold: ranked by ' +
            'profit and XP';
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
            this.open('craft');
        });
        const controlsRow = titleElement.querySelector(':scope > #mwi-action-controls');
        if (controlsRow) {
            controlsRow.appendChild(button);
            return;
        }
        const skillName = [...titleElement.children].find((child) => child.tagName === 'DIV');
        titleElement.insertBefore(button, skillName || null);
    }

    /**
     * Add a "Craft & Enhance" tab to the Enhancing page's tab strip, beside whatever other features added there.
     */
    addEnhancingTab() {
        const tablist = findEnhancingTablist();
        if (!tablist || tablist.querySelector(`.${OPEN_BUTTON_CLASS}`)) return;
        // One of the game's own tabs, never one a feature added
        const reference = [...tablist.querySelectorAll('[role="tab"]')].find(
            (tab) => !Object.keys(tab.dataset).some((key) => key.startsWith('mwi'))
        );
        if (!reference) return;

        const tab = reference.cloneNode(true);
        tab.classList.add(OPEN_BUTTON_CLASS);
        tab.classList.remove('Mui-selected');
        tab.setAttribute('data-mwi-craft-enhance-tab', 'true');
        tab.setAttribute('aria-selected', 'false');
        tab.setAttribute('tabindex', '-1');
        (tab.querySelector('[class*="TabsComponent_badge"]') || tab).textContent = COMMAND_NAME;
        tab.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.open('craft');
        });
        reference.parentElement.appendChild(tab);

        if (this.styledTablist?.el !== tablist) {
            const { overflowX, flexWrap } = tablist.style;
            this.styledTablist = { el: tablist, overflowX, flexWrap };
        }
        // One more tab must not wrap the game's strip onto a second line
        tablist.style.overflowX = 'auto';
        tablist.style.flexWrap = 'nowrap';
    }

    /** Put back what {@link addEnhancingTab} changed on the strip */
    restoreTablist() {
        if (!this.styledTablist) return;
        const { el, overflowX, flexWrap } = this.styledTablist;
        el.style.overflowX = overflowX;
        el.style.flexWrap = flexWrap;
        this.styledTablist = null;
    }

    /**
     * Show the window, computing the ranking if it is not already known
     * @param {string} [view] - The table to show; the one last shown by default
     */
    open(view = this.view) {
        // Not started: the setting is off, or this character has no market
        if (!this.initialized) return;
        this.view = view;
        const known = this.rows || this.decompose.rows;
        this.panel?.show();
        if (known) void this.retryPrefs();
        // A window that was already open still shows the other table
        const drawn = this.panel?.panel?.querySelector('[data-ce-views]')?.getAttribute('data-ce-views');
        if (drawn && drawn !== view) this.panel.render();
        if (view === 'craft') this.ensureRows();
    }

    /** Read the saved choices again when an earlier read failed, and draw what they bring */
    async retryPrefs() {
        if (
            this.prefs.canHide() &&
            this.prefs.canTick() &&
            this.prefs.canFilter() &&
            this.prefs.canPin() &&
            this.prefs.canMark()
        )
            return;
        const generation = this.generation;
        await this.prefs.load();
        // A character switch meanwhile starts its own run; a level it brings that is not rated yet starts one here
        if (generation === this.generation) this.panel?.render();
    }

    /**
     * The best crafts for one dungeon token, for its tooltip: the window's own rows, filtered to recipes with an input
     * from the token's dungeon. Only finished rows for the current state are used; otherwise the window's normal run
     * is started (or restarted, for stale rows) and the answer is that it is computing.
     *
     * Rated at the Target level setting: `row.target` is that level whatever is ticked in the window, and the window's
     * hides and filters are not read here.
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
                if (this.rows) this.recomputeCraft();
                else this.ensureRows();
            }
            return { status: 'computing', dungeon, targetLevel, ownedMode };
        }

        const estimatedAtTarget = (row) =>
            (row.sweep?.find((entry) => entry.level === targetLevel)?.variants ?? []).some(
                (run) => run.routeInfo?.enhance?.estimatedMaterials?.length > 0
            );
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
                    estimated: (row.estimatedInputs?.length ?? 0) > 0 || (level === 'target' && estimatedAtTarget(row)),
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

    /**
     * Forget the ranking and cost everything again.
     * @param {{keepVolumes?: boolean}} [options] - `keepVolumes` when nothing about the market changed (a level ticked)
     */
    recompute({ keepVolumes = false } = {}) {
        if (this.view === 'decompose') this.recomputeDecompose({ keepVolumes });
        else this.recomputeCraft({ keepVolumes });
    }

    /** Forget the "Enhance & decompose" ranking and cost it again */
    recomputeDecompose({ keepVolumes }) {
        if (!keepVolumes) this.volumes.clear();
        this.decompose.clear();
        this.decompose.ensure();
        this.redraw();
    }

    /** Forget this table's ranking and cost it again; the token tooltip asks for it whichever table is shown */
    recomputeCraft({ keepVolumes = false } = {}) {
        clearCraftEnhanceCache();
        if (!keepVolumes) this.volumes.clear();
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
        this.computing = true;
        this.error = null;
        this.progress = { done: 0, total: 0 };
        this.redraw();

        try {
            // The ticked levels decide what is rated, so they are read first (at once when they already were)
            await this.prefs.load();
            if (!isCurrent()) return;
            this.ratedLevels = [...this.ticked];
            this.rowsKey = this.currentKey();
            const rows = await rankCraftEnhance({
                targetLevel: this.targetLevel,
                levels: this.ratedLevels,
                ownedMode: this.ownedMode,
                isCurrent,
                onProgress: (done, total, partial) => {
                    if (!isCurrent()) return;
                    this.progress = { done, total };
                    this.rows = partial;
                    if (this.view !== 'craft') return;
                    this.redrawStatus();
                    this.scheduleRedraw();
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
                this.redraw();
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
        this.recomputeCraft();
        this.panel?.render();
    }

    /**
     * @param {HTMLElement} body - The panel's body
     */
    draw(body) {
        this.body = body;
        if (this.view === 'decompose') this.decompose.ensure();
        else this.refreshCraft();

        const root = windowBody();
        root.append(this.drawTabs(), this.drawControls(), this.drawFilters(), this.drawStatus(), this.drawTable());
        body.appendChild(root);
        // After the render has put its own scroll place back
        if (this.hold) queueMicrotask(() => this.hold?.apply());
    }

    /** Start the ranking the first table is missing, or the one that replaces a stale one */
    refreshCraft() {
        // The target or the owned-drops mode was changed somewhere else (the settings panel), or the market data
        // has refreshed since: the rows held are for the old one
        // (started on a microtask: both paths render the panel, and a render inside a draw would paint twice)
        if (this.rows && !this.computing && this.rowsKey !== this.currentKey()) {
            queueMicrotask(() => this.recomputeCraft());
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
    }

    /** @returns {HTMLElement} The two tables to pick from */
    drawTabs() {
        const bar = element('div', 'mwi-ce-bar');
        bar.setAttribute('data-ce-views', this.view);
        for (const [view, label] of VIEWS) {
            const tab = controlButton(label, () => this.open(view), this.view === view);
            tab.setAttribute('aria-pressed', String(this.view === view));
            tab.setAttribute('data-ce-view', view);
            tab.setAttribute('data-panel-control', `craft-enhance-view-${view}`);
            bar.appendChild(tab);
        }
        return bar;
    }

    /** Redraw the status line alone, for progress that changes nothing else */
    redrawStatus() {
        this.panel?.panel?.querySelector('[data-ce-status]')?.replaceWith(this.drawStatus());
    }

    /**
     * Redraw what the ranking, a volume or a filter changes, and leave the rest alone: the search box being typed in
     * (an input method composing Chinese loses its text with the box) and any list that is open.
     */
    redraw() {
        const root = this.panel?.panel;
        if (!root?.querySelector('[data-ce-table]')) {
            this.panel?.render();
            return;
        }
        const active = document.activeElement;
        const replace = (selector, draw) => {
            const old = root.querySelector(selector);
            const next = draw();
            // The keyboard stays on the row, header or level it was on
            const focus = old.contains(active) ? active.getAttribute('data-ce-focus') : null;
            old.replaceWith(next);
            if (!focus) return;
            const again = [...next.querySelectorAll('[data-ce-focus]')].find(
                (control) => control.getAttribute('data-ce-focus') === focus
            );
            again?.focus({ preventScroll: true });
        };
        // In the title bar, which only a whole render redraws: the saved pin arrives after the first one
        root.querySelector('[data-ce-pin]')?.replaceWith(this.drawPin());
        replace('[data-ce-levels]', () => this.drawLevels());
        // Kept, like the search box: it may be open
        root.querySelector('[data-ce-add-level]').disabled = !this.prefs.canTick();
        replace('[data-ce-table]', () => this.drawTable());
        replace('[data-ce-status]', () => this.drawStatus());
        replace('[data-ce-filters-toggle]', () => this.drawFiltersToggle());
        // A list being picked from closes when it is rebuilt, and a field being typed in would lose its caret: what
        // they are in stays, and only the line about the cost limits is brought up to date
        const inUse =
            ['SELECT', 'INPUT'].includes(active?.tagName) && root.querySelector('[data-ce-filters]').contains(active);
        if (!inUse) replace('[data-ce-filters]', () => this.drawFilters());
        else {
            const error = root.querySelector('[data-ce-cost-error]');
            if (error) error.textContent = this.costLimits().error;
        }
        this.hold?.apply();
    }

    /** @returns {HTMLElement} What the window is doing, and how its table reads */
    drawStatus() {
        const status = element('div', 'mwi-ce-note');
        status.setAttribute('data-ce-status', 'true');
        const run = this.view === 'decompose' ? this.decompose : this;
        if (run.computing) {
            const { done, total } = run.progress;
            const what = run === this ? 'recipes' : 'items';
            status.textContent = total ? `Costing ${what}… ${done}/${total}` : `Costing ${what}…`;
        } else if (run.error) {
            status.textContent = `The ranking could not be computed: ${run.error.message}`;
            status.style.color = BAD;
        } else if (run !== this) {
            status.textContent = run.legend();
        } else {
            const label = SORTS.find(([key]) => key === this.sort)?.[1];
            status.textContent =
                'Each row is the ticked level, or +0, that earns most from what the market buys; tap it for the rest. ' +
                `Profit/h is for an hour of work. Sorted by ${label} as shown; rows can move while the traded ` +
                'volumes are looked up. "—": a price is missing, or a losing level has no hourly figure. ' +
                '"*": see why in the row.';
        }
        return status;
    }

    /** @returns {HTMLElement} The levels that can be ticked */
    drawLevels() {
        const levels = element('div', 'mwi-ce-bar');
        levels.setAttribute('data-ce-levels', 'true');
        const target = this.targetLevel;
        const ticked = this.ticked;
        const label = element('span', '', 'Levels:');
        label.style.color = MUTED;
        levels.appendChild(label);
        for (const level of [...new Set([...LEVEL_CHOICES, target, ...ticked])].sort((a, b) => a - b)) {
            const chip = toggleButton(`+${level}`, ticked.includes(level), () => this.toggleLevel(level));
            chip.disabled = !this.prefs.canTick();
            chip.setAttribute('data-ce-level', String(level));
            chip.setAttribute('data-ce-focus', `level:${level}`);
            chip.setAttribute('data-panel-control', `craft-enhance-level-${level}`);
            if (chip.disabled) chip.title = LEVELS_UNREAD;
            else if (ticked.length === 1 && ticked[0] === level) chip.title = 'One level has to stay ticked';
            levels.appendChild(chip);
        }
        return levels;
    }

    /**
     * Tick or untick a level, and cost again when the rows were not rated at it.
     * @param {number} level - The level
     */
    toggleLevel(level) {
        if (!this.prefs.toggleLevel(level, this.targetLevel)) return;
        const { decompose } = this;
        const covered =
            this.view === 'decompose'
                ? decompose.rows && !decompose.computing && decompose.key === decompose.currentKey()
                : this.rows && !this.computing && this.rowsKey === this.currentKey();
        if (covered) this.redraw();
        else this.recompute({ keepVolumes: true });
    }

    /** @returns {HTMLElement} Ticks any other level; its tick then stands with the others and comes off there */
    drawAddLevel() {
        const others = Array.from({ length: MAX_LEVEL }, (_, index) => index + 1).filter(
            (level) => !LEVEL_CHOICES.includes(level)
        );
        const add = selectField(
            [['', '+ level'], ...others.map((level) => [String(level), `+${level}`])],
            '',
            'Tick another level',
            (value) => {
                add.value = '';
                const level = Number(value);
                if (level && !this.ticked.includes(level)) this.toggleLevel(level);
            }
        );
        add.disabled = !this.prefs.canTick();
        add.title = 'Tick another level, from +1 to +20';
        add.setAttribute('data-ce-add-level', 'true');
        add.setAttribute('data-panel-control', 'craft-enhance-add-level');
        return add;
    }

    /**
     * @returns {HTMLElement}
     */
    drawControls() {
        const controls = element('div', 'mwi-ce-bar');
        controls.append(this.drawLevels(), this.drawAddLevel());

        const skill = selectField(
            [['', 'All skills'], ...BUTTON_SKILLS.map((entry) => [entry.skillHrid, entry.label])],
            this.skillHrid || '',
            'Skill',
            (value) => {
                this.skillHrid = value || null;
                this.redraw();
            }
        );
        skill.setAttribute('data-ce-skill', 'true');
        controls.appendChild(skill);

        const search = styleField(document.createElement('input'));
        search.type = 'text';
        search.placeholder = 'Filter items…';
        search.setAttribute('aria-label', 'Filter items');
        search.value = this.query;
        search.setAttribute('data-ce-search', 'true');
        search.setAttribute('data-panel-control', 'craft-enhance-search');
        search.style.flex = '1 1 120px';
        search.style.minWidth = '100px';
        search.addEventListener('input', () => {
            this.query = search.value;
            this.redraw();
        });
        controls.appendChild(search);

        controls.appendChild(this.drawFiltersToggle());
        return controls;
    }

    /** @returns {HTMLButtonElement} The button that opens Filters, saying how many are on */
    drawFiltersToggle() {
        const on = this.filtersOn();
        const filters = controlButton(
            `Filters${on ? ` (${on} on)` : ''} ${this.showFilters ? '▴' : '▾'}`,
            () => {
                this.showFilters = !this.showFilters;
                this.panel?.render();
            },
            on > 0
        );
        filters.setAttribute('data-ce-filters-toggle', String(on));
        filters.setAttribute('data-panel-control', 'craft-enhance-filters');
        filters.setAttribute('aria-expanded', String(this.showFilters));
        filters.setAttribute('data-ce-focus', 'filters');
        return filters;
    }

    /**
     * The cost limits in force, and what has to be said about what is typed.
     * @returns {{max: number|null, min: number|null, error: string}}
     */
    costLimits() {
        const typed = this.prefs.filters();
        const max = readAmount(typed.maxCost);
        const min = readAmount(typed.minCost);
        const unread = [max.bad && 'Max cost', min.bad && 'Min cost'].filter(Boolean);
        if (unread.length) {
            return {
                max: max.value,
                min: min.value,
                error: `${unread.join(' and ')}: not an amount, so not applied. Try 100m, 1.5b or 250k.`,
            };
        }
        if (max.value !== null && min.value !== null && min.value > max.value) {
            return { max: null, min: null, error: 'Min cost is above max cost, so neither is applied.' };
        }
        return { max: max.value, min: min.value, error: '' };
    }

    /** @returns {number} How many of the choices inside Filters are changing what the table shows */
    filtersOn() {
        // The other choices are about crafting from dungeon drops, so they do not reach this table and are not offered
        if (this.view === 'decompose') return this.decompose.profitableOnly ? 1 : 0;
        const { max, min } = this.costLimits();
        return [
            this.dungeon,
            this.ownedMode !== OWNED_MODES.MARKET,
            this.profitableOnly,
            this.craftableOnly,
            max !== null || min !== null,
            !this.prefs.filters().refined,
        ].filter(Boolean).length;
    }

    /**
     * What the Filters button holds. Always in the window, empty while it is closed, so a redraw finds its place.
     * @returns {HTMLElement}
     */
    drawFilters() {
        const box = element('div', this.showFilters ? 'mwi-ce-card' : '');
        box.setAttribute('data-ce-filters', String(this.showFilters));
        if (!this.showFilters) return box;
        box.style.cssText = 'display: flex; flex-direction: column; gap: 6px;';
        if (this.view === 'decompose') {
            box.append(...this.drawDecomposeFilters());
            return box;
        }
        const render = () => this.panel?.render();
        const caption = (text) => {
            const span = element('span', '', text);
            span.style.color = MUTED;
            return span;
        };

        const picks = element('div', 'mwi-ce-bar');
        const dungeons = new Set((this.rows || []).flatMap((row) => row.dungeons || []));
        // Keep the choice listed while the rows that name it are still being costed
        if (this.dungeon) dungeons.add(this.dungeon);
        const dungeon = selectField(
            [['', 'All dungeons'], ...[...dungeons].sort().map((name) => [name, name])],
            this.dungeon || '',
            'Where an input comes from: a dungeon (a drop, or its token shop) or the labyrinth shop',
            (value) => {
                this.dungeon = value || null;
                render();
            }
        );
        dungeon.setAttribute('data-ce-dungeon', 'true');
        const profitable = toggleButton('Profitable only', this.profitableOnly, () => {
            this.profitableOnly = !this.profitableOnly;
            render();
        });
        profitable.setAttribute('data-ce-profitable', 'true');
        profitable.title = 'Hide rows that lose money, or that have a price missing at every ticked level';
        const craftable = toggleButton('Craftable now', this.craftableOnly, () => {
            this.craftableOnly = !this.craftableOnly;
            render();
        });
        craftable.setAttribute('data-ce-craftable', 'true');
        const showRefined = this.prefs.filters().refined;
        const refined = toggleButton('Refined items', showRefined, () => {
            if (this.prefs.setFilters({ refined: !showRefined })) render();
        });
        refined.setAttribute('data-ce-refined', 'true');
        refined.disabled = !this.prefs.canFilter();
        refined.title = refined.disabled ? FILTERS_UNREAD : 'Show rows made by refining another item';
        picks.append(dungeon, profitable, craftable, refined);

        const owned = element('div', 'mwi-ce-bar');
        owned.appendChild(caption('Owned drops:'));
        for (const [mode, text] of [
            [OWNED_MODES.MARKET, 'Sale value'],
            [OWNED_MODES.BUY, 'Buy price'],
            [OWNED_MODES.SUNK, 'Sunk (0)'],
        ]) {
            const button = toggleButton(text, this.ownedMode === mode, () =>
                this.changeSetting(OWNED_MODE_SETTING, mode)
            );
            button.setAttribute('data-ce-owned', mode);
            owned.appendChild(button);
        }

        const order = element('div', 'mwi-ce-bar');
        const sort = selectField(SORTS, this.sort, 'Sort by', (value) => {
            this.sort = value;
            this.descending = true;
            render();
        });
        sort.setAttribute('data-ce-sort-by', 'true');
        const recompute = controlButton('Recompute', () => this.recompute());
        recompute.setAttribute('data-ce-recompute', 'true');
        recompute.title = 'Throw the ranking away and cost everything again';
        order.append(caption('Sort by:'), sort, recompute);

        for (const button of [profitable, craftable, refined, ...owned.querySelectorAll('button'), recompute]) {
            button.setAttribute('data-ce-focus', `filter:${button.textContent.replace('✓ ', '')}`);
            button.setAttribute('data-panel-control', button.getAttribute('data-ce-focus'));
        }
        box.append(
            picks,
            ...this.drawCostFields(),
            owned,
            element('div', 'mwi-ce-note', OWNED_NOTES[this.ownedMode]),
            order,
            element('div', 'mwi-ce-note', 'Enhancing uses your own detected bench and counts its drinks.')
        );
        return box;
    }

    /** @returns {HTMLElement[]} The two cost limits and the line about what is typed in them */
    drawCostFields() {
        const bar = element('div', 'mwi-ce-bar');
        const typed = this.prefs.filters();
        for (const [field, label, name] of COST_FIELDS) {
            const caption = element('label', '', `${label}: `);
            caption.style.color = MUTED;
            const input = styleField(document.createElement('input'));
            input.type = 'text';
            input.placeholder = 'no limit';
            input.value = typed[field];
            input.style.width = '100px';
            input.disabled = !this.prefs.canFilter();
            input.title = input.disabled
                ? FILTERS_UNREAD
                : 'The Cost column: crafting plus enhancing one item. A row shows its best ticked level inside the ' +
                  'limits, and is hidden when none is. A row whose cost is not known stays.';
            input.setAttribute('data-ce-cost-limit', name);
            input.setAttribute('data-panel-control', `craft-enhance-${name}`);
            input.addEventListener('input', () => {
                if (this.prefs.setFilters({ [field]: input.value })) this.redraw();
            });
            caption.appendChild(input);
            bar.appendChild(caption);
        }
        const error = element('div', 'mwi-ce-note', this.costLimits().error);
        error.setAttribute('data-ce-cost-error', 'true');
        error.style.color = BAD;
        return [bar, error];
    }

    /**
     * @param {Object|null|undefined} entry - A level's figures
     * @returns {'over'|'under'|null} Which cost limit it breaks; null inside them, or when its cost is not known
     */
    costLimitBroken(entry) {
        const { max, min } = this.costLimits();
        const cost = costOf(entry);
        if (cost === null) return null;
        if (max !== null && cost > max) return 'over';
        return min !== null && cost < min ? 'under' : null;
    }

    /**
     * Take out the rows outside the cost limits, counting them. A row whose cost is not known stays.
     * @param {Array<Object>} rows - Rows from {@link rankedRow}
     * @returns {{kept: Array<Object>, hidden: Array<Object>, said: string}} `said` counts what each limit hides
     */
    withinCostLimits(rows) {
        const kept = [];
        const hidden = [];
        let over = 0;
        let under = 0;
        for (const row of rows) {
            const broken = this.costLimitBroken(row.target);
            (broken ? hidden : kept).push(row);
            if (broken === 'over') over++;
            else if (broken === 'under') under++;
        }
        const said = [over && `${over} over your max cost`, under && `${under} under your min cost`]
            .filter(Boolean)
            .join(', ');
        return { kept, hidden, said };
    }

    /**
     * @param {string} said - What the cost limits hide
     * @returns {HTMLElement} That, with a way to clear them
     */
    drawCostHidden(said) {
        const line = element('div', 'mwi-ce-bar');
        line.setAttribute('data-ce-cost-hidden', 'true');
        const text = element('span', '', said);
        text.style.color = MUTED;
        const clear = controlButton('Clear cost limits', () => {
            // The whole panel, so a field that still has the keyboard is emptied too
            if (this.prefs.setFilters({ maxCost: '', minCost: '' })) this.panel?.render();
        });
        clear.setAttribute('data-ce-cost-clear', 'true');
        clear.setAttribute('data-ce-focus', 'cost-clear');
        line.append(text, clear);
        return line;
    }

    /**
     * @param {number} count - Rows the Refined items filter takes out
     * @returns {HTMLElement} That many, with a way to show them
     */
    drawRefinedHidden(count) {
        const line = element('div', 'mwi-ce-bar');
        line.setAttribute('data-ce-refined-hidden', String(count));
        const text = element('span', '', `${count} refined ${count === 1 ? 'item' : 'items'} hidden`);
        text.style.color = MUTED;
        const show = controlButton('Show refined items', () => {
            if (this.prefs.setFilters({ refined: true })) this.panel?.render();
        });
        show.setAttribute('data-ce-refined-show', 'true');
        show.setAttribute('data-ce-focus', 'refined-show');
        line.append(text, show);
        return line;
    }

    /** @returns {HTMLElement[]} The filters of the "Enhance & decompose" table */
    drawDecomposeFilters() {
        const view = this.decompose;
        const bar = element('div', 'mwi-ce-bar');
        const profitable = toggleButton('Profitable only', view.profitableOnly, () => {
            view.profitableOnly = !view.profitableOnly;
            this.panel?.render();
        });
        profitable.setAttribute('data-ce-profitable', 'true');
        const sort = selectField(DECOMPOSE_ORDERS, view.sort, 'Sort by', (value) => {
            view.sort = value;
            view.descending = startsDescending(value);
            this.panel?.render();
        });
        sort.setAttribute('data-ce-sort-by', 'true');
        const recompute = controlButton('Recompute', () => this.recompute());
        recompute.setAttribute('data-ce-recompute', 'true');
        for (const [button, name] of [
            [profitable, 'filter:Profitable only'],
            [recompute, 'filter:Recompute'],
        ]) {
            button.setAttribute('data-ce-focus', name);
            button.setAttribute('data-panel-control', name);
        }
        bar.append(profitable, sort, recompute);
        return [
            bar,
            element(
                'div',
                'mwi-ce-note',
                'Uses your own detected enhancing bench and your alchemy gear and drinks, with the best catalyst.'
            ),
        ];
    }

    /**
     * Redraw soon, once for everything that lands meanwhile: volumes come in one by one, hundreds for a full table, and
     * a redraw each would hold the page for seconds. On a timer, so it never shares a turn with a slice of the ranking.
     */
    scheduleRedraw() {
        if (this.redrawTimer) return;
        const wait = Math.max(0, this.lastScheduled + REDRAW_MS - performance.now());
        this.redrawTimer = setTimeout(() => {
            this.redrawTimer = null;
            if (this.panel) this.redraw();
            this.lastScheduled = performance.now();
        }, wait);
    }

    /**
     * Ask for the volume of the rows on screen, once each, and redraw as they land.
     * @param {Array<Object>} visible - The rows being drawn
     */
    requestVolumes(visible) {
        const ticked = this.ticked;
        visible.forEach((row, index) => {
            // A marked row too: its level is only the marked one once its volumes are known
            const open = this.opened.has(row.actionHrid) || this.hasMarks('craft', row.actionHrid);
            if (!open && index >= VOLUME_ROWS) return;
            // +0 may be the better sale; a closed row whose +0 has no figure has nothing to compare
            // A +0 that looks cheaper to buy is only called so once it is known to trade, so it is looked up too
            const cheaper = row.baseQuote?.price > 0 && row.baseQuote.price < row.base?.craftCostPerUnit;
            const levels = open || cheaper || sweepEntry(row, 0)?.status === 'ok' ? [0, ...ticked] : ticked;
            for (const level of levels) this.requestVolume(row.itemHrid, level);
        });
    }

    /**
     * @param {string} itemHrid - The item
     * @param {number} level - Enhancement level
     */
    requestVolume(itemHrid, level) {
        const key = `${itemHrid}:${level}`;
        if (this.volumes.has(key) || this.volumePending.has(key)) return;
        const token = {};
        this.volumePending.set(key, token);
        this.loadVolume(key, itemHrid, level, token, this.generation);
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
            this.scheduleRedraw();
        } catch (error) {
            console.error('[CraftEnhance] Reading volume failed:', error);
        } finally {
            if (this.volumePending.get(key) === token) this.volumePending.delete(key);
        }
    }

    /**
     * The row as the window ranks and filters it: `target` is the level it shows with the figures it shows, so the order
     * and Profitable only never disagree with the screen. With nothing to show it is the lowest ticked level, which says
     * why, and the row goes last. `profitPerHour` is the hour of work (none for a loss); `base` is the same at +0.
     * @param {Object} row - A ranking row
     * @param {number[]} ticked - The ticked levels
     * @returns {Object}
     */
    rankedRow(row, ticked) {
        const volumeOf = (level) => this.volumes.get(`${row.itemHrid}:${level}`);
        const { best } = this.shownLevel(row, ticked, volumeOf);
        const plain = bestLevelByVolume(row.sweep || [], [0], volumeOf).best;
        // The level is chosen by what the market buys; the hour shown and sorted on is the hour of work
        const worked = (entry, perHour = entry.profitPerHour) => ({ ...entry, profitPerHour: hourOfWork(perHour) });
        return {
            ...row,
            target: best
                ? worked({ ...best.entry, level: best.level }, best.cap.uncappedPerHour)
                : worked(
                      sweepEntry(
                          row,
                          ticked.find((level) => sweepEntry(row, level))
                      ) ?? row.target
                  ),
            base: plain ? worked(row.base, plain.cap.uncappedPerHour) : row.base && worked(row.base),
        };
    }

    /**
     * The level a row shows, each rated by what the market buys of it: the best ticked one, or +0 when selling the item
     * unenhanced earns more. +0 is far quicker to make, so it is never chosen without a measured volume to hold it to:
     * it would outrank everything.
     *
     * When that level is outside the cost limits, the best ticked one inside them takes its place, by the same rule. With
     * none inside, the row keeps the level it had, and the limits hide it: +0 alone never keeps a row.
     * @param {Object} row - A ranking row
     * @param {number[]} ticked - The ticked levels
     * @param {(level: number) => Object|undefined} volumeOf - The measured volumes
     * @returns {{best: Object|null, entries: Array<Object>, plain: Object|null, passed: Object|null}} From
     *   bestLevelByVolume; `entries` are the ticked levels', `plain` is +0 when its volume is known, `passed` the better
     *   level that the cost limits ruled out
     */
    shownLevel(row, ticked, volumeOf) {
        const { best: bestTicked, entries } = bestLevelByVolume(row.sweep || [], ticked, volumeOf);
        const plain = volumeOf(0)?.known === true ? bestLevelByVolume(row.sweep || [], [0], volumeOf).best : null;
        const orPlain = (choice, other) => (other && !(choice?.profitPerHour >= other.profitPerHour) ? other : choice);
        const best = orPlain(bestTicked, plain);
        if (!best || !this.costLimitBroken(best.entry)) return { best, entries, plain, passed: null };

        let inside = null;
        for (const item of entries) {
            if (!Number.isFinite(item.profitPerHour) || this.costLimitBroken(item.entry)) continue;
            if (!inside || item.profitPerHour > inside.profitPerHour) inside = item;
        }
        if (!inside) return { best, entries, plain, passed: null };
        const plainInside = plain && !this.costLimitBroken(plain.entry) ? plain : null;
        return { best: orPlain(inside, plainInside), entries, plain, passed: best };
    }

    /**
     * @param {Object|null} passed - From {@link shownLevel}
     * @returns {string} That a better level is outside the cost limits, or ''
     */
    passedNote(passed) {
        if (!passed) return '';
        const limit = this.costLimitBroken(passed.entry) === 'over' ? 'over your max cost' : 'under your min cost';
        return `+${passed.level} is better for what the market buys, but is ${limit}.`;
    }

    /**
     * @returns {HTMLElement}
     */
    drawTable() {
        const wrap = element('div');
        wrap.setAttribute('data-ce-table', 'true');
        if (this.view === 'decompose') {
            this.drawDecomposeTable(wrap);
            return wrap;
        }

        const ticked = this.ticked;
        const hidden = new Set(this.prefs.hiddenItems(HIDDEN_VIEW));
        const matching = arrangeCraftEnhanceRows(
            (this.rows || []).filter((row) => !hidden.has(row.itemHrid)).map((row) => this.rankedRow(row, ticked)),
            {
                sort: this.sort,
                descending: this.descending,
                profitableOnly: this.profitableOnly,
                craftableOnly: this.craftableOnly,
                skillHrid: this.skillHrid,
                dungeon: this.dungeon,
                query: this.query,
            }
        );
        const showRefined = this.prefs.filters().refined;
        const offered = showRefined ? matching : matching.filter((row) => !row.refined);
        const refinedOut = matching.length - offered.length;
        if (refinedOut) wrap.appendChild(this.drawRefinedHidden(refinedOut));
        const { kept: arranged, hidden: outside, said } = this.withinCostLimits(offered);
        if (said) wrap.appendChild(this.drawCostHidden(said));
        // Their volume can move them to another level, and so to another cost: looked up as if they were shown
        if (!this.computing) this.requestVolumes(outside);

        if (!arranged.length && !said && !refinedOut) {
            const empty = element('div');
            empty.style.cssText = `color: ${MUTED}; padding: 16px; text-align: center;`;
            empty.textContent = this.computing
                ? 'Costing recipes…'
                : this.rows?.length
                  ? 'No recipes match'
                  : 'No recipe of yours takes a dungeon or labyrinth input and makes gear that can be enhanced';
            wrap.appendChild(empty);
        } else if (arranged.length) {
            const shown = arranged.slice(0, MAX_ROWS);
            if (!this.computing) this.requestVolumes(shown);
            const order = {
                sort: this.sort,
                descending: this.descending,
                onSort: (key) => {
                    if (this.sort === key) this.descending = !this.descending;
                    else {
                        this.sort = key;
                        this.descending = true;
                    }
                    this.redraw();
                },
            };
            wrap.appendChild(headerLine(COLUMNS, order, BUY_COLUMN));
            shown.forEach((row, index) => wrap.appendChild(this.drawRow(row, index, ticked)));
            if (arranged.length > MAX_ROWS) {
                wrap.appendChild(
                    element('div', 'mwi-ce-note', `Showing top ${MAX_ROWS} of ${arranged.length} recipes`)
                );
            }
        }

        if (hidden.size > 0) wrap.appendChild(this.drawHidden([...hidden], HIDDEN_VIEW, this.rows));
        this.drawClearMarks(wrap);
        return wrap;
    }

    /**
     * @param {HTMLElement} wrap - Where the "Enhance & decompose" table goes
     */
    drawDecomposeTable(wrap) {
        const view = this.decompose;
        const hidden = new Set(this.prefs.hiddenItems(DECOMPOSE_HIDDEN_VIEW));
        const volumeOf = (itemHrid) => this.volumes.get(`${itemHrid}:0`);
        const arranged = view.arranged({ skillHrid: this.skillHrid, query: this.query, hidden, volumeOf });
        if (!arranged.length) {
            const empty = element(
                'div',
                'mwi-ce-note',
                view.computing ? 'Costing items…' : view.rows?.length ? 'No items match' : 'No items to show'
            );
            empty.style.cssText = 'padding: 16px; text-align: center;';
            wrap.appendChild(empty);
        } else {
            wrap.appendChild(
                headerLine(view.columns(), {
                    sort: view.sort,
                    descending: view.descending,
                    onSort: (key) => {
                        view.descending = view.sort === key ? !view.descending : startsDescending(key);
                        view.sort = key;
                        this.redraw();
                    },
                })
            );
            let below = false;
            arranged.slice(0, MAX_ROWS).forEach((row, index) => {
                const { itemHrid } = row;
                const open = this.opened.has(itemHrid);
                const asked = open || index < VOLUME_ROWS || this.hasMarks('decompose', itemHrid);
                // The +0 piece, whatever level it goes to, and what it is made of when it can be made
                if (asked) {
                    for (const hrid of [itemHrid, ...(row.craftBuys ?? []).map((buy) => buy.itemHrid)]) {
                        this.requestVolume(hrid, 0);
                    }
                }
                if (!below && view.placedLast(row, volumeOf)) {
                    below = true;
                    const line = element('div', 'mwi-ce-note', SCARCE_NOTE);
                    line.setAttribute('data-ce-scarce', 'true');
                    line.style.padding = '10px 0 4px';
                    wrap.appendChild(line);
                }
                wrap.appendChild(
                    view.drawRow(row, {
                        volumeOf,
                        flagFor: (level) => this.flagFor('decompose', itemHrid, level),
                        asked,
                        open,
                        onToggle: () => {
                            if (open) this.opened.delete(itemHrid);
                            else this.opened.add(itemHrid);
                            this.redraw();
                        },
                        onHide: this.prefs.canHide()
                            ? () => {
                                  this.prefs.setHidden(DECOMPOSE_HIDDEN_VIEW, [itemHrid], true);
                                  this.redraw();
                              }
                            : null,
                    })
                );
            });
            if (arranged.length > MAX_ROWS) {
                wrap.appendChild(element('div', 'mwi-ce-note', `Showing top ${MAX_ROWS} of ${arranged.length} items`));
            }
        }
        if (hidden.size > 0) wrap.appendChild(this.drawHidden([...hidden], DECOMPOSE_HIDDEN_VIEW, view.rows));
        this.drawClearMarks(wrap);
    }

    /**
     * @param {string} view - The table
     * @param {string} id - The row
     * @returns {boolean} Whether any level of the row is marked
     */
    hasMarks(view, id) {
        return this.prefs.marks().some((key) => key.startsWith(`${view}|${id}|`));
    }

    /**
     * A row's highlight. It belongs to the level the row shows: at another level the row is not lit.
     * @param {string} view - The table
     * @param {string} id - The row
     * @param {number} level - The level it shows
     * @returns {{on: boolean, onPress: Function|null}}
     */
    flagFor(view, id, level) {
        const key = `${view}|${id}|${level}`;
        const on = this.prefs.marks().includes(key);
        return {
            on,
            onPress: this.prefs.canMark()
                ? () => {
                      this.prefs.setMark(key, !on);
                      this.redraw();
                  }
                : null,
        };
    }

    /**
     * "Clear marks (N)" at the foot of a table, on a line of its own, while anything is marked. N is every mark kept.
     * @param {HTMLElement} wrap - The table, already drawn
     */
    drawClearMarks(wrap) {
        const count = this.prefs.marks().length;
        if (!count) return;
        const line = element('div', 'mwi-ce-bar');
        line.style.cssText = 'justify-content: flex-end; margin-top: 14px; padding-bottom: 4px;';
        const clear = controlButton(`Clear marks (${count})`, () => {
            this.prefs.clearMarks();
            this.redraw();
        });
        const away = count - wrap.querySelectorAll('.mwi-ce-lit').length;
        clear.title =
            away > 0
                ? `Unmarks every row. ${away} of the ${count} ${away === 1 ? 'is' : 'are'} not lit here: hidden, ` +
                  'filtered out, at another level or in the other table.'
                : 'Unmarks every row';
        clear.setAttribute('data-ce-marks-clear', String(count));
        clear.setAttribute('data-ce-focus', 'marks-clear');
        line.appendChild(clear);
        wrap.appendChild(line);
    }

    /**
     * @param {string[]} hidden - The hidden items
     * @param {string} view - Which table's list it is
     * @param {Array<Object>|null} rows - That table's rows, for the names
     * @returns {HTMLElement}
     */
    drawHidden(hidden, view, rows) {
        const names = new Map((rows || []).map((row) => [row.itemHrid, row.itemName]));
        return hiddenFoot({
            items: hidden.map((itemHrid) => ({
                itemHrid,
                itemName: names.get(itemHrid) ?? itemHrid.split('/').pop().replace(/_/g, ' '),
            })),
            open: this.showHidden,
            onToggle: () => {
                this.showHidden = !this.showHidden;
                this.redraw();
            },
            onShow: (itemHrids) => {
                this.prefs.setHidden(view, itemHrids, false);
                this.redraw();
            },
        });
    }

    /**
     * @param {Object} row - A row from {@link rankedRow}
     * @param {number} index - Position
     * @param {number[]} ticked - The ticked levels
     * @returns {HTMLElement}
     */
    drawRow(row, index, ticked) {
        const open = this.opened.has(row.actionHrid);
        const volumeOf = (level) => this.volumes.get(`${row.itemHrid}:${level}`);
        // Held to what the market trades at each level: the run, and the level, that earn most then
        const { best, entries, plain, passed } = this.shownLevel(row, ticked, volumeOf);
        const ranked = row.target;
        const level = best?.level ?? ranked.level;
        const shown = best?.entry ?? ranked;
        const cap = best?.cap ?? null;
        const hourly = best ? hourOfWork(cap.uncappedPerHour) : null;
        // Another level earns more in an hour of work: this one is shown for what the market buys
        const outworked =
            hourly !== null &&
            [...entries, ...(plain ? [plain] : [])].some((item) => hourOfWork(item.cap.uncappedPerHour) > hourly);
        const volume = volumeOf(level);
        // Fewer a day are bought than one hour of this work makes: the hour is real work, not money to be had
        const scarce =
            hourly !== null &&
            shown.profitPerUnit > 0 &&
            volume?.known === true &&
            absorbablePerHour(volume) * 24 < shown.unitsPerHour;
        const marketBuysNone = volume?.known === true && !(volume.unitsPerDay > 0);
        const asked = open || index < VOLUME_ROWS;

        const marks = figureMarks(row, shown);
        const cost = costOf(shown);
        const missing = [
            reasonText(shown),
            !best && sweepEntry(row, 0)?.status === 'ok'
                ? 'It can be sold at +0, but not at a rate that is known: open the row.'
                : '',
        ]
            .filter(Boolean)
            .join('\n');
        const why = [
            best && hourly === null ? 'Loses on every item: see Profit/item.' : '',
            scarce ? `An hour of work. ${marketLine(shown, volume)}` : '',
            outworked && !marketBuysNone ? 'Best for what the market buys.' : '',
            hourly !== null && volume && !volume.known ? 'The market limit is not known.' : '',
            !volume && !asked ? NOT_LOOKED_UP_NOTE : '',
            hourly !== null && marks.profit ? 'Rests on an estimated, partial or sunk figure: open the row.' : '',
        ]
            .filter(Boolean)
            .join('\n');
        // What the market buys can switch the run shown to another one
        const switched = Boolean(cap) && sweepEntry(row, level)?.profitPerUnit !== shown.profitPerUnit;
        const unitFigure = goldFigure('unit', best ? shown.profitPerUnit : null, {
            signed: true,
            marked: marks.profit || switched,
            why: best
                ? marks.profit || switched
                    ? 'Rests on an estimated, partial or sunk figure, or a route chosen for the market: open the row.'
                    : ''
                : missing,
        });
        // A sale price a higher level undercuts marks what rests on it (the figures already count it at that offer)
        const undercut = outpricedNote(row, level);
        if (undercut && !unitFigure.missing) {
            unitFigure.why = [unitFigure.why, undercut].filter(Boolean).join('\n');
            unitFigure.marked = true;
        }
        const perAction = best ? perActionNote(row, shown) : '';
        if (perAction) unitFigure.why = [unitFigure.why, perAction].filter(Boolean).join('\n');
        const figures = [
            goldFigure('cost', cost, { marked: marks.cost, why: missing }),
            goldFigure('sale', shown.saleAfterTax, {
                marked: Boolean(undercut),
                why: [missing, undercut].filter(Boolean).join('\n'),
            }),
            goldFigure('hour', hourly, {
                signed: true,
                muted: scarce,
                marked: scarce || marks.profit || Boolean(undercut),
                why: [best ? why : missing, undercut].filter(Boolean).join('\n'),
            }),
            unitFigure,
            volumeFigure('volume', volume, asked),
        ];

        // A ticked level nobody can price could be the better one: the level says that it was not compared
        const unrated = entries.filter((item) => item.entry.status !== 'ok').map((item) => `+${item.level}`);
        const beyond = this.passedNote(passed);
        const levelWhy = [best && unrated.length ? `No full figure at ${unrated.join(', ')}` : '', beyond]
            .filter(Boolean)
            .join('\n');
        const sorted = SORTS.find(([key]) => key === this.sort);
        const extra = COLUMNS.some((column) => column.key === this.sort) || !sorted ? '' : this.sortNote(row, sorted);
        return itemRow({
            id: row.actionHrid,
            itemHrid: row.itemHrid,
            itemName: row.itemName,
            note: [row.levelMet ? '' : `✗ needs ${row.requiredLevel}`, extra].filter(Boolean).join(' · '),
            noteBad: !row.levelMet,
            levelText: `+${level}${best && unrated.length ? '*' : ''}`,
            levelWhy,
            onLevel: navigateToMarketplace.canOpen(row.itemHrid)
                ? (pressed) => this.openInMarketplace(row, pressed)
                : null,
            mark: buyMarkFor(row, this.volumes.get(`${row.itemHrid}:0`), asked),
            columns: COLUMNS,
            figures,
            open,
            onToggle: () => {
                if (open) this.opened.delete(row.actionHrid);
                else this.opened.add(row.actionHrid);
                this.redraw();
            },
            onHide: this.prefs.canHide()
                ? () => {
                      this.prefs.setHidden(HIDDEN_VIEW, [row.itemHrid], true);
                      this.redraw();
                  }
                : null,
            flag: this.flagFor('craft', row.actionHrid, level),
            details: () => this.drawDetails(row, ticked, best?.level ?? null, beyond),
        });
    }

    /**
     * @param {Object} row - A ranking row
     * @param {number|null} level - The level the row shows
     * @returns {HTMLElement|null} That buying the +0 item is cheaper (or why that is not said), with the way to the
     *   Enhancing Calculator for enhancing a bought one
     */
    drawBuyInstead(row, level) {
        const hint = buyInsteadHint(row, this.volumes.get(`${row.itemHrid}:0`));
        if (!hint) return null;
        const box = element('div');
        box.setAttribute('data-ce-buy-instead', String(hint.offer));
        box.style.cssText = 'display: flex; flex-direction: column; gap: 6px; align-items: flex-start;';
        box.appendChild(element('div', hint.offer ? '' : 'mwi-ce-note', hint.text));
        if (!hint.offer) return box;
        if (!xphCalculator()?.isAvailable?.()) {
            box.appendChild(
                element(
                    'div',
                    'mwi-ce-note',
                    'Turn on "Enhancement: Enhancing Calculator" in settings to work out enhancing it.'
                )
            );
            return box;
        }
        const open = controlButton('Open in Enhance Calc', () => this.openInCalculator(row, level));
        open.setAttribute('data-ce-enhance-calc', row.itemHrid);
        open.setAttribute('data-ce-focus', `calc:${row.actionHrid}`);
        box.appendChild(open);
        return box;
    }

    /**
     * Open the Enhancing Calculator's "Enhance any item" section on this item. Read at press time: the calculator can
     * have been switched off since the row was drawn.
     * @param {Object} row - A ranking row
     * @param {number|null} level - The level the row shows, to enhance to
     */
    openInCalculator(row, level) {
        const result = xphCalculator()?.openForItem?.(row.itemHrid, level) ?? 'off';
        if (result === 'opened') return;
        const why =
            result === 'not-listed'
                ? `${row.itemName} is not in the Enhancing Calculator's list`
                : 'The Enhancing Calculator is off';
        showToast(why, { kind: 'warn' });
    }

    /**
     * Open one item at one level on the Marketplace, with a tab there leading back. A pinned window folds to its title
     * bar so the market is in view; otherwise it closes.
     * @param {Object} row - A ranking row
     * @param {number} level - The level
     */
    openInMarketplace(row, level) {
        // Read before the window goes: a folded or closed body has no scroll place
        const place = {
            view: this.view,
            sort: this.sort,
            descending: this.descending,
            opened: new Set(this.opened),
            scrollTop: this.body?.scrollTop ?? 0,
            anchor: this.topRow(),
        };
        if (!navigateToMarketplace(row.itemHrid, level)) {
            showToast(`Couldn't open ${row.itemName} +${level} on the Marketplace`, { kind: 'warn' });
            return;
        }
        // An unread pin folds: closing is only done for a player known not to have pinned
        if (this.prefs.canPin() && !this.prefs.pinned()) this.panel?.hide();
        else this.panel?.minimize();
        this.returnTab ??= createMarketplaceReturnTab({
            owner: RETURN_TAB_OWNER,
            attribute: 'data-mwi-craft-enhance-return',
        });
        void this.returnTab.arm({ label: COMMAND_NAME, onPress: () => this.returnFromMarketplace(place) });
    }

    /**
     * The return tab was pressed: the window as it was left.
     * @param {{view: string, sort: string, descending: boolean, opened: Set<string>, scrollTop: number,
     *   anchor: {id: string, offset: number}|null}} place
     */
    returnFromMarketplace(place) {
        this.returnTab?.clear();
        if (!this.initialized) return;
        this.sort = place.sort;
        this.descending = place.descending;
        this.opened.clear();
        for (const key of place.opened) this.opened.add(key);
        this.open(place.view);
        this.panel?.expand();
        this.panel?.render();
        if (this.body) this.body.scrollTop = place.scrollTop;
        this.holdPlace(place);
    }

    /**
     * The row at the top of the view, and how far into it the view begins. A scroll distance alone is lost when rows
     * change height or order.
     * @returns {{id: string, offset: number}|null} Null at the very top, or with no row in view
     */
    topRow() {
        if (!(this.body?.scrollTop > 0)) return null;
        const top = this.body.getBoundingClientRect().top;
        for (const row of this.body.querySelectorAll('[data-ce-row]')) {
            const box = row.getBoundingClientRect();
            if (box.bottom > top) return { id: row.getAttribute('data-ce-row'), offset: top - box.top };
        }
        return null;
    }

    /**
     * Keep the left place on screen while the window settles: a reopened window draws at its opening width before its
     * saved size is read (on a phone the rows then grow taller), and new prices can cost every row again. Lets go on
     * the first touch, wheel or key in the window, or once nothing more is being drawn.
     * @param {{scrollTop: number, anchor: {id: string, offset: number}|null}} place
     */
    holdPlace({ scrollTop, anchor }) {
        this.hold?.end();
        const body = this.body;
        const shell = this.panel?.panel;
        if (!body || !shell || !(scrollTop > 0)) return;
        const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
        const busy = () =>
            this.computing || this.decompose.computing || this.volumePending.size > 0 || this.redrawTimer !== null;
        let settle = null;
        let sizes = null;
        let watched = null;
        const anchoring = body.style.overflowAnchor;
        const hold = {
            apply: () => {
                if (!body.isConnected) return hold.end();
                const row =
                    anchor &&
                    [...body.querySelectorAll('[data-ce-row]')].find(
                        (entry) => entry.getAttribute('data-ce-row') === anchor.id
                    );
                if (row) {
                    body.scrollTop +=
                        row.getBoundingClientRect().top - body.getBoundingClientRect().top + anchor.offset;
                } else if (!anchor || !busy()) {
                    body.scrollTop = scrollTop;
                }
                // A full redraw brings a new root to watch. Only then: each observe() reports once by itself
                if (sizes && body.firstElementChild && body.firstElementChild !== watched) {
                    sizes.disconnect();
                    watched = body.firstElementChild;
                    sizes.observe(watched);
                }
                clearTimeout(settle);
                settle = setTimeout(() => (busy() ? hold.apply() : hold.end()), HOLD_SETTLE_MS);
            },
            end: () => {
                clearTimeout(settle);
                sizes?.disconnect();
                for (const type of inputs) shell.removeEventListener(type, hold.end, true);
                body.style.overflowAnchor = anchoring;
                if (this.hold === hold) this.hold = null;
            },
        };
        this.hold = hold;
        // The browser's own anchoring would move the view a second time
        body.style.overflowAnchor = 'none';
        for (const type of inputs) shell.addEventListener(type, hold.end, { capture: true, passive: true });
        if (typeof ResizeObserver === 'function') sizes = new ResizeObserver(() => this.hold?.apply());
        hold.apply();
    }

    /**
     * The figure the table is sorted by, when no column shows it.
     * @param {Object} row - A row from {@link rankedRow}
     * @param {[string, string]} sorted - The sort's key and label
     * @returns {string}
     */
    sortNote(row, [key, label]) {
        const value = {
            craft: row.target.craftCostPerUnit,
            craftXp: row.target.craftXpPerHour,
            enhanceXp: row.target.enhanceXpPerHour,
            base: row.base?.profitPerHour,
        }[key];
        return `${label} ${goldText(value)}`;
    }

    /**
     * @param {Object} row - A row from {@link rankedRow}
     * @param {number[]} ticked - The ticked levels
     * @param {number|null} bestLevel - The level the closed row shows
     * @param {string} beyond - From {@link passedNote}: the better level that the cost limits ruled out
     * @returns {HTMLElement}
     */
    drawDetails(row, ticked, bestLevel, beyond) {
        const within = beyond ? ' inside your cost limits' : '';
        const box = element('div');
        box.style.cssText = 'display: flex; flex-direction: column; gap: 6px; padding: 4px 0 10px;';
        const cards = element('div', 'mwi-ce-cards');
        for (const level of [0, ...ticked]) {
            const entry = sweepEntry(row, level);
            if (!entry) continue;
            const details = levelDetails(row, entry, this.volumes.get(`${row.itemHrid}:${level}`));
            const plain = level === bestLevel ? ` · best${within}, not enhanced` : ' · not enhanced';
            const title = `+${level}${level === 0 ? plain : level === bestLevel ? ` · best ticked${within}` : ''}`;
            const onMarket = navigateToMarketplace.canOpen(row.itemHrid)
                ? () => this.openInMarketplace(row, level)
                : null;
            cards.appendChild(levelCard({ ...details, title, onMarket, rowId: row.actionHrid }));
        }
        const go = controlButton('Open the recipe', () => {
            if (!navigateToAction(row.actionHrid)) navigateToItem(row.itemHrid);
        });
        go.setAttribute('data-ce-open-recipe', row.actionHrid);
        go.style.alignSelf = 'flex-start';
        const hint = this.drawBuyInstead(row, bestLevel ?? row.target?.level ?? null);
        box.append(
            cards,
            ...(hint ? [hint] : []),
            ...noteLines([
                beyond,
                ...rowNotes(row),
                'Profit and XP an hour are for an hour of crafting and enhancing, however few sell. The row shows the ' +
                    `level that earns most from what the market buys (your ${shareText()} share of what trades). A ` +
                    'losing level has no hourly figure.',
                ticked.every((level) => sweepEntry(row, level)?.status !== 'ok')
                    ? 'No ticked level has a full figure.'
                    : '',
            ]),
            go
        );
        return box;
    }
}

const craftEnhanceBoard = new CraftEnhanceBoard();

// Iron Cow Mode takes the command, the buttons and an open window away at once, and gives them back when it goes off
config.onSettingChange?.('ironCow_enabled', () => {
    if (!craftEnhanceAvailable()) {
        if (!craftEnhanceBoard.initialized) return;
        craftEnhanceBoard.disable();
        craftEnhanceBoard.hiddenByMode = true;
    } else if (craftEnhanceBoard.hiddenByMode) {
        craftEnhanceBoard.initialize();
    }
});

export default craftEnhanceBoard;
