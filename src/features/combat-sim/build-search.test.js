import { describe, it, expect } from 'vitest';
import { BASE_START, BUILD_SEARCH_LIMITS, FROM_SEARCH, searchBuild } from './build-search.js';

const HEAD = '/equipment_types/head';
const BODY = '/equipment_types/body';
const FEET = '/equipment_types/feet';
const RING = '/equipment_types/ring';
const EARRINGS = '/equipment_types/earrings';

const VERDICT_COST = BUILD_SEARCH_LIMITS.verdictHours * BUILD_SEARCH_LIMITS.verdictSeeds;

function deepFreeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
    }
    return value;
}

const piece = (hrid, enhancementLevel = 0) => ({ hrid, enhancementLevel });

/** A made-up kit: five worn pieces, one ability, two foods, one drink slot. Frozen, so a search that edits it throws */
const BASE = deepFreeze({
    equipment: {
        [HEAD]: piece('/items/plain_hat', 3),
        [BODY]: piece('/items/plain_coat', 5),
        [FEET]: piece('/items/plain_boots', 0),
        [RING]: piece('/items/plain_ring', 2),
        [EARRINGS]: piece('/items/plain_earrings', 2),
    },
    abilities: [null, { hrid: '/abilities/jab', level: 12, triggers: null }, null, null, null],
    food: [{ hrid: '/items/bun', triggers: null }, { hrid: '/items/jam', triggers: null }, null],
    drinks: [{ hrid: '/items/mocha', triggers: null }, null, null],
});

/** A move that wears a piece */
const wear = (slot, name, level = 0) => ({
    name: `${name}+${level}`,
    key: slot,
    apply(build) {
        const worn = build.equipment[slot];
        if (worn?.hrid === `/items/${name}` && worn.enhancementLevel === level) return false;
        build.equipment[slot] = piece(`/items/${name}`, level);
    },
});

const drink = (name) => ({
    name,
    key: 'drink0',
    apply(build) {
        if (build.drinks[0]?.hrid === `/items/${name}`) return false;
        build.drinks[0] = { hrid: `/items/${name}`, triggers: null };
    },
});

const withMoves = (build, ...moves) => {
    const next = structuredClone(build);
    moves.forEach((move) => move.apply(next));
    return next;
};

const worn = (build, slot) =>
    `${build.equipment[slot].hrid.split('/').pop()}+${build.equipment[slot].enhancementLevel}`;

/** A figure in [-1, 1) that depends on nothing but its text */
function hashNoise(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return ((h ^ (h >>> 16)) >>> 0) / 2147483648 - 1;
}

/**
 * A fake sim over a true figure per build, remembering every call.
 * `shared` is luck the seed brings to every build alike (what pairing cancels), `own` luck of this build on this seed;
 * both are for one hour and shrink with the root of the hours.
 */
function fakeSim(trueValue, { shared = 0, own = 0, onCall } = {}) {
    const calls = [];
    const measure = async (build, hours, seed) => {
        calls.push({ id: JSON.stringify(build), hours, seed });
        onCall?.(build, calls.length);
        const luck = shared * hashNoise(`seed ${seed}`) + own * hashNoise(`${seed} ${JSON.stringify(build)}`);
        return trueValue(build) + luck / Math.sqrt(hours);
    };
    return { measure, calls };
}

/** True value: 1000 plus what each worn piece or drink adds */
const additive = (gains) => (build) =>
    1000 +
    Object.keys(build.equipment).reduce((sum, slot) => sum + (gains[worn(build, slot)] || 0), 0) +
    (gains[build.drinks[0]?.hrid.split('/').pop()] || 0);

/** Prices per `name+level`; what is worn in BASE and `owned` copies are free, each once; no price is null */
const pricer =
    (prices, owned = []) =>
    (build) => {
        const left = [...owned];
        let sum = 0;
        for (const slot of Object.keys(build.equipment)) {
            const id = worn(build, slot);
            if (id === worn(BASE, slot)) continue;
            const held = left.indexOf(id);
            if (held >= 0) left.splice(held, 1);
            else if (prices[id] == null) return null;
            else sum += prices[id];
        }
        return sum;
    };

const free = () => 0;

const totalHours = (calls) => calls.reduce((sum, c) => sum + c.hours, 0);

