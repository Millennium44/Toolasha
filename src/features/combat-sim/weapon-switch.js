/**
 * Switch weapon (Combat Sim > Configure).
 *
 * Builds the kit a player would fight with after changing weapon style, prices the switch, and simulates the kits
 * side by side. Two questions it answers:
 *
 * - **Compare one weapon**: the player picks any main-hand or two-hand weapon; the current kit and the switched kit
 *   are simulated on the same seed, so the difference is the switch and not sampling noise.
 * - **Rank all weapon styles**: one kit per style the player could switch to (stab, slash, smash, bulwark, ranged,
 *   and magic by element), each simulated once on the same seed as the current kit.
 *
 * What switches with the weapon:
 * - the off hand, added for a one-hander and dropped for a two-hander;
 * - abilities whose style the new weapon cannot use, for the new style's (the style comes from game data:
 *   `abilityEffects[].combatStyleHrid` and a buff's `multiplierForSkillHrid`, read by `getAbilityCombatStyle`);
 * - gear whose offensive stats serve only another style (or another magic element), and a charm focused on
 *   another style's skill;
 * - coffees whose level buff only another style reads (`/buff_types/melee_level`, `ranged_level`, `magic_level`).
 *
 * Items come from the player's own copies first (the live character's inventory and worn gear; for anyone else only
 * what their build wears). Anything not held is the cheapest copy that fits and goes into the switch cost. How the
 * new pieces are matched is the Match mode ({@link MATCH_MODES}): the worn tier and enhancement ("Equivalent tier",
 * the default), the old kit's resale value ("Same total cost"), or the player's own copies with anything bought at
 * +0 ("Held, else +0").
 *
 * New abilities follow Match too: at the level of the ability replaced (or the one held, if higher) for Equivalent
 * tier; as high as an even share of what the budget leaves after the gear buys for Same total cost; the level held,
 * else Lv1, for Held. Books are counted from the game's XP table and each book's XP (`abilityBookDetail`).
 */

import {
    getAbilityCombatStyle,
    getPlayerCombatStyle,
    hasCombatStats,
    isAbilityCompatible,
    meetsLevelRequirements,
    offensiveStyles,
    weaponStyleGroup,
    computeMetrics,
} from './upgrade-advisor.js';
import { buildBuffDrinkPools } from './food-optimizer.js';
import { buildGuidePlan } from './build-guide.js';
import { seedSimPriceCache } from './combat-sim-adapter.js';
import { runSimulation, getMaxWorkers } from './combat-sim-runner.js';
import { TASK_DAMAGE_OFF } from './engine/task-damage-mode.js';
import { deriveSeed, randomSeed } from './engine/rng.js';
import { MARKETPLACE_LOCATION } from './self-enhance-ladder.js';
import { partyForZone } from './zone-party.js';
import { resolveItemPrice } from '../../utils/profit-helpers.js';
import { floorPriceAfterTax } from '../../utils/profit-constants.js';
import { maxEnhancementLevel } from '../../utils/game-maximums.js';
import { yieldToBrowser } from '../../utils/yield-to-browser.js';

export const MAIN_HAND = '/equipment_types/main_hand';
export const OFF_HAND = '/equipment_types/off_hand';
export const TWO_HAND = '/equipment_types/two_hand';
const CHARM = '/equipment_types/charm';
const WEAPON_SLOTS = [TWO_HAND, MAIN_HAND];

/** Longest stretch of kit building before the main thread is handed back to the page */
const BUILD_SLICE_MS = 12;

/**
 * A clock for long kit-building loops: the returned function yields to the browser once a slice has run longer than
 * `sliceMs`, and is free otherwise (so a hidden tab's throttled timers cost one wait per slice, not one per kit).
 * @param {number} [sliceMs]
 * @returns {Function} async () → void
 */
export function buildSlicer(sliceMs = BUILD_SLICE_MS) {
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    let start = now();
    return async () => {
        if (now() - start <= sliceMs) return;
        await yieldToBrowser();
        start = now();
    };
}

/** Every run this feature starts simulates at least this many hours (maintainer rule) */
export const MIN_SWITCH_HOURS = 100;

/** Trigger conditions that read only HP, MP or unit counts: true of any ability, so a swapped-in one keeps them */
const GENERIC_CONDITIONS = new Set([
    '/combat_trigger_conditions/current_hp',
    '/combat_trigger_conditions/current_mp',
    '/combat_trigger_conditions/missing_hp',
    '/combat_trigger_conditions/missing_mp',
    '/combat_trigger_conditions/number_of_active_units',
    '/combat_trigger_conditions/number_of_dead_units',
    '/combat_trigger_conditions/lowest_hp_percentage',
]);

/** The level buff each weapon family reads (engine/combat-unit.js: each style's damage uses its own level) */
const FAMILY_LEVEL_BUFF = {
    melee: '/buff_types/melee_level',
    ranged: '/buff_types/ranged_level',
    magic: '/buff_types/magic_level',
};

/** The skill a charm focuses for each family */
const FAMILY_SKILL = { melee: '/skills/melee', ranged: '/skills/ranged', magic: '/skills/magic' };

const STYLE_LABELS = {
    stab: 'Stab (melee)',
    slash: 'Slash (melee)',
    smash: 'Smash (melee)',
    bulwark: 'Bulwark',
    ranged: 'Ranged',
    magic: 'Magic',
};

/** Order the styles are listed in */
const STYLE_ORDER = [
    'stab',
    'slash',
    'smash',
    'bulwark',
    'ranged',
    'magic_fire',
    'magic_water',
    'magic_nature',
    'magic',
];

/**
 * The style group a weapon is ranked in: `weaponStyleGroup` (damage style, a bulwark apart), with magic split by
 * the element the weapon names, as the game groups its staves.
 * @param {string} hrid - Item hrid
 * @param {Object} item - From `itemDetailMap`
 * @returns {string} e.g. `slash`, `bulwark`, `magic_fire`, or `unknown`
 */
export function weaponStyleKey(hrid, item) {
    const group = weaponStyleGroup(hrid, item);
    if (group !== 'magic') return group;
    const element = String(item?.equipmentDetail?.combatStats?.damageType || '')
        .split('/')
        .pop();
    return element ? `magic_${element}` : 'magic';
}

/**
 * @param {string} key - From {@link weaponStyleKey}
 * @returns {string} A label for the style
 */
export function styleLabel(key) {
    if (STYLE_LABELS[key]) return STYLE_LABELS[key];
    if (String(key).startsWith('magic_')) {
        const element = key.slice(6);
        return `Magic (${element.charAt(0).toUpperCase()}${element.slice(1)})`;
    }
    return 'Unknown';
}

/**
 * @param {string} key - From {@link weaponStyleKey}
 * @param {string|null} [hand] - The weapon slot, for a row that stands for one hand of its style
 * @returns {string} e.g. `Slash (melee), two-handed`
 */
export function rowLabel(key, hand = null) {
    if (!hand) return styleLabel(key);
    return `${styleLabel(key)}, ${hand === TWO_HAND ? 'two-handed' : 'one-handed'}`;
}

/**
 * @param {string} key - From {@link weaponStyleKey}
 * @returns {'melee'|'ranged'|'magic'|null}
 */
export function styleFamily(key) {
    if (['stab', 'slash', 'smash', 'bulwark'].includes(key)) return 'melee';
    if (key === 'ranged') return 'ranged';
    if (String(key).startsWith('magic')) return 'magic';
    return null;
}

/**
 * The element a magic style names, as a damage type hrid, or null.
 * @param {string} key
 * @returns {string|null}
 */
function styleElement(key) {
    return String(key).startsWith('magic_') ? `/damage_types/${key.slice(6)}` : null;
}

/**
 * The style `isAbilityCompatible` reads for a weapon: a bulwark carries only defensive damage in the data, and
 * casts the melee abilities a mace does.
 * @param {Object} dto - Player DTO wearing the weapon
 * @param {Object} gameData
 * @param {string} key - The weapon's style key
 * @returns {string}
 */
function abilityStyleFor(dto, gameData, key) {
    if (key === 'bulwark') return 'smash';
    return getPlayerCombatStyle(dto, gameData);
}

/**
 * The level requirements a character misses for an item (to wear it) or an ability book (to learn from it), worded
 * for a greyed row.
 * @param {Object} item - From `itemDetailMap`
 * @param {Object} dto - Player DTO
 * @returns {string[]} e.g. `["Ranged 90 (has 60)"]`, empty when every requirement is met
 */
export function unmetRequirements(item, dto) {
    const out = [];
    const requirements = item?.equipmentDetail?.levelRequirements || item?.abilityBookDetail?.levelRequirements || [];
    for (const requirement of requirements) {
        const skill = String(requirement?.skillHrid || '')
            .split('/')
            .pop();
        if (!skill) continue;
        if (dto?.unknownLevels?.includes?.(`${skill}Level`)) continue;
        if (skill === 'intelligence' && dto?.intelligenceUnknown) continue;
        const level = Number(dto?.[`${skill}Level`]);
        if (Number.isFinite(level) && level < (requirement.level || 0)) {
            out.push(`${skill.charAt(0).toUpperCase()}${skill.slice(1)} ${requirement.level} (has ${level})`);
        }
    }
    return out;
}

/**
 * The weapon a build fights with.
 * @param {Object} dto - Player DTO
 * @param {Object} gameData
 * @returns {{slot: string, hrid: string, enhancementLevel: number, item: Object, styleKey: string}|null}
 */
export function currentWeapon(dto, gameData) {
    for (const slot of WEAPON_SLOTS) {
        const worn = dto?.equipment?.[slot];
        if (!worn?.hrid) continue;
        const item = gameData?.itemDetailMap?.[worn.hrid];
        return {
            slot,
            hrid: worn.hrid,
            enhancementLevel: worn.enhancementLevel || 0,
            item,
            styleKey: weaponStyleKey(worn.hrid, item),
        };
    }
    return null;
}

/**
 * Every weapon the game has that a build could switch to, wearable or not.
 * @param {Object} dto - Player DTO
 * @param {Object} gameData
 * @returns {Array<{hrid: string, name: string, slot: string, itemLevel: number, refined: boolean, styleKey: string,
 *   styleLabel: string, wearable: boolean, unmet: string[], isCurrent: boolean}>} By style, then item level
 */
