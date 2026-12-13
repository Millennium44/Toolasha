import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ actions: [], actionDetail: null, characterId: 'me', runs: [] }));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => false, COLOR_TEXT_PRIMARY: '#fff' } }));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => game.actions,
        getCurrentCharacterId: () => game.characterId,
        getActionDetails: () => game.actionDetail,
        getInitClientData: () => ({ combatMonsterDetailMap: {} }),
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => 1,
}));
vi.mock('./dungeon-tracker.js', () => ({ default: { onUpdate: () => {}, offUpdate: () => {} } }));
vi.mock('./dungeon-tracker-storage.js', async (importOriginal) => {
    const { filterRunsForCharacter } = await importOriginal();
    return {
        default: {
            getDungeonInfo: () => ({ name: 'Chimerical Den' }),
            getAllRuns: async () => game.runs,
            // The store's own filter, over runs stamped the way a save stamps them
            getRunsForCharacter: async (whose) =>
                filterRunsForCharacter(
                    game.runs.map((run) => ({ recordedBy: 'me', ...run })),
                    whose,
                    { id: game.characterId, name: 'Mine' }
                ),
        },
    };
});
vi.mock('../../utils/timer-registry.js', () => ({
    createTimerRegistry: () => ({
        registerTimeout: () => {},
        scheduleTimeout: (fn, ms) => setTimeout(fn, ms),
        cancelTimeout: (id) => clearTimeout(id),
        clearAll: () => {},
    }),
}));

// A gate `_analyse` can be made to pause inside, so a test can land `disable()`
// in the middle of it — the shape a character switch's teardown actually takes.
const yieldGate = vi.hoisted(() => {
    let release = () => {};
    let pending = Promise.resolve();
    return {
        arm: () => {
            pending = new Promise((resolve) => {
                release = resolve;
            });
        },
        release: () => release(),
        wait: () => pending,
    };
});
vi.mock('../../utils/yield-to-browser.js', () => ({ yieldToBrowser: () => yieldGate.wait() }));
vi.mock('../../utils/combat-drop-model.js', () => ({
    buildCombatSession: () => ({}),
    lootValue: () => 100,
    sessionMean: () => 100,
    // `dungeon-chest-luck.js` reaches through this for its guaranteed-chest
    // check, so it needs the same formula as the real module.
    scaledDropRate: (rate, perTier = 0, tier = 0) =>
        Math.min(Math.max((1 + 0.1 * tier) * ((rate || 0) + (perTier || 0) * tier), 0), 1),
}));
vi.mock('../../utils/drop-luck.js', () => ({ sessionLuck: () => ({ percentile: 0.5 }) }));
vi.mock('./party-luck.js', () => ({ partyLuck: () => ({ players: [] }) }));

const {
    default: combatDropLuck,
    formatOrdinal,
    describeLuck,
    rawCombatLevelOf,
    describeChestRun,
} = await import('./combat-drop-luck.js');

describe('the combat level the level gap is measured on', () => {
    /** A `combatDetails` with the seven whole skill levels a live battle carries */
    const details = (level) => ({
        combatLevel: Math.floor(0.1 * (level * 4 + level) + 0.5 * level),
        staminaLevel: level,
        intelligenceLevel: level,
        attackLevel: level,
        defenseLevel: level,
        meleeLevel: level,
        rangedLevel: level,
        magicLevel: level,
    });

    test('is the raw one, recomputed from the skills rather than the floored field', () => {
        // Seven skills at 63: 0.1 × (63 × 5) + 0.5 × 63 = 63 exactly, but a build
        // that does not land on a whole number is where floored and raw diverge
        const mixed = { ...details(63), meleeLevel: 64 };
        expect(rawCombatLevelOf(mixed)).toBeCloseTo(63.6, 6);
        expect(mixed.combatLevel).toBe(63);
    });

    test('falls back to the floored field when a skill is missing rather than giving up', () => {
        const partial = { ...details(70), magicLevel: undefined };
        expect(rawCombatLevelOf(partial)).toBe(70);
    });

    test('and is unknown when there is nothing to read', () => {
        expect(rawCombatLevelOf(null)).toBeNull();
        expect(rawCombatLevelOf({})).toBeNull();
    });
});

