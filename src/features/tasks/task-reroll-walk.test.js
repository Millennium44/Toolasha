/**
 * @vitest-environment happy-dom
 *
 * The guided reroll walk, held to the one rule that matters.
 *
 * A bulk reroller is exactly the shape of thing this fork does not ship: a
 * button that, once pressed, keeps acting on the game. So the interesting
 * assertions here are not about which card gets rerolled — they are about how
 * many of the game's buttons get clicked per press of ours, which is one, and
 * about what happens when the board is not what the label promised, which is
 * that nothing gets clicked at all.
 *
 * The second thing worth pinning down is the money. The walk stops where the
 * shield popup says to stop, and between the two prices it picks the cheaper
 * one in coins — a rule that is only useful if it says out loud which it picked
 * and why.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const settings = vi.hoisted(() => ({ values: {}, callbacks: {} }));
const stored = vi.hoisted(() => ({ values: {}, transactions: [] }));
const market = vi.hoisted(() => ({ cowbellValue: 8000 }));
const mooPass = vi.hoisted(() => ({ buffs: [] }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => settings.values[key] ?? false,
        getSettingValue: (key, fallback) => settings.values[key] ?? fallback,
        onSettingChange: (key, callback) => {
            (settings.callbacks[key] ||= []).push(callback);
            return () => {};
        },
        setSetting: (key, value) => {
            settings.values[key] = value;
        },
        isFeatureEnabled: (key) => settings.values[key] ?? false,
        COLOR_ACCENT: '#0f0',
        Z_FLOATING_PANEL: 500,
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => {
            stored.transactions.push([key]);
            return stored.values[key] ?? fallback;
        },
        getMany: async (keys) => {
            // One entry however many keys it carries: that is the whole point
            // of a batched read, and what a test counting transactions sees
            stored.transactions.push([...keys]);
            return new Map(keys.map((key) => [key, stored.values[key] ?? null]));
        },
        parseJSON: (raw, _key, fallback = null) => (raw === null ? fallback : raw),
        set: async () => {},
        getJSON: async (key, _store, fallback) => {
            stored.transactions.push([key]);
            return stored.values[key] ?? fallback;
        },
        setJSON: async () => {},
        updateMany: async (_store, keys, mutate) => {
            const values = {};
            for (const key of keys) values[key] = stored.values[key];
            const entries = mutate({ ...values });
            const written = Object.keys(entries || {});
            for (const key of written) {
                stored.values[key] = entries[key];
                values[key] = entries[key];
            }
            return { values, written };
        },
        delete: async (key) => {
            delete stored.values[key];
            return true;
        },
    },
}));
// The walk reads its thresholds through readScoped, whose adopt-once migration
// asks who owns pre-scoping data. The dialog is the consent module's business;
// here the answer is just set.
const consent = vi.hoisted(() => ({ target: null, requested: 0 }));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => consent.target,
    requestAdoptionConsent: async () => {
        consent.requested += 1;
        return null;
    },
}));
const purse = vi.hoisted(() => ({ inventory: null }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 7,
        getMooPassBuffs: () => mooPass.buffs,
        getInventory: () => purse.inventory,
    },
}));
// A real little registry rather than a stub: `quests_updated` is what the walk
// re-plans on, and the post-read sort was being cancelled by exactly that
// message — invisible for as long as no test could send one
const ws = vi.hoisted(() => ({ handlers: {} }));
const connection = vi.hoisted(() => ({ state: 'connected' }));
vi.mock('../../core/connection-state.js', () => ({ default: { getState: () => connection.state } }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler) => {
            (ws.handlers[event] ||= []).push(handler);
        },
        off: (event, handler) => {
            ws.handlers[event] = (ws.handlers[event] || []).filter((h) => h !== handler);
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
// The board watcher would re-render the widget on every DOM change a test makes;
// the tests drive the walk directly instead
const watcher = vi.hoisted(() => ({ callback: null }));
vi.mock('../../utils/dom-observer-helpers.js', () => ({
    createMutationWatcher: (_target, callback) => {
        watcher.callback = callback;
        return () => {};
    },
}));
vi.mock('./task-profit-calculator.js', () => ({ getCowbellValue: () => market.cowbellValue }));
const sorter = vi.hoisted(() => ({ sortTasks: vi.fn(), wouldSortChange: vi.fn(() => true) }));
vi.mock('./task-sorter.js', () => ({ default: sorter }));

const {
    default: taskRerollWalkFeature,
    verdictForCard,
    preferredRerollOption,
    nextRerollCosts,
    chooseReroll,
    isNearlyDone,
} = await import('./task-reroll-walk.js');
const walk = taskRerollWalkFeature.walk;
// The shield popup's own module: the walk reads its live cap from here, so an
// edit made while a walk is armed lands on the next plan
const { default: taskRerollProtection } = await import('./task-reroll-protection.js');

/** Deliver a websocket message to whatever the walk registered for it */
const emit = (event, data = {}) => {
    for (const handler of ws.handlers[event] || []) handler(data);
};

const MILKING = '/actions/milking/cow';
const KEEPER = '/actions/brewing/coffee';

/** Every click the game's buttons receive, in order */
let clicks = [];

/**
 * Wire a button so pressing it is recorded.
 * @param {HTMLElement} button - The game button
 * @param {string} name - The card's task name
 * @param {string} label - The button's own label
 */
function record(button, name, label) {
    button.addEventListener('click', () => clicks.push(`${name}:${label || 'trash'}`));
}

/**
 * Put a board on the page.
 * @param {Array<{name: string, buttons: Array<string>, quest: Object|null}>} specs - One per card
 * @returns {HTMLElement} The task list
 */
function board(specs) {
    document.body.replaceChildren();
    clicks = [];

    const panel = document.createElement('div');
    panel.className = 'TasksPanel_tasksPanel__abc';
    // The Task Board's toolbar row, where the walk docks
    const toolbar = document.createElement('div');
    toolbar.className = 'TasksPanel_taskSlotCount__fixture';
    panel.appendChild(toolbar);
    const list = document.createElement('div');
    list.className = 'TasksPanel_taskList__xyz';
    panel.appendChild(list);
    document.body.appendChild(panel);

    const root = document.createElement('div');
    root.id = 'root';
    document.body.appendChild(root);

    const rootFiber = { child: null, sibling: null, return: null };
    let lastQuestFiber = null;

    for (const spec of specs) {
        const card = document.createElement('div');
        card.className = 'RandomTask_randomTask__1abc';

        const content = document.createElement('div');
        content.className = 'RandomTask_content__2def';
        const name = document.createElement('div');
        name.className = 'RandomTask_name__3ghi';
        name.textContent = spec.name;
        const progress = document.createElement('div');
        progress.textContent = 'Progress: 0 / 100';
        content.append(name, progress);
        card.appendChild(content);

        const action = document.createElement('div');
        action.className = 'RandomTask_action__4jkl';
        for (const label of spec.buttons) {
            const button = document.createElement('button');
            button.textContent = label;
            record(button, spec.name, label);
            action.appendChild(button);
        }
        card.appendChild(action);
        list.appendChild(card);

        // A fiber above the card's buttons carrying its quest, the way the game
        // does — there is no other route to a card's identity
        const questFiber = { memoizedProps: { characterQuest: spec.quest }, return: null, child: null, sibling: null };
        let previous = null;
        for (const button of card.querySelectorAll('button')) {
            const fiber = { stateNode: button, return: questFiber, child: null, sibling: null };
            if (previous) previous.sibling = fiber;
            else questFiber.child = fiber;
            previous = fiber;
        }
        if (lastQuestFiber) lastQuestFiber.sibling = questFiber;
        else rootFiber.child = questFiber;
        lastQuestFiber = questFiber;
    }

    root._reactRootContainer = { current: rootFiber };
    return list;
}

/**
 * Put the game's "You have N unread tasks" notice at the top of the board.
 * @param {HTMLElement} list - The task list
 * @returns {HTMLElement} The notice
 */
function unreadNotice(list) {
    const notice = document.createElement('div');
    notice.className = 'TasksPanel_unreadTasks__sVdle';
    const button = document.createElement('button');
    button.textContent = 'Read';
    record(button, 'Notice', 'Read');
    notice.appendChild(button);
    list.prepend(notice);
    return notice;
}

/** A resting card's buttons: Go, Reroll and the icon-only trash can */
const AT_REST = ['Go', 'Reroll', ''];
/** The reroll chooser */
const CHOOSER = ['Back', 'MooPass Free Reroll (2)'];

/** Quests carry a unique id, and the walk's chooser-price memory keys on it */
let questSeq = 0;

/** A quest for a card, with however many rerolls have been spent on it */
const quest = (actionHrid, coinSpent = 0, cowbellSpent = 0) => ({
    id: ++questSeq,
    actionHrid,
    coinRerollCount: coinSpent,
    cowbellRerollCount: cowbellSpent,
});

/** A reroll landing on a card: another task under the same quest id, with the counts the game now has */
function rerollLands(questFiber, actionHrid, coinSpent, cowbellSpent) {
    const { id } = questFiber.memoizedProps.characterQuest;
    questFiber.memoizedProps.characterQuest = { ...quest(actionHrid, coinSpent, cowbellSpent), id };
}

/** Let the walk's own awaits settle — storage is mocked, so these are microtasks */
const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** What the widget currently offers */
const chipText = () => document.querySelector('.mwi-task-reroll-walk-advance')?.textContent || '';
/** The chip's hover title, which carries a finished walk's summary */
const chipTitle = () => document.querySelector('.mwi-task-reroll-walk-advance')?.title || '';
const skipLine = () => document.getElementById('mwi-task-reroll-walk-skips');
/** A walk that changed the board ends on one more press: the walk's own sort, then Done */
function pressClosingSort() {
    expect(chipText().startsWith('▶ Sort the board to finish')).toBe(true);
    walk.advance();
}

/**
 * The player presses a game button the walk asked for.
 *
 * The game only accepts spending presses from a real user gesture, so the walk
 * never clicks these itself — it highlights the button and listens. A test
 * click can't be `isTrusted`, so the press is recorded through the button (as
 * any real press would be) and the listener's bookkeeping is invoked directly.
 *
 * @param {HTMLElement} list - The task list
 * @param {number} slot - 1-based card position
 * @param {string} label - The button to press
 */
function userPress(list, slot, label) {
    const card = list.children[slot - 1];
    const button = [...card.querySelectorAll('button')].find((b) => b.textContent === label);
    button.click();
    walk._manualPressed();
}

/**
 * Swap a card's action row for a different step of the flow.
 * @param {HTMLElement} list - The task list
 * @param {number} slot - 1-based card position
 * @param {Array<string>} labels - The new buttons
 */
function setButtons(list, slot, labels) {
    const card = list.children[slot - 1];
    const name = card.querySelector('[class*="RandomTask_name"]').textContent;
    const action = card.querySelector('[class*="RandomTask_action"]');
    action.replaceChildren(
        ...labels.map((label) => {
            const button = document.createElement('button');
            button.textContent = label;
            record(button, name, label);
            return button;
        })
    );
    // The fiber tree is rebuilt with the buttons, exactly as React does it
    const root = document.getElementById('root');
    const questFiber = [...list.children].reduce((found, element, index) => {
        if (index !== slot - 1) return found;
        let fiber = root._reactRootContainer.current.child;
        for (let i = 0; i < index; i++) fiber = fiber.sibling;
        return fiber;
    }, null);
    let previous = null;
    questFiber.child = null;
    for (const button of action.querySelectorAll('button')) {
        const fiber = { stateNode: button, return: questFiber, child: null, sibling: null };
        if (previous) previous.sibling = fiber;
        else questFiber.child = fiber;
        previous = fiber;
    }
}

beforeEach(() => {
    vi.useFakeTimers();
    settings.values = {
        tasks_rerollWalk: true,
        // The full-label suites below read the floating panel; the toolbar mode has its own describe
        tasks_rerollWalkBarPosition: 'floating',
        tasks_rerollWalkCurrency: 'auto',
        tasks_rerollWalkTrashAtLimit: true,
    };
    connection.state = 'connected';
    purse.inventory = null;
    // Cap protection on, which is what makes the thresholds below mean anything
    stored.values = { taskCapProtection_7: true };
    stored.transactions = [];
    consent.target = null;
    consent.requested = 0;
    market.cowbellValue = 8000;
    mooPass.buffs = [];
    walk.protectedHrids = new Set();
    walk.state = 'idle';
    walk.step = null;
    walk.index = 0;
    walk.hidden = false;
    walk.widget = null;
    // The shield popup's defaults: nothing is blocked until the price ladder caps
    walk.coinThreshold = 320000;
    walk.cowbellThreshold = 32;
    walk.capProtectionEnabled = true;
    walk.awaitingReadSort = false;
    walk.planCap = '';
    // The shield popup's module is the live source; left uninitialised it says
    // nothing and the walk falls back to its own stored copy above
    taskRerollProtection.protection.isInitialized = false;
    taskRerollProtection.protection.protectedHrids = new Set();
    taskRerollProtection.protection.capProtectionEnabled = true;
    taskRerollProtection.protection.coinThreshold = 320000;
    taskRerollProtection.protection.cowbellThreshold = 32;
    ws.handlers = {};
    // The walk is a singleton, and the spend readout now outlives one walk
    walk.tally = { kept: 0, rerolled: 0, trashed: 0, goldSpent: 0, cowbellsSpent: 0 };
    walk.summary = '';
    walk.paidFor = null;
    walk.pendingBill = null;
    walk.openBills = [];
    walk.relabeledAt = 0;
    walk.offered = '';
    walk.chooserQuotes.clear();
    document.body.replaceChildren();
});

afterEach(() => {
    walk.stop();
    vi.useRealTimers();
});

describe('what the next reroll costs', () => {
    test('the ladder doubles per currency and caps where the game caps it', () => {
        expect(nextRerollCosts(quest(MILKING, 0, 0))).toEqual({ coin: 10000, cowbell: 1 });
        expect(nextRerollCosts(quest(MILKING, 2, 3))).toEqual({ coin: 40000, cowbell: 8 });
        expect(nextRerollCosts(quest(MILKING, 9, 9))).toEqual({ coin: 320000, cowbell: 32 });
    });

    test('a card with no readable quest has no price', () => {
        expect(nextRerollCosts(null)).toBe(null);
    });
});

describe('which reroll gets bought', () => {
    const base = { coinThreshold: 320000, cowbellThreshold: 32, cowbellValue: 8000, preference: 'auto' };

    test('a free reroll beats both prices', () => {
        expect(chooseReroll({ ...base, coin: 10000, cowbell: 1, free: true }).currency).toBe('free');
    });

    test('cowbells win when they are worth less in coins, and the label says so', () => {
        const choice = chooseReroll({ ...base, coin: 20000, cowbell: 2 });
        expect(choice.currency).toBe('cowbell');
        expect(choice.costLabel).toBe('2🔔');
        expect(choice.why).toBe('≈16.0K, cheaper than 20.0K🪙');
    });

    test('a cowbell nobody could price is not taken for a free one', () => {
        const choice = chooseReroll({ ...base, coin: 20000, cowbell: 16, cowbellValue: 0 });
        expect(choice).toMatchObject({ currency: 'coin', cost: 20000, why: 'cowbell price unknown' });
    });

    test('coins win when the cowbells are dearer', () => {
        const choice = chooseReroll({ ...base, coin: 10000, cowbell: 2 });
        expect(choice.currency).toBe('coin');
        expect(choice.why).toContain('cheaper than 2🔔');
    });

    test('one currency over its threshold leaves the other', () => {
        expect(chooseReroll({ ...base, coin: 20000, cowbell: 2, cowbellThreshold: 2 })).toMatchObject({
            currency: 'coin',
            why: 'cowbells blocked',
        });
        expect(chooseReroll({ ...base, coin: 20000, cowbell: 2, coinThreshold: 20000 })).toMatchObject({
            currency: 'cowbell',
            why: 'coins blocked',
        });
    });

    test('both over their thresholds is blocked, whatever they cost', () => {
        const choice = chooseReroll({ ...base, coin: 320000, cowbell: 32 });
        expect(choice.currency).toBe(null);
        expect(choice.why).toBe('both reroll options blocked');
        expect(choice.atCap).toBe(true);
    });

    test('a currency with no price at all is unknown, not over its threshold', () => {
        // The screenshot: 10K spent, so the next coin reroll is 20K against an
        // 80K cap, and the 1🔔 cap blocks every cowbell reroll there will ever
        // be. An unpriced coin option used to read exactly like a blocked one,
        // and the pair of them said "both reroll options blocked" — which is
        // the sentence that discards the task.
        const choice = chooseReroll({ ...base, coin: null, cowbell: 1, coinThreshold: 80000, cowbellThreshold: 1 });
        expect(choice.atCap).toBe(false);
        expect(choice.why).not.toBe('both reroll options blocked');
    });

    test('a currency the open chooser is not offering is paid in the other, and said so', () => {
        const choice = chooseReroll({ ...base, coin: 20000, cowbell: 1, coinOffered: false });
        expect(choice.currency).toBe('cowbell');
        expect(choice.why).toBe('coins not on offer');
    });

    test('an unoffered currency beside a capped one is nobody being at cap', () => {
        const choice = chooseReroll({
            ...base,
            coin: 20000,
            cowbell: 1,
            coinThreshold: 80000,
            cowbellThreshold: 1,
            coinOffered: false,
        });
        expect(choice.currency).toBe(null);
        expect(choice.atCap).toBe(false);
    });

    test('a preference overrides the arithmetic, but not a block', () => {
        expect(chooseReroll({ ...base, coin: 10000, cowbell: 2, preference: 'cowbell' })).toMatchObject({
            currency: 'cowbell',
            why: 'preferred',
        });
        expect(chooseReroll({ ...base, coin: 20000, cowbell: 2, preference: 'coin' })).toMatchObject({
            currency: 'coin',
            why: 'preferred',
        });
        // Asking for cowbells when cowbells are blocked still pays coins
        expect(
            chooseReroll({ ...base, coin: 20000, cowbell: 32, cowbellThreshold: 32, preference: 'cowbell' }).currency
        ).toBe('coin');
    });
});

describe('what the walk decides about one card', () => {
    const choice = { currency: 'cowbell', costLabel: '2🔔', why: 'preferred' };
    const base = { completed: false, isProtected: false, choice, trashAtLimit: true };

    test('a task the player asked to keep is left alone', () => {
        expect(verdictForCard({ ...base, isProtected: true }).action).toBe('skip');
    });

    test('a task waiting to be claimed is never rerolled out from under the reward', () => {
        expect(verdictForCard({ ...base, completed: true }).action).toBe('skip');
    });

    test('a task with an affordable reroll is rerolled, and the reason is the price', () => {
        const verdict = verdictForCard(base);
        expect(verdict.action).toBe('reroll');
        expect(verdict.reason).toBe('2🔔 (preferred)');
    });

    test('a blocked task is discarded, or skipped when that is off', () => {
        const blocked = { currency: null, costLabel: '', why: 'both reroll options blocked', atCap: true };
        expect(verdictForCard({ ...base, choice: blocked }).action).toBe('trash');
        expect(verdictForCard({ ...base, choice: blocked, trashAtLimit: false }).action).toBe('skip');
    });

    test('a task with nothing to press, but nothing proven over the cap, is never discarded', () => {
        // Discarding is for prices the player capped. A reroll the walk merely
        // cannot see a button for is not a price, and a task destroyed over one
        // is a task destroyed on a reading that was never made.
        const unoffered = { currency: null, costLabel: '', why: 'no reroll on offer', atCap: false };
        expect(verdictForCard({ ...base, choice: unoffered }).action).toBe('skip');
        // ...and it is a wait, not a fact about the task: the plan retries it
        // rather than sending the player to close the menu
        expect(verdictForCard({ ...base, choice: unoffered }).retryable).toBe(true);
    });

    test('a skip the walk is sure of is not retried', () => {
        const blocked = { currency: null, costLabel: '', why: 'both reroll options blocked', atCap: true };
        expect(verdictForCard({ ...base, completed: true }).retryable).toBeFalsy();
        expect(verdictForCard({ ...base, isProtected: true }).retryable).toBeFalsy();
        expect(verdictForCard({ ...base, choice: null }).retryable).toBeFalsy();
        expect(verdictForCard({ ...base, choice: blocked, trashAtLimit: false }).retryable).toBeFalsy();
    });

    test('a card whose price cannot be read is left alone rather than guessed at', () => {
        expect(verdictForCard({ ...base, choice: null }).action).toBe('skip');
    });
});

