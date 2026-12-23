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
        const plain = replay(messages);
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

describe('what a freeze must not do', () => {
    const many = SESSIONS['many battles (five players)'];

    // Resumed in the thick of a fight, where ticks are a few ms apart and only the socket tells it from a backlog
    const busy = [150_000, 171_000, 188_000, 205_000, 222_000];

    test.each([30, 120, 600])('a %i s disconnect adds no time', (length) => {
        for (const from of busy) disconnected(from, length);
    });

    function disconnected(from, length) {
        const gone = replay(disconnect(many, from, length * 1000));
        const plain = replay(many);
        // No more than the delivered stretch: the lost one is not billed at the session average
        const before = replay(many.filter((message) => message.at < from));
        const after = replay(many.filter((message) => message.at >= from + length));
        expect(gone.seconds).toBeLessThanOrEqual(before.seconds + after.seconds + 0.1);
        expect(gone.seconds).toBeLessThan(plain.seconds);
    }

    test('two freezes in a row', () => {
        const plain = replay(many);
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
        const plain = replay(many);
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
        const plain = replay(many);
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
        expect(Math.abs(frozen.seconds - plain.seconds)).toBeLessThan(1);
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