describe('formatOrdinal', () => {
    test('gets the ordinary suffixes right', () => {
        expect(formatOrdinal(0.21)).toBe('21st');
        expect(formatOrdinal(0.22)).toBe('22nd');
        expect(formatOrdinal(0.23)).toBe('23rd');
        expect(formatOrdinal(0.24)).toBe('24th');
    });

    test('gets the teens right', () => {
        // 11th, not 11st — the one case a bare last-digit rule gets wrong
        expect(formatOrdinal(0.11)).toBe('11th');
        expect(formatOrdinal(0.12)).toBe('12th');
        expect(formatOrdinal(0.13)).toBe('13th');
    });

    test('never reads as a certainty in either direction', () => {
        // "100th percentile" claims no session could have done better, and
        // "0th" claims none could have done worse. Neither is ever true.
        expect(formatOrdinal(1)).toBe('99th');
        expect(formatOrdinal(0)).toBe('1st');
        expect(formatOrdinal(0.999)).toBe('99th');
    });
});

describe('describeLuck', () => {
    test('says how many runs beat it, not the percentile twice', () => {
        expect(describeLuck(0.73).text).toBe('73rd percentile — 27 runs in 100 beat it');
    });

    test('sorts sessions into lucky, unlucky and unremarkable', () => {
        expect(describeLuck(0.9).tone).toBe('lucky');
        expect(describeLuck(0.05).tone).toBe('unlucky');
        expect(describeLuck(0.5).tone).toBe('normal');
    });

    test('the boundaries count as notable rather than normal', () => {
        expect(describeLuck(0.75).tone).toBe('lucky');
        expect(describeLuck(0.25).tone).toBe('unlucky');
    });
});

