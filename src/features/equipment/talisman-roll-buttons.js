/**
 * Clear names for the two buttons the talisman window shows after a reroll.
 *
 * The game calls them "Keep Current" and "Use New Roll", and players press the first to keep what they just rolled:
 * it throws the roll away, and the orb is spent either way. The words are found by what they say, so a game set to
 * another language keeps its own. Only the text changes: the button, its place and what it does stay the game's.
 *
 * Throwing away a roll that is clearly better in total grades (13 to 10 asks, 11 to 10 does not) opens a second window,
 * "Keep current modifiers?". It is drawn outside the talisman window, and gets the same words.
 */

import config from '../../core/config.js';
import domObserver from '../../core/dom-observer.js';

const MODAL_CLASS = 'TalismanModal_talismanModal';
const CONFIRM_CLASS = 'DialogModal_dialogModal';
const SETTING = 'talismanRollButtonNames';

/** The game's words, on the buttons and the confirm window's heading, to ours */
const NAMES = new Map([
    ['Keep Current', 'Discard New Roll'],
    ['Use New Roll', 'Take New Roll'],
    ['Keep current modifiers?', 'Discard the new roll?'],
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
        this.unregisterObservers = [];
        /** Each window followed -> its observer */
        this.watched = new Map();
        /** Each renamed text node -> its button and the game's name, to put back */
        this.renamed = new Map();
    }

    initialize() {
        if (this.initialized || !config.getSetting(SETTING)) return;
        this.initialized = true;
        this.unregisterObservers = [MODAL_CLASS, CONFIRM_CLASS].map((name) =>
            domObserver.onClass('TalismanRollButtons', name, (node) => this.watch(node))
        );
        // A window already open when the feature starts
        for (const open of document.querySelectorAll(`[class*="${MODAL_CLASS}"], [class*="${CONFIRM_CLASS}"]`)) {
            this.watch(open);
        }
    }

    /**
     * Follow a window until it closes: the buttons come with a roll and go with the answer to it.
     * @param {Element} modal
     */
    watch(modal) {
        if (!this.initialized || !modal || this.watched.has(modal)) return;
        for (const [old, observer] of this.watched) {
            if (old.isConnected) continue;
            observer.disconnect();
            this.watched.delete(old);
        }
        // The game asks other things in the same kind of window; only one over a talisman is about a roll
        if (!modal.matches(`[class*="${MODAL_CLASS}"]`) && !document.querySelector(`[class*="${MODAL_CLASS}"]`)) return;
        // Renamed inside the callback, before the page is painted, so the game's words never flash up
        const observer = new MutationObserver(() => this.rename(modal));
        observer.observe(modal, { childList: true, subtree: true, characterData: true });
        this.watched.set(modal, observer);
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
        for (const button of modal.querySelectorAll('button, h2')) {
            const gameName = button.textContent.trim();
            if (!NAMES.has(gameName)) continue;
            const words = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
            let text = words.nextNode();
            while (text && text.nodeValue.trim() !== gameName) text = words.nextNode();
            if (!text) continue;
            this.renamed.set(text, { button, gameName });
            // The text node itself is kept, since React writes to it and removes it
            text.nodeValue = NAMES.get(gameName);
            if (TITLES.has(gameName)) button.title = TITLES.get(gameName);
        }
    }

    disable() {
        for (const unregister of this.unregisterObservers) unregister();
        this.unregisterObservers = [];
        for (const observer of this.watched.values()) observer.disconnect();
        this.watched.clear();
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
