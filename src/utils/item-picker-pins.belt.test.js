import { describe, test, expect } from 'vitest';
import { togglePin, orderTiles, isPinned, pinRanks } from './item-picker-pins.js';

const OLD = '/items/large_talisman_belt';
const NEW = '/items/orions_belt';
const tile = (hrid) => ({ hrid });
const hridOf = (t) => t.hrid;

describe('item picker pins across the 2026-12-13 belt rename', () => {
    test('a belt pinned under its old hrid is pinned under the new one', () => {
        expect(isPinned([OLD], NEW)).toBe(true);
        expect(isPinned([NEW], OLD)).toBe(true);
        expect(isPinned([OLD], '/items/dragon_belt')).toBe(false);
    });

    test('toggling the new name unpins the old-name pin instead of pinning twice', () => {
        const pins = { enhance: ['/items/sword', OLD] };
        expect(togglePin(pins, 'enhance', NEW)).toEqual({ enhance: ['/items/sword'] });
        expect(togglePin({ enhance: ['/items/sword'] }, 'enhance', NEW)).toEqual({ enhance: ['/items/sword', NEW] });
    });

    test('a tile under the new name sorts to the front at the old-name pin position', () => {
        const tiles = [tile('/items/a'), tile(NEW), tile('/items/b'), tile('/items/c')];
        const out = orderTiles(tiles, ['/items/c', OLD], hridOf).map(hridOf);
        expect(out).toEqual(['/items/c', NEW, '/items/a', '/items/b']);
        expect(pinRanks([OLD]).get(NEW)).toBe(0);
    });
});

describe('mergePins across the belt rename', () => {
    test('a pin held in memory under the other belt name is not added beside the stored one', async () => {
        const { mergePins } = await import('./item-picker-pins.js');
        expect(mergePins({ enhance: [OLD] }, { enhance: [NEW, '/items/x'] })).toEqual({ enhance: [OLD, '/items/x'] });
    });
});
