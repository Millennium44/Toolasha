/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const world = vi.hoisted(() => ({ disk: new Map(), refuse: false }));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'alice',
        getInitClientData: () => ({
            actionDetailMap: {
                '/actions/milking/cow': { name: 'Cow', type: '/action_types/milking' },
                '/actions/brewing/coffee': { name: 'Coffee', type: '/action_types/brewing' },
            },
            combatMonsterDetailMap: {},
        }),
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: vi.fn(), off: vi.fn(), onSocketEvent: vi.fn(), offSocketEvent: vi.fn() },
}));
vi.mock('./task-card-state.js', () => ({
    isCardInConfirmState: () => false,
    armConfirmSettleWatch: () => {},
    onConfirmFlowSettled: () => () => {},
}));
vi.mock('./task-profit-calculator.js', () => ({ calculateTaskTokenValue: () => null }));
vi.mock('./task-profit-display.js', () => ({ readVisibleTaskRatings: () => [] }));
vi.mock('./task-reroll-options.js', () => ({ findRerollOptions: () => [] }));
vi.mock('./task-card-quest.js', () => ({ questForTaskCard: (card) => card.quest }));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => null,
    requestAdoptionConsent: () => {},
}));
// A store that runs a write's fold against the disk the way IndexedDB does, in the write's own step
vi.mock('../../core/storage.js', () => ({
    default: {
        getMany: async (keys) => new Map(keys.map((key) => [key, structuredClone(world.disk.get(key) ?? null)])),
        tryGet: async (key) => ({ found: world.disk.has(key), value: structuredClone(world.disk.get(key)) }),
        parseJSON: (raw, _key, fallback = null) => (raw === null ? fallback : raw),
        set: async (key, value) => {
            world.disk.set(key, structuredClone(value));
            return true;
        },
        setJSON: async (key, value, _store, _immediate, options = {}) => {
            if (world.refuse) return false;
            const next = options.fold ? options.fold(world.disk.get(key), value) : value;
            world.disk.set(key, structuredClone(next ?? value));
            options.onLanded?.();
            return true;
        },
    },
}));
import feature from './task-reroll-protection.js';
import { taskAutoReroll } from './task-auto-reroll.js';
import { _resetOwedLists } from './task-stored-list.js';

const protection = feature.protection;
const MILKING = '/actions/milking/cow';
const KEEPER = '/actions/brewing/coffee';
const THIRD = '/monsters/goblin';
const KEY = 'taskProtectedHrids_alice';

beforeEach(async () => {
    feature.disable();
    _resetOwedLists();
    world.refuse = false;
    document.body.innerHTML = '';
    world.disk = new Map([[KEY, [MILKING]]]);
    await feature.initialize();
});
afterEach(() => feature.disable());

describe('a second tab protected a task after this one read the list', () => {
    test('adding another task in this tab keeps the second tab’s task on disk', async () => {
        // The second tab's write, which this tab has not heard about
        world.disk.set(KEY, [MILKING, KEEPER]);
        await protection.toggleProtected(THIRD);
        expect([...world.disk.get(KEY)].sort()).toEqual([MILKING, KEEPER, THIRD].sort());
    });

    test('pressing a protected row in the popup keeps the second tab’s task on disk', async () => {
        world.disk.set(KEY, [MILKING, KEEPER]);
        protection.openConfigPopup();
        const row = document.querySelector(`#mwi-task-protection-popup [data-hrid="${MILKING}"]`);
        expect(row).not.toBeNull();
        row.click();
        await vi.waitFor(() => expect(world.disk.get(KEY)).toEqual([KEEPER]));
    });

    test('a task the second tab removed is not brought back by this tab’s next save', async () => {
        world.disk.set(KEY, []);
        await protection.toggleProtected(THIRD);
        expect(world.disk.get(KEY)).toEqual([THIRD]);
    });

    test('a removal and a re-add made in this tab both reach the disk', async () => {
        await protection.toggleProtected(MILKING);
        expect(world.disk.get(KEY)).toEqual([]);
        await protection.toggleProtected(MILKING);
        expect(world.disk.get(KEY)).toEqual([MILKING]);
    });

    test('a list that cannot be read by then is written whole, not as the last change alone', async () => {
        for (const unreadable of [undefined, 'not json']) {
            world.disk.set(KEY, [MILKING, KEEPER]);
            feature.disable();
            await feature.initialize();
            world.disk.set(KEY, unreadable);
            await protection.toggleProtected(THIRD);
            expect([...world.disk.get(KEY)].sort()).toEqual([MILKING, KEEPER, THIRD].sort());
        }
    });

    test('a write that does not land goes out with the next one', async () => {
        world.refuse = true;
        await protection.toggleProtected(THIRD);
        world.refuse = false;
        expect(world.disk.get(KEY)).toEqual([MILKING]);
        await protection.toggleProtected(KEEPER);
        expect([...world.disk.get(KEY)].sort()).toEqual([MILKING, KEEPER, THIRD].sort());
    });
});

describe('the auto-reroll list, saved the same way', () => {
    const LIST = 'taskAutoRerollHrids_alice';

    test('a task the second tab took off it is not put back for rerolling', async () => {
        const instance = taskAutoReroll;
        world.disk.set(LIST, [MILKING, KEEPER]);
        instance.disable();
        await instance.initialize();
        world.disk.set(LIST, [KEEPER]);
        await instance.toggleHrid(THIRD);
        expect([...world.disk.get(LIST)].sort()).toEqual([KEEPER, THIRD].sort());
        instance.disable();
    });
});

describe('a change whose save was refused, when the list is loaded again', () => {
    const AUTO_KEY = 'taskAutoRerollHrids_alice';
    afterEach(() => taskAutoReroll.disable());

    test('a protected task and an unprotected one stay so, and go out with the next save', async () => {
        world.refuse = true;
        await protection.toggleProtected(KEEPER);
        await protection.toggleProtected(MILKING);
        world.refuse = false;
        expect(world.disk.get(KEY)).toEqual([MILKING]);

        feature.disable();
        await feature.initialize();
        expect([...protection.protectedHrids]).toEqual([KEEPER]);

        await protection.toggleProtected(THIRD);
        expect([...world.disk.get(KEY)].sort()).toEqual([KEEPER, THIRD].sort());
    });

    test('auto-reroll leaves that protected task alone too', async () => {
        world.refuse = true;
        await protection.toggleProtected(KEEPER);
        await taskAutoReroll.initialize();
        expect(taskAutoReroll.protectedHrids.has(KEEPER)).toBe(true);
    });

    test('the auto-reroll list keeps its change as well', async () => {
        await taskAutoReroll.initialize();
        world.refuse = true;
        await taskAutoReroll.toggleHrid(THIRD);
        world.refuse = false;
        expect(world.disk.get(AUTO_KEY)).toBeUndefined();

        taskAutoReroll.disable();
        await taskAutoReroll.initialize();
        expect([...taskAutoReroll.autoRerollHrids]).toEqual([THIRD]);
        await taskAutoReroll.toggleHrid(MILKING);
        expect([...world.disk.get(AUTO_KEY)].sort()).toEqual([MILKING, THIRD].sort());
    });
});
