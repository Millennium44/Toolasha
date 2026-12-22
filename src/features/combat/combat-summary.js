/**
 * Combat Summary Module
 * Adds rate stats (encounters/hour, revenue, experience) to the Battle Info panel
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import webSocketHook from '../../core/websocket.js';
import { formatLargeNumber } from '../../utils/formatters.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { ironCowBook } from '../../utils/ironcow-valuation.js';
import { valueOfLoot } from '../combat-stats/combat-stats-calculator.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';

/**
 * Whether a `battle_unit_fetched` payload is an end-of-session summary rather
 * than a unit sheet.
 *
 * The game reuses one message for two very different things: the summary the
 * battle panel draws when a combat session ends (loot and experience totals),
 * and the stat sheet it sends when you click a unit mid-fight (that unit's
 * resolved `combatDetails`, no totals at all). Only the first is this feature's
 * business. Without the distinction every monster click walked the loot and
 * experience branches, warned twice about maps that were never meant to be
 * there, and then spent ten retries hunting a battle panel that was not being
 * drawn — three console lines per click, none of them a real problem.
 *
 * There is a third shape wearing the same message: another player's sheet,
 * opened from their profile (a guild trial capture does this dozens of times in
 * a row). It carries *their* session totals, so the totals check alone reads it
 * as a summary — and the revenue block lands inside their profile popup with
 * figures that belong to nobody. A summary is only a summary when the unit is
 * the character being played, so a sheet that names somebody else is refused
 * here; one that names nobody (the game's own summary payloads carry no
 * character at all) keeps passing.
 *
 * @param {Object} message - A `battle_unit_fetched` payload
 * @param {string|number|null} [selfId] - The current character's id, when known
 * @returns {boolean} True when the payload carries session totals
 */
export function isSessionSummary(message, selfId = null) {
    const unit = message?.unit;
    if (!unit) return false;
    // A guild trial's sheet is flagged `isGuildBattle` and kept apart by the
    // game; it can name the player's own character and so pass the owner check
    if (message.isGuildBattle) return false;
    if (!unit.totalLootMap && !unit.totalSkillExperienceMap) return false;
    const owner = unit.character?.id;
    if (owner != null && selfId != null && String(owner) !== String(selfId)) return false;
    return true;
}

/**
 * CombatSummary class manages combat completion statistics display
 */
class CombatSummary {
    constructor() {
        this.isActive = false;
        this.isInitialized = false;
        this.battleUnitFetchedHandler = null; // Store handler reference for cleanup
        this.timerRegistry = createTimerRegistry();
    }

    /**
     * Initialize combat summary feature
     */
    initialize() {
        // Guard FIRST (before feature check)
        if (this.isInitialized) {
            return;
        }

        if (!config.getSetting('combatSummary')) {
            return;
        }

        this.isInitialized = true;

        this.battleUnitFetchedHandler = (data) => {
            this.handleBattleSummary(data);
        };

        // Listen for battle_unit_fetched WebSocket message
        webSocketHook.on('battle_unit_fetched', this.battleUnitFetchedHandler);

        this.isActive = true;
    }

