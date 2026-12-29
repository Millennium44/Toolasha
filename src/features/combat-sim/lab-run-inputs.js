/**
 * What the Lab Sim's Run tab reads before it forecasts: the character's own labyrinth setup, the game's settings, and
 * the Next button's. Nothing here writes anything, and nothing it could not read is filled in: it is refused or said.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import { labyrinthClearRate, loadoutSnapshot } from '../../utils/bundle-bridge.js';
import bundledLabyrinthClearRate from '../combat/labyrinth-clear-rate.js';
import bundledLoadoutSnapshot from '../combat/loadout-snapshot.js';
import engine from '../combat/labyrinth-run-engine.js';
import {
    fillEmptySlotsFromWorn,
    hasExitPurityRunes,
    hasExplorerPatch,
    labyrinthFloorLevelBand,
} from '../combat/labyrinth-formulas.js';
import { resolveBeltHrid } from '../../utils/talisman-belt-aliases.js';
import { resolveLoadoutTalismans, talismanIdsAfterLoadout, toSimTalismans } from '../../utils/talisman-bonuses.js';
import { readScopedChecked } from '../../utils/character-key.js';
import { stableStringify } from '../../utils/stable-stringify.js';
import { yieldToEventLoop } from '../../utils/background-work.js';
import { buildGameDataPayload, buildPlayerDTO, getCommunityBuffs, getLabyrinthMonsters } from './combat-sim-adapter.js';
import { runLabyrinthSimulation } from './combat-sim-runner.js';
import { computeSkillingClearRatesFromEditor } from './upgrade-advisor.js';
import { TASK_DAMAGE_OFF } from './engine/task-damage-mode.js';

/** The rules the floor model and the walkers were measured under; under any others the forecast does not compare */
export const MEASURED_ERA = 'constellation';

export const LAB_SKILLS = Object.freeze(
    [
        'milking',
        'foraging',
        'woodcutting',
        'cheesesmithing',
        'crafting',
        'tailoring',
        'cooking',
        'brewing',
        'alchemy',
        'enhancing',
    ].map((id) => `/skills/${id}`)
);

export const CRATE_TIERS = Object.freeze(['none', 'basic', 'advanced', 'expert']);

/** Win-rate precision of one fight probe, and the caps a probe stops at */
const PROBE_PRECISION = { targetHalfWidth: 0.02, minTrials: 100, maxTrials: 2000 };
const PROBE_HOURS = 24;
/** A failed skilling room takes the whole room clock */
const ROOM_SECONDS = 120;
const BEACON_REACH = { basic: 5, advanced: 9, expert: 13 };
const MEASURED_LEVEL_MIN = 20;

const clearRateOf = () => labyrinthClearRate() || bundledLabyrinthClearRate;
const snapshotStore = () => loadoutSnapshot() || bundledLoadoutSnapshot;

const pascal = (hrid) =>
    hrid
        .slice(hrid.lastIndexOf('/') + 1)
        .split('_')
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join('');

/** A setting holding a number; a key that is not there, or is not a number, is unread */
const settingNumber = (setting, key) => {
    const value = setting?.[key];
    if (value === undefined || value === null || value === '' || !Number.isFinite(Number(value))) return null;
    return Number(value);
};

const tierOf = (hrid) => /\/(basic|advanced|expert)_/.exec(hrid || '')?.[1] ?? null;

export const crateHridsOf = (tier) =>
    tier === 'none'
        ? { tea: '', coffee: '', food: '' }
        : {
              tea: `/items/${tier}_tea_crate`,
              coffee: `/items/${tier}_coffee_crate`,
              food: `/items/${tier}_food_crate`,
          };

export const crateList = (crates) => [crates.tea, crates.coffee, crates.food].filter(Boolean);

/** What one item costs to buy, null when unknown (never 0) */
function unitPrice(hrid) {
    return engine.estimateRestockCost(1, [hrid], marketAPI)?.total ?? null;
}

/** The crates of one entry together: 0 with none, null when any has no price */
export function crateCost(crates) {
    let total = 0;
    for (const hrid of crateList(crates)) {
        const price = unitPrice(hrid);
        if (price === null) return null;
        total += price;
    }
    return total;
}

/**
 * The run ledger's records, read without writing. A read that failed is not the same as no runs.
 * @returns {Promise<{status: 'ok'|'off'|'failed', runs: Object[]}>}
 */
