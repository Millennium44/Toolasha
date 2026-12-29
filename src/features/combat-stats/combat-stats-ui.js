/**
 * Combat Statistics UI
 * Injects button and displays statistics popup
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { settingsGroups } from '../../core/settings-schema.js';
import marketAPI from '../../api/marketplace.js';
import combatStatsDataCollector from './combat-stats-data-collector.js';
import { calculateAllPlayerStats, describeLuckAdjustment } from './combat-stats-calculator.js';
import { liveRunSeconds } from '../../utils/combat-run-clock.js';
import { loadSessions } from './combat-session-history.js';
import {
    buildCombatChatMessage,
    COMBAT_CHAT_FIELDS,
    isCustomChatTemplate,
    normalizeChatFields,
} from './combat-chat-message.js';
import combatDropLuck from '../combat/combat-drop-luck.js';
import combatBossEta from '../combat/combat-boss-eta.js';
import { damageBreakdown } from '../combat/damage-tracker.js';
import {
    formatWithSeparator,
    coinFormatter,
    formatKMB,
    formatPercentage,
    isAbbreviationEnabled,
} from '../../utils/formatters.js';
import { formatKeyCostNote, getKeyPricingMode, KEY_PRICING_SETTING, resolveKeyPricing } from '../../utils/key-cost.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import { IRONCOW_VALUATION_SETTING } from '../../utils/ironcow-valuation.js';
import { getPricingMode } from '../../utils/market-data.js';
import { shortDuration } from '../../utils/overlay-format.js';
import { valueMark } from '../../utils/chest-value-minimum.js';
import { compareBurnToSim, formatBurnLine } from '../../utils/consumable-burn.js';
import { readScoped, writeScoped } from '../../utils/character-key.js';
import { fromCurrentBuild } from '../../utils/script-version.js';
import { fillChatOrCopy, describeChatFill, chatBudgetBytes, utf8Length } from '../../utils/chat-fill.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { showToast } from '../../utils/toast.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import { percentOfExpected } from '../../utils/combat-drop-model.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { GAME_COLORS, GAME_FRAME, styleGameButton } from '../../utils/game-look.js';
import { isMobileMode } from '../../utils/mobile.js';
import { makeDraggable, makeResizable } from '../../utils/floating-panel.js';
import { clearSize, restoreGeometry, saveGeometry } from '../../utils/panel-geometry.js';
import {
    bringPanelToFront,
    registerFloatingPanel,
    unregisterFloatingPanel,
    PANEL_Z_CAP,
} from '../../utils/panel-z-index.js';

/** A row of a breakdown table, sharing the columns of the table's grid */
const SUBGRID_ROW = 'display: grid; grid-column: 1 / -1; grid-template-columns: subgrid;';

/** @param {number} value @returns {string} At most six characters or so */
function shortNumber(value) {
    return Math.abs(value) < 10000 ? formatWithSeparator(Math.round(value)) : formatKMB(value);
}

/**
 * A table figure, abbreviated from 10,000 up so the columns fit the card; the hover has it in full.
 * @param {HTMLElement} cell
 * @param {number} value
 * @param {string} [prefix]
 */
function setShortNumber(cell, value, prefix = '') {
    cell.textContent = `${prefix}${shortNumber(value)}`;
    cell.title = formatWithSeparator(Math.round(value));
}

/**
 * Which of the ask/bid-only stats fields (income, dailyIncome, dailyProfit) to
 * display. It follows the profit pricing mode's sell side, since income is what
 * the player sells; the key pricing setting prices keys only (`keyCosts` carries
 * the same resolved figure under both sides, so it is read with its own key).
 * @returns {'ask'|'bid'}
 */
function resolveDisplayPriceKey() {
    return getPricingMode('profit', 'sell') === 'bid' ? 'bid' : 'ask';
}

/** Per-character storage key for the chat field picker's selection */
const CHAT_FIELDS_KEY = 'combatStatsChatFields';
/**
 * Per-character storage key: true when the checkbox fields should drive the
 * chat message even though the stored template text happens to differ from
 * the schema default (e.g. because that default changed after Reset ran).
 */
const CHAT_USE_CHECKBOXES_KEY = 'combatStatsChatUseCheckboxes';
/** The palette verb */
export const SHARE_TO_CHAT_COMMAND = 'Share combat stats to chat';

/** The template setting's schema default, to tell a custom template from an untouched one */
function chatTemplateDefault() {
    for (const group of Object.values(settingsGroups || {})) {
        const setting = group?.settings?.combatStatsChatMessage;
        if (setting) return setting.default;
    }
    return null;
}

/**
 * The logged-in character's stats among a run's players, or the first player
 * when the run does not include them by name.
 * @param {Array<Object>} playerStats
 * @returns {Object|null}
 */
function ownStats(playerStats) {
    if (!playerStats?.length) return null;
    const name = dataManager.getCurrentCharacterName?.();
    return playerStats.find((stats) => stats.name === name) || playerStats[0];
}

/**
 * An archived run as one line in the session picker.
 *
 * "Aug 5 · 6h 12m · Chimerical Den · party of 5" — the four things that tell
 * one stored run from another. Pure, so a picker's labelling is testable: the
 * zone name comes in through `zoneNameOf` because game data lives with the
 * caller, and a session whose zone the archive never recorded simply goes
 * unnamed rather than being guessed.
 *
 * @param {Object} session - A snapshot from the session archive
 * @param {Object} [options]
 * @param {Function} [options.zoneNameOf] - `(actionHrid) => string|null`
 * @param {Function} [options.formatDuration] - Seconds to something readable
 * @returns {string}
 */
export function archivedSessionLabel(session, { zoneNameOf, formatDuration = shortDuration } = {}) {
    const started = session?.combatStartTime ? new Date(session.combatStartTime) : null;
    const when =
        started && !Number.isNaN(started.getTime())
            ? started.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
            : 'Unknown date';

    const length = formatDuration(Math.round(session?.durationSeconds || 0));
    const zone = (typeof zoneNameOf === 'function' && zoneNameOf(session?.actionHrid)) || null;
    const count = session?.players?.length || 0;
    const party = count > 1 ? `party of ${count}` : 'solo';

    return [when, length, zone, party].filter(Boolean).join(' · ');
}

/**
 * How many consumed items had no ask quote, so the consumable costs and the profit built on them leave them out.
 * A consumable with no market entry is costed at nothing, which reads as a cheaper run unless it is said.
 * @param {Object} stats - One player's stats
 * @returns {number}
 */
export function unpricedConsumableCount(stats) {
    return (stats?.consumableBreakdown || []).filter((item) => item.pricePerItem === null).length;
}

/**
 * How many kinds of dungeon key the run used that nothing prices, so the key costs and the profit leave them out.
 * @param {Object} stats - One player's stats
 * @returns {number}
 */
export function unpricedKeyCount(stats) {
    return stats?.unpricedKeys?.length || 0;
}

/**
 * The whole popup — every player card, flattened — as plain text for the
 * clipboard. Close enough to the on-screen figures that pasting it into a
 * guild chat or a bug report tells the same story, but without the
 * expandable breakdowns, which don't survive a paste.
 *
 * @param {Array<Object>} playerStats - What createPopup is rendering
 * @param {Object} [options]
 * @param {string} [options.header] - First line — states which run this is
 * @param {string} [options.priceKey] - 'ask' | 'bid', so a reader knows which income this is
 * @param {Function} [options.formatNum] - Number formatter matching the cards on screen
 * @returns {string}
 */
export function combatSessionText(
    playerStats,
    { header = 'Combat Statistics', priceKey = 'ask', formatNum = (num) => String(Math.round(num)) } = {}
) {
    const lines = [header];

    if (!playerStats || playerStats.length === 0) {
        lines.push('No data.');
        return lines.join('\n');
    }

    for (const stats of playerStats) {
        lines.push('');
        lines.push(stats.name);
        lines.push(`  Duration: ${stats.durationFormatted || '0s'}`);
        lines.push(`  Encounters/hour: ${formatNum(stats.encountersPerHour)}`);
        const unpricedDrops = stats.unpricedDrops?.[priceKey] || 0;
        const dropNote = unpricedDrops
            ? ` (${unpricedDrops} drop type${unpricedDrops === 1 ? '' : 's'} not fully priced)`
            : '';
        lines.push(`  Income (${priceKey}): ${formatNum(stats.income?.[priceKey])}${dropNote}`);
        lines.push(`  Daily income: ${formatNum(stats.dailyIncome?.[priceKey])}/d${unpricedDrops ? ' *' : ''}`);
        const unpriced = unpricedConsumableCount(stats);
        const unpricedNote = unpriced
            ? ` (${unpriced} consumable${unpriced === 1 ? '' : 's'} unpriced, not counted)`
            : '';
        lines.push(`  Consumable costs: ${formatNum(stats.consumableCosts?.[priceKey] ?? 0)}${unpricedNote}`);
        const unpricedKeys = unpricedKeyCount(stats);
        if (unpricedKeys) {
            lines.push(`  Key costs: ${unpricedKeys} key type${unpricedKeys === 1 ? '' : 's'} unpriced, not counted`);
        }
        const profitMark = unpriced || unpricedDrops || unpricedKeys ? ' *' : '';
        lines.push(`  Daily profit: ${formatNum(stats.dailyProfit?.[priceKey])}/d${profitMark}`);
        lines.push(`  Total EXP: ${formatNum(stats.totalExp)}`);
        lines.push(`  EXP/hour: ${formatNum(stats.expPerHour)}`);
        lines.push(`  Deaths: ${stats.deathCount ?? 0} (${(stats.deathsPerHour ?? 0).toFixed(2)}/h)`);
    }

    return lines.join('\n');
}

/** Where the window's position and size are kept (`panelGeometry`, shared by every character) */
const GEOMETRY_KEY = 'combatStats';
/** How often the open window redraws the live run */
const LIVE_REDRAW_MS = 2000;
/** How long after the last wheel or scroll movement the redraw keeps waiting */
const SCROLL_SETTLE_MS = 1000;
const MIN_SIZE = { width: 320, height: 200 };
/** The window's size before it has been resized by hand */
const OPENING_SIZE = { width: 'max-content', height: '', maxWidth: '90vw', maxHeight: '90vh' };

class CombatStatsUI {
    constructor() {
        this.isInitialized = false;
        this.observer = null;
        this.popup = null;
        /** Unregister function `onSettingChange` handed back, undone in `cleanup()`. */
        this.unregisterSettingChange = null;
        /** Unregister function for the `combatStatsChatMessage` watcher, undone in `cleanup()`. */
        this.unregisterChatTemplateChange = null;
        /**
         * Which run the popup is showing: 'live', or an archived session's key.
         * On the instance rather than the popup so reopening the popup shows
         * the same run — and showPopup falls back to Live when the remembered
         * session has since dropped off the archive.
         */
        this.viewing = 'live';
        /** Archived runs, newest first; refreshed on every popup open */
        this.sessions = [];
        /** `{actionHrid, difficultyTier, simRecord}` for the burn-vs-sim line */
        this.burnContext = null;
        /** The chat picker's field keys for this character; null until read */
        this.chatFields = null;
        /** Whether this character's Reset chose the checkboxes over the stored template text */
        this.chatUseCheckboxes = false;
        /** `{archived, combatData}` for the popup on screen, so a card's share knows its run */
        this.popupContext = { archived: null, combatData: null };
        /** The open field-picker popover, if any */
        this.chatPopover = null;
        /** The window's lasting parts, `{panel, title, toolbar, body, scroller, movable}`, while it is open */
        this.frame = null;
        /** The figures on screen, for buttons that outlive a redraw */
        this.playerStats = [];
        this.liveTimer = null;
        /** The element with a hover note the pointer is resting on, if any */
        this.hoveredNote = null;
        /** When something in the window last scrolled */
        this.scrolledAt = 0;
        /** A press inside the window is in progress: a redraw now would eat its click */
        this.pointerHeld = false;
        /** Undoes what opening the window attached */
        this.frameCleanups = [];
    }

