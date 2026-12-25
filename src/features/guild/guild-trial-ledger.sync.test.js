/**
 * The ledger across two devices.
 *
 * Each device only records the fights it watched, so a pull that writes the other copy over this one loses
 * trials. The registered merge folds the two cycle records trial by trial.
 */

import { describe, expect, test, vi } from 'vitest';

vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => false,
}));

import { accrueTrial, emptyLedgerCycle, foldLedgerCycles, sessionContribution } from './guild-trial-ledger.js';
import { mergeForKey } from '../../utils/sync-merge-registry.js';
import { trialWeekStart } from './guild-trials-math.js';

const WEEK = trialWeekStart(Date.UTC(2026, 9, 14));
const HOUR = 3_600_000;

const fight = (startedAt, encounter, players, { basis = 'stream' } = {}) =>
    sessionContribution(
        {
            startedAt,
            endedAt: startedAt + HOUR,
            weekStart: WEEK,
            snapshots: [{ t: startedAt + HOUR, seconds: 3600, basis, players }],
        },
        { encounter, cycleAt: startedAt }
    );

const player = (name, damage) => ({ name, damage, healingDone: 10, damageTaken: 5, deaths: 1 });
const cycleOf = (...contributions) =>
    contributions.reduce((cycle, c) => accrueTrial(cycle, c), emptyLedgerCycle(WEEK, 'Guild'));
const merge = (a, b) => mergeForKey('guildHistory', `guildTrialLedger_Guild__${WEEK}`).merge(a, b);
const totals = (cycle) => {
    const { rows, trialsRun } = foldLedgerCycles([cycle], { perCycle: false });
    return { trialsRun, rows: rows.map((row) => [row.name, row.trials, row.damage]).sort() };
};

const chaos = () => fight(WEEK + HOUR, 'Chaos Lord', [player('Alice', 900), player('Bob', 100)]);
const badger = () => fight(WEEK + 5 * HOUR, 'Badger', [player('Alice', 50), player('Cara', 500)]);

describe('trial ledger sync merge', () => {
    test('a trial each device watched is kept, in either direction', () => {
        const phone = cycleOf(chaos());
        const desk = cycleOf(badger());
        const expected = {
            trialsRun: 2,
            rows: [
                ['Alice', 2, 950],
                ['Bob', 1, 100],
                ['Cara', 1, 500],
            ],
        };
        expect(totals(merge(phone, desk))).toEqual(expected);
        expect(totals(merge(desk, phone))).toEqual(expected);
    });

    test('one trial both devices recorded counts once, the game totals over the stream', () => {
        const stream = cycleOf(chaos());
        const settled = cycleOf(
            fight(WEEK + HOUR + 1000, 'Chaos Lord', [player('Alice', 1000), player('Bob', 90)], { basis: 'game' })
        );
        const expected = {
            trialsRun: 1,
            rows: [
                ['Alice', 1, 1000],
                ['Bob', 1, 90],
            ],
        };
        expect(totals(merge(stream, settled))).toEqual(expected);
        expect(totals(merge(settled, stream))).toEqual(expected);
    });

    test('two readings with the same totals settle on one, so the two devices stop differing', () => {
        const reading = (startedAt, manaSpent) =>
            cycleOf(
                fight(startedAt, 'Chaos Lord', [{ ...player('Alice', 900), manaSpent }, player('Bob', 100)], {
                    basis: 'game',
                })
            );
        const phone = reading(WEEK + HOUR, 40);
        const desk = reading(WEEK + HOUR + 7000, 55);
        const onPhone = merge(phone, desk);
        const onDesk = merge(desk, onPhone);
        expect(onPhone.members.alice.manaSpent).toBe(55);
        expect(onDesk).toEqual(onPhone);
        expect(merge(onPhone, onDesk)).toEqual(onPhone);
    });

    test('pulling the same copy again changes nothing', () => {
        const once = merge(cycleOf(chaos()), cycleOf(badger()));
        const again = merge(once, structuredClone(once));
        expect(again).toEqual(once);
        expect(mergeForKey('guildHistory', `guildTrialLedger_Guild__${WEEK}`).sameAs(once, again)).toBe(true);
    });

    test('rosters and trials from before per-trial figures survive', () => {
        const old = cycleOf(chaos());
        delete old.trials[0].memberFigures;
        const roster = accrueTrial(emptyLedgerCycle(WEEK, 'Guild'), badger(), {
            participation: { Badger: { names: ['Alice', 'Cara'], source: 'signup', at: WEEK + 6 * HOUR } },
        });
        for (const merged of [merge(old, roster), merge(roster, old)]) {
            expect(totals(merged)).toMatchObject({ trialsRun: 2 });
            expect(totals(merged).rows).toContainEqual(['Bob', 1, 100]);
            expect(totals(merged).rows).toContainEqual(['Alice', 2, 950]);
            expect(merged.participation.Badger.names).toEqual(['Alice', 'Cara']);
        }
    });
});

describe('trial ledger, random trials on two devices', () => {
    test('totals add up, a trial counts once, and neither merge order nor a repeat changes them', () => {
        let seed = 11;
        const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
        const int = (n) => Math.floor(rnd() * n);
        const names = ['Alice', 'Bob', 'Cara', 'Dan', 'Eve'];
        const encounters = ['Chaos', 'Badger', 'Lord'];
        let started = 0;
        const trial = () => {
            const at = int(3);
            // Two damage levels, so two readings of one trial often tie
            const players = names
                .filter(() => rnd() < 0.6)
                .map((name) => ({ ...player(name, 100 * (1 + int(2))), manaSpent: int(50) }));
            const basis = rnd() < 0.5 ? 'game' : 'stream';
            return fight(WEEK + (at + 1) * 5 * HOUR + (started += 1000), encounters[at], players, { basis });
        };
        const sum = (list, field) => list.reduce((total, item) => total + item[field], 0);

        for (let run = 0; run < 150; run++) {
            let a = cycleOf();
            let b = cycleOf();
            const seen = new Set();
            for (let i = int(8); i >= 0; i--) {
                const next = trial();
                if (!next) continue;
                seen.add(next.encounter);
                if (rnd() < 0.5) a = accrueTrial(a, next);
                else b = accrueTrial(b, next);
                if (rnd() < 0.2) a = merge(a, b);
            }
            const ab = merge(a, b);
            const ba = merge(b, a);
            for (const cycle of [ab, ba]) {
                expect(cycle.trials).toHaveLength(seen.size);
                for (const field of ['damage', 'healing', 'damageTaken', 'deaths']) {
                    expect(sum(Object.values(cycle.members), field)).toBe(
                        sum(
                            cycle.trials.map((t) => t.totals),
                            field
                        )
                    );
                }
            }
            expect(sum(Object.values(ba.members), 'damage')).toBe(sum(Object.values(ab.members), 'damage'));
            // What one device uploads, the other takes, and then neither has anything new
            const settled = merge(b, ab);
            expect(merge(ab, settled)).toEqual(settled);
            expect(merge(settled, ab)).toEqual(settled);
        }
    });
});