    /**
     * Handle battle completion and display summary
     * @param {Object} message - WebSocket message data
     */
    async handleBattleSummary(message) {
        // Validate message structure
        if (!message || !message.unit) {
            console.warn('[Combat Summary] Invalid message structure:', message);
            return;
        }

        // Captured before the market fetch below can await across a character
        // switch — see the check after it for why.
        const characterId = dataManager.getCurrentCharacterId();

        // A unit sheet (clicking a monster or yourself mid-fight) rides the same
        // message and is not a summary — drop it silently, before the market
        // fetch, the missing-map warnings and the battle-panel hunt.
        if (!isSessionSummary(message, characterId)) {
            return;
        }

        // Ensure market data is loaded
        if (!marketAPI.isLoaded()) {
            const marketData = await marketAPI.fetch();
            if (!marketData) {
                console.error('[Combat Summary] Market data not available');
                return;
            }

            // The character playing when the fetch resolves may not be the one
            // this summary belongs to: the market can take a moment to load,
            // and switching character in the meantime would inject the
            // previous character's revenue and exp rates into the new
            // character's Battle Info — a document-global query with no owner
            // check of its own.
            if (dataManager.getCurrentCharacterId() !== characterId) {
                return;
            }
        }

        // Calculate total revenue from loot (with null check)
        let totalPriceAsk = 0;
        let totalPriceBid = 0;
        // Drops with no price on one side or both: the totals leave them out and say so
        let unpricedDrops = 0;

        if (message.unit.totalLootMap) {
            for (const loot of Object.values(message.unit.totalLootMap)) {
                const itemCount = loot.count;

                // Coins are revenue at face value (1 coin = 1 gold)
                if (loot.itemHrid === '/items/coin') {
                    totalPriceAsk += itemCount;
                    totalPriceBid += itemCount;
                } else if (dataManager.getItemDetails(loot.itemHrid)?.isOpenable) {
                    // Openable containers have no market listing: value them exactly the way Combat Stats does
                    // (expected value, with the player's measured chest luck), so the two totals agree
                    const { ask, bid } = valueOfLoot(loot);
                    totalPriceAsk += ask;
                    totalPriceBid += bid;
                    // A chest with a positive value can still leave some contents out of it
                    const partial = expectedValueCalculator.getContainerCounts(loot.itemHrid).missingCount > 0;
                    if (itemCount > 0 && (partial || !(ask > 0 && bid > 0))) unpricedDrops += 1;
                } else {
                    // Other items: get market price
                    const prices = ironCowBook(loot.itemHrid) ?? marketAPI.getPrice(loot.itemHrid);
                    if (prices) {
                        totalPriceAsk += prices.ask * itemCount;
                        totalPriceBid += prices.bid * itemCount;
                    }
                    if (itemCount > 0 && (prices?.ask == null || prices?.bid == null)) unpricedDrops += 1;
                }
            }
        } else {
            console.warn('[Combat Summary] No totalLootMap in message');
        }

        // Calculate total experience (with null check)
        let totalSkillsExp = 0;
        if (message.unit.totalSkillExperienceMap) {
            for (const exp of Object.values(message.unit.totalSkillExperienceMap)) {
                totalSkillsExp += exp;
            }
        } else {
            console.warn('[Combat Summary] No totalSkillExperienceMap in message');
        }

        // Wait for battle panel to appear and inject summary
        const tryTimes = 0;
        this.findAndInjectSummary(message, totalPriceAsk, totalPriceBid, totalSkillsExp, tryTimes, unpricedDrops);
    }

