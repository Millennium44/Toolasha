/** Injects an import button beside Metz's paste-to-import field. */

import config from '../../core/config.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { constructMetzTeamExport } from './combat-sim-export-metz.js';
import { requestFreshBattle, unansweredBattleWarning } from './combat-sim-export.js';

const timerRegistry = createTimerRegistry();
const BUTTON_ID = 'toolasha-metz-import-button';
const WARNINGS_ID = 'toolasha-metz-import-warnings';
const DEFAULT_LABEL = 'Import from Toollennium';
let mutationObserver = null;
let mountTimeout = null;
let domReadyHandler = null;

export function initialize() {
    disable();
    if (document.body) start();
    else {
        domReadyHandler = () => {
            domReadyHandler = null;
            start();
        };
        document.addEventListener('DOMContentLoaded', domReadyHandler, { once: true });
    }
}

function start() {
    mount();
    mutationObserver = new MutationObserver(scheduleMount);
    mutationObserver.observe(document.body, { childList: true, subtree: true });
}

export function disable() {
    timerRegistry.clearAll();
    if (domReadyHandler) document.removeEventListener('DOMContentLoaded', domReadyHandler);
    domReadyHandler = null;
    mutationObserver?.disconnect();
    mutationObserver = null;
    if (mountTimeout) clearTimeout(mountTimeout);
    mountTimeout = null;
    document.getElementById(BUTTON_ID)?.remove();
    document.getElementById(WARNINGS_ID)?.remove();
}

function scheduleMount() {
    if (mountTimeout) return;
    mountTimeout = setTimeout(() => {
        mountTimeout = null;
        mount();
    }, 250);
}

function findImportTextarea() {
    const textareas = Array.from(document.querySelectorAll('textarea'));
    if (textareas.length <= 1) return textareas[0] || null;
    return textareas.find((textarea) => /export|import/i.test(textarea.placeholder || '')) || textareas[0];
}

/**
 * Whether `node` sits after `anchor` in the same parent, not necessarily next to it.
 * @param {Element} anchor - The element it must follow
 * @param {Element} node - The element being placed
 * @returns {boolean}
 */
function isAfterInSameParent(anchor, node) {
    return (
        node.parentElement === anchor.parentElement &&
        !!(anchor.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)
    );
}

function mount() {
    const textarea = findImportTextarea();
    const existing = document.getElementById(BUTTON_ID);
    if (!textarea) {
        existing?.remove();
        document.getElementById(WARNINGS_ID)?.remove();
        return;
    }
    if (existing) {
        // Anywhere after the paste box in its parent will do. Another script also inserts its button right
        // after the box, and insisting on being the very next sibling made the two keep moving past each
        // other; a move between mouse down and up drops the click.
        if (!isAfterInSameParent(textarea, existing)) textarea.insertAdjacentElement('afterend', existing);
        const warnings = document.getElementById(WARNINGS_ID);
        if (warnings && !isAfterInSameParent(existing, warnings)) existing.insertAdjacentElement('afterend', warnings);
        return;
    }

    const button = document.createElement('button');
    button.id = BUTTON_ID;
    button.type = 'button';
    button.textContent = DEFAULT_LABEL;
    button.style.cssText =
        `background:${config.COLOR_ACCENT};color:white;padding:6px 16px;border:0;border-radius:4px;` +
        'cursor:pointer;font-weight:bold;margin:8px 0;display:block;';
    button.addEventListener('mouseenter', () => (button.style.opacity = '0.8'));
    button.addEventListener('mouseleave', () => (button.style.opacity = '1'));
    button.addEventListener('click', (event) => {
        event.preventDefault();
        importIntoMetz(button);
    });
    textarea.insertAdjacentElement('afterend', button);
}

/**
 * Show, under the import button, the party members whose cached profiles the import could not
 * trust: none cached (left out), no gear (imported naked), or older than a day; and, for a member
 * with a stored View Loadout, whether it or the profile supplied their gear. Replaced on every
 * import and removed when there is nothing to say.
 * @param {Element} button - The import button
 * @param {Array<{level: string, text: string}>} warnings - From `constructMetzTeamExport`
 */
function showProfileWarnings(button, warnings) {
    document.getElementById(WARNINGS_ID)?.remove();
    if (!warnings?.length) return;
    const list = document.createElement('div');
    list.id = WARNINGS_ID;
    list.style.cssText = 'margin:0 0 8px; font-size:12px; line-height:1.4;';
    for (const warning of warnings) {
        const line = document.createElement('div');
        // 'loadout' only says which gear was used (a View Loadout or the profile)
        line.style.color = warning.level === 'loadout' ? '#9aa4b2' : warning.level === 'stale' ? '#c9a227' : '#e0703a';
        line.textContent = `⚠ ${warning.text}`;
        list.appendChild(line);
    }
    button.insertAdjacentElement('afterend', list);
}

function setButtonStatus(button, label, backgroundColor) {
    button.textContent = label;
    button.style.backgroundColor = backgroundColor;
    timerRegistry.scheduleTimeout(() => {
        button.textContent = DEFAULT_LABEL;
        button.style.backgroundColor = config.COLOR_ACCENT;
    }, 3000);
}

function setTextareaValue(textarea, value) {
    // React tracks controlled inputs by wrapping the element's own `value` setter. Calling that
    // wrapper and then dispatching input can look unchanged to React. Metz itself uses the native
    // prototype setter for programmatic imports; follow the same path before emitting input.
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) setter.call(textarea, value);
    else textarea.value = value;
}

async function importIntoMetz(button) {
    try {
        const expectedCharacterId = new URL(window.location.href).searchParams.get('toolashaCharacterId');
        if (!expectedCharacterId) {
            setButtonStatus(button, 'Open from game tab', '#dc3545');
            alert('Open Metz from the game page so Toollennium knows which character to import.');
            return;
        }
        const warnings = [];
        button.disabled = true;
        button.textContent = 'Waiting for the game tab...';
        let answered = false;
        try {
            answered = await requestFreshBattle(expectedCharacterId);
        } finally {
            button.disabled = false;
            button.textContent = DEFAULT_LABEL;
        }
        const team = await constructMetzTeamExport(expectedCharacterId, { warnings });
        const battleWarning = team && !answered ? unansweredBattleWarning() : null;
        if (battleWarning) warnings.push(battleWarning);
        showProfileWarnings(button, team ? warnings : []);
        if (!team) {
            setButtonStatus(button, 'Character data mismatch', '#dc3545');
            alert(
                'Another game tab has synced a different character since this page was opened. Return to the game tab playing the character you want and click its Metz link again.'
            );
            return;
        }
        const json = JSON.stringify(team);
        const textarea = findImportTextarea();
        if (!textarea) {
            await navigator.clipboard.writeText(json);
            setButtonStatus(button, 'Copied - paste manually', '#28a745');
            return;
        }
        textarea.focus();
        setTextareaValue(textarea, json);
        if (typeof ClipboardEvent === 'function' && typeof DataTransfer === 'function') {
            const clipboardData = new DataTransfer();
            clipboardData.setData('text/plain', json);
            textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
        }
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new Event('change', { bubbles: true }));
        setButtonStatus(button, '✓ Imported', '#28a745');
    } catch (error) {
        console.error('[Toolasha Metz Sim] Import failed:', error);
        setButtonStatus(button, 'Import Failed', '#dc3545');
    }
}