export function listSwitchWeapons(dto, gameData) {
    const current = currentWeapon(dto, gameData);
    const out = [];
    for (const [hrid, item] of Object.entries(gameData?.itemDetailMap || {})) {
        const slot = item?.equipmentDetail?.type;
        if (slot !== MAIN_HAND && slot !== TWO_HAND) continue;
        if (!hasCombatStats(item)) continue;
        const styleKey = weaponStyleKey(hrid, item);
        if (styleKey === 'unknown') continue;
        const unmet = unmetRequirements(item, dto);
        out.push({
            hrid,
            name: item.name || hrid.split('/').pop(),
            slot,
            itemLevel: item.itemLevel || 0,
            refined: hrid.endsWith('_refined'),
            styleKey,
            styleLabel: styleLabel(styleKey),
            wearable: unmet.length === 0 && meetsLevelRequirements(item, dto),
            unmet,
            isCurrent: current?.hrid === hrid,
        });
    }
    const rank = (key) => {
        const at = STYLE_ORDER.indexOf(key);
        return at < 0 ? STYLE_ORDER.length : at;
    };
    out.sort(
        (a, b) =>
            rank(a.styleKey) - rank(b.styleKey) ||
            a.styleKey.localeCompare(b.styleKey) ||
            a.itemLevel - b.itemLevel ||
            a.name.localeCompare(b.name)
    );
    return out;
}

/**
 * The copies of items and the ability levels a player holds.
 *
 * The live character: their inventory and worn gear (`characterItems`, a listing on the market excluded) plus what
 * the build wears, and their learned abilities. Anyone else: only what their build wears and casts, since their
 * inventory and book bag are not known. Every copy can be taken once ({@link Holdings#take}), so one ring is never
 * put in two places and a stack of three is three copies.
 *
 * Only equipment is kept, and as a count per enhancement level, never one entry per unit: a character can hold coins
 * and materials in the trillions (a stack of 12T once froze the tab for minutes pushing one entry per coin).
 */
export class Holdings {
    /**
     * @param {Object} options
     * @param {Object} options.dto - The build being switched
     * @param {boolean} options.isSelf - Whether it is the live character's
     * @param {Array<Object>|null} [options.items] - `characterItems` (the live character only)
     * @param {Array<Object>|null} [options.abilities] - `characterAbilities` (the live character only)
     * @param {Object} [options.details] - `itemDetailMap`: an inventory row is kept only when it is equipment, or
     *   counted as ability books when it is a book
     */
    constructor({ dto, isSelf, items = null, abilities = null, details = null }) {
        this.known = Boolean(isSelf && Array.isArray(items));
        /** @type {Map<string, Map<number, number>>} hrid → enhancement level → copies held */
        this._copies = new Map();
        /** @type {Map<string, number>} book hrid → books in the bag (the live character only) */
        this._books = new Map();
        const add = (hrid, level, count = 1) => {
            if (!hrid || !(count > 0)) return;
            if (!this._copies.has(hrid)) this._copies.set(hrid, new Map());
            const byLevel = this._copies.get(hrid);
            const at = Math.max(0, Math.floor(Number(level) || 0));
            byLevel.set(at, (byLevel.get(at) || 0) + count);
        };
        if (this.known) {
            for (const row of items) {
                if (!row?.itemHrid) continue;
                if (row.itemLocationHrid === MARKETPLACE_LOCATION) continue;
                const count = row.count == null ? 1 : Math.floor(Number(row.count) || 0);
                if (!(count > 0)) continue;
                if (details?.[row.itemHrid]?.abilityBookDetail) {
                    this._books.set(row.itemHrid, (this._books.get(row.itemHrid) || 0) + count);
                    continue;
                }
                if (details && !details[row.itemHrid]?.equipmentDetail) continue;
                add(row.itemHrid, row.enhancementLevel, count);
            }
        }
        // What the build wears is the player's to keep or move, whether or not the inventory read says so (a
        // loadout or an edit can wear a copy the read does not list): counted where the read has no copy at that level
        for (const worn of Object.values(dto?.equipment || {})) {
            if (!worn?.hrid) continue;
            const level = worn.enhancementLevel || 0;
            if (!this._copies.get(worn.hrid)?.get(level)) add(worn.hrid, level);
        }

        /** @type {Map<string, number>} ability hrid → level held */
        this._abilities = new Map();
        /** @type {Map<string, number>} ability hrid → experience held (the live character's learned list only) */
        this._abilityXp = new Map();
        if (isSelf && Array.isArray(abilities)) {
            for (const entry of abilities) {
                const level = Math.floor(Number(entry?.level) || 0);
                if (!entry?.abilityHrid || level <= 0) continue;
                this._abilities.set(entry.abilityHrid, level);
                const xp = Number(entry.experience);
                if (Number.isFinite(xp) && xp >= 0) this._abilityXp.set(entry.abilityHrid, xp);
            }
        }
        for (const ability of dto?.abilities || []) {
            if (!ability?.hrid) continue;
            const level = Math.floor(Number(ability.level) || 0);
            if (level > (this._abilities.get(ability.hrid) || 0)) this._abilities.set(ability.hrid, level);
        }
    }

    /**
     * The enhancement levels at which a copy of an item is still free to take, best first (each level once).
     * @param {string} hrid
     * @returns {number[]}
     */
    levels(hrid) {
        const byLevel = this._copies.get(hrid);
        if (!byLevel) return [];
        return [...byLevel.entries()]
            .filter(([, count]) => count > 0)
            .map(([level]) => level)
            .sort((a, b) => b - a);
    }

    /**
     * A copy of these holdings, to build another kit from without the copies this one has taken.
     * @returns {Holdings}
     */
    clone() {
        const copy = Object.create(Holdings.prototype);
        Object.assign(copy, this);
        copy._copies = new Map([...this._copies].map(([hrid, byLevel]) => [hrid, new Map(byLevel)]));
        copy._abilities = new Map(this._abilities);
        copy._abilityXp = new Map(this._abilityXp);
        copy._books = new Map(this._books);
        return copy;
    }

    /**
     * Take the best free copy of an item, or the copy at one level.
     * @param {string} hrid
     * @param {number} [level] - A particular level; the best when omitted
     * @returns {number|null} The level taken, null when none is free
     */
    take(hrid, level) {
        const byLevel = this._copies.get(hrid);
        const at = level == null ? this.levels(hrid)[0] : level;
        if (at == null || !(byLevel?.get(at) > 0)) return null;
        byLevel.set(at, byLevel.get(at) - 1);
        return at;
    }

    /**
     * @param {string} hrid - Ability hrid
     * @returns {number} Level held, 0 when not held (or not known)
     */
    abilityLevel(hrid) {
        return this._abilities.get(hrid) || 0;
    }

    /**
     * @param {string} hrid - Ability hrid
     * @returns {number|null} Experience held toward the next level; null when not known (the level's floor applies)
     */
    abilityXp(hrid) {
        return this._abilityXp.has(hrid) ? this._abilityXp.get(hrid) : null;
    }

    /**
     * @param {string} hrid - Book item hrid
     * @returns {number} Books of it in the bag
     */
    books(hrid) {
        return this._books.get(hrid) || 0;
    }

    /** @returns {string[]} Abilities held */
    abilityHrids() {
        return [...this._abilities.keys()];
    }
}

/**
 * What a buy costs on the side the pricing mode buys on; null when nothing prices it. An estimate on the traded side
 * is not a price (the pricing-mode rule), so it is unpriced too.
 * @param {string} hrid
 * @param {number} level
 * @returns {number|null}
 */
export function defaultBuyPrice(hrid, level) {
    const read = resolveItemPrice(hrid, { enhancementLevel: level || 0, context: 'profit', side: 'buy' });
    if (read.missing || read.partial || read.estimated || !(read.price >= 0)) return null;
    return read.price;
}

/**
 * One unit's listing price on the side the pricing mode sells on, before tax; null when unpriced.
 * @param {string} hrid
 * @param {number} level
 * @returns {number|null}
 */
export function defaultSellPrice(hrid, level) {
    const read = resolveItemPrice(hrid, { enhancementLevel: level || 0, context: 'profit', side: 'sell' });
    if (read.missing || read.partial || read.estimated || !(read.price >= 0)) return null;
    return read.price;
}

/**
 * @param {string} abilityHrid
 * @returns {string} The ability's book (`/abilities/x` is read from `/items/x`)
 */
export function abilityBookHrid(abilityHrid) {
    return String(abilityHrid || '').replace('/abilities/', '/items/');
}

/**
 * How many books take an ability from what is held to a level, read from game data: the level XP table
 * (`levelExperienceTable`) and the book's XP per read (`abilityBookDetail.experienceGain`). An ability not held
 * (`fromLevel` 0) spends one book to learn it first. Books already in the bag are read, not bought.
 *
 * @param {string} abilityHrid
 * @param {Object} gameData
 * @param {Object} options
 * @param {number} options.fromLevel - Level held, 0 when not held
 * @param {number|null} [options.fromXp] - Experience held; null reads the level's floor from the table
 * @param {number} options.toLevel
 * @param {number} [options.heldBooks=0] - Books of this ability in the bag
 * @returns {number|null} Books to buy; null when game data does not say (no XP table or book XP)
 */
export function abilityBooks(abilityHrid, gameData, { fromLevel, fromXp = null, toLevel, heldBooks = 0 }) {
    if (toLevel <= fromLevel) return 0;
    let books = fromLevel > 0 ? 0 : 1;
    if (toLevel > 1) {
        const table = gameData?.levelExperienceTable;
        const perBook = Number(
            gameData?.itemDetailMap?.[abilityBookHrid(abilityHrid)]?.abilityBookDetail?.experienceGain
        );
        const target = Number(table?.[toLevel]);
        const start = fromLevel > 0 ? (fromXp ?? Number(table?.[fromLevel])) : Number(table?.[1] ?? 0);
        if (!(perBook > 0) || !Number.isFinite(target) || !Number.isFinite(start)) return null;
        books += Math.max(0, Math.ceil((target - start) / perBook));
    }
    return Math.max(0, books - Math.max(0, Math.floor(Number(heldBooks) || 0)));
}

