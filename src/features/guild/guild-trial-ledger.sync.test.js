/**
 * The ledger across two devices.
 *
 * Each device only records the fights it watched, so a pull that writes the other copy over this one loses
 * trials. The registered merge folds the two cycle records trial by trial.
 */

import { describe, expect, test, vi } from 'vitest';

const server = vi.hoisted(() => ({ test: false }));
vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => server.test,
}));

import { accrueTrial, emptyLedgerCycle, foldLedgerCycles, sessionContribution } from './guild-trial-ledger.js';
import { mergeForKey } from '../../utils/sync-merge-registry.js';
import { addsToRemote, exchangeBaseline, mergeForUpload } from '../sync/sync-payload.js';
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
const pull = (a, b) => mergeForKey('guildHistory', `guildTrialLedger_Guild__${WEEK}`).foldPull(a, b);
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

describe('one fight two devices could not name alike', () => {
    const both = (a, b) => [merge(a, b), merge(b, a)];
    const party = [player('Alice', 900), player('Bob', 100)];

    test('unnamed on one or both sides it counts once, and a known name is kept', () => {
        for (const [mine, theirs, name] of [
            [null, null, null],
            [null, 'Badger', 'Badger'],
        ]) {
            const phone = cycleOf(fight(WEEK + HOUR, mine, party));
            const desk = cycleOf(fight(WEEK + HOUR + 9000, theirs, party));
            for (const merged of both(phone, desk)) {
                expect(merged.trials).toHaveLength(1);
                expect(merged.trials[0].encounter).toBe(name);
                expect(merged.members.alice).toMatchObject({ trials: 1, damage: 900 });
            }
        }
    });

    test('a short watch closed late is matched to the full one by the fight start', () => {
        const full = fight(WEEK + HOUR, 'Badger', party);
        const short = { ...fight(WEEK + HOUR + 1000, null, party), at: full.at + HOUR, seconds: 30 };
        for (const merged of both(cycleOf(full), cycleOf({ ...short, cycleAt: full.cycleAt + 5000 }))) {
            expect(merged.trials).toHaveLength(1);
        }
    });

    test('parties sharing the hour, and one party on another day, stay two trials', () => {
        const mine = cycleOf(fight(WEEK + HOUR, null, party));
        const other = cycleOf(fight(WEEK + HOUR + 1000, null, [player('Cara', 500), player('Dan', 1)]));
        const later = cycleOf(fight(WEEK + 25 * HOUR, null, party));
        for (const theirs of [other, later]) {
            for (const merged of both(mine, theirs)) expect(merged.trials).toHaveLength(2);
        }
    });

    test('two tabs folding one fight into one record count it once too', () => {
        const cycle = cycleOf(fight(WEEK + HOUR, null, party), fight(WEEK + HOUR + 9000, 'Badger', party));
        expect(cycle.trials).toHaveLength(1);
        expect(cycle.trials[0].encounter).toBe('Badger');
        expect(cycle.members.alice.trials).toBe(1);
    });

    test('on the test server a fight with no start is not taken for another day of it', () => {
        server.test = true;
        const day = (n) => WEEK + 22 * HOUR + n * 24 * HOUR;
        const two = cycleOf(
            fight(day(0), 'Chaos Lord', [player('Alice', 100)]),
            fight(day(1), 'Chaos Lord', [player('Alice', 200)])
        );
        const unanchored = { ...fight(day(1) + 5000, 'Chaos Lord', [player('Alice', 250)]), cycleAt: null };
        for (const merged of both(two, cycleOf(unanchored))) {
            expect(merged.trials.map((t) => t.totals.damage)).toEqual([100, 250]);
        }
        server.test = false;
    });

    test('readings that differ only in tier or length settle on one', () => {
        const reading = (tier) => cycleOf({ ...fight(WEEK + HOUR, 'Badger', party), tier });
        const [one, two] = both(reading(5), reading(null));
        expect(one).toEqual(two);
        expect(one.trials[0].tier).toBe(5);
    });
});

