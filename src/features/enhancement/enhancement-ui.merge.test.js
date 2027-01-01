/**
 * @vitest-environment happy-dom
 *
 * The ∑ merge view of the Enhancement Tracker panel: it follows a picked session that is still
 * running, and it can turn the picked sessions into one stored session.
 *
 * The merge view was redrawn on every attempt, but its combined reading never carried a current
 * level (it stayed 0), so the per-level table marked the +0 row whatever level the item stood at
 * and could not show where a run was mid-enhancing; each redraw also threw away the pick-list's
 * scroll position.
 */

import { describe, test, expect, afterEach, beforeEach, vi } from 'vitest';
import { createSession, SessionState, mergeSessions } from './enhancement-session.js';

const game = vi.hoisted(() => ({ sessions: {}, merges: [], plan: null }));

vi.mock('./enhancement-tracker.js', () => ({
    default: {
        getAllSessions: () => game.sessions,
        clearSessions: async () => {
            game.sessions = {};
        },
        planMerge: (ids) => game.plan ?? { ok: false, reason: `no plan for ${ids.join(',')}` },
        mergeSessionsIntoOne: async (ids) => {
            game.merges.push(ids);
            return { ok: true, id: ids[ids.length - 1] };
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ itemDetailMap: { '/items/holy_spatula': { name: 'Holy Spatula' } } }),
        on: () => {},
        off: () => {},
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 1100,
        getSetting: () => false,
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: () => {},
        offSettingChange: () => {},
    },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        register: () => () => {},
    },
}));

vi.mock('../../utils/panel-geometry.js', () => ({
    restoreGeometry: () => Promise.resolve(),
    saveGeometry: () => {},
    markPanelInteracted: () => {},
    saveOpenState: async () => {},
    wasOpen: async () => false,
}));

vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: () => ({ price: null, source: null, estimated: false }),
}));

const { default: enhancementUI } = await import('./enhancement-ui.js');

describe('what Enhancing History opens in the panel', () => {
    beforeEach(() => {
        game.sessions = spatulaRuns();
        enhancementUI.initialize();
    });
    afterEach(() => {
        enhancementUI.cleanup();
        document.body.innerHTML = '';
    });
    const panel = () => document.getElementById('enhancementFloatingUI');
    const ticked = () =>
        [...panel().querySelectorAll('.enh-merge-check')]
            .filter((box) => box.checked)
            .map((box) => box.dataset.sessionId);

    test('openMerge ticks those runs and brings back a hidden, collapsed panel', () => {
        enhancementUI.toggleCollapse();
        enhancementUI.show();
        enhancementUI.toggle();
        expect(panel().style.display).toBe('none');
        enhancementUI.openMerge(['session_7']);
        expect(panel().style.display).toBe('flex');
        expect(enhancementUI.isCollapsed).toBe(false);
        expect(ticked()).toEqual(['session_7']);
        expect(game.merges).toEqual([]);
    });

    test('showSession leaves merge mode and views that run', () => {
        enhancementUI.openMerge(['session_7', 'session_8']);
        enhancementUI.showSession('session_7');
        expect(panel().querySelector('.enh-merge-check')).toBeNull();
        expect(enhancementUI.getCurrentSession().id).toBe('session_7');
    });
});

/** Session #7 (ended at +3) and #8 (running, at +4), as the store holds them */
function spatulaRuns() {
    const seven = createSession('/items/holy_spatula', 'Holy Spatula', 0, 8, 5);
    Object.assign(seven, {
        id: 'session_7',
        state: SessionState.COMPLETED,
        startTime: 1_000_000,
        endTime: 1_600_000,
        lastAttempt: { attemptNumber: 466, level: 3, timestamp: 1_600_000, actionId: 'a7', currentCount: 466 },
        lastUpdateTime: 1_600_000,
        currentLevel: 3,
        totalAttempts: 466,
        totalSuccesses: 200,
        totalFailures: 266,
        attemptsPerLevel: {
            0: { success: 150, fail: 200, blessed: 0, successRate: 150 / 350 },
            3: { success: 50, fail: 66, blessed: 0, successRate: 50 / 116 },
        },
    });
    const eight = createSession('/items/holy_spatula', 'Holy Spatula', 3, 8, 5);
    Object.assign(eight, {
        id: 'session_8',
        startTime: 5_000_000,
        lastUpdateTime: 5_100_000,
        lastAttempt: { attemptNumber: 10, level: 4, timestamp: 5_100_000, actionId: 'a8', currentCount: 10 },
        currentLevel: 4,
        totalAttempts: 1,
        totalSuccesses: 1,
        attemptsPerLevel: { 3: { success: 1, fail: 0, blessed: 0, successRate: 1 } },
    });
    return { seven, eight };
}

