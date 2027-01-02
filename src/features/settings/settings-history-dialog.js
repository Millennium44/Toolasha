/**
 * Settings history dialog: the kept copies of this character's settings, and going back to one.
 *
 * The first step lists the copies, the second lists exactly what one of them would change. Nothing changes before
 * "Put these back". What is counted in the list, shown in the second step and written is one plan
 * ({@link planReturn}), so the three cannot disagree.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import settingsHistory from '../../core/settings-history.js';
import settingsStorage from '../../core/settings-storage.js';
import storage from '../../core/storage.js';
import { settingsGroups } from '../../core/settings-schema.js';
import { formatDateTime, isSameLocalDay } from '../../utils/formatters.js';
import { GAME_COLORS, GAME_FRAME, styleGameButton } from '../../utils/game-look.js';
import { PANEL_Z_CAP } from '../../utils/panel-z-index.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';
import {
    IRON_COW_ENABLED_SETTING,
    IRON_COW_SETTINGS,
    IRON_COW_RELEASED,
    ironCowOwnSince,
    isIronCowForcedValue,
} from './iron-cow-mode.js';

/**
 * Settings a return never writes. Iron Cow Mode is turned on and off only by its button, which keeps the originals
 * of what it locks. `sync_splitGist` written here would be stamped as the player's own choice (settings-storage
 * `CHOSEN_BY_HAND_ONLY`), which locks older devices out of the gist; the dialog names it when it differs.
 */
const BY_HAND_ONLY = 'sync_splitGist';
const NEVER_WRITTEN = new Set([IRON_COW_ENABLED_SETTING, BY_HAND_ONLY]);

/** Settings kept once for the whole device outside the shared settings map */
const DEVICE_WIDE = ['pricing_useLivePrices'];

/** Switches a return may turn off but never on: what leaves this device is the player's own choice each time */
const SYNC_SWITCHES = new Set(['sync_enabled', 'sync_auto', 'sync_onSwitch']);

/**
 * Whether taking this value would send more to the sync gist than now.
 * @param {string} id - Setting id
 * @param {*} value - The value in the copy
 * @returns {boolean}
 */
function widensSync(id, value) {
    return (SYNC_SWITCHES.has(id) && value === true) || (id === 'sync_scope' && value === 'everything');
}

const BEFORE_LABELS = {
    import: 'Before importing settings',
    reset: 'Before Reset to Defaults',
    restore: 'Before going back to a copy',
    backup: 'Before restoring a backup',
    copy: 'Before copying settings from another character',
    pull: 'Before a sync pull',
};

/** The dialog on screen, if any: `{close}` */
let open = null;

/** `ironCowOwnSince` of the character whose history is open */
let ownSince = null;

/**
 * @param {Object} definition - Schema definition
 * @returns {boolean} Whether the setting is a switch
 */
function isSwitch(definition) {
    return !definition.type || definition.type === 'checkbox' || definition.type === 'checkboxWithButton';
}

/**
 * @param {Object} definition - Schema definition of a select
 * @returns {Array<{value: *, label: string}>}
 */
function optionsOf(definition) {
    try {
        const options = typeof definition.options === 'function' ? definition.options() : definition.options;
        return Array.isArray(options) ? options : [];
    } catch (error) {
        console.error('[SettingsHistory] Reading the choices of a setting failed:', error);
        return [];
    }
}

/**
 * @param {*} value - A stored template
 * @returns {Array|null} Its parts, or null when it is not one
 */
