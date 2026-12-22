/** @vitest-environment happy-dom
 *
 * A free reroll replaces a task and raises neither paid count.
 *
 * The record of a task is found from its card by what the task is (its monster or action and its goal), and
 * the tracker refreshed that description only when a paid count went up. A task paid for twice and then
 * swapped by a free reroll kept describing the task it had been, so its card matched nothing and the spend
 * line, "Reroll spent: 20K", disappeared from a task that had cost exactly that.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const wsMock = vi.hoisted(() => ({ handlers: new Map() }));
const stored = vi.hoisted(() => ({}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, onSettingChange: () => {}, COLOR_TEXT_SECONDARY: '#888' },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'c1',
        getInitClientData: () => ({}),
        characterData: null,
        characterQuests: [],
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler) => wsMock.handlers.set(event, handler),
        off: (event, handler) => {
            if (wsMock.handlers.get(event) === handler) wsMock.handlers.delete(event);
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../utils/character-key.js', () => ({
    characterKey: (base) => `${base}_c1`,
    readScoped: async () => null,
    writeScoped: async () => true,
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key) => ({ found: key in stored, value: stored[key] }),
        get: async (key) => stored[key] ?? null,
        set: async (key, value) => {
            stored[key] = value;
            return true;
        },
    },
}));
vi.mock('../../utils/sync-merge-registry.js', () => ({
    registerSyncMerge: () => {},
    registerSyncRetention: () => {},
    onSyncPullApplied: () => () => {},
    retentionKeepsLocal: () => false,
}));
vi.mock('../../utils/dom.js', () => ({ addStyles: () => {} }));

const { default: tracker } = await import('./task-reroll-tracker.js');
const { default: dataManager } = await import('../../core/data-manager.js');

/**
 * @param {string} name - The card's task name
 * @param {number} goal - Its goal
 * @returns {Element} A task card
 */
function card(name, goal) {
    const el = document.createElement('div');
    el.innerHTML = `<div class="RandomTask_name__x">${name}</div><div>Progress: 0 / ${goal}</div>`;
    return el;
}

/**
 * Deliver a quests_updated message the way the socket does.
 * @param {Array<Object>} quests - The rows
 */
function deliver(quests) {
    wsMock.handlers.get('quests_updated')({ endCharacterQuests: quests });
}

beforeEach(async () => {
    tracker.disable();
    wsMock.handlers.clear();
    for (const key of Object.keys(stored)) delete stored[key];
    await tracker.initialize();
    // The cleanup pass is a coin flip on every message
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
});

describe('a task replaced by a free reroll', () => {
    test('is found from its new card, with the spend it had cost', () => {
        deliver([
            {
                id: 5,
                actionHrid: '/actions/milking/cow',
                goalCount: 100,
                coinRerollCount: 2,
                cowbellRerollCount: 0,
            },
        ]);
        expect(tracker.getTaskIdFromElement(card('Milking - Cow', 100), new Set())).toBe(5);

        // MooPass free reroll: same id, a different task, the paid counts untouched
        deliver([
            {
                id: 5,
                actionHrid: '/actions/foraging/egg',
                goalCount: 250,
                coinRerollCount: 2,
                cowbellRerollCount: 0,
            },
        ]);

        expect(tracker.getTaskIdFromElement(card('Foraging - Egg', 250), new Set())).toBe(5);
        expect(tracker.getTaskIdFromElement(card('Milking - Cow', 100), new Set())).toBeNull();
        expect(tracker.taskRerollData.get(5)).toMatchObject({ coinRerollCount: 2, goalCount: 250 });
    });

    test('a row that names no task does not blank the description', () => {
        deliver([{ id: 6, actionHrid: '/actions/milking/cow', goalCount: 100, coinRerollCount: 1 }]);

        // A partial row for the same task: no action, no goal, nothing raised
        deliver([{ id: 6, status: '/quest_status/in_progress' }]);

        expect(tracker.taskRerollData.get(6)).toMatchObject({
            actionHrid: '/actions/milking/cow',
            goalCount: 100,
            coinRerollCount: 1,
        });
    });

    test('keeps its new name when the tracker is switched off and on again', async () => {
        const cow = { id: 7, actionHrid: '/actions/milking/cow', goalCount: 100, coinRerollCount: 0 };
        const egg = { id: 7, actionHrid: '/actions/foraging/egg', goalCount: 250, coinRerollCount: 1 };
        // What login sent stays as it was; the live list moves with each message
        dataManager.characterData = { characterQuests: [cow] };
        dataManager.characterQuests = [egg];
        try {
            deliver([egg]);
            tracker.disable();
            await tracker.initialize();
            expect(tracker.taskRerollData.get(7)).toMatchObject({ actionHrid: egg.actionHrid, goalCount: 250 });
            expect(tracker.getTaskIdFromElement(card('Foraging - Egg', 250), new Set())).toBe(7);
        } finally {
            dataManager.characterData = null;
            dataManager.characterQuests = [];
        }
    });
});

describe('a card the game reuses for another task', () => {
    const line = (el) => el.querySelector('.mwi-reroll-cost-display');
    const retarget = (el, name, goal) => {
        el.querySelector('[class*="RandomTask_name"]').textContent = name;
        el.children[el.children.length - 1].textContent = `Progress: 0 / ${goal}`;
    };

    test('stops showing the previous task spend, and shows it again for a recorded task', () => {
        deliver([{ id: 8, actionHrid: '/actions/milking/cow', goalCount: 100, coinRerollCount: 2 }]);
        const el = card('Milking - Cow', 100);
        tracker.updateTaskDisplay(el, new Set());
        expect(line(el).style.visibility).toBe('visible');
        expect(line(el).textContent).toContain('30');

        retarget(el, 'Foraging - Egg', 250);
        tracker.updateTaskDisplay(el, new Set());
        expect(line(el).style.visibility).toBe('hidden');

        retarget(el, 'Milking - Cow', 100);
        tracker.updateTaskDisplay(el, new Set());
        expect(line(el).style.visibility).toBe('visible');
    });

    test('takes its line with it when the tracker is switched off', () => {
        deliver([{ id: 9, actionHrid: '/actions/milking/cow', goalCount: 100, coinRerollCount: 1 }]);
        const el = card('Milking - Cow', 100);
        document.body.appendChild(el);
        tracker.updateTaskDisplay(el, new Set());

        tracker.disable();

        expect(line(el)).toBeNull();
        el.remove();
    });
});
