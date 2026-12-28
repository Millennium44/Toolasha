/**
 * What an account state's fighter makes at one stage of a leveling route: XP a skill, coins and deaths an hour in each
 * zone, tier and charm asked about.
 *
 * In two halves, because they age apart. {@link stageFights} simulates, which takes about a second a zone and seed, and
 * depends on the state alone ({@link stageKey}): levels, gear, food, rooms, buffs. {@link stageRates} prices what the
 * fights dropped and used, at once and at today's prices, so a price change needs no new simulation.
 *
 * Every figure is of a fighter that stays at the state's levels. It is the Combat Sim's own result for the same
 * fighter, zone and seed, on one worker, with three choices made here:
 * - the character's combat tasks are left out: a stage lasts longer than a task
 * - community buffs and Moo Pass are the ones the state holds, for the whole run
 * - each seed runs at least {@link MIN_HOURS} hours
 *
 * A choice without a figure says why in `status` and carries null, never 0.
 *
 * @typedef {import('../../utils/account-state.js').AccountState} AccountState
 * @typedef {import('../../utils/account-state.js').Piece} Piece
 *
 * @typedef {Object} StageChoice
 * @property {string} zoneHrid
 * @property {number} [difficultyTier] - 0 when left out
 * @property {Piece|null} [charm] - Worn in place of the combat kit's, owned or not. Null: none. Left out: the kit's
 *
 * @typedef {'ok'|'cannot_clear'|'unknown_zone'|'unknown_tier'|'not_a_charm'|'charm_level'|'failed'|'stopped'} StageStatus
 *   `cannot_clear`: with one of the seeds, no fight won in the second half of the run, or a dungeon never finished.
 *   `charm_level`: the charm asks for a level the state does not have
 *
 * @typedef {{perHour: number, spread: number|null}} Figure - The mean over the seeds, and highest less lowest of them;
 *   null with one seed
 */

import dataManager from '../../core/data-manager.js';
import { stateKey } from '../../utils/account-state.js';
import { getIronCowValuationMode } from '../../utils/ironcow-valuation.js';
import { buildGameDataPayload, calculateSimRevenue } from './combat-sim-adapter.js';
import { getMaxWorkers, runSimulation } from './combat-sim-runner.js';
import { TASK_DAMAGE_OFF } from './engine/task-damage-mode.js';
import { otherExperience } from './same-fight.js';
import { simLevelWarnings } from './sim-level-warnings.js';
import { playerDtoFromState } from './state-player-dto.js';
import { mapLanes } from './talisman-line-ranking.js';

const COMBAT = '/action_types/combat';
const CHARM_SLOT = '/item_locations/charm';
const CHARM_TYPE = '/equipment_types/charm';
const COIN = '/items/coin';
const PLAYER = 'player1';
const HOUR_NS = 3600 * 1e9;

/** Simulated hours a figure rests on at the least, for each seed */
export const MIN_HOURS = 100;
/** What `calculateSimRevenue` reads of a result; the rest of it is not kept */
const PRICED_FIELDS = [
    'deaths',
    'lootStates',
    'dropRateMultiplier',
    'rareFindMultiplier',
    'combatDropQuantity',
    'debuffOnLevelGap',
    'numberOfPlayers',
    'difficultyTier',
    'isDungeon',
    'zoneName',
    'dungeonsCompleted',
    'dungeonQtyStates',
    'consumablesUsed',
];

/** An error a caller can tell by its `problem` */
function refused(message, problem) {
    const error = new Error(`[StageRates] ${message}`);
    error.problem = problem;
    return error;
}

/** The state without the combat tasks of the moment it was read */
const withoutTasks = (state) =>
    state.combat ? { ...state, combat: { ...state.combat, taskMonsterHrids: [], taskMonsterRemaining: {} } } : state;

/**
 * What the fights of a state depend on, as text: with the same key, zone, tier, charm, hours and seeds, the fights are
 * the same. Good for one login's game data. The time the state was read is in it, so the states of a plan built from one
 * reading share their fights, and a new reading of the character shares none with the one before.
 * @param {AccountState} state
 * @returns {string}
 */
export const stageKey = (state) => stateKey(withoutTasks(state), [COMBAT]);

/**
 * The community buffs as `runSimulation` takes them, from the state instead of the live character.
 * @param {AccountState} state
 * @returns {{mooPass: boolean, comExp: number, comDrop: number}}
 */
export function stageCommunityBuffs(state) {
    const levelOf = (name) =>
        state.ambient?.communityBuffs?.find((buff) => buff.hrid === `/community_buff_types/${name}`)?.level || 0;
    return {
        mooPass: state.combat?.mooPass === true,
        comExp: levelOf('experience'),
        comDrop: levelOf('combat_drop_quantity'),
    };
}