function templateParts(value) {
    if (Array.isArray(value)) return value;
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * A copied value as today's setting would take it.
 * @param {Object} definition - Schema definition
 * @param {*} value - The copied value
 * @returns {{ok: boolean, value?: *}} `ok` false when the setting no longer takes it
 */
export function usableValue(definition, value) {
    const no = { ok: false };
    if (isSwitch(definition)) return typeof value === 'boolean' ? { ok: true, value } : no;
    switch (definition.type) {
        case 'number':
        case 'slider': {
            const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
            if (typeof number !== 'number' || !Number.isFinite(number)) return no;
            if (definition.min !== undefined && number < definition.min) return no;
            if (definition.max !== undefined && number > definition.max) return no;
            return { ok: true, value: number };
        }
        case 'select': {
            const option = optionsOf(definition).find((entry) => String(entry.value) === String(value));
            return option ? { ok: true, value: option.value } : no;
        }
        case 'color':
            return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? { ok: true, value } : no;
        case 'text':
            return typeof value === 'string' || typeof value === 'number' ? { ok: true, value } : no;
        case 'template':
            return templateParts(value) ? { ok: true, value } : no;
        case 'enhanceGear': {
            if (!value || typeof value !== 'object' || typeof value.enabled !== 'boolean') return no;
            const level = value.level ?? 0;
            if (!Number.isInteger(level) || level < 0 || level > 20) return no;
            const tiers = definition.tiers || [];
            if (value.tier && !tiers.some((tier) => tier.value === value.tier)) return no;
            return { ok: true, value };
        }
        default:
            return no;
    }
}

/**
 * A value reduced to what two of them are compared by: a color's case, a number stored as text and a template's
 * JSON form say nothing about what the player chose.
 * @param {Object} definition - Schema definition
 * @param {*} value
 * @returns {string}
 */
function comparable(definition, value) {
    if (definition.type === 'color') return String(value).toLowerCase();
    if (definition.type === 'template') return settingsHistory.canonicalValue(templateParts(value) ?? value);
    if (value && typeof value === 'object') return settingsHistory.canonicalValue(value);
    return String(value);
}

/**
 * A value in words.
 * @param {Object} definition - Schema definition
 * @param {*} value
 * @returns {string}
 */
export function describeValue(definition, value) {
    if (isSwitch(definition)) return value ? 'On' : 'Off';
    if (definition.type === 'select') {
        return optionsOf(definition).find((entry) => String(entry.value) === String(value))?.label ?? String(value);
    }
    if (definition.type === 'template') {
        const text = (templateParts(value) || [])
            .map((part) => (part?.type === 'variable' ? part.key : (part?.value ?? '')))
            .join('');
        return text || '(empty)';
    }
    if (definition.type === 'enhanceGear') {
        const tier = (definition.tiers || []).find((entry) => entry.value === value?.tier)?.label;
        const gear = [tier, `+${value?.level ?? 0}`].filter(Boolean).join(' ');
        if (definition.checkedMeansAuto) return value?.enabled ? 'Auto' : gear;
        return value?.enabled ? gear : 'Off';
    }
    return value === '' || value === null || value === undefined ? '(empty)' : String(value);
}

/**
 * The settings in hand, without credentials.
 * @returns {Object} Setting id → value
 */
export function currentValues() {
    return settingsHistory.valuesOf((id) => config.getSettingEntry(id));
}

/**
 * The settings as stored now with this page's unsaved changes, without credentials: what a copy made before a change
 * holds, since another tab may have changed settings this page still shows as they were.
 * @returns {Promise<Object|null>} Setting id → value; null when they could not be read
 */
export async function storedValues() {
    const now = await config.readStoredSettings();
    return now && settingsHistory.valuesOf((id) => now.map[id]);
}

/**
 * What going back to a copy would change.
 *
 * A setting the copy does not hold, or that no longer exists, is left out; so is one whose copied value the setting
 * no longer takes. The settings Iron Cow Mode locks are left out while it is on, and when it was on in the copy:
 * the values in it are then the mode's, not the player's. `byHand` names those that differ and are only ever set by
 * the player: the split gist layout, and anything that would turn sync on or have it send more.
 * The released settings are left out too where the copy may hold them only as the mode forced them: taken with it on,
 * before this device gave them back.
 * @param {{values: Object, at?: number, heldAt?: number}} copy
 * @param {number|null} [since] - From `ironCowOwnSince`
 * @returns {{changes: Array<{id: string, label: string, now: string, then: string, nowValue: *, value: *, shared: boolean,
 *   definition: Object}>, locked: number, unusable: number, byHand: string[], modeThen: boolean, modeNow: boolean}}
 */
export function planReturn(copy, since = ownSince) {
    const modeNow = config.getSetting(IRON_COW_ENABLED_SETTING) === true;
    const modeThen = copy.values[IRON_COW_ENABLED_SETTING] === true;
    const shared = new Set([...(settingsStorage.sharedSettingIds?.() ?? []), ...DEVICE_WIDE]);
    const now = currentValues();
    const beforeRelease = modeThen && !(since !== null && (copy.heldAt ?? copy.at) >= since);
    const forced = (id) => beforeRelease && IRON_COW_RELEASED.has(id) && isIronCowForcedValue(id, copy.values[id]);
    const plan = { changes: [], locked: 0, unusable: 0, byHand: [], modeThen, modeNow };
    const splitGist = settingsGroups.sync?.settings[BY_HAND_ONLY];
    if (splitGist && Object.hasOwn(copy.values, BY_HAND_ONLY) && copy.values[BY_HAND_ONLY] !== now[BY_HAND_ONLY]) {
        plan.byHand.push(splitGist.label);
    }
    for (const group of Object.values(settingsGroups)) {
        for (const [id, definition] of Object.entries(group.settings)) {
            if (NEVER_WRITTEN.has(id) || definition.type === 'password') continue;
            if (!Object.hasOwn(copy.values, id) || !Object.hasOwn(now, id)) continue;
            if (comparable(definition, copy.values[id]) === comparable(definition, now[id])) continue;
            if (((modeNow || modeThen) && IRON_COW_SETTINGS.has(id)) || forced(id)) {
                plan.locked += 1;
                continue;
            }
            if (widensSync(id, copy.values[id])) {
                plan.byHand.push(definition.label);
                continue;
            }
            const usable = usableValue(definition, copy.values[id]);
            if (!usable.ok) {
                plan.unusable += 1;
                continue;
            }
            plan.changes.push({
                id,
                definition,
                label: definition.label || id,
                now: describeValue(definition, now[id]),
                then: describeValue(definition, usable.value),
                nowValue: now[id],
                value: usable.value,
                // Undefined for a copy that does not say: the setting's own mark then stays as it is
                typed: settingsHistory.typedIn(copy, id),
                shared: shared.has(id),
            });
        }
    }
    return plan;
}

/**
 * What a plan amounts to, to tell whether the one on screen is still the one that would run.
 * @param {Object} plan
 * @returns {string}
 */
function planKey(plan) {
    return JSON.stringify(plan.changes.map((change) => [change.id, change.nowValue, change.value]));
}

/**
 * A copy's moment: "Today, 9:12 AM", "Yesterday, …", then the weekday and date. The clock follows the player's
 * time format setting.
 * @param {number} at - Epoch ms
 * @param {boolean} [includeSeconds] - To tell two in one minute apart
 * @returns {string}
 */
export function describeMoment(at, includeSeconds = false) {
    const time = formatDateTime(new Date(at), { includeDate: false, includeSeconds });
    return `${describeDay(at)}, ${time}`;
}

/**
 * @param {number} at - Epoch ms
 * @returns {string}
 */
function describeDay(at) {
    const now = new Date();
    if (isSameLocalDay(at, now.getTime())) return 'Today';
    // Noon, so a day of 23 or 25 hours never lands on the wrong date
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12).getTime();
    if (isSameLocalDay(at, yesterday)) return 'Yesterday';
    const date = new Date(at);
    const options = { weekday: 'long', month: 'short', day: 'numeric' };
    if (date.getFullYear() !== now.getFullYear()) options.year = 'numeric';
    return date.toLocaleDateString('en-US', options);
}