describe('searchBuild: finding a better build', () => {
    const moves = [
        wear(HEAD, 'good_hat', 5),
        wear(HEAD, 'bad_hat', 5),
        wear(BODY, 'good_coat', 1),
        wear(FEET, 'good_boots', 7),
        wear(RING, 'bad_ring', 10),
        drink('espresso'),
    ];
    const value = additive({
        'good_hat+5': 60,
        'bad_hat+5': -80,
        'good_coat+1': 45,
        'good_boots+7': 30,
        'bad_ring+10': -20,
        espresso: 25,
    });

    it('climbs to the best build through noise far larger than the gains, since every comparison is paired', async () => {
        // One 4 h screen carries luck of up to ±1000 on a figure of 1000; the same luck for both builds of a pair
        const sim = fakeSim(value, { shared: 2000, own: 10 });
        const result = await searchBuild({ base: BASE, moves, measure: sim.measure, costOf: free });

        expect(result.build).toEqual(withMoves(BASE, moves[0], moves[2], moves[3], moves[5]));
        expect(result).toMatchObject({ startedFrom: BASE_START, keptFrom: FROM_SEARCH, stoppedBy: 'settled' });
        expect(result.path.join(' & ').split(' & ').sort()).toEqual([
            'espresso',
            'good_boots+7',
            'good_coat+1',
            'good_hat+5',
        ]);
        // The two best on different slots are taken in one step
        expect(result.path[0]).toBe('good_hat+5 & good_coat+1');
    });

    it('counts every hour asked for and gives the same answer again for the same seed', async () => {
        const run = async () => {
            const sim = fakeSim(value, { shared: 500, own: 30 });
            const result = await searchBuild({
                base: BASE,
                moves,
                measure: sim.measure,
                costOf: free,
                limits: { seed: 77 },
            });
            return { result, calls: sim.calls };
        };
        const a = await run();
        const b = await run();
        expect(a.result).toEqual(b.result);
        expect(a.calls).toEqual(b.calls);
        expect(a.result.simHours).toBe(totalHours(a.calls));
        expect(Math.min(...a.calls.map((c) => c.seed))).toBe(77);
    });

    it('judges on seeds nothing before used: the closing comparison pits the answer against every start', async () => {
        const sim = fakeSim(value);
        const start = withMoves(BASE, moves[0]);
        const result = await searchBuild({
            base: BASE,
            starts: [{ name: 'single', build: start }],
            moves,
            measure: sim.measure,
            costOf: free,
        });
        expect(result.keptFrom).toBe(FROM_SEARCH);

        const closing = sim.calls.slice(-3 * BUILD_SEARCH_LIMITS.verdictSeeds);
        const earlier = new Set(sim.calls.slice(0, -closing.length).map((c) => c.seed));
        expect(closing.some((c) => earlier.has(c.seed))).toBe(false);
        expect(new Set(closing.map((c) => c.seed)).size).toBe(BUILD_SEARCH_LIMITS.verdictSeeds);
        expect(new Set(closing.map((c) => c.id))).toEqual(
            new Set([JSON.stringify(result.build), JSON.stringify(BASE), JSON.stringify(start)])
        );
        // 100 simulated hours or more behind every figure that decides
        expect(VERDICT_COST).toBeGreaterThanOrEqual(100);
    });

    it('takes a gain on a build that loses coins, and near zero, by its size and not by a ratio', async () => {
        for (const worth of [-900, -0.5, 0]) {
            const losing = (build) => worth + (worn(build, HEAD) === 'good_hat+5' ? 60 : 0);
            const sim = fakeSim(losing, { shared: 500, own: 20 });
            const result = await searchBuild({ base: BASE, moves, measure: sim.measure, costOf: free });
            expect(result.build).toEqual(withMoves(BASE, moves[0]));
            expect(result.path).toEqual(['good_hat+5']);
        }
    });

    it('does not take two changes together when they spoil each other', async () => {
        const clash = (build) =>
            value(build) - (worn(build, HEAD) === 'good_hat+5' && worn(build, BODY) === 'good_coat+1' ? 100 : 0);
        const sim = fakeSim(clash, { shared: 300, own: 10 });
        const result = await searchBuild({ base: BASE, moves, measure: sim.measure, costOf: free });
        expect(result.build).toEqual(withMoves(BASE, moves[0], moves[3], moves[5]));
    });

    it('tells moves of one name, and copies of one item at two levels, apart', async () => {
        const named = (move) => ({ ...move, name: 'hat' });
        const list = [
            named(wear(HEAD, 'twin_hat', 2)),
            named(wear(HEAD, 'twin_hat', 8)),
            named(wear(HEAD, 'twin_hat', 2)),
        ];
        const sim = fakeSim(additive({ 'twin_hat+2': 10, 'twin_hat+8': 50 }));
        const result = await searchBuild({ base: BASE, moves: list, measure: sim.measure, costOf: free });
        expect(worn(result.build, HEAD)).toBe('twin_hat+8');
        // Two moves to one build are one candidate: the first screen is the worn build and two others
        expect(sim.calls.filter((c) => c.seed === BUILD_SEARCH_LIMITS.seed)).toHaveLength(3);
    });

    it('re-screens every change once the short list is used up', async () => {
        // Good only once the hat is on, so the first screen puts it last, outside a short list of two
        const late = (build) =>
            1000 +
            (worn(build, HEAD) === 'good_hat+5' ? 60 : 0) +
            (worn(build, RING) === 'late_ring+1' ? (worn(build, HEAD) === 'good_hat+5' ? 40 : -200) : 0);
        const list = [wear(RING, 'late_ring', 1), wear(BODY, 'other_coat', 1), wear(FEET, 'other_boots', 1), moves[0]];
        const sim = fakeSim(late);
        const result = await searchBuild({
            base: BASE,
            moves: list,
            measure: sim.measure,
            costOf: free,
            limits: { shortlist: 2 },
        });
        expect(result.path).toEqual(['good_hat+5', 'late_ring+1']);
        expect(result.stoppedBy).toBe('settled');
    });
});

