/**
 * The Open loot walk: a custom inventory tab's chests and crates, each opened at the most it can (the stack, or the
 * keys held). The order is the tab's own while a value sort is on, else the stack worth most first. The walk itself is in
 * `tab-walk.js`. A stack is finished when the server answers with `loot_opened` for its item, and the "Opened Loot" window is closed before the next one.
 */

import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import { TabWalk, mostFirst } from './tab-walk.js';
import {
    closeLootModal,
    findItemMenu,
    findOpenButton,
    lootModals,
    rightClickOpenTile,
    setAmount,
} from './open-loot-game.js';
import { classifyLootEntries, lootName, openableNow } from '../../utils/open-loot-items.js';
import { expectedValueCalculator, treasureTracker } from '../../utils/bundle-bridge.js';
import { getItemPrices } from '../../utils/market-data.js';
import { calculatePriceAfterTax } from '../../utils/profit-helpers.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { getKeyCostInfo } from '../../utils/key-cost.js';
import { valueMark } from '../../utils/chest-value-minimum.js';
import { formatKMB, formatWithSeparator } from '../../utils/formatters.js';

export { PANEL_ID, SUMMARY_MS, WALK_Z } from './tab-walk.js';

/** How long a stack that vanished waits for its `loot_opened` before the step calls it gone */
const GONE_GRACE_MS = 1500;
/** An unopened chest must beat opening it by this much before the step says so */
const SELL_MARGIN = 1.05;

/**
 * What an opening paid, by the expected-value calculator's own prices (after tax).
 * @param {Array<{itemHrid: string, count: number}>} gained
 * @returns {{value: number, unpriced: number, estimated: number}|null} Null while the calculator cannot answer
 */
export function valueLoot(gained) {
    const calculator = expectedValueCalculator();
    if (!calculator?.isInitialized) return null;
    let value = 0;
    let unpriced = 0;
    let estimated = 0;
    for (const item of gained || []) {
        const resolved = item?.itemHrid ? calculator.resolveDropValue(item.itemHrid) : null;
        if (!Number.isFinite(resolved?.value)) {
            unpriced++;
            continue;
        }
        const sold = resolved.needsTax && dataManager.getItemDetails?.(item.itemHrid)?.isTradable === true;
        const each = sold ? calculatePriceAfterTax(resolved.value, calculator.MARKET_TAX) : resolved.value;
        value += each * (item.count || 0);
        unpriced += resolved.missingCount || 0;
        if (resolved.estimated || resolved.estimatedCount > 0) estimated++;
    }
    return { value, unpriced, estimated };
}

/** @param {{value: number, unpriced: number, estimated: number}|null} worth @returns {string} */
function worthText(worth) {
    if (!worth || (worth.unpriced > 0 && !(worth.value > 0))) return 'value unknown';
    const { prefix } = valueMark({ minimum: worth.unpriced > 0, guess: worth.estimated > 0 });
    return `${prefix}${formatKMB(worth.value)}`;
}

/**
 * Whether selling a chest unopened clearly beats opening it: the bid after tax against the expected contents less
 * the key. Said only when every figure is a real, complete one.
 * @param {string} hrid
 * @returns {{sell: number, open: number}|null}
 */
export function sellsForMore(hrid) {
    try {
        const details = dataManager.getItemDetails?.(hrid);
        const calculator = expectedValueCalculator();
        if (!details?.isTradable || !calculator?.isInitialized || isIronCowCharacter()) return null;
        const prices = getItemPrices(hrid);
        if (!prices || prices.bidEstimated || !(prices.bid > 0)) return null;
        const contents = calculator.calculateContainerValue(hrid);
        if (!Number.isFinite(contents?.expectedValue) || contents.missingCount > 0 || contents.estimatedCount > 0) {
            return null;
        }
        let key = 0;
        if (details.openKeyItemHrid) {
            // The key as the chest value panels cost it (bought or crafted, by the pricing mode)
            const cost = getKeyCostInfo(details.openKeyItemHrid);
            if (cost.estimated || !(cost.unitCost > 0)) return null;
            key = cost.unitCost;
        }
        const sell = calculatePriceAfterTax(prices.bid, calculator.MARKET_TAX);
        const open = contents.expectedValue - key;
        return sell > Math.max(0, open) * SELL_MARGIN ? { sell, open } : null;
    } catch (error) {
        console.error('[OpenLootWalk] Sell comparison failed:', error);
        return null;
    }
}

/**
 * Stacks by what they are expected to pay, most first. One whose contents cannot be valued goes last, and equals
 * keep the tab's order.
 * @param {Array<{hrid: string}>} items
 * @returns {Array<{hrid: string}>} A new list
 */
export function byWorth(items) {
    const calculator = expectedValueCalculator();
    if (!calculator?.isInitialized) return [...items];
    return mostFirst(items, (hrid) => {
        try {
            const each = calculator.calculateContainerValue(hrid)?.expectedValue;
            return Number.isFinite(each) ? each * openableNow(hrid).count : null;
        } catch (error) {
            console.error('[OpenLootWalk] Chest value failed:', error);
            return null;
        }
    });
}

/**
 * The stacks to open and the ones left out: in the order given when that is the tab's value sort, else by worth.
 * @param {Array<string>} entries
 * @param {{sorted?: boolean}} [options]
 */
function classify(entries, { sorted = false } = {}) {
    const { items, skipped } = classifyLootEntries(entries);
    return { items: sorted ? items : byWorth(items), skipped };
}

/** The last opening's two windows: the game's "Opened Loot" and the treasure tracker's figures beside it */
function closeLastOpening() {
    closeLootModal();
    treasureTracker()?.closeOpening?.();
}