/** @param {number} count
 * @returns {string} */
function settingCount(count) {
    return `${count} setting${count === 1 ? '' : 's'}`;
}

/**
 * Go back to a copy: keep the settings as they are now, then set what the copy changes as one change made by this
 * player now, so listeners, live start and stop, the device mirrors and sync see ordinary edits.
 * @param {string|number} characterId - The character the dialog was opened for
 * @param {Object} copy
 * @param {string} shownKey - `planKey` of the plan the player saw
 * @param {() => boolean} isClosed - Whether the player closed the dialog, which is a no up to the first write
 * @returns {Promise<{status: 'done'|'switched'|'changed'|'busy'|'unsaved', changes?: Array<Object>,
 *   stored?: boolean}>} Only `done` changed anything; `stored` false when not all of it reached storage
 */
async function returnTo(characterId, copy, shownKey, isClosed) {
    const isCurrent = () => !isClosed() && String(dataManager.getCurrentCharacterId?.() ?? '') === String(characterId);
    // Settings not in hand, or a restored backup waiting for its reload, which refuses every settings save
    const isBusy = () =>
        config.isSettingsReloading() ||
        config.isHoldingSharedSettings() ||
        [settingsStorage.getCharacterStorageKey(), settingsStorage.SHARED_SETTINGS_KEY].some((key) =>
            storage.isRestorePending?.('settings', key)
        );
    const same = (a, b) => settingsHistory.canonicalValue(a) === settingsHistory.canonicalValue(b);
    if (!isCurrent()) return { status: 'switched' };
    if (isBusy()) return { status: 'busy' };
    const plan = planReturn(copy);
    if (planKey(plan) !== shownKey) return { status: 'changed' };

    const inHand = currentValues();
    const before = await storedValues();
    if (!isCurrent()) return { status: 'switched' };
    if (!before) return { status: 'unsaved' };
    // Another tab changed settings since this page read them: the list on screen is not what would change
    if (!same(before, inHand) && (await config.adoptPulledSettings()).length > 0) return { status: 'changed' };
    if (!isCurrent()) return { status: 'switched' };

    const token = await settingsHistory.saveBefore(characterId, 'restore', before);
    const stop = async (status) => {
        await config.settleBefore(characterId, token);
        return { status };
    };
    if (!isCurrent()) return stop('switched');
    if (!token) return { status: 'unsaved' };
    if (isBusy()) return stop('busy');
    // A setting changed while the copy saved (a sync, a click) is in neither the copy nor the list on screen
    if (!same(currentValues(), inHand)) return stop('changed');
    // No await from the checks above to the last write
    const stored = await config.setSettings(plan.changes.map(({ id, value, typed }) => [id, value, { typed }]));
    if (stored) {
        const after = { ...before };
        const marked = new Set(before[settingsHistory.typedKey]);
        for (const { id, value, typed } of plan.changes) {
            after[id] = value;
            if (typed === true) marked.add(id);
            else if (typed === false) marked.delete(id);
        }
        if (marked.size > 0) after[settingsHistory.typedKey] = [...marked].sort();
        else delete after[settingsHistory.typedKey];
        await settingsHistory.commitBefore(characterId, token, { after, returnedTo: copy.at });
    }
    return { status: 'done', changes: plan.changes, stored };
}