/**
 * The highest level the game's XP table goes to.
 * @param {Object} gameData
 * @returns {number}
 */
function maxAbilityLevel(gameData) {
    const table = gameData?.levelExperienceTable;
    if (!table) return Infinity;
    const size = Array.isArray(table) ? table.length : Object.keys(table).length;
    return size > 1 ? size - 1 : Infinity;
}

/**
 * Whether a non-weapon piece fits a weapon family: it has no offensive stats or its offensive stats include the new
 * family (an all-style piece, the Philosopher's Necklace, fits every family), any elemental amplify it carries is the
 * new weapon's element (when that weapon names one), and a charm does not focus another family's skill.
 * @param {Object} item - From `itemDetailMap`
 * @param {string} family - `melee`, `ranged` or `magic`
 * @param {string|null} element - Damage type the new weapon names, or null
 * @returns {boolean}
 */
export function pieceFits(item, family, element) {
    const stats = item?.equipmentDetail?.combatStats || {};
    if (item?.equipmentDetail?.type === CHARM) {
        const focus = stats.focusTraining;
        const styleSkills = Object.values(FAMILY_SKILL);
        return !styleSkills.includes(focus) || focus === FAMILY_SKILL[family];
    }
    const styles = offensiveStyles(stats);
    if (styles.size > 0 && !styles.has(family)) return false;
    if (element) {
        const amps = {
            '/damage_types/fire': stats.fireAmplify || 0,
            '/damage_types/water': stats.waterAmplify || 0,
            '/damage_types/nature': stats.natureAmplify || 0,
        };
        const other = Object.entries(amps).some(([type, amount]) => type !== element && amount > 0);
        if (other && !(amps[element] > 0)) return false;
    }
    return true;
}

/**
 * Whether a piece serves the new family (rather than merely not clashing with it).
 * @param {Object} item
 * @param {string} family
 * @returns {boolean}
 */
function pieceServes(item, family) {
    const stats = item?.equipmentDetail?.combatStats || {};
    if (item?.equipmentDetail?.type === CHARM) return stats.focusTraining === FAMILY_SKILL[family];
    return offensiveStyles(stats).has(family);
}

/**
 * The cheapest copy of the best item in `options`: highest item level first, then the cheapest buy price (an
 * unpriced one last, so a priced copy of the same tier wins).
 * @param {Array<{hrid: string, item: Object}>} options
 * @param {Function} buyPrice - (hrid, level) → number|null
 * @returns {{hrid: string, item: Object}|null}
 */
function cheapestOfBest(options, buyPrice) {
    if (!options.length) return null;
    const top = Math.max(...options.map((o) => o.item.itemLevel || 0));
    const tier = options.filter((o) => (o.item.itemLevel || 0) === top);
    const priced = tier.map((o) => ({ ...o, price: buyPrice(o.hrid, 0) }));
    priced.sort(
        (a, b) =>
            (a.price == null) - (b.price == null) || (a.price ?? 0) - (b.price ?? 0) || a.hrid.localeCompare(b.hrid)
    );
    return priced[0];
}

/**
 * The best held copy among `hrids`: highest item level, then highest enhancement.
 * @param {string[]} hrids
 * @param {Object} details - itemDetailMap
 * @param {Holdings} holdings
 * @returns {{hrid: string, level: number}|null}
 */
function bestHeld(hrids, details, holdings) {
    let best = null;
    for (const hrid of hrids) {
        const levels = holdings.levels(hrid);
        if (!levels.length) continue;
        const itemLevel = details[hrid]?.itemLevel || 0;
        if (!best || itemLevel > best.itemLevel || (itemLevel === best.itemLevel && levels[0] > best.level)) {
            best = { hrid, level: levels[0], itemLevel };
        }
    }
    return best ? { hrid: best.hrid, level: best.level } : null;
}

/**
 * The same tier of another family's drink: Ranged Coffee for Magic Coffee, Super Ranged for Super Magic.
 * @param {string} hrid - The drink worn
 * @param {string} family - The new weapon family
 * @param {Map} pools - From `buildBuffDrinkPools`
 * @returns {{swap: boolean, entry?: Object}} `swap` false when the drink is not another family's
 */
function drinkForFamily(hrid, family, pools) {
    const styleBuffs = Object.values(FAMILY_LEVEL_BUFF);
    for (const pool of pools.values()) {
        const at = pool.findIndex((entry) => entry.hrid === hrid);
        if (at < 0) continue;
        const buffs = pool[at].buffTypes || [];
        const styleBuff = buffs.find((type) => styleBuffs.includes(type));
        if (!styleBuff || styleBuff === FAMILY_LEVEL_BUFF[family]) return { swap: false };
        const unique = pool[at].family;
        const target = [...pools.values()].find((other) =>
            other.some((entry) => (entry.buffTypes || []).includes(FAMILY_LEVEL_BUFF[family]))
        );
        if (!target?.length) return { swap: true, unique, entry: null };
        return { swap: true, unique, entry: target[Math.min(at, target.length - 1)] };
    }
    return { swap: false };
}

/** The slug a trigger condition names an ability or a drink by */
function conditionSlug(hrid) {
    return String(hrid || '')
        .split('/')
        .pop();
}

/**
 * Whether a trigger set names nothing but HP, MP and unit counts (so it applies to any ability).
 * @param {Array<Object>|null} triggers
 * @returns {boolean}
 */
function genericTriggers(triggers) {
    return (triggers || []).every((row) => GENERIC_CONDITIONS.has(row?.conditionHrid));
}

/** How the new style's weapon and the gear that comes with it are chosen */
export const MATCH_MODES = ['equivalent', 'budget', 'held'];

export const MATCH_LABELS = {
    equivalent: 'Equivalent tier',
    budget: 'Same total cost',
    held: 'Held, else +0',
};

/** How far over the old kit's value a "Same total cost" kit may go and still count as roughly the same */
export const BUDGET_TOLERANCE = 0.1;

/**
 * A buy-price reader that reads each (item, level) once: a budget search prices the same pieces at every level.
 * @param {Function} read - (hrid, level) → number|null
 * @returns {Function}
 */
export function memoPrice(read) {
    const cache = new Map();
    return (hrid, level) => {
        const key = `${hrid}|${level || 0}`;
        if (!cache.has(key)) cache.set(key, read(hrid, level || 0));
        return cache.get(key);
    };
}

/**
 * Choose one piece for a slot under a Match mode.
 *
 * - `held`: the best copy held (highest item level, then enhancement); else the cheapest piece of the highest tier
 *   not above the reference, ★ only for a ★ reference, bought at +0.
 * - `equivalent`: the nearest item level to the reference, ★ for ★ and plain for plain, at `level` (the worn
 *   piece's enhancement): a copy held at exactly that level, else the cheapest of that tier bought at that level.
 * - `budget`: the same tier rule at the level the budget search is trying; a held copy at that level or higher is
 *   used (free), else bought at that level.
 *
 * @param {string[]} candidates - Item hrids that fit the slot and the new style
 * @param {Object} ctx
 * @param {string} ctx.match
 * @param {number} ctx.level - Target enhancement (equivalent, budget)
 * @param {{itemLevel: number, refined: boolean}|null} ctx.ref - The piece being matched
 * @param {Object} ctx.details - itemDetailMap
 * @param {Holdings} ctx.holdings
 * @param {Function} ctx.buyPrice
 * @param {Function} [ctx.prefer] - hrid → boolean; preferred candidates are tried first when any exist
 * @returns {{hrid: string, level: number, held: boolean}|null} Taken from holdings when held
 */
export function pickPiece(candidates, ctx) {
    const { match, level = 0, ref, details, holdings, buyPrice, prefer } = ctx;
    if (!candidates.length) return null;
    const preferred = prefer ? candidates.filter(prefer) : [];
    const pool = preferred.length ? preferred : candidates;

    if (match === 'held') {
        const held = bestHeld(pool, details, holdings) || bestHeld(candidates, details, holdings);
        if (held) {
            holdings.take(held.hrid, held.level);
            return { hrid: held.hrid, level: held.level, held: true };
        }
        let buyable = pool;
        if (ref) {
            const parity = buyable.filter((hrid) => hrid.endsWith('_refined') === ref.refined);
            buyable = (parity.length ? parity : buyable).filter(
                (hrid) => (details[hrid]?.itemLevel || 0) <= ref.itemLevel
            );
        }
        const pick = cheapestOfBest(
            buyable.map((hrid) => ({ hrid, item: details[hrid] })),
            buyPrice
        );
        return pick ? { hrid: pick.hrid, level: 0, held: false } : null;
    }

    // Equivalent tier (and the budget search): ★ for ★, plain for plain, the nearest item level
    const refined = Boolean(ref?.refined);
    const parity = pool.filter((hrid) => hrid.endsWith('_refined') === refined);
    const sameKind = parity.length ? parity : pool;
    const target = ref ? ref.itemLevel : Math.max(...sameKind.map((hrid) => details[hrid]?.itemLevel || 0));
    const distance = (hrid) => Math.abs((details[hrid]?.itemLevel || 0) - target);
    const nearest = Math.min(...sameKind.map(distance));
    // On a tie between a tier above and below, the higher one
    const tierLevels = sameKind.filter((hrid) => distance(hrid) === nearest).map((h) => details[h]?.itemLevel || 0);
    const tierLevel = Math.max(...tierLevels);
    const tier = sameKind.filter((hrid) => (details[hrid]?.itemLevel || 0) === tierLevel);
    for (const hrid of tier) {
        const levels = holdings.levels(hrid);
        const usable =
            match === 'budget' ? levels.find((held) => held >= level) : levels.find((held) => held === level);
        if (usable != null) {
            holdings.take(hrid, usable);
            return { hrid, level: usable, held: true };
        }
    }
    const priced = tier.map((hrid) => ({ hrid, price: buyPrice(hrid, level) }));
    priced.sort(
        (a, b) =>
            (a.price == null) - (b.price == null) || (a.price ?? 0) - (b.price ?? 0) || a.hrid.localeCompare(b.hrid)
    );
    return { hrid: priced[0].hrid, level, held: false };
}

