/**
 * How a simulation decides to spend the machine.
 *
 * There are two ways to spend four workers on eight candidates: split each
 * candidate four ways and do them one at a time, or give each candidate one
 * worker and run four at once. The same hours get simulated either way, so it
 * reads like a wash — and it is not. Splitting pays the worker startup and the
 * game-data clone once per chunk instead of once per candidate, and it cannot
 * start the next candidate until its own slowest chunk lands. Measured on four
 * workers: 3.3× slower at a hundred hours a candidate, still 1.14× slower at
 * five seconds of work apiece, and never once faster.
 *
 * Splitting is right for a *lone* run, where there is no queue to keep full —
 * one 600-hour simulation is about twice as quick across four workers. So the
 * rule is: fan out a single run, queue a batch.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const settings = vi.hoisted(() => ({ maxThreads: 0, mobile: false, uncap: false }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) =>
            key === 'combatSim_maxThreads'
                ? settings.maxThreads
                : key === 'combatSim_uncapThreads'
                  ? settings.uncap
                  : false,
    },
}));

vi.mock('../../utils/mobile.js', () => ({
    isMobileMode: () => settings.mobile,
}));

const {
    getMaxWorkers,
    plannedWorkerCount,
    runSimulation,
    runLabyrinthSimulation,
    cancelSimulation,
    cancelActiveSimulations,
    terminateIdleWorkers,
    splitTaskRemaining,
    runWorkerChunk,
    isSimulationInFlight,
    buildExtraBuffs,
    testOnlyHridsMissing,
} = await import('./combat-sim-runner.js');
const { buildPlayerExtraBuffs } = await import('./engine/extra-buffs.js');

const MOO_PASS_HRID = '/buff_uniques/experience_moo_pass_buff';

/**
 * Moo Pass is one character's subscription. The current character's own Moo
 * Pass used to sit in the shared buff list, so every party member in a party
 * sim walked in with its wisdom; a party member's Moo Pass is unknown.
 */
describe('whose Moo Pass a party sim applies', () => {
    test('the shared buffs carry no Moo Pass, even when the current character has one', () => {
        const shared = buildExtraBuffs({ mooPass: true, comExp: 0, comDrop: 0 });
        expect(shared.some((buff) => buff.uniqueHrid === MOO_PASS_HRID)).toBe(false);
    });

    test('only the player whose DTO owns it gets the wisdom', () => {
        const shared = buildExtraBuffs({ mooPass: true, comExp: 3, comDrop: 0 });
        const self = buildPlayerExtraBuffs(shared, { hrid: 'player1', mooPass: true });
        const member = buildPlayerExtraBuffs(shared, { hrid: 'player2', mooPass: false });

        expect(self.filter((buff) => buff.uniqueHrid === MOO_PASS_HRID)).toHaveLength(1);
        expect(member.some((buff) => buff.uniqueHrid === MOO_PASS_HRID)).toBe(false);
        // The community buff is still everyone's
        expect(member.some((buff) => buff.uniqueHrid === '/buff_uniques/experience_community_buff')).toBe(true);
    });
});

/** The bare shape mergeSimResults walks unconditionally */
const EMPTY_SIM_RESULT = { encounters: 0, deaths: {}, experienceGained: {}, consumablesUsed: {} };

/**
 * Stand in for the browser's Worker plumbing and collect what gets posted to it.
 * Every fake worker answers its message with an empty result, which is enough
 * for a run of any chunk count to resolve.
 */
function captureWorkerMessages() {
    const messages = [];
    vi.stubGlobal(
        'Blob',
        class {
            constructor() {}
        }
    );
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:sim', revokeObjectURL: () => {} });
    vi.stubGlobal(
        'Worker',
        class {
            postMessage(message) {
                messages.push(message);
                setTimeout(() =>
                    this.onmessage?.({
                        data: { type: 'result', taskId: message.taskId, simResult: { ...EMPTY_SIM_RESULT } },
                    })
                );
            }
            terminate() {}
        }
    );
    return messages;
}

beforeEach(() => {
    settings.maxThreads = 0;
    settings.mobile = false;
    settings.uncap = false;
    vi.stubGlobal('navigator', { hardwareConcurrency: 8 });
    // Workers now outlive the run that built them, so one test's warm pool is
    // the next one's confusing worker count unless it is emptied here.
    cancelSimulation({ includeScoped: true });
});

