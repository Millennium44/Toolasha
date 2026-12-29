/**
 * A frozen page replayed through the three meters that divide by the fight clock.
 *
 * Seen on the test server: 90 s of blocked main thread leaves the socket open, and the queued
 * `battle_updated` messages are handled within a few hundred ms. Each recording here is played
 * once as recorded and once with a freeze put into it (every message of the frozen stretch handed
 * over at its end, 5 ms apart), and the figures are compared.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import five from '../../utils/__fixtures__/combat-five.json';
import party from '../../utils/__fixtures__/combat-party.json';

const listeners = vi.hoisted(() => ({}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ abilityDetailMap: {}, itemDetailMap: {} }),
        getCurrentCharacterId: () => null,
        getInventory: () => [],
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/profile-manager.js', () => ({ sharedClassEvidenceFor: () => null }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => (listeners[type] ||= new Set()).add(handler),
        off: (type, handler) => listeners[type]?.delete(handler),
    },
}));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({ default: { getLatestData: () => null } }));

const tracker = await import('./damage-tracker.js');
const taken = await import('./damage-taken-tracker.js');
const { default: dps } = await import('./combat-dps.js');

const START = Date.parse('2026-12-23T00:00:00Z');
const BURST_SPACING = 5;

/**
 * A recording's messages, each with a time of arrival. A trimmed one states none for its
 * `new_battle`: it comes before the first tick by a windup, as the game sends it.
 */
function timed(recording) {
    let last = 0;
    return recording.ticks.map((tick, index) => {
        const next = recording.ticks.slice(index).find((later) => later.at !== undefined)?.at ?? last;
        last = tick.at ?? Math.max(last, next - 500);
        return { ...tick, at: last };
    });
}

/** A recording played over and over, as one long session */
function repeated(recording, times) {
    const once = timed(recording);
    const length = once[once.length - 1].at - once[0].at + 3000;
    return Array.from({ length: times }, (_, round) =>
        once.map((tick) => ({ ...tick, at: tick.at + round * length }))
    ).flat();
}

/**
 * One battle that lasts `count` ticks, 1.2 s apart.
 * @param {number} count
 */
function oneBattle(count) {
    const unit = (health, extra) => ({ cHP: health, mHP: 10_000_000, cMP: 1000, mMP: 1000, ...extra });
    const messages = [
        {
            at: 0,
            type: 'new_battle',
            payload: {
                battleId: 7,
                players: [{ name: 'A', currentHitpoints: 5000, maxHitpoints: 5000 }],
                monsters: [
                    {
                        hrid: '/monsters/fly',
                        currentHitpoints: 10_000_000,
                        combatDetails: { maxHitpoints: 10_000_000 },
                    },
                ],
            },
        },
    ];
    for (let index = 1; index <= count; index++) {
        messages.push({
            at: index * 1200,
            type: 'battle_updated',
            payload: {
                battleId: 7,
                pMap: {
                    0: { cHP: 5000 - (index % 3) * 100, cMP: 1000, dmgCounter: 1, atkCounter: index, isAutoAtk: true },
                },
                mMap: { 0: unit(10_000_000 - index * 500, { dmgCounter: index, critCounter: 0 }) },
            },
        });
    }
    return messages;
}

/**
 * Freeze the page: what would have arrived in `[from, from + length)` arrives together at its end.
 * @param {Array} messages
 * @param {Array<[number, number]>} stalls - `[from, length]`, ms into the run
 */
function freeze(messages, stalls) {
    let free = 0;
    return messages.map((message) => {
        let at = message.at;
        for (const [from, length] of stalls) if (at >= from && at < from + length) at = from + length;
        if (at < free) at = free;
        free = at === message.at ? at : at + BURST_SPACING;
        return { ...message, at };
    });
}

