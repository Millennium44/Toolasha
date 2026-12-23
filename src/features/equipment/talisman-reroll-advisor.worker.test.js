/** @vitest-environment happy-dom */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { ORB_ITEMS, REROLL_MODIFIERS, TALISMAN_INFO, talismanRow } from '../../__fixtures__/talisman-reroll.js';

// The advisor's solve runs in the talisman orb worker; the page solves only when the worker cannot

const game = vi.hoisted(() => ({
    server: true,
    setting: true,
    talismans: [],
    shown: null,
    prices: {},
    onClass: null,
    handlers: new Map(),
    /** Stand-in workers made so far, each with the requests it was sent */
    workers: [],
}));

vi.mock('../../utils/talisman-orb-worker.js', () => ({
    createOrbCostWorker: () => {
        const worker = { requests: [], dispose: vi.fn(), onReset: null };
        worker.request = (message, isStopped) =>
            new Promise((resolve) => worker.requests.push({ message, isStopped, resolve }));
        game.workers.push(worker);
        return worker;
    },
}));
vi.mock('../../utils/talisman-reroll-solver.js', async (importOriginal) => {
    const original = await importOriginal();
    return { ...original, solveSteps: vi.fn(original.solveSteps) };
});

vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => game.server,
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => game.setting } }));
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
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 32030,
        getCharacterTalismans: () => game.talismans,
        getInitClientData: () => ({
            talismanInfo: TALISMAN_INFO,
            talismanModifierDetailMap: REROLL_MODIFIERS,
            itemDetailMap: ORB_ITEMS,
        }),
        on: (event, handler) => game.handlers.set(event, handler),
        off: (event) => game.handlers.delete(event),
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: (hrid) => game.prices[hrid] || { price: null, source: null, estimated: false },
}));
// The window's React component carries the talisman as a prop, a few fibers above the window element
vi.mock('../../utils/react-click.js', () => ({
    clickThroughReact: () => 'none',
    fiberFor: () => ({
        memoizedProps: { className: 'x' },
        return: { memoizedProps: {}, return: { memoizedProps: { talisman: game.shown }, return: null } },
    }),
}));

// A talisman under four lines also solves the line counts the cores can add: a few picks take longer
vi.setConfig({ testTimeout: 30000 });

const { default: feature, setRerollTarget } = await import('./talisman-reroll-advisor.js');
const { packSolution, solve, solveSteps } = await import('../../utils/talisman-reroll-solver.js');

const M = (name) => `/talisman_modifiers/${name}`;
const line = (name, grade) => ({ hrid: M(name), grade });
const BLANK = [line('smite', 1), line('ability_damage', 1), line('ability_haste', 1)];

function openWindow(talisman) {
    game.talismans = [talisman];
    game.shown = talisman;
    document.body.innerHTML =
        '<div class="TalismanModal_talismanModal__1ocVR"><section></section><div class="TalismanModal_footer__23MOl"></div></div>';
    const modal = document.body.firstElementChild;
    feature.initialize();
    game.onClass?.(modal);
    vi.advanceTimersByTime(200);
    return modal;
}

const panel = () => document.querySelector('.toolasha-reroll-advisor');
const moveText = () => panel()?.querySelector('.toolasha-reroll-advisor-move')?.textContent;

const ONE = [{ hrid: M('armor'), minGrade: 3 }];
const OTHER = [{ hrid: M('cast_speed'), minGrade: 5 }];
/** What the worker answers a request with */
const answer = ({ message, resolve }) => {
    const { packed, transfer } = packSolution(solve(message.problem));
    resolve({ id: 1, result: structuredClone(packed, { transfer }) });
};
const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    vi.advanceTimersByTime(200);
};

beforeEach(() => {
    vi.useFakeTimers();
    game.workers = [];
    solveSteps.mockClear();
});

afterEach(() => {
    feature.disable();
    feature.targets = new Map();
    feature.needs = new Map();
    document.body.innerHTML = '';
    vi.useRealTimers();
});

function aim(targets) {
    setRerollTarget(1, targets);
    vi.advanceTimersByTime(200);
}

describe('the solve runs in the worker', () => {
    test('its answer becomes the advice, and the page runs no solve step', async () => {
        openWindow(talismanRow(1, BLANK));
        aim(ONE);
        expect(moveText()).toMatch(/^Working out/);
        const [worker] = game.workers;
        expect(worker.requests).toHaveLength(1);
        expect(worker.requests[0].message.op).toBe('solve');
        // The problem crosses as plain data
        expect(() => structuredClone(worker.requests[0].message)).not.toThrow();
        answer(worker.requests[0]);
        await settle();
        expect(moveText()).toMatch(/^Next: /);
        expect(solveSteps).not.toHaveBeenCalledWith(worker.requests[0].message.problem);
    });

    test('a new target drops the old request, and a late answer to it changes nothing', async () => {
        openWindow(talismanRow(1, BLANK));
        aim(ONE);
        aim(OTHER);
        const [first, second] = game.workers[0].requests;
        expect(first.isStopped()).toBe(true);
        expect(second.isStopped()).toBe(false);
        answer(first);
        await settle();
        expect(moveText()).toMatch(/^Working out/);
        answer(second);
        await settle();
        expect(moveText()).toMatch(/^Next: /);
    });

    test('a worker that fails is given up: the page works out the same advice', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        openWindow(talismanRow(1, BLANK));
        aim(ONE);
        const [worker] = game.workers;
        worker.requests[0].resolve({ id: 1, error: 'blocked' });
        await settle();
        vi.runAllTimers();
        expect(moveText()).toMatch(/^Next: /);
        expect(worker.dispose).toHaveBeenCalled();
        // The next target goes straight to the page
        aim(OTHER);
        vi.runAllTimers();
        expect(moveText()).toMatch(/^Next: /);
        expect(worker.requests).toHaveLength(1);
        expect(game.workers).toHaveLength(1);
        warn.mockRestore();
    });

    test('turning the advisor off lets the worker go, and an answer after that draws nothing', async () => {
        openWindow(talismanRow(1, BLANK));
        aim(ONE);
        const [worker] = game.workers;
        feature.disable();
        expect(worker.dispose).toHaveBeenCalledTimes(1);
        answer(worker.requests[0]);
        await settle();
        expect(panel()).toBeNull();
        expect(feature.solutions.size).toBe(0);
        // On again: a worker of its own
        openWindow(talismanRow(1, BLANK));
        vi.advanceTimersByTime(200);
        expect(game.workers).toHaveLength(2);
    });
});
