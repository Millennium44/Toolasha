/** @vitest-environment happy-dom
 *
 * What a battle tick is allowed to cost.
 *
 * `battle_updated` arrives several times a second for as long as a fight lasts,
 * and the floating numbers used to answer "where are the units" with a
 * whole-document class query every single time, plus a `getComputedStyle` per
 * unit. The tiles only change when the battle panel is rebuilt, so that is what
 * this asserts: one lookup, reused, dropped when the panel or the battle changes.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ battle: null, newBattle: null, areaCallback: null }));

// A faithful-enough stand-in for config's onSettingChange: real subscribe/
// unsubscribe bookkeeping, so a test can prove a listener from a torn-down
// `initialize()` either does or does not still fire.
const settingListeners = vi.hoisted(() => ({}));
const game = vi.hoisted(() => ({ data: {} }));
vi.mock('../../core/data-manager.js', () => ({ default: { getInitClientData: () => game.data } }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: vi.fn(() => true),
        onSettingChange: vi.fn((key, callback) => {
            (settingListeners[key] ??= []).push(callback);
            return () => {
                settingListeners[key] = (settingListeners[key] || []).filter((cb) => cb !== callback);
            };
        }),
        Z_HUD: 50,
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: vi.fn((event, handler) => {
            if (event === 'battle_updated') hooks.battle = handler;
            if (event === 'new_battle') hooks.newBattle = handler;
        }),
        off: vi.fn(),
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: vi.fn((_name, _classes, callback) => {
            hooks.areaCallback = callback;
            return () => {};
        }),
    },
}));
vi.mock('../../utils/simple-panel.js', () => ({
    createPanel: () => ({ toggle: () => {}, show: () => {}, hide: () => {} }),
    panelCard: () => document.createElement('div'),
    panelLine: () => document.createElement('div'),
    panelNote: () => document.createElement('div'),
}));
vi.mock('../../utils/overlay-rows.js', () => ({ registerRow: vi.fn() }));

const { default: combatText, combatLog } = await import('./combat-text.js');

/**
 * Put a battle panel on screen, shaped the way the game builds one.
 *
 * Read live: both sides use the same unit class, so only the area around it says which side a tile is on. Every
 * unit here is identifiable so a test can say which tile a number landed on.
 */
function mountBattlePanel() {
    document.body.innerHTML = `
        <div class="BattlePanel_playersArea__vvwlB"><div class="BattlePanel_combatUnitGrid__2hTAM">
            <div class="CombatUnit_combatUnit__1m3XT" data-unit="player-0"><div class="CombatUnit_name__1SlO1"></div></div>
            <div class="CombatUnit_combatUnit__1m3XT" data-unit="player-1"><div class="CombatUnit_name__1SlO1"></div></div>
        </div></div>
        <div class="BattlePanel_monstersArea__2dzrY"><div class="BattlePanel_combatUnitGrid__2hTAM">
            <div class="CombatUnit_combatUnit__1m3XT" data-unit="monster-0"></div>
            <div class="CombatUnit_combatUnit__1m3XT" data-unit="monster-1"></div>
        </div></div>`;
}

/** Which units currently carry a floating number */
function floatedUnits() {
    return Array.from(document.querySelectorAll('.toolasha-floating-combat-text')).map(
        (node) => node.parentElement?.dataset.unit
    );
}

let health = 1000;

/**
 * A tick in which the party takes a hit.
 *
 * Health only, because that is the path with no ability names behind it —
 * `healthDeltas` needs a previous reading, so the first call of a battle
 * establishes one and the ones after it produce events.
 *
 * @param {string} battleId - Which battle it belongs to
 * @returns {Object} A `battle_updated` payload
 */
function tick(battleId = 'b1') {
    health -= 10;
    return {
        battleId,
        mMap: { 0: { cHP: health } },
        pMap: { 0: { cHP: health } },
    };
}

/** Animation frames, run by hand: the numbers are drawn in the frame after the tick */
const frames = { queue: [], next: 1 };

/** Run the frame callbacks queued so far (one frame; what they queue waits for the next) */
function flushFrame() {
    const due = frames.queue;
    frames.queue = [];
    for (const { callback } of due) callback(performance.now());
}

/** Deliver a tick and let the frame after it draw, as the page would */
function battle(payload) {
    hooks.battle(payload);
    flushFrame();
}

beforeEach(() => {
    health = 1000;
    frames.queue = [];
    vi.stubGlobal('requestAnimationFrame', (callback) => {
        const id = frames.next++;
        frames.queue.push({ id, callback });
        return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id) => {
        frames.queue = frames.queue.filter((frame) => frame.id !== id);
    });
    mountBattlePanel();
    vi.spyOn(document, 'querySelectorAll');
    combatText.initialize();
});

