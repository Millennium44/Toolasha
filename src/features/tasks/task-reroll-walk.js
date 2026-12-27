/**
 * Guided task reroll walk.
 *
 * Working a full task board down to something worth doing is a lot of clicking:
 * open a card's chooser, pay, look at what arrived, decide, pay again, and on
 * to the next card. This walks that for you — but it walks it, it does not run
 * it.
 *
 * **One user click is one game action, always.** Pressing the walk's button
 * performs exactly one click on exactly one of the game's own buttons and then
 * stops and tells you what the next press would do. Nothing is chained, nothing
 * is queued, nothing fires on a timer or off a websocket message: opening a
 * card's chooser is one press, paying for the reroll is the next, closing the
 * chooser is another. The only work this module does between presses is reading
 * the board and writing a label.
 *
 * The presses that spend — a reroll payment, the free reroll, a discard
 * confirm — go through the game's own React handler (`clickThroughReact`),
 * because their handlers refuse a plain DOM click without `isTrusted`. Should
 * a payment ever go unanswered anyway, that one card falls back to a manual
 * step: the walk highlights the exact button and asks the player for the
 * press, whose real click always counts.
 *
 * The rules come from what the player has already configured elsewhere:
 *
 *  - the reroll-protection list (the shield popup) — a protected task is left
 *    exactly where it is, and the walk moves past it;
 *  - a task 75% or more done (`isNearlyDone`) is left the same way, whatever else says: no reroll, free or
 *    paid, and no discard;
 *  - that same popup's "Block rerolls at &lt;coins&gt; &lt;cowbells&gt;"
 *    thresholds — the walk stops rerolling a task the moment its *next* reroll
 *    would cost that much or more. There is no second reroll budget to keep in
 *    step with it: a walk that gave up after three rerolls while the shield
 *    popup was still happy to pay, or the reverse, was two rules for one
 *    decision and the player had to hold both;
 *  - `tasks_rerollWalkCurrency` — which of the two currencies to spend, when
 *    both are still under their threshold;
 *  - `tasks_rerollWalkTrashAtLimit` — what to do with a task whose reroll
 *    options are both blocked: offer the trash can, or move past it.
 *
 * ## What the next reroll costs
 *
 * The game doubles a task's reroll price each time it is used, per currency and
 * per task: 10K → 20K → 40K → 80K → 160K → 320K coins, and 1 → 2 → 4 → 8 → 16 →
 * 32 cowbells, each capped at the last step (task-reroll-prices.js). That prices a card
 * whose chooser is shut. When the chooser is open its own Pay buttons are the
 * source of truth instead — they are what the click will actually spend, and a
 * build that changes the progression changes them first.
 *
 * The two prices are then compared in the one unit that makes them comparable:
 * coins. A cowbell is valued the way the task profit display values it (through
 * the Bag of 10 Cowbells on the market), so "2🔔" and "20K🪙" can be put side by
 * side and the cheaper one picked — and the label says which and why, because a
 * walk quietly spending cowbells is a walk you find out about later.
 *
 * ## What it has spent
 *
 * The walk keeps a running total of the coins and cowbells it has paid, priced
 * from the chooser button each payment actually pressed, and says it on the
 * label and in the finished summary. It is a readout and nothing more: no
 * budget, no governor, no second stopping rule — that decision is settled
 * above and stays settled. The total exists because the alternative was
 * reconstructing it from your coin balance afterwards.
 *
 * ## A card that cannot be pressed
 *
 * A card whose own button is missing, greyed out or opens nothing, or whose menu has nothing to press, is passed
 * over once per walk and named with the reason when the walk ends. What refuses every card alike (the game is
 * disconnected, or no reroll left on the board can be paid for) stops the walk at once instead.
 *
 * Before every click the board is re-read and compared against what was
 * planned. If the card in that slot is not the card the label is about — the
 * game re-ordered the board, a task completed, a reroll landed differently than
 * expected — the walk clicks nothing and plans again from what is actually
 * there, so a board the combat ticks redraw constantly never turns one walk
 * into a string of restarts.
 */

import config from '../../core/config.js';
import connectionState from '../../core/connection-state.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import storage from '../../core/storage.js';
import webSocketHook from '../../core/websocket.js';
import { GAME } from '../../utils/selectors.js';
import { formatKMB } from '../../utils/formatters.js';
import { clickThroughReact } from '../../utils/react-click.js';
import { blockHeldKey } from '../../utils/action-press.js';
import taskSorter from './task-sorter.js';
import { hasCoarsePointer, lacksHover } from '../../utils/mobile.js';
import { dockWhenNarrow } from '../../utils/responsive-dock.js';
import { followAnchorOnScroll } from '../../utils/follow-anchor.js';
import { createMutationWatcher } from '../../utils/dom-observer-helpers.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { characterKey, readScopedFrom } from '../../utils/character-key.js';
import { captureOwner, stillOurs, noteTeardown } from '../../utils/init-ownership.js';
import {
    createFloatingWidget,
    widgetCheckboxRow,
    widgetDivider,
    widgetNote,
    widgetReadOnlyRow,
    widgetSelectRow,
} from '../../utils/floating-widget.js';
import performanceMonitor from '../../utils/performance-monitor.js';
import { cardTaskKey } from './task-card-state.js';
import { questForTaskCard } from './task-card-quest.js';
import taskRerollProtection from './task-reroll-protection.js';
import { withOwedChanges } from './task-stored-list.js';
import { getCowbellValue } from './task-profit-calculator.js';
import { GAME_COLORS, stopButtonHover, styleGameButton } from '../../utils/game-look.js';
import { findRerollOptions, hasMooPass, isButtonUnavailable } from './task-reroll-options.js';
import { coinRerollPrice } from './task-reroll-prices.js';

const CHIP_ID = 'mwi-task-reroll-walk-chip';
const BUTTON_CLASS = 'mwi-task-reroll-walk-btn';
const PROTECTED_KEY_PREFIX = 'taskProtectedHrids';
const PANEL_POSITION_KEY = 'taskRerollWalkPanelPosition';
/** The game's own small toolbar button, as the Merged crafting walk button wears it */
const TOOLBAR_BUTTON_CLASS = 'Button_button__1Fe9z Button_small__3fqC7';
/** The Merged crafting walk button's id (src/features/crafting-plan/task-crafting-train.js) */
const MERGED_WALK_BUTTON_ID = 'mwi-task-train-button';
/** Wide enough for a label like "▶ Claim: Defeat - Boomy"; longer ones end in an ellipsis */
const DOCKED_MAIN_WIDTH = '170px';

/**
 * The walk's hover help, kept as text so a device with no hover can read it too: the info control
 * (shown only there) lists these, and the buttons' `title`s still carry the same words.
 */
const TOUCH_MIN_HEIGHT = '32px';
const TOGGLE_HELP =
    'Reroll walk: show or hide the walk panel. The walk steps down the board one click at a time, ' +
    'leaves protected tasks and tasks 75% or more done alone, and stops rerolling a task once the shield ' +
    'popup would block the next reroll.';
const SORT_HELP =
    'Sort the board now, the same way the Sort Tasks button does. One press, one sort — nothing is ' +
    'automated and the walk is not disturbed.';
const CLOSE_HELP = 'Hide the walk. A run in progress stops here, and the board is left exactly as it is.';
const PAY_HELP =
    'Cheapest compares the two prices in coins, valuing a cowbell through the Bag of 10 Cowbells. ' +
    'A free reroll is always taken first.';
const TRASH_HELP = 'Offer the red trash can rather than leaving the task on the board. Off: the walk moves past it.';

// The chip sits below the game's own modal layer (its modals run z 200-1000)
// so opening a profile or any dialog over it wins — the shared floating-panel
// z (1100) otherwise leaves the chip covering a focused modal.
const CHIP_Z_INDEX = 150;

/** The board's "You have N unread tasks" notice, whose one button reads them */
const UNREAD_NOTICE = '[class*="TasksPanel_unreadTasks"]';
/** Purple's Gift card on the task panel: found by the game's class, not by its (translated) words */
const PURPLES_GIFT = '[class*="TasksPanel_purplesGift"]';

/** How many Read presses to offer before walking on past a notice that will not clear */
const READ_PRESS_LIMIT = 3;

/** How long the walk waits for the game to redraw a card after a UI-only click */
const UI_SETTLE_MS = 120;
/** How long it waits for a reroll or discard to come back from the server */
const SERVER_SETTLE_MS = 2500;
/** One frame: an early re-plan waits this long so a burst of board mutations makes one re-plan */
const FRAME_MS = 16;

/** The same ladder in cowbells, which starts at one */
const COWBELL_REROLL_CAP = 32;

/** Free rerolls a MooPass gives each task */
const FREE_REROLLS_PER_TASK = 1;

/** The shield popup's defaults, so a character who never opened it is not blocked early */
const DEFAULT_COIN_THRESHOLD = 320000;
const DEFAULT_COWBELL_THRESHOLD = 32;

/** The shield popup's three cap records, which this walk reads but never writes */
const CAP_BASES = ['taskCapProtection', 'taskCapCoinThreshold', 'taskCapCowbellThreshold'];

/**
 * Every key a scoped read of the cap records can touch, for one `getMany`.
 *
 * Both forms of each: `readScopedFrom` resolves the scoped key first and falls
 * back to the bare one for a pre-scoping install, and a key missing from the
 * batch reads as absent.
 * @returns {Array<string>} Scoped and bare keys, in that order per record
 */
function capKeys() {
    return CAP_BASES.flatMap((base) => [characterKey(base), base]);
}

/** @returns {string} The protected-task list's key for the current character */
function protectedStorageKey() {
    const charId = dataManager.getCurrentCharacterId() || 'default';
    return `${PROTECTED_KEY_PREFIX}_${charId}`;
}

/**
 * @param {number} coins - An amount of coins
 * @returns {string} The amount with its icon
 */
function coinLabel(coins) {
    return `${formatKMB(coins)}\u{1FA99}`;
}

/**
 * @param {number} cowbells - An amount of cowbells
 * @returns {string} The amount with its icon
 */
function cowbellLabel(cowbells) {
    return `${cowbells}\u{1F514}`;
}

/**
 * What the task's next reroll costs in each currency, by the game's own ladder.
 *
 * Each currency doubles independently and caps: paying coins five times does
 * not make the first cowbell reroll any dearer.
 *
 * @param {Object|null} quest - The card's characterQuest
 * @returns {{coin: number, cowbell: number}|null} Costs, or null when unreadable
 */
export function nextRerollCosts(quest) {
    if (!quest) return null;
    const cowbellCount = Number(quest.cowbellRerollCount) || 0;
    return {
        coin: coinRerollPrice(quest.coinRerollCount),
        cowbell: Math.min(Math.pow(2, cowbellCount), COWBELL_REROLL_CAP),
    };
}

/**
 * Whether the game would offer this task's MooPass free reroll, from the task itself: each task has one
 * (the client's MOO_PASS_FREE_TASK_REROLLS), counted in `mooPassRerollCount`, and while it is unspent the
 * chooser shows nothing else. A task without that count is not guessed at.
 * @param {Object|null} quest - The card's characterQuest
 * @returns {boolean}
 */
function hasFreeRerollLeft(quest) {
    const used = quest?.mooPassRerollCount;
    return Number.isFinite(used) && used < FREE_REROLLS_PER_TASK && hasMooPass();
}

/**
 * What the open chooser says the next reroll costs, which beats the formula.
 *
 * @param {Array<Object>} options - From `findRerollOptions`
 * @returns {{coin: number|null, cowbell: number|null, free: boolean}}
 */
export function costsFromChooser(options) {
    const costs = { coin: null, cowbell: null, free: false };
    for (const option of options || []) {
        if (!option.available) continue;
        if (option.kind === 'free') {
            costs.free = true;
        } else if (option.cost !== null && option.cost !== undefined) {
            costs[option.kind] = option.cost;
        }
    }
    return costs;
}

/**
 * Whether a task is too far along to give up: 75% or more of its goal. A task with no goal to measure against
 * is not. Whole numbers throughout, so exactly three quarters counts.
 * @param {Object|null} quest - The card's characterQuest
 * @returns {boolean}
 */
export function isNearlyDone(quest) {
    const goal = Number(quest?.goalCount);
    return goal > 0 && Number(quest.currentCount) * 4 >= goal * 3;
}

/**
 * Which reroll to buy, and why — or that both are blocked.
 *
 * "Blocked" is exactly what the shield popup means by it: a cost at or above
 * the threshold that popup was set to. The comparison between the two live
 * options is done in coins, because that is the only unit both are quotable in;
 * a free reroll skips all of it, being cheaper than everything.
 *
 * Three states, not two, and the third is what `atCap` exists to keep apart: an
 * option can be over the player's cap, or it can simply not be buyable this
 * instant — no price for it, or an open chooser refusing it. Only the first is
 * a verdict about the task, and only the first may end in a discard. Reading
 * the second as the first is how a card with 10K spent, a 20K next coin reroll
 * and an 80K cap was announced as "both reroll options blocked" and offered up
 * for the trash.
 *
 * @param {Object} params - Prices, limits and taste
 * @param {number|null} params.coin - Next coin reroll's cost
 * @param {number|null} params.cowbell - Next cowbell reroll's cost
 * @param {boolean} [params.free] - Is a free reroll on offer right now?
 * @param {number} params.coinThreshold - Block coins at this cost
 * @param {number} params.cowbellThreshold - Block cowbells at this cost
 * @param {number} params.cowbellValue - What one cowbell is worth in coins
 * @param {string} [params.preference] - 'auto', 'cowbell' or 'coin'
 * @param {boolean} [params.coinOffered=true] - Is a coin option pressable right now?
 * @param {boolean} [params.cowbellOffered=true] - Is a cowbell option pressable right now?
 * @returns {{currency: string|null, cost: number|null, costLabel: string, why: string, atCap: boolean}}
 */
export function chooseReroll({
    coin,
    cowbell,
    free,
    coinThreshold,
    cowbellThreshold,
    cowbellValue,
    preference,
    coinOffered = true,
    cowbellOffered = true,
}) {
    if (free) return { currency: 'free', cost: 0, costLabel: 'free', why: '', atCap: false };

    const coinPriced = coin !== null && coin !== undefined;
    const cowbellPriced = cowbell !== null && cowbell !== undefined;
    const coinCapped = coinPriced && coin >= coinThreshold;
    const cowbellCapped = cowbellPriced && cowbell >= cowbellThreshold;
    const coinOk = coinPriced && !coinCapped && coinOffered !== false;
    const cowbellOk = cowbellPriced && !cowbellCapped && cowbellOffered !== false;

    if (!coinOk && !cowbellOk) {
        // Both priced and both over the cap is the player's own ceiling saying
        // no, which a discard may answer. Anything else is the walk not being
        // able to see, which it may not.
        const atCap = coinCapped && cowbellCapped;
        return {
            currency: null,
            cost: null,
            costLabel: '',
            why: atCap ? 'both reroll options blocked' : 'no reroll on offer',
            atCap,
        };
    }

    const takeCoin = (why) => ({ currency: 'coin', cost: coin, costLabel: coinLabel(coin), why, atCap: false });
    const takeCowbell = (why) => ({
        currency: 'cowbell',
        cost: cowbell,
        costLabel: cowbellLabel(cowbell),
        why,
        atCap: false,
    });

    if (!coinOk) return takeCowbell(coinCapped ? 'coins blocked' : 'coins not on offer');
    if (!cowbellOk) return takeCoin(cowbellCapped ? 'cowbells blocked' : 'cowbells not on offer');
    if (preference === 'cowbell') return takeCowbell('preferred');
    if (preference === 'coin') return takeCoin('preferred');

    // Both are live and neither is blocked, so it comes down to what they cost
    // A cowbell nobody could price is not a free one
    if (!(Number(cowbellValue) > 0)) return takeCoin('cowbell price unknown');
    const cowbellCoins = cowbell * Number(cowbellValue);
    if (cowbellCoins <= coin) {
        return takeCowbell(`≈${formatKMB(cowbellCoins)}, cheaper than ${coinLabel(coin)}`);
    }
    return takeCoin(`cheaper than ${cowbellLabel(cowbell)} ≈${formatKMB(cowbellCoins)}`);
}

/**
 * The reroll option a walk should press, out of what the chooser is offering.
 *
 * Free first, because it costs nothing. After that the currency the plan priced
 * is pressed, so the button clicked is the button the label named; with no
 * currency named it falls back to cowbells before coins, which is what a player
 * setting out to reroll a whole board is normally spending.
 *
 * @param {Array<{kind: string, available: boolean}>} options - What the chooser offers
 * @param {string|null} [currency] - The currency the plan chose
 * @returns {Object|null} The option to press, or null when none is available
 */
export function preferredRerollOption(options, currency = null) {
    const usable = (options || []).filter((option) => option.available);
    const free = usable.find((option) => option.kind === 'free');
    if (free) return free;
    if (currency && currency !== 'free') {
        return usable.find((option) => option.kind === currency) || null;
    }
    for (const kind of ['cowbell', 'coin']) {
        const match = usable.find((option) => option.kind === kind);
        if (match) return match;
    }
    return null;
}

/** The line under the toolbar that says why the docked walk passed cards over */
const SKIP_LINE_ID = 'mwi-task-reroll-walk-skips';

/** The longest list of skip reasons the floating panel's finished chip writes out */
const DONE_REASONS_MAX_LENGTH = 40;