describe('which reroll option gets pressed', () => {
    const option = (kind, available = true) => ({ kind, available, cost: kind === 'coin' ? 10000 : 1 });

    test('free before paid', () => {
        expect(preferredRerollOption([option('coin'), option('free')]).kind).toBe('free');
    });

    test('the currency the plan priced is the button pressed', () => {
        expect(preferredRerollOption([option('coin'), option('cowbell')], 'coin').kind).toBe('coin');
        expect(preferredRerollOption([option('coin'), option('cowbell')], 'cowbell').kind).toBe('cowbell');
    });

    test('with no currency named it falls back to cowbells before coins', () => {
        expect(preferredRerollOption([option('coin'), option('cowbell')]).kind).toBe('cowbell');
    });

    test('a spent free reroll is not pressed', () => {
        expect(preferredRerollOption([option('free', false), option('coin')], 'coin').kind).toBe('coin');
    });

    test('nothing on offer is nothing pressed', () => {
        expect(preferredRerollOption([option('free', false)])).toBe(null);
    });
});

describe('planning a walk down the board', () => {
    test('it opens on the first card that needs something, priced', async () => {
        walk.protectedHrids = new Set([KEEPER]);
        board([
            { name: 'Brewing - Coffee', buttons: AT_REST, quest: quest(KEEPER) },
            { name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) },
        ]);

        await walk.start();

        // First reroll: 10K coins against one cowbell worth ~8K
        expect(chipText()).toContain('Reroll #2 — 1🔔');
        expect(clicks).toEqual([]);
    });

    test('coins are chosen, and named, when the cowbell is the dearer of the two', async () => {
        market.cowbellValue = 30000;
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);

        await walk.start();

        expect(chipText()).toContain('Reroll #1 — 10.0K🪙');
        expect(chipText()).toContain('cheaper than 1🔔');
    });

    test('a board of nothing but protected tasks finishes without a click', async () => {
        walk.protectedHrids = new Set([KEEPER]);
        board([
            { name: 'Brewing - Coffee', buttons: AT_REST, quest: quest(KEEPER) },
            { name: 'Brewing - Coffee', buttons: AT_REST, quest: quest(KEEPER) },
        ]);

        await walk.start();

        expect(chipText()).toBe('↻ Walk again');
        expect(chipTitle()).toContain('✓ Done — 2 kept, 0 rerolled, 0 trashed.');
        expect(clicks).toEqual([]);
    });

    test('a task protected since the page loaded is left alone when the shield is not up', async () => {
        // The walk's copy was read at load (empty); the player protected Brewing afterwards, then the shield
        // was switched off. Only storage knows, and a start asks it.
        stored.values.taskProtectedHrids_7 = [KEEPER];
        board([{ name: 'Brewing - Coffee', buttons: AT_REST, quest: quest(KEEPER) }]);

        await walk.start();

        expect(chipText()).toBe('↻ Walk again');
        expect(chipTitle()).toContain('1 kept, 0 rerolled, 0 trashed');
        expect(clicks).toEqual([]);
    });

    test('a task protected while the shield was up stays protected after the shield goes down mid-walk', async () => {
        const instance = taskRerollProtection.protection;
        instance.isInitialized = true;
        instance.protectedHrids = new Set([KEEPER]);
        board([
            { name: 'Brewing - Coffee', buttons: AT_REST, quest: quest(KEEPER) },
            { name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) },
        ]);

        await walk.start();
        expect(walk._liveProtectedHrids().has(KEEPER)).toBe(true);

        // The shield is switched off; its set is gone with it, the walk's copy followed it
        instance.isInitialized = false;
        instance.protectedHrids = new Set();
        expect(walk._liveProtectedHrids().has(KEEPER)).toBe(true);
    });

    test('a start with nothing stored keeps the protected copy it has', async () => {
        walk.protectedHrids = new Set([KEEPER]);
        board([{ name: 'Brewing - Coffee', buttons: AT_REST, quest: quest(KEEPER) }]);

        await walk.start();

        expect(walk.protectedHrids.has(KEEPER)).toBe(true);
        expect(clicks).toEqual([]);
    });

    test('a task taken off the stored list is rerolled again', async () => {
        walk.protectedHrids = new Set([KEEPER]);
        stored.values.taskProtectedHrids_7 = [];
        board([{ name: 'Brewing - Coffee', buttons: AT_REST, quest: quest(KEEPER) }]);

        await walk.start();

        expect(chipText()).toContain('Reroll #1');
    });

    test('a threshold edited in the shield popup is in force for the very first plan', async () => {
        // The walk reads the thresholds at start-up and again when a walk
        // starts, to catch an edit made in the shield popup since. Planning
        // before that read has come back plans against the old numbers, and the
        // first card — the one the player is looking at while they change the
        // setting — is exactly the one that gets it wrong.
        stored.values.taskCapCoinThreshold_7 = 40000;
        stored.values.taskCapCowbellThreshold_7 = 4;
        walk.coinThreshold = 320000;
        walk.cowbellThreshold = 32;
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING, 2, 2) }]);

        await walk.start();

        expect(chipText()).toBe('▶ Trash #1 (both reroll options blocked)');
    });

    test('stopping while the thresholds are still being read leaves the walk stopped', async () => {
        // `start()` became async when the threshold read was awaited, which put
        // an await between the click that starts a walk and the plan that walk
        // draws. Stop pressed inside that window used to be undone: the resumed
        // start went on to `_replan()`, which set `ready` and drew the widget
        // again, so the walk the player had just cancelled was sitting there
        // armed and the next press of it clicked a game button.
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);

        const starting = walk.start();
        walk.stop();
        await starting;

        expect(walk.state).toBe('idle');
        expect(walk.step).toBe(null);
        expect(document.querySelector('.mwi-task-reroll-walk-advance')).toBe(null);
    });

    test('with cap protection switched off the walk stops obeying its numbers', async () => {
        // The two thresholds belong to the shield popup's cap-protection block,
        // and that block has an on/off switch of its own. A walk that reads the
        // numbers but not the switch keeps refusing rerolls the popup itself
        // would wave through the moment the feature is turned off.
        stored.values.taskCapProtection_7 = false;
        stored.values.taskCapCoinThreshold_7 = 40000;
        stored.values.taskCapCowbellThreshold_7 = 4;
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING, 2, 2) }]);

        await walk.start();

        expect(chipText()).toContain('Reroll #1');
        expect(chipText()).not.toContain('blocked');
    });

    test('a task both of whose rerolls are blocked is offered for discard', async () => {
        stored.values.taskCapCoinThreshold_7 = 40000;
        stored.values.taskCapCowbellThreshold_7 = 4;
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING, 2, 2) }]);

        await walk.start();

        expect(chipText()).toBe('▶ Trash #1 (both reroll options blocked)');
    });

    test('with discard-at-limit off a blocked task is passed over instead', async () => {
        settings.values.tasks_rerollWalkTrashAtLimit = false;
        stored.values.taskCapCoinThreshold_7 = 40000;
        stored.values.taskCapCowbellThreshold_7 = 4;
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING, 2, 2) }]);

        await walk.start();

        expect(chipTitle()).toContain('1 kept');
    });

    test('a task blocked in one currency still rerolls with the other', async () => {
        stored.values.taskCapCowbellThreshold_7 = 1;
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);

        await walk.start();

        expect(chipText()).toContain('Reroll #1 — 10.0K🪙 (cowbells blocked)');
    });

    test('a chooser refusing one currency pays the other rather than giving up on the card', async () => {
        // While the chooser is open its own buttons are the only prices that can
        // actually be paid. Falling back to the game's price ladder for a
        // currency the chooser is *refusing* — the player cannot afford it, so
        // the game greys the button out — prices a button that does not exist to
        // press: the plan names coins, `preferredRerollOption` finds no pressable
        // coin option, and the walk waits it out and then stops on a board it
        // could have kept walking with cowbells.
        market.cowbellValue = 30000; // so coins would win on price alone
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '10,000', '2'], quest: quest(MILKING) }]);
        [...list.querySelectorAll('button')].find((b) => b.textContent === '10,000').disabled = true;

        await walk.start();
        vi.advanceTimersByTime(5000);

        expect(chipText()).toContain('Reroll #1 — 2🔔');
        expect(clicks).toEqual([]);
    });

    test('a card whose own chooser priced it over the cap is never reopened', async () => {
        // The ladder is a prediction and the chooser is the truth. When the
        // ladder says affordable but the open chooser quoted a price over the
        // cap, the walk closes the menu — and must then remember what it read,
        // or the next plan trusts the ladder again and reopens the same menu:
        // close, reopen, close, forever.
        settings.values.tasks_rerollWalkTrashAtLimit = false;
        stored.values.taskCapCoinThreshold_7 = 20000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        taskRerollProtection.protection.isInitialized = true;
        taskRerollProtection.protection.coinThreshold = 20000;
        taskRerollProtection.protection.cowbellThreshold = 1;
        // The ladder predicts 10K for a never-rerolled task; the chooser knows better
        const list = board([
            { name: 'Milking - Cow', buttons: ['Back', 'Pay 40,000'], quest: quest(MILKING) },
            { name: 'Cooking - Stew', buttons: AT_REST, quest: quest('/actions/cooking/stew') },
        ]);

        await walk.start();
        expect(chipText()).toContain('Close the menu on #1');

        walk.advance();
        setButtons(list, 1, AT_REST);
        vi.advanceTimersByTime(500);

        // The remembered quote keeps #1 shut; the walk is on to the next card
        expect(chipText()).toContain('#2');
        expect(chipText()).not.toContain('#1');
    });

    test("one card's over-cap chooser cannot condemn another card carrying the same task", async () => {
        // Two cards holding the same task with the same goal are one signature,
        // and a memory keyed on the signature let the first card's over-cap
        // chooser prices stand in for the second card's untouched 10K reroll —
        // the walk offered to trash tasks it had never priced. The memory keys
        // on the quest id now, which each slot owns alone.
        settings.values.tasks_rerollWalkTrashAtLimit = false;
        taskRerollProtection.protection.isInitialized = true;
        taskRerollProtection.protection.coinThreshold = 20000;
        taskRerollProtection.protection.cowbellThreshold = 1;
        const list = board([
            { name: 'Defeat - Stabby', buttons: ['Back', 'Pay 40,000'], quest: quest(MILKING, 2, 0) },
            { name: 'Defeat - Stabby', buttons: AT_REST, quest: quest(MILKING) },
        ]);

        await walk.start();
        expect(chipText()).toContain('Close the menu on #1');

        walk.advance();
        setButtons(list, 1, AT_REST);
        vi.advanceTimersByTime(500);

        // #1 stays shut on its own remembered prices; #2 is judged on its own
        // untouched ladder, not its twin's chooser
        expect(chipText()).toContain('Reroll #2 — 10.0K🪙');
    });

    test('a card the chooser priced in one currency only is waited out, not trashed or retired', async () => {
        // The reported walk, exactly: 10.0K spent on card #1, so the next coin
        // reroll is 20K under an 80K cap, and the 1🔔 cap blocks every cowbell
        // reroll. The chooser was showing its coin option unpressable — which is
        // what it looks like for the moment after a payment — and the walk read
        // "no coin price" as "coins are over the cap", called the pair of them
        // blocked, remembered that quote, and offered to discard a task it could
        // have rerolled for 20K. Not trashing it was half the fix: the other
        // half is that a refusal this brief is not a card to retire either, and
        // "close the reroll list" is what the player was asked for instead.
        stored.values.taskCapCoinThreshold_7 = 80000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '20,000', '1'], quest: quest(MILKING, 1, 0) }]);
        const coinButton = [...list.querySelectorAll('button')].find((b) => b.textContent === '20,000');
        coinButton.disabled = true;

        await walk.start();
        expect(chipText()).not.toContain('Trash');
        expect(chipText()).not.toContain('Close the menu');

        // The game answers, the button comes back, and the walk pays the price
        // it could see all along
        coinButton.disabled = false;
        vi.advanceTimersByTime(500);

        expect(chipText()).toContain('Reroll #1 — 20.0K🪙');
        expect(chipText()).not.toContain('Trash');
        expect(clicks).toEqual([]);
    });

    test('a chooser that stays refused is given up on eventually, with its reason', async () => {
        // The wait above cannot become a wedge: a chooser that never comes back
        // is tidied away the way it always was, and the card is kept.
        stored.values.taskCapCoinThreshold_7 = 80000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '20,000', '1'], quest: quest(MILKING, 1, 0) }]);
        [...list.querySelectorAll('button')].find((b) => b.textContent === '20,000').disabled = true;

        await walk.start();
        vi.advanceTimersByTime(5000);

        expect(chipText()).toContain('Close the menu on #1 (no reroll on offer)');
    });

    test("a card given up on does not spend the next card's wait budget", async () => {
        // The retry budget used to be spent only on the card the walk was
        // parked on — an exhausted one stopped the walk there. The skip-path
        // retry made it travel: card #1's chooser never comes back, the walk
        // gives up on it and moves on with nothing left, and card #2's
        // momentary refusal — the very thing the retry exists to wait out —
        // was retired on sight instead.
        stored.values.taskCapCoinThreshold_7 = 80000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        const list = board([
            { name: 'Milking - Cow', buttons: ['Back', '20,000', '1'], quest: quest(MILKING, 1, 0) },
            {
                name: 'Cooking - Stew',
                buttons: ['Back', '20,000', '1'],
                quest: quest('/actions/cooking/stew', 1, 0),
            },
        ]);
        const refused = [...list.querySelectorAll('button')].filter((button) => button.textContent === '20,000');
        refused[0].disabled = true;
        refused[1].disabled = true;

        await walk.start();
        vi.advanceTimersByTime(5000);
        expect(chipText()).toContain('Close the menu on #1 (no reroll on offer)');

        // The Back press lands, #1's chooser closes over a task that has since
        // completed, and the walk keeps it and moves to #2 — whose chooser is
        // refusing for the moment, exactly as #1's was on the first plan
        walk.advance();
        setButtons(list, 1, ['Go', 'Claim']);
        vi.advanceTimersByTime(500);

        expect(chipText()).not.toContain('Close the menu on #2');

        // and #2's button coming back is paid, not retired
        refused[1].disabled = false;
        vi.advanceTimersByTime(500);
        expect(chipText()).toContain('Reroll #2 — 20.0K🪙');
    });

    test('a card that has already paid one 10K reroll rerolls again under an 80K cap', async () => {
        stored.values.taskCapCoinThreshold_7 = 80000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING, 1, 0) }]);

        await walk.start();

        expect(chipText()).toContain('Reroll #1 — 20.0K🪙 (cowbells blocked)');
    });

    test('an empty board says so rather than offering a press', async () => {
        board([]);

        await walk.start();

        expect(chipText()).toContain('No tasks on the board');
    });
});

describe('the unread notice is read first', () => {
    test('unread tasks are read before anything is rerolled, one press each', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const notice = unreadNotice(list);

        await walk.start();
        expect(chipText()).toBe('▶ Read unread tasks');
        expect(clicks).toEqual([]);

        walk.advance();
        expect(clicks).toEqual(['Notice:Read']);

        // The game reveals the tasks and the notice goes away; the walk resumes
        notice.remove();
        vi.advanceTimersByTime(3000);
        expect(chipText()).toContain('Reroll #1');

        // A notice reappearing mid-walk is not pressed again — indexes must stay put
        unreadNotice(list);
        walk.advance();
        expect(clicks).toEqual(['Notice:Read', 'Milking - Cow:Reroll']);
    });

    test('a board that is nothing but the notice still starts, reads, and finishes', async () => {
        const list = board([]);
        const notice = unreadNotice(list);

        await walk.start();
        expect(chipText()).toBe('▶ Read unread tasks');

        walk.advance();
        expect(clicks).toEqual(['Notice:Read']);
        notice.remove();
        vi.advanceTimersByTime(3000);
        pressClosingSort();
        expect(chipTitle()).toContain('✓ Done');
    });

    test('reading respects the auto-sort setting: sort runs after the press, before the next plan', async () => {
        settings.values.taskSorter_autoSort = true;
        sorter.sortTasks.mockClear();
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const notice = unreadNotice(list);

        await walk.start();
        walk.advance();
        expect(sorter.sortTasks).not.toHaveBeenCalled(); // not before the board settles

        notice.remove();
        vi.advanceTimersByTime(3000);
        expect(sorter.sortTasks).toHaveBeenCalledTimes(1);
        expect(chipText()).toContain('Reroll #1');
    });

    test('with both sort settings off, reading never sorts', async () => {
        settings.values.taskSorter_autoSort = false;
        settings.values.taskSorter_sortAfterRead = false;
        sorter.sortTasks.mockClear();
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const notice = unreadNotice(list);

        await walk.start();
        walk.advance();
        notice.remove();
        vi.advanceTimersByTime(3000);

        expect(sorter.sortTasks).not.toHaveBeenCalled();
    });

    test('sort-after-read is honoured, being the setting written for exactly this moment', async () => {
        // The walk's Read press goes through the React handler, so the sorter's
        // own document-level Read delegate never sees a click and never fires.
        // The walk's compensating sort is the only thing left — and it was
        // asking taskSorter_autoSort, which is the *panel opening* setting.
        // A player with "Sort tasks after reading new ones" on and auto-sort off
        // got no sort at all.
        settings.values.taskSorter_autoSort = false;
        settings.values.taskSorter_sortAfterRead = true;
        sorter.sortTasks.mockClear();
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const notice = unreadNotice(list);

        await walk.start();
        walk.advance();
        notice.remove();
        vi.advanceTimersByTime(3000);

        expect(sorter.sortTasks).toHaveBeenCalledTimes(1);
    });

    test('the post-read sort is forced, so a chooser left open elsewhere cannot swallow it', async () => {
        // An unforced sortTasks() returns without touching the board whenever
        // any card is mid-flow (task-sorter.js `boardHasConfirmingCard`), and a
        // reroll chooser left open is the walk's ordinary resting state: the
        // game keeps the chooser open after a reroll, and the walk only presses
        // Back on cards it is skipping. So the sort the walk asked for after
        // reading was silently dropped on exactly the boards the walk produces.
        settings.values.taskSorter_autoSort = true;
        sorter.sortTasks.mockClear();
        const list = board([
            { name: 'Milking - Cow', buttons: CHOOSER, quest: quest(MILKING) },
            { name: 'Cooking - Stew', buttons: AT_REST, quest: quest('/actions/cooking/stew') },
        ]);
        const notice = unreadNotice(list);

        await walk.start();
        walk.advance();
        notice.remove();
        vi.advanceTimersByTime(3000);

        expect(sorter.sortTasks).toHaveBeenCalledWith(true);
    });

    test('a notice a press did not clear is offered again, a bounded few times', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const list = document.querySelector('[class*="TasksPanel_taskList"]');
        unreadNotice(list);

        await walk.start();

        // The notice stays: the click did not reach the game. Three presses, then on.
        for (let press = 1; press <= 3; press++) {
            expect(chipText()).toBe('▶ Read unread tasks');
            walk.advance();
            vi.advanceTimersByTime(3000);
        }
        expect(clicks).toEqual(['Notice:Read', 'Notice:Read', 'Notice:Read']);
        expect(chipText()).toContain('Reroll #1');
    });

    test('a notice already read elsewhere is walked past without a click', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const notice = unreadNotice(list);

        await walk.start();
        expect(chipText()).toBe('▶ Read unread tasks');

        // Someone pressed the game's own Read before the walk's press
        notice.remove();
        walk.advance();
        expect(clicks).toEqual([]);
        expect(chipText()).toContain('Reroll #1');
    });
});

