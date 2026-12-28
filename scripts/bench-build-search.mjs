#!/usr/bin/env node
/**
 * The bench of the best-build search: a dev script, not part of the gates.
 *
 * It reads frozen builds from a folder outside the repo, runs one search core over each through the shipped runner,
 * and prints one row per build against what is worn, the best single change and today's plan. The core is an argument,
 * so a rival is judged by the same command, on the same starts, simulated hours and final seeds.
 *
 * Usage:
 *   node scripts/bench-build-search.mjs <frozen folder> --core <module exporting searchBuild> [--label name]
 *        [--only A,B] [--builds builds] [--final-seed 2000000] [--lanes 3] [--repo <path>] [--runner <path>]
 *
 * The folder holds `gamedata.json` (`{data: initClientData}`), `market.json.gz` (`{data: {hrid: {level: [ask, bid,
 * average, volume]}}}`) and `<builds>/<letter>.json`: `{letter, dto, inventory, abilities, gameMode, zone, tier,
 * mode: 'owned'|'budget', budget, objective: 'xp'|'profit'}`. The bench writes `arms/` (rows, single and plan, made
 * once and reused by every core) and `results/<label>/` there.
 *
 * The verdict on a build: the search's answer beats the best single change and today's plan by more than 2.57
 * standard errors of the paired difference on 6 seeds of 50 hours (t, 5 df). The rest passes when half the builds do.
 */

import { register } from 'node:module';
import { constants, setPriority } from 'node:os';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Worker as NodeWorker } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';

const ARGS = process.argv.slice(2);
const flag = (name, fallback) => {
    const at = ARGS.indexOf(`--${name}`);
    return at >= 0 ? ARGS[at + 1] : fallback;
};
const FOLDER = resolve(ARGS[0] || '.');
const REPO = resolve(flag('repo', resolve(import.meta.dirname, '..')));
const SIM = join(REPO, 'src/features/combat-sim');
const CORE = resolve(flag('core', join(SIM, 'build-search.js')));
const RUNNER = resolve(flag('runner', join(SIM, 'build-search-runner.js')));
const LABEL = flag('label', 'climb');
const SET = flag('builds', 'builds');
const FINAL_SEED = Number(flag('final-seed', 2_000_000));
// The bench shares the machine: few threads, and below everything else running
const LANES = Math.max(1, Math.min(3, Number(flag('lanes', 3))));
setPriority(constants.priority.PRIORITY_LOW);
const ONE = flag('one', null);

/** Rows are measured once, as long as a verdict needs */
const ROW_HOURS = 100;
const ROW_SEED = 500_000;
const SCREEN_HOURS = 16;
const SCREEN_SEED = 600_000;
const SINGLE_FINALISTS = 8;
const SEARCH_LIMITS = Object.freeze({ hours: 6000, seed: 1 });
const VERIFY = Object.freeze({ seeds: 8, hours: 50, firstSeed: 1_000_001 });
const FINAL_SEEDS = 6;
const FINAL_HOURS = 50;
const T_PASS = 2.57;
const ROW_MODES = ['equipment', 'ability_swap', 'ability_order', 'drink'];

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

// ---- One process per build, so nothing seeded for one build is read by the next -------------------------------

if (!ONE) {
    const letters = flag('only', null)?.split(',') ?? readdirSync(join(FOLDER, SET)).map((f) => f.replace('.json', ''));
    for (const letter of letters) {
        execFileSync(process.execPath, [fileURLToPath(import.meta.url), ...ARGS, '--one', letter], {
            stdio: 'inherit',
        });
    }
    const results = letters.map((letter) => readJson(join(FOLDER, 'results', LABEL, `${letter}.json`)));
    const passed = results.filter((r) => r.pass).length;
    console.log(`\nPASSED ${passed} of ${results.length}: ${passed * 2 >= results.length ? 'PASS' : 'FAIL'}`);
    process.exit(0);
}

// ---- The repo's source in plain Node --------------------------------------------------------------------------

