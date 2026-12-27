/**
 * Party Badge Split
 *
 * The game's unread badge on the Party tab counts every party line, including
 * the game's own notices (a dungeon party gets a "Key counts" notice at every
 * run start), so it climbs with nobody talking. This keeps the game's badge for
 * player chat only and shows the notices as a small dim number beside the tab
 * name (under it: the tab is a column, so "beside" is a line below the label):
 *
 *     Party [2] ·5      chat and notices
 *     Party ·5          notices only
 *     Party [2]         chat only (the game's own badge, untouched)
 *
 * No buffer of its own: the game's badge N is the number of unread party lines,
 * and the game's chat component holds every party line it has shown this
 * session (`chatHistoryByChannelDict`), so the lines behind the badge are the
 * last N of those. Reading the game's list rather than keeping a copy means a
 * setting switched on mid-session sees the lines that came while it was off.
 * Whenever the split cannot be trusted (the badge is capped, the list is shorter
 * than N or cannot be found, no tab) the game's badge is left exactly as it is.
 *
 * Drawing is CSS only, driven by attributes and a custom property on the tab
 * button, so the tab's text and React's tree gain no node (the mention tracker
 * reads the tab's text to name it, and React re-renders the badge freely).
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';
import { isOtherTab } from './chat-other-scripts.js';

const PARTY_CHANNEL = '/chat_channel_types/party';
const CHANNEL_KEY_PREFIX = '.$/chat_channel_types/';
const STYLE_ID = 'mwi-party-badge-split-style';
const ATTR = 'data-mwi-pbs';
const VAR_CHAT = '--mwi-pbs-chat';
const VAR_NOTES = '--mwi-pbs-notes';

const CSS = `
button[${ATTR}="notes"] .MuiBadge-badge { display: none !important; }
button[${ATTR}="both"] .MuiBadge-badge { font-size: 0 !important; }
button[${ATTR}="both"] .MuiBadge-badge::after {
    content: var(${VAR_CHAT});
    font-size: 0.75rem;
    font-weight: 500;
    line-height: 1;
}
button[${ATTR}]::after {
    content: "\\00B7" var(${VAR_NOTES});
    position: absolute;
    left: 0;
    right: 0;
    bottom: 1px;
    text-align: center;
    font-size: 0.65rem;
    line-height: 1;
    opacity: 0.6;
    pointer-events: none;
}
@media (pointer: coarse) {
    button[${ATTR}]::after {
        font-size: 0.75rem;
        font-weight: 600;
        opacity: 0.9;
    }
}
`;

/**
 * Split the game's unread count N into chat and notices.
 * @param {Array<{isSystemMessage?: boolean}>} lines - The game's party lines, oldest first
 * @param {number} unread - The game's unread count
 * @returns {{chat: number, notices: number}|null} Null when the lines cannot back the count
 */
export function splitUnread(lines, unread) {
    if (!Array.isArray(lines)) return null;
    if (!Number.isInteger(unread) || unread < 0 || unread > lines.length) return null;
    let notices = 0;
    for (let i = lines.length - unread; i < lines.length; i++) {
        if (lines[i]?.isSystemMessage) notices++;
    }
    return { chat: unread - notices, notices };
}

/**
 * Read the game's badge on a tab.
 * @param {HTMLElement} button - The tab button
 * @returns {number|null} Unread count (0 when hidden); null when it cannot be read as a plain number
 */
export function readGameBadge(button) {
    const badge = button.querySelector('.MuiBadge-badge');
    if (!badge) return null;
    // Hidden: the game keeps the last number in the text of an invisible badge
    if (badge.classList.contains('MuiBadge-invisible')) return 0;
    const text = badge.textContent.trim();
    return /^\d+$/.test(text) ? parseInt(text, 10) : null;
}

/**
 * The root fiber of the game's React tree.
 * @returns {Object|null}
 */
function getRootFiber() {
    const rootEl = document.getElementById('root');
    return rootEl?._reactRootContainer?.current || rootEl?._reactRootContainer?._internalRoot?.current || null;
}

/**
 * Whether a cached class component still belongs to the live tree.
 * @param {Object|null} instance - The game's chat component
 * @returns {boolean}
 */