describe('watching a dungeon pay out', () => {
    /**
     * A `new_battle` for a two-person party holding this many chests each.
     *
     * @param {number} battleId - Which battle
     * @param {Array<number>} counts - Chests, mine first
     * @returns {Object}
     */
    const battle = (battleId, counts, levels = [100, 100]) => ({
        battleId,
        players: counts.map((count, index) => ({
            character: { id: index === 0 ? 'me' : 'them', name: index === 0 ? 'Mine' : 'Theirs' },
            combatDetails: { combatLevel: levels[index], combatStats: { combatDropQuantity: 0.5 } },
            totalLootMap: {
                1: { itemHrid: '/items/chimerical_chest', count },
                2: { itemHrid: '/items/coin', count: 999 },
            },
        })),
    });

    beforeEach(() => {
        game.actions = [{ actionHrid: '/actions/combat/chimerical_den', difficultyTier: 0 }];
        game.actionDetail = {
            combatZoneInfo: {
                isDungeon: true,
                dungeonInfo: { rewardDropTable: [{ itemHrid: '/items/chimerical_chest', dropRate: 1 }] },
            },
        };
        combatDropLuck.chests = null;
        combatDropLuck.context = null;
        combatDropLuck.keys = { counts: {}, spent: {}, gained: {}, samples: {} };
        game.runs = [];
        // The live percentile is throttled and this test is not about it
        combatDropLuck.liveAt = Date.now();
    });

    test('chests already there are shown, and not yet placed', () => {
        // They are real — session loot, not inventory — but nothing yet says how
        // many completions produced them, and a total with no denominator cannot
        // be a percentile
        combatDropLuck._rememberContext(battle(1, [40, 0]));

        const [mine] = combatDropLuck.dungeonChestLuck().players;
        expect(mine.chests).toBe(40);
        expect(mine.luck).toBeNull();
    });

    test('without a usable battleId, completions from before the reload are recovered from the tracker history', async () => {
        // The chests come back on their own; the runs behind them are counted
        // from what the tracker has been writing down all along. battleId 0
        // stands in for a payload that never carried one, so the storage
        // count is what's left to fall back on.
        game.runs = [
            { dungeonName: 'Chimerical Den', timestamp: '2026-08-03T01:10:00Z' },
            { dungeonName: 'Chimerical Den', timestamp: '2026-08-03T01:20:00Z' },
            // Before this session started, so not this session's
            { dungeonName: 'Chimerical Den', timestamp: '2026-08-03T00:10:00Z' },
            // A different dungeon entirely
            { dungeonName: 'Pirate Cove', timestamp: '2026-08-03T01:30:00Z' },
        ];

        combatDropLuck._rememberContext({ ...battle(0, [7, 6]), combatStartTime: '2026-08-03T01:00:00Z' });

        // The restore is fired off the message handler rather than awaited there,
        // so let it land before reading
        await new Promise((resolve) => setTimeout(resolve, 0));
        const luck = combatDropLuck.dungeonChestLuck();

        expect(luck.restored).toBe(2);
        expect(luck.counted).toBe('tracker');
        expect(luck.players[0].luck.completions).toBe(2);
        expect(luck.players[0].luck.chests).toBe(7);
    });

    test('another character running the same dungeon does not add to the completions', async () => {
        // The run history is shared by the whole account: an alt that did thirty
        // runs meanwhile made this character look like they were owed thirty more
        const at = (minute) => new Date(Date.UTC(2026, 7, 3, 1, minute)).toISOString();
        game.runs = [
            ...Array.from({ length: 5 }, (_, i) => ({ dungeonName: 'Chimerical Den', timestamp: at(i + 1) })),
            ...Array.from({ length: 30 }, (_, i) => ({
                dungeonName: 'Chimerical Den',
                timestamp: at(i + 1),
                recordedBy: 'alt',
            })),
        ];

        combatDropLuck._rememberContext({ ...battle(6, [6, 5]), combatStartTime: '2026-08-03T01:00:00Z' });
        await new Promise((resolve) => setTimeout(resolve, 0));
        const luck = combatDropLuck.dungeonChestLuck();

        expect(luck.restored).toBe(5);
        expect(luck.players[0].luck.completions).toBe(5);
    });

    test('the live session: battleId gives the true run count, not the undercount from before this tab opened', async () => {
        // MillenniumTest, party of 5, Pirate Cove T2, 2026-09-15. The session
        // started 2026-09-12T01:02:44Z; battleId 678 at the first new_battle
        // after page load means 677 runs have actually completed. The tracker
        // only saw 554 of them written to storage before this tab opened —
        // the other 123 happened off-screen — so the old completions figure
        // (554 restored + 1 watched = 555) badly undercounts, and dividing
        // 891 chests by 555 instead of 677 is what used to read as the 100th
        // percentile for every player in the party.
        const startedAt = '2026-09-12T01:02:44Z';
        game.runs = Array.from({ length: 554 }, (_, i) => ({
            dungeonName: 'Chimerical Den',
            timestamp: new Date(new Date(startedAt).getTime() + (i + 1) * 60000).toISOString(),
        }));

        const players = [891, 875, 880, 885, 890].map((chests, index) => ({
            character: { id: index === 0 ? 'me' : `p${index}`, name: index === 0 ? 'Mine' : `Player ${index}` },
            combatDetails: { combatLevel: 100, combatStats: { combatDropQuantity: 0.295 } },
            totalLootMap: { 1: { itemHrid: '/items/chimerical_chest', count: chests } },
        }));

        combatDropLuck._rememberContext({ battleId: 678, combatStartTime: startedAt, players });
        await new Promise((resolve) => setTimeout(resolve, 0));

        const luck = combatDropLuck.dungeonChestLuck();
        expect(luck.restored).toBe(554);
        expect(luck.counted).toBe('tracker');

        const [mine] = luck.players;
        // The server's own counter, not the storage undercount of 555
        expect(mine.luck.completions).toBe(677);
        expect(mine.luck.chests).toBe(891);
        // 891 / 677 ≈ 1.32 against a mean of 1.295 — ordinary luck, not the
        // 100th percentile every player used to read
        expect(mine.luck.percentile).toBeLessThan(1);
        expect(mine.luck.percentile).toBeGreaterThan(0.5);
    });

    test('each rise is one completion, and the party splits the five', () => {
        // Five chests over two players at +50% quantity is a mean of 3.75:
        // three guaranteed and a 75% chance of a fourth
        combatDropLuck._rememberContext(battle(1, [0, 0]));
        combatDropLuck._rememberContext(battle(2, [4, 3]));
        combatDropLuck._rememberContext(battle(3, [7, 6]));

        const [mine, theirs] = combatDropLuck.dungeonChestLuck().players;

        expect(mine.mean).toBeCloseTo(3.75, 6);
        expect(mine.luck.completions).toBe(2);
        expect(mine.luck.chests).toBe(7);
        expect(mine.isCurrentPlayer).toBe(true);
        expect(theirs.luck.chests).toBe(6);
        expect(theirs.isCurrentPlayer).toBe(false);
    });

    test('a run of four chests every time reads as lucky, three every time as not', () => {
        combatDropLuck._rememberContext(battle(1, [0, 0]));
        for (let i = 0; i < 8; i++) combatDropLuck._rememberContext(battle(i + 2, [4 * (i + 1), 3 * (i + 1)]));

        const [mine, theirs] = combatDropLuck.dungeonChestLuck().players;

        expect(mine.luck.percentile).toBe(1);
        expect(theirs.luck.percentile).toBeLessThan(0.01);
    });

    test('leaving the dungeon stops the reading rather than freezing it', () => {
        combatDropLuck._rememberContext(battle(1, [0, 0]));
        combatDropLuck._rememberContext(battle(2, [4, 3]));

        game.actionDetail = { combatZoneInfo: { isDungeon: false } };
        combatDropLuck._rememberContext(battle(1, [0, 0]));

        expect(combatDropLuck.dungeonChestLuck()).toBeNull();
    });

    test('the tracker outranks the chest count, and can see a run that paid nothing', () => {
        // The case the chest count cannot reach: a completion that gave somebody
        // no chest produces no rise, so inference sees no run at all
        combatDropLuck._rememberContext(battle(1, [0, 0]));
        combatDropLuck._rememberContext(battle(2, [4, 0]));
        combatDropLuck._onDungeonCompleted({ keyCountsMap: {} });

        const [mine, theirs] = combatDropLuck.dungeonChestLuck().players;

        expect(combatDropLuck.dungeonChestLuck().counted).toBe('tracker');
        expect(theirs.luck.completions).toBe(1);
        expect(theirs.luck.chests).toBe(0);
        expect(mine.observed).toBe(4);
        expect(theirs.observed).toBe(0);
    });

    test('without a battleId or the tracker, it falls back to watching the chests', () => {
        // battleId 0 stands in for a payload without one, so neither of the
        // two counted sources has anything and only the chest rises do
        combatDropLuck._rememberContext(battle(0, [0, 0]));
        combatDropLuck._rememberContext(battle(0, [4, 3]));

        expect(combatDropLuck.dungeonChestLuck().counted).toBe('chests');
        expect(combatDropLuck.dungeonChestLuck().players[0].luck.completions).toBe(1);
    });

    test('a completion samples what the party spent, and only when it falls', () => {
        combatDropLuck._rememberContext(battle(1, [0, 0]));
        combatDropLuck._onDungeonCompleted({ keyCountsMap: { Theirs: 50 } });
        combatDropLuck._onDungeonCompleted({ keyCountsMap: { Theirs: 47 } });
        combatDropLuck._onDungeonCompleted({ keyCountsMap: { Theirs: 90 } });

        expect(combatDropLuck.keys.samples.Theirs).toMatchObject({ spent: 3, runs: 1, unmeasurable: 1 });
    });

    test('a character far below the party is owed less, and the model says so', () => {
        // The gap goes into the expectation. Two players at +50% quantity split
        // five chests: a mean of 3.75 each, and at a 90% penalty 0.375 — which
        // the game realises as usually nothing and occasionally one.
        combatDropLuck._rememberContext(battle(1, [0, 0], [200, 100]));
        combatDropLuck._rememberContext(battle(2, [4, 1], [200, 100]));

        const [mine, theirs] = combatDropLuck.dungeonChestLuck().players;

        expect(mine.levelGap).toBe(0);
        expect(mine.mean).toBeCloseTo(3.75, 6);
        expect(theirs.levelGap).toBe(-0.9);
        expect(theirs.mean).toBeCloseTo(0.375, 6);
        // One chest against an owed 0.375 is a good run, not the catastrophe a
        // full share would have called it
        expect(theirs.luck.percentile).toBeGreaterThan(0.5);
    });

    test('the seen rate is kept beside the modelled one, so a wrong debuff shows', () => {
        // The debuff's size is borrowed from the monster-drop formula and nothing
        // has confirmed a dungeon uses it. If it is wrong these two diverge.
        combatDropLuck._rememberContext(battle(1, [0, 0], [200, 100]));
        combatDropLuck._rememberContext(battle(2, [4, 1], [200, 100]));

        const theirs = combatDropLuck.dungeonChestLuck().players[1];

        expect(theirs.observed).toBe(1);
        expect(theirs.mean).toBeCloseTo(0.375, 6);
    });

    test('an unknown level is not reported as no gap', () => {
        combatDropLuck._rememberContext(battle(1, [0, 0], [undefined, undefined]));

        expect(combatDropLuck.dungeonChestLuck().players[0].levelGap).toBeNull();
    });

    test('starting the dungeon again starts the count again', () => {
        // The loot map goes back to nothing, which would otherwise read as
        // everybody opening their chests at once
        combatDropLuck._rememberContext(battle(9, [0, 0]));
        combatDropLuck._rememberContext(battle(10, [4, 3]));
        combatDropLuck._rememberContext(battle(1, [0, 0]));
        combatDropLuck._rememberContext(battle(2, [4, 3]));

        expect(combatDropLuck.dungeonChestLuck().players[0].luck.completions).toBe(1);
    });

    test('a refresh mid-session keeps the chests, because the server re-sends them', () => {
        // `totalLootMap` is the session's loot and arrives whole on the first
        // message after a reload. Treating that first sighting as a baseline is
        // what used to throw the run away.
        const session = '2026-08-03T01:00:00Z';
        combatDropLuck._rememberContext({ ...battle(40, [63, 50]), combatStartTime: session });

        const [mine] = combatDropLuck.dungeonChestLuck().players;
        expect(mine.chests).toBe(63);
    });

    test('and a new session is still a new session', () => {
        combatDropLuck._rememberContext({ ...battle(40, [63, 50]), combatStartTime: '2026-08-03T01:00:00Z' });
        combatDropLuck._rememberContext({ ...battle(1, [0, 0]), combatStartTime: '2026-08-03T02:00:00Z' });

        expect(combatDropLuck.dungeonChestLuck().players[0].chests).toBe(0);
    });

    test('the same session across a reload is not a new one', () => {
        // battleId is the server's own counter and survives a reload intact —
        // confirmed live, where a session reloaded three days in still read
        // battleId 678 rather than starting back at 1 — so a reload's first
        // message picks the completion count up where it left off rather
        // than falling back to what this tab watched.
        const session = '2026-08-03T01:00:00Z';
        combatDropLuck._rememberContext({ ...battle(40, [63, 50]), combatStartTime: session });
        combatDropLuck._rememberContext({ ...battle(41, [65, 50]), combatStartTime: session });

        const [mine] = combatDropLuck.dungeonChestLuck().players;
        expect(mine.chests).toBe(65);
        expect(mine.luck.completions).toBe(40);
    });

    test('takes the larger of the two when the tracker somehow outruns battleId', () => {
        // Ordinarily the tracker/storage count can only be short of battleId,
        // never ahead of it — but a completion the tracker sees fires before
        // the *next* new_battle carries the higher battleId, so there is a
        // brief window where the two disagree the other way. It resolves
        // itself on the next message; until then, prefer the larger.
        combatDropLuck._rememberContext(battle(1, [0, 0]));
        combatDropLuck._rememberContext(battle(2, [4, 3]));
        combatDropLuck._onDungeonCompleted({ keyCountsMap: {} });
        combatDropLuck._onDungeonCompleted({ keyCountsMap: {} });

        // battleId 2 says one completion (battleId - 1); the tracker says two
        const [mine] = combatDropLuck.dungeonChestLuck().players;
        expect(mine.luck.completions).toBe(2);
    });
});