    /**
     * Initialize the UI
     */
    initialize() {
        if (this.isInitialized) {
            return;
        }

        this.isInitialized = true;

        // Setup setting listener
        this.unregisterSettingChange = config.onSettingChange('combatStats', (enabled) => {
            if (enabled) {
                this.injectButton();
            } else {
                this.removeButton();
                this.closePopup();
            }
        });

        // A template edit in Settings takes back over from the checkboxes —
        // but only when the new text is actually custom. Reset itself writes
        // the default text, which would otherwise re-trigger this and undo
        // the flag it just set.
        this.unregisterChatTemplateChange = config.onSettingChange('combatStatsChatMessage', (value) => {
            if (!this.chatUseCheckboxes) return;
            if (!isCustomChatTemplate(value, chatTemplateDefault())) return;
            this.chatUseCheckboxes = false;
            this.saveChatUseCheckboxes(false);
        });

        // Start observing for Combat panel
        this.startObserver();

        // A keyboard route to the Chat button. Offered only once there is a run
        // to share; with one, it always fills (or copies) and says which.
        registerCommand({
            name: SHARE_TO_CHAT_COMMAND,
            hint: 'Put your latest combat stats in the chat box (not sent)',
            kind: 'verb',
            when: () => !!combatStatsDataCollector.getLatestData()?.players?.length,
            run: () => this.shareLatestToChat(),
        });
    }