describe('how wide one simulation spreads itself', () => {
    test('a scoped abort terminates only the requesting worker', async () => {
        const workers = [];
        vi.stubGlobal(
            'Worker',
            class {
                constructor() {
                    this.terminate = vi.fn();
                    workers.push(this);
                }
                postMessage(message) {
                    this.message = message;
                }
            }
        );
        vi.stubGlobal('URL', { createObjectURL: () => 'blob:sim', revokeObjectURL: () => {} });
        const controller = new AbortController();
        const aborted = runWorkerChunk({ taskId: 'trial', gameData: {} }, null, { signal: controller.signal });
        const rejected = expect(aborted).rejects.toThrow('canceled');
        const other = runWorkerChunk({ taskId: 'normal', gameData: {} });
        controller.abort();
        await rejected;
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(workers[1].terminate).not.toHaveBeenCalled();
        workers[1].onmessage({ data: { taskId: 'normal', type: 'result', simResult: EMPTY_SIM_RESULT } });
        await expect(other).resolves.toEqual(EMPTY_SIM_RESULT);
    });
    describe('the shared cancels and a chunk that owns its abort signal', () => {
        let workers;
        beforeEach(() => {
            workers = [];
            vi.stubGlobal(
                'Worker',
                class {
                    constructor() {
                        this.terminate = vi.fn();
                        workers.push(this);
                    }
                    postMessage(message) {
                        this.message = message;
                    }
                }
            );
            vi.stubGlobal('URL', { createObjectURL: () => 'blob:sim', revokeObjectURL: () => {} });
        });

        test.each([
            ['starting a combat or lab simulation', () => cancelActiveSimulations()],
            ['a combat sim teardown', () => cancelSimulation()],
        ])('%s stops the ordinary chunk and leaves the trial chunk running', async (_name, cancel) => {
            const controller = new AbortController();
            const trial = runWorkerChunk({ taskId: 'trial', gameData: {} }, null, { signal: controller.signal });
            const combat = runWorkerChunk({ taskId: 'combat', gameData: {} });

            cancel();

            await expect(combat).rejects.toThrow('Cancelled');
            expect(workers[1].terminate).toHaveBeenCalled();
            expect(workers[0].terminate).not.toHaveBeenCalled();
            workers[0].onmessage({ data: { taskId: 'trial', type: 'result', simResult: EMPTY_SIM_RESULT } });
            await expect(trial).resolves.toEqual(EMPTY_SIM_RESULT);
        });

        test('asked to, a cancel stops the trial chunk too', async () => {
            const controller = new AbortController();
            const trial = runWorkerChunk({ taskId: 'trial', gameData: {} }, null, { signal: controller.signal });

            cancelSimulation({ includeScoped: true });

            await expect(trial).rejects.toThrow('Cancelled');
            expect(workers[0].terminate).toHaveBeenCalled();
        });

        test('a pooled worker a trial chunk used is an ordinary one for the next run', async () => {
            const controller = new AbortController();
            const trial = runWorkerChunk({ taskId: 'trial', gameData: {} }, null, { signal: controller.signal });
            workers[0].onmessage({ data: { taskId: 'trial', type: 'result', simResult: EMPTY_SIM_RESULT } });
            await trial;

            const combat = runWorkerChunk({ taskId: 'combat', gameData: {} });
            expect(workers).toHaveLength(1);
            cancelActiveSimulations();
            await expect(combat).rejects.toThrow('Cancelled');
            expect(workers[0].terminate).toHaveBeenCalled();
        });
    });

    test('a split run beside a batch cancels none of it, and is seen in flight until its last chunk', async () => {
        const workers = [];
        vi.stubGlobal(
            'Worker',
            class {
                constructor() {
                    this.terminate = vi.fn();
                    workers.push(this);
                }
                postMessage(message) {
                    this.message = message;
                }
            }
        );
        vi.stubGlobal('URL', { createObjectURL: () => 'blob:sim', revokeObjectURL: () => {} });
        const answer = (worker) =>
            worker.onmessage({
                data: { taskId: worker.message.taskId, type: 'result', simResult: structuredClone(EMPTY_SIM_RESULT) },
            });
        expect(isSimulationInFlight()).toBe(false);
        const batch = runWorkerChunk({ taskId: 'batch', gameData: {} });
        const queued = runSimulation(
            { gameData: {}, playerDTOs: [{ hrid: 'player1' }], zoneHrid: '/a', difficultyTier: 0, hours: 100 },
            null,
            { preempt: false }
        );
        expect(workers[0].terminate).not.toHaveBeenCalled();
        answer(workers[0]);
        await expect(batch).resolves.toEqual(EMPTY_SIM_RESULT);
        const chunks = workers.filter((worker) => worker.message.taskId !== 'batch');
        expect(chunks.length).toBeGreaterThan(1);
        for (const worker of chunks.slice(1)) answer(worker);
        expect(isSimulationInFlight()).toBe(true);
        answer(chunks[0]);
        await queued;
        expect(isSimulationInFlight()).toBe(false);
    });

    test('a short run stays in one worker', () => {
        // Splitting an hour four ways spends more on starting workers than the
        // simulation itself costs
        expect(plannedWorkerCount(1)).toBe(1);
        expect(plannedWorkerCount(24)).toBe(1);
    });

    test('a long one spreads out', () => {
        expect(plannedWorkerCount(40)).toBe(2);
        expect(plannedWorkerCount(100)).toBe(4);
    });

    test('but never past the worker budget', () => {
        // Four by default, whatever the machine has — the tab running the game
        // needs cores too
        expect(plannedWorkerCount(10_000)).toBe(4);
    });

    test('which the thread setting can narrow', () => {
        settings.maxThreads = 2;

        expect(plannedWorkerCount(10_000)).toBe(2);
    });

    test('and cores cap the setting rather than the other way round', () => {
        settings.maxThreads = 32;
        vi.stubGlobal('navigator', { hardwareConcurrency: 3 });

        expect(plannedWorkerCount(10_000)).toBe(3);
    });

    test('Ignore thread caps with Threads 0 uses every core, even on mobile', () => {
        settings.uncap = true;
        expect(getMaxWorkers()).toBe(8);
        settings.mobile = true;
        expect(getMaxWorkers()).toBe(8);
    });

    test('Ignore thread caps with a set number takes it literally', () => {
        settings.uncap = true;
        settings.maxThreads = 12;
        expect(getMaxWorkers()).toBe(12);
    });

    test('mobile mode narrows the budget to two', () => {
        // A phone reporting 8 cores does not have 8 cores of thermal headroom,
        // and each worker holds its own clone of the game data
        settings.mobile = true;

        expect(plannedWorkerCount(10_000)).toBe(2);
    });
});

