import { describe, test, expect } from 'vitest';

import { afterPatchData, beforePatchData, stampFor } from '../../__fixtures__/labyrinth-rules.js';
import { summarizePool } from './labyrinth-replay-check.js';
import {
    LIVE_PATCH_AT,
    copyRulesStamp,
    countingRules,
    labyrinthRulesNow,
    leftOutText,
    poolRulesReader,
    rulesOf,
    rulesServer,
    rulesStamp,
    splitByRules,
} from './labyrinth-rules.js';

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
const build = () => ({
    version: 1,
    playerDTO: {
        equipment: { '/equipment_types/main_hand': { hrid: '/items/gobo_stabber', enhancementLevel: 7 } },
        abilities: [{ hrid: '/abilities/puncture', level: 40 }],
        food: ['/items/donut'],
    },
    crates: [],
});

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
        expect(at('2026-12-24T00:00:00Z')).toBe('current');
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
        const next = afterPatchData({ versionTimestamp: '2026-12-30T10:00:00Z' });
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
        ['your ability', (data) => (data.abilityDetailMap['/abilities/puncture'].abilityEffects[0].damageRatio = 1)],
    ])('a data-only patch to %s does, with no new game version', (_name, change) => {
        const row = fight(AFTER, {
            replayInputs: build(),
            rules: stampFor(afterPatchData(), { monsterHrid: CYCLOPS, replayInputs: build() }),
        });
        const next = afterPatchData({ versionTimestamp: '2026-12-30T10:00:00Z' });
        change(next);
        expect(rulesOf(row, now(next))).toBe('older');
    });

    test('when a monster uses its ability is a rule too', () => {
        const rules = stampFor(afterPatchData(), { monsterHrid: CYCLOPS, replayInputs: build() });
        const next = afterPatchData({ versionTimestamp: '2026-12-30T10:00:00Z' });
        next.abilityDetailMap['/abilities/smack'].defaultCombatTriggers = [{ value: 5 }];
        expect(rulesOf(fight(AFTER, { rules, replayInputs: build() }), now(next))).toBe('older');
    });

    test('a fight stamped without its build is unknown on newer data, since its gear may have changed', () => {
        const row = fight(AFTER, { rules: stampFor(afterPatchData(), { monsterHrid: CYCLOPS }) });
        expect(rulesOf(row, now())).toBe('current');
        expect(rulesOf(row, now(afterPatchData({ versionTimestamp: '2026-12-30T10:00:00Z' })))).toBe('unknown');
    });

    test('running counts start again when any gear or ability changes, and not for prices or texts', () => {
        const keys = (data) => {
            const { keyFor } = countingRules(now(data));
            return [keyFor(CYCLOPS), keyFor('/skills/milking')];
        };
        const [combat, skilling] = keys(afterPatchData());
        const next = () => afterPatchData({ versionTimestamp: '2026-12-30T10:00:00Z' });

        const texts = next();
        texts.itemDetailMap['/items/gobo_stabber'].sellPrice = 5;
        texts.itemDetailMap['/items/new_log'] = { name: 'New Log' };
        expect(keys(texts)).toEqual([combat, skilling]);

        const gear = next();
        gear.itemDetailMap['/items/gobo_stabber'].equipmentDetail.combatStats.stabAccuracy = 1;
        expect(keys(gear)[0]).not.toBe(combat);
        expect(keys(gear)[1]).toBe(skilling);

        const tool = next();
        tool.itemDetailMap['/items/brush'] = { equipmentDetail: { noncombatStats: { milkingSpeed: 0.2 } } };
        expect(keys(tool)[0]).toBe(combat);
        expect(keys(tool)[1]).not.toBe(skilling);
    });

    test('a new game version does, whatever the data says', () => {
        const row = fight(AFTER, { rules: stampFor(afterPatchData(), { monsterHrid: CYCLOPS }) });
        expect(rulesOf(row, now(afterPatchData({ gameVersion: 'v1.20270115.0' })))).toBe('older');
    });

    test('a fight whose saved build is gone cannot be checked against newer data', () => {
        const row = fight(AFTER, {
            rules: stampFor(afterPatchData(), { monsterHrid: CYCLOPS, replayInputs: build() }),
        });
        expect(rulesOf(row, now())).toBe('current');
        expect(rulesOf(row, now(afterPatchData({ versionTimestamp: '2026-12-30T10:00:00Z' })))).toBe('unknown');
    });

    test('a pool read from storage finds the build on the one fight that carries it', () => {
        const rules = stampFor(afterPatchData(), { monsterHrid: CYCLOPS, replayInputs: build() });
        const pool = [
            fight(AFTER, { rules, replayBuildId: 'b1' }),
            fight(AFTER + 1, { rules, replayBuildId: 'b1', replayInputs: build() }),
        ];
        const next = now(afterPatchData({ versionTimestamp: '2026-12-30T10:00:00Z' }));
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
    expect(leftOutText({ older: 1, unknown: 1 })).toBe(
        '1 fight from before the patch not counted · 1 fight not counted, as the game rules at the time are not known'
    );
    expect(leftOutText({ unknown: 3 }, { stale: true })).toContain('reload it');
});