/**
 * What the walk should do about one card.
 *
 * @param {Object} params - The card's situation
 * @param {boolean} params.completed - Is it waiting to be claimed?
 * @param {boolean} params.isProtected - Is it on the protected list?
 * @param {Object|null} params.choice - From `chooseReroll`, or null when unreadable
 * @param {boolean} params.trashAtLimit - Discard a task whose options are both blocked?
 * @param {boolean} [params.refused] - Did this walk already find nothing to press in this task's menu?
 * @param {boolean} [params.nearlyDone] - Is it 75% or more done (`isNearlyDone`)? Never rerolled or discarded
 * @returns {{action: string, reason: string, retryable?: boolean}} 'reroll', 'trash' or
 *   'skip', why, and whether the skip is a moment's state rather than a fact about the task
 */
export function verdictForCard({ completed, isProtected, choice, trashAtLimit, refused = false, nearlyDone = false }) {
    if (completed) return { action: 'skip', reason: 'ready to claim' };
    if (isProtected) return { action: 'skip', reason: 'protected' };
    if (nearlyDone) return { action: 'skip', reason: 'nearly done' };
    // A card whose price cannot be read cannot be judged either, and guessing is
    // how a walk rerolls something the player was keeping
    if (!choice) return { action: 'skip', reason: 'unreadable' };
    if (refused && choice.currency) return { action: 'skip', reason: 'no reroll on offer' };
    if (!choice.currency) {
        // Only `atCap` — both options priced, both at or over the player's own
        // ceiling — may end a task. Nothing to press is a card to come back to,
        // not a card to destroy.
        if (trashAtLimit && choice.atCap) return { action: 'trash', reason: choice.why || 'blocked' };
        // Not at cap means the walk could not *see* a buyable option, which is
        // what an open chooser looks like for the moment the game spends
        // answering the last payment. That is a wait, not a verdict about the
        // task — see the retry in `_plan`.
        return { action: 'skip', reason: choice.why || 'blocked', retryable: !choice.atCap };
    }
    return { action: 'reroll', reason: choice.costLabel + (choice.why ? ` (${choice.why})` : '') };
}

/** How many short waits a chooser may stay unpressable before the walk gives up on it */
const PENDING_RETRY_LIMIT = 12;

/** How many short waits a card's own Reroll or trash button may be missing or greyed out before it is passed over */
const BUTTON_RETRY_LIMIT = 3;

/** How many presses on a card's Reroll button may open no menu before the card is passed over */
const OPEN_PRESS_LIMIT = 3;

/**
 * How many short waits a paid reroll may go unanswered before the walk stops.
 *
 * Longer than {@link PENDING_RETRY_LIMIT} and past {@link SERVER_SETTLE_MS},
 * because this one is waiting on the server rather than on a React re-render.
 */
const PAID_WAIT_LIMIT = 25;

/**
 * How long after the label starts offering another press a Pay or Confirm discard click is ignored: a quick second
 * click would pay the new price, or lose the task, before the label has been read.
 */
const RELABEL_GUARD_MS = 700;

/**
 * Whether a mutation batch could have put a task list into the page: an added
 * subtree holding one, or a class change that makes an element one. A class
 * change elsewhere cannot, since the list is matched on its own class.
 * @param {MutationRecord[]} mutations - Observer batch
 * @returns {boolean}
 */
export function mutationsMayMountBoard(mutations) {
    for (const mutation of mutations) {
        if (mutation.type === 'attributes') {
            if (mutation.target?.matches?.(GAME.TASK_LIST)) return true;
            continue;
        }
        for (const node of mutation.addedNodes || []) {
            if (node.nodeType !== 1) continue;
            if (node.matches?.(GAME.TASK_LIST) || node.querySelector?.(GAME.TASK_LIST)) return true;
        }
    }
    return false;
}

class TaskRerollWalk {
    constructor() {
        this.isInitialized = false;
        this.unregisterHandlers = [];
        this.timerRegistry = createTimerRegistry();
        /**
         * The post-read sort's own timer, kept out of {@link timerRegistry}.
         *
         * Every re-plan clears that registry, and a `quests_updated` — which
         * reading tasks is guaranteed to produce — re-plans. The sort was
         * therefore cancelled by the very message that proved the read had
         * worked, on every board, every time.
         */
        this.sortTimerRegistry = createTimerRegistry();
        /**
         * The one-frame timer behind an early re-plan. Its own registry for the same reason as the sort's:
         * `_replanSoon` clears {@link timerRegistry} and must not cancel the re-plan it is racing.
         */
        this.settleRegistry = createTimerRegistry();
        /** An early re-plan is already queued for this frame */
        this.frameQueued = false;
        /** The game's reply to the Read press has arrived */
        this.readReplied = false;
        /**
         * What the last press should change on the board, so the walk can re-plan the moment it does instead of
         * when a fixed timer runs out: `{ card, key, serverBound, replied }`. Read only; it never clicks.
         */
        this.settleWatch = null;
        /**
         * Start is reading the stored cap block because the shield popup is not up. The label says "Walking…" but
         * the walk is not waiting on a game answer: nothing may plan until the read lands, or a reply arriving
         * meanwhile would plan the first card under stale thresholds.
         */
        this.loadingStart = false;
        this.protectedHrids = new Set();
        /** The cap ceiling the current step was planned under */
        this.planCap = '';
        /** idle | ready | waiting | done | stopped */
        this.state = 'idle';
        /** Set by a plan that found the chooser drawn but unpressable; cleared each plan */
        this.pending = false;
        this.pendingRetries = 0;
        /** The card a `pay` press was just made on, and how it looked at the time */
        this.paidFor = null;
        this.paidWaits = 0;
        /** A payment the player pressed, billed only once the server answers it */
        this.pendingBill = null;
        /**
         * Paid rerolls pressed and not yet proven by the quest's reroll count, oldest first. One outlives the
         * wait for it: the reply can arrive after the walk has given up, or after the card has left the board.
         */
        this.openBills = [];
        /** When the label last changed to offer another press, 0 for never */
        this.relabeledAt = 0;
        /** The press the label last offered, from {@link _offerKey}; a wait in between does not forget it */
        this.offered = '';
        /** The tallies `summary` and `priorSummary` were written from, so a late payment can rewrite them */
        this.summaryTally = null;
        this.priorTally = null;
        /**
         * What each card's own open chooser quoted, by task signature.
         *
         * The ladder is a prediction and the chooser is the truth, and when the
         * two disagree on a card near the threshold the walk used to oscillate:
         * predict affordable, open, read blocked, close, predict affordable
         * again. Once a chooser has spoken, its prices stand in for the ladder
         * until that quest slot's reroll counts move.
         *
         * Keyed by quest id and reroll counts, NOT by the card's task signature:
         * two cards can carry the same task with the same goal, and a
         * name-keyed memory let one card's over-cap prices condemn the other's
         * fresh 10K reroll — the walk offered to trash tasks it had never even
         * priced. The quest id is the slot's own; the counts retire the entry
         * the moment a reroll (or anything else) moves them.
         */
        this.chooserQuotes = new Map();
        /** Quotes an automatic restart hands its new walk (see `_rearmIfWork`) */
        this.carryQuotes = null;
        /** The game button a manual step is asking the player to press */
        this.highlightedButton = null;
        /**
         * Task signatures whose payment the walk pressed and the game never
         * answered. The walk's press goes through the React handler with a
         * synthetic event; if a build ever refuses that, the card's next
         * attempt is asked of the player instead — their real press always
         * counts — rather than pressed again into the void.
         */
        this.manualFor = new Set();
        /** Tasks (with their reroll counts) whose open menu had nothing to press, so this walk leaves them */
        this.refused = new Set();
        /** The tally whose skip line the player dismissed */
        this.dismissedSkips = null;
        /** Cards this walk could not press and has passed over, by their key; named in `tally.skipped` */
        this.unpressable = new Set();
        /** Presses on each card's Reroll button that have opened no menu so far */
        this.openPresses = new Map();
        /** Read presses made on the unread-tasks notice this walk */
        this.readPresses = 0;
        /** True between a Read press and the sort that follows it */
        this.awaitingReadSort = false;
        /** Whether this walk's closing Sort step has been pressed */
        this.endSorted = false;
        /** Whether any card press has been made — after that, Read is never offered */
        this.walkBegun = false;
        this.step = null;
        this.message = '';
        this.index = 0;
        /**
         * What the walk did and what it cost. The counts were always here; the
         * two spend totals are what the player was otherwise left to reconstruct
         * from their coin balance afterwards.
         */
        this.tally = { claimed: 0, kept: 0, rerolled: 0, trashed: 0, goldSpent: 0, cowbellsSpent: 0 };
        /**
         * The claim the walk just pressed and the game has not yet answered:
         * the card it was made on, the quest slot behind it and the task as it
         * read, so the press is counted only once the board proves it landed.
         */
        this.pendingClaim = null;
        this.claimWaits = 0;
        /**
         * The Purple's Gift press just made and not yet answered: the gift card's text as it read, so the press
         * is counted only once the card proves it landed.
         */
        this.pendingGift = null;
        this.giftWaits = 0;
        /** The last finished walk's summary, kept after its widget goes away */
        this.summary = '';
        /**
         * The summary of the walk a fresh one replaced. A finished walk starts the next one on its own when the
         * board has work again, and the account of what it did must stay readable until the new walk ends.
         */
        this.priorSummary = '';
        /** The board as the last look at a finished walk saw it, so only a changed board is looked at again */
        this.rearmSignature = null;
        /** Bumped by every start and every stop, so an in-flight start can tell it was abandoned */
        this.startGeneration = 0;
        this.coinThreshold = DEFAULT_COIN_THRESHOLD;
        this.cowbellThreshold = DEFAULT_COWBELL_THRESHOLD;
        /** The shield popup's cap-block switch — the thresholds mean nothing without it */
        this.capProtectionEnabled = false;
        this.widget = null;
        /** Which mount the live widget was built for, 'toolbar' or 'floating' */
        this.widgetMode = null;
        this.panelPosition = null;
        /** The ✕ puts the widget away until the header 🎲 asks for it back */
        this.hidden = false;
        this.boardWatcher = null;
        /** The last sync found no task list on the page; see `_idleWithoutBoard` */
        this.boardAbsent = false;
    }

    /** Set the walk up; its widget appears with the task board. */
    async initialize() {
        if (this.isInitialized) return;
        if (!config.getSetting('tasks_rerollWalk')) return;
        this.isInitialized = true;

        // The protected list, the widget's position and the six cap records in
        // one readonly transaction rather than five awaited round trips: at
        // startup a dozen features open their own reads at once, and each
        // transaction queues behind every one of theirs. Keys are built here,
        // before the read, so a switch landing inside it cannot make the read
        // and whatever is done with it name different characters.
        // A character switch tearing the feature down while this read is in
        // flight used to leave the resumed tail pushing its four
        // registrations into the `unregisterHandlers` array `disable()` had
        // already emptied — live handlers and observers with no handle to
        // remove them by. Three of the four redo idempotent work and self-heal
        // at the next switch's teardown, but the duplicate
        // `document.addEventListener('click', spendHandler, true)` is not: a
        // real click on the highlighted spend button would call
        // `_manualPressed()` once per leaked listener, visibly double-advancing
        // the walk on a single press.
        const ticket = captureOwner(this);
        try {
            const protectedKey = protectedStorageKey();
            const batch = await storage.getMany([protectedKey, PANEL_POSITION_KEY, ...capKeys()], 'settings');
            if (!stillOurs(ticket)) return;
            const protectedHrids = new Set(
                withOwedChanges(protectedKey, storage.parseJSON(batch.get(protectedKey), protectedKey, []))
            );
            await this._loadThresholds(batch);
            if (!stillOurs(ticket)) return;
            this.protectedHrids = protectedHrids;
            this.panelPosition = batch.get(PANEL_POSITION_KEY) ?? null;
        } catch (error) {
            console.error('[TaskRerollWalk] Loading the walk’s stored state failed:', error);
        }
        if (!stillOurs(ticket)) return;

        const unregisterPanel = domObserver.onClass('TaskRerollWalk-Panel', 'TasksPanel_taskSlotCount', (panel) => {
            this._injectButton(panel);
        });
        this.unregisterHandlers.push(unregisterPanel);

        // The widget belongs to the Tasks page: it appears with the board and
        // goes when the board does, rather than following the player around the
        // game offering to reroll something that is not on screen.
        this.boardWatcher = createMutationWatcher(
            document.body,
            (mutations) => {
                // Our own widget's writes must not feed back into this watcher:
                // a render that set a label fired the observer, which rendered,
                // which set the label… and the Tasks page froze solid
                const own = this.widget?.element;
                if (own && mutations.every((m) => own.contains(m.target))) return;
                // Off the Tasks page, with nothing up and no press waiting, the
                // sync below would only search the whole page for the task list
                // again — on every DOM change the game makes, a combat tick's
                // health bars included. Until a batch could have brought the
                // list in, that search can only answer "still absent".
                if (this._idleWithoutBoard() && !mutationsMayMountBoard(mutations)) return;
                this._syncWidget();
                this._settleCheck();
            },
            // class changes too: the game hides an inactive tab panel by class
            { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] }
        );
        this.unregisterHandlers.push(() => this.boardWatcher?.());
        // Switching the bar's position re-mounts it live, without a reload
        this.unregisterHandlers.push(
            config.onSettingChange('tasks_rerollWalkBarPosition', () => {
                this._removeWidget();
                this._syncWidget();
            })
        );
        this._syncWidget();

        // The only listener the walk has, and it does not click anything: it
        // reads the board again once the game has answered for the click the
        // player made, so the next label describes the task that actually
        // arrived rather than the one that was there before.
        const questHandler = (data) => {
            this._billFromQuests(data?.endCharacterQuests);
            // Progress redraws only text, which the board watcher does not see: a manual step's highlight must
            // not stay on a task this message carried to 75%
            if (this.state === 'ready' && this.step?.card && data?.endCharacterQuests?.some(isNearlyDone)) {
                this._replanSoon(UI_SETTLE_MS);
            }
            if (this.state !== 'waiting' || this.loadingStart) return;
            // The timer stays as the fallback; the reply additionally lets the board's redraw cut it short
            this._replanSoon(UI_SETTLE_MS);
            if (this.settleWatch) this.settleWatch.replied = true;
            this._settleCheck(true);
        };
        webSocketHook.on('quests_updated', questHandler);
        this.unregisterHandlers.push(() => webSocketHook.off('quests_updated', questHandler));

