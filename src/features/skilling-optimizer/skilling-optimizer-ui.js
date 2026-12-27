/**
 * Skilling Simulator UI
 * Injects a "Optimizer" tab next to Loadouts in the character panel.
 * Lets the user configure equipment + teas (optionally loading from a saved loadout),
 * pick which actions to include, and simulate XP/hr + Gold/hr.
 */

import config from '../../core/config.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import {
    evaluateSetup,
    helpsSkill,
    getSkillActionsForDisplay,
    getItemsForSlot,
    getAlchemyItemOptions,
    getSkillDrinkItems,
    getPlayerSkillLevel,
    optimizeSkill,
    findOptimalTeas,
    calculateSlotUpgradeCost,
    buildAchievableEquipment,
    SKILL_NAMES,
    SKILLING_LOCATIONS,
    SLOT_DISPLAY_NAMES,
    SKILL_TOOL_LOCATION,
} from './skilling-optimizer-engine.js';
import { rankHouseRoomUpgrades, compareHouseRoiRows } from '../../utils/house-roi.js';
import { vendorPriceNote } from '../../utils/house-cost-calculator.js';
import { formatKMB, timeReadable } from '../../utils/formatters.js';
import { buildEnhancementLevelMap } from '../../utils/loadout-scraper.js';
import { dataManager as sharedDataManager } from '../../utils/bundle-bridge.js';
import { registerOptimizerOpener } from '../../utils/optimizer-bridge.js';
import { ensureCharacterPanelOpen, findVisibleOwnTab } from '../../utils/character-panel.js';
import { showToast } from '../../utils/toast.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_FRAME, styleGameButton } from '../../utils/game-look.js';
import { maxEnhancementLevel, maxLevel } from '../../utils/game-maximums.js';
import {
    BELT_LOCATION,
    attachTalismanBonuses,
    resolveLoadoutTalismans,
    talismanBonusesOf,
    talismanIdsAfterLoadout,
} from '../../utils/talisman-bonuses.js';
import { liquidityMarkerHtml, prefetchLiquidity, sellsFromProfitData } from '../../utils/liquidity-cap.js';
import { ALCHEMY_PICKS, buysFromProfitData } from '../../utils/alchemy-buys.js';
import { heldCoversBuy } from '../../utils/held-stock.js';
import { gearAbovePlannedLevel, gearRemovedNote } from './skilling-gear-level.js';
import {
    WORN_GEAR,
    WORN_GEAR_LABEL,
    defaultSetupKey,
    findLoadout,
    fitToLevel,
    loadoutKey,
    loadoutStore,
    setupFor,
    setupSignature,
    wornByAnotherLoadout,
} from './skilling-setup.js';
import {
    ALCHEMY_ACTION_TYPES,
    AlchemyBasis,
    SOURCE_LABELS,
    actionTypeName,
    canRun,
    describeContext,
} from './alchemy-basis.js';
import alchemyBestItems, { unknownVolumeItems } from '../alchemy/alchemy-best-items.js';
import { SkillingTalismanSection, skillingTalismansAvailable } from '../talismans/skilling-talisman-section.js';
import { mutationsTouchSelector } from '../../utils/mutation-filter.js';
import { followAnchorOnScroll } from '../../utils/follow-anchor.js';

// Shown next to a Gold/hr figure that counts an action whose score leans on an item with no
// price data — mirrors actionHasUnpricedMaterials in tea-optimizer.js. The tea-recommendation
// popup uses the same wording so a player sees one consistent warning across surfaces.
const UNPRICED_WARNING_TITLE = 'Leans on an unpriced material — gold figures treat it as free';

/** Hover text for an XP/hr figure in which some action's upgrade item is crafted */
const UPGRADE_CRAFTS_XP_TITLE =
    'When an upgrade item is cheaper to craft than to buy, crafting it is counted as gold/hr counts it: its time, ' +
    'and the XP of its crafts in this skill';

// The Equipment Progression's gold figures (each row's gold gain, its Payback, the gold sorts)
// when the skill's actions lean on an item with no market quote. The scorers charge an unpriced
// input as free (the cost is understated) and value an unpriced product or drop at nothing; an
// item priced only from the value map is charged that estimate, which no order stands behind.
const UNPRICED_INPUT_GOLD_WARNING =
    'An input has no market quote: unpriced, it is counted as free and its cost is understated ' +
    '(an estimated price is a guess), so gold gains and Payback read better than they are';
const UNPRICED_OUTPUT_GOLD_WARNING =
    'A product or drop has no market quote: unpriced, it is counted as worth nothing (an estimated ' +
    'price is a guess), so gold gains read lower than they are';

// Alchemy prices one item, its catalyst, its teas and everything it yields; any of them can be the unpriced one
const UNPRICED_ALCHEMY_WARNING =
    'Something this Alchemy item uses or yields has no market price, so gold gains and Payback are not reliable';

/**
 * The warning the Equipment Progression's gold figures carry, if any.
 * @param {Object} result - optimizeSkill() result
 * @returns {string|null}
 */
function unpricedGoldWarning(result) {
    if (!result?.goldHasMissingPrices) return null;
    if (result.skill === 'Alchemy') return UNPRICED_ALCHEMY_WARNING;
    return result.goldHasUnpricedInputs ? UNPRICED_INPUT_GOLD_WARNING : UNPRICED_OUTPUT_GOLD_WARNING;
}

// Shown once above the Equipment Progression when at least one recommendation could not be
// priced. Costing an unpriceable upgrade at zero would make it look free (and unbeatable on
// every value ratio), so those rows say so and carry no cost, ratio, or payback at all.
const UNPRICED_COST_WARNING = 'Some upgrades have no market price — those rows show no cost or payback';

// Equipment Progression sort control. 'value' follows the skill's own optimization goal — XP/hr
// bought per gold for XP-goal skills, payback time for Gold-goal gathering skills — so the
// default view leads with the metric the panel is already optimizing for.
const SORT_MODES = [
    { value: 'value', label: 'Best Value' },
    { value: 'payback', label: 'Payback (fastest)' },
    { value: 'cost', label: 'Cost (cheapest)' },
    { value: 'xpGain', label: 'XP Gain %' },
    { value: 'goldGain', label: 'Gold Gain %' },
    { value: 'xpRatio', label: 'G/0.01% Exp/Hr (cheapest)' },
    { value: 'profitRatio', label: 'G/0.01% Profit (cheapest)' },
    { value: 'slot', label: 'Slot Order' },
];

// House Rooms board sort control. The same three modes the Equipment Progression offers,
// meaning the same three things - a room level and a gear upgrade are the same kind of
// purchase, and a player reading both boards should not have to learn two vocabularies.
const HOUSE_SORT_MODES = SORT_MODES.filter((mode) => ['value', 'payback', 'cost'].includes(mode.value));

// Said once under the board, because it qualifies every payback figure on it: the gold/hr a
// room level buys is only collected while you keep running that skill.
const HOUSE_PAYBACK_NOTE =
    'Payback assumes you keep running that skill. Rooms are ranked for the skills in your action queue only.';

// Said under the board when a row carries `≥`
const HOUSE_VENDOR_NOTE =
    '≥: a material has no market price and is counted at vendor price. Sorting uses these figures, so such a ' +
    'level may rank better than it should.';

const TAB_CLASS = 'toolasha-skilling-opt-tab';
const PANEL_CLASS = 'toolasha-skilling-opt-panel';
const HIDE_CLASS = 'toolasha-opt-hide-content';
const RESULT_ROW_CLASS = 'toolasha-opt-result-row';
const RESULT_FIGURES_CLASS = 'toolasha-opt-result-figures';

const STYLE_EL = document.createElement('style');
// On a phone an Optimize row stacks: the item, then its gain, then its cost and payback, each wrapping. On one
// line they ran past the panel. `!important` outranks the rows' own inline styles
STYLE_EL.textContent = `.${HIDE_CLASS} [class*="TabsComponent_tabPanelsContainer"] { display: none !important; }
@media (max-width: 480px) {
    .${RESULT_ROW_CLASS} { flex-wrap: wrap !important; row-gap: 1px !important; }
    .${RESULT_ROW_CLASS} > .${RESULT_FIGURES_CLASS} {
        display: block !important;
        flex: 1 0 100% !important;
        min-width: 0 !important;
        margin-left: 0 !important;
        white-space: normal !important;
    }
}`;

class SkillingSimulatorUI {
    constructor() {
        this.tabBtn = null;
        this.panel = null;
        this.isActive = false;
        this._generation = 0;
        this.watcher = null;
        this.contentParent = null;

        // Mode
        this.currentMode = 'simulator'; // 'simulator' | 'optimizer'
        this.lastOptimizerResult = null;
        // What the drawn result was drawn with, so a rebuilt panel shows it whole
        this._optimizerDrawn = null;
        // What each mode starts from: a loadout's key, WORN_GEAR, or null for "no loadout" (skilling-setup.js). The
        // Talismans section ranks on the Simulator's. Until the player chooses, both follow the skill's default
        this.compareKey = null;
        this._compareChosen = false;
        this.simLoadoutKey = null;
        this._simChosen = false;
        this._simAppliedSignature = null;
        this._onLoadoutsChanged = () => this._followDefaultSetups();
        this.optimizerSortMode = 'value';
        this.houseSortMode = 'value';
        // The Alchemy item chosen by hand, in both modes; null follows the running action, then the best item now
        this.alchemyItemOverride = null;
        this.alchemyGoal = 'gold';
        this._alchemyBasis = new AlchemyBasis();
        this._renderAlchemyRow = null;

        // Simulator state
        this.currentSkill = 'Woodcutting';
        this.currentLevel = 1;
        this.equipment = new Map(); // locationHrid → { itemHrid, enhancementLevel }
        this.teas = [null, null, null];
        this.selectedActionHrids = null; // null = all available
        // The line saying which worn pieces were taken off for the planned level ('' when none were)
        this._gearNote = '';

        // UI element refs (updated in place without rebuilding panel)
        this._slotBtns = new Map(); // locationHrid → { nameBtn, enhInput, clearBtn }
        this._teaBtns = []; // [{ nameBtn, clearBtn }, ...]
        this._actionBtn = null;
        this._actionBtnGetLabel = null;
        this._resultsArea = null;
        this._picker = null;
        this._pickerCleanup = null;
        // The Talismans section (`skillingOptimizer_talismans`): kept across panel rebuilds
        this._talismanSection = null;
    }

    initialize() {
        if (this.isInitialized) return;
        this.isInitialized = true;
        this.currentLevel = getPlayerSkillLevel(this.currentSkill);
        this._watchLoadouts();
        this.watcher = createMutationWatcher(
            document.body,
            (mutations) => {
                if (!mutationsTouchSelector(mutations, '[role="tablist"]')) return;
                this._syncTabs();
            },
            { childList: true, subtree: true }
        );
        this._tryInjectTabButton();
        // Skill pages offer "Open in Optimizer" only while this is registered
        this._unregisterOpener?.();
        this._unregisterOpener = registerOptimizerOpener({
            supports: (skillHrid) => this._skillNameForHrid(skillHrid) !== null,
            open: (skillHrid, actionHrid) => this.openForSkill(skillHrid, actionHrid),
        });
        // Turning the Talismans section on or off redraws an open panel
        this._unsubscribeTalismans?.();
        this._unsubscribeTalismans = config.onSettingChange?.('skillingOptimizer_talismans', () => {
            if (this.isActive && this.panel) this._rebuildPanel();
        });
    }

    // -------------------------------------------------------------------------
    // The skill's own loadout
    // -------------------------------------------------------------------------

    /** Hear about loadouts loading or changing. Safe to repeat: the store drops its listeners when it is turned off */
    _watchLoadouts() {
        const store = loadoutStore();
        store.offUpdate?.(this._onLoadoutsChanged);
        store.onUpdate?.(this._onLoadoutsChanged);
        if (store.snapshotsReady === false) this._followOnceReady(store);
    }

    /** The first read of the saved loadouts tells its listeners nothing, so a panel opened before it asks */
    async _followOnceReady(store) {
        const generation = this._generation;
        const characterId = this._currentCharacterId();
        await store.whenReady?.();
        if (generation !== this._generation || characterId !== this._currentCharacterId()) return;
        this._followDefaultSetups();
    }

    /**
     * Put the skill's default loadout (else the worn gear) in each mode the player has not chosen for.
     * @returns {boolean} Whether anything moved
     */
    _applyDefaultSetups() {
        if (this._simChosen && this._compareChosen) return false;
        const key = defaultSetupKey(this.currentSkill);
        let moved = false;
        if (!this._compareChosen && this.compareKey !== key) {
            this.compareKey = key;
            moved = true;
        }
        if (this._simChosen) return moved;
        const setup = setupFor(key, this.currentSkill);
        const signature = `${this.currentSkill}|${key}|${setupSignature(setup)}`;
        if (signature === this._simAppliedSignature) return moved;
        this._simAppliedSignature = signature;
        this.simLoadoutKey = key;
        this._wearSetup(setup);
        return true;
    }

    /** The loadouts changed under an open panel. A closed one looks again when it opens */
    _followDefaultSetups() {
        if (!this.isActive || !this.panel) return;
        if (this._applyDefaultSetups()) this._rebuildPanel();
    }

    /** Another skill: both modes go back to following its default, and nothing of the old one stays */
    _forgetSetupChoices() {
        this._compareChosen = false;
        this._simChosen = false;
        this._simAppliedSignature = null;
    }

    /**
     * The Simulator's rows become this setup, less what the planned level cannot wear.
     * @param {{equipment: Map, teas: Array<string|null>}|null} setup - Null empties them
     */
    _wearSetup(setup) {
        this.equipment = setup?.equipment ?? new Map();
        this.teas = setup?.teas ?? [null, null, null];
        this._takeOffGearAbovePlannedLevel();
    }

    /** The player changed a row by hand: the default no longer replaces it */
    _simEdited() {
        this._simChosen = true;
        this._notifyTalismans();
    }

    // -------------------------------------------------------------------------
    // Tab injection
    // -------------------------------------------------------------------------

    /**
     * Every tab strip with a Loadouts tab. The game draws the character panel twice on a phone (a hidden side
     * copy, and one inside the main panel while My Stuff is open), so there can be two.
     * @returns {HTMLElement[]}
     */
    _findTabLists() {
        return [...document.querySelectorAll('[role="tablist"]')].filter((tl) =>
            [...tl.querySelectorAll('[role="tab"]')].some((tab) => tab.textContent.trim().startsWith('Loadouts'))
        );
    }

    /** @returns {HTMLElement|null} The strip our tab is in, else the first strip with a Loadouts tab */
    _findTabList() {
        const own = this.tabBtn?.isConnected ? this.tabBtn.closest('[role="tablist"]') : null;
        return own ?? this._findTabLists()[0] ?? null;
    }

    /**
     * The tab strips changed. A strip that was replaced in the same change (a re-render) gets our tab back and
     * keeps the Optimizer open; one that simply left (the phone's main-panel copy, when My Stuff is closed) ends
     * the Optimizer's open state, so mounting the panel again shows the game's own default tab.
     */
    _syncTabs() {
        const stranded = this.tabBtn && !this.tabBtn.isConnected ? this.tabBtn : null;
        this._tryInjectTabButton();
        if (stranded && this.tabBtn === stranded) {
            this._deactivatePanel();
            this.tabBtn = null;
        }
    }

    /**
     * Make a tab the one the Optimizer lives in, un-highlighting the one in the other copy of the panel.
     * @param {HTMLElement} btn - Our tab in one copy of the panel
     */
    _setTabBtn(btn) {
        const previous = this.tabBtn;
        if (previous && previous !== btn) {
            previous.classList.remove('Mui-selected');
            previous.setAttribute('aria-selected', 'false');
        }
        this.tabBtn = btn;
    }

