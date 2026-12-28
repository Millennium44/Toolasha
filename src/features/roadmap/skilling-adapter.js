/**
 * The skilling side of the account roadmap: what an account state earns action by action, and what it could buy.
 *
 * Everything the state holds (gear, drinks, level, rooms) is handed to the calculators as arguments, so nothing is
 * written to the live character. The buffs they read off the live character are the reason a state of another
 * character is refused.
 *
 * One gap, in the calculator: the upgrade item of another skill in a craft chain is made with the live kit and level
 * of that skill (`tea-optimizer.js`, `upgradeCraftFigures`). `countsUpgradeCrafts` marks the rows it can reach.
 *
 * @typedef {import('../../utils/account-state.js').AccountState} AccountState
 */

import dataManager from '../../core/data-manager.js';
import { skillActionReader, getDrinkSlotCount } from '../../utils/tea-optimizer.js';
import { calculateSlotUpgradeCost, helpsSkill } from '../skilling-optimizer/skilling-optimizer-engine.js';
import { cachedDailyVolume, liquidityShare } from '../planner/market-liquidity.js';
import { purchaseOutcome } from '../../utils/account-state.js';
import { attachTalismanBonuses, BELT_LOCATION } from '../../utils/talisman-bonuses.js';
import { getItemPriceInfo } from '../../utils/market-data.js';
import { resolveItemPrice } from '../../utils/profit-helpers.js';
import { materialUnitPrice, vendorPricedNames } from '../../utils/house-cost-calculator.js';
import { getEnhancementMultiplier } from '../../utils/enhancement-multipliers.js';
import marketAPI from '../../api/marketplace.js';

/** The skills the calculators give a rate for; alchemy, enhancing and combat are not among them */
const RATED_SKILLS = [
    'milking',
    'foraging',
    'woodcutting',
    'cheesesmithing',
    'crafting',
    'tailoring',
    'cooking',
    'brewing',
];
/**
 * The skills the roadmap plans. What the others make sells too unevenly for the one hour of trade the price data has:
 * over 103 hours of price files, going by the hour made the best production action look more than a quarter better than
 * the average hour did in up to one hour of three, and up to 100 times better. For these three it never did.
 */
export const PLANNED_SKILLS = ['milking', 'foraging', 'woodcutting'];

const COIN = '/items/coin';
const MAIN_HAND = '/item_locations/main_hand';
const OFF_HAND = '/item_locations/off_hand';
const TWO_HAND = '/item_locations/two_hand';
/** Rates rise with the level, so the level reachable at today's rate is taken with this much room */
const LEVEL_MARGIN = 1.5;
/** Room levels offered above the current one */
const ROOM_STEPS = 2;
/** Fewer units a day than this is a book a price can jump in */
const THIN_PER_DAY = 1;

const nameIn = (skills, actionType) => {
    const name = String(actionType || '').replace('/action_types/', '');
    return skills.includes(name) ? name : null;
};
/**
 * @param {string} actionType
 * @returns {string|null} The skill name, when the roadmap plans it
 */
export const plannedSkillOf = (actionType) => nameIn(PLANNED_SKILLS, actionType);
/**
 * @param {string} actionType
 * @returns {string|null} The skill name, when {@link skillingRates} knows it; not all of them are planned
 */
export const ratedSkillOf = (actionType) => nameIn(RATED_SKILLS, actionType);

const skillHridOf = (name) => `/skills/${name}`;
const pieceKey = (piece) => `${piece.itemHrid}|${piece.enhancementLevel || 0}`;
/** Without a market nothing sells at its price, so a plan would count coins that never come */
export const isIronCow = (state) => String(state.gameMode || '').includes('ironcow');

/**
 * The calculators read live buffs on every call, so only a state of the character being played can be priced.
 * @param {AccountState} state
 * @throws {Error} With `problem: 'character'`
 */
