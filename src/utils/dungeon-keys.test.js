import { describe, test, expect } from 'vitest';
import { DUNGEON_CHEST_ENTRY_KEYS, DUNGEON_CHEST_CHEST_KEYS } from './dungeon-keys.js';

describe('Constellation Temple chests', () => {
    test('the regular chest names the entry key and both chests the chest key', () => {
        expect(DUNGEON_CHEST_ENTRY_KEYS['/items/constellation_chest']).toBe('/items/constellation_entry_key');
        expect(DUNGEON_CHEST_ENTRY_KEYS['/items/constellation_refinement_chest']).toBeUndefined();
        expect(DUNGEON_CHEST_CHEST_KEYS['/items/constellation_chest']).toBe('/items/constellation_chest_key');
        expect(DUNGEON_CHEST_CHEST_KEYS['/items/constellation_refinement_chest']).toBe(
            '/items/constellation_chest_key'
        );
    });
});
