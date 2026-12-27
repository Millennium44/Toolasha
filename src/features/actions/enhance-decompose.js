/**
 * Enhance & decompose: the game-facing half of the second table in the Craft & Enhance window.
 *
 * Every piece of gear that can be enhanced and decomposed, at +0 and at each level asked for. Nothing here prices a
 * step itself: the piece comes from the market, the coin shop or `createCraftCoster` (the crafts of the other table),
 * the run from `createEnhanceQuoter` (the same bench, drinks and protection plans), and what it is worth taken apart
 * from the alchemy calculator, which knows how enhancing essence grows with the level.
 *
 * What the player holds is not counted: every piece is costed as one more to come by.
 *
 * The enhancing setup is the detected bench and the alchemy one is that skill's own gear and drinks. The catalyst is
 * the best of none, the Decompose one and the Prime one, and the drinks are left out where that is better, as alchemy
 * is rated everywhere outside its own panel.
 */

import dataManager from '../../core/data-manager.js';
import alchemyProfitCalculator from '../market/alchemy-profit-calculator.js';
import { alchemyRankingKey, calcXpPerAction, isEligible, shopUnitPrice } from '../alchemy/alchemy-rankings.js';
import { getAutoDetectedParams } from '../../utils/enhancement-config.js';
import { calculateExperienceMultiplier } from '../../utils/experience-parser.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { getItemPriceInfo } from '../../utils/market-data.js';
import { canStartAction } from '../../utils/efficiency.js';
import { getArtisanMaterialMode, usesWorstCaseRounding } from '../../utils/artisan-material-mode.js';
import { findProducingAction } from '../../utils/production-index.js';
import { yieldToEventLoop } from '../../utils/background-work.js';
import { PRODUCTION_SKILLS } from './production-arbitrage.js';
import {
    craftEnhanceFingerprint,
    craftEnhancePriceStamp,
    createCraftCoster,
    createEnhanceQuoter,
    enhancingDrinkCost,
} from './craft-enhance.js';
import { OWNED_MODES } from './craft-enhance-rank.js';
import { rateDecomposeLevel, withShopCopies } from './enhance-decompose-rank.js';

const ALCHEMY_TYPE = '/action_types/alchemy';
const ESSENCE = '/items/enhancing_essence';

/** How long the ranking runs before it hands the page back, in ms */
const SLICE_MS = 12;

/**
 * The alchemy buffs no other key covers: a seal, an achievement tier and a guild buff move its speed and success.
 * @returns {string}
 */
function alchemyBuffDigest() {
    const data = dataManager.characterData;
    return [dataManager.personalActionTypeBuffsMap, data?.achievementActionTypeBuffsMap, data?.guildActionTypeBuffsMap]
        .map((map) =>
            (Array.isArray(map?.[ALCHEMY_TYPE]) ? map[ALCHEMY_TYPE] : [])
                .map((buff) => `${buff?.typeHrid || ''}:${buff?.flatBoost || 0}:${buff?.ratioBoost || 0}`)
                .sort()
                .join('+')
        )
        .join('/');
}

/**
 * A key that changes when a row could: everything the other table's crafts and runs depend on (what is held aside)
 * and the alchemy setup.
 * @param {number[]} levels - The levels rated
 * @returns {string} Empty when it cannot be worked out (no skills loaded yet), which never matches a real key
 */
export function enhanceDecomposeStateKey(levels) {
    try {
        const crafts = craftEnhanceFingerprint({
            targetLevel: 0,
            levels,
            ownedMode: OWNED_MODES.BUY,
            params: getAutoDetectedParams(),
            priceStamp: craftEnhancePriceStamp(),
        });
        return `${crafts}|${alchemyRankingKey()}|${alchemyBuffDigest()}`;
    } catch (error) {
        console.error('[EnhanceDecompose] Reading the state key failed:', error);
        return '';
    }
}

/**
 * The calculator's candidates for one item at one level, per piece and without its cost.
 * @param {Object} item - Item details
 * @param {number} level - The level put in
 * @param {Object} setup - The alchemy setup, resolved once for the ranking
 * @returns {{decomposes: Array<Object>, unpricedOutputs: string[], flags: Object}}
 */
