/**
 * Elite Achievement Reminder
 * Shows a small icon next to a player's name on their shared profile when they haven't
 * completed all Elite achievements yet; clicking it pre-fills a customizable whisper.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { GAME } from '../../utils/selectors.js';

const ICON_ID = 'mwi-elite-achievement-reminder-icon';
const ELITE_TIER_HRID = '/achievement_tiers/elite';
const DEFAULT_MESSAGE = 'Be Elite. Do your Elite achievements.';

/**
 * Determine whether a shared profile's Elite achievement tier is incomplete.
 * @param {Array} characterAchievements - profile.characterAchievements from a profile_shared payload
 * @param {Object} achievementDetailMap - dataManager.getInitClientData().achievementDetailMap
 * @returns {boolean} True if at least one Elite achievement has not been completed
 */
export function isEliteTierIncomplete(characterAchievements, achievementDetailMap) {
    if (!characterAchievements || !achievementDetailMap) return false;

    let total = 0;
    for (const details of Object.values(achievementDetailMap)) {
        if (details?.tierHrid === ELITE_TIER_HRID) total++;
    }
    if (total === 0) return false;

    const completedHrids = new Set();
    for (const achievement of characterAchievements) {
        if (!achievement.isCompleted || !achievement.achievementHrid) continue;
        if (achievementDetailMap[achievement.achievementHrid]?.tierHrid === ELITE_TIER_HRID) {
            completedHrids.add(achievement.achievementHrid);
        }
    }

    return completedHrids.size < total;
}

/**
 * The player the open profile modal shows, from its header's name element (`data-name` when the game
 * sets it).
 * @returns {string|null} null when no profile modal is open or its name cannot be read
 */
function displayedProfileName() {
    const header = document.querySelector('[class*="SharableProfile_header"]');
    const nameEl = header?.querySelector('[class*="CharacterName_name"]');
    const name = (nameEl?.getAttribute('data-name') || nameEl?.textContent || '').trim();
    return name || null;
}

class EliteAchievementReminder {
    constructor() {
        this.isActive = false;
        this.isInitialized = false;
        this.profileSharedHandler = null;
        this.currentIcon = null;
        this.currentIconCleanup = null;
        /** @type {string|null} The player whose reminder the drawn icon whispers */
        this.currentIconOwner = null;
        this.profileRequestId = 0;
    }

    /**
     * Setup settings listener for feature toggle
     */
    setupSettingListener() {
        config.onSettingChange('eliteAchievementReminder', (value) => {
            if (value) {
                this.initialize();
            } else {
                this.disable();
            }
        });
    }

