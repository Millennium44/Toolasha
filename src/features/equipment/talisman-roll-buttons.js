/**
 * Clear names for the two buttons the talisman window shows after a reroll.
 *
 * The game calls them "Keep Current" and "Use New Roll", and players press the first to keep what they just rolled:
 * it throws the roll away, and the orb is spent either way. The words are found by what they say, so a game set to
 * another language keeps its own. Only the text changes: the button, its place and what it does stay the game's.
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';

const MODAL_CLASS = 'TalismanModal_talismanModal';
const SETTING = 'talismanRollButtonNames';

/** The game's name for each button to ours */
const NAMES = new Map([
    ['Keep Current', 'Discard New Roll'],
    ['Use New Roll', 'Take New Roll'],
]);
const TITLES = new Map([
    ['Keep Current', 'Keeps your old lines and throws the new roll away. The game calls this Keep Current.'],
    ['Use New Roll', 'Replaces your old lines with the new roll. The game calls this Use New Roll.'],
]);

/**
 * What a roll button is called on screen, for text that names one.
 * @param {string} gameName - The game's own name for it
 * @returns {string}
 */
export function rollButtonName(gameName) {
    return (config.getSetting(SETTING) && NAMES.get(gameName)) || gameName;
}

class TalismanRollButtons {
    constructor() {
        this.initialized = false;
        this.unregisterObserver = null;
        this.modalObserver = null;
        this.watchedModal = null;
        /** Each renamed text node -> its button and the game's name, to put back */
        this.renamed = new Map();
    }

    initialize() {
        if (this.initialized || !config.getSetting(SETTING)) return;
        this.initialized = true;
        this.unregisterObserver = domObserver.onClass('TalismanRollButtons', MODAL_CLASS, (node) => this.watch(node));
        // A window already open when the feature starts
        const open = document.querySelector(`[class*="${MODAL_CLASS}"]`);
        if (open) this.watch(open);
    }

    /**
     * Follow a window until the next one opens: the buttons come with a roll and go with the answer to it.
     * @param {Element} modal
     */
    watch(modal) {
        if (!this.initialized || !modal || this.watchedModal === modal) return;
        this.modalObserver?.disconnect();
        this.watchedModal = modal;
        // Renamed inside the callback, before the page is painted, so the game's words never flash up
        this.modalObserver = new MutationObserver(() => this.rename(modal));
        this.modalObserver.observe(modal, { childList: true, subtree: true, characterData: true });
        this.rename(modal);
    }

    /** @param {Element} modal */
    rename(modal) {
        for (const [text, { button, gameName }] of this.renamed) {
            if (text.isConnected && text.nodeValue === NAMES.get(gameName)) continue;
            // Gone, or the game wrote something else on it: the hover no longer describes it
            if (button.title === TITLES.get(gameName)) button.removeAttribute('title');
            this.renamed.delete(text);
        }
        for (const button of modal.querySelectorAll('button')) {
            const gameName = button.textContent.trim();
            if (!NAMES.has(gameName)) continue;
            const words = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
            let text = words.nextNode();
            while (text && text.nodeValue.trim() !== gameName) text = words.nextNode();
            if (!text) continue;
            this.renamed.set(text, { button, gameName });
            // The text node itself is kept, since React writes to it and removes it
            text.nodeValue = NAMES.get(gameName);
            button.title = TITLES.get(gameName);
        }
    }

    disable() {
        this.unregisterObserver?.();
        this.unregisterObserver = null;
        this.modalObserver?.disconnect();
        this.modalObserver = null;
        this.watchedModal = null;
        for (const [text, { button, gameName }] of this.renamed) {
            if (text.nodeValue === NAMES.get(gameName)) text.nodeValue = gameName;
            if (button.title === TITLES.get(gameName)) button.removeAttribute('title');
        }
        this.renamed.clear();
        this.initialized = false;
    }
}

const talismanRollButtons = new TalismanRollButtons();

export default talismanRollButtons;
