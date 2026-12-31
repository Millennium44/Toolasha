/** @vitest-environment happy-dom */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { ORB_ITEMS, REROLL_MODIFIERS, talismanRow } from '../../__fixtures__/talisman-reroll.js';

// Suggest from the last ranking, the luck range, the orbs you hold, and the panel's words and width

const game = vi.hoisted(() => ({
    characterId: 32030,
    shown: null,
    instance: null,
    onClass: null,
    handlers: new Map(),
    inventory: {},
    unknownInventory: false,
    prices: {},
    store: new Map(),
    // When set, a stored read waits for it (the character switches in between)
    gate: null,
    actions: [],
    priceListeners: [],
}));

vi.mock('../../api/marketplace.js', () => ({
    default: {
        on: (callback) => game.priceListeners.push(callback),
        off: (callback) => {
            game.priceListeners = game.priceListeners.filter((cb) => cb !== callback);
        },
    },
}));

vi.mock('../../utils/talisman-reroll-solver.js', async (importOriginal) => {
    const real = await importOriginal();
    const { sharedSolves } = await import('../../__fixtures__/talisman-reroll.js');
    return { ...real, solveSteps: sharedSolves(real.solveSteps) };
});
vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => true,
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _cls, callback) => {
            game.onClass = callback;
            return () => {
                game.onClass = null;
            };
        },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async (key) => {
            if (game.gate) await game.gate;
            return game.store.has(key) ? game.store.get(key) : null;
        },
        update: async (key, mutate) => {
            const next = mutate(game.store.get(key), game.store.has(key));
            if (next === undefined) return { written: false, value: game.store.get(key) };
            game.store.set(key, next);
            return { written: true, value: next };
        },
    },
}));
vi.mock('../../core/data-manager.js', async () => {
    const fixtures = await import('../../__fixtures__/talisman-reroll.js');
    return {
        default: {
            getCurrentCharacterId: () => game.characterId,
            getCharacterTalismans: () => [],
            getCurrentActions: () => game.actions,
            getInitClientData: () => ({
                talismanInfo: fixtures.TALISMAN_INFO,
                talismanModifierDetailMap: fixtures.REROLL_MODIFIERS,
                itemDetailMap: fixtures.ORB_ITEMS,
                actionDetailMap: {
                    '/actions/combat/fly': { name: 'Smelly Planet' },
                    '/actions/foraging/asteroid_belt': { name: 'Asteroid Belt', type: '/action_types/foraging' },
                },
            }),
            on: (event, handler) => game.handlers.set(event, handler),
            off: (event) => game.handlers.delete(event),
        },
    };
});
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: (hrid) => game.prices[hrid] || { price: null, source: null, estimated: false },
}));
vi.mock('../../utils/react-click.js', () => ({
    fiberFor: (modal) => {
        if (!String(modal.className).includes('TalismanModal_talismanModal')) {
            return { stateNode: modal, type: 'button', memoizedProps: { onClick: () => {} } };
        }
        const component = { stateNode: game.instance, memoizedProps: { talisman: game.shown }, return: null };
        return { stateNode: modal, memoizedProps: {}, child: null, return: { return: component } };
    },
    clickThroughReact: () => 'none',
}));

const { default: feature, describeAdvice, heldNote, suggestTargets } = await import('./talisman-reroll-advisor.js');
const { recordKey, RECORD_VERSION } = await import('../../utils/talisman-ranking-record.js');

const M = (name) => `/talisman_modifiers/${name}`;
const line = (name, grade) => ({ hrid: M(name), grade });
const COMBAT = '/talisman_types/combat';
const SKILLING = '/talisman_types/skilling';
const NOW = Date.parse('2026-12-18T12:00:00Z');

function makeInstance() {
    return {
        state: { selectedOrbHrid: '', selectedFocusModifierHrids: [] },
        handleReroll: () => {},
        getInventoryCount: game.unknownInventory ? undefined : (hrid) => game.inventory[hrid] ?? 5,
    };
}

function openWindow(talisman) {
    game.shown = talisman;
    game.instance = makeInstance();
    document.body.innerHTML =
        '<div class="TalismanModal_talismanModal__1ocVR"><section></section>' +
        '<div class="TalismanModal_footer__23MOl"></div></div>';
    const modal = document.body.firstElementChild;
    feature.initialize();
    game.onClass?.(modal);
    vi.advanceTimersByTime(200);
    return modal;
}

const panel = () => document.querySelector('.toolasha-reroll-advisor');
const q = (name) => panel().querySelector(`.toolasha-reroll-advisor-${name}`);
const detailText = () => q('detail').textContent;
const pickedTypes = () => [...panel().querySelectorAll('.toolasha-reroll-advisor-type')].map((s) => s.value);
const pickedRequired = () => [...panel().querySelectorAll('.toolasha-reroll-advisor-required')].map((b) => b.checked);