describe('the player respawn a run asks for', () => {
    test('every chunk carries it to its worker', async () => {
        const messages = captureWorkerMessages();

        await runSimulation({
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 100,
            playerRespawnSeconds: 15,
        });

        expect(messages).toHaveLength(4);
        expect(messages.every((m) => m.playerRespawnSeconds === 15)).toBe(true);
    });

    test('a caller who says nothing sends none, leaving the engine its own', async () => {
        const messages = captureWorkerMessages();

        await runSimulation({ zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 1 });

        expect(messages[0].playerRespawnSeconds).toBeUndefined();
    });
});

test('every chunk of a run is told alike whether to credit damage to teammates, and by default not to', async () => {
    const messages = captureWorkerMessages();
    const params = { zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 100 };
    await runSimulation({ ...params, creditDamage: true });
    await runSimulation(params);
    expect(messages.map((message) => message.creditDamage)).toEqual([...Array(4).fill(true), ...Array(4).fill(false)]);
});

describe('how the run models task damage', () => {
    // taskDamage is a conditional stat — it pays only while the monster is your
    // combat task — so the engine needs telling, and the only way it can be told
    // is through the worker message. A caller that says nothing must get the
    // off answer, because most callers are generic zone sims and rankings.
    test('a caller who says nothing gets it off', async () => {
        const messages = captureWorkerMessages();

        await runSimulation({ zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 1 });

        expect(messages).toHaveLength(1);
        expect(messages[0].taskDamageMode).toBe('off');
    });

    test('each of the three modes reaches the worker as itself', async () => {
        for (const mode of ['off', 'perMonster', 'everyFight']) {
            const messages = captureWorkerMessages();

            await runSimulation({
                zoneHrid: '/actions/combat/fly',
                difficultyTier: 0,
                hours: 1,
                taskDamageMode: mode,
            });

            expect(messages[0].taskDamageMode).toBe(mode);
        }
    });

    test('the old isTaskFight boolean still means every fight', async () => {
        const messages = captureWorkerMessages();

        await runSimulation({ zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 1, isTaskFight: true });

        expect(messages[0].taskDamageMode).toBe('everyFight');
    });

    test('every chunk of a split run agrees about it', async () => {
        // A 100-hour run is four workers; three of them believing they are off
        // task would make the merged result a blend of two different fights
        const messages = captureWorkerMessages();

        await runSimulation({
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 100,
            taskDamageMode: 'everyFight',
        });

        expect(messages).toHaveLength(4);
        expect(messages.every((m) => m.taskDamageMode === 'everyFight')).toBe(true);
    });

    test('and labyrinth runs default off, since no labyrinth monster is a task', async () => {
        const messages = captureWorkerMessages();

        await runLabyrinthSimulation({ zoneHrid: '/actions/combat/fly', monsterHrid: '/monsters/x', hours: 1 });

        expect(messages[0].taskDamageMode).toBe('off');
    });
});

describe('sharing a task out across the chunks of a split run', () => {
    // Each chunk starts from the DTOs it is handed. Hand all four the whole
    // remaining count and each one finishes "the" task on its own, and the run
    // pays the bonus four times over.
    const dtos = [{ hrid: 'player1', taskMonsterRemaining: { '/monsters/fly': 100 } }];

    test('the parts sum to exactly the original count', () => {
        const chunks = [30, 30, 30, 10];
        const parts = chunks.map(
            (_, i) => splitTaskRemaining(dtos, 'perMonster', chunks, i)[0].taskMonsterRemaining['/monsters/fly']
        );

        expect(parts).toEqual([30, 30, 30, 10]);
        expect(parts.reduce((a, b) => a + b, 0)).toBe(100);
    });

    test('an uneven split leaves the remainder on the last chunk, never loses it', () => {
        const chunks = [1, 1, 1];
        const parts = chunks.map(
            (_, i) => splitTaskRemaining(dtos, 'perMonster', chunks, i)[0].taskMonsterRemaining['/monsters/fly']
        );

        expect(parts.reduce((a, b) => a + b, 0)).toBe(100);
    });

    test('a single-worker run is handed its DTOs untouched', () => {
        expect(splitTaskRemaining(dtos, 'perMonster', [10], 0)).toBe(dtos);
    });

    test('and nothing is split in the other two modes, which count no kills', () => {
        expect(splitTaskRemaining(dtos, 'off', [10, 10], 0)).toBe(dtos);
        expect(splitTaskRemaining(dtos, 'everyFight', [10, 10], 0)).toBe(dtos);
    });

    test('a party member with no board of their own is left alone', () => {
        const party = [dtos[0], { hrid: 'player2' }];

        expect(splitTaskRemaining(party, 'perMonster', [10, 10], 0)[1]).toBe(party[1]);
    });
});

describe('whether the labyrinth monster gets its full ability kit', () => {
    // A tier-0 subset monster drops its stun/shred/self-buff kit and the sim
    // over-predicts clears — the calibration replay verified the full kit reads
    // closer to reality. Callers that say nothing must get the full kit: for
    // months the upgrade advisor and live replay silently simmed the stripped
    // monster while the tile badges simmed the real one.
    test('a caller who says nothing gets the full kit', async () => {
        const messages = captureWorkerMessages();

        await runLabyrinthSimulation({ zoneHrid: '/actions/combat/fly', monsterHrid: '/monsters/x', hours: 1 });

        expect(messages).toHaveLength(1);
        expect(messages[0].labyrinth.fullAbilities).toBe(true);
    });

    test('an explicit true is still true', async () => {
        const messages = captureWorkerMessages();

        await runLabyrinthSimulation({
            zoneHrid: '/actions/combat/fly',
            monsterHrid: '/monsters/x',
            hours: 1,
            fullAbilities: true,
        });

        expect(messages[0].labyrinth.fullAbilities).toBe(true);
    });

    test('only an explicit false — a deliberate tier-0 diagnostic — opts out', async () => {
        const messages = captureWorkerMessages();

        await runLabyrinthSimulation({
            zoneHrid: '/actions/combat/fly',
            monsterHrid: '/monsters/x',
            hours: 1,
            fullAbilities: false,
        });

        expect(messages[0].labyrinth.fullAbilities).toBe(false);
    });
});

