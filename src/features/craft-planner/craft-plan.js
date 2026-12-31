/**
 * The Craft Planner's plan engine: targets and one shared bag in, a plan out. No prices, no UI, no storage.
 *
 * Targets are taken in priority order: each draws what it needs from the bag before the next one looks. Everything
 * read from the game comes through {@link readCraftPlanState}; {@link buildCraftPlan} only does arithmetic on it.
 *
 * Counts are the guaranteed ones: Artisan is rounded up craft by craft, and Gourmet and Processing extras are never
 * counted on. Only +0 copies in the bag count, as in the other material lists. Endless queued rows are counted
 * neither way (they have no end) and are named in the plan instead.
 *
 * An item the player buys (`buys`) is planned as if nothing made or gathered it: its short units go to `buy`, and what
 * only its own craft would have needed is never asked for.
 */

import dataManager from '../../core/data-manager.js';
import { resolveActionContext, resolveLoadoutContext, withSharedActionContexts } from '../../utils/action-context.js';
import { expandCrafts } from '../../utils/acquisition-route.js';
import { artisanBonusFor } from '../../utils/artisan-bonus.js';
import { ARTISAN_MATERIAL_MODE, artisanInputTotal } from '../../utils/artisan-material-mode.js';
import { compareActionQueueOrder, runningAction } from '../../utils/combat-actions.js';
import { actionStartEligibility } from '../../utils/craft-start-eligibility.js';
import { zonesDroppingItem } from '../../utils/drop-sources.js';
import { getActionEfficiencyContext } from '../../utils/efficiency.js';
import { isBetterGatheringSource } from '../../utils/gathering-source.js';
import { expectedProcessedItemsWithAbundance, processingConversions } from '../../utils/gathering-processing.js';
import { reservedElsewhere } from '../../utils/inventory-reservations.js';
import { parseItemHash } from '../../utils/item-hash.js';
import {
    calculateQueuedMaterialsForAction,
    unclaimedBoughtCount,
    unlimitedRowInputs,
} from '../../utils/material-calculator.js';
import { findProducingAction } from '../../utils/production-index.js';
import { GATHERING_TYPES } from '../../utils/profit-constants.js';
import { getCommunityProductionEfficiency } from '../../utils/community-buffs.js';
import { calculateActionsPerHour } from '../../utils/profit-helpers.js';
import { isTesterShopEntry } from '../../utils/shop-index.js';
import {
    convertingItems,
    guildTokenHrid,
    payWith,
    readShrineState,
    resolveShrine,
    shrineCosts,
    TOKEN_PICK,
} from './craft-planner-shrine.js';
import { ownedCopies, unenhancedHeld } from './craft-targets-store.js';

const COIN = '/items/coin';
/** Marks an item target's own root, which must be newly made rather than taken from the bag */
const MORE = '@';

const staticCache = new WeakMap();

/**
 * Lookups that only change with the game data: where each item is gathered, where else it comes from, and what
 * Processing turns it into.
 * @param {Object} gameData - init_client_data
 * @returns {{spots: Map, sources: Map, places: Map, processing: Map}}
 */
function staticLookups(gameData) {
    let lookups = staticCache.get(gameData);
    if (lookups) return lookups;

    const spots = new Map();
    const sources = new Map();
    const addSource = (itemHrid, source) => {
        if (!itemHrid) return;
        const list = sources.get(itemHrid) || sources.set(itemHrid, []).get(itemHrid);
        const key = JSON.stringify(source);
        if (!list.some((other) => JSON.stringify(other) === key)) list.push(source);
    };

    for (const [key, entry] of Object.entries(gameData.shopItemDetailMap || {})) {
        if (isTesterShopEntry(entry, key)) continue;
        const costs = entry.costs || [];
        const coinsOnly = costs.every((cost) => cost.itemHrid === COIN);
        addSource(entry.itemHrid, { type: coinsOnly ? 'coinShop' : 'tokenShop', costs });
    }
    for (const [type, map] of [
        ['taskShop', gameData.taskShopItemDetailMap],
        ['labyrinthShop', gameData.labyrinthShopItemDetailMap],
    ]) {
        for (const entry of Object.values(map || {})) addSource(entry.itemHrid, { type, costs: [entry.cost] });
    }
    for (const [chestHrid, drops] of Object.entries(gameData.openableLootDropMap || {})) {
        for (const drop of drops || []) {
            if (drop.itemHrid !== chestHrid) addSource(drop.itemHrid, { type: 'chest', itemHrid: chestHrid });
        }
    }
    for (const [actionHrid, action] of Object.entries(gameData.actionDetailMap || {})) {
        if (GATHERING_TYPES.includes(action.type)) {
            for (const drop of action.dropTable || []) {
                const list = spots.get(drop.itemHrid) || spots.set(drop.itemHrid, []).get(drop.itemHrid);
                list.push({ actionHrid, action });
            }
        }
        // Essences and rare finds: bonus rolls of skilling actions
        for (const drop of [...(action.essenceDropTable || []), ...(action.rareDropTable || [])]) {
            addSource(drop.itemHrid, { type: 'bonusDrop', actionType: action.type });
        }
    }

    // These two skills' essences are in no action's drop table: the game rolls them on alchemy and enhancing itself
    for (const skill of ['alchemy', 'enhancing']) {
        addSource(`/items/${skill}_essence`, { type: 'bonusDrop', actionType: `/action_types/${skill}` });
    }

    addSource(guildTokenHrid(gameData), { type: 'guildTrial' });

    lookups = { spots, sources, places: new Map(), processing: processingConversions(gameData.actionDetailMap) };
    staticCache.set(gameData, lookups);
    return lookups;
}

/**
 * Where an item that is neither crafted nor gathered comes from.
 * @param {Object} gameData
 * @param {string} itemHrid
 * @returns {Array<Object>} Empty when the game data names no source
 */
function sourcesOf(gameData, itemHrid) {
    const { sources, places: known } = staticLookups(gameData);
    const cached = known.get(itemHrid);
    if (cached) return cached;
    const zones = zonesDroppingItem(itemHrid, gameData);
    const places = [...new Set(zones.map((zone) => zone.zoneHrid))].map((zoneHrid) => ({
        type: gameData.actionDetailMap[zoneHrid]?.combatZoneInfo?.isDungeon ? 'dungeon' : 'combat',
        actionHrid: zoneHrid,
    }));
    const all = [...(sources.get(itemHrid) || []), ...places];
    known.set(itemHrid, all);
    return all;
}