function assertLiveCharacter(state) {
    const live = dataManager.getCurrentCharacterId();
    if (dataManager.getIsCharacterSwitching?.() || live == null || String(live) !== String(state.characterId)) {
        const error = new Error('[Roadmap] The account state is not the character being played');
        error.problem = 'character';
        throw error;
    }
}

/** The scheduled action types the roadmap plans */
function scheduledTypes(state) {
    return Object.entries(state.schedule?.shares || {})
        .filter(([actionType, share]) => share > 0 && plannedSkillOf(actionType) && state.kits[actionType])
        .map(([actionType]) => actionType);
}

/**
 * A kit's gear as the calculators take it, with the talismans its belt adds.
 * @param {AccountState} state
 * @param {string} actionType
 * @returns {Map<string, Object>}
 */
function kitEquipment(state, actionType) {
    const equipment = new Map(
        Object.entries(state.kits[actionType]?.equipment || {}).map(([slot, piece]) => [
            slot,
            { itemHrid: piece.itemHrid, enhancementLevel: piece.enhancementLevel || 0, itemLocationHrid: slot },
        ])
    );
    return attachTalismanBonuses(equipment, state.ambient?.talismanBonuses?.[actionType]);
}

/** Whether a buy or sell price is missing or only a guess */
function unquoted(itemHrid, side) {
    if (itemHrid === COIN) return false;
    const info = getItemPriceInfo(itemHrid, { context: 'profit', side });
    return info.price === null || info.estimated === true;
}

/** The items of an action with no real price, as far as its own tables name them; its drinks are not among them */
function unpricedOf(action) {
    const bought = [...(action.inputItems || []).map((row) => row.itemHrid), action.upgradeItemHrid];
    const sold = [...(action.dropTable || []), ...(action.outputItems || [])].map((row) => row.itemHrid);
    const bonus = [...(action.essenceDropTable || []), ...(action.rareDropTable || [])].map((row) => row.itemHrid);
    return [
        ...bought.filter((hrid) => hrid && unquoted(hrid, 'buy')),
        ...[...sold, ...bonus].filter((hrid) => hrid && unquoted(hrid, 'sell')),
    ];
}

/**
 * How many units of an item the player could sell an hour, going by the market file: `v`, the units traded in its last
 * hour (`/items/holy_milk` had 1,030,183 on 2026-12-28), times the share of the trade that the player's own Traded
 * Volume Share setting gives them, a quarter unless changed: they are not the only seller.
 * @param {string} itemHrid
 * @returns {number} 0 when nobody bids on it or none was traded
 */
function sellablePerHour(itemHrid) {
    if (itemHrid === COIN) return Infinity;
    const traded = marketAPI.marketData?.[itemHrid]?.[0]?.v;
    if (!(traded > 0) || !(marketAPI.getPrice(itemHrid, 0)?.bid > 0)) return 0;
    return traded * liquidityShare();
}

/** What an action makes to sell, its essence and rare drops aside, that does not sell */
const unsoldOf = (action, takesOf) =>
    [...(action.dropTable || []), ...(action.outputItems || [])]
        .map(({ itemHrid }) => itemHrid)
        .filter((itemHrid) => takesOf(itemHrid) === 0);

/** Everything of a state that skill's figures depend on but the level, as one string */
function setupKey(state, actionType) {
    const { equipment, drinks } = state.kits[actionType];
    let key = '';
    for (const slot in equipment) key += `${slot}=${pieceKey(equipment[slot])};`;
    for (const itemHrid of drinks || []) key += `${itemHrid || ''},`;
    for (const room in state.houseRooms) key += `${room}=${state.houseRooms[room]};`;
    return key + JSON.stringify(state.ambient?.talismanBonuses?.[actionType] ?? null);
}

/**
 * The calculator set up for one skill of a state. A run asks for one gear set at many levels in a row, so the last one
 * of each skill is kept, in the run's own object.
 * @param {AccountState} state
 * @param {string} actionType - One the state has a kit for
 * @param {Object} sharedPrices
 * @param {(function(string): number)|null} takesOf - {@link sellablePerHour} or a part of it, or null for no limit
 * @param {number} limit - What stands for `takesOf` in the key
 * @returns {{key: string, reader: Object|null, unpricedTeas: string[]}}
 */