export async function readRunLedger() {
    if (!config.getSetting('labyrinthRunLedger')) return { status: 'off', runs: [] };
    try {
        const read = await readScopedChecked('labyrinthRunLedger', 'labyrinth');
        if (!read.ok) return { status: 'failed', runs: [] };
        return { status: 'ok', runs: Array.isArray(read.value) ? read.value : [] };
    } catch (error) {
        console.error('[LabRunForecast] Reading the run ledger failed:', error);
        return { status: 'failed', runs: [] };
    }
}

/** The rooms counted by floor, when the run ledger keeps them; null otherwise */
export async function readRoomTally() {
    try {
        const read = await readScopedChecked('labyrinthRoomTally', 'labyrinth', { migrate: 'discard' });
        return read.ok && read.value && typeof read.value === 'object' ? read.value : null;
    } catch (error) {
        console.error('[LabRunForecast] Reading the room tally failed:', error);
        return null;
    }
}

/**
 * Game settings that change how the automation plays. Max Attempts is played (a room that takes more cuts the run); the
 * others are not modeled. `blocks` are the ones above zero that leave changed setups incomparable.
 */
function automationSettings(setting, info) {
    const notes = [];
    const blocks = [];
    const max = setting.labyrinthMaxAttemptsPerRoom;
    const maxAttempts = Math.max(0, Math.floor(Number(max) || 0));
    if (max === undefined) notes.push('Your Max Attempts per Room was not read.');
    else if (maxAttempts > 0) {
        blocks.push(
            `Max Attempts per Room is ${maxAttempts}: what the game does after the last try is not known, so a run stops there and depth, tokens, supplies and hours read low.`
        );
    }
    const shroud = setting.labyrinthShroudAutoUse;
    if (shroud === undefined) notes.push('Your automatic shroud use was not read.');
    else if (shroud !== 'never') {
        blocks.push(
            'Your automation may use shrouds by itself, and the forecast only uses them for Next: shrouds used read low, and depth and hours can be off either way.'
        );
    }
    const fullFloor = setting.labyrinthFullAutoFloor;
    if (fullFloor === undefined) notes.push('Your full automation floor was not read.');
    else if (Number(fullFloor) > 0) {
        const level = Number(info?.labyrinthFullAutoLevel) >= 0 ? `, upgrade level ${info.labyrinthFullAutoLevel}` : '';
        blocks.push(
            `Your full automation floor (${fullFloor}${level}) is not part of the forecast, and which way that puts the figures off is not known.`
        );
    }
    if (setting.labyrinthManualPathIgnoreSkip) {
        notes.push('A path you draw ignoring skip levels is not part of the forecast.');
    }
    return { notes, blocks, maxAttempts };
}

/** The torch, shroud and beacon the next entry would take, or why that is not known */
function readSupplies(data, clientData) {
    const hrids = engine.resolveSupplyHrids?.(clientData?.itemDetailMap) || engine.SUPPLY_HRIDS;
    const bag = engine.readSupplyCounts(dataManager.getInventory?.(), hrids);
    if (!bag.known) return { refusal: 'Your inventory could not be read, so your supplies are not known.' };
    const counts = engine.entrySupplyCounts(bag, { setting: data.characterSetting, info: data.characterInfo }, hrids);
    if (counts.allTiers.length) {
        return { refusal: `Which ${counts.allTiers.join(' and ')} you take in is not known. Pick it at the entrance.` };
    }
    const caps = {};
    for (const kind of ['torch', 'shroud', 'beacon']) {
        const stated = data.characterInfo?.[`labyrinth${pascal(kind)}Cap`];
        if (!(Number(stated) > 0)) return { refusal: `Your ${kind} carry cap was not read.` };
        caps[kind] = Number(stated);
    }
    if (!counts.torch) return { refusal: 'You have no torches picked to take in, so a run could not start.' };

    const torchItem = counts.picked.torch;
    if (!clientData?.itemDetailMap?.[torchItem]) return { refusal: 'Your torch is not in the game data.' };
    const shroudTier = counts.picked.shroud ? tierOf(counts.picked.shroud) : null;
    const beaconTier = counts.picked.beacon ? tierOf(counts.picked.beacon) : null;
    return {
        supplies: { torch: counts.torch, shroud: counts.shroud, beacon: counts.beacon },
        caps,
        picked: counts.picked,
        torchPreserve: engine.preserveChance(torchItem, clientData.itemDetailMap),
        // With none carried the tier is never used
        shroudTier: shroudTier ?? 'expert',
        beaconReach: BEACON_REACH[beaconTier] ?? 13,
        prices: {
            torch: unitPrice(torchItem),
            shroud: counts.picked.shroud ? unitPrice(counts.picked.shroud) : null,
            beacon: counts.picked.beacon ? unitPrice(counts.picked.beacon) : null,
        },
    };
}

