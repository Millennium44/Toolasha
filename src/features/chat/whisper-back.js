/**
 * Whisper Back
 *
 * Opening the Whisper tab puts `/w <Name> ` in the chat box for the last player
 * who whispered this character, ready to type the reply. Nothing is sent, and
 * text the player typed is never replaced.
 *
 * Who that was is worked out at the press, from every place that knows: the
 * whispers this module heard on the socket, the game's own chat list (which
 * holds what the game was given at login) and Toolasha's saved whisper history.
 * The newest incoming one wins. No new storage.
 *
 * The Whisper tab is named by the React key the game gives it
 * (`/chat_channel_types/whisper`), which holds in every client language; the
 * mention tracker's tag and the English label are fallbacks.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import { findChatInput } from '../../utils/profile-command.js';
import { hasCoarsePointer } from '../../utils/mobile.js';
import { characterKey } from '../../utils/character-key.js';
import { WHISPER_CHANNEL, wireEntryFrom, wireEntryOf, isSentWhisperName, parseWireTime } from './chat-wire-line.js';
import chatHistoryPersistence, {
    CHAT_HISTORY_KEY_BASE,
    TAB_KEY_PREFIX,
    SENDER_SELECTOR,
    parseStoredMessage,
    senderNameFrom,
    lineGateTime,
} from './chat-history-persistence.js';
import { findChatComponent, tabChannelsByFiber } from './party-badge-split.js';
import { isOtherTab, isOtherTabOpen } from './chat-other-scripts.js';

const SETTING = 'chat_whisperBack';
const STRIP_SELECTOR = '[class*="Chat_tabsComponentContainer"]';
const TAB_SELECTOR = '[role="tab"]';
const PLAYER_NAME_RE = /^[A-Za-z0-9_]+$/;
/** Whispers kept from the socket: enough to fall back past blocked senders. */
const MAX_LIVE = 30;

/**
 * A whisper message as an incoming one for this character.
 * @param {*} message - A `chat_message_received` message or a chat list entry
 * @param {string} me - The current character's id
 * @returns {{name: string, id: number, time: number}|null} Null for a sent, system, deleted or foreign line
 */
function incomingFrom(message, me) {
    const entry = wireEntryFrom(message, WHISPER_CHANNEL);
    return incomingEntry(entry, me);
}

/** The same, from an entry already validated. */
function incomingEntry(entry, me) {
    if (!entry || String(entry.rId) !== me || String(entry.cId) === me) return null;
    return { name: entry.sName, id: entry.cId, time: parseWireTime(entry.t) };
}

/**
 * One saved Whisper tab line, a data line or rendered markup, as an incoming whisper.
 * @param {string} line
 * @param {string} me
 * @returns {{name: string, id: number|null, time: number}|null}
 */
function incomingFromStored(line, me) {
    const data = wireEntryOf(line);
    if (data) return incomingEntry(data, me);
    // Markup: the game draws a sent whisper with its own class, any other sender is who wrote to us.
    const sender = parseStoredMessage(line)?.querySelector(SENDER_SELECTOR);
    if (!sender || isSentWhisperName(sender)) return null;
    const name = senderNameFrom(sender);
    const time = lineGateTime(line);
    if (!PLAYER_NAME_RE.test(name) || time === null) return null;
    if (name.toLowerCase() === String(dataManager.getCurrentCharacterName?.() || '').toLowerCase()) return null;
    return { name, id: null, time };
}

/**
 * Whether the player blocked this sender, by character id or name.
 * @param {{name: string, id: number|null}} whisper
 */
function isBlocked(whisper) {
    const blocked = dataManager.getBlockedCharacterMap?.();
    if (!blocked || typeof blocked !== 'object') return false;
    if (whisper.id != null && Object.prototype.hasOwnProperty.call(blocked, String(whisper.id))) return true;
    const name = whisper.name.toLowerCase();
    return Object.values(blocked).some((entry) => String(entry).toLowerCase() === name);
}

/**
 * Whether a tab is the one on screen. Another script's tab covers the game's selected one, so pressing that one
 * from there opens it.
 * @param {HTMLElement} button
 * @returns {boolean}
 */
