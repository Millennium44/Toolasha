/**
 * Risk of Ruin Calculator UI
 *
 * Standalone floating panel (same pattern as XPHCalculator) answering "how likely am I to hit
 * 0 gold before reaching my target?" for three activities: opening dungeon chests, running
 * Transmute alchemy actions, and enhancing an item to a target level.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { getEnhancingParams } from '../../utils/enhancement-config.js';
import { formatWithSeparator, formatPercentage } from '../../utils/formatters.js';
import { parseItemCount } from '../../utils/number-parser.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { registerFloatingPanel, unregisterFloatingPanel, bringPanelToFront } from '../../utils/panel-z-index.js';
import { makeDraggable, makeResizable } from '../../utils/floating-panel.js';
import { attachMinimize } from '../../utils/panel-minimize.js';
import {
    clampPanelToViewport,
    clearSize,
    restoreGeometry,
    saveGeometry,
    saveOpenState,
    reopenIfLeftOpen,
} from '../../utils/panel-geometry.js';
import {
    wilsonConfidenceInterval,
    minActionsForNonZeroRisk,
    findPeakExposureStep,
} from '../../utils/risk-of-ruin-engine.js';
import { simulateRuinAsync } from '../../utils/risk-of-ruin-worker-manager.js';
import { calculateOptimalCommit } from '../../utils/optimal-bankroll-share.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import {
    buildDungeonChestModel,
    getChestCostBreakdown,
    getUnpricedChestKeys,
} from '../../utils/risk-of-ruin-adapters/dungeon-chest-adapter.js';
import { buildAlchemyTransmuteModel } from '../../utils/risk-of-ruin-adapters/alchemy-adapter.js';
import { buildEnhancementModel } from '../../utils/risk-of-ruin-adapters/enhancement-adapter.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { marketDepthCap } from '../../utils/bundle-bridge.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { suggestProtectionSubstituteProxyPrice } from '../../utils/protection-substitute-lookup.js';
import { setCustomPriceOverride, getCustomPriceOverridesAsync } from '../settings/custom-price-overrides.js';
import { BUTTON_LOOK, GAME_COLORS, GAME_FRAME } from '../../utils/game-look.js';
import { ENHANCEMENT_SOLVER_MAX_LEVEL } from '../../utils/game-maximums.js';

const PANEL_ID = 'mwi-risk-of-ruin-panel';
const LAUNCHER_ID = 'mwi-risk-of-ruin-launcher';
const TAB_ID = 'mwi-risk-of-ruin-tab';
/** Geometry/open-state key, shared with the rest of the floating panels */
const PANEL_KEY = 'riskOfRuin';
/** Smallest size the panel may be fitted or restored to */
const PANEL_MIN_SIZE = { width: 320, height: 200 };
/** Opening size: the width, and the height the panel may grow to before it scrolls. A drag replaces both. */
const DEFAULT_WIDTH = 460;
const DEFAULT_MAX_HEIGHT = 620;
/** Whether the corner launcher is drawn at all; its ✕ writes this */
const LAUNCHER_SETTING = 'riskOfRuin_showLauncher';
const MAX_STEPS = 20000;

const CHEST_HRIDS = [
    '/items/chimerical_chest',
    '/items/chimerical_refinement_chest',
    '/items/sinister_chest',
    '/items/sinister_refinement_chest',
    '/items/enchanted_chest',
    '/items/enchanted_refinement_chest',
    '/items/pirate_chest',
    '/items/pirate_refinement_chest',
    '/items/constellation_chest',
    '/items/constellation_refinement_chest',
];

/**
 * The chests this game build actually has. A chest the loaded item table lacks (the Constellation Temple's, on a
 * server it has not reached) is left out rather than offered under its raw hrid; an empty or unloaded table
 * leaves the whole list, since "not loaded" says nothing about any one chest.
 * @returns {string[]} Chest hrids
 */
function availableChestHrids() {
    const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap;
    const loaded = itemDetailMap && Object.keys(itemDetailMap).length > 0;
    return loaded ? CHEST_HRIDS.filter((hrid) => itemDetailMap[hrid]) : CHEST_HRIDS;
}

function getCoinBalance() {
    const coin = dataManager.getInventory()?.find((item) => item.itemHrid === '/items/coin');
    return coin?.count || 0;
}

/**
 * The most trials one run simulates. Sized so enhancing and a run of 100 chests or transmutes at the maximum
 * take seconds per worker, inside the pool's 120 s task limit. A chest or transmute run is also bounded by
 * MAX_STEPS actions a trial.
 */
const MAX_TRIALS = 100000;

/**
 * The trial count from its free-text setting, read like the panel's gold box ("100,000", "100k").
 * @returns {{trials: number, asked: number}} `trials` is what runs: at least 1, at most `MAX_TRIALS`,
 *   the default for anything unusable. `asked` is the count before the maximum.
 */
function getTrialCount() {
    const typed = Math.floor(parseItemCount(config.getSettingValue('riskOfRuin_trials'), 0));
    const asked = typed >= 1 ? typed : 10000;
    return { trials: Math.min(asked, MAX_TRIALS), asked };
}

/**
 * Format a gold amount with thousands separators, rounded to a whole number.
 * @param {number} amount
 * @returns {string}
 */
function fmtGold(amount) {
    return formatWithSeparator(Math.round(amount));
}

class RiskOfRuinUI {
    constructor() {
        this.isInitialized = false;
        this.timerRegistry = createTimerRegistry();
        this.panel = null;
        /** Whether the calculator window is up, mirrored into the launcher and the tab */
        this.panelOpen = false;
        this.detachDrag = null;
        this.detachResize = null;
        this.minimizeCtl = null;
        this.launcher = null;
        this.tabButton = null;
        this.tabUnregister = null;
        // Last computed cost-per-action + per-item output quantities, for market-depth-cap.js's
        // live order-book widget to read — null whenever the last run had no revenue distribution
        // to key off (enhancement mode, or no successful run yet).
        this.lastDepthCapContext = null;
        // The last finished run's headline, for the folded header; cleared when a run starts
        this.lastRuin = null;
        // Bumped by every run start and every teardown, so a calculation that was still simulating
        // when the panel was disabled (or the character changed) can tell it no longer owns the panel
        this.runGeneration = 0;
    }

    /**
     * The folded header's line: the last run's ruin probability, or what the panel is waiting on.
     * @returns {string|null}
     * @private
     */
    _minimizedSummary() {
        if (this.lastRuin) {
            return `Ruin ${formatPercentage(this.lastRuin.probability, 2)} \u00b7 ${formatWithSeparator(this.lastRuin.trials)} trials`;
        }
        const status = this.panel?.querySelector('#mwi-ror-status')?.textContent?.trim();
        return status === 'Calculating\u2026' ? 'Calculating\u2026' : 'No result yet';
    }

    /**
     * Withdraw the sell-depth context and have the marketplace widget take down a figure it has
     * already drawn from it.
     */
    _clearDepthCapContext() {
        // Redraw even when the context is already null: a run in flight drops it at its start
        // while the previous figure stays drawn until the run ends.
        this.lastDepthCapContext = null;
        marketDepthCap()?.repaint?.();
    }

