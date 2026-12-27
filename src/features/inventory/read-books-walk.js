/**
 * The Read books walk: a custom inventory tab's ability books, each read at the full stack, in the tab's
 * own order while a value sort is on, else the most expensive stack first. The walk itself is in `tab-walk.js`.
 *
 * Reading cannot be undone, so the first press of a book only brings up its popup. The game answers a read with
 * `items_updated` (the smaller stack) and then `abilities_updated`; there is no window to close. An ability not
 * learned yet takes one book however many are sent, so the walk stays on that stack and the rest is read by two
 * more presses.
 */

import dataManager from '../../core/data-manager.js';
import webSocketHook from '../../core/websocket.js';
import { TabWalk, mostFirst } from './tab-walk.js';
import { findItemMenu, findLearnButton, setAmount } from './open-loot-game.js';
import {
    abilityLevel,
    classifyBookEntries,
    isFighting,
    isInLabyrinth,
    readableNow,
} from '../../utils/read-book-items.js';
import { heldLoot } from '../../utils/open-loot-items.js';
import { getItemPrices } from '../../utils/market-data.js';
import { formatWithSeparator } from '../../utils/formatters.js';

/** How long a stack that shrank waits for its `abilities_updated` before it is taken for something else */
const GONE_GRACE_MS = 1500;
const COMBAT_REFUSAL = "Can't read books during combat.";
const COMBAT = [`${COMBAT_REFUSAL} Press Read again after the fight.`, "can't read in combat"];

/** @param {number} count @param {string} one @param {string} many @returns {string} */
const counted = (count, one, many) => `${formatWithSeparator(count)} ${count === 1 ? one : many}`;

/** @param {number|null} from - null for an ability learned in this walk @param {number} to @returns {string} */
const levels = (from, to) => (from === null ? `learned, Lv ${to}` : `Lv ${from} → ${to}`);

/** What a stack of books costs to buy (the bid when nobody sells one), or null @param {string} hrid */
function stackPrice(hrid) {
    const prices = getItemPrices(hrid);
    const each = prices?.ask ?? prices?.bid;
    return each > 0 ? each * heldLoot(hrid) : null;
}

/**
 * The books to read and the ones left out: in the order given when that is the tab's value sort, else by price.
 * @param {Array<string>} entries
 * @param {{sorted?: boolean}} [options]
 */
function classify(entries, { sorted = false } = {}) {
    const { items, skipped } = classifyBookEntries(entries);
    return { items: sorted ? items : mostFirst(items, stackPrice), skipped };
}

/** The server's answer to a read, whoever pressed Learn */
function onAbilities(walk, data, context) {
    if (!walk.active || dataManager.isFromActiveSocket?.(context) === false) return;
    const step = walk.steps[walk.index];
    if (!step || (walk.result && !step.gone)) return;
    const ability = data?.endCharacterAbilities?.find((entry) => entry?.abilityHrid === step.abilityHrid);
    if (!ability || !walk._sameCharacter()) return;
    // The items arrive first: the stack's fall since it was last settled is what was read. No fall, no read
    const count = step.baseline - heldLoot(step.hrid);
    if (count <= 0) return;
    if (step.gone) {
        step.gone = false;
        walk.skipped = walk.skipped.filter((item) => item.hrid !== step.hrid);
    }
    const to = Number(ability.level) || 1;
    walk.opened.push({ hrid: step.hrid, name: step.name, count, from: step.levelBefore, to });
    step.done = true;
    step.levelBefore = to;
    step.baseline = step.lastHeld = heldLoot(step.hrid);
    walk.again = step.baseline > 0;
    walk._finishStep(`Read ${formatWithSeparator(count)} ${step.name} · Lv ${to}`);
}

