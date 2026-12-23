/**
 * Diagnostics section of the settings panel.
 *
 * The script already knows when it is broken — a health pass, a selector
 * canary, a data-shape canary, and every module's `[Module]` error logs — but
 * all of it surfaced in the console, or in a toast that is gone by the time
 * anybody wonders why a readout disappeared. This section puts the same
 * evidence on the settings page: what build this is and where it is running,
 * what the checks find when asked, and the errors the script's own code has
 * logged this session.
 *
 * Nothing runs until the section is opened, and the checks run only on the
 * button — the health pass walks the page, the selector audit walks every
 * stylesheet, and neither belongs in a settings panel's render.
 *
 * Everything it reads is injectable, so the section can be drawn and driven
 * in a test without a game page behind it; the defaults reach the real
 * modules.
 */

import dataManager from '../../core/data-manager.js';
import featureRegistry from '../../core/feature-registry.js';
import * as defaultErrorLog from '../../core/error-log.js';
import * as defaultReloadLog from '../../core/reload-log.js';
import { isTestServer } from '../../utils/game-server.js';
import { toolashaRoot } from '../../utils/bundle-bridge.js';
import { scrubErrorText } from '../../utils/performance-report.js';
import { buildDiagnosticReport, refreshStorageFacts } from '../dev/health-status.js';
import storage from '../../core/storage.js';
import { clearDamagedRecord, describeDamagedRecord, repairDamagedRecord } from './damaged-records.js';

export const DIAGNOSTICS_GROUP_KEY = 'diagnostics';

/** How many errors the copied report carries */
const REPORT_ERROR_LIMIT = 50;

const MONO = 'font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 11px;';
const PRE_STYLE =
    `${MONO} white-space: pre-wrap; word-break: break-word; margin: 0; padding: 8px 10px; ` +
    'background: #14141f; border: 1px solid #333; border-radius: 4px; color: #ccc; max-height: 320px; overflow: auto;';
const MUTED = 'font-size: 12px; color: #aaa; line-height: 1.5;';
const OK_COLOR = '#4caf50';
const BAD_COLOR = '#ff6b6b';

/**
 * The `@version` Tampermonkey sees — on a dev build it carries a 14-digit
 * build stamp as a fourth segment.
 * @returns {string|null} The installed version string
 */
function installedVersion() {
    try {
        return typeof GM_info !== 'undefined' ? GM_info?.script?.version || null : null;
    } catch {
        return null;
    }
}

/**
 * `3.19.0.20260822153000` → `2026-08-22 15:30:00`, or null when the version
 * carries no stamp.
 * @param {string|null} version - The installed version
 * @returns {string|null} The stamp, readable
 */