function setupReader(state, actionType, sharedPrices, takesOf, limit) {
    const readers = (sharedPrices.readers ??= new Map());
    const key = `${limit};${setupKey(state, actionType)}`;
    let setup = readers.get(actionType);
    if (setup?.key !== key) {
        const equipment = kitEquipment(state, actionType);
        const slots = getDrinkSlotCount(equipment, dataManager.getInitClientData().itemDetailMap);
        const teas = (state.kits[actionType].drinks || []).filter(Boolean).slice(0, slots);
        setup = {
            key,
            unpricedTeas: teas.filter((hrid) => unquoted(hrid, 'buy')),
            reader: skillActionReader(ratedSkillOf(actionType), equipment, teas, {
                houseRoomLevels: state.houseRooms,
                sharedPrices,
                takesOf,
            }),
        };
        readers.set(actionType, setup);
    }
    return setup;
}

/**
 * What each action of one skill makes an hour for this state: XP and gold of the same action, with the state's gear,
 * drinks, level and rooms.
 *
 * Only actions the state can start are returned. `goldPerHour` is null, never 0, when something it rests on has no
 * price (`known: false`); it is below 0 for an action that loses money.
 *
 * With `limitSales` no action is counted as selling more than the market takes ({@link sellablePerHour}), and one that
 * makes nothing the market takes is not known either: `unsold` names it.
 *
 * @param {AccountState} state
 * @param {string} actionTypeHrid
 * @param {Object} [options]
 * @param {Object} [options.sharedPrices] - An empty object shared by the calls of one run; see
 *   `skillActionReader`. Never keep one across a change of prices, settings, buffs, or the character or its gear
 * @param {boolean|number} [options.limitSales] - A number holds them to that part of what the market takes: 1 is all of it,
 *   as `true` is
 * @returns {Array<{actionHrid: string, skillHrid: string, requiredLevel: number, goldPerHour: number|null,
 *   xpPerHour: number, salesPerHour: number|null, known: boolean, unpriced: string[], unsold: string[],
 *   countsUpgradeCrafts: boolean}>} `salesPerHour`: coins an hour from everything sold, after tax. Empty for a skill
 *   it has no rate for
 * @throws {Error} With `problem: 'character'` for a state of another character
 */
export function skillingRates(state, actionTypeHrid, options) {
    const { labels, numbers } = skillingRateTable(state, actionTypeHrid, options);
    return labels.rows.map((label, i) => ({
        ...label,
        goldPerHour: label.known ? numbers[i * TABLE_WIDTH] : null,
        xpPerHour: numbers[i * TABLE_WIDTH + 1],
        salesPerHour: label.known ? numbers[i * TABLE_WIDTH + 2] : null,
    }));
}

/** Figures of a row in a {@link skillingRateTable} */
const TABLE_WIDTH = 3;
const NO_ROWS = Object.freeze({
    labels: { rows: [], places: new Map() },
    numbers: new Float64Array(0),
    width: TABLE_WIDTH,
});

/**
 * {@link skillingRates} for a caller that asks for tens of thousands of readings: the figures as one list of numbers,
 * beside what they are of, which is one object for every reading of the run it is the same for.
 * @param {AccountState} state
 * @param {string} actionTypeHrid
 * @param {Object} [options] - As {@link skillingRates} takes them
 * @returns {{labels: {rows: Array<Object>, places: Map<string, number>}, numbers: Float64Array, width: number}} The
 *   gold, the XP and the sales of each row in turn (`width` figures a row), gold NaN when not known; `places` by
 *   `actionHrid`
 * @throws {Error} With `problem: 'character'` for a state of another character
 */
