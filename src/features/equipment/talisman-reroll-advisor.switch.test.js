/** @vitest-environment happy-dom */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { ORB_ITEMS, REROLL_MODIFIERS, TALISMAN_INFO } from '../../__fixtures__/talisman-reroll.js';

const game = vi.hoisted(() => ({ characterId: 1, talismans: [] }));

vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => true,
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => game.characterId,
        getCharacterTalismans: () => game.talismans,
        getInitClientData: () => ({
            talismanInfo: TALISMAN_INFO,
            talismanModifierDetailMap: REROLL_MODIFIERS,
            itemDetailMap: ORB_ITEMS,
        }),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: () => ({ price: null, source: null, estimated: false }),
}));

const { default: feature, setRerollTarget } = await import('./talisman-reroll-advisor.js');

const M = (name) => `/talisman_modifiers/${name}`;

beforeEach(() => {
    vi.useFakeTimers();
    game.characterId = 1;
    game.talismans = [{ id: 7 }];
});

afterEach(() => {
    feature.disable();
    feature.targets = new Map();
    feature.needs = new Map();
    vi.useRealTimers();
});

describe('targets across a character switch', () => {
    test('disable and initialize keep each character’s targets, and never show one character’s to another', () => {
        feature.initialize();
        expect(setRerollTarget(7, [{ hrid: M('armor'), minGrade: 2 }], 1)).toBe(true);

        // A character switch runs disable(), then initializes for whoever is next
        feature.disable();
        game.characterId = 2;
        feature.initialize();
        expect(feature.getTargets({ id: 7 })).toEqual([]);
        expect(feature.getNeed({ id: 7 })).toBeNull();
        setRerollTarget(7, [{ hrid: M('melee_evasion'), minGrade: 1 }]);

        feature.disable();
        game.characterId = 1;
        feature.initialize();
        expect(feature.getTargets({ id: 7 })).toEqual([{ hrid: M('armor'), minGrade: 2 }]);
        expect(feature.getNeed({ id: 7 })).toBe(1);
    });
});
