/**
 * Mention Tracker
 * Tracks @mentions across all chat channels and displays badge counts on chat tabs
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import domObserver from '../../core/dom-observer.js';
import mentionPopup from './mention-popup.js';
import { isOtherTab, OTHER_TAB_CLASS } from './chat-other-scripts.js';

/**
 * Chat tab text → channel. Help is left out on purpose: the tag this puts on a tab also
 * keys its saved chat history (`chat-wire-line.js` `UNKEYED_CHANNELS`).
 */
const CHANNEL_BY_TAB_NAME = {
    Party: '/chat_channel_types/party',
    Guild: '/chat_channel_types/guild',
    Local: '/chat_channel_types/local',
    Whisper: '/chat_channel_types/whisper',
    Global: '/chat_channel_types/general',
    General: '/chat_channel_types/general',
    Trade: '/chat_channel_types/trade',
    Beginner: '/chat_channel_types/beginner',
    Recruit: '/chat_channel_types/recruit',
    Ironcow: '/chat_channel_types/ironcow',
    Mod: '/chat_channel_types/moderator',
    Moderator: '/chat_channel_types/moderator',
    // Language rooms are labeled in their own language
    English: '/chat_channel_types/english',
    Русский: '/chat_channel_types/russian',
    中文: '/chat_channel_types/chinese',
    한국어: '/chat_channel_types/korean',
    日本語: '/chat_channel_types/japanese',
    Português: '/chat_channel_types/portuguese',
    Español: '/chat_channel_types/spanish',
    Français: '/chat_channel_types/french',
    Deutsch: '/chat_channel_types/german',
    'Tiếng Việt': '/chat_channel_types/vietnamese',
    Vietnamese: '/chat_channel_types/vietnamese',
};

class MentionTracker {
    constructor() {
        this.initialized = false;
        this.mentionLog = new Map(); // channel -> Array<{ sName, m, t }>
        this.characterName = null;
        this.mentionPattern = null; // @name matcher, built once per character
        this.handlers = {};
        this.unregisterObserver = null;
        this.unregisterReady = null;
        this.unregisterOtherTab = null;
    }

    /**
     * Initialize the mention tracker
     */
    async initialize() {
        if (this.initialized) return;

        if (!config.getSetting('chat_mentionTracker')) {
            return;
        }

        // Get character name; leave initialized unset so a later retry can succeed
        this.characterName = dataManager.getCurrentCharacterName();
        if (!this.characterName) {
            return;
        }

        this.initialized = true;
        this.buildMentionPattern();

        // Listen for chat messages
        this.handlers.chatMessage = (data) => this.onChatMessage(data);
        webSocketHook.on('chat_message_received', this.handlers.chatMessage);

        // A deletion (self, Trade/Recruit; or moderator, anywhere) drops the
        // mention it logged, if any — see onChatMessageUpdated.
        this.handlers.chatMessageUpdated = (data) => this.onChatMessageUpdated(data);
        webSocketHook.on('chat_message_updated', this.handlers.chatMessageUpdated);

        // The name the pattern matches follows the character
        this.handlers.characterSwitched = () => {
            this.characterName = dataManager.getCurrentCharacterName();
            this.buildMentionPattern();
        };
        dataManager.on('character_switched', this.handlers.characterSwitched);

        // Observe chat tabs to inject badges and add click handlers
        this.unregisterObserver = domObserver.onClass(
            'MentionTracker',
            'Chat_tabsComponentContainer',
            (tabsContainer) => {
                this.setupTabBadges(tabsContainer);
            }
        );

        // Another script's tab is a clone of the Guild tab, mounted long after ours were tagged
        this.unregisterOtherTab = domObserver.onClass('MentionTrackerOtherTab', OTHER_TAB_CLASS, (button) =>
            this.untagTab(button)
        );

        // @run-at document-start: tabs rendered before the shared observer attaches to
        // document.body are invisible to the class watcher, so the catch-up scan waits for the
        // observer's actual-ready signal (immediate if it is already attached).
        this.unregisterReady = domObserver.onReady('MentionTrackerCatchUp', () => {
            const existingTabs = document.querySelector('.Chat_tabsComponentContainer__3ZoKe');
            if (existingTabs) {
                this.setupTabBadges(existingTabs);
            }
        });
    }

    /**
     * Handle incoming chat message
     * @param {Object} data - WebSocket message data
     */
    onChatMessage(data) {
        const message = data.message;
        if (!message) return;

        // Skip system messages
        if (message.isSystemMessage || !message.sName) return;

        // Arrived already deleted (e.g. a moderator's view of a channel's
        // backlog) — never log a mention nobody else will ever see rendered.
        if (message.isDeleted) return;

        const text = message.m || '';
        const channel = message.chan || '';

        // The game never shows a blocked player's lines, so their @mention is not one the player can see
        // The player's own line naming themselves is not a mention either
        if (this.isMentioned(text) && !this.isBlockedSender(message) && !this.isOwnMessage(message)) {
            const log = this.mentionLog.get(channel) || [];
            log.push({ sName: message.sName, m: text, t: message.t, id: message.id });
            this.mentionLog.set(channel, log);
            this.updateBadge(channel);
            // An open popup for this channel is closing-clears-the-log: it must show the new line too, or closing
            // it drops a mention nobody saw
            mentionPopup.updateIfOpen(channel, log, this.getChannelDisplayName(channel));
        }
    }