export function buildStampFrom(version) {
    const match = /\.(\d{14})$/.exec(version || '');
    if (!match) return null;
    const s = match[1];
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}`;
}

/**
 * Whether a registry entry counts as switched on — the registry's own rule.
 * @param {Object} feature - A registry entry
 * @returns {boolean} True when enabled
 */
function featureEnabled(feature) {
    try {
        return Boolean(featureRegistry.evaluateGate(feature));
    } catch {
        return false;
    }
}

/**
 * The facts the status line states, read fresh each time.
 * @returns {{version: string, build: string|null, server: string, character: string, enabled: number, total: number}}
 */
export function readStatus() {
    const root = toolashaRoot();
    const installed = installedVersion();
    const features = typeof featureRegistry.getAllFeatures === 'function' ? featureRegistry.getAllFeatures() : [];
    let character = null;
    try {
        character = dataManager.getCurrentCharacterName?.() || null;
    } catch {
        character = null;
    }
    return {
        version: root?.version || installed || 'unknown',
        build: buildStampFrom(installed),
        server: isTestServer() ? 'test' : 'live',
        character: character || 'not loaded',
        enabled: features.filter(featureEnabled).length,
        total: features.length,
    };
}

/**
 * The enabled features' names, sorted.
 *
 * `readStatus` already counts them, but a bug report is more useful naming
 * what was actually running than saying "40/52" — the count alone leaves the
 * other person guessing which forty. Names rather than keys, because a player
 * pasting this somewhere is not expected to know the schema's internal ids.
 *
 * @returns {string[]} Enabled feature names, alphabetical
 */
export function readEnabledFeatureNames() {
    try {
        const features = typeof featureRegistry.getAllFeatures === 'function' ? featureRegistry.getAllFeatures() : [];
        return features
            .filter(featureEnabled)
            .map((feature) => feature.name)
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b));
    } catch {
        return [];
    }
}

/**
 * The status as one line of text.
 * @param {ReturnType<typeof readStatus>} status - The facts
 * @param {number} errorCount - How many error entries are captured
 * @returns {string} The line
 */
export function statusLine(status, errorCount) {
    const build = status.build ? ` (build ${status.build})` : '';
    return (
        `Toollennium ${status.version}${build} · ${status.server} server · ${status.character} · ` +
        `features ${status.enabled}/${status.total} enabled · errors captured: ${errorCount}`
    );
}

/**
 * "just now", "4m ago", "2h ago", "3d ago".
 * @param {number} ts - When
 * @param {number} now - Now
 * @returns {string} The relative time
 */
export function timeAgo(ts, now = Date.now()) {
    const seconds = Math.max(0, Math.round((now - ts) / 1000));
    if (seconds < 45) return 'just now';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 48) return `${hours}h ago`;
    return `${Math.round(hours / 24)}d ago`;
}

/**
 * The default checks: the entrypoint's canaries through the page's debug
 * namespace, and the health report assembled the way the startup pass does —
 * without opening the health panel, since this *is* the panel now.
 * @returns {Object} The four checks
 */
function defaultChecks() {
    const debug = () => toolashaRoot()?.debug || {};
    const canary = () => (typeof debug().canary === 'function' ? debug().canary() : []);
    const schema = () => (typeof debug().schema === 'function' ? debug().schema() : []);
    const features = () =>
        typeof featureRegistry.checkFeatureHealth === 'function' ? featureRegistry.checkFeatureHealth() : [];
    return {
        canary,
        schema,
        features,
        selectorAudit: () =>
            typeof debug().selectorAudit === 'function'
                ? debug().selectorAudit()
                : { classes: 0, checked: 0, broken: [], unchecked: [] },
        health: async () => {
            const byKey = new Map();
            const lists = [features(), canary(), schema()];
            for (const list of lists) {
                for (const failure of list || []) {
                    if (failure?.key && !byKey.has(failure.key)) byKey.set(failure.key, failure);
                }
            }
            await refreshStorageFacts();
            return buildDiagnosticReport([...byKey.values()]);
        },
    };
}

/**
 * Put text on the clipboard; the async API where it exists, a hidden
 * textarea and execCommand where it does not.
 * @param {string} text - What to copy
 * @returns {Promise<boolean>} True when something accepted the text
 */
async function defaultWriteClipboard(text) {
    try {
        if (navigator?.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        /* fall through to the textarea */
    }
    try {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.cssText = 'position:fixed; top:-1000px; left:-1000px; opacity:0;';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand ? document.execCommand('copy') : false;
        area.remove();
        return Boolean(ok);
    } catch {
        return false;
    }
}

/**
 * Run every check, tolerating any one of them failing.
 * @param {Object} checks - The four checks
 * @returns {Promise<Object>} Their results, with `errors` for any that threw
 */
export async function runAllChecks(checks) {
    const results = { health: '', features: [], canary: [], schema: [], selectorAudit: null, errors: [] };
    const attempt = async (name, run) => {
        try {
            return await run();
        } catch (error) {
            results.errors.push(`${name}: ${error?.message || error}`);
            return null;
        }
    };
    results.features = (await attempt('features', checks.features)) || [];
    results.canary = (await attempt('canary', checks.canary)) || [];
    results.schema = (await attempt('schema', checks.schema)) || [];
    results.selectorAudit = await attempt('selectorAudit', checks.selectorAudit);
    results.health = (await attempt('health', checks.health)) || '';
    return results;
}

/**
 * Whether a set of results has nothing to complain about.
 * @param {Object} results - From runAllChecks
 * @returns {boolean} True when every list is empty
 */
export function allClear(results) {
    return (
        (results.features?.length || 0) === 0 &&
        results.canary.length === 0 &&
        results.schema.length === 0 &&
        (results.selectorAudit?.broken?.length || 0) === 0 &&
        results.errors.length === 0
    );
}

/**
 * One failure as text.
 * @param {{name?: string, key?: string, reason?: string}} failure - A canary or health failure
 * @returns {string} The line
 */
function failureLine(failure) {
    const name = failure?.name || failure?.key || 'unknown';
    const key = failure?.key && failure.key !== name ? ` [${failure.key}]` : '';
    return `${name}${key}: ${failure?.reason || 'failed'}`;
}

/**
 * One broken selector from the audit as text.
 * @param {{name?: string, selector?: string, missing?: string}|string} item - An audit row
 * @returns {string} The line
 */
function brokenSelectorLine(item) {
    if (typeof item === 'string') return item;
    const missing = item?.missing ? ` — missing ${item.missing}` : '';
    return `${item?.name || '?'}: ${item?.selector || ''}${missing}`;
}

/**
 * The check results as pasteable text.
 * @param {Object|null} results - From runAllChecks, or null when not yet run
 * @returns {string[]} Lines
 */
export function checkResultLines(results) {
    if (!results) return ['Checks: not run'];
    const lines = [];
    lines.push(`Checks: ${allClear(results) ? 'all clear' : 'problems found'}`);
    if (results.features?.length) {
        lines.push(`Features failing their health check (${results.features.length}):`);
        for (const failure of results.features) lines.push(`- ${failureLine(failure)}`);
    }
    lines.push(`Selector canary (${results.canary.length}):`);
    for (const failure of results.canary) lines.push(`- ${failureLine(failure)}`);
    lines.push(`Schema canary (${results.schema.length}):`);
    for (const failure of results.schema) lines.push(`- ${failureLine(failure)}`);
    const audit = results.selectorAudit;
    if (audit) {
        lines.push(`Selector audit: ${audit.checked} checked against ${audit.classes} classes`);
        lines.push(`- broken (${audit.broken?.length || 0}):`);
        for (const item of audit.broken || []) {
            lines.push(`  - ${brokenSelectorLine(item)}`);
        }
        lines.push(`- unchecked (${audit.unchecked?.length || 0}): ${(audit.unchecked || []).join(', ') || 'none'}`);
    } else {
        lines.push('Selector audit: unavailable');
    }
    for (const error of results.errors) lines.push(`Check failed — ${error}`);
    if (results.health) {
        lines.push('');
        lines.push(results.health);
    }
    return lines;
}

/**
 * One captured error as text.
 * @param {Object} entry - An error-log entry
 * @param {number} now - Now
 * @returns {string} The line
 */
function errorLine(entry, now) {
    const when = new Date(entry.ts).toISOString();
    const count = entry.count > 1 ? ` ×${entry.count}` : '';
    const prefixed = entry.module && entry.message.startsWith(`[${entry.module}]`);
    const module = entry.module && !prefixed ? `[${entry.module}] ` : '';
    // The report is pasted elsewhere: URL credentials, queries and tokens come out, as in the performance export
    const stack = entry.stack ? `\n    ${scrubErrorText(entry.stack).split('\n').join('\n    ')}` : '';
    const message = scrubErrorText(entry.message);
    return `- ${when} (${timeAgo(entry.ts, now)}) ${entry.kind}${count}: ${module}${message}${stack}`;
}

/**
 * The whole report: status line, the enabled features by name, check results,
 * the last errors. No setting values and nothing from storage — this is meant
 * to be pasted anywhere.
 * @param {Object} parts - What to include
 * @param {ReturnType<typeof readStatus>} parts.status - The facts
 * @param {Object|null} parts.results - From runAllChecks, or null
 * @param {Array<Object>} parts.errors - Error-log entries, newest first
 * @param {number} [parts.now] - Now
 * @param {string[]} [parts.enabledFeatureNames] - Names of the features currently switched on
 * @returns {string} The report
 */
export function buildReport({ status, results, errors, now = Date.now(), enabledFeatureNames = [] }) {
    const lines = [];
    lines.push('Toollennium diagnostics');
    lines.push('='.repeat(60));
    lines.push(statusLine(status, errors.length));
    lines.push(`takenAt: ${new Date(now).toISOString()}`);
    lines.push(`agent: ${typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown'}`);
    lines.push('');
    if (enabledFeatureNames.length) {
        lines.push(`Enabled features (${enabledFeatureNames.length})`);
        lines.push('-'.repeat(60));
        lines.push(enabledFeatureNames.join(', '));
        lines.push('');
    }
    lines.push(...checkResultLines(results));
    lines.push('');
    const shown = errors.slice(0, REPORT_ERROR_LIMIT);
    lines.push(`Captured errors (${shown.length} of ${errors.length}, newest first)`);
    lines.push('-'.repeat(60));
    if (shown.length === 0) lines.push('none');
    for (const entry of shown) lines.push(errorLine(entry, now));
    return lines.join('\n');
}