describe('searchBuild: never handing back a worse build as better', () => {
    /** Many changes of every slot that do nothing at all */
    const idle = Array.from({ length: 60 }, (_, i) =>
        wear([HEAD, BODY, FEET, RING, EARRINGS][i % 5], `idle_${i}`, i % 4)
    );
    const RUNS = 150;

    const keptShare = async (value, noise, params = {}) => {
        let kept = 0;
        let judged = 0;
        for (let run = 0; run < RUNS; run++) {
            const sim = fakeSim(value, noise);
            const result = await searchBuild({
                base: BASE,
                moves: idle,
                measure: sim.measure,
                costOf: free,
                ...params,
                limits: { seed: 1 + run * 1000 },
            });
            if (result.keptFrom !== BASE_START) kept++;
            // Past the screen (61 runs) and the finalists' check (12): a verdict was asked for
            if (sim.calls.length > 73) judged++;
        }
        return { kept, judged };
    };

    it('keeps no change whose true gain is zero, however good the luckiest of sixty looks', async () => {
        const { kept, judged } = await keptShare(() => 1000, { shared: 400, own: 200 });
        expect(judged).toBeGreaterThan(RUNS / 2);
        expect(kept).toBe(0);
    }, 60_000);

    it('keeps no change that is slightly worse', async () => {
        const slightlyWorse = (build) =>
            1000 - 3 * Object.keys(BASE.equipment).filter((s) => worn(build, s) !== worn(BASE, s)).length;
        const { kept, judged } = await keptShare(slightlyWorse, { shared: 400, own: 200 });
        expect(judged).toBeGreaterThan(RUNS / 4);
        expect(kept).toBe(0);
    }, 60_000);

    it('never carries a change that does nothing along with a strong one', async () => {
        const strong = wear(HEAD, 'good_hat', 5);
        const value = additive({ 'good_hat+5': 80 });
        let pairsLooked = 0;
        let riders = 0;
        let found = 0;
        for (let run = 0; run < RUNS; run++) {
            const sim = fakeSim(value, { shared: 400, own: 100 });
            const result = await searchBuild({
                base: BASE,
                moves: [strong, ...idle.filter((m) => m.key !== HEAD)],
                measure: sim.measure,
                costOf: free,
                limits: { seed: 1 + run * 1000 },
            });
            if (JSON.stringify(result.build).includes('idle_')) riders++;
            if (worn(result.build, HEAD) === 'good_hat+5') found++;
            const judged = sim.calls.filter((c) => c.hours === BUILD_SEARCH_LIMITS.verdictHours);
            if (judged.some((c) => c.id.includes('good_hat') && c.id.includes('idle_'))) pairsLooked++;
        }
        expect(pairsLooked).toBeGreaterThan(RUNS / 2);
        expect(found).toBeGreaterThan(RUNS * 0.8);
        expect(riders).toBe(0);
    }, 60_000);

    it('takes no gain too small to be worth a step, however certain', async () => {
        for (const [gain, path] of [
            [4, []],
            [6, ['small_hat+1']],
        ]) {
            const sim = fakeSim(additive({ 'small_hat+1': gain }));
            const result = await searchBuild({
                base: BASE,
                moves: [wear(HEAD, 'small_hat', 1)],
                measure: sim.measure,
                costOf: free,
            });
            expect(result.path).toEqual(path);
        }
        // The verdict has a bar of its own: a gain that looked bigger while choosing is held to it as well
        const fading = async (build, hours, seed) =>
            1000 + (worn(build, HEAD) === 'small_hat+1' ? (seed <= BUILD_SEARCH_LIMITS.seed + 2 ? 50 : 4) : 0);
        const result = await searchBuild({
            base: BASE,
            moves: [wear(HEAD, 'small_hat', 1)],
            measure: fading,
            costOf: free,
        });
        // Turned down at its step, not only at the end: worn and hat, once each, and no closing comparison
        expect(result).toMatchObject({ path: [], simHours: 2 * 4 + 2 * 2 * 16 + 2 * VERDICT_COST });
    });

    it('never asks a second verdict on a build one turned down', async () => {
        // The hat fails its first verdict and would pass any later one; the coat, tried next, is a real step, and
        // taking the coat off again leads back to the hat alone
        const hat = wear(HEAD, 'fickle_hat', 1);
        const coat = wear(BODY, 'good_coat', 1);
        const swap = {
            name: 'hat for coat',
            key: 'swap',
            apply(build) {
                if (worn(build, BODY) !== 'good_coat+1') return false;
                wear(BODY, 'plain_coat', 5).apply(build);
                return hat.apply(build);
            },
        };
        const hatAlone = JSON.stringify(withMoves(BASE, hat));
        const others = additive({ 'good_coat+1': 45, 'fickle_hat+1': -100 });
        const verdictSeeds = new Set();
        const measure = async (build, hours, seed) => {
            if (JSON.stringify(build) !== hatAlone) return others(build);
            if (hours !== BUILD_SEARCH_LIMITS.verdictHours) return 1200;
            verdictSeeds.add(seed);
            return verdictSeeds.size <= BUILD_SEARCH_LIMITS.verdictSeeds ? 900 : 1200;
        };
        const result = await searchBuild({
            base: BASE,
            moves: [hat, coat, swap],
            measure,
            costOf: free,
            limits: { checkHours: 8 },
        });
        expect(verdictSeeds.size).toBe(BUILD_SEARCH_LIMITS.verdictSeeds);
        expect(result.build).toEqual(withMoves(BASE, coat));
    });

    it('keeps no start that only looked better, and says it kept what is worn', async () => {
        const starts = [
            { name: 'single', build: withMoves(BASE, idle[0]) },
            { name: 'plan', build: withMoves(BASE, idle[1], idle[2]) },
        ];
        const { kept } = await keptShare(() => 1000, { shared: 400, own: 200 }, { starts, moves: [] });
        expect(kept).toBe(0);
    }, 60_000);

    it('goes back to the start when the build it reached does not beat it as a whole', async () => {
        // The sim flatters the hat until the closing comparison, whose seeds are the only ones left
        const hat = wear(HEAD, 'flattered_hat', 1);
        const seedsBeforeClosing = 1 + 2 + BUILD_SEARCH_LIMITS.verdictSeeds + 0;
        const asked = [];
        const measure = async (build, hours, seed) => {
            asked.push(seed);
            const flattered = seed < BUILD_SEARCH_LIMITS.seed + seedsBeforeClosing;
            return 1000 + (worn(build, HEAD) === 'flattered_hat+1' ? (flattered ? 100 : -100) : 0);
        };
        const result = await searchBuild({ base: BASE, moves: [hat], measure, costOf: free });
        expect(Math.max(...asked)).toBeGreaterThanOrEqual(BUILD_SEARCH_LIMITS.seed + seedsBeforeClosing);
        expect(result).toMatchObject({ keptFrom: BASE_START, path: [], stoppedBy: 'settled' });
        expect(result.build).toEqual(BASE);
    });

    it('falls back to the start it climbed from only when that beats the worn build again', async () => {
        const plan = wear(BODY, 'plan_coat', 2);
        const hat = wear(HEAD, 'flattered_hat', 1);
        // Opening, screen, two checks, step, then after the step an empty round: the closing seeds come next
        const closingFrom = BUILD_SEARCH_LIMITS.seed + 2 * BUILD_SEARCH_LIMITS.verdictSeeds + 3;
        for (const [coatInTheEnd, keptFrom] of [
            [80, 'plan'],
            [-80, BASE_START],
        ]) {
            const measure = async (build, hours, seed) => {
                const late = seed >= closingFrom;
                const coat = worn(build, BODY) === 'plan_coat+2' ? (late ? coatInTheEnd : 80) : 0;
                return 1000 + coat + (worn(build, HEAD) === 'flattered_hat+1' ? (late ? -500 : 100) : 0);
            };
            const result = await searchBuild({
                base: BASE,
                starts: [{ name: 'plan', build: withMoves(BASE, plan) }],
                moves: [hat],
                measure,
                costOf: free,
            });
            expect(result).toMatchObject({ startedFrom: 'plan', keptFrom, path: [], stoppedBy: 'settled' });
            expect(result.build).toEqual(keptFrom === 'plan' ? withMoves(BASE, plan) : BASE);
        }
    });

    it('goes back to the start when the closing comparison cannot be measured', async () => {
        const hat = wear(HEAD, 'good_hat', 5);
        const lastSeedBefore = BUILD_SEARCH_LIMITS.seed + 2 + BUILD_SEARCH_LIMITS.verdictSeeds;
        const sim = fakeSim(additive({ 'good_hat+5': 60 }));
        const measure = (build, hours, seed) => {
            if (seed === lastSeedBefore + 1) throw new Error('worker lost');
            return sim.measure(build, hours, seed);
        };
        const result = await searchBuild({ base: BASE, moves: [hat], measure, costOf: free });
        expect(result).toMatchObject({ keptFrom: BASE_START, path: [], stoppedBy: 'settled' });
        expect(result.build).toEqual(BASE);
    });

    it('misses two changes that only pay together, and says nothing better was found', async () => {
        // A known limit of the climb, recorded here on purpose: a pair is only tried when both halves look good alone
        const bow = wear(HEAD, 'half_a', 1);
        const arrows = wear(BODY, 'half_b', 1);
        const coupled = (build) => {
            const a = worn(build, HEAD) === 'half_a+1';
            const b = worn(build, BODY) === 'half_b+1';
            return 1000 + (a && b ? 300 : a || b ? -50 : 0);
        };
        const sim = fakeSim(coupled, { shared: 300, own: 10 });
        const result = await searchBuild({ base: BASE, moves: [bow, arrows], measure: sim.measure, costOf: free });
        const missed = withMoves(BASE, bow, arrows);
        expect(coupled(missed)).toBe(1300);
        expect(result.build).toEqual(BASE);
        expect(result).toMatchObject({ keptFrom: BASE_START, stoppedBy: 'settled' });

        // It is only the search that cannot get there: given as a start, the pair is kept
        const given = await searchBuild({
            base: BASE,
            starts: [{ name: 'pair', build: missed }],
            moves: [bow, arrows],
            measure: sim.measure,
            costOf: free,
        });
        expect(given).toMatchObject({ startedFrom: 'pair', keptFrom: 'pair', path: [] });
        expect(given.build).toEqual(missed);
    });
});

