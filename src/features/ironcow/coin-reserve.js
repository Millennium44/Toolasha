/**
 * How many cowbells the coins on hand buy without starving the queue.
 *
 * Decompose is paid for in gold, one fee per action, and the coinify that pays
 * it back runs *after* it. So the gold the queue needs is not its net cost but
 * the deepest the balance dips on the way through: a 94M decompose leg ahead of
 * a 400M coinify leg still needs 94M up front. Anything above that dip is spare.
 *
 * The queue is not modelled here. It is walked through the action-time engine's
 * own ledger (`buildInventoryLookup` → `calculateSingleQueueActionTime` →
 * `deductQueueActionMaterials`), the same walk the queue tooltip and the
 * character-select projection use, so a Repeat ∞ row runs to the same "mat
 * limit" the queue shows, decompose output feeds the coinify behind it, and the
 * fee is the one `utils/alchemy-fees.js` states.
 */

import { mirrorRunSteps } from '../../utils/mirror-route.js';
import dataManager from '../../core/data-manager.js';
import { getAlchemyCoinCost, getAlchemyTypeFromActionHrid } from '../../utils/alchemy-fees.js';
import { compareActionQueueOrder } from '../../utils/combat-actions.js';

const COIN = '/items/coin';

/** The market sells bells only in bags of this many */
export const COWBELLS_PER_BAG = 10;

/**
 * The ledger's coin balance during the walk.
 *
 * Large enough that gold never binds a row's limit — the walk asks how much
 * gold the queue needs, so it must not stop where today's coins would — and
 * small enough that a fee of a few hundred still moves it exactly (the spacing
 * of doubles near 1e15 is 0.125).
 */
const LEDGER_COINS = 1e15;

/**
 * Whether the engine stopped a row at what its catalyst covers. That count divides the catalysts by the
 * success rate, so it is an expectation, not a ceiling.
 * @param {Object} action - The queued action
 * @param {Object|null} timing - From `calculateSingleQueueActionTime`
 * @returns {boolean} True when the catalyst set the row's count
 */
function isCatalystLimited(action, timing) {
    const catalystHrid = itemFromHash(action?.secondaryItemHash);
    return Boolean(catalystHrid) && timing?.limitType === `material:${catalystHrid}`;
}

/**
 * Whether a queued action can pay gold: enhancing, and the alchemy types the game charges a fee for
 * (coinify is free). Decided by what the row is, before the walk reads what it spends. With a Philosopher's
 * Mirror in the slot only the ordinary steps below Protect From pay.
 * @param {Object} engine - The action-time engine
 * @param {Object} details - The action's detail
 * @param {Object} action - The queued action
 * @returns {boolean} True when the action can take coins
 */
function canPayGold(engine, details, action) {
    const hrid = String(action.actionHrid);
    if (hrid.startsWith('/actions/enhancing/')) {
        if (!engine.getEnhancingProtectionDraw?.(details, action)?.isPhilosophersMirror) return true;
        const [, , itemHrid, level] = String(action.primaryItemHash).split('::');
        return mirrorRunSteps({
            itemHrid,
            itemDetails: dataManager.getItemDetails(itemHrid),
            startLevel: Number(level) || 0,
            targetLevel: action.enhancingMaxLevel || 0,
            protectFrom: action.enhancingProtectionMinLevel || 0,
        }).some((step) => step.spend.some((part) => part.itemHrid === COIN));
    }
    if (!hrid.startsWith('/actions/alchemy/')) return false;
    const type = getAlchemyTypeFromActionHrid(hrid);
    // An alchemy type this cannot name is treated as paying: no reserve beats a low one
    return type === null || getAlchemyCoinCost({}, type) > 0;
}

/**
 * The item a queued action names in its primary slot.
 * @param {string|null|undefined} hash - `characterId::location::itemHrid::level`
 * @returns {string|null} The item hrid, or null
 */
function itemFromHash(hash) {
    if (typeof hash !== 'string') return null;
    const parts = hash.split('::');
    return parts.length >= 4 ? parts[2] : null;
}