/**
 * Whether what a loadout's simulation runs on has all arrived (the clear-rate module's own rule). Early in a session a
 * build can be short of pieces that do not stop it building, and a 0% off it means nothing.
 */
const inputsComplete = (loadoutId) => clearRateOf()._simInputsComplete?.(loadoutId) ?? true;

/** The skilling gear and talismans a skill's assigned loadout puts on over what is worn */
function skillingSetup(dto, setting, gameData, nameOf) {
    const store = snapshotStore();
    const equipment = {};
    const talismans = {};
    const worn = [];
    const lost = [];
    const complete = {};
    for (const skillHrid of LAB_SKILLS) {
        const id = Number(setting[`labyrinthLoadout${pascal(skillHrid)}`]) || 0;
        complete[skillHrid] = inputsComplete(id);
        if (!id) {
            worn.push(nameOf(skillHrid));
            continue;
        }
        if (!store.snapshotsReady) return { refusal: 'Your saved loadouts are still loading. Try again in a moment.' };
        const snapshot = store.snapshots?.[id];
        if (!snapshot) {
            lost.push(nameOf(skillHrid));
            continue;
        }
        const slots = {};
        for (const equip of store.resolveEquipment(snapshot)) {
            const hrid = resolveBeltHrid(equip.itemHrid, gameData.itemDetailMap || {});
            const type = gameData.itemDetailMap?.[hrid]?.equipmentDetail?.type;
            if (type) slots[type] = { hrid, enhancementLevel: equip.enhancementLevel };
        }
        equipment[skillHrid] = fillEmptySlotsFromWorn(slots, dto.equipment, skillHrid.replace('/skills/', ''));
        talismans[skillHrid] = toSimTalismans(
            resolveLoadoutTalismans(
                talismanIdsAfterLoadout(snapshot.talismanIdMap, dataManager.getSlottedTalismans?.()),
                dataManager.getCharacterTalismans?.()
            )
        );
    }
    if (Object.keys(talismans).length) dto.skillTalismans = talismans;
    return { equipment, worn, lost, complete };
}

/**
 * The room level the automation enters each subject to, under a crate set. A subject with no skip setting is left out,
 * so the forecast says it does not know instead of guessing.
 * @returns {Object<string, number>|null} Null when the combat level behind them is unknown
 */
export function skipLevelsUnder(crates, monsters, setting, gameData) {
    const real = clearRateOf();
    const buffs = (hrid) => gameData.labyrinthCrateDetailMap?.[hrid] || [];
    // The clear-rate module's own level rules, reading these crates instead of the ones in force
    const view = Object.create(real, {
        getTeaCrateBuffs: { value: () => buffs(crates.tea) },
        getCrateBuffs: { value: () => buffs(crates.tea) },
        getCombatCrateBuffs: { value: () => [...buffs(crates.coffee), ...buffs(crates.food)] },
    });
    const out = {};
    for (const hrid of monsters) {
        if (settingNumber(setting, `labyrinthSkip${pascal(hrid)}`) === null) continue;
        if (!(view.getPlayerEffectiveCombatLevel() > 0)) return null;
        out[hrid] = view.getCombatSkipRoomLevel(hrid);
    }
    for (const hrid of LAB_SKILLS) {
        if (settingNumber(setting, `labyrinthSkip${pascal(hrid)}`) === null) continue;
        out[hrid] = view.getTargetRoomLevel(hrid);
    }
    return out;
}

/** A stored choice, or the first of its values when it is none of them */
const oneOf = (value, values) => (values.includes(value) ? value : values[0]);

