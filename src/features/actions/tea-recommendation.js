/**
 * Tea Recommendation UI
 * Adds XP and Gold buttons to skill pages that show optimal tea combinations
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import actionFilter from './action-filter.js';
import alchemyProfit from '../alchemy/alchemy-profit.js';
import { readAlchemyTabType } from '../alchemy/alchemy-tabs.js';
import {
    findOptimalTeas,
    findXpFloorChoice,
    getTeaBuffDescription,
    getRelevantTeas,
} from '../../utils/tea-optimizer.js';
import { formatKMB } from '../../utils/formatters.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { PANEL_Z_CAP } from '../../utils/panel-z-index.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { followAnchorOnScroll } from '../../utils/follow-anchor.js';

// Shown next to a gold recommendation that counts an action whose score leans on an item with
// no price data (see actionHasUnpricedMaterials in tea-optimizer.js) — the number is real but
// treats that unpriced material as free, so it can make a combo or action look best for the
// wrong reason. Same wording as the skilling optimizer's marker, so the warning reads the same
// wherever a player runs into it.
export const UNPRICED_WARNING_TITLE = 'Leans on an unpriced material — gold figures treat it as free';

/**
 * A popup flipped above its button, held on screen: one taller than the room above was cut off at the top with
 * its close button. Only then is it given a height and its own scroll.
 * @param {HTMLElement} popup - The popup, already in the document
 * @param {number} top - Where flipping would put it
 * @returns {number} The top to use
 */
export function keepOnScreen(popup, top) {
    if (top >= 8) return top;
    popup.style.maxHeight = `${window.innerHeight - 16}px`;
    popup.style.overflowY = 'auto';
    return 8;
}

/** Hover text for an XP/hr figure in which some action's upgrade item is crafted */
export const UPGRADE_CRAFTS_XP_TITLE =
    'When an upgrade item is cheaper to craft than to buy, crafting it is counted as gold/hr counts it: its time, ' +
    'and the XP of its crafts in this skill';

/**
 * Whether a gold-goal recommendation should carry the "leans on an unpriced material" marker.
 * Prices reach an XP recommendation only through whether an upgrade item is crafted or bought, so the marker is
 * gold-only.
 * @param {string} goal - 'xp', 'gold', or 'both'
 * @param {boolean|undefined} hasMissingPrices
 * @returns {boolean}
 */
export function shouldWarnUnpriced(goal, hasMissingPrices) {
    return goal === 'gold' && !!hasMissingPrices;
}

/**
 * The headline figure for a recommendation. A gold figure that rests on an unpriced or estimated
 * price is shown as "n/a (estimated)" instead of a number; rows and ranking are unchanged.
 * @param {string} goal - 'xp' or 'gold'
 * @param {{avgScore:number, hasMissingPrices?:boolean}|null|undefined} optimal
 * @returns {string}
 */
export function headlineValueText(goal, optimal) {
    if (!optimal) return '0';
    if (shouldWarnUnpriced(goal, optimal.hasMissingPrices)) return 'n/a (estimated)';
    return formatKMB(optimal.avgScore);
}

/**
 * What the popup's Gold/hr counts, for its hover. An alchemy result is one item.
 * @param {Object|null} alchemyContext - Set for alchemy
 * @param {string|null} [drilldownAction] - Set when one action is shown
 * @returns {string}
 */
export function goldDefinition(alchemyContext, drilldownAction = null) {
    if (alchemyContext) return 'For this item, after any sell tax and tea cost.';
    if (drilldownAction) return 'For this action, after sell tax and tea cost.';
    return 'For the most profitable action here, after sell tax and tea cost.';
}

/**
 * The tea cost per hour as text. A tea with no price adds nothing to the sum, so the figure is then a floor
 * ("≥"); a sum resting on an estimated price is marked "~".
 * @param {{total:number, breakdown?:Array<{unpriced?:boolean}>, hasMissingPrices?:boolean}} costData
 * @returns {string}
 */
function teaCostText(costData) {
    // Asked per tea: hasMissingPrices is also set by an estimate, and a custom price of 0 is a price
    const unpriced = costData.breakdown?.some((tea) => tea.unpriced);
    if (unpriced) return costData.total > 0 ? `≥ ${formatKMB(costData.total)}` : 'unpriced';
    return `${costData.hasMissingPrices ? '~' : ''}${formatKMB(costData.total)}`;
}

const UNPRICED_FLOOR_TITLE = 'Leans on an unpriced item or tea — the gold figure treats it as free';

/**
 * Signed gold/hr text: "+412K", "-1.2M", "0".
 * @param {number} value
 * @returns {string}
 */
function signedGold(value) {
    return `${value > 0 ? '+' : ''}${formatKMB(value)}`;
}

/**
 * Build the "almost as fast" section for an XP-floor result, or null when there is nothing to say
 * ('none', 'not-single-action', 'error', or a missing result: no legal combination, not one action).
 * Outcomes: 'ok' states the tradeoff; 'same' says the top-XP setup is already the pick; 'no-xp' and
 * 'no-gold' say why there is no pick rather than going silent.
 * @param {Object|null} choice - findXpFloorChoice result
 * @returns {HTMLElement|null}
 */
export function buildXpFloorSection(choice) {
    if (!choice || !['ok', 'same', 'no-xp', 'no-gold'].includes(choice.status)) return null;

    const section = document.createElement('div');
    section.className = 'mwi-tea-xp-floor';
    section.style.cssText = `
        margin-top: 12px;
        padding-top: 8px;
        border-top: 1px solid ${config.COLOR_BORDER};
        font-size: 11px;
        color: rgba(255, 255, 255, 0.6);
    `;
    const headline = document.createElement('div');
    headline.style.cssText = 'color: rgba(255, 255, 255, 0.8); margin-bottom: 4px;';
    headline.title = 'Gold/hr here is for this one action or item, after any sell tax and tea cost.';
    section.appendChild(headline);
    const floor = choice.floorPercent;

    const warn = (el, unpriced) => {
        if (!unpriced) return;
        const mark = document.createElement('sup');
        mark.textContent = ' ⚠';
        mark.title = UNPRICED_FLOOR_TITLE;
        mark.style.cursor = 'help';
        el.appendChild(mark);
    };

    if (choice.status === 'no-xp') {
        headline.textContent = `Within ${floor}% of top XP: none, the top setup gives no XP/hr here`;
        return section;
    }
    if (choice.status === 'no-gold') {
        headline.textContent = `Within ${floor}% of top XP: no setup has a gold/hr figure to compare`;
        return section;
    }
    if (choice.status === 'same') {
        headline.textContent = `Within ${floor}% of top XP: the top-XP setup is already the best gold/hr, nothing to trade`;
        warn(headline, choice.pick.unpriced);
        return section;
    }

    const { baseline, pick } = choice;
    const lost = 100 - choice.xpRetainedPercent;
    const goldText = choice.goldDelta === null ? 'gold/hr n/a' : `${signedGold(choice.goldDelta)} gold/hr`;
    headline.textContent = `Within ${floor}% of top XP: ${(pick.names || pick.teas).join(', ') || 'No tea'} — XP −${lost.toFixed(1)}%, ${goldText}`;
    warn(headline, pick.unpriced || baseline.unpriced);

    const detail = document.createElement('div');
    const line = (label, c) => `${label}: ${formatKMB(c.xp)} XP/hr, ${formatKMB(c.gold)} gold/hr`;
    detail.textContent = `${line('This setup', pick)} · ${line('Top XP', baseline)}`;
    section.appendChild(detail);
    return section;
}

