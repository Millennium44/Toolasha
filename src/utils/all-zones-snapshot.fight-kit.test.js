import { describe, expect, test, vi } from 'vitest';

vi.mock('../core/storage.js', () => ({ default: {} }));

const { fightKitOf, loadoutSignature } = await import('./all-zones-snapshot.js');

const piece = (slot, itemHrid, enhancementLevel = 0) => ({
    itemLocationHrid: `/item_locations/${slot}`,
    itemHrid,
    enhancementLevel,
});
const snapshot = { equipment: [piece('main_hand', '/items/sword', 4)] };
const signed = (...worn) => {
    const fight = fightKitOf(snapshot, snapshot.equipment, {
        worn: new Map(worn.map((item) => [item.itemLocationHrid, item])),
        slotted: [],
        owned: [],
    });
    return loadoutSignature(snapshot, fight.equipment, fight.talismans);
};

describe('the signature of a queued fight', () => {
    test('moves when the gear worn in a blank slot changes', () => {
        expect(signed(piece('ring', '/items/ring', 1))).not.toBe(signed(piece('ring', '/items/ring', 5)));
    });

    test('ignores a worn tool the loadout does not name, and the worn piece it replaces', () => {
        expect(signed(piece('milking_tool', '/items/brush'), piece('main_hand', '/items/club', 8))).toBe(signed());
    });
});
