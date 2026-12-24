import { describe, test, expect, vi } from 'vitest';

import { afterPatchData, beforePatchData, savedBuild, stampFor } from '../../__fixtures__/labyrinth-rules.js';
import { summarizePool } from './labyrinth-replay-check.js';
import {
    RULE_CHANGES,
    copyRulesStamp,
    countingRules,
    dataBuiltAt,
    labyrinthRulesNow,
    leftOutText,
    poolRulesReader,
    rulesOf,
    rulesServer,
    rulesStamp,
    splitByRules,
    stampCurrentFights,
} from './labyrinth-rules.js';

const LIVE_PATCH_AT = RULE_CHANGES[0].live[1];
const AFTER = LIVE_PATCH_AT + 86_400_000;
const LIVE = 'www.milkywayidle.com';
const TEST = 'test.milkywayidle.com';
const CYCLOPS = '/monsters/cyclops';

const now = (clientData = afterPatchData(), hostname = LIVE, at = AFTER) =>
    labyrinthRulesNow(clientData, { hostname, at });
const fight = (startedAt, over = {}) => ({
    monsterHrid: CYCLOPS,
    seconds: 60,
    battleStartedAt: startedAt,
    resolvedAt: startedAt + 60_000,
    ...over,
});
const build = savedBuild;
const NEXT = '2026-12-30T10:00:00.123456789Z';

describe('the server a page is on', () => {
    test('the CN address is the live server, and an unknown host is neither', () => {
        expect(rulesServer(LIVE)).toBe('live');
        expect(rulesServer('www.milkywayidlecn.com')).toBe('live');
        expect(rulesServer(TEST)).toBe('test');
        expect(rulesServer('shykai.github.io')).toBeNull();
        expect(rulesServer('')).toBeNull();
    });
});

describe('fights recorded before they were stamped', () => {
    test.each([
        ['ended before the patch', LIVE_PATCH_AT - 120_000, 'older'],
        ['spans the restart', LIVE_PATCH_AT - 30_000, 'unknown'],
        ['started with the patch', LIVE_PATCH_AT, 'current'],
    ])('on live, one that %s', (_name, startedAt, verdict) => {
        expect(rulesOf(fight(startedAt), now())).toBe(verdict);
        expect(rulesOf(fight(startedAt), now(afterPatchData(), 'milkywayidlecn.com'))).toBe(verdict);
    });

    test('one with an end and no start is dated by its length, and one with no time at all is unknown', () => {
        const ended = (at) => ({ monsterHrid: CYCLOPS, seconds: 60, resolvedAt: at });
        expect(rulesOf(ended(LIVE_PATCH_AT + 30_000), now())).toBe('unknown');
        expect(rulesOf(ended(LIVE_PATCH_AT + 90_000), now())).toBe('current');
        expect(rulesOf({ monsterHrid: CYCLOPS, seconds: 60 }, now())).toBe('unknown');
    });

    test('one older than the loaded data may have been fought before a later change to it', () => {
        const later = afterPatchData({ versionTimestamp: new Date(AFTER).toISOString() });
        expect(rulesOf(fight(LIVE_PATCH_AT + 60_000), now(later))).toBe('unknown');
    });

    test('the test server’s are unknown between its first patch and its last', () => {
        const at = (date) => rulesOf(fight(Date.parse(date)), now(afterPatchData(), TEST));
        expect(at('2026-12-03T12:00:00Z')).toBe('older');
        expect(at('2026-12-04T12:00:00Z')).toBe('unknown');
        expect(at('2026-12-14T12:00:00Z')).toBe('unknown');
        expect(at('2026-12-22T23:00:00Z')).toBe('unknown');
        expect(at('2026-12-25T00:00:00Z')).toBe('current');
    });

    test('a page that is not the game places none of them', () => {
        expect(rulesOf(fight(LIVE_PATCH_AT - 120_000), now(afterPatchData(), 'localhost'))).toBe('unknown');
    });
});

