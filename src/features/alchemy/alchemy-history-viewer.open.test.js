/**
 * Opening the Alchemy History window while storage is slow or failing, over the real trackers and the real
 * chunked history: the window is up before the read ends, an unread history is never drawn as an empty one,
 * and a history read ahead opens without touching storage.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => {
    const data = new Map();
    const state = { reads: 0, gate: null, fail: false, characterId: 'char1' };
    /** One storage read: counted, held while a gate is up, refused while `fail` is set */
    const read = async () => {
        state.reads++;
        if (state.gate) await state.gate;
        return !state.fail;
    };
    const k = (store, key) => `${store}:${key}`;
    const storage = {
        get: async (key, store = 'settings', fallback = null) =>
            (await read()) && data.has(k(store, key)) ? structuredClone(data.get(k(store, key))) : fallback,
        set: async (key, value, store = 'settings') => {
            data.set(k(store, key), structuredClone(value));
            return true;
        },
        delete: async (key, store = 'settings') => {
            data.delete(k(store, key));
            return true;
        },
        tryGetAllKeys: async (store) => {
            if (!(await read())) return null;
            return [...data.keys()]
                .filter((key) => key.startsWith(`${store}:`))
                .map((key) => key.slice(store.length + 1));
        },
        getMany: async (keys, store) => {
            const ok = await read();
            return new Map(keys.map((key) => [key, ok ? structuredClone(data.get(k(store, key)) ?? null) : null]));
        },
        setJSON: async () => true,
        getJSON: async (_key, _store, fallback) => fallback,
        updateMany: async () => true,
        putAll: async () => true,
        flushAll: async () => {},
        isQuotaExceeded: () => false,
    };
    return { data, state, storage };
});

vi.mock('../../core/storage.js', () => ({ default: mocks.storage }));
vi.mock('../../utils/background-work.js', () => ({ runInBackground: async (_name, work) => work() }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (_key, fallback) => fallback,
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => 100,
    getItemPriceInfo: () => ({ price: 100, source: 'book', estimated: false }),
    getItemPrices: () => null,
    getPricingMode: () => 'ask',
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => mocks.state.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        getItemDetails: (hrid) => ({ name: hrid.split('/').pop(), itemLevel: 10, sellPrice: 10, alchemyDetail: {} }),
        getInitClientData: () => ({ itemDetailMap: {}, actionDetailMap: {} }),
        getSkills: () => [],
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getCurrentActions: () => [],
        on: () => {},
        off: () => {},
    },
}));

const TYPES = ['transmute', 'coinify', 'decompose'];
const { alchemyHistoryViewer, PRELOAD_DELAY_MS } = await import('./alchemy-history-viewer.js');
const parts = {};
for (const type of TYPES) {
    parts[type] = {
        viewer: (await import(`./${type}-history-viewer.js`))[`${type}HistoryViewer`],
        tracker: (await import(`./${type}-history-tracker.js`))[`${type}HistoryTracker`],
    };
}

const DAY = Date.UTC(2026, 8, 20);

/**
 * Store two sessions of one type for one character, as day records.
 * @param {string} type
 * @param {string} [charId]
 */
function seed(type, charId = 'char1') {
    const sessions = [1, 2].map((n) => ({
        id: `${type}-${charId}-${n}`,
        startTime: DAY + n * 3_600_000 * 5,
        lastActivityTime: DAY + n * 3_600_000 * 5 + 60_000,
        trackerVersion: 99,
        inputItemHrid: '/items/gem',
        bulkMultiplier: 1,
        totalAttempts: 10,
        totalSuccesses: 8,
        totalCoinsEarned: 800,
        results: { '/items/dust': { count: 8, totalValue: 800, priceEach: 100 } },
    }));
    mocks.data.set(`alchemyHistory:${type}SessionsRec_${charId}_2026-09-20`, sessions);
}