/**
 * A small element.
 * @param {string} tag - Tag name
 * @param {string} [style] - Inline style
 * @param {string} [text] - Text content
 * @returns {HTMLElement} The element
 */
function el(tag, style = '', text = '') {
    const node = document.createElement(tag);
    if (style) node.style.cssText = style;
    if (text) node.textContent = text;
    return node;
}

/**
 * A button in the settings page's own style.
 * @param {string} label - Its text
 * @param {Function} onClick - What it does
 * @returns {HTMLButtonElement} The button
 */
function button(label, onClick) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'toolasha-utility-button';
    node.textContent = label;
    node.addEventListener('click', onClick);
    return node;
}

/**
 * Build the Diagnostics group: a collapsible section like the schema-driven
 * ones, starting collapsed, whose body is drawn the first time it is opened.
 *
 * @param {Object} [options] - Injection points, all optional
 * @param {Object} [options.errorLog] - getEntries/clear/subscribe
 * @param {Object} [options.checks] - health/canary/schema/selectorAudit
 * @param {Function} [options.status] - Returns the status facts
 * @param {Function} [options.enabledFeatures] - Returns the enabled features' names
 * @param {Object} [options.reloadLog] - readEntries/formatReloadLog/clearLog for the reload prompt log
 * @param {Function} [options.writeClipboard] - Puts text on the clipboard
 * @param {Function} [options.now] - The clock
 * @param {Object} [options.damaged] - `list()`, `subscribe(fn)`, `clear(record)` and `repair(record)` (put a
 *   damaged sync record right from the gist) for damaged saved records, and `describe(record)`; the defaults reach `core/storage.js` and `damaged-records.js`
 * @returns {{element: HTMLElement, open: Function, runChecks: Function, copyReport: Function, destroy: Function}}
 */
