/**
 * Combat text
 *
 * Damage numbers over the units taking them, and a scrolling log of the same
 * events for anything that went past too fast to read.
 *
 * The game shows health bars. A bar tells you the state and not the event, so
 * "did that hit for 400 or 4,000" is a question you answer by watching the bar
 * move, which is exactly what a number over the unit is for.
 *
 * ## Both, from one derivation
 *
 * Floating text and a scrolling log are two renderings of one list of events, so
 * they share `utils/combat-events.js` and cannot disagree about what happened.
 * Either can be turned off on its own; with both off nothing subscribes.
 *
 * ## Why it is throttled
 *
 * A tick can carry a dozen events and ticks come several a second. Drawing every
 * one is a floating number per frame per unit, which is a lot of DOM for
 * something nobody can read anyway. The floating text draws the largest event
 * per unit per tick, which is the one worth seeing.
 *
 * The model is the Floating and Scrolling Combat Text tools' from MWI Combat
 * Suite by Frotty (MIT) — see `third-party/mwi-combat-suite/` and
 * `docs/THIRD-PARTY-LICENSES.md`. The code is Toolasha's own.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import domObserver from '../../core/dom-observer.js';
import { formatWithSeparator } from '../../utils/formatters.js';
import { row, ROW_COLORS, GLYPHS, glyph } from '../../utils/overlay-format.js';
import { createPanel, panelCard, panelLine, panelNote } from '../../utils/simple-panel.js';
import { registerRow } from '../../utils/overlay-rows.js';
import { healthDeltas, createCombatLog } from '../../utils/combat-events.js';
import {
    newAttributionState,
    noteActions,
    attributeTick,
    clearBattle,
    seedBattle,
} from '../../utils/damage-attribution.js';
import { newReflectState, noteReflectBuffs, noteReflectCasts, reflectingFor } from '../../utils/reflect-state.js';
import { registerCommand } from '../../utils/command-registry.js';
import performanceMonitor from '../../utils/performance-monitor.js';

const FLOATING_SETTING = 'combatText_floating';
const SCROLLING_SETTING = 'combatText_scrolling';
const FLOAT_CLASS = 'toolasha-floating-combat-text';
const FLOAT_MS = 1100;

/**
 * The battle panel's own unit tiles, which is what the numbers sit over.
 *
 * Both sides draw the same `CombatUnit_combatUnit__…` tile (read live), told apart only by the area they sit in.
 * The areas themselves are never matched: one outlives the tiles inside it, so holding it would keep a stale list
 * alive, and it would take a slot in the index join.
 */
const MONSTER_SELECTOR = '[class*="BattlePanel_monstersArea"] [class*="CombatUnit_combatUnit__"]';
const PLAYER_SELECTOR = '[class*="BattlePanel_playersArea"] [class*="CombatUnit_combatUnit__"]';

const log = createCombatLog(200);
const enemyHealth = new Map();
const allyHealth = new Map();
let battleId = null;
let handler = null;
let newBattleHandler = null;
let unregisterArea = null;

/**
 * The unit tiles, held between ticks.
 *
 * `battle_updated` arrives several times a second, and re-running a whole-document
 * `[class*=]` query for tiles that only change when the battle panel re-renders is
 * the most expensive thing this feature did. The list is dropped when the battle
 * panel is rebuilt (the class watcher below), when a new battle starts, and when
 * the tiles it holds have left the document.
 */
let tileCache = null;

/**
 * Tiles that have already been given `position: relative`.
 *
 * Asking `getComputedStyle` per unit per tick forces a style recalculation for an
 * answer that cannot change after the first write. A WeakSet lets the tiles be
 * collected with the panel they belong to.
 */
const madeRelative = new WeakSet();

/** Drop the held tiles; the next tick looks them up again. */
function invalidateTiles() {
    tileCache = null;
    // A new panel's layout is not the old one's
    panelLaidOut = null;
}

/**
 * Forget the last tick's health readings and which battle they came from.
 *
 * Teardown has to do this as well as `new_battle` does. The readings are only
 * meaningful as "what this unit had a moment ago", and the moment ends when the
 * feature stops watching: toggle the numbers off mid-fight, let the fight run
 * for a minute, toggle them back on, and the `battleId` still matches, so the
 * new-battle guard does not fire and the first tick draws the whole minute of
 * damage as one enormous hit. Same story for a character switch that lands back
 * in a battle carrying the id last seen.
 */
