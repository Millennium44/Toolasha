/**
 * Inventory Count Display
 * Shows how many of the output item you currently own on:
 *  - Skill action tiles (SkillAction_skillAction) — bottom-center overlay on the tile
 *  - Action detail panels (SkillActionDetail_regularComponent) — inline after the action name heading
 */

import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import config from '../../core/config.js';
import { formatKMB } from '../../utils/formatters.js';
import { getActionHridFromName, getActionHridFromFiber } from '../../utils/game-lookups.js';
import { onActionTile, onDetailPanel, resolveActionTile } from '../../utils/action-panel-helper.js';

/** The action detail panel of a gathering or production action */
const REGULAR_PANEL_SELECTOR = '[class*="SkillActionDetail_regularComponent"]';

const GATHERING_TYPES = ['/action_types/foraging', '/action_types/woodcutting', '/action_types/milking'];
const PRODUCTION_TYPES = [
    '/action_types/brewing',
    '/action_types/cooking',
    '/action_types/cheesesmithing',
    '/action_types/crafting',
    '/action_types/tailoring',
    '/action_types/alchemy',
];

/**
 * Build an itemHrid → count map from the current inventory.
 * @returns {Map<string, number>}
 */
function buildCountMap() {
    const inventory = dataManager.getInventory();
    const map = new Map();
    if (!Array.isArray(inventory)) return map;

    for (const item of inventory) {
        if (item.itemLocationHrid !== '/item_locations/inventory') continue;
        if (item.enhancementLevel) continue;
        const count = item.count || 0;
        if (!count) continue;
        map.set(item.itemHrid, (map.get(item.itemHrid) || 0) + count);
    }
    return map;
}

/**
 * Return the primary output itemHrid for an action, or null if not applicable.
 * Gathering: the guaranteed resource in dropTable, or the second entry where there is one.
 * Production: first entry of outputItems.
 * @param {object} actionDetails
 * @returns {string|null}
 */
function getPrimaryOutputHrid(actionDetails) {
    if (!actionDetails) return null;

    if (GATHERING_TYPES.includes(actionDetails.type)) {
        // Only show count for solo gathering actions (100% drop rate = single primary item).
        // Zone actions have multiple items at partial drop rates — showing just the first is misleading.
        const firstDrop = actionDetails.dropTable?.[0];
        if (!firstDrop || firstDrop.dropRate < 1) return null;
        // The level 100 actions always drop the level 80 resource and sometimes a new one. The new one is
        // what the action is for, and counting the first would repeat the level 80 tile's number
        return actionDetails.dropTable[1]?.itemHrid ?? firstDrop.itemHrid;
    }

    if (PRODUCTION_TYPES.includes(actionDetails.type)) {
        return actionDetails.outputItems?.[0]?.itemHrid ?? null;
    }

    return null;
}

/**
 * @param {number} count
 * @returns {string}
 */
function formatCount(count) {
    return formatKMB(count);
}

class InventoryCountDisplay {
    constructor() {
        this.tileElements = new Map(); // actionPanel → { outputHrid, span }
        this.detailPanels = new Set();
        this.unregisterObservers = [];
        this.itemsUpdatedHandler = null;
        this.isInitialized = false;
        this.DEBOUNCE_DELAY = 300;
        this.debounceTimer = null;
        this.unregisterSettingChange = null;
    }

    initialize() {
        if (this.isInitialized) return;

        this.isInitialized = true;

        this.unregisterSettingChange = config.onSettingChange('inventoryCountDisplay', (enabled) => {
            if (enabled) {
                this._enable();
            } else {
                this._disable();
            }
        });

        if (config.getSetting('inventoryCountDisplay', true)) {
            this._enable();
        }
    }

    _enable() {
        if (this.unregisterObservers.length > 0) return;

        this._setupTileObserver();
        this._setupDetailObserver();

        this.itemsUpdatedHandler = () => {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = setTimeout(() => this._refreshAll(), this.DEBOUNCE_DELAY);
        };

        dataManager.on('items_updated', this.itemsUpdatedHandler);

        this.unregisterObservers.push(() => {
            dataManager.off('items_updated', this.itemsUpdatedHandler);
        });
    }