describe('trials from before per-trial figures', () => {
    const old = (...contributions) => {
        const cycle = cycleOf(...contributions);
        for (const trial of cycle.trials) delete trial.memberFigures;
        return cycle;
    };

    test('old trials only one copy holds are added to the other share, once each', () => {
        const mixed = accrueTrial(old(chaos()), badger());
        const other = old(
            fight(WEEK + 20 * HOUR, 'X', [player('Zed', 1)]),
            fight(WEEK + 22 * HOUR, 'Y', [player('Zed', 1)])
        );
        const third = cycleOf(fight(WEEK + 30 * HOUR, 'Z', [player('Alice', 7)]));
        const orders = [merge(merge(mixed, other), third), merge(third, merge(other, mixed))];
        for (const merged of orders) {
            expect(totals(merged)).toEqual({
                trialsRun: 5,
                rows: [
                    ['Alice', 3, 957],
                    ['Bob', 1, 100],
                    ['Cara', 1, 500],
                    ['Zed', 2, 2],
                ],
            });
        }
        expect(orders[0]).toEqual(orders[1]);
        for (const copy of [mixed, other, third]) expect(merge(orders[0], copy)).toEqual(orders[0]);
    });

    test('an old trial with no name takes the one the other copy knows, and keeps its tallies', () => {
        const players = [player('Alice', 900), player('Bob', 100)];
        const unnamed = old(fight(WEEK + HOUR, null, players));
        const named = chaos();
        for (const merged of [merge(unnamed, cycleOf(named)), merge(cycleOf(named), unnamed)]) {
            expect(merged.trials).toHaveLength(1);
            expect(merged.trials[0].encounter).toBe('Chaos Lord');
            expect(totals(merged)).toEqual(totals(unnamed));
            expect(merge(merged, unnamed)).toEqual(merged);
            expect(merge(merged, cycleOf(named))).toEqual(merged);
        }
    });

    test('where the old trials cross, a pull keeps the local share and no total is raised', () => {
        const a = old(chaos(), badger());
        const b = old(chaos(), fight(WEEK + 20 * HOUR, 'X', [player('Zed', 1)]));
        expect(totals(pull(a, b))).toEqual(totals(a));
        expect(totals(pull(b, a))).toEqual(totals(b));
        expect(merge(a, b)).toEqual(merge(b, a));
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

describe('trial ledger, random unnamed and old trials on three devices', () => {
    test('the devices settle, keep their own fights, and no trial is doubled or total raised', () => {
        let seed = 5;
        const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
        const int = (n) => Math.floor(rnd() * n);
        const parties = [['Alice', 'Bob'], ['Cara'], ['Dan', 'Eve', 'Fay']];
        let id = 0;
        const read = (party) => {
            const players = parties[party].map((name) => player(name, 100 * (1 + int(3))));
            const contribution = fight(WEEK + HOUR + (id += 7), `e${party}`, players, {
                basis: rnd() < 0.4 ? 'game' : 'stream',
            });
            return rnd() < 0.35 ? { ...contribution, encounter: null } : contribution;
        };

        for (let run = 0; run < 100; run++) {
            const seen = new Set();
            let oldTrials = 0;
            const own = [];
            const devices = [0, 1, 2].map(() => {
                let cycle = cycleOf();
                parties.forEach((_, party) => {
                    if (rnd() < 0.5) return;
                    cycle = accrueTrial(cycle, read(party));
                    seen.add(party);
                    if (rnd() < 0.3) {
                        delete cycle.trials.at(-1).memberFigures;
                        oldTrials += 1;
                    }
                });
                own.push(cycle.trials.map((trial) => trial.memberKeys.join()));
                return cycle;
            });
            let cloud = cycleOf();
            const sync = (i) => {
                devices[i] = merge(devices[i], cloud);
                cloud = merge(cloud, devices[i]);
            };
            for (const i of [0, 1, 2, 0, 1, 2]) sync(i);
            // Copies whose old trials cross keep their own share, so only clean runs end identical
            if (oldTrials < 2) {
                expect(devices[1]).toEqual(devices[0]);
                expect(devices[2]).toEqual(devices[0]);
            }
            const before = structuredClone(devices);
            for (const i of [0, 1, 2]) sync(i);
            expect(devices).toEqual(before);
            devices.forEach((device, i) => {
                const parties = device.trials.map((trial) => trial.memberKeys.join());
                expect(parties).toEqual(expect.arrayContaining(own[i]));
            });
            if (oldTrials) expect(cloud.trials.length).toBeLessThanOrEqual(seen.size);
            else expect(cloud.trials).toHaveLength(seen.size);
            for (const tally of Object.values(cloud.members)) {
                expect(tally.trials).toBeLessThanOrEqual(1);
                expect(tally.damage).toBeLessThanOrEqual(300);
            }
        }
    });
});

describe('old trials of one week that cross between two copies', () => {
    const KEY = `guildTrialLedger_Guild__${WEEK}`;
    const registration = () => mergeForKey('guildHistory', KEY);
    // Four fights a cycle apart; "old" is one saved before trials kept per-member figures
    const nth = (n) => fight(WEEK + HOUR + n * 5 * HOUR, `e${n}`, [player(`P${n}`, 100 + n), player(`Q${n}`, 1)]);
    const week = (old, fresh) => {
        const cycle = cycleOf(...[...old, ...fresh].map(nth));
        for (const trial of cycle.trials) {
            if (old.some((n) => trial.encounter === `e${n}`)) delete trial.memberFigures;
        }
        return cycle;
    };
    const held = (cycle) => cycle.trials.map((trial) => trial.encounter).sort();
    const a = () => week([0], [2]);
    const b = () => week([2], [3]);
    const c = () => week([0, 1], [2, 3]);

    test('a pull never drops a trial this device has', () => {
        const ab = merge(a(), b());
        expect(held(ab)).toEqual(['e0', 'e2', 'e3']);
        expect(held(registration().foldPull(c(), ab))).toEqual(['e0', 'e1', 'e2', 'e3']);
        expect(held(pull(ab, c()))).toEqual(held(ab));
    });

    test('a pull that takes this device as newer still keeps its own trials', () => {
        // The sync hands the download first only to a fold that is its own pull fold; this one must not be
        expect(registration().mergeForPull).not.toBe(registration().merge);
    });

    test('a share held whole by the other copy is still taken from the other copy', () => {
        expect(held(merge(week([0], []), week([0, 1], [])))).toEqual(['e0', 'e1']);
        expect(held(merge(week([0], []), week([1], [])))).toEqual(['e0', 'e1']);
    });
});

describe('two fights at once, one with no encounter', () => {
    const party = (...names) => names.map((name) => player(name, 100));
    test('parties of two or more need two names in common', () => {
        const unnamed = fight(WEEK + HOUR + 1000, null, party('A', 'B'));
        const other = fight(WEEK + HOUR, 'Badger', party('B', 'E', 'F', 'G'));
        expect(cycleOf(unnamed, other).trials).toHaveLength(2);
        expect(merge(cycleOf(unnamed), cycleOf(other)).trials).toHaveLength(2);
    });

    test('a lone watcher still joins the fight that names them', () => {
        const unnamed = fight(WEEK + HOUR + 1000, null, party('A'));
        expect(cycleOf(fight(WEEK + HOUR, 'Badger', party('A', 'E')), unnamed).trials).toHaveLength(1);
    });
});

describe('old trials that cross between several devices, through the real upload', () => {
    const KEY = `guildTrialLedger_Guild__${WEEK}`;
    // 'everything', or the upload leaves the gist's history stores out and never merges
    const text = (cycle) =>
        JSON.stringify({ formatVersion: 1, syncScope: 'everything', stores: { guildHistory: { [KEY]: cycle } } });
    const read = (payload) => JSON.parse(payload).stores.guildHistory[KEY];
    // Each device's clock reads a fight a little differently, and a player is in one fight only, so a share
    // that is swapped out takes that player and their times with it
    const nth = (n, damage, late) => fight(WEEK + HOUR + n * 5 * HOUR + late, `e${n}`, [player(`P${n}`, damage)]);

    test('uploads stop, and no pull drops a trial the device has', () => {
        let seed = 7;
        const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
        const loops = [];
        const lost = [];
        for (let run = 0; run < 120; run++) {
            const count = 2 + (run % 3);
            const allOld = run % 2 === 0;
            const devices = Array.from({ length: count }, () => {
                const fights = [0, 1, 2, 3].filter(() => rnd() < 0.5);
                const late = Math.floor(rnd() * 30) * 1000;
                const cycle = cycleOf(...fights.map((n) => nth(n, 100 + Math.floor(rnd() * 3), late)));
                for (const trial of cycle.trials) if (allOld || rnd() < 0.6) delete trial.memberFigures;
                return { cycle, own: cycle.trials.map((t) => t.encounter), baseline: null };
            });
            let gist = cycleOf();
            let pushes = 0;
            for (let round = 0; round < 8; round++) {
                pushes = 0;
                // Whoever syncs next is chance, as between machines on their own timers
                for (const device of [...devices].sort(() => rnd() - 0.5)) {
                    const { foldPull } = mergeForKey('guildHistory', KEY);
                    // A pull is a startup or a press; an automatic upload goes without one
                    if (rnd() < 0.25) device.cycle = foldPull(device.cycle, structuredClone(gist));
                    const local = text(device.cycle);
                    if (addsToRemote(local, text(gist))) {
                        const out = mergeForUpload(local, text(gist), device.baseline);
                        gist = read(typeof out === 'string' ? out : out.text);
                        pushes += 1;
                    }
                    device.baseline = exchangeBaseline(text(gist), local);
                }
            }
            if (pushes) loops.push(run);
            for (const device of devices) {
                const held = device.cycle.trials.map((t) => t.encounter);
                if (!device.own.every((encounter) => held.includes(encounter))) lost.push(run);
            }
        }
        expect(loops).toEqual([]);
        expect(lost).toEqual([]);
    });
});