export function skillingRateTable(state, actionTypeHrid, { sharedPrices = {}, limitSales = false } = {}) {
    assertLiveCharacter(state);
    const skill = ratedSkillOf(actionTypeHrid);
    const gameData = dataManager.getInitClientData();
    const kit = state.kits[actionTypeHrid];
    if (!skill || !kit || !gameData?.actionDetailMap) return NO_ROWS;

    const skillHrid = skillHridOf(skill);
    const level = state.skills[skillHrid]?.level ?? 1;
    const limit = Number(limitSales);
    const takesOf = limit ? (itemHrid) => sellablePerHour(itemHrid) * limit : null;
    const { reader, unpricedTeas } = setupReader(state, actionTypeHrid, sharedPrices, takesOf, limit);
    if (!reader) return NO_ROWS;
    // An action locked by level, or by the drinks' Action Level, is not in the list: not a rate of 0
    const { actions, figures } = reader.at(level);
    const labels = labelsOf(actions, skillHrid, unpricedTeas, sharedPrices, takesOf);
    labels.rows.forEach(({ known }, i) => {
        if (!known) figures[i * TABLE_WIDTH] = NaN;
    });
    return { labels, numbers: figures, width: TABLE_WIDTH };
}

/** What is said of these actions beside their figures: once a run for every list and set of teas with no price */
function labelsOf(actions, skillHrid, unpricedTeas, sharedPrices, takesOf) {
    const byList = (sharedPrices.labels ??= new Map());
    if (!byList.has(actions)) byList.set(actions, new Map());
    const byTeas = byList.get(actions);
    // Which items sell at all is the same for every part of what the market takes
    const teas = `${Boolean(takesOf)};${unpricedTeas.join()}`;
    let labels = byTeas.get(teas);
    if (!labels) {
        const rows = actions.map(({ action, unpriced, countsUpgradeCrafts }) => {
            const priced = !unpriced && !unpricedTeas.length;
            const unsold = takesOf ? [...new Set(unsoldOf(action, takesOf))] : [];
            const made = new Set([...(action.dropTable || []), ...(action.outputItems || [])].map((o) => o.itemHrid));
            return {
                actionHrid: action.hrid,
                skillHrid,
                requiredLevel: action.levelRequirement?.level || 1,
                known: priced && !(takesOf && unsold.length === made.size),
                unpriced: priced ? [] : [...new Set([...unpricedTeas, ...unpricedOf(action)])],
                unsold,
                countsUpgradeCrafts,
            };
        });
        labels = { rows, places: new Map(rows.map(({ actionHrid }, i) => [actionHrid, i])) };
        byTeas.set(teas, labels);
    }
    return labels;
}

/**
 * What the figures for these action types do not count, for the panel to name.
 * @param {AccountState} state
 * @param {string[]} [actionTypes] - The scheduled ones when left out
 * @returns {Array<{kind: 'skill'|'belt'|'missing'|'missingDrink', actionType?: string, why?: 'sales', slot?: string,
 *   itemHrid?: string, enhancementLevel?: number}>} `skill`: a scheduled type the roadmap does not plan, `why: 'sales'`
 *   when that is for want of knowing what it makes sells (see {@link PLANNED_SKILLS}). `belt`: no belt is ever
 *   suggested. `missing`, `missingDrink`: what a kit names and the character does not have
 */
export function skillingNotCounted(state, actionTypes) {
    const scheduled =
        actionTypes ??
        Object.entries(state.schedule?.shares || {})
            .filter(([, share]) => share > 0)
            .map(([actionType]) => actionType);
    const out = [];
    for (const actionType of scheduled) {
        if (!plannedSkillOf(actionType)) {
            out.push({ kind: 'skill', actionType, ...(ratedSkillOf(actionType) ? { why: 'sales' } : {}) });
            continue;
        }
        const kit = state.kits[actionType];
        for (const row of kit?.missing || []) out.push({ kind: 'missing', actionType, ...row });
        for (const itemHrid of kit?.missingDrinks || []) out.push({ kind: 'missingDrink', actionType, itemHrid });
    }
    if (scheduled.some(plannedSkillOf)) out.push({ kind: 'belt' });
    return out;
}