/**
 * Units of one drop-table item a gathering action yields, from the player's own setup. The same arithmetic as the
 * drop lines of `calculateGatheringProfit` (features/actions/gathering-profit.js), without its prices.
 * @param {Object} gameData
 * @param {Object} action - Gathering action
 * @param {string} itemHrid
 * @param {Object} efficiency - From `getActionEfficiencyContext`
 * @param {number} repeats - Gather rolls the figures are for
 * @returns {{gathered: number, processed: number, ratio: number, processedItemHrid: string|null}} `gathered` before
 *   Processing takes its share: `processed` outputs, `ratio` raw units each
 */
function yieldOf(gameData, action, itemHrid, efficiency, repeats) {
    const { totalGathering = 0, abundance = 0, processingBonus = 0 } = efficiency;
    const conversion = staticLookups(gameData).processing.get(itemHrid);
    let gathered = 0;
    let processed = 0;
    for (const drop of action.dropTable || []) {
        if (drop.itemHrid !== itemHrid) continue;
        const average = ((drop.minCount + drop.maxCount) / 2) * (1 + totalGathering) * (1 + 2 * abundance);
        gathered += repeats * drop.dropRate * average;
        if (conversion && processingBonus > 0) {
            const { conversionRatio } = conversion;
            processed +=
                processingBonus *
                expectedProcessedItemsWithAbundance(drop, conversionRatio, totalGathering, repeats, abundance);
        }
    }
    return {
        gathered,
        processed,
        ratio: conversion?.conversionRatio || 0,
        processedItemHrid: processed > 0 ? conversion.outputItemHrid : null,
    };
}

/**
 * The Artisan reduction for an action type with some gear and drinks, at its least saving outcome: a rounded-up craft
 * must not count on an Invigoration proc.
 * @returns {number|null} Null when it cannot be read
 */
function artisanFor(gameData, actionType, context) {
    try {
        const { equipment, drinks } = context || resolveActionContext(actionType);
        const { itemDetailMap } = gameData;
        const bonus = artisanBonusFor({ equipment, drinks, itemDetailMap, actionType, outcome: 'normal' });
        return Number.isFinite(bonus) ? bonus : null;
    } catch {
        return null;
    }
}

/** A gathering or combat row with no count: nothing queued after it gets a turn */
const neverEnds = (action, row) =>
    !row.hasMaxCount &&
    !row.isDone &&
    (GATHERING_TYPES.includes(action.type) || action.type === '/action_types/combat');

/** What the player is told while an action blocks the queue; '' with none */
const blockerLine = (gameData, actionHrid) =>
    actionHrid
        ? `${gameData?.actionDetailMap?.[actionHrid]?.name || 'An action'} never ends, so what you add waits behind it.`
        : '';

/** {@link blockerLine} for the queue as it is now */
export function queueBlockerLine() {
    const gameData = dataManager.getInitClientData();
    const row = [...(dataManager.getCurrentActions() || [])].sort(compareActionQueueOrder).find((queued) => {
        const action = gameData?.actionDetailMap?.[queued?.actionHrid];
        return action && neverEnds(action, queued);
    });
    return blockerLine(gameData, row?.actionHrid);
}

/**
 * Run the counted rows of the queue against the bag, in the order the game will: a craft whose materials are not
 * there when its turn comes is dropped and uses nothing, and an upgrade craft needs its item when it is queued. An
 * endless gathering or combat row never ends, so nothing behind it brings or uses anything.
 * @param {Object} gameData
 * @param {Array<Object>} actions - The queue
 * @param {Map<string, number>} held - +0 items in the bag
 * @returns {{coming: Map<string, number>, crafts: Map<Object, number>, behind: Array<string>,
 *   blocker: ?string}} What the rows will
 *   add, how many of each craft row's actions will run, and the counted rows that never get a turn, and the endless row
 *   they wait behind
 */
function runQueue(gameData, actions, held) {
    const stock = new Map(held);
    const coming = new Map();
    const crafts = new Map();
    const move = (map, itemHrid, units) => map.set(itemHrid, (map.get(itemHrid) || 0) + units);
    const behind = [];
    let blocker = null;
    const add = (itemHrid, units) => {
        move(stock, itemHrid, units);
        move(coming, itemHrid, units);
    };
    const running = runningAction(actions);

    for (const queued of [...actions].sort(compareActionQueueOrder)) {
        const action = gameData.actionDetailMap[queued?.actionHrid];
        const left = queued?.hasMaxCount && !queued.isDone ? queued.maxCount - queued.currentCount : 0;
        if (!action) continue;
        const gathering = GATHERING_TYPES.includes(action.type);
        if (neverEnds(action, queued)) {
            blocker ??= queued.actionHrid;
            continue;
        }
        if (!(left > 0)) continue;
        if (blocker) {
            behind.push(queued.actionHrid);
            // It never gets a turn, so it claims no materials either
            crafts.set(queued, 0);
            continue;
        }
        const upgrade = action.upgradeItemHrid;
        if (!gathering && !action.inputItems?.length && !upgrade) continue;

        let context = null;
        try {
            if (typeof queued.characterLoadoutID === 'number') {
                context = resolveLoadoutContext(action.type, queued.characterLoadoutID, {
                    running: queued === running,
                });
            }
            if (gathering) {
                const options = { isProduction: false, gameData, actionContext: context };
                const efficiency = getActionEfficiencyContext(action, options);
                for (const itemHrid of new Set((action.dropTable || []).map((drop) => drop.itemHrid))) {
                    const { gathered, processed, ratio } = yieldOf(gameData, action, itemHrid, efficiency, left);
                    const units = Math.floor(gathered - processed * ratio);
                    if (units > 0) add(itemHrid, units);
                }
                continue;
            }
        } catch {
            // A row that cannot be read brings nothing
            if (gathering) continue;
        }

        const bonus = artisanFor(gameData, action.type, context) || 0;
        const perCraft = new Map();
        for (const input of action.inputItems || []) {
            const units = artisanInputTotal(input.count, bonus, 1, ARTISAN_MATERIAL_MODE.WORST_CASE);
            move(perCraft, input.itemHrid, units);
        }
        // The row carries the upgrade item's hash from the moment it was queued; an enhanced one is not in this stock
        const { itemHrid: hashItem, level } = parseItemHash(queued.primaryItemHash);
        if (upgrade && hashItem && !(level > 0)) move(perCraft, upgrade, 1);
        let count = upgrade && !hashItem ? 0 : left;
        for (const [itemHrid, units] of perCraft) {
            if (units > 0) count = Math.min(count, Math.floor((stock.get(itemHrid) || 0) / units));
        }
        crafts.set(queued, count);
        for (const [itemHrid, units] of perCraft) move(stock, itemHrid, -units * count);
        for (const output of count > 0 ? action.outputItems || [] : []) add(output.itemHrid, count * output.count);
    }
    return { coming, crafts, behind, blocker };
}