/** The Next button's settings, the player's own, and the ledger's records it reads */
function nextSettings(info, ledger) {
    const runs = ledger.status === 'ok' ? ledger.runs : null;
    const usual = {};
    for (let floor = 1; floor <= engine.floorModelFacts.deepestTrustedFloor; floor++) {
        const found = runs ? engine.usualBeacons(runs, floor) : null;
        if (found) usual[floor] = found.value;
    }
    const max = Math.floor(Number(config.getSettingValue('labyrinthSkipBeaconsMax', 2)));
    const skipping =
        !!config.getSetting('labyrinthPathStepper') && config.getSettingValue('labyrinthSkipBeacons', false) === true;
    return {
        pathPct: Number(config.getSettingValue('labyrinthPathClearThreshold', 70)),
        unknownMode: config.getSettingValue('labyrinthPathUnknownMode', 'shroud'),
        pathTieBreak: oneOf(config.getSettingValue('labyrinthPathTieBreak', 'time'), ['time', 'reveals']),
        pathChests: oneOf(config.getSettingValue('labyrinthPathChests', 'all'), ['all', 'near', 'none']),
        pathOrder: oneOf(config.getSettingValue('labyrinthPathOrder', 'exit'), ['exit', 'chests']),
        beaconCount: Number(config.getSettingValue('labyrinthBeaconCount', 0)) || 0,
        usualBeacons: usual,
        beaconPlanFor: Number(config.getSettingValue('labyrinthBeaconPlanFor', 0)) || 0,
        beaconOptions: {
            priority: config.getSettingValue('labyrinthBeaconPriority', 'rooms') === 'holes' ? 'holes' : 'rooms',
            routes: Math.floor(Number(config.getSettingValue('labyrinthBeaconRoutes', '2'))) || 2,
            nearExit: !!config.getSetting('labyrinthBeaconNearExit'),
        },
        beaconPathFirst: !!config.getSetting('labyrinthBeaconPathFirst'),
        skipBeacons: skipping ? { max: Number.isFinite(max) ? Math.min(10, Math.max(0, max)) : 2, runs } : null,
        // A character without the figure has the game's three, as the Next button takes it
        pathCap: Math.max(1, Math.floor(Number(info?.labyrinthPathCap) || 3)),
    };
}

/** The gear each monster's room is fought in, as the game puts it on */
function fightSetup(monsters, nameOf) {
    const clearRate = clearRateOf();
    const store = snapshotStore();
    const dtos = {};
    const worn = [];
    const lost = [];
    const missing = [];
    const complete = {};
    for (const hrid of monsters) {
        const id = clearRate.getLabyrinthLoadoutId(hrid);
        const dto = clearRate.buildLabyrinthPlayerDTO(id);
        if (dto) {
            dtos[hrid] = structuredClone(dto);
            complete[hrid] = inputsComplete(id);
            if (!id) worn.push(nameOf(hrid));
            else if (!store.snapshots?.[id]) lost.push(nameOf(hrid));
        } else missing.push(nameOf(hrid));
    }
    return { dtos, worn, lost, missing, complete };
}

/** How many of an item are in the bag */
const owned = (hrid) =>
    (dataManager.getInventory?.() || []).reduce(
        (sum, item) =>
            item?.itemHrid === hrid && item.itemLocationHrid === '/item_locations/inventory'
                ? sum + (Number(item.count) || 0)
                : sum,
        0
    );

/**
 * Every crate tier as Compare would play it, read now so that a row and the base are of one moment: its skip levels, its
 * price and which of its crates are not in the bag.
 */
function crateTiers(monsters, setting, gameData) {
    const known = gameData.labyrinthCrateDetailMap || {};
    return CRATE_TIERS.map((tier) => {
        const crates = crateHridsOf(tier);
        const list = crateList(crates);
        if (list.some((hrid) => !known[hrid])) return null;
        return {
            tier,
            crates,
            skipLevels: skipLevelsUnder(crates, monsters, setting, gameData),
            cost: crateCost(crates),
            notOwned: list.filter((hrid) => !(owned(hrid) > 0)),
        };
    }).filter(Boolean);
}

/**
 * Read everything a forecast runs on, once, so a change mid-run cannot mix two setups.
 * @returns {Promise<{ok: false, refusal: string}|{ok: true, inputs: Object}>}
 */
