/**
 * Tick period observer — the live half.
 *
 * {@link ./tick-period.js} decides what a periodic tick is and what a sample of
 * intervals means; this hooks the battle stream, keeps the running tally
 * somewhere a reload cannot reach, and draws it.
 *
 * ## Why the tally is durable and the ticks are not
 *
 * Four periods, one of them a minute long, is hours of fighting. What lands in
 * storage is counts, a bounded list of raw intervals and the discard reasons —
 * tens of kilobytes that survive a reload, not a transcript that does not.
 * Writes are debounced, because a regeneration tick every ten seconds across a
 * party is more IndexedDB round trips than the answer is worth.
 *
 * ## Off by default
 *
 * It settles four arguments about four constants and then has nothing left to
 * say, like the other measurement switches here.
 */

import config from '../../core/config.js';
import storage from '../../core/storage.js';
import webSocketHook from '../../core/websocket.js';
import {
    battleRosterSize,
    createTickPeriodWatch,
    emptyTally,
    foldHpFall,
    foldObservation,
    foldRejection,
    foldRoster,
    loadTally,
    summarize,
    EFFECTS,
} from './tick-period.js';
import { createArrivalCalibration, foldJitter } from './wave-gap.js';
import { webSocketHook as sharedWebSocketHook } from '../../utils/bundle-bridge.js';
import { createHeldTally } from './held-tally.js';
import { createCleanupRegistry } from '../../utils/cleanup-registry.js';
import { captureOwner, noteTeardown, stillOurs } from '../../utils/init-ownership.js';
import { registerRow, TILE_CLASS } from '../../utils/overlay-rows.js';
import { createPanel, panelCard, panelLine, panelNote } from '../../utils/simple-panel.js';
import { styleGameButton } from '../../utils/game-look.js';
import { formatRelativeTime } from '../../utils/formatters.js';
import { registerCommand } from '../../utils/command-registry.js';

/** Where the tally lives */
const STORAGE_KEY = 'tickPeriodTally';

/** Which object store it lives in */
const STORAGE_STORE = 'settings';

/**
 * How long intervals accumulate before a write. A histogram over thousands of
 * intervals gains nothing from being on disk four seconds sooner; what bounds
 * the loss is the flush when the tab is hidden or the page goes away.
 */
const WRITE_DEBOUNCE_MS = 60_000;

/** Panel accent — the amber the other "this is a measurement" panels use */
const ACCENT = '#f0c674';

/** What each verdict state is drawn in */
const STATE_COLORS = {
    consistent: '#8ec07c',
    differs: '#f2777a',
    settled: '#8ec07c',
    provisional: ACCENT,
    unresolved: '#9aa4bb',
    empty: '#9aa4bb',
};

/**
 * The shared hook instance. In the multi-bundle build each library carries its
 * own copy of the websocket module and only Core's has `install` called, so a
 * listener on a bundle-local copy hears nothing at all.
 * @returns {Object} The hook
 */
function hook() {
    return sharedWebSocketHook() || webSocketHook;
}

const registry = createCleanupRegistry();

let watch = null;
let calibration = null;
let tally = emptyTally();
let loaded = false;
let writeTimer = null;
let dirty = false;
let onNewBattle = null;
let onBattleUpdated = null;

/** The stored tally, read once it can be; nothing is written over it before that */
const record = createHeldTally({
    key: STORAGE_KEY,
    storeName: STORAGE_STORE,
    empty: emptyTally,
    adopt: (value) => (value ? loadTally(value) : null),
    current: () => tally,
    replace: (value) => {
        tally = value;
    },
});

/**
 * Write the tally out, at most once per debounce window.
 * @returns {void}
 */
function scheduleWrite() {
    dirty = true;
    if (writeTimer) return;
    writeTimer = registry.scheduleTimeout(
        async () => {
            writeTimer = null;
            if (!dirty) return;
            dirty = false;
            try {
                if (storage.isQuotaExceeded?.()) return;
                // Still unread: the next fold books another try
                if (!record.readable() && !(await record.read())) {
                    dirty = true;
                    return;
                }
                await storage.set(STORAGE_KEY, tally, STORAGE_STORE);
            } catch (error) {
                console.error('[TickPeriod] Could not save the tally:', error);
            }
        },
        WRITE_DEBOUNCE_MS,
        'tick-period:write'
    );
}

