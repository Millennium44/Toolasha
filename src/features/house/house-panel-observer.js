/**
 * House Panel Observer
 * Detects house upgrade modal and injects cost displays
 */

import domObserver from '../../core/dom-observer.js';
import dataManager from '../../core/data-manager.js';
import houseCostDisplay from './house-cost-display.js';
import * as houseCostCalculator from '../../utils/house-cost-calculator.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { fiberFor } from '../../utils/react-click.js';

class HousePanelObserver {
    constructor() {
        this.isActive = false;
        this.cleanupRegistry = createCleanupRegistry();
        this.processedCards = new WeakSet();
        this.modalObserver = null; // Unwatch function for the current modal's mutation watcher
        this.translatedRooms = new Map(); // Translated modal header text to room hrid
        this.roomlessHeaders = new WeakMap(); // Header element to the text that named no room
    }

    /**
     * Initialize the observer
     */
    async initialize() {
        if (this.isActive) return;

        // Initialize calculator
        await houseCostCalculator.initialize();

        // Initialize display
        houseCostDisplay.initialize();

        // Register modal observer
        this.registerObservers();

        this.isActive = true;
    }

    /**
     * Register DOM observers
     */
    registerObservers() {
        // Watch for house modal appearing
        const unregisterModal = domObserver.onClass(
            'HousePanelObserver-Modal',
            'HousePanel_modalContent',
            (modalContent) => {
                this.handleHouseModal(modalContent);
            }
        );
        this.cleanupRegistry.registerCleanup(unregisterModal);
    }

    /**
     * Handle house modal appearing
     * @param {Element} modalContent - The house panel modal content element
     */
    async handleHouseModal(modalContent) {
        // Wait a moment for content to fully load
        await new Promise((resolve) => {
            this.cleanupRegistry.scheduleTimeout(resolve, 100);
        });

        // Modal shows one room at a time, not a grid
        // Process the currently displayed room
        await this.processModalContent(modalContent);

        // Set up observer for room switching
        this.observeModalChanges(modalContent);
    }

    /**
     * Process the modal content (single room display)
     * @param {Element} modalContent - The house panel modal content
     */
    async processModalContent(modalContent) {
        // Identify which room is currently displayed
        const houseRoomHrid = this.identifyRoomFromModal(modalContent);

        if (!houseRoomHrid) {
            return;
        }

        // Find the costs section to add our column
        const costsSection = modalContent.querySelector('[class*="HousePanel_costs"]');

        if (!costsSection) {
            return;
        }

        // Add our cost display as a column
        await houseCostDisplay.addCostColumn(costsSection, houseRoomHrid, modalContent);
    }

    /**
     * Identify house room HRID from modal header
     * @param {Element} modalContent - The modal content element
     * @returns {string|null} House room HRID
     */
    identifyRoomFromModal(modalContent) {
        const initData = dataManager.getInitClientData();
        if (!initData || !initData.houseRoomDetailMap) {
            return null;
        }

        // Get room name from header
        const header = modalContent.querySelector('[class*="HousePanel_header"]');
        if (!header) {
            return null;
        }

        const roomName = header.textContent.trim();

        // Match against room names in game data
        for (const [hrid, roomData] of Object.entries(initData.houseRoomDetailMap)) {
            if (roomData.name === roomName) {
                return hrid;
            }
        }

        // A translated header matches no English name. The modal draws no icon, so ask the House panel which
        // room it has open. Kept per header text: this runs on every mutation and the lookup walks the React tree
        const cached = this.translatedRooms.get(roomName);
        if (cached) return cached;
        // The House Buffs dialog uses the same classes and names no room, on any client
        if (this.roomlessHeaders.get(header) === roomName) return null;
        for (let fiber = fiberFor(header); fiber; fiber = fiber.return) {
            const hrid = fiber.stateNode?.state?.selectedHouseRoomHrid;
            if (hrid && initData.houseRoomDetailMap[hrid]) {
                this.translatedRooms.set(roomName, hrid);
                return hrid;
            }
        }

        this.roomlessHeaders.set(header, roomName);
        return null;
    }

