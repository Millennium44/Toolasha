/**
 * Alchemy Action Protection
 * Prevents accidental alchemy actions on items from protected categories.
 * Uses a double-confirm pattern: blocks the action button for 3 seconds,
 * then requires a second click within 3 seconds to proceed.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import storage from '../../core/storage.js';
import bundledActionPanelSort from '../actions/action-panel-sort.js';
import { actionPanelSort } from '../../utils/bundle-bridge.js';
import { getAlchemyCoinCost } from '../../utils/alchemy-fees.js';
import { runningAction } from '../../utils/combat-actions.js';
import { parseItemHash } from '../../utils/item-hash.js';
import { captureOwner, noteTeardown, stillOurs } from '../../utils/init-ownership.js';
import { itemHridFromIcon } from '../../utils/item-icon.js';
import { formatLargeNumber } from '../../utils/formatters.js';
import { PANEL_Z_CAP } from '../../utils/panel-z-index.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS, GAME_FRAME, styleGameButton } from '../../utils/game-look.js';
import { createOwedScopes } from '../../utils/owed-edits.js';
import { readAlchemyTabType } from './alchemy-tabs.js';

const STORAGE_KEY_PREFIX = 'alchemyProtectedCategories';
/**
 * Categories whose +0 copies are left unguarded, `{type: [categoryHrid]}`. A record of its own: an older build
 * reads every entry of the protected record as a category list, and one that does not know this key guards all
 * levels. Nothing but a positive entry here ever unguards anything.
 */
const ENHANCED_ONLY_KEY_PREFIX = 'alchemyEnhancedOnlyProtection';
const LOCKDOWN_MS = 3000;
const CONFIRM_WINDOW_MS = 3000;

/**
 * Who this list belongs to, as the key builds it.
 * @returns {string} Character id, or `'default'` before login
 */
function currentOwner() {
    return dataManager.getCurrentCharacterId() || 'default';
}

/**
 * @param {string} [owner] - Whose list, defaulting to whoever is logged in now
 * @returns {string} The storage key
 */
function getStorageKey(owner = currentOwner()) {
    return `${STORAGE_KEY_PREFIX}_${owner}`;
}

/**
 * @param {string} [owner] - Whose list, defaulting to whoever is logged in now
 * @returns {string} The storage key of the enhanced-only choices
 */
function getEnhancedOnlyKey(owner = currentOwner()) {
    return `${ENHANCED_ONLY_KEY_PREFIX}_${owner}`;
}

/**
 * @param {Map<string, Set<string>>} map - type → categories
 * @returns {Object<string, string[]>} The record as stored
 */
function toRecord(map) {
    return Object.fromEntries([...map].map(([type, set]) => [type, [...set]]));
}

/**
 * @param {Object} held - The stored record
 * @param {Map<string, boolean>} edits - `type|category` → ticked
 * @returns {Object} The record with the ticks folded in
 */
function foldTicks(held, edits) {
    const next = { ...held };
    for (const [tick, checked] of edits) {
        const [type, hrid] = tick.split('|');
        const set = new Set(Array.isArray(next[type]) ? next[type] : []);
        if (checked) set.add(hrid);
        else set.delete(hrid);
        next[type] = [...set];
    }
    return next;
}

const DEFAULT_PROTECTION = {
    coinify: [],
    decompose: [],
    transmute: [],
    unrefine: [],
};

class AlchemyActionProtection {
    constructor() {
        this.isInitialized = false;
        this.protectedMap = new Map();
        this.enhancedOnlyMap = new Map(); // type → categories guarded only when enhanced
        this._enhancedOnlyReads = 0; // Only the newest read of those is applied
        this.unregisterHandlers = [];
        this._panelCleanup = null; // Releases observers/listeners bound to the current alchemy panel
        this.confirmTimer = null;
        this.lockdownTimer = null;
        this._pendingConfirmation = null;
        this._warningNote = null; // Another check's words for this guard's warning, see setWarningNote
        this._updatingGold = false;
        this._inventoryTotals = null; // Coin balance and per-item counts, rebuilt on items_updated
        this._listUnreadable = false; // The stored list could not be read, so nothing may be written over it
        // Ticks whose save has not landed yet, per character's list key: `type|category` -> checked
        this._owedTicks = createOwedScopes();
    }

