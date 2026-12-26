/**
 * What the worker entry hands the engine.
 *
 * The module installs a global `onmessage` and answers with `postMessage`, so
 * with both stubbed it is an ordinary function. What is worth pinning here is
 * the labyrinth wiring: `fullAbilities` defaults ON inside Labyrinth (`!== false`),
 * and the entry coercing it with `=== true` turned an absent field into the
 * stripped tier-0 monster — the opposite of the documented default, and a
 * monster missing its stun/shred kit reads as an easier clear than it is.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const harness = vi.hoisted(() => ({
    labyrinthArgs: [],
    posted: [],
    gameDataSet: [],
    captureCalls: [],
    simulateThrows: false,
    trialCalls: [],
    players: [],
    respawnIntervals: [],
    keepBuffs: [],
    credits: [],
}));

vi.mock('./engine/labyrinth.js', () => ({
    default: class {
        constructor(...args) {
            harness.labyrinthArgs.push(args);
            this.buffs = [];
            this.zoneFight = args[5]?.zoneFight === true;
            this.fullAbilities = args[4] !== false;
        }
    },
}));

vi.mock('./engine/zone.js', () => ({
    default: class {
        constructor(hrid) {
            this.hrid = hrid;
            this.buffs = [];
            this.isDungeon = false;
        }
    },
}));

vi.mock('./engine/player.js', () => ({
    default: {
        createFromDTO: (dto) => {
            harness.players.push(dto);
            return { ...dto };
        },
    },
}));

vi.mock('./engine/combat-simulator.js', () => ({
    default: class {
        simulate() {
            harness.respawnIntervals.push(this.playerRespawnInterval);
            harness.keepBuffs.push(this.keepBuffsOnRespawn);
            harness.credits.push(this.creditsDamage);
            if (harness.simulateThrows) throw new Error('a monster the engine could not build');
            return { encounters: 0 };
        }
    },
    setPlayerDetailsCapture: (on) => harness.captureCalls.push(['player', on]),
    getCapturedPlayerDetails: () => null,
}));

vi.mock('./engine/game-data.js', () => ({ setGameData: (data) => harness.gameDataSet.push(data) }));
vi.mock('./engine/rng.js', () => ({ seedSimRng: () => {} }));
vi.mock('./engine/guild-combat-simulator.js', () => ({
    simulateGuildCombat: (...args) => {
        harness.trialCalls.push(args);
        return { kind: 'combat' };
    },
}));
vi.mock('./engine/guild-skilling-simulator.js', () => ({
    simulateGuildSkilling: (...args) => {
        harness.trialCalls.push(args);
        return { kind: 'skilling' };
    },
}));
vi.mock('./engine/extra-buffs.js', () => ({ buildPlayerExtraBuffs: () => [] }));
vi.mock('./engine/combat-unit.js', async (importOriginal) => ({
    // Every real export (EXPOSED_BUFF_TYPE, the class) stays; only the capture hooks are watched
    ...(await importOriginal()),
    setBuffCapture: (on) => harness.captureCalls.push(['buffs', on]),
    getCapturedMonsterBuffs: () => ({}),
}));

/** The message shape the runner posts, with the labyrinth block under test. */
function startMessage(labyrinth) {
    return {
        data: {
            type: 'start_simulation',
            taskId: 1,
            gameData: {},
            playerDTOs: [{ hrid: 'player1', food: [null], drinks: [null] }],
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            simulationTimeLimit: 1,
            extraBuffs: [],
            labyrinth,
        },
    };
}

beforeEach(async () => {
    harness.labyrinthArgs = [];
    harness.posted = [];
    harness.gameDataSet = [];
    harness.captureCalls = [];
    harness.simulateThrows = false;
    harness.trialCalls = [];
    harness.players = [];
    harness.respawnIntervals = [];
    harness.keepBuffs = [];
    harness.credits = [];
    vi.stubGlobal('postMessage', (message) => harness.posted.push(message));
    vi.stubGlobal('onmessage', null);
    vi.resetModules();
    await import('./combat-sim-worker-entry.js');
});

afterEach(() => {
    vi.unstubAllGlobals();
});

/** The fullAbilities argument the entry passed to Labyrinth. */
function fullAbilitiesArg() {
    return harness.labyrinthArgs[0][4];
}