// --- Purchases -----------------------------------------------------------------------------------------------------

/** The level each planned skill could reach inside the horizon, from the best XP it makes now */
function reachableLevels(state, types, horizonHours, sharedPrices) {
    const table = dataManager.getInitClientData()?.levelExperienceTable || [];
    const hoursPerDay = state.schedule?.hoursPerDay ?? 24;
    const levels = new Map(Object.entries(state.skills).map(([hrid, row]) => [hrid, row.level]));
    for (const actionType of types) {
        const skillHrid = skillHridOf(plannedSkillOf(actionType));
        const best = Math.max(0, ...skillingRates(state, actionType, { sharedPrices }).map((row) => row.xpPerHour));
        const hours = horizonHours * (hoursPerDay / 24) * state.schedule.shares[actionType];
        const experience = (state.skills[skillHrid]?.experience || 0) + best * hours * LEVEL_MARGIN;
        let level = levels.get(skillHrid) ?? 1;
        while (level + 1 < table.length && table[level + 1] <= experience) level++;
        levels.set(skillHrid, level);
    }
    return levels;
}

const slotOf = (detail) => {
    const type = detail?.equipmentDetail?.type;
    if (!type) return null;
    return type.replace('/equipment_types/', '/item_locations/');
};

/** What a shop asks for the item in coins alone; null when no shop sells it */
function shopCost(itemHrid) {
    for (const row of Object.values(dataManager.getInitClientData()?.shopItemDetailMap || {})) {
        if (row.itemHrid !== itemHrid || row.costs?.length !== 1 || row.costs[0].itemHrid !== COIN) continue;
        return row.costs[0].count;
    }
    return null;
}

/**
 * The price of one piece, when it can be bought at that level.
 * @returns {{coins: number, side: 'shop'|'market'}|null} Null with no real quote: an estimate, a crafting cost or the
 *   cost of enhancing it oneself is not an offer
 */
function quotePiece(itemHrid, enhancementLevel, detail, ironCow = false) {
    const shop = enhancementLevel === 0 ? shopCost(itemHrid) : null;
    if (ironCow) return shop > 0 ? { coins: shop, side: 'shop' } : null;
    if (detail.isTradable === true) {
        if (enhancementLevel > 0) {
            const info = getItemPriceInfo(itemHrid, { context: 'profit', side: 'buy', enhancementLevel });
            if (!(info.price > 0) || info.estimated) return null;
        } else {
            const buy = resolveItemPrice(itemHrid, { context: 'profit', side: 'buy' });
            if (buy.missing || buy.partial || buy.production || buy.estimated) return null;
        }
        const coins = calculateSlotUpgradeCost(itemHrid, enhancementLevel, null);
        if (!(coins > 0)) return null;
        return { coins, side: coins === shop ? 'shop' : 'market' };
    }
    return shop > 0 ? { coins: shop, side: 'shop' } : null;
}

/** What one unit sells for before tax; null when it cannot be sold or nothing quotes it */
function sellPriceOf(piece) {
    const detail = dataManager.getInitClientData()?.itemDetailMap?.[piece.itemHrid];
    if (detail?.isTradable !== true) return null;
    const enhancementLevel = piece.enhancementLevel || 0;
    const sell = resolveItemPrice(piece.itemHrid, { context: 'profit', side: 'sell', enhancementLevel });
    if (sell.missing || sell.partial || sell.production || sell.estimated) return null;
    return typeof sell.price === 'number' ? sell.price : null;
}

const isThin = (itemHrid, enhancementLevel = 0) => {
    const volume = cachedDailyVolume(itemHrid, enhancementLevel);
    return Boolean(volume?.known && volume.unitsPerDay < THIN_PER_DAY);
};