    async initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('alchemy_actionProtection')) return;

        this.isInitialized = true;

        // Whose list this is, fixed before the read. Boot's `initializeFeatures()`
        // is not on the switch chain, so a switch landing inside the read
        // resumes here with another character current — and the `else` branch
        // *writes*. Seeding the empty default under the arriving character's key
        // would wipe the categories they had protected, and the double-confirm
        // that stands between a click and a decomposed item would simply stop
        // firing, with nothing in the popup to say why.
        const owner = currentOwner();
        // Switching the feature off, or off and on, during the read must not leave this start's listeners behind
        const ticket = captureOwner(this);
        // `tryGet`, not `getJSON`: a read the database could not answer comes back from `getJSON` as the same
        // null a never-saved list does, and the branch below would then write the empty default over the
        // categories the player had protected. Unreadable is told apart from absent
        const key = getStorageKey(owner);
        const read = await storage.tryGet(key, 'settings');
        if (!stillOurs(ticket) || currentOwner() !== owner) return;

        const saved = read?.found ? storage.parseJSON(read.value, key, null) : null;
        if (saved) {
            for (const [type, categories] of Object.entries(saved)) {
                this.protectedMap.set(type, new Set(categories));
            }
            this._applyOwedTicks(key);
        } else {
            for (const [type, categories] of Object.entries(DEFAULT_PROTECTION)) {
                this.protectedMap.set(type, new Set(categories));
            }
            this._applyOwedTicks(key);
            if (read) {
                // Not awaited: a debounced write resolves seconds later, and the guard below and every feature
                // after this one would wait behind it
                this._saveProtection(owner).catch((error) => {
                    console.error('[AlchemyActionProtection] Saving the default categories failed:', error);
                });
            } else {
                // Nothing is written while the stored list cannot be read: neither the seed above nor a
                // checkbox pressed later may replace categories that are still on disk. Each later save reads
                // them again and joins them (`_saveProtection`)
                this._listUnreadable = true;
                console.warn(
                    '[AlchemyActionProtection] Could not read the protected categories; keeping them on disk.'
                );
            }
        }

        this._setupClickInterceptor();
        this._setupShieldButton();
        // Another tab may have changed the choice while this one was away, and a press cannot wait for a read
        const reload = () => {
            if (!document.hidden) this._reloadEnhancedOnly();
        };
        document.addEventListener('visibilitychange', reload);
        window.addEventListener('focus', reload);
        this.unregisterHandlers.push(() => {
            document.removeEventListener('visibilitychange', reload);
            window.removeEventListener('focus', reload);
        });
        // After the guard is up: until this is read every level is guarded, so a slow or failed read costs a warning
        await this._loadEnhancedOnly(owner);
    }

    /**
     * Read the enhanced-only choices. Absent or unreadable leaves none, and nothing is written.
     * @param {string} owner - Whose choices were asked for
     * @private
     */
    async _loadEnhancedOnly(owner) {
        const key = getEnhancedOnlyKey(owner);
        const reading = ++this._enhancedOnlyReads;
        const read = await storage.tryGet(key, 'settings');
        if (!read || reading !== this._enhancedOnlyReads || currentOwner() !== owner || !this.isInitialized) return;
        const saved = read.found ? storage.parseJSON(read.value, key, null) : null;
        for (const [type, categories] of Object.entries(saved || {})) {
            if (Array.isArray(categories)) this.enhancedOnlyMap.set(type, new Set(categories));
        }
        this._applyOwedTicks(key, this.enhancedOnlyMap);
        this._repaintEnhancedOnly();
    }

    /** Read the choices again, guarding every level until they are read: a failed read leaves it so */
    async _reloadEnhancedOnly() {
        if (!this.isInitialized) return;
        this.enhancedOnlyMap.clear();
        this._repaintEnhancedOnly();
        try {
            await this._loadEnhancedOnly(currentOwner());
        } catch (error) {
            console.error('[AlchemyActionProtection] Reading the enhanced-only choices again failed:', error);
        }
    }

    /** Make an open popup's sub-boxes show what is being enforced */
    _repaintEnhancedOnly() {
        for (const box of document.querySelectorAll('#mwi-alchemy-protection-popup input[data-enhanced-only]')) {
            const [type, hrid] = box.dataset.enhancedOnly.split('|');
            box.checked = !!this.enhancedOnlyMap.get(type)?.has(hrid);
        }
    }

    _setupClickInterceptor() {
        const handler = (e) => {
            if (!config.getSetting('alchemy_actionProtection')) return;

            const btn = e.target.closest('button');
            if (!btn) return;

            const press = this._protectedPress(btn);
            if (!press) {
                if (this._pendingConfirmation?.panel === btn.closest('[class*="SkillActionDetail_alchemyComponent"]')) {
                    this._clearConfirmation();
                }
                return;
            }
            const { alchemyPanel, categoryHrid, signature } = press;
            let pending = this._pendingConfirmation;
            if (pending && (pending.panel !== alchemyPanel || pending.signature !== signature)) {
                this._clearConfirmation();
                pending = null;
            }

            // Consent belongs to this character, operation, item and level,
            // not to a panel React can reuse for a different selection.
            if (pending?.confirmed) {
                this._clearConfirmation();
                return;
            }

            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            if (pending) return;

            pending = { panel: alchemyPanel, signature, confirmed: false };
            this._pendingConfirmation = pending;
            alchemyPanel.dataset.mwiAlchemyLocked = '1';
            alchemyPanel.dataset.mwiAlchemyConfirmed = '';
            const categoryName = this._getCategoryDisplayName(categoryHrid);
            this._showWarning(
                alchemyPanel,
                `Protected category (${categoryName})! Unlocks in 3s...`,
                this._noteFor(btn)
            );

            this.lockdownTimer = setTimeout(() => {
                if (this._pendingConfirmation !== pending) return;
                if (
                    !config.getSetting('alchemy_actionProtection') ||
                    !alchemyPanel.isConnected ||
                    this._protectedPress(btn)?.signature !== signature
                ) {
                    this._clearConfirmation();
                    return;
                }
                pending.confirmed = true;
                alchemyPanel.dataset.mwiAlchemyLocked = '';
                alchemyPanel.dataset.mwiAlchemyConfirmed = '1';
                this._showWarning(alchemyPanel, 'Click again to confirm.', this._noteFor(btn));
                this.confirmTimer = setTimeout(() => {
                    if (this._pendingConfirmation === pending) this._clearConfirmation();
                }, CONFIRM_WINDOW_MS);
            }, LOCKDOWN_MS);
        };

        document.addEventListener('click', handler, true);
        this.unregisterHandlers.push(() => document.removeEventListener('click', handler, true));
        const unsubscribe = config.onSettingChange?.('alchemy_actionProtection', (enabled) => {
            if (!enabled) this._clearConfirmation();
        });
        if (typeof unsubscribe === 'function') this.unregisterHandlers.push(unsubscribe);
    }

    /** Retire the held press and both timers, including flags on a reused panel. */
    _clearConfirmation() {
        const pending = this._pendingConfirmation;
        this._pendingConfirmation = null;
        if (this.lockdownTimer) clearTimeout(this.lockdownTimer);
        if (this.confirmTimer) clearTimeout(this.confirmTimer);
        this.lockdownTimer = null;
        this.confirmTimer = null;
        if (pending) {
            pending.panel.dataset.mwiAlchemyLocked = '';
            pending.panel.dataset.mwiAlchemyConfirmed = '';
            this._clearWarning(pending.panel);
        }
    }

    /**
     * Whether a press of this button falls under a protected category.
     * @param {Element} btn - The button pressed
     * @returns {{alchemyPanel: Element, categoryHrid: string, signature: string}|null} The panel and category, or null when this
     *   guard has nothing to say about the press
     */
    _protectedPress(btn) {
        if (!btn.closest('[class*="SkillActionDetail_buttonsContainer"]')) return null;

        const alchemyPanel = btn.closest('[class*="SkillActionDetail_alchemyComponent"]');
        if (!alchemyPanel) return null;

        const alchemyType = this._getAlchemyType();
        if (!alchemyType) return null;

        const protectedCategories = this.protectedMap.get(alchemyType);
        if (!protectedCategories || protectedCategories.size === 0) return null;

        const itemHrid = this._getSelectedItemHrid(alchemyPanel);
        if (!itemHrid) return null;

        const itemDetails = dataManager.getItemDetails(itemHrid);
        if (!itemDetails) return null;

        const categoryHrid = itemDetails.categoryHrid;
        if (!protectedCategories.has(categoryHrid)) return null;

        if (this.enhancedOnlyMap.get(alchemyType)?.has(categoryHrid) && this._isPlainCopy(alchemyPanel, itemHrid)) {
            return null;
        }

        const signature = JSON.stringify([
            currentOwner(),
            alchemyType,
            itemHrid,
            this._getSelectedEnhancementLevel(alchemyPanel),
        ]);
        return { alchemyPanel, categoryHrid, signature };
    }

    /**
     * The protected category a press of this button runs into, for another guard on the same button to stand
     * aside for. Answers whichever state the double-confirm is in, armed or not, and null when this feature is
     * off or has not loaded the player's list.
     * @param {Element} btn - The button pressed
     * @returns {string|null} The category hrid, or null
     */
    protectedCategoryFor(btn) {
        if (!config.getSetting('alchemy_actionProtection')) return null;
        return this._protectedPress(btn)?.categoryHrid ?? null;
    }

    /**
     * Let a check that stands aside for this guard still say something in its warning. Kept across `disable()`: it is
     * the other check's to take back.
     * @param {((btn: Element) => string)|null} note - Text for a press of this button, '' for none; null to remove
     */
    setWarningNote(note) {
        this._warningNote = note;
    }

    /**
     * @param {Element} btn - The button pressed
     * @returns {string} The other check's words; '' when it has none or fails, since the guard itself must hold
     */
    _noteFor(btn) {
        try {
            return this._warningNote?.(btn) || '';
        } catch (error) {
            console.error('[AlchemyActionProtection] Could not read the note for the warning:', error);
            return '';
        }
    }

    _setupShieldButton() {
        const unregister = domObserver.onClass(
            'AlchemyActionProtection-Shield',
            'SkillActionDetail_primaryItemSelectorContainer',
            (itemSelectorContainer) => {
                this._injectShieldButton(itemSelectorContainer);
            }
        );
        this.unregisterHandlers.push(unregister);

        // @run-at document-start: an alchemy panel open before the shared observer attaches to
        // document.body is invisible to the class watcher, so the catch-up scan waits for the
        // observer's actual-ready signal (immediate if it is already attached).
        this.unregisterHandlers.push(
            domObserver.onReady('AlchemyActionProtection-ShieldCatchUp', () => {
                const existing = document.querySelector('[class*="SkillActionDetail_primaryItemSelectorContainer"]');
                if (existing) {
                    this._injectShieldButton(existing);
                }
            })
        );
    }

    _injectShieldButton(itemSelectorContainer) {
        const alchemyComponent = itemSelectorContainer.closest('[class*="SkillActionDetail_alchemyComponent"]');
        if (!alchemyComponent) return;

        const parent = itemSelectorContainer.parentElement;
        if (!parent || alchemyComponent.querySelector('.mwi-alchemy-protection-btn')) return;

        // Release observers/listeners bound to the previous panel instance so they
        // don't accumulate across panel remounts
        this._teardownPanel();
        const panelCleanups = [];

        // Flex row container for shield + pin
        const iconRow = document.createElement('div');
        iconRow.className = 'mwi-alchemy-icon-row';
        iconRow.style.cssText = 'display:flex; gap:6px; justify-content:center; margin-bottom:2px;';

        const btn = document.createElement('div');
        btn.className = 'mwi-alchemy-protection-btn';
        btn.textContent = '\u{1F6E1}\u{FE0F}';
        btn.style.cssText = 'cursor:pointer; font-size:16px; opacity:0.7; transition:opacity 0.1s; text-align:center;';
        btn.addEventListener('mouseenter', () => {
            btn.style.opacity = '1';
        });
        btn.addEventListener('mouseleave', () => {
            btn.style.opacity = '0.7';
        });
        btn.addEventListener('click', () => this.openConfigPopup());

        // Pin icon.
        //
        // The class must not be `mwi-alchemy-pin`. That name belongs to the pin
        // buttons alchemy-item-pins puts on the tiles inside the item picker,
        // and its stylesheet — which is global, in document.head — describes a
        // 15px badge absolutely positioned at `top: 0; right: 0` of whatever is
        // positioned above it, painted rgba(10, 14, 22, 0.75) and normally held
        // at `opacity: 0`. Sharing the name handed this icon all of that: on a
        // mouse it disappeared, and on a touchscreen — where that stylesheet
        // flips the opacity back to 1 and the size to 32px — it became a black
        // square floating over the catalyst slot beside it. alchemy-item-pins'
        // disable() also removes every `.mwi-alchemy-pin` on the page, which
        // took this icon with it.
        const pinIcon = document.createElement('div');
        pinIcon.className = 'mwi-alchemy-action-pin';
        pinIcon.innerHTML = '\u{1F4CC}';
        pinIcon.style.cssText =
            'position:static; cursor:pointer; font-size:16px; transition:all 0.2s; text-align:center; filter: grayscale(100%) brightness(0.7); display:none;';
        pinIcon.title = 'Pin this action';

        const updatePinIcon = () => {
            const alchemyType = this._getAlchemyType();
            const itemHrid = this._getSelectedItemHrid();
            if (!alchemyType || !itemHrid) {
                pinIcon.style.display = 'none';
                return;
            }
            pinIcon.style.display = 'block';
            const compositeKey = `/actions/alchemy/${alchemyType}|${itemHrid}`;
            const isPinned = (actionPanelSort() || bundledActionPanelSort).isPinned(compositeKey);
            if (isPinned) {
                pinIcon.style.filter = 'grayscale(0%) brightness(1.2) drop-shadow(0 0 3px rgba(255, 100, 0, 0.8))';
                pinIcon.style.transform = 'scale(1.1)';
                pinIcon.title = 'Unpin this action';
            } else {
                pinIcon.style.filter = 'grayscale(100%) brightness(0.7)';
                pinIcon.style.transform = 'scale(1)';
                pinIcon.title = 'Pin this action';
            }
        };

        pinIcon.addEventListener('mouseenter', () => {
            const alchemyType = this._getAlchemyType();
            const itemHrid = this._getSelectedItemHrid();
            if (alchemyType && itemHrid) {
                const compositeKey = `/actions/alchemy/${alchemyType}|${itemHrid}`;
                if (!(actionPanelSort() || bundledActionPanelSort).isPinned(compositeKey)) {
                    pinIcon.style.filter = 'grayscale(50%) brightness(1)';
                }
            }
        });
        pinIcon.addEventListener('mouseleave', updatePinIcon);
        pinIcon.addEventListener('click', async () => {
            const alchemyType = this._getAlchemyType();
            const itemHrid = this._getSelectedItemHrid();
            if (!alchemyType || !itemHrid) return;
            const compositeKey = `/actions/alchemy/${alchemyType}|${itemHrid}`;
            await (actionPanelSort() || bundledActionPanelSort).togglePin(compositeKey);
            updatePinIcon();
        });

        iconRow.appendChild(btn);
        iconRow.appendChild(pinIcon);
        parent.insertBefore(iconRow, itemSelectorContainer);

        const tabContainer = document.querySelector('[class*="AlchemyPanel_tabsComponentContainer"]');
        const updateVisibility = () => {
            const type = this._getAlchemyType();
            iconRow.style.display = type ? 'flex' : 'none';
            updatePinIcon();
        };

        updateVisibility();

        if (tabContainer) {
            const observer = new MutationObserver(updateVisibility);
            observer.observe(tabContainer, { attributes: true, subtree: true, attributeFilter: ['aria-selected'] });
            panelCleanups.push(() => observer.disconnect());
        }

        // Watch item selection changes to update pin state and gold summary.
        // Debounced: React rebuilds the panel in bursts of many mutations, and
        // each pass re-reads the tab, the selected item and the inventory.
        let updateAllTimer = null;
        const updateAll = () => {
            if (updateAllTimer) clearTimeout(updateAllTimer);
            updateAllTimer = setTimeout(() => {
                updateAllTimer = null;
                updatePinIcon();
                this._updateGoldSummary(alchemyComponent);
            }, 50);
        };
        const itemObserver = new MutationObserver(updateAll);
        itemObserver.observe(alchemyComponent, { childList: true, subtree: true });
        panelCleanups.push(() => {
            itemObserver.disconnect();
            if (updateAllTimer) {
                clearTimeout(updateAllTimer);
                updateAllTimer = null;
            }
        });

        // Watch action count input changes for gold summary
        const onInputChange = (e) => {
            if (e.target.closest('[class*="maxActionCountInput"]')) {
                this._updateGoldSummary(alchemyComponent);
            }
        };
        alchemyComponent.addEventListener('input', onInputChange);
        panelCleanups.push(() => alchemyComponent.removeEventListener('input', onInputChange));

        // Also update gold summary on tab changes
        if (tabContainer) {
            const tabGoldObserver = new MutationObserver(() => this._updateGoldSummary(alchemyComponent));
            tabGoldObserver.observe(tabContainer, {
                attributes: true,
                subtree: true,
                attributeFilter: ['aria-selected'],
            });
            panelCleanups.push(() => tabGoldObserver.disconnect());
        }

        // Update gold summary on inventory changes. The coin and item totals
        // are tallied once per inventory update, not once per panel mutation.
        const onItemsUpdated = () => {
            this._inventoryTotals = null;
            this._updateGoldSummary(alchemyComponent);
        };
        dataManager.on('items_updated', onItemsUpdated);
        panelCleanups.push(() => {
            dataManager.off('items_updated', onItemsUpdated);
            this._inventoryTotals = null;
        });

        this._panelCleanup = () => {
            for (const fn of panelCleanups) fn();
        };

        // Initial update
        this._updateGoldSummary(alchemyComponent);
    }

    /**
     * Invoke and clear the current panel's cleanup function
     */
    _teardownPanel() {
        this._clearConfirmation();
        if (this._panelCleanup) {
            this._panelCleanup();
            this._panelCleanup = null;
        }
    }

    _getAlchemyType() {
        const tabContainer = document.querySelector('[class*="AlchemyPanel_tabsComponentContainer"]');
        const selectedTab = tabContainer?.querySelector('[role="tab"][aria-selected="true"]');
        const tabText = selectedTab?.textContent?.trim()?.toLowerCase() || '';

        // Checked first: an unrefine returns a refined item to its base, and that is worth guarding too
        if (tabText.includes('unrefine')) return 'unrefine';
        if (tabText.includes('transmute')) return 'transmute';
        if (tabText.includes('decompose')) return 'decompose';
        if (tabText.includes('coinify')) return 'coinify';
        // A translated client has no English label to match; the selected tab's position says which it is
        return readAlchemyTabType();
    }

    _getSelectedItemHrid(root = document) {
        const reqContainer = root.querySelector(
            '[class*="SkillActionDetail_itemRequirements"] [class*="Item_itemContainer"]'
        );
        return itemHridFromIcon(reqContainer);
    }

    /**
     * The enhancement level of the item the panel is set to work on (0 with no badge).
     * @param {ParentNode} [root=document] - The panel being read
     * @returns {number}
     */
    _getSelectedEnhancementLevel(root = document) {
        const container = root.querySelector(
            '[class*="SkillActionDetail_itemRequirements"] [class*="Item_itemContainer"]'
        );
        const text = container?.querySelector('[class*="Item_enhancementLevel"]')?.textContent || '';
        const match = text.match(/\+(\d+)/);
        return match ? parseInt(match[1], 10) : 0;
    }

    /**
     * Whether the panel is positively set to an unenhanced copy. A level that cannot be read is not: the tile must
     * show no level (the game badges none on +0), and the bag must hold a +0 copy to be working on.
     * @param {ParentNode} alchemyPanel - The panel pressed
     * @param {string} itemHrid - The item it is set to
     * @returns {boolean}
     * @private
     */
    _isPlainCopy(alchemyPanel, itemHrid) {
        const tile = alchemyPanel.querySelector(
            '[class*="SkillActionDetail_itemRequirements"] [class*="Item_itemContainer"]'
        );
        if (!tile || /\+\s*[1-9]/.test(tile.textContent)) return false;
        const badge = tile.querySelector('[class*="Item_enhancementLevel"]')?.textContent.trim();
        if (badge && badge !== '+0') return false;
        return (dataManager.getInventory() || []).some(
            (item) =>
                item.itemHrid === itemHrid &&
                item.itemLocationHrid === '/item_locations/inventory' &&
                !Number(item.enhancementLevel) &&
                item.count > 0
        );
    }

    /**
     * Inventory-location counts by stack (`hrid|enhancementLevel`), plus the coin balance, tallied
     * once and kept until the next `items_updated`. A stack is one level of one item: the panel's
     * action consumes the selected level only, so the other levels held are not its stock.
     * @returns {{counts: Map<string, number>, coins: number}}
     */
    _getInventoryTotals() {
        if (this._inventoryTotals) return this._inventoryTotals;
        const counts = new Map();
        let coins = 0;
        const inventory = dataManager.getInventory();
        if (inventory) {
            for (const item of inventory) {
                if (item.itemLocationHrid !== '/item_locations/inventory') continue;
                const count = item.count || 0;
                if (item.itemHrid === '/items/coin') coins += count;
                const stackKey = `${item.itemHrid}|${Number(item.enhancementLevel) || 0}`;
                counts.set(stackKey, (counts.get(stackKey) || 0) + count);
            }
        }
        this._inventoryTotals = { counts, coins };
        return this._inventoryTotals;
    }

    _updateGoldSummary(alchemyComponent) {
        if (this._updatingGold) return;
        this._updatingGold = true;

        try {
            this._doUpdateGoldSummary(alchemyComponent);
        } finally {
            this._updatingGold = false;
        }
    }

    _doUpdateGoldSummary(alchemyComponent) {
        let summaryDiv = alchemyComponent.querySelector('.mwi-alchemy-gold-summary');

        const alchemyType = this._getAlchemyType();
        if (!alchemyType || alchemyType === 'coinify') {
            if (summaryDiv) summaryDiv.style.display = 'none';
            return;
        }

        const itemHrid = this._getSelectedItemHrid();
        if (!itemHrid) {
            if (summaryDiv) summaryDiv.style.display = 'none';
            return;
        }

        const actionHrid = `/actions/alchemy/${alchemyType}`;
        const itemDetails = dataManager.getItemDetails(itemHrid);
        if (!itemDetails) {
            if (summaryDiv) summaryDiv.style.display = 'none';
            return;
        }
        const bulkMultiplier = itemDetails.alchemyDetail?.bulkMultiplier || 1;

        const coinCost = getAlchemyCoinCost(itemDetails, alchemyType);

        const totals = this._getInventoryTotals();
        const enhancementLevel = this._getSelectedEnhancementLevel();
        const itemCount = totals.counts.get(`${itemHrid}|${enhancementLevel}`) || 0;
        const goldBalance = totals.coins;

        const actions = dataManager.getCurrentActions();
        // The queue is insertion order, not execution order — a repeating action
        // requeued to the front carries a HIGHER ordinal, so `.find` can return an
        // action queued behind the one actually running. `runningAction` picks the
        // lowest-ordinal unfinished match instead.
        // The hash names the item and its level exactly: a substring test would take '/items/cheese' for
        // '/items/cheese_boots', and a +0 stack for a +5 one
        const activeAction = runningAction(actions, (a) => {
            if (a.actionHrid !== actionHrid) return false;
            const queued = parseItemHash(a.primaryItemHash);
            return queued.itemHrid === itemHrid && queued.level === enhancementLevel;
        });

        let totalActions;
        let label = 'all';

        const countInput = alchemyComponent.querySelector('[class*="maxActionCountInput"] input');
        const inputValue = countInput ? parseInt(countInput.value, 10) : NaN;

        // Floor, not ceil: a bulk action consumes bulkMultiplier items per
        // attempt, so a stack that isn't an exact multiple has a leftover
        // remainder that cannot fund one more action. Rounding up overstated
        // how many actions the item stock could sustain.
        const maxFromItems = Math.floor(itemCount / bulkMultiplier);

        if (!isNaN(inputValue) && inputValue > 0) {
            totalActions = Math.min(inputValue, maxFromItems);
            label = formatLargeNumber(totalActions);
        } else if (activeAction?.hasMaxCount) {
            totalActions = Math.min(activeAction.maxCount - (activeAction.currentCount || 0), maxFromItems);
            label = formatLargeNumber(totalActions);
        } else {
            totalActions = maxFromItems;
        }

        const goldNeeded = totalActions * coinCost;
        const hasEnough = goldBalance >= goldNeeded;

        if (!summaryDiv) {
            summaryDiv = document.createElement('div');
            summaryDiv.className = 'mwi-alchemy-gold-summary';
            summaryDiv.style.cssText = 'font-size: 12px; padding: 4px 8px; margin-top: 4px; text-align: center;';
            const costsSection = alchemyComponent.querySelector('[class*="SkillActionDetail_alchemyCosts"]');
            if (costsSection) {
                costsSection.insertAdjacentElement('afterend', summaryDiv);
            } else {
                alchemyComponent.appendChild(summaryDiv);
            }
        }

        const color = hasEnough ? '#4caf50' : '#ff6b6b';
        const text = `Gold for ${label}: ${formatLargeNumber(goldNeeded)} / ${formatLargeNumber(goldBalance)}`;
        if (summaryDiv.textContent === text && summaryDiv.style.display === 'block') return;
        summaryDiv.style.display = 'block';
        summaryDiv.style.color = color;
        summaryDiv.textContent = text;
    }

    _getCategoryDisplayName(categoryHrid) {
        const name = categoryHrid.replace('/item_categories/', '').replace(/_/g, ' ');
        return name.charAt(0).toUpperCase() + name.slice(1);
    }

    _showWarning(container, message, note = '') {
        this._clearWarning(container);

        const warning = document.createElement('div');
        warning.className = 'mwi-alchemy-protection-warning';
        warning.style.cssText = `
            text-align: center;
            font-size: 12px;
            font-weight: 700;
            color: #ff6b6b;
            background: rgba(0, 0, 0, 0.85);
            padding: 6px 12px;
            border-radius: 4px;
            margin-top: 6px;
        `;
        warning.textContent = message;
        if (note) {
            const noteLine = document.createElement('div');
            noteLine.className = 'mwi-alchemy-protection-note';
            noteLine.style.marginTop = '4px';
            noteLine.textContent = note;
            warning.appendChild(noteLine);
        }

        const actionBtn = container.querySelector('button.Button_success__6d6kU');
        if (actionBtn) {
            actionBtn.parentElement.insertAdjacentElement('afterend', warning);
        } else {
            container.appendChild(warning);
        }
    }

    _clearWarning(container) {
        const existing = container.querySelector('.mwi-alchemy-protection-warning');
        if (existing) existing.remove();
    }

    /**
     * Remove the config popup and its invisible backdrop together
     */
    _closeConfigPopup() {
        document.getElementById('mwi-alchemy-protection-popup')?.remove();
        document.getElementById('mwi-alchemy-protection-backdrop')?.remove();
    }

    async openConfigPopup() {
        const existing = document.getElementById('mwi-alchemy-protection-popup');
        if (existing) {
            this._closeConfigPopup();
            return;
        }

        const popup = document.createElement('div');
        popup.id = 'mwi-alchemy-protection-popup';
        popup.style.cssText = `
            position: fixed;
            top: 50%;
            left: 50%;
            transform: translate(-50%, -50%);
            background: ${GAME_FRAME.background};
            border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius};
            box-shadow: ${GAME_FRAME.boxShadow};
            padding: 20px;
            z-index: ${PANEL_Z_CAP + 2};
            min-width: 340px;
            max-width: 500px;
            max-height: 90vh;
            overflow-y: auto;
            color: ${GAME_COLORS.text};
            font-size: 13px;
        `;

        const header = document.createElement('div');
        header.style.cssText = 'display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;';
        header.innerHTML = `<h3 style="margin:0; font-size:16px; color:${GAME_COLORS.text};">Alchemy Action Protection</h3>`;

        const closeBtn = document.createElement('button');
        closeBtn.textContent = '\u2715';
        styleGameButton(closeBtn, 'icon', true);
        closeBtn.addEventListener('click', () => this._closeConfigPopup());
        header.appendChild(closeBtn);
        popup.appendChild(header);

        const desc = document.createElement('p');
        desc.style.cssText = `color:${GAME_COLORS.textDim}; margin:0 0 10px 0; font-size:12px;`;
        desc.textContent =
            'Select which item categories to protect from each alchemy action. Protected items require a 3-second confirmation before the action proceeds.';
        popup.appendChild(desc);

        const alchemyTypes = ['coinify', 'decompose', 'transmute', 'unrefine'];
        const categories = this._getAlchemizableCategories();

        for (const type of alchemyTypes) {
            const typeCats = categories[type];
            if (!typeCats || typeCats.length === 0) continue;

            const section = document.createElement('div');
            section.style.cssText = 'margin-bottom: 10px;';

            const typeHeader = document.createElement('div');
            typeHeader.style.cssText = `font-weight:bold; margin-bottom:6px; text-transform:capitalize; color:${GAME_COLORS.text};`;
            typeHeader.textContent = type;
            section.appendChild(typeHeader);

            const protectedSet = this.protectedMap.get(type) || new Set();

            for (const cat of typeCats) {
                const row = document.createElement('label');
                row.style.cssText = 'display:flex; align-items:center; gap:8px; padding:2px 0; cursor:pointer;';

                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox';
                checkbox.checked = protectedSet.has(cat.hrid);
                checkbox.dataset.alchemyType = type;
                checkbox.dataset.categoryHrid = cat.hrid;
                checkbox.style.cssText = 'cursor:pointer;';
                let enhancedOnly = null;
                checkbox.addEventListener('change', async () => {
                    // A category ticked or unticked starts guarding every level: an old choice must not come back
                    if (enhancedOnly) {
                        enhancedOnly.checked = false;
                        enhancedOnly.disabled = !checkbox.checked;
                    }
                    // Sent even when this tab knows of no choice: another tab may have saved one since it loaded
                    const clearing = cat.enhanceable ? this._setEnhancedOnly(type, cat.hrid, false) : null;
                    // Looked up at each press: a save that recovers an unread list changes it under an open popup
                    const current = this.protectedMap.get(type) || new Set();
                    if (checkbox.checked) {
                        current.add(cat.hrid);
                    } else {
                        current.delete(cat.hrid);
                    }
                    this.protectedMap.set(type, current);
                    await Promise.all([
                        clearing,
                        this._saveProtection(undefined, { type, hrid: cat.hrid, checked: checkbox.checked }),
                    ]);
                });

                const label = document.createElement('span');
                label.textContent = `${cat.name} (${cat.count} items)`;

                row.appendChild(checkbox);
                row.appendChild(label);
                section.appendChild(row);

                if (cat.enhanceable) {
                    const subRow = document.createElement('label');
                    subRow.style.cssText = `display:flex; align-items:center; gap:8px; padding:0 0 4px 24px;
                        cursor:pointer; color:${GAME_COLORS.textDim}; font-size:12px;`;
                    enhancedOnly = document.createElement('input');
                    enhancedOnly.type = 'checkbox';
                    enhancedOnly.checked = !!this.enhancedOnlyMap.get(type)?.has(cat.hrid);
                    enhancedOnly.disabled = !checkbox.checked;
                    enhancedOnly.dataset.enhancedOnly = `${type}|${cat.hrid}`;
                    enhancedOnly.addEventListener('change', (event) =>
                        this._setEnhancedOnly(type, cat.hrid, event.target.checked)
                    );
                    const subLabel = document.createElement('span');
                    subLabel.textContent = 'Only enhanced copies (+1 and up)';
                    subRow.append(enhancedOnly, subLabel);
                    section.appendChild(subRow);
                }
            }

            popup.appendChild(section);
        }

        // Click outside to close
        const backdrop = document.createElement('div');
        backdrop.id = 'mwi-alchemy-protection-backdrop';
        backdrop.style.cssText = `position:fixed; top:0; left:0; right:0; bottom:0; z-index:${PANEL_Z_CAP + 1};`;
        backdrop.addEventListener('click', () => this._closeConfigPopup());

        document.body.appendChild(backdrop);
        markToolashaSurface(popup, 'popover');
        document.body.appendChild(popup);
    }

    _getAlchemizableCategories() {
        const gameData = dataManager.getInitClientData();
        if (!gameData?.itemDetailMap) return {};

        const result = { transmute: {}, decompose: {}, coinify: {}, unrefine: {} };

        for (const item of Object.values(gameData.itemDetailMap)) {
            if (!item.alchemyDetail || !item.categoryHrid) continue;

            const cat = item.categoryHrid;

            if (item.alchemyDetail.transmuteDropTable) {
                if (!result.transmute[cat]) result.transmute[cat] = 0;
                result.transmute[cat]++;
            }
            if (item.alchemyDetail.decomposeItems) {
                if (!result.decompose[cat]) result.decompose[cat] = 0;
                result.decompose[cat]++;
            }
            if (item.alchemyDetail.isCoinifiable) {
                if (!result.coinify[cat]) result.coinify[cat] = 0;
                result.coinify[cat]++;
            }
            if (item.alchemyDetail.unrefineDetail) {
                if (!result.unrefine[cat]) result.unrefine[cat] = 0;
                result.unrefine[cat]++;
            }
        }

        const enhanceable = new Set(
            Object.values(gameData.itemDetailMap)
                .filter((item) => item.enhancementCosts?.length)
                .map((item) => item.categoryHrid)
        );

        const format = (catMap) =>
            Object.entries(catMap)
                .map(([hrid, count]) => ({
                    hrid,
                    name: this._getCategoryDisplayName(hrid),
                    count,
                    enhanceable: enhanceable.has(hrid),
                }))
                .sort((a, b) => a.name.localeCompare(b.name));

        return {
            transmute: format(result.transmute),
            decompose: format(result.decompose),
            coinify: format(result.coinify),
            unrefine: format(result.unrefine),
        };
    }

    /**
     * Put the ticks made here that no write has landed back on a list just read, so a tick still queued or
     * refused when the feature was switched off (or the character left) is not undone by the list read back.
     * @param {string} key - The list's storage key
     * @param {Map<string, Set<string>>} [map] - The list read under that key
     * @private
     */
    _applyOwedTicks(key, map = this.protectedMap) {
        for (const [tick, checked] of this._owedTicks.for(key).entries()) {
            const [type, hrid] = tick.split('|');
            const set = map.get(type) || new Set();
            if (checked) set.add(hrid);
            else set.delete(hrid);
            map.set(type, set);
        }
    }

    /**
     * Keep one enhanced-only choice, folded into whatever is stored by the time the write lands.
     * @param {string} type - Alchemy type
     * @param {string} hrid - Category
     * @param {boolean} checked - Whether only enhanced copies are guarded
     * @returns {Promise<void>}
     * @private
     */
    async _setEnhancedOnly(type, hrid, checked) {
        const key = getEnhancedOnlyKey();
        const owed = this._owedTicks.for(key);
        owed.note(`${type}|${hrid}`, checked);
        this._applyOwedTicks(key, this.enhancedOnlyMap);
        const save = owed.take({
            shape: 'object',
            whole: toRecord(this.enhancedOnlyMap),
            apply: foldTicks,
        });
        await storage.setJSON(key, toRecord(this.enhancedOnlyMap), 'settings', false, {
            fold: save.fold,
            onLanded: save.onLanded,
            retry: true,
        });
    }

    /**
     * @param {string} [owner] - Whose list to file this under; defaults to
     *   whoever is logged in, which is right for every call made from a click
     * @returns {Promise<void>}
     */
    async _saveProtection(owner, change = null) {
        const key = getStorageKey(owner);
        const owed = this._owedTicks.for(key);
        if (change) owed.note(`${change.type}|${change.hrid}`, change.checked);
        if (this._listUnreadable) {
            // The list never loaded: read it again and join it, or write nothing while it still cannot be read
            const who = currentOwner();
            const read = await storage.tryGet(key, 'settings');
            if (!read || currentOwner() !== who || !this.isInitialized) return;
            if (this._listUnreadable) {
                const saved = read.found ? storage.parseJSON(read.value, key, null) : null;
                for (const [type, categories] of Object.entries(saved || {})) {
                    const current = this.protectedMap.get(type) || new Set();
                    for (const category of categories) current.add(category);
                    this.protectedMap.set(type, current);
                }
                // What was just read back may hold a category unticked here whose write has not landed
                this._applyOwedTicks(key);
                this._listUnreadable = false;
                // An open popup was drawn from the empty list: tick what came back
                for (const box of document.querySelectorAll(
                    '#mwi-alchemy-protection-popup input[data-category-hrid]'
                )) {
                    const { alchemyType, categoryHrid } = box.dataset;
                    box.checked = this.protectedMap.get(alchemyType)?.has(categoryHrid) ?? false;
                }
            }
        }
        const obj = toRecord(this.protectedMap);
        // A tick is folded into whatever the list holds by the time the write lands, inside the write's own
        // transaction: this tab's copy was read at start, and another tab (or a sync pull) may have ticked a
        // category since. Writing the whole copy would untick it, and the double-confirm would stop firing for it.
        // Nothing readable to fold into: this tab's whole list goes out, never its last tick alone
        const save = owed.take({ shape: 'object', whole: obj, apply: foldTicks });
        await storage.setJSON(key, obj, 'settings', false, {
            fold: save.fold,
            onLanded: save.onLanded,
            retry: true,
        });
    }

    disable() {
        noteTeardown(this);
        for (const unregister of this.unregisterHandlers) {
            unregister();
        }
        this.unregisterHandlers = [];
        this._teardownPanel();

        this.isInitialized = false;
        this._listUnreadable = false;
        this.protectedMap.clear();
        this.enhancedOnlyMap.clear();

        const warning = document.querySelector('.mwi-alchemy-protection-warning');
        if (warning) warning.remove();
        this._closeConfigPopup();
        const iconRow = document.querySelector('.mwi-alchemy-icon-row');
        if (iconRow) iconRow.remove();
        const goldSummary = document.querySelector('.mwi-alchemy-gold-summary');
        if (goldSummary) goldSummary.remove();
    }
}

const alchemyActionProtection = new AlchemyActionProtection();

export { alchemyActionProtection };

export default {
    name: 'Alchemy Action Protection',
    initialize: async () => {
        await alchemyActionProtection.initialize();
    },
    // On this record, not only the instance: this is what `Toolasha.Actions.alchemyActionProtection` publishes, and so
    // what the catalyst check in the actions bundle reaches
    protectedCategoryFor: (btn) => alchemyActionProtection.protectedCategoryFor(btn),
    setWarningNote: (note) => alchemyActionProtection.setWarningNote(note),
    cleanup: () => {
        alchemyActionProtection.disable();
    },
    disable: () => {
        try {
            alchemyActionProtection.disable();
        } catch (error) {
            console.error('[Alchemy Action Protection] Disable failed part-way:', error);
        } finally {
            alchemyActionProtection.isInitialized = false;
        }
    },
};