        // The game accepts a reroll payment only from a real user gesture — a
        // synthetic click on Pay lands as if it never happened (verified live
        // 2026-08-31; the open and Back presses still take synthetic clicks).
        // So a spend step is the player's press, not the walk's: the walk
        // highlights the button, and this listener is how it hears the press it
        // asked for. Capture phase, read-only — it never blocks or redirects
        // the click, it only does the walk's bookkeeping alongside it.
        const spendHandler = (event) => {
            if (!event.isTrusted) return;
            // Re-derived rather than trusted from the plan: the board redraws
            // between the plan and the press, and the confirm step never had a
            // button to carry in the first place
            const button = this.state === 'ready' && this.step?.manual ? this._buttonFor(this.step) : null;
            if (button && (button === event.target || button.contains(event.target))) this._manualPressed();
            else this._forgetBillsUnder(event.target);
        };
        document.addEventListener('click', spendHandler, true);
        this.unregisterHandlers.push(() => document.removeEventListener('click', spendHandler, true));
    }

    /**
     * Read the shield popup's cap block — the same keys it writes, per
     * character and through the same adopt-once migration, so the two features
     * cannot drift apart and an alt cannot inherit the main's thresholds.
     *
     * All three keys, switch included. The two numbers are the cap block's
     * settings, not standing rules of their own: with the block switched off
     * the popup itself lets every reroll through, and a walk that read only the
     * numbers went on refusing them.
     * @private
     */
    async _loadThresholds(prefetched = null) {
        const ticket = captureOwner(this);
        const generation = this.startGeneration;
        const current = () => stillOurs(ticket) && generation === this.startGeneration;
        try {
            // One transaction for all six records, not three scoped reads of
            // up to two apiece. `prefetched` lets `initialize` fold them into
            // the batch it was opening anyway.
            // Without a prefetched batch this is a start: the protected list comes with it, so a task
            // protected since the page loaded is still protected if the shield is not up to say so
            const protectedKey = prefetched ? null : protectedStorageKey();
            const caps = prefetched ?? (await storage.getMany(capKeys().concat(protectedKey), 'settings'));
            if (!current()) return;
            // Nothing stored is "unknown", not "nothing protected": only a list that was read replaces the copy,
            // and never while the shield is up, whose set is the live one
            if (protectedKey && caps.get(protectedKey) != null && !this._hasLiveCapBlock()) {
                const stored = storage.parseJSON(caps.get(protectedKey), protectedKey, null);
                if (Array.isArray(stored)) this.protectedHrids = new Set(withOwedChanges(protectedKey, stored));
            }
            const capProtectionEnabled = Boolean(await readScopedFrom('taskCapProtection', caps, 'settings', false));
            if (!current()) return;
            const coinThreshold =
                Number(await readScopedFrom('taskCapCoinThreshold', caps, 'settings', DEFAULT_COIN_THRESHOLD)) ||
                DEFAULT_COIN_THRESHOLD;
            if (!current()) return;
            const cowbellThreshold =
                Number(await readScopedFrom('taskCapCowbellThreshold', caps, 'settings', DEFAULT_COWBELL_THRESHOLD)) ||
                DEFAULT_COWBELL_THRESHOLD;
            if (!current()) return;
            // A superseded start must not change the cap advice of the new
            // walk, even though its caller also refuses to replan afterward.
            this.capProtectionEnabled = capProtectionEnabled;
            this.coinThreshold = coinThreshold;
            this.cowbellThreshold = cowbellThreshold;
        } catch (error) {
            console.error('[TaskRerollWalk] Failed to read the block-reroll thresholds:', error);
        }
    }

    /**
     * Whether the shield popup's module is up, so its copy of the cap block is the live one.
     * @returns {boolean}
     * @private
     */
    _hasLiveCapBlock() {
        return Boolean(taskRerollProtection?.protection?.isInitialized);
    }

    /**
     * The cap block as it stands *now*, not as it stood when the walk started.
     *
     * The shield popup owns these three values and can change them at any
     * moment, including while a walk is armed with its next press already
     * labelled. `_loadThresholds` runs at start-up and at `start()` and nowhere
     * else, so an edit made after that was invisible to the walk until the page
     * was reloaded — the walk went on blocking at the old ceiling, decided
     * "both reroll options blocked" on a card whose chooser was quoting prices
     * the player had just allowed, and retired the card with a Back press
     * labelled "Close the menu on #N (both reroll options blocked)".
     *
     * The popup's own module is the live copy: its selects write to it the
     * instant they change, before the storage round-trip even resolves. The
     * walk's stored copy stays as the fallback for a board where reroll
     * protection is switched off and never loaded anything.
     *
     * @returns {{enabled: boolean, coin: number, cowbell: number}}
     * @private
     */
    _liveCapBlock() {
        // The import is the feature's export wrapper; the object the popup's
        // selects actually write is the instance it exposes as `.protection`.
        // The wrapper never carries `isInitialized`, so reading it here fell
        // back to the stored copy on every call — the reload-to-apply bug this
        // method exists to fix.
        const instance = taskRerollProtection?.protection;
        const live = instance?.isInitialized ? instance : this;
        return {
            enabled: Boolean(live.capProtectionEnabled),
            coin: Number(live.coinThreshold) || DEFAULT_COIN_THRESHOLD,
            cowbell: Number(live.cowbellThreshold) || DEFAULT_COWBELL_THRESHOLD,
        };
    }

    /**
     * The protected-task list as it stands *now*.
     *
     * The shield popup writes its own module's set the instant a row is
     * clicked, before the storage round-trip resolves. The walk keeps its own
     * copy as the fallback for when reroll protection is switched off, and that
     * copy must not be the one read at page load: a task protected since, with
     * the shield then switched off, would be rerolled. So the copy follows the
     * live set whenever it is read, and a start re-reads storage (see
     * `_loadThresholds`) when the shield is not up to be read.
     *
     * @returns {Set<string>}
     * @private
     */
    _liveProtectedHrids() {
        const instance = taskRerollProtection?.protection;
        if (!instance?.isInitialized) return this.protectedHrids;
        const live = instance.protectedHrids;
        if (live.size !== this.protectedHrids.size || [...live].some((hrid) => !this.protectedHrids.has(hrid))) {
            this.protectedHrids = new Set(live);
        }
        return live;
    }

    /**
     * The prices the plan blocks at right now.
     *
     * With the cap block switched off nothing is blocked on price — the walk
     * still stops at the end of the board, and every reroll is still one press
     * the player makes deliberately.
     *
     * @returns {{coinThreshold: number, cowbellThreshold: number}}
     * @private
     */
    _blockThresholds() {
        const cap = this._liveCapBlock();
        if (!cap.enabled) return { coinThreshold: Infinity, cowbellThreshold: Infinity };
        return { coinThreshold: cap.coin, cowbellThreshold: cap.cowbell };
    }

    /**
     * Add the walk's control to the task panel header.
     *
     * It shows and hides the widget rather than starting anything: the widget's
     * own button is what starts a walk, and a header icon that begins spending
     * cowbells is not a header icon anyone wants to brush past.
     *
     * @param {HTMLElement} panel - The TasksPanel_taskSlotCount element
     * @private
     */
    _injectButton(panel) {
        const parent = panel?.parentElement;
        if (!parent || parent.querySelector(`.${BUTTON_CLASS}`)) return;

        const button = document.createElement('span');
        button.className = BUTTON_CLASS;
        button.textContent = '\u{1F3B2}';
        button.title = TOGGLE_HELP;
        button.style.cssText = 'cursor:pointer; font-size:16px; margin-left:6px; opacity:0.7; transition:opacity 0.1s;';
        button.addEventListener('mouseover', () => {
            button.style.opacity = '1';
        });
        button.addEventListener('mouseout', () => {
            button.style.opacity = '0.7';
        });
        button.addEventListener('click', () => this.toggleWidget());

        parent.appendChild(button);
    }

    // ---------------------------------------------------------------- reading

    /**
     * The board's cards, in the order it draws them.
     * @returns {Array<HTMLElement>}
     * @private
     */
    _cards() {
        const list = document.querySelector(GAME.TASK_LIST);
        if (!list) return [];
        return Array.from(list.querySelectorAll(GAME.TASK_CARD));
    }

    /**
     * The Read button on the board's "You have N unread tasks" notice, when the
     * notice is showing. Found by the notice's own class, not its wording.
     * @returns {HTMLElement|null}
     * @private
     */
    _readButton() {
        const list = document.querySelector(GAME.TASK_LIST);
        return list?.querySelector(`${UNREAD_NOTICE} button`) || null;
    }

    /**
     * The card's own Reroll button — the one that opens the chooser.
     * @param {HTMLElement} card - A task card
     * @returns {HTMLElement|null}
     * @private
     */
    _rerollButton(card) {
        return [...card.querySelectorAll('button')].find((b) => /^reroll$/i.test((b.textContent || '').trim())) || null;
    }

    /**
     * The trash can: the game's only button on a resting card with no words on it.
     * @param {HTMLElement} card - A task card
     * @returns {HTMLElement|null}
     * @private
     */
    _trashButton(card) {
        const buttons = [...card.querySelectorAll('button')];
        return (
            buttons.find((b) => !(b.textContent || '').trim() && !b.closest('[class^="mwi-"], [class*=" mwi-"]')) ||
            null
        );
    }

    /**
     * The Confirm Discard button, however this build words it.
     * @param {HTMLElement} card - A task card
     * @returns {HTMLElement|null}
     * @private
     */
    _discardButton(card) {
        return [...card.querySelectorAll('button')].find((b) => /discard/i.test(b.textContent || '')) || null;
    }

    /**
     * The chooser's Back button.
     * @param {HTMLElement} card - A task card
     * @returns {HTMLElement|null}
     * @private
     */
    _backButton(card) {
        return [...card.querySelectorAll('button')].find((b) => /^back$/i.test((b.textContent || '').trim())) || null;
    }

    /**
     * Is this card waiting to be claimed rather than done with?
     * @param {HTMLElement} card - A task card
     * @returns {boolean}
     * @private
     */
    _isCompleted(card) {
        return [...card.querySelectorAll('button')].some((b) => /claim/i.test(b.textContent || ''));
    }

    /**
     * The card's own Claim Reward button, when the card is finished and the
     * game is offering it. Found by the game's claim-button class, with the
     * word as the fallback for a build that renames the class, so a player
     * running the game in another language still gets the claim step. A card
     * mid-flow (a chooser or a discard confirm open) never offers one.
     * @param {HTMLElement} card - A task card
     * @returns {HTMLElement|null}
     * @private
     */
    _claimButton(card) {
        if (!card || findRerollOptions(card).length || this._discardButton(card)) return null;
        const byClass = [...card.querySelectorAll(GAME.TASK_CLAIM_BUTTON)].find((b) => {
            const text = (b.textContent || '').trim();
            return !b.disabled && text && !/^(back|reroll)$/i.test(text);
        });
        if (byClass) return byClass;
        return (
            [...card.querySelectorAll('button')].find((b) => !b.disabled && /claim/i.test(b.textContent || '')) || null
        );
    }

    /**
     * The task name the game shows on a card.
     * @param {HTMLElement} card - A task card
     * @returns {string}
     * @private
     */
    _cardName(card) {
        const key = cardTaskKey(card);
        const cut = key.lastIndexOf('|');
        return (cut >= 0 ? key.slice(0, cut) : key).trim();
    }

    /**
     * The card an unanswered claim was made on, found again after a remount.
     * @returns {HTMLElement|null}
     * @private
     */
    _claimedCard() {
        const claim = this.pendingClaim;
        if (!claim) return null;
        if (document.contains(claim.card)) return claim.card;
        if (claim.questId === null || claim.questId === undefined) return null;
        return this._cards().find((card) => questForTaskCard(card)?.id === claim.questId) || null;
    }

    /**
     * Count the claim just pressed once the board proves the game took it: the
     * card is gone, shows another task, or no longer offers the button. A press
     * the game ignored leaves the card exactly as it was, and counts nothing.
     * @private
     */
    _settleClaim() {
        const claim = this.pendingClaim;
        if (!claim) return;
        const card = this._claimedCard();
        const answered = !card || cardTaskKey(card) !== claim.signature || !this._claimButton(card);
        if (!answered) return;
        this.tally.claimed = (this.tally.claimed || 0) + 1;
        this.pendingClaim = null;
        this.claimWaits = 0;
    }

    /**
     * The claim step: the first finished card on the board, before any card is
     * rerolled. Only ahead of the walk's own card presses, because a claim
     * removes a card and the walk's slot numbers must not move after that.
     *
     * @returns {Object|null|'wait'} The step, null when nothing is left to claim,
     *   or 'wait' while a claim already pressed is still unanswered
     * @private
     */
    _planClaim() {
        const cards = this._cards();
        const claimKey = (card) => `claim:${questForTaskCard(card)?.id ?? cardTaskKey(card)}`;
        // An unanswered claim is settled first, wherever its card now sits: a
        // sort can move another finished card ahead of it, and offering that
        // one would leave two claims outstanding and the first uncounted
        const claim = this.pendingClaim;
        if (claim) {
            const card = this._claimedCard();
            const button = card && this._claimButton(card);
            if (button && cardTaskKey(card) === claim.signature) {
                // Pressed, and the card still shows the button: the answer may
                // simply not have arrived. Wait it out, then hand the card to
                // the player, whose real press always counts.
                if (this.claimWaits < PAID_WAIT_LIMIT) {
                    this.claimWaits += 1;
                    this.pending = true;
                    return 'wait';
                }
                const key = claimKey(card);
                this.manualFor.add(key);
                this.pendingClaim = null;
                this.claimWaits = 0;
                const slot = cards.indexOf(card) + 1;
                return this._step('claim', card, slot, `Press #${slot}'s highlighted Claim Reward button`, button, {
                    manual: true,
                });
            }
        }
        for (let i = 0; i < cards.length; i += 1) {
            const card = cards[i];
            const button = this._claimButton(card);
            if (!button) continue;
            const slot = i + 1;
            const key = claimKey(card);
            const manual = this.manualFor.has(key);
            const name = this._cardName(card) || `#${slot}`;
            return this._step(
                'claim',
                card,
                slot,
                manual ? `Press #${slot}'s highlighted Claim Reward button` : `Claim: ${name}`,
                button,
                { manual }
            );
        }
        return null;
    }

    /**
     * Purple's Gift card on the task panel, found by the game's class.
     * @returns {HTMLElement|null}
     * @private
     */
    _giftCard() {
        return document.querySelector(PURPLES_GIFT);
    }

    /**
     * The gift's Claim button while the game is offering it: present, not disabled and not wearing the
     * game's disabled class (the button is disabled below 50 Task Points).
     * @param {HTMLElement|null} [card] - The gift card, when already found
     * @returns {HTMLElement|null}
     * @private
     */
    _giftButton(card = this._giftCard()) {
        if (!card) return null;
        const buttons = [...card.querySelectorAll('button')];
        return buttons.find((b) => !b.disabled && !/Button_disabled/.test(String(b.className || ''))) || null;
    }

    /**
     * The gift card's text, whose points count is what proves a claim landed.
     * @param {HTMLElement|null} card - The gift card
     * @returns {string}
     * @private
     */
    _giftPoints(card) {
        return String(card?.textContent || '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    /**
     * Count the gift claim just pressed once the card proves the game took it: the button is disabled again or
     * the points text moved. A card that left the page proves nothing, so that press is forgotten uncounted.
     * @private
     */
    _settleGift() {
        const pending = this.pendingGift;
        if (!pending) return;
        const card = this._giftCard();
        if (!card) {
            this.pendingGift = null;
            this.giftWaits = 0;
            return;
        }
        if (this._giftButton(card) && this._giftPoints(card) === pending.points) return;
        this.tally.gifts = (this.tally.gifts || 0) + 1;
        this.pendingGift = null;
        this.giftWaits = 0;
    }

    /**
     * The Purple's Gift step: offered once the task claims are done and only while the gift's own Claim button
     * is enabled. A press the game never answers is handed to the player the way a task claim is.
     * @returns {Object|null|'wait'} The step, null when there is no gift to claim, 'wait' while a press is unanswered
     * @private
     */
    _planGift() {
        const card = this._giftCard();
        const button = this._giftButton(card);
        if (!button) return null;
        if (this.pendingGift) {
            // Pressed, and the card still shows an enabled button on the same points: the answer may
            // simply not have arrived. Wait it out, then hand it to the player.
            if (this.giftWaits < PAID_WAIT_LIMIT) {
                this.giftWaits += 1;
                this.pending = true;
                return 'wait';
            }
            this.manualFor.add('gift');
            this.pendingGift = null;
            this.giftWaits = 0;
        }
        const manual = this.manualFor.has('gift');
        return {
            kind: 'gift',
            card,
            slot: 0,
            label: manual ? "Press the highlighted Claim button on Purple's Gift" : "Claim Purple's Gift",
            button,
            signature: '',
            manual,
        };
    }

    /**
     * Remember the gift press just made so it is counted once the game answers.
     * @param {Object} planned - The gift step
     * @private
     */
    _armGift(planned) {
        this.pendingGift = { points: this._giftPoints(planned.card) };
        this.giftWaits = 0;
    }

    // --------------------------------------------------------------- planning

    /**
     * What the next reroll on this card costs: the chooser's own Pay buttons
     * when it is open, the game's price ladder when it is not.
     *
     * @param {Object|null} quest - The card's quest
     * @param {Array<Object>} chooser - From `findRerollOptions`
     * @returns {{coin: number|null, cowbell: number|null, free: boolean}|null}
     * @private
     */
    _costsFor(quest, chooser) {
        const live = costsFromChooser(chooser);
        const ladder = nextRerollCosts(quest);

        // Nothing pressable and no ladder: either the chooser is shut and the
        // quest is unreadable, or there is nothing here to judge at all.
        if (!ladder && !chooser.length) return null;

        // An open chooser with something pressable in it says which currencies
        // can be *paid* right now, and that is the only question the pressing
        // side of the plan may ask of it: pricing a currency the chooser is
        // refusing — the button is there and greyed out — at the ladder's price
        // had the plan name coins, `preferredRerollOption` find no pressable
        // coin option, and the walk wait the chooser out and stop on a card it
        // could have rerolled with the other currency.
        //
        // It is not the question the *cap* asks. A refused option has no quoted
        // price, and "no price" is not "over the player's cap" — read as one it
        // condemned a card whose next coin reroll was 20K under an 80K cap. So
        // the ladder still prices what the chooser will not, and the refusal
        // travels separately as `offered`.
        const offering = (chooser || []).some((option) => option.available);
        return {
            coin: live.coin ?? ladder?.coin ?? null,
            cowbell: live.cowbell ?? ladder?.cowbell ?? null,
            // A shut card can have its free reroll left too: judged on the paid prices alone it was discarded
            // at the cap with the free one unspent
            free: chooser.length ? live.free : hasFreeRerollLeft(quest),
            coinOffered: !offering || live.coin !== null,
            cowbellOffered: !offering || live.cowbell !== null,
        };
    }

    /**
     * What one cowbell is worth in coins, priced the way the task profit display
     * prices it. Wrapped so a market with nothing in it cannot throw the plan.
     * @returns {number} 0 when it could not be priced
     * @private
     */
    _cowbellValue() {
        try {
            return Number(getCowbellValue()) || 0;
        } catch (error) {
            console.error('[TaskRerollWalk] Pricing a cowbell failed:', error);
            return 0;
        }
    }

    /**
     * The next thing a press would do, skipping past every card that needs
     * nothing.
     *
     * Skipping is bookkeeping, not a game action, so several cards can be
     * passed over inside one plan — no click happens for any of them.
     *
     * @returns {Object|null} The step, or null when the board is walked (or the walk gave up)
     * @private
     */
    _plan() {
        // A press sent to a closed connection reaches nobody, whichever card it is on
        if (connectionState.getState() === 'disconnected') {
            this.message = 'The game is disconnected — walk stopped.';
            return null;
        }

        // Unread tasks first: the board can be carrying a "You have N unread
        // tasks" notice whose Read press reveals them, and rerolling around
        // hidden tasks walks an incomplete board. Offered only before any card
        // press — after that the card indexes must stay put — and re-offered a
        // bounded few times when a press did not clear it, since the notice
        // still standing is the only proof the click reached the game.
        if (!this.walkBegun && this.readPresses < READ_PRESS_LIMIT) {
            const readButton = this._readButton();
            if (readButton) {
                return {
                    kind: 'read',
                    card: readButton.closest(UNREAD_NOTICE) || readButton,
                    slot: 0,
                    label: 'Read unread tasks',
                    button: null,
                    signature: '',
                };
            }
        }

        // Finished tasks are claimed before anything is rerolled: one claim per
        // press, each counted once the board proves the game took it. Only
        // while no card press has been made, so the slot numbers the rest of
        // the walk relies on cannot shift under it.
        this._settleClaim();
        this._settleGift();
        if (!this.walkBegun) {
            const claim = this._planClaim();
            if (claim === 'wait') return null;
            // Purple's Gift comes after the task claims, one press of its own
            const gift = claim ? null : this._planGift();
            if (gift === 'wait') return null;
            if (claim || gift) {
                // A claim moves cards between slots; whatever the walk had
                // judged so far is judged again from the top
                this.index = 0;
                this.tally.kept = 0;
                this.tally.nearlyDone = 0;
                this.tally.skipped = [];
                this.unpressable.clear();
                this.pendingRetries = 0;
                // The press revalidates the cap it was planned under; a claim
                // spends nothing, but the check is made on every step
                this.planCap = this._capSignature();
                return claim || gift;
            }
        }

        // A payment or discard confirm is billed here, once the board proves the
        // server answered it — the press itself is no proof, since the shield's
        // lockdown (or the game refusing a click) leaves the card exactly as it
        // was. Either the card is gone, or its task or a reroll count moved.
        if (this.pendingBill && this.paidFor) {
            const paidCard = this._paidCard();
            // Re-pointed: React remounts card nodes freely, and the fingerprint
            // below must be read off the node that carries the slot now
            if (paidCard) this.paidFor.card = paidCard;
            const now = paidCard ? this._rerollFingerprint(paidCard) : null;
            const answered =
                !now ||
                now.signature !== this.paidFor.signature ||
                now.coin !== this.paidFor.coin ||
                now.cowbell !== this.paidFor.cowbell ||
                now.free !== this.paidFor.free;
            if (answered) {
                const bill = this.pendingBill;
                if (bill.kind === 'trash') {
                    this.tally.trashed += 1;
                    this._retireDiscardedSlot(bill);
                } else if (!bill.tracked) {
                    this.tally.rerolled += 1;
                } else if (now) {
                    // A paid reroll is proven by its count alone. A card gone from the board proves nothing:
                    // the reply that raises the count, if there is one, bills it (`_billFromQuests`)
                    this._billUpTo(this.paidFor.questId, bill.currency, now[bill.currency]);
                }
                this.pendingBill = null;
            }
        }

        const trashAtLimit = Boolean(config.getSetting('tasks_rerollWalkTrashAtLimit'));
        const preference = String(config.getSettingValue('tasks_rerollWalkCurrency', 'auto') || 'auto');
        const cowbellValue = this._cowbellValue();
        const { coinThreshold, cowbellThreshold } = this._blockThresholds();
        // What ceiling and currency this plan was drawn under, so a cap or a Pay-with choice edited while
        // the walk sits armed can be noticed and the label redrawn against it
        this.planCap = this._capSignature();
        const cards = this._cards();
        const terms = { coinThreshold, cowbellThreshold, cowbellValue, preference };
        // Pass over a card that cannot be pressed, unless what refuses it refuses every card left
        const passOver = (card, slot, key, reason) => {
            if (this._nothingAffordable(cards.slice(this.index), terms, trashAtLimit)) {
                this.message = 'Not enough coins or cowbells for any reroll left — walk stopped.';
                return false;
            }
            this.unpressable.add(key);
            (this.tally.skipped ||= []).push({ slot, name: this._cardName(card), reason });
            this.pendingRetries = 0;
            return true;
        };

        while (this.index < cards.length) {
            const card = cards[this.index];
            const slot = this.index + 1;
            const quest = questForTaskCard(card);
            const hrid = quest?.actionHrid || quest?.monsterHrid || '';

            const chooser = findRerollOptions(card);
            const signature = cardTaskKey(card);
            let costs = this._costsFor(quest, chooser);
            // An open chooser is the truth about this task's prices; remember it
            // so a closed card is re-judged on what its chooser actually said
            // rather than on the ladder's prediction. The disagreement between
            // the two is what used to reopen a card the chooser had already
            // priced over the cap — close, predict affordable, open, read
            // blocked, close again, forever. A card whose quest cannot be read
            // remembers nothing: a memory that cannot name its owner is exactly
            // the cross-card poisoning this key exists to prevent.
            const questKey = quest?.id
                ? [quest.id, quest.coinRerollCount, quest.cowbellRerollCount, quest.mooPassRerollCount]
                      .map((part) => part || 0)
                      .join(':')
                : null;
            //
            // Prices only: which options that chooser happened to be offering
            // is true of one moment, not of the task, and remembering it turned
            // a chooser that momentarily refused its coin button — which is how
            // it looks while the game answers a payment — into a card that
            // stayed "both reroll options blocked" for the rest of the walk.
            // A chooser with nothing pressable still says there is no free reroll
            if (questKey && chooser.length) {
                this.chooserQuotes.set(questKey, { coin: costs.coin, cowbell: costs.cowbell, free: costs.free });
            } else if (questKey && !chooser.length && this.chooserQuotes.has(questKey)) {
                costs = { ...this.chooserQuotes.get(questKey), coinOffered: true, cowbellOffered: true };
            }
            // A card whose task cannot be named cannot be checked against the
            // protected list either, and an open chooser carries prices of its
            // own — so without this an unreadable quest paid for the reroll
            // with protection never consulted
            const choice =
                costs && hrid
                    ? chooseReroll({
                          ...costs,
                          coinThreshold,
                          cowbellThreshold,
                          cowbellValue,
                          preference,
                      })
                    : null;

            const verdict = verdictForCard({
                completed: this._isCompleted(card),
                isProtected: Boolean(hrid && this._liveProtectedHrids().has(hrid)),
                choice,
                trashAtLimit,
                refused: !chooser.length && this.refused.has(questKey),
                nearlyDone: isNearlyDone(quest),
            });

            const discardOpen = this._discardButton(card);
            const passKey = questKey || `${slot}|${signature}`;
            if (chooser.length) this.openPresses.delete(passKey);

            // Passed over earlier in this walk: its menu is closed if it is still up, and the walk goes on
            if (this.unpressable.has(passKey) && verdict.action !== 'skip') {
                const back = chooser.length || discardOpen ? this._backButton(card) : null;
                if (back) return this._step('back', card, slot, `Close the menu on #${slot} (nothing to press)`);
                this.index += 1;
                this.pendingRetries = 0;
                continue;
            }

            if (verdict.action === 'skip') {
                // A card being left behind with its menu still open is tidied
                // first — one press, and it is the same press a person makes
                const back = chooser.length || discardOpen ? this._backButton(card) : null;
                // An open chooser refusing the one currency the cap allows is
                // not a card to retire: it is how the chooser looks while the
                // game answers the payment just made on it, and the button
                // comes back a moment later. Retiring it there cost a Back and
                // a Reroll press per cycle and put "Close the menu on #1" in
                // front of a player whose 20K reroll was well under their 80K
                // cap. The same refusal inside the reroll branch has always
                // been waited out; this is that wait, on the other verdict.
                // Protected, completed and unreadable are facts about the card,
                // and they close the menu at once as before.
                if (back && chooser.length && verdict.retryable && this.pendingRetries < PENDING_RETRY_LIMIT) {
                    this.pendingRetries += 1;
                    this.pending = true;
                    return null;
                }
                // Waited out and still refused (out of that currency): remembered, since the shut card would be
                // priced as affordable again and the walk would open and close its menu for good
                if (back && verdict.retryable && questKey) {
                    this.refused.add(questKey);
                    if (!this.unpressable.has(passKey) && !passOver(card, slot, passKey, 'no reroll on offer'))
                        return null;
                }
                if (back) return this._step('back', card, slot, `Close the menu on #${slot} (${verdict.reason})`);
                if (!this.unpressable.has(passKey)) this.tally.kept += 1;
                if (verdict.reason === 'nearly done') this.tally.nearlyDone = (this.tally.nearlyDone || 0) + 1;
                this.index += 1;
                // The wait budget belongs to the card that spent it. Before the
                // retry above existed, an exhausted budget always stopped the
                // walk on the same card, so it never travelled; now a card given
                // up on is kept and the walk moves on, and a budget carried with
                // it retired the *next* card's momentary refusal on sight — the
                // exact behaviour the retry was added to end, one card later.
                this.pendingRetries = 0;
                continue;
            }

            if (verdict.action === 'trash') {
                if (discardOpen) {
                    // A confirm already pressed and unanswered is waited out
                    // the way a payment is; one the game evidently refused goes
                    // to the player, whose real press always counts — pressing
                    // it again into the void counted a discard per press
                    if (this._rerollStillInFlight(card)) {
                        if (this.paidWaits < PAID_WAIT_LIMIT) {
                            this.paidWaits += 1;
                            this.pending = true;
                            return null;
                        }
                        this.manualFor.add(questKey || signature);
                        this.paidFor = null;
                        this.pendingBill = null;
                    }
                    const manual = this.manualFor.has(questKey || signature);
                    return this._step(
                        'confirmDiscard',
                        card,
                        slot,
                        manual ? `Press Confirm on #${slot} to discard` : `Confirm discard #${slot}`,
                        null,
                        { manual }
                    );
                }
                if (chooser.length) {
                    const back = this._backButton(card);
                    if (back) return this._step('back', card, slot, `Close the menu on #${slot} (${verdict.reason})`);
                }
                const trash = this._trashButton(card);
                if (isButtonUnavailable(trash)) {
                    if (this._waitForButton()) return null;
                    const reason = trash ? 'discard button is greyed out' : 'no discard button';
                    if (!passOver(card, slot, passKey, reason)) return null;
                    continue;
                }
                this.pendingRetries = 0;
                return this._step('trash', card, slot, `Trash #${slot} (${verdict.reason})`);
            }

            // A reroll: open the chooser, then pay. Two presses, on purpose.
            if (chooser.length) {
                const option = preferredRerollOption(chooser, choice.currency);
                if (!option) {
                    // Options drawn but none pressable is what the chooser looks
                    // like while the game is still answering the last payment —
                    // the buttons come back a moment later. A wait, then; the card is
                    // passed over only once it has stayed that way too long to be that
                    if (this.pendingRetries < PENDING_RETRY_LIMIT) {
                        this.pendingRetries += 1;
                        this.pending = true;
                        return null;
                    }
                    if (!passOver(card, slot, passKey, 'no reroll can be pressed')) return null;
                    continue;
                }
                this.pendingRetries = 0;

                // A payment was made on this card and the card has not moved
                // since: same task, same reroll counts. A reroll that had landed
                // would have changed one of them, so this is the previous
                // payment still in flight and the chooser is showing its
                // *pre-payment* prices. Offering the Pay button again here
                // charges a second reroll while quoting the first one's price,
                // and what the game actually takes is the doubled one — which
                // may be over the threshold the player set. Wait for the answer
                // instead. Reachable well inside SERVER_SETTLE_MS because any
                // `quests_updated` cuts that wait to UI_SETTLE_MS, and a combat
                // kill ticking a task's progress sends one.
                if (this._rerollStillInFlight(card)) {
                    if (this.paidWaits < PAID_WAIT_LIMIT) {
                        this.paidWaits += 1;
                        this.pending = true;
                        return null;
                    }
                    // The card never moved, so the press evidently never took —
                    // the shield's lockdown ate it, or the game refused it.
                    // Nothing is billed unless a late reply raises the count,
                    // so stop waiting on the payment — and hand this card's next
                    // attempt to the player, whose real press always counts —
                    // rather than stopping the walk or pressing into the void.
                    this.manualFor.add(questKey || signature);
                    if (this.pendingBill) this.pendingBill.givenUp = true;
                    this.paidFor = null;
                    this.pendingBill = null;
                }
                this.paidFor = null;

                // The cost travels with the step, because this is the moment it
                // is known: an open chooser prices itself, so `choice.cost` here
                // is the number on the very button the press is about to click,
                // not the ladder's guess at it.
                //
                // The walk presses this itself, through the game's React
                // handler (see react-click.js — the spend buttons check the
                // event's isTrusted flag, so a plain DOM click lands as if it
                // never happened). Manual is the fallback for a card whose
                // payment already went unanswered once: that step highlights
                // the button and asks the player for the press instead.
                const payManually = this.manualFor.has(questKey || signature);
                return this._step(
                    'pay',
                    card,
                    slot,
                    payManually
                        ? `Press #${slot}'s highlighted ${choice.costLabel} button`
                        : `Reroll #${slot} — ${verdict.reason}`,
                    option.button,
                    {
                        currency: choice.currency,
                        cost: choice.cost,
                        manual: payManually,
                    }
                );
            }
            const reroll = this._rerollButton(card);
            const opensNothing = (this.openPresses.get(passKey) || 0) >= OPEN_PRESS_LIMIT;
            if (isButtonUnavailable(reroll) || opensNothing) {
                if (!opensNothing && this._waitForButton()) return null;
                const reason = opensNothing
                    ? 'its menu did not open'
                    : reroll
                      ? 'reroll button is greyed out'
                      : 'no reroll button';
                if (!passOver(card, slot, passKey, reason)) return null;
                continue;
            }
            this.pendingRetries = 0;
            return this._step('open', card, slot, `Reroll #${slot} — ${verdict.reason}, open the menu`, null, {
                currency: choice.currency,
                passKey,
            });
        }

        return null;
    }

    /**
     * Give a missing or greyed-out button a moment: a card mid-redraw looks the same.
     * @returns {boolean} Whether the walk is waiting; false once it has waited long enough
     * @private
     */
    _waitForButton() {
        if (this.pendingRetries >= BUTTON_RETRY_LIMIT) return false;
        this.pendingRetries += 1;
        this.pending = true;
        return true;
    }

    /**
     * Whether nothing the walk could still do on these cards can be paid for: no free reroll, no discard, and every
     * reroll under the caps costs more than is held. An unknown purse or price is never "nothing".
     * @param {Array<HTMLElement>} cards - The cards not walked yet
     * @param {Object} terms - The caps, cowbell value and currency the plan is drawn under
     * @param {boolean} trashAtLimit - Whether a task at its cap is discarded
     * @returns {boolean}
     * @private
     */
    _nothingAffordable(cards, terms, trashAtLimit) {
        const inventory = dataManager.getInventory?.();
        if (!Array.isArray(inventory)) return false;
        const held = (itemHrid) =>
            inventory.reduce(
                (sum, item) =>
                    item.itemHrid === itemHrid && item.itemLocationHrid === '/item_locations/inventory'
                        ? sum + (Number(item.count) || 0)
                        : sum,
                0
            );
        const coins = held('/items/coin');
        const cowbells = held('/items/cowbell');
        let wanted = false;
        for (const card of cards) {
            const quest = questForTaskCard(card);
            const hrid = quest?.actionHrid || quest?.monsterHrid || '';
            const costs = nextRerollCosts(quest);
            const verdict = verdictForCard({
                completed: this._isCompleted(card),
                isProtected: Boolean(hrid && this._liveProtectedHrids().has(hrid)),
                choice: costs && hrid ? chooseReroll({ ...costs, ...terms, free: hasFreeRerollLeft(quest) }) : null,
                trashAtLimit,
                nearlyDone: isNearlyDone(quest),
            });
            if (verdict.action === 'trash') return false;
            if (verdict.action === 'skip') continue;
            if (hasFreeRerollLeft(quest)) return false;
            const pays = (cost, cap, purse) => cost === null || (cost < cap && cost <= purse);
            if (pays(costs.coin, terms.coinThreshold, coins)) return false;
            if (pays(costs.cowbell, terms.cowbellThreshold, cowbells)) return false;
            wanted = true;
        }
        return wanted;
    }

    /**
     * Record a planned press, with everything needed to prove the board has not
     * moved under it.
     * @param {string} kind - What the press does
     * @param {HTMLElement} card - The card it acts on
     * @param {number} slot - The card's 1-based position
     * @param {string} label - What the widget says
     * @param {HTMLElement} [button] - The exact button, when the plan picked one
     * @param {Object} [extra] - Anything else the press needs, such as the currency
     * @returns {Object} The step
     * @private
     */
    _step(kind, card, slot, label, button = null, extra = {}) {
        return { kind, card, slot, label, button, signature: cardTaskKey(card), ...extra };
    }

    /**
     * What a card looks like, for the purpose of noticing that a reroll landed.
     *
     * A reroll changes the task, and the server's answer raises that currency's
     * count, so either moving is proof the payment was answered.
     *
     * @param {HTMLElement} card - A task card
     * @returns {{signature: string, coin: number, cowbell: number, free: number}}
     * @private
     */
    _rerollFingerprint(card) {
        const quest = questForTaskCard(card);
        return {
            signature: cardTaskKey(card),
            coin: Number(quest?.coinRerollCount) || 0,
            cowbell: Number(quest?.cowbellRerollCount) || 0,
            free: Number(quest?.mooPassRerollCount) || 0,
        };
    }

    /**
     * Track a press the server has to answer, so it is billed only once the
     * card proves the answer arrived. A press the shield's lockdown ate, or
     * one the game refused, leaves the card unmoved — and a press that moved
     * nothing cost nothing and trashed nothing.
     *
     * @param {Object} planned - The pay or confirmDiscard step just pressed
     * @private
     */
    _armSettle(planned) {
        this.pendingBill =
            planned.kind === 'pay'
                ? { kind: 'reroll', currency: planned.currency, cost: Number(planned.cost) }
                : // The slot and how long the board was are what
                  // `_retireDiscardedSlot` needs to tell a refilled slot from a
                  // removed one once the discard lands
                  { kind: 'trash', currency: null, cost: 0, slot: planned.slot, cardCount: this._cards().length };
        this.paidFor = {
            card: planned.card,
            questId: questForTaskCard(planned.card)?.id ?? null,
            ...this._rerollFingerprint(planned.card),
        };
        this.paidWaits = 0;

        const bill = this.pendingBill;
        const { questId } = this.paidFor;
        if (
            bill.kind === 'reroll' &&
            bill.cost > 0 &&
            questId !== null &&
            ['coin', 'cowbell'].includes(bill.currency)
        ) {
            // A payment an earlier walk left open on this task can no longer be told from this one
            this.openBills = this.openBills.filter((open) => open.questId !== questId || open.tally === this.tally);
            Object.assign(bill, { tracked: true, questId, before: this.paidFor[bill.currency], tally: this.tally });
            this.openBills.push(bill);
        }
    }

    /**
     * Bill the open payments a quest's reroll count proves, oldest first. One rise in the count pays for one
     * press, so a card pressed twice and charged once is billed once.
     * @param {number|string} questId
     * @param {'coin'|'cowbell'} currency
     * @param {number} count - The quest's reroll count in that currency now
     * @returns {Array<Object>} The bills just settled
     * @private
     */
    _billUpTo(questId, currency, count) {
        const settled = [];
        const same = (bill) => bill.questId === questId && bill.currency === currency;
        for (;;) {
            const bill = this.openBills.find((open) => same(open) && count > open.before);
            if (!bill) return settled;
            this.openBills.splice(this.openBills.indexOf(bill), 1);
            bill.tally.rerolled += 1;
            if (currency === 'coin') bill.tally.goldSpent += bill.cost;
            else bill.tally.cowbellsSpent += bill.cost;
            // Sent at the count this one was charged at, and the game refuses a request whose count has moved on.
            // Kept open, it was billed at its old price for the next, dearer reroll
            this.openBills = this.openBills.filter((open) => !same(open) || open.before > bill.before);
            settled.push(bill);
        }
    }

    /**
     * Bill from a `quests_updated`, whatever the walk is doing: the walk may have stopped waiting, finished, or
     * started again, and the task may be leaving the board in this same message. A summary already written is
     * written again.
     * @param {Array<Object>|null|undefined} quests - `endCharacterQuests`
     * @private
     */
    _billFromQuests(quests) {
        if (!this.openBills.length || !Array.isArray(quests)) return;
        const settled = [];
        for (const quest of quests) {
            for (const currency of ['coin', 'cowbell']) {
                const count = Number(quest?.[`${currency}RerollCount`]) || 0;
                settled.push(...this._billUpTo(quest?.id, currency, count));
            }
        }
        if (!settled.length) return;
        for (const { tally } of settled) {
            if (this.summary && tally === this.summaryTally) this.summary = this._summaryText(tally);
            if (this.priorSummary && tally === this.priorTally) this.priorSummary = this._summaryText(tally);
            // Stopped with nothing proven yet, so no summary was written
            if (this.state === 'idle' && !this.summary && tally === this.tally) {
                this.summary = this._summaryText(tally);
                this.summaryTally = tally;
                this.priorSummary = '';
            }
        }
        if (this.widget) this._render();
    }

    /**
     * The player pressed a card's Pay button themselves: a payment the walk gave up on for that task can no
     * longer be told from theirs, so it is forgotten rather than billed with the player's own reroll.
     * @param {EventTarget} target - What was clicked
     * @private
     */
    _forgetBillsUnder(target) {
        if (!this.openBills.some((bill) => bill.givenUp)) return;
        const card = this._cards().find((each) => each.contains(target));
        if (!card || !findRerollOptions(card).some((option) => option.button?.contains(target))) return;
        const questId = questForTaskCard(card)?.id;
        this.openBills = this.openBills.filter((bill) => !(bill.givenUp && bill.questId === questId));
    }

    /**
     * Walk past a slot whose task has just been discarded.
     *
     * A discard is the end of the walk's business with that slot, and the game
     * refills it in place with a brand new task. Leaving the index where it was
     * made the very next plan judge that replacement as if it were the card the
     * walk had set out to price: a fresh 10K/1 ladder, rerolled up to the cap,
     * discarded, refilled, and round again — one press each, so never a runaway,
     * but an endless treadmill on one slot. The running spend piled up tasks
     * that no longer existed, which is why the chip's total could read three
     * times the card's own "Reroll spent" line.
     *
     * A board that got *shorter* is the other case: the card was removed rather
     * than replaced, everything below it moved up a place, and the index already
     * points at the next card to judge.
     *
     * @param {{slot: number, cardCount: number}} bill - The discard that just settled
     * @private
     */
    _retireDiscardedSlot({ slot, cardCount }) {
        if (!Number.isFinite(slot)) return;
        if (this._cards().length < cardCount) return;
        this.index = Math.max(this.index, slot);
    }

    /**
     * The card the in-flight payment was made on, found again when React has
     * remounted its node.
     *
     * A remount redraws the same quest slot into a fresh element without the
     * server having said anything, and a payment tracked by node identity read
     * the old node's absence as the answer — billing a press the game may have
     * refused, and offering the Pay button again at its stale pre-payment
     * price. The quest id is the slot's own and survives the remount.
     *
     * The other way round, React may reuse the node for another task: a task keeps its id through every
     * reroll, so a node showing another id is no longer the paid card, and its counts are not the payment's.
     *
     * @returns {HTMLElement|null} The card, or null when the paid task is not on the board
     * @private
     */
    _paidCard() {
        const paid = this.paidFor;
        if (!paid) return null;
        if (document.contains(paid.card) && this._mayBePaidCard(paid.card)) return paid.card;
        if (paid.questId === null || paid.questId === undefined) return null;
        return this._cards().find((card) => questForTaskCard(card)?.id === paid.questId) || null;
    }

    /**
     * Whether the paid node may still show the paid task: its quest id is the same, or one of the two is unreadable.
     * @param {HTMLElement} card - The node the payment was made on
     * @returns {boolean}
     * @private
     */
    _mayBePaidCard(card) {
        const paidId = this.paidFor.questId ?? null;
        const id = questForTaskCard(card)?.id ?? null;
        return paidId === null || id === null || id === paidId;
    }

    /**
     * Is the payment already made on this card still unanswered?
     *
     * @param {HTMLElement} card - The card the plan is about to offer a payment on
     * @returns {boolean}
     * @private
     */
    _rerollStillInFlight(card) {
        const paid = this.paidFor;
        if (!paid) return false;
        const samePlace =
            (paid.card === card && this._mayBePaidCard(card)) ||
            (paid.questId !== null && paid.questId !== undefined && questForTaskCard(card)?.id === paid.questId);
        if (!samePlace) return false;
        const now = this._rerollFingerprint(card);
        return (
            now.signature === paid.signature &&
            now.coin === paid.coin &&
            now.cowbell === paid.cowbell &&
            now.free === paid.free
        );
    }

    // --------------------------------------------------------------- the walk

    /**
     * Start a walk at the top of the board.
     * @returns {Promise<void>} Resolved once the first press is planned
     */
    async start() {
        const startedAt = performance.now();
        try {
            await this._start();
        } finally {
            performanceMonitor.recordElapsed('rerollWalk:start', performance.now() - startedAt);
        }
    }

    /**
     * @returns {Promise<void>}
     * @private
     */
    async _start() {
        // Which start this is. `_loadThresholds` awaits storage, so between the
        // reset below and the plan at the bottom the player can press Stop — or
        // press Start again — and the resumed half of an abandoned start would
        // otherwise plan anyway, setting `ready` and drawing the widget over a
        // walk that had just been cancelled.
        const generation = ++this.startGeneration;
        this.offered = '';
        this.index = 0;
        this.pendingRetries = 0;
        this.pending = false;
        this.paidFor = null;
        this.paidWaits = 0;
        this.pendingBill = null;
        // An automatic restart keeps what choosers quoted (see `_rearmIfWork`); a pressed one starts clean
        const carried = this.carryQuotes;
        this.carryQuotes = null;
        if (carried) this.chooserQuotes = carried;
        else this.chooserQuotes.clear();
        this.manualFor.clear();
        this.refused.clear();
        this.unpressable.clear();
        this.openPresses.clear();
        this.readPresses = 0;
        this.awaitingReadSort = false;
        this.endSorted = false;
        this.walkBegun = false;
        this.tally = { claimed: 0, gifts: 0, kept: 0, rerolled: 0, trashed: 0, goldSpent: 0, cowbellsSpent: 0 };
        this.pendingClaim = null;
        this.claimWaits = 0;
        this.pendingGift = null;
        this.giftWaits = 0;
        // A new walk is what finally replaces the last one's summary; until it ends, the hover keeps it
        if (this.summary) {
            this.priorSummary = this.summary;
            this.priorTally = this.summaryTally;
        }
        this.summary = '';
        this.rearmSignature = null;
        this.message = '';
        this.hidden = false;
        this.timerRegistry.clearAll();
        this.sortTimerRegistry.clearAll();
        this.settleRegistry.clearAll();
        this.frameQueued = false;
        this.settleWatch = null;
        this.readReplied = false;
        this.loadingStart = false;
        // Awaited, because the plan below is what obeys these numbers. Read
        // fire-and-forget they landed *after* the first plan was drawn, so a
        // threshold edited in the shield popup seconds earlier — the case this
        // re-read exists for — missed the very card the player was looking at
        // while they edited it.
        //
        // The popup's own module holds the live copy of those same numbers, written the instant a select
        // changes, so when it is up they are read from there and the storage read (which queues behind every
        // other feature's transactions) only refreshes the fallback copy in the background. Without it the
        // stored copy is the only source and the plan still waits for it, with the label already saying so.
        if (this._hasLiveCapBlock()) {
            this._loadThresholds();
        } else {
            this.state = 'waiting';
            this.step = null;
            this.loadingStart = true;
            this._render();
            try {
                await this._loadThresholds();
            } finally {
                // Only the start that set it clears it; a later start or a stop has reset it already
                if (generation === this.startGeneration) this.loadingStart = false;
            }
        }
        // Stopped, or superseded by a later start, while that read was in
        // flight: this walk is not the one the player is waiting on any more
        if (generation !== this.startGeneration) return;

        if (!this._cards().length && !this._readButton()) {
            this.state = 'stopped';
            this.message = 'No tasks on the board.';
            this._render();
            return;
        }

        this._replan();
    }

    /**
     * The board as a finished walk would notice a change in it: which tasks are on it, which are claimable,
     * the unread notice and the gift. Progress ticks and combat redraws leave it as it was.
     * @returns {string}
     * @private
     */
    _boardSignature() {
        const cards = this._cards().map((card) => `${cardTaskKey(card)}${this._claimButton(card) ? '!' : ''}`);
        const gift = this._giftCard();
        // The rules too: a raised cap, a task taken off the protected list or a changed walk setting can turn
        // a finished board into one with work, with nothing on the board moving
        const cap = this._liveCapBlock();
        const rules = [
            cap.enabled ? `${cap.coin}/${cap.cowbell}` : 'off',
            [...(this._liveProtectedHrids() || [])].sort().join(','),
            config.getSetting('tasks_rerollWalkCurrency'),
            config.getSetting('tasks_rerollWalkTrashAtLimit') ? 'trash' : 'keep',
        ].join(';');
        return [
            rules,
            this._readButton() ? 'read' : '',
            gift ? `${this._giftPoints(gift)}${this._giftButton(gift) ? '!' : ''}` : '',
            ...cards,
        ].join('||');
    }

    /**
     * Whether the planner would offer a step on the board as it stands, asked without disturbing the walk:
     * the planner keeps its place in fields of this object, so they are set aside, reset for a fresh walk,
     * and put back. Reads the board only; nothing is clicked.
     * @returns {boolean}
     * @private
     */
    _boardHasWork() {
        const keys = [
            'index',
            'pendingRetries',
            'pending',
            'paidFor',
            'paidWaits',
            'pendingBill',
            'readPresses',
            'awaitingReadSort',
            'endSorted',
            'walkBegun',
            'pendingClaim',
            'claimWaits',
            'pendingGift',
            'giftWaits',
            'message',
            'planCap',
            'tally',
            'manualFor',
            'chooserQuotes',
            'unpressable',
            'openPresses',
        ];
        const saved = Object.fromEntries(keys.map((key) => [key, this[key]]));
        try {
            Object.assign(this, {
                index: 0,
                pendingRetries: 0,
                pending: false,
                paidFor: null,
                paidWaits: 0,
                pendingBill: null,
                readPresses: 0,
                awaitingReadSort: false,
                endSorted: false,
                walkBegun: false,
                pendingClaim: null,
                claimWaits: 0,
                pendingGift: null,
                giftWaits: 0,
                message: '',
                tally: { claimed: 0, gifts: 0, kept: 0, rerolled: 0, trashed: 0, goldSpent: 0, cowbellsSpent: 0 },
                manualFor: new Set(),
                // The prices choosers have already quoted still hold (keyed by the task and its reroll counts):
                // forgetting them made a card the walk retired as over the cap look like work again
                chooserQuotes: new Map(saved.chooserQuotes),
                // The same for a card this walk could not press: offered again on sight, it would restart the walk
                // on every change of the board
                unpressable: new Set(saved.unpressable),
                openPresses: new Map(),
            });
            return Boolean(this._plan());
        } catch (error) {
            console.error('[TaskRerollWalk] Looking for work on the board failed:', error);
            return false;
        } finally {
            Object.assign(this, saved);
        }
    }

    /**
     * A finished walk whose board has work again begins the next walk on its own, so the chip shows that
     * first step rather than a Walk again that costs a press to learn it. Planning only: no button is
     * pressed. Looks only when the board has changed since the last look, never while the player has put
     * the walk away, and never over a walk that is mid-way.
     * @returns {boolean} Whether a new walk was begun
     * @private
     */
    _rearmIfWork() {
        if (this.state !== 'done' || this.loadingStart || this.hidden || !this.isInitialized) return false;
        if (this._boardTabHidden()) return false;
        const signature = this._boardSignature();
        if (signature === this.rearmSignature) return false;
        this.rearmSignature = signature;
        if (!this._boardHasWork()) return false;
        this.carryQuotes = new Map(this.chooserQuotes);
        this.start().catch((error) => console.error('[TaskRerollWalk] Starting the walk failed:', error));
        return true;
    }

    /**
     * Whether this walk put something new on the board: a reroll, a discard, a claim, or a Read that
     * revealed tasks. Only then is the closing sort offered.
     * @returns {boolean}
     * @private
     */
    _boardChanged() {
        const tally = this.tally || {};
        return this.readPresses > 0 || tally.rerolled > 0 || tally.trashed > 0 || tally.claimed > 0;
    }

    /**
     * Whether the closing sort would move any card. A board already in sorted order has nothing to tidy,
     * so the walk skips the step. A failed check offers the sort (a press that changes nothing is the mild
     * failure; a board left unsorted is not).
     * @returns {boolean}
     * @private
     */
    _sortWouldChange() {
        try {
            return taskSorter.wouldSortChange() !== false;
        } catch (error) {
            console.error('[TaskRerollWalk] Checking whether a sort would change the board failed:', error);
            return true;
        }
    }

    /** Stop, leaving the board exactly as it is, and put the widget away. */
    stop() {
        // A walk put away mid-way keeps its own account, the way a finished or
        // aborted one does. Without it the idle label read the *previous* walk's
        // summary as "last:", and what this one had spent was shown nowhere.
        const inProgress = this.state === 'ready' || this.state === 'waiting';
        const t = this.tally || {};
        const didSomething =
            ['claimed', 'gifts', 'kept', 'rerolled', 'trashed'].some((key) => t[key] > 0) || t.skipped?.length > 0;
        if (inProgress && !this.loadingStart && didSomething) {
            this.summary = this._summaryText();
            this.summaryTally = this.tally;
            this.priorSummary = '';
        }
        // What was in flight may still be answered; a press the player makes from here on is their own
        for (const bill of this.openBills) bill.givenUp = true;
        // Bumped so a start still awaiting its thresholds cannot come back and
        // re-arm the walk this call just cancelled
        this.startGeneration += 1;
        this.loadingStart = false;
        this.offered = '';
        this.state = 'idle';
        this.step = null;
        this.hidden = true;
        this._highlightButton(null);
        // Nothing is in flight once the walk has stopped waiting for it
        this.paidFor = null;
        this.paidWaits = 0;
        this.pendingBill = null;
        this.pendingClaim = null;
        this.claimWaits = 0;
        this.pendingGift = null;
        this.giftWaits = 0;
        this.carryQuotes = null;
        this.awaitingReadSort = false;
        this.timerRegistry.clearAll();
        this.sortTimerRegistry.clearAll();
        this.settleRegistry.clearAll();
        this.frameQueued = false;
        this.settleWatch = null;
        this.readReplied = false;
        this._removeWidget();
    }

    /** The header 🎲: show the widget again, or put it away. */
    toggleWidget() {
        this.hidden = !this.hidden;
        if (this.hidden) this._removeWidget();
        else this._render();
    }

    /**
     * Re-read the board and work out the next press.
     * @private
     */
    _replan() {
        // Start is still reading the thresholds the plan must obey; its own re-plan follows the read
        if (this.loadingStart) return;
        // Held while the post-read sort is still to come: planning against a
        // board that is about to be reordered names the wrong slot
        if (this.awaitingReadSort) {
            this.state = 'waiting';
            this._render();
            return;
        }
        this.pending = false;
        this.settleWatch = null;
        const planStart = performance.now();
        try {
            this.step = this._plan();
        } finally {
            performanceMonitor.record('rerollWalk:plan', performance.now() - planStart);
        }
        if (this.step) {
            this.state = 'ready';
            // However the plan came about (a click, the game's reply, a redraw, a timer): a click already on its
            // way was aimed at the old label. The same offer planned again is not a change
            const offer = this._offerKey(this.step);
            if (offer !== this.offered) {
                this.offered = offer;
                this.relabeledAt = Date.now();
            }
        } else if (this.pending) {
            // The board is mid-answer; look again shortly rather than ending
            this.state = 'waiting';
            this._replanSoon(UI_SETTLE_MS);
        } else if (!this.message && !this.endSorted && this._boardChanged() && this._sortWouldChange()) {
            // The board is walked: one last press sorts it, so the walk ends on a tidy board. A step of
            // its own rather than a sort on the way into Done, because the walk never moves the board
            // between presses; a later re-plan that finds work replaces it, and the sort is still offered after.
            // A walk that changed nothing (every card kept) has nothing to tidy and goes straight to Done, and so
            // does one whose board is already in the order the sort would give (checked here, on every plan).
            this.step = {
                kind: 'sort',
                card: null,
                slot: 0,
                label: 'Sort the board to finish',
                button: null,
                signature: '',
            };
            this.state = 'ready';
        } else {
            const t = this.tally;
            const nothingElse = !['claimed', 'gifts', 'kept', 'rerolled', 'trashed'].some((key) => t[key] > 0);
            if (!this.message && t.skipped?.length && nothingElse) {
                this.message = `No card on the board could be pressed — walk ended. ${this._skippedText()}`;
            }
            this.state = this.message ? 'stopped' : 'done';
            // As in `stop()`: what is still open may be answered yet, and a press from here on is the player's own
            for (const bill of this.openBills) bill.givenUp = true;
            this.summary = this._summaryText();
            this.summaryTally = this.tally;
            // This walk's own account replaces the one it displaced
            this.priorSummary = '';
        }
        this._render();
    }

    /**
     * What a press on this step would do: its words, and the task it would do it to, since a reroll can bring
     * another task under the same words. The reroll counts tell apart a paid reroll that brings the same task at
     * the top price.
     * @param {Object} step - The planned step
     * @returns {string}
     * @private
     */
    _offerKey(step) {
        const quest = step.card ? questForTaskCard(step.card) : null;
        const counts = [quest?.id, quest?.coinRerollCount, quest?.cowbellRerollCount];
        return [step.kind, step.label, step.signature, ...counts].join('|');
    }

    /**
     * What a card's view looks like for the purpose of telling that a press landed: which task it is, what its
     * reroll counters read, and whether the chooser is open. 'gone' once the card is off the page.
     * @param {HTMLElement|null} card
     * @returns {string}
     * @private
     */
    _viewKey(card) {
        if (!card || !document.contains(card)) return 'gone';
        if (card.matches?.(PURPLES_GIFT)) return `gift|${this._giftPoints(card)}|${this._giftButton(card) ? 1 : 0}`;
        const f = this._rerollFingerprint(card);
        return `${f.signature}|${f.coin}|${f.cowbell}|${f.free}|${this._backButton(card) ? 1 : 0}|${this._rerollButton(card) ? 1 : 0}`;
    }

    /**
     * Note what the press about to be made should change on the board. Called before the click, since a
     * UI-only press can redraw within the click itself.
     * @param {Object} planned - The step
     * @param {boolean} serverBound - Whether the game's reply is part of the answer
     * @private
     */
    _armSettleWatch(planned, serverBound) {
        this.settleWatch = { card: planned.card, key: this._viewKey(planned.card), serverBound, replied: false };
    }

    /**
     * Re-plan early if the board now shows what the last press was waiting for. Read-only: re-reads the board
     * and rewrites the label, never clicks. Cheap enough for every board mutation while the walk waits.
     * @param {boolean} [fromReply] - Called because the game's `quests_updated` just arrived
     * @private
     */
    _settleCheck(fromReply = false) {
        if (this.state !== 'waiting') return;
        if (this.awaitingReadSort) {
            // Read: the reply has come and the notice is gone, so the new cards are on the board
            if (fromReply) this.readReplied = true;
            if (this.readReplied && !this._readButton()) this._queueSettle();
            return;
        }
        const watch = this.settleWatch;
        if (!watch) return;
        if (watch.serverBound && !watch.replied) return;
        if (this._viewKey(watch.card) === watch.key) return;
        this._queueSettle();
    }

    /**
     * Queue one early re-plan for the next frame, however many mutations ask for it.
     * @private
     */
    _queueSettle() {
        if (this.frameQueued) return;
        this.frameQueued = true;
        this.settleRegistry.scheduleTimeout(() => {
            this.frameQueued = false;
            if (this.state !== 'waiting') return;
            if (this.awaitingReadSort) {
                // Proven again at the moment of running: the notice may have come back
                if (this.readReplied && !this._readButton()) this._finishReadSort();
                return;
            }
            this.timerRegistry.clearAll();
            this._replan();
        }, FRAME_MS);
    }

    /**
     * The sort that follows a Read press, then the re-plan against the sorted board. Run by the reply's arrival
     * or, failing that, the fallback timer; whichever comes first cancels the other.
     * @private
     */
    _finishReadSort() {
        this.sortTimerRegistry.clearAll();
        this.settleRegistry.clearAll();
        this.frameQueued = false;
        this.readReplied = false;
        this.awaitingReadSort = false;
        if (config.getSetting('taskSorter_sortAfterRead') || config.getSetting('taskSorter_autoSort')) {
            try {
                taskSorter.sortTasks(true);
            } catch (error) {
                console.error('[TaskRerollWalk] Post-read sort failed:', error);
            }
        }
        this._replan();
    }

    /**
     * Re-plan once the game has finished redrawing.
     * @param {number} delay - How long to leave it
     * @private
     */
    _replanSoon(delay) {
        this.timerRegistry.clearAll();
        this.timerRegistry.scheduleTimeout(() => this._replan(), delay);
    }

    /**
     * Perform the one game click the widget is currently offering.
     *
     * Exactly one click leaves this method, on exactly the button the label
     * named, and only after the board has been checked against the plan. There
     * is no path through it that clicks twice, and nothing it schedules clicks
     * at all — the timer it sets only re-reads the board and rewrites the label.
     *
     * @returns {boolean} Whether the click was made
     */
    advance() {
        if (this.state !== 'ready' || !this.step) return false;

        const planned = this.step;

        // Planned again, which stops the walk and says so
        if (connectionState.getState() === 'disconnected') return this._relabel();

        // The closing sort is Toolasha's own sort, not a game button: one press, one forced pass (as the ↕ Sort
        // control runs), then the walk is done
        if (planned.kind === 'sort') {
            this.endSorted = true;
            try {
                // Re-checked at the press: a board that reached sorted order since the label was drawn has
                // nothing to sort, and the press only finishes the walk
                if (this._sortWouldChange()) taskSorter.sortTasks(true);
            } catch (error) {
                console.error('[TaskRerollWalk] Closing sort failed:', error);
            }
            this._replan();
            return true;
        }

        // The Read press acts on the unread notice, not a task card, so the
        // slot and signature checks below do not apply to it — the button being
        // findable right now is the whole proof the notice is still there.
        if (planned.kind === 'read') {
            const readButton = this._readButton();
            if (!readButton) {
                // Read elsewhere already — nothing to press, walk on
                return this._relabel();
            }
            clickThroughReact(readButton, { reactFirst: true });
            this.readPresses += 1;
            this.state = 'waiting';
            this._render();
            // Reading reveals tasks appended unsorted; a player who asked for a
            // sorted board expects them ordered, and the walk plans against
            // whatever order it finds — so sort first, then replan against the
            // settled board.
            //
            // This is the *only* sort that happens here. The sorter's own
            // sort-after-read is a delegated document click listener, and the
            // press above went through the game's React handler
            // (`clickThroughReact(…, { reactFirst: true })`), which dispatches
            // no DOM event at all — so that listener never fires for a walk.
            //
            // Hence both settings: `taskSorter_sortAfterRead` is the one written
            // for this exact moment, and asking only `taskSorter_autoSort` (the
            // *panel opening* setting) left anyone with sort-after-read on and
            // auto-sort off with a board that never re-sorted.
            //
            // And forced, for the same reason the Sort Tasks button forces. An
            // unforced pass returns without touching the board while any card is
            // mid-flow, and a reroll chooser left open is the walk's ordinary
            // resting state — the game keeps the chooser open after a reroll and
            // the walk only presses Back on cards it skips. Nothing is pulled out
            // from under a click by it: the walk owns the pressing here, it re-reads
            // the board in the `_replan()` on the next line, and `advance()` proves
            // the slot and the task again before any click.
            //
            // And on a timer of its own. `_replanSoon` clears `timerRegistry`
            // before every re-plan, and the walk re-plans on `quests_updated`
            // while it is waiting — which is exactly what reading tasks sends.
            // Sharing the registry meant the message proving the read had
            // landed was also the message that cancelled the sort, so the
            // forced sort never ran outside a test (where the websocket hook is
            // stubbed and no such message arrives). The sort is not a click and
            // nothing is planned off it, so it does not belong to the walk's
            // press timer in the first place.
            //
            // Nothing is planned until that sort has happened, either: a plan
            // drawn first names a slot the sort is about to move a different
            // card into, and the next press would abort with "Slot 1 is not the
            // card it was". So the `quests_updated` re-plan is held off until
            // the board is in its final order.
            this.awaitingReadSort = true;
            this.readReplied = false;
            this.settleRegistry.clearAll();
            this.frameQueued = false;
            this.sortTimerRegistry.clearAll();
            // The fallback: the game's reply normally runs this a frame after the notice clears (`_settleCheck`)
            this.sortTimerRegistry.scheduleTimeout(() => this._finishReadSort(), SERVER_SETTLE_MS);
            this.timerRegistry.clearAll();
            return true;
        }

        // The popup's limits can change before the widget's observer runs.
        // Revalidate at the press too: a stale limit must not authorize either
        // a payment or a discard that the new limits would keep.
        if (this._capSignature() !== this.planCap) {
            return this._relabel();
        }

        // Purple's Gift is not a task card: no slot or task to prove, only its own enabled Claim button
        if (planned.kind === 'gift') return this._advanceGift(planned);

        const cards = this._cards();

        // A board that moved under the plan is not a reason to stop — the plan
        // was drawn from a snapshot and the snapshot went stale, which the
        // combat ticks alone do many times a minute. Read it again and say what
        // the next press really is; stopping here is what left the chip saying
        // "Close the menu" about a menu that had already closed.
        if (cards[planned.slot - 1] !== planned.card || !document.contains(planned.card)) {
            return this._relabel();
        }
        if (cardTaskKey(planned.card) !== planned.signature) {
            return this._relabel();
        }

        const button = this._buttonFor(planned);
        if (!button || !planned.card.contains(button)) {
            return this._relabel();
        }
        // Greyed out since the plan: planned again, which passes the card over if it stays that way
        if ((planned.kind === 'open' || planned.kind === 'trash') && isButtonUnavailable(button)) {
            return this._relabel();
        }

        // Protection is re-checked at the press, not only at the plan: the
        // walk's click goes through the game's React handler and dispatches no
        // DOM event, so the shield's capture listener never sees it. A task
        // protected between the plan and the press is caught here or nowhere.
        // Back is exempt — closing a menu destroys nothing.
        if (planned.kind !== 'back' && planned.kind !== 'claim') {
            const quest = questForTaskCard(planned.card);
            const hrid = quest?.actionHrid || quest?.monsterHrid || '';
            // No readable task means protection cannot be consulted: refuse
            if (!hrid || this._liveProtectedHrids().has(hrid)) {
                return this._relabel();
            }
            // Progress ticks between the plan and the press. Judged again here, on every press toward giving
            // the task up, a manual step included
            if (isNearlyDone(quest)) {
                return this._relabel();
            }
        }

        // Discarding a task is only on offer while the setting says so; it is
        // read again here because it can be switched off anywhere in the
        // settings after the step was planned
        if (
            (planned.kind === 'trash' || planned.kind === 'confirmDiscard') &&
            !config.getSetting('tasks_rerollWalkTrashAtLimit')
        ) {
            return this._relabel();
        }

        // A manual step is the player's press, not the walk's: the game refuses
        // synthetic clicks on the buttons that spend or destroy, so the chip
        // can only bring the button to the player. The spend listener does the
        // bookkeeping when their press lands.
        if (planned.manual) {
            try {
                planned.card.scrollIntoView({ block: 'center', behavior: 'smooth' });
            } catch {
                planned.card.scrollIntoView?.();
            }
            return false;
        }

        // A press the server has to answer for waits for its answer; a press
        // that only opened or closed a menu is React state and is back within a
        // frame. Either way what comes back is a label, not another click.
        const serverBound = planned.kind === 'pay' || planned.kind === 'confirmDiscard' || planned.kind === 'claim';
        this._armSettleWatch(planned, serverBound);
        clickThroughReact(button, { reactFirst: true });
        if (planned.kind === 'open')
            this.openPresses.set(planned.passKey, (this.openPresses.get(planned.passKey) || 0) + 1);
        if (planned.kind === 'claim') this._armClaim(planned);
        else this.walkBegun = true;

        if (planned.kind === 'pay' || planned.kind === 'confirmDiscard') this._armSettle(planned);

        this.state = 'waiting';
        this._render();
        this._replanSoon(serverBound ? SERVER_SETTLE_MS : UI_SETTLE_MS);
        return true;
    }

    /**
     * Answer a click that found the board changed: plan again and press nothing.
     * @returns {boolean} Always false
     * @private
     */
    _relabel() {
        this._replan();
        return false;
    }

    /**
     * The one press the Purple's Gift step makes: its Claim button, through the game's React handler.
     * @param {Object} planned - The gift step
     * @returns {boolean} Whether the click was made
     * @private
     */
    _advanceGift(planned) {
        const button = this._giftButton();
        if (!button) {
            return this._relabel();
        }
        if (planned.manual) {
            try {
                planned.card.scrollIntoView({ block: 'center', behavior: 'smooth' });
            } catch {
                planned.card.scrollIntoView?.();
            }
            return false;
        }
        // Cut short by the card's own redraw (the points text), not by a websocket reply
        this._armSettleWatch(planned, false);
        this._armGift(planned);
        this.state = 'waiting';
        this._render();
        this._replanSoon(SERVER_SETTLE_MS);
        // The claim spends 50 Task Points, so it is pressed as the game's spend buttons must be: after this
        // click handler has returned (next task), on the button found again then, and only while this walk is
        // still the one waiting on it. A press that does not happen is the unanswered claim the wait hands back
        const generation = this.startGeneration;
        setTimeout(() => {
            if (generation !== this.startGeneration || this.state !== 'waiting' || !this.pendingGift) return;
            const live = this._giftButton();
            if (live) clickThroughReact(live, { reactFirst: true });
        }, 0);
        return true;
    }

    /**
     * The player made the press a manual step asked for — do the bookkeeping
     * the walk used to do around its own click.
     * @private
     */
    _manualPressed() {
        const planned = this.step;
        if (!planned?.manual) return;
        this._armSettleWatch(planned, planned.kind !== 'gift');
        if (planned.kind === 'claim') this._armClaim(planned);
        else if (planned.kind === 'gift') this._armGift(planned);
        else this.walkBegun = true;

        if (planned.kind === 'pay' || planned.kind === 'confirmDiscard') this._armSettle(planned);

        this.state = 'waiting';
        this._render();
        this._replanSoon(SERVER_SETTLE_MS);
    }

    /**
     * Remember the claim just pressed so it is counted once the game answers.
     * @param {Object} planned - The claim step
     * @private
     */
    _armClaim(planned) {
        this.pendingClaim = {
            card: planned.card,
            questId: questForTaskCard(planned.card)?.id ?? null,
            signature: planned.signature,
        };
        this.claimWaits = 0;
    }

    /**
     * Point at the button a manual step wants pressed, and only that one.
     * @param {HTMLElement|null} button - The button, or null to clear
     * @private
     */
    _highlightButton(button) {
        if (this.highlightedButton === button) return;
        if (this.highlightedButton) {
            try {
                this.highlightedButton.style.outline = '';
                this.highlightedButton.style.outlineOffset = '';
            } catch {
                // A button that left the DOM has nothing to clear
            }
        }
        this.highlightedButton = button || null;
        if (button) {
            button.style.outline = '3px solid #ffb020';
            button.style.outlineOffset = '2px';
        }
    }

    /**
     * Re-derive the button a planned press acts on, from the card as it is now.
     * @param {Object} planned - The step
     * @returns {HTMLElement|null}
     * @private
     */
    _buttonFor(planned) {
        const card = planned.card;
        if (planned.kind === 'open') return this._rerollButton(card);
        if (planned.kind === 'back') return this._backButton(card);
        if (planned.kind === 'trash') return this._trashButton(card);
        if (planned.kind === 'claim') return this._claimButton(card);
        if (planned.kind === 'gift') return this._giftButton();
        if (planned.kind === 'confirmDiscard') return this._discardButton(card);
        if (planned.kind === 'pay') {
            const option = preferredRerollOption(findRerollOptions(card), planned.currency);
            if (!option) return null;
            // React can reuse a button while changing its quote. Node identity
            // alone does not prove that this is still the payment on the label,
            // and a free offer disappearing must never fall through to paid.
            if (option.kind !== planned.currency || option.cost !== planned.cost) return null;
            if (planned.manual) {
                // The player presses whatever button is on screen, and the board
                // redraws freely between the plan and the press — so the guard
                // is that the button still costs what the label says, not that
                // it is the same DOM element
                return option.button;
            }
            // The chooser must still be offering exactly what the label priced
            if (planned.button && option.button !== planned.button) return null;
            return option.button;
        }
        return null;
    }

    /**
     * Stop the walk without clicking anything.
     * @param {string} message - Why
     * @returns {boolean} Always false
     * @private
     */
    _abort(message) {
        this.state = 'stopped';
        this.message = message;
        this.step = null;
        // A walk that stopped early still spent whatever it spent, and that
        // account outlives the widget the same way a finished one's does
        this.summary = this._summaryText();
        this.summaryTally = this.tally;
        this.priorSummary = '';
        this._render();
        return false;
    }

    // ----------------------------------------------------------------- widget

    /**
     * What the walk has spent so far, in the currencies it actually spent.
     *
     * A readout, not a rule: nothing here stops or slows the walk, and the
     * module's one stopping rule is still the shield popup's. It exists because
     * the alternative was reading it off your coin balance afterwards.
     *
     * @param {Object} [tally] - A walk's counts; this walk's by default
     * @returns {string} `120K🪙 + 3🔔`, or empty when nothing has been paid
     */
    spendLabel(tally = this.tally) {
        const parts = [];
        if (tally.goldSpent > 0) parts.push(coinLabel(tally.goldSpent));
        if (tally.cowbellsSpent > 0) parts.push(cowbellLabel(tally.cowbellsSpent));
        return parts.join(' + ');
    }

    /**
     * What one finished walk did, and what it cost.
     * @returns {string}
     * @private
     */
    _summaryText(tally = this.tally) {
        const { kept, rerolled, trashed } = tally;
        const claimed = tally.claimed || 0;
        const gifts = tally.gifts || 0;
        const spent = this.spendLabel(tally);
        const nearly = tally.nearlyDone ? ` (${tally.nearlyDone} nearly done)` : '';
        return (
            (claimed ? `${claimed} claimed, ` : '') +
            (gifts ? `${gifts} gift${gifts === 1 ? '' : 's'} claimed, ` : '') +
            `${kept} kept${nearly}, ${rerolled} rerolled, ${trashed} trashed` +
            (spent ? ` · spent ${spent}` : '') +
            (tally.skipped?.length ? ` · ${this._skippedText(tally)}` : '')
        );
    }

    /**
     * The cards the walk could not press, each with why.
     * @param {Object} [tally] - A walk's counts; this walk's by default
     * @returns {string} `skipped #2 Cooking - Stew (no reroll button), #5 …`
     * @private
     */
    _skippedText(tally = this.tally) {
        const cards = (tally.skipped || []).map(({ slot, name, reason }) => `#${slot} ${name} (${reason})`);
        return `skipped ${cards.join(', ')}`;
    }

    /**
     * What the widget's main button says right now.
     * @returns {string}
     */
    chipLabel() {
        return this._barMode() === 'toolbar' ? this._shortLabel() : this._fullLabel();
    }

    /**
     * The compact label the toolbar mode shows: the action and its cost, with
     * every note (the cheaper-than comparison, the open-the-menu hint, the
     * running spend, the summary) left to the button's hover title.
     * @returns {string}
     * @private
     */
    _shortLabel() {
        if (this.state === 'ready' && this.step) {
            const action = String(this.step.label)
                .replace(/\s*\([^)]*\)/g, '')
                .replace(/,\s*open the menu.*$/, '')
                .trim();
            return `${this.step.manual ? '👉' : '▶'} ${action}`;
        }
        if (this.state === 'waiting') return '⏳ Walking…';
        // The docked button is one narrow line: a count only, with the reasons in the line under the toolbar.
        // Every card passed over ends as a stop, so that state counts them too
        const skipped = this.tally.skipped?.length || 0;
        if (this.state === 'stopped') return skipped ? `⚠ Stopped · ${skipped} skipped` : '⚠ Walk stopped';
        if (this.state === 'idle') return '▶ Reroll walk';
        return skipped ? `↻ Again · ${skipped} skipped` : '↻ Walk again';
    }

    /**
     * The full one-line account of the walk: what a floating panel shows, and
     * what the toolbar button keeps in its hover title.
     * @returns {string}
     * @private
     */
    _fullLabel() {
        const spent = this.spendLabel();
        // The running total rides along with the next action, so a walk that has
        // been paying for a while says so before the next payment, not after
        const running = spent ? ` · spent ${spent}` : '';
        if (this.state === 'ready' && this.step) {
            return `${this.step.manual ? '👉' : '▶'} ${this.step.label}${running}`;
        }
        if (this.state === 'waiting') return `⏳ Waiting for the game…${running}`;
        if (this.state === 'stopped') return `⚠ ${this.message}${running}`;
        // Idle carries the last walk's summary while there is one: the ✕ takes
        // the widget away, and taking the readout with it meant the one press
        // that ends a walk is also the press that destroys its only account of
        // what it spent
        const lastSummary = this.summary || this.priorSummary;
        if (this.state === 'idle') return lastSummary ? `▶ Reroll walk — last: ${lastSummary}` : '▶ Reroll walk';
        // A finished walk collapses to a Walk again chip; its summary is the
        // chip's hover title
        return this._doneLabel();
    }

    /**
     * The floating panel's finished label: how many cards were passed over, and why when that is short enough.
     * @returns {string}
     * @private
     */
    _doneLabel() {
        const skipped = this.tally.skipped || [];
        if (!skipped.length) return '↻ Walk again';
        const reasons = [...new Set(skipped.map((card) => card.reason))].join(', ');
        const why = reasons.length <= DONE_REASONS_MAX_LENGTH ? `: ${reasons}` : '';
        return `↻ Walk again (${skipped.length} skipped${why})`;
    }

    /**
     * Why the docked walk passed cards over, as a line under the board's toolbar row: the button has room for
     * the count alone and a touch screen cannot open its hover. It follows the row rather than joining it (the
     * game's row is one fixed line), so it wraps without moving the button. Up only while a finished or stopped
     * walk has skips; a press takes it away.
     * @private
     */
    _renderSkipLine() {
        const skipped = this.tally.skipped || [];
        const ended = this.state === 'done' || this.state === 'stopped';
        const header = document.querySelector(GAME.TASK_PANEL);
        if (this.widgetMode !== 'toolbar' || !ended || !skipped.length || this.dismissedSkips === this.tally) {
            this._removeSkipLine();
            return;
        }
        const counts = new Map();
        for (const { reason } of skipped) counts.set(reason, (counts.get(reason) || 0) + 1);
        const reasons = [...counts].map(([reason, n]) => (counts.size > 1 ? `${reason} (${n})` : reason));
        const text = `Skipped ${skipped.length} card${skipped.length === 1 ? '' : 's'}: ${reasons.join(', ')}`;

        let line = document.getElementById(SKIP_LINE_ID);
        if (!line) {
            line = document.createElement('div');
            line.id = SKIP_LINE_ID;
            line.setAttribute('role', 'status');
            line.title = 'Press to dismiss';
            line.style.cssText =
                'box-sizing:border-box; width:100%; padding:2px 8px; font-size:11px; line-height:16px; ' +
                `white-space:normal; overflow-wrap:anywhere; cursor:pointer; color:${GAME_COLORS.textDim};`;
            line.addEventListener('click', () => {
                this.dismissedSkips = this.tally;
                this._removeSkipLine();
            });
        }
        if (line.textContent !== text) line.textContent = text;
        const row = header.closest('[class*="TasksPanel_taskBoardInfo"]') || header;
        if (row.nextElementSibling !== line) row.after(line);
    }

    /** @private */
    _removeSkipLine() {
        document.getElementById(SKIP_LINE_ID)?.remove();
    }

    /**
     * Show the widget while the board is on screen, and take it away when the
     * player leaves the Tasks page.
     * @private
     */
    _syncWidget() {
        if (!document.querySelector(GAME.TASK_LIST)) {
            this._removeWidget();
            // The board is gone: the last walk's readout has nowhere to be read
            // and no longer describes what is on screen
            this.summary = '';
            this.priorSummary = '';
            this.boardAbsent = true;
            return;
        }
        this.boardAbsent = false;
        // A finished walk meets a board with work on it again: plan the first step so the chip shows it
        if (this.state === 'done' && this._rearmIfWork()) return;
        // The shield popup's cap can move while the walk sits armed, and the
        // step on the label was decided under the old one. Re-planning here
        // rather than only in `_render` is what makes an edit land on the very
        // next label instead of after a reload; `_render` is called from
        // `_replan`, so the check belongs on this side of it.
        if (this.state === 'ready' && this._capSignature() !== this.planCap) {
            this._replan();
            return;
        }
        // A board redraw can retire the armed step — the menu it wanted closed
        // closes, the task it priced rerolls, the card unmounts. Re-plan the
        // moment the step stops matching what is on screen, so the chip never
        // goes on asking for a press the board has already outgrown.
        // The closing sort goes the same way when the board gets into order by itself (a reroll lands where it
        // belongs, a card is claimed away): nothing is left to sort, so the walk is done
        if (this.state === 'ready' && this.step?.kind === 'sort' && !this._sortWouldChange()) {
            this._replan();
            return;
        }
        if (this.state === 'ready' && this.step?.card) {
            const stale =
                !document.contains(this.step.card) ||
                cardTaskKey(this.step.card) !== this.step.signature ||
                this._stepOutgrown(this.step) ||
                !this._buttonFor(this.step);
            if (stale) {
                this._replan();
                return;
            }
        }
        this._render();
    }

    /**
     * Whether an armed step would give up a task that has since reached 75%. Back closes a menu, and a claim
     * and the gift give up nothing.
     * @param {Object} step - The planned step
     * @returns {boolean}
     * @private
     */
    _stepOutgrown(step) {
        if (!['open', 'pay', 'trash', 'confirmDiscard'].includes(step.kind)) return false;
        return isNearlyDone(questForTaskCard(step.card));
    }

    /**
     * Whether a sync would find what the last one did: no task list, no widget, no readout, no press waiting.
     * Only then may the board watcher skip a batch that cannot have brought the list in.
     * @returns {boolean}
     * @private
     */
    _idleWithoutBoard() {
        return this.boardAbsent && !this.widget && this.state !== 'waiting' && !this.summary && !this.priorSummary;
    }

    /**
     * The ceiling a plan is drawn under, and the currency it pays in, as one comparable string. The currency is
     * in it because the setting can be changed from the settings panel too, where no replan follows: the press
     * would otherwise spend the currency the old plan named.
     * @returns {string}
     * @private
     */
    _capSignature() {
        const { coinThreshold, cowbellThreshold } = this._blockThresholds();
        const preference = String(config.getSettingValue('tasks_rerollWalkCurrency', 'auto') || 'auto');
        return `${coinThreshold}/${cowbellThreshold}/${preference}`;
    }

    /**
     * Build the widget if it is wanted and not already up.
     * @returns {Object|null} The widget, or null when it is hidden
     * @private
     */
    _ensureWidget() {
        if (this.hidden) {
            this._removeWidget();
            return null;
        }
        const mode = this._barMode();
        // Both modes live on the Task Board only: inside its tab panel the
        // game hides the widget with the board; the floating one, which sits
        // outside the panel's flow, is checked against the panel's hidden class.
        const header = mode === 'toolbar' ? document.querySelector(GAME.TASK_PANEL) : null;
        if (mode === 'toolbar' ? !header : this._boardTabHidden()) {
            this._removeWidget();
            return null;
        }
        if (this.widget && this.widgetMode === mode) {
            const home = mode === 'toolbar' ? header : document.body;
            if (mode === 'toolbar' ? home.contains(this.widget.element) : document.body.contains(this.widget.element)) {
                return this.widget;
            }
        }
        // A replaced toolbar or board can take its widget out of the DOM, and a
        // changed position setting needs the other kind. Dispose the old
        // observer/listeners before losing the old widget handle.
        this._removeWidget();

        const docked = mode === 'toolbar';
        const widget = createFloatingWidget({
            id: CHIP_ID,
            top: '110px',
            right: '24px',
            accent: GAME_COLORS.text,
            positionKey: PANEL_POSITION_KEY,
            position: null,
            // Leaving the board takes the strip down; `_mountFloating` puts the next one where this one was dragged
            onMove: (position) => {
                this.panelPosition = position;
            },
            zIndex: CHIP_Z_INDEX,
            mainClass: 'mwi-task-reroll-walk-advance',
            closeClass: 'mwi-task-reroll-walk-stop',
        });
        blockHeldKey(widget.main);
        widget.main.addEventListener('click', () => this._onMainClick());
        // Docked, the board's own Sort Tasks button is beside it and does the same forced sort; the
        // walk's copy is for the floating panel, which has no such button.
        if (!docked) widget.extras.appendChild(this._buildSortButton());
        widget.close.title = CLOSE_HELP;
        widget.close.addEventListener('click', () => this.stop());
        // After the shell's own toggle, so the drawer is rebuilt with whatever
        // the shield popup's thresholds say the moment it is opened
        widget.gear.addEventListener('click', () => this._renderSettings());

        this._addInfoControl(widget);
        if (docked) this._styleDocked(widget, header);
        else this._mountFloating(widget);
        this._sizeForTouch(widget);
        this.widget = widget;
        this.widgetMode = mode;
        this._renderSettings();
        return widget;
    }

    /**
     * Where the bar is mounted: the Task Board toolbar (default) or the older
     * movable floating panel.
     * @returns {'toolbar'|'floating'}
     * @private
     */
    _barMode() {
        return config.getSettingValue('tasks_rerollWalkBarPosition', 'toolbar') === 'floating' ? 'floating' : 'toolbar';
    }

    /**
     * Whether the Task Board's tab panel is the game's hidden one (Task Shop or
     * Statistics is showing).
     * @returns {boolean}
     * @private
     */
    _boardTabHidden() {
        const list = document.querySelector(GAME.TASK_LIST);
        return Boolean(list?.closest('[class*="TabPanel_hidden"]'));
    }

    /**
     * Put the bar in the Task Board toolbar row and make it look like part of
     * it: no box, and the game's own small buttons.
     * @param {Object} widget - The floating-widget parts
     * @param {HTMLElement} header - The toolbar row
     * @private
     */
    _styleDocked(widget, header) {
        const style = widget.element.style;
        style.position = 'relative';
        style.top = '';
        style.right = '';
        style.zIndex = '';
        style.display = 'inline-flex';
        style.flexDirection = 'column';
        style.verticalAlign = 'middle';
        style.marginLeft = '8px';
        style.padding = '0';
        style.border = '0';
        style.background = 'transparent';
        style.borderRadius = '0';
        style.boxShadow = 'none';
        style.cursor = 'default';
        style.touchAction = 'auto';
        style.maxWidth = '100%';
        style.minWidth = '0';
        style.flex = '0 0 auto';
        widget.element.dataset.toolashaDocked = 'true';
        widget.row.style.flexWrap = 'nowrap';
        widget.row.style.gap = '4px';
        widget.status.style.display = 'none';

        // The toolbar's own button look, as "Merged crafting walk" uses it
        const sort = widget.extras.querySelector('.mwi-task-reroll-walk-sort');
        for (const button of [widget.main, widget.gear, sort, widget.info?.button]) {
            if (!button) continue;
            button.className = `${button.className} ${TOOLBAR_BUTTON_CLASS}`.trim();
            button.style.cssText = '';
            // The game-look hover handlers stay on the button; these buttons wear the toolbar's own class, so
            // they paint nothing inline. A widget built for the floating mode makes new buttons, so this
            // never has to be undone.
            stopButtonHover(button);
        }
        // No ✕ in the toolbar: the gear drawer's "Hide the walk" and the header 🎲 manage it there
        widget.close.remove();
        // One line at one width, so a long step label cannot move what follows; the hover title has it in full
        widget.main.style.width = DOCKED_MAIN_WIDTH;
        widget.main.style.boxSizing = 'border-box';
        widget.main.style.whiteSpace = 'nowrap';
        widget.main.style.minWidth = '0';
        widget.main.style.maxWidth = '100%';
        widget.main.style.overflow = 'hidden';
        widget.main.style.textOverflow = 'ellipsis';

        for (const node of [widget.settings, widget.info?.panel]) {
            if (!node) continue;
            const drawer = node.style;
            drawer.position = 'absolute';
            drawer.top = '100%';
            drawer.left = '0';
            drawer.zIndex = String(CHIP_Z_INDEX);
            drawer.background = GAME_COLORS.background;
            drawer.border = `1px solid ${GAME_COLORS.border}`;
            drawer.borderRadius = 'var(--radius-sm, 0.25rem)';
            drawer.padding = '6px 9px';
            drawer.marginTop = '4px';
        }
        // First in the bar, so the Claim Reward button and the Rerolls count coming and going cannot move it
        // under a player's cursor. The Merged crafting walk button stays right after it.
        header.prepend(widget.element);
        const merged = header.querySelector(`#${MERGED_WALK_BUTTON_ID}`);
        if (merged) widget.element.after(merged);
    }

    /**
     * Mount the movable floating panel, restoring its saved position and
     * docking it into the board's flow on a narrow pane.
     * @param {Object} widget - The floating-widget parts
     * @private
     */
    _mountFloating(widget) {
        document.body.appendChild(widget.element);
        // Restore before the responsive dock captures desktop geometry. The
        // shared shell normally defers this until layout, which is too late
        // once the strip has already moved into its narrow flow row.
        if (this.panelPosition) {
            const { left, top } = this.panelPosition;
            widget.element.style.left = `${Math.max(0, Math.min(left, window.innerWidth - widget.element.offsetWidth))}px`;
            widget.element.style.top = `${Math.max(0, Math.min(top, window.innerHeight - widget.element.offsetHeight))}px`;
            widget.element.style.right = 'auto';
        }
        const list = document.querySelector(GAME.TASK_LIST);
        if (!list?.parentElement) return;
        // Keep the walk below the tabs and in the board's scroll flow, not
        // fixed over the page heading. Desktop keeps its saved position.
        let wideInline = null;
        const detach = dockWhenNarrow(widget.element, {
            host: list.parentElement,
            before: list,
            measure: list.closest(GAME.GAME_PANEL) || list.parentElement,
            // Nothing re-injects the walk, so a lost wide position falls back to the body it opened in
            onHomeLost: (element) => document.body.appendChild(element),
            onChange: (narrow) => {
                widget.element.style.touchAction = narrow ? 'auto' : 'none';
                widget.element.style.cursor = narrow ? 'default' : 'move';
                const touched = [
                    [widget.main, 'whiteSpace', 'normal'],
                    [widget.main, 'minWidth', '0'],
                    [widget.main, 'maxWidth', '100%'],
                    [widget.main, 'overflowWrap', 'anywhere'],
                    [widget.status, 'minWidth', '0'],
                    [widget.status, 'maxWidth', '100%'],
                ];
                if (narrow) {
                    // What the wide layout had, so leaving the narrow one puts back exactly that
                    wideInline = touched.map(([node, property]) => node.style[property]);
                    for (const [node, property, value] of touched) node.style[property] = value;
                } else if (wideInline) {
                    touched.forEach(([node, property], index) => {
                        node.style[property] = wideInline[index];
                    });
                    wideInline = null;
                }
            },
        });
        const remove = widget.remove;
        widget.remove = () => {
            detach();
            remove();
        };
    }

    /**
     * The widget's Sort control.
     *
     * One press, one sort, and nothing else: it runs the same forced pass the
     * board's own Sort Tasks button runs, with no walk state touched and no
     * timer set. It is deliberately not automation — the walk sorts by itself
     * only after a Read, and a board that shuffles between rerolls is the thing
     * the sorter's module header refuses to do. What it is for is the middle of
     * a walk, where a card has just been rerolled into something that belongs
     * somewhere else and the player wants to see it there.
     *
     * It sits beside the main button in every state, the ✓ Done summary
     * included, because a finished walk is exactly when a board wants tidying.
     *
     * @returns {HTMLElement} The button
     * @private
     */
    _buildSortButton() {
        const button = document.createElement('button');
        button.className = 'mwi-task-reroll-walk-sort';
        button.textContent = '↕ Sort';
        button.title = SORT_HELP;
        styleGameButton(button, 'quiet', true);
        button.style.whiteSpace = 'nowrap';
        button.addEventListener('mousedown', (event) => event.stopPropagation());
        button.addEventListener('pointerdown', (event) => event.stopPropagation());
        button.addEventListener('click', () => this._sortBoard());
        return button;
    }

    /**
     * Sort the board once: the ↕ Sort control's press, and the finished walk's
     * main button. Nothing is scheduled and no game button is pressed.
     * @private
     */
    _sortBoard() {
        try {
            taskSorter.sortTasks(true);
        } catch (error) {
            console.error('[TaskRerollWalk] Sorting from the widget failed:', error);
        }
        // A sort moves cards between slots, and the armed step names a
        // slot. Re-reading the board here re-binds the label to the card
        // that is actually there, rather than leaving the next press to
        // abort with "Slot N is not the card it was".
        if (this.state === 'ready') this._replan();
    }

    /** @private */
    _onMainClick() {
        if (this.state === 'ready') {
            // The label has only just changed under the pointer: this click was aimed at the old one
            const costly = this.step?.kind === 'pay' || this.step?.kind === 'confirmDiscard';
            if (costly && Date.now() - this.relabeledAt < RELABEL_GUARD_MS) return;
            this.advance();
            return;
        }
        if (this.state === 'waiting') return;
        // A click handler cannot await; the walk's own state is what the press
        // after this one reads, and a failed read leaves the thresholds as they
        // were rather than stopping the walk
        this.start().catch((error) => console.error('[TaskRerollWalk] Starting the walk failed:', error));
    }

    /**
     * The walk's own settings, plus the two numbers it obeys but does not own.
     * @private
     */
    _renderSettings() {
        const widget = this.widget;
        if (!widget || !widget.settingsOpen) return;

        // Docked there is no ✕, so the drawer carries the way to put the walk away
        const hideRow = this.widgetMode === 'toolbar' ? [this._buildHideRow()] : [];
        if (this.state === 'done') {
            widget.settings.replaceChildren(widgetDivider(), ...hideRow);
            return;
        }

        const cap = this._liveCapBlock();
        widget.settings.replaceChildren();
        widget.settings.append(
            widgetDivider(),
            widgetNote('The walk rerolls a task until the shield popup would block the next reroll.'),
            widgetReadOnlyRow({
                label: 'Block rerolls at',
                value: cap.enabled
                    ? `${coinLabel(cap.coin)} / ${cowbellLabel(cap.cowbell)}`
                    : 'off — nothing is blocked on price',
                hint: 'Edited in the 🛡 task-protection popup, not here.',
                title: this._capHelp(cap),
            }),
            widgetSelectRow({
                key: 'tasks_rerollWalkCurrency',
                fallback: 'auto',
                label: 'Pay with',
                options: [
                    { value: 'auto', label: 'cheapest' },
                    { value: 'cowbell', label: 'cowbells' },
                    { value: 'coin', label: 'coins' },
                ],
                title: PAY_HELP,
                onChange: () => {
                    if (this.state === 'ready') this._replan();
                },
            }),
            widgetCheckboxRow({
                key: 'tasks_rerollWalkTrashAtLimit',
                label: 'Discard a task once both reroll options are blocked',
                title: TRASH_HELP,
                onChange: () => {
                    if (this.state === 'ready') this._replan();
                },
            }),
            ...hideRow
        );
    }

    /**
     * The docked bar's way to put the walk away, in place of the ✕ it does not have: the same stop the
     * ✕ runs. The header 🎲 shows the walk again.
     * @returns {HTMLElement}
     * @private
     */
    _buildHideRow() {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `mwi-task-reroll-walk-hide ${TOOLBAR_BUTTON_CLASS}`;
        button.textContent = 'Hide the walk';
        button.title = `${CLOSE_HELP} The 🎲 in the task panel header shows it again.`;
        button.addEventListener('click', () => this.stop());
        return button;
    }

    /** @private */
    _render() {
        // The highlight follows the armed manual step and nothing else — it is
        // how the player knows which press the label is asking for
        const manualButton =
            this.state === 'ready' && this.step?.manual && document.contains(this.step.card)
                ? this._buttonFor(this.step)
                : null;
        this._highlightButton(manualButton);

        const widget = this._ensureWidget();
        if (!widget) return;

        // Idempotent on purpose: a DOM write here is a mutation, and this is
        // called from a mutation watcher
        const label = this.chipLabel();
        if (widget.main.textContent !== label) widget.main.textContent = label;
        const disabled = this.state === 'waiting';
        if (widget.main.disabled !== disabled) widget.main.disabled = disabled;
        const color = this.state === 'waiting' ? '#999' : this.state === 'stopped' ? '#ffb74d' : GAME_COLORS.text;
        if (this.widgetMode !== 'toolbar' && widget.main.style.color !== color) widget.main.style.color = color;
        const title = this._mainHelp();
        if (widget.main.title !== title) widget.main.title = title;
        // Done is a small chip: just Walk again and the ✕. Sort and the
        // settings drawer have nothing to say about a finished walk.
        const done = this.state === 'done';
        const collapsed = done ? 'none' : '';
        if (widget.extras.style.display !== collapsed) widget.extras.style.display = collapsed;
        // Docked, the gear stays through Done: its drawer is then the only way to hide the walk
        const gearCollapsed = this.widgetMode === 'toolbar' ? '' : collapsed;
        if (widget.gear.style.display !== gearCollapsed) widget.gear.style.display = gearCollapsed;
        // Floating, Done folds the drawer away. Docked, the drawer is the only way to hide the walk, and
        // this runs on every redraw (opening the drawer is itself one), so closing it here shut it again
        // a moment after the gear opened it
        if (done && this.widgetMode !== 'toolbar' && widget.settingsOpen) widget.setSettingsOpen(false);
        this._renderInfo();
        this._renderSkipLine();
    }

    /**
     * What the main button's hover title says now: the full label in the toolbar, then what the
     * next press does.
     * @returns {string}
     * @private
     */
    _mainHelp() {
        const docked = this.widgetMode === 'toolbar';
        const detail = docked
            ? `${this._fullLabel()}
`
            : '';
        const guidance =
            this.state === 'ready'
                ? this.step?.manual
                    ? 'The game only accepts this press straight from you — press the highlighted button on the card. This chip scrolls it into view.'
                    : this.step?.kind === 'sort'
                      ? 'The board is walked. This press sorts it the way the Sort Tasks button does (no game button is pressed), and then the walk is done.'
                      : 'One press, one game action. Nothing else happens until you press again.'
                : this.state === 'idle'
                  ? 'Start at the top of the board. Every press does one thing, then says what the next would do.'
                  : this.state === 'done'
                    ? `✓ Done — ${this._summaryText()}. Press to walk the board again from the top.`
                    : '';
        const prior =
            this.priorSummary && (this.state === 'ready' || this.state === 'waiting')
                ? `\nLast walk: ${this.priorSummary}.`
                : '';
        return (this.state === 'done' ? guidance : `${detail}${guidance}${prior}`).trim();
    }

    /**
     * On a touch screen the widget's buttons are 17px tall, too small to hit. Give them a finger-sized
     * height; the width and look stay as they were. Run after mounting, because docking rewrites the
     * buttons' inline styles.
     * @param {Object} widget - The floating-widget parts
     * @private
     */
    _sizeForTouch(widget) {
        if (!hasCoarsePointer()) return;
        const sort = widget.extras.querySelector('.mwi-task-reroll-walk-sort');
        for (const button of [widget.main, sort, widget.info?.button, widget.gear, widget.close]) {
            if (button) button.style.minHeight = TOUCH_MIN_HEIGHT;
        }
    }

    /**
     * The shield-cap row's help.
     * @param {{enabled: boolean, coin: number, cowbell: number}} cap
     * @returns {string}
     * @private
     */
    _capHelp(cap) {
        return cap.enabled
            ? 'A reroll costing this much or more is blocked, exactly as the shield popup blocks it.'
            : 'Cap protection is switched off in the shield popup, so the walk blocks nothing on ' +
                  `price either. Its numbers, for when it is switched back on: ${coinLabel(cap.coin)} / ` +
                  `${cowbellLabel(cap.cowbell)}.`;
    }

    /**
     * On a device with no hover, add an info control that lists the help the buttons keep in their
     * titles. It is its own button: pressing it only shows or hides text, and no walk, sort or spend
     * button is pressed or re-labelled by it. Everything it adds sits inside the widget, so removing
     * the widget removes it and its listeners.
     * @param {Object} widget - The floating-widget parts
     * @private
     */
    _addInfoControl(widget) {
        if (!lacksHover()) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'mwi-task-reroll-walk-info';
        button.textContent = 'ⓘ';
        button.setAttribute('aria-label', 'What these buttons do');
        button.setAttribute('aria-expanded', 'false');
        styleGameButton(button, 'quiet', true);
        const panel = document.createElement('div');
        panel.className = 'mwi-task-reroll-walk-info-panel';
        panel.style.cssText =
            'display:none; flex-direction:column; gap:5px; padding-top:6px; font-size:11px; color:#c8d0e0; ' +
            'max-width:340px; white-space:normal; user-select:text;';
        const setOpen = (open) => {
            widget.infoOpen = open;
            panel.style.display = open ? 'flex' : 'none';
            button.setAttribute('aria-expanded', String(open));
            this._stopInfoFollow?.();
            this._stopInfoFollow = null;
        };
        button.addEventListener('mousedown', (event) => event.stopPropagation());
        button.addEventListener('pointerdown', (event) => event.stopPropagation());
        button.addEventListener('click', (event) => {
            event.stopPropagation();
            const open = !widget.infoOpen;
            if (open && widget.settingsOpen) widget.setSettingsOpen(false);
            setOpen(open);
            if (open) this._placeInfo(widget);
            // Docked, the panel is fixed under its button and has to be moved with it
            if (open && panel.style.position === 'fixed') this._stopInfoFollow = followAnchorOnScroll(panel, button);
            this._renderInfo();
        });
        // The info text and the settings drawer share one spot; opening one puts the other away
        widget.gear.addEventListener('click', () => {
            if (widget.settingsOpen) setOpen(false);
        });
        widget.row.insertBefore(button, widget.gear);
        widget.element.appendChild(panel);
        widget.info = { button, panel, setOpen };
        widget.infoOpen = false;
    }

    /**
     * Size and place the info panel from the viewport. Docked, it would take the toolbar row's width (a
     * narrow column) and run down under the game's chat, so it is fixed under its button instead: as wide as
     * the screen allows up to 340px, kept on screen from the left, and no taller than 40% of the viewport
     * (and the space below it), scrolling inside that. Floating, it stays in the widget's flow and only gets
     * the same height cap.
     * @param {Object} widget - The floating-widget parts
     * @private
     */
    _placeInfo(widget) {
        const { button, panel } = widget.info;
        const style = panel.style;
        style.boxSizing = 'border-box';
        style.overflowY = 'auto';
        const viewportHeight = window.innerHeight || 0;
        const cap = Math.round(viewportHeight * 0.4);
        if (widget.element.dataset.toolashaDocked !== 'true') {
            style.maxHeight = cap ? `${cap}px` : '';
            return;
        }
        const margin = 8;
        const rect = button.getBoundingClientRect();
        const width = Math.max(120, Math.min(340, (window.innerWidth || 340) - margin * 2));
        const left = Math.max(margin, Math.min(rect.left, (window.innerWidth || width) - width - margin));
        const top = rect.bottom + 4;
        style.position = 'fixed';
        style.left = `${left}px`;
        style.top = `${top}px`;
        style.width = `${width}px`;
        style.marginTop = '0';
        style.maxHeight = viewportHeight ? `${Math.max(80, Math.min(cap, viewportHeight - top - margin))}px` : '';
    }

    /**
     * Fill the info panel. Idempotent, like the rest of `_render`: it only writes when the text changed.
     * @private
     */
    _renderInfo() {
        const info = this.widget?.info;
        if (!info) return;
        const done = this.state === 'done';
        const docked = this.widgetMode === 'toolbar';
        const lines = [[null, this._mainHelp()]];
        if (!done && !docked) lines.push(['↕ Sort', SORT_HELP]);
        lines.push(docked ? ['⚙', `Settings, and Hide the walk. ${CLOSE_HELP}`] : ['✕', CLOSE_HELP], [
            '🎲',
            TOGGLE_HELP,
        ]);
        if (!done) {
            lines.push(
                ['Block rerolls at', this._capHelp(this._liveCapBlock())],
                ['Pay with', PAY_HELP],
                ['Discard a task', TRASH_HELP]
            );
        }
        const signature = JSON.stringify(lines);
        if (info.panel.dataset.signature === signature) return;
        info.panel.dataset.signature = signature;
        info.panel.replaceChildren(
            ...lines
                .filter(([, text]) => text)
                .map(([label, text]) => {
                    const line = document.createElement('div');
                    line.textContent = label ? `${label}: ${text}` : text;
                    return line;
                })
        );
    }

    /** @private */
    _removeWidget() {
        this._stopInfoFollow?.();
        this._stopInfoFollow = null;
        this.widget?.remove();
        this.widget = null;
        this.widgetMode = null;
        document.getElementById(CHIP_ID)?.remove();
        this._removeSkipLine();
    }

    /** Take the walk's control and widget off the page and stop listening. */
    cleanup() {
        noteTeardown(this);
        this.stop();
        this.timerRegistry.clearAll();
        this.sortTimerRegistry.clearAll();
        this.settleRegistry.clearAll();
        for (const unregister of this.unregisterHandlers) {
            try {
                unregister();
            } catch (error) {
                console.error('[TaskRerollWalk] Cleanup failed:', error);
            }
        }
        this.unregisterHandlers = [];
        this.boardWatcher = null;
        this.boardAbsent = false;
        document.querySelectorAll(`.${BUTTON_CLASS}`).forEach((el) => el.remove());
        this.state = 'idle';
        this.step = null;
        this.index = 0;
        this.hidden = false;
        this.summary = '';
        this.priorSummary = '';
        this.rearmSignature = null;
        this.openBills = [];
        this.relabeledAt = 0;
        this.offered = '';
        this.summaryTally = null;
        this.priorTally = null;
        this.dismissedSkips = null;
        this.pendingClaim = null;
        this.claimWaits = 0;
        this.pendingGift = null;
        this.giftWaits = 0;
        this.isInitialized = false;
    }

    /** Same as cleanup; the feature registry calls one or the other. */
    disable() {
        this.cleanup();
    }
}

const taskRerollWalk = new TaskRerollWalk();

export default {
    name: 'Task Reroll Walk',
    initialize: async () => {
        await taskRerollWalk.initialize();
    },
    cleanup: () => {
        taskRerollWalk.disable();
    },
    disable: () => {
        try {
            taskRerollWalk.disable();
        } catch (error) {
            console.error('[Task Reroll Walk] Disable failed part-way:', error);
        } finally {
            taskRerollWalk.isInitialized = false;
        }
    },
    /** The walk itself, for tests and for anything that wants to drive it */
    walk: taskRerollWalk,
};