/**
 * Build the kit a player fights with after switching to one weapon, under one Match mode.
 *
 * @param {Object} dto - The build now (equipment keyed by `/equipment_types/...`)
 * @param {string} weaponHrid - The weapon to switch to (kept as picked)
 * @param {Object} gameData - Game data payload
 * @param {Object} options
 * @param {Holdings} options.holdings - What the player holds (consumed as pieces are taken)
 * @param {string} [options.match='equivalent'] - One of {@link MATCH_MODES}
 * @param {number} [options.level=0] - The enhancement the budget search is trying (budget only)
 * @param {Function} [options.buyPrice] - (hrid, level) → number|null, for picking the cheapest copy
 * @param {boolean} [options.gearFollowsWeapon=false] - Match the off hand and style gear to the new weapon's item level
 *   and kind (Compare one weapon) instead of each worn piece's own
 * @returns {Object} `{ok, reason?, dto, weapon, offHand, gear, abilities, drinks, triggerResets, buys, learns, sells,
 *   notes, match}`. `ok` false with a reason (`same_weapon`, `unknown_weapon`, `unwearable`) builds nothing
 */
export function buildSwitchedKit(dto, weaponHrid, gameData, options = {}) {
    const { holdings, match = 'equivalent', buyPrice = defaultBuyPrice, gearFollowsWeapon = false } = options;
    const details = gameData?.itemDetailMap || {};
    const item = details[weaponHrid];
    const slot = item?.equipmentDetail?.type;
    if (!item || (slot !== MAIN_HAND && slot !== TWO_HAND)) return { ok: false, reason: 'unknown_weapon' };
    const styleKey = weaponStyleKey(weaponHrid, item);
    const family = styleFamily(styleKey);
    if (!family) return { ok: false, reason: 'unknown_weapon' };
    const unmet = unmetRequirements(item, dto);
    if (unmet.length || !meetsLevelRequirements(item, dto)) return { ok: false, reason: 'unwearable', unmet };
    const current = currentWeapon(dto, gameData);
    if (current?.hrid === weaponHrid) return { ok: false, reason: 'same_weapon' };
    // The level each piece is matched at: the worn piece's own (equivalent), the one the budget search tries
    const levelOf = (wornLevel) => (match === 'budget' ? options.level || 0 : wornLevel || 0);

    const element = styleElement(styleKey);
    const out = structuredClone(dto);
    out.equipment = { ...(out.equipment || {}) };
    const buys = [];
    const sells = [];
    const notes = [];
    const gear = [];
    const leave = (worn, role) => {
        if (worn?.hrid) sells.push({ hrid: worn.hrid, level: worn.enhancementLevel || 0, role });
    };
    const pickCtx = (ref, level, prefer) => ({ match, level, ref, details, holdings, buyPrice, prefer });

    // Everything worn that stays where it is keeps its copy: taken first, so a spare is never counted twice
    for (const worn of Object.values(dto.equipment || {})) {
        if (worn?.hrid) holdings.take(worn.hrid, worn.enhancementLevel || 0);
    }

    // The weapon, as picked: the Match mode decides only its level and whether a held copy is used
    const weaponPick = pickPiece([weaponHrid], pickCtx(null, levelOf(current?.enhancementLevel)));
    const weapon = { hrid: weaponHrid, slot, level: weaponPick.level, held: weaponPick.held };
    if (!weapon.held) buys.push({ hrid: weaponHrid, level: weapon.level, role: 'weapon' });
    for (const old of WEAPON_SLOTS) {
        if (out.equipment[old]?.hrid) leave(out.equipment[old], 'weapon');
        out.equipment[old] = null;
    }
    out.equipment[slot] = { hrid: weaponHrid, enhancementLevel: weapon.level };

    // The off hand: dropped for a two-hander, kept or added for a one-hander
    const wornOff = dto.equipment?.[OFF_HAND];
    let offHand;
    if (slot === TWO_HAND) {
        if (wornOff?.hrid) {
            leave(wornOff, 'off hand');
            offHand = { action: 'dropped', hrid: wornOff.hrid, level: wornOff.enhancementLevel || 0 };
        } else {
            offHand = { action: 'none' };
        }
        out.equipment[OFF_HAND] = null;
    } else if (wornOff?.hrid && pieceFits(details[wornOff.hrid], family, element)) {
        offHand = { action: 'kept', hrid: wornOff.hrid, level: wornOff.enhancementLevel || 0, held: true };
        out.equipment[OFF_HAND] = { ...wornOff };
    } else {
        if (wornOff?.hrid) leave(wornOff, 'off hand');
        const fitting = Object.entries(details)
            .filter(
                ([hrid, d]) =>
                    d?.equipmentDetail?.type === OFF_HAND &&
                    hasCombatStats(d) &&
                    meetsLevelRequirements(d, dto) &&
                    pieceFits(d, family, element) &&
                    (d.itemLevel || 0) <= (item.itemLevel || 0) &&
                    hrid !== wornOff?.hrid
            )
            .map(([hrid]) => hrid);
        // Matched against the off hand worn, or the new weapon's tier when none was (or when gear follows the weapon)
        const ref =
            wornOff?.hrid && !gearFollowsWeapon
                ? { itemLevel: details[wornOff.hrid]?.itemLevel || 0, refined: wornOff.hrid.endsWith('_refined') }
                : { itemLevel: item.itemLevel || 0, refined: weaponHrid.endsWith('_refined') };
        const level = levelOf(wornOff?.hrid ? wornOff.enhancementLevel : weapon.level);
        const pick = pickPiece(
            fitting,
            pickCtx(ref, level, (hrid) => pieceServes(details[hrid], family))
        );
        if (pick) {
            offHand = { action: wornOff ? 'swapped' : 'added', ...pick };
            if (!pick.held) buys.push({ hrid: pick.hrid, level: pick.level, role: 'off hand' });
            out.equipment[OFF_HAND] = { hrid: pick.hrid, enhancementLevel: pick.level };
        } else {
            offHand = { action: wornOff ? 'dropped' : 'none' };
            out.equipment[OFF_HAND] = null;
            notes.push('No off hand that fits this weapon can be worn: the slot is left empty.');
        }
    }

    // Gear that serves only another style (or another element), and a charm focused on another style's skill
    for (const [gearSlot, worn] of Object.entries(dto.equipment || {})) {
        if (!worn?.hrid || WEAPON_SLOTS.includes(gearSlot) || gearSlot === OFF_HAND) continue;
        const wornItem = details[worn.hrid];
        if (!wornItem || pieceFits(wornItem, family, element)) continue;
        const fitting = Object.entries(details)
            .filter(
                ([hrid, d]) =>
                    d?.equipmentDetail?.type === gearSlot &&
                    hrid !== worn.hrid &&
                    meetsLevelRequirements(d, dto) &&
                    pieceFits(d, family, element) &&
                    // A skilling charm (Cooking, Milking) focuses no combat skill: no fight can feel it
                    (hasCombatStats(d) || (gearSlot === CHARM && Boolean(d.equipmentDetail.combatStats?.focusTraining)))
            )
            .map(([hrid]) => hrid);
        const ref = gearFollowsWeapon
            ? { itemLevel: item.itemLevel || 0, refined: weaponHrid.endsWith('_refined') }
            : { itemLevel: wornItem.itemLevel || 0, refined: worn.hrid.endsWith('_refined') };
        // Pieces that serve the new style first; one that merely fits (no offensive stats) when none does
        const serving = (hrid) => pieceServes(details[hrid], family);
        const to = pickPiece(fitting, pickCtx(ref, levelOf(worn.enhancementLevel), serving));
        if (to) {
            if (!to.held) buys.push({ hrid: to.hrid, level: to.level, role: 'gear' });
            leave(worn, 'gear');
            out.equipment[gearSlot] = { hrid: to.hrid, enhancementLevel: to.level };
            gear.push({ slot: gearSlot, from: { hrid: worn.hrid, level: worn.enhancementLevel || 0 }, to });
        } else {
            gear.push({ slot: gearSlot, from: { hrid: worn.hrid, level: worn.enhancementLevel || 0 }, to: null });
            notes.push(`${wornItem.name || worn.hrid} serves another style and nothing that fits can be worn: kept.`);
        }
    }
    // Abilities the new weapon's style cannot use, for the new style's
    const newStyle = abilityStyleFor(out, gameData, styleKey);
    const abilityDetails = gameData?.abilityDetailMap || {};
    // An ability hits with its own combat style's stats (engine CombatUtilities.processAttack reads the effect's
    // `combatStyleHrid`), so a slash ability on a spear swings with no weapon behind it: a melee sub-style is locked
    // to the weapon of that sub-style, stricter than the advisor's `isAbilityCompatible`, which lets any melee
    // ability go with any melee weapon
    const compatible = (hrid) => {
        const detail = abilityDetails[hrid];
        if (!detail) return false;
        const style = getAbilityCombatStyle(detail);
        if (['stab', 'slash', 'smash'].includes(style)) return style === newStyle;
        return isAbilityCompatible(style, newStyle);
    };
    const bar = Array.isArray(out.abilities) ? out.abilities.map((a) => (a ? { ...a } : a)) : [];
    const onBar = new Set(bar.filter((a) => a?.hrid).map((a) => a.hrid));
    // The guide's set for the new weapon's archetype comes first, then whatever else the player holds
    const plan = buildGuidePlan(out, gameData);
    const guideOrder = plan ? [...plan.memberOf.keys()] : [];
    const abilities = [];
    const learns = [];
    const dropped = [];
    const topLevel = maxAbilityLevel(gameData);
    bar.forEach((ability, index) => {
        if (!ability?.hrid || compatible(ability.hrid)) return;
        const special = index === 0;
        const fits = (hrid) =>
            !onBar.has(hrid) && compatible(hrid) && Boolean(abilityDetails[hrid]?.isSpecialAbility) === special;
        const heldPick = [
            ...guideOrder.filter((hrid) => fits(hrid) && holdings.abilityLevel(hrid) > 0),
            ...holdings
                .abilityHrids()
                .filter((hrid) => fits(hrid) && !guideOrder.includes(hrid))
                .sort((a, b) => holdings.abilityLevel(b) - holdings.abilityLevel(a)),
        ][0];
        // A book cannot be read below its Intelligence level, so an ability not held is offered only when it can be
        const unlearnable = (hrid) => unmetRequirements(details[abilityBookHrid(hrid)], dto);
        const wanted = heldPick ? [] : guideOrder.filter(fits);
        const learnPick = wanted.find((hrid) => !unlearnable(hrid).length);
        const pick = heldPick || learnPick;
        dropped.push(ability.hrid);
        const from = { hrid: ability.hrid, level: ability.level || 0 };
        if (!pick) {
            bar[index] = null;
            abilities.push({ slot: index, from, to: null });
            const slotName = index === 0 ? 'Special' : index;
            const why = wanted
                .map((hrid) => `${abilityDetails[hrid]?.name || hrid} needs ${unlearnable(hrid).join(', ')}`)
                .join('; ');
            notes.push(
                (why
                    ? `No ${styleLabel(styleKey)} ability for slot ${slotName} can be learned yet (${why}): `
                    : `No ${styleLabel(styleKey)} ability fits slot ${slotName}: `) +
                    `${abilityDetails[ability.hrid]?.name || ability.hrid} is taken off and the slot left empty.`
            );
            return;
        }
        onBar.add(pick);
        const held = Boolean(heldPick);
        const heldLevel = holdings.abilityLevel(pick);
        // Held, else +0 and the budget's starting point: the level held, else Lv1 for one book. Equivalent tier: the
        // level of the ability replaced (a slot with none, the average of the kit's others), or the held one if higher
        let level = held ? heldLevel : 1;
        if (match === 'equivalent') {
            let ref = Math.floor(Number(from.level) || 0);
            if (ref <= 0) {
                const others = (dto.abilities || [])
                    .filter((a, i) => i !== index && a?.hrid && a.level > 0)
                    .map((a) => a.level);
                ref = others.length ? Math.round(others.reduce((sum, l) => sum + l, 0) / others.length) : 1;
                notes.push(
                    `${abilityDetails[pick]?.name || pick} replaces an ability with no level: simulated at ` +
                        `Lv${ref}, the average of the kit's other abilities.`
                );
            }
            level = Math.min(topLevel, Math.max(ref, heldLevel, 1));
        }
        const fromXp = holdings.abilityXp(pick);
        const heldBooks = holdings.books(abilityBookHrid(pick));
        const books =
            level > heldLevel
                ? abilityBooks(pick, gameData, { fromLevel: heldLevel, fromXp, toLevel: level, heldBooks })
                : 0;
        if (level > heldLevel) learns.push({ hrid: pick, fromLevel: heldLevel, fromXp, heldBooks, level, books });
        const keep = Array.isArray(ability.triggers) && genericTriggers(ability.triggers);
        bar[index] = { hrid: pick, level, triggers: keep ? ability.triggers : null };
        abilities.push({
            slot: index,
            from,
            to: { hrid: pick, level, held, heldLevel, fromXp, heldBooks, books },
            triggers: keep ? 'kept' : 'default',
        });
    });
    out.abilities = bar;

    // Coffees whose level buff only another style reads, for the new style's of the same tier
    const pools = buildBuffDrinkPools(gameData);
    const drinks = [];
    const droppedDrinks = [];
    // One coffee per buff, as the editor's consumable picker allows: Ranged Coffee beside Super Ranged Coffee is one buff
    const buffOf = (hrid) => gameData?.itemDetailMap?.[hrid]?.consumableDetail?.buffs?.[0]?.uniqueHrid || hrid;
    const heldBuffs = new Set();
    (out.drinks || []).forEach((drink) => {
        if (drink?.hrid && !drinkForFamily(drink.hrid, family, pools).swap) heldBuffs.add(buffOf(drink.hrid));
    });
    out.drinks = (out.drinks || []).map((drink, index) => {
        if (!drink?.hrid) return drink;
        const { swap, unique, entry } = drinkForFamily(drink.hrid, family, pools);
        if (!swap) return drink;
        // A trigger watches a coffee by its buff (Super Melee Coffee's is `melee_coffee`), so both names go
        droppedDrinks.push(drink.hrid);
        if (unique) droppedDrinks.push(unique);
        if (!entry || heldBuffs.has(buffOf(entry.hrid))) {
            drinks.push({ index, from: drink.hrid, to: null });
            return null;
        }
        heldBuffs.add(buffOf(entry.hrid));
        drinks.push({ index, from: drink.hrid, to: entry.hrid });
        return { hrid: entry.hrid, triggers: entry.triggers || null };
    });

    // A trigger left on the bar that names a dropped ability or coffee can no longer fire as set: back to its default
    const goneSlugs = new Set([...dropped, ...droppedDrinks].map(conditionSlug));
    const triggerResets = [];
    const resetStale = (list, kind) =>
        (list || []).map((entry, index) => {
            if (!entry?.hrid || !Array.isArray(entry.triggers)) return entry;
            const stale = entry.triggers.find((row) => goneSlugs.has(conditionSlug(row?.conditionHrid)));
            if (!stale) return entry;
            triggerResets.push({ kind, index, hrid: entry.hrid, condition: stale.conditionHrid });
            return { ...entry, triggers: null };
        });
    if (goneSlugs.size) {
        out.abilities = resetStale(out.abilities, 'ability');
        out.drinks = resetStale(out.drinks, 'drink');
        out.food = resetStale(out.food, 'food');
    }

    return {
        ok: true,
        match,
        styleKey,
        dto: out,
        weapon,
        offHand,
        gear,
        abilities,
        drinks,
        triggerResets,
        buys,
        learns,
        sells,
        notes,
    };
}

