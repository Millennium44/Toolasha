/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const world = vi.hoisted(() => ({ disk: new Map() }));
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
vi.mock('../../core/websocket.js', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('./task-card-state.js', () => ({
    isCardInConfirmState: () => false,
    armConfirmSettleWatch: () => {},
    onConfirmFlowSettled: () => () => {},
}));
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
            const next = options.fold ? options.fold(world.disk.get(key), value) : value;
            world.disk.set(key, structuredClone(next ?? value));
            return true;
        },
    },
}));
import feature from './task-reroll-protection.js';

const protection = feature.protection;
const MILKING = '/actions/milking/cow';
const KEEPER = '/actions/brewing/coffee';
const THIRD = '/monsters/goblin';
const KEY = 'taskProtectedHrids_alice';

beforeEach(async () => {
    feature.disable();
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
});