afterEach(() => {
    combatText.cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
    for (const key of Object.keys(settingListeners)) delete settingListeners[key];
});

describe('cleanup unregisters the setting-change listeners it registered', () => {
    test('a setting change after cleanup does not resurrect the feature', async () => {
        const websocketHook = (await import('../../core/websocket.js')).default;

        // initialize() (in beforeEach) subscribed applySettings to both
        // settings; cleanup() tears the feature down the way a character
        // switch or a toggle-off does
        combatText.cleanup();
        websocketHook.on.mockClear();

        // Something else changes the Floating/Scrolling setting afterwards —
        // another character's config reloading, or the settings panel firing
        // its change event a tick late. A listener still on config's list
        // would see this and, finding `handler` null, resubscribe: the
        // feature comes back to life with no `initialize()` behind it, and
        // every character switch since boot would have pushed one more copy
        // of the same callback onto config's list.
        for (const callback of settingListeners.combatText_floating || []) callback(true);

        expect(websocketHook.on).not.toHaveBeenCalled();
    });

    test('the health it last read is forgotten, so the fight it comes back to is not one huge hit', () => {
        // Two ticks of a fight, so there is a reading to compare against
        battle(tick('b1'));
        battle(tick('b1'));

        // The numbers are switched off, the fight runs on without being watched,
        // and they are switched back on — the same battle, so the new-battle
        // guard does not fire and a stale reading would be diffed against a
        // health bar a long way down
        combatText.cleanup();
        health = 100;
        combatText.initialize();
        clearFloats();
        battle(tick('b1'));

        // The first tick back only re-establishes the baseline
        expect(floatedUnits()).toEqual([]);
    });
});

describe('the unit tiles are looked up once, not per tick', () => {
    test('a run of ticks costs one query for the tiles', () => {
        battle(tick()); // establishes the health to compare against
        document.querySelectorAll.mockClear();
        for (let i = 0; i < 5; i++) battle(tick());

        const tileQueries = document.querySelectorAll.mock.calls.filter((call) =>
            String(call[0]).includes('BattlePanel_monster')
        );
        expect(tileQueries).toHaveLength(1);
    });

    test('a new battle drops the held tiles', () => {
        battle(tick('b1'));
        battle(tick('b1'));
        document.querySelectorAll.mockClear();

        battle(tick('b2'));
        battle(tick('b2'));

        const tileQueries = document.querySelectorAll.mock.calls.filter((call) =>
            String(call[0]).includes('BattlePanel_monster')
        );
        expect(tileQueries).toHaveLength(1);
    });

    test('the battle panel being rebuilt drops them too', () => {
        battle(tick());
        battle(tick());
        document.querySelectorAll.mockClear();

        mountBattlePanel();
        hooks.areaCallback(document.querySelector('[class*="BattlePanel_playersArea"]'));
        battle(tick());

        const tileQueries = document.querySelectorAll.mock.calls.filter((call) =>
            String(call[0]).includes('BattlePanel_monster')
        );
        expect(tileQueries).toHaveLength(1);
    });
});

describe('a tab nobody is looking at', () => {
    test('draws nothing at all', () => {
        battle(tick());
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        document.querySelectorAll.mockClear();

        battle(tick());

        const tileQueries = document.querySelectorAll.mock.calls.filter((call) =>
            String(call[0]).includes('BattlePanel_monster')
        );
        expect(tileQueries).toHaveLength(0);
    });
});

describe('making a tile a positioning context', () => {
    test('asks the computed style once per tile, not once per tick', () => {
        const computed = vi.spyOn(window, 'getComputedStyle');
        for (let i = 0; i < 5; i++) battle(tick());

        // One tile took damage each tick; only the first pass may measure it
        expect(computed.mock.calls.length).toBeLessThanOrEqual(2);
    });
});

/** Remove every floating number already on screen, so the next tick stands alone */
function clearFloats() {
    for (const node of document.querySelectorAll('.toolasha-floating-combat-text')) node.remove();
}