/** The state with another charm in its combat kit, or none */
function withCharm(state, charm) {
    if (charm === undefined) return state;
    const kit = state.kits[COMBAT];
    const { [CHARM_SLOT]: _worn, ...equipment } = kit.equipment;
    if (charm) equipment[CHARM_SLOT] = charm;
    return { ...state, kits: { ...state.kits, [COMBAT]: { ...kit, equipment } } };
}

/**
 * Why a choice cannot be fought; null when it can.
 * @returns {StageStatus|null}
 */
function choiceFault(state, { zoneHrid, difficultyTier, charm }, gameData) {
    const zone = gameData.actionDetailMap?.[zoneHrid];
    if (!zone?.combatZoneInfo) return 'unknown_zone';
    if (!Number.isInteger(difficultyTier) || difficultyTier < 0 || difficultyTier > (zone.maxDifficulty || 0)) {
        return 'unknown_tier';
    }
    if (!charm) return null;
    const detail = gameData.itemDetailMap[charm.itemHrid]?.equipmentDetail;
    if (detail?.type !== CHARM_TYPE) return 'not_a_charm';
    const locked = (detail.levelRequirements || []).some(
        ({ skillHrid, level }) => (state.skills[skillHrid]?.level ?? 1) < level
    );
    return locked ? 'charm_level' : null;
}

/**
 * Whether the run came to a stop: no dungeon finished, or no fight won in its second half. A dead player comes back to
 * the same monsters, so a fighter that cannot bring down a boss stays on it for good, and the fights won before it would
 * read as a small rate. A slow fighter is not stuck: monsters keep their wounds, so it wins one now and then.
 */
function isStuck(result) {
    if (result.isDungeon) return !(result.dungeonsCompleted > 0);
    const chunks = result.timeChunks || [];
    const late = chunks.length ? chunks.slice(Math.floor(chunks.length / 2)) : [result];
    return !late.some((chunk) => chunk.encounters > 0);
}

/** A result cut down to what the rates are read from */
function keep(result) {
    return {
        hours: result.simulatedTime / HOUR_NS,
        xp: Object.fromEntries(
            Object.entries(result.experienceGained?.[PLAYER] || {})
                .filter(([, amount]) => amount > 0)
                .map(([name, amount]) => [`/skills/${name}`, amount])
        ),
        deaths: result.deaths?.[PLAYER] || 0,
        encounters: result.encounters,
        stuck: isStuck(result),
        warnings: result.warnings || [],
        priced: Object.fromEntries(PRICED_FIELDS.map((field) => [field, result[field]])),
    };
}

/**
 * The same fight in another charm, worked out from the fight there is; null when it has to be fought. A charm changes
 * which skills the experience goes to and no blow. `otherExperience` refuses a Wisdom Coffee, whose bonus comes and goes
 * during the run; here the coffee is in both fights and scales every kill alike, so it is not shown the drinks. That
 * holds as long as no charm adds to the bonus the coffee adds to, which none does.
 */
function inOtherCharm(known, wanted) {
    const addsToAll = ({ gameData, playerDTOs }) => {
        const detail = gameData.itemDetailMap[playerDTOs[0].equipment[CHARM_TYPE]?.hrid]?.equipmentDetail;
        return Boolean(detail?.combatStats?.combatExperience || detail?.combatEnhancementBonuses?.combatExperience);
    };
    if (addsToAll(known.params) || addsToAll(wanted)) return null;
    const dry = (params) => ({ ...params, playerDTOs: params.playerDTOs.map((dto) => ({ ...dto, drinks: [] })) });
    return otherExperience(dry(known.params), dry(wanted))?.(known.result) ?? null;
}

/**
 * Fight every choice with the state's fighter, solo, once a seed.
 *
 * Nothing of the live character is read but the game data, and nothing is written. Pass a `signal` and abort it when the
 * character changes: a run with one is not stopped by the player starting another simulation.
 *
 * @param {AccountState} state - Not changed
 * @param {StageChoice[]} choices
 * @param {Object} [options]
 * @param {number} [options.hours] - Simulated hours a seed, {@link MIN_HOURS} or more
 * @param {number[]} [options.seeds] - Whole numbers, no two alike. Keep them for a whole route: with the same seeds two
 *   zones, charms or levels meet the same monsters, and the difference between them is less of a matter of luck
 * @param {Object} [options.gameData] - From `buildGameDataPayload()`, never the raw client data
 * @param {AbortSignal} [options.signal]
 * @param {Function} [options.onProgress] - `{done, total}`, in fights
 * @param {Object} [deps] - `{runSimulation, concurrency}`
 * @returns {Promise<{status: 'done'|'stopped', key: string, characterId: number, fighter: string, warnings: string[],
 *   hours: number, seeds: number[], fights: Array<Object>}>} `fights` in the order asked, for {@link stageRates}; plain
 *   data. After a stop, those that finished are whole. `fighter`: the loadout fought with, or 'worn'. `warnings`: gear or
 *   abilities the state's levels do not allow, which the simulation uses all the same
 * @throws {Error} With `problem: 'fighter'` for a state without a combat kit, `'game_data'` before the game has loaded
 * @throws {RangeError} For too few hours, or seeds that are not distinct whole numbers
 */