    /**
     * Initialize the feature
     */
    initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('eliteAchievementReminder')) return;

        this.isInitialized = true;

        this.profileSharedHandler = (data) => {
            this.handleProfileShared(data);
        };

        webSocketHook.on('profile_shared', this.profileSharedHandler);

        this.isActive = true;
    }

    /**
     * Handle profile_shared WebSocket message
     * @param {Object} profileData - Profile data from WebSocket
     */
    async handleProfileShared(profileData) {
        const requestId = ++this.profileRequestId;
        try {
            if (!config.getSetting('eliteAchievementReminder')) return;

            const playerName = profileData?.profile?.sharableCharacter?.name;
            // Other features fetch profiles in the background (guild roster, party finder, guild skills) while a
            // different player's profile is open. Such a payload must neither clear the open player's icon nor
            // draw its own player's whisper icon on the open player's header: the name on screen decides.
            const shown = playerName ? displayedProfileName() : null;
            const otherPlayerOpen = Boolean(shown) && shown !== playerName;

            // A profile can be re-shared into the same open modal (switching between
            // players without the modal closing in between). The cleanup observer only
            // fires on full modal removal, so without this the previous player's icon
            // — and its click handler bound to their name — would survive next to the
            // new player's name whenever this handler returns early below.
            // A background payload keeps the icon only while it still belongs to the player on screen: a
            // later payload may have cancelled the handler that was moving it to a newly shown player.
            if (!otherPlayerOpen || this.currentIconOwner !== shown) this.clearIcon();

            const clientData = dataManager.getInitClientData();
            const characterAchievements = profileData?.profile?.characterAchievements;
            const incomplete = isEliteTierIncomplete(characterAchievements, clientData?.achievementDetailMap);
            if (!playerName) return;
            // Nothing to draw, and the open modal already shows this player (or none): done. When another
            // player is open this may be the first half of a switch to this one, so wait to see it shown
            if (!incomplete && !otherPlayerOpen) return;

            const profilePanel = await this.waitForProfilePanel(requestId, playerName);
            if (
                !profilePanel ||
                requestId !== this.profileRequestId ||
                !config.getSetting('eliteAchievementReminder')
            ) {
                return;
            }
            // The modal moved to this player: whatever icon the previous one left is no longer theirs
            this.clearIcon();
            if (!incomplete) return;

            // Prefix-matched: the game ships these class names with a CSS-module
            // hash suffix that changes on every rebuild. The profile modal is
            // SharableProfile_modalContent — its own container, not the generic
            // Modal_ family, and `[class*="Modal"]` never matched its lowercase
            // "modal", so the climb used to stop at the tab wrapper below the
            // header and the icon was never drawn.
            const modalContainer =
                profilePanel.closest('[class*="SharableProfile_modalContent"]') ||
                profilePanel.closest('[class*="Modal_modalContent"]') ||
                profilePanel.closest('[class*="Modal"]') ||
                profilePanel.parentElement;
            if (!modalContainer) return;

            const header = modalContainer.querySelector('[class*="SharableProfile_header"]');
            const nameContainer = header?.querySelector('[class*="CharacterName_characterName"]');
            if (!nameContainer) return;

            this.showIcon(nameContainer, modalContainer, playerName);
        } catch (error) {
            console.error('[EliteAchievementReminder] Failed to handle profile:', error);
        }
    }

    /**
     * Wait for the profile panel to appear in the DOM
     * @param {number} requestId - Shared profile request that owns the wait
     * @param {string|null} [playerName] - The payload's player; a panel showing someone else is not taken
     * @returns {Promise<Element|null>} Profile panel element or null if timeout
     */
    async waitForProfilePanel(requestId = this.profileRequestId, playerName = null) {
        for (let i = 0; i < 20; i++) {
            if (requestId !== this.profileRequestId || !config.getSetting('eliteAchievementReminder')) return null;
            const panel = document.querySelector(GAME.SHARABLE_PROFILE_OVERVIEW);
            const shown = playerName ? displayedProfileName() : null;
            if (panel && (!shown || shown === playerName)) return panel;
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return null;
    }

    /**
     * Remove the currently-injected icon, if any (idempotent).
     */
    clearIcon() {
        if (this.currentIconCleanup) {
            this.currentIconCleanup();
            this.currentIconCleanup = null;
        }
        this.currentIconOwner = null;
        if (this.currentIcon) {
            this.currentIcon.remove();
            this.currentIcon = null;
        }
    }

    /**
     * Inject the reminder icon next to the player's name
     * @param {Element} nameContainer - CharacterName_characterName element
     * @param {Element} modalContainer - Profile modal container element
     * @param {string} playerName - Name of the viewed player
     */
    showIcon(nameContainer, modalContainer, playerName) {
        this.clearIcon();

        const icon = document.createElement('span');
        icon.id = ICON_ID;
        icon.textContent = '✉️';
        icon.title = 'Remind about Elite achievements';
        icon.style.cssText = `
            cursor: pointer;
            margin-left: 6px;
            font-size: 0.9em;
        `;
        icon.addEventListener('click', (e) => {
            e.stopPropagation();
            this.sendReminder(playerName);
        });

        nameContainer.appendChild(icon);
        this.currentIcon = icon;
        this.currentIconOwner = playerName;

        this.setupCleanupObserver(icon, modalContainer);
    }

    /**
     * Pre-fill the chat input with the configured whisper message (does not send it)
     * @param {string} playerName - Name of the player to whisper
     */
    sendReminder(playerName) {
        const chatInput = document.querySelector(`${GAME.CHAT_INPUT_CONTAINER} input`);
        if (!chatInput) return;

        const message = config.getSettingValue('eliteAchievementReminderMessage', DEFAULT_MESSAGE) || DEFAULT_MESSAGE;
        // React tracks the input's value on the element itself; assigning through
        // the native setter is what makes the framework see the change
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(chatInput, `/w ${playerName} ${message}`);
        chatInput.dispatchEvent(new Event('input', { bubbles: true }));
        chatInput.focus();
    }

    /**
     * Remove the icon once the profile modal closes
     * @param {Element} icon - Injected icon element
     * @param {Element} modal - Profile modal container element
     */
    setupCleanupObserver(icon, modal) {
        if (!document.body) {
            console.warn('[EliteAchievementReminder] document.body not available for cleanup observer');
            return;
        }

        const cleanupObserver = createMutationWatcher(
            document.body,
            () => {
                if (!document.body.contains(modal) || !document.querySelector(GAME.SHARABLE_PROFILE_OVERVIEW)) {
                    if (this.currentIcon === icon) {
                        this.clearIcon();
                    } else {
                        icon.remove();
                        cleanupObserver();
                    }
                }
            },
            {
                childList: true,
                subtree: true,
            }
        );
        this.currentIconCleanup = cleanupObserver;
    }

    /**
     * Disable the feature
     */
    disable() {
        // An old wait must stay invalid even if the setting is re-enabled
        // before the profile modal finally mounts.
        this.profileRequestId++;
        if (this.profileSharedHandler) {
            webSocketHook.off('profile_shared', this.profileSharedHandler);
            this.profileSharedHandler = null;
        }

        this.clearIcon();

        this.isActive = false;
        this.isInitialized = false;
    }
}

const eliteAchievementReminder = new EliteAchievementReminder();
eliteAchievementReminder.setupSettingListener();

export default eliteAchievementReminder;