/** A seeded random number generator, 0 to 1 */
function seeded(seed) {
    let state = seed;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * A freeze whose backlog is worked off unevenly: 2 to 40 ms a message, and now and then the page
 * stops for 100 to 1,500 ms to do something of its own.
 */
function freezeUnevenly(messages, stalls, seed) {
    const random = seeded(seed);
    let free = 0;
    return messages.map((message) => {
        let at = message.at;
        for (const [from, length] of stalls) if (at >= from && at < from + length) at = from + length;
        const queued = at !== message.at || at < free;
        if (at < free) at = free;
        if (queued) {
            free = at + 2 + random() * 38;
            if (random() < 0.03) free += 100 + random() * 1400;
        }
        return { ...message, at };
    });
}

function replay(messages, offset = 0, onMessage = null) {
    tracker.default.initialize();
    taken.default.initialize();
    dps.initialize();
    for (const message of messages) {
        vi.setSystemTime(START + offset + message.at);
        for (const handler of listeners[message.type] || []) handler(message.payload, { socket: message.socket });
        onMessage?.(message);
    }
    const dealt = tracker.damageBreakdown();
    const received = taken.takenBreakdown();
    const figures = {
        damage: dealt.team.damage,
        seconds: dealt.seconds,
        takenSeconds: dealt.takenSeconds,
        dps: dealt.team.dps,
        hps: dealt.healing.hps,
        time: dealt.time,
        incomingSeconds: received.seconds,
        incomingDps: received.players[0]?.dps ?? null,
        rowSeconds: dps.seconds,
        rowDps: dps.dps,
    };
    tracker.default.cleanup();
    taken.default.cleanup();
    dps.disable();
    return figures;
}

const baselines = new Map();

/**
 * The figures of a recording played with no freeze, each played once: the same messages give the same figures.
 * `part` names the messages `keep` leaves in.
 */
function unfrozen(messages, part = 'all', keep = null) {
    if (!baselines.has(messages)) baselines.set(messages, new Map());
    const parts = baselines.get(messages);
    if (!parts.has(part)) parts.set(part, replay(keep ? messages.filter(keep) : messages));
    return structuredClone(parts.get(part));
}

/** Percent off the unfrozen figure */
const error = (frozen, plain) => (100 * (frozen - plain)) / plain;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const SESSIONS = {
    'many battles (five players)': repeated(five, 8),
    'many battles (two players)': repeated(party, 9),
    'one battle': oneBattle(900),
};

describe.each(Object.entries(SESSIONS))('a freeze, %s', (_name, messages) => {
    test.each([5, 30, 59, 61, 120, 600])('%i s', (length) => {
        const plain = unfrozen(messages);
        // Several places, so no one alignment with a battle's start decides it
        for (const from of [120_000, 151_300, 187_000, 222_900]) {
            const frozen = replay(freeze(messages, [[from, length * 1000]]));
            expect(frozen.damage).toBe(plain.damage);
            for (const figure of ['dps', 'rowDps', 'incomingDps']) {
                expect(Math.abs(error(frozen[figure], plain[figure]))).toBeLessThan(4);
            }
        }
    });
});

/** Every message of a span lost, and what follows arriving over a new socket with a fresh `new_battle` */
function disconnect(messages, from, length) {
    const [before, after] = [{ id: 1 }, { id: 2 }];
    const restate = messages.filter((message) => message.type === 'new_battle' && message.at < from + length).at(-1);
    const rest = messages.filter((message) => message.at >= from + length);
    // The restatement is followed at once by the live ticks, as close together as a five-player party sends them
    const resume = rest[0].at - 5;
    return [
        ...messages.filter((message) => message.at < from).map((message) => ({ ...message, socket: before })),
        { ...restate, at: resume, socket: after },
        ...rest.map((message) => ({ ...message, socket: after })),
    ];
}

describe.each(Object.entries(SESSIONS))('a freeze worked off unevenly, %s', (_name, messages) => {
    test.each([5, 30, 59, 61, 120, 600])('%i s', (length) => {
        const plain = unfrozen(messages);
        for (const [seed, from] of [120_000, 151_300, 187_000, 222_900].entries()) {
            const frozen = replay(freezeUnevenly(messages, [[from, length * 1000]], seed + 1));
            expect(frozen.damage).toBe(plain.damage);
            for (const figure of ['dps', 'rowDps', 'incomingDps']) {
                expect(Math.abs(error(frozen[figure], plain[figure]))).toBeLessThan(5);
            }
        }
    });
});

/**
 * Arrival gaps in ms from a live freeze on the test server (solo, Twilight Zone T4), "N" marking a
 * `new_battle`. The 90136 is the freeze; what follows it is the backlog, worked off with pauses.
 */
const LIVE =
    'N0 941 947 472 115 213 148 233 220 29 914 493 232 221 1028 870 17 933 949 96 2694 221 N36 1298 202 863 ' +
    '177 451 1496 243 229 1024 1114 52 292 38 1496 488 229 230 549 229 215 383 563 235 13 198 96 849 950 683 ' +
    '226 39 949 106 904 N2030 937 949 90136 13 3 4 4 4 3 3 3 3 2 3 3 2 91 5 N8 11 7 6 4 13 14 6 7 7 7 6 6 ' +
    '6 6 5 5 6 6 5 7 7 7 5 10 10 6 140 8 N11 19 5 6 7 7 6 5 6 6 6 7 6 5 5 7 11 5 6 81 N5 10 6 4 5 5 5 4 9 ' +
    '4 5 4 3 5 3 5 5 7 7 6 5 5 6 5 6 58 2 6 3 4 3 3 3 6 3 2 6 4 5 5 33 45 N3 7 5 2 2 2 2 2 3 3 2 4 2 2 35 ' +
    'N3 6 3 2 2 3 7 3 2 3 2 3 2 5 2 4 2 34 1 2 2 2 2 2 2 2 2 1 2 2 3 3 5 5 3 6 3 2 3 2 3 3 2 2 2 3 2 2 ' +
    '322 858 119 827 224 220 52 2 N2970 948 948 122';

/**
 * The trace as messages: one monster a battle, dead for the 3 s respawn before each `new_battle` (in
 * the backlog, from the tick before it), one hit on it every other tick.
 */
function liveMessages() {
    let at = 0;
    const trace = LIVE.split(' ').map((token) => {
        const battle = token.startsWith('N');
        at += Number(battle ? token.slice(1) : token);
        return { battle, at, gap: Number(battle ? token.slice(1) : token) };
    });
    const freezeAt = trace.findIndex((entry) => entry.gap === 90136);
    const kills = new Set();
    for (const [index, entry] of trace.entries()) {
        if (!entry.battle || index === 0) continue;
        let kill = index - 1;
        const queued = index > freezeAt && entry.gap < 100;
        while (!queued && entry.at - trace[kill].at < 2800) kill -= 1;
        kills.add(kill);
    }
    let battleId = 0;
    let health = 0;
    return trace.map(({ battle, at }, index) => {
        if (battle) {
            battleId += 1;
            health = 1_000_000;
            const monster = {
                hrid: '/monsters/fly',
                currentHitpoints: health,
                combatDetails: { maxHitpoints: health },
            };
            return {
                at,
                type: 'new_battle',
                payload: { battleId, players: [{ name: 'A', currentHitpoints: 5000 }], monsters: [monster] },
            };
        }
        health = kills.has(index) ? 0 : health > 0 ? health - 100 : 0;
        return {
            at,
            type: 'battle_updated',
            payload: {
                battleId,
                pMap: { 0: { cHP: 5000, cMP: 1000, dmgCounter: 1, atkCounter: index, isAutoAtk: true } },
                mMap: { 0: { cHP: health, mHP: 1_000_000, cMP: 1, mMP: 1, dmgCounter: index, critCounter: 0 } },
            },
        };
    });
}

describe('the live freeze', () => {
    test('its backlog is counted to within a tenth of what its ticks are worth', () => {
        const messages = liveMessages();
        const gaps = messages.map((message, index) => message.at - (messages[index - 1]?.at ?? 0));
        const freezeAt = gaps.indexOf(90136);
        // The backlog is drained where the gaps turn ordinary again
        const drained = gaps.findIndex((gap, index) => index > freezeAt && gap === 322);
        const alive = (from, to) =>
            messages.slice(from, to).filter((message) => Object.values(message.payload.mMap || {})[0]?.cHP > 0).length;
        const before = replay(messages.slice(0, freezeAt));
        const through = replay(messages.slice(0, drained));
        const average = before.seconds / alive(0, freezeAt);
        const worth = alive(freezeAt, drained) * average;

        expect(worth).toBeGreaterThan(60);
        expect(Math.abs(through.seconds - before.seconds - worth)).toBeLessThan(worth / 10);
        // Ordinary play after it adds only what arrives
        const rest = replay(messages);
        expect(rest.seconds - through.seconds).toBeLessThanOrEqual(
            (messages.at(-1).at - messages[drained - 1].at) / 1000 + 1
        );
    });
});

describe('what a freeze must not do', () => {
    const many = SESSIONS['many battles (five players)'];

    // Resumed in the thick of a fight, where ticks are a few ms apart and only the socket tells it from a backlog
    const busy = [150_000, 171_000, 188_000, 205_000, 222_000];

    test.each([30, 120, 600])('a %i s disconnect adds no time', (length) => {
        for (const from of busy) disconnected(from, length);
    });

    function disconnected(from, length) {
        const gone = replay(disconnect(many, from, length * 1000));
        const plain = unfrozen(many);
        // No more than the delivered stretch: the lost one is not billed at the session average
        const before = unfrozen(many, `before ${from}`, (message) => message.at < from);
        const resumed = from + length * 1000;
        const after = unfrozen(many, `from ${resumed}`, (message) => message.at >= resumed);
        expect(gone.seconds).toBeLessThanOrEqual(before.seconds + after.seconds + 0.1);
        expect(gone.seconds).toBeLessThan(plain.seconds);
    }

    test.each([30, 120])('once a %i s backlog is drained, play counts as it arrives', (length) => {
        // Late enough that even five players' backlog is worked off
        const [from, later] = [150_000, 150_000 + length * 2000 + 60_000];
        for (let seed = 1; seed <= 4; seed++) {
            const frozen = freezeUnevenly(many, [[from, length * 1000]], seed);
            const early = (message) => message.at < later;
            const gained = replay(frozen).seconds - replay(frozen.filter(early)).seconds;
            const asPlayed = unfrozen(many).seconds - unfrozen(many, `before ${later}`, early).seconds;
            expect(gained).toBeCloseTo(asPlayed, 6);
        }
    });

    test('two freezes in a row', () => {
        const plain = unfrozen(many);
        const frozen = replay(
            freeze(many, [
                [150_000, 90_000],
                [241_000, 70_000],
            ])
        );
        expect(Math.abs(error(frozen.dps, plain.dps))).toBeLessThan(2);
        expect(Math.abs(error(frozen.incomingDps, plain.incomingDps))).toBeLessThan(4);
    });

    test.each([61, 90, 600])('a device clock stepping %i s forward mid-fight bills nothing extra', (step) => {
        const plain = unfrozen(many);
        for (const from of busy) {
            const stepped = many.map((message) =>
                message.at < from ? message : { ...message, at: message.at + step * 1000 }
            );
            // One ordinary gap is dropped with the step; nothing may be added
            expect(replay(stepped).seconds).toBeLessThanOrEqual(plain.seconds + 0.001);
        }
    });

    test.each([20, 500])(
        'combat switched off and on again, first tick %i ms after the battle, adds no time',
        (windup) => {
            const first = oneBattle(100);
            const again = oneBattle(100).map((message) => ({
                ...message,
                // Ticks a few ms apart from the start, the most a backlog could be mistaken for
                at: 420_000 + (message.at === 0 ? 0 : windup + message.at / 100),
                payload: { ...message.payload, battleId: 1 },
            }));
            const both = replay([...first, ...again]);
            expect(both.seconds).toBeLessThanOrEqual(replay(first).seconds + (windup + 1200) / 1000 + 0.001);
        }
    );

    test('a device clock that is wrong by a constant changes nothing', () => {
        const messages = freeze(many, [[150_000, 120_000]]);
        const right = replay(messages);
        const wrong = replay(messages, 3 * 3600_000 + 1234);
        expect(wrong.seconds).toBeCloseTo(right.seconds, 6);
        expect(wrong.dps).toBeCloseTo(right.dps, 6);
    });

    test('a queued respawn wait is not counted as waiting for the fights inside it', () => {
        const plain = unfrozen(many);
        const frozen = replay(freeze(many, [[150_000, 120_000]]));
        expect(frozen.time.session).toBeCloseTo(plain.time.session, 0);
        expect(frozen.time.wait).toBeLessThanOrEqual(plain.time.wait + 1);
    });

    test('a party wiped during the freeze counts no time while dead', () => {
        const base = oneBattle(300);
        const fought = base.filter((message) => message.at <= 200 * 1200);
        const dead = {
            at: 201 * 1200,
            type: 'battle_updated',
            payload: { battleId: 7, pMap: { 0: { cHP: 0, cMP: 0 } }, mMap: {} },
        };
        // Ticks keep arriving while the party is down, then the next battle
        const waiting = Array.from({ length: 100 }, (_, index) => ({
            at: (202 + index) * 1200,
            type: 'battle_updated',
            payload: { battleId: 7, pMap: { 0: { cHP: 0, cMP: 0 } }, mMap: {} },
        }));
        const messages = [...fought, dead, ...waiting];
        const plain = replay(messages);
        const frozen = replay(freeze(messages, [[180 * 1200, 130_000]]));
        // The unfrozen count includes the first seconds of the wipe; the queued one need not
        expect(frozen.seconds).toBeLessThanOrEqual(plain.seconds + 0.001);
        expect(plain.seconds - frozen.seconds).toBeLessThan(5);
    });

    test('a freeze that holds only the respawn adds no fighting time', () => {
        const once = oneBattle(100);
        const next = oneBattle(100).map((message) => ({
            ...message,
            at: message.at + 140_000,
            payload: { ...message.payload, battleId: 8 },
        }));
        const messages = [...once, ...next];
        const plain = replay(messages);
        // Nothing is sent between the last tick at 120 s and the next battle at 140 s
        const frozen = replay(freeze(messages, [[121_000, 15_000]]));
        expect(frozen.seconds).toBeCloseTo(plain.seconds, 6);
    });

    test('a meter reset in the middle of a backlog never reads a negative time', () => {
        const messages = freeze(many, [[150_000, 59_000]]);
        const first = messages.findIndex((message) => message.at === 209_000);
        let seen = 0;
        replay(messages, 0, (message) => {
            if (message === messages[first + 1]) tracker.resetDamageTracker();
            seen = Math.min(seen, tracker.damageBreakdown().seconds, dps.seconds);
        });
        expect(seen).toBe(0);
    });
});

/**
 * Battles of a party of three, a tick every 1.2 s. The third player dies early in the second battle and
 * stays dead: nothing states their health again, so they are dead time from there to its end.
 */
function partyOfThree(battles, ticks) {
    const members = ['A', 'B', 'C'].map((name) => ({ name, currentHitpoints: 5000, maxHitpoints: 5000 }));
    const messages = [];
    let at = 0;
    for (let battleId = 1; battleId <= battles; battleId++) {
        const monster = { hrid: '/monsters/fly', currentHitpoints: 100_000, combatDetails: { maxHitpoints: 100_000 } };
        messages.push({
            at,
            type: 'new_battle',
            payload: { battleId, players: members, monsters: [monster] },
        });
        for (let index = 1; index <= ticks; index++) {
            at += 1200;
            const health = index === ticks ? 0 : 100_000 - index * 500;
            const pMap = { 0: { cHP: 5000, cMP: 1000, dmgCounter: index, atkCounter: index, isAutoAtk: true } };
            if (battleId === 2 && index === 3) pMap[2] = { cHP: 0, cMP: 0 };
            messages.push({
                at,
                type: 'battle_updated',
                payload: {
                    battleId,
                    pMap,
                    mMap: { 0: { cHP: health, mHP: 100_000, cMP: 1, mMP: 1, dmgCounter: index, critCounter: 0 } },
                },
            });
        }
        at += 3000;
    }
    return messages;
}

describe('a backlog holding several battles', () => {
    const messages = partyOfThree(8, 30);
    const starts = messages.filter((message) => message.type === 'new_battle').map((message) => message.at);

    test('the battle on screen is divided by its own time, not the queued battles before it', () => {
        // From ten ticks before the end of battle 2 to a few ticks into battle 5
        const frozen = freeze(messages, [[starts[2] - 15_000, starts[4] - starts[2] + 20_000]]);
        let checked = 0;
        replay(frozen, 0, () => {
            const fight = tracker.battleBreakdown();
            const incoming = taken.battleTakenBreakdown();
            // No battle lasts longer than its 30 ticks
            expect(fight.seconds).toBeLessThanOrEqual(36.1);
            expect(incoming.seconds).toBeLessThanOrEqual(36.1);
            checked += 1;
        });
        expect(checked).toBe(frozen.length);
    });

    test('the battle a backlog ends in holds the time of its own ticks', () => {
        const until = starts[4] + 12_000;
        const frozen = freeze(messages, [[starts[2] - 15_000, until - starts[2] + 15_000]]);
        let at = null;
        replay(frozen, 0, (message) => {
            // The last message of the backlog: battle 5, ten ticks in
            if (message.payload.battleId === 5 && message.payload.pMap?.[0]?.atkCounter === 9) {
                at = [tracker.battleBreakdown().seconds, taken.battleTakenBreakdown().seconds];
            }
        });
        expect(at[0]).toBeCloseTo(9 * 1.2, 0);
        expect(at[1]).toBeCloseTo(9 * 1.2, 0);
    });

    // C is down from 3.6 s into battle 2, whose last tick is at 36 s
    test.each([
        ['in the wait after a battle', 36_500, 50_000],
        ['in the middle of a fight', 12_000, 90_000],
    ])('a dead player’s time holds nothing of a freeze that began %s', (_name, into, length) => {
        const plain = unfrozen(messages).time;
        const dead = (time) => time.players.find((player) => player.name === 'C');
        const time = replay(freeze(messages, [[starts[1] + into, length]])).time;
        const row = dead(time);
        expect(row.deadInWait).toBeLessThanOrEqual(time.wait + 0.001);
        expect(row.deadInFight + row.deadInWait).toBeLessThanOrEqual(time.session);
        expect(Math.abs(row.deadInFight - dead(plain).deadInFight)).toBeLessThan(3);
        expect(Math.abs(row.deadInWait - dead(plain).deadInWait)).toBeLessThan(3.5);
    });
});

describe('damage in the first message after a freeze past a minute', () => {
    /** One long fight: a hit or a heal every tick, and one 3,000 hit in the tick the freeze ends on */
    const fight = (big) =>
        oneBattle(300).map((message, index) => {
            const unit = message.payload.pMap?.[0];
            if (!unit) return message;
            const cHP = 5000 - (index % 3) * 100 - (index === big ? 3000 : 0);
            return { ...message, payload: { ...message.payload, pMap: { 0: { ...unit, cHP, dmgCounter: index } } } };
        });
    const read = (messages) => {
        let battle = null;
        let run = null;
        replay(messages, 0, () => {
            const fightNow = taken.battleTakenBreakdown();
            battle = { ...fightNow.enemies[0], seconds: fightNow.seconds };
            run = taken.takenBreakdown();
        });
        return { battle, player: run.players[0], seconds: run.seconds };
    };
    // Tick 101 is the first to arrive once the page is back, 90 s later
    const messages = fight(101);
    const frozen = freeze(messages, [[100 * 1200 + 600, 90_000]]);

    test('is back in both rates once its time is counted', () => {
        const got = read(frozen);
        expect(got.player.damage).toBe(read(messages).player.damage);
        expect(got.player.dps).toBeCloseTo(got.player.damage / got.seconds, 6);
        expect(got.player.hps).toBeCloseTo(got.player.regen / got.seconds, 6);
        expect(got.battle.dps).toBeCloseTo(got.battle.damage / got.battle.seconds, 6);
    });

    test('stays out where nothing was queued behind it', () => {
        // A closed lid: what happened meanwhile never comes, so its time is not counted either
        const lost = messages.filter((m) => m.at <= 100 * 1200 || m.at > 100 * 1200 + 90_000);
        const at = lost.findIndex((m) => m.at > 100 * 1200);
        const hit = lost.map((m, index) =>
            index === at ? { ...m, payload: { ...m.payload, pMap: { 0: { ...m.payload.pMap[0], cHP: 1500 } } } } : m
        );
        const got = read(hit);
        expect(got.player.dps).toBeLessThan(got.player.damage / got.seconds - 5);
    });
});