function forgetHealthReadings() {
    battleId = null;
    enemyHealth.clear();
    allyHealth.clear();
}

/**
 * The battle panel's unit tiles, one list a side.
 *
 * Two lists rather than one, because the payload numbers the two sides
 * separately: `mMap` key 0 is the first monster and `pMap` key 0 is the first
 * player, and a single concatenated list makes one of those two the other's
 * tile.
 *
 * @returns {{monsters: Array<HTMLElement>, players: Array<HTMLElement>}}
 */
function unitTiles() {
    // Freshness is judged on a real unit tile per side, never on a container:
    // the containers survive a unit re-render, so holding one of those would
    // keep a stale list alive forever. Both heads are checked because the game
    // can replace one side's units and leave the other's standing.
    const heads = [tileCache?.monsters[0], tileCache?.players[0]].filter(Boolean);
    if (heads.length && heads.every((tile) => tile.isConnected)) return tileCache;

    tileCache = {
        monsters: Array.from(document.querySelectorAll(MONSTER_SELECTOR)),
        players: Array.from(document.querySelectorAll(PLAYER_SELECTOR)),
    };
    return tileCache;
}

/**
 * The counters attribution is measured against.
 *
 * Its own rather than the Damage Tracker's, so turning that feature off does not
 * take the numbers with it — and so neither can consume the other's ticks.
 */
let attribution = newAttributionState();
/** Who has a reflect up, which tells their thorns from a swing or a bleed */
let reflect = newReflectState();
/** Whether `new_battle` stated the units of the battle whose first tick is still to come */
let battleSeeded = false;

/**
 * A color per attacker, so a party's numbers are separable at a glance.
 *
 * Which is the point of attributing them at all: five people hitting the same
 * monster produce five numbers a tick, and undifferentiated they are noise.
 */
const ATTACKER_COLORS = ['#ffd166', '#7fd6ff', '#c7a0ff', '#8fe388', '#ff9f6e'];

/** @returns {Array<Object>} The scrolling log, newest first */
export function combatLog() {
    return log.entries();
}

/** Forget every event so far */
export function clearCombatLog() {
    log.clear();
}

/**
 * A fight opened: its units, their health and what each player is on, before anything is struck.
 * @param {Object} data - `new_battle` payload
 */
function onNewBattle(data) {
    try {
        // Every labyrinth room is battle 1, so the id alone would compare a room's monster with the last one's
        battleId = null;
        // The roster is stated whole, and a member who left would keep a solo fight from reading as one
        attribution.party = {};
        seedBattle(attribution, data);
        battleSeeded = true;
        // Casts before buffs: the map stated here is the newer word on what is up
        noteReflectCasts(reflect, data?.players, Date.now());
        noteReflectBuffs(reflect, data?.players, dataManager.getInitClientData?.()?.abilityDetailMap);
    } catch (error) {
        console.error('[CombatText] Reading a new battle failed:', error);
    }
}

/**
 * Turn one tick into events, and draw them.
 * @param {Object} data - A `battle_updated` payload
 */