describe('one press, one game click', () => {
    test('opening the chooser is its own press, and paying is the next', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        expect(chipText()).toContain('open the menu');

        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:Reroll']);

        // The game opens the chooser; the walk re-reads and offers the payment
        setButtons(list, 1, CHOOSER);
        vi.advanceTimersByTime(200);
        expect(chipText()).toBe('▶ Reroll #1 — free');

        // Nothing pressed itself while that was worked out, however long is left
        vi.advanceTimersByTime(10000);
        expect(clicks).toEqual(['Milking - Cow:Reroll']);

        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:Reroll', 'Milking - Cow:MooPass Free Reroll (2)']);
        expect(walk.state).toBe('waiting');
    });

    test('a reroll the game has not answered is never offered for payment a second time', async () => {
        // The board looking exactly as it did before the payment is the one
        // thing that proves the reroll has NOT landed yet: a reroll changes the
        // task. Offering the same card's Pay button again on that evidence
        // charges a second reroll while quoting the first one's price — and the
        // price the player is actually charged is the doubled one, which here is
        // over the threshold they set.
        //
        // This is reachable well inside the server settle window, because any
        // `quests_updated` at all (a combat kill ticking a task's progress will
        // do) cuts the wait to UI_SETTLE_MS.
        stored.values.taskCapCoinThreshold_7 = 20000; // the 10K reroll is allowed; the 20K it becomes is not
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: quest(MILKING) }]);

        await walk.start();
        expect(chipText()).toContain('Reroll #1 — 10.0K🪙');

        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:10,000']);

        // The game has not answered: same task, same chooser, same reroll count.
        // The walk waits it out — never pressing Pay again on its own — and,
        // once it has waited too long for the press to have counted, hands the
        // card to the player: their real press always counts. A press that
        // moved nothing cost nothing, and stopping the walk helped nobody.
        vi.advanceTimersByTime(10000);

        expect(clicks).toEqual(['Milking - Cow:10,000']);
        expect(chipText()).not.toContain('walk stopped');
        expect(chipText()).toContain("Press #1's highlighted 10.0K🪙");
        expect(walk.tally.goldSpent).toBe(0);

        // The chip clicks nothing on the manual fallback; the player's press
        // does the paying
        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:10,000']);
        userPress(list, 1, '10,000');
        expect(clicks).toEqual(['Milking - Cow:10,000', 'Milking - Cow:10,000']);
        expect(walk.state).toBe('waiting');
    });

    test('a card React remounted mid-payment neither bills the press nor offers Pay again', async () => {
        // A remount redraws the same quest slot into a fresh node with the
        // server having said nothing. Tracking the payment by node identity
        // read the old node's absence as the answer: the press was billed as a
        // reroll that never landed, and the Pay button was offered again at its
        // stale pre-payment price.
        const q = quest(MILKING);
        board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: q }]);

        await walk.start();
        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:10,000']);

        // Same task, same quest, same prices — brand-new nodes
        board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: q }]);
        vi.advanceTimersByTime(10000);

        expect(walk.tally.goldSpent).toBe(0);
        expect(walk.tally.rerolled).toBe(0);
        // The unanswered press goes to the player; it is never re-pressed
        expect(clicks).toEqual([]);
        expect(chipText()).toContain("Press #1's highlighted 10.0K🪙");
    });

    test('once the reroll does land the walk carries on from the task that arrived', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: quest(MILKING) }]);

        await walk.start();
        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:10,000']);

        // The reroll lands: a new task, and the game has taken its coin
        list.children[0].querySelector('[class*="RandomTask_name"]').textContent = 'Cooking - Stew';
        setButtons(list, 1, ['Back', '20,000']);
        const questFiber = document.getElementById('root')._reactRootContainer.current.child;
        rerollLands(questFiber, '/actions/cooking/stew', 1, 0);
        vi.advanceTimersByTime(3000);

        expect(chipText()).toContain('Reroll #1 — 20.0K🪙');
        expect(walk.state).toBe('ready');
        // And only now, with the answer on the board, is the payment billed
        expect(walk.tally.goldSpent).toBe(10000);
        expect(walk.tally.rerolled).toBe(1);
    });

    test('trashing takes two presses too, and the second is the confirm', async () => {
        stored.values.taskCapCoinThreshold_7 = 10000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();

        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:trash']);

        setButtons(list, 1, ['Confirm Discard']);
        vi.advanceTimersByTime(200);
        expect(chipText()).toBe('▶ Confirm discard #1');

        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:trash', 'Milking - Cow:Confirm Discard']);
        // Counted only once the card actually goes — a confirm the game
        // refuses removes nothing
        expect(walk.tally.trashed).toBe(0);
        list.replaceChildren();
        vi.advanceTimersByTime(3000);
        expect(walk.tally.trashed).toBe(1);
    });

    test('a discard confirm the game never answered goes to the player, counted once', async () => {
        // The pay press has this fallback already; the confirm did not, so a
        // build refusing the walk's synthetic confirm looped forever — one
        // phantom discard added to the tally per press.
        stored.values.taskCapCoinThreshold_7 = 10000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        const list = board([{ name: 'Milking - Cow', buttons: ['Confirm Discard'], quest: quest(MILKING) }]);
        await walk.start();
        expect(chipText()).toContain('Confirm discard #1');

        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:Confirm Discard']);

        // The card never moves: the press was refused. Nothing was trashed,
        // and the card's next confirm is asked of the player.
        vi.advanceTimersByTime(10000);
        expect(walk.tally.trashed).toBe(0);
        expect(clicks).toEqual(['Milking - Cow:Confirm Discard']);
        expect(chipText()).toContain('Press Confirm on #1 to discard');

        userPress(list, 1, 'Confirm Discard');
        list.replaceChildren();
        vi.advanceTimersByTime(3000);
        expect(walk.tally.trashed).toBe(1);
    });

    test('a chooser left open on a card being passed over is closed, one press', async () => {
        walk.protectedHrids = new Set([KEEPER]);
        board([{ name: 'Brewing - Coffee', buttons: CHOOSER, quest: quest(KEEPER) }]);

        await walk.start();
        expect(chipText()).toBe('▶ Close the menu on #1 (protected)');

        walk.advance();
        expect(clicks).toEqual(['Brewing - Coffee:Back']);
    });

    test('a press with nothing on offer does nothing', () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);

        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
    });

    test('the walk re-evaluates the task the reroll actually landed on', async () => {
        // The point of doing this one press at a time: what arrives may be
        // something the player is keeping, and the walk has to notice
        walk.protectedHrids = new Set([KEEPER]);
        const list = board([{ name: 'Milking - Cow', buttons: CHOOSER, quest: quest(MILKING) }]);
        await walk.start();
        walk.advance();
        expect(clicks).toHaveLength(1);
        expect(list).toBeTruthy();

        // The reroll lands on a protected task, chooser still open
        list.children[0].querySelector('[class*="RandomTask_name"]').textContent = 'Brewing - Coffee';
        const questFiber = document.getElementById('root')._reactRootContainer.current.child;
        rerollLands(questFiber, KEEPER, 0, 0);
        vi.advanceTimersByTime(3000);

        expect(chipText()).toBe('▶ Close the menu on #1 (protected)');
    });
});

describe("a task's MooPass free reroll", () => {
    // Nothing may be paid for: only free rerolls are wanted, which is what the lowest caps mean
    const atCap = async (used) => {
        stored.values.taskCapCoinThreshold_7 = 10000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        const q = { ...quest(MILKING), mooPassRerollCount: used };
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: q }]);
        await walk.start();
        return { list, q };
    };

    test('is used before the task is discarded at the cap', async () => {
        mooPass.buffs = [{}];
        const { list, q } = await atCap(0);
        expect(chipText()).toBe('▶ Reroll #1 — free, open the menu');
        walk.advance();
        setButtons(list, 1, ['Back', 'MooPass Free Reroll']);
        vi.advanceTimersByTime(200);
        expect(chipText()).toBe('▶ Reroll #1 — free');
        walk.advance();
        q.mooPassRerollCount = 1;
        setButtons(list, 1, ['Back', '1', '10,000']);
        vi.advanceTimersByTime(3000);
        expect(chipText()).toContain('Close the menu on #1');
        walk.advance();
        setButtons(list, 1, AT_REST);
        vi.advanceTimersByTime(200);
        expect(chipText()).toContain('Trash #1');
        expect(walk.tally).toMatchObject({ rerolled: 1, goldSpent: 0, cowbellsSpent: 0 });
    });

    test('is not promised once spent, or without a pass', async () => {
        mooPass.buffs = [{}];
        await atCap(1);
        expect(chipText()).toContain('Trash #1');
        walk.stop();
        walk.hidden = false;
        mooPass.buffs = [];
        await atCap(0);
        expect(chipText()).toContain('Trash #1');
    });

    test('a chooser that shows none is believed, so the menu is not opened again', async () => {
        mooPass.buffs = [{}];
        const { list } = await atCap(0);
        walk.advance();
        setButtons(list, 1, ['Back', '1', '10,000']);
        // Out of both currencies as well: nothing in the menu can be pressed
        for (const button of list.querySelectorAll('button')) button.disabled = button.textContent !== 'Back';
        vi.advanceTimersByTime(3000);
        expect(chipText()).toContain('Close the menu on #1');
        walk.advance();
        setButtons(list, 1, AT_REST);
        vi.advanceTimersByTime(200);
        expect(chipText()).toContain('Trash #1');
    });
});

describe('a discarded slot is done with, not walked again', () => {
    /**
     * The game's answer to a discard: the slot keeps its place and a brand new
     * task drops into it, reroll counts back to zero.
     * @param {HTMLElement} list - The task list
     * @param {number} slot - 1-based card position
     * @param {string} name - The arriving task's name
     */
    function refill(list, slot, name) {
        list.children[slot - 1].querySelector('[class*="RandomTask_name"]').textContent = name;
        let questFiber = document.getElementById('root')._reactRootContainer.current.child;
        for (let i = 0; i < slot - 1; i++) questFiber = questFiber.sibling;
        questFiber.memoizedProps.characterQuest = quest(MILKING);
        setButtons(list, slot, AT_REST);
    }

    test('the task that drops into the discarded slot is not walked as if it were the card', async () => {
        // The treadmill: with the index left on the discarded slot, the walk
        // planned the replacement's fresh 10K/1 ladder, rerolled it to the cap,
        // discarded it, and went round again — for as long as the player kept
        // pressing, never reaching card #2.
        stored.values.taskCapCoinThreshold_7 = 10000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        const list = board([
            { name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) },
            { name: 'Cooking - Stew', buttons: AT_REST, quest: quest('/actions/cooking/stew') },
        ]);
        await walk.start();

        walk.advance();
        setButtons(list, 1, ['Confirm Discard']);
        vi.advanceTimersByTime(200);
        walk.advance();

        refill(list, 1, 'Tanning - Hide');
        vi.advanceTimersByTime(3000);

        expect(walk.tally.trashed).toBe(1);
        expect(chipText()).toContain('#2');
        expect(chipText()).not.toContain('#1');
    });

    test('the running spend stops at the task that was discarded', async () => {
        // The chip's total against the card's own "Reroll spend" line: with the
        // slot walked again the two could not agree, because the chip was
        // carrying tasks that had been discarded out of that slot.
        stored.values.taskCapCoinThreshold_7 = 20000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: quest(MILKING) }]);
        await walk.start();

        walk.advance();
        // The reroll lands: the chooser stays open, quoting the doubled price
        list.children[0].querySelector('[class*="RandomTask_name"]').textContent = 'Brewing - Coffee';
        rerollLands(document.getElementById('root')._reactRootContainer.current.child, MILKING, 1, 0);
        setButtons(list, 1, ['Back', '20,000']);
        vi.advanceTimersByTime(3000);
        expect(walk.tally.goldSpent).toBe(10000);

        // 20.0K is the cap now, so the task is closed up, trashed and confirmed
        walk.advance();
        setButtons(list, 1, AT_REST);
        vi.advanceTimersByTime(200);
        walk.advance();
        setButtons(list, 1, ['Confirm Discard']);
        vi.advanceTimersByTime(200);
        walk.advance();

        refill(list, 1, 'Tanning - Hide');
        vi.advanceTimersByTime(3000);

        expect(clicks.filter((click) => click.endsWith(':10,000'))).toHaveLength(1);
        expect(walk.tally.goldSpent).toBe(10000);
        pressClosingSort();
        expect(chipText()).toBe('↻ Walk again');
        expect(chipTitle()).toContain('✓ Done — 0 kept, 1 rerolled, 1 trashed · spent 10.0K🪙.');
    });

    test('a board that got shorter instead still judges the card that moved up', async () => {
        // The other answer to a discard: the card is removed and everything
        // below it moves up a place, so the index is already on the next card
        stored.values.taskCapCoinThreshold_7 = 10000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        const list = board([
            { name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) },
            { name: 'Cooking - Stew', buttons: AT_REST, quest: quest('/actions/cooking/stew') },
        ]);
        await walk.start();

        walk.advance();
        setButtons(list, 1, ['Confirm Discard']);
        vi.advanceTimersByTime(200);
        walk.advance();

        list.children[0].remove();
        vi.advanceTimersByTime(3000);

        expect(walk.tally.trashed).toBe(1);
        expect(chipText()).toContain('Trash #1');
        walk.advance();
        expect(clicks).toContain('Cooking - Stew:trash');
    });
});

describe('the walk replans rather than clicking the wrong thing', () => {
    test('a reused payment button with a changed quote is repriced before a click', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', 'Pay 10,000'], quest: quest(MILKING) }]);
        await walk.start();
        expect(walk.step.cost).toBe(10000);

        // React may update the existing node instead of replacing it. The
        // task name and goal can stay the same after another reroll too.
        const payment = list.querySelectorAll('button')[1];
        payment.textContent = 'Pay 20,000';

        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
        expect(walk.step.cost).toBe(20000);
        expect(chipText()).toContain('20.0K');
    });

    test('a reused free button becoming paid does not spend under the free label', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: CHOOSER, quest: quest(MILKING) }]);
        await walk.start();
        expect(walk.step.currency).toBe('free');

        list.querySelectorAll('button')[1].textContent = 'Pay 10,000';

        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
        expect(walk.step.currency).toBe('coin');
        expect(walk.step.cost).toBe(10000);
    });

    test('a lowered protection limit is checked even before the widget observes its change', async () => {
        taskRerollProtection.protection.isInitialized = true;
        board([{ name: 'Milking - Cow', buttons: ['Back', 'Pay 10,000'], quest: quest(MILKING) }]);
        await walk.start();
        expect(walk.step.kind).toBe('pay');

        taskRerollProtection.protection.coinThreshold = 10000;
        taskRerollProtection.protection.cowbellThreshold = 1;

        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
        expect(walk.step.kind).toBe('back');
    });

    test('a currency switched in the settings panel before the press is replanned, not paid in the old one', async () => {
        // The widget's own Pay-with select replans on change; the same setting edited from the
        // settings panel only reaches the walk at the press, which spent the currency the old plan named
        settings.values.tasks_rerollWalkCurrency = 'coin';
        board([{ name: 'Milking - Cow', buttons: ['Back', '10,000', '1'], quest: quest(MILKING) }]);
        await walk.start();
        expect(walk.step.kind).toBe('pay');
        expect(walk.step.currency).toBe('coin');

        settings.values.tasks_rerollWalkCurrency = 'cowbell';

        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
        expect(walk.step.currency).toBe('cowbell');
    });

    test('raising the protection limits cancels an already planned discard confirmation', async () => {
        taskRerollProtection.protection.isInitialized = true;
        taskRerollProtection.protection.coinThreshold = 10000;
        taskRerollProtection.protection.cowbellThreshold = 1;
        board([{ name: 'Milking - Cow', buttons: ['Back', 'Confirm Discard'], quest: quest(MILKING) }]);
        await walk.start();
        expect(walk.step.kind).toBe('confirmDiscard');

        taskRerollProtection.protection.coinThreshold = 320000;
        taskRerollProtection.protection.cowbellThreshold = 32;

        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
        expect(walk.step?.kind).not.toBe('confirmDiscard');
        // Nothing on this card can be pressed for a reroll now: its open menu is closed, by a press
        vi.advanceTimersByTime(1000);
        expect(walk.step.kind).toBe('back');
    });

    test('a card that is no longer in its slot is planned again, not clicked', async () => {
        const list = board([
            { name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) },
            { name: 'Cooking - Stew', buttons: AT_REST, quest: quest('/actions/cooking/stew') },
        ]);
        await walk.start();

        // The board is re-ordered under the plan — the sorter, a completed task
        list.prepend(list.children[1]);

        // The press clicks nothing; the walk reads the board again and carries
        // on from what is actually there. Combat ticks redraw the board many
        // times a minute, and stopping for each of those made every walk a
        // string of restarts.
        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
        expect(walk.state).toBe('ready');
        expect(chipText()).not.toContain('walk stopped');
    });

    test('a task that changed under the plan is planned again, not clicked', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();

        list.children[0].querySelector('[class*="RandomTask_name"]').textContent = 'Cooking - Stew';

        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
        expect(walk.state).toBe('ready');
        expect(chipText()).toContain('Reroll #1');
    });

    test('a button that has gone means no click, and another look', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();

        list.children[0].querySelector('[class*="RandomTask_action"]').replaceChildren();

        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
    });

    test('the close button leaves the board exactly as it is', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();

        document.querySelector('.mwi-task-reroll-walk-stop').click();

        expect(document.getElementById('mwi-task-reroll-walk-chip')).toBe(null);
        expect(clicks).toEqual([]);
    });
});

describe('a walk that changed the board ends with a sort', () => {
    const FISHING = '/actions/fishing/shrimp';
    const CLAIM = ['Claim Reward'];
    const removeCard = (list, slot) => list.children[slot - 1].remove();

    /** Claim the one finished card on a board whose other card is kept */
    async function claimWalk() {
        walk.protectedHrids = new Set([MILKING]);
        const list = board([
            { name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) },
            { name: 'Fishing - Shrimp', buttons: CLAIM, quest: quest(FISHING) },
        ]);
        await walk.start();
        walk.advance();
        removeCard(list, 2);
        vi.advanceTimersByTime(3000);
        return list;
    }

    test('the last step sorts the board with one press, clicks no game button, then the walk is done', async () => {
        await claimWalk();
        sorter.sortTasks.mockClear();
        const before = clicks.length;

        expect(chipText()).toBe('▶ Sort the board to finish');
        expect(sorter.sortTasks).not.toHaveBeenCalled();
        walk.advance();

        expect(sorter.sortTasks).toHaveBeenCalledTimes(1);
        expect(sorter.sortTasks).toHaveBeenCalledWith(true);
        expect(clicks).toHaveLength(before);
        expect(chipText()).toBe('↻ Walk again');
        // Nothing more happens on its own
        vi.advanceTimersByTime(30000);
        expect(sorter.sortTasks).toHaveBeenCalledTimes(1);
    });

    test('a walk that kept every card has nothing to tidy and is done without the step', async () => {
        walk.protectedHrids = new Set([MILKING]);
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        sorter.sortTasks.mockClear();
        await walk.start();
        expect(chipText()).toBe('↻ Walk again');
        expect(sorter.sortTasks).not.toHaveBeenCalled();
    });

    test('the next walk that changes the board offers the sort again', async () => {
        await claimWalk();
        walk.advance();
        expect(chipText()).toBe('↻ Walk again');

        await claimWalk();
        expect(chipText()).toBe('▶ Sort the board to finish');
    });

    describe('only when the sort would move a card', () => {
        const pressChip = () => document.querySelector('.mwi-task-reroll-walk-advance').click();

        beforeEach(() => {
            sorter.wouldSortChange.mockReset();
            sorter.wouldSortChange.mockImplementation(() => true);
        });

        test('a board already in sorted order skips the step and ends on Walk again', async () => {
            sorter.wouldSortChange.mockImplementation(() => false);
            await claimWalk();
            expect(chipText()).toBe('↻ Walk again');
            expect(chipText()).not.toContain('Sort the board');
            expect(sorter.sortTasks).not.toHaveBeenCalled();
            // The walk ended without counting a sort
            expect(walk.endSorted).toBe(false);
        });

        test('a board out of order offers the step and pressing the chip sorts it', async () => {
            await claimWalk();
            sorter.sortTasks.mockClear();
            expect(chipText()).toBe('▶ Sort the board to finish');
            pressChip();
            expect(sorter.sortTasks).toHaveBeenCalledWith(true);
            expect(chipText()).toBe('↻ Walk again');
        });

        test('a board that becomes sorted while the step shows ends the walk without a sort', async () => {
            await claimWalk();
            expect(chipText()).toBe('▶ Sort the board to finish');
            sorter.sortTasks.mockClear();
            sorter.wouldSortChange.mockImplementation(() => false);
            walk._syncWidget();
            expect(chipText()).toBe('↻ Walk again');
            expect(sorter.sortTasks).not.toHaveBeenCalled();
        });

        test('a board that becomes sorted between the label and the press only finishes the walk', async () => {
            await claimWalk();
            sorter.sortTasks.mockClear();
            sorter.wouldSortChange.mockImplementation(() => false);
            pressChip();
            expect(sorter.sortTasks).not.toHaveBeenCalled();
            expect(chipText()).toBe('↻ Walk again');
        });

        test('a board that was sorted when the walk ended and later is not offers the sort on the next walk', async () => {
            sorter.wouldSortChange.mockImplementation(() => false);
            await claimWalk();
            expect(chipText()).toBe('↻ Walk again');
            sorter.wouldSortChange.mockImplementation(() => true);
            await claimWalk();
            expect(chipText()).toBe('▶ Sort the board to finish');
        });

        test('a failing check offers the sort rather than leaving the board unsorted', async () => {
            sorter.wouldSortChange.mockImplementation(() => {
                throw new Error('boom');
            });
            const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
            await claimWalk();
            expect(chipText()).toBe('▶ Sort the board to finish');
            spy.mockRestore();
        });
    });
});

