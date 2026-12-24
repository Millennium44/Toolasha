/**
 * A day's reading taken while the stored history could not be read, through the feature's own events and
 * the real chunked history (`skill-checkpoints.test.js` stubs the store).
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const mock = vi.hoisted(() => ({ store: new Map(), failures: 0, handlers: new Map(), xp: 90 }));

vi.mock('../../core/storage.js', () => ({
    default: {
        FOLD_DELETE: Symbol('fold-delete'),
        isQuotaExceeded: () => false,
        get: async (key, storeName, fallback) => (mock.store.has(key) ? mock.store.get(key) : fallback),
        getMany: async (keys) => new Map(keys.map((key) => [key, mock.store.get(key) ?? null])),
        tryGetAllKeys: async () => (mock.failures-- > 0 ? null : [...mock.store.keys()]),
        set: async (key, value, storeName, immediate, options) => {
            mock.store.set(key, options?.fold ? (options.fold(mock.store.get(key), value) ?? value) : value);
            return true;
        },
        delete: async (key) => mock.store.delete(key) || true,
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: {
            id: 'c1',
            characterAbilities: [{ abilityHrid: '/abilities/poke', experience: 700, level: 5 }],
        },
        getCurrentCharacterId: () => 'c1',
        getSkills: () => [{ skillHrid: '/skills/milking', experience: mock.xp, level: 3 }],
        on: (event, handler) => mock.handlers.set(event, handler),
        off: (event) => mock.handlers.delete(event),
    },
}));

const { checkpoints, skillCheckpoints } = await import('./skill-checkpoints.js');

const { checkpoints: abilityStore, abilityCheckpoints } = await import('../abilities/ability-checkpoints.js');

const KEY = 'skillCheckpointRec_c1_2026-03';
const morning = { d: '2026-03-14', k: '/skills/milking', xp: 50, level: 2 };

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 2, 14, 15));
    skillCheckpoints.cleanup();
    checkpoints.forget();
    abilityCheckpoints.cleanup();
    abilityStore.forget();
    mock.store.clear();
    mock.handlers.clear();
});

afterEach(() => vi.useRealTimers());

describe('a reading taken while the history could not be read', () => {
    test('leaves the reading already stored for today, when the read works again at once', async () => {
        mock.store.set(KEY, [morning]);
        mock.failures = 1;

        await skillCheckpoints.initialize();
        await mock.handlers.get('action_completed')();

        expect(mock.store.get(KEY)).toEqual([morning]);
        expect(checkpoints.peek()).toEqual([morning]);
    });

    test('is retried by the next completed action instead of using up the day', async () => {
        mock.failures = Infinity;
        await skillCheckpoints.initialize();
        await mock.handlers.get('action_completed')();
        expect(mock.store.get(KEY)).toBeUndefined();

        mock.failures = 0;
        await mock.handlers.get('action_completed')();

        expect(mock.store.get(KEY)).toEqual([{ ...morning, xp: 90, level: 3 }]);
    });

    test('is retried for abilities too', async () => {
        mock.failures = Infinity;
        await abilityCheckpoints.initialize();
        await mock.handlers.get('action_completed')();

        mock.failures = 0;
        await mock.handlers.get('action_completed')();

        expect(mock.store.get('abilityCheckpointRec_c1_2026-03')).toEqual([
            { d: '2026-03-14', k: 'c1|/abilities/poke', xp: 700, level: 5 },
        ]);
    });
});