/**
 * Walk the live queue in execution order and record each row's coin flow.
 *
 * A row that never hands the queue on (a gather with Repeat ∞, an uncounted fight) ends
 * the walk: nothing behind it ever runs, so nothing behind it can need gold. A counted
 * fight spends no gold and does hand on, so the walk goes through it.
 *
 * Gold a row earns (coinify) is recorded as `earned` but not credited: its rolls can
 * fail, and a reserve funded by expected proceeds can leave a later fee unpaid. So the
 * reserve counts on no earnings at all.
 *
 * @param {Object|null} engine - The action-time engine (see `bundle-bridge.actionTimeDisplay`)
 * @param {Array<Object>} [actions] - The queue; defaults to `dataManager.getCurrentActions()`
 * @param {Array<Object>} [inventory] - Defaults to `dataManager.getInventory()`
 * @returns {{stages: Array<{actionHrid: string, itemHrid: string|null, label: string, count: number,
 *   coinDelta: number, earned: number, seconds: number}>, stoppedAt: string|null}|null} Rows in run
 *   order; `seconds` is the engine's own time for the row (the running one less what it has
 *   already done), Infinity for a fight it cannot time; `stoppedAt` names the
 *   unbounded row that ended the walk. Null when the engine is unavailable, a row's action is
 *   unknown, or a gold-paying row sits behind a counted fight or an unrefine whose output it could
 *   run on — no
 *   reserve is better than a low one.
 */
export function walkQueueCoins(engine, actions, inventory) {
    if (!engine?.buildInventoryLookup || !engine.calculateSingleQueueActionTime || !engine.deductQueueActionMaterials) {
        return null;
    }

    const queue = (actions ?? dataManager.getCurrentActions() ?? [])
        .filter((action) => action && !action.isDone)
        .sort(compareActionQueueOrder);
    const ledger = engine.buildInventoryLookup(inventory ?? dataManager.getInventory() ?? []);
    ledger.byHrid[COIN] = LEDGER_COINS;
    ledger.byEnhancedKey[`${COIN}::0`] = LEDGER_COINS;

    const stages = [];
    let stoppedAt = null;
    // Some rows produce what the walk does not credit — a counted fight's loot, unrefine's returned
    // base item (the engine credits no unrefine output) — and a paid row behind one can run on it
    // and pay more fees than the walk can see
    let afterUncredited = false;
    for (const action of queue) {
        const details = dataManager.getActionDetails(action.actionHrid);
        if (!details) return null;

        const timing = engine.calculateSingleQueueActionTime(action, details, ledger, {
            limitCountedByMaterials: true,
        });
        const itemHrid = itemFromHash(action.primaryItemHash);
        const itemName = itemHrid ? dataManager.getItemDetails(itemHrid)?.name : null;
        const label = itemName ? `${details.name}: ${itemName}` : details.name || action.actionHrid;

        // The engine calls every fight infinite; a counted one ends and hands on, paying no gold
        if (timing?.isTrulyInfinite && action.hasMaxCount && action.actionHrid?.includes('/combat/')) {
            const count = Math.max(0, (action.maxCount || 0) - (action.currentCount || 0));
            stages.push({
                actionHrid: action.actionHrid,
                itemHrid,
                label,
                count,
                coinDelta: 0,
                earned: 0,
                seconds: timing?.totalTime ?? Infinity,
            });
            afterUncredited = true;
            continue;
        }
        if (timing?.isTrulyInfinite) {
            stoppedAt = label;
            break;
        }

        // A gold-paying row behind such a row, counted or not, could run on output the walk never
        // credited (a counted one is capped by the materials held now, an uncounted one by them
        // entirely): no reserve, rather than one short of what the queue will spend
        if (afterUncredited && canPayGold(engine, details, action)) {
            return null;
        }
        if (getAlchemyTypeFromActionHrid(action.actionHrid) === 'unrefine') afterUncredited = true;

        const before = ledger.byHrid[COIN] || 0;
        const count = engine.deductQueueActionMaterials(ledger, details, action, timing) || 0;
        const delta = (ledger.byHrid[COIN] || 0) - before;
        // Earnings are not counted on (see above): the ledger keeps its spend-only balance
        if (delta > 0) {
            ledger.byHrid[COIN] = before;
            ledger.byEnhancedKey[`${COIN}::0`] = before;
            // and so is their provenance: discarded proceeds must not mark a later spender as estimated
            ledger.estimatedHrids?.delete(COIN);
        }
        stages.push({
            actionHrid: action.actionHrid,
            itemHrid,
            label,
            count,
            coinDelta: Math.min(0, delta),
            earned: Math.max(0, delta),
            seconds: Number.isFinite(timing?.totalTime) ? timing.totalTime : Infinity,
            // A predicted spend: enhancing pays per attempt and the attempts are a prediction, and a row
            // the engine limits by materials it only expects (a self-returning transmute, a drop from
            // an earlier row) can run longer on good rolls
            // and a row whose count its catalyst sets: catalysts go only on successes, so a run of
            // failures makes more attempts, each paying its fee
            estimated:
                delta < 0 &&
                (String(action.actionHrid).startsWith('/actions/enhancing/') ||
                    timing?.materialLimitIsEstimated === true ||
                    isCatalystLimited(action, timing)),
        });
    }
    return { stages, stoppedAt };
}