function decomposeChoices(item, level, setup) {
    const results = alchemyProfitCalculator.calculateCandidateResults('decompose', item.hrid, null, {
        enhancementLevel: level,
        // The piece is costed here, however it was come by
        inputCost: 0,
        actionContext: setup.context,
    });
    const always = new Set((item.alchemyDetail.decomposeItems || []).map((output) => output.itemHrid));
    if (level > 0) always.add(ESSENCE);
    const unpriced = new Set(results.flatMap((result) => result.unpricedOutputs || []));
    const decomposes = [];
    for (const result of results) {
        const pieces = result.actionsPerHour * (Number(result.requirementCosts?.[0]?.count) || 1);
        if (!(pieces > 0)) continue;
        const perPiece = pieces / result.actionsPerHour;
        const coins = result.requirementCosts.find((cost) => cost.itemHrid === '/items/coin')?.costPerAction || 0;
        const { successRate } = result;
        const usesTea = Boolean(result.winningTeaUsed);
        decomposes.push({
            successRate,
            onSuccess: successRate > 0 ? result.incomePerAttempt / successRate / perPiece : 0,
            bonus: (result.revenuePerHour / result.actionsPerHour - result.incomePerAttempt) / perPiece,
            catalyst: result.catalystCostPerHour / pieces,
            overhead: coins / perPiece + result.totalTeaCostPerHour / pieces,
            seconds: 3600 / pieces,
            xp: calcXpPerAction('decompose', item.itemLevel || 0, successRate, setup.xpMultiplier(usesTea)) / perPiece,
            catalystHrid: result.winningCatalystHrid,
            usesTea,
        });
    }
    return {
        decomposes,
        unpricedOutputs: [...unpriced].filter((hrid) => always.has(hrid)),
        flags: {
            estimatedOutputs: [...new Set(results.flatMap((result) => result.estimatedOutputs || []))],
            unpricedBonus: [...unpriced].filter((hrid) => !always.has(hrid)),
            unpricedCatalysts: [...new Set(results.flatMap((result) => result.unpricedCatalysts || []))],
            drinksLeftOut: setup.hasDrinks && results.length > 0 && !decomposes.some((choice) => choice.usesTea),
        },
    };
}

/** @returns {Object} The alchemy gear and drinks, and the XP multiplier with and without the drinks */
function alchemySetup() {
    const { equipment, drinks } = resolveActionContext(ALCHEMY_TYPE);
    const multipliers = new Map();
    return {
        context: { equipment, drinks },
        hasDrinks: (drinks || []).some((drink) => drink?.itemHrid),
        xpMultiplier(usesTea) {
            if (!multipliers.has(usesTea)) {
                const context = { equipment, drinks: usesTea ? drinks : [] };
                multipliers.set(
                    usesTea,
                    calculateExperienceMultiplier('/skills/alchemy', ALCHEMY_TYPE, context).totalMultiplier
                );
            }
            return multipliers.get(usesTea);
        },
    };
}

/**
 * Rate every piece of gear that can be enhanced and decomposed.
 * @param {Object} options - Options
 * @param {number[]} options.levels - The levels to rate beside +0
 * @param {(done: number, total: number) => void} [options.onProgress] - Called whenever the page is handed back
 * @param {() => boolean} [options.isCurrent] - False once the caller has been superseded
 * @returns {Promise<Array<Object>|null>} One row per item, or null when superseded
 */