// `?worker` and `virtual:` are the bundler's. A runner outside the repo reads its neighbours from the repo
const HOOKS = `
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
let outside, sim;
export function initialize(data) { outside = data.outside; sim = data.sim; }
export async function resolve(specifier, context, next) {
    if (specifier.endsWith('?worker')) return { url: 'data:text/javascript,export default class W {}', shortCircuit: true };
    if (specifier.startsWith('virtual:')) return { url: 'data:text/javascript,export default ""', shortCircuit: true };
    if (outside && specifier.startsWith('.') && context.parentURL?.startsWith(outside)) {
        const local = new URL(specifier, context.parentURL);
        if (!existsSync(fileURLToPath(local))) return next(new URL(specifier, sim).href, context);
    }
    return next(specifier, context);
}`;
const HOOK_URL = 'data:text/javascript,' + encodeURIComponent(HOOKS);
const HOOK_DATA = {
    outside: RUNNER.startsWith(SIM + sep) ? null : pathToFileURL(resolve(RUNNER, '..') + sep).href,
    sim: pathToFileURL(SIM + sep).href,
};
register(HOOK_URL, { data: HOOK_DATA });
globalThis.window ??= globalThis;

/** A Web Worker over a thread, running the sim's own worker entry, so `runSimulation` runs as shipped */
const BOOT = `
const { register } = require('node:module');
const { parentPort, workerData } = require('node:worker_threads');
register(workerData.hooks, { data: workerData.data });
globalThis.window ??= globalThis;
globalThis.postMessage = (message) => parentPort.postMessage(message);
globalThis.onmessage = null;
import(workerData.entry).then(() => parentPort.on('message', (data) => globalThis.onmessage({ data })));
`;
globalThis.Worker = class {
    constructor() {
        this.thread = new NodeWorker(BOOT, {
            eval: true,
            workerData: {
                hooks: HOOK_URL,
                data: HOOK_DATA,
                entry: pathToFileURL(join(SIM, 'combat-sim-worker-entry.js')).href,
            },
        });
        this.thread.on('message', (data) => this.onmessage?.({ data }));
        this.thread.on('error', (error) => this.onerror?.(error));
    }
    postMessage(message) {
        this.thread.postMessage(message);
    }
    terminate() {
        this.thread.terminate();
    }
};

const load = (path) => import(pathToFileURL(path).href);
const src = (path) => load(join(REPO, 'src', path));

const say = console.log;
const complain = console.error;
const noise = new Map();
// The source logs as it would in a browser; kept and counted, so a real failure is not lost
const keep = (...args) => {
    const line = args.map((a) => a?.message || String(a)).join(' ');
    noise.set(line, (noise.get(line) || 0) + 1);
};
console.log = keep;
console.warn = keep;
console.error = keep;

const { default: config } = await src('core/config.js');
const { default: dataManager } = await src('core/data-manager.js');
const { default: marketAPI } = await src('api/marketplace.js');
const adapter = await src('features/combat-sim/combat-sim-adapter.js');
const advisor = await src('features/combat-sim/upgrade-advisor.js');
const simRunner = await src('features/combat-sim/combat-sim-runner.js');
const { buildMoves } = await src('features/combat-sim/build-moves.js');
const { planUpgradeBudget } = await src('features/combat-sim/combat-sim-ui.js');
const { createLimiter } = await src('features/combat-sim/trigger-optimizer.js');
const { pairedDiff } = await src('features/combat-sim/trigger-tuning.js');
const runner = await load(RUNNER);
const { searchBuild } = await load(CORE);

// ---- Seed the singletons from the frozen files ----------------------------------------------------------------

const build = readJson(join(FOLDER, SET, `${ONE}.json`));
const icd = readJson(join(FOLDER, 'gamedata.json')).data;
const market = JSON.parse(gunzipSync(readFileSync(join(FOLDER, 'market.json.gz'))));

config.settingsMap.profitCalc_pricingMode = { value: 'conservative' };
config.settingsMap.combatSim_maxThreads = { value: LANES };