describe('what the walk spent', () => {
    /**
     * Pay once on a one-card board and let the reroll land as a protected task,
     * so the walk finishes with exactly one payment behind it.
     * @param {Array<string>} buttons - The chooser's buttons
     */
    async function payOnce(buttons) {
        walk.protectedHrids = new Set([KEEPER]);
        const list = board([{ name: 'Milking - Cow', buttons, quest: quest(MILKING) }]);

        await walk.start();
        walk.advance();

        // The reroll lands, and what arrived is a task the player keeps
        list.children[0].querySelector('[class*="RandomTask_name"]').textContent = 'Brewing - Coffee';
        const questFiber = document.getElementById('root')._reactRootContainer.current.child;
        rerollLands(questFiber, KEEPER, 1, 0);
        vi.advanceTimersByTime(3000);

        // The game leaves the chooser open after a reroll; closing it on a card
        // being skipped is the walk's own last press
        walk.advance();
        setButtons(list, 1, AT_REST);
        vi.advanceTimersByTime(200);
        pressClosingSort();
    }

    test('a coin payment is billed at the price the chooser quoted, and rides the label', async () => {
        const list = board([
            { name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: quest(MILKING) },
            { name: 'Cooking - Stew', buttons: AT_REST, quest: quest('/actions/cooking/stew') },
        ]);

        await walk.start();
        walk.advance();

        // Nothing is billed until the board proves the server took the payment —
        // a press the shield ate, or the game refused, moved no money
        expect(walk.tally.goldSpent).toBe(0);
        expect(list).toBeTruthy();

        list.children[0].querySelector('[class*="RandomTask_name"]').textContent = 'Brewing - Coffee';
        const questFiber = document.getElementById('root')._reactRootContainer.current.child;
        rerollLands(questFiber, MILKING, 1, 0);
        vi.advanceTimersByTime(3000);

        expect(walk.tally.goldSpent).toBe(10000);
        expect(walk.tally.cowbellsSpent).toBe(0);
        expect(chipText()).toContain('spent 10.0K🪙');
    });

    test('cowbells are counted in cowbells, not folded into the coin total', async () => {
        settings.values.tasks_rerollWalkCurrency = 'cowbell';
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '10,000', '2'], quest: quest(MILKING) }]);

        await walk.start();
        walk.advance();
        expect(list).toBeTruthy();

        list.children[0].querySelector('[class*="RandomTask_name"]').textContent = 'Brewing - Coffee';
        const questFiber = document.getElementById('root')._reactRootContainer.current.child;
        rerollLands(questFiber, MILKING, 0, 1);
        vi.advanceTimersByTime(3000);

        expect(walk.tally.goldSpent).toBe(0);
        expect(walk.tally.cowbellsSpent).toBe(2);
        expect(chipText()).toContain('spent 2🔔');
    });

    test('a free reroll costs nothing and is reported as costing nothing', async () => {
        await payOnce(CHOOSER);

        expect(walk.tally.rerolled).toBe(1);
        expect(walk.tally.goldSpent).toBe(0);
        expect(chipText()).toBe('↻ Walk again');
        expect(chipTitle()).toContain('✓ Done — 1 kept, 1 rerolled, 0 trashed.');
    });

    test('the Done summary says what the walk spent as well as what it did', async () => {
        await payOnce(['Back', '10,000']);

        expect(chipText()).toBe('↻ Walk again');
        expect(chipTitle()).toContain('✓ Done — 1 kept, 1 rerolled, 0 trashed · spent 10.0K🪙.');
    });

    test('hiding the widget no longer destroys the summary of the walk that just ended', async () => {
        await payOnce(['Back', '10,000']);
        const done = chipTitle();

        document.querySelector('.mwi-task-reroll-walk-stop').click();
        expect(document.getElementById('mwi-task-reroll-walk-chip')).toBe(null);
        walk.toggleWidget();

        expect(chipText()).toBe('▶ Reroll walk — last: 1 kept, 1 rerolled, 0 trashed · spent 10.0K🪙');
        expect(done).toContain('spent 10.0K🪙');
    });

    test('the next walk replaces the last one, and leaving the board clears it', async () => {
        await payOnce(['Back', '10,000']);
        walk.stop();
        walk.toggleWidget();
        expect(chipText()).toContain('last:');

        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        expect(chipText()).not.toContain('last:');
        expect(walk.tally.goldSpent).toBe(0);

        // And the board going away takes the readout with it
        walk.stop();
        document.body.replaceChildren();
        walk._syncWidget();
        expect(walk.summary).toBe('');
    });

    test('a walk that stopped early still accounts for what it spent', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: quest(MILKING) }]);

        await walk.start();
        walk.advance();
        // The game takes the coin, and the board moves under the plan: the card is gone
        walk._billFromQuests([{ id: walk.paidFor.questId, coinRerollCount: 1 }]);
        list.replaceChildren();
        vi.advanceTimersByTime(3000);
        walk.advance();

        expect(chipTitle()).toContain('spent 10.0K🪙');
        expect(walk.summary).toContain('spent 10.0K🪙');
    });

    test('a walk put away with the x mid-way keeps its own spend, not the previous walk summary', async () => {
        // An earlier walk finished and left its account behind
        walk.summary = '9 kept, 0 rerolled, 0 trashed';
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: quest(MILKING) }]);

        await walk.start();
        walk.advance();
        list.children[0].querySelector('[class*="RandomTask_name"]').textContent = 'Brewing - Coffee';
        const questFiber = document.getElementById('root')._reactRootContainer.current.child;
        rerollLands(questFiber, MILKING, 1, 0);
        vi.advanceTimersByTime(3000);
        expect(walk.tally.goldSpent).toBe(10000);
        expect(walk.state).toBe('ready');

        document.querySelector('.mwi-task-reroll-walk-stop').click();
        walk.toggleWidget();

        expect(chipText()).toContain('spent 10.0K🪙');
        expect(chipText()).not.toContain('9 kept');
    });
});

describe('a payment is billed when its reply proves it', () => {
    afterEach(() => walk.cleanup());

    /** Press Pay once on a one-card board, the walk listening for the game's replies */
    async function payUnanswered() {
        await walk.initialize();
        const q = quest(MILKING);
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: q }]);
        await walk.start();
        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:10,000']);
        return { list, q };
    }

    const reply = (q, coinRerollCount, extra = {}) =>
        emit('quests_updated', { endCharacterQuests: [{ ...q, coinRerollCount, ...extra }] });

    test('a reply arriving after the walk gave up waiting is billed, once', async () => {
        const { q } = await payUnanswered();
        vi.advanceTimersByTime(10000);
        expect(chipText()).toContain("Press #1's highlighted");
        expect(walk.tally.goldSpent).toBe(0);

        reply(q, 1);
        reply(q, 1);

        expect(walk.tally).toMatchObject({ goldSpent: 10000, rerolled: 1 });
        expect(chipText()).toContain('spent 10.0K🪙');
    });

    test('a task leaving the board before the answer is not billed on that alone', async () => {
        const { list, q } = await payUnanswered();
        list.replaceChildren();
        vi.advanceTimersByTime(3000);
        expect(walk.tally).toMatchObject({ goldSpent: 0, rerolled: 0 });
        expect(walk.summary).not.toContain('spent');

        // Discarded with no payment taken: the count has not moved
        reply(q, 0, { status: '/quest_status/discarded' });
        expect(walk.tally.goldSpent).toBe(0);

        // The reply that does carry the payment bills it, and the finished summary says so
        reply(q, 1, { status: '/quest_status/claimed' });
        expect(walk.tally.goldSpent).toBe(10000);
        expect(walk.summary).toContain('spent 10.0K🪙');
    });

    test('a card pressed twice at one price is billed once, whatever the count does later', async () => {
        const { list, q } = await payUnanswered();
        vi.advanceTimersByTime(10000);
        userPress(list, 1, '10,000');

        reply(q, 1);
        expect(walk.tally).toMatchObject({ goldSpent: 10000, rerolled: 1 });
        // The game refuses the second press, sent at a count that has moved on: this rise was somebody else's
        reply(q, 2);
        expect(walk.tally).toMatchObject({ goldSpent: 10000, rerolled: 1 });
    });

    test("the player's own press after a given-up payment is not billed to the walk", async () => {
        const { list, q } = await payUnanswered();
        vi.advanceTimersByTime(10000);
        walk.stop();

        const button = [...list.children[0].querySelectorAll('button')].find((b) => b.textContent === '10,000');
        const press = new window.MouseEvent('click', { bubbles: true });
        Object.defineProperty(press, 'isTrusted', { value: true });
        button.dispatchEvent(press);
        reply(q, 1);

        expect(walk.tally.goldSpent).toBe(0);
    });

    /** Show another quest on a card's node, the node itself kept, as React does when it reuses one */
    function reuseNode(slot, next) {
        let fiber = document.getElementById('root')._reactRootContainer.current.child;
        for (let i = 1; i < slot; i++) fiber = fiber.sibling;
        fiber.memoizedProps = { characterQuest: next };
    }

    test("a paid card's node reused for a task already rerolled three times bills nothing by itself", async () => {
        const { q } = await payUnanswered();
        reuseNode(1, quest(MILKING, 3));
        vi.advanceTimersByTime(3000);
        expect(walk.tally).toMatchObject({ goldSpent: 0, rerolled: 0 });

        // The paid task's own count is what bills it
        reply(q, 1);
        expect(walk.tally).toMatchObject({ goldSpent: 10000, rerolled: 1 });
    });

    test('a node reused for the same work under another id does not hold the walk up as unanswered', async () => {
        await payUnanswered();
        reuseNode(1, quest(MILKING));
        vi.advanceTimersByTime(3000);
        expect(walk.state).toBe('ready');
        expect(walk.step).toMatchObject({ kind: 'pay', manual: false });
    });

    test('a paid card that moved to another node is billed from there', async () => {
        await walk.initialize();
        const q = quest(MILKING);
        const other = quest(KEEPER, 5);
        board([
            { name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: q },
            { name: 'Brewing - Coffee', buttons: AT_REST, quest: other },
        ]);
        await walk.start();
        walk.advance();
        reuseNode(1, other);
        reuseNode(2, { ...q, coinRerollCount: 1 });
        vi.advanceTimersByTime(3000);
        expect(walk.tally).toMatchObject({ goldSpent: 10000, rerolled: 1 });
        expect(walk.openBills).toEqual([]);
    });

    /** A walk that ended as done with its one payment unanswered: the card left the board before any reply */
    async function doneWithOpenBill() {
        const { list, q } = await payUnanswered();
        const card = list.children[0];
        card.remove();
        vi.advanceTimersByTime(3000);
        if (walk.step?.kind === 'sort') walk.advance();
        expect(walk.state).toBe('done');
        expect(walk.openBills).toHaveLength(1);
        list.append(card);
        return { list, q, earlier: walk.tally };
    }

    test('the same task paid in a new walk is billed to that walk, not the one that ended as done', async () => {
        const { q, earlier } = await doneWithOpenBill();
        await walk.start();
        walk.advance();
        expect(clicks).toHaveLength(2);
        reply(q, 1);

        expect(earlier).toMatchObject({ goldSpent: 0, rerolled: 0 });
        expect(walk.tally).toMatchObject({ goldSpent: 10000, rerolled: 1 });
        expect(walk.openBills).toEqual([]);
    });

    test("the player's own press after a walk that ended as done is not billed to it", async () => {
        const { list, q, earlier } = await doneWithOpenBill();
        const button = [...list.children[0].querySelectorAll('button')].find((b) => b.textContent === '10,000');
        const press = new window.MouseEvent('click', { bubbles: true });
        Object.defineProperty(press, 'isTrusted', { value: true });
        button.dispatchEvent(press);
        reply(q, 1);
        expect(earlier.goldSpent).toBe(0);
    });
});

describe('a currency that runs out during the walk', () => {
    test('leaves the task after one look at its menu, instead of opening and closing it for good', async () => {
        stored.values.taskCapCowbellThreshold_7 = 1;
        const list = board([
            { name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) },
            { name: 'Brewing - Coffee', buttons: AT_REST, quest: quest(KEEPER) },
        ]);
        await walk.start();
        walk.advance();
        // Out of coins; cowbells can be paid but are capped at nothing
        setButtons(list, 1, ['Back', '1', '10,000']);
        [...list.children[0].querySelectorAll('button')].find((b) => b.textContent === '10,000').disabled = true;
        vi.advanceTimersByTime(4000);
        expect(chipText()).toContain('Close the menu on #1');
        walk.advance();
        setButtons(list, 1, AT_REST);
        vi.advanceTimersByTime(200);
        expect(chipText()).toContain('Reroll #2');
        expect(walk.tally).toMatchObject({
            kept: 0,
            rerolled: 0,
            trashed: 0,
            skipped: [{ slot: 1, reason: 'no reroll on offer' }],
        });
    });
});

describe('a free reroll that brings the same task back', () => {
    test('is answered by its own count, not waited out and handed to the player', async () => {
        const q = { ...quest(MILKING), mooPassRerollCount: 0 };
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', 'MooPass Free Reroll'], quest: q }]);
        await walk.start();
        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:MooPass Free Reroll']);

        q.mooPassRerollCount = 1;
        setButtons(list, 1, ['Back', '1', '10,000']);
        vi.advanceTimersByTime(3000);
        expect(walk.state).toBe('ready');
        expect(walk.step).toMatchObject({ kind: 'pay', manual: false });
        expect(walk.tally).toMatchObject({ rerolled: 1, goldSpent: 0, cowbellsSpent: 0 });
    });
});

describe('a payment pressed twice and charged once', () => {
    test('does not lend its old price to the next reroll of the task', async () => {
        await walk.initialize();
        const q = quest(MILKING);
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: q }]);
        const lands = (count) => {
            q.coinRerollCount = count;
            setButtons(list, 1, ['Back', count === 1 ? '20,000' : '40,000']);
            emit('quests_updated', { endCharacterQuests: [q] });
            vi.advanceTimersByTime(300);
        };
        await walk.start();
        walk.advance();
        // Never answered, so the player is asked for the press, which counts
        vi.advanceTimersByTime(9000);
        expect(walk.step).toMatchObject({ kind: 'pay', manual: true });
        userPress(list, 1, '10,000');
        lands(1);
        expect(walk.tally).toMatchObject({ rerolled: 1, goldSpent: 10000 });

        walk.advance();
        lands(2);
        expect(walk.tally).toMatchObject({ rerolled: 2, goldSpent: 30000 });
        expect(walk.openBills).toEqual([]);
    });
});

describe('a click that only changed the label', () => {
    afterEach(() => walk.cleanup());
    const click = () => document.querySelector('.mwi-task-reroll-walk-advance').click();

    test('does not let a quick second click pay the new price', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: quest(MILKING) }]);
        await walk.start();
        vi.advanceTimersByTime(1000);

        // The chooser's price moves under the label: the first click only rewrites it
        setButtons(list, 1, ['Back', '20,000']);
        click();
        expect(clicks).toEqual([]);
        expect(chipText()).toContain('20.0K🪙');

        vi.advanceTimersByTime(300);
        click();
        expect(clicks).toEqual([]);

        vi.advanceTimersByTime(500);
        click();
        expect(clicks).toEqual(['Milking - Cow:20,000']);
    });

    test('includes the click that started the walk', async () => {
        board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: quest(MILKING) }]);
        walk._render();
        click();
        await flush();
        expect(chipText()).toContain('10.0K🪙');

        click();
        expect(clicks).toEqual([]);

        vi.advanceTimersByTime(800);
        click();
        expect(clicks).toEqual(['Milking - Cow:10,000']);
    });

    /** Pay 10K on a one-card board by clicking the walk, then let the game answer with `next` at 20K */
    async function payThenReply(next) {
        await walk.initialize();
        const q = quest(MILKING);
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: q }]);
        await walk.start();
        vi.advanceTimersByTime(1000);
        click();
        expect(clicks).toEqual(['Milking - Cow:10,000']);
        // 40 ms later the reply redraws the card as the next task, one paid reroll up
        vi.advanceTimersByTime(40);
        Object.assign(q, { actionHrid: next.hrid, coinRerollCount: 1 });
        list.children[0].querySelector('[class*="RandomTask_name"]').textContent = next.name;
        setButtons(list, 1, ['Back', '20,000']);
        emit('quests_updated', { endCharacterQuests: [q] });
        watcher.callback?.([{ type: 'childList', target: list, addedNodes: [], removedNodes: [] }]);
        vi.advanceTimersByTime(20);
        expect(chipText()).toContain('20.0K🪙');
        return { list, q };
    }

    test.each([0, 90, 240, 440, 630])(
        'a second click %i ms after the reply redrew the price pays nothing',
        async (gap) => {
            await payThenReply({ hrid: '/actions/milking/verdant_cow', name: 'Milking - Verdant Cow' });
            vi.advanceTimersByTime(gap);
            click();
            expect(clicks).toEqual(['Milking - Cow:10,000']);
            expect(walk.tally).toMatchObject({ goldSpent: 10000, rerolled: 1 });
        }
    );

    test('ignored clicks and a plan that offers the same again do not restart the wait', async () => {
        await payThenReply({ hrid: '/actions/milking/verdant_cow', name: 'Milking - Verdant Cow' });
        for (let i = 0; i < 3; i++) {
            vi.advanceTimersByTime(220);
            click();
            walk._replan();
        }
        expect(clicks).toHaveLength(1);
        // 700 ms after the price was drawn, not after the last click
        vi.advanceTimersByTime(60);
        click();
        expect(clicks).toEqual(['Milking - Cow:10,000', 'Milking - Verdant Cow:20,000']);
    });

    test('a paid reroll that brings the same task at the top price waits too', async () => {
        // The cap is raised past 320K, and the reroll brings the same task and goal back
        stored.values.taskCapCoinThreshold_7 = 640000;
        await walk.initialize();
        const q = quest(MILKING, 5);
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '320,000'], quest: q }]);
        await walk.start();
        vi.advanceTimersByTime(1000);
        click();
        expect(clicks).toEqual(['Milking - Cow:320,000']);
        q.coinRerollCount = 6;
        setButtons(list, 1, ['Back', '320,000']);
        emit('quests_updated', { endCharacterQuests: [q] });
        vi.advanceTimersByTime(130);
        expect(walk.step).toMatchObject({ kind: 'pay', cost: 320000 });
        click();
        expect(clicks).toHaveLength(1);
        vi.advanceTimersByTime(700);
        click();
        expect(clicks).toHaveLength(2);
    });

    test('opening the menu does not let the same double click pay', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        click();
        expect(clicks).toEqual(['Milking - Cow:Reroll']);
        setButtons(list, 1, ['Back', '10,000']);
        vi.advanceTimersByTime(200);
        expect(chipText()).toContain('10.0K🪙');
        click();
        expect(clicks).toEqual(['Milking - Cow:Reroll']);

        vi.advanceTimersByTime(700);
        click();
        expect(clicks).toEqual(['Milking - Cow:Reroll', 'Milking - Cow:10,000']);
    });

    test('the double click that pressed the trash can does not confirm the discard', async () => {
        stored.values.taskCapCoinThreshold_7 = 10000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        click();
        expect(clicks).toEqual(['Milking - Cow:trash']);
        setButtons(list, 1, ['Back', 'Confirm Discard']);
        vi.advanceTimersByTime(200);
        expect(chipText()).toBe('▶ Confirm discard #1');
        click();
        expect(clicks).toEqual(['Milking - Cow:trash']);

        vi.advanceTimersByTime(700);
        click();
        expect(clicks).toEqual(['Milking - Cow:trash', 'Milking - Cow:Confirm Discard']);
    });

    test('a free reroll that lands on another task under the same words waits too', async () => {
        await walk.initialize();
        const q = quest(MILKING);
        const list = board([{ name: 'Milking - Cow', buttons: CHOOSER, quest: q }]);
        await walk.start();
        vi.advanceTimersByTime(1000);
        const label = chipText();
        click();
        q.actionHrid = '/actions/milking/verdant_cow';
        list.children[0].querySelector('[class*="RandomTask_name"]').textContent = 'Milking - Verdant Cow';
        setButtons(list, 1, CHOOSER);
        emit('quests_updated', { endCharacterQuests: [q] });
        vi.advanceTimersByTime(130);
        expect(chipText()).toBe(label);
        click();
        expect(clicks).toHaveLength(1);
        vi.advanceTimersByTime(700);
        click();
        expect(clicks).toHaveLength(2);
    });
});