    /**
     * Whether a mutation only moves or edits our own `.mwi-house-*` elements
     * @param {MutationRecord} mutation
     * @returns {boolean}
     */
    isOwnMutation(mutation) {
        const isOwn = (node) => {
            const el = node.nodeType === 1 ? node : node.parentElement;
            return !!el?.matches?.('[class*="mwi-house-"]') || !!el?.closest?.('[class*="mwi-house-"]');
        };
        if (mutation.type === 'characterData') return isOwn(mutation.target);
        if (mutation.type !== 'childList') return false;
        const changed = [...mutation.addedNodes, ...mutation.removedNodes];
        if (changed.length === 0) return false;
        // Inside our section, or our section itself coming or going
        return isOwn(mutation.target) || changed.every(isOwn);
    }

    /**
     * Observe modal for room switching
     * @param {Element} modalContent - The house panel modal content
     */
    observeModalChanges(modalContent) {
        // Only one modal is open at a time — release the previous modal's watcher
        // so observers don't accumulate across modal opens
        if (this.modalObserver) {
            this.modalObserver();
            this.modalObserver = null;
        }

        let lastRoomHrid = this.identifyRoomFromModal(modalContent);

        const unwatch = createMutationWatcher(
            modalContent,
            (mutations) => {
                // Self-disconnect once the modal has been detached
                if (!modalContent.isConnected) {
                    if (this.modalObserver === unwatch) {
                        this.modalObserver = null;
                    }
                    unwatch();
                    return;
                }
                // Our own section is appended to (and removed from) modalContent, an
                // ancestor of the header, so a batch made only of our writes must never
                // count as a room switch or it re-renders itself forever.
                if (mutations.every((mutation) => this.isOwnMutation(mutation))) return;

                // Only a different room is a switch. A refresh of the same room (inventory,
                // price, upgrade) is driven by the cost display's own listeners.
                const houseRoomHrid = this.identifyRoomFromModal(modalContent);
                if (!houseRoomHrid) return;
                if (houseRoomHrid === lastRoomHrid) {
                    // A native re-render of the same room (a late costs section, an upgrade
                    // replacing the children) can drop our column. Restore it only when it is
                    // missing: once it is back the check is false, so this cannot loop.
                    const costs = modalContent.querySelector('[class*="HousePanel_costs"]');
                    if (costs && !modalContent.querySelector('.mwi-house-to-level')) {
                        this.processModalContent(modalContent);
                    }
                    return;
                }

                // The header names another room. Which node changed is no guide: React rewrites a lone text child in
                // place, so the record's target is that text node, which does not contain the header
                lastRoomHrid = houseRoomHrid;
                this.processModalContent(modalContent);
            },
            {
                childList: true,
                subtree: true,
                characterData: true,
            }
        );
        this.modalObserver = unwatch;
    }

    /**
     * Disable the observer
     */
    disable() {
        try {
            this.cleanup();
        } catch (error) {
            console.error('[House Panel Observer] Disable failed part-way:', error);
        } finally {
            this.isActive = false;
        }
    }

    /**
     * Clean up observers
     */
    cleanup() {
        // The display is this feature's, not the registry's: `initialize()`
        // starts it, and nothing else ever will, so nothing else will ever stop
        // it. It has a working `disable()` and had no caller — the registry
        // tears down this observer and the display's two `dataManager`
        // listeners stayed, so every character switch registered another pair.
        // Its own try/catch so a display that fails part-way cannot take this
        // observer's teardown down with it.
        try {
            houseCostDisplay.disable();
        } catch (error) {
            console.error('[House Panel Observer] House cost display teardown failed:', error);
        }
        if (this.modalObserver) {
            this.modalObserver();
            this.modalObserver = null;
        }
        this.cleanupRegistry.cleanupAll();
        this.cleanupRegistry = createCleanupRegistry();
        this.processedCards = new WeakSet();
        this.translatedRooms.clear();
        this.isActive = false;
    }
}

const housePanelObserver = new HousePanelObserver();

export default housePanelObserver;