// The frozen builds carry no enhancer, so self-enhancing is priced generously to today's plan: pro rates for what can
// be traded, and for what cannot (capes, quivers) an enhancing 140 bench with an observatory and no gear
config.settingsMap.itemTooltip_enhancementProRates = { isTrue: true };
const BENCH_SKILLS = [{ skillHrid: '/skills/enhancing', level: 140, experience: 0 }];
const experienceAt = (level) => icd.levelExperienceTable[level] || 0;
const abilities = build.abilities.map((a) => ({ ...a, experience: experienceAt(a.level) }));
dataManager.initClientData = icd;
dataManager.currentCharacterGameMode = build.gameMode;
dataManager.characterData = {
    character: { id: 1, gameMode: build.gameMode },
    characterInfo: {},
    characterItems: build.inventory,
    characterAbilities: abilities,
};
dataManager.characterSkills = BENCH_SKILLS;
dataManager.characterHouseRooms = new Map([['/house_rooms/observatory', { level: 8 }]]);
dataManager.characterItems = build.inventory;
marketAPI.marketData = Object.fromEntries(
    Object.entries(market.data).map(([hrid, levels]) => [
        hrid,
        Object.fromEntries(Object.entries(levels).map(([level, [a, b, p, v]]) => [level, { a, b, p, v }])),
    ])
);
marketAPI.lastFetchTimestamp = Date.now();

const gameData = adapter.buildGameDataPayload(icd);
const base = {
    ...structuredClone(build.dto),
    hrid: 'player1',
    debuffOnLevelGap: 0,
    food: build.dto.food ?? [null, null, null],
    drinks: build.dto.drinks ?? [null, null, null],
    houseRooms: build.dto.houseRooms ?? {},
};
const { objective, budget, zone, tier } = build;
const figureOf = (m) => (objective === 'profit' ? m.profitPerHour : m.xpPerHour);
const mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;

const ledger = buildMoves({
    base,
    gameData,
    mode: build.mode,
    budget,
    inventory: build.inventory,
    otherLoadouts: null,
    isSelf: true,
});
const costOf = (dto) => ledger.costOf(dto);
/** Food and coffee the build may name when nothing is bought: what is held, or already on its bar */
const onHand = new Set([
    ...build.inventory.map((item) => item.itemHrid),
    ...[...base.food, ...base.drinks].map((entry) => entry?.hrid),
]);
const affordable = (dto) => {
    const cost = costOf(dto);
    return Number.isFinite(cost) && cost <= budget;
};

const priceCache = new Map();
const limit = createLimiter(LANES);
const simulate = (dto, hours, seed) =>
    limit(() =>
        simRunner.runSimulation(
            {
                gameData,
                playerDTOs: [dto],
                zoneHrid: zone,
                difficultyTier: tier,
                hours,
                communityBuffs: {},
                seed,
                taskDamageMode: 'off',
            },
            null,
            { workers: 1, preempt: false }
        )
    );
const metricsFrom = (result, hours) => advisor.computeMetrics(result, gameData, 'player1', hours, { priceCache });
const measureAt = async (dto, hours, seed) => metricsFrom(await simulate(dto, hours, seed), hours);
/** On profit a build with a running cost nothing prices is no contender */
const rankable = (m) => objective !== 'profit' || !m.unpricedCost?.length;

// ---- Rows, the best single change and today's plan: made once, shared by every core ----------------------------