/**
 * What a switch costs: the pieces bought, the abilities learned, minus the old pieces sold.
 *
 * Held pieces are not bought. A sale is the after-tax proceeds of one unit (tax once, floored per unit as the game
 * pays it); an untradable piece is not sold. A piece nothing prices is never counted as 0: the total is marked
 * partial and the piece named.
 *
 * @param {Object} kit - From {@link buildSwitchedKit}
 * @param {Object} options
 * @param {Object} options.gameData
 * @param {number} options.taxRate - The seller's tax rate (0 for Iron Cow)
 * @param {Function} [options.buyPrice] - (hrid, level) → number|null
 * @param {Function} [options.sellPrice] - (hrid, level) → number|null, before tax
 * @param {Function} [options.learnCost] - (learn) → number|null, a `kit.learns` entry's books at the buy price
 * @returns {{buy: number, learn: number, sell: number, net: number, unpricedBuys: string[], unpricedBooks: string[],
 *   unpricedSells: string[], sold: string[], soldValues: Array<{name: string, value: number}>, kept: string[],
 *   partial: 'none'|'atLeast'|'atMost'|'both'}} `sold` names the pieces `sell` covers (`soldValues` each one's
 *   proceeds); a buy or book unpriced makes `net` a lower bound (`atLeast`), a sale unpriced an upper
 *   bound (`atMost`), both and the net is unknown
 */
export function priceSwitch(kit, options) {
    const {
        gameData,
        taxRate,
        buyPrice = defaultBuyPrice,
        sellPrice = defaultSellPrice,
        learnCost = (learn) => {
            if (learn.books === 0) return 0;
            const price = learn.books == null ? null : buyPrice(abilityBookHrid(learn.hrid), 0);
            return price == null ? null : learn.books * price;
        },
    } = options;
    const details = gameData?.itemDetailMap || {};
    const name = (hrid, level, always = false) =>
        `${details[hrid]?.name || hrid.split('/').pop()}${level || always ? ` +${level || 0}` : ''}`;
    let buy = 0;
    let learn = 0;
    let sell = 0;
    const unpricedBuys = [];
    const unpricedBooks = [];
    const unpricedSells = [];
    const sold = [];
    const soldValues = [];
    const kept = [];
    for (const piece of kit.buys || []) {
        const price = buyPrice(piece.hrid, piece.level);
        if (price == null) unpricedBuys.push(name(piece.hrid, piece.level, true));
        else buy += price;
    }
    for (const ability of kit.learns || []) {
        const cost = learnCost(ability);
        if (cost == null)
            unpricedBooks.push(`${gameData?.abilityDetailMap?.[ability.hrid]?.name || ability.hrid} book`);
        else learn += cost;
    }
    for (const piece of kit.sells || []) {
        if (details[piece.hrid]?.isTradable !== true) {
            kept.push(name(piece.hrid, piece.level));
            continue;
        }
        const price = sellPrice(piece.hrid, piece.level);
        if (price == null) unpricedSells.push(name(piece.hrid, piece.level));
        else {
            const value = floorPriceAfterTax(price, taxRate);
            sell += value;
            sold.push(name(piece.hrid, piece.level));
            soldValues.push({ name: name(piece.hrid, piece.level), value });
        }
    }
    const buyPartial = unpricedBuys.length + unpricedBooks.length > 0;
    const sellPartial = unpricedSells.length > 0;
    return {
        buy,
        learn,
        sell,
        net: buy + learn - sell,
        unpricedBuys,
        unpricedBooks,
        unpricedSells,
        sold,
        soldValues,
        kept,
        partial: buyPartial && sellPartial ? 'both' : buyPartial ? 'atLeast' : sellPartial ? 'atMost' : 'none',
    };
}

/** Tier choices for the ranking; a number is a fixed item level */
export const TIER_MODES = ['best', 'worn'];
export const TIER_LABELS = { best: 'Best you can wear', worn: 'Same as worn' };

/**
 * @param {string|number} tier
 * @returns {string} How a Tier choice reads on a row
 */
export function tierLabel(tier) {
    return TIER_LABELS[tier] || `Item level ${tier}`;
}

/**
 * The distinct item levels of the weapons in game data, for the fixed-level Tier choices.
 * @param {Object} gameData
 * @returns {number[]} Ascending
 */
export function weaponItemLevels(gameData) {
    const levels = new Set();
    for (const [hrid, item] of Object.entries(gameData?.itemDetailMap || {})) {
        const slot = item?.equipmentDetail?.type;
        if ((slot !== MAIN_HAND && slot !== TWO_HAND) || !hasCombatStats(item)) continue;
        if (weaponStyleKey(hrid, item) === 'unknown') continue;
        levels.add(item.itemLevel || 0);
    }
    return [...levels].sort((a, b) => a - b);
}