describe('the chest reading only answers for the zone and tier it was measured in', () => {
    const battle = (battleId, difficultyTier = 0) => {
        game.actions = [{ actionHrid: '/actions/combat/chimerical_den', difficultyTier }];
        return {
            battleId,
            players: [
                {
                    character: { id: 'me', name: 'Mine' },
                    combatDetails: { combatLevel: 100, combatStats: { combatDropQuantity: 0.5 } },
                    totalLootMap: { 1: { itemHrid: '/items/chimerical_chest', count: 4 } },
                },
            ],
        };
    };

    beforeEach(() => {
        game.actionDetail = {
            combatZoneInfo: {
                isDungeon: true,
                dungeonInfo: { rewardDropTable: [{ itemHrid: '/items/chimerical_chest', dropRate: 1 }] },
            },
        };
        combatDropLuck.chests = null;
        combatDropLuck.context = null;
        combatDropLuck.liveAt = Date.now();
    });

    test('answers for the zone and tier it was measured at', () => {
        combatDropLuck._rememberContext(battle(1, 0));
        combatDropLuck._rememberContext(battle(2, 0));

        const chest = combatDropLuck.dungeonChestLuckFor({
            actionHrid: '/actions/combat/chimerical_den',
            difficultyTier: 0,
        });
        expect(chest).toEqual(combatDropLuck.dungeonChestLuck());
    });

    test('refuses a different zone', () => {
        combatDropLuck._rememberContext(battle(1, 0));
        combatDropLuck._rememberContext(battle(2, 0));

        expect(
            combatDropLuck.dungeonChestLuckFor({ actionHrid: '/actions/combat/sinister_circus', difficultyTier: 0 })
        ).toBeNull();
    });

    test('refuses a different difficulty tier of the same zone', () => {
        combatDropLuck._rememberContext(battle(1, 3));
        combatDropLuck._rememberContext(battle(2, 3));

        expect(
            combatDropLuck.dungeonChestLuckFor({ actionHrid: '/actions/combat/chimerical_den', difficultyTier: 0 })
        ).toBeNull();
        expect(
            combatDropLuck.dungeonChestLuckFor({ actionHrid: '/actions/combat/chimerical_den', difficultyTier: 3 })
        ).not.toBeNull();
    });

    test('nothing measured yet answers null rather than throwing', () => {
        expect(
            combatDropLuck.dungeonChestLuckFor({ actionHrid: '/actions/combat/chimerical_den', difficultyTier: 0 })
        ).toBeNull();
        expect(combatDropLuck.dungeonChestLuckFor()).toBeNull();
        expect(combatDropLuck.dungeonChestLuckFor({})).toBeNull();
    });
});