export const booksKind = {
    id: 'books',
    name: 'Read books',
    verb: 'Read',
    gameButton: 'Learn',
    buttonClass: 'toolasha-ct-books-btn',
    running: 'Books are already being read.',
    empty: 'Read 0 books',
    refusal: () => (isFighting() ? COMBAT_REFUSAL : ''),
    nothing: (skipped) =>
        skipped.length ? `Nothing here can be read: ${skipped[0].reason}` : 'Nothing here can be read.',
    classify,
    now: readableNow,
    findButton: findLearnButton,
    blocked: () => (isFighting() ? COMBAT : null),
    beforePresent() {},
    resultOpen: () => false,
    started() {},

    /** Learn disabled outside a fight: the book is left out, in the game's own words. In a labyrinth it is the fight */
    disabled(walk, step, button) {
        if (isInLabyrinth()) return walk._say(COMBAT);
        walk._drop(step, `the game's button says "${button.textContent.trim()}"`);
        return false;
    },

    begin(step) {
        if (step.levelBefore === undefined) step.levelBefore = abilityLevel(step.abilityHrid);
        step.baseline = step.lastHeld = step.held;
    },

    sending(step) {
        step.baseline = step.lastHeld = step.held;
    },

    listen(walk) {
        const onAnswer = (data, context) => onAbilities(walk, data, context);
        webSocketHook.on('abilities_updated', onAnswer);
        const onActions = () => {
            // The fight ended: the line saying a press was refused for it goes too
            if (walk.message === COMBAT && !isFighting()) walk.message = null;
            walk._render();
        };
        dataManager.on('actions_updated', onActions);
        return [
            () => webSocketHook.off('abilities_updated', onAnswer),
            () => dataManager.off?.('actions_updated', onActions),
        ];
    },

    /**
     * The stack changed. A drop adds to what a read is measured against. A fall is either a read, whose answer
     * follows, or a sale or the like: it gets a moment before the step takes the new count.
     */
    itemsChanged(walk) {
        const step = walk.steps[walk.index];
        if (!step || (walk.result && !step.gone)) return;
        const held = heldLoot(step.hrid);
        if (held > step.lastHeld) step.baseline += held - step.lastHeld;
        step.lastHeld = held;
        if (walk.waiting || walk.result) return;
        const now = readableNow(step.hrid);
        if (now.count > 0 && now.count !== step.count) {
            Object.assign(step, now);
            const menu = findItemMenu(step.hrid);
            if (menu) setAmount(menu, step.count);
            walk._render();
        }
        if (held >= step.baseline && now.count > 0) return;
        walk.timers.scheduleTimeout(() => {
            if (walk.currentStep() !== step || walk.waiting) return;
            const later = readableNow(step.hrid);
            if (later.count <= 0) walk._drop(step, later.reason);
            else step.baseline = step.lastHeld = later.held;
        }, GONE_GRACE_MS);
    },

    describe(step) {
        const level = abilityLevel(step.abilityHrid);
        const title = [
            `${step.name} ×${formatWithSeparator(step.held)}`,
            level === null ? 'Not learned yet: the first read uses one book' : `Lv ${level}`,
            'Reading uses the books up',
        ];
        // The whole stack is sent, but learning takes one: the label says so, since a phone has no hover
        return { title, warnTitle: [], notes: [], worse: null, uses: level === null ? 1 : step.count };
    },

    /** Books read, abilities they went into, and any book left out with why */
    summary(walk) {
        const count = walk.opened.reduce((sum, item) => sum + item.count, 0);
        let text = `Read ${counted(count, 'book', 'books')}`;
        const abilities = new Set(walk.opened.map((item) => item.hrid)).size;
        if (abilities) text += ` · ${counted(abilities, 'ability', 'abilities')}`;
        const reasons = new Map();
        for (const { reason } of walk.skipped) {
            if (reason !== 'skipped') reasons.set(reason, (reasons.get(reason) || 0) + 1);
        }
        if (reasons.size) {
            const total = [...reasons.values()].reduce((a, b) => a + b, 0);
            const why = [...reasons].map(([reason, n]) => (reasons.size > 1 ? `${n} ${reason}` : reason));
            text += ` · ${formatWithSeparator(total)} left out (${why.join(', ')})`;
        }
        return text;
    },

    summaryHover(walk) {
        const byBook = new Map();
        for (const { hrid, name, from, to } of walk.opened) {
            const seen = byBook.get(hrid);
            if (seen) seen.to = to;
            else byBook.set(hrid, { name, from, to });
        }
        return [...byBook.values()].map(({ name, from, to }) => `${name}: ${levels(from, to)}`);
    },
};

const readBooksWalk = new TabWalk(booksKind);

export default readBooksWalk;
