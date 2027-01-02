/**
 * The move list of the best-build search, and what a whole build costs to get.
 *
 * A move is `{name, key, apply(build)}`. `apply` changes the player DTO it is given and returns true, or returns
 * false and leaves it untouched: because it changes nothing, or because the build in hand (not the starting one)
 * could not be worn that way. `key` names what the move writes; every weapon and off-hand move shares `weapon`.
 *
 * Gear: every item of a slot the character can wear (its level requirements), with any combat stat; for the worn
 * weapon slot only the worn line (same style and element, a ★ only for a ★ plus the worn weapon's own ★). A piece
 * comes from a spare held copy or, in budget mode, a level the market lists within the budget: for another item the
 * listed levels either side of the worn one, for the worn item the next three listed above it. Nothing is priced
 * as enhanced by the player, and no resale is credited. Two-handed against main and off hand is only the items the
 * advisor's rows name and the ones held. Which abilities are worth offering is the advisor's answer.
 *
 * One drop rule, which cannot lose a winner: a purchase is left out when another piece for the same slot (the worn
 * one included) costs strictly less and every stat is at least as good. "At least as good" is higher or equal for
 * the stats that only help (`HIGHER_IS_BETTER`), and exactly equal for every other (attack interval and speeds,
 * haste, drink concentration, threat, procs, style, training). Held copies are never dropped. Evasion, armor and
 * resistance count as only helping: thorns, retaliation, parry and weaken fire on every attack, hit or miss
 * (`engine/combat-utilities.js`, `engine/combat-simulator.js`). The belt is searched like other gear, and the talismans
 * in it by `build-moves-talismans.js`, only for a character who has a combat talisman.
 *
 * Gear moves offered / dropped by the rule, per slot, summed over the ten built-in templates (2026-12-24 game data
 * and a market snapshot, budget 500M, nothing held): body 351/34, feet 333/30, legs 337/36, hands 259/38, charm
 * 257/34, off_hand 229/28, head 204/36, pouch 70/0, neck 60/9, earrings 11/40, ring 11/40; no weapon (none of the
 * templates' ★ weapon lines had a listing within that budget). Moves of every kind came to 363 to 403 a template.
 */

import dataManager from '../../core/data-manager.js';
import { resolveItemPrice } from '../../utils/profit-helpers.js';
import { getItemPrices } from '../../utils/market-data.js';
import { getCustomPrice } from '../settings/custom-price-overrides.js';
import { cannotBuy } from '../../utils/ironcow-valuation.js';
import { reservedElsewhere } from '../../utils/inventory-reservations.js';
import { maxEnhancementLevel } from '../../utils/game-maximums.js';
import {
    NO_SOLO_EFFECT_ABILITY_HRIDS,
    abilitySlotUnlocks,
    applyCandidateToDTO,
    buildOtherLoadoutClaims,
    explainUpgradeCost,
    drinkCapacity,
    generateCandidates,
    generateDrinkCandidates,
    getAbilityCombatStyle,
    getPlayerCombatStyle,
    isAbilityCompatible,
    meetsLevelRequirements,
    ownedAbilityLevel,
    sameWeaponElement,
    weaponStyleGroup,
} from './upgrade-advisor.js';
import {
    ABILITY_SLOT_COUNT,
    consistentAbilityOrders,
    moveAbilitySlot,
    zeroCooldownAbilities,
} from './ability-order.js';
import {
    addTalismanMoves,
    beltSlotsOf,
    createTalismanGuess,
    createTalismanOwnership,
    hasUnused,
    movablePieces,
    tidyTalismans,
} from './build-moves-talismans.js';
import { buildBuffDrinkPools, buildConsumablePools, restoreSignature } from './food-optimizer.js';
import { heldCopies, isSelfEnhancedItem } from './self-enhance-ladder.js';
import { beltRequirement } from '../talismans/try-belt.js';

const MAIN_HAND = '/equipment_types/main_hand';
const OFF_HAND = '/equipment_types/off_hand';
const TWO_HAND = '/equipment_types/two_hand';
const POUCH = '/equipment_types/pouch';
/** Carried through as worn unless the character has a combat talisman */
const BELT = '/equipment_types/belt';
/** One key for every hand slot, so a pair move collides with each single one. Not `hands`: that is the gloves */
const WEAPON_KEY = 'weapon';
const HAND_SLOTS = new Set([MAIN_HAND, OFF_HAND, TWO_HAND]);
const MARKETPLACE_LOCATION = '/item_locations/marketplace';
/** Food and drink slots a loadout has at most */
const CONSUMABLE_SLOTS = 3;
/** Listed levels of the worn piece itself offered above the worn one */
const WORN_LEVELS_AHEAD = 3;
/** What a food's threshold is multiplied by */
const THRESHOLD_FACTORS = [0.5, 1.6];
/** Row types of the equipment set that name another item. Its `enhancement` rows are priced as self-enhancing */
const GEAR_ROW_TYPES = new Set(['tier', 'cross_slot']);

/**
 * Combat stats where more is never worse for the objective. Anything not matched must be equal for one piece to
 * stand in for another: speed and haste change what is spent an hour, threat depends on the role, a proc or a
 * style is not a quantity.
 */