/**
 * How the requested hours are divided.
 *
 * Callers turn the merged result into rates by dividing by the hours they
 * asked for, so the chunks have to add up to exactly that. Rounding each chunk
 * up to a whole hour gave a half-hour request a full simulated hour and left
 * every rate derived from it overstated by a factor of two.
 */
describe('splitting the requested hours', () => {
    /** Hours each worker was actually told to simulate. */
    const chunkHours = (messages) => messages.map((m) => m.simulationTimeLimit / (3600 * 1e9));

    test('half an hour is half an hour', async () => {
        const messages = captureWorkerMessages();

        await runSimulation({ zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 0.5 });

        expect(messages).toHaveLength(1);
        expect(chunkHours(messages)[0]).toBeCloseTo(0.5, 9);
    });

    test('and an hour and a half is an hour and a half', async () => {
        const messages = captureWorkerMessages();

        await runSimulation({ zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 1.5 });

        expect(chunkHours(messages).reduce((a, b) => a + b, 0)).toBeCloseTo(1.5, 9);
    });

    test('however many workers it is split across', async () => {
        const messages = captureWorkerMessages();

        await runSimulation({ zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 1.5 }, null, {
            workers: 2,
        });

        expect(messages).toHaveLength(2);
        expect(chunkHours(messages).reduce((a, b) => a + b, 0)).toBeCloseTo(1.5, 9);
    });

    test('a whole-hour run still divides evenly', async () => {
        const messages = captureWorkerMessages();

        await runSimulation({ zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 100 });

        expect(messages).toHaveLength(4);
        expect(chunkHours(messages)).toEqual([25, 25, 25, 25]);
    });

    test('and no worker is started with nothing to do', async () => {
        // Four workers asked for, half an hour to share: three empty chunks
        // would each pay the worker startup and the game-data clone for nothing
        const messages = captureWorkerMessages();

        await runSimulation({ zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 0.5 }, null, {
            workers: 4,
        });

        expect(messages).toHaveLength(1);
        expect(chunkHours(messages)[0]).toBeCloseTo(0.5, 9);
    });
});

describe('merging the HP/MP series of a split run', () => {
    test("keeps the first worker's series rather than concatenating them", async () => {
        const seen = [];
        vi.stubGlobal(
            'Blob',
            class {
                constructor() {}
            }
        );
        vi.stubGlobal('URL', { createObjectURL: () => 'blob:sim', revokeObjectURL: () => {} });
        vi.stubGlobal(
            'Worker',
            class {
                postMessage(message) {
                    const index = seen.length;
                    seen.push(message);
                    const hpMpSeries = { playerHrids: ['player1'], stepSeconds: 60, hp: [[index]], mp: [[index]] };
                    setTimeout(() =>
                        this.onmessage?.({
                            data: {
                                type: 'result',
                                taskId: message.taskId,
                                simResult: { ...EMPTY_SIM_RESULT, hpMpSeries },
                            },
                        })
                    );
                }
                terminate() {}
            }
        );

        const merged = await runSimulation({ zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 2 }, null, {
            workers: 2,
        });

        expect(seen).toHaveLength(2);
        expect(merged.hpMpSeries.hp).toEqual([[0]]);
        expect(merged.hpMpSeries.mp).toEqual([[0]]);
    });
});

describe('merging the time chunks of a split run', () => {
    /**
     * Fake workers answering each message with the result `resultOf(index)` builds.
     * @param {Function} resultOf - Worker index → SimResult fields
     */
    function workersAnswering(resultOf) {
        let count = 0;
        vi.stubGlobal(
            'Blob',
            class {
                constructor() {}
            }
        );
        vi.stubGlobal('URL', { createObjectURL: () => 'blob:sim', revokeObjectURL: () => {} });
        vi.stubGlobal(
            'Worker',
            class {
                postMessage(message) {
                    const index = count++;
                    setTimeout(() =>
                        this.onmessage?.({
                            data: {
                                type: 'result',
                                taskId: message.taskId,
                                simResult: { ...EMPTY_SIM_RESULT, ...resultOf(index) },
                            },
                        })
                    );
                }
                terminate() {}
            }
        );
    }
    const chunksOf = (index) => [
        { t: 10, encounters: index * 10 + 1 },
        { t: 10, encounters: index * 10 + 2 },
    ];

    test("appends each worker's chunks after the one before, without touching the first worker's", async () => {
        const firsts = [];
        workersAnswering((index) => {
            const timeChunks = chunksOf(index);
            if (index === 0) firsts.push(timeChunks);
            return { timeChunks };
        });

        const merged = await runSimulation({ zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 3 }, null, {
            workers: 3,
        });

        expect(merged.timeChunks.map((c) => c.encounters)).toEqual([1, 2, 11, 12, 21, 22]);
        expect(firsts[0].map((c) => c.encounters)).toEqual([1, 2]);
    });

    test('time hurt and dead is summed over the workers, and dropped when one has none', async () => {
        const times = (n) => ({ player1: { fight: 10 * n, under50: 4 * n, under25: n, dead: 2 * n } });
        const merge = (resultOf) => {
            workersAnswering(resultOf);
            return runSimulation({ zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 3 }, null, {
                workers: 3,
            });
        };

        const merged = await merge((index) => ({ lowHealthTime: times(index + 1) }));
        expect(merged.lowHealthTime).toEqual(times(6));
        const partial = await merge((index) => (index === 1 ? {} : { lowHealthTime: times(1) }));
        expect(partial.lowHealthTime).toBeNull();
    });

    test('damage credited to teammates is summed over the workers, and dropped when one has none', async () => {
        const helped = [
            { player1: { player2: 10.5 } },
            { player1: { player2: 1, player3: 2 }, player2: { player1: 4 } },
            {},
        ];
        const merge = (resultOf) => {
            workersAnswering(resultOf);
            return runSimulation({ zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 3 }, null, {
                workers: 3,
            });
        };

        const merged = await merge((index) => ({ damageHelped: structuredClone(helped[index]) }));
        expect(merged.damageHelped).toEqual({ player1: { player2: 11.5, player3: 2 }, player2: { player1: 4 } });
        const partial = await merge((index) => (index === 1 ? {} : { damageHelped: structuredClone(helped[index]) }));
        expect(partial.damageHelped).toBeNull();
    });

    test('a worker without chunks (a result from before them) leaves the merged run without any', async () => {
        workersAnswering((index) => (index === 1 ? {} : { timeChunks: chunksOf(index) }));

        const merged = await runSimulation({ zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 2 }, null, {
            workers: 2,
        });

        expect(merged.timeChunks).toBeNull();
    });
});