describe('stamped fights', () => {
    test('one is current while the same data is loaded, and older once the patch is in', () => {
        const row = fight(LIVE_PATCH_AT - 120_000, { rules: stampFor(beforePatchData(), { monsterHrid: CYCLOPS }) });
        expect(rulesOf(row, now(beforePatchData(), LIVE, LIVE_PATCH_AT - 60_000))).toBe('current');
        expect(rulesOf(row, now())).toBe('older');
    });

    test('a tab still on its old data after the restart stamps what it saw, and the fight is unknown', () => {
        const stamp = {
            ...stampFor(beforePatchData(), { monsterHrid: CYCLOPS }),
            server: 'live',
        };
        expect(rulesOf(fight(AFTER, { rules: stamp }), now())).toBe('unknown');
        expect(now(beforePatchData())).toMatchObject({ stale: true, era: null });
        expect(rulesOf(fight(AFTER, { rules: stampFor(afterPatchData()) }), now(beforePatchData()))).toBe('unknown');
    });

    test('a new data build that changes nothing the fight used does not split the pool', () => {
        const row = fight(AFTER, {
            replayInputs: build(),
            rules: stampFor(afterPatchData(), { monsterHrid: CYCLOPS, replayInputs: build() }),
        });
        const next = afterPatchData({ versionTimestamp: NEXT });
        next.itemDetailMap['/items/new_hat'] = { equipmentDetail: { combatStats: { armor: 1 } } };
        next.combatMonsterDetailMap[CYCLOPS].name = 'The Cyclops';
        next.abilityDetailMap['/abilities/smack'].description = 'Reworded';
        expect(rulesOf(row, now(next))).toBe('current');
    });

    test.each([
        ['the monster', (data) => (data.combatMonsterDetailMap[CYCLOPS].combatDetails.maxHitpoints = 1500)],
        ['its ability', (data) => (data.abilityDetailMap['/abilities/smack'].abilityEffects[0].damageRatio = 0.7)],
        [
            'the gear',
            (data) => (data.itemDetailMap['/items/gobo_stabber'].equipmentDetail.combatStats.stabAccuracy = 1),
        ],
        ['a crate', (data) => (data.labyrinthCrateDetailMap['/items/advanced_coffee_crate'][0].flatBoost = 12)],
        ['a house room', (data) => (data.houseRoomDetailMap['/house_rooms/armory'].actionBuffs[0].flatBoost = 2)],
        [
            'a talisman',
            (data) => (data.talismanModifierDetailMap['/talisman_modifiers/ability_damage'].gradeValues[3] = 1),
        ],
        [
            'a trigger',
            (data) => (data.combatTriggerDependencyDetailMap['/combat_trigger_dependencies/self'].isMultiTarget = true),
        ],
        ['your ability', (data) => (data.abilityDetailMap['/abilities/puncture'].abilityEffects[0].damageRatio = 1)],
    ])('a data-only patch to %s does, with no new game version', (_name, change) => {
        const row = fight(AFTER, {
            replayInputs: build(),
            rules: stampFor(afterPatchData(), { monsterHrid: CYCLOPS, replayInputs: build() }),
        });
        const next = afterPatchData({ versionTimestamp: NEXT });
        change(next);
        expect(rulesOf(row, now(next))).toBe('earlierVersion');
    });

    test('a belt saved under its old name is checked by the numbers of the renamed one', () => {
        const withBelt = (power, versionTimestamp) => {
            const data = afterPatchData(versionTimestamp ? { versionTimestamp } : {});
            data.itemDetailMap['/items/orions_belt'] = {
                hrid: '/items/orions_belt',
                equipmentDetail: { type: '/equipment_types/belt', combatStats: { talismanPower: power } },
            };
            return data;
        };
        const worn = build();
        worn.playerDTO.equipment = {
            ...worn.playerDTO.equipment,
            '/equipment_types/belt': { hrid: '/items/large_talisman_belt', enhancementLevel: 5 },
        };
        const row = fight(AFTER, {
            replayInputs: worn,
            rules: stampFor(withBelt(0.2), { monsterHrid: CYCLOPS, replayInputs: worn }),
        });
        expect(rulesOf(row, now(withBelt(0.2, NEXT)))).toBe('current');
        expect(rulesOf(row, now(withBelt(0.8, NEXT)))).toBe('earlierVersion');
    });

    test('when a monster uses its ability is a rule too', () => {
        const rules = stampFor(afterPatchData(), { monsterHrid: CYCLOPS, replayInputs: build() });
        const next = afterPatchData({ versionTimestamp: NEXT });
        next.abilityDetailMap['/abilities/smack'].defaultCombatTriggers = [{ value: 5 }];
        expect(rulesOf(fight(AFTER, { rules, replayInputs: build() }), now(next))).toBe('earlierVersion');
    });

    test('a fight stamped without its build goes by the release and the monster', () => {
        const row = fight(AFTER, { rules: stampFor(afterPatchData(), { monsterHrid: CYCLOPS }) });
        const next = afterPatchData({ versionTimestamp: NEXT });
        expect(rulesOf(row, now(next))).toBe('current');
        next.combatMonsterDetailMap[CYCLOPS].combatDetails.maxHitpoints = 1500;
        expect(rulesOf(row, now({ ...next }))).toBe('earlierVersion');
    });

    test.each([
        [
            'a trigger row neither side uses',
            (data) => {
                data.combatTriggerDependencyDetailMap['/combat_trigger_dependencies/all_enemies'].isMultiTarget = false;
            },
        ],
        [
            'a talisman line’s place in the reroll',
            (data) => {
                data.talismanModifierDetailMap['/talisman_modifiers/ability_damage'].weight = 3;
            },
        ],
        [
            'a house room not built',
            (data) => {
                data.houseRoomDetailMap['/house_rooms/gym'].actionBuffs[0].flatBoost = 9;
            },
        ],
    ])('a change to %s keeps the fight', (_name, change) => {
        const rules = stampFor(afterPatchData(), { monsterHrid: CYCLOPS, replayInputs: build() });
        const next = afterPatchData({ versionTimestamp: NEXT });
        change(next);
        expect(rulesOf(fight(AFTER, { rules, replayInputs: build() }), now(next))).toBe('current');
    });

    test('a running count starts again with the monster’s numbers and not with gear nobody wore', () => {
        const key = (data) => countingRules(now(data)).keyFor(CYCLOPS);
        const next = () => afterPatchData({ versionTimestamp: NEXT });
        const added = next();
        added.itemDetailMap['/items/new_sword'] = { equipmentDetail: { combatStats: { stabAccuracy: 2 } } };
        added.abilityDetailMap['/abilities/new_cast'] = { manaCost: 1 };
        expect(key(added)).toBe(key(afterPatchData()));

        const monster = next();
        monster.combatMonsterDetailMap[CYCLOPS].combatDetails.maxHitpoints = 1500;
        expect(key(monster)).not.toBe(key(afterPatchData()));
    });

    test('a new game version does where the numbers cannot all be compared, and not where all of them agree', () => {
        const release = now(afterPatchData({ gameVersion: 'v1.20270115.0', versionTimestamp: NEXT }));
        const stamped = (replayInputs) =>
            fight(AFTER, { replayInputs, rules: stampFor(afterPatchData(), { monsterHrid: CYCLOPS, replayInputs }) });
        expect(rulesOf(stamped(build()), release)).toBe('current');
        expect(rulesOf(stamped(null), release)).toBe('earlierVersion');
        expect(rulesOf({ ...stamped(build()), replayInputs: null }, release)).toBe('earlierVersion');
    });

    test('nor does one with the very same data', () => {
        const row = fight(AFTER, { rules: stampFor(afterPatchData(), { monsterHrid: CYCLOPS }) });
        expect(rulesOf(row, now(afterPatchData({ gameVersion: 'v1.20270115.0' })))).toBe('current');
    });

    test('the same numbers never carry a fight across a patch known to have changed the rules', () => {
        // Everything but the patch marker as it is after it
        const data = { ...afterPatchData(), actionDetailMap: beforePatchData().actionDetailMap };
        const row = fight(LIVE_PATCH_AT - 120_000, {
            replayInputs: build(),
            rules: stampFor(data, { monsterHrid: CYCLOPS, replayInputs: build() }),
        });
        expect(rulesOf(row, now())).toBe('older');
    });

    test('a stamp from a build that knows a later patch is unknown here', () => {
        const rules = { ...stampFor(afterPatchData(), { monsterHrid: CYCLOPS }), era: 'later' };
        expect(rulesOf(fight(AFTER, { rules }), now())).toBe('unknown');
    });

    test('a fight whose saved build is gone cannot be checked against newer data', () => {
        const row = fight(AFTER, {
            rules: stampFor(afterPatchData(), { monsterHrid: CYCLOPS, replayInputs: build() }),
        });
        expect(rulesOf(row, now())).toBe('current');
        expect(rulesOf(row, now(afterPatchData({ versionTimestamp: NEXT })))).toBe('unknown');
    });

    test('a pool read from storage finds the build on the one fight that carries it', () => {
        const rules = stampFor(afterPatchData(), { monsterHrid: CYCLOPS, replayInputs: build() });
        const pool = [
            fight(AFTER, { rules, replayBuildId: 'b1' }),
            fight(AFTER + 1, { rules, replayBuildId: 'b1', replayInputs: build() }),
        ];
        const next = now(afterPatchData({ versionTimestamp: NEXT }));
        expect(pool.map(poolRulesReader(pool, next))).toEqual(['current', 'current']);
    });

    test('nothing is current while no game data is loaded, and nothing is stamped', () => {
        expect(rulesStamp(labyrinthRulesNow(null))).toBeNull();
        expect(countingRules(labyrinthRulesNow(null))).toBeNull();
        expect(splitByRules([fight(AFTER)], labyrinthRulesNow(null, { hostname: LIVE })).unknown).toHaveLength(1);
    });

    test('a stored stamp keeps its known fields and nothing else', () => {
        const stamp = stampFor(afterPatchData(), { monsterHrid: CYCLOPS });
        expect(copyRulesStamp({ ...stamp, extra: 1 })).toEqual(stamp);
        expect(copyRulesStamp({ era: 'other' })).toBeNull();
        expect(copyRulesStamp(null)).toBeNull();
    });
});

