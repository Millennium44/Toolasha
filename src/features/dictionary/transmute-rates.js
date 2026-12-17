/**
 * Transmute Rates Module
 * Shows transmutation success rate percentages in Item Dictionary modal
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import dataManager from '../../core/data-manager.js';
import { getItemHridFromName, getItemHridFromIconHref, getIconHref } from '../../utils/game-lookups.js';

/** target hrid -> every item whose transmute drop table holds it, for one item map (rebuilt when the map changes) */
let sourcesIndex = { map: null, byTarget: null };

/**
 * Every item that can transmute into each item, from the game's drop tables.
 * @param {Object} itemDetailMap - Game item map
 * @returns {Map<string, Set<string>>}
 */
function transmuteSourcesByTarget(itemDetailMap) {
    if (sourcesIndex.map === itemDetailMap) return sourcesIndex.byTarget;
    const byTarget = new Map();
    for (const [hrid, details] of Object.entries(itemDetailMap)) {
        for (const entry of details?.alchemyDetail?.transmuteDropTable || []) {
            if (!entry?.itemHrid) continue;
            if (!byTarget.has(entry.itemHrid)) byTarget.set(entry.itemHrid, new Set());
            byTarget.get(entry.itemHrid).add(hrid);
        }
    }
    sourcesIndex = { map: itemDetailMap, byTarget };
    return byTarget;
}

/**
 * The item a "Transmuted From" list belongs to, from the list itself: the one item whose sources in the
 * game data are exactly the items listed. For a game running in another language, where the title does
 * not name an item in English.
 * @param {Array<string>} sourceHrids - The items the list shows
 * @param {Object} itemDetailMap - Game item map
 * @returns {string|null} null unless exactly one item fits
 */
export function inferTransmuteTarget(sourceHrids, itemDetailMap) {
    if (!sourceHrids.length || !itemDetailMap) return null;
    const listed = new Set(sourceHrids);
    const matches = [];
    for (const [target, sources] of transmuteSourcesByTarget(itemDetailMap)) {
        if (sources.size !== listed.size) continue;
        if ([...listed].every((hrid) => sources.has(hrid))) matches.push(target);
    }
    return matches.length === 1 ? matches[0] : null;
}

/**
 * The item a "Transmuted From" row shows: its icon sprite first (the same in every game language),
 * its English name as the fallback.
 * @param {Element} sourceItemElem - An `ItemDictionary_item` row
 * @returns {string|null}
 */
export function sourceItemHridOf(sourceItemElem) {
    const fromIcon = getItemHridFromIconHref(getIconHref(sourceItemElem, 'items_sprite'));
    if (fromIcon) return fromIcon;
    const nameElem = sourceItemElem.querySelector('[class*="Item_name"]');
    return nameElem ? getItemHridFromName(nameElem.textContent.trim()) : null;
}

/**
 * TransmuteRates class manages success rate display in Item Dictionary
 */
class TransmuteRates {
    constructor() {
        this.unregisterHandlers = [];
        this.isInitialized = false;
        this.injectTimeout = null;
    }

    /**
     * Setup setting change listener
     */
    setupSettingListener() {
        config.onSettingChange('itemDictionary_transmuteRates', (enabled) => {
            if (enabled) {
                this.initialize();
            } else {
                this.disable();
            }
        });

        // Listen for base rate inclusion toggle
        config.onSettingChange('itemDictionary_transmuteIncludeBaseRate', () => {
            if (this.isInitialized) {
                this.refreshRates();
            }
        });

        config.onSettingChange('color_transmute', () => {
            if (this.isInitialized) {
                this.refreshRates();
            }
        });
    }

    /**
     * Initialize transmute rates feature
     */
    initialize() {
        if (config.getSetting('itemDictionary_transmuteRates') !== true) {
            return;
        }

        if (this.isInitialized) {
            return;
        }

        this.isInitialized = true;

        // Watch for individual source items being added to the dictionary
        const unregister = domObserver.onClass('TransmuteRates', 'ItemDictionary_item', (elem) => {
            // When a new source item appears, find the parent section and inject rates
            const section = elem.closest('[class*="ItemDictionary_transmutedFrom"]');

            if (section) {
                // Debounce to avoid injecting multiple times as items are added
                clearTimeout(this.injectTimeout);
                this.injectTimeout = setTimeout(() => {
                    this.injectRates(section);
                }, 50);
            }
        });
        this.unregisterHandlers.push(unregister);

        // Check if dictionary is already open
        const existingSection = document.querySelector('[class*="ItemDictionary_transmutedFrom"]');
        if (existingSection) {
            this.injectRates(existingSection);
        }
    }

