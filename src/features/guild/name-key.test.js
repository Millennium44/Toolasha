/**
 * Players and guilds whose names every plain object already answers to.
 */

import { describe, expect, test, vi } from 'vitest';

vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => false,
}));

import { nameKey } from './name-key.js';
import { accrueTrial, emptyLedgerCycle, foldLedgerCycles, sessionContribution } from './guild-trial-ledger.js';
import { mergeWaveTallies } from './guild-trial-damage.js';
import { trialRates } from './trial-dps-graph.js';
import { mergeXPHistories } from './guild-xp-tracker.js';
import { foldLoadout, loadoutKey } from './guild-loadouts.js';
import { nextMemberToLog } from './guild-member-skills.js';
import { trialWeekStart } from './guild-trials-math.js';

const WEEK = trialWeekStart(Date.UTC(2026, 9, 14));
const NAMES = ['Constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty'];
const players = NAMES.map((name) => ({ name, damage: 100, healingDone: 1, damageTaken: 1, deaths: 0 }));

describe('a player named like something every object has', () => {
    const fight = (startedAt, encounter) =>
        sessionContribution(
            {
                startedAt,
                endedAt: startedAt + 3_600_000,
                weekStart: WEEK,
                snapshots: [{ t: startedAt, seconds: 60, players }],
            },
            { encounter }
        );

    test('is tallied, stored and read back like anybody else', () => {
        let cycle = accrueTrial(emptyLedgerCycle(WEEK, 'g'), fight(WEEK + 1000, 'a'));
        cycle = accrueTrial(JSON.parse(JSON.stringify(structuredClone(cycle))), fight(WEEK + 7_200_000, 'b'));

        const { rows } = foldLedgerCycles([cycle], { rosterNames: NAMES });
        expect(rows.map((row) => [row.name, row.trials, row.damage]).sort()).toEqual(
            NAMES.map((name) => [name, 2, 200]).sort()
        );
        expect(Object.prototype.trials).toBeUndefined();
    });

    test('keeps a tally and a damage line of their own', () => {
        const names = Object.fromEntries(NAMES.map((name, index) => [index, name]));
        const tally = Object.fromEntries(NAMES.map((name, index) => [index, { damage: 10 }]));
        const merged = mergeWaveTallies({ names, tally });
        for (const name of NAMES) expect(merged.tally[name]).toEqual({ damage: 10 });

        const readings = [1, 2].map((n) => ({
            seconds: n * 15,
            players: players.map((p) => ({ ...p, damage: n * 100 })),
        }));
        const rates = trialRates(readings);
        for (const name of NAMES) expect(rates.totals[name]).toBe(200);
    });

    test('has their loadout and levels filed under a key that survives storage', () => {
        const loadout = { name: '__proto__', at: 1, abilities: [], abilitiesAuthoritative: true };
        const record = JSON.parse(JSON.stringify(foldLoadout({ players: {} }, loadout)));
        expect(record.players[loadoutKey('__proto__')].name).toBe('__proto__');
        // Nothing logged yet, so the member is still to be logged
        expect(nextMemberToLog([{ name: 'constructor' }], {}, Date.UTC(2026, 9, 14)).next?.name).toBe('constructor');
    });

    test('a guild of that name keeps its XP series', () => {
        const merged = mergeXPHistories({}, JSON.parse('{"__proto__":[{"t":1,"xp":2}]}'));
        expect(merged.__proto__).toEqual([{ t: 1, xp: 2 }]);
        expect(mergeXPHistories({}, {}).constructor).toBeUndefined();
    });

    test('only the keys a plain object already has are marked', () => {
        expect([nameKey(' Constructor '), nameKey('__proto__'), nameKey('toString'), nameKey('Alice')]).toEqual([
            '~constructor',
            '~__proto__',
            'tostring',
            'alice',
        ]);
    });
});