test('the pool lists fights from before a patch apart from the ones since', () => {
    const pool = [
        fight(LIVE_PATCH_AT - 300_000, { roomLevel: 200, cleared: true, outcome: 'clear' }),
        fight(LIVE_PATCH_AT - 200_000, { roomLevel: 200, cleared: true, outcome: 'clear' }),
        fight(AFTER, { roomLevel: 200, cleared: false, outcome: 'death' }),
    ];
    const groups = summarizePool(pool, poolRulesReader(pool, now()));
    expect(groups.map((group) => [group.rules, group.fights, group.clears])).toEqual([
        ['older', 2, 2],
        ['current', 1, 0],
    ]);
});

test('what was left out is said in full', () => {
    expect(leftOutText()).toBe('');
    expect(leftOutText({ older: 212 })).toBe('212 fights from before the patch not counted');
    expect(leftOutText({ earlierVersion: 2 })).toBe('2 fights from an earlier game version not counted');
    expect(leftOutText({ older: 1, unknown: 1 })).toBe(
        '1 fight from before the patch not counted · 1 fight not counted, as the game rules at the time are not known'
    );
    expect(leftOutText({ unknown: 3 }, { stale: true })).toContain('reload it');
});

test('the time of a data build is read with no more decimals than every browser takes', () => {
    const parse = vi.spyOn(Date, 'parse');
    expect(dataBuiltAt('2026-12-24T02:06:56.826282972Z')).toBe(Date.UTC(2026, 11, 24, 2, 6, 56, 826));
    expect(parse).toHaveBeenLastCalledWith('2026-12-24T02:06:56.826Z');
    parse.mockRestore();
    expect(dataBuiltAt('2026-11-28T19:47:26Z')).toBe(Date.UTC(2026, 10, 28, 19, 47, 26));
    expect(dataBuiltAt(null)).toBeNaN();
});