/** The items worn now or named by any saved loadout */
function itemsInUse(worn) {
    const used = new Set([...worn].filter(([, count]) => count > 0).map(([itemHrid]) => itemHrid));
    for (const loadout of Object.values(dataManager.characterData?.characterLoadoutMap || {})) {
        for (const hash of Object.values(loadout?.wearableMap || {})) used.add(parseItemHash(hash).itemHrid);
        for (const itemHrid of [...(loadout?.foodItemHrids || []), ...(loadout?.drinkItemHrids || [])]) {
            used.add(itemHrid);
        }
    }
    return used;
}

/**
 * Everything the plan reads from the game, in one place.
 * @returns {Object|null} Null while the character or game data is not loaded
 */
export function readCraftPlanState() {
    const gameData = dataManager.getInitClientData();
    const inventory = dataManager.getInventory();
    if (!gameData || !inventory) return null;

    const actions = dataManager.getCurrentActions() || [];
    const held = unenhancedHeld(inventory);
    // What is held, worn or in the bag and whoever claims it: what an item target is met by
    const owned = unenhancedHeld(inventory, { worn: true });
    const worn = new Map([...owned].map(([itemHrid, count]) => [itemHrid, count - (held.get(itemHrid) || 0)]));
    const { coming, crafts, behind, blocker } = runQueue(gameData, actions, held);
    const use = calculateQueuedMaterialsForAction(null, {
        artisanMode: ARTISAN_MATERIAL_MODE.WORST_CASE,
        craftsOf: (row, left) => crafts.get(row) ?? left,
    });
    for (const [itemHrid, count] of held) {
        // Claims of other plans; a unit a queued step will use is not taken twice
        const claimed = reservedElsewhere(itemHrid, 0, { queuedBy: use.byAction(itemHrid) });
        held.set(itemHrid, Math.max(0, count - claimed));
    }

    // Bought on an order and not claimed yet: held, as the material lists count it, but not in the bag to start with
    const bought = new Map();
    const listed = (dataManager.getMarketListings?.() || []).filter((listing) => listing && !listing.isSell);
    for (const itemHrid of new Set(listed.map((listing) => listing.itemHrid))) {
        const units = unclaimedBoughtCount(itemHrid);
        if (!(units > 0)) continue;
        coming.set(itemHrid, (coming.get(itemHrid) || 0) + units);
        bought.set(itemHrid, units);
    }

    const endlessRows = actions.filter((row) => row && !row.isDone && !row.hasMaxCount);
    const loaded = Boolean(dataManager.characterData);

    return {
        gameData,
        bag: held,
        held: owned,
        worn,
        possessed: ownedCopies(inventory, dataManager.getMarketListings?.() || []),
        use,
        coming,
        bought,
        endless: endlessRows.map((row) => row.actionHrid),
        behind,
        blocker,
        endlessInputs: unlimitedRowInputs(),
        shrine: readShrineState,
        inUse: () => itemsInUse(worn),
        houseLevel: (roomHrid) => (loaded ? dataManager.getHouseRoomLevel(roomHrid) : null),
        eligibility: (action) => actionStartEligibility(action),
        artisanBonus: (actionType) => artisanFor(gameData, actionType),
        craftSeconds: (action) => {
            try {
                const efficiency = getActionEfficiencyContext(action, {
                    isProduction: true,
                    gameData,
                    communityEfficiency: getCommunityProductionEfficiency(action.type),
                });
                const perHour = calculateActionsPerHour(efficiency.actionTime) * efficiency.efficiencyMultiplier;
                return perHour > 0 ? 3600 / perHour : null;
            } catch {
                return null;
            }
        },
        gatherRate: (action, itemHrid) => {
            try {
                const efficiency = getActionEfficiencyContext(action, { isProduction: false, gameData });
                const repeats = calculateActionsPerHour(efficiency.actionTime) * efficiency.efficiencyMultiplier;
                const rate = yieldOf(gameData, action, itemHrid, efficiency, repeats);
                if (!(rate.gathered > 0)) return null;
                const odds = {
                    gathering: efficiency.totalGathering || 0,
                    abundance: efficiency.abundance || 0,
                    processing: rate.processedItemHrid ? efficiency.processingBonus : 0,
                    repeats: efficiency.efficiencyMultiplier,
                };
                return { ...rate, odds };
            } catch {
                return null;
            }
        },
    };
}

/**
 * What one target asks of the bag.
 * @returns {{roots: Array<[string, number]>, more: [string, number]|null, done: boolean}|{reason: string}}
 */
