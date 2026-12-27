/**
 * Scroll Planner
 * Plan how many of each Labyrinth scroll to open, then be walked through opening them one at a
 * time: the scroll's action menu is opened, its quantity is filled in, and the game's own Open
 * button is highlighted. The player still presses Open — this module never presses it, never
 * sends an open request, and never touches any other spend or use button.
 *
 * - The "Plan scrolls" button lives in the scroll's item action menu, so it works from any
 *   inventory view.
 * - The last plan used is stored account-wide; "Load last plan" brings it to any character.
 * - An in-progress run is stored per character and survives a reload.
 * - Items are identified by their icon sprite first and the English name only as a fallback, so a
 *   translated client works.
 */

import config from '../../../core/config.js';
import dataManager from '../../../core/data-manager.js';
import domObserver from '../../../core/dom-observer.js';
import { MARKET_MOBILE_QUERY } from '../../market/market-mobile-layout.js';
import { createCleanupRegistry } from '../../../utils/cleanup-registry.js';
import { registerCommand, unregisterCommand } from '../../../utils/command-registry.js';
import { getIconHref, getItemHridFromIconHref, getItemHridFromName } from '../../../utils/game-lookups.js';
import { itemHridFromIcon } from '../../../utils/item-icon.js';
import { shortDuration, skillIcon, spriteIcon } from '../../../utils/overlay-format.js';
import { getScrollBuffRemainingSeconds, getScrollBuffSeconds } from '../../../utils/scroll-buff.js';
import { setReactInputValue } from '../../../utils/react-input.js';
import { setScrollRunActive } from './scroll-planner-state.js';
import { BUTTON_LOOK, GAME_COLORS, GAME_FRAME, setButtonVariant, styleGameButton } from '../../../utils/game-look.js';
import {
    buildRun,
    describeScrollSkills,
    getCoveredSkills,
    getCurrentStep,
    getOwnedCount,
    getRemainingQuantity,
    getScrollHrids,
    getScrollSkills,
    normalizePlan,
    normalizeSteps,
    observeInventory,
} from './scroll-planner-logic.js';
import {
    clearRun,
    loadLastPlan,
    loadQuickUnit,
    loadRun,
    QUICK_UNITS,
    saveLastPlan,
    saveQuickUnit,
    saveRun,
} from './scroll-planner-storage.js';

const OBSERVER_NAME = 'ScrollPlanner_menu';
const BUTTON_CLASS = 'toolasha-scroll-planner-btn';
const BAR_CLASS = 'toolasha-scroll-planner-bar';
const MODAL_CLASS = 'toolasha-scroll-planner-modal';
/** Set on the game's Open button while it is highlighted, so teardown can find and restore it */
const HIGHLIGHT_ATTR = 'data-toolasha-scroll-highlight';
const HIGHLIGHT_OUTLINE = '2px solid #fbbf24';
const RUN_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const PREFILL_CHECK_DELAY_MS = 150;
/**
 * When to try opening the current scroll's menu, from the moment a step begins. One attempt is not
 * enough: right after Start the menu the modal was opened from is still closing, or another dialog
 * covers the tile, and the click lands on nothing. Each attempt first looks for the scroll's menu:
 * open after our click means done (a step is opened at most once); open before any click (the menu
 * Start was pressed from) is filled in but watched, since it may be the one closing; not open means
 * click the tile.
 */
const AUTO_OPEN_DELAYS_MS = [150, 500, 1000];

const CSS_FONT = 'font-family: inherit; font-size: 13px;';

/**
 * The plan rows' columns: name | skills | Owned | quantity | All. Fixed widths, so the selected
 * name's highlight is the same box on every row. The name column fits "Scroll Of Critical Rate";
 * anything longer ends in an ellipsis. The skills column is left out without skill data.
 */
const NAME_COLUMN = '172px';
const SKILLS_COLUMN = '150px';
function rowColumns(withSkills) {
    return [NAME_COLUMN, withSkills ? SKILLS_COLUMN : null, '84px', '64px', '72px', 'auto'].filter(Boolean).join(' ');
}

/**
 * On a narrow screen the fixed columns (172 + 150 + 84 + 64 + All, about 560px) are wider than the
 * panel and the body scrolled sideways, which put the quantity box off screen. There the row is two
 * lines: name | Owned | quantity | All, then the skills (icons wrap, text wraps) across the full
 * width. !important because the desktop widths are inline styles. The sheet lives inside the modal,
 * so it goes when the modal does.
 */
const MODAL_CONTENT_CLASS = 'toolasha-scroll-planner-content';
const NARROW_CSS = `
@media ${MARKET_MOBILE_QUERY} {
    .${MODAL_CONTENT_CLASS} { padding: 12px !important; box-sizing: border-box; }
    .${MODAL_CONTENT_CLASS} .toolasha-scroll-planner-quickfill { flex-wrap: wrap; }
    .${MODAL_CONTENT_CLASS} .toolasha-scroll-planner-row {
        grid-template-columns: minmax(0, 1fr) auto auto auto auto !important;
        row-gap: 2px;
    }
    .${MODAL_CONTENT_CLASS} .toolasha-scroll-planner-row-skills {
        grid-row: 2; grid-column: 1 / -1;
        flex-wrap: wrap; white-space: normal !important; overflow: visible !important;
        text-overflow: clip !important; padding: 0 6px 4px;
    }
    .${MODAL_CONTENT_CLASS} .toolasha-scroll-planner-row-skills-empty { display: none; }
}`;

const TEXT = {
    planButton: 'Plan scrolls',
    modalTitle: 'Scroll Planner',
    modalHelp: 'Choose how many of each scroll to open. Start walks you through them one at a time.',
    allButton: 'All',
    clear: 'Clear',
    loadLast: 'Load last plan',
    loadLastEmpty: 'No previous plan saved yet.',
    loadedLast: 'Loaded your last plan.',
    start: 'Start',
    close: 'Close',
    nothingPlanned: 'Enter a quantity for at least one scroll.',
    nothingOwned: 'You do not own any of the planned scrolls.',
    noScrollData: 'Game data is not loaded yet. Try again in a moment.',
    inventoryNotLoaded: 'Your inventory is not loaded yet. Try again in a moment.',
    barOpenMenuHint: 'Click the scroll in your inventory, then press the highlighted Open button.',
    barMenuReadyHint: 'Quantity is filled in. Press the highlighted Open button.',
    selectedHint: 'Type how many to open next to "Open" and the highlighted scrolls are filled in.',
    showScroll: 'Show scroll',
    skip: 'Skip',
    stop: 'Stop',
    doneTitle: 'All planned scrolls opened.',
};