/** A piece's stats at its level, by name, scaled as the equipment parser scales them; drink slots included */
function statsOf(itemHrid, enhancementLevel) {
    const detail = dataManager.getInitClientData()?.itemDetailMap?.[itemHrid];
    const scale = getEnhancementMultiplier(detail, enhancementLevel || 0);
    const stats = {};
    for (const [name, value] of Object.entries(detail?.equipmentDetail?.noncombatStats || {})) {
        stats[name] = value * scale;
    }
    const drinkSlots = detail?.equipmentDetail?.combatStats?.drinkSlots;
    if (drinkSlots) stats.drinkSlots = drinkSlots;
    return stats;
}

/** Whether `a` has at least what `b` has of everything */
const covers = (a, b) => Object.keys({ ...a, ...b }).every((name) => (a[name] || 0) >= (b[name] || 0));

/**
 * Whether a kit the plan does not price would take the piece over the one it wears: a better copy of the same item, or
 * one that is no worse at anything where neither has a fighting stat.
 */
function pureUpgrade(candidate, worn) {
    if (candidate.itemHrid === worn.itemHrid) return candidate.enhancementLevel >= worn.enhancementLevel;
    const combat = dataManager.getInitClientData()?.itemDetailMap?.[worn.itemHrid]?.equipmentDetail?.combatStats;
    if (Object.keys(combat || {}).some((name) => name !== 'drinkSlots')) return false;
    return covers(candidate.stats, statsOf(worn.itemHrid, worn.enhancementLevel));
}

/** The slots a piece in this slot pushes out of a kit */
function displacedSlots(slot) {
    if (slot === TWO_HAND) return [TWO_HAND, MAIN_HAND, OFF_HAND];
    return slot === MAIN_HAND || slot === OFF_HAND ? [slot, TWO_HAND] : [slot];
}

/**
 * The action types whose kit would put the piece on: the scheduled ones it improves, and every other kit holding a
 * piece those push out for which it is a plain upgrade. One skill's tool is worn by that skill alone.
 */
function wearersOf(state, types, candidate) {
    const { slot } = candidate;
    if (slot.endsWith('_tool')) {
        const own = types.filter((type) => slot === `/item_locations/${plannedSkillOf(type)}_tool`);
        return own.filter((type) => {
            const worn = state.kits[type].equipment[slot];
            return !worn || !covers(statsOf(worn.itemHrid, worn.enhancementLevel), candidate.stats);
        });
    }
    const improved = types.filter((type) => {
        if (!helpsSkill(candidate.itemHrid, plannedSkillOf(type))) return false;
        const worn = state.kits[type].equipment[slot];
        return !worn || !covers(statsOf(worn.itemHrid, worn.enhancementLevel), candidate.stats);
    });
    if (!improved.length) return [];

    const pushedOut = new Set();
    for (const type of improved) {
        const { equipment } = state.kits[type];
        for (const at of displacedSlots(slot)) {
            if (equipment[at]) pushedOut.add(pieceKey(equipment[at]));
        }
    }
    const others = Object.keys(state.kits).filter((type) => {
        if (improved.includes(type)) return false;
        const worn = state.kits[type].equipment[slot];
        return worn && pushedOut.has(pieceKey(worn)) && pureUpgrade(candidate, worn);
    });
    return [...improved, ...others];
}

/** Every piece the plan's skills could gain from, priced or not */
function gearCandidates(state, types, levels) {
    const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};
    const out = [];
    for (const [itemHrid, detail] of Object.entries(itemDetailMap)) {
        const slot = slotOf(detail);
        // A belt would leave the talisman bonuses scaled by the old one, so the state refuses it
        if (!slot || slot === BELT_LOCATION) continue;
        if (!types.some((type) => helpsSkill(itemHrid, plannedSkillOf(type)))) continue;
        const requires = (detail.equipmentDetail.levelRequirements || [])
            .filter((req) => req.skillHrid)
            .map(({ skillHrid, level }) => ({ skillHrid, level }));
        if (requires.some((req) => (levels.get(req.skillHrid) ?? 1) < req.level)) continue;
        // Gear that cannot be traded is bought from a shop or not at all
        if (detail.isTradable !== true && !shopCost(itemHrid)) continue;

        // +0 and every level the market lists
        const listed = Object.keys(marketAPI.marketData?.[itemHrid] || {}).map(Number);
        for (const enhancementLevel of new Set([0, ...listed])) {
            const quote = quotePiece(itemHrid, enhancementLevel, detail, isIronCow(state));
            // Without a market an Iron Cow is offered only what a shop has
            if (!quote && (enhancementLevel > 0 || isIronCow(state))) continue;
            const candidate = { itemHrid, enhancementLevel, slot, requires, quote };
            candidate.stats = statsOf(itemHrid, enhancementLevel);
            candidate.wearers = wearersOf(state, types, candidate);
            if (candidate.wearers.length) out.push(candidate);
        }
    }
    return out;
}