describe('searchBuild: starts', () => {
    const hat = wear(HEAD, 'good_hat', 5);
    const coat = wear(BODY, 'good_coat', 1);
    const boots = wear(FEET, 'good_boots', 7);
    const value = additive({ 'good_hat+5': 60, 'good_coat+1': 45, 'good_boots+7': 30, 'bad_ring+0': -70 });
    const noise = { shared: 500, own: 10 };

    it('climbs from the best start and keeps what it adds', async () => {
        const result = await searchBuild({
            base: BASE,
            starts: [
                { name: 'single', build: withMoves(BASE, hat) },
                { name: 'plan', build: deepFreeze(withMoves(BASE, hat, coat)) },
            ],
            moves: [hat, coat, boots],
            measure: fakeSim(value, noise).measure,
            costOf: free,
        });
        expect(result).toMatchObject({ startedFrom: 'plan', keptFrom: FROM_SEARCH, path: ['good_boots+7'] });
        expect(result.build).toEqual(withMoves(BASE, hat, coat, boots));
    });

    it('returns a start that is already the best, and says so', async () => {
        const best = withMoves(BASE, hat, coat, boots);
        const result = await searchBuild({
            base: BASE,
            starts: [{ name: 'plan', build: best }],
            moves: [hat, coat, boots, wear(RING, 'bad_ring')],
            measure: fakeSim(value, noise).measure,
            costOf: free,
        });
        expect(result).toMatchObject({ startedFrom: 'plan', keptFrom: 'plan', path: [], stoppedBy: 'settled' });
        expect(result.build).toEqual(best);
        expect(result.build).not.toBe(best);
    });

    it('returns what is worn when that is already the best', async () => {
        const sim = fakeSim(additive({ 'plain_hat+3': 90 }), noise);
        const result = await searchBuild({ base: BASE, moves: [hat], measure: sim.measure, costOf: free });
        expect(result).toMatchObject({ startedFrom: BASE_START, keptFrom: BASE_START, path: [], stoppedBy: 'settled' });
        expect(result.build).toEqual(BASE);
    });

    it('keeps a build the climb reached when it is also one of the starts, though nothing beats itself', async () => {
        // On the opening seeds the plan measures below the single change it contains, so the climb begins from that
        const opening = BUILD_SEARCH_LIMITS.seed + BUILD_SEARCH_LIMITS.verdictSeeds;
        const plan = withMoves(BASE, hat, coat);
        const measure = async (build, hours, seed) =>
            value(build) - (seed < opening && worn(build, BODY) === 'good_coat+1' ? 60 : 0);
        const result = await searchBuild({
            base: BASE,
            starts: [
                { name: 'single', build: withMoves(BASE, hat) },
                { name: 'plan', build: plan },
            ],
            moves: [hat, coat],
            measure,
            costOf: free,
        });
        expect(result).toMatchObject({ startedFrom: 'single', keptFrom: FROM_SEARCH, path: ['good_coat+1'] });
        expect(result.build).toEqual(plan);
    });

    it('leaves out starts that are missing, repeated, unpriced, over the budget or cannot be simulated', async () => {
        const broken = withMoves(BASE, wear(HEAD, 'removed_hat', 1));
        const sim = fakeSim(value, {
            onCall: (build) => {
                if (worn(build, HEAD) === 'removed_hat+1') throw new Error('not in the game data');
            },
        });
        const result = await searchBuild({
            base: BASE,
            starts: [
                null,
                { name: 'none', build: null },
                { name: 'worn', build: structuredClone(BASE) },
                { name: 'broken', build: broken },
                { name: 'unpriced', build: withMoves(BASE, hat, coat, boots) },
                { name: 'dear', build: withMoves(BASE, hat, coat) },
                { name: 'cheap', build: withMoves(BASE, boots) },
                { name: 'cheap again', build: withMoves(BASE, boots) },
            ],
            moves: [],
            measure: sim.measure,
            costOf: (build) => {
                if (worn(build, HEAD) === 'removed_hat+1') return 0;
                return worn(build, FEET) === 'good_boots+7'
                    ? pricer({ 'good_boots+7': 40 })(build)
                    : pricer({ 'good_hat+5': 80, 'good_coat+1': 80 })(build);
            },
            budget: 100,
        });
        expect(result).toMatchObject({ startedFrom: 'cheap', keptFrom: 'cheap', stoppedBy: 'no-moves' });
        // Worn, broken and cheap, once each; then worn and cheap again before it is handed back
        expect(result.simHours).toBe((3 + 2) * VERDICT_COST);
    });

    it('never asks what the worn build costs, and keeps it even when it cannot be priced', async () => {
        const result = await searchBuild({
            base: BASE,
            moves: [hat],
            measure: fakeSim(value).measure,
            costOf: () => null,
            budget: Infinity,
        });
        expect(result.build).toEqual(BASE);
        expect(result.stoppedBy).toBe('no-moves');
    });
});