    _tryInjectTabButton() {
        for (const tabList of this._findTabLists()) this._injectTabInto(tabList);
    }

    _injectTabInto(tabList) {
        if (tabList.querySelector(`.${TAB_CLASS}`)) return;

        const existingTab = tabList.querySelector('[role="tab"]');
        const btn = document.createElement('button');
        btn.className = `${TAB_CLASS} ${existingTab ? existingTab.className.replace(/Mui-selected/g, '').trim() : ''}`;
        btn.setAttribute('role', 'tab');
        btn.setAttribute('type', 'button');
        btn.textContent = 'Optimizer';
        btn.style.minWidth = 'auto';
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            // The copy of the panel the player is looking at is the one to build in
            this._setTabBtn(btn);
            this._activatePanel();
        });

        const loadoutsTab = [...tabList.querySelectorAll('[role="tab"]')].find((t) =>
            t.textContent.trim().startsWith('Loadouts')
        );
        if (loadoutsTab?.nextSibling) tabList.insertBefore(btn, loadoutsTab.nextSibling);
        else tabList.appendChild(btn);
        // A second copy's tab never takes over from one that is on screen (opening My Stuff on a desktop must not
        // pull an open Optimizer out of the side panel)
        const takesOver = !this.tabBtn?.isConnected || this.tabBtn.getClientRects().length === 0;
        if (takesOver) this._setTabBtn(btn);

        const scroller = tabList.parentElement;
        if (scroller?.className?.includes('MuiTabs-scroller')) scroller.style.overflow = 'auto';

        for (const tab of tabList.querySelectorAll(`[role="tab"]:not(.${TAB_CLASS})`)) {
            tab.addEventListener('click', (e) => this._deactivatePanel(e.currentTarget));
        }

        if (this.isActive && takesOver) this._activatePanel();
    }

    /**
     * The Optimizer's name for a skill hrid, or null when it has no view for it.
     * @param {string} skillHrid - e.g. `/skills/woodcutting`
     * @returns {string|null}
     */
    _skillNameForHrid(skillHrid) {
        return SKILL_NAMES.find((name) => `/skills/${name.toLowerCase()}` === skillHrid) ?? null;
    }

    /**
     * Show the Optimizer on a skill: open the character panel if it is closed, select this tab, switch to
     * the skill and preselect one action (the given one if the skill offers it, else the skill's first).
     * @param {string} skillHrid - e.g. `/skills/woodcutting`
     * @param {string|null} [actionHrid] - Action to preselect
     * @returns {Promise<boolean>} Whether the Optimizer is now showing
     */
    async openForSkill(skillHrid, actionHrid = null) {
        const skillName = this._skillNameForHrid(skillHrid);
        if (!skillName) return false;

        // A disable or character switch while we wait must not be undone by this call afterwards
        const generation = this._generation;
        const characterId = this._currentCharacterId();
        const stale = () => generation !== this._generation || characterId !== this._currentCharacterId();
        // Pressing opens the panel and mounts its tab strip; the body watcher then injects our tab. Which tab is
        // the one on screen decides everything: a tab in a hidden copy of the panel would be selected unseen
        const opened = ensureCharacterPanelOpen();
        let visibleTab = findVisibleOwnTab();
        if (!visibleTab) {
            if (opened) visibleTab = await this._waitForVisibleTab(stale);
            else {
                this._tryInjectTabButton();
                visibleTab = findVisibleOwnTab();
            }
        }
        if (stale()) return false;
        if (!visibleTab) {
            showToast('Open the character panel, then the Optimizer tab: it could not be opened from here.', {
                kind: 'warn',
            });
            return false;
        }
        this._setTabBtn(visibleTab);

        const changed = this.currentSkill !== skillName;
        this.currentSkill = skillName;
        if (changed) {
            this.currentLevel = getPlayerSkillLevel(skillName);
            this.teas = [null, null, null];
            this._forgetSetupChoices();
            this.lastOptimizerResult = null;
        }
        const available = getSkillActionsForDisplay(skillName, this.currentLevel, this.equipment).filter(
            (action) => action.available
        );
        const chosen = available.find((action) => action.hrid === actionHrid) ?? available[0] ?? null;
        // Alchemy's actions are ways to use an item, not things to make: with none running, all of them stay open to
        // the best item
        const everyAction = skillName === 'Alchemy' && chosen?.hrid !== actionHrid;
        this.selectedActionHrids = chosen && !everyAction ? new Set([chosen.hrid]) : null;
        // _activatePanel builds a fresh panel whether the tab was open on another tab or on this one
        this._activatePanel();
        return true;
    }

    /**
     * Wait (bounded) for a copy of the character panel to be on screen with our tab in it.
     * @returns {Promise<HTMLElement|null>}
     */
    async _waitForVisibleTab(stale = () => false) {
        for (let i = 0; i < 20; i++) {
            if (stale()) return null;
            this._tryInjectTabButton();
            const tab = findVisibleOwnTab();
            if (tab) return tab;
            await new Promise((resolve) => setTimeout(resolve, 150));
        }
        return null;
    }

    /** @returns {string|null} The character this Optimizer is serving right now */
    _currentCharacterId() {
        return sharedDataManager()?.getCurrentCharacterId?.() ?? null;
    }

    _findContentContainer() {
        const tabList = this._findTabList();
        if (!tabList) return null;
        return tabList.closest('[class*="TabsComponent_tabsContainer"]')?.nextElementSibling || null;
    }

    // -------------------------------------------------------------------------
    // Activation
    // -------------------------------------------------------------------------

    _activatePanel() {
        this.isActive = true;

        if (this.tabBtn) {
            this.tabBtn.classList.add('Mui-selected');
            this.tabBtn.setAttribute('aria-selected', 'true');
        }

        const tabList = this.tabBtn?.parentElement;
        if (tabList) {
            for (const tab of tabList.querySelectorAll(`[role="tab"]:not(.${TAB_CLASS})`)) {
                tab.classList.remove('Mui-selected');
                tab.setAttribute('aria-selected', 'false');
            }
        }

        const contentContainer = this._findContentContainer();
        if (contentContainer?.parentElement) {
            // Building in another copy of the panel than last time: the old one is not left hiding its tabs
            if (this.contentParent !== contentContainer.parentElement) this.contentParent?.classList.remove(HIDE_CLASS);
            this.contentParent = contentContainer.parentElement;
            this.contentParent.classList.add(HIDE_CLASS);
        }

        this.panel?.remove();
        this._picker?.remove();
        this._picker = null;
        this._watchLoadouts();
        this._applyDefaultSetups();

        if (contentContainer) {
            this.panel = this._buildPanel();
            contentContainer.parentElement?.insertBefore(this.panel, contentContainer.nextSibling);
        }
    }

    _rebuildPanel() {
        // Our tab's copy of the panel is gone: building into whichever strip is left could land in a hidden one
        if (this.tabBtn && !this.tabBtn.isConnected) return;
        const contentContainer = this._findContentContainer();
        if (!contentContainer) return;
        this._closePicker();
        this.panel?.remove();
        this.panel = this._buildPanel();
        contentContainer.parentElement?.insertBefore(this.panel, contentContainer.nextSibling);
    }

    _deactivatePanel(clickedTab = null) {
        this.isActive = false;
        this._closePicker();
        this.panel?.remove();
        this.panel = null;
        this.contentParent?.classList.remove(HIDE_CLASS);
        this.contentParent = null;
        if (this.tabBtn) {
            this.tabBtn.classList.remove('Mui-selected');
            this.tabBtn.setAttribute('aria-selected', 'false');
        }
        if (clickedTab) {
            clickedTab.classList.add('Mui-selected');
            clickedTab.setAttribute('aria-selected', 'true');
        }
    }

    // -------------------------------------------------------------------------
    // Panel construction
    // -------------------------------------------------------------------------

    _buildPanel() {
        if (!STYLE_EL.isConnected) document.head.appendChild(STYLE_EL);
        this._slotBtns.clear();
        this._teaBtns = [];

        const panel = document.createElement('div');
        panel.className = PANEL_CLASS;
        panel.style.cssText = `
            padding: 12px;
            color: rgba(255,255,255,0.85);
            font-size: 13px;
            overflow-y: auto;
            flex: 1;
            min-height: 0;
            box-sizing: border-box;
        `;

        panel.addEventListener('click', (e) => {
            if (this._picker && !this._picker.contains(e.target)) this._closePicker();
        });

        // Mode selector
        const modeRow = document.createElement('div');
        modeRow.style.cssText = 'display: flex; gap: 6px; margin-bottom: 14px;';

        for (const [mode, label] of [
            ['simulator', 'Simulator'],
            ['optimizer', 'Optimizer'],
        ]) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.textContent = label;
            const active = this.currentMode === mode;
            styleGameButton(btn, active ? 'primary' : 'quiet', true);
            btn.style.padding = '0 14px';
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (this.currentMode !== mode) {
                    this.currentMode = mode;
                    this._rebuildPanel();
                }
            });
            modeRow.appendChild(btn);
        }
        panel.appendChild(modeRow);

        panel.appendChild(this._buildTopControls());
        this._renderAlchemyRow = null;
        if (this.currentSkill === 'Alchemy') panel.appendChild(this._buildAlchemyRow());

        if (this.currentMode === 'simulator') {
            panel.appendChild(this._buildEquipmentSection());
            panel.appendChild(this._buildTeasSection());

            const simulateBtn = document.createElement('button');
            simulateBtn.type = 'button';
            simulateBtn.textContent = 'Simulate';
            styleGameButton(simulateBtn, 'primary');
            Object.assign(simulateBtn.style, { marginTop: '12px', padding: '0 20px' });
            this._armRunButton(simulateBtn, panel, 'Simulate', 'Simulating…', async (isCurrent) => {
                if (this.currentSkill === 'Alchemy') {
                    await this._prepareAlchemy({ equipment: this.equipment, teas: this.teas }, isCurrent);
                }
                if (isCurrent()) this._runSimulation();
            });
            panel.appendChild(simulateBtn);

            const resultsArea = document.createElement('div');
            resultsArea.style.marginTop = '16px';
            panel.appendChild(resultsArea);
            this._resultsArea = resultsArea;
        } else {
            // Loadout comparison selector
            const compareRow = document.createElement('div');
            compareRow.style.cssText = 'display: flex; align-items: center; gap: 8px; margin-bottom: 8px;';
            const compareLabel = document.createElement('span');
            compareLabel.textContent = 'Compare:';
            compareLabel.style.cssText = 'color: rgba(255,255,255,0.5); font-size: 12px; width: 56px; flex-shrink: 0;';
            const compareSelect = document.createElement('select');
            compareSelect.classList.add('toolasha-select');
            compareSelect.style.cssText =
                'background: #2a2a2a; color: #fff; border: 1px solid rgba(255,255,255,0.2); border-radius: 4px; padding: 4px 8px; font-size: 12px; flex: 1; cursor: pointer;';
            this._populateLoadoutSelect(compareSelect, '— None —', this.compareKey);
            if (this.compareKey !== compareSelect.value) this.compareKey = compareSelect.value || null;
            compareSelect.addEventListener('change', () => {
                this.compareKey = compareSelect.value || null;
                this._compareChosen = true;
                this._refreshOptimizerStale();
            });
            compareRow.appendChild(compareLabel);
            compareRow.appendChild(compareSelect);
            panel.appendChild(compareRow);

            if (this.currentSkill === 'Alchemy') panel.appendChild(this._buildRankByRow());

            const optimizeBtn = document.createElement('button');
            optimizeBtn.type = 'button';
            optimizeBtn.textContent = 'Optimize';
            styleGameButton(optimizeBtn, 'primary');
            optimizeBtn.style.padding = '0 20px';

            const resultsArea = document.createElement('div');
            resultsArea.style.marginTop = '16px';

            this._armRunButton(optimizeBtn, panel, 'Optimize', 'Optimizing…', (isCurrent) =>
                this._runOptimize(resultsArea, isCurrent)
            );

            const staleNote = document.createElement('div');
            staleNote.style.cssText = 'display: none; margin-top: 8px; font-size: 11px; color: #eab308;';
            this._optimizerStaleNote = staleNote;

            panel.appendChild(optimizeBtn);
            panel.appendChild(staleNote);
            panel.appendChild(resultsArea);
            this._resultsArea = resultsArea;
            this._refreshOptimizerStale();

            if (this.lastOptimizerResult) {
                const drawn = this._optimizerDrawn?.result === this.lastOptimizerResult ? this._optimizerDrawn : null;
                this._renderOptimizerResults(
                    resultsArea,
                    this.lastOptimizerResult,
                    drawn?.stats ?? null,
                    drawn?.loadoutItemMap ?? null
                );
            }
        }

        this._mountTalismans(panel);
        return panel;
    }

    /**
     * Put the Talismans section under the panel, or take it away: the talisman tables and the
     * `skillingOptimizer_talismans` setting. The section (and a result it holds) survives a rebuild of the panel;
     * its action list follows the Optimizer's skill and selection.
     * @param {HTMLElement} panel
     */
    _mountTalismans(panel) {
        const wanted = config.getSetting('skillingOptimizer_talismans') !== false && skillingTalismansAvailable();
        if (!wanted) {
            this._talismanSection?.detach();
            this._talismanSection = null;
            return;
        }
        const box = document.createElement('div');
        box.className = 'toolasha-skilling-talismans-box';
        box.style.marginTop = '16px';
        panel.appendChild(box);
        if (!this._talismanSection) {
            this._talismanSection = new SkillingTalismanSection({
                getSkill: () => this.currentSkill,
                getSelectedActions: () => this.selectedActionHrids,
                getGearContext: () => this._talismanGearContext(),
            });
            this._talismanSection.mount(box);
        } else if (this._talismanSection.root) {
            box.appendChild(this._talismanSection.root);
            this._talismanSection.refreshActions();
        }
    }

    /**
     * Wire a Simulate or Optimize button: it says it is working, lets that paint, then runs.
     * @param {HTMLButtonElement} button
     * @param {HTMLElement} panel - The panel it belongs to
     * @param {string} label
     * @param {string} busyLabel
     * @param {function(function(): boolean): (Promise<void>|void)} run - Handed a check that is false once the panel
     *   is gone, the character changed or the level moved: whatever it was working out answers nobody any more
     */
    _armRunButton(button, panel, label, busyLabel, run) {
        button.addEventListener('click', () => {
            const characterId = this._currentCharacterId();
            const level = this.currentLevel;
            const isCurrent = () =>
                this.panel === panel && characterId === this._currentCharacterId() && level === this.currentLevel;
            button.textContent = busyLabel;
            button.disabled = true;
            requestAnimationFrame(() =>
                setTimeout(async () => {
                    try {
                        if (isCurrent()) await run(isCurrent);
                    } catch (error) {
                        console.error(`[SkillingOptimizer] ${label} failed:`, error);
                        if (isCurrent()) {
                            this._resultsArea?.replaceChildren(this._makeWarning(`${label} failed. Try again.`));
                        }
                    } finally {
                        button.textContent = label;
                        button.disabled = false;
                    }
                }, 0)
            );
        });
    }

    /**
     * Get ready to price Alchemy: work out the best item when it is needed, and look up the market volume of what the
     * item sells and of what it buys, so the figure can be held to it.
     * @param {{equipment: Map, teas: Array<string|null>}} setup
     * @param {function(): boolean} isCurrent
     */
    async _prepareAlchemy(setup, isCurrent) {
        const resolve = () => this._alchemyBasis.resolve(this.alchemyItemOverride, this.selectedActionHrids);
        if (resolve().needsRanking) {
            await this._alchemyBasis.rank(this.selectedActionHrids);
            if (!isCurrent()) return;
            this._renderAlchemyRow?.();
        }
        const { context } = resolve();
        if (!context || !alchemyBestItems.volumeCapOn()) return;
        const { alchemyProfitData } = evaluateSetup('Alchemy', setup, this.currentLevel, this.selectedActionHrids, {
            alchemyContext: context,
        });
        // A searched tea or a changed gear can pick another catalyst or tea than this setup does
        const extras = ALCHEMY_PICKS.map((itemHrid) => ({ itemHrid }));
        await prefetchLiquidity([
            ...sellsFromProfitData(alchemyProfitData),
            ...buysFromProfitData(alchemyProfitData).filter((bought) => !heldCoversBuy(bought)),
            ...extras,
        ]);
    }

    /**
     * The Optimize button: rank each slot inside the compared setup (alone, with none), then draw it.
     * @param {HTMLElement} resultsArea
     * @param {function(): boolean} isCurrent
     */
    async _runOptimize(resultsArea, isCurrent) {
        const skill = this.currentSkill;
        const level = this.currentLevel;
        const isAlchemy = skill === 'Alchemy';
        // Read before anything waits: Compare can be changed while this runs
        const setupKey = this.compareKey;
        const setupLabel = this._setupLabel(setupKey);
        const loadoutInput = this._loadoutInput();
        const setup = setupFor(setupKey, skill);
        const setupNote = setup ? fitToLevel(setup, skill, level) : '';
        if (isAlchemy) {
            await this._prepareAlchemy(setup || { equipment: new Map(), teas: [] }, isCurrent);
            if (!isCurrent()) return;
        }

        // From here on nothing waits, so every figure is for the same prices and choices, and the setup read above
        const inputs = { ...this._optimizerInputs(), loadout: loadoutInput };
        const selected = this.selectedActionHrids && new Set(this.selectedActionHrids);
        const basis = isAlchemy ? this._alchemyBasis.resolve(this.alchemyItemOverride, selected) : null;
        const volumeCap = isAlchemy && alchemyBestItems.volumeCapOn();
        const owned = buildEnhancementLevelMap();
        const result = optimizeSkill(skill, level, selected, basis?.context ?? null, {
            goal: isAlchemy ? (basis.context ? this.alchemyGoal : 'xp') : null,
            alchemySource: basis?.source ?? null,
            setup,
            ownedLevels: owned,
            volumeCap,
        });
        if (result) {
            result.setupKey = setupKey;
            result.setupLabel = setupLabel;
            result.setupNote = setupNote;
            result.alchemyReason = basis?.reason ?? '';
        }
        this.lastOptimizerResult = result;
        this._optimizerRunInputs = inputs;
        this._refreshOptimizerStale();
        resultsArea.innerHTML = '';
        if (!result) {
            if (isAlchemy) resultsArea.textContent = 'The Alchemy action and item cannot be optimized together.';
            return;
        }

        // Only what the player owns: an unavailable recommendation must not replace the gear compared
        const equipment = result.achievableEquipment ?? buildAchievableEquipment(result.slots, owned, null);
        const search = (goal) =>
            findOptimalTeas(
                skill,
                goal,
                null,
                null,
                null,
                // Teas are compared on the figure shown, held to the market where it is
                result.alchemyContext && { ...result.alchemyContext, volumeCap },
                equipment,
                selected,
                level
            );
        // No Alchemy item to price means no gold answer; skip the search
        const goldResult = !isAlchemy || result.alchemyContext ? search('gold') : null;
        const stats = { xpResult: search('xp'), goldResult };
        if (isAlchemy && goldResult?.optimal) {
            const teas = goldResult.optimal.teas.map((tea) => tea.hrid);
            stats.goldFigures = evaluateSetup(skill, { equipment, teas }, level, selected, {
                alchemyContext: result.alchemyContext,
                volumeCap,
            });
        }
        const loadoutItemMap = setup?.equipment.size ? setup.equipment : null;
        this._optimizerDrawn = { result, stats, loadoutItemMap };
        this._renderOptimizerResults(resultsArea, result, stats, loadoutItemMap);
    }

    /**
     * @param {string|null} key
     * @returns {string} What a setup is called on screen
     */
    _setupLabel(key) {
        if (key === WORN_GEAR) return WORN_GEAR_LABEL;
        const snap = findLoadout(key);
        return snap ? `${snap.name}${snap.isDefault ? ' ★' : ''}` : '';
    }

    /** The Alchemy item both modes price: a searchable item, its action and level, and the best items to press */
    _buildAlchemyRow() {
        const wrap = document.createElement('div');
        wrap.className = 'toolasha-optimizer-alchemy';
        wrap.style.cssText = 'display: flex; flex-direction: column; gap: 4px; margin: 7px 0 8px;';

        const row = document.createElement('div');
        row.style.cssText = 'display: flex; align-items: center; gap: 8px;';
        const label = document.createElement('span');
        label.textContent = 'Alchemy Item:';
        label.style.cssText = 'color: rgba(255,255,255,0.5); font-size: 12px; width: 76px; flex-shrink: 0;';
        row.appendChild(label);

        const controlCss =
            'background: #2a2a2a; color: #fff; border: 1px solid rgba(255,255,255,0.2); border-radius: 4px; padding: 4px 8px; font-size: 12px; cursor: pointer;';
        const itemBtn = document.createElement('button');
        itemBtn.type = 'button';
        itemBtn.className = 'toolasha-alchemy-item';
        itemBtn.style.cssText = `${controlCss} flex: 1; min-width: 0; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`;
        row.appendChild(itemBtn);

        const typeSelect = document.createElement('select');
        typeSelect.classList.add('toolasha-select');
        typeSelect.style.cssText = `${controlCss} width: 105px; flex-shrink: 0;`;
        for (const value of ALCHEMY_ACTION_TYPES) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = actionTypeName(value);
            typeSelect.appendChild(option);
        }
        row.appendChild(typeSelect);

        const levelInput = document.createElement('input');
        levelInput.type = 'number';
        levelInput.min = '0';
        levelInput.max = String(maxEnhancementLevel());
        levelInput.title = 'Enhancement level (ignored for Transmute)';
        levelInput.style.cssText = `${controlCss} width: 44px; flex-shrink: 0; cursor: text;`;
        row.appendChild(levelInput);
        wrap.appendChild(row);

        const best = document.createElement('div');
        best.className = 'toolasha-alchemy-best';
        best.style.cssText = 'display: flex; flex-wrap: wrap; align-items: center; gap: 4px; font-size: 11px;';
        wrap.appendChild(best);

        const choose = (context) => {
            this.alchemyItemOverride = context;
            render();
            this._refreshOptimizerStale();
        };
        const render = () => {
            const chosen = this.alchemyItemOverride;
            const basis = this._alchemyBasis.resolve(chosen, this.selectedActionHrids);
            const shown = chosen || basis.context;
            if (chosen) itemBtn.textContent = this._getItemName(chosen.itemHrid) || chosen.itemHrid;
            else if (shown) {
                const name = this._getItemName(shown.itemHrid) || shown.itemHrid;
                itemBtn.textContent = `Auto: ${name} (${SOURCE_LABELS[basis.source]})`;
            } else itemBtn.textContent = 'Auto';
            itemBtn.title = basis.context ? '' : basis.reason;
            typeSelect.value = shown?.actionType || 'decompose';
            levelInput.value = String(shown?.enhancementLevel || 0);
            // On Auto they only show what the item came with
            typeSelect.disabled = !chosen;
            levelInput.disabled = !chosen;
            this._renderBestItems(best, choose);
        };

        itemBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (this._picker) {
                this._closePicker();
                return;
            }
            const pick = (itemHrid) => {
                if (!itemHrid) return choose(null);
                const context = { itemHrid, actionType: typeSelect.value, enhancementLevel: 0 };
                // An item the shown action cannot take moves to the first one that can
                const actionType = [typeSelect.value, ...ALCHEMY_ACTION_TYPES].find((type) =>
                    canRun({ ...context, actionType: type })
                );
                return choose({ ...context, actionType: actionType ?? typeSelect.value });
            };
            this._openItemPicker(
                itemBtn,
                getAlchemyItemOptions(),
                this.alchemyItemOverride?.itemHrid || null,
                pick,
                '— Auto (running action, else the best item now) —'
            );
        });
        typeSelect.addEventListener('change', () => {
            if (this.alchemyItemOverride) choose({ ...this.alchemyItemOverride, actionType: typeSelect.value });
        });
        levelInput.addEventListener('change', () => {
            const level = Math.max(0, Math.min(maxEnhancementLevel(), Number.parseInt(levelInput.value, 10) || 0));
            if (this.alchemyItemOverride) choose({ ...this.alchemyItemOverride, enhancementLevel: level });
        });

        render();
        this._renderAlchemyRow = render;
        this._rankBestItems();
        return wrap;
    }

    /** Work out the best items for the actions ticked, then show them if this row is still the one on screen */
    async _rankBestItems() {
        const render = this._renderAlchemyRow;
        if (!render) return;
        await this._alchemyBasis.rank(this.selectedActionHrids);
        if (this._renderAlchemyRow !== render) return;
        render();
        this._refreshOptimizerStale();
    }

    /**
     * The best items now, each a button that picks it.
     * @param {HTMLElement} box
     * @param {function(Object): void} choose
     */
    _renderBestItems(box, choose) {
        const line = (text) => {
            const span = document.createElement('span');
            span.style.color = 'rgba(255,255,255,0.5)';
            span.textContent = text;
            return span;
        };
        const rows = this._alchemyBasis.top(this.selectedActionHrids);
        if (!rows) {
            const failed = this._alchemyBasis.failed(this.selectedActionHrids);
            box.replaceChildren(line(failed ? 'Best items could not be worked out.' : 'Best items: working out…'));
            return;
        }
        if (!rows.length) {
            box.replaceChildren(line('Best items: none earns gold now.'));
            return;
        }
        const chosen = this.alchemyItemOverride;
        const buttons = rows.map((row) => {
            const context = { itemHrid: row.itemHrid, actionType: row.action, enhancementLevel: 0 };
            const picked =
                chosen?.itemHrid === row.itemHrid && chosen.actionType === row.action && !chosen.enhancementLevel;
            const unknown = row.volumeCheck?.marked
                ? row.volumeCheck.unknown.map((hrid) => this._getItemName(hrid))
                : [];
            const button = document.createElement('button');
            button.type = 'button';
            styleGameButton(button, picked ? 'primary' : 'quiet', true);
            Object.assign(button.style, { padding: '0 8px', fontSize: '11px' });
            button.textContent =
                `${actionTypeName(row.action)} ${row.name}: ` +
                `${formatKMB(row.profitPerHour)}/hr${unknown.length ? ' ?' : ''}`;
            button.title = [
                'Profit an hour in Best Items, with your Alchemy loadout',
                row.shopPriced ? 'bought from the shop' : '',
                row.liquidityLimit?.note || '',
                unknown.length ? `not checked against market volume: none known for ${unknown.join(', ')}` : '',
            ]
                .filter(Boolean)
                .join('; ');
            button.addEventListener('click', () => choose(context));
            return button;
        });
        box.replaceChildren(line('Best now:'), ...buttons);
    }

    /** What ranks Alchemy's gear in the Optimizer. The other skills keep their own goal */
    _buildRankByRow() {
        const row = document.createElement('div');
        row.style.cssText = 'display: flex; align-items: center; gap: 8px; margin-bottom: 8px;';
        const label = document.createElement('span');
        label.textContent = 'Rank by:';
        label.style.cssText = 'color: rgba(255,255,255,0.5); font-size: 12px; width: 56px; flex-shrink: 0;';
        const select = document.createElement('select');
        select.classList.add('toolasha-select');
        select.style.cssText =
            'background: #2a2a2a; color: #fff; border: 1px solid rgba(255,255,255,0.2); border-radius: 4px; padding: 4px 8px; font-size: 12px; flex: 1; cursor: pointer;';
        for (const [value, text] of [
            ['gold', 'Profit'],
            ['xp', 'XP'],
        ]) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = text;
            select.appendChild(option);
        }
        select.value = this.alchemyGoal;
        select.addEventListener('change', () => {
            this.alchemyGoal = select.value;
            this._refreshOptimizerStale();
        });
        row.append(label, select);
        return row;
    }

    _buildTopControls() {
        const wrap = document.createElement('div');
        wrap.style.cssText = 'display: flex; flex-direction: column; gap: 7px;';

        const makeRow = (labelText) => {
            const row = document.createElement('div');
            row.style.cssText = 'display: flex; align-items: center; gap: 8px;';
            const label = document.createElement('span');
            label.textContent = labelText;
            label.style.cssText = 'color: rgba(255,255,255,0.5); font-size: 12px; width: 56px; flex-shrink: 0;';
            row.appendChild(label);
            return row;
        };

        const inputCss = `
            background: #2a2a2a; color: #fff;
            border: 1px solid rgba(255,255,255,0.2); border-radius: 4px;
            padding: 4px 8px; font-size: 12px;
        `;

        // Skill
        const skillRow = makeRow('Skill:');
        const skillSelect = document.createElement('select');
        skillSelect.classList.add('toolasha-select');
        skillSelect.style.cssText = inputCss + ' flex: 1; cursor: pointer;';
        for (const s of SKILL_NAMES) {
            const opt = document.createElement('option');
            opt.value = s;
            opt.textContent = s;
            if (s === this.currentSkill) opt.selected = true;
            skillSelect.appendChild(opt);
        }
        skillRow.appendChild(skillSelect);
        wrap.appendChild(skillRow);

        // Level
        const levelRow = makeRow('Level:');
        const levelInput = document.createElement('input');
        levelInput.type = 'number';
        levelInput.min = '1';
        levelInput.max = String(maxLevel());
        levelInput.value = String(this.currentLevel);
        levelInput.style.cssText = inputCss + ' width: 64px;';
        levelRow.appendChild(levelInput);
        wrap.appendChild(levelRow);

        // Loadout (simulator only)
        if (this.currentMode === 'simulator') {
            const loadoutRow = makeRow('Loadout:');
            const loadoutSelect = document.createElement('select');
            loadoutSelect.classList.add('toolasha-select');
            loadoutSelect.style.cssText = inputCss + ' flex: 1; cursor: pointer;';
            this._populateLoadoutSelect(loadoutSelect, '— No loadout —', this.simLoadoutKey);
            // The loadout is gone: its rows stay, under no loadout
            this.simLoadoutKey = loadoutSelect.value || null;
            loadoutRow.appendChild(loadoutSelect);
            wrap.appendChild(loadoutRow);
            loadoutSelect.addEventListener('change', () => this._loadLoadout(loadoutSelect.value));
        }
        // Actions
        const actionsRow = makeRow('Actions:');
        actionsRow.style.position = 'relative';
        const actionBtn = document.createElement('button');
        actionBtn.type = 'button';
        actionBtn.style.cssText = inputCss + ' flex: 1; cursor: pointer; text-align: left;';

        const getActionLabel = () => {
            const all = getSkillActionsForDisplay(this.currentSkill, this.currentLevel, this.equipment);
            const avail = all.filter((a) => a.available);
            if (!this.selectedActionHrids) return `All (${avail.length})`;
            const n = [...this.selectedActionHrids].filter((h) => avail.some((a) => a.hrid === h)).length;
            return `${n} / ${avail.length}`;
        };
        actionBtn.textContent = getActionLabel();
        this._actionBtn = actionBtn;
        this._actionBtnGetLabel = getActionLabel;

        actionBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (this._picker) {
                this._closePicker();
                return;
            }
            this._openActionPicker(actionBtn, getActionLabel);
        });
        actionsRow.appendChild(actionBtn);
        wrap.appendChild(actionsRow);

        const gearNote = document.createElement('div');
        gearNote.style.cssText = 'color: rgba(255,255,255,0.5); font-size: 11px;';
        this._gearNoteEl = gearNote;
        this._renderGearNote();
        wrap.appendChild(gearNote);

        // Wire up skill/level changes
        const resetActions = () => {
            this.selectedActionHrids = null;
            actionBtn.textContent = getActionLabel();
            this._closePicker();
            this._talismanSection?.refreshActions();
            this._actionsChanged();
        };

        skillSelect.addEventListener('change', () => {
            this.currentSkill = skillSelect.value;
            this.currentLevel = getPlayerSkillLevel(this.currentSkill);
            this.teas = [null, null, null];
            this.selectedActionHrids = null;
            this._forgetSetupChoices();
            this._applyDefaultSetups();
            // The last Optimize was for the other skill: drawn under this one it reads as this skill's answer
            this.lastOptimizerResult = null;
            this._rebuildPanel();
        });

        levelInput.addEventListener('change', () => {
            const level = Math.max(1, Math.min(maxLevel(), parseInt(levelInput.value, 10) || 1));
            levelInput.value = String(level);
            const changed = level !== this.currentLevel;
            this.currentLevel = level;
            this._takeOffGearAbovePlannedLevel();
            resetActions();
            if (!changed) return;
            // Both modes drew their figures at the old level and nothing marks them stale: clear them. Only
            // the results: this fires as the box loses focus to a press on Optimize, so the button must stay
            this.lastOptimizerResult = null;
            this._resultsArea?.replaceChildren();
        });

        return wrap;
    }

    /**
     * @param {HTMLSelectElement} select
     * @param {string} noneText - The option for no loadout
     * @param {string|null} key - What to show as picked; a loadout that is gone shows as none
     */
    _populateLoadoutSelect(select, noneText, key) {
        const add = (value, text) => {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = text;
            select.appendChild(option);
        };
        add('', noneText);
        add(WORN_GEAR, WORN_GEAR_LABEL);
        const snapshots = loadoutStore().getAllSnapshots();
        for (const snap of snapshots) add(loadoutKey(snap), snap.name + (snap.isDefault ? ' ★' : ''));
        const known = key === WORN_GEAR || snapshots.some((snap) => loadoutKey(snap) === key);
        select.value = known ? key : '';
    }

    /** Other actions ticked: the best item is one of theirs, and a drawn result is for the old ones */
    _actionsChanged() {
        this._renderAlchemyRow?.();
        this._rankBestItems();
        this._refreshOptimizerStale();
    }

    /**
     * What an Optimize run depends on besides the skill and level (a change of those clears the result): the actions
     * picked, the setup compared (its gear and teas too), the Alchemy item and what ranks it. Kept as plain values so
     * two readings compare.
     * @returns {{actions: string|null, loadout: string|null, alchemy: string|null, goal: string|null}}
     */
    _optimizerInputs() {
        const isAlchemy = this.currentSkill === 'Alchemy';
        const item = isAlchemy
            ? this._alchemyBasis.resolve(this.alchemyItemOverride, this.selectedActionHrids).context
            : null;
        return {
            actions: this.selectedActionHrids ? [...this.selectedActionHrids].sort().join('|') : null,
            loadout: this._loadoutInput(),
            alchemy: item ? `${item.itemHrid}|${item.actionType}|${item.enhancementLevel || 0}` : null,
            goal: isAlchemy ? this.alchemyGoal : null,
        };
    }

    /** @returns {string|null} The compared setup as it is now: which one, its gear and its teas */
    _loadoutInput() {
        if (!this.compareKey) return null;
        return `${this.compareKey}|${setupSignature(setupFor(this.compareKey, this.currentSkill))}`;
    }

    /**
     * Marks the drawn Optimize result out of date when the actions, the compared loadout or the Alchemy item are not
     * the ones it was run with. It clears itself when the same inputs come back or after a new run.
     */
    _refreshOptimizerStale() {
        const note = this._optimizerStaleNote;
        if (!note) return;
        const ran = this._optimizerRunInputs;
        const now = this._optimizerInputs();
        const differs = [];
        if (ran && this.lastOptimizerResult) {
            if (ran.actions !== now.actions) differs.push('other actions');
            if (ran.loadout !== now.loadout) differs.push('another loadout');
            if (ran.alchemy !== now.alchemy) differs.push('another Alchemy item');
            if (ran.goal !== now.goal) differs.push('another ranking');
        }
        note.textContent = differs.length ? `These figures are for ${differs.join(' and ')}. Optimize again.` : '';
        note.style.display = differs.length ? 'block' : 'none';
    }

    /** Shows the gear note, if any. The Optimizer has no Equipment rows for it to be about */
    _renderGearNote() {
        if (!this._gearNoteEl) return;
        const note = this.currentMode === 'simulator' ? this._gearNote : '';
        this._gearNoteEl.textContent = note;
        this._gearNoteEl.style.display = note ? 'block' : 'none';
    }

    /**
     * Takes off worn pieces that need more than the planned level, and says which in one line. A piece the planned
     * character could not wear would otherwise keep counting toward the figures.
     */
    _takeOffGearAbovePlannedLevel() {
        const removed = gearAbovePlannedLevel(this.equipment, this.currentSkill, this.currentLevel);
        for (const piece of removed) {
            this.equipment.delete(piece.locationHrid);
            const refs = this._slotBtns.get(piece.locationHrid);
            if (refs) this._updateSlotUI(piece.locationHrid, refs, null, 0);
        }
        this._gearNote = gearRemovedNote(removed, this.currentLevel);
        this._renderGearNote();
        if (removed.length) this._notifyTalismans();
    }

    /** The Talismans section's stale check: the shown gear changed (loadout, a row, a tea) */
    _notifyTalismans() {
        this._talismanSection?.gearChanged?.();
    }

    /**
     * The gear the Simulator shows, for the Talismans section: the picked loadout's belt and talismans (with its other
     * slots, a blank one filled with the worn piece), the Equipment rows as they stand now over it, and the teas as
     * shown. Null with no loadout picked, outside the Simulator, or when the loadout is gone: the section then ranks
     * on the skill's own loadout. A fresh Map each call.
     * @returns {{key: string, label: string, detail: string, note: string, equipment: Map, drinks: Array}|null}
     */
    _talismanGearContext() {
        if (this.currentMode !== 'simulator') return null;
        const snap = findLoadout(this.simLoadoutKey);
        if (!snap) return null;
        const store = loadoutStore();
        // The loadout's own map carries its belt and the talisman bonuses of the talismans it names
        const loadoutMap = store.equipmentMapOf(snap);
        const equipment = attachTalismanBonuses(new Map(loadoutMap), talismanBonusesOf(loadoutMap));
        const rows = [];
        for (const location of SKILLING_LOCATIONS) {
            equipment.delete(location);
            const row = this.equipment.get(location);
            if (!row?.itemHrid) continue;
            const enhancementLevel = row.enhancementLevel || 0;
            equipment.set(location, { itemLocationHrid: location, itemHrid: row.itemHrid, enhancementLevel });
            rows.push(`${location}=${row.itemHrid}+${enhancementLevel}`);
        }
        const belt = equipment.get(BELT_LOCATION);
        const drinks = this.teas.filter(Boolean).map((itemHrid) => ({ itemHrid }));
        const owned = sharedDataManager()?.getCharacterTalismans?.() || [];
        const named = Object.values(snap.talismanIdMap || {}).filter((id) => id).length;
        const kept = resolveLoadoutTalismans(snap.talismanIdMap, owned).length;
        // What is slotted once the loadout is on: blank slots keep what is there now
        const after = resolveLoadoutTalismans(
            talismanIdsAfterLoadout(snap.talismanIdMap, sharedDataManager()?.getSlottedTalismans?.()),
            owned
        );
        return {
            key: JSON.stringify([
                'loadout',
                loadoutKey(snap),
                belt ? [belt.itemHrid, belt.enhancementLevel || 0] : null,
                snap.talismanIdMap || null,
                after.map((t) => [t.slotIndex, t.id]),
                rows.sort(),
                drinks.map((d) => d.itemHrid),
            ]),
            label: `${snap.name}${snap.isDefault ? ' ★' : ''} loadout`,
            detail: 'its belt and talismans, the Equipment rows and teas as shown',
            note:
                kept < named
                    ? `${named - kept} of this loadout's ${named} talismans are not on this character any more and are left out of the worn figure.`
                    : '',
            equipment,
            drinks,
            // The talisman records themselves (the Map carries their summed bonuses only)
            talismans: after,
        };
    }

    /**
     * The player picked what the Simulator starts from.
     * @param {string} key - A loadout's key, WORN_GEAR, or '' for none, which empties the rows
     */
    _loadLoadout(key) {
        this._simChosen = true;
        this.simLoadoutKey = key || null;
        const setup = setupFor(this.simLoadoutKey, this.currentSkill);
        if (!setup) this.simLoadoutKey = null;
        this._wearSetup(setup);

        // Update slot UI
        for (const [locationHrid, refs] of this._slotBtns) {
            const eq = this.equipment.get(locationHrid);
            this._updateSlotUI(locationHrid, refs, eq?.itemHrid || null, eq?.enhancementLevel ?? 0);
        }

        // Update tea UI
        for (let i = 0; i < 3; i++) {
            const refs = this._teaBtns[i];
            if (!refs) continue;
            const hrid = this.teas[i];
            this._updateTeaUI(i, refs, hrid);
        }
        this._notifyTalismans();
    }

    // -------------------------------------------------------------------------
    // Equipment section
    // -------------------------------------------------------------------------

    _buildEquipmentSection() {
        const section = document.createElement('div');
        section.style.marginTop = '14px';
        section.appendChild(this._makeSectionHeader('Equipment'));

        const relevantTool = SKILL_TOOL_LOCATION[this.currentSkill];
        const locations = SKILLING_LOCATIONS.filter((loc) => !loc.endsWith('_tool') || loc === relevantTool);

        for (const locationHrid of locations) {
            if (getItemsForSlot(locationHrid, this.currentSkill).length === 0) continue;
            section.appendChild(this._buildSlotRow(locationHrid));
        }

        return section;
    }

    _buildSlotRow(locationHrid) {
        const eq = this.equipment.get(locationHrid);
        const currentHrid = eq?.itemHrid || null;
        const currentEnh = eq?.enhancementLevel ?? 0;

        const row = document.createElement('div');
        row.style.cssText = 'display: flex; align-items: center; gap: 6px; padding: 2px 0;';

        const label = document.createElement('span');
        // The skill is picked above, so its tool row just says "Tool": "Cheesesmithing Tool" is wider than the label
        // column and ran into the item button
        const slotName = SLOT_DISPLAY_NAMES[locationHrid] || locationHrid;
        label.textContent = locationHrid.endsWith('_tool') ? 'Tool' : slotName;
        label.title = slotName;
        label.style.cssText =
            'font-size: 10px; color: rgba(255,255,255,0.35); width: 58px; flex-shrink: 0; text-transform: uppercase; letter-spacing: 0.04em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
        row.appendChild(label);

        const nameBtn = document.createElement('button');
        nameBtn.type = 'button';
        nameBtn.style.cssText = `
            flex: 1; padding: 3px 6px; font-size: 11px; text-align: left;
            background: #2a2a2a; color: ${currentHrid ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.25)'};
            border: 1px solid rgba(255,255,255,0.15); border-radius: 3px;
            cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        `;
        nameBtn.textContent = currentHrid ? this._getItemName(currentHrid) || currentHrid : '—';

        const enhInput = document.createElement('input');
        enhInput.type = 'number';
        enhInput.min = '0';
        enhInput.max = String(maxEnhancementLevel());
        enhInput.value = String(currentEnh);
        enhInput.style.cssText = `
            width: 40px; padding: 3px 4px; font-size: 11px; text-align: center;
            background: #2a2a2a; color: #fff;
            border: 1px solid rgba(255,255,255,0.15); border-radius: 3px;
            display: ${currentHrid ? 'block' : 'none'};
        `;
        enhInput.addEventListener('change', () => {
            const level = Math.max(0, Math.min(maxEnhancementLevel(), parseInt(enhInput.value, 10) || 0));
            enhInput.value = String(level);
            const existing = this.equipment.get(locationHrid);
            if (existing) existing.enhancementLevel = level;
            this._simEdited();
        });

        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.textContent = '✕';
        clearBtn.style.cssText = `
            padding: 2px 5px; font-size: 10px; cursor: pointer;
            background: transparent; color: rgba(255,255,255,0.3);
            border: 1px solid rgba(255,255,255,0.15); border-radius: 3px;
            display: ${currentHrid ? 'block' : 'none'};
        `;
        clearBtn.addEventListener('click', () => {
            this.equipment.delete(locationHrid);
            this._updateSlotUI(locationHrid, { nameBtn, enhInput, clearBtn }, null, 0);
            this._simEdited();
        });

        nameBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (this._picker) {
                this._closePicker();
                return;
            }
            const items = getItemsForSlot(locationHrid, this.currentSkill, this.currentLevel);
            this._openItemPicker(nameBtn, items, this.equipment.get(locationHrid)?.itemHrid || null, (hrid) => {
                if (hrid) {
                    this.equipment.set(locationHrid, { itemHrid: hrid, enhancementLevel: 0 });
                } else {
                    this.equipment.delete(locationHrid);
                }
                this._updateSlotUI(locationHrid, { nameBtn, enhInput, clearBtn }, hrid, 0);
                this._simEdited();
            });
        });

        row.appendChild(nameBtn);
        row.appendChild(enhInput);
        row.appendChild(clearBtn);

        this._slotBtns.set(locationHrid, { nameBtn, enhInput, clearBtn });
        return row;
    }

    _updateSlotUI(locationHrid, refs, itemHrid, enhLevel) {
        const { nameBtn, enhInput, clearBtn } = refs;
        const name = itemHrid ? this._getItemName(itemHrid) || itemHrid : null;
        nameBtn.textContent = name || '—';
        nameBtn.style.color = itemHrid ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.25)';
        enhInput.value = String(enhLevel);
        enhInput.style.display = itemHrid ? 'block' : 'none';
        clearBtn.style.display = itemHrid ? 'block' : 'none';
    }

    // -------------------------------------------------------------------------
    // Tea section
    // -------------------------------------------------------------------------

    _buildTeasSection() {
        const section = document.createElement('div');
        section.style.marginTop = '14px';
        section.appendChild(this._makeSectionHeader('Teas'));

        for (let i = 0; i < 3; i++) {
            const row = this._buildTeaRow(i);
            section.appendChild(row);
        }

        return section;
    }

    _buildTeaRow(index) {
        const currentHrid = this.teas[index];

        const row = document.createElement('div');
        row.style.cssText = 'display: flex; align-items: center; gap: 6px; padding: 2px 0;';

        const label = document.createElement('span');
        label.textContent = `TEA ${index + 1}`;
        label.style.cssText =
            'font-size: 10px; color: rgba(255,255,255,0.35); width: 58px; flex-shrink: 0; text-transform: uppercase; letter-spacing: 0.04em;';
        row.appendChild(label);

        const nameBtn = document.createElement('button');
        nameBtn.type = 'button';
        nameBtn.style.cssText = `
            flex: 1; padding: 3px 6px; font-size: 11px; text-align: left;
            background: #2a2a2a; color: ${currentHrid ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.25)'};
            border: 1px solid rgba(255,255,255,0.15); border-radius: 3px;
            cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        `;
        nameBtn.textContent = currentHrid ? this._getItemName(currentHrid) || currentHrid : '—';

        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.textContent = '✕';
        clearBtn.style.cssText = `
            padding: 2px 5px; font-size: 10px; cursor: pointer;
            background: transparent; color: rgba(255,255,255,0.3);
            border: 1px solid rgba(255,255,255,0.15); border-radius: 3px;
            display: ${currentHrid ? 'block' : 'none'};
        `;
        clearBtn.addEventListener('click', () => {
            this.teas[index] = null;
            this._updateTeaUI(index, { nameBtn, clearBtn }, null);
            this._simEdited();
        });

        nameBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (this._picker) {
                this._closePicker();
                return;
            }
            const drinks = getSkillDrinkItems();
            this._openItemPicker(nameBtn, drinks, this.teas[index], (hrid) => {
                this.teas[index] = hrid;
                this._updateTeaUI(index, { nameBtn, clearBtn }, hrid);
                this._simEdited();
            });
        });

        row.appendChild(nameBtn);
        row.appendChild(clearBtn);

        this._teaBtns[index] = { nameBtn, clearBtn };
        return row;
    }

    _updateTeaUI(index, refs, hrid) {
        const { nameBtn, clearBtn } = refs;
        const name = hrid ? this._getItemName(hrid) || hrid : null;
        nameBtn.textContent = name || '—';
        nameBtn.style.color = hrid ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.25)';
        clearBtn.style.display = hrid ? 'block' : 'none';
    }

    // -------------------------------------------------------------------------
    // Item picker popup
    // -------------------------------------------------------------------------

    _openItemPicker(anchorEl, items, currentHrid, onSelect, emptyLabel = '— Empty —') {
        this._closePicker();

        const popup = document.createElement('div');
        popup.style.cssText = `
            position: fixed; z-index: 20000;
            background: ${GAME_FRAME.background}; border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius}; width: 260px; max-height: 300px;
            display: flex; flex-direction: column;
            box-shadow: ${GAME_FRAME.boxShadow};
        `;

        // Position below anchor, flip up if too close to bottom
        const rect = anchorEl.getBoundingClientRect();
        let top = rect.bottom + 4;
        let left = rect.left;
        if (left + 260 > window.innerWidth - 8) left = window.innerWidth - 268;
        if (top + 300 > window.innerHeight - 8) top = rect.top - 304;
        popup.style.top = `${Math.max(8, top)}px`;
        popup.style.left = `${Math.max(8, left)}px`;

        // Search input
        const search = document.createElement('input');
        search.placeholder = 'Search…';
        search.style.cssText = `
            padding: 7px 10px; background: #2a2a2a; color: #fff; font-size: 12px;
            border: none; border-bottom: 1px solid rgba(255,255,255,0.15); outline: none;
            border-radius: 6px 6px 0 0; flex-shrink: 0;
        `;
        popup.appendChild(search);

        const list = document.createElement('div');
        list.style.cssText = 'overflow-y: auto; flex: 1;';
        popup.appendChild(list);

        const render = (filter) => {
            list.innerHTML = '';

            // Empty option
            const emptyRow = document.createElement('div');
            emptyRow.textContent = emptyLabel;
            emptyRow.style.cssText =
                'padding: 6px 10px; cursor: pointer; font-size: 12px; color: rgba(255,255,255,0.35); font-style: italic; border-bottom: 1px solid rgba(255,255,255,0.08);';
            emptyRow.addEventListener('mouseenter', () => (emptyRow.style.background = 'rgba(255,255,255,0.05)'));
            emptyRow.addEventListener('mouseleave', () => (emptyRow.style.background = ''));
            emptyRow.addEventListener('click', () => {
                onSelect(null);
                this._closePicker();
            });
            list.appendChild(emptyRow);

            const lc = filter.toLowerCase();
            const filtered = filter ? items.filter((i) => i.name.toLowerCase().includes(lc)) : items;
            const avail = filtered.filter((i) => i.available !== false);
            const locked = filtered.filter((i) => i.available === false);

            for (const item of avail) list.appendChild(this._makePickerRow(item, currentHrid, onSelect));

            if (locked.length) {
                const sep = document.createElement('div');
                sep.textContent = '— Level locked —';
                sep.style.cssText =
                    'padding: 4px 10px; font-size: 10px; color: rgba(255,255,255,0.3); border-top: 1px solid rgba(255,255,255,0.08);';
                list.appendChild(sep);
                for (const item of locked) list.appendChild(this._makePickerRow(item, currentHrid, onSelect));
            }
        };

        render('');
        search.addEventListener('input', () => render(search.value));

        markToolashaSurface(popup, 'popover');
        document.body.appendChild(popup);
        this._picker = popup;

        this._armOutsideClose(popup, anchorEl);
        this._stopPickerFollow = followAnchorOnScroll(popup, anchorEl);

        search.focus();
    }

    _makePickerRow(item, currentHrid, onSelect) {
        const isSelected = item.hrid === currentHrid;
        const isLocked = item.available === false;

        const row = document.createElement('div');
        row.style.cssText = `
            padding: 5px 10px; font-size: 12px; cursor: ${isLocked ? 'default' : 'pointer'};
            color: ${isLocked ? 'rgba(255,255,255,0.2)' : isSelected ? config.COLOR_ACCENT : 'rgba(255,255,255,0.8)'};
            ${isLocked ? 'text-decoration: line-through;' : ''}
            ${isSelected ? 'font-weight: 600; background: rgba(255,255,255,0.04);' : ''}
            display: flex; justify-content: space-between;
        `;

        const name = document.createElement('span');
        name.textContent = item.name;
        row.appendChild(name);

        if (item.itemLevel > 0) {
            const req = document.createElement('span');
            req.textContent = `T${item.itemLevel}`;
            req.style.cssText = 'font-size: 10px; color: rgba(255,255,255,0.25); flex-shrink: 0; margin-left: 6px;';
            row.appendChild(req);
        }

        if (!isLocked) {
            row.addEventListener('mouseenter', () => {
                if (!isSelected) row.style.background = 'rgba(255,255,255,0.06)';
            });
            row.addEventListener('mouseleave', () => {
                row.style.background = isSelected ? 'rgba(255,255,255,0.04)' : '';
            });
            row.addEventListener('click', () => {
                onSelect(item.hrid);
                this._closePicker();
            });
        }

        return row;
    }

    /**
     * Close the open picker on the next click outside it. The listener is attached after a short
     * delay so the click that opened the picker does not close it; the teardown cancels that
     * pending attach too, otherwise a picker closed inside the delay (a double-click on a slot
     * button) leaves a stray listener that closes whichever picker is open on its next click.
     * @param {HTMLElement} popup
     * @param {HTMLElement} anchorEl - Opening button; clicks on it are not "outside"
     */
    _armOutsideClose(popup, anchorEl) {
        const closeHandler = (e) => {
            if (!popup.contains(e.target) && e.target !== anchorEl) {
                this._closePicker();
            }
        };
        const timerId = setTimeout(() => document.addEventListener('click', closeHandler, true), 100);
        this._pickerCleanup = () => {
            clearTimeout(timerId);
            document.removeEventListener('click', closeHandler, true);
        };
    }

    _closePicker() {
        this._stopPickerFollow?.();
        this._stopPickerFollow = null;
        if (this._pickerCleanup) {
            this._pickerCleanup();
            this._pickerCleanup = null;
        }
        this._picker?.remove();
        this._picker = null;
    }

    // -------------------------------------------------------------------------
    // Action picker popup
    // -------------------------------------------------------------------------

    _openActionPicker(anchorBtn, getBtnLabel) {
        this._closePicker();

        const actions = getSkillActionsForDisplay(this.currentSkill, this.currentLevel, this.equipment);
        const available = actions.filter((a) => a.available);

        const popup = document.createElement('div');
        popup.style.cssText = `
            position: absolute; top: calc(100% + 4px); left: 0; right: 0; z-index: 10000;
            background: ${GAME_FRAME.background}; border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius}; max-height: 260px; overflow-y: auto;
            box-shadow: ${GAME_FRAME.boxShadow}; font-size: 12px;
        `;

        const makeRow = (label, checked, disabled, onToggle) => {
            const row = document.createElement('label');
            // The native page has a competing !important rule on a label's display, which packs
            // the rows inline instead of one per line — this needs its own !important to win.
            row.style.cssText = `
                display: flex !important; width: 100% !important; box-sizing: border-box;
                align-items: center; gap: 8px; padding: 5px 10px;
                cursor: ${disabled ? 'default' : 'pointer'};
                color: ${disabled ? 'rgba(255,255,255,0.2)' : 'rgba(255,255,255,0.85)'};
                ${disabled ? 'text-decoration: line-through;' : ''}
            `;
            if (!disabled) {
                row.addEventListener('mouseenter', () => (row.style.background = 'rgba(255,255,255,0.06)'));
                row.addEventListener('mouseleave', () => (row.style.background = ''));
            }
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = checked;
            cb.disabled = disabled;
            cb.addEventListener('change', () => onToggle(cb.checked));
            row.appendChild(cb);
            const text = document.createElement('span');
            text.textContent = label;
            row.appendChild(text);
            return { row, cb };
        };

        const allChecked = this.selectedActionHrids === null;
        const itemRows = [];

        const { row: allRow, cb: allCb } = makeRow('All', allChecked, false, (checked) => {
            if (checked) {
                this.selectedActionHrids = null;
                itemRows.forEach(({ cb }) => {
                    cb.checked = true;
                });
            } else {
                this.selectedActionHrids = new Set();
                itemRows.forEach(({ cb }) => {
                    cb.checked = false;
                });
            }
            anchorBtn.textContent = getBtnLabel();
            this._talismanSection?.refreshActions();
            this._actionsChanged();
        });
        allRow.style.cssText += ' font-weight: 600; border-bottom: 1px solid rgba(255,255,255,0.1);';
        popup.appendChild(allRow);

        const searchWrapper = document.createElement('div');
        searchWrapper.style.cssText = 'padding: 5px 10px; border-bottom: 1px solid rgba(255,255,255,0.1);';
        const searchInput = document.createElement('input');
        searchInput.type = 'text';
        searchInput.placeholder = 'Search actions...';
        searchInput.style.cssText = `
            width: 100%; box-sizing: border-box; background: #2a2a2a; color: rgba(255,255,255,0.85);
            border: 1px solid rgba(255,255,255,0.15); border-radius: 4px; padding: 4px 8px; font-size: 12px;
        `;
        // Filtering hides rows; it never changes what is selected, and never touches the All row.
        searchInput.addEventListener('input', () => {
            const query = searchInput.value.trim().toLowerCase();
            for (const { row, name } of itemRows) {
                const visible = !query || name.toLowerCase().includes(query);
                // Plain `row.style.display = ...` drops the !important set in makeRow's cssText,
                // handing the row back to the native page's rule on the first keystroke.
                // setProperty(..., 'important') is the only JS API that preserves the priority.
                row.style.setProperty('display', visible ? 'flex' : 'none', 'important');
            }
        });
        searchWrapper.appendChild(searchInput);
        popup.appendChild(searchWrapper);

        for (const action of actions) {
            const isChecked =
                action.available && (this.selectedActionHrids === null || this.selectedActionHrids.has(action.hrid));
            const label = action.requiresTea
                ? `${action.name} (lv ${action.requiredLevel}, requires skill tea)`
                : action.available
                  ? action.name
                  : `${action.name} (lv ${action.requiredLevel})`;
            const { row, cb } = makeRow(label, isChecked, !action.available, (checked) => {
                if (this.selectedActionHrids === null) {
                    this.selectedActionHrids = new Set(available.map((a) => a.hrid));
                }
                if (checked) this.selectedActionHrids.add(action.hrid);
                else this.selectedActionHrids.delete(action.hrid);
                if (available.every((a) => this.selectedActionHrids.has(a.hrid))) {
                    this.selectedActionHrids = null;
                    allCb.checked = true;
                } else {
                    allCb.checked = false;
                }
                anchorBtn.textContent = getBtnLabel();
                this._talismanSection?.refreshActions();
                this._actionsChanged();
            });
            itemRows.push({ cb, hrid: action.hrid, row, name: action.name });
            popup.appendChild(row);
        }

        anchorBtn.parentElement.style.position = 'relative';
        anchorBtn.parentElement.appendChild(popup);
        this._picker = popup;
        searchInput.focus();

        this._armOutsideClose(popup, anchorBtn);
    }

    // -------------------------------------------------------------------------
    // Simulation
    // -------------------------------------------------------------------------

    _runSimulation() {
        if (!this._resultsArea) return;

        const isAlchemy = this.currentSkill === 'Alchemy';
        const basis = isAlchemy ? this._alchemyBasis.resolve(this.alchemyItemOverride, this.selectedActionHrids) : null;
        const result = evaluateSetup(
            this.currentSkill,
            { equipment: this.equipment, teas: this.teas },
            this.currentLevel,
            this.selectedActionHrids,
            { alchemyContext: basis?.context ?? null, volumeCap: isAlchemy && alchemyBestItems.volumeCapOn() }
        );

        this._resultsArea.innerHTML = '';

        const section = document.createElement('div');
        section.appendChild(this._makeSectionHeader('Results'));
        if (basis) section.appendChild(this._makeBasisLine(basis.context, basis.source, basis.reason));

        const stats = document.createElement('div');
        stats.style.cssText = 'display: flex; gap: 20px; margin-bottom: 8px;';

        const xpStat = this._makeStat('XP / hr', result.xpPerHour, config.COLOR_INFO);
        if (result.countsUpgradeCrafts) xpStat.title = UPGRADE_CRAFTS_XP_TITLE;
        stats.appendChild(xpStat);
        stats.appendChild(
            this._makeStat(
                'Gold / hr',
                result.goldPerHour,
                config.COLOR_PROFIT,
                result.hasMissingPrices ? UNPRICED_WARNING_TITLE : null
            )
        );
        section.appendChild(stats);
        if (basis?.context) this._appendAlchemyNotes(section, basis.context, result);
        this._appendGoldAction(section, result.goldActionName);
        if (result.teasNotDrunk?.length) {
            const names = result.teasNotDrunk.map((hrid) => this._getItemName(hrid) || hrid).join(', ');
            section.appendChild(this._makeWarning(`Not counted, this pouch has no tea slot for it: ${names}.`));
        }

        if (result.teaCostPerHour > 0) {
            const cost = document.createElement('div');
            cost.style.cssText = 'font-size: 11px; color: rgba(255,255,255,0.4);';
            cost.textContent = `Tea cost: ${formatKMB(result.teaCostPerHour)}/hr`;
            section.appendChild(cost);
        }

        this._appendBlockedNote(section, result);

        this._resultsArea.appendChild(section);
    }

    // -------------------------------------------------------------------------
    // Optimizer results rendering
    // -------------------------------------------------------------------------

    /**
     * "Based on: ...", or why there is no gold to show.
     * @param {Object|null} context - The Alchemy item priced
     * @param {string|null} source
     * @param {string} reason
     * @returns {HTMLElement}
     */
    _makeBasisLine(context, source, reason) {
        const line = document.createElement('div');
        line.style.cssText = 'font-size: 11px; margin-bottom: 10px; color: rgba(255,255,255,0.5);';
        if (context) {
            line.textContent = `Based on: ${describeContext(context)} (${SOURCE_LABELS[source] ?? source})`;
        } else {
            line.style.color = '#f0ad4e';
            line.textContent = `Gold is unavailable: ${reason || 'no Alchemy item to price.'} XP uses a representative item.`;
        }
        return line;
    }

    /**
     * Which action the gold figure is for: the best of the ticked ones, not their average.
     * @param {HTMLElement} container
     * @param {string|null|undefined} actionName
     */
    _appendGoldAction(container, actionName) {
        if (actionName)
            container.appendChild(this._makeFaintNote(`Gold is for ${actionName}, your best ticked action.`));
    }

    /**
     * The XP figure averages every action offered, a blocked one as 0: say so, or the number just reads low.
     * @param {HTMLElement} container
     * @param {{blockedActionCount?: number, actionsOffered?: number}|null} figures
     */
    _appendBlockedNote(container, figures) {
        if (!(figures?.blockedActionCount > 0)) return;
        container.appendChild(
            this._makeWarning(
                `${figures.blockedActionCount} of ${figures.actionsOffered} actions cannot start with these ` +
                    'teas (Action Level raises the requirement); they count as 0 XP/hr and no gold.'
            )
        );
    }

    /** @param {string} text @returns {HTMLElement} An amber line */
    _makeWarning(text) {
        const line = document.createElement('div');
        line.style.cssText = 'font-size: 11px; color: #eab308; margin-top: 4px;';
        line.textContent = `⚠ ${text}`;
        return line;
    }

    /**
     * What a setup's Alchemy gold figure does not say by itself: no price, a loss, held to market volume, or not
     * checked against it.
     * @param {HTMLElement} container
     * @param {Object} context - The Alchemy item priced
     * @param {Object} figures - From evaluateSetup
     */
    _appendAlchemyNotes(container, context, figures) {
        const profitData = figures.alchemyProfitData;
        if (!profitData) {
            container.appendChild(
                this._makeWarning(`Gold is unavailable: ${describeContext(context)} needs an item with no price.`)
            );
            return;
        }
        if (figures.signedGoldPerHour <= 0) {
            const loss = formatKMB(Math.abs(figures.signedGoldPerHour));
            container.appendChild(
                this._makeWarning(
                    `${describeContext(context)} loses ${loss} an hour with this setup, so Gold/hr shows none.`
                )
            );
            return;
        }
        if (figures.assumedCatalyst) {
            const { itemHrid, instead } = figures.assumedCatalyst;
            const used = itemHrid ? this._getItemName(itemHrid) || itemHrid : 'no catalyst';
            container.appendChild(
                this._makeFaintNote(
                    `Assumes ${used}: not enough ${this._getItemName(instead) || instead} can be bought.`
                )
            );
        }
        if (figures.liquidityLimit) {
            const line = document.createElement('div');
            line.style.cssText = 'font-size: 11px; margin-top: 4px; color: rgba(255,255,255,0.5);';
            line.innerHTML = `${formatKMB(figures.uncappedGoldPerHour)}/hr if ${figures.liquidityLimit.kind === 'buying' ? 'there were no buying limit' : 'all of it sold'}, ${liquidityMarkerHtml(figures.liquidityLimit)}`;
            container.appendChild(line);
        }
        const unknown = figures.unmeasured?.length ? unknownVolumeItems(profitData, figures.unmeasured) : '';
        if (unknown) {
            container.appendChild(
                this._makeWarning(
                    `No market volume for ${unknown}, so this Gold/hr was not checked against what trades.`
                )
            );
        }
    }

    _renderOptimizerResults(container, result, achievableStats, loadoutItemMap) {
        const { slots } = result;
        const slotEntries = Object.entries(slots);

        if (result.skill?.toLowerCase() === 'alchemy') {
            container.appendChild(
                this._makeBasisLine(result.alchemyContext, result.alchemySource, result.alchemyReason)
            );
            if (result.alchemyContext && result.performance) {
                this._appendAlchemyNotes(container, result.alchemyContext, result.performance);
            }
        }
        if (result.setupNote) container.appendChild(this._makeFaintNote(result.setupNote));
        if (result.setup && result.xpBaseline <= 0) {
            container.appendChild(
                this._makeWarning(
                    `None of the ticked actions can start at level ${result.playerLevel} with these teas.`
                )
            );
        } else if (result.setup) this._appendBlockedNote(container, result.performance);

        if (!slotEntries.length) {
            const empty = document.createElement('div');
            empty.style.color = 'rgba(255,255,255,0.5)';
            empty.textContent =
                result.goal === 'gold' && result.goldBaseline <= 0
                    ? 'No single gear change makes this earn gold.'
                    : 'No relevant equipment found for this skill at the selected level.';
            container.appendChild(empty);
            return;
        }

        const progression = this._makeSectionHeader('Equipment Progression');
        const teasCounted = result.setup ? "the setup's teas" : 'no teas';
        progression.title =
            this.currentSkill === 'Alchemy'
                ? `Gold gains: for this item, after any sell tax, ${teasCounted}.`
                : `Gold gains: the most profitable ticked action with the change, less the most profitable without it. After sell tax, ${teasCounted}.`;
        container.appendChild(progression);
        container.appendChild(this._makeSortControl(container, result, achievableStats, loadoutItemMap));
        const goldWarning = unpricedGoldWarning(result);
        if (goldWarning) {
            const warning = document.createElement('div');
            warning.style.cssText = 'font-size: 11px; color: #eab308; margin-bottom: 8px;';
            warning.title = goldWarning;
            warning.textContent = `⚠ ${goldWarning}`;
            container.appendChild(warning);
        }
        // Metrics are computed once per slot up front: the sort needs every slot's before the first row is rendered.
        const slotViews = slotEntries.map(([locationHrid, slotData], index) => {
            const loadoutEntry = loadoutItemMap?.get(locationHrid) ?? null;
            const soldEntry = result.setup ? this._sellable(loadoutEntry, slotData, result) : loadoutEntry;

            // One baseline for every slot: the compared setup as it stands, or an empty character with none compared
            const { xpBaseline, goldBaseline } = result;

            return {
                index,
                slotData,
                loadoutEntry,
                soldEntry,
                xpBaseline,
                goldBaseline,
                metrics: this._computeSlotMetrics(slotData, soldEntry, xpBaseline, goldBaseline),
            };
        });

        const ordered =
            this.optimizerSortMode === 'slot'
                ? slotViews
                : [...slotViews].sort((a, b) => this._compareSlotViews(a, b, result.goal, this.optimizerSortMode));

        const rowsWrap = document.createElement('div');
        let anyUnpricedCost = false;
        for (const view of ordered) {
            if (
                this._renderSlotRow(
                    rowsWrap,
                    view.slotData,
                    view.loadoutEntry,
                    view.xpBaseline,
                    view.goldBaseline,
                    goldWarning,
                    result.setup ? result.goal : null,
                    view.soldEntry
                )
            ) {
                anyUnpricedCost = true;
            }
        }

        if (anyUnpricedCost) {
            const warning = document.createElement('div');
            warning.style.cssText = 'font-size: 11px; color: #eab308; margin-bottom: 8px;';
            warning.title = UNPRICED_COST_WARNING;
            warning.textContent = `⚠ ${UNPRICED_COST_WARNING}`;
            container.appendChild(warning);
        }
        container.appendChild(rowsWrap);

        const xpResult = achievableStats?.xpResult;
        const goldResult = achievableStats?.goldResult;
        const hasXp = xpResult?.optimal?.avgScore > 0;
        // Alchemy's is held to market volume like the rows; the others' is the search's own best action
        const goldFigures = achievableStats?.goldFigures;
        const goldPerHour = goldFigures ? goldFigures.goldPerHour : goldResult?.optimal?.avgScore;
        const hasGold = goldPerHour > 0;

        if (hasXp || hasGold) {
            const statsRow = document.createElement('div');
            statsRow.style.cssText = 'display: flex; gap: 20px; margin-top: 16px; margin-bottom: 4px;';
            if (hasXp) {
                const xpStat = this._makeStat('Avg XP/hr', xpResult.optimal.avgScore, config.COLOR_INFO);
                if (xpResult.countsUpgradeCrafts) xpStat.title = UPGRADE_CRAFTS_XP_TITLE;
                statsRow.appendChild(xpStat);
            }
            if (hasGold)
                statsRow.appendChild(
                    this._makeStat(
                        'Gold/hr',
                        goldPerHour,
                        config.COLOR_PROFIT,
                        goldResult.optimal.hasMissingPrices ? UNPRICED_WARNING_TITLE : null
                    )
                );
            container.appendChild(statsRow);
            if (goldFigures) this._appendAlchemyNotes(container, result.alchemyContext, goldFigures);
            else if (hasGold) this._appendGoldAction(container, goldResult.optimal.bestActionName);
        }

        if (hasXp || hasGold) {
            const teasSection = document.createElement('div');
            teasSection.style.marginTop = '14px';
            teasSection.appendChild(this._makeSectionHeader('Optimal Teas'));
            const cols = document.createElement('div');
            cols.style.cssText = 'display: flex; gap: 16px;';
            if (hasXp) cols.appendChild(this._makeTeaCol('For XP', config.COLOR_INFO, xpResult.optimal.teas));
            if (hasGold) cols.appendChild(this._makeTeaCol('For Gold', config.COLOR_PROFIT, goldResult.optimal.teas));
            teasSection.appendChild(cols);
            container.appendChild(teasSection);
        }

        const note = document.createElement('div');
        note.style.cssText = 'margin-top: 12px; font-size: 10px; color: rgba(255,255,255,0.3); font-style: italic;';
        note.textContent = result.setup
            ? `Each row is one change to ${result.setupLabel || 'the compared setup'}, with its other gear and teas as they are. Gains do not add up.`
            : '% shows gain over an empty slot. Select a loadout in Compare to see gains over your current gear.';
        container.appendChild(note);

        this._renderHouseRooms(container, result, achievableStats, loadoutItemMap);
    }

    /**
     * The House Rooms board: what each room's next level is worth to the skills you are
     * actually running, beside what that level costs.
     *
     * Ranked separately from the equipment list rather than merged into it, because it
     * answers a different question with a different scope: the equipment board is about the
     * skill this panel has selected, and a house room is bought once for whatever you run.
     *
     * Wrapped in its own try/catch - a house the game has not sent yet, or a room whose data
     * shape moves, must cost this section and not the equipment recommendations above it.
     *
     * @param {HTMLElement} container - Results container, re-rendered whole on a sort change
     * @param {Object} result - optimizeSkill() result, passed back through on re-render
     * @param {Object|null} achievableStats - Tea results, passed back through
     * @param {Map|null} loadoutItemMap - Compare loadout, passed back through
     * @returns {void}
     */
    _renderHouseRooms(container, result, achievableStats, loadoutItemMap) {
        const section = document.createElement('div');
        section.style.marginTop = '18px';
        section.appendChild(this._makeSectionHeader('House Rooms'));
        container.appendChild(section);

        let board;
        try {
            board = rankHouseRoomUpgrades();
        } catch (error) {
            console.error('[SkillingOptimizer] Ranking house rooms failed:', error);
            section.appendChild(this._makeFaintNote('House rooms could not be ranked.'));
            return;
        }

        if (!board.skills.length) {
            section.appendChild(
                this._makeFaintNote(
                    'Nothing skilling in your action queue - this board ranks rooms against what you are actually running.'
                )
            );
            return;
        }

        if (!board.rows.length && !board.excluded.length) {
            section.appendChild(this._makeFaintNote('No room upgrade left for the skills you have queued.'));
            return;
        }

        if (board.rows.length) {
            section.appendChild(this._makeHouseSortControl(container, result, achievableStats, loadoutItemMap));
            const spriteUrl =
                document.querySelector('use[href*="items_sprite"]')?.getAttribute('href')?.split('#')[0] ?? null;
            const ordered = [...board.rows].sort((a, b) => compareHouseRoiRows(a, b, this.houseSortMode));
            for (const row of ordered) section.appendChild(this._makeHouseRow(row, spriteUrl));
        }

        for (const skipped of board.excluded) {
            section.appendChild(this._makeFaintNote(`${skipped.roomName} - not ranked: ${skipped.reason}`));
        }

        if (board.rows.some((row) => row.vendorPriced?.length)) {
            section.appendChild(this._makeFaintNote(HOUSE_VENDOR_NOTE));
        }
        section.appendChild(this._makeFaintNote(HOUSE_PAYBACK_NOTE));
    }

    /**
     * Sort control for the House Rooms board. Re-renders the whole results container on
     * change, as the Equipment Progression's own control does.
     * @param {HTMLElement} container - Results container
     * @param {Object} result - optimizeSkill() result
     * @param {Object|null} achievableStats - Tea results
     * @param {Map|null} loadoutItemMap - Compare loadout
     * @returns {HTMLElement}
     */
    _makeHouseSortControl(container, result, achievableStats, loadoutItemMap) {
        const sortRow = document.createElement('div');
        sortRow.style.cssText = 'display: flex; align-items: center; gap: 8px; margin-bottom: 10px;';

        const label = document.createElement('span');
        label.textContent = 'Sort:';
        label.style.cssText = 'color: rgba(255,255,255,0.5); font-size: 12px; width: 56px; flex-shrink: 0;';
        sortRow.appendChild(label);

        const select = document.createElement('select');
        select.style.cssText =
            'background: #2a2a2a; color: #fff; border: 1px solid rgba(255,255,255,0.2); border-radius: 4px; padding: 4px 8px; font-size: 12px; flex: 1; cursor: pointer;';
        for (const mode of HOUSE_SORT_MODES) {
            const opt = document.createElement('option');
            opt.value = mode.value;
            opt.textContent = mode.label;
            select.appendChild(opt);
        }
        select.value = this.houseSortMode;
        select.addEventListener('change', () => {
            this.houseSortMode = select.value;
            container.innerHTML = '';
            this._renderOptimizerResults(container, result, achievableStats, loadoutItemMap);
        });
        sortRow.appendChild(select);

        return sortRow;
    }

    /**
     * One room's row: which level it buys for which skill, what that is worth, what it costs.
     * @param {Object} row - A row from rankHouseRoomUpgrades()
     * @param {string|null} spriteUrl - Item sprite sheet URL, for the coin glyph
     * @returns {HTMLElement}
     */
    _makeHouseRow(row, spriteUrl) {
        const el = document.createElement('div');
        el.className = RESULT_ROW_CLASS;
        el.style.cssText = 'display: flex; align-items: center; gap: 8px; margin-bottom: 6px;';

        const name = document.createElement('span');
        name.style.cssText = 'font-size: 12px; color: rgba(255,255,255,0.85); flex-shrink: 0;';
        name.textContent = `${row.roomName} Lv${row.currentLevel} → Lv${row.nextLevel}`;
        el.appendChild(name);

        const forSkill = document.createElement('span');
        forSkill.style.cssText = 'font-size: 10px; color: rgba(255,255,255,0.38); flex-shrink: 0;';
        forSkill.textContent = `for ${row.skill}`;
        el.appendChild(forSkill);

        const gains = [];
        if (row.xpDelta > 0) gains.push(`+${formatKMB(row.xpDelta)} XP/hr`);
        if (row.goldDelta > 0) gains.push(`+${formatKMB(row.goldDelta)} gold/hr`);
        // Alchemy's gold comes from a calculator that cannot be asked about a house it does
        // not have. Saying nothing would read as "this level earns nothing".
        if (!row.goldModelled) gains.push('gold effect not modelled');

        if (gains.length) {
            const gainEl = document.createElement('span');
            gainEl.className = RESULT_FIGURES_CLASS;
            gainEl.style.cssText = 'font-size: 10px; color: rgba(140,210,140,0.65); flex-shrink: 0;';
            gainEl.textContent = gains.join(' · ');
            if (row.hasMissingPrices) gainEl.title = UNPRICED_WARNING_TITLE;
            el.appendChild(gainEl);
        }

        el.appendChild(
            this._makeCostPaybackEl(
                row.cost,
                row.xpDelta,
                row.goldDelta || 0,
                spriteUrl,
                row.hasMissingPrices ? UNPRICED_WARNING_TITLE : null,
                row.vendorPriced?.length ? vendorPriceNote(row.vendorPriced) : null
            )
        );
        return el;
    }

    /**
     * A small italic aside - the board's caveats and its exclusions.
     * @param {string} text - What it says
     * @returns {HTMLElement}
     */
    _makeFaintNote(text) {
        const note = document.createElement('div');
        note.style.cssText = 'margin-top: 6px; font-size: 10px; color: rgba(255,255,255,0.3); font-style: italic;';
        note.textContent = text;
        return note;
    }

    /**
     * Sort control for the Equipment Progression list. Changing it re-renders the whole results
     * container: every per-slot baseline and metric is recomputed, but only on an explicit user
     * action.
     * @param {HTMLElement} container - Results container, re-rendered on change
     * @param {Object} result - optimizeSkill() result
     * @param {Object|null} achievableStats - Tea results, passed straight back through
     * @param {Map|null} loadoutItemMap - Compare loadout, passed straight back through
     * @returns {HTMLElement}
     */
    _makeSortControl(container, result, achievableStats, loadoutItemMap) {
        const sortRow = document.createElement('div');
        sortRow.style.cssText = 'display: flex; align-items: center; gap: 8px; margin-bottom: 10px;';

        const label = document.createElement('span');
        label.textContent = 'Sort:';
        label.style.cssText = 'color: rgba(255,255,255,0.5); font-size: 12px; width: 56px; flex-shrink: 0;';
        sortRow.appendChild(label);

        const select = document.createElement('select');
        select.style.cssText =
            'background: #2a2a2a; color: #fff; border: 1px solid rgba(255,255,255,0.2); border-radius: 4px; padding: 4px 8px; font-size: 12px; flex: 1; cursor: pointer;';
        for (const mode of SORT_MODES) {
            const opt = document.createElement('option');
            opt.value = mode.value;
            opt.textContent = mode.label;
            select.appendChild(opt);
        }
        // Set after the options exist — marking an option selected before it is appended does
        // not survive insertion.
        select.value = this.optimizerSortMode;
        select.addEventListener('change', () => {
            this.optimizerSortMode = select.value;
            container.innerHTML = '';
            this._renderOptimizerResults(container, result, achievableStats, loadoutItemMap);
        });
        sortRow.appendChild(select);

        return sortRow;
    }

    /**
     * The worn piece a slot's cost may count as sold. Enhancing the same item, or trading up a piece this skill uses,
     * frees it. Combat gear that only happens to be in the loadout, and a piece another loadout wears, stay.
     * @param {{itemHrid: string, enhancementLevel: number}|null} worn
     * @param {Object} slotData
     * @param {Object} result
     * @returns {{itemHrid: string, enhancementLevel: number}|null}
     */
    _sellable(worn, slotData, result) {
        if (!worn) return null;
        const next = slotData.progression.find(
            (entry) => entry.itemHrid && (entry.xpScore > result.xpBaseline || entry.goldScore > result.goldBaseline)
        );
        if (next?.itemHrid === worn.itemHrid) return worn;
        if (!helpsSkill(worn.itemHrid, result.skill)) return null;
        return wornByAnotherLoadout(worn.itemHrid, result.setupKey) ? null : worn;
    }

    /**
     * Metrics for one slot's sort key, derived from the first breakpoint that beats the slot's
     * baseline — the same upgrade the Compare-mode row itself displays, so every sort mode ranks
     * the upgrade shown rather than a separately-derived aggregate.
     *
     * A null cost (unpriceable) leaves both gold-denominated ratios null rather than treating the
     * upgrade as free; _sortValueFor sorts those last. A zero baseline with a real gain (no
     * unequipped action prices at all, so the empty-slot rate is 0) scores that axis's percentage
     * Infinity rather than 0 — a ratio against zero is undefined, and treating it as "no gain"
     * would bury the best upgrade on the board under every row that made no improvement at all.
     *
     * @param {Object} slotData - One entry of optimizeSkill()'s `slots`
     * @param {{itemHrid: string, enhancementLevel: number}|null} loadoutEntry - Compare loadout item
     * @param {number} xpBaseline
     * @param {number} goldBaseline
     * @returns {{entry: Object|null, cost: number|null, xpPct: number, goldPct: number, xpDelta: number,
     *   goldDelta: number, xpPerMillion: number|null, paybackHours: number|null,
     *   xpRatio: number|null, profitRatio: number|null}}
     */
    _computeSlotMetrics(slotData, loadoutEntry, xpBaseline, goldBaseline) {
        const entry = slotData.progression.find(
            (e) => e.itemHrid && (e.xpScore - xpBaseline > 0 || e.goldScore - goldBaseline > 0)
        );
        if (!entry) {
            return {
                entry: null,
                cost: null,
                xpPct: 0,
                goldPct: 0,
                xpDelta: 0,
                goldDelta: 0,
                xpPerMillion: null,
                paybackHours: null,
                xpRatio: null,
                profitRatio: null,
            };
        }

        const xpDelta = entry.xpScore - xpBaseline;
        const goldDelta = entry.goldScore - goldBaseline;
        const cost = calculateSlotUpgradeCost(entry.itemHrid, entry.enhancementLevel ?? entry.breakpoint, loadoutEntry);

        // A zero net cost with a real gain is the best possible ratio (free XP, instant payback),
        // not an absent one — only an unpriceable or gainless row has no ratio at all.
        const xpPerMillion = cost === null || xpDelta <= 0 ? null : cost > 0 ? (xpDelta / cost) * 1_000_000 : Infinity;
        const paybackHours = cost === null || goldDelta <= 0 ? null : cost > 0 ? cost / goldDelta : 0;
        // Cost per 0.01 percentage point of improvement. Unlike the broader value metrics,
        // these modes require a positive baseline, while a zero net cost is the best possible
        // ratio: selling the compared item can fully pay for a real improvement.
        const xpRatio =
            cost !== null && cost >= 0 && xpDelta > 0 && xpBaseline > 0
                ? cost / ((xpDelta / xpBaseline) * 100 * 100)
                : null;
        const profitRatio =
            cost !== null && cost >= 0 && goldDelta > 0 && goldBaseline > 0
                ? cost / ((goldDelta / goldBaseline) * 100 * 100)
                : null;

        // A zero baseline with a real gain (e.g. every unequipped gathering action scores 0
        // gold/hr because its output is unpriced) has no rate to take a ratio against — that is
        // an undefined percentage, not a 0% one, and it must not sort as "no gain". Score it
        // Infinity, the same "best possible" value _sortValueFor already gives a net-zero-cost
        // upgrade elsewhere in this file.
        return {
            entry,
            cost,
            xpPct: xpDelta > 0 ? (xpBaseline > 0 ? (xpDelta / xpBaseline) * 100 : Infinity) : 0,
            goldPct: goldDelta > 0 ? (goldBaseline > 0 ? (goldDelta / goldBaseline) * 100 : Infinity) : 0,
            // Kept alongside the percentages because the baseline is shared by every slot in the
            // panel: when it is zero, every percentage is Infinity and only these still rank.
            xpDelta,
            goldDelta,
            xpPerMillion,
            paybackHours,
            xpRatio,
            profitRatio,
        };
    }

    /**
     * Order two slots under the chosen sort mode.
     *
     * Slot order is the tiebreak, so an unrankable pair keeps a stable, familiar layout
     * instead of shuffling between renders. Reaching that tiebreak needs the NaN guard:
     * an unpriceable slot scores `Infinity` and a slot the sale pays for outright scores
     * `-Infinity`, so two of either subtract to NaN — and a comparator that returns NaN is
     * not a total order.
     *
     * @param {{index: number, metrics: Object}} a - One slot view
     * @param {{index: number, metrics: Object}} b - The other
     * @param {string} goal - 'xp' | 'gold', the skill's own optimization goal
     * @param {string} sortMode - One of SORT_MODES' `value`s
     * @returns {number} Negative when `a` sorts first
     */
    _compareSlotViews(a, b, goal, sortMode) {
        const diff = this._sortValueFor(a.metrics, goal, sortMode) - this._sortValueFor(b.metrics, goal, sortMode);
        if (diff !== 0 && !Number.isNaN(diff)) return diff;

        // The baseline belongs to the panel, not the slot, so a zero baseline makes every row's
        // percentage Infinity at once: the primary key ties for the whole list and the gain modes
        // would fall straight to slot order, which is not a ranking. The absolute gain is the only
        // thing still telling those rows apart.
        const byGain = this._gainTiebreakFor(a.metrics, sortMode) - this._gainTiebreakFor(b.metrics, sortMode);
        if (byGain !== 0 && !Number.isNaN(byGain)) return byGain;

        return a.index - b.index;
    }

    /**
     * Ascending secondary key for the two gain modes — the absolute gain, negated so the largest
     * sorts first. Zero for every other mode, whose ties are cost-derived and genuinely equal.
     *
     * @param {Object} metrics - Result of _computeSlotMetrics
     * @param {string} sortMode - One of SORT_MODES' `value`s
     * @returns {number}
     */
    _gainTiebreakFor(metrics, sortMode) {
        if (sortMode === 'xpGain') return -(metrics.xpDelta ?? 0);
        if (sortMode === 'goldGain') return -(metrics.goldDelta ?? 0);
        return 0;
    }

    /**
     * Ascending sort key for one slot — lower sorts first. A slot with nothing actionable, or
     * with no figure for the requested mode (an unpriceable cost, or a gain the mode measures
     * that this row does not have), sorts last whatever the mode.
     * @param {Object} metrics - Result of _computeSlotMetrics
     * @param {string} goal - 'xp' | 'gold', the skill's own optimization goal
     * @param {string} sortMode - One of SORT_MODES' `value`s
     * @returns {number}
     */
    _sortValueFor(metrics, goal, sortMode) {
        if (!metrics.entry) return Infinity;
        switch (sortMode) {
            case 'payback':
                return metrics.paybackHours ?? Infinity;
            case 'cost':
                return metrics.cost ?? Infinity;
            case 'xpGain':
                return -metrics.xpPct;
            case 'goldGain':
                return -metrics.goldPct;
            case 'xpRatio':
                return metrics.xpRatio ?? Infinity;
            case 'profitRatio':
                return metrics.profitRatio ?? Infinity;
            case 'value':
            default:
                return goal === 'gold' ? (metrics.paybackHours ?? Infinity) : -(metrics.xpPerMillion ?? -Infinity);
        }
    }

    /**
     * Render one slot's recommendation(s) into the container.
     * @param {HTMLElement} container
     * @param {Object} slotData - One entry of optimizeSkill()'s `slots`
     * @param {{itemHrid: string, enhancementLevel: number}|null} loadoutEntry - Compare loadout item
     * @param {number} xpBaseline - XP/hr this slot's gains are measured against
     * @param {number} goldBaseline - Gold/hr this slot's gains are measured against
     * @param {string|null} [goldWarning]
     * @param {string|null} [setupGoal] - What ranked the slot inside a compared setup; null when it was scored alone
     * @param {Object|null} [soldEntry] - What the cost assumes is sold; null keeps the worn piece
     * @returns {boolean} Whether any rendered row could not be priced (drives the panel warning)
     */
    _renderSlotRow(
        container,
        slotData,
        loadoutEntry = null,
        xpBaseline = 0,
        goldBaseline = 0,
        goldWarning = null,
        setupGoal = null,
        soldEntry = loadoutEntry
    ) {
        const loadoutItemHrid = loadoutEntry?.itemHrid ?? null;
        let hasUnpricedCost = false;
        // Inside a setup, nothing beating it at the last breakpoint means the worn piece is the best there is
        const optimalItemHrid =
            slotData.progression[slotData.progression.length - 1]?.itemHrid ??
            (setupGoal ? loadoutItemHrid : undefined);

        const row = document.createElement('div');
        row.style.cssText = 'margin-bottom: 10px;';

        // Slot label + loadout diff indicator
        const headerRow = document.createElement('div');
        headerRow.style.cssText = 'display: flex; align-items: center; gap: 6px; margin-bottom: 2px;';

        const slotLabel = document.createElement('div');
        slotLabel.style.cssText =
            'font-size: 10px; color: rgba(255,255,255,0.38); text-transform: uppercase; letter-spacing: 0.04em;';
        slotLabel.textContent = slotData.name;
        headerRow.appendChild(slotLabel);

        if (loadoutItemHrid !== null) {
            const enhStr = ` +${loadoutEntry.enhancementLevel}`;
            if (loadoutItemHrid === optimalItemHrid) {
                const check = document.createElement('span');
                check.textContent = `✓${enhStr}`;
                check.style.cssText = `font-size: 10px; color: ${config.COLOR_PROFIT};`;
                headerRow.appendChild(check);
            } else {
                const diff = document.createElement('span');
                const loadoutName = loadoutItemHrid ? this._getItemName(loadoutItemHrid) || loadoutItemHrid : 'empty';
                diff.textContent = `≠ ${loadoutName}${enhStr}`;
                diff.style.cssText = `font-size: 10px; color: ${config.COLOR_WARNING}; font-style: italic;`;
                headerRow.appendChild(diff);
            }
        }

        row.appendChild(headerRow);

        const spriteUrl =
            document.querySelector('use[href*="items_sprite"]')?.getAttribute('href')?.split('#')[0] ?? null;

        if (loadoutEntry) {
            // Per-breakpoint view: one row per enhancement level where the user has something to gain
            let prevItemHrid = null;
            let anyVisible = false;
            for (const entry of slotData.progression) {
                if (!entry.itemHrid) {
                    prevItemHrid = null;
                    continue;
                }
                const xpDelta = entry.xpScore - xpBaseline;
                const goldDelta = entry.goldScore - goldBaseline;
                if (xpDelta <= 0 && goldDelta <= 0) {
                    prevItemHrid = entry.itemHrid;
                    continue;
                }
                anyVisible = true;

                const entryRow = document.createElement('div');
                entryRow.className = RESULT_ROW_CLASS;
                entryRow.style.cssText = 'display: flex; align-items: baseline; gap: 8px; padding: 1px 0 1px 6px;';

                const bpSpan = document.createElement('span');
                bpSpan.style.cssText =
                    'font-size: 10px; color: rgba(255,255,255,0.35); flex-shrink: 0; min-width: 32px;';
                // A refined item is scored at +10 however low the bucket; say the level it was scored at
                bpSpan.textContent = `+${entry.enhancementLevel ?? entry.breakpoint}`;
                if ((entry.enhancementLevel ?? entry.breakpoint) !== entry.breakpoint) {
                    bpSpan.title =
                        'Refined equipment is scored at +10 at least — below that it is never worth enhancing';
                }
                entryRow.appendChild(bpSpan);

                const isRepeat = entry.itemHrid === prevItemHrid;
                const isDifferentFromLoadout = entry.itemHrid !== loadoutItemHrid;
                const nameColor = isRepeat
                    ? 'rgba(255,255,255,0.3)'
                    : isDifferentFromLoadout
                      ? config.COLOR_ACCENT
                      : 'rgba(255,255,255,0.85)';
                const nameSpan = document.createElement('span');
                nameSpan.style.cssText = `font-size: 12px; color: ${nameColor}; font-weight: ${!isRepeat && isDifferentFromLoadout ? '600' : '400'};`;
                nameSpan.textContent = entry.itemName;
                entryRow.appendChild(nameSpan);

                const gainEl = this._makeGainEl(
                    entry.xpScore,
                    xpBaseline,
                    entry.goldScore,
                    goldBaseline,
                    spriteUrl,
                    goldWarning
                );
                if (gainEl) entryRow.appendChild(gainEl);

                // Netted against selling the compared loadout's item for this slot — the player
                // is swapping, not buying a second copy.
                const cost = calculateSlotUpgradeCost(
                    entry.itemHrid,
                    entry.enhancementLevel ?? entry.breakpoint,
                    soldEntry
                );
                if (cost === null) hasUnpricedCost = true;
                const costEl = this._makeCostPaybackEl(cost, xpDelta, goldDelta, spriteUrl, goldWarning);
                if (!soldEntry) {
                    const kept = this._getItemName(loadoutItemHrid) || loadoutItemHrid;
                    costEl.title = `Full price: ${kept} is not counted as sold`;
                }
                entryRow.appendChild(costEl);

                row.appendChild(entryRow);
                prevItemHrid = entry.itemHrid;
                break; // only show the immediate next step
            }
            if (!anyVisible) {
                const none = document.createElement('div');
                none.style.cssText =
                    'padding: 1px 0 1px 6px; font-size: 11px; color: rgba(255,255,255,0.25); font-style: italic;';
                none.textContent =
                    setupGoal === 'gold' ? 'Nothing here earns more gold' : 'Already at optimal enhancement';
                row.appendChild(none);
            }
        } else {
            // Grouped tier view (no compare selected): collapse same-item runs into one row
            const tiers = this._groupTiers(slotData.progression);
            for (let i = 0; i < tiers.length; i++) {
                const tier = tiers[i];
                const tierRow = document.createElement('div');
                tierRow.className = RESULT_ROW_CLASS;
                tierRow.style.cssText = 'display: flex; align-items: baseline; gap: 8px; padding: 1px 0 1px 6px;';

                const range = document.createElement('span');
                range.style.cssText =
                    'font-size: 10px; color: rgba(255,255,255,0.35); flex-shrink: 0; min-width: 56px;';
                const isLast = i === tiers.length - 1;
                range.textContent = isLast ? `+${tier.fromBp}+` : `+${tier.fromBp} – +${tier.toBp}`;
                tierRow.appendChild(range);

                const name = document.createElement('span');
                name.style.cssText = `font-size: 12px; color: ${i === 0 ? 'rgba(255,255,255,0.85)' : config.COLOR_ACCENT}; font-weight: ${i > 0 ? '600' : '400'};`;
                name.textContent = tier.itemName;
                tierRow.appendChild(name);

                const gainEl = this._makeGainEl(
                    tier.xpScore,
                    xpBaseline,
                    tier.goldScore,
                    goldBaseline,
                    spriteUrl,
                    goldWarning
                );
                if (gainEl) tierRow.appendChild(gainEl);

                // No Compare loadout means no item to sell against, so this is the full buy price.
                const cost = calculateSlotUpgradeCost(tier.itemHrid, tier.fromEnhancementLevel, null);
                if (cost === null) hasUnpricedCost = true;
                const costEl = this._makeCostPaybackEl(
                    cost,
                    tier.xpScore - xpBaseline,
                    tier.goldScore - goldBaseline,
                    spriteUrl,
                    goldWarning
                );
                if (costEl) tierRow.appendChild(costEl);

                row.appendChild(tierRow);
            }
        }

        container.appendChild(row);
        return hasUnpricedCost;
    }

    /**
     * The XP and gold gains a recommendation buys.
     * @param {number} xpScore
     * @param {number} xpBaseline
     * @param {number} goldScore
     * @param {number} goldBaseline
     * @param {string|null} spriteUrl - Item sprite sheet URL, for the coin glyph
     * @param {string|null} [goldWarning] - Why the gold gain is not the whole story (an unpriced item)
     * @returns {HTMLElement|null}
     */
    _makeGainEl(xpScore, xpBaseline, goldScore, goldBaseline, spriteUrl, goldWarning = null) {
        const gainParts = [];

        if (xpScore > xpBaseline) {
            const delta = xpScore - xpBaseline;
            // A zero baseline (e.g. every unequipped action scores 0 XP/hr) has no rate to take
            // a ratio against — the gain is real but "% of zero" is undefined, not 0.
            const pctText = xpBaseline > 0 ? ` (+${((delta / xpBaseline) * 100).toFixed(1)}%)` : ' (new)';
            const span = document.createElement('span');
            span.textContent = `+${formatKMB(delta)} XP${pctText}`;
            gainParts.push(span);
        }

        if (goldScore > goldBaseline) {
            const delta = goldScore - goldBaseline;
            const pctText = goldBaseline > 0 ? ` (+${((delta / goldBaseline) * 100).toFixed(1)}%)` : ' (new)';
            const span = document.createElement('span');
            span.style.cssText = 'display: inline-flex; align-items: center; gap: 2px;';
            if (goldWarning) {
                span.title = goldWarning;
                span.style.cursor = 'help';
            }
            span.appendChild(document.createTextNode(`${goldWarning ? '⚠ ' : ''}+${formatKMB(delta)}`));
            if (spriteUrl) {
                const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
                svg.setAttribute('width', '12');
                svg.setAttribute('height', '12');
                svg.style.flexShrink = '0';
                const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
                use.setAttribute('href', `${spriteUrl}#coin`);
                svg.appendChild(use);
                span.appendChild(svg);
            } else {
                span.appendChild(document.createTextNode(' G'));
            }
            span.appendChild(document.createTextNode(pctText));
            gainParts.push(span);
        }

        // Inside a whole setup a change can win on one axis and lose on the other; hiding the loss would sell it short
        const loses = (score, baseline) => score < baseline - Math.abs(baseline) * 1e-9;
        const losses = [];
        if (loses(xpScore, xpBaseline)) losses.push(`−${formatKMB(xpBaseline - xpScore)} XP`);
        if (loses(goldScore, goldBaseline)) losses.push(`−${formatKMB(goldBaseline - goldScore)} gold`);
        for (const text of gainParts.length ? losses : []) {
            const span = document.createElement('span');
            span.style.color = '#eab308';
            span.textContent = text;
            gainParts.push(span);
        }

        if (!gainParts.length) return null;

        const wrapper = document.createElement('span');
        wrapper.className = RESULT_FIGURES_CLASS;
        wrapper.style.cssText =
            'font-size: 10px; color: rgba(140,210,140,0.65); margin-left: auto; flex-shrink: 0; white-space: nowrap; display: inline-flex; align-items: center; gap: 4px;';
        for (let i = 0; i < gainParts.length; i++) {
            if (i > 0) wrapper.appendChild(document.createTextNode(' · '));
            wrapper.appendChild(gainParts[i]);
        }
        return wrapper;
    }

    /**
     * Cost of a recommendation, plus the value-for-money context the raw XP/Gold gains lack:
     * XP/hr bought per 1M gold, and how long the Gold/hr gain takes to pay the purchase back.
     * A row with no gain on an axis simply omits that ratio, so neither is ever divided by zero.
     * @param {number|null} cost - Net gold cost, or null when the upgrade cannot be priced
     * @param {number} xpDelta - XP/hr gain over baseline
     * @param {number} goldDelta - Gold/hr gain over baseline
     * @param {string|null} spriteUrl - Item sprite sheet URL, for the coin glyph
     * @param {string|null} [goldWarning] - Why the gold gain behind Payback is not the whole story
     * @returns {HTMLElement} The cost line; a net-zero cost says "free" rather than nothing,
     *   because the sort ranks that case first
     */
    _makeCostPaybackEl(cost, xpDelta, goldDelta, spriteUrl, goldWarning = null, vendorNote = null) {
        // A cost leaning on a vendor price is a floor: so is Payback, and XP per gold is a ceiling
        const floor = vendorNote ? '≥ ' : '';
        const mark = (element) => {
            if (!vendorNote) return;
            element.title = element.title ? `${element.title}\n${vendorNote}` : vendorNote;
            element.style.cursor = 'help';
        };
        const parts = [];

        if (cost === null) {
            const span = document.createElement('span');
            span.textContent = 'Cost: unpriced';
            span.title = UNPRICED_COST_WARNING;
            span.style.cursor = 'help';
            parts.push(span);
        } else if (cost <= 0) {
            // `calculateSlotUpgradeCost` floors a swap at zero, so this is an upgrade the
            // sale of the current item fully pays for. Saying so matters because
            // `_computeSlotMetrics` scores exactly this case as instant payback and infinite
            // XP per gold — it sorts to the top of Payback, Cost and Value, and a top row
            // that showed no cost line at all read as a row with nothing to say.
            const span = document.createElement('span');
            span.textContent = 'Cost: free';
            span.title = 'Selling what this slot holds now covers the whole purchase';
            span.style.cursor = 'help';
            parts.push(span);
        } else {
            const costSpan = document.createElement('span');
            costSpan.style.cssText = 'display: inline-flex; align-items: center; gap: 2px;';
            costSpan.appendChild(document.createTextNode(`Cost: ${floor}${formatKMB(cost)}`));
            mark(costSpan);
            costSpan.appendChild(this._makeCoinNode(spriteUrl));
            parts.push(costSpan);

            if (xpDelta > 0) {
                const span = document.createElement('span');
                span.textContent = `${vendorNote ? '≤ ' : ''}${formatKMB((xpDelta / cost) * 1_000_000)} XP/hr per 1M gold`;
                mark(span);
                parts.push(span);
            }

            if (goldDelta > 0) {
                const span = document.createElement('span');
                span.textContent = `${goldWarning ? '⚠ ' : ''}Payback: ${floor}${timeReadable((cost / goldDelta) * 3600)}`;
                if (goldWarning) {
                    span.title = goldWarning;
                    span.style.cursor = 'help';
                }
                mark(span);
                parts.push(span);
            }
        }

        const wrapper = document.createElement('span');
        wrapper.className = RESULT_FIGURES_CLASS;
        wrapper.style.cssText =
            'font-size: 10px; color: rgba(255,255,255,0.4); margin-left: auto; flex-shrink: 0; white-space: nowrap; display: inline-flex; align-items: center; gap: 4px;';
        for (let i = 0; i < parts.length; i++) {
            if (i > 0) wrapper.appendChild(document.createTextNode(' · '));
            wrapper.appendChild(parts[i]);
        }
        return wrapper;
    }

    /**
     * Coin glyph from the page's item sprite sheet, falling back to a plain ' G' when the sheet
     * is not on the page (it is absent until the game renders an item icon).
     * @param {string|null} spriteUrl
     * @returns {Node}
     */
    _makeCoinNode(spriteUrl) {
        if (!spriteUrl) return document.createTextNode(' G');
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', '12');
        svg.setAttribute('height', '12');
        svg.style.flexShrink = '0';
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', `${spriteUrl}#coin`);
        svg.appendChild(use);
        return svg;
    }

    _groupTiers(progression) {
        const tiers = [];
        let current = null;
        for (const entry of progression) {
            if (!entry.itemHrid) {
                current = null;
                continue;
            }
            if (!current || entry.itemHrid !== current.itemHrid) {
                if (current) tiers.push(current);
                current = {
                    itemHrid: entry.itemHrid,
                    itemName: entry.itemName,
                    fromBp: entry.breakpoint,
                    toBp: entry.breakpoint,
                    // Enhancement level this tier's first breakpoint was actually scored at
                    // (refined items are scored at +10 even in lower buckets). xpScore/goldScore
                    // below come from that same entry, so costing the tier at any other level
                    // would divide a gain at one enhancement by a price at another.
                    fromEnhancementLevel: entry.enhancementLevel ?? entry.breakpoint,
                    score: entry.score,
                    xpScore: entry.xpScore,
                    goldScore: entry.goldScore,
                };
            } else {
                current.toBp = entry.breakpoint;
            }
        }
        if (current) tiers.push(current);
        return tiers;
    }

    _makeStat(label, value, color, warningTitle = null) {
        const el = document.createElement('div');
        if (label.includes('Gold')) {
            el.title =
                this.currentSkill === 'Alchemy'
                    ? 'For this item, after any sell tax and tea cost.'
                    : 'For the most profitable ticked action, after sell tax and tea cost.';
        }
        const warningHtml = warningTitle ? ` <sup title="${warningTitle}" style="cursor: help;">⚠</sup>` : '';
        el.innerHTML = `
            <div style="font-size:10px;color:rgba(255,255,255,0.4);text-transform:uppercase;letter-spacing:.05em;margin-bottom:2px;">${label}</div>
            <div style="font-size:15px;font-weight:700;color:${color};">${value > 0 ? formatKMB(value) : '—'}${value > 0 ? warningHtml : ''}</div>
        `;
        return el;
    }

    _makeTeaCol(label, color, teas) {
        const col = document.createElement('div');
        col.style.flex = '1';
        const h = document.createElement('div');
        h.style.cssText = `font-size:11px;font-weight:600;color:${color};margin-bottom:4px;`;
        h.textContent = label;
        col.appendChild(h);
        for (const tea of teas) {
            const row = document.createElement('div');
            row.style.cssText = 'font-size:12px;color:rgba(255,255,255,0.8);padding:1px 0;';
            row.textContent = `• ${tea.name}`;
            col.appendChild(row);
        }
        return col;
    }

    _makeSectionHeader(text) {
        const h = document.createElement('div');
        h.style.cssText = `
            font-size: 11px; font-weight: 600; color: rgba(255,255,255,0.4);
            text-transform: uppercase; letter-spacing: 0.06em;
            margin-bottom: 6px; padding-bottom: 4px;
            border-bottom: 1px solid rgba(255,255,255,0.1);
        `;
        h.textContent = text;
        return h;
    }

    _getItemName(hrid) {
        const gameData = sharedDataManager()?.getInitClientData?.();
        return gameData?.itemDetailMap?.[hrid]?.name || null;
    }

    // -------------------------------------------------------------------------
    // Cleanup
    // -------------------------------------------------------------------------

    cleanup() {
        // Abandons any openForSkill still waiting for the panel to mount
        this._generation++;
        // First: skill pages stop offering the button before anything it would open is torn down
        this._unregisterOpener?.();
        this._unregisterOpener = null;
        if (this.watcher) {
            // createMutationWatcher returns an unwatch function, not the observer
            this.watcher();
            this.watcher = null;
        }
        this._closePicker();
        // Every copy of the panel can carry a tab, a panel and the hide class, not only the one we last used
        for (const tab of document.querySelectorAll(`.${TAB_CLASS}`)) tab.remove();
        for (const panel of document.querySelectorAll(`.${PANEL_CLASS}`)) panel.remove();
        for (const hidden of document.querySelectorAll(`.${HIDE_CLASS}`)) hidden.classList.remove(HIDE_CLASS);
        this.tabBtn?.remove();
        this.panel?.remove();
        this.contentParent?.classList.remove(HIDE_CLASS);
        STYLE_EL.remove();
        this.tabBtn = null;
        this.panel = null;
        this.contentParent = null;
        this.isActive = false;
        this.isInitialized = false;

        // A character switch runs cleanup() then initialize() again for the
        // new character. lastOptimizerResult was computed against the
        // departing character's level and item availability — left standing,
        // reopening the Optimizer tab (with no click on "Optimize") renders
        // it immediately, mislabelled as the new character's numbers.
        // The compared and picked loadouts are the departing character's
        // too, and so are its best Alchemy items.
        this.lastOptimizerResult = null;
        this._optimizerDrawn = null;
        this._optimizerRunInputs = null;
        this._optimizerStaleNote = null;
        this.compareKey = null;
        this.simLoadoutKey = null;
        this._forgetSetupChoices();
        loadoutStore().offUpdate?.(this._onLoadoutsChanged);
        this.alchemyItemOverride = null;
        this.alchemyGoal = 'gold';
        this._alchemyBasis.clear();
        this._renderAlchemyRow = null;
        // The Simulator's own inputs were picked from the departing character's loadouts (gear,
        // drinks) and action list; a new character starts from an empty setup
        this.equipment = new Map();
        this.teas = [null, null, null];
        this.selectedActionHrids = null;
        this._resultsArea = null;
        this._actionBtn = null;
        this._actionBtnGetLabel = null;
        this._slotBtns.clear();
        this._teaBtns = [];
        this._talismanSection?.detach();
        this._talismanSection = null;
        this._unsubscribeTalismans?.();
        this._unsubscribeTalismans = null;
        this._unregisterOpener?.();
        this._unregisterOpener = null;
    }
}

const skillingSimulatorUI = new SkillingSimulatorUI();

export { skillingSimulatorUI };

export default {
    name: 'Skilling Simulator',
    initialize: () => skillingSimulatorUI.initialize(),
    cleanup: () => {
        try {
            return skillingSimulatorUI.cleanup();
        } catch (error) {
            console.error('[Skilling Optimizer] Disable failed part-way:', error);
        } finally {
            skillingSimulatorUI.isActive = false;
            skillingSimulatorUI.isInitialized = false;
        }
    },
};