const FAILURES = {
    changed: 'Your settings changed in the meantime, so nothing was put back. This is the list as it is now.',
    busy: 'Nothing was changed: your settings are still loading, or the page is waiting for a reload. Reload the page and try again.',
    unsaved:
        'Nothing was changed: a copy of your current settings could not be saved first. Reload the page and try again.',
    failed: 'Something went wrong while putting these back. Below is what still differs from this copy.',
};

/**
 * @param {string} tag
 * @param {string} [text]
 * @param {Object} [style]
 * @returns {HTMLElement}
 */
function el(tag, text = '', style = {}) {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    Object.assign(element.style, style);
    return element;
}

/**
 * @param {string} label
 * @param {'primary'|'quiet'} look
 * @param {() => void} onClick
 * @returns {HTMLButtonElement}
 */
function dialogButton(label, look, onClick) {
    const button = el('button', label);
    button.type = 'button';
    styleGameButton(button, look);
    Object.assign(button.style, { fontSize: '13px', padding: '5px 14px', height: 'auto', minHeight: '1.875rem' });
    button.addEventListener('click', onClick);
    return button;
}

/** Close the dialog if it is open. */
export function closeSettingsHistory() {
    open?.close();
}

/**
 * Open Settings history for the character in session.
 * @param {Object} [options]
 * @param {number} [options.copyAt] - Go straight to the day's copy taken at this moment
 * @param {(result: {changes: Array<Object>, stored: boolean, moment: string, wasAutoDetect: boolean}) => void} [options.onReturned] -
 *   Called once settings were put back
 * @returns {Promise<void>} Resolves once the first step is drawn
 */