function isOnScreen(button) {
    if (button.getAttribute('aria-selected') !== 'true') return false;
    return isOtherTab(button) || !isOtherTabOpen();
}

class WhisperBack {
    constructor() {
        this.initialized = false;
        /** Incoming whispers heard on the socket, oldest first */
        this.live = [];
        /** The text we put in the box, while it is still only ours */
        this.fill = null;
        this.writing = false;
        this.timer = null;
        this.stripObserver = null;
        this.chatComponent = null;
        this.tabChannels = new WeakMap();
        /** The tab the current press began on, and whether it was already the open one */
        this.pressed = null;
        this.handlers = {
            message: (data, context) => this.onMessage(data?.message, context),
            down: (event) => this.onDown(event),
            click: (event) => this.onClick(event),
            input: (event) => this.onInput(event),
            switching: () => this.reset(),
        };
    }

    initialize() {
        if (this.initialized) return;
        if (!config.getSetting(SETTING)) return;
        this.initialized = true;
        webSocketHook.on('chat_message_received', this.handlers.message);
        dataManager.on('character_switching', this.handlers.switching);
        // The game switches tabs on the mouse going down, so only the pointer event before it still sees where we came from
        document.addEventListener('pointerdown', this.handlers.down, true);
        document.addEventListener('click', this.handlers.click, true);
        document.addEventListener('input', this.handlers.input, true);
    }

    onMessage(message, context) {
        if (!message || message.chan !== WHISPER_CHANNEL || message.isDeleted) return;
        if (dataManager.getIsCharacterSwitching?.()) return;
        // The departing character's socket can still deliver after a switch
        if (dataManager.isFromActiveSocket?.(context) === false) return;
        const me = dataManager.getCurrentCharacterId?.();
        const whisper = me == null ? null : incomingFrom(message, String(me));
        if (!whisper) return;
        this.live.push({ ...whisper, me: String(me) });
        if (this.live.length > MAX_LIVE) this.live.shift();
    }

    /**
     * The name of the newest player to whisper this character who is not blocked.
     * @returns {string|null}
     */
    lastWhisperer() {
        const current = dataManager.getCurrentCharacterId?.();
        if (current == null || current === '') return null;
        const me = String(current);
        const found = this.live.filter((whisper) => whisper.me === me);
        for (const whisper of this.gameWhispers()) found.push(incomingFrom(whisper, me));
        for (const line of this.savedWhispers()) found.push(incomingFromStored(line, me));
        let best = null;
        for (const whisper of found) {
            if (!whisper || isBlocked(whisper)) continue;
            if (!best || whisper.time > best.time) best = whisper;
        }
        return best?.name ?? null;
    }

    /** The game's own whisper list; empty when it cannot be read. */
    gameWhispers() {
        try {
            if (!this.chatComponent || this.chatComponent.updater?.isMounted?.(this.chatComponent) === false) {
                this.chatComponent = findChatComponent();
            }
            const lines = this.chatComponent?.state?.chatHistoryByChannelDict?.[WHISPER_CHANNEL];
            return Array.isArray(lines) ? lines : [];
        } catch (error) {
            console.error('[WhisperBack] Could not read the game chat list:', error);
            return [];
        }
    }

    /** This character's saved Whisper tab lines; empty when not read or not its own. */
    savedWhispers() {
        try {
            if (chatHistoryPersistence.context?.charKey !== characterKey(CHAT_HISTORY_KEY_BASE)) return [];
            return chatHistoryPersistence.messagesFor(`${TAB_KEY_PREFIX}ch:${WHISPER_CHANNEL}`) || [];
        } catch (error) {
            console.error('[WhisperBack] Could not read saved whispers:', error);
            return [];
        }
    }

    /**
     * Whether a tab button is the Whisper tab.
     * @param {HTMLElement} button
     */
    isWhisperTab(button) {
        if (isOtherTab(button)) return false;
        if (!this.tabChannels.has(button)) {
            try {
                const found = tabChannelsByFiber([button]);
                if (found) this.tabChannels.set(button, found.get(button));
            } catch (error) {
                console.error('[WhisperBack] Tab lookup failed:', error);
            }
        }
        const channel = this.tabChannels.get(button) || button.dataset.mentionChannel;
        if (channel) return channel === WHISPER_CHANNEL;
        return button.textContent?.trim().replace(/\d+\+?$/, '') === 'Whisper';
    }