    /**
     * Find battle panel and inject summary stats
     * @param {Object} message - WebSocket message data
     * @param {number} totalPriceAsk - Total loot value at ask price
     * @param {number} totalPriceBid - Total loot value at bid price
     * @param {number} totalSkillsExp - Total experience gained
     * @param {number} tryTimes - Retry counter
     * @param {number} [unpricedDrops] - Kinds of drop left out of a total for want of a price
     */
    findAndInjectSummary(message, totalPriceAsk, totalPriceBid, totalSkillsExp, tryTimes, unpricedDrops = 0) {
        tryTimes++;

        // Find the experience section parent
        const elem = document.querySelector('[class*="BattlePanel_gainedExp"]')?.parentElement;

        if (elem) {
            // Check if we've already injected stats (check for any of our divs, not just the first one)
            const alreadyInjected =
                elem.querySelector('#mwi-combat-encounters') ||
                elem.querySelector('#mwi-combat-revenue') ||
                elem.querySelector('#mwi-combat-total-exp');

            if (alreadyInjected) {
                return; // Already injected, skip
            }

            // Get primary text color from settings
            const textColor = config.getSetting('color_text_primary') || config.COLOR_TEXT_PRIMARY;

            // Parse combat duration and battle count
            let battleDurationSec = null;
            const combatInfoElement = document.querySelector('[class*="BattlePanel_combatInfo"]');

            if (combatInfoElement) {
                const matches = combatInfoElement.innerHTML.match(
                    /Combat Duration: (?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s).*?Battles: (\d+).*?Deaths: (\d+)/
                );

                if (matches) {
                    const days = parseInt(matches[1], 10) || 0;
                    const hours = parseInt(matches[2], 10) || 0;
                    const minutes = parseInt(matches[3], 10) || 0;
                    const seconds = parseInt(matches[4], 10) || 0;
                    const battles = parseInt(matches[5], 10) - 1; // Exclude current battle

                    battleDurationSec = days * 86400 + hours * 3600 + minutes * 60 + seconds;

                    // A 0s duration cannot support per-hour math — treat it the same as unparsed
                    if (battleDurationSec > 0) {
                        // Calculate encounters per hour
                        const encountersPerHour = ((battles / battleDurationSec) * 3600).toFixed(1);

                        elem.insertAdjacentHTML(
                            'beforeend',
                            `<div id="mwi-combat-encounters" style="color: ${textColor};">Encounters/hour: ${encountersPerHour}</div>`
                        );
                    } else {
                        battleDurationSec = null;
                    }
                }
            }

            const unpricedNote = unpricedDrops
                ? ` (${unpricedDrops} drop${unpricedDrops === 1 ? '' : 's'} unpriced, not fully counted)`
                : '';

            // Total revenue (duration-independent — insert directly, not chained off optional siblings)
            elem.insertAdjacentHTML(
                'beforeend',
                `<div id="mwi-combat-revenue" style="color: ${textColor};">Total revenue: ${formatLargeNumber(Math.round(totalPriceAsk))} / ${formatLargeNumber(Math.round(totalPriceBid))}${unpricedNote}</div>`
            );

            // Per-hour revenue
            if (battleDurationSec) {
                const revenuePerHourAsk = totalPriceAsk / (battleDurationSec / 3600);
                const revenuePerHourBid = totalPriceBid / (battleDurationSec / 3600);

                document
                    .querySelector('div#mwi-combat-revenue')
                    ?.insertAdjacentHTML(
                        'afterend',
                        `<div id="mwi-combat-revenue-hour" style="color: ${textColor};">Revenue/hour: ${formatLargeNumber(Math.round(revenuePerHourAsk))} / ${formatLargeNumber(Math.round(revenuePerHourBid))}</div>`
                    );

                // Per-day revenue
                document
                    .querySelector('div#mwi-combat-revenue-hour')
                    ?.insertAdjacentHTML(
                        'afterend',
                        `<div id="mwi-combat-revenue-day" style="color: ${textColor};">Revenue/day: ${formatLargeNumber(Math.round(revenuePerHourAsk * 24))} / ${formatLargeNumber(Math.round(revenuePerHourBid * 24))}</div>`
                    );
            }

            // Total experience (duration-independent — insert directly, not chained off optional siblings)
            elem.insertAdjacentHTML(
                'beforeend',
                `<div id="mwi-combat-total-exp" style="color: ${textColor};">Total exp: ${formatLargeNumber(Math.round(totalSkillsExp))}</div>`
            );

            // Per-hour experience breakdowns
            if (battleDurationSec) {
                const totalExpPerHour = totalSkillsExp / (battleDurationSec / 3600);

                // Insert total exp/hour first
                document
                    .querySelector('div#mwi-combat-total-exp')
                    ?.insertAdjacentHTML(
                        'afterend',
                        `<div id="mwi-combat-total-exp-hour" style="color: ${textColor};">Total exp/hour: ${formatLargeNumber(Math.round(totalExpPerHour))}</div>`
                    );

                // Individual skill exp/hour
                const skills = [
                    { skillHrid: '/skills/attack', name: 'Attack' },
                    { skillHrid: '/skills/magic', name: 'Magic' },
                    { skillHrid: '/skills/ranged', name: 'Ranged' },
                    { skillHrid: '/skills/defense', name: 'Defense' },
                    { skillHrid: '/skills/melee', name: 'Melee' },
                    { skillHrid: '/skills/intelligence', name: 'Intelligence' },
                    { skillHrid: '/skills/stamina', name: 'Stamina' },
                ];

                let lastElement = document.querySelector('div#mwi-combat-total-exp-hour');

                // Only show individual skill exp if we have the data
                if (message.unit.totalSkillExperienceMap) {
                    for (const skill of skills) {
                        const expGained = message.unit.totalSkillExperienceMap[skill.skillHrid];
                        if (expGained && lastElement) {
                            const expPerHour = expGained / (battleDurationSec / 3600);
                            lastElement.insertAdjacentHTML(
                                'afterend',
                                `<div style="color: ${textColor};">${skill.name} exp/hour: ${formatLargeNumber(Math.round(expPerHour))}</div>`
                            );
                            // Update lastElement to the newly inserted div
                            lastElement = lastElement.nextElementSibling;
                        }
                    }
                }
            } else {
                console.warn('[Combat Summary] Unable to display hourly stats due to null battleDurationSec');
            }
        } else if (tryTimes <= 10) {
            // Retry if element not found
            this.timerRegistry.scheduleTimeout(() => {
                this.findAndInjectSummary(
                    message,
                    totalPriceAsk,
                    totalPriceBid,
                    totalSkillsExp,
                    tryTimes,
                    unpricedDrops
                );
            }, 200);
        } else {
            console.error('[Combat Summary] Battle panel not found after 10 tries');
        }
    }

    /**
     * Disable the combat summary feature
     */
    disable() {
        try {
            if (this.battleUnitFetchedHandler) {
                webSocketHook.off('battle_unit_fetched', this.battleUnitFetchedHandler);
                this.battleUnitFetchedHandler = null;
            }

            this.timerRegistry.clearAll();
            this.isActive = false;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Combat Summary] Disable failed part-way:', error);
        } finally {
            this.isActive = false;
            this.isInitialized = false;
        }
    }
}

const combatSummary = new CombatSummary();

export default combatSummary;