    /**
     * Whether this character sent the message, by character id or by name (any case).
     * @param {Object} message - The chat message
     * @returns {boolean}
     */
    isOwnMessage(message) {
        const ownId = dataManager.getCurrentCharacterId?.();
        if (message.cId != null && ownId != null && String(message.cId) === String(ownId)) return true;
        return (
            Boolean(this.characterName) &&
            String(message.sName || '').toLowerCase() === this.characterName.toLowerCase()
        );
    }

    /**
     * Whether the sender is a player this character blocked, by character id or by name (any case).
     * @param {Object} message - The chat message
     * @returns {boolean}
     */
    isBlockedSender(message) {
        const blocked = dataManager.getBlockedCharacterMap?.();
        if (!blocked || typeof blocked !== 'object') return false;
        if (message.cId != null && Object.prototype.hasOwnProperty.call(blocked, String(message.cId))) return true;
        const name = String(message.sName || '').toLowerCase();
        return Object.values(blocked).some((entry) => String(entry).toLowerCase() === name);
    }

    /**
     * Handle `chat_message_updated`: a deletion drops that message's mention
     * from the log (and its badge count) if it logged one, and refreshes an
     * already-open popup for that channel — `mentionPopup` renders its own
     * copy once at open time and does not notice the log changing under it
     * on its own, so a deleted mention stayed visible (and in the copy
     * button's output) until the popup was closed and reopened. An undelete
     * restores nothing — a mention already shown to the player is not put
     * back by the sender changing their mind again, and this log is not a
     * persisted store to begin with.
     * @param {Object} data - WebSocket message data
     */
    onChatMessageUpdated(data) {
        const message = data?.message;
        if (!message || !message.isDeleted || message.id == null) return;

        const channel = message.chan || '';
        const log = this.mentionLog.get(channel);
        if (!log || !log.length) return;

        const key = String(message.id);
        const filtered = log.filter((entry) => entry.id == null || String(entry.id) !== key);
        if (filtered.length !== log.length) {
            this.mentionLog.set(channel, filtered);
            this.updateBadge(channel);
            mentionPopup.updateIfOpen(channel, filtered, this.getChannelDisplayName(channel));
        }
    }

    /**
     * Check if the message mentions the current player
     * @param {string} text - Message text
     * @returns {boolean} True if mentioned
     */
    isMentioned(text) {
        if (!text || !this.characterName) return false;
        if (!this.mentionPattern) this.buildMentionPattern();
        return this.mentionPattern ? this.mentionPattern.test(text) : false;
    }

    /**
     * Build the @CharacterName matcher (case insensitive) once, rather than
     * compiling a RegExp for every chat message that comes in.
     */
    buildMentionPattern() {
        if (!this.characterName) {
            this.mentionPattern = null;
            return;
        }
        const escapedName = this.escapeRegex(this.characterName);
        this.mentionPattern = new RegExp(`@${escapedName}\\b`, 'i');
    }