/** Ask the calculator to start (its own setting may be off) and redraw when it can price */
async function startExpectedValue(walk) {
    const calculator = expectedValueCalculator();
    if (!calculator || calculator.isInitialized) return;
    try {
        await calculator.initialize();
    } catch (error) {
        console.error('[OpenLootWalk] Expected value start failed:', error);
    }
    if (!walk.active) return;
    if (!walk.sorted) {
        // The stack already up stays; the ones after it can be ordered now
        const upNext = walk.index + 1;
        walk.steps = [...walk.steps.slice(0, upNext), ...byWorth(walk.steps.slice(upNext))];
    }
    walk._render();
}

/** The server's answer. It finishes the step only when it names the step's item: whoever pressed Open. */
function onLootOpened(walk, data, context) {
    if (!walk.active || dataManager.isFromActiveSocket?.(context) === false) return;
    const step = walk.steps[walk.index];
    // A step already dropped as gone still takes its answer, should it arrive late
    if (!step || (walk.result && !step.gone) || data?.openedItem?.itemHrid !== step.hrid) return;
    if (!walk._sameCharacter()) return;
    if (step.gone) {
        step.gone = false;
        walk.skipped = walk.skipped.filter((item) => item.hrid !== step.hrid);
    }
    const count = Number(data.openedItem.count) || 1;
    const worth = valueLoot(data.gainedItems);
    walk.opened.push({ hrid: step.hrid, name: step.name, count, worth });
    walk._finishStep(`Opened ${formatWithSeparator(count)} ${step.name} · ${worthText(worth)} after tax`);
}

export const lootKind = {
    id: 'loot',
    name: 'Open loot',
    verb: 'Open',
    gameButton: 'Open',
    buttonClass: 'toolasha-ct-loot-btn',
    running: 'Loot is already being opened.',
    empty: 'Opened 0',
    refusal: () => '',
    nothing: () => 'Nothing here can be opened.',
    classify,
    now: openableNow,
    findButton: findOpenButton,
    blocked: () => null,
    disabled: (walk) => walk._say(walk.text.disabled),
    beforePresent: closeLastOpening,
    /** The last opening's window is still being read: Done closes it, or the player does */
    resultOpen: () => lootModals().length > 0,
    begin() {},
    sending() {},
    started: startExpectedValue,

    listen(walk) {
        const onLoot = (data, context) => onLootOpened(walk, data, context);
        webSocketHook.on('loot_opened', onLoot);
        return [() => webSocketHook.off('loot_opened', onLoot)];
    },

    /** A stack that leaves the bag on its own, or changes, before it is opened. */
    itemsChanged(walk) {
        const step = walk.currentStep();
        if (!step || walk.waiting) return;
        const now = openableNow(step.hrid);
        if (now.count > 0) {
            if (now.count === step.count && now.keys === step.keys) return;
            Object.assign(step, now);
            const menu = findItemMenu(step.hrid);
            if (menu) setAmount(menu, step.count);
            walk._render();
            return;
        }
        // The game's own Open may empty the stack before its loot_opened arrives: give the answer time to land
        walk.timers.scheduleTimeout(() => {
            if (walk.currentStep() !== step || walk.waiting) return;
            const later = openableNow(step.hrid);
            if (later.count <= 0) walk._drop(step, later.reason);
        }, GONE_GRACE_MS);
    },

    /** The step's hover lines, its warnings, and whether selling beats opening */
    describe(step) {
        const title = [`${step.name} ×${formatWithSeparator(step.held)}`];
        const warnTitle = [];
        const notes = [];
        if (step.keyHrid) {
            title.push(
                `Uses ${formatWithSeparator(step.count)} ${lootName(step.keyHrid)} ` +
                    `(${formatWithSeparator(step.keys)} held)`
            );
        }
        if (step.keyHrid && step.count < step.held) {
            const short = `${formatWithSeparator(step.count)} of ${formatWithSeparator(step.held)}`;
            warnTitle.push(`Only enough keys for ${short}`);
            notes.push(`keys for ${short}`);
        }
        const worse = sellsForMore(step.hrid);
        if (worse) {
            warnTitle.push(
                `Sells for more unopened: ${formatKMB(worse.sell)} each after tax, opening averages ` +
                    formatKMB(worse.open)
            );
            notes.push('sells for more unopened');
        }
        return { title, warnTitle, notes, worse };
    },

    /** A stack that one press opens, by a right click of its tile: see `TabWalk#_isDirect` */
    single: {
        eligible(step) {
            if (step.count !== 1 || lootKind.describe(step).notes.length > 0) return false;
            // Until the calculator has started, a chest that could be sold may still have its warning to come
            const calculator = expectedValueCalculator();
            const unknown = calculator && !calculator.isInitialized && !isIronCowCharacter();
            return !(unknown && dataManager.getItemDetails?.(step.hrid)?.isTradable);
        },
        open: (hrid) => rightClickOpenTile(hrid),
    },

    /** The closing words: what was opened, what it was worth, and any chest left for want of a key. */
    summary(walk) {
        const count = walk.opened.reduce((sum, item) => sum + item.count, 0);
        const total = { value: 0, unpriced: 0, estimated: 0 };
        for (const { worth } of walk.opened) {
            total.value += worth?.value || 0;
            total.unpriced += worth ? worth.unpriced : 1;
            total.estimated += worth?.estimated || 0;
        }
        let text = `Opened ${formatWithSeparator(count)}`;
        if (walk.opened.length) text += ` · ${worthText(total)}`;
        const keyless = walk.skipped.filter((item) => item.keyMissing).map((item) => item.reason);
        for (const reason of new Set(keyless)) text += ` · ${reason}`;
        return text;
    },

    summaryHover: () => ['Value is after tax.'],
};

const openLootWalk = new TabWalk(lootKind);

export default openLootWalk;
