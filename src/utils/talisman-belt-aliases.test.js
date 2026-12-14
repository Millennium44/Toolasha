import { describe, test, expect } from 'vitest';
import { BELT_ITEMS, RENAMED_BELT_ITEMS, TALISMAN_ENHANCEMENT_TABLE } from '../__fixtures__/talisman-bonuses.js';
import {
    withBeltAliases,
    resolveBeltHrid,
    getItemDetailResolved,
    beltLabel,
    otherBeltHrid,
    storeHridsFor,
    sameItemHrid,
    resolveStoredHrid,
} from './talisman-belt-aliases.js';
import { getBeltSlotCount, getTalismanPower } from './talisman-bonuses.js';
import { beltCandidates } from '../features/talismans/talisman-belt-advisor.js';

const OLD = '/items/large_talisman_belt';
const NEW = '/items/orions_belt';

describe('resolveBeltHrid', () => {
    test('keeps an hrid the map has, in either generation', () => {
        expect(resolveBeltHrid(OLD, BELT_ITEMS)).toBe(OLD);
        expect(resolveBeltHrid(NEW, RENAMED_BELT_ITEMS)).toBe(NEW);
    });

    test('an old hrid resolves to the new one when only the new is in the map, and back', () => {
        expect(resolveBeltHrid(OLD, RENAMED_BELT_ITEMS)).toBe(NEW);
        expect(resolveBeltHrid('/items/small_talisman_belt', RENAMED_BELT_ITEMS)).toBe('/items/talisman_belt');
        expect(resolveBeltHrid('/items/dragon_belt', BELT_ITEMS)).toBe('/items/medium_talisman_belt');
    });

    test('an hrid neither generation of the map has stays as it is, and non-belts are untouched', () => {
        expect(resolveBeltHrid(OLD, {})).toBe(OLD);
        expect(resolveBeltHrid('/items/cheese', RENAMED_BELT_ITEMS)).toBe('/items/cheese');
        expect(resolveBeltHrid(null, BELT_ITEMS)).toBeNull();
        expect(resolveBeltHrid(OLD, null)).toBe(OLD);
    });

    test('getItemDetailResolved finds the renamed belt', () => {
        expect(getItemDetailResolved(RENAMED_BELT_ITEMS, OLD).name).toBe("Orion's Belt");
        expect(getItemDetailResolved(BELT_ITEMS, NEW).name).toBe('Large Talisman Belt');
        expect(getItemDetailResolved(BELT_ITEMS, '/items/nothing')).toBeUndefined();
    });
});

describe('beltLabel', () => {
    test('an old-hrid belt against the renamed map is labelled by its real new name, never the 1-slot belt', () => {
        expect(beltLabel(RENAMED_BELT_ITEMS, OLD, 7)).toBe("Orion's Belt +7");
        expect(beltLabel(RENAMED_BELT_ITEMS, '/items/medium_talisman_belt', 0)).toBe('Dragon Belt +0');
        expect(beltLabel(BELT_ITEMS, NEW, 12)).toBe('Large Talisman Belt +12');
    });

    test('a belt neither map generation has reads as unknown, not as a real belt name', () => {
        expect(beltLabel(RENAMED_BELT_ITEMS, '/items/future_belt', 3)).toBe('Unknown belt +3');
        expect(beltLabel(null, OLD, undefined)).toBe('Unknown belt +0');
    });
});

describe('belt readers across the rename', () => {
    test('slots and power read an old-hrid belt against the renamed map, and a new one against the old map', () => {
        const oldBelt = { itemHrid: OLD, enhancementLevel: 10 };
        const newBelt = { itemHrid: NEW, enhancementLevel: 10 };
        for (const map of [BELT_ITEMS, RENAMED_BELT_ITEMS]) {
            expect(getBeltSlotCount(oldBelt, map)).toBe(3);
            expect(getBeltSlotCount(newBelt, map)).toBe(3);
            expect(getTalismanPower(oldBelt, map, TALISMAN_ENHANCEMENT_TABLE)).toBeCloseTo(0.2 + 14.5 * 0.004, 10);
            expect(getTalismanPower(newBelt, map, TALISMAN_ENHANCEMENT_TABLE)).toBeCloseTo(0.2 + 14.5 * 0.004, 10);
        }
    });

    test('belt candidates for a belt saved under the old hrid use the hrid the game lists now', () => {
        const candidates = beltCandidates(
            { hrid: '/items/small_talisman_belt', enhancementLevel: 3 },
            RENAMED_BELT_ITEMS,
            TALISMAN_ENHANCEMENT_TABLE
        );
        const enhance = candidates.filter((c) => c.kind === 'enhance');
        expect(enhance.length).toBeGreaterThan(0);
        expect(enhance.every((c) => c.hrid === '/items/talisman_belt' && c.slots === 1)).toBe(true);
        expect(candidates.filter((c) => c.kind === 'larger').map((c) => c.hrid)).toContain(NEW);
    });
});

describe('stores keyed by item hrid', () => {
    test('a belt has its other name both ways; any other item has none', () => {
        expect(otherBeltHrid('/items/large_talisman_belt')).toBe('/items/orions_belt');
        expect(otherBeltHrid('/items/orions_belt_refined')).toBe('/items/large_talisman_belt_refined');
        expect(otherBeltHrid('/items/cheese')).toBeNull();
        expect(otherBeltHrid(null)).toBeNull();
    });

    test('lookups try the asked hrid first, then the other name', () => {
        expect(storeHridsFor('/items/dragon_belt')).toEqual(['/items/dragon_belt', '/items/medium_talisman_belt']);
        expect(storeHridsFor('/items/cheese')).toEqual(['/items/cheese']);
        expect(storeHridsFor('')).toEqual([]);
        expect(sameItemHrid('/items/small_talisman_belt', '/items/talisman_belt')).toBe(true);
        expect(sameItemHrid('/items/small_talisman_belt', '/items/dragon_belt')).toBe(false);
        expect(sameItemHrid(null, null)).toBe(false);
    });

    test('a stored key resolves to the name a live map holds, keeping +N; a miss stays a miss', () => {
        const live = new Set(['/items/orions_belt', '/items/orions_belt+4', '/items/large_talisman_belt+2']);
        const has = (k) => live.has(k);
        expect(resolveStoredHrid('/items/large_talisman_belt', has)).toBe('/items/orions_belt');
        expect(resolveStoredHrid('/items/large_talisman_belt+4', has)).toBe('/items/orions_belt+4');
        // The map holds the stored name itself: that wins
        expect(resolveStoredHrid('/items/large_talisman_belt+2', has)).toBe('/items/large_talisman_belt+2');
        expect(resolveStoredHrid('/items/medium_talisman_belt', has)).toBe('/items/medium_talisman_belt');
        expect(resolveStoredHrid('/items/cheese', has)).toBe('/items/cheese');
    });
});

describe('withBeltAliases', () => {
    test("adds each stored belt's other name at the same level, and nothing for other items", () => {
        const set = withBeltAliases(['/items/large_talisman_belt+3', '/items/cheese', '/items/dragon_belt']);
        expect([...set].sort()).toEqual(
            [
                '/items/cheese',
                '/items/dragon_belt',
                '/items/large_talisman_belt+3',
                '/items/medium_talisman_belt',
                '/items/orions_belt+3',
            ].sort()
        );
        expect([...withBeltAliases([])]).toEqual([]);
    });
});