function resolveTarget(target, state, shared) {
    const { planned } = shared;
    const { gameData } = state;
    if (target?.type === 'item') {
        if (!gameData.itemDetailMap[target.itemHrid]) return { reason: 'unknown item' };
        const count = Math.max(0, Math.floor(Number(target.count) || 0));
        return { roots: [], more: [target.itemHrid, count], done: count === 0 };
    }
    if (target?.type === 'house') {
        const room = gameData.houseRoomDetailMap?.[target.roomHrid];
        if (!room) return { reason: 'unknown house room' };
        const current = state.houseLevel(target.roomHrid);
        if (!Number.isFinite(current)) return { reason: 'house level not loaded' };
        const totals = new Map();
        // Levels a higher target already asks for are not asked for twice
        const from = Math.max(current, planned.get(target.roomHrid) || 0);
        planned.set(target.roomHrid, Math.max(from, target.targetLevel));
        for (let level = from + 1; level <= target.targetLevel; level++) {
            const costs = room.upgradeCostsMap?.[level];
            if (!costs) return { reason: `no costs for house level ${level}` };
            for (const cost of costs) totals.set(cost.itemHrid, (totals.get(cost.itemHrid) || 0) + cost.count);
        }
        return { roots: [...totals], more: null, done: current >= target.targetLevel };
    }
    if (target?.type === 'shrine' && target.buffHrid) return resolveShrine(target, state, shared);
    // A shrine target can also hand its costs over as a list: items, credits, tokens, coins
    if (target?.type === 'shrine' && Array.isArray(target.needs)) {
        return { roots: target.needs.map((need) => [need.itemHrid, need.count]), more: null, done: false };
    }
    return { reason: 'unknown target' };
}

/** The level a blocked action asks for, as the game words it */
const levelNeeded = (action, check) => ({
    skillHrid: action.levelRequirement.skillHrid,
    level: action.levelRequirement.level + Math.trunc(check.actionLevelBonus || 0),
});

/**
 * The best spot the player can work for an item.
 * @returns {Object|null} Null for an item nothing gathers
 */
function spotFor(state, itemHrid) {
    const candidates = staticLookups(state.gameData).spots.get(itemHrid);
    if (!candidates) return null;
    const checked = candidates.map((spot) => ({ ...spot, check: state.eligibility(spot.action) }));
    const bestOf = (list) =>
        list.reduce((held, spot) => (isBetterGatheringSource(held?.action, spot.action, itemHrid) ? spot : held), null);

    const open = bestOf(checked.filter((spot) => spot.check.status === 'available'));
    if (open) return { actionHrid: open.actionHrid, action: open.action, level: null, levelUnknown: false };
    const unsure = bestOf(checked.filter((spot) => spot.check.status !== 'blocked'));
    if (unsure) return { actionHrid: unsure.actionHrid, action: unsure.action, level: null, levelUnknown: true };
    const nearest = checked.reduce((low, spot) =>
        spot.action.levelRequirement.level < low.action.levelRequirement.level ? spot : low
    );
    return {
        actionHrid: nearest.actionHrid,
        action: null,
        level: levelNeeded(nearest.action, nearest.check),
        levelUnknown: false,
    };
}

/**
 * One gathering row. Its time is at the player's own speed. Processing takes some of the raw items as they drop:
 * that share is lost to a need for the raw item itself, but not to one for the processed item, which it becomes.
 * @param {number} forProcessing - Of the raw units still short, those wanted only to craft the processed item
 */
function gatherRow(state, row, spot, forProcessing, perCraftRaw) {
    const rate = spot.action ? state.gatherRate(spot.action, row.itemHrid) : null;
    const kept = rate ? rate.gathered - rate.processed * rate.ratio : 0;
    let seconds = null;
    if (row.short === 0) seconds = 0;
    else if (kept > 0) {
        // Each processed item dropped also saves the raw units its craft would have taken
        const towardProcessed = kept + rate.processed * perCraftRaw;
        seconds = ((row.short - forProcessing) / kept + forProcessing / towardProcessed) * 3600;
    }
    return {
        ...row,
        actionHrid: spot.actionHrid,
        level: spot.level,
        levelUnknown: spot.levelUnknown,
        unitsPerHour: rate ? kept : null,
        rateUnknown: Boolean(spot.action) && !rate,
        processed: rate?.processedItemHrid ? { itemHrid: rate.processedItemHrid, perHour: rate.processed } : null,
        seconds,
        odds: rate?.odds || null,
    };
}

/**
 * The time the lists' unqueued work takes, unrounded. A shortfall with no time (or a skill level that is too low or
 * cannot be told) is named instead, never counted as 0.
 * @returns {{gather: ?number, craft: ?number, uncounted: Array<string>, queued: boolean}} `gather` and `craft` are
 *   null with nothing timed
 */
function timeLeft({ gather, steps, other }, queued) {
    const uncounted = [];
    const sum = (rows, needed) => {
        let total = null;
        for (const row of rows.filter(needed)) {
            if (row.level || row.levelUnknown || row.seconds === null) uncounted.push(row.itemHrid);
            else total = (total || 0) + row.seconds;
        }
        return total;
    };
    const times = {
        gather: sum(gather, (row) => row.short > 0),
        craft: sum(steps, (step) => step.crafts > 0),
    };
    for (const row of other) if (row.short > 0) uncounted.push(row.itemHrid);
    return { ...times, uncounted: [...new Set(uncounted)], queued };
}

/**
 * How an item is had without buying it, whatever the player chose, for what that costs.
 * @param {Object} state - From {@link readCraftPlanState}
 * @param {string} itemHrid
 * @returns {{kind: 'craft'|'gather'|'other', level: Object|null, levelUnknown: boolean}} A craft adds `perCraft`,
 *   `seconds` (one craft, null when unknown) and `inputs(crafts)`; a gathered item `seconds(processed)`, for one unit,
 *   quicker for one wanted to craft the item Processing makes of it; any other item `shop`, its price in coins at a
 *   coin shop, or null
 */