/**
 * A skill's icon by action type. The skills sheet has no Combat symbol; the game draws Combat
 * from the misc sheet (`misc_sprite#combat`), so that one comes from there.
 * @param {string} actionTypeHrid
 * @param {number} size - Pixels
 * @returns {SVGElement|HTMLElement}
 */
function actionTypeIcon(actionTypeHrid, size) {
    const id = actionTypeHrid.split('/').pop();
    return id === 'combat' ? spriteIcon('combat', size, 'misc') : skillIcon(id, size);
}

class ScrollPlanner {
    constructor() {
        this.registry = createCleanupRegistry();
        this.unregisterMenu = null;
        this.onItemsUpdated = null;
        this.onBuffsUpdated = null;
        this.modal = null;
        this.bar = null;
        this.draft = {};
        // Quick fill: the N a clicked row name sets, and the rows set that way (they follow N)
        this.quickFill = null;
        // What N counts: 'scrolls'; 'hours' (a duration each row gets enough scrolls to cover); or
        // 'topup' (hours to reach, counting what is already running)
        this.quickUnit = 'scrolls';
        this.quickSelected = new Set();
        this.rowControls = new Map();
        this.rowOwned = new Map();
        this.skillButtons = new Map();
        this.scrollSkills = new Map();
        this.run = null; // { startedAt, steps, shortfalls }
        this.characterId = null;
        this.autoOpenedHrid = null;
        this.prefillFailedHrid = null;
        this.filledMenu = null;
        this.autoOpenToken = 0;
        // Bumped by every cleanup, so work resumed after an await can tell it was torn down
        this.generation = 0;
    }

    /**
     * Initialize the feature
     */
    async initialize() {
        if (!config.getSetting('scrollPlanner')) {
            return;
        }

        this.characterId = dataManager.getCurrentCharacterId() || null;
        this.registry = createCleanupRegistry();
        const generation = this.generation;
        const unit = await loadQuickUnit();
        if (generation !== this.generation) {
            return;
        }
        this.quickUnit = unit;

        this.unregisterMenu = domObserver.onClass(OBSERVER_NAME, 'Item_actionMenu', (menu) => {
            this.handleActionMenu(menu);
        });

        // Reachable from Ctrl+K without an inventory page open: the window draws from the character's
        // items, not from a game menu
        registerCommand({
            name: 'Scroll Planner',
            hint: 'Plan how many of each scroll to open, then be walked through them',
            run: () => this.openModal(),
        });

        this.onItemsUpdated = () => this.handleInventoryChange();
        dataManager.on('items_updated', this.onItemsUpdated);
        // A scroll opened (or a buff ended): the "running" labels follow, and in top-up mode so do
        // the counts of rows still following N (a row set by hand keeps its number)
        this.onBuffsUpdated = () => {
            for (const controls of this.rowControls.values()) {
                controls.showRunning();
            }
            if (this.quickUnit === 'topup' && this.quickFill > 0) {
                for (const itemHrid of this.quickSelected) {
                    this.applyQuickFill(itemHrid);
                }
            }
        };
        dataManager.on('personal_buffs_updated', this.onBuffsUpdated);

        await this.resumeSavedRun();
    }

    /**
     * Whether the planner is up: its setting was on when it initialized and nothing has torn it
     * down since. Other features ask this before offering a way in, because the module object
     * exists in every build whatever the setting says.
     * @returns {boolean}
     */
    isRunning() {
        return this.unregisterMenu !== null && this.characterId !== null;
    }

    /**
     * Open the plan window with some scrolls already selected, as if their names had been
     * pressed. Nothing is planned, opened or pressed: a selected scroll has no quantity until the
     * player types one, and the guided run still ends at the game's own Open button. Quantities
     * left in a closed window are dropped; opening the window any other way keeps them.
     *
     * With the window already open the draft, the typed N and the quantities stay, and the
     * scrolls are added to the selection (taking N, when one is typed).
     * @param {string[]} itemHrids - Scroll item HRIDs; ones the planner has no row for are ignored
     * @returns {boolean} False when the planner is not running or has no row for any of them
     */
    openWithSelection(itemHrids) {
        if (!this.isRunning()) {
            return false;
        }
        const known = new Set(this.getScrollHrids());
        const wanted = (Array.isArray(itemHrids) ? itemHrids : []).filter((hrid) => known.has(hrid));
        if (wanted.length === 0) {
            return false;
        }
        if (!this.modal?.isConnected) {
            // Quantities left from a plan the player closed are not part of what was just asked for
            this.draft = {};
            this.openModal(wanted);
            return true;
        }
        for (const hrid of wanted) {
            this.quickSelected.add(hrid);
        }
        this.renderModal(TEXT.selectedHint, '#aaa');
        if (this.quickFill > 0) {
            for (const hrid of wanted) {
                this.applyQuickFill(hrid);
            }
        }
        this.revealRow(wanted[0]);
        return true;
    }

    /**
     * Bring a scroll's row into view inside the window.
     * @param {string} itemHrid
     */
    revealRow(itemHrid) {
        const row = [...(this.modal?.querySelectorAll('.toolasha-scroll-planner-row') || [])].find(
            (candidate) => candidate.dataset.itemHrid === itemHrid
        );
        row?.scrollIntoView?.({ block: 'nearest' });
    }

    /**
     * Tear everything down: observer, listener, timers, bar, modal, injected buttons, highlight.
     */
    cleanup() {
        this.generation += 1;
        unregisterCommand('Scroll Planner');
        if (this.unregisterMenu) {
            this.unregisterMenu();
            this.unregisterMenu = null;
        }
        if (this.onItemsUpdated) {
            dataManager.off('items_updated', this.onItemsUpdated);
            this.onItemsUpdated = null;
        }
        if (this.onBuffsUpdated) {
            dataManager.off('personal_buffs_updated', this.onBuffsUpdated);
            this.onBuffsUpdated = null;
        }
        this.registry.cleanupAll();
        this.modal?.remove();
        this.bar?.remove();
        document.querySelectorAll(`.${BUTTON_CLASS}`).forEach((button) => button.remove());
        this.clearHighlights();
        this.modal = null;
        this.bar = null;
        this.run = null;
        this.characterId = null;
        this.autoOpenedHrid = null;
        this.prefillFailedHrid = null;
        this.filledMenu = null;
        this.draft = {};
        this.quickUnit = 'scrolls';
        this.resetQuickFill();
        setScrollRunActive(false);
    }

    // ---------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------

    /**
     * Whether work started under `generation` for `characterId` may still act.
     * @param {number} generation
     * @param {string|null} characterId
     * @returns {boolean}
     */
    isCurrent(generation, characterId) {
        return (
            generation === this.generation &&
            characterId === this.characterId &&
            characterId === (dataManager.getCurrentCharacterId() || null)
        );
    }