function aim(targets, need) {
    feature.setTargets({ id: game.shown.id }, targets, need);
    vi.advanceTimersByTime(200);
    vi.runAllTimers();
}

const want = (name, minGrade) => ({ hrid: M(name), minGrade });
const TARGET = [want('armor', 3), want('ability_damage', 2)];
const THREE_LINES = () => talismanRow(1, [line('armor', 1), line('melee_evasion', 1), line('physical_amplify', 1)]);

const book = (price) => ({ price, source: 'book', estimated: false });
function priceAll() {
    game.prices = {};
    for (const [hrid, item] of Object.entries(ORB_ITEMS)) game.prices[hrid] = book(item.sellPrice);
}

/** A saved ranking in the stored shape */
function savedRanking(rows, extra = {}, characterId = 32030, typeHrid = COMBAT) {
    const record = {
        v: RECORD_VERSION,
        characterId: String(characterId),
        typeHrid,
        at: NOW - 3600 * 1000,
        metricKey: 'dps',
        metricLabel: 'DPS',
        grade: 3,
        forWhat: { kind: 'combat', zoneHrid: '/actions/combat/fly', zoneName: 'Smelly Planet', tier: 3 },
        rows,
        ...extra,
    };
    game.store.set(recordKey(characterId, typeHrid), record);
    return record;
}
const row = (name, value, extra = {}) => ({ hrid: M(name), value, valuePct: value, errPct: 0, ...extra });
const GOOD_ROWS = () => [
    row('armor', 100),
    row('ability_damage', 90),
    row('critical_rate', 80, { errPct: 20 }),
    row('smite', 70, { special: true, errPct: 5 }),
    row('melee_evasion', 5),
    row('ranged_evasion', 0, { noEffect: true }),
];

async function pressSuggest() {
    q('suggest').click();
    await vi.advanceTimersByTimeAsync(300);
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    game.characterId = 32030;
    game.inventory = {};
    game.unknownInventory = false;
    game.prices = {};
    game.store = new Map();
    game.gate = null;
    game.actions = [];
});

afterEach(() => {
    feature.disable();
    feature.targets = new Map();
    feature.needs = new Map();
    feature.highs = new Map();
    document.body.innerHTML = '';
    vi.useRealTimers();
});

describe('the panel reads as it is', () => {
    test('the title no longer claims the test server', () => {
        openWindow(THREE_LINES());
        const title = panel().firstElementChild.textContent;
        expect(title).toBe('Reroll advisor (Toollennium)');
        // The help still says where the odds were measured: that stays true
        expect(title).not.toMatch(/test server/i);
    });

    test('rows, buttons and notes wrap at phone width', () => {
        openWindow(THREE_LINES());
        for (const el of [...panel().querySelectorAll('.toolasha-reroll-advisor-type'), q('suggest'), q('do')]) {
            let flex = el.parentElement;
            while (flex && flex !== panel() && !flex.style.display.includes('flex')) flex = flex.parentElement;
            if (flex && flex !== panel()) expect(flex.style.flexWrap, el.className).toBe('wrap');
        }
        expect(panel().style.maxWidth).toBe('100%');
        expect(q('detail').style.overflowWrap).toBe('anywhere');
    });
});