describe('the floating walk widget', () => {
    test('it offers to start before anything has been walked', () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);

        walk._render();

        expect(chipText()).toBe('▶ Reroll walk');
        expect(clicks).toEqual([]);
    });

    test('the chip sits below the game modal layer so a profile opened over it wins', () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        walk._render();

        const chip = document.getElementById('mwi-task-reroll-walk-chip');
        // The game's own modals run z 200-1000; the chip must be under them.
        expect(Number(chip.style.zIndex)).toBeLessThan(200);
    });

    test('the main button becomes the next action once a walk is running', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        walk._render();

        document.querySelector('.mwi-task-reroll-walk-advance').click();
        // A click handler cannot await the thresholds read; the label arrives
        // with the first plan, a few microtasks later
        await flush();

        expect(chipText()).toContain('Reroll #1 —');
        // Starting a walk is not a game action; the first press only plans
        expect(clicks).toEqual([]);
    });

    test('the header 🎲 shows the widget again after it was closed', () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        walk._render();

        document.querySelector('.mwi-task-reroll-walk-stop').click();
        expect(document.getElementById('mwi-task-reroll-walk-chip')).toBe(null);

        walk.toggleWidget();
        expect(document.getElementById('mwi-task-reroll-walk-chip')).not.toBe(null);
    });

    test('the gear says so when cap protection is off, rather than quoting dead numbers', () => {
        walk.capProtectionEnabled = false;
        walk.coinThreshold = 80000;
        walk.cowbellThreshold = 8;
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        walk._render();

        document.querySelector('.mwi-task-reroll-walk-chip-gear').click();
        const drawer = document.querySelector('.mwi-task-reroll-walk-chip-settings');
        expect(drawer.textContent).toContain('off — nothing is blocked on price');
        expect(drawer.textContent).not.toContain('80.0K🪙 / 8🔔');
    });

    test('the gear shows the thresholds it obeys and binds its own settings', () => {
        walk.coinThreshold = 80000;
        walk.cowbellThreshold = 8;
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        walk._render();

        document.querySelector('.mwi-task-reroll-walk-chip-gear').click();
        const drawer = document.querySelector('.mwi-task-reroll-walk-chip-settings');
        expect(drawer.textContent).toContain('80.0K🪙 / 8🔔');
        expect(drawer.textContent).toContain('task-protection popup');

        const box = drawer.querySelector('.mwi-widget-setting-tasks_rerollWalkTrashAtLimit');
        expect(box.checked).toBe(true);
        box.checked = false;
        box.dispatchEvent(new Event('change'));
        expect(settings.values.tasks_rerollWalkTrashAtLimit).toBe(false);

        const pick = drawer.querySelector('.mwi-widget-setting-tasks_rerollWalkCurrency');
        pick.value = 'coin';
        pick.dispatchEvent(new Event('change'));
        expect(settings.values.tasks_rerollWalkCurrency).toBe('coin');
    });
});

describe('the control only exists when it is turned on', () => {
    test('with the setting off nothing is injected and nothing listens', async () => {
        settings.values.tasks_rerollWalk = false;
        walk.isInitialized = false;

        await taskRerollWalkFeature.initialize();

        expect(walk.isInitialized).toBe(false);
        taskRerollWalkFeature.cleanup();
    });

    test('with it on the panel gets the walk button, once', async () => {
        walk.isInitialized = false;
        await taskRerollWalkFeature.initialize();

        const header = document.createElement('div');
        header.className = 'TasksPanel_taskSlotCount__abc';
        const parent = document.createElement('div');
        parent.appendChild(header);
        document.body.appendChild(parent);

        walk._injectButton(header);
        walk._injectButton(header);

        expect(parent.querySelectorAll('.mwi-task-reroll-walk-btn')).toHaveLength(1);
        taskRerollWalkFeature.cleanup();
    });

    test('the thresholds come from the keys the shield popup writes', async () => {
        stored.values.taskCapCoinThreshold_7 = 40000;
        stored.values.taskCapCowbellThreshold_7 = 4;
        walk.isInitialized = false;

        await taskRerollWalkFeature.initialize();

        expect(walk.coinThreshold).toBe(40000);
        expect(walk.cowbellThreshold).toBe(4);
        taskRerollWalkFeature.cleanup();
    });

    test('the cap switch comes from the same popup, and defaults to off', async () => {
        delete stored.values.taskCapProtection_7;
        walk.isInitialized = false;

        await taskRerollWalkFeature.initialize();

        expect(walk.capProtectionEnabled).toBe(false);
        taskRerollWalkFeature.cleanup();

        stored.values.taskCapProtection_7 = true;
        walk.isInitialized = false;
        await taskRerollWalkFeature.initialize();

        expect(walk.capProtectionEnabled).toBe(true);
        taskRerollWalkFeature.cleanup();
    });

    test('an alt does not inherit the pre-scoping thresholds, which stay for the main', async () => {
        consent.target = 'someoneElse';
        stored.values.taskCapCoinThreshold = 40000;
        stored.values.taskCapCowbellThreshold = 4;
        walk.isInitialized = false;

        await taskRerollWalkFeature.initialize();

        expect(walk.coinThreshold).toBe(320000);
        expect(walk.cowbellThreshold).toBe(32);
        // Untouched: they belong to whoever the user said owns them
        expect(stored.values.taskCapCoinThreshold).toBe(40000);
        expect(stored.values.taskCapCowbellThreshold).toBe(4);
        taskRerollWalkFeature.cleanup();
    });

    test('the chosen character adopts the pre-scoping thresholds and the bare keys go', async () => {
        consent.target = 7;
        stored.values.taskCapCoinThreshold = 40000;
        stored.values.taskCapCowbellThreshold = 4;
        walk.isInitialized = false;

        await taskRerollWalkFeature.initialize();

        expect(walk.coinThreshold).toBe(40000);
        expect(walk.cowbellThreshold).toBe(4);
        expect('taskCapCoinThreshold' in stored.values).toBe(false);
        expect('taskCapCowbellThreshold' in stored.values).toBe(false);
        taskRerollWalkFeature.cleanup();
    });

    test('a scoped threshold wins over a leftover bare one', async () => {
        consent.target = 7;
        stored.values.taskCapCoinThreshold_7 = 80000;
        stored.values.taskCapCoinThreshold = 40000;
        walk.isInitialized = false;

        await taskRerollWalkFeature.initialize();

        expect(walk.coinThreshold).toBe(80000);
        expect(stored.values.taskCapCoinThreshold).toBe(40000);
        taskRerollWalkFeature.cleanup();
    });
});

describe('the cap the walk obeys is the cap as it stands now', () => {
    // The regression the maintainer photographed: a chooser open on card #1
    // quoting a live "Pay 1" and "Pay 40000", and the chip reading
    // "▶ Close the menu on #1 · spent 30.0K". Nothing in the plan can produce a
    // "Close the menu" step except `verdictForCard` returning `skip` (or
    // `trash`), and on a rerollable card the only route to that is
    // `chooseReroll` finding BOTH currencies at or over their ceiling. So a
    // close-the-menu press between rerolls is always the walk believing a
    // ceiling that is not the one on screen — and the ceiling it believed was
    // the one read when the walk started, a cap edit ago.

    test('a cap raised while the walk is armed lands on the next plan, not after a reload', async () => {
        // Started under "block at 40K": the 20K reroll is allowed, the 40K one
        // it becomes is not, and with cowbells blocked outright the card is
        // retired with a Back press.
        stored.values.taskCapCoinThreshold_7 = 40000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        taskRerollProtection.protection.isInitialized = true;
        taskRerollProtection.protection.coinThreshold = 40000;
        taskRerollProtection.protection.cowbellThreshold = 1;
        const list = board([
            { name: 'Milking - Cow', buttons: ['Back', 'Pay 1', 'Pay 40,000'], quest: quest(MILKING, 2, 0) },
        ]);

        await walk.start();
        expect(chipText()).toBe('▶ Close the menu on #1 (both reroll options blocked)');

        // The player opens the shield popup and raises the cap. The popup's
        // select writes its module before the storage round-trip resolves.
        taskRerollProtection.protection.coinThreshold = 320000;
        // Any board mutation is what wakes the widget in production
        walk._syncWidget();

        expect(chipText()).toBe('▶ Reroll #1 — 40.0K🪙 (cowbells blocked)');
        expect(clicks).toEqual([]);
        expect(list.children).toHaveLength(1);
    });

    test('the cap block being switched off mid-walk unblocks the card too', async () => {
        stored.values.taskCapCoinThreshold_7 = 40000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        taskRerollProtection.protection.isInitialized = true;
        taskRerollProtection.protection.coinThreshold = 40000;
        taskRerollProtection.protection.cowbellThreshold = 1;
        board([{ name: 'Milking - Cow', buttons: ['Back', 'Pay 1', 'Pay 40,000'], quest: quest(MILKING, 2, 0) }]);

        await walk.start();
        expect(chipText()).toBe('▶ Close the menu on #1 (both reroll options blocked)');

        taskRerollProtection.protection.capProtectionEnabled = false;
        walk._syncWidget();

        expect(chipText()).toContain('Reroll #1');
    });

    test('the gear drawer quotes the live cap, not the one the walk started under', async () => {
        taskRerollProtection.protection.isInitialized = true;
        taskRerollProtection.protection.coinThreshold = 40000;
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();

        walk.widget.setSettingsOpen(true);
        taskRerollProtection.protection.coinThreshold = 160000;
        walk._renderSettings();

        expect(walk.widget.settings.textContent).toContain('160.0K');
        expect(walk.widget.settings.textContent).not.toContain('40.0K');
    });

    test('a paid reroll whose chooser comes back refusing the coin button is waited out', async () => {
        // The maintainer's screenshot, end to end: card #1 "Crafting - Lumber",
        // 10.0K already spent on it this walk, an 80K/1🔔 cap, and the chooser
        // still open on its next prices — "Pay 1🔔" and "Pay 20,000🪙". The chip
        // read "▶ Close the menu on #1 · spent 10.0K🪙", so the walk was asking
        // for a Back press on a card it had every reason to reroll for 20K. The
        // one thing the screenshot could not show is that the coin button was
        // not pressable for that moment — which is exactly how the chooser looks
        // while the game answers the payment just made through it. Every cycle
        // cost a Back and a Reroll press, which is why the player kept being
        // asked to close the same list.
        stored.values.taskCapCoinThreshold_7 = 80000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        taskRerollProtection.protection.isInitialized = true;
        taskRerollProtection.protection.coinThreshold = 80000;
        taskRerollProtection.protection.cowbellThreshold = 1;
        const lumber = quest('/actions/crafting/lumber', 0, 0);
        const list = board([{ name: 'Crafting - Lumber', buttons: ['Back', 'Pay 1', 'Pay 10,000'], quest: lumber }]);

        await walk.start();
        expect(chipText()).toContain('Reroll #1 — 10.0K🪙 (cowbells blocked)');
        walk.advance();
        expect(clicks).toEqual(['Crafting - Lumber:Pay 10,000']);

        // The game answers: the coin count moves, the chooser redraws its new
        // prices, and its coin button is refused for the moment
        const questFiber = document.getElementById('root')._reactRootContainer.current.child;
        questFiber.memoizedProps.characterQuest = { ...lumber, coinRerollCount: 1 };
        setButtons(list, 1, ['Back', 'Pay 1', 'Pay 20,000']);
        const coinButton = [...list.querySelectorAll('button')].find((b) => b.textContent === 'Pay 20,000');
        coinButton.disabled = true;
        emit('quests_updated');
        // Past the walk's own server-settle wait, so the plan this asserts on is
        // one drawn from the answered board rather than the pre-payment one
        vi.advanceTimersByTime(3000);

        expect(chipText()).not.toContain('Close the menu');

        // The button comes back and the next press is the next payment
        coinButton.disabled = false;
        vi.advanceTimersByTime(3000);

        expect(walk.tally.goldSpent).toBe(10000);
        expect(chipText()).toContain('Reroll #1 — 20.0K🪙 (cowbells blocked)');
        expect(clicks).toEqual(['Crafting - Lumber:Pay 10,000']);
    });

    test('a reroll that lands with the chooser still open is offered the next payment', async () => {
        // The invariant the close-the-menu step was violating: paid, answered,
        // chooser still open on the card with its new prices — the next press
        // is the next payment, not a tidy-up.
        const list = board([
            { name: 'Milking - Cow', buttons: ['Back', 'Pay 1', 'Pay 20,000'], quest: quest(MILKING, 1, 0) },
        ]);
        await walk.start();
        walk.advance();
        expect(clicks).toHaveLength(1);
        expect(list).toBeTruthy();

        list.children[0].querySelector('[class*="RandomTask_name"]').textContent = 'Cooking - Stew';
        const questFiber = document.getElementById('root')._reactRootContainer.current.child;
        rerollLands(questFiber, '/actions/cooking/stew', 1, 1);
        setButtons(list, 1, ['Back', 'Pay 2', 'Pay 20,000']);
        vi.advanceTimersByTime(3000);

        expect(chipText()).toContain('Reroll #1');
        expect(chipText()).not.toContain('Close the menu');
    });
});

describe('the protected list the walk obeys is the list as it stands now', () => {
    test('a task protected in the shield popup mid-walk is skipped on the next plan', async () => {
        // The walk's own copy of the list is read from storage once at
        // start-up; the popup writes its module's set the instant a row is
        // clicked. A walk reading only its copy rerolled tasks the player had
        // protected minutes earlier.
        taskRerollProtection.protection.isInitialized = true;
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);

        await walk.start();
        expect(chipText()).toContain('Reroll #1');

        taskRerollProtection.protection.protectedHrids.add(MILKING);
        walk._replan();

        expect(chipTitle()).toContain('✓ Done — 1 kept');
        expect(clicks).toEqual([]);
    });

    test('a task protected between the plan and the press is not pressed', async () => {
        // The walk's press goes through the game's React handler and dispatches
        // no DOM event, so the shield's capture listener cannot intercept it —
        // the press itself has to look at the list again.
        taskRerollProtection.protection.isInitialized = true;
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);

        await walk.start();
        expect(chipText()).toContain('Reroll #1');

        // Protected after the step was armed; no board mutation wakes a replan
        taskRerollProtection.protection.protectedHrids.add(MILKING);

        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
        expect(chipTitle()).toContain('✓ Done — 1 kept');
    });
});

describe('the post-read sort survives the message that proves the read landed', () => {
    test('a quests_updated during the wait does not cancel the forced sort', async () => {
        // The walk re-plans on `quests_updated` while it is waiting, and
        // `_replanSoon` clears the timer registry first. The post-read sort was
        // on that registry, and reading tasks is precisely what makes the game
        // send `quests_updated` — so the sort was cancelled every time, on
        // every board, and only tests (whose websocket hook sent nothing) ever
        // saw it run.
        settings.values.taskSorter_sortAfterRead = true;
        sorter.sortTasks.mockClear();
        walk.isInitialized = false;
        await walk.initialize();

        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const notice = unreadNotice(list);

        await walk.start();
        walk.advance();
        expect(clicks).toEqual(['Notice:Read']);

        // The game answers the read
        notice.remove();
        emit('quests_updated');
        vi.advanceTimersByTime(3000);

        expect(sorter.sortTasks).toHaveBeenCalledWith(true);
        expect(chipText()).toContain('Reroll #1');
    });

    test('nothing is planned until that sort has happened', async () => {
        settings.values.taskSorter_sortAfterRead = true;
        sorter.sortTasks.mockClear();
        walk.isInitialized = false;
        await walk.initialize();

        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const notice = unreadNotice(list);

        await walk.start();
        walk.advance();
        notice.remove();

        // The websocket re-plan fires long before the sort would, but the notice
        // still stands, so the read has not visibly landed and nothing is sorted
        // or planned until the fallback timer says so
        list.prepend(notice);
        emit('quests_updated');
        vi.advanceTimersByTime(200);
        expect(walk.state).toBe('waiting');
        expect(sorter.sortTasks).not.toHaveBeenCalled();

        vi.advanceTimersByTime(3000);
        expect(sorter.sortTasks).toHaveBeenCalledTimes(1);
        expect(walk.state).toBe('ready');
    });
});

describe('the widget sorts on demand', () => {
    /** @returns {HTMLElement|null} The widget's Sort control */
    const sortButton = () => document.querySelector('.mwi-task-reroll-walk-sort');

    test('one press runs the same forced sort the Sort Tasks button runs', async () => {
        sorter.sortTasks.mockClear();
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();

        expect(sortButton()).toBeTruthy();
        sortButton().click();

        expect(sorter.sortTasks).toHaveBeenCalledTimes(1);
        expect(sorter.sortTasks).toHaveBeenCalledWith(true);
    });

    test('one press is one sort — nothing is scheduled and no game button is clicked', async () => {
        sorter.sortTasks.mockClear();
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();

        sortButton().click();
        vi.advanceTimersByTime(30000);

        expect(sorter.sortTasks).toHaveBeenCalledTimes(1);
        expect(clicks).toEqual([]);
    });

    test('the ✓ Done summary carries it too', async () => {
        sorter.sortTasks.mockClear();
        // A board of one protected task walks straight to done
        walk.protectedHrids = new Set([MILKING]);
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();

        expect(chipTitle()).toContain('✓ Done');
        expect(sortButton()).toBeTruthy();
        sortButton().click();
        expect(sorter.sortTasks).toHaveBeenCalledWith(true);
    });
});

describe('a finished walk collapses to a Walk again chip', () => {
    const mainButton = () => document.querySelector('.mwi-task-reroll-walk-advance');
    const finishedBoard = async () => {
        sorter.sortTasks.mockReset();
        walk.protectedHrids = new Set([MILKING]);
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
    };

    test('done is a Walk again chip with the summary in its title, and no Sort or settings', async () => {
        await finishedBoard();

        expect(chipText()).toBe('↻ Walk again');
        expect(chipTitle()).toContain('1 kept, 0 rerolled, 0 trashed');
        expect(mainButton().disabled).toBe(false);
        expect(document.querySelector('.mwi-task-reroll-walk-sort').parentElement.style.display).toBe('none');
        expect(document.querySelector('.mwi-task-reroll-walk-chip-gear, [class$="-gear"]').style.display).toBe('none');
        expect(document.querySelector('.mwi-task-reroll-walk-stop')).toBeTruthy();
    });

    test('one press walks again straight away, without sorting', async () => {
        await finishedBoard();

        mainButton().click();
        await flush();

        expect(sorter.sortTasks).not.toHaveBeenCalled();
        expect(walk.state).toBe('done');
        expect(chipText()).toBe('↻ Walk again');
    });

    test('Sort is back as soon as a walk is running', async () => {
        sorter.sortTasks.mockReset();
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        expect(walk.state).toBe('ready');

        expect(document.querySelector('.mwi-task-reroll-walk-sort').parentElement.style.display).toBe('');
        document.querySelector('.mwi-task-reroll-walk-sort').click();
        expect(sorter.sortTasks).toHaveBeenCalledWith(true);
        expect(chipText()).toContain('Reroll #1');
    });

    test('the x dismisses the chip', async () => {
        await finishedBoard();
        document.querySelector('.mwi-task-reroll-walk-stop').click();
        expect(document.getElementById('mwi-task-reroll-walk-chip')).toBe(null);
    });
});

// ---------------------------------------------------------------------------
// Finished tasks are claimed first
// ---------------------------------------------------------------------------