const HIGHER_IS_BETTER =
    /(Damage|Accuracy|Evasion|Resistance|Amplify|Penetration|Experience)$|^(armor|tenacity|maxHitpoints|maxManapoints|hpRegenPer10|mpRegenPer10|lifeSteal|manaLeech|criticalRate|combatDropRate|combatDropQuantity|combatRareFind|foodSlots|drinkSlots)$/;

/**
 * Every combat stat of a piece at a level, enhancement bonuses included.
 * @param {string} hrid - Item
 * @param {number} level - Enhancement level
 * @param {Object} gameData - Game data payload
 * @returns {Object} Stat → value
 */
function statsAt(hrid, level, gameData) {
    const detail = gameData.itemDetailMap?.[hrid]?.equipmentDetail;
    const multiplier = gameData.enhancementLevelTotalBonusMultiplierTable?.[level] || 0;
    const stats = { ...detail?.combatStats };
    for (const [key, bonus] of Object.entries(detail?.combatEnhancementBonuses || {})) {
        stats[key] = (stats[key] || 0) + multiplier * bonus;
    }
    return stats;
}

/** Whether every stat of `b` is matched or beaten by `a` */
const noBetter = (b, a) =>
    Object.keys({ ...a, ...b }).every((key) => {
        if (HIGHER_IS_BETTER.test(key)) return (a[key] || 0) >= (b[key] || 0);
        return JSON.stringify(a[key] || 0) === JSON.stringify(b[key] || 0);
    });

const short = (hrid) => String(hrid).split('/').pop();
const levelOf = (piece) => Math.max(0, Math.floor(Number(piece?.enhancementLevel) || 0));
const samePiece = (a, b) => a?.hrid === b?.hrid && levelOf(a) === levelOf(b);

/** The parts of a DTO the ledger prices, and the name of whose build it is */
const PRICED_FIELDS = new Set(['equipment', 'abilities', 'food', 'drinks', 'hrid']);

/**
 * How many food slots a loadout can use: one, plus the pouch's `foodSlots`, as the engine counts them
 * (`engine/player.js`). The advisor has `drinkCapacity` for drinks and nothing for food.
 * @param {Object} playerDTO - Player DTO
 * @param {Object} gameData - Game data payload
 * @returns {number} 1 to 3
 */
export function foodCapacity(playerDTO, gameData) {
    const pouch = playerDTO?.equipment?.[POUCH];
    if (!pouch?.hrid) return 1;
    const detail = gameData?.itemDetailMap?.[pouch.hrid]?.equipmentDetail;
    if (!detail) return CONSUMABLE_SLOTS;
    const multiplier = gameData?.enhancementLevelTotalBonusMultiplierTable?.[levelOf(pouch)] || 0;
    const extra = (detail.combatStats?.foodSlots || 0) + multiplier * (detail.combatEnhancementBonuses?.foodSlots || 0);
    return Math.max(1, Math.min(CONSUMABLE_SLOTS, Math.floor(1 + extra + 1e-9)));
}

/**
 * Under test-server rules an item whose cost differs from live has no price here.
 * @param {Object} gameData - Game data payload
 * @param {string} hrid - Item
 * @returns {boolean}
 */
function testRulesUnpriced(gameData, hrid) {
    const preview = gameData?.testRulesPreview;
    if (!preview) return false;
    return !(preview.costDivergent instanceof Set) || preview.costDivergent.has(hrid);
}

/**
 * The price of a piece at a level the market lists, or null. An empty ask side filled from the market value is
 * not a listing. A custom buy price replaces the figure of a listed level.
 * @param {string} hrid - Item
 * @param {number} level - Enhancement level
 * @param {Object} gameData - Game data payload
 * @returns {number|null}
 */
export function listedPrice(hrid, level, gameData) {
    if (isSelfEnhancedItem(hrid, gameData.itemDetailMap) || testRulesUnpriced(gameData, hrid)) return null;
    const prices = getItemPrices(hrid, level);
    if (!(prices?.ask > 0) || prices.askEstimated) return null;
    return getCustomPrice(hrid, level, 'buy') ?? prices.ask;
}

/** The book an ability is read from */
export const bookOf = (abilityHrid) => abilityHrid.replace('/abilities/', '/items/');

/**
 * Coins for the books that bring an ability to a level: as many as the advisor counts, at the price gear is bought
 * at (`listedPrice`), not at the advisor's own figure, which is halfway between the offers to buy and to sell.
 * @param {string} hrid - Ability
 * @param {number} level - Level wanted
 * @param {Object} gameData - Game data payload
 * @param {boolean} [isSelf=true] - Whether the live character's own books and level count
 * @returns {number|null} Null when unknown
 */
export function booksPrice(hrid, level, gameData, isSelf = true) {
    const row = { type: 'ability_swap', slot: 'ability_1', upgradeHrid: hrid, upgradeLevel: level };
    const books = explainUpgradeCost(row, gameData, isSelf)?.books?.books;
    if (!Number.isFinite(books)) return null;
    if (books <= 0) return 0;
    const price = listedPrice(bookOf(hrid), 0, gameData);
    return price == null ? null : price * books;
}

/**
 * Whether a food or coffee has a known price an hour can be costed from.
 * @param {string} hrid - Item
 * @param {Object} gameData - Game data payload
 * @returns {boolean}
 */
function hasRunningPrice(hrid, gameData) {
    if (testRulesUnpriced(gameData, hrid)) return false;
    const { price, custom, partial } = resolveItemPrice(hrid, { side: 'buy', context: 'profit' }) || {};
    if (partial || !Number.isFinite(price)) return false;
    return price > 0 || (price === 0 && custom === true);
}

