/**
 * The rotation audit through a frozen page: every recording played as recorded, and with a freeze put in.
 */
import { describe, test, expect, afterEach, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const game = vi.hoisted(() => ({ name: null, abilities: {}, socket: {}, watching: true }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterName: () => game.name,
        getInitClientData: () => ({ abilityDetailMap: game.abilities }),
        characterData: null,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: (type, handler) => (game.socket[type] = handler), off: (type) => delete game.socket[type] },
}));
// Off, the tracker counts every tick as it arrived, as it did before it knew of a freeze
vi.mock('../../utils/fight-clock.js', async (importOriginal) => {
    const original = await importOriginal();
    return { ...original, isBacklog: (clock) => game.watching && original.isBacklog(clock) };
});

const { startRotationTracker, stopRotationTracker, rotationAudit } = await import('./rotation-tracker.js');

const START = Date.parse('2026-12-23T00:00:00Z');
const folder = resolve(import.meta.dirname, '../../utils/__fixtures__');
const recordings = readdirSync(folder)
    .filter((name) => /^(combat|labyrinth)/.test(name))
    .map((name) => [name, JSON.parse(readFileSync(resolve(folder, name), 'utf8'))]);

/** A recording played three times over, each message with an arrival; a trimmed one states none for its battles */
function session(recording) {
    let last = 0;
    const once = recording.ticks.map((tick, index) => {
        const next = recording.ticks.slice(index).find((later) => later.at !== undefined)?.at ?? last;
        last = tick.at ?? Math.max(last, next - 500);
        return { ...tick, at: last };
    });
    const length = once.at(-1).at - once[0].at + 3000;
    const ticks = [0, 1, 2].flatMap((round) =>
        once.map((tick) => ({ ...tick, at: START + tick.at - once[0].at + round * length }))
    );
    return { ticks, length };
}

function freeze(ticks, from, length, spacing) {
    let free = 0;
    return ticks.map((tick) => {
        const held = tick.at >= START + from && tick.at < START + from + length;
        const at = Math.max(held ? START + from + length : tick.at, free);
        free = at === tick.at ? at : at + spacing;
        return { ...tick, at };
    });
}

/** Play a session as its first player and read the audit */
function play(recording, ticks, { watching = true } = {}) {
    stopRotationTracker();
    const opening = ticks.find((tick) => tick.type === 'new_battle');
    const seat = Object.keys(opening.payload.players)[0];
    game.name = opening.payload.players[seat].name || (opening.payload.players[seat].name = 'Me');
    game.watching = watching;
    game.abilities = { ...recording.abilityDetailMap };
    for (const tick of ticks) {
        const hrid = tick.payload.pMap?.[seat]?.abilityHrid;
        if (hrid) game.abilities[hrid] ??= { manaCost: 60, cooldownDuration: 8e9 };
    }
    startRotationTracker();
    for (const tick of ticks) {
        vi.setSystemTime(tick.at);
        game.socket[tick.type]?.(tick.payload, {});
    }
    return structuredClone(rotationAudit());
}

vi.useFakeTimers();
afterEach(() => stopRotationTracker());

describe('the rotation audit', () => {
    test.each(recordings)('%s reads exactly the same when the page kept up', (_name, recording) => {
        const { ticks } = session(recording);
        const read = play(recording, ticks);
        expect(read.tracking).toBe(true);
        expect(read).toEqual(play(recording, ticks, { watching: false }));
    });

    // A test per wait: one recording takes seconds to play this often, and all three together pass the time limit
    const waits = recordings.flatMap(([name, recording]) =>
        [12_000, 20_000, 40_000].map((wait) => [name, wait, recording])
    );
    test.each(waits)('%s: a wait of %i ms as a battle opens is not a freeze', (_name, wait, recording) => {
        const { ticks } = session(recording);
        const starts = ticks.flatMap((tick, index) => (index && tick.type === 'new_battle' ? [index] : []));
        // Six starts spread over the whole session, the first and the last among them
        const spread = new Set([0, 1, 2, 3, 4, 5].map((i) => starts[Math.round((i * (starts.length - 1)) / 5)]));
        for (const start of spread) {
            for (const from of [start, start + 1]) {
                const waited = ticks.map((tick, index) => ({ ...tick, at: tick.at + (index >= from ? wait : 0) }));
                expect(play(recording, waited)).toEqual(play(recording, waited, { watching: false }));
            }
        }
    });

    // The ones long enough that the fights left out are not most of the sample
    const long = ['combat-dungeon.json', 'combat-party.json', 'labyrinth-pyre-hunter-bleed.json'];
    const freezes = [
        [20_000, 5],
        [20_000, 100],
        [60_000, 5],
        [90_000, 100],
    ];

    test.each(long.flatMap((name) => freezes.map((freezing) => [name, ...freezing])))(
        '%s: a freeze of %i ms, worked off %i ms a message, leaves the rates standing',
        (name, length, spacing) => {
            const recording = recordings.find(([file]) => file === name)[1];
            const { ticks, length: round } = session(recording);
            const whole = play(recording, ticks);
            const late = freeze(ticks, round * 1.3, length, spacing);
            const { session: read, history } = play(recording, late);
            const { session: uncut } = play(recording, late, { watching: false });

            expect(read.seconds).toBeLessThan(whole.session.seconds);
            expect(read.manaSpent).toBeLessThan(whole.session.manaSpent);
            const off = (audit, key) => Math.abs(audit[key] / whole.session[key] - 1);
            expect(off(read, 'manaPerMinute')).toBeLessThan(0.1);
            expect(off(read, 'manaPerMinute')).toBeLessThan(off(uncut, 'manaPerMinute'));
            expect(off(read, 'regenPerMinute')).toBeLessThan(0.1);
            const rows = whole.session.abilities.filter((entry) => entry.casts > 5);
            expect(rows.length).toBeGreaterThan(2);
            for (const row of rows) {
                const same = read.abilities.find((entry) => entry.hrid === row.hrid);
                expect(Math.abs(row.uptime - same.uptime)).toBeLessThan(0.05);
                expect(Math.abs(same.castsPerMinute / row.castsPerMinute - 1)).toBeLessThan(0.1);
            }
            // No finished fight is listed with part of it missing
            const fights = whole.history.map((entry) => `${entry.casts}|${entry.manaSpent}`);
            for (const entry of history) expect(fights).toContain(`${entry.casts}|${entry.manaSpent}`);
        }
    );

    test('counting starts again after the freeze', () => {
        const run = recordings.find(([name]) => name === 'combat-run.json')[1];
        const { ticks, length: round } = session(run);
        const late = freeze(ticks, round * 1.3, 20_000, 5);
        const until = (ms) =>
            play(
                run,
                late.filter((tick) => tick.at < START + ms)
            ).session.seconds;
        expect(until(round * 3)).toBeGreaterThan(until(round * 1.3) + 60);
    });
});
