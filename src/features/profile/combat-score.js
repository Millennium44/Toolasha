/**
 * Combat Score Display
 * Shows player gear score in a floating panel next to profile modal
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import webSocketHook from '../../core/websocket.js';
import { calculateCombatScore } from './score-calculator.js';
import { escapeHtml } from '../../utils/html-escape.js';
import { numberFormatter } from '../../utils/formatters.js';
import {
    constructMetzCharacterExport,
    constructMetzTeamExport,
    applyLoadoutOverrideToMetzCharacter,
    describePartyProfiles,
} from '../combat/combat-sim-export-metz.js';
import { constructExportObject, getProfileList } from '../combat/combat-sim-export.js';
import { constructMilkonomyExport } from '../combat/milkonomy-export.js';
import PartyExportList, { partyMemberLabel } from './party-export-list.js';
import { handleViewCardClick, handleViewCardFromSnapshot } from './character-card-button.js';
import { buildScorePanel, setScoreSource } from './build-score-panel.js';
import { readOwnScore } from './build-score-row.js';
import { withoutTalismansText } from './without-talismans.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import performanceMonitor from '../../utils/performance-monitor.js';
import { makeDraggable, makeResizable } from '../../utils/floating-panel.js';
import { bringPanelToFront } from '../../utils/panel-z-index.js';
import { allGeometry, clearSize, saveGeometry, restoreGeometry } from '../../utils/panel-geometry.js';
import { CARD_LAYOUTS, followProfileWindow } from './profile-card-placement.js';
import loadoutSnapshot from '../combat/loadout-snapshot.js';
import combatSimUI from '../combat-sim/combat-sim-ui.js';
import { buildPlayerDTOFromProfile } from '../combat-sim/combat-sim-adapter.js';
import { terminateWorkerPool } from '../../utils/enhancement-worker-manager.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import { sharedProfileStatus } from '../../utils/shared-profile-status.js';
import { resolveLoadoutTalismans, slottedCombatTalismansForSim } from '../../utils/talisman-bonuses.js';
import { BUTTON_LOOK, GAME_COLORS, GAME_FRAME } from '../../utils/game-look.js';

/**
 * Sim export format identifiers, and the per-viewer storage key that remembers the choice.
 */
/** Opening height cap of the abilities panel; a dragged size lifts it */
const ABILITIES_DEFAULT_MAX_HEIGHT = 200;

const SIM_EXPORT_FORMATS = { METZ: 'metz', SHYKAI: 'shykai' };
const SIM_EXPORT_FORMAT_STORAGE_KEY = 'simExportFormat';
const SIM_EXPORT_FORMAT_LABELS = {
    [SIM_EXPORT_FORMATS.METZ]: 'Metz Sim Export',
    [SIM_EXPORT_FORMATS.SHYKAI]: 'Shykai Sim Export',
};

/**
 * CombatScore class manages combat score display on profiles
 */
/**
 * A saved loadout by the server's id, falling back to its name. Names are not unique (the game
 * allows two loadouts to share one), so the menu rows carry the id and resolve by it.
 * @param {string} ref - Snapshot id, or a name from a caller that has no id
 * @returns {Object|undefined}
 */
function findCombatSnapshot(ref) {
    const snapshots = loadoutSnapshot.getAllSnapshots();
    return snapshots.find((s) => s.id != null && String(s.id) === String(ref)) || snapshots.find((s) => s.name === ref);
}

/**
 * The player a profile payload is for, as the modal names them.
 * @param {Object} profileData - A `profile_shared` message
 * @returns {string|null}
 */
function profileDisplayName(profileData) {
    const name = profileData?.profile?.sharableCharacter?.name ?? profileData?.profile?.characterName;
    return typeof name === 'string' && name.trim() ? name.trim() : null;
}

/**
 * The player the open profile modal shows, from its header's name element (`data-name` when the game
 * sets it: the element also holds badges and icons other features add beside the name).
 * @returns {string|null} null when no profile modal is open or its name cannot be read
 */
function displayedProfileName() {
    const header = document.querySelector('[class*="SharableProfile_header"]');
    const nameEl = header?.querySelector('[class*="CharacterName_name"]');
    const name = (nameEl?.getAttribute('data-name') || nameEl?.textContent || '').trim();
    return name || null;
}

/**
 * The equipment row's figure: a hidden section is unknown, not worth nothing.
 * @param {Object} scoreData - Score data
 * @param {number} value - Combat or skiller equipment score
 * @returns {string}
 */
function equipmentFigure(scoreData, value) {
    if (scoreData.equipmentHidden && !scoreData.hasEquipmentData) return 'hidden';
    return numberFormatter(value.toFixed(1));
}

/** The "Without talismans" line of one total, written as the profile card writes its totals */
function withoutTalismans(scoreData, scope) {
    return withoutTalismansText(scoreData, scope, (value) => numberFormatter(value.toFixed(1)));
}

/**
 * Whether the open profile modal shows this player.
 * @param {string|null} profileName - From {@link profileDisplayName}
 * @returns {boolean|null} null when it cannot be told (no name on either side)
 */
function modalShows(profileName) {
    const shown = displayedProfileName();
    if (!profileName || !shown) return null;
    return shown === profileName;
}

class CombatScore {
    constructor() {
        this.isActive = false;
        this.currentPanel = null;
        this.currentAbilitiesPanel = null;
        this.isInitialized = false;
        this.profileSharedHandler = null; // Store handler reference for cleanup
        this.timerRegistry = createTimerRegistry();
        // Bumped by disable() so a handleProfileShared()/handleProfileOpen() call already
        // suspended on an await (storage, waitForProfilePanel's up-to-2s poll, calculateCombatScore)
        // knows its render is stale and must not append a panel after the module was switched off.
        this._renderGeneration = 0;
        // Numbers every profile_shared event; _profileRequestSeq is the one that took the open modal, so a
        // slower earlier profile cannot replace a newer one's panel and a background fetch takes nothing.
        this._profileRequestCounter = 0;
        this._profileRequestSeq = 0;
        // The party list in the score panel and the View Loadout window; only the Metz import reads loadouts
        this.partyList = new PartyExportList({
            isShown: async () => (await this.getSimExportFormat()) === SIM_EXPORT_FORMATS.METZ,
        });
    }

    /**
     * Setup settings listeners for feature toggle and color changes
     */
    setupSettingListener() {
        config.onSettingChange('combatScore', (value) => {
            if (value) {
                this.initialize();
                this.applyScoreVisibility();
            } else if (!config.getSetting('abilitiesTriggers')) {
                // The module also serves abilitiesTriggers; only tear it down
                // when neither setting still wants it running.
                this.disable();
            } else {
                // The panel stays up for the abilities below it, so the score
                // sections in it have to follow the switch themselves
                this.applyScoreVisibility();
            }
        });

        config.onSettingChange('abilitiesTriggers', (value) => {
            if (value) {
                this.initialize();
            } else {
                if (this.currentAbilitiesPanel) {
                    this.currentAbilitiesPanel._detachResize?.();
                    this.currentAbilitiesPanel.remove();
                    this.currentAbilitiesPanel = null;
                    this.cardFollower?.update();
                }
                if (!config.getSetting('combatScore')) {
                    this.disable();
                }
            }
        });

        config.onSettingChange('profileCardLayout', () => this.applyCardLayout());

        config.onSettingChange('color_accent', () => {
            if (this.isInitialized) {
                this.refresh();
            }
        });
    }

    /**
     * Show or hide the Combat Score and Skiller Score sections of the open panel to match
     * `combatScore`. Hiding one also folds its details, so showing it again starts folded, the way
     * a freshly drawn panel does.
     */
    applyScoreVisibility() {
        const panel = this.currentPanel;
        if (!panel) return;
        const show = Boolean(config.getSetting('combatScore'));
        for (const [toggleId, detailsId] of [
            ['mwi-score-toggle', 'mwi-score-details'],
            ['mwi-skiller-score-toggle', 'mwi-skiller-score-details'],
        ]) {
            const toggle = panel.querySelector(`#${toggleId}`);
            if (!toggle) continue;
            toggle.style.display = show ? '' : 'none';
            if (show) continue;
            const details = panel.querySelector(`#${detailsId}`);
            if (details) details.style.display = 'none';
            toggle.textContent = toggle.textContent.replace(/^(\s*)- /, '$1+ ');
        }
    }

    /**
     * Initialize combat score feature
     */
    initialize() {
        // Guard FIRST (before feature check)
        if (this.isInitialized) {
            return;
        }

        this.isInitialized = true;

        this.profileSharedHandler = (data) => {
            performanceMonitor.markTrigger('Combat score panel');
            if (config.getSetting('abilitiesTriggers')) performanceMonitor.markTrigger('Abilities panel');
            performanceMonitor.traceAsync('Combat score', () => this.handleProfileShared(data));
        };

        // Listen for profile_shared WebSocket messages
        webSocketHook.on('profile_shared', this.profileSharedHandler);
        this.partyList.start();

        this.isActive = true;
    }

    /**
     * Handle profile_shared WebSocket message
     * @param {Object} profileData - Profile data from WebSocket
     */
    async handleProfileShared(profileData) {
        // Captured before any await: disable() bumping this means every render below is stale,
        // even once a later initialize() has isInitialized true again for an unrelated open.
        const generation = this._renderGeneration;
        const requestSeq = ++this._profileRequestCounter;
        // A newer profile that took the modal supersedes this one
        const isStale = () => generation !== this._renderGeneration || this._profileRequestSeq > requestSeq;

        // Other features fetch profiles in the background (guild skills, party finder, guild roster)
        // while a different player's profile may be open. Only a profile the open modal shows may take
        // its panels: a background one must neither blank them nor draw its score beside the wrong player.
        const profileName = profileDisplayName(profileData);
        const claim = () => {
            this._profileRequestSeq = requestSeq;
            // The previous profile's panels (its name, its score, export buttons bound to it) would
            // otherwise stay beside the new profile until its score lands, seconds for enhanced gear
            this.removeProfilePanels();
        };
        if (modalShows(profileName) === true) claim();

        // Wait for the profile panel, showing this player, to appear in DOM
        const profilePanel = await this.waitForProfilePanel(profileName, isStale);
        if (isStale()) return;
        if (!profilePanel) {
            // Never shown: a background fetch, or a modal that did not mount. Whatever is open keeps its panels
            return;
        }
        if (this._profileRequestSeq !== requestSeq) claim();

        // Extract character ID from profile data
        const characterId =
            profileData.profile.sharableCharacter?.id ||
            profileData.profile.characterSkills?.[0]?.characterID ||
            profileData.profile.character?.id;

        // Store the profile ID so export button can find it
        await storage.set('currentProfileId', characterId, 'combatExport', true);
        if (generation !== this._renderGeneration || requestSeq !== this._profileRequestSeq) return;

        // Note: Memory cache is handled by websocket.js listener (don't duplicate here)

        const modalContainer = this.findProfileWindow(profilePanel);

        if (modalContainer) {
            await this.handleProfileOpen(profileData, modalContainer, generation, requestSeq);
        }
    }

    /**
     * The profile window around its overview tab. The profile has its own modal classes, spelled with a
     * lowercase "modal": matching only the game's `Modal_` family lands on the tab wrapper, which has no
     * box while another tab is shown, and the cards then went to the corners of the screen.
     * @param {Element} overviewTab
     * @returns {Element|null}
     */
    findProfileWindow(overviewTab) {
        return (
            overviewTab.closest('[class*="SharableProfile_modal__"]') ||
            overviewTab.closest('[class*="SharableProfile_modalContent"]') ||
            overviewTab.closest('[class*="Modal_modalContent"]') ||
            overviewTab.closest('[class*="Modal"]') ||
            overviewTab.parentElement
        );
    }

    /**
     * Take down the score panel and the abilities panel of the profile last drawn.
     */
    removeProfilePanels() {
        this.cardFollower?.dispose();
        this.cardFollower = null;
        if (this.currentPanel) {
            this.currentPanel._simFormatDropdownCleanup?.();
            this.currentPanel._detachResize?.();
            this.currentPanel.remove();
            this.currentPanel = null;
        }
        if (this.currentAbilitiesPanel) {
            this.currentAbilitiesPanel._detachResize?.();
            this.currentAbilitiesPanel.remove();
            this.currentAbilitiesPanel = null;
        }
    }