/**
 * Get the currently selected location tab name
 * @returns {string|null} Location name or null if no location tabs exist
 */
function getCurrentLocationTab() {
    // Only search within the current skill panel to avoid picking up tabs from other panels (e.g., Market)
    const skillPanel = document.querySelector('[class*="GatheringProductionSkillPanel_"]');
    if (!skillPanel) return null;

    // Look for location tabs within the skill panel only
    const tabButtons = skillPanel.querySelectorAll('button[role="tab"]');

    for (const button of tabButtons) {
        // Check if this tab is selected
        if (button.getAttribute('aria-selected') === 'true') {
            const text = button.textContent?.trim();
            // Skip special tabs that aren't locations
            if (text && !['Enhance', 'Current Action', 'Decompose', 'Transmute'].includes(text)) {
                return text;
            }
        }
    }

    return null;
}

/**
 * Build alchemy context for tea optimization when on the alchemy page.
 * Detects action type from DOM tabs or active action, extracts current item.
 * @returns {Promise<Object|null>} { actionType, itemHrid, enhancementLevel, itemName } or null
 */
async function getAlchemyContext() {
    // Determine action type from DOM tab first (reflects what the user is viewing)
    let actionType = readAlchemyTabType();

    if (!actionType) {
        // Fall back to active action in queue
        const actionHrid = alchemyProfit.getCurrentActionHrid();

        if (actionHrid) {
            if (actionHrid === '/actions/alchemy/coinify') actionType = 'coinify';
            else if (actionHrid === '/actions/alchemy/transmute') actionType = 'transmute';
            else if (actionHrid === '/actions/alchemy/decompose') actionType = 'decompose';
            else if (actionHrid === '/actions/alchemy/unrefine') actionType = 'unrefine';
        }
    }

    if (!actionType) return null;

    // Extract current item from requirements
    const requirements = await alchemyProfit.extractRequirements();
    if (!requirements || requirements.length === 0) return null;

    const itemHrid = requirements[0].itemHrid;
    if (!itemHrid) return null;

    const enhancementLevel = requirements[0].enhancementLevel || 0;
    const itemDetails = dataManager.getItemDetails(itemHrid);
    const itemName = itemDetails?.name || itemHrid.split('/').pop().replace(/_/g, ' ');

    return { actionType, itemHrid, enhancementLevel, itemName };
}

class TeaRecommendation {
    constructor() {
        this.initialized = false;
        this.unregisterHandlers = [];
        this.timerRegistry = createTimerRegistry();
        this.currentPopup = null;
        this.buttonContainer = null;
        this.closeHandlerCleanup = null;
        this.dragCleanup = null;
        this.pinnedTeas = new Set();
        this.bannedTeas = new Set();
        // Bumped by every popup request and by closePopup(), so a request that was awaiting the
        // Alchemy panel when the popup was closed (or another request began) can tell it is stale
        this.requestToken = 0;
    }

    /**
     * Initialize tea recommendation feature
     */
    async initialize() {
        if (this.initialized) return;

        this.initialized = true;

        // Wait for action filter to initialize (it tracks the title element)
        //
        // This has the shape of the character-switch race fixed elsewhere —
        // `initialized` set before an await, a teardown able to land inside it
        // and the resumed tail registering observers regardless — but it is
        // safe for one transitive reason: `actionFilter.initialize()` contains
        // no `await` of its own, so this yields a single microtask tick and no
        // teardown interleaves at that granularity. Add an await over there and
        // this site becomes a real leak; give it an `init-ownership.js` ticket
        // when you do.
        await actionFilter.initialize();

        // Observe for skill panel labels (includes "Consumables" label)
        const unregisterLabelObserver = domObserver.onClass(
            'TeaRecommendation-Label',
            'GatheringProductionSkillPanel_label',
            (labelElement) => {
                this.checkAndInjectButtons(labelElement);
            }
        );

        // Observe for alchemy panel labels (different class from other skills)
        const unregisterAlchemyLabelObserver = domObserver.onClass(
            'TeaRecommendation-AlchemyLabel',
            'AlchemyPanel_label',
            (labelElement) => {
                this.checkAndInjectButtons(labelElement);
            }
        );

        this.unregisterHandlers.push(unregisterLabelObserver);
        this.unregisterHandlers.push(unregisterAlchemyLabelObserver);

        // @run-at document-start: labels rendered before the shared observer attaches to
        // document.body are invisible to the class watchers, so the catch-up scan waits for the
        // observer's actual-ready signal (immediate if it is already attached).
        this.unregisterHandlers.push(
            domObserver.onReady('TeaRecommendationCatchUp', () => {
                const existingLabels = document.querySelectorAll(
                    '[class*="GatheringProductionSkillPanel_label"], [class*="AlchemyPanel_label"]'
                );
                existingLabels.forEach((label) => {
                    this.checkAndInjectButtons(label);
                });
            })
        );
    }

    /**
     * Inject the buttons into a skill panel's Consumables heading
     * @param {HTMLElement} labelElement - The label element
     */
    checkAndInjectButtons(labelElement) {
        // Only on the consumables block's own heading: found by position, not by its English text, so
        // it works in any language and beside the "Buy supplies" button that may stand in for the text
        if (!/_consumablesContainer/.test(labelElement.parentElement?.className || '')) {
            return;
        }

        // Check if buttons already exist
        if (labelElement.querySelector('.mwi-tea-recommendation-buttons')) {
            return;
        }

        // Create button container
        const buttonContainer = document.createElement('div');
        buttonContainer.className = 'mwi-tea-recommendation-buttons';
        buttonContainer.style.cssText = `
            display: inline-flex;
            gap: 6px;
            margin-left: 12px;
            vertical-align: middle;
        `;

        // Create XP button
        const xpButton = this.createButton('XP', 'xp', config.COLOR_INFO);
        // Create Gold button
        const goldButton = this.createButton('Gold', 'gold', config.COLOR_PROFIT);
        // Create Both button
        const bothButton = this.createButton('Both', 'both', config.COLOR_ACCENT);

        buttonContainer.appendChild(xpButton);
        buttonContainer.appendChild(goldButton);
        buttonContainer.appendChild(bothButton);

        // Make label a flex container and append buttons
        labelElement.style.display = 'inline-flex';
        labelElement.style.alignItems = 'center';
        labelElement.style.gap = '8px';
        labelElement.appendChild(buttonContainer);

        this.buttonContainer = buttonContainer;
    }