/**
 * Write a waiting tally now. Synchronous up to the storage call, because it is also the page-close
 * and tab-hidden path, where only a transaction opened before the first `await` can land.
 * @returns {void}
 */
function flushNow() {
    if (!dirty || !record.readable()) return;
    dirty = false;
    if (storage.isQuotaExceeded?.()) return;
    Promise.resolve(storage.set(STORAGE_KEY, tally, STORAGE_STORE, true)).catch((error) => {
        console.error('[TickPeriod] Could not save the tally:', error);
    });
}

/** Land the tally when the tab goes to the background, the last event a phone reliably delivers. */
function flushWhenHidden() {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') flushNow();
}

/**
 * Take whatever the watch has finished and fold it in.
 * @returns {void}
 */
function collect() {
    const drained = watch?.drain();
    if (!drained) return;
    const { observations, rejections, hpFalls } = drained;
    if (!observations.length && !rejections.length && !hpFalls.length) return;
    for (const observation of observations) record.fold((into) => foldObservation(into, observation));
    for (const rejection of rejections) record.fold((into) => foldRejection(into, rejection.effect, rejection.reason));
    for (const attributed of hpFalls) record.fold((into) => foldHpFall(into, attributed));
    scheduleWrite();
}

const tickPeriod = {
    /**
     * The tally as it stands, for the panel and for tests.
     * @returns {Object} Tally
     */
    tally() {
        return tally;
    },

    /**
     * The tally read as an answer.
     * @returns {Object} Summary
     */
    summary() {
        return summarize(tally);
    },

    /** @returns {boolean} Whether the stored tally has been read back yet */
    ready() {
        return loaded;
    },

    /**
     * Throw the sample away and start again — for when the game changes under
     * it, which is the only way a measurement like this goes wrong in a way
     * more data cannot fix.
     * @returns {Promise<void>} Resolves once the empty tally is stored
     */
    async forget() {
        tally = emptyTally();
        record.cleared();
        try {
            await storage.set(STORAGE_KEY, tally, STORAGE_STORE);
        } catch (error) {
            console.error('[TickPeriod] Could not clear the tally:', error);
        }
    },

    name: 'Tick Period',

    /**
     * Start watching. Does nothing at all unless the setting is on.
     * @returns {Promise<void>} Resolves once the stored tally is back
     */
    initialize: async () => {
        if (!config.getSetting('tickPeriodWatch')) return;

        // A character switch tears this down while the read below is in flight,
        // and a tail that resumed afterwards would hook the websocket for a
        // character no longer here, with nothing left holding the handles that
        // would take it off again
        const ticket = captureOwner(tickPeriod);

        try {
            await record.read();
        } catch (error) {
            console.error('[TickPeriod] Could not read the tally back:', error);
        }
        if (!stillOurs(ticket)) return;
        loaded = true;

        watch = createTickPeriodWatch();
        calibration = createArrivalCalibration();

        onNewBattle = (data) => {
            try {
                watch.newBattle();
                calibration.reset();
                // The roster decides whether the recovery row can fill at all,
                // and this message is the only statement of it
                const roster = battleRosterSize(data);
                if (roster) {
                    record.fold((into) => foldRoster(into, roster));
                    scheduleWrite();
                }
                collect();
            } catch (error) {
                console.error('[TickPeriod] new_battle failed:', error);
            }
        };
        onBattleUpdated = (data) => {
            try {
                const at = Date.now();
                watch.battleUpdated(data, at, {
                    hidden: typeof document !== 'undefined' && document.hidden === true,
                });
                for (const residual of calibration.residualsFor(data?.pMap, at))
                    record.fold((into) => foldJitter(into, residual));
                collect();
            } catch (error) {
                console.error('[TickPeriod] battle_updated failed:', error);
            }
        };

        hook().on('new_battle', onNewBattle);
        hook().on('battle_updated', onBattleUpdated);
        const offTeardown = storage.onBeforeTeardown?.(flushNow);
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', flushWhenHidden);
        registry.registerCleanup(() => {
            if (onNewBattle) hook().off('new_battle', onNewBattle);
            if (onBattleUpdated) hook().off('battle_updated', onBattleUpdated);
            onNewBattle = null;
            onBattleUpdated = null;
            if (typeof offTeardown === 'function') offTeardown();
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', flushWhenHidden);
        });
    },

    /**
     * Stop watching, and do not lose the last few seconds on the way out.
     * @returns {void}
     */
    cleanup: () => {
        noteTeardown(tickPeriod);
        registry.cleanupAll();
        writeTimer = null;
        if (dirty && record.readable()) {
            dirty = false;
            storage.set(STORAGE_KEY, tally, STORAGE_STORE).catch((error) => {
                console.error('[TickPeriod] Could not save the tally on teardown:', error);
            });
        }
        watch = null;
        calibration = null;
    },
};