    /**
     * Wait for the profile panel to appear in DOM, showing the given player.
     * @param {string|null} [profileName] - The payload's player; null takes whichever profile is open
     * @param {function(): boolean} [isStale] - Stops the wait early
     * @returns {Promise<Element|null>} Profile panel element, or null on timeout or when the open
     *   profile is another player's throughout
     */
    async waitForProfilePanel(profileName = null, isStale = () => false) {
        for (let i = 0; i < 20; i++) {
            if (isStale()) return null;
            const panel = document.querySelector('div[class*="SharableProfile_overviewTab"]');
            // An unreadable name cannot tell a background fetch from the open profile: taken as shown
            if (panel && modalShows(profileName) !== false) {
                return panel;
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return null;
    }

    /**
     * Handle profile modal opening
     * @param {Object} profileData - Profile data from WebSocket
     * @param {Element} modalContainer - Modal container element
     * @param {number} generation - `_renderGeneration` at the start of this render pass; a value
     *   the module has since moved past means disable() ran mid-flight and this pass must not draw
     * @param {number} [requestSeq] - `_profileRequestSeq` for this profile event; a newer event supersedes it
     */
    async handleProfileOpen(profileData, modalContainer, generation, requestSeq = this._profileRequestSeq) {
        try {
            // Calculate combat score
            const scoreData = await calculateCombatScore(profileData);
            if (generation !== this._renderGeneration || requestSeq !== this._profileRequestSeq) return;
            // The modal moved on to another player during the score: this one's figures do not belong there
            if (modalShows(profileDisplayName(profileData)) === false) return;

            // The game may have drawn the window afresh while the score was worked out
            const overview = document.querySelector('div[class*="SharableProfile_overviewTab"]');
            const profileWindow =
                !modalContainer.isConnected && overview ? this.findProfileWindow(overview) : modalContainer;

            // Display score panel
            this.showScorePanel(profileData, scoreData, profileWindow);

            // Display abilities & triggers panel below profile (if enabled)
            if (config.getSetting('abilitiesTriggers')) {
                this.showAbilitiesTriggersPanel(profileData, profileWindow);
            }
        } catch (error) {
            console.error('[CombatScore] Error handling profile:', error);
        }
    }

    /**
     * The guild shrine contribution line, or nothing at all.
     *
     * Shrine levels come from the payload: your own profile carries
     * `characterGuildBuffMap`, a shared one `guildBuffLevelMap`. A payload with
     * neither has no figure to show, and a zero would be a lie about the player
     * rather than about the data. The line is therefore built only when the
     * score says the levels were actually read, and only when something was
     * bought: a shrine at level 0 is worth no row.
     *
     * Scored the same way House and Ability are — what it cost, in millions of
     * coins — so the three lines under a score add up in the same units. Guild
     * tokens have no gold price and never will, so they ride in the tooltip.
     *
     * @param {Object} scoreData - Result of `calculateCombatScore`
     * @param {string} scope - 'combat' or 'skiller'
     * @returns {string} HTML for the toggle and its breakdown, or ''
     */
    buildGuildShrineHTML(scoreData, scope) {
        if (!scoreData?.guildShrineKnown) return '';

        const isCombat = scope === 'combat';
        const score = (isCombat ? scoreData.guildShrineCombat : scoreData.skillerGuildShrine) || 0;
        const tokens = (isCombat ? scoreData.guildShrineCombatTokens : scoreData.skillerGuildShrineTokens) || 0;
        const breakdown =
            (isCombat ? scoreData.breakdown?.guildShrinesCombat : scoreData.skillerBreakdown?.guildShrines) || [];
        if (!(score > 0)) return '';

        const prefix = isCombat ? 'mwi-guild-shrine' : 'mwi-skiller-guild-shrine';
        const rows = breakdown
            .map(
                (item) =>
                    `<div style="margin-left: 10px; font-size: 0.8rem; color: ${config.COLOR_TEXT_SECONDARY};">${escapeHtml(item.name)}: ${escapeHtml(item.value)}</div>`
            )
            .join('');

        return `
                <div style="cursor: pointer; margin-bottom: 4px;" id="${prefix}-toggle" title="Guild shrine levels bought, priced in guild credits. ${tokens} guild tokens also spent — tokens have no market price, so they are not counted.">
                    + Guild Shrine: ${numberFormatter(score.toFixed(1))}
                </div>
                <div id="${prefix}-breakdown" style="display: none; margin-bottom: 6px;">
                    ${rows}
                </div>
        `;
    }

    /**
     * The talisman contribution line. Nothing for a payload that sent no talismans; a player with none slotted
     * gets a zero, which is what was read.
     *
     * @param {Object} scoreData - Result of `calculateCombatScore`
     * @param {string} scope - 'combat' or 'skiller'
     * @returns {string} HTML for the toggle and its breakdown, or ''
     */
    buildTalismanHTML(scoreData, scope) {
        if (!scoreData?.talismanKnown) return '';

        const isCombat = scope === 'combat';
        const score = (isCombat ? scoreData.talismanCombat : scoreData.skillerTalisman) || 0;
        const breakdown = (isCombat ? scoreData.breakdown?.talismans : scoreData.skillerBreakdown?.talismans) || [];
        const prefix = isCombat ? 'mwi-talisman' : 'mwi-skiller-talisman';
        const rows = breakdown
            .map(
                (item) =>
                    `<div style="margin-left: 10px; font-size: 0.8rem; color: ${config.COLOR_TEXT_SECONDARY};">${escapeHtml(item.name)}: ${item.partial ? '≥ ' : ''}${escapeHtml(item.value)}</div>`
            )
            .join('');

        // Said in words too: a title does not show on a phone
        const bare = withoutTalismans(scoreData, scope);
        const bareRow = bare
            ? `<div style="margin-left: 10px; font-size: 0.8rem; color: ${config.COLOR_TEXT_SECONDARY};">${bare}</div>`
            : '';

        return `
                <div style="cursor: pointer; margin-bottom: 4px;" id="${prefix}-toggle" title="Cores plus the average orbs to roll grades at least this good, whatever the lines are.">
                    + Talismans: ${numberFormatter(score.toFixed(1))}
                </div>
                <div id="${prefix}-breakdown" style="display: none; margin-bottom: 6px;">
                    ${rows}
                    ${bareRow}
                </div>
        `;
    }

    /**
     * Whether the profile on screen is the character you are playing.
     *
     * The id lives in a different place depending on which of the three shapes
     * the payload arrived in, which is why this is worth having once.
     *
     * @param {Object} profileData - Profile data from WebSocket
     * @returns {boolean} True when this is your own profile
     */
    isOwnProfile(profileData) {
        const profileCharId = this.profileCharacterId(profileData);
        return Boolean(profileCharId) && profileCharId === dataManager.getCurrentCharacterId();
    }

    /**
     * The character id of a profile payload, from whichever of its three shapes it arrived in.
     * @param {Object} profileData - Profile data from WebSocket
     * @returns {number|string|undefined} The id, or undefined when the payload carries none
     */
    profileCharacterId(profileData) {
        return (
            profileData?.profile?.sharableCharacter?.id ||
            profileData?.profile?.characterSkills?.[0]?.characterID ||
            profileData?.profile?.character?.id
        );
    }

    /**
     * Open the Build Score breakdown for the profile on screen.
     *
     * The panel is pointed at this profile's score before it is opened, and
     * pointed back at the current character when the profile is yours — a panel
     * that kept whatever source it was last given would show the last player you
     * looked at under your own name, which is worse than not offering it at all.
     *
     * Re-pointing an already-open panel redraws it instead of toggling it shut:
     * clicking "breakdown" on a profile is a request to see *that* build, and
     * closing the window would read as the link having failed. The same reason
     * makes every press raise and unfold the panel, and reserves the toggle for
     * a panel the user could already see.
     *
     * @param {Object} profileData - Profile data from WebSocket
     * @param {Object} scoreData - The score already computed for this profile
     */
    openBreakdown(profileData, scoreData) {
        const own = this.isOwnProfile(profileData);
        const owner = own ? null : profileData?.profile?.sharableCharacter?.name || 'Player';
        const changed = setScoreSource(own ? readOwnScore : () => scoreData, owner);

        // `isOpen()`, not `buildScorePanel.panel`. The handle stays set when the
        // element is torn off the page without going through `hide()`, so the
        // old check redrew a panel nobody could see and returned — the link did
        // nothing at all on the first press after that, which is how this was
        // reported. Measured on the live page: the panel toggled cleanly once it
        // had been built, and only the first press after opening a profile was
        // swallowed.
        if (buildScorePanel.isOpen()) {
            // "Open" is not "visible", and that gap is the whole of the second
            // report. Panels are restored open after a refresh, and every panel
            // used to be restored to the same default corner — so the Build
            // Score panel came back underneath another panel at the identical
            // position, and a press either redrew something buried or closed
            // something buried. Either way nothing appeared to happen.
            //
            // Visible here means: front-most of the floating panels, and not
            // folded to its header. Both are things the panel can answer about
            // itself; neither is a guess about which pixels are covered, which
            // is not knowable reliably and would be the wrong thing to stake a
            // toggle on.
            const visible = buildScorePanel.isFrontmost() && !buildScorePanel.isMinimized();

            // Same profile, and the user can see it: "put it away", which is the
            // deliberate toggle and stays.
            if (!changed && visible) {
                buildScorePanel.hide();
                return;
            }

            // Otherwise the press is a request to *see* this build — a different
            // profile, or the same one the user could not actually see. `show()`
            // on a live panel raises it and moves Escape's idea of the front
            // panel with it, which is why it is preferred to a bare raise.
            buildScorePanel.show();
            buildScorePanel.expand();
            if (changed) buildScorePanel.render();
            return;
        }
        buildScorePanel.show();
    }

    /**
     * Show combat score panel next to profile
     * @param {Object} profileData - Profile data
     * @param {Object} scoreData - Calculated score data
     * @param {Element} modalContainer - Modal container element
     */
    showScorePanel(profileData, scoreData, modalContainer) {
        // Remove existing panel if any
        if (this.currentPanel) {
            this.currentPanel._simFormatDropdownCleanup?.();
            this.currentPanel._detachResize?.();
            this.currentPanel.remove();
            this.currentPanel = null;
        }

        const playerName = profileData.profile?.sharableCharacter?.name || 'Player';
        const equipmentHiddenText =
            scoreData.equipmentHidden && !scoreData.hasEquipmentData ? ' (Equipment hidden)' : '';

        // Create panel element
        const panel = document.createElement('div');
        panel.id = 'mwi-combat-score-panel';
        panel.style.cssText = `
            position: fixed;
            background: ${GAME_FRAME.background};
            border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius};
            padding: 12px;
            min-width: 180px;
            max-width: 280px;
            font-size: 0.875rem;
            z-index: ${config.Z_FLOATING_PANEL};
            box-shadow: ${GAME_FRAME.boxShadow};
        `;

        // Build house breakdown HTML
        const houseBreakdownHTML = scoreData.breakdown.houses
            .map(
                (item) =>
                    `<div style="margin-left: 10px; font-size: 0.8rem; color: ${config.COLOR_TEXT_SECONDARY};">${item.name}: ${item.value}</div>`
            )
            .join('');

        // Build ability breakdown HTML
        const abilityBreakdownHTML = scoreData.breakdown.abilities
            .map(
                (item) =>
                    `<div style="margin-left: 10px; font-size: 0.8rem; color: ${config.COLOR_TEXT_SECONDARY};">${item.name}: ${item.value}</div>`
            )
            .join('');

        // Build equipment breakdown HTML
        const equipmentBreakdownHTML = scoreData.breakdown.equipment
            .map(
                (item) =>
                    `<div style="margin-left: 10px; font-size: 0.8rem; color: ${config.COLOR_TEXT_SECONDARY};">${item.name}: ${item.value}</div>`
            )
            .join('');

        // Build skiller equipment breakdown HTML
        const skillerEquipmentBreakdownHTML = scoreData.skillerBreakdown.equipment
            .map(
                (item) =>
                    `<div style="margin-left: 10px; font-size: 0.8rem; color: ${config.COLOR_TEXT_SECONDARY};">${item.name}: ${item.value}</div>`
            )
            .join('');

        // Guild shrine lines — present whenever the payload carried the levels (own or shared profile)
        const guildShrineHTML = this.buildGuildShrineHTML(scoreData, 'combat');
        const skillerGuildShrineHTML = this.buildGuildShrineHTML(scoreData, 'skiller');
        const talismanHTML = this.buildTalismanHTML(scoreData, 'combat');
        const skillerTalismanHTML = this.buildTalismanHTML(scoreData, 'skiller');
        const combatHover = withoutTalismans(scoreData, 'combat');
        const skillerHover = withoutTalismans(scoreData, 'skiller');

        // A way through to the standalone breakdown, on every profile. The score
        // behind this card has already been computed for whoever is on it, so
        // the panel is pointed at that rather than at the character you are
        // playing — see `openBreakdown`.
        const breakdownTitle = this.isOwnProfile(profileData)
            ? 'Open the Build Score panel: every house, ability, item, shrine and talisman the score is made of.'
            : `Open the Build Score panel: every house, ability, item, shrine and talisman in ${playerName}'s score.`;
        const breakdownLinkHTML = `<span id="mwi-score-breakdown-link" style="
                    cursor: pointer;
                    font-size: 0.75rem;
                    color: ${config.COLOR_TEXT_SECONDARY};
                    text-decoration: underline;
                    margin-right: 6px;
                " title="${escapeHtml(breakdownTitle)}">breakdown</span>`;

        // Build View Card button HTML (only if characterCard setting is enabled)
        const viewCardButtonHTML = config.getSetting('characterCard')
            ? `<div id="mwi-view-card-wrapper" style="position: relative; display: flex; gap: 4px;">
                <button id="mwi-character-card-btn" style="
                    padding: 8px 12px;
                    background: ${BUTTON_LOOK.primary.rest};
                    color: ${GAME_COLORS.text};
                    border: none;
                    border-radius: 4px;
                    cursor: pointer;
                    font-weight: bold;
                    font-size: 0.85rem;
                    flex: 1;
                ">View Card</button>
                <button id="mwi-character-card-loadout-btn" style="
                    padding: 8px 10px;
                    background: ${BUTTON_LOOK.primary.rest};
                    color: ${GAME_COLORS.text};
                    border: none;
                    border-radius: 4px;
                    cursor: pointer;
                    font-weight: bold;
                    font-size: 0.85rem;
                    display: none;
                ">▾</button>
                <div id="mwi-loadout-dropdown" style="
                    display: none;
                    position: absolute;
                    top: 100%;
                    left: 0;
                    right: 0;
                    background: rgba(30, 30, 30, 0.98);
                    border: 1px solid #555;
                    border-radius: 4px;
                    z-index: 10001;
                    margin-top: 2px;
                    max-height: 160px;
                    overflow-y: auto;
                "></div>
            </div>`
            : '';

        // Create panel HTML
        panel.innerHTML = `
            <div id="mwi-score-header" style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; cursor: move; user-select: none;">
                <div style="font-weight: bold; color: ${GAME_COLORS.text}; font-size: 0.9rem; flex: 1;">${escapeHtml(playerName)}</div>
                ${breakdownLinkHTML}
                <span id="mwi-score-close-btn" style="
                    cursor: pointer;
                    font-size: 18px;
                    color: #aaa;
                    padding: 0 5px;
                    line-height: 1;
                " title="Close">×</span>
            </div>
            <div style="cursor: pointer; font-weight: bold; margin-bottom: 8px; color: ${config.COLOR_PROFIT}; ${!config.getSetting('combatScore') ? 'display: none;' : ''}" id="mwi-score-toggle"${combatHover ? ` title="${combatHover}"` : ''}>
                + Combat Score: ${scoreData.incomplete ? '≥ ' : ''}${numberFormatter(scoreData.total.toFixed(1))}${equipmentHiddenText}
            </div>
            <div id="mwi-score-details" style="display: none; margin-left: 10px; color: ${config.COLOR_TEXT_PRIMARY};">
                <div style="cursor: pointer; margin-bottom: 4px;" id="mwi-house-toggle">
                    + House: ${numberFormatter(scoreData.house.toFixed(1))}
                </div>
                <div id="mwi-house-breakdown" style="display: none; margin-bottom: 6px;">
                    ${houseBreakdownHTML}
                </div>

                <div style="cursor: pointer; margin-bottom: 4px;" id="mwi-ability-toggle">
                    + Ability: ${numberFormatter(scoreData.ability.toFixed(1))}
                </div>
                <div id="mwi-ability-breakdown" style="display: none; margin-bottom: 6px;">
                    ${abilityBreakdownHTML}
                </div>

                <div style="cursor: pointer; margin-bottom: 4px;" id="mwi-equipment-toggle">
                    + Equipment: ${equipmentFigure(scoreData, scoreData.equipment)}
                </div>
                <div id="mwi-equipment-breakdown" style="display: none;">
                    ${equipmentBreakdownHTML}
                </div>
                ${guildShrineHTML}
                ${talismanHTML}
            </div>

            <div style="cursor: pointer; font-weight: bold; margin-top: 12px; margin-bottom: 8px; color: ${config.COLOR_PROFIT}; ${!config.getSetting('combatScore') ? 'display: none;' : ''}" id="mwi-skiller-score-toggle"${skillerHover ? ` title="${skillerHover}"` : ''}>
                + Skiller Score: ${scoreData.skillerIncomplete ? '≥ ' : ''}${numberFormatter(scoreData.skillerTotal.toFixed(1))}${equipmentHiddenText}
            </div>
            <div id="mwi-skiller-score-details" style="display: none; margin-left: 10px; color: ${config.COLOR_TEXT_PRIMARY};">
                <div style="cursor: pointer; margin-bottom: 4px;" id="mwi-skiller-equipment-toggle">
                    + Equipment: ${equipmentFigure(scoreData, scoreData.skillerEquipment)}
                </div>
                <div id="mwi-skiller-equipment-breakdown" style="display: none;">
                    ${skillerEquipmentBreakdownHTML}
                </div>
                ${skillerGuildShrineHTML}
                ${skillerTalismanHTML}
            </div>

            <div id="mwi-button-container" style="margin-top: 12px; display: flex; flex-direction: column; gap: 6px;">
                <div id="mwi-combat-sim-wrapper" style="position: relative; display: flex; gap: 4px;">
                    <button id="mwi-combat-sim-export-btn" style="
                        padding: 8px 12px;
                        background: ${BUTTON_LOOK.primary.rest};
                        color: ${GAME_COLORS.text};
                        border: none;
                        border-radius: 4px;
                        cursor: pointer;
                        font-weight: bold;
                        font-size: 0.85rem;
                        flex: 1;
                    ">${SIM_EXPORT_FORMAT_LABELS[SIM_EXPORT_FORMATS.METZ]}</button>
                    <button id="mwi-combat-sim-format-btn" title="Sim export options" style="
                        padding: 8px 8px;
                        background: ${BUTTON_LOOK.primary.rest};
                        color: ${GAME_COLORS.text};
                        border: none;
                        border-radius: 4px;
                        cursor: pointer;
                        font-weight: bold;
                        font-size: 0.85rem;
                    ">▾</button>
                    <div id="mwi-combat-sim-format-dropdown" style="
                        display: none;
                        position: absolute;
                        top: 100%;
                        right: 0;
                        min-width: 190px;
                        background: rgba(30, 30, 30, 0.98);
                        border: 1px solid #555;
                        border-radius: 4px;
                        z-index: 10002;
                        margin-top: 2px;
                        max-height: 220px;
                        overflow-y: auto;
                    ">
                        <div style="
                            padding: 6px 10px 2px;
                            font-size: 0.65rem;
                            text-transform: uppercase;
                            letter-spacing: 0.05em;
                            color: #888;
                        ">Format</div>
                        <div class="mwi-combat-sim-format-option" data-format="${SIM_EXPORT_FORMATS.METZ}" style="
                            padding: 6px 10px;
                            cursor: pointer;
                            font-size: 0.8rem;
                            color: #ddd;
                            white-space: nowrap;
                        "><span class="mwi-combat-sim-format-marker" style="display: inline-block; width: 14px;"></span>${SIM_EXPORT_FORMAT_LABELS[SIM_EXPORT_FORMATS.METZ]}</div>
                        <div class="mwi-combat-sim-format-option" data-format="${SIM_EXPORT_FORMATS.SHYKAI}" title="Also compatible with the szerra shrine sim" style="
                            padding: 6px 10px;
                            cursor: pointer;
                            font-size: 0.8rem;
                            color: #ddd;
                            white-space: nowrap;
                        "><span class="mwi-combat-sim-format-marker" style="display: inline-block; width: 14px;"></span>${SIM_EXPORT_FORMAT_LABELS[SIM_EXPORT_FORMATS.SHYKAI]}</div>
                        <div id="mwi-combat-sim-loadout-section" style="display: none;">
                            <div style="border-top: 1px solid #444; margin: 4px 0;"></div>
                            <div style="
                                padding: 4px 10px 2px;
                                font-size: 0.65rem;
                                text-transform: uppercase;
                                letter-spacing: 0.05em;
                                color: #888;
                            ">Export a Saved Loadout</div>
                            <div id="mwi-combat-sim-loadout-list"></div>
                        </div>
                    </div>
                </div>
                <div id="mwi-party-export-list" style="display: none; min-width: 0;"></div>
                <button id="mwi-sim-character-btn" style="
                    padding: 8px 12px;
                    background: ${BUTTON_LOOK.primary.rest};
                    color: ${GAME_COLORS.text};
                    border: none;
                    border-radius: 4px;
                    cursor: pointer;
                    font-weight: bold;
                    font-size: 0.85rem;
                    width: 100%;
                ">Sim Character</button>
                <button id="mwi-milkonomy-export-btn" style="
                    padding: 8px 12px;
                    background: ${BUTTON_LOOK.primary.rest};
                    color: ${GAME_COLORS.text};
                    border: none;
                    border-radius: 4px;
                    cursor: pointer;
                    font-weight: bold;
                    font-size: 0.85rem;
                    width: 100%;
                ">Milkonomy Export</button>
                ${viewCardButtonHTML}
            </div>
        `;

        // Everything but the grip goes in one inner element: the grip is a child of the panel itself so
        // it stays put, and this is what scrolls once a dragged size is smaller than the content.
        const scroller = document.createElement('div');
        scroller.id = 'mwi-score-scroll';
        scroller.style.cssText = 'flex: 1 1 auto; min-height: 0;';
        while (panel.firstChild) scroller.appendChild(panel.firstChild);
        panel.style.display = 'flex';
        panel.style.flexDirection = 'column';
        // The drag header stays outside the scroller: inside it, it would scroll out of reach once a size is pinned
        const scoreHeader = scroller.querySelector('#mwi-score-header');
        if (scoreHeader) {
            scoreHeader.style.flex = '0 0 auto';
            panel.appendChild(scoreHeader);
        }
        panel.appendChild(scroller);

        markToolashaSurface(panel, 'popover');
        document.body.appendChild(panel);
        performanceMonitor.markDrawn('Combat score panel');
        this.currentPanel = panel;

        this.wireResize(panel, 'profileCombatScore', {
            min: { width: 180, height: 80 },
            scroller,
            defaults: { maxWidth: '280px', maxHeight: '' },
        });

        // Grab the title row to move it; the spot is remembered relative to the profile window
        const dragHandle = panel.querySelector('#mwi-score-header');
        if (dragHandle) this.wireDrag(panel, dragHandle, 'profileCombatScore', modalContainer);

        const partyListElement = panel.querySelector('#mwi-party-export-list');
        if (partyListElement) this.partyList.mount(partyListElement, this.viewedProfileEntry(profileData));

        // Set up event listeners
        this.setupPanelEvents(panel, modalContainer, scoreData, equipmentHiddenText, profileData);

        // Set up cleanup observer
        this.setupCleanupObserver(panel, modalContainer);

        this.placeCards(modalContainer);
    }

    /**
     * Place the cards beside the profile window, and keep them there.
     * @param {Element} windowEl - The profile window
     */
    placeCards(windowEl) {
        if (this.cardFollower?.windowEl !== windowEl || this.cardFollower.isDisposed()) {
            this.cardFollower?.dispose();
            this.cardFollower = followProfileWindow({
                windowEl,
                getLayout: () => this.cardLayout(),
                getCards: () => {
                    const score = this.currentPanel;
                    const abilities = this.currentAbilitiesPanel;
                    const details = abilities?.querySelector('#mwi-abilities-details');
                    return {
                        score: score && { el: score, scroller: score._resizeDefaults?.scroller },
                        abilities: abilities && { el: abilities, scroller: details, ownScroll: true },
                    };
                },
            });
        }
        this.cardFollower.update();
    }

    /** @returns {string} The chosen arrangement, one of CARD_LAYOUTS */
    cardLayout() {
        return config.getSettingValue?.('profileCardLayout', CARD_LAYOUTS.BELOW) || CARD_LAYOUTS.BELOW;
    }

    /** A newly chosen arrangement: spots dragged in the old one are dropped, and open cards move at once */
    applyCardLayout() {
        for (const [panel, key] of [
            [this.currentPanel, 'profileCombatScore'],
            [this.currentAbilitiesPanel, 'profileAbilities'],
        ]) {
            if (panel) panel._offset = null;
            this.forgetSpot(key);
        }
        this.cardFollower?.update();
    }

    /**
     * Forget where a card was dragged to. Its size stays.
     * @param {string} key - panel-geometry key
     */
    forgetSpot(key) {
        saveGeometry(key, { dx: null, dy: null, offsetLayout: null }).catch(() => {});
    }

    /**
     * Let a card be dragged by its title row. The spot is kept as a distance from the profile window, so the
     * card follows it; double-clicking the title goes back to the automatic place. Records from before hold
     * screen `left`/`top`, which are neither read nor written.
     * @param {HTMLElement} panel
     * @param {HTMLElement} handle - The title row
     * @param {string} key - panel-geometry key
     * @param {Element} windowEl - The profile window
     */
    wireDrag(panel, handle, key, windowEl) {
        handle.dataset.cardHandle = '';
        panel.style.visibility = 'hidden';
        let moved = false;
        // A drag or a resize: the card stays where the pointer left it, at that distance from the window
        panel._pinSpot = (left, top, bySize) => {
            const rect = windowEl.getBoundingClientRect();
            const dx = Math.round(left - rect.left);
            const dy = Math.round(top - rect.top);
            if (!(rect.width > 0) || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
            moved = true;
            // Only a pin the resize itself made is dropped by resetting the size
            panel._offsetFromSize = bySize && (!panel._offset || panel._offsetFromSize);
            panel._offset = { dx, dy };
            const offsetFromSize = panel._offsetFromSize;
            saveGeometry(key, { dx, dy, offsetLayout: this.cardLayout(), offsetFromSize }).catch(() => {});
        };
        makeDraggable(panel, handle, ({ left, top }) => panel._pinSpot(parseFloat(left), parseFloat(top), false));
        handle.addEventListener('dblclick', (event) => {
            // The close, expand and breakdown controls sit in the title row
            if (event.target.closest('[id$="-btn"], [id$="-link"]')) return;
            moved = true;
            panel._offset = null;
            this.forgetSpot(key);
            this.cardFollower?.update();
        });
        (async () => {
            try {
                const record = (await allGeometry())?.[key];
                if (moved || record?.offsetLayout !== this.cardLayout()) return;
                if (!Number.isFinite(record.dx) || !Number.isFinite(record.dy)) return;
                panel._offset = { dx: record.dx, dy: record.dy };
                panel._offsetFromSize = record.offsetFromSize === true;
                this.cardFollower?.update();
            } catch {
                // unreadable: the automatic place stands
            }
        })();
    }

    /**
     * The profile on screen in the shape of a `profile_list` entry, as of now.
     * @param {Object} profileData - A `profile_shared` message
     * @returns {Object|null}
     */
    viewedProfileEntry(profileData) {
        const characterID = this.profileCharacterId(profileData);
        if (!characterID) return null;
        return {
            characterID,
            characterName: profileData.profile?.sharableCharacter?.name,
            profile: profileData.profile,
            timestamp: Date.now(),
        };
    }

    /**
     * Give a floating panel its resize grip and put back a remembered size.
     *
     * The CSS caps on width and height are only the opening size: once a size is chosen (dragged now, or
     * restored from storage) they are lifted, or they would silently stop the drag. Double-clicking the grip
     * goes back to the opening size.
     *
     * @param {HTMLElement} panel - The panel; the grip is appended to it
     * @param {string} key - panel-geometry key
     * @param {Object} options
     * @param {{width: number, height: number}} options.min - Smallest size
     * @param {HTMLElement} [options.scroller] - Inner element that scrolls once the size is pinned
     * @param {{maxWidth: string, maxHeight: string}} options.defaults - The opening caps
     */
    wireResize(panel, key, { min, scroller, defaults }) {
        const pin = () => {
            panel.style.maxWidth = 'none';
            panel.style.maxHeight = 'none';
            if (scroller) scroller.style.overflowY = 'auto';
        };
        panel._resizeDefaults = { scroller, defaults };
        panel._detachResize = makeResizable(panel, {
            minWidth: min.width,
            minHeight: min.height,
            // Before the first drag measures the panel: the opening caps would stop it at their own values
            onStart: pin,
            onResize: (size) => {
                pin();
                saveGeometry(key, size).catch(() => {});
                // Put back beside the window it would grow away from the pointer
                const { left, top } = panel.getBoundingClientRect();
                panel._pinSpot?.(left, top, true);
            },
            onReset: () => this.resetPanelSize(panel, key),
        });
        // restoreGeometry may hand back nothing at all (a mock), so await rather than chain
        (async () => {
            try {
                await restoreGeometry(panel, key, min, { position: false });
                if (panel.style.height || panel.style.width) pin();
                this.cardFollower?.update();
            } catch {
                // a failed restore leaves the opening size, which is fine
            }
        })();
    }

    /**
     * Back to the opening size. The stored record also holds the position, so only width and height go.
     * @param {HTMLElement} panel
     * @param {string} key - panel-geometry key
     */
    async resetPanelSize(panel, key) {
        const { scroller, defaults } = panel._resizeDefaults || {};
        panel._placed = null;
        panel.style.width = '';
        panel.style.height = '';
        panel.style.maxWidth = defaults?.maxWidth ?? '';
        panel.style.maxHeight = defaults?.maxHeight ?? '';
        if (scroller) scroller.style.overflowY = '';
        if (panel._offsetFromSize) {
            panel._offsetFromSize = false;
            panel._offset = null;
            this.forgetSpot(key);
            this.cardFollower?.update();
        }
        try {
            await clearSize(key);
        } catch (error) {
            console.error('[Combat Score] Resetting the panel size failed:', error);
        }
    }

    /**
     * Set up panel event listeners
     * @param {Element} panel - Score panel element
     * @param {Element} modal - Modal container element
     * @param {Object} scoreData - Score data
     * @param {string} equipmentHiddenText - Equipment hidden text
     * @param {Object} profileData - Profile data from WebSocket
     */
    setupPanelEvents(panel, modal, scoreData, equipmentHiddenText, profileData) {
        // Close button
        const closeBtn = panel.querySelector('#mwi-score-close-btn');
        if (closeBtn) {
            closeBtn.addEventListener('click', () => {
                panel._simFormatDropdownCleanup?.();
                panel._detachResize?.();
                panel.remove();
                this.currentPanel = null;
                this.cardFollower?.update();
            });
            closeBtn.addEventListener('mouseover', () => {
                closeBtn.style.color = '#fff';
            });
            closeBtn.addEventListener('mouseout', () => {
                closeBtn.style.color = '#aaa';
            });
        }

        // Breakdown link — on every profile, see showScorePanel
        const breakdownLink = panel.querySelector('#mwi-score-breakdown-link');
        if (breakdownLink) {
            breakdownLink.addEventListener('click', () => this.openBreakdown(profileData, scoreData));
            breakdownLink.addEventListener('mouseover', () => {
                breakdownLink.style.color = config.COLOR_TEXT_PRIMARY;
            });
            breakdownLink.addEventListener('mouseout', () => {
                breakdownLink.style.color = config.COLOR_TEXT_SECONDARY;
            });
        }

        // Toggle main score details
        const toggleBtn = panel.querySelector('#mwi-score-toggle');
        const details = panel.querySelector('#mwi-score-details');
        if (toggleBtn && details) {
            toggleBtn.addEventListener('click', () => {
                const isCollapsed = details.style.display === 'none';
                details.style.display = isCollapsed ? 'block' : 'none';
                toggleBtn.title = withoutTalismans(scoreData, 'combat');
                toggleBtn.textContent =
                    (isCollapsed ? '- ' : '+ ') +
                    `Combat Score: ${scoreData.incomplete ? '≥ ' : ''}${numberFormatter(scoreData.total.toFixed(1))}${equipmentHiddenText}`;
            });
        }

        // Toggle house breakdown
        const houseToggle = panel.querySelector('#mwi-house-toggle');
        const houseBreakdown = panel.querySelector('#mwi-house-breakdown');
        if (houseToggle && houseBreakdown) {
            houseToggle.addEventListener('click', () => {
                const isCollapsed = houseBreakdown.style.display === 'none';
                houseBreakdown.style.display = isCollapsed ? 'block' : 'none';
                houseToggle.textContent =
                    (isCollapsed ? '- ' : '+ ') + `House: ${numberFormatter(scoreData.house.toFixed(1))}`;
            });
        }

        // Toggle ability breakdown
        const abilityToggle = panel.querySelector('#mwi-ability-toggle');
        const abilityBreakdown = panel.querySelector('#mwi-ability-breakdown');
        if (abilityToggle && abilityBreakdown) {
            abilityToggle.addEventListener('click', () => {
                const isCollapsed = abilityBreakdown.style.display === 'none';
                abilityBreakdown.style.display = isCollapsed ? 'block' : 'none';
                abilityToggle.textContent =
                    (isCollapsed ? '- ' : '+ ') + `Ability: ${numberFormatter(scoreData.ability.toFixed(1))}`;
            });
        }

        // Toggle equipment breakdown
        const equipmentToggle = panel.querySelector('#mwi-equipment-toggle');
        const equipmentBreakdown = panel.querySelector('#mwi-equipment-breakdown');
        if (equipmentToggle && equipmentBreakdown) {
            equipmentToggle.addEventListener('click', () => {
                const isCollapsed = equipmentBreakdown.style.display === 'none';
                equipmentBreakdown.style.display = isCollapsed ? 'block' : 'none';
                equipmentToggle.textContent =
                    (isCollapsed ? '- ' : '+ ') + `Equipment: ${equipmentFigure(scoreData, scoreData.equipment)}`;
            });
        }

        // Toggle skiller score details
        const skillerScoreToggle = panel.querySelector('#mwi-skiller-score-toggle');
        const skillerScoreDetails = panel.querySelector('#mwi-skiller-score-details');
        if (skillerScoreToggle && skillerScoreDetails) {
            skillerScoreToggle.addEventListener('click', () => {
                const isCollapsed = skillerScoreDetails.style.display === 'none';
                skillerScoreDetails.style.display = isCollapsed ? 'block' : 'none';
                skillerScoreToggle.title = withoutTalismans(scoreData, 'skiller');
                skillerScoreToggle.textContent =
                    (isCollapsed ? '- ' : '+ ') +
                    `Skiller Score: ${scoreData.skillerIncomplete ? '≥ ' : ''}${numberFormatter(scoreData.skillerTotal.toFixed(1))}${equipmentHiddenText}`;
            });
        }

        // Toggle skiller equipment breakdown
        const skillerEquipmentToggle = panel.querySelector('#mwi-skiller-equipment-toggle');
        const skillerEquipmentBreakdown = panel.querySelector('#mwi-skiller-equipment-breakdown');
        if (skillerEquipmentToggle && skillerEquipmentBreakdown) {
            skillerEquipmentToggle.addEventListener('click', () => {
                const isCollapsed = skillerEquipmentBreakdown.style.display === 'none';
                skillerEquipmentBreakdown.style.display = isCollapsed ? 'block' : 'none';
                skillerEquipmentToggle.textContent =
                    (isCollapsed ? '- ' : '+ ') +
                    `Equipment: ${equipmentFigure(scoreData, scoreData.skillerEquipment)}`;
            });
        }

        // Toggle guild shrine and talisman breakdowns — absent when the payload carried neither
        for (const [prefix, score, label] of [
            ['mwi-guild-shrine', scoreData.guildShrineCombat, 'Guild Shrine'],
            ['mwi-skiller-guild-shrine', scoreData.skillerGuildShrine, 'Guild Shrine'],
            ['mwi-talisman', scoreData.talismanCombat, 'Talismans'],
            ['mwi-skiller-talisman', scoreData.skillerTalisman, 'Talismans'],
        ]) {
            const shrineToggle = panel.querySelector(`#${prefix}-toggle`);
            const shrineBreakdown = panel.querySelector(`#${prefix}-breakdown`);
            if (!shrineToggle || !shrineBreakdown) continue;
            shrineToggle.addEventListener('click', () => {
                const isCollapsed = shrineBreakdown.style.display === 'none';
                shrineBreakdown.style.display = isCollapsed ? 'block' : 'none';
                shrineToggle.textContent =
                    (isCollapsed ? '- ' : '+ ') + `${label}: ${numberFormatter((score || 0).toFixed(1))}`;
            });
        }

        // Combat Sim Export button, plus the small ▾ that switches its format
        const combatSimBtn = panel.querySelector('#mwi-combat-sim-export-btn');
        const simFormatBtn = panel.querySelector('#mwi-combat-sim-format-btn');
        const simFormatDropdown = panel.querySelector('#mwi-combat-sim-format-dropdown');
        // Mutable across this closure so every handler below (main button, menu
        // items, the loadout export further down) reads and sets the same value.
        const simFormatState = { format: SIM_EXPORT_FORMATS.METZ };

        const applySimFormatLabel = () => {
            if (combatSimBtn) {
                combatSimBtn.textContent = SIM_EXPORT_FORMAT_LABELS[simFormatState.format];
                // A status still showing puts this label back when it clears, not the format left behind
                if (combatSimBtn._statusRest) combatSimBtn._statusRest.text = combatSimBtn.textContent;
            }
        };

        // Marks the radio-style FORMAT option that matches the current choice;
        // re-run whenever the choice changes so the check mark follows it.
        const updateFormatMarkers = () => {
            simFormatDropdown?.querySelectorAll('.mwi-combat-sim-format-option').forEach((opt) => {
                const marker = opt.querySelector('.mwi-combat-sim-format-marker');
                if (marker) marker.textContent = opt.dataset.format === simFormatState.format ? '✓' : '';
            });
        };

        this.getSimExportFormat().then((format) => {
            simFormatState.format = format;
            applySimFormatLabel();
            updateFormatMarkers();
        });

        // The exports copy the profile this panel was drawn for. The stored `currentProfileId` is one key every
        // tab shares, so another tab opening a profile would otherwise make this panel copy that player.
        const panelProfileId = this.profileCharacterId(profileData);

        if (combatSimBtn) {
            combatSimBtn.addEventListener('click', async () => {
                await this.handleCombatSimExport(combatSimBtn, simFormatState.format, panelProfileId);
            });
            combatSimBtn.addEventListener('mouseenter', () => {
                combatSimBtn.style.opacity = '0.8';
            });
            combatSimBtn.addEventListener('mouseleave', () => {
                combatSimBtn.style.opacity = '1';
            });
        }

        if (simFormatBtn && simFormatDropdown) {
            simFormatBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                simFormatDropdown.style.display = simFormatDropdown.style.display === 'none' ? 'block' : 'none';
            });
            simFormatBtn.addEventListener('mouseenter', () => {
                simFormatBtn.style.opacity = '0.8';
            });
            simFormatBtn.addEventListener('mouseleave', () => {
                simFormatBtn.style.opacity = '1';
            });

            const closeSimFormatDropdown = () => {
                simFormatDropdown.style.display = 'none';
            };

            simFormatDropdown.querySelectorAll('.mwi-combat-sim-format-option').forEach((opt) => {
                opt.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const format = opt.dataset.format;
                    simFormatState.format = format;
                    applySimFormatLabel();
                    updateFormatMarkers();
                    closeSimFormatDropdown();
                    await this.setSimExportFormat(format);
                    this.partyList.refresh();
                    if (combatSimBtn) {
                        await this.handleCombatSimExport(combatSimBtn, format, panelProfileId);
                    }
                });
                opt.addEventListener('mouseenter', () => {
                    opt.style.background = 'rgba(255,255,255,0.1)';
                });
                opt.addEventListener('mouseleave', () => {
                    opt.style.background = '';
                });
            });

            // The "export a saved loadout" section is own-profile-only, and only
            // when there is something saved — otherwise it stays hidden and the
            // menu is FORMAT alone, matching another player's profile.
            const loadoutProfileCharId =
                profileData?.profile?.sharableCharacter?.id ||
                profileData?.profile?.characterSkills?.[0]?.characterID ||
                profileData?.profile?.character?.id;
            const isOwnCharacterForLoadouts = loadoutProfileCharId === dataManager.getCurrentCharacterId();
            const loadoutSection = simFormatDropdown.querySelector('#mwi-combat-sim-loadout-section');
            const loadoutList = simFormatDropdown.querySelector('#mwi-combat-sim-loadout-list');
            if (isOwnCharacterForLoadouts && loadoutSection && loadoutList) {
                const combatSnapshots = loadoutSnapshot
                    .getAllSnapshots()
                    .filter((s) => s.actionTypeHrid === '/action_types/combat');
                if (combatSnapshots.length > 0) {
                    loadoutSection.style.display = 'block';

                    loadoutList.innerHTML = combatSnapshots
                        .map(
                            (s) => `<div style="display: flex; align-items: center;">
                                <div class="mwi-combat-sim-loadout-option" data-name="${escapeHtml(s.name)}" data-snapshot-id="${escapeHtml(String(s.id ?? ''))}" style="
                                    flex: 1;
                                    min-width: 0;
                                    padding: 6px 10px 6px 24px;
                                    cursor: pointer;
                                    font-size: 0.8rem;
                                    color: #ddd;
                                    white-space: nowrap;
                                    overflow: hidden;
                                    text-overflow: ellipsis;
                                ">${escapeHtml(s.name)}</div>
                                <div class="mwi-combat-sim-party-export-option" data-name="${escapeHtml(s.name)}" data-snapshot-id="${escapeHtml(String(s.id ?? ''))}" title="Export full party with this loadout" style="
                                    flex-shrink: 0;
                                    padding: 6px 8px;
                                    cursor: pointer;
                                    font-size: 0.8rem;
                                ">👥</div>
                            </div>`
                        )
                        .join('');

                    loadoutList.querySelectorAll('.mwi-combat-sim-loadout-option').forEach((opt) => {
                        opt.addEventListener('click', async (e) => {
                            e.stopPropagation();
                            closeSimFormatDropdown();
                            await this.handleCombatSimExportFromSnapshot(
                                opt.dataset.snapshotId || opt.dataset.name,
                                combatSimBtn,
                                simFormatState.format
                            );
                        });
                        opt.addEventListener('mouseenter', () => {
                            opt.style.background = 'rgba(255,255,255,0.1)';
                        });
                        opt.addEventListener('mouseleave', () => {
                            opt.style.background = '';
                        });
                    });

                    loadoutList.querySelectorAll('.mwi-combat-sim-party-export-option').forEach((opt) => {
                        opt.addEventListener('click', async (e) => {
                            e.stopPropagation();
                            closeSimFormatDropdown();
                            await this.showPartyExportPreview(
                                opt.dataset.snapshotId || opt.dataset.name,
                                panel,
                                simFormatState.format
                            );
                        });
                        opt.addEventListener('mouseenter', () => {
                            opt.style.background = 'rgba(255,255,255,0.1)';
                        });
                        opt.addEventListener('mouseleave', () => {
                            opt.style.background = '';
                        });
                    });
                }
            }

            const outsideClickCloser = (e) => {
                if (!simFormatDropdown.contains(e.target) && e.target !== simFormatBtn) {
                    closeSimFormatDropdown();
                }
            };
            const escapeCloser = (e) => {
                if (e.key !== 'Escape' || simFormatDropdown.style.display === 'none') return;
                e.preventDefault(); // spent: a panel behind this stays open
                closeSimFormatDropdown();
            };
            document.addEventListener('click', outsideClickCloser);
            document.addEventListener('keydown', escapeCloser);

            // Removed explicitly on teardown (see the close button, the cleanup
            // observer and disable() below) rather than left to self-detect on
            // the next stray click, so the listeners never outlive the panel.
            const previousCleanup = panel._simFormatDropdownCleanup;
            panel._simFormatDropdownCleanup = () => {
                document.removeEventListener('click', outsideClickCloser);
                document.removeEventListener('keydown', escapeCloser);
                previousCleanup?.();
            };
        }