export async function stageFights(state, choices, options = {}, deps = {}) {
    const { hours = MIN_HOURS, seeds = [1, 2], gameData = buildGameDataPayload(), signal = null, onProgress } = options;
    const simulate = deps.runSimulation ?? runSimulation;
    const lanes = deps.concurrency ?? getMaxWorkers;
    if (!(hours >= MIN_HOURS) || !Number.isFinite(hours)) {
        throw new RangeError(`[StageRates] ${hours} simulated hours; a rate takes ${MIN_HOURS} or more`);
    }
    if (!seeds.length || new Set(seeds).size < seeds.length || !seeds.every((s) => Number.isInteger(s) && s >= 0)) {
        throw new RangeError(`[StageRates] Seeds must be distinct whole numbers: ${seeds}`);
    }
    if (!gameData?.actionDetailMap) throw refused('No game data yet', 'game_data');
    const fighter = withoutTasks(state);
    const dto = playerDtoFromState(fighter, gameData);
    if (!dto) throw refused('The state has no combat kit', 'fighter');
    const communityBuffs = stageCommunityBuffs(state);

    const fights = choices.map((choice) => {
        const { zoneHrid, difficultyTier = 0, charm } = choice;
        const place = { zoneHrid, difficultyTier, charm };
        return { ...place, status: choiceFault(state, place, gameData), reason: null, runs: [] };
    });
    // The charms of one zone and tier share its fight
    const places = new Map();
    for (const fight of fights.filter((each) => each.status === null)) {
        const place = `${fight.zoneHrid}|${fight.difficultyTier}`;
        if (!places.has(place)) places.set(place, []);
        places.get(place).push(fight);
    }
    const tasks = [...places.values()].flatMap((group) => seeds.map((seed, index) => ({ group, seed, index })));
    const total = [...places.values()].reduce((sum, group) => sum + group.length * seeds.length, 0);

    let done = 0;
    let canceled = false;
    const isOver = () => canceled || signal?.aborted === true;

    await mapLanes(
        tasks,
        async ({ group, seed, index }) => {
            let known = null;
            for (const row of group) {
                if (isOver()) return;
                const params = {
                    gameData,
                    playerDTOs: [playerDtoFromState(withCharm(fighter, row.charm), gameData)],
                    zoneHrid: row.zoneHrid,
                    difficultyTier: row.difficultyTier,
                    hours,
                    communityBuffs,
                    seed,
                    taskDamageMode: TASK_DAMAGE_OFF,
                };
                try {
                    const result =
                        (known && inOtherCharm(known, params)) ??
                        (await simulate(params, null, { preempt: false, workers: 1, signal }));
                    row.runs[index] = keep(result);
                    known ??= { params, result };
                } catch (error) {
                    // A Stop elsewhere in the panel ends a run that has no signal of its own
                    canceled ||= /cancel/i.test(String(error?.message));
                    if (isOver()) return;
                    row.status = 'failed';
                    row.reason ??= String(error?.message || error);
                }
                done++;
                onProgress?.({ done, total });
            }
        },
        Math.max(1, lanes())
    );

    for (const row of fights) {
        if (row.status !== null) continue;
        // `every` skips a hole
        if (seeds.some((_seed, index) => !row.runs[index])) row.status = 'stopped';
        else row.status = row.runs.some((run) => run.stuck) ? 'cannot_clear' : 'ok';
    }
    return {
        status: fights.some((row) => row.status === 'stopped') ? 'stopped' : 'done',
        key: stageKey(state),
        characterId: state.characterId,
        fighter: state.combat.from,
        warnings: Object.values(simLevelWarnings(dto, gameData)).filter(Boolean),
        hours,
        seeds: [...seeds],
        fights,
    };
}

/**
 * One figure from what each seed made an hour.
 * @param {number[]} rates
 * @returns {Figure}
 */
function figure(rates) {
    return {
        perHour: rates.reduce((sum, rate) => sum + rate, 0) / rates.length,
        spread: rates.length > 1 ? Math.max(...rates) - Math.min(...rates) : null,
    };
}

/** Prices read off the live character's settings: a state of another one would be valued as this one */
function assertLiveCharacter(characterId) {
    const live = dataManager.getCurrentCharacterId();
    if (dataManager.getIsCharacterSwitching?.() || live == null || String(live) !== String(characterId)) {
        throw refused('The fights are not of the character being played', 'character');
    }
}