describe('a reading only answers for the zone it was measured in', () => {
    beforeEach(() => {
        game.actionDetail = null; // not a dungeon
        combatDropLuck.chests = null;
        combatDropLuck.context = null;
        combatDropLuck.lastResult = null;
        combatDropLuck.isInitialized = true;
        combatDropLuck.liveAt = Date.now();
    });

    /** One `new_battle` for a solo fight in the given zone, at tier 0 */
    const battle = (actionHrid, battleId = 1) => ({
        battleId,
        players: [{ character: { id: 'me', name: 'Mine' }, combatDetails: {}, totalLootMap: {} }],
    });

    test('lastResult is stamped with the zone it was measured for', async () => {
        game.actions = [{ actionHrid: '/actions/combat/zone_a', difficultyTier: 0 }];
        combatDropLuck._rememberContext(battle('/actions/combat/zone_a'));

        await combatDropLuck._analyse({ '/items/coin': 1000 });

        expect(combatDropLuck.lastResult).toMatchObject({ actionHrid: '/actions/combat/zone_a', difficultyTier: 0 });
    });

    test('resultFor answers for that zone, and refuses a different one', async () => {
        game.actions = [{ actionHrid: '/actions/combat/zone_a', difficultyTier: 0 }];
        combatDropLuck._rememberContext(battle('/actions/combat/zone_a'));
        await combatDropLuck._analyse({ '/items/coin': 1000 });

        expect(combatDropLuck.resultFor({ actionHrid: '/actions/combat/zone_a', difficultyTier: 0 })).toBe(
            combatDropLuck.lastResult
        );
        expect(combatDropLuck.resultFor({ actionHrid: '/actions/combat/zone_b', difficultyTier: 0 })).toBeNull();
    });

    test('a different difficulty tier of the same zone is also refused', async () => {
        game.actions = [{ actionHrid: '/actions/combat/zone_a', difficultyTier: 0 }];
        combatDropLuck._rememberContext(battle('/actions/combat/zone_a'));
        await combatDropLuck._analyse({ '/items/coin': 1000 });

        expect(combatDropLuck.resultFor({ actionHrid: '/actions/combat/zone_a', difficultyTier: 3 })).toBeNull();
    });

    test('proves the bug: without the stamp check, the old zone’s raw lastResult would answer for the new one', async () => {
        // Measure zone A, then move to zone B without a battle there yet —
        // `lastResult` is still zone A's, which is exactly the staleness a
        // caller reading it directly (rather than through `resultFor`) hits
        game.actions = [{ actionHrid: '/actions/combat/zone_a', difficultyTier: 0 }];
        combatDropLuck._rememberContext(battle('/actions/combat/zone_a'));
        await combatDropLuck._analyse({ '/items/coin': 1000 });

        game.actions = [{ actionHrid: '/actions/combat/zone_b', difficultyTier: 0 }];
        combatDropLuck._rememberContext(battle('/actions/combat/zone_b', 1));

        // The raw field still names the old zone — the exact failure mode a
        // caller bypassing `resultFor` would reproduce
        expect(combatDropLuck.lastResult.actionHrid).toBe('/actions/combat/zone_a');
        // resultFor is what actually guards against it
        expect(combatDropLuck.resultFor({ actionHrid: '/actions/combat/zone_b', difficultyTier: 0 })).toBeNull();
    });

    test('no zone given answers null rather than whatever is last measured', async () => {
        game.actions = [{ actionHrid: '/actions/combat/zone_a', difficultyTier: 0 }];
        combatDropLuck._rememberContext(battle('/actions/combat/zone_a'));
        await combatDropLuck._analyse({ '/items/coin': 1000 });

        expect(combatDropLuck.resultFor()).toBeNull();
        expect(combatDropLuck.resultFor({})).toBeNull();
    });
});