export function createDiagnosticsSection(options = {}) {
    const errorLog = options.errorLog || defaultErrorLog;
    const checks = { ...defaultChecks(), ...(options.checks || {}) };
    const status = options.status || readStatus;
    const enabledFeatures = options.enabledFeatures || readEnabledFeatureNames;
    const writeClipboard = options.writeClipboard || defaultWriteClipboard;
    const reloadLog = options.reloadLog || defaultReloadLog;
    const now = options.now || (() => Date.now());
    const damaged = {
        list: () => storage.damagedRecords?.() || [],
        subscribe: (fn) => storage.onDamagedRecord?.(fn) || (() => {}),
        clear: (record) => clearDamagedRecord(record),
        repair: (record) => repairDamagedRecord(record),
        describe: (record) => describeDamagedRecord(record),
        ...(options.damaged || {}),
    };

    const group = document.createElement('div');
    group.className = 'toolasha-settings-group collapsed';
    group.dataset.group = DIAGNOSTICS_GROUP_KEY;

    const header = document.createElement('h3');
    header.className = 'toolasha-settings-group-header';
    header.innerHTML = '<span class="collapse-icon">▼</span><span class="icon">🩺</span>Diagnostics';

    const content = document.createElement('div');
    content.className = 'toolasha-settings-group-content toolasha-diagnostics';

    group.appendChild(header);
    group.appendChild(content);

    let built = false;
    let unsubscribe = null;
    let lastResults = null;
    let statusEl = null;
    let resultsEl = null;
    let errorsEl = null;
    let errorsTitle = null;
    let damagedEl = null;
    let unsubscribeDamaged = null;
    /** The last clear's outcome, shown under the list until the next one */
    let damagedNote = '';

    const currentErrors = () => {
        try {
            return errorLog.getEntries() || [];
        } catch {
            return [];
        }
    };

    /**
     * Let go of the error log once the section is no longer on the page.
     *
     * `destroy` is only called on a character switch or a re-injection, and
     * React takes the settings tab away long before either — so the subscription
     * outlived the section, and every captured error afterwards rebuilt a list
     * inside a detached tree, once per section the settings panel had ever been
     * opened with. There is no unmount hook to hang this on, so it heals itself
     * on the first event that arrives after the section has gone.
     *
     * Only after `build` has subscribed: before that the section is legitimately
     * detached, because the caller has not appended it yet.
     *
     * @returns {boolean} Whether the section has been let go
     */
    const stopIfDetached = () => {
        if (!unsubscribe || group.isConnected) return false;
        destroy();
        return true;
    };

    const renderStatus = () => {
        if (stopIfDetached()) return;
        if (!statusEl) return;
        try {
            statusEl.textContent = statusLine(status(), currentErrors().length);
        } catch (error) {
            statusEl.textContent = `Status unavailable: ${error?.message || error}`;
        }
    };

    /**
     * Clear one damaged record (the confirm is `damaged.clear`'s), then redraw with what happened.
     * @param {{store: string, key: string}} record - The record
     * @param {HTMLButtonElement} btn - Its button, disabled while the clear runs
     */
    const clearOne = async (record, btn) => {
        if (btn.disabled) return;
        btn.disabled = true;
        let outcome = null;
        try {
            outcome = await damaged.clear(record);
        } catch (error) {
            console.error('[Diagnostics] Clearing a damaged record failed:', error);
        }
        if (outcome?.cleared) {
            damagedNote = outcome.storeReadable
                ? `Cleared ${record.key}. The ${record.store} store reads in full again, so sync can resume.`
                : `Cleared ${record.key}, but the ${record.store} store still could not be read in full.`;
        } else if (outcome?.reason === 'cancelled') {
            damagedNote = '';
        } else {
            damagedNote = `${record.key} was not cleared (${outcome?.reason || 'error'}).`;
        }
        btn.disabled = false;
        renderDamaged();
    };

    /**
     * Put one damaged sync record right from the gist (the confirm is `damaged.repair`'s), then redraw with what
     * happened.
     * @param {{store: string, key: string}} record - The record
     * @param {HTMLButtonElement} btn - Its button, disabled while the repair runs
     */
    const repairOne = async (record, btn) => {
        if (btn.disabled) return;
        btn.disabled = true;
        let outcome = null;
        try {
            outcome = await damaged.repair(record);
        } catch (error) {
            console.error('[Diagnostics] Repairing a damaged record failed:', error);
        }
        if (outcome?.repaired) {
            damagedNote = outcome.message || `${record.key} was repaired from the gist.`;
        } else if (outcome?.reason === 'cancelled') {
            damagedNote = '';
        } else {
            damagedNote =
                outcome?.message ||
                `${record.key} was not repaired (${outcome?.reason || 'error'}). Nothing was changed.`;
        }
        btn.disabled = false;
        renderDamaged();
    };

    /**
     * Damaged saved records: each named in plain words, what clearing it loses, and a Clear button for the ones
     * that may be cleared here. Nothing at all when there are none.
     */
    const renderDamaged = () => {
        if (stopIfDetached()) return;
        if (!damagedEl) return;
        damagedEl.textContent = '';
        let records = [];
        try {
            records = damaged.list() || [];
        } catch {
            records = [];
        }
        if (records.length === 0 && !damagedNote) return;
        if (records.length > 0) {
            damagedEl.appendChild(
                el(
                    'div',
                    `font-size: 12px; color: ${BAD_COLOR}; font-weight: 600; margin: 8px 0 4px;`,
                    `Damaged saved records (${records.length})`
                )
            );
        }
        for (const record of records) {
            let info;
            try {
                info = damaged.describe(record);
            } catch {
                info = {
                    what: `saved record "${record.key}"`,
                    loses: 'whatever it held.',
                    travels: true,
                    pausesSync: true,
                };
            }
            const row = el(
                'div',
                'padding: 6px 8px; border: 1px solid #3a2a2a; border-radius: 4px; margin-bottom: 4px;'
            );
            row.className = 'toolasha-diagnostics-damaged';
            row.dataset.key = String(record.key);
            const size = record.writtenBytes
                ? `, written at about ${(record.writtenBytes / 1048576).toFixed(1)} MB`
                : '';
            row.appendChild(
                el(
                    'div',
                    'font-size: 12px; color: #ddd;',
                    `The ${info.what} cannot be read: the browser lost part of it on disk (${record.key}${size}).`
                )
            );
            let advice;
            if (info.travels) {
                advice =
                    'Sync carries this record, so while it is damaged sync (when on) pauses and the gist keeps its copy. ' +
                    'It is not offered for clearing here: deleting it could remove it from the gist for every device.';
            } else if (info.pausesSync) {
                advice =
                    'It never travels with sync, but sync reads it to decide what to send, so sync (when on) pauses ' +
                    'while it is damaged.';
                if (info.unlinkRewrites) {
                    advice +=
                        ' "Unlink gist" in Settings \u2192 Cross-Device Sync rewrites it: the gist on GitHub is left ' +
                        'alone and the next push links it again.';
                }
            } else if (info.clearable) {
                advice = `It never travels with sync. Clearing it loses ${info.loses}`;
            } else {
                advice = "It never travels with sync, so sync goes on without it. It is not Toollennium's to clear.";
            }
            const repairLabel = info.repair === 'registry' ? 'Rebuild from the gist' : "Replace with the gist's copy";
            if (info.stampsRecord) {
                advice +=
                    ' It records when each setting last changed here. It is not replaced from the gist on its own: ' +
                    "the gist's stamps would make newer settings on this device look older and lose the next merge. " +
                    'Repairing the settings map it belongs to puts back both; otherwise changing a setting here ' +
                    'rewrites it.';
            }
            const heldHere = info.repair === 'gist' && info.heldReadable;
            if (info.repair && heldHere) {
                advice +=
                    ' This page still holds a readable copy of it from earlier this session: saving the setting or ' +
                    'feature again rewrites the record, and reloading only after it saves keeps it. Replacing it ' +
                    'from the gist would lose that copy, so it is not offered.';
            } else if (info.repair && info.syncOn) {
                advice += info.settingsMap
                    ? ` "${repairLabel}" reads the gist and puts back this record and the change stamps beside it; nothing is pushed.`
                    : ` "${repairLabel}" reads the gist and puts back only this record; nothing is pushed.`;
            } else if (info.repair && info.sharedSettingsMap) {
                // The account-wide map holds the sync token, so with it unreadable sync cannot reach the gist
                advice +=
                    ' It holds the sync token, so while it is damaged the shared settings cannot be repaired from ' +
                    'the gist. Do not change a setting here: saving would write defaults over it. Reloading may read ' +
                    'it again; otherwise restore a full backup.';
            } else if (info.repair) {
                advice +=
                    " Turning sync on in Settings \u2192 Cross-Device Sync lets Diagnostics fetch the gist's copy of it.";
                if (info.settingsMap) {
                    advice +=
                        ' Until then do not change a setting on this page: saving would write its default settings ' +
                        "over this record, and a later sync could upload them over the gist's copy.";
                }
            }
            row.appendChild(el('div', `${MUTED} margin-top: 2px;`, advice));
            if (info.repair && info.syncOn && !heldHere) {
                const repairBtn = button(repairLabel, () => repairOne(record, repairBtn));
                repairBtn.className += ' toolasha-diagnostics-repair-damaged';
                repairBtn.style.marginTop = '4px';
                row.appendChild(repairBtn);
            }
            if (info.clearable && !info.pausesSync) {
                const clearDamagedBtn = button('Clear damaged record', () => clearOne(record, clearDamagedBtn));
                clearDamagedBtn.className += ' toolasha-diagnostics-clear-damaged';
                clearDamagedBtn.style.marginTop = '4px';
                row.appendChild(clearDamagedBtn);
            }
            damagedEl.appendChild(row);
        }
        if (damagedNote) {
            const note = el('div', `${MUTED} margin-top: 4px;`, damagedNote);
            note.className = 'toolasha-diagnostics-damaged-note';
            damagedEl.appendChild(note);
        }
    };

    const renderErrors = () => {
        if (stopIfDetached()) return;
        if (!errorsEl) return;
        const entries = currentErrors();
        errorsTitle.textContent = entries.length
            ? `Captured errors (${entries.length}, newest first)`
            : 'Captured errors: none this session';
        errorsEl.textContent = '';
        const nowTs = now();
        for (const entry of entries) {
            const row = el('div', 'padding: 6px 8px; border-bottom: 1px solid #2a2a3a; cursor: pointer;');
            row.className = 'toolasha-diagnostics-error';
            row.dataset.kind = entry.kind;
            const head = el('div', 'display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap;');
            const badge = el(
                'span',
                `${MONO} padding: 1px 6px; border-radius: 3px; background: #3a2a5a; color: #d7c4ff;`,
                entry.module || entry.kind
            );
            badge.className = 'toolasha-diagnostics-module';
            head.appendChild(badge);
            head.appendChild(el('span', 'font-size: 11px; color: #888;', timeAgo(entry.ts, nowTs)));
            if (entry.count > 1) {
                const count = el('span', 'font-size: 11px; color: #ffa726;', `×${entry.count}`);
                count.className = 'toolasha-diagnostics-count';
                head.appendChild(count);
            }
            const message = el('div', 'font-size: 12px; color: #ddd; word-break: break-word;', entry.message);
            message.className = 'toolasha-diagnostics-message';
            row.appendChild(head);
            row.appendChild(message);
            if (entry.stack) {
                const stack = el('pre', `${PRE_STYLE} display: none; margin-top: 6px; max-height: 200px;`, entry.stack);
                stack.className = 'toolasha-diagnostics-stack';
                row.appendChild(stack);
                row.addEventListener('click', () => {
                    stack.style.display = stack.style.display === 'none' ? 'block' : 'none';
                });
            }
            errorsEl.appendChild(row);
        }
    };

    /**
     * A titled list of failures, or nothing when the list is empty.
     * @param {string} title - What these are
     * @param {Array} items - The failures
     * @param {Function} [format] - Item → text
     * @returns {HTMLElement|null} The block
     */
    const failureBlock = (title, items, format = failureLine) => {
        if (!items?.length) return null;
        const block = el('div', 'margin-top: 8px;');
        block.appendChild(
            el('div', `font-size: 12px; color: ${BAD_COLOR}; font-weight: 600;`, `${title} (${items.length})`)
        );
        const list = el('ul', 'margin: 4px 0 0 18px; padding: 0; font-size: 12px; color: #ddd;');
        for (const item of items) list.appendChild(el('li', '', format(item)));
        block.appendChild(list);
        return block;
    };

    const renderResults = (results) => {
        if (!resultsEl) return;
        resultsEl.textContent = '';
        if (!results) return;
        const verdict = el(
            'div',
            `font-size: 12px; font-weight: 600; color: ${allClear(results) ? OK_COLOR : BAD_COLOR};`,
            allClear(results) ? '✓ All clear — every check passed' : '✗ Problems found'
        );
        verdict.className = 'toolasha-diagnostics-verdict';
        resultsEl.appendChild(verdict);

        const featureBlock = failureBlock('Features failing their health check', results.features);
        if (featureBlock) resultsEl.appendChild(featureBlock);
        const canaryBlock = failureBlock('Selector canary', results.canary);
        if (canaryBlock) resultsEl.appendChild(canaryBlock);
        const schemaBlock = failureBlock('Schema canary', results.schema);
        if (schemaBlock) resultsEl.appendChild(schemaBlock);

        const audit = results.selectorAudit;
        if (audit) {
            const auditLine = el(
                'div',
                `${MUTED} margin-top: 8px;`,
                `Selector audit: ${audit.checked} selectors checked against ${audit.classes} game classes`
            );
            auditLine.className = 'toolasha-diagnostics-audit';
            resultsEl.appendChild(auditLine);
            const broken = failureBlock('Broken selectors', audit.broken, brokenSelectorLine);
            if (broken) resultsEl.appendChild(broken);
            if (audit.unchecked?.length) {
                resultsEl.appendChild(
                    el(
                        'div',
                        `${MUTED} margin-top: 4px;`,
                        `Unchecked (not class-shaped, verify by hand): ${audit.unchecked.join(', ')}`
                    )
                );
            }
        }
        const checkErrors = failureBlock('Checks that could not run', results.errors, (text) => text);
        if (checkErrors) resultsEl.appendChild(checkErrors);

        if (results.health) {
            const details = document.createElement('details');
            details.style.cssText = 'margin-top: 8px;';
            const summary = el('summary', `${MUTED} cursor: pointer;`, 'Health report');
            details.appendChild(summary);
            const pre = el('pre', `${PRE_STYLE} margin-top: 6px;`, results.health);
            pre.className = 'toolasha-diagnostics-health';
            details.appendChild(pre);
            resultsEl.appendChild(details);
        }
    };

    const runChecks = async () => {
        lastResults = await runAllChecks(checks);
        renderResults(lastResults);
        renderStatus();
        return lastResults;
    };

    const copyReport = async () => {
        const text = buildReport({
            status: status(),
            results: lastResults,
            errors: currentErrors(),
            now: now(),
            enabledFeatureNames: enabledFeatures(),
        });
        const ok = await writeClipboard(text);
        return { ok, text };
    };

    const build = () => {
        if (built) return;
        built = true;

        statusEl = el('div', `${MUTED} ${MONO} padding: 6px 0;`);
        statusEl.className = 'toolasha-diagnostics-status';
        content.appendChild(statusEl);

        const buttons = el('div', 'display: flex; flex-wrap: wrap; gap: 8px; margin: 6px 0 8px;');
        const runBtn = button('Run checks', async () => {
            if (runBtn.disabled) return;
            runBtn.disabled = true;
            runBtn.textContent = 'Running…';
            try {
                await runChecks();
            } finally {
                runBtn.disabled = false;
                runBtn.textContent = 'Run checks';
            }
        });
        runBtn.className += ' toolasha-diagnostics-run';
        const copyBtn = button('Copy report', async () => {
            const { ok } = await copyReport();
            copyBtn.textContent = ok ? 'Copied ✓' : 'Copy failed';
            setTimeout(() => {
                copyBtn.textContent = 'Copy report';
            }, 2000);
        });
        copyBtn.className += ' toolasha-diagnostics-copy';
        const clearBtn = button('Clear errors', () => {
            try {
                errorLog.clear();
            } catch {
                /* nothing to clear */
            }
            renderErrors();
            renderStatus();
        });
        clearBtn.className += ' toolasha-diagnostics-clear';
        const copyReloadBtn = button('Copy reload log', async () => {
            let ok = false;
            try {
                ok = await writeClipboard(reloadLog.formatReloadLog(await reloadLog.readEntries()));
            } catch (error) {
                console.error('[Diagnostics] Could not copy the reload log:', error);
            }
            copyReloadBtn.textContent = ok ? 'Copied ✓' : 'Copy failed';
            setTimeout(() => {
                copyReloadBtn.textContent = 'Copy reload log';
            }, 2000);
        });
        copyReloadBtn.className += ' toolasha-diagnostics-copy-reload-log';
        const clearReloadBtn = button('Clear reload log', async () => {
            let ok = false;
            try {
                ok = await reloadLog.clearLog();
            } catch (error) {
                console.error('[Diagnostics] Could not clear the reload log:', error);
            }
            clearReloadBtn.textContent = ok ? 'Cleared ✓' : 'Clear failed';
            setTimeout(() => {
                clearReloadBtn.textContent = 'Clear reload log';
            }, 2000);
        });
        clearReloadBtn.className += ' toolasha-diagnostics-clear-reload-log';
        buttons.appendChild(runBtn);
        buttons.appendChild(copyBtn);
        buttons.appendChild(clearBtn);
        buttons.appendChild(copyReloadBtn);
        buttons.appendChild(clearReloadBtn);
        content.appendChild(buttons);

        damagedEl = el('div', '');
        damagedEl.className = 'toolasha-diagnostics-damaged-list';
        content.appendChild(damagedEl);

        resultsEl = el('div', 'margin-bottom: 8px;');
        resultsEl.className = 'toolasha-diagnostics-results';
        content.appendChild(resultsEl);

        errorsTitle = el('div', 'font-size: 12px; font-weight: 600; color: #ccc; margin: 8px 0 4px;');
        errorsTitle.className = 'toolasha-diagnostics-errors-title';
        content.appendChild(errorsTitle);
        errorsEl = el('div', 'border: 1px solid #2a2a3a; border-radius: 4px; max-height: 360px; overflow: auto;');
        errorsEl.className = 'toolasha-diagnostics-errors';
        content.appendChild(errorsEl);

        renderStatus();
        renderErrors();
        renderDamaged();
        try {
            unsubscribeDamaged = damaged.subscribe(() => renderDamaged());
        } catch {
            unsubscribeDamaged = null;
        }
        try {
            unsubscribe = errorLog.subscribe(() => {
                renderErrors();
                renderStatus();
            });
        } catch {
            unsubscribe = null;
        }
    };

    const open = () => {
        group.classList.remove('collapsed');
        build();
    };

    header.addEventListener('click', () => {
        if (group.classList.contains('collapsed')) open();
        else group.classList.add('collapsed');
    });

    const destroy = () => {
        if (unsubscribe) unsubscribe();
        unsubscribe = null;
        if (unsubscribeDamaged) unsubscribeDamaged();
        unsubscribeDamaged = null;
    };

    return { element: group, open, runChecks, copyReport, destroy };
}

export default createDiagnosticsSection;