/**
 * Put pieces on a build: a two-hander clears both hands, a main hand clears a two-hander, and an off hand never
 * goes beside a two-hander. A new pouch drops the food and coffee it has no slot for, as the game would.
 * @param {Object} build - Player DTO (mutated only when something changes)
 * @param {Array<[string, {hrid: string, enhancementLevel: number}]>} pieces - Slot and piece
 * @param {Object} gameData - Game data payload
 * @returns {boolean} False when nothing changes or the pieces cannot be worn on this build
 */
function wear(build, pieces, gameData) {
    const equipment = build.equipment || {};
    if (pieces.every(([slot, piece]) => samePiece(equipment[slot], piece))) return false;
    const writes = new Set(pieces.map(([slot]) => slot));
    if (writes.has(OFF_HAND) && !writes.has(MAIN_HAND) && equipment[TWO_HAND]?.hrid) return false;

    build.equipment = equipment;
    if (writes.has(TWO_HAND)) {
        delete equipment[MAIN_HAND];
        delete equipment[OFF_HAND];
    }
    if (writes.has(MAIN_HAND)) delete equipment[TWO_HAND];
    for (const [slot, piece] of pieces) equipment[slot] = { ...piece };

    if (writes.has(POUCH)) dropBeyondPouch(build, gameData);
    return true;
}

/**
 * Empty the food and drink slots the build's pouch does not give.
 * @param {Object} build - Player DTO (mutated)
 * @param {Object} gameData - Game data payload
 */
function dropBeyondPouch(build, gameData) {
    const food = foodCapacity(build, gameData);
    const drinks = drinkCapacity(build, gameData);
    if (build.food) build.food = build.food.map((entry, i) => (i < food ? entry : null));
    if (build.drinks) build.drinks = build.drinks.map((entry, i) => (i < drinks ? entry : null));
}

/**
 * The ordinary abilities of a bar, in casting order.
 * @param {Array<Object|null>} abilities - Ability slots
 * @returns {string[]}
 */
const castOrder = (abilities) =>
    abilities
        .slice(1)
        .filter(Boolean)
        .map((ability) => ability.hrid);

/**
 * Move list and cost ledger for one build.
 *
 * @param {Object} params
 * @param {Object} params.base - The starting player DTO; what it wears costs nothing
 * @param {Object} params.gameData - From `buildGameDataPayload`
 * @param {'owned'|'budget'} [params.mode='owned'] - Owned things only, or also purchases
 * @param {number} [params.budget=0] - Coins, in budget mode: a move needing a dearer purchase is not offered
 * @param {Array<Object>} [params.inventory] - `characterItems`; the live character's when omitted
 * @param {Array<Object>} [params.otherLoadouts] - `{dto, loadoutName, loadoutId}` of the other combat loadouts
 *   (never the one being searched): a spare copy one of them wears is not free
 * @param {boolean} [params.isSelf=true] - False for a build that is not the live character's: nothing is owned
 * @param {Array<Object>} [params.talismans] - Talismans owned; the live character's when omitted
 * @returns {{moves: Array<Object>, extraMoves: Array<Object>, guess: Function, costOf: (build: Object) => number, explainCost: (build: Object) => Object,
 *   dropped: string[], talismansSearched: boolean, mayWear: (build: Object) => boolean}} `dropped` names the gear moves the drop rule left out;
 *   `talismansSearched` says whether the belt and talismans are part of the moves; `mayWear` whether the character's
 *   levels allow the belt a build puts on. `moves` is the climb's list; `extraMoves` holds the belt and talisman
 *   changes tried after it, and `guess(build, objective)` ranks them before any is simulated
 */