describe('an analysis in flight when the character switches', () => {
    beforeEach(() => {
        combatDropLuck.context = {
            actionHrid: '/actions/combat/test',
            difficultyTier: 0,
            isDungeon: false,
            battles: 5,
            partySize: 1,
            bonuses: {},
            levelGaps: {},
            hasBonuses: true,
        };
        combatDropLuck.lastResult = null;
        combatDropLuck.isInitialized = true;
        yieldGate.arm();
    });

    test('does not write its result after disable() has torn the feature down', async () => {
        // Started for the departing character, mid-flight when the switch's
        // synchronous disable() runs — the character-switch handler awaits
        // disable() and then moves the pointer, but disable() here is sync and
        // returns before this promise chain has a chance to unwind.
        const analysis = combatDropLuck._analyse({ '/items/coin': 1000 });

        // The switch's teardown: happens while `_analyse` is parked on its
        // first `yieldToBrowser()`, exactly as it would mid-battle.
        combatDropLuck.disable();

        // Let the parked analysis run to completion.
        yieldGate.release();
        await analysis;

        // A result computed for the character that just left must not appear
        // as though it belongs to whoever the overlay is showing next.
        expect(combatDropLuck.lastResult).toBeNull();
    });
});

describe("another player's sheet arriving as battle_unit_fetched", () => {
    test('is refused before any panel hunt or modelling starts', () => {
        combatDropLuck.context = { actionHrid: '/actions/combat/somewhere' };
        combatDropLuck.isInitialized = true;
        const hunt = vi.spyOn(combatDropLuck, '_findPanel').mockImplementation(() => {});

        // A trial capture opens other players' Battle Infos in a row; each
        // carries THAT player's loot totals under their own character id
        combatDropLuck._onCombatEnded({
            unit: { character: { id: 'someone-else' }, totalLootMap: { '/items/coin': 500 } },
        });
        expect(hunt).not.toHaveBeenCalled();

        // The player's own summary, named as theirs, still gets the treatment
        combatDropLuck._onCombatEnded({
            unit: { character: { id: game.characterId }, totalLootMap: { '/items/coin': 500 } },
        });
        expect(hunt).toHaveBeenCalledTimes(1);

        hunt.mockRestore();
        combatDropLuck.context = null;
        combatDropLuck.isInitialized = false;
    });

    test('a guild trial sheet naming the player’s own character is refused too', () => {
        combatDropLuck.context = { actionHrid: '/actions/combat/somewhere' };
        combatDropLuck.isInitialized = true;
        const hunt = vi.spyOn(combatDropLuck, '_findPanel').mockImplementation(() => {});

        combatDropLuck._onCombatEnded({
            isGuildBattle: true,
            unit: { character: { id: game.characterId }, totalLootMap: { '/items/coin': 500 } },
        });
        const calls = hunt.mock.calls.length;

        hunt.mockRestore();
        combatDropLuck.context = null;
        combatDropLuck.isInitialized = false;
        expect(calls).toBe(0);
    });
});