/**
 * The item level a Tier choice means for a set of weapons.
 * @param {Array<{itemLevel: number}>} weapons - From {@link listSwitchWeapons}
 * @param {string|number} tier
 * @param {Object|null} current - From {@link currentWeapon}
 * @returns {number} A fixed level as it is, whether or not a weapon has it; -Infinity for no weapons otherwise
 */
function tierItemLevel(weapons, tier, current) {
    if (typeof tier === 'number' || /^\d+$/.test(String(tier))) return Number(tier);
    let pool = weapons;
    if (tier === 'worn' && current) {
        const target = current.item?.itemLevel || 0;
        const distance = (w) => Math.abs(w.itemLevel - target);
        const nearest = Math.min(...weapons.map(distance));
        pool = weapons.filter((w) => distance(w) === nearest);
    }
    return Math.max(...pool.map((w) => w.itemLevel));
}

/**
 * The weapons that could stand for one style in the ranking, best first, and the ones the character cannot wear.
 *
 * Tier picks the item level: the highest the character can wear ("Best you can wear"), the nearest to the worn
 * weapon's ("Same as worn", the higher on a tie), or a fixed item level. ★ is kept only for a worn ★ (plain for
 * plain), the other kind only when the tier has none of the chosen kind; under Held, a copy held at that item level
 * is used whichever kind it is. Match then picks within that tier:
 *
 * - `held`: under Best you can wear, the best weapon of the style held at any tier (at its level); otherwise, or when
 *   none is held, the best copy held at the tier, else the cheapest of the tier bought at +0.
 * - `equivalent`: a copy held at the worn enhancement, else the cheapest of the tier at that enhancement.
 * - `budget`: every weapon of the tier, ★ first: the budget search takes the first it can afford.
 *
 * @param {Object} dto
 * @param {Object} gameData
 * @param {string} styleKey
 * @param {Object} options
 * @param {string} options.match
 * @param {string|number} [options.tier='best'] - One of {@link TIER_MODES}, or an item level
 * @param {string|null} [options.hand] - Only weapons of this slot, for a style ranked one row per hand
 * @param {Function} options.makeHoldings - () → a fresh {@link Holdings}
 * @param {Function} [options.buyPrice]
 * @returns {{weapons: string[], unwearable: Array<{hrid: string, name: string, unmet: string[]}>,
 *   itemLevel?: number, reason?: string}} No weapons: `unwearable` (none can be worn) or `reason` (none at the tier)
 */
export function weaponsForStyle(dto, gameData, styleKey, options) {
    const { match, tier = 'best', hand = null, makeHoldings, buyPrice = defaultBuyPrice } = options;
    const all = listSwitchWeapons(dto, gameData).filter(
        (w) => w.styleKey === styleKey && !w.isCurrent && (!hand || w.slot === hand)
    );
    const wearable = all.filter((w) => w.wearable);
    const unwearableOf = (list) => list.map((w) => ({ hrid: w.hrid, name: w.name, unmet: w.unmet }));
    if (!wearable.length) return { weapons: [], unwearable: unwearableOf(all) };
    const details = gameData?.itemDetailMap || {};
    const current = currentWeapon(dto, gameData);

    const itemLevel = tierItemLevel(wearable, tier, current);
    if (!wearable.some((w) => w.itemLevel === itemLevel)) {
        const atLevel = all.filter((w) => w.itemLevel === itemLevel);
        return atLevel.length
            ? { weapons: [], unwearable: unwearableOf(atLevel), itemLevel }
            : {
                  weapons: [],
                  unwearable: [],
                  itemLevel,
                  reason: `no weapon of this style at item level ${itemLevel}`,
              };
    }
    const atTier = wearable.filter((w) => w.itemLevel === itemLevel).map((w) => w.hrid);
    const refined = Boolean(current?.hrid?.endsWith('_refined'));
    const sameKind = atTier.filter((hrid) => hrid.endsWith('_refined') === refined);
    const pool = sameKind.length ? sameKind : atTier;

    if (match === 'budget') {
        const order = [...pool].sort((a, b) => Number(b.endsWith('_refined')) - Number(a.endsWith('_refined')));
        return { weapons: order, unwearable: [], itemLevel };
    }
    // Held with Best you can wear: the best weapon of the style held at any tier, at its level; the top tier is
    // bought at +0 only when none is held
    if (match === 'held' && tier === 'best') {
        const held = bestHeld(
            wearable.map((w) => w.hrid),
            details,
            makeHoldings()
        );
        if (held) return { weapons: [held.hrid], unwearable: [], itemLevel: details[held.hrid]?.itemLevel || 0 };
    }
    if (match === 'held') {
        const held = bestHeld(atTier, details, makeHoldings());
        if (held) return { weapons: [held.hrid], unwearable: [], itemLevel };
    }
    const pick = pickPiece(pool, {
        match: match === 'held' ? 'held' : 'equivalent',
        level: match === 'equivalent' ? current?.enhancementLevel || 0 : 0,
        ref: { itemLevel, refined },
        details,
        holdings: makeHoldings(),
        buyPrice,
    });
    return { weapons: pick ? [pick.hrid] : [], unwearable: [], itemLevel };
}

/**
 * Build a switched kit under a Match mode, the budget search included.
 *
 * "Same total cost" spends what the replaced pieces sell for (after tax): every weapon offered (strongest first) is
 * tried at every enhancement level from the top down, the gear matched at the same level, and the first kit whose
 * buys and books come within {@link BUDGET_TOLERANCE} of that value is taken. A level whose buys are not all priced is
 * skipped, since it cannot be shown to fit. When nothing fits, the cheapest kit at +0 is taken and marked over budget.
 * The kit's new abilities start at the level held (else Lv1, one book); what the budget leaves after that is spent on
 * their levels, an even share each (`raiseAbilitiesWithin`), and listed in `budget.abilities`.
 *
 * @param {Object} dto
 * @param {string[]} weapons - Weapon hrids to try, in order (one for Compare, as picked)
 * @param {Object} gameData
 * @param {Object} options
 * @param {string} options.match
 * @param {Function} options.makeHoldings - () → a fresh {@link Holdings}
 * @param {Object} options.pricing - `priceSwitch` options without the kit (gameData, isSelf, taxRate, prices)
 * @param {number} [options.maxLevel] - Highest enhancement the budget search tries
 * @param {Function} [options.slice] - From {@link buildSlicer}: shared by a caller building several styles
 * @param {boolean} [options.gearFollowsWeapon] - See {@link buildSwitchedKit} (Compare one weapon)
 * @returns {Promise<{kit: Object, cost: Object, budget?: {value: number, partial: boolean, unpriced: string[],
 *   overBudget: boolean, level: number, abilities: Array<Object>}}>}
 */
export async function buildKitForMatch(dto, weapons, gameData, options) {
    const { match, makeHoldings, pricing, slice = buildSlicer(), gearFollowsWeapon = false } = options;
    const buyPrice = pricing.buyPrice || defaultBuyPrice;
    // The budget search builds up to weapons × levels kits: the page is given a frame between slices
    const build = async (hrid, level) => {
        await slice();
        return buildSwitchedKit(dto, hrid, gameData, {
            holdings: makeHoldings(),
            match,
            level,
            buyPrice,
            gearFollowsWeapon,
        });
    };
    if (match !== 'budget') {
        const kit = await build(weapons[0]);
        return { kit, cost: kit.ok ? priceSwitch(kit, pricing) : null };
    }
    const top = Math.max(0, Math.floor(options.maxLevel ?? maxEnhancementLevel(gameData)));
    // What a kit sells is the same at every level of one weapon, but not between weapons: a two-hander sells the
    // off hand a one-hander keeps. So each weapon's budget is read off its own +0 build, never the first one's.
    const budgets = new Map();
    const budgetOf = async (hrid) => {
        if (!budgets.has(hrid)) {
            const probe = await build(hrid, 0);
            if (!probe.ok) {
                budgets.set(hrid, { probe });
            } else {
                const probeCost = priceSwitch(probe, pricing);
                const budget = {
                    value: probeCost.sell,
                    partial: probeCost.unpricedSells.length > 0,
                    unpriced: probeCost.unpricedSells,
                    overBudget: false,
                    level: 0,
                };
                budgets.set(hrid, { probe, budget, ceiling: budget.value * (1 + BUDGET_TOLERANCE) });
            }
        }
        return budgets.get(hrid);
    };
    const first = await budgetOf(weapons[0]);
    if (!first.probe.ok) return { kit: first.probe, cost: null };
    for (const hrid of weapons) {
        const { probe, budget, ceiling } = await budgetOf(hrid);
        if (!probe.ok) continue;
        for (let level = top; level >= 0; level--) {
            const kit = await build(hrid, level);
            if (!kit.ok) break;
            const cost = priceSwitch(kit, pricing);
            if (cost.partial === 'atLeast' || cost.partial === 'both') continue;
            if (cost.buy + cost.learn > ceiling) continue;
            // What the gear and first books leave of the budget goes to the new abilities' levels
            const raised = raiseAbilitiesWithin(kit, gameData, budget.value - cost.buy - cost.learn, buyPrice);
            const raisedCost = raised === kit ? cost : priceSwitch(raised, pricing);
            return { kit: raised, cost: raisedCost, budget: { ...budget, level, abilities: abilityLevels(raised) } };
        }
    }
    // Nothing fits: the cheapest kit at +0
    let best = null;
    for (const hrid of weapons) {
        const kit = await build(hrid, 0);
        if (!kit.ok) continue;
        const cost = priceSwitch(kit, pricing);
        const spend = cost.partial === 'atLeast' || cost.partial === 'both' ? Infinity : cost.buy + cost.learn;
        if (!best || spend < best.spend) best = { kit, cost, spend, hrid };
    }
    const raised = raiseAbilitiesWithin(best.kit, gameData, 0, buyPrice);
    return {
        kit: raised,
        cost: raised === best.kit ? best.cost : priceSwitch(raised, pricing),
        budget: {
            ...(await budgetOf(best.hrid)).budget,
            overBudget: true,
            level: 0,
            abilities: abilityLevels(raised),
        },
    };
}

