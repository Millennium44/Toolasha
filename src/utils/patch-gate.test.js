import { describe, test, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ clientData: null, testServer: false }));

vi.mock('../core/data-manager.js', () => ({ default: { getInitClientData: () => mocks.clientData } }));
vi.mock('./game-server.js', () => ({ isTestServer: () => mocks.testServer }));

const { patchRulesActive, hasPatchGameData } = await import('./patch-gate.js');
const { scaledDropRate } = await import('./combat-drop-model.js');
const { multipliesActionExperience } = await import('./action-experience.js');
const { skillingChallengeBaseRate, challengeSuccessFromTotals } = await import('./skilling-success.js');
const { simBuild, fromCurrentBuild } = await import('./script-version.js');

const TEMPLE = '/actions/combat/constellation_temple';
const patched = { actionDetailMap: { [TEMPLE]: {} } };
const old = { actionDetailMap: { '/actions/combat/chimerical_den': {} } };

beforeEach(() => {
    mocks.testServer = false;
    mocks.clientData = old;
    delete globalThis.GM_info;
});

describe('the patch gate', () => {
    test('detects the Temple in game data', () => {
        expect(hasPatchGameData(patched)).toBe(true);
        expect(hasPatchGameData(old)).toBe(false);
        expect(hasPatchGameData(null)).toBe(false);
    });

    test('live on old data is off; live on patched data and the test server are on', () => {
        expect(patchRulesActive()).toBe(false);
        mocks.clientData = patched;
        expect(patchRulesActive()).toBe(true);
        mocks.clientData = null;
        mocks.testServer = true;
        expect(patchRulesActive()).toBe(true);
    });
});

describe('every gate of the 12-04 patch follows it', () => {
    test('old rules', () => {
        expect(scaledDropRate(0.1, 0, 5)).toBeCloseTo(0.15, 9);
        expect(multipliesActionExperience('/action_types/foraging')).toBe(false);
        expect(skillingChallengeBaseRate()).toBe(0.8);
        expect(challengeSuccessFromTotals({ skillingChallengeSuccess: 0.02 }, 'foraging')).toBe(0);
    });

    test('patched live data', () => {
        mocks.clientData = patched;
        expect(scaledDropRate(0.1, 0, 5)).toBeCloseTo(0.2, 9);
        expect(multipliesActionExperience('/action_types/foraging')).toBe(true);
        expect(multipliesActionExperience('/action_types/combat')).toBe(false);
        expect(skillingChallengeBaseRate()).toBe(0.7);
        expect(challengeSuccessFromTotals({ skillingChallengeSuccess: 0.02 }, 'foraging')).toBe(0.02);
    });
});

describe('stored sim output is stamped with the rules it ran under', () => {
    test('a result stored under the old rules is foreign once the patch data arrives', () => {
        globalThis.GM_info = { script: { version: '4.0.0' } };
        const stamp = simBuild();
        expect(stamp).toBe('4.0.0');
        const record = { scriptVersion: stamp };
        expect(fromCurrentBuild(record)).toBe(true);
        mocks.clientData = patched;
        expect(simBuild()).toBe('4.0.0+patch');
        expect(fromCurrentBuild(record)).toBe(false);
        expect(fromCurrentBuild({ scriptVersion: simBuild() })).toBe(true);
    });

    test('an unknown version stays unknown', () => {
        mocks.clientData = patched;
        expect(simBuild()).toBeNull();
    });
});