    _disable() {
        this.unregisterObservers.forEach((fn) => fn());
        this.unregisterObservers = [];

        document.querySelectorAll('.mwi-inv-count-tile').forEach((el) => el.remove());
        document.querySelectorAll('.mwi-inv-count-detail').forEach((el) => el.remove());

        this.tileElements.clear();
        this.detailPanels.clear();
    }

    // ─── Tile observer ────────────────────────────────────────────────────────

    _setupTileObserver() {
        const unregister = onActionTile((context) => this._injectTile(context.panel, context));
        this.unregisterObservers.push(unregister);

        document.querySelectorAll('[class*="SkillAction_skillAction"]').forEach((panel) => {
            this._injectTile(panel);
        });
    }

    /**
     * Inject a count strip just below the tile using the same pattern as
     * gathering-stats / max-produceable: position absolute at top:100% with
     * marginBottom on the panel so the grid row makes room for it.
     * @param {HTMLElement} actionPanel
     * @param {import('../../utils/action-panel-helper.js').ActionPanelContext} [context] - The tile's
     *   resolved action, when the dispatcher supplies it; resolved here otherwise
     */
    _injectTile(actionPanel, context = resolveActionTile(actionPanel)) {
        const { actionHrid, actionDetails } = context;
        if (!actionHrid) return;

        const outputHrid = getPrimaryOutputHrid(actionDetails);
        if (!outputHrid) return;

        let span = actionPanel.querySelector('.mwi-inv-count-tile');
        if (span && span.dataset.outputHrid !== outputHrid) {
            // Output changed — clean up stale span
            span.remove();
            span = null;
        }
        if (!span) {
            const nameEl = actionPanel.querySelector('[class*="SkillAction_name"]');
            if (!nameEl) return;

            span = document.createElement('span');
            span.className = 'mwi-inv-count-tile';
            span.dataset.outputHrid = outputHrid;

            if (actionPanel.style.position !== 'relative' && actionPanel.style.position !== 'absolute') {
                actionPanel.style.position = 'relative';
            }

            // z-index:12 places the count above the icon container which fills the tile.
            // bottom:4px sits inside the tile above the profit bar (which is at top:100%).
            // background + padding give the number a readable pill against the sprite.
            span.style.cssText = `
                position: absolute;
                bottom: 4px;
                left: 50%;
                transform: translateX(-50%);
                text-align: center;
                font-size: 0.75em;
                color: ${config.COLOR_INV_COUNT};
                font-weight: 600;
                pointer-events: none;
                line-height: 1.4;
                z-index: 12;
                background: rgba(0, 0, 0, 0.55);
                border-radius: 3px;
                padding: 0 4px;
                white-space: nowrap;
            `;
            actionPanel.appendChild(span);
        }

        this.tileElements.set(actionPanel, { outputHrid, span });
        this._updateTileSpan(span, outputHrid, buildCountMap());
    }

    _updateTileSpan(span, outputHrid, countMap) {
        const count = countMap.get(outputHrid) || 0;
        span.textContent = count > 0 ? formatCount(count) : '';
        span.style.color = config.COLOR_INV_COUNT;
    }

    // ─── Detail panel observer ────────────────────────────────────────────────

    _setupDetailObserver() {
        const unregister = domObserver.onClass(
            'InventoryCountDisplay-Detail',
            'SkillActionDetail_regularComponent',
            (panel) => this._injectDetail(panel)
        );
        this.unregisterObservers.push(unregister);

        // The game switches an open panel to another action of the same skill without mounting a new one
        this.unregisterObservers.push(
            onDetailPanel(({ panel, reused }) => {
                if (!reused) return;
                const regular = panel.closest(REGULAR_PANEL_SELECTOR) ?? panel.querySelector(REGULAR_PANEL_SELECTOR);
                if (regular) this._injectDetail(regular);
            })
        );

        document.querySelectorAll('[class*="SkillActionDetail_regularComponent"]').forEach((panel) => {
            this._injectDetail(panel);
        });
    }

