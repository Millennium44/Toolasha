/**
 * Game messages for the combat scenes, built from the captured wire fixtures with this lab's made-up character in the
 * first seat: one fight of a party against the fixture's three monsters.
 */
import { buildNewBattle } from '../../../src/__fixtures__/wire/new-battle.js';
import { buildBattleUpdated } from '../../../src/__fixtures__/wire/battle-updated.js';
import { buildBattleConsumableAbilityUpdated } from '../../../src/__fixtures__/wire/battle-consumable-ability-updated.js';
import { CHARACTER_ID, iso, NAMES, SCENE_NOW } from '../data/scene.js';

export const playerName = (size, seat = 0) =>
    seat === 0 ? (size === 'long' ? NAMES.longCharacter : NAMES.character) : NAMES.members[seat - 1];

export const hitFor = (size) => (size === 'huge' ? 1e12 : 137);

const TICKS = 12;

/** The fight's opening: `seats` players, monsters with room for every hit that follows */
export function newBattle(size, { seats = 3, battleId = 16642 } = {}) {
    const battle = buildNewBattle({ battleId, combatStartTime: iso(SCENE_NOW) });
    const [first] = battle.players;
    battle.players = Array.from({ length: seats }, (_, seat) => {
        const name = playerName(size, seat);
        const player = structuredClone(first);
        player.name = name;
        player.character = { ...player.character, id: CHARACTER_ID + seat, name };
        return player;
    });
    const health = hitFor(size) * 1000;
    for (const monster of battle.monsters) {
        monster.currentHitpoints = monster.maxHitpoints = health;
        if (monster.combatDetails) {
            monster.combatDetails.currentHitpoints = monster.combatDetails.maxHitpoints = health;
        }
    }
    return battle;
}

/**
 * The fight as messages: the opening, then `ticks` rounds in which one seat casts, its hit lands on the first monster
 * and, for the first seat, the game announces the cast.
 */
export function fight(size, { seats = 3, ticks = TICKS, battleId = 16642 } = {}) {
    const opening = newBattle(size, { seats, battleId });
    const health = opening.monsters[0].maxHitpoints;
    const messages = [opening];
    let damage = 0;
    let hits = 0;
    const counters = Array.from({ length: seats }, () => 100);
    for (let tick = 0; tick < ticks; tick++) {
        const seat = tick % seats;
        const shape = buildBattleUpdated(1, { battleId });
        const cast = shape.pMap[0];
        counters[seat]++;
        // First the seat winds up (its counter moves), then its hit lands on the monster
        messages.push({ ...shape, pMap: { [seat]: { ...cast, atkCounter: counters[seat] } }, mMap: {} });
        damage += hitFor(size) * (seat + 1);
        hits++;
        const monster = buildBattleUpdated(0, { battleId }).mMap[2];
        messages.push({
            ...shape,
            pMap: {},
            mMap: { 0: { ...monster, cHP: Math.max(0, health - damage), mHP: health, dmgCounter: hits } },
        });
        if (seat === 0) {
            const announced = buildBattleConsumableAbilityUpdated(tick % 2);
            announced.ability.availableTime = iso(SCENE_NOW + tick * 3000);
            messages.push(announced);
        }
    }
    return messages;
}