    onDown(event) {
        const button = event.target?.closest?.(TAB_SELECTOR);
        this.pressed = button ? { button, wasOpen: isOnScreen(button) } : null;
    }

    onClick(event) {
        const pressed = this.pressed;
        this.pressed = null;
        const target = event.target;
        // The mention badge opens its list without switching tabs
        if (target?.closest?.('.mwi-mention-badge')) return;
        const button = target?.closest?.(TAB_SELECTOR);
        if (!button || !button.closest(STRIP_SELECTOR)) return;
        clearTimeout(this.timer);
        this.timer = null;
        if (!this.isWhisperTab(button)) {
            this.clearFill();
            return;
        }
        const wasOpen = pressed?.button === button ? pressed.wasOpen : isOnScreen(button);
        if (wasOpen) return;
        // After the game has switched
        this.timer = setTimeout(() => {
            this.timer = null;
            this.openedWhisper(button);
        }, 0);
    }

    openedWhisper(button) {
        try {
            if (!config.getSetting(SETTING) || dataManager.getIsCharacterSwitching?.()) return;
            if (!button.isConnected || button.getAttribute('aria-selected') !== 'true') return;
            const input = findChatInput();
            if (!input) return;
            const untouched = this.fill !== null && input.value === this.fill;
            if (input.value !== '' && !untouched) return;
            const name = this.lastWhisperer();
            if (!name) return;
            const text = `/w ${name} `;
            this.write(input, text);
            this.fill = text;
            this.watchStrip(button);
            // A phone would open its keyboard
            if (!hasCoarsePointer()) {
                input.focus();
                input.setSelectionRange?.(text.length, text.length);
            }
        } catch (error) {
            console.error('[WhisperBack] Could not fill the whisper:', error);
        }
    }

    /** Clear an untouched fill when the chat leaves the Whisper tab without a tab press. */
    watchStrip(button) {
        this.stripObserver?.disconnect();
        const strip = button.closest(STRIP_SELECTOR);
        this.stripObserver = new MutationObserver(() => {
            const selected = strip.querySelector(`${TAB_SELECTOR}[aria-selected="true"]`);
            if (selected && !this.isWhisperTab(selected)) this.clearFill();
        });
        this.stripObserver.observe(strip, { subtree: true, attributes: true, attributeFilter: ['aria-selected'] });
    }

    /** Set the box's value the way React notices. */
    write(input, value) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        this.writing = true;
        try {
            if (setter) setter.call(input, value);
            else input.value = value;
            input.dispatchEvent(new Event('input', { bubbles: true }));
        } finally {
            this.writing = false;
        }
    }

    /** Any edit of the box, by the player or another feature, makes the text no longer ours. */
    onInput(event) {
        if (this.writing || this.fill === null) return;
        if (event.target === findChatInput()) this.forgetFill();
    }

    forgetFill() {
        this.fill = null;
        this.stripObserver?.disconnect();
        this.stripObserver = null;
    }

    /** Empty the box if it holds exactly our fill. */
    clearFill() {
        const text = this.fill;
        if (text === null) return;
        this.forgetFill();
        const input = findChatInput();
        if (input && input.value === text) this.write(input, '');
    }

    reset() {
        clearTimeout(this.timer);
        this.timer = null;
        this.pressed = null;
        this.clearFill();
        this.live = [];
        this.chatComponent = null;
        this.tabChannels = new WeakMap();
    }

    disable() {
        try {
            webSocketHook.off('chat_message_received', this.handlers.message);
            dataManager.off('character_switching', this.handlers.switching);
            document.removeEventListener('pointerdown', this.handlers.down, true);
            document.removeEventListener('click', this.handlers.click, true);
            document.removeEventListener('input', this.handlers.input, true);
            this.reset();
        } catch (error) {
            console.error('[WhisperBack] Disable failed part-way:', error);
        } finally {
            this.initialized = false;
        }
    }
}

const whisperBack = new WhisperBack();

export default whisperBack;