export function buildMoves({
    base,
    gameData,
    mode = 'owned',
    budget = 0,
    inventory = null,
    otherLoadouts = null,
    isSelf = true,
    talismans = null,
}) {
    const start = structuredClone(base);
    start.equipment = start.equipment || {};
    const items = gameData?.itemDetailMap || {};
    const bag = isSelf ? (inventory ?? dataManager.getInventory?.() ?? []) : [];
    const claims = buildOtherLoadoutClaims(otherLoadouts);
    // An Iron Cow (or Iron Cow Mode) has no market to buy from, and `getItemPrices` answers it with a valuation, not a listing
    const canBuy = mode === 'budget' && budget > 0 && !(isSelf && cannotBuy());
    const listedLevelCap = maxEnhancementLevel(gameData);
    const inBag = bag.filter(
        (item) => item?.itemLocationHrid !== MARKETPLACE_LOCATION && (item?.count == null || item.count > 0)
    );
    const ownedHrids = new Set(inBag.map((item) => item.itemHrid));
    const hasTalismans = Boolean(gameData?.talismansEnabled);
    const ownTalismans = isSelf && hasTalismans ? (talismans ?? dataManager.getCharacterTalismans?.() ?? []) : [];
    const pieces = movablePieces(ownTalismans, gameData);
    const talismansSearched = pieces.size > 0;
    const ownership = createTalismanOwnership(start.talismans, ownTalismans);

    // A belt asks for a total level, which no build carries: the character's own, and unknown is not met
    const skills = isSelf ? dataManager.getSkills?.() || [] : [];
    const levels = Object.fromEntries(skills.map((skill) => [skill.skillHrid, skill.level]));
    const isBelt = (hrid) => items[hrid]?.equipmentDetail?.type === BELT;
    const beltAllowed = (hrid) => beltRequirement(hrid, items, levels).usable === true;
    /** The belt the start wears is never refused */
    const mayWearBelt = (hrid) => !hrid || hrid === start.equipment[BELT]?.hrid || beltAllowed(hrid);
    const mayWear = (build) => mayWearBelt(build?.equipment?.[BELT]?.hrid);

    // ---- Ledger -----------------------------------------------------------------------------------------------

    const heldAt = (hrid, level) =>
        heldCopies(hrid, bag)
            .filter((copy) => copy.level === level)
            .reduce((sum, copy) => sum + (copy.weight || 1), 0);

    /** Copies of a piece free to put into a slot the start does not already have it in */
    const spareOf = (hrid, level) => {
        const worn = Object.values(start.equipment).filter((p) => p?.hrid === hrid && levelOf(p) === level).length;
        const spokenFor = Math.max(worn, claims?.get(`${hrid}@${level}`) || 0);
        return Math.max(0, heldAt(hrid, level) - spokenFor - reservedElsewhere(hrid, level));
    };

    const startAbilityLevel = (hrid) =>
        (start.abilities || []).reduce((top, a) => (a?.hrid === hrid ? Math.max(top, a.level || 0) : top), 0);

    /** Coins for an ability's books at the books' listed price, 0 when held at the level, null unknown */
    const abilityCost = (hrid, level) => {
        if (startAbilityLevel(hrid) >= level || ownedAbilityLevel(hrid, isSelf) >= level) return 0;
        if (!canBuy) return null;
        return booksPrice(hrid, level, gameData, isSelf);
    };

    const restOf = (build) => {
        const rest = Object.keys(build || {}).filter((field) => !PRICED_FIELDS.has(field));
        return new Map(rest.map((field) => [field, JSON.stringify(build[field])]));
    };
    const startRest = restOf(start);

    const explainCost = (build) => {
        const lines = [];
        const unpriced = [];
        let coins = 0;

        // A house room, shrine, talisman, scroll or level the start does not have: never free, and no price here
        const rest = restOf(build);
        for (const field of new Set([...startRest.keys(), ...rest.keys()])) {
            if (startRest.get(field) === rest.get(field)) continue;
            // Talismans the character has are free to move; any other list has no price
            if (field === 'talismans' && hasTalismans && ownership.covers(build.talismans)) continue;
            unpriced.push(field);
        }

        const wanted = new Map();
        for (const [slot, piece] of Object.entries(build?.equipment || {})) {
            if (!piece?.hrid || samePiece(start.equipment[slot], piece)) continue;
            const key = `${piece.hrid}@${levelOf(piece)}`;
            const entry = wanted.get(key) || { hrid: piece.hrid, level: levelOf(piece), count: 0 };
            entry.count += 1;
            wanted.set(key, entry);
        }
        for (const { hrid, level, count } of wanted.values()) {
            if (isBelt(hrid) && !mayWearBelt(hrid)) {
                unpriced.push(`${hrid}@${level}`);
                continue;
            }
            const bought = count - Math.min(count, spareOf(hrid, level));
            if (!bought) continue;
            const price = canBuy ? listedPrice(hrid, level, gameData) : null;
            if (price == null) {
                unpriced.push(`${hrid}@${level}`);
                continue;
            }
            coins += price * bought;
            lines.push({ hrid, level, count: bought, coins: price * bought });
        }

        const seen = new Set();
        for (const ability of build?.abilities || []) {
            if (!ability?.hrid || seen.has(ability.hrid)) continue;
            seen.add(ability.hrid);
            const price = abilityCost(ability.hrid, ability.level || 0);
            if (price == null) unpriced.push(`${ability.hrid}@${ability.level || 0}`);
            else if (price > 0) {
                coins += price;
                const unit = listedPrice(bookOf(ability.hrid), 0, gameData);
                lines.push({ hrid: ability.hrid, level: ability.level, count: 1, coins: price, unit });
            }
        }

        const runningUnpriced = [...(build?.food || []), ...(build?.drinks || [])]
            .map((entry) => entry?.hrid)
            .filter((hrid, i, all) => hrid && all.indexOf(hrid) === i && !hasRunningPrice(hrid, gameData));

        const known = unpriced.length === 0;
        return { known, coins: known ? coins : null, lines, unpriced, runningUnpriced };
    };

    const costOf = (build) => {
        const { known, coins } = explainCost(build);
        return known ? coins : Infinity;
    };

    // ---- Moves ------------------------------------------------------------------------------------------------

    const moves = new Map();
    const add = (name, key, apply) => {
        if (!moves.has(name)) moves.set(name, { name, key, apply });
    };

    /**
     * Put the start's own ability, food or coffee back into its slot, triggers and all. What it would clash with
     * elsewhere on the bar takes the place it leaves.
     */
    const addWorn = (field, label, index, clashes, allowed = () => true) => {
        const entry = start[field][index];
        add(`${label}_${index}=worn`, `${label}_${index}`, (build) => {
            const list = build[field] || [];
            if (JSON.stringify(list[index]) === JSON.stringify(entry) || !allowed(build)) return false;
            while (list.length <= index) list.push(null);
            const other = list.findIndex((current, i) => i !== index && current && clashes(current));
            if (other >= 0) list[other] = list[index];
            list[index] = structuredClone(entry);
            build[field] = list;
            return true;
        });
    };
    /** A slot the start fills is open to it again only with a pouch that has it, or with the start's own pouch */
    const pouchAllows = (build, index, capacity) =>
        index < capacity(build, gameData) || samePiece(build.equipment?.[POUCH], start.equipment[POUCH]);

    // ---- Gear ----

    const twoHanded = Boolean(start.equipment[TWO_HAND]?.hrid);
    const weapon = start.equipment[TWO_HAND] || start.equipment[MAIN_HAND];
    const wearable = (hrid) => {
        const item = items[hrid];
        if (!item?.equipmentDetail) return false;
        return isBelt(hrid) ? mayWearBelt(hrid) : meetsLevelRequirements(item, start);
    };

    const listedLevels = new Map();
    const levelsListed = (hrid) => {
        if (!listedLevels.has(hrid)) {
            const levels = [];
            for (let level = 0; level <= listedLevelCap; level++) {
                const price = listedPrice(hrid, level, gameData);
                if (price != null && price <= budget) levels.push(level);
            }
            listedLevels.set(hrid, levels);
        }
        return listedLevels.get(hrid);
    };

    /**
     * The levels a piece is offered at in a slot: every spare copy held, then listed levels. For the worn item only
     * levels above the worn one (the next few listed); for another, the listed levels either side of the worn level.
     */
    const levelsFor = (slot, hrid) => {
        if (!wearable(hrid)) return [];
        const worn = start.equipment[slot];
        // An empty hand slot is measured against the weapon it takes over from
        const ref = levelOf(worn ?? (HAND_SLOTS.has(slot) ? weapon : null));
        const better = (level) => worn?.hrid !== hrid || level > ref;
        const levels = new Set();
        for (const copy of heldCopies(hrid, bag)) {
            if (better(copy.level) && spareOf(hrid, copy.level) > 0) levels.add(copy.level);
        }
        if (canBuy) {
            const listed = levelsListed(hrid);
            const bought =
                worn?.hrid === hrid
                    ? listed.filter(better).slice(0, WORN_LEVELS_AHEAD)
                    : [listed.filter((l) => l <= ref).pop(), listed.find((l) => l > ref)];
            for (const level of bought) if (level !== undefined) levels.add(level);
        }
        return [...levels].sort((a, b) => a - b);
    };

    const rows = generateCandidates(start, gameData, 'equipment', 0, 'increment', false, null, null, 0, null, null, 0, {
        isSelf,
    }).filter((row) => GEAR_ROW_TYPES.has(row.type));

    const beltHrids = new Set();
    /** The moves tried after the climb, from the build it arrives at: belts and talismans */
    const extras = new Map();
    const addExtra = (name, key, apply) => {
        if (!extras.has(name)) extras.set(name, { name, key, apply });
    };
    /** slot → item hrids the advisor's rows name or the character holds; the pair moves use only these */
    const targets = new Map();
    const target = (slot, hrid, into = targets) => {
        // Belts are no move of the climb: they are tried after it, with the talismans (`extraMoves`)
        if (slot === BELT) {
            if (talismansSearched) beltHrids.add(hrid);
            return;
        }
        if (!into.has(slot)) into.set(slot, new Set());
        into.get(slot).add(hrid);
    };

    const weaponItem = items[weapon?.hrid];
    /** The worn weapon's line: its style and element, and only the equivalent ★ (a ★ for a ★, plain for plain) */
    const sameLine = (hrid) => {
        const item = items[hrid];
        if (!weaponItem) return false;
        if (hrid.endsWith('_refined') !== weapon.hrid.endsWith('_refined') && hrid !== `${weapon.hrid}_refined`) {
            return false;
        }
        return (
            weaponStyleGroup(hrid, item) === weaponStyleGroup(weapon.hrid, weaponItem) &&
            sameWeaponElement(item, weaponItem)
        );
    };
    /** Whether an item could go in its slot on this build at all: it has a combat stat, and a weapon is in line */
    const candidateSlot = (hrid) => {
        const detail = items[hrid]?.equipmentDetail;
        const hasStats = [detail?.combatStats, detail?.combatEnhancementBonuses].some(
            (stats) => Object.keys(stats || {}).length > 0
        );
        if (!hasStats || !wearable(hrid)) return null;
        if ((detail.type === MAIN_HAND || detail.type === TWO_HAND) && !sameLine(hrid)) return null;
        return detail.type;
    };

    for (const [slot, worn] of Object.entries(start.equipment)) {
        if (worn?.hrid) target(slot, worn.hrid);
    }
    for (const row of rows) {
        if (row.addedSlots) {
            for (const [slot, piece] of Object.entries(row.addedSlots)) target(slot, piece.hrid);
        } else {
            target(row.slot, row.upgradeHrid);
        }
    }
    for (const hrid of ownedHrids) {
        const slot = candidateSlot(hrid);
        if (slot) target(slot, hrid);
    }

    // Everything else the market may sell for a slot. Not the other hand layout: that stays with `targets`
    const singles = new Map([...targets].map(([slot, hrids]) => [slot, new Set(hrids)]));
    const otherLayout = twoHanded ? [MAIN_HAND, OFF_HAND] : [TWO_HAND];
    if (canBuy) {
        for (const hrid of Object.keys(items)) {
            const slot = candidateSlot(hrid);
            if (slot && !otherLayout.includes(slot)) target(slot, hrid, singles);
        }
    }

    const gearName = (slot, hrid, level) => `${short(slot)}=${short(hrid)}+${level}`;
    /** Purchases the drop rule left out, by move name */
    const dropped = [];
    /** The belt moves, for the pairs with a talisman */
    const belts = [];
    /** A belt change, then what was put into slots the new belt does not have is taken out */
    const wearTidy = (build, worn_) => {
        if (!wear(build, worn_, gameData)) return false;
        tidyTalismans(build, start, gameData);
        return true;
    };
    for (const [slot, hrids] of [...singles, ...(beltHrids.size ? [[BELT, beltHrids]] : [])]) {
        // An off hand beside a two-hander, and a main hand without one, only come as a pair
        if (twoHanded && (slot === MAIN_HAND || slot === OFF_HAND)) continue;
        const options = [...hrids].flatMap((hrid) =>
            levelsFor(slot, hrid).map((level) => ({
                hrid,
                level,
                price: spareOf(hrid, level) > 0 ? 0 : listedPrice(hrid, level, gameData),
                stats: statsAt(hrid, level, gameData),
            }))
        );
        const worn = start.equipment[slot];
        const rivals = worn?.hrid
            ? [...options, { price: 0, stats: statsAt(worn.hrid, levelOf(worn), gameData) }]
            : options;
        for (const option of options) {
            const { hrid, level, price, stats } = option;
            const name = gearName(slot, hrid, level);
            if (price > 0 && rivals.some((rival) => rival.price < price && noBetter(stats, rival.stats))) {
                dropped.push(name);
                continue;
            }
            const piece = { hrid, enhancementLevel: level };
            if (slot === BELT) {
                addExtra(name, short(slot), (build) => wearTidy(build, [[slot, piece]]));
                belts.push({ name, hrid, wear: (build) => wear(build, [[slot, piece]], gameData) });
                continue;
            }
            add(name, HAND_SLOTS.has(slot) ? WEAPON_KEY : short(slot), (build) =>
                wear(build, [[slot, piece]], gameData)
            );
        }
    }
    if (twoHanded) {
        for (const main of targets.get(MAIN_HAND) || []) {
            for (const off of targets.get(OFF_HAND) || []) {
                for (const mainLevel of levelsFor(MAIN_HAND, main)) {
                    for (const offLevel of levelsFor(OFF_HAND, off)) {
                        const pieces = [
                            [MAIN_HAND, { hrid: main, enhancementLevel: mainLevel }],
                            [OFF_HAND, { hrid: off, enhancementLevel: offLevel }],
                        ];
                        add(
                            `${gearName(MAIN_HAND, main, mainLevel)}&${gearName(OFF_HAND, off, offLevel)}`,
                            WEAPON_KEY,
                            (build) => wear(build, pieces, gameData)
                        );
                    }
                }
            }
        }
    }
    // Back to what the start wears, so a search can give up a dear piece
    for (const [slot, worn] of Object.entries(start.equipment)) {
        if (!worn?.hrid || slot === BELT) continue;
        const pieces = [[slot, { hrid: worn.hrid, enhancementLevel: levelOf(worn) }]];
        // Beside a two-hander the off hand only goes back together with the main hand
        const main = slot === OFF_HAND ? start.equipment[MAIN_HAND] : null;
        const both = main?.hrid
            ? [...pieces, [MAIN_HAND, { hrid: main.hrid, enhancementLevel: levelOf(main) }]]
            : pieces;
        add(`${short(slot)}=worn`, HAND_SLOTS.has(slot) ? WEAPON_KEY : short(slot), (build) =>
            wear(build, build.equipment?.[TWO_HAND]?.hrid ? both : pieces, gameData)
        );
    }

    // A slot the start leaves empty can be emptied again
    for (const slot of new Set([...singles.keys(), ...targets.keys()])) {
        if (start.equipment[slot]?.hrid || slot === MAIN_HAND || slot === TWO_HAND) continue;
        add(`${short(slot)}=none`, slot === OFF_HAND ? WEAPON_KEY : short(slot), (build) => {
            if (!build.equipment?.[slot]?.hrid) return false;
            delete build.equipment[slot];
            if (slot === POUCH) dropBeyondPouch(build, gameData);
            return true;
        });
    }

    // Back to the start's belt, or to none
    if (talismansSearched) {
        const worn = start.equipment[BELT];
        if (worn?.hrid) {
            const piece = { hrid: worn.hrid, enhancementLevel: levelOf(worn) };
            addExtra(`${short(BELT)}=worn`, short(BELT), (build) => wearTidy(build, [[BELT, piece]]));
        } else if (belts.length) {
            addExtra(`${short(BELT)}=none`, short(BELT), (build) => {
                if (!build.equipment?.[BELT]?.hrid) return false;
                delete build.equipment[BELT];
                tidyTalismans(build, start, gameData);
                return true;
            });
        }
    }

    // ---- Abilities ----

    const weaponStyle = getPlayerCombatStyle(start, gameData);
    const startAbilities = start.abilities || [];

    const addAbility = (slot, hrid, fallbackLevel) => {
        // The worn ability in its own slot is `ability_N=worn`
        if (startAbilities[slot]?.hrid === hrid) return;
        const detail = gameData.abilityDetailMap?.[hrid];
        if (!detail || (slot === 0) !== Boolean(detail.isSpecialAbility)) return;
        // Owned at its own level: a level-up with books is not searched
        const level = ownedAbilityLevel(hrid, isSelf) || startAbilityLevel(hrid) || fallbackLevel;
        const price = abilityCost(hrid, level);
        if (price == null || price > (canBuy ? budget : 0)) return;
        add(`ability_${slot}=${short(hrid)}`, `ability_${slot}`, (build) => {
            const abilities = build.abilities || [];
            if (abilitySlotUnlocks(build, gameData)[slot] === false) return false;
            // Already on the bar, in this slot or another
            if (abilities.some((ability) => ability?.hrid === hrid)) return false;
            while (abilities.length <= slot) abilities.push(null);
            abilities[slot] = { hrid, level, triggers: null };
            build.abilities = abilities;
            return true;
        });
    };

    const swapRows = generateCandidates(
        start,
        gameData,
        'ability_swap',
        0,
        'increment',
        false,
        null,
        null,
        0,
        null,
        null,
        0,
        {
            isSelf,
            playerCount: 1,
        }
    ).filter((row) => row.type === 'ability_swap');
    for (const row of swapRows) {
        addAbility(Number(row.slot.split('_')[1]), row.upgradeHrid, row.upgradeLevel);
    }

    // Every learned ability that fits the weapon, into every open slot: the generator offers only the build
    // guide's abilities for a build it recognizes, and nothing for most empty slots
    const open = abilitySlotUnlocks(start, gameData);
    for (const [hrid, detail] of Object.entries(gameData.abilityDetailMap || {})) {
        if (!ownedAbilityLevel(hrid, isSelf)) continue;
        if (hrid === '/abilities/promote' || NO_SOLO_EFFECT_ABILITY_HRIDS.has(hrid)) continue;
        if (!isAbilityCompatible(getAbilityCombatStyle(detail), weaponStyle)) continue;
        for (let slot = 0; slot < ABILITY_SLOT_COUNT; slot++) {
            if (open[slot] !== false) addAbility(slot, hrid, 0);
        }
    }
    startAbilities.forEach((worn, slot) => {
        if (!worn?.hrid) return;
        addWorn('abilities', 'ability', slot, (other) => other.hrid === worn.hrid);
    });

    // A trigger set by hand can be given up for the game's default. The other way is `ability_N=worn`, and null to
    // the default written out would be the same fight. Every slot: casting order carries a trigger with its ability
    const handSet = (ability) => {
        if (!ability?.triggers) return false;
        const byDefault = gameData.abilityDetailMap?.[ability.hrid]?.defaultCombatTriggers || [];
        const read = (triggers) =>
            JSON.stringify(
                triggers.map((t) => [t.dependencyHrid, t.conditionHrid, t.comparatorHrid, Number(t.value) || 0])
            );
        return read(ability.triggers) !== read(byDefault);
    };
    if (startAbilities.some(handSet)) {
        for (let slot = 0; slot < ABILITY_SLOT_COUNT; slot++) {
            add(`ability_${slot}_triggers=default`, `ability_trigger_${slot}`, (build) => {
                if (!handSet(build.abilities?.[slot])) return false;
                build.abilities[slot] = { ...build.abilities[slot], triggers: null };
                return true;
            });
        }
    }

    // Casting order, one neighboring pair at a time
    const zeroCooldown = zeroCooldownAbilities(gameData);
    const orderAllowed = (order) =>
        consistentAbilityOrders(order, zeroCooldown).some((o) => o.join('|') === order.join('|'));
    for (let slot = 1; slot < ABILITY_SLOT_COUNT - 1; slot++) {
        add(`order_${slot}<>${slot + 1}`, 'order', (build) => {
            const abilities = build.abilities || [];
            if (!abilities[slot] || !abilities[slot + 1]) return false;
            const result = moveAbilitySlot(abilities, slot, 1, abilitySlotUnlocks(build, gameData));
            if (!result.moved || !orderAllowed(castOrder(result.abilities))) return false;
            build.abilities = result.abilities;
            return true;
        });
    }

    // ---- Food ----

    const startConsumables = new Set([...(start.food || []), ...(start.drinks || [])].map((entry) => entry?.hrid));
    const held = (hrid) => ownedHrids.has(hrid) || startConsumables.has(hrid);
    const priced = new Set([...buildConsumablePools(gameData).values()].flat().map((entry) => entry.hrid));
    const restoreOf = (hrid) => restoreSignature(items[hrid]?.consumableDetail);
    /** What a food restores, hp, mp or both, whether at once or over time */
    const poolOf = (hrid) => restoreOf(hrid)?.split('_')[0];
    /** The game takes one food of each kind: a second one pushes the first off the bar (measured 2026-12-28) */
    const sameKind = (one, other) => one === other || (restoreOf(one) !== null && restoreOf(one) === restoreOf(other));

    const foods = Object.entries(items)
        .filter(([hrid, item]) => {
            const detail = item?.consumableDetail;
            if (!detail || !(item.categoryHrid || '').includes('food') || !restoreOf(hrid)) return false;
            if (detail.usableInActionTypeMap && !detail.usableInActionTypeMap['/action_types/combat']) return false;
            return held(hrid) || (canBuy && priced.has(hrid));
        })
        .map(([hrid]) => hrid);

    for (let index = 0; index < CONSUMABLE_SLOTS; index++) {
        const worn = start.food?.[index];
        if (worn?.hrid) {
            const same = (other) => sameKind(other.hrid, worn.hrid);
            addWorn('food', 'food', index, same, (build) => pouchAllows(build, index, foodCapacity));
        }
        for (const hrid of foods) {
            if (worn?.hrid === hrid) continue;
            add(`food_${index}=${short(hrid)}`, `food_${index}`, (build) => {
                const food = build.food || [];
                const current = food[index];
                if (index >= foodCapacity(build, gameData) || current?.hrid === hrid) return false;
                if (food.some((entry, i) => i !== index && entry?.hrid && sameKind(entry.hrid, hrid))) return false;
                // Empty slots are filled in order, so the same bar is never searched twice
                if (!current && Array.from({ length: index }, (_, i) => food[i]).some((entry) => !entry)) return false;
                const keep = current?.triggers && poolOf(current.hrid) === poolOf(hrid);
                while (food.length < CONSUMABLE_SLOTS) food.push(null);
                food[index] = { hrid, triggers: keep ? structuredClone(current.triggers) : null };
                build.food = food;
                return true;
            });
        }
        for (const factor of THRESHOLD_FACTORS) {
            add(`food_${index}_threshold_x${factor}`, `food_trigger_${index}`, (build) => {
                const current = build.food?.[index];
                if (!current?.hrid || index >= foodCapacity(build, gameData)) return false;
                const triggers = structuredClone(
                    current.triggers ?? items[current.hrid]?.consumableDetail?.defaultCombatTriggers ?? []
                );
                const row = triggers.find((t) => /missing_(hp|mp)$/.test(t.conditionHrid || ''));
                const value = Math.round((row?.value || 0) * factor);
                if (!row || value === row.value) return false;
                row.value = value;
                build.food[index] = { ...current, triggers };
                return true;
            });
        }
    }

    // ---- Coffee ----

    // Asked with an empty bar, the generator names every drink the weapon and abilities can use, with its family
    const drinkRows = generateDrinkCandidates({ ...start, drinks: [null, null, null] }, gameData).filter(
        (row) => held(row.upgradeHrid) || (canBuy && hasRunningPrice(row.upgradeHrid, gameData))
    );
    const familyOf = new Map(
        [...buildBuffDrinkPools(gameData).values()].flat().map((entry) => [entry.hrid, entry.family])
    );
    for (let index = 0; index < CONSUMABLE_SLOTS; index++) {
        const worn = start.drinks?.[index];
        if (worn?.hrid) {
            const family = familyOf.get(worn.hrid);
            const same = (other) => other.hrid === worn.hrid || (family && familyOf.get(other.hrid) === family);
            addWorn('drinks', 'drink', index, same, (build) => pouchAllows(build, index, drinkCapacity));
        }
        for (const row of drinkRows) {
            if (worn?.hrid === row.upgradeHrid) continue;
            add(`drink_${index}=${short(row.upgradeHrid)}`, `drink_${index}`, (build) => {
                const drinks = build.drinks || [];
                const current = drinks[index];
                const capacity = drinkCapacity(build, gameData);
                if (index >= capacity || current?.hrid === row.upgradeHrid) return false;
                if (!current && Array.from({ length: index }, (_, i) => drinks[i]).some((entry) => !entry)) {
                    return false;
                }
                const candidate = {
                    ...row,
                    drinkIndex: index,
                    drinkCapacity: capacity,
                    currentHrid: current?.hrid || null,
                    fillsFreeDrinkSlot: !current,
                };
                try {
                    build.drinks = applyCandidateToDTO({ ...build, drinks }, candidate, gameData).drinks;
                } catch {
                    // Another drink of its family is on the bar
                    return false;
                }
                return true;
            });
        }
    }

    // A food or coffee slot can be emptied, the start's own included: it changes profit. An ability slot only
    // where the start has none
    for (const [field, label, count] of [
        ['abilities', 'ability', ABILITY_SLOT_COUNT],
        ['food', 'food', CONSUMABLE_SLOTS],
        ['drinks', 'drink', CONSUMABLE_SLOTS],
    ]) {
        for (let index = 0; index < count; index++) {
            const key = `${label}_${index}`;
            const worn = Boolean(start[field]?.[index]);
            const fills = [...moves.values()].some((entry) => entry.key === key);
            if (field === 'abilities' ? worn || !fills : !worn && !fills) continue;
            add(`${key}=none`, key, (build) => {
                if (!build[field]?.[index]) return false;
                build[field][index] = null;
                return true;
            });
        }
    }

    // ---- Talismans ----

    if (talismansSearched) addTalismanMoves({ start, gameData, pieces, ownership, belts, add: addExtra });
    // With every talisman already slotted and no belt to change to, nothing here can do anything
    const extraMoves =
        talismansSearched &&
        (belts.length || hasUnused(start.talismans, pieces, ownership, beltSlotsOf(start, gameData)));

    return {
        moves: [...moves.values()],
        extraMoves: extraMoves ? [...extras.values()] : [],
        guess: createTalismanGuess(gameData, getPlayerCombatStyle(start, gameData)),
        costOf,
        explainCost,
        dropped,
        talismansSearched,
        mayWear,
    };
}