/**
 * The gold the queue needs on hand: the deepest the balance falls below where it
 * started, at any point of the run.
 *
 * Every row either only spends (decompose, transmute, enhancing) or only earns
 * (coinify), so within a row the balance moves one way and its extremes are the
 * row's two ends — checking every boundary is checking every point. Earning
 * only helps from the moment it lands: a coinify behind a decompose does not
 * lower the decompose's dip.
 *
 * @param {Array<{coinDelta: number, label?: string}>} stages - From {@link walkQueueCoins}, in run order
 * @returns {{reserve: number, spenders: Array<string>, estimated: boolean}} `reserve` ≥ 0;
 *   `spenders` names the rows that spend on the way down to the dip; `estimated` when one of them
 *   spends a predicted rather than a fixed amount (enhancing)
 */
export function coinReserve(stages) {
    let balance = 0;
    let lowest = 0;
    let lowestAt = -1;
    (stages || []).forEach((stage, index) => {
        balance += Number.isFinite(stage?.coinDelta) ? stage.coinDelta : 0;
        if (balance < lowest) {
            lowest = balance;
            lowestAt = index;
        }
    });

    const spenders = [];
    let estimated = false;
    for (let index = 0; index <= lowestAt; index++) {
        const stage = stages[index];
        if (stage.coinDelta < 0 && stage.estimated) estimated = true;
        if (stage.coinDelta < 0 && stage.label && !spenders.includes(stage.label)) spenders.push(stage.label);
    }
    return { reserve: lowest < 0 ? -lowest : 0, spenders, estimated };
}

/**
 * Whole units a sum buys. The nudge keeps an exact multiple from flooring one short
 * when `price × 10` lands a hair above the bag price it was divided out of.
 * @param {number} sum - Coins
 * @param {number} cost - Coins per unit, > 0
 * @returns {number} Units, ≥ 0
 */
function wholeUnits(sum, cost) {
    return Math.max(0, Math.floor(sum / cost + 1e-9));
}

/**
 * Bells the spare coins buy. The market sells them only in bags of ten, so it is
 * whole bags, rounded down.
 *
 * @param {number} coins - Coins on hand
 * @param {number} reserve - From {@link coinReserve}
 * @param {{price: number|null}} pricing - From `cowbellPricing()`; `price` is per bell
 * @returns {{spare: number, bells: number, bags: number}|null} Null without a bell price
 */
export function bellsAffordable(coins, reserve, pricing) {
    const price = pricing?.price;
    if (!Number.isFinite(price) || price <= 0) return null;
    const spare = Math.max(0, (Number.isFinite(coins) ? coins : 0) - (Number.isFinite(reserve) ? reserve : 0));
    const bags = wholeUnits(spare, price * COWBELLS_PER_BAG);
    return { spare, bells: bags * COWBELLS_PER_BAG, bags };
}

