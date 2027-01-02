/**
 * Ability Book Calculator
 * Shows number of books needed to reach target ability level
 * Appears in Item Dictionary when viewing ability books
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import { numberFormatter, formatKMB } from '../../utils/formatters.js';
import dom from '../../utils/dom.js';
import domObserver from '../../core/dom-observer.js';
import { navigateToMarketplace } from '../../utils/marketplace-tabs.js';
import { createAutofillManager } from '../../utils/marketplace-autofill.js';
import { booksToLevel } from '../../utils/ability-books.js';
import { heldBookCount } from '../../utils/ability-cost-calculator.js';
import { cannotBuy, ironCowBook } from '../../utils/ironcow-valuation.js';
import { maxLevel } from '../../utils/game-maximums.js';
import { testerShopEnabled, testerShopCoinCost } from '../../utils/tester-shop.js';
import { openTesterShopPage, setShopFilter } from '../../utils/tester-shop-nav.js';
import { createTransmuteSection, disposeTransmuteSections } from './book-transmute-section.js';
import { coveredByTransmuteCalculator, inferTransmuteTarget } from '../../utils/book-transmute.js';
import { getItemHridFromName, getItemHridFromIconHref, getIconHref } from '../../utils/game-lookups.js';

/** The Want box redraws this long after the typing stops */
const WANT_DEBOUNCE_MS = 250;

/**
 * AbilityBookCalculator class handles ability book calculations in Item Dictionary
 */
class AbilityBookCalculator {
    constructor() {
        this.unregisterObserver = null; // Unregister function from centralized observer
        this.isActive = false;
        this.isInitialized = false;
        this.autofillManager = createAutofillManager('AbilityBookCalculator');
        /** Each open dictionary's watcher: the game keeps the modal and swaps its item in place */
        this.panelWatchers = new Map();
        /** The transmuting section inside each injected calculator, disposed when the calculator goes */
        this.sectionsByCalculator = new WeakMap();
    }

    /**
     * Setup settings listeners for feature toggle and color changes
     */
    setupSettingListener() {
        config.onSettingChange('skillbook', (value) => {
            if (value) {
                this.initialize();
            } else {
                this.disable();
            }
        });

        config.onSettingChange('ironCow_enabled', () => {
            const display = cannotBuy() ? 'none' : '';
            document.querySelectorAll('[data-mwi-market-buy]').forEach((button) => {
                button.style.display = display;
            });
        });

        config.onSettingChange('color_accent', () => {
            if (this.isInitialized) {
                this.refresh();
            }
        });
    }

    /**
     * Initialize the ability book calculator
     */
    initialize() {
        // Guard FIRST (before feature check)
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('skillbook')) {
            return;
        }

        this.isInitialized = true;

        this.autofillManager.initialize();

        // Register with centralized observer to watch for Item Dictionary modal
        this.unregisterObserver = domObserver.onClass(
            'AbilityBookCalculator',
            'ItemDictionary_modalContent__WvEBY',
            (dictContent) => {
                this.handleItemDictionary(dictContent);
            }
        );