/**
 * Whether a simulation builds a Worker or borrows one.
 *
 * A worker costs the whole engine bundle parsed and instantiated, plus a
 * structured clone of the game data on the thread that draws the game. The
 * labyrinth live readout replays the fight in progress every four seconds and
 * was paying both, every time. These describe the pool that stops it: the
 * worker is kept, and the game data is left out of the message when the worker
 * it is going to already holds those maps.
 */

/** Two payloads sharing these maps are the same data to a warm worker. */
const ITEM_MAP = { '/items/cheese': {} };
const ACTION_MAP = { '/actions/combat/fly': {} };

/** A game-data payload in the shape `buildGameDataPayload` returns. */
const gameDataPayload = () => ({ itemDetailMap: ITEM_MAP, actionDetailMap: ACTION_MAP });

/**
 * Stand in for the browser's Worker plumbing, counting what gets built.
 * With `deferred`, a worker holds its answer until the test calls `respond`,
 * which is what lets a test look at work that is still in flight.
 */
function stubWorkerPool({ deferred = false, postFails = false } = {}) {
    const built = [];
    const messages = [];
    vi.stubGlobal(
        'Blob',
        class {
            constructor() {}
        }
    );
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:sim', revokeObjectURL: () => {} });
    vi.stubGlobal(
        'Worker',
        class {
            constructor() {
                this.terminated = false;
                this.terminateCount = 0;
                built.push(this);
            }
            postMessage(message) {
                if (postFails) throw new DOMExceptionStub('could not be cloned');
                messages.push(message);
                this.respond = (simResult) =>
                    this.onmessage?.({
                        data: {
                            type: 'result',
                            taskId: message.taskId,
                            simResult: simResult || { ...EMPTY_SIM_RESULT },
                        },
                    });
                if (!deferred) setTimeout(() => this.respond());
            }
            terminate() {
                this.terminated = true;
                this.terminateCount++;
            }
        }
    );
    return { built, messages };
}

/** Stands in for the DOMException `postMessage` throws on an uncloneable payload. */
class DOMExceptionStub extends Error {}

/** One live replay, the shape `labyrinth-clear-rate` sends every four seconds. */
const replay = (gameData) =>
    runLabyrinthSimulation({
        gameData,
        playerDTOs: [],
        zoneHrid: '/actions/combat/fly',
        monsterHrid: '/monsters/gobo_stabby',
        roomLevel: 30,
        crates: [],
        hours: 1,
        communityBuffs: {},
    });

