import { describe, expect, test, vi, beforeEach } from 'vitest';

const game = vi.hoisted(() => ({ actions: null }));

vi.mock('../core/data-manager.js', () => ({
    default: { getCurrentActions: () => game.actions },
}));

import { liveRunSeconds } from './combat-run-clock.js';

const START = '2026-12-12T10:00:00Z';
const START_MS = new Date(START).getTime();
const FIGHT = { actionHrid: '/actions/combat/fly', isDone: false, ordinal: 1 };
const CRAFT = { actionHrid: '/actions/cheesesmithing/cheese', isDone: false, ordinal: 1 };

// The last battle message came 600 s into the run
const data = { combatStartTime: START, timestamp: START_MS + 600_000, durationSeconds: 590 };

describe('liveRunSeconds', () => {
    beforeEach(() => {
        game.actions = null;
    });

    test('runs to now while a combat action is running', () => {
        game.actions = [FIGHT];
        expect(liveRunSeconds(data, START_MS + 900_000)).toBe(900);
    });

    test('freezes at the last battle once nothing in combat is running, however long the tab stays open', () => {
        game.actions = [CRAFT];
        expect(liveRunSeconds(data, START_MS + 900_000)).toBe(600);
        expect(liveRunSeconds(data, START_MS + 9_000_000)).toBe(600);
        game.actions = [];
        expect(liveRunSeconds(data, START_MS + 9_000_000)).toBe(600);
    });

    test('a combat action queued behind a running craft is not being fought', () => {
        game.actions = [CRAFT, { ...FIGHT, ordinal: 2 }];
        expect(liveRunSeconds(data, START_MS + 900_000)).toBe(600);
    });

    test('resumes at once when fighting starts again', () => {
        game.actions = [CRAFT];
        expect(liveRunSeconds(data, START_MS + 900_000)).toBe(600);
        game.actions = [FIGHT];
        expect(liveRunSeconds(data, START_MS + 905_000)).toBe(905);
    });

    test('an action list that has not loaded cannot say, so the clock runs to now', () => {
        game.actions = null;
        expect(liveRunSeconds(data, START_MS + 900_000)).toBe(900);
    });

    test('a snapshot with no start time or no stamp falls back to what it recorded', () => {
        game.actions = [CRAFT];
        expect(liveRunSeconds({ durationSeconds: 590 }, START_MS + 900_000)).toBe(590);
        expect(liveRunSeconds({ combatStartTime: START, durationSeconds: 590 }, START_MS + 900_000)).toBe(900);
        expect(liveRunSeconds(null)).toBe(0);
    });
});