    /**
     * Setup setting change listener (always active, even when feature is disabled) so toggling
     * "Enable Risk of Ruin calculator" in Settings takes effect immediately, with no refresh.
     */
    setupSettingListener() {
        config.onSettingChange('riskOfRuin', (enabled) => {
            if (enabled) {
                this.initialize();
            } else {
                this.disable();
            }
        });
        // The launcher's ✕ writes this setting rather than hiding the element
        // directly, so the Settings checkbox and the ✕ are the same switch and
        // there is no second place for them to disagree in.
        config.onSettingChange(LAUNCHER_SETTING, () => this._syncLauncher());
    }

    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('riskOfRuin')) return;

        this.isInitialized = true;
        this._syncLauncher();
        this._watchTabStrip();

        // Reopen where it was left. Fire and forget: this waits on the database
        // and on knowing which character logged in, and the panel has no
        // business being held closed until both answer.
        reopenIfLeftOpen(PANEL_KEY, () => this._setPanelOpen(true, { remember: false }));

        // Both ways in are places rather than gestures — a corner launcher
        // the player can switch off, and a tab beside Inventory
        registerCommand({
            name: 'Risk of Ruin',
            hint: 'Odds of busting a bankroll, per activity',
            run: () => this._toggle(),
        });
    }

    /**
     * Draw or remove the corner launcher to match {@link LAUNCHER_SETTING}.
     *
     * The button used to be the only way in and could not be dismissed, which
     * made a calculator most people open twice a week a permanent fixture over
     * the bottom-right corner of the game. Now its ✕ turns it off and the tab
     * beside Inventory is the way back.
     */
    _syncLauncher() {
        if (!this.isInitialized) return;
        const wanted = config.getSetting(LAUNCHER_SETTING) !== false;
        if (!wanted) {
            this.launcher?.remove();
            this.launcher = null;
            document.getElementById(LAUNCHER_ID)?.remove();
            return;
        }
        if (this.launcher && document.body.contains(this.launcher)) return;
        this._buildLauncher();
    }

    _buildLauncher() {
        const wrap = document.createElement('div');
        wrap.id = LAUNCHER_ID;
        wrap.style.cssText = `
            position: fixed;
            bottom: 12px;
            right: 12px;
            z-index: ${config.Z_FLOATING_PANEL};
            display: flex;
            align-items: stretch;
            background: linear-gradient(180deg, rgba(200,60,60,0.25) 0%, rgba(200,60,60,0.12) 100%);
            border: 1px solid rgba(200,60,60,0.5);
            border-radius: 6px;
            overflow: hidden;
        `;

        const open = document.createElement('button');
        open.id = `${LAUNCHER_ID}-open`;
        open.textContent = 'Risk of Ruin';
        open.title = 'Show or hide the Risk of Ruin calculator.';
        open.style.cssText = `
            background: none;
            color: #e0e0e0;
            border: none;
            padding: 6px 10px;
            font-size: 12px;
            font-weight: 600;
            font-family: inherit;
            cursor: pointer;
        `;
        open.addEventListener('click', () => this._toggle());

        const dismiss = document.createElement('button');
        dismiss.id = `${LAUNCHER_ID}-close`;
        dismiss.textContent = '✕';
        dismiss.title =
            'Hide this button.\n\nThe calculator stays available from the ⧉ Risk of Ruin tab beside ' +
            'Inventory, and this button comes back from Settings → Risk of Ruin.';
        dismiss.style.cssText = `
            background: none;
            color: #aaa;
            border: none;
            border-left: 1px solid rgba(200,60,60,0.4);
            padding: 6px 8px;
            font-size: 11px;
            line-height: 1;
            font-family: inherit;
            cursor: pointer;
        `;
        dismiss.addEventListener('click', (event) => {
            event.stopPropagation();
            config.setSetting(LAUNCHER_SETTING, false);
            this._syncLauncher();
        });

        wrap.append(open, dismiss);
        markToolashaSurface(wrap, 'panel');
        document.body.appendChild(wrap);
        this.launcher = wrap;
        this._syncControls();
    }

    /**
     * Keep a `⧉ Risk of Ruin` switch in the character column's tab strip.
     *
     * Same shape as the Overlay and Bulk Sell switches: a clone of a real tab,
     * so it inherits whatever the game currently thinks a tab looks like, with a
     * glyph saying it opens a panel rather than changing what the column shows.
     * The strip is rebuilt whenever the column changes view, so this watches
     * rather than injecting once.
     */
    _watchTabStrip() {
        this.tabUnregister = domObserver.onClass('RiskOfRuinUI', 'MuiTabs-flexContainer', () => this._ensureTab());
        this._ensureTab();
    }

    /** The character column's tab strip — the only one holding an Inventory tab */
    _findTabList() {
        for (const list of document.querySelectorAll('[role="tablist"]')) {
            for (const tab of list.querySelectorAll('[role="tab"]')) {
                if (tab.textContent.trim() === 'Inventory') return list;
            }
        }
        // A game in another language has no tab labelled "Inventory": the strip holding Toolasha's own
        // Optimizer tab, else the first strip in the character panel (as utils/character-panel.js finds it)
        const own = document.querySelector('.toolasha-skilling-opt-tab')?.closest('[role="tablist"]');
        if (own) return own;
        return (
            document.querySelector('[class*="GamePage_characterManagementPanel"]')?.querySelector('[role="tablist"]') ??
            null
        );
    }

    /** Put the switch in the strip, or put it back if the strip was rebuilt */
    _ensureTab() {
        if (!this.isInitialized) return;
        const list = this._findTabList();
        if (!list) return;
        if (this.tabButton && list.contains(this.tabButton)) {
            this._syncControls();
            return;
        }
        this.tabButton?.remove();

        // A tab with our id that is not ours means another copy of this module
        // already put one there (two bundles carrying the singleton did exactly
        // that on live installs). Adopt it rather than add a twin.
        const existing = document.getElementById(TAB_ID);
        if (existing && list.contains(existing)) {
            this.tabButton = existing;
            this._syncControls();
            return;
        }

        // Never one of ours, and never a hidden one — a clone of a tab the game
        // has set `display: none` on is a switch that is added and invisible.
        const model = [...list.querySelectorAll('[role="tab"]')].find(
            (tab) =>
                tab.id !== TAB_ID &&
                !tab.classList.contains('toolasha-inv-tab') &&
                !tab.classList.contains('toolasha-skilling-opt-tab') &&
                tab.style.display !== 'none'
        );
        if (!model) return;

        const button = model.cloneNode(true);
        button.id = TAB_ID;
        button.title =
            'Risk of Ruin — the chance of hitting 0 gold before you reach a target.\n\nClick to show or hide it.';
        const badge = button.querySelector('[class*="TabsComponent_badge"]');
        if (badge) badge.innerHTML = '<div style="text-align: center;"><div>⧉ Risk of Ruin</div></div>';
        else button.textContent = '⧉ Risk of Ruin';

        // It opens something rather than changing what this column shows, so it
        // must not claim the selection the real tabs share
        button.classList.remove('Mui-selected');
        button.setAttribute('aria-selected', 'false');
        button.setAttribute('tabindex', '-1');
        button.removeAttribute('aria-controls');
        button.removeAttribute('draggable');
        button.style.removeProperty('display');
        button.style.removeProperty('order');
        button.style.removeProperty('opacity');
        button.style.minWidth = 'auto';
        button.style.cursor = 'pointer';

        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this._toggle();
        });

        list.appendChild(button);
        this.tabButton = button;
        this._syncControls();
    }

    /** Dim both switches while the panel is down, so each says which state it is in */
    _syncControls() {
        const lit = this.panelOpen ? '1' : '0.6';
        if (this.tabButton) this.tabButton.style.opacity = lit;
        if (this.launcher) this.launcher.style.opacity = lit;
    }

    /**
     * Show or hide the calculator, and remember which.
     *
     * @param {boolean} open - Whether it should be up
     * @param {Object} [options] - `remember: false` when this *is* the restore
     */
    _setPanelOpen(open, { remember = true } = {}) {
        if (!this.isInitialized) return;
        // Built on the first opening: its item lists are over a thousand nodes, which a calculator
        // nobody opens should not add to the page
        if (!this.panel) {
            if (!open) return;
            this._buildPanel();
        }
        this.panelOpen = Boolean(open);
        this.panel.style.display = this.panelOpen ? 'flex' : 'none';
        if (this.panelOpen) {
            bringPanelToFront(this.panel);
            // The registration clamp ran while the panel was display:none (zero-sized, so a no-op);
            // fit it now that it has a size, or a phone shows it wider than the screen
            try {
                clampPanelToViewport(this.panel, PANEL_MIN_SIZE);
            } catch (error) {
                console.error('[RiskOfRuin] Fitting the panel to the window failed:', error);
            }
            this._refillBankroll();
        }
        if (remember) saveOpenState(PANEL_KEY, this.panelOpen);
        this._syncControls();
    }

    _toggle() {
        this._setPanelOpen(!this.panelOpen);
    }

    _buildPanel() {
        this.panel = document.createElement('div');
        this.panel.id = PANEL_ID;
        this.panel.style.cssText = `
            position: fixed;
            top: 60px;
            right: 60px;
            z-index: ${config.Z_FLOATING_PANEL};
            background: ${GAME_FRAME.background};
            border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius};
            width: ${DEFAULT_WIDTH}px;
            max-height: ${DEFAULT_MAX_HEIGHT}px;
            display: none;
            flex-direction: column;
            font-family: 'Segoe UI', sans-serif;
            color: ${GAME_COLORS.text};
            font-size: 13px;
            box-shadow: ${GAME_FRAME.boxShadow};
        `;

        const header = document.createElement('div');
        header.style.cssText = `
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 10px 14px;
            cursor: grab;
            border-bottom: 1px solid ${GAME_COLORS.border};
            flex-shrink: 0;
        `;
        const heading = document.createElement('span');
        heading.textContent = 'Risk of Ruin Calculator';
        heading.style.cssText = `font-weight:700; font-size:14px; color:${GAME_COLORS.text};`;

        const controls = document.createElement('div');
        controls.style.cssText = 'display:flex; align-items:center;';

        const close = document.createElement('button');
        close.id = 'mwi-ror-close';
        close.textContent = '×';
        close.title = 'Close';
        close.style.cssText =
            'background:none; border:none; color:#aaa; font-size:22px; cursor:pointer; padding:0 2px; line-height:1;';
        close.addEventListener('click', (event) => {
            event.stopPropagation();
            this._setPanelOpen(false);
        });

        controls.appendChild(close);
        header.append(heading, controls);

        const body = document.createElement('div');
        body.style.cssText = 'overflow-y: auto; flex: 1; padding: 12px 14px;';
        body.innerHTML = this._bodyHTML();

        const status = document.createElement('div');
        status.id = 'mwi-ror-status';
        status.style.cssText =
            'padding:6px 14px; color:' +
            GAME_COLORS.textDim +
            '; font-size:11px; border-top:1px solid #1a1a1a; flex-shrink:0; text-align:center;';
        status.textContent = 'Choose a mode, set your target, and click Calculate.';

        this.panel.appendChild(header);
        this.panel.appendChild(body);
        this.panel.appendChild(status);
        document.body.appendChild(this.panel);
        registerFloatingPanel(this.panel);

        // The shared chrome: fold-to-header, drag by the header, and a
        // remembered position — the same three every other floating panel here
        // gets from simple-panel.js.
        this.minimizeCtl = attachMinimize({
            panel: this.panel,
            header,
            body: [body, status],
            panelKey: PANEL_KEY,
            beforeEl: close,
            accent: GAME_COLORS.text,
            summary: () => this._minimizedSummary(),
        });
        this.detachDrag = makeDraggable(this.panel, header, (position) => {
            saveGeometry(PANEL_KEY, { left: parseFloat(position.left), top: parseFloat(position.top) });
        });
        // The grip sits on the (non-scrolling) panel; only the body inside it scrolls and is redrawn.
        // Once a size is chosen the 620px cap must go, or it would silently stop the drag.
        const panel = this.panel;
        this.detachResize = makeResizable(panel, {
            minWidth: PANEL_MIN_SIZE.width,
            minHeight: PANEL_MIN_SIZE.height,
            // Before the first drag measures the panel, or the cap would stop the drag at its own value
            onStart: () => {
                panel.style.maxHeight = 'none';
            },
            onResize: (size) => {
                panel.style.maxHeight = 'none';
                saveGeometry(PANEL_KEY, size);
            },
            onReset: () => this._resetSize(panel),
        });
        // restoreGeometry reports through its promise; a mock may hand back nothing at all
        (async () => {
            try {
                await restoreGeometry(panel, PANEL_KEY, PANEL_MIN_SIZE);
                if (panel.style.height) panel.style.maxHeight = 'none';
            } catch (error) {
                console.error('[RiskOfRuin] Restoring the remembered size failed:', error);
            }
        })();

        this.panel.addEventListener('mousedown', () => bringPanelToFront(this.panel));

        this.panel.querySelector('#mwi-ror-mode').addEventListener('change', () => this._renderModeInputs());
        this.panel.querySelector('#mwi-ror-run').addEventListener('click', () => this._run());
        this.panel.addEventListener('click', (e) => this._handleApplySubstitutePriceClick(e));

        this._populateItemLists();
        this._renderModeInputs();
    }

    /**
     * Back to the opening size. The stored record also holds the position and minimized flag, so only the
     * width and height are removed from it.
     * @param {HTMLElement} panel
     */
    async _resetSize(panel) {
        panel.style.width = `${DEFAULT_WIDTH}px`;
        panel.style.height = '';
        panel.style.maxHeight = `${DEFAULT_MAX_HEIGHT}px`;
        try {
            await clearSize(PANEL_KEY);
        } catch (error) {
            console.error('[RiskOfRuin] Resetting the panel size failed:', error);
        }
    }

    /**
     * Delegated handler for the "Apply" button beside a protection-substitute drop's suggested
     * price. One click saves that one suggestion through the Custom Price Overrides record (the
     * path a hand-entered override takes), then reruns the calculation so the cost, EV and
     * depth-cap context pick up the new price. Nothing else ever writes an override from here.
     * @param {MouseEvent} e
     */
    async _handleApplySubstitutePriceClick(e) {
        const button = e.target.closest?.('.mwi-ror-apply-substitute-price');
        if (!button) return;

        const price = Number(button.dataset.suggestedPrice);
        if (!button.dataset.itemHrid || !(price > 0)) return;

        // A double click must not write twice
        button.disabled = true;
        // The setter replaces the whole entry, so carry any buy-side override the player set
        const existing = (await getCustomPriceOverridesAsync())?.[`${button.dataset.itemHrid}:0`];
        await setCustomPriceOverride(button.dataset.itemHrid, 0, existing?.buy ?? null, price);
        this._run();
    }

    _bodyHTML() {
        const labelStyle = 'color:#888; font-size:12px; display:block; margin-bottom:2px;';
        const inputStyle =
            'width:100%; background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:4px; padding:5px 8px; font-size:12px; box-sizing:border-box;';

        return `
            <label style="${labelStyle}">Mode</label>
            <select class="toolasha-select" id="mwi-ror-mode" style="${inputStyle} margin-bottom:10px;">
                <option value="chest">Dungeon Chest</option>
                <option value="alchemy">Alchemy (Transmute)</option>
                <option value="enhancement">Enhancing</option>
            </select>

            <div id="mwi-ror-mode-inputs"></div>

            <label style="${labelStyle} margin-top:10px;">Starting gold</label>
            <input id="mwi-ror-bankroll" type="text" inputmode="decimal" placeholder="e.g. 5m, 1.2b" style="${inputStyle} margin-bottom:10px;">

            <button id="mwi-ror-run" style="
                width: 100%;
                background: ${BUTTON_LOOK.primary.rest};
                color: ${GAME_COLORS.text};
                border: none;
                border-radius: var(--radius-sm, 0.25rem);
                padding: 8px 14px;
                font-size: 13px;
                font-weight: 600;
                cursor: pointer;
                margin-bottom: 10px;">Calculate</button>

            <div id="mwi-ror-results" style="font-size:12px; line-height:1.6;"></div>
        `;
    }

    _renderModeInputs() {
        const mode = this.panel.querySelector('#mwi-ror-mode').value;
        const container = this.panel.querySelector('#mwi-ror-mode-inputs');
        const labelStyle = 'color:#888; font-size:12px; display:block; margin-bottom:2px;';
        const inputStyle =
            'width:100%; background:' +
            GAME_COLORS.inputBackground +
            '; color:#e0e0e0; border:1px solid ' +
            GAME_COLORS.inputBorder +
            '; border-radius:4px; padding:5px 8px; font-size:12px; box-sizing:border-box; margin-bottom:10px;';

        if (mode === 'chest') {
            const options = availableChestHrids()
                .map((hrid) => {
                    const name = dataManager.getItemDetails(hrid)?.name || hrid;
                    return `<option value="${hrid}">${name}</option>`;
                })
                .join('');
            container.innerHTML = `
                <label style="${labelStyle}">Chest type</label>
                <select class="toolasha-select" id="mwi-ror-chest" style="${inputStyle}">${options}</select>
                <label style="${labelStyle}">Chests to open</label>
                <input id="mwi-ror-target" type="number" min="1" step="1" value="100" style="${inputStyle}">
            `;
        } else if (mode === 'alchemy') {
            container.innerHTML = `
                <label style="${labelStyle}">Item to Transmute</label>
                <input id="mwi-ror-item" list="mwi-ror-transmute-items" style="${inputStyle}" placeholder="Start typing an item name...">
                <label style="${labelStyle}">Catalyst</label>
                <select class="toolasha-select" id="mwi-ror-catalyst" style="${inputStyle}">
                    <option value="best">Best available (auto)</option>
                    <option value="none">None</option>
                    <option value="typeSpecific">Type-specific catalyst</option>
                    <option value="prime">Prime catalyst</option>
                </select>
                <label style="${labelStyle}">Actions to attempt</label>
                <input id="mwi-ror-target" type="number" min="1" step="1" value="100" style="${inputStyle}">
            `;
        } else {
            container.innerHTML = `
                <label style="${labelStyle}">Item to enhance</label>
                <input id="mwi-ror-item" list="mwi-ror-enhance-items" style="${inputStyle}" placeholder="Start typing an item name...">
                <label style="${labelStyle}">Target level</label>
                <input id="mwi-ror-target" type="number" min="1" max="${ENHANCEMENT_SOLVER_MAX_LEVEL}" step="1" value="10" style="${inputStyle}">
                <label style="${labelStyle}">Start level</label>
                <input id="mwi-ror-start-level" type="number" min="0" max="${ENHANCEMENT_SOLVER_MAX_LEVEL - 1}" step="1" value="0" style="${inputStyle}">
                <label style="${labelStyle}">Protect from level (0 = never)</label>
                <input id="mwi-ror-protect-from" type="number" min="0" max="19" step="1" value="0" style="${inputStyle}">
            `;
        }
    }

    _populateItemLists() {
        const gameData = dataManager.getInitClientData();
        if (!gameData?.itemDetailMap) return;

        const transmuteList = document.createElement('datalist');
        transmuteList.id = 'mwi-ror-transmute-items';
        const enhanceList = document.createElement('datalist');
        enhanceList.id = 'mwi-ror-enhance-items';

        for (const [hrid, details] of Object.entries(gameData.itemDetailMap)) {
            if (details.alchemyDetail?.transmuteDropTable?.length) {
                const option = document.createElement('option');
                option.value = details.name;
                option.dataset.hrid = hrid;
                transmuteList.appendChild(option);
            }
            if (details.enhancementCosts?.length) {
                const option = document.createElement('option');
                option.value = details.name;
                option.dataset.hrid = hrid;
                enhanceList.appendChild(option);
            }
        }

        this.panel.appendChild(transmuteList);
        this.panel.appendChild(enhanceList);
    }

    _resolveItemHrid(name, datalistId) {
        const gameData = dataManager.getInitClientData();
        if (!gameData?.itemDetailMap) return null;
        if (gameData.itemDetailMap[name]) return name;

        const datalist = this.panel.querySelector(`#${datalistId}`);
        const option = Array.from(datalist?.options || []).find((o) => o.value === name);
        return option?.dataset.hrid || null;
    }

    _refillBankroll() {
        const bankrollInput = this.panel.querySelector('#mwi-ror-bankroll');
        if (bankrollInput && !bankrollInput.dataset.userEdited) {
            bankrollInput.value = fmtGold(getCoinBalance());
        }
        if (bankrollInput && !bankrollInput.dataset.wired) {
            bankrollInput.dataset.wired = 'true';
            bankrollInput.addEventListener('input', () => {
                bankrollInput.dataset.userEdited = 'true';
            });
            bankrollInput.addEventListener('blur', () => {
                bankrollInput.value = fmtGold(parseItemCount(bankrollInput.value, 0));
            });
        }
    }

    /**
     * The last computed cost-per-action + per-item output quantities, for market-depth-cap.js to
     * check the currently-viewed marketplace item against. Null when the enhanced item is
     * untradeable, or nothing has been calculated yet.
     * @returns {{costPerAction: number, items: Array<{itemHrid: string, enhancementLevel: number, quantityPerAction: number, costShare?: number}>}|null}
     *   costShare, when present (chest/alchemy modes), is this item's share of costPerAction by its
     *   share of total expected value - market-depth-cap.js prefers it over the shared costPerAction,
     *   since no single multi-output drop alone needs to recoup the whole action cost. Absent for
     *   single-output modes (enhancement), where the full cost is correct.
     */
    getDepthCapContext() {
        const context = this.lastDepthCapContext;
        // A disabled calculator, or one holding another character's run, has nothing to offer: the
        // costs in that context were priced from that character's skills, gear and teas
        if (!context || !this.isInitialized) return null;
        if (context.characterId !== this._currentCharacterId()) return null;
        return context;
    }

    /** @returns {string|null} The logged-in character's id, or null before one is known */
    _currentCharacterId() {
        return dataManager.getCurrentCharacterId?.() ?? null;
    }

    /**
     * Publish a run's sell-depth context, stamped with the character it was priced for.
     * @param {{costPerAction: number, items: Array}} context
     */
    _setDepthCapContext(context) {
        this.lastDepthCapContext = { ...context, characterId: this._currentCharacterId() };
    }

    _run() {
        const status = this.panel.querySelector('#mwi-ror-status');
        const results = this.panel.querySelector('#mwi-ror-results');
        status.textContent = 'Calculating…';
        this.lastRuin = null;
        results.innerHTML = '';

        this.timerRegistry.scheduleTimeout(() => {
            this._compute().catch((err) => {
                console.error('[RiskOfRuinUI] Calculation failed:', err);
                status.textContent = 'Error during calculation.';
            });
        }, 10);
    }

    /**
     * Run one calculation. The widget is redrawn once, when the run ends (published, refused or
     * abandoned), rather than when it starts: the previous figure stays up while the simulation
     * runs, so recalculating with the marketplace open does not flicker the figure away, and a
     * run that ends without publishing still takes the withdrawn figure down.
     */
    async _compute() {
        // _computeRun takes the next generation synchronously as it starts
        const generation = this.runGeneration + 1;
        try {
            await this._computeRun();
        } catch (err) {
            // A failed run leaves no figure in the marketplace while the panel reports the error.
            // Only if this run still owns the context: a newer run's must survive an older failure.
            if (this.runGeneration === generation) this.lastDepthCapContext = null;
            throw err;
        } finally {
            marketDepthCap()?.repaint?.();
        }
    }

    async _computeRun() {
        const status = this.panel.querySelector('#mwi-ror-status');
        const results = this.panel.querySelector('#mwi-ror-results');
        const mode = this.panel.querySelector('#mwi-ror-mode').value;
        const startingBalance = parseItemCount(this.panel.querySelector('#mwi-ror-bankroll').value, 0);
        const { trials, asked } = getTrialCount();
        const rngSeed = Math.floor(Math.random() * 2 ** 31);

        let simModel;
        let maxSinglePossibleLoss;
        let detailInfo;
        let optimalCommit = null;
        const generation = ++this.runGeneration;
        const panelAtStart = this.panel;
        const characterAtStart = this._currentCharacterId();
        // Withdrawn silently: the widget is redrawn when the run ends (see _compute)
        this.lastDepthCapContext = null;

        if (mode === 'chest') {
            const hrid = this.panel.querySelector('#mwi-ror-chest').value;
            const targetActionCount = parseInt(this.panel.querySelector('#mwi-ror-target').value) || 0;
            // An unpriced key would be modelled as free, so the ruin figure would read lower than the
            // real one: refused, as an unpriced transmute or enhancement is
            const unpricedKeys = getUnpricedChestKeys(hrid);
            if (unpricedKeys.length) {
                status.textContent = `Cannot estimate risk: no price for ${unpricedKeys.join(' or ')}.`;
                return;
            }
            const chestModel = buildDungeonChestModel(hrid);
            maxSinglePossibleLoss = chestModel.maxSinglePossibleLoss;
            simModel = {
                type: 'fixedOutcome',
                startingBalance,
                trials,
                maxSteps: MAX_STEPS,
                rngSeed,
                outcomeDistribution: chestModel.outcomeDistribution,
                targetActionCount,
            };
            const dropBreakdown = expectedValueCalculator.getDropBreakdown(hrid);
            detailInfo = {
                mode: 'chest',
                costBreakdown: getChestCostBreakdown(hrid),
                dropBreakdown,
                minimumGuaranteedPayout: chestModel.minimumGuaranteedPayout,
            };
            this._setDepthCapContext({
                costPerAction: chestModel.cost,
                items: this._chestDepthCapItems(dropBreakdown, chestModel.cost),
            });
            optimalCommit = calculateOptimalCommit({
                outcomeDistribution: chestModel.outcomeDistribution,
                costPerAction: chestModel.cost,
                actionCount: targetActionCount,
                bankroll: startingBalance,
            });
        } else if (mode === 'alchemy') {
            const name = this.panel.querySelector('#mwi-ror-item').value;
            const hrid = this._resolveItemHrid(name, 'mwi-ror-transmute-items');
            const targetActionCount = parseInt(this.panel.querySelector('#mwi-ror-target').value) || 0;
            const catalystSelection = this.panel.querySelector('#mwi-ror-catalyst').value;
            const catalystChoice = catalystSelection === 'best' ? null : catalystSelection;
            const alchemyModel = hrid ? buildAlchemyTransmuteModel(hrid, { catalystChoice }) : null;
            if (!alchemyModel) {
                // A resolved item with no model is unpriced, not unknown: an explicitly chosen
                // catalyst with no market price is refused rather than counted as free.
                let message = 'Enter a valid transmutable item name.';
                // A raw hrid typed in is resolved without the transmutable list's filter
                const transmutable = hrid
                    ? dataManager.getItemDetails(hrid)?.alchemyDetail?.transmuteDropTable?.length > 0
                    : false;
                if (transmutable) {
                    message =
                        catalystChoice && catalystChoice !== 'none'
                            ? 'This transmute cannot be priced with the selected catalyst; it or an input or ' +
                              'output may have no market price.'
                            : 'This transmute cannot be priced: an input or output has no market price.';
                }
                status.textContent = message;
                return;
            }
            maxSinglePossibleLoss = alchemyModel.maxSinglePossibleLoss;
            simModel = {
                type: 'fixedOutcome',
                startingBalance,
                trials,
                maxSteps: MAX_STEPS,
                rngSeed,
                outcomeDistribution: alchemyModel.outcomeDistribution,
                targetActionCount,
            };
            detailInfo = { mode: 'alchemy', breakdown: alchemyModel.breakdown };
            this._setDepthCapContext({
                // Sell depth recoups everything an attempt costs on average, catalyst included
                costPerAction: alchemyModel.expectedCost,
                items: this._alchemyDepthCapItems(alchemyModel.breakdown, alchemyModel.expectedCost),
            });
            detailInfo.untrackedOutputs = this._findUntrackedAlchemyOutputs(hrid, alchemyModel.breakdown);
            optimalCommit = calculateOptimalCommit({
                outcomeDistribution: alchemyModel.outcomeDistribution,
                // What one attempt is expected to spend, catalyst included, so floor(bankroll / cost)
                // is the number of attempts the bankroll actually pays for
                costPerAction: alchemyModel.expectedCost,
                actionCount: targetActionCount,
                bankroll: startingBalance,
            });
        } else {
            const name = this.panel.querySelector('#mwi-ror-item').value;
            const hrid = this._resolveItemHrid(name, 'mwi-ror-enhance-items');
            const targetLevel = parseInt(this.panel.querySelector('#mwi-ror-target').value) || 0;
            const startLevel = parseInt(this.panel.querySelector('#mwi-ror-start-level').value) || 0;
            const protectFrom = parseInt(this.panel.querySelector('#mwi-ror-protect-from').value) || 0;
            const itemDetails = hrid ? dataManager.getItemDetails(hrid) : null;
            if (!itemDetails?.enhancementCosts?.length) {
                status.textContent = 'Enter a valid enhanceable item name.';
                return;
            }
            if (protectFrom === 1) {
                status.textContent = 'Choose no protection (0) or protect from at least +2.';
                return;
            }

            const enhancingParams = getEnhancingParams();
            const enhancementModel = buildEnhancementModel(hrid, {
                enhancingLevel: enhancingParams.enhancingLevel,
                houseLevel: enhancingParams.houseLevel,
                toolBonus: enhancingParams.toolBonus,
                speedBonus: enhancingParams.speedBonus,
                itemLevel: itemDetails.itemLevel || 1,
                targetLevel,
                startLevel,
                protectFrom,
                blessedTea: enhancingParams.teas.blessed,
                teas: enhancingParams.teas,
                guzzlingBonus: enhancingParams.guzzlingBonus,
                blessedTeaBonus: enhancingParams.blessedTeaBonus,
                conservation: enhancingParams.conservation,
            });
            if (enhancementModel?.error === 'incomplete-prices') {
                status.textContent =
                    'Cannot estimate risk: an enhancement material, protection item or tea has no known price.';
                return;
            }
            if (!enhancementModel) {
                status.textContent = 'Could not build an enhancement model for these parameters.';
                return;
            }
            maxSinglePossibleLoss = enhancementModel.maxSinglePossibleLoss;
            simModel = {
                type: 'levelWalk',
                startingBalance,
                trials,
                maxSteps: MAX_STEPS,
                rngSeed,
                perLevelOutcomeDistributions: enhancementModel.perLevelOutcomeDistributions,
                targetLevel,
                startLevel,
            };
            detailInfo = {
                mode: 'enhancement',
                perLevelOutcomeDistributions: enhancementModel.perLevelOutcomeDistributions,
                costPerAttempt: enhancementModel.costPerAttempt,
                teaCostPerAttempt: enhancementModel.teaCostPerAttempt,
                protectionCostOnFailure: enhancementModel.protectionCostOnFailure,
                protectionKeepChance: enhancementModel.protectionKeepChance,
                startLevel,
                targetLevel,
            };
            // The game marks tradables with `isTradable: true` and leaves the field off untradable gear
            if (itemDetails.isTradable === true) {
                this._setDepthCapContext({
                    costPerAction: enhancementModel.expectedTotalCost,
                    // The run produces the +targetLevel variant, so only that variant's bid book applies
                    items: [{ itemHrid: hrid, enhancementLevel: targetLevel, quantityPerAction: 1 }],
                });
            } else {
                detailInfo.untradeableOutput = itemDetails.name || hrid.split('/').pop();
            }
        }

        const simResult = await simulateRuinAsync(simModel);
        // Torn down, re-run, or logged into another character while the simulation ran: the panel
        // this run was drawing into (and the context it published) is not this run's any more
        if (
            generation !== this.runGeneration ||
            this.panel !== panelAtStart ||
            this._currentCharacterId() !== characterAtStart
        ) {
            // Same panel, different character (no teardown ran): it would otherwise read
            // "Calculating…" forever. A newer run or a torn-down panel needs nothing.
            if (generation === this.runGeneration && this.panel === panelAtStart) status.textContent = '';
            return;
        }
        const minActions = minActionsForNonZeroRisk(startingBalance, maxSinglePossibleLoss);
        this._renderResults(results, simResult, minActions);
        if (optimalCommit) {
            this._renderOptimalCommit(results, optimalCommit);
        } else {
            results.insertAdjacentHTML(
                'beforeend',
                `<div style="margin-top:10px; margin-bottom:6px; color:#888; font-size:11px;">
                    Optimal share of cash to commit: not applicable — enhancing has no revenue
                    distribution to size a bet against, only a fixed cost toward the target level.
                    Use the ruin probability above instead.
                </div>`
            );
        }
        this._renderDepthCapTrackingNote(results, detailInfo);
        this._renderDetails(results, detailInfo, startingBalance, maxSinglePossibleLoss, minActions);
        const capped = asked > trials ? ` (the maximum; ${formatWithSeparator(asked)} set)` : '';
        status.textContent = `${formatWithSeparator(trials)} trials simulated${capped}.`;
    }

    /**
     * Depth-cap tracking items for chest mode, charging each drop its share of costPerAction by
     * its share of total expected value rather than the whole action cost - no single drop of a
     * multi-output chest recoups the whole cost, so charging it to each meant the widget never
     * showed. Collapses to the full cost for a single tracked item. Unpriced drops are excluded
     * (a zero-EV item would get a zero cost share and falsely look like unlimited depth).
     * @param {Array} dropBreakdown - expectedValueCalculator.getDropBreakdown() output.
     * @param {number} costPerAction
     * @returns {Array<{itemHrid: string, enhancementLevel: number, quantityPerAction: number, costShare: number}>}
     */
    _chestDepthCapItems(dropBreakdown, costPerAction) {
        const tracked = dropBreakdown.filter((d) => d.dropRate > 0 && d.avgCount > 0 && d.hasPriceData);
        const totalEV = tracked.reduce((sum, d) => sum + d.expectedValue, 0);
        return tracked.map((d) => ({
            itemHrid: d.itemHrid,
            enhancementLevel: 0,
            quantityPerAction: d.avgCount * d.dropRate,
            costShare: totalEV > 0 ? costPerAction * (d.expectedValue / totalEV) : costPerAction,
        }));
    }

    /**
     * Recover the raw per-attempt output quantity for each item a Transmute attempt can produce,
     * for market-depth-cap.js - main branches are conditional on success (successRate * dropRate),
     * bonus drops (essence/rare) are independent per-attempt Bernoulli events already unconditional.
     * Also attributes costPerAction by each item's share of total expected value, as for chests;
     * branch/bonus `payout` is per occurrence, so it is multiplied back by its own trigger
     * probability to recover the item's per-action EV.
     * @param {Object} breakdown - alchemyModel.breakdown from buildAlchemyTransmuteModel().
     * @param {number} costPerAction
     * @returns {Array<{itemHrid: string, enhancementLevel: number, quantityPerAction: number, costShare: number}>}
     */
    _alchemyDepthCapItems(breakdown, costPerAction) {
        const candidates = [];
        // A self-return branch is not sold (no market item to track), but getting the input back
        // offsets the cost, so its value still counts in the denominator the shares are taken from
        let selfReturnEV = 0;
        for (const branch of breakdown.mainBranches) {
            if (branch.isSelfReturn && branch.count > 0) {
                const value = branch.payout * breakdown.successRate * branch.dropRate;
                if (value > 0) selfReturnEV += value;
                continue;
            }
            if (!(branch.count > 0)) continue;
            candidates.push({
                itemHrid: branch.itemHrid,
                quantityPerAction: breakdown.successRate * branch.dropRate * branch.count,
                expectedValue: branch.payout * breakdown.successRate * branch.dropRate,
            });
        }
        for (const bonus of breakdown.bonusDrops) {
            if (!(bonus.count > 0)) continue;
            candidates.push({
                itemHrid: bonus.itemHrid,
                quantityPerAction: bonus.dropRate * bonus.count,
                expectedValue: bonus.payout * bonus.dropRate,
            });
        }

        const tracked = candidates.filter((c) => c.expectedValue > 0);
        const totalEV = tracked.reduce((sum, c) => sum + c.expectedValue, 0) + selfReturnEV;
        return tracked.map((c) => ({
            itemHrid: c.itemHrid,
            enhancementLevel: 0,
            quantityPerAction: c.quantityPerAction,
            costShare: totalEV > 0 ? costPerAction * (c.expectedValue / totalEV) : costPerAction,
        }));
    }

    /**
     * Possible Transmute outputs whose sell price couldn't be resolved when the profit calc ran,
     * so they were silently excluded from breakdown.mainBranches and therefore aren't covered by
     * the "Sell depth" widget — surfaced here so that gap is visible rather than looking
     * identical to "the depth-cap feature isn't working."
     * @param {string} hrid - Item being transmuted.
     * @param {Object} breakdown - alchemyModel.breakdown from buildAlchemyTransmuteModel().
     * @returns {string[]} Display names of untracked possible outputs.
     */
    _findUntrackedAlchemyOutputs(hrid, breakdown) {
        const rawTable = dataManager.getItemDetails(hrid)?.alchemyDetail?.transmuteDropTable || [];
        const trackedHrids = new Set(breakdown.mainBranches.map((b) => b.itemHrid));

        const untracked = [];
        for (const drop of rawTable) {
            if (!(drop.dropRate > 0) || drop.itemHrid === hrid || trackedHrids.has(drop.itemHrid)) continue;
            untracked.push(dataManager.getItemDetails(drop.itemHrid)?.name || drop.itemHrid.split('/').pop());
        }
        return untracked;
    }

    /**
     * Renders the closed-form "optimal share of cash to commit" figures (see
     * utils/optimal-bankroll-share.js) — a quick variance-based cap, separate from and shown
     * alongside the Monte Carlo ruin probability above.
     */
    _renderOptimalCommit(container, optimalCommit) {
        if (!optimalCommit.hasEdge) {
            container.insertAdjacentHTML(
                'beforeend',
                `<div style="margin-top:10px; margin-bottom:6px; color:#c98;">
                    <strong>Optimal share of cash to commit:</strong> 0% — this setup has no positive
                    expected edge (E[R] ≤ 1), so sizing a bet against its variance isn't meaningful here.
                </div>`
            );
            return;
        }

        container.insertAdjacentHTML(
            'beforeend',
            `<div style="margin-top:10px;">
                <strong>Optimal share of cash to commit:</strong> ${formatPercentage(optimalCommit.fstar, 1)} of bankroll
                (${fmtGold(optimalCommit.recommendedCommit)} ≈ ${formatWithSeparator(optimalCommit.recommendedActionCount)} actions)
            </div>
            <div style="color:#888; font-size:11px; margin-bottom:6px;">
                Variance-based cap only — ignores the downward price pressure from selling your own output.
                Toollennium shows an automatic "Sell depth" estimate on each tracked output's marketplace
                order-book page, but only once you've opened that item's page in-game this session — see
                which outputs are tracked below.
            </div>`
        );
    }

    /**
     * Surfaces which items lastDepthCapContext is actually tracking for the "Sell depth" widget,
     * plus any possible outputs that couldn't be tracked (untradeable, or no sell price available
     * to check against) — without this, a missing widget on the marketplace page is indistinguishable
     * from "the feature isn't working."
     */
    _renderDepthCapTrackingNote(container, detailInfo) {
        const ctx = this.lastDepthCapContext;
        let html = '';

        if (ctx?.items?.length) {
            const names = ctx.items.map(
                (i) => dataManager.getItemDetails(i.itemHrid)?.name || i.itemHrid.split('/').pop()
            );
            html += `<div style="color:#888; font-size:11px; margin-bottom:6px;">
                Tracking "Sell depth" for: ${names.join(', ')} — open that item's order-book page in the
                marketplace to see the estimate.
            </div>`;
        }

        if (detailInfo.untrackedOutputs?.length) {
            html += `<div style="color:#c98; font-size:11px; margin-bottom:6px;">
                Not tracked (no current sell price available to check against): ${detailInfo.untrackedOutputs.join(', ')}.
            </div>`;
        }

        if (detailInfo.untradeableOutput) {
            html += `<div style="color:#888; font-size:11px; margin-bottom:6px;">
                ${detailInfo.untradeableOutput} is untradeable, so no "Sell depth" check applies.
            </div>`;
        }

        if (html) container.insertAdjacentHTML('beforeend', html);
    }

    _renderResults(container, simResult, minActions) {
        this.lastRuin = { probability: simResult.ruinProbability, trials: simResult.trials };
        const ci = wilsonConfidenceInterval(simResult.ruinCount, simResult.trials);
        const peakStep = findPeakExposureStep(simResult.ruinStepCounts);

        const lines = [];
        lines.push(
            `<strong>Ruin probability:</strong> ${formatPercentage(simResult.ruinProbability, 2)} ` +
                `(95% CI: ${formatPercentage(ci.low, 2)} – ${formatPercentage(ci.high, 2)})`
        );

        lines.push(
            `<strong>Ruin becomes possible at action:</strong> ` +
                (Number.isFinite(minActions)
                    ? formatWithSeparator(minActions)
                    : 'never (no single action can lose money)')
        );

        lines.push(
            `<strong>Peak ruin exposure at action:</strong> ` +
                (peakStep !== null ? formatWithSeparator(peakStep) : 'no ruin occurred in the simulation')
        );

        if (simResult.meanStepsToRuin !== null) {
            lines.push(
                `<strong>Average actions before ruin (when it occurs):</strong> ${formatWithSeparator(Math.round(simResult.meanStepsToRuin * 10) / 10)}`
            );
        }

        if (simResult.undecidedCount > 0) {
            lines.push(
                `<span style="color:#c98;">${formatWithSeparator(simResult.undecidedCount)} of ${formatWithSeparator(simResult.trials)} ` +
                    `trials neither ruined nor reached the target within the simulation's step cap — ` +
                    `the result may be imprecise for this very long-horizon scenario.</span>`
            );
        }

        container.innerHTML = lines.map((line) => `<div style="margin-bottom:6px;">${line}</div>`).join('');
    }

    /**
     * Formula line spelling out exactly how "ruin becomes possible at action N" was derived,
     * so the number in the summary above isn't a black box.
     */
    _riskFormulaLine(startingBalance, maxSinglePossibleLoss, minActions) {
        if (!Number.isFinite(minActions)) {
            return `<div>No single action can ever lose money here, so ruin never becomes possible.</div>`;
        }
        return (
            `<div><strong>Ruin becomes possible at action</strong> = ⌈starting gold ÷ max single-action loss⌉ ` +
            `= ⌈${fmtGold(startingBalance)} ÷ ${fmtGold(maxSinglePossibleLoss)}⌉ = ${formatWithSeparator(minActions)}</div>`
        );
    }

    _renderDetails(container, detailInfo, startingBalance, maxSinglePossibleLoss, minActions) {
        let html;
        if (detailInfo.mode === 'chest') {
            html = this._chestDetailsHTML(detailInfo, startingBalance, maxSinglePossibleLoss, minActions);
        } else if (detailInfo.mode === 'alchemy') {
            html = this._alchemyDetailsHTML(detailInfo, startingBalance, maxSinglePossibleLoss, minActions);
        } else {
            html = this._enhancementDetailsHTML(detailInfo, startingBalance, maxSinglePossibleLoss, minActions);
        }
        container.insertAdjacentHTML('beforeend', html);
    }

    _chestDetailsHTML(
        { costBreakdown, dropBreakdown, minimumGuaranteedPayout },
        startingBalance,
        maxSinglePossibleLoss,
        minActions
    ) {
        const rows = [];
        if (costBreakdown.entryKey) {
            rows.push(
                `<div>Entry key (${costBreakdown.entryKey.name}): ${fmtGold(costBreakdown.entryKey.price)}</div>`
            );
        }
        if (costBreakdown.chestKey) {
            rows.push(
                `<div>Chest key (${costBreakdown.chestKey.name}): ${fmtGold(costBreakdown.chestKey.price)}</div>`
            );
        }
        rows.push(`<div><strong>Total cost per open:</strong> ${fmtGold(costBreakdown.total)}</div>`);
        rows.push(
            `<div style="margin-top:6px;">Guaranteed minimum payout per open: ${fmtGold(minimumGuaranteedPayout)} ` +
                `(the sum of every drop table entry with a 100% drop rate, at its minimum count — a real chest ` +
                `always drops at least this much, it is never actually 0)</div>`
        );
        rows.push(
            `<div><strong>Max single-action loss:</strong> ${fmtGold(maxSinglePossibleLoss)} ` +
                `= cost − guaranteed minimum payout = ${fmtGold(costBreakdown.total)} − ${fmtGold(minimumGuaranteedPayout)}</div>`
        );
        rows.push(this._riskFormulaLine(startingBalance, maxSinglePossibleLoss, minActions));
        const totalEV = dropBreakdown.reduce((sum, drop) => sum + drop.expectedValue, 0);
        // The simulation pays an unpriced drop (and an unpriceable one inside a nested container) as 0, so the
        // ruin figure and the total are a floor on the chest's value, never the whole of it: say so, as the
        // alchemy table does for its own gap
        const unpricedCount = dropBreakdown.reduce(
            (sum, drop) => sum + (drop.hasPriceData ? 0 : 1) + (drop.missingCount || 0),
            0
        );
        const unpricedNote = unpricedCount
            ? `<div style="color:#c98; margin-top:4px; font-size:11px;">${formatWithSeparator(unpricedCount)} ` +
              `${unpricedCount === 1 ? 'drop has' : 'drops have'} no market price and ` +
              `${unpricedCount === 1 ? 'is' : 'are'} counted as 0 gold, so the ruin figure and the total EV ` +
              `below are pessimistic, a floor on what this chest pays.</div>`
            : '';
        const dropRows = dropBreakdown
            .map(
                (drop) =>
                    `<tr>
                        <td style="padding:2px 6px;">${drop.itemName}${drop.dropRate === 1 ? ' (guaranteed)' : ''}</td>
                        <td style="padding:2px 6px; text-align:right;">${formatPercentage(drop.dropRate, 2)}</td>
                        <td style="padding:2px 6px; text-align:right;">${drop.avgCount}</td>
                        <td style="padding:2px 6px; text-align:right;">${
                            drop.hasPriceData ? fmtGold(drop.priceEach) : this._protectionSubstituteCellHTML(drop)
                        }</td>
                        <td style="padding:2px 6px; text-align:right;">${fmtGold(drop.expectedValue)}</td>
                    </tr>`
            )
            .join('');

        return this._wrapDetails(
            'Cost & risk details',
            rows.join('') +
                this._wrapDetails(
                    `Drop table (${dropBreakdown.length} items)`,
                    `<table style="width:100%; border-collapse:collapse; font-size:11px;">
                        <tr style="color:#888;"><th style="text-align:left;">Item</th><th>Drop rate</th><th>Avg count</th><th>Price</th><th>EV</th></tr>
                        ${dropRows}
                        <tr style="border-top:1px solid #444; font-weight:600;">
                            <td style="padding:2px 6px;" colspan="4">Total EV per open${unpricedCount ? ' (priced drops only)' : ''}</td>
                            <td style="padding:2px 6px; text-align:right;">${fmtGold(totalEV)}</td>
                        </tr>
                    </table>
                    ${unpricedNote}`,
                    true
                )
        );
    }

    /**
     * For an unpriced drop that is a known enhancement-protection substitute (e.g. a quiver usable
     * in place of a Mirror of Protection), suggest a proxy sell price taken from the universal
     * protection item, with an Apply button that saves it as a custom price override.
     * @param {Object} drop - A dropBreakdown entry with hasPriceData === false.
     * @returns {string}
     */
    _protectionSubstituteCellHTML(drop) {
        const suggestion = suggestProtectionSubstituteProxyPrice(drop.itemHrid);
        if (!suggestion) return '—';

        const viaName = dataManager.getItemDetails(suggestion.viaItemHrid)?.name || suggestion.viaItemHrid;
        return `<span style="color:#888; font-style:italic;" title="This item has no market price, but it is a known substitute for this enhancement-protection item, so it has real value - click Apply to use that as its price.">≈ ${fmtGold(suggestion.price)} via ${viaName}</span>
        <button type="button" class="mwi-ror-apply-substitute-price" data-item-hrid="${drop.itemHrid}" data-suggested-price="${suggestion.price}" style="
            margin-left:4px; font-size:10px; padding:1px 5px; cursor:pointer;
            background:${BUTTON_LOOK.quiet.rest}; border:none; border-radius:var(--radius-sm, 0.25rem); color:${GAME_COLORS.text};
        ">Apply</button>`;
    }

    _alchemyDetailsHTML({ breakdown }, startingBalance, maxSinglePossibleLoss, minActions) {
        const catalystName = breakdown.catalystHrid ? dataManager.getItemDetails(breakdown.catalystHrid)?.name : null;

        const rows = [
            `<div>Success rate: ${formatPercentage(breakdown.successRate, 2)}</div>`,
            `<div>Material cost (paid every attempt): ${fmtGold(breakdown.materialCost)}</div>`,
        ];
        if (breakdown.coinCost > 0) {
            rows.push(`<div>Coin cost (paid every attempt): ${fmtGold(breakdown.coinCost)}</div>`);
        }
        if (breakdown.teaCostPerAttempt > 0) {
            rows.push(`<div>Tea (hourly cost spread per attempt): ${fmtGold(breakdown.teaCostPerAttempt)}</div>`);
        }
        rows.push(
            catalystName
                ? `<div>Catalyst (${catalystName}, paid only on success${breakdown.conservation > 0 ? `, kept ${(breakdown.conservation * 100).toFixed(1)}% of the time` : ''}): ${fmtGold(breakdown.catalystCostOnSuccess)}</div>`
                : `<div>No catalyst used.</div>`
        );
        rows.push(
            `<div style="margin-top:6px;">The output drop table (below) is a single mutually-exclusive roll ` +
                `<em>given success</em> — each branch is its own separate outcome, not averaged together, so a ` +
                `rare high-value branch's real tail risk shows up in the simulation instead of being smoothed away.</div>`
        );
        rows.push(`<div><strong>Net on failure:</strong> ${fmtGold(breakdown.netOnFail)}</div>`);
        rows.push(`<div><strong>Max single-action loss:</strong> ${fmtGold(maxSinglePossibleLoss)}</div>`);
        rows.push(this._riskFormulaLine(startingBalance, maxSinglePossibleLoss, minActions));

        const mainRows = breakdown.mainBranches
            .map(
                (branch) =>
                    `<tr>
                        <td style="padding:2px 6px;">${dataManager.getItemDetails(branch.itemHrid)?.name || branch.itemHrid}${branch.isSelfReturn ? ' (self-return)' : ''}</td>
                        <td style="padding:2px 6px; text-align:right;">${formatPercentage(breakdown.successRate * branch.dropRate, 2)}</td>
                        <td style="padding:2px 6px; text-align:right;">${fmtGold(branch.payout)}</td>
                    </tr>`
            )
            .join('');
        const mainCoverage = breakdown.mainBranches.reduce((sum, b) => sum + b.dropRate, 0);
        const failRow = `<tr>
                        <td style="padding:2px 6px;">(failure)</td>
                        <td style="padding:2px 6px; text-align:right;">${formatPercentage(1 - breakdown.successRate, 2)}</td>
                        <td style="padding:2px 6px; text-align:right;">${fmtGold(0)}</td>
                    </tr>`;
        const gapNote =
            mainCoverage < 0.999
                ? `<div style="color:#c98; margin-top:4px; font-size:11px;">${formatPercentage(1 - mainCoverage, 1)} of the success-branch probability has no market price data and is treated as a 0-payout outcome (never inflated with a guess).</div>`
                : '';

        const bonusRows = breakdown.bonusDrops
            .map(
                (bonus) =>
                    `<tr>
                        <td style="padding:2px 6px;">${dataManager.getItemDetails(bonus.itemHrid)?.name || bonus.itemHrid}</td>
                        <td style="padding:2px 6px; text-align:right;">${formatPercentage(bonus.dropRate, 2)}</td>
                        <td style="padding:2px 6px; text-align:right;">${fmtGold(bonus.payout)}</td>
                    </tr>`
            )
            .join('');
        const bonusSection = breakdown.bonusDrops.length
            ? this._wrapDetails(
                  `Bonus drops (${breakdown.bonusDrops.length}, independent of success/fail)`,
                  `<table style="width:100%; border-collapse:collapse; font-size:11px;">
                        <tr style="color:#888;"><th style="text-align:left;">Item</th><th>Chance per attempt</th><th>Payout if hit</th></tr>
                        ${bonusRows}
                    </table>`,
                  true
              )
            : '';

        return this._wrapDetails(
            'Cost & risk details',
            rows.join('') +
                this._wrapDetails(
                    `Output drop table (${breakdown.mainBranches.length} branches, one roll given success)`,
                    `<table style="width:100%; border-collapse:collapse; font-size:11px;">
                        <tr style="color:#888;"><th style="text-align:left;">Outcome</th><th>Chance per attempt</th><th>Payout if hit</th></tr>
                        ${failRow}
                        ${mainRows}
                    </table>
                    ${gapNote}`,
                    true
                ) +
                bonusSection
        );
    }

    _enhancementDetailsHTML(
        {
            perLevelOutcomeDistributions,
            costPerAttempt,
            teaCostPerAttempt = 0,
            protectionCostOnFailure,
            protectionKeepChance = 0,
            startLevel,
            targetLevel,
        },
        startingBalance,
        maxSinglePossibleLoss,
        minActions
    ) {
        const rows = perLevelOutcomeDistributions
            .map((outcomes, level) => {
                // The first outcome is the failure that spends its protection; Conservation adds a second failure
                // (protection kept) after it, so the success rate is the chance of moving up, not 1 - failure.prob
                const [failure] = outcomes;
                const successRate = outcomes.reduce((sum, o) => sum + (o.nextLevel > level ? o.prob : 0), 0);
                const isProtected = failure.net !== -costPerAttempt;
                return `<tr>
                    <td style="padding:2px 6px;">+${level} → +${level + 1}</td>
                    <td style="padding:2px 6px; text-align:right;">${formatPercentage(successRate, 2)}</td>
                    <td style="padding:2px 6px; text-align:right;">${fmtGold(costPerAttempt)}</td>
                    <td style="padding:2px 6px; text-align:right;">+${failure.nextLevel}</td>
                    <td style="padding:2px 6px; text-align:right;">${isProtected ? fmtGold(protectionCostOnFailure) : '—'}</td>
                </tr>`;
            })
            .join('');

        const rows2 = [
            `<div><strong>Cost per attempt (materials${teaCostPerAttempt > 0 ? ' and tea' : ''}, every attempt):</strong> ${fmtGold(costPerAttempt)}</div>`,
        ];
        if (teaCostPerAttempt > 0) {
            rows2.push(`<div>Tea (hourly cost spread per attempt): ${fmtGold(teaCostPerAttempt)}</div>`);
        }
        if (protectionCostOnFailure > 0) {
            rows2.push(
                `<div><strong>Protection cost (charged only on a protected failure):</strong> ${fmtGold(protectionCostOnFailure)}</div>`
            );
            if (protectionKeepChance > 0) {
                rows2.push(
                    `<div><strong>Conservation:</strong> the protection is kept ${formatPercentage(protectionKeepChance, 1)} of the time</div>`
                );
            }
        }
        rows2.push(
            `<div style="margin-top:6px;"><strong>Max single-action loss:</strong> ${fmtGold(maxSinglePossibleLoss)} ` +
                `(worst case: an attempt fails at a protected level)</div>`
        );
        rows2.push(this._riskFormulaLine(startingBalance, maxSinglePossibleLoss, minActions));

        return this._wrapDetails(
            `Cost & risk details (levels +${startLevel} to +${targetLevel})`,
            rows2.join('') +
                this._wrapDetails(
                    `Per-level success rates & costs (${perLevelOutcomeDistributions.length} levels)`,
                    `<table style="width:100%; border-collapse:collapse; font-size:11px;">
                        <tr style="color:#888;"><th style="text-align:left;">Attempt</th><th>Success</th><th>Cost</th><th>Fail →</th><th>Protection cost</th></tr>
                        ${rows}
                    </table>`,
                    true
                )
        );
    }

    _wrapDetails(summary, innerHTML, nested = false) {
        const margin = nested ? 'margin-top:6px;' : 'margin-top:10px; border-top:1px solid #333; padding-top:8px;';
        const summaryColor = nested ? '#aaa' : '#e05c5c';
        return `<details style="${margin}">
            <summary style="cursor:pointer; color:${summaryColor}; font-weight:600; font-size:${nested ? '11px' : '12px'};">${summary}</summary>
            <div style="margin-top:8px; padding-left:4px;">${innerHTML}</div>
        </details>`;
    }

    disable() {
        this.runGeneration++;
        this.lastRuin = null;
        this._clearDepthCapContext();
        unregisterCommand('Risk of Ruin');
        this.timerRegistry.clearAll();
        this.tabUnregister?.();
        this.tabUnregister = null;
        this.detachDrag?.();
        this.detachDrag = null;
        this.detachResize?.();
        this.detachResize = null;
        this.minimizeCtl?.destroy();
        this.minimizeCtl = null;
        if (this.panel) {
            unregisterFloatingPanel(this.panel);
            this.panel.remove();
            this.panel = null;
        }
        this.tabButton?.remove();
        this.tabButton = null;
        this.launcher?.remove();
        this.launcher = null;
        document.getElementById(LAUNCHER_ID)?.remove();
        document.getElementById(TAB_ID)?.remove();
        this.panelOpen = false;
        this.isInitialized = false;
    }
}

const riskOfRuinUI = new RiskOfRuinUI();
riskOfRuinUI.setupSettingListener();
export default riskOfRuinUI;