describe('finished tasks are claimed before anything is rerolled', () => {
    const FISHING = '/actions/fishing/shrimp';
    const CLAIM = ['Claim Reward'];

    /** The game takes a finished card off the board */
    const removeCard = (list, slot) => list.children[slot - 1].remove();

    test('no finished task means no claim step: the walk opens on the first reroll', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        expect(chipText()).toContain('Reroll #1');
        expect(chipText()).not.toContain('Claim');
    });

    test('several finished tasks are claimed one per press, in board order, with the game name', async () => {
        const list = board([
            { name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) },
            { name: 'Fishing - Shrimp', buttons: CLAIM, quest: quest(FISHING) },
            { name: 'Brewing - Coffee', buttons: CLAIM, quest: quest(KEEPER) },
        ]);
        await walk.start();

        expect(chipText()).toBe('▶ Claim: Fishing - Shrimp');
        walk.advance();
        // One press, one game click, on the named card's own button
        expect(clicks).toEqual(['Fishing - Shrimp:Claim Reward']);
        expect(walk.state).toBe('waiting');

        // Pressing again while the game has not answered does nothing
        walk.advance();
        expect(clicks).toHaveLength(1);

        removeCard(list, 2);
        vi.advanceTimersByTime(3000);
        expect(chipText()).toBe('▶ Claim: Brewing - Coffee');
        walk.advance();
        expect(clicks).toEqual(['Fishing - Shrimp:Claim Reward', 'Brewing - Coffee:Claim Reward']);

        removeCard(list, 2);
        vi.advanceTimersByTime(3000);
        // Nothing left to claim: the walk's own reroll steps follow
        expect(chipText()).toContain('Reroll #1');
        expect(walk.tally.claimed).toBe(2);
    });

    test('the claim goes through the game React handler, once, and not as a DOM click', async () => {
        board([{ name: 'Fishing - Shrimp', buttons: CLAIM, quest: quest(FISHING) }]);
        const onClick = vi.fn();
        const root = document.getElementById('root');
        const buttonFiber = root._reactRootContainer.current.child.child;
        buttonFiber.memoizedProps = { onClick };

        await walk.start();
        walk.advance();

        expect(onClick).toHaveBeenCalledTimes(1);
        expect(clicks).toEqual([]);
    });

    test('a claim button is found by the game class, not its English text', async () => {
        const list = board([{ name: 'Fishing - Shrimp', buttons: ['领取奖励'], quest: quest(FISHING) }]);
        list.querySelector('button').className = 'Button_button__1Fe9z Button_buy__3Xyz';

        await walk.start();

        expect(chipText()).toBe('▶ Claim: Fishing - Shrimp');
        walk.advance();
        expect(clicks).toEqual(['Fishing - Shrimp:领取奖励']);
    });

    test('the done summary counts claims', async () => {
        walk.protectedHrids = new Set([MILKING]);
        const list = board([
            { name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) },
            { name: 'Fishing - Shrimp', buttons: CLAIM, quest: quest(FISHING) },
        ]);
        await walk.start();
        walk.advance();
        removeCard(list, 2);
        vi.advanceTimersByTime(3000);
        pressClosingSort();

        expect(chipTitle()).toContain('✓ Done — 1 claimed, 1 kept, 0 rerolled, 0 trashed');
    });

    test('a claim the game ignores is handed to the player, and counted only when it lands', async () => {
        const list = board([{ name: 'Fishing - Shrimp', buttons: CLAIM, quest: quest(FISHING) }]);
        await walk.start();
        walk.advance();
        expect(clicks).toHaveLength(1);

        // The card never changes: the walk waits, then asks for the real press
        vi.advanceTimersByTime(10000);
        expect(chipText()).toBe("👉 Press #1's highlighted Claim Reward button");
        expect(walk.tally.claimed).toBe(0);

        // The chip clicks nothing on the manual fallback
        walk.advance();
        expect(clicks).toHaveLength(1);

        userPress(list, 1, 'Claim Reward');
        removeCard(list, 1);
        vi.advanceTimersByTime(3000);
        expect(walk.tally.claimed).toBe(1);
        pressClosingSort();
        expect(chipTitle()).toContain('1 claimed');
    });

    test('an unanswered claim is waited on even after a sort moves another finished card ahead of it', async () => {
        const list = board([
            { name: 'Fishing - Shrimp', buttons: CLAIM, quest: quest(FISHING) },
            { name: 'Brewing - Coffee', buttons: CLAIM, quest: quest(KEEPER) },
        ]);
        await walk.start();
        walk.advance();
        expect(clicks).toEqual(['Fishing - Shrimp:Claim Reward']);

        // A sort puts the other finished card first while the game has not answered
        list.insertBefore(list.children[1], list.children[0]);
        vi.advanceTimersByTime(1000);

        // The walk keeps waiting on Fishing rather than offering Brewing as a second claim
        expect(chipText()).not.toBe('▶ Claim: Brewing - Coffee');
        walk.advance();
        expect(clicks).toEqual(['Fishing - Shrimp:Claim Reward']);

        // Unanswered past the wait, the player is asked to press Fishing, now in slot 2
        vi.advanceTimersByTime(10000);
        expect(chipText()).toBe("👉 Press #2's highlighted Claim Reward button");
    });

    test('a new task arriving in the claimed slot is walked from the top, not skipped', async () => {
        const list = board([{ name: 'Fishing - Shrimp', buttons: CLAIM, quest: quest(FISHING) }]);
        await walk.start();
        walk.advance();

        // The game refills the slot with a fresh task
        list.children[0].querySelector('[class*="RandomTask_name"]').textContent = 'Milking - Cow';
        setButtons(list, 1, AT_REST);
        vi.advanceTimersByTime(3000);

        expect(walk.tally.claimed).toBe(1);
        expect(chipText()).toContain('Reroll #1');
    });

    test('a character switch (cleanup) forgets an unanswered claim', async () => {
        board([{ name: 'Fishing - Shrimp', buttons: CLAIM, quest: quest(FISHING) }]);
        await walk.start();
        walk.advance();
        expect(walk.pendingClaim).not.toBeNull();

        walk.cleanup();
        expect(walk.pendingClaim).toBeNull();
        expect(walk.claimWaits).toBe(0);
    });

    test('stopping the walk forgets an unanswered claim', async () => {
        board([{ name: 'Fishing - Shrimp', buttons: CLAIM, quest: quest(FISHING) }]);
        await walk.start();
        walk.advance();
        walk.stop();
        expect(walk.pendingClaim).toBeNull();
    });
});

// ---------------------------------------------------------------------------
// What start-up costs
// ---------------------------------------------------------------------------

/**
 * Start-up runs a dozen features' initializers at once, and every extra
 * IndexedDB transaction one of them opens queues behind all of theirs. The
 * walk used to open five: the protected list, the widget's position, and one
 * scoped read per cap record.
 */
describe('what start-up costs the settings store', () => {
    test('the walk reads its whole stored state in one transaction', async () => {
        stored.values = {
            taskProtectedHrids_7: [MILKING],
            taskRerollWalkPanelPosition: { x: 10, y: 20 },
            taskCapProtection_7: true,
            taskCapCoinThreshold_7: 40000,
            taskCapCowbellThreshold_7: 8,
        };
        walk.isInitialized = false;
        stored.transactions = [];

        await walk.initialize();

        expect(stored.transactions).toHaveLength(1);
        expect(stored.transactions[0]).toEqual(
            expect.arrayContaining([
                'taskProtectedHrids_7',
                'taskRerollWalkPanelPosition',
                'taskCapProtection_7',
                'taskCapCoinThreshold_7',
                'taskCapCowbellThreshold_7',
            ])
        );
    });

    test('and every value is what the un-batched reads gave', async () => {
        stored.values = {
            taskProtectedHrids_7: [MILKING],
            taskRerollWalkPanelPosition: { x: 10, y: 20 },
            taskCapProtection_7: true,
            taskCapCoinThreshold_7: 40000,
            taskCapCowbellThreshold_7: 8,
        };
        walk.isInitialized = false;

        await walk.initialize();

        expect(walk.protectedHrids).toEqual(new Set([MILKING]));
        expect(walk.panelPosition).toEqual({ x: 10, y: 20 });
        expect(walk.capProtectionEnabled).toBe(true);
        expect(walk.coinThreshold).toBe(40000);
        expect(walk.cowbellThreshold).toBe(8);
    });

    test('a character with nothing stored still gets the popup’s defaults', async () => {
        stored.values = {};
        walk.isInitialized = false;

        await walk.initialize();

        expect(walk.protectedHrids).toEqual(new Set());
        expect(walk.panelPosition).toBe(null);
        expect(walk.capProtectionEnabled).toBe(false);
        expect(walk.coinThreshold).toBe(320000);
        expect(walk.cowbellThreshold).toBe(32);
    });
});

describe('toolbar docking', () => {
    const toolbarOf = () => document.querySelector('[class*="TasksPanel_taskSlotCount"]');
    const chipEl = () => document.getElementById('mwi-task-reroll-walk-chip');
    const mainBtn = () => document.querySelector('.mwi-task-reroll-walk-advance');
    const oneCard = () => board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);

    beforeEach(() => {
        settings.values.tasks_rerollWalkBarPosition = 'toolbar';
    });

    test('the widget sits in the Task Board toolbar row, not on the body', async () => {
        oneCard();
        await walk.start();

        expect(chipEl().parentElement).toBe(toolbarOf());
        expect(chipEl().style.position).not.toBe('fixed');
        expect(chipEl().dataset.toolashaDocked).toBe('true');
    });

    test('toolbar mode has no panel box and wears the toolbar button classes', async () => {
        oneCard();
        await walk.start();

        const el = chipEl();
        expect(el.style.border).toBe('0px');
        expect(el.style.background).toBe('transparent');
        expect(el.style.padding).toBe('0px');
        expect(el.style.boxShadow).toBe('none');
        for (const button of [mainBtn(), el.querySelector('[class*="-gear"]')]) {
            expect(button.className).toContain('Button_button__1Fe9z Button_small__3fqC7');
        }
    });

    test('docked has no second Sort and no ✕, and the main button comes before the gear', async () => {
        oneCard();
        await walk.start();

        const el = chipEl();
        expect(el.querySelector('.mwi-task-reroll-walk-sort')).toBeNull();
        expect(el.querySelector('.mwi-task-reroll-walk-stop')).toBeNull();
        const gear = el.querySelector('[class*="-gear"]');
        expect(mainBtn().compareDocumentPosition(gear) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    test('the reroll control sits before the Merged crafting walk button, whichever arrives first', async () => {
        oneCard();
        const merged = document.createElement('button');
        merged.id = 'mwi-task-train-button';
        toolbarOf().appendChild(merged);
        await walk.start();
        expect(chipEl().nextElementSibling).toBe(merged);
    });

    test('docked it comes first in the bar at one width, so what changes beside it cannot move it', async () => {
        oneCard();
        toolbarOf().append('48 / 48 Tasks', document.createElement('button'));
        await walk.start();

        expect(toolbarOf().firstChild).toBe(chipEl());
        expect(chipEl().style.flex).toBe('0 0 auto');
        expect(chipEl().querySelector('.mwi-task-reroll-walk-advance').style.width).toBe('170px');
    });

    test('undocked keeps its own Sort and ✕, and its drawer has no Hide row', async () => {
        settings.values.tasks_rerollWalkBarPosition = 'floating';
        oneCard();
        await walk.start();

        expect(document.querySelector('.mwi-task-reroll-walk-sort')).toBeTruthy();
        expect(document.querySelector('.mwi-task-reroll-walk-stop')).toBeTruthy();
        document.querySelector('[class*="-gear"]').click();
        expect(document.querySelector('.mwi-task-reroll-walk-hide')).toBeNull();
    });

    test('the drawer hides the walk when docked, in every state, and the header 🎲 brings it back', async () => {
        oneCard();
        await walk.start();
        const gear = () => chipEl().querySelector('[class*="-gear"]');

        gear().click();
        document.querySelector('.mwi-task-reroll-walk-hide').click();
        expect(chipEl()).toBeNull();
        expect(walk.hidden).toBe(true);
        walk.toggleWidget();
        expect(chipEl()).not.toBeNull();

        walk.state = 'done';
        walk._render();
        expect(gear().style.display).toBe('');
        gear().click();
        expect(document.querySelector('.mwi-task-reroll-walk-hide')).toBeTruthy();
        // Opening the drawer redraws the bar; that redraw used to close it again a moment later
        walk._render();
        expect(walk.widget.settingsOpen).toBe(true);
        expect(document.querySelector('.mwi-task-reroll-walk-hide')).toBeTruthy();
    });

    test('the label is the action and its cost; the rest lives in the title', async () => {
        oneCard();
        await walk.start();
        walk.tally = { claimed: 0, kept: 0, rerolled: 0, trashed: 0, goldSpent: 310000, cowbellsSpent: 31 };
        walk._render();
        const long = walk._fullLabel();

        expect(long).toContain('spent');
        expect(mainBtn().textContent).toMatch(/^[▶👉] Reroll #1 — /);
        expect(mainBtn().textContent).not.toContain('(');
        expect(mainBtn().textContent).not.toContain('open the menu');
        expect(mainBtn().textContent).not.toContain('spent');
        expect(mainBtn().title).toContain(long);
        // One line, with an ellipsis rather than wrapping as the narrow-pane safety
        expect(mainBtn().style.whiteSpace).toBe('nowrap');
        expect(mainBtn().style.minWidth).toBe('0');
        expect(mainBtn().style.textOverflow).toBe('ellipsis');
    });

    test('a very long label stays a short one-line button', async () => {
        oneCard();
        await walk.start();
        walk.step = {
            ...walk.step,
            label: 'Reroll #1 — 10.0K🪙 (cheaper than 1🔔 ≈131.5K), open the menu',
        };
        walk.tally.goldSpent = 310000;
        walk.tally.cowbellsSpent = 31;
        walk._render();

        expect(mainBtn().textContent).toBe('▶ Reroll #1 — 10.0K🪙');
        expect(mainBtn().title).toContain('cheaper than 1🔔');
        expect(mainBtn().title).toContain('spent');
    });

    test('waiting reads Walking… and done reads Walk again with the summary in the title', async () => {
        oneCard();
        await walk.start();
        walk.state = 'waiting';
        walk._render();
        expect(mainBtn().textContent).toBe('⏳ Walking…');

        walk.state = 'done';
        walk._render();
        expect(mainBtn().textContent).toBe('↻ Walk again');
        expect(mainBtn().title).toContain('✓ Done');
    });

    test('a toolbar re-render rebuilds one widget in the new toolbar, never two', async () => {
        oneCard();
        await walk.start();
        const fresh = document.createElement('div');
        fresh.className = 'TasksPanel_taskSlotCount__fixture';
        toolbarOf().replaceWith(fresh);

        walk._syncWidget();
        walk._syncWidget();

        expect(document.querySelectorAll('#mwi-task-reroll-walk-chip')).toHaveLength(1);
        expect(fresh.querySelector('#mwi-task-reroll-walk-chip')).toBeTruthy();
        expect(chipText()).toContain('Reroll #1');
    });

    test('it lives inside the Task Board tab panel, so the game hides it with the board', async () => {
        oneCard();
        const panel = document.querySelector('.TasksPanel_tasksPanel__abc');
        panel.className += ' TabPanel_hidden__fixture';
        await walk.start();

        expect(panel.contains(chipEl())).toBe(true);
    });

    test('without a toolbar there is no widget', () => {
        document.body.replaceChildren();
        expect(walk._ensureWidget()).toBe(null);
    });

    test('disabling takes the widget out of the toolbar', async () => {
        oneCard();
        await walk.start();
        walk.cleanup();
        expect(chipEl()).toBe(null);
    });
});

describe('floating mode', () => {
    const chipEl = () => document.getElementById('mwi-task-reroll-walk-chip');
    const oneCard = () => board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);

    beforeEach(() => {
        settings.values.tasks_rerollWalkBarPosition = 'floating';
    });

    test('mounts outside the toolbar, draggable, with the full label', async () => {
        oneCard();
        await walk.start();

        expect(chipEl().parentElement.matches('[class*="TasksPanel_taskSlotCount"]')).toBe(false);
        expect(chipEl().dataset.toolashaDocked).toBeUndefined();
        expect(chipEl().style.border).not.toBe('0px');
        expect(chipText()).toContain('open the menu');
    });

    test('is hidden while the Task Board tab panel is hidden, and returns with it', async () => {
        oneCard();
        await walk.start();
        const panel = document.querySelector('.TasksPanel_tasksPanel__abc');

        panel.className += ' TabPanel_hidden__fixture';
        walk._syncWidget();
        expect(chipEl()).toBe(null);

        panel.className = 'TasksPanel_tasksPanel__abc';
        walk._syncWidget();
        expect(chipEl()).toBeTruthy();
    });

    test('dragged, it comes back where it was left after the board was closed', async () => {
        walk.panelPosition = { left: 40, top: 50 };
        oneCard();
        await walk.start();
        const element = chipEl();
        element.getBoundingClientRect = () => ({
            left: parseFloat(element.style.left),
            top: parseFloat(element.style.top),
        });
        const press = (type, target, x, y) =>
            target.dispatchEvent(new PointerEvent(type, { button: 0, clientX: x, clientY: y, bubbles: true }));
        press('pointerdown', element, 45, 55);
        press('pointermove', document, 205, 125);
        press('pointerup', document, 205, 125);
        expect([element.style.left, element.style.top]).toEqual(['200px', '120px']);

        const panel = document.querySelector('.TasksPanel_tasksPanel__abc');
        panel.className += ' TabPanel_hidden__fixture';
        walk._syncWidget();
        panel.className = 'TasksPanel_tasksPanel__abc';
        walk._syncWidget();

        expect(chipEl()).not.toBe(element);
        expect([chipEl().style.left, chipEl().style.top]).toEqual(['200px', '120px']);
        walk.panelPosition = null;
    });

    test('still collapses to the Walk again chip when done', async () => {
        walk.protectedHrids = new Set([MILKING]);
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();

        expect(chipText()).toBe('↻ Walk again');
        expect(chipTitle()).toContain('✓ Done');
    });

    test('switching the setting re-mounts the bar live, in both directions', async () => {
        oneCard();
        await walk.start();
        expect(chipEl().dataset.toolashaDocked).toBeUndefined();

        settings.values.tasks_rerollWalkBarPosition = 'toolbar';
        walk._removeWidget();
        walk._syncWidget();
        expect(chipEl().dataset.toolashaDocked).toBe('true');

        settings.values.tasks_rerollWalkBarPosition = 'floating';
        walk._syncWidget();
        // A changed mode is noticed even without the setting callback
        expect(document.querySelectorAll('#mwi-task-reroll-walk-chip')).toHaveLength(1);
        expect(chipEl().dataset.toolashaDocked).toBeUndefined();
    });
});

describe('the walk help without a hover', () => {
    const infoButton = () => document.querySelector('.mwi-task-reroll-walk-info');
    const infoPanel = () => document.querySelector('.mwi-task-reroll-walk-info-panel');
    const oneCard = () => board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
    /** Stub the media queries the way a phone answers them */
    const stubMedia = (matches) =>
        vi.stubGlobal('matchMedia', (query) => ({ matches: matches(query), media: query, addEventListener() {} }));
    const noHover = (query) => query === '(hover: none)';

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    test('with a hover there is no info control and the titles are all there is', async () => {
        stubMedia(() => false);
        oneCard();
        await walk.start();

        expect(infoButton()).toBeNull();
        expect(infoPanel()).toBeNull();
        expect(document.querySelector('.mwi-task-reroll-walk-sort').title).toContain('Sort the board now');
    });

    test('without a hover an info press shows the help and presses nothing else', async () => {
        stubMedia(noHover);
        sorter.sortTasks.mockClear();
        oneCard();
        await walk.start();
        const state = walk.state;
        const step = walk.step;

        expect(infoPanel().style.display).toBe('none');
        infoButton().click();

        expect(infoPanel().style.display).toBe('flex');
        expect(infoButton().getAttribute('aria-expanded')).toBe('true');
        const text = infoPanel().textContent;
        expect(text).toContain('Sort the board now');
        expect(text).toContain('Hide the walk');
        expect(text).toContain('Reroll walk: show or hide');
        expect(text).toContain('Cheapest compares');
        expect(text).toContain('red trash can');
        expect(text).toContain('A reroll costing this much or more is blocked');
        expect(text).toContain('One press, one game action');
        // No walk action, sort or game button was pressed, and the walk did not move
        expect(clicks).toEqual([]);
        expect(sorter.sortTasks).not.toHaveBeenCalled();
        expect(walk.state).toBe(state);
        expect(walk.step).toBe(step);

        infoButton().click();
        expect(infoPanel().style.display).toBe('none');
    });

    test('a tap on Sort still sorts with the info control present', async () => {
        stubMedia(noHover);
        sorter.sortTasks.mockClear();
        oneCard();
        await walk.start();

        infoButton().click();
        document.querySelector('.mwi-task-reroll-walk-sort').click();
        expect(sorter.sortTasks).toHaveBeenCalledTimes(1);
        expect(infoPanel().style.display).toBe('flex');
    });

    test('the info text and the settings drawer take turns', async () => {
        stubMedia(noHover);
        oneCard();
        await walk.start();

        infoButton().click();
        document.querySelector('.mwi-task-reroll-walk-chip-gear').click();
        expect(infoPanel().style.display).toBe('none');
        infoButton().click();
        expect(infoPanel().style.display).toBe('flex');
        expect(walk.widget.settingsOpen).toBe(false);
    });

    test('hiding the walk removes the control, and the next one starts closed', async () => {
        stubMedia(noHover);
        oneCard();
        await walk.start();
        infoButton().click();

        walk.stop();
        expect(infoButton()).toBeNull();
        expect(infoPanel()).toBeNull();
        expect(walk.widget).toBeNull();

        walk.hidden = false;
        walk._render();
        expect(infoButton()).not.toBeNull();
        expect(infoPanel().style.display).toBe('none');
    });

    test('docked in the toolbar the panel hangs under it like the settings drawer', async () => {
        stubMedia(noHover);
        settings.values.tasks_rerollWalkBarPosition = 'toolbar';
        oneCard();
        await walk.start();

        expect(infoPanel().style.position).toBe('absolute');
        expect(infoButton().className).toContain('Button_small__3fqC7');
        infoButton().click();
        expect(infoPanel().textContent).not.toContain('Sort the board now');
        expect(infoPanel().textContent).toContain('Hide the walk');
    });
});

describe('the walk buttons on a touch screen', () => {
    const oneCard = () => board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
    const buttons = (mode) =>
        [
            document.querySelector('.mwi-task-reroll-walk-advance'),
            document.querySelector('.mwi-task-reroll-walk-sort'),
            document.querySelector('.mwi-task-reroll-walk-stop'),
        ].filter((button) => mode === 'floating' || button?.matches('.mwi-task-reroll-walk-advance'));

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    for (const mode of ['floating', 'toolbar']) {
        test(`a coarse pointer gives Sort, the main button and the close a finger-sized height (${mode})`, async () => {
            vi.stubGlobal('matchMedia', (query) => ({ matches: query === '(pointer: coarse)', media: query }));
            settings.values.tasks_rerollWalkBarPosition = mode;
            oneCard();
            await walk.start();
            for (const button of buttons(mode)) expect(button.style.minHeight).toBe('32px');
        });

        test(`a fine pointer leaves them as they were (${mode})`, async () => {
            vi.stubGlobal('matchMedia', (query) => ({ matches: false, media: query }));
            settings.values.tasks_rerollWalkBarPosition = mode;
            oneCard();
            await walk.start();
            for (const button of buttons(mode)) expect(button.style.minHeight).toBe('');
        });
    }
});

describe('the info panel is sized from the viewport', () => {
    const noHover = (query) => query === '(hover: none)';
    const panel = () => document.querySelector('.mwi-task-reroll-walk-info-panel');
    let size;

    beforeEach(() => {
        size = [window.innerWidth, window.innerHeight];
        window.innerWidth = 412;
        window.innerHeight = 924;
        vi.stubGlobal('matchMedia', (query) => ({ matches: noHover(query), media: query }));
    });

    afterEach(() => {
        [window.innerWidth, window.innerHeight] = size;
        vi.unstubAllGlobals();
    });

    test('docked, it is fixed, wide, on screen and capped so it scrolls above the chat', async () => {
        settings.values.tasks_rerollWalkBarPosition = 'toolbar';
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        document.querySelector('.mwi-task-reroll-walk-info').click();

        const style = panel().style;
        expect(style.position).toBe('fixed');
        expect(style.width).toBe('340px');
        expect(parseFloat(style.left)).toBeGreaterThanOrEqual(8);
        expect(parseFloat(style.left) + 340).toBeLessThanOrEqual(412 - 8);
        expect(style.overflowY).toBe('auto');
        expect(style.maxHeight).toBe('370px');
    });

    test('floating, it stays in the widget flow with the same height cap', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        document.querySelector('.mwi-task-reroll-walk-info').click();

        expect(panel().style.position).not.toBe('fixed');
        expect(panel().style.overflowY).toBe('auto');
        expect(panel().style.maxHeight).toBe('370px');
    });
});

describe('a spend the walk cannot vouch for is never pressed', () => {
    test('an open chooser on a card whose quest cannot be read is closed, not paid', async () => {
        // The quest names the task, and the task is what the protected list is
        // keyed on. With no quest the open chooser still quotes its own prices,
        // and the plan paid them with protection never consulted.
        walk.protectedHrids = new Set([MILKING]);
        board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: null }]);

        await walk.start();

        expect(chipText()).toContain('Close the menu on #1 (unreadable)');
        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:Back']);
    });

    test('a quest that stops being readable between the plan and the press is not paid', async () => {
        board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: quest(MILKING) }]);
        await walk.start();
        expect(chipText()).toContain('Reroll #1 — 10.0K🪙');

        document.getElementById('root')._reactRootContainer.current.child.memoizedProps.characterQuest = null;

        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
    });

    test('a discard is not confirmed once the setting that offered it is switched off', async () => {
        stored.values.taskCapCoinThreshold_7 = 10000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        board([{ name: 'Milking - Cow', buttons: ['Confirm Discard'], quest: quest(MILKING) }]);
        await walk.start();
        expect(chipText()).toContain('Confirm discard #1');

        // Switched off in the main settings: nothing wakes a re-plan
        settings.values.tasks_rerollWalkTrashAtLimit = false;

        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
    });

    test('the trash can is not pressed once the setting that offered it is switched off', async () => {
        stored.values.taskCapCoinThreshold_7 = 10000;
        stored.values.taskCapCowbellThreshold_7 = 1;
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        expect(chipText()).toContain('Trash #1');

        settings.values.tasks_rerollWalkTrashAtLimit = false;

        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
    });
});