        // Sim Character button - opens combat sim UI with profile data
        const simCharBtn = panel.querySelector('#mwi-sim-character-btn');
        if (simCharBtn) {
            simCharBtn.addEventListener('click', () => {
                const playerName = profileData?.profile?.sharableCharacter?.name || 'Player';
                const dto = buildPlayerDTOFromProfile(profileData);
                if (!dto) {
                    simCharBtn.textContent = '\u2717 No Data';
                    simCharBtn.style.background = config.COLOR_LOSS;
                    this.timerRegistry.scheduleTimeout(() => {
                        simCharBtn.textContent = 'Sim Character';
                        simCharBtn.style.background = BUTTON_LOOK.primary.rest;
                    }, 3000);
                    return;
                }
                combatSimUI.openWithExternalDTO(dto, playerName);
            });
            simCharBtn.addEventListener('mouseenter', () => {
                simCharBtn.style.opacity = '0.8';
            });
            simCharBtn.addEventListener('mouseleave', () => {
                simCharBtn.style.opacity = '1';
            });
        }

        // Milkonomy Export button
        const milkonomyBtn = panel.querySelector('#mwi-milkonomy-export-btn');
        if (milkonomyBtn) {
            milkonomyBtn.addEventListener('click', async () => {
                await this.handleMilkonomyExport(milkonomyBtn, panelProfileId);
            });
            milkonomyBtn.addEventListener('mouseenter', () => {
                milkonomyBtn.style.opacity = '0.8';
            });
            milkonomyBtn.addEventListener('mouseleave', () => {
                milkonomyBtn.style.opacity = '1';
            });
        }