        this.isActive = true;
    }

    /**
     * Handle Item Dictionary modal
     * @param {Element} panel - Item Dictionary content element
     */
    async handleItemDictionary(panel) {
        try {
            this.watchPanel(panel);
            // A calculator for another item (the dictionary moved from one item to the next in the same modal) goes
            const existing = panel.querySelector('.tillLevel');
            if (existing) {
                if (existing.dataset.itemHrid === this.currentItemHrid(panel)) return;
                this.removeCalculator(existing);
            }

            // Extract ability HRID from modal title
            const abilityHrid = this.extractAbilityHrid(panel);
            if (!abilityHrid) {
                // Not an ability book: any other item some item transmutes into gets the transmuting calculator
                this.injectTransmuteCalculator(panel);
                return;
            }

            // Get ability book data
            const itemHrid = abilityHrid.replace('/abilities/', '/items/');
            const gameData = dataManager.getInitClientData();
            if (!gameData) return;

            const itemDetails = gameData.itemDetailMap[itemHrid];
            if (!itemDetails?.abilityBookDetail) {
                // Not an ability book (a title that merely contains an ability's name)
                this.injectTransmuteCalculator(panel);
                return;
            }

            const xpPerBook = itemDetails.abilityBookDetail.experienceGain;

            // Get current ability level and XP
            const abilityData = this.getCurrentAbilityData(abilityHrid);

            // Inject calculator UI
            this.injectCalculator(panel, abilityData, xpPerBook, itemHrid);
        } catch (error) {
            console.error('[AbilityBookCalculator] Error handling dictionary:', error);
        }
    }

    /**
     * The item the dictionary shows: the book for an ability book's title, otherwise the item by name or by what it
     * is transmuted from.
     * @param {Element} panel - Item Dictionary content element
     * @returns {string|null}
     */
    currentItemHrid(panel) {
        const abilityHrid = this.extractAbilityHrid(panel);
        if (abilityHrid) {
            const itemHrid = abilityHrid.replace('/abilities/', '/items/');
            if (dataManager.getInitClientData()?.itemDetailMap?.[itemHrid]?.abilityBookDetail) return itemHrid;
        }
        return this.extractItemHrid(panel);
    }

    /**
     * Watch an open dictionary for its item changing in place, and redo the calculator when it does. Changes inside
     * the calculator itself are ignored; the watcher ends when the dictionary closes or the feature is turned off.
     * @param {Element} panel - Item Dictionary content element
     * @returns {void}
     */
    watchPanel(panel) {
        // A closed dictionary sends no change to its own watcher: drop those here
        for (const [watched, observer] of this.panelWatchers) {
            if (!watched.isConnected) {
                observer.disconnect();
                this.panelWatchers.delete(watched);
            }
        }
        if (this.panelWatchers.has(panel) || typeof MutationObserver === 'undefined') return;
        let queued = false;
        const observer = new MutationObserver((mutations) => {
            if (!panel.isConnected) {
                observer.disconnect();
                this.panelWatchers.delete(panel);
                return;
            }
            const outside = mutations.some((m) => {
                const node = m.target.nodeType === 1 ? m.target : m.target.parentElement;
                return !node?.closest?.('.tillLevel');
            });
            if (!outside || queued) return;
            queued = true;
            queueMicrotask(() => {
                queued = false;
                if (this.panelWatchers.get(panel) === observer) this.handleItemDictionary(panel);
            });
        });
        observer.observe(panel, { childList: true, subtree: true, characterData: true });
        this.panelWatchers.set(panel, observer);
    }

    /**
     * Take an injected calculator out, with its transmuting section.
     * @param {Element} calculator - A `.tillLevel` element
     * @returns {void}
     */
    removeCalculator(calculator) {
        this.sectionsByCalculator.get(calculator)?.dispose();
        this.sectionsByCalculator.delete(calculator);
        calculator.remove();
    }

    /**
     * Extract ability HRID from modal title
     * @param {Element} panel - Item Dictionary content element
     * @returns {string|null} Ability HRID or null
     */
    extractAbilityHrid(panel) {
        const titleElement = panel.querySelector('h1.ItemDictionary_title__27cTd');
        if (!titleElement) return null;

        // Get the item name from title
        const itemName = titleElement.textContent.trim().toLowerCase().replaceAll(' ', '_').replaceAll("'", '');

        // Look up ability HRID from name
        const gameData = dataManager.getInitClientData();
        if (!gameData) return null;

        for (const abilityHrid of Object.keys(gameData.abilityDetailMap)) {
            if (abilityHrid.includes('/' + itemName)) {
                return abilityHrid;
            }
        }

        return null;
    }

    /**
     * Get current ability level and XP from character data
     * @param {string} abilityHrid - Ability HRID
     * @returns {Object} {level, xp}
     */
    getCurrentAbilityData(abilityHrid) {
        // Get character abilities from live character data (NOT static game data)
        const characterData = dataManager.characterData;
        if (!characterData?.characterAbilities) {
            return { level: 0, xp: 0 };
        }

        // characterAbilities is an ARRAY of ability objects
        const ability = characterData.characterAbilities.find((a) => a.abilityHrid === abilityHrid);
        if (ability) {
            return {
                level: ability.level || 0,
                xp: ability.experience || 0,
            };
        }

        return { level: 0, xp: 0 };
    }

    /**
     * Calculate books needed to reach target level
     * @param {number} currentLevel - Current ability level
     * @param {number} currentXp - Current ability XP
     * @param {number} targetLevel - Target ability level
     * @param {number} xpPerBook - XP gained per book
     * @param {number} [heldBooks] - Copies of the book already in the bag, taken off what is still to buy
     * @returns {number|null} Number of books to buy, or null when the target level
     *   is beyond what the game's experience table describes (past the level 200
     *   cap) — distinct from needing zero books, which means "already there"
     */
    calculateBooksNeeded(currentLevel, currentXp, targetLevel, xpPerBook, heldBooks = 0) {
        // The same arithmetic the Watchlist-era book panel uses, in one place:
        // two copies of "and one more book if the ability is unlearned" is two
        // places for it to go missing
        const table = dataManager.getInitClientData()?.levelExperienceTable;
        return booksToLevel({
            level: currentLevel,
            experience: currentXp,
            targetLevel,
            perBookExperience: xpPerBook,
            table,
            heldBooks,
        });
    }

    /**
     * Inject calculator UI into Item Dictionary modal
     * @param {Element} panel - Item Dictionary content element
     * @param {Object} abilityData - {level, xp}
     * @param {number} xpPerBook - XP per book
     * @param {string} itemHrid - Item HRID for market prices
     */
    async injectCalculator(panel, abilityData, xpPerBook, itemHrid) {
        // Check if already injected
        if (panel.querySelector('.tillLevel')) {
            return;
        }

        const { level: currentLevel, xp: currentXp } = abilityData;
        // 200 is the level cap: an ability already there has no "next level" to
        // buy towards, and the arithmetic below returns null for it (the
        // experience table has nothing past 200) rather than a books count
        const levelCap = maxLevel();
        const atMaxLevel = currentLevel >= levelCap;
        const targetLevel = currentLevel + 1;

        // Books in the bag are read, not bought: they come off the count and the cost
        const heldBooks = heldBookCount(itemHrid);
        const heldLine =
            heldBooks > 0
                ? `<br><span style="color: #999;">${numberFormatter(heldBooks)} held, already counted off</span>`
                : '';

        // Calculate initial books needed
        const booksNeeded = atMaxLevel
            ? null
            : this.calculateBooksNeeded(currentLevel, currentXp, targetLevel, xpPerBook, heldBooks);

        // Get market prices. An Iron Cow valuing items at Vendor or Best cannot buy on the market, so its
        // books are costed at that value, as the ability cost calculator (combat score, tooltip) costs them
        const ironCow = ironCowBook(itemHrid);
        const prices = ironCow ?? marketAPI.getPrice(itemHrid, 0);
        const marketAsk = prices?.ask || 0;
        const marketBid = prices?.bid || 0;

        // The Tester shop as a buy-side floor, the same shape `resolveItemPrice`
        // uses: the shop replaces a price only when it is strictly cheaper, and
        // only when there is no quote at all does it stand in for a missing one.
        // Both columns here are buy-side — the ask is buying now, the bid is
        // buying by waiting — so both take the floor. Taking it on the ask alone
        // would leave a bid above the shop price reading as the cheap way to buy
        // a book you can walk in and buy for less.
        const shopCost = testerShopEnabled() ? testerShopCoinCost(itemHrid) : 0;
        const floors = (price) => shopCost > 0 && (!(price > 0) || shopCost < price);
        const askFloored = floors(marketAsk);
        const bidFloored = floors(marketBid);
        const ask = askFloored ? shopCost : marketAsk;
        const bid = bidFloored ? shopCost : marketBid;
        // No offer near the usual price (the game's ranges are off): the figure is that price, not a quote
        const askHeld = !askFloored && prices?.askEstimated === true;
        const bidHeld = !bidFloored && prices?.bidEstimated === true;
        // Where the buy button goes. Sold in the shop and priced against it is
        // the whole condition: `shopCost` is already 0 when the setting is off
        const useTesterShop = shopCost > 0;
        const itemName = dataManager.getItemDetails?.(itemHrid)?.name || '';

        /**
         * The cost line for a book count, naming which price each figure is —
         * a shop-floored figure is not a market quote and must not read as one.
         * @param {number} books - Books needed
         * @returns {string}
         */
        const costLine = (books) => {
            if (!Number.isFinite(books)) return 'Cost: unavailable';
            if (!(ask > 0) && !(bid > 0)) return 'Cost: no market quote';

            const askText = ask > 0 ? `${askHeld ? '~' : ''}${formatKMB(Math.ceil(books * ask))}` : 'no quote';
            const bidText = bid > 0 ? `${bidHeld ? '~' : ''}${formatKMB(Math.ceil(books * bid))}` : 'no quote';
            if (askFloored && bidFloored) return `Cost: ${askText} (Tester shop)`;
            // One value on both sides, named for what it is: not an order-book quote
            if (ironCow) return `Cost: ${askText} (Iron Cow ${ironCow.source} value)`;
            const askLabel = askFloored ? 'shop' : askHeld ? 'estimate' : ask > 0 ? 'ask' : 'no ask';
            const bidLabel = bidFloored ? 'shop' : bidHeld ? 'estimate' : bid > 0 ? 'bid' : 'no bid';
            const labels = `${askLabel} / ${bidLabel}`;
            return `Cost: ${askText} / ${bidText} (${labels})`;
        };

        // Create calculator HTML
        const calculatorDiv = dom.createStyledDiv(
            {
                color: config.COLOR_ACCENT,
                textAlign: 'left',
                marginTop: '16px',
                padding: '12px',
                border: '1px solid rgba(255,255,255,0.2)',
                borderRadius: '4px',
            },
            '',
            'tillLevel'
        );
        calculatorDiv.dataset.itemHrid = itemHrid;

        // At the cap there is nothing to aim an input at — min would be 201
        // against a max of 200, and a coerced-to-zero books count would read
        // as "buy nothing" rather than "cannot go further"
        calculatorDiv.innerHTML = atMaxLevel
            ? `
            <div style="font-size: 0.95em;">
                <strong>Current level:</strong> ${currentLevel} (max)
            </div>
            <div id="tillLevelNumber" style="font-size: 0.95em; margin-top: 8px;">
                Already at the level cap — nothing more to buy.
            </div>
        `
            : `
            <div style="margin-bottom: 8px; font-size: 0.95em;">
                <strong>Current level:</strong> ${currentLevel}
            </div>
            <div style="margin-bottom: 8px;">
                <label for="tillLevelInput">To level: </label>
                <input
                    id="tillLevelInput"
                    type="number"
                    value="${targetLevel}"
                    min="${currentLevel + 1}"
                    max="${levelCap}"
                    style="width: 60px; padding: 4px; background: #2a2a2a; color: white; border: 1px solid #555; border-radius: 3px;"
                >
            </div>
            <div id="tillLevelNumber" style="font-size: 0.95em;">
                Books needed: <strong>${numberFormatter(booksNeeded)}</strong>${heldLine}
                <br>
                ${costLine(booksNeeded)}
            </div>
            <div style="font-size: 0.85em; color: #999; margin-top: 8px; font-style: italic;">
                Refresh page to update current level
            </div>
        `;

        // Add event listeners for input changes
        const input = calculatorDiv.querySelector('#tillLevelInput');
        const display = calculatorDiv.querySelector('#tillLevelNumber');

        let currentBooks = booksNeeded;

        // Transmuting another item into this book, when the game has such a route (not at the cap: nothing to buy)
        const transmuteSection = atMaxLevel ? null : createTransmuteSection({ targetHrid: itemHrid });
        // The transmuting section follows the count, after it: a section that fails is logged and never leaves the
        // books count on the level it showed before
        const updateSection = (books) => {
            try {
                transmuteSection?.update(books);
            } catch (error) {
                console.error('[AbilityBookCalculator] Transmute section update failed:', error);
            }
        };
        if (transmuteSection) {
            calculatorDiv.appendChild(transmuteSection.element);
            updateSection(booksNeeded);
        }

        const updateDisplay = () => {
            const target = parseInt(input.value);

            if (target > currentLevel && target <= levelCap) {
                const books = this.calculateBooksNeeded(currentLevel, currentXp, target, xpPerBook, heldBooks);
                currentBooks = books;
                display.innerHTML = `
                    Books needed: <strong>${numberFormatter(books)}</strong>${heldLine}
                    <br>
                    ${costLine(books)}
                `;
                updateSection(books);
            } else {
                currentBooks = 0;
                display.innerHTML = `<span style="color: ${config.COLOR_LOSS};">Invalid target level</span>`;
                updateSection(null);
            }
        };

        if (input) {
            input.addEventListener('change', updateDisplay);
            input.addEventListener('keyup', updateDisplay);
        }

        // Buy on Marketplace button
        const buyButton = document.createElement('button');
        buyButton.textContent = useTesterShop ? 'Buy in Tester shop' : 'Buy on Marketplace';
        buyButton.style.cssText = `
            margin-top: 8px;
            padding: 4px 10px;
            font-size: 0.85em;
            background: #2a2a2a;
            color: white;
            border: 1px solid #555;
            border-radius: 3px;
            cursor: pointer;
        `;
        // Whoever cannot buy keeps only the shop's button
        if (!useTesterShop) {
            buyButton.dataset.mwiMarketBuy = '1';
            // Inline, since a page rule setting `display` on buttons beats the hidden attribute
            if (cannotBuy()) buyButton.style.display = 'none';
        }
        buyButton.addEventListener('click', async () => {
            if (!(currentBooks > 0) || (!useTesterShop && cannotBuy())) return;
            const quantity = Math.ceil(currentBooks);
            if (useTesterShop) {
                const testerTab = await openTesterShopPage();
                if (testerTab) {
                    // Filter and arm only after the tab is selected: selecting a
                    // shop tab is what clears an armed quantity. Nothing here
                    // opens the item's card or presses Buy — the player does
                    setShopFilter(itemName);
                    this.autofillManager.setPendingCalculation(() => quantity, { itemHrid });
                    return;
                }
                // The shop could not be reached; the marketplace still sells books
                if (cannotBuy()) return;
            }
            this.autofillManager.setQuantity(quantity, { itemHrid });
            navigateToMarketplace(itemHrid);
        });
        calculatorDiv.appendChild(buyButton);
        this.placeInDictionary(panel, calculatorDiv);
    }

    /**
     * The item a dictionary page shows: its English title, or (a game in another language) the one item whose
     * sources are exactly the "Transmuted From" list.
     * @param {Element} panel - Item Dictionary content element
     * @returns {string|null}
     */
    extractItemHrid(panel) {
        const title = panel.querySelector('[class*="ItemDictionary_title"]');
        const byName = title ? getItemHridFromName(title.textContent.trim()) : null;
        if (byName) return byName;
        const list = panel.querySelector('[class*="ItemDictionary_transmutedFrom"]');
        if (!list) return null;
        // Each row by its icon sprite (the same in every language), its English name as the fallback
        const sources = [...list.querySelectorAll('[class*="ItemDictionary_item"]')].map((el) => {
            const fromIcon = getItemHridFromIconHref(getIconHref(el, 'items_sprite'));
            const name = el.querySelector('[class*="Item_name"]')?.textContent.trim();
            return fromIcon || (name ? getItemHridFromName(name) : null);
        });
        if (!sources.length || !sources.every(Boolean)) return null;
        return inferTransmuteTarget(sources, dataManager.getInitClientData()?.itemDetailMap);
    }

    /**
     * "Get it by transmuting" for an item that is not an ability book: how many to want, then the section. Drawn
     * only for an item some other item transmutes into.
     * @param {Element} panel - Item Dictionary content element
     * @returns {void}
     */
    injectTransmuteCalculator(panel) {
        // A calculator for another item was taken out by the caller; one for this item stays
        if (panel.querySelector('.tillLevel')) return;
        const itemHrid = this.extractItemHrid(panel);
        const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap;
        if (!itemHrid || itemDetailMap?.[itemHrid]?.abilityBookDetail) return;
        if (!coveredByTransmuteCalculator(itemHrid, itemDetailMap)) return;

        const section = createTransmuteSection({ targetHrid: itemHrid });
        if (!section) return;
        const calculatorDiv = dom.createStyledDiv(
            {
                color: config.COLOR_ACCENT,
                textAlign: 'left',
                marginTop: '16px',
                padding: '12px',
                border: '1px solid rgba(255,255,255,0.2)',
                borderRadius: '4px',
            },
            '',
            'tillLevel'
        );
        calculatorDiv.dataset.itemHrid = itemHrid;
        this.sectionsByCalculator.set(calculatorDiv, section);
        calculatorDiv.innerHTML = `
            <div style="font-size: 0.95em;">
                <label for="tillLevelWant">Want: </label>
                <input
                    id="tillLevelWant"
                    type="number"
                    value="1"
                    min="0"
                    style="width: 80px; padding: 4px; background: #2a2a2a; color: white; border: 1px solid #555; border-radius: 3px;"
                >
            </div>
        `;
        const input = calculatorDiv.querySelector('#tillLevelWant');
        const update = () => {
            const wanted = Number(input.value);
            section.update(input.value !== '' && wanted > 0 ? wanted : null);
        };
        // One handler, after a pause in the typing: a big table takes a moment to cost
        let timer = null;
        input.addEventListener('input', () => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                timer = null;
                update();
            }, WANT_DEBOUNCE_MS);
        });
        // The section has no border of its own to sit under here
        section.element.style.borderTop = 'none';
        section.element.style.paddingTop = '0';
        calculatorDiv.appendChild(section.element);
        update();
        this.placeInDictionary(panel, calculatorDiv);
    }

    /**
     * Put a calculator in the dictionary's left column, or at the bottom when the columns cannot be found.
     * @param {Element} panel - Item Dictionary content element
     * @param {HTMLElement} calculatorDiv
     * @returns {void}
     */
    placeInDictionary(panel, calculatorDiv) {
        // Try to find the left column by looking for the modal's main content structure
        // The Item Dictionary modal typically has its content in direct children of the panel
        const directChildren = Array.from(panel.children);

        // Look for a container that has exactly 2 children (two-column layout)
        for (const child of directChildren) {
            const grandchildren = Array.from(child.children).filter((c) => {
                // Filter for visible elements that look like content columns
                const style = window.getComputedStyle(c);
                return style.display !== 'none' && c.offsetHeight > 50; // At least 50px tall
            });

            if (grandchildren.length === 2) {
                // Found the two-column container! Use the left column (first child)
                const leftColumn = grandchildren[0];
                leftColumn.appendChild(calculatorDiv);
                return;
            }
        }

        // Fallback: append to panel bottom (original behavior)
        panel.appendChild(calculatorDiv);
    }

    /**
     * Refresh colors on existing calculator displays
     */
    refresh() {
        // Update all .tillLevel elements
        document.querySelectorAll('.tillLevel').forEach((calc) => {
            calc.style.color = config.COLOR_ACCENT;
        });
    }

    /**
     * Disable the feature
     */
    disable() {
        try {
            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }
            this.autofillManager.cleanup();
            disposeTransmuteSections('dictionary');
            for (const observer of this.panelWatchers.values()) observer.disconnect();
            this.panelWatchers.clear();
            document.querySelectorAll('.tillLevel').forEach((calculator) => this.removeCalculator(calculator));
            this.isActive = false;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Ability Book Calculator] Disable failed part-way:', error);
        } finally {
            this.isActive = false;
            this.isInitialized = false;
        }
    }
}

const abilityBookCalculator = new AbilityBookCalculator();
abilityBookCalculator.setupSettingListener();

export default abilityBookCalculator;