    /**
     * Escape special regex characters
     * @param {string} str - String to escape
     * @returns {string} Escaped string
     */
    escapeRegex(str) {
        return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    /**
     * Get display name for a channel
     * @param {string} channel - Channel HRID
     * @returns {string} Display name
     */
    getChannelDisplayName(channel) {
        const channelMap = {
            '/chat_channel_types/party': 'Party',
            '/chat_channel_types/guild': 'Guild',
            '/chat_channel_types/local': 'Local',
            '/chat_channel_types/whisper': 'Whisper',
            '/chat_channel_types/general': 'General',
            '/chat_channel_types/moderator': 'Moderator',
        };
        const tabName = Object.keys(CHANNEL_BY_TAB_NAME).find((name) => CHANNEL_BY_TAB_NAME[name] === channel);
        return channelMap[channel] || tabName || channel;
    }

    /**
     * Setup badges and click handlers on chat tabs
     * @param {HTMLElement} tabsContainer - The tabs container element
     */
    setupTabBadges(tabsContainer) {
        const tabButtons = tabsContainer.querySelectorAll('.MuiButtonBase-root');

        for (const button of tabButtons) {
            if (isOtherTab(button)) {
                this.untagTab(button);
                continue;
            }
            const tabName = button.textContent?.trim();
            if (!tabName) continue;

            // Find matching channel for this tab
            const channel = this.getChannelFromTabName(tabName);
            if (!channel) continue;

            // Store reference to button for this channel
            button.dataset.mentionChannel = channel;

            // Ensure button has relative positioning for badge
            if (getComputedStyle(button).position === 'static') {
                button.style.position = 'relative';
            }

            // Clicking the tab itself clears the mention badge for that channel
            if (!button.dataset.mentionClickBound) {
                button.dataset.mentionClickBound = '1';
                button.addEventListener('click', () => {
                    this.clearMentions(channel);
                });
            }

            // Update badge for this channel
            this.updateBadgeForButton(button, channel);
        }
    }

    /**
     * Take what was copied from the Guild tab off another script's clone of it: the channel tag and the badge.
     * @param {HTMLElement} button - Its tab button
     */
    untagTab(button) {
        delete button.dataset.mentionChannel;
        delete button.dataset.mentionClickBound;
        button.querySelectorAll('.mwi-mention-badge').forEach((badge) => badge.remove());
    }

    /**
     * Get channel HRID from tab display name
     * @param {string} tabName - Tab display name (may have number suffix like "General2")
     * @returns {string|null} Channel HRID
     */
    getChannelFromTabName(tabName) {
        // Strip trailing numbers (unread counts) from tab name
        const cleanName = tabName.replace(/\d+$/, '');

        return CHANNEL_BY_TAB_NAME[cleanName] || null;
    }

    /**
     * Update badge display for a channel
     * @param {string} channel - Channel HRID
     */
    updateBadge(channel) {
        const selector = `.Chat_tabsComponentContainer__3ZoKe .MuiButtonBase-root[data-mention-channel="${channel}"]:not(.${OTHER_TAB_CLASS})`;
        const button = document.querySelector(selector);

        if (button) {
            this.updateBadgeForButton(button, channel);
        }
    }

    /**
     * Update badge on a specific button
     * @param {HTMLElement} button - Tab button element
     * @param {string} channel - Channel HRID
     */
    updateBadgeForButton(button, channel) {
        const count = (this.mentionLog.get(channel) || []).length;

        // Find the MuiBadge-root wrapper inside the button (where game puts its badge)
        const badgeRoot = button.querySelector('.MuiBadge-root');
        const container = badgeRoot || button;

        // Find or create badge
        let badge = container.querySelector('.mwi-mention-badge');

        if (count === 0) {
            if (badge) {
                badge.remove();
            }
            return;
        }

        if (!badge) {
            badge = document.createElement('span');
            badge.className = 'mwi-mention-badge';
            badge.style.cssText = `
                position: absolute;
                top: 0;
                left: 0;
                transform: translate(-6px, -6px);
                min-width: 12px;
                height: 12px;
                padding: 0 3px;
                border-radius: 6px;
                font-family: Roboto, Helvetica, Arial, sans-serif;
                font-size: 9px;
                font-weight: 500;
                line-height: 12px;
                text-align: center;
                box-sizing: border-box;
                z-index: 1;
                background-color: #d32f2f;
                color: #e7e7e7;
                cursor: pointer;
            `;
            badge.addEventListener('click', (e) => {
                e.stopPropagation(); // Prevent tab switch
                const mentions = this.mentionLog.get(channel) || [];
                const displayName = this.getChannelDisplayName(channel);
                mentionPopup.open(channel, mentions, displayName, () => this.clearMentions(channel));
            });
            container.appendChild(badge);
        }

        // Update count display
        badge.textContent = count > 99 ? '99+' : count.toString();
    }

    /**
     * Clear mention count for a channel
     * @param {string} channel - Channel HRID
     */
    clearMentions(channel) {
        if (this.mentionLog.has(channel)) {
            this.mentionLog.set(channel, []);
            this.updateBadge(channel);
        }
    }

    /**
     * Cleanup the mention tracker
     */
    disable() {
        try {
            if (this.handlers.chatMessage) {
                webSocketHook.off('chat_message_received', this.handlers.chatMessage);
                this.handlers.chatMessage = null;
            }
            if (this.handlers.chatMessageUpdated) {
                webSocketHook.off('chat_message_updated', this.handlers.chatMessageUpdated);
                this.handlers.chatMessageUpdated = null;
            }
            if (this.handlers.characterSwitched) {
                dataManager.off('character_switched', this.handlers.characterSwitched);
                this.handlers.characterSwitched = null;
            }
            this.mentionPattern = null;

            if (this.unregisterObserver) {
                this.unregisterObserver();
                this.unregisterObserver = null;
            }

            if (this.unregisterReady) {
                this.unregisterReady();
                this.unregisterReady = null;
            }

            if (this.unregisterOtherTab) {
                this.unregisterOtherTab();
                this.unregisterOtherTab = null;
            }

            // Close popup if open
            mentionPopup.close();

            // Remove all badges
            document.querySelectorAll('.mwi-mention-badge').forEach((el) => el.remove());

            // Clear log
            this.mentionLog.clear();

            this.initialized = false;
        } catch (error) {
            console.error('[Mention Tracker] Disable failed part-way:', error);
        } finally {
            this.initialized = false;
        }
    }
}

const mentionTracker = new MentionTracker();

export default mentionTracker;