describe('searchBuild: the budget is one price for the whole build', () => {
    const dear = wear(HEAD, 'dear_hat', 10);
    const coat = wear(BODY, 'fair_coat', 3);
    const boots = wear(FEET, 'fair_boots', 3);
    const plainHat = wear(HEAD, 'plain_hat', 3);
    const prices = { 'dear_hat+10': 100, 'fair_coat+3': 55, 'fair_boots+3': 45 };
    const value = additive({ 'dear_hat+10': 50, 'fair_coat+3': 40, 'fair_boots+3': 35, 'mystery_ring+1': 500 });

    it('never returns, or even measures, a build over the budget', async () => {
        const costOf = pricer(prices);
        const sim = fakeSim(value, { shared: 200, own: 5 });
        const result = await searchBuild({
            base: BASE,
            moves: [dear, coat, boots],
            measure: sim.measure,
            costOf,
            budget: 145,
        });
        expect(costOf(result.build)).toBeLessThanOrEqual(145);
        expect(result.build).toEqual(withMoves(BASE, dear, boots));
        for (const { id } of sim.calls) expect(costOf(JSON.parse(id))).toBeLessThanOrEqual(145);
    });

    it('gives a dear piece back for two cheaper ones when a step in between already pays', async () => {
        const steps = [dear, coat, boots, plainHat];
        const value2 = additive({ 'dear_hat+10': 30, 'fair_coat+3': 60, 'fair_boots+3': 35 });
        const result = await searchBuild({
            base: BASE,
            starts: [{ name: 'plan', build: withMoves(BASE, dear) }],
            // The coat only fits the budget once the hat is off, so one move does both
            moves: [
                ...steps,
                {
                    name: 'coat for hat',
                    key: BODY,
                    apply: (build) => {
                        plainHat.apply(build);
                        return coat.apply(build);
                    },
                },
            ],
            measure: fakeSim(value2, { shared: 200, own: 5 }).measure,
            costOf: pricer(prices),
            budget: 100,
        });
        expect(result).toMatchObject({ startedFrom: 'plan', keptFrom: FROM_SEARCH });
        expect(result.build).toEqual(withMoves(BASE, coat, boots));
    });

    it('spends an owned copy once when two slots want it', async () => {
        const twoRings = [wear(RING, 'band', 4), wear(EARRINGS, 'band', 4)];
        const costOf = pricer({}, ['band+4']);
        const both = withMoves(BASE, ...twoRings);
        expect(costOf(both)).toBe(null);
        const sim = fakeSim(additive({ 'band+4': 50 }));
        const result = await searchBuild({ base: BASE, moves: twoRings, measure: sim.measure, costOf, budget: 0 });
        expect(result.path).toEqual(['band+4']);
        expect(costOf(result.build)).toBe(0);
        expect(sim.calls.some((c) => c.id === JSON.stringify(both))).toBe(false);
    });

    it.each([
        ['null', null],
        ['undefined', undefined],
        ['NaN', NaN],
        ['Infinity', Infinity],
        ['a negative', -1],
    ])('never offers a move priced %s, whatever the budget and however good it is', async (_, price) => {
        const mystery = wear(RING, 'mystery_ring', 1);
        const sim = fakeSim(value);
        const result = await searchBuild({
            base: BASE,
            moves: [mystery, coat],
            measure: sim.measure,
            costOf: (build) => (worn(build, RING) === 'mystery_ring+1' ? price : 0),
            budget: Infinity,
        });
        expect(result.build).toEqual(withMoves(BASE, coat));
        expect(sim.calls.some((c) => c.id.includes('mystery_ring'))).toBe(false);
    });

    it('passes over a move whose pricing throws', async () => {
        const result = await searchBuild({
            base: BASE,
            moves: [wear(RING, 'mystery_ring', 1), coat],
            measure: fakeSim(value).measure,
            costOf: (build) => {
                if (worn(build, RING) === 'mystery_ring+1') throw new Error('no market data');
                return 0;
            },
        });
        expect(result.build).toEqual(withMoves(BASE, coat));
    });

    it.each([0, undefined, null, NaN, -5])('takes only what costs nothing on a budget of %s', async (budget) => {
        const result = await searchBuild({
            base: BASE,
            moves: [dear, coat, boots],
            measure: fakeSim(value).measure,
            costOf: pricer(prices, ['fair_boots+3']),
            budget,
        });
        expect(result.build).toEqual(withMoves(BASE, boots));
    });

    it('ends without a single run when the budget is smaller than every move', async () => {
        const sim = fakeSim(value);
        const result = await searchBuild({
            base: BASE,
            moves: [dear, coat, boots],
            measure: sim.measure,
            costOf: pricer(prices),
            budget: 44,
        });
        expect(result).toEqual({
            build: BASE,
            path: [],
            startedFrom: BASE_START,
            keptFrom: BASE_START,
            stoppedBy: 'no-moves',
            simHours: 0,
        });
        expect(sim.calls).toHaveLength(0);
    });
});