describe('keeping a simulation worker warm', () => {
    test("a second replay borrows the first replay's worker", async () => {
        const { built } = stubWorkerPool();

        await replay(gameDataPayload());
        await replay(gameDataPayload());
        await replay(gameDataPayload());

        expect(built).toHaveLength(1);
    });

    test('and is sent no game data, because that worker already holds it', async () => {
        const { messages } = stubWorkerPool();

        await replay(gameDataPayload());
        await replay(gameDataPayload());

        // The maps are what makes the message expensive to clone; everything
        // that describes *this* fight is still there
        expect(messages[0].gameData).toEqual(gameDataPayload());
        expect(messages[1].gameData).toBeUndefined();
        expect(messages[1].labyrinth.roomLevel).toBe(30);
    });

    test('game data that has actually changed gets a worker of its own', async () => {
        // A reload replaces init_client_data wholesale, so every map in the
        // payload is a different object - which is the invalidation signal
        const { built, messages } = stubWorkerPool();

        await replay(gameDataPayload());
        await replay({ itemDetailMap: { '/items/cheese': {} }, actionDetailMap: { '/actions/combat/fly': {} } });

        expect(built).toHaveLength(2);
        expect(messages[1].gameData).toBeDefined();
    });

    test('a run split across four workers still gets four, each with the data', async () => {
        const { built, messages } = stubWorkerPool();

        const merged = await runSimulation({
            gameData: gameDataPayload(),
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 100,
        });

        expect(built).toHaveLength(4);
        // Chunks are acquired before any of them finishes, so none can borrow
        // another's worker - and none may go without the game data
        expect(messages.map((m) => Boolean(m.gameData))).toEqual([true, true, true, true]);
        expect(messages.map((m) => m.simulationTimeLimit / (3600 * 1e9))).toEqual([25, 25, 25, 25]);
        expect(merged.encounters).toBe(0);
    });

    test('trigger reads from every chunk add up', async () => {
        const { built } = stubWorkerPool({ deferred: true });
        const pending = runSimulation({
            gameData: gameDataPayload(),
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 100,
        });
        await new Promise((resolve) => setTimeout(resolve));
        built.forEach((worker, i) =>
            worker.respond({
                ...EMPTY_SIM_RESULT,
                triggerChecks: { player1: { '/abilities/fireball': i + 1, '/items/donut': 0 } },
            })
        );
        const merged = await pending;
        expect(merged.triggerChecks.player1).toEqual({ '/abilities/fireball': 10, '/items/donut': 0 });
    });

    test('casts per ability from every chunk add up, and an ability that never fired stays at 0', async () => {
        const { built } = stubWorkerPool({ deferred: true });
        const pending = runSimulation({
            gameData: gameDataPayload(),
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 100,
        });
        await new Promise((resolve) => setTimeout(resolve));
        built.forEach((worker, i) =>
            worker.respond({
                ...EMPTY_SIM_RESULT,
                abilityCasts: { player1: { '/abilities/fireball': i + 1, '/abilities/quick_aid': 0 } },
            })
        );
        const merged = await pending;
        expect(merged.abilityCasts.player1).toEqual({ '/abilities/fireball': 10, '/abilities/quick_aid': 0 });
    });

    test('kill-time loot histograms from every chunk sum key by key, whatever each chunk ended on', async () => {
        // Each chunk ends in a different buff state; the merged result must not
        // value every chunk at chunk 0's end state
        const { built } = stubWorkerPool({ deferred: true });
        const pending = runSimulation({
            gameData: gameDataPayload(),
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 100,
        });
        await new Promise((resolve) => setTimeout(resolve));
        built.forEach((worker, i) =>
            worker.respond({
                ...EMPTY_SIM_RESULT,
                dropRateMultiplier: { player1: i % 2 === 0 ? 1 : 1.15 },
                lootStates: {
                    player1: {
                        '/monsters/fly': i % 2 === 0 ? { '0|0|0': 10 + i, '0.15|0|0': 5 } : { '0.15|0|0': 7 },
                    },
                },
                dungeonQtyStates: { player1: i === 3 ? { 0.1: 2 } : { 0: 1, 0.1: 1 } },
            })
        );
        const merged = await pending;
        expect(merged.lootStates.player1['/monsters/fly']).toEqual({ '0|0|0': 10 + 12, '0.15|0|0': 5 + 7 + 5 + 7 });
        expect(merged.dungeonQtyStates.player1).toEqual({ 0: 3, 0.1: 5 });
    });

    test('kills by monster tier from every chunk sum, even where the first chunk has none', async () => {
        const { built } = stubWorkerPool({ deferred: true });
        const pending = runSimulation({
            gameData: gameDataPayload(),
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 100,
        });
        await new Promise((resolve) => setTimeout(resolve));
        built.forEach((worker, i) =>
            worker.respond({
                ...EMPTY_SIM_RESULT,
                ...(i === 0 ? {} : { monsterKillsByTier: { '/monsters/fly': { 0: i, 1: 2 } } }),
            })
        );
        const merged = await pending;
        expect(merged.monsterKillsByTier['/monsters/fly']).toEqual({ 0: 1 + 2 + 3, 1: 6 });
    });

    test('and the next run borrows one of the four back', async () => {
        const { built } = stubWorkerPool();

        await runSimulation({
            gameData: gameDataPayload(),
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 100,
        });
        await replay(gameDataPayload());

        expect(built).toHaveLength(4);
    });

    test('the numbers a replay produces do not change', async () => {
        // The worker is reused; what it answers is passed through untouched,
        // warm or cold
        const { built } = stubWorkerPool({ deferred: true });
        const answer = { ...EMPTY_SIM_RESULT, encounters: 7, labyAttemptCount: 9 };

        const cold = replay(gameDataPayload());
        built[0].respond(answer);
        expect(await cold).toEqual(answer);

        const warm = replay(gameDataPayload());
        built[0].respond(answer);
        expect(await warm).toEqual(answer);
        expect(built).toHaveLength(1);
    });
});

describe('stopping and tearing down a warm pool', () => {
    test('cancelling still rejects the work in flight', async () => {
        const { built } = stubWorkerPool({ deferred: true });

        const inFlight = replay(gameDataPayload());
        cancelSimulation();

        await expect(inFlight).rejects.toThrow('Cancelled');
        expect(built[0].terminated).toBe(true);
    });

    test('and takes the idle workers with it', async () => {
        // Otherwise a Stop, a character switch or a feature teardown leaves a
        // thread holding a copy of the game data for the rest of the session
        const { built } = stubWorkerPool();

        await replay(gameDataPayload());
        expect(built[0].terminated).toBe(false);

        cancelSimulation();

        expect(built[0].terminated).toBe(true);
        await replay(gameDataPayload());
        expect(built).toHaveLength(2);
    });

    test('the idle sweep the reaper calls empties the pool', async () => {
        const { built } = stubWorkerPool();

        await replay(gameDataPayload());
        terminateIdleWorkers();

        expect(built[0].terminated).toBe(true);
    });
});