describe('the walk answers as soon as the board does', () => {
    /** Tell the walk's board watcher that something outside its widget changed */
    const mutate = () => watcher.callback([{ target: document.body }]);
    const rename = (list, slot, text) => {
        list.children[slot - 1].querySelector('[class*="RandomTask_name"]').textContent = text;
    };

    beforeEach(async () => {
        settings.values.taskSorter_sortAfterRead = true;
        sorter.sortTasks.mockReset();
        walk.isInitialized = false;
        watcher.callback = null;
        await walk.initialize();
    });

    test('a free reroll: reply, then the redraw, re-plans inside a frame', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: CHOOSER, quest: quest(MILKING) }]);
        await walk.start();
        walk.advance();
        expect(walk.state).toBe('waiting');
        const planSpy = vi.spyOn(walk, '_plan');

        emit('quests_updated');
        rename(list, 1, 'Brewing - Coffee');
        mutate();
        vi.advanceTimersByTime(20);
        expect(planSpy).toHaveBeenCalledTimes(1);
        expect(walk.state).not.toBe('waiting');
        planSpy.mockRestore();
    });

    test('the redraw before the reply does not re-plan; the reply then does', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: CHOOSER, quest: quest(MILKING) }]);
        await walk.start();
        walk.advance();
        const planSpy = vi.spyOn(walk, '_plan');

        rename(list, 1, 'Brewing - Coffee');
        mutate();
        vi.advanceTimersByTime(20);
        expect(planSpy).not.toHaveBeenCalled();

        emit('quests_updated');
        vi.advanceTimersByTime(20);
        expect(planSpy).toHaveBeenCalledTimes(1);
        planSpy.mockRestore();
    });

    test('a reply with no redraw falls back to the settle timer', async () => {
        board([{ name: 'Milking - Cow', buttons: CHOOSER, quest: quest(MILKING) }]);
        await walk.start();
        walk.advance();
        const planSpy = vi.spyOn(walk, '_plan');

        emit('quests_updated');
        mutate();
        vi.advanceTimersByTime(50);
        expect(planSpy).not.toHaveBeenCalled();
        vi.advanceTimersByTime(100);
        expect(planSpy).toHaveBeenCalledTimes(1);
        planSpy.mockRestore();
    });

    test('no reply at all still falls back to the server timer', async () => {
        board([{ name: 'Milking - Cow', buttons: CHOOSER, quest: quest(MILKING) }]);
        await walk.start();
        walk.advance();
        const planSpy = vi.spyOn(walk, '_plan');
        vi.advanceTimersByTime(2400);
        expect(planSpy).not.toHaveBeenCalled();
        vi.advanceTimersByTime(200);
        expect(planSpy).toHaveBeenCalledTimes(1);
        planSpy.mockRestore();
    });

    test('opening the chooser re-plans when the chooser appears, not after the timer', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:Reroll']);

        setButtons(list, 1, CHOOSER);
        mutate();
        vi.advanceTimersByTime(20);
        expect(chipText()).toBe('▶ Reroll #1 — free');
        // and nothing but a label was written
        expect(clicks).toEqual(['Milking - Cow:Reroll']);
    });

    test('a storm of mutations makes one re-plan', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        walk.advance();
        const planSpy = vi.spyOn(walk, '_plan');

        setButtons(list, 1, CHOOSER);
        for (let i = 0; i < 50; i++) mutate();
        vi.advanceTimersByTime(20);
        expect(planSpy).toHaveBeenCalledTimes(1);
        for (let i = 0; i < 50; i++) mutate();
        vi.advanceTimersByTime(20);
        expect(planSpy).toHaveBeenCalledTimes(1);
        planSpy.mockRestore();
    });

    test('the widget’s own writes never re-plan', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        walk.advance();
        const planSpy = vi.spyOn(walk, '_plan');

        setButtons(list, 1, CHOOSER);
        const own = walk.widget.element;
        watcher.callback([{ target: own }, { target: own.firstChild || own }]);
        vi.advanceTimersByTime(20);
        expect(planSpy).not.toHaveBeenCalled();
        planSpy.mockRestore();
    });

    test('Read: the reply with the notice gone sorts, then plans, within a frame', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const notice = unreadNotice(list);
        await walk.start();
        walk.advance();
        expect(clicks).toEqual(['Notice:Read']);
        const order = [];
        sorter.sortTasks.mockImplementation(() => order.push('sort'));
        const planSpy = vi.spyOn(walk, '_plan').mockImplementation(() => {
            order.push('plan');
            return null;
        });

        notice.remove();
        emit('quests_updated');
        vi.advanceTimersByTime(20);
        expect(order).toEqual(['sort', 'plan']);
        // the 2.5 s timer was cancelled, not left to sort a second time
        vi.advanceTimersByTime(5000);
        expect(sorter.sortTasks).toHaveBeenCalledTimes(1);
        planSpy.mockRestore();
    });

    test('Read: the notice clearing after the reply also runs the sort early', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const notice = unreadNotice(list);
        await walk.start();
        walk.advance();

        emit('quests_updated');
        vi.advanceTimersByTime(20);
        expect(sorter.sortTasks).not.toHaveBeenCalled();
        notice.remove();
        mutate();
        vi.advanceTimersByTime(20);
        expect(sorter.sortTasks).toHaveBeenCalledTimes(1);
        expect(chipText()).toContain('Reroll #1');
    });

    test('Read with no reply still sorts on the 2.5 s fallback', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const notice = unreadNotice(list);
        await walk.start();
        walk.advance();
        notice.remove();
        mutate();
        vi.advanceTimersByTime(2000);
        expect(sorter.sortTasks).not.toHaveBeenCalled();
        vi.advanceTimersByTime(600);
        expect(sorter.sortTasks).toHaveBeenCalledTimes(1);
        expect(walk.state).toBe('ready');
    });
});

describe('the first press does not wait on storage', () => {
    test('with the popup up, the first plan is drawn before the storage read resolves', async () => {
        taskRerollProtection.protection.isInitialized = true;
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const slow = vi.spyOn(walk, '_loadThresholds').mockImplementation(() => gate);

        const started = walk.start();
        expect(walk.state).toBe('ready');
        expect(chipText()).toContain('Reroll #1');
        release();
        await started;
        slow.mockRestore();
    });

    test('a threshold changed in the live popup governs that first card', async () => {
        taskRerollProtection.protection.isInitialized = true;
        taskRerollProtection.protection.coinThreshold = 10000;
        taskRerollProtection.protection.cowbellThreshold = 1;
        // The walk's own stored copy is stale and permissive; only the live copy blocks
        walk.coinThreshold = 320000;
        walk.cowbellThreshold = 32;
        board([{ name: 'Milking - Cow', buttons: ['Back', '10,000', '2'], quest: quest(MILKING, 0, 0) }]);
        const slow = vi.spyOn(walk, '_loadThresholds').mockImplementation(() => new Promise(() => {}));
        walk.start();
        expect(walk.state).toBe('ready');
        expect(walk.step.kind).toBe('back');
        slow.mockRestore();
    });

    test('without the popup the label says it is working while storage is read', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const slow = vi.spyOn(walk, '_loadThresholds').mockImplementation(() => gate);

        const started = walk.start();
        expect(walk.state).toBe('waiting');
        expect(document.querySelector('.mwi-task-reroll-walk-advance')).toBeTruthy();
        release();
        await started;
        expect(walk.state).toBe('ready');
        slow.mockRestore();
    });

    test('without the popup a game reply during the storage read does not plan under stale thresholds', async () => {
        // The reply has to reach the walk's own quests_updated handler, which initialize registers
        walk.isInitialized = false;
        watcher.callback = null;
        await walk.initialize();
        // Stale, permissive copy; the stored one the read returns blocks the 10K reroll
        walk.coinThreshold = 320000;
        walk.cowbellThreshold = 32;
        board([{ name: 'Milking - Cow', buttons: ['Back', '10,000', '2'], quest: quest(MILKING, 0, 0) }]);
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const slow = vi.spyOn(walk, '_loadThresholds').mockImplementation(async () => {
            await gate;
            walk.capProtectionEnabled = true;
            walk.coinThreshold = 10000;
            walk.cowbellThreshold = 1;
        });

        const started = walk.start();
        emit('quests_updated');
        vi.advanceTimersByTime(500);
        expect(walk.state).toBe('waiting');
        expect(walk.step).toBe(null);
        release();
        await started;
        expect(walk.state).toBe('ready');
        expect(walk.step.kind).toBe('back');
        slow.mockRestore();
    });

    test('a start stopped during the background read never re-arms', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const slow = vi.spyOn(walk, '_loadThresholds').mockImplementation(() => gate);

        const started = walk.start();
        walk.stop();
        release();
        await started;
        expect(walk.state).toBe('idle');
        expect(walk.step).toBe(null);
        slow.mockRestore();
    });
});

// ---------------------------------------------------------------------------
// A finished walk shows the next step; Purple's Gift is a step
// ---------------------------------------------------------------------------

describe("a finished walk re-arms itself, and Purple's Gift is claimed as a step", () => {
    const FISHING = '/actions/fishing/shrimp';
    const CLAIM = ['Claim Reward'];
    const mutate = () => watcher.callback([{ target: document.body }]);
    const DISABLED = 'Button_button__1Fe9z Button_secondary__1wAfX Button_fullWidth__17pVU Button_disabled__wCyIq';
    const ENABLED = 'Button_button__1Fe9z Button_secondary__1wAfX Button_fullWidth__17pVU';

    /**
     * Put Purple's Gift on the panel, with a React handler behind its Claim button.
     * @returns {{card: HTMLElement, button: HTMLElement, onClick: Function}}
     */
    function addGift(points, enabled) {
        const panel = document.querySelector('[class*="TasksPanel_tasksPanel"]');
        const card = document.createElement('div');
        card.className = 'TasksPanel_purplesGift__fixture';
        const text = document.createElement('span');
        text.textContent = `Purple's Gift: ${points} / 50 Task Points`;
        const button = document.createElement('button');
        button.textContent = 'Claim';
        button.className = enabled ? ENABLED : DISABLED;
        button.disabled = !enabled;
        record(button, 'Gift', 'Claim');
        card.append(text, button);
        panel.appendChild(card);
        const onClick = vi.fn();
        const fiber = { stateNode: button, memoizedProps: { onClick }, return: null, child: null, sibling: null };
        const rootFiber = document.getElementById('root')._reactRootContainer.current;
        let last = rootFiber.child;
        if (!last) rootFiber.child = fiber;
        else {
            while (last.sibling) last = last.sibling;
            last.sibling = fiber;
        }
        return { card, button, onClick, text };
    }
    /** The game answers the gift claim: points drop and the button greys out */
    const answerGift = (gift) => {
        gift.text.textContent = "Purple's Gift: 0 / 50 Task Points";
        gift.button.className = DISABLED;
        gift.button.disabled = true;
    };
    const removeCard = (list, slot) => list.children[slot - 1].remove();

    beforeEach(async () => {
        walk.isInitialized = false;
        watcher.callback = null;
        walk.priorSummary = '';
        walk.pendingGift = null;
        walk.giftWaits = 0;
        walk.manualFor = new Set();
        await walk.initialize();
        walk.protectedHrids = new Set([MILKING]);
    });

    const finished = async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        expect(chipText()).toBe('↻ Walk again');
        return list;
    };

    test('done with nothing to do stays Walk again, however often the board redraws', async () => {
        await finished();
        const planSpy = vi.spyOn(walk, '_plan');
        mutate();
        mutate();
        mutate();
        await flush();
        // One look at the board, then the unchanged board is not looked at again
        expect(planSpy).toHaveBeenCalledTimes(1);
        expect(walk.state).toBe('done');
        expect(chipText()).toBe('↻ Walk again');
        expect(clicks).toEqual([]);
        planSpy.mockRestore();
    });

    test('the look at the board leaves the finished walk exactly as it was', async () => {
        await finished();
        const before = { tally: { ...walk.tally }, summary: walk.summary, index: walk.index, message: walk.message };
        mutate();
        await flush();
        expect(walk.tally).toEqual(before.tally);
        expect(walk.summary).toBe(before.summary);
        expect(walk.index).toBe(before.index);
        expect(walk.message).toBe(before.message);
        expect(walk.walkBegun).toBe(false);
        expect(walk.manualFor.size).toBe(0);
    });

    test('an unread notice arriving shows the Read step with no click', async () => {
        const list = await finished();
        unreadNotice(list);
        mutate();
        await flush();

        expect(chipText()).toBe('▶ Read unread tasks');
        expect(walk.state).toBe('ready');
        expect(clicks).toEqual([]);
    });

    test('a task that becomes claimable shows the Claim step with no click', async () => {
        const list = await finished();
        setButtons(list, 1, CLAIM);
        mutate();
        await flush();

        expect(chipText()).toBe('▶ Claim: Milking - Cow');
        expect(clicks).toEqual([]);
    });

    test('a new task that needs a reroll shows the Reroll step', async () => {
        const list = await finished();
        walk.protectedHrids = new Set();
        list.children[0].querySelector('[class*="RandomTask_name"]').textContent = 'Fishing - Shrimp';
        mutate();
        await flush();

        expect(chipText()).toContain('Reroll #1');
        expect(clicks).toEqual([]);
    });

    test('the last walk summary stays readable until the new walk ends', async () => {
        const list = await finished();
        const last = walk.summary;
        expect(last).toContain('1 kept');
        setButtons(list, 1, CLAIM);
        mutate();
        await flush();

        expect(walk.priorSummary).toBe(last);
        expect(chipTitle()).toContain(`Last walk: ${last}`);

        // Walk it through: claim, then the new walk's own account replaces the old one
        walk.advance();
        removeCard(list, 1);
        vi.advanceTimersByTime(3000);
        pressClosingSort();
        expect(walk.state).toBe('done');
        expect(walk.priorSummary).toBe('');
        expect(chipTitle()).toContain('1 claimed');
    });

    test('a walk put away with the x is not started again', async () => {
        const list = await finished();
        document.querySelector('.mwi-task-reroll-walk-stop').click();
        expect(walk.state).toBe('idle');
        unreadNotice(list);
        mutate();
        await flush();

        expect(walk.state).toBe('idle');
        expect(walk.step).toBe(null);
        expect(document.getElementById('mwi-task-reroll-walk-chip')).toBe(null);
    });

    test('a walk that is ready, waiting or stopped is never restarted by the board changing', async () => {
        const list = board([{ name: 'Fishing - Shrimp', buttons: CLAIM, quest: quest(FISHING) }]);
        await walk.start();
        expect(walk.state).toBe('ready');
        const startSpy = vi.spyOn(walk, 'start');
        unreadNotice(list);
        mutate();
        await flush();
        walk.advance();
        expect(walk.state).toBe('waiting');
        mutate();
        walk.state = 'stopped';
        mutate();
        expect(startSpy).not.toHaveBeenCalled();
        startSpy.mockRestore();
    });

    test('a restart racing cleanup stands down', async () => {
        const list = await finished();
        unreadNotice(list);
        mutate();
        // The start is awaiting its thresholds: the character switches before it resumes
        expect(walk.state).toBe('waiting');
        walk.cleanup();
        await flush();

        expect(walk.state).toBe('idle');
        expect(walk.step).toBe(null);
        expect(document.getElementById('mwi-task-reroll-walk-chip')).toBe(null);
    });

    test('an enabled gift is claimed after the task claims, one press each', async () => {
        const list = board([
            { name: 'Fishing - Shrimp', buttons: CLAIM, quest: quest(FISHING) },
            { name: 'Brewing - Coffee', buttons: CLAIM, quest: quest(KEEPER) },
        ]);
        const gift = addGift(50, true);
        await walk.start();

        expect(chipText()).toBe('▶ Claim: Fishing - Shrimp');
        walk.advance();
        removeCard(list, 1);
        vi.advanceTimersByTime(3000);
        expect(chipText()).toBe('▶ Claim: Brewing - Coffee');
        walk.advance();
        removeCard(list, 1);
        vi.advanceTimersByTime(3000);

        // Both task claims done; the gift is its own press
        expect(chipText()).toBe("▶ Claim Purple's Gift");
        expect(gift.onClick).not.toHaveBeenCalled();
        walk.advance();
        // Pressed in the next task, after the walk's own click handler has returned
        expect(gift.onClick).not.toHaveBeenCalled();
        vi.advanceTimersByTime(0);
        expect(gift.onClick).toHaveBeenCalledTimes(1);
        expect(clicks).toEqual(['Fishing - Shrimp:Claim Reward', 'Brewing - Coffee:Claim Reward']);
        expect(walk.state).toBe('waiting');

        // Pressing again while the game has not answered does nothing
        walk.advance();
        expect(gift.onClick).toHaveBeenCalledTimes(1);

        answerGift(gift);
        mutate();
        vi.advanceTimersByTime(3000);
        expect(walk.tally.gifts).toBe(1);
        pressClosingSort();
        expect(walk.state).toBe('done');
        expect(chipTitle()).toContain('2 claimed, 1 gift claimed');
    });

    test('a gift below 50 points offers no step', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        addGift(16, false);
        await walk.start();
        expect(chipText()).toBe('↻ Walk again');
        expect(walk.tally.gifts).toBe(0);
    });

    test('a gift whose button only wears the disabled class is not claimable either', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const gift = addGift(16, false);
        gift.button.disabled = false;
        await walk.start();
        expect(chipText()).toBe('↻ Walk again');
    });

    test('a gift at exactly 50 of 50 is claimable, found by its class and not its words', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const gift = addGift(50, true);
        gift.text.textContent = '紫色礼物: 50 / 50';
        gift.button.textContent = '领取';
        await walk.start();
        expect(chipText()).toBe("▶ Claim Purple's Gift");
    });

    test('a gift the game ignores is handed to the player, highlighted, and counted only when it lands', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const gift = addGift(50, true);
        await walk.start();
        walk.advance();
        vi.advanceTimersByTime(0);
        expect(gift.onClick).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(10000);
        expect(chipText()).toBe("👉 Press the highlighted Claim button on Purple's Gift");
        expect(walk.tally.gifts).toBe(0);
        expect(gift.button.style.outline).toContain('3px');

        // The chip clicks nothing on the manual fallback
        walk.advance();
        expect(gift.onClick).toHaveBeenCalledTimes(1);
        expect(clicks).toEqual([]);

        gift.button.click();
        walk._manualPressed();
        answerGift(gift);
        mutate();
        vi.advanceTimersByTime(3000);
        expect(walk.tally.gifts).toBe(1);
        expect(walk.state).toBe('done');
    });

    test('a gift that becomes claimable after a finished walk shows its step with no press', async () => {
        await finished();
        const gift = addGift(50, true);
        mutate();
        await flush();

        expect(chipText()).toBe("▶ Claim Purple's Gift");
        expect(gift.onClick).not.toHaveBeenCalled();
        expect(clicks).toEqual([]);
    });

    test('a task claim and the gift are two presses, never one', async () => {
        board([{ name: 'Fishing - Shrimp', buttons: CLAIM, quest: quest(FISHING) }]);
        const gift = addGift(50, true);
        await walk.start();
        walk.advance();

        expect(clicks).toEqual(['Fishing - Shrimp:Claim Reward']);
        expect(gift.onClick).not.toHaveBeenCalled();
    });

    test('a gift claim stopped before its press runs is never pressed', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const gift = addGift(50, true);
        await walk.start();
        expect(chipText()).toBe("▶ Claim Purple's Gift");
        walk.advance();
        walk.stop();
        vi.advanceTimersByTime(0);
        expect(gift.onClick).not.toHaveBeenCalled();
    });

    test('a gift claim whose button greyed out before its press runs is not pressed', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const gift = addGift(50, true);
        await walk.start();
        walk.advance();
        // Claimed by hand in the same moment: the live button is disabled when the press would run
        answerGift(gift);
        vi.advanceTimersByTime(0);
        expect(gift.onClick).not.toHaveBeenCalled();
    });

    test('taking a task off the protected list wakes a finished walk with nothing on the board moving', async () => {
        await finished();
        mutate();
        await flush();
        expect(chipText()).toBe('↻ Walk again');

        // The shield popup unprotects the task: the board is the same, the rules are not
        walk.protectedHrids = new Set();
        mutate();
        await flush();

        expect(walk.state).toBe('ready');
        expect(chipText()).toContain('#1');
        expect(clicks).toEqual([]);
    });

    test('a card the walk retired over the cap is not offered again when it re-arms', async () => {
        settings.values.tasks_rerollWalkTrashAtLimit = false;
        taskRerollProtection.protection.isInitialized = true;
        taskRerollProtection.protection.coinThreshold = 20000;
        taskRerollProtection.protection.cowbellThreshold = 1;
        walk.protectedHrids = new Set();
        // The ladder predicts 10K for a never-rerolled task; its open chooser quoted 40K, over the cap
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', 'Pay 40,000'], quest: quest(MILKING) }]);
        await walk.start();
        expect(chipText()).toContain('Close the menu on #1');
        walk.advance();
        setButtons(list, 1, AT_REST);
        vi.advanceTimersByTime(500);
        await flush();
        expect(chipText()).toBe('↻ Walk again');

        // Something unrelated on the board moves: the quote still keeps #1 retired
        addGift(16, false);
        mutate();
        await flush();

        expect(chipText()).toBe('↻ Walk again');
        expect(walk.state).toBe('done');
    });
});