/** Hold every read until the returned function is called */
function holdReads() {
    let release;
    mocks.state.gate = new Promise((resolve) => {
        release = () => {
            mocks.state.gate = null;
            resolve();
        };
    });
    return release;
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const modal = () => alchemyHistoryViewer.modal;
const status = () => {
    const el = modal().querySelector('.mwi-alchemy-history-status');
    return el.style.display === 'none' ? '' : el.textContent;
};
const visiblePanes = () =>
    Array.from(modal().querySelector('.mwi-alchemy-history-panes').children)
        .filter((pane) => pane.style.display !== 'none')
        .map((pane) => pane.dataset.mwiAlchemyHistoryType);
const isShown = () => modal().style.display === 'flex';
const rows = (type) => modal().querySelectorAll(`.mwi-${type}-history-table-container tbody tr`).length;
const switchTo = (type) => modal().querySelector(`[data-mwi-alchemy-history-switch="${type}"]`).click();
const retryButton = () =>
    Array.from(modal().querySelectorAll('.mwi-alchemy-history-status button')).find(
        (b) => b.textContent === 'Try again'
    );

beforeEach(() => {
    vi.useFakeTimers();
    mocks.data.clear();
    Object.assign(mocks.state, { reads: 0, gate: null, fail: false, characterId: 'char1' });
    for (const type of TYPES) {
        seed(type);
        const { tracker, viewer } = parts[type];
        tracker.characterId = 'char1';
        tracker.activeSession = null;
        viewer.initialize();
    }
    vi.stubGlobal('alert', vi.fn());
    vi.stubGlobal(
        'confirm',
        vi.fn(() => true)
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
    mocks.state.gate = null;
    for (const type of TYPES) {
        // A cleared store forgets what it read, so the next test reads its own records
        await parts[type].tracker.clearHistory();
        parts[type].viewer.disable();
    }
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe.each(TYPES)('%s history: opening over slow or failing storage', (type) => {
    /** Open the window on this type */
    async function open() {
        alchemyHistoryViewer.lastType = type;
        const done = alchemyHistoryViewer.openModal();
        await flush();
        return done;
    }

    test('the window is up with its title, buttons and a loading line before the read ends', async () => {
        const release = holdReads();
        const done = alchemyHistoryViewer.openModal();

        expect(isShown()).toBe(true);
        expect(status()).toBe('Loading history...');
        expect(modal().querySelectorAll('[data-mwi-alchemy-history-switch]')).toHaveLength(3);
        expect(visiblePanes()).toEqual([]);

        release();
        await done;
        expect(status()).toBe('');
        expect(visiblePanes()).toEqual(['transmute']);
    });

    test('a read over three seconds says storage is slow, and the table replaces it', async () => {
        const release = holdReads();
        alchemyHistoryViewer.lastType = type;
        const done = alchemyHistoryViewer.openModal();
        await vi.advanceTimersByTimeAsync(2900);
        expect(status()).toBe('Loading history...');
        await vi.advanceTimersByTimeAsync(200);
        expect(status()).toBe("Your browser's storage is slow right now. Still loading...");

        release();
        await done;
        expect(status()).toBe('');
        expect(rows(type)).toBe(2);
    });

    test('a failed read is not an empty history, and Try again reads it', async () => {
        mocks.state.fail = true;
        await open();

        expect(status()).toContain(`Your ${type} history could not be read.`);
        expect(visiblePanes()).toEqual([]);
        expect(modal().textContent).not.toContain(`No ${type} history`);

        mocks.state.fail = false;
        retryButton().click();
        await flush();
        expect(status()).toBe('');
        expect(rows(type)).toBe(2);
    });

    test('closing during the load leaves it closed, and opening again draws it', async () => {
        const release = holdReads();
        alchemyHistoryViewer.lastType = type;
        alchemyHistoryViewer.openModal();
        alchemyHistoryViewer.closeModal();
        release();
        await flush();
        expect(isShown()).toBe(false);

        await open();
        expect(isShown()).toBe(true);
        expect(rows(type)).toBe(2);
    });

    test('a character switch during the load draws nothing of the departed character', async () => {
        const release = holdReads();
        alchemyHistoryViewer.lastType = type;
        const done = alchemyHistoryViewer.openModal();
        for (const t of TYPES) parts[t].viewer.disable();
        mocks.state.characterId = 'char2';
        for (const t of TYPES) {
            parts[t].tracker.characterId = 'char2';
            parts[t].viewer.initialize();
        }
        release();
        await done;
        await flush();

        expect(parts[type].viewer.sessions).toEqual([]);
        expect(document.querySelector(`.mwi-${type}-history-pane`)).toBeNull();
    });

    test('a history read ahead opens with no storage read, and so does the next open', async () => {
        mocks.data.set('settings:alchemyHistory_lastType', type);
        await vi.advanceTimersByTimeAsync(PRELOAD_DELAY_MS);
        mocks.state.reads = 0;

        for (let n = 0; n < 2; n++) {
            await alchemyHistoryViewer.openModal();
            expect(rows(type)).toBe(2);
            alchemyHistoryViewer.closeModal();
        }
        expect(mocks.state.reads).toBe(0);
    });

    test('a delete that cannot read the history deletes nothing and keeps the table', async () => {
        await open();
        parts[type].tracker.loadSessions = vi.fn(async () => []);
        parts[type].tracker.failedScope = 'char1';
        try {
            modal().querySelector(`.mwi-${type}-history-table-container button[title="Delete this session"]`).click();
            await flush();
        } finally {
            delete parts[type].tracker.loadSessions;
            parts[type].tracker.failedScope = null;
        }
        expect(alert).toHaveBeenCalledWith(expect.stringContaining('nothing was deleted'));
        expect(rows(type)).toBe(2);
    });
    test('while a history is being read, the last table and its Delete, Import and Clear buttons are hidden', async () => {
        await open();
        parts[type].tracker.failedScope = null;
        const release = holdReads();
        const real = parts[type].tracker.loadSessions.bind(parts[type].tracker);
        parts[type].tracker.loadSessions = async () => {
            await mocks.state.gate;
            return real();
        };
        try {
            alchemyHistoryViewer.closeModal();
            const done = alchemyHistoryViewer.openModal();
            expect(status()).toBe('Loading history...');
            expect(visiblePanes()).toEqual([]);
            release();
            await done;
            expect(visiblePanes()).toEqual([type]);
        } finally {
            delete parts[type].tracker.loadSessions;
        }
    });

    test('clear and backup refuse when the history cannot be read', async () => {
        await open();
        const records = () => [...mocks.data.keys()].filter((key) => key.includes(`${type}SessionsRec_`)).length;
        parts[type].tracker.storedHistoryUnreadable = () => true;
        try {
            await parts[type].viewer.clearHistory();
            expect(alert).toHaveBeenLastCalledWith(expect.stringContaining('could NOT be cleared'));
            await parts[type].viewer.exportBackup();
            expect(alert).toHaveBeenLastCalledWith(expect.stringContaining('no backup was made'));
        } finally {
            delete parts[type].tracker.storedHistoryUnreadable;
        }
        expect(records()).toBe(1);
    });
});

describe('switching and disabling during a load', () => {
    test('another type picked while one loads is the one shown', async () => {
        const release = holdReads();
        alchemyHistoryViewer.lastType = 'transmute';
        const done = alchemyHistoryViewer.openModal();
        switchTo('coinify');
        expect(status()).toBe('Loading history...');
        release();
        await done;
        await flush();

        expect(alchemyHistoryViewer.activeType).toBe('coinify');
        expect(visiblePanes()).toEqual(['coinify']);
    });

    test('turning off the type still loading moves the window to another type', async () => {
        const release = holdReads();
        alchemyHistoryViewer.lastType = 'transmute';
        const done = alchemyHistoryViewer.openModal();
        parts.transmute.viewer.disable();
        release();
        await done;
        await flush();

        expect(status()).toBe('');
        expect(visiblePanes()).toEqual(['coinify']);
    });

    test('an open while the last picked type is still being read shows the frame at once', async () => {
        const release = holdReads();
        const done = alchemyHistoryViewer.openModal();
        await vi.advanceTimersByTimeAsync(3100);

        expect(isShown()).toBe(true);
        expect(status()).toContain('slow right now');
        release();
        await done;
        expect(visiblePanes()).toEqual(['transmute']);
    });
});