describe('which unit a number lands on', () => {
    test('the wrapper divs do not take a slot in the join', () => {
        // pMap key 0 is the first *player*. With the two *Area wrappers in the
        // tile list the ally number landed on the monsters wrapper instead, and
        // the wrapper is not a unit, so nothing identified it as wrong.
        battle(tick()); // establishes the baseline health
        clearFloats();
        battle(tick());

        expect(floatedUnits().sort()).toEqual(['monster-0', 'player-0']);
    });

    test('a re-rendered panel is not drawn onto the detached tiles', () => {
        battle(tick());
        battle(tick());
        const stale = document.querySelector('[data-unit="player-0"]');
        const before = stale.childElementCount;

        // The game replaces the units but leaves the areas in place, which is
        // exactly the case the old freshness check could not see: it held the
        // wrapper, the wrapper was still connected, so the stale list stood.
        document.querySelector('[class*="BattlePanel_playersArea"]').innerHTML =
            '<div class="CombatUnit_combatUnit__1m3XT" data-unit="player-0"></div>';
        clearFloats();
        battle(tick());

        expect(stale.childElementCount).toBe(before);
        expect(floatedUnits().sort()).toEqual(['monster-0', 'player-0']);
    });
});

describe('two labyrinth rooms in a row, both battle 1', () => {
    test('a room’s first tick is not compared with the health the last room ended on', () => {
        const roomTick = (cHP) => ({ battleId: 1, mMap: {}, pMap: { 0: { cHP } } });
        hooks.newBattle({ battleId: 1, players: [] });
        battle(roomTick(900));
        battle(roomTick(800));
        const before = floatedUnits().length;
        expect(before).toBeGreaterThan(0);

        hooks.newBattle({ battleId: 1, players: [] });
        battle(roomTick(300));
        expect(floatedUnits()).toHaveLength(before);
    });
});

describe('the blow that kills', () => {
    test('shows its damage over the monster, not the death marker that comes with it', () => {
        // Read live 2026-12-23: a Werewolf's last two ticks
        const monster = (cHP, dmgCounter, isActive) => ({
            ...{ cHP, mHP: 9700, isActive, leftCombat: false, atkCounter: 5, dmgCounter, critCounter: 3 },
        });
        const player = (atkCounter) => ({ 0: { cHP: 2219, atkCounter, dmgCounter: 25553, isAutoAtk: true } });
        battle({ battleId: 7, mMap: { 0: monster(1958, 4, true) }, pMap: player(100) });
        battle({ battleId: 7, mMap: { 0: monster(0, 5, false) }, pMap: player(101) });
        const texts = [...document.querySelectorAll('.toolasha-floating-combat-text')].map((node) => node.textContent);
        expect(texts).toEqual(['1,958']);
        expect(combatLog().map((event) => event.amount)).toEqual([1958]);
    });
});

describe('the tick handler leaves the drawing to the next frame', () => {
    test('a tick reads no layout, and its numbers ride the tick’s own mutation batch', async () => {
        battle(tick()); // the baseline
        battle(tick()); // the first numbers: the frame learns the panel is laid out
        clearFloats();
        const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects');
        const batches = [];
        const watcher = new MutationObserver((records) => batches.push(records));
        watcher.observe(document.body, { childList: true, subtree: true, attributes: true });

        // The game's redraw of the health bars, in the same task as the tick
        hooks.battle(tick());
        document.querySelector('[data-unit="monster-1"]').appendChild(document.createElement('i'));
        expect(rects).not.toHaveBeenCalled();
        expect(floatedUnits().sort()).toEqual(['monster-0', 'player-0']);
        await Promise.resolve();
        expect(batches).toHaveLength(1);

        // The frame only measures: no second batch for the page's watchers
        flushFrame();
        flushFrame();
        await Promise.resolve();
        watcher.disconnect();
        expect(rects).toHaveBeenCalledTimes(1);
        expect(batches).toHaveLength(1);
    });

    test('ended numbers leave with the next tick’s batch, not a timeout of their own', () => {
        battle(tick());
        battle(tick());
        expect(floatedUnits()).toHaveLength(2);
        const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000);
        battle(tick());
        // The two ended numbers are gone, the tick's two new ones are up
        expect(floatedUnits()).toHaveLength(2);
        now.mockRestore();
    });

    test('a panel not laid out gets no numbers, and is measured again next frame', () => {
        battle(tick());
        battle(tick());
        clearFloats();
        const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([]);
        battle(tick()); // drawn: the last frame said laid out; this frame learns otherwise
        clearFloats();
        battle(tick());
        expect(floatedUnits()).toEqual([]);
        rects.mockRestore();
    });

    test('two ticks before the first frame draw both, in that frame', () => {
        battle(tick());
        clearFloats();
        hooks.battle(tick());
        hooks.battle(tick());
        expect(frames.queue).toHaveLength(1);
        expect(floatedUnits()).toEqual([]);
        flushFrame();
        expect(floatedUnits()).toHaveLength(4);
    });

    test('a frame that comes after the animation would have ended draws nothing stale', () => {
        battle(tick());
        clearFloats();
        const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
        hooks.battle(tick());
        now.mockReturnValue(1_000_000 + 5_000);
        flushFrame();
        expect(floatedUnits()).toEqual([]);
    });

    test('a panel rebuilt before the frame does not get the last battle’s numbers', () => {
        battle(tick('b1'));
        clearFloats();
        hooks.battle(tick('b1'));
        // The next battle's panel replaces the units before the frame runs
        mountBattlePanel();
        hooks.areaCallback(document.querySelector('[class*="BattlePanel_playersArea"]'));
        flushFrame();
        expect(floatedUnits()).toEqual([]);
    });

    test('the frame is measured on its own row while the monitor runs', async () => {
        const monitor = (await import('../../utils/performance-monitor.js')).default;
        const record = vi.spyOn(monitor, 'record').mockImplementation(() => {});
        vi.spyOn(monitor, 'enabled', 'get').mockReturnValue(true);
        battle(tick());
        battle(tick());
        expect(record.mock.calls.some(([name]) => name === 'frame:combatText.floating')).toBe(true);
    });

    test('turning the numbers off drops a frame still waiting', () => {
        battle(tick());
        clearFloats();
        hooks.battle(tick());
        combatText.cleanup();
        expect(frames.queue).toEqual([]);
        combatText.initialize();
    });
});