function isLiveChatComponent(instance) {
    if (!instance?.state?.chatHistoryByChannelDict) return false;
    try {
        return instance.updater?.isMounted?.(instance) !== false;
    } catch {
        return true;
    }
}

/**
 * The channel of each tab button, from the React key the game gives it
 * (`.$/chat_channel_types/party`), which holds in every language. Walks the
 * whole tree, so callers keep what it answers.
 * @param {HTMLElement[]} buttons - Tab buttons
 * @returns {Map<HTMLElement, string|null>|null} Null when the tree cannot be read yet
 */
export function tabChannelsByFiber(buttons) {
    const found = new Map(buttons.map((button) => [button, null]));
    const pending = new Set(buttons);
    const rootFiber = getRootFiber();
    if (!rootFiber) return null;
    const stack = [rootFiber];
    while (stack.length && pending.size) {
        const fiber = stack.pop();
        if (fiber.sibling) stack.push(fiber.sibling);
        if (fiber.child) stack.push(fiber.child);
        const node = fiber.stateNode;
        if (!node || !pending.has(node)) continue;
        pending.delete(node);
        let up = fiber;
        for (let i = 0; up && i < 8; i++, up = up.return) {
            if (typeof up.key === 'string' && up.key.startsWith(CHANNEL_KEY_PREFIX)) {
                found.set(node, up.key.slice(2));
                break;
            }
        }
    }
    return found;
}

/**
 * The game's chat component, which holds every channel's lines (`state.chatHistoryByChannelDict`).
 * @returns {Object|null}
 */
export function findChatComponent() {
    const rootFiber = getRootFiber();
    const stack = rootFiber ? [rootFiber] : [];
    while (stack.length) {
        const fiber = stack.pop();
        if (fiber.sibling) stack.push(fiber.sibling);
        if (fiber.child) stack.push(fiber.child);
        if (isLiveChatComponent(fiber.stateNode)) return fiber.stateNode;
    }
    return null;
}

class PartyBadgeSplit {
    constructor() {
        this.initialized = false;
        this.unregisterObserver = null;
        this.unregisterReady = null;
        this.tablist = null;
        this.tablistObserver = null;
        this.button = null;
        this.buttonObserver = null;
        this.styleEl = null;
        /** @type {Object|null} the game's chat component, which holds every channel's lines */
        this.chatComponent = null;
        /** @type {WeakMap<HTMLElement, string|null>} tab button -> channel hrid found by fiber (null = none) */
        this.fiberChannels = new WeakMap();
    }

    async initialize() {
        if (this.initialized) return;
        if (!config.getSetting('chat_partyBadgeSplit')) return;
        this.initialized = true;

        this.unregisterObserver = domObserver.onClass('PartyBadgeSplit', 'Chat_tabsComponentContainer', (container) =>
            this.attach(container)
        );
        // Tabs drawn before the shared observer attached are invisible to the class watcher
        this.unregisterReady = domObserver.onReady('PartyBadgeSplitCatchUp', () => {
            const existing = document.querySelector('[class*="Chat_tabsComponentContainer"]');
            if (existing) this.attach(existing);
        });
    }

    /**
     * Find the Party tab and start watching it and its tab list.
     * @param {HTMLElement} container - The chat tabs container
     */
    attach(container) {
        const tablist = container.querySelector('[role="tablist"]');
        if (!tablist) return;
        if (this.tablist !== tablist) {
            this.tablistObserver?.disconnect();
            this.tablist = tablist;
            // A new tab strip is a new chat (character switch): find its component again
            this.chatComponent = null;
            this.tablistObserver = new MutationObserver(() => this.refreshButton());
            this.tablistObserver.observe(tablist, { childList: true, subtree: true });
        }
        this.refreshButton();
    }

    refreshButton() {
        const button = this.findPartyButton();
        if (button !== this.button) {
            this.clearButton(this.button);
            this.buttonObserver?.disconnect();
            this.buttonObserver = null;
            this.button = button;
            if (button) {
                // Text and class changes of the game's badge; our own writes touch only data and style attributes
                this.buttonObserver = new MutationObserver(() => this.apply());
                this.buttonObserver.observe(button, {
                    subtree: true,
                    childList: true,
                    characterData: true,
                    attributes: true,
                    attributeFilter: ['class'],
                });
            }
        }
        this.apply();
    }