/** Whether `other` is at least as good as `candidate` in every way, and not the lesser of two equals */
function dominates(other, candidate) {
    if (other === candidate || other.slot !== candidate.slot || !other.quote || !candidate.quote) return false;
    if (other.quote.coins > candidate.quote.coins || !covers(other.stats, candidate.stats)) return false;
    if (!candidate.wearers.every((type) => other.wearers.includes(type))) return false;
    const level = (row, skillHrid) => row.requires.find((req) => req.skillHrid === skillHrid)?.level ?? 0;
    if (other.requires.some((req) => req.level > level(candidate, req.skillHrid))) return false;
    const equal = other.quote.coins === candidate.quote.coins && covers(candidate.stats, other.stats);
    return !equal || pieceKey(other) < pieceKey(candidate);
}

/** A piece's bill, from {@link quotePiece} */
function pieceCost(itemHrid, enhancementLevel, quote) {
    if (!quote) return { coins: null, known: false, lines: [] };
    const { coins, side } = quote;
    const thin = side === 'market' && isThin(itemHrid, enhancementLevel);
    return { coins, known: true, lines: [{ itemHrid, enhancementLevel, count: 1, unitPrice: coins, side, thin }] };
}

/**
 * What a piece on offer costs at the prices in force, under the rules it was offered by: `known: false` when nobody
 * sells one at them.
 * @param {{itemHrid: string, enhancementLevel: number}} piece
 * @returns {Object} A purchase's `cost`
 */
export function gearCost({ itemHrid, enhancementLevel = 0 }) {
    const detail = dataManager.getInitClientData()?.itemDetailMap?.[itemHrid];
    return pieceCost(itemHrid, enhancementLevel, detail ? quotePiece(itemHrid, enhancementLevel, detail) : null);
}

const gearId = ({ itemHrid, enhancementLevel }) => `gear:${itemHrid}:${enhancementLevel}`;

function gearPurchases(state, types, levels, excluded) {
    // Taken out first: what an unwanted piece beats is then on offer in its place
    const all = gearCandidates(state, types, levels).filter((candidate) => !excluded.has(gearId(candidate)));
    const kept = all.filter((candidate) => !all.some((other) => dominates(other, candidate)));

    return kept.map((candidate) => {
        const { itemHrid, enhancementLevel, slot, wearers, requires, quote } = candidate;
        const replaces = new Map();
        const add = (piece) => {
            if (piece && pieceKey(piece) !== pieceKey(candidate)) replaces.set(pieceKey(piece), piece);
        };
        for (const type of wearers) {
            const { equipment } = state.kits[type];
            for (const at of displacedSlots(slot)) add(equipment[at]);
        }
        // Another candidate bought first is what would be worn by then
        for (const other of kept) if (other.slot === slot) add(other);

        return {
            id: gearId(candidate),
            kind: 'gear',
            itemHrid,
            enhancementLevel,
            slot,
            wearers,
            requires,
            after: null,
            cost: pieceCost(itemHrid, enhancementLevel, quote),
            replaces: [...replaces.values()].map((piece) => ({
                itemHrid: piece.itemHrid,
                enhancementLevel: piece.enhancementLevel || 0,
                sellPrice: sellPriceOf(piece),
            })),
        };
    });
}

