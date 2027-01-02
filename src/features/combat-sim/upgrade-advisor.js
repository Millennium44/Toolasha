/**
 * Upgrade Advisor for Combat Sim
 *
 * Generates equipment upgrade candidates, calculates their costs,
 * and runs simulations to rank them by "Gold per 0.01% improvement".
 */

import config from '../../core/config.js';
import { ADVISOR_ROUTES, compareAdvisorAcquisition, pickAlternative } from './upgrade-route-comparison.js';
import { craftAcquisitionRoutes, lowerCopyRoutes } from '../../utils/acquisition-craft.js';
import {
    acquisitionBookPrice,
    chooseCraftAcquisition,
    countedCost,
    plannedCrafts,
    plannedPurchases,
    selectAcquisitionRoute,
    planCoins,
    withInputCrafts,
} from '../../utils/acquisition-route.js';
import { patientTickPrice } from '../../utils/patient-tick.js';
import { yieldToBrowser } from '../../utils/yield-to-browser.js';
import { calculateArtisanBonus } from '../../utils/material-calculator.js';
import { artisanInputTotal, getArtisanMaterialMode, usesWorstCaseRounding } from '../../utils/artisan-material-mode.js';
import {
    actionStartEligibility,
    craftPlanEligibility,
    combineCraftEligibility,
} from '../../utils/craft-start-eligibility.js';
import {
    maxConcurrentSims,
    resimMaxBudgetMs,
    allFightsSimBudgetSetting,
    DEFAULT_RESIM_MAX_MINUTES,
} from './sim-performance-settings.js';
import dataManager from '../../core/data-manager.js';
import {
    buildGameDataPayload,
    calculateSimRevenue,
    seedSimPriceCache,
    recomputeLevelGapDebuffs,
    getGuildBuffDetailMap,
    guildBuffMaxLevel,
    applyGuildBuffLevel,
} from './combat-sim-adapter.js';
import { runSimulation, runLabyrinthSimulation, getMaxWorkers, plannedWorkerCount } from './combat-sim-runner.js';
import { TASK_DAMAGE_OFF } from './engine/task-damage-mode.js';
import { TIME_CHUNKS_PER_RUN } from './engine/time-chunks.js';
import { buildBuffDrinkPools, estimateFoodSimCount, runFoodOptimization } from './food-optimizer.js';
import { clearsNoiseAsImprovement, isUnrankedSwap } from './upgrade-fold.js';
import {
    generateLabArmorCandidates,
    getWeaponStyleFamily,
    labelItemWithLevel,
    wornBeatsOffered,
} from './lab-armor-candidates.js';
import { buildGuidePlan } from './build-guide.js';
import {
    ABILITY_ORDER_HRID,
    abilitySlotUnlocks,
    consistentAbilityOrders,
    zeroCooldownAbilities,
} from './ability-order.js';

export { abilitySlotUnlocks };
import { profitScale } from './trigger-tuning.js';
import {
    canStopEarly,
    earlyStopShortHours,
    hasUncertainProfit,
    isClearLoser,
    onBaseline,
    poolStretches,
} from './early-stop.js';
import { createFightShare, fightKey, otherExperience } from './same-fight.js';
import { bestGearForSkill, describeSkillingUpgrade } from './skilling-gear-candidates.js';
import { deriveSeed, randomSeed } from './engine/rng.js';
import bundledLabyrinthClearRate from '../combat/labyrinth-clear-rate.js';
import { labyrinthClearRate, craftingPlanCalculator } from '../../utils/bundle-bridge.js';
import { outputTaxRate, resolveItemPrice } from '../../utils/profit-helpers.js';
import { cannotBuy } from '../../utils/ironcow-valuation.js';
import { allReservations, reservedElsewhere } from '../../utils/inventory-reservations.js';
import { CARD_OWNERS, cardOwner } from '../../utils/equipment-savings-lock.js';
import { targetKey } from '../../utils/equipment-savings.js';
import { getCustomPrice } from '../settings/custom-price-overrides.js';
import { MARKET_TAX } from '../../utils/profit-constants.js';
import { priceAtLevel, priceBase, priceMirror } from '../../utils/enhancement-input-pricing.js';
import { testerShopEnabled, testerGearPrice } from '../../utils/tester-shop.js';
import { getItemPrices, getPricingMode } from '../../utils/market-data.js';
import { shopPurchasePriceByMode } from '../../utils/token-valuation.js';
import { describeEnhancementSource } from '../enhancement/enhancement-params-source.js';
import { explainAbilityLevelUpCost, heldBookCount } from '../../utils/ability-cost-calculator.js';
import { calculateDirectEnhancementCost, enhancementSweepParams } from './direct-enhancement-cost.js';
import { MIRROR_FIRST_LEVEL, MIRROR_ITEM_HRID, cheapestWithMirror, mirrorsToBuy } from '../../utils/mirror-route.js';
import { blessedMirrorChance } from '../../utils/enhancement-calculator.js';
import { computeRefinementCraftCost, findRefinementAction } from '../../utils/refined-item-cost.js';
import { findProducingAction } from '../../utils/production-index.js';
import { upgradeLandingText } from '../../utils/upgrade-enhancement.js';
import {
    copiesForPricing,
    enhanceHandoffCopy,
    heldCopies,
    isSelfEnhancedItem,
    planSelfEnhance,
} from './self-enhance-ladder.js';
import { buildOverridesForSkill } from './skilling-sim-helpers.js';
import { priceGuildCreditCosts } from '../../utils/guild-credit-pricing.js';
import { createWorkEstimator } from '../../utils/progress-eta.js';
import { describeGuildTokenGold, explainGuildTokenValue } from '../guild/guild-token-value.js';
import { COMBAT_SCROLL_LABELS, COMBAT_SCROLL_BUFF_TYPES } from '../../utils/combat-scroll-buffs.js';
import {
    FALLBACK_MAX_HOUSE_ROOM_LEVEL,
    ENHANCEMENT_SOLVER_MAX_LEVEL,
    maxEnhancementLevel,
    maxHouseRoomLevel,
    maxLevel,
    maxGuildShrineLevel,
} from '../../utils/game-maximums.js';
import {
    abilityStepLevels,
    stepLevels,
    singleStepLevels,
    normalizeLevelSteps,
} from '../../utils/ability-level-step.js';
import { breakpointsFor, JEWELRY_EQUIPMENT_TYPES } from '../../utils/enhancement-breakpoints.js';
import { findMaxLabyrinthLevel, defaultThreshold } from './labyrinth-level-finder.js';
import { measureRoomLevelGains, ROOM_LEVEL_SHORTLIST_SIZE } from './labyrinth-upgrade-levels.js';
import { fillEmptySlotsFromWorn, roomXpPerHour } from '../combat/labyrinth-formulas.js';
import { baselineDigest, resumableRows } from './upgrade-checkpoint.js';
import {
    applyTalismanCandidate,
    beltRowTalismanKeys,
    generateTalismanCandidates,
    isFreeTalismanRow,
    isTalismanCandidate,
    pendingRerollEstimate,
    pooledReplacedSigs,
    pooledWornKey,
    talismanResultNote,
    talismanAssignmentKey,
    talismanConflictKeys,
    talismanCostDetail,
    talismanForDTO,
} from './talisman-upgrade-candidates.js';

const JEWELRY_SLOTS = JEWELRY_EQUIPMENT_TYPES;

// Threat selection needs another living player, and Revive needs a dead ally. None can affect
// a solo simulation, so spending workers on those candidates can only reproduce the baseline.
export const NO_SOLO_EFFECT_ABILITY_HRIDS = new Set(['/abilities/provoke', '/abilities/taunt', '/abilities/revive']);

/** Philosopher's accessories are always offered from this enhancement level */
const PHILO_START_LEVEL = 5;
const PHILO_HRID_PREFIX = '/items/philosophers_';

const CHARM_SLOT = '/equipment_types/charm';
const TRINKET_SLOT = '/equipment_types/trinket';
const MAIN_HAND_SLOT = '/equipment_types/main_hand';
const OFF_HAND_SLOT = '/equipment_types/off_hand';
const TWO_HAND_SLOT = '/equipment_types/two_hand';

/**
 * The one weapon swap to a lower tier the advisor offers, for what it saves: a worn T95 bulwark (plain or ★) tried
 * against the T85 one (the build guide's `wark` tiers, build-guide.js). Maintainer's ruling, 2026-12-02.
 */
export const WEAPON_SAVING_SWAPS = new Map([['/items/griffin_bulwark', '/items/spiked_bulwark']]);

const SIDEGRADE_CAVEAT = 'Another weapon line at the same tier, not a step up: the sim decides whether it helps.';
const SAVING_CAVEAT = 'A lower tier, offered for what it saves: the Cost nets the resale of the piece it replaces.';

/**
 * The fields that mark a weapon row as a same-tier sidegrade, none when it is a step up.
 * @param {boolean} sameTier - Whether the new weapon's item level equals the worn one's
 * @returns {Object}
 */
function sidegradeFields(sameTier) {
    return sameTier ? { sidegrade: true, caveat: SIDEGRADE_CAVEAT } : {};
}

/**
 * Whether the character meets an item's level requirements, read off the DTO's combat levels
 * (`/skills/ranged` → `rangedLevel`). A level the DTO does not carry is not held against the item.
 * @param {Object} itemDetail - From `itemDetailMap`
 * @param {Object} playerDTO - The loadout's player
 * @returns {boolean}
 */
export function meetsLevelRequirements(itemDetail, playerDTO) {
    for (const requirement of itemDetail?.equipmentDetail?.levelRequirements || []) {
        const skill = String(requirement?.skillHrid || '')
            .split('/')
            .pop();
        if (!skill) continue;
        // A level the adapter filled in for want of a real one (`unknownLevels`) is not held against the item
        if (playerDTO?.unknownLevels?.includes?.(`${skill}Level`)) continue;
        const level = Number(playerDTO?.[`${skill}Level`]);
        if (Number.isFinite(level) && level < (requirement.level || 0)) return false;
    }
    return true;
}

/**
 * Whether the character could put an ability on their bar: it is learned already, or its book's level requirements
 * are met. The game disables Learn on a book below them ("level not met", its `isAbilityBookRequirementsMet`); in the
 * tables every one is an Intelligence level, 60 at most. A level never known is not held against the ability.
 * @param {string} abilityHrid - The ability
 * @param {Object} playerDTO - The loadout's player
 * @param {Object} gameData - Game data payload
 * @param {Object} options - The generator's options
 * @param {boolean} [options.isSelf] - False for any player other than the live character, whose learned abilities are
 *   not known
 * @param {Map<string, string>} [options.unlearnable] - Told of an ability that is refused: hrid → e.g.
 *   "Frenzy (Intelligence 60)"
 * @returns {boolean}
 */
function canLearnAbility(abilityHrid, playerDTO, gameData, { isSelf, unlearnable = null } = {}) {
    if (ownedAbilityLevel(abilityHrid, isSelf !== false) > 0) return true;
    const book = gameData.itemDetailMap?.[abilityHrid.replace('/abilities/', '/items/')];
    const unmet = (book?.abilityBookDetail?.levelRequirements || []).filter((requirement) => {
        const skill = String(requirement?.skillHrid || '')
            .split('/')
            .pop();
        if (!skill || playerDTO?.unknownLevels?.includes?.(`${skill}Level`)) return false;
        if (skill === 'intelligence' && playerDTO?.intelligenceUnknown) return false;
        const level = Number(playerDTO?.[`${skill}Level`]);
        return Number.isFinite(level) && level < (requirement.level || 0);
    });
    if (!unmet.length) return true;
    const name = gameData.abilityDetailMap?.[abilityHrid]?.name || abilityHrid.split('/').pop();
    const needs = unmet.map(({ skillHrid, level }) => {
        const skill = skillHrid.split('/').pop();
        return `${skill[0].toUpperCase()}${skill.slice(1)} ${level}`;
    });
    unlearnable?.set(abilityHrid, `${name} (${needs.join(', ')})`);
    return false;
}

/**
 * The sentence that says which abilities an analysis did not offer because their books cannot be learned yet.
 * @param {Map<string, string>} unlearnable - Filled by `generateCandidates`
 * @returns {string|null} Null when nothing was left out
 */
function unlearnableNote(unlearnable) {
    if (!unlearnable.size) return null;
    const names = [...unlearnable.values()];
    const more = names.length > 6 ? `, and ${names.length - 6} more` : '';
    return `Not offered, the book needs a higher level to learn: ${names.slice(0, 6).join(', ')}${more}.`;
}

/**
 * The style group a weapon belongs to for weapon-for-weapon swaps: its damage style, except that a bulwark is a
 * group of its own. A bulwark carries only defensive damage in the game data (no smash), and a bulwark build is
 * not a mace build, so the two never stand in for each other. Matched on the name, as the build guide
 * (`detectArchetype`) and the combat engine (`combat-unit.js`) spot one.
 * @param {string} hrid - Item HRID
 * @param {Object} item - From `itemDetailMap`
 * @returns {string} `bulwark`, a damage style from `getItemDamageStyle`, or `unknown`
 */
export function weaponStyleGroup(hrid, item) {
    if (`${hrid || ''} ${item?.name || ''}`.toLowerCase().includes('bulwark')) return 'bulwark';
    return getItemDamageStyle(item?.equipmentDetail?.combatStats);
}

/**
 * The weapon of another line that stands in for the worn one: the maintainer's "equivalent only" rule
 * (2026-12-03). A worn ★ is offered the other line's ★ and never its plain version; a worn plain weapon is
 * offered the plain version and never a ★. Item levels are then compared like with like (★ against ★).
 * @param {string} plainHrid - A plain (non-★) weapon of the other line
 * @param {boolean} wornRefined - Whether the worn weapon is a ★
 * @param {Object} details - `itemDetailMap`
 * @returns {{hrid: string, item: Object}|null} The equivalent, or null when the line has no ★
 */
function equivalentWeapon(plainHrid, wornRefined, details) {
    const hrid = wornRefined ? `${plainHrid}_refined` : plainHrid;
    const item = details[hrid];
    return item ? { hrid, item } : null;
}

/**
 * Whether two weapons that both name an element name the same one. A weapon with no element fits anywhere.
 * @param {Object} a - Item detail
 * @param {Object} b - Item detail
 * @returns {boolean}
 */
export function sameWeaponElement(a, b) {
    const x = a?.equipmentDetail?.combatStats?.damageType;
    const y = b?.equipmentDetail?.combatStats?.damageType;
    return !x || !y || x === y;
}

/**
 * Other weapons a worn weapon could be swapped for, in its own slot: every weapon of the same damage style (and,
 * where both name one, the same element) at the worn item level or higher, across weapon lines, that the character
 * can equip. Only the equivalent of what is worn is offered: a worn ★ gets the other lines' ★ at the worn level,
 * a worn plain weapon their plain versions (see {@link equivalentWeapon}). A same-tier one is a sidegrade the sim
 * scores (`sidegrade`), never offered as the "next tier" the tier walk names; the worn line's own ★ is left to
 * the tier and crafting walks. Plus the one lower-tier swap offered for its saving
 * ({@link WEAPON_SAVING_SWAPS}), likewise the ★ of the saving weapon when a ★ is worn.
 *
 * @param {string} slot - The worn weapon's slot (main hand or two hand)
 * @param {string} currentHrid - The worn weapon
 * @param {Object} playerDTO - The loadout's player, for level requirements
 * @param {Object} gameData - Game data payload
 * @returns {Array<{hrid: string, name: string, sidegrade: boolean, saving: boolean}>}
 */
export function crossLineWeaponOptions(slot, currentHrid, playerDTO, gameData) {
    const details = gameData?.itemDetailMap || {};
    const current = details[currentHrid];
    const style = weaponStyleGroup(currentHrid, current);
    if (style === 'unknown') return [];
    const currentLevel = current?.itemLevel || 0;
    const baseHrid = currentHrid.replace(/_refined$/, '');
    const wornRefined = currentHrid.endsWith('_refined');
    const options = [];
    for (const [plainHrid, plain] of Object.entries(details)) {
        if (plainHrid.endsWith('_refined') || plainHrid === baseHrid) continue;
        if (plain?.equipmentDetail?.type !== slot) continue;
        const target = equivalentWeapon(plainHrid, wornRefined, details);
        if (!target || target.hrid === currentHrid) continue;
        const { hrid, item } = target;
        if (item.equipmentDetail?.type !== slot || !hasCombatStats(item)) continue;
        if (weaponStyleGroup(hrid, item) !== style) continue;
        if (!sameWeaponElement(item, current)) continue;
        if ((item.itemLevel || 0) < currentLevel) continue;
        if (!meetsLevelRequirements(item, playerDTO)) continue;
        options.push({
            hrid,
            name: item.name || hrid.split('/').pop(),
            sidegrade: (item.itemLevel || 0) === currentLevel,
            saving: false,
        });
    }
    const savingBase = WEAPON_SAVING_SWAPS.get(baseHrid);
    const savingTarget = savingBase ? equivalentWeapon(savingBase, wornRefined, details) : null;
    if (savingTarget?.item?.equipmentDetail?.type === slot && meetsLevelRequirements(savingTarget.item, playerDTO)) {
        options.push({
            hrid: savingTarget.hrid,
            name: savingTarget.item.name || savingTarget.hrid.split('/').pop(),
            sidegrade: false,
            saving: true,
        });
    }
    return options;
}

/** Highest level a house room can reach, until the room data says otherwise */
export const MAX_HOUSE_LEVEL = FALLBACK_MAX_HOUSE_ROOM_LEVEL;

/**
 * Highest level any guild shrine buff reaches, for the input that asks for one.
 *
 * The real ceiling is per buff and comes from the game's own cost table —
 * `guildBuffMaxLevel` reads it, and the generator clamps every target down to
 * it. This is only what a number box should refuse to go above, so it is the
 * highest of them rather than any one buff's.
 */
export const MAX_GUILD_SHRINE_LEVEL = 20;

/**
 * The shrine ceiling the game itself reports: the highest `maxLevel` in `guildShrineDetailMap` (20 for every
 * shrine, measured on the test server), or {@link MAX_GUILD_SHRINE_LEVEL} before that map has loaded.
 * @returns {number}
 */
export function getGuildShrineMaxLevel() {
    return maxGuildShrineLevel();
}

/**
 * Seed for one analysis run, or null to leave every sim on independent randomness.
 * Sharing a seed across the baseline and all candidates cancels the shared random
 * draws out of each delta; the setting exists because it also freezes the luck of
 * one particular sample into the absolute numbers.
 * @returns {number|null} Analysis seed
 */
function analysisSeed() {
    return config.getSettingValue('combatSim_sharedSeed', true) ? randomSeed() : null;
}

/** Combat skills evaluated by the Combat Levels advisor mode */
const COMBAT_LEVEL_SKILLS = [
    { key: 'staminaLevel', label: 'Stamina' },
    { key: 'intelligenceLevel', label: 'Intelligence' },
    { key: 'attackLevel', label: 'Attack' },
    { key: 'meleeLevel', label: 'Melee' },
    { key: 'defenseLevel', label: 'Defense' },
    { key: 'rangedLevel', label: 'Ranged' },
    { key: 'magicLevel', label: 'Magic' },
];

/**
 * Find the charm to wear while leveling a given combat skill: the equivalent
 * of the player's current charm attuned to that skill (matched by name tier,
 * e.g. "Expert Melee Charm" → "Expert Defense Charm"), or the highest-tier
 * charm for the skill when tiers can't be matched. Keeps the current charm's
 * enhancement level. Null when no charm for the skill exists.
 * @param {Object|null} currentCharm - Equipped charm ({hrid, enhancementLevel}) or null
 * @param {string} skillKey - DTO level key, e.g. "defenseLevel"
 * @param {Object} gameData - Game data
 * @param {string} [charmTier='auto'] - 'auto' (match the equipped charm's tier),
 *   'none' (no charm), or an explicit tier name prefix (e.g. 'Expert')
 * @param {number|null} [charmEnhancement=null] - Enhancement level to sim the charm at;
 *   null keeps the equipped charm's level (0 when nothing is equipped)
 * @returns {Object|null} Charm equipment entry or null
 */
export function findMatchingCharmForSkill(
    currentCharm,
    skillKey,
    gameData,
    charmTier = 'auto',
    charmEnhancement = null
) {
    if (charmTier === 'none') return null;

    const skillName = skillKey.replace('Level', '');
    const targetFocus = `/skills/${skillName}`;
    const enhancementLevel =
        Number.isFinite(charmEnhancement) && charmEnhancement >= 0
            ? Math.min(maxEnhancementLevel(gameData), Math.floor(charmEnhancement))
            : currentCharm?.enhancementLevel || 0;

    const currentDetail = currentCharm ? gameData.itemDetailMap[currentCharm.hrid] : null;
    // Explicit tier selection overrides matching from the equipped charm
    const tierPrefix = charmTier && charmTier !== 'auto' ? charmTier : currentDetail?.name?.split(' ')[0] || null;

    if (charmTier === 'auto' && currentDetail?.equipmentDetail?.combatStats?.focusTraining === targetFocus) {
        return { ...currentCharm, enhancementLevel };
    }

    let fallback = null;
    for (const [hrid, detail] of Object.entries(gameData.itemDetailMap)) {
        if (detail?.equipmentDetail?.type !== CHARM_SLOT) continue;
        if (detail.equipmentDetail.combatStats?.focusTraining !== targetFocus) continue;
        if (tierPrefix && detail.name?.startsWith(`${tierPrefix} `)) {
            return { hrid, enhancementLevel };
        }
        if (!fallback || (detail.itemLevel || 0) > (gameData.itemDetailMap[fallback.hrid]?.itemLevel || 0)) {
            fallback = { hrid, enhancementLevel };
        }
    }
    return fallback;
}

/**
 * The skill the player's weapon trains on its own: `primaryTraining` on the
 * weapon's combat stats, which the game credits 30% of all combat XP to no
 * matter what charm is worn (the other 70% goes to the charm's focus skill).
 * A bulwark names defense, a spear attack, other melee weapons melee, a bow
 * ranged, a staff magic; unarmed is melee.
 * @param {Object} playerDTO
 * @param {Object} gameData
 * @returns {string} Skill name, e.g. 'melee'
 */
export function getPrimaryTrainingSkill(playerDTO, gameData) {
    const weapon =
        playerDTO.equipment?.['/equipment_types/main_hand'] || playerDTO.equipment?.['/equipment_types/two_hand'];
    const stats = weapon ? gameData.itemDetailMap[weapon.hrid]?.equipmentDetail?.combatStats : null;
    const primary = stats?.primaryTraining?.split('/').pop();
    return primary || 'melee';
}

/**
 * Main skills trained by the player's weapon — just its primary training
 * skill, kept as a list for callers that iterate. With a focus charm on, the
 * weapon's 30% is the only XP that lands anywhere but the charm's skill, so
 * the style's wider XP map (attack *and* melee for a spear) is not what a
 * charm-wearing grinder actually trains.
 * @param {Object} playerDTO
 * @param {Object} gameData
 * @returns {Array<string>} Skill names, e.g. ['attack']
 */
export function getMainTrainingSkills(playerDTO, gameData) {
    return [getPrimaryTrainingSkill(playerDTO, gameData)];
}

/**
 * Combat skill keys irrelevant to the player's weapon style, excluded from
 * Combat Levels candidates: melee weapons don't sim Ranged/Magic, ranged
 * weapons don't sim Melee/Magic, magic weapons don't sim Melee/Ranged.
 * Attack is never excluded — it trains under every style (directly with a
 * spear, via the XP split otherwise). Unarmed counts as melee (the engine
 * sims it as smash); a weapon whose style can't be determined excludes
 * nothing.
 * @param {Object} playerDTO
 * @param {Object} gameData
 * @returns {Set<string>} Excluded DTO level keys, e.g. {'rangedLevel', 'magicLevel'}
 */
export function getStyleExcludedSkills(playerDTO, gameData) {
    const weapon =
        playerDTO.equipment?.['/equipment_types/main_hand'] || playerDTO.equipment?.['/equipment_types/two_hand'];
    const stats = weapon ? gameData.itemDetailMap[weapon.hrid]?.equipmentDetail?.combatStats : null;
    const style = weapon ? getItemDamageStyle(stats) : 'smash';
    if (style === 'ranged') return new Set(['meleeLevel', 'magicLevel']);
    if (style === 'magic') return new Set(['meleeLevel', 'rangedLevel']);
    if (style === 'unknown') return new Set();
    return new Set(['rangedLevel', 'magicLevel']);
}

/**
 * Get the next ability level target (next multiple of 10) above the current level.
 * Used as fallback when no explicit target level is provided.
 * @param {number} currentLevel - Current ability level
 * @returns {number|null} Next target level, or null if at the level cap
 */
function getNextAbilityBreakpoint(currentLevel) {
    const next = Math.ceil((currentLevel + 1) / 10) * 10;
    return next <= maxLevel() ? next : null;
}

/**
 * Get the next enhancement breakpoint above the current level.
 * Uses slot-specific breakpoints: jewelry gets +5, back gets +3/+5,
 * refined items start at +10 minimum — except capes (back slot), the one
 * item type reasonably refined below +10, which keep the back breakpoints.
 * @param {number} currentLevel - Current enhancement level
 * @param {string} slot - Equipment slot HRID
 * @param {string} itemHrid - Item HRID (used to detect refined items)
 * @returns {number|null} Next breakpoint level, or null if already at max
 */
function getNextBreakpoint(currentLevel, slot, itemHrid) {
    return getNextBreakpoints(currentLevel, slot, itemHrid, 1)[0] ?? null;
}

/**
 * The next `count` breakpoints above the current level for a slot and item, no higher than `cap`.
 * @param {number} currentLevel
 * @param {string} slot - Equipment type hrid
 * @param {string} itemHrid
 * @param {number} count
 * @param {number} [cap=Infinity]
 * @returns {number[]}
 */
function getNextBreakpoints(currentLevel, slot, itemHrid, count, cap = Infinity) {
    const breakpoints = breakpointsFor(itemHrid, {
        isBack: slot === '/equipment_types/back',
        isJewelry: JEWELRY_SLOTS.has(slot),
        backFirst: true,
    });
    return breakpoints.filter((bp) => bp > currentLevel && bp <= cap).slice(0, count);
}

/**
 * Find the Philosopher's accessory for a jewelry slot.
 * @param {string} slot - Equipment type hrid
 * @param {Object} gameData
 * @returns {{hrid: string, name: string}|null}
 */
function findPhiloAccessory(slot, gameData) {
    for (const [hrid, detail] of Object.entries(gameData.itemDetailMap || {})) {
        if (!hrid.startsWith(PHILO_HRID_PREFIX)) continue;
        if (detail?.equipmentDetail?.type !== slot) continue;
        return { hrid, name: detail.name || hrid.split('/').pop() };
    }
    return null;
}

/**
 * Offer Philosopher's accessories at +5 for every jewelry slot, regardless of
 * how enhanced the current accessory is. The normal tier/enhancement paths only
 * propose swaps at the current enhancement level, which hides the cheap +5
 * entry point behind, say, a +12 rebuy for someone wearing +12 jewelry.
 * @param {Object} playerDTO
 * @param {Object} gameData
 * @param {Array} candidates - Candidate list (mutated)
 */
function addPhiloAccessoryCandidates(playerDTO, gameData, candidates) {
    for (const slot of JEWELRY_SLOTS) {
        const equip = playerDTO.equipment?.[slot];
        // Empty slots aren't supported by candidate application (it matches on
        // the current item's hrid), so only suggest swaps for worn accessories
        if (!equip?.hrid) continue;

        const philo = findPhiloAccessory(slot, gameData);
        if (!philo || philo.hrid === equip.hrid) continue;

        const currentLevel = equip.enhancementLevel || 0;
        const alreadyQueued = candidates.some(
            (c) => c.slot === slot && c.upgradeHrid === philo.hrid && c.upgradeLevel === PHILO_START_LEVEL
        );
        if (alreadyQueued) continue;

        // Drop any same-slot swap to this philo item at a higher level: the
        // tier path proposes it at the worn enhancement level (a +12 rebuy for
        // +12 jewelry), which is the expensive version of this same upgrade
        for (let i = candidates.length - 1; i >= 0; i--) {
            const c = candidates[i];
            if (c.slot === slot && c.upgradeHrid === philo.hrid && c.upgradeLevel > PHILO_START_LEVEL) {
                candidates.splice(i, 1);
            }
        }

        const currentName = gameData.itemDetailMap[equip.hrid]?.name || equip.hrid.split('/').pop();
        candidates.push({
            slot,
            currentHrid: equip.hrid,
            currentLevel,
            upgradeHrid: philo.hrid,
            upgradeLevel: PHILO_START_LEVEL,
            description: `${currentName} +${currentLevel} → ${philo.name} +${PHILO_START_LEVEL}`,
            type: 'tier',
        });
    }
}

/**
 * Get the player's primary combat style from their weapon.
 *
 * Both weapon slots, because a two-handed weapon leaves `main_hand` empty — and
 * reading only the main hand made every bow, staff, bulwark and trident come
 * back 'unknown', which `isAbilityCompatible` reads as "offer universal
 * abilities only". Two-handed builds were silently getting no elemental or
 * ranged swap candidates at all.
 * @param {Object} playerDTO
 * @param {Object} gameData
 * @returns {string} e.g., 'slash', 'stab', 'smash', 'ranged', 'magic'
 */
export function getPlayerCombatStyle(playerDTO, gameData) {
    const weapon = playerDTO.equipment?.[MAIN_HAND_SLOT] || playerDTO.equipment?.[TWO_HAND_SLOT];
    if (!weapon) return 'unknown';
    const weaponDetails = gameData.itemDetailMap[weapon.hrid];
    const stats = weaponDetails?.equipmentDetail?.combatStats;
    if (!stats) return 'unknown';

    if (stats.rangedDamage > 0) return 'ranged';
    if (stats.magicDamage > 0) return 'magic';
    if (stats.stabDamage > 0) return 'stab';
    if (stats.slashDamage > 0) return 'slash';
    if (stats.smashDamage > 0) return 'smash';
    return 'unknown';
}

/**
 * Get the combat style of an ability from its effects.
 * Uses combatStyleHrid for damage abilities, buff typeHrid/skill multipliers for buffs.
 * @param {Object} abilityDetail - From abilityDetailMap
 * @returns {string} 'stab', 'slash', 'smash', 'ranged', 'magic', 'melee', 'physical', or 'universal'
 */
export function getAbilityCombatStyle(abilityDetail) {
    // Check for direct combat style on damage/heal effects
    for (const effect of abilityDetail.abilityEffects || []) {
        if (effect.combatStyleHrid) {
            return effect.combatStyleHrid.split('/').pop();
        }
    }

    // For buff abilities, analyze buff types and skill multipliers
    const buffTypes = new Set();
    const skillMultipliers = new Set();

    for (const effect of abilityDetail.abilityEffects || []) {
        if (effect.effectType?.includes('heal')) return 'universal';
        if (!effect.buffs) continue;
        for (const buff of effect.buffs) {
            if (buff.typeHrid) buffTypes.add(buff.typeHrid);
            if (buff.multiplierForSkillHrid) skillMultipliers.add(buff.multiplierForSkillHrid);
        }
    }

    // Skill multiplier is the strongest signal
    if (skillMultipliers.has('/skills/magic')) return 'magic';
    if (skillMultipliers.has('/skills/melee')) return 'melee';
    if (skillMultipliers.has('/skills/ranged')) return 'ranged';

    // Buff type analysis
    const hasElementalAmp =
        buffTypes.has('/buff_types/water_amplify') ||
        buffTypes.has('/buff_types/nature_amplify') ||
        buffTypes.has('/buff_types/fire_amplify');
    if (hasElementalAmp) return 'magic';

    const hasPhysicalAmp = buffTypes.has('/buff_types/physical_amplify');
    if (hasPhysicalAmp) return 'physical';

    // Attack speed without cast speed = physical only
    const hasAttackSpeed = buffTypes.has('/buff_types/attack_speed');
    const hasCastSpeed = buffTypes.has('/buff_types/cast_speed');
    if (hasAttackSpeed && !hasCastSpeed) return 'physical';

    // Universal buffs: attack_speed+cast_speed, damage, accuracy, evasion, armor, thorns, etc.
    return 'universal';
}

/**
 * Check if an ability is compatible with a player's weapon style.
 * @param {string} abilityStyle - From getAbilityCombatStyle()
 * @param {string} weaponStyle - From getPlayerCombatStyle()
 * @returns {boolean}
 */
export function isAbilityCompatible(abilityStyle, weaponStyle) {
    // Universal abilities work for everyone
    if (abilityStyle === 'universal') return true;

    // Magic abilities only for magic weapons
    if (abilityStyle === 'magic') return weaponStyle === 'magic';

    // Ranged abilities only for ranged weapons
    if (abilityStyle === 'ranged') return weaponStyle === 'ranged';

    // Physical (non-elemental amplify) works for all melee and ranged
    const meleeStyles = ['stab', 'slash', 'smash'];
    if (abilityStyle === 'physical') {
        return meleeStyles.includes(weaponStyle) || weaponStyle === 'ranged';
    }

    // Melee-specific (e.g., fierce aura with /skills/melee multiplier)
    if (abilityStyle === 'melee') return meleeStyles.includes(weaponStyle);

    // Specific melee sub-styles (stab/slash/smash abilities) work with any melee weapon
    if (meleeStyles.includes(abilityStyle)) return meleeStyles.includes(weaponStyle);

    return abilityStyle === weaponStyle;
}

/**
 * Classify an item's combat role based on its primary offensive/defensive stats.
 * Items with the same role are valid tier comparison targets.
 * @param {Object} combatStats - equipmentDetail.combatStats
 * @returns {string} Role identifier
 */
function getItemRole(combatStats) {
    if (!combatStats) return 'unknown';

    // Check for elemental amplify — sub-classifies magic gear by element
    const fireAmp = combatStats.fireAmplify || 0;
    const natureAmp = combatStats.natureAmplify || 0;
    const waterAmp = combatStats.waterAmplify || 0;

    if (fireAmp > 0 || natureAmp > 0 || waterAmp > 0) {
        if (fireAmp >= natureAmp && fireAmp >= waterAmp) return 'magic_fire';
        if (natureAmp >= fireAmp && natureAmp >= waterAmp) return 'magic_nature';
        return 'magic_water';
    }

    // Check for primary offensive stats (exclude defensiveDamage — it's a tank stat)
    const stab = combatStats.stabDamage || 0;
    const slash = combatStats.slashDamage || 0;
    const smash = combatStats.smashDamage || 0;
    const ranged = combatStats.rangedDamage || 0;
    const magic = combatStats.magicDamage || 0;
    const melee = stab + slash + smash;

    // An all-style piece (every damage stat positive — the Philosopher's
    // Necklace) belongs to no single role; classifying it by the tie-winner
    // barred it from replacing styleless jewelry. See getItemDamageStyle.
    if (stab > 0 && slash > 0 && smash > 0 && ranged > 0 && magic > 0) return 'unknown';

    // If item has offensive damage stats, classify by highest.
    // Melee is subdivided by damage style so stab/slash/smash weapons form separate tier groups —
    // one combined 'melee' group let sortIndex ordering offer a spear user a slash sword as the
    // "next tier".
    if (melee > 0 || ranged > 0 || magic > 0) {
        if (ranged >= melee && ranged >= magic) return 'ranged';
        if (magic >= melee && magic >= ranged) return 'magic';
        if (stab >= slash && stab >= smash) return 'melee_stab';
        if (slash >= stab && slash >= smash) return 'melee_slash';
        return 'melee_smash';
    }

    // Items with only defensiveDamage and no offensive damage are tanks
    if (combatStats.defensiveDamage > 0) return 'defensive';

    // Check accuracy as secondary signal
    const stabAcc = combatStats.stabAccuracy || 0;
    const slashAcc = combatStats.slashAccuracy || 0;
    const smashAcc = combatStats.smashAccuracy || 0;
    const meleeAcc = stabAcc + slashAcc + smashAcc;
    const rangedAcc = combatStats.rangedAccuracy || 0;
    const magicAcc = combatStats.magicAccuracy || 0;

    if (meleeAcc > 0 || rangedAcc > 0 || magicAcc > 0) {
        if (rangedAcc >= meleeAcc && rangedAcc >= magicAcc) return 'ranged';
        if (magicAcc >= meleeAcc && magicAcc >= rangedAcc) return 'magic';
        if (stabAcc >= slashAcc && stabAcc >= smashAcc) return 'melee_stab';
        if (slashAcc >= stabAcc && slashAcc >= smashAcc) return 'melee_slash';
        return 'melee_smash';
    }

    // Defensive/utility gear — armor, evasion, HP
    return 'defensive';
}

/**
 * Get equipment tier progression for a given slot, grouped by role.
 * @param {Object} gameData - Game data from buildGameDataPayload()
 * @returns {Object} Map of "slot|role" → sorted item entries (weakest to strongest)
 */
export function getEquipmentTierProgression(gameData) {
    const progression = {};

    for (const [itemHrid, item] of Object.entries(gameData.itemDetailMap)) {
        if (!item.equipmentDetail?.type) continue;
        if (!item.equipmentDetail.combatStats) continue;
        if (!hasCombatStats(item)) continue;

        const slot = item.equipmentDetail.type;
        const role = getItemRole(item.equipmentDetail.combatStats);
        const key = `${slot}|${role}`;
        if (!progression[key]) {
            progression[key] = [];
        }

        progression[key].push({
            hrid: itemHrid,
            itemLevel: item.itemLevel || 0,
            sortIndex: item.sortIndex ?? 9999,
            name: item.name,
        });
    }

    // Sort each group by itemLevel (primary), then refined after non-refined, then sortIndex
    for (const key of Object.keys(progression)) {
        progression[key].sort((a, b) => {
            if (a.itemLevel !== b.itemLevel) return a.itemLevel - b.itemLevel;
            const aRefined = a.hrid.endsWith('_refined') ? 1 : 0;
            const bRefined = b.hrid.endsWith('_refined') ? 1 : 0;
            if (aRefined !== bRefined) return aRefined - bRefined;
            return a.sortIndex - b.sortIndex;
        });
    }

    return progression;
}

/** Combat-relevant stats that affect simulation outcomes */
const COMBAT_STATS = new Set([
    'stabAccuracy',
    'slashAccuracy',
    'smashAccuracy',
    'rangedAccuracy',
    'magicAccuracy',
    'stabDamage',
    'slashDamage',
    'smashDamage',
    'rangedDamage',
    'magicDamage',
    'defensiveDamage',
    'taskDamage',
    'physicalAmplify',
    'waterAmplify',
    'natureAmplify',
    'fireAmplify',
    'healingAmplify',
    'stabEvasion',
    'slashEvasion',
    'smashEvasion',
    'rangedEvasion',
    'magicEvasion',
    'armor',
    'waterResistance',
    'natureResistance',
    'fireResistance',
    'maxHitpoints',
    'maxManapoints',
    'lifeSteal',
    'hpRegenPer10',
    'mpRegenPer10',
    'physicalThorns',
    'elementalThorns',
    'criticalRate',
    'criticalDamage',
    'armorPenetration',
    'waterPenetration',
    'naturePenetration',
    'firePenetration',
    'abilityHaste',
    'tenacity',
    'manaLeech',
    'castSpeed',
    'threat',
    'parry',
    'mayhem',
    'pierce',
    'curse',
    'fury',
    'weaken',
    'ripple',
    'bloom',
    'blaze',
    'attackSpeed',
    'autoAttackDamage',
    'abilityDamage',
    'retaliation',
    'finisher',
    'maxHitpointsRatio',
    'maxManapointsRatio',
]);

/**
 * Check if an item has any combat-relevant stats (not just utility like foodSlots).
 * @param {Object} itemDetails - Item detail from itemDetailMap
 * @returns {boolean}
 */
export function hasCombatStats(itemDetails) {
    if (!itemDetails?.equipmentDetail?.combatStats) return false;
    for (const stat of Object.keys(itemDetails.equipmentDetail.combatStats)) {
        if (COMBAT_STATS.has(stat) && itemDetails.equipmentDetail.combatStats[stat] !== 0) {
            return true;
        }
    }
    return false;
}

/**
 * The "what you wear now → what this buys" line for a swap.
 *
 * Every piece on both sides carries its own enhancement level. The old shape
 * put a single `(+7)` at the end, which said one level for the whole change and
 * silently attributed the worn piece's level to the piece coming in — only ever
 * correct because a tier swap happens to keep the enhancement. Spelling both
 * sides out means the label stays true when they differ, which is exactly what
 * the refined-item clamp makes happen.
 *
 * @param {string} fromName - The piece being replaced
 * @param {number} fromLevel - Its enhancement level
 * @param {string[]} toNames - The pieces coming in, in display order
 * @param {number[]} toLevels - Their enhancement levels, in the same order
 * @returns {string} Description
 */
function swapDescription(fromName, fromLevel, toNames, toLevels) {
    const to = toNames.map((name, index) => labelItemWithLevel(name, toLevels[index] ?? toLevels[0] ?? 0)).join(' + ');
    return `${labelItemWithLevel(fromName, fromLevel)} → ${to}`;
}

/**
 * Rebuild a swap's description from the names it was built with.
 *
 * Kept alongside `swapLabel` on the candidate so a later change to the levels —
 * the refined clamp is the only one — can redraw the line rather than patch the
 * end of the string it produced. The clamp used to do exactly that, with a
 * regex for the trailing `(+4)`, which the per-piece shape no longer has.
 *
 * @param {Object} candidate - A candidate carrying `swapLabel`
 * @returns {string} Description
 */
function redescribeSwap(candidate) {
    const levels = candidate.addedSlots
        ? Object.values(candidate.addedSlots).map((item) => item.enhancementLevel || 0)
        : [candidate.upgradeLevel];
    return swapDescription(candidate.swapLabel.from, candidate.currentLevel, candidate.swapLabel.to, levels);
}

/**
 * Is this the charm slot's item?
 *
 * A charm carries `focusTraining` — the skill hrid that takes 70% of the
 * combat experience (engine/player.js, engine/sim-result.js) — and often
 * nothing else. `focusTraining` is a skill hrid rather than a number, so it is
 * not in COMBAT_STATS and `hasCombatStats` reads a pure-focus charm as inert:
 * the charm slot was skipped in the equipment loop entirely, and no charm level
 * or tier ever reached the candidate list. Charms are ordinary marketplace
 * equipment that enhance and tier up like the rest, so they are let through on
 * being a charm rather than on carrying a stat the table happens to rank.
 *
 * @param {Object} itemDetails - Item detail from itemDetailMap
 * @returns {boolean}
 */
function isCharmItem(itemDetails) {
    return itemDetails?.equipmentDetail?.type === CHARM_SLOT;
}

/**
 * The next charm up from the one worn, staying on the same focus skill.
 *
 * Charm families are distinguished by item level rather than by a crafting
 * chain, so the tier walk the rest of the equipment loop uses finds nothing for
 * them. "Next" is the lowest item level strictly above the current charm's,
 * which is one step rather than the whole family — the same single-step rule
 * every other slot's tier candidate follows.
 *
 * Swapping the focus skill is deliberately not a candidate: that is a decision
 * about which skill to train, not an upgrade, and it would put one row per
 * combat skill into a table that ranks on gold.
 *
 * @param {string} currentHrid - The equipped charm
 * @param {Object} gameData - Game data payload
 * @returns {{hrid: string, name: string}|null} The next charm, if there is one
 */
function nextCharmTier(currentHrid, gameData) {
    const current = gameData?.itemDetailMap?.[currentHrid];
    if (!isCharmItem(current)) return null;

    const focus = current.equipmentDetail.combatStats?.focusTraining;
    const currentItemLevel = current.itemLevel || 0;

    let best = null;
    for (const [hrid, detail] of Object.entries(gameData.itemDetailMap || {})) {
        if (hrid === currentHrid || !isCharmItem(detail)) continue;
        if ((detail.equipmentDetail.combatStats?.focusTraining || '') !== (focus || '')) continue;
        const itemLevel = detail.itemLevel || 0;
        if (itemLevel <= currentItemLevel) continue;
        if (!best || itemLevel < best.itemLevel) {
            best = { hrid, name: detail.name || hrid.split('/').pop(), itemLevel };
        }
    }
    return best ? { hrid: best.hrid, name: best.name } : null;
}

/**
 * Build a map of valid tier upgrades based on crafting/production chains.
 * An item X can upgrade to item Y if Y's crafting action uses X as:
 *   - upgradeItemHrid (direct upgrade chain), OR
 *   - one of its inputItems (combination recipes like Philosopher's)
 *
 * Only considers equipment outputs and equipment inputs.
 * @param {Object} gameData
 * @returns {Map<string, Set<string>>} itemHrid → Set of possible upgrade output hrids
 */
function buildUpgradeMap(gameData) {
    const map = new Map();

    for (const action of Object.values(gameData.actionDetailMap)) {
        if (!action.outputItems?.length) continue;
        const outputHrid = action.outputItems[0].itemHrid;

        // Only consider equipment outputs
        const outputItem = gameData.itemDetailMap[outputHrid];
        if (!outputItem?.equipmentDetail?.type) continue;

        // upgradeItemHrid → output (direct upgrade chain)
        if (action.upgradeItemHrid) {
            const upgradeItem = gameData.itemDetailMap[action.upgradeItemHrid];
            if (upgradeItem?.equipmentDetail?.type) {
                if (!map.has(action.upgradeItemHrid)) map.set(action.upgradeItemHrid, new Set());
                map.get(action.upgradeItemHrid).add(outputHrid);
            }
        }

        // inputItems → output (combination recipes like Philosopher's)
        if (action.inputItems) {
            for (const input of action.inputItems) {
                const inputItem = gameData.itemDetailMap[input.itemHrid];
                if (!inputItem?.equipmentDetail?.type) continue;

                if (!map.has(input.itemHrid)) map.set(input.itemHrid, new Set());
                map.get(input.itemHrid).add(outputHrid);
            }
        }
    }

    return map;
}

/**
 * Get the primary damage style of an item's combat stats.
 * @param {Object} combatStats - Item combat stats
 * @returns {string} 'slash', 'stab', 'smash', 'ranged', 'magic', or 'unknown'
 */
function getItemDamageStyle(combatStats) {
    if (!combatStats) return 'unknown';
    const slash = combatStats.slashDamage || 0;
    const stab = combatStats.stabDamage || 0;
    const smash = combatStats.smashDamage || 0;
    const ranged = combatStats.rangedDamage || 0;
    const magic = combatStats.magicDamage || 0;

    // An accessory that raises every style at once (the Philosopher's
    // Necklace: slash/stab/smash/ranged/magic all equal) has no style of its
    // own. Letting slash win the five-way tie called it a melee piece, and the
    // substitution filter then refused it to every loadout wearing a styleless
    // necklace — the swap vanished from the upgrade table entirely.
    if (slash > 0 && stab > 0 && smash > 0 && ranged > 0 && magic > 0) return 'unknown';
    if (slash >= stab && slash >= smash && slash >= ranged && slash >= magic && slash > 0) return 'slash';
    if (stab >= slash && stab >= smash && stab >= ranged && stab >= magic && stab > 0) return 'stab';
    if (smash >= slash && smash >= stab && smash >= ranged && smash >= magic && smash > 0) return 'smash';
    if (ranged >= slash && ranged >= stab && ranged >= smash && ranged >= magic && ranged > 0) return 'ranged';
    if (magic > 0) return 'magic';
    return 'unknown';
}

/**
 * Which attack styles an item's offensive stats are for.
 *
 * An off-hand carrying melee accuracy is a melee off-hand, whatever else it
 * gives — pairing it with a crossbow offers a bow user a shield whose entire
 * offensive contribution is dead weight.
 *
 * @param {Object} stats - `equipmentDetail.combatStats`
 * @returns {Set<string>} Any of `magic`, `ranged`, `melee`; empty when the piece
 *   is purely defensive and so fits any style
 */
export function offensiveStyles(stats = {}) {
    const styles = new Set();
    if ((stats.magicDamage || 0) > 0 || (stats.magicAccuracy || 0) > 0) styles.add('magic');
    if ((stats.rangedDamage || 0) > 0 || (stats.rangedAccuracy || 0) > 0) styles.add('ranged');
    const meleeDamage = (stats.stabDamage || 0) + (stats.slashDamage || 0) + (stats.smashDamage || 0);
    const meleeAccuracy = (stats.stabAccuracy || 0) + (stats.slashAccuracy || 0) + (stats.smashAccuracy || 0);
    if (meleeDamage > 0 || meleeAccuracy > 0) styles.add('melee');
    return styles;
}

/**
 * Find candidate off-hand items for a given combat style and level range.
 * Returns up to two options (deduped):
 *  - Style-matched: highest-itemLevel off-hand whose offensive stats match the
 *    weapon's damage style (e.g. Manticore Shield for ranged).
 *  - Highest-itemLevel: the strongest off-hand by item level among those that
 *    fit the style — either matching it or carrying no offensive stats at all.
 *
 * That second one used to be the strongest off-hand *overall*, which paired a
 * ranged main hand with a melee shield and offered it as an upgrade. An
 * off-hand built for another style is not a better off-hand, whatever its item
 * level says; a purely defensive one is still fair game for anybody.
 *
 * @param {Object} gameData - Game data
 * @param {string} damageStyle - Primary damage style of the weapon
 * @param {number} maxItemLevel - Maximum item level to consider
 * @returns {Array<{hrid: string, itemLevel: number}>}
 */
function findBestOffHand(gameData, damageStyle, maxItemLevel) {
    const family = damageStyle === 'magic' ? 'magic' : damageStyle === 'ranged' ? 'ranged' : 'melee';

    let styleMatched = null; // highest-itemLevel off-hand with style-matched stats
    let highest = null; // highest-itemLevel off-hand overall (with magic-exclusion for non-magic)

    for (const [itemHrid, item] of Object.entries(gameData.itemDetailMap)) {
        const eq = item.equipmentDetail;
        if (!eq || eq.type !== '/equipment_types/off_hand') continue;
        if (!hasCombatStats(item)) continue;
        if ((item.itemLevel || 0) > maxItemLevel) continue;

        const level = item.itemLevel || 0;
        const styles = offensiveStyles(eq.combatStats);

        // An off-hand whose offensive stats are for another style is not an
        // upgrade for this weapon at any item level; one with none at all is
        // pure defence and fits anybody
        if ([...styles].some((style) => style !== family)) continue;

        if (!highest || level > highest.itemLevel) {
            highest = { hrid: itemHrid, itemLevel: level };
        }

        // Style-matched: the highest one that actually contributes to this
        // weapon's damage, rather than merely not clashing with it
        if (styles.has(family) && (!styleMatched || level > styleMatched.itemLevel)) {
            styleMatched = { hrid: itemHrid, itemLevel: level };
        }
    }

    const out = [];
    if (styleMatched) out.push({ hrid: styleMatched.hrid, itemLevel: styleMatched.itemLevel });
    if (highest && (!styleMatched || highest.hrid !== styleMatched.hrid)) {
        out.push({ hrid: highest.hrid, itemLevel: highest.itemLevel });
    }
    return out;
}

/**
 * How much taskDamage the item(s) a candidate equips would carry.
 *
 * Read off the item rather than measured by simulation on purpose: the sims
 * that rank candidates are generic zone fights, run with task damage switched
 * off, so a task badge measures there as exactly what it is off task — inert.
 * This number exists only so the row can name the conditional gain it is *not*
 * counting.
 *
 * @param {Object} candidate - An upgrade candidate
 * @param {Object} gameData - Game data from buildGameDataPayload()
 * @returns {number} Base taskDamage ratio across the equipped items, 0 if none
 */
function candidateTaskDamage(candidate, gameData) {
    const items = [];
    if (candidate?.upgradeHrid) items.push(candidate.upgradeHrid);
    if (candidate?.addedSlots) {
        for (const item of Object.values(candidate.addedSlots)) {
            if (item?.hrid) items.push(item.hrid);
        }
    }

    let total = 0;
    for (const hrid of items) {
        total += gameData?.itemDetailMap?.[hrid]?.equipmentDetail?.combatStats?.taskDamage || 0;
    }
    return total;
}

/**
 * The slot a fill candidate should land in on this particular ability bar.
 *
 * The special slot holds exactly one thing and is the same slot on every
 * loadout, so a special-slot fill is slot 0 or nowhere. Anything else takes the
 * first free slot past it, which differs from bar to bar — hence resolving it
 * against the bar in hand rather than trusting the index the candidate was born
 * with.
 *
 * @param {Array} abilities - A loadout's ability bar
 * @param {string} slot - The candidate's slot, e.g. `ability_3`
 * @returns {number} The slot index (the candidate's own when this bar still has it free, else the first free
 *   ordinary slot), or -1 when this bar has nothing free
 */
function freeAbilitySlot(abilities, slot) {
    if (slot === 'ability_0') return abilities.length > 0 && !abilities[0] ? 0 : -1;
    // The slot the candidate was analysed in, while this bar still has it free: the cast order depends on it
    const assigned = parseInt(String(slot).split('_')[1], 10);
    if (assigned > 0 && assigned < abilities.length && !abilities[assigned]) return assigned;
    return abilities.findIndex((ability, index) => index > 0 && !ability);
}

/**
 * Whether the guide would let one ability replace another.
 *
 * Two rules, and they are the whole of what "based on the build guide" means
 * for a swap:
 *
 * - An ability the guide does **not** ask for is fair game to replace. That is
 *   the point — the off-guide ability in slot 4 is what a spear build wants
 *   Puncture in.
 * - An ability the guide **does** ask for is left alone, unless the newcomer is
 *   its OR-alternative. This is what keeps `Critical Aura → Fierce Aura` and
 *   `Shield Bash → Retribution` on the table while stopping the generator
 *   proposing that a spear build drop the Frenzy the guide just asked it to
 *   run in favour of Puncture.
 *
 * Group membership is always read from the archetype's *whole* set, never from
 * the aura-only subset — otherwise aura-only mode would treat every
 * non-signature guide ability as off-guide and offer to replace it.
 *
 * @param {Object} guide - From `buildGuidePlan`
 * @param {string} currentHrid - The equipped ability that would be displaced
 * @param {string} incomingHrid - The ability being offered
 * @returns {boolean}
 */
function guideSwapAllowed(guide, currentHrid, incomingHrid) {
    const currentGroup = guide.memberOf.get(currentHrid);
    if (currentGroup === undefined) return true;
    return guide.memberOf.get(incomingHrid) === currentGroup;
}

/**
 * Guide abilities for the slots a loadout has left empty.
 *
 * An empty slot is the commonest reason a build is missing its aura, and the
 * slot loop above skips empty slots entirely — it is built around replacing one
 * ability with another. This fills them instead: each guide ability the loadout
 * is not already casting goes into the first slot that can hold it, once, at
 * the level of the book you already own (Lv1 when you own none, which is what
 * buying the book would get you).
 *
 * Only on the guide path. Doing it for the fallback path would offer every
 * ability in the game for every empty slot.
 *
 * @param {Object} playerDTO - Player DTO with abilities
 * @param {Object} gameData - Game data payload
 * @param {Object} guide - From `buildGuidePlan`
 * @param {Array} candidates - Candidate list (mutated)
 * @param {Object} options - The generator's options; `isSelf` is false for an imported profile or party member, whose
 *   book bag the live character's `ownedAbility` read cannot answer for
 */
function addGuideEmptySlotCandidates(playerDTO, gameData, guide, candidates, options) {
    const isSelf = options.isSelf !== false;
    const abilities = playerDTO.abilities || [];
    const equipped = new Set(abilities.filter((a) => a).map((a) => a.hrid));
    const slotOpen = abilitySlotUnlocks(playerDTO, gameData);
    const specialSlotFree = abilities.length > 0 && !abilities[0] && slotOpen[0] !== false;
    // The ordinary slots that are empty AND open. Offers are spread over them, so two distinct abilities that fit
    // two open slots are not filed under one slot (and so refused together); with more offers than slots the rest
    // are alternatives for the same slots
    const freeNormals = [];
    abilities.forEach((ability, index) => {
        if (index > 0 && !ability && slotOpen[index] !== false) freeNormals.push(index);
    });
    let normalOffers = 0;

    for (const abHrid of guide.offers) {
        const abDetail = gameData.abilityDetailMap?.[abHrid];
        if (!abDetail || equipped.has(abHrid)) continue;
        if (!(abDetail.isSpecialAbility ? specialSlotFree : freeNormals.length > 0)) continue;
        if (!canLearnAbility(abHrid, playerDTO, gameData, options)) continue;
        let slotIdx;
        if (abDetail.isSpecialAbility) {
            slotIdx = 0;
        } else {
            slotIdx = freeNormals[normalOffers % freeNormals.length];
            normalOffers++;
        }
        // No style guard here: every abHrid is a guide offer, and the guide's set
        // is style-correct by construction (see the swap loop). The heuristic would
        // wrongly drop a universal aura into an empty special slot.

        const level = Math.max(1, ownedAbility(abHrid, isSelf)?.level || 0);
        const swapName = abDetail.name || abHrid.split('/').pop();
        candidates.push({
            slot: `ability_${slotIdx}`,
            // No `replacesHrid`: this one is about filling a slot rather than
            // displacing an ability. `fillsFreeSlot` says so out loud, because
            // the slot number on it belongs to the loadout it was generated
            // from — pooled across a labyrinth it would otherwise be written
            // over whatever another loadout keeps in that slot.
            fillsFreeSlot: true,
            currentHrid: abHrid,
            currentLevel: 0,
            upgradeHrid: abHrid,
            upgradeLevel: level,
            description: `Empty slot → ${swapName} (Lv${level})`,
            type: 'ability_swap',
        });
    }
}

/**
 * Generate upgrade candidates for a player's equipment and/or abilities.
 * @param {Object} playerDTO - Player DTO with equipment
 * @param {Object} gameData - Game data from buildGameDataPayload()
 * @param {string} [mode='equipment'] - 'equipment' or 'abilities'
 * @param {number} [abilityTargetLevel=0] - Target level or increment for ability upgrades
 * @param {string} [abilityLevelType='increment'] - 'increment' (add N levels), 'target' (absolute level) or 'next_multiple' (N is a step)
 * @param {Object} [communityBuffs=null] - Configured community buffs, for the 'community_buff' set
 * @param {number} [guildShrineTargetLevel=0] - Absolute shrine buff level to buy up to; 0 means one level up
 * @param {Object} [options] - `{ abilitySteps, auraSwapsOnly, houseWinRateOnly, skipSkillingRooms, communityBuffTargetLevel,
 *   guildShrineTargets, isSelf }`. `houseWinRateOnly` narrows the house set to rooms that can move
 *   a fight's outcome, for an analysis ranked on win rate alone; `skipSkillingRooms` applies that
 *   same narrower set to the ordinary advisor; `communityBuffTargetLevel` buys several buff levels
 *   at once; `guildShrineTargets` is a per-shrine target map that takes
 *   precedence over `guildShrineTargetLevel`, skipping any shrine it does not name;
 *   `guildShrineCapToGuild` limits shrine targets to the guild's own shrine building levels. `isSelf`
 *   (default true) gates the guide's empty-slot fill level off the live character's own book
 *   bag — false for an imported profile or party member, who the sim has no book bag for. `unlearnable` is a Map
 *   told of each ability not offered because its book cannot be learned yet (see `canLearnAbility`).
 * @returns {Array} Candidates: [{slot, currentHrid, currentLevel, upgradeHrid, upgradeLevel, description, type}]
 */
export function generateCandidates(
    playerDTO,
    gameData,
    mode = 'equipment',
    abilityTargetLevel = 0,
    abilityLevelType = 'increment',
    skipBackSlot = false,
    combatLevelTargets = null,
    abilityTargets = null,
    houseTargetLevel = 0,
    houseTargets = null,
    communityBuffs = null,
    guildShrineTargetLevel = 0,
    options = {}
) {
    const candidates = [];

    if (mode === 'equipment') {
        const tierProgression = getEquipmentTierProgression(gameData);
        const upgradeMap = buildUpgradeMap(gameData);
        const enhancementSteps = normalizeLevelSteps(options?.enhancementSteps);
        // 'levels' walks +1 at a time; anything else walks the breakpoint list
        const stepByLevel = options?.enhancementStepKind === 'levels';
        // The game's cap, never past what the enhancement cost solver can price
        const enhancementCap = Math.min(maxEnhancementLevel(gameData), ENHANCEMENT_SOLVER_MAX_LEVEL);

        for (const [slot, equip] of Object.entries(playerDTO.equipment)) {
            if (!equip) continue;

            const currentHrid = equip.hrid;
            const currentLevel = equip.enhancementLevel || 0;
            const itemDetails = gameData.itemDetailMap[currentHrid];

            // Trinkets are kept in the table even though these rankings run off
            // task, where a pure task trinket measures as inert: a trinket can
            // carry ordinary combat stats too, and those do rank. What the row
            // must not do is bank the taskDamage — the caveat set below says so.
            if (skipBackSlot && slot === '/equipment_types/back') continue;
            // Charms are the exception: what they carry is a focus-training skill
            // rather than a ranked stat, and gating them on stats hid every charm
            // level and tier from the table. See `isCharmItem`.
            if (!hasCombatStats(itemDetails) && !isCharmItem(itemDetails)) continue;

            // Enhancement upgrade: the next breakpoint, as always, and with the Steps box above 1 the next N
            // breakpoints (+5 → +7, +10, +12 on most gear) or, by level, the next N levels (+6, +7, +8), capped at
            // the game's max enhancement level
            const nextBP = getNextBreakpoint(currentLevel, slot, currentHrid);
            const enhancementLevels = new Set(nextBP ? [nextBP] : []);
            if (enhancementSteps > 1) {
                const stepLevels = stepByLevel
                    ? singleStepLevels(currentLevel, enhancementSteps, enhancementCap)
                    : getNextBreakpoints(currentLevel, slot, currentHrid, enhancementSteps, enhancementCap);
                for (const level of stepLevels) {
                    enhancementLevels.add(level);
                }
            }
            const itemName = gameData.itemDetailMap[currentHrid]?.name || currentHrid.split('/').pop();
            for (const level of [...enhancementLevels].sort((a, b) => a - b)) {
                candidates.push({
                    slot,
                    currentHrid,
                    currentLevel,
                    upgradeHrid: currentHrid,
                    upgradeLevel: level,
                    description: `${itemName} +${currentLevel} → +${level}`,
                    type: 'enhancement',
                });
            }

            // Tier upgrade
            const role = getItemRole(itemDetails?.equipmentDetail?.combatStats);

            if (role === 'defensive') {
                // Defensive items: use crafting chain (upgrade path + combination recipes)
                const upgrades = upgradeMap.get(currentHrid);
                if (upgrades) {
                    for (const upgradeHrid of upgrades) {
                        const upgradeItem = gameData.itemDetailMap[upgradeHrid];
                        if (!upgradeItem?.equipmentDetail) continue;
                        if (upgradeItem.equipmentDetail.type !== slot) continue;
                        const upgradeRole = getItemRole(upgradeItem.equipmentDetail?.combatStats);
                        if (upgradeRole !== 'defensive') continue;

                        const upgradeName = upgradeItem.name || upgradeHrid.split('/').pop();
                        const currentName = itemDetails?.name || currentHrid.split('/').pop();
                        candidates.push({
                            slot,
                            currentHrid,
                            currentLevel,
                            upgradeHrid,
                            upgradeLevel: currentLevel,
                            swapLabel: { from: currentName, to: [upgradeName] },
                            description: swapDescription(currentName, currentLevel, [upgradeName], [currentLevel]),
                            type: 'tier',
                        });
                    }
                }
            } else {
                // Offensive items: keep existing role-based tier progression
                const slotKey = `${slot}|${role}`;
                const slotItems = tierProgression[slotKey];
                const offensiveCurrentName = itemDetails?.name || currentHrid.split('/').pop();
                const offensiveCandidateHrids = new Set();
                if (slotItems) {
                    const currentIdx = slotItems.findIndex((item) => item.hrid === currentHrid);
                    if (currentIdx >= 0 && currentIdx < slotItems.length - 1) {
                        const currentItemLevel = itemDetails?.itemLevel || 0;
                        const currentIsRefined = currentHrid.endsWith('_refined');

                        // The group is item-level sorted, so the immediate neighbour can be
                        // a same-level sibling — a paid sidegrade, not an upgrade. Walk
                        // forward to the first genuinely better entry: a higher item level,
                        // or the refined variant of a non-refined item (same level, better
                        // stats). Refined → another refined at the same level is a sidegrade.
                        let nextTier = null;
                        for (let i = currentIdx + 1; i < slotItems.length; i++) {
                            const contender = slotItems[i];
                            const isUpgrade =
                                contender.itemLevel > currentItemLevel ||
                                (!currentIsRefined && contender.hrid.endsWith('_refined'));
                            if (isUpgrade) {
                                nextTier = contender;
                                break;
                            }
                        }

                        if (nextTier) {
                            const nextName = nextTier.name || nextTier.hrid.split('/').pop();
                            candidates.push({
                                slot,
                                currentHrid,
                                currentLevel,
                                upgradeHrid: nextTier.hrid,
                                upgradeLevel: currentLevel,
                                swapLabel: { from: offensiveCurrentName, to: [nextName] },
                                description: swapDescription(
                                    offensiveCurrentName,
                                    currentLevel,
                                    [nextName],
                                    [currentLevel]
                                ),
                                type: 'tier',
                            });
                            offensiveCandidateHrids.add(nextTier.hrid);
                        }

                        // Also suggest the highest non-refined item in the same slot|role
                        // when the player is already wearing high-tier gear (T60+). This
                        // surfaces direct T95 jumps (e.g. Sighted → Marksman) that the
                        // single-step progression would otherwise hide behind T75 stepping
                        // stones.
                        if (currentItemLevel >= 60) {
                            let highestNonRefined = null;
                            for (let i = slotItems.length - 1; i >= 0; i--) {
                                if (!slotItems[i].hrid.endsWith('_refined')) {
                                    highestNonRefined = slotItems[i];
                                    break;
                                }
                            }
                            if (
                                highestNonRefined &&
                                highestNonRefined.hrid !== currentHrid &&
                                highestNonRefined.hrid !== nextTier?.hrid &&
                                highestNonRefined.itemLevel > currentItemLevel
                            ) {
                                const highestName = highestNonRefined.name || highestNonRefined.hrid.split('/').pop();
                                candidates.push({
                                    slot,
                                    currentHrid,
                                    currentLevel,
                                    upgradeHrid: highestNonRefined.hrid,
                                    upgradeLevel: currentLevel,
                                    swapLabel: { from: offensiveCurrentName, to: [highestName] },
                                    description: swapDescription(
                                        offensiveCurrentName,
                                        currentLevel,
                                        [highestName],
                                        [currentLevel]
                                    ),
                                    type: 'tier',
                                });
                                offensiveCandidateHrids.add(highestNonRefined.hrid);
                            }
                        }
                    }
                }

                // Also walk the crafting-chain upgradeMap for offensive items so that
                // direct upgrade-action targets — most importantly the refined version
                // of the current weapon (e.g. Furious Spear → Furious Spear ★) — surface
                // even when the role-grouped progression would step sideways to a
                // different damage style first.
                const offensiveUpgrades = upgradeMap.get(currentHrid);
                if (offensiveUpgrades) {
                    for (const upgradeHrid of offensiveUpgrades) {
                        if (offensiveCandidateHrids.has(upgradeHrid)) continue;
                        if (upgradeHrid === currentHrid) continue;
                        const upgradeItem = gameData.itemDetailMap[upgradeHrid];
                        if (!upgradeItem?.equipmentDetail) continue;
                        if (upgradeItem.equipmentDetail.type !== slot) continue;
                        const upgradeRole = getItemRole(upgradeItem.equipmentDetail?.combatStats);
                        if (upgradeRole !== role) continue;

                        const upgradeName = upgradeItem.name || upgradeHrid.split('/').pop();
                        candidates.push({
                            slot,
                            currentHrid,
                            currentLevel,
                            upgradeHrid,
                            upgradeLevel: currentLevel,
                            swapLabel: { from: offensiveCurrentName, to: [upgradeName] },
                            description: swapDescription(
                                offensiveCurrentName,
                                currentLevel,
                                [upgradeName],
                                [currentLevel]
                            ),
                            type: 'tier',
                        });
                        offensiveCandidateHrids.add(upgradeHrid);
                    }
                }
            }

            // Other weapon lines of the same style, at the same tier or above, and the one lower-tier bulwark
            // offered for its saving. The tier walk above stays strictly upward (80f4bf6a3): these are their own
            // rows, a same-tier one marked a sidegrade for the sim to score, never named as the next tier
            if (slot === MAIN_HAND_SLOT || slot === TWO_HAND_SLOT) {
                const currentName = itemDetails?.name || currentHrid.split('/').pop();
                for (const option of crossLineWeaponOptions(slot, currentHrid, playerDTO, gameData)) {
                    if (candidates.some((c) => c.slot === slot && !c.addedSlots && c.upgradeHrid === option.hrid)) {
                        continue;
                    }
                    candidates.push({
                        slot,
                        currentHrid,
                        currentLevel,
                        upgradeHrid: option.hrid,
                        upgradeLevel: currentLevel,
                        swapLabel: { from: currentName, to: [option.name] },
                        description: swapDescription(currentName, currentLevel, [option.name], [currentLevel]),
                        type: 'tier',
                        crossLine: true,
                        ...sidegradeFields(option.sidegrade),
                        ...(option.saving ? { saving: true, caveat: SAVING_CAVEAT } : {}),
                    });
                }
            }

            // A charm's tier is not a crafting chain in the data — the families
            // are named ("Basic/Expert … Charm") and separated by item level —
            // so the chain walk above finds nothing to offer. The next charm of
            // the same focus is added directly, which is the same "next tier"
            // the Combat Levels charm picker already reasons about.
            if (isCharmItem(itemDetails)) {
                const nextCharm = nextCharmTier(currentHrid, gameData);
                if (nextCharm && !candidates.some((c) => c.slot === slot && c.upgradeHrid === nextCharm.hrid)) {
                    const currentName = itemDetails?.name || currentHrid.split('/').pop();
                    candidates.push({
                        slot,
                        currentHrid,
                        currentLevel,
                        upgradeHrid: nextCharm.hrid,
                        upgradeLevel: currentLevel,
                        swapLabel: { from: currentName, to: [nextCharm.name] },
                        description: swapDescription(currentName, currentLevel, [nextCharm.name], [currentLevel]),
                        type: 'tier',
                    });
                }
            }
        }

        // Cross-slot candidates: two_hand ↔ main_hand + off_hand
        const twoHandEquip = playerDTO.equipment['/equipment_types/two_hand'];
        const mainHandEquip = playerDTO.equipment['/equipment_types/main_hand'];
        const offHandEquip = playerDTO.equipment['/equipment_types/off_hand'];

        if (twoHandEquip) {
            // Case A: Player has two_hand → suggest main_hand + best off_hand
            const twoHandItem = gameData.itemDetailMap[twoHandEquip.hrid];
            const twoHandStats = twoHandItem?.equipmentDetail?.combatStats;
            const damageStyle = getItemDamageStyle(twoHandStats);
            // A bulwark is its own group: never traded for a mace and shield (see `weaponStyleGroup`)
            const wornGroup = weaponStyleGroup(twoHandEquip.hrid, twoHandItem);

            if (damageStyle !== 'unknown') {
                const twoHandLevel = twoHandItem?.itemLevel || 0;
                const enhLevel = twoHandEquip.enhancementLevel || 0;

                // Find main_hand weapons with matching style at or above current level
                for (const [itemHrid, item] of Object.entries(gameData.itemDetailMap)) {
                    const eq = item.equipmentDetail;
                    if (!eq || eq.type !== '/equipment_types/main_hand') continue;
                    if (!hasCombatStats(item)) continue;
                    // Only the equivalent of what is worn: a worn ★ trades for a ★, a plain weapon for a plain one
                    if (itemHrid.endsWith('_refined') !== twoHandEquip.hrid.endsWith('_refined')) continue;
                    if ((item.itemLevel || 0) < twoHandLevel) continue;
                    if (!meetsLevelRequirements(item, playerDTO)) continue;

                    if (weaponStyleGroup(itemHrid, item) !== wornGroup) continue;
                    if (!sameWeaponElement(item, twoHandItem)) continue;

                    // Find candidate off-hands at this tier (may return 1 or 2 options:
                    // style-matched and/or highest-itemLevel).
                    const offHandCandidates = findBestOffHand(gameData, damageStyle, item.itemLevel || 999);
                    if (!offHandCandidates.length) continue;

                    const mainName = item.name || itemHrid.split('/').pop();
                    const currentName = twoHandItem?.name || twoHandEquip.hrid.split('/').pop();

                    for (const bestOH of offHandCandidates) {
                        const ohItem = gameData.itemDetailMap[bestOH.hrid];
                        const ohName = ohItem?.name || bestOH.hrid.split('/').pop();

                        candidates.push({
                            slot: '/equipment_types/two_hand',
                            currentHrid: twoHandEquip.hrid,
                            currentLevel: enhLevel,
                            upgradeHrid: itemHrid,
                            upgradeLevel: enhLevel,
                            addedSlots: {
                                '/equipment_types/main_hand': { hrid: itemHrid, enhancementLevel: enhLevel },
                                '/equipment_types/off_hand': { hrid: bestOH.hrid, enhancementLevel: enhLevel },
                            },
                            clearedSlots: ['/equipment_types/two_hand'],
                            removedItems: [{ hrid: twoHandEquip.hrid, enhancementLevel: enhLevel }],
                            ...sidegradeFields((item.itemLevel || 0) === twoHandLevel),
                            swapLabel: { from: currentName, to: [mainName, ohName] },
                            description: swapDescription(
                                currentName,
                                enhLevel,
                                [mainName, ohName],
                                [enhLevel, enhLevel]
                            ),
                            type: 'cross_slot',
                        });
                    }
                }
            }
        } else if (mainHandEquip) {
            // Case B: Player has main_hand (+off_hand) → suggest best two_hand
            const mainHandItem = gameData.itemDetailMap[mainHandEquip.hrid];
            const mainHandStats = mainHandItem?.equipmentDetail?.combatStats;
            const damageStyle = getItemDamageStyle(mainHandStats);
            // A mace is never traded for a bulwark (see `weaponStyleGroup`)
            const wornGroup = weaponStyleGroup(mainHandEquip.hrid, mainHandItem);

            if (damageStyle !== 'unknown') {
                const mainHandLevel = mainHandItem?.itemLevel || 0;
                const enhLevel = mainHandEquip.enhancementLevel || 0;

                // Find two_hand weapons with matching style at or above the current main_hand level: a same-tier
                // two-hander is another weapon line the sim scores, not a paid "next tier"
                for (const [itemHrid, item] of Object.entries(gameData.itemDetailMap)) {
                    const eq = item.equipmentDetail;
                    if (!eq || eq.type !== '/equipment_types/two_hand') continue;
                    if (!hasCombatStats(item)) continue;
                    // Only the equivalent of what is worn: a worn ★ trades for a ★, a plain weapon for a plain one
                    if (itemHrid.endsWith('_refined') !== mainHandEquip.hrid.endsWith('_refined')) continue;
                    if ((item.itemLevel || 0) < mainHandLevel) continue;
                    if (!meetsLevelRequirements(item, playerDTO)) continue;

                    if (weaponStyleGroup(itemHrid, item) !== wornGroup) continue;
                    if (!sameWeaponElement(item, mainHandItem)) continue;
                    if (getItemRole(eq.combatStats) === 'defensive') continue;

                    const twoHandName = item.name || itemHrid.split('/').pop();
                    const currentName = mainHandItem?.name || mainHandEquip.hrid.split('/').pop();

                    const clearedSlots = ['/equipment_types/main_hand'];
                    if (offHandEquip) clearedSlots.push('/equipment_types/off_hand');

                    candidates.push({
                        slot: '/equipment_types/main_hand',
                        currentHrid: mainHandEquip.hrid,
                        currentLevel: enhLevel,
                        upgradeHrid: itemHrid,
                        upgradeLevel: enhLevel,
                        addedSlots: {
                            '/equipment_types/two_hand': { hrid: itemHrid, enhancementLevel: enhLevel },
                        },
                        clearedSlots,
                        removedItems: [
                            { hrid: mainHandEquip.hrid, enhancementLevel: enhLevel },
                            ...(offHandEquip
                                ? [{ hrid: offHandEquip.hrid, enhancementLevel: offHandEquip.enhancementLevel || 0 }]
                                : []),
                        ],
                        ...sidegradeFields((item.itemLevel || 0) === mainHandLevel),
                        swapLabel: { from: currentName, to: [twoHandName] },
                        description: swapDescription(currentName, enhLevel, [twoHandName], [enhLevel]),
                        type: 'cross_slot',
                    });
                }
            }
        }

        addPhiloAccessoryCandidates(playerDTO, gameData, candidates);
    } else if (mode === 'ability_level' || mode === 'ability_swap') {
        const playerStyle = getPlayerCombatStyle(playerDTO, gameData);
        const equippedAbilityHrids = new Set(playerDTO.abilities.filter((a) => a).map((a) => a.hrid));
        const playerCount = options.playerCount ?? 1;
        // What the community build guide says this loadout should be casting.
        // Null when the archetype cannot be read off the weapon, or when the
        // guide's abilities are not in this game data at all — either way the
        // loop below falls back to offering every style-compatible ability,
        // which is the behaviour this set has always had.
        const guide =
            mode === 'ability_swap'
                ? buildGuidePlan(playerDTO, gameData, { auraOnly: Boolean(options.auraSwapsOnly) })
                : null;
        const abilityTargetsMap =
            abilityTargets && typeof abilityTargets === 'object' && Object.keys(abilityTargets).length > 0
                ? abilityTargets
                : null;

        const slotOpen = abilitySlotUnlocks(playerDTO, gameData);
        for (let slotIdx = 0; slotIdx < playerDTO.abilities.length; slotIdx++) {
            const ability = playerDTO.abilities[slotIdx];
            if (!ability) continue;
            // An ability saved in a slot the Intelligence level has not opened is not one the character casts
            if (slotOpen[slotIdx] === false) continue;

            const abilityDetail = gameData.abilityDetailMap[ability.hrid];
            if (!abilityDetail) continue;
            const abilityName = abilityDetail.name || ability.hrid.split('/').pop();

            if (mode === 'ability_level') {
                // Level upgrade candidate. Per-ability targets (when set)
                // replace the uniform increment/target — abilities without an
                // entry or at/below their current level are skipped
                // The uniform +Levels and Next-multiple modes can offer several
                // levels per ability (the Steps box); the others offer one
                let targetLevels;
                if (abilityTargetsMap) {
                    targetLevels = [Math.floor(abilityTargetsMap[ability.hrid] || 0)];
                } else if (abilityLevelType === 'target') {
                    targetLevels = [
                        abilityTargetLevel > ability.level
                            ? abilityTargetLevel
                            : getNextAbilityBreakpoint(ability.level),
                    ];
                } else {
                    // For next_multiple abilityTargetLevel is the multiple; one already on one goes up a full step
                    targetLevels = abilityStepLevels(
                        ability.level,
                        abilityLevelType === 'next_multiple' ? 'next_multiple' : 'increment',
                        abilityTargetLevel,
                        options.abilitySteps,
                        maxLevel(gameData)
                    );
                }
                for (const rawLevel of targetLevels) {
                    const targetLevel = Math.min(rawLevel, maxLevel(gameData));
                    if (targetLevel > ability.level) {
                        candidates.push({
                            slot: `ability_${slotIdx}`,
                            currentHrid: ability.hrid,
                            currentLevel: ability.level,
                            upgradeHrid: ability.hrid,
                            upgradeLevel: targetLevel,
                            description: `${abilityName} Lv${ability.level} → Lv${targetLevel}`,
                            type: 'ability_level',
                        });
                    }
                }
            } else {
                // Swap candidates: other compatible abilities not already equipped.
                // With a guide, "other" is the archetype's own ability set rather
                // than every ability in the game — see `guideSwapAllowed`.
                const offered = guide ? guide.offers : Object.keys(gameData.abilityDetailMap);
                for (const abHrid of offered) {
                    const abDetail = gameData.abilityDetailMap[abHrid];
                    if (!abDetail) continue;
                    if (equippedAbilityHrids.has(abHrid)) continue;
                    if (abDetail.isSpecialAbility && slotIdx !== 0) continue;
                    if (!abDetail.isSpecialAbility && slotIdx === 0) continue;
                    if (abHrid === '/abilities/promote') continue;
                    if (playerCount <= 1 && NO_SOLO_EFFECT_ABILITY_HRIDS.has(abHrid)) continue;
                    // The guide's own set is style-correct by construction — each
                    // archetype lists its own style's abilities plus the universal
                    // Critical Aura — so on the guide path trust guideSwapAllowed and
                    // skip the style heuristic. That heuristic reads style from buff
                    // data and mis-vetoes a universal aura whose buffs happen to look
                    // like another style (Critical Aura on a magic build), silently
                    // dropping the aura swap. Only the every-ability fallback, which
                    // offers the whole game, needs the compatibility guard.
                    if (guide) {
                        if (!guideSwapAllowed(guide, ability.hrid, abHrid)) continue;
                    } else if (!isAbilityCompatible(getAbilityCombatStyle(abDetail), playerStyle)) {
                        continue;
                    }
                    if (!canLearnAbility(abHrid, playerDTO, gameData, options)) continue;

                    const swapName = abDetail.name || abHrid.split('/').pop();
                    candidates.push({
                        slot: `ability_${slotIdx}`,
                        currentHrid: ability.hrid,
                        currentLevel: ability.level,
                        upgradeHrid: abHrid,
                        upgradeLevel: ability.level,
                        // The ability this swap is *about*, said out loud rather
                        // than left to the slot index. Across several loadouts
                        // the same ability sits in different slots, and a swap
                        // is only a swap in the loadouts that cast the thing it
                        // takes out — `candidateAppliesToDTO` reads this, and
                        // `applyCandidateToDTO` puts the newcomer where it was.
                        replacesHrid: ability.hrid,
                        description: `${abilityName} → ${swapName} (Lv${ability.level})`,
                        type: 'ability_swap',
                    });
                }
            }
        }

        if (guide) addGuideEmptySlotCandidates(playerDTO, gameData, guide, candidates, options);
    }

    if (mode === 'combat_level') {
        // Simulate boosted combat skill levels to rank which skill is most
        // effective to level next. Uniform "+N" or "Next multiple of N" with the
        // Steps box (the Combat Lv chip's own controls, `options.combatLevelType`,
        // `combatLevelBoost`, `combatLevelSteps`), or explicit per-skill target
        // levels when provided, which override the mode and Steps as the ability
        // Targets grid does. A caller that sends no Combat Lv mode gets what this
        // set always offered: +abilityTargetLevel (5 when unset), one step.
        const levelCap = maxLevel(gameData);
        const levelType = options?.combatLevelType === 'next_multiple' ? 'next_multiple' : 'increment';
        const boost =
            options?.combatLevelBoost !== undefined
                ? Math.floor(Number(options.combatLevelBoost)) || 0
                : Math.max(1, Math.floor(abilityTargetLevel) || 5);
        const targets =
            combatLevelTargets && typeof combatLevelTargets === 'object' && Object.keys(combatLevelTargets).length > 0
                ? combatLevelTargets
                : null;
        const excludedSkills = getStyleExcludedSkills(playerDTO, gameData);
        for (const skill of COMBAT_LEVEL_SKILLS) {
            if (excludedSkills.has(skill.key)) continue;
            const currentLevel = Math.max(1, Math.floor(playerDTO[skill.key] || 1));
            // Every level is capped at the game's max: a skill already there offers nothing
            const upgradeLevels = targets
                ? [Math.min(levelCap, Math.floor(targets[skill.key] || 0))]
                : stepLevels(currentLevel, levelType, boost, options?.combatLevelSteps, levelCap);
            for (const upgradeLevel of upgradeLevels) {
                if (upgradeLevel <= currentLevel) continue;
                candidates.push({
                    type: 'combat_level',
                    slot: `combat_level|${skill.key}`,
                    skillKey: skill.key,
                    currentLevel,
                    upgradeLevel,
                    levelBoost: upgradeLevel - currentLevel,
                    description: `${skill.label} ${currentLevel} → ${upgradeLevel}`,
                });
            }
        }
    }

    if (mode === 'house') {
        candidates.push(
            ...generateHouseCandidates(playerDTO, gameData, houseTargetLevel, houseTargets, {
                winRateOnly: Boolean(options?.houseWinRateOnly),
                skipSkillingRooms: Boolean(options?.skipSkillingRooms),
                steps: options?.houseSteps,
                nonCombatBundle: Boolean(options?.houseNonCombatBundle),
            })
        );
    }

    if (mode === 'guild_shrine') {
        candidates.push(
            ...generateGuildShrineCandidates(playerDTO, {
                combat: true,
                targetLevel: guildShrineTargetLevel,
                perBuffTargets: options?.guildShrineTargets || null,
                capToGuildLevel: Boolean(options?.guildShrineCapToGuild),
                steps: options?.guildShrineSteps,
                sameGuild: inLocalGuild(playerDTO, options?.isSelf !== false),
                ownerCharacterId: options?.isSelf !== false ? dataManager.getCurrentCharacterId?.() : null,
            })
        );
    }

    if (mode === 'ability_order') {
        candidates.push(...generateAbilityOrderCandidates(playerDTO, gameData, options.isSelf !== false));
    }

    if (mode === 'drink') {
        candidates.push(...generateDrinkCandidates(playerDTO, gameData));
    }

    if (mode === 'community_buff') {
        candidates.push(...generateCommunityBuffCandidates(communityBuffs, options?.communityBuffTargetLevel));
    }

    if (mode === 'scroll') {
        candidates.push(...generateScrollCandidates(playerDTO));
    }

    // taskDamage pays only while the monster in front of you is your combat
    // task, and an advisor ranking is a generic zone fight — so every sim below
    // runs with task damage off and the ranked delta on a task badge is its
    // off-task delta, which for a pure task trinket is nothing. Ranking them
    // with the bonus on is what floated Expert Task Badge to the top of the
    // table on damage it would only deal while on task. The gain that does
    // exist is real but conditional, so it goes on the row as a caveat rather
    // than into the number the table sorts by.
    for (const candidate of candidates) {
        const taskDamage = candidateTaskDamage(candidate, gameData);
        if (candidate.slot !== TRINKET_SLOT && !taskDamage) continue;
        const amount = taskDamage ? `+${(taskDamage * 100).toFixed(1)}% task damage` : 'Task damage';
        candidate.caveat =
            `${amount} is not in the ranked delta: these sims are generic zone fights, run with task damage ` +
            'off, where the stat pays nothing. It applies only while the monster is your active combat task — ' +
            'sim from that task card (or set Task damage in the combat sim panel) to see the on-task number.';
    }

    // The crafting-chain walk only reaches base path boots; add their refined
    // siblings so both appear, before the level passes normalize everything.
    addRefinedPathBootCandidates(candidates, gameData);
    candidates.forEach(clampRefinedCandidateToMinLevel);
    // After the refined +10 floor, so refined path boots land at +7, not +10.
    candidates.forEach(applyPathBootsSimLevel);
    return candidates;
}

/**
 * Buff types the combat engine actually reads (see engine/combat-unit.js and
 * combat-utilities.js). A house room whose buffs land in this set changes a fight
 * no matter how the game labels the room.
 */
const COMBAT_BUFF_TYPES = new Set([
    '/buff_types/accuracy',
    '/buff_types/armor',
    '/buff_types/attack_speed',
    '/buff_types/cast_speed',
    '/buff_types/combat_drop_quantity',
    '/buff_types/combat_drop_rate',
    '/buff_types/critical_damage',
    '/buff_types/critical_rate',
    '/buff_types/damage',
    '/buff_types/damage_taken',
    '/buff_types/elemental_thorns',
    '/buff_types/evasion',
    '/buff_types/fire_amplify',
    '/buff_types/fire_resistance',
    '/buff_types/healing_amplify',
    '/buff_types/hp_regen',
    '/buff_types/life_steal',
    '/buff_types/mp_regen',
    '/buff_types/nature_amplify',
    '/buff_types/nature_resistance',
    '/buff_types/physical_amplify',
    '/buff_types/physical_thorns',
    '/buff_types/rare_find',
    '/buff_types/retaliation',
    '/buff_types/tenacity',
    '/buff_types/threat',
    '/buff_types/water_amplify',
    '/buff_types/water_resistance',
    '/buff_types/wisdom',
]);

const COMBAT_ACTION_TYPE = '/action_types/combat';

/**
 * Does this house room change a combat sim?
 *
 * Three independent signals, because the game exposes the action-type tag in more
 * than one place and a global buff carries no tag at all: the room's own
 * usableInActionTypeMap, a per-buff usableInActionTypeMap, or a buff type the
 * combat engine reads. Any of them is enough. Over-including a room only costs a
 * sim that comes back at 0.00%; under-including hides a real upgrade, which is
 * how the first version produced an empty list.
 * @param {Object} roomDetail - Entry from houseRoomDetailMap
 * @returns {boolean}
 */
export function houseRoomAffectsCombat(roomDetail) {
    const buffs = [...(roomDetail?.actionBuffs || []), ...(roomDetail?.globalBuffs || [])];
    if (buffs.length === 0) return false;

    if (roomDetail?.usableInActionTypeMap?.[COMBAT_ACTION_TYPE]) return true;
    return buffs.some(
        (buff) => buff?.usableInActionTypeMap?.[COMBAT_ACTION_TYPE] || COMBAT_BUFF_TYPES.has(buff?.typeHrid)
    );
}

/**
 * Buff types a fight *reaches the end of* regardless of.
 *
 * `COMBAT_BUFF_TYPES` is the list of things the combat engine reads, which is
 * the right question for the combat sim's Upgrade tab — it reports profit and
 * XP per hour, so a rare-find room and a wisdom room both move a column there.
 * It is the wrong question for the labyrinth, which ranks on one number: the
 * share of attempts that end in a clear. Nothing on this list can change whether
 * a fight is won. Wisdom changes what the win is worth in experience; rare find
 * and the two combat drop buffs change what it pays out; the skilling types are
 * carried by every skilling room and are inert in a fight to begin with.
 *
 * Every house room in the game carries a *global* wisdom and rare-find buff —
 * that is what the game gives you for building any room at all — so admitting a
 * room on either of them admits all seventeen. That is how a Dairy Barn and a
 * Mystical Study ended up in a labyrinth combat table, each with a delta that
 * was the baseline's sampling noise wearing a room's name.
 */
const WIN_RATE_INERT_BUFF_TYPES = new Set([
    '/buff_types/wisdom',
    '/buff_types/rare_find',
    '/buff_types/combat_drop_rate',
    '/buff_types/combat_drop_quantity',
    '/buff_types/efficiency',
    '/buff_types/action_speed',
    '/buff_types/gathering',
    '/buff_types/essence_find',
    '/buff_types/success_rate',
    '/buff_types/labyrinth_double_progress',
]);

/**
 * Can one more level of this house room change how often a labyrinth fight is
 * won?
 *
 * Stricter than `houseRoomAffectsCombat` on purpose, and only in one direction:
 * a buff whose type is on the inert list above is not evidence of anything,
 * however the room or the buff is tagged. Everything else keeps the same three
 * signals — a known combat buff type, or an unknown type the game itself says is
 * usable in combat, which is what keeps a buff type added next patch from being
 * silently dropped.
 *
 * The rooms this excludes are the ten skilling rooms, whose only combat-facing
 * buffs are the global wisdom and rare find every room grants, plus any combat
 * room whose own buff is experience rather than a fighting stat. What it keeps
 * is every room granting damage, armor, accuracy, evasion, attack or cast speed,
 * crit, amplify, resistance, thorns, regen, life steal, tenacity, retaliation,
 * healing amplify or threat.
 *
 * @param {Object} roomDetail - Entry from houseRoomDetailMap
 * @returns {boolean}
 */
export function houseRoomMovesWinRate(roomDetail) {
    const buffs = [...(roomDetail?.actionBuffs || []), ...(roomDetail?.globalBuffs || [])];
    const roomTagged = Boolean(roomDetail?.usableInActionTypeMap?.[COMBAT_ACTION_TYPE]);

    return buffs.some((buff) => {
        const typeHrid = buff?.typeHrid;
        if (!typeHrid) return false;
        if (WIN_RATE_INERT_BUFF_TYPES.has(typeHrid)) return false;
        if (COMBAT_BUFF_TYPES.has(typeHrid)) return true;
        return roomTagged || Boolean(buff?.usableInActionTypeMap?.[COMBAT_ACTION_TYPE]);
    });
}

/**
 * The room test one analysis should use.
 * @param {Object} [options] - Whether to exclude rooms whose only combat effects are XP or loot
 * @returns {Function} A predicate over a `houseRoomDetailMap` entry
 */
function houseRoomPredicate(options = {}) {
    return options.winRateOnly || options.skipSkillingRooms ? houseRoomMovesWinRate : houseRoomAffectsCombat;
}

/**
 * Every other order the ordinary abilities may be cast in, as free candidates.
 *
 * The first slot is the special slot and stays where it is; abilities with no
 * cooldown stay last (the game casts the first ready ability in slot order, so
 * anything behind an always-ready one never casts); every other arrangement of
 * the rest is tried. The loadout's current order is the baseline, not a row.
 * Each ability keeps its level and triggers when it moves.
 *
 * @param {Object} playerDTO - Player DTO
 * @param {Object} gameData - Game data payload
 * @param {boolean} [isSelf=true] - Whether the loadout is the live character's
 * @returns {Array<Object>} Candidates of type 'ability_order', none when fewer than two ordinary abilities
 */
export function generateAbilityOrderCandidates(playerDTO, gameData, isSelf = true) {
    const current = (playerDTO?.abilities || [])
        .slice(1)
        .filter(Boolean)
        .map((ability) => ability.hrid);
    if (current.length < 2) return [];
    const nameOf = (hrid) => gameData?.abilityDetailMap?.[hrid]?.name || hrid.split('/').pop().replace(/_/g, ' ');
    const caveat =
        'Every order of the ordinary abilities was tried (the special slot fixed, always-ready abilities last). ' +
        'Costs nothing: set it in the game.';
    return consistentAbilityOrders(current, zeroCooldownAbilities(gameData))
        .filter((order) => order.join('|') !== current.join('|'))
        .map((order) => {
            const text = `Order: ${order.map(nameOf).join(' → ')}`;
            return {
                type: 'ability_order',
                slot: 'ability_1',
                checkedAbility: true,
                abilityOrder: true,
                checkedAbilityKey: 'ability_order',
                poolKey: `checked_ability_order:${[...current].sort().join('|')}=>${order.join('>')}`,
                order,
                currentHrid: null,
                currentLevel: 0,
                upgradeHrid: ABILITY_ORDER_HRID,
                upgradeLevel: 0,
                description: text,
                partLabel: text,
                fightNote: text,
                cost: 0,
                noPurchase: true,
                isSelf,
                caveat,
            };
        });
}

/**
 * Canonical key for what a candidate actually equips, used to deduplicate.
 *
 * Keyed on the full slot assignment rather than one representative slot: a
 * multi-slot candidate differs from the single-slot swap of its first piece, and
 * a single-slot cross_slot candidate is the same change as the equivalent tier
 * candidate. Keying on the first slot alone collapsed the pair candidates into
 * their body-only sibling and let single-slot duplicates through.
 * @param {Object} candidate - Upgrade candidate
 * @returns {string} Key describing the resulting equipment change
 */
export function candidateAssignmentKey(candidate) {
    if (candidate.abilityOrder) return `ability_order:${candidate.order.join('>')}`;
    if (isTalismanCandidate(candidate)) return talismanAssignmentKey(candidate);
    if (candidate.addedSlots) {
        const added = Object.entries(candidate.addedSlots)
            .map(([slot, item]) => `${slot}=${item.hrid}@${item.enhancementLevel || 0}`)
            .sort()
            .join(',');
        const cleared = [...(candidate.clearedSlots || [])].sort().join(',');
        return `equip:${added}!${cleared}`;
    }
    if (
        candidate.type === 'combat_level' ||
        candidate.type === 'house' ||
        candidate.type === 'guild_shrine' ||
        candidate.type === 'community_buff' ||
        candidate.type === 'scroll' ||
        candidate.type === 'drink' ||
        candidate.slot?.startsWith('ability_')
    ) {
        return `${candidate.type}:${candidate.slot}=${candidate.upgradeHrid || ''}@${candidate.upgradeLevel}`;
    }
    return `equip:${candidate.slot}=${candidate.upgradeHrid}@${candidate.upgradeLevel}!`;
}

/**
 * Count what the house scan saw, so an empty candidate list can explain itself
 * instead of reading as "no upgrades available".
 * @param {Object} playerDTO - Player DTO
 * @param {Object} gameData - Game data payload
 * @param {Object} [options] - `{ winRateOnly, skipSkillingRooms }`; either selects the stricter room test
 * @returns {{rooms: number, withBuffs: number, combatRelevant: number, belowCap: number}}
 */
export function describeHouseScan(playerDTO, gameData, options = {}) {
    const roomMap = gameData?.houseRoomDetailMap || {};
    const isRelevant = houseRoomPredicate(options);
    let withBuffs = 0;
    let combatRelevant = 0;
    let belowCap = 0;

    for (const [roomHrid, roomDetail] of Object.entries(roomMap)) {
        const buffs = [...(roomDetail?.actionBuffs || []), ...(roomDetail?.globalBuffs || [])];
        if (buffs.length > 0) withBuffs++;
        if (!isRelevant(roomDetail)) continue;
        combatRelevant++;
        const level = Math.max(0, Math.floor(Number(playerDTO?.houseRooms?.[roomHrid]) || 0));
        if (level < maxHouseRoomLevel()) belowCap++;
    }

    return { rooms: Object.keys(roomMap).length, withBuffs, combatRelevant, belowCap };
}

/** The slot the "All non-combat rooms +1" bundle is filed under */
export const NON_COMBAT_HOUSE_BUNDLE_SLOT = 'house|non_combat_all';

/**
 * The rooms a house candidate raises, each `{roomHrid, roomName, currentLevel, upgradeLevel}`: one for an
 * ordinary room row, every member for the non-combat bundle.
 * @param {Object} candidate - A `house` candidate
 * @returns {Array<Object>}
 */
export function houseRoomsOf(candidate) {
    if (Array.isArray(candidate?.rooms)) return candidate.rooms;
    if (!candidate?.roomHrid) return [];
    return [
        {
            roomHrid: candidate.roomHrid,
            roomName: candidate.roomName,
            currentLevel: candidate.currentLevel || 0,
            upgradeLevel: candidate.upgradeLevel || 0,
        },
    ];
}

/**
 * Does this room have buffs, none of which can change whether a fight is won? The rooms "Combat rooms only"
 * leaves out, and the ones the non-combat bundle raises.
 * @param {Object} roomDetail - Entry from houseRoomDetailMap
 * @returns {boolean}
 */
export function isNonCombatHouseRoom(roomDetail) {
    const buffs = [...(roomDetail?.actionBuffs || []), ...(roomDetail?.globalBuffs || [])];
    return buffs.length > 0 && !houseRoomMovesWinRate(roomDetail);
}

/**
 * One candidate that raises every non-combat room (see `isNonCombatHouseRoom`) one level together, so a
 * player can see whether those rooms matter at all. Rooms at the max are left out; none left is no candidate.
 * Independent of the Lv box, Steps and the Targets grid: always +1 per room.
 * @param {Object} playerDTO - Player DTO (houseRooms carries current levels)
 * @param {Object} gameData - Game data payload (houseRoomDetailMap)
 * @returns {Object|null} A `house` candidate carrying `rooms`, or null
 */
export function nonCombatHouseBundle(playerDTO, gameData) {
    const roomMap = gameData?.houseRoomDetailMap || {};
    const rooms = [];
    for (const [roomHrid, roomDetail] of Object.entries(roomMap)) {
        if (!isNonCombatHouseRoom(roomDetail)) continue;
        const currentLevel = Math.max(0, Math.floor(Number(playerDTO?.houseRooms?.[roomHrid]) || 0));
        if (currentLevel >= maxHouseRoomLevel()) continue;
        const roomName = roomDetail.name || roomHrid.split('/').pop().replace(/_/g, ' ');
        rooms.push({ roomHrid, roomName, currentLevel, upgradeLevel: currentLevel + 1 });
    }
    if (!rooms.length) return null;
    const label = 'All non-combat rooms +1';
    return {
        type: 'house',
        slot: NON_COMBAT_HOUSE_BUNDLE_SLOT,
        roomHrid: null,
        roomName: label,
        rooms,
        bundle: true,
        currentLevel: 0,
        upgradeLevel: 1,
        levelsBought: rooms.length,
        description: `${label} (${rooms.length} room${rooms.length === 1 ? '' : 's'}: ${rooms
            .map((room) => room.roomName)
            .join(', ')})`,
    };
}

/**
 * Generate house room upgrade candidates for every combat-relevant room.
 * @param {Object} playerDTO - Player DTO (houseRooms carries current levels)
 * @param {Object} gameData - Game data payload (houseRoomDetailMap)
 * @param {number} [targetLevel] - Level to sim every room at; 0/unset means one level up
 * @param {Object|null} [perRoomTargets] - roomHrid → target level; takes precedence
 *   over targetLevel, and a room absent from it is skipped (blank means skip)
 * @param {Object} [options] - `{ winRateOnly, skipSkillingRooms }`; see `houseRoomMovesWinRate`. `steps` (the
 *   Steps box, 1 when unset): above 1 every room is offered at +1, +2, ... +steps (capped at the max level) and
 *   `targetLevel` is not read; `perRoomTargets` still wins over both, one row per room. `nonCombatBundle` adds
 *   the one "All non-combat rooms +1" candidate (`nonCombatHouseBundle`)
 * @returns {Array<Object>} Candidates of type 'house'
 */
export function generateHouseCandidates(playerDTO, gameData, targetLevel = 0, perRoomTargets = null, options = {}) {
    const roomMap = gameData?.houseRoomDetailMap;
    if (!roomMap) return [];

    const target = Math.min(maxHouseRoomLevel(), Math.max(0, Math.floor(Number(targetLevel) || 0)));
    const explicit = perRoomTargets && typeof perRoomTargets === 'object' ? perRoomTargets : null;
    const isRelevant = houseRoomPredicate(options);
    const steps = normalizeLevelSteps(options.steps);

    const candidates = [];
    for (const [roomHrid, roomDetail] of Object.entries(roomMap)) {
        if (!isRelevant(roomDetail)) continue;

        const currentLevel = Math.max(0, Math.floor(Number(playerDTO.houseRooms?.[roomHrid]) || 0));
        if (currentLevel >= maxHouseRoomLevel()) continue;

        // Per-room target wins; then several steps (+1, +2, ...); then the uniform target; otherwise one level up.
        // With per-room targets open, a room left blank is deliberately skipped.
        let upgradeLevels;
        if (explicit) {
            upgradeLevels = [Math.min(maxHouseRoomLevel(), Math.floor(Number(explicit[roomHrid]) || 0))];
        } else if (steps > 1) {
            upgradeLevels = singleStepLevels(currentLevel, steps, maxHouseRoomLevel());
        } else {
            upgradeLevels = [target > 0 ? target : currentLevel + 1];
        }

        const roomName = roomDetail.name || roomHrid.split('/').pop().replace(/_/g, ' ');
        for (const upgradeLevel of upgradeLevels) {
            if (upgradeLevel <= currentLevel) continue;
            candidates.push({
                type: 'house',
                slot: `house|${roomHrid}`,
                roomHrid,
                roomName,
                currentLevel,
                upgradeLevel,
                levelsBought: upgradeLevel - currentLevel,
                description: `${roomName} Lv${currentLevel} → Lv${upgradeLevel}`,
            });
        }
    }
    if (options.nonCombatBundle) {
        const bundle = nonCombatHouseBundle(playerDTO, gameData);
        if (bundle) candidates.push(bundle);
    }
    return candidates;
}

/**
 * Buff types the skilling clear-rate metrics can actually measure a change in.
 * A shrine granting only rare-find has a real effect on a run and no effect on
 * any number this analysis reports, so offering it would be offering a row that
 * can only ever read 0.00%.
 */
const SKILLING_METRIC_BUFF_TYPES = new Set([
    '/buff_types/efficiency',
    '/buff_types/action_speed',
    '/buff_types/wisdom',
]);

/**
 * Display name for a shrine, from its hrid.
 * @param {string} shrineHrid - e.g. '/guild_shrines/force'
 * @returns {string} e.g. 'Force'
 */
export function shrineName(shrineHrid) {
    const slug =
        String(shrineHrid || '')
            .split('/')
            .pop() || 'guild';
    return slug
        .split('_')
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ');
}

/**
 * Cumulative price of stepping a shrine buff from one level to another.
 *
 * A shrine level is not bought in one transaction the way a chestpiece is — a
 * jump from 3 to 6 is three separate purchases, and the row is only honest if it
 * carries all three. Credits of the same kind are folded into one line so the
 * cost detail reads as a shopping list rather than a per-level ledger, and
 * tokens are summed alongside them (and priced by `explainGuildShrineCost`).
 *
 * A level with no entry in the cost table is reported in `missingLevels`, never
 * counted as free. `guildBuffMaxLevel` cuts a target down to the highest level the
 * table lists, which only trims the top: a hole *inside* the range is still
 * reachable, and a level the game gives no price for has an unknown cost, not a
 * zero one. The row's cost is then unknown, as the house row's is.
 *
 * @param {Object} detail - Entry from guildBuffDetailMap
 * @param {number} fromLevel - Level the character is at now (exclusive)
 * @param {number} toLevel - Level being bought up to (inclusive)
 * @returns {{guildTokenCost: number, creditCosts: Array<{itemHrid: string, count: number}>, missingLevels: number[]}}
 */
function sumGuildShrineLevelCosts(detail, fromLevel, toLevel) {
    let guildTokenCost = 0;
    const creditTotals = new Map();
    const missingLevels = [];

    for (let level = fromLevel + 1; level <= toLevel; level++) {
        const listed = detail?.levelCosts?.[String(level)];
        if (!listed) missingLevels.push(level);
        const levelCost = listed || {};
        guildTokenCost += Math.max(0, Math.floor(Number(levelCost.guildTokenCost) || 0));
        for (const entry of levelCost.creditCosts || []) {
            const count = Number(entry?.count) || 0;
            if (!entry?.itemHrid || count <= 0) continue;
            creditTotals.set(entry.itemHrid, (creditTotals.get(entry.itemHrid) || 0) + count);
        }
    }

    return {
        guildTokenCost,
        creditCosts: [...creditTotals.entries()].map(([itemHrid, count]) => ({ itemHrid, count })),
        missingLevels,
    };
}

/**
 * Whether a player's guild shrine buildings are the live character's: the character themself, or a member of
 * the same guild. Guild buildings are shared, so a guild-mate is held to the same cap.
 *
 * A guild-mate is found by the guild id the member's shared profile carries (`profile.guildId`, kept on the DTO
 * as `guildId`) against our own `guild.id`. A DTO with no `guildId` falls back to its `characterID` in the login
 * payload's `guildCharacterMap` (whose rows carry their `guildID`). Ids are compared as strings. A missing id, an
 * unloaded map, an unknown own guild or a member of another guild is not the same guild, so no cap is applied and
 * the building level is unknown (the game never sends another guild's shrine levels).
 *
 * Both the own guild id and the fallback roster are read from `characterData` at call time, and the data manager
 * replaces them on `guild_updated` / `guild_characters_updated`, so a guild change after login is followed.
 * @param {Object} playerDTO - Player DTO
 * @param {boolean} isSelf - Whether the DTO is the live character
 * @returns {boolean}
 */
export function inLocalGuild(playerDTO, isSelf) {
    if (isSelf) return true;
    const character = dataManager.characterData;
    const ownGuildId = character?.guild?.id;
    if (ownGuildId == null) return false;
    if (playerDTO?.guildId != null) return String(playerDTO.guildId) === String(ownGuildId);
    const id = playerDTO?.characterID;
    const row = id == null ? null : character?.guildCharacterMap?.[String(id)];
    if (!row) return false;
    return row.guildID == null || String(row.guildID) === String(ownGuildId);
}

/**
 * Generate level-up candidates for the guild shrine buffs.
 *
 * ## What the shrine level does and does not gate
 *
 * Two levels are in play and they are not the same number. The character buys
 * levels in a *buff*, and those are the levels these candidates step. The guild
 * builds levels in the *shrine*, and that caps how far members can buy. So a
 * candidate above the shrine's own level is still a real, correctly priced
 * purchase — it simply cannot be made until the guild upgrades the building,
 * which is not a cost this row can put a number on. Those rows are generated
 * anyway and carry `needsShrineLevel` so the detail can say so, rather than being
 * hidden as if the upgrade did not exist.
 *
 * A shrine level of 0 means no guild building data reached the client at all,
 * which is not the same as "the shrine is not built" — `shrineLevelKnown` keeps
 * those apart so nothing claims a cap that was never read.
 *
 * ## Target levels
 *
 * `targetLevel` is an absolute level, matching the House Lv control rather than
 * the ability +Levels one, because a shrine buff is a building level and reads
 * naturally as "get me to 6". Left at 0 every buff steps one level, which is
 * what every caller did before the option existed. A buff already at or past the
 * target is skipped rather than offered as a no-op, and a target above what the
 * cost table holds is clamped to the top of it — so one number can be typed once
 * and applied to five shrines sitting at five different levels.
 *
 * A `perBuffTargets` map takes precedence over the single number, and its three
 * cases are distinct: a positive level is bought up to, a **0 means "do not
 * calculate this shrine"**, and a negative value means "one level up from
 * wherever this buff is". A buff absent from the map is skipped, as the House
 * grid's absent rooms are. The grid sends 0 for a box the user zeroed and -1
 * for one left blank, so an empty box keeps its old "step it once" reading
 * while there is still a way to say "not this one" without closing the grid.
 *
 * ## Capping to what the guild actually built
 *
 * `capToGuildLevel` turns the shrine building level from an annotation into a
 * filter: a shrine the guild has not built at all is dropped, and one built to
 * Lv4 stops offering Lv5. Without it the tab recommended "Spirit Shrine Lv0 →
 * Lv1" to a guild with no Spirit Shrine, which is a purchase that cannot be
 * made. Off, the old dream-planning behaviour and its `needsShrineLevel`
 * annotation are unchanged.
 *
 * The cap is only applied when at least one shrine *anywhere in the buff map*
 * has a readable building level. A client that never received guild building
 * data reports 0 for every shrine, which is "unknown" rather than "unbuilt" —
 * capping on it would silently empty the table. The read is deliberately wider
 * than the combat/skilling scope being generated: a guild that has built only
 * skilling shrines reads 0 across every combat shrine, and taking that for
 * missing data handed the combat table back the "Lv0 → Lv1 in a shrine nobody
 * built" rows this flag exists to remove.
 *
 * Cost is cumulative over every level crossed; the benefit is measured at the
 * target, because that is the loadout the sim runs.
 *
 * @param {Object} playerDTO - Player DTO carrying `guildShrineLevels`
 * @param {Object} [options]
 * @param {boolean} [options.combat=true] - Combat shrines when true, skilling when false
 * @param {number} [options.targetLevel=0] - Absolute level to buy up to; 0/unset means one level up
 * @param {Object|null} [options.perBuffTargets=null] - buffHrid → target level; takes precedence
 *   over targetLevel. Positive buys up to that level, 0 skips the shrine, negative means one
 *   level up, and a buff absent from the map is skipped
 * @param {boolean} [options.capToGuildLevel=false] - Limit targets to the guild's own shrine
 *   building level, dropping shrines the guild has not built
 * @param {number} [options.steps=1] - The Steps box: above 1 every shrine is offered at +1, +2, ... +steps
 *   (each its own row, cost summed from the current level, capped at the same ceiling as one row) and
 *   `targetLevel` is not read; `perBuffTargets` still wins, one row per shrine
 * @param {boolean} [options.sameGuild=true] - Whether the DTO is in the live character's guild (the live
 *   character, or a guild-mate: see {@link inLocalGuild}). The shrine building levels read here
 *   (`getGuildBuildingLevel`) are that guild's, so for anyone else the cap and the `needsShrineLevel` note are
 *   not applied and `shrineLevelKnown` is false: their guild's buildings are unknown, not the local guild's
 * @param {string|number|null} [options.ownerCharacterId=null] - The live character's id when the DTO is theirs,
 *   stamped on each row so its Shrine walk button is offered to that character alone
 * @returns {Array<Object>} Candidates of type 'guild_shrine'
 */
export function generateGuildShrineCandidates(
    playerDTO,
    {
        combat = true,
        targetLevel = 0,
        perBuffTargets = null,
        capToGuildLevel = false,
        steps = 1,
        sameGuild = true,
        ownerCharacterId = null,
    } = {}
) {
    const detailMap = getGuildBuffDetailMap();
    const levels = playerDTO?.guildShrineLevels;
    // No level map means this DTO is somebody whose guild we know nothing about
    // (an imported player, a party member read off a profile) — not a guildless
    // character, so guessing zero would invent an upgrade path for them
    if (!levels || Object.keys(detailMap).length === 0) return [];

    const target = Math.max(0, Math.floor(Number(targetLevel) || 0));
    const explicit = perBuffTargets && typeof perBuffTargets === 'object' ? perBuffTargets : null;
    const stepCount = normalizeLevelSteps(steps);

    /**
     * The guild's own level in a shrine building, 0 when nothing was read.
     * @param {string} shrineHrid - Shrine building hrid
     * @returns {number} Building level
     */
    const buildingLevel = (shrineHrid) =>
        sameGuild ? Math.max(0, Math.floor(Number(dataManager.getGuildBuildingLevel?.(shrineHrid)) || 0)) : 0;

    const inScope = Object.entries(detailMap).filter(([, detail]) => Boolean(detail.isCombat) === combat);
    // See the cap note above: all-zero building levels across *every* shrine mean
    // the data never arrived, so there is nothing to cap against. Scoped to the
    // combat half it would also read that way for a guild that has only built
    // skilling shrines, which is data, not the absence of it
    const capping =
        sameGuild && capToGuildLevel && Object.values(detailMap).some((detail) => buildingLevel(detail.shrineHrid) > 0);

    const candidates = [];
    for (const [buffHrid, detail] of inScope) {
        if (!combat && !(detail.buffs || []).some((buff) => SKILLING_METRIC_BUFF_TYPES.has(buff?.typeHrid))) continue;

        const maxLevel = guildBuffMaxLevel(detail);
        const currentLevel = Math.max(0, Math.floor(Number(levels[buffHrid]) || 0));
        const asked = explicit ? Math.floor(Number(explicit[buffHrid]) || 0) : NaN;
        const shrineLevel = buildingLevel(detail.shrineHrid);
        if (capping && shrineLevel <= 0) continue;
        const ceiling = capping ? Math.min(maxLevel, shrineLevel) : maxLevel;
        if (maxLevel <= 0) continue;
        let wantedLevels;
        if (explicit) {
            // A negative per-buff target is the grid's blank box: step this one once
            wantedLevels = [asked < 0 ? currentLevel + 1 : asked];
        } else if (stepCount > 1) {
            // The same ceiling as one row: a step past the guild's building (when capping) or the max is not offered
            wantedLevels = singleStepLevels(currentLevel, stepCount, ceiling);
        } else {
            wantedLevels = [target > 0 ? target : currentLevel + 1];
        }
        const label = shrineName(detail.shrineHrid);

        for (const wanted of wantedLevels) {
            const upgradeLevel = Math.min(ceiling, wanted);
            if (upgradeLevel <= currentLevel) continue;
            const { guildTokenCost, creditCosts, missingLevels } = sumGuildShrineLevelCosts(
                detail,
                currentLevel,
                upgradeLevel
            );
            candidates.push({
                type: 'guild_shrine',
                slot: `guild_shrine|${buffHrid}`,
                buffHrid,
                shrineHrid: detail.shrineHrid,
                isCombat: Boolean(detail.isCombat),
                currentLevel,
                upgradeLevel,
                levelsBought: upgradeLevel - currentLevel,
                maxLevel,
                buffTypes: (detail.buffs || []).map((buff) => buff?.typeHrid).filter(Boolean),
                guildTokenCost,
                creditCosts,
                // Levels inside the range the game lists no cost for: the row's cost is unknown, not free
                missingCostLevels: missingLevels,
                shrineLevel,
                shrineLevelKnown: shrineLevel > 0,
                needsShrineLevel: shrineLevel > 0 && upgradeLevel > shrineLevel ? upgradeLevel : null,
                description: `${label} Shrine Lv${currentLevel} → Lv${upgradeLevel}`,
                ...(ownerCharacterId ? { ownerCharacterId } : {}),
            });
        }
    }
    return candidates;
}

/** Drink slots a combat loadout has at most (a full pouch) */
const DRINK_SLOTS = 3;

/**
 * How many of a loadout's drink slots it can use. The game gives one slot, and each pouch adds its `drinkSlots`
 * (with its enhancement bonus), so a build with no pouch drinks one coffee however many are saved on it.
 * A pouch missing from the game data is not guessed at: the bar is taken as full.
 * @param {Object} playerDTO - Player DTO with `equipment`
 * @param {Object} gameData - Game data payload
 * @returns {number} 1 to {@link DRINK_SLOTS}
 */
export function drinkCapacity(playerDTO, gameData) {
    const pouch = playerDTO?.equipment?.['/equipment_types/pouch'];
    if (!pouch?.hrid) return 1;
    const detail = gameData?.itemDetailMap?.[pouch.hrid]?.equipmentDetail;
    if (!detail) return DRINK_SLOTS;
    const multiplier = gameData?.enhancementLevelTotalBonusMultiplierTable?.[pouch.enhancementLevel || 0] || 0;
    const extra =
        (detail.combatStats?.drinkSlots || 0) + multiplier * (detail.combatEnhancementBonuses?.drinkSlots || 0);
    return Math.max(1, Math.min(DRINK_SLOTS, Math.floor(1 + extra + 1e-9)));
}

/**
 * What is wrong with a build that carries more than its character can use: coffees saved beyond the pouch's slots,
 * abilities in slots the Intelligence level has not opened. The simulation still runs them as saved; the advisor
 * offers nothing into those slots, and this says so rather than leaving the build quietly cut short.
 * @param {Object} playerDTO - Player DTO
 * @param {Object} gameData - Game data payload
 * @returns {string[]} One sentence per problem, empty for a build that fits
 */
export function slotWarnings(playerDTO, gameData) {
    const warnings = [];
    const capacity = drinkCapacity(playerDTO, gameData);
    const extraDrinks = (playerDTO?.drinks || []).slice(capacity).filter((drink) => drink?.hrid).length;
    if (extraDrinks > 0) {
        warnings.push(
            `${extraDrinks} saved drink${extraDrinks === 1 ? '' : 's'} sit beyond the ${capacity} slot${capacity === 1 ? '' : 's'} ` +
                'this build pouch gives. The simulation still drinks them; the game would not, and no coffee is offered for those slots.'
        );
    }
    const unlocked = abilitySlotUnlocks(playerDTO, gameData);
    const locked = (playerDTO?.abilities || []).filter((ability, index) => ability && unlocked[index] === false).length;
    if (locked > 0) {
        warnings.push(
            `${locked} ability slot${locked === 1 ? ' is' : 's are'} filled below the Intelligence level that opens ` +
                `${locked === 1 ? 'it' : 'them'}. The simulation still casts them; the game would not, and nothing is offered for those slots.`
        );
    }
    return warnings;
}

/**
 * Which drink buffs this build can use, so the advisor does not simulate a coffee that cannot change the fight:
 * a Magic or Ranged coffee for a melee-only build produced the same -17% as any other coffee that merely
 * replaced a good one, one row per tier per slot. A level buff counts only when the weapon's style, or an
 * equipped ability's damage style, reads that level (engine/combat-unit.js: melee, ranged and magic damage each
 * use their own level), or a buff of an equipped ability scales with that skill (`multiplierForSkillHrid`, as
 * Critical Aura does with Ranged), or worn gear grants Blaze, Bloom or Ripple (magic scaling, rolled on every
 * cast). Intelligence counts when any equipped ability costs mana or scales with it, and cast speed when any
 * ability is equipped. Anything the data cannot settle (no weapon, an ability or worn item missing from the game
 * data) is kept.
 * @param {Object} playerDTO - Player DTO
 * @param {Object} gameData - Game data payload
 * @returns {(buffType: string) => boolean}
 */
export function drinkBuffUsability(playerDTO, gameData) {
    const weapon = getPlayerCombatStyle(playerDTO || {}, gameData || { itemDetailMap: {} });
    const abilities = (Array.isArray(playerDTO?.abilities) ? playerDTO.abilities : []).filter((a) => a?.hrid);
    const details = abilities.map((a) => gameData?.abilityDetailMap?.[a.hrid]);
    const equipped = Object.values(playerDTO?.equipment || {}).filter((item) => item?.hrid);
    const equipDetails = equipped.map((item) => gameData?.itemDetailMap?.[item.hrid]?.equipmentDetail);
    const known = weapon !== 'unknown' && details.every(Boolean) && equipDetails.every(Boolean);
    if (!known) return () => true;

    const styles = new Set([weapon]);
    let scalesWithIntelligence = false;
    for (const detail of details) {
        for (const effect of detail.abilityEffects || []) {
            if (effect.combatStyleHrid) styles.add(effect.combatStyleHrid.split('/').pop());
            // An aura or buff can scale with a skill level (CombatSimulator.scaledBuff) with no combat style of
            // its own: Critical Aura scales with Ranged on an otherwise melee build
            for (const buff of effect.buffs || []) {
                const skill = String(buff?.multiplierForSkillHrid || '').split('/')[2];
                if (!skill) continue;
                // Power folds into melee in the game's own scaling
                styles.add(skill === 'power' ? 'slash' : skill);
                if (skill === 'intelligence') scalesWithIntelligence = true;
            }
        }
    }
    // Gear that rolls Blaze (magic damage) or Bloom (a magic heal) on every ability cast, whatever abilities are
    // equipped (CombatSimulator processAbility); Ripple is kept with them
    const procs = ['blaze', 'bloom', 'ripple'];
    const grantsProc = equipDetails.some((detail) =>
        procs.some((stat) => detail.combatStats?.[stat] > 0 || detail.combatEnhancementBonuses?.[stat] > 0)
    );
    if (grantsProc) styles.add('magic');
    const melee = ['stab', 'slash', 'smash'];
    const usesMelee = melee.some((style) => styles.has(style));
    const usesMana =
        scalesWithIntelligence || details.some((detail) => !Number.isFinite(detail.manaCost) || detail.manaCost > 0);
    return (type) => {
        switch (type) {
            case '/buff_types/ranged_level':
                return styles.has('ranged');
            case '/buff_types/magic_level':
                return styles.has('magic');
            case '/buff_types/melee_level':
                return usesMelee;
            case '/buff_types/intelligence_level':
                return usesMana;
            case '/buff_types/cast_speed':
                return details.length > 0;
            default:
                return true;
        }
    };
}

/**
 * Compare one drink-slot change at a time, including cross-family swaps and every available tier.
 * Lower tiers can win on net profit, so item level alone never removes one. This is a linear single-slot
 * search, not an exhaustive search of three-drink combinations; Confirm together measures a chosen basket.
 *
 * Only combat-usable buff drinks enter the pools. A family already in another slot (even a saved slot beyond
 * the pouch capacity) cannot be added twice. Empty slots share one set of addition candidates, which the
 * planner fits into distinct slots. Unknown/restorative drinks stay untouched.
 *
 * Drinks cost zero up front: the simulation already subtracts their actual hourly consumption from profit.
 * @param {Object} playerDTO - Player DTO carrying `drinks`
 * @param {Object} gameData - Game data payload
 * @returns {Array<Object>} Candidates of type 'drink'
 */
export function generateDrinkCandidates(playerDTO, gameData) {
    const pools = buildBuffDrinkPools(gameData);
    if (pools.size === 0) return [];

    // The engine applies these seven buffs before rebuilding combat stats. Keep this drink-specific so the
    // house/shrine relevance rules do not change along with a coffee search.
    const levelBuffs = new Set(COMBAT_LEVEL_SKILLS.map(({ key }) => `/buff_types/${key.replace('Level', '_level')}`));
    const usable = drinkBuffUsability(playerDTO, gameData);
    const relevant = (entry) =>
        entry.buffTypes.some((type) => (COMBAT_BUFF_TYPES.has(type) || levelBuffs.has(type)) && usable(type));
    const entries = new Map([...pools.values()].flat().map((entry) => [entry.hrid, entry]));
    const drinks = Array.isArray(playerDTO?.drinks) ? playerDTO.drinks : [];
    const capacity = drinkCapacity(playerDTO, gameData);
    const families = drinks.map((drink) => entries.get(drink?.hrid)?.family);
    const freeIndices = Array.from({ length: capacity }, (_, index) => index).filter((index) => !drinks[index]?.hrid);
    const candidates = [];

    const offer = (index, current, entry, pool) => {
        candidates.push({
            type: 'drink',
            slot: `drink_${index}`,
            drinkIndex: index,
            drinkCapacity: capacity,
            currentHrid: current?.hrid || null,
            upgradeHrid: entry.hrid,
            upgradeLevel: 0,
            triggers: entry.triggers,
            buffFamily: entry.family,
            // Apply/confirm can validate a remembered candidate without guessing families from item names.
            drinkFamilyHrids: pool.map((drink) => drink.hrid),
            ...(current ? {} : { fillsFreeDrinkSlot: true, freeDrinkSlots: freeIndices.length }),
            description: current ? `${current.name} → ${entry.name}` : `Add ${entry.name}`,
        });
    };

    // Keep same-family changes first, then alternatives. Every target is still simulated against the original
    // bar, never the previous candidate's bar, and each slot/target is offered only once.
    for (let index = 0; index < capacity; index++) {
        const current = entries.get(drinks[index]?.hrid);
        if (!current) continue;
        const otherFamilies = new Set(families.filter((_, otherIndex) => otherIndex !== index));
        const ordered = [...pools].sort(([a], [b]) => Number(b === current.family) - Number(a === current.family));
        for (const [family, pool] of ordered) {
            if (otherFamilies.has(family)) continue;
            for (const entry of pool) {
                if (entry.hrid !== current.hrid && relevant(entry)) offer(index, current, entry, pool);
            }
        }
    }
    if (freeIndices.length) {
        for (const [family, pool] of pools) {
            if (families.includes(family)) continue;
            for (const entry of pool) {
                if (relevant(entry)) offer(freeIndices[0], null, entry, pool);
            }
        }
    }
    return candidates;
}

/**
 * Whether a candidate can change anything inside the Labyrinth.
 *
 * Drink slots do not run there: coffee and tea buffs come only from the Labyrinth crates, and the sim worker
 * empties every drink slot for a Labyrinth fight. Combat scrolls are not effective there either, and the worker
 * clears `scrollBuffs` the same way. So a drink or a scroll is never a Lab upgrade, however it reached the
 * analysis — a mode, a name handed in, or a pooled row. The Combat Sim keeps both.
 * @param {Object} candidate - Upgrade candidate
 * @returns {boolean}
 */
function labCanUse(candidate) {
    return candidate?.type !== 'drink' && candidate?.type !== 'scroll';
}

/**
 * Stats a Labyrinth fight never reads. Experience (skill and combat) is tallied only when a zone monster dies,
 * and a Labyrinth room restarts without that step (engine/combat-simulator.js, the `this.labyrinth` branch);
 * `focusTraining` only picks which skill that experience goes to; loot stats only scale drops; and
 * `taskDamage` pays nothing because the Labyrinth passes run with task damage off (runLabyrinthSimulation gets
 * no `taskDamageMode`, so it is off). Scales are the game's own: fractions (`rangedExperience: 0.035` is 3.5%).
 */
const LABYRINTH_INERT_STATS = new Set([
    'focusTraining',
    'taskDamage',
    'combatDropRate',
    'combatDropQuantity',
    'combatRareFind',
]);

function isLabyrinthInertStat(key) {
    return LABYRINTH_INERT_STATS.has(key) || /Experience$/.test(key);
}

/**
 * Why a gear candidate cannot change a Labyrinth fight, or null when it might.
 *
 * Decided from the stats of the item(s) it takes off and puts on, base and per-enhancement alike: it is
 * skipped only when it has at least one combat stat and every one of them is inert in the Labyrinth. An item
 * with no stats in the data is never skipped (missing data is not proof). Only plain enhancement and tier
 * rows qualify; a hand-checked ("Check a swap") row is the player's own question and is always simulated.
 * @param {Object} candidate - Upgrade candidate
 * @param {Object} gameData - Game data (itemDetailMap)
 * @returns {string|null} The inert stats it changes, e.g. "rangedExperience", or null to simulate it
 */
export function labyrinthInertReason(candidate, gameData) {
    if (!candidate || (candidate.type !== 'enhancement' && candidate.type !== 'tier')) return null;
    if (candidate.checkedSwap || candidate.checkedAbility || candidate.addedSlots) return null;
    const keys = new Set();
    for (const hrid of [candidate.currentHrid, candidate.upgradeHrid]) {
        if (!hrid) continue;
        const detail = gameData?.itemDetailMap?.[hrid]?.equipmentDetail;
        if (!detail) return null;
        for (const key of Object.keys(detail.combatStats || {})) keys.add(key);
        for (const key of Object.keys(detail.combatEnhancementBonuses || {})) keys.add(key);
    }
    if (keys.size === 0 || [...keys].some((key) => !isLabyrinthInertStat(key))) return null;
    return [...keys].join(', ');
}

/**
 * Whether a drink candidate adds a coffee to a free slot rather than replacing a worn drink.
 * Read off `currentHrid` too, so a candidate remembered from before the flag existed is still recognized.
 * @param {Object} candidate - Upgrade candidate
 * @returns {boolean}
 */
function isDrinkAddition(candidate) {
    return candidate?.type === 'drink' && (candidate.fillsFreeDrinkSlot === true || !candidate.currentHrid);
}

/**
 * Put a drink candidate into its slot, in place, or reject a stale/impossible change.
 * Replacements follow the source drink only when it is unique and still within the usable bar. Additions
 * use a genuinely empty slot; neither kind may silently overwrite another candidate or duplicate its family.
 * @param {Object} dto - Player DTO (mutated)
 * @param {Object} candidate - Candidate of type 'drink'
 */
function applyDrinkToDTO(dto, candidate) {
    const drinks = Array.isArray(dto.drinks) ? dto.drinks : [];
    const room = Number.isFinite(candidate.drinkCapacity)
        ? Math.max(0, Math.min(DRINK_SLOTS, Math.floor(candidate.drinkCapacity)))
        : DRINK_SLOTS;
    let index = candidate.drinkIndex;
    if (isDrinkAddition(candidate)) {
        if (!Number.isInteger(index) || index < 0 || index >= room || drinks[index]?.hrid) {
            index = Array.from({ length: room }, (_, i) => i).find((i) => !drinks[i]?.hrid);
        }
        if (index == null) throw new Error('The selected coffee cannot fit on the drink bar.');
    } else if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= room ||
        drinks[index]?.hrid !== candidate.currentHrid
    ) {
        const matches = drinks.slice(0, room).flatMap((drink, i) => (drink?.hrid === candidate.currentHrid ? [i] : []));
        if (matches.length !== 1)
            throw new Error('The drink being replaced is no longer in a usable slot. Analyze again.');
        [index] = matches;
    }
    const family = new Set(candidate.drinkFamilyHrids || [candidate.upgradeHrid]);
    if (drinks.some((drink, otherIndex) => otherIndex !== index && family.has(drink?.hrid))) {
        throw new Error('Another drink of this family is already on the drink bar.');
    }
    if (!candidate.upgradeHrid) throw new Error('The replacement coffee is missing. Analyze again.');
    dto.drinks = drinks;
    while (dto.drinks.length < DRINK_SLOTS) dto.drinks.push(null);
    dto.drinks[index] = { hrid: candidate.upgradeHrid, triggers: candidate.triggers || null };
}

/** Community buffs the combat sim reads, with what one more level is worth */
const COMMUNITY_BUFF_CANDIDATES = [
    { key: 'comExp', label: 'Community EXP buff' },
    { key: 'comDrop', label: 'Community combat drop buff' },
];

/** The game's own hrid for each, for reading the cowbell rate off the detail map */
const COMMUNITY_BUFF_HRIDS = {
    comExp: '/community_buff_types/experience',
    comDrop: '/community_buff_types/combat_drop_quantity',
};

/**
 * Highest level a community buff is offered at.
 *
 * 20, which is what the game says: a maxed buff reads "Level: 20 (Max)". It was
 * briefly raised to 30 on the theory that a live server sitting at the cap was
 * what emptied the Community set — but the cap was never the problem, the
 * missing at-ceiling case was. A capped buff has no next level, and returning
 * nothing for it left an analysis with only Community ticked showing nothing at
 * all; it now gets the other honest answer, the same buff simulated *off*. With
 * the ceiling back at its real value that at-ceiling row is the normal case on
 * a live server, and it is what makes the set worth ticking.
 *
 * The sim editor's community-buff inputs clamp to the same number, so the two
 * agree on what a level can be — an input that accepts 30 sims a state the game
 * cannot reach.
 */
const MAX_COMMUNITY_BUFF_LEVEL = 20;

/**
 * What a community buff is worth: one more level of it, or — once it is already
 * at the ceiling — the whole thing.
 *
 * Not a purchase, and the advisor says so by pricing it at unknown rather than
 * free — it lands in the unpriced group, where rows that cannot be ranked on
 * gold are visible and clearly separate from the ones that can. It is still
 * worth simulating: the levels are already editable in the sim's own DTO, the
 * question "how much is the drop buff actually doing for me" is asked
 * constantly, and answering it costs one sim per level rather than a guess.
 *
 * A buff at the ceiling has no next level, and returning nothing for it is what
 * left the set able to produce an empty analysis. It gets the other honest
 * answer instead: the same buff simulated *off*, so the row reads as what you
 * would lose rather than as an upgrade you cannot buy. On a live server, where
 * the buffs usually sit at Lv20 (Max), that is the row you get.
 *
 * A target level asks for several levels at once — "what would Lv3 → Lv8 be
 * worth" — which is one simulation instead of five and the question a player
 * with a donation plan is actually asking. It changes nothing about the cost,
 * which is not a per-level price to begin with (see `calculateUpgradeCost`): a
 * community buff's level is what the server's donated minutes add up to, and the
 * only real figure is the cowbells per minute it charges to keep running. A
 * target at or below the current level falls back to one level up rather than
 * generating nothing, and the ceiling row is untouched — there is no multi-level
 * version of "turn the buff off".
 *
 * @param {Object} communityBuffs - `{ mooPass, comExp, comDrop }` as configured
 * @param {number} [targetLevel=0] - Absolute level to buy up to; 0 means one level up
 * @returns {Array<Object>} Candidates of type 'community_buff', one per buff
 */
export function generateCommunityBuffCandidates(communityBuffs, targetLevel = 0) {
    const target = Math.min(MAX_COMMUNITY_BUFF_LEVEL, Math.max(0, Math.floor(Number(targetLevel) || 0)));
    const candidates = [];
    for (const { key, label } of COMMUNITY_BUFF_CANDIDATES) {
        const currentLevel = Math.max(0, Math.floor(Number(communityBuffs?.[key]) || 0));
        const atCeiling = currentLevel >= MAX_COMMUNITY_BUFF_LEVEL;
        const stepped = target > currentLevel ? target : currentLevel + 1;
        const upgradeLevel = atCeiling ? 0 : Math.min(MAX_COMMUNITY_BUFF_LEVEL, stepped);
        candidates.push({
            type: 'community_buff',
            slot: `community_buff|${key}`,
            buffKey: key,
            currentLevel,
            upgradeLevel,
            levelsBought: atCeiling ? 0 : upgradeLevel - currentLevel,
            // A ceiling row measures a loss, so it must never be read as a gain
            measuresLoss: atCeiling,
            description: atCeiling
                ? `${label} Lv${currentLevel} → off (what the buff is worth)`
                : `${label} Lv${currentLevel} → Lv${upgradeLevel}`,
        });
    }
    return candidates;
}

/**
 * The community-buff configuration a candidate should be simulated under.
 * Every other candidate type simulates under exactly what was configured.
 * @param {Object} communityBuffs - As configured
 * @param {Object} candidate - The candidate being evaluated
 * @returns {Object} Community buffs for this run
 */
export function applyCommunityBuffCandidate(communityBuffs, candidate) {
    if (candidate?.type !== 'community_buff') return communityBuffs;
    return { ...communityBuffs, [candidate.buffKey]: candidate.upgradeLevel };
}

/**
 * What each combat scroll is worth: turning on one the player is not carrying,
 * or — for one already active — the loss of turning it off, so the set never
 * produces an empty analysis. Every Labyrinth combat scroll is offered, since
 * each moves a combat number (damage, attack/cast speed, crit, drops, XP, rare
 * find).
 *
 * Like a community buff, a scroll is not priced as a purchase here: the ongoing
 * seal cost is a per-run figure the advisor does not model, so it lands in the
 * unpriced group where the measured value is visible without pretending to rank
 * on gold. The value still answers the question the player asks — "which scroll
 * is worth carrying" — at one sim per scroll.
 * @param {Object} playerDTO - The player's DTO, carrying `scrollBuffs`
 * @returns {Array<Object>} Candidates of type 'scroll', one per combat scroll
 */
export function generateScrollCandidates(playerDTO) {
    const active = new Set(Array.isArray(playerDTO?.scrollBuffs) ? playerDTO.scrollBuffs : []);
    const candidates = [];
    for (const buffTypeHrid of COMBAT_SCROLL_BUFF_TYPES) {
        const on = active.has(buffTypeHrid);
        const label = COMBAT_SCROLL_LABELS[buffTypeHrid] || buffTypeHrid;
        candidates.push({
            type: 'scroll',
            slot: `scroll|${buffTypeHrid}`,
            buffTypeHrid,
            // An inactive scroll is measured by turning it on; an active one by
            // turning it off, which reads as what the scroll is already worth.
            enable: !on,
            measuresLoss: on,
            description: on ? `${label} → off (what the scroll is worth)` : `Add ${label}`,
        });
    }
    return candidates;
}

/**
 * Put a scroll candidate's on/off state onto a DTO, in place. The combat engine
 * resolves `scrollBuffs` into buff objects, so writing the list is all it takes.
 * @param {Object} dto - Player DTO (mutated)
 * @param {Object} candidate - Candidate of type 'scroll'
 */
function applyScrollToDTO(dto, candidate) {
    const set = new Set(Array.isArray(dto.scrollBuffs) ? dto.scrollBuffs : []);
    if (candidate.enable) {
        set.add(candidate.buffTypeHrid);
    } else {
        set.delete(candidate.buffTypeHrid);
    }
    dto.scrollBuffs = [...set];
}

/**
 * Put a shrine candidate's level onto a DTO, in place.
 *
 * Both the level map and the resolved combat buff array are written: the map is
 * what the editor and the skilling metrics read, the array is what the combat
 * engine reads, and leaving either behind would sim the old shrine level.
 * @param {Object} dto - Player DTO (mutated)
 * @param {Object} candidate - Candidate of type 'guild_shrine'
 */
function applyGuildShrineToDTO(dto, candidate) {
    if (!dto.guildShrineLevels) dto.guildShrineLevels = {};
    dto.guildShrineLevels[candidate.buffHrid] = candidate.upgradeLevel;

    const detail = getGuildBuffDetailMap()[candidate.buffHrid];
    if (detail?.isCombat) {
        dto.guildCombatBuffs = applyGuildBuffLevel(dto.guildCombatBuffs, detail, candidate.upgradeLevel);
    }
}

/**
 * Itemised cost of a shrine level: credits and tokens, both at their gold value.
 *
 * Both halves are priced. Credits are the cheapest tradeable items that
 * convert into them; tokens are those credits again, one exchange further back —
 * the guild shop trades tokens for credits, so a token is worth what the credits
 * it buys are worth (`guild-token-value.js`). The row is therefore ranked on the
 * **sum**, which is what the level actually costs, rather than on the credit half
 * with the tokens quietly treated as free.
 *
 * The two halves stay separately reported. `creditGold` is the credit-only total
 * the display has always shown, `tokenGold` is what the tokens were valued at,
 * and `tokenNote` says the valuation is a derived one — a chain of two
 * conversions, not a price anybody quoted. When no exchange rate and no credit
 * price can be found, `tokenGold` is null and the total falls back to the credit
 * half alone, exactly as before.
 *
 * @param {Object} candidate - Candidate of type 'guild_shrine'
 * @returns {Object} Same shape as `explainUpgradeCost`, plus `guild`
 */
function explainGuildShrineCost(candidate) {
    // Both halves are bought: the Buy side of the player's Buy/Sell dropdowns, like every other cost here
    const { lines, total, unpriced } = priceGuildCreditCosts(candidate.creditCosts, {
        side: 'buy',
        context: 'profit',
    });

    const tokens = candidate.guildTokenCost || 0;
    // `defaultRates`: with no rate from the client or a dialog reading, the game's own per-color table
    // stands in before the setting's guess, the way the shrine planner reads it
    const tokenValue = explainGuildTokenValue('ask', { context: 'profit', defaultRates: true });
    const tokenGold = describeGuildTokenGold(tokens, 'ask', { valuation: tokenValue });
    const missingCostLevels = candidate.missingCostLevels || [];
    const holes = missingCostLevels.length > 0;
    const tokensUnpriced = tokens > 0 && tokenGold === null;
    // An unpriced credit already made the total unknown; adding a token value to
    // null would turn "we do not know" into a confident understatement. A level
    // the game lists no cost for is unknown too, and credits that are all zero
    // with tokens nothing prices is "no price", never a free level
    let net;
    if (holes || total === null) net = null;
    else if (tokensUnpriced) net = total > 0 ? total : null;
    else net = total + (tokenGold?.gold || 0);

    // What the net leaves out or guesses at. 'floor': the guild tokens have no rate, so the net is credits
    // alone and the price is at least that. 'assumed': the tokens are valued at the setting's guess, which
    // is neither a floor nor a ceiling. A plan total, the Cost cell and every figure built on it say so
    let partialCost = null;
    let partialCostKind = null;
    if (net !== null && tokensUnpriced) {
        partialCost = 'guild tokens not priced';
        partialCostKind = 'floor';
    } else if (net !== null && tokens > 0 && tokenValue.assumed) {
        partialCost = 'guild tokens valued at an assumed exchange rate';
        partialCostKind = 'assumed';
    }

    let rankedNote;
    if (holes) {
        rankedNote = `The game lists no cost for level${missingCostLevels.length === 1 ? '' : 's'} ${missingCostLevels.join(', ')}, so this price is unknown.`;
    } else if (tokensUnpriced) {
        rankedNote = 'Ranked on the credit half only — no guild shop exchange rate is known for tokens.';
    } else if (partialCostKind === 'assumed') {
        rankedNote =
            'Ranked on credits plus tokens, but the token rate is the guildTokenCreditRate setting, a guess the game did not publish.';
    } else {
        rankedNote = 'Ranked on credits plus tokens, the tokens priced through the guild shop exchange.';
    }

    return {
        guild: {
            tokens,
            credits: lines,
            creditGold: total,
            tokenGold: tokenGold?.gold ?? null,
            goldPerToken: tokenValue.gold,
            tokenSource: tokenValue.source,
            tokenAssumed: tokenValue.assumed,
            tokenNote: tokenGold ? formatTokenNote(tokens, tokenGold) : null,
            missingCostLevels,
            rankedNote,
            shrineLevel: candidate.shrineLevel,
            shrineLevelKnown: candidate.shrineLevelKnown,
            needsShrineLevel: candidate.needsShrineLevel,
            shrineName: shrineName(candidate.shrineHrid),
        },
        buys: [],
        credits: [],
        gross: net,
        credit: 0,
        net,
        unpriced,
        creditApplied: false,
        source: 'guild',
        // The row stays rankable on what could be priced, but whatever is shown beside a figure built on
        // it (a plan total, a Cost cell, a payback) must say it is not the whole, exact price
        ...(partialCost ? { partialCost, partialCostKind } : {}),
    };
}

/**
 * The two fields a result row carries when its shrine price is partial or guessed.
 * @param {Object} explained - From `explainGuildShrineCost`
 * @returns {{partialCost?: string, partialCostKind?: string}} Empty for a whole, exact price
 */
function shrinePartialCostFields(explained) {
    return explained.partialCost
        ? { partialCost: explained.partialCost, partialCostKind: explained.partialCostKind }
        : {};
}

/**
 * How a row says what its tokens were valued at.
 * @param {number} tokens - Token count
 * @param {{text: string}} tokenGold - From `describeGuildTokenGold`
 * @returns {string} Caption, e.g. "40 tokens ≈4.0K g via credit exchange"
 */
function formatTokenNote(tokens, tokenGold) {
    return `${tokens.toLocaleString()} token${tokens === 1 ? '' : 's'} ${tokenGold.text}`;
}

/**
 * Market cost of a house room upgrade: every level from the current one up to the
 * target, counting coins at face value and materials at their buy price.
 * @param {Object} candidate - House candidate
 * @param {Object} gameData - Game data payload
 * @returns {number|null} Total cost, or null when a level or material has no price
 */
function calculateHouseUpgradeCost(candidate, gameData) {
    if (Array.isArray(candidate?.rooms)) {
        // The non-combat bundle: the sum of every room's own bill, unknown when any one of them is
        let total = 0;
        for (const room of candidate.rooms) {
            const cost = calculateHouseUpgradeCost(room, gameData);
            if (cost == null) return null;
            total += cost;
        }
        return candidate.rooms.length && total > 0 ? total : null;
    }
    const costsMap = gameData?.houseRoomDetailMap?.[candidate.roomHrid]?.upgradeCostsMap;
    if (!costsMap) return null;

    let total = 0;
    for (let level = candidate.currentLevel + 1; level <= candidate.upgradeLevel; level++) {
        const costs = costsMap[level] ?? costsMap[String(level)];
        if (!Array.isArray(costs) || costs.length === 0) return null;

        for (const entry of costs) {
            const count = Number(entry?.count) || 0;
            if (!entry?.itemHrid || count <= 0) continue;
            if (entry.itemHrid === '/items/coin') {
                total += count;
                continue;
            }
            const { price, partial } = resolveItemPrice(entry.itemHrid, { context: 'profit', side: 'buy' });
            if (partial || !price || price <= 0) return null; // Unknown material cost must not rank as free
            total += price * count;
        }
    }
    return total > 0 ? total : null;
}

/**
 * What a house upgrade actually buys, itemised.
 *
 * A house level is not one purchase, it is a shopping list — coins the game
 * takes directly plus a handful of tradeable materials — and a multi-level jump
 * is several of those lists added together. Counts are summed across every level
 * in the jump so the answer is "how many do I need", not "how many per level",
 * and coins are left out because nobody buys coins on the marketplace.
 *
 * Sorted by what each line comes to at its buy price, biggest first, so the
 * caller can offer the one purchase that dominates the bill and name the rest.
 * A material with no known price still appears, with a null `total`, sorted last
 * — its count is real even when its price is not.
 *
 * @param {Object} candidate - Candidate of type 'house'
 * @param {Object} gameData - Game data payload
 * @returns {Array<{itemHrid: string, name: string, count: number, unitPrice: number|null, total: number|null}>}
 */
export function houseUpgradeMaterials(candidate, gameData) {
    const counts = new Map();
    for (const room of houseRoomsOf(candidate)) {
        const costsMap = gameData?.houseRoomDetailMap?.[room.roomHrid]?.upgradeCostsMap;
        if (!costsMap) continue;
        for (let level = (room.currentLevel || 0) + 1; level <= (room.upgradeLevel || 0); level++) {
            const costs = costsMap[level] ?? costsMap[String(level)];
            if (!Array.isArray(costs)) continue;
            for (const entry of costs) {
                const count = Number(entry?.count) || 0;
                if (!entry?.itemHrid || count <= 0 || entry.itemHrid === '/items/coin') continue;
                counts.set(entry.itemHrid, (counts.get(entry.itemHrid) || 0) + count);
            }
        }
    }
    if (!counts.size) return [];

    const lines = [...counts.entries()].map(([itemHrid, count]) => {
        const { price, partial } = resolveItemPrice(itemHrid, { context: 'profit', side: 'buy' });
        const unitPrice = !partial && price > 0 ? price : null;
        return {
            itemHrid,
            name: gameData?.itemDetailMap?.[itemHrid]?.name || itemHrid.split('/').pop().replace(/_/g, ' '),
            count,
            unitPrice,
            total: unitPrice === null ? null : unitPrice * count,
        };
    });

    return lines.sort((a, b) => (b.total ?? -1) - (a.total ?? -1));
}

/**
 * Clamp candidates that acquire a refined item to at least +10.
 * Refined equipment is not normally worth holding below +10, so a refined
 * suggestion carrying a lower current enhancement level would be a poor
 * acquisition — instead of dropping it, suggest the refined item at +10
 * (cost and sim both use the clamped level). Capes (back slot) are exempt:
 * they are the one item type reasonably refined below +10. Enhancement
 * candidates on an already-equipped refined item are unaffected.
 * @param {Object} candidate - Candidate from generateCandidates() (mutated in place)
 */
function clampRefinedCandidateToMinLevel(candidate) {
    const MIN_REFINED_LEVEL = 10;
    const BACK_SLOT = '/equipment_types/back';
    let clamped = false;

    if (
        candidate.slot !== BACK_SLOT &&
        candidate.upgradeHrid !== candidate.currentHrid &&
        candidate.upgradeHrid?.endsWith('_refined') &&
        candidate.upgradeLevel < MIN_REFINED_LEVEL
    ) {
        candidate.upgradeLevel = MIN_REFINED_LEVEL;
        clamped = true;
    }

    if (candidate.addedSlots) {
        for (const [slot, added] of Object.entries(candidate.addedSlots)) {
            if (
                slot !== BACK_SLOT &&
                added?.hrid?.endsWith('_refined') &&
                (added.enhancementLevel || 0) < MIN_REFINED_LEVEL
            ) {
                added.enhancementLevel = MIN_REFINED_LEVEL;
                clamped = true;
            }
        }
    }

    if (!clamped) return;

    // Redrawn from the names, not patched at the tail. The old version replaced
    // a trailing "(+4)" with "(+10)" — and with the level now written against
    // each piece, there is no trailing token to replace, so the label would have
    // kept quoting the level the clamp had just moved. Anything without the
    // names to redraw from keeps the tail patch, which is still right for the
    // shape it was written for.
    if (candidate.swapLabel) {
        candidate.description = redescribeSwap(candidate);
        return;
    }

    const levels = candidate.addedSlots
        ? Object.values(candidate.addedSlots).map((item) => item.enhancementLevel || 0)
        : [candidate.upgradeLevel];
    const unique = [...new Set(levels)];
    const levelText = unique.length === 1 ? `+${unique[0]}` : levels.map((l) => `+${l}`).join('/');
    candidate.description = candidate.description.replace(/\(\+\d+\)$/, `(${levelText})`);
}

/** Path boots are obtainable only at +7, so a proposed swap to them is simmed and priced at +7. */
const PATH_BOOTS_BASE_HRIDS = new Set([
    '/items/pathbreaker_boots',
    '/items/pathfinder_boots',
    '/items/pathseeker_boots',
]);
const PATH_BOOTS_SIM_LEVEL = 7;
/**
 * …unless you already run +10 boots. Then you would enhance the path boots to +10
 * too, and simming them at +7 undersells them against the +10 you wear. At or
 * above this worn level the swap is simmed and priced at +10 instead.
 */
const PATH_BOOTS_HIGH_LEVEL = 10;

/** Whether an item hrid is a path boot (base or refined). */
function isPathBoot(hrid) {
    return Boolean(hrid) && PATH_BOOTS_BASE_HRIDS.has(hrid.replace(/_refined$/, ''));
}

/**
 * Pin a proposed swap to path boots at +7 — their only obtainable level — rather
 * than inheriting the worn piece's enhancement level (which the tier candidates
 * do). +7 whether the current piece is below it or between +7 and +10; but once
 * the worn boots are already +10 or higher the pin is +10 instead, because a
 * player at that level would enhance the path boots to +10 too and +7 would
 * undersell them. Runs after the refined +10 clamp, so it overrides that floor
 * down to +7 for a lower-level player and keeps it at +10 for a +10 one. Mirrors
 * clampRefinedCandidateToMinLevel's description redraw.
 * @param {Object} candidate - Candidate from generateCandidates() (mutated in place)
 */
export function applyPathBootsSimLevel(candidate) {
    const targetLevel =
        (Number(candidate.currentLevel) || 0) >= PATH_BOOTS_HIGH_LEVEL ? PATH_BOOTS_HIGH_LEVEL : PATH_BOOTS_SIM_LEVEL;
    let changed = false;

    if (
        candidate.upgradeHrid !== candidate.currentHrid &&
        isPathBoot(candidate.upgradeHrid) &&
        candidate.upgradeLevel !== targetLevel
    ) {
        candidate.upgradeLevel = targetLevel;
        changed = true;
    }

    if (candidate.addedSlots) {
        for (const added of Object.values(candidate.addedSlots)) {
            if (isPathBoot(added?.hrid) && (added.enhancementLevel || 0) !== targetLevel) {
                added.enhancementLevel = targetLevel;
                changed = true;
            }
        }
    }

    if (!changed) return;

    if (candidate.swapLabel) {
        candidate.description = redescribeSwap(candidate);
        return;
    }

    const levels = candidate.addedSlots
        ? Object.values(candidate.addedSlots).map((item) => item.enhancementLevel || 0)
        : [candidate.upgradeLevel];
    const unique = [...new Set(levels)];
    const levelText = unique.length === 1 ? `+${unique[0]}` : levels.map((l) => `+${l}`).join('/');
    candidate.description = candidate.description.replace(/\(\+\d+\)$/, `(${levelText})`);
}

/**
 * Offer the refined variant of any base path-boot swap. The crafting-chain walk
 * is single-hop, so from a non-path boot it reaches the base path boot but never
 * its refined form (refined is crafted from the base, two hops away). For each
 * base path-boot candidate we add a sibling targeting `<hrid>_refined`, so both
 * the base and refined boots appear as options. Level is left at the base
 * candidate's; the +7 pass that follows pins it, and the +10 refined floor
 * before it is overridden there. Mutates `candidates` in place.
 * @param {Array} candidates - Candidates from generateCandidates()
 * @param {Object} gameData - Game data (for the refined item's name/existence)
 */
export function addRefinedPathBootCandidates(candidates, gameData) {
    const additions = [];
    for (const candidate of candidates) {
        const baseHrid = candidate.upgradeHrid;
        if (!baseHrid || baseHrid.endsWith('_refined') || !PATH_BOOTS_BASE_HRIDS.has(baseHrid)) continue;

        const refinedHrid = `${baseHrid}_refined`;
        const refinedItem = gameData?.itemDetailMap?.[refinedHrid];
        if (!refinedItem) continue;

        // Don't double up if a refined swap for the same worn boot already exists.
        const already = candidates
            .concat(additions)
            .some((c) => c.upgradeHrid === refinedHrid && c.currentHrid === candidate.currentHrid);
        if (already) continue;

        const refinedName = refinedItem.name || refinedHrid.split('/').pop();
        const fromName = candidate.swapLabel?.from || candidate.currentHrid.split('/').pop();
        additions.push({
            slot: candidate.slot,
            currentHrid: candidate.currentHrid,
            currentLevel: candidate.currentLevel,
            upgradeHrid: refinedHrid,
            upgradeLevel: candidate.upgradeLevel,
            swapLabel: { from: fromName, to: [refinedName] },
            description: swapDescription(fromName, candidate.currentLevel, [refinedName], [candidate.upgradeLevel]),
            type: 'tier',
        });
    }
    candidates.push(...additions);
}

/**
 * Calculate the total net gold cost for a candidate upgrade.
 * Uses market prices as primary source (buy upgraded - sell current).
 * Falls back to enhancement cost estimate if market data unavailable.
 *
 * The figure is allowed to come out **negative**, and used to be floored at
 * zero. The floor was not a safety net: it turned every swap whose resale
 * covers its purchase into a free upgrade, and a free upgrade divides into an
 * infinitely good value on every ladder in the table. A swap that pays for
 * itself is a real and rather good thing, and saying so by its true size —
 * "this hands you 40M back" — ranks it above everything without pretending its
 * value per improvement is unbounded. `computeGoldPerImprovement` is where that
 * ordering is made explicit.
 *
 * @param {Object} candidate - Candidate from generateCandidates()
 * @param {Object} gameData - Game data
 * @param {boolean} [isSelf=true] - False for a player other than the live character, so an ability
 *   row is not priced off the live character's book bag. Must match what `explainUpgradeCost` was
 *   given for the same candidate: this is the figure the table ranks on and that one is the figure
 *   it prints, and a row whose Cost column disagrees with its own breakdown is worse than either.
 *   True by default for the solo callers (lab skilling, all-fights); `runUpgradeAnalysis` and
 *   `runLabyrinthUpgradeAnalysis` pass the selected player's identity.
 * @returns {number|null} Net gold cost, negative when the resale exceeds the
 *   purchase, or null when some part of it has no known price
 */
export function calculateUpgradeCost(candidate, gameData, isSelf = true) {
    return withSaleTaxOf(candidate, () => upgradeCostAtTax(candidate, gameData, isSelf));
}

/**
 * `calculateUpgradeCost` at whatever sell tax is in force.
 * @param {Object} candidate - Upgrade candidate
 * @param {Object} gameData - Game data payload
 * @param {boolean} isSelf - Whether the row is the live character's
 * @returns {number|null}
 */
function upgradeCostAtTax(candidate, gameData, isSelf) {
    const cost = calculateUpgradeCostWithoutMirror(candidate, gameData, isSelf);
    const mirror = enhancementMirrorRoute(candidate, gameData, isSelf);
    const net = mirror && (cost == null || mirror.net < cost) ? mirror.net : cost;
    const own = net == null ? net : net - freedPiecesCredit(candidate, net).credit;
    // The shared route's figure comes from the one place the breakdown takes it, so the Cost a row
    // ranks on and the breakdown it prints cannot disagree
    // A failure here loses this row's shared route only, never the analysis: the advisor's own figure stands
    try {
        if (!sharedRouteMayApply(candidate, gameData, isSelf)) return own;
        const detail = explainUpgradeCost(candidate, gameData, isSelf);
        return detail?.sharedRoute?.applied ? detail.net : own;
    } catch (error) {
        console.error('[UpgradeAdvisor] Shared route pricing failed; keeping the advisor quote:', error);
        return own;
    }
}

/**
 * The resale of the other pieces an enhancement row frees.
 *
 * A checked swap that enhances the copy one loadout wears also puts that item in the slot of every other
 * loadout it reaches, and one physical piece serves them all, so what those loadouts wore (a different
 * item: `freedItems`) is no longer needed and is sold. The credit is held to what the row costs, the cut
 * the built routes make, so a stale bid on a freed piece cannot push a row below free.
 *
 * @param {Object} candidate - Upgrade candidate
 * @param {number} spend - What the row costs before this credit
 * @returns {{credit: number, entries: Array<{hrid: string, enhancementLevel: number, price: number}>,
 *   capped: boolean, rawCredit: number}} Credit to apply and the pieces it came from
 */
function freedPiecesCredit(candidate, spend) {
    const none = { credit: 0, entries: [], capped: false, rawCredit: 0 };
    if (candidate?.type !== 'enhancement' || !candidate.freedItems?.length) return none;
    const entries = candidate.freedItems
        .filter((item) => item?.hrid)
        .map((item) => ({
            hrid: item.hrid,
            enhancementLevel: item.enhancementLevel || 0,
            price: sellValue(item.hrid, item.enhancementLevel || 0),
            ...unsoldFlags(item.hrid, item.enhancementLevel || 0),
        }));
    const rawCredit = entries.reduce((sum, entry) => sum + entry.price, 0);
    const credit = Math.min(rawCredit, Math.max(0, spend));
    return { credit, entries, capped: credit < rawCredit, rawCredit };
}

/**
 * The sales a mirror route gives up by spending the row's own worn pieces as inputs, for the breakdown.
 * Display only: the Cost already carries it as the credit the piece no longer earns. Bag copies another
 * loadout wears are not listed (they have no `piece`, and their resale is already inside the price).
 * @param {Array<{hrid: string, level: number, share?: number}>} consumed - From `resolveMirrorBase`
 * @param {Function} nameOf - Item name lookup
 * @returns {Array<{hrid: string, name: string, enhancementLevel: number, value: number}>}
 */
function forgoneSales(consumed, nameOf) {
    return (consumed || [])
        .map((piece) => ({
            hrid: piece.hrid,
            name: nameOf(piece.hrid),
            enhancementLevel: piece.level,
            value: (piece.share ?? 1) * sellValue(piece.hrid, piece.level),
        }))
        .filter((entry) => entry.value > 0);
}

/**
 * The route to an enhancement row's target level by building it with a Philosopher's Mirror, net of
 * what the piece it replaces would sell for.
 *
 * The generated "next breakpoint" row (`type: 'enhancement'`) is priced as an enhance or a market delta
 * on the worn piece; a +(L-1) and a +(L-2) copy plus a mirror is another way to hold a +L, and the
 * worn piece is then sold. The inputs are held copies where the row offers them and fresh acquisitions
 * otherwise (see `resolveMirrorBase`), and a piece nobody can sell gets no credit. A refined piece is a
 * different build, see {@link refinedEnhancementMirrorRoute}.
 *
 * @param {Object} candidate - Upgrade candidate
 * @param {Object} gameData - Game data payload
 * @param {boolean} [isSelf=true] - Whether the row is the live character's, so their held copies serve as inputs
 * @returns {{net: number, baseCost: number, credit: number, capped: boolean, rawCredit: number,
 *   mirrorPrice: number, heldLevels: number[]}|null} Null when no
 *   mirror route beats the ordinary one for this row
 */
function enhancementMirrorRoute(candidate, gameData, isSelf = true) {
    if (candidate?.type !== 'enhancement' || !candidate.currentHrid) return null;
    if (candidate.currentHrid.endsWith('_refined')) return refinedEnhancementMirrorRoute(candidate, gameData, isSelf);
    const level = Math.max(0, Math.floor(Number(candidate.upgradeLevel) || 0));
    const mirror = resolveMirrorBase(candidate.currentHrid, level, gameData, {
        held: mirrorHeldInputs(candidate.currentHrid, { isSelf, candidate }),
    });
    if (!mirror) return null;
    // A worn piece that went into the mirror is not also sold
    const spent = consumedShare(mirror.consumed, candidate.currentHrid, candidate.currentLevel || 0);
    const rawCredit = isSelfEnhancedItem(candidate.currentHrid, gameData?.itemDetailMap)
        ? 0
        : (1 - spent) * sellValue(candidate.currentHrid, candidate.currentLevel || 0);
    // A bag copy another loadout wears is spent at its resale: part of what the route costs
    const baseCost = mirror.baseCost + mirror.claimedForfeit;
    const { credit, capped } = capEnhancementCredit(baseCost, rawCredit);
    return {
        net: baseCost - credit,
        baseCost,
        credit,
        capped,
        rawCredit,
        mirrorPrice: mirror.mirrorPrice,
        heldLevels: mirror.heldLevels,
        mirrorCount: mirror.mirrorCount,
        claimedForfeit: mirror.claimedForfeit,
        consumed: mirror.consumed,
    };
}

/**
 * The mirror route for an enhancement row on a refined piece.
 *
 * A refined piece cannot be bought at a level, but a mirror still builds one: the game consumes the
 * refined +(L-1) it runs on and an unrefined copy of its base item at +(L-2) (`baseItemHrids[0]`, as
 * `trackMirrorCosts` reads it). So the route is the worn piece enhanced to +(L-1) (nothing when it is
 * already there), plus the cheapest base copy at +(L-2), plus a mirror (the last two only when a Blessed
 * Tea +2 did not already land the enhance on +L). The worn piece goes into the
 * mirror, so it is never also sold and the route carries no credit; the caller compares it with the
 * ordinary route's net.
 *
 * @param {Object} candidate - An `enhancement` row on a `_refined` piece
 * @param {Object} gameData - Game data payload
 * @param {boolean} isSelf - Whether the row is the live character's, so their spare bases serve
 * @returns {{net: number, baseCost: number, credit: number, mirrorPrice: number, heldLevels: number[]}|null}
 *   Null when the mirror cannot run, a part has no price, or the build is not offered
 */
function refinedEnhancementMirrorRoute(candidate, gameData, isSelf) {
    if (testerShopEnabled()) return null;
    const refinedHrid = candidate.currentHrid;
    const from = Math.max(0, Math.floor(Number(candidate.currentLevel) || 0));
    const level = Math.max(0, Math.floor(Number(candidate.upgradeLevel) || 0));
    // The mirror runs on a +2 or better, so the first level it makes is +3
    if (level < MIRROR_FIRST_LEVEL || level - 1 < from) return null;
    const baseHrid =
        gameData?.itemDetailMap?.[refinedHrid]?.baseItemHrids?.[0] ||
        findRefinementAction(refinedHrid)?.upgradeItemHrid;
    if (!baseHrid) return null;
    const mirrorPrice = completePrice(priceMirror());
    if (!(mirrorPrice > 0)) return null;

    const primary = level - 1 > from ? calculateDirectEnhancementCost(refinedHrid, from, level - 1, gameData) : 0;
    if (primary == null) return null;

    // The unrefined +(L-2): a spare of exactly that level, else the cheaper of buying it and building it
    const copyLevel = level - 2;
    const spares = mirrorHeldInputs(baseHrid, { isSelf, candidate }).filter((copy) => !copy.piece);
    // The cheapest matching copy: a free duplicate beats a claimed one that costs its resale
    const spare = spares
        .filter((copy) => copy.level === copyLevel)
        .sort((left, right) => left.forfeit - right.forfeit)[0];
    // A spare another loadout wears costs its resale
    let copyCost = spare ? spare.forfeit : 0;
    let copyMirrors = 0;
    if (!spare) {
        const built = resolveMirrorBase(baseHrid, copyLevel, gameData, { held: spares });
        const bought = resolveUpgradeBuyPriceDirect(baseHrid, copyLevel, gameData, { isSelf: false }).price;
        const builtCost = built ? built.baseCost + built.claimedForfeit : Infinity;
        copyCost = Math.min(builtCost, bought ?? Infinity);
        if (!Number.isFinite(copyCost)) return null;
        // A base copy built with mirrors of its own spends those too
        if (built && builtCost < (bought ?? Infinity)) copyMirrors = built.mirrorCount || 0;
    }
    // Under Blessed Tea the enhance to +(L-1) can overshoot: its last step, run from +(L-2), is a +2 with
    // the Blessed chance, and that lands on +L already, so the base copy and the mirror are never spent.
    // The chain stands on +(L-2) unless an earlier +2 skipped it (when it starts there, it always does).
    const blessed = blessedMirrorChance(enhancementSweepParams(refinedHrid));
    const overshoot = level - 1 > from ? blessed * (level - 2 > from ? 1 - blessed : 1) : 0;
    const total = Math.max(0, primary) + (1 - overshoot) * (copyCost + mirrorPrice);
    return {
        net: total,
        baseCost: total,
        credit: 0,
        capped: false,
        rawCredit: 0,
        mirrorPrice,
        heldLevels: spare ? [copyLevel] : [],
        mirrorCount: (1 - overshoot) * (copyMirrors + 1),
    };
}

/**
 * {@link calculateUpgradeCost} without the mirror comparison on enhancement rows.
 * @param {Object} candidate - Upgrade candidate
 * @param {Object} gameData - Game data payload
 * @param {boolean} isSelf - Whether the row is the live character's
 * @returns {number|null} Net cost
 */
function calculateUpgradeCostWithoutMirror(candidate, gameData, isSelf) {
    // Re-ordering the bar buys nothing
    if (candidate.abilityOrder) return 0;

    // A swap puts on a talisman already owned (free); a reroll carries the coin figure its orb count was priced at,
    // or null (unpriced, never 0) when the orb scale has no market price. A tried belt's row carries the belt's price
    // the same way: 0 only for one already held
    if (isTalismanCandidate(candidate)) return isFreeTalismanRow(candidate) ? 0 : (candidate.cost ?? null);

    // Combat skill levels cost XP and time, not gold
    if (candidate.type === 'combat_level') {
        return null;
    }

    // A drink is not bought once, it is drunk forever. Its price per hour is
    // already subtracted from Profit/hr by the sim's own consumable accounting,
    // so charging it again as an outlay would count it twice.
    if (candidate.type === 'drink') {
        return 0;
    }

    // Nobody buys a community buff level; it is what the community happens to
    // have running. Unknown rather than free, so it lands in the unpriced group
    // instead of topping a value ladder it does not belong on.
    if (candidate.type === 'community_buff') {
        return null;
    }

    // A scroll is a per-run seal cost the advisor does not model, so like a
    // community buff it is priced at unknown and shown for its measured value
    // rather than ranked on gold.
    if (candidate.type === 'scroll') {
        return null;
    }

    if (candidate.type === 'house') {
        return calculateHouseUpgradeCost(candidate, gameData);
    }

    // Credits *and* tokens: the credits at the cheapest items that convert into
    // them, the tokens at the credits the guild shop exchange trades them for.
    // A token with no known exchange rate still counts for nothing
    if (candidate.type === 'guild_shrine') {
        return explainGuildShrineCost(candidate).net;
    }

    // Books, at the market price of the book — and null rather than 0 when there
    // is no listing, so an ability nobody is selling is not ranked as free
    if (ABILITY_CANDIDATE_TYPES.has(candidate.type)) {
        return explainAbilityCandidateCost(candidate, gameData, isSelf).net;
    }

    if (candidate.type === 'cross_slot') {
        let buyCost = 0;
        let built = false;
        const consumedPieces = [];
        for (const item of Object.values(candidate.addedSlots)) {
            const { price, consumed, source } = resolveUpgradeBuyPrice(item.hrid, item.enhancementLevel, gameData, {
                isSelf,
                candidate,
            });
            if (price === null) {
                return null; // Unknown acquisition cost — don't rank as free
            }
            buyCost += price;
            built = built || isBuiltRoute(source);
            consumedPieces.push(...(consumed || []));
        }
        return buyCost - cappedResale(resaleCredit(candidate, consumedPieces), buyCost, built);
    }

    if (candidate.type === 'enhancement') {
        // Gear nobody can sell is laddered from a copy you hold, never quoted
        if (isSelfEnhancedItem(candidate.currentHrid, gameData?.itemDetailMap)) {
            return resolveSelfEnhancePrice(candidate.currentHrid, candidate.upgradeLevel, gameData, {
                isSelf,
                candidate,
            }).price;
        }

        // A market trade (buy the target level, sell the worn one) when the mode prices both sides and it is
        // not dearer than enhancing at the bench; otherwise the enhance estimate with protection
        const { trade, directCost } = chooseEnhancementRoute(candidate, gameData);
        if (trade) return trade.buy - trade.credit;
        return directCost;
    }

    // Tier upgrade: buy new item at target enhancement - sell current item
    const {
        price: buyPrice,
        consumed,
        source: buySource,
    } = resolveUpgradeBuyPrice(candidate.upgradeHrid, candidate.upgradeLevel, gameData, {
        isSelf,
        candidate,
    });
    if (buyPrice === null) {
        return null; // Unknown acquisition cost — don't rank as free
    }

    return buyPrice - cappedResale(resaleCredit(candidate, consumed), buyPrice, isBuiltRoute(buySource));
}

/**
 * Whether a buy price came from building the piece (a refine or a mirror) rather than from a quote.
 * @param {string|null|undefined} source - Cost source of the buy
 * @returns {boolean} True for `refine` and `mirror`
 */
function isBuiltRoute(source) {
    return source === 'refine' || source === 'mirror';
}

/**
 * A resale credit held to what the purchase costs when the purchase is a built route.
 * Built routes price their own inputs, so one stale or troll bid on the piece being replaced must not
 * drag a row far below zero and to the top of every ranking; the same cut `capEnhancementCredit`
 * makes for the market route. Quoted buys keep the uncapped credit: a swap whose resale beats its
 * purchase hands gold back, as documented there.
 * @param {number} credit - Resale credit
 * @param {number} spend - What the purchase costs
 * @param {boolean} built - Whether the purchase is a refine or a mirror build
 * @returns {number} Credit to apply
 */
function cappedResale(credit, spend, built) {
    return built && credit > spend ? Math.max(0, spend) : credit;
}

/**
 * An enhancement row priced as a market trade: buy the target level, sell the level worn.
 *
 * Taken when both sides resolve the way the profit pricing mode reads them, as a tier row's rung does: the
 * target's buy through `priceAtLevel` (the mode's buy side, a custom price first, a missing side cross-filled)
 * and the worn level's sale on the mode's sell side (a custom sell price first). A raw ask/bid check would refuse
 * a trade the mode can make (a worn level with only an ask, in a mode that sells at the ask) and ignore custom
 * prices. Otherwise the row is an enhance at the bench. A worn +0 priced only from its crafting cost is not a
 * sale, so it does not open the trade either.
 *
 * The trade-in is net of the sale tax once (`saleProceeds`, at the analysed character's rate under
 * `withSaleTaxOf`), held to the buy by {@link capEnhancementCredit}.
 *
 * @param {Object} candidate - An `enhancement` row
 * @returns {{buy: number, proceeds: number, grossSell: number, credit: number, capped: boolean}|null} Null when
 *   either side does not resolve
 */
function enhancementMarketTrade(candidate) {
    const bought = priceAtLevel(candidate.currentHrid, candidate.upgradeLevel);
    // A cape's assumed value is what it is worth owned, not an offer to sell it: no trade to open
    if (bought.assumed || bought.partial) return null;
    // Only a bid at the target, in a mode that buys at the ask: there is no copy to buy
    if (bought.bidOnly) return null;
    const buy = bought.price;
    if (!(buy > 0)) return null;
    // The profit context, as `priceAtLevel` reads the buy: with no context the resolver reads the ask whatever the
    // mode, which would sell the worn level at its ask even when the mode sells into the bid
    const sold = resolveItemPrice(candidate.currentHrid, {
        context: 'profit',
        side: 'sell',
        enhancementLevel: candidate.currentLevel || 0,
    });
    if (!(sold?.price > 0) || sold.production) return null;
    const { noBuyers } = resolveSale(candidate.currentHrid, candidate.currentLevel || 0);
    const proceeds = noBuyers ? 0 : saleProceeds(sold);
    const { credit, capped } = capEnhancementCredit(buy, proceeds);
    return { buy, proceeds, grossSell: noBuyers ? 0 : sold.price, credit, capped, ...(noBuyers ? { noBuyers } : {}) };
}

/**
 * Which way an `enhancement` row is priced: the market trade or enhancing at the bench, whichever is cheaper.
 *
 * The trade is only a candidate when the pricing mode prices both sides; the enhance quote only when it can
 * be quoted at all (no recipe, an unpriced material or nothing priceable gives null). With both, the trade wins
 * a tie, as it is the plainer route to act on. Every reader of an enhancement row's cost goes through this, so
 * the number and the breakdown that names its route cannot disagree.
 *
 * @param {Object} candidate - An `enhancement` row
 * @param {Object} gameData - Game data payload
 * @returns {{trade: Object|null, directCost: number|null}} `trade` is set when the row is a market trade;
 *   otherwise the row is an enhance, costing `directCost` (null when unquotable)
 */
function chooseEnhancementRoute(candidate, gameData) {
    const trade = enhancementMarketTrade(candidate);
    const directCost = calculateDirectEnhancementCost(
        candidate.currentHrid,
        candidate.currentLevel,
        candidate.upgradeLevel,
        gameData
    );
    if (trade && directCost != null && directCost < trade.buy - trade.credit) {
        return { trade: null, directCost };
    }
    return { trade, directCost };
}

/**
 * The trade-in credit for the level an enhancement row leaves, capped at what
 * the level it buys costs.
 *
 * Selling into the bid is right in an ordinary market, and the row is priced
 * that way. But the same item at a *lower* level fetching more than the higher
 * level asks is not a market, it is a stale, troll or one-off order: a +10
 * Philosopher's Necklace bid at 312B against a +12 asked at 108M (test server,
 * 2026-09-26) ranked "+10 → +12" as handing back 311.9B, showed it free on
 * every ladder and put it at the top of the budget planner. Capping the credit
 * at the purchase leaves such a row at zero net cost — the most the trade can
 * honestly be said to be worth — and keeps the bid for the breakdown to name.
 *
 * Both sides are read on the pricing mode's own sides (see `enhancementMarketTrade`), so the cap holds the
 * trade-in to the target as that mode buys it: ask against bid when conservative, ask against ask in hybrid,
 * bid against ask when optimistic, bid against bid in patient buy.
 *
 * @param {number} buy - What the target level costs to buy
 * @param {number} proceeds - What the current level sells for, after tax
 * @returns {{credit: number, capped: boolean}} Credit to apply, and whether the proceeds were cut down to it
 */
function capEnhancementCredit(buy, proceeds) {
    return proceeds > buy ? { credit: buy, capped: true } : { credit: proceeds, capped: false };
}

/**
 * The gear a candidate is allowed to sell, and what it fetches.
 *
 * `removedItems` is the authority when a candidate carries one — it is how a
 * multi-slot swap says it empties two slots, and how a swap that *keeps* what it
 * replaces says so, by carrying an empty list alongside `keptItems`. Only when
 * there is no list at all does the primary item stand in for it, which is the
 * ordinary one-for-one trade.
 *
 * Shared by the cross-slot and tier branches so the two cannot drift: they used
 * to answer the keep-the-old-piece question differently, and a candidate whose
 * price depends on which branch costed it is a candidate nobody can check.
 *
 * @param {Object} candidate - Upgrade candidate
 * @param {Array<{hrid: string, level: number}>} [consumed] - Worn pieces the purchase is made from (a refine)
 * @returns {number} Total after-tax resale credit, 0 when nothing is being sold
 */
function resaleCredit(candidate, consumed = []) {
    const removed =
        candidate.removedItems ||
        (candidate.currentHrid ? [{ hrid: candidate.currentHrid, enhancementLevel: candidate.currentLevel }] : []);

    let credit = 0;
    for (const item of removed) {
        if (!item?.hrid) continue;
        // Refined into the target, or spent in a mirror, so that share is not left to sell
        const sold = 1 - consumedShare(consumed, item.hrid, item.enhancementLevel || 0);
        if (sold <= 0) continue;
        // Floored per piece before the share: a sale is paid per unit
        credit += sold * sellValue(item.hrid, item.enhancementLevel || 0);
    }
    return credit;
}

/** Resale credit above this multiple of a route's spend is read as an outlier bid, not a windfall */
const OUTLIER_CREDIT_RATIO = 2;

/**
 * The share of a piece a route spends, 1 for a piece wholly refined or mirrored away.
 * A mirror step the chain may skip (Blessed Tea) spends its lower input only some of the time.
 * @param {Array<{hrid: string, level: number, share?: number}>} consumed - Pieces a route spends
 * @param {string} hrid - Item HRID
 * @param {number} level - Enhancement level
 * @returns {number} Share spent, 0 to 1
 */
function consumedShare(consumed, hrid, level) {
    let share = 0;
    for (const piece of consumed || []) {
        if (piece.hrid === hrid && piece.level === level) share += piece.share ?? 1;
    }
    return Math.min(1, share);
}

/**
 * Where a priced figure came from.
 *
 * Three different things end up in the same Cost column, and they are not the
 * same kind of number. A market delta is what the order book says today; a
 * simulated enhance path is an expectation over a random process nobody has
 * run yet; a production cost is what the materials would come to if you made
 * the thing yourself. Ranking them against each other is still the right thing
 * to do — they are all gold — but a reader who cannot tell which is which
 * cannot tell how much to trust a row, so every priced row carries its basis.
 */
export const COST_SOURCES = {
    market: { label: 'mkt', title: 'Market listings on both sides — what the order book says today.' },
    owned: { label: 'owned', title: 'Copies you already own: nothing is bought, built or enhanced.' },
    sim: {
        label: 'sim',
        title:
            'No usable pair of listings at these enhancement levels, so the price uses a simulated ' +
            'enhancement path. New gear also includes its base item price; this is an estimate, not a quote.',
    },
    enhance: {
        label: 'enh',
        title:
            'Cannot be bought at any level, so this is the expected cost of enhancing a copy you hold ' +
            'up to the target — an estimate over a random process, not a quote.',
    },
    refine: {
        label: 'refine',
        title:
            'Refine a copy you hold into the ★ version: the refinement materials at their buy price, plus ' +
            'enhancing only from the held level to the target. Enhancement levels transfer.',
    },
    mirror: {
        label: 'mirror',
        title:
            "Built with a Philosopher's Mirror from a copy one level below and a copy two below, each priced " +
            'at its own cheapest route, which can be mirrored too, so a build can spend several mirrors. An ' +
            'estimate, not a quote.',
    },
    craft: {
        label: 'craft',
        title: 'No market listing, so the price is what the materials to make it come to.',
    },
    books: { label: 'books', title: 'Ability books at their market price.' },
    guild: {
        label: 'guild',
        title:
            'Guild credits at the gold value of the cheapest items that make them, plus the guild tokens ' +
            'through the guild shop exchange rate.',
    },
    ongoing: {
        label: 'per-hr',
        title: 'No purchase price — this is an ongoing per-hour spend, already netted out of Profit/hr.',
    },
};

/** Cost bases in descending order of how much a reader should trust them */
const COST_SOURCE_RANK = [
    'owned',
    'market',
    'books',
    'guild',
    'craft',
    'refine',
    'mirror',
    'sim',
    'enhance',
    'ongoing',
];

/**
 * The weakest basis among several, since a total is only as solid as its
 * shakiest part.
 * @param {Array<string|null>} sources - Per-item bases
 * @returns {string|null} The least trustworthy one present
 */
function weakestCostSource(sources) {
    let worst = null;
    for (const source of sources) {
        if (!source) continue;
        if (worst === null || COST_SOURCE_RANK.indexOf(source) > COST_SOURCE_RANK.indexOf(worst)) worst = source;
    }
    return worst;
}

/**
 * The lowest level of base item the advisor will consider refining into its ★
 * version. This is a judgment, not a game rule: the game lets any level be
 * refined (the recipe data carries no minimum), but refining a base below +5 is
 * not worth planning around, so a held copy below it falls back to the ordinary
 * price instead of a refine route.
 */
export const MIN_REFINE_BASE_LEVEL = 5;

/**
 * Price a ★ target by refining a copy of its base that the character holds.
 *
 * Refining keeps every enhancement level ("All enhancement levels transferred"),
 * so a base at or above the target costs only the refinement materials, and a
 * lower base costs those plus enhancing the ★ item from the base's level to the
 * target. Every held base copy at or above {@link MIN_REFINE_BASE_LEVEL} is a
 * candidate and the cheapest wins. The ordinary route (read by the ★ hrid) never
 * sees these copies, which is why a held base used to be priced as "no spare
 * copy, fresh base".
 *
 * @param {string} itemHrid - Refined (★) item HRID
 * @param {number} targetLevel - Level the row asks for
 * @param {Object} gameData - Game data payload
 * @param {Object} [options]
 * @param {boolean} [options.isSelf=true] - Whether the live character's copies apply
 * @param {Object} [options.candidate] - The row being priced. The worn base is a candidate to refine only
 *   when the row replaces it (`currentHrid` is the base): that swap is exactly consuming the worn piece
 * @returns {{price: number, source: string, enhanceSource: Object|undefined, ladder: Object,
 *   consumed: Object|undefined}|null}
 *   The refine price, or null when no held base can be refined
 */
function resolveRefineRoute(itemHrid, targetLevel, gameData, { isSelf = true, candidate = null } = {}) {
    if (!isSelf || !itemHrid?.endsWith('_refined')) return null;
    const baseHrid = findRefinementAction(itemHrid)?.upgradeItemHrid;
    if (!baseHrid) return null;

    const target = Math.max(0, Math.floor(Number(targetLevel) || 0));
    // A worn copy is a base to refine only when this very row takes it off: a swap that replaces the
    // piece is exactly consuming it, and a row about some other slot must leave it on
    const usable = markTakenCopies(copiesForPricing(baseHrid, { isSelf }), baseHrid, candidate).filter(
        (copy) => !copy.equipped || copy.taken
    );
    const copies = usable.filter((copy) => copy.level >= MIN_REFINE_BASE_LEVEL);

    const materials = computeRefinementCraftCost(itemHrid, { includeBase: false });
    if (!materials) return null;

    let best = null;
    for (const copy of copies) {
        const enhance =
            target > copy.level ? calculateDirectEnhancementCost(itemHrid, copy.level, target, gameData) : 0;
        if (enhance == null) continue;
        // A bag copy another loadout wears is refined out of that loadout: it costs its resale
        const price = materials.cost + Math.max(0, enhance) + (copy.claimed ? keepValue(baseHrid, copy.level) : 0);
        // Compared after resale: a worn base that is refined is not sold, so it costs what it would have
        // fetched on top. That also settles a tie in favor of a spare of the same level.
        const net = price + (copy.taken ? sellValue(baseHrid, copy.level) : 0);
        if (!best || net < best.net) best = { price, net, copy, enhance: Math.max(0, enhance) };
    }

    const mirror = resolveMirrorBase(baseHrid, target, gameData, {
        minLevel: MIN_REFINE_BASE_LEVEL,
        held: mirrorHeldInputs(baseHrid, { isSelf, candidate }),
    });
    if (mirror && (!best || materials.cost + mirror.baseCost + mirror.forfeited < best.net)) {
        return {
            // A worn base that went into the mirror is not also sold
            ...(mirror.consumed.length ? { consumed: mirror.consumed } : {}),
            price: materials.cost + mirror.baseCost + mirror.claimedForfeit,
            source: 'refine',
            enhanceSource: describeEnhancementSource(enhancementSweepParams(baseHrid)),
            ladder: {
                fromLevel: target - 1,
                toLevel: target,
                fresh: false,
                alreadyHeld: false,
                fromEquipped: false,
                isSelf: true,
                baseCost: 0,
                refine: {
                    baseHrid,
                    materialCost: materials.cost,
                    enhanceCost: 0,
                    lines: materials.lines,
                    materials: materials.items,
                    mirror: {
                        baseCost: mirror.baseCost,
                        mirrorPrice: mirror.mirrorPrice,
                        heldLevels: mirror.heldLevels,
                        // The levels of `heldLevels` that are worn pieces this row takes off
                        heldWornLevels: mirror.consumed.map((piece) => piece.level),
                        mirrorCount: mirror.mirrorCount,
                        ...(mirror.claimedForfeit > 0 ? { claimedForfeit: mirror.claimedForfeit } : {}),
                        // The base copies the route buys outright, for the row's Market bill
                        boughtCopies: mirror.boughtCopies,
                    },
                },
            },
        };
    }
    if (!best) return null;

    const toLevel = Math.max(target, best.copy.level);
    return {
        // A worn piece turned into the star item is not also sold, so its resale credit must not be taken
        ...(best.copy.taken ? { consumed: [{ hrid: baseHrid, level: best.copy.level }] } : {}),
        price: best.price,
        source: 'refine',
        enhanceSource: best.enhance > 0 ? describeEnhancementSource(enhancementSweepParams(itemHrid)) : undefined,
        ladder: {
            fromLevel: best.copy.level,
            toLevel,
            fresh: false,
            alreadyHeld: false,
            fromEquipped: best.copy.equipped,
            isSelf: true,
            baseCost: 0,
            // Inside the price already; named so the materials and the total can be told apart
            ...(best.copy.claimed ? { claimed: true, claimedForfeit: keepValue(baseHrid, best.copy.level) } : {}),
            refine: {
                baseHrid,
                materialCost: materials.cost,
                enhanceCost: best.enhance,
                lines: materials.lines,
                materials: materials.items,
            },
        },
    };
}

/**
 * A shared-rule input price the advisor can quote: null for a partial crafting bill (a recipe input
 * nothing could price was counted as 0), so a candidate never looks cheaper by the missing ingredients.
 * @param {{price: number|null, partial?: boolean}} priced - From the shared input-pricing rule
 * @returns {number|null}
 */
function completePrice(priced) {
    return priced && !priced.partial && priced.price > 0 ? priced.price : null;
}

/**
 * {@link completePrice} for something the row would BUY. An untradable cape cannot be bought at any
 * price, so the untradable-cape setting's assumed value (what a cape is worth owned, `assumed` on the
 * priced result) must never turn into a purchase price here.
 * @param {{price: number|null, partial?: boolean, assumed?: boolean}} priced - From the shared input-pricing rule
 * @returns {number|null}
 */
function completeBuyPrice(priced) {
    return priced?.assumed ? null : completePrice(priced);
}

/**
 * What the base item costs to hold at a level when a Philosopher's Mirror may build it: a +L made from
 * a +(L-1) and a +(L-2) copy of the base item (game client `getPhilosophersMirrorCost`; a refined
 * item's copy is its unrefined `baseItemHrids[0]`), each copy the cheapest way to hold its level.
 * Only a route the mirror makes cheaper than the ordinary one is returned: the ordinary base price
 * is not a mirror route and the caller already has it. The arithmetic is {@link cheapestWithMirror},
 * the same the enhancement panel's mirror column uses.
 *
 * Not offered on the test server with the Tester shop priced in, which already prices its own
 * mirroring (see `tester-shop.js`).
 *
 * @param {string} baseHrid - The unrefined base item
 * @param {number} level - Level of base wanted
 * @param {Object} gameData - Game data payload
 * @param {Object} [options]
 * @param {number} [options.minLevel] - Lowest level worth offering (the refine route only considers a +5 or better base)
 * @param {boolean} [options.compareOnly] - Return a priced comparison even when the ordinary route is cheaper
 * @param {Function|null} [options.directPrice] - Explicit fresh-input quote service for the read-only experiment
 * @returns {{baseCost: number, mirrorPrice: number}|null} Null when no mirror route beats the ordinary one
 */
function resolveMirrorBase(
    baseHrid,
    level,
    gameData,
    { minLevel = MIRROR_FIRST_LEVEL, held = [], compareOnly = false, directPrice = null } = {}
) {
    if (level < Math.max(MIRROR_FIRST_LEVEL, minLevel) || testerShopEnabled()) return null;
    const mirrorPrice = completePrice(priceMirror());
    if (!(mirrorPrice > 0)) return null;

    // Each input is priced as a fresh acquisition unless a held copy of exactly that level is offered
    // below: pricing the inputs (and the result) from one held copy would count it several times, up to
    // a mirror that costs nothing but the mirror itself
    const ordinary = [];
    const ordinarySource = [];
    for (let k = 0; k <= level; k++) {
        const direct = directPrice
            ? directPrice(k)
            : resolveUpgradeBuyPriceDirect(baseHrid, k, gameData, { isSelf: false });
        ordinary[k] = direct.price;
        ordinarySource[k] = direct.source;
    }
    // The mirror's own success can be +2 under Blessed Tea, which skips the next step of the chain
    const blessed = blessedMirrorChance(enhancementSweepParams(baseHrid));
    const { best, mirrorTotals, landing, mirrorCounts, mirrorTotalCounts } = cheapestWithMirror(
        ordinary,
        mirrorPrice,
        blessed
    );
    const viaOrdinary = Number.isFinite(ordinary[level]) ? ordinary[level] : Infinity;

    // The two inputs of the final step are the +(L-1) and the +(L-2) copy. A held copy of exactly that
    // level can supply one, and a copy has one level, so no copy serves both inputs, and none is the
    // result (a copy at the result's level is the row's own held answer, priced elsewhere). A worn copy
    // costs the resale it gives up. Inputs deeper in a built chain stay fresh.
    // On a tie in resale the row's own taken piece goes first, then a claimed copy
    const heldAt = (k) =>
        held
            .filter((copy) => copy.level === k)
            .sort((a, b) => a.forfeit - b.forfeit || Number(Boolean(b.taken)) - Number(Boolean(a.taken)))[0] || null;
    const upper = heldAt(level - 1);
    const lower = heldAt(level - 2);
    // A piece the row itself takes off (`taken`, a worn copy being upgraded) that fits an input level is
    // used there, never built fresh and sold: it is that input or it is sold, and the route only
    // pays for the input once. Free spares already win on cost, and a claimed copy (another loadout's)
    // keeps the strict-cost rule, so only a taken piece is required.
    const mustUpper = Boolean(upper?.taken);
    const mustLower = Boolean(lower?.taken);
    const fresh = {
        pay: mirrorTotals[level],
        forfeit: 0,
        used: [],
        mirrors: mirrorTotalCounts[level],
        buyUpper: true,
        buyLower: true,
        stepOdds: landing[level - 1],
    };
    // Two answers: the cheapest plan that spends the taken piece (required when one fits), and the
    // cheapest that leaves it to be sold (the fresh build, or one using spares). The second stands
    // whenever the first loses to buying the target outright, since the piece is sold either way then.
    let forced = null;
    let kept = fresh;
    const cheaper = (a, b) => !b || a.pay + a.forfeit < b.pay + b.forfeit;
    for (const [useUpper, useLower] of [
        [true, false],
        [false, true],
        [true, true],
    ]) {
        if ((useUpper && !upper) || (useLower && !lower)) continue;
        const usesTaken = (useUpper && upper.taken) || (useLower && lower.taken);
        const required = (!mustUpper || useUpper) && (!mustLower || useLower);
        if (usesTaken && !required) continue;
        // A step the chain may skip (Blessed Tea) is only run, and its inputs only spent, some of the time
        const stepOdds = useUpper ? 1 : landing[level - 1];
        const lowerPay = useLower ? 0 : best[level - 2];
        const pay = (useUpper ? 0 : best[level - 1]) + (stepOdds > 0 ? stepOdds * (lowerPay + mirrorPrice) : 0);
        const forfeit = (useUpper ? upper.forfeit : 0) + (useLower ? stepOdds * lower.forfeit : 0);
        if (!Number.isFinite(pay)) continue;
        // Built copies spend mirrors of their own; a held copy spends none
        const mirrors =
            (useUpper ? 0 : mirrorCounts[level - 1]) +
            (stepOdds > 0 ? stepOdds * ((useLower ? 0 : mirrorCounts[level - 2]) + 1) : 0);
        const option = {
            pay,
            forfeit,
            mirrors,
            buyUpper: !useUpper,
            buyLower: !useLower,
            stepOdds,
            // The lower input is only spent when the step is run; the upper one always is
            used: [
                useUpper ? { copy: upper, share: 1 } : null,
                useLower ? { copy: lower, share: stepOdds } : null,
            ].filter(Boolean),
        };
        if (usesTaken) {
            if (cheaper(option, forced)) forced = option;
        } else if (cheaper(option, Number.isFinite(kept.pay) ? kept : null)) {
            kept = option;
        }
    }
    const beatsOrdinary = (p) => Number.isFinite(p.pay) && (compareOnly || p.pay + p.forfeit < viaOrdinary);
    // The taken piece is used when a plan can spend it and that plan still beats the outright purchase;
    // otherwise it is sold, and the cheapest plan that keeps it out (spares allowed) competes instead
    const plan = forced && beatsOrdinary(forced) ? forced : kept;
    if (!beatsOrdinary(plan)) return null;

    // The base copies the route buys, for the Market bill. A level the mirror builds is built from its
    // two inputs in turn, so the leaves are what is bought: a listed level at its own level, and a level
    // priced as base plus an enhance as the +0 base (the enhance is the player's own work). A +0 with no
    // listing is priced from its recipe, so what is bought is the recipe's inputs. An item no market lists
    // (a cape) has nothing to buy.
    const bought = new Map();
    if (!isSelfEnhancedItem(baseHrid, gameData?.itemDetailMap)) {
        const buy = (itemHrid, enhancementLevel, count) => {
            const key = `${itemHrid}@${enhancementLevel}`;
            const line = bought.get(key) || { itemHrid, enhancementLevel, count: 0 };
            line.count += count;
            bought.set(key, line);
        };
        // The +0 base has no listing to buy: crafting it buys the recipe's inputs (and the item it upgrades)
        // Copies are totalled first: a craft makes `output.count` at once and consumes whole inputs, so the
        // bill is whole crafts times the inputs, not a fractional craft rounded at the end
        let craftedCopies = 0;
        const craft = (count) => {
            craftedCopies += count;
        };
        const billCrafts = () => {
            if (!(craftedCopies > 0)) return;
            const actionDetailMap = gameData?.actionDetailMap || dataManager.getInitClientData?.()?.actionDetailMap;
            const recipe = actionDetailMap
                ? findProducingAction(baseHrid, { primaryOnly: true, actionDetailMap })
                : null;
            if (!recipe) return;
            const crafts = Math.max(1, Math.ceil(craftedCopies / (recipe.output?.count || 1) - 1e-9));
            for (const input of recipe.action.inputItems || []) {
                if (input?.itemHrid && input.itemHrid !== '/items/coin') buy(input.itemHrid, 0, crafts * input.count);
            }
            if (recipe.action.upgradeItemHrid) buy(recipe.action.upgradeItemHrid, 0, crafts);
        };
        const want = (k, count) => {
            if (!(count > 0) || k < 0) return;
            const direct = Number.isFinite(ordinary[k]) ? ordinary[k] : Infinity;
            if (k >= MIRROR_FIRST_LEVEL && best[k] < direct) {
                want(k - 1, count);
                want(k - 2, count * landing[k - 1]);
                return;
            }
            const source = ordinarySource[k];
            if (source === 'market') {
                buy(baseHrid, k, count);
            } else if (source === 'craft' || (source === 'sim' && !(getItemPrices(baseHrid, 0)?.ask > 0))) {
                // No +0 listing: its price is the recipe's, so the recipe's inputs are what is bought
                craft(count);
            } else {
                buy(baseHrid, 0, count);
            }
        };
        if (plan.buyUpper) want(level - 1, 1);
        if (plan.buyLower) want(level - 2, plan.stepOdds);
        billCrafts();
    }
    return {
        baseCost: plan.pay,
        // Whole copies, rounded up (a Blessed Tea chain buys a fraction of a step's inputs on average)
        boughtCopies: [...bought.values()]
            .map((line) => ({ ...line, count: Math.max(1, Math.ceil(line.count - 1e-9)) }))
            .sort((a, b) => b.enhancementLevel - a.enhancementLevel),
        forfeited: plan.forfeit,
        // The resale of bag copies another loadout wears. Unlike a worn piece the row takes off, no credit
        // is withheld for them, so the route's price carries it
        claimedForfeit: plan.used.reduce((sum, use) => sum + (use.copy.claimed ? use.share * use.copy.forfeit : 0), 0),
        // `share` is how much of the worn piece the build is expected to spend; the rest is still sold
        consumed: plan.used.filter((use) => use.copy.piece).map((use) => ({ ...use.copy.piece, share: use.share })),
        heldLevels: plan.used.map((use) => use.copy.level),
        mirrorPrice,
        // Every mirror the route spends, the built copies' included (expected, under Blessed Tea)
        mirrorCount: plan.mirrors,
    };
}

/**
 * The held copies that may serve as a mirror's inputs: every spare, and a worn copy only when the row
 * takes that very piece off (the rule the refine route uses for a worn base). A worn copy carries its
 * resale as what using it forfeits, and the piece so the caller can leave it out of the credit.
 * @param {string} itemHrid - The item being mirrored
 * @param {Object} [options]
 * @param {boolean} [options.isSelf=true] - False for a player other than the live character
 * @param {Object|null} [options.candidate] - The row being priced
 * @returns {Array<{level: number, forfeit: number, piece: {hrid: string, level: number}|null}>} Offered
 *   copies; `piece` is set for a worn one
 */
function mirrorHeldInputs(itemHrid, { isSelf = true, candidate = null } = {}) {
    if (!itemHrid) return [];
    return markTakenCopies(copiesForPricing(itemHrid, { isSelf, candidate }), itemHrid, candidate)
        .filter((copy) => !copy.equipped || copy.taken)
        .map((copy) => ({
            level: copy.level,
            forfeit: copy.claimed ? keepValue(itemHrid, copy.level) : copy.taken ? sellValue(itemHrid, copy.level) : 0,
            piece: copy.taken ? { hrid: itemHrid, level: copy.level } : null,
            claimed: copy.claimed,
            taken: copy.taken,
        }));
}

/**
 * Held copies with the ones a row takes off marked `taken`.
 *
 * Each piece the row removes is one physical copy: the worn copy at its level when there is one,
 * otherwise a copy at its level in the bag. The bag case is a loadout that is not the one equipped
 * right now (the Lab Sim's other fights): its pieces sit in the inventory, and they are still the
 * pieces the row sells. A taken copy that a route consumes forfeits its resale, so it is never both
 * spent as a free spare and credited as sold. Copies nobody takes off keep their place.
 *
 * @param {Array<Object>} copies - From `copiesForPricing`
 * @param {string} itemHrid - The item the copies are of
 * @param {Object|null} candidate - The row being priced
 * @returns {Array<Object>} The copies, each with `taken`
 */
function markTakenCopies(copies, itemHrid, candidate) {
    const marked = copies.map((copy) => ({ ...copy, taken: false, claimed: false }));
    const replaced = candidate ? removedPieces(candidate).filter((piece) => piece.hrid === itemHrid) : [];
    for (const piece of replaced) {
        const free = (copy) => !copy.taken && copy.level === piece.level;
        const match = marked.find((copy) => free(copy) && copy.equipped) || marked.find(free);
        if (match) match.taken = true;
    }
    markClaimedCopies(marked, itemHrid, candidate?.[LOADOUT_CLAIMS]);
    return marked;
}

/**
 * How many real copies of an item at one level a row may use, for the budget plan's copy ledger. A stack's second
 * entry stands for the rest of it (`weight`), so a worn +7 and a spare +7 count as two. A copy the row itself
 * takes off (`taken`) is sold or spent by it, so it is no spare for another row and is not counted.
 * @param {Array<Object>} copies - From {@link markTakenCopies}
 * @param {number} level - Enhancement level
 * @param {boolean} withWorn - Whether worn copies count (a forced gear row may wear any owned copy; a swap only a spare)
 * @returns {number} Copies at that level
 */
function copiesAtLevel(copies, level, withWorn) {
    return (copies || []).reduce(
        (sum, copy) =>
            sum + (copy.level === level && !copy.taken && (withWorn || !copy.equipped) ? copy.weight || 1 : 0),
        0
    );
}

/**
 * Mark the bag copies that another loadout wears (`claimed`).
 *
 * A loadout that is not equipped keeps its pieces in the bag, so they look like free spares. The Lab's
 * all-fights analysis knows every loadout it simulates ({@link buildOtherLoadoutClaims}); a copy of an
 * item at a level that a loadout wears is one of its claimed copies, and using it as an input takes
 * that piece out of the loadout, so it costs its resale like a worn piece a row takes off. Worn copies
 * and copies a row takes off already satisfy a claim themselves, so only the surplus is left free.
 *
 * @param {Array<Object>} marked - Copies with `taken`, mutated in place
 * @param {string} itemHrid - The item the copies are of
 * @param {Map<string, number>|undefined} claims - The row's claims, from {@link withLoadoutClaims}
 */
function markClaimedCopies(marked, itemHrid, claims) {
    if (!claims) return;
    const levels = new Set(marked.map((copy) => copy.level));
    for (const level of levels) {
        const claimed = claims.get(claimKey(itemHrid, level)) || 0;
        if (claimed <= 0) continue;
        const satisfied = marked.filter((copy) => copy.level === level && (copy.equipped || copy.taken)).length;
        let remaining = claimed - satisfied;
        // `copies` holds at most two entries per stack, the second standing for the rest of it (`weight`),
        // so claims are spent against real stock: light entries first, and an entry is claimed only when
        // every copy it stands for is, leaving the surplus of a bigger stack free
        const spares = marked
            .filter((copy) => copy.level === level && !copy.equipped && !copy.taken)
            .sort((a, b) => (a.weight || 1) - (b.weight || 1));
        for (const copy of spares) {
            const weight = copy.weight || 1;
            if (remaining < weight) break;
            copy.claimed = true;
            remaining -= weight;
        }
    }
}

/** Property a Lab candidate carries its analysis's claims on; not enumerable, so it never leaks into results */
const LOADOUT_CLAIMS = 'loadoutClaims';

/**
 * @param {string} hrid - Item HRID
 * @param {number} level - Enhancement level
 * @returns {string} Key into the claims map
 */
function claimKey(hrid, level) {
    return `${hrid}@${Math.max(0, Math.floor(Number(level) || 0))}`;
}

/**
 * What the loadouts of a Lab analysis wear, so a copy of one that sits in the bag is not priced as a
 * free spare. One entry per distinct loadout (fights that share a loadout share its pieces). Pure: the
 * analysis builds it once and hands it to each row it prices with {@link withLoadoutClaims}; nothing is
 * kept between analyses, and the single-fight Combat Sim has no other loadouts and never builds one.
 *
 * @param {Array<{dto: Object, loadoutName: string, loadoutId?: number}>|null} [fights] - The loadouts to claim
 * @returns {Map<string, number>|null} Worn copies by item and level, or null when there are none
 */
export function buildOtherLoadoutClaims(fights = null) {
    if (!Array.isArray(fights) || fights.length === 0) return null;
    const claims = new Map();
    const seen = new Set();
    for (const fight of fights) {
        // Distinct saved loadouts can share a name, so the id is the identity when the fight has one
        const id = fight?.loadoutId;
        const identity = id != null ? `id:${id}` : fight?.loadoutName != null ? `name:${fight.loadoutName}` : null;
        if (identity != null) {
            if (seen.has(identity)) continue;
            seen.add(identity);
        }
        // Loadouts are alternatives — only one is worn at a time — so one physical copy serves every
        // loadout that wears it: a claim is the most copies any one loadout needs, not the sum
        const own = new Map();
        for (const equip of Object.values(fight?.dto?.equipment || {})) {
            if (!equip?.hrid) continue;
            const key = claimKey(equip.hrid, equip.enhancementLevel);
            own.set(key, (own.get(key) || 0) + 1);
        }
        for (const [key, count] of own) claims.set(key, Math.max(claims.get(key) || 0, count));
    }
    return claims.size ? claims : null;
}

/**
 * A copy of a candidate that carries an analysis's loadout claims, which the pricing functions read off
 * the candidate they are already given. The claims ride a non-enumerable property, so spreading the
 * candidate (a stored result, a re-sorted row) leaves them behind rather than pricing later rows with a
 * finished analysis's loadouts.
 *
 * @param {Object} candidate - Upgrade candidate
 * @param {Map<string, number>|null} claims - From {@link buildOtherLoadoutClaims}
 * @returns {Object} The candidate itself when there are no claims, otherwise a copy that carries them
 */
export function withLoadoutClaims(candidate, claims) {
    if (!claims) return candidate;
    return Object.defineProperty({ ...candidate }, LOADOUT_CLAIMS, { value: claims, enumerable: false });
}

/**
 * What selling a piece at a quoted price puts in hand: the price net of the 4% market sell tax, floored to
 * whole coins the way the game pays a per-unit sale. Every resale credit and every forfeited sale in the
 * advisor goes through here, so a swap is never credited the gross bid it cannot collect, and a route that
 * gives a sale up is charged what that sale would really have paid. An Iron Cow character pays no market
 * tax (`outputTaxRate`), and its untaxed vendor/coinify values are kept as they are.
 * @param {number|null|undefined} gross - Quoted sale price
 * @returns {number} After-tax proceeds, 0 when there is no price
 */
function afterSaleTax(gross) {
    if (!(gross > 0)) return 0;
    const rate = pricingSaleTaxRate ?? outputTaxRate();
    return rate > 0 ? Math.floor(gross * (1 - rate)) : gross;
}

/**
 * The sell tax rate of the character a row is priced for, while that row is being priced; null prices for the
 * live character (`outputTaxRate`). Set only around a synchronous cost read (`withSaleTaxOf`), so nothing else
 * can observe it.
 * @type {number|null}
 */
let pricingSaleTaxRate = null;

/**
 * The market sell tax the analysed character pays on a resale.
 *
 * The live character's own status (`outputTaxRate`, read when a row is priced) when the analysis is of them.
 * Anyone else, a party member or an imported profile, by the game mode their DTO carries (`gameMode`, from
 * their shared profile): an Iron Cow pays none, everyone else the market tax. A DTO that does not say is
 * charged the market tax, the common case, rather than inheriting the live character's status, which says
 * nothing about another player's.
 * @param {Object} playerDTO - The analysed player's DTO
 * @param {boolean} isSelf - Whether that player is the live character
 * @returns {number|null} The rate, or null for the live character
 */
export function saleTaxRateOf(playerDTO, isSelf) {
    if (isSelf) return null;
    const gameMode = playerDTO?.gameMode;
    return typeof gameMode === 'string' && gameMode.includes('ironcow') ? 0 : MARKET_TAX;
}

/**
 * Run a synchronous cost read at the sell tax of the character the candidate is priced for
 * (`candidate.saleTaxRate`, stamped by the analysis); the live character's when it carries none.
 * @param {Object} candidate - Upgrade candidate
 * @param {Function} read - The cost read
 * @returns {*} What `read` returns
 */
function withSaleTaxOf(candidate, read) {
    const outer = pricingSaleTaxRate;
    if (Number.isFinite(candidate?.saleTaxRate)) pricingSaleTaxRate = candidate.saleTaxRate;
    try {
        return read();
    } finally {
        pricingSaleTaxRate = outer;
    }
}

/**
 * What a piece is worth to its owner on the sell side: the sale-side figure, a +0 with no quote answering with
 * what it costs to craft. This is the value of keeping a piece, and what a loadout loses when a row takes its
 * copy; what selling it would actually bring is {@link resolveSale}.
 *
 * With no quote the resolver answers a +0 with what it costs to craft. For gear the market does not take (a
 * refined cape) that is no sale: nobody can pay it, so the piece is worth nothing as a trade-in, as it already
 * is at every other level. A custom price still stands, as the player's own answer.
 * @param {string} hrid - Item HRID
 * @param {number} level - Enhancement level
 * @returns {Object} As `resolveItemPrice`
 */
function resolveKeep(hrid, level) {
    const resolved = resolveItemPrice(hrid, { context: 'profit', side: 'sell', enhancementLevel: level });
    return resolved?.production && isSelfEnhancedItem(hrid) ? { ...resolved, price: null, missing: true } : resolved;
}

/**
 * The sell-side price of a piece, null when it cannot be sold.
 *
 * Tradable +0 gear nobody is bidding on brings nothing back, whatever figure stands in for the empty side of its
 * book: its craft cost, the official value, or (selling at the ask) somebody else's unfilled listing. A custom
 * price still stands, as the player's own answer. Enhanced levels are as `resolveKeep` reads them.
 * @param {string} hrid - Item HRID
 * @param {number} level - Enhancement level
 * @returns {Object} As `resolveItemPrice`, with `noBuyers` when there is no bid
 */
function resolveSale(hrid, level) {
    const resolved = resolveKeep(hrid, level);
    if (level > 0 || resolved?.custom || isSelfEnhancedItem(hrid)) return resolved;
    let noBuyers = Boolean(resolved?.production);
    if (!noBuyers) {
        const book = getItemPrices(hrid, 0);
        noBuyers = Boolean(book) && !(book.bid > 0 && !book.bidEstimated);
    }
    return noBuyers ? { ...resolved, price: null, missing: true, production: false, noBuyers: true } : resolved;
}

/**
 * The marks a credit line carries when its piece brings nothing back.
 * @param {string} hrid - Item HRID
 * @param {number} level - Enhancement level
 * @returns {{noSalePrice?: true, noBuyers?: true}} Empty when it can be sold
 */
function unsoldFlags(hrid, level) {
    if (hasSalePrice(hrid, level)) return {};
    return resolveSale(hrid, level).noBuyers ? { noSalePrice: true, noBuyers: true } : { noSalePrice: true };
}

/**
 * What using a copy another loadout wears costs: {@link resolveKeep}'s figure after tax. That loadout loses the
 * piece, so it is not free merely because nobody would buy it.
 * @param {string} hrid - Item HRID
 * @param {number} level - Enhancement level
 * @returns {number} Value, 0 when unpriced
 */
function keepValue(hrid, level) {
    return saleProceeds(resolveKeep(hrid, level));
}

/**
 * What a piece sells for after tax, for weighing a route that gives that sale up.
 *
 * On the profit pricing mode's sell side (the bid when conservative or patient buy, the ask in hybrid or
 * optimistic) and a custom sell price first. The context has to be named: without one the resolver reads the
 * ask in every mode.
 * @param {string} hrid - Item HRID
 * @param {number} level - Enhancement level
 * @returns {number} After-tax sale value, 0 when unpriced
 */
export function sellValue(hrid, level) {
    return saleProceeds(resolveSale(hrid, level));
}

/**
 * Whether a piece has any sale price at all, so a resale credit of 0 can be told from "nothing to sell
 * into". A credit entry that reads 0 because the profit sell side resolved to null is flagged
 * `noSalePrice`; the row is still charged the full buy, the conservative reading.
 * @param {string} hrid - Item HRID
 * @param {number} level - Enhancement level
 * @returns {boolean} True when a sell price exists (a quote, a custom price or, for gear the
 *   market takes, a production cost)
 */
export function hasSalePrice(hrid, level) {
    const resolved = resolveSale(hrid, level);
    return resolved?.price > 0 && !resolved.partial;
}

/**
 * What a resolved sell-side price pays when the piece is sold.
 *
 * A market quote is a sale and pays the tax. The production-cost fallback (`production: true`, an item with no
 * order book) is what making the piece would cost, not a sale anybody would pay, so taxing it would invent a
 * fee on a figure that is not a sale price; it is credited as it is. A custom price is taxed like a quote: a
 * policy question (is a user's price gross or what they expect to net?) left open on purpose.
 * @param {{price: number|null, production?: boolean}} resolved - From `resolveItemPrice`
 * @returns {number} Proceeds, 0 when unpriced
 */
function saleProceeds(resolved) {
    // A partial craft cost is a lower bound, not a sale price: no credit
    if (resolved?.partial) return 0;
    if (resolved?.production) return resolved.price > 0 ? resolved.price : 0;
    return afterSaleTax(resolved?.price);
}

/**
 * The pieces a candidate takes off, as hrid and level.
 * @param {Object} candidate - Upgrade candidate
 * @returns {Array<{hrid: string, level: number}>} Pieces removed; the single replaced piece when the
 *   candidate lists none
 */
function removedPieces(candidate) {
    const removed =
        candidate.removedItems ||
        (candidate.currentHrid ? [{ hrid: candidate.currentHrid, enhancementLevel: candidate.currentLevel }] : []);
    return removed
        .filter((item) => item?.hrid)
        .map((item) => ({ hrid: item.hrid, level: Math.max(0, Math.floor(Number(item.enhancementLevel) || 0)) }));
}

/**
 * The refine route that lost to buying, for the breakdown: what it would have spent, the resale of a worn base
 * it would give up, and how much dearer that is than the buy, compared the way the choice was made.
 * @param {Object} refine - From {@link resolveRefineRoute}
 * @param {number} forfeited - Resale of the worn base the refine would use up
 * @param {number} buyPrice - Price of the buy, before any resale credit
 * @returns {{price: number, forfeited: number, extra: number, fromLevel: number, toLevel: number,
 *   fromEquipped: boolean, materialCost: number, enhanceCost: number, lines: string[], mirror: boolean}}
 */
function refineQuoteOf(refine, forfeited, buyPrice) {
    const ladder = refine.ladder || {};
    const detail = ladder.refine || {};
    return {
        price: refine.price,
        forfeited,
        extra: refine.price + forfeited - buyPrice,
        fromLevel: ladder.fromLevel,
        toLevel: ladder.toLevel,
        fromEquipped: Boolean(ladder.fromEquipped),
        materialCost: detail.materialCost,
        enhanceCost: detail.enhanceCost || 0,
        lines: Array.isArray(detail.lines) ? detail.lines : [],
        mirror: Boolean(detail.mirror),
    };
}

/**
 * Resolve the buy price of an item at a given enhancement level: the cheaper, after resale, of refining
 * a base copy ({@link resolveRefineRoute}) and the ordinary route.
 * See {@link resolveUpgradeBuyPriceDirect} for the ordinary route's rules.
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Target enhancement level
 * @param {Object} gameData - Game data payload
 * @param {Object} [options]
 * @param {boolean} [options.isSelf=true] - Whether the row is the live character's
 * @param {Object} [options.candidate] - The row being priced, for which pieces it takes off
 * @returns {{price: number|null, source: string|null, enhanceSource: Object|undefined,
 *   ladder: Object|undefined, consumed: Array|undefined}} Buy price in gold, its basis, and what it was derived from
 */
function resolveUpgradeBuyPrice(itemHrid, enhancementLevel, gameData, options = {}) {
    const direct = resolveUpgradeBuyPriceDirect(itemHrid, enhancementLevel, gameData, options);
    const refine = resolveRefineRoute(itemHrid, enhancementLevel, gameData, options);
    let chosen = direct;
    if (refine) {
        // Judged after resale: refining a worn base gives up what that base would have sold for
        const forfeited = (refine.consumed || []).reduce(
            (sum, piece) => sum + (piece.share ?? 1) * sellValue(piece.hrid, piece.level),
            0
        );
        if (direct.price == null || refine.price + forfeited < direct.price) chosen = refine;
        // The refine that lost, so the row can show what refining would have cost beside what it buys
        // A ★ already held at the level costs nothing to buy, and there is no refine worth naming beside it
        else if (direct.price > 0) chosen = { ...direct, refineQuote: refineQuoteOf(refine, forfeited, direct.price) };
    }
    // A refined target already weighs the mirror inside its refine route (on the unrefined base)
    if (itemHrid?.endsWith('_refined')) return chosen;
    // Nothing to beat when the piece is already held at the level asked
    if (chosen.price === 0) return chosen;
    const level = Math.max(0, Math.floor(Number(enhancementLevel) || 0));
    const mirror = resolveMirrorBase(itemHrid, level, gameData, {
        minLevel: MIRROR_FIRST_LEVEL,
        held: mirrorHeldInputs(itemHrid, { isSelf: options.isSelf !== false, candidate: options.candidate || null }),
    });
    // A tier swap is judged on the final net, after the resale of what it takes off, because the final
    // path caps the credit of a built route at its spend and leaves any other route's uncapped: a dear
    // piece sold into a high bid can leave a quote or a sweep the cheaper way even when the build is
    // cheaper gross. Only an uncapped credit more than OUTLIER_CREDIT_RATIO times the spend is read as a
    // stale or troll bid rather than a windfall: such a route is compared as if capped, and a tie then
    // goes to the build, which really is capped. (A market quote keeps its credit whatever it is, as the
    // final path does.) A row with several bought pieces cannot split one credit among them and
    // compares the gross figures.
    const candidate = options.candidate;
    const judge = (route) => {
        if (!candidate || candidate.addedSlots) return { net: route.price + (route.forfeited || 0), outlier: false };
        const credit = resaleCredit(candidate, route.consumed);
        if (isBuiltRoute(route.source)) return { net: route.price - cappedResale(credit, route.price, true) };
        if (route.source !== 'market' && credit > OUTLIER_CREDIT_RATIO * route.price) {
            return { net: route.price - Math.max(0, route.price), outlier: true };
        }
        return { net: route.price - credit, outlier: false };
    };
    const viaMirror = mirror && {
        // A worn piece that went into the mirror is not also sold
        ...(mirror.consumed.length ? { consumed: mirror.consumed } : {}),
        price: mirror.baseCost + mirror.claimedForfeit,
        // What a worn piece forfeits; the bag copies' resale is already in the price
        forfeited: mirror.forfeited - mirror.claimedForfeit,
        source: 'mirror',
    };
    const mirrorWins = () => {
        if (chosen.price == null) return true;
        const built = judge(viaMirror).net;
        const other = judge(chosen);
        return other.outlier ? built <= other.net : built < other.net;
    };
    if (viaMirror && mirrorWins()) {
        const { forfeited: _forfeited, ...route } = viaMirror;
        return {
            ...route,
            enhanceSource: describeEnhancementSource(enhancementSweepParams(itemHrid)),
            ladder: {
                fromLevel: level - 1,
                toLevel: level,
                fresh: false,
                alreadyHeld: false,
                fromEquipped: false,
                isSelf: options.isSelf !== false,
                baseCost: 0,
                mirror: {
                    mirrorPrice: mirror.mirrorPrice,
                    heldLevels: mirror.heldLevels,
                    mirrorCount: mirror.mirrorCount,
                    ...(mirror.claimedForfeit > 0 ? { claimedForfeit: mirror.claimedForfeit } : {}),
                },
            },
        };
    }
    return chosen;
}

/**
 * Resolve the buy price of an item at a given enhancement level.
 * When no price exists at that level (common for refined gear, which rarely
 * has listings above +0), fall back to the base item price plus the expected
 * enhancement cost to reach the level. Returns a null price when nothing is
 * known at all so callers can surface "unknown" instead of a free upgrade.
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Target enhancement level
 * @param {Object} gameData - Game data payload
 * @param {Object} [options]
 * @param {boolean} [options.isSelf=true] - Whether the row is the live character's, so a
 *   self-enhanced item can be laddered from the copies they hold
 * @returns {{price: number|null, source: string|null, enhanceSource: Object|undefined,
 *   ladder: Object|undefined}} Buy price in gold, its basis, whose enhancing stats a sweep ran
 *   on, and for a self-enhanced item the copy it was laddered from
 */
function resolveUpgradeBuyPriceDirect(itemHrid, enhancementLevel, gameData, { isSelf = true, candidate = null } = {}) {
    // A swap to a copy already held at the level asked for just equips it:
    // nothing to buy or enhance. The spare-ladder rule is for enhancing above
    // every held copy, so it must not discard that copy as the "protected best"
    const heldRoute = () => {
        const held = heldSwapCopy(itemHrid, enhancementLevel, isSelf, candidate);
        if (!held) return null;
        return {
            // A spare another loadout wears is not free: using it takes the piece out of that loadout, so
            // it costs its resale, like the refine and mirror routes charge it
            price: held.claimed ? held.forfeit : 0,
            ...(held.taken ? { consumed: [{ hrid: itemHrid, level: held.level }] } : {}),
            // A copy owned outright is neither bought nor built; a spare is still the enhance ladder's answer
            source: held.owned && !held.claimed ? 'owned' : 'enhance',
            ladder: {
                itemHrid,
                fromLevel: held.level,
                toLevel: Math.max(0, Math.floor(Number(enhancementLevel) || 0)),
                fresh: false,
                alreadyHeld: true,
                copiesAtLevel: held.atLevel,
                fromEquipped: false,
                isSelf: Boolean(isSelf),
                baseCost: 0,
                ...(held.owned ? { owned: true } : {}),
                ...(held.claimed ? { claimed: true, claimedForfeit: held.forfeit } : {}),
            },
        };
    };

    // A forced labyrinth gear row puts a piece into a loadout, and loadouts reference items: a copy the character
    // holds at the level (worn, in the bag, in another loadout) is owned, tradable or not, and never bought, so
    // no price source (the tester shop included) is asked first
    if (candidate?.labArmor === true) {
        const owned = heldRoute();
        if (owned) return owned;
    }

    // Tester shop first, when it is a price source: the shop copy at its
    // level, or that copy mirrored up — see tester-shop.js
    if (testerShopEnabled()) {
        const tester = testerGearPrice(itemHrid, enhancementLevel, { itemDetailMap: gameData?.itemDetailMap });
        if (tester) {
            return { price: tester.price, source: tester.route === 'mirror' ? 'tester shop + mirrors' : 'tester shop' };
        }
    }

    // Capes, quivers and the like are never on the market at any level, so
    // they are priced as an enhance from a copy you hold — see `resolveSelfEnhancePrice`
    if (isSelfEnhancedItem(itemHrid, gameData?.itemDetailMap)) {
        return heldRoute() || resolveSelfEnhancePrice(itemHrid, enhancementLevel, gameData, { isSelf, candidate });
    }

    if (enhancementLevel > 0) {
        // Same method as enhancement candidates: use the market only when the
        // target level has an actual listing. resolveItemPrice cannot be used
        // here — its production-cost fallback ignores the enhancement level and
        // would price a +10 item as a +0 craft.
        // The same side as the base-plus-enhance alternative below: the profit mode's buy price at this
        // level, not the raw ask, so the two rungs of the ladder cannot disagree about the rule
        const listed = priceAtLevel(itemHrid, enhancementLevel);
        // A lone bid is not a listing: nobody sells one at it, however low it is
        if (listed.price > 0 && !listed.bidOnly) {
            return { price: listed.price, source: 'market' };
        }

        // No listing at the target level: base item price + enhancement cost
        const basePrice = completeBuyPrice(priceBase(itemHrid));
        // Enhancement materials do not buy the base item. If that piece has no
        // price, its completed version cannot be priced from the sweep alone.
        if (!(basePrice > 0)) return { price: null, source: null };
        const enhanceCost = calculateDirectEnhancementCost(itemHrid, 0, enhancementLevel, gameData);
        // Unknown enhancement cost must stay unknown — pricing the item as a
        // bare +0 craft would understate an enhanced buy by the whole enhance path
        if (enhanceCost == null) {
            return { price: null, source: null };
        }
        const total = basePrice + Math.max(0, enhanceCost);
        // The sweep is half this figure, so whose bench it ran on is part of
        // what the row is quoting — see `enhancementSweepParams`
        return total > 0
            ? {
                  price: total,
                  source: 'sim',
                  enhanceSource: describeEnhancementSource(enhancementSweepParams(itemHrid)),
              }
            : { price: null, source: null };
    }

    // The +0 rung follows the same base rule as the +N rung above (guard, custom price, crafting setting)
    const base = priceBase(itemHrid);
    const direct = completeBuyPrice(base);
    if (!(direct > 0)) return { price: null, source: null };
    // A listing beats the production-cost fallback inside resolveItemPrice, so
    // an ask at +0 is the market speaking and anything else is a craft estimate
    const listed = getItemPrices(itemHrid, 0);
    return { price: direct, source: listed?.ask > 0 && !base.crafted ? 'market' : 'craft' };
}

/**
 * A copy of a self-enhanced item the live character holds unworn at or above the
 * level a swap asks for, best-fitting (lowest sufficient) first. The worn copy is
 * not returned (except for a forced gear row, which only asks whether the piece is owned): swapping to the piece already worn is not a swap. Only the live
 * character's rows read the inventory.
 * @param {string} itemHrid - Item HRID
 * @param {number} targetLevel - Level the swap asks for
 * @param {boolean} isSelf - False for any player other than the live character
 * @param {Object|null} [candidate] - The row being priced. A bag copy another loadout wears (`claimed`)
 *   or that the row itself takes off (`taken`) is not a free spare: it is offered with its resale as
 *   `forfeit`, and a free spare is preferred to it
 * @returns {Object|null} The copy (with `forfeit`), or null
 */
function heldSwapCopy(itemHrid, targetLevel, isSelf, candidate = null) {
    if (!isSelf) return null;
    const target = Math.max(0, Math.floor(Number(targetLevel) || 0));
    // A forced labyrinth gear row puts a piece the character owns into a loadout. Loadouts reference items, so
    // a copy owned at that level, worn or in the bag, is free, and another loadout wearing it costs nothing:
    // a copy forfeits its resale only when a route consumes it (an enhancement input), which this is not
    const owned = candidate?.labArmor === true;
    const held = markTakenCopies(copiesForPricing(itemHrid, { isSelf, candidate }), itemHrid, candidate);
    const spares = held
        .filter((copy) => (owned || !copy.equipped) && copy.level >= target)
        .map((copy) => ({
            ...copy,
            ...(owned ? { claimed: false, owned: true } : {}),
            forfeit: owned
                ? 0
                : copy.claimed
                  ? keepValue(itemHrid, copy.level)
                  : copy.taken
                    ? sellValue(itemHrid, copy.level)
                    : 0,
            atLevel: copiesAtLevel(held, copy.level, owned),
        }));
    // Cheapest first; among equals the lowest sufficient level, the best-fitting spare
    spares.sort((a, b) => a.forfeit - b.forfeit || a.level - b.level);
    return spares[0] || null;
}

/**
 * Price a self-enhanced item (a cape, a quiver: anything without `isTradable`)
 * at a target level, as the enhance from the copy the ladder picks.
 *
 * The copy is chosen by `planSelfEnhance`: the second-best held copy when the
 * best is +5 or more, otherwise the best. The cost is the expected enhancing
 * cost from that copy's level to the target, and never a market ask, because
 * no level of these is ever listed. A chosen copy already at the target costs
 * nothing. With no copy held the ladder starts a fresh one, priced at the +0
 * base the ordinary path uses (`resolveItemPrice`, a craft estimate for a
 * refined cape whose untradable base contributes nothing) plus the whole
 * enhance. A base with no price at all leaves the row unpriced.
 *
 * Held copies are read when this runs, which is when the analysis prices its
 * rows. A later inventory change shows in the next analysis.
 *
 * @param {string} itemHrid - Item HRID
 * @param {number} targetLevel - Level the row asks for
 * @param {Object} gameData - Game data payload
 * @param {Object} [options]
 * @param {boolean} [options.isSelf=true] - Whether the live character's copies apply
 * @param {Object} [options.candidate] - The candidate, for a worn copy when the inventory is not known
 * @returns {{price: number|null, source: string|null, enhanceSource: Object|undefined, ladder: Object}}
 */
function resolveSelfEnhancePrice(itemHrid, targetLevel, gameData, { isSelf = true, candidate = null } = {}) {
    const marked = markTakenCopies(copiesForPricing(itemHrid, { isSelf, candidate }), itemHrid, candidate);
    const plan = planSelfEnhance(targetLevel, marked);
    // Enhancing a copy another loadout wears takes it out of that loadout (its resale is forfeited); a copy
    // the row takes off is spent instead, so its sale is withheld from the row's credit
    const forfeit = plan.copy?.claimed ? keepValue(itemHrid, plan.copy.level) : 0;
    const consumed = plan.copy?.taken ? [{ hrid: itemHrid, level: plan.copy.level }] : [];
    const ladder = {
        itemHrid,
        fromLevel: plan.fromLevel,
        toLevel: plan.toLevel,
        fresh: plan.fresh,
        alreadyHeld: plan.alreadyHeld,
        fromEquipped: Boolean(plan.copy?.equipped),
        // Whose copies these were, so a row for another player draws no Enhance
        isSelf: Boolean(isSelf),
        baseCost: 0,
        ...(forfeit > 0 ? { claimed: true, claimedForfeit: forfeit } : {}),
    };

    if (plan.alreadyHeld)
        return { price: forfeit, ...(consumed.length ? { consumed } : {}), source: 'enhance', ladder };

    let base = 0;
    if (plan.fresh) {
        // Capes and quivers are never listed, so the real acquisition cost is the
        // shop line (coins, task tokens or labyrinth tokens) — the same walk the
        // savings row's base price does. The value-map/craft estimate is only the
        // fallback for a piece no shop sells.
        const data = dataManager.getInitClientData?.() || {};
        const shops = [data.shopItemDetailMap, data.taskShopItemDetailMap, data.labyrinthShopItemDetailMap];
        base = shopPurchasePriceByMode(itemHrid, shops) || 0;
        if (!(base > 0)) {
            const priced = priceBase(itemHrid);
            base = completeBuyPrice(priced);
            // A refined cape's bill on "nothing" is its stones alone: say the base cape is not in it
            if (base > 0 && priced.baseCapeCounted === false) ladder.baseStonesOnly = true;
        }
        if (!(base > 0)) return { price: null, source: null, ladder };
        ladder.baseCost = base;
    }

    const enhanceCost =
        plan.toLevel > plan.fromLevel
            ? calculateDirectEnhancementCost(itemHrid, plan.fromLevel, plan.toLevel, gameData)
            : 0;
    if (enhanceCost == null) return { price: null, source: null, ladder };

    return {
        price: base + Math.max(0, enhanceCost) + forfeit,
        ...(consumed.length ? { consumed } : {}),
        source: 'enhance',
        enhanceSource:
            plan.toLevel > plan.fromLevel ? describeEnhancementSource(enhancementSweepParams(itemHrid)) : undefined,
        ladder,
    };
}

/**
 * Resolve the candidate sets to generate. The Upgrade tab passes a list of
 * checked sets; older single-mode callers pass one mode string ('combined' being
 * shorthand for equipment plus ability levels).
 * @param {string[]|undefined} upgradeModes - Checked candidate sets
 * @param {string|undefined} upgradeMode - Legacy single mode
 * @returns {string[]} Modes to generate candidates for
 */
export function resolveCandidateModes(upgradeModes, upgradeMode) {
    if (Array.isArray(upgradeModes) && upgradeModes.length > 0) {
        // 'food' is a separate optimizer, not a ranked candidate set
        return [...new Set(upgradeModes.filter((mode) => mode !== 'food'))];
    }
    if (upgradeMode === 'combined') return ['equipment', 'ability_level'];
    return upgradeMode ? [upgradeMode] : ['equipment'];
}

/** Candidate types paid for in ability books rather than at the equipment market */
const ABILITY_CANDIDATE_TYPES = new Set(['ability_level', 'ability_swap']);

/**
 * The book you already have of an ability, if you have one.
 *
 * `characterAbilities` is every book the character has read, equipped or not,
 * with the level and the experience on it — which is the same list the sim
 * itself runs abilities at, so a swap costed from it is costed from the levels
 * the sim is about to simulate. The equipped list (`combatUnit.combatAbilities`)
 * would not do: the whole point of a swap candidate is an ability that is *not*
 * equipped, and the one you have sat in the book bag is exactly the case.
 *
 * `characterAbilities` is the live user's own book bag — there is no such list
 * for an imported profile or a party member read off a shared card, only their
 * equipped abilities. Pricing a stranger's row from what *you* happen to own
 * would price a Fireball swap as "already at Lv40" because you read Fireball,
 * not because they did — `isSelf` keeps this read to rows about the character
 * whose live data this actually is.
 *
 * @param {string} abilityHrid - The ability being swapped in
 * @param {boolean} isSelf - False for any player other than the live character
 * @returns {{level: number, experience: number}|null} Null when it is unlearned or not self
 */
function ownedAbility(abilityHrid, isSelf) {
    if (!isSelf) return null;
    const owned = (dataManager.characterData?.characterAbilities || []).find(
        (entry) => entry?.abilityHrid === abilityHrid
    );
    if (!owned) return null;

    return { level: Math.floor(Number(owned.level) || 0), experience: Number(owned.experience) || 0 };
}

/**
 * The level the live character holds an ability at, 0 when unread or not self.
 * @param {string} abilityHrid - The ability
 * @param {boolean} isSelf - False for any player other than the live character
 * @returns {number}
 */
export function ownedAbilityLevel(abilityHrid, isSelf) {
    return ownedAbility(abilityHrid, isSelf)?.level || 0;
}

/**
 * Itemised cost for an ability candidate: the books, and nothing coming back.
 *
 * Two things the equipment breakdown gets wrong about an ability. It prices the
 * upgrade as a market listing for the ability at its level — which does not
 * exist, so a perfectly ordinary "Fireball 48 → 53" reads as "no price found" —
 * and it credits the resale of the level you are leaving, which cannot happen:
 * an ability is not an item and cannot be sold back.
 *
 * A swap is priced from wherever the book you would swap in actually is. Pricing
 * every swap from zero was right for an ability you have never read and badly
 * wrong for one sitting at Lv40 in the book bag — it quoted the whole path
 * again, which put swaps you could make this afternoon below upgrades costing
 * ten times as much. Fresh-book pricing is now what it says it is: the cost of
 * an ability you do not own.
 *
 * @param {Object} candidate - Candidate of type `ability_level` or `ability_swap`
 * @param {Object} gameData - Game data payload
 * @param {boolean} [isSelf=true] - False when the candidate belongs to a player other than the live
 *   character. Defaults true rather than being required: an omitted argument reading as "not self"
 *   silently reprices every owned book of the live character's as a fresh path, which is how the
 *   ranking path lost its book bag once already
 * @returns {Object} Same shape as `explainUpgradeCost`, plus `books`
 */
function explainAbilityCandidateCost(candidate, gameData, isSelf = true) {
    const swap = candidate.type === 'ability_swap';
    const hrid = swap ? candidate.upgradeHrid : candidate.currentHrid || candidate.upgradeHrid;
    const owned = ownedAbility(hrid, isSelf);

    // A level-up starts from where the equipped ability is; a swap starts from
    // where the book you own is, and from nothing when you own none
    const fromLevel = swap ? owned?.level || 0 : candidate.currentLevel || 0;
    const levelFloorXp = (gameData?.levelExperienceTable || [])[fromLevel] || 0;
    // The experience on an owned book is a position within the level, not the
    // floor of it — the books already read count towards the next one. That is
    // as true of a level-up as of a swap: an equipped ability part-way into its
    // level priced from the floor re-buys the books already read, which
    // overstated every ability row by up to a level's worth of books. The floor
    // is the fallback — for a book with no experience recorded, and for a live
    // book that disagrees with the candidate about what level it is on
    const ownedXp = owned && owned.level === fromLevel ? Number(owned.experience) || 0 : 0;
    const currentXp = Math.max(ownedXp, levelFloorXp);

    // Books of the live character's own already in the bag are read, not bought; another player's are unknown
    const heldBooks = isSelf ? heldBookCount(hrid) : 0;
    const priced = explainAbilityLevelUpCost(hrid, fromLevel, currentXp, candidate.upgradeLevel || 0, { heldBooks });
    // A book already at or past the target buys nothing rather than a negative
    // number of books, which is what the level arithmetic hands back for it.
    // Zero books is free whether or not the market lists the book, so this is
    // decided on the count and not on the price — reading it off the price left
    // an unlisted book you already own showing as unpriceable
    const nothingToBuy = (priced.books ?? 0) <= 0;
    // A book with no offer near its usual price has none to buy at: unpriced, as an estimated piece of gear is
    const books = nothingToBuy
        ? { ...priced, books: 0, total: 0 }
        : priced.estimated
          ? { ...priced, bookPrice: null, total: null }
          : priced;

    return {
        books,
        // The one free row that is genuinely free: an ability sitting in the book
        // bag at the level the row wants, which costs nothing because it is not a
        // purchase at all — it is a slot that is empty. Without saying so the row
        // shows a bare 0 and the `from LvN` chip explains a cost never paid.
        ownedNotSlotted: swap && Boolean(owned) && nothingToBuy,
        // A swap of an ability you do not own prices a book learned and levelled
        // from nothing. That is the single biggest thing about such a row and it
        // used to live only in a tab tooltip, where a row claiming a 900M cost
        // gave no hint that the 900M assumes you own none of it
        freshBook: swap && !owned && !(heldBooks > 0),
        // What an owned swap was costed from, so the row can say so rather than
        // leaving a suspiciously cheap swap unexplained
        ownedFromLevel: swap && owned ? fromLevel : null,
        buys: [],
        // Never anything here: levels spent on an ability stay spent
        credits: [],
        gross: books.total,
        credit: 0,
        net: books.total,
        unpriced: books.total === null ? [books.bookName] : [],
        creditApplied: false,
        source: 'books',
    };
}

/**
 * Itemised cost for a candidate: what gets bought, at what price, and what the
 * gear it replaces would fetch, so a row showing a blank cost can say which item
 * has no price instead of leaving the reader guessing. `calculateUpgradeCost`
 * ranks on the same figure: where the shared route model (Equipment Watch's
 * preferred route) prices a supported row, both take its real cost from here.
 * @param {Object} candidate - Upgrade candidate
 * @param {Object} gameData - Game data payload
 * @param {boolean} [isSelf=true] - False when pricing a row for a player other than the live
 *   character (an imported profile, a party member) — keeps the ability-book breakdown from
 *   reading the live character's own book bag as if it belonged to them
 * @returns {Object} { buys, credits, gross, credit, net, unpriced, source, enhanceSource, sharedRoute? }
 */
export function explainUpgradeCost(candidate, gameData, isSelf = true) {
    return withSaleTaxOf(candidate, () => {
        const detail = explainUpgradeCostAtTax(candidate, gameData, isSelf);
        if (!config.getSettingValue('upgradeAdvisor_compareRoutes', false)) return detail;
        let comparison;
        try {
            comparison = advisorRouteComparison(candidate, gameData, isSelf);
        } catch (error) {
            console.error('[UpgradeAdvisor] Shared route comparison unavailable:', error);
            comparison = { status: 'unsupported', reason: 'Comparison data could not be read.' };
        }
        if (!comparison) return detail;
        try {
            return withSharedRoute(detail, comparison, gameData);
        } catch (error) {
            console.error('[UpgradeAdvisor] Shared route pricing failed:', error);
            return {
                ...detail,
                acquisitionComparison: comparison,
                sharedRoute: { applied: false, reason: 'The shared route could not be applied.' },
            };
        }
    });
}

/** The cost source a shared route reports as, so the basis tag and the savings handoff read it */
const SOURCE_OF_SHARED_ROUTE = { buy: 'market', craft: 'craft', mirror: 'mirror', enhance: 'sim' };

/** Why a bought copy at a level already held is not shopped for */
const HELD_COPY_REASON = 'A held copy at that level makes its shopping ambiguous.';

/** Why a held copy is not the one enhanced */
const OTHER_COPY_REASON = 'The Enhance button would not open that copy of yours.';

/** Why a craft from a base made fresh for it is not used */
const FRESH_BASE_REASON = 'It builds a fresh base first, which the shopping cannot follow yet.';

/** Why a craft whose level need is not known is not used */
const NOT_STARTABLE_REASON = 'The craft is not known to be startable.';

/**
 * Why a cheaper alternative was passed over for one its shopping can follow.
 * @param {Object} route - An `ambiguous` or `unshoppable` alternative
 * @returns {string}
 */
function passedOverReason(route) {
    if (route.unshoppable && !route.ambiguous) return route.baseCrafts ? NOT_STARTABLE_REASON : FRESH_BASE_REASON;
    return route.baseAcquisition === 'owned' ? OTHER_COPY_REASON : HELD_COPY_REASON;
}

/** Within this many coins a shared quote and the advisor's own are the same figure */
const SHARED_ROUTE_TOLERANCE = 0.5;

/**
 * Decide whether the shared route sets a row's cost, and when it does, rebuild the breakdown from that
 * route alone so no figure on the row mixes the two models.
 *
 * The shared route replaces the advisor's own quote only when all of these hold: the comparison priced
 * the row with a known real cost and no warning (an unknown sale is never a free one), the route's
 * resale credit does not exceed what it spends (the advisor caps a built route's credit at its spend and
 * the shared model does not, so a stale bid could otherwise rank a row below free), its shopping action
 * can follow it (see `follow` on the comparison), and it either undercuts the advisor's own quote, is
 * another quote of the same route, or is the route the player prefers. The advisor's own enhance and
 * base-plus-enhance routes have no shared equivalent, so a dearer shared route never displaces them on
 * Auto. Everything else keeps the advisor's own figure, with the reason.
 *
 * A craft for an enhanced target, or a lower copy enhanced, that the shopping cannot follow gives way to the next
 * route that can be. Every such route cheaper than the row's Cost is named with its reason (`passed`).
 *
 * @param {Object} detail - The advisor's own breakdown
 * @param {Object} comparison - From {@link advisorRouteComparison}
 * @param {Object} gameData - Game data payload
 * @returns {Object} The breakdown, with `acquisitionComparison` and `sharedRoute` stamped on
 */
function withSharedRoute(detail, comparison, gameData) {
    const nameOf = (hrid) => gameData?.itemDetailMap?.[hrid]?.name || hrid?.split('/').pop().replace(/_/g, ' ') || '?';
    const own = Number.isFinite(detail.net) ? detail.net : null;
    const keep = (reason, extra = {}) => ({
        ...detail,
        acquisitionComparison: comparison,
        sharedRoute: { applied: false, reason, ...extra },
    });
    if (comparison.status === 'unsupported') return keep(comparison.reason);
    let chosen = comparison.status === 'priced' ? comparison.routes?.find((r) => r.id === comparison.route) : null;
    if (!chosen || !Number.isFinite(chosen.real) || !Number.isFinite(chosen.gross))
        return keep('No shared route is fully priced.');
    const baseOf = (candidateRoute) =>
        candidateRoute.landing
            ? {
                  craftBase: {
                      name: nameOf(comparison.baseHrid),
                      level: candidateRoute.upgradeBaseLevel,
                      owned: candidateRoute.baseAcquisition === 'owned',
                      ...(candidateRoute.baseAcquisition === 'craft' ? { crafted: true } : {}),
                      odds: upgradeLandingText(candidateRoute.landing),
                      finish: candidateRoute.landing.finish,
                  },
              }
            : candidateRoute.id === 'enhance'
              ? {
                    lowerCopy: {
                        level: candidateRoute.fromLevel,
                        target: comparison.target.level,
                        owned: candidateRoute.baseAcquisition === 'owned',
                        finish: candidateRoute.finish,
                    },
                }
              : {};
    /** What the route sells: the replaced copies it does not use up itself, as a player would name them */
    const soldBy = (candidateRoute) => {
        const spent = new Map();
        for (const use of candidateRoute.consumed || []) spent.set(use.id, (spent.get(use.id) || 0) + (use.share ?? 1));
        const names = (comparison.held || [])
            .filter((copy) => copy.taken && copy.sale > 0 && (spent.get(copy.id) || 0) < 1)
            .map((copy) =>
                copy.itemHrid === comparison.target.itemHrid
                    ? `your +${copy.level}`
                    : `your ${nameOf(copy.itemHrid)} +${copy.level}`
            );
        return names.join(' and ');
    };
    // What the route's real cost is made of, so its hover can add up. `real` = base + inputs + finish + forgone - credit
    const piecesOf = (candidateRoute) => {
        if (!givesWay(candidateRoute) || !Number.isFinite(candidateRoute.gross)) return {};
        const { landing } = candidateRoute;
        const finish = (landing || candidateRoute).finish || 0;
        const rest = candidateRoute.gross - finish;
        const base = landing ? landing.basePrice || 0 : rest;
        return {
            pieces: {
                base,
                inputs: rest - base,
                finish,
                forgone: candidateRoute.forgone || 0,
                credit: candidateRoute.credit || 0,
                sold: candidateRoute.credit > 0 ? soldBy(candidateRoute) : '',
            },
        };
    };
    const followed = (candidateRoute) => comparison.follow?.[candidateRoute.id];
    const agreesWithOwn = (candidateRoute) =>
        own !== null && Math.abs(candidateRoute.real - own) <= SHARED_ROUTE_TOLERANCE;
    // Weighed for an enhanced target only; the older routes keep the advisor's quote when they cannot be shopped
    const givesWay = (candidateRoute) => Boolean(candidateRoute.landing) || candidateRoute.id === 'enhance';
    if (givesWay(chosen) && !followed(chosen) && !agreesWithOwn(chosen)) {
        chosen =
            selectAcquisitionRoute(comparison.routes.filter(followed), {
                preference: comparison.preference,
                eligible: ADVISOR_ROUTES,
            }).chosen || chosen;
    }
    const shown = Math.min(chosen.real, own ?? Infinity) - SHARED_ROUTE_TOLERANCE;
    const passed = [
        ...comparison.routes.filter((candidateRoute) => candidateRoute !== chosen && !followed(candidateRoute)),
        ...(comparison.passedOver || []),
    ]
        .filter(
            (candidateRoute) =>
                givesWay(candidateRoute) &&
                Number.isFinite(candidateRoute.real) &&
                countedCost(candidateRoute) < shown &&
                candidateRoute.eligibility?.status !== 'blocked'
        )
        .sort((a, b) => a.real - b.real)
        .map((candidateRoute) => ({
            route: candidateRoute.id,
            real: candidateRoute.real,
            reason:
                candidateRoute.ambiguous || candidateRoute.unshoppable
                    ? passedOverReason(candidateRoute)
                    : comparison.followReason?.[candidateRoute.id] || 'Its shopping is not supported here yet.',
            ...baseOf(candidateRoute),
            ...piecesOf(candidateRoute),
        }));
    const route = chosen.id;
    const stamp = {
        route,
        real: chosen.real,
        cash: chosen.cash,
        advisorNet: own,
        preference: comparison.preference,
        ...baseOf(chosen),
        ...piecesOf(chosen),
        ...(passed.length ? { passed } : {}),
    };
    if (chosen.warnings?.length) return keep(chosen.warnings[0], stamp);
    if (chosen.credit > chosen.gross) return keep('Its resale credit is more than it spends.', stamp);
    // The advisor's own quote is this very enhance: its own buttons already open it
    if (route === 'enhance' && agreesWithOwn(chosen))
        return keep('Same as the advisor quote.', { ...stamp, agrees: true });
    if (!comparison.follow?.[route])
        return keep(comparison.followReason?.[route] || 'Its shopping is not supported here yet.', stamp);
    if (own !== null && Math.abs(chosen.real - own) <= SHARED_ROUTE_TOLERANCE)
        return keep('Same as the advisor quote.', { ...stamp, agrees: true });
    // Only ever downwards: a shared route that would raise the row's Cost leaves the advisor's quote in place
    if (own !== null && !(countedCost(chosen) < own)) return keep('The advisor quote is cheaper.', stamp);

    const { itemHrid, level } = comparison.target;
    const buys = [
        {
            hrid: itemHrid,
            name: nameOf(itemHrid),
            enhancementLevel: level,
            price: chosen.gross,
            source: SOURCE_OF_SHARED_ROUTE[route],
            // Named by item, so a run on test-server rules sees what the figure was built on
            ...(chosen.landing
                ? { craftBase: { hrid: comparison.baseHrid, enhancementLevel: chosen.upgradeBaseLevel } }
                : {}),
        },
    ];
    // A held copy the route uses up is part of its real cost: the sale it gives up. Marked `forgone`, so
    // nothing reads the line as a listing to watch or buy
    const held = new Map((comparison.held || []).map((copy) => [copy.id, copy]));
    const used = new Map();
    for (const use of chosen.consumed || []) used.set(use.id, (used.get(use.id) || 0) + (use.share ?? 1));
    for (const [id, share] of used) {
        const copy = held.get(id);
        if (!copy || copy.taken || !(copy.sale > 0)) continue;
        buys.push({
            hrid: copy.itemHrid,
            name: nameOf(copy.itemHrid),
            enhancementLevel: copy.level,
            price: share * copy.sale,
            forgone: true,
        });
    }
    // The replaced copy is sold except for whatever share of it the route consumes
    const credits = [];
    for (const copy of comparison.held || []) {
        const price = copy.taken && copy.sale > 0 ? (1 - (used.get(copy.id) || 0)) * copy.sale : 0;
        if (price > 0)
            credits.push({ hrid: copy.itemHrid, name: nameOf(copy.itemHrid), enhancementLevel: copy.level, price });
    }
    return {
        buys,
        credits,
        gross: chosen.gross + (chosen.forgone || 0),
        credit: chosen.credit,
        net: chosen.real,
        unpriced: [],
        creditApplied: chosen.credit > 0,
        source: SOURCE_OF_SHARED_ROUTE[route],
        // The enhance that finishes a craft landing short ran on a bench: say whose
        enhanceSource:
            (chosen.landing?.finish ?? chosen.finish) > 0
                ? describeEnhancementSource(enhancementSweepParams(itemHrid))
                : null,
        ladder: null,
        ...(detail.kept ? { kept: detail.kept, keptValue: detail.keptValue } : {}),
        ...(detail.ownershipNotes ? { ownershipNotes: detail.ownershipNotes } : {}),
        acquisitionComparison: comparison,
        sharedRoute: { applied: true, ...stamp, shop: comparison.follow[route] },
    };
}

/**
 * Why the shared route model cannot price a row, or null when it can try. Never use the local bag or
 * crafting setup for a party member. Multi-item allocations, merged acquisitions and untradable ladders
 * keep their existing quote until their adapters are verified.
 * @param {Object} candidate - Candidate being priced
 * @param {Object} gameData - Simulation game data
 * @param {boolean} isSelf - Explicit ownership context
 * @returns {{itemHrid: string|null, reason: string|null}|null} Null for a row that is not equipment
 */
function sharedRouteScope(candidate, gameData, isSelf) {
    const itemHrid = candidate.upgradeHrid || (candidate.type === 'enhancement' ? candidate.currentHrid : null);
    if (
        !candidate.addedSlots &&
        (!itemHrid?.startsWith('/items/') || !gameData?.itemDetailMap?.[itemHrid]?.equipmentDetail)
    )
        return null;
    const reason = !isSelf
        ? 'Party inventory and crafting setup are not known.'
        : candidate.mergedAcquisition
          ? 'Merged acquisitions need a complete multi-item allocation.'
          : candidate.addedSlots || candidate.freedItems?.length || removedPieces(candidate).length > 1
            ? 'Multi-item copy allocation is not enabled for this comparison.'
            : testerShopEnabled()
              ? 'Tester shop routes retain the existing advisor model.'
              : isSelfEnhancedItem(itemHrid, gameData?.itemDetailMap)
                ? 'Untradable ladders retain the existing advisor model.'
                : null;
    return { itemHrid, reason };
}

/**
 * Whether the shared route may set this row's cost, cheaply: the setting is on and the row is in scope.
 * `calculateUpgradeCost` asks this before paying for a full explanation.
 * @param {Object} candidate - Upgrade candidate
 * @param {Object} gameData - Game data payload
 * @param {boolean} isSelf - Whether the row is the live character's
 * @returns {boolean}
 */
function sharedRouteMayApply(candidate, gameData, isSelf) {
    if (!config.getSettingValue('upgradeAdvisor_compareRoutes', false)) return false;
    const scope = sharedRouteScope(candidate, gameData, isSelf);
    return Boolean(scope && !scope.reason);
}

/**
 * Snapshot a single local acquisition for the shared route model. Unsupported rows (see
 * {@link sharedRouteScope}) return their reason and are never priced from local stock.
 * @param {Object} candidate - Candidate being explained
 * @param {Object} gameData - Simulation game data
 * @param {boolean} isSelf - Explicit ownership context
 * @returns {Object|null} Shared comparison, or null for a non-equipment row
 */
function advisorRouteComparison(candidate, gameData, isSelf) {
    const scope = sharedRouteScope(candidate, gameData, isSelf);
    if (!scope) return null;
    if (scope.reason) return compareAdvisorAcquisition({ unsupported: scope.reason }, {});
    const inputs = sharedRouteInputs(candidate, scope.itemHrid, gameData);
    if (inputs.unsupported) return compareAdvisorAcquisition({ unsupported: inputs.unsupported }, {});
    const { context, services } = inputs;
    const compared = compareAdvisorAcquisition(context, services);
    const { follow, followReason } = sharedRouteShopping(compared, context);
    return {
        ...compared,
        target: context.target,
        baseHrid: context.recipe?.upgradeItemHrid || null,
        // The copies the routes were priced against: which the row sells (`taken`) and what each fetches
        held: context.copies.map(({ id, itemHrid: hrid, level: at, sale, taken }) => ({
            id,
            itemHrid: hrid,
            level: at,
            sale,
            taken: Boolean(taken),
        })),
        follow,
        followReason,
    };
}

/**
 * The two routes to an enhanced target that start from another copy, priced for Equipment Watch exactly as the
 * upgrade tables price them: a lower copy of the item enhanced the rest of the way, and a craft that keeps part of
 * its base's level. Same stock rules, book reads, planner and bench, so the card and the table cannot disagree.
 *
 * What a used-up copy costs is left to the caller, which has its own trade-in switch: `gross` is the outlay
 * and `copy` the held copy the route spends. `byHand` says why no button can follow the route, or is null.
 * @param {{itemHrid: string, level: number, worn: Array<{itemHrid: string, enhancementLevel?: number}>,
 *   keep: boolean}} target - The target, the worn pieces it replaces and whether they are kept
 * @param {Object} gameData - `{itemDetailMap, actionDetailMap}`
 * @returns {{lower: Object|null, craft: Object|null, ownCraft: Object|null, freshCraft: Object|null, passedOver: Array<{route: string,
 *   owned: boolean, level: number, gross: number, real: number, enhances: boolean, reason: string}>}} Each route null
 *   when it does not apply or cannot be priced. `freshCraft` is a craft from a base crafted too, when that is cheaper
 *   than `craft`: always by hand. `ownCraft` is the craft from a held copy when `craft` starts from something else.
 *   A route with `floor` buys a level no lower than a held copy: `floor.price` is the market's, and the
 *   caller counts it no cheaper than that sale. `passedOver` holds the cheaper alternatives not chosen because the player's own
 *   copies make them unclear to shop for or open
 */
export function lowerStartRoutes(
    { itemHrid, level, worn = [], keep = false, lock = null, craftDepth = 'cheapest' },
    gameData
) {
    const none = { lower: null, craft: null, ownCraft: null, freshCraft: null, passedOver: [] };
    if (!(level > 0)) return none;
    const candidate = {
        type: 'equipment',
        upgradeHrid: itemHrid,
        upgradeLevel: level,
        forCard: true,
        removedItems: worn.map((piece) => ({ hrid: piece.itemHrid, enhancementLevel: piece.enhancementLevel || 0 })),
    };
    // Every rule of the shared scope but the one on several replaced pieces: a two-hander over a weapon and an
    // off-hand sells both, and neither is an input here
    const scope = sharedRouteScope({ ...candidate, removedItems: [] }, gameData, true);
    if (!scope || scope.reason) return none;
    const inputs = sharedRouteInputs(candidate, itemHrid, gameData, craftDepth);
    if (inputs.unsupported) return none;
    const context = { ...inputs.context, keep };
    const { services } = inputs;
    const spent = (route) => context.copies.find((copy) => copy.id === route.consumed?.[0]?.id) || null;
    const { pick: lower, over: lowerOver } = pickAlternative(lowerCopyRoutes(context, services));
    const crafts =
        context.recipe && !context.recipe.retainAllEnhancement ? craftAcquisitionRoutes(context, services) : [];
    const { pick: craft, over: craftOver } = pickAlternative(crafts);
    // The craft from the player's own copy, shown beside whichever craft beat it
    const own =
        craft && craft.baseAcquisition !== 'owned'
            ? chooseCraftAcquisition(crafts.filter((route) => route.baseAcquisition === 'owned'))
            : null;
    // What the upgrade tables would not count, because their buttons cannot act on it, is not counted here either
    const shopping = (routes) => sharedRouteShopping({ routes: routes.filter(Boolean) }, context);
    const followed = shopping([lower, craft]);
    const byHand = (route, { follow, followReason } = followed) =>
        follow[route.id] ? null : followReason[route.id] || 'Its shopping is not supported here yet.';
    const craftQuote = (route, reason) => ({
        byHand: reason,
        gross: route.gross,
        landing: route.landing,
        baseHrid: context.recipe.upgradeItemHrid,
        baseLevel: route.upgradeBaseLevel,
        owned: route.baseAcquisition === 'owned',
        // The base is crafted too, so nothing sells or holds it
        crafted: route.baseAcquisition === 'craft',
        baseCrafts: route.baseCrafts || null,
        inputCosts: route.inputCosts,
        inputCrafts: route.inputCrafts || null,
        copy: spent(route),
        eligibility: route.eligibility,
        floor: route.heldFloor || null,
    });
    const named = [...craftOver, ...lowerOver].filter((route) => route.eligibility?.status !== 'blocked');
    const fresh = named.find((route) => route.baseAcquisition === 'craft');
    const lowerQuote = (route, reason) => ({
        byHand: reason,
        gross: route.gross,
        finish: route.finish,
        fromLevel: route.fromLevel,
        owned: route.baseAcquisition === 'owned',
        copy: spent(route),
        floor: route.heldFloor || null,
    });
    // The one start a card is locked to, whether or not it still wins: a bought copy is asked for at the locked
    // level only, so a cheaper level elsewhere on the market cannot stand in for it
    const lockedQuote = () => {
        if (!lock) return null;
        const listed = services.listed || services.buy;
        // `unheld` buys nothing, so a level nobody is selling is still costed: any price does, and is taken off again
        const priceAt = (hrid, atLevel) =>
            atLevel === lock.level ? listed(hrid, atLevel) || (lock.unheld ? 1 : null) : null;
        const at = { ...services, listed: priceAt };
        const lowerLock = lock.route === 'lower';
        const routes = lowerLock
            ? lowerCopyRoutes(context, at)
            : context.recipe && !context.recipe.retainAllEnhancement
              ? craftAcquisitionRoutes(context, at)
              : [];
        const levelOf = (route) => (lowerLock ? route.fromLevel : route.upgradeBaseLevel);
        const owned = routes.filter((route) => route.baseAcquisition === 'owned');
        // A lower copy still to be bought is not one already held
        let match = lowerLock && !lock.owned ? undefined : owned.find((route) => levelOf(route) === lock.level);
        // A copy in hand but not told apart: enhancing it from the locked level, with nothing to buy
        if (lock.unheld) {
            const bought = routes.find((route) => route.baseAcquisition === 'buy' && levelOf(route) === lock.level);
            if (!bought) return null;
            return { ...lowerQuote(bought, null), owned: true, gross: bought.finish, copy: null, floor: null };
        }
        if (!match && !lock.owned) {
            const got = (from) =>
                routes.find((route) => route.baseAcquisition === from && levelOf(route) === lock.level);
            match = got(lock.crafted ? 'craft' : 'buy');
            // A crafted base the choice of what to craft leaves dearer than its price is bought at the same level
            if (!match && lock.crafted && craftDepth !== 'cheapest') match = got('buy');
        }
        if (!match) return null;
        const reason = byHand(match, shopping([match]));
        return lowerLock ? lowerQuote(match, reason) : craftQuote(match, reason);
    };
    return {
        locked: lockedQuote(),
        lower: lower && lowerQuote(lower, byHand(lower)),
        craft: craft && craftQuote(craft, byHand(craft)),
        ownCraft: own && craftQuote(own, byHand(own, shopping([own]))),
        freshCraft: fresh ? craftQuote(fresh, passedOverReason(fresh)) : null,
        passedOver: named
            .filter((route) => route !== fresh && route !== own)
            .map((route) => ({
                route: route.id === 'craft' ? 'craft' : 'lower',
                owned: route.baseAcquisition === 'owned',
                level: route.id === 'craft' ? route.upgradeBaseLevel : route.fromLevel,
                gross: route.gross,
                real: route.real,
                counted: countedCost(route),
                enhances: route.landing?.finish > 0,
                reason: passedOverReason(route),
            })),
    };
}

/**
 * The inventory snapshot and pricing services the shared routes are compared with, for one target.
 * @param {Object} candidate - The candidate, with the pieces it takes off
 * @param {string} itemHrid - The target item
 * @param {Object} gameData - Simulation game data
 * @param {string} [craftDepth] - As for the planner's `planListCrafts`; the advisor's own tables leave it at its default
 * @returns {{context: Object, services: Object}|{unsupported: string}} Or why it cannot be priced from local stock
 */
function sharedRouteInputs(candidate, itemHrid, gameData, craftDepth = 'cheapest') {
    const inventory = dataManager.getInventory?.();
    if (!Array.isArray(inventory)) return { unsupported: 'Local inventory is not loaded.' };
    const level = Math.max(0, Math.floor(Number(candidate.upgradeLevel) || 0));
    const producer = findProducingAction(itemHrid, { actionDetailMap: gameData?.actionDetailMap });
    const action = producer?.action;
    // One craft's whole units, as the shopping list counts them
    const artisanMode = getArtisanMaterialMode();
    const artisan = action
        ? calculateArtisanBonus(action, { worstCase: usesWorstCaseRounding(artisanMode, 1) }) || 0
        : 0;
    const recipe = action
        ? {
              actionHrid: producer.actionHrid,
              upgradeItemHrid: action.upgradeItemHrid,
              retainAllEnhancement: Boolean(action.retainAllEnhancement),
              outputCount: producer.output?.count || 1,
              inputItems: (action.inputItems || []).map((input) => ({
                  ...input,
                  count: artisanInputTotal(input.count || 0, artisan, 1, artisanMode),
              })),
          }
        : null;
    const quote = (hrid, atLevel, transaction) =>
        acquisitionBookPrice(
            getItemPrices(hrid, atLevel),
            {
                itemHrid: hrid,
                level: atLevel,
                transaction,
                side: getPricingMode('profit', transaction) === 'bid' ? 'bid' : 'ask',
            },
            patientTickPrice
        );
    // A Buy is priced by the advisor's own buy rule, so both models read one book the same way: the
    // ask-inflation guard and shop floor at +0, the mode's side above it (a lone bid is not an ask). A
    // production-cost figure with no quote behind it is the craft route's business, not a purchase
    const buy = (hrid, atLevel) => {
        const priced = atLevel > 0 ? priceAtLevel(hrid, atLevel) : priceBase(hrid, { useCraftingCost: false });
        if (!(priced?.price > 0) || priced.partial || priced.assumed || priced.bidOnly) return null;
        const book = getItemPrices(hrid, atLevel);
        const quoted = (book?.ask > 0 && !book.askEstimated) || (book?.bid > 0 && !book.bidEstimated);
        return quoted || !priced.estimated ? priced.price : null;
    };
    // A copy or base an enhanced target starts from has to be really for sale. `buy` answers a +0 nobody lists with
    // its bid, and an inflated ask with the guard's estimate: here the first is nothing and the second is the ask
    const listed = (hrid, atLevel) => {
        if (atLevel > 0) return buy(hrid, atLevel);
        const priced = priceBase(hrid, { useCraftingCost: false });
        const book = getItemPrices(hrid, 0);
        const onSale =
            (book?.ask > 0 && !book.askEstimated) ||
            getPricingMode('profit', 'buy') === 'bid' ||
            // An NPC shop sells it at its own price
            priced?.price !== book?.bid;
        if (onSale && priced?.price > 0 && !priced.estimated && !priced.partial && !priced.assumed) return priced.price;
        return book?.ask > 0 && !book.askEstimated ? quote(hrid, 0, 'buy') || null : null;
    };
    const sale = (hrid, atLevel) => {
        const vendor = atLevel === 0 ? Number(gameData?.itemDetailMap?.[hrid]?.sellPrice) || 0 : 0;
        const market = afterSaleTax(quote(hrid, atLevel, 'sell'));
        const value = Math.max(vendor, market);
        return value > 0
            ? value
            : gameData?.itemDetailMap?.[hrid] && gameData.itemDetailMap[hrid].isTradable !== true
              ? 0
              : null;
    };
    const hrids = new Set(
        [itemHrid, recipe?.upgradeItemHrid, ...removedPieces(candidate).map((piece) => piece.hrid)].filter(Boolean)
    );
    // A locked Equipment Watch card claims the copy its route starts from: it is this same target's here. A card being
    // costed leaves every card's claim out, since a copy two of them want is settled where they claim it
    const cards = candidate.forCard
        ? Object.keys(allReservations()).filter((owner) => owner.startsWith(CARD_OWNERS))
        : [cardOwner(targetKey(itemHrid, level))];
    const copies = [];
    for (const hrid of hrids) {
        const marked = markTakenCopies(
            heldCopies(
                hrid,
                inventory.filter((item) => item.itemLocationHrid !== '/item_locations/market_listing')
            ),
            hrid,
            candidate
        );
        // A copy marked Favorite or Lock, or spoken for by another plan, is not spent on an enhanced target
        const bagAt = (at) =>
            marked.reduce((sum, copy) => sum + (copy.level === at && !copy.equipped ? copy.weight || 1 : 0), 0);
        const spokenFor = (copy) => {
            if (copy.equipped || (hrid !== recipe?.upgradeItemHrid && hrid !== itemHrid)) return false;
            // Missing Materials, opened from this very row, claims the base it is about to use
            const reserved = reservedElsewhere(hrid, copy.level, { excludeOwner: ['missingMats', ...cards] });
            return reserved > 0 && bagAt(copy.level) <= reserved;
        };
        const isKept = (copy) =>
            Boolean(
                dataManager.isItemFavorite?.(hrid, copy.level) ||
                dataManager.isItemLocked?.(hrid, copy.level) ||
                spokenFor(copy)
            );
        for (const [index, copy] of marked.entries()) {
            copies.push({
                id: `${hrid}:${index}`,
                itemHrid: hrid,
                level: copy.level,
                sale: sale(hrid, copy.level),
                taken: copy.taken,
                // Where the copy sits, so shopping can count a worn base where it is
                location: copy.location,
                // An equipped item not replaced by this candidate must stay equipped.
                usable: !copy.equipped || copy.taken,
                kept: isKept(copy),
            });
        }
    }
    // A simulated future piece is not proof of a physical copy. Do not invent
    // its sale or allow it to become a second input beside the real inventory.
    if (
        removedPieces(candidate).some(
            (piece) => !copies.some((copy) => copy.taken && copy.itemHrid === piece.hrid && copy.level === piece.level)
        )
    )
        return { unsupported: 'The simulated replaced copy is not verified in local inventory.' };
    // The shared routes read the order book only. A custom price the advisor honors on anything the routes
    // buy or sell would be silently dropped, so such a row keeps the advisor quote. An enhanced base of a
    // craft that keeps part of the level is the exception: `buy` reads its price at the level, custom included
    const customed =
        // Every rung a Mirror build may buy, as well as the target itself
        Array.from({ length: level + 1 }, (_, at) => at).some((at) => getCustomPrice(itemHrid, at, 'buy') !== null) ||
        getCustomPrice(MIRROR_ITEM_HRID, 0, 'buy') !== null ||
        (recipe?.inputItems || []).some((input) => getCustomPrice(input.itemHrid, 0, 'buy') !== null) ||
        (recipe?.upgradeItemHrid &&
            [0, recipe.retainAllEnhancement ? level : 0].some(
                (at) => getCustomPrice(recipe.upgradeItemHrid, at, 'buy') !== null
            )) ||
        copies.some((copy) => getCustomPrice(copy.itemHrid, copy.level, 'sell') !== null);
    if (customed) return { unsupported: 'A custom price applies, and the shared routes read the market only.' };
    const context = {
        target: { itemHrid, level },
        recipe,
        copies,
        sellIds: copies.filter((copy) => copy.taken).map((copy) => copy.id),
        eligibility: action ? actionStartEligibility(action) : { status: 'unknown' },
        // No market: only a base already held, or crafted, can be crafted from
        canBuyBase: !cannotBuy(),
        preference: config.getSettingValue('equipmentWatch_routePreference', 'auto'),
        notes: itemHrid.endsWith('_refined')
            ? ['Refined Mirror paths remain in the existing advisor quote; this comparison covers Buy and Craft.']
            : [
                  'Mirror comparison uses listed input levels; enhancement/craft-built inputs remain in the original advisor quote.',
              ],
    };
    const planner = craftingPlanCalculator()?.planListCrafts;
    const complete = (node) =>
        node &&
        Number.isFinite(node.totalCost) &&
        !(node.strategy === 'buy' && node.itemHrid !== '/items/coin' && !(node.buyPrice > 0)) &&
        (node.children || []).every(complete);
    const planned = (roots, baseOf = null) =>
        planner(roots, {
            mode: config.getSettingValue('profitCalc_pricingMode', 'hybrid'),
            // Crafting instead of buying has to save more than the time it takes is worth, as in the crafting plan
            timeCostPerHour: Math.max(0, Number(config.getSetting('actionPanel_craftingPlanGoldPerHour')) || 0),
            // Nothing can be bought: whatever can be started is crafted, whatever it costs
            craftOnly: cannotBuy(),
            accountForQueue: !config.getSetting('actions_missingMaterialsButton_ignoreQueue'),
            baseOf,
            craftDepth,
        }).map((plan) => {
            // Keep the executable plan's choices. Only an unpriced buy leaf can
            // hide a blocked recipe; revaluing the whole tree could invent a
            // blocker for a different intermediate the plan can simply buy.
            const checks = [craftPlanEligibility(plan)];
            const missingLeaves = (node) => {
                if (!node) return;
                if (node.strategy === 'buy') {
                    if (node.itemHrid !== '/items/coin' && !(node.buyPrice > 0)) {
                        const producer = findProducingAction(node.itemHrid, {
                            actionDetailMap: gameData.actionDetailMap,
                        });
                        if (producer?.action) checks.push(actionStartEligibility(producer.action));
                    }
                    return;
                }
                for (const child of node.children || []) missingLeaves(child);
            };
            if (!complete(plan)) missingLeaves(plan);
            return {
                cost: complete(plan) ? planCoins(plan) : null,
                eligibility: combineCraftEligibility(checks),
                // Bought as it stands, not crafted from its own inputs: only then does buying it match the cost
                bought: plan?.strategy === 'buy',
                // Otherwise how it is made, for a list that buys what the plan does
                crafts: complete(plan) ? plannedCrafts(plan) : null,
                bill: complete(plan) ? plannedPurchases(plan) : [],
            };
        });
    // The recipe's materials are one plan, as the list that follows it makes each item one way
    const inputRoots = (recipe?.inputItems || []).map((input) => [input.itemHrid, input.count]);
    let inputPlans = null;
    const material = (hrid, count) => {
        if (planner) {
            const index = inputRoots.findIndex(([itemHrid, units]) => itemHrid === hrid && units === count);
            if (index < 0) return planned([[hrid, count]])[0];
            inputPlans ||= planned(inputRoots);
            return inputPlans[index];
        }
        const price = hrid === '/items/coin' ? 1 : buy(hrid, 0);
        return { cost: price === null ? null : price * count, eligibility: { status: 'available' }, bought: true };
    };
    const services = {
        buy,
        listed,
        material,
        // Crafted by the same rule as any material, in one plan with them. The planner buys what the player cannot make,
        // and without it there is no recipe to price: no fresh base then
        freshBase: (hrid) => {
            const materials = planner ? planned([...inputRoots, [hrid, 1]], recipe.actionHrid) : null;
            const made = materials?.pop();
            return made && !made.bought ? { ...made, materials } : null;
        },
        combineEligibility: combineCraftEligibility,
        enhance: (hrid, from, to) => calculateDirectEnhancementCost(hrid, from, to, gameData),
        // Whether the row's Enhance button would open this very copy: it picks one itself, and never a worn one
        opensCopy: (copy) => {
            const opened = enhanceHandoffCopy(itemHrid, level, inventory);
            return Boolean(opened) && !opened.substitute && opened.level === copy.level;
        },
        mirror: itemHrid.endsWith('_refined')
            ? null
            : () => {
                  const held = copies
                      .filter((copy) => copy.itemHrid === itemHrid && copy.usable && copy.sale !== null)
                      .map((copy) => ({
                          level: copy.level,
                          forfeit: copy.sale,
                          piece: { hrid: itemHrid, level: copy.level, id: copy.id },
                      }));
                  const build = resolveMirrorBase(itemHrid, level, gameData, {
                      held,
                      compareOnly: true,
                      // A legacy production estimate says nothing about whether its
                      // recipe can start. Restrict this comparison to listed leaves;
                      // recursive Mirror/Blessed Tea arithmetic remains the same.
                      directPrice: (atLevel) => ({ price: buy(itemHrid, atLevel), source: 'market' }),
                  });
                  return build
                      ? {
                            gross: build.baseCost,
                            consumed: build.consumed,
                            mirrorCount: build.mirrorCount,
                            boughtCopies: build.boughtCopies,
                        }
                      : null;
              },
    };
    return { context, services };
}

/**
 * A bill with one line per item and level: a material both the recipe and its crafted base use is one purchase.
 * @param {Array<Object>|undefined} lines - Bill lines
 * @returns {Array<Object>}
 */
function mergedBill(lines) {
    const merged = new Map();
    for (const line of lines || []) {
        const key = `${line.itemHrid}|${line.enhancementLevel || 0}`;
        const held = merged.get(key);
        if (held) held.count += line.count;
        else merged.set(key, { ...line });
    }
    return [...merged.values()];
}

/**
 * What the row's shopping actions would do on each shared route, and why a route cannot be shopped.
 *
 * Buy opens the target's own listing, which is what an ordinary row's Market button already does. Craft
 * opens the craft's missing materials, which only matches the cost when the recipe is known to start (an input the
 * plan crafts is counted down to what it is made from), and the base is either none or bought at
 * its level with no usable copy of that level held (the missing-materials count would take a held copy as
 * the base the cost bought), or crafted for an enhanced target with no +0 held (the count buys what its plan
 * does), or a held bag copy already at the recipe's level (the count takes it as the base,
 * as the route does; one needing an enhance first is refused). A Mirror build buys its listed fresh copies and the mirrors; the held copies
 * it uses stay owned.
 *
 * A craft for an enhanced target (`landing`) shops the same way, with the base at the level it was priced at.
 * The enhance that may follow is not on the list: what it needs depends on where the craft lands.
 *
 * A lower copy to enhance (`enhance`) buys that one copy at its level. A held one buys nothing: the row's Enhance
 * button opens it, so it is followed only when that button would pick the very copy the route was priced from.
 * @param {Object} compared - From `compareAdvisorAcquisition`
 * @param {Object} context - The comparison context (recipe, copies, target)
 * @returns {{follow: Object, followReason: Object}} Per route id: the shopping it maps to, or why none
 */
function sharedRouteShopping(compared, context) {
    const follow = { buy: { kind: 'buy' } };
    const followReason = {};
    const craft = (compared.routes || []).find((route) => route.id === 'craft');
    if (craft) {
        const { recipe, target, copies } = context;
        // A base crafted for an enhanced target, whose plan the missing-materials count can follow
        const madeFresh = craft.baseAcquisition === 'craft' && Boolean(craft.landing && craft.baseCrafts);
        const baseHeld =
            (craft.baseAcquisition === 'buy' || madeFresh) &&
            copies.some(
                (copy) =>
                    copy.itemHrid === recipe?.upgradeItemHrid &&
                    copy.level === craft.upgradeBaseLevel &&
                    copy.usable !== false
            );
        // A held copy the craft spends as its base. Shopping can follow it only when that bag copy already
        // stands at the level the recipe asks for: the missing-materials count then takes the held copy as
        // the base (so it is not bought) and there is no enhance run to cost
        const needsLevel = craft.landing ? craft.upgradeBaseLevel : recipe?.retainAllEnhancement ? target.level : 0;
        const ownedCopy =
            craft.baseAcquisition === 'owned'
                ? copies.find((copy) => (craft.consumed || []).some((use) => use.id === copy.id))
                : null;
        let ownedReason = null;
        if (craft.baseAcquisition === 'owned') {
            if (!ownedCopy) ownedReason = 'It prepares a base the shopping cannot follow yet.';
            else if (ownedCopy.taken && !ownedCopy.location)
                ownedReason = 'It spends the worn piece it replaces, which the shopping cannot count.';
            else if (ownedCopy.level < needsLevel)
                ownedReason = 'It enhances your held base first, which the shopping cannot do yet.';
            else if (ownedCopy.level > needsLevel)
                ownedReason = 'It spends a held base above the level the recipe asks for.';
        }
        let base = null;
        if (ownedCopy)
            base = {
                kind: 'owned',
                itemHrid: recipe.upgradeItemHrid,
                startLevel: needsLevel,
                targetLevel: needsLevel,
                sourceLocation: ownedCopy.location || '/item_locations/inventory',
            };
        else if (craft.baseAcquisition === 'buy' || madeFresh)
            base = {
                kind: craft.baseAcquisition,
                itemHrid: recipe.upgradeItemHrid,
                startLevel: craft.upgradeBaseLevel || 0,
                targetLevel: craft.upgradeBaseLevel || 0,
                ...(madeFresh ? { baseCrafts: craft.baseCrafts } : {}),
                ...((madeFresh || craft.inputCrafts) && craft.landing?.finish > 0 ? { enhanceTo: target.level } : {}),
            };
        const shopped = withInputCrafts(base, craft.inputCrafts);
        if (craft.eligibility?.status !== 'available') followReason.craft = NOT_STARTABLE_REASON;
        else if (craft.baseAcquisition === 'craft' && !madeFresh) followReason.craft = FRESH_BASE_REASON;
        else if (ownedReason) followReason.craft = ownedReason;
        else if (craft.baseAcquisition !== 'none' && craft.baseAcquisition !== 'buy' && !ownedCopy && !madeFresh)
            followReason.craft = 'It prepares a base the shopping cannot follow yet.';
        else if (baseHeld) followReason.craft = HELD_COPY_REASON;
        else if (!recipe?.actionHrid) followReason.craft = 'The recipe is not known.';
        else
            follow.craft = {
                kind: 'craft',
                actionHrid: recipe.actionHrid,
                upgradeItemLevel: ownedCopy ? needsLevel : craft.upgradeBaseLevel || 0,
                // The route spends a held copy as its base: say so, and where it is held (a worn base the row
                // replaces is not in the bag), so the count takes it as the base, and a copy gone since (sold,
                // used, reserved) reads as the route being out of date instead of a base to buy
                ...(shopped ? { upgradeBaseAcquisition: shopped } : {}),
                // Whole units to buy for one target, for a list that cannot ask the action panel
                bill: mergedBill(craft.materialBill).map((line) => ({
                    itemHrid: line.itemHrid,
                    enhancementLevel: line.enhancementLevel || 0,
                    count: Math.max(1, Math.ceil(line.count - 1e-9)),
                })),
                target: { itemHrid: target.itemHrid, level: target.level },
            };
    }
    const lower = (compared.routes || []).find((route) => route.id === 'enhance');
    if (lower) {
        const { itemHrid, level } = context.target;
        const owned = lower.baseAcquisition === 'owned';
        if (lower.ambiguous) followReason.enhance = owned ? OTHER_COPY_REASON : HELD_COPY_REASON;
        else
            follow.enhance = {
                kind: 'enhance',
                owned,
                fromLevel: lower.fromLevel,
                bill: owned ? [] : [{ itemHrid, enhancementLevel: lower.fromLevel, count: 1 }],
                target: { itemHrid, level },
            };
    }
    const mirror = (compared.routes || []).find((route) => route.id === 'mirror');
    if (mirror) {
        if (!Array.isArray(mirror.boughtCopies) || !(mirror.mirrorCount > 0))
            followReason.mirror = 'Its shopping list is not known.';
        else
            follow.mirror = {
                kind: 'mirror',
                bill: [
                    { itemHrid: MIRROR_ITEM_HRID, enhancementLevel: 0, count: mirrorsToBuy(mirror.mirrorCount) },
                    ...mirror.boughtCopies.map((line) => ({
                        itemHrid: line.itemHrid,
                        enhancementLevel: line.enhancementLevel || 0,
                        count: Math.max(1, Math.ceil(line.count - 1e-9)),
                    })),
                ],
            };
    }
    return { follow, followReason };
}

/**
 * `explainUpgradeCost` at whatever sell tax is in force.
 * @param {Object} candidate - Upgrade candidate
 * @param {Object} gameData - Game data payload
 * @param {boolean} isSelf - Whether the row is the live character's
 * @returns {Object}
 */
function explainUpgradeCostAtTax(candidate, gameData, isSelf) {
    const detail = explainUpgradeCostRoutes(candidate, gameData, isSelf);
    if (detail.net == null) return detail;
    const freed = freedPiecesCredit(candidate, detail.net);
    if (!freed.entries.length) return detail;
    const nameOf = (hrid) => gameData?.itemDetailMap?.[hrid]?.name || hrid?.split('/').pop().replace(/_/g, ' ') || '?';
    return {
        ...detail,
        credits: [
            ...(detail.credits || []),
            ...freed.entries.map((entry) => ({
                hrid: entry.hrid,
                name: nameOf(entry.hrid),
                enhancementLevel: entry.enhancementLevel,
                price: entry.price,
                ...(entry.noSalePrice ? { noSalePrice: true } : {}),
                ...(entry.noBuyers ? { noBuyers: true } : {}),
            })),
        ],
        credit: (detail.credit || 0) + freed.credit,
        net: detail.net - freed.credit,
        creditApplied: true,
        ...(freed.capped ? { freedCreditCapped: true, freedRawCredit: freed.rawCredit } : {}),
    };
}

/**
 * {@link explainUpgradeCost} before the resale of the pieces an enhancement row frees.
 * @param {Object} candidate - Upgrade candidate
 * @param {Object} gameData - Game data payload
 * @param {boolean} isSelf - Whether the row is the live character's
 * @returns {Object} The breakdown
 */
function explainUpgradeCostRoutes(candidate, gameData, isSelf) {
    const detail = explainUpgradeCostWithoutMirror(candidate, gameData, isSelf);
    const mirror = enhancementMirrorRoute(candidate, gameData, isSelf);
    if (!mirror || !(detail.net == null || mirror.net < detail.net)) return detail;
    const name = gameData?.itemDetailMap?.[candidate.currentHrid]?.name || candidate.currentHrid.split('/').pop();
    const forgone = forgoneSales(mirror.consumed, () => name);
    const worn = candidate.currentLevel || 0;
    const wornFlags =
        consumedShare(mirror.consumed, candidate.currentHrid, worn) < 1 ? unsoldFlags(candidate.currentHrid, worn) : {};
    return {
        buys: [
            {
                hrid: candidate.currentHrid,
                name,
                enhancementLevel: candidate.upgradeLevel,
                price: mirror.baseCost,
                source: 'mirror',
            },
        ],
        credits:
            mirror.credit > 0
                ? [
                      {
                          hrid: candidate.currentHrid,
                          name,
                          enhancementLevel: candidate.currentLevel || 0,
                          price: mirror.credit,
                          rawPrice: mirror.rawCredit,
                      },
                  ]
                : wornFlags.noBuyers
                  ? [{ hrid: candidate.currentHrid, name, enhancementLevel: worn, price: 0, ...wornFlags }]
                  : [],
        gross: mirror.baseCost,
        credit: mirror.credit,
        net: mirror.net,
        unpriced: [],
        creditApplied: mirror.credit > 0,
        ...(mirror.capped ? { creditCapped: true, rawCredit: mirror.rawCredit } : {}),
        ...(forgone.length ? { forgone } : {}),
        source: 'mirror',
        enhanceSource: describeEnhancementSource(enhancementSweepParams(candidate.currentHrid)),
        ladder: {
            fromLevel: candidate.upgradeLevel - 1,
            toLevel: candidate.upgradeLevel,
            fresh: false,
            alreadyHeld: false,
            fromEquipped: false,
            isSelf: Boolean(isSelf),
            baseCost: 0,
            mirror: {
                mirrorPrice: mirror.mirrorPrice,
                heldLevels: mirror.heldLevels,
                mirrorCount: mirror.mirrorCount,
                ...(mirror.claimedForfeit > 0 ? { claimedForfeit: mirror.claimedForfeit } : {}),
            },
        },
    };
}

/**
 * {@link explainUpgradeCost} without the mirror comparison on enhancement rows.
 * @param {Object} candidate - Upgrade candidate
 * @param {Object} gameData - Game data payload
 * @param {boolean} isSelf - Whether the row is the live character's
 * @returns {Object} The breakdown
 */
function explainUpgradeCostWithoutMirror(candidate, gameData, isSelf) {
    if (isTalismanCandidate(candidate)) {
        const talisman = talismanCostDetail(candidate);
        // Unpriced stays null, never 0: a reroll nothing prices is not a free one
        const net = isFreeTalismanRow(candidate) ? 0 : (candidate.cost ?? null);
        return {
            buys: [],
            credits: [],
            gross: net,
            credit: 0,
            net,
            unpriced: talisman.unpriced || [],
            creditApplied: false,
            source: 'talisman',
            ...talisman,
        };
    }
    if (candidate.abilityOrder) {
        return { buys: [], credits: [], gross: 0, credit: 0, net: 0, unpriced: [], creditApplied: false, source: null };
    }
    if (ABILITY_CANDIDATE_TYPES.has(candidate.type)) return explainAbilityCandidateCost(candidate, gameData, isSelf);
    if (candidate.type === 'guild_shrine') return explainGuildShrineCost(candidate);
    if (candidate.type === 'drink') {
        return {
            buys: [],
            credits: [],
            gross: 0,
            credit: 0,
            net: 0,
            unpriced: [],
            creditApplied: false,
            source: 'ongoing',
        };
    }
    if (candidate.type === 'house') {
        // Coins at face value plus materials at their buy price — a build cost,
        // not a listing for the room
        const total = calculateHouseUpgradeCost(candidate, gameData);
        // The bundle names the rooms whose bill could not be priced, so the row says what is missing
        const unpriced = Array.isArray(candidate.rooms)
            ? candidate.rooms
                  .filter((room) => calculateHouseUpgradeCost(room, gameData) == null)
                  .map((room) => room.roomName || room.roomHrid)
            : [];
        return {
            buys: [],
            credits: [],
            gross: total,
            credit: 0,
            net: total,
            unpriced,
            creditApplied: false,
            source: total == null ? null : 'craft',
        };
    }

    const nameOf = (hrid) => gameData?.itemDetailMap?.[hrid]?.name || hrid?.split('/').pop().replace(/_/g, ' ') || '?';

    if (candidate.type === 'enhancement' && isSelfEnhancedItem(candidate.currentHrid, gameData?.itemDetailMap)) {
        const { price, source, enhanceSource, ladder } = resolveSelfEnhancePrice(
            candidate.currentHrid,
            candidate.upgradeLevel,
            gameData,
            { isSelf, candidate }
        );
        return {
            buys: [],
            credits: [],
            gross: price,
            credit: 0,
            net: price,
            unpriced: price == null ? [nameOf(candidate.currentHrid)] : [],
            creditApplied: false,
            source,
            enhanceSource: enhanceSource || null,
            enhancementPath: true,
            // Never listed, so there is no ask for a watch to aim at
            targetAsk: null,
            ladder,
        };
    }

    if (candidate.type === 'enhancement') {
        const upgraded = getItemPrices(candidate.currentHrid, candidate.upgradeLevel);
        const { trade, directCost } = chooseEnhancementRoute(candidate, gameData);
        if (trade) {
            const name = nameOf(candidate.currentHrid);
            const { buy, proceeds, credit, capped } = trade;
            return {
                buys: [
                    {
                        hrid: candidate.currentHrid,
                        name,
                        enhancementLevel: candidate.upgradeLevel,
                        price: buy,
                        source: 'market',
                    },
                ],
                credits: [
                    {
                        hrid: candidate.currentHrid,
                        name,
                        enhancementLevel: candidate.currentLevel,
                        price: credit,
                        rawPrice: proceeds,
                        grossPrice: trade.grossSell,
                        ...(trade.noBuyers ? { noSalePrice: true, noBuyers: true } : {}),
                    },
                ],
                gross: buy,
                credit,
                net: buy - credit,
                unpriced: [],
                creditApplied: true,
                // The current level's after-tax proceeds outbid the target's buy price and were cut down to it;
                // `rawCredit` is those proceeds, `rawBid` the sell-side price they came from
                creditCapped: capped,
                rawCredit: proceeds,
                rawBid: trade.grossSell,
                source: 'market',
                enhanceSource: null,
            };
        } else {
            const cost = directCost;
            return {
                buys: [],
                credits: [],
                gross: cost,
                credit: 0,
                net: cost,
                unpriced: cost == null ? [nameOf(candidate.currentHrid)] : [],
                creditApplied: false,
                source: 'sim',
                enhanceSource: describeEnhancementSource(enhancementSweepParams(candidate.currentHrid)),
                enhancementPath: true,
                targetAsk: upgraded?.ask > 0 ? upgraded.ask : null,
            };
        }
    }

    const buys = [];
    const refineConsumed = [];
    // Worn pieces a mirror build spends as inputs: the sale each gives up, for the breakdown
    const mirrorConsumed = [];
    const noteConsumed = (consumed, ladder) => {
        if (ladder?.mirror || ladder?.refine?.mirror) mirrorConsumed.push(...(consumed || []));
    };
    if (candidate.addedSlots) {
        for (const item of Object.values(candidate.addedSlots)) {
            const { price, source, enhanceSource, ladder, consumed, refineQuote } = resolveUpgradeBuyPrice(
                item.hrid,
                item.enhancementLevel || 0,
                gameData,
                { isSelf, candidate }
            );
            refineConsumed.push(...(consumed || []));
            noteConsumed(consumed, ladder);
            buys.push({
                hrid: item.hrid,
                name: nameOf(item.hrid),
                enhancementLevel: item.enhancementLevel || 0,
                price,
                source,
                enhanceSource,
                ...(ladder ? { ladder } : {}),
                ...(refineQuote ? { refineQuote } : {}),
                ...(source === 'owned' ? { owned: true } : {}),
            });
        }
    } else if (candidate.upgradeHrid) {
        const { price, source, enhanceSource, ladder, consumed, refineQuote } = resolveUpgradeBuyPrice(
            candidate.upgradeHrid,
            candidate.upgradeLevel || 0,
            gameData,
            { isSelf, candidate }
        );
        refineConsumed.push(...(consumed || []));
        noteConsumed(consumed, ladder);
        buys.push({
            hrid: candidate.upgradeHrid,
            name: nameOf(candidate.upgradeHrid),
            enhancementLevel: candidate.upgradeLevel || 0,
            price,
            source,
            enhanceSource,
            ...(ladder ? { ladder } : {}),
            ...(refineQuote ? { refineQuote } : {}),
        });
    }

    const removed =
        candidate.removedItems ||
        (candidate.currentHrid ? [{ hrid: candidate.currentHrid, enhancementLevel: candidate.currentLevel || 0 }] : []);
    const credits = removed.map((item) => ({
        hrid: item.hrid,
        name: nameOf(item.hrid),
        enhancementLevel: item.enhancementLevel || 0,
        price:
            (1 - consumedShare(refineConsumed, item.hrid, item.enhancementLevel || 0)) *
            sellValue(item.hrid, item.enhancementLevel || 0),
        ...unsoldFlags(item.hrid, item.enhancementLevel || 0),
    }));

    const unpriced = buys.filter((buy) => buy.price === null).map((buy) => buy.name);
    const gross = unpriced.length > 0 ? null : buys.reduce((sum, buy) => sum + buy.price, 0);
    const rawCredit = credits.reduce((sum, entry) => sum + entry.price, 0);
    const credit =
        gross === null
            ? rawCredit
            : cappedResale(
                  rawCredit,
                  gross,
                  buys.some((b) => isBuiltRoute(b.source))
              );
    // A built route holds the resale to its spend. Say so the way the market route does, so a row cut
    // to nothing reads as capped rather than as genuinely free, and each line shows its share of the cut
    const creditCapped = credit < rawCredit;
    const shownCredits = creditCapped
        ? credits.map((entry) => ({ ...entry, price: (entry.price * credit) / rawCredit, rawPrice: entry.price }))
        : credits;

    // Whose enhancing stats a sweep behind this figure ran on. A total is as
    // shaky as its shakiest part, so the first sweep found stands for the row
    const enhanceSource = buys.find((buy) => buy.enhanceSource)?.enhanceSource || null;
    // A copy already owned buys nothing, so it does not decide the basis of the pieces that are bought
    // `owned` ranks strongest, so a copy already owned never decides the basis of the pieces that are bought
    const source = weakestCostSource(buys.map((buy) => buy.source));
    const forgone = forgoneSales(mirrorConsumed, nameOf);

    return {
        buys,
        credits: shownCredits,
        ...(forgone.length ? { forgone } : {}),
        gross,
        credit,
        ...(creditCapped ? { creditCapped, rawCredit } : {}),
        enhanceSource,
        // The ladder behind a single self-enhanced piece, so the row can say
        // "enhance from +X to +N" rather than "buys"
        ladder: buys.length === 1 ? buys[0].ladder || null : null,
        // Not floored at zero: see calculateUpgradeCost. A swap whose resale
        // beats its purchase hands gold back, and the breakdown says so
        net: gross === null ? null : gross - credit,
        unpriced,
        // Set by the lab analysis when replaced gear is kept rather than sold
        creditApplied: credits.length > 0,
        source: unpriced.length > 0 ? null : source,
    };
}

/**
 * The candidates an analysis of one player measures: every mode's generated set, plus the caller's named extras.
 * One definition for the run and for the up-front count, so the two cannot drift apart.
 * @param {Object} params - The `runUpgradeAnalysis` params
 * @param {Object} playerDTO - The analysed player's DTO
 * @param {Object} gameData - Game data payload
 * @param {boolean} isSelf - Whether that player is the live character
 * @returns {{candidateModes: string[], candidates: Array<Object>}}
 */
function buildAnalysisCandidates(params, playerDTO, gameData, isSelf, unlearnable = null) {
    const {
        playerDTOs,
        communityBuffs,
        upgradeModes,
        upgradeMode,
        abilityLevelType,
        abilityTargetLevel,
        abilitySteps = 1,
        enhancementSteps = 1,
        enhancementStepKind = 'breakpoints',
        houseSteps = 1,
        houseNonCombatBundle = false,
        guildShrineSteps = 1,
        combatLevelType = 'increment',
        combatLevelBoost,
        combatLevelSteps = 1,
        skipBackSlot,
        combatLevelTargets,
        abilityTargets,
        houseTargetLevel = 0,
        houseTargets = null,
        guildShrineTargetLevel = 0,
        guildShrineTargets = null,
        guildShrineCapToGuild = false,
        communityBuffTargetLevel = 0,
        auraSwapsOnly = false,
        extraCandidates = [],
        talismanInputs = null,
    } = params;
    const skipSkillingRooms = config.getSetting('combatSim_upgradeSkipSkillingRooms') === true;
    const candidateModes = resolveCandidateModes(upgradeModes, upgradeMode);
    const candidates = candidateModes.flatMap((mode) =>
        generateCandidates(
            playerDTO,
            gameData,
            mode,
            abilityTargetLevel,
            abilityLevelType,
            skipBackSlot,
            combatLevelTargets,
            abilityTargets,
            houseTargetLevel,
            houseTargets,
            communityBuffs,
            guildShrineTargetLevel,
            // Keep the paired guild-shrine fields together; a source guard enforces this invariant.
            // prettier-ignore
            { auraSwapsOnly, communityBuffTargetLevel, guildShrineTargets, guildShrineCapToGuild, isSelf, playerCount: playerDTOs.length, skipSkillingRooms, abilitySteps, combatLevelType, combatLevelBoost, combatLevelSteps, houseSteps, guildShrineSteps, enhancementSteps, enhancementStepKind, houseNonCombatBundle, unlearnable }
        )
    );
    // Candidates the caller asked for by name, alongside whatever the mode
    // generated. This is how one specific thing — "what would the Critical Aura
    // do for me" — gets ranked against the upgrades you were already weighing,
    // rather than becoming a change applied to all of them.
    // Talismans are the live character's own: a spare owned talisman in a belt slot, and the best next rerolls of
    // the worn ones. Generated here, not in `generateCandidates`, so the run and the pre-run counts see the same list
    if (candidateModes.includes('talisman')) {
        candidates.push(...generateTalismanCandidates(playerDTO, gameData, talismanInputs, { isSelf }));
    }
    const already = new Set(candidates.map(candidateAssignmentKey));
    for (const candidate of extraCandidates) {
        const key = candidateAssignmentKey(candidate);
        if (already.has(key)) continue;
        already.add(key);
        candidates.push(candidate);
    }
    return { candidateModes, candidates };
}

/**
 * How many simulations an analysis of one player will start before any close-call re-sims: the baseline, one per
 * candidate, two more for each combat level (its XP-rate sims) and the food search. The figure the run's own
 * progress bar opens with.
 * @param {Object} params - The `runUpgradeAnalysis` params (`playerDTOs`, `playerIndex`, `selfHrid`, the modes and targets)
 * @param {Object} [options]
 * @param {Object} [options.gameData] - The game data the run reads (the test-server rules overlay's, when asked for)
 * @returns {number}
 */
export function estimateUpgradeSims(params, options = {}) {
    const gameData = options.gameData ?? buildGameDataPayload();
    if (!gameData) return 0;
    const playerDTO = params.playerDTOs[params.playerIndex];
    const isSelf = params.selfHrid != null && playerDTO.hrid === params.selfHrid;
    const { candidates } = buildAnalysisCandidates(params, playerDTO, gameData, isSelf);
    const combatLevelCount = candidates.filter((c) => c.type === 'combat_level').length;
    const foodSimCount = params.optimizeFood ? estimateFoodSimCount(gameData, playerDTO.food) : 0;
    // Reroll targets are worked out by the Upgrade tab before a run; a count before that expects up to three per worn one
    const wantsTalismans = resolveCandidateModes(params.upgradeModes, params.upgradeMode).includes('talisman');
    const talismanPending = isSelf && wantsTalismans ? pendingRerollEstimate(params.talismanInputs) : 0;
    return candidates.length + combatLevelCount * 2 + foodSimCount + talismanPending + 1;
}

/**
 * What a candidate would be priced from that costs something else on the test server, by name: empty on live rules.
 *
 * A run on the test-server rules overlay is priced on the live market from the live recipes (there is no test
 * market), which is the right figure only for what the two games share. `testRulesPreview.costDivergent` lists
 * what they do not (see `costDivergentHrids`): a candidate that involves one of them, or reads a table that
 * differs, is left unpriced. The overlay without that list is treated as everything differing, never as nothing.
 *
 * @param {Object} candidate - A generated candidate
 * @param {Object} gameData - The run's payload
 * @returns {string[]} Names of what has no live figure
 */
export function testRulesUnpricedNames(candidate, gameData) {
    const preview = gameData?.testRulesPreview;
    if (!preview) return [];
    const divergent = preview.costDivergent;
    const nameOf = (hrid) =>
        gameData?.itemDetailMap?.[hrid]?.name ||
        gameData?.abilityDetailMap?.[hrid]?.name ||
        gameData?.houseRoomDetailMap?.[hrid]?.name ||
        String(hrid).split('/').pop().replace(/_/g, ' ');
    // Free by design or never a purchase: nothing is bought, so there is no figure to be wrong
    if (candidate.abilityOrder || candidate.type === 'combat_level' || candidate.type === 'scroll') return [];
    // Orbs, owned talismans and a belt already held are not priced from the item recipes the test-server overlay
    // changes. A tried belt that would be bought is
    if (isTalismanCandidate(candidate)) {
        const belt = candidate.talismanBelt;
        if (!belt || isFreeTalismanRow(candidate)) return [];
        if (!(divergent instanceof Set)) return ['the test-server data'];
        // New talismans are bought as cores too; a held belt is not bought again
        const held = belt.kind === 'bag' || belt.kind === 'worn';
        const bought = [...(held ? [] : [belt.hrid]), ...(candidate.newTalismans?.coreHrids || [])];
        return bought.filter((hrid) => divergent.has(hrid)).map(nameOf);
    }
    if (!(divergent instanceof Set)) return ['the test-server data'];
    const hrids = new Set();
    const add = (hrid) => {
        if (typeof hrid === 'string' && hrid) hrids.add(hrid);
    };
    add(candidate.currentHrid);
    add(candidate.upgradeHrid);
    for (const item of Object.values(candidate.addedSlots || {})) add(item?.hrid);
    add(candidate.roomHrid);
    for (const room of candidate.rooms || []) add(room?.roomHrid);
    const abilityHrid = ABILITY_CANDIDATE_TYPES.has(candidate.type) ? candidate.upgradeHrid : null;
    if (abilityHrid) {
        // An ability is bought as its book, which the cost reads by this name (ability-cost-calculator.js)
        add(abilityHrid.replace('/abilities/', '/items/'));
        hrids.add('*ability-levels');
    }
    if (candidate.type === 'guild_shrine') hrids.add('*guild-shrine');
    // A drink is drunk, not bought, but the one the test server adds has no live price to count against the profit
    const names = [...hrids]
        .filter((hrid) => divergent.has(hrid))
        .map((hrid) => (hrid.startsWith('*') ? 'the test-server data' : nameOf(hrid)));
    return [...new Set(names)];
}

/**
 * Under test-server rules: the names of every item a cost actually buys or credits (enhancement materials, protection,
 * refine inputs, the mirror's base, the route's ladder) that costs something else on the test server. The
 * candidate's own hrids are checked by `testRulesUnpricedNames`; this reads what the cost breakdown went on to use.
 *
 * @param {Object|null} costDetail - `explainUpgradeCost` output
 * @param {Object} gameData - The run's payload
 * @returns {string[]} Names of what has no live figure
 */
export function testRulesCostDetailNames(costDetail, gameData) {
    const divergent = gameData?.testRulesPreview?.costDivergent;
    if (!costDetail || !(divergent instanceof Set)) return [];
    const found = new Set();
    const seen = new Set();
    const walk = (value, depth) => {
        if (depth > 8 || value == null) return;
        if (typeof value === 'string') {
            if (value.startsWith('/items/') && divergent.has(value)) found.add(value);
            return;
        }
        if (typeof value !== 'object' || seen.has(value)) return;
        seen.add(value);
        for (const inner of Array.isArray(value) ? value : Object.values(value)) walk(inner, depth + 1);
    };
    walk(costDetail.buys, 0);
    walk(costDetail.credits, 0);
    return [...found].map((hrid) => gameData?.itemDetailMap?.[hrid]?.name || hrid.split('/').pop().replace(/_/g, ' '));
}

/** How long a search works out which options are the same fight before it lets the page run */
const KEY_SLICE_MS = 30;

/** Where the close-call rounds' seeds start among the ones derived from a search's own (the food search's start at 1000) */
const RESIM_SEED_INDEX = 3000;

/**
 * Run the full upgrade analysis: baseline sim + one sim per candidate.
 * @param {Object} params - { playerDTOs, playerIndex, selfHrid, zoneHrid, difficultyTier, hours, communityBuffs,
 *   upgradeModes, upgradeMode, abilityLevelType, abilityTargetLevel, abilitySteps (levels offered per ability in the
 *   +Levels and Next-multiple modes, default 1), combatLevelType ('increment' | 'next_multiple'),
 *   combatLevelBoost (the Combat Lv +N or multiple; unset borrows abilityTargetLevel as before),
 *   combatLevelSteps (levels offered per combat skill, default 1), houseSteps and guildShrineSteps (levels
 *   offered per room / shrine at +1 each, default 1), houseNonCombatBundle (add the one "All non-combat rooms
 *   +1" row), resimCloseCalls (re-sim the rows within noise of the leader for longer, see `resimCloseCallRows`),
 *   enhancementSteps (above 1, each piece is offered
 *   at each of its next N enhancement breakpoints), enhancementStepKind ('breakpoints' default, or 'levels' to step
 *   +1 at a time), skipBackSlot, combatLevelTargets, charmTier,
 *   charmEnhancement, houseTargetLevel, houseTargets, guildShrineTargetLevel, guildShrineTargets,
 *   guildShrineCapToGuild, optimizeFood, auraSwapsOnly }
 * @param {Function} onProgress - Called with { current, total, description }; during the close calls also with
 *   `round`: { current, total, multiplier }, the round's own count, since how many rounds there are is not known before
 * @param {Object} [options] - { abortSignal: () => boolean, gameData, checkpoint }. `gameData` is the payload the
 *   whole run reads, baseline and every candidate (the test-server rules overlay's, when the panel asked for it).
 *   `checkpoint` keeps the first pass
 *   resumable (see upgrade-checkpoint.js): `onStart({seed, priceEntries, candidates, candidateKeys, rows,
 *   firstPassMs})` once the candidates and prices are fixed, `onBaseline(digest)` once the baseline is measured,
 *   `onRow(index, row, firstPassMs)` per finished candidate, and `resume`: a saved `{seed,
 *   priceEntries, candidates, candidateKeys, baselineDigest, rows, firstPassMs}` whose rows are reused only when the candidate
 *   list regenerated now has the same keys in the same order and the baseline re-run under the saved seed and
 *   prices reproduces the saved digest. Otherwise the run returns at once with `resumeRejected` ('candidates' or
 *   'baseline') and no rows
 * @returns {Promise<Object>} { baseline, results: [{candidate, cost, metrics, deltas, goldPer}], food,
 *   context: { gameData, playerDTOs, playerIndex, playerHrid, zoneHrid, difficultyTier, hours, communityBuffs,
 *   seed, precision, baselineResult, baseline } } — `context` is what `confirmUpgradeBudgetPlan` needs to
 *   re-run a chosen set of picks under the same conditions this analysis ran under
 */
export async function runUpgradeAnalysis(params, onProgress, options = {}) {
    const {
        playerDTOs,
        playerIndex,
        selfHrid = null,
        zoneHrid,
        difficultyTier,
        hours,
        precision = null,
        communityBuffs,
        resimCloseCalls = false,
        charmTier,
        charmEnhancement = null,
        optimizeFood = false,
    } = params;
    const { abortSignal, now = () => Date.now(), checkpoint = null } = options;
    const resume = checkpoint?.resume || null;
    // The caller's data when it chose the rules (the test-server overlay, read once by the panel); live otherwise
    const gameData = options.gameData ?? buildGameDataPayload();
    if (!gameData) throw new Error('No game data available');

    const playerDTO = playerDTOs[playerIndex];
    const playerHrid = playerDTO.hrid;
    // Whether the row being priced is the live character. An imported profile or
    // a party member read off a shared card carries `selfHrid: null` (or a
    // `hrid` that never matches it) precisely so a book-bag or inventory read
    // below does not mistake the live character's own data for theirs.
    const isSelf = selfHrid != null && playerHrid === selfHrid;

    // One seed for the whole analysis: baseline and every candidate draw the same
    // random numbers, so a delta reflects the upgrade rather than the gap between
    // two independent samples. A fresh seed per analysis keeps re-runs resampling.
    // A resumed run draws the saved seed: its saved rows were measured against a baseline drawn from it
    const simSeed = resume ? resume.seed : analysisSeed();
    // One price snapshot for the whole analysis: every drop, consumable and key price is read once and
    // answered from here after, so a market refresh, a custom-price edit or a pricing-mode change while the
    // candidates run cannot read as an upgrade's profit gain. Handed on in `context` so a basket's
    // confirming run is valued on the same basis.
    // A resumed run is valued on the snapshot it started with, so its old and new rows share one price basis
    const priceCache = new Map(resume ? resume.priceEntries : []);

    const unlearnable = new Map();
    const { candidateModes, candidates } = buildAnalysisCandidates(params, playerDTO, gameData, isSelf, unlearnable);
    // Saved rows only fit the candidate list they were measured from, position for position
    if (resume) {
        const keys = candidates.map(candidateAssignmentKey);
        const savedKeys = resume.candidateKeys || [];
        if (keys.length !== savedKeys.length || keys.some((key, i) => key !== savedKeys[i])) {
            return { baseline: null, results: [], resumeRejected: 'candidates' };
        }
    }
    const skipSkillingRooms = config.getSetting('combatSim_upgradeSkipSkillingRooms') === true;

    // Resale is taxed as the analysed character pays it, not as the live character would
    const saleTaxRate = saleTaxRateOf(playerDTO, isSelf);
    const costedCandidates = candidates.map((generated) => {
        const c = saleTaxRate == null ? generated : { ...generated, saleTaxRate };
        // The breakdown already knows which side of the market — or which
        // estimate — each figure came from. Reading it here is what lets a row
        // say so, rather than three different kinds of number sharing a column
        // Under test-server rules, pricing is the live market's and the live recipes': a piece that costs something
        // else there (or only exists there) has no figure. Left unpriced whatever the routes below would return
        const testRulesNames = testRulesUnpricedNames(c, gameData);
        if (testRulesNames.length) {
            return {
                ...c,
                cost: null,
                costSource: null,
                costDetail: {
                    buys: [],
                    credits: [],
                    gross: null,
                    credit: 0,
                    net: null,
                    unpriced: testRulesNames,
                    creditApplied: false,
                    source: null,
                    testRules: true,
                },
            };
        }
        let costDetail = null;
        try {
            costDetail = explainUpgradeCost(c, gameData, isSelf);
        } catch (error) {
            console.error('[UpgradeAdvisor] Reading the cost basis failed:', error);
        }
        // ...and the same for what the breakdown went on to buy
        const boughtNames = testRulesCostDetailNames(costDetail, gameData);
        if (boughtNames.length) {
            return {
                ...c,
                cost: null,
                costSource: null,
                costDetail: {
                    buys: [],
                    credits: [],
                    gross: null,
                    credit: 0,
                    net: null,
                    unpriced: boughtNames,
                    creditApplied: false,
                    source: null,
                    testRules: true,
                },
            };
        }
        return {
            ...c,
            cost: calculateUpgradeCost(c, gameData, isSelf),
            costSource: costDetail?.source ?? null,
            costDetail,
        };
    });
    // A resumed run keeps the costs it read when it started: a cost read now would sit beside rows ranked on those
    const candidatesWithCost = resume ? resume.candidates : costedCandidates;
    // Saved rows reused, by place in the candidate list, with the list's own candidate, which is what the maps below
    // know it by
    const savedRows = new Map(
        (resume ? resumableRows(resume) : []).map(([index, row]) => [
            index,
            { ...row, candidate: candidatesWithCost[index] },
        ])
    );
    // What each option was measured at against the baselines it was paired with, before it was put on the table's
    const measuredOf = new Map();
    const priorFirstPassMs = resume ? resume.firstPassMs || 0 : 0;

    // Clear losers stop after a short run (see early-stop.js). Read once, so a change mid-run changes nothing
    const shortHours = earlyStopShortHours({
        // A caller reads it itself to hold one value over several analyses (All players), or to turn it off
        // (Compare zones, which ranks its zones together)
        enabled: options.stopClearLosers ?? config.getSettingValue('combatSim_stopClearLosers', true) !== false,
        hours,
        precision,
        paired: simSeed != null,
    });
    // A short run's share of a full one, in the units the time estimate and the re-sim budget count in
    const shortUnits = shortHours ? shortHours / hours : 0;
    const mayStop = (candidate, index) => Boolean(shortHours) && !savedRows.has(index) && canStopEarly(candidate);

    const combatLevelCount = candidatesWithCost.filter((c) => c.type === 'combat_level').length;
    const foodSimCount = optimizeFood ? estimateFoodSimCount(gameData, playerDTO.food) : 0;
    // +1 baseline, + XP-rate sims for combat levels (and one more each for the
    // primary skill's levels along the way), + the food search
    // Grows when close calls are re-simmed
    let total = candidatesWithCost.length + combatLevelCount * 2 + foodSimCount + 1;
    let current = 0;

    // Sims run at once in the candidate queue (see below)
    const lanes = Math.max(1, Math.min(analysisConcurrency(), candidatesWithCost.length));
    // Time left, weighted by what each piece of work costs: a piece's kind is its candidate type (a combat level
    // is three sims, a house room one), its units are its sim hours over the first pass's. Learned per kind from
    // the pieces already done, so the estimate follows the mix still to come. See `createWorkEstimator`.
    const work = createWorkEstimator({ now, lanes });
    work.add('baseline', 1);
    candidatesWithCost.forEach((candidate, index) => {
        if (!savedRows.has(index)) work.add(candidateWorkKind(candidate), 1);
        if (mayStop(candidate, index)) work.add(`short:${candidateWorkKind(candidate)}`, shortUnits);
    });
    const anyMayStop = candidatesWithCost.some(mayStop);
    if (anyMayStop) work.add('short:baseline', shortUnits);
    // The food search runs one sim at a time and holds every lane while it does, split over as many workers as its
    // hours allow; the estimate divides by the lanes, so a food sim's units and time are counted over all of them
    const foodUnits = foodSimCount ? lanes / Math.min(lanes, plannedWorkerCount(hours)) : 0;
    if (foodSimCount) work.add('food', foodUnits, foodSimCount);
    /** Progress with the weighted time left on it (null until a piece has finished) */
    const reportProgress = (payload) => onProgress?.({ ...payload, remainingMs: work.remainingMs() });

    // Every price the runs below can read, read now: an item first seen in a candidate (an added coffee, a drop
    // the baseline never rolled) would otherwise be priced when that candidate finishes, after any change
    seedSimPriceCache(priceCache, gameData, {
        zoneHrid,
        // The keys the metrics below read: the analysed player's rate, none for the live character
        ...(saleTaxRate != null ? { saleTaxRate } : {}),
        consumableHrids: [
            ...(playerDTO.food || []).map((item) => item?.hrid),
            ...(playerDTO.drinks || []).map((item) => item?.hrid),
            ...candidatesWithCost.filter((c) => c.type === 'drink').map((c) => c.upgradeHrid),
        ],
    });
    checkpoint?.onStart?.({
        seed: simSeed,
        priceEntries: [...priceCache.entries()],
        candidates: candidatesWithCost,
        candidateKeys: candidatesWithCost.map(candidateAssignmentKey),
        rows: [...savedRows.entries()],
        firstPassMs: priorFirstPassMs,
    });

    // Run baseline sim
    reportProgress({ current: 0, total, description: 'Running baseline...' });
    // One worker, like every candidate below. The shared seed only cancels
    // sampling noise while both runs draw the same stream in the same order,
    // and the chunking decides the streams: a baseline split four ways is four
    // streams, a candidate unsplit is one, and the two are independent samples
    // however carefully the seed is shared. That mismatch put an identical
    // phantom delta on every combat-inert candidate — a skilling house room
    // "improving" DPS by 0.06%.
    // Task damage stays off for the baseline and for every candidate below. A
    // ranking is a generic zone fight, and switching the task bonus on would
    // credit task gear with damage it only deals while that monster is your
    // task — see the caveat attached in generateCandidates().
    // Stop rejects the simulation in flight ("Cancelled"). That is this run being stopped, not a failure,
    // only while this run's own abort flag is set: a cancel from anywhere else still fails the analysis
    const stoppedHere = () => Boolean(abortSignal?.());
    // Options that come out as exactly the same fight are simulated once (see same-fight.js): every sim below except
    // the food search's, which splits its runs over several workers
    let searchFailed = false;
    const fights = createFightShare({
        simulate: runSimulation,
        over: () => searchFailed || stoppedHere(),
        keyOf: fightKey,
    });
    /** A lane's work, which fails the whole search when it throws */
    const orFailSearch =
        (run) =>
        async (...args) => {
            try {
                return await run(...args);
            } catch (error) {
                searchFailed = true;
                throw error;
            }
        };
    let baselineResult;
    // The first pass (baseline included) is what the close-call re-sims are budgeted against
    const firstPassStartedAt = now();
    const baselineJob = work.start('baseline', 1);
    try {
        baselineResult = await fights.run(
            {
                gameData,
                playerDTOs,
                zoneHrid,
                difficultyTier,
                hours,
                communityBuffs,
                seed: simSeed,
                taskDamageMode: TASK_DAMAGE_OFF,
                // The baseline's fight count is what every candidate is paired to,
                // so precision/max-fights on the baseline set the whole run's sample
                // size. Null falls back to the plain time budget (`hours`).
                ...(precision ? { precision } : {}),
            },
            { preempt: true }
        );
    } catch (error) {
        if (stoppedHere()) return { baseline: null, results: [] };
        throw error;
    }
    work.finish(baselineJob);
    current++;

    if (abortSignal?.()) return { baseline: null, results: [] };

    // Calculate baseline metrics
    const baselineMetrics = computeMetrics(baselineResult, gameData, playerHrid, hours, { priceCache, saleTaxRate });
    // Quick runs only for a build that does not die (see early-stop.js), and none when nothing could be ruled out
    // against them: a drop or running cost the baseline could not price for certain leaves every row unjudged. This
    // run's own full baseline is always finished here, resumed runs and All players included. Dropped from the plan
    // before time left is next reported
    const baselineAllowsQuick =
        !(Number(baselineResult.deaths?.[playerHrid]) > 0) && !hasUncertainProfit(baselineMetrics);
    const quickRuns = anyMayStop && baselineAllowsQuick;
    if (anyMayStop && !quickRuns) {
        work.cancel('short:baseline', shortUnits);
        candidatesWithCost.forEach((candidate, index) => {
            if (mayStop(candidate, index)) work.cancel(`short:${candidateWorkKind(candidate)}`, shortUnits);
        });
    }

    reportProgress({ current, total, description: 'Baseline complete' });

    if (checkpoint) {
        const measured = baselineDigest(baselineMetrics);
        // The saved rows are deltas from the saved baseline: one that no longer comes out the same (game data, the
        // engine or an input the fingerprint missed) means none of them can stand beside a row measured now
        if (resume && measured !== resume.baselineDigest) {
            return { baseline: null, results: [], resumeRejected: 'baseline' };
        }
        checkpoint.onBaseline?.(measured);
    }

    // The quick baseline the quick runs are paired with
    let shortBase = null;
    // Short sims run this session, the baseline's included
    let shortSims = 0;
    if (quickRuns && !abortSignal?.()) {
        reportProgress({ current, total, description: `Running the ${shortHours}h quick baseline...` });
        const job = work.start('short:baseline', shortUnits);
        try {
            const result = await fights.run({
                gameData,
                playerDTOs,
                zoneHrid,
                difficultyTier,
                hours: shortHours,
                communityBuffs,
                seed: simSeed,
                taskDamageMode: TASK_DAMAGE_OFF,
            });
            const metrics = computeMetrics(result, gameData, playerHrid, shortHours, { priceCache, saleTaxRate });
            shortBase = { metrics, result, hours: shortHours };
            shortSims++;
        } catch (error) {
            // Stop: the candidates below see it and measure nothing
            if (!stoppedHere()) throw error;
        } finally {
            work.finish(job, !abortSignal?.());
        }
    }

    // Run sim for each candidate: one worker each, several candidates at a time (`mapConcurrent` below).
    //
    // The other way round — one candidate at a time with its hours split across
    // the workers — sounds equivalent, since either way the same total hours get
    // simulated on the same cores. It is not. Splitting means every candidate
    // pays the worker startup and the game-data clone once per chunk instead of
    // once, and it cannot start the next candidate until its own slowest chunk
    // lands. Measured on four workers: 3.3× slower for a 100-hour candidate,
    // 1.14× slower even at five seconds of work apiece, and never faster.
    //
    // Fanning out is still right for a *single* run, where there is no queue to
    // fill — a lone 600-hour sim is about twice as quick split four ways.
    const progress = { current };
    // Candidates whose fight another run gives, by place in the list, and the first-pass sims saved that way so far
    // (in full-length sims; one of a combat level's three counts a third)
    const followers = new Set();
    let reusedSims = 0;

    /**
     * The party with one candidate applied: a fresh clone each call.
     * @param {Object} candidate - The candidate
     * @returns {Array<Object>} Player DTOs
     */
    const candidateDTOs = (candidate) => {
        const modifiedDTOs = JSON.parse(JSON.stringify(playerDTOs));

        if (candidate.checkedAbility) {
            // A re-ordering: the same entries, levels and triggers intact, in the new order
            modifiedDTOs[playerIndex] = applyCheckedAbilityToDTO(modifiedDTOs[playerIndex], candidate);
        } else if (isTalismanCandidate(candidate)) {
            // A spare talisman in a belt slot, or a worn one rerolled to its target lines
            applyTalismanCandidate(modifiedDTOs[playerIndex], candidate);
        } else if (candidate.slot.startsWith('ability_')) {
            // Ability upgrade/swap
            const slotIdx = parseInt(candidate.slot.split('_')[1]);
            const existingAbility = modifiedDTOs[playerIndex].abilities[slotIdx];
            if (existingAbility?.hrid === candidate.upgradeHrid) {
                // Leveling the equipped ability: keep its configured combat
                // triggers — wiping them made every level-up sim against the
                // baseline's tuned triggers and read as a regression
                modifiedDTOs[playerIndex].abilities[slotIdx] = {
                    ...existingAbility,
                    level: candidate.upgradeLevel,
                };
            } else {
                modifiedDTOs[playerIndex].abilities[slotIdx] = {
                    hrid: candidate.upgradeHrid,
                    level: candidate.upgradeLevel,
                    triggers: null,
                };
            }
        } else if (candidate.type === 'combat_level') {
            // Combat skill level boost (simulated charm)
            modifiedDTOs[playerIndex][candidate.skillKey] = candidate.upgradeLevel;
            // Raising a skill moves who in the party is highest level, so every member's level-gap XP penalty with it
            recomputeLevelGapDebuffs(modifiedDTOs);
        } else if (candidate.type === 'house') {
            // House room level (a room at level 0 isn't in the map yet); the non-combat bundle raises every room
            if (!modifiedDTOs[playerIndex].houseRooms) modifiedDTOs[playerIndex].houseRooms = {};
            for (const room of houseRoomsOf(candidate)) {
                modifiedDTOs[playerIndex].houseRooms[room.roomHrid] = room.upgradeLevel;
            }
        } else if (candidate.type === 'guild_shrine') {
            // One more level in a guild shrine buff, rebuilt at its new value
            applyGuildShrineToDTO(modifiedDTOs[playerIndex], candidate);
        } else if (candidate.type === 'drink') {
            // A coffee into its slot, with the item's own default triggers —
            // the same thing the game hands you when you equip one
            applyDrinkToDTO(modifiedDTOs[playerIndex], candidate);
        } else if (candidate.type === 'community_buff') {
            // Nothing on the DTO: community buffs are an argument to the sim
        } else if (candidate.type === 'scroll') {
            // Flip a scroll on or off; the engine resolves scrollBuffs to buffs
            applyScrollToDTO(modifiedDTOs[playerIndex], candidate);
        } else if (candidate.type === 'cross_slot') {
            // Weapon-configuration swap (two_hand ↔ main_hand + off_hand):
            // clear the replaced slots and equip every added item
            for (const slot of candidate.clearedSlots) {
                modifiedDTOs[playerIndex].equipment[slot] = null;
            }
            for (const [slot, item] of Object.entries(candidate.addedSlots)) {
                modifiedDTOs[playerIndex].equipment[slot] = item;
            }
        } else {
            // Equipment upgrade
            modifiedDTOs[playerIndex].equipment[candidate.slot] = {
                hrid: candidate.upgradeHrid,
                enhancementLevel: candidate.upgradeLevel,
            };
        }
        return modifiedDTOs;
    };

    /**
     * What one candidate's sim is given, hours aside.
     * @param {Object} candidate - The candidate
     * @returns {Object} `runSimulation` params without `hours`
     */
    const candidateFight = (candidate) => ({
        gameData,
        playerDTOs: candidateDTOs(candidate),
        zoneHrid,
        difficultyTier,
        communityBuffs: applyCommunityBuffCandidate(communityBuffs, candidate),
        seed: simSeed,
        taskDamageMode: TASK_DAMAGE_OFF,
    });
    // The fights more than one candidate comes out as; only their results are worth holding on to, and only their
    // keys (tens of kilobytes each) are kept
    const sharedKeys = new Set();
    const sharedKeyOf = new Map();
    /** A candidate's fight, as `fightKey` writes it (null: never shared), for grouping and the time plan */
    const candidateKey = (candidate) => sharedKeyOf.get(candidate) ?? fightKey(candidateFight(candidate));

    /** Whether a candidate's result at these hours takes no simulation: it has run, or the baseline's run gives it */
    const heldAlready = (candidate, simHours) =>
        experienceOnly.has(candidate) || fights.holds(candidateKey(candidate), simHours);

    /**
     * One candidate's sim at `simHours`, paired with a baseline of the same length and seed. Stop rejects the
     * sim in flight; that comes back as null here, anything else throws.
     * @param {Object} candidate - The candidate
     * @param {number} simHours - Hours to simulate
     * @returns {Promise<Object|null>} SimResult, or null when stopped
     */
    const simulateCandidate = async (candidate, simHours) => {
        const derive = experienceOnly.get(candidate);
        if (derive) return derive(baselineResult);
        try {
            // One worker each: the queue is what keeps the cores busy here.
            // Preempting would have each candidate cancel the one before it.
            // The key is taken from these very params, not from the ones kept for planning
            return await fights.run(
                { ...candidateFight(candidate), hours: simHours },
                { keep: (key) => sharedKeys.has(key) }
            );
        } catch (error) {
            if (stoppedHere()) return null;
            throw error;
        }
    };

    /**
     * A result row from one candidate's sim against the baseline it was paired with. The first pass and the
     * close-call re-sims both build their rows here, so a re-simmed row is measured exactly as a first one.
     * @param {Object} candidate - The candidate
     * @param {Object} simResult - Its SimResult
     * @param {{metrics: Object, result: Object, hours: number}} base - The paired baseline and the hours both ran
     * @returns {Object} Row
     */
    const measureRow = (candidate, simResult, base) => {
        const measured = measureRun(simResult, base);
        measuredOf.set(candidate, measured);
        return rowOf(candidate, measured);
    };

    /**
     * One sim's figures against the baseline it was paired with.
     * @param {Object} simResult - SimResult
     * @param {{metrics: Object, result: Object, hours: number}} base - The paired baseline and the hours both ran
     * @returns {{hours: number, metrics: Object, base: Object, noise: Object, deaths: Object}}
     */
    const measureRun = (simResult, base) => {
        const metrics = computeMetrics(simResult, gameData, playerHrid, base.hours, { priceCache, saleTaxRate });
        return {
            hours: base.hours,
            metrics,
            base: base.metrics,
            // Paired: measured from both runs' time chunks, so the shared seed's common luck is not counted twice
            noise: rateDeltaNoisePct(base.result, simResult, playerHrid, {
                baseline: base.metrics,
                upgraded: metrics,
                gameData,
                hours: base.hours,
                priceCache,
                saleTaxRate,
            }),
            deaths: { baseline: base.result?.deaths?.[playerHrid], upgraded: simResult?.deaths?.[playerHrid] },
        };
    };

    /**
     * A result row from a candidate's measurement: one run's, or several stretches pooled.
     * @param {Object} candidate - The candidate
     * @param {Object} measured - From `measureRun`, `poolStretches` or `onBaseline`
     * @returns {Object} Row
     */
    const rowOf = (candidate, { metrics, base: baseMetrics, noise, deaths, paired = baseMetrics }) => {
        const deltas = computeDeltas(baseMetrics, metrics);
        const goldPer = computeGoldPerImprovement(candidate.cost, deltas);

        // An extra coffee or key nothing priced is counted as free in the profit: the row's profit gain is a ceiling
        // until it is priced, so it is neither ranked as a gain, budgeted as one, nor given a payback
        // Use is compared with the paired run's: the luck of another baseline's would read as more of it
        const costUnpricedBaseline = unpricedReplacedDrinks(paired, [candidate]);
        const costUnpriced = [...new Set([...newlyUnpricedCosts(paired, metrics), ...costUnpricedBaseline])];
        // A running cost priced from the game's market value (no order book) moves the gain: still counted, marked
        const costEstimated = newlyEstimatedCosts(paired, metrics);
        const economics = withUnknownCost(
            computeEconomics(candidate.cost, baseMetrics, metrics),
            costUnpriced,
            costUnpricedBaseline
        );
        const significantBy = significantDeltas(deltas, noise, {
            baseline: baseMetrics,
            upgraded: metrics,
            deathCounts: deaths,
        });
        if (costUnpriced.length) {
            significantBy.profit = false;
            goldPer.profit = Infinity;
        }
        // A free talisman row costs nothing, so any nonzero gain would tie for first on gold per 0.01%: only an axis
        // that cleared its error bar is ranked (the same rule that keeps ability-order rows out of the ranking)
        if (isFreeTalismanRow(candidate)) {
            for (const key of Object.keys(goldPer)) {
                if (!significantBy[key]) goldPer[key] = Infinity;
            }
        }

        const row = {
            candidate,
            cost: candidate.cost,
            costSource: candidate.costSource ?? null,
            costDetail: candidate.costDetail ?? null,
            metrics,
            deltas,
            goldPer,
            economics,
            ...(costUnpriced.length ? { costUnpriced } : {}),
            ...(costUnpricedBaseline.length ? { costUnpricedBaseline } : {}),
            ...(costEstimated.length ? { costEstimated } : {}),
            noise,
            significantBy,
            // The single flag `planWithinBudget` reads. A row is worth planning
            // around if any of the three axes a budget can shop for cleared its
            // error bar; the planner narrows this to the axis actually chosen
            significant: Boolean(significantBy.dps || significantBy.profit || significantBy.xp),
        };
        if (isFreeTalismanRow(candidate)) row.economics = freeSwapEconomics(row);
        return row;
    };

    const evaluateCandidate = async (candidate, index) => {
        if (abortSignal?.()) return null;
        if (savedRows.has(index)) {
            // Measured in an earlier session of this run, against the same baseline, seed and prices: a combat
            // level's row stands for its XP-rate sims too
            progress.current += candidate.type === 'combat_level' ? 3 : 1;
            reportProgress({ current: progress.current, total, description: candidate.description });
            return savedRows.get(index);
        }
        const row = await evaluateCandidateRow(candidate, !followers.has(index));
        if (row && !abortSignal?.()) {
            checkpoint?.onRow?.(index, row, priorFirstPassMs + Math.max(0, now() - firstPassStartedAt));
        }
        return row;
    };

    /**
     * The row the table shows for a measurement: every figure of it, percentages, errors and time to afford included,
     * is read against the table's own baseline, whichever baseline it was paired with (see `onBaseline`).
     * @param {Object} candidate - The candidate
     * @param {Object} measured - From `measureRun` or `poolStretches`
     * @returns {Object} Row
     */
    const tableRow = (candidate, measured) => {
        measuredOf.set(candidate, measured);
        return rowOf(candidate, onBaseline(measured, baselineMetrics));
    };

    /**
     * A first-pass sim starts, for the time estimate. A result already held takes no time and teaches nothing.
     * @param {Object} candidate
     * @param {string} kind - Kind of work
     * @param {number} units
     * @param {number} simHours
     * @param {boolean} planned - Whether the time plan still holds this piece (not for a follower's)
     * @returns {Object|null} Token for `work.finish`, null when nothing is simulated
     */
    const startSim = (candidate, kind, units, simHours, planned) => {
        if (heldAlready(candidate, simHours)) {
            if (planned) work.cancel(kind, units);
            reusedSims += units;
            return null;
        }
        if (!planned) work.add(kind, units);
        return work.start(kind, units);
    };

    const evaluateCandidateRow = async (candidate, planned) => {
        const kind = candidateWorkKind(candidate);
        const quick = Boolean(shortBase) && canStopEarly(candidate);
        if (quick && heldAlready(candidate, hours)) {
            // Its full figures are there already: a quick run could only rule out what they show. Counted as a quick
            // run that took no time
            if (planned) work.cancel(`short:${kind}`, shortUnits);
            shortSims++;
            reusedSims += shortUnits;
        } else if (quick) {
            const shortJob = startSim(candidate, `short:${kind}`, shortUnits, shortHours, planned);
            let shortResult;
            try {
                shortResult = await simulateCandidate(candidate, shortHours);
            } finally {
                // A piece Stop cut short teaches nothing about how long that kind takes
                work.finish(shortJob, !abortSignal?.());
            }
            if (!shortResult || abortSignal?.()) return null;
            shortSims++;
            const row = measureRow(candidate, shortResult, shortBase);
            if (isClearLoser({ row, base: shortBase, fullBaseline: baselineResult, playerHrid })) {
                if (planned) work.cancel(kind, 1);
                progress.current++;
                reportProgress({ current: progress.current, total, description: candidate.description });
                return { ...tableRow(candidate, measuredOf.get(candidate)), stoppedEarly: { hours: shortHours } };
            }
        }
        const job = startSim(candidate, kind, 1, hours, planned);
        try {
            return await evaluateFullRow(candidate);
        } finally {
            work.finish(job, !abortSignal?.());
        }
    };

    const evaluateFullRow = async (candidate) => {
        // A candidate Stop interrupts is dropped, and the ones that finished are kept: they are measurements
        const simResult = await simulateCandidate(candidate, hours);
        if (!simResult || abortSignal?.()) return null;

        const row = measureRow(candidate, simResult, { metrics: baselineMetrics, result: baselineResult, hours });
        if (candidate.type === 'combat_level') {
            // Leveling posture: XP rates with the matching charm for this skill
            // equipped (current levels), since that's what you'd wear to grind it
            reportProgress({ current: progress.current, total, description: `XP rate: ${candidate.description}` });
            const xpDTOs = JSON.parse(JSON.stringify(playerDTOs));
            const currentCharm = xpDTOs[playerIndex].equipment[CHARM_SLOT] || null;
            const matchingCharm = findMatchingCharmForSkill(
                currentCharm,
                candidate.skillKey,
                gameData,
                charmTier,
                charmEnhancement
            );
            xpDTOs[playerIndex].equipment[CHARM_SLOT] = matchingCharm;
            // The same for every step of one skill, and the baseline's when that charm is the worn one
            const xpFight = {
                gameData,
                playerDTOs: xpDTOs,
                zoneHrid,
                difficultyTier,
                hours,
                communityBuffs,
                seed: simSeed,
            };
            const xpKey = fightKey(xpFight);
            // Another charm changes experience alone, unless its stats reach the fight
            const deriveXp = precision ? null : otherExperience(baselineFight, xpFight);
            if (deriveXp || fights.holds(xpKey, hours)) reusedSims += 1 / 3;
            // A combat-level row without its leveling time is half a row; Stop here drops the whole row
            let xpSimResult;
            try {
                xpSimResult = deriveXp ? deriveXp(baselineResult) : await fights.run(xpFight);
            } catch (error) {
                if (stoppedHere()) return null;
                throw error;
            }
            progress.current++;
            // How much faster the whole zone goes once the levels are in. The
            // candidate's own sim already ran at the boosted levels and the
            // baseline at the current ones, so the ratio of their XP rates is
            // free, and it is what lets the estimate stop pretending the grind
            // ends at the speed it started
            row.levelXpSpeedup = xpRateSpeedup(baselineResult, simResult, playerHrid);
            row.levelTimeHours = estimateCombatLevelTime(
                candidate,
                xpSimResult,
                gameData,
                playerHrid,
                row.levelXpSpeedup,
                isSelf
            );
            row.levelingCharmName = matchingCharm
                ? gameData.itemDetailMap[matchingCharm.hrid]?.name || 'matching charm'
                : 'no charm';

            // The weapon's primary skill takes 30% of the XP no matter what the
            // charm focuses, so grinding this skill to its target levels that
            // one too. Work out how far it gets in the same hours, and sim the
            // pair — that is the build the grind actually ends with
            const primary = getPrimaryTrainingSkill(playerDTO, gameData);
            row.primarySkill = primary;
            row.isMainSkill = candidate.skillKey === `${primary}Level`;
            row.alongside = null;
            if (!row.isMainSkill) {
                const along = primaryLevelsAlongside(candidate, primary, xpSimResult, gameData, playerHrid, playerDTO, {
                    isSelf,
                });
                if (along) {
                    row.alongside = along;
                    if (along.upgradeLevel > along.currentLevel && !abortSignal?.()) {
                        reportProgress({
                            current: progress.current,
                            total,
                            description: `${candidate.description} + ${along.label} ${along.currentLevel} → ${along.upgradeLevel}`,
                        });
                        const bothDTOs = candidateDTOs(candidate);
                        bothDTOs[playerIndex][along.skillKey] = along.upgradeLevel;
                        recomputeLevelGapDebuffs(bothDTOs);
                        let bothResult;
                        try {
                            bothResult = await fights.run({
                                gameData,
                                playerDTOs: bothDTOs,
                                zoneHrid,
                                difficultyTier,
                                hours,
                                communityBuffs,
                                seed: simSeed,
                                taskDamageMode: TASK_DAMAGE_OFF,
                            });
                        } catch (error) {
                            if (stoppedHere()) return null;
                            throw error;
                        }
                        const bothMetrics = computeMetrics(bothResult, gameData, playerHrid, hours, {
                            priceCache,
                            saleTaxRate,
                        });
                        row.alongside.metrics = bothMetrics;
                        row.alongside.deltas = computeDeltas(baselineMetrics, bothMetrics);
                        // The combined measurement has its own sampling error: the row's `noise` and `significantBy`
                        // judge the level alone, and a card showing the combined gain needs the combined verdict
                        row.alongside.noise = rateDeltaNoisePct(baselineResult, bothResult, playerHrid, {
                            baseline: baselineMetrics,
                            upgraded: bothMetrics,
                            gameData,
                            hours,
                            priceCache,
                            saleTaxRate,
                        });
                        row.alongside.significantBy = significantDeltas(row.alongside.deltas, row.alongside.noise, {
                            baseline: baselineMetrics,
                            upgraded: bothMetrics,
                            deathCounts: {
                                baseline: baselineResult?.deaths?.[playerHrid],
                                upgraded: bothResult?.deaths?.[playerHrid],
                            },
                        });
                        // What the combined run left unpriced, with the level's own: the combined profit is a ceiling
                        // on both counts. Kept on `alongside` (additive) so a card showing the combined figure can say so
                        const bothUnpriced = [
                            ...new Set([
                                ...(row.costUnpriced || []),
                                ...newlyUnpricedCosts(baselineMetrics, bothMetrics),
                            ]),
                        ];
                        if (bothUnpriced.length) {
                            row.alongside.significantBy.profit = false;
                            row.alongside.costUnpriced = bothUnpriced;
                        }
                        const bothEstimated = newlyEstimatedCosts(baselineMetrics, bothMetrics);
                        if (bothEstimated.length) row.alongside.costEstimated = bothEstimated;
                    }
                }
            }
            progress.current++;
        }
        progress.current++;
        reportProgress({ current: progress.current, total, description: candidate.description });
        return row;
    };

    // Options that change only experience: the baseline's run says what they earn, so nothing is simulated for them. Not
    // with a precision target, whose baseline ends where it likes
    const baselineFight = { gameData, playerDTOs, zoneHrid, difficultyTier, communityBuffs, seed: simSeed };
    /** From a baseline's result to an option's, by candidate; only the ones that change nothing else */
    const experienceOnly = new Map();
    // Candidates that are the same fight, by place in the list: each group is one lane's work, so nobody waits on a
    // fight another lane is running, and the rest of a group is done as soon as its first is. A combat level's row
    // takes sims of its own, so it stays alone
    const fightGroups = [];
    const baselineGroups = new Set();
    {
        // One key text per distinct fight, let go with this block
        const groupByKey = new Map();
        // A key takes a millisecond or more for a full party: hundreds in one go would freeze the page
        let sliceStart = now();
        for (const [index, candidate] of candidatesWithCost.entries()) {
            if (now() - sliceStart > KEY_SLICE_MS) {
                await yieldToBrowser();
                // The candidates left out were never going to be simulated: every row is null once stopped
                if (stoppedHere()) break;
                sliceStart = now();
            }
            if (!precision && candidate.type !== 'combat_level') {
                const derive = otherExperience(baselineFight, { ...candidateFight(candidate), hours });
                if (derive) experienceOnly.set(candidate, derive);
            }
            const key = candidate.type === 'combat_level' ? null : candidateKey(candidate);
            const known = key === null ? undefined : groupByKey.get(key);
            if (known) {
                known.group.push(index);
                sharedKeys.add(known.key);
                // The first one's text for all of them, so equal keys are held once
                sharedKeyOf.set(candidatesWithCost[known.group[0]], known.key).set(candidate, known.key);
                continue;
            }
            const group = [index];
            fightGroups.push(group);
            if (key === null) continue;
            groupByKey.set(key, { key, group });
            // Only the baselines have run by now
            if (fights.holds(key, hours) || experienceOnly.has(candidate)) baselineGroups.add(group);
        }
    }
    // Of the rows an earlier session measured, the sims it took from another of its rows, counted as `reusedSims` is
    let savedReusedSims = 0;
    for (const group of fightGroups) {
        // A group that is the baseline's fight takes its result, all of it; any other, all but the first, in this
        // session and in an earlier one alike
        const asBaseline = baselineGroups.has(group);
        const reusers = (indexes) => (asBaseline ? indexes : indexes.slice(1));
        // Followers leave the time plan now, so the estimate does not count sims that will not run
        for (const index of reusers(group.filter((i) => !savedRows.has(i)))) {
            const candidate = candidatesWithCost[index];
            const kind = candidateWorkKind(candidate);
            followers.add(index);
            work.cancel(kind, 1);
            if (quickRuns && canStopEarly(candidate)) work.cancel(`short:${kind}`, shortUnits);
        }
        for (const index of reusers(group.filter((i) => savedRows.has(i)))) {
            if (!savedRows.get(index).stoppedEarly) savedReusedSims++;
            if (shortHours && baselineAllowsQuick && canStopEarly(candidatesWithCost[index])) {
                savedReusedSims += shortUnits;
            }
        }
    }
    reportProgress({
        current: progress.current,
        total,
        description: `Simulating ${candidatesWithCost.length} upgrades`,
    });
    const rowByIndex = new Array(candidatesWithCost.length);

    await mapConcurrent(
        fightGroups,
        orFailSearch(async (group) => {
            for (const index of group) {
                // Another lane failed the search: start nothing more of this group either
                if (searchFailed) return;
                rowByIndex[index] = await evaluateCandidate(candidatesWithCost[index], index);
            }
        }),
        lanes
    );
    const results = rowByIndex.filter(Boolean);
    current = progress.current;

    // Options that are one fight have one figure between them: a close-call round runs it once, for all of them
    const groupOf = new Map();
    for (const group of fightGroups) for (const index of group) groupOf.set(candidatesWithCost[index], group);
    const fightOf = (row) => groupOf.get(row.candidate) ?? row;

    // Close calls: rows the first pass could not tell from the leader are simulated again for longer
    let resim = null;
    if (resimCloseCalls && !abortSignal?.() && results.length > 1) {
        // In full-length sims: a short run is a share of one, and a stopped candidate never ran its full one. The
        // short runs of saved rows, stopped or not, are inside the earlier session's time: every one that may stop
        // had one, under the same baseline. So did the short baseline, when this session ran none
        const stoppedCount = results.filter((row) => row.stoppedEarly).length;
        const savedShort =
            shortHours && baselineAllowsQuick
                ? [...savedRows.keys()].filter((index) => canStopEarly(candidatesWithCost[index])).length
                : 0;
        const savedShortSims = savedShort ? savedShort + (shortBase ? 0 : 1) : 0;
        // With every fight simulated for itself...
        const separateSims = candidatesWithCost.length + 1 + (shortSims + savedShortSims) * shortUnits - stoppedCount;
        // ...less the ones that took another option's result: they took no time, and shorten no re-sim either
        const firstPassSims = separateSims - reusedSims - savedReusedSims;
        // The rounds add to what a row has, on seeds the first pass did not use: a row picked for a lucky first run
        // draws its luck anew, and no hour is simulated twice. Step k takes a row from RESIM_MULTIPLIERS[k - 1] (or
        // its first pass) to RESIM_MULTIPLIERS[k]
        const bases = [];
        /** Each step's baseline run, under way or done; null when stopped */
        const baseRuns = [];
        let round = null;
        /** Progress of the round going on */
        const reportRound = (description) =>
            reportProgress({ current, total, phase: 'resim', round: { ...round }, description });
        const extraRuns = new Map();
        const added = (step) => RESIM_MULTIPLIERS[step] - (RESIM_MULTIPLIERS[step - 1] ?? 1);
        const seedOf = (step) => deriveSeed(simSeed, RESIM_SEED_INDEX + step);
        const resimmedTo = (row) => row.resim?.multiplier ?? 1;
        const stepsTo = (rows, multiplier) => {
            const from = Math.min(...rows.map(resimmedTo));
            return [...RESIM_MULTIPLIERS.keys()].filter(
                (step) => RESIM_MULTIPLIERS[step] > from && RESIM_MULTIPLIERS[step] <= multiplier
            );
        };
        /**
         * What a row was measured at so far, against the baselines it was paired with. A row an earlier session ran
         * in one go has only its figures, which are the run's own: its deaths are its rate over the hours
         */
        const measurementOf = (row) => {
            const held = measuredOf.get(row.candidate);
            if (held) return held;
            const deaths = (metrics) => Math.round((Number(metrics.deathsPerHour) || 0) * hours);
            return {
                hours,
                metrics: row.metrics,
                base: baselineMetrics,
                noise: row.noise,
                deaths: { baseline: deaths(baselineMetrics), upgraded: deaths(row.metrics) },
            };
        };
        /** One option's run of a step, once for all the options that are its fight */
        const extraRun = (candidate, step) => {
            const derive = experienceOnly.get(candidate);
            if (derive) {
                return {
                    held: true,
                    run: async () => {
                        const base = await baseRuns[step];
                        return base && derive(base.result);
                    },
                };
            }
            const run = () =>
                fights.run(
                    { ...candidateFight(candidate), seed: seedOf(step), hours: hours * added(step) },
                    { keep: () => false }
                );
            const key = sharedKeyOf.get(candidate);
            if (!key) return { held: false, run };
            const id = `${step}|${key}`;
            const held = extraRuns.has(id);
            return {
                held,
                run: () => {
                    if (!extraRuns.has(id)) extraRuns.set(id, run());
                    return extraRuns.get(id);
                },
            };
        };
        resim = await resimCloseCallRows(results, {
            firstPassMs: priorFirstPassMs + Math.max(0, now() - firstPassStartedAt),
            firstPassSims,
            // Stopped rows shortened the first pass; the others are owed the time it would have taken without that
            ...(stoppedCount
                ? { fullPassSims: Math.max(candidatesWithCost.length + 1, separateSims) }
                : firstPassSims < separateSims
                  ? { fullPassSims: separateSims }
                  : {}),
            hours,
            now,
            abortSignal,
            lanes,
            pickClose: (rows) => closeCallRows(rows, fightOf),
            onMeasured: (row) => {
                const measured = measuredOf.get(row.candidate);
                for (const index of groupOf.get(row.candidate) ?? []) {
                    const candidate = candidatesWithCost[index];
                    const at = results.findIndex((other) => other.candidate === candidate);
                    if (at === -1 || candidate === row.candidate) continue;
                    results[at] = { ...tableRow(candidate, measured), resim: { ...row.resim } };
                }
            },
            addedMultiplier: (rows, multiplier) => Math.max(...rows.map((row) => multiplier - resimmedTo(row))),
            onRoundStart: (rows, multiplier) => {
                total += rows.length + 1;
                // The round's own baselines, and the hours each row is short of `multiplier`
                for (const step of stepsTo(rows, multiplier)) if (!bases[step]) work.add('baseline', added(step));
                for (const row of rows) work.add(candidateWorkKind(row.candidate), multiplier - resimmedTo(row));
                round = { current: 0, total: rows.length + 1, multiplier };
                reportRound(`Close calls: ${rows.length} rows on to ${multiplier}× hours`);
            },
            runRound: async (rows, multiplier) => {
                /** Run a step's baseline */
                const runBase = async (step) => {
                    const simHours = hours * added(step);
                    const job = work.start('baseline', added(step));
                    try {
                        const result = await fights.run(
                            { ...baselineFight, seed: seedOf(step), hours: simHours, taskDamageMode: TASK_DAMAGE_OFF },
                            { keep: () => false }
                        );
                        const metrics = computeMetrics(result, gameData, playerHrid, simHours, {
                            priceCache,
                            saleTaxRate,
                        });
                        bases[step] = { metrics, result, hours: simHours };
                        return bases[step];
                    } catch (error) {
                        if (stoppedHere()) return null;
                        throw error;
                    } finally {
                        work.finish(job, !abortSignal?.());
                    }
                };
                const needed = stepsTo(rows, multiplier).filter((step) => !bases[step]);
                let basesLeft = needed.length;
                const baseDone = () => {
                    round.current++;
                    current++;
                    reportRound(`Close calls: baseline to ${hours * multiplier}h`);
                };
                if (!basesLeft) baseDone();
                /** Take one row on to this round's hours */
                const runRow = async (row) => {
                    const { candidate } = row;
                    const parts = [measurementOf(row)];
                    for (const step of stepsTo([row], multiplier)) {
                        if (abortSignal?.()) return null;
                        const kind = candidateWorkKind(candidate);
                        const { held, run } = extraRun(candidate, step);
                        if (held) work.cancel(kind, added(step));
                        const job = held ? null : work.start(kind, added(step));
                        let simResult;
                        try {
                            simResult = await run();
                        } catch (error) {
                            if (stoppedHere()) return null;
                            throw error;
                        } finally {
                            work.finish(job, !abortSignal?.());
                        }
                        const base = await baseRuns[step];
                        if (!base || !simResult) return null;
                        parts.push(measureRun(simResult, base));
                    }
                    if (abortSignal?.()) return null;
                    round.current++;
                    current++;
                    reportRound(`Close call to ${hours * multiplier}h: ${candidate.description}`);
                    return { candidate, measured: poolStretches(parts) };
                };
                // The baselines first in the queue, the rows beside them: a row waits for its baseline only once it has
                // run itself, so no lane stands idle while a baseline runs alone
                const finished = await mapConcurrent(
                    [
                        ...needed.map((step) => async () => {
                            baseRuns[step] = runBase(step);
                            if ((await baseRuns[step]) && --basesLeft === 0) baseDone();
                        }),
                        ...rows.map((row) => () => runRow(row)),
                    ],
                    orFailSearch((job) => job()),
                    lanes
                );
                const measured = finished.slice(needed.length);
                // A round Stop cut short changes nothing: every row keeps its previous figures
                if (abortSignal?.() || measured.some((entry) => !entry)) return null;
                return measured.map((entry) => tableRow(entry.candidate, entry.measured));
            },
        });
    }
    markCloseCalls(results, fightOf);

    // Score only what can actually be bought — combat levels have no gold cost,
    // so ranking them alongside gear would seed the ladders with non-purchases
    assignRankScores(results.filter((r) => r.candidate.type !== 'combat_level'));

    // Sort by best value (lowest gold per 0.01% DPS improvement)
    results.sort((a, b) => {
        const aVal = a.goldPer.dps === Infinity ? Number.MAX_VALUE : a.goldPer.dps;
        const bVal = b.goldPer.dps === Infinity ? Number.MAX_VALUE : b.goldPer.dps;
        return aVal - bVal;
    });

    // Food is not a ranked upgrade — it is a cost floor at fixed survival, so it
    // gets its own search and its own result shape
    let food = null;
    // When the food sim now running started, null before the first
    let foodTickAt = null;
    if (optimizeFood && !abortSignal?.()) {
        try {
            food = await runFoodOptimization(
                {
                    gameData,
                    playerDTOs,
                    playerIndex,
                    zoneHrid,
                    difficultyTier,
                    hours,
                    communityBuffs,
                    seed: simSeed,
                    baselineResult,
                },
                ({ description }) => {
                    current++;
                    // Called as each food sim starts, which is when the one before it has ended
                    const at = now();
                    if (foodTickAt !== null) work.complete('food', foodUnits, (at - foodTickAt) * lanes);
                    foodTickAt = at;
                    reportProgress({ current, total, description });
                },
                { abortSignal }
            );
        } catch (error) {
            console.error('[UpgradeAdvisor] Food optimization failed:', error);
        }
    }

    return {
        baseline: baselineMetrics,
        results,
        // How many candidates the run set out to measure, so a stopped run can say how much of it it covers
        candidateCount: candidatesWithCost.length,
        // How many rows an earlier session of this run measured (a resumed run only)
        ...(resume ? { resumedRows: savedRows.size } : {}),
        // What the close-call re-sims did (null when off or nothing to compare): see `resimCloseCallRows`
        resim,
        // A saved build that carries more than the character can use (see `slotWarnings`): said, not trimmed
        slotWarnings: slotWarnings(playerDTO, gameData),
        food,
        // What the Talismans set did, said above the table: why a kind of row is missing, what the rows are
        talismanNote: candidateModes.includes('talisman')
            ? talismanResultNote({ inputs: params.talismanInputs ?? null, isSelf, candidates: candidatesWithCost })
            : null,
        // Which ability swaps are missing because the book cannot be learned yet (null when none)
        unlearnableNote: unlearnableNote(unlearnable),
        // Explains an empty house result rather than leaving it as "no upgrades"
        houseScan: candidateModes.includes('house')
            ? describeHouseScan(playerDTO, gameData, { skipSkillingRooms })
            : null,
        // Enough to re-run this exact analysis on a chosen set of picks at once —
        // same seed, same zone, same everything else — which is what a budget
        // plan's confirming run needs to mean anything. See
        // `confirmUpgradeBudgetPlan`.
        context: {
            gameData,
            playerDTOs,
            playerIndex,
            playerHrid,
            zoneHrid,
            difficultyTier,
            hours,
            communityBuffs,
            seed: simSeed,
            precision,
            baselineResult,
            baseline: baselineMetrics,
            priceCache,
            // The analysed player's sale tax (null for the live character), for a re-run that prices again
            saleTaxRate,
        },
    };
}

/**
 * Longest the close-call re-sims may run, whatever the first pass took. The phase is otherwise allowed as long as
 * the first pass ran (and at least {@link RESIM_MIN_BUDGET_MS}), so a quick analysis is never doubled into a slow one.
 */
export const RESIM_MAX_BUDGET_MS = DEFAULT_RESIM_MAX_MINUTES * 60 * 1000;

/**
 * The kind of work a candidate is for the time estimate: its type, which is what decides how many sims it takes
 * (a combat level runs three) and how heavy each is.
 * @param {Object} candidate
 * @returns {string}
 */
function candidateWorkKind(candidate) {
    return candidate?.type || 'equipment';
}
/** The time the close-call re-sims may always take, however quick the first pass was */
export const RESIM_MIN_BUDGET_MS = 30 * 1000;
/** Hours multipliers the close calls are re-simmed at, one round each */
export const RESIM_MULTIPLIERS = [2, 4];
/** Most rows one re-sim round measures, closest to the leader first */
export const RESIM_MAX_ROWS = 8;
/** The value metrics a close call is judged on: the ones whose gains carry an error bar */
const RESIM_METRICS = ['dps', 'xp', 'profit', 'encounters'];

/**
 * One row's error on a metric, in percent of the baseline metric. Profit's error is sized on the gold moving
 * through the fight (`profitScale`), as `significantDeltas` judges it, then put in percent of the baseline profit.
 * @param {Object} row - Result row
 * @param {string} key - Metric
 * @returns {number} Standard error in percent (Infinity when it cannot be read)
 */
function rowErrorPct(row, key) {
    const error = Number(row?.noise?.[key]);
    if (!Number.isFinite(error)) return Infinity;
    if (key !== 'profit') return error;
    const baseProfit = Math.abs(Number(row.metrics?.profitPerHour) - (Number(row.economics?.profitGainPerHour) || 0));
    const scale = profitScale({
        profit: row.metrics?.profitPerHour,
        revenue: row.metrics?.revenuePerHour,
        cost: row.metrics?.costPerHour,
    });
    return baseProfit > 0 ? (error * scale) / baseProfit : Infinity;
}

/**
 * The rows whose ranking the first pass could not settle: for each value metric, the leader (lowest gold per
 * 0.01%) and every row whose gold-per range overlaps the leader's. A row's range is its cost over its gain at
 * ± {@link SIGNIFICANCE_Z} errors; a gain whose lower end is at or below zero has no upper bound, so it overlaps
 * whenever its best case reaches the leader's worst. Only priced purchases with a gain take part (free rows and
 * combat levels are not ranked on gold, unpriced rows have nothing to compare). Closest first, at most
 * {@link RESIM_MAX_ROWS}. Of rows that are one fight, only the closest: one run measures them all.
 *
 * @param {Array<Object>} rows - Result rows
 * @param {Function} [fightOf] - (row) => which fight it is, the same value for rows that are one
 * @returns {Array<Object>} The close-call rows (the leaders included), an empty array when every leader is clear
 */
export function closeCallRows(rows, fightOf = (row) => row) {
    const picked = new Map();
    for (const { leader, close } of closeLadders(rows, fightOf)) {
        for (const entry of [leader, ...close]) {
            const closeness = entry.value / leader.value;
            const was = picked.get(entry.row);
            if (was === undefined || closeness < was) picked.set(entry.row, closeness);
        }
    }
    const fights = new Set();
    return [...picked.entries()]
        .sort((a, b) => a[1] - b[1])
        .map(([row]) => row)
        .filter((row) => !fights.has(fightOf(row)) && fights.add(fightOf(row)))
        .slice(0, RESIM_MAX_ROWS);
}

/**
 * Per value metric with a close call, its leader and the rows whose range overlaps the leader's, best first. A row
 * ruled out early is not close, whatever its wider range says. Nor is one that is the leader's own
 * fight: they share every draw, so the cost alone decides between them.
 * @param {Array<Object>} rows - Result rows
 * @param {Function} fightOf - As {@link closeCallRows} takes it
 * @returns {Array<{key: string, leader: Object, close: Array<Object>, unsure: boolean}>} Entries are `{row, value,
 *   place, ...}`; `unsure` when the leader's own gain is inside its error, which puts every row near it
 */
function closeLadders(rows, fightOf) {
    const eligible = rows.filter(
        (row) =>
            row?.candidate?.type !== 'combat_level' &&
            Number.isFinite(row?.cost) &&
            row.cost > 0 &&
            !row.costUnpriced &&
            !row.stoppedEarly
    );
    const ladders = [];
    for (const key of RESIM_METRICS) {
        const ranged = eligible
            .filter((row) => row.deltas?.[key] > 0 && Number.isFinite(row.goldPer?.[key]))
            .map((row) => {
                const spread = SIGNIFICANCE_Z * rowErrorPct(row, key);
                const high = row.deltas[key] + spread;
                const low = row.deltas[key] - spread;
                return {
                    row,
                    best: (row.cost * GOLD_PER_STEP_PCT) / high,
                    worst: low > 0 ? (row.cost * GOLD_PER_STEP_PCT) / low : Infinity,
                    value: row.goldPer[key],
                };
            })
            .sort((a, b) => a.value - b.value);
        ranged.forEach((entry, i) => (entry.place = i + 1));
        const [leader, ...rest] = ranged;
        const close = rest.filter((entry) => entry.best <= leader.worst && fightOf(entry.row) !== fightOf(leader.row));
        if (close.length) ladders.push({ key, leader, close, unsure: leader.worst === Infinity });
    }
    return ladders;
}

/**
 * Say on the rows at the top which of them cannot be told apart: `closeCall` lists the value metrics on which a row
 * leads, or is within the first {@link RANK_PLACES}, with its range overlapping the leader's (or a runner-up's
 * overlapping its own), and `closeCallUnsure` those of them whose leader's own gain is inside its error. Judged as
 * {@link closeCallRows} does, on the figures the table ends up with.
 * @param {Array<Object>} rows - Result rows, stamped in place
 * @param {Function} [fightOf] - As {@link closeCallRows} takes it
 */
export function markCloseCalls(rows, fightOf = (row) => row) {
    for (const row of rows) {
        delete row.closeCall;
        delete row.closeCallUnsure;
    }
    for (const { key, leader, close, unsure } of closeLadders(rows, fightOf)) {
        const top = close.filter((entry) => entry.place <= RANK_PLACES);
        if (!top.length) continue;
        for (const { row } of [leader, ...top]) {
            (row.closeCall ??= []).push(key);
            if (unsure) (row.closeCallUnsure ??= []).push(key);
        }
    }
}

/**
 * Re-simulate the close calls for longer until they separate.
 *
 * Rounds at 2× then 4× the hours ({@link RESIM_MULTIPLIERS}). Each round measures every close row at that many hours
 * against a baseline of the same (the upgrade search adds fresh hours to what each row has, see its `runRound`; the
 * talisman ranking runs them whole), then picks the
 * close calls again from the updated figures, so a row that separated drops out. It stops when nothing is close any
 * more (`separated`), after the last multiplier (`max-hours`), when the next round would not fit the time budget
 * (`time-cap`: as long as the first pass took (or would have in full, see `fullPassSims`), at least {@link RESIM_MIN_BUDGET_MS}, at most the
 * `combatSim_resimMaxMinutes` setting, default {@link RESIM_MAX_BUDGET_MS}; 0 = no time cap), or on Stop (`stopped`). A round Stop cuts short applies nothing; a finished
 * round replaces its rows in `results` (in place) and stamps each with `resim`. Rows never re-simmed are untouched.
 *
 * @param {Array<Object>} results - Result rows, replaced in place
 * @param {Object} context
 * @param {number} context.firstPassMs - How long the first pass took
 * @param {number} context.firstPassSims - Sims in the first pass (baseline included)
 * @param {number} [context.fullPassSims] - Sims the first pass would have run with nothing cut short; the time
 *   allowed is what those would have taken, never less than the first pass took
 * @param {number} context.hours - Hours of the first pass
 * @param {Function} context.now - Clock
 * @param {Function} [context.abortSignal] - Stop
 * @param {number} [context.lanes=1] - Sims run at once
 * @param {number} [context.maxBudgetMs] - Ceiling on the phase (Infinity = none); the setting when omitted
 * @param {Function} [context.onRoundStart] - (rows, multiplier) before a round runs
 * @param {Function} [context.addedMultiplier] - (rows, multiplier) => how many times the first pass's hours each row of
 *   the round still has to run, when a round adds to what a row has; `multiplier` when omitted
 * @param {Function} context.runRound - (rows, multiplier) => Promise<rows|null>: the re-measured rows in order, null
 *   when stopped
 * @param {Function} [context.pickClose] - (rows) => the close calls; {@link closeCallRows} when omitted. The talisman
 *   line ranking passes its own (rows near the recommended set's cut line), since its rows carry no cost
 * @param {Function} [context.onMeasured] - (row) after a re-measured row took its place in `results`
 * @returns {Promise<{ran: boolean, rounds: number, rows: number, reason: string, hours: number, budgetMs: number}>}
 */
export async function resimCloseCallRows(results, context) {
    const { firstPassMs, firstPassSims, hours, now, abortSignal, lanes = 1, onRoundStart, runRound } = context;
    const pickClose = typeof context.pickClose === 'function' ? context.pickClose : (rows) => closeCallRows(rows);
    // The setting's ceiling; Infinity means no time cap (the phase then ends on separation, the round limit or Stop)
    const maxBudgetMs = typeof context.maxBudgetMs === 'number' ? context.maxBudgetMs : resimMaxBudgetMs();
    // Wall time one first-pass sim took, given how many ran at once
    const perSimMs = firstPassSims > 0 ? firstPassMs / firstPassSims : 0;
    const passMs = context.fullPassSims ? Math.max(firstPassMs, perSimMs * context.fullPassSims) : firstPassMs;
    const budgetMs = maxBudgetMs === Infinity ? Infinity : Math.min(maxBudgetMs, Math.max(RESIM_MIN_BUDGET_MS, passMs));
    const startedAt = now();
    const touched = new Set();
    let rounds = 0;
    let lastHours = hours;
    let reason = 'separated';

    for (const multiplier of RESIM_MULTIPLIERS) {
        const close = pickClose(results);
        if (!close.length) {
            reason = 'separated';
            break;
        }
        // One sim took about `perSimMs × lanes` with `lanes` running at once; a round is its baseline alone, then
        // the rows a lane-full at a time, each `multiplier` times as long (or what a row is short of that)
        const width = Math.max(1, lanes);
        const each = context.addedMultiplier?.(close, multiplier) ?? multiplier;
        const estimateMs = perSimMs * width * each * (1 + Math.ceil(close.length / width));
        if (now() - startedAt + estimateMs > budgetMs) {
            reason = 'time-cap';
            break;
        }
        if (abortSignal?.()) {
            reason = 'stopped';
            break;
        }
        onRoundStart?.(close, multiplier);
        const measured = await runRound(close, multiplier);
        if (!measured) {
            reason = 'stopped';
            break;
        }
        rounds++;
        const roundHours = hours * multiplier;
        lastHours = roundHours;
        for (let i = 0; i < measured.length; i++) {
            const row = measured[i];
            const old = close[i];
            const index = results.indexOf(old);
            if (!row || index === -1) continue;
            const first = old.resim?.noiseBefore ?? old.noise;
            row.resim = { hours: roundHours, multiplier, rounds: (old.resim?.rounds || 0) + 1, noiseBefore: first };
            results[index] = row;
            touched.add(row.candidate);
            context.onMeasured?.(row);
        }
        reason = multiplier === RESIM_MULTIPLIERS[RESIM_MULTIPLIERS.length - 1] ? 'max-hours' : 'separated';
    }
    if (reason === 'max-hours' && !pickClose(results).length) reason = 'separated';
    return { ran: true, rounds, rows: touched.size, reason, hours: lastHours, budgetMs };
}

/**
 * How much faster the character earns XP once a candidate's levels are in.
 *
 * Total XP per hour in the boosted run against the same figure in the baseline.
 * Total rather than the one skill's, because the skill being levelled is the
 * one thing a focus charm redistributes — the honest signal for "the zone dies
 * faster now" is everything the character earned.
 *
 * @param {Object} baselineResult - Baseline SimResult
 * @param {Object} upgradedResult - SimResult at the boosted levels
 * @param {string} playerHrid - Whose experience to read
 * @returns {number} Ratio ≥ 1 in the normal case, 1 when it cannot be read
 */
function xpRateSpeedup(baselineResult, upgradedResult, playerHrid) {
    const rate = (result) => {
        const simHours = (result?.simulatedTime || 0) / (3600 * 1e9);
        if (!(simHours > 0)) return 0;
        const xp = result?.experienceGained?.[playerHrid] || {};
        return Object.values(xp).reduce((sum, value) => sum + (value || 0), 0) / simHours;
    };
    const before = rate(baselineResult);
    const after = rate(upgradedResult);
    if (!(before > 0) || !(after > 0)) return 1;
    return after / before;
}

/**
 * Estimate hours of grinding needed to raise a combat skill from its current
 * level to the candidate's boosted level.
 *
 * Integrated level by level rather than divided once. Dividing the whole XP gap
 * by today's rate answers "how long at the speed I go now", but the levels
 * being bought are exactly what makes the character faster — the last level of
 * the span is earned at the end rate, not the start rate — so a one-shot
 * division overstates every span long enough to matter, and overstates the
 * longest ones worst. The rate is walked linearly from the measured start rate
 * to `speedup ×` that, and each level's own XP gap is charged at the rate in
 * force while it is being earned.
 *
 * Linear in level is an approximation and a mild one: the real curve is a
 * function of accuracy and damage against a fixed monster, and over the five to
 * twenty levels these candidates span, its shape matters far less than not
 * pretending the rate is constant.
 *
 * Infinity when the current setup earns no XP in that skill.
 *
 * @param {Object} candidate - combat_level candidate
 * @param {Object} baselineResult - Sim result in the leveling posture
 * @param {Object} gameData - Game data (levelExperienceTable)
 * @param {string} playerHrid - Player HRID in the sim result
 * @param {number} [speedup=1] - XP-rate multiplier once the levels are in
 * @param {boolean} [isSelf=true] - Whether the player is the live character; only then is their live XP read
 * @returns {number} Hours needed, or Infinity
 */
function estimateCombatLevelTime(candidate, baselineResult, gameData, playerHrid, speedup = 1, isSelf = true) {
    const levelXpTable = gameData.levelExperienceTable || [];
    const skillName = candidate.skillKey.replace('Level', '');
    const simHours = (baselineResult.simulatedTime || 0) / (3600 * 1e9) || 1;
    const startRate = (baselineResult.experienceGained?.[playerHrid]?.[skillName] || 0) / simHours;
    if (!(startRate > 0)) return Infinity;

    const targetXp = levelXpTable[candidate.upgradeLevel];
    if (!Number.isFinite(targetXp)) return Infinity;

    // Use the character's actual XP when their live skill matches the simmed
    // level; otherwise assume the start of the current level. Another player's
    // level matching the live character's says nothing about their progress in it
    let currentXp = levelXpTable[candidate.currentLevel] || 0;
    const liveSkill = isSelf ? dataManager.getSkills?.()?.find((s) => s.skillHrid === `/skills/${skillName}`) : null;
    if (liveSkill && liveSkill.level === candidate.currentLevel && Number.isFinite(liveSkill.experience)) {
        currentXp = liveSkill.experience;
    }
    if (targetXp <= currentXp) return 0;

    const span = candidate.upgradeLevel - candidate.currentLevel;
    const growth = Number.isFinite(speedup) && speedup > 0 ? speedup : 1;
    if (!(span > 0) || growth === 1) return (targetXp - currentXp) / startRate;

    let hours = 0;
    let xpSoFar = currentXp;
    for (let level = candidate.currentLevel; level < candidate.upgradeLevel; level++) {
        const levelEndXp = Number.isFinite(levelXpTable[level + 1]) ? levelXpTable[level + 1] : targetXp;
        const gap = Math.max(0, Math.min(levelEndXp, targetXp) - xpSoFar);
        if (gap <= 0) continue;
        // Rate at the midpoint of the level being earned, so the first level is
        // charged at very nearly the measured rate and the last at very nearly
        // the boosted one, rather than a whole level of either being lost
        const progress = (level - candidate.currentLevel + 0.5) / span;
        hours += gap / (startRate * (1 + (growth - 1) * progress));
        xpSoFar += gap;
    }
    return hours;
}

/**
 * What grinding a combat-level candidate costs, over a set of labyrinth fights.
 *
 * Level time is `estimateCombatLevelTime` — the Combat Sim's own helper — fed
 * the XP rates pooled from the baseline sims. The weapon trains its primary
 * skill with 30% of the XP whatever is worn, so each fight's loadout also gets
 * the primary skill's level the same hours would earn (`primaryLevelsAlongside`);
 * Loadouts can wield different weapons; each primary skill other than the one
 * being ground is worked out once and, levels being character-wide, applied to
 * every fight.
 *
 * Speedup is left at 1: the labyrinth passes do not measure how much faster the
 * levels make the grind, and "at your current rates" is the honest reading.
 *
 * @param {Object} candidate - combat_level candidate
 * @param {Array<{dto: Object}>} fights - The fights being analyzed
 * @param {Object} gameData - Game data payload
 * @param {{simulatedTime: number, experienceGained: Object}} pooledXp - Pooled baseline XP
 * @returns {{levelTimeHours: number, primarySkills: string[], isMainSkill: boolean,
 *   alongside: Array<Object>, alongByFight: Array<Array<Object>>}}
 */
function planLevelGrind(candidate, fights, gameData, pooledXp) {
    const levelTimeHours = estimateCombatLevelTime(candidate, pooledXp, gameData, 'player1');
    const primaryPerFight = fights.map((fight) => getPrimaryTrainingSkill(fight.dto, gameData));
    // Levels are character-wide: what a sword room's grind earns in Melee is
    // still there in a bow room. So each primary skill is worked out once, from
    // the pooled rates, and every co-trained level goes into every fight.
    // `fights` counts the rooms that train it.
    const alongside = [];
    for (const [i, primary] of primaryPerFight.entries()) {
        if (!primary || candidate.skillKey === `${primary}Level`) continue;
        const known = alongside.find((a) => a.skillKey === `${primary}Level`);
        if (known) {
            known.fights++;
            continue;
        }
        const along = primaryLevelsAlongside(candidate, primary, pooledXp, gameData, 'player1', fights[i].dto);
        if (along && along.upgradeLevel > along.currentLevel) alongside.push({ ...along, fights: 1 });
    }
    const alongByFight = fights.map(() => alongside);
    return {
        levelTimeHours,
        primarySkills: [...new Set(primaryPerFight)],
        isMainSkill: primaryPerFight.length > 0 && primaryPerFight.every((p) => candidate.skillKey === `${p}Level`),
        alongside,
        alongByFight,
    };
}

/**
 * How far the weapon's primary training skill gets while another skill is
 * ground to its target.
 *
 * Both skills earn at rates read off the same leveling-posture sim, and both
 * rates scale together as the zone speeds up — so the primary skill's XP over
 * the grind is the target skill's XP need times the ratio of their rates, no
 * matter how the speedup plays out. Level found by walking the XP table.
 *
 * @param {Object} candidate - combat_level candidate for the skill being ground
 * @param {string} primary - Primary training skill name, e.g. 'melee'
 * @param {Object} xpSimResult - Sim in the leveling posture (matching charm on)
 * @param {Object} gameData - Game data (levelExperienceTable)
 * @param {string} playerHrid - Player HRID in the sim result
 * @param {Object} playerDTO - The player's current DTO (for the primary level)
 * @param {Object} [options]
 * @param {boolean} [options.isSelf=true] - Whether the player is the live character; only then is their live XP
 *   read, since another player at the same level is not at the same point in it
 * @returns {{skillKey: string, label: string, currentLevel: number, upgradeLevel: number, xpGained: number}|null}
 *   Null when the target skill earns no XP here (the grind never ends)
 */
export function primaryLevelsAlongside(
    candidate,
    primary,
    xpSimResult,
    gameData,
    playerHrid,
    playerDTO,
    { isSelf = true } = {}
) {
    const table = gameData.levelExperienceTable || [];
    const xp = xpSimResult?.experienceGained?.[playerHrid] || {};
    const targetSkill = candidate.skillKey.replace('Level', '');
    const targetRate = xp[targetSkill] || 0;
    const primaryRate = xp[primary] || 0;
    if (!(targetRate > 0)) return null;

    const currentXpOf = (skillName, level) => {
        let current = table[level] || 0;
        const live = isSelf ? dataManager.getSkills?.()?.find((sk) => sk.skillHrid === `/skills/${skillName}`) : null;
        if (live && live.level === level && Number.isFinite(live.experience)) current = live.experience;
        return current;
    };

    const targetXp = table[candidate.upgradeLevel];
    const need = Number.isFinite(targetXp)
        ? Math.max(0, targetXp - currentXpOf(targetSkill, candidate.currentLevel))
        : 0;
    const xpGained = need * (primaryRate / targetRate);

    const skillKey = `${primary}Level`;
    const currentLevel = Math.max(1, Math.floor(playerDTO?.[skillKey] || 1));
    const reached = currentXpOf(primary, currentLevel) + xpGained;
    let upgradeLevel = currentLevel;
    const levelCap = maxLevel(gameData);
    while (upgradeLevel < levelCap && Number.isFinite(table[upgradeLevel + 1]) && table[upgradeLevel + 1] <= reached) {
        upgradeLevel++;
    }

    return {
        skillKey,
        label: primary.charAt(0).toUpperCase() + primary.slice(1),
        currentLevel,
        upgradeLevel,
        xpGained,
    };
}

/**
 * Compute key metrics from a sim result.
 * @param {Object} [options]
 * @param {Map} [options.priceCache] - Held prices shared across the results being compared
 * @param {number|null} [options.saleTaxRate] - The analysed player's sale tax when they are not the live
 *   character (`saleTaxRateOf`); null or omitted for the live character
 */
export function computeMetrics(simResult, gameData, playerHrid, hours, { priceCache, saleTaxRate = null } = {}) {
    const simHours = (simResult.simulatedTime || 0) / (3600 * 1e9) || hours;
    const xp = simResult.experienceGained?.[playerHrid] || {};
    const totalXpPerHour = Object.values(xp).reduce((s, v) => s + v, 0) / simHours;
    const deaths = (simResult.deaths?.[playerHrid] || 0) / simHours;
    const encounters = (simResult.encounters || 0) / simHours;

    // Profit/hr
    // The live character's tax unless the analysis is of someone else (`saleTaxRateOf`): then drops are taxed at
    // theirs. The live character's own call carries no rate, so its price-cache keys are unchanged
    const revenue = calculateSimRevenue(simResult, gameData, playerHrid, simHours, {
        priceCache,
        ...(Number.isFinite(saleTaxRate) ? { saleTaxRate } : {}),
    });

    return {
        xpPerHour: totalXpPerHour,
        profitPerHour: revenue.netPerHour,
        // Gross sides of the profit: the scale a profit sampling error is sized against (net can be ~0)
        revenuePerHour: revenue.revenuePerHour,
        costPerHour: revenue.costPerHour,
        // Counted at zero in the profit, so a profit built on any of them is a floor, not a figure
        unpriced: [
            ...(revenue.unpricedDrops || []),
            ...(revenue.unpricedConsumables || []),
            ...(revenue.unpricedKeys || []),
        ],
        // Chests counted without a content nothing prices: marks the profit a floor, never refuses a gain on it
        partialDrops: revenue.partialDrops || [],
        // The expense side of `unpriced` (consumables, dungeon keys). A drop left out only makes profit a floor; an
        // expense left out can make a profit gain a loss, so `newlyUnpricedCosts` reads this apart from the rest
        unpricedCost: [...(revenue.unpricedConsumables || []), ...(revenue.unpricedKeys || [])],
        // Per hour, by item, for `unpricedCost`: what `newlyUnpricedCosts` compares when both runs left one unpriced
        unpricedCostRates: revenue.unpricedRates || {},
        // Running costs priced from the game's official market value (an empty book), with their per-hour use:
        // counted, but estimates, so a figure resting on them is marked (`newlyEstimatedCosts`)
        estimatedCost: revenue.estimatedConsumables || [],
        estimatedCostRates: revenue.estimatedRates || {},
        deathsPerHour: deaths,
        encountersPerHour: encounters,
        dps: (simResult.totalDamageDealt?.[playerHrid] || 0) / (simHours * 3600),
    };
}

/**
 * Compute percentage deltas between baseline and upgraded metrics.
 */
export function computeDeltas(baseline, upgraded) {
    const pctDelta = (base, upg) => {
        if (base === 0) return upg > 0 ? 100 : 0;
        return ((upg - base) / Math.abs(base)) * 100;
    };

    return {
        dps: pctDelta(baseline.dps, upgraded.dps),
        xp: pctDelta(baseline.xpPerHour, upgraded.xpPerHour),
        profit: pctDelta(baseline.profitPerHour, upgraded.profitPerHour),
        deaths: pctDelta(baseline.deathsPerHour, upgraded.deathsPerHour),
        encounters: pctDelta(baseline.encountersPerHour, upgraded.encountersPerHour),
    };
}

/**
 * How much of a combat row's percentage delta could be the sample.
 *
 * The labyrinth side of the advisor has had this since `attemptsNoise`: a win
 * rate measured over finite trials carries an error, and a delta between two of
 * them carries both. The combat side had nothing, so `significant` was never
 * set on a combat row, the budget planner's noise skip never fired, and a 0.3%
 * DPS "gain" measured over ninety encounters was presented exactly like a 12%
 * one measured over nine thousand.
 *
 * Every metric here is a total divided by hours, and the total is a sum over
 * encounters — so the count of encounters is the sample size, and the relative
 * error of the rate goes as 1/√n. Taking the per-encounter coefficient of
 * variation as 1 is a deliberate round number: the true figure varies by metric
 * and by zone, it is not in the SimResult, and being roughly right about the
 * order of magnitude is the whole job. Deaths are counted rather than summed,
 * so they get the Poisson √d instead, which at two deaths a run is enormous —
 * correctly, since two deaths is not a measurement of anything.
 *
 * Baseline and candidate are added in quadrature. Like `attemptsNoise` this
 * overstates: the runs share a seed, so their errors are correlated and partly
 * cancel out of the difference. Overstating costs an honest row its color;
 * understating recommends a purchase that did nothing.
 *
 * With `paired` options (the Combat Sim upgrade analysis passes them) the error is measured instead of assumed,
 * wherever both runs carry time chunks that line up: see {@link pairedDeltaNoise}. Without them (the three-argument
 * callers) every metric stays on the formula above.
 *
 * @param {Object} baselineResult - Baseline SimResult
 * @param {Object} upgradedResult - Candidate SimResult
 * @param {string} playerHrid - Whose deaths are being counted
 * @param {Object} [paired] - Opt into the paired error; see {@link pairedDeltaNoise} for the fields
 * @returns {Object} One standard error per metric, as a percentage of the metric (profit: of `profitScale`). A
 *   paired result also carries `pairedBy`, which metrics were measured from the chunks
 */
export function rateDeltaNoisePct(baselineResult, upgradedResult, playerHrid, paired = null) {
    const encounters = (result) => Math.max(1, Number(result?.encounters) || 0);
    const deaths = (result) => Math.max(1, Number(result?.deaths?.[playerHrid]) || 0);

    const quadrature = (a, b) => Math.sqrt(1 / a + 1 / b) * 100;
    const perEncounter = quadrature(encounters(baselineResult), encounters(upgradedResult));
    const perDeath = quadrature(deaths(baselineResult), deaths(upgradedResult));

    const independent = {
        dps: perEncounter,
        xp: perEncounter,
        profit: perEncounter,
        encounters: perEncounter,
        deaths: perDeath,
    };
    if (!paired) return independent;
    return pairedDeltaNoise(baselineResult, upgradedResult, playerHrid, paired, independent);
}

/** Fewest chunk pairs whose spread is trusted as an error bar (4 degrees of freedom; see `pairedSpread`) */
export const PAIRED_MIN_CHUNKS = 10;

/**
 * Fewest deaths in EACH run before their paired error replaces the count test. Rare deaths scatter as a handful of
 * ones over fifty chunks, and the spread of a few ones is not a measurement of their error: below this the verdict
 * stays the Poisson test on the counts (`deathCountsDiffer`), as it was before chunks.
 */
export const PAIRED_MIN_DEATHS = 30;

/**
 * How much wider a 95% interval is when its standard error was itself estimated from `df` degrees of freedom:
 * Student's t over the normal 1.96 (Cornish-Fisher expansion, within 0.001 of the table from 3 df up). The ±
 * every reader applies is `SIGNIFICANCE_Z` × noise, so the noise carries this factor and the test is a t-test.
 * @param {number} df - Degrees of freedom
 * @returns {number} ≥ 1
 */
export function tInflation(df) {
    if (!(df > 0)) return Infinity;
    const z = SIGNIFICANCE_Z;
    const z3 = z ** 3;
    const z5 = z ** 5;
    const z7 = z ** 7;
    const t =
        z +
        (z3 + z) / (4 * df) +
        (5 * z5 + 16 * z3 + 3 * z) / (96 * df ** 2) +
        (3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / (384 * df ** 3);
    return t / z;
}

/**
 * The two runs' chunks paired by index, or null when they cannot be: a result without chunks (one remembered
 * from before they existed, a labyrinth run), different chunk counts (different hours, or a split into a different
 * number of workers), too few of them, or a window whose length differs between the runs.
 * @param {Object} baselineResult
 * @param {Object} upgradedResult
 * @returns {Array<[Object, Object]>|null}
 */
export function pairedTimeChunks(baselineResult, upgradedResult) {
    const a = baselineResult?.timeChunks;
    const b = upgradedResult?.timeChunks;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length < PAIRED_MIN_CHUNKS) return null;
    const pairs = [];
    for (let i = 0; i < a.length; i++) {
        const ta = Number(a[i]?.t);
        const tb = Number(b[i]?.t);
        if (!(ta > 0) || !(tb > 0) || Math.abs(ta - tb) > 1e-6 * Math.max(ta, tb)) return null;
        pairs.push([a[i], b[i]]);
    }
    return pairs;
}

/**
 * Least share of the batch-means variance the neighbor correction in {@link pairedSpread} may leave: the corrected
 * error is never under 0.6 of the uncorrected one. The correction is estimated from the same handful of chunks it
 * corrects, and with no floor one replicate in five to ten came out far too narrow (coverage 76-84% on 5 h runs).
 */
export const PAIRED_SPREAD_FLOOR = 0.36;

/**
 * The variance of the sum of a run's per-chunk paired residuals, and the degrees of freedom of that estimate.
 *
 * Batch means (the sum of squares) takes the chunks as independent. They are not quite: an event that lands just
 * before a boundary in one run and just after it in the other (a kill, its XP and drops, a dungeon clear) is +1 in
 * one chunk and -1 in the next. That swing inflates each chunk's residual and cancels from the run's total, so the
 * sum of squares overstated the error, by up to 1.9x for XP on 15-minute chunks (scripts/calibrate-paired-noise.mjs;
 * the residuals' lag-1 autocorrelation was -0.12 to -0.29 there). The neighbor products put the cancellation back:
 * `Σe² + 2·Σe_i·e_(i+1)` is the variance of the total when chunks two apart are independent, scaled by
 * `n² / ((n−1)(n−2))` so it is unbiased for independent residuals around one fitted ratio. A positive lag-1
 * correlation widens the error the same way. The estimate is held at {@link PAIRED_SPREAD_FLOOR} of the batch-means
 * one, and its noisier neighbor term gets half the degrees of freedom (`⌊n/2⌋ − 1`), so the 95% range stays at or
 * above 90% coverage in every calibrated scenario. All-zero residuals (the same fights) are a variance of 0.
 * @param {Array<number>} residuals - Per chunk, in order
 * @returns {{variance: number, df: number}}
 */
export function pairedSpread(residuals) {
    const n = residuals.length;
    let squares = 0;
    let neighbors = 0;
    for (let i = 0; i < n; i++) {
        squares += residuals[i] ** 2;
        if (i > 0) neighbors += residuals[i] * residuals[i - 1];
    }
    const batchMeans = (n / (n - 1)) * squares;
    const corrected = ((n * n) / ((n - 1) * (n - 2))) * (squares + 2 * neighbors);
    return { variance: Math.max(corrected, PAIRED_SPREAD_FLOOR * batchMeans), df: Math.floor(n / 2) - 1 };
}

/**
 * Paired error of a ratio of two totals, in percent: the delta `(ΣC/ΣB − 1)` of a metric summed over paired
 * chunks. Each chunk's residual `c − R·b` (R the run ratio) has mean zero, and the variance of their sum (see
 * {@link pairedSpread}) is the variance of `ΣC − R·ΣB`; divided by ΣB it is the error of R. A residual that is
 * zero in every chunk (the two runs identical, or one a fixed multiple of the other) is an error of exactly zero.
 * @param {Array<[Object, Object]>} pairs - From {@link pairedTimeChunks}
 * @param {Function} read - Chunk → its tally of the metric
 * @returns {number|null} Null when the baseline total is not positive (the percentage has no base)
 */
function ratioNoisePct(pairs, read) {
    let sumB = 0;
    let sumC = 0;
    const values = pairs.map(([b, c]) => {
        const vb = Number(read(b)) || 0;
        const vc = Number(read(c)) || 0;
        sumB += vb;
        sumC += vc;
        return [vb, vc];
    });
    if (!(sumB > 0)) return null;
    const ratio = sumC / sumB;
    const { variance, df } = pairedSpread(values.map(([vb, vc]) => vc - ratio * vb));
    return (Math.sqrt(variance) / sumB) * 100 * tInflation(df);
}

/**
 * Per-result profit of each chunk, held for everything it was valued from: the game data, the price cache, the sale
 * tax, the player, the hours and the metrics the 0.5% check read. The baseline is valued once per analysis; any other
 * input reprices it
 */
const chunkProfitCache = new WeakMap();

/**
 * Each time chunk's profit in gold: the chunk's own kills, loot states, completions and consumables valued
 * through `calculateSimRevenue` on the run's price cache, exactly as the whole run is. Null when the chunks do
 * not add up to the run's own profit (within 0.5% of the gold moving through it): something the run's profit is
 * built from is not in the chunks, and an error bar built from the rest would be the error of the wrong thing.
 * @param {Object} result - SimResult with `timeChunks`
 * @param {Object} metrics - Its `computeMetrics`
 * @param {Object} pricing - `{gameData, playerHrid, hours, priceCache, saleTaxRate}`
 * @returns {Array<number>|null}
 */
export function chunkProfits(result, metrics, { gameData, playerHrid, hours, priceCache, saleTaxRate } = {}) {
    const chunks = result?.timeChunks;
    if (!Array.isArray(chunks) || !gameData || !metrics) return null;
    const rate = Number.isFinite(saleTaxRate) ? saleTaxRate : null;
    const held = chunkProfitCache.get(result);
    const inputs = { gameData, metrics, priceCache, saleTaxRate: rate, playerHrid, hours };
    if (held && Object.keys(inputs).every((key) => held.inputs[key] === inputs[key])) return held.profits;
    let profits = null;
    try {
        const options = { ...(priceCache ? { priceCache } : {}), ...(rate != null ? { saleTaxRate: rate } : {}) };
        profits = chunks.map((chunk) => {
            const part = {
                ...result,
                deaths: chunk.deaths || {},
                lootStates: chunk.lootStates || {},
                dungeonQtyStates: chunk.dungeonQtyStates || {},
                dungeonsCompleted: Number(chunk.dungeons) || 0,
                consumablesUsed: chunk.consumables || {},
            };
            // One "hour", so the per-hour figures are the chunk's own totals
            return calculateSimRevenue(part, gameData, playerHrid, 1, options).netPerHour;
        });
        const simHours = (Number(result.simulatedTime) || 0) / (3600 * 1e9) || hours;
        const total = profits.reduce((sum, p) => sum + p, 0);
        const whole = (Number(metrics.profitPerHour) || 0) * simHours;
        const scale =
            profitScale({ profit: metrics.profitPerHour, revenue: metrics.revenuePerHour, cost: metrics.costPerHour }) *
            simHours;
        if (!profits.every(Number.isFinite) || Math.abs(total - whole) > 0.005 * scale) profits = null;
    } catch (error) {
        console.error('[UpgradeAdvisor] Pricing time chunks failed:', error);
        profits = null;
    }
    chunkProfitCache.set(result, { inputs, profits });
    return profits;
}

/** Fewest dungeon completions in EACH run before profit is measured per completion (see {@link completionProfitSpread}) */
export const PAIRED_MIN_COMPLETIONS = 5;

/**
 * Variance of the difference of two runs' completion counts that comes from where the clock stops them, in
 * completions². Each run is paid for whole completions only, so where it stops adds at most a variance of 1/4 to its
 * count, and two runs gone out of step add one each.
 */
export const COMPLETION_CUT_VARIANCE = 0.5;

/**
 * The paired spread of the profit difference of two dungeon runs that never wiped (#1629).
 *
 * A dungeon pays in one lump per completion, so a time chunk holds a whole reward or none, and two runs a little out
 * of step put the same reward in different chunks: a spread far wider than the difference's real one. With no wipes
 * every completion is the same number of waves, so each run's completion income (chests less keys) is shared over
 * its chunks by the waves fought in them, which leaves its total as it was. What that cannot see is the clock
 * cutting the last completion, added as {@link COMPLETION_CUT_VARIANCE} completions of the dearer reward (nothing
 * when both runs fought the same fights, which are cut at the same place).
 *
 * It replaces the time-chunk spread even where that one came out narrower: with lumpy rewards a narrow one is luck
 * of where the chunk edges fell, and it fell under the real spread on short runs.
 *
 * Null, leaving the time-chunk spread alone, unless both are dungeons with no failed run and at least
 * {@link PAIRED_MIN_COMPLETIONS} completions, each from one worker: a run split over workers is cut once per worker,
 * and has more than {@link TIME_CHUNKS_PER_RUN} chunks.
 * @param {Array<Object>} results - The two SimResults, baseline first
 * @param {Array<[Object, Object]>} pairs - From {@link pairedTimeChunks}
 * @param {Array<Array<number>>} profits - Each run's {@link chunkProfits}
 * @param {boolean} sameFights - Whether every chunk of both runs fought the same
 * @param {Object} pricing - As {@link chunkProfits} takes it
 * @returns {{variance: number, df: number}|null} Variance in gold² of the two whole runs' difference
 */
function completionProfitSpread(
    results,
    pairs,
    profits,
    sameFights,
    { gameData, playerHrid, priceCache, saleTaxRate }
) {
    const counted = (result) =>
        result.isDungeon === true && result.dungeonsFailed === 0 && result.dungeonsCompleted >= PAIRED_MIN_COMPLETIONS;
    if (!results.every(counted) || pairs.length > TIME_CHUNKS_PER_RUN) return null;

    const options = { ...(priceCache ? { priceCache } : {}) };
    if (Number.isFinite(saleTaxRate)) options.saleTaxRate = saleTaxRate;
    let dearest = 0;
    const spread = results.map((result, side) => {
        // The run's completion income alone: no drink or food cost, keys included
        const whole = { ...result, consumablesUsed: {} };
        const income = calculateSimRevenue(whole, gameData, playerHrid, 1, options).netPerHour;
        const waves = pairs.reduce((sum, pair) => sum + (Number(pair[side].encounters) || 0), 0);
        if (!Number.isFinite(income) || !(waves > 0)) return null;
        dearest = Math.max(dearest, Math.abs(income / result.dungeonsCompleted));
        return pairs.map((pair, i) => {
            const paidIn = (Number(pair[side].dungeons) || 0) / result.dungeonsCompleted;
            const foughtIn = (Number(pair[side].encounters) || 0) / waves;
            return profits[side][i] + income * (foughtIn - paidIn);
        });
    });
    if (spread.includes(null)) return null;

    const totalTime = pairs.reduce((sum, [b]) => sum + Number(b.t), 0);
    const diffs = pairs.map((_, i) => spread[1][i] - spread[0][i]);
    const whole = diffs.reduce((sum, d) => sum + d, 0);
    const { variance, df } = pairedSpread(pairs.map(([b], i) => diffs[i] - (Number(b.t) / totalTime) * whole));
    const cut = sameFights ? 0 : COMPLETION_CUT_VARIANCE * dearest ** 2;
    return { variance: variance + cut, df };
}

/** Whether two tallies of numbers hold the same value under every key (a missing key reads 0) */
function sameTally(a, b) {
    for (const key of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
        if ((Number(a?.[key]) || 0) !== (Number(b?.[key]) || 0)) return false;
    }
    return true;
}

/**
 * The paired error of each metric's delta, measured from the two runs' time chunks (batch means).
 *
 * Both runs are cut into the same windows of simulated time (engine/time-chunks.js). Whatever luck the two runs
 * share (with the shared seed, all of it until they diverge) moves both sides of a window together and drops out
 * of the window's difference; what is left varies window to window, and that spread over √(windows) is the error of
 * the difference. Nothing is assumed about how correlated the runs are: two identical runs measure an error of 0,
 * two runs that went separate ways at the first swing measure the independent error, and anything between is
 * measured as it is. The same holds with the seed off (independent windows, plain batch means).
 *
 * - DPS, EXP and encounters are ratios of the two runs' totals, judged on `c − R·b` per window ({@link ratioNoisePct}).
 * - Profit is a gold difference, sized against `profitScale(baseline)` as `significantDeltas` reads it. For two
 *   dungeon runs that never wiped, the per-completion spread instead ({@link completionProfitSpread}).
 * - Deaths are measured this way only with at least {@link PAIRED_MIN_DEATHS} in each run. Rarer deaths keep the
 *   count test, and their error becomes the count test's own (√(a+b) deaths, in percent of the baseline's), so the
 *   ± printed beside them is the one the verdict used. Runs whose every window dealt the same damage, met the same
 *   encounters and lost the same units fought the same fights: their deaths error is 0.
 * - Each error carries {@link tInflation} for the degrees of freedom of its estimate ({@link pairedSpread}).
 *
 * A metric that cannot be measured (too few or misaligned chunks, a zero baseline, chunks that do not price to the
 * run's profit) keeps its independent error, and `pairedBy[metric]` says which were measured.
 *
 * @param {Object} baselineResult
 * @param {Object} upgradedResult
 * @param {string} playerHrid
 * @param {Object} paired - `{baseline, upgraded}` (both runs' `computeMetrics`), and for profit `{gameData, hours,
 *   priceCache, saleTaxRate}`
 * @param {Object} independent - The independent errors, kept wherever a metric cannot be paired
 * @returns {Object} Errors per metric, plus `pairedBy`
 */
export function pairedDeltaNoise(baselineResult, upgradedResult, playerHrid, paired, independent) {
    const noise = { ...independent };
    const pairedBy = { dps: false, xp: false, profit: false, encounters: false, deaths: false };
    noise.pairedBy = pairedBy;

    const countA = Math.max(0, Number(baselineResult?.deaths?.[playerHrid]) || 0);
    const countB = Math.max(0, Number(upgradedResult?.deaths?.[playerHrid]) || 0);
    // The count test's own error, in percent of the baseline rate (see `deathCountsDiffer`): |b − a| against
    // Z·√(a+b) is |Δ%| against Z·this. With no baseline death the delta reads +100%, against 100/√b
    if (countA > 0) noise.deaths = (Math.sqrt(countA + countB) / countA) * 100;
    else if (countB > 0) noise.deaths = 100 / Math.sqrt(countB);

    const pairs = pairedTimeChunks(baselineResult, upgradedResult);
    if (!pairs) return noise;

    const take = (key, value) => {
        if (value === null || !Number.isFinite(value)) return;
        noise[key] = value;
        pairedBy[key] = true;
    };
    take(
        'dps',
        ratioNoisePct(pairs, (chunk) => chunk.damage?.[playerHrid])
    );
    take(
        'xp',
        ratioNoisePct(pairs, (chunk) => chunk.xp?.[playerHrid])
    );
    take(
        'encounters',
        ratioNoisePct(pairs, (chunk) => chunk.encounters)
    );

    const sameFights = pairs.every(
        ([b, c]) =>
            (Number(b.damage?.[playerHrid]) || 0) === (Number(c.damage?.[playerHrid]) || 0) &&
            (Number(b.encounters) || 0) === (Number(c.encounters) || 0) &&
            sameTally(b.deaths, c.deaths)
    );
    if (sameFights) {
        noise.deaths = 0;
        pairedBy.deaths = true;
    } else if (countA >= PAIRED_MIN_DEATHS && countB >= PAIRED_MIN_DEATHS) {
        take(
            'deaths',
            ratioNoisePct(pairs, (chunk) => chunk.deaths?.[playerHrid])
        );
    }

    // Profit: each window's gold difference, less that window's share of the whole difference
    const base = paired.baseline;
    const pricing = { ...paired, playerHrid };
    const profitsA = chunkProfits(baselineResult, base, pricing);
    const profitsB = chunkProfits(upgradedResult, paired.upgraded, pricing);
    if (profitsA && profitsB && profitsA.length === pairs.length && profitsB.length === pairs.length) {
        const totalTime = pairs.reduce((sum, [b]) => sum + Number(b.t), 0);
        const diffs = pairs.map((_, i) => profitsB[i] - profitsA[i]);
        const whole = diffs.reduce((sum, d) => sum + d, 0);
        const byTime = pairedSpread(pairs.map(([b], i) => diffs[i] - (Number(b.t) / totalTime) * whole));
        const byCompletion = completionProfitSpread(
            [baselineResult, upgradedResult],
            pairs,
            [profitsA, profitsB],
            sameFights,
            pricing
        );
        const { variance, df } = byCompletion || byTime;
        const goldPerHour = Math.sqrt(variance) / (totalTime / (3600 * 1e9));
        const scale = profitScale({
            profit: base?.profitPerHour,
            revenue: base?.revenuePerHour,
            cost: base?.costPerHour,
        });
        if (scale > 0) take('profit', (goldPerHour / scale) * 100 * tInflation(df));
    }
    return noise;
}

/**
 * Whether two death counts differ by more than their Poisson error: |a - b| > Z * sqrt(a + b).
 *
 * The percentage test on `noise.deaths` cannot say this. A reduction is capped at -100% while the error bar of
 * a small count is not, so 200 deaths becoming 2 read as "within noise" (1.96 * 71% > 99%), and a real survival
 * upgrade lost its Score credit and could fold. On counts, 200 -> 2 is a 198 gap against 28, and 6 -> 3 (a
 * 0.06 -> 0.03/hr "-50%" over 100 h) is 3 against 5.9: noise.
 * @param {number} baselineDeaths - Deaths in the baseline run
 * @param {number} upgradedDeaths - Deaths in the candidate's run
 * @returns {boolean}
 */
export function deathCountsDiffer(baselineDeaths, upgradedDeaths) {
    const a = Math.max(0, Number(baselineDeaths) || 0);
    const b = Math.max(0, Number(upgradedDeaths) || 0);
    if (a === b) return false;
    return Math.abs(a - b) > SIGNIFICANCE_Z * Math.sqrt(a + b);
}

/**
 * Which of a row's deltas cleared their own error bar.
 *
 * Profit is judged in gold, not in percent. Its percentage delta is a share of the net profit, which near
 * break-even is ~0, while its error is a share of the gold moving through the fight; compared directly a
 * 500/hr gain on a 10/hr baseline read as +5,000% against a ±4% error and was called significant. With the
 * two runs' metrics in hand the gold change is held against the error on `profitScale` (the larger of
 * revenue, cost and |profit| per hour), the scale Ability order and verify already use.
 *
 * An error of exactly 0 (two runs that fought the same fights) makes any nonzero delta significant and a zero
 * delta not: the strict `>` never divides by the error.
 *
 * @param {Object} deltas - Percentage deltas from `computeDeltas`
 * @param {Object} noise - Percentage standard errors from `rateDeltaNoisePct`
 * @param {Object} [metrics] - `{ baseline, upgraded }` metrics from `computeMetrics`, for the profit verdict
 * @returns {Object} Per-metric booleans
 */
export function significantDeltas(deltas, noise, { baseline, upgraded, deathCounts } = {}) {
    const verdict = {};
    for (const key of Object.keys(deltas || {})) {
        const error = noise?.[key];
        verdict[key] = Number.isFinite(error) ? Math.abs(deltas[key]) > SIGNIFICANCE_Z * error : true;
    }
    // Deaths are counted, not summed: judged on the counts when the runs are in hand (see `deathCountsDiffer`),
    // unless the paired error measured them (enough deaths in both runs, or the same fights: `pairedDeltaNoise`)
    if ('deaths' in verdict && deathCounts && !noise?.pairedBy?.deaths) {
        verdict.deaths = deathCountsDiffer(deathCounts.baseline, deathCounts.upgraded);
    }
    const goldChange = (upgraded?.profitPerHour ?? NaN) - (baseline?.profitPerHour ?? NaN);
    if ('profit' in verdict && Number.isFinite(noise?.profit) && Number.isFinite(goldChange)) {
        const scale = profitScale({
            profit: baseline.profitPerHour,
            revenue: baseline.revenuePerHour,
            cost: baseline.costPerHour,
        });
        verdict.profit = Math.abs(goldChange) > SIGNIFICANCE_Z * (noise.profit / 100) * scale;
    }
    return verdict;
}

/** Improvement step the gold-per figures are quoted against, in percent. */
export const GOLD_PER_STEP_PCT = 0.01;

/**
 * Compute gold per 0.01% improvement for each metric.
 * Lower = better value.
 *
 * The step size only rescales the figures — it divides every row by the same
 * constant, so the ranking is identical whichever step is quoted.
 */
function computeGoldPerImprovement(cost, deltas) {
    // Unknown cost (null) must rank as Infinity, never as free
    const safeCost = cost == null ? Infinity : cost;
    // pctDelta is already in percent (e.g. 2 = 2%), so a 0.01% step means
    // dividing by pctDelta / 0.01
    const steps = (pctDelta) => Math.abs(pctDelta) / GOLD_PER_STEP_PCT;

    // Gold per improvement is cost ÷ improvement, and at or below zero cost the
    // division stops meaning anything: zero divided by any gain is zero, so
    // every free upgrade ties at the top however small its gain, and a negative
    // cost divided by a tiny gain runs off to minus infinity, so the *worst*
    // paying-for-itself swap outranks the best one. Below zero the figure is
    // therefore the net gold itself — what the swap actually hands back — which
    // keeps every one of them above every purchase while ordering them among
    // themselves by size rather than by how nearly their gain vanished.
    const atOrBelowFree = (pctDelta) => (safeCost <= 0 && pctDelta !== 0 ? safeCost : null);

    const goldPer = (pctDelta) => {
        if (pctDelta <= 0) return Infinity;
        return atOrBelowFree(pctDelta) ?? safeCost / steps(pctDelta);
    };

    // For deaths, fewer is better — use negative delta (reduction)
    const goldPerReduction = (pctDelta) => {
        if (pctDelta >= 0) return Infinity; // Deaths didn't decrease
        return atOrBelowFree(pctDelta) ?? safeCost / steps(pctDelta);
    };

    return {
        dps: goldPer(deltas.dps),
        xp: goldPer(deltas.xp),
        profit: goldPer(deltas.profit),
        encounters: goldPer(deltas.encounters),
        deaths: goldPerReduction(deltas.deaths),
    };
}

/** Hours in a year, for annualising an hourly profit gain. */
const HOURS_PER_YEAR = 24 * 365;

/**
 * Extra simulated time a candidate may take to reach the baseline's fight
 * count. Upgrades usually kill faster and need less, but a defensive swap can
 * need more, and a run cut short by the clock is no longer paired.
 */
export const PAIRED_TIME_HEADROOM = 3;

/**
 * Make every run in a comparison play exactly as many fights as the baseline
 * did.
 *
 * The advisor ranks by the *difference* two loadouts make, and shares one seed
 * across the baseline and every candidate so their random draws cancel out of
 * that difference. That cancellation needs the runs to line up fight for fight.
 * Stopping each on its own precision would end them at different points on
 * different slices of the sequence and throw the pairing away, leaving a
 * one-point delta to be read off two independently noisy numbers.
 *
 * A time budget breaks it more quietly: a candidate that kills faster fits more
 * fights into the same hours, so the two runs cover different encounters
 * altogether. Taking the count from the baseline keeps the sample the time
 * budget would have bought, while making it identical across candidates.
 *
 * @param {Object} baselineResult - The baseline run's SimResult
 * @returns {Object} A stopping rule pinned to that fight count
 */
export function pairedTrialRule(baselineResult) {
    const trials = Math.max(1, Math.floor(Number(baselineResult?.labyAttemptCount) || 0));
    return { minTrials: trials, maxTrials: trials };
}

/**
 * A roster as it stands once a candidate is applied to one of its players. A raw combat-level candidate moves who
 * is highest level, so the party level-gap XP penalty of every member is recomputed; any other candidate leaves
 * the roster as it was.
 * @param {Array<Object>} playerDTOs - The roster with the candidate already applied to its player
 * @param {Object} candidate - The candidate applied
 * @returns {Array<Object>} `playerDTOs` itself, or copies of its players with the penalties recomputed
 */
export function withLevelGapsFor(playerDTOs, candidate) {
    if (candidate?.type !== 'combat_level') return playerDTOs;
    const roster = playerDTOs.map((player) => (player ? { ...player } : player));
    recomputeLevelGapDebuffs(roster);
    return roster;
}

/**
 * The running costs a candidate's run counted at zero that the baseline's did not: an extra coffee or key with no
 * price. Profit built on them is an upper bound (the real spend only lowers it), so the row's profit gain, ROI and
 * payback are provisional rather than figures.
 * @param {Object} baseline - `computeMetrics` of the baseline
 * @param {Object} upgraded - `computeMetrics` of the candidate (or the basket)
 * @returns {string[]} Names nothing priced that the baseline did not leave unpriced, or that the candidate spends
 *   more of (per hour, past a 2% sampling margin); empty when every expense of the candidate was priced
 */
export function newlyUnpricedCosts(baseline, upgraded) {
    const already = new Set(baseline?.unpricedCost || []);
    const baseRates = baseline?.unpricedCostRates || {};
    const upRates = upgraded?.unpricedCostRates || {};
    return (upgraded?.unpricedCost || []).filter((name) => {
        if (!already.has(name)) return true;
        // Unpriced in both runs, but the candidate spends more of it: the extra is counted as free too, so the
        // profit gain is still a ceiling. A hair of difference between two sampled runs is not "more"
        const base = baseRates[name];
        const up = upRates[name];
        return Number.isFinite(base) && Number.isFinite(up) && up > base * (1 + UNPRICED_MORE_TOLERANCE);
    });
}

/**
 * An unpriced drink being removed was free in the baseline, so its saved cost is unknown too. Unlike an added
 * unpriced expense, this does not make the profit gain an upper bound. Keep it out of economic rankings while
 * still allowing XP/DPS comparisons. Revenue's missing-item identifiers are the game's item hrids.
 * @param {Object} baseline - Baseline metrics
 * @param {Object[]} candidates - Changes being compared with that baseline
 * @returns {string[]} Unpriced outgoing drink hrids
 */
function unpricedReplacedDrinks(baseline, candidates) {
    const unpriced = new Set(baseline?.unpricedCost || []);
    return [
        ...new Set(
            candidates
                .filter(
                    (candidate) =>
                        candidate?.type === 'drink' &&
                        candidate.currentHrid &&
                        candidate.currentHrid !== candidate.upgradeHrid &&
                        unpriced.has(candidate.currentHrid)
                )
                .map((candidate) => candidate.currentHrid)
        ),
    ];
}

/** How much more of an already-unpriced item a candidate must spend, as a share, before it counts as more */
const UNPRICED_MORE_TOLERANCE = 0.02;

/**
 * The running costs whose estimated price (the game's market value, read for an empty order book) moves a
 * comparison: an item priced that way in either run whose use per hour differs between the two, past the same 2%
 * sampling margin `newlyUnpricedCosts` allows. One used at the same rate in both cancels out of the gain and is not
 * named. The figures are still counted: this only says which of them rest on an estimate.
 * @param {Object} baseline - `computeMetrics` of the baseline
 * @param {Object} upgraded - `computeMetrics` of the candidate (or the basket)
 * @returns {string[]} Item hrids, empty when nothing estimated moves the comparison
 */
export function newlyEstimatedCosts(baseline, upgraded) {
    const baseRates = baseline?.estimatedCostRates || {};
    const upRates = upgraded?.estimatedCostRates || {};
    const named = new Set([...(baseline?.estimatedCost || []), ...(upgraded?.estimatedCost || [])]);
    return [...named].filter((name) => {
        const base = Number(baseRates[name]) || 0;
        const up = Number(upRates[name]) || 0;
        return Math.abs(up - base) > Math.max(base, up) * UNPRICED_MORE_TOLERANCE;
    });
}

/**
 * Economics with an unknown running cost marked: no ROI or repay time is quoted (a finite figure would read as a
 * measurement), and the result says which items were missing.
 * @param {Object} economics - From {@link computeEconomics}
 * @param {string[]} costUnpriced - Missing costs affecting the comparison
 * @param {string[]} [costUnpricedBaseline] - Missing outgoing drinks in the baseline
 * @returns {Object} `economics` unchanged when nothing is missing
 */
export function withUnknownCost(economics, costUnpriced, costUnpricedBaseline = []) {
    if (!costUnpriced?.length) return economics;
    return {
        ...economics,
        // paybackHours stays: it is the cost over the BASELINE's profit rate, which this candidate's missing
        // running cost does not touch (it is Infinity already when the purchase price itself is unknown)
        repayHours: Infinity,
        roiAnnualPct: null,
        provisional: true,
        costUnpriced,
        ...(costUnpricedBaseline.length ? { costUnpricedBaseline, paybackHours: Infinity } : {}),
    };
}

/**
 * The economics of a free talisman row (a spare swapped in, a tried belt already held): free would read payback 0, repay 0 and an infinite return, which would put a swap
 * that did not clear its error bar first in every column. Repay and return need a profit gain that cleared its bar;
 * the payback needs some axis that did. `significantBy` is two-sided, so a loss past its bar counts as no gain.
 * Every place that rebuilds a row's economics (the close-call re-sim) goes through this.
 * @param {Object} row - A measured row
 * @returns {Object} The row's economics, corrected
 */
export function freeSwapEconomics(row) {
    const economics = row.economics;
    if (!economics || !isFreeTalismanRow(row.candidate)) return economics;
    const by = row.significantBy || {};
    const out = { ...economics };
    if (!by.profit || !(economics.profitGainPerHour > 0)) {
        out.repayHours = Infinity;
        out.roiAnnualPct = null;
    }
    if (!Object.values(by).some(Boolean) || !clearsNoiseAsImprovement(row)) out.paybackHours = Infinity;
    return out;
}

/**
 * How long the upgrade takes to afford, and how long it takes to pay for itself.
 *
 * Gold per 0.01% answers "which upgrade is the most efficient". These answer a
 * different question — "is it worth buying at all" — and the two often disagree.
 * An upgrade with an excellent gold-per-DPS figure and a nine-month payback is
 * still a bad purchase for anyone whose bankroll is the binding constraint.
 *
 * Both are derived from the averaged profit figures rather than any single run.
 * A profit delta thin enough to be RNG would otherwise send the repay period
 * asymptotic, and a table cell reading "412 years" from noise is worse than
 * useless — it looks like a measurement.
 *
 * @param {number|null} cost - Gold cost; null means unknown, never free
 * @param {Object} baseline - Baseline metrics ({ profitPerHour })
 * @param {Object} upgraded - Upgraded metrics ({ profitPerHour })
 * @returns {Object} { profitGainPerHour, paybackHours, repayHours } — hours are
 *   Infinity when the cost is unknown, or when the relevant profit is not positive
 */
export function computeEconomics(cost, baseline, upgraded) {
    const safeCost = cost == null ? Infinity : cost;
    const profitGainPerHour = (upgraded?.profitPerHour ?? 0) - (baseline?.profitPerHour ?? 0);

    // Free is free: nothing to save up for. It only repays if it earns something, though: a free coffee swap that
    // loses profit read "free" under Repay and sorted first
    if (safeCost <= 0) {
        const gains = profitGainPerHour > 0;
        return {
            profitGainPerHour,
            paybackHours: 0,
            repayHours: gains ? 0 : Infinity,
            roiAnnualPct: gains ? Infinity : null,
        };
    }

    const basePerHour = baseline?.profitPerHour ?? 0;
    return {
        profitGainPerHour,
        paybackHours: basePerHour > 0 ? safeCost / basePerHour : Infinity,
        repayHours: profitGainPerHour > 0 ? safeCost / profitGainPerHour : Infinity,
        // A year of the added profit against the outlay. Null when the cost is
        // unknown — zero would read as "no return" rather than "no idea"
        roiAnnualPct: Number.isFinite(safeCost) ? (profitGainPerHour * HOURS_PER_YEAR * 100) / safeCost : null,
    };
}

/** Placings that earn points in the rank score, best first. */
export const RANK_PLACES = 5;

/**
 * Score keys each verify metric speaks for. A verify re-measures one axis on fresh seeds; when it judges that the
 * row did not hold up, the Score stops crediting the row for that axis. Repay and ROI are the profit gain over the
 * cost, so a profit verdict covers them. `balanced` is the blend of every axis (it is what the Score itself
 * measures), so a refutation there leaves the row with none of them.
 */
export const VERIFY_SCORE_KEYS = {
    profit: ['profit', 'repay', 'roi'],
    xp: ['xp'],
    dps: ['dps'],
    eph: ['encounters'],
    deaths: ['deaths'],
    balanced: ['dps', 'xp', 'profit', 'encounters', 'deaths', 'repay', 'roi'],
};

/**
 * A row's figure in one Score column, or no figure when a verify refuted that axis (`row.verifyRefuted`, stamped
 * by the screen from the verdicts it holds). No figure is `Infinity` where cheaper is better and null for ROI:
 * what the column already gives a row that did not move the axis. A verify that did not confirm a row measured
 * its gain inside its own error of zero, and a worse one below it, so the verified gain the Score may credit is
 * none: the figure is replaced, not docked by a made-up penalty.
 * @param {Object} row - A result row
 * @param {string} key - A SCORE_METRICS key
 * @param {number|null|undefined} figure - The figure the row had from the analysis
 * @returns {number|null|undefined}
 */
function axisFigure(row, key, figure) {
    if (!row?.verifyRefuted?.includes(key)) return figure;
    return key === 'roi' ? null : Infinity;
}

/**
 * Metrics the Score can be built from, and which direction is good.
 *
 * Only value metrics appear here — every one weighs a result against what it
 * costs. Raw deltas are deliberately absent: ranking by ΔDPS alone rewards
 * whatever is most expensive, which is the opposite of what the score is for.
 */
export const SCORE_METRICS = [
    { key: 'dps', label: 'Gold/0.01% DPS', lowerIsBetter: true, value: (r) => axisFigure(r, 'dps', r.goldPer?.dps) },
    { key: 'xp', label: 'Gold/0.01% EXP', lowerIsBetter: true, value: (r) => axisFigure(r, 'xp', r.goldPer?.xp) },
    {
        key: 'profit',
        label: 'Gold/0.01% Profit',
        lowerIsBetter: true,
        value: (r) => axisFigure(r, 'profit', r.goldPer?.profit),
    },
    {
        key: 'encounters',
        label: 'Gold/0.01% EPH',
        lowerIsBetter: true,
        value: (r) => axisFigure(r, 'encounters', r.goldPer?.encounters),
    },
    {
        key: 'deaths',
        label: 'Gold/0.01% DPH',
        lowerIsBetter: true,
        // A deaths change inside its Poisson error bar is a count of one or two deaths, not a measurement: it
        // scores nothing. A row with no verdict (an older run) keeps the figure it had.
        value: (r) => axisFigure(r, 'deaths', r.significantBy?.deaths === false ? Infinity : r.goldPer?.deaths),
    },
    {
        key: 'repay',
        label: 'Repay time',
        lowerIsBetter: true,
        // A free row reads repay 0 whatever it earns (see computeEconomics). One that earns nothing, or loses
        // profit, repays nothing: it must not take the best repay placing over a row that does.
        value: (r) =>
            axisFigure(
                r,
                'repay',
                r.economics?.repayHours === 0 && r.economics?.profitGainPerHour <= 0
                    ? Infinity
                    : r.economics?.repayHours
            ),
    },
    {
        key: 'roi',
        label: 'ROI (1yr)',
        lowerIsBetter: false,
        // A row ruled out early has a quick run's return, which must not take a placing from a full row's
        value: (r) => axisFigure(r, 'roi', r.stoppedEarly ? null : r.economics?.roiAnnualPct),
    },
];

/**
 * Metrics scored unless the user says otherwise.
 *
 * ROI is off by default because it is `profit gain / cost` and repay time is
 * `cost / profit gain` — the same ratio inverted. Scoring both counts one
 * signal twice, exactly the trap that keeps the Time column out of the list.
 */
export const DEFAULT_SCORE_KEYS = ['dps', 'xp', 'profit', 'encounters', 'deaths', 'repay'];

/**
 * Score every candidate by how often it places well across the value metrics.
 *
 * Sorting by one column answers only that column's question, and a candidate
 * that is second-best at everything never surfaces. Ranking within each metric
 * and summing the placings finds those all-rounders.
 *
 * The scoring is deliberately ordinal, and that is also its limitation: winning
 * a metric by a mile scores exactly what winning it by a hair scores. That is
 * also its strength — see `assignScores` for the percent-of-best alternative and
 * why the gear table still defaults to this one.
 *
 * The Time column (cost over current profit rate) is excluded on purpose.
 * Baseline profit is one number shared by every row, so dividing each cost by it
 * preserves the cost ordering exactly — Time is the Cost column in hours, and
 * scoring it would count cost twice. Repay is the one that carries new
 * information, dividing by a gain that differs per row.
 *
 * Ties share a placing, so two candidates that measure identically cannot be
 * separated by list order.
 *
 * Mutates and returns the rows, adding `score` and a `rankPoints` breakdown.
 *
 * @param {Array<Object>} results - Rows carrying `goldPer` and `economics`
 * @param {Object} [options]
 * @param {Array<string>} [options.keys=DEFAULT_SCORE_KEYS] - SCORE_METRICS keys to count
 * @param {number} [options.places=RANK_PLACES] - How many placings earn points
 * @param {Array<Object>} [options.metrics=SCORE_METRICS] - Metric definitions to choose from, for a table
 *   that reads the same keys off different figures (the Combat levels table's Hours/0.01%)
 * @returns {Array<Object>} The same rows
 */
export function assignRankScores(results, options = {}) {
    const places = options.places ?? RANK_PLACES;
    const keys = options.keys ?? DEFAULT_SCORE_KEYS;
    const metrics = (options.metrics ?? SCORE_METRICS).filter((m) => keys.includes(m.key));

    for (const row of results) {
        row.rankPoints = {};
        // A row carries one scale's breakdown at a time, so the detail line
        // cannot mix a stale percent-of-best with fresh placings
        delete row.scoreParts;
        row.score = 0;
    }
    // A cheaper-coffee swap is a trade, not an upgrade: it scores 0 and takes no placing from a real one
    const ranked = results.filter((row) => !isUnrankedSwap(row));

    for (const metric of metrics) {
        const ladder = [...new Set(ranked.map(metric.value).filter((v) => Number.isFinite(v)))]
            .sort((a, b) => (metric.lowerIsBetter ? a - b : b - a))
            .slice(0, places);
        if (!ladder.length) continue;

        for (const row of ranked) {
            const index = ladder.indexOf(metric.value(row));
            if (index === -1) continue;
            row.rankPoints[metric.key] = { label: metric.label, place: index + 1, points: places - index };
            row.score += places - index;
        }
    }

    return results;
}

/**
 * Every row's figure in one Score column as a percentage of the column's best.
 *
 * Best is 100. A cheaper-is-better figure scores `100 × best ÷ row` and a
 * higher-is-better one `100 × row ÷ best`, so a row twice as expensive per 0.01%
 * as the cheapest reads 50 — the gap is in the number, not just the order.
 *
 * What cannot be a ratio is settled first, the same way for every table:
 *
 * - **No figure** — null, NaN, a cheaper-is-better `Infinity` (no improvement at
 *   all), or a higher-is-better figure at or below zero (a loss) — scores 0. It
 *   still counts toward the row's average, so a row that is worse than baseline
 *   in most columns cannot ride one good column past a row that is good in all.
 * - **Free or better than free** on a cheaper-is-better column (zero, or the
 *   negative net gold a swap hands back) scores 100: nothing that costs gold can
 *   beat it, and a ratio against zero means nothing. Purchases are then measured
 *   against the cheapest of themselves, so they still spread out below it.
 * - **Unbounded** on a higher-is-better column (an `Infinity` ROI, a free gain)
 *   scores 100 the same way; finite figures are measured against the largest
 *   finite one.
 *
 * A column in which no row has a figure says nothing about any of them and
 * returns null, so the caller can leave it out of every row's average.
 *
 * `place` is the row's 1-based position among the distinct figures (ties share
 * one), or null where the row had none — kept so the breakdown can say both how
 * far behind a row is and where that leaves it.
 *
 * @param {Array<*>} values - One figure per row
 * @param {boolean} lowerIsBetter - Whether the smallest figure is best
 * @returns {Array<{pct: number, place: number|null}>|null} Per row, in order; null when the column is empty
 */
export function percentOfBest(values, lowerIsBetter) {
    const usable = (v) => {
        if (typeof v !== 'number' || Number.isNaN(v)) return false;
        return lowerIsBetter ? v !== Infinity : v > 0;
    };
    const present = values.filter(usable);
    if (!present.length) return null;

    // The figure every positive, finite one is measured against
    const ratioFigures = present.filter((v) => Number.isFinite(v) && v > 0);
    const best = ratioFigures.length ? (lowerIsBetter ? Math.min(...ratioFigures) : Math.max(...ratioFigures)) : null;

    const ladder = [...new Set(present)].sort((a, b) => (lowerIsBetter ? a - b : b - a));

    return values.map((v) => {
        if (!usable(v)) return { pct: 0, place: null };
        const place = ladder.indexOf(v) + 1;
        // Free, paying back, or unbounded: at least as good as anything with a ratio
        if (!Number.isFinite(v) || v <= 0) return { pct: 100, place };
        return { pct: lowerIsBetter ? (100 * best) / v : (100 * v) / best, place };
    });
}

/**
 * Score every candidate by how close it comes to the best row in each value
 * metric, averaged.
 *
 * Sorting by one column answers only that column's question, and a candidate
 * that is nearly the best at everything never surfaces. Each scored column gives
 * a row its percentage of that column's best (see `percentOfBest`), and the
 * Score is the mean of those over the columns that had any figure: 0–100, where
 * 100 is a row that is best in everything counted.
 *
 * The alternative to `assignRankScores`, chosen per table. Placings say who came
 * where and nothing about by how much — a combat level 4–5× slower per 0.01%
 * than the winner sits right behind it on placings alone — so the Combat levels
 * table defaults to this. The gear table defaults to placings instead, because
 * a value-for-cost column can hold one extreme outlier: a near-free swap with a
 * tiny Gold/0.01% makes every other row's share of it round to about 0, and the
 * column stops separating anything. Placings are immune to that.
 *
 * The Time column (cost over current profit rate) is excluded on purpose.
 * Baseline profit is one number shared by every row, so dividing each cost by it
 * preserves the cost ordering exactly — Time is the Cost column in hours, and
 * scoring it would count cost twice. Repay is the one that carries new
 * information, dividing by a gain that differs per row.
 *
 * Mutates and returns the rows, adding `score` (unrounded; round to show it) and
 * `scoreParts`, keyed by metric: `{ label, pct, place }` for every counted column.
 *
 * @param {Array<Object>} results - Rows carrying `goldPer` and `economics`
 * @param {Object} [options]
 * @param {Array<string>} [options.keys=DEFAULT_SCORE_KEYS] - SCORE_METRICS keys to count
 * @param {Array<Object>} [options.metrics=SCORE_METRICS] - Metric definitions to choose from, for a table
 *   that reads the same keys off different figures (the Combat levels table's Hours/0.01%)
 * @returns {Array<Object>} The same rows
 */
export function assignScores(results, options = {}) {
    const keys = options.keys ?? DEFAULT_SCORE_KEYS;
    const metrics = (options.metrics ?? SCORE_METRICS).filter((m) => keys.includes(m.key));

    for (const row of results) {
        row.scoreParts = {};
        delete row.rankPoints;
        row.score = 0;
    }
    // A cheaper-coffee swap is a trade, not an upgrade: it scores 0 and is not what the others are measured against
    const ranked = results.filter((row) => !isUnrankedSwap(row));

    let counted = 0;
    for (const metric of metrics) {
        const column = percentOfBest(ranked.map(metric.value), metric.lowerIsBetter);
        if (!column) continue;
        counted++;
        ranked.forEach((row, i) => {
            row.scoreParts[metric.key] = { label: metric.label, ...column[i] };
            row.score += column[i].pct;
        });
    }

    if (counted) for (const row of ranked) row.score /= counted;
    return results;
}

// ─── Labyrinth Buff Upgrade Candidates ──────────────────────────────────────

const LABYRINTH_BUFF_DEFS = [
    {
        key: 'labyrinthCombatDamageLevel',
        name: 'Combat Damage',
        step: 0.01,
        maxLevel: 12,
        tokenCost: 40,
        category: 'combat',
        uniqueKey: 'combat_damage',
        typeHrid: '/buff_types/damage',
        valueKey: 'ratioBoost',
    },
    {
        key: 'labyrinthAttackSpeedLevel',
        name: 'Attack Speed',
        step: 0.01,
        maxLevel: 12,
        tokenCost: 40,
        category: 'combat',
        uniqueKey: 'attack_speed',
        typeHrid: '/buff_types/attack_speed',
        valueKey: 'ratioBoost',
    },
    {
        key: 'labyrinthCastSpeedLevel',
        name: 'Cast Speed',
        step: 0.01,
        maxLevel: 12,
        tokenCost: 40,
        category: 'combat',
        uniqueKey: 'cast_speed',
        typeHrid: '/buff_types/cast_speed',
        valueKey: 'flatBoost',
    },
    {
        key: 'labyrinthCriticalRateLevel',
        name: 'Critical Rate',
        step: 0.01,
        maxLevel: 12,
        tokenCost: 40,
        category: 'combat',
        uniqueKey: 'critical_rate',
        typeHrid: '/buff_types/critical_rate',
        valueKey: 'flatBoost',
    },
    {
        key: 'labyrinthSkillActionSpeedLevel',
        name: 'Skilling Speed',
        step: 0.01,
        maxLevel: 12,
        tokenCost: 40,
        category: 'skilling',
        metric: 'actionSpeedBonus',
    },
    {
        key: 'labyrinthSkillingEfficiencyLevel',
        name: 'Skilling Efficiency',
        step: 0.01,
        maxLevel: 12,
        tokenCost: 40,
        category: 'skilling',
        metric: 'efficiencyBonus',
    },
    {
        key: 'labyrinthSkillingSuccessLevel',
        name: 'Success Rate',
        step: 0.005,
        maxLevel: 12,
        tokenCost: 40,
        category: 'skilling',
        metric: 'successBonus',
    },
    {
        key: 'labyrinthSkillingDoubleProgressLevel',
        name: 'Double Progress',
        step: 0.01,
        maxLevel: 12,
        tokenCost: 40,
        category: 'skilling',
        metric: 'doubleProgressBonus',
    },
    {
        key: 'labyrinthExperienceLevel',
        name: 'Experience',
        step: 0.01,
        maxLevel: 12,
        tokenCost: 80,
        category: 'experience',
    },
];

const LABYRINTH_SKILLS = [
    '/skills/woodcutting',
    '/skills/foraging',
    '/skills/milking',
    '/skills/cooking',
    '/skills/brewing',
    '/skills/cheesesmithing',
    '/skills/crafting',
    '/skills/tailoring',
    '/skills/alchemy',
    '/skills/enhancing',
];

/**
 * Generate labyrinth buff upgrade candidates from characterInfo.
 *
 * `levels` overrides where a current level is read from, for a panel that is
 * simulating token levels other than the ones the character owns: a row reading
 * "Damage Lv3 → Lv4" beside sims run at Damage 8 would be pricing a purchase
 * that has already been assumed. Absent, this reads the live character, which
 * is what every caller did before the Lab Sim could set them.
 *
 * @param {Object} [levels] - buffKey → level to step from; defaults to characterInfo
 * @returns {Array} Buff candidates with type 'labyrinth_buff'
 */
export function generateLabyrinthBuffCandidates(levels = null) {
    const info = levels && typeof levels === 'object' ? levels : dataManager.characterData?.characterInfo;
    if (!info) return [];

    const candidates = [];
    for (const def of LABYRINTH_BUFF_DEFS) {
        const currentLevel = Math.max(0, Math.floor(Number(info[def.key]) || 0));
        if (currentLevel >= def.maxLevel) continue;

        candidates.push({
            type: 'labyrinth_buff',
            category: def.category,
            buffKey: def.key,
            currentLevel,
            step: def.step,
            tokenCost: def.tokenCost * (currentLevel + 1),
            description: `${def.name} Lv${currentLevel}\u2192${currentLevel + 1}`,
            uniqueKey: def.uniqueKey,
            typeHrid: def.typeHrid,
            valueKey: def.valueKey,
            metric: def.metric,
        });
    }
    return candidates;
}

/**
 * Clone labyrinth combat buffs with +1 to a specific buff.
 * @param {Array} baseBuffs - Current labyrinth combat buffs
 * @param {Object} candidate - Buff candidate with uniqueKey/typeHrid/valueKey/step
 * @returns {Array} Modified buffs array
 */
export function buildModifiedCombatBuffs(baseBuffs, candidate) {
    const uniqueHrid = `/buff_uniques/labyrinth_upgrade_${candidate.uniqueKey}`;
    const modified = JSON.parse(JSON.stringify(baseBuffs));

    const existing = modified.find((b) => b.uniqueHrid === uniqueHrid);
    if (existing) {
        existing[candidate.valueKey] += candidate.step;
    } else {
        const buff = {
            uniqueHrid,
            typeHrid: candidate.typeHrid,
            ratioBoost: 0,
            ratioBoostLevelBonus: 0,
            flatBoost: 0,
            flatBoostLevelBonus: 0,
            startTime: '0001-01-01T00:00:00Z',
            duration: 0,
        };
        buff[candidate.valueKey] = candidate.step;
        modified.push(buff);
    }
    return modified;
}

/**
 * The cost breakdown an all-fights gold row carries, or null where it has nothing to break down: a token, a combat level (paid in experience), a
 * shrine (its own field), an ability order (a re-ordering) or a swap that buys nothing. A failed
 * read leaves the row without one rather than without a table.
 * @param {Object} candidate - The row's candidate
 * @param {Object} gameData - Game data payload
 * @param {number|null} cost - The row's Cost, which a drawn shared route must land on
 * @returns {Object|null}
 */
function allFightsCostDetail(candidate, gameData, cost) {
    // A talisman row carries its own cost story (orbs, a tried belt), though it is no single market purchase
    if ((candidate.noPurchase && !isTalismanCandidate(candidate)) || candidate.abilityOrder) return null;
    if (['guild_shrine', 'labyrinth_buff', 'combat_level'].includes(candidate.type)) return null;
    try {
        const isSelf = candidate.isSelf !== false;
        return detailForCost(explainLabCandidateCost(candidate, gameData, isSelf), cost, candidate, gameData, isSelf);
    } catch (error) {
        console.error('[UpgradeAdvisor] Reading the all-fights cost breakdown failed:', error);
        return null;
    }
}

/**
 * A breakdown kept on an all-fights row only when it lands on the row's Cost. The Watch and Save buttons read
 * a row's breakdown for their price, so one that disagrees with the Cost cell would watch a figure the table
 * never showed. The forced-armor and hand-checked rows always carried theirs (their notes read it), and keep it.
 * @param {Object|null} detail - From `allFightsCostDetail`
 * @param {number|null} cost - The row's Cost
 * @param {Object} candidate - The row's candidate
 * @returns {Object|null}
 */
export function matchingCostDetail(detail, cost, candidate) {
    if (!detail) return null;
    if (candidate.keptItems?.length || candidate.checkedSwap) return withoutStaleRoute(detail, cost);
    const net = detail.net;
    const agrees =
        (cost == null && net == null) || (Number.isFinite(cost) && Number.isFinite(net) && Math.abs(cost - net) <= 1);
    return agrees ? detail : null;
}

/**
 * A breakdown whose shared route no longer lands on the row's Cost is dropped: its figures and its shopping
 * are a route the Cost was not priced by (the bag or the book moved between pricing and drawing).
 * @param {Object|null} detail - A row's breakdown
 * @param {number|null} cost - The row's Cost
 * @returns {Object|null}
 */
function withoutStaleRoute(detail, cost) {
    if (!detail?.sharedRoute?.applied) return detail;
    return Number.isFinite(cost) && Math.abs(detail.net - cost) <= 1 ? detail : null;
}

/**
 * A row's breakdown at drawing time that agrees with its Cost: where the shared route now applies but the
 * Cost was priced on the advisor's own quote (a pre-priced row, a bag or book that moved during the sims),
 * the advisor's own breakdown, so the row keeps its figure and its explanation together.
 * @param {Object|null} detail - The breakdown just drawn
 * @param {number|null} cost - The row's Cost
 * @param {Object} candidate - The row's candidate
 * @param {Object} gameData - Game data payload
 * @param {boolean} isSelf - Whether the row is the live character's
 * @returns {Object|null}
 */
function detailForCost(detail, cost, candidate, gameData, isSelf) {
    if (!detail?.sharedRoute?.applied) return detail;
    if (Number.isFinite(cost) && Math.abs(detail.net - cost) <= 1) return detail;
    return withSaleTaxOf(candidate, () => explainLabCandidateCostAtTax(candidate, gameData, isSelf, false));
}

/**
 * The breakdown behind a route-priced Cost, taken when the Cost is, so the row draws and shops the very route
 * it was ranked on even if the bag or the book moves while its sims run. Null for a row on the advisor's own
 * quote, which keeps drawing its breakdown as before.
 * @param {Object} candidate - The priced candidate
 * @param {number|null} cost - Its Cost
 * @param {Object} gameData - Game data payload
 * @param {boolean} isSelf - Whether the row is the live character's
 * @returns {Object|null}
 */
function routeDetailAtPricing(candidate, cost, gameData, isSelf) {
    try {
        if (!Number.isFinite(cost) || !sharedRouteMayApply(candidate, gameData, isSelf)) return null;
        const detail = explainLabCandidateCost(candidate, gameData, isSelf);
        return detail?.sharedRoute?.applied && Math.abs(detail.net - cost) <= 1 ? detail : null;
    } catch (error) {
        console.error('[UpgradeAdvisor] Reading a route-priced breakdown failed:', error);
        return null;
    }
}

/**
 * Rows a caller works out with simulations of its own (the Lab's talisman rows rank their lines first), as part of
 * the run: its simulations count toward the run's one total.
 * @param {Function|null} prepare - `({sims, work, onProgress}) => Promise<{candidates, sims}>`; `sims` handed in is what the
 *   run plans without them, returned is what preparing them ran
 * @param {number} sims
 * @param {Function|undefined} onProgress
 * @param {Function} keyOf - What tells two rows apart
 * @param {Map} taken - Keys the run already has
 * @param {number} [work] - The time `sims` take, in simulations with every worker busy (see {@link laneCost})
 * @returns {Promise<{candidates: Array<Object>, sims: number}>} Each change once
 */
async function preparedRows(prepare, sims, onProgress, keyOf, taken, work = sims) {
    const prepared = prepare ? await prepare({ sims, work, onProgress }) : null;
    const fresh = new Map();
    for (const candidate of prepared?.candidates || []) {
        const key = keyOf(candidate);
        if (!taken.has(key) && !fresh.has(key)) fresh.set(key, candidate);
    }
    return { candidates: [...fresh.values()], sims: prepared?.sims || 0 };
}

/** @returns {string} The name of a row that could not be put on a build, logged with why */
function leftOutRow(candidate, error) {
    console.error('[UpgradeAdvisor] Left a row out that could not be applied:', candidate.description, error);
    return candidate.description;
}

/** @returns {string|null} What the status line says of rows left out because they could not be applied */
function unappliedNote(rows) {
    return rows.length ? `Left out, could not be put on a loadout: ${rows.join('; ')}.` : null;
}

/**
 * Whether a change in win rate is larger than the error of the two samples behind it, each `trials` fights long.
 * @param {number} winRate
 * @param {number} baseWinRate
 * @param {number} trials
 * @returns {boolean}
 */
function winRateDeltaClears(winRate, baseWinRate, trials) {
    const variance = [winRate, baseWinRate].reduce((sum, p) => sum + (p * (1 - p)) / Math.max(1, trials), 0);
    return Math.abs(winRate - baseWinRate) > SIGNIFICANCE_Z * Math.sqrt(variance);
}

/**
 * Cost breakdown for a lab candidate, noting resale that was deliberately not
 * credited because the replaced gear is being kept for other floors.
 * @param {Object} candidate - Upgrade candidate
 * @param {Object} gameData - Game data payload
 * @param {boolean} [isSelf=true] - False for a player other than the live character
 * @returns {Object} Breakdown from explainUpgradeCost plus kept-gear detail
 */
export function explainLabCandidateCost(candidate, gameData, isSelf = true) {
    return withSaleTaxOf(candidate, () => explainLabCandidateCostAtTax(candidate, gameData, isSelf));
}

/**
 * `explainLabCandidateCost` at whatever sell tax is in force.
 * @param {Object} candidate - Upgrade candidate
 * @param {Object} gameData - Game data payload
 * @param {boolean} isSelf - Whether the row is the live character's
 * @returns {Object}
 */
function explainLabCandidateCostAtTax(candidate, gameData, isSelf, route = true) {
    // With route false: the advisor's own breakdown, no shared route weighed
    const detail = route
        ? explainUpgradeCost(candidate, gameData, isSelf)
        : explainUpgradeCostAtTax(candidate, gameData, isSelf);
    if (!candidate.keptItems?.length) return detail;

    const nameOf = (hrid) => gameData?.itemDetailMap?.[hrid]?.name || hrid.split('/').pop().replace(/_/g, ' ');
    detail.kept = candidate.keptItems.map((item) => {
        const resolved = resolveKeep(item.hrid, item.enhancementLevel || 0);
        const { price } = resolved;
        return {
            hrid: item.hrid,
            name: nameOf(item.hrid),
            enhancementLevel: item.enhancementLevel || 0,
            // What keeping it gives up: the sale after tax, the figure a sold piece would have been credited
            price: saleProceeds(resolved),
            // False where there is no price at all (untradable, nothing listed), which
            // a note must tell apart from a price that is truly 0
            priced: Number.isFinite(price) && !resolved.partial,
        };
    });
    detail.keptValue = detail.kept.reduce((sum, entry) => sum + entry.price, 0);
    return detail;
}

/**
 * Run labyrinth upgrade analysis: baseline sim + equipment sims + buff sims.
 * Ranks upgrades by win rate / clear rate delta, grouped by cost type (token vs gold).
 * @param {Object} params
 * @param {Array} params.playerDTOs - Player DTOs (only first used — labyrinth is solo)
 * @param {number} params.playerIndex - Index of the player to analyze
 * @param {string|null} [params.selfHrid] - The live character's hrid in `playerDTOs`. When given, a
 *   selected player who is not it is priced without reading the live inventory (a cape or quiver
 *   ladders from the worn copy, not from the logged-in character's copies). Omitted means every
 *   row is the live character's.
 * @param {string} params.monsterHrid - Labyrinth monster HRID
 * @param {number} params.roomLevel - Room level to test at
 * @param {string[]} params.crates - Crate item HRIDs
 * @param {number} params.hours - Hours to simulate per candidate
 * @param {Object} params.communityBuffs - Community buffs
 * @param {Array} [params.labyrinthCombatBuffs] - Combat buffs from labyrinth upgrades
 * @param {string} params.upgradeMode - 'equipment', 'ability_level', or 'ability_swap'
 * @param {number} [params.abilityTargetLevel] - Target ability level
 * @param {number} [params.abilitySteps=1] - Levels offered per ability in the +Levels / Next-multiple modes
 * @param {number} [params.enhancementSteps=1] - Breakpoints (or levels) offered per equipped piece
 * @param {string} [params.enhancementStepKind='breakpoints'] - 'levels' steps one level at a time
 * @param {string} [params.combatLevelType='increment'] - 'increment' or 'next_multiple'
 * @param {number} [params.combatLevelBoost] - The Combat Lv +N or multiple (unset borrows abilityTargetLevel)
 * @param {number} [params.combatLevelSteps=1] - Levels offered per combat skill
 * @param {number} [params.houseSteps=1] - +1..+N offered per house room
 * @param {number} [params.guildShrineSteps=1] - +1..+N offered per guild shrine
 * @param {boolean} [params.auraSwapsOnly] - Restrict ability swaps to the build guide's
 *   aura options and the archetype's signature ability
 * @param {number} [params.guildShrineTargetLevel] - One level for every shrine buff
 * @param {Object} [params.guildShrineTargets] - buffHrid → target level; takes precedence.
 *   Positive buys up to that level, 0 skips the shrine, negative means one level up, and a
 *   buff absent from the map is skipped
 * @param {boolean} [params.guildShrineCapToGuild=false] - Rank only shrine levels the guild's own
 *   shrine buildings can sell. A shrine the guild has not built is left out entirely, and one
 *   built to Lv4 stops at Lv4
 * @param {Object} [params.tokenLevels] - buffKey → level the token rows step up from,
 *   matching whatever `labyrinthCombatBuffs` was built out of
 * @param {boolean} [params.rankByRoomLevels=false] - Follow the win-rate pass with a
 *   binary-search level finder over the best-ranked candidates, so the table can be
 *   read in room levels gained and the floor those levels reach
 * @param {number} [params.referenceLevel] - The character's effective combat level,
 *   which sets the level search's window
 * @param {number} [params.roomLevelShortlistSize] - How many candidates get the
 *   expensive search; defaults to ROOM_LEVEL_SHORTLIST_SIZE
 * @param {number} [params.maxTrials] - Fight cap for a single level-search probe,
 *   so the tab's Max fights bounds this pass too
 * @param {Function} onProgress - Called with { current, total, description }
 * @param {Object} [options] - { abortSignal: () => boolean }
 * @returns {Promise<Object>} { baseline, results: [{candidate, costType, ...}] }
 */
export async function runLabyrinthUpgradeAnalysis(params, onProgress, options = {}) {
    const {
        playerDTOs,
        playerIndex,
        selfHrid,
        monsterHrid,
        roomLevel,
        crates,
        hours,
        communityBuffs,
        labyrinthCombatBuffs = [],
        upgradeMode,
        abilityLevelType,
        abilityTargetLevel,
        abilitySteps = 1,
        enhancementSteps = 1,
        enhancementStepKind = 'breakpoints',
        combatLevelType = 'increment',
        combatLevelBoost,
        combatLevelSteps = 1,
        houseSteps = 1,
        guildShrineSteps = 1,
        skipBackSlot,
        combatLevelTargets,
        abilityTargets,
        auraSwapsOnly = false,
        houseTargetLevel = 0,
        houseTargets = null,
        guildShrineTargetLevel = 0,
        guildShrineTargets = null,
        guildShrineCapToGuild = false,
        tokenLevels = null,
        extraCandidates = [],
        prepareCandidates = null,
        rankByRoomLevels = false,
        referenceLevel = null,
        roomLevelShortlistSize = ROOM_LEVEL_SHORTLIST_SIZE,
        maxTrials = null,
        precision = null,
    } = params;
    const { abortSignal } = options;
    const gameData = buildGameDataPayload();
    if (!gameData) throw new Error('No game data available');

    const playerDTO = playerDTOs[playerIndex];
    // The selector can target a party member; their cape or quiver must not be
    // priced off the logged-in character's inventory. No `selfHrid` at all keeps
    // the solo behavior every earlier caller relied on.
    const isSelf = selfHrid === undefined ? true : selfHrid != null && playerDTO.hrid === selfHrid;

    // Shared across baseline and every candidate so win-rate deltas measure the
    // upgrade, not the gap between two independent random samples
    const simSeed = analysisSeed();

    const zoneHrid =
        Object.keys(gameData.actionDetailMap).find((k) => k.includes('/actions/combat/')) || '/actions/combat/fly';

    // Generate candidates ('combined' runs equipment and ability levels together)
    const labCandidateModes = upgradeMode === 'combined' ? ['equipment', 'ability_level'] : [upgradeMode];
    const unlearnable = new Map();
    const candidates = labCandidateModes.flatMap((mode) =>
        generateCandidates(
            playerDTO,
            gameData,
            mode,
            abilityTargetLevel,
            abilityLevelType,
            skipBackSlot,
            combatLevelTargets,
            abilityTargets,
            houseTargetLevel,
            houseTargets,
            null,
            guildShrineTargetLevel,
            // This table ranks win rate and Gold/1% and nothing else, so a room
            // whose only combat-facing buffs are the global wisdom and rare find
            // every room grants has nothing it could move here
            // prettier-ignore
            { auraSwapsOnly, houseWinRateOnly: true, guildShrineTargets, guildShrineCapToGuild, isSelf, unlearnable, abilitySteps, enhancementSteps, enhancementStepKind, combatLevelType, combatLevelBoost, combatLevelSteps, houseSteps, guildShrineSteps }
        )
    );

    // The labyrinth lives or dies on body/legs, so always evaluate the Anchorbound
    // plate and the top-tier armor matching this loadout's weapon — the tier
    // progression only ever steps one rung from what's worn and would hide them
    if (labCandidateModes.includes('equipment')) {
        const forced = generateLabArmorCandidates(playerDTO, gameData, isSelf ? dataManager.getInventory() : null);
        // The labyrinth needs every element set, so these swaps are usually an
        // added purchase rather than a trade-in — pricing them net of selling the
        // piece they replace would understate what they actually cost
        const keepReplaced = config.getSettingValue('labSim_keepReplacedGear', true);
        const seen = new Set(candidates.map(candidateAssignmentKey));
        for (const candidate of forced) {
            const key = candidateAssignmentKey(candidate);
            if (seen.has(key)) continue;
            seen.add(key);
            if (keepReplaced) {
                candidate.keptItems = candidate.removedItems;
                candidate.removedItems = [];
            }
            candidates.push(candidate);
        }
    }

    // Candidates the caller asked for by name, alongside whatever the mode
    // generated. This is how one specific thing — "what would the Critical Aura
    // do for me" — gets ranked against the upgrades you were already weighing,
    // rather than becoming a change applied to all of them.
    // A queued armor swap is priced as the generated forced-armor rows are, and a generated pair that is only
    // that piece plus pieces already worn is the same change: one row (as in the whole-run table)
    const keepReplacedQueued = config.getSettingValue('labSim_keepReplacedGear', true);
    const queuedExtras = extraCandidates.map((candidate) =>
        queuedArmorPricedLikeGenerated(candidate, keepReplacedQueued)
    );
    for (const candidate of queuedExtras) {
        if (!candidate.checkedSwap) continue;
        for (let i = candidates.length - 1; i >= 0; i--) {
            if (pairIsQueuedPiece(candidates[i], candidate, [{ dto: playerDTO }], gameData)) candidates.splice(i, 1);
        }
    }
    const already = new Map(candidates.map((candidate, index) => [candidateAssignmentKey(candidate), index]));
    for (const candidate of queuedExtras) {
        const key = candidateAssignmentKey(candidate);
        if (already.has(key)) {
            // The same change asked for by hand and generated: one row, and it is the hand-checked one (it may
            // reach more loadouts and keeps its identity for the row actions)
            if (candidate.checkedSwap) candidates[already.get(key)] = candidate;
            continue;
        }
        already.set(key, candidates.length);
        candidates.push(candidate);
    }

    // A community buff is not on the character and cannot be installed onto one:
    // it is an argument to the simulation. It also cannot change whether a fight
    // is won — the two a combat fight reads move experience and loot — so it is
    // held out of the win-rate ranking entirely rather than being run through it
    // and reported at whatever the sampling noise came to. What it *can* move is
    // measured in its own pass below.
    const communityCandidates = candidates.filter((c) => c.type === 'community_buff' && !c.measuresLoss);
    // Resale is taxed as the analysed character pays it (see `saleTaxRateOf`), as the combat analysis does
    const labSaleTaxRate = saleTaxRateOf(playerDTO, isSelf);
    // The breakdown each route-priced row was priced with, kept for this run only (never on the candidate,
    // so a saved row stores it once, as its costDetail)
    const routeDetails = new Map();
    const skippedInert = [];
    const rowsOf = (list) =>
        list
            // No drink slot or combat scroll runs in the Labyrinth, so either from any source has nothing to measure
            .filter((c) => c.type !== 'community_buff' && labCanUse(c))
            // Gear that changes only stats a Labyrinth fight never reads is not simulated (see `labyrinthInertReason`)
            .filter((c) => {
                const stats = labyrinthInertReason(c, gameData);
                if (stats) skippedInert.push({ description: c.description, stats });
                return !stats;
            })
            .map((generated) => {
                const c = labSaleTaxRate == null ? generated : { ...generated, saleTaxRate: labSaleTaxRate };
                // A hand-checked swap of a copy already worn buys nothing: its builder priced it at zero
                const cost = c.checkedSwap && c.noPurchase ? c.cost : calculateUpgradeCost(c, gameData, isSelf);
                const row = { ...c, cost };
                const routeDetail = c.noPurchase ? null : routeDetailAtPricing(c, cost, gameData, isSelf);
                if (routeDetail) routeDetails.set(row, routeDetail);
                return row;
            });

    // Generate buff candidates. Skilling buffs are handled in the skilling tab;
    // the Experience token is ranked in neither tab — it moves XP/room, not
    // clear rate, and this analysis has no XP metric to rank it by.
    const buffCandidates = generateLabyrinthBuffCandidates(tokenLevels);
    const combatBuffCandidates = buffCandidates.filter((c) => c.category === 'combat');

    const candidatesWithCost = rowsOf(candidates);
    const simsPlanned = () => candidatesWithCost.length + combatBuffCandidates.length + communityCandidates.length + 1;
    const prepared = await preparedRows(prepareCandidates, simsPlanned(), onProgress, candidateAssignmentKey, already);
    if (abortSignal?.()) return { baseline: null, results: [] };
    candidatesWithCost.push(...rowsOf(prepared.candidates));
    const total = prepared.sims + simsPlanned();
    let current = prepared.sims;

    // Run baseline labyrinth sim
    onProgress?.({ current, total, description: 'Running baseline...' });
    const baselineResult = await runLabyrinthSimulation({
        gameData,
        playerDTOs: [playerDTOs[playerIndex]],
        zoneHrid,
        monsterHrid,
        roomLevel,
        crates,
        hours,
        communityBuffs,
        labyrinthCombatBuffs,
        seed: simSeed,
        // Every candidate is paired to the baseline's fight count, so the tab's
        // precision target and max-fights cap have to land here or they govern
        // nothing at all: this ran the plain `hours` budget and the Precision,
        // Max fights and Uncapped controls sat over the single-fight run doing
        // nothing. Null still falls back to `hours`, which is what the
        // all-fights wrapper and the combat simulator both do.
        ...(precision ? { precision } : {}),
    });
    current++;
    // Every candidate below plays exactly the baseline's fight count
    const pairedRule = pairedTrialRule(baselineResult);
    const pairedHours = hours * PAIRED_TIME_HEADROOM;

    if (abortSignal?.()) return { baseline: null, results: [] };

    const baselineAttempts = baselineResult.labyAttemptCount || 1;
    const baselineEncounters = baselineResult.encounters || 0;
    const baselineWinRate = baselineEncounters / baselineAttempts;
    // The labyrinth sim awards no experience of its own on a win, so the figure is the room's award
    // (see `labCombatXp`) per win, taken from the baseline's win rate and what its build, crates and community
    // level add
    // The Experience upgrade the run is under; null (no levels given) reads the live one
    const experienceLevel = tokenLevels?.labyrinthExperienceLevel ?? null;
    const baselineXp = labCombatXp(
        baselineResult,
        roomLevel,
        playerDTO,
        crates,
        communityBuffs?.comExp,
        experienceLevel
    );
    const baselineXpPerAttempt = baselineXp.xpPerAttempt;

    onProgress?.({ current, total, description: `Baseline: ${(baselineWinRate * 100).toFixed(1)}%` });

    const results = [];
    const progress = { current };

    // Every candidate is one worker against the same baseline with the same
    // seed and the same trial count, so they are independent runs that were
    // being done one at a time
    const candidateXpPerHour = new Map();
    const runCandidate = async (candidate, playerDTO, buffs, describe) => {
        if (abortSignal?.()) return null;
        const simResult = await runLabyrinthSimulation({
            gameData,
            playerDTOs: [playerDTO],
            zoneHrid,
            monsterHrid,
            roomLevel,
            crates,
            hours: pairedHours,
            precision: pairedRule,
            communityBuffs,
            labyrinthCombatBuffs: buffs,
            seed: simSeed,
        });
        if (abortSignal?.()) return null;
        progress.current++;
        onProgress?.({ current: progress.current, total, description: describe });
        const attempts = simResult.labyAttemptCount || 1;
        const winRate = (simResult.encounters || 0) / attempts;
        // Its experience per hour too: the same room as the baseline's, at this candidate's win rate, fight length and
        // build, so a room already won every time can still be ranked on what a faster kill or a better charm pays
        candidateXpPerHour.set(
            candidate,
            labCombatXp(simResult, roomLevel, playerDTO, crates, communityBuffs?.comExp, experienceLevel).xpPerHour
        );
        return winRate;
    };

    // ── Equipment / ability sims ──
    onProgress?.({ current: progress.current, total, description: `Simulating ${candidatesWithCost.length} upgrades` });
    // A row that cannot be put on the build is left out and said; the rest of the table stands
    const unapplied = { rows: [] };
    const equipmentRates = await mapConcurrent(candidatesWithCost, (candidate) => {
        let build;
        try {
            build = applyCandidateToDTO(playerDTOs[playerIndex], candidate, gameData);
        } catch (error) {
            unapplied.rows.push(leftOutRow(candidate, error));
            progress.current++;
            return null;
        }
        return runCandidate(candidate, build, labyrinthCombatBuffs, candidate.description);
    });

    for (let i = 0; i < candidatesWithCost.length; i++) {
        const candidate = candidatesWithCost[i];
        const winRate = equipmentRates[i];
        if (winRate === null || winRate === undefined) continue;
        const winRateDelta = winRate - baselineWinRate;

        results.push({
            candidate,
            // An owned copy that is only moved buys nothing, so it has no purchase to break down beside its zero
            costDetail:
                candidate.noPurchase && !isTalismanCandidate(candidate)
                    ? null
                    : (routeDetails.get(candidate) ??
                      detailForCost(
                          explainLabCandidateCost(candidate, gameData, isSelf),
                          candidate.cost,
                          candidate,
                          gameData,
                          isSelf
                      )),
            costType: 'gold',
            cost: candidate.cost,
            winRate,
            winRateDelta,
            // A free talisman row is worth ranking on value only when its gain cleared the sampling error
            ...(isTalismanCandidate(candidate)
                ? { significant: winRateDeltaClears(winRate, baselineWinRate, baselineAttempts) }
                : {}),
            goldPerWinRate:
                winRateDelta > 0 && candidate.cost != null ? candidate.cost / (winRateDelta * 100) : Infinity,
            xpPerHourDelta: (candidateXpPerHour.get(candidate) ?? baselineXp.xpPerHour) - baselineXp.xpPerHour,
            metricType: 'winRate',
        });
    }

    // ── Combat buff sims ──
    const buffRates = await mapConcurrent(combatBuffCandidates, (buffCandidate) =>
        runCandidate(
            buffCandidate,
            playerDTOs[playerIndex],
            buildModifiedCombatBuffs(labyrinthCombatBuffs, buffCandidate),
            buffCandidate.description
        )
    );

    for (let i = 0; i < combatBuffCandidates.length; i++) {
        const buffCandidate = combatBuffCandidates[i];
        const winRate = buffRates[i];
        if (winRate === null || winRate === undefined) continue;
        const winRateDelta = winRate - baselineWinRate;

        results.push({
            candidate: buffCandidate,
            costType: 'token',
            tokenCost: buffCandidate.tokenCost,
            winRate,
            winRateDelta,
            xpPerHourDelta: (candidateXpPerHour.get(buffCandidate) ?? baselineXp.xpPerHour) - baselineXp.xpPerHour,
            metricType: 'winRate',
        });
    }

    // ── Community buff sims ──
    //
    // Ranked on experience per attempt, and on nothing else. The Experience buff
    // changes what a win is worth; the Combat Drop buff changes what it pays out
    // and this table does not price drops, so it is dropped rather than given a
    // row whose only column would be blank. The win-rate columns stay at the
    // baseline for the same reason the skilling tab leaves them there for the
    // Experience token: the room is cleared exactly as often as before.
    for (const candidate of communityCandidates) {
        if (abortSignal?.()) break;
        if (!communityBuffMovesCombatXp(candidate)) continue;

        onProgress?.({ current: progress.current, total, description: candidate.description });
        const simResult = await runLabyrinthSimulation({
            gameData,
            playerDTOs: [playerDTOs[playerIndex]],
            zoneHrid,
            monsterHrid,
            roomLevel,
            crates,
            hours: pairedHours,
            precision: pairedRule,
            communityBuffs: applyCommunityBuffCandidate(communityBuffs, candidate),
            labyrinthCombatBuffs,
            seed: simSeed,
        });
        if (abortSignal?.()) break;
        progress.current++;
        onProgress?.({ current: progress.current, total, description: candidate.description });

        // Under the candidate's community level: the buff is the thing being measured
        const candidateXp = labCombatXp(
            simResult,
            roomLevel,
            playerDTO,
            crates,
            applyCommunityBuffCandidate(communityBuffs, candidate)?.comExp,
            experienceLevel
        );
        const xpPerAttempt = candidateXp.xpPerAttempt;
        results.push({
            candidate,
            costType: 'community',
            cowbellCost: communityBuffCowbellCost(candidate),
            // Left exactly where the baseline was, so the row cannot be misread
            // as an upgrade to the fight itself
            winRate: baselineWinRate,
            winRateDelta: 0,
            xpPerRoom: xpPerAttempt,
            xpPerRoomDelta: xpPerAttempt - baselineXpPerAttempt,
            xpPerHourDelta: candidateXp.xpPerHour - baselineXp.xpPerHour,
            metricType: 'xpPerRoom',
        });
    }

    // Sort: token results first, then community, then gold; within each group by
    // best delta descending
    const labCostOrder = { token: 0, community: 1, gold: 2 };
    results.sort((a, b) => {
        if (a.costType !== b.costType) return (labCostOrder[a.costType] ?? 3) - (labCostOrder[b.costType] ?? 3);
        if (a.metricType === 'xpPerRoom' && b.metricType === 'xpPerRoom') {
            return (b.xpPerRoomDelta ?? 0) - (a.xpPerRoomDelta ?? 0);
        }
        const aDelta = a.winRateDelta ?? a.clearRateDelta ?? 0;
        const bDelta = b.winRateDelta ?? b.clearRateDelta ?? 0;
        return bDelta - aDelta;
    });

    // ── Room levels gained ──
    //
    // A second, dearer pass over the best of the above. Everything up to here
    // is measured at one room level; this asks the question the labyrinth is
    // actually scored on — how much deeper the character can go — and it costs
    // a binary search per candidate, so only the shortlist gets one.
    let roomLevels = null;
    if (rankByRoomLevels) {
        const threshold = defaultThreshold();
        const searchFor = (dto, buffs) =>
            findMaxLabyrinthLevel({
                gameData,
                playerDTOs: [dto],
                zoneHrid,
                monsterHrid,
                crates,
                simHours: hours,
                communityBuffs,
                labyrinthCombatBuffs: buffs,
                threshold,
                referenceLevel,
                maxTrials: maxTrials ?? undefined,
                abortSignal,
                // The gain is one search minus another: on their own seeds the same loadout read up to 5 levels apart
                seed: simSeed,
            });

        const levelTotal = Math.min(roomLevelShortlistSize, results.length) + 1;
        roomLevels = await measureRoomLevelGains(results, {
            shortlistSize: roomLevelShortlistSize,
            abortSignal,
            onProgress: ({ current, description }) =>
                onProgress?.({
                    current: progress.current,
                    total,
                    description: `Room levels ${current}/${levelTotal}: ${description}`,
                }),
            measure: (result) => {
                if (!result) return searchFor(playerDTOs[playerIndex], labyrinthCombatBuffs);
                const candidate = result.candidate;
                return result.costType === 'token'
                    ? searchFor(playerDTOs[playerIndex], buildModifiedCombatBuffs(labyrinthCombatBuffs, candidate))
                    : searchFor(applyCandidateToDTO(playerDTOs[playerIndex], candidate), labyrinthCombatBuffs);
            },
        });
        roomLevels.threshold = threshold;
    }

    return {
        baseline: {
            winRate: baselineWinRate,
            encounters: baselineEncounters,
            attempts: baselineAttempts,
            xpPerRoom: baselineXpPerAttempt,
            xpPerHour: baselineXp.xpPerHour,
        },
        results,
        roomLevels,
        unappliedNote: unappliedNote(unapplied.rows),
        // Gear left out because it changes only stats a Labyrinth fight never reads; `[{description, stats}]`
        skippedInert,
        // Which ability swaps are missing because the book cannot be learned yet (null when none)
        unlearnableNote: unlearnableNote(unlearnable),
    };
}

/**
 * Experience a labyrinth combat room pays, per attempt and per hour.
 *
 * The sim itself records no experience on a win (a room pays its award on completion, not per swing), so this is
 * the room's formula applied to the sim's win rate: `roomLevel × 50` times `combatRoomXpMultiplier` per win, which
 * counts the labyrinth upgrade, the crates, the Experience community buff at `communityLevel` and the simmed build's
 * own wisdom and skill experience (house, guild, gear, charm). Per *attempt*
 * rather than per win, because an attempt is what the labyrinth charges for; per hour on the shared room
 * convention (`roomXpPerHour`), so it reads alongside the other labyrinth figures.
 *
 * @param {Object} simResult - From `runLabyrinthSimulation`
 * @param {number} roomLevel - The room's level
 * @param {Object} playerDTO - The build the sim ran, with the candidate applied
 * @param {string[]|null} crates - The crates the sim ran with
 * @param {number|null|undefined} communityLevel - The Experience community buff level the sim ran with
 * @param {number|null} [experienceLevel] - The Labyrinth Experience upgrade level it ran with; null reads the live one
 * @returns {{xpPerAttempt: number, xpPerHour: number}} Zeros when the run recorded no attempts or the room is
 *   never won
 */
function labCombatXp(simResult, roomLevel, playerDTO, crates, communityLevel, experienceLevel = null) {
    const attempts = simResult?.labyAttemptCount || 1;
    const winRate = (simResult?.encounters || 0) / attempts;
    if (!(winRate > 0) || !(roomLevel > 0)) return { xpPerAttempt: 0, xpPerHour: 0 };
    // A level the sim was not given is 0 in the sim, not the live buff: pass it through as a number
    const multiplier = (labyrinthClearRate() || bundledLabyrinthClearRate).combatRoomXpMultiplier(
        playerDTO,
        Array.isArray(crates) ? crates : null,
        Number(communityLevel) || 0,
        experienceLevel
    );
    const xpPerClear = roomLevel * 50 * multiplier;
    const attemptSeconds = (simResult.simulatedTime || 0) / 1e9 / attempts;
    return {
        xpPerAttempt: winRate * xpPerClear,
        xpPerHour: roomXpPerHour(xpPerClear, attemptSeconds / winRate, winRate),
    };
}

/** Community buffs whose effect a combat sim reports in experience */
const COMBAT_XP_COMMUNITY_BUFFS = new Set(['comExp']);

/**
 * Can this community buff move a number the labyrinth combat table shows?
 *
 * Only the experience one. The combat drop buff is real and does nothing this
 * table reports — there is no priced-loot column here — so it is left out
 * instead of being given a row of dashes.
 *
 * @param {Object} candidate - Candidate of type 'community_buff'
 * @returns {boolean}
 */
function communityBuffMovesCombatXp(candidate) {
    return COMBAT_XP_COMMUNITY_BUFFS.has(candidate?.buffKey);
}

/**
 * What the game charges per minute to keep a community buff running.
 *
 * The one real price a community buff has — a *level* has no price, since it is
 * what the whole server's donated minutes add up to. Read from the game's own
 * detail map, null when it has not loaded, which the row draws as a dash rather
 * than as free.
 *
 * @param {Object} candidate - Candidate of type 'community_buff'
 * @returns {number|null} Cowbells per minute
 */
function communityBuffCowbellCost(candidate) {
    const hrid = COMMUNITY_BUFF_HRIDS[candidate?.buffKey];
    const cost = dataManager.getInitClientData?.()?.communityBuffTypeDetailMap?.[hrid]?.cowbellCost;
    return Number.isFinite(cost) ? cost : null;
}

/** Win-rate floor for expected-attempts math so 0% fights stay finite (= 1000 tries) */
const ATTEMPT_WIN_RATE_FLOOR = 0.001;

/** How many standard errors a gain has to clear before it is called a gain */
export const SIGNIFICANCE_Z = 1.96;

/**
 * The sampling error on "attempts saved across the run".
 *
 * Every win rate here is a proportion measured over a finite number of simulated
 * attempts, so every one carries an error — and the table's headline figure is a
 * sum of ten of them, put through 1/p, which magnifies the error badly at low
 * win rates. Without this, a run of luck on one 30% room reads as a 1.6B item
 * being worth buying.
 *
 * Per fight the standard error of the rate is the binomial √(p(1−p)/n), and
 * 1/p turns that into se/p² (the derivative of 1/p). Baseline and candidate are
 * added in quadrature, which is conservative: they share a seed, so their errors
 * are correlated and partly cancel. Overstating the noise costs a few honest
 * rows their color; understating it recommends purchases that did nothing.
 *
 * @param {Array<Object>} appliedFights - The candidate's fights, applied ones only
 * @param {Array<Object>} baselineFights - The baseline, index-aligned by monster
 * @returns {number} One standard error of the attempts delta
 */
export function attemptsNoise(appliedFights, baselineFights = []) {
    const byMonster = new Map(
        (baselineFights || []).map((fight) => [`${fight.monsterHrid}@${fight.roomLevel}`, fight])
    );

    let variance = 0;
    for (const fight of appliedFights || []) {
        const base = byMonster.get(`${fight.monsterHrid}@${fight.roomLevel}`);
        for (const side of [fight, base]) {
            if (!side) continue;
            const trials = Math.max(1, Number(side.trials) || 0);
            const rate = Math.max(ATTEMPT_WIN_RATE_FLOOR, Math.min(1, Number(side.winRate) || 0));
            // d(1/p)/dp = −1/p², so the error on the tries figure is se/p²
            const standardError = Math.sqrt((rate * (1 - rate)) / trials);
            variance += (standardError / (rate * rate)) ** 2;
        }
    }
    return Math.sqrt(variance);
}

/**
 * The piece a candidate would displace in one particular loadout.
 *
 * One purchase serves every loadout, and with tier upgrades applying wherever
 * they would help, "what it replaces" is a different answer per room. The row's
 * own description can only name one of them.
 *
 * The slots it *clears* count as much as the slots it fills, and used not to. A
 * two-hander traded for a one-hander and a shield puts nothing in the two-hand
 * slot and takes nothing out of the two it fills — both are empty while the bow
 * is held — so walking `addedSlots` alone found no occupant anywhere and the
 * row said it displaced nothing. The reverse swap hid the same fact the other
 * way round: buying a two-hander sells the sword *and* the shield, and the
 * breakdown named neither. The credit for both is already in the price
 * (`removedItems`), so the row was quietly charging for a sale it never
 * mentioned.
 *
 * @param {Object} candidate - The upgrade
 * @param {Object} dto - The loadout
 * @param {Object} [gameData] - For the item's name
 * @returns {string} Display name, or '' where it displaces nothing
 */
export function replacedIn(candidate, dto, gameData) {
    if (isTalismanCandidate(candidate)) return candidate.replacesSig ? candidate.replacesText : '';
    const names = [];
    for (const worn of replacedPieces(candidate, dto)) {
        const detail = gameData?.itemDetailMap?.[worn.hrid];
        const name = detail?.name || worn.hrid.split('/').pop().replace(/_/g, ' ');
        names.push(worn.enhancementLevel ? `${name} +${worn.enhancementLevel}` : name);
    }
    return names.join(' + ');
}

/**
 * The worn pieces a candidate would take off in one fight's loadout, in slot order.
 * @param {Object} candidate - An upgrade candidate
 * @param {Object} dto - That fight's player DTO
 * @returns {Array<{hrid: string, enhancementLevel?: number, slot: string}>} Worn pieces
 */
function replacedPieces(candidate, dto) {
    const pieces = [];
    for (const slot of replacedSlotsOf(candidate)) {
        const worn = dto?.equipment?.[slot];
        if (worn?.hrid && worn.hrid !== candidate.upgradeHrid) pieces.push({ ...worn, slot });
    }
    return pieces;
}

/**
 * The slots a candidate fills or clears, in order.
 * @param {Object} candidate - An upgrade candidate
 * @returns {Array<string>} Equipment slot hrids
 */
function replacedSlotsOf(candidate) {
    return candidate.addedSlots
        ? [...new Set([...Object.keys(candidate.addedSlots), ...(candidate.clearedSlots || [])])]
        : [candidate.slot];
}

/**
 * Every group an upgrade belongs to.
 *
 * Some pairs are genuinely alternatives: two targets for one ability, or two
 * levels of one combat skill, where the higher already contains the lower.
 * Buying both spends the second one's price for nothing.
 *
 * Equipment slots are *not* in that category, which is the whole point of a
 * labyrinth run — a second chestpiece is wasteful only if it serves the same
 * rooms as the first. Where it serves rooms the first cannot reach, it is a
 * second purchase doing a second job, and the plan treats it that way.
 *
 * An ability swap is the one upgrade that cannot say what it conflicts with in a
 * single string, because it has two ends and each of them is a way to waste
 * money:
 *
 * - Two swaps *into the same equipped ability* ("Smack → Quick Strike" and
 *   "Smack → Poke") are two ways to spend one slot. Keyed on the newcomer alone,
 *   they look unrelated and the plan buys both books to read one.
 * - The same newcomer *offered for two slots* ("Smack → Fireball" and "Poke →
 *   Fireball", or a free-slot fill that also appears as a displacement) is one
 *   book. Keyed on the replaced ability alone, they look unrelated and the plan
 *   buys the stack twice.
 *
 * So an ability carries a key for each end, and anything sharing *either* is a
 * conflict. This also catches levelling an ability the same plan wants to
 * replace: the level candidate's key is the ability, and so is the swap's
 * outgoing key.
 *
 * @param {Object} candidate - The upgrade
 * @returns {Array<string>} Keys; candidates sharing any one of them conflict
 */
export function conflictKeys(candidate) {
    if (candidate.type === 'combat_level') return [`skill:${candidate.skillKey}`];
    // One key per room: the non-combat bundle conflicts with each room it raises, so a budget cannot buy a room
    // on its own and again inside the bundle
    if (candidate.type === 'house') {
        const rooms = houseRoomsOf(candidate);
        return rooms.length ? rooms.map((room) => `house:house|${room.roomHrid}`) : [`house:${candidate.slot}`];
    }
    if (candidate.type === 'guild_shrine') return [`guild:${candidate.buffHrid}`];
    if (isTalismanCandidate(candidate)) return talismanConflictKeys(candidate);
    if (candidate.type === 'community_buff') return [`community:${candidate.buffKey}`];
    // A scroll's on and off rows are two answers about one buff; they can never
    // both be taken
    if (candidate.type === 'scroll') return [`scroll:${candidate.buffTypeHrid}`];
    // Two coffees of one buff family cannot both be up, whichever slots they
    // would sit in — the game's own conflict rule, keyed the same way
    if (candidate.type === 'drink') {
        const keys = [`drink:${candidate.buffFamily}`];
        // A replacement claims its outgoing drink and slot as well as the incoming family. Otherwise Lucky →
        // Wisdom and Lucky → Magic appear compatible and one silently overwrites the other. Additions share
        // free capacity instead of claiming the generator's placeholder index.
        if (!isDrinkAddition(candidate)) {
            keys.push(
                `drink_out:${candidate.drinkIndex}:${candidate.currentHrid}`,
                `drink_slot:${candidate.drinkIndex}`
            );
        }
        return keys;
    }
    // A re-ordering and anything that changes WHICH abilities are on the bar cannot both be taken: the
    // order names the exact set it applies to. A level change keeps the set (levelling follows the
    // ability, not its slot), so it combines with an order; a swap of an ordered ability, or a fill of
    // an ordinary slot, does not.
    if (candidate.abilityOrder) {
        return [
            'ability_order',
            ...candidate.order.map((hrid) => `ability_out:${hrid}`),
            ...[1, 2, 3, 4].map((index) => `ability_fill:ability_${index}`),
        ];
    }
    if (candidate.slot?.startsWith('ability_')) {
        const keys = [`ability:${candidate.upgradeHrid}`];
        // `replacesHrid` is absent on a free-slot fill, which displaces nothing
        // and so has only the one end
        if (candidate.replacesHrid && candidate.replacesHrid !== candidate.upgradeHrid) {
            keys.push(`ability:${candidate.replacesHrid}`, `ability_out:${candidate.replacesHrid}`);
        }
        if (candidate.fillsFreeSlot) keys.push(`ability_fill:${candidate.slot}`);
        // A folded hand-checked row takes a different way onto the bar in each loadout; it conflicts with every
        // swap that would free or replace any ability one of those ways displaces
        for (const hrid of candidate.replacesAny || []) {
            if (hrid === candidate.upgradeHrid) continue;
            keys.push(`ability:${hrid}`, `ability_out:${hrid}`);
        }
        for (const slot of candidate.fillsAny || []) keys.push(`ability_fill:${slot}`);
        return [...new Set(keys)];
    }

    const slots = candidate.addedSlots
        ? [...Object.keys(candidate.addedSlots), ...(candidate.clearedSlots || [])]
        : [candidate.slot];
    // A two-hander and a main-hand+off-hand pair are competing for the same
    // hands even though they name different slots
    // Each hand is its own resource: a main hand and an off hand do not compete, a two-hander takes both
    const handKeys = [];
    const others = [];
    for (const slot of slots) {
        if (slot === '/equipment_types/two_hand') handKeys.push('hand:main', 'hand:off');
        else if (slot === '/equipment_types/main_hand') handKeys.push('hand:main');
        else if (slot === '/equipment_types/off_hand') handKeys.push('hand:off');
        else others.push(slot);
    }
    const keys = [...new Set(handKeys)];
    if (others.length > 0 || keys.length === 0) {
        keys.push(`slot:${[...new Set(others.length ? others : slots)].sort().join('+')}`);
    }
    // A belt change moves the slot count and the Talisman Power every talisman line is scaled by: it cannot share a
    // plan with a talisman row
    if (slots.includes('/equipment_types/belt')) {
        keys.push(...beltRowTalismanKeys(), ...(candidate.talismanSigs || []).map(pooledWornKey));
    }
    return keys;
}

/**
 * The group an upgrade is filed under, for the places that need one name for it
 * — grouping picks per loadout, and tracking what a slot has already gained.
 *
 * Use `conflictKeys` for the question "may these two both be bought": an ability
 * swap has two ends and this reports only the first.
 *
 * @param {Object} candidate - The upgrade
 * @returns {string} Key that candidates in the same group share
 */
export function conflictKey(candidate) {
    return conflictKeys(candidate)[0];
}

/**
 * Whether a group admits exactly one purchase, whatever the rooms say.
 *
 * A skill level, an ability level and a house room are one number the character
 * carries everywhere. There is no second copy to wear in another room, so the
 * higher target simply contains the lower and buying both is buying one twice.
 *
 * @param {Object} candidate - The upgrade
 * @returns {boolean}
 */
function isExclusive(candidate) {
    return (
        candidate.type === 'combat_level' ||
        candidate.type === 'house' ||
        candidate.type === 'guild_shrine' ||
        candidate.type === 'community_buff' ||
        candidate.type === 'scroll' ||
        candidate.type === 'drink' ||
        isTalismanCandidate(candidate) ||
        Boolean(candidate.slot?.startsWith('ability_'))
    );
}

/**
 * The best set of upgrades a budget will buy.
 *
 * ## Why not simply the top few by value
 *
 * A labyrinth run is ten fights in ten loadouts, and a purchase only helps the
 * rooms it reaches. Ranking by total value and allowing one item per slot
 * answers a question about a single fight; the question here is which purchases
 * cover the most rooms most effectively, and the answer can be **two
 * chestpieces** — one for the melee loadouts, one for the casters. What it must
 * never be is two chestpieces for the same rooms, where the second is gold spent
 * on a piece that never gets worn.
 *
 * So each candidate is valued at what it adds *beyond what is already bought*.
 * Within a slot a room wears whichever picked piece is best for it, so a second
 * piece is worth exactly the rooms it improves on the first — nothing more.
 * Across slots the gains are taken as adding up, which is the assumption the
 * combination check exists to test.
 *
 * Greedy rather than an exact optimum, deliberately: the values are simulated
 * estimates with real error bars, an optimum computed from them is false
 * precision, and a list whose order can be read off the table is worth more than
 * one that is a percent better and inexplicable.
 *
 * @param {Array<Object>} results - Ranked analysis results
 * @param {number} budget - Coins available
 * @param {Object} [options] - `{ baselineFights, includeUnmeasured }`
 * @returns {{picks: Array<Object>, totalCost: number, attemptsSaved: number,
 *   skipped: Array<{result: Object, reason: string}>, budget: number}}
 */
/**
 * Attempts saved per million coins — the all-fights table's value figure.
 *
 * A swap can price NEGATIVE: selling the replaced piece brings back more than
 * the new one costs (a Cursed Bow +7 funding a Sundering Crossbow +7 with
 * 17.7M left over, 2026-08-29). `cost > 0` alone read that as "no coin price"
 * and dropped the best-value row in the table from the ranking. A priced swap
 * that costs nothing (or pays) and still helps is the best value there is —
 * Infinity sorts it first; one that costs nothing and does not help has no
 * value figure worth ranking on, same as the unpriceable rows.
 *
 * @param {number|null|undefined} cost - Net coin cost; negative is a credit
 * @param {number} attemptsSaved - Expected attempts saved across the run
 * @returns {number|null} Attempts saved per 1M coins, Infinity, or null
 */
export function valuePerMillion(cost, attemptsSaved) {
    if (!Number.isFinite(cost)) return null;
    if (cost > 0) return (attemptsSaved / cost) * 1e6;
    return attemptsSaved > 0 ? Infinity : null;
}

/**
 * Coins per percentage point of the rate a lab table ranks on — the Gold/1%
 * column, lowest first.
 *
 * Three things have to be kept apart at the cheap end and `cost / delta` keeps
 * none of them apart:
 *
 * - **No price.** Nothing to rank on; sorts last, with the combat levels.
 * - **Free.** The best ratio there is, and `cost ? … : Infinity` sent it to the
 *   bottom instead, beside the rows nobody could price.
 * - **Paid for by its own resale.** Dividing a credit by the gain makes the
 *   figure *more* negative the less the row helps, so the feeblest refund
 *   outranks the best one. Below zero the figure is therefore the credit
 *   itself, which keeps every refund above every purchase while ordering them
 *   among themselves by size. The same rule `computeGoldPerImprovement` applies
 *   to the combat sim's ladders, for the same reason.
 *
 * @param {number|null|undefined} cost - Net coin cost; negative is a credit
 * @param {number} deltaPct - Improvement in percentage points
 * @returns {number} Coins per point, the credit itself at or below free, or
 *   Infinity where there is nothing to rank on
 */
export function goldPerPercent(cost, deltaPct) {
    if (!Number.isFinite(cost)) return Infinity;
    if (!(deltaPct > 0)) return Infinity;
    if (cost > 0) return Math.round(cost / deltaPct);
    return cost;
}

/**
 * The held copy a priced self-enhanced row depends on, for the budget plan's copy ledger.
 *
 * A row that equips a copy already owned (`alreadyHeld`) only relies on it: any number of rows may rely on
 * the same copy. A row that enhances a held copy (a ladder that is neither fresh nor already held) uses it
 * up, turning it into a different level. The two cannot both be taken for one copy, or the plan counts the
 * enhance as cheap and also counts the free use of the copy it just changed.
 *
 * Copies are filed by item and level. The enhance ladder always picks one particular copy, so two rows that enhance
 * one key always clash. A row that equips says how many copies at its level it may use (`copies`, one when the
 * ladder does not say) and whether a worn one is among them (`withWorn`); an enhance says whether its copy is the
 * worn one (`fromEquipped`). A worn +7 and a spare +7 then let a forced gear row wear one while another row
 * enhances the other.
 *
 * @param {Object} result - A priced result row
 * @returns {{key: string, mode: 'relies'|'consumes', copies?: number, withWorn?: boolean,
 *   fromEquipped?: boolean}|null} The copy and how the row uses it
 */
export function heldCopyUse(result) {
    return copyUseOfLadder(result?.costDetail?.ladder);
}

/**
 * Every held copy a row depends on, for the budget plan's copy ledger: the ladder of each piece it equips (a
 * pair row has no row-level ladder, so its pieces are read one by one) and each piece whose resale the row is
 * credited with. A sold piece is used up (`consumes`): a row that also counts that copy as owned and free could
 * not be taken with it, or the plan would count the copy both as sold and as worn. Copies are filed by item and
 * level, as in {@link heldCopyUse}.
 *
 * @param {Object} result - A priced result row
 * @returns {Array<Object>|null} The uses, null when the row depends on no held copy
 */
export function heldCopyUses(result) {
    const detail = result?.costDetail;
    const uses = [];
    const own = copyUsesOfLadder(detail?.ladder);
    if (own.length) uses.push(...own);
    else {
        for (const buy of detail?.buys || []) uses.push(...copyUsesOfLadder(buy?.ladder));
    }
    // A sale belongs to the live character's own copies only
    if (result?.candidate?.isSelf !== false) {
        for (const credit of detail?.credits || []) {
            if (!credit?.hrid || !(credit.price > 0)) continue;
            const level = Math.max(0, Math.floor(Number(credit.enhancementLevel) || 0));
            // How many copies at that level the character holds, so two rows can each sell one of two
            const copies = copiesForPricing(credit.hrid, { isSelf: true })
                .filter((copy) => copy.level === level)
                .reduce((sum, copy) => sum + (copy.weight || 1), 0);
            // A mirror chain that may skip a step (Blessed Tea) spends part of this copy and sells the rest: one
            // copy, two shares of it, so the spent use already stands for the sale
            if (uses.some((use) => use.spent && use.key === `${credit.hrid}@${level}`)) continue;
            uses.push({
                key: `${credit.hrid}@${level}`,
                mode: 'consumes',
                fromEquipped: true,
                sold: true,
                copies: Math.max(1, copies),
            });
        }
    }
    return uses.length ? uses : null;
}

/**
 * Whether a set of copy uses (from {@link heldCopyUses}, across every row of a plan) cannot all stand, counted per
 * item and level rather than pair by pair, and the uses on the first key that fails.
 *
 * Per key: an enhance takes the one copy its ladder picked, so two enhances, or an enhance and a sale, clash; the
 * sales together need a copy each out of the copies held; and every row that wears a copy (`relies`) needs one
 * left after the copies the others sell or enhance that it could have used (an enhance of the worn copy does not
 * take from a row that may only wear a spare). Two copies let two rows each sell one, but not also a third row
 * wear one for free.
 *
 * @param {Array<Object>} uses - Copy uses, each `{key, mode, sold?, copies?, fromEquipped?, withWorn?}`
 * @returns {{key: string, uses: Array<Object>}|null} The failing key and its uses, or null when all can stand
 */
export function copyLedgerClash(uses) {
    const byKey = new Map();
    for (const use of uses || []) {
        if (!use?.key) continue;
        if (!byKey.has(use.key)) byKey.set(use.key, []);
        byKey.get(use.key).push(use);
    }
    for (const [key, list] of byKey) {
        const consumes = list.filter((use) => use.mode === 'consumes');
        const enhances = consumes.filter((use) => !use.sold && !use.spent);
        const sold = consumes.filter((use) => use.sold);
        // A mirror refine's held inputs: one use per copy it spends, counted against the copies held
        const spent = consumes.filter((use) => use.spent);
        // The uses that cannot stand together, so a refusal names those rows and no others
        if (enhances.length > 1) return { key, uses: enhances };
        if (enhances.length && sold.length) return { key, uses: consumes };
        if (sold.length > Math.max(1, ...sold.map((use) => use.copies || 1))) return { key, uses: sold };
        const pool = [...sold, ...spent];
        const poolCopies = Math.max(1, ...pool.map((use) => use.copies || 1));
        if (spent.length && enhances.length + pool.length > poolCopies) return { key, uses: [...enhances, ...pool] };
        for (const use of list) {
            if (use.mode !== 'relies') continue;
            const taking = consumes.filter((other) => !other.fromEquipped || use.withWorn === true);
            if ((use.copies || 1) - taking.length < 1) return { key, uses: [...taking, use] };
        }
    }
    return null;
}

/**
 * How a copy-ledger refusal reads, from the uses on the key that failed.
 * @param {Array<Object>} uses - From {@link copyLedgerClash}
 * @returns {string}
 */
function copyClashWording(uses) {
    const consumes = uses.filter((use) => use.mode === 'consumes');
    if (consumes.length && consumes.length === uses.length && consumes.every((use) => use.sold)) {
        return 'both sell the copy you hold';
    }
    if (uses.some((use) => use.sold)) return 'one sells a copy you hold that the other uses';
    if (consumes.some((use) => use.spent)) return 'both spend the same copy you hold';
    if (consumes.length === uses.length) return 'both enhance the same copy you hold';
    return 'one uses the copy you hold and the other enhances it';
}

/**
 * The purchases a priced row makes, by item and level: each bought line of its breakdown (not a copy already
 * owned, not a sale given up). Two rows that buy the same piece at the same level, for different loadouts, buy it
 * once: one piece serves every loadout that wears it.
 * @param {Object} result - A priced result row
 * @returns {Map<string, number>} Item@level → price of that line
 */
export function rowPurchases(result) {
    const out = new Map();
    for (const buy of result?.costDetail?.buys || []) {
        if (!buy?.hrid || buy.owned || buy.forgone || !(buy.price > 0)) continue;
        const key = `${buy.hrid}@${Math.max(0, Math.floor(Number(buy.enhancementLevel) || 0))}`;
        out.set(key, Math.max(out.get(key) || 0, buy.price));
    }
    return out;
}

/**
 * What a set of plan rows costs together: each row's Cost, less every repeat purchase of a piece another row in
 * the set already buys, so a piece that serves several loadouts is paid once, at its dearest quote, in any row order.
 * @param {Array<Object>} rows - Priced result rows
 * @returns {number}
 */
export function planSpend(rows) {
    let total = 0;
    const bought = new Map();
    for (const row of rows || []) {
        total += row.cost;
        for (const [key, price] of rowPurchases(row)) {
            // Keep the largest quote seen, so N rows pay the dearest quote once whatever their order
            if (bought.has(key)) total -= Math.min(price, bought.get(key));
            bought.set(key, Math.max(price, bought.get(key) || 0));
        }
    }
    return total;
}

/**
 * Every copy use a ladder describes: the one of {@link copyUseOfLadder}, or for a mirror refine one per held base
 * copy the route spends.
 * @param {Object|null|undefined} ladder - A cost ladder
 * @returns {Array<Object>} The uses, empty when the ladder depends on no held copy
 */
function copyUsesOfLadder(ladder) {
    const refine = ladder?.refine;
    if (refine?.baseHrid && refine.mirror && !ladder.itemHrid && ladder.isSelf !== false) {
        return mirrorHeldUses(refine);
    }
    const use = copyUseOfLadder(ladder);
    return use ? [use] : [];
}

/**
 * The uses a mirror refine files: one `consumes` per held base copy it spends (`heldLevels`; the copies it buys
 * are not held), each with how many copies the character holds at that level, so two rows may each spend one of
 * two, and whether the copy is a worn one the row takes off. A mirror refine with no held copy files nothing.
 * @param {Object} refine - A ladder's `refine`, with a `mirror`
 * @returns {Array<Object>} The uses
 */
function mirrorHeldUses(refine) {
    const whole = (level) => Math.max(0, Math.floor(Number(level) || 0));
    const levels = (refine.mirror.heldLevels || []).map(whole);
    const worn = (refine.mirror.heldWornLevels || []).map(whole);
    const held = levels.length ? copiesForPricing(refine.baseHrid, { isSelf: true }) : [];
    return levels.map((level) => {
        const wornAt = worn.indexOf(level);
        if (wornAt >= 0) worn.splice(wornAt, 1);
        const atLevel = held.filter((copy) => copy.level === level).reduce((sum, copy) => sum + (copy.weight || 1), 0);
        const spent = levels.filter((other) => other === level).length;
        return {
            key: `${refine.baseHrid}@${level}`,
            mode: 'consumes',
            fromEquipped: wornAt >= 0,
            spent: true,
            copies: Math.max(1, atLevel, spent),
        };
    });
}

/**
 * The copy use a ladder describes, see {@link heldCopyUse}.
 * @param {Object|null|undefined} ladder - A cost ladder
 * @returns {Object|null}
 */
function copyUseOfLadder(ladder) {
    // A refine of a held plain copy uses that copy up (a mirror refine files several uses: see mirrorHeldUses)
    const refine = ladder?.refine;
    if (refine?.baseHrid && !refine.mirror && !ladder.itemHrid && ladder.isSelf !== false && !ladder.fresh) {
        const level = Math.max(0, Math.floor(Number(ladder.fromLevel) || 0));
        return { key: `${refine.baseHrid}@${level}`, mode: 'consumes', fromEquipped: Boolean(ladder.fromEquipped) };
    }
    if (!ladder?.itemHrid || ladder.isSelf === false || ladder.fresh) return null;
    const key = `${ladder.itemHrid}@${Math.max(0, Math.floor(Number(ladder.fromLevel) || 0))}`;
    if (!ladder.alreadyHeld) return { key, mode: 'consumes', fromEquipped: Boolean(ladder.fromEquipped) };
    const copies = Math.max(1, Math.floor(Number(ladder.copiesAtLevel) || 1));
    // A row on the worn copy itself (an enhancement row already met by it) can use the worn copy, like a forced row
    return { key, mode: 'relies', copies, withWorn: ladder.owned === true || ladder.fromEquipped === true };
}

/**
 * A name for a candidate that survives redraws, re-sorts and a verify pass: the same parts the result table keys its
 * rows by, unescaped. Never an array index. Pins and exclusions are filed under it.
 * @param {Object} result - A result row (`{candidate}`) or a bare candidate
 * @returns {string}
 */
export function candidateKey(result) {
    const c = result?.candidate || result || {};
    // `keyDescription` is the description a row was first keyed by, kept when the shown one is widened to name
    // every piece it replaces across fights, so pins, exclusions and saved picks filed under it still match
    return [
        c.type || 'equipment',
        c.slot ?? '',
        c.upgradeHrid ?? '',
        c.upgradeLevel ?? '',
        c.keyDescription ?? c.description ?? '',
    ].join('|');
}

/**
 * @param {Array<Object>} results - Ranked analysis results
 * @param {number} budget - Coins available
 * @param {Object} [options] - `{ baselineFights, includeUnmeasured, required, excluded, singleLoadout,
 *   excludeCostUnpriced }`. `excludeCostUnpriced` leaves out every row carrying `costUnpriced` (a running cost nothing
 *   prices, so its profit gain is only a ceiling) with a `skipped` entry of kind `cost-unpriced`, and blocks a pin of one.
 *   `required` / `excluded` are Sets (or arrays) of `candidateKey`s: a required candidate is always in the basket,
 *   first, and its cost counts against the budget; an excluded one is never chosen. When the required set cannot
 *   be honored the result is `{ picks: [], blocked: [{ kind, reason, ids }] }` with nothing silently dropped.
 *   `singleLoadout` makes two required pieces for one equipment slot a conflict (one DTO wears one piece).
 */
export function planWithinBudget(results, budget, options = {}) {
    const first = planWithinBudgetOnce(results, budget, options);
    if (first.blocked?.length) return first;

    // Greedy by gain per coin locks in the first of several mutually exclusive options for one thing (Life Drain
    // 105 at 881M beats Life Drain 110 at 2.1B on ratio, and 110 is then refused as "a pick already uses what this
    // needs"), even when the dearer one and everything else still fit and save more in all. Retry with each
    // refused, better-on-its-own alternative planted first, and keep whichever plan saves the most.
    const refused = first.skipped
        .filter((entry) => entry.reason === 'a pick already uses what this needs')
        .map((entry) => entry.result)
        .filter((result) => {
            const keys = conflictKeys(result.candidate);
            const rivals = first.picks.filter(
                (pick) => !pick.pinned && conflictKeys(pick.candidate).some((key) => keys.includes(key))
            );
            return rivals.length && rivals.every((pick) => pick.attemptsDelta > result.attemptsDelta);
        })
        .sort((a, b) => a.attemptsDelta - b.attemptsDelta)
        .slice(0, MAX_SEEDED_PLANS);
    let best = first;
    for (const result of refused) {
        const plan = planWithinBudgetOnce(results, budget, { ...options, seedId: candidateKey(result) });
        if (plan && plan.attemptsSaved > best.attemptsSaved + 1e-9) best = plan;
    }
    return best;
}

/** Most alternative plans `planWithinBudget` will try beside the plain greedy one */
const MAX_SEEDED_PLANS = 16;

/**
 * One greedy pass. `seedId` (a `candidateKey`) plants that row as the first fill pick; the pass returns null when
 * it cannot be taken (not eligible, does not fit, conflicts with a pin, adds nothing).
 */
function planWithinBudgetOnce(
    results,
    budget,
    {
        baselineFights = [],
        includeUnmeasured = false,
        required = null,
        excluded = null,
        singleLoadout = false,
        excludeCostUnpriced = false,
        seedId = null,
    } = {}
) {
    const requiredIds = new Set(required || []);
    const excludedIds = new Set(excluded || []);
    const baseTries = baselineFights.map((fight) => expectedFightAttempts(fight.winRate || 0));

    /**
     * What one candidate saves in each fight, in expected attempts. A free pick never counts for less than zero
     * (a loser is simply not taken); a pin is the player's call and keeps its sign (`signed`), so a pinned loss
     * is a loss in the row and in the total instead of being rounded up to nothing.
     */
    const savingsOf = (result, signed = false) => {
        const floor = signed ? (value) => value : (value) => Math.max(0, value);
        if (!baseTries.length || !result.fights?.length) {
            // No per-fight detail to work from — value it at the run total, which
            // is what a plan without a baseline can honestly say
            return [floor(-result.attemptsDelta)];
        }
        return result.fights.map((fight, index) =>
            fight.applied === false ? 0 : floor((baseTries[index] ?? 0) - expectedFightAttempts(fight.winRate || 0))
        );
    };

    const eligible = [];
    const skipped = [];
    const pinnedEntries = [];
    const seenIds = new Set();
    const blocked = [];
    for (const result of results || []) {
        const id = candidateKey(result);
        if (requiredIds.has(id)) {
            // A pin is the player's call: it needs a price to count against the budget, but not a measured gain
            seenIds.add(id);
            if (excludedIds.has(id)) {
                blocked.push({
                    kind: 'pin-and-exclude',
                    ids: [id],
                    reason: `"${result.candidate?.description}" is both pinned and excluded — clear one of them.`,
                });
            } else if (excludeCostUnpriced && result.costUnpriced?.length) {
                blocked.push({
                    kind: 'cost-unpriced',
                    ids: [id],
                    reason: `"${result.candidate?.description}" is pinned but nothing prices ${result.costUnpriced.join(', ')} in its running costs, so its profit gain is ${result.costUnpricedBaseline?.length ? 'unknown' : 'only a ceiling'}.`,
                });
            } else if (!Number.isFinite(result.cost)) {
                blocked.push({
                    kind: 'unpriced',
                    ids: [id],
                    reason: `"${result.candidate?.description}" is pinned but has no price to count against the budget.`,
                });
            } else {
                const keys = conflictKeys(result.candidate);
                pinnedEntries.push({
                    result,
                    savings: savingsOf(result, true),
                    key: keys[0],
                    keys,
                    id,
                    pinned: true,
                    copyUse: heldCopyUses(result),
                });
            }
            continue;
        }
        if (excludedIds.has(id)) {
            skipped.push({ result, reason: 'excluded by you' });
            continue;
        }
        // A flagged figure is never ranked, budgeted or summed as a firm gain: its profit counted an unpriced
        // running cost as free, so the gain is a ceiling
        if (excludeCostUnpriced && result.costUnpriced?.length) {
            skipped.push({
                kind: 'cost-unpriced',
                result,
                reason: `no price for ${result.costUnpriced.join(', ')} in its running costs: its profit gain is ${result.costUnpricedBaseline?.length ? 'unknown' : 'only a ceiling'}`,
            });
            continue;
        }
        // A budget is in coins, so a row without a price cannot be planned
        // around. A *negative* one can: a swap whose resale beats its purchase
        // hands money back into the budget, and used to be discarded here
        // alongside the unpriceable ones
        if (!Number.isFinite(result.cost)) continue;
        if (!(result.attemptsDelta < 0)) continue;
        if (!includeUnmeasured && result.significant === false) {
            skipped.push({ result, reason: 'within the noise of the simulation' });
            continue;
        }
        // `keys` is every group it conflicts with; `key` is the one it is filed
        // under for marginal-value bookkeeping (see `conflictKeys`)
        const keys = conflictKeys(result.candidate);
        eligible.push({ result, savings: savingsOf(result), key: keys[0], keys, copyUse: heldCopyUses(result) });
    }

    const picks = [];
    const taken = new Set();
    // The best saving reached so far in each group, per fight. A room wears one
    // piece per slot, so this is what a further piece has to beat to be worth
    // anything there.
    const bestBySlot = new Map();
    let spent = 0;

    // The savings each pick was credited with when it went in, so its group can be rebuilt from them
    const creditedOf = new Map();

    /**
     * Fold one pick's savings into a group's standing best per fight: the new standing, and what the pick adds to it.
     * A fill never lowers anything and is credited only what it adds above zero. A pin keeps its sign: the first
     * pin in a fight sets the standing, even below zero, and a later fill is credited on top of a standing that
     * is a pinned loss rather than being allowed to cancel it.
     */
    const foldStanding = (standing, savings, pinned) => {
        const next = [];
        let share = 0;
        for (let i = 0; i < savings.length; i++) {
            const prev = standing?.[i];
            const saving = savings[i] || 0;
            let value;
            if (pinned) {
                value = prev === undefined ? saving : Math.max(prev, saving);
            } else if (prev !== undefined && prev < 0) {
                value = prev + Math.max(0, saving);
            } else {
                value = Math.max(prev ?? 0, saving);
            }
            share += value - (prev ?? 0);
            next.push(value);
        }
        return { next, share };
    };

    const marginalOf = (entry) => foldStanding(bestBySlot.get(entry.key), entry.savings, entry.pinned === true).share;

    /**
     * The earlier picks a candidate would replace: same group, and beaten by it
     * in every room they cover. Bought alongside them it would never be worn
     * over them, so it is priced as a swap — their cost comes back — and the
     * pick that stands afterwards is the one that has to fit the budget.
     */
    const displacedBy = (entry) => {
        const displaced = [];
        for (let i = picks.length - 1; i >= 0; i--) {
            const older = picks[i];
            if (conflictKey(older.candidate) !== entry.key) continue;
            // A pin is never given back, however well a later piece covers it
            if (older.pinned) continue;
            const olderSavings = savingsOf(older);
            if (olderSavings.every((saving, index) => saving <= (entry.savings[index] ?? 0) + 1e-9)) {
                displaced.push(i);
            }
        }
        return displaced;
    };
    /**
     * What taking `entry` adds to the spend, with the picks in `gone` given back: the plan's spend with it, less the
     * spend now. A piece another retained pick already buys is not paid again (see `planSpend`)
     */
    const addedSpend = (entry, gone = new Set()) =>
        planSpend([...picks.filter((pick) => !gone.has(pick)), entry.result]) - planSpend(picks);
    /** Spend after buying `entry`, with whatever it displaces given back */
    const costWithReplacements = (entry, displaced) => addedSpend(entry, new Set(displaced.map((i) => picks[i])));

    // Coffees of different families do not conflict with each other, but they share the free drink slots: no
    // more additions can be picked together than the bar had free (a single empty slot holds one)
    const noDrinkSlotFor = (entry) => {
        const candidate = entry.result.candidate;
        if (!isDrinkAddition(candidate)) return false;
        const room = Number.isFinite(candidate.freeDrinkSlots) ? candidate.freeDrinkSlots : 1;
        return picks.filter((pick) => isDrinkAddition(pick.candidate)).length >= room;
    };

    // One DTO wears one piece per slot: a fill candidate sharing a slot with a pin would have to be worn instead of
    // it or as well as it, and neither is a basket the confirm run can simulate
    const pinnedKeys = new Set();
    const copyUseOfPick = new WeakMap();
    const blockedByPin = (entry) => singleLoadout && entry.keys.some((key) => pinnedKeys.has(key));

    // The picks already in the basket that cannot be worn with `entry`: they hold a key it needs under another group
    // (a two-hander holds both hands under the main hand's group, so a main hand and an off hand are separate
    // groups and a two-hander overlaps both). In one loadout that is always a clash. Across loadouts (rooms) a
    // two-hander in one fight and an off hand in another are both worn, so it only counts in a fight where both
    // would be credited: there they could not stack
    const overlapping = (entry) =>
        picks.filter((pick) => {
            if (conflictKey(pick.candidate) === entry.key) return false;
            const held = conflictKeys(pick.candidate);
            if (!entry.keys.some((key) => held.includes(key))) return false;
            const savings = creditedOf.get(pick) ?? [];
            return singleLoadout || entry.savings.some((saving, i) => saving > 0 && (savings[i] || 0) > 0);
        });

    /** What a set of picks saves in all: each group's standing best per fight, summed */
    const planSavings = (items) => {
        const running = new Map();
        let total = 0;
        for (const item of items) {
            const folded = foldStanding(running.get(item.key), item.savings, item.pinned);
            running.set(item.key, folded.next);
            total += folded.share;
        }
        return total;
    };
    const itemOf = (pick) => ({
        key: conflictKey(pick.candidate),
        savings: creditedOf.get(pick) ?? savingsOf(pick),
        pinned: pick.pinned === true,
    });

    /** What `entry` would add if it replaced the picks it cannot be worn with, for saying why it was left out */
    const marginalAfterClash = (entry) => {
        const gone = new Set([...displacedBy(entry).map((i) => picks[i]), ...overlapping(entry)]);
        const kept = picks.filter((pick) => !gone.has(pick)).map(itemOf);
        return (
            planSavings([...kept, { key: entry.key, savings: entry.savings, pinned: false }]) -
            planSavings(picks.map(itemOf))
        );
    };

    /** Rebuild every group's standing best and each pick's share from the picks that remain */
    const rebuildStandings = () => {
        bestBySlot.clear();
        for (const pick of picks) {
            const key = conflictKey(pick.candidate);
            const folded = foldStanding(
                bestBySlot.get(key),
                creditedOf.get(pick) ?? savingsOf(pick),
                pick.pinned === true
            );
            bestBySlot.set(key, folded.next);
            pick.marginalAttemptsSaved = folded.share;
        }
    };

    /** Take `entry` into the basket: its keys, its cost, its share of the standing best per slot */
    const acceptPin = (entry) => {
        const { next, share: marginal } = foldStanding(bestBySlot.get(entry.key), entry.savings, true);
        for (const key of entry.keys) {
            taken.add(key);
            pinnedKeys.add(key);
        }
        const credited = entry.savings;
        const pick = {
            ...entry.result,
            pinned: true,
            marginalAttemptsSaved: marginal,
            // A pinned loss still lands in its room
            rooms: credited.filter((saving) => saving !== 0).length,
        };
        picks.push(pick);
        spent = planSpend(picks);
        creditedOf.set(pick, credited);
        if (entry.copyUse) copyUseOfPick.set(pick, entry.copyUse);
        bestBySlot.set(entry.key, next);
    };

    // Pins first. They are checked together, every reason at once, so the player can fix them in one go; any
    // reason blocks the whole plan rather than quietly dropping the pin that caused it.
    if (requiredIds.size) {
        const missing = [...requiredIds].filter((id) => !seenIds.has(id));
        if (missing.length) {
            blocked.push({
                kind: 'missing',
                ids: missing,
                reason: 'A pinned pick is not in the current results — run the analysis again or clear the pin.',
            });
        }
        const claimedBy = new Map();
        const conflicting = [];
        for (const entry of pinnedEntries) {
            for (const key of entry.keys) {
                const holder = claimedBy.get(key);
                const sharedSlot =
                    holder &&
                    (singleLoadout || isExclusive(entry.result.candidate) || isExclusive(holder.result.candidate));
                if (holder && holder !== entry && sharedSlot) {
                    conflicting.push([holder, entry]);
                    break;
                }
                if (!holder) claimedBy.set(key, entry);
            }
        }
        // The held copies are counted across every pin at once, per item and level: two pins can each sell one of
        // two copies, but not also leave a third pin wearing one for free. Pins join the ledger in order, and the
        // one that breaks it is named with the earlier pins on that copy
        const ledger = [];
        for (const entry of pinnedEntries) {
            const uses = (entry.copyUse || []).map((use) => ({ ...use, entry }));
            const clash = copyLedgerClash([...ledger, ...uses]);
            if (!clash) {
                ledger.push(...uses);
                continue;
            }
            const involved = [...new Set(clash.uses.map((use) => use.entry))];
            const names = involved.map((pin) => `"${pin.result.candidate.description}"`);
            const listed =
                names.length > 2 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join(' and ');
            blocked.push({
                kind: 'conflict',
                ids: involved.map((pin) => pin.id),
                reason: `Pinned ${listed} cannot be taken together — ${copyClashWording(clash.uses)}.`,
            });
        }
        for (const [a, b] of conflicting) {
            const shares = (prefix) => a.keys.some((key) => key.startsWith(prefix) && b.keys.includes(key));
            const cause = shares('drink_slot:')
                ? 'they replace the same drink slot'
                : shares('drink:')
                  ? 'they would equip two drinks from the same buff family'
                  : 'they use the same slot';
            blocked.push({
                kind: 'conflict',
                ids: [a.id, b.id],
                reason: `Pinned "${a.result.candidate.description}" and "${b.result.candidate.description}" cannot be taken together — ${cause}.`,
            });
        }
        const pinnedDrinks = pinnedEntries.filter((entry) => isDrinkAddition(entry.result.candidate));
        const drinkRoom = pinnedDrinks.reduce(
            (room, entry) =>
                Math.min(
                    room,
                    Number.isFinite(entry.result.candidate.freeDrinkSlots) ? entry.result.candidate.freeDrinkSlots : 1
                ),
            Infinity
        );
        if (pinnedDrinks.length > drinkRoom) {
            blocked.push({
                kind: 'drink-slots',
                ids: pinnedDrinks.map((entry) => entry.id),
                reason: `${pinnedDrinks.length} pinned drinks but only ${drinkRoom} free drink slot${drinkRoom === 1 ? '' : 's'}.`,
            });
        }
        // A piece two pins buy for different loadouts is paid once
        const pinCost = planSpend(pinnedEntries.map((entry) => entry.result));
        if (!blocked.length && pinCost > budget) {
            blocked.push({
                kind: 'over-budget',
                ids: pinnedEntries.map((entry) => entry.id),
                reason: `The pinned picks cost ${Math.round(pinCost).toLocaleString('en-US')}, more than the budget of ${Math.round(budget).toLocaleString('en-US')}.`,
            });
        }
        if (blocked.length) {
            return {
                picks: [],
                totalCost: 0,
                attemptsSaved: 0,
                skipped,
                budget,
                blocked,
                required: [...requiredIds].sort(),
                excluded: [...excludedIds].sort(),
            };
        }
        for (const entry of pinnedEntries) acceptPin(entry);
    }

    // The held copy each pick relies on or uses up (`copyUseOfPick`) is read from the picks that stand, never
    // kept apart from them, so a pick that is displaced or backed out takes its copy use with it
    /**
     * Whether `entry` needs a copy that a pick which would STAY already relies on or uses up. A pick the entry
     * displaces or overlaps is replaced by it, so it is not a clash; a pin is never replaced.
     */
    const copyClashes = (entry) => {
        if (!entry.copyUse) return false;
        const replaced = new Set([
            ...displacedBy(entry).map((i) => picks[i]),
            ...overlapping(entry).filter((pick) => !pick.pinned),
        ]);
        const standing = picks.filter((pick) => !replaced.has(pick)).flatMap((pick) => copyUseOfPick.get(pick) || []);
        return Boolean(copyLedgerClash([...standing, ...entry.copyUse]));
    };
    const remaining = [...eligible];
    let forced = seedId ? eligible.find((entry) => candidateKey(entry.result) === seedId) || null : null;
    if (seedId && !forced) return null;
    while (remaining.length) {
        let best = null;
        for (const entry of remaining) {
            if (forced && entry !== forced) continue;
            if (copyClashes(entry)) continue;
            // Sharing *any* key is a conflict: one ability swap rules out both
            // the other swaps into the slot it empties and the other offers of
            // the book it buys
            if (isExclusive(entry.result.candidate) && entry.keys.some((key) => taken.has(key))) continue;
            if (blockedByPin(entry)) continue;
            if (noDrinkSlotFor(entry)) continue;
            // A pick it overlaps is replaced when the entry earns more than both together did, never stacked with
            // it; a pinned one is the player's call and stays
            const clashing = overlapping(entry);
            if (clashing.some((pick) => pick.pinned)) continue;
            const displacedNow = displacedBy(entry);
            const cost = addedSpend(entry, new Set([...displacedNow.map((i) => picks[i]), ...clashing]));
            let marginal;
            if (clashing.length) {
                const gone = new Set([...displacedNow.map((i) => picks[i]), ...clashing]);
                const kept = picks.filter((pick) => !gone.has(pick)).map(itemOf);
                marginal =
                    planSavings([...kept, { key: entry.key, savings: entry.savings, pinned: false }]) -
                    planSavings(picks.map(itemOf));
            } else {
                marginal = marginalOf(entry);
            }
            if (spent + cost > budget) continue;
            if (marginal <= 0) continue;
            // Gain per coin is meaningless at or below zero cost — everything
            // free ties at infinity and a refund divided by a small gain is
            // *more* negative the worse the row is. So the free-and-refunding
            // rows are taken first, biggest refund first, and only then does
            // the ratio decide among things that actually cost money
            const value = cost > 0 ? marginal / cost : Infinity;
            const contender = { entry, marginal, value, cost, free: cost <= 0 };
            if (!best) {
                best = contender;
            } else if (contender.free !== best.free) {
                if (contender.free) best = contender;
            } else if (contender.free) {
                if (contender.cost < best.cost || (contender.cost === best.cost && marginal > best.marginal)) {
                    best = contender;
                }
            } else if (value > best.value) {
                best = contender;
            }
        }
        if (!best) {
            if (forced) return null;
            break;
        }
        forced = null;

        const { entry, marginal } = best;
        remaining.splice(remaining.indexOf(entry), 1);
        for (const key of entry.keys) taken.add(key);

        // A piece nobody would now wear is gold spent on nothing: an earlier
        // pick in this group that this one beats in every room it covered is
        // taken back out and its cost and gain reversed. Done before the new
        // pick goes in, at the price `best.cost` was affordability-checked at
        const clashing = overlapping(entry);
        const displaced = displacedBy(entry);
        const removeAt = [...new Set([...displaced, ...clashing.map((pick) => picks.indexOf(pick))])].sort(
            (x, y) => y - x
        );
        for (const i of removeAt) {
            const older = picks[i];
            picks.splice(i, 1);
            skipped.push({
                result: older,
                reason: displaced.includes(i)
                    ? 'a later pick covers every room it did'
                    : 'a later pick that cannot be worn with it earns more',
            });
        }
        const credited = entry.savings;
        const pick = {
            ...entry.result,
            marginalAttemptsSaved: marginal,
            rooms: credited.filter((saving) => saving > 0).length,
        };
        picks.push(pick);
        spent = planSpend(picks);
        creditedOf.set(pick, credited);
        if (entry.copyUse) copyUseOfPick.set(pick, entry.copyUse);

        bestBySlot.set(entry.key, foldStanding(bestBySlot.get(entry.key), credited, false).next);

        // `marginal` was measured while the displaced picks still stood, so it
        // is only the increment over pieces no longer in the plan. Rebuild the
        // group's standing best and each retained pick's share from what is
        // left, so the per-pick figures add up to the plan's gain
        if (clashing.length) {
            rebuildStandings();
        } else if (displaced.length) {
            let running;
            for (const pick of picks) {
                if (conflictKey(pick.candidate) !== entry.key) continue;
                const savings = creditedOf.get(pick) ?? savingsOf(pick);
                const folded = foldStanding(running, savings, pick.pinned === true);
                running = folded.next;
                pick.marginalAttemptsSaved = folded.share;
            }
            bestBySlot.set(entry.key, running);
        }
    }

    for (const entry of remaining) {
        let reason;
        if (isExclusive(entry.result.candidate) && entry.keys.some((key) => taken.has(key))) {
            // Otherwise this reads as "worthless", when it may well be the
            // second-best swap into a slot the plan has already filled
            reason = 'a pick already uses what this needs';
        } else if (copyClashes(entry)) {
            reason = 'a pick already uses what this needs';
        } else if (blockedByPin(entry)) {
            reason = 'a pinned pick uses what this needs';
        } else if (overlapping(entry).length && marginalAfterClash(entry) <= 0) {
            reason = 'a pick already uses what this needs';
        } else if (noDrinkSlotFor(entry)) {
            reason = 'no drink slot is left free for it';
        } else if (spent + costWithReplacements(entry, displacedBy(entry)) > budget) {
            reason = 'over budget';
        } else {
            reason = 'adds nothing the picks do not already cover';
        }
        skipped.push({ result: entry.result, reason });
    }

    // What the set saves across the run, if gains in different slots add up
    let attemptsSaved = 0;
    for (const savings of bestBySlot.values()) {
        for (const saving of savings) attemptsSaved += saving || 0;
    }

    // Every acceptance above was checked against the spend it leaves behind, so
    // this cannot fire; it exists so a future edit that breaks that says so
    if (picks.length && spent > budget) {
        console.error('[UpgradeAdvisor] planWithinBudget spent', spent, 'against a budget of', budget);
    }

    return {
        picks,
        totalCost: spent,
        // Picks whose price leaves a half out (a shrine's guild tokens with no exchange rate) or guesses at
        // it (tokens at the setting's rate), so the total reads as "at least this", or "about this",
        // rather than the whole bill
        partialCostPicks: picks
            .filter((pick) => pick.partialCost || pick.costDetail?.partialCost)
            .map((pick) => pick.candidate?.description),
        // Each distinct reason once, with whether it makes the total a floor, so the footer names it
        partialCostNotes: partialCostNotes(picks),
        attemptsSaved,
        skipped,
        budget,
        blocked: null,
        required: [...requiredIds].sort(),
        excluded: [...excludedIds].sort(),
    };
}

/**
 * The distinct reasons a plan's total is partial or guessed.
 * @param {Array<Object>} picks - Plan picks
 * @returns {Array<{reason: string, kind: string}>} One entry per reason; `kind` is 'floor' or 'assumed'
 */
function partialCostNotes(picks) {
    const notes = new Map();
    for (const pick of picks) {
        const reason = pick.partialCost || pick.costDetail?.partialCost;
        if (!reason || notes.has(reason)) continue;
        notes.set(reason, pick.partialCostKind || pick.costDetail?.partialCostKind || 'floor');
    }
    return [...notes].map(([reason, kind]) => ({ reason, kind }));
}

/**
 * A basket worn as one build, or why it cannot be. No simulation.
 * @param {Array<Object>} picks - `plan.picks` from `planUpgradeBudget`
 * @param {Object} context - `{playerDTOs, playerIndex, communityBuffs}`
 * @returns {{ok: true, candidates: Array<Object>, dto: Object, communityBuffs: Object}|{ok: false, reason: string}}
 */
export function basketAsBuild(picks, { playerDTOs, playerIndex, communityBuffs }) {
    const candidates = picks.map((pick) => pick.candidate);

    // Any two picks sharing a conflict key would write to the same equipment
    // slot, ability, house room, shrine, community buff or scroll — the plan
    // may have chosen them for different loadouts, but there is only one DTO
    // here for both to share, and only one of them can actually be worn.
    const claimedBy = new Map();
    for (const candidate of candidates) {
        if (candidate.type === 'combat_level') {
            return {
                ok: false,
                reason: 'Combat levels are not a purchase and cannot be confirmed as part of a basket.',
            };
        }
        for (const key of conflictKeys(candidate)) {
            const holder = claimedBy.get(key);
            if (holder && holder !== candidate.description) {
                return {
                    ok: false,
                    reason:
                        `"${candidate.description}" and "${holder}" cannot both be worn at once, so this basket ` +
                        'cannot be simulated as one loadout.',
                };
            }
            claimedBy.set(key, candidate.description);
        }
    }

    let dto;
    let combinedBuffs = communityBuffs;
    try {
        dto = candidates.reduce((acc, candidate) => applyCandidateToDTO(acc, candidate), playerDTOs[playerIndex]);
        for (const candidate of candidates) combinedBuffs = applyCommunityBuffCandidate(combinedBuffs, candidate);
    } catch (error) {
        return { ok: false, reason: `Could not apply the basket together: ${error.message}` };
    }

    // Every coffee the basket names has to be on the bar it simulates, once. More additions than free slots
    // would have the last overwrite the others, and the run would report a basket it never wore
    const worn = (dto.drinks || []).map((drink) => drink?.hrid).filter(Boolean);
    const missing = candidates.filter(
        (candidate) => candidate.type === 'drink' && worn.filter((hrid) => hrid === candidate.upgradeHrid).length !== 1
    );
    if (missing.length) {
        return {
            ok: false,
            reason:
                `${missing.map((candidate) => `"${candidate.description}"`).join(', ')} cannot fit on the drink bar ` +
                'with the rest of the basket, so it cannot be simulated as one loadout.',
        };
    }

    return { ok: true, candidates, dto, communityBuffs: combinedBuffs };
}

/**
 * What a budget plan's picks are worth bought *together*, rather than summed.
 *
 * `planUpgradeBudget` values every row against the same lone baseline, one at a
 * time — the right way to rank them, but not to add them up. Two upgrades can
 * trip the same accuracy threshold, compete for the same food or mana margin,
 * or feed the same stat, and the only way to see that is to wear all of them
 * at once and run the zone again. This is the labyrinth side's
 * `runLabyrinthCombinationCheck`, for the plain all-fights plan: one DTO, one
 * zone, one simulation.
 *
 * Same seed and the same zone/difficulty/hours/community-buffs as the passes
 * the plan was built from — carried in `context`, which is exactly what
 * `runUpgradeAnalysis` hands back alongside its rows — so the combined figure
 * is comparable to the summed one instead of being a fresh sample that differs
 * for its own reasons.
 *
 * `planWithinBudget`'s own bookkeeping keeps a second claim on one slot out of
 * the final picks (see its "gold spent on nothing" back-out), so two picks
 * sharing a `conflictKeys` slot should not reach here — but this runs
 * independently of how the plan was chosen, so a pair that does collide is
 * refused rather than silently having the second overwrite the first on the
 * DTO and print a number that was never actually simulated.
 *
 * @param {Array<Object>} picks - `plan.picks` from `planUpgradeBudget`
 * @param {Object} context - `{ gameData, playerDTOs, playerIndex, playerHrid, zoneHrid, difficultyTier, hours,
 *   communityBuffs, seed, precision, baselineResult, baseline }`, as returned by `runUpgradeAnalysis`
 * @returns {Promise<{ok: true, metrics: Object, deltas: Object, economics: Object, noise: Object,
 *   totalCost: number, baseline: Object, provisional?: true, costUnpriced?: string[]} | {ok: false, reason: string}>}
 *   `deltas`, `economics` and `baseline` are on the basket's own price snapshot; missing added costs make profit
 *   a ceiling, while `costUnpricedBaseline` means an outgoing drink was unpriced and the comparison is unknown.
 *   Either case is provisional and carries no ROI or repay time.
 */
export async function confirmUpgradeBudgetPlan(picks, context) {
    if (!picks?.length) return { ok: false, reason: 'The plan is empty — nothing to confirm.' };

    const {
        gameData,
        playerDTOs,
        playerIndex,
        playerHrid,
        zoneHrid,
        difficultyTier,
        hours,
        communityBuffs,
        seed,
        precision = null,
        baselineResult,
        baseline,
        saleTaxRate = null,
    } = context || {};
    if (!gameData || !playerDTOs?.[playerIndex] || !baselineResult || !baseline) {
        return { ok: false, reason: 'The analysis this plan came from is no longer available — run it again.' };
    }

    const basket = basketAsBuild(picks, { playerDTOs, playerIndex, communityBuffs });
    if (!basket.ok) return basket;
    const { candidates, dto, communityBuffs: combinedBuffs } = basket;

    const combinedDTOs = playerDTOs.map((player, i) => (i === playerIndex ? dto : player));

    let combinedResult;
    try {
        combinedResult = await runSimulation(
            {
                gameData,
                playerDTOs: combinedDTOs,
                zoneHrid,
                difficultyTier,
                hours,
                communityBuffs: combinedBuffs,
                seed,
                taskDamageMode: TASK_DAMAGE_OFF,
                ...(precision ? { precision } : {}),
            },
            null,
            // One worker, same as the baseline and every candidate pass this is
            // being compared against — the shared seed only cancels sampling
            // noise while every run draws the same stream the same way (see the
            // note on the baseline call in `runUpgradeAnalysis`).
            { workers: 1 }
        );
    } catch (error) {
        return { ok: false, reason: `Simulating the basket failed: ${error.message}` };
    }

    const totalCost = picks.reduce((sum, pick) => sum + (Number.isFinite(pick.cost) ? pick.cost : 0), 0);
    // Both sides on one price basis. The analysis' own snapshot when it is still a live Map; a context that
    // came back through storage or a sync has lost it, and the baseline is then revalued on the same fresh
    // snapshot as the basket rather than compared, at its old prices, with a basket priced today
    const priceCache = context.priceCache instanceof Map ? context.priceCache : new Map();
    const pricedBaseline = computeMetrics(baselineResult, gameData, playerHrid, hours, { priceCache, saleTaxRate });
    const metrics = computeMetrics(combinedResult, gameData, playerHrid, hours, { priceCache, saleTaxRate });
    const deltas = computeDeltas(pricedBaseline, metrics);
    // A coffee or key the basket adds that nothing priced is free in this profit: the confirmed gain is then a
    // ceiling, so no ROI or payback is quoted and the result says what was missing
    const costUnpricedBaseline = unpricedReplacedDrinks(pricedBaseline, candidates);
    const costUnpriced = [...new Set([...newlyUnpricedCosts(pricedBaseline, metrics), ...costUnpricedBaseline])];
    // Priced from the game's market value (no order book): counted, but the confirmed gain says it rests on it
    const costEstimated = newlyEstimatedCosts(pricedBaseline, metrics);
    const economics = withUnknownCost(
        computeEconomics(totalCost, pricedBaseline, metrics),
        costUnpriced,
        costUnpricedBaseline
    );
    // Paired when both runs carry time chunks; a baseline that came back through storage from before them, or one
    // run at other hours, keeps the independent error
    const noise = rateDeltaNoisePct(baselineResult, combinedResult, playerHrid, {
        baseline: pricedBaseline,
        upgraded: metrics,
        gameData,
        hours,
        priceCache,
        saleTaxRate,
    });

    // `baseline`: the analysis baseline on the basket's own price basis, for a reader that shows the gain.
    // `simResult`: the basket's own run, kept in memory so two baskets confirmed on one analysis can be judged
    // against each other by their time chunks (`compareBasketRuns`); it is never stored
    return {
        ok: true,
        metrics,
        deltas,
        economics,
        noise,
        totalCost,
        baseline: pricedBaseline,
        simResult: combinedResult,
        ...(costUnpriced.length ? { provisional: true, costUnpriced } : {}),
        ...(costUnpricedBaseline.length ? { costUnpricedBaseline } : {}),
        ...(costEstimated.length ? { costEstimated } : {}),
    };
}

/**
 * Two baskets confirmed on one analysis, judged against each other.
 *
 * Each `confirmUpgradeBudgetPlan` run is one simulation on the analysis' shared seed, so the two runs pair by time
 * chunk exactly as a candidate pairs with its baseline: `rateDeltaNoisePct` measures the error of the difference,
 * and `significantDeltas` says which metrics moved outside it. Basket A stands where the baseline does, so a
 * positive delta is B above A. Both outcomes must have been priced on one price cache (the caller checks).
 * @param {Object} a - Basket A's confirm outcome (`ok: true`, with `simResult` and `metrics`)
 * @param {Object} b - Basket B's
 * @param {{playerHrid: string, gameData: Object, hours: number, priceCache?: Map, saleTaxRate?: number|null}} context
 * @returns {{deltas: Object, noise: Object, significant: Object, pairedBy: Object}|null} Null when either run is
 *   missing (an outcome from before runs were kept)
 */
export function compareBasketRuns(a, b, { playerHrid, gameData, hours, priceCache = null, saleTaxRate = null } = {}) {
    if (!a?.simResult || !b?.simResult || !a.metrics || !b.metrics) return null;
    const noise = rateDeltaNoisePct(a.simResult, b.simResult, playerHrid, {
        baseline: a.metrics,
        upgraded: b.metrics,
        gameData,
        hours,
        priceCache,
        saleTaxRate,
    });
    const deltas = computeDeltas(a.metrics, b.metrics);
    const significant = significantDeltas(deltas, noise, {
        baseline: a.metrics,
        upgraded: b.metrics,
        deathCounts: {
            baseline: Number(a.simResult.deaths?.[playerHrid]) || 0,
            upgraded: Number(b.simResult.deaths?.[playerHrid]) || 0,
        },
    });
    return { deltas, noise, significant, pairedBy: noise.pairedBy || {} };
}

/**
 * Run a job per item, several at a time.
 *
 * A labyrinth fight is its own worker with its own seed and its own trial count,
 * so ten fights are ten independent runs that were being done one after another
 * on a machine with eight cores idle. Bounded rather than all at once: each
 * worker gets its own copy of the game data, and a fleet of them competing for
 * one core apiece is slower than a queue.
 *
 * Results come back in the order the items were given, whatever order they
 * finished in — every figure downstream is indexed by fight.
 *
 * @param {Array} items - What to run
 * @param {Function} run - `(item, index) => Promise`
 * @param {number} [limit] - How many at once
 * @returns {Promise<Array>} Results, in input order
 */
async function mapConcurrent(items, run, limit = analysisConcurrency()) {
    const results = new Array(items.length);
    const width = Math.max(1, Math.min(limit, items.length));
    let next = 0;
    let failure = null;

    const lane = async () => {
        while (failure === null) {
            const index = next++;
            if (index >= items.length) return;
            try {
                results[index] = await run(items[index], index);
            } catch (error) {
                // Stop handing out work. Without this the other lanes keep
                // starting simulations for a run whose result has already been
                // thrown away — a failed analysis would go on spawning workers
                // for every fight it had left.
                failure = error;
            }
        }
    };

    await Promise.all(Array.from({ length: width }, lane));
    if (failure) throw failure;
    return results;
}

/**
 * How many simulations an analysis may have in flight at once.
 *
 * Capped, not simply "as many as there are cores". Each simulation is a Worker
 * that receives its own structured clone of the whole game data — every item,
 * ability, monster and action in the game — so the fleet costs memory in
 * proportion to its width. And the tab it is competing with is the game itself:
 * an analysis that takes every core makes the thing you are playing stutter,
 * which is a poor trade for a run finishing sooner.
 *
 * The tile badges and the skip-level searches also run labyrinth sims in the
 * background without asking anyone, so this is a budget for one analysis rather
 * than for the page.
 *
 * @returns {number} Simulations at once
 */
export function analysisConcurrency() {
    const budget = getMaxWorkers();
    if (config.getSetting('combatSim_uncapThreads')) return Math.max(1, budget);
    return Math.max(1, Math.min(budget, maxConcurrentSims()));
}

/**
 * What a step of `sims` simulations run together costs in time, counted in simulations with every worker busy: two on
 * six workers take as long as six. For the time left; the count shown stays the simulations.
 * @param {number} sims
 * @param {number} [lanes] - How many run at once
 * @returns {number}
 */
export function laneCost(sims, lanes = analysisConcurrency()) {
    return Math.ceil(sims / lanes) * lanes;
}

/** Expected labyrinth attempts to clear one fight (retry until win) */
export function expectedFightAttempts(winRate) {
    return 1 / Math.max(winRate, ATTEMPT_WIN_RATE_FLOOR);
}

/** Weapon slots, for spotting a forced-armor candidate that also changes weapon */
const WEAPON_SLOTS = new Set([MAIN_HAND_SLOT, OFF_HAND_SLOT, TWO_HAND_SLOT]);

/**
 * What two candidates have to share before the all-fights pool treats them as
 * one purchase.
 *
 * `candidateAssignmentKey` is the general answer and is used for everything
 * else, but it keys an ability on the slot number it sat in and the level it was
 * generated at — and a swap pooled across a labyrinth is neither. "Replace Smack
 * with Quick Strike" is one decision whether Smack is in slot 2 of one loadout at
 * level 30 and slot 4 of another at level 12; keying on the slot would rank the
 * same decision twice, at twice the simulation cost, and split its rooms between
 * the two rows.
 *
 * @param {Object} candidate - Any upgrade candidate
 * @returns {string} Pool key
 */
function allFightsPoolKey(candidate) {
    // A hand-checked ability names its own pool slot: two checked levels of one
    // ability replacing the same ability are two questions, not one decision
    if (candidate.poolKey) return candidate.poolKey;
    if (candidate.type === 'ability_swap' && candidate.replacesHrid) {
        return `ability_swap:${candidate.replacesHrid}->${candidate.upgradeHrid}`;
    }
    // Filling a free slot is one decision too — "start casting Fireball" — and
    // the slot it lands in is whichever one each loadout has going spare
    if (candidate.type === 'ability_swap' && candidate.fillsFreeSlot) {
        return `ability_fill:${candidate.upgradeHrid}`;
    }
    // Levelling an ability is one purchase whichever slot each loadout keeps it in, and the row is applied by
    // the ability, not the slot — keyed by slot, an ability in slot 1 here and slot 3 there was ranked twice
    if (candidate.type === 'ability_level' && candidate.upgradeHrid) {
        return `ability_level:${candidate.upgradeHrid}@${candidate.upgradeLevel}`;
    }
    // The same weapon can be a step up for one loadout, a same-tier sidegrade for another and a saving for a
    // third: each is its own row, labeled for the loadouts it reaches (`tierAppliesToWorn`)
    if (candidate.saving) return `${candidateAssignmentKey(candidate)}#saving`;
    if (candidate.sidegrade) return `${candidateAssignmentKey(candidate)}#sidegrade`;
    return candidateAssignmentKey(candidate);
}

/**
 * Which build guide each distinct loadout in a run was read as playing.
 *
 * Ability Swaps asks a much smaller question when it can name the archetype —
 * the archetype's own ability set instead of every ability in the game — and
 * silently falls back to the wide search when it cannot. Pooling then merges
 * everything into one table, so the finished results carry no trace of which
 * loadouts got which question. That is exactly the thing a reader needs to know
 * before trusting a short swap list, and it costs one guide lookup per loadout
 * to say.
 *
 * One entry per distinct loadout name, in the order the fights name them, so a
 * ten-room run with three loadouts produces three lines rather than ten.
 *
 * @param {Array<Object>} fights - `[{ dto, loadoutName }]`
 * @param {Object} gameData - Game data payload
 * @param {boolean} auraOnly - Whether the run restricted swaps to the aura group only
 * @returns {Array<{loadoutName: string, archetype: string|null, label: string|null}>}
 */
function summariseArchetypes(fights, gameData, auraOnly) {
    const seen = new Map();
    for (const fight of fights || []) {
        const loadoutName = fight?.loadoutName || 'Loadout';
        if (seen.has(loadoutName)) continue;
        let plan = null;
        try {
            plan = buildGuidePlan(fight.dto, gameData, { auraOnly });
        } catch (error) {
            // A guide that cannot be read is the same answer as no archetype,
            // and is never worth failing a whole analysis over
            console.error('[UpgradeAdvisor] Archetype lookup failed for', loadoutName, error);
        }
        seen.set(loadoutName, {
            loadoutName,
            archetype: plan?.archetype ?? null,
            label: plan?.label ?? null,
        });
    }
    return [...seen.values()];
}

/**
 * A swap candidate as the whole-run table should carry it.
 *
 * The generated description ends in the level it was generated at — "Smack →
 * Quick Strike (Lv30)" — which is a promise the multi-fight run does not keep:
 * the newcomer is simmed at whatever level the loadout it lands in holds the
 * replaced ability at, which is the point of the rule and different in every
 * room. So the level comes off the description and goes into a caveat that also
 * says what the cost was priced from.
 *
 * @param {Object} candidate - An `ability_swap` candidate from `generateCandidates`
 * @param {Object} gameData - For ability names
 * @returns {Object} A copy fit for pooling
 */
function pooledSwapCandidate(candidate, gameData) {
    const nameOf = (hrid) =>
        gameData?.abilityDetailMap?.[hrid]?.name ||
        String(hrid || '')
            .split('/')
            .pop()
            .replace(/_/g, ' ');
    // A fill displaces nothing, so there is no "X → Y" to draw and its own
    // description already says what it is
    if (candidate.fillsFreeSlot) {
        return {
            ...candidate,
            description: `Free slot → ${nameOf(candidate.upgradeHrid)}`,
            caveat:
                'Weighed in every loadout with a slot free for it, at the level of the book you own. The cost is ' +
                'for taking that book to the level shown.',
        };
    }
    return {
        ...candidate,
        description: `${nameOf(candidate.replacesHrid || candidate.currentHrid)} → ${nameOf(candidate.upgradeHrid)}`,
        caveat:
            'Weighed in every loadout that casts the ability it replaces, each at the level that loadout holds it ' +
            'at, with default triggers. The cost is for the highest of those levels.',
    };
}

/**
 * The shown description of a forced gear row that replaces a different piece in different fights.
 *
 * One purchase serves every loadout, so "what it replaces" is per room (a quiver in the ranged loadouts, a
 * cloak in the magic ones) and the generated description names only the first loadout's piece. Where the
 * fights the row reaches replace more than one distinct piece, the description names each, joined by " / ".
 * The identity the row was keyed by is kept as `keyDescription` so the widened text never changes its key, and
 * `replacedSlots` lists, per slot, the piece the row puts there and every distinct piece it takes off there
 * across those fights, so the label can draw one line per slot.
 *
 * @param {Object} candidate - A pooled candidate
 * @param {Array<boolean>} appliesTo - Per fight, whether the row is about it
 * @param {Array<Object>} fights - The run's fights, each with a `dto`
 * @param {Object} gameData - For item names
 * @returns {{description: string, keyDescription: string, replacedSlots: Array<{slot: string,
 *   to: ({hrid: string, label: string}|null), from: Array<{hrid: string, label: string}>}>}|{}} Fields to merge
 *   into the row, or none
 */
export function widenReplacedDescription(candidate, appliesTo, fights, gameData) {
    if (!candidate?.labArmor || typeof candidate.description !== 'string') return {};
    const arrow = candidate.description.indexOf(' → ');
    if (arrow < 0) return {};
    const names = [];
    const label = (hrid, level) => {
        const name = gameData?.itemDetailMap?.[hrid]?.name || hrid.split('/').pop().replace(/_/g, ' ');
        return level ? `${name} +${level}` : name;
    };
    const slots = new Map(
        replacedSlotsOf(candidate).map((slot) => {
            const added = candidate.addedSlots ? candidate.addedSlots[slot] : { hrid: candidate.upgradeHrid };
            const level = candidate.addedSlots ? added?.enhancementLevel : candidate.upgradeLevel;
            return [
                slot,
                { slot, to: added?.hrid ? { hrid: added.hrid, label: label(added.hrid, level) } : null, from: [] },
            ];
        })
    );
    fights.forEach((fight, i) => {
        if (!appliesTo[i]) return;
        const name = replacedIn(candidate, fight.dto, gameData);
        if (name && !names.includes(name)) names.push(name);
        for (const { slot, from } of slots.values()) {
            const worn = fight.dto?.equipment?.[slot];
            // A loadout already wearing the new piece takes nothing off there; an empty slot says so
            if (worn?.hrid === candidate.upgradeHrid) continue;
            const piece = worn?.hrid
                ? { hrid: worn.hrid, label: label(worn.hrid, worn.enhancementLevel) }
                : { hrid: null, label: 'nothing' };
            if (!from.some((seen) => seen.label === piece.label)) from.push(piece);
        }
    });
    if (names.length < 2) return {};
    return {
        description: `${names.join(' / ')}${candidate.description.slice(arrow)}`,
        keyDescription: candidate.keyDescription ?? candidate.description,
        // Display only: one line per slot, the new piece beside each piece it takes off there
        replacedSlots: [...slots.values()],
    };
}

/**
 * A forced labyrinth armor candidate as a whole-run candidate.
 *
 * Two things are added to it. The keep-gear rule, which is the same one the
 * single-fight analysis applies: these swaps are usually an added purchase
 * rather than a trade-in, because the labyrinth wants every element available,
 * so the replaced pieces are recorded as kept and their resale is not credited
 * against the price. And, when the candidate carries a weapon, the weapon the
 * loadout it came from was holding — which is what stops the set being installed
 * in a loadout that fights with something else entirely.
 *
 * @param {Object} candidate - From `generateLabArmorCandidates`
 * @param {Object} dto - The loadout it was generated for
 * @param {boolean} keepReplaced - The `labSim_keepReplacedGear` setting
 * @returns {Object} A copy fit for pooling
 */
function labArmorForLoadout(candidate, dto, keepReplaced) {
    const pooled = { ...candidate };
    if (keepReplaced) {
        // A queued swap can already carry kept pieces (another loadout still wears them); those stay kept
        pooled.keptItems = [...(pooled.keptItems || []), ...(pooled.removedItems || [])];
        pooled.removedItems = [];
    }
    const weaponSlot = Object.keys(pooled.addedSlots || {}).find((slot) => WEAPON_SLOTS.has(slot));
    if (weaponSlot) {
        pooled.labArmorWeapon = { slot: weaponSlot, hrid: dto?.equipment?.[weaponSlot]?.hrid || null };
    }
    return pooled;
}

/**
 * Whether a generated multi-slot row is nothing more than a queued single-slot swap.
 *
 * The forced-armor generator pairs a body with a legs piece even when the legs piece is already worn, so
 * {body X, legs W} with W worn is the same change as the queued X on its own, under a different key. It is
 * the same only if that holds in every loadout the pair reaches, and the queued row reaches them too;
 * anywhere the pair really buys a second piece, it is its own row and stays.
 *
 * @param {Object} pooled - A pooled candidate
 * @param {Object} queued - A queued (`checkedSwap`) candidate
 * @param {Array<Object>} fights - The run's fights, each with a loadout `dto`
 * @param {Object} gameData - Game data payload
 * @returns {boolean}
 */
function pairIsQueuedPiece(pooled, queued, fights, gameData) {
    if (queued.addedSlots || !queued.slot || pooled.checkedSwap) return false;
    const added = Object.entries(pooled.addedSlots || {});
    if (added.length < 2 || pooled.clearedSlots?.length) return false;
    const mine = pooled.addedSlots[queued.slot];
    if (!mine || mine.hrid !== queued.upgradeHrid || (mine.enhancementLevel || 0) !== (queued.upgradeLevel || 0)) {
        return false;
    }
    return fights.every((fight) => {
        if (!candidateAppliesToDTO(pooled, fight.dto, gameData)) return true;
        const othersWorn = added.every(([slot, item]) => {
            if (slot === queued.slot) return true;
            const equipped = fight.dto?.equipment?.[slot];
            return equipped?.hrid === item.hrid && (equipped.enhancementLevel || 0) === (item.enhancementLevel || 0);
        });
        return othersWorn && candidateAppliesToDTO(queued, fight.dto, gameData);
    });
}

/** Slots the forced-armor generator works in: weapons, body, legs and the cape */
const LAB_ARMOR_SLOTS = new Set([
    ...WEAPON_SLOTS,
    '/equipment_types/body',
    '/equipment_types/legs',
    '/equipment_types/back',
]);

/**
 * A queued armor swap in an Upgrade run, priced the way a generated forced-armor row is.
 *
 * Generated forced-armor rows go through `labArmorForLoadout`, so under `labSim_keepReplacedGear` the gear they
 * replace is kept and earns no resale credit. A queued swap arrives priced by Check's builder, which ignores the
 * setting, so the same target would cost differently depending on whether a generated row happened to exist
 * (the Equipment checkbox, the level the generator picked). Every queued armor-slot swap in an Upgrade run goes
 * through the same helper, whether or not a generated row exists, and is priced again from its kept list. The
 * pieces an enhance route frees are kept too. Check itself is not changed.
 *
 * @param {Object} queued - The queued candidate
 * @param {boolean} keepReplaced - The `labSim_keepReplacedGear` setting
 * @returns {Object} The candidate to pool
 */
function queuedArmorPricedLikeGenerated(queued, keepReplaced) {
    if (!queued.checkedSwap || !keepReplaced || !LAB_ARMOR_SLOTS.has(queued.slot)) return queued;
    // A copy already owned costs nothing and sells nothing
    if (queued.noPurchase || !(queued.removedItems?.length || queued.freedItems?.length)) return queued;
    // An enhance route has no removedItems: its source is the worn copy (currentHrid), which an empty list would
    // stop the pricing from treating as an input to spend. Only the pieces it frees from other loadouts are kept.
    const enhances = !queued.removedItems?.length;
    const armor = enhances ? { ...queued } : labArmorForLoadout(queued, null, keepReplaced);
    if (armor.freedItems?.length) {
        armor.keptItems = [...(armor.keptItems || []), ...armor.freedItems];
        armor.freedItems = [];
    }
    // Priced again with the pieces kept, in the pool
    armor.cost = null;
    // One consistent note: the route's own sentence says the replaced piece is sold, which no longer holds
    armor.pricingNote =
        queued.type === 'enhancement'
            ? `${queued.pricingNote || ''} The other pieces it frees are kept (Keep gear the forced armor swaps replace), so their resale is not credited.`
            : 'Checked by hand. Priced as buying it at this level; the piece it replaces is kept (Keep gear the forced armor swaps replace), so its resale is not credited.';
    return armor;
}

/**
 * Sims a whole-run analysis will plan before it starts trading trial length for
 * coverage.
 *
 * Ability swaps put this analysis in a different size class: one candidate per
 * style-compatible ability per slot, pooled across a labyrinth's worth of
 * loadouts. The wrong way to handle that is to sim a sample of the fights, which
 * would leave rows whose headline number — attempts to clear *every* fight —
 * silently referred to some other, smaller labyrinth. So every fight a candidate
 * is about is always simulated, and what gives instead is how long each
 * simulation runs. A shorter run is a noisier win rate, and the noise is already
 * measured, carried on the row and used to grey out gains it swallows.
 *
 * This is the default for {@link labAllFightsTrialBudget}'s `budget` argument. The player's setting
 * (`labSim_allFightsSimBudget`, default 0 = never shorten) is what a run actually passes.
 */
export const ALL_FIGHTS_SIM_BUDGET = 500;

/** However large the run, no fight is simmed on less than this share of the asked-for hours */
export const MIN_TRIAL_FRACTION = 0.25;

/**
 * How long each simulation in a whole-run analysis gets.
 *
 * @param {number} sims - Simulations the run has planned
 * @param {number} hours - Hours per fight the player asked for
 * @param {number} [budget] - Sims allowed before runs are shortened; 0 or less never shortens
 * @returns {{scale: number, hours: number, reduced: boolean}}
 */
export function labAllFightsTrialBudget(sims, hours, budget = ALL_FIGHTS_SIM_BUDGET) {
    const scale = budget > 0 && sims > budget ? Math.max(MIN_TRIAL_FRACTION, budget / sims) : 1;
    return { scale, hours: hours * scale, reduced: scale < 1 };
}

/**
 * The hours each simulation of a whole-run pass gets, by the player's own shorten setting.
 * @param {number} sims - Simulations planned
 * @param {number} hours - Hours asked for
 * @returns {number}
 */
export function allFightsHours(sims, hours) {
    return labAllFightsTrialBudget(sims, hours, allFightsSimBudgetSetting(0)).hours;
}

/**
 * Sim every labyrinth combat room — each with its assigned loadout at its
 * skip-derived room level — under each combat-level boost, to rank which
 * skill level upgrade improves the whole run the most. The collective metric
 * is the expected number of combat attempts to clear every fight (Σ 1/win
 * rate — the labyrinth lets you retry a failed room), which naturally weights
 * the worst fights. The all-fights-in-one-go product (run clear chance) is
 * also returned but is near zero whenever several fights sit below ~50%.
 *
 * Candidates are the union of style-relevant skills across all fight loadouts
 * (loadouts can differ in style, e.g. a ranged loadout for one monster and a
 * melee loadout for another), so a skill shows if any assigned loadout trains it.
 *
 * Each is then measured only against the fights it is actually about — see
 * `candidateAppliesToDTO`. A combat level is every fight; a piece of gear is the
 * fights whose loadout wears what it replaces, and the rest keep their baseline
 * untouched rather than being simulated wearing something they would never wear.
 *
 * Two candidate sets need more than the generator gives them, and get it here:
 * the forced labyrinth armor sets — the Anchorbound plate, the elemental robes,
 * and the combined weapon-and-robes swaps that read as one row — which the tier
 * progression can never reach and which are priced without crediting the resale
 * of what they replace; and ability swaps, pooled by the ability they replace
 * rather than by the slot it sat in. Both are per loadout, since which set or
 * which swap a room wants depends on what that room's loadout is holding.
 *
 * Labyrinth token buffs are the third set that needs handling of its own, and
 * for a different reason: a token buff is not on the character at all. It is an
 * argument to the simulation — an entry in `labyrinthCombatBuffs` — so
 * `applyCandidateToDTO` has nothing to write and the shared pooling path would
 * have simulated the unchanged loadout for every one of them. That, rather than
 * anything about scope, is what kept them to the Configure fight. They are what
 * the whole-run question suits best: a token level is bought once and paid for
 * in every room, so it is simulated against every fight and aggregated exactly
 * like a combat level, and ranked in its own currency rather than against gold.
 *
 * The size that comes with all that is paid for in trial length rather than in
 * coverage — see `labAllFightsTrialBudget`. A fight a candidate touches is
 * always simulated.
 *
 * @param {Object} params - { fights, crates, hours, communityBuffs, labyrinthCombatBuffs, abilityTargetLevel,
 *   abilityLevelType ('increment' | 'target' | 'next_multiple', default 'increment'), abilitySteps, enhancementSteps, enhancementStepKind, combatLevelType, combatLevelBoost, combatLevelSteps,
 *   houseSteps, guildShrineSteps (the Upgrade tab's Steps boxes; each defaults to 1 candidate, as before),
 *   combatLevelTargets, auraSwapsOnly, houseTargetLevel, houseTargets, guildShrineTargetLevel,
 *   guildShrineTargets, guildShrineCapToGuild, tokenLevels, claimLoadouts }
 *   where fights = [{ monsterHrid, monsterName, roomLevel, dto, loadoutName }]; `claimLoadouts` is every
 *   saved loadout the character has (`[{ dto, loadoutName, loadoutId }]`), so a run scoped to some fights
 *   still knows which bag copies the others wear (default: `fights`)
 * @param {Function} onProgress - Called with { current, total, description }, and
 *   once before anything runs with a `plan` of what the run comes to
 * @param {Object} [options] - { abortSignal: () => boolean }
 * @returns {Promise<Object>} { baseline: { fights, runClearChance, expectedAttempts },
 *   results: [{candidate, fights, costDetail, runClearChance, runClearDelta, expectedAttempts,
 *   attemptsDelta, avgWinDelta}], budget }
 */
export async function runLabyrinthAllFightsAnalysis(params, onProgress, options = {}) {
    const {
        fights,
        crates,
        hours,
        precision = null,
        communityBuffs,
        labyrinthCombatBuffs = [],
        abilityTargetLevel,
        abilityLevelType = 'increment',
        abilitySteps = 1,
        enhancementSteps = 1,
        enhancementStepKind = 'breakpoints',
        combatLevelType = 'increment',
        combatLevelBoost,
        combatLevelSteps = 1,
        houseSteps = 1,
        guildShrineSteps = 1,
        combatLevelTargets,
        abilityTargets,
        modes = ['combat_level'],
        auraSwapsOnly = false,
        houseTargetLevel = 0,
        houseTargets = null,
        guildShrineTargetLevel = 0,
        guildShrineTargets = null,
        guildShrineCapToGuild = false,
        tokenLevels = null,
        extraCandidates = [],
        prepareCandidates = null,
        claimLoadouts = null,
    } = params;
    const { abortSignal } = options;
    const gameData = buildGameDataPayload();
    if (!gameData) throw new Error('No game data available');

    const zoneHrid =
        Object.keys(gameData.actionDetailMap).find((k) => k.includes('/actions/combat/')) || '/actions/combat/fly';

    // The union of candidates across every fight's loadout.
    //
    // Union rather than per-fight, because the question is what to buy — one
    // thing, once, that has to serve every room. A candidate generated from the
    // Cyclops loadout is still worth simming against the Mimic, and the two
    // loadouts usually differ in only a slot or two.
    //
    // Keyed by what the candidate actually changes rather than by skill, since
    // combat levels are one per skill but equipment is many per slot.
    const candidatesByKey = new Map();
    const unlearnable = new Map();
    /**
     * Add one candidate to the pool, or reconcile it with the one already there.
     * @param {Object} candidate - From a generator
     */
    const pool = (candidate) => {
        const key = allFightsPoolKey(candidate);
        const existing = candidatesByKey.get(key);
        if (!existing) {
            candidatesByKey.set(key, candidate);
            return;
        }
        // The same swap out of two loadouts that hold the replaced ability at
        // different levels. The books are bought once, to the highest of them —
        // costing it from whichever loadout happened to be generated first
        // would undercount the purchase for every other room.
        if (candidate.type === 'ability_swap' && (candidate.upgradeLevel || 0) > (existing.upgradeLevel || 0)) {
            candidatesByKey.set(key, candidate);
        }
    };

    const keepReplacedGear = config.getSettingValue('labSim_keepReplacedGear', true);
    const inventory = dataManager.getInventory();

    for (const fight of fights) {
        for (const mode of modes) {
            const fightCandidates = generateCandidates(
                fight.dto,
                gameData,
                mode,
                abilityTargetLevel,
                // Ability levels are character-wide, so every loadout holds the same ones and the mode means the
                // same thing in each
                abilityLevelType,
                false,
                combatLevelTargets,
                abilityTargets,
                houseTargetLevel,
                houseTargets,
                null,
                guildShrineTargetLevel,
                // Every row in this table is ranked on attempts to clear, so a
                // house room that can only move XP or loot is a row that can
                // only report the sims' own noise
                // prettier-ignore
                { auraSwapsOnly, houseWinRateOnly: true, guildShrineTargets, guildShrineCapToGuild, unlearnable, abilitySteps, enhancementSteps, enhancementStepKind, combatLevelType, combatLevelBoost, combatLevelSteps, houseSteps, guildShrineSteps }
            );
            for (const candidate of fightCandidates) {
                pool(candidate.type === 'ability_swap' ? pooledSwapCandidate(candidate, gameData) : candidate);
            }
        }
        // The labyrinth lives or dies on body and legs, and the tier progression
        // only ever steps one rung from what is worn — so the Anchorbound plate,
        // the elemental sets and the two-piece combinations of them are forced in
        // here exactly as they are for a single fight. Per loadout, because which
        // set a loadout wants depends on the element it casts.
        if (modes.includes('equipment')) {
            for (const candidate of generateLabArmorCandidates(fight.dto, gameData, inventory)) {
                pool(labArmorForLoadout(candidate, fight.dto, keepReplacedGear));
            }
        }
    }
    for (const candidate of extraCandidates) {
        const key = allFightsPoolKey(candidate);
        // A generated pair that is this queued piece plus pieces already worn is the same change: one row
        if (candidate.checkedSwap) {
            for (const [pooledKey, pooled] of candidatesByKey) {
                if (pooledKey !== key && pairIsQueuedPiece(pooled, candidate, fights, gameData)) {
                    candidatesByKey.delete(pooledKey);
                }
            }
        }
        // A hand-checked swap replaces the generated one for the same change: it is the identity the
        // player asked for, and `allLoadouts` may widen its reach past the generated row's
        if (!candidatesByKey.has(key) || candidate.checkedSwap) {
            candidatesByKey.set(key, queuedArmorPricedLikeGenerated(candidate, keepReplacedGear));
        }
    }
    // Which archetype each loadout resolved to, for the panel to say out loud.
    // The guide narrows a loadout's swaps from every ability in the game to the
    // archetype's own set, and a loadout whose weapon does not name one falls
    // back to the wide search — a difference of thousands of simulations and of
    // what the table can be trusted to have looked at. After pooling, nothing in
    // the results says which loadout went which way.
    const archetypes = modes.includes('ability_swap') ? summariseArchetypes(fights, gameData, auraSwapsOnly) : [];
    // Which fights each candidate is actually about. A combat level is every
    // fight; a piece of gear is only the fights whose loadout wears the piece it
    // replaces — installing a melee sword into a magic loadout measures a
    // costume change, not an upgrade, and drags the aggregate with it.
    // Every loadout the run simulates, so a bag copy another of them wears is not priced as a free spare.
    // Handed to each row below rather than kept anywhere, so overlapping analyses cannot see each other's
    const loadoutClaims = buildOtherLoadoutClaims(
        Array.isArray(claimLoadouts) && claimLoadouts.length ? claimLoadouts : fights
    );
    // A checked swap arrives priced, before any claims exist. Its purchase route may spend bag copies a
    // loadout wears, so with claims it is priced again; a copy already owned stays at zero.
    const prePricedAgainstClaims = (candidate) =>
        Boolean(loadoutClaims) && candidate.checkedSwap === true && !candidate.noPurchase && candidate.cost != null;
    // The breakdown each route-priced row was priced with, and the object each row's Cost was priced on
    // (a pre-priced row's builder priced it without these claims), kept for this run only
    const routeDetails = new Map();
    const pricedOn = new Map();
    // Gear whose every stat is one a Labyrinth fight never reads is not simulated: its change would be exactly
    // zero. Said in the status line rather than silently missing (`skippedInert` on the result)
    const skippedInert = [];
    const rowsOf = (list) =>
        list
            // No drink slot or combat scroll runs in the Labyrinth: dropped before pricing, not only by `appliesTo`
            .filter(labCanUse)
            .filter((pooled) => {
                const stats = labyrinthInertReason(pooled, gameData);
                if (stats) skippedInert.push({ description: pooled.description, stats });
                return !stats;
            })
            .map((pooled) => {
                const candidate = withLoadoutClaims(pooled, loadoutClaims);
                const isSelfRow = candidate.isSelf ?? true;
                // Priced as whoever the builder priced it for (`isSelf`), here too when it came back unpriced: the
                // live character's own copies and books say nothing about what another player holds
                const repriced = prePricedAgainstClaims(candidate) || candidate.cost == null;
                const cost = repriced ? calculateUpgradeCost(candidate, gameData, isSelfRow) : candidate.cost;
                const appliesTo = fights.map((fight) => candidateAppliesToDTO(candidate, fight.dto, gameData));
                const row = withLoadoutClaims(
                    {
                        ...candidate,
                        cost,
                        appliesTo,
                        ...widenReplacedDescription(candidate, appliesTo, fights, gameData),
                    },
                    loadoutClaims
                );
                // Read on the very object the Cost was priced on: a pre-priced row's builder priced it without claims
                const priced = repriced ? candidate : pooled;
                pricedOn.set(row, priced);
                const routeDetail = routeDetailAtPricing(priced, cost, gameData, isSelfRow);
                if (routeDetail) routeDetails.set(row, routeDetail);
                return row;
            })
            .filter((candidate) => candidate.appliesTo.some(Boolean));

    // Labyrinth token buffs. Character-wide and not held in a loadout at all —
    // they are an argument to the simulation rather than a change to the DTO —
    // so they are pooled once rather than per fight, and every fight is one of
    // the fights they are about. Only the combat half: the skilling and
    // experience tokens move numbers this table does not have a column for.
    const tokenCandidates = modes.includes('labyrinth_buff')
        ? generateLabyrinthBuffCandidates(tokenLevels)
              .filter((candidate) => candidate.category === 'combat')
              .map((candidate) => ({ ...candidate, cost: null, appliesTo: fights.map(() => true) }))
        : [];

    // Only the fights a candidate touches are simulated; the rest keep their
    // baseline, which is both the truth and a great deal less work
    const candidates = rowsOf([...candidatesByKey.values()]);
    const simsPlanned = () =>
        [...candidates, ...tokenCandidates].reduce((sum, c) => sum + c.appliesTo.filter(Boolean).length, fights.length);
    // The time the same simulations take: a row runs alone, over the fights it reaches
    const reachOf = (candidate) => candidate.appliesTo.filter(Boolean).length;
    const workPlanned = () =>
        [...candidates, ...tokenCandidates].reduce((sum, c) => sum + laneCost(reachOf(c)), laneCost(fights.length));
    const prepared = await preparedRows(
        prepareCandidates,
        simsPlanned(),
        onProgress,
        allFightsPoolKey,
        candidatesByKey,
        workPlanned()
    );
    candidates.push(...rowsOf(prepared.candidates));
    // A belt row cannot share a plan with a talisman row (see `conflictKeys`): it carries what those replace
    const talismanSigs = pooledReplacedSigs(candidates);
    if (talismanSigs.length) {
        for (const candidate of candidates) {
            const slots = [candidate.slot, ...Object.keys(candidate.addedSlots || {})];
            if (slots.includes('/equipment_types/belt')) candidate.talismanSigs = talismanSigs;
        }
    }
    const total = prepared.sims + simsPlanned();
    // What a big run gives up. Never a fight — every fight a candidate is about
    // is simulated, or its row would be answering a different question from the
    // one its column headings ask — but each simulation may be shorter.
    const budget = labAllFightsTrialBudget(total, hours, allFightsSimBudgetSetting(0));
    const simHours = budget.hours;
    // An object rather than a counter variable: the fight passes run
    // concurrently and close over it, and a plain `let` shared by closures
    // inside a loop is exactly the shape lint is right to be suspicious of
    const progress = { current: prepared.sims, work: prepared.sims };
    const unapplied = { rows: [], sims: 0 };
    const totalWork = prepared.sims + workPlanned();
    // `sims` of a step of `reach` are done: the count moves by them, the time by their share of the step
    const step = (sims, reach) => {
        progress.current += sims;
        progress.work += (sims / reach) * laneCost(reach);
    };
    const report = (description, extra = {}) =>
        onProgress?.({
            current: progress.current,
            total,
            timeShare: Math.min(1, progress.work / totalWork),
            description,
            ...extra,
        });

    // Said before any of it runs, and said as a count rather than a promise:
    // this is the one moment where a run that is going to take a long time can
    // still be stopped by somebody who did not mean to ask for it.
    report(`${candidates.length + tokenCandidates.length} upgrades × ${fights.length} fights = ${total} sims`, {
        plan: {
            candidates: candidates.length + tokenCandidates.length,
            fights: fights.length,
            sims: total,
            hours: simHours,
            requestedHours: hours,
            trialScale: budget.scale,
            reduced: budget.reduced,
        },
    });

    // Per-fight seeds derived from one analysis seed: fight N is simmed with the
    // same random draws in the baseline pass and in every candidate pass, so a
    // win-rate delta is the level boost rather than two independent samples
    const simSeed = analysisSeed();
    const fightSeed = (fightIndex) => deriveSeed(simSeed, fightIndex);

    // A fight's baseline pass sets the fight count every candidate pass for
    // that fight must match, so each comparison stays paired
    const pairedRules = new Map();
    const simFightWinRate = async (fight, dtoOverride, seed, fightIndex, buffsOverride = null) => {
        const rule = pairedRules.get(fightIndex) || null;
        const simResult = await runLabyrinthSimulation({
            gameData,
            playerDTOs: [dtoOverride || fight.dto],
            zoneHrid,
            monsterHrid: fight.monsterHrid,
            roomLevel: fight.roomLevel,
            crates,
            hours: rule ? simHours * PAIRED_TIME_HEADROOM : simHours,
            // Candidates reuse the fight's paired rule; the baseline pass (rule
            // null) takes the tab's precision/max-fights so it sets the count.
            precision: rule || precision,
            communityBuffs,
            // A token buff is not on the loadout, so it arrives here rather than
            // through the DTO — the one candidate set that changes the run
            // without changing the character
            labyrinthCombatBuffs: buffsOverride || labyrinthCombatBuffs,
            seed,
        });
        const attempts = simResult.labyAttemptCount || 1;
        if (!rule) pairedRules.set(fightIndex, pairedTrialRule(simResult));
        return {
            winRate: (simResult.encounters || 0) / attempts,
            trials: attempts,
            experienceGained: simResult.experienceGained,
            simulatedTime: simResult.simulatedTime,
        };
    };

    // Experience the character earns per skill while fighting, pooled over the
    // baseline pass of every fight. Not kept on the baseline rows: it exists to
    // time combat-level candidates, and nothing else reads it.
    //
    // Each fight is pooled per attempt — its XP and time divided by the attempts
    // its sample ran — so every room weighs what one pass through it does, not
    // however many trials its sample happened to need.
    const pooledXp = { simulatedTime: 0, experienceGained: { player1: {} } };
    const poolBaselineXp = (simResult) => {
        const time = Number(simResult?.simulatedTime);
        if (!(time > 0)) return;
        const trials = Number(simResult?.trials) > 0 ? Number(simResult.trials) : 1;
        pooledXp.simulatedTime += time / trials;
        for (const skills of Object.values(simResult.experienceGained || {})) {
            for (const [skill, amount] of Object.entries(skills || {})) {
                pooledXp.experienceGained.player1[skill] =
                    (pooledXp.experienceGained.player1[skill] || 0) + (Number(amount) || 0) / trials;
            }
        }
    };

    const fightMeta = (fight) => ({
        monsterHrid: fight.monsterHrid,
        monsterName: fight.monsterName,
        roomLevel: fight.roomLevel,
        loadoutName: fight.loadoutName,
    });

    // Baseline pass: every fight with its current levels. Fights are independent
    // — their own worker, their own seed — so they run several at a time.
    if (abortSignal?.()) return { baseline: null, results: [] };
    report(`Baseline: ${fights.length} fights`);
    const baselineFights = await mapConcurrent(fights, async (fight, i) => {
        if (abortSignal?.()) return { ...fightMeta(fight), winRate: 0, trials: 1 };
        const { winRate, trials, experienceGained, simulatedTime } = await simFightWinRate(
            fight,
            null,
            fightSeed(i),
            i
        );
        poolBaselineXp({ experienceGained, simulatedTime, trials });
        step(1, fights.length);
        report(`Baseline: ${fight.monsterName}`);
        return { ...fightMeta(fight), winRate, trials };
    });
    if (abortSignal?.()) return { baseline: null, results: [] };
    const baselineRunClear = baselineFights.reduce((product, f) => product * f.winRate, 1);
    const baselineAttempts = baselineFights.reduce((sum, f) => sum + expectedFightAttempts(f.winRate), 0);

    // One pass per candidate, over the fights that candidate is about
    const results = [];
    let stopped = false;
    for (const candidate of [...candidates, ...tokenCandidates]) {
        const isToken = candidate.type === 'labyrinth_buff';
        // Built once per candidate rather than once per fight: the buff array is
        // the same in every room, and rebuilding it per fight would deep-copy
        // the whole thing a labyrinth's worth of times
        const tokenBuffs = isToken ? buildModifiedCombatBuffs(labyrinthCombatBuffs, candidate) : null;
        let aborted = false;
        // Built before any of its fights runs: a row that cannot be put on a loadout is left out and said, and the
        // rest of the table stands
        let builds;
        try {
            builds = fights.map((fight, i) =>
                isToken || !candidate.appliesTo[i] ? null : applyCandidateToDTO(fight.dto, candidate, gameData)
            );
        } catch (error) {
            const reach = reachOf(candidate);
            unapplied.rows.push(leftOutRow(candidate, error));
            unapplied.sims += reach;
            step(reach, reach);
            report(`Left out: ${candidate.description}`);
            continue;
        }
        // A combat level is graded by how long the grind takes at the XP rates
        // the baseline earned, and by where the weapon's own skill lands in the
        // same hours. That skill rides in the same sim as the level — the
        // grind ends with both — so the row's win-rate change is for the pair.
        const levelGrind =
            candidate.type === 'combat_level' ? planLevelGrind(candidate, fights, gameData, pooledXp) : null;
        const fightResults = await mapConcurrent(fights, async (fight, i) => {
            if (abortSignal?.()) {
                aborted = true;
                return { ...fightMeta(fight), winRate: baselineFights[i].winRate, winRateDelta: 0, applied: false };
            }
            // A fight this upgrade does not reach keeps its baseline exactly —
            // no sim, because there is nothing to find out
            if (!candidate.appliesTo[i]) {
                return {
                    ...fightMeta(fight),
                    winRate: baselineFights[i].winRate,
                    winRateDelta: 0,
                    applied: false,
                };
            }
            const boostedDTO = builds[i];
            if (boostedDTO) {
                for (const along of levelGrind?.alongByFight[i] || []) {
                    boostedDTO[along.skillKey] = Math.max(boostedDTO[along.skillKey] || 0, along.upgradeLevel);
                }
            }
            const { winRate, trials } = await simFightWinRate(fight, boostedDTO, fightSeed(i), i, tokenBuffs);
            step(1, reachOf(candidate));
            report(`${candidate.description}: ${fight.monsterName}`);
            return {
                ...fightMeta(fight),
                winRate,
                trials,
                winRateDelta: winRate - baselineFights[i].winRate,
                applied: true,
                // What it goes in place of *here* — with one purchase serving
                // several loadouts, that is not the same piece in every room
                replaced: isToken ? null : replacedIn(candidate, fight.dto, gameData),
            };
        });
        if (aborted) {
            stopped = true;
            break;
        }

        const applied = fightResults.filter((f) => f.applied);
        const runClearChance = fightResults.reduce((product, f) => product * f.winRate, 1);
        const expectedAttempts = fightResults.reduce((sum, f) => sum + expectedFightAttempts(f.winRate), 0);
        const attemptsDeltaNoise = attemptsNoise(applied, baselineFights);
        // Averaged over the rooms it reaches rather than every room: a weapon
        // that only goes in two of eight loadouts is not a quarter as good at
        // its job, and dividing by eight would say it was
        const avgWinDelta = applied.reduce((sum, f) => sum + f.winRateDelta, 0) / (applied.length || 1);
        const attemptsDelta = expectedAttempts - baselineAttempts;
        const cost = candidate.cost;
        // Attempts saved across a whole run, per billion coins. The figure the
        // question actually asks: a cheap thing that helps a little can beat an
        // expensive thing that helps a lot, and a ranking by raw gain never
        // says so. Candidates with no gold price — a combat level costs
        // experience — get null rather than a zero that would sort them last.
        const attemptsSaved = -attemptsDelta;
        const significant = Math.abs(attemptsDelta) > SIGNIFICANCE_Z * attemptsDeltaNoise;
        // A free talisman row would top the table on a gain inside the noise: it has a value only past it
        const perGold =
            isFreeTalismanRow(candidate, cost) && !significant ? null : valuePerMillion(cost, attemptsSaved);

        results.push({
            candidate,
            fights: fightResults,
            // What the row is paid in, which is what decides the section it is
            // drawn in and the columns that section carries
            costType: isToken ? 'token' : 'gold',
            tokenCost: isToken ? candidate.tokenCost : null,
            // Attempts saved across the run per hundred guild tokens. The token
            // half of `attemptsSavedPerMillion`, in the only currency these rows
            // can be compared in — a token buff has no gold price at all.
            attemptsSavedPerHundredTokens:
                isToken && candidate.tokenCost > 0 ? (attemptsSaved / candidate.tokenCost) * 100 : null,
            // Every priced coin row explains where its Cost cell comes from: the purchase and the
            // resale, an enhancement path from the level held to the target, which basis priced it.
            // The forced armor sets and hand-checked swaps also say what was kept rather than sold.
            // Built here with the row's own candidate, so it reads the same inventory and sale tax
            // the Cost cell was priced with. A shrine row keeps its own cheap field below, a
            // hand-checked ability order is a re-ordering with nothing to buy, and one that moves a
            // copy already owned buys nothing so has no purchase to break down beside its zero
            costDetail:
                routeDetails.get(candidate) ??
                matchingCostDetail(
                    // Explained on what the Cost was priced on, so the two read the same claims
                    allFightsCostDetail(pricedOn.get(candidate) ?? candidate, gameData, cost),
                    cost,
                    candidate
                ),
            // A shrine row carries no breakdown here, but a budget plan still has to know its price leaves
            // the guild tokens out. The one cheap field rather than a full costDetail per row
            ...(candidate.type === 'guild_shrine' ? shrinePartialCostFields(explainGuildShrineCost(candidate)) : {}),
            appliedFights: applied.length,
            runClearChance,
            runClearDelta: runClearChance - baselineRunClear,
            expectedAttempts,
            attemptsDelta,
            attemptsDeltaNoise,
            // A gain smaller than the sampling error of the sims it came from is
            // not a gain that has been measured, whatever the number says
            significant,
            avgWinDelta,
            cost,
            attemptsSavedPerMillion: perGold,
            ...(levelGrind
                ? {
                      levelTimeHours: levelGrind.levelTimeHours,
                      primarySkills: levelGrind.primarySkills,
                      isMainSkill: levelGrind.isMainSkill,
                      alongside: levelGrind.alongside,
                  }
                : {}),
        });
    }

    // Best value first where there is a price, then the priceless ones by raw
    // gain — a combat level and a helmet cannot be ranked against each other in
    // coins, and pretending otherwise would bury one of them
    results.sort((a, b) => {
        const priced = (result) => (result.attemptsSavedPerMillion === null ? 1 : 0);
        return (
            priced(a) - priced(b) ||
            (b.attemptsSavedPerMillion ?? 0) - (a.attemptsSavedPerMillion ?? 0) ||
            a.attemptsDelta - b.attemptsDelta
        );
    });

    return {
        baseline: { fights: baselineFights, runClearChance: baselineRunClear, expectedAttempts: baselineAttempts },
        results,
        // What the run cost and what it gave up to fit — read by the panel for
        // its status line, so a table drawn from shortened sims says so
        budget: {
            candidates: candidates.length,
            fights: fights.length,
            // What ran: a prepared row's own simulations count, a row left out or not reached before Stop never did
            sims: progress.current - unapplied.sims,
            stopped,
            hours: simHours,
            requestedHours: hours,
            trialScale: budget.scale,
            reduced: budget.reduced,
        },
        unappliedNote: unappliedNote(unapplied.rows),
        // Which build guide each loadout was read as playing — see
        // `summariseArchetypes`. Empty when swaps were not part of the run.
        archetypes,
        // Gear left out because it changes only stats a Labyrinth fight never reads; `[{description, stats}]`
        skippedInert,
        // Which ability swaps are missing because the book cannot be learned yet (null when none)
        unlearnableNote: unlearnableNote(unlearnable),
        // Handed back so a combination check re-runs against the same random
        // draws and the same trial counts, rather than against a fresh sample
        pairing: { seed: simSeed, rules: [...pairedRules.entries()] },
        context: { fights, crates, hours: simHours, communityBuffs, labyrinthCombatBuffs },
    };
}

/**
 * What a set of upgrades is worth bought *together*.
 *
 * Every row in the table was measured on its own against the same baseline, and
 * that is the right way to rank them — but it is the wrong way to add them up.
 * Two upgrades that both rescue the same failing room each get credited with
 * rescuing it, and the sum promises a saving neither the pair nor anything else
 * will deliver. The overlap can only be found by running them together.
 *
 * The same seed and the same trial counts as the analysis it came from, so the
 * combined figure is comparable with the individual ones rather than being a
 * fresh sample that differs for its own reasons.
 *
 * @param {Object} params - `{ picks, baseline, pairing, context }` from an
 *   all-fights analysis, where `picks` are the results to install together
 * @param {Function} onProgress - Called with { current, total, description }
 * @param {Object} [options] - { abortSignal }
 * @returns {Promise<Object>} `{ fights, expectedAttempts, attemptsDelta,
 *   summedDelta, overlap }` — overlap is how much of the promised saving the
 *   upgrades take from each other
 */
export async function runLabyrinthCombinationCheck(params, onProgress, options = {}) {
    const { picks, baseline, pairing, context } = params;
    const { abortSignal } = options;
    const gameData = buildGameDataPayload();
    if (!gameData) throw new Error('No game data available');
    if (!picks?.length || !baseline?.fights?.length) throw new Error('Nothing to check');

    const { fights, crates, hours, communityBuffs, labyrinthCombatBuffs = [] } = context || {};
    const zoneHrid =
        Object.keys(gameData.actionDetailMap).find((k) => k.includes('/actions/combat/')) || '/actions/combat/fly';
    const rules = new Map(pairing?.rules || []);
    const total = fights.length;
    let current = 0;

    const fightResults = [];
    for (let i = 0; i < fights.length; i++) {
        if (abortSignal?.()) return null;
        const fight = fights[i];
        onProgress?.({ current, total, description: `Together: ${fight.monsterName}` });

        // Every pick that belongs in this loadout goes on at once — that is the
        // whole question. Two picks for the same slot are not both worn: the
        // room wears whichever of them is better *here*, which is exactly how
        // the plan valued the second one.
        const bySlot = new Map();
        for (const pick of picks) {
            const forFight = candidateForFight(pick, i);
            if (!candidateAppliesToDTO(forFight, fight.dto, gameData)) continue;
            const key = conflictKey(forFight);
            const standing = bySlot.get(key);
            const gain = pick.fights?.[i]?.winRateDelta ?? 0;
            if (!standing || gain > standing.gain) bySlot.set(key, { pick, gain });
        }

        let dto = fight.dto;
        const installed = [];
        for (const { pick } of bySlot.values()) {
            // Re-checked against the loadout as it now stands: a swap can fill a
            // hand that was empty when the picks were chosen
            const forFight = candidateForFight(pick, i);
            if (!candidateAppliesToDTO(forFight, dto, gameData)) continue;
            dto = applyCandidateToDTO(dto, forFight, gameData);
            installed.push(pick.candidate.description);
        }

        const rule = rules.get(i) || null;
        const simResult = await runLabyrinthSimulation({
            gameData,
            playerDTOs: [dto],
            zoneHrid,
            monsterHrid: fight.monsterHrid,
            roomLevel: fight.roomLevel,
            crates,
            hours: rule ? hours * PAIRED_TIME_HEADROOM : hours,
            precision: rule,
            communityBuffs,
            labyrinthCombatBuffs,
            seed: deriveSeed(pairing?.seed ?? null, i),
        });
        const attempts = simResult.labyAttemptCount || 1;
        const winRate = (simResult.encounters || 0) / attempts;

        fightResults.push({
            monsterHrid: fight.monsterHrid,
            monsterName: fight.monsterName,
            roomLevel: fight.roomLevel,
            loadoutName: fight.loadoutName,
            winRate,
            trials: attempts,
            winRateDelta: winRate - (baseline.fights[i]?.winRate ?? 0),
            installed,
        });
        current++;
    }

    const expectedAttempts = fightResults.reduce((sum, f) => sum + expectedFightAttempts(f.winRate), 0);
    const attemptsDelta = expectedAttempts - baseline.expectedAttempts;
    const summedDelta = picks.reduce((sum, pick) => sum + pick.attemptsDelta, 0);

    return {
        fights: fightResults,
        expectedAttempts,
        attemptsDelta,
        summedDelta,
        // Positive means the set delivers less than the parts promised, which is
        // the usual direction: two fixes for one room cannot both be the fix
        overlap: attemptsDelta - summedDelta,
        noise: attemptsNoise(fightResults, baseline.fights),
    };
}

// ─── Editor-Based Skilling Analysis ──────────────────────────────────────────

const SKILLING_DTO_KEYS = {
    '/skills/woodcutting': 'woodcuttingLevel',
    '/skills/foraging': 'foragingLevel',
    '/skills/milking': 'milkingLevel',
    '/skills/cooking': 'cookingLevel',
    '/skills/brewing': 'brewingLevel',
    '/skills/cheesesmithing': 'cheesesmithingLevel',
    '/skills/crafting': 'craftingLevel',
    '/skills/tailoring': 'tailoringLevel',
    '/skills/alchemy': 'alchemyLevel',
    '/skills/enhancing': 'enhancingLevel',
};

/**
 * Overrides for one skill, including the guild shrine levels the editor is set to.
 *
 * `getSkillingMetricsFromOverrides` otherwise reads the character's live guild
 * buffs straight off the data manager, which is right until the editor is asking
 * "what if this shrine were a level higher" — then the live read would quietly
 * hold every candidate at the current level. Passing the levels rather than
 * finished buffs lets it keep the server's own numbers for every shrine that has
 * not been touched.
 *
 * @param {Object} editorState - `{ equipment, houseRooms, tokenUpgrades, communityBuffLevels }`
 * @param {Object} editorDTO - The editor's player, for its shrine levels
 * @param {string} actionTypeHrid - e.g. '/action_types/woodcutting'
 * @param {string[]} crateHrids - Selected crate HRIDs
 * @param {Object} gameData - From buildGameDataPayload()
 * @returns {Object} Overrides for getSkillingMetricsFromOverrides()
 */
function skillingOverrides(editorState, editorDTO, actionTypeHrid, crateHrids, gameData) {
    const overrides = { ...buildOverridesForSkill(editorState, actionTypeHrid, crateHrids, gameData) };
    if (editorDTO?.guildShrineLevels) overrides.guildShrineLevels = editorDTO.guildShrineLevels;
    return overrides;
}

/**
 * Compute per-skill clear results from editor state.
 * @param {number} roomLevel
 * @param {Object} editorDTO - Player DTO from editor
 * @param {string[]} crateHrids - Selected crate HRIDs
 * @param {Object} gameData - From buildGameDataPayload()
 * @param {Object} [skillEquipmentMap] - Per-skill equipment overrides { '/skills/X': { slot: { hrid, enhancementLevel } } }
 * @returns {Array<Object>} Per-skill results with skill name, clear chance, etc.
 */
export function computeSkillingClearRatesFromEditor(
    roomLevel,
    editorDTO,
    crateHrids,
    gameData,
    skillEquipmentMap = {}
) {
    const results = [];

    for (const skillHrid of LABYRINTH_SKILLS) {
        const skillId = skillHrid.replace('/skills/', '');
        const skillName = skillId.charAt(0).toUpperCase() + skillId.slice(1);
        const dtoKey = SKILLING_DTO_KEYS[skillHrid];
        const baseLevel = editorDTO[dtoKey] || 1;

        const skillRoomLevel = resolveSkillRoomLevel(roomLevel, skillHrid);
        if (skillRoomLevel <= 0) {
            results.push({
                clearChance: 0,
                expectedSeconds: Infinity,
                skipped: true,
                roomLevel: 0,
                baseLevel,
                effectiveLevel: baseLevel,
                successChance: 0,
                attempts: 0,
                skillHrid,
                skillId,
                skillName,
            });
            continue;
        }

        const actionTypeHrid = `/action_types/${skillId}`;
        const editorState = {
            equipment: skillEquipmentMap[skillHrid] || editorDTO.equipment,
            houseRooms: editorDTO.houseRooms,
            tokenUpgrades: editorDTO.tokenUpgrades,
            communityBuffLevels: editorDTO.communityBuffLevels,
            // A skill with its own loadout uses that loadout's talismans (an empty set included); the rest, the live ones
            talismans: editorDTO.skillTalismans?.[skillHrid] ?? editorDTO.talismans,
        };

        const overrides = skillingOverrides(editorState, editorDTO, actionTypeHrid, crateHrids, gameData);
        const metrics = (labyrinthClearRate() || bundledLabyrinthClearRate).getSkillingMetricsFromOverrides(
            skillId,
            actionTypeHrid,
            overrides
        );

        let result;
        if (skillHrid === '/skills/enhancing') {
            result = (labyrinthClearRate() || bundledLabyrinthClearRate).computeEnhancingClearWithParams(
                metrics,
                baseLevel,
                skillRoomLevel
            );
        } else {
            result = (labyrinthClearRate() || bundledLabyrinthClearRate).computeSkillingClearWithParams(
                metrics,
                baseLevel,
                skillRoomLevel
            );
        }
        result.skillHrid = skillHrid;
        result.skillId = skillId;
        result.skillName = skillName;
        result.roomLevel = skillRoomLevel;
        results.push(result);
    }

    return results;
}

/**
 * Compute average skilling clear rate from editor state.
 * @param {number} roomLevel
 * @param {Object} editorDTO - Player DTO from editor
 * @param {string[]} crateHrids - Selected crate HRIDs
 * @param {Object} gameData - From buildGameDataPayload()
 * @param {Object} [options]
 * @param {Object} [options.metricOverride] - { key, delta } to add to one metric across all skills
 * @param {Object} [options.skillEquipmentMap] - Per-skill equipment overrides
 * @returns {number} Average clear rate (0-1)
 */
/**
 * Resolve the room level for a skill: roomLevel may be a single number or a
 * per-skill map { [skillHrid]: level } built from the automation skip levels.
 * @param {number|Object} roomLevel
 * @param {string} skillHrid
 * @returns {number} Room level (0 = skill is skipped)
 */
function resolveSkillRoomLevel(roomLevel, skillHrid) {
    if (roomLevel && typeof roomLevel === 'object') {
        return Math.max(0, Math.floor(Number(roomLevel[skillHrid]) || 0));
    }
    return Math.max(0, Math.floor(Number(roomLevel) || 0));
}

function computeAverageSkillingClearRateFromEditor(roomLevel, editorDTO, crateHrids, gameData, options = {}) {
    const { metricOverride = null, skillEquipmentMap = {}, targetSkill = null } = options;

    let total = 0;
    let count = 0;

    const skillsToEval = targetSkill ? [targetSkill] : LABYRINTH_SKILLS;

    for (const skillHrid of skillsToEval) {
        const skillRoomLevel = resolveSkillRoomLevel(roomLevel, skillHrid);
        if (skillRoomLevel <= 0) continue; // Skill room is skipped

        const skillId = skillHrid.replace('/skills/', '');
        const actionTypeHrid = `/action_types/${skillId}`;
        const dtoKey = SKILLING_DTO_KEYS[skillHrid];
        const baseLevel = editorDTO[dtoKey] || 1;

        const editorState = {
            equipment: skillEquipmentMap[skillHrid] || editorDTO.equipment,
            houseRooms: editorDTO.houseRooms,
            tokenUpgrades: editorDTO.tokenUpgrades,
            communityBuffLevels: editorDTO.communityBuffLevels,
            // A skill with its own loadout uses that loadout's talismans (an empty set included); the rest, the live ones
            talismans: editorDTO.skillTalismans?.[skillHrid] ?? editorDTO.talismans,
        };

        const overrides = skillingOverrides(editorState, editorDTO, actionTypeHrid, crateHrids, gameData);
        const metrics = (labyrinthClearRate() || bundledLabyrinthClearRate).getSkillingMetricsFromOverrides(
            skillId,
            actionTypeHrid,
            overrides
        );

        if (metricOverride) {
            metrics[metricOverride.key] = (metrics[metricOverride.key] || 0) + metricOverride.delta;
        }

        let clearChance;
        if (skillHrid === '/skills/enhancing') {
            clearChance = (labyrinthClearRate() || bundledLabyrinthClearRate).computeEnhancingClearWithParams(
                metrics,
                baseLevel,
                skillRoomLevel
            ).clearChance;
        } else {
            clearChance = (labyrinthClearRate() || bundledLabyrinthClearRate).computeSkillingClearWithParams(
                metrics,
                baseLevel,
                skillRoomLevel
            ).clearChance;
        }

        total += clearChance;
        count++;
    }

    return count > 0 ? total / count : 0;
}

/**
 * Average XP a cleared skilling room awards, across the rooms being run.
 *
 * Enhancing rooms used to be skipped here, because
 * `computeEnhancingClearWithParams` reported no `xpPerRoom` and averaging a
 * zero in would have understated every other room. It reports one now, so the
 * skip has become the bug it was guarding against: an enhancing room in the run
 * contributed nothing to the XP metric, and the Experience token and shrine
 * rows — which are ranked on exactly this number — were valued as though a
 * tenth of the run awarded no experience.
 * @param {number|Object} roomLevel - One level, or a per-skill map
 * @param {Object} editorDTO - Player DTO from editor
 * @param {string[]} crateHrids - Selected crate HRIDs
 * @param {Object} gameData - From buildGameDataPayload()
 * @param {Object} [options] - { skillEquipmentMap, targetSkill }
 * @returns {number} Average XP per room (0 when no room qualifies)
 */
function computeAverageSkillingXpPerRoomFromEditor(roomLevel, editorDTO, crateHrids, gameData, options = {}) {
    const { skillEquipmentMap = {}, targetSkill = null } = options;

    let total = 0;
    let count = 0;

    const skillsToEval = targetSkill ? [targetSkill] : LABYRINTH_SKILLS;

    for (const skillHrid of skillsToEval) {
        const skillRoomLevel = resolveSkillRoomLevel(roomLevel, skillHrid);
        if (skillRoomLevel <= 0) continue;

        const skillId = skillHrid.replace('/skills/', '');
        const actionTypeHrid = `/action_types/${skillId}`;
        const dtoKey = SKILLING_DTO_KEYS[skillHrid];
        const baseLevel = editorDTO[dtoKey] || 1;

        const editorState = {
            equipment: skillEquipmentMap[skillHrid] || editorDTO.equipment,
            houseRooms: editorDTO.houseRooms,
            tokenUpgrades: editorDTO.tokenUpgrades,
            communityBuffLevels: editorDTO.communityBuffLevels,
            // A skill with its own loadout uses that loadout's talismans (an empty set included); the rest, the live ones
            talismans: editorDTO.skillTalismans?.[skillHrid] ?? editorDTO.talismans,
        };

        const overrides = skillingOverrides(editorState, editorDTO, actionTypeHrid, crateHrids, gameData);
        const metrics = (labyrinthClearRate() || bundledLabyrinthClearRate).getSkillingMetricsFromOverrides(
            skillId,
            actionTypeHrid,
            overrides
        );
        // Enhancing clears on its own model, and now reports XP from it
        const result =
            skillHrid === '/skills/enhancing'
                ? (labyrinthClearRate() || bundledLabyrinthClearRate).computeEnhancingClearWithParams(
                      metrics,
                      baseLevel,
                      skillRoomLevel
                  )
                : (labyrinthClearRate() || bundledLabyrinthClearRate).computeSkillingClearWithParams(
                      metrics,
                      baseLevel,
                      skillRoomLevel
                  );

        total += result.xpPerRoom || 0;
        count++;
    }

    return count > 0 ? total / count : 0;
}

/**
 * Generate labyrinth buff candidates from editor token upgrade levels.
 *
 * The Experience token comes along despite not being category 'skilling'. It
 * buys no clear rate at all — every other row here is ranked by that — so it
 * used to fall out of both filters and never appear anywhere, which read as
 * "not worth buying" rather than "measured against the wrong yardstick". Its
 * rows are scored on XP per room instead.
 * @param {Object} tokenUpgrades - { speed, efficiency, success, doubleProgress, experience }
 * @returns {Array} Buff candidates with type 'labyrinth_buff'
 */
export function generateLabyrinthBuffCandidatesFromEditor(tokenUpgrades) {
    const skillingDefs = LABYRINTH_BUFF_DEFS.filter((d) => d.category === 'skilling' || d.category === 'experience');
    const editorKeyMap = {
        labyrinthSkillActionSpeedLevel: 'speed',
        labyrinthSkillingEfficiencyLevel: 'efficiency',
        labyrinthSkillingSuccessLevel: 'success',
        labyrinthSkillingDoubleProgressLevel: 'doubleProgress',
        labyrinthExperienceLevel: 'experience',
    };

    const candidates = [];
    for (const def of skillingDefs) {
        const editorKey = editorKeyMap[def.key];
        const currentLevel = Math.max(0, Math.floor(Number(tokenUpgrades?.[editorKey]) || 0));
        if (currentLevel >= def.maxLevel) continue;

        candidates.push({
            type: 'labyrinth_buff',
            category: def.category,
            buffKey: def.key,
            editorKey,
            currentLevel,
            step: def.step,
            tokenCost: def.tokenCost * (currentLevel + 1),
            description: `${def.name} Lv${currentLevel}\u2192${currentLevel + 1}`,
            metric: def.metric,
        });
    }
    return candidates;
}

/** Noncombat stat keys the skilling clear-rate model reads, by suffix. */
const CLEAR_RATE_STAT_SUFFIX = /(Speed|Efficiency|Success)$/;

/**
 * Whether enhancing this item can move the skilling clear-rate metric at all.
 *
 * The escalation loop in `runSkillingUpgradeAnalysis` raises a candidate's
 * target level one step at a time until the clear rate moves, which assumes the
 * item carries a stat the clear-rate model can see — speed, efficiency, success
 * or gathering quantity (see `skilling-sim-helpers.js`, which builds the metric
 * from exactly those four equipment parses). An item whose noncombat stats are
 * all invisible to that model — a Philosopher's accessory carries only
 * experience — can never move it at any level, and the loop walked such
 * candidates all the way to +20, requoting the row at a cost twenty levels
 * deep for a delta that stayed zero.
 *
 * Base stats and enhancement bonuses both count: a piece whose base is zero can
 * still grow a measurable stat as it is enhanced.
 *
 * @param {Object} itemDetails - `itemDetailMap` entry for the candidate's upgrade item
 * @returns {boolean} Whether raising its enhancement level could change clear rate
 */
export function canMoveSkillingClearRate(itemDetails) {
    const detail = itemDetails?.equipmentDetail;
    for (const stats of [detail?.noncombatStats, detail?.noncombatEnhancementBonuses]) {
        for (const [key, value] of Object.entries(stats || {})) {
            if (!(value > 0)) continue;
            if (CLEAR_RATE_STAT_SUFFIX.test(key) || key === 'gatheringQuantity') return true;
        }
    }
    return false;
}

/**
 * Generate skilling equipment enhancement candidates from editor equipment.
 * Considers per-skill equipment overrides to find all unique items that need
 * upgrading. When targetSkill is set, only the gear actually worn for that
 * skill's room (its loadout override, or the base equipment) is considered.
 * @param {Object} editorDTO - Player DTO from editor
 * @param {Object} gameData - From buildGameDataPayload()
 * Every candidate carries a `costDetail` beside its `cost`, so a Skilling row can
 * be expanded into what it is actually buying the way a combat row can. Without
 * it the Gear Upgrades table had a Cost column and no way to ask what the number
 * was made of — including the rows where the answer is "nothing, the market has
 * no listing" and the rows priced as the new piece alone because the combat gear
 * they replace is kept.
 *
 * @param {Object} [skillEquipmentMap] - Per-skill equipment overrides
 * @param {string|null} [targetSkill] - Skill HRID to restrict candidates to
 * @returns {Array} Enhancement candidates with gold cost and `costDetail`
 */
export function generateSkillingEquipmentCandidates(editorDTO, gameData, skillEquipmentMap = {}, targetSkill = null) {
    const itemDetailMap = gameData.itemDetailMap || {};
    const candidates = [];
    const seen = new Set();

    let equipmentSets;
    if (targetSkill) {
        equipmentSets = [skillEquipmentMap[targetSkill] || editorDTO.equipment || {}];
    } else {
        equipmentSets = [editorDTO.equipment || {}];
        for (const skillEquip of Object.values(skillEquipmentMap)) {
            if (skillEquip) equipmentSets.push(skillEquip);
        }
    }

    for (const equipment of equipmentSets) {
        for (const [slot, equip] of Object.entries(equipment)) {
            if (!equip?.hrid) continue;
            if (slot === '/equipment_types/trinket' || slot === '/equipment_types/charm') continue;
            const dedupKey = `${slot}:${equip.hrid}:${equip.enhancementLevel || 0}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);

            const itemDetails = itemDetailMap[equip.hrid];
            if (!itemDetails?.equipmentDetail?.noncombatStats) continue;

            const hasNoncombat = Object.values(itemDetails.equipmentDetail.noncombatStats).some((v) => v > 0);
            if (!hasNoncombat) continue;

            const currentLevel = equip.enhancementLevel || 0;
            const nextBP = getNextBreakpoint(currentLevel, slot, equip.hrid);
            if (!nextBP) continue;

            const itemName = itemDetails.name || equip.hrid.split('/').pop();
            const candidate = {
                slot,
                currentHrid: equip.hrid,
                currentLevel,
                upgradeHrid: equip.hrid,
                upgradeLevel: nextBP,
                description: `${itemName} +${currentLevel} \u2192 +${nextBP}`,
                type: 'enhancement',
            };
            candidate.cost = calculateUpgradeCost(candidate, gameData);
            candidate.costDetail = explainLabCandidateCost(candidate, gameData);
            candidates.push(candidate);
        }

        // Philosopher's accessories at +5, even when the worn jewelry is
        // enhanced higher — same reasoning as the combat advisor
        const philoCandidates = [];
        addPhiloAccessoryCandidates({ equipment }, gameData, philoCandidates);
        for (const candidate of philoCandidates) {
            // Enhancement level is part of the key, same as the ordinary
            // candidates above: two skill loadouts can wear the same jewelry
            // item at different levels, and application matches on the exact
            // (hrid, enhancementLevel) pair (see applyToEquipment's
            // isTheSameItem) — omitting the level here let the philo candidate
            // for one loadout's level silently swallow the other's.
            const dedupKey = `philo:${candidate.slot}:${candidate.upgradeHrid}:${candidate.currentHrid}:${candidate.currentLevel}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            candidate.cost = calculateUpgradeCost(candidate, gameData);
            candidate.costDetail = explainLabCandidateCost(candidate, gameData);
            candidates.push(candidate);
        }
    }

    // Gear you are not wearing — the celestial tool and the skill's outfit,
    // which the loop above can never reach because it only ever enhances what is
    // already on. Each one belongs to one skill and is applied to that skill
    // alone: a Milking outfit does nothing in a Crafting room, and a candidate
    // with no skill on it would be applied to every room and appear to help.
    // Every labyrinth skill, not just the ones with a loadout assigned: a skill
    // with no loadout of its own still runs a room, in the base kit, and is
    // exactly the skill most likely to be missing its tool
    const levels = new Map((dataManager.getSkills?.() || []).map((skill) => [skill.skillHrid, skill.level]));
    for (const skill of targetSkill ? [targetSkill] : LABYRINTH_SKILLS) {
        const forSkill = bestGearForSkill({
            skill,
            equipment: skillEquipmentMap[skill] || editorDTO.equipment || {},
            itemDetailMap,
            levels,
        });
        for (const candidate of forSkill) {
            const dedupKey = `gear:${skill}:${candidate.slot}:${candidate.upgradeHrid}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            candidate.cost = calculateUpgradeCost(candidate, gameData);
            // `explainLabCandidateCost` rather than `explainUpgradeCost`: a
            // skilling piece replacing combat armour records the armour as kept,
            // and the kept-gear note is the whole explanation for a cost that
            // looks too high
            candidate.costDetail = explainLabCandidateCost(candidate, gameData);
            candidates.push(candidate);
        }
    }

    return candidates;
}

/**
 * Whether an upgrade is even about this loadout.
 *
 * The all-fights analysis pools candidates from every fight and then measures
 * each against every fight, which is right for a combat level — one number the
 * whole character carries — and wrong for a piece of gear. A sword upgrade
 * generated from the melee loadout, installed into the magic loadout, replaces
 * the staff with a sword: not an upgrade, a costume change, and it comes back as
 * a large negative that drags the aggregate for every room the buyer would never
 * have applied it to.
 *
 * The honest answer for a room the piece does not belong to is that nothing
 * happens there, which is also the cheap one — no simulation is needed to work
 * out that a fight is unchanged.
 *
 * @param {Object} candidate - From `generateCandidates`
 * @param {Object} dto - The loadout a fight is assigned
 * @returns {boolean} Whether applying it to this loadout means anything
 */
export function candidateAppliesToDTO(candidate, dto, gameData = null) {
    if (!candidate || !dto) return false;

    // Only the Lab asks this, and a Labyrinth fight runs no drink slot and no combat scroll (see `labCanUse`)
    if (!labCanUse(candidate)) return false;

    if (isTalismanCandidate(candidate)) return Boolean(talismanForDTO(candidate, dto, gameData));

    // The character's own, wherever they are worn: skills, rooms, shrine levels
    // and community buffs are not held in a loadout and change every fight at
    // once. A community buff is not on the loadout at all — it is an argument to
    // the simulation — so falling through to the equipment test below asked
    // whether a loadout was wearing `community_buff|comExp` and answered no.
    if (
        candidate.type === 'combat_level' ||
        candidate.type === 'house' ||
        candidate.type === 'guild_shrine' ||
        candidate.type === 'community_buff'
    ) {
        return true;
    }

    if (candidate.checkedAbility) return checkedAbilityAppliesToDTO(candidate, dto, gameData);

    if (candidate.slot?.startsWith('ability_')) {
        const abilities = dto.abilities || [];
        if (candidate.type === 'ability_level') {
            // Only where it is actually cast — levelling an ability this
            // loadout does not slot changes nothing about the fight
            return abilities.some(
                (ability) => ability?.hrid === candidate.upgradeHrid && (ability.level || 0) < candidate.upgradeLevel
            );
        }
        // A swap that names the ability it replaces is only about the loadouts
        // that cast it. This is what keeps a multi-fight swap run finite and
        // honest at the same time: "Smack → Quick Strike" measured against a
        // loadout that has never slotted Smack is measuring a different change
        // from the one the row describes, and the row would carry the average of
        // the two. It is also most of the arithmetic — a swap generated from one
        // room's loadout reaches the handful of rooms sharing that ability
        // rather than every room in the labyrinth.
        if (candidate.replacesHrid) {
            if (abilities.some((ability) => ability?.hrid === candidate.upgradeHrid)) return false;
            return abilities.some((ability) => ability?.hrid === candidate.replacesHrid);
        }
        // A swap that fills a free slot rather than replacing anything. The slot
        // number on it belongs to the loadout it was generated from, so what is
        // asked here is whether *this* loadout has one going spare — a loadout
        // with a full bar would have the newcomer written over an ability it
        // chose on purpose, which is a different change from the one the row
        // names.
        if (candidate.fillsFreeSlot) {
            if (abilities.some((ability) => ability?.hrid === candidate.upgradeHrid)) return false;
            return freeAbilitySlot(abilities, candidate.slot) >= 0;
        }
        // A hand-built swap that names no such ability — a row about filling a
        // slot rather than replacing one thing with another — brings its own, so
        // it applies unless this loadout is already running it at least that high
        const slotIdx = parseInt(candidate.slot.split('_')[1]);
        const existing = abilities[slotIdx];
        return !(existing?.hrid === candidate.upgradeHrid && (existing.level || 0) >= candidate.upgradeLevel);
    }

    const equipment = dto.equipment || {};

    // A swap the player typed in rather than one the generator proposed: the
    // generator's "would this be an upgrade here" tests do not apply, because
    // the question being asked is "what happens if this goes in the slot"
    if (candidate.checkedSwap) return checkedSwapAppliesToDTO(candidate, dto, gameData);

    // The forced labyrinth armor sets are one purchase every loadout can wear,
    // so unlike a tier candidate they are not tied to the piece they displaced
    // in the room they were generated for — a Royal Fire set bought for the
    // Mimic is worn in every room whose loadout would rather have it. What it
    // replaces is answered per room by `replacedIn`.
    if (candidate.labArmor) {
        // Except when the set comes with a weapon: that variant exists to fix
        // one loadout's unused element, and installing it in a loadout swinging
        // something else is the costume change all over again. Each loadout with
        // the same problem generates its own, so nothing is lost by being strict.
        const weapon = candidate.labArmorWeapon;
        if (weapon && (equipment[weapon.slot]?.hrid || null) !== weapon.hrid) return false;
        // Never trades a better copy this loadout wears (its ★, or the item at a higher level) for a worse one
        if (
            Object.entries(candidate.addedSlots || {}).some(([slot, piece]) => wornBeatsOffered(equipment[slot], piece))
        ) {
            return false;
        }
        return !Object.entries(candidate.addedSlots || {}).every(
            ([slot, piece]) =>
                equipment[slot]?.hrid === piece.hrid &&
                (equipment[slot]?.enhancementLevel || 0) >= (piece.enhancementLevel || 0)
        );
    }

    if (candidate.type === 'cross_slot') {
        const removed = candidate.removedItems || (candidate.currentHrid ? [{ hrid: candidate.currentHrid }] : []);
        // A swap that empties nothing is filling empty slots, so it only
        // applies where they are in fact empty
        if (!removed.length) return Object.keys(candidate.addedSlots || {}).every((slot) => !equipment[slot]);
        return removed.every((item) => Object.values(equipment).some((worn) => worn?.hrid === item.hrid));
    }

    const worn = equipment[candidate.slot];
    // A bare slot is only bare in the loadouts where it is bare
    if (!candidate.currentHrid) return !worn?.hrid;

    // A Philosopher's accessory is a strict superset of every other piece in
    // its slot — the maintainer's ruling, 2026-08-30: always offer it where the
    // slot is worn, never gate it behind the style/role substitution
    // heuristics (which read the all-style Necklace as melee and refused it to
    // a speed-necklace loadout). Only already wearing it at least that high
    // says no.
    if (candidate.upgradeHrid?.startsWith(PHILO_HRID_PREFIX) && JEWELRY_SLOTS.has(candidate.slot)) {
        if (!worn?.hrid) return false;
        if (worn.hrid === candidate.upgradeHrid) {
            return (worn.enhancementLevel || 0) < (candidate.upgradeLevel || 0);
        }
        return true;
    }

    // Enhancing is about one particular item: it helps the loadouts wearing
    // *that* item and nobody else, and not once it is already at the target
    if (candidate.upgradeHrid === candidate.currentHrid) {
        if (worn?.hrid !== candidate.currentHrid) return false;
        return (worn.enhancementLevel || 0) < (candidate.upgradeLevel || 0);
    }

    return tierAppliesToWorn(candidate, worn, equipment, gameData);
}

/**
 * Every style family an item has offensive stats in.
 *
 * `styleFamilyOfStats` collapses an item to its single strongest family, which
 * misreads an all-style piece (a Philosopher's Necklace carries melee, ranged and
 * magic stats alike). A family counts when its stats are at least a tenth of the
 * strongest family's, so a stray trace of another style is not a second style.
 *
 * @param {Object|undefined} combatStats - `equipmentDetail.combatStats`
 * @returns {Set<string>} Any of `melee`, `ranged`, `magic`; empty for a piece with no offensive stats
 */
function styleFamiliesOfStats(combatStats) {
    const stats = combatStats || {};
    const sum = (keys) => keys.reduce((total, key) => total + (stats[key] || 0), 0);
    const amplify = sum(['fireAmplify', 'natureAmplify', 'waterAmplify']);
    const totals = {
        melee: sum(['stabDamage', 'slashDamage', 'smashDamage', 'stabAccuracy', 'slashAccuracy', 'smashAccuracy']),
        ranged: sum(['rangedDamage', 'rangedAccuracy']),
        magic: sum(['magicDamage', 'magicAccuracy']) + amplify,
    };
    const top = Math.max(...Object.values(totals));
    if (!(top > 0)) return new Set();
    return new Set(
        Object.entries(totals)
            .filter(([, total]) => total >= top * 0.1)
            .map(([family]) => family)
    );
}

/**
 * Whether a swap the player chose by hand reaches a loadout.
 *
 * The item goes into its own equipment slot in every loadout that has a use for
 * it. It does not reach a loadout when:
 * - the slot cannot be filled there, because the hands are arranged the other
 *   way (a two-hander against a main hand, or either hand against a two-hander) -
 *   trading between the two is a cross-slot swap, not this;
 * - the loadout already wears that item at the level asked for or higher;
 * - the item carries no combat stats at all, so nothing in a fight can feel it;
 * - the item's offensive stats serve another style than the loadout's weapon
 *   (a bow in a staff loadout is a costume change, not an upgrade). Items with no
 *   offensive stats go everywhere. `candidate.allLoadouts` waives this test.
 *
 * @param {Object} candidate - `{ slot, upgradeHrid, upgradeLevel }`
 * @param {Object} dto - The loadout
 * @param {Object|null} gameData - For item stats
 * @returns {boolean}
 */
export function checkedSwapAppliesToDTO(candidate, dto, gameData) {
    if (!candidate?.slot || !candidate.upgradeHrid || !dto) return false;
    const equipment = dto.equipment || {};
    const slot = candidate.slot;
    if (equipment[TWO_HAND_SLOT]?.hrid && (slot === MAIN_HAND_SLOT || slot === OFF_HAND_SLOT)) return false;
    // A two-hander needs both hands free: either one-hand slot occupied is a conflict
    if ((equipment[MAIN_HAND_SLOT]?.hrid || equipment[OFF_HAND_SLOT]?.hrid) && slot === TWO_HAND_SLOT) return false;

    const worn = equipment[slot];
    const details = gameData?.itemDetailMap;
    const upgrade = details?.[candidate.upgradeHrid];
    if (!upgrade) return false;
    // Before the same-item shortcut below: a higher level of a worn skilling
    // tool is still a piece no fight can feel
    if (!hasCombatStats(upgrade) && !isCharmItem(upgrade)) return false;
    if (worn?.hrid === candidate.upgradeHrid) return (worn.enhancementLevel || 0) < (candidate.upgradeLevel || 0);

    // "All loadouts" forces every loadout with the slot; the hand rules and the
    // item having combat stats at all still hold
    if (candidate.allLoadouts) return true;

    // Relevance by the item's own offensive stats. A piece whose stats serve one
    // style (a Quiver is ranged, a Magician's Hat is magic, a Sinister Cape is
    // melee) goes only into loadouts of that style; one with no offensive stats
    // (armor or evasion only) goes everywhere, and so does any piece in a
    // loadout with no weapon to read a style from.
    // The Philosopher's accessories are a strict superset in their slot (the
    // maintainer's ruling that `candidateAppliesToDTO` already honors): never
    // gated on style
    if (candidate.upgradeHrid.startsWith(PHILO_HRID_PREFIX) && JEWELRY_SLOTS.has(slot)) return true;
    const itemStyles = styleFamiliesOfStats(upgrade.equipmentDetail?.combatStats);
    if (!itemStyles.size) return true;
    const loadoutStyle = getWeaponStyleFamily(dto, gameData);
    return loadoutStyle === 'defensive' || itemStyles.has(loadoutStyle);
}

/**
 * The ability bar index a hand-checked ability would go into when the bar has a
 * free slot for it. The special slot (0) holds only special abilities (auras) and
 * the rest only ordinary ones, the rule the swap generator follows.
 * @param {Array} abilities - A loadout's ability bar
 * @param {boolean} special - Whether the ability is a special (slot 0) ability
 * @returns {number} Index, or -1 when the bar has none free for it
 */
function freeSlotForAbility(abilities, special) {
    if (special) return abilities.length > 0 && !abilities[0] ? 0 : -1;
    return abilities.findIndex((ability, index) => index > 0 && !ability);
}

/**
 * Whether a hand-checked ability option reaches a loadout.
 *
 * A checked ability is built as one option per way it could go onto a bar: in
 * place of one named ability (`replacesHrid`), into a free slot
 * (`fillsFreeSlot`), or as a level-up of the copy already equipped below the
 * level (`levelUp`). An option reaches a loadout when that way is open there. A
 * loadout already casting the ability at the level asked for or higher is reached
 * by no option. Slot kind is honored: a special ability only ever replaces or
 * fills slot 0, an ordinary one never does.
 *
 * @param {Object} candidate - `{ upgradeHrid, upgradeLevel, specialAbility, replacesHrid?, fillsFreeSlot?, levelUp? }`
 * @param {Object} dto - The loadout
 * @param {Object|null} [gameData] - For the ability's slot kind and style
 * @returns {boolean}
 */
export function checkedAbilityAppliesToDTO(candidate, dto, gameData = null) {
    if (candidate?.abilityOrder) {
        if (!dto) return false;
        // A re-ordering is about loadouts casting exactly this set of ordinary abilities, in another order
        const current = (dto.abilities || [])
            .slice(1)
            .filter(Boolean)
            .map((ability) => ability.hrid);
        return (
            current.length === candidate.order.length &&
            [...current].sort().join('|') === [...candidate.order].sort().join('|') &&
            // A "keep" candidate reaches the loadouts already in that order, the others the rest
            (current.join('|') === candidate.order.join('|')) === Boolean(candidate.keepCurrent)
        );
    }
    if (!candidate?.upgradeHrid || !dto) return false;
    const abilities = dto.abilities || [];
    const existing = abilities.find((ability) => ability?.hrid === candidate.upgradeHrid);
    if (candidate.levelUp) return Boolean(existing) && (existing.level || 0) < candidate.upgradeLevel;
    if (existing) return false;
    // An ordinary ability goes only into loadouts whose weapon it suits, unless
    // "All loadouts" waived that
    if (!candidate.allLoadouts && gameData && !abilityFitsLoadout(candidate.upgradeHrid, dto, gameData)) return false;
    const special = Boolean(candidate.specialAbility);
    if (candidate.fillsFreeSlot) return freeSlotForAbility(abilities, special) >= 0;
    const index = abilities.findIndex((ability) => ability?.hrid === candidate.replacesHrid);
    return index >= 0 && (special ? index === 0 : index > 0);
}

/**
 * The candidate to apply to one fight of a whole-run row. A folded hand-checked ability row carries the way each
 * loadout takes the ability (`fights[i].option`: its slot, what it replaces, level-up or free slot); the row's own
 * candidate names none, so applying it as it stands changes nothing. Every other row applies its candidate.
 * @param {{candidate: Object, fights?: Array<Object>}} row - A whole-run result row (or a plan pick)
 * @param {number} index - The fight's index
 * @returns {Object} A candidate `candidateAppliesToDTO` and `applyCandidateToDTO` can use for that fight
 */
export function candidateForFight(row, index) {
    const option = row?.fights?.[index]?.option;
    return option ? { ...row.candidate, ...option } : row.candidate;
}

/**
 * Put a hand-checked ability option into a (copied) loadout, at the level asked
 * for. A level-up keeps the equipped copy's triggers; a swap or fill brings the
 * ability in with default triggers.
 * @param {Object} dto - A private copy of the loadout
 * @param {Object} candidate - See `checkedAbilityAppliesToDTO`
 * @returns {Object} The same dto
 */
export function applyCheckedAbilityToDTO(dto, candidate) {
    if (!Array.isArray(dto.abilities)) dto.abilities = [];
    const abilities = dto.abilities;
    if (candidate.abilityOrder) {
        // The same entries (levels and triggers move with their ability) in the new order
        const byHrid = new Map(
            abilities
                .slice(1)
                .filter(Boolean)
                .map((ability) => [ability.hrid, ability])
        );
        for (let i = 1; i < abilities.length; i++) abilities[i] = byHrid.get(candidate.order[i - 1]) || null;
        return dto;
    }
    if (candidate.levelUp) {
        const index = abilities.findIndex((ability) => ability?.hrid === candidate.upgradeHrid);
        if (index >= 0) abilities[index] = { ...abilities[index], level: candidate.upgradeLevel };
        return dto;
    }
    const newcomer = { hrid: candidate.upgradeHrid, level: candidate.upgradeLevel, triggers: null };
    if (candidate.specialAbility) {
        const special = candidate.fillsFreeSlot ? freeSlotForAbility(abilities, true) : 0;
        if (special >= 0) abilities[special] = newcomer;
        return dto;
    }
    // Ordinary slots: the game casts the first ready ability in slot order, so an
    // ability with no cooldown (always ready) must come after every one that has
    // one. The newcomer takes the replaced ability's place, or the end for a fill,
    // and is moved to the nearest position that keeps that rule.
    const zero = new Set(candidate.zeroCooldownHrids || []);
    const sequence = abilities.slice(1).filter(Boolean);
    const at = candidate.fillsFreeSlot ? -1 : sequence.findIndex((ability) => ability.hrid === candidate.replacesHrid);
    if (!candidate.fillsFreeSlot && at < 0) return dto;
    if (at >= 0) sequence[at] = newcomer;
    else sequence.push(newcomer);
    const position = sequence.indexOf(newcomer);
    if (zero.has(newcomer.hrid)) {
        sequence.splice(position, 1);
        sequence.push(newcomer);
    } else {
        const firstZero = sequence.findIndex((ability) => zero.has(ability.hrid));
        if (firstZero >= 0 && firstZero < position) {
            sequence.splice(position, 1);
            sequence.splice(firstZero, 0, newcomer);
        }
    }
    for (let i = 1; i < abilities.length; i++) abilities[i] = sequence[i - 1] || null;
    return dto;
}

/**
 * Whether an ordinary ability suits a loadout's weapon. Special abilities (auras)
 * always do: the style heuristic misreads universal auras.
 * @param {string} abilityHrid - The ability
 * @param {Object} dto - The loadout
 * @param {Object} gameData - Game data payload
 * @returns {boolean}
 */
export function abilityFitsLoadout(abilityHrid, dto, gameData) {
    const detail = gameData?.abilityDetailMap?.[abilityHrid];
    if (!detail || detail.isSpecialAbility) return true;
    const style = getPlayerCombatStyle(dto, gameData);
    return style === 'unknown' || isAbilityCompatible(getAbilityCombatStyle(detail), style);
}

/**
 * Whether buying this piece would improve the slot a loadout has filled.
 *
 * A tier upgrade is one purchase that every loadout can share, and matching on
 * the exact item it replaces was too narrow: a candidate generated from the
 * loadout wearing a Fine Sword was credited for that room alone, while the
 * loadout wearing a Cursed Sword — which the same purchase would also improve —
 * was recorded as untouched. One price, a fraction of the benefit.
 *
 * So the question is not "is this the item I named" but "would this item be an
 * upgrade here": same slot, not a style the loadout does not fight in, and not a
 * step down in tier.
 *
 * @param {Object} candidate - A tier candidate
 * @param {Object|null} worn - What the loadout has in that slot
 * @param {Object|null} gameData - For item levels and styles; without it this
 *   falls back to the exact-item rule rather than guessing
 * @returns {boolean}
 */
function tierAppliesToWorn(candidate, worn, equipment, gameData) {
    // An empty hand is not a free slot when the other one holds a two-hander:
    // installing a sword beside a bow builds a kit the game would never let you
    // wear. Trading between the two is a cross-slot swap, which has its own
    // candidates and prices the trade properly.
    const twoHand = equipment?.['/equipment_types/two_hand'];
    const oneHand = equipment?.['/equipment_types/main_hand'];
    if (twoHand?.hrid && (candidate.slot === MAIN_HAND_SLOT || candidate.slot === OFF_HAND_SLOT)) return false;
    if (oneHand?.hrid && candidate.slot === TWO_HAND_SLOT) return false;

    // Nothing there is improved by anything
    if (!worn?.hrid) return true;
    // Already the piece being bought: only the enhancement could differ
    if (worn.hrid === candidate.upgradeHrid) {
        return (worn.enhancementLevel || 0) < (candidate.upgradeLevel || 0);
    }

    const details = gameData?.itemDetailMap;
    const upgrade = details?.[candidate.upgradeHrid];
    const current = details?.[worn.hrid];
    if (!upgrade || !current) return worn.hrid === candidate.currentHrid;

    // The one lower-tier swap offered for its saving reaches only the loadouts wearing a piece it is the saving for
    if (candidate.saving) {
        const savingBase = WEAPON_SAVING_SWAPS.get(worn.hrid.replace(/_refined$/, ''));
        const expected = savingBase && worn.hrid.endsWith('_refined') ? `${savingBase}_refined` : savingBase;
        return expected === candidate.upgradeHrid;
    }

    // A lower-tier piece is not an upgrade for this room even though it is for
    // the room the candidate came from
    if ((upgrade.itemLevel || 0) < (current.itemLevel || 0)) return false;

    // A weapon from another line is labeled for the loadouts it reaches: a sidegrade row only where the worn weapon
    // is the same tier, and a step-up row only where it is not (that loadout has its own sidegrade row). A ★ of the
    // worn line at the same level is the tier walk's step up and stays one
    if (candidate.slot === MAIN_HAND_SLOT || candidate.slot === TWO_HAND_SLOT) {
        // Another line's weapon is the equivalent of a ★ only as a ★, and of a plain weapon only as a plain one
        if (candidate.crossLine && candidate.upgradeHrid.endsWith('_refined') !== worn.hrid.endsWith('_refined')) {
            return false;
        }
        const sameTier = (upgrade.itemLevel || 0) === (current.itemLevel || 0);
        const sameLine =
            candidate.upgradeHrid.replace(/_refined$/, '') === worn.hrid.replace(/_refined$/, '') ||
            candidate.upgradeHrid.endsWith('_refined');
        if (candidate.sidegrade && !sameTier) return false;
        if (!candidate.sidegrade && sameTier && !sameLine) return false;
        if (weaponStyleGroup(candidate.upgradeHrid, upgrade) !== weaponStyleGroup(worn.hrid, current)) return false;
    }

    const upgradeStats = upgrade.equipmentDetail?.combatStats;
    const currentStats = current.equipmentDetail?.combatStats;
    const upgradeStyle = getItemDamageStyle(upgradeStats);
    const currentStyle = getItemDamageStyle(currentStats);
    // Armour and jewellery have no style of their own, and swapping one in is
    // fair game for any loadout; two *weapons* of different styles are not
    // substitutes, whatever their item levels say
    if (upgradeStyle !== 'unknown' && currentStyle !== 'unknown' && upgradeStyle !== currentStyle) return false;

    // Nor is a damage piece a substitute for a defensive one — the loadout was
    // built around what it is wearing
    const upgradeRole = getItemRole(upgradeStats);
    const currentRole = getItemRole(currentStats);
    if (upgradeRole !== 'unknown' && currentRole !== 'unknown' && upgradeRole !== currentRole) return false;

    return true;
}

/**
 * The same player, with one candidate applied.
 *
 * A deep copy, always: the caller's DTO is the character the panel is showing
 * and a dozen candidates measured against a DTO that kept the last one's change
 * would each be measuring the pile rather than the piece.
 *
 * Shared by the single-fight and all-fights analyses so a candidate means the
 * same thing in both. They diverged once, and a candidate that applies one way
 * in one view and another way in the other is worse than a candidate that does
 * not work at all — only one of those is visible.
 *
 * @param {Object} playerDTO - The player to change
 * @param {Object} candidate - From `generateCandidates`
 * @param {Object|null} [gameData] - Needed by a pooled talisman row, for how many slots the build's belt has
 * @returns {Object} A new DTO
 */
export function applyCandidateToDTO(playerDTO, candidate, gameData = null) {
    const dto = JSON.parse(JSON.stringify(playerDTO));

    if (candidate.checkedAbility) return applyCheckedAbilityToDTO(dto, candidate);

    // Without this branch a talisman row fell through to the equipment write below and was simulated unchanged
    if (isTalismanCandidate(candidate)) return applyTalismanCandidate(dto, candidate, gameData);

    if (candidate.slot?.startsWith('ability_')) {
        // Levelling an ability follows the ability, not the slot number it
        // happened to sit in on the loadout the candidate came from — another
        // loadout can cast the same ability from a different slot, and writing
        // to the index would overwrite whatever that one keeps there
        // A swap follows the ability it replaces for the same reason, and takes
        // that loadout's level for it: the whole rule for a swap is that the
        // newcomer is tried at the level of the one it displaces, and the level
        // the candidate was born with belongs to the loadout it was born from.
        const follows =
            candidate.type === 'ability_level'
                ? candidate.upgradeHrid
                : candidate.type === 'ability_swap'
                  ? candidate.replacesHrid
                  : null;
        const byName = follows ? (dto.abilities || []).findIndex((ability) => ability?.hrid === follows) : -1;
        // A fill goes into whichever slot *this* loadout has spare, for the same
        // reason: the index it was generated with belongs to another bar
        const fillIdx = candidate.fillsFreeSlot ? freeAbilitySlot(dto.abilities || [], candidate.slot) : -1;
        const slotIdx = byName >= 0 ? byName : fillIdx >= 0 ? fillIdx : parseInt(candidate.slot.split('_')[1]);
        const existing = dto.abilities[slotIdx];
        const swapLevel =
            candidate.type === 'ability_swap' && byName >= 0 ? (existing?.level ?? candidate.upgradeLevel) : null;
        dto.abilities[slotIdx] =
            existing?.hrid === candidate.upgradeHrid
                ? // Keep configured triggers when levelling the equipped ability
                  { ...existing, level: candidate.upgradeLevel }
                : { hrid: candidate.upgradeHrid, level: swapLevel ?? candidate.upgradeLevel, triggers: null };
        return dto;
    }

    if (candidate.type === 'combat_level') {
        dto[candidate.skillKey] = candidate.upgradeLevel;
        return dto;
    }

    // A house room, the same way runUpgradeAnalysis applies one inline. Without
    // this branch a house candidate fell through to the equipment write at the
    // bottom and stored the room under an equipment slot named after it: the
    // character was simulated completely unchanged, and every house row came
    // back a confident +0.00%.
    if (candidate.type === 'house') {
        if (!dto.houseRooms) dto.houseRooms = {};
        for (const room of houseRoomsOf(candidate)) dto.houseRooms[room.roomHrid] = room.upgradeLevel;
        return dto;
    }

    if (candidate.type === 'guild_shrine') {
        applyGuildShrineToDTO(dto, candidate);
        return dto;
    }

    if (candidate.type === 'drink') {
        applyDrinkToDTO(dto, candidate);
        return dto;
    }

    // A community buff is not on the character at all — it is an argument to
    // the simulation — so there is nothing here to change
    if (candidate.type === 'community_buff') {
        return dto;
    }

    if (candidate.type === 'scroll') {
        applyScrollToDTO(dto, candidate);
        return dto;
    }

    if (candidate.type === 'cross_slot') {
        for (const slot of candidate.clearedSlots) dto.equipment[slot] = null;
        for (const [slot, item] of Object.entries(candidate.addedSlots)) dto.equipment[slot] = item;
        return dto;
    }

    dto.equipment[candidate.slot] = { hrid: candidate.upgradeHrid, enhancementLevel: candidate.upgradeLevel };
    return dto;
}

/**
 * Put one candidate's item into the equipment it applies to.
 *
 * A candidate carrying a `skillKey` belongs to that skill and goes into that
 * skill's equipment only — a Milking outfit put into every skill's kit would
 * report a gain in rooms it cannot affect. One without a key is an enhancement
 * of gear already worn, which is the same piece wherever it appears, so it is
 * applied everywhere it is found.
 *
 * @param {Object} candidate - The upgrade
 * @param {Object} payload - `{hrid, enhancementLevel}` to install
 * @param {Object} dto - The editor's own player
 * @param {Object} equipMap - Per-skill equipment overrides
 * @param {string|null} targetSkill - The skill being analysed, when only one is
 */
export function applyToEquipment(candidate, payload, dto, equipMap, targetSkill) {
    // One purchase serving several kits: each part goes into the kits it was
    // generated for, at its own level (always the merged row's level)
    if (Array.isArray(candidate.members)) {
        for (const member of candidate.members) {
            const memberPayload = { hrid: member.upgradeHrid, enhancementLevel: member.upgradeLevel };
            applyToEquipment(member, memberPayload, dto, equipMap, targetSkill);
        }
        return;
    }

    const { skillKey, slot, currentHrid, currentLevel = 0 } = candidate;

    if (skillKey) {
        // A skill with no loadout of its own runs in the character's base kit,
        // and writing the piece there would put a Milking outfit into every
        // other skill that shares it. It gets a kit of its own instead, copied
        // from the one it was running, so the change lands on that skill alone.
        if (!equipMap[skillKey]) equipMap[skillKey] = { ...(dto.equipment || {}) };
        // The new piece takes its slot, and a two-handed and a one-handed piece never both stay
        equipMap[skillKey] = fillEmptySlotsFromWorn({ [slot]: payload }, equipMap[skillKey]);
        return;
    }

    // The same item, at the same enhancement — enhancing the sword you own
    // upgrades it in every kit it is worn in, but a second copy of it worn a few
    // levels higher elsewhere is a different item and would be dragged *down* to
    // this candidate's target by an hrid-only match
    const isTheSameItem = (worn) => worn?.hrid === currentHrid && (worn.enhancementLevel || 0) === currentLevel;

    if (isTheSameItem(dto.equipment?.[slot])) dto.equipment[slot] = payload;
    for (const [skill, skillEquip] of Object.entries(equipMap)) {
        // In single-skill mode the other skills' kits are not being simulated;
        // rewriting them is invisible work at best and confusing at worst
        if (targetSkill && skill !== targetSkill) continue;
        if (isTheSameItem(skillEquip?.[slot])) skillEquip[slot] = payload;
    }
}

/** Equipment candidate types that buy or enhance one piece for a slot. */
const SKILLING_ACQUISITION_TYPES = new Set(['skilling_gear', 'enhancement', 'tier']);

/**
 * Which kit a skilling equipment candidate was generated for: its skill, or for
 * a candidate with none (it goes wherever the exact piece is worn), that piece.
 * Two candidates with the same identity are alternatives for one kit, not parts
 * of one purchase.
 * @param {Object} candidate
 * @returns {string}
 */
function skillingKitIdentity(candidate) {
    return candidate.skillKey || `${candidate.currentHrid}+${candidate.currentLevel || 0}`;
}

/**
 * Collect the skilling equipment candidates that are one purchase.
 *
 * The generators list one physical piece several times: a gear row per skill
 * (each with a `skillKey`), a tier row per distinct worn piece and level, an
 * enhancement row per worn copy. Grouped by slot and the item bought, with no
 * level in the key: the level is what the analysis is about to search for, and
 * searching it per row first left the parts of one purchase at different levels
 * where nothing could join them again.
 *
 * @param {Array<Object>} candidates - From `generateSkillingEquipmentCandidates`
 * @returns {Array<Object|{group: Array<Object>}>} Single candidates, and `{ group }` for
 *   each set of two or more parts for different kits, in first-seen order
 */
export function groupSkillingAcquisitions(candidates) {
    const out = [];
    const groups = new Map();
    for (const candidate of candidates || []) {
        if (!candidate?.slot || !candidate.upgradeHrid || !SKILLING_ACQUISITION_TYPES.has(candidate.type)) {
            out.push(candidate);
            continue;
        }
        const key = `${candidate.slot}|${candidate.upgradeHrid}`;
        if (!groups.has(key)) {
            const entry = { group: [] };
            groups.set(key, entry);
            out.push(entry);
        }
        groups.get(key).group.push(candidate);
    }
    return out
        .map((entry) => {
            if (!entry?.group) return entry;
            // A lone part, or parts that are all for the same kit, stay as they were
            if (new Set(entry.group.map(skillingKitIdentity)).size < 2) {
                return entry.group.length === 1 ? entry.group[0] : entry.group;
            }
            return entry;
        })
        .flat();
}

/**
 * The skills whose kit an equipment candidate actually changes.
 *
 * Read off the kits rather than the parts: a part with no skill on it goes into
 * every kit wearing the exact piece it replaces, so only applying it says which.
 *
 * @param {Object} candidate - A candidate (merged or not)
 * @param {Object} dto - The editor's player
 * @param {Object} equipMap - Per-skill equipment overrides
 * @param {string|null} targetSkill
 * @param {number|Object} roomLevel - Skipped rooms are not listed
 * @returns {string[]} Skill hrids
 */
function skillsReachedBy(candidate, dto, equipMap, targetSkill, roomLevel) {
    const afterDTO = JSON.parse(JSON.stringify(dto));
    const afterMap = JSON.parse(JSON.stringify(equipMap || {}));
    applyToEquipment(
        candidate,
        { hrid: candidate.upgradeHrid, enhancementLevel: candidate.upgradeLevel },
        afterDTO,
        afterMap,
        targetSkill
    );
    const slot = candidate.slot;
    const same = (a, b) =>
        (a?.hrid || '') === (b?.hrid || '') && (a?.enhancementLevel || 0) === (b?.enhancementLevel || 0);
    return (targetSkill ? [targetSkill] : LABYRINTH_SKILLS).filter((skill) => {
        if (resolveSkillRoomLevel(roomLevel, skill) <= 0) return false;
        const before = (equipMap?.[skill] || dto.equipment || {})[slot];
        const after = (afterMap[skill] || afterDTO.equipment || {})[slot];
        return !same(before, after);
    });
}

/**
 * A group of parts as one candidate at one level.
 *
 * Every part is set to the same level, so the row, its breakdown and anything
 * that later re-applies it (`applySkillingCandidate` applies the parts one by
 * one, at their own levels) all mean the same piece. A part that enhances a
 * copy already at or above that level is not an upgrade for its kit and is left
 * out.
 *
 * @param {Array<Object>} group - The parts
 * @param {number} level - Enhancement level to quote
 * @param {Object} context - `{ dto, equipMap, targetSkill, roomLevel, itemDetailMap }`
 * @returns {Object|null} The merged candidate, or null when no part is an upgrade at that level
 */
function combinedSkillingCandidate(group, level, context) {
    const { dto, equipMap, targetSkill, roomLevel, itemDetailMap } = context;
    const members = group
        .filter((part) => part.currentHrid !== part.upgradeHrid || (part.currentLevel || 0) < level)
        .map((part) => {
            const { cost: _cost, costDetail: _detail, ...rest } = part;
            const member = { ...rest, upgradeLevel: level };
            member.description = describeSkillingUpgrade(
                member,
                itemDetailMap,
                member.skillKey ? String(member.skillKey).replace('/skills/', '') : ''
            );
            return member;
        });
    if (!members.length) return null;

    const first = members[0];
    const type = members.every((m) => m.type === 'enhancement')
        ? 'enhancement'
        : members.some((m) => m.type === 'skilling_gear')
          ? 'skilling_gear'
          : first.type;
    const candidate = {
        ...first,
        type,
        skillKey: undefined,
        members,
        merged: true,
    };
    const reached = skillsReachedBy(candidate, dto, equipMap, targetSkill, roomLevel);
    candidate.skillKeys = reached;
    const from = [];
    for (const member of members) {
        if (!member.currentHrid) continue;
        const piece = { hrid: member.currentHrid, level: member.currentLevel || 0 };
        if (!from.some((f) => f.hrid === piece.hrid && f.level === piece.level)) from.push(piece);
    }
    const scope = reached.length
        ? reached.map((skill) => skill.replace('/skills/', '')).join(', ')
        : `${members.length} kits`;
    candidate.description = describeSkillingUpgrade(candidate, itemDetailMap, scope, from);
    return candidate;
}

/**
 * Cap the resale credit for replaced pieces at the copies actually owned.
 *
 * Kits are alternatives, so one physical piece can be worn in all of them — and
 * kits can read that one piece at different levels (a saved loadout's stale
 * level, an edited kit). Counting every distinct (item, level) the kits report
 * sold the same necklace twice. Here the reports for one item are matched to
 * the copies held, inventory and worn alike, highest owned first, and credited
 * at the owned level. An item the inventory knows nothing about (an edited kit,
 * or no inventory loaded) is left as the kits report it.
 *
 * @param {Array<{item: Object, skills: string[], reserved: boolean}>} entries - Distinct by
 *   item and level. `reserved` pieces are kept (the copy being enhanced) and take an owned copy first.
 * @param {Object} gameData - For item names in the notes
 * @param {boolean} [isSelf=true] - Whether the pieces are the live character's; anyone else's are not matched
 *   against the live inventory
 * @returns {{items: Array<Object>, notes: string[]}} The pieces to credit, and a note per disagreement
 */
function capCreditsToOwnedCopies(entries, gameData, isSelf = true) {
    // The inventory is the live character's: another player's pieces are credited as their kits report them
    const inventory = isSelf ? dataManager.getInventory?.() : null;
    const notes = [];
    if (!Array.isArray(inventory)) {
        return { items: entries.filter((e) => !e.reserved).map((e) => e.item), notes };
    }
    const byHrid = new Map();
    for (const entry of entries) {
        if (!byHrid.has(entry.item.hrid)) byHrid.set(entry.item.hrid, []);
        byHrid.get(entry.item.hrid).push(entry);
    }
    const items = [];
    for (const [hrid, group] of byHrid) {
        const owned = [];
        for (const held of inventory) {
            if (held?.itemHrid !== hrid || held.count === 0) continue;
            const copies = Math.min(Number(held.count) || 1, group.length);
            for (let i = 0; i < copies; i++) owned.push(held.enhancementLevel || 0);
        }
        if (!owned.length) {
            items.push(...group.filter((e) => !e.reserved).map((e) => e.item));
            continue;
        }
        owned.sort((a, b) => b - a);
        // The copy being enhanced is one of the owned copies, and is not sold
        for (const entry of group.filter((e) => e.reserved)) {
            const level = entry.item.enhancementLevel || 0;
            const at = owned.indexOf(level);
            owned.splice(at >= 0 ? at : 0, 1);
        }
        const name = gameData?.itemDetailMap?.[hrid]?.name || hrid.split('/').pop().replace(/_/g, ' ');
        const ownedText = (levels) =>
            `you own ${levels.length === 1 ? 'one' : levels.length} at ${levels.map((l) => `+${l}`).join(', ')}`;
        const heldLevels = [...owned];
        const sold = group
            .filter((e) => !e.reserved)
            .sort((a, b) => (b.item.enhancementLevel || 0) - (a.item.enhancementLevel || 0));
        sold.forEach((entry, i) => {
            const read = entry.item.enhancementLevel || 0;
            const where = entry.skills.length
                ? ` in ${entry.skills.map((s) => String(s).replace('/skills/', '')).join(', ')}`
                : '';
            if (i < owned.length) {
                items.push({ ...entry.item, enhancementLevel: owned[i] });
                if (owned[i] !== read) notes.push(`${name} read at +${read}${where} but ${ownedText(heldLevels)}`);
            } else {
                notes.push(
                    `${name} read at +${read}${where} but ${heldLevels.length ? ownedText(heldLevels) : 'you own no other copy'}; not credited twice`
                );
            }
        });
    }
    return { items, notes };
}

/**
 * One purchase serving several kits, priced once.
 *
 * Buy route: the target piece at its level, net of the resale of each distinct
 * piece the kits give up — capped at the copies owned (`capCreditsToOwnedCopies`)
 * — priced by `calculateUpgradeCost` on a single combined candidate. Pieces a
 * part marks as kept (combat gear that stays in its loadout) are not sold.
 * Own-copy route: a part that enhances a copy already held is priced by the
 * advisor already, and one copy serves every kit, so the cheapest finite route
 * wins. No finite route means no price.
 *
 * @param {Array<{candidate: Object, cost: number|null, costDetail: Object|null}>} members - The parts,
 *   all at the level being quoted; `cost` is only read for enhancement parts
 * @param {Object} gameData
 * @param {Object} [pricing] - `{ price, explain, isSelf }`, defaulting to `calculateUpgradeCost` and
 *   `explainUpgradeCost` (and the live character); a caller in another module passes its own imports of them.
 *   `isSelf` false keeps the live inventory out of the resale cap
 * @returns {{cost: number|null, costDetail: Object|null}}
 */
export function priceMergedAcquisition(members, gameData, pricing = {}) {
    const { price = calculateUpgradeCost, explain = explainUpgradeCost, isSelf = true } = pricing;
    const first = members[0].candidate;
    // Several kits sharing one purchase have no shared-route allocation yet: every figure below, the
    // members' own included, stays on the advisor's model so the routes it weighs are never mixed
    const merged = members.length > 1;
    const tag = (c) => (merged ? { ...c, mergedAcquisition: true } : c);
    const sharedOn = merged && config.getSettingValue('upgradeAdvisor_compareRoutes', false);
    const displacedBy = (c) =>
        c.removedItems || (c.currentHrid ? [{ hrid: c.currentHrid, enhancementLevel: c.currentLevel }] : []);
    const notes = [];
    /** The distinct pieces a set of parts give up, minus any in `except`, at most one sale per copy owned */
    const distinct = (candidates, except = []) => {
        const entries = [];
        const add = (item, skill, reserved) => {
            if (!item?.hrid) return;
            const level = item.enhancementLevel || 0;
            const found = entries.find((e) => e.item.hrid === item.hrid && (e.item.enhancementLevel || 0) === level);
            if (found) {
                if (reserved) found.reserved = true;
                if (skill && !found.skills.includes(skill)) found.skills.push(skill);
                return;
            }
            entries.push({ item: { ...item, enhancementLevel: level }, skills: skill ? [skill] : [], reserved });
        };
        for (const item of except) add(item, null, true);
        for (const c of candidates) for (const item of displacedBy(c)) add(item, c.skillKey, false);
        const capped = capCreditsToOwnedCopies(entries, gameData, isSelf);
        for (const note of capped.notes) if (!notes.includes(note)) notes.push(note);
        return capped.items;
    };
    const withNotes = (detail) => {
        if (!detail) return detail;
        if (!notes.length && !(members.length > 1 && detail.acquisitionComparison)) return detail;
        const comparison =
            members.length > 1 && detail.acquisitionComparison
                ? { status: 'unsupported', reason: 'Merged acquisitions need a complete multi-item allocation.' }
                : detail.acquisitionComparison;
        return {
            ...detail,
            ...(notes.length ? { ownershipNotes: [...notes] } : {}),
            ...(comparison ? { acquisitionComparison: comparison } : {}),
        };
    };
    const removedItems = distinct(members.map((r) => r.candidate));
    const keptItems = members.flatMap((r) => r.candidate.keptItems || []);
    const { members: _parts, skillKeys: _skills, merged: _merged, ...rest } = first;
    const buy = tag({
        ...rest,
        type: 'skilling_gear',
        currentHrid: '',
        currentLevel: 0,
        removedItems,
        keptItems,
    });
    const routes = [];
    const bought = price(buy, gameData);
    if (Number.isFinite(bought))
        routes.push({
            cost: bought,
            detail: () => {
                const detail = explain(buy, gameData);
                const kept = members.flatMap((r) => r.costDetail?.kept || []);
                if (kept.length) {
                    detail.kept = kept.filter(
                        (k, i) =>
                            kept.findIndex((o) => o.hrid === k.hrid && o.enhancementLevel === k.enhancementLevel) === i
                    );
                    detail.keptValue = detail.kept.reduce((sum, entry) => sum + (entry.price || 0), 0);
                }
                return withNotes(detail);
            },
        });
    for (const priced of members) {
        // A member priced on its own may carry a shared-route figure: price it again as part of the group
        const row =
            sharedOn && priced.candidate.type === 'enhancement'
                ? {
                      ...priced,
                      cost: price(tag(priced.candidate), gameData),
                      costDetail: priced.costDetail
                          ? {
                                ...explain(tag(priced.candidate), gameData),
                                ...(priced.costDetail.kept
                                    ? { kept: priced.costDetail.kept, keptValue: priced.costDetail.keptValue }
                                    : {}),
                            }
                          : priced.costDetail,
                  }
                : priced;
        if (row.candidate.type !== 'enhancement' || !Number.isFinite(row.cost)) continue;
        // Enhancing the copy already held still frees the other kits' pieces. They
        // are credited by the same helper as on the buy route: the difference
        // between pricing the purchase with and without them
        const owned = displacedBy(row.candidate);
        const others = distinct(
            members.filter((m) => m !== priced).map((m) => m.candidate),
            owned
        );
        const without = price({ ...buy, removedItems: [] }, gameData);
        const withOthers = price({ ...buy, removedItems: others }, gameData);
        const credit = Number.isFinite(without) && Number.isFinite(withOthers) ? without - withOthers : 0;
        routes.push({
            cost: row.cost - credit,
            detail: () => {
                const base = row.costDetail;
                if (!base || !(credit !== 0)) return withNotes(base ?? null);
                // The enhancement lines as priced, plus a sale line per freed piece. Each
                // piece's credit is its own marginal effect on the purchase price; the last
                // line takes the remainder so the lines total exactly what the row charged
                const lines = others.map((item) => {
                    const alone = price({ ...buy, removedItems: [item] }, gameData);
                    const marginal = Number.isFinite(alone) && Number.isFinite(without) ? without - alone : 0;
                    const info = gameData?.itemDetailMap?.[item.hrid];
                    return {
                        hrid: item.hrid,
                        name: info?.name || item.hrid.split('/').pop().replace(/_/g, ' '),
                        enhancementLevel: item.enhancementLevel || 0,
                        price: marginal,
                    };
                });
                if (lines.length) {
                    lines[lines.length - 1].price += credit - lines.reduce((sum, line) => sum + line.price, 0);
                }
                // A piece nothing sells for adds 0 to the purchase's discount: say so, not "0 back". Judged on the
                // final price (the last line absorbs the remainder) and only for a line that reads 0
                for (const line of lines) {
                    if (line.price === 0) Object.assign(line, unsoldFlags(line.hrid, line.enhancementLevel));
                }
                return withNotes({
                    ...base,
                    credits: [...(base.credits || []), ...lines],
                    credit: (base.credit || 0) + credit,
                    net: row.cost - credit,
                    creditApplied: true,
                });
            },
        });
    }
    if (!routes.length) return { cost: null, costDetail: null };
    const cheapest = routes.reduce((best, r) => (r.cost < best.cost ? r : best));
    return { cost: cheapest.cost, costDetail: cheapest.detail() };
}

/**
 * Run skilling upgrade analysis from editor state.
 * @param {Object} params
 * @param {Object} params.editorDTO - Player DTO from editor
 * @param {number} params.roomLevel - Room level
 * @param {string[]} params.crateHrids - Selected crate HRIDs
 * @param {Object} [params.skillEquipmentMap] - Per-skill equipment overrides
 * @param {boolean} [params.isSelf=true] - Whether `editorDTO` is the live character. Anyone else (an imported
 *   profile, a teammate) is priced at their own sale tax (`saleTaxRateOf`) and without the live character's held
 *   copies
 * @param {Function} onProgress - Called with { current, total, description }
 * @param {Object} [options] - { abortSignal: () => boolean }
 * @returns {Promise<Object>} { baseline, results }
 */
export async function runSkillingUpgradeAnalysis(params, onProgress, options = {}) {
    const {
        editorDTO,
        roomLevel,
        crateHrids,
        skillEquipmentMap = {},
        targetSkill = null,
        isSelf = true,
        guildShrineCapToGuild = false,
    } = params;
    const { abortSignal } = options;
    const gameData = buildGameDataPayload();
    if (!gameData) throw new Error('No game data available');
    // Resale is taxed as the analysed player pays it, not as the live character would (null: the live character's)
    const saleTaxRate = saleTaxRateOf(editorDTO, isSelf);
    // The live character's candidates were priced by their generators; anyone else's are priced again here, at their
    // tax and without the live character's held copies
    const priceForPlayer = (generated) => {
        if (isSelf && saleTaxRate == null) return generated;
        const c = saleTaxRate == null ? { ...generated } : { ...generated, saleTaxRate };
        if ('cost' in generated) c.cost = calculateUpgradeCost(c, gameData, isSelf);
        if (generated.costDetail) c.costDetail = explainLabCandidateCost(c, gameData, isSelf);
        return c;
    };

    const tokenUpgrades = editorDTO.tokenUpgrades || {};
    const buffCandidates = generateLabyrinthBuffCandidatesFromEditor(tokenUpgrades);
    // One purchase listed by several generators (a gear row per skill, a tier row
    // per worn copy) is one entry from here on, so its level is searched once
    // for every kit it serves
    const equipCandidates = groupSkillingAcquisitions(
        generateSkillingEquipmentCandidates(editorDTO, gameData, skillEquipmentMap, targetSkill).map(priceForPlayer)
    );
    // The cap the combat path sends (the Upgrade tab's checkbox, default on). Its target, Steps and
    // per-shrine grid are left out: they are the combat dimension's inputs, and the grid names combat
    // buffs only, so a map built from it would make the generator skip every skilling shrine
    const guildCandidates = generateGuildShrineCandidates(editorDTO, {
        combat: false,
        capToGuildLevel: Boolean(guildShrineCapToGuild),
        sameGuild: inLocalGuild(editorDTO, isSelf),
        ownerCharacterId: isSelf ? dataManager.getCurrentCharacterId?.() : null,
    }).map((candidate) => {
        const c = saleTaxRate == null ? candidate : { ...candidate, saleTaxRate };
        return { ...c, cost: calculateUpgradeCost(c, gameData, isSelf) };
    });
    const clearRateOpts = { skillEquipmentMap, targetSkill };

    // Yield so Stop clicks and progress paints can land between the heavy sync chunks
    await new Promise((resolve) => setTimeout(resolve, 0));

    const total = buffCandidates.length + equipCandidates.length + guildCandidates.length + 1;
    let current = 0;

    onProgress?.({ current: 0, total, description: 'Computing baseline...' });
    const baselineClearRate = computeAverageSkillingClearRateFromEditor(
        roomLevel,
        editorDTO,
        crateHrids,
        gameData,
        clearRateOpts
    );
    current++;

    if (abortSignal?.()) return { baseline: null, results: [] };

    onProgress?.({ current, total, description: `Baseline: ${(baselineClearRate * 100).toFixed(1)}%` });

    // Only paid for when something is ranked on it — the Experience token and the
    // Scholar shrine are the candidates that are, and both are often absent
    const scholarBuff = '/buff_types/wisdom';
    const hasXpCandidate =
        buffCandidates.some((c) => c.category === 'experience') ||
        guildCandidates.some((c) => c.buffTypes?.includes(scholarBuff));
    const baselineXpPerRoom = hasXpCandidate
        ? computeAverageSkillingXpPerRoomFromEditor(roomLevel, editorDTO, crateHrids, gameData, clearRateOpts)
        : 0;

    const results = [];

    for (const buffCandidate of buffCandidates) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (abortSignal?.()) break;

        onProgress?.({ current, total, description: `Evaluating: ${buffCandidate.description}` });

        const modifiedDTO = JSON.parse(JSON.stringify(editorDTO));
        modifiedDTO.tokenUpgrades[buffCandidate.editorKey] = buffCandidate.currentLevel + 1;

        if (buffCandidate.category === 'experience') {
            const modifiedXpPerRoom = computeAverageSkillingXpPerRoomFromEditor(
                roomLevel,
                modifiedDTO,
                crateHrids,
                gameData,
                clearRateOpts
            );
            const xpPerRoomDelta = modifiedXpPerRoom - baselineXpPerRoom;

            results.push({
                candidate: buffCandidate,
                costType: 'token',
                tokenCost: buffCandidate.tokenCost,
                // The room is cleared exactly as often as before; only what it
                // pays out changes, so the clear-rate columns stay at baseline
                clearRate: baselineClearRate,
                clearRateDelta: 0,
                xpPerRoom: modifiedXpPerRoom,
                xpPerRoomDelta,
                tokensPerXp: xpPerRoomDelta > 0 ? buffCandidate.tokenCost / xpPerRoomDelta : Infinity,
                metricType: 'xpPerRoom',
            });
            current++;
            onProgress?.({ current, total, description: buffCandidate.description });
            continue;
        }

        const modifiedClearRate = computeAverageSkillingClearRateFromEditor(
            roomLevel,
            modifiedDTO,
            crateHrids,
            gameData,
            clearRateOpts
        );
        const clearRateDelta = modifiedClearRate - baselineClearRate;

        results.push({
            candidate: buffCandidate,
            costType: 'token',
            tokenCost: buffCandidate.tokenCost,
            clearRate: modifiedClearRate,
            clearRateDelta,
            metricType: 'clearRate',
        });
        current++;
        onProgress?.({ current, total, description: buffCandidate.description });
    }

    // Guild shrines are paid for in credits *and* tokens, which is neither of the
    // two cost types the tables above use, so they keep their own — and a shrine
    // can move clear rate and XP at once, so both are measured for every one
    for (const candidate of guildCandidates) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (abortSignal?.()) break;

        onProgress?.({ current, total, description: `Evaluating: ${candidate.description}` });

        const modifiedDTO = JSON.parse(JSON.stringify(editorDTO));
        applyGuildShrineToDTO(modifiedDTO, candidate);

        const modifiedClearRate = computeAverageSkillingClearRateFromEditor(
            roomLevel,
            modifiedDTO,
            crateHrids,
            gameData,
            clearRateOpts
        );
        const clearRateDelta = modifiedClearRate - baselineClearRate;

        const movesXp = candidate.buffTypes?.includes(scholarBuff);
        const modifiedXpPerRoom = movesXp
            ? computeAverageSkillingXpPerRoomFromEditor(roomLevel, modifiedDTO, crateHrids, gameData, clearRateOpts)
            : baselineXpPerRoom;
        const xpPerRoomDelta = modifiedXpPerRoom - baselineXpPerRoom;

        results.push({
            candidate,
            costType: 'guild',
            cost: candidate.cost,
            tokenCost: candidate.guildTokenCost,
            costDetail: explainUpgradeCost(candidate, gameData, isSelf),
            clearRate: modifiedClearRate,
            clearRateDelta,
            goldPerClearRate:
                clearRateDelta > 0 && candidate.cost != null ? candidate.cost / (clearRateDelta * 100) : Infinity,
            xpPerRoom: modifiedXpPerRoom,
            xpPerRoomDelta,
            metricType: movesXp && clearRateDelta <= 1e-12 ? 'xpPerRoom' : 'clearRate',
        });
        current++;
        onProgress?.({ current, total, description: candidate.description });
    }

    const itemDetailMap = gameData.itemDetailMap || {};
    const combineContext = { dto: editorDTO, equipMap: skillEquipmentMap, targetSkill, roomLevel, itemDetailMap };
    /** A single candidate re-quoted at another level, its label rebuilt from its fields */
    const singleAt = (candidate, level) => {
        const moved = { ...candidate, upgradeLevel: level };
        moved.description = describeSkillingUpgrade(
            moved,
            itemDetailMap,
            moved.skillKey ? String(moved.skillKey).replace('/skills/', '') : ''
        );
        return moved;
    };
    const clearRateWith = (evalCandidate) => {
        const dto = JSON.parse(JSON.stringify(editorDTO));
        const equipMap = JSON.parse(JSON.stringify(skillEquipmentMap));
        const payload = { hrid: evalCandidate.upgradeHrid, enhancementLevel: evalCandidate.upgradeLevel };
        applyToEquipment(evalCandidate, payload, dto, equipMap, targetSkill);
        return computeAverageSkillingClearRateFromEditor(roomLevel, dto, crateHrids, gameData, {
            skillEquipmentMap: equipMap,
            targetSkill,
        });
    };
    const MAX_ENHANCEMENT = 20;

    for (const entry of equipCandidates) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (abortSignal?.()) break;

        // A group is several parts of one purchase, raised together: one level
        // for every kit it serves, searched on the clear rate across all of them
        const group = entry.group || null;
        const upgradeHrid = group ? group[0].upgradeHrid : entry.upgradeHrid;
        const at = (level) =>
            group ? combinedSkillingCandidate(group, level, combineContext) : singleAt(entry, level);
        let level = group ? Math.min(...group.map((part) => part.upgradeLevel || 0)) : entry.upgradeLevel;
        let evalCandidate = group ? at(level) : entry;
        while (!evalCandidate && level < MAX_ENHANCEMENT) evalCandidate = at(++level);
        if (!evalCandidate) {
            current++;
            continue;
        }

        onProgress?.({ current, total, description: `Evaluating: ${evalCandidate.description}` });

        let modifiedClearRate = clearRateWith(evalCandidate);
        let clearRateDelta = modifiedClearRate - baselineClearRate;

        // A breakpoint jump sometimes lands between improvement thresholds —
        // keep raising the target one level at a time until the clear rate
        // actually moves (skip when the baseline is already maxed). Only for
        // items the clear-rate model can see at all: an experience-only piece
        // (a Philosopher's accessory) never moves it at any level, and walking
        // it upward requoted the row at +20 for a delta that stayed zero.
        const escalatable = canMoveSkillingClearRate(itemDetailMap[upgradeHrid]);
        while (
            escalatable &&
            clearRateDelta <= 1e-9 &&
            baselineClearRate < 0.999999 &&
            evalCandidate.upgradeLevel < MAX_ENHANCEMENT
        ) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (abortSignal?.()) break;
            const bumped = at(evalCandidate.upgradeLevel + 1);
            if (!bumped) break;
            modifiedClearRate = clearRateWith(bumped);
            clearRateDelta = modifiedClearRate - baselineClearRate;
            evalCandidate = bumped;
        }

        // Priced once, at the level the row quotes. A group is one acquisition:
        // the piece bought once, each owned copy it frees sold once
        if (group) {
            const parts = evalCandidate.members.map((member) => ({
                candidate: member,
                cost: member.type === 'enhancement' ? calculateUpgradeCost(member, gameData, isSelf) : null,
                costDetail: member.type === 'enhancement' ? explainLabCandidateCost(member, gameData, isSelf) : null,
            }));
            const priced = priceMergedAcquisition(
                parts,
                gameData,
                isSelf
                    ? {}
                    : {
                          isSelf: false,
                          price: (c, data) => calculateUpgradeCost(c, data, false),
                          explain: (c, data) => explainUpgradeCost(c, data, false),
                      }
            );
            evalCandidate.cost = priced.cost;
            evalCandidate.costDetail = priced.costDetail;
        } else if (evalCandidate !== entry) {
            evalCandidate.cost = calculateUpgradeCost(evalCandidate, gameData, isSelf);
            // Re-explained at the level it was raised to, or the expansion would
            // itemise a purchase the row is no longer quoting
            evalCandidate.costDetail = explainLabCandidateCost(evalCandidate, gameData, isSelf);
        }

        results.push({
            candidate: evalCandidate,
            costType: 'gold',
            cost: evalCandidate.cost,
            costDetail: evalCandidate.costDetail ?? null,
            clearRate: modifiedClearRate,
            clearRateDelta,
            // Unknown cost (null) must rank as Infinity, never as free
            goldPerClearRate:
                clearRateDelta > 0 && evalCandidate.cost != null
                    ? evalCandidate.cost / (clearRateDelta * 100)
                    : Infinity,
            metricType: 'clearRate',
        });
        current++;
        onProgress?.({ current, total, description: evalCandidate.description });
    }

    // Tokens first, then shrines, then gold; within each group by best delta
    const costOrder = { token: 0, guild: 1, gold: 2 };
    results.sort((a, b) => {
        if (a.costType !== b.costType) return (costOrder[a.costType] ?? 3) - (costOrder[b.costType] ?? 3);
        return (b.clearRateDelta ?? 0) - (a.clearRateDelta ?? 0);
    });

    return {
        baseline: { clearRate: baselineClearRate, xpPerRoom: baselineXpPerRoom },
        results,
    };
}

export default {
    generateCandidates,
    calculateUpgradeCost,
    runUpgradeAnalysis,
    runLabyrinthUpgradeAnalysis,
    generateLabyrinthBuffCandidates,
    generateLabyrinthBuffCandidatesFromEditor,
    generateGuildShrineCandidates,
    inLocalGuild,
    generateDrinkCandidates,
    generateCommunityBuffCandidates,
    getEquipmentTierProgression,
    computeSkillingClearRatesFromEditor,
    generateSkillingEquipmentCandidates,
    runSkillingUpgradeAnalysis,
};

export { calculateDirectEnhancementCost, enhancementSweepParams };