    /**
     * Create an optimization button
     * @param {string} label - Button label
     * @param {string} goal - 'xp' or 'gold'
     * @param {string} color - Button color
     * @returns {HTMLElement} Button element
     */
    createButton(label, goal, color) {
        const button = document.createElement('button');
        button.className = `mwi-tea-recommend-${goal}`;
        button.textContent = label;
        button.style.cssText = `
            background: transparent;
            color: ${color};
            border: 1px solid ${color};
            border-radius: 4px;
            padding: 2px 8px;
            font-size: 11px;
            font-weight: 600;
            cursor: pointer;
            transition: all 0.2s;
        `;

        button.addEventListener('mouseenter', () => {
            button.style.background = color;
            button.style.color = '#000';
        });

        button.addEventListener('mouseleave', () => {
            button.style.background = 'transparent';
            button.style.color = color;
        });

        button.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            this.showRecommendation(goal, button);
        });

        return button;
    }

    /**
     * Show tea recommendation popup
     * @param {string} goal - 'xp', 'gold', or 'both'
     * @param {HTMLElement} anchorButton - Button that was clicked
     */
    async showRecommendation(goal, anchorButton) {
        // Close existing popup
        this.closePopup();
        const token = this.requestToken;

        // Detect if we're on the alchemy page by checking if the button is inside an alchemy panel
        const isAlchemy = !!anchorButton.closest('[class*="AlchemyPanel_"]');

        // Get current skill name — action filter doesn't track alchemy, so override when needed
        const skillName = isAlchemy ? 'Alchemy' : actionFilter.getCurrentSkillName();
        if (!skillName) {
            this.showError(anchorButton, 'Could not detect current skill');
            return;
        }

        // Get current location tab (if any)
        const locationTab = getCurrentLocationTab();

        // Build alchemy context if on alchemy page
        let alchemyContext = null;
        if (isAlchemy) {
            alchemyContext = await getAlchemyContext();
            // A newer click, a close or a teardown landed while the panel was read: that request owns
            // the popup now, and drawing this one as well would leave an orphan nothing tracks
            if (token !== this.requestToken || !anchorButton.isConnected) return;
            if (!alchemyContext) {
                this.showError(anchorButton, 'No item selected in alchemy panel');
                return;
            }
        }

        // Handle 'both' mode - show dual results
        if (goal === 'both') {
            this.showBothRecommendation(anchorButton, skillName, locationTab, alchemyContext);
            return;
        }

        // Calculate optimal teas (pass location name to filter by category)
        const result = findOptimalTeas(skillName, goal, locationTab, null, null, alchemyContext);

        if (result.error) {
            this.showError(anchorButton, result.error);
            return;
        }

        // Create popup container
        const popup = document.createElement('div');
        popup.className = 'mwi-tea-recommendation-popup';
        popup.style.cssText = `
            position: fixed;
            z-index: ${PANEL_Z_CAP};
            background: #1a1a1a;
            border: 1px solid ${config.COLOR_BORDER};
            border-radius: 8px;
            padding: 16px;
            min-width: 280px;
            max-width: 350px;
            box-shadow: 0 4px 20px rgba(0, 0, 0, 0.5);
            cursor: default;
        `;

        this.buildPopupContent(popup, result, goal, skillName, locationTab, null, alchemyContext);

        // Position popup relative to button
        markToolashaSurface(popup, 'popover');
        document.body.appendChild(popup);
        const buttonRect = anchorButton.getBoundingClientRect();
        const popupRect = popup.getBoundingClientRect();

        let top = buttonRect.bottom + 8;
        let left = buttonRect.left;

        if (left + popupRect.width > window.innerWidth - 16) {
            left = window.innerWidth - popupRect.width - 16;
        }
        if (top + popupRect.height > window.innerHeight - 16) {
            top = keepOnScreen(popup, buttonRect.top - popupRect.height - 8);
        }

        popup.style.top = `${top}px`;
        popup.style.left = `${left}px`;

        this.currentPopup = popup;
        this._follow(popup, anchorButton);

        this._armOutsideClose(popup, anchorButton);
    }

    /**
     * Whether the "almost as fast" choice applies: the setting is on and the popup is about one action.
     * While it does, the constraint panel and every constrained rerun use the gold tea set (the
     * superset the floor search enumerates), so a tea it recommends can be pinned and unpinned.
     * @param {string|null} drilldownAction
     * @param {Object|null} alchemyContext
     * @returns {boolean}
     */
    _xpFloorActive(drilldownAction, alchemyContext) {
        return Boolean((drilldownAction || alchemyContext) && config.getSetting('teaRecommendation_xpFloor', true));
    }

    /**
     * Append the "almost as fast" section when the setting is on and the popup is about one action.
     * @param {HTMLElement} popup
     * @param {string} skillName
     * @param {string|null} locationTab
     * @param {string|null} drilldownAction
     * @param {Object|null} alchemyContext
     * @returns {HTMLElement|null} The appended section, or null when nothing was drawn
     */
    _appendXpFloorSection(popup, skillName, locationTab, drilldownAction, alchemyContext) {
        if (!this._xpFloorActive(drilldownAction, alchemyContext)) return null;
        try {
            const section = buildXpFloorSection(
                findXpFloorChoice(skillName, {
                    locationName: locationTab,
                    actionName: drilldownAction || null,
                    alchemyContext,
                    constraints: { pinned: this.pinnedTeas, banned: this.bannedTeas },
                    floorPercent: config.getSetting('teaRecommendation_xpFloorPercent', 95),
                    playerLevel: null,
                })
            );
            if (section) popup.appendChild(section);
            return section;
        } catch (error) {
            console.error('[Tea Recommendation] XP floor choice failed:', error);
            return null;
        }
    }

    /**
     * Build (or rebuild) popup inner content in place
     * Called on initial open and again when drilling into a specific action or returning to all-actions view.
     * @param {HTMLElement} popup - Popup container (preserved across re-renders)
     * @param {Object} result - findOptimalTeas result
     * @param {string} goal - 'xp' or 'gold'
     * @param {string} skillName - Current skill name
     * @param {string|null} locationTab - Current location tab
     * @param {string|null} drilldownAction - Action name when showing single-action view, null for all-actions
     * @param {Object|null} alchemyContext - Alchemy context for alchemy skills
     */
    buildPopupContent(popup, result, goal, skillName, locationTab, drilldownAction, alchemyContext = null) {
        popup.innerHTML = '';

        const goalLabel = goal === 'xp' ? 'XP' : 'Gold';

        // Header (draggable)
        const header = document.createElement('div');
        header.style.cssText = `
            font-size: 14px;
            font-weight: 600;
            color: #fff;
            margin-bottom: 12px;
            padding-bottom: 8px;
            border-bottom: 1px solid ${config.COLOR_BORDER};
            cursor: grab;
            user-select: none;
        `;
        header.title = 'Drag to move';
        if (drilldownAction) {
            header.textContent = `Optimal ${goalLabel}/hr for ${drilldownAction}`;
        } else if (alchemyContext) {
            const dcPercent = result.drinkConcentration ? (result.drinkConcentration * 100).toFixed(2) : 0;
            const dcSuffix = dcPercent > 0 ? ` (${dcPercent}% DC)` : '';
            header.textContent = `Optimal ${goalLabel}/hr for ${alchemyContext.actionType}: ${alchemyContext.itemName}${dcSuffix}`;
        } else {
            const displayName = locationTab || skillName;
            const dcPercent = result.drinkConcentration ? (result.drinkConcentration * 100).toFixed(2) : 0;
            const dcSuffix = dcPercent > 0 ? ` (${dcPercent}% DC)` : '';
            header.textContent = `Optimal ${goalLabel}/hr for ${displayName}${dcSuffix}`;
        }
        popup.appendChild(header);
        this.makeDraggable(popup, header);

        // Optimal teas list (or "no valid combinations" warning when constraints eliminate all combos)
        if (!result.optimal) {
            const noResult = document.createElement('div');
            noResult.style.cssText = `
                color: ${config.COLOR_WARNING};
                font-size: 12px;
                margin-bottom: 12px;
                padding: 8px;
                background: rgba(0, 0, 0, 0.3);
                border-radius: 4px;
            `;
            noResult.textContent = 'No valid combinations with current constraints.';
            popup.appendChild(noResult);
        } else {
            const teaList = document.createElement('div');
            teaList.style.cssText = 'margin-bottom: 12px;';

            for (const tea of result.optimal.teas) {
                const teaRow = document.createElement('div');
                teaRow.style.cssText = `
                display: flex;
                justify-content: space-between;
                align-items: center;
                padding: 6px 0;
            `;

                const teaName = document.createElement('span');
                teaName.style.cssText = `
                color: #fff;
                font-weight: 500;
            `;
                teaName.textContent = tea.name;

                const teaBuffs = document.createElement('span');
                teaBuffs.style.cssText = `
                color: rgba(255, 255, 255, 0.6);
                font-size: 11px;
            `;
                // Pass drink concentration to get scaled values with DC bonus shown
                const buffText = getTeaBuffDescription(tea.hrid, result.drinkConcentration || 0);
                // Style the DC bonus portion in dimmer color
                teaBuffs.innerHTML = buffText.replace(
                    /\(([^)]+)\)/g,
                    '<span style="color: rgba(255, 255, 255, 0.4);">($1)</span>'
                );

                teaRow.appendChild(teaName);
                teaRow.appendChild(teaBuffs);
                teaList.appendChild(teaRow);
            }
            popup.appendChild(teaList);
        } // end if result.optimal

        // Stats
        const stats = document.createElement('div');
        stats.style.cssText = `
            font-size: 12px;
            color: rgba(255, 255, 255, 0.7);
            padding-top: 8px;
            border-top: 1px solid ${config.COLOR_BORDER};
        `;

        const avgValue = headlineValueText(goal, result.optimal);
        const profitableCount = result.profitableActionsCount ?? result.actionsEvaluated;
        const excludedCount = result.excludedActions?.length || 0;
        const unpricedWarningHtml = shouldWarnUnpriced(goal, result.optimal?.hasMissingPrices)
            ? ` <sup title="${UNPRICED_WARNING_TITLE}" style="cursor: help;">⚠</sup>`
            : '';

        const definition = goal === 'gold' ? ` title="${goldDefinition(alchemyContext, drilldownAction)}"` : '';
        const xpTitle = goal === 'xp' && result.countsUpgradeCrafts ? ` title="${UPGRADE_CRAFTS_XP_TITLE}"` : '';
        stats.innerHTML = `
            <div${xpTitle} style="margin-bottom: 4px;">
                <span${definition} style="color: ${goal === 'xp' ? config.COLOR_INFO : config.COLOR_PROFIT};">
                    ${goal === 'gold' ? 'Best' : 'Avg'} ${goalLabel}/hr: ${avgValue}${unpricedWarningHtml}
                </span>
            </div>
            <div style="font-size: 11px;">
                Level ${result.playerLevel} •
            </div>
        `;

        if (drilldownAction) {
            // Back link to all-actions view
            const backLink = document.createElement('span');
            backLink.style.cssText = `
                cursor: pointer;
                text-decoration: underline;
                color: rgba(255, 255, 255, 0.5);
            `;
            backLink.textContent = `← All ${skillName} actions`;
            backLink.addEventListener('click', () => {
                // The drilldown offered the gold tea set (the floor search's superset); the all-actions
                // view offers the goal's own set. A pin the target set cannot supply would fail every
                // combination, so drop pins and bans on teas that view does not list
                const offered = getRelevantTeas(
                    skillName.toLowerCase(),
                    this._xpFloorActive(null, alchemyContext) ? 'gold' : goal
                );
                const offeredTeas = new Set([...offered.skillTeas, ...offered.generalTeas]);
                for (const tea of [...this.pinnedTeas]) if (!offeredTeas.has(tea)) this.pinnedTeas.delete(tea);
                for (const tea of [...this.bannedTeas]) if (!offeredTeas.has(tea)) this.bannedTeas.delete(tea);
                const allResult = this._searchWithConstraints(goal, skillName, locationTab, null, alchemyContext);
                // A remaining conflict (pins that cannot share the drink slots) still draws, with the
                // "no valid combinations" notice and the controls to undo it, rather than leaving the
                // user stuck in the drilldown
                if (!allResult.error) {
                    this.buildPopupContent(popup, allResult, goal, skillName, locationTab, null, alchemyContext);
                }
            });
            stats.querySelector('div:last-child').appendChild(backLink);
        } else {
            // Expandable actions section
            let actionsText;
            if (alchemyContext) {
                // Single alchemy item — no "profitable of N" count needed
                actionsText = `${alchemyContext.actionType}: ${alchemyContext.itemName}`;
            } else if (goal === 'gold') {
                actionsText =
                    excludedCount > 0
                        ? `${profitableCount} profitable of ${result.actionsEvaluated} (+${excludedCount} excluded)`
                        : `${profitableCount} profitable of ${result.actionsEvaluated}`;
            } else {
                actionsText =
                    excludedCount > 0
                        ? `${result.actionsEvaluated} actions (+${excludedCount} excluded)`
                        : `${result.actionsEvaluated} actions evaluated`;
            }

            const actionsToggle = document.createElement('span');
            actionsToggle.style.cssText = `
                cursor: pointer;
                text-decoration: underline;
                color: rgba(255, 255, 255, 0.5);
            `;
            actionsToggle.textContent = actionsText;
            actionsToggle.title = 'Click to expand';

            const actionsDetail = document.createElement('div');
            actionsDetail.style.cssText = `
                display: none;
                margin-top: 8px;
                padding: 8px;
                background: rgba(0, 0, 0, 0.3);
                border-radius: 4px;
                max-height: 150px;
                overflow-y: auto;
            `;

            // Sort actions by score descending; rows are clickable to drill down
            const sortedActions = [...(result.optimal?.actionScores || [])].sort((a, b) => b.score - a.score);
            for (const actionData of sortedActions) {
                const actionRow = document.createElement('div');
                actionRow.style.cssText = `
                    display: flex;
                    justify-content: space-between;
                    font-size: 11px;
                    padding: 2px 4px;
                    border-radius: 3px;
                    cursor: pointer;
                `;
                const actionName = document.createElement('span');
                actionName.textContent = actionData.action;
                actionName.style.color = 'rgba(255, 255, 255, 0.7)';

                const actionScore = document.createElement('span');
                actionScore.textContent = formatKMB(actionData.score);
                actionScore.style.color = actionData.score >= 0 ? config.COLOR_PROFIT : config.COLOR_LOSS;
                if (shouldWarnUnpriced(goal, actionData.hasMissingPrices)) {
                    const warn = document.createElement('sup');
                    warn.textContent = ' ⚠';
                    warn.title = UNPRICED_WARNING_TITLE;
                    warn.style.cursor = 'help';
                    actionScore.appendChild(warn);
                }

                actionRow.appendChild(actionName);
                actionRow.appendChild(actionScore);
                actionsDetail.appendChild(actionRow);

                actionRow.addEventListener('mouseenter', () => {
                    actionRow.style.background = 'rgba(255, 255, 255, 0.05)';
                });
                actionRow.addEventListener('mouseleave', () => {
                    actionRow.style.background = '';
                });
                actionRow.addEventListener('click', () => {
                    const drillResult = this._searchWithConstraints(
                        goal,
                        skillName,
                        locationTab,
                        actionData.action,
                        alchemyContext
                    );
                    if (!drillResult.error && drillResult.optimal) {
                        this.buildPopupContent(
                            popup,
                            drillResult,
                            goal,
                            skillName,
                            locationTab,
                            actionData.action,
                            alchemyContext
                        );
                    }
                });
            }

            // Add excluded actions (greyed out with strikethrough)
            const excludedActions = result.excludedActions || [];
            if (excludedActions.length > 0) {
                if (sortedActions.length > 0) {
                    const separator = document.createElement('div');
                    separator.style.cssText = `
                        border-top: 1px solid rgba(255, 255, 255, 0.2);
                        margin: 6px 0;
                        font-size: 10px;
                        color: rgba(255, 255, 255, 0.4);
                        padding-top: 4px;
                    `;
                    separator.textContent = `Excluded (${excludedActions.length} - level too low)`;
                    actionsDetail.appendChild(separator);
                }

                for (const excluded of excludedActions) {
                    const actionRow = document.createElement('div');
                    actionRow.style.cssText = `
                        display: flex;
                        justify-content: space-between;
                        font-size: 11px;
                        padding: 2px 0;
                    `;
                    const actionName = document.createElement('span');
                    actionName.textContent = excluded.action;
                    actionName.style.cssText = `
                        color: rgba(255, 255, 255, 0.35);
                        text-decoration: line-through;
                    `;

                    const levelReq = document.createElement('span');
                    levelReq.textContent = `Lvl ${excluded.requiredLevel}`;
                    levelReq.style.cssText = `
                        color: rgba(255, 255, 255, 0.35);
                        font-style: italic;
                    `;

                    actionRow.appendChild(actionName);
                    actionRow.appendChild(levelReq);
                    actionsDetail.appendChild(actionRow);
                }
            }

            actionsToggle.addEventListener('click', () => {
                const isHidden = actionsDetail.style.display === 'none';
                actionsDetail.style.display = isHidden ? 'block' : 'none';
                let expandedText;
                if (alchemyContext) {
                    expandedText = `▼ ${alchemyContext.actionType}: ${alchemyContext.itemName}`;
                } else if (goal === 'gold') {
                    expandedText =
                        excludedCount > 0
                            ? `▼ ${profitableCount} profitable (+${excludedCount})`
                            : `▼ ${profitableCount} profitable`;
                } else {
                    expandedText =
                        excludedCount > 0
                            ? `▼ ${result.actionsEvaluated} (+${excludedCount})`
                            : `▼ ${result.actionsEvaluated} actions`;
                }
                actionsToggle.textContent = isHidden ? expandedText : actionsText;
            });

            stats.querySelector('div:last-child').appendChild(actionsToggle);
            stats.appendChild(actionsDetail);
        }

        // Expandable tea cost breakdown
        const costData = result.teaCostPerHour;
        if (costData?.total > 0 || costData?.hasMissingPrices) {
            const costSection = document.createElement('div');
            costSection.style.cssText = 'margin-top: 6px; font-size: 11px;';

            const costToggle = document.createElement('span');
            costToggle.style.cssText = `
                cursor: pointer;
                text-decoration: underline;
                color: ${config.COLOR_GOLD};
            `;
            costToggle.textContent = `Tea cost: ${teaCostText(costData)}/hr ▶`;
            costToggle.title = 'Click to expand';

            const costDetail = document.createElement('div');
            costDetail.style.cssText = `
                display: none;
                margin-top: 6px;
                padding: 8px;
                background: rgba(0, 0, 0, 0.3);
                border-radius: 4px;
            `;

            // Header row
            const headerRow = document.createElement('div');
            headerRow.style.cssText = `
                display: grid;
                grid-template-columns: 1fr auto auto auto;
                gap: 8px;
                font-size: 10px;
                color: rgba(255, 255, 255, 0.4);
                padding-bottom: 4px;
                border-bottom: 1px solid rgba(255, 255, 255, 0.15);
                margin-bottom: 4px;
            `;
            ['Tea', 'Units/hr', 'Unit cost', 'Cost/hr'].forEach((label) => {
                const cell = document.createElement('span');
                cell.textContent = label;
                cell.style.textAlign = 'right';
                if (label === 'Tea') cell.style.textAlign = 'left';
                headerRow.appendChild(cell);
            });
            costDetail.appendChild(headerRow);

            // Per-tea rows
            for (const tea of costData.breakdown) {
                const row = document.createElement('div');
                row.style.cssText = `
                    display: grid;
                    grid-template-columns: 1fr auto auto auto;
                    gap: 8px;
                    font-size: 11px;
                    padding: 2px 0;
                    color: rgba(255, 255, 255, 0.7);
                `;
                const cells = [
                    { text: tea.name, align: 'left' },
                    { text: tea.unitsPerHour.toFixed(1), align: 'right' },
                    {
                        text: tea.unpriced ? 'no price' : formatKMB(tea.unitPrice),
                        align: 'right',
                    },
                    {
                        text: tea.unpriced ? '—' : formatKMB(tea.costPerHour),
                        align: 'right',
                        color: config.COLOR_GOLD,
                    },
                ];
                for (const { text, align, color } of cells) {
                    const cell = document.createElement('span');
                    cell.textContent = text;
                    cell.style.textAlign = align;
                    if (color) cell.style.color = color;
                    row.appendChild(cell);
                }
                costDetail.appendChild(row);
            }

            // Total row
            const totalRow = document.createElement('div');
            totalRow.style.cssText = `
                display: grid;
                grid-template-columns: 1fr auto auto auto;
                gap: 8px;
                font-size: 11px;
                padding-top: 4px;
                margin-top: 4px;
                border-top: 1px solid rgba(255, 255, 255, 0.15);
                color: rgba(255, 255, 255, 0.5);
            `;
            ['Total', '', '', teaCostText(costData)].forEach((text, i) => {
                const cell = document.createElement('span');
                cell.textContent = text;
                cell.style.textAlign = i === 0 ? 'left' : 'right';
                if (i === 3) cell.style.color = config.COLOR_GOLD;
                totalRow.appendChild(cell);
            });
            costDetail.appendChild(totalRow);

            costToggle.addEventListener('click', () => {
                const isHidden = costDetail.style.display === 'none';
                costDetail.style.display = isHidden ? 'block' : 'none';
                costToggle.textContent = `Tea cost: ${teaCostText(costData)}/hr ${isHidden ? '▼' : '▶'}`;
            });

            costSection.appendChild(costToggle);
            costSection.appendChild(costDetail);
            stats.appendChild(costSection);
        }

        popup.appendChild(stats);

        // Alternative combos section
        if (result.allResults && result.allResults.length > 1) {
            const altSection = document.createElement('div');
            altSection.style.cssText = `
                margin-top: 12px;
                padding-top: 8px;
                border-top: 1px solid ${config.COLOR_BORDER};
            `;

            const altHeader = document.createElement('div');
            altHeader.style.cssText = `
                font-size: 11px;
                color: rgba(255, 255, 255, 0.5);
                margin-bottom: 6px;
            `;
            altHeader.textContent = 'Alternatives:';
            altSection.appendChild(altHeader);

            // Show top 3 alternatives (skip the optimal)
            for (let i = 1; i < Math.min(4, result.allResults.length); i++) {
                const alt = result.allResults[i];
                const altRow = document.createElement('div');
                altRow.style.cssText = `
                    font-size: 11px;
                    color: rgba(255, 255, 255, 0.6);
                    padding: 2px 0;
                `;
                const altCost = alt.teaCostPerHour;
                const costSuffix =
                    altCost?.total > 0 || altCost?.hasMissingPrices ? ` · ${teaCostText(altCost)} cost/hr` : '';
                const unpricedMark = shouldWarnUnpriced(goal, alt.hasMissingPrices) ? ' ⚠ missing prices' : '';
                altRow.textContent = `${alt.teas.join(', ')} (${formatKMB(alt.avgScore)}/hr${costSuffix})${unpricedMark}`;
                if (unpricedMark) altRow.title = UNPRICED_WARNING_TITLE;
                altSection.appendChild(altRow);
            }

            popup.appendChild(altSection);
        }

        // "Almost as fast" choice: one action only (a drilled-down action or an Alchemy item)
        this._appendXpFloorSection(popup, skillName, locationTab, drilldownAction, alchemyContext);

        // Tea Constraints panel
        const constraintSection = document.createElement('div');
        constraintSection.style.cssText = `
            margin-top: 12px;
            padding-top: 8px;
            border-top: 1px solid ${config.COLOR_BORDER};
        `;

        const constraintHeader = document.createElement('div');
        constraintHeader.style.cssText = `font-size: 11px; color: rgba(255,255,255,0.5); margin-bottom: 6px;`;
        constraintHeader.textContent = 'Tea Constraints:';
        constraintSection.appendChild(constraintHeader);

        // The floor search enumerates the gold tea set (a superset of the XP set), so when its
        // section is shown the pin/ban controls must cover every tea it may recommend
        const relevantTeas = getRelevantTeas(
            skillName.toLowerCase(),
            this._xpFloorActive(drilldownAction, alchemyContext) ? 'gold' : goal
        );
        const allConstraintTeas = [...relevantTeas.skillTeas, ...relevantTeas.generalTeas];
        const gameData = dataManager.getInitClientData();

        for (const hrid of allConstraintTeas) {
            const isPinned = this.pinnedTeas.has(hrid);
            const isBanned = this.bannedTeas.has(hrid);
            const teaDisplayName = gameData?.itemDetailMap?.[hrid]?.name || hrid;

            const row = document.createElement('div');
            row.style.cssText = `
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 2px 0;
                font-size: 11px;
            `;

            const teaLabel = document.createElement('span');
            teaLabel.textContent = teaDisplayName;
            teaLabel.style.color = isPinned
                ? config.COLOR_GOLD
                : isBanned
                  ? 'rgba(255,255,255,0.25)'
                  : 'rgba(255,255,255,0.7)';
            if (isBanned) teaLabel.style.textDecoration = 'line-through';

            const btnContainer = document.createElement('div');
            btnContainer.style.cssText = 'display:flex; gap:4px;';

            // Pin button ⊕
            const pinBtn = document.createElement('button');
            pinBtn.textContent = '⊕';
            pinBtn.title = isPinned ? 'Remove pin' : 'Pin (force include)';
            pinBtn.style.cssText = `
                background: transparent;
                border: 1px solid ${isPinned ? config.COLOR_GOLD : 'rgba(255,255,255,0.2)'};
                color: ${isPinned ? config.COLOR_GOLD : 'rgba(255,255,255,0.4)'};
                border-radius: 3px;
                padding: 1px 5px;
                font-size: 11px;
                cursor: pointer;
            `;
            pinBtn.addEventListener('click', () => {
                if (isPinned) {
                    this.pinnedTeas.delete(hrid);
                } else {
                    this.pinnedTeas.add(hrid);
                    this.bannedTeas.delete(hrid);
                }
                this._rerunWithConstraints(popup, goal, skillName, locationTab, drilldownAction, alchemyContext);
            });

            // Ban button ⊘
            const banBtn = document.createElement('button');
            banBtn.textContent = '⊘';
            banBtn.title = isBanned ? 'Remove ban' : 'Ban (force exclude)';
            banBtn.style.cssText = `
                background: transparent;
                border: 1px solid ${isBanned ? config.COLOR_LOSS : 'rgba(255,255,255,0.2)'};
                color: ${isBanned ? config.COLOR_LOSS : 'rgba(255,255,255,0.4)'};
                border-radius: 3px;
                padding: 1px 5px;
                font-size: 11px;
                cursor: pointer;
            `;
            banBtn.addEventListener('click', () => {
                if (isBanned) {
                    this.bannedTeas.delete(hrid);
                } else {
                    this.bannedTeas.add(hrid);
                    this.pinnedTeas.delete(hrid);
                }
                this._rerunWithConstraints(popup, goal, skillName, locationTab, drilldownAction, alchemyContext);
            });

            btnContainer.appendChild(pinBtn);
            btnContainer.appendChild(banBtn);
            row.appendChild(teaLabel);
            row.appendChild(btnContainer);
            constraintSection.appendChild(row);
        }

        popup.appendChild(constraintSection);

        // Close button
        const closeBtn = document.createElement('button');
        closeBtn.style.cssText = `
            position: absolute;
            top: 8px;
            right: 8px;
            background: transparent;
            border: none;
            color: rgba(255, 255, 255, 0.5);
            font-size: 16px;
            cursor: pointer;
            padding: 4px;
            line-height: 1;
        `;
        closeBtn.innerHTML = '&times;';
        closeBtn.addEventListener('click', () => this.closePopup());
        popup.appendChild(closeBtn);
    }

    /**
     * Show both XP and Gold recommendations side by side
     * @param {HTMLElement} anchorButton - Button that was clicked
     * @param {string} skillName - Current skill name
     * @param {string|null} locationTab - Current location tab
     */
    showBothRecommendation(anchorButton, skillName, locationTab, alchemyContext = null) {
        const xpResult = findOptimalTeas(skillName, 'xp', locationTab, null, null, alchemyContext);
        const goldResult = findOptimalTeas(skillName, 'gold', locationTab, null, null, alchemyContext);

        if (xpResult.error && goldResult.error) {
            this.showError(anchorButton, xpResult.error);
            return;
        }

        // Create popup
        const popup = document.createElement('div');
        popup.className = 'mwi-tea-recommendation-popup';
        popup.style.cssText = `
            position: fixed;
            z-index: ${PANEL_Z_CAP};
            background: #1a1a1a;
            border: 1px solid ${config.COLOR_BORDER};
            border-radius: 8px;
            padding: 16px;
            min-width: 320px;
            max-width: 420px;
            box-shadow: 0 4px 20px rgba(0, 0, 0, 0.5);
            cursor: default;
        `;

        // Header
        const displayName = alchemyContext
            ? `${alchemyContext.actionType}: ${alchemyContext.itemName}`
            : locationTab || skillName;
        const header = document.createElement('div');
        header.style.cssText = `
            font-size: 14px;
            font-weight: 600;
            color: #fff;
            margin-bottom: 12px;
            padding-bottom: 8px;
            border-bottom: 1px solid ${config.COLOR_BORDER};
            cursor: grab;
            user-select: none;
        `;
        header.textContent = `Optimal Teas for ${displayName}`;
        header.title = 'Drag to move';
        popup.appendChild(header);

        this.makeDraggable(popup, header);

        // Two-column container
        const columns = document.createElement('div');
        columns.style.cssText = `
            display: flex;
            gap: 16px;
        `;

        // XP Column
        if (!xpResult.error && xpResult.optimal) {
            const xpCol = document.createElement('div');
            xpCol.style.cssText = 'flex: 1;';

            const xpHeader = document.createElement('div');
            xpHeader.style.cssText = `
                font-size: 12px;
                font-weight: 600;
                color: ${config.COLOR_INFO};
                margin-bottom: 8px;
            `;
            xpHeader.textContent = `XP/hr: ${formatKMB(xpResult.optimal.avgScore)}`;
            if (xpResult.countsUpgradeCrafts) xpHeader.title = UPGRADE_CRAFTS_XP_TITLE;
            xpCol.appendChild(xpHeader);

            for (const tea of xpResult.optimal.teas) {
                const teaRow = document.createElement('div');
                teaRow.style.cssText = `
                    font-size: 11px;
                    color: rgba(255, 255, 255, 0.8);
                    padding: 2px 0;
                `;
                teaRow.textContent = tea.name;
                xpCol.appendChild(teaRow);
            }

            columns.appendChild(xpCol);
        }

        // Gold Column
        if (!goldResult.error && goldResult.optimal) {
            const goldCol = document.createElement('div');
            goldCol.style.cssText = 'flex: 1;';

            const goldHeader = document.createElement('div');
            goldHeader.style.cssText = `
                font-size: 12px;
                font-weight: 600;
                color: ${config.COLOR_PROFIT};
                margin-bottom: 8px;
            `;
            const goldUnpricedWarningHtml = shouldWarnUnpriced('gold', goldResult.optimal.hasMissingPrices)
                ? ` <sup title="${UNPRICED_WARNING_TITLE}" style="cursor: help;">⚠</sup>`
                : '';
            goldHeader.innerHTML = `Gold/hr: ${headlineValueText('gold', goldResult.optimal)}${goldUnpricedWarningHtml}`;
            goldCol.appendChild(goldHeader);

            for (const tea of goldResult.optimal.teas) {
                const teaRow = document.createElement('div');
                teaRow.style.cssText = `
                    font-size: 11px;
                    color: rgba(255, 255, 255, 0.8);
                    padding: 2px 0;
                `;
                teaRow.textContent = tea.name;
                goldCol.appendChild(teaRow);
            }

            columns.appendChild(goldCol);
        }

        popup.appendChild(columns);

        // An Alchemy item is one action, so the "almost as fast" choice applies here too
        this._appendXpFloorSection(popup, skillName, locationTab, null, alchemyContext);

        // Close button
        const closeBtn = document.createElement('button');
        closeBtn.style.cssText = `
            position: absolute;
            top: 8px;
            right: 8px;
            background: transparent;
            border: none;
            color: rgba(255, 255, 255, 0.5);
            font-size: 16px;
            cursor: pointer;
            padding: 4px;
            line-height: 1;
        `;
        closeBtn.innerHTML = '&times;';
        closeBtn.addEventListener('click', () => this.closePopup());
        popup.appendChild(closeBtn);

        // Position popup
        markToolashaSurface(popup, 'popover');
        document.body.appendChild(popup);
        const buttonRect = anchorButton.getBoundingClientRect();
        const popupRect = popup.getBoundingClientRect();

        let top = buttonRect.bottom + 8;
        let left = buttonRect.left;

        if (left + popupRect.width > window.innerWidth - 16) {
            left = window.innerWidth - popupRect.width - 16;
        }
        if (top + popupRect.height > window.innerHeight - 16) {
            top = keepOnScreen(popup, buttonRect.top - popupRect.height - 8);
        }

        popup.style.top = `${top}px`;
        popup.style.left = `${left}px`;

        this.currentPopup = popup;
        this._follow(popup, anchorButton);

        this._armOutsideClose(popup, anchorButton);
    }

    /**
     * Show error message
     * @param {HTMLElement} anchorButton - Button that was clicked
     * @param {string} message - Error message
     */
    showError(anchorButton, message) {
        this.closePopup();

        const popup = document.createElement('div');
        popup.className = 'mwi-tea-recommendation-popup';
        popup.style.cssText = `
            position: fixed;
            z-index: ${PANEL_Z_CAP};
            background: #1a1a1a;
            border: 1px solid ${config.COLOR_WARNING};
            border-radius: 8px;
            padding: 12px 16px;
            max-width: 280px;
            box-shadow: 0 4px 20px rgba(0, 0, 0, 0.5);
            color: ${config.COLOR_WARNING};
            font-size: 13px;
        `;
        // In a span: a text node on the root cannot take the text zoom, which scales the root's children
        const text = document.createElement('span');
        text.textContent = message;
        popup.appendChild(text);

        markToolashaSurface(popup, 'popover');
        document.body.appendChild(popup);
        const buttonRect = anchorButton.getBoundingClientRect();
        popup.style.top = `${buttonRect.bottom + 8}px`;
        popup.style.left = `${buttonRect.left}px`;

        this.currentPopup = popup;
        this._follow(popup, anchorButton);

        // Auto-close after 3 seconds
        this.timerRegistry.scheduleTimeout(() => {
            // A recommendation opened since then owns the popup now
            if (this.currentPopup === popup) this.closePopup();
        }, 3000);
    }

    /**
     * Re-run optimizer with current pin/ban constraints and re-render popup
     * @param {HTMLElement} popup - Popup container
     * @param {string} goal - 'xp' or 'gold'
     * @param {string} skillName - Current skill name
     * @param {string|null} locationTab - Current location tab
     * @param {string|null} drilldownAction - Current drilldown action name, or null
     * @param {Object|null} alchemyContext - Alchemy context for alchemy skills
     */
    _rerunWithConstraints(popup, goal, skillName, locationTab, drilldownAction, alchemyContext = null) {
        const result = this._searchWithConstraints(goal, skillName, locationTab, drilldownAction, alchemyContext);
        if (result.error) return;
        this.buildPopupContent(popup, result, goal, skillName, locationTab, drilldownAction, alchemyContext);
    }

    /**
     * Run the tea search the way the open popup's pin/ban controls describe it. Every re-render
     * (drilling into an action, going back to all actions, a pin or ban click) goes through here:
     * a search that skipped the constraints drew the pins as active over a result that ignored them.
     * @param {string} goal - 'xp' or 'gold'
     * @param {string} skillName - Current skill name
     * @param {string|null} locationTab - Current location tab
     * @param {string|null} actionName - Single action to score, or null for every action
     * @param {Object|null} alchemyContext - Alchemy context for alchemy skills
     * @returns {Object} findOptimalTeas result
     */
    _searchWithConstraints(goal, skillName, locationTab, actionName, alchemyContext = null) {
        return findOptimalTeas(
            skillName,
            goal,
            locationTab,
            actionName || null,
            { pinned: this.pinnedTeas, banned: this.bannedTeas },
            alchemyContext,
            null,
            null,
            null,
            this._xpFloorActive(actionName, alchemyContext) ? { teaSetGoal: 'gold' } : null
        );
    }

    /**
     * Close the popup on the next click outside it. The listener attaches after a short delay so the
     * click that opened the popup does not close it; the teardown cancels a still-pending attach too,
     * otherwise a popup closed inside the delay leaves a stray listener that closes whichever popup is
     * open on its next click.
     * @param {HTMLElement} popup
     * @param {HTMLElement} anchorButton - Opening button; clicks on it are not "outside"
     */
    _armOutsideClose(popup, anchorButton) {
        const closeHandler = (e) => {
            if (!popup.contains(e.target) && e.target !== anchorButton && e.target.isConnected) {
                this.closePopup();
            }
        };
        const timerId = this.timerRegistry.scheduleTimeout(() => {
            document.addEventListener('click', closeHandler);
        }, 100);
        this.closeHandlerCleanup = () => {
            this.timerRegistry.cancelTimeout(timerId);
            document.removeEventListener('click', closeHandler);
        };
    }

    /**
     * Close the current popup
     */
    closePopup() {
        this.requestToken++;
        if (this.closeHandlerCleanup) {
            this.closeHandlerCleanup();
            this.closeHandlerCleanup = null;
        }
        if (this.dragCleanup) {
            this.dragCleanup();
        }
        this._stopFollowing();
        if (this.currentPopup) {
            this.currentPopup.remove();
            this.currentPopup = null;
        }
        this.pinnedTeas.clear();
        this.bannedTeas.clear();
    }

    /**
     * Keep the popup beside its button, or beside the one a redrawn skill panel put in its place.
     * @param {HTMLElement} popup
     * @param {HTMLElement} anchorButton
     */
    _follow(popup, anchorButton) {
        this.stopPopupFollow = followAnchorOnScroll(popup, () =>
            anchorButton.isConnected || !anchorButton.className
                ? anchorButton
                : document.querySelector(`.${anchorButton.className}`)
        );
    }

    /** Leave the popup where it is from now on. */
    _stopFollowing() {
        this.stopPopupFollow?.();
        this.stopPopupFollow = null;
    }

    /**
     * Make an element draggable via a handle
     * @param {HTMLElement} element - Element to make draggable
     * @param {HTMLElement} handle - Handle element for dragging
     */
    makeDraggable(element, handle) {
        // Remove document listeners from any previous render before re-attaching
        if (this.dragCleanup) {
            this.dragCleanup();
        }

        let isDragging = false;
        let hasDragged = false;
        let startX, startY, initialX, initialY;

        // Pointer events so a finger works too; mousedown never fires on a
        // touchscreen, and touch-action:none stops the browser claiming the
        // gesture for scrolling
        handle.style.touchAction = 'none';

        handle.addEventListener('pointerdown', (e) => {
            isDragging = true;
            hasDragged = false;
            startX = e.clientX;
            startY = e.clientY;
            initialX = element.offsetLeft;
            initialY = element.offsetTop;
            handle.style.cursor = 'grabbing';
            e.preventDefault();
        });

        const onPointerMove = (e) => {
            if (!isDragging) return;

            // A dragged popup stays where the player puts it
            this._stopFollowing();
            hasDragged = true;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;

            element.style.left = `${initialX + dx}px`;
            element.style.top = `${initialY + dy}px`;
        };

        const onPointerUp = () => {
            if (isDragging) {
                isDragging = false;
                handle.style.cursor = 'grab';
                // Suppress the click event that follows drag
                if (hasDragged) {
                    const suppressClick = (e) => {
                        e.stopPropagation();
                        document.removeEventListener('click', suppressClick, true);
                    };
                    document.addEventListener('click', suppressClick, true);
                }
            }
        };

        document.addEventListener('pointermove', onPointerMove);
        document.addEventListener('pointerup', onPointerUp);
        document.addEventListener('pointercancel', onPointerUp);

        this.dragCleanup = () => {
            document.removeEventListener('pointermove', onPointerMove);
            document.removeEventListener('pointerup', onPointerUp);
            document.removeEventListener('pointercancel', onPointerUp);
            this.dragCleanup = null;
        };
    }

    /**
     * Disable the feature
     */
    disable() {
        try {
            this.closePopup();
            this.timerRegistry.clearAll();

            this.unregisterHandlers.forEach((unregister) => unregister());
            this.unregisterHandlers = [];

            // Remove injected elements
            document.querySelectorAll('.mwi-tea-recommendation-buttons').forEach((el) => el.remove());
            document.querySelectorAll('.mwi-tea-recommendation-popup').forEach((el) => el.remove());

            this.buttonContainer = null;
            this.initialized = false;
        } catch (error) {
            console.error('[Tea Recommendation] Disable failed part-way:', error);
        } finally {
            this.initialized = false;
        }
    }
}

const teaRecommendation = new TeaRecommendation();

export default teaRecommendation;
