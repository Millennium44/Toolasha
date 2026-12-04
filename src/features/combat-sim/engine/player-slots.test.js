/**
 * The game has three food and three drink slots in combat. The sim's editor and paste paths stop
 * at three, but a player DTO built or edited by hand could carry a fourth, and the engine used to
 * fight with every entry it was handed (a hand-edited run once gave a character Dragon Scale
 * Coffee as a fourth drink).
 */
import { describe, test, expect, afterEach } from 'vitest';

import { setGameData } from './game-data.js';
import Player from './player.js';
import { COFFEE, gameData } from './dragon-planet.fixture.js';

/** A bare player DTO with the given food and drink lists. */
function dto(food, drinks) {
    return {
        hrid: 'p1',
        staminaLevel: 100,
        intelligenceLevel: 100,
        attackLevel: 100,
        meleeLevel: 100,
        defenseLevel: 100,
        rangedLevel: 1,
        magicLevel: 1,
        equipment: {},
        food,
        drinks,
        abilities: [null, null, null, null],
        houseRooms: {},
        debuffOnLevelGap: 0,
    };
}

describe('consumable slots', () => {
    afterEach(() => setGameData(null));

    test('a fourth drink or food in the DTO is not used', () => {
        setGameData(gameData({ live: true }));
        const coffee = { hrid: COFFEE, triggers: null };
        const player = Player.createFromDTO(dto([null, null, null, coffee], [null, null, null, coffee]));
        expect(player.drinks).toHaveLength(3);
        expect(player.food).toHaveLength(3);
        expect(player.drinks.every((d) => d === null)).toBe(true);
    });

    test('a list of three or fewer keeps its length', () => {
        setGameData(gameData({ live: true }));
        const player = Player.createFromDTO(dto([null, null], [null, null, null]));
        expect(player.drinks).toHaveLength(3);
        expect(player.food).toHaveLength(2);
    });
});