function onBattleUpdated(data) {
    try {
        // A new battle is a new set of units, so last tick's health belongs to
        // somebody else and comparing against it would invent enormous hits
        if (data?.battleId !== battleId) {
            battleId = data?.battleId;
            invalidateTiles();
            enemyHealth.clear();
            allyHealth.clear();
            if (!battleSeeded) clearBattle(attribution);
            battleSeeded = false;
        }

        // Attributed hits carry who swung, whether it landed and whether it
        // crit — none of which a health diff can express. The diff is still used
        // for incoming damage, which has no attacker to find.
        // A death comes as a marker of its own with no amount; the blow that caused it is a hit like any other
        const now = Date.now();
        const abilityDetailMap = dataManager.getInitClientData?.()?.abilityDetailMap;
        noteReflectBuffs(reflect, data?.pMap, abilityDetailMap);
        const attributed = attributeTick(data, attribution, {
            abilityDetailMap,
            reflecting: reflectingFor(reflect, now, abilityDetailMap),
            now,
        }).filter((hit) => !hit.isKill);
        // After attributing, never before: what the tick states is the action being prepared for the next one
        noteActions(attribution, data?.pMap);
        noteReflectCasts(reflect, data?.pMap, now);
        const incoming = healthDeltas(data?.pMap, allyHealth, 'ally');
        // Keeps enemy health current for the diff path even while unused
        healthDeltas(data?.mMap, enemyHealth, 'enemy');

        const events = [
            ...attributed.map((hit) => ({
                id: hit.monsterIndex,
                side: 'enemy',
                amount: hit.amount,
                kind: hit.isHeal ? 'heal' : 'damage',
                attacker: hit.playerIndex,
                isCrit: hit.isCrit,
                isMiss: hit.isMiss,
            })),
            ...incoming.map((event) => ({ ...event, isCrit: false, isMiss: false })),
        ];
        if (!events.length) return;

        if (config.getSetting(SCROLLING_SETTING)) log.add(events, now);
        if (config.getSetting(FLOATING_SETTING)) queueFloating(events);
    } catch (error) {
        console.error('[CombatText] Reading a combat tick failed:', error);
    }
}

/**
 * Whether the battle panel was laid out when a frame last looked: true, false, or null for not known yet.
 *
 * Asking inside the socket handler (`getClientRects`) forces a layout of the whole page whenever anything has
 * dirtied it since the last frame, so the question is asked in the frame, where that layout is the one the frame
 * does anyway, and the answer is used by the ticks after it. While it is known to be laid out, a tick's numbers
 * are added in the tick's own task, in the same mutation batch as the game's redraw of the health bars, so the
 * page's DOM watchers wake once per tick, not once more for our numbers. Only while it is unknown (a new panel)
 * do the numbers wait for the frame that answers it.
 */
let panelLaidOut = null;
/** A tile of the panel the frame should measure, from the latest tick */
let measureTile = null;
/** Ticks waiting for the frame because the panel was not known to be laid out, oldest first */
let pendingFloats = [];
let floatFrame = null;

/**
 * Pick the tile and the number for each unit that changed, and draw them, or hold them for the next frame.
 *
 * One per unit per tick — the largest — because a tick can carry a dozen events
 * and a number per event is a lot of DOM for something nobody can read.
 *
 * @param {Array<Object>} events - From `healthDeltas`
 */
function queueFloating(events) {
    // Nothing to see on a hidden tab, and the animation would not run anyway
    if (document.hidden) return;

    const tiles = unitTiles();
    if (!tiles.monsters[0] && !tiles.players[0]) return;

    // Keyed by side as well as index, because the two sides are numbered
    // independently: monster 0 and player 0 are two units, not one
    const biggest = new Map();
    for (const event of events) {
        const key = `${event.side}:${event.id}`;
        const seen = biggest.get(key);
        if (!seen || event.amount > seen.amount) biggest.set(key, event);
    }

    // The game's tiles are in order and the maps are keyed by index, which is
    // the only join the payload offers — an id that is not an index simply finds
    // no tile and draws nothing, rather than drawing over the wrong unit
    const targets = [];
    for (const event of biggest.values()) {
        const side = event.side === 'ally' ? tiles.players : tiles.monsters;
        const tile = side[Number(event.id)];
        if (tile) targets.push({ tile, event });
    }
    if (!targets.length) return;

    measureTile = targets[0].tile;
    const now = Date.now();
    if (panelLaidOut === true) {
        sweepFloats(now, 0);
        for (const { tile, event } of targets) floatOver(tile, event, now);
    } else if (panelLaidOut === null) {
        pendingFloats.push({ targets, at: now });
    }
    // Laid out or not, the next frame says whether it still is
    if (floatFrame === null) floatFrame = requestAnimationFrame(flushFloating);
}