export function wayToGet(state, itemHrid) {
    const { gameData } = state;
    const made = findProducingAction(itemHrid, { actionDetailMap: gameData.actionDetailMap });
    if (made) {
        const { action, output } = made;
        const check = state.eligibility(action);
        const bonus = state.artisanBonus(action.type) ?? 0;
        return {
            kind: 'craft',
            level: check.status === 'blocked' ? levelNeeded(action, check) : null,
            levelUnknown: check.status === 'unknown',
            perCraft: output.count || 1,
            seconds: state.craftSeconds?.(action) ?? null,
            inputs: (crafts) => [
                ...(action.inputItems || []).map((input) => [
                    input.itemHrid,
                    artisanInputTotal(input.count, bonus, crafts, ARTISAN_MATERIAL_MODE.WORST_CASE),
                ]),
                ...(action.upgradeItemHrid ? [[action.upgradeItemHrid, crafts]] : []),
            ],
        };
    }
    const spot = spotFor(state, itemHrid);
    if (spot) {
        const rate = spot.action ? state.gatherRate(spot.action, itemHrid) : null;
        return {
            kind: 'gather',
            level: spot.level,
            levelUnknown: spot.levelUnknown,
            seconds: (processed = null) => {
                const into = rate?.processedItemHrid === processed ? processed : null;
                const saved = into ? rate.processed * (wayToGet(state, into).inputs?.(1)[0]?.[1] || 0) : 0;
                const perHour = rate ? rate.gathered - rate.processed * rate.ratio + saved : 0;
                return perHour > 0 ? 3600 / perHour : null;
            },
        };
    }
    const shops = sourcesOf(gameData, itemHrid)
        .filter((source) => source.type === 'coinShop')
        .map((source) => source.costs.reduce((sum, cost) => sum + (cost.count || 0), 0))
        .filter((coins) => coins > 0);
    return { kind: 'other', level: null, levelUnknown: false, shop: shops.length ? Math.min(...shops) : null };
}

/** Craft steps with every part's own step ahead of what uses it */
function leavesFirst(steps) {
    const ordered = new Set();
    const visit = (step, making) => {
        if (!step || ordered.has(step) || making.includes(step)) return;
        for (const part of step.parts) visit(steps.get(part), [...making, step]);
        ordered.add(step);
    };
    for (const step of steps.values()) visit(step, []);
    return [...ordered];
}

/**
 * What a new shrine target pays each credit color with, without prices: tokens where the player chose them, else an
 * item held in enough copies already (not one that is worn or in a loadout; enhanced copies are never counted), else
 * one they can gather now, else one they can craft from nothing but what they can gather. A color with no such item
 * is left for the player to pick.
 * @param {Object} state - From {@link readCraftPlanState}
 * @param {string} buffHrid
 * @param {number} targetLevel
 * @param {Set<string>} [tokenCredits] - Colors the player pays with tokens
 * @returns {Object<string, string>} creditHrid → item hrid or `tokens`
 */
export function defaultShrinePays(state, buffHrid, targetLevel, tokenCredits = new Set()) {
    return withSharedActionContexts(() => shrineDefaults(state, buffHrid, targetLevel, tokenCredits));
}

function shrineDefaults(state, buffHrid, targetLevel, tokenCredits) {
    const { gameData } = state;
    const buff = gameData.guildBuffDetailMap?.[buffHrid];
    if (!buff) return {};
    const costs = shrineCosts(buff, state.shrine().level(buffHrid) || 0, targetLevel);
    const gathered = (itemHrid) => {
        const spot = spotFor(state, itemHrid);
        return Boolean(spot && !spot.level && !spot.levelUnknown);
    };
    const known = new Map();
    /** Raw items it takes to make one, all of them gathered; null when some part cannot be got that way */
    const rawUnits = (itemHrid, making = new Set()) => {
        if (gathered(itemHrid)) return 1;
        if (known.has(itemHrid)) return known.get(itemHrid);
        const made = findProducingAction(itemHrid, { actionDetailMap: gameData.actionDetailMap });
        if (!made || making.has(itemHrid) || state.eligibility(made.action).status !== 'available') return null;
        making.add(itemHrid);
        const parts = [...(made.action.inputItems || [])];
        if (made.action.upgradeItemHrid) parts.push({ itemHrid: made.action.upgradeItemHrid, count: 1 });
        let total = parts.length ? 0 : null;
        for (const part of parts) {
            const units = rawUnits(part.itemHrid, making);
            total = units === null || total === null ? null : total + units * part.count;
        }
        making.delete(itemHrid);
        const each = total === null ? null : total / (made.output.count || 1);
        known.set(itemHrid, each);
        return each;
    };
    const inUse = state.inUse?.() || new Set();
    /** @returns {{rank: number, effort: number}|null} */
    const waysTo = (itemHrid, units) => {
        const held = state.bag.get(itemHrid) || 0;
        if (held > 0 && held >= units && !inUse.has(itemHrid)) {
            // The smallest share of the stack: twenty rare parts are not "less" than a thousand pearls
            return { rank: 0, effort: units / held };
        }
        if (gathered(itemHrid)) return { rank: 1, effort: units };
        const raw = rawUnits(itemHrid);
        return raw === null ? null : { rank: 2, effort: raw * units };
    };
    const pays = {};
    for (const [creditHrid, owed] of costs.credits || []) {
        if (tokenCredits.has(creditHrid)) {
            pays[creditHrid] = TOKEN_PICK;
            continue;
        }
        const [best] = convertingItems(gameData, creditHrid)
            // A default wastes little: never a piece of equipment, nor an item one of which is worth more than
            // twice what is owed. With nothing left the player picks
            .filter((itemHrid) => !gameData.itemDetailMap[itemHrid]?.equipmentDetail)
            .map((itemHrid) => {
                const { units, gained } = payWith(gameData, creditHrid, itemHrid, owed);
                return { itemHrid, units, gained, way: waysTo(itemHrid, units) };
            })
            .filter((entry) => entry.way && entry.gained / entry.units <= 2 * owed)
            .sort(
                (a, b) =>
                    a.way.rank - b.way.rank ||
                    // Among held items, the fewest credits over what is owed first
                    (a.way.rank === 0 ? a.gained - b.gained : 0) ||
                    a.way.effort - b.way.effort ||
                    a.units - b.units ||
                    a.itemHrid.localeCompare(b.itemHrid)
            );
        if (best) pays[creditHrid] = best.itemHrid;
    }
    return pays;
}