describe('stopping the work without throwing away the warm workers', () => {
    /** One ordinary Simulate press: short enough to be a single chunk. */
    const simulate = () =>
        runSimulation({
            gameData: gameDataPayload(),
            playerDTOs: [],
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 1,
            communityBuffs: {},
        });

    test('pressing Simulate again borrows the warm worker instead of starting cold', async () => {
        // The case a user hits most. `preempt` used to drain the idle pool, so
        // every repeated press paid the worker startup and the game-data clone
        const { built, messages } = stubWorkerPool();

        await simulate();
        await simulate();

        expect(built).toHaveLength(1);
        expect(messages[1].gameData).toBeUndefined();
    });

    test('cancelling only the active runs leaves the warm workers alone', async () => {
        const { built } = stubWorkerPool();

        await replay(gameDataPayload());
        cancelActiveSimulations();

        expect(built[0].terminated).toBe(false);
        await replay(gameDataPayload());
        expect(built).toHaveLength(1);
    });

    test('and still rejects the chunk that was running', async () => {
        const { built } = stubWorkerPool({ deferred: true });

        const inFlight = replay(gameDataPayload());
        cancelActiveSimulations();

        await expect(inFlight).rejects.toThrow('Cancelled');
        expect(built[0].terminated).toBe(true);
    });

    test('a feature teardown or character switch still takes everything', async () => {
        // `cancelSimulation` is the name every caller that has not thought about
        // the distinction reaches for, so it has to stay the safe one
        const { built } = stubWorkerPool({ deferred: true });

        const warm = replay(gameDataPayload());
        built[0].respond();
        await warm;
        const inFlight = replay(gameDataPayload());

        cancelSimulation();

        await expect(inFlight).rejects.toThrow('Cancelled');
        expect(built.every((w) => w.terminated)).toBe(true);
        // Nothing warm survived to hold the departing character's game data:
        // the next replay has to build its own
        const next = replay(gameDataPayload());
        expect(built).toHaveLength(2);
        built[1].respond();
        await next;
    });

    test('a run spread wider than the idle cap still completes', async () => {
        // Six chunks against a pool that keeps four: the two that cannot be kept
        // warm are terminated on release, and the run still merges cleanly
        settings.maxThreads = 6;
        const { built } = stubWorkerPool();

        const merged = await runSimulation({
            gameData: gameDataPayload(),
            playerDTOs: [],
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 600,
            communityBuffs: {},
        });

        expect(built).toHaveLength(6);
        expect(merged.encounters).toBe(0);
        expect(built.filter((w) => w.terminated)).toHaveLength(2);
    });
});

/**
 * A worker that stops answering, and the pool it would otherwise freeze.
 *
 * The chunk promise settles only from a message or an `error` event. A worker
 * the browser kills for memory fires neither, so the promise used to hang for
 * the life of the page — and worse than one lost result, its wrapper stayed in
 * `activeWorkers`, which is exactly what the idle reaper is busy-guarded on. One
 * dead worker and every warm worker plus its clone of the game data was held for
 * the rest of the session.
 */
describe('a simulation worker that goes quiet', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('is given up on rather than awaited for ever', async () => {
        const { built } = stubWorkerPool({ deferred: true });

        const inFlight = replay(gameDataPayload());
        vi.advanceTimersByTime(120_000);

        await expect(inFlight).rejects.toThrow('No word from the simulation worker');
        expect(built[0].terminated).toBe(true);
    });

    test('and leaves nothing behind in the active list', async () => {
        // The list the reaper reads. A wrapper stranded here is a pool that
        // never reaps again — invisible except that the worker gets terminated
        // a second time when something does walk the list.
        const { built } = stubWorkerPool({ deferred: true });

        const inFlight = replay(gameDataPayload());
        vi.advanceTimersByTime(120_000);
        await expect(inFlight).rejects.toThrow('No word');

        cancelActiveSimulations();

        expect(built[0].terminateCount).toBe(1);
    });

    test('but a run still talking is never cut short', async () => {
        // The window is silence, not elapsed time: a progress tick re-arms it,
        // so a legitimately long simulation runs as long as it needs to
        const { built, messages } = stubWorkerPool({ deferred: true });

        const inFlight = replay(gameDataPayload());
        const { taskId } = messages[0];
        for (let i = 0; i < 5; i++) {
            vi.advanceTimersByTime(119_000);
            built[0].onmessage({ data: { type: 'progress', taskId, progress: i * 20 } });
        }
        vi.advanceTimersByTime(119_000);
        built[0].respond();

        await expect(inFlight).resolves.toEqual(EMPTY_SIM_RESULT);
        expect(built[0].terminated).toBe(false);
    });

    test('and a cancel takes the deadline with the worker', async () => {
        // Otherwise the timer fires two minutes later against a wrapper that
        // was dropped, terminating a worker nothing owns any more
        const { built } = stubWorkerPool({ deferred: true });

        const inFlight = replay(gameDataPayload());
        cancelActiveSimulations();
        await expect(inFlight).rejects.toThrow('Cancelled');

        vi.advanceTimersByTime(120_000);

        expect(built[0].terminateCount).toBe(1);
    });
});

describe('a payload the browser refuses to clone', () => {
    test('rejects the caller instead of stranding the wrapper', async () => {
        // `postMessage` throws synchronously on an uncloneable value. It used to
        // throw straight out of the Promise executor, leaving the wrapper in
        // `activeWorkers` for good and the reaper permanently busy.
        const { built } = stubWorkerPool({ postFails: true });

        await expect(replay(gameDataPayload())).rejects.toThrow('could not be cloned');
        expect(built[0].terminated).toBe(true);

        cancelActiveSimulations();
        expect(built[0].terminateCount).toBe(1);
    });
});