export async function readForecastInputs() {
    const data = dataManager.characterData;
    const clientData = dataManager.getInitClientData?.();
    const gameData = buildGameDataPayload();
    if (!data || !clientData || !gameData) return { ok: false, refusal: 'Your character or game data is not loaded.' };
    const setting = data.characterSetting;
    if (!setting || !data.characterInfo) {
        return { ok: false, refusal: 'Your labyrinth settings were not read. Reload the page and try again.' };
    }

    const supplies = readSupplies(data, clientData);
    if (supplies.refusal) return { ok: false, refusal: supplies.refusal };

    const monsters = getLabyrinthMonsters().map((monster) => monster.hrid);
    if (!monsters.length) return { ok: false, refusal: 'The game data names no labyrinth monsters.' };
    const names = Object.fromEntries(getLabyrinthMonsters().map((monster) => [monster.hrid, monster.name]));
    for (const hrid of LAB_SKILLS) names[hrid] = pascal(hrid);
    const nameOf = (hrid) => names[hrid] || pascal(hrid);

    const fights = fightSetup(monsters, nameOf);
    if (fights.missing.length === monsters.length) {
        return { ok: false, refusal: 'No room could be set up: your saved loadouts are still loading.' };
    }
    const skillDto = buildPlayerDTO();
    if (!skillDto) return { ok: false, refusal: 'Your character could not be read.' };
    const skilling = skillingSetup(skillDto, setting, gameData, nameOf);
    if (skilling.refusal) return { ok: false, refusal: skilling.refusal };

    // A picked crate that is not in the bag cannot be taken in: the run is played without it
    const picked = engine.labyrinthPickedCrates(data);
    const crates = { ...picked };
    const notOwned = [];
    for (const slot of ['tea', 'coffee', 'food']) {
        if (!crates[slot] || owned(crates[slot]) > 0) continue;
        notOwned.push(clientData.itemDetailMap?.[crates[slot]]?.name || pascal(crates[slot]));
        crates[slot] = '';
    }
    const automation = automationSettings(setting, data.characterInfo);
    const skipLevels = skipLevelsUnder(crates, monsters, setting, gameData);
    if (!skipLevels) return { ok: false, refusal: 'Your combat level was not read, so your skip levels are unknown.' };

    const ledger = await readRunLedger();
    const tally = await readRoomTally();
    const clearRate = clearRateOf();
    return {
        ok: true,
        inputs: {
            ownerId: dataManager.getCurrentCharacterId(),
            clientData,
            gameData,
            setting,
            info: data.characterInfo,
            ...supplies,
            monsters,
            skills: [...LAB_SKILLS],
            nameOf,
            fightDtos: fights.dtos,
            fightComplete: fights.complete,
            skillComplete: skilling.complete,
            wornRooms: [...fights.worn, ...skilling.worn],
            lostRooms: [...fights.lost, ...skilling.lost],
            missingRooms: fights.missing,
            skillDto,
            skillEquipment: skilling.equipment,
            crates,
            notOwned,
            crateCost: crateCost(crates),
            crateTiers: crateTiers(monsters, setting, gameData),
            skipLevels,
            rushFloor: settingNumber(setting, 'labyrinthRushForExitFloor'),
            unmodeled: automation.notes,
            compareBlocks: automation.blocks,
            maxAttempts: automation.maxAttempts,
            next: nextSettings(data.characterInfo, ledger),
            communityBuffs: getCommunityBuffs(),
            combatBuffs: clearRate.getLabyrinthCombatBuffs(),
            rewardRules: {
                explorerPatch: hasExplorerPatch(clientData),
                purityRunes: hasExitPurityRunes(clientData),
            },
            rules: engine.labyrinthRulesNow(clientData),
            ledger,
            tally,
        },
    };
}

/** The setup `simulateRuns` takes, for the crate price and supplies given */
export function runSetup(inputs, { cost = inputs.crateCost, supplies = inputs.supplies } = {}) {
    return {
        monsters: inputs.monsters,
        skills: inputs.skills,
        supplies,
        torchPreserve: inputs.torchPreserve,
        shroudTier: inputs.shroudTier,
        beaconReach: inputs.beaconReach,
        rewardRules: inputs.rewardRules,
        prices: { ...inputs.prices, crates: cost },
    };
}

/**
 * The walkers' settings for one row.
 * @param {Object} inputs
 * @param {{walk: string, rushFloor: number, pathPct: number, hoursLimit: number|null}} chosen - The tab's own fields
 * @param {Object<string, number>} [skipLevels]
 */
