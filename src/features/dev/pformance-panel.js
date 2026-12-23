/**
 * PFormance Panel
 * Floating panel displaying CPU performance metrics for Toolasha features
 * and DOM observer handlers.
 */

import config from '../../core/config.js';
import { createTimerRegistry, getTimerRegistryCensus } from '../../utils/timer-registry.js';
import { getCleanupRegistryCensus } from '../../utils/cleanup-registry.js';
import domObserver from '../../core/dom-observer.js';
import { registerFloatingPanel, unregisterFloatingPanel, bringPanelToFront } from '../../utils/panel-z-index.js';
import { formatReport, reportData, gapsBetween, initTimeline, initSummary } from '../../utils/performance-report.js';
import { downloadFile } from '../../utils/csv-export.js';
import {
    performanceMonitor,
    errorLog,
    syncDiagnostics,
    storageModule,
    featureRegistry,
    webSocketHook,
    scriptBuildLabel,
    dataManager as bridgedDataManager,
} from '../../utils/bundle-bridge.js';
import { getGmTrafficSnapshot, getGmTrafficSummary } from '../../utils/gm-traffic.js';
import { createTabCensus, buildTabSummary } from '../../utils/tab-census.js';
import { makeResizable } from '../../utils/floating-panel.js';
import { saveGeometry, restoreGeometry, clearSize } from '../../utils/panel-geometry.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';

/**
 * Setting key for the attribution extras (stall attribution, leak canary, heap
 * trend). Off unless the key is explicitly true: this is a diagnostic overlay
 * on a diagnostic panel, and with it off the panel renders exactly what it
 * rendered before it existed.
 */
const ATTRIBUTION_SETTING = 'pformanceAttribution';

/** Key of the panel's saved size in the shared panel-geometry record */
const PANEL_GEOMETRY_KEY = 'pformance-panel';

/**
 * The script's recent errors for the export, or why there are none to give.
 * @returns {{entries: Array<Object>|null, reason: string|null}} Never throws
 */
function collectErrors() {
    try {
        const log = errorLog();
        if (!log || typeof log.getEntries !== 'function') {
            return { entries: null, reason: 'the error log is not available in this context' };
        }
        if (typeof log.isInstalled === 'function' && !log.isInstalled()) {
            return { entries: null, reason: 'the error log is not installed' };
        }
        return { entries: log.getEntries() || [], reason: null };
    } catch (error) {
        return { entries: null, reason: `the error log could not be read (${error?.message || error})` };
    }
}

/**
 * The sync summary for the export, or why there is none to give.
 * @returns {Promise<Object>} Never throws
 */
async function collectSync() {
    try {
        const read = syncDiagnostics();
        if (typeof read !== 'function') return { available: false, reason: 'sync diagnostics are not available' };
        return await read();
    } catch (error) {
        return { available: false, reason: `sync diagnostics could not be read (${error?.message || error})` };
    }
}

/**
 * Storage health for the export: keys that failed to read this session, and the browser's own view of usage,
 * quota and persistence. Each browser call is guarded on its own, since Firefox and Chrome differ.
 * @returns {Promise<Object>} Never throws
 */
async function collectStorageHealth() {
    const out = { readFailures: null, usage: null, quota: null, persisted: null, notes: [] };
    try {
        const diagnostics = storageModule()?.diagnostics?.();
        if (diagnostics) out.readFailures = diagnostics.readFailures || [];
        else out.notes.push('the storage module is not available');
    } catch (error) {
        out.notes.push(`storage diagnostics could not be read (${error?.message || error})`);
    }
    try {
        if (typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function') {
            const estimate = await navigator.storage.estimate();
            out.usage = Number.isFinite(estimate?.usage) ? estimate.usage : null;
            out.quota = Number.isFinite(estimate?.quota) ? estimate.quota : null;
        } else {
            out.notes.push('navigator.storage.estimate is not available');
        }
    } catch (error) {
        out.notes.push(`storage.estimate failed (${error?.name || 'error'})`);
    }
    try {
        if (typeof navigator !== 'undefined' && typeof navigator.storage?.persisted === 'function') {
            out.persisted = await navigator.storage.persisted();
        } else {
            out.notes.push('navigator.storage.persisted is not available');
        }
    } catch (error) {
        out.notes.push(`storage.persisted failed (${error?.name || 'error'})`);
    }
    return out;
}

/**
 * Page context for the export: messages per type, DOM size, which features are on, and other userscripts present.
 * @returns {Object} Never throws; each part says why it is missing
 */
function collectPage() {
    const out = { wsTypes: null, domNodes: null, features: null, otherScripts: [] };
    try {
        const counts = webSocketHook()?.getTypeCounts?.();
        if (Array.isArray(counts)) out.wsTypes = counts;
    } catch {
        // Left null: the report says the counter is not available
    }
    try {
        out.domNodes = document.getElementsByTagName('*').length;
    } catch {
        // Left null
    }
    try {
        const registry = featureRegistry();
        if (registry?.getAllFeatures && registry?.evaluateGate) {
            const all = registry.getAllFeatures();
            const enabled = [];
            for (const feature of all) {
                try {
                    if (registry.evaluateGate(feature)) enabled.push(feature.key);
                } catch {
                    // A gate that throws counts as off, as the registry itself treats it
                }
            }
            out.features = { total: all.length, enabled: enabled.length, enabledKeys: enabled };
        }
    } catch {
        // Left null
    }
    out.otherScripts = detectOtherScripts();
    return out;
}

/**
 * Other userscripts whose presence this page can tell, by the global each publishes. Presence only.
 * The companion script's global is assembled from parts so its name never appears in this source.
 * @returns {string[]} Labels
 */
function detectOtherScripts() {
    const found = [];
    const globals = [[['__', 'flip', 'Finder', 'DevLoader'].join(''), 'companion script (dev loader)']];
    for (const [name, label] of globals) {
        try {
            const root = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
            if (root[name] !== undefined || window[name] !== undefined) found.push(label);
        } catch {
            // A cross-origin or sandboxed global read is not a reason to fail the export
        }
    }
    return found;
}

function getPerformanceMonitor() {
    return performanceMonitor();
}

/**
 * Turn measuring on or off, if there is anything to turn.
 *
 * The monitor hangs off the global the script publishes, which is not there in
 * every context this panel can be opened from — and an assignment through
 * nothing takes the open or the close with it.
 *
 * @param {boolean} enabled - Whether to measure
 */
function setMonitorEnabled(enabled) {
    const monitor = getPerformanceMonitor();
    if (!monitor) return;
    monitor.enabled = enabled;
    // Per-handler DOM timing is a per-open choice: closing the panel (or opening a fresh one) starts it off
    monitor.domHandlerTiming = false;
    // The stall ledger follows the rolling stats: what a player feels as a
    // hitch is recorded, attributed, and printed with the trace
    if (enabled) monitor.startStallWatch?.();
    else monitor.stopStallWatch?.();
}

/**
 * Whether the attribution extras are switched on.
 *
 * Defaults to off and stays off when there is no config at all — the panel is
 * openable from a popped-out window whose module graph has no settings in it.
 * @returns {boolean} True only if the setting is explicitly on
 */
function readAttributionSetting() {
    try {
        return config?.getSettingValue?.(ATTRIBUTION_SETTING, false) === true;
    } catch {
        return false;
    }
}

/**
 * The one-word verdict for a stall row, with the percentage that produced it.
 *
 * "not ours" means no measured Toolasha span was running during the block. It
 * does not name a culprit: the game, another extension, GC and our own
 * un-instrumented code are indistinguishable here, and no browser API
 * separates them.
 * @param {Object} pm - The performance monitor, which scores the stall
 * @param {Object} stall - A stall from `getStalls()`
 * @returns {string} e.g. `not ours 0%`, `partly ours 43%`, `ours 96%`
 */
