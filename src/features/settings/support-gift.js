/**
 * The "Send a Gift" line at the bottom of the settings page.
 *
 * Pressing the button opens the game's gift window without a recipient (naming one makes the game
 * look it up straight away) and only types the name into the box. Pressing Next is left to the
 * player. Nothing is sent to the game server from here.
 */

import { getGameObject } from '../../utils/item-navigation.js';
import { setReactInputValue } from '../../utils/react-input.js';

// The character who receives gifts from players who want to support Toollennium
export const SUPPORT_CHARACTER_NAME = 'Millennium44';

const BUTTON_LABEL = 'Send a Gift';
const NAME_INPUT_SELECTOR = '[class*="GiftModal_recipientInput"] input';
const GIFT_WINDOW_SELECTOR = '[class*="GiftModal_"]';
const INPUT_WAIT_STEP_MS = 100;
const INPUT_WAIT_ATTEMPTS = 20;
const LABEL_RESET_MS = 3000;

let waitTimer = null;
let labelTimer = null;

/**
 * @returns {boolean} True in the Steam client, where the game does not sell gifts
 */
function isSteamClient() {
    const page = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    return Boolean(page.electronAPI?.isSteam);
}

/** Stop waiting for the gift window and drop the pending label reset */
export function cancelSupportGiftWait() {
    clearTimeout(waitTimer);
    clearTimeout(labelTimer);
    waitTimer = null;
    labelTimer = null;
}

/**
 * Build the support line
 * @returns {HTMLElement|null} The line, or null in the Steam client
 */
export function createSupportGiftLine() {
    if (isSteamClient()) return null;

    const line = document.createElement('div');
    line.className = 'toolasha-gift-line';
    line.style.cssText = 'display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 10px;';

    const text = document.createElement('span');
    text.textContent = `Enjoying Toollennium? You can send ${SUPPORT_CHARACTER_NAME} a gift.`;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'toolasha-utility-button';
    button.textContent = BUTTON_LABEL;
    button.addEventListener('click', () => pressSendGift(button));

    line.append(text, button);
    return line;
}

// A name the player typed themselves is left alone
function fillName(input) {
    if (input.value === '') setReactInputValue(input, SUPPORT_CHARACTER_NAME);
}

function pressSendGift(button) {
    // One wait at a time: a press while the window is still being drawn adds nothing
    if (waitTimer !== null) return;
    clearTimeout(labelTimer);
    button.textContent = BUTTON_LABEL;

    const open = document.querySelector(NAME_INPUT_SELECTOR);
    if (open) {
        fillName(open);
        return;
    }

    try {
        const game = getGameObject();
        if (game?.handleOpenGift) {
            game.handleOpenGift('');
            waitForName(button, INPUT_WAIT_ATTEMPTS, false);
            return;
        }
    } catch (error) {
        console.error('[SupportGift] Opening the gift window failed:', error);
    }
    copyName(button);
}

// The window is rendered after the call returns, so wait briefly for its input
function waitForName(button, attemptsLeft, windowSeen) {
    waitTimer = null;
    const input = document.querySelector(NAME_INPUT_SELECTOR);
    if (input) {
        fillName(input);
        return;
    }
    const windowShown = document.querySelector(GIFT_WINDOW_SELECTOR) !== null;
    // Closed again before the box appeared: the player is done with it
    if (windowSeen && !windowShown) return;
    if (attemptsLeft <= 0) {
        copyName(button);
        return;
    }
    waitTimer = setTimeout(() => waitForName(button, attemptsLeft - 1, windowSeen || windowShown), INPUT_WAIT_STEP_MS);
}

// The fallback when the name can't be typed for the player
async function copyName(button) {
    let label = 'Name copied';
    try {
        await navigator.clipboard.writeText(SUPPORT_CHARACTER_NAME);
    } catch (error) {
        console.error('[SupportGift] Copying the character name failed:', error);
        label = 'Could not open the gift window';
    }
    if (!button.isConnected) return;
    button.textContent = label;
    clearTimeout(labelTimer);
    labelTimer = setTimeout(() => {
        labelTimer = null;
        button.textContent = BUTTON_LABEL;
    }, LABEL_RESET_MS);
}