export function runSettings(inputs, chosen, skipLevels = inputs.skipLevels) {
    return {
        ...inputs.next,
        walk: chosen.walk,
        rushFloor: chosen.rushFloor,
        pathPct: chosen.pathPct,
        hoursLimit: chosen.hoursLimit,
        maxAttempts: inputs.maxAttempts,
        skipLevels,
    };
}

export const tableRange = () => ({
    minLevel: MEASURED_LEVEL_MIN,
    maxLevel: labyrinthFloorLevelBand(engine.floorModelFacts.deepestTrustedFloor).maxLevel,
});

/** The crates a fight feels: coffee and food. Tea crates are for skilling. */
const fightCrates = (crates) => [crates.coffee, crates.food].filter(Boolean);

/** What a fight table depends on; two setups with the same key give the same chances */
export const fightKey = (inputs, crates, focus) =>
    stableStringify({
        dtos: inputs.fightDtos,
        crates: fightCrates(crates).map((hrid) => inputs.gameData.labyrinthCrateDetailMap?.[hrid] ?? hrid),
        community: inputs.communityBuffs,
        buffs: inputs.combatBuffs,
        focus,
        data: inputs.clientData.versionTimestamp ?? null,
    });

export const skillKey = (inputs, crates) =>
    stableStringify({
        dto: inputs.skillDto,
        equipment: inputs.skillEquipment,
        tea: crates.tea,
        data: inputs.clientData.versionTimestamp ?? null,
    });

/** One seed for a room, so two setups' simulations of it draw the same luck and differ by the setups alone */
function probeSeed(monsterHrid, roomLevel) {
    let hash = 2166136261;
    for (const char of `${monsterHrid}@${roomLevel}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    return hash >>> 0;
}

/**
 * One fight probe: the chance of one room attempt and the seconds it takes. A room that cannot be simulated is
 * `failed`, never 0%.
 */
export function fightProbe(inputs, crates, { onCancelled }) {
    return async (monsterHrid, roomLevel) => {
        const dto = inputs.fightDtos[monsterHrid];
        if (!dto) return { failed: true };
        let result;
        try {
            result = await runLabyrinthSimulation({
                gameData: inputs.gameData,
                playerDTOs: [dto],
                zoneHrid: '/actions/combat/fly',
                monsterHrid,
                roomLevel,
                crates: fightCrates(crates),
                seed: probeSeed(monsterHrid, roomLevel),
                hours: PROBE_HOURS,
                precision: PROBE_PRECISION,
                communityBuffs: inputs.communityBuffs,
                labyrinthCombatBuffs: inputs.combatBuffs,
                fullAbilities: true,
                taskDamageMode: TASK_DAMAGE_OFF,
            });
        } catch (error) {
            // A Stop elsewhere cancels every sim in flight: a stopped forecast, not a room that fails
            if (error?.message === 'Cancelled') onCancelled();
            throw error;
        }
        const attempts = result?.labyAttemptCount || 0;
        if (!attempts) return { failed: true };
        // A 0% off a build that was short of pieces is not a measurement
        if (!(result.encounters > 0) && inputs.fightComplete?.[monsterHrid] === false) return { failed: true };
        return { chance: (result.encounters || 0) / attempts, seconds: result.simulatedTime / 1e9 / attempts };
    };
}

/** One skilling probe. A level is worked out for all ten skills at once, so each is kept. */
export function skillProbe(inputs, crates) {
    const known = new Map();
    return async (skillHrid, roomLevel) => {
        if (!known.has(roomLevel)) {
            await yieldToEventLoop();
            const rows = computeSkillingClearRatesFromEditor(
                roomLevel,
                inputs.skillDto,
                crates.tea ? [crates.tea] : [],
                inputs.gameData,
                inputs.skillEquipment
            );
            known.set(roomLevel, new Map(rows.map((row) => [row.skillHrid, row])));
        }
        const row = known.get(roomLevel).get(skillHrid);
        if (!row) return { failed: true };
        const chance = row.clearChance;
        if (!(chance > 0) && inputs.skillComplete?.[skillHrid] === false) return { failed: true };
        // One try takes the room's clock when it fails; `expectedSeconds` is the time per clear
        return { chance, seconds: chance > 0 ? row.expectedSeconds * chance : ROOM_SECONDS };
    };
}