/**
 * Seconds, to the millisecond, because every one of these constants is quoted
 * in whole or near-whole seconds and the argument is about the milliseconds.
 * @param {number} ms - Milliseconds
 * @returns {string} Text
 */
function seconds(ms) {
    return `${(ms / 1000).toFixed(3)} s`;
}

/**
 * One effect's block.
 * @param {HTMLElement} body - Panel body
 * @param {Object} effect - An effect summary
 * @returns {void}
 */
function drawEffect(body, effect) {
    const card = panelCard(body, effect.label);
    card.appendChild(panelNote(effect.signature));
    card.appendChild(panelLine('Engine assumes', seconds(effect.assumedMs), '#e8ecf5'));
    card.appendChild(panelLine('Verdict', effect.text, STATE_COLORS[effect.state] || '#e8ecf5'));
    // An empty row with no explanation reads as a broken tool rather than as a
    // measurement this fight cannot make
    if (effect.limit) card.appendChild(panelLine('Measurement limit', effect.limit, ACCENT));

    if (!effect.cluster) {
        card.appendChild(panelLine('Intervals', '0', '#9aa4bb'));
    } else {
        card.appendChild(
            panelLine(
                'Measured',
                `${seconds(effect.cluster.median)} ± ${effect.band === null ? '—' : `${effect.band.toFixed(0)} ms`}`,
                STATE_COLORS[effect.state] || '#e8ecf5',
                `The densest cluster of intervals: ${effect.cluster.n} of ${effect.kept} kept, spread ` +
                    `${effect.cluster.sd.toFixed(1)} ms. The band is the 95% interval on the cluster median, so ` +
                    'a real difference larger than it would have been visible in this sample.'
            )
        );
        card.appendChild(
            panelLine(
                'Whole multiples',
                `2× ${effect.echo.x2} · 3× ${effect.echo.x3} · elsewhere ${effect.echo.other}`,
                '#9aa4bb',
                'A tick with nothing to add is never sent, so a missed one shows up as a double interval. ' +
                    'Clean multiples are corroboration; a large "elsewhere" means the sample is contaminated ' +
                    'and the cluster is not the only thing in it.'
            )
        );
    }

    if (effect.key === EFFECTS.regen && effect.simultaneous) {
        card.appendChild(
            panelLine(
                'Shared with other units',
                `${effect.simultaneous} of ${effect.kept}`,
                '#9aa4bb',
                'Regeneration should land on everyone at once. Intervals whose tick also moved another unit ' +
                    'are the ones that most look like a schedule rather than a coincidence.'
            )
        );
    }

    if (effect.rejected) {
        card.appendChild(panelLine(`Discarded candidates (${effect.rejected})`, '', '#9aa4bb'));
        for (const row of effect.rejections) {
            card.appendChild(panelLine(`  ${row.label}`, String(row.count), '#9aa4bb'));
        }
    }
}