        // View Card button
        const viewCardBtn = panel.querySelector('#mwi-character-card-btn');
        if (viewCardBtn) {
            viewCardBtn.addEventListener('click', () => {
                handleViewCardClick(profileData);
            });
            viewCardBtn.addEventListener('mouseenter', () => {
                viewCardBtn.style.opacity = '0.8';
            });
            viewCardBtn.addEventListener('mouseleave', () => {
                viewCardBtn.style.opacity = '1';
            });
        }

        // Loadout dropdown for own character only
        const loadoutBtn = panel.querySelector('#mwi-character-card-loadout-btn');
        const loadoutDropdown = panel.querySelector('#mwi-loadout-dropdown');
        if (loadoutBtn && loadoutDropdown) {
            const profileCharId =
                profileData?.profile?.sharableCharacter?.id ||
                profileData?.profile?.characterSkills?.[0]?.characterID ||
                profileData?.profile?.character?.id;
            const isOwnCharacter = profileCharId === dataManager.getCurrentCharacterId();
            if (isOwnCharacter) {
                const snapshots = loadoutSnapshot.getAllSnapshots();
                if (snapshots.length > 0) {
                    loadoutBtn.style.display = '';

                    loadoutDropdown.innerHTML = snapshots
                        .map(
                            (s) =>
                                `<div class="mwi-loadout-option" data-name="${escapeHtml(s.name)}" data-snapshot-id="${escapeHtml(String(s.id ?? ''))}" style="
                                padding: 6px 10px;
                                cursor: pointer;
                                font-size: 0.8rem;
                                border-bottom: 1px solid #333;
                                color: #ddd;
                                white-space: nowrap;
                                overflow: hidden;
                                text-overflow: ellipsis;
                            ">${escapeHtml(s.name)}</div>`
                        )
                        .join('');

                    loadoutBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        loadoutDropdown.style.display = loadoutDropdown.style.display === 'none' ? 'block' : 'none';
                    });
                    loadoutBtn.addEventListener('mouseenter', () => {
                        loadoutBtn.style.opacity = '0.8';
                    });
                    loadoutBtn.addEventListener('mouseleave', () => {
                        loadoutBtn.style.opacity = '1';
                    });

                    loadoutDropdown.querySelectorAll('.mwi-loadout-option').forEach((opt) => {
                        opt.addEventListener('click', () => {
                            handleViewCardFromSnapshot(opt.dataset.name, opt.dataset.snapshotId);
                            loadoutDropdown.style.display = 'none';
                        });
                        opt.addEventListener('mouseenter', () => {
                            opt.style.background = 'rgba(255,255,255,0.1)';
                        });
                        opt.addEventListener('mouseleave', () => {
                            opt.style.background = '';
                        });
                    });

                    const closeDropdown = (e) => {
                        if (!document.body.contains(loadoutDropdown)) {
                            document.removeEventListener('click', closeDropdown);
                            return;
                        }
                        if (!loadoutDropdown.contains(e.target) && e.target !== loadoutBtn) {
                            loadoutDropdown.style.display = 'none';
                        }
                    };
                    document.addEventListener('click', closeDropdown);
                }
            }
        }
    }

    /**
     * Show abilities & triggers panel below profile
     * @param {Object} profileData - Profile data
     * @param {Element} modalContainer - Modal container element
     */
    showAbilitiesTriggersPanel(profileData, modalContainer) {
        // Remove existing abilities panel if any
        if (this.currentAbilitiesPanel) {
            this.currentAbilitiesPanel._detachResize?.();
            this.currentAbilitiesPanel.remove();
            this.currentAbilitiesPanel = null;
        }

        // Build abilities and triggers HTML
        const abilitiesTriggersHTML = this.buildAbilitiesTriggersHTML(profileData);

        // Don't show panel if no data
        if (!abilitiesTriggersHTML) {
            return;
        }

        const playerName = profileData.profile?.sharableCharacter?.name || 'Player';

        // Create panel element
        const panel = document.createElement('div');
        panel.id = 'mwi-abilities-triggers-panel';
        panel.style.cssText = `
            position: fixed;
            background: ${GAME_FRAME.background};
            border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius};
            padding: 12px;
            min-width: 300px;
            max-width: 400px;
            max-height: ${ABILITIES_DEFAULT_MAX_HEIGHT}px;
            font-size: 0.875rem;
            z-index: ${config.Z_FLOATING_PANEL};
            box-shadow: ${GAME_FRAME.boxShadow};
            display: flex;
            flex-direction: column;
        `;

        // Create panel HTML
        panel.innerHTML = `
            <div id="mwi-abilities-header" style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; flex-shrink: 0; cursor: move; user-select: none;">
                <div style="font-weight: bold; color: ${GAME_COLORS.text}; font-size: 0.9rem;">${escapeHtml(playerName)} - Abilities & Triggers</div>
                <div style="display: flex; align-items: center; gap: 4px;">
                    <span id="mwi-abilities-expand-btn" style="
                        cursor: pointer;
                        font-size: 14px;
                        color: #aaa;
                        padding: 0 5px;
                        line-height: 1;
                        user-select: none;
                    " title="Expand / Collapse">⤢</span>
                    <span id="mwi-abilities-close-btn" style="
                        cursor: pointer;
                        font-size: 18px;
                        color: #aaa;
                        padding: 0 5px;
                        line-height: 1;
                    " title="Close">×</span>
                </div>
            </div>
            <div style="cursor: pointer; font-weight: bold; margin-bottom: 8px; color: ${GAME_COLORS.text}; flex-shrink: 0;" id="mwi-abilities-toggle">
                + Show Details
            </div>
            <div id="mwi-abilities-details" style="display: none; overflow-y: auto; flex: 1; min-height: 0;">
                ${abilitiesTriggersHTML}
            </div>
        `;

        markToolashaSurface(panel, 'popover');
        document.body.appendChild(panel);
        performanceMonitor.markDrawn('Abilities panel');
        this.currentAbilitiesPanel = panel;

        this.wireResize(panel, 'profileAbilities', {
            min: { width: 300, height: 100 },
            defaults: { maxWidth: '400px', maxHeight: `${ABILITIES_DEFAULT_MAX_HEIGHT}px` },
        });

        // Set up event listeners
        this.setupAbilitiesPanelEvents(panel, modalContainer);

        // Set up cleanup observer
        this.setupAbilitiesCleanupObserver(panel, modalContainer);

        this.placeCards(modalContainer);
    }

    /**
     * Set up abilities panel event listeners
     * @param {Element} panel - Abilities panel element
     * @param {Element} modal - The profile window
     */
    setupAbilitiesPanelEvents(panel, modal) {
        // Close button
        const closeBtn = panel.querySelector('#mwi-abilities-close-btn');
        if (closeBtn) {
            closeBtn.addEventListener('click', () => {
                panel._detachResize?.();
                panel.remove();
                this.currentAbilitiesPanel = null;
                this.cardFollower?.update();
            });
            closeBtn.addEventListener('mouseover', () => {
                closeBtn.style.color = '#fff';
            });
            closeBtn.addEventListener('mouseout', () => {
                closeBtn.style.color = '#aaa';
            });
        }

        // Expand / collapse button
        const expandBtn = panel.querySelector('#mwi-abilities-expand-btn');
        const toggleBtn = panel.querySelector('#mwi-abilities-toggle');
        const details = panel.querySelector('#mwi-abilities-details');
        if (expandBtn) {
            expandBtn.addEventListener('click', () => {
                // A dragged size would hold the panel at that height whatever the cap says, so
                // expanding hands the sizing back to the content first
                // The saved size stays: this only lifts the inline height for the session
                if (panel.style.height) panel.style.height = '';
                panel._placed = null;
                const expanded = !panel._expanded;
                panel._expanded = expanded;
                // It may have to lie over the window or the other card
                if (expanded) bringPanelToFront(panel);
                panel.style.maxHeight = expanded ? 'none' : `${ABILITIES_DEFAULT_MAX_HEIGHT}px`;
                expandBtn.textContent = expanded ? '⤡' : '⤢';
                expandBtn.title = expanded ? 'Collapse' : 'Expand';

                if (expanded && details && details.style.display === 'none') {
                    details.style.display = 'block';
                    if (toggleBtn) toggleBtn.textContent = '- Hide Details';
                }

                this.cardFollower?.update();
            });
            expandBtn.addEventListener('mouseover', () => {
                expandBtn.style.color = '#fff';
            });
            expandBtn.addEventListener('mouseout', () => {
                expandBtn.style.color = '#aaa';
            });
        }

        // Toggle details
        if (toggleBtn && details) {
            toggleBtn.addEventListener('click', () => {
                const isCollapsed = details.style.display === 'none';
                details.style.display = isCollapsed ? 'block' : 'none';
                toggleBtn.textContent = (isCollapsed ? '- ' : '+ ') + (isCollapsed ? 'Hide Details' : 'Show Details');
                this.cardFollower?.update();
            });
        }

        // Drag to move through the shared handle, position remembered across
        // profiles and reloads like the other floating panels
        const header = panel.querySelector('#mwi-abilities-header');
        if (header) this.wireDrag(panel, header, 'profileAbilities', modal);
    }

    /**
     * Set up cleanup observer for abilities panel
     * @param {Element} panel - Abilities panel element
     * @param {Element} modal - Modal container element
     */
    setupAbilitiesCleanupObserver(panel, modal) {
        // Defensive check for document.body
        if (!document.body) {
            console.warn('[Combat Score] document.body not available for abilities cleanup observer');
            return;
        }

        const cleanupObserver = createMutationWatcher(
            document.body,
            () => {
                if (
                    !document.body.contains(modal) ||
                    !document.querySelector('div[class*="SharableProfile_overviewTab"]')
                ) {
                    panel._detachResize?.();
                    panel.remove();
                    this.currentAbilitiesPanel = null;
                    this.cardFollower?.update();
                    cleanupObserver();
                }
            },
            {
                childList: true,
                subtree: true,
            }
        );
    }

    /**
     * Set up cleanup observer to remove panel when modal closes
     * @param {Element} panel - Score panel element
     * @param {Element} modal - Modal container element
     */
    setupCleanupObserver(panel, modal) {
        // Defensive check for document.body
        if (!document.body) {
            console.warn('[Combat Score] document.body not available for cleanup observer');
            return;
        }

        const cleanupObserver = createMutationWatcher(
            document.body,
            () => {
                if (
                    !document.body.contains(modal) ||
                    !document.querySelector('div[class*="SharableProfile_overviewTab"]')
                ) {
                    panel._simFormatDropdownCleanup?.();
                    panel._detachResize?.();
                    panel.remove();
                    this.currentPanel = null;
                    this.cardFollower?.update();
                    cleanupObserver();
                }
            },
            {
                childList: true,
                subtree: true,
            }
        );
    }

    /**
     * Read the viewer's remembered sim export format from storage.
     * @returns {Promise<string>} One of SIM_EXPORT_FORMATS, defaulting to Metz when unset or unreadable
     */
    async getSimExportFormat() {
        try {
            const stored = await storage.get(SIM_EXPORT_FORMAT_STORAGE_KEY, 'combatExport', SIM_EXPORT_FORMATS.METZ);
            return stored === SIM_EXPORT_FORMATS.SHYKAI ? SIM_EXPORT_FORMATS.SHYKAI : SIM_EXPORT_FORMATS.METZ;
        } catch (error) {
            console.error('[Combat Score] Failed to read sim export format:', error);
            return SIM_EXPORT_FORMATS.METZ;
        }
    }

    /**
     * Persist the viewer's chosen sim export format so the next panel opens on it.
     * @param {string} format - One of SIM_EXPORT_FORMATS
     */
    async setSimExportFormat(format) {
        try {
            await storage.set(SIM_EXPORT_FORMAT_STORAGE_KEY, format, 'combatExport', true);
        } catch (error) {
            console.error('[Combat Score] Failed to persist sim export format:', error);
        }
    }

    /**
     * Show a transient status on a button, then restore its original label and background.
     * @param {Element} button - Button element
     * @param {string} text - Status text, e.g. '✓ Copied'
     * @param {string} background - Status background color
     * @param {string} originalText - Text to restore after the delay
     * @param {string} originalBg - Background to restore after the delay
     */
    showButtonStatus(button, text, background, originalText, originalBg) {
        // A press while a status still shows read that status as the label, and its timer then put it back for
        // good: the label the first status replaced is kept until a timer restores it
        if (!button._statusRest) button._statusRest = { text: originalText, background: originalBg };
        if (button._statusTimer) this.timerRegistry.cancelTimeout(button._statusTimer);
        button.textContent = text;
        button.style.background = background;
        button._statusTimer = this.timerRegistry.scheduleTimeout(() => {
            const rest = button._statusRest;
            button._statusRest = null;
            button._statusTimer = null;
            button.textContent = rest.text;
            button.style.background = rest.background;
        }, 3000);
    }

    /**
     * The status for a copied export. Another player's profile that shows no equipment (hidden, or none worn)
     * exports them with empty slots, so the status says so instead of reading like a complete build.
     * @param {number|null} profileId - Profile being viewed, or null for the viewer's own character
     * @returns {Promise<string>}
     */
    async copiedStatus(profileId) {
        const plain = '✓ Copied';
        if (!profileId || String(profileId) === String(dataManager.getCurrentCharacterId())) return plain;
        try {
            const profile = (await getProfileList()).find((entry) => String(entry.characterID) === String(profileId));
            return profile && sharedProfileStatus(profile).gearless ? '✓ Copied, no gear' : plain;
        } catch (error) {
            console.error('[Combat Score] Could not check the exported profile for gear:', error);
            return plain;
        }
    }

    /**
     * Build the clipboard-ready export string for the plain (non-loadout) export, in the given format.
     * @param {string} format - One of SIM_EXPORT_FORMATS
     * @param {number|null} currentProfileId - Profile being viewed, or null for the viewer's own character
     * @returns {Promise<string|null>} JSON string, or null when the underlying builder has no data
     */
    async buildPlainExportString(format, currentProfileId) {
        if (format === SIM_EXPORT_FORMATS.SHYKAI) {
            // Single-player format: pasteable straight into Shykai / szerra shrine sim's "Player 1 import".
            const exportData = await constructExportObject(currentProfileId, true);
            return exportData ? JSON.stringify(exportData.exportObj) : null;
        }

        const character = await constructMetzCharacterExport(currentProfileId);
        return character ? JSON.stringify(character) : null;
    }

    /**
     * Build the clipboard-ready export string for a loadout snapshot override, in the given format.
     * @param {string} format - One of SIM_EXPORT_FORMATS
     * @param {Object} snapshot - Loadout snapshot (see loadout-snapshot.js)
     * @returns {Promise<string|null>} JSON string, or null when the underlying builder has no data
     */
    async buildSnapshotExportString(format, snapshot) {
        if (format === SIM_EXPORT_FORMATS.SHYKAI) {
            const exportData = await constructExportObject(null, true);
            if (!exportData) return null;

            return JSON.stringify(this.applySnapshotToShykaiPlayer(exportData.exportObj, snapshot));
        }

        const character = await constructMetzCharacterExport(null);
        if (!character) return null;

        return JSON.stringify(applyLoadoutOverrideToMetzCharacter(character, this.buildMetzSnapshotOverride(snapshot)));
    }

    /**
     * Wear a saved loadout on a Shykai sim player object, shared by the single-player loadout
     * export and the full-party one so both wear a loadout identically.
     * @param {Object} playerObj - Shykai player object (a `constructExportObject` slot, parsed); mutated
     * @param {Object} snapshot - Loadout snapshot (see loadout-snapshot.js)
     * @returns {Object} The same player object
     */
    applySnapshotToShykaiPlayer(playerObj, snapshot) {
        const clientObj = dataManager.getInitClientData();

        // Override equipment from snapshot. The levels come from the
        // loadout's own rule rather than the wearable hash: a loadout in
        // "highest owned" mode wears the best copy owned now, and the hash
        // holds whatever it was when the loadout was last saved — usually 0.
        playerObj.player.equipment = loadoutSnapshot.resolveEquipment(snapshot);

        // The loadout's own talismans, to go with its own belt: never the ones slotted right now, which would pair
        // this belt with a build that never existed. A loadout naming none wears none; a server without talismans
        // gets no field.
        if (dataManager.hasTalismansLoaded()) {
            playerObj.player.slottedTalismans =
                slottedCombatTalismansForSim(
                    resolveLoadoutTalismans(snapshot.talismanIdMap, dataManager.getCharacterTalismans())
                ) || [];
        } else {
            delete playerObj.player.slottedTalismans;
        }

        // Override abilities from snapshot. Build ability level lookup from
        // all learned abilities (not just currently equipped).
        const characterData = dataManager.characterData;
        const abilityLevelMap = {};
        for (const ab of characterData?.characterAbilities || []) {
            if (ab.abilityHrid) abilityLevelMap[ab.abilityHrid] = ab.level || 1;
        }

        // Map snapshot abilities to sim format (slot 0 = special, slots 1-4 = normal)
        playerObj.abilities = [
            { abilityHrid: '', level: 1 },
            { abilityHrid: '', level: 1 },
            { abilityHrid: '', level: 1 },
            { abilityHrid: '', level: 1 },
            { abilityHrid: '', level: 1 },
        ];
        let normalAbilityIndex = 1;
        for (const ability of snapshot.abilities) {
            if (!ability.abilityHrid) continue;
            const isSpecial = clientObj?.abilityDetailMap?.[ability.abilityHrid]?.isSpecialAbility || false;
            const level = abilityLevelMap[ability.abilityHrid] || 1;

            if (isSpecial) {
                playerObj.abilities[0] = { abilityHrid: ability.abilityHrid, level };
            } else if (normalAbilityIndex < 5) {
                playerObj.abilities[normalAbilityIndex++] = {
                    abilityHrid: ability.abilityHrid,
                    level,
                };
            }
        }

        // Override triggers from snapshot (includes all configured triggers regardless of equip state)
        playerObj.triggerMap = {
            ...(snapshot.abilityCombatTriggersMap || {}),
            ...(snapshot.consumableCombatTriggersMap || {}),
        };

        // Override food from snapshot
        playerObj.food = { '/action_types/combat': [] };
        for (let i = 0; i < 3; i++) {
            playerObj.food['/action_types/combat'][i] = {
                itemHrid: snapshot.food?.[i]?.itemHrid || '',
            };
        }

        // Override drinks from snapshot
        playerObj.drinks = { '/action_types/combat': [] };
        for (let i = 0; i < 3; i++) {
            playerObj.drinks['/action_types/combat'][i] = {
                itemHrid: snapshot.drinks?.[i]?.itemHrid || '',
            };
        }

        return playerObj;
    }

    /**
     * The `applyLoadoutOverrideToMetzCharacter` parameters for a saved loadout, shared by the
     * single-character loadout export and the full-party one so both wear a loadout identically.
     * @param {Object} snapshot - Loadout snapshot (see loadout-snapshot.js)
     * @returns {{equipment: Array<Object>, abilities: Array<Object|null>, triggerMap: Object,
     *   food: Array<Object>, drinks: Array<Object>, talismans: Array<Object>}}
     */
    buildMetzSnapshotOverride(snapshot) {
        // Build the native five slots directly from the saved 1-based slot numbers. The
        // Metz adapter then emits its compact ability list in that same priority order.
        const characterData = dataManager.characterData;
        const abilityLevelMap = {};
        for (const ab of characterData?.characterAbilities || []) {
            if (ab.abilityHrid) abilityLevelMap[ab.abilityHrid] = ab.level || 1;
        }
        const abilities = Array(5).fill(null);
        for (const ability of snapshot.abilities || []) {
            if (!ability.abilityHrid) continue;
            const index = Number(ability.slot) - 1;
            if (index < 0 || index >= abilities.length) continue;
            abilities[index] = {
                abilityHrid: ability.abilityHrid,
                level: abilityLevelMap[ability.abilityHrid] || 1,
            };
        }

        return {
            equipment: loadoutSnapshot.resolveEquipment(snapshot),
            abilities,
            triggerMap: {
                ...(snapshot.abilityCombatTriggersMap || {}),
                ...(snapshot.consumableCombatTriggersMap || {}),
            },
            food: snapshot.food,
            drinks: snapshot.drinks,
            // The loadout's own, as in applySnapshotToShykaiPlayer: one that names none wears none
            talismans:
                slottedCombatTalismansForSim(
                    resolveLoadoutTalismans(snapshot.talismanIdMap, dataManager.getCharacterTalismans())
                ) || [],
        };
    }

    /**
     * Show the "export full party" preview under the sim export button: every party member with
     * how old their cached profile is (or that it is missing), so a stale or absent teammate is
     * seen before the paste rather than discovered in the sim. Its Copy button exports the team
     * with the named saved loadout on your own character.
     * @param {string} snapshotName - Saved combat loadout to wear on your own character
     * @param {Element} panel - The combat score panel holding the sim export button
     * @param {string} [format] - One of SIM_EXPORT_FORMATS, the paste format the Copy button builds
     */
    async showPartyExportPreview(snapshotName, panel, format = SIM_EXPORT_FORMATS.METZ) {
        const wrapper = panel?.querySelector('#mwi-combat-sim-wrapper');
        if (!wrapper) return;
        wrapper._closePartyExportPreview?.();

        // Captured before the await: a character switch while profiles load must not pair one
        // character's loadout with another's party
        const characterId = dataManager.getCurrentCharacterId();
        const characterData = dataManager.characterData;
        // Only the latest click renders: an earlier one whose profiles load last
        // would otherwise replace the newer preview with its own loadout
        const request = (this._partyExportPreviewRequest = (this._partyExportPreviewRequest || 0) + 1);
        const profileList = await getProfileList();
        if (request !== this._partyExportPreviewRequest) return;
        if (dataManager.getCurrentCharacterId() !== characterId || !panel.isConnected) return;
        // Again after the await, in case a preview was opened some other way meanwhile
        wrapper._closePartyExportPreview?.();

        // Only the Metz export wears a stored View Loadout; the Shykai party export stays profile-only
        const members = describePartyProfiles(characterData, profileList, Date.now(), {
            sharedLoadouts: format !== SIM_EXPORT_FORMATS.SHYKAI,
        });
        // A 'loadout' note says which gear is used; it is not a problem to fix
        const needsAttention = (member) => member.warning && member.warning.level !== 'loadout';
        const rowHtml = (name, label, color, title) =>
            `<div title="${escapeHtml(title)}" style="display: flex; justify-content: space-between; gap: 8px; padding: 2px 0; color: ${color};">
                <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(name)}</span>
                <span style="flex-shrink: 0;">${escapeHtml(label)}</span>
            </div>`;
        const rows = [
            rowHtml(
                characterData?.character?.name || 'You',
                findCombatSnapshot(snapshotName)?.name || snapshotName,
                '#ddd',
                'Your saved loadout'
            ),
            ...members.map((member) => {
                const label = partyMemberLabel(member);
                const color = needsAttention(member) ? config.COLOR_WARNING : '#ddd';
                return rowHtml(member.name, label, color, member.warning?.text || '');
            }),
        ];
        const pasteHint =
            format === SIM_EXPORT_FORMATS.SHYKAI
                ? 'Paste into “All players import” on the Group Combat tab.'
                : 'Paste into the sim’s team import.';
        let note = '';
        if (members.length === 0) {
            note = 'Not in a party: only you will be exported.';
        } else if (members.some(needsAttention)) {
            note = 'Open a teammate’s profile to refresh it. Hover a name for details.';
        }

        const preview = document.createElement('div');
        preview.id = 'mwi-party-export-preview';
        preview.style.cssText = `
            position: absolute;
            top: 100%;
            right: 0;
            width: 250px;
            margin-top: 2px;
            padding: 8px 10px;
            background: ${GAME_FRAME.background};
            border: ${GAME_FRAME.border};
            border-radius: ${GAME_FRAME.borderRadius};
            font-size: 0.8rem;
            z-index: 10003;
        `;
        preview.innerHTML = `
            <div style="font-weight: bold; margin-bottom: 4px; color: ${GAME_COLORS.text};">Export Full Party</div>
            ${rows.join('')}
            ${note ? `<div style="color: #888; padding-top: 4px;">${note}</div>` : ''}
            <div style="color: #888; padding-top: 4px;">${pasteHint}</div>
            <button id="mwi-party-export-copy-btn" style="
                margin-top: 8px;
                padding: 6px 10px;
                width: 100%;
                background: ${BUTTON_LOOK.primary.rest};
                color: ${GAME_COLORS.text};
                border: none;
                border-radius: 4px;
                cursor: pointer;
                font-weight: bold;
                font-size: 0.8rem;
            ">Copy Party Export</button>
        `;
        wrapper.appendChild(preview);

        const outsideCloser = (e) => {
            if (!preview.contains(e.target)) closePreview();
        };
        const escapeCloser = (e) => {
            if (e.key !== 'Escape') return;
            e.preventDefault(); // spent: a panel behind this stays open
            closePreview();
        };
        const closePreview = () => {
            preview.remove();
            document.removeEventListener('click', outsideCloser);
            document.removeEventListener('keydown', escapeCloser);
            if (wrapper._closePartyExportPreview === closePreview) wrapper._closePartyExportPreview = null;
        };
        wrapper._closePartyExportPreview = closePreview;
        // Deferred so the click that opened the preview does not also close it
        this.timerRegistry.scheduleTimeout(() => {
            if (!preview.isConnected) return;
            document.addEventListener('click', outsideCloser);
            document.addEventListener('keydown', escapeCloser);
        }, 0);
        const previousCleanup = panel._simFormatDropdownCleanup;
        panel._simFormatDropdownCleanup = () => {
            closePreview();
            previousCleanup?.();
        };

        // The roster the preview describes; Copy re-reads the party, so a change in between must not
        // export a different team than the one on screen
        const rosterKey = (list) =>
            list
                .map((member) => String(member.characterId))
                .sort()
                .join(',');
        const previewedRoster = rosterKey(members);

        const copyBtn = preview.querySelector('#mwi-party-export-copy-btn');
        copyBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const rosterUnchanged = () =>
                rosterKey(describePartyProfiles(dataManager.characterData, [])) === previewedRoster;
            if (!rosterUnchanged()) {
                // The party changed since the preview was drawn: show the new one instead of copying
                await this.showPartyExportPreview(snapshotName, panel, format);
                return;
            }
            const copied = await this.handleExportFullParty(
                snapshotName,
                copyBtn,
                characterId,
                rosterUnchanged,
                format
            );
            if (copied === 'roster-changed') {
                await this.showPartyExportPreview(snapshotName, panel, format);
                return;
            }
            if (copied) {
                this.timerRegistry.scheduleTimeout(closePreview, 1200);
            }
        });
    }

    /**
     * Shykai's "All players import" map (slots "1".."5", each a player JSON string) with a saved
     * loadout worn in your own slot and every teammate's slot as `constructExportObject` built it.
     * @param {Object} snapshot - Loadout snapshot (see loadout-snapshot.js)
     * @returns {Promise<Object|null>} The slot map, or null when there is no export or no slot of yours
     */
    async buildShykaiPartyExport(snapshot) {
        const exportData = await constructExportObject(null, false);
        const slot = exportData?.yourSlotIndex;
        // yourSlotIndex is null when the roster did not seat you: never overwrite a teammate's slot
        if (!exportData?.exportObj || !slot || !exportData.importedPlayerPositions?.[slot - 1]) return null;
        if (typeof exportData.exportObj[slot] !== 'string') return null;

        // The group builder keeps names apart, in `playerIDs` (the bridge labels the sim's tabs from it);
        // each occupied slot carries its player's name, as the single-player export does
        const map = { ...exportData.exportObj };
        for (let i = 1; i <= 5; i++) {
            const name = exportData.playerIDs?.[i - 1];
            if (!exportData.importedPlayerPositions[i - 1] || !name || typeof map[i] !== 'string') continue;
            map[i] = JSON.stringify({ ...JSON.parse(map[i]), name });
        }
        const playerObj = this.applySnapshotToShykaiPlayer(JSON.parse(map[slot]), snapshot);
        map[slot] = JSON.stringify(playerObj);
        return map;
    }

    /**
     * Copy the whole party as one team paste (Metz team list or Shykai "All players import" map), wearing a saved loadout on your own character
     * and each teammate's cached profile on theirs.
     * @param {string} snapshotName - Saved combat loadout to wear on your own character
     * @param {Element} button - The preview's Copy button, for status feedback
     * @param {string|number|null} characterId - The character the preview was opened for
     * @param {Function} [rosterUnchanged] - Re-checked after the export is built: the build reads the
     *   party again after an await, and a change in between must not reach the clipboard
     * @returns {Promise<boolean|'roster-changed'>} Whether the export reached the clipboard, or
     *   'roster-changed' when the party moved while it was being built
     * @param {string} [format] - One of SIM_EXPORT_FORMATS
     */
    async handleExportFullParty(
        snapshotName,
        button,
        characterId,
        rosterUnchanged = null,
        format = SIM_EXPORT_FORMATS.METZ
    ) {
        const originalText = button.textContent;
        const originalBg = button.style.background || BUTTON_LOOK.primary.rest;

        try {
            const snapshot = findCombatSnapshot(snapshotName);
            if (!snapshot || dataManager.getCurrentCharacterId() !== characterId) {
                this.showButtonStatus(button, '✗ No Data', config.COLOR_LOSS, originalText, originalBg);
                return false;
            }

            let team;
            if (format === SIM_EXPORT_FORMATS.SHYKAI) {
                team = await this.buildShykaiPartyExport(snapshot);
            } else {
                team = await constructMetzTeamExport(characterId, {
                    selfLoadoutOverride: this.buildMetzSnapshotOverride(snapshot),
                });
            }
            if (!team) {
                this.showButtonStatus(button, '✗ No Data', config.COLOR_LOSS, originalText, originalBg);
                return false;
            }
            if (rosterUnchanged && !rosterUnchanged()) return 'roster-changed';

            await navigator.clipboard.writeText(JSON.stringify(team));
            this.showButtonStatus(button, '✓ Copied', config.COLOR_PROFIT, originalText, originalBg);
            return true;
        } catch (error) {
            console.error('[Combat Score] Full party export failed:', error);
            this.showButtonStatus(button, '✗ Failed', config.COLOR_LOSS, originalText, originalBg);
            return false;
        }
    }

    /**
     * Handle Combat Sim Export button click
     * @param {Element} button - Button element
     * @param {string} format - One of SIM_EXPORT_FORMATS
     * @param {number|string} [profileId] - The profile the panel shows; the stored last-opened one when not given
     */
    async handleCombatSimExport(button, format, profileId) {
        const originalText = button.textContent;
        const originalBg = button.style.background || BUTTON_LOOK.primary.rest;

        try {
            // The panel's own profile; the stored key is shared by every tab
            const currentProfileId = profileId ?? (await storage.get('currentProfileId', 'combatExport', null));

            const exportString = await this.buildPlainExportString(format, currentProfileId);
            if (!exportString) {
                this.showButtonStatus(button, '✗ No Data', config.COLOR_LOSS, originalText, originalBg);
                return;
            }

            await navigator.clipboard.writeText(exportString);
            const status = await this.copiedStatus(currentProfileId);
            this.showButtonStatus(button, status, config.COLOR_PROFIT, originalText, originalBg);
        } catch (error) {
            console.error('[Combat Score] Combat Sim export failed:', error);
            this.showButtonStatus(button, '✗ Failed', config.COLOR_LOSS, originalText, originalBg);
        }
    }

    /**
     * Handle Combat Sim Export from a loadout snapshot
     * @param {string} snapshotName - Loadout snapshot name
     * @param {Element} button - The main export button (for visual feedback)
     * @param {string} format - One of SIM_EXPORT_FORMATS
     */
    async handleCombatSimExportFromSnapshot(snapshotName, button, format) {
        const originalText = button.textContent;
        const originalBg = button.style.background || BUTTON_LOOK.primary.rest;

        try {
            const snapshot = findCombatSnapshot(snapshotName);
            if (!snapshot) {
                console.error('[Combat Score] Snapshot not found:', snapshotName);
                return;
            }

            const exportString = await this.buildSnapshotExportString(format, snapshot);
            if (!exportString) {
                this.showButtonStatus(button, '✗ No Data', config.COLOR_LOSS, originalText, originalBg);
                return;
            }

            await navigator.clipboard.writeText(exportString);
            this.showButtonStatus(button, '✓ Copied', config.COLOR_PROFIT, originalText, originalBg);
        } catch (error) {
            console.error('[Combat Score] Combat Sim snapshot export failed:', error);
            this.showButtonStatus(button, '✗ Failed', config.COLOR_LOSS, originalText, originalBg);
        }
    }

    /**
     * Handle Milkonomy Export button click
     * @param {Element} button - Button element
     * @param {number|string} [profileId] - The profile the panel shows; the stored last-opened one when not given
     */
    async handleMilkonomyExport(button, profileId) {
        const originalText = button.textContent;
        const originalBg = button.style.background || BUTTON_LOOK.primary.rest;

        try {
            // The panel's own profile; the stored key is shared by every tab
            const currentProfileId = profileId ?? (await storage.get('currentProfileId', 'combatExport', null));

            // Get export data (pass profile ID if viewing external profile)
            const exportData = await constructMilkonomyExport(currentProfileId);
            if (!exportData) {
                this.showButtonStatus(button, '✗ No Data', config.COLOR_LOSS, originalText, originalBg);
                return;
            }

            const exportString = JSON.stringify(exportData);
            await navigator.clipboard.writeText(exportString);

            const status = await this.copiedStatus(currentProfileId);
            this.showButtonStatus(button, status, config.COLOR_PROFIT, originalText, originalBg);
        } catch (error) {
            console.error('[Combat Score] Milkonomy export failed:', error);
            this.showButtonStatus(button, '✗ Failed', config.COLOR_LOSS, originalText, originalBg);
        }
    }

    /**
     * Refresh colors on existing panel
     */
    refresh() {
        if (!this.currentPanel) return;

        // The title and the buttons take the game's colors, not the accent, so there is nothing to repaint
        const titleElem = this.currentPanel.querySelector('div[style*="font-weight: bold"]');
        if (titleElem) {
            titleElem.style.color = GAME_COLORS.text;
        }
    }

    /**
     * Format trigger dependency to readable text
     * @param {string} dependencyHrid - Dependency HRID
     * @returns {string} Readable dependency
     */
    formatDependency(dependencyHrid) {
        const map = {
            '/combat_trigger_dependencies/self': 'Self',
            '/combat_trigger_dependencies/targeted_enemy': 'Target',
            '/combat_trigger_dependencies/all_enemies': 'All Enemies',
            '/combat_trigger_dependencies/all_allies': 'All Allies',
        };
        return map[dependencyHrid] || dependencyHrid.split('/').pop().replace(/_/g, ' ');
    }

    /**
     * Format trigger condition to readable text
     * @param {string} conditionHrid - Condition HRID
     * @returns {string} Readable condition
     */
    formatCondition(conditionHrid) {
        const map = {
            '/combat_trigger_conditions/current_hp': 'HP',
            '/combat_trigger_conditions/missing_hp': 'Missing HP',
            '/combat_trigger_conditions/current_mp': 'MP',
            '/combat_trigger_conditions/missing_mp': 'Missing MP',
            '/combat_trigger_conditions/number_of_active_units': 'Active Units',
        };
        if (map[conditionHrid]) return map[conditionHrid];

        // Fallback: extract name from HRID and title case
        const name = conditionHrid.split('/').pop().replace(/_/g, ' ');
        return name
            .split(' ')
            .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
            .join(' ');
    }

    /**
     * Format trigger comparator to symbol
     * @param {string} comparatorHrid - Comparator HRID
     * @returns {string} Symbol or text
     */
    formatComparator(comparatorHrid) {
        const map = {
            '/combat_trigger_comparators/greater_than_equal': '≥',
            '/combat_trigger_comparators/less_than_equal': '≤',
            '/combat_trigger_comparators/greater_than': '>',
            '/combat_trigger_comparators/less_than': '<',
            '/combat_trigger_comparators/equal': '=',
            '/combat_trigger_comparators/is_active': 'is active',
            '/combat_trigger_comparators/is_inactive': 'is inactive',
        };
        return map[comparatorHrid] || comparatorHrid.split('/').pop().replace(/_/g, ' ');
    }

    /**
     * Format a single trigger condition
     * @param {Object} condition - Trigger condition object
     * @returns {string} Formatted condition string
     */
    formatTriggerCondition(condition) {
        const dependency = this.formatDependency(condition.dependencyHrid);
        const conditionName = this.formatCondition(condition.conditionHrid);
        const comparator = this.formatComparator(condition.comparatorHrid);

        // Handle is_active/is_inactive specially
        if (comparator === 'is active' || comparator === 'is inactive') {
            return `${dependency}: ${conditionName} ${comparator}`;
        }

        return `${dependency}: ${conditionName} ${comparator} ${condition.value}`;
    }

    /**
     * Format array of trigger conditions (AND logic)
     * @param {Array} conditions - Array of trigger conditions
     * @returns {string} Formatted trigger string
     */
    formatTriggers(conditions) {
        if (!conditions || conditions.length === 0) return 'No trigger';

        return conditions.map((c) => this.formatTriggerCondition(c)).join(' AND ');
    }

    /**
     * Get the current abilities sprite URL from the DOM
     * @returns {string|null} Abilities sprite URL or null if not found
     */
    getAbilitiesSpriteUrl() {
        const abilityIcon = document.querySelector('use[href*="abilities_sprite"]');
        if (!abilityIcon) {
            return null;
        }
        const href = abilityIcon.getAttribute('href');
        return href ? href.split('#')[0] : null;
    }

    /**
     * Get the current items sprite URL from the DOM
     * @returns {string|null} Items sprite URL or null if not found
     */
    getItemsSpriteUrl() {
        const itemIcon = document.querySelector('use[href*="items_sprite"]');
        if (!itemIcon) {
            return null;
        }
        const href = itemIcon.getAttribute('href');
        return href ? href.split('#')[0] : null;
    }

    /**
     * Build abilities and triggers HTML
     * @param {Object} profileData - Profile data from WebSocket
     * @returns {string} HTML string for abilities/triggers section
     */
    buildAbilitiesTriggersHTML(profileData) {
        const abilities = profileData.profile?.equippedAbilities || [];
        const abilityTriggers = profileData.profile?.abilityCombatTriggersMap || {};
        const consumableTriggers = profileData.profile?.consumableCombatTriggersMap || {};

        if (
            abilities.length === 0 &&
            Object.keys(abilityTriggers).length === 0 &&
            Object.keys(consumableTriggers).length === 0
        ) {
            return ''; // Don't show section if no data
        }

        // Get sprite URLs
        const abilitiesSpriteUrl = this.getAbilitiesSpriteUrl();
        const itemsSpriteUrl = this.getItemsSpriteUrl();

        let html = '';

        // Build abilities section
        if (abilities.length > 0 && abilitiesSpriteUrl) {
            for (const ability of abilities) {
                const abilityIconId = ability.abilityHrid.split('/').pop();
                const triggers = abilityTriggers[ability.abilityHrid];
                const triggerText = triggers ? this.formatTriggers(triggers) : 'No trigger';

                html += `
                    <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 6px;">
                        <svg role="img" aria-label="Ability" style="width: 24px; height: 24px; flex-shrink: 0;">
                            <use href="${abilitiesSpriteUrl}#${abilityIconId}"></use>
                        </svg>
                        <span style="font-size: 0.75rem; color: #999; line-height: 1.3;">${triggerText}</span>
                    </div>
                `;
            }
        }

        // Build consumables section
        const consumableKeys = Object.keys(consumableTriggers);
        if (consumableKeys.length > 0 && itemsSpriteUrl) {
            if (abilities.length > 0) {
                html += `<div style="margin-top: 6px; margin-bottom: 6px; font-weight: 600; color: ${config.COLOR_TEXT_SECONDARY}; font-size: 0.85rem;">Food & Drinks</div>`;
            }

            for (const itemHrid of consumableKeys) {
                const itemIconId = itemHrid.split('/').pop();
                const triggers = consumableTriggers[itemHrid];
                const triggerText = triggers ? this.formatTriggers(triggers) : 'No trigger';

                html += `
                    <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 6px;">
                        <svg role="img" aria-label="Item" style="width: 24px; height: 24px; flex-shrink: 0;">
                            <use href="${itemsSpriteUrl}#${itemIconId}"></use>
                        </svg>
                        <span style="font-size: 0.75rem; color: #999; line-height: 1.3;">${triggerText}</span>
                    </div>
                `;
            }
        }

        return html;
    }

    /**
     * Disable the feature
     */
    disable() {
        try {
            // Invalidate any handleProfileShared()/handleProfileOpen() call still suspended on an
            // await; it checks this after every await and bails instead of drawing a panel that
            // isInitialized alone would call unexpected but nothing was there to stop.
            this._renderGeneration++;

            if (this.profileSharedHandler) {
                webSocketHook.off('profile_shared', this.profileSharedHandler);
                this.profileSharedHandler = null;
            }

            this.timerRegistry.clearAll();
            this.partyList.stop();
            this.cardFollower?.dispose();
            this.cardFollower = null;

            if (this.currentPanel) {
                this.currentPanel._simFormatDropdownCleanup?.();
                this.currentPanel._detachResize?.();
                this.currentPanel.remove();
                this.currentPanel = null;
            }

            if (this.currentAbilitiesPanel) {
                this.currentAbilitiesPanel._detachResize?.();
                this.currentAbilitiesPanel.remove();
                this.currentAbilitiesPanel = null;
            }

            // The pool recreates itself on the next batch; idle workers should not
            // outlive the feature that spawned them
            terminateWorkerPool();

            this.isActive = false;
            this.isInitialized = false;
        } catch (error) {
            console.error('[Combat Score] Disable failed part-way:', error);
        } finally {
            this.isActive = false;
            this.isInitialized = false;
        }
    }
}

const combatScore = new CombatScore();
combatScore.setupSettingListener();

export default combatScore;