export async function rankEnhanceDecompose({ levels, onProgress, isCurrent = () => true }) {
    const gameData = dataManager.getInitClientData();
    if (!gameData) return [];
    const params = getAutoDetectedParams();
    const setup = alchemySetup();
    const quoteRun = createEnhanceQuoter({ gameData, params, drinkCost: enhancingDrinkCost(params), xpCounts: true });
    const { costCopy } = createCraftCoster({
        gameData,
        worstCase: usesWorstCaseRounding(getArtisanMaterialMode(), Infinity),
    });
    const skills = dataManager.getSkills() || [];
    const items = Object.values(gameData.itemDetailMap).filter(
        (item) => item.enhancementCosts?.length > 0 && isEligible('decompose', item)
    );

    const rows = [];
    let sliceStart = performance.now();
    for (let index = 0; index < items.length; index++) {
        const item = items[index];
        const recipe = findProducingAction(item.hrid, { primaryOnly: true, actionDetailMap: gameData.actionDetailMap });
        // Nobody sells it and nothing makes it, so there is no piece to start from
        if (!item.isTradable && !recipe) continue;
        try {
            const copy = recipe ? await costCopy(item.hrid) : null;
            if (!isCurrent()) return null;
            rows.push(buildRow(item, recipe, copy));
        } catch (error) {
            console.error(`[EnhanceDecompose] Rating ${item.hrid} failed:`, error);
        }
        if (performance.now() - sliceStart > SLICE_MS) {
            onProgress?.(index + 1, items.length);
            await yieldToEventLoop();
            if (!isCurrent()) return null;
            sliceStart = performance.now();
        }
    }
    return rows;

    /**
     * @param {Object} item - Item details
     * @param {Object|null} recipe - From findProducingAction
     * @param {Object|null} copy - From the craft coster; null when it cannot be costed
     * @returns {Object}
     */
    function buildRow(item, recipe, copy) {
        const skill = PRODUCTION_SKILLS.find((entry) => entry.type === recipe?.action.type) ?? null;
        const requiredLevel = recipe?.action.levelRequirement?.level || 1;
        const canMake =
            copy !== null &&
            canStartAction({
                requiredLevel,
                skillLevel: skills.find((entry) => entry.skillHrid === skill?.skillHrid)?.level ?? 1,
                teaSkillLevelBonus: Number(copy.answer.teaSkillLevelBonus) || 0,
                actionLevelBonus: Number(copy.answer.actionLevelBonus) || 0,
            });

        const pieces = [];
        const buy = item.isTradable ? getItemPriceInfo(item.hrid, { context: 'profit', side: 'buy' }) : null;
        if (buy?.price > 0) pieces.push({ via: 'buy', cost: buy.price, estimated: Boolean(buy.estimated) });
        const shop = shopUnitPrice(item.hrid);
        if (shop !== null) pieces.push({ via: 'shop', cost: shop });
        if (canMake) {
            pieces.push({
                via: 'make',
                cost: copy.cost,
                seconds: copy.seconds,
                otherNet: copy.otherNet,
                estimated: copy.estimated,
                partial: Boolean(copy.answer.bonusRevenue?.hasMissingPrices),
            });
        }

        const craftBuys = canMake
            ? copy.buys.filter(
                  ({ itemHrid }) =>
                      gameData.itemDetailMap[itemHrid]?.isTradable !== false && shopUnitPrice(itemHrid) === null
              )
            : [];

        const entries = [0, ...levels].map((level) => {
            const { decomposes, unpricedOutputs, flags } = decomposeChoices(item, level, setup);
            const run = level > 0 ? quoteRun(item.hrid, 0, canMake ? copy : null, level) : null;
            const { marketOnly = null, otherPlans = [], ...cheapest } = run ?? {};
            const runs = run
                ? [cheapest, marketOnly, ...otherPlans]
                      .filter(Boolean)
                      .flatMap((plan) => withShopCopies(plan, item.hrid, shop))
                : [];
            return {
                ...rateDecomposeLevel({
                    itemHrid: item.hrid,
                    level,
                    pieces,
                    runs,
                    decomposes,
                    unpricedOutputs,
                    craftBuys,
                }),
                ...flags,
            };
        });

        return {
            itemHrid: item.hrid,
            itemName: item.name,
            skillHrid: skill?.skillHrid ?? null,
            skillLabel: skill?.label ?? null,
            requiredLevel,
            actionHrid: recipe?.actionHrid ?? null,
            /** Why making it was not weighed against buying it, when a recipe exists */
            notMade: !recipe || canMake ? null : copy ? 'level' : 'unpriced',
            /** What making one takes off the market */
            craftBuys,
            entries,
        };
    }
}