/** @returns {Array<{hrid: string, level: number, held: boolean, books: number|null}>} The new abilities' levels */
function abilityLevels(kit) {
    return (kit.abilities || [])
        .filter((swap) => swap.to)
        .map((swap) => ({ hrid: swap.to.hrid, level: swap.to.level, held: swap.to.held, books: swap.to.books }));
}

/**
 * "Same total cost", abilities: what the budget leaves after the gear and the first books is split evenly across the
 * new abilities, and each is raised to the highest level whose further books fit its share at the buy price. What one
 * share cannot use is not passed to another. Books in the bag are free, so they raise an ability even when nothing is
 * left; one whose book is unpriced is raised by those alone.
 *
 * @param {Object} kit - From {@link buildSwitchedKit}, built for `budget`
 * @param {Object} gameData
 * @param {number} remaining - Budget left; at or below 0 only held books are used
 * @param {Function} buyPrice - (hrid, level) → number|null
 * @returns {Object} A new kit, or the same one when nothing is raised
 */
function raiseAbilitiesWithin(kit, gameData, remaining, buyPrice) {
    const swaps = (kit.abilities || []).filter((swap) => swap.to);
    const top = maxAbilityLevel(gameData);
    if (!swaps.length || !Number.isFinite(top)) return kit;
    const share = Math.max(0, remaining) / swaps.length;
    let out = null;
    for (const swap of swaps) {
        const { hrid, level, heldLevel, fromXp, heldBooks, books } = swap.to;
        const price = buyPrice(abilityBookHrid(hrid), 0);
        if (books == null) continue;
        let best = level;
        let bestBooks = books;
        for (let next = level + 1; next <= top; next++) {
            const need = abilityBooks(hrid, gameData, { fromLevel: heldLevel, fromXp, toLevel: next, heldBooks });
            if (need == null) break;
            // Books already held cost nothing, whatever the budget and even when the book has no price
            const extra = need - books;
            if (extra > 0 && (price == null || extra * price > share)) break;
            best = next;
            bestBooks = need;
        }
        if (best === level) continue;
        out ??= {
            ...kit,
            dto: { ...kit.dto, abilities: [...kit.dto.abilities] },
            abilities: [...kit.abilities],
            learns: [...kit.learns],
        };
        const at = out.abilities.indexOf(swap);
        out.abilities[at] = { ...swap, to: { ...swap.to, level: best, books: bestBooks } };
        out.dto.abilities[swap.slot] = { ...out.dto.abilities[swap.slot], level: best };
        const learn = { hrid, fromLevel: heldLevel, fromXp, heldBooks, level: best, books: bestBooks };
        const known = out.learns.findIndex((entry) => entry.hrid === hrid);
        if (known >= 0) out.learns[known] = learn;
        else out.learns.push(learn);
    }
    return out || kit;
}

/**
 * The rows a ranking lists, in display order: one per weapon style, or one each for the one-handed and the two-handed
 * weapon of a style that has both at the tier (a Regal Sword and a Taurus Slasher are both slash, and only one of
 * them could ever be picked for the style). The worn weapon's own style and hand is left out, since the current kit
 * stands for it; its style's other hand is a row of its own.
 * @param {Object} dto
 * @param {Object} gameData
 * @param {string|number} [tier='best'] - One of {@link TIER_MODES}, or an item level
 * @returns {Array<{key: string, styleKey: string, hand: string|null, label: string, runnable: boolean}>} `hand` is the
 *   weapon slot of a split style, for {@link weaponsForStyle}; `runnable` is false for a style with no weapon the
 *   character can wear at the tier
 */
export function switchRows(dto, gameData, tier = 'best') {
    const current = currentWeapon(dto, gameData);
    const all = listSwitchWeapons(dto, gameData);
    const rows = [];
    for (const styleKey of new Set(all.map((w) => w.styleKey))) {
        // The worn weapon counts toward the tier of its own style: without it a lower tier's other hand would do
        const wearable = all.filter((w) => w.styleKey === styleKey && (w.wearable || w.isCurrent));
        const level = tierItemLevel(wearable, tier, current);
        const atTier = wearable.filter((w) => w.itemLevel === level);
        const hands = [MAIN_HAND, TWO_HAND].filter((slot) => atTier.some((w) => w.slot === slot));
        const row = (hand) => ({
            key: hand ? `${styleKey}:${hand.split('/').pop()}` : styleKey,
            styleKey,
            hand,
            label: rowLabel(styleKey, hand),
            runnable: hands.length > 0,
        });
        if (current?.styleKey === styleKey) {
            rows.push(...hands.filter((slot) => slot !== current.slot).map(row));
        } else if (hands.length > 1) {
            rows.push(...hands.map(row));
        } else {
            rows.push(row(null));
        }
    }
    return rows;
}

/**
 * Simulate several kits of one player on one seed and read each one's figures.
 *
 * Every kit runs on the same seed and the same worker count, so the runs draw the same random numbers and a
 * difference between two is the kit, not luck (engine/rng.js). The other party members are simulated as loaded; only
 * the player being switched changes. Stops cleanly: a stopped run comes back `stopped`, with whatever finished.
 *
 * @param {Object} params
 * @param {Object} params.gameData
 * @param {Array<Object>} params.playerDTOs - The party as loaded
 * @param {string} params.playerHrid - The player being switched
 * @param {Array<{key: string, dto: Object}>} params.kits - That player's builds to simulate
 * @param {string} params.zoneHrid
 * @param {number} params.difficultyTier
 * @param {number} params.hours - Raised to at least {@link MIN_SWITCH_HOURS}
 * @param {Object} params.communityBuffs
 * @param {number|null} [params.saleTaxRate] - The analyzed player's, when they are not the live character
 * @param {AbortSignal} [params.signal]
 * @param {Function} [params.onProgress] - ({done, total, key})
 * @param {number} [params.concurrency] - Runs at once
 * @param {number} [params.workersPerRun] - Workers each run is split across (the same for every run)
 * @param {Function} [params.runSim] - Injected for tests
 * @param {Function} [params.measure] - Injected for tests (`computeMetrics`)
 * @returns {Promise<{metrics: Map<string, Object>, stopped: boolean, hours: number, seed: number}>}
 */
export async function runSwitchSims(params) {
    const {
        gameData,
        playerDTOs,
        playerHrid,
        kits,
        zoneHrid,
        difficultyTier,
        communityBuffs,
        saleTaxRate = null,
        signal = null,
        onProgress = null,
        concurrency = 1,
        workersPerRun = 1,
        runSim = runSimulation,
        measure = computeMetrics,
    } = params;
    const hours = Math.max(MIN_SWITCH_HOURS, Number(params.hours) || 0);
    // A seed the caller keeps (one per player) makes two Match modes or two presses differ by the kit, not by luck
    const seed = Number.isFinite(params.seed) ? params.seed : randomSeed();
    const priceCache = new Map();
    seedSimPriceCache(priceCache, gameData, {
        zoneHrid,
        ...(Number.isFinite(saleTaxRate) ? { saleTaxRate } : {}),
        consumableHrids: [
            ...playerDTOs.flatMap((dto) => [...(dto?.food || []), ...(dto?.drinks || [])]),
            ...kits.flatMap((kit) => [...(kit.dto?.food || []), ...(kit.dto?.drinks || [])]),
        ].map((entry) => entry?.hrid),
    });
    const metrics = new Map();
    const queue = [...kits];
    let done = 0;
    let stopped = false;
    const stop = () => signal?.aborted;

    const lane = async () => {
        while (queue.length) {
            if (stop()) {
                stopped = true;
                return;
            }
            const kit = queue.shift();
            const loaded = playerDTOs.map((dto) => (dto?.hrid === playerHrid ? kit.dto : dto));
            const party = partyForZone(loaded, gameData, zoneHrid, playerHrid).playerDTOs;
            let result;
            try {
                result = await runSim(
                    {
                        gameData,
                        playerDTOs: party,
                        zoneHrid,
                        difficultyTier,
                        hours,
                        communityBuffs,
                        seed,
                        taskDamageMode: TASK_DAMAGE_OFF,
                    },
                    null,
                    { preempt: false, workers: workersPerRun, signal }
                );
            } catch (error) {
                if (stop()) {
                    stopped = true;
                    return;
                }
                throw error;
            }
            if (stop()) {
                stopped = true;
                return;
            }
            metrics.set(
                kit.key,
                measure(result, gameData, playerHrid, hours, {
                    priceCache,
                    ...(Number.isFinite(saleTaxRate) ? { saleTaxRate } : {}),
                })
            );
            done++;
            onProgress?.({ done, total: kits.length, key: kit.key, metrics: metrics.get(kit.key) });
        }
    };
    const lanes = Math.max(1, Math.min(Math.floor(concurrency) || 1, kits.length));
    await Promise.all(Array.from({ length: lanes }, lane));
    return { metrics, stopped: stopped || Boolean(stop()), hours, seed };
}

/**
 * The zones an all-zones sweep runs: the multi-enemy zones (the Group sweep's real-zone test, more than one enemy per
 * spawn) ticked in the All Zones checklist, or all of them when none is ticked. Single-monster spawns and dungeons
 * (a party run, not a weapon comparison) are left out.
 * @param {Array<Object>} combatZones - From `getCombatZones()`
 * @param {Set<string>|string[]} ticked - Zone hrids ticked in the checklist
 * @returns {{zones: Array<{zoneHrid: string, name: string, maxTier: number}>, source: 'ticked'|'all'}}
 */
export function sweepZonesFrom(combatZones, ticked) {
    const tickedSet = new Set(ticked || []);
    const real = (combatZones || []).filter((zone) => !zone.isDungeon && zone.maxSpawnCount > 1);
    const picked = real.filter((zone) => tickedSet.has(zone.hrid));
    return {
        // Ticked boxes this run leaves out (dungeons, single monsters): when they are all there is, it runs every zone
        ignored: tickedSet.size - picked.length,
        zones: (picked.length ? picked : real).map((zone) => ({
            zoneHrid: zone.hrid,
            name: zone.name,
            maxTier: zone.maxDifficulty || 0,
        })),
        source: picked.length ? 'ticked' : 'all',
    };
}

/** Sort keys for a kit's best zone; `score` is the All Zones Score, added to each figure by {@link scoreFigures} */
export const ZONE_SORTS = { score: 'score', profit: 'profitPerHour', xp: 'xpPerHour', dps: 'dps' };