function coverageTag(pm, stall) {
    const scored = pm.stallCoverage?.(stall);
    if (!scored) return 'coverage unknown';
    const label = scored.verdict === 'ours' ? 'ours' : scored.verdict === 'partly-ours' ? 'partly ours' : 'not ours';
    return `${label} ${Math.round(scored.coverage * 100)}%`;
}

/**
 * Persist the toggle, where there is somewhere to persist it.
 * @param {boolean} enabled - The new state
 */
function writeAttributionSetting(enabled) {
    try {
        config?.setSettingValue?.(ATTRIBUTION_SETTING, enabled);
    } catch {
        // A diagnostic toggle that cannot be saved still works this session
    }
}

/**
 * Bytes as a short human figure.
 * @param {number} bytes - A byte (or UTF-16 unit) count
 * @returns {string} e.g. `812 B`, `41.3 KB`, `12.40 MB`
 */
function formatBytes(bytes) {
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1048576).toFixed(2)} MB`;
}

/**
 * Milliseconds as `3d 4h`, `2h 5m` or `45s`.
 * @param {number} ms - Duration
 * @returns {string} Short duration
 */
function formatSpan(ms) {
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ${minutes % 60}m`;
    return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

const COLORS = {
    background: 'rgba(5, 5, 15, 0.95)',
    headerBg: 'rgba(15, 5, 35, 0.7)',
    border: 'rgba(0, 255, 234, 0.4)',
    borderDim: 'rgba(0, 255, 234, 0.2)',
    text: '#e0f7ff',
    textDim: 'rgba(224, 247, 255, 0.6)',
    accent: '#00ffe7',
    danger: '#ff0055',
    warning: '#ffaa00',
    success: '#00ff99',
};

/**
 * Title of the section for metrics measured across yields.
 *
 * A constant because the section machinery below picks its columns and its
 * percentage cell by title, and a table headed "CPU %" over elapsed numbers is
 * the exact bug this section exists to end.
 */
/** One by-key traffic row: calls and bytes */
const keyLine = (row) => `  ${row.name}: ${row.calls}x, ${formatBytes(row.bytes)}`;
/** One by-host traffic row, with failures */
const hostLine = (row) => keyLine(row) + (row.errors ? `, ${row.errors} failed` : '');

const ELAPSED_SECTION = 'Elapsed (yields, not CPU)';

/** Title of the trigger-to-draw latency section */
const PANEL_DELAYS_SECTION = 'Panel delays';

/** A panel that took this long to appear is shown in the warning color */
const PANEL_DELAY_WARN_MS = 1000;

class PFormancePanel {
    constructor() {
        this.panel = null;
        this.timerRegistry = createTimerRegistry();
        this.updateIntervalId = null;
        this.isDragging = false;
        this.isCollapsed = false;
        this.featureSectionCollapsed = false;
        this.domSectionCollapsed = false;
        this.activitySectionCollapsed = false;
        this.overlayRowSectionCollapsed = false;
        this.elapsedSectionCollapsed = false;
        this.stallSectionCollapsed = false;
        this.panelDelaySectionCollapsed = false;
        this.startupCollapsed = false;
        this.attributionSectionCollapsed = false;
        this.leakSectionCollapsed = false;
        this.trafficSectionCollapsed = false;
        this.tabsSectionCollapsed = false;
        // Created on the first sample and dropped when the panel closes, so
        // nothing the canary retains outlives the panel
        this.leakCanary = null;
        this.heapTrend = null;
        // Read once per open, in show(); a mocked or absent config must not
        // take the panel with it
        this.attributionEnabled = false;
        // Joined through joinTabCensus() (settings-ui, always on) and again from
        // initialize()/show(), independent of the extras, so this
        // tab answers another tab's poll. Polling itself is only while the panel
        // is open with the extras on (_syncPolling).
        this.tabCensus = null;
    }

    initialize() {
        this.attributionEnabled = readAttributionSetting();
        this._joinTabCensus();
        // The panel itself is still created on demand by show(); all that
        // starts here is the palette entry that calls it
        registerCommand({
            name: 'Performance',
            hint: "What the script's own timers say",
            run: () => this.toggle(),
        });
    }

    show() {
        if (this.isVisible()) {
            bringPanelToFront(this.panel);
            return;
        }
        setMonitorEnabled(true);
        // initialize() runs from the command palette; with that feature off the panel is still opened
        // from Settings, so joining here keeps the census from depending on it
        this._joinTabCensus();
        this.attributionEnabled = readAttributionSetting();
        this._createPanel();
        this._startUpdating();
        this._syncPolling();
    }

    /** @returns {boolean} Whether the panel is on screen right now */
    isVisible() {
        return Boolean(this.panel && document.body.contains(this.panel));
    }

    /** Close it */
    hide() {
        this._removePanel();
    }

    /**
     * Open if closed, close if open.
     *
     * The button in settings is one button, and a button that only ever opens
     * leaves the panel with no way back except its own ✕ — which is the half of
     * the pair a phone loses first.
     */
    toggle() {
        if (this.isVisible()) this.hide();
        else this.show();
    }

    disable() {
        unregisterCommand('Performance');
        this._removePanel();
        this.leaveTabCensus();
    }

    /**
     * Join the tab census so this tab answers other tabs' polls. Idempotent, one message
     * listener and no timer. Called from settings-ui's initialize(), which always runs, so a
     * tab with the command palette off that never opened this panel still lists.
     */
    joinTabCensus() {
        this._joinTabCensus();
    }

    /** Leave the census and stop answering polls. Safe when never joined. */
    leaveTabCensus() {
        this.tabCensus?.stop();
        this.tabCensus = null;
    }

    _createPanel() {
        this.panel = document.createElement('div');
        this.panel.id = 'toolasha-pformance-panel';
        Object.assign(this.panel.style, {
            position: 'fixed',
            top: '80px',
            right: '80px',
            zIndex: String(config.Z_FLOATING_PANEL),
            // Clamped so the first open on a phone is not wider than the screen
            width: 'min(380px, 92vw)',
            background: COLORS.background,
            border: `1px solid ${COLORS.border}`,
            borderRadius: '8px',
            boxShadow: '0 8px 32px rgba(0, 0, 0, 0.6)',
            backdropFilter: 'blur(12px)',
            color: COLORS.text,
            fontSize: '13px',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
        });

        this.panel.appendChild(this._createHeader());

        this.contentEl = document.createElement('div');
        this.contentEl.style.padding = '10px';
        this.contentEl.style.overflow = 'auto';
        this.contentEl.style.maxHeight = '500px';
        this.panel.appendChild(this.contentEl);

        this._makeDraggable();

        document.body.appendChild(this.panel);
        registerFloatingPanel(this.panel);

        // The 380px width and the 500px content height are the defaults, not
        // caps: a dragged or restored size lifts the height cap and the content
        // scrolls inside. The grip is on the panel, outside the content that
        // every tick rewrites. Size only: the panel places itself.
        const panel = this.panel;
        this.detachResize = makeResizable(panel, {
            minWidth: 280,
            minHeight: 140,
            // Before the first drag measures the panel, or the 500px content cap holds the content short of it
            onStart: () => {
                if (!this.contentEl) return;
                this.contentEl.style.maxHeight = 'none';
                this.contentEl.style.flex = '1 1 auto';
                this.contentEl.style.minHeight = '0';
            },
            onResize: (size) => {
                if (this.isCollapsed) return;
                this._pinnedHeight = `${size.height}px`;
                this._applyPinned();
                saveGeometry(PANEL_GEOMETRY_KEY, size);
            },
            onReset: () => this._resetSize(),
        });
        (async () => {
            try {
                await restoreGeometry(panel, PANEL_GEOMETRY_KEY, { width: 280, height: 140 }, { position: false });
                if (this.panel !== panel || !panel.style.height) return;
                this._pinnedHeight = panel.style.height;
                this._applyPinned();
            } catch (error) {
                console.error('[PFormance] Restoring the remembered size failed:', error);
            }
        })();
        this._updateContent();
    }