/** Measure the panel in the frame, and draw anything that waited for the answer */
function flushFloating() {
    floatFrame = null;
    const batches = pendingFloats;
    pendingFloats = [];
    const startedAt = performanceMonitor.enabled ? performance.now() : 0;
    try {
        // A panel that is in the document but not laid out (another tab of the game
        // is open over it) gives every tile a zero-size box, so the numbers would
        // stack invisibly in a corner and still cost a node each
        const tile = measureTile?.isConnected ? measureTile : null;
        panelLaidOut = tile ? tile.getClientRects().length > 0 : null;
        if (!panelLaidOut) return;

        const now = Date.now();
        for (const { targets, at } of batches) {
            // A frame delayed past the animation (the tab was hidden in between)
            // would only flash numbers that are already over
            if (now - at > FLOAT_MS) continue;
            // A tile the panel has since replaced is a unit no longer on screen
            for (const target of targets) {
                if (target.tile.isConnected) floatOver(target.tile, target.event, now);
            }
        }
    } catch (error) {
        console.error('[CombatText] Drawing combat numbers failed:', error);
    } finally {
        // Off the socket handler's row, so the frame's share is measured on its own
        if (startedAt) performanceMonitor.record('frame:combatText.floating', performance.now() - startedAt);
    }
}

/** Drop any numbers still waiting for a frame, and forget what the last frame measured */
function dropPendingFloats() {
    if (floatFrame !== null) cancelAnimationFrame(floatFrame);
    floatFrame = null;
    pendingFloats = [];
    panelLaidOut = null;
    measureTile = null;
}

/**
 * Numbers on screen and when their animation ends.
 *
 * Taken off by the next tick's drawing pass, in the same batch as its new
 * numbers, rather than by a timeout of their own: a timeout per number was one
 * more mutation batch per tick for every DOM watcher on the page. A number whose
 * animation has ended is invisible (it rests at opacity 0), so leaving it until
 * the next tick changes nothing on screen. The timer below only takes over when
 * the ticks stop.
 */
let liveFloats = [];
let sweepTimer = null;
/** How long past its end a number may wait for a tick before the timer removes it */
const SWEEP_GRACE_MS = 600;

/**
 * Remove the numbers whose animation ended at least `graceMs` ago.
 * @param {number} now - Clock
 * @param {number} graceMs - How long past its end a number is left for a tick
 */
function sweepFloats(now, graceMs) {
    if (!liveFloats.length) return;
    const keep = [];
    for (const float of liveFloats) {
        if (now - float.endsAt >= graceMs) float.node.remove();
        else keep.push(float);
    }
    liveFloats = keep;
}

/** Arm the fallback that clears numbers once no tick is coming to do it */
function armSweepTimer() {
    if (sweepTimer !== null || !liveFloats.length) return;
    const due = Math.max(0, liveFloats[0].endsAt + SWEEP_GRACE_MS - Date.now());
    sweepTimer = setTimeout(() => {
        sweepTimer = null;
        sweepFloats(Date.now(), SWEEP_GRACE_MS);
        armSweepTimer();
    }, due);
}

/** Take every number off the page now */
function removeAllFloats() {
    if (sweepTimer !== null) clearTimeout(sweepTimer);
    sweepTimer = null;
    liveFloats = [];
    document.querySelectorAll(`.${FLOAT_CLASS}`).forEach((text) => text.remove());
}

const FLOAT_STYLE_ID = 'toolasha-floating-combat-text-style';

/**
 * The rise and fade, as a keyframe animation that starts the moment the number is added.
 *
 * It used to be a transition started from a frame callback, which wrote the
 * number's style once more after adding it: another mutation for every watcher
 * that sees attributes. Same motion, same timing, same easing.
 */