describe('the board watcher off the Tasks page', () => {
    beforeEach(async () => {
        walk.isInitialized = false;
        watcher.callback = null;
        walk.summary = '';
        walk.priorSummary = '';
        document.body.replaceChildren();
        await walk.initialize();
    });

    test('a batch elsewhere (a combat tick) does not search the page for the task list', () => {
        const bars = document.createElement('div');
        bars.className = 'CombatUnit_combatUnit__x';
        document.body.appendChild(bars);
        const search = vi.spyOn(document, 'querySelector');
        const sync = vi.spyOn(walk, '_syncWidget');
        try {
            for (let i = 0; i < 5; i++) {
                const hp = document.createTextNode(String(i));
                watcher.callback([
                    { type: 'childList', target: bars, addedNodes: [hp], removedNodes: [] },
                    { type: 'attributes', target: bars, addedNodes: [], removedNodes: [] },
                ]);
            }
            expect(sync).not.toHaveBeenCalled();
            expect(
                search.mock.calls.filter(([selector]) => selector === '[class*="TasksPanel_taskList"]')
            ).toHaveLength(0);
        } finally {
            search.mockRestore();
            sync.mockRestore();
        }
    });

    test('the task list arriving, or a class that makes one, still brings the widget up', () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const panel = list.parentElement;
        watcher.callback([{ type: 'childList', target: document.body, addedNodes: [panel], removedNodes: [] }]);
        expect(chipText()).toBe('▶ Reroll walk');

        // Gone again, then an existing element takes the list's class
        document.body.replaceChildren();
        watcher.callback([{ type: 'childList', target: document.body, addedNodes: [], removedNodes: [panel] }]);
        expect(document.getElementById('mwi-task-reroll-walk-chip')).toBeNull();
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const reclassed = document.querySelector('[class*="TasksPanel_taskList"]');
        watcher.callback([{ type: 'attributes', target: reclassed, addedNodes: [], removedNodes: [] }]);
        expect(chipText()).toBe('▶ Reroll walk');
    });

    test('a readout left from a walk is still cleared by the next batch, as before', () => {
        walk.summary = 'Rerolled 3';
        watcher.callback([{ type: 'childList', target: document.body, addedNodes: [], removedNodes: [] }]);
        expect(walk.summary).toBe('');
    });
});

describe('a task 75% or more done is never rerolled or discarded', () => {
    const progressed = (currentCount, goalCount, actionHrid = MILKING) => ({
        ...quest(actionHrid),
        currentCount,
        goalCount,
    });
    const atCap = () => {
        stored.values.taskCapCoinThreshold_7 = 10000;
        stored.values.taskCapCowbellThreshold_7 = 1;
    };
    const oneCard = async (q, buttons = AT_REST) => {
        const list = board([{ name: 'Milking - Cow', buttons, quest: q }]);
        await walk.start();
        return list;
    };

    test.each([
        [299, 400, false],
        [300, 400, true],
        [3, 4, true],
        [399, 400, true],
        [0, 0, false],
        [5, 0, false],
        [5, undefined, false],
    ])('%s of %s done counts as nearly done: %s', (current, goal, nearly) => {
        expect(isNearlyDone({ currentCount: current, goalCount: goal })).toBe(nearly);
    });

    test('the walk moves past it, offers the next card, and says why in the summary', async () => {
        const list = board([
            { name: 'Milking - Cow', buttons: AT_REST, quest: progressed(300, 400) },
            { name: 'Milking - Cow', buttons: AT_REST, quest: progressed(299, 400) },
        ]);
        await walk.start();

        expect(chipText()).toContain('Reroll #2');
        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:Reroll']);
        expect(walk.tally).toMatchObject({ kept: 1, nearlyDone: 1 });
        expect(list).toBeTruthy();
    });

    test('a board of nothing else ends without a press', async () => {
        await oneCard(progressed(3, 4));
        expect(chipText()).toBe('↻ Walk again');
        expect(chipTitle()).toContain('1 kept (1 nearly done), 0 rerolled, 0 trashed');
        expect(clicks).toEqual([]);
    });

    test('is not discarded at the cap', async () => {
        atCap();
        await oneCard(progressed(3, 4));
        expect(chipText()).not.toContain('Trash');
        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
    });

    test('its MooPass free reroll is left alone, the menu shut or open', async () => {
        mooPass.buffs = [{}];
        atCap();
        await oneCard({ ...progressed(3, 4), mooPassRerollCount: 0 });
        expect(chipText()).toBe('↻ Walk again');
        walk.stop();
        walk.hidden = false;

        await oneCard({ ...progressed(3, 4), mooPassRerollCount: 0 }, ['Back', 'MooPass Free Reroll']);
        expect(chipText()).toBe('▶ Close the menu on #1 (nearly done)');
        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:Back']);
    });

    test('an open paid chooser and an open discard confirm are only closed', async () => {
        await oneCard(progressed(3, 4), ['Back', '10,000', '1']);
        expect(chipText()).toBe('▶ Close the menu on #1 (nearly done)');
        walk.stop();
        walk.hidden = false;

        atCap();
        await oneCard(progressed(3, 4), ['Back', 'Confirm Discard']);
        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:Back']);
    });

    test.each([
        ['open', AT_REST, false],
        ['pay', ['Back', '10,000'], false],
        ['trash', AT_REST, true],
        ['confirmDiscard', ['Confirm Discard'], true],
    ])('a %s step planned at 74%% presses nothing once progress reaches 75%%', async (kind, buttons, capped) => {
        if (capped) atCap();
        const q = progressed(299, 400);
        await oneCard(q, buttons);
        expect(walk.step.kind).toBe(kind);

        q.currentCount = 300;
        expect(walk.advance()).toBe(false);
        expect(clicks).toEqual([]);
        // Planned again: nothing left but closing an open menu
        expect([undefined, 'back']).toContain(walk.step?.kind);
    });

    test('an armed manual step is withdrawn when the game reports the progress', async () => {
        const q = progressed(299, 400);
        const list = board([{ name: 'Milking - Cow', buttons: ['Back', '10,000'], quest: q }]);
        walk.cleanup();
        await walk.initialize();
        await walk.start();
        walk.manualFor.add([q.id, 0, 0, 0].join(':'));
        walk._replan();
        expect(walk.step).toMatchObject({ kind: 'pay', manual: true });

        q.currentCount = 300;
        emit('quests_updated', { endCharacterQuests: [q] });
        vi.advanceTimersByTime(200);

        expect(walk.step?.kind).toBe('back');
        expect(chipText()).not.toContain('highlighted');
        expect(list.querySelector('button[style*="outline"]')).toBeNull();
        walk.cleanup();
    });
});

describe('a card that cannot be pressed', () => {
    const STEW = '/actions/cooking/stew';
    const TEA = '/actions/brewing/coffee';
    const buttonOf = (list, slot, label) =>
        [...list.children[slot - 1].querySelectorAll('button')].find((button) => button.textContent === label);
    const held = (coins, cowbells) => [
        { itemHrid: '/items/coin', itemLocationHrid: '/item_locations/inventory', count: coins },
        { itemHrid: '/items/cowbell', itemLocationHrid: '/item_locations/inventory', count: cowbells },
    ];

    test('a greyed-out reroll button is passed over with no press, and named when the walk ends', async () => {
        const list = board([
            { name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) },
            { name: 'Cooking - Stew', buttons: AT_REST, quest: quest(STEW) },
        ]);
        buttonOf(list, 1, 'Reroll').disabled = true;
        await walk.start();
        vi.advanceTimersByTime(1000);
        expect(walk.state).toBe('ready');
        expect(chipText()).toContain('Reroll #2');
        expect(clicks).toEqual([]);

        // The second card is protected after all, so the walk ends there
        walk.protectedHrids = new Set([STEW]);
        taskRerollProtection.protection.protectedHrids = new Set([STEW]);
        walk._replan();
        expect(walk.state).toBe('done');
        // The floating panel has the room for the reason, and no line of its own
        expect(chipText()).toBe('↻ Walk again (1 skipped: reroll button is greyed out)');
        expect(skipLine()).toBeNull();
        expect(chipTitle()).toContain('skipped #1 Milking - Cow (reroll button is greyed out)');
        expect(clicks).toEqual([]);
    });

    test('a button greyed out only for a redraw is waited for, not passed over', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const button = buttonOf(list, 1, 'Reroll');
        button.className = 'Button_button__1Fe9z Button_disabled__wCyIq';
        await walk.start();
        expect(walk.state).toBe('waiting');
        button.className = 'Button_button__1Fe9z';
        vi.advanceTimersByTime(200);
        expect(chipText()).toContain('Reroll #1');
    });

    test('a board of nothing but unpressable cards ends once and says so, without looping', async () => {
        board([
            { name: 'Milking - Cow', buttons: ['Go', ''], quest: quest(MILKING) },
            { name: 'Milking - Cow', buttons: ['Go', ''], quest: quest(MILKING) },
            { name: 'Cooking - Stew', buttons: ['Go', ''], quest: quest(STEW) },
        ]);
        await walk.start();
        vi.advanceTimersByTime(60_000);
        expect(walk.state).toBe('stopped');
        expect(walk.message).toContain('No card on the board could be pressed');
        expect(walk.message).toContain('#1 Milking - Cow (no reroll button), #2 Milking - Cow (no reroll button)');
        expect(walk.tally.skipped).toHaveLength(3);
        expect(clicks).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
    });

    test('a menu with nothing to press is closed by one press, then the walk goes on', async () => {
        const list = board([
            { name: 'Milking - Cow', buttons: ['Back', '10,000', '1'], quest: quest(MILKING) },
            { name: 'Cooking - Stew', buttons: AT_REST, quest: quest(STEW) },
        ]);
        for (const label of ['10,000', '1']) buttonOf(list, 1, label).disabled = true;
        purse.inventory = held(1_000_000, 0);
        await walk.start();
        vi.advanceTimersByTime(5000);
        expect(chipText()).toContain('Close the menu on #1');
        walk.advance();
        expect(clicks).toEqual(['Milking - Cow:Back']);
        setButtons(list, 1, AT_REST);
        vi.advanceTimersByTime(200);
        // Not opened a second time, though its price would have allowed it
        expect(chipText()).toContain('Reroll #2');
        expect(walk.tally.skipped).toEqual([{ slot: 1, name: 'Milking - Cow', reason: 'no reroll can be pressed' }]);
    });

    test('a Reroll button whose menu never opens is given up after a few presses', async () => {
        board([
            { name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) },
            { name: 'Cooking - Stew', buttons: AT_REST, quest: quest(STEW) },
        ]);
        await walk.start();
        for (let i = 0; i < 3; i++) {
            expect(chipText()).toContain('Reroll #1');
            walk.advance();
            vi.advanceTimersByTime(200);
        }
        expect(clicks).toHaveLength(3);
        expect(chipText()).toContain('Reroll #2');
        expect(walk.tally.skipped[0].reason).toBe('its menu did not open');
    });

    test('a task at its cap with no discard button is passed over', async () => {
        board([
            { name: 'Milking - Cow', buttons: ['Go', 'Reroll'], quest: quest(MILKING, 9, 9) },
            { name: 'Cooking - Stew', buttons: AT_REST, quest: quest(STEW) },
        ]);
        await walk.start();
        vi.advanceTimersByTime(1000);
        expect(chipText()).toContain('Reroll #2');
        expect(walk.tally.skipped[0].reason).toBe('no discard button');
    });

    test('no coins or cowbells for any card left stops at once, rather than walking every card', async () => {
        const list = board([
            { name: 'Milking - Cow', buttons: ['Back', '10,000', '1'], quest: quest(MILKING) },
            { name: 'Cooking - Stew', buttons: AT_REST, quest: quest(STEW) },
            { name: 'Brewing - Coffee', buttons: AT_REST, quest: quest(TEA) },
        ]);
        for (const label of ['10,000', '1']) buttonOf(list, 1, label).disabled = true;
        purse.inventory = held(9_999, 0);
        await walk.start();
        vi.advanceTimersByTime(5000);
        expect(walk.state).toBe('stopped');
        expect(walk.message).toContain('Not enough coins or cowbells');
        expect(walk.tally.skipped).toBeUndefined();
        expect(clicks).toEqual([]);
    });

    test('a disconnect stops at once, mid-walk, and presses nothing', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        connection.state = 'disconnected';
        walk.advance();
        expect(clicks).toEqual([]);
        expect(walk.state).toBe('stopped');
        expect(walk.message).toContain('disconnected');
    });

    test('looking for new work after the walk does not add to what it skipped', async () => {
        const list = board([
            { name: 'Milking - Cow', buttons: ['Go', ''], quest: quest(MILKING) },
            { name: 'Cooking - Stew', buttons: AT_REST, quest: quest(STEW) },
        ]);
        purse.inventory = held(1_000_000, 0);
        await walk.start();
        vi.advanceTimersByTime(1000);
        walk.protectedHrids = new Set([STEW]);
        taskRerollProtection.protection.protectedHrids = new Set([STEW]);
        walk._replan();
        expect(walk.state).toBe('done');
        // Another card loses its button and its protection: still nothing the walk could press
        walk.protectedHrids = new Set();
        taskRerollProtection.protection.protectedHrids = new Set();
        setButtons(list, 2, ['Go', '']);
        for (let i = 0; i < 6; i++) expect(walk._boardHasWork()).toBe(false);
        expect(walk.tally.skipped).toHaveLength(1);
        expect(walk.unpressable.size).toBe(1);
        expect(walk._doneLabel()).toBe('↻ Walk again (1 skipped: no reroll button)');
        // Too many reasons for the chip: the count alone, and the hover names each
        walk.tally.skipped.push({ slot: 2, name: 'Cooking - Stew', reason: 'reroll button is greyed out' });
        walk.tally.skipped.push({ slot: 3, name: 'Brewing - Tea', reason: 'its menu did not open' });
        expect(walk._doneLabel()).toBe('↻ Walk again (3 skipped)');
    });

    test('a new walk looks at a skipped card again', async () => {
        const list = board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        const button = buttonOf(list, 1, 'Reroll');
        button.disabled = true;
        await walk.start();
        vi.advanceTimersByTime(1000);
        expect(walk.state).toBe('stopped');
        button.disabled = false;
        await walk.start();
        expect(chipText()).toContain('Reroll #1');
    });

    // The docked button is 170 px with its label centred, so a reason in it is cut at both ends
    describe('docked in the toolbar', () => {
        const skipAll = async (count) => {
            settings.values.tasks_rerollWalkBarPosition = 'toolbar';
            const specs = Array.from({ length: count }, () => ({
                name: 'Milking - Cow',
                buttons: AT_REST,
                quest: quest(MILKING),
            }));
            const list = board(specs);
            for (let i = 1; i <= count; i++) buttonOf(list, i, 'Reroll').disabled = true;
            await walk.start();
            vi.advanceTimersByTime(5000);
            expect(walk.state).toBe('stopped');
            return list;
        };

        test('the button holds a count and a line under the toolbar says why, until pressed away', async () => {
            await skipAll(3);
            expect(chipText()).toBe('⚠ Stopped · 3 skipped');
            expect(skipLine().textContent).toBe('Skipped 3 cards: reroll button is greyed out');
            expect(skipLine().previousElementSibling.className).toContain('TasksPanel_taskSlotCount');
            skipLine().click();
            walk._render();
            expect(skipLine()).toBeNull();
        });

        test('the finished label counts, and several reasons are each counted on the line', async () => {
            await skipAll(1);
            walk.state = 'done';
            walk.message = '';
            walk.tally.skipped.push({ slot: 2, name: 'Cooking - Stew', reason: 'its menu did not open' });
            walk._render();
            expect(walk.chipLabel()).toBe('↻ Again · 2 skipped');
            expect(skipLine().textContent).toBe(
                'Skipped 2 cards: reroll button is greyed out (1), its menu did not open (1)'
            );
        });

        test('the next walk, and turning the walk off, take the line away', async () => {
            const list = await skipAll(1);
            expect(skipLine()).not.toBeNull();
            buttonOf(list, 1, 'Reroll').disabled = false;
            await walk.start();
            expect(skipLine()).toBeNull();

            buttonOf(list, 1, 'Reroll').disabled = true;
            walk._replan();
            vi.advanceTimersByTime(5000);
            walk.disable();
            expect(skipLine()).toBeNull();
        });
    });
});

describe('the docked info panel follows its button', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    test('moves with a scroll', async () => {
        vi.stubGlobal('matchMedia', (query) => ({ matches: query === '(hover: none)', media: query }));
        settings.values.tasks_rerollWalkBarPosition = 'toolbar';
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        await walk.start();
        const { button, panel } = walk.widget.info;
        const place = (top) => (button.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 10, right: 30 }));
        place(100);
        button.click();
        expect(panel.style.top).toBe('124px');
        place(60);
        document.dispatchEvent(new Event('scroll'));
        expect(panel.style.top).toBe('84px');
        button.click();
        place(10);
        document.dispatchEvent(new Event('scroll'));
        expect(panel.style.top).toBe('84px');
    });
});

/** A held Enter clicks again on every repeat unless the keydown is prevented. @returns {boolean} */
const heldEnterStopped = (el) =>
    !el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }));

describe('the walk button takes one press per press', () => {
    test('a held Enter does not press it again', async () => {
        board([{ name: 'Milking - Cow', buttons: AT_REST, quest: quest(MILKING) }]);
        walk._render();
        const main = document.querySelector('.mwi-task-reroll-walk-advance');
        expect(heldEnterStopped(main)).toBe(true);
    });
});