    /**
     * Inject transmutation success rates into the dictionary
     * @param {HTMLElement} transmutedFromSection - The "Transmuted From" section
     */
    injectRates(transmutedFromSection) {
        // Get current item name from modal title
        const titleElem = document.querySelector('[class*="ItemDictionary_title"]');
        if (!titleElem) {
            return;
        }

        const currentItemName = titleElem.textContent.trim();
        const gameData = dataManager.getInitClientData();
        if (!gameData) {
            return;
        }

        // Find all source items in "Transmuted From" list
        const sourceItems = [...transmutedFromSection.querySelectorAll('[class*="ItemDictionary_item"]')];
        const sourceHrids = sourceItems.map((sourceItemElem) => sourceItemHridOf(sourceItemElem));

        // Resolved per call against the live detail map (memoized by map identity in
        // game-lookups), so a replaced init_client_data is never read through a stale
        // name table, and a duplicated display name resolves first-wins like every other lookup.
        // A title in another language names nothing; the list it heads still says which item it is
        const currentItemHrid =
            getItemHridFromName(currentItemName) ||
            (sourceHrids.every(Boolean) ? inferTransmuteTarget(sourceHrids, gameData.itemDetailMap) : null);

        if (!currentItemHrid) {
            return;
        }

        for (const [index, sourceItemElem] of sourceItems.entries()) {
            // Remove any existing rate first (in case React re-rendered this item)
            const existingRate = sourceItemElem.querySelector('.mwi-transmute-rate');
            if (existingRate) {
                existingRate.remove();
            }

            const sourceItemHrid = sourceHrids[index];

            if (!sourceItemHrid) {
                continue;
            }

            // Get source item's alchemy details
            const sourceItem = gameData.itemDetailMap[sourceItemHrid];
            if (!sourceItem?.alchemyDetail || !sourceItem.alchemyDetail.transmuteDropTable) {
                continue;
            }

            const transmuteSuccessRate = sourceItem.alchemyDetail.transmuteSuccessRate;

            // Find current item in source's drop table
            const dropEntry = sourceItem.alchemyDetail.transmuteDropTable.find(
                (entry) => entry.itemHrid === currentItemHrid
            );

            if (!dropEntry) {
                continue;
            }

            // Calculate effective rate based on setting
            const includeBaseRate = config.getSetting('itemDictionary_transmuteIncludeBaseRate') !== false;
            const effectiveRate = includeBaseRate
                ? transmuteSuccessRate * dropEntry.dropRate // Total probability
                : dropEntry.dropRate; // Conditional probability
            const percentageText = `${(effectiveRate * 100).toFixed((effectiveRate * 100) % 1 === 0 ? 1 : 2)}%`;

            // Create rate element
            const rateElem = document.createElement('span');
            rateElem.className = 'mwi-transmute-rate';
            rateElem.textContent = ` ~${percentageText}`;
            rateElem.style.cssText = `
                position: absolute;
                right: 0;
                top: 50%;
                transform: translateY(-50%);
                color: ${config.COLOR_TRANSMUTE};
                font-size: 0.9em;
                pointer-events: none;
            `;

            // Make parent container position: relative so absolute positioning works
            sourceItemElem.style.position = 'relative';

            // Insert as sibling after item box (outside React's control)
            sourceItemElem.appendChild(rateElem);
        }
    }

    /**
     * Refresh all displayed rates (e.g., after color change)
     */
    refreshRates() {
        // Remove all existing rate displays
        document.querySelectorAll('.mwi-transmute-rate').forEach((elem) => elem.remove());

        // Re-inject if section is visible
        const existingSection = document.querySelector('[class*="ItemDictionary_transmutedFrom"]');
        if (existingSection) {
            this.injectRates(existingSection);
        }
    }

    /**
     * Disable the feature and clean up
     */
    disable() {
        try {
            // Clear any pending injection timeouts
            clearTimeout(this.injectTimeout);
            this.injectTimeout = null;

            this.unregisterHandlers.forEach((unregister) => unregister());
            this.unregisterHandlers = [];

            // Remove all injected rate displays
            document.querySelectorAll('.mwi-transmute-rate').forEach((elem) => elem.remove());

            this.isInitialized = false;
        } catch (error) {
            console.error('[Transmute Rates] Disable failed part-way:', error);
        } finally {
            this.isInitialized = false;
        }
    }
}

const transmuteRates = new TransmuteRates();

// Setup setting listener (always active, even when feature is disabled)
transmuteRates.setupSettingListener();

export default transmuteRates;