async function makeArms() {
    const began = Date.now();
    const baselineResult = await simulate(base, ROW_HOURS, ROW_SEED);
    const baseline = metricsFrom(baselineResult, ROW_HOURS);

    const candidates = ROW_MODES.flatMap((mode) =>
        advisor.generateCandidates(base, gameData, mode, 0, 'increment', false, null, null, 0, null, null, 0, {
            isSelf: true,
            playerCount: 1,
        })
    );
    const skipped = { apply: 0, sim: 0 };
    const rows = (
        await Promise.all(
            candidates.map(async (generated) => {
                let cost = advisor.calculateUpgradeCost(generated, gameData, true);
                let dto;
                try {
                    dto = advisor.applyCandidateToDTO(base, generated, gameData);
                } catch {
                    skipped.apply++;
                    return null;
                }
                // Owned things only: the ledger says what is held, and nothing else is offered at any price
                if (build.mode === 'owned') {
                    if (costOf(dto) !== 0 || ![...dto.food, ...dto.drinks].every((c) => !c || onHand.has(c.hrid)))
                        return null;
                    cost = 0;
                }
                const candidate = { ...generated, cost };
                let result;
                try {
                    result = await simulate(dto, ROW_HOURS, ROW_SEED);
                } catch {
                    skipped.sim++;
                    return null;
                }
                const metrics = metricsFrom(result, ROW_HOURS);
                const deltas = advisor.computeDeltas(baseline, metrics);
                const spread = advisor.rateDeltaNoisePct(baselineResult, result, 'player1');
                const significantBy = advisor.significantDeltas(deltas, spread, { baseline, upgraded: metrics });
                const costUnpriced = advisor.newlyUnpricedCosts(baseline, metrics);
                return {
                    candidate,
                    cost,
                    metrics,
                    deltas,
                    noise: spread,
                    significantBy,
                    economics: advisor.withUnknownCost(advisor.computeEconomics(cost, baseline, metrics), costUnpriced),
                    ...(costUnpriced.length ? { costUnpriced } : {}),
                };
            })
        )
    ).filter(Boolean);

    // The best single change: every row and every move the budget allows, screened on one seed, the best re-run long
    const found = new Map();
    const offer = (dto, name, affords) => {
        const id = JSON.stringify(dto);
        if (id !== JSON.stringify(base) && affords && !found.has(id)) found.set(id, { dto, name });
    };
    for (const row of rows) {
        const dto = advisor.applyCandidateToDTO(base, row.candidate, gameData);
        offer(dto, row.candidate.description, Number.isFinite(row.cost) && row.cost <= budget);
    }
    for (const move of ledger.moves) {
        const dto = structuredClone(base);
        if (move.apply(dto) !== false) offer(dto, move.name, affordable(dto));
    }
    const wornScreen = await measureAt(base, SCREEN_HOURS, SCREEN_SEED);
    const screened = (
        await Promise.all(
            [...found.values()].map(async (entry) => {
                try {
                    const m = await measureAt(entry.dto, SCREEN_HOURS, SCREEN_SEED);
                    return rankable(m) ? { ...entry, gain: figureOf(m) - figureOf(wornScreen) } : null;
                } catch {
                    return null;
                }
            })
        )
    )
        .filter(Boolean)
        .sort((a, b) => b.gain - a.gain)
        .slice(0, SINGLE_FINALISTS);
    const long = async (dto) =>
        mean((await Promise.all([1, 2].map((k) => measureAt(dto, 50, SCREEN_SEED + k)))).map(figureOf));
    const wornLong = await long(base);
    let single = { dto: base, name: 'none', gain: 0 };
    for (const entry of screened) {
        const gain = (await long(entry.dto)) - wornLong;
        if (gain > single.gain) single = { ...entry, gain };
    }

    // What the search is handed: the two answers the Combat Sim itself can give
    const rowSingle = runner.bestSingleRow({ rows, base, baseline, objective, budget, gameData });
    const plan = await runner.todaysPlanStart({
        rows,
        budget,
        objective,
        planBudget: planUpgradeBudget,
        context: {
            gameData,
            playerDTOs: [base],
            playerIndex: 0,
            playerHrid: 'player1',
            zoneHrid: zone,
            difficultyTier: tier,
            hours: ROW_HOURS,
            communityBuffs: {},
            seed: ROW_SEED,
            baselineResult,
            baseline,
            priceCache,
        },
    });
    const byType = {};
    for (const row of rows) byType[row.candidate.type] = (byType[row.candidate.type] || 0) + 1;
    return {
        single: single.dto,
        singleName: single.name,
        rowSingle: rowSingle?.build ?? null,
        plan: plan.build,
        planCost: plan.cost,
        planPicks: plan.picks.map((p) => p.candidate.description),
        planReason: plan.reason ?? null,
        rows: rows.length,
        byType,
        skipped,
        singleUniverse: found.size,
        wallSeconds: Math.round((Date.now() - began) / 1000),
    };
}

mkdirSync(join(FOLDER, 'arms'), { recursive: true });
const armsFile = join(FOLDER, 'arms', `${ONE}.json`);
const arms = existsSync(armsFile) ? readJson(armsFile) : await makeArms();
writeFileSync(armsFile, JSON.stringify(arms));

// ---- The search -------------------------------------------------------------------------------------------------

const searchBegan = Date.now();
const run = await runner.runBuildSearch({
    base,
    moves: ledger.moves,
    costOf,
    budget,
    single: arms.rowSingle,
    plan: arms.plan,
    search: searchBuild,
    limits: SEARCH_LIMITS,
    verify: VERIFY,
    objective,
    gameData,
    playerDTOs: [base],
    zoneHrid: zone,
    difficultyTier: tier,
    communityBuffs: {},
    lanes: LANES,
});
const searchSeconds = Math.round((Date.now() - searchBegan) / 1000);