    /**
     * Inject count inline after the action name heading in the detail panel.
     * Reads textContent before injecting so the name lookup is always clean.
     * @param {HTMLElement} panel
     */
    _injectDetail(panel) {
        const nameEl = panel.querySelector('[class*="SkillActionDetail_name"]');
        if (!nameEl) return;

        // infoContainer may be panel itself if SkillActionDetail_info is absent.
        // The span is inserted as a sibling of infoContainer (outside panel's subtree
        // in that case), so we must scope the guard to infoContainer.parentElement
        // rather than panel to reliably find and remove any previously inserted span.
        const infoContainer = nameEl.closest('[class*="SkillActionDetail_info"]') ?? nameEl.parentElement;
        const scopeEl = infoContainer.parentElement ?? infoContainer;
        // Before the returns below: a reused panel may now show an action with no one item to count
        scopeEl.querySelector('.mwi-inv-count-detail')?.remove();

        const actionName = nameEl.textContent.trim();
        // Name first: an exact English match costs nothing, and the fiber lookup walks the whole React
        // tree, which this path runs on every detail panel mounted. The fiber resolves a translated name.
        const actionHrid = getActionHridFromName(actionName) || getActionHridFromFiber(panel);
        if (!actionHrid) return;

        const actionDetails = dataManager.getActionDetails(actionHrid);
        const outputHrid = getPrimaryOutputHrid(actionDetails);
        if (!outputHrid) return;

        const count = buildCountMap().get(outputHrid) || 0;

        const span = document.createElement('span');
        span.className = 'mwi-inv-count-detail';
        span.dataset.outputHrid = outputHrid;
        span.style.cssText = `
            display: block;
            font-size: 0.75em;
            color: ${config.COLOR_INV_COUNT};
            font-weight: 600;
            margin-top: 2px;
            pointer-events: none;
        `;
        span.textContent = count > 0 ? `(${formatCount(count)} in inventory)` : '';

        // Insert after the info container (nameEl's parent) so it sits on its own
        // line below the action name row. Inserting after nameEl itself puts the span
        // inside the flex info row and causes overlap.
        infoContainer.after(span);
        this.detailPanels.add(panel);
    }

    // ─── Refresh ──────────────────────────────────────────────────────────────

    _refreshAll() {
        const countMap = buildCountMap();

        for (const [actionPanel, { outputHrid, span }] of this.tileElements) {
            if (!document.body.contains(actionPanel)) {
                this.tileElements.delete(actionPanel);
                continue;
            }
            this._updateTileSpan(span, outputHrid, countMap);
        }

        for (const panel of this.detailPanels) {
            if (!document.body.contains(panel)) {
                this.detailPanels.delete(panel);
                continue;
            }
            const nameEl = panel.querySelector('[class*="SkillActionDetail_name"]');
            const infoContainer = nameEl
                ? (nameEl.closest('[class*="SkillActionDetail_info"]') ?? nameEl.parentElement)
                : panel;
            const scopeEl = infoContainer.parentElement ?? infoContainer;
            const span = scopeEl.querySelector('.mwi-inv-count-detail');
            if (!span || !span.dataset.outputHrid) continue;
            const count = countMap.get(span.dataset.outputHrid) || 0;
            span.style.color = config.COLOR_INV_COUNT;
            span.textContent = count > 0 ? `(${formatCount(count)} in inventory)` : '';
        }
    }

    // ─── Helpers ──────────────────────────────────────────────────────────────

    disable() {
        if (this.unregisterSettingChange) {
            this.unregisterSettingChange();
            this.unregisterSettingChange = null;
        }
        this._disable();
        this.isInitialized = false;
    }
}

const inventoryCountDisplay = new InventoryCountDisplay();

export default {
    name: 'Inventory Count Display',
    initialize: () => inventoryCountDisplay.initialize(),
    cleanup: () => {
        try {
            return inventoryCountDisplay.disable();
        } catch (error) {
            console.error('[Inventory Count Display] Disable failed part-way:', error);
        } finally {
            inventoryCountDisplay.isInitialized = false;
        }
    },
};
