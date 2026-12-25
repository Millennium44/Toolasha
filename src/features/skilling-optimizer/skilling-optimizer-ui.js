/**
 * Skilling Simulator UI
 * Injects a "Optimizer" tab next to Loadouts in the character panel.
 * Lets the user configure equipment + teas (optionally loading from a saved loadout),
 * pick which actions to include, and simulate XP/hr + Gold/hr.
 */

import config from '../../core/config.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import {
    calculateSkillPerformance,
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
import { scoreEquipmentSetup } from '../../utils/tea-optimizer.js';
import { rankHouseRoomUpgrades, compareHouseRoiRows } from '../../utils/house-roi.js';
import { vendorPriceNote } from '../../utils/house-cost-calculator.js';
import { formatKMB, timeReadable } from '../../utils/formatters.js';
import { buildEnhancementLevelMap } from '../../utils/loadout-scraper.js';
import loadoutSnapshotLocal from '../combat/loadout-snapshot.js';
import { loadoutSnapshot, dataManager as sharedDataManager } from '../../utils/bundle-bridge.js';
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
} from '../../utils/talisman-bonuses.js';
import { gearAbovePlannedLevel, gearRemovedNote } from './skilling-gear-level.js';
import { SkillingTalismanSection, skillingTalismansAvailable } from '../talismans/skilling-talisman-section.js';
import { mutationsTouchSelector } from '../../utils/mutation-filter.js';

function getLoadoutSnapshot() {
    return loadoutSnapshot() || loadoutSnapshotLocal;
}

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

/**
 * The warning the Equipment Progression's gold figures carry, if any.
 * @param {Object} result - optimizeSkill() result
 * @returns {string|null}
 */