    /**
     * Start MutationObserver to watch for Combat panel
     */
    startObserver() {
        this.observer = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
                for (const addedNode of mutation.addedNodes) {
                    if (addedNode.nodeType !== Node.ELEMENT_NODE) continue;

                    // Check for Combat Panel appearing
                    if (addedNode.classList?.contains('MainPanel_subPanelContainer__1i-H9')) {
                        const combatPanel = addedNode.querySelector('[class*="CombatPanel_combatPanel"]');
                        if (combatPanel) {
                            this.injectButton();
                        }
                    }

                    // Check for initial page load
                    if (addedNode.classList?.contains('GamePage_contentPanel__Zx4FH')) {
                        const combatPanel = addedNode.querySelector('[class*="CombatPanel_combatPanel"]');
                        if (combatPanel) {
                            this.injectButton();
                        }
                    }
                }
            }
        });

        this.observer.observe(document.body, { childList: true, subtree: true });

        // Try to inject button immediately if Combat panel is already visible
        setTimeout(() => this.injectButton(), 1000);
    }

    /**
     * Inject Statistics button into Combat panel tabs
     */
    injectButton() {
        // Check if feature is enabled
        if (!config.getSetting('combatStats')) {
            return;
        }

        // Find the tabs container
        const tabsContainer = document.querySelector(
            'div.GamePage_mainPanel__2njyb > div > div:nth-child(1) > div > div > div > div[class*="TabsComponent_tabsContainer"] > div > div > div'
        );

        if (!tabsContainer) {
            return;
        }

        // Verify we're in a Combat panel, not Marketplace or other panels
        const combatPanel = tabsContainer.closest('[class*="CombatPanel_combatPanel"]');
        if (!combatPanel) {
            return;
        }

        // Check if button already exists
        if (tabsContainer.querySelector('.toolasha-combat-stats-btn')) {
            return;
        }

        // Create button
        const button = document.createElement('div');
        button.className =
            'MuiButtonBase-root MuiTab-root MuiTab-textColorPrimary css-1q2h7u5 toolasha-combat-stats-btn';
        button.textContent = 'Statistics';
        button.style.cursor = 'pointer';

        button.onclick = () => this.showPopup();

        // Insert button at the end
        const lastTab = tabsContainer.children[tabsContainer.children.length - 1];
        tabsContainer.insertBefore(button, lastTab.nextSibling);
    }

    /**
     * Remove Statistics button from Combat panel tabs
     */
    removeButton() {
        const button = document.querySelector('.toolasha-combat-stats-btn');
        if (button) {
            button.remove();
        }
    }

    /**
     * Numbers as the cards show them: K/M/B when abbreviation is on.
     * @returns {Function}
     */
    chatFormatNum() {
        const useKMB = isAbbreviationEnabled();
        return (num) => (useKMB ? coinFormatter(Math.round(num)) : formatWithSeparator(Math.round(num)));
    }

    /**
     * The custom chat template, or null when the setting is still its default.
     * @returns {Array|string|null}
     */
    customChatTemplate() {
        const value = config.getSettingValue('combatStatsChatMessage');
        return isCustomChatTemplate(value, chatTemplateDefault()) ? value : null;
    }

    /**
     * The template that should actually drive the chat message: null whenever
     * the checkboxes are in charge — either because the stored text is still
     * the default, or because this character's `chatUseCheckboxes` flag says
     * to use them regardless of what the stored text compares equal to.
     * @returns {Array|string|null}
     */
    effectiveChatTemplate() {
        return this.chatUseCheckboxes ? null : this.customChatTemplate();
    }

    /** @returns {Promise<string[]>} This character's picked fields, defaults when never picked */
    async loadChatFields() {
        try {
            return normalizeChatFields(await readScoped(CHAT_FIELDS_KEY, 'settings', null));
        } catch (error) {
            console.error('[Combat Stats] Reading the chat field selection failed:', error);
            return normalizeChatFields(null);
        }
    }

    /** @param {string[]} fields - Field keys, saved for this character */
    async saveChatFields(fields) {
        try {
            await writeScoped(CHAT_FIELDS_KEY, fields, 'settings');
        } catch (error) {
            console.error('[Combat Stats] Saving the chat field selection failed:', error);
        }
    }

    /** @returns {Promise<boolean>} This character's `chatUseCheckboxes` flag, false when never set */
    async loadChatUseCheckboxes() {
        try {
            return !!(await readScoped(CHAT_USE_CHECKBOXES_KEY, 'settings', false));
        } catch (error) {
            console.error('[Combat Stats] Reading the chat checkbox flag failed:', error);
            return false;
        }
    }

    /** @param {boolean} useCheckboxes - Saved for this character */
    async saveChatUseCheckboxes(useCheckboxes) {
        try {
            await writeScoped(CHAT_USE_CHECKBOXES_KEY, useCheckboxes, 'settings');
        } catch (error) {
            console.error('[Combat Stats] Saving the chat checkbox flag failed:', error);
        }
    }

    /**
     * The live readings a chat message can carry, for one player.
     *
     * Luck, DPS, kills and boss ETA describe the run in progress, so an archived
     * run gets none of them — the fields drop out instead of borrowing tonight's
     * figures for last week's run.
     *
     * Luck itself has two sources: the per-monster model everywhere else, and a
     * dungeon's chest reading where that model has nothing to say. Either way it
     * rides the same `luckPercentile`; `luckIsChest` says which one it is.
     *
     * Beside the percentile, `luckOverExpected` says how far the actual take sat
     * from what was modelled — the other half of the same question, because a
     * zone whose value rides on one rare reads an ordinary session as unlucky by
     * percentile alone. It is only filled in where a per-player expectation
     * actually exists: solo (the session figures already are this player's own)
     * and a dungeon's chests (measured per player already). A party's normal-zone
     * reading has only the session's combined income and expectation, not this
     * one player's share, so pairing it with their own percentile would compare
     * two different things — left null there, same as when nothing was modelled.
     *
     * @param {Object} stats - One player's stats
     * @param {Object} [options] - `{archived, combatData}` of the run being shared
     * @returns {Object} Context for `buildCombatChatMessage`
     */
    chatContext(stats, { archived = null, combatData = null } = {}) {
        let luckPercentile = null;
        let luckIsChest = false;
        let luckOverExpected = null;
        let dps = null;
        let kills = null;
        let bossEta = null;
        const actionHrid = combatData?.actionHrid || null;

        if (!archived) {
            try {
                // The tracker's own reading only, and only when it was measured
                // for the zone this snapshot is actually of — otherwise a zone
                // switch can share the previous zone's luck under the new one's
                // name until a battle in the new zone has been analysed
                // The tier the run itself recorded, never the queue's: an ended run is not what is being
                // fought now. A run with none (an older build, or two tiers) matches no reading below
                const difficultyTier = combatData?.difficultyTier;
                const tierKnown = Number.isInteger(difficultyTier);
                const luck = tierKnown ? combatDropLuck?.resultFor?.({ actionHrid, difficultyTier }) : null;
                if (luck) {
                    const placed = luck.players?.find((player) => player.name === stats.name);
                    if (placed) luckPercentile = placed.percentile;
                    // Solo, the session percentile is the player's own, and so
                    // is the session's income/expectation
                    else if (!luck.players?.length && stats.name === dataManager.getCurrentCharacterName?.()) {
                        luckPercentile = luck.percentile;
                        luckOverExpected = percentOfExpected(luck.income, luck.expected);
                    }
                } else {
                    // A dungeon has no per-monster model, so `resultFor` never
                    // has an answer for one — it pays from a reward table on
                    // completion, not per monster. What it can be asked instead
                    // is how its chests are running, watched per character the
                    // same way the model's percentile is.
                    const chest = tierKnown
                        ? combatDropLuck?.dungeonChestLuckFor?.({ actionHrid, difficultyTier })
                        : null;
                    const player = chest?.players?.find((entry) => entry.name === stats.name);
                    const percentile = player?.luck?.percentile;
                    if (Number.isFinite(percentile)) {
                        luckPercentile = percentile;
                        luckIsChest = true;
                        luckOverExpected = percentOfExpected(player.luck.chests, player.luck.expected);
                    }
                }
            } catch (error) {
                console.error('[Combat Stats] Reading drop luck for chat failed:', error);
            }
            try {
                const row = damageBreakdown()?.players?.find((player) => player.name === stats.name);
                if (row) {
                    dps = row.dps;
                    kills = row.kills;
                }
            } catch (error) {
                console.error('[Combat Stats] Reading damage for chat failed:', error);
            }
            try {
                bossEta = combatBossEta?.getEtaText?.() || null;
            } catch (error) {
                console.error('[Combat Stats] Reading boss ETA for chat failed:', error);
            }
        }

        const zoneName = actionHrid ? dataManager.getActionDetails?.(actionHrid)?.name || null : null;

        return {
            priceKey: resolveDisplayPriceKey(),
            formatNum: this.chatFormatNum(),
            luckPercentile,
            luckIsChest,
            luckOverExpected,
            dps,
            kills,
            bossEta,
            zoneName,
        };
    }

    /**
     * The chat message for one player — the custom template when there is one,
     * otherwise the picked fields.
     *
     * Sized to the room left in the chat box, not the bare limit: text already
     * typed there (a `/w Name `) shares the same 400 bytes, and the builder's
     * field dropping has to happen before the fill's raw byte cut does.
     *
     * @param {Object} stats - One player's stats
     * @param {Object} [runContext] - `{archived, combatData}`; defaults to the popup's
     * @returns {string}
     */
    buildChatMessageFor(stats, runContext = this.popupContext) {
        return buildCombatChatMessage(stats, this.chatFields || normalizeChatFields(null), {
            ...this.chatContext(stats, runContext),
            template: this.effectiveChatTemplate(),
            maxBytes: chatBudgetBytes(),
        });
    }

    /**
     * Put one player's stats in the chat box — filled and focused, never sent.
     * With chat hidden the text goes to the clipboard instead, and says so.
     *
     * @param {Object} stats - Player statistics
     * @param {Object} [options]
     * @param {HTMLElement|null} [options.button] - Flashed to confirm
     * @returns {Promise<{text: string, outcome: string}>}
     */
    async shareStatsToChat(stats, { button = null } = {}) {
        const text = this.buildChatMessageFor(stats);
        const { outcome, trimmed, chatFull } = await fillChatOrCopy(text, { logPrefix: 'Combat Stats' });

        if (button) {
            // The resting label is taken once: a second click inside the flash
            // would otherwise read "✓ Filled" as the label to restore
            button.dataset.label ??= button.textContent;
            button.textContent = { chat: '✓ Filled', clipboard: '✓ Copied' }[outcome] || '⚠ Failed';
            clearTimeout(button._flashTimer);
            button._flashTimer = setTimeout(() => {
                if (button.isConnected) button.textContent = button.dataset.label;
            }, 1200);
        }
        if (outcome !== 'chat' || trimmed) {
            showToast(describeChatFill(outcome, null, trimmed, chatFull), {
                kind: outcome === 'failed' ? 'error' : 'info',
            });
        }
        return { text, outcome };
    }

    /**
     * The palette verb: the latest live run's figures for this character.
     * @returns {Promise<string>} What happened, for the palette's toast
     */
    async shareLatestToChat() {
        // Captured before the awaits: a switch landing inside them would fill
        // the arriving character's chat with the departing character's run
        const characterId = dataManager.getCurrentCharacterId?.() ?? null;
        const combatData = combatStatsDataCollector.getLatestData();
        if (!combatData?.players?.length) return 'no combat data yet';

        // As the popup does: with no prices every income reads as coins alone and food as free
        if (!marketAPI.isLoaded() && !(await marketAPI.fetch())) return 'market data not available, nothing shared';
        const [chatFields, chatUseCheckboxes] = await Promise.all([
            this.loadChatFields(),
            this.loadChatUseCheckboxes(),
        ]);
        if ((dataManager.getCurrentCharacterId?.() ?? null) !== characterId)
            return 'character switched — nothing shared';
        this.chatFields = chatFields;
        this.chatUseCheckboxes = chatUseCheckboxes;

        const stats = ownStats(calculateAllPlayerStats(combatData, this.liveDurationSeconds(combatData)));
        if (!stats) return 'no combat data yet';

        const text = this.buildChatMessageFor(stats, { archived: null, combatData });
        const { outcome, trimmed, chatFull } = await fillChatOrCopy(text, { logPrefix: 'Combat Stats' });
        if (outcome === 'failed') throw new Error('could not fill chat or copy');
        return describeChatFill(outcome, text.length, trimmed, chatFull);
    }

    /**
     * How long the live run has lasted.
     *
     * Live data recalculates from its start time (always current); a stored
     * fallback uses its snapshot duration, because a stored start time may be
     * from an earlier session and would inflate it.
     *
     * @param {Object|null} combatData
     * @param {boolean} [isLive=true]
     * @returns {number|null} Seconds
     */
    liveDurationSeconds(combatData, isLive = true) {
        if (isLive && combatData?.combatStartTime) {
            return liveRunSeconds(combatData);
        }
        return combatData?.durationSeconds || null;
    }

    /**
     * One archived run's picker line, with the zone named from game data.
     * @param {Object} session - A snapshot from the archive
     * @returns {string}
     */
    describeArchivedSession(session) {
        return archivedSessionLabel(session, {
            zoneNameOf: (actionHrid) => (actionHrid ? dataManager.getActionDetails?.(actionHrid)?.name || null : null),
        });
    }

    /**
     * Show statistics popup
     *
     * Live by default; an archived session when one is picked. The archive is
     * read-only here — choosing a run renders its final snapshot through the
     * same calculator the live view uses, with the archived duration, and
     * switching back to Live restores the run in progress.
     */
    async showPopup({ redraw = null } = {}) {
        // Captured before the first await. A character switch's teardown
        // closes the popup and clears `chatFields`, but cannot stop this from
        // resuming afterwards and drawing the departing character's run — with
        // their field selection, which a tick would then save under the
        // arriving character's key.
        const characterId = dataManager.getCurrentCharacterId?.() ?? null;

        // Ensure market data is loaded
        if (!marketAPI.isLoaded()) {
            const marketData = await marketAPI.fetch();
            if (!marketData) {
                console.error('[Combat Stats] Market data not available');
                // A background redraw says nothing: the popup already open stays as it is
                if (redraw === null) alert('Market data not available. Please try again.');
                return;
            }
        }

        // The archive, for the picker. Fresh on every open — a run archives
        // itself the moment the next one starts, and a stale list would hide it.
        try {
            this.sessions = await loadSessions();
        } catch (error) {
            console.error('[Combat Stats] Reading the session archive failed:', error);
            this.sessions = [];
        }

        // A remembered session that has since fallen off the end of the list
        // must not leave the popup claiming to show it
        if (this.viewing !== 'live' && !this.sessions.some((session) => session.key === this.viewing)) {
            this.viewing = 'live';
        }

        const archived = this.viewing !== 'live' ? this.sessions.find((session) => session.key === this.viewing) : null;

        let combatData;
        let durationSeconds = null;

        if (archived) {
            // The stored snapshot is the session's final state, and its stored
            // duration is the run's whole length — never recomputed from a
            // start time that is no longer ticking
            combatData = archived;
            durationSeconds = archived.durationSeconds || null;
        } else {
            // Get latest combat data (live = from a new_battle WS message this page session)
            combatData = combatStatsDataCollector.getLatestData();
            const isLive = !!combatData;

            if (!combatData) {
                // Try to load from storage (may be from a previous combat session)
                combatData = await combatStatsDataCollector.loadLatestData();
            }

            if (!combatData || !combatData.players || combatData.players.length === 0) {
                // With archived runs on file there is still something to show
                if (this.sessions.length === 0) {
                    if (redraw === null) alert('No combat data available. Start a combat run first.');
                    return;
                }
                combatData = null;
            }

            durationSeconds = this.liveDurationSeconds(combatData, isLive);
        }

        // The chat picker's selection, read now so the popover opens synchronously
        const [chatFields, chatUseCheckboxes] = await Promise.all([
            this.loadChatFields(),
            this.loadChatUseCheckboxes(),
        ]);

        // The sim's own guess at what this zone eats, for the burn-vs-sim line.
        // Read here rather than in the card because the card is synchronous and
        // a row that renders a frame late reads as a bug.
        const burnContext = await this.loadBurnContext(combatData);

        if ((dataManager.getCurrentCharacterId?.() ?? null) !== characterId) return;
        // A redraw that was overtaken, or whose popup was closed, must not draw
        if (redraw !== null && (redraw !== this.redrawCount || !this.popup)) return;
        this.chatFields = chatFields;
        this.chatUseCheckboxes = chatUseCheckboxes;
        this.burnContext = burnContext;

        // Calculate statistics — archived runs go through the same pathway
        const playerStats = combatData ? calculateAllPlayerStats(combatData, durationSeconds) : [];

        // Create and show popup
        this.createPopup(playerStats, {
            archived,
            combatData,
            // An archive carries its own mark; one archived before it existed has none
            connectionInterrupted: archived
                ? archived.connectionInterrupted === true
                : combatStatsDataCollector.isConnectionInterrupted() || combatData?.connectionInterrupted === true,
        });
        // Asked for by the player: bring an already open window out from under the others
        if (redraw === null && this.frame?.movable) bringPanelToFront(this.frame.panel);
    }

    /**
     * The sim record this run's consumption should be judged against.
     *
     * Keyed by zone *and* tier, because a tier changes what is hitting you and
     * therefore how often food fires; the comparison itself rejects a record
     * that does not match, so a wrong lookup here shows nothing rather than a
     * wrong ratio.
     *
     * The tier is the one the run recorded, never the queue's: the queue says what
     * is being fought now, which is not what an archived or ended run fought. A
     * run with none (recorded by an older build, or fought at two tiers) gets no
     * comparison.
     *
     * @param {Object|null} combatData - The snapshot being displayed
     * @returns {Promise<{actionHrid: string, difficultyTier: number, simRecord: Object|null}|null>}
     */
    async loadBurnContext(combatData) {
        const actionHrid = combatData?.actionHrid || null;
        if (!actionHrid) return null;
        // The rates are filed per character; without one there is no record to
        // find, and asking for it would only raise an error to swallow
        if (!dataManager.getCurrentCharacterId?.()) return null;

        const difficultyTier = combatData.difficultyTier;
        if (!Number.isInteger(difficultyTier)) return null;

        try {
            const byZone = (await readScoped('simConsumableRatesByZone', 'combatExport', {})) || {};
            // A rate simulated by an older build answers a question about an
            // engine that is no longer running, and the burn line's whole job
            // is to say whether today's fight matches today's simulation — so
            // an unstamped or older record shows no line rather than a stale one
            const stored = byZone[`${actionHrid}|${difficultyTier}`];
            return { actionHrid, difficultyTier, simRecord: fromCurrentBuild(stored) ? stored : null };
        } catch (error) {
            console.error('[Combat Stats] Reading the sim consumable rates failed:', error);
            return null;
        }
    }

    /**
     * The measured-against-simmed line for one player card, or null.
     *
     * Only the logged-in character has a sim on record — the rates are stored
     * per character, and a party member's appetite was never simulated — so
     * everyone else's card is left alone rather than being judged against
     * somebody else's simulation.
     *
     * @param {Object} stats - One player's stats
     * @returns {{text: string, tone: string, color: string, note: string}|null}
     */
    burnVsSimLine(stats) {
        try {
            if (!this.burnContext?.simRecord) return null;
            if (stats?.name !== dataManager.getCurrentCharacterName?.()) return null;

            const comparison = compareBurnToSim({
                consumables: stats.consumableBreakdown,
                simRecord: this.burnContext.simRecord,
                actionHrid: this.burnContext.actionHrid,
                difficultyTier: this.burnContext.difficultyTier,
                itemDetailFor: (itemHrid) => dataManager.getItemDetails?.(itemHrid),
            });
            return formatBurnLine(comparison, shortDuration);
        } catch (error) {
            console.error('[Combat Stats] Comparing measured consumables against the sim failed:', error);
            return null;
        }
    }

    /**
     * Create and display the statistics popup
     * @param {Array} playerStats - Array of player statistics
     * @param {Object} [context] - `{archived, combatData, connectionInterrupted}`: the archived
     *   session on show (null for Live), the snapshot the cards were computed from, and whether
     *   the connection dropped during that session
     */
    createPopup(playerStats, context = {}) {
        const opening = !this.popup;
        if (opening) this.buildFrame();
        this.popupContext = { archived: context.archived ?? null, combatData: context.combatData ?? null };
        this.drawToolbar(playerStats);
        this.drawCards(playerStats, context);
        if (!opening) return;

        this.placeFrame();
        this.watchPricing();
        this.liveTimer = setInterval(() => this.redrawLive(), LIVE_REDRAW_MS);
    }

    /**
     * Build the window's lasting parts: what a redraw fills in, never replaces. On a phone it is the full-screen
     * modal; elsewhere a window that can be moved and resized with the game usable behind it.
     */
    buildFrame() {
        const movable = !isMobileMode();
        const textColor = config.COLOR_TEXT_PRIMARY;

        // Create popup container
        const popup = document.createElement('div');
        popup.className = 'toolasha-combat-stats-popup';
        popup.style.cssText = `
            background: ${GAME_FRAME.background};
            border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius};
            box-shadow: ${GAME_FRAME.boxShadow};
            padding: 20px;
            max-width: 90%;
            max-height: 90%;
            overflow-y: auto;
            color: ${textColor};
        `;

        // Create header
        const header = document.createElement('div');
        // Wraps on a phone: one row of title and buttons pushed the close button past the screen edge
        header.style.cssText = `
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 20px;
            border-bottom: 1px solid ${GAME_COLORS.border};
            padding-bottom: 10px;
        `;

        const title = document.createElement('h2');
        title.style.cssText = `
            margin: 0;
            color: ${textColor};
            font-size: 24px;
        `;

        // Button container for reset and close
        const toolbar = document.createElement('div');
        toolbar.style.cssText = `
            display: flex;
            flex-wrap: wrap;
            justify-content: flex-end;
            align-items: center;
            gap: 15px;
            min-width: 0;
            margin-left: auto;
        `;

        const closeButton = document.createElement('button');
        closeButton.textContent = '×';
        closeButton.style.cssText = `
            background: none;
            border: none;
            color: ${textColor};
            font-size: 32px;
            cursor: pointer;
            padding: 0;
            line-height: 1;
        `;
        closeButton.onclick = () => this.closePopup();

        const body = document.createElement('div');
        body.className = 'toolasha-combat-stats-body';

        header.appendChild(title);
        header.appendChild(toolbar);
        popup.appendChild(header);
        popup.appendChild(body);
        this.frame = { panel: popup, title, toolbar, closeButton, body, movable, scroller: movable ? body : popup };

        // A press held anywhere inside holds the redraw off until it is let go
        const press = () => (this.pointerHeld = true);
        const release = () => (this.pointerHeld = false);
        popup.addEventListener('pointerdown', press);
        // A redraw would take the row a `title` note is showing for. Every card has its own title, so not those
        // Pointer events, not mouse: a tap fakes a mouseover, which would hold the redraw until the next tap
        popup.addEventListener('pointerover', (event) => {
            const noted = event.pointerType === 'mouse' ? event.target.closest?.('[title]') : null;
            this.hoveredNote = noted && !noted.dataset.card && body.contains(noted) ? noted : null;
        });
        popup.addEventListener('pointerleave', () => (this.hoveredNote = null));
        // A wheel or a flung touch scroll moves with nothing held down; `scroll` does not bubble, hence capture
        const scrolled = () => (this.scrolledAt = Date.now());
        for (const type of ['wheel', 'touchmove', 'scroll']) {
            popup.addEventListener(type, scrolled, { capture: true, passive: true });
        }
        document.addEventListener('pointerup', release, true);
        document.addEventListener('pointercancel', release, true);
        this.frameCleanups.push(() => {
            document.removeEventListener('pointerup', release, true);
            document.removeEventListener('pointercancel', release, true);
        });

        if (!movable) {
            const overlay = document.createElement('div');
            overlay.className = 'toolasha-combat-stats-overlay';
            overlay.style.cssText = `
                position: fixed;
                top: 0;
                left: 0;
                width: 100%;
                height: 100%;
                background: rgba(0, 0, 0, 0.7);
                z-index: 10000;
                display: flex;
                align-items: center;
                justify-content: center;
            `;
            overlay.appendChild(popup);
            // Close on overlay click
            overlay.onclick = (e) => {
                if (e.target === overlay) {
                    this.closePopup();
                }
            };
            markToolashaSurface(overlay, 'modal');
            document.body.appendChild(overlay);
            this.popup = overlay;
            return;
        }

        // The body scrolls, not the window, so the header and resize grip stay put and the chat picker can hang out
        Object.assign(popup.style, OPENING_SIZE, {
            position: 'fixed',
            left: '0px',
            top: `${Math.round(window.innerHeight * 0.05)}px`,
            zIndex: String(config.Z_FLOATING_PANEL ?? PANEL_Z_CAP),
            display: 'flex',
            flexDirection: 'column',
            overflow: 'visible',
            boxSizing: 'border-box',
        });
        header.style.flex = 'none';
        header.style.cursor = 'move';
        Object.assign(body.style, { flex: '1 1 auto', minHeight: '0', overflow: 'auto' });
        document.body.appendChild(popup);
        this.popup = popup;
    }

    /** Make a newly filled window movable and put it where it was left */
    placeFrame() {
        const { panel, title, movable } = this.frame;
        if (!movable) return;
        const header = title.parentElement;
        panel.style.left = `${Math.max(0, Math.round((window.innerWidth - panel.offsetWidth) / 2))}px`;

        this.frameCleanups.push(
            makeDraggable(panel, header, ({ left, top }) => {
                saveGeometry(GEOMETRY_KEY, { left: parseFloat(left), top: parseFloat(top) });
                this.fitHeight();
            }),
            makeResizable(panel, {
                minWidth: MIN_SIZE.width,
                minHeight: MIN_SIZE.height,
                onStart: () => Object.assign(panel.style, { maxWidth: 'none', maxHeight: 'none' }),
                onResize: (size) => saveGeometry(GEOMETRY_KEY, size),
                onReset: () => {
                    Object.assign(panel.style, OPENING_SIZE);
                    clearSize(GEOMETRY_KEY);
                    this.fitHeight();
                },
            })
        );
        // Also holds it inside the window when the window shrinks
        registerFloatingPanel(panel);
        bringPanelToFront(panel);
        const fit = () => this.fitHeight();
        window.addEventListener('resize', fit);
        this.frameCleanups.push(() => {
            window.removeEventListener('resize', fit);
            unregisterFloatingPanel(panel);
        });
        this.restorePlace(panel);
    }

    /**
     * Put the window back where and how big it was left
     * @param {HTMLElement} panel - The window just opened
     */
    async restorePlace(panel) {
        try {
            await restoreGeometry(panel, GEOMETRY_KEY, MIN_SIZE);
            if (this.frame?.panel !== panel) return;
            // A size chosen by hand is not held to the opening caps
            if (panel.style.height) panel.style.maxHeight = 'none';
            if (panel.style.width !== OPENING_SIZE.width) panel.style.maxWidth = 'none';
            this.fitHeight();
        } catch (error) {
            console.error('[Combat Stats] Restoring the window position failed:', error);
        }
    }

    /** Keep a window that has no size of its own from growing past the bottom edge as sections open */
    fitHeight() {
        const panel = this.frame?.panel;
        if (!panel || !this.frame.movable || panel.style.height) return;
        const room = window.innerHeight - panel.getBoundingClientRect().top - 8;
        panel.style.maxHeight = `${Math.max(MIN_SIZE.height, Math.round(room))}px`;
    }

    /**
     * Fill the header for the run on show
     * @param {Array} playerStats - Array of player statistics
     */
    drawToolbar(playerStats) {
        const { archived } = this.popupContext;
        const textColor = config.COLOR_TEXT_PRIMARY;
        const { title, toolbar: buttonContainer, closeButton } = this.frame;
        this.closeChatPopover();
        title.textContent = archived ? 'Combat Statistics — Archived Session' : 'Combat Statistics';
        buttonContainer.replaceChildren();

        // Which run: Live, or one from the archive. Only offered when there is
        // an archive to pick from — a picker with one option is furniture.
        if (this.sessions.length > 0) {
            const picker = document.createElement('select');
            picker.className = 'toolasha-combat-stats-session-picker';
            picker.classList.add('toolasha-select');
            picker.style.cssText = `
                background: #2a2a2a;
                color: ${textColor};
                border: 1px solid #4a4a4a;
                border-radius: 4px;
                padding: 5px 8px;
                font-size: 12px;
                max-width: 260px;
            `;

            const option = (value, label) => {
                const element = document.createElement('option');
                element.value = value;
                element.textContent = label;
                element.selected = this.viewing === value;
                picker.appendChild(element);
            };

            option('live', 'Live session');
            for (const session of this.sessions) option(session.key, this.describeArchivedSession(session));

            picker.onchange = async () => {
                this.viewing = picker.value;
                await this.showPopup();
            };
            buttonContainer.appendChild(picker);
        }

        const resetButton = document.createElement('button');
        resetButton.textContent = 'Reset Consumable Tracking';
        styleGameButton(resetButton, 'quiet');
        resetButton.onclick = async () => {
            if (confirm('Reset consumable tracking? This will clear all tracked consumption data and start fresh.')) {
                await combatStatsDataCollector.resetConsumableTracking();

                // Clear stale consumable data from the in-memory snapshot so the
                // reopened popup reflects the reset immediately (before the next
                // new_battle WS message recalculates everything).
                const cached = combatStatsDataCollector.getLatestData();
                if (cached?.players) {
                    for (const player of cached.players) {
                        if (player.consumables) {
                            for (const c of player.consumables) {
                                c.actualConsumed = 0;
                                c.consumed = 0;
                                c.consumedPerDay = 0;
                                c.consumptionRate = 0;
                                c.elapsedSeconds = 0;
                            }
                        }
                    }
                }

                // Rebuild popup in-place with fresh data
                await this.showPopup();
            }
        };

        // A plain-text copy of this run — live or archived alike — for pasting
        // into a guild chat or a bug report. Only offered when there is
        // something on the cards to copy.
        let copyButton = null;
        if (playerStats.length > 0) {
            copyButton = document.createElement('button');
            copyButton.textContent = '⧉ Copy';
            copyButton.title = 'Copy this session (all players) to the clipboard as text';
            styleGameButton(copyButton, 'quiet');
            copyButton.onclick = () => {
                const priceKey = resolveDisplayPriceKey();
                const useKMB = isAbbreviationEnabled();
                const formatNum = (num) =>
                    useKMB ? coinFormatter(Math.round(num)) : formatWithSeparator(Math.round(num));
                const header = archived
                    ? `Combat Statistics — Archived Session (${this.describeArchivedSession(archived)})`
                    : 'Combat Statistics — Live';
                const text = combatSessionText(this.playerStats, { header, priceKey, formatNum });

                if (!navigator.clipboard) return;
                navigator.clipboard
                    .writeText(text)
                    .then(() => {
                        copyButton.textContent = '✓ Copied';
                        setTimeout(() => (copyButton.textContent = '⧉ Copy'), 1200);
                    })
                    .catch((error) => console.error('[Combat Stats] Copy failed:', error));
            };
        }

        // Consumable tracking is a live measurement; resetting it from a view
        // of last night's run would read as editing the archive
        if (!archived) buttonContainer.appendChild(resetButton);
        if (copyButton) buttonContainer.appendChild(copyButton);
        const me = ownStats(playerStats);
        if (me) buttonContainer.appendChild(this.createChatControls(me, textColor));
        buttonContainer.appendChild(closeButton);
    }

    /**
     * Fill the body with the banners and player cards, keeping the scroll position and the opened sections
     * @param {Array} playerStats - Array of player statistics
     * @param {Object} context - `{archived, connectionInterrupted}`
     */
    drawCards(playerStats, { archived = null, connectionInterrupted = false } = {}) {
        const textColor = config.COLOR_TEXT_PRIMARY;
        const { body, scroller } = this.frame;
        const scrollTop = scroller.scrollTop;
        const open = [...body.querySelectorAll('[data-section][data-open="1"]')].map((el) => el.dataset.section);
        // Each card's drop list scrolls by itself
        const listTops = new Map(
            [...body.querySelectorAll('[data-drop-list]')].map((el) => [el.dataset.dropList, el.scrollTop])
        );
        this.playerStats = playerStats;
        // Its row is about to go, and a removed row never says the pointer left it
        this.hideChestTooltip();

        // Create player cards container
        const cardsContainer = document.createElement('div');
        cardsContainer.style.cssText = `
            display: flex;
            flex-wrap: wrap;
            gap: 20px;
            justify-content: center;
        `;

        // Create a card for each player
        for (const stats of playerStats) {
            const card = this.createPlayerCard(stats, textColor);
            cardsContainer.appendChild(card);
        }

        if (playerStats.length === 0) {
            const empty = document.createElement('div');
            empty.textContent = 'No live run measured yet — pick an archived session above.';
            empty.style.cssText = 'color: #888; padding: 20px; text-align: center;';
            cardsContainer.appendChild(empty);
        }

        const banners = [];
        if (archived) {
            // Headed as what it is, so an old run's figures are never mistaken
            // for the one in progress
            const banner = document.createElement('div');
            banner.className = 'toolasha-combat-stats-archived-banner';
            banner.textContent =
                `Archived session — ${this.describeArchivedSession(archived)}. ` +
                'Figures are this run’s final state, at today’s prices. Pick "Live session" to return.';
            banner.style.cssText = `
                margin-bottom: 15px;
                box-sizing: border-box;
                width: 0;
                min-width: 100%;
                padding: 8px 12px;
                border: 1px solid #6b5a1f;
                border-radius: 4px;
                background: rgba(255, 200, 60, 0.08);
                color: #e8c66c;
                font-size: 13px;
            `;
            banners.push(banner);
        }
        if (connectionInterrupted) {
            const banner = document.createElement('div');
            banner.className = 'toolasha-combat-stats-interrupted-banner';
            banner.textContent =
                'Connection was interrupted during this session. Some events may have been missed, ' +
                'so these numbers may be incomplete.';
            banner.style.cssText = `
                margin-bottom: 15px;
                box-sizing: border-box;
                width: 0;
                min-width: 100%;
                padding: 8px 12px;
                border: 1px solid #8a6a2a;
                border-radius: 4px;
                background: rgba(255, 200, 60, 0.08);
                color: #e8c66c;
                font-size: 13px;
            `;
            banners.push(banner);
        }
        body.replaceChildren(...banners, cardsContainer);

        // In page order, so a section holding another is open before the one inside it is looked for
        for (const key of open) {
            const row = [...body.querySelectorAll('[data-section]')].find((el) => el.dataset.section === key);
            if (row && row.dataset.open !== '1') row.click();
        }
        for (const list of body.querySelectorAll('[data-drop-list]')) {
            list.scrollTop = listTops.get(list.dataset.dropList) || 0;
        }
        scroller.scrollTop = scrollTop;
    }

    /**
     * The live tick: redraw the cards from the run in memory, without reading storage. Stands aside while the
     * redraw would take something from under the player.
     */
    redrawLive() {
        try {
            if (!this.popup || this.viewing !== 'live' || this.redrawWouldDisturb()) return;
            const combatData = combatStatsDataCollector.getLatestData();
            if (!combatData?.players?.length) return;

            const playerStats = calculateAllPlayerStats(combatData, this.liveDurationSeconds(combatData, true));
            const shown = this.popupContext.combatData;
            // Another run, zone or party: the archive list, the sim comparison and the header are all out of date
            const changed =
                !shown ||
                combatData.combatStartTime !== shown.combatStartTime ||
                combatData.actionHrid !== shown.actionHrid ||
                combatData.difficultyTier !== shown.difficultyTier ||
                playerStats.map((p) => p.name).join() !== this.playerStats.map((p) => p.name).join();
            if (changed) {
                this.showPopup({ redraw: (this.redrawCount = (this.redrawCount || 0) + 1) });
                return;
            }

            this.popupContext = { archived: null, combatData };
            this.drawCards(playerStats, {
                connectionInterrupted:
                    combatStatsDataCollector.isConnectionInterrupted() || combatData.connectionInterrupted === true,
            });
        } catch (error) {
            console.error('[Combat Stats] Redrawing the live run failed:', error);
        }
    }

    /**
     * @returns {boolean} Whether the player is hovering, pressing, choosing or selecting something in the window,
     *   or cannot see it at all
     */
    redrawWouldDisturb() {
        if (document.hidden || this.pointerHeld || this.chatPopover || this.chestTooltip) return true;
        if (this.hoveredNote?.isConnected) return true;
        if (Date.now() - this.scrolledAt < SCROLL_SETTLE_MS) return true;
        const { panel, toolbar } = this.frame;
        if (document.activeElement?.tagName === 'SELECT' && toolbar.contains(document.activeElement)) return true;
        const selection = window.getSelection?.();
        return !!selection && !selection.isCollapsed && panel.contains(selection.anchorNode);
    }

    /** Redraw the open popup when what its figures are priced from changes */
    watchPricing() {
        const redraw = () => {
            if (this.popup) return this.showPopup({ redraw: (this.redrawCount = (this.redrawCount || 0) + 1) });
            return undefined;
        };
        // The settings the expected-value calculator recomputes chest values for, a moment later
        const valueKeys = ['profitCalc_pricingMode', ...PATIENT_TICK_SETTING_KEYS, IRONCOW_VALUATION_SETTING];
        const onValueSetting = () => {
            this.awaitingValues = true;
            return redraw();
        };
        const unwatch = valueKeys.map((key) => config.onSettingChange(key, onValueSetting));
        unwatch.push(config.onSettingChange(KEY_PRICING_SETTING, redraw));
        // Only the recompute a setting change asked for: market price moves recompute the values too
        const onValues = () => {
            if (!this.awaitingValues) return undefined;
            this.awaitingValues = false;
            return redraw();
        };
        dataManager.on?.('expected_value_initialized', onValues);
        unwatch.push(() => dataManager.off?.('expected_value_initialized', onValues));
        this.pricingUnwatchers = unwatch;
    }

    /**
     * The "💬 Chat" button and its "▾" field picker.
     * @param {Object} stats - The player the button shares (this character)
     * @param {string} textColor
     * @returns {HTMLElement}
     */
    createChatControls(stats, textColor) {
        const group = document.createElement('span');
        group.className = 'toolasha-combat-chat-controls';
        group.style.cssText = 'position: relative; display: inline-flex;';

        const chatButton = document.createElement('button');
        chatButton.className = 'toolasha-combat-chat-btn';
        chatButton.textContent = '💬 Chat';
        chatButton.title =
            `Put ${stats.name}'s stats in the chat box — filled, not sent. ` +
            'Ctrl+click any player card to share that player instead.';
        styleGameButton(chatButton, 'quiet');
        chatButton.style.borderRadius = 'var(--radius-sm, 0.25rem) 0 0 var(--radius-sm, 0.25rem)';
        chatButton.onclick = () => this.shareStatsToChat(ownStats(this.playerStats) || stats, { button: chatButton });

        const caret = document.createElement('button');
        caret.className = 'toolasha-combat-chat-caret';
        caret.textContent = '▾';
        caret.title = 'Choose what the chat message includes';
        styleGameButton(caret, 'quiet');
        Object.assign(caret.style, {
            borderRadius: '0 var(--radius-sm, 0.25rem) var(--radius-sm, 0.25rem) 0',
            padding: '0 0.5rem',
            marginLeft: '1px',
        });
        caret.onclick = (event) => {
            event.stopPropagation();
            if (this.chatPopover) this.closeChatPopover();
            else this.openChatPopover(group, ownStats(this.playerStats) || stats, textColor);
        };

        group.appendChild(chatButton);
        group.appendChild(caret);
        return group;
    }

    /**
     * Open the field picker under the Chat button: checkboxes, a live preview and
     * a character count — or, with a custom template in use, a note saying so
     * and a way back to the checkboxes.
     * @param {HTMLElement} anchor - The controls group it hangs from
     * @param {Object} stats - The player being previewed
     * @param {string} textColor
     */
    openChatPopover(anchor, stats, textColor) {
        this.closeChatPopover();

        const popover = document.createElement('div');
        popover.className = 'toolasha-combat-chat-popover';
        popover.style.cssText = `
            position: absolute;
            top: calc(100% + 4px);
            right: 0;
            z-index: 10001;
            width: 320px;
            max-width: 80vw;
            background: ${GAME_FRAME.background};
            border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius};
            padding: 10px;
            font-size: 12px;
            color: ${textColor};
            text-align: left;
            box-shadow: ${GAME_FRAME.boxShadow};
        `;
        popover.onclick = (event) => event.stopPropagation();
        // It hangs in the header, which drags the window: a press here selects the preview instead
        popover.dataset.dragIgnore = '';
        popover.style.cursor = 'auto';

        const preview = document.createElement('div');
        preview.className = 'toolasha-combat-chat-preview';
        preview.style.cssText = `
            margin-top: 8px;
            padding: 6px;
            background: #111;
            border: 1px solid #333;
            border-radius: 4px;
            font-family: monospace;
            word-break: break-word;
            white-space: pre-wrap;
        `;
        const counter = document.createElement('div');
        counter.className = 'toolasha-combat-chat-count';
        counter.style.cssText = 'margin-top: 4px; color: #999; text-align: right;';

        const refresh = () => {
            // The builder already trims to the game's own limit, so this is
            // what actually lands in chat — not a raw length nobody can act on
            const text = this.buildChatMessageFor(stats);
            preview.textContent = text;
            const bytes = utf8Length(text);
            const budget = chatBudgetBytes();
            counter.textContent = `${bytes} / ${budget} bytes`;
            counter.style.color = bytes > budget ? config.getSetting('color_loss') || '#f87171' : '#999';
        };

        if (this.effectiveChatTemplate()) {
            const note = document.createElement('div');
            note.className = 'toolasha-combat-chat-template-note';
            note.textContent =
                'A custom chat template is in use (Settings → Combat Statistics: Chat message format), ' +
                'so it decides what the message says.';
            const reset = document.createElement('button');
            reset.className = 'toolasha-combat-chat-use-fields';
            reset.textContent = 'Use checkboxes instead (resets the template)';
            styleGameButton(reset, 'quiet', true);
            reset.style.marginTop = '6px';
            reset.onclick = () => {
                config.setSettingValue('combatStatsChatMessage', chatTemplateDefault());
                // The flag, not today's text equality, is what keeps the checkboxes
                // winning later even if a future build changes the default text.
                this.chatUseCheckboxes = true;
                this.saveChatUseCheckboxes(true);
                this.openChatPopover(anchor, ownStats(this.playerStats) || stats, textColor);
            };
            popover.appendChild(note);
            popover.appendChild(reset);
        } else {
            const list = document.createElement('div');
            list.style.cssText = 'display: grid; grid-template-columns: 1fr 1fr; gap: 3px 10px;';
            const selected = new Set(this.chatFields || normalizeChatFields(null));

            for (const field of COMBAT_CHAT_FIELDS) {
                const label = document.createElement('label');
                label.style.cssText = 'display: flex; align-items: center; gap: 4px; cursor: pointer;';
                const box = document.createElement('input');
                box.type = 'checkbox';
                box.dataset.field = field.key;
                box.checked = selected.has(field.key);
                box.onchange = () => {
                    if (box.checked) selected.add(field.key);
                    else selected.delete(field.key);
                    // Schema order, so the message reads the same however it was ticked
                    this.chatFields = COMBAT_CHAT_FIELDS.map((f) => f.key).filter((key) => selected.has(key));
                    this.saveChatFields(this.chatFields);
                    refresh();
                };
                label.appendChild(box);
                label.appendChild(document.createTextNode(field.label));
                list.appendChild(label);
            }

            const hint = document.createElement('div');
            hint.style.cssText = 'margin-top: 6px; color: #999;';
            hint.textContent = 'Saved for this character. Fields with no data right now are left out.';
            popover.appendChild(list);
            popover.appendChild(hint);
        }

        popover.appendChild(preview);
        popover.appendChild(counter);
        refresh();

        anchor.appendChild(popover);
        this.chatPopover = popover;
    }

    /** Close the field picker, if open */
    closeChatPopover() {
        if (this.chatPopover) {
            this.chatPopover.remove();
            this.chatPopover = null;
        }
    }

    /**
     * Get the current items sprite URL from the DOM
     * Extracts the sprite URL with webpack hash from an existing item icon
     * @returns {string|null} Items sprite URL or null if not found
     */
    getItemsSpriteUrl() {
        // Find any existing item icon in the DOM
        const itemIcon = document.querySelector('use[href*="items_sprite"]');
        if (!itemIcon) {
            return null;
        }

        const href = itemIcon.getAttribute('href');
        // Extract just the sprite URL without the #symbol part
        // e.g., "/static/media/items_sprite.53ef17dc.svg#coin" → "/static/media/items_sprite.53ef17dc.svg"
        return href ? href.split('#')[0] : null;
    }

    /**
     * Clone a symbol from the document into a defs element
     * @param {string} symbolId - Symbol ID to clone
     * @param {SVGDefsElement} defsElement - Defs element to append to
     * @returns {boolean} True if successful
     */
    cloneSymbolToDefs(symbolId, defsElement) {
        // Check if already cloned
        if (defsElement.querySelector(`symbol[id="${symbolId}"]`)) {
            return true;
        }

        // Find symbol in document
        const symbol = document.querySelector(`symbol[id="${symbolId}"]`);
        if (!symbol) {
            return false;
        }

        // Clone and append
        const clonedSymbol = symbol.cloneNode(true);
        defsElement.appendChild(clonedSymbol);
        return true;
    }

    /**
     * Create a player statistics card
     * @param {Object} stats - Player statistics
     * @param {string} textColor - Text color
     * @returns {HTMLElement} Card element
     */
    createPlayerCard(stats, textColor) {
        const card = document.createElement('div');
        card.dataset.card = stats.name;
        card.style.cssText = `
            background: #2a2a2a;
            border: 2px solid #4a4a4a;
            border-radius: 8px;
            padding: 15px;
            min-width: 300px;
            max-width: 400px;
            cursor: pointer;
        `;

        // Add Ctrl+Click handler to share to chat
        card.title = `Ctrl+click to put ${stats.name}'s stats in the chat box (not sent)`;
        card.onclick = (e) => {
            if (e.ctrlKey || e.metaKey) {
                this.shareStatsToChat(stats);
                e.stopPropagation();
            }
        };

        // Player name
        const nameHeader = document.createElement('div');
        nameHeader.textContent = stats.name;
        nameHeader.style.cssText = `
            font-size: 20px;
            font-weight: bold;
            margin-bottom: 15px;
            text-align: center;
            color: ${textColor};
            border-bottom: 1px solid #4a4a4a;
            padding-bottom: 8px;
        `;

        // Statistics rows
        // Use K/M/B formatting if enabled, otherwise use separators
        const useKMB = isAbbreviationEnabled();
        const formatNum = (num) => (useKMB ? coinFormatter(Math.round(num)) : formatWithSeparator(Math.round(num)));
        const formatNumDecimals = (num) =>
            useKMB
                ? coinFormatter(Math.round(num))
                : new Intl.NumberFormat('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 }).format(num);

        const priceKey = resolveDisplayPriceKey();
        // Key costs follow the key pricing setting, not the profit pricing mode
        const keyPriceKey = getKeyPricingMode();

        // Chest EVs scaled by the player's own measured luck must say so on
        // every figure that carries them — income, and the profit built on it
        const luckNote = stats.chestLuckAdjustments?.length
            ? stats.chestLuckAdjustments.map(describeLuckAdjustment).join('\n')
            : null;

        const burnLine = this.burnVsSimLine(stats);

        // A consumable with no quote costs nothing in the totals below; say so on every figure it flatters
        const unpriced = unpricedConsumableCount(stats);
        const unpricedNote = unpriced
            ? `${unpriced} consumable${unpriced === 1 ? ' has' : 's have'} no market price and ${
                  unpriced === 1 ? 'is' : 'are'
              } left out of this figure.`
            : null;

        // A key nothing prices has no row, so the profit is where its missing cost is said
        const unpricedKeys = unpricedKeyCount(stats);
        const keyNote = unpricedKeys
            ? `${unpricedKeys} key type${unpricedKeys === 1 ? ' has' : 's have'} no price and ${
                  unpricedKeys === 1 ? 'is' : 'are'
              } left out of this figure.`
            : null;

        // A drop with no quote on this side is missing from the income; the same rule as for consumables
        const unpricedDrops = stats.unpricedDrops?.[priceKey] || 0;
        const dropNote = unpricedDrops
            ? `${unpricedDrops} drop type${unpricedDrops === 1 ? ' is' : 's are'} not fully priced, so this figure ` +
              'leaves some value out.'
            : null;
        const incomeNote = [luckNote, dropNote].filter(Boolean).join('\n') || null;

        const statsRows = [
            { label: 'Duration', value: stats.durationFormatted || '0s' },
            { label: 'Encounters/Hour', value: formatNum(stats.encountersPerHour) },
            {
                label: 'Income',
                value: formatNum(stats.income[priceKey]),
                note: incomeNote,
                ...(stats.isDungeonRun && stats.incomeBreakdown?.length > 0
                    ? { expandable: true, incomeBreakdown: stats.incomeBreakdown }
                    : {}),
            },
            { label: 'Daily Income', value: `${formatNum(stats.dailyIncome[priceKey])}/d`, note: incomeNote },
            {
                label: 'Consumable Costs',
                value: formatNumDecimals(stats.consumableCosts?.[priceKey] ?? 0),
                color: '#ff6b6b',
                note: unpricedNote,
                expandable: true,
                breakdown: stats.consumableBreakdown,
            },
            {
                label: 'Daily Consumable Costs',
                value: `${formatNumDecimals(stats.dailyConsumableCosts)}/d`,
                color: '#ff6b6b',
                note: unpricedNote,
                expandable: true,
                breakdown: stats.consumableBreakdown,
                isDaily: true,
            },
            // What the run ate against what the sim assumed it would. Sits under
            // the consumable costs because that is the figure it qualifies, and
            // above the profit line that inherits the same error.
            ...(burnLine
                ? [
                      {
                          label: 'Consumables vs sim',
                          value: burnLine.text,
                          color: burnLine.color,
                          note: burnLine.note,
                      },
                  ]
                : []),
            ...(stats.keyBreakdown && stats.keyBreakdown.length > 0
                ? [
                      {
                          label: 'Key Costs',
                          value: `${stats.keyCosts.estimated ? '~' : ''}${formatNum(stats.keyCosts[keyPriceKey])}`,
                          color: '#ff6b6b',
                          note: keyNote,
                          expandable: true,
                          breakdown: stats.keyBreakdown,
                          hideTrackingNote: true,
                          showKeyPricingNote: true,
                      },
                      {
                          label: 'Daily Key Costs',
                          value: `${stats.keyCosts.estimated ? '~' : ''}${formatNum(stats.dailyKeyCosts)}/d`,
                          color: '#ff6b6b',
                          note: keyNote,
                          expandable: true,
                          breakdown: stats.keyBreakdown,
                          isDaily: true,
                          hideTrackingNote: true,
                          showKeyPricingNote: true,
                      },
                  ]
                : []),
            {
                label: 'Daily Profit',
                value: `${formatNum(stats.dailyProfit[priceKey])}/d`,
                color: stats.dailyProfit[priceKey] >= 0 ? '#51cf66' : '#ff6b6b',
                note: [incomeNote, unpricedNote, keyNote].filter(Boolean).join('\n') || null,
            },
            { label: 'Total EXP', value: formatNum(stats.totalExp) },
            { label: 'EXP/hour', value: `${formatNum(stats.expPerHour)}/h` },
            { label: 'Death Count', value: `${stats.deathCount}` },
            { label: 'Deaths/hr', value: `${stats.deathsPerHour.toFixed(2)}/h` },
        ];

        const statsContainer = document.createElement('div');
        statsContainer.style.cssText = 'margin-bottom: 15px;';

        for (const row of statsRows) {
            const rowDiv = document.createElement('div');
            rowDiv.style.cssText = `
                display: flex;
                justify-content: space-between;
                margin-bottom: 5px;
                font-size: 14px;
            `;

            const label = document.createElement('span');
            label.textContent = row.label + ':';
            label.style.color = textColor;

            const value = document.createElement('span');
            value.textContent = row.value;
            value.style.color = row.color || textColor;

            // A figure adjusted by measured luck is marked, never silent
            if (row.note) {
                value.textContent += ' *';
                rowDiv.title = row.note;
            }

            // Add expandable indicator if applicable
            if (row.expandable) {
                // What `drawCards` reopens it by
                rowDiv.dataset.section = `${stats.name}|${row.label}`;
                rowDiv.style.cursor = 'pointer';
                rowDiv.style.userSelect = 'none';
                label.textContent = '▶ ' + row.label + ':';

                let isExpanded = false;
                let breakdownDiv = null;

                rowDiv.onclick = () => {
                    isExpanded = !isExpanded;
                    rowDiv.dataset.open = isExpanded ? '1' : '';
                    label.textContent = (isExpanded ? '▼ ' : '▶ ') + row.label + ':';

                    if (isExpanded) {
                        // Create breakdown
                        breakdownDiv = document.createElement('div');
                        // width: 0 with a min-width keeps the table out of the card's own width, so opening it
                        // never widens the card. A table too wide to squeeze scrolls inside itself
                        breakdownDiv.style.cssText = `
                            box-sizing: border-box;
                            width: 0;
                            min-width: calc(100% - 20px);
                            overflow-x: auto;
                            margin-left: 20px;
                            margin-top: 5px;
                            margin-bottom: 10px;
                            padding: 10px;
                            background: #1a1a1a;
                            border-left: 2px solid #4a4a4a;
                            font-size: 13px;
                        `;

                        if (row.incomeBreakdown) {
                            // Five columns have to fit a 300px card, so this section indents less
                            breakdownDiv.style.marginLeft = '4px';
                            breakdownDiv.style.padding = '10px 6px';
                            breakdownDiv.style.minWidth = 'calc(100% - 4px)';

                            // Pricing mode label
                            const pricingMode = config.getSettingValue('profitCalc_pricingMode') || 'hybrid';
                            const pricingNote = document.createElement('div');
                            pricingNote.style.cssText = `
                                margin-bottom: 8px;
                                font-size: 12px;
                                color: #aaa;
                            `;
                            pricingNote.textContent = `Pricing: ${config.getPricingModeDisplayLabel(pricingMode)}`;
                            breakdownDiv.appendChild(pricingNote);

                            // Column header
                            // One grid for all rows, so the columns are as wide as their widest figure
                            // and the name takes what is left
                            const incomeGrid = document.createElement('div');
                            incomeGrid.style.cssText = `
                                display: grid;
                                grid-template-columns: minmax(0, 1fr) auto auto auto;
                                column-gap: 6px;
                                font-size: 12px;
                            `;
                            breakdownDiv.appendChild(incomeGrid);

                            const incomeHeader = document.createElement('div');
                            incomeHeader.style.cssText = `
                                ${SUBGRID_ROW}
                                font-weight: bold;
                                margin-bottom: 5px;
                                padding-bottom: 5px;
                                border-bottom: 1px solid #4a4a4a;
                                color: ${textColor};
                            `;
                            incomeHeader.innerHTML = `
                                <span>Chest</span>
                                <span style="text-align: right;">Qty</span>
                                <span style="text-align: right;">EV Each</span>
                                <span style="text-align: right;">Total EV</span>
                            `;
                            incomeGrid.appendChild(incomeHeader);

                            // One row per chest type
                            for (const chest of row.incomeBreakdown) {
                                const chestRow = document.createElement('div');
                                chestRow.style.cssText = `
                                    ${SUBGRID_ROW}
                                    margin-bottom: 3px;
                                    color: ${textColor};
                                    cursor: pointer;
                                    user-select: none;
                                `;
                                // A content with no price, or only a guessed one, is left out of the figures
                                const chestMark = valueMark({ minimum: chest.minimum });
                                let chestExpanded = false;
                                let chestBreakdownDiv = null;

                                const nameCell = document.createElement('span');
                                nameCell.style.overflowWrap = 'break-word';
                                nameCell.textContent = `▶ ${chest.itemName}`;
                                const countCell = document.createElement('span');
                                countCell.style.textAlign = 'right';
                                setShortNumber(countCell, chest.count);
                                const evCell = document.createElement('span');
                                evCell.style.textAlign = 'right';
                                setShortNumber(evCell, chest.evPerChest, chestMark.prefix);
                                const totalCell = document.createElement('span');
                                totalCell.style.textAlign = 'right';
                                setShortNumber(totalCell, chest.totalValue, chestMark.prefix);
                                if (chestMark.title) chestRow.title = chestMark.title;

                                // Marked, never silent: this EV is the drop
                                // table's scaled by the player's measured luck
                                if (chest.luckAdjustment) {
                                    evCell.textContent += '*';
                                    const luckNote = describeLuckAdjustment({
                                        itemName: chest.itemName,
                                        ...chest.luckAdjustment,
                                    });
                                    chestRow.title = [luckNote, chestMark.title].filter(Boolean).join('\n');
                                }

                                // A cell's own hover would hide the row's note, so it carries both
                                if (chestRow.title) {
                                    for (const cell of [countCell, evCell, totalCell]) {
                                        cell.title = `${cell.title}\n${chestRow.title}`;
                                    }
                                }

                                chestRow.appendChild(nameCell);
                                chestRow.appendChild(countCell);
                                chestRow.appendChild(evCell);
                                chestRow.appendChild(totalCell);

                                chestRow.dataset.section = `${stats.name}|${row.label}|${chest.itemName}`;
                                chestRow.onclick = (e) => {
                                    e.stopPropagation();
                                    chestExpanded = !chestExpanded;
                                    chestRow.dataset.open = chestExpanded ? '1' : '';
                                    nameCell.textContent = `${chestExpanded ? '▼' : '▶'} ${chest.itemName}`;
                                    if (chestExpanded) {
                                        chestBreakdownDiv = document.createElement('div');
                                        chestBreakdownDiv.style.cssText = `
                                            display: grid;
                                            grid-template-columns: minmax(0, 1fr) repeat(4, auto);
                                            grid-column: 1 / -1;
                                            align-content: start;
                                            column-gap: 4px;
                                            margin-top: 4px;
                                            margin-bottom: 8px;
                                            padding: 6px 3px;
                                            background: #111;
                                            border-left: 2px solid #4a4a4a;
                                            font-size: 11px;
                                            color: ${textColor};
                                        `;
                                        const subHeader = document.createElement('div');
                                        subHeader.style.cssText = `
                                            ${SUBGRID_ROW}
                                            font-weight: bold;
                                            margin-bottom: 4px;
                                            padding-bottom: 4px;
                                            border-bottom: 1px solid #3a3a3a;
                                        `;
                                        subHeader.innerHTML = `
                                            <span>Item</span>
                                            <span style="text-align: right;">Rate</span>
                                            <span style="text-align: right;">Qty</span>
                                            <span style="text-align: right;">@</span>
                                            <span style="text-align: right;">EV</span>
                                        `;
                                        chestBreakdownDiv.appendChild(subHeader);
                                        for (const drop of chest.drops) {
                                            // Priced from the game's value map: shown, but not in the total below
                                            const guess = drop.estimated || drop.estimatedCount > 0 ? '~' : '';
                                            const dropRow = document.createElement('div');
                                            dropRow.style.cssText = `
                                                ${SUBGRID_ROW}
                                                margin-bottom: 2px;
                                            `;
                                            dropRow.innerHTML = `
                                                <span style="overflow-wrap: break-word;">${drop.itemName}</span>
                                                <span style="text-align: right;">${formatPercentage(drop.dropRate, Number.isInteger(+(drop.dropRate * 100).toFixed(6)) ? 0 : 1)}</span>
                                                <span style="text-align: right;">${drop.avgCount >= 10000 ? formatKMB(drop.avgCount) : drop.avgCount.toFixed(drop.avgCount >= 100 ? 0 : 2)}</span>
                                                <span style="text-align: right;" title="${drop.hasPriceData ? formatWithSeparator(Math.round(drop.priceEach)) : ''}">${drop.hasPriceData ? guess + shortNumber(drop.priceEach) : '—'}</span>
                                                <span style="text-align: right;" title="${drop.hasPriceData ? formatWithSeparator(Math.round(drop.expectedValue)) : ''}">${drop.hasPriceData ? guess + shortNumber(drop.expectedValue) : '—'}</span>
                                            `;
                                            chestBreakdownDiv.appendChild(dropRow);
                                        }
                                        const evTotalRow = document.createElement('div');
                                        evTotalRow.style.cssText = `
                                            margin-top: 4px;
                                            padding-top: 4px;
                                            border-top: 1px solid #3a3a3a;
                                            font-weight: bold;
                                            ${SUBGRID_ROW}
                                        `;
                                        // The drop rows above sum to the drop-table EV; the total is
                                        // that sum scaled by the measured ratio, and says so
                                        evTotalRow.innerHTML = `
                                            <span style="grid-column: 1 / span 4;">Total${chest.luckAdjustment ? ' (luck-adjusted)' : ''}${chest.drops.some((drop) => drop.estimated || drop.estimatedCount > 0) ? ' (without ~ prices)' : ''}</span>
                                            <span style="text-align: right;" title="${formatWithSeparator(Math.round(chest.evPerChest))}">${chestMark.prefix}${shortNumber(chest.evPerChest)}${chest.luckAdjustment ? '*' : ''}</span>
                                        `;
                                        chestBreakdownDiv.appendChild(evTotalRow);
                                        chestRow.after(chestBreakdownDiv);
                                    } else if (chestBreakdownDiv) {
                                        chestBreakdownDiv.remove();
                                        chestBreakdownDiv = null;
                                    }
                                };

                                incomeGrid.appendChild(chestRow);
                            }

                            // Grand total
                            const incomeTotalRow = document.createElement('div');
                            incomeTotalRow.style.cssText = `
                                ${SUBGRID_ROW}
                                margin-top: 5px;
                                padding-top: 5px;
                                border-top: 1px solid #4a4a4a;
                                font-weight: bold;
                                color: ${textColor};
                            `;
                            incomeTotalRow.innerHTML = `
                                <span style="grid-column: 1 / span 3;">Total</span>
                                <span style="text-align: right;" title="${formatWithSeparator(Math.round(stats.income[priceKey]))}">${shortNumber(stats.income[priceKey])}</span>
                            `;
                            incomeGrid.appendChild(incomeTotalRow);
                        } else if (row.breakdown && row.breakdown.length > 0) {
                            // Add key pricing note if applicable
                            if (row.showKeyPricingNote) {
                                const keyPricing = resolveKeyPricing();
                                const keyPricingNote = document.createElement('div');
                                keyPricingNote.style.cssText = `
                                    font-size: 11px;
                                    color: #aaa;
                                    margin-bottom: 6px;
                                `;
                                // Neither basis picks the cheaper route (see `describeKeyCost`):
                                // a market setting charges the market price even where crafting
                                // undercuts it, the craft setting the other way round, and each
                                // takes the other route only when its own has no price.
                                const side = keyPricing.priceSide === 'bid' ? 'Bid (patient buy)' : 'Ask (instant buy)';
                                keyPricingNote.textContent =
                                    keyPricing.basis === 'craft'
                                        ? `Pricing: ${side} · each key costed at what it costs you to craft one`
                                        : `Pricing: ${side} · each key costed at its market price, or its crafting cost where it has none`;
                                breakdownDiv.appendChild(keyPricingNote);
                            }

                            // Add header
                            const header = document.createElement('div');
                            header.style.cssText = `
                                display: grid;
                                grid-template-columns: 2fr 1fr 1fr 1fr;
                                gap: 10px;
                                font-weight: bold;
                                margin-bottom: 5px;
                                padding-bottom: 5px;
                                border-bottom: 1px solid #4a4a4a;
                                color: ${textColor};
                            `;
                            header.innerHTML = `
                                <span>Item</span>
                                <span style="text-align: right;">Consumed</span>
                                <span style="text-align: right;">Price</span>
                                <span style="text-align: right;">Cost</span>
                            `;
                            breakdownDiv.appendChild(header);

                            // Add each item
                            for (const item of row.breakdown) {
                                const itemRow = document.createElement('div');
                                itemRow.style.cssText = `
                                    display: grid;
                                    grid-template-columns: 2fr 1fr 1fr 1fr;
                                    gap: 10px;
                                    margin-bottom: 3px;
                                    color: ${textColor};
                                `;

                                // For daily: use MCS-style consumedPerDay directly
                                // For total: show actual quantities and costs for this session
                                const displayQty = row.isDaily ? item.consumedPerDay : item.count;

                                const displayPrice = item.pricePerItem; // Price stays the same
                                // A key costed from value-map materials is an estimate, not a quote
                                const guess = item.keyCost?.estimated ? '~' : '';

                                // No quote is not a price of 0: show a dash, and cost nothing as the totals do
                                const displayCost = row.isDaily
                                    ? item.consumedPerDay * (item.pricePerItem ?? 0)
                                    : item.totalCost;

                                itemRow.innerHTML = `
                                    <span>${item.itemName}</span>
                                    <span style="text-align: right;">${formatNum(displayQty)}</span>
                                    <span style="text-align: right;">${displayPrice === null ? '—' : `${guess}${formatNum(displayPrice)}`}</span>
                                    <span style="text-align: right; color: #ff6b6b;">${guess}${formatNum(displayCost)}</span>
                                `;
                                breakdownDiv.appendChild(itemRow);

                                // Keys have two prices — the market's and the
                                // recipe's. The row above shows the one that
                                // was used; this says what the other was.
                                const keyNote = item.keyCost
                                    ? formatKeyCostNote(item.keyCost, { formatNumber: formatNum })
                                    : '';
                                if (keyNote) {
                                    const keyNoteDiv = document.createElement('div');
                                    keyNoteDiv.style.cssText = `
                                        font-size: 11px;
                                        color: #aaa;
                                        margin: -1px 0 5px 0;
                                        padding-left: 8px;
                                    `;
                                    keyNoteDiv.textContent = keyNote;
                                    breakdownDiv.appendChild(keyNoteDiv);
                                }
                            }

                            // Add total row
                            const totalRow = document.createElement('div');
                            totalRow.style.cssText = `
                                display: grid;
                                grid-template-columns: 2fr 1fr 1fr 1fr;
                                gap: 10px;
                                margin-top: 5px;
                                padding-top: 5px;
                                border-top: 1px solid #4a4a4a;
                                font-weight: bold;
                                color: ${textColor};
                            `;
                            totalRow.innerHTML = `
                                <span>Total</span>
                                <span></span>
                                <span></span>
                                <span style="text-align: right; color: #ff6b6b;">${row.value}</span>
                            `;
                            breakdownDiv.appendChild(totalRow);

                            // Add tracking info note (consumables only)
                            if (row.breakdown.length > 0 && !row.hideTrackingNote) {
                                const trackingNote = document.createElement('div');
                                trackingNote.style.cssText = `
                                    margin-top: 8px;
                                    padding-top: 8px;
                                    border-top: 1px solid #3a3a3a;
                                    font-size: 11px;
                                    color: #888;
                                    font-style: italic;
                                `;

                                // Format tracking duration
                                const formatTrackingDuration = (seconds) => {
                                    if (seconds < 60) return `${seconds}s`;
                                    if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
                                    if (seconds < 86400) {
                                        const h = Math.floor(seconds / 3600);
                                        const m = Math.floor((seconds % 3600) / 60);
                                        return m > 0 ? `${h}h ${m}m` : `${h}h`;
                                    }
                                    // Days
                                    const d = Math.floor(seconds / 86400);
                                    const h = Math.floor((seconds % 86400) / 3600);
                                    if (d >= 30) {
                                        const months = Math.floor(d / 30);
                                        const days = d % 30;
                                        return days > 0 ? `${months}mo ${days}d` : `${months}mo`;
                                    }
                                    return h > 0 ? `${d}d ${h}h` : `${d}d`;
                                };

                                // Display tracking info with MCS-style calculation note
                                const firstItem = row.breakdown[0];
                                const trackingDuration = Math.floor(firstItem.elapsedSeconds || 0);
                                const hasActualData = firstItem.actualConsumed > 0;

                                if (!hasActualData) {
                                    trackingNote.textContent = `📊 Tracked ${formatTrackingDuration(trackingDuration)} - No consumption yet (rate decreases over time)`;
                                } else {
                                    trackingNote.textContent = `📊 Rate measured over ${formatTrackingDuration(trackingDuration)} (90% actual + 10% baseline). Consumed = rate × run duration. Remaining = inventory ÷ rate.`;
                                }

                                breakdownDiv.appendChild(trackingNote);
                            }
                        } else if (breakdownDiv) {
                            breakdownDiv.textContent = 'No consumables used';
                            breakdownDiv.style.color = '#888';
                        }

                        rowDiv.after(breakdownDiv);
                    } else if (breakdownDiv) {
                        // Collapse - remove breakdown
                        breakdownDiv.remove();
                        breakdownDiv = null;
                    }
                };
            }

            rowDiv.appendChild(label);
            rowDiv.appendChild(value);
            statsContainer.appendChild(rowDiv);
        }

        // Drop list
        if (stats.lootList && stats.lootList.length > 0) {
            const dropHeader = document.createElement('div');
            dropHeader.textContent = 'Drops';
            dropHeader.style.cssText = `
                font-weight: bold;
                margin-top: 10px;
                margin-bottom: 5px;
                color: ${textColor};
                border-top: 1px solid #4a4a4a;
                padding-top: 8px;
            `;

            const dropList = document.createElement('div');
            dropList.dataset.dropList = stats.name;
            // As the breakdowns: long item names wrap rather than widen the card
            dropList.style.cssText = `
                box-sizing: border-box;
                width: 0;
                min-width: 100%;
                font-size: 13px;
                max-height: 200px;
                overflow-y: auto;
                padding-right: 5px;
            `;

            // Get current items sprite URL from DOM (to handle webpack hash changes)
            const itemsSpriteUrl = this.getItemsSpriteUrl();

            // Show ALL items with icons
            for (const item of stats.lootList) {
                const itemDiv = document.createElement('div');
                itemDiv.style.cssText = `
                    margin-bottom: 3px;
                    display: flex;
                    align-items: center;
                    gap: 5px;
                `;

                // Create item icon
                if (item.itemHrid && itemsSpriteUrl) {
                    const iconSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
                    iconSvg.setAttribute('width', '16');
                    iconSvg.setAttribute('height', '16');
                    iconSvg.style.flexShrink = '0';

                    // Determine icon name based on HRID type
                    let iconName;
                    if (item.itemHrid.startsWith('/items/')) {
                        // Regular items: /items/cheese → cheese
                        iconName = item.itemHrid.split('/').pop();
                    } else if (item.itemHrid.startsWith('/ability_books/')) {
                        // Ability books: /ability_books/fireball → ability_book
                        iconName = 'ability_book';
                    } else if (item.itemHrid === '/consumables/coin') {
                        // Coins: /consumables/coin → coin
                        iconName = 'coin';
                    } else {
                        // Other types: extract last part of HRID
                        iconName = item.itemHrid.split('/').pop();
                    }

                    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
                    use.setAttribute('href', `${itemsSpriteUrl}#${iconName}`);
                    iconSvg.appendChild(use);

                    itemDiv.appendChild(iconSvg);
                }

                // Create text content with KMB formatting
                const textSpan = document.createElement('span');
                const rarityColor = this.getRarityColor(item.rarity);
                textSpan.innerHTML = `<span style="color: ${textColor};">${formatNum(item.count)}</span> <span style="color: ${rarityColor};">× ${item.itemName}</span>`;
                itemDiv.appendChild(textSpan);

                // Attach EV tooltip for openable containers (chests, crates, etc.)
                if (
                    expectedValueCalculator.isInitialized &&
                    expectedValueCalculator.getCachedValue(item.itemHrid) !== null
                ) {
                    itemDiv.style.cursor = 'help';
                    itemDiv.addEventListener('mouseenter', () => this.showChestTooltip(itemDiv, item.itemHrid));
                    itemDiv.addEventListener('mouseleave', () => this.hideChestTooltip());
                }

                dropList.appendChild(itemDiv);
            }

            statsContainer.appendChild(dropHeader);
            statsContainer.appendChild(dropList);
        }

        // Assemble card
        card.appendChild(nameHeader);
        card.appendChild(statsContainer);

        return card;
    }

    /**
     * Get color for item rarity
     * @param {number} rarity - Item rarity
     * @returns {string} Color hex code
     */
    getRarityColor(rarity) {
        switch (rarity) {
            case 6:
                return '#64dbff'; // Mythic
            case 5:
                return '#ff8888'; // Legendary
            case 4:
                return '#ffa844'; // Epic
            case 3:
                return '#e586ff'; // Rare
            case 2:
                return '#a9d5ff'; // Uncommon
            case 1:
                return '#b9f1be'; // Common
            default:
                return '#b4b4b4'; // Normal
        }
    }

    /**
     * Build HTML for chest tooltip matching the inventory EV tooltip format
     * @param {string} itemHrid - Item HRID
     * @returns {string} HTML string
     */
    buildChestTooltipHTML(itemHrid) {
        const evData = expectedValueCalculator.isInitialized
            ? expectedValueCalculator.calculateExpectedValue(itemHrid)
            : null;
        if (!evData) return null;

        const formatPrice = (val) => formatKMB(Math.round(val));
        const showDropsSetting = config.getSettingValue('expectedValue_showDrops', 'All');

        let html = `<div style="font-weight:bold;margin-bottom:4px;">EXPECTED VALUE</div>`;
        html += `<div style="font-size:0.9em;margin-left:8px;">`;
        html += `<div style="color:${config.COLOR_TOOLTIP_PROFIT};font-weight:bold;">Expected Return: ${formatPrice(evData.expectedValue)}</div>`;
        html += `</div>`;

        if (showDropsSetting !== 'None' && evData.drops.length > 0) {
            html += `<div style="border-top:1px solid rgba(255,255,255,0.2);margin:8px 0;"></div>`;

            let dropsToShow = evData.drops;
            let headerLabel = 'All Drops';
            if (showDropsSetting === 'Top 5') {
                dropsToShow = evData.drops.slice(0, 5);
                headerLabel = 'Top 5 Drops';
            } else if (showDropsSetting === 'Top 10') {
                dropsToShow = evData.drops.slice(0, 10);
                headerLabel = 'Top 10 Drops';
            }

            html += `<div style="font-weight:bold;margin-bottom:4px;">${headerLabel} (${evData.drops.length} total):</div>`;
            html += `<div style="font-size:0.9em;margin-left:8px;">`;

            for (const drop of dropsToShow) {
                if (!drop.hasPriceData) {
                    html += `<div style="color:${config.COLOR_TEXT_SECONDARY};">• ${drop.itemName} (${formatPercentage(drop.dropRate, 2)}): ${drop.avgCount.toFixed(2)} avg → No price data</div>`;
                } else {
                    const dropRatePercent = formatPercentage(drop.dropRate, 2);
                    html += `<div>• ${drop.itemName} (${dropRatePercent}): ${drop.avgCount.toFixed(2)} avg → ${formatPrice(drop.expectedValue)}</div>`;
                }
            }

            html += `</div>`;
            html += `<div style="border-top:1px solid rgba(255,255,255,0.2);margin:4px 0;"></div>`;
            html += `<div style="font-size:0.9em;margin-left:8px;font-weight:bold;">Total from ${evData.drops.length} drops: ${formatPrice(evData.expectedValue)}</div>`;
        }

        return html;
    }

    /**
     * Show chest EV tooltip near a drop list item
     * @param {HTMLElement} itemDiv - The hovered item element
     * @param {string} itemHrid - Item HRID
     */
    showChestTooltip(itemDiv, itemHrid) {
        this.hideChestTooltip();

        const html = this.buildChestTooltipHTML(itemHrid);
        if (!html) return;

        const tooltip = document.createElement('div');
        tooltip.className = 'toolasha-chest-ev-tooltip';
        tooltip.style.cssText = `
            position: fixed;
            background: #1a1a1a;
            border: 1px solid #4a4a4a;
            border-radius: 6px;
            padding: 10px 12px;
            font-size: 13px;
            color: ${config.COLOR_TEXT_PRIMARY};
            max-width: 320px;
            overflow-y: auto;
            z-index: 20000;
            pointer-events: none;
            line-height: 1.4;
            visibility: hidden;
        `;
        tooltip.innerHTML = html;
        markToolashaSurface(tooltip, 'popover');
        document.body.appendChild(tooltip);

        // Measure after paint so offsetHeight is accurate
        const rect = itemDiv.getBoundingClientRect();
        const tipW = tooltip.offsetWidth || 320;
        const tipH = tooltip.offsetHeight;

        const spaceAbove = rect.top - 8;
        const spaceBelow = window.innerHeight - rect.bottom - 8;

        let top;
        if (spaceAbove >= tipH || spaceAbove >= spaceBelow) {
            // Show above — cap height to available space
            const maxH = Math.min(tipH, spaceAbove);
            tooltip.style.maxHeight = `${maxH}px`;
            top = rect.top - maxH - 6;
        } else {
            // Show below — cap height to available space
            const maxH = Math.min(tipH, spaceBelow);
            tooltip.style.maxHeight = `${maxH}px`;
            top = rect.bottom + 6;
        }

        let left = rect.left;
        if (left + tipW > window.innerWidth - 8) left = window.innerWidth - tipW - 8;
        if (left < 8) left = 8;

        tooltip.style.left = `${left}px`;
        tooltip.style.top = `${top}px`;
        tooltip.style.visibility = 'visible';

        this.chestTooltip = tooltip;
    }

    /**
     * Hide and remove the chest EV tooltip
     */
    hideChestTooltip() {
        if (this.chestTooltip) {
            this.chestTooltip.remove();
            this.chestTooltip = null;
        }
    }

    /**
     * Close the popup
     */
    closePopup() {
        clearInterval(this.liveTimer);
        this.liveTimer = null;
        for (const detach of this.frameCleanups.splice(0)) detach();
        this.frame = null;
        this.pointerHeld = false;
        this.hoveredNote = null;
        this.scrolledAt = 0;
        this.playerStats = [];
        for (const unwatch of this.pricingUnwatchers || []) unwatch?.();
        this.pricingUnwatchers = null;
        this.hideChestTooltip();
        this.closeChatPopover();
        if (this.popup) {
            this.popup.remove();
            this.popup = null;
        }
    }

    /**
     * Cleanup
     */
    cleanup() {
        if (this.unregisterSettingChange) {
            this.unregisterSettingChange();
            this.unregisterSettingChange = null;
        }
        if (this.unregisterChatTemplateChange) {
            this.unregisterChatTemplateChange();
            this.unregisterChatTemplateChange = null;
        }
        if (this.observer) {
            this.observer.disconnect();
            this.observer = null;
        }

        this.closePopup();
        unregisterCommand(SHARE_TO_CHAT_COMMAND);
        // The selection is per character, and cleanup is what a switch runs
        this.chatFields = null;
        this.chatUseCheckboxes = false;

        // Remove injected buttons
        const buttons = document.querySelectorAll('.toolasha-combat-stats-btn');
        for (const button of buttons) {
            button.remove();
        }

        this.isInitialized = false;
    }
}

const combatStatsUI = new CombatStatsUI();

export default combatStatsUI;