    _createHeader() {
        const header = document.createElement('div');
        header.className = 'pformance-header';
        Object.assign(header.style, {
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            cursor: 'move',
            padding: '8px 12px',
            background: COLORS.headerBg,
            borderBottom: `1px solid ${COLORS.border}`,
            userSelect: 'none',
        });
        this.headerEl = header;

        const title = document.createElement('span');
        title.textContent = 'Performance';
        title.style.fontWeight = 'bold';
        title.style.color = COLORS.accent;

        const buttons = document.createElement('div');
        buttons.style.display = 'flex';
        buttons.style.gap = '4px';

        const collapseBtn = this._headerButton(this.isCollapsed ? '▶' : '▼', () => {
            this.isCollapsed = !this.isCollapsed;
            collapseBtn.textContent = this.isCollapsed ? '▶' : '▼';
            this.contentEl.style.display = this.isCollapsed ? 'none' : '';
            this._applyPinned();
        });

        const copyBtn = this._headerButton('⧉', () => this._exportReport('clipboard'));
        copyBtn.title =
            'Copy the performance report (startup trace, stalls, timers, and the leak, traffic and tab extras) — paste it to somebody who can read it';

        const saveBtn = this._headerButton('⭳', () => this._exportReport('file'));
        saveBtn.title = 'Save the performance report as files (text and JSON)';

        const closeBtn = this._headerButton('✕', () => this.hide());
        closeBtn.title = 'Close';

        // The one affordance the extras add while they are off. Everything it
        // switches on is drawn below; with it off the content is unchanged.
        const attributionBtn = this._headerButton('◎', () => {
            this.attributionEnabled = !this.attributionEnabled;
            writeAttributionSetting(this.attributionEnabled);
            this._syncPolling();
            this._paintAttributionButton(attributionBtn);
            this._updateContent();
        });
        this.attributionButton = attributionBtn;
        this._paintAttributionButton(attributionBtn);

        // Per-handler DOM rows cost something to measure, so they are off until asked for (this open only)
        const domTimingBtn = this._headerButton('⏱', () => {
            const monitor = getPerformanceMonitor();
            if (!monitor) return;
            monitor.domHandlerTiming = !monitor.domHandlerTiming;
            this._paintDomTimingButton(domTimingBtn);
            this._updateContent();
        });
        this.domTimingButton = domTimingBtn;
        this._paintDomTimingButton(domTimingBtn);

        this.copyButton = copyBtn;
        buttons.appendChild(domTimingBtn);
        buttons.appendChild(attributionBtn);
        buttons.appendChild(copyBtn);
        buttons.appendChild(saveBtn);
        buttons.appendChild(collapseBtn);
        buttons.appendChild(closeBtn);

        header.appendChild(title);
        header.appendChild(buttons);
        return header;
    }

    /**
     * Color and label the extras toggle for its current state.
     * @param {HTMLElement} button - The header button
     * @private
     */
    _paintAttributionButton(button) {
        button.style.color = this.attributionEnabled ? COLORS.accent : COLORS.textDim;
        button.title = this.attributionEnabled
            ? 'Attribution extras on — unattributed stall time, registry leak canary, heap trend, ' +
              'Tampermonkey traffic, all-tabs list'
            : 'Show attribution extras (off by default)';
    }

    /**
     * Color and label the per-handler DOM timing toggle for its current state.
     * @param {HTMLElement} button - The header button
     * @private
     */
    _paintDomTimingButton(button) {
        const on = Boolean(getPerformanceMonitor()?.domHandlerTiming);
        button.style.color = on ? COLORS.accent : COLORS.textDim;
        button.title = on
            ? 'Per-handler DOM timing on — one row per observer handler (measuring them adds cost). Click to turn off'
            : 'Time each DOM observer handler separately (off: one "(all handlers)" row; measuring them adds cost)';
    }