function unpricedGoldWarning(result) {
    if (!result?.goldHasMissingPrices) return null;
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

const STYLE_EL = document.createElement('style');
STYLE_EL.textContent = `.${HIDE_CLASS} [class*="TabsComponent_tabPanelsContainer"] { display: none !important; }`;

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
        this.optimizerLoadout = null;
        // Name of the loadout picked in the Simulator's Loadout dropdown (null: none); the Talismans section ranks on it
        this.simLoadoutName = null;
        this.optimizerSortMode = 'value';
        this.houseSortMode = 'value';
        this.alchemyItemOverride = null;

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
        }
        const available = getSkillActionsForDisplay(skillName, this.currentLevel, this.equipment).filter(
            (action) => action.available
        );
        const chosen = available.find((action) => action.hrid === actionHrid) ?? available[0] ?? null;
        this.selectedActionHrids = chosen ? new Set([chosen.hrid]) : null;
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

        if (this.currentMode === 'simulator') {
            panel.appendChild(this._buildEquipmentSection());
            panel.appendChild(this._buildTeasSection());

            const simulateBtn = document.createElement('button');
            simulateBtn.type = 'button';
            simulateBtn.textContent = 'Simulate';
            styleGameButton(simulateBtn, 'primary');
            Object.assign(simulateBtn.style, { marginTop: '12px', padding: '0 20px' });
            simulateBtn.addEventListener('click', () => {
                simulateBtn.textContent = 'Simulating…';
                simulateBtn.disabled = true;
                requestAnimationFrame(() =>
                    setTimeout(() => {
                        // The panel was torn down (a character switch, a tab change) while the frame
                        // waited: its character is gone, so there is nothing to simulate for
                        if (this.panel !== panel) return;
                        this._runSimulation();
                        simulateBtn.textContent = 'Simulate';
                        simulateBtn.disabled = false;
                    }, 0)
                );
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
            const noneOpt = document.createElement('option');
            noneOpt.value = '';
            noneOpt.textContent = '— None —';
            compareSelect.appendChild(noneOpt);
            for (const snap of getLoadoutSnapshot().getAllSnapshots()) {
                const opt = document.createElement('option');
                opt.value = snap.name;
                opt.textContent = snap.name + (snap.isDefault ? ' ★' : '');
                if (this.optimizerLoadout?.name === snap.name) opt.selected = true;
                compareSelect.appendChild(opt);
            }
            compareSelect.addEventListener('change', () => {
                const name = compareSelect.value;
                this.optimizerLoadout = name
                    ? getLoadoutSnapshot()
                          .getAllSnapshots()
                          .find((s) => s.name === name) || null
                    : null;
                this._refreshOptimizerStale();
            });
            compareRow.appendChild(compareLabel);
            compareRow.appendChild(compareSelect);
            panel.appendChild(compareRow);

            if (this.currentSkill === 'Alchemy') {
                panel.appendChild(this._buildAlchemyItemOverrideRow());
            }

            const optimizeBtn = document.createElement('button');
            optimizeBtn.type = 'button';
            optimizeBtn.textContent = 'Optimize';
            styleGameButton(optimizeBtn, 'primary');
            optimizeBtn.style.padding = '0 20px';

            const resultsArea = document.createElement('div');
            resultsArea.style.marginTop = '16px';

            optimizeBtn.addEventListener('click', () => {
                optimizeBtn.textContent = 'Optimizing…';
                optimizeBtn.disabled = true;
                requestAnimationFrame(() =>
                    setTimeout(() => {
                        // Torn down while the frame waited (a character switch runs cleanup()): the
                        // optimizer would score the new character at the old character's level and
                        // leave that result standing as lastOptimizerResult
                        if (this.panel !== panel) return;
                        const result = optimizeSkill(
                            this.currentSkill,
                            this.currentLevel,
                            this.selectedActionHrids,
                            this.alchemyItemOverride
                        );
                        this.lastOptimizerResult = result;
                        this._optimizerRunInputs = this._optimizerInputs();
                        this._refreshOptimizerStale();

                        // Build loadout item map for comparison
                        const loadoutItemMap = new Map();
                        if (this.optimizerLoadout) {
                            // Resolved levels — the stored ones are frozen at last save
                            for (const eq of getLoadoutSnapshot().resolveEquipment(this.optimizerLoadout)) {
                                if (eq.itemHrid)
                                    loadoutItemMap.set(eq.itemLocationHrid, {
                                        itemHrid: eq.itemHrid,
                                        enhancementLevel: eq.enhancementLevel || 0,
                                    });
                            }
                        }

                        // Only equip recommendations the player actually owns. An
                        // unavailable recommendation must not replace comparison gear.
                        const achievableEquipment = result
                            ? buildAchievableEquipment(result.slots, buildEnhancementLevelMap(), loadoutItemMap)
                            : new Map(loadoutItemMap);

                        // Performance with achievable equipment and optimal teas for each goal
                        const xpAchievable = result
                            ? findOptimalTeas(
                                  this.currentSkill,
                                  'xp',
                                  null,
                                  null,
                                  null,
                                  result.alchemyContext,
                                  achievableEquipment,
                                  this.selectedActionHrids,
                                  this.currentLevel
                              )
                            : null;
                        // No Alchemy item to price means no Gold answer; skip the search
                        const hasGoldBasis =
                            this.currentSkill?.toLowerCase() !== 'alchemy' || Boolean(result?.alchemyContext);
                        const goldAchievable =
                            result && hasGoldBasis
                                ? findOptimalTeas(
                                      this.currentSkill,
                                      'gold',
                                      null,
                                      null,
                                      null,
                                      result.alchemyContext,
                                      achievableEquipment,
                                      this.selectedActionHrids,
                                      this.currentLevel
                                  )
                                : null;

                        optimizeBtn.textContent = 'Optimize';
                        optimizeBtn.disabled = false;
                        resultsArea.innerHTML = '';
                        if (result) {
                            this._renderOptimizerResults(
                                resultsArea,
                                result,
                                { xpResult: xpAchievable, goldResult: goldAchievable },
                                loadoutItemMap.size > 0 ? loadoutItemMap : null
                            );
                        } else if (this.currentSkill === 'Alchemy') {
                            resultsArea.textContent = 'The Alchemy action and item cannot be optimized together.';
                        }
                    }, 0)
                );
            });

            const staleNote = document.createElement('div');
            staleNote.style.cssText = 'display: none; margin-top: 8px; font-size: 11px; color: #eab308;';
            this._optimizerStaleNote = staleNote;

            panel.appendChild(optimizeBtn);
            panel.appendChild(staleNote);
            panel.appendChild(resultsArea);
            this._resultsArea = resultsArea;
            this._refreshOptimizerStale();

            if (this.lastOptimizerResult)
                this._renderOptimizerResults(resultsArea, this.lastOptimizerResult, null, null);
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

    _buildAlchemyItemOverrideRow() {
        const wrap = document.createElement('div');
        wrap.style.cssText = 'display: flex; flex-direction: column; gap: 4px; margin-bottom: 8px;';

        const row = document.createElement('div');
        row.style.cssText = 'display: flex; align-items: center; gap: 8px;';
        const label = document.createElement('span');
        label.textContent = 'Alchemy Item:';
        label.style.cssText = 'color: rgba(255,255,255,0.5); font-size: 12px; width: 76px; flex-shrink: 0;';
        row.appendChild(label);

        const selectCss =
            'background: #2a2a2a; color: #fff; border: 1px solid rgba(255,255,255,0.2); border-radius: 4px; padding: 4px 8px; font-size: 12px; cursor: pointer;';
        const itemSelect = document.createElement('select');
        itemSelect.classList.add('toolasha-select');
        itemSelect.style.cssText = `${selectCss} flex: 1; min-width: 0;`;
        const auto = document.createElement('option');
        auto.value = '';
        auto.textContent = '— Auto (running action) —';
        itemSelect.appendChild(auto);
        for (const item of getAlchemyItemOptions()) {
            const option = document.createElement('option');
            option.value = item.hrid;
            option.textContent = item.name;
            option.selected = this.alchemyItemOverride?.itemHrid === item.hrid;
            itemSelect.appendChild(option);
        }
        row.appendChild(itemSelect);

        const typeSelect = document.createElement('select');
        typeSelect.classList.add('toolasha-select');
        typeSelect.style.cssText = `${selectCss} width: 105px; flex-shrink: 0;`;
        for (const [value, text] of [
            ['decompose', 'Decompose'],
            ['coinify', 'Coinify'],
            ['transmute', 'Transmute'],
            ['unrefine', 'Unrefine'],
        ]) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = text;
            option.selected = (this.alchemyItemOverride?.actionType || 'decompose') === value;
            typeSelect.appendChild(option);
        }
        row.appendChild(typeSelect);

        const levelInput = document.createElement('input');
        levelInput.type = 'number';
        levelInput.min = '0';
        levelInput.max = String(maxEnhancementLevel());
        levelInput.value = String(this.alchemyItemOverride?.enhancementLevel || 0);
        levelInput.title = 'Enhancement level (ignored for Transmute)';
        levelInput.style.cssText = `${selectCss} width: 44px; flex-shrink: 0; cursor: text;`;
        row.appendChild(levelInput);
        wrap.appendChild(row);

        const apply = () => {
            this.alchemyItemOverride = itemSelect.value
                ? {
                      itemHrid: itemSelect.value,
                      actionType: typeSelect.value,
                      enhancementLevel: Number.parseInt(levelInput.value, 10) || 0,
                  }
                : null;
            this._refreshOptimizerStale();
        };
        itemSelect.addEventListener('change', apply);
        typeSelect.addEventListener('change', apply);
        levelInput.addEventListener('change', apply);

        const hint = document.createElement('div');
        hint.style.cssText = 'color: rgba(255,255,255,0.35); font-size: 10px; font-style: italic;';
        hint.textContent = 'Auto uses the action actually running; select an item to plan a different action.';
        wrap.appendChild(hint);
        return wrap;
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
            this._populateLoadoutSelect(loadoutSelect);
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
            this._refreshOptimizerStale();
        };

        skillSelect.addEventListener('change', () => {
            this.currentSkill = skillSelect.value;
            this.currentLevel = getPlayerSkillLevel(this.currentSkill);
            this.teas = [null, null, null];
            this.selectedActionHrids = null;
            this._takeOffGearAbovePlannedLevel();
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

    _populateLoadoutSelect(select) {
        const empty = document.createElement('option');
        empty.value = '';
        empty.textContent = '— No loadout —';
        select.appendChild(empty);

        const snapshots = getLoadoutSnapshot().getAllSnapshots();
        for (const snap of snapshots) {
            const opt = document.createElement('option');
            opt.value = snap.name;
            opt.textContent = snap.name + (snap.isDefault ? ' ★' : '');
            select.appendChild(opt);
        }
        // A rebuilt panel shows the loadout the Talismans section is still ranking on (gone: no loadout)
        if (this.simLoadoutName && snapshots.some((snap) => snap.name === this.simLoadoutName)) {
            select.value = this.simLoadoutName;
        } else {
            this.simLoadoutName = null;
        }
    }

    /**
     * What an Optimize run depends on besides the skill and level (a change of those clears the result): the actions
     * picked, the loadout compared and the Alchemy item. Kept as plain values so two readings compare.
     * @returns {{actions: string|null, loadout: string|null, alchemy: string|null}}
     */
    _optimizerInputs() {
        const override = this.alchemyItemOverride;
        return {
            actions: this.selectedActionHrids ? [...this.selectedActionHrids].sort().join('|') : null,
            loadout: this.optimizerLoadout?.name ?? null,
            alchemy: override ? `${override.itemHrid}|${override.actionType}|${override.enhancementLevel || 0}` : null,
        };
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
     * slots), the Equipment rows as they stand now over it, and the teas as shown. Null with no loadout picked, outside
     * the Simulator, or when the loadout is gone: the section then ranks on the skill's own loadout. Never mixes in
     * live slots. A fresh Map each call.
     * @returns {{key: string, label: string, detail: string, note: string, equipment: Map, drinks: Array}|null}
     */
    _talismanGearContext() {
        if (this.currentMode !== 'simulator' || !this.simLoadoutName) return null;
        const store = getLoadoutSnapshot();
        const snap = store.getAllSnapshots().find((s) => s.name === this.simLoadoutName);
        if (!snap) return null;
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
        const named = Object.values(snap.talismanIdMap || {}).filter((id) => id).length;
        const keptTalismans = resolveLoadoutTalismans(
            snap.talismanIdMap,
            sharedDataManager()?.getCharacterTalismans?.() || []
        );
        const kept = keptTalismans.length;
        return {
            key: JSON.stringify([
                'loadout',
                snap.name,
                belt ? [belt.itemHrid, belt.enhancementLevel || 0] : null,
                snap.talismanIdMap || null,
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
            // The loadout's own talisman records (the Map carries their summed bonuses only)
            talismans: keptTalismans,
        };
    }

    _loadLoadout(name) {
        this.simLoadoutName = name || null;
        if (!name) {
            this._notifyTalismans();
            return;
        }
        const snap = getLoadoutSnapshot()
            .getAllSnapshots()
            .find((s) => s.name === name);
        if (!snap) {
            this.simLoadoutName = null;
            this._notifyTalismans();
            return;
        }

        // Load equipment
        this.equipment.clear();
        for (const eq of getLoadoutSnapshot().resolveEquipment(snap)) {
            if (eq.itemHrid) {
                this.equipment.set(eq.itemLocationHrid, {
                    itemHrid: eq.itemHrid,
                    enhancementLevel: eq.enhancementLevel || 0,
                });
            }
        }

        // Load drinks
        this.teas = [
            snap.drinks?.[0]?.itemHrid || null,
            snap.drinks?.[1]?.itemHrid || null,
            snap.drinks?.[2]?.itemHrid || null,
        ];

        // Update slot UI
        this._takeOffGearAbovePlannedLevel();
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
            this._notifyTalismans();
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
            this._notifyTalismans();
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
                this._notifyTalismans();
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
            this._notifyTalismans();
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
                this._notifyTalismans();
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

    _openItemPicker(anchorEl, items, currentHrid, onSelect) {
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
            emptyRow.textContent = '— Empty —';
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
            this._refreshOptimizerStale();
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
                this._refreshOptimizerStale();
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

        const result = calculateSkillPerformance(
            this.currentSkill,
            this.equipment,
            this.teas,
            this.currentLevel,
            this.selectedActionHrids,
            { alchemyContext: this.currentSkill === 'Alchemy' ? this.alchemyItemOverride : null }
        );

        this._resultsArea.innerHTML = '';

        const section = document.createElement('div');
        section.appendChild(this._makeSectionHeader('Results'));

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

        if (result.teaCostPerHour > 0) {
            const cost = document.createElement('div');
            cost.style.cssText = 'font-size: 11px; color: rgba(255,255,255,0.4);';
            cost.textContent = `Tea cost: ${formatKMB(result.teaCostPerHour)}/hr`;
            section.appendChild(cost);
        }

        // The XP figure averages every action offered, a blocked one as 0: say so, or the number
        // just reads low
        if (result.blockedActionCount > 0) {
            const blocked = document.createElement('div');
            blocked.style.cssText = 'font-size: 11px; color: #eab308; margin-top: 4px;';
            blocked.textContent =
                `⚠ ${result.blockedActionCount} of ${result.actionsOffered} actions cannot start with these ` +
                'teas (Action Level raises the requirement); they count as 0 XP/hr and no gold.';
            section.appendChild(blocked);
        }

        this._resultsArea.appendChild(section);
    }

    // -------------------------------------------------------------------------
    // Optimizer results rendering
    // -------------------------------------------------------------------------

    _renderOptimizerResults(container, result, achievableStats, loadoutItemMap) {
        const { slots } = result;
        const slotEntries = Object.entries(slots);

        if (result.skill?.toLowerCase() === 'alchemy') {
            const basis = document.createElement('div');
            basis.style.cssText = 'font-size: 11px; margin-bottom: 10px; color: rgba(255,255,255,0.5);';
            if (result.alchemyContext) {
                const context = result.alchemyContext;
                const itemName = this._getItemName(context.itemHrid) || context.itemHrid;
                const typeName = context.actionType.charAt(0).toUpperCase() + context.actionType.slice(1);
                const level = context.enhancementLevel ? ` +${context.enhancementLevel}` : '';
                const source = result.alchemyContextIsManual ? 'selected' : 'running action';
                basis.textContent = `Based on: ${typeName} ${itemName}${level} (${source})`;
            } else {
                basis.style.color = '#f0ad4e';
                basis.textContent = 'No Alchemy item basis: XP uses a representative item; Gold is unavailable.';
            }
            container.appendChild(basis);
        }

        if (!slotEntries.length) {
            const empty = document.createElement('div');
            empty.style.color = 'rgba(255,255,255,0.5)';
            empty.textContent = 'No relevant equipment found for this skill at the selected level.';
            container.appendChild(empty);
            return;
        }

        const progression = this._makeSectionHeader('Equipment Progression');
        progression.title =
            this.currentSkill === 'Alchemy'
                ? 'Gold gains: for this item, after any sell tax, no teas.'
                : 'Gold gains: after sell tax, average over the profitable actions, no teas.';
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
        // Baselines and metrics are computed once per slot up front: the sort needs every slot's
        // metrics before the first row is rendered, and scoreEquipmentSetup is far too expensive
        // to call again per row.
        const slotViews = slotEntries.map(([locationHrid, slotData], index) => {
            const loadoutEntry = loadoutItemMap?.get(locationHrid) ?? null;

            // Use the loadout item's score as the baseline when a compare is selected,
            // so percentages show improvement over what the user currently has.
            // Fall back to global empty baseline when no compare is set.
            let xpBaseline = result.xpBaseline;
            let goldBaseline = result.goldBaseline;
            if (loadoutEntry) {
                const equipment = new Map([[locationHrid, loadoutEntry]]);
                xpBaseline = scoreEquipmentSetup(
                    result.skill,
                    'xp',
                    equipment,
                    result.playerLevel,
                    result.selectedActionHrids,
                    [],
                    result.alchemyContext
                );
                goldBaseline = scoreEquipmentSetup(
                    result.skill,
                    'gold',
                    equipment,
                    result.playerLevel,
                    result.selectedActionHrids,
                    [],
                    result.alchemyContext
                );
            }

            return {
                index,
                slotData,
                loadoutEntry,
                xpBaseline,
                goldBaseline,
                metrics: this._computeSlotMetrics(slotData, loadoutEntry, xpBaseline, goldBaseline),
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
                    goldWarning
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
        const hasGold = goldResult?.optimal?.avgScore > 0;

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
                        'Avg Gold/hr',
                        goldResult.optimal.avgScore,
                        config.COLOR_PROFIT,
                        goldResult.optimal.hasMissingPrices ? UNPRICED_WARNING_TITLE : null
                    )
                );
            container.appendChild(statsRow);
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
        note.textContent = loadoutItemMap
            ? '% shows gain over your compared loadout item for each slot.'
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
     * @returns {boolean} Whether any rendered row could not be priced (drives the panel warning)
     */
    _renderSlotRow(container, slotData, loadoutEntry = null, xpBaseline = 0, goldBaseline = 0, goldWarning = null) {
        const loadoutItemHrid = loadoutEntry?.itemHrid ?? null;
        let hasUnpricedCost = false;
        const optimalItemHrid = slotData.progression[slotData.progression.length - 1]?.itemHrid;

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
                    loadoutEntry
                );
                if (cost === null) hasUnpricedCost = true;
                const costEl = this._makeCostPaybackEl(cost, xpDelta, goldDelta, spriteUrl, goldWarning);
                if (costEl) entryRow.appendChild(costEl);

                row.appendChild(entryRow);
                prevItemHrid = entry.itemHrid;
                break; // only show the immediate next step
            }
            if (!anyVisible) {
                const none = document.createElement('div');
                none.style.cssText =
                    'padding: 1px 0 1px 6px; font-size: 11px; color: rgba(255,255,255,0.25); font-style: italic;';
                none.textContent = 'Already at optimal enhancement';
                row.appendChild(none);
            }
        } else {
            // Grouped tier view (no compare selected): collapse same-item runs into one row
            const tiers = this._groupTiers(slotData.progression);
            for (let i = 0; i < tiers.length; i++) {
                const tier = tiers[i];
                const tierRow = document.createElement('div');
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

        if (!gainParts.length) return null;

        const wrapper = document.createElement('span');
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
                    : 'After sell tax, average over the profitable actions, less tea cost.';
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
        // optimizerLoadout is a direct reference into the departing
        // character's loadout snapshots; getLoadoutSnapshot() already
        // reloads a fresh, character-scoped list on switch, but nothing here
        // re-pointed this field at it, so a same-named loadout on the new
        // character would silently diff against the old character's gear.
        this.lastOptimizerResult = null;
        this.optimizerLoadout = null;
        this.simLoadoutName = null;
        this.alchemyItemOverride = null;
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