    schedule(callback, delay) {
        this.registry.scheduleTimeout(callback, delay, 'scroll-planner');
    }

    getItemDetailMap() {
        return dataManager.getInitClientData()?.itemDetailMap || null;
    }

    getScrollHrids() {
        return getScrollHrids(this.getItemDetailMap());
    }

    /**
     * @returns {Array|null} The character's items, or null while they are not loaded
     */
    getItems() {
        return Array.isArray(dataManager.characterItems) ? dataManager.characterItems : null;
    }

    getScrollName(itemHrid) {
        return dataManager.getItemDetails(itemHrid)?.name || itemHrid;
    }

    /**
     * @param {HTMLElement} menu - Item action menu
     * @returns {string|null} Scroll HRID the menu belongs to, or null
     */
    resolveScrollHrid(menu) {
        const itemName = menu.querySelector('[class*="Item_name"]')?.textContent?.trim();
        // The icon's sprite first: the name is translated on a non-English client
        const itemHrid =
            getItemHridFromIconHref(getIconHref(menu, 'items_sprite')) ||
            (itemName ? getItemHridFromName(itemName) : null);
        if (!itemHrid) {
            return null;
        }
        return this.getScrollHrids().includes(itemHrid) ? itemHrid : null;
    }

    /**
     * The game's Open button in a scroll menu: the one labeled Open on an English client, else the
     * menu's first own button (Open is the first action of an openable item's menu).
     * @param {HTMLElement} menu
     * @returns {HTMLButtonElement|null}
     */
    findOpenButton(menu) {
        const buttons = [...menu.querySelectorAll(':scope > button')].filter(
            (button) => !button.classList.contains(BUTTON_CLASS)
        );
        return buttons.find((button) => /^open\b/i.test(button.textContent.trim())) || buttons[0] || null;
    }

    clearHighlights() {
        document.querySelectorAll(`[${HIGHLIGHT_ATTR}]`).forEach((button) => {
            button.style.outline = '';
            button.style.outlineOffset = '';
            button.removeAttribute(HIGHLIGHT_ATTR);
        });
    }

    // ---------------------------------------------------------------------
    // Item action menu
    // ---------------------------------------------------------------------

    handleActionMenu(menu) {
        const itemHrid = this.resolveScrollHrid(menu);
        if (!itemHrid) {
            return;
        }
        this.injectPlanButton(menu);
        this.applyStepToMenu(menu, itemHrid);
    }