    _headerButton(text, onClick) {
        const btn = document.createElement('button');
        btn.textContent = text;
        Object.assign(btn.style, {
            background: 'none',
            border: 'none',
            color: COLORS.text,
            cursor: 'pointer',
            fontSize: '14px',
            padding: '2px 6px',
            borderRadius: '3px',
        });
        btn.addEventListener('mouseover', () => {
            btn.style.background = 'rgba(0, 255, 234, 0.15)';
        });
        btn.addEventListener('mouseout', () => {
            btn.style.background = 'none';
        });
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            onClick();
        });
        return btn;
    }

    _makeDraggable() {
        let offsetX = 0;
        let offsetY = 0;

        const onPointerMove = (e) => {
            if (!this.isDragging) return;
            this.panel.style.left = `${e.clientX - offsetX}px`;
            this.panel.style.right = 'auto';
            this.panel.style.top = `${e.clientY - offsetY}px`;
        };

        const onPointerUp = () => {
            this.isDragging = false;
            document.removeEventListener('pointermove', onPointerMove);
            document.removeEventListener('pointerup', onPointerUp);
            document.removeEventListener('pointercancel', onPointerUp);
        };

        // Pointer events so a finger can drag it too; touch-action stops the
        // browser turning the drag into a scroll
        this.headerEl.style.touchAction = 'none';
        this.headerEl.addEventListener('pointerdown', (e) => {
            bringPanelToFront(this.panel);
            this.isDragging = true;
            const rect = this.panel.getBoundingClientRect();
            offsetX = e.clientX - rect.left;
            offsetY = e.clientY - rect.top;
            document.addEventListener('pointermove', onPointerMove);
            document.addEventListener('pointerup', onPointerUp);
            document.addEventListener('pointercancel', onPointerUp);
        });
    }

    /**
     * Keep the inline height in line with a pinned size and the collapsed state:
     * a pinned height must not hold a collapsed panel open.
     */
    _applyPinned() {
        if (!this.panel || !this.contentEl) return;
        const grip = this.panel.querySelector('.toolasha-resize-grip');
        if (grip) grip.style.display = this.isCollapsed ? 'none' : '';
        if (!this._pinnedHeight) return;
        this.panel.style.height = this.isCollapsed ? 'auto' : this._pinnedHeight;
        this.contentEl.style.maxHeight = 'none';
        this.contentEl.style.flex = '1 1 auto';
        this.contentEl.style.minHeight = '0';
    }

    /** Back to the opening size; only the width and height leave the stored record. */
    async _resetSize() {
        if (!this.panel || !this.contentEl) return;
        this._pinnedHeight = null;
        this.panel.style.width = 'min(380px, 92vw)';
        this.panel.style.height = '';
        this.contentEl.style.maxHeight = '500px';
        this.contentEl.style.flex = '';
        this.contentEl.style.minHeight = '';
        try {
            await clearSize(PANEL_GEOMETRY_KEY);
        } catch (error) {
            console.error('[PFormance] Resetting the panel size failed:', error);
        }
    }

    _startUpdating() {
        if (this.updateIntervalId) return;
        this.updateIntervalId = setInterval(() => this._updateContent(), 1000);
        // Without this, the row named itself after `_startUpdating` — the
        // creator, captured by `timerCallSite` because measuring is already on
        // when the panel opens — not `_updateContent`, which is what the tick
        // actually costs.
        this.timerRegistry.registerInterval(this.updateIntervalId, 'pformancePanel.updateContent');
    }

    _stopUpdating() {
        if (this.updateIntervalId) {
            // Through the registry, so its count (which the leak canary shows) drops with the interval
            this.timerRegistry.clearAll();
            this.updateIntervalId = null;
        }
    }

    _removePanel() {
        this._stopUpdating();
        this.tabCensus?.stopPolling();
        setMonitorEnabled(false);
        // The canary's history is bounded, but it is still the panel's, and a
        // closed panel holds nothing
        this.leakCanary?.reset();
        this.leakCanary = null;
        this.heapTrend?.reset();
        this.heapTrend = null;
        this._churnSample = null;
        this.expandedRows = new Set();
        this._seenSections = new Set();
        this.detachResize?.();
        this.detachResize = null;
        this._pinnedHeight = null;
        // A reopened panel is built expanded, so it must not still count as collapsed
        this.isCollapsed = false;
        if (this.panel) {
            unregisterFloatingPanel(this.panel);
            this.panel.remove();
            this.panel = null;
            this.contentEl = null;
            this.headerEl = null;
        }
    }

    _updateContent() {
        if (!this.contentEl) return;
        const pm = getPerformanceMonitor();
        if (!pm) return;
        const allStats = pm.getAllStats();
        const snapshots = pm.getSnapshots();

        const initEntries = [];
        const domEntries = [];

        for (const [name, snap] of snapshots) {
            if (name.startsWith('init:') || name.startsWith('bg:')) {
                const background = name.startsWith('bg:');
                initEntries.push({
                    name: (background ? '⤵ ' : '') + name.slice(background ? 3 : 5),
                    totalMs: snap.duration,
                    startedAt: snap.startedAt ?? 0,
                    background,
                    parts: pm.getSpans(name),
                });
            }
        }

        // Everything else the rolling stats hold — traced timers, ws dispatch,
        // event fan-outs, the networth recalc — is the attribution the stall
        // ledger draws from, and worth seeing live for the same reason
        const activityEntries = [];
        const overlayRowEntries = [];
        // Elapsed metrics get their own section rather than a CPU % cell they
        // cannot honestly fill. Mixed into the tables above they would also sort
        // to the top of them, which is how a half-second of waiting spent days
        // reading as the worst CPU line in the panel.
        const elapsedEntries = [];
        for (const [name, stats] of allStats) {
            if (stats.kind === 'elapsed') {
                elapsedEntries.push({ name, ...stats });
            } else if (name.startsWith('dom:')) {
                domEntries.push({ name: name.slice(4), ...stats });
            } else if (name.startsWith('overlayRow:')) {
                overlayRowEntries.push({ name: name.slice(11), ...stats });
            } else if (!name.startsWith('init:') && !name.startsWith('bg:')) {
                activityEntries.push({ name, ...stats });
            }
        }

        const panelDelayEntries = (pm.getPanelDelays?.() || []).map((row) => ({ ...row }));

        const stallEntries = (pm.getStalls?.() || [])
            .slice(-12)
            .reverse()
            .map((stall) => ({
                stallMs: stall.duration,
                estimated: Boolean(stall.estimated),
                at: stall.sinceBoot,
                who:
                    (stall.suspects?.length
                        ? stall.suspects.map((suspect) => `${suspect.name} ${suspect.ms}ms`).join(', ')
                        : stall.recentEvents?.length
                          ? `after ${stall.recentEvents.join(', ')} (likely the game)` +
                            // Async work of ours still running then is named too: it may be the cause
                            (stall.inFlight?.length ? `; ${stall.inFlight.join(', ')} pending (async)` : '')
                          : stall.inFlight?.length
                            ? `${stall.inFlight.join(', ')} pending (async, not proven)`
                            : 'nothing instrumented') +
                    // The partial-overlap rule made visible per row rather than
                    // rounded away into one of the two buckets
                    (this.attributionEnabled ? ` [${coverageTag(pm, stall)}]` : ''),
            }));

        initEntries.sort((a, b) => b.totalMs - a.totalMs);
        elapsedEntries.sort((a, b) => b.wallPercent - a.wallPercent);
        domEntries.sort((a, b) => b.cpuPercent - a.cpuPercent);
        activityEntries.sort((a, b) => b.cpuPercent - a.cpuPercent);
        overlayRowEntries.sort((a, b) => b.cpuPercent - a.cpuPercent);

        // Built off-screen and swapped in one step, so the scroller is never
        // empty (an empty scroller clamps scrollTop to 0) and the reader keeps their place
        const scrollTop = this.contentEl.scrollTop;
        const target = this.contentEl;
        const frag = document.createDocumentFragment();
        this.contentEl = frag;
        try {
            this._buildContent(pm, snapshots, {
                initEntries,
                domEntries,
                activityEntries,
                elapsedEntries,
                overlayRowEntries,
                panelDelayEntries,
                stallEntries,
            });
        } finally {
            this.contentEl = target;
        }
        target.replaceChildren(frag);
        target.scrollTop = scrollTop;
    }

    /**
     * Draw every section into `this.contentEl`.
     * @private
     */
    _buildContent(
        pm,
        snapshots,
        { initEntries, domEntries, activityEntries, elapsedEntries, overlayRowEntries, panelDelayEntries, stallEntries }
    ) {
        this.contentEl.appendChild(this._createStartupSection(pm, snapshots));
        this.contentEl.appendChild(
            this._createSection('Feature Init', initEntries, this.featureSectionCollapsed, (v) => {
                this.featureSectionCollapsed = v;
            })
        );
        this.contentEl.appendChild(
            this._createSection('DOM Observers', domEntries, this.domSectionCollapsed, (v) => {
                this.domSectionCollapsed = v;
            })
        );
        this.contentEl.appendChild(
            this._createSection('Timers & Events', activityEntries, this.activitySectionCollapsed, (v) => {
                this.activitySectionCollapsed = v;
            })
        );
        // Only once something has reported one: a session with no yielding
        // measurement has no section to show
        if (this._seen(ELAPSED_SECTION, elapsedEntries.length)) {
            this.contentEl.appendChild(
                this._createSection(ELAPSED_SECTION, elapsedEntries, this.elapsedSectionCollapsed, (v) => {
                    this.elapsedSectionCollapsed = v;
                })
            );
        }
        const churn = this._createTimerChurnLine(pm);
        if (churn) this.contentEl.appendChild(churn);
        // Only once the overlay has reported a row — a session with the
        // overlay off has no section to show
        if (this._seen('Overlay Rows', overlayRowEntries.length)) {
            this.contentEl.appendChild(
                this._createSection('Overlay Rows', overlayRowEntries, this.overlayRowSectionCollapsed, (v) => {
                    this.overlayRowSectionCollapsed = v;
                })
            );
        }
        // Only once something has drawn: a session that has opened no
        // instrumented panel has nothing to show
        if (this._seen(PANEL_DELAYS_SECTION, panelDelayEntries.length)) {
            this.contentEl.appendChild(
                this._createSection(PANEL_DELAYS_SECTION, panelDelayEntries, this.panelDelaySectionCollapsed, (v) => {
                    this.panelDelaySectionCollapsed = v;
                })
            );
        }
        this.contentEl.appendChild(
            this._createSection('Main-thread Stalls', stallEntries, this.stallSectionCollapsed, (v) => {
                this.stallSectionCollapsed = v;
            })
        );
        if (this.attributionEnabled) {
            const unattributed = this._createUnattributedLine(pm);
            if (unattributed) this.contentEl.appendChild(unattributed);
            this.contentEl.appendChild(this._createLeakSection(pm));
            const heap = this._createHeapLine(pm);
            if (heap) this.contentEl.appendChild(heap);
            this.contentEl.appendChild(this._createTrafficSection());
            this.contentEl.appendChild(this._createTabsSection());
        }
    }

    /**
     * Whether a conditional section is drawn. Once it has had data it stays,
     * showing "No data" when empty, so its appearing and vanishing does not
     * shove everything below it up and down between ticks.
     * @param {string} name - Section title
     * @param {number} count - Entries it has now
     * @returns {boolean} True to draw it
     * @private
     */
    _seen(name, count) {
        if (!this._seenSections) this._seenSections = new Set();
        if (count) this._seenSections.add(name);
        return this._seenSections.has(name);
    }

    /**
     * Join the census channel so this tab answers polls. Runs at init whatever
     * the extras say: it costs one message listener and no timer.
     * @private
     */
    _joinTabCensus() {
        if (this.tabCensus) return;
        this.tabCensus = createTabCensus({
            getSummary: () =>
                buildTabSummary({
                    dataManager: bridgedDataManager(),
                    monitor: getPerformanceMonitor(),
                    getTraffic: getGmTrafficSummary,
                    heapBytes: () =>
                        getPerformanceMonitor()?.heapMemorySupported?.() ? performance.memory.usedJSHeapSize : null,
                }),
        });
        this.tabCensus.start();
    }

    /**
     * Poll the other tabs only while the panel is open with the extras on.
     * Idempotent.
     * @private
     */
    _syncPolling() {
        if (!this.tabCensus) return;
        if (this.panel && this.attributionEnabled) this.tabCensus.startPolling();
        else this.tabCensus.stopPolling();
    }

    /**
     * A collapsible block of plain text lines, headed like the tables.
     * @param {string} title - Header text
     * @param {string[]} lines - One row each
     * @param {string} collapsedKey - Name of the boolean on `this` that remembers collapse
     * @returns {HTMLElement} The block
     * @private
     */
    _createTextSection(title, lines, collapsedKey) {
        const collapsed = Boolean(this[collapsedKey]);
        const section = document.createElement('div');
        section.style.marginBottom = '8px';

        const header = document.createElement('div');
        Object.assign(header.style, {
            cursor: 'pointer',
            padding: '4px 6px',
            background: COLORS.headerBg,
            borderRadius: '4px',
            marginBottom: collapsed ? '0' : '4px',
            userSelect: 'none',
            fontWeight: 'bold',
            fontSize: '12px',
            color: COLORS.accent,
        });
        header.textContent = `${collapsed ? '▶' : '▼'} ${title}`;
        header.addEventListener('click', () => {
            this[collapsedKey] = !collapsed;
            this._updateContent();
        });
        section.appendChild(header);
        if (collapsed) return section;

        for (const line of lines) {
            const item = typeof line === 'string' ? { text: line } : line;
            const row = document.createElement('div');
            row.textContent = item.text;
            Object.assign(row.style, { padding: '1px 6px', fontSize: '11px', whiteSpace: 'normal' });
            section.appendChild(row);
            if (!item.detail) continue;

            if (!this.expandedRows) this.expandedRows = new Set();
            const open = this.expandedRows.has(item.rowKey);
            const arrow = document.createElement('span');
            arrow.textContent = open ? '▼' : '▶';
            arrow.dataset.rowToggle = item.rowKey;
            Object.assign(arrow.style, { cursor: 'pointer', userSelect: 'none' });
            arrow.addEventListener('click', () => {
                if (this.expandedRows.has(item.rowKey)) this.expandedRows.delete(item.rowKey);
                else this.expandedRows.add(item.rowKey);
                this._updateContent();
            });
            row.textContent = item.text;
            row.prepend(arrow, ' ');
            if (!open) continue;
            for (const detailText of item.detail) {
                const detailRow = document.createElement('div');
                detailRow.textContent = detailText;
                Object.assign(detailRow.style, {
                    padding: '1px 6px 1px 18px',
                    fontSize: '11px',
                    whiteSpace: 'normal',
                    color: COLORS.textDim,
                });
                section.appendChild(detailRow);
            }
        }
        return section;
    }

    /**
     * What this tab has sent into, and pulled out of, the userscript manager.
     *
     * Counted at Toolasha's own call sites (`gm-traffic.js`). It bounds what the
     * manager's process was asked to hold; it cannot see what that process
     * actually retains, which no page script can.
     * @returns {HTMLElement} The section
     * @private
     */
    _createTrafficSection() {
        const snap = getGmTrafficSnapshot();
        const hourly = snap.perHour;
        const lines = [
            `Writes: ${snap.totals.writeCalls} calls, ${formatBytes(snap.totals.writeBytes)} — ` +
                `${hourly.writeCalls}/h, ${formatBytes(hourly.writeBytes)}/h` +
                (snap.writeErrors ? ` — ${snap.writeErrors} threw` : '') +
                (snap.unsizedWrites ? ` — ${snap.unsizedWrites} unsized` : '') +
                (snap.totals.deleteCalls ? ` — ${snap.totals.deleteCalls} deletes` : ''),
            ...snap.writesByKey.slice(0, 5).map(keyLine),
            `Reads: ${snap.totals.readCalls} calls, ${formatBytes(snap.totals.readBytes)} returned — ` +
                `${hourly.readCalls}/h`,
            ...snap.readsByKey.slice(0, 3).map(keyLine),
            `Requests: ${snap.totals.requestCalls} calls, ${formatBytes(snap.totals.requestBytes)} sent, ` +
                `${formatBytes(snap.totals.responseBytes)} received — ${hourly.requestCalls}/h, ` +
                `${formatBytes(hourly.requestBytes)}/h sent`,
            ...snap.requestsByHost.map((row) => hostLine(row)),
            `Page fetches (bypass Tampermonkey): ${snap.totals.pageRequestCalls} calls, ` +
                `${formatBytes(snap.totals.pageRequestBytes)} sent, ${formatBytes(snap.totals.pageResponseBytes)} ` +
                `received — ${hourly.pageRequestCalls}/h`,
            ...snap.pageRequestsByHost.map((row) => hostLine(row)),
            `Since this page loaded (${formatSpan(snap.uptimeMs)}); /h extrapolates the last ` +
                `${formatSpan(snap.rateWindowMs)}. Counts Toollennium's own calls only.`,
        ];
        return this._createTextSection('Tampermonkey traffic', lines, 'trafficSectionCollapsed');
    }

    /**
     * This tab, then every tab that answered either of the last two polls.
     * @returns {HTMLElement} The section
     * @private
     */
    _createTabsSection() {
        const census = this.tabCensus;
        if (!census) return this._createTextSection('All tabs', ['Not listening.'], 'tabsSectionCollapsed');
        if (!census.supported) {
            return this._createTextSection(
                'All tabs',
                ['This browser has no BroadcastChannel, so other tabs cannot be heard.'],
                'tabsSectionCollapsed'
            );
        }
        const lines = census.getTabs().map(({ self, tabId, summary }) => {
            const traffic = summary.traffic;
            const heap = typeof summary.heapMb === 'number' ? `, heap ${summary.heapMb.toFixed(0)}MB` : '';
            const stalls = summary.stalls ? `, ${summary.stalls.count} stalls (worst ${summary.stalls.worstMs}ms)` : '';
            const text =
                `${self ? 'this tab' : tabId} — ${summary.characterName || 'no character yet'}, up ` +
                `${formatSpan(summary.uptimeMs)}, writes ${formatBytes(traffic?.totals?.writeBytes ?? 0)} ` +
                `(${formatBytes(traffic?.perHour?.writeBytes ?? 0)}/h), requests ` +
                `${(traffic?.totals?.requestCalls ?? 0) + (traffic?.totals?.pageRequestCalls ?? 0)}` +
                `${heap}${stalls}`;
            // Only this tab shares its breakdown; the census carries totals for the others
            if (!self) return { text };
            const snap = getGmTrafficSnapshot();
            const detail = [
                'Requests by host:',
                ...(snap.requestsByHost.length ? snap.requestsByHost.map(hostLine) : ['  none']),
                'Page fetches by host:',
                ...(snap.pageRequestsByHost.length ? snap.pageRequestsByHost.map(hostLine) : ['  none']),
                'Top writes by key:',
                ...(snap.writesByKey.length ? snap.writesByKey.slice(0, 5).map(keyLine) : ['  none']),
            ];
            return { text, detail, rowKey: 'tab:self' };
        });
        return this._createTextSection('All tabs', lines, 'tabsSectionCollapsed');
    }

    /**
     * What our own registries are holding, and which of them only ever climbs.
     *
     * Sampled on the panel's existing 1s refresh — no second interval, no DOM
     * walk. Every source is a counter the registry already maintains, so a
     * sample is a handful of property reads.
     *
     * The counts are per source on purpose: one total would say "something is
     * growing" and stop exactly where the useful part starts.
     * @param {Object} pm - The performance monitor, which owns the canary factory
     * @returns {HTMLElement} The section
     * @private
     */
    _createLeakSection(pm) {
        if (!this.leakCanary) this.leakCanary = pm.createLeakCanary?.() || null;
        if (!this.leakCanary) {
            return this._createSection('Leak canary', [], this.leakSectionCollapsed, (v) => {
                this.leakSectionCollapsed = v;
            });
        }
        this.leakCanary.sample(this._registryCounts());

        const entries = this.leakCanary.getReport().map((row) => ({
            name: (row.growing ? '⚠ ' : '') + row.source,
            at: row.lowest,
            stallMs: row.latest,
            growing: row.growing,
        }));
        return this._createSection('Leak canary', entries, this.leakSectionCollapsed, (v) => {
            this.leakSectionCollapsed = v;
        });
    }

    /**
     * The tab's heap, where the browser will say — and nothing at all where it
     * will not.
     *
     * Chrome only: `performance.memory` has no equivalent in Firefox or
     * Safari. The row is omitted rather than shown as a zero or a dash,
     * because "we cannot see it" and "it is not growing" are opposite answers
     * and a placeholder reads as the second.
     *
     * What it is worth when it is there: the figure covers the whole tab — the
     * game, this script, and every other content script share one heap — and
     * Chrome quantises it deliberately. It can establish that something is
     * leaking and roughly how fast. It can never say whose.
     * @param {Object} pm - The performance monitor
     * @returns {HTMLElement|null} The line, or null where there is no heap figure
     * @private
     */
    _createHeapLine(pm) {
        if (!pm.heapMemorySupported?.()) return null;
        if (!this.heapTrend) this.heapTrend = pm.createHeapTrend?.() || null;
        if (!this.heapTrend) return null;
        this.heapTrend.sample();

        const trend = this.heapTrend.getTrend();
        // Before the second reading there is no trend, only a number
        const direction = trend && trend.changeMb >= 0 ? '+' : '';
        const line = document.createElement('div');
        line.textContent = !trend
            ? 'Tab heap: measuring…'
            : `Tab heap: ${trend.usedMb.toFixed(1)}MB, ${direction}${trend.changeMb.toFixed(1)}MB over ` +
              `${(trend.spanMs / 1000).toFixed(0)}s (${direction}${trend.perMinuteMb.toFixed(1)}MB/min). ` +
              'Whole tab — the game and every other extension share this heap — and Chrome rounds it. ' +
              'It can show that something leaks, never whose.';
        Object.assign(line.style, {
            padding: '2px 6px 6px',
            fontSize: '11px',
            color: COLORS.textDim,
            whiteSpace: 'normal',
        });
        return line;
    }

    /**
     * One reading of every registry of ours that can say what it holds.
     *
     * Anything a feature keeps in a plain Map or Set of its own is invisible
     * here — the canary can only see collections that report a count. A
     * feature that wants watching registers a counter of its own; nothing is
     * discovered automatically, because discovery would mean walking the heap.
     * @returns {Object<string, number>} Source name to current count
     * @private
     */
    /**
     * One reading of every source: our registries, plus whatever features have
     * registered a count getter of their own.
     *
     * The registered ones are read off the *published* monitor rather than an
     * imported module, because the feature that registered lives in a later
     * bundle and registered on the copy the core bundle published — and because
     * this panel can be opened from a popped-out window with its own module
     * graph. A monitor too old to have the API contributes nothing and costs
     * nothing.
     * @returns {Object<string, number>} Source name to current count
     * @private
     */
    _registryCounts() {
        const counts = {};
        for (const [kind, value] of Object.entries(getCleanupRegistryCensus())) {
            counts[`cleanup:${kind}`] = value;
        }
        for (const [kind, value] of Object.entries(getTimerRegistryCensus())) {
            counts[`timers:${kind}`] = value;
        }
        const dom = domObserver?.getCounts?.();
        if (dom) {
            for (const [kind, value] of Object.entries(dom)) counts[`dom:${kind}`] = value;
        }
        // Registered sources name themselves in full, so they are folded in as
        // they come. A feature's broken getter is already dropped inside
        // readCountSources; this guard is for a monitor that cannot answer.
        try {
            const registered = getPerformanceMonitor()?.readCountSources?.();
            if (registered) Object.assign(counts, registered);
        } catch (error) {
            console.error('[PFormance] Could not read registered count sources:', error);
        }
        return counts;
    }

    /**
     * How much of the hitching was not ours.
     *
     * Read carefully: this is the stall time during which **no measured
     * Toolasha span was running**. That is all it is. It does not identify the
     * culprit and cannot — the game's own work, every other browser
     * extension's content script, the browser's layout and GC, and any of our
     * code that nothing has instrumented are the same bucket here. The Long
     * Task API attributes a task only as far as the iframe container it ran
     * in; nothing in any browser says which extension ran.
     *
     * Two windows are shown because they answer different questions: the
     * rolling one the rest of this panel uses (`monitor.windowMs`, 5s) for
     * "right now", and everything the stall ring still holds (capped at 200
     * stalls) for "this session".
     * @param {Object} pm - The performance monitor
     * @returns {HTMLElement|null} The line, or null on a monitor too old to answer
     * @private
     */
    _createUnattributedLine(pm) {
        if (typeof pm.getStallAttribution !== 'function') return null;
        const now = pm.getStallAttribution();
        const session = pm.getStallAttribution(Infinity);

        const line = document.createElement('div');
        line.textContent =
            `Not ours: ${now.unattributedStalls}/${now.stalls} stalls, ${now.unattributedMs}ms ` +
            `in the last ${(now.windowMs / 1000).toFixed(1)}s — ` +
            `session ${session.unattributedStalls}/${session.stalls} stalls, ${session.unattributedMs}ms ` +
            `(${session.partlyOursStalls} partly ours). ` +
            'Means only that no measured Toollennium span overlapped: the game, other extensions, ' +
            'GC and our own un-instrumented code are indistinguishable here.';
        Object.assign(line.style, {
            padding: '2px 6px 6px',
            fontSize: '11px',
            color: COLORS.textDim,
            whiteSpace: 'normal',
        });
        return line;
    }

    /**
     * How many timers the page is creating, and how often the shared DOM
     * observer pushes a debounce back.
     *
     * The rolling stats above only show timers that *ticked* expensively, which
     * says nothing about creation rate — and creation is where the tracing
     * wrapper's cost lived (it used to capture a stack per creation, for every
     * user, whether or not anybody was measuring). The observer pushes a
     * debounce's deadline back per dispatched node; that used to be a timer
     * each, and is now a deadline move on one armed timer, so the push count
     * sizes DOM churn while `created` sizes the timers it still costs. Counted always, so
     * the figure covers the session rather than just the time since the panel
     * opened; the per-second column is measured between refreshes.
     * @param {Object} pm - The performance monitor
     * @returns {HTMLElement|null} The line, or null if the counters are absent
     * @private
     */
    _createTimerChurnLine(pm) {
        const counters = pm?.timerCounters;
        if (!counters) return null;

        const now = Date.now();
        const total = counters.interval + counters.timeout;
        const previous = this._churnSample;
        this._churnSample = { at: now, total, domRearm: counters.domRearm };

        let rate = ' — now measuring';
        if (previous && now > previous.at) {
            const seconds = (now - previous.at) / 1000;
            const created = ((total - previous.total) / seconds).toFixed(1);
            const rearmed = ((counters.domRearm - previous.domRearm) / seconds).toFixed(1);
            rate = ` — now ${created}/s created, ${rearmed}/s observer debounce pushes`;
        }

        const line = document.createElement('div');
        line.textContent =
            `Timer churn: ${total} created (${counters.timeout} timeout, ${counters.interval} interval), ` +
            `${counters.domRearm} observer debounce pushes, ${counters.named} named${rate}`;
        Object.assign(line.style, {
            padding: '2px 6px 6px',
            fontSize: '11px',
            color: COLORS.textDim,
            whiteSpace: 'normal',
        });
        return line;
    }

    /**
     * The startup itself: where the time went before anything was drawn.
     *
     * A list of feature durations cannot show waiting, and waiting is usually
     * most of a slow start — for IndexedDB to open, for the game's own data to
     * arrive. The marks are what make those stretches visible.
     * @private
     */
    _createStartupSection(pm, snapshots) {
        const marks = pm.getMarks();
        const timeline = initTimeline(snapshots);
        const summary = initSummary(timeline);
        const rows = [];

        for (const mark of marks) {
            rows.push({ name: mark.name, at: mark.at, kind: 'mark' });
        }
        for (const gap of gapsBetween(marks).slice(0, 3)) {
            if (gap.ms < 100) continue;
            rows.push({ name: `${gap.from} → ${gap.to}`, at: gap.ms, kind: 'gap' });
        }

        const section = document.createElement('div');
        section.style.marginBottom = '8px';

        const header = document.createElement('div');
        Object.assign(header.style, {
            display: 'flex',
            justifyContent: 'space-between',
            cursor: 'pointer',
            padding: '4px 6px',
            background: COLORS.headerBg,
            borderRadius: '4px',
            marginBottom: this.startupCollapsed ? '0' : '4px',
            userSelect: 'none',
        });
        const label = document.createElement('span');
        label.textContent = `${this.startupCollapsed ? '▶' : '▼'} Startup`;
        Object.assign(label.style, { fontWeight: 'bold', fontSize: '12px', color: COLORS.accent });
        const total = document.createElement('span');
        total.textContent = `${(summary.span / 1000).toFixed(1)}s`;
        Object.assign(total.style, { fontSize: '11px', color: COLORS.textDim });
        header.appendChild(label);
        header.appendChild(total);
        header.addEventListener('click', () => {
            this.startupCollapsed = !this.startupCollapsed;
            this._updateContent();
        });
        section.appendChild(header);
        if (this.startupCollapsed) return section;

        const blurb = document.createElement('div');
        blurb.textContent =
            `${(summary.blocking / 1000).toFixed(1)}s of features held the page up, ` +
            `${(summary.background / 1000).toFixed(1)}s ran after it drew`;
        Object.assign(blurb.style, { padding: '2px 6px', fontSize: '11px', color: COLORS.textDim });
        section.appendChild(blurb);

        const table = document.createElement('table');
        Object.assign(table.style, { width: '100%', borderCollapse: 'collapse', fontSize: '11px' });
        const tbody = document.createElement('tbody');
        for (const row of rows) {
            const tr = document.createElement('tr');
            if (row.kind === 'gap') tr.style.color = COLORS.warning;
            tr.appendChild(this._cell(row.kind === 'gap' ? `waited  ${row.name}` : row.name, 'left'));
            tr.appendChild(this._cell(`${(row.at / 1000).toFixed(2)}s`, 'right'));
            tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        section.appendChild(table);
        return section;
    }

    /**
     * What the leak, traffic and all-tabs sections hold right now, for the export.
     *
     * Read from state the panel already holds: the canary and heap trend are
     * sampled by the panel's own 1s refresh, and the census keeps the replies to
     * its last two polls. Nothing here samples or polls, so an export never
     * waits and never adds a reading. Each section says why when it is empty.
     * @param {Object} pm - The performance monitor
     * @returns {{leak: Object, traffic: Object, tabs: Object}} Sections for the report
     * @private
     */
    _collectExtras(pm) {
        const off =
            'attribution extras are off (the ◎ button), so this is only sampled while the panel is open with them on';

        const canary = { rows: null, reason: null };
        const heap = { trend: null, reason: null };
        if (!this.attributionEnabled) {
            canary.reason = off;
            heap.reason = off;
        } else {
            if (!this.leakCanary) {
                canary.reason =
                    'no canary yet (this monitor cannot make one, or the panel has not drawn since it opened)';
            } else {
                const rows = this.leakCanary.getReport?.() || [];
                if (rows.length) canary.rows = rows;
                else canary.reason = 'no readings yet';
            }
            if (!pm.heapMemorySupported?.()) {
                heap.reason = 'this browser does not expose heap size (Chrome only)';
            } else {
                heap.trend = this.heapTrend?.getTrend?.() || null;
                if (!heap.trend) heap.reason = 'fewer than two heap readings so far';
            }
        }

        let snapshot = null;
        let trafficReason = null;
        try {
            snapshot = getGmTrafficSnapshot();
        } catch (error) {
            console.error('[PFormance] Could not read the traffic counters:', error);
            trafficReason = 'the traffic counters could not be read';
        }

        let tabs = [];
        let tabsReason = null;
        const census = this.tabCensus;
        if (!census) {
            tabsReason = 'this tab has not joined the census channel';
        } else if (!census.supported) {
            tabsReason = 'this browser has no BroadcastChannel, so other tabs cannot be heard';
        } else {
            try {
                tabs = census.getTabs();
            } catch (error) {
                console.error('[PFormance] Could not read the tab census:', error);
                tabsReason = 'the tab list could not be read';
            }
            if (!tabsReason) {
                if (!this.attributionEnabled || !census.isPolling()) {
                    tabsReason = `${off}; only this tab is listed`;
                } else if (tabs.length <= 1) {
                    tabsReason =
                        'no other tab answered the last two polls (the export reuses them and does not poll again)';
                }
            }
        }

        return {
            leak: { canary, heap },
            traffic: { snapshot, reason: trafficReason },
            tabs: { tabs, reason: tabsReason },
        };
    }

    /**
     * Hand the whole report over, as text a person can read.
     *
     * The panel is a live view; a trace is evidence. Copying beats a screenshot
     * because the two things that locate a slow start — when each feature began,
     * and what the page was waiting for between them — are numbers, not pictures.
     * @param {'clipboard'|'file'} destination - Where it goes
     * @private
     */
    async _exportReport(destination) {
        const pm = getPerformanceMonitor();
        if (!pm) return;

        const payload = {
            marks: pm.getMarks(),
            snapshots: pm.getSnapshots(),
            spans: pm.spans,
            stats: pm.getAllStats(),
            stalls: pm.getStalls?.() || [],
            sessionTotals: pm.getTotals?.() || null,
            worstStallMs: pm.getWorstStallMs?.() || 0,
            panelDelays: pm.getPanelDelays?.() || [],
            // Creation rate, which no duration in `stats` can show
            timerCounters: pm.timerCounters ? { ...pm.timerCounters } : null,
            ...this._collectExtras(pm),
            errors: collectErrors(),
            sync: await collectSync(),
            storageHealth: await collectStorageHealth(),
            page: collectPage(),
            environment: {
                script: scriptBuildLabel() || 'unknown',
                cores: typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 'unknown',
                agent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
                takenAt: new Date().toISOString(),
            },
        };
        const text = formatReport(payload);

        if (destination === 'file') {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
            downloadFile(`toolasha-performance-${stamp}.txt`, text);
            downloadFile(
                `toolasha-performance-${stamp}.json`,
                JSON.stringify(reportData(payload), null, 2),
                'application/json'
            );
            this._flash('saved');
            return;
        }

        try {
            await navigator.clipboard.writeText(text);
            this._flash('copied');
        } catch (error) {
            // A clipboard that refuses is not a reason to lose the trace
            console.error('[PFormance] Copying the trace failed:', error);
            console.log(text);
            this._flash('in console');
        }
    }

    /** @private */
    _flash(message) {
        if (!this.copyButton) return;
        const original = this.copyButton.textContent;
        this.copyButton.textContent = message;
        clearTimeout(this._flashTimer);
        this._flashTimer = setTimeout(() => {
            if (this.copyButton) this.copyButton.textContent = original;
        }, 1400);
    }

    _createSection(title, entries, collapsed, setCollapsed) {
        const section = document.createElement('div');
        section.style.marginBottom = '8px';

        const header = document.createElement('div');
        Object.assign(header.style, {
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            cursor: 'pointer',
            padding: '4px 6px',
            background: COLORS.headerBg,
            borderRadius: '4px',
            marginBottom: collapsed ? '0' : '4px',
            userSelect: 'none',
        });

        const label = document.createElement('span');
        label.textContent = `${collapsed ? '▶' : '▼'} ${title}`;
        label.style.fontWeight = 'bold';
        label.style.fontSize = '12px';
        label.style.color = COLORS.accent;

        const count = document.createElement('span');
        count.textContent = `${entries.length}`;
        count.style.fontSize = '11px';
        count.style.color = COLORS.textDim;

        header.appendChild(label);
        header.appendChild(count);
        header.addEventListener('click', () => {
            setCollapsed(!collapsed);
            this._updateContent();
        });

        section.appendChild(header);

        if (collapsed) return section;

        if (entries.length === 0) {
            const empty = document.createElement('div');
            empty.textContent = 'No data';
            empty.style.padding = '4px 6px';
            empty.style.color = COLORS.textDim;
            empty.style.fontSize = '11px';
            section.appendChild(empty);
            return section;
        }

        const table = document.createElement('table');
        Object.assign(table.style, {
            width: '100%',
            borderCollapse: 'collapse',
            fontSize: '11px',
        });

        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        const columns =
            title === 'Feature Init'
                ? ['Name', 'Started', 'Time (ms)']
                : title === PANEL_DELAYS_SECTION
                  ? ['Name', 'Count', 'Last ms', 'Median ms', 'Worst ms']
                  : title === 'Main-thread Stalls'
                    ? ['Suspects', 'At', 'Stall ms']
                    : title === 'Leak canary'
                      ? ['Source', 'Lowest', 'Now']
                      : title === ELAPSED_SECTION
                        ? ['Name', 'Calls/s', 'Wall ms', 'Wall %']
                        : ['Name', 'Calls/s', 'Total ms', 'CPU %'];

        for (const col of columns) {
            const th = document.createElement('th');
            th.textContent = col;
            Object.assign(th.style, {
                padding: '3px 5px',
                textAlign: col === 'Name' || col === 'Source' || col === 'Suspects' ? 'left' : 'right',
                borderBottom: `1px solid ${COLORS.borderDim}`,
                color: COLORS.textDim,
                fontWeight: 'normal',
            });
            headRow.appendChild(th);
        }
        thead.appendChild(headRow);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        for (const entry of entries) {
            const row = document.createElement('tr');

            if (title === 'Feature Init') {
                row.appendChild(this._cell(entry.name, 'left'));
                row.appendChild(this._cell((entry.startedAt / 1000).toFixed(1) + 's', 'right'));
                row.appendChild(this._cell(entry.totalMs.toFixed(1), 'right'));
                if (entry.background) row.style.color = COLORS.textDim;
            } else if (title === 'Leak canary') {
                row.appendChild(this._cell(entry.name, 'left'));
                row.appendChild(this._cell(String(entry.at), 'right'));
                row.appendChild(this._cell(String(entry.stallMs), 'right'));
                // Only monotonic growth is colored; a count that has ever
                // fallen is normal and stays quiet
                if (entry.growing) row.style.color = COLORS.warning;
            } else if (title === PANEL_DELAYS_SECTION) {
                row.appendChild(this._cell(entry.name, 'left'));
                row.appendChild(this._cell(String(entry.count), 'right'));
                const lastCell = this._cell(String(Math.round(entry.last)), 'right');
                const medianCell = this._cell(String(Math.round(entry.median)), 'right');
                const worstCell = this._cell(String(Math.round(entry.worst)), 'right');
                if (entry.last >= PANEL_DELAY_WARN_MS) lastCell.style.color = COLORS.warning;
                if (entry.median >= PANEL_DELAY_WARN_MS) medianCell.style.color = COLORS.warning;
                if (entry.worst >= PANEL_DELAY_WARN_MS) worstCell.style.color = COLORS.warning;
                row.appendChild(lastCell);
                row.appendChild(medianCell);
                row.appendChild(worstCell);
            } else if (title === 'Main-thread Stalls') {
                row.appendChild(this._cell(entry.who, 'left'));
                row.appendChild(this._cell((entry.at / 1000).toFixed(1) + 's', 'right'));
                const stallCell = this._cell((entry.estimated ? '~' : '') + String(entry.stallMs), 'right');
                if (entry.estimated) stallCell.title = 'Estimated from a late timer (this browser has no longtask API)';
                if (entry.stallMs >= 100) stallCell.style.color = COLORS.danger;
                row.appendChild(stallCell);
            } else {
                const callsPerSec = (entry.calls / ((getPerformanceMonitor()?.windowMs || 5000) / 1000)).toFixed(1);
                row.appendChild(this._cell(entry.name, 'left'));
                row.appendChild(this._cell(callsPerSec, 'right'));
                row.appendChild(this._cell(entry.totalMs.toFixed(1), 'right'));
                row.appendChild(
                    title === ELAPSED_SECTION ? this._wallCell(entry.wallPercent) : this._cpuCell(entry.cpuPercent)
                );
            }

            tbody.appendChild(row);

            // What the six seconds were spent on, where anybody has said
            for (const part of entry.parts || []) {
                const partRow = document.createElement('tr');
                partRow.style.color = COLORS.textDim;
                partRow.appendChild(this._cell(`   └ ${part.part}`, 'left'));
                partRow.appendChild(this._cell('', 'right'));
                partRow.appendChild(this._cell(part.duration.toFixed(1), 'right'));
                tbody.appendChild(partRow);
            }
        }
        table.appendChild(tbody);
        section.appendChild(table);

        return section;
    }

    _cell(text, align) {
        const td = document.createElement('td');
        td.textContent = text;
        Object.assign(td.style, {
            padding: '2px 5px',
            textAlign: align,
            borderBottom: `1px solid ${COLORS.borderDim}`,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            maxWidth: align === 'left' ? '160px' : 'auto',
        });
        return td;
    }

    /**
     * A wall-clock share, deliberately not styled like a CPU one.
     *
     * `_cpuCell` colors by threshold because a high CPU percentage is a
     * problem. A high elapsed percentage is not - it can be a feature politely
     * spreading itself over a second - so this stays neutral and says `wall`,
     * leaving the red for the column that earns it.
     * @param {number} percent - Share of the rolling window in wall time
     * @returns {HTMLElement} The cell
     * @private
     */
    _wallCell(percent) {
        const td = this._cell(percent.toFixed(2) + '% wall', 'right');
        td.style.color = COLORS.textDim;
        return td;
    }

    _cpuCell(percent) {
        const td = document.createElement('td');
        td.textContent = percent.toFixed(2) + '%';
        Object.assign(td.style, {
            padding: '2px 5px',
            textAlign: 'right',
            borderBottom: `1px solid ${COLORS.borderDim}`,
            fontWeight: 'bold',
        });

        if (percent > 5) {
            td.style.color = COLORS.danger;
        } else if (percent > 1) {
            td.style.color = COLORS.warning;
        } else {
            td.style.color = COLORS.success;
        }

        return td;
    }
}

const pformancePanel = new PFormancePanel();

export default pformancePanel;