describe('combat scrolls in a labyrinth sim', () => {
    const withScrolls = (labyrinth) => {
        const message = startMessage(labyrinth);
        message.data.playerDTOs[0].scrollBuffs = ['/buff_types/damage'];
        return message;
    };

    test('are stripped from the player inside the labyrinth', () => {
        globalThis.onmessage(withScrolls({ roomLevel: 10, crates: [] }));
        expect(harness.players[0].scrollBuffs).toEqual([]);
    });

    test('stay on for an isolated zone fight', () => {
        globalThis.onmessage(withScrolls({ roomLevel: 10, crates: [], zoneFight: true }));
        expect(harness.players[0].scrollBuffs).toEqual(['/buff_types/damage']);
    });

    test('stay on for an ordinary combat sim', () => {
        globalThis.onmessage(withScrolls(null));
        expect(harness.players[0].scrollBuffs).toEqual(['/buff_types/damage']);
    });
});

describe('the player respawn a run asks for', () => {
    test('reaches the simulator in ns', () => {
        const message = startMessage(null);
        message.data.playerRespawnSeconds = 15;
        globalThis.onmessage(message);
        expect(harness.respawnIntervals).toEqual([15e9]);
        // The test server's respawn keeps the player's buffs too
        expect(harness.keepBuffs).toEqual([true]);
    });

    test("is left to the engine's own when the message carries none", () => {
        globalThis.onmessage(startMessage(null));
        // The mock has no default of its own, so an untouched simulator reads undefined here
        expect(harness.respawnIntervals).toEqual([undefined]);
        expect(harness.keepBuffs).toEqual([undefined]);
    });
});

test('a run credits damage to teammates only when its message asks', () => {
    for (const creditDamage of [true, false, undefined]) {
        const message = startMessage(null);
        message.data.creditDamage = creditDamage;
        globalThis.onmessage(message);
    }
    expect(harness.credits).toEqual([true, false, false]);
});

describe('drinks and food in a labyrinth sim', () => {
    // Drink slots do not run in the Labyrinth: only its crates supply coffee and tea buffs
    const COFFEE = { hrid: '/items/wisdom_coffee', triggers: null };
    const FOOD = { hrid: '/items/donut', triggers: null };
    const withConsumables = (labyrinth) => {
        const message = startMessage(labyrinth);
        message.data.playerDTOs[0].drinks = [COFFEE, { hrid: '/items/power_coffee', triggers: null }, null];
        message.data.playerDTOs[0].food = [FOOD, null, null];
        return message;
    };

    test('are emptied from every slot inside the labyrinth', () => {
        globalThis.onmessage(withConsumables({ roomLevel: 10, crates: ['/items/expert_coffee_crate'] }));
        expect(harness.players[0].drinks).toEqual([null, null, null]);
        expect(harness.players[0].food).toEqual([null, null, null]);
    });

    test('stay worn for an ordinary combat sim and an isolated zone fight', () => {
        globalThis.onmessage(withConsumables(null));
        globalThis.onmessage(withConsumables({ roomLevel: 10, crates: [], zoneFight: true }));
        for (const player of harness.players) {
            expect(player.drinks[0]).toEqual(COFFEE);
            expect(player.food[0]).toEqual(FOOD);
        }
    });
});

describe('the labyrinth monster the worker builds', () => {
    test.each(['combat', 'skilling'])('returns individual %s attempts only when explicitly requested', (kind) => {
        for (const returnAttempts of [undefined, false, true]) {
            globalThis.onmessage({
                data: { type: 'start_guild_trial_simulation', taskId: 'trial', scenario: { kind }, returnAttempts },
            });
            expect(harness.trialCalls.at(-1)[2]).toBe(returnAttempts === true);
        }
    });
    test.each(['combat', 'skilling'])('routes the %s trial request separately from normal combat', (kind) => {
        globalThis.onmessage({
            data: { type: 'start_guild_trial_simulation', taskId: 'trial', gameData: {}, scenario: { kind } },
        });
        expect(harness.posted).toEqual([{ type: 'result', taskId: 'trial', simResult: { kind } }]);
        expect(harness.labyrinthArgs).toEqual([]);
    });
    test('only adds diagnostic tracing when explicitly requested', () => {
        const message = startMessage(null);
        globalThis.onmessage(message);
        expect(harness.posted[0].simResult.combatTrace).toBeUndefined();

        message.data.captureTrace = { maxEvents: 25 };
        message.data.seed = 42;
        globalThis.onmessage(message);
        expect(harness.posted[1].simResult.combatTrace).toMatchObject({
            seed: 42,
            maxEvents: 25,
            events: [],
            truncated: false,
        });

        delete message.data.captureTrace;
        globalThis.onmessage(message);
        expect(harness.posted[2].simResult.combatTrace).toBeUndefined();
    });

    test('a caller who says nothing gets the full ability kit', () => {
        globalThis.onmessage(startMessage({ monsterHrid: '/monsters/x', roomLevel: 100 }));

        expect(harness.posted[0].type).toBe('result');
        // Passed through raw, so Labyrinth's own `!== false` default applies
        expect(fullAbilitiesArg()).not.toBe(false);
        expect(fullAbilitiesArg() !== false).toBe(true);
    });

    test('an explicit true is still true', () => {
        globalThis.onmessage(startMessage({ monsterHrid: '/monsters/x', roomLevel: 100, fullAbilities: true }));

        expect(fullAbilitiesArg()).toBe(true);
    });

    test('and only an explicit false opts into the stripped tier-0 monster', () => {
        globalThis.onmessage(startMessage({ monsterHrid: '/monsters/x', roomLevel: 100, fullAbilities: false }));

        expect(fullAbilitiesArg()).toBe(false);
    });
});