/**
 * Whether a zone's next tier is worth running: the All Zones run's own rule (all-zones-runner.js `decideSkip`), so not
 * when both XP and profit fell from the tier below. Deaths do not stop the climb: the time they cost is already in
 * both figures, and a kit that dies now and then can still earn more a tier up.
 * @param {Object} metrics - From `computeMetrics`, the tier just run
 * @param {Object|null} previous - The tier below it, or null at tier 0
 * @returns {boolean}
 */
export function worthNextTier(metrics, previous) {
    if (!(metrics?.encountersPerHour > 0)) return false;
    return !(previous && metrics.xpPerHour < previous.xpPerHour && metrics.profitPerHour < previous.profitPerHour);
}

/**
 * Give every figure of a sweep its Score: all kits' zone tiers in one pool, as rows of one All Zones table, so a
 * kit's best zone and the order of the kits read the same number.
 * @param {Map<string, Array<{metrics: Object}>>} figuresByKit
 * @param {Function} scoreRows - ([{totalXP, profitDay}]) → the rows, each with a `score`
 * @returns {Map<string, Array<Object>>} Copies, `metrics.score` added
 */
export function scoreFigures(figuresByKit, scoreRows) {
    const rows = [];
    for (const [key, figures] of figuresByKit) {
        for (const figure of figures) {
            const { xpPerHour, profitPerHour } = figure.metrics || {};
            rows.push({ key, figure, totalXP: xpPerHour, profitDay: profitPerHour * 24 });
        }
    }
    scoreRows(rows);
    const out = new Map([...figuresByKit.keys()].map((key) => [key, []]));
    for (const { key, figure, score } of rows) {
        out.get(key).push({ ...figure, metrics: { ...figure.metrics, score } });
    }
    return out;
}

/**
 * Order two figures by a sort, best first; equal ones (a Score is a whole number, so ties are common) by profit,
 * then XP.
 * @param {Object} a - Metrics
 * @param {Object} b - Metrics
 * @param {string} field - A metrics field, from {@link ZONE_SORTS}
 * @returns {number}
 */
export function compareMetrics(a, b, field) {
    for (const key of [field, 'profitPerHour', 'xpPerHour']) {
        const left = Number.isFinite(a?.[key]) ? a[key] : -Number.MAX_VALUE;
        const right = Number.isFinite(b?.[key]) ? b[key] : -Number.MAX_VALUE;
        if (left !== right) return right - left;
    }
    return 0;
}

/**
 * How many zone runs an all-zones sweep can take at most: every tier of every zone for every kit (fewer in practice,
 * since a zone's climb ends once both XP and profit fall).
 * @param {Array<{maxTier: number}>} zones
 * @param {number} kitCount
 * @returns {number}
 */
export function sweepRunCeiling(zones, kitCount) {
    return kitCount * zones.reduce((sum, zone) => sum + (Math.max(0, zone.maxTier || 0) + 1), 0);
}

/**
 * A kit's best zone tier by a sort.
 * @param {Array<{zoneHrid: string, tier: number, metrics: Object}>} figures
 * @param {string} sort - A key of {@link ZONE_SORTS}
 * @returns {{zoneHrid: string, tier: number, metrics: Object}|null}
 */
export function bestZone(figures, sort = 'score') {
    const field = ZONE_SORTS[sort] || ZONE_SORTS.score;
    let best = null;
    for (const figure of figures || []) {
        if (!best) {
            best = figure;
            continue;
        }
        // A zone the kit never won a fight in earns nothing: it never beats one it did
        const lost = neverWins(figure.metrics);
        const bestLost = neverWins(best.metrics);
        if (lost !== bestLost) {
            if (bestLost) best = figure;
        } else if (compareMetrics(figure.metrics, best.metrics, field) < 0) best = figure;
    }
    return best;
}

/**
 * Whether a run never won a fight: no encounter finished. Its XP and profit are then zero, which would outrank a kit
 * that wins but runs at a loss, so a ranking puts it last.
 * @param {Object|null} metrics - From `computeMetrics`
 * @returns {boolean} False when the figure carries no encounter count
 */
export function neverWins(metrics) {
    return Number.isFinite(metrics?.encountersPerHour) && metrics.encountersPerHour <= 0;
}

/**
 * Simulate several kits of one player on every zone.
 *
 * Each kit climbs each zone from tier 0, a tier at a time while that pays ({@link worthNextTier}). Every run of one
 * zone tier uses the same seed whichever kit it is (derived from one seed by the zone tier's place), and every run the
 * same worker count, so two kits' figures in one zone differ by the kit, not by luck. The runs go through the Combat
 * Sim's own seeded runner with this run's stop signal (the All Zones runner has no seed and one run at a time, so a
 * sweep here would cancel the player's own All Zones run). Stops cleanly: whatever finished is kept.
 *
 * @param {Object} params - As {@link runSwitchSims}, plus:
 * @param {Array<{zoneHrid: string, maxTier: number}>} params.zones
 * @param {Function} [params.onProgress] - ({chainsDone, chains, runs}) as each kit × zone climb ends
 * @param {Function} [params.onKitDone] - (key, figures) when every zone of a kit has ended
 * @returns {Promise<{figures: Map<string, Array<Object>>, stopped: boolean, hours: number, seed: number, runs: number}>}
 */
export async function runZoneSweep(params) {
    const {
        gameData,
        playerDTOs,
        playerHrid,
        kits,
        zones,
        communityBuffs,
        saleTaxRate = null,
        signal = null,
        onProgress = null,
        onKitDone = null,
        concurrency = 1,
        workersPerRun = 1,
        runSim = runSimulation,
        measure = computeMetrics,
    } = params;
    const hours = Math.max(MIN_SWITCH_HOURS, Number(params.hours) || 0);
    // A seed the caller keeps (one per player) makes two Match modes or two presses differ by the kit, not by luck
    const seed = Number.isFinite(params.seed) ? params.seed : randomSeed();
    const consumables = [
        ...playerDTOs.flatMap((dto) => [...(dto?.food || []), ...(dto?.drinks || [])]),
        ...kits.flatMap((kit) => [...(kit.dto?.food || []), ...(kit.dto?.drinks || [])]),
    ].map((entry) => entry?.hrid);
    const priceCaches = new Map();
    const priceCacheFor = (zoneHrid) => {
        if (!priceCaches.has(zoneHrid)) {
            const cache = new Map();
            seedSimPriceCache(cache, gameData, {
                zoneHrid,
                ...(Number.isFinite(saleTaxRate) ? { saleTaxRate } : {}),
                consumableHrids: consumables,
            });
            priceCaches.set(zoneHrid, cache);
        }
        return priceCaches.get(zoneHrid);
    };
    const figures = new Map(kits.map((kit) => [kit.key, []]));
    const chainsLeft = new Map(kits.map((kit) => [kit.key, zones.length]));
    const chains = kits.length * zones.length;
    let chainsDone = 0;
    let runs = 0;
    let stopped = false;
    const stop = () => Boolean(signal?.aborted);
    const queue = [];
    for (const kit of kits) zones.forEach((zone, zoneIndex) => queue.push({ kit, zone, zoneIndex, tier: 0 }));

    const endChain = (kit) => {
        chainsDone++;
        const left = chainsLeft.get(kit.key) - 1;
        chainsLeft.set(kit.key, left);
        onProgress?.({ chainsDone, chains, runs });
        if (left === 0) onKitDone?.(kit.key, figures.get(kit.key));
    };

    const runTask = async (task) => {
        const { kit, zone, zoneIndex, tier, below = null } = task;
        const loaded = playerDTOs.map((dto) => (dto?.hrid === playerHrid ? kit.dto : dto));
        const party = partyForZone(loaded, gameData, zone.zoneHrid, playerHrid).playerDTOs;
        const result = await runSim(
            {
                gameData,
                playerDTOs: party,
                zoneHrid: zone.zoneHrid,
                difficultyTier: tier,
                hours,
                communityBuffs,
                // One seed per zone tier, shared by every kit
                seed: deriveSeed(seed, zoneIndex * 64 + tier),
                taskDamageMode: TASK_DAMAGE_OFF,
            },
            null,
            { preempt: false, workers: workersPerRun, signal }
        );
        if (stop()) return;
        runs++;
        const metrics = measure(result, gameData, playerHrid, hours, {
            priceCache: priceCacheFor(zone.zoneHrid),
            ...(Number.isFinite(saleTaxRate) ? { saleTaxRate } : {}),
        });
        figures.get(kit.key).push({ zoneHrid: zone.zoneHrid, tier, metrics });
        if (tier < (zone.maxTier || 0) && worthNextTier(metrics, below)) {
            queue.unshift({ ...task, tier: tier + 1, below: metrics });
        } else endChain(kit);
    };

    // Lanes take tasks as they come; a lane with nothing to take waits while another may still queue a tier above
    let active = 0;
    let failed = false;
    const waiting = [];
    const wake = () => {
        for (const resolve of waiting.splice(0)) resolve();
    };
    const idle = () => new Promise((resolve) => waiting.push(resolve));
    const lane = async () => {
        for (;;) {
            if (failed) return;
            if (stop()) {
                stopped = true;
                wake();
                return;
            }
            const task = queue.shift();
            if (!task) {
                if (active === 0) {
                    wake();
                    return;
                }
                await idle();
                continue;
            }
            active++;
            try {
                await runTask(task);
            } catch (error) {
                if (!stop()) {
                    failed = true;
                    throw error;
                }
                stopped = true;
            } finally {
                active--;
                wake();
            }
        }
    };
    const lanes = Math.max(1, Math.min(Math.floor(concurrency) || 1, queue.length || 1));
    await Promise.all(Array.from({ length: lanes }, lane));
    return { figures, stopped: stopped || stop(), hours, seed, runs };
}

/**
 * How many workers each of a batch's runs gets, the same for all so the seed pairs them.
 * @param {number} runsAtOnce
 * @returns {number}
 */
export function workersPerRun(runsAtOnce) {
    return Math.max(1, Math.floor((getMaxWorkers() || 1) / Math.max(1, runsAtOnce)));
}