/**
 * The bells-you-can-buy answer, in one place: the Iron Bell panel and the action-bar strip both
 * read this, so the two can never show different numbers for the same coins and queue.
 *
 * @param {Object|null} walked - From {@link walkQueueCoins}
 * @param {number} coins - Coins on hand
 * @param {{price: number|null, quoted?: boolean}|null} pricing - From `cowbellPricing({ buyNow: true })`
 * @returns {{status: 'noPrice'|'unquoted'|'unreadable'|'ok', reserve?: number, spenders?: Array<string>,
 *   estimated?: boolean, stoppedAt?: string|null, can?: {spare: number, bells: number, bags: number}}}
 *   `noPrice` with no bag price at all, `unquoted` when the price is only an estimate for an empty
 *   book, `unreadable` when the queue could not be walked (no reserve is better than a low one)
 */
/** Alchemy is paid for in gold, and a loop that runs dry stops: this much is never spent on bells. */
export const LOW_GOLD_BUFFER = 3_000_000;

export function bellBudget(walked, coins, pricing) {
    if (!Number.isFinite(pricing?.price) || pricing.price <= 0) return { status: 'noPrice' };
    if (!pricing.quoted) return { status: 'unquoted' };
    if (!walked) return { status: 'unreadable' };
    const { reserve: fees, spenders, estimated } = coinReserve(walked.stages);
    // The fees alone leave nothing for a price move or a low fee estimate, so the loop's buffer stays too
    const reserve = fees + LOW_GOLD_BUFFER;
    const can = bellsAffordable(coins, reserve, pricing);
    if (!can) return { status: 'noPrice' };
    return {
        status: 'ok',
        reserve,
        fees,
        buffer: LOW_GOLD_BUFFER,
        spenders,
        estimated,
        stoppedAt: walked.stoppedAt ?? null,
        can,
    };
}

/**
 * The gold flow of a batch the helper would queue, as stages in the shape {@link walkQueueCoins}
 * returns, so {@link coinReserve} reads them the same way as the queue's own rows.
 *
 * Only the legs the walk would actually queue are passed in (the caller has already taken off what the
 * game queue holds), so a leg already queued is in the walk once, not twice. Decompose is the only leg that
 * pays; coinify's proceeds are recorded as `earned` and, as for the queue, not counted on.
 *
 * @param {Object|null} loop - From `calculateStarfruitLoop`
 * @param {{decomposeActions?: number, coinifyActions?: number}|null} toQueue - Counts still to queue
 * @returns {Array<Object>|null} Stages in run order; empty when nothing pays; null when the decompose
 *   fee is not priced (never read as 0)
 */
export function batchStages(loop, toQueue) {
    const stages = [];
    const decompose = toQueue?.decomposeActions || 0;
    if (decompose > 0) {
        const perFruit = loop?.goldOutPerFruit;
        if (!Number.isFinite(perFruit) || perFruit < 0) return null;
        const fee = decompose * (loop.decomposeBulk || 1) * perFruit;
        stages.push({
            actionHrid: '/actions/alchemy/decompose',
            itemHrid: loop?.items?.starfruitHrid ?? null,
            label: 'Decompose (next set)',
            count: decompose,
            coinDelta: -fee,
            earned: 0,
            seconds: 0,
            estimated: false,
        });
    }
    const coinify = toQueue?.coinifyActions || 0;
    if (coinify > 0) {
        stages.push({
            actionHrid: '/actions/alchemy/coinify',
            itemHrid: loop?.items?.essenceHrid ?? null,
            label: 'Coinify (next set)',
            count: coinify,
            coinDelta: 0,
            earned: coinify * (loop?.coinsPerSuccess || 0) * (loop?.coinifyRate || 0),
            seconds: 0,
            estimated: true,
        });
    }
    return stages;
}

/**
 * The queue's walk with a batch's stages behind it. A queue that never ends (a row with no count) never
 * reaches the batch, so nothing is added then.
 *
 * @param {Object|null} walked - From {@link walkQueueCoins}
 * @param {Array<Object>|null} stages - From {@link batchStages}
 * @returns {Object|null} A walk; the same one when there is nothing to add or it cannot be added
 */
export function withBatchStages(walked, stages) {
    if (!walked || !stages?.length || walked.stoppedAt) return walked;
    return { ...walked, stages: [...walked.stages, ...stages] };
}