/**
 * Plan what it takes to reach some targets from one bag.
 *
 * @param {Array<Object>} targets - In priority order: `{type: 'item', itemHrid, count}` (that many more),
 *   `{type: 'house', roomHrid, targetLevel}` or `{type: 'shrine', buffHrid, targetLevel, pays}`
 * @param {Object|null} [state] - From {@link readCraftPlanState}; read now when left out
 * @param {{skip?: Set<string>, buys?: Set<string>}} [options] - `skip`: action hrids that will not be queued, so their
 *   steps can queue nothing and no later step counts on them. `buys`: items to buy rather than make
 * @returns {Object} `ready` (false while the game is not loaded), `targets` (`done`: nothing asked; `covered`:
 *   nothing left to buy, gather or obtain), `buy`, `gather`, `steps`, `other`, `unknown` and `endless`. A step's `short`
 *   is the units to buy if it were bought instead. A step is `behind` (and
 *   queues nothing) when a row of it waits behind an endless action. A step's `startable` is
 *   the crafts whose parts are all in the bag; `queueable` also counts materials that queued rows and earlier steps
 *   will have made, but not an upgrade item that is not held yet; `waitsFor` names the parts that keep it from
 *   queueing even one craft
 */
export function buildCraftPlan(targets, state, { skip = new Set(), buys = new Set() } = {}) {
    return withSharedActionContexts(() =>
        plan(targets, state === undefined ? readCraftPlanState() : state, skip, buys)
    );
}

