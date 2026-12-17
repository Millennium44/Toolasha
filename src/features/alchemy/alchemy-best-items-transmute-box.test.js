/**
 * @vitest-environment happy-dom
 *
 * The Get by transmuting box above the Best Items ranking: the picker, the amount, what it remembers per character,
 * and what it says when there is nothing to show. What the section inside says is the section's own tests' business.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ data: null, owner: '1' }));
const store = vi.hoisted(() => ({ data: new Map(), writes: [], gate: null }));
const made = vi.hoisted(() => ({ list: [], updates: [], disposed: [] }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.data,
        getItemDetails: (hrid) => game.data?.itemDetailMap?.[hrid] || null,
        getCurrentCharacterId: () => game.owner,
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => {
            if (store.gate) await store.gate;
            return store.data.has(key) ? store.data.get(key) : fallback;
        },
        set: async (key, value) => {
            store.writes.push([key, value]);
            store.data.set(key, value);
            return true;
        },
    },
}));
vi.mock('../abilities/book-transmute-section.js', () => ({
    createTransmuteSection: ({ targetHrid, mode }) => {
        const element = document.createElement('div');
        element.setAttribute('data-test-section', targetHrid);
        made.list.push([targetHrid, mode]);
        return {
            element,
            update: (n) => made.updates.push([targetHrid, n]),
            refreshDefaults: () => {},
            dispose: () => made.disposed.push(targetHrid),
        };
    },
}));

const { TransmuteBox, BOX_KEY_PREFIX } = await import('./alchemy-best-items-transmute-box.js');

const drop = (hrid, rate = 0.333333) => ({ itemHrid: hrid, dropRate: rate, minCount: 1, maxCount: 1 });
const essence = (name, self) => ({
    name,
    alchemyDetail: {
        bulkMultiplier: 10,
        transmuteSuccessRate: 0.7,
        transmuteDropTable: [drop('/items/golem_essence'), drop('/items/twilight_essence'), drop(self)],
    },
});

beforeEach(() => {
    game.owner = '1';
    game.data = {
        itemDetailMap: {
            '/items/abyssal_essence': essence('Abyssal Essence', '/items/abyssal_essence'),
            '/items/golem_essence': { name: 'Golem Essence' },
            '/items/twilight_essence': { name: 'Twilight Essence' },
            '/items/rock': { name: 'Rock' },
        },
    };
    store.data = new Map();
    store.writes = [];
    store.gate = null;
    made.list = [];
    made.updates = [];
    made.disposed = [];
    document.body.innerHTML = '';
});

const mountBox = () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const box = new TransmuteBox();
    box.mount(host);
    return box;
};
const options = (box) => [...box.picker.options].map((o) => o.textContent);
const note = (box) => box.body.querySelector('[data-mwi-transmute-note]')?.textContent ?? null;
const type = (input, value, event = 'change') => {
    input.value = value;
    input.dispatchEvent(new Event(event));
};

describe('the picker', () => {
    test('lists only items some other item transmutes into, by name, and asks for a pick', () => {
        const box = mountBox();
        expect(options(box)).toEqual(['Choose an item…', 'Golem Essence', 'Twilight Essence']);
        expect(note(box)).toBe('Pick an item to see what to transmute for it and how many to buy.');
        expect(made.list).toEqual([]);
    });

    test('the search narrows the list and keeps the picked item', () => {
        const box = mountBox();
        box.setItem('/items/twilight_essence');
        type(box.search, 'golem', 'input');
        expect(options(box)).toEqual(['Choose an item…', 'Golem Essence', 'Twilight Essence']);
        type(box.search, 'zzz', 'input');
        expect(options(box)).toEqual(['No match', 'Twilight Essence']);
        expect(box.picker.value).toBe('/items/twilight_essence');
    });

    test('a pick draws the box section for it with the amount, and saves both for this character', () => {
        const box = mountBox();
        type(box.picker, '/items/golem_essence');
        expect(made.list).toEqual([['/items/golem_essence', 'box']]);
        expect(made.updates).toEqual([['/items/golem_essence', 1]]);
        expect(store.data.get(`${BOX_KEY_PREFIX}1`)).toEqual({ itemHrid: '/items/golem_essence', amount: 1 });
        // Another pick replaces it, and stops the old one
        type(box.picker, '/items/twilight_essence');
        expect(made.disposed).toEqual(['/items/golem_essence']);
        expect(box.body.querySelectorAll('[data-test-section]')).toHaveLength(1);
    });

    test('an item nothing makes is refused, and nothing changes', () => {
        const box = mountBox();
        expect(box.setItem('/items/rock')).toBe(false);
        expect(made.list).toEqual([]);
        expect(store.writes).toEqual([]);
    });

    test('no game data: nothing to choose, and the box says why', () => {
        game.data = null;
        const box = mountBox();
        expect(options(box)).toEqual(['Nothing to choose']);
        expect(note(box)).toBe('No item can be made by transmuting (the game data has not loaded).');
    });
});

describe('the amount', () => {
    test('0 or empty is nothing wanted; a number is passed on whole', () => {
        const box = mountBox();
        box.setItem('/items/golem_essence');
        type(box.amountInput, '0');
        type(box.amountInput, '');
        type(box.amountInput, '25.7');
        expect(made.updates.map(([, n]) => n)).toEqual([1, null, null, 25]);
        expect(store.data.get(`${BOX_KEY_PREFIX}1`)).toEqual({ itemHrid: '/items/golem_essence', amount: 25 });
    });

    test('typing waits for a pause before it redraws', async () => {
        vi.useFakeTimers();
        try {
            const box = mountBox();
            box.setItem('/items/golem_essence');
            type(box.amountInput, '3', 'input');
            type(box.amountInput, '30', 'input');
            expect(made.updates).toEqual([['/items/golem_essence', 1]]);
            vi.advanceTimersByTime(300);
            expect(made.updates).toEqual([
                ['/items/golem_essence', 1],
                ['/items/golem_essence', 30],
            ]);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('remembered per character', () => {
    test('opening reads this character’s item and amount; another character starts empty', async () => {
        store.data.set(`${BOX_KEY_PREFIX}1`, { itemHrid: '/items/golem_essence', amount: 25 });
        const box = mountBox();
        await box.load();
        expect(box.picker.value).toBe('/items/golem_essence');
        expect(box.amountInput.value).toBe('25');
        expect(made.updates.at(-1)).toEqual(['/items/golem_essence', 25]);

        game.owner = '2';
        box.dispose();
        await box.load();
        expect(box.picker.value).toBe('');
        expect(box.amountInput.value).toBe('1');
        expect(note(box)).toBe('Pick an item to see what to transmute for it and how many to buy.');
    });

    test('an amount saved as nothing wanted comes back empty', async () => {
        store.data.set(`${BOX_KEY_PREFIX}1`, { itemHrid: '/items/golem_essence', amount: null });
        const box = mountBox();
        await box.load();
        expect(box.amountInput.value).toBe('');
        expect(made.updates.at(-1)).toEqual(['/items/golem_essence', null]);
    });

    test('a saved item nothing makes any more is dropped', async () => {
        store.data.set(`${BOX_KEY_PREFIX}1`, { itemHrid: '/items/rock', amount: 4 });
        const box = mountBox();
        await box.load();
        expect(box.picker.value).toBe('');
        expect(made.list).toEqual([]);
    });

    test('a pick made while the saved choice is still being read wins', async () => {
        store.data.set(`${BOX_KEY_PREFIX}1`, { itemHrid: '/items/golem_essence', amount: 25 });
        let release;
        store.gate = new Promise((resolve) => {
            release = resolve;
        });
        const box = mountBox();
        const loading = box.load();
        box.setItem('/items/twilight_essence');
        release();
        await loading;
        expect(box.picker.value).toBe('/items/twilight_essence');
    });

    test('an amount typed while the saved choice is being read keeps the stored item (never saves a null item)', async () => {
        store.data.set(`${BOX_KEY_PREFIX}1`, { itemHrid: '/items/golem_essence', amount: 25 });
        let release;
        store.gate = new Promise((resolve) => {
            release = resolve;
        });
        const box = mountBox();
        const loading = box.load();
        type(box.amountInput, '40');
        // Nothing written while the read is out
        expect(store.writes).toEqual([]);
        release();
        await loading;
        expect(box.picker.value).toBe('/items/golem_essence');
        expect(box.amountInput.value).toBe('40');
        expect(store.data.get(`${BOX_KEY_PREFIX}1`)).toEqual({ itemHrid: '/items/golem_essence', amount: 40 });
        expect(store.writes.every(([, value]) => value.itemHrid !== null)).toBe(true);
    });

    test('an amount typed during a read that a second read replaces still lands with the second read', async () => {
        store.data.set(`${BOX_KEY_PREFIX}1`, { itemHrid: '/items/golem_essence', amount: 25 });
        let release;
        store.gate = new Promise((resolve) => {
            release = resolve;
        });
        const box = mountBox();
        const first = box.load();
        type(box.amountInput, '40');
        // The modal is opened again before the first read lands
        const second = box.load();
        release();
        await Promise.all([first, second]);
        expect(box.amountInput.value).toBe('40');
        expect(store.data.get(`${BOX_KEY_PREFIX}1`)).toEqual({ itemHrid: '/items/golem_essence', amount: 40 });
        expect(store.writes.every(([, value]) => value.itemHrid !== null)).toBe(true);
    });

    test('a read that lands after a character switch is not applied to the new character', async () => {
        store.data.set(`${BOX_KEY_PREFIX}1`, { itemHrid: '/items/golem_essence', amount: 25 });
        let release;
        store.gate = new Promise((resolve) => {
            release = resolve;
        });
        const box = mountBox();
        const loading = box.load();
        game.owner = '2';
        release();
        await loading;
        expect(box.picker.value).toBe('');
        expect(made.list).toEqual([]);
    });

    test('closing stops the section; opening again draws it afresh', async () => {
        const box = mountBox();
        box.setItem('/items/golem_essence');
        box.dispose();
        expect(made.disposed).toEqual(['/items/golem_essence']);
        await box.load();
        expect(made.list).toEqual([
            ['/items/golem_essence', 'box'],
            ['/items/golem_essence', 'box'],
        ]);
    });
});