/** The level of the highlighted (current) row, or null */
function highlightedLevel() {
    const rows = [...document.querySelectorAll('#enhancementPanelContent table tbody tr')];
    const marked = rows.filter((row) => row.getAttribute('style')?.includes('border-left'));
    return marked.length === 1 ? Number(marked[0].children[0].textContent) : null;
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    enhancementUI.cleanup();
    document.body.innerHTML = '';
    game.sessions = {};
    game.merges = [];
    game.plan = null;
    enhancementUI.mergeMode = false;
    enhancementUI.mergeSelected = new Set();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('the merge view follows a running session', () => {
    test('an attempt redraws it, marks the level the item stands at, and keeps the picks and scroll', () => {
        const { seven, eight } = spatulaRuns();
        game.sessions = { session_7: seven, session_8: eight };
        enhancementUI.mergeMode = true;
        enhancementUI.mergeSelected = new Set(['session_7', 'session_8']);
        enhancementUI.createFloatingUI();
        enhancementUI.updateUI();

        expect(highlightedLevel()).toBe(4);
        const content = document.getElementById('enhancementPanelContent');
        expect(content.textContent).toContain('467');

        content.querySelector('.enh-merge-list').scrollTop = 40;
        content.scrollTop = 120;

        // An attempt lands on #8: +4 → +5. The handler schedules a redraw, as for one session.
        eight.attemptsPerLevel[4] = { success: 1, fail: 0, blessed: 0, successRate: 1 };
        eight.totalAttempts += 1;
        eight.totalSuccesses += 1;
        eight.currentLevel = 5;
        enhancementUI.scheduleUpdate();
        vi.advanceTimersByTime(150);

        expect(content.textContent).toContain('468');
        expect(highlightedLevel()).toBe(5);
        const boxes = [...content.querySelectorAll('.enh-merge-check')];
        expect(boxes.map((box) => box.checked)).toEqual([true, true]);
        expect(content.querySelector('.enh-merge-list').scrollTop).toBe(40);
        expect(content.scrollTop).toBe(120);
    });
});

describe('merging for real', () => {
    test('the merge button appears with two picks and merges after confirmation', async () => {
        const { seven, eight } = spatulaRuns();
        game.sessions = { session_7: seven, session_8: eight };
        game.plan = { ok: true, ordered: [seven, eight], settingsDiffer: false };
        const confirm = vi.fn(() => true);
        vi.stubGlobal('confirm', confirm);

        enhancementUI.mergeMode = true;
        enhancementUI.mergeSelected = new Set(['session_7']);
        enhancementUI.createFloatingUI();
        enhancementUI.updateUI();
        const content = document.getElementById('enhancementPanelContent');
        expect(content.querySelector('.enh-merge-commit')).toBeNull();

        enhancementUI.mergeSelected.add('session_8');
        enhancementUI.updateUI();
        await enhancementUI.commitMerge();

        expect(confirm).toHaveBeenCalledTimes(1);
        expect(confirm.mock.calls[0][0]).toContain('cannot be undone');
        // #7 ran +0 to +3, #8 picked it up there and stands at +4
        expect(confirm.mock.calls[0][0]).toContain('They continue one another: +0 → +3 → +4.');
        expect(game.merges).toEqual([['session_7', 'session_8']]);
        expect(enhancementUI.mergeMode).toBe(false);
    });

    test('declining the confirmation merges nothing', async () => {
        const { seven, eight } = spatulaRuns();
        game.sessions = { session_7: seven, session_8: eight };
        game.plan = { ok: true, ordered: [seven, eight], settingsDiffer: true };
        const confirm = vi.fn(() => false);
        vi.stubGlobal('confirm', confirm);
        enhancementUI.mergeSelected = new Set(['session_7', 'session_8']);

        await enhancementUI.commitMerge();
        expect(confirm.mock.calls[0][0]).toContain("keeps the most recent one's (+8, protect from +5)");
        expect(game.merges).toEqual([]);
    });

    test('a refused merge says why and asks nothing', async () => {
        const alert = vi.fn();
        const confirm = vi.fn();
        vi.stubGlobal('alert', alert);
        vi.stubGlobal('confirm', confirm);
        game.plan = { ok: false, reason: 'Only sessions for the same item can be merged.' };
        enhancementUI.mergeSelected = new Set(['a', 'b']);

        await enhancementUI.commitMerge();
        expect(alert).toHaveBeenCalledWith('Only sessions for the same item can be merged.');
        expect(confirm).not.toHaveBeenCalled();
    });
});

describe('runs protected by different items', () => {
    test('the confirmation warns, and the cost breakdown lists each item', async () => {
        const { seven, eight } = spatulaRuns();
        game.plan = { ok: true, ordered: [seven, eight], settingsDiffer: false, protectionItemsDiffer: true };
        const confirm = vi.fn(() => false);
        vi.stubGlobal('confirm', confirm);
        enhancementUI.mergeSelected = new Set(['session_7', 'session_8']);
        await enhancementUI.commitMerge();
        expect(confirm.mock.calls[0][0]).toContain('different protection items');

        const html = enhancementUI.generateMaterialCostsHTML({
            id: 'session_8',
            materialCosts: {},
            coinCost: 0,
            protectionCost: 62000,
            protectionCount: 14,
            protectionItemHrid: '/items/holy_spatula',
            protectionBreakdown: {
                '/items/mirror_of_protection': { count: 12, totalCost: 12000 },
                '/items/holy_spatula': { count: 2, totalCost: 50000 },
            },
        });
        const box = document.createElement('div');
        box.innerHTML = html;
        const rows = [...box.querySelectorAll('.enh-protection-row')].map((row) =>
            row.textContent.replace(/\s+/g, ' ')
        );
        expect(rows).toHaveLength(2);
        expect(rows[0]).toContain('(12×)');
        expect(rows[1]).toContain('Holy Spatula (2×)');
    });
});

describe('a merged session', () => {
    const legs = [
        {
            sessionId: 'session_7',
            startLevel: 0,
            targetLevel: 3,
            predictions: { expectedAttempts: 400, expectedProtections: 10 },
            attempts: 400,
        },
        {
            sessionId: 'session_8',
            startLevel: 3,
            targetLevel: 8,
            predictions: { expectedAttempts: 100, expectedProtections: 2 },
            attempts: 225,
        },
    ];

    test('the confirmation says the forecast is rebuilt per level and not calibrated', async () => {
        const { seven, eight } = spatulaRuns();
        game.plan = { ok: true, ordered: [seven, eight], settingsDiffer: false, protectFromDiffers: false };
        const confirm = vi.fn(() => false);
        vi.stubGlobal('confirm', confirm);
        enhancementUI.mergeSelected = new Set(['session_7', 'session_8']);
        await enhancementUI.commitMerge();
        expect(confirm.mock.calls[0][0]).toContain("rebuilt from each run's own prediction");
        expect(confirm.mock.calls[0][0]).toContain('weighted by the attempts each made at that level');
        expect(confirm.mock.calls[0][0]).toContain('not used for prediction calibration');
        expect(confirm.mock.calls[0][0]).not.toContain('shows no expected');
    });

    test('shows the summed expected figures and the factor against all attempts, with no percentile', () => {
        const { eight } = spatulaRuns();
        const merged = {
            ...eight,
            predictions: null,
            mergedFrom: ['session_7'],
            legPredictions: legs,
            totalAttempts: 625,
            protectionCount: 6,
            state: SessionState.COMPLETED,
            currentLevel: 8,
        };
        const box = document.createElement('div');
        box.innerHTML = enhancementUI.generateSessionHTML(merged);
        const text = box.textContent.replace(/\s+/g, ' ');
        expect(text).toContain('Expected Attempts: 500');
        expect(text).toContain('Expected Prots: 12');
        // 625 / 500 and 6 / 12
        expect(text).toContain('Attempt Factor: 1.25x');
        expect(text).toContain('Prot Factor: 0.50x');
        expect(text).not.toContain('of runs take that many');
        expect(box.querySelector('.enh-merged-runs')).toBeNull();
        expect(text).not.toContain('(merged runs differ)');
    });

    test('shows a weighted Pred % per level and the rebuilt climb, with the weighting in the hover', () => {
        const { eight } = spatulaRuns();
        const rates = (a, b) => [{ actualRate: a }, { actualRate: b }];
        const leg = (id, start, rateAt0, tally, exact, part) => ({
            sessionId: id,
            startLevel: start,
            targetLevel: 2,
            protectFrom: 0,
            attempts: Object.values(tally).reduce((sum, n) => sum + n, 0),
            levelAttempts: tally,
            predictions: {
                expectedAttempts: Math.round(exact),
                expectedAttemptsExact: exact,
                expectedProtections: 0,
                levelExpectations: part,
                successRates: rates(rateAt0, 50),
            },
        });
        const merged = {
            ...eight,
            startLevel: 0,
            targetLevel: 2,
            currentLevel: 2,
            state: SessionState.COMPLETED,
            predictions: null,
            mergedFrom: ['session_7'],
            // +0 → +2: the first run forecast 10 attempts (4 to reach +1), the second 12 (6 to reach +1)
            legPredictions: [
                leg('a', 0, 40, { 0: 3, 1: 1 }, 10, { 1: [4, 0] }),
                leg('b', 0, 20, { 0: 1, 1: 3 }, 12, { 1: [6, 0] }),
            ],
            totalAttempts: 8,
            attemptsPerLevel: {
                0: { success: 2, fail: 2, blessed: 0, successRate: 0.5 },
                1: { success: 2, fail: 2, blessed: 0, successRate: 0.5 },
            },
        };
        const box = document.createElement('div');
        box.innerHTML = enhancementUI.generateSessionHTML(merged);
        const cells = [...box.querySelectorAll('tbody tr')].map((row) =>
            [...row.querySelectorAll('td')].map((td) => td.textContent.trim())
        );
        // Level 1 (top row) predicted 50% by both; level 0: (3 × 40 + 1 × 20) / 4 = 35%
        expect(cells.find((row) => row[0] === '0')[4]).toBe('35.0%');
        expect(cells.find((row) => row[0] === '1')[4]).toBe('50.0%');
        // Step +0 → +1: (3 × 4 + 1 × 6) / 4 = 4.5; step +1 → +2: (1 × 6 + 3 × 6) / 4 = 6 → 10.5 → 11 (rounds up)
        const text = box.textContent.replace(/\s+/g, ' ');
        expect(text).toContain('Expected Attempts: 11');
        expect(box.querySelector('.enh-summed-predictions').getAttribute('title')).toContain('+0 to +2');
        expect(box.querySelector('th[title]').getAttribute('title')).toContain('weighted by the attempts');
    });

    test('a session stored before every leg was kept shows a dash, not a wrong sum', () => {
        const { eight } = spatulaRuns();
        // Legs cover 400 of its 625 attempts: one leg was never banked
        const old = {
            ...eight,
            predictions: null,
            mergedFrom: ['session_7'],
            legPredictions: [legs[0]],
            totalAttempts: 625,
        };
        const box = document.createElement('div');
        box.innerHTML = enhancementUI.generateSessionHTML(old);
        expect(box.querySelector('.enh-merged-runs').textContent).toContain('—');
        expect(box.textContent).not.toContain('Attempt Factor');
    });

    test('a resumed, non-merged multi-leg session shows its summed figures and cost comparison', () => {
        const { eight } = spatulaRuns();
        const resumed = {
            ...eight,
            state: SessionState.COMPLETED,
            currentLevel: 8,
            targetLevel: 8,
            predictions: legs[1].predictions,
            legPredictions: [legs[0]],
            segmentStartLevel: 3,
            extensionBaseline: { totalAttempts: 400 },
            totalAttempts: 625,
            totalCost: 1000,
            materialCosts: { '/items/x': { count: 625, totalCost: 1000 } },
        };
        const box = document.createElement('div');
        box.innerHTML = enhancementUI.generateSessionHTML(resumed);
        const text = box.textContent.replace(/\s+/g, ' ');
        expect(text).toContain('Expected Attempts: 500');
        expect(text).toContain('Attempt Factor: 1.25x');
        expect(text).toContain('Expected Cost:');
        expect(text).not.toContain('of runs take that many');
    });

    test('a resumed session with a live leg shows the weighted Pred %, not only the live leg rates', () => {
        const { eight } = spatulaRuns();
        const forecast = (rate) => ({
            expectedAttempts: 10,
            expectedAttemptsExact: 10,
            expectedProtections: 0,
            levelExpectations: { 1: [4, 0] },
            successRates: [{ actualRate: rate }, { actualRate: 50 }],
        });
        const resumed = {
            ...eight,
            startLevel: 0,
            targetLevel: 2,
            currentLevel: 1,
            state: SessionState.TRACKING,
            // The live leg is predicted on stats that now give 20% at +0; the banked one gave 40%
            predictions: forecast(20),
            legPredictions: [
                {
                    sessionId: 'session_8',
                    startLevel: 0,
                    targetLevel: 2,
                    protectFrom: 0,
                    attempts: 3,
                    levelAttempts: { 0: 3 },
                    predictions: forecast(40),
                },
            ],
            segmentStartLevel: 0,
            extensionBaseline: { totalAttempts: 3, protectionCount: 0 },
            totalAttempts: 4,
            attemptsPerLevel: { 0: { success: 2, fail: 2, blessed: 0, successRate: 0.5 } },
        };
        const box = document.createElement('div');
        box.innerHTML = enhancementUI.generateSessionHTML(resumed);
        const cells = [...box.querySelectorAll('tbody tr')].map((row) =>
            [...row.querySelectorAll('td')].map((td) => td.textContent.trim())
        );
        // (3 x 40 + 1 x 20) / 4 = 35, not the live leg's 20
        expect(cells.find((row) => row[0] === '0')[4]).toBe('35.0%');
    });

    test('the combined view shows no attempt factor when a picked run has no forecast', () => {
        const forecast = { expectedAttempts: 100, expectedProtections: 0 };
        const run = (id, predictions) => ({
            ...createSession('/items/holy_spatula', 'Holy Spatula', 0, 5, 0),
            id,
            state: SessionState.COMPLETED,
            totalAttempts: 100,
            predictions,
        });
        const box = document.createElement('div');
        box.innerHTML = enhancementUI.generateMergedSummaryHTML(
            mergeSessions([run('a', forecast), run('b', forecast)])
        );
        expect(box.textContent.replace(/\s+/g, ' ')).toContain('Attempt Factor: 1.00x');

        // 200 attempts against the 100 one run forecast would read 2.00x: half of them have no forecast
        box.innerHTML = enhancementUI.generateMergedSummaryHTML(mergeSessions([run('a', forecast), run('b', null)]));
        expect(box.textContent).not.toContain('Attempt Factor');
        expect(box.textContent).not.toContain('Expected Attempts');
    });

    test('a leg with no prediction leaves nothing honest to sum', () => {
        const { eight } = spatulaRuns();
        const merged = {
            ...eight,
            predictions: null,
            mergedFrom: ['session_7'],
            legPredictions: [{ sessionId: 'session_7', predictions: null }, legs[1]],
        };
        const box = document.createElement('div');
        box.innerHTML = enhancementUI.generateSessionHTML(merged);
        expect(box.querySelector('.enh-merged-runs')).not.toBeNull();
        expect(box.textContent).not.toContain('Attempt Factor');
    });

    test('with mixed protect-from levels the Prot row says so too', () => {
        const { eight } = spatulaRuns();
        const merged = { ...eight, predictions: null, mergedFrom: ['session_7'], mixedProtection: true };
        const box = document.createElement('div');
        box.innerHTML = enhancementUI.generateSessionHTML(merged);
        expect(box.textContent).toContain('(merged runs differ)');
        expect(box.querySelector('.enh-merged-runs')).not.toBeNull();
    });
});