export const tickPeriodPanel = createPanel({
    id: 'tickPeriod',
    title: 'Tick Period',
    size: { width: 480, height: 560 },
    refreshMs: 3000,
    draw: (body) => {
        if (!config.getSetting('tickPeriodWatch')) {
            body.appendChild(panelNote('The tick period observer is switched off in settings.'));
            return;
        }

        body.appendChild(
            panelNote(
                'How often the game actually fires its repeating effects. The simulator advances four of them ' +
                    'on four inherited constants that nobody here has ever checked; this is our own measurement ' +
                    'of each, off the live battle stream.'
            )
        );

        const summary = tickPeriod.summary();

        const verdict = panelCard(body, 'Verdict');
        verdict.appendChild(panelNote(summary.verdict));
        if (summary.updatedAt) {
            verdict.appendChild(panelLine('Last interval', formatRelativeTime(Date.now() - summary.updatedAt)));
        }

        const ruler = panelCard(body, 'How good the ruler is');
        ruler.appendChild(
            panelNote(
                'Both ends of an interval are client arrival times, so every reading carries network jitter. ' +
                    "This is that jitter, measured rather than assumed: each player delta states the server's " +
                    "own delay to that player's next action, and the arrival gap between two of one player's " +
                    'consecutive actions minus that stated delay is a sample of the same noise.'
            )
        );
        if (summary.jitter.sd === null) {
            ruler.appendChild(panelNote('No calibration pairs yet.'));
        } else {
            ruler.appendChild(panelLine('Calibration pairs', `${summary.jitter.n} kept of ${summary.jitter.seen}`));
            ruler.appendChild(
                panelLine(
                    'Arrival noise (robust sd)',
                    `${summary.jitter.sd.toFixed(1)} ms, median offset ${summary.jitter.median.toFixed(1)} ms`,
                    ACCENT,
                    'Against a period of seconds this is a fraction of a percent of one reading, so these ' +
                        'periods are limited by how many were seen, not by how well each was timed.'
                )
            );
        }

        const falls = panelCard(body, 'Where the health falls went');
        falls.appendChild(
            panelNote(
                'Damage over time has no signature of its own — it is a health fall with no swing behind it. ' +
                    'A run made to settle that — a fire mage, damage over time landing throughout — gave 539 ' +
                    'falls, all 539 attributed and none unattributed. So a tick raises the damage counter just ' +
                    'as a hit does, and the effect is not measurable from this stream rather than absent from ' +
                    'the game. These are the same counts from your own fighting.'
            )
        );
        falls.appendChild(panelLine('Attributed to a swing', String(summary.hpFalls.attributed), '#9aa4bb'));
        falls.appendChild(
            panelLine(
                'Nothing behind them',
                String(summary.hpFalls.unattributed),
                summary.hpFalls.unattributed ? ACCENT : '#9aa4bb'
            )
        );

        for (const effect of summary.effects) drawEffect(body, effect);

        const reset = document.createElement('button');
        reset.textContent = 'Forget the sample';
        styleGameButton(reset, 'quiet');
        reset.style.marginTop = '8px';
        reset.addEventListener('click', async () => {
            await tickPeriod.forget();
            tickPeriodPanel.render();
        });
        body.appendChild(reset);
    },
});

registerRow({
    key: 'tickPeriod',
    name: 'Tick Period',
    empty: 'No tick intervals yet',
    defaultVisible: false,
    retired: () => !config.getSetting('tickPeriodWatch'),
    defaultSize: { width: 250, height: 30 },
    tileClass: TILE_CLASS.MEASUREMENT,
    onOpen: () => tickPeriodPanel.toggle(),
    render: (container) => {
        container.replaceChildren();
        if (!config.getSetting('tickPeriodWatch')) return;

        const summary = tickPeriod.summary();
        const resolved = summary.effects.filter(
            (effect) => effect.state === 'consistent' || effect.state === 'differs'
        );
        const seen = summary.effects.reduce((sum, effect) => sum + effect.kept, 0);
        if (!seen) return;

        Object.assign(container.style, { display: 'flex', justifyContent: 'space-between', gap: '10px' });

        const label = document.createElement('span');
        label.textContent = 'Tick period';

        const differing = resolved.filter((effect) => effect.state === 'differs').length;
        const value = document.createElement('span');
        value.textContent = `${resolved.length}/${summary.effects.length} resolved${differing ? `, ${differing} off` : ''}`;
        value.style.color = differing ? STATE_COLORS.differs : resolved.length ? STATE_COLORS.consistent : '#9aa4bb';
        value.style.whiteSpace = 'nowrap';

        container.append(label, value);
        container.title =
            'Double-click for each period, what it was measured against and what could not be told apart.';
    },
});

export default tickPeriod;

// Module scope, offered only while the watch itself is on: the panel is empty
// and says so when it is not, and a diagnostic nobody switched on is not a
// thing to list.
registerCommand({
    name: 'Tick Period',
    row: 'tickPeriod',
    hint: 'What the tick-period watch has recorded',
    run: () => tickPeriodPanel.toggle(),
    when: () => config.getSetting('tickPeriodWatch'),
});