    findPartyButton() {
        if (!this.tablist || !this.tablist.isConnected) return null;
        const buttons = [...this.tablist.querySelectorAll('[role="tab"]')].filter((button) => !isOtherTab(button));
        const unresolved = [];
        for (const button of buttons) {
            if (button.dataset.mentionChannel === PARTY_CHANNEL) return button;
            const name = button.textContent?.trim().replace(/\d+$/, '');
            if (name === 'Party') return button;
            if (!this.fiberChannels.has(button)) unresolved.push(button);
        }
        if (unresolved.length) this.resolveByFiber(unresolved);
        return buttons.find((button) => this.fiberChannels.get(button) === PARTY_CHANNEL) || null;
    }

    /**
     * Name tabs by the React key the game gives each one (`.$/chat_channel_types/party`),
     * which holds in every language. Walks the whole tree, so it runs once per tab.
     * @param {HTMLElement[]} buttons - Tab buttons not yet named
     */
    resolveByFiber(buttons) {
        for (const button of buttons) this.fiberChannels.set(button, null);
        try {
            const found = tabChannelsByFiber(buttons);
            if (!found) {
                for (const button of buttons) this.fiberChannels.delete(button);
                return;
            }
            for (const [button, channel] of found) this.fiberChannels.set(button, channel);
        } catch (error) {
            console.error('[PartyBadgeSplit] Tab lookup failed:', error);
        }
    }

    /**
     * The game's party lines, oldest first, read from its chat component.
     * The component is found once by walking the tree and kept while it stays mounted.
     * @returns {Array|null} Null when the game's list cannot be found
     */
    getPartyLines() {
        if (!isLiveChatComponent(this.chatComponent)) {
            this.chatComponent = null;
            try {
                this.chatComponent = findChatComponent();
            } catch (error) {
                console.error('[PartyBadgeSplit] Chat lookup failed:', error);
            }
        }
        const lines = this.chatComponent?.state?.chatHistoryByChannelDict?.[PARTY_CHANNEL];
        return Array.isArray(lines) ? lines : null;
    }

    /** Draw (or clear) the split for the current badge. */
    apply() {
        const button = this.button;
        if (!button || !button.isConnected) return;
        const unread = readGameBadge(button);
        // Nothing unread needs no lines: skip the lookup while the badge is hidden
        const split = !unread ? null : splitUnread(this.getPartyLines(), unread);
        if (!split || split.notices === 0) {
            this.clearButton(button);
            return;
        }
        this.ensureStyle();
        button.setAttribute(ATTR, split.chat > 0 ? 'both' : 'notes');
        button.style.setProperty(VAR_CHAT, `"${split.chat}"`);
        button.style.setProperty(VAR_NOTES, `"${split.notices}"`);
    }

    clearButton(button) {
        if (!button) return;
        button.removeAttribute(ATTR);
        button.style.removeProperty(VAR_CHAT);
        button.style.removeProperty(VAR_NOTES);
    }

    ensureStyle() {
        if (this.styleEl?.isConnected) return;
        this.styleEl = document.getElementById(STYLE_ID) || document.createElement('style');
        this.styleEl.id = STYLE_ID;
        this.styleEl.textContent = CSS;
        if (!this.styleEl.isConnected) document.head.appendChild(this.styleEl);
    }

    disable() {
        try {
            this.unregisterObserver?.();
            this.unregisterObserver = null;
            this.unregisterReady?.();
            this.unregisterReady = null;
            this.tablistObserver?.disconnect();
            this.tablistObserver = null;
            this.buttonObserver?.disconnect();
            this.buttonObserver = null;
            this.clearButton(this.button);
            document.querySelectorAll(`[${ATTR}]`).forEach((el) => this.clearButton(el));
            document.getElementById(STYLE_ID)?.remove();
            this.styleEl = null;
            this.button = null;
            this.tablist = null;
            this.chatComponent = null;
            this.fiberChannels = new WeakMap();
        } catch (error) {
            console.error('[PartyBadgeSplit] Disable failed part-way:', error);
        } finally {
            this.initialized = false;
        }
    }
}

const partyBadgeSplit = new PartyBadgeSplit();

export default partyBadgeSplit;