describe('giving unstamped fights their stamp while it can be told', () => {
    test('they still count after the next data build, and only the ones that were current get one', () => {
        const pool = [
            fight(LIVE_PATCH_AT - 300_000, { replayInputs: build() }),
            fight(LIVE_PATCH_AT - 30_000),
            fight(AFTER, { replayInputs: build() }),
            fight(AFTER + 1),
        ];
        const stamped = stampCurrentFights(pool, now());
        expect(stamped.map((row) => !!row.rules)).toEqual([false, false, true, true]);
        expect(stamped[2].rules).toEqual({
            ...stampFor(afterPatchData(), { monsterHrid: CYCLOPS, replayInputs: build() }),
            server: 'live',
            inferred: true,
        });
        // Nothing is claimed of a build that is not held
        expect(stamped[3].rules).not.toHaveProperty('build');
        expect(pool[2]).not.toHaveProperty('rules');

        const next = now(afterPatchData({ versionTimestamp: NEXT }));
        expect(rulesOf(pool[2], next)).toBe('unknown');
        expect(stamped.map(poolRulesReader(stamped, next))).toEqual(['older', 'unknown', 'current', 'current']);
    });

    test('nothing to add gives the same pool back', () => {
        const pool = stampCurrentFights([fight(AFTER)], now());
        expect(stampCurrentFights(pool, now())).toBe(pool);
        expect(stampCurrentFights([], now())).toEqual([]);
        const unstamped = [fight(AFTER)];
        expect(stampCurrentFights(unstamped, now(null))).toBe(unstamped);
        expect(stampCurrentFights(unstamped, now(beforePatchData()))).toBe(unstamped);
    });
});