describe('searchBuild: every way it can end', () => {
    const hat = wear(HEAD, 'good_hat', 5);
    const coat = wear(BODY, 'good_coat', 1);
    const boots = wear(FEET, 'good_boots', 7);
    const moves = [hat, coat, boots];
    const value = additive({ 'good_hat+5': 60, 'good_coat+1': 45, 'good_boots+7': 30 });

    it.each([
        ['no list', undefined],
        ['an empty list', []],
        ['moves that change nothing', [wear(HEAD, 'plain_hat', 3), { name: 'noop', key: 'x', apply: () => {} }]],
        ['moves that throw', [{ name: 'boom', key: 'x', apply: () => JSON.parse('{') }]],
    ])('no-moves: %s', async (_, list) => {
        const result = await searchBuild({ base: BASE, moves: list, measure: fakeSim(value).measure, costOf: free });
        expect(result).toMatchObject({ keptFrom: BASE_START, stoppedBy: 'no-moves', simHours: 0 });
    });

    it('settled: passes over a move measure throws for, and one it gives no figure for', async () => {
        const sim = fakeSim(value);
        const measure = (build, hours, seed) => {
            if (worn(build, RING) === 'cursed_ring+1') throw new Error('sync failure');
            if (worn(build, RING) === 'cursed_ring+2') return Promise.reject(new Error('worker lost'));
            if (worn(build, RING) === 'cursed_ring+3') return Promise.resolve(NaN);
            if (worn(build, RING) === 'cursed_ring+4') return Promise.resolve(Infinity);
            return sim.measure(build, hours, seed);
        };
        const cursed = [1, 2, 3, 4].map((level) => wear(RING, 'cursed_ring', level));
        const result = await searchBuild({ base: BASE, moves: [...cursed, ...moves], measure, costOf: free });
        expect(result.build).toEqual(withMoves(BASE, ...moves));
        expect(result.stoppedBy).toBe('settled');
    });

    it('settled: a finalist whose longer runs fail is not taken', async () => {
        const sim = fakeSim(value);
        const measure = async (build, hours, seed) => {
            if (hours > BUILD_SEARCH_LIMITS.screenHours && worn(build, HEAD) === 'good_hat+5')
                throw new Error('timeout');
            return sim.measure(build, hours, seed);
        };
        const result = await searchBuild({ base: BASE, moves, measure, costOf: free });
        expect(result.build).toEqual(withMoves(BASE, coat, boots));
        expect(result.stoppedBy).toBe('settled');
    });

    it('unmeasured: the worn build cannot be simulated', async () => {
        for (const starts of [[], [{ name: 'plan', build: withMoves(BASE, hat) }]]) {
            const measure = async (build) => {
                if (worn(build, HEAD) === 'plain_hat+3') throw new Error('not in the game data');
                return 5000;
            };
            const result = await searchBuild({ base: BASE, starts, moves, measure, costOf: free });
            expect(result).toMatchObject({ keptFrom: BASE_START, stoppedBy: 'unmeasured' });
            expect(result.build).toEqual(BASE);
        }
    });

    it('unmeasured: no change can be simulated', async () => {
        const measure = async (build) => {
            if (JSON.stringify(build) !== JSON.stringify(BASE)) throw new Error('worker lost');
            return 1000;
        };
        const result = await searchBuild({ base: BASE, moves, measure, costOf: free });
        expect(result).toMatchObject({ keptFrom: BASE_START, stoppedBy: 'unmeasured' });
    });

    it('unmeasured after a step: the build reached still has to beat the start as a whole', async () => {
        // The first step is proven, then the round after it can measure nothing at all
        const sim = fakeSim(value);
        const screens = [];
        const measure = async (build, hours, seed) => {
            if (hours === BUILD_SEARCH_LIMITS.screenHours && !screens.includes(seed)) screens.push(seed);
            if (hours === BUILD_SEARCH_LIMITS.screenHours && screens.length > 1) throw new Error('worker lost');
            return sim.measure(build, hours, seed);
        };
        const result = await searchBuild({ base: BASE, moves, measure, costOf: free });
        expect(result).toMatchObject({
            keptFrom: FROM_SEARCH,
            stoppedBy: 'unmeasured',
            path: ['good_hat+5 & good_coat+1'],
        });
        expect(sim.calls.at(-1).hours).toBe(BUILD_SEARCH_LIMITS.verdictHours);
    });

    it('hours: never spends more than it was given, whatever it was given, and never keeps an unproven build', async () => {
        const endings = new Set();
        for (let hours = 0; hours <= 3200; hours += 50) {
            for (const starts of [[], [{ name: 'single', build: withMoves(BASE, boots) }]]) {
                const sim = fakeSim(value, { shared: 200, own: 5 });
                const result = await searchBuild({
                    base: BASE,
                    starts,
                    moves,
                    measure: sim.measure,
                    costOf: free,
                    limits: { hours },
                });
                expect(result.simHours).toBeLessThanOrEqual(hours);
                expect(result.simHours).toBe(totalHours(sim.calls));
                expect(['hours', 'settled']).toContain(result.stoppedBy);
                if (result.keptFrom === FROM_SEARCH) {
                    // The last runs are the closing comparison: the answer against every start
                    const closing = sim.calls.slice(-(starts.length + 2) * BUILD_SEARCH_LIMITS.verdictSeeds);
                    expect(closing.some((c) => c.id === JSON.stringify(result.build))).toBe(true);
                    expect(closing.every((c) => c.hours === BUILD_SEARCH_LIMITS.verdictHours)).toBe(true);
                }
                endings.add(`${result.stoppedBy}/${result.keptFrom}`);
            }
        }
        // Out of hours with nothing, with only a start, and with a build of its own; and enough hours
        expect(endings).toEqual(new Set(['hours/base', 'hours/single', 'hours/search', 'settled/search']));
    });

    it('hours: a screen cut short does not claim every change was tried', async () => {
        const dull = Array.from({ length: 40 }, (_, i) => wear(HEAD, `dull_${i}`, 1));
        const sim = fakeSim(additive({}));
        const result = await searchBuild({
            base: BASE,
            moves: dull,
            measure: sim.measure,
            costOf: free,
            limits: { hours: 1000 },
        });
        expect(sim.calls.length).toBeGreaterThan(1);
        expect(sim.calls.length).toBeLessThan(41);
        expect(result).toMatchObject({ keptFrom: BASE_START, stoppedBy: 'hours' });
    });

    it('hours: a finalist left unjudged for want of hours is not called settled', async () => {
        // Looks good in every screen and check, and every verdict turns it down
        const list = [1, 2, 3].map((level) => wear(HEAD, 'hat', level));
        const flatter = async (build, hours, seed) =>
            1000 + (worn(build, HEAD) !== 'plain_hat+3' && seed <= BUILD_SEARCH_LIMITS.seed + 2 ? 50 : 0);
        const run = (hours) =>
            searchBuild({ base: BASE, moves: list, measure: flatter, costOf: free, limits: { hours } });
        const plenty = await run(6000);
        expect(plenty).toMatchObject({ keptFrom: BASE_START, stoppedBy: 'settled' });
        // Enough for the whole screen and two verdicts, with the closing comparison set aside, but not for the third
        const short = await run(1000);
        expect(short.simHours).toBe(plenty.simHours - 2 * VERDICT_COST);
        expect(short).toMatchObject({ keptFrom: BASE_START, stoppedBy: 'hours' });
    });

    it('stopped before it began: no run at all', async () => {
        const control = new AbortController();
        control.abort();
        const sim = fakeSim(value);
        const result = await searchBuild({
            base: BASE,
            moves,
            measure: sim.measure,
            costOf: free,
            signal: control.signal,
        });
        expect(result).toMatchObject({ keptFrom: BASE_START, stoppedBy: 'stopped', simHours: 0 });
        expect(result.build).toEqual(BASE);
        expect(sim.calls).toHaveLength(0);
    });

    it('stopped at any moment: the last build proven, never one still being judged', async () => {
        const whole = fakeSim(value, { shared: 200, own: 5 });
        await searchBuild({ base: BASE, moves, measure: whole.measure, costOf: free });
        const firstStep = JSON.stringify(withMoves(BASE, hat, coat));
        const kept = new Set();
        for (let at = 1; at <= whole.calls.length; at++) {
            const control = new AbortController();
            const sim = fakeSim(value, {
                shared: 200,
                own: 5,
                onCall: (_, n) => {
                    if (n === at) control.abort();
                    // As the worker pool does: what is running is thrown out
                    if (n >= at) throw new Error('aborted');
                },
            });
            const result = await searchBuild({
                base: BASE,
                moves,
                measure: sim.measure,
                costOf: free,
                signal: control.signal,
            });
            expect(result.stoppedBy).toBe('stopped');
            // A build that was kept had its verdict, every seed of it, before the stop
            if (result.keptFrom === FROM_SEARCH) {
                const id = JSON.stringify(result.build);
                const judged = sim.calls
                    .slice(0, at - 1)
                    .filter((c) => c.id === id && c.hours === BUILD_SEARCH_LIMITS.verdictHours);
                expect(new Set(judged.map((c) => c.seed)).size).toBeGreaterThanOrEqual(
                    BUILD_SEARCH_LIMITS.verdictSeeds
                );
                expect(result.path.length).toBeGreaterThan(0);
            } else {
                expect(result.build).toEqual(BASE);
            }
            kept.add(JSON.stringify(result.build));
        }
        // Nothing yet, after the first step, and after the second
        expect(kept).toEqual(new Set([JSON.stringify(BASE), firstStep, JSON.stringify(withMoves(BASE, ...moves))]));
    });

    it('stopped with a start proven better: that start', async () => {
        const control = new AbortController();
        const plan = deepFreeze(withMoves(BASE, hat));
        const sim = fakeSim(value, {
            onCall: (_, n) => {
                if (n === 2 * BUILD_SEARCH_LIMITS.verdictSeeds + 1) control.abort();
            },
        });
        const result = await searchBuild({
            base: BASE,
            starts: [{ name: 'plan', build: plan }],
            moves,
            measure: sim.measure,
            costOf: free,
            signal: control.signal,
        });
        expect(result).toMatchObject({ startedFrom: 'plan', keptFrom: 'plan', stoppedBy: 'stopped', path: [] });
        expect(result.build).toEqual(plan);
    });

    it('stopped with a start that one lucky seed made look better: what is worn', async () => {
        const control = new AbortController();
        const plan = withMoves(BASE, wear(RING, 'lucky_ring', 3));
        let calls = 0;
        const measure = async (build, hours, seed) => {
            calls++;
            if (calls > 2 * BUILD_SEARCH_LIMITS.verdictSeeds) control.abort();
            return 1000 + (worn(build, RING) === 'lucky_ring+3' && seed === BUILD_SEARCH_LIMITS.seed ? 1000 : 0);
        };
        const result = await searchBuild({
            base: BASE,
            starts: [{ name: 'plan', build: plan }],
            moves,
            measure,
            costOf: free,
            signal: control.signal,
        });
        expect(result).toMatchObject({ startedFrom: BASE_START, keptFrom: BASE_START, stoppedBy: 'stopped' });
        expect(result.build).toEqual(BASE);
    });

    it('stopped: does not wait for runs that take no notice of the signal', async () => {
        const control = new AbortController();
        const measure = () => {
            control.abort();
            return new Promise(() => {});
        };
        const result = await searchBuild({ base: BASE, moves, measure, costOf: free, signal: control.signal });
        expect(result.stoppedBy).toBe('stopped');
    });
});