describe('orbs you have', () => {
    test('held and short are said beside each expected count', () => {
        expect(heldNote(14.1, 71)).toBe(' (have 71)');
        expect(heldNote(9.1, 3)).toBe(' (have 3, ~6 short)');
        expect(heldNote(9.1, 0)).toBe(' (have 0, ~9 short)');
        expect(heldNote(9.1, 9)).toBe(' (have 9, just short)');
        expect(heldNote(9, 9)).toBe(' (have 9)');
        expect(heldNote(2, 12345)).toBe(' (have 12,345)');
    });

    test('an inventory that cannot be read says nothing, and is not zero', () => {
        expect(heldNote(9.1, null)).toBe('');
        expect(heldNote(9.1, undefined)).toBe('');
        expect(heldNote(9.1, NaN)).toBe('');
    });

    test('in the window: the expected line shows what is held, and follows the inventory', () => {
        game.inventory['/items/reshaping_orb'] = 3;
        openWindow(THREE_LINES());
        aim(TARGET);
        expect(detailText()).toMatch(/Expected from here: [\d.]+ Reshaping Orb \(have 3, ~\d+ short\)/);
        // The player buys orbs: items_updated redraws the line
        game.inventory['/items/reshaping_orb'] = 500;
        game.handlers.get('items_updated')();
        vi.advanceTimersByTime(200);
        expect(detailText()).toMatch(/Expected from here: [\d.]+ Reshaping Orb \(have 500\)/);
        expect(detailText()).not.toMatch(/short/);
    });

    test('in the window: a window that cannot count says nothing about holdings', () => {
        game.unknownInventory = true;
        openWindow(THREE_LINES());
        aim(TARGET);
        expect(detailText()).toMatch(/Expected from here: [\d.]+ Reshaping Orb/);
        expect(detailText()).not.toMatch(/\(have/);
    });

    test('describeAdvice without a count reader keeps the old line', () => {
        const text = describeAdvice(
            {
                build: { status: 'ok' },
                advice: { status: 'move', move: { kind: 'orb', itemHrid: 'a' }, value: 1, counts: { a: 2 } },
            },
            { item: () => 'Reforging Orb', modifier: (h) => h, lineCount: 3 }
        );
        expect(text.detail).toContain('Expected from here: 2 Reforging Orb');
        expect(text.detail.join('\n')).not.toContain('have');
    });
});

describe('the luck range', () => {
    test('half and nine in ten, in Reforging Orb equivalents on a scale without coins', () => {
        openWindow(THREE_LINES());
        aim(TARGET);
        const match = detailText().match(
            /Luck: half of players finish within ([\d.]+), 9 in 10 within ([\d.]+) Reforging Orb equivalents\./
        );
        expect(match, detailText()).not.toBeNull();
        expect(Number(match[2])).toBeGreaterThan(Number(match[1]));
        // The same simulation is not run again for a redraw
        const cached = feature.luck.size;
        feature.schedule();
        vi.advanceTimersByTime(200);
        vi.runAllTimers();
        expect(feature.luck.size).toBe(cached);
        expect(detailText()).toContain('Luck: half of players');
    });

    test('in coins when the panel shows coins', () => {
        priceAll();
        openWindow(THREE_LINES());
        aim(TARGET);
        expect(detailText()).toMatch(/About [\d.]+[KMB]? coins at market prices\./);
        expect(detailText()).toMatch(
            /Luck: half of players finish within [\d.]+[KMB]?, 9 in 10 within [\d.]+[KMB]? coins\./
        );
    });

    test('a target already met has no luck line', () => {
        openWindow(talismanRow(1, [line('armor', 4), line('ability_damage', 3), line('physical_amplify', 1)]));
        aim(TARGET);
        expect(detailText()).not.toContain('Luck');
    });

    test('a different talisman state plays again; the same one does not', () => {
        openWindow(THREE_LINES());
        aim(TARGET);
        const first = feature.luck.size;
        game.shown = talismanRow(1, [line('armor', 2), line('melee_evasion', 1), line('physical_amplify', 1)]);
        game.handlers.get('talismans_updated')();
        vi.advanceTimersByTime(200);
        vi.runAllTimers();
        expect(feature.luck.size).toBe(first + 1);
    });

    test('left out for a target whose grades are clamped, Mutation left out, a stale solve or a finished target', () => {
        openWindow(THREE_LINES());
        aim(TARGET);
        const solution = { problem: { orbs: [] } };
        const base = { advice: { status: 'move', value: 5, counts: {} }, prices: {}, reference: { weight: 1 } };
        const ask = (result, talisman = game.shown) =>
            feature.luckFor({
                key: 'k',
                solution,
                talisman,
                targets: TARGET,
                need: null,
                result: { ...base, ...result },
            });
        const before = feature.luckRunning;
        expect(ask({ gradeClamped: true })).toBeNull();
        expect(ask({ mutationUsed: false })).toBeNull();
        expect(ask({ updating: true })).toBeNull();
        expect(ask({ advice: { status: 'met', value: 0, counts: {} } })).toBeNull();
        expect(ask({ advice: { status: 'accept', met: true, value: 0, counts: {} } })).toBeNull();
        expect(ask({ advice: { status: 'unreachable' } })).toBeNull();
        // None of them started a simulation
        expect(feature.luckRunning).toBe(before);
    });

    test('a simulation that cannot give a range leaves the line out and is not retried on every redraw', () => {
        openWindow(THREE_LINES());
        aim(TARGET);
        const key = [...feature.luck.keys()][0];
        feature.luck.set(key, { status: 'omitted', reason: 'capped' });
        feature.schedule();
        vi.advanceTimersByTime(200);
        vi.runAllTimers();
        expect(detailText()).not.toContain('Luck');
        expect(feature.luckRunning).toBeNull();
    });

    test('turning the advisor off or closing the window stops the simulation and clears the cache', () => {
        openWindow(THREE_LINES());
        feature.setTargets({ id: 1 }, TARGET);
        // The solve is in progress or done; the luck simulation waits on its own timer
        vi.advanceTimersByTime(200);
        vi.advanceTimersToNextTimer();
        feature.disable();
        expect(vi.getTimerCount()).toBe(0);
        expect(feature.luckRunning).toBeNull();
        expect(feature.luck.size).toBe(0);
        expect(panel()).toBeNull();
    });

    test('a new target stops the simulation of the old one', () => {
        openWindow(THREE_LINES());
        feature.setTargets({ id: 1 }, TARGET);
        let guard = 0;
        while (!feature.luckRunning && guard++ < 50) vi.advanceTimersToNextTimer();
        expect(feature.luckRunning).not.toBeNull();
        const old = feature.luckRunning;
        // The player changes a real dropdown while it runs
        const types = panel().querySelectorAll('.toolasha-reroll-advisor-type');
        types[0].value = M('armor');
        types[1].value = M('critical_rate');
        types[1].dispatchEvent(new Event('change'));
        expect(feature.luckRunning).toBeNull();
        vi.advanceTimersByTime(200);
        vi.runAllTimers();
        // Only the new target's simulation finished
        expect(old).not.toBe(feature.luckRunning);
        expect(feature.luck.size).toBe(1);
        expect(feature.luck.keys().next().value).toContain('critical_rate');
    });

    test('a character switch drops the simulation and the panel', () => {
        openWindow(THREE_LINES());
        feature.setTargets({ id: 1 }, TARGET);
        vi.advanceTimersByTime(200);
        vi.advanceTimersToNextTimer();
        game.handlers.get('character_switching')();
        expect(feature.luckRunning).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
        expect(panel()).toBeNull();
    });

    test('a simulation under way when the character changes is dropped, not kept', () => {
        openWindow(THREE_LINES());
        feature.setTargets({ id: 1 }, TARGET);
        // Run the solve to its end but not the simulation it starts
        let guard = 0;
        while (!feature.luckRunning && guard++ < 50) vi.advanceTimersToNextTimer();
        expect(feature.luckRunning).not.toBeNull();
        game.characterId = 99;
        vi.runAllTimers();
        expect(feature.luck.size).toBe(0);
        expect(feature.luckRunning).toBeNull();
    });
});

describe('prices that move while the window is open', () => {
    const pricesMoved = () => {
        for (const callback of [...game.priceListeners]) callback({ full: true });
    };
    const coins = () => detailText().match(/[\d.,]+[KMB]? coins/)?.[0];

    test('a market refresh or a custom price redraws the coin cost and keeps the picks', () => {
        priceAll();
        openWindow(THREE_LINES());
        aim(TARGET, null);
        const before = coins();
        expect(before).toBeTruthy();
        // A row the player set, and the panel it sits in, must survive the redraw
        const shownPanel = panel();
        const picked = pickedTypes();

        for (const hrid of Object.keys(game.prices)) game.prices[hrid] = book(game.prices[hrid].price * 10);
        pricesMoved();
        pricesMoved();
        vi.runAllTimers();

        expect(coins()).toBeTruthy();
        expect(coins()).not.toBe(before);
        expect(panel()).toBe(shownPanel);
        expect(pickedTypes()).toEqual(picked);
    });

    test('a burst is one redraw, and the same prices start no new solve', () => {
        priceAll();
        openWindow(THREE_LINES());
        aim(TARGET, null);
        const render = vi.spyOn(feature, 'render');
        const solve = vi.spyOn(feature, 'startSolve');
        try {
            for (let i = 0; i < 5; i++) pricesMoved();
            vi.runAllTimers();
            expect(render).toHaveBeenCalledTimes(1);
            expect(solve).not.toHaveBeenCalled();
        } finally {
            render.mockRestore();
            solve.mockRestore();
        }
    });

    test('nothing is worked out while the window is closed', () => {
        priceAll();
        openWindow(THREE_LINES());
        aim(TARGET, null);
        const render = vi.spyOn(feature, 'render');
        try {
            document.body.innerHTML = '';
            pricesMoved();
            pricesMoved();
            vi.runAllTimers();
            expect(render).not.toHaveBeenCalled();
        } finally {
            render.mockRestore();
        }
    });

    test('a skill level redraws too', () => {
        priceAll();
        openWindow(THREE_LINES());
        const render = vi.spyOn(feature, 'render');
        try {
            game.handlers.get('skills_updated')();
            vi.runAllTimers();
            expect(render).toHaveBeenCalledTimes(1);
        } finally {
            render.mockRestore();
        }
    });

    test('the listener goes with the feature and with a character switch', () => {
        openWindow(THREE_LINES());
        expect(game.priceListeners).toHaveLength(1);
        // Kept through a switch, when no window is open for it to redraw
        game.handlers.get('character_switching')();
        expect(game.priceListeners).toHaveLength(1);
        // The switch disables the feature, then starts it again for the next character: one listener, not two
        feature.disable();
        feature.initialize();
        expect(game.priceListeners).toHaveLength(1);
        feature.disable();
        expect(game.priceListeners).toHaveLength(0);
    });
});

describe('Suggest', () => {
    test('the button sits beside Use current lines, and nothing is picked until it is pressed', () => {
        savedRanking(GOOD_ROWS());
        openWindow(THREE_LINES());
        expect(q('use-current').nextElementSibling).toBe(q('suggest'));
        expect(pickedTypes().every((v) => v === '')).toBe(true);
    });

    test('no ranking yet: says where to run one, and leaves the picks alone', async () => {
        openWindow(THREE_LINES());
        feature.setTargets({ id: 1 }, [want('armor', 2)]);
        vi.advanceTimersByTime(200);
        await pressSuggest();
        expect(q('suggest-note').textContent).toBe(
            "No ranking yet for this talisman type. Run one in the Combat Sim's Upgrade tab (Talisman lines) first."
        );
        expect(feature.getTargets({ id: 1 })).toEqual([want('armor', 2)]);
    });

    test('a skilling talisman points at the Skilling Optimizer', async () => {
        openWindow(talismanRow(2, [line('skilling_speed', 1)], { talismanTypeHrid: SKILLING }));
        await pressSuggest();
        expect(q('suggest-note').textContent).toContain("the Skilling Optimizer's Talismans section");
    });

    test('a ranking: fills the pool, the required marks and K, and says what it was for and when', async () => {
        savedRanking(GOOD_ROWS());
        openWindow(THREE_LINES());
        await pressSuggest();
        expect(pickedTypes().filter(Boolean)).toEqual([
            M('armor'),
            M('ability_damage'),
            M('critical_rate'),
            M('smite'),
        ]);
        expect(pickedRequired().slice(0, 4)).toEqual([true, true, false, false]);
        expect(feature.getNeed({ id: 1 })).toBe(3);
        expect(feature.getTargets({ id: 1 }).every((t) => t.minGrade === 3)).toBe(true);
        expect(q('suggest-note').textContent).toBe(
            'Suggested from your ranking for Smelly Planet T3, DPS, G3, 1 hour ago: any 3 of 4, 2 required.'
        );
        // The advice follows the new target
        vi.runAllTimers();
        expect(q('move').textContent).not.toBe('Pick up to ten lines you want.');
    });

    test('at most one Special in the pool and never more lines than the talisman holds', async () => {
        savedRanking([
            row('armor', 100),
            row('smite', 99, { special: true }),
            row('overkill', 98, { special: true }),
            row('ability_damage', 97),
            row('critical_rate', 96),
        ]);
        openWindow(talismanRow(1, [line('armor', 1), line('melee_evasion', 1)]));
        await pressSuggest();
        const picked = pickedTypes().filter(Boolean);
        expect(picked.filter((h) => REROLL_MODIFIERS[h].groupHrid.endsWith('special'))).toHaveLength(1);
        expect(feature.getNeed({ id: 1 })).toBeLessThanOrEqual(2);
        expect(picked.length).toBeLessThanOrEqual(6);
    });

    test('a ranking of lines the talisman type cannot roll is ignored line by line', async () => {
        savedRanking([row('skilling_speed', 100), row('armor', 50)]);
        openWindow(THREE_LINES());
        await pressSuggest();
        expect(pickedTypes().filter(Boolean)).toEqual([M('armor')]);
    });

    test('nothing worth picking: says so and leaves the picks alone', async () => {
        savedRanking([row('armor', 0, { noEffect: true }), row('ability_damage', -4)]);
        openWindow(THREE_LINES());
        feature.setTargets({ id: 1 }, [want('armor', 2)]);
        vi.advanceTimersByTime(200);
        await pressSuggest();
        expect(q('suggest-note').textContent).toBe(
            'The last ranking (Smelly Planet T3, DPS, G3, 1 hour ago) found no line worth aiming for.'
        );
        expect(feature.getTargets({ id: 1 })).toEqual([want('armor', 2)]);
    });

    test('an old ranking is used and called old', async () => {
        savedRanking(GOOD_ROWS(), { at: NOW - 10 * 24 * 3600 * 1000 });
        openWindow(THREE_LINES());
        await pressSuggest();
        expect(q('suggest-note').textContent).toContain('10 days ago');
        expect(q('suggest-note').textContent).toContain('That ranking is old');
        expect(pickedTypes().filter(Boolean).length).toBe(4);
    });

    test('a ranking for a zone you are not in names both, and a queued copy counts as being in it', async () => {
        savedRanking(GOOD_ROWS());
        game.actions = [{ actionHrid: '/actions/combat/fly', difficultyTier: 1, ordinal: 1, isDone: false }];
        openWindow(THREE_LINES());
        await pressSuggest();
        expect(q('suggest-note').textContent).toContain(
            'It was measured for Smelly Planet T3; you are on Smelly Planet T1 now.'
        );
        // The same zone and tier say nothing
        game.actions = [{ actionHrid: '/actions/combat/fly', difficultyTier: 3, ordinal: 1, isDone: false }];
        await pressSuggest();
        expect(q('suggest-note').textContent).not.toContain('you are on');
        // Another action running with the zone queued at that tier: still the ranking's zone
        game.actions = [
            { actionHrid: '/actions/milking/cow', ordinal: 1, isDone: false },
            { actionHrid: '/actions/combat/fly', difficultyTier: 3, ordinal: 2, isDone: false },
        ];
        await pressSuggest();
        expect(q('suggest-note').textContent).not.toContain('you are on');
        // Nothing queued at all: nothing to compare with
        game.actions = [];
        await pressSuggest();
        expect(q('suggest-note').textContent).not.toContain('you are on');
    });

    test('tier 0 is a tier: a ranking for T0 against a T2 queue says so, and T0 is named', async () => {
        savedRanking(GOOD_ROWS(), {
            forWhat: { kind: 'combat', zoneHrid: '/actions/combat/fly', zoneName: 'Smelly Planet', tier: 0 },
        });
        game.actions = [{ actionHrid: '/actions/combat/fly', difficultyTier: 2, ordinal: 1, isDone: false }];
        openWindow(THREE_LINES());
        await pressSuggest();
        expect(q('suggest-note').textContent).toContain('for Smelly Planet T0, DPS');
        expect(q('suggest-note').textContent).toContain(
            'It was measured for Smelly Planet T0; you are on Smelly Planet T2 now.'
        );
        game.actions = [{ actionHrid: '/actions/combat/fly', difficultyTier: 0, ordinal: 1, isDone: false }];
        await pressSuggest();
        expect(q('suggest-note').textContent).not.toContain('you are on');
    });

    test('a combat ranking while a skilling action runs gives that action no tier', async () => {
        savedRanking(GOOD_ROWS());
        game.actions = [
            { actionHrid: '/actions/foraging/asteroid_belt', difficultyTier: 0, ordinal: 1, isDone: false },
        ];
        openWindow(THREE_LINES());
        await pressSuggest();
        expect(q('suggest-note').textContent).toContain(
            'It was measured for Smelly Planet T3; you are on Asteroid Belt now.'
        );
    });

    test('a skilling ranking for an action you are not running names both', async () => {
        savedRanking(
            [row('skilling_speed', 100), row('skilling_efficiency', 90)],
            {
                forWhat: { kind: 'action', actionHrid: '/actions/milking/cow', actionName: 'Cow' },
                metricLabel: 'Profit/hr',
            },
            32030,
            SKILLING
        );
        game.actions = [{ actionHrid: '/actions/combat/fly', difficultyTier: 1, ordinal: 1, isDone: false }];
        openWindow(
            talismanRow(2, [line('skilling_speed', 1), line('skilling_efficiency', 1)], { talismanTypeHrid: SKILLING })
        );
        await pressSuggest();
        expect(q('suggest-note').textContent).toContain('Suggested from your ranking for Cow, Profit/hr, G3');
        expect(q('suggest-note').textContent).toContain('It was measured for Cow; you are on Smelly Planet now.');
        game.actions = [{ actionHrid: '/actions/milking/cow', ordinal: 1, isDone: false }];
        await pressSuggest();
        expect(q('suggest-note').textContent).not.toContain('you are on');
    });

    test('a record this build cannot read is not guessed at', async () => {
        savedRanking(GOOD_ROWS(), { v: 99 });
        openWindow(THREE_LINES());
        await pressSuggest();
        expect(q('suggest-note').textContent).toBe(
            "The saved ranking could not be read. Run the ranking again in the Combat Sim's Upgrade tab (Talisman lines)."
        );
        expect(pickedTypes().every((v) => v === '')).toBe(true);
    });

    test("another character's ranking is never used", async () => {
        savedRanking(GOOD_ROWS(), {}, 77);
        openWindow(THREE_LINES());
        await pressSuggest();
        expect(q('suggest-note').textContent).toContain('No ranking yet');
    });

    test('a talisman with no lines has nothing to suggest for', async () => {
        savedRanking(GOOD_ROWS());
        openWindow(talismanRow(1, []));
        await pressSuggest();
        expect(q('suggest-note').textContent).toBe('This talisman has no lines yet: add one first.');
    });

    test('a character switch while the ranking is being read fills nothing', async () => {
        savedRanking(GOOD_ROWS());
        let release;
        game.gate = new Promise((resolve) => (release = resolve));
        openWindow(THREE_LINES());
        q('suggest').click();
        game.characterId = 99;
        release();
        await vi.advanceTimersByTimeAsync(300);
        expect(feature.getTargets({ id: 1 })).toEqual([]);
    });

    test('the window closing while the ranking is being read fills nothing', async () => {
        savedRanking(GOOD_ROWS());
        let release;
        game.gate = new Promise((resolve) => (release = resolve));
        openWindow(THREE_LINES());
        q('suggest').click();
        feature.disable();
        release();
        await vi.advanceTimersByTimeAsync(300);
        expect(feature.targets.size).toBe(0);
    });

    test('a pick the player makes afterwards clears the note about the suggestion', async () => {
        savedRanking(GOOD_ROWS());
        openWindow(THREE_LINES());
        await pressSuggest();
        expect(q('suggest-note').textContent).toContain('Suggested');
        const types = panel().querySelectorAll('.toolasha-reroll-advisor-type');
        types[0].value = M('armor');
        types[0].dispatchEvent(new Event('change'));
        expect(q('suggest-note').textContent).toBe('');
    });

    test('Clear and Use current lines clear the note too', async () => {
        savedRanking(GOOD_ROWS());
        openWindow(THREE_LINES());
        await pressSuggest();
        q('clear').click();
        expect(q('suggest-note').textContent).toBe('');
        expect(pickedTypes().every((v) => v === '')).toBe(true);
    });

    test('suggestTargets: an unreadable store is told apart from none', () => {
        const params = { typeHrid: COMBAT, optionHrids: [], lineCount: 3, maxGrade: 6 };
        expect(suggestTargets({ status: 'none' }, params).status).toBe('none');
        expect(suggestTargets({ status: 'unreadable' }, params).status).toBe('unreadable');
    });
});

describe('the list of targets under Suggest', () => {
    const BY_GRADE = [0.2, 0.6, 1, 1.5, 2, 2.6];
    const graded = () => GOOD_ROWS().map((r) => ({ ...r, byGrade: BY_GRADE.map((x) => x * r.value) }));
    const priceEverything = () => {
        priceAll();
        for (const [hrid, price] of [
            ['basic', 4e4],
            ['advanced', 2e5],
            ['expert', 1e6],
        ])
            game.prices[`/items/${hrid}_talisman_core`] = book(price);
    };
    const finish = () => vi.runAllTimersAsync();
    const rows = () => [...q('targets').querySelectorAll('tr')].slice(1).map((tr) => [...tr.children]);

    // Two lines: the same rules as three, a fraction of the solver's work
    const TWO_LINES = () => talismanRow(1, [line('armor', 1), line('melee_evasion', 1)]);

    async function list(talisman = TWO_LINES(), ranking = graded()) {
        savedRanking(ranking);
        openWindow(talisman);
        await pressSuggest();
        await finish();
    }

    test('dearer rows gain more, and Aim shows the cost its row had', async () => {
        priceEverything();
        await list();
        const listed = rows().map((cells) => cells.map((c) => c.textContent));
        expect(listed.length).toBeGreaterThan(2);
        const gains = listed.map(([, gain]) => parseFloat(gain));
        expect(gains).toEqual([...gains].sort((a, b) => a - b));
        expect(listed.some(([label]) => label.endsWith('one at G6'))).toBe(true);
        for (let i = 0; i < listed.length; i++) {
            rows()[i][4].firstChild.click();
            await finish();
            expect(detailText(), listed[i][0]).toContain(listed[i][2]);
        }
        expect(q('high-count').value).toBe(listed.at(-1)[0].endsWith('one at G6') ? '1' : '0');
        expect(q('suggest-note').textContent).toBe(`Aiming at: ${listed.at(-1)[0]}.`);
    });

    test.each([
        ['need', '1'],
        ['high-count', '0'],
    ])('changing the %s row by hand after Aim takes the note about it away', async (name, value) => {
        await list();
        rows()
            .find((cells) => cells[0].textContent.endsWith('one at G6'))[4]
            .firstChild.click();
        await finish();
        expect(q('suggest-note').textContent).toContain('Aiming at');
        const select = q(name).matches('select') ? q(name) : q(name).querySelector('select');
        select.value = value;
        select.dispatchEvent(new Event('change'));
        expect(q('suggest-note').textContent).toBe('');
    });

    test.each([
        ['cheap cores', 1, 'expected to cost less than rerolling this one'],
        ['dear cores', 1e13, 'Reroll this one: cheaper than a new talisman'],
        ['a core nobody prices', null, null],
    ])('reroll or a new talisman, %s', async (_name, price, sentence) => {
        priceEverything();
        for (const tier of ['basic', 'advanced', 'expert']) {
            if (price === null) delete game.prices[`/items/${tier}_talisman_core`];
            else game.prices[`/items/${tier}_talisman_core`] = book(price);
        }
        await list();
        expect(rows().length).toBeGreaterThan(0);
        if (sentence) expect(q('targets').textContent).toContain(sentence);
        else expect(q('targets').textContent).not.toContain('new talisman');
    });

    test('a price change too small for a new plan still moves the costs, as it does in the panel', async () => {
        priceEverything();
        await list();
        rows()[0][4].firstChild.click();
        await finish();
        const before = rows().map((cells) => cells[2].textContent);
        // Within two significant figures, so the weights of the plan stay the same
        for (const hrid of Object.keys(game.prices)) game.prices[hrid] = book(game.prices[hrid].price * 1.004);
        game.handlers.get('items_updated')();
        await finish();
        const after = rows().map((cells) => cells[2].textContent);
        expect(after).toHaveLength(before.length);
        expect(after).not.toEqual(before);
        expect(detailText()).toContain(after[0]);
    });

    test('a held line whose gain rests on an unpriced item is said to count as nothing', async () => {
        await list(
            TWO_LINES(),
            graded().map((r) => ({ ...r, ...(r.hrid === TWO_LINES().modifiers[0].hrid ? { gainUnreal: true } : {}) }))
        );
        expect(q('targets').textContent).toContain("1 of this talisman's lines uses an item with no price");
    });

    test.each([
        ['an orb of a target', { row: { orb: 2 }, fresh: {} }, 'nobody sells one of the ingredients: Orb'],
        ['only a core of the new talisman', { row: {}, fresh: { core: 1 } }, 'ingredients: Core'],
        ['neither uses it', { row: { other: 1 }, fresh: { other: 1 } }, null],
    ])('says which prices are estimates: %s', (_name, { row: counts, fresh: freshCounts }, expected) => {
        const el = document.createElement('div');
        const rowShown = { counts, label: 'Any 1', targets: [], need: 1, gainPct: 1, leastPct: 1, value: 5 };
        const names = { orb: 'Orb', core: 'Core', other: 'Other' };
        const shown = { rows: [rowShown], freshCounts, itemName: (hrid) => names[hrid], lineName: String };
        feature.drawTargetList(el, { id: 1 }, shown, {
            prices: { orb: 10, core: 10, other: 10 },
            estimated: ['orb', 'core'],
            belowAsk: [],
        });
        if (expected) expect(el.textContent).toContain(expected);
        else expect(el.textContent).not.toContain('Estimated');
    });

    test('without prices: costs in orbs, no gain per 1B, and it says so', async () => {
        await list();
        expect(rows().every((cells) => cells[2].textContent.includes('Reforging Orb'))).toBe(true);
        expect(rows().every((cells) => cells[3].textContent === '–')).toBe(true);
        expect(q('targets').textContent).toContain('Not every orb has a price');
    });

    test('a ranking without a figure per grade is not guessed at; a talisman past it says so', async () => {
        await list(THREE_LINES(), GOOD_ROWS());
        expect(q('targets').textContent).toContain('does not say what each grade is worth');
        feature.disable();
        await list(talismanRow(1, [line('armor', 6), line('ability_damage', 6), line('critical_rate', 6)]));
        expect(q('targets').textContent).toContain('beats what this talisman holds now');
    });

    test('new lines, new prices or a character switch take the list away, also while it is worked out', async () => {
        await list();
        expect(rows().length).toBeGreaterThan(0);
        game.shown = talismanRow(1, [line('armor', 4), line('melee_evasion', 1)]);
        game.handlers.get('talismans_updated')();
        await finish();
        expect(rows()).toHaveLength(0);
        expect(q('targets').textContent).toContain('Press Suggest for a new list');

        await pressSuggest();
        await finish();
        expect(rows().length).toBeGreaterThan(0);
        priceEverything();
        game.handlers.get('items_updated')();
        await finish();
        expect(rows()).toHaveLength(0);

        q('suggest').click();
        await vi.advanceTimersByTimeAsync(0);
        const running = feature.targetList;
        game.handlers.get('character_switching')();
        await finish();
        expect(running?.stopped).toBe(true);
        expect(feature.targetList).toBeNull();
    });
});