describe('a split run that loses one worker', () => {
    const start = (built, onProgress, options) => {
        const run = runSimulation(
            { gameData: gameDataPayload(), zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 80 },
            onProgress,
            options
        );
        expect(built.length).toBeGreaterThan(1);
        return run;
    };

    test.each([
        ['an ordinary run', {}],
        ['a run with its own signal', { preempt: false, signal: new AbortController().signal }],
    ])('%s stops its other workers', async (_name, options) => {
        const { built } = stubWorkerPool({ deferred: true });
        const run = start(built, null, options);
        const others = built.slice(1);
        built[0].onerror({ message: 'out of memory' });
        await expect(run).rejects.toThrow('out of memory');
        expect(others.every((worker) => worker.terminated)).toBe(true);
    });

    test('and an ordinary run is still one the next run replaces', async () => {
        const { built } = stubWorkerPool({ deferred: true });
        const run = start(built, null);
        cancelActiveSimulations();
        await expect(run).rejects.toThrow('Cancelled');
        expect(built.every((worker) => worker.terminated)).toBe(true);
    });
});

describe('a run that carries its own stop signal', () => {
    test('another run starting leaves it running; its own signal stops it', async () => {
        const { built } = stubWorkerPool({ deferred: true });
        const controller = new AbortController();
        const owned = runSimulation(
            { gameData: gameDataPayload(), zoneHrid: '/actions/combat/fly', difficultyTier: 0, hours: 1 },
            null,
            { preempt: false, workers: 1, signal: controller.signal }
        );
        cancelActiveSimulations();
        expect(built[0].terminated).toBe(false);
        controller.abort();
        await expect(owned).rejects.toThrow('Simulation canceled.');
        expect(built[0].terminated).toBe(true);
    });
});

/**
 * A build edited under the Combat Sim's test-server rules can carry an item, ability or zone only the test server
 * has. Whatever panel then runs it on live data (Upgrade, Verify, the Party search, Switch weapon), the runner
 * refuses it before any worker sees it.
 */
describe('test-server-only content on live data', () => {
    const BELT = '/items/talisman_belt';
    const BREATH = '/abilities/dragonbreath';
    const TEMPLE = '/actions/combat/constellation_temple';
    const build = () => ({
        hrid: 'player1',
        equipment: { '/equipment_types/belt': { hrid: BELT, enhancementLevel: 0 } },
        abilities: [null, { hrid: BREATH, level: 1 }],
        food: [null],
        drinks: [null],
    });

    beforeEach(() => {
        // The testrules library's list, on the page global (node has no window)
        vi.stubGlobal('window', { Toolasha: { Testrules: { onlyHrids: [BELT, BREATH, TEMPLE] } } });
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    test('a live run naming them is refused, saying which, and no worker is posted to', async () => {
        const messages = captureWorkerMessages();
        const gameData = { itemDetailMap: {}, abilityDetailMap: {}, actionDetailMap: {} };

        await expect(
            runSimulation({ gameData, playerDTOs: [build()], zoneHrid: TEMPLE, difficultyTier: 0, hours: 1 })
        ).rejects.toThrow(/only the test server has/);
        expect(messages).toHaveLength(0);
    });

    test('the same run on the overlay, which has them, goes ahead', async () => {
        const messages = captureWorkerMessages();
        const gameData = {
            itemDetailMap: { [BELT]: {} },
            abilityDetailMap: { [BREATH]: {} },
            actionDetailMap: { [TEMPLE]: {} },
        };

        await runSimulation({ gameData, playerDTOs: [build()], zoneHrid: TEMPLE, difficultyTier: 0, hours: 1 });
        expect(messages).toHaveLength(1);
    });

    test('the refusal names the content without pointing at a setting most sims do not have', async () => {
        captureWorkerMessages();
        const gameData = { itemDetailMap: {}, abilityDetailMap: {}, actionDetailMap: {} };
        const run = runSimulation({ gameData, playerDTOs: [build()], zoneHrid: TEMPLE, difficultyTier: 0, hours: 1 });
        await expect(run).rejects.toThrow(/^This build uses .*talisman_belt.*, which only the test server has\.$/);
    });

    test('data that has every listed hrid is checked once, not walked again for each chunk', () => {
        let lookups = 0;
        const counted = (entries) =>
            new Proxy(entries, {
                getOwnPropertyDescriptor: (target, key) => {
                    lookups++;
                    return Reflect.getOwnPropertyDescriptor(target, key);
                },
            });
        const gameData = {
            itemDetailMap: counted({ [BELT]: {} }),
            abilityDetailMap: counted({ [BREATH]: {} }),
            actionDetailMap: counted({ [TEMPLE]: {} }),
        };
        const message = { gameData, playerDTOs: [build()], zoneHrid: TEMPLE };
        expect(testOnlyHridsMissing(message)).toEqual([]);
        lookups = 0;
        expect(testOnlyHridsMissing({ ...message, taskId: 2 })).toEqual([]);
        expect(lookups).toBe(0);
    });

    test('nothing is checked without the library, and a live build passes', async () => {
        const messages = captureWorkerMessages();
        const gameData = { itemDetailMap: {}, abilityDetailMap: {}, actionDetailMap: {} };
        await runSimulation({
            gameData,
            playerDTOs: [{ hrid: 'player1', equipment: {}, abilities: [], food: [], drinks: [] }],
            zoneHrid: '/actions/combat/fly',
            difficultyTier: 0,
            hours: 1,
        });
        delete window.Toolasha;
        await runSimulation({ gameData, playerDTOs: [build()], zoneHrid: TEMPLE, difficultyTier: 0, hours: 1 });
        expect(messages).toHaveLength(2);
    });
});