export async function openSettingsHistory({ copyAt, onReturned } = {}) {
    closeSettingsHistory();
    const characterId = dataManager.getCurrentCharacterId?.();
    if (!characterId) return;

    const backdrop = el('div', '', {
        position: 'fixed',
        inset: '0',
        background: 'rgba(0, 0, 0, 0.55)',
        zIndex: String(PANEL_Z_CAP + 1),
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
    });
    markToolashaSurface(backdrop, 'dialog');
    const dialog = el('div', '', {
        ...GAME_FRAME,
        width: 'min(520px, 94vw)',
        maxHeight: '85vh',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        color: GAME_COLORS.text,
        fontSize: '13px',
        padding: '14px 16px 12px',
    });
    dialog.className = 'toolasha-settings-history';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-label', 'Settings history');
    backdrop.appendChild(dialog);

    let closed = false;
    let working = false;
    const close = () => {
        if (closed) return;
        closed = true;
        if (open?.close === close) open = null;
        document.removeEventListener('keydown', onKeyDown, true);
        dataManager.off?.('character_switching', close);
        dataManager.off?.('character_switched', close);
        backdrop.remove();
    };
    const onKeyDown = (event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        event.preventDefault();
        close();
    };
    document.addEventListener('keydown', onKeyDown, true);
    dataManager.on?.('character_switching', close);
    dataManager.on?.('character_switched', close);
    backdrop.addEventListener('mousedown', (event) => {
        if (event.target === backdrop) close();
    });
    open = { close };

    /** Draw one step: a title, a line under it, a scrolling body and the buttons */
    const draw = (title, intro, rows, buttons) => {
        const body = el('div', '', { overflowY: 'auto', minHeight: '0', flex: '0 1 auto' });
        body.className = 'toolasha-settings-history-list';
        body.append(...rows);
        const footer = el('div', '', {
            display: 'flex',
            gap: '8px',
            justifyContent: 'flex-end',
            flexWrap: 'wrap',
            marginTop: '12px',
        });
        footer.append(...buttons);
        dialog.replaceChildren(
            el('div', title, { fontWeight: 'bold', marginBottom: '6px' }),
            el('div', intro, {
                color: GAME_COLORS.textDim,
                marginBottom: '10px',
                lineHeight: '1.45',
                whiteSpace: 'pre-wrap',
            }),
            body,
            footer
        );
        // The first button changes nothing, so a stray Enter does not either
        footer.firstElementChild?.focus();
    };

    const showList = (history) => {
        const closeButton = dialogButton('Close', 'quiet', close);
        if (!history.readable) {
            draw(
                'Settings history',
                'The copies of your settings could not be read. Reload the page and try again.',
                [],
                [closeButton]
            );
            return;
        }
        const minutes = history.before.map(({ at }) => describeMoment(at));
        const entries = [
            ...history.days.map((copy) => ({
                copy,
                title: describeMoment(copy.heldAt ?? copy.at),
                note: copy.heldAt ? `Unchanged since ${describeMoment(copy.at)}` : '',
            })),
            ...history.before.map(({ kind, at, copy }, index) => ({
                copy,
                title: BEFORE_LABELS[kind] || 'Before a change',
                note: describeMoment(at, minutes.filter((minute) => minute === minutes[index]).length > 1),
            })),
        ];
        if (entries.length === 0) {
            draw(
                'Settings history',
                'No copies yet. Toollennium keeps one the first time it loads this character each day, so the ' +
                    'first will be here after the next page reload.',
                [],
                [closeButton]
            );
            return;
        }
        const rows = entries.map((entry) => {
            const { changes } = planReturn(entry.copy);
            const row = el('button', '', {
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '12px',
                width: '100%',
                textAlign: 'left',
                minHeight: '40px',
                padding: '6px 10px',
                marginBottom: '4px',
                font: 'inherit',
                color: 'inherit',
                background: 'rgba(255, 255, 255, 0.05)',
                border: `1px solid ${GAME_COLORS.frame}`,
                borderRadius: '4px',
                cursor: 'pointer',
            });
            row.type = 'button';
            row.className = 'toolasha-settings-history-copy';
            const name = el('span');
            name.append(el('div', entry.title));
            if (entry.note) name.append(el('div', entry.note, { color: GAME_COLORS.textDim, fontSize: '11px' }));
            row.append(
                name,
                el(
                    'span',
                    changes.length === 0
                        ? 'Same as now'
                        : `${settingCount(changes.length)} differ${changes.length === 1 ? 's' : ''}`,
                    {
                        color: GAME_COLORS.textDim,
                        flex: '0 0 auto',
                    }
                )
            );
            row.addEventListener('click', () => showCopy(history, entry));
            return row;
        });
        draw(
            'Settings history',
            'Copies of this character’s settings, kept on this device: one for each of the last days they ' +
                'differed. Pick one to see what going back would change. Custom prices are not part of a copy.',
            rows,
            [closeButton]
        );
    };

    const showCopy = (history, entry, problem = '') => {
        const plan = planReturn(entry.copy);
        const shownKey = planKey(plan);
        const back = dialogButton('Back', 'quiet', () => {
            if (!working) showList(history);
        });
        const notes = [];
        if (problem) notes.push(problem);
        if (plan.changes.length > 0) {
            notes.push(
                `Going back changes ${settingCount(plan.changes.length)}. Settings added since then keep the value ` +
                    'they have now. A copy of your current settings is kept first.'
            );
        } else notes.push('These settings are the same as the ones you have now. There is nothing to put back.');
        if (plan.locked > 0) {
            notes.push(
                `${settingCount(plan.locked)} that Iron Cow Mode locks ${plan.locked === 1 ? 'stays' : 'stay'} as now, ` +
                    `because the mode ${plan.modeNow ? 'is on' : 'was on in this copy'}.`
            );
        }
        if (plan.modeNow !== plan.modeThen) {
            notes.push(
                `Iron Cow Mode was ${plan.modeThen ? 'on' : 'off'} then. Going back does not change it; use its button.`
            );
        }
        if (plan.byHand.length > 0) {
            const one = plan.byHand.length === 1;
            notes.push(
                `${plan.byHand.map((label) => `"${label}"`).join(', ')} also ${one ? 'differs' : 'differ'}. Going back ` +
                    `does not change ${one ? 'it' : 'them'}; use ${one ? 'its own setting' : 'their own settings'}.`
            );
        }
        if (plan.unusable > 0) {
            notes.push(
                `${settingCount(plan.unusable)} can no longer take the saved value and ` +
                    `${plan.unusable === 1 ? 'stays' : 'stay'} as now.`
            );
        }
        const rows = plan.changes.map((change) => {
            const row = el('div', '', {
                padding: '6px 2px',
                borderBottom: `1px solid ${GAME_COLORS.frame}`,
                overflowWrap: 'anywhere',
            });
            row.className = 'toolasha-settings-history-change';
            row.dataset.settingId = change.id;
            row.append(
                el('div', change.shared ? `${change.label} (every character)` : change.label),
                el('div', `Now: ${change.now}  →  Then: ${change.then}`, {
                    color: GAME_COLORS.textDim,
                    fontSize: '12px',
                })
            );
            return row;
        });
        const buttons = [back, dialogButton('Close', 'quiet', close)];
        if (plan.changes.length > 0) {
            const put = dialogButton('Put these back', 'primary', async () => {
                if (working || closed) return;
                working = true;
                put.disabled = true;
                put.style.opacity = '0.5';
                const autoDetect = config.getSetting('enhanceSim_autoDetect') === true;
                let result = { status: 'failed' };
                try {
                    result = await returnTo(characterId, entry.copy, shownKey, () => closed);
                } catch (error) {
                    console.error('[SettingsHistory] Going back to a copy failed:', error);
                } finally {
                    working = false;
                }
                if (result.status === 'done') {
                    close();
                    onReturned?.({
                        changes: result.changes,
                        stored: result.stored,
                        moment: entry.note && !entry.copy.heldAt ? entry.note : entry.title,
                        wasAutoDetect: autoDetect,
                    });
                } else if (result.status === 'switched') close();
                else if (!closed) showCopy(history, entry, FAILURES[result.status]);
            });
            buttons.push(put);
        }
        draw(entry.note ? `${entry.title} (${entry.note})` : entry.title, notes.join('\n'), rows, buttons);
    };

    draw('Settings history', 'Reading your copies…', [], [dialogButton('Close', 'quiet', close)]);
    document.body.appendChild(backdrop);

    let history = { readable: false, days: [], before: [] };
    try {
        ownSince = await ironCowOwnSince(characterId);
        history = await settingsHistory.read(characterId);
    } catch (error) {
        console.error('[SettingsHistory] Reading the copies failed:', error);
    }
    if (closed) return;
    if (String(dataManager.getCurrentCharacterId?.() ?? '') !== String(characterId)) {
        close();
        return;
    }
    // Settings not in hand would be compared as defaults
    if (config.isSettingsReloading() || config.isHoldingSharedSettings()) {
        draw('Settings history', FAILURES.busy, [], [dialogButton('Close', 'quiet', close)]);
        return;
    }
    const wanted = copyAt === undefined ? null : history.days.find((copy) => copy.at === copyAt);
    if (wanted) showCopy(history, { copy: wanted, title: describeMoment(wanted.heldAt ?? wanted.at), note: '' });
    else showList(history);
}