/**
 * What a worker that is used twice does about the game data.
 *
 * The runner keeps a finished worker warm and sends the next chunk without the
 * game data when that worker was already given the same maps — the payload is
 * the largest thing in the message and structuredClone copies all of it across
 * on every post. That only works if the entry leaves the engine singleton alone
 * when the field is absent; calling `setGameData(undefined)` would blank it and
 * the second run would fail on the first map it read.
 */
describe('game data across two messages to the same worker', () => {
    /** A minimal run, with the game data included or left out. */
    const message = (gameData) => ({
        data: {
            type: 'start_simulation',
            taskId: 1,
            ...(gameData ? { gameData } : {}),
            playerDTOs: [],
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            simulationTimeLimit: 1,
            extraBuffs: [],
        },
    });

    test('the first message installs it', () => {
        const maps = { itemDetailMap: {} };

        globalThis.onmessage(message(maps));

        expect(harness.gameDataSet).toEqual([maps]);
    });

    test('and a message without it leaves the engine holding what it had', () => {
        const maps = { itemDetailMap: {} };

        globalThis.onmessage(message(maps));
        globalThis.onmessage(message(null));

        // Not `[maps, undefined]` — that second call is what would blank it
        expect(harness.gameDataSet).toEqual([maps]);
        expect(harness.posted.filter((m) => m.type === 'result')).toHaveLength(2);
    });
});

/**
 * Capture flags are the only engine globals not reset by a fresh message.
 *
 * `setGameData` is re-sent (or deliberately withheld), `seedSimRng` runs on every
 * message and clears back to Math.random() when unseeded, and `resetSimWarnings`
 * runs at the top of `simulate`. The two capture sinks — monster buffs in
 * `combat-unit.js`, the player build snapshot in `combat-simulator.js` — were the
 * exception: turned on before the run and off after it, so a run that threw left
 * them on. The runner treats a caught worker error as healthy and puts that
 * worker straight back in the idle pool, so the next simulation to borrow it
 * inherited a capture that nobody asked for: a buff sink that grows for the rest
 * of the session and a build snapshot taken on every later run.
 */
describe('capture state left behind by a run that threw', () => {
    /** A probe message with capture turned on, the shape runBlindBuffProbe posts. */
    const probeMessage = (extra) => ({
        data: {
            type: 'start_simulation',
            taskId: 1,
            gameData: { itemDetailMap: {} },
            playerDTOs: [],
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            simulationTimeLimit: 1,
            extraBuffs: [],
            ...extra,
        },
    });

    test('a probe that finishes turns its capture back off', () => {
        globalThis.onmessage(probeMessage({ captureBuffs: true, capturePlayerDetails: true }));

        // Read back before the flags come off, exactly as before — the result
        // a probe gets is unchanged by moving the reset into a `finally`
        expect(harness.posted[0].type).toBe('result');
        expect(harness.posted[0].simResult.producedMonsterBuffs).toBeDefined();
        expect('playerCombatDetails' in harness.posted[0].simResult).toBe(true);
        expect(harness.captureCalls).toEqual([
            ['buffs', true],
            ['player', true],
            ['buffs', false],
            ['player', false],
        ]);
    });

    test('and so does one that throws mid-run', () => {
        harness.simulateThrows = true;

        globalThis.onmessage(probeMessage({ captureBuffs: true, capturePlayerDetails: true }));

        // The worker still answers, and is still pooled — so it must not be
        // holding a capture the next borrower never asked for
        expect(harness.posted[0].type).toBe('error');
        expect(harness.captureCalls.filter(([, on]) => on === false)).toEqual([
            ['buffs', false],
            ['player', false],
        ]);
    });

    test('a run that never asked for capture touches neither flag', () => {
        // Turning them off unconditionally would reset a sink a concurrent
        // probe... there is only one run per worker, but the cheaper truth is
        // that an ordinary run should not be writing engine globals at all
        globalThis.onmessage(probeMessage({}));

        expect(harness.captureCalls).toEqual([]);
    });
});