function ensureFloatStyle() {
    if (document.getElementById(FLOAT_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = FLOAT_STYLE_ID;
    style.textContent =
        '@keyframes toolasha-float-rise {' +
        ' from { transform: translate(-50%, 0); opacity: 1; }' +
        ' to { transform: translate(-50%, -34px); opacity: 0; } }';
    document.head.appendChild(style);
}

/**
 * What color one number should be.
 *
 * Incoming damage and heals read by kind; outgoing damage reads by **attacker**,
 * so a party's numbers can be told apart. A miss is grey whoever threw it.
 *
 * @param {Object} event - One event
 * @returns {string}
 */
function colorFor(event) {
    if (event.isMiss) return '#9aa0ac';
    if (event.kind === 'heal') return '#7fd6a3';
    if (event.side === 'ally') return '#f87171';

    const attacker = Number(event.attacker);
    return ATTACKER_COLORS[Number.isFinite(attacker) ? attacker % ATTACKER_COLORS.length : 0];
}

/**
 * @param {HTMLElement} tile - A unit's tile
 * @param {Object} event - One event
 */
function floatOver(tile, event, now = Date.now()) {
    if (!madeRelative.has(tile)) {
        if (getComputedStyle(tile).position === 'static') tile.style.position = 'relative';
        madeRelative.add(tile);
    }
    ensureFloatStyle();

    const text = document.createElement('div');
    text.className = FLOAT_CLASS;
    // A miss is a swing that landed on nothing, which is worth seeing — the
    // game's own bar cannot show it at all
    text.textContent = event.isMiss
        ? 'miss'
        : `${event.kind === 'heal' ? '+' : ''}${formatWithSeparator(Math.round(event.amount))}`;
    Object.assign(text.style, {
        position: 'absolute',
        left: '50%',
        top: '30%',
        transform: 'translate(-50%, 0)',
        pointerEvents: 'none',
        fontWeight: 'bold',
        // A crit is the thing you want to notice without reading, so it is
        // bigger rather than merely a different color
        fontSize: event.isCrit ? '20px' : '15px',
        textShadow: '-1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000',
        color: colorFor(event),
        zIndex: String(config.Z_HUD),
        animation: `toolasha-float-rise ${FLOAT_MS}ms ease-out forwards`,
    });
    tile.appendChild(text);
    liveFloats.push({ node: text, endsAt: now + FLOAT_MS });
    armSweepTimer();
}

/** Drop everything hits are attributed by */
function forgetAttribution() {
    attribution = newAttributionState();
    reflect = newReflectState();
    battleSeeded = false;
}

/** Subscribe only while something wants the events */
function applySettings() {
    const wanted = config.getSetting(FLOATING_SETTING) || config.getSetting(SCROLLING_SETTING);

    if (wanted && !handler) {
        handler = onBattleUpdated;
        newBattleHandler = onNewBattle;
        webSocketHook.on('battle_updated', handler);
        webSocketHook.on('new_battle', newBattleHandler);
        // The only thing that changes which tiles exist is the battle panel being
        // rebuilt, so that is what drops the held list — not every tick
        unregisterArea = domObserver.onClass('CombatText', 'BattlePanel_playersArea', invalidateTiles);
    } else if (!wanted && handler) {
        webSocketHook.off('battle_updated', handler);
        webSocketHook.off('new_battle', newBattleHandler);
        unregisterArea?.();
        unregisterArea = null;
        invalidateTiles();
        forgetHealthReadings();
        handler = null;
        newBattleHandler = null;
        forgetAttribution();
        dropPendingFloats();
        removeAllFloats();
        document.getElementById(FLOAT_STYLE_ID)?.remove();
    }
}

/** The unregister functions `onSettingChange` handed back, undone in `cleanup()`. */
let unregisterSettingListeners = [];

export default {
    name: 'Combat Text',
    initialize: () => {
        applySettings();
        unregisterSettingListeners = [
            config.onSettingChange(FLOATING_SETTING, applySettings),
            config.onSettingChange(SCROLLING_SETTING, applySettings),
        ];
    },
    cleanup: () => {
        // Undone first: a setting change arriving after this point must not
        // find `applySettings` still on config's list and resubscribe a
        // feature that was just torn down — see `config.onSettingChange`'s
        // own note about the same mistake in `custom-tabs-ui`.
        unregisterSettingListeners.forEach((unregister) => unregister());
        unregisterSettingListeners = [];
        if (handler) webSocketHook.off('battle_updated', handler);
        if (newBattleHandler) webSocketHook.off('new_battle', newBattleHandler);
        unregisterArea?.();
        unregisterArea = null;
        invalidateTiles();
        forgetHealthReadings();
        handler = null;
        newBattleHandler = null;
        forgetAttribution();
        dropPendingFloats();
        removeAllFloats();
        document.getElementById(FLOAT_STYLE_ID)?.remove();
        log.clear();
    },
};

/**
 * The whole log, rather than the six lines a tile holds.
 *
 * Two hundred events are kept and the tile can show six of them, which is fine
 * for a glance and no use at all for "what actually killed me". The panel is the
 * same list without the ceiling.
 */
export const combatLogPanel = createPanel({
    id: 'combatLog',
    title: 'Combat Log',
    size: { width: 320, height: 420 },
    refreshMs: 1000,
    draw: (body) => {
        if (!config.getSetting(SCROLLING_SETTING)) {
            body.appendChild(panelNote('Scrolling Combat Text is off, so nothing is being logged.'));
            body.appendChild(panelNote('Settings › Combat › Scrolling Combat Text.'));
            return;
        }

        const entries = combatLog();
        if (!entries.length) {
            body.appendChild(panelNote('Nothing seen yet. Hits appear here as they happen.'));
            return;
        }

        const card = panelCard(body, `Last ${Math.min(entries.length, 80)} events`);
        for (const event of entries.slice(0, 80)) {
            card.appendChild(
                panelLine(
                    event.side === 'ally' ? `${GLYPHS.taken} taken` : `${GLYPHS.dealt} dealt`,
                    event.isMiss
                        ? 'miss'
                        : `${event.kind === 'heal' ? '+' : ''}${formatWithSeparator(Math.round(event.amount))}`,
                    colorFor(event)
                )
            );
        }
    },
});

registerRow({
    key: 'combatText',
    empty: 'No combat text',
    name: 'Combat Log',
    defaultSize: { width: 240, height: 90 },
    defaultVisible: false,
    // Everything the render below reads: the setting, and the newest event. Out
    // of combat nothing moves, so the tile is not rebuilt once a second for the
    // six lines it already shows.
    version: () => {
        const entries = log.entries();
        return `${config.getSetting(SCROLLING_SETTING) ? 1 : 0}:${entries.length}:${entries[0]?.at ?? 0}`;
    },
    render: (container) => {
        // The tile is a window onto a log that nothing is writing unless the
        // setting is on. Blank reads as broken, so it says which switch it wants
        // rather than leaving you to find out that this tile has a prerequisite.
        if (!config.getSetting(SCROLLING_SETTING)) {
            row(container, [{ text: 'Scrolling Combat Text is off', color: ROW_COLORS.dim, ellipsis: true }]);
            container.title =
                'This tile shows the log that Scrolling Combat Text keeps.\n' +
                'Turn it on in Settings › Combat, under Scrolling Combat Text.';
            return;
        }

        const entries = combatLog();
        if (!entries.length) {
            row(container, [{ text: 'Waiting for a fight…', color: ROW_COLORS.dim, ellipsis: true }]);
            container.title = 'Hits appear here as they happen. Nothing has been seen yet this session.';
            return;
        }

        container.replaceChildren();
        // Only what fits: this row is glanced at, and a hundred lines in a tile
        // ninety pixels tall is a scrollbar nobody uses
        for (const event of entries.slice(0, 6)) {
            const line = document.createElement('div');
            row(line, [
                glyph(event.side === 'ally' ? 'taken' : 'dealt'),
                {
                    text: event.isMiss
                        ? 'miss'
                        : `${event.kind === 'heal' ? '+' : ''}${formatWithSeparator(Math.round(event.amount))}`,
                    color:
                        event.kind === 'heal'
                            ? ROW_COLORS.good
                            : event.side === 'ally'
                              ? ROW_COLORS.bad
                              : ROW_COLORS.gold,
                },
            ]);
            container.appendChild(line);
        }
        container.title =
            'The last few hits. Damage you dealt in gold, damage taken in red, heals in green.' +
            '\nDouble-click for the whole log.';
    },
    onOpen: () => combatLogPanel.toggle(),
});

// Module scope: the panel has no lifecycle of its own. It draws from the
// scrolling log, which only fills while that setting is on.
registerCommand({
    name: 'Combat Log',
    row: 'combatText',
    hint: 'Every hit, heal and miss this fight, not just the last six',
    run: () => combatLogPanel.toggle(),
    when: () => config.getSetting(SCROLLING_SETTING),
});