describe('refinement chests, a separate roll at the reward table rate', () => {
    // Real reward-table entry, read from the test server initClientData (2026-11-11):
    // -0.3 + 0.6/tier: T0 clamps to 0, T1 = 0.33 (the panel shows ~33%), T2 = 1.08 caps at 1.
    const REFINEMENT = '/items/sinister_refinement_chest';
    const zone = () => ({
        combatZoneInfo: {
            isDungeon: true,
            dungeonInfo: {
                rewardDropTable: [
                    { itemHrid: '/items/sinister_chest', dropRate: 1, minCount: 1, maxCount: 1 },
                    { itemHrid: REFINEMENT, dropRate: -0.3, dropRatePerDifficultyTier: 0.6, minCount: 1, maxCount: 1 },
                ],
            },
        },
    });
    const refinementCounts = [0, 1, 2, 0, 0];
    const battle = (battleId, tier) => {
        game.actions = [{ actionHrid: '/actions/combat/sinister_circus', difficultyTier: tier }];
        return {
            battleId,
            players: refinementCounts.map((count, i) => ({
                character: { id: i === 0 ? 'me' : `p${i}`, name: `P${i}` },
                combatDetails: { combatLevel: 100, combatStats: { combatDropQuantity: 0.3 } },
                totalLootMap: {
                    1: { itemHrid: '/items/sinister_chest', count: 10 },
                    2: { itemHrid: REFINEMENT, count },
                },
            })),
        };
    };
    const run = (detail, tier, id = 11) => {
        game.actionDetail = detail;
        combatDropLuck.chests = null;
        combatDropLuck.context = null;
        combatDropLuck.liveAt = Date.now();
        combatDropLuck._rememberContext(battle(id, tier));
        return combatDropLuck.dungeonChestLuck().players.map((p) => describeChestRun(p));
    };

    test('T1: every player of five gets a line, 0/1/2 over 10 completions at 33%', () => {
        const out = run(zone(), 1);
        expect(out[0]).toContain('Refinement chests: 0 over 10 completions, 4.3 expected at the table');
        expect(out[1]).toContain('Refinement chests: 1 over 10 completions, 4.3 expected');
        expect(out[2]).toContain('Refinement chests: 2 over 10 completions');
        expect(out[3]).toContain('Refinement chests: 0 over 10');
        expect(out[0]).toContain('Luck ');
    });

    test('the main chest line is unchanged by the refinement chest', () => {
        const out = run(zone(), 1);
        expect(out[0]).toContain('P0: 10 chests over 10 completions,');
    });

    test('T0: a rate of zero has no line, not 0 expected', () => {
        expect(run(zone(), 0).join('\n')).not.toContain('Refinement');
    });

    test('T2 at certainty: counts, with no luck to place', () => {
        const out = run(zone(), 2);
        // 1.30 rolls a completion (party of five, 30% quantity), every roll a hit
        expect(out[1]).toContain('13.0 expected');
        expect(out[1]).toContain('1.30 rolls a completion');
    });

    test('T3+ stays certain', () => {
        const out = run(zone(), 3);
        expect(out[2]).toContain('Refinement chests: 2 over 10 completions, 13.0 expected');
    });

    test('a dungeon with no refinement entry has no line', () => {
        const detail = zone();
        detail.combatZoneInfo.dungeonInfo.rewardDropTable.pop();
        expect(run(detail, 1).join('\n')).not.toContain('Refinement');
    });

    test('zero completions: no line', () => {
        expect(run(zone(), 1, 0).join('\n')).not.toContain('Refinement');
    });
});