// ---- The final figures, on seeds nothing else used -------------------------------------------------------------

const finalists = { worn: base, single: arms.single, plan: arms.plan ?? base, search: run.build };
const held = new Map();
const final = {};
for (const [name, dto] of Object.entries(finalists)) {
    const id = JSON.stringify(dto);
    if (!held.has(id)) {
        held.set(
            id,
            Promise.all(Array.from({ length: FINAL_SEEDS }, (_, k) => measureAt(dto, FINAL_HOURS, FINAL_SEED + k)))
        );
    }
    const runs = await held.get(id);
    const cost = costOf(dto);
    final[name] = {
        figures: runs.map(figureOf),
        deaths: mean(runs.map((m) => m.deathsPerHour)),
        cost: name === 'plan' && arms.plan ? arms.planCost : cost,
        ledgerCost: Number.isFinite(cost) ? cost : null,
        unpriced: [...new Set(runs.flatMap((m) => m.unpriced))],
        unpricedCost: [...new Set(runs.flatMap((m) => m.unpricedCost))],
    };
}
const worn = mean(final.worn.figures);
const percent = (value) => (100 * value) / Math.max(Math.abs(worn), 1);
const against = (name) => {
    const diff = pairedDiff(final.search.figures, final[name].figures);
    return { gain: percent(diff.mean), se: percent(diff.se), pass: diff.mean > 0 && diff.mean > T_PASS * diff.se };
};
const vsSingle = against('single');
const vsPlan = against('plan');
const pass = vsSingle.pass && vsPlan.pass;

mkdirSync(join(FOLDER, 'results', LABEL), { recursive: true });
writeFileSync(
    join(FOLDER, 'results', LABEL, `${ONE}.json`),
    JSON.stringify(
        {
            letter: ONE,
            objective,
            pass,
            vsSingle,
            vsPlan,
            final,
            finalSeed: FINAL_SEED,
            moves: ledger.moves.length,
            arms: { ...arms, single: undefined, rowSingle: undefined, plan: undefined },
            run: { ...run, build: undefined, candidate: undefined },
            answer: run.build,
            searchSeconds,
            logged: [...noise].slice(0, 40),
        },
        null,
        1
    )
);

const signed = (value) => `${value >= 0 ? '+' : ''}${value.toFixed(1)}%`;
const coins = (value) => (Number.isFinite(value) ? `${(value / 1e6).toFixed(0)}M` : '?');
const cell = (name) =>
    `${signed(percent(mean(final[name].figures) - worn))} cost ${coins(final[name].cost)} deaths ${final[name].deaths.toFixed(2)}`;
say(
    `${ONE} ${objective} | worn deaths ${final.worn.deaths.toFixed(2)} | single ${cell('single')} | ` +
        `plan ${cell('plan')} | search ${cell('search')} [${run.ending}${run.diesMore ? ', dies more' : ''}] | ` +
        `vs single ${signed(vsSingle.gain)} (se ${vsSingle.se.toFixed(2)}) vs plan ${signed(vsPlan.gain)} ` +
        `(se ${vsPlan.se.toFixed(2)}) | ${run.simHours}+${run.verifyHours} h | ${searchSeconds}s ` +
        `(arms ${arms.wallSeconds}s) | moves ${ledger.moves.length} rows ${arms.rows} | ${pass ? 'PASS' : 'fail'}`
);
if (SET !== 'builds') {
    const kinds = {};
    for (const move of ledger.moves) {
        const kind = move.key.replace(/_\d+$/, '');
        kinds[kind] = (kinds[kind] || 0) + 1;
    }
    say('move kinds', kinds, '\nrow types', arms.byType, 'skipped', arms.skipped, 'universe', arms.singleUniverse);
    say('plan picks', arms.planPicks, arms.planReason ?? '', '\nsingle', arms.singleName, '\npath', run.path);
    say('logged', [...noise].slice(0, 15));
}
console.error = complain;
simRunner.terminateIdleWorkers();
process.exit(0);