describe('health a monster spends on its own ability', () => {
    test('is not logged as a hit', () => {
        game.data = {
            abilityDetailMap: {
                '/abilities/insanity': {
                    abilityEffects: [
                        { targetType: 'self', effectType: '/ability_effect_types/spend_hp', spendHpRatio: 0.3 },
                    ],
                },
            },
        };
        const unit = { cHP: 1000, atkCounter: 1, dmgCounter: 0, critCounter: 0, abilityHrid: '/abilities/insanity' };
        battle({ battleId: 'b1', mMap: { 0: unit }, pMap: {} });
        battle({
            battleId: 'b1',
            mMap: { 0: { ...unit, cHP: 700, atkCounter: 2, dmgCounter: 1 } },
            pMap: { 0: { cHP: 500, atkCounter: 1 } },
        });
        game.data = {};
        expect(combatLog()).toEqual([]);
    });
});

describe('an area ability cast after a fight opened on another action', () => {
    // A solo run on the test server, cut down: the fight opens on an auto-attack, and Crippling Slash, prepared
    // later, strikes all three monsters. Monster 1's splat is the crit
    const monster = (cHP, atkCounter, dmgCounter, critCounter) => ({ cHP, atkCounter, dmgCounter, critCounter });

    test.each([
        ['every one of them hit', 5974, { amount: 876, isMiss: false }],
        // Not in the recording: the third monster's health left where it was, which is how a miss arrives
        ['one of them missed', 6850, { amount: 0, isMiss: true }],
    ])('keeps its critical hit and its other targets, with %s', (_case, thirdHealth, third) => {
        game.data = {
            abilityDetailMap: {
                '/abilities/crippling_slash': { abilityEffects: [{ targetType: 'allEnemies', pierceChance: 0 }] },
            },
        };
        hooks.newBattle({ players: [{ preparingAbilityHrid: '', isPreparingAutoAttack: true }] });
        battle({
            battleId: 2,
            pMap: { 0: { cHP: 2873, cMP: 2348, atkCounter: 21, abilityHrid: '/abilities/crippling_slash' } },
            mMap: { 0: monster(1630, 2, 4, 0), 1: monster(6850, 2, 0, 0), 2: monster(6850, 2, 0, 0) },
        });
        battle({
            battleId: 2,
            pMap: { 0: { cHP: 2873, cMP: 2293, atkCounter: 22, isAutoAtk: true } },
            mMap: { 0: monster(0, 2, 5, 0), 1: monster(4027, 2, 1, 1), 2: monster(thirdHealth, 2, 1, 0) },
        });
        game.data = {};

        const hits = combatLog()
            .filter((entry) => entry.side === 'enemy')
            .map(({ id, amount, isCrit, isMiss }) => ({ id: Number(id), amount, isCrit, isMiss }))
            .sort((a, b) => a.id - b.id);
        expect(hits).toEqual([
            { id: 0, amount: 1630, isCrit: false, isMiss: false },
            { id: 1, amount: 2823, isCrit: true, isMiss: false },
            { id: 2, isCrit: false, ...third },
        ]);
    });
});
