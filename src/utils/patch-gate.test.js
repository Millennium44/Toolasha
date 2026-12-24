import { describe, test, expect, beforeEach } from 'vitest';

import { hasPatchGameData } from './patch-gate.js';
import { simBuild, fromCurrentBuild } from './script-version.js';

const patched = { actionDetailMap: { '/actions/combat/constellation_temple': {} } };
const old = { actionDetailMap: { '/actions/combat/chimerical_den': {} } };

beforeEach(() => {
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
    test('the stamp is the same string with no game data at hand, so records written since the patch match', () => {
        globalThis.GM_info = { script: { version: '4.0.0' } };
        expect(simBuild()).toBe('4.0.0+patch+tal');
        expect(fromCurrentBuild({ scriptVersion: '4.0.0+patch+tal' })).toBe(true);
        expect(fromCurrentBuild({ scriptVersion: '4.0.0+patch' })).toBe(false);
        expect(fromCurrentBuild({ scriptVersion: '4.0.0' })).toBe(false);
    });

    test('an unknown version stays unknown', () => {
        expect(simBuild()).toBeNull();
    });
});
