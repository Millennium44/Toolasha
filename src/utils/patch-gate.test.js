import { describe, test, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ clientData: null, testServer: false }));

vi.mock('./bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    dataManager: () => ({ getInitClientData: () => mocks.clientData }),
}));
vi.mock('./game-server.js', () => ({ isTestServer: () => mocks.testServer }));

const { hasPatchGameData, talismansActive } = await import('./patch-gate.js');
const { computeTalismanBonuses } = await import('./talisman-bonuses.js');
const { simBuild, fromCurrentBuild } = await import('./script-version.js');

const TEMPLE = '/actions/combat/constellation_temple';
const patched = { actionDetailMap: { [TEMPLE]: {} } };
const LINES = { '/talisman_modifiers/armor': { hrid: '/talisman_modifiers/armor' } };
const old = { actionDetailMap: { '/actions/combat/chimerical_den': {} } };

beforeEach(() => {
    mocks.testServer = false;
    mocks.clientData = old;
    delete globalThis.GM_info;
});

describe('the patch data marker', () => {
    test('detects the Temple in game data', () => {
        expect(hasPatchGameData(patched)).toBe(true);
        expect(hasPatchGameData(old)).toBe(false);
        expect(hasPatchGameData(null)).toBe(false);
    });
});

describe('stored sim output is stamped with the rules it ran under', () => {
    test('a record without the rules marker is foreign, and talismans add their own', () => {
        globalThis.GM_info = { script: { version: '4.0.0' } };
        expect(simBuild()).toBe('4.0.0+patch');
        expect(fromCurrentBuild({ scriptVersion: '4.0.0' })).toBe(false);
        const record = { scriptVersion: simBuild() };
        expect(fromCurrentBuild(record)).toBe(true);
        mocks.clientData = { ...patched, talismanModifierDetailMap: LINES };
        expect(simBuild()).toBe('4.0.0+patch+tal');
        expect(fromCurrentBuild(record)).toBe(false);
    });

    test('an unknown version stays unknown', () => {
        mocks.clientData = patched;
        expect(simBuild()).toBeNull();
    });
});

describe('talismans follow their own data', () => {
    test('off on live without the line table, on with it or on the test server', () => {
        expect(talismansActive()).toBe(false);
        mocks.clientData = { ...old, talismanModifierDetailMap: {} };
        expect(talismansActive()).toBe(false);
        mocks.clientData = { ...old, talismanModifierDetailMap: LINES };
        expect(talismansActive()).toBe(true);
        mocks.clientData = old;
        mocks.testServer = true;
        expect(talismansActive()).toBe(true);
    });

    test('the bonus calculator runs on live data carrying talismans, not without them', () => {
        const belt = { itemHrid: '/items/talisman_belt', enhancementLevel: 0 };
        const talismans = [{ slotIndex: 0, talismanTypeHrid: '/talisman_types/combat', modifiers: [] }];
        const run = (map) =>
            computeTalismanBonuses({
                talismans,
                belt,
                itemDetailMap: {},
                modifierDetailMap: map,
                enhancementTable: [],
            });
        // gated off: returns the empty result before reading anything
        expect(run({})).toEqual(run(undefined));
        expect(() => run(LINES)).not.toThrow();
    });
});
