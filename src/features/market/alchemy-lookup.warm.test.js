/**
 * The lookup's retransmute warm-up hands the page back between groups, not only inside one: a lookup with many
 * catalyst and tea setups would otherwise chain them all in one task.
 */
import { test, expect, vi } from 'vitest';

const ITEM = '/items/target';
const SOURCES = ['/items/a', '/items/b', '/items/c', '/items/d', '/items/e', '/items/f'];

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => 0, getSettingValue: (_k, f) => f } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => ({
            hrid,
            alchemyDetail: { transmuteDropTable: [{ itemHrid: `${hrid}_out` }] },
        }),
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { lastFetchTimestamp: 1 } }));
vi.mock('./alchemy-profit-calculator.js', () => ({ default: {} }));
vi.mock('./expected-value-calculator.js', () => ({ default: {} }));
vi.mock('./alchemy-instead-of-buying.js', async (importOriginal) => ({
    ...(await importOriginal()),
    // One setup per source: every source is a group of its own
    sourceCandidates: (_type, hrid) => [{ winningCatalystHrid: hrid, actionsPerHour: 100 }],
    itemCandidates: () => [],
    itemAlchemyActions: () => [],
}));
const busy = vi.hoisted(() => ({ ms: 5, log: [], warmed: [] }));
vi.mock('../../utils/retransmute-value.js', async (importOriginal) => ({
    ...(await importOriginal()),
    // Each group alone stays under a slice, as a real one with few books does
    warmBookTerms: async (hrids) => {
        const start = Date.now();
        while (Date.now() - start < busy.ms) {
            // work
        }
        busy.log.push(hrids[0]);
        busy.warmed.push(hrids);
        return true;
    },
}));

const { warmRetransmute } = await import('./alchemy-lookup.js');

test('groups that each fit a slice still yield between them, and the sums start in a task of their own', async () => {
    const events = [];
    busy.log = [];
    const done = await warmRetransmute(
        ITEM,
        { sources: SOURCES.map((sourceHrid) => ({ sourceHrid, actionType: 'transmute' })) },
        10_000,
        () => true,
        {
            sliceMs: 8,
            yieldFn: async () => {
                events.push(busy.log.length);
            },
        }
    );
    expect(done).toBe(true);
    expect(busy.log).toHaveLength(SOURCES.length);
    // Six groups of 5 ms with an 8 ms slice: a yield at least every second group, and one after the last
    expect(events.length).toBeGreaterThanOrEqual(SOURCES.length / 2);
    expect(events.at(-1)).toBe(SOURCES.length);
    for (let i = 1; i < events.length; i++) expect(events[i] - events[i - 1]).toBeLessThanOrEqual(2);
});

test('the Alchemy Essence every action rolls is warmed too, so a kept or sold one still offers Retransmute', async () => {
    busy.warmed = [];
    await warmRetransmute(
        ITEM,
        { sources: [{ sourceHrid: SOURCES[0], actionType: 'decompose' }] },
        10_000,
        () => true,
        {
            yieldFn: async () => {},
        }
    );
    expect(busy.warmed).toHaveLength(1);
    expect(busy.warmed[0]).toContain(`${SOURCES[0]}_out`);
    expect(busy.warmed[0]).toContain('/items/alchemy_essence');
});