function plan(targets, state, skip, buys) {
    const empty = { ready: false, targets: [], buy: [], gather: [], steps: [], other: [], unknown: [], endless: [] };
    if (!state) return empty;
    const { gameData } = state;

    // Stock as the queue will leave it: what it uses comes off the bag first, then off what it makes
    const bag = new Map();
    const coming = new Map();
    for (const itemHrid of new Set([...state.bag.keys(), ...state.coming.keys()])) {
        const held = state.bag.get(itemHrid) || 0;
        const used = state.use.get(itemHrid) || 0;
        bag.set(itemHrid, Math.max(0, held - used));
        coming.set(itemHrid, Math.max(0, (state.coming.get(itemHrid) || 0) - Math.max(0, used - held)));
    }
    const startStock = new Map(bag);
    // What queued rows will make: a craft can be queued ahead of it, not ahead of an unclaimed purchase
    const onWay = new Map(
        [...coming].map(([hrid, units]) => [hrid, Math.max(0, units - (state.bought?.get(hrid) || 0))])
    );
    // Bought and unclaimed units are part of `coming`, and are taken from it first
    const uncollected = new Map(state.bought);
    const collecting = (itemHrid, units) => {
        const bought = Math.min(uncollected.get(itemHrid) || 0, units);
        uncollected.set(itemHrid, (uncollected.get(itemHrid) || 0) - bought);
        return bought;
    };
    // What targets take for themselves, which no craft below them may be offered
    const drawnHeld = new Map();
    const drawnLater = new Map();
    // Of what is on its way now, the units targets take, for the craft rows to show; step surplus is added later
    const queuedLeft = new Map(coming);
    const taken = new Map();
    const noteTaken = (itemHrid, units) => {
        const queued = Math.min(queuedLeft.get(itemHrid) || 0, units);
        queuedLeft.set(itemHrid, (queuedLeft.get(itemHrid) || 0) - queued);
        taken.set(itemHrid, (taken.get(itemHrid) || 0) + queued);
    };
    // Crafted items a target asks for itself: listed even when no craft is left to do
    const asks = new Map();
    /** Take up to `units` from the bag, then from what the queue will bring */
    const take = (itemHrid, units) => {
        const held = Math.min(bag.get(itemHrid) || 0, units);
        const later = Math.min(coming.get(itemHrid) || 0, units - held);
        bag.set(itemHrid, (bag.get(itemHrid) || 0) - held);
        coming.set(itemHrid, (coming.get(itemHrid) || 0) - later);
        noteTaken(itemHrid, later);
        return [held, later];
    };

    const rows = new Map();
    const rowOf = (itemHrid) => {
        if (!rows.has(itemHrid)) rows.set(itemHrid, { itemHrid, need: 0, have: 0, coming: 0, collect: 0, short: 0 });
        return rows.get(itemHrid);
    };
    const craftOf = (key) => {
        const itemHrid = key.startsWith(MORE) ? key.slice(MORE.length) : key;
        if (buys.has(itemHrid)) return null;
        const made = findProducingAction(itemHrid, { actionDetailMap: gameData.actionDetailMap });
        return made && { actionHrid: made.actionHrid, action: made.action, perCraft: made.output.count || 1 };
    };
    const bonuses = new Map();
    const bonusOf = (type) => {
        if (!bonuses.has(type)) bonuses.set(type, state.artisanBonus(type));
        // Unreadable: counted without it, which can only ask for too much, and the step says so
        return bonuses.get(type) ?? 0;
    };
    const inputUnits = (action, input, crafts) =>
        artisanInputTotal(input.count, bonusOf(action.type), crafts, ARTISAN_MATERIAL_MODE.WORST_CASE);

    const steps = new Map();
    // Per item, what each craft that uses it is still short of: only that can be saved by Processing
    const shortFor = new Map();
    const result = {
        ...empty,
        ready: true,
        endless: state.endless,
        behind: state.behind || [],
        blockedLine: blockerLine(state.gameData, state.blocker),
    };

    const plannedLevels = new Map();
    // Per item, what the targets above have spoken for: `spoken` counts the copies, `level` is the count held below
    // which a new copy is not yet this target's
    const spoken = new Map();
    const level = new Map();
    const speakFor = (itemHrid, units) => {
        spoken.set(itemHrid, (spoken.get(itemHrid) || 0) + units);
        level.set(itemHrid, (level.get(itemHrid) || 0) + units);
    };
    // Worn copies meet an item target but are no craft's stock
    const worn = new Map(state.worn);
    // Credits left over from the whole exchanges the targets above make
    const spare = new Map();
    const draw = (itemHrid, units) => take(itemHrid, units)[0];
    targets.forEach((target, index) => {
        // Paused: it asks for nothing and speaks for nothing. Only its "more" start still follows what is owned
        if (target?.pause?.on) {
            const owned = (state.possessed || state.held || state.bag).get(target.itemHrid) || 0;
            const falls = target.mode === 'more' && !target.doneAt && target.start > owned;
            const lower = falls ? { lower: owned } : {};
            result.targets.push({ index, paused: true, done: Boolean(target.doneAt), covered: false, ...lower });
            return;
        }
        const asked = resolveTarget(target, state, { planned: plannedLevels, spare, draw });
        if (asked.reason) {
            // A shrine's reasons are whole sentences
            result.unknown.push({ index, reason: asked.reason, plain: target.type === 'shrine' });
            result.targets.push({ index, done: false, covered: false });
            return;
        }
        const roots = [...asked.roots];
        // A color nothing is picked for is not covered, whatever the lists say
        let covered = !asked.shrine?.colors.some((color) => !color.item);
        let done = asked.done;
        let reached;
        let lower;
        const more = asked.more;
        if (more && target.mode !== 'have' && target.doneAt) {
            result.targets.push({ index, done: true, covered: true });
            return;
        }
        const addLeaf = (itemHrid, units, fromBag, into) => {
            const [held, later] = fromBag ? take(itemHrid, units) : [0, 0];
            const row = rowOf(itemHrid);
            row.need += units;
            row.have += held;
            row.coming += later;
            row.collect += collecting(itemHrid, later);
            row.short += units - held - later;
            if (units > held + later) covered = false;
            if (into && units > held + later) {
                const all = shortFor.get(itemHrid) || {};
                all[into] = (all[into] || 0) + units - held - later;
                shortFor.set(itemHrid, all);
            }
        };
        if (more) {
            // "Have" is met by any copy in the bag the targets above leave; "more" only by copies over its start.
            // Either way what the queue is still making is on its way, never done
            const [itemHrid, wanted] = more;
            const owned = (state.held || state.bag).get(itemHrid) || 0;
            let base = spoken.get(itemHrid) || 0;
            if (target.mode !== 'have') {
                const saved = Number.isFinite(target.start) ? target.start : owned;
                const possessed = (state.possessed || state.held || state.bag).get(itemHrid) || 0;
                if (saved > possessed) lower = possessed;
                base = Math.max(Math.min(saved, possessed), level.get(itemHrid) || 0);
            }
            const met = Math.min(wanted, Math.max(0, owned - base));
            done = met >= wanted;
            if (done && target.mode !== 'have') reached = base + wanted;
            // Copies a "more" has yet to make are nobody else's to count
            spoken.set(itemHrid, (spoken.get(itemHrid) || 0) + (target.mode === 'have' ? wanted : met));
            level.set(itemHrid, Math.max(level.get(itemHrid) || 0, base + wanted));
            const onBody = target.mode === 'have' ? Math.min(worn.get(itemHrid) || 0, met) : 0;
            worn.set(itemHrid, (worn.get(itemHrid) || 0) - onBody);
            const kept = Math.min(bag.get(itemHrid) || 0, met - onBody);
            bag.set(itemHrid, (bag.get(itemHrid) || 0) - kept);
            drawnHeld.set(itemHrid, (drawnHeld.get(itemHrid) || 0) + kept);
            const count = wanted - met;
            const queued = Math.min(coming.get(itemHrid) || 0, count);
            if (queued > 0) {
                coming.set(itemHrid, coming.get(itemHrid) - queued);
                noteTaken(itemHrid, queued);
                onWay.set(itemHrid, Math.max(0, (onWay.get(itemHrid) || 0) - queued));
                if (!craftOf(itemHrid)) {
                    const row = rowOf(itemHrid);
                    row.need += queued;
                    row.coming += queued;
                    row.collect += collecting(itemHrid, queued);
                }
            }
            roots.push([MORE + itemHrid, count - queued]);
        }

        for (const [itemHrid, units] of asked.roots) {
            const held = Math.min(bag.get(itemHrid) || 0, units);
            drawnHeld.set(itemHrid, (drawnHeld.get(itemHrid) || 0) + held);
            const later = Math.min(coming.get(itemHrid) || 0, units - held);
            drawnLater.set(itemHrid, (drawnLater.get(itemHrid) || 0) + later);
        }

        const expanded = expandCrafts(roots, {
            craftOf,
            inputsOf: ({ action }, crafts) =>
                (action.inputItems || []).map((input) => [input.itemHrid, inputUnits(action, input, crafts)]),
            stockOf: (key) => (key.startsWith(MORE) ? 0 : (bag.get(key) || 0) + (coming.get(key) || 0)),
        });

        // The house's cost list, or the parts of an item target's own recipe
        const own = expanded.nodes.filter((node) => node.itemHrid.startsWith(MORE)).flatMap((node) => node.children);
        for (const [itemHrid, units] of [...asked.roots, ...own.map((node) => [node.itemHrid, node.quantity])]) {
            if (!(units > 0) || !craftOf(itemHrid)) continue;
            const ask = asks.get(itemHrid) || { itemHrid, need: 0, have: 0, coming: 0, collect: 0, short: 0 };
            const held = Math.min(bag.get(itemHrid) || 0, units);
            const later = Math.min(coming.get(itemHrid) || 0, units - held);
            ask.need += units;
            ask.have += held;
            ask.coming += later;
            ask.collect += collecting(itemHrid, later);
            asks.set(itemHrid, ask);
        }

        const walk = (node, into = null) => {
            if (node.actionHrid) return node.children.forEach((child) => walk(child, node.actionHrid));
            const isRoot = node.itemHrid.startsWith(MORE);
            const itemHrid = isRoot ? node.itemHrid.slice(MORE.length) : node.itemHrid;
            if (node.quantity > 0) addLeaf(itemHrid, node.quantity, !isRoot, into);
        };
        expanded.nodes.forEach((node) => walk(node));
        for (const [itemHrid, units] of expanded.drawn) take(itemHrid, units);

        for (const step of expanded.steps) {
            const isRoot = step.itemHrid.startsWith(MORE);
            const itemHrid = isRoot ? step.itemHrid.slice(MORE.length) : step.itemHrid;
            const { actionHrid, action } = craftOf(itemHrid);
            const total = steps.get(itemHrid) || {
                itemHrid,
                actionHrid,
                action,
                crafts: 0,
                output: 0,
                parts: [...(action.inputItems || []).map((input) => input.itemHrid), action.upgradeItemHrid],
            };
            total.crafts += step.actions;
            total.output += step.count;
            steps.set(itemHrid, total);

            // Whole crafts can make more than asked: the rest is there for the targets below
            const wanted = isRoot
                ? roots.find(([key]) => key === step.itemHrid)[1]
                : Object.values(expanded.used.get(itemHrid) || {}).reduce((sum, units) => sum + units, 0) +
                  roots.reduce((sum, [key, units]) => sum + (key === itemHrid ? units : 0), 0) -
                  (expanded.drawn.get(itemHrid) || 0);
            coming.set(itemHrid, (coming.get(itemHrid) || 0) + Math.max(0, step.count - wanted));
        }
        for (const [itemHrid, units] of asked.roots) speakFor(itemHrid, units);
        for (const [itemHrid, uses] of expanded.used) {
            speakFor(
                itemHrid,
                Object.values(uses).reduce((sum, units) => sum + units, 0)
            );
        }
        const changed = {
            ...(reached === undefined ? {} : { reached }),
            ...(lower === undefined ? {} : { lower }),
            ...(asked.shrine ? { shrine: asked.shrine } : {}),
        };
        result.targets.push({ index, done, covered, ...changed });
    });

    // Each step takes its parts before the next one looks. `startStock` is the bag alone; `onWay` is what queued
    // rows and the steps above will have made by the time a craft queued now gets its turn
    for (const [itemHrid, units] of drawnHeld) startStock.set(itemHrid, (startStock.get(itemHrid) || 0) - units);
    for (const [itemHrid, units] of drawnLater) {
        onWay.set(itemHrid, Math.max(0, (onWay.get(itemHrid) || 0) - units));
    }
    const queueStock = new Map(startStock);
    for (const step of leavesFirst(steps)) {
        const { action } = step;
        const perCraft = new Map();
        const addPart = (hrid, units) => perCraft.set(hrid, (perCraft.get(hrid) || 0) + units);
        for (const input of action.inputItems || []) addPart(input.itemHrid, inputUnits(action, input, 1));
        const upgrade = action.upgradeItemHrid;
        if (upgrade) addPart(upgrade, 1);
        const check = state.eligibility(action);
        const blocked = check.status === 'blocked';
        const craftsFrom = (stockOf) =>
            [...perCraft].reduce(
                (most, [hrid, units]) => (units > 0 ? Math.min(most, Math.floor(stockOf(hrid) / units)) : most),
                step.crafts
            );
        const later = (hrid) => (queueStock.get(hrid) || 0) + (onWay.get(hrid) || 0);
        const startable = blocked ? 0 : craftsFrom((hrid) => startStock.get(hrid) || 0);
        // The game ties an upgrade item to the row as it is queued: it must be in the bag already
        const upgradeHeld = upgrade ? queueStock.get(upgrade) || 0 : step.crafts;
        // A row of it already waits behind an endless action: more would only wait behind it too
        const behind = Boolean(state.behind?.includes(step.actionHrid));
        const queueable = blocked || behind || skip.has(step.actionHrid) ? 0 : Math.min(craftsFrom(later), upgradeHeld);
        const waitsFor = [...perCraft]
            .filter(([hrid, units]) => units > (hrid === upgrade ? queueStock.get(hrid) || 0 : later(hrid)))
            .map(([hrid]) => hrid);
        for (const [hrid, units] of perCraft) {
            startStock.set(hrid, (startStock.get(hrid) || 0) - units * startable);
            // Materials come from what is on its way first; the upgrade unit can only be a held one
            const held = hrid === upgrade ? queueable : 0;
            const fromWay = Math.min(onWay.get(hrid) || 0, units * queueable - held);
            onWay.set(hrid, (onWay.get(hrid) || 0) - fromWay);
            queueStock.set(hrid, (queueStock.get(hrid) || 0) - (units * queueable - fromWay));
        }
        const made = queueable * (craftOf(step.itemHrid).perCraft || 1);
        onWay.set(step.itemHrid, (onWay.get(step.itemHrid) || 0) + made);
        const each = step.crafts > 0 && !blocked ? (state.craftSeconds?.(action) ?? null) : null;
        result.steps.push({
            seconds: each === null ? null : each * step.crafts,
            itemHrid: step.itemHrid,
            actionHrid: step.actionHrid,
            crafts: step.crafts,
            output: step.output,
            // Held and queued units are used before any craft, so what is left of `coming` is spare from whole crafts
            short: Math.max(0, step.output - (coming.get(step.itemHrid) || 0)),
            coming: taken.get(step.itemHrid) || 0,
            collect: Math.min(state.bought?.get(step.itemHrid) || 0, taken.get(step.itemHrid) || 0),
            startable,
            queueable,
            behind,
            waitsFor,
            level: blocked ? levelNeeded(action, check) : null,
            levelUnknown: check.status === 'unknown',
            artisanUnknown: bonuses.get(action.type) === null,
        });
    }

    const { processing } = staticLookups(gameData);
    for (const row of rows.values()) {
        if (state.endlessInputs.has(row.itemHrid)) row.endlessUse = true;
        if (buys.has(row.itemHrid)) {
            result.buy.push(row);
            continue;
        }
        const spot = row.itemHrid === COIN ? null : spotFor(state, row.itemHrid);
        if (!spot) {
            const sources = row.itemHrid === COIN ? [] : sourcesOf(gameData, row.itemHrid);
            const entry = { ...row, sources, sourceUnknown: row.itemHrid !== COIN && !sources.length };
            if (row.itemHrid === COIN) result.other.unshift(entry);
            else result.other.push(entry);
            continue;
        }
        const conversion = processing.get(row.itemHrid);
        const made = conversion && craftOf(conversion.outputItemHrid);
        const forProcessing = made ? Math.min(row.short, shortFor.get(row.itemHrid)?.[made.actionHrid] || 0) : 0;
        const perCraftRaw = forProcessing > 0 ? inputUnits(made.action, made.action.inputItems[0], 1) : 0;
        result.gather.push(gatherRow(state, row, spot, forProcessing, perCraftRaw));
    }
    // With no craft step and no row of its own, an asked item is covered in full
    for (const ask of asks.values()) {
        if (steps.has(ask.itemHrid) || rows.has(ask.itemHrid)) continue;
        result.other.push({ ...ask, sources: [], sourceUnknown: false });
    }
    // Queued units the targets count on: they arrive only once the queue has run
    const queued = [...taken].some(([itemHrid, units]) => units > (state.bought?.get(itemHrid) || 0));
    result.time = timeLeft(result, queued);
    return result;
}