/**
 * What the runs of one fight come to in coins.
 * @param {Array<Object>} runs
 * @param {Object} gameData
 * @param {Map} priceCache
 * @returns {Object} See {@link stageRates}
 */
function coinsOf(runs, gameData, priceCache) {
    const revenues = runs.map((run) => calculateSimRevenue(run.priced, gameData, PLAYER, run.hours, { priceCache }));
    const named = (...fields) => [...new Set(revenues.flatMap((each) => fields.flatMap((field) => each[field])))];
    const unpriced = named('unpricedDrops', 'unpricedConsumables', 'unpricedKeys');
    const perHour = (itemHrid, field = 'countPerHour') =>
        figure(revenues.map((each) => each.dropEntries.find((d) => d.itemHrid === itemHrid)?.[field] || 0));
    const sold = [...new Set(revenues.flatMap((each) => each.dropEntries.map((drop) => drop.itemHrid)))];
    const net = figure(revenues.map((each) => each.netPerHour));
    return {
        known: unpriced.length === 0,
        ...(unpriced.length ? { perHour: null, spread: null } : net),
        unpriced,
        partial: named('partialDrops'),
        estimated: named('estimatedConsumables'),
        estimatedCosts: Object.fromEntries(
            named('estimatedConsumables').map((itemHrid) => [
                itemHrid,
                figure(revenues.map((each) => each.estimatedCosts[itemHrid] || 0)).perHour,
            ])
        ),
        coinDrops: perHour(COIN),
        sells: sold
            .filter((itemHrid) => itemHrid !== COIN)
            .map((itemHrid) => ({
                itemHrid,
                unitsPerHour: perHour(itemHrid).perHour,
                revenuePerHour: perHour(itemHrid, 'totalValue').perHour,
            })),
    };
}

/**
 * The rates of fights already fought, at the prices and settings of this moment. Synchronous: every row is priced from
 * one reading of the market.
 *
 * @param {Object} stage - What {@link stageFights} returned
 * @param {Object} [options]
 * @param {Object} [options.gameData]
 * @param {Map} [options.priceCache] - Prices held from an earlier call, for rows that are to be compared with it
 * @returns {Array<{zoneHrid: string, difficultyTier: number, charm: (Piece|null|undefined), status: StageStatus,
 *   reason: string|null, xp: Object<string, Figure>|null, totalXp: Figure|null, deaths: Figure|null,
 *   encounters: Figure|null, coins: Object|null, warnings: string[]}>} In the order asked. All but `ok` carry null
 *   figures; `cannot_clear` keeps its `deaths`. `xp` holds the skills trained, by hrid.
 *
 *   `coins` is `{known, perHour, spread, unpriced, partial, estimated, estimatedCosts, coinDrops, sells, valuedAt}`:
 *   what is dropped less food, drinks and keys, after sale tax. `perHour` is null when something in it has no price
 *   (`unpriced` names it). `partial`: chests with some content nothing prices, so the figure is a floor. `estimated`:
 *   food, drinks and keys priced by the game's own value; `estimatedCosts`: what each of them costs an hour. `sells`:
 *   units an hour, and what they bring in an hour after tax, for a market volume limit, which is not applied here.
 *   `valuedAt` is null but for an Iron Cow, whose `perHour` is what the drops are worth by that setting and not coins it
 *   gets: only `coinDrops` is
 * @throws {Error} With `problem: 'character'` for fights of another character
 */
export function stageRates(stage, { gameData = buildGameDataPayload(), priceCache = new Map() } = {}) {
    assertLiveCharacter(stage.characterId);
    const isIronCow = String(dataManager.getCurrentCharacterGameMode?.() || '').includes('ironcow');
    return stage.fights.map(({ runs, ...row }) => {
        const rates = { xp: null, totalXp: null, deaths: null, encounters: null, coins: null, warnings: [] };
        const over = (read) => figure(runs.map((run) => read(run) / run.hours));
        if (row.status === 'cannot_clear') rates.deaths = over((run) => run.deaths);
        if (row.status !== 'ok') return { ...row, ...rates };
        const skills = [...new Set(runs.flatMap((run) => Object.keys(run.xp)))];
        return {
            ...row,
            xp: Object.fromEntries(skills.map((hrid) => [hrid, over((run) => run.xp[hrid] || 0)])),
            totalXp: over((run) => Object.values(run.xp).reduce((sum, amount) => sum + amount, 0)),
            deaths: over((run) => run.deaths),
            encounters: over((run) => run.encounters),
            coins: {
                ...coinsOf(runs, gameData, priceCache),
                valuedAt: isIronCow ? getIronCowValuationMode() : null,
            },
            warnings: [...new Set(runs.flatMap((run) => run.warnings))],
        };
    });
}