    injectPlanButton(menu) {
        if (menu.querySelector(`.${BUTTON_CLASS}`)) {
            return;
        }
        const reference = menu.querySelector(':scope > button');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `${reference?.className || ''} ${BUTTON_CLASS}`.trim();
        button.textContent = TEXT.planButton;
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.openModal();
        });
        menu.appendChild(button);
    }

    /**
     * If the menu belongs to the current step, fill in its quantity and highlight Open.
     * Never presses Open.
     */
    applyStepToMenu(menu, itemHrid) {
        const items = this.getItems();
        if (!this.run || !items) {
            return;
        }
        const current = getCurrentStep(this.run.steps, items);
        if (!current || current.step.itemHrid !== itemHrid) {
            return;
        }

        const quantity = getRemainingQuantity(current.step, items);
        const input = menu.querySelector('[class*="Item_amountInputContainer"] input[type="number"]');
        const openButton = this.findOpenButton(menu);

        if (input) {
            setReactInputValue(input, String(quantity), { focus: false, dispatchChange: true });
        }
        if (openButton) {
            openButton.style.outline = HIGHLIGHT_OUTLINE;
            openButton.style.outlineOffset = '2px';
            openButton.setAttribute(HIGHLIGHT_ATTR, '1');
        }
        this.filledMenu = menu;

        // The game's Open label carries the quantity ("Open 3"); if it does not, the fill did not
        // take and the player has to type it themselves. Digits only, so a translated label or a
        // thousands separator does not matter.
        const generation = this.generation;
        this.schedule(() => {
            if (generation !== this.generation) {
                return;
            }
            const filled = Boolean(input) && input.value === String(quantity);
            const labelDigits = openButton?.textContent.replace(/\D/g, '') || '';
            const labelMatches = labelDigits === String(quantity);
            this.prefillFailedHrid = filled && labelMatches ? null : itemHrid;
            this.renderBar();
        }, PREFILL_CHECK_DELAY_MS);
        this.prefillFailedHrid = null;
        this.renderBar();
    }

    // ---------------------------------------------------------------------
    // Run lifecycle
    // ---------------------------------------------------------------------

    async resumeSavedRun() {
        const generation = this.generation;
        const characterId = this.characterId;
        if (!characterId || !this.getItems()) {
            return;
        }
        const saved = await loadRun(characterId);
        if (!this.isCurrent(generation, characterId)) {
            return;
        }
        const items = this.getItems();
        if (!items || !Array.isArray(saved?.steps) || saved.steps.length === 0) {
            return;
        }
        // Read in the current shape (an older record has targetCount only), then fold in what
        // changed while the page was closed: scrolls opened count, scrolls gained do not
        const normalized = normalizeSteps(saved.steps, items);
        const steps = normalized ? observeInventory(normalized, items).steps : null;
        const stale = !(Date.now() - saved.startedAt < RUN_MAX_AGE_MS);
        if (stale || !steps || !getCurrentStep(steps, items)) {
            await clearRun(characterId);
            return;
        }
        this.run = {
            startedAt: saved.startedAt,
            steps,
            shortfalls: Array.isArray(saved.shortfalls) ? saved.shortfalls : [],
        };
        setScrollRunActive(true);
        this.renderBar();
        this.autoOpenCurrentScroll();
    }

    /**
     * @param {Object} rawPlan - Draft itemHrid -> quantity
     * @returns {Promise<{error: string|null}>}
     */
    async startRun(rawPlan) {
        const generation = this.generation;
        const characterId = this.characterId;
        const scrollHrids = this.getScrollHrids();
        if (scrollHrids.length === 0) {
            return { error: TEXT.noScrollData };
        }
        if (!this.getItems() || !characterId) {
            return { error: TEXT.inventoryNotLoaded };
        }
        const plan = normalizePlan(rawPlan, scrollHrids);
        if (Object.keys(plan).length === 0) {
            return { error: TEXT.nothingPlanned };
        }

        await saveLastPlan(plan);
        if (!this.isCurrent(generation, characterId)) {
            return { error: null };
        }
        const items = this.getItems();
        if (!items) {
            return { error: TEXT.inventoryNotLoaded };
        }

        const { steps, shortfalls } = buildRun(plan, scrollHrids, items);
        if (steps.length === 0) {
            return { error: TEXT.nothingOwned };
        }

        this.clearHighlights();
        const run = { startedAt: Date.now(), steps, shortfalls };
        this.run = run;
        this.autoOpenedHrid = null;
        this.prefillFailedHrid = null;
        setScrollRunActive(true);
        this.closeModal();
        this.renderBar();
        this.autoOpenCurrentScroll();

        await this.persistRun(characterId, run);
        return { error: null };
    }

    async stopRun() {
        const characterId = this.characterId;
        this.endRun();
        this.bar?.remove();
        this.bar = null;
        await clearRun(characterId);
    }

    async skipCurrentStep() {
        const items = this.getItems();
        if (!this.run || !items) {
            return;
        }
        const generation = this.generation;
        const characterId = this.characterId;
        const current = getCurrentStep(this.run.steps, items);
        if (current) {
            current.step.skipped = true;
            this.clearHighlights();
        }
        const run = this.run;
        this.handleInventoryChange();
        // A finished run has already cleared its record; only a run still going is saved
        if (current && this.run === run && this.isCurrent(generation, characterId)) {
            await this.persistRun(characterId, run);
        }
    }

    /**
     * Save a run, and take the record back out if the run was stopped or finished while the write
     * was in flight — otherwise the late write would resurrect it on the next load. A teardown
     * (character switch, setting off) is not a stop: that run stays saved so it can resume, and a
     * run started since owns the record itself.
     * @param {string} characterId - Captured before the first await
     * @param {Object} run
     */
    async persistRun(characterId, run) {
        const generation = this.generation;
        await saveRun(characterId, run);
        if (generation === this.generation && this.run === null) {
            await clearRun(characterId);
        }
    }

    handleInventoryChange() {
        const items = this.getItems();
        this.refreshPlannerOwned(items);
        // Not loaded (or mid-switch) is not "every scroll opened": leave the run alone
        if (!this.run || !items) {
            return;
        }
        // Count what was opened before deciding anything; a gain never adds to the plan
        const observed = observeInventory(this.run.steps, items);
        this.run.steps = observed.steps;
        const current = getCurrentStep(this.run.steps, items);
        if (!current) {
            this.finishRun();
            return;
        }
        if (observed.changed) {
            this.persistRun(this.characterId, this.run);
        }
        if (this.autoOpenedHrid !== current.step.itemHrid) {
            this.clearHighlights();
            this.autoOpenCurrentScroll();
        }
        this.renderBar();
    }

    /**
     * The open planner's Owned labels and the quick-fill cap follow the inventory; rows still
     * following N are re-filled against the new counts, a row set by hand keeps its number.
     * @param {Array|null} items - Character items; null (not loaded) leaves everything as drawn
     */
    refreshPlannerOwned(items) {
        if (!items || !this.modal?.isConnected || this.rowControls.size === 0) {
            return;
        }
        for (const [itemHrid, controls] of this.rowControls) {
            controls.setOwned(getOwnedCount(items, itemHrid));
        }
        if (this.quickFill > 0) {
            for (const itemHrid of this.quickSelected) {
                this.applyQuickFill(itemHrid);
            }
        }
    }

    /** Drop the in-memory run and everything that follows it */
    endRun() {
        this.run = null;
        this.autoOpenedHrid = null;
        this.prefillFailedHrid = null;
        this.filledMenu = null;
        this.clearHighlights();
        setScrollRunActive(false);
    }

    async finishRun() {
        const characterId = this.characterId;
        const skipped = this.run.steps.filter((step) => step.skipped).map((step) => step.itemHrid);
        this.endRun();
        this.renderBar({ finished: true, skipped });
        await clearRun(characterId);
    }

    // ---------------------------------------------------------------------
    // Opening the scroll's action menu
    // ---------------------------------------------------------------------

    /**
     * The visible, unenhanced inventory tile of an item, matched by its icon sprite.
     * @param {string} itemHrid
     * @returns {HTMLElement|null} The clickable part of the tile
     */
    findInventoryTile(itemHrid) {
        const itemDetailMap = this.getItemDetailMap();
        const tiles = document.querySelectorAll('[class*="Inventory_items"] [class*="Item_itemContainer"]');
        for (const tile of tiles) {
            if (itemHridFromIcon(tile, itemDetailMap) !== itemHrid) {
                continue;
            }
            if (tile.getClientRects().length === 0) {
                continue;
            }
            return tile.querySelector('[class*="Item_item"]') || tile;
        }
        return null;
    }

    /**
     * Click the current scroll's inventory tile so the game opens its action menu. Done once per
     * step; the bar's "Show scroll" button repeats it on demand. Opening the menu spends nothing.
     */
    autoOpenCurrentScroll(force = false) {
        const items = this.getItems();
        if (!this.run || !items) {
            return;
        }
        const current = getCurrentStep(this.run.steps, items);
        if (!current) {
            return;
        }
        const itemHrid = current.step.itemHrid;
        if (!force && this.autoOpenedHrid === itemHrid) {
            return;
        }
        this.autoOpenedHrid = itemHrid;
        // A newer call (next step, Show scroll) supersedes this one's remaining attempts
        this.autoOpenToken += 1;
        const token = this.autoOpenToken;
        const generation = this.generation;
        const attempt = (index, clicked) => {
            if (generation !== this.generation || token !== this.autoOpenToken) {
                return;
            }
            const items = this.getItems();
            const step = this.run && items ? getCurrentStep(this.run.steps, items) : null;
            if (step?.step.itemHrid !== itemHrid) {
                return;
            }
            const openMenu = this.findOpenMenu(itemHrid);
            if (openMenu && clicked) {
                return;
            }
            if (openMenu) {
                // Open before we clicked: fill it in, and look again in case it is closing
                if (this.filledMenu !== openMenu) {
                    this.applyStepToMenu(openMenu, itemHrid);
                }
            } else {
                this.findInventoryTile(itemHrid)?.dispatchEvent(
                    new MouseEvent('click', { bubbles: true, cancelable: true })
                );
            }
            if (index + 1 < AUTO_OPEN_DELAYS_MS.length) {
                const wait = AUTO_OPEN_DELAYS_MS[index + 1] - AUTO_OPEN_DELAYS_MS[index];
                this.schedule(() => attempt(index + 1, clicked || !openMenu), wait);
            }
        };
        this.schedule(() => attempt(0, false), AUTO_OPEN_DELAYS_MS[0]);
    }

    /**
     * The item action menu open now for this scroll, if any.
     * @param {string} itemHrid
     * @returns {HTMLElement|null}
     */
    findOpenMenu(itemHrid) {
        for (const menu of document.querySelectorAll('[class*="Item_actionMenu"]')) {
            if (menu.isConnected && this.resolveScrollHrid(menu) === itemHrid) {
                return menu;
            }
        }
        return null;
    }

    // ---------------------------------------------------------------------
    // Progress bar
    // ---------------------------------------------------------------------

    ensureBar() {
        if (this.bar && document.body.contains(this.bar)) {
            return this.bar;
        }
        this.bar = document.createElement('div');
        this.bar.className = BAR_CLASS;
        this.bar.style.cssText = `
            position: fixed;
            bottom: 16px;
            left: 50%;
            transform: translateX(-50%);
            z-index: 10001;
            background: ${GAME_FRAME.background};
            border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius};
            padding: 10px 14px;
            color: ${GAME_COLORS.text};
            box-shadow: ${GAME_FRAME.boxShadow};
            max-width: 92vw;
            ${CSS_FONT}
        `;
        document.body.appendChild(this.bar);
        return this.bar;
    }

    makeButton(label, onClick, primary = false) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        styleGameButton(button, primary ? 'primary' : 'quiet', true);
        button.addEventListener('click', onClick);
        return button;
    }

    makeLine(text, color = '#fff', bold = false) {
        const line = document.createElement('div');
        line.textContent = text;
        line.style.cssText = `color: ${color}; ${bold ? 'font-weight: 600;' : ''}`;
        return line;
    }

    renderBar(result = null) {
        if (!this.run && !result) {
            return;
        }

        if (result?.finished) {
            const bar = this.ensureBar();
            bar.replaceChildren();
            bar.appendChild(this.makeLine(TEXT.doneTitle, '#4ade80', true));
            if (result.skipped.length > 0) {
                const names = result.skipped.map((hrid) => this.getScrollName(hrid)).join(', ');
                bar.appendChild(this.makeLine(`Skipped: ${names}`, '#aaa'));
            }
            const actions = document.createElement('div');
            actions.style.cssText = 'margin-top: 8px; display: flex; gap: 8px; justify-content: flex-end;';
            actions.appendChild(
                this.makeButton(
                    TEXT.close,
                    () => {
                        this.bar?.remove();
                        this.bar = null;
                    },
                    true
                )
            );
            bar.appendChild(actions);
            return;
        }

        const items = this.getItems();
        if (!items) {
            return;
        }
        const current = getCurrentStep(this.run.steps, items);
        if (!current) {
            return;
        }
        const bar = this.ensureBar();
        bar.replaceChildren();
        const { step, index } = current;
        const quantity = getRemainingQuantity(step, items);

        bar.appendChild(
            this.makeLine(
                `Scroll ${index + 1} of ${this.run.steps.length}: ${this.getScrollName(step.itemHrid)} ×${quantity}`,
                '#fbbf24',
                true
            )
        );

        if (this.prefillFailedHrid === step.itemHrid) {
            bar.appendChild(
                this.makeLine(
                    `Could not fill in the quantity. Set it to ${quantity} yourself, then press Open.`,
                    '#f87171'
                )
            );
        } else if (this.filledMenu?.isConnected) {
            bar.appendChild(this.makeLine(TEXT.barMenuReadyHint, '#ddd'));
        } else {
            bar.appendChild(this.makeLine(TEXT.barOpenMenuHint, '#ddd'));
        }

        const shortfalls = this.run.shortfalls || [];
        if (shortfalls.length > 0) {
            const list = shortfalls
                .map((entry) => `${this.getScrollName(entry.itemHrid)} (${entry.planned} → ${entry.owned})`)
                .join(', ');
            bar.appendChild(this.makeLine(`Not enough owned (planned → owned): ${list}`, '#f59e0b'));
        }

        const actions = document.createElement('div');
        actions.style.cssText = 'margin-top: 8px; display: flex; gap: 8px; justify-content: flex-end;';
        actions.appendChild(this.makeButton(TEXT.showScroll, () => this.autoOpenCurrentScroll(true)));
        actions.appendChild(this.makeButton(TEXT.skip, () => this.skipCurrentStep()));
        actions.appendChild(this.makeButton(TEXT.stop, () => this.stopRun()));
        bar.appendChild(actions);
    }

    // ---------------------------------------------------------------------
    // Plan modal
    // ---------------------------------------------------------------------

    /**
     * @param {string[]} [selected] - Scrolls to start selected (see {@link openWithSelection})
     */
    openModal(selected = []) {
        this.modal?.remove();
        this.modal = document.createElement('div');
        this.modal.className = MODAL_CLASS;
        this.modal.style.cssText = `
            position: fixed;
            top: 0; left: 0;
            width: 100%; height: 100%;
            background: rgba(0,0,0,0.8);
            display: flex;
            justify-content: center;
            align-items: center;
            z-index: 10000;
        `;
        this.modal.addEventListener('click', (event) => {
            if (event.target === this.modal) {
                this.closeModal();
            }
        });
        document.body.appendChild(this.modal);
        this.resetQuickFill();
        for (const hrid of selected) {
            this.quickSelected.add(hrid);
        }
        this.renderModal(selected.length > 0 ? TEXT.selectedHint : '', '#aaa');
        if (selected.length > 0) {
            this.revealRow(selected[0]);
        }
    }

    closeModal() {
        this.modal?.remove();
        this.modal = null;
        this.rowControls.clear();
    }

    /**
     * What the quick-fill N gives one scroll. Scrolls: N. Hours: enough scrolls to cover N hours
     * (each opened scroll adds its full buff length), at most what is owned.
     * @param {string} itemHrid
     * @returns {number|null} Null when there is no N, or in a time mode when the scroll's length is unknown
     */
    quickQuantity(itemHrid) {
        if (!(this.quickFill > 0)) {
            return null;
        }
        if (this.quickUnit === 'scrolls') {
            return this.quickFill;
        }
        const seconds = getScrollBuffSeconds(itemHrid);
        if (!seconds) {
            return null;
        }
        // The epsilon keeps 0.1 h of a 6-minute scroll at 1, not 2
        const running = this.quickUnit === 'topup' ? getScrollBuffRemainingSeconds(itemHrid) : 0;
        const needed = Math.max(0, Math.ceil((this.quickFill * 3600 - running) / seconds - 1e-9));
        return Math.min(needed, this.rowOwned.get(itemHrid) ?? needed);
    }

    /**
     * Set a row to its quick-fill quantity; a row with no quantity for it (unknown length in
     * hours) is left as it is.
     * @param {string} itemHrid
     * @returns {boolean} Whether the row was set
     */
    applyQuickFill(itemHrid) {
        const quantity = this.quickQuantity(itemHrid);
        if (quantity === null) {
            return false;
        }
        this.rowControls.get(itemHrid)?.setQuantity(quantity);
        return true;
    }

    resetQuickFill() {
        this.quickFill = null;
        this.quickSelected = new Set();
        this.rowControls = new Map();
        this.rowOwned = new Map();
        this.skillButtons = new Map();
    }

    /**
     * @param {string} actionTypeHrid
     * @returns {string} The skill's display name
     */
    getSkillName(actionTypeHrid) {
        return (
            dataManager.getInitClientData()?.actionTypeDetailMap?.[actionTypeHrid]?.name ||
            actionTypeHrid.split('/').pop().replace(/_/g, ' ')
        );
    }

    /**
     * @param {string} actionTypeHrid
     * @returns {string[]} Scrolls (with a row in the modal) usable in that skill
     */
    scrollsForSkill(actionTypeHrid) {
        return [...this.scrollSkills.entries()]
            .filter(([itemHrid, types]) => types.includes(actionTypeHrid) && this.rowControls.has(itemHrid))
            .map(([itemHrid]) => itemHrid);
    }

    /**
     * The skill icons above the rows: one per skill any scroll covers. Pressing one selects, at N,
     * every scroll usable in that skill; pressing it while all of them are selected deselects them.
     * @param {string[]} skills - Action type HRIDs in the game's order
     * @param {HTMLElement} hint - Line that says why nothing happened
     * @returns {HTMLElement}
     */
    buildSkillBar(skills, hint) {
        const barEl = document.createElement('div');
        barEl.className = 'toolasha-scroll-planner-skills';
        barEl.style.cssText = 'display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 4px;';
        for (const actionTypeHrid of skills) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'toolasha-scroll-planner-skill';
            button.dataset.actionType = actionTypeHrid;
            button.title = this.getSkillName(actionTypeHrid);
            button.setAttribute('aria-label', this.getSkillName(actionTypeHrid));
            styleGameButton(button, 'quiet', true);
            Object.assign(button.style, {
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                height: 'auto',
                padding: '3px',
            });
            button.appendChild(actionTypeIcon(actionTypeHrid, 20));
            button.addEventListener('click', () => {
                hint.textContent = '';
                if (!(this.quickFill > 0)) {
                    hint.textContent = 'Enter a number in "Open N of each" first.';
                    return;
                }
                this.toggleSkill(actionTypeHrid);
            });
            this.skillButtons.set(actionTypeHrid, button);
            barEl.appendChild(button);
        }

        // Clear every row and the selection; N stays, ready for the next pick
        const clearAll = document.createElement('button');
        clearAll.type = 'button';
        clearAll.className = 'toolasha-scroll-planner-clear-all';
        clearAll.textContent = '✕';
        clearAll.title = 'Clear all';
        clearAll.setAttribute('aria-label', 'Clear all');
        styleGameButton(clearAll, 'quiet', true);
        Object.assign(clearAll.style, {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            minWidth: '28px',
            height: 'auto',
            padding: '3px 6px',
            color: '#f87171',
        });
        clearAll.addEventListener('click', () => {
            hint.textContent = '';
            this.clearAllRows();
        });
        barEl.appendChild(clearAll);
        return barEl;
    }

    /** Empty every row and the quick-fill selection, keeping N */
    clearAllRows() {
        this.quickSelected = new Set();
        for (const controls of this.rowControls.values()) {
            controls.setQuantity(0);
            controls.showSelected();
        }
        this.draft = {};
        this.refreshSkillButtons();
    }

    /**
     * Select every scroll for a skill at N, or, if they all are selected already, deselect them.
     * Scrolls selected some other way stay selected unless this skill covers them.
     * @param {string} actionTypeHrid
     */
    toggleSkill(actionTypeHrid) {
        const scrolls = this.scrollsForSkill(actionTypeHrid);
        if (scrolls.length === 0 || !(this.quickFill > 0)) {
            return;
        }
        const allSelected = scrolls.every((itemHrid) => this.quickSelected.has(itemHrid));
        for (const itemHrid of scrolls) {
            const controls = this.rowControls.get(itemHrid);
            if (allSelected) {
                this.quickSelected.delete(itemHrid);
                controls.setQuantity(0);
            } else if (!this.quickSelected.has(itemHrid) && this.applyQuickFill(itemHrid)) {
                this.quickSelected.add(itemHrid);
            }
            controls.showSelected();
        }
    }

    /** Highlight the skills whose scrolls are all selected */
    refreshSkillButtons() {
        for (const [actionTypeHrid, button] of this.skillButtons) {
            const scrolls = this.scrollsForSkill(actionTypeHrid);
            const on = scrolls.length > 0 && scrolls.every((itemHrid) => this.quickSelected.has(itemHrid));
            button.setAttribute('aria-pressed', String(on));
            setButtonVariant(button, on ? 'primary' : 'quiet');
        }
    }

    /**
     * The skills a scroll row affects: icons, or a word label for the broad scrolls.
     * @param {string} itemHrid
     * @param {string[]} coveredSkills
     * @returns {HTMLElement|null} Nothing when the game data says nothing
     */
    buildRowSkills(itemHrid, coveredSkills) {
        const types = this.scrollSkills.get(itemHrid);
        if (!types) {
            return null;
        }
        const cell = document.createElement('span');
        cell.className = 'toolasha-scroll-planner-row-skills';
        cell.title = types.map((type) => this.getSkillName(type)).join(', ');
        cell.style.cssText = `display: flex; align-items: center; justify-content: flex-start; gap: 2px; min-width: 0;
            overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: #aaa; font-size: 11px;`;
        const { label, missing } = describeScrollSkills(types, coveredSkills);
        if (label) {
            const names = missing.map((type) => this.getSkillName(type)).join(', ');
            cell.textContent = missing.length > 0 ? `${label} except ${names}` : label;
            cell.style.display = 'block';
        } else {
            for (const type of types) {
                cell.appendChild(actionTypeIcon(type, 14));
            }
        }
        return cell;
    }

    /**
     * The quick-fill field: "Open N of each scroll you click". Changing N moves every row still
     * selected through it to the new N.
     * @returns {HTMLElement}
     */
    buildQuickFill() {
        const wrap = document.createElement('label');
        wrap.className = 'toolasha-scroll-planner-quickfill';
        wrap.style.cssText = 'display: flex; align-items: center; gap: 6px; margin-bottom: 10px; color: #ddd;';
        const before = document.createElement('span');
        before.textContent = 'Open';
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '0';
        input.step = this.quickUnit !== 'scrolls' ? '0.5' : '1';
        input.value = this.quickFill > 0 ? String(this.quickFill) : '';
        input.style.cssText = `width: 64px; padding: 2px 4px; background: #1f1f1f; color: #fff; border: 1px solid ${GAME_COLORS.border}; border-radius: 4px;`;
        const unit = document.createElement('select');
        unit.className = 'toolasha-scroll-planner-unit';
        unit.title = 'Count scrolls, hours of buff, or hours to top up to (counts what is already running)';
        unit.style.cssText = `padding: 2px 4px; background: #1f1f1f; color: #fff; border: 1px solid ${GAME_COLORS.border}; border-radius: 4px;`;
        const UNIT_LABELS = { scrolls: 'scrolls', hours: 'hours', topup: 'top up to (hours)' };
        for (const value of QUICK_UNITS) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = UNIT_LABELS[value];
            unit.appendChild(option);
        }
        unit.value = this.quickUnit;
        const after = document.createElement('span');
        after.textContent = 'of each scroll you click';
        // Scrolls are whole; hours may be fractional (1.5)
        const parse = () => {
            const value = this.quickUnit !== 'scrolls' ? Number(input.value) : Math.floor(Number(input.value));
            this.quickFill = Number.isFinite(value) && value > 0 ? value : null;
        };
        const refill = () => {
            if (!this.quickFill) {
                return;
            }
            for (const itemHrid of this.quickSelected) {
                this.applyQuickFill(itemHrid);
            }
        };
        input.addEventListener('input', () => {
            parse();
            refill();
        });
        unit.addEventListener('change', () => {
            this.quickUnit = QUICK_UNITS.includes(unit.value) ? unit.value : 'scrolls';
            input.step = this.quickUnit !== 'scrolls' ? '0.5' : '1';
            saveQuickUnit(this.quickUnit);
            parse();
            refill();
        });
        wrap.append(before, input, unit, after);
        return wrap;
    }

    /**
     * A row name pressed: select the row at N, or clear it if it was selected. Does nothing while
     * N is empty.
     * @param {string} itemHrid
     */
    toggleQuickRow(itemHrid) {
        const controls = this.rowControls.get(itemHrid);
        if (!controls || !(this.quickFill > 0)) {
            return;
        }
        if (this.quickSelected.has(itemHrid)) {
            this.quickSelected.delete(itemHrid);
            controls.setQuantity(0);
        } else if (this.applyQuickFill(itemHrid)) {
            this.quickSelected.add(itemHrid);
        }
        controls.showSelected();
    }

    renderModal(message, messageColor = '#f87171') {
        if (!this.modal) {
            return;
        }
        this.modal.replaceChildren();

        const content = document.createElement('div');
        content.className = MODAL_CONTENT_CLASS;
        const narrowStyle = document.createElement('style');
        narrowStyle.textContent = NARROW_CSS;
        content.appendChild(narrowStyle);
        content.style.cssText = `
            background: ${GAME_FRAME.background};
            border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius};
            padding: 20px;
            min-width: min(360px, 90vw);
            max-width: 95vw;
            max-height: 90%;
            overflow: auto;
            color: ${GAME_COLORS.text};
            box-shadow: ${GAME_FRAME.boxShadow};
            ${CSS_FONT}
        `;

        const header = document.createElement('div');
        header.style.cssText = 'display: flex; justify-content: space-between; align-items: center;';
        const title = document.createElement('h3');
        title.textContent = TEXT.modalTitle;
        title.style.cssText = `margin: 0; color: ${GAME_COLORS.text};`;
        header.appendChild(title);
        header.appendChild(this.makeButton('✕', () => this.closeModal()));
        content.appendChild(header);

        const help = this.makeLine(TEXT.modalHelp, '#aaa');
        help.style.cssText += 'margin: 8px 0 12px;';
        content.appendChild(help);
        this.rowControls = new Map();
        this.rowOwned = new Map();

        const scrollHrids = this.getScrollHrids();
        const items = this.getItems();
        // Not loaded is told apart from owning none: no rows of zeros for data that has not arrived
        if (scrollHrids.length === 0 || !items) {
            content.appendChild(
                this.makeLine(scrollHrids.length === 0 ? TEXT.noScrollData : TEXT.inventoryNotLoaded, '#f87171')
            );
            this.modal.appendChild(content);
            return;
        }

        const totalLine = this.makeLine('', '#ddd');
        const updateTotal = () => {
            const total = Object.values(this.draft).reduce((sum, value) => sum + value, 0);
            // How long each planned row lasts (its count times one scroll's buff), where known: one figure,
            // or the range when rows differ
            const lengths = Object.entries(this.draft)
                .map(([hrid, count]) => (count > 0 ? count * (getScrollBuffSeconds(hrid) || 0) : 0))
                .filter((seconds) => seconds > 0);
            let text = `Total: ${total}`;
            if (total > 0) {
                text += total === 1 ? ' scroll' : ' scrolls';
            }
            if (lengths.length > 0) {
                const low = shortDuration(Math.min(...lengths));
                const high = shortDuration(Math.max(...lengths));
                text += ` · ${low === high ? low : `${low}–${high}`} each row`;
            }
            totalLine.textContent = text;
        };

        content.appendChild(this.buildQuickFill());

        // Skill icons, from game data only; without it the rest of the modal works as before
        const gameData = dataManager.getInitClientData();
        this.scrollSkills = getScrollSkills(scrollHrids, gameData);
        this.skillButtons = new Map();
        const coveredSkills = getCoveredSkills(this.scrollSkills, gameData?.actionTypeDetailMap);
        const skillHint = this.makeLine('', '#f59e0b');
        skillHint.className = 'toolasha-scroll-planner-skill-hint';
        skillHint.style.cssText += 'min-height: 0; margin-bottom: 6px;';
        if (coveredSkills.length > 0) {
            content.appendChild(this.buildSkillBar(coveredSkills, skillHint));
            content.appendChild(skillHint);
        }

        for (const itemHrid of scrollHrids) {
            content.appendChild(this.buildRow(itemHrid, getOwnedCount(items, itemHrid), updateTotal, coveredSkills));
        }
        this.refreshSkillButtons();

        totalLine.style.cssText += 'margin-top: 10px;';
        updateTotal();
        content.appendChild(totalLine);

        const status = this.makeLine(message, messageColor);
        status.style.cssText += 'margin-top: 6px; min-height: 18px;';
        content.appendChild(status);

        const footer = document.createElement('div');
        footer.style.cssText = 'margin-top: 12px; display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap;';
        footer.appendChild(
            this.makeButton(TEXT.clear, () => {
                this.draft = {};
                this.quickSelected = new Set();
                this.renderModal('');
            })
        );
        footer.appendChild(this.makeButton(TEXT.loadLast, () => this.loadLastIntoDraft()));
        footer.appendChild(
            this.makeButton(
                TEXT.start,
                async () => {
                    const result = await this.startRun(this.draft);
                    if (result.error) {
                        this.renderModal(result.error);
                    }
                },
                true
            )
        );
        content.appendChild(footer);

        this.modal.appendChild(content);
    }

    buildRow(itemHrid, initialOwned, updateTotal, coveredSkills = []) {
        let owned = initialOwned;
        const row = document.createElement('div');
        row.className = 'toolasha-scroll-planner-row';
        row.dataset.itemHrid = itemHrid;
        row.style.cssText = `display: grid; align-items: center; column-gap: 8px; padding: 3px 0;
            opacity: ${owned > 0 ? 1 : 0.55};`;
        row.style.gridTemplateColumns = rowColumns(coveredSkills.length > 0);

        // A button, so Enter and Space toggle it too
        const name = document.createElement('button');
        name.type = 'button';
        name.className = 'toolasha-scroll-planner-name';
        name.textContent = this.getScrollName(itemHrid);
        name.title = 'With a number in "Open N of each", click to set this scroll to N; click again to clear';
        name.style.cssText = `width: 100%; box-sizing: border-box; min-width: 0; text-align: left; cursor: pointer;
            padding: 2px 6px;
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
            border-radius: 4px; border: 1px solid transparent; background: transparent; color: #fff; ${CSS_FONT}`;
        name.addEventListener('click', () => this.toggleQuickRow(itemHrid));
        row.appendChild(name);

        // The skills column holds a cell on every row while it exists, so the columns line up
        if (coveredSkills.length > 0) {
            let skillsCell = this.buildRowSkills(itemHrid, coveredSkills);
            if (!skillsCell) {
                // Placeholder keeps the desktop columns aligned; hidden on a narrow screen
                skillsCell = document.createElement('span');
                skillsCell.className = 'toolasha-scroll-planner-row-skills-empty';
            }
            row.appendChild(skillsCell);
        }

        const ownedLabel = document.createElement('span');
        ownedLabel.className = 'toolasha-scroll-planner-owned';
        ownedLabel.textContent = `Owned: ${owned}`;
        ownedLabel.style.cssText = 'color: #aaa; text-align: right; white-space: nowrap;';
        row.appendChild(ownedLabel);

        const input = document.createElement('input');
        input.type = 'number';
        input.min = '0';
        input.value = this.draft[itemHrid] > 0 ? String(this.draft[itemHrid]) : '';
        input.style.cssText =
            'width: 64px; padding: 2px 4px; background: #1f1f1f; color: #fff; border: 1px solid #555; border-radius: 4px;';
        const lasts = document.createElement('span');
        lasts.className = 'toolasha-scroll-planner-lasts';
        lasts.style.cssText = 'color: #9ca3af; font-size: 11px; white-space: nowrap; min-width: 40px;';
        const running = document.createElement('span');
        running.className = 'toolasha-scroll-planner-running';
        running.style.cssText = 'color: #4ade80; font-size: 11px; white-space: nowrap;';
        const buffSeconds = getScrollBuffSeconds(itemHrid);
        const showRunning = () => {
            const left = getScrollBuffRemainingSeconds(itemHrid);
            running.textContent = left > 0 ? `running ${shortDuration(left)}` : '';
        };
        showRunning();
        this.rowOwned.set(itemHrid, owned);
        const showSelected = () => {
            const selected = this.quickSelected.has(itemHrid);
            name.setAttribute('aria-pressed', String(selected));
            name.style.background = selected ? BUTTON_LOOK.primary.rest : 'transparent';
            this.refreshSkillButtons();
        };
        const applyValue = () => {
            const value = Math.floor(Number(input.value));
            if (Number.isFinite(value) && value > 0) {
                this.draft[itemHrid] = value;
            } else {
                delete this.draft[itemHrid];
            }
            input.style.borderColor = value > owned ? '#f87171' : '#555';
            input.title = value > owned ? `Only ${owned} owned` : '';
            const planned = this.draft[itemHrid] || 0;
            lasts.textContent = planned > 0 && buffSeconds ? shortDuration(planned * buffSeconds) : '';
            updateTotal();
        };
        /** Set by hand (typing, All): the row stops following the quick-fill N */
        const handEdit = () => {
            if (this.quickSelected.delete(itemHrid)) {
                showSelected();
            }
        };
        input.addEventListener('input', () => {
            handEdit();
            applyValue();
        });
        applyValue();
        showSelected();
        row.appendChild(input);

        // How long this many scrolls last; always present so the columns line up
        const timeCell = document.createElement('span');
        timeCell.style.cssText = 'display: flex; flex-direction: column; min-width: 0;';
        timeCell.append(lasts, running);
        row.appendChild(timeCell);

        row.appendChild(
            this.makeButton(TEXT.allButton, () => {
                if (owned > 0) {
                    input.value = String(owned);
                    handEdit();
                    applyValue();
                }
            })
        );

        this.rowControls.set(itemHrid, {
            setQuantity: (quantity) => {
                input.value = quantity > 0 ? String(quantity) : '';
                applyValue();
            },
            showSelected,
            showRunning,
            /** The inventory changed under the open planner: label, cap and over-owned warning follow */
            setOwned: (count) => {
                owned = count;
                this.rowOwned.set(itemHrid, count);
                ownedLabel.textContent = `Owned: ${count}`;
                row.style.opacity = count > 0 ? '1' : '0.55';
                applyValue();
            },
        });

        return row;
    }

    async loadLastIntoDraft() {
        const generation = this.generation;
        const characterId = this.characterId;
        const raw = await loadLastPlan();
        if (!this.isCurrent(generation, characterId) || !this.modal) {
            return;
        }
        const last = normalizePlan(raw, this.getScrollHrids());
        if (Object.keys(last).length === 0) {
            this.renderModal(TEXT.loadLastEmpty);
            return;
        }
        this.draft = last;
        this.quickSelected = new Set();
        this.renderModal(TEXT.loadedLast, '#4ade80');
    }
}

const scrollPlanner = new ScrollPlanner();

export default {
    name: 'Scroll Planner',
    initialize: () => scrollPlanner.initialize(),
    cleanup: () => scrollPlanner.cleanup(),
};

// The singleton itself, for other bundles: the default export above is the registry record
export { ScrollPlanner, scrollPlanner as scrollPlannerInstance };