/** A room level's bill. A material nothing prices, or only the vendor's floor for, leaves the cost unknown */
function roomCost(state, materials) {
    const lines = [];
    let known = true;
    for (const { itemHrid, count } of materials) {
        if (itemHrid === COIN) {
            lines.push({ itemHrid, count });
            continue;
        }
        const shop = shopCost(itemHrid);
        let unitPrice = materialUnitPrice(itemHrid);
        let side = 'market';
        if (shop > 0 && (isIronCow(state) || !(unitPrice > 0) || shop <= unitPrice)) {
            unitPrice = shop;
            side = 'shop';
        } else if (!(unitPrice > 0) || vendorPricedNames([{ itemHrid, count }]).length) {
            known = false;
        }
        lines.push({ itemHrid, count, unitPrice, side, thin: side === 'market' && isThin(itemHrid) });
    }
    if (!known || !lines.length) return { coins: null, known: false, lines: [] };
    const coins = lines.reduce((sum, line) => sum + line.count * (line.itemHrid === COIN ? 1 : line.unitPrice), 0);
    return { coins, known: true, lines };
}

function roomPurchases(state, types, excluded) {
    const rooms = dataManager.getInitClientData()?.houseRoomDetailMap || {};
    const skills = new Set(types.map((type) => skillHridOf(plannedSkillOf(type))));
    const out = [];
    for (const [roomHrid, detail] of Object.entries(rooms)) {
        if (!skills.has(detail.skillHrid)) continue;
        const current = state.houseRooms[roomHrid] || 0;
        let after = null;
        for (let toLevel = current + 1; toLevel <= current + ROOM_STEPS; toLevel++) {
            const materials = detail.upgradeCostsMap?.[toLevel];
            if (!materials) break;
            const id = `room:${roomHrid}:${toLevel}`;
            // The levels after it need it
            if (excluded.has(id)) break;
            out.push({
                id,
                kind: 'room',
                roomHrid,
                toLevel,
                requires: [],
                after,
                cost: roomCost(state, materials),
            });
            after = id;
        }
    }
    return out;
}

/** Whether the state would take this purchase, now or once it has the level and the coins */
function offerable(state, purchase) {
    const before =
        purchase.kind === 'room'
            ? { ...state, houseRooms: { ...state.houseRooms, [purchase.roomHrid]: purchase.toLevel - 1 } }
            : state;
    const { problem } = purchaseOutcome(before, purchase);
    if (problem === 'unpriced') return !isIronCow(state);
    return problem === null || problem === 'level' || problem === 'coins';
}

/**
 * What the scheduled skills could buy inside the horizon: gear at the enhancement levels the market quotes, and the
 * next two levels of each skill's house room.
 *
 * A piece another offer beats on price and on every stat is left out, and so are belts, pieces already owned (see
 * `wearOwned`) and, for an Iron Cow, anything only the market has. A purchase with no price has `cost.known: false`
 * and is for the "could not price" list; a room's second level names the first in `after`.
 *
 * @param {AccountState} state - With its schedule set; no share, no purchases
 * @param {number} horizonHours
 * @param {Object} [options]
 * @param {Set<string>} [options.excluded] - Ids of what the player does not want: left out, and beating nothing
 * @returns {import('../../utils/account-state.js').Purchase[]} Sorted by id
 * @throws {Error} With `problem: 'character'` for a state of another character
 */
export function skillingPurchases(state, horizonHours, { excluded = new Set() } = {}) {
    assertLiveCharacter(state);
    const types = scheduledTypes(state);
    if (!types.length || !dataManager.getInitClientData()?.itemDetailMap) return [];
    const levels = reachableLevels(state, types, Math.max(0, horizonHours || 0), {});

    return [...gearPurchases(state, types, levels, excluded), ...roomPurchases(state, types, excluded)]
        .filter((purchase) => offerable(state, purchase))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
}

export default { skillingRates, skillingPurchases, skillingNotCounted };
