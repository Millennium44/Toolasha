import { describe, test, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';

const state = vi.hoisted(() => ({
    charId: 'char1',
    settingOn: true,
    quota: false,
    actionDetails: {},
    prices: {},
    pricesByLevel: {},
    stored: [],
    saved: null,
    artisan: 0,
    gourmet: 0,
    personalGourmet: 0,
    queue: [],
    equipment: new Map(),
    drinkSlots: {},
    inventory: [],
    parsedDrinks: null,
    parsedEquipment: null,
    talismanBonuses: null,
    login: null,
    containers: null,
    offlineHeld: [],
}));

vi.mock('../../core/storage.js', () => ({
    default: { isQuotaExceeded: () => state.quota },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => state.settingOn },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => state.charId,
        getActionDetails: (hrid) => state.actionDetails[hrid] || null,
        getInitClientData: () => ({ itemDetailMap: {} }),
        getCurrentActions: () => state.queue.map((action) => ({ ...action })),
        getPersonalBuffFlatBoost: (type, buff) => (buff === '/buff_types/gourmet' ? state.personalGourmet : 0),
        // As the real one: a fresh Map with the live talisman bonuses tied to it (attachTalismanBonuses)
        getEquipment: () => {
            const equipment = new Map(state.equipment);
            if (state.talismanBonuses) {
                Object.defineProperty(equipment, Symbol.for('toolasha.talismanBonuses'), {
                    value: state.talismanBonuses,
                    enumerable: false,
                });
            }
            return equipment;
        },
        getActionDrinkSlots: (type) => state.drinkSlots[type] || [],
        getInventory: () => state.inventory,
        get characterData() {
            return state.login;
        },
        on: vi.fn(),
        off: vi.fn(),
    },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    expectedValueCalculator: () => state.containers,
}));
vi.mock('../../utils/offline-economics-calculator.js', async () => {
    const { absurdAsksHeld } = await import('../../utils/market-values.js');
    return {
        calculateOfflineEconomics: ({ offlineItems }) => {
            state.offlineHeld.push(absurdAsksHeld());
            return {
                profit: offlineItems.length * 1000,
                isPartial: offlineItems.some((item) => item.partial),
                countedLevels: offlineItems.find((item) => item.levels)?.levels ?? {},
            };
        },
    };
});
// A saved loadout the forecasts would prefer. A recorded run must never read it
vi.mock('../../utils/action-context.js', () => {
    const mod = {
        resolveActionContext: () => ({
            equipment: new Map([
                [
                    '/equipment_types/pouch',
                    { itemLocationHrid: '/equipment_types/pouch', itemHrid: '/items/guzzling_pouch' },
                ],
            ]),
            drinks: [{ itemHrid: '/items/artisan_tea' }],
        }),
    };
    return { ...mod, resolveLoadoutContext: (actionTypeHrid) => mod.resolveActionContext(actionTypeHrid) };
});
vi.mock('../../utils/tea-parser.js', () => ({
    getDrinkConcentration: (equipment) => {
        state.parsedEquipment = equipment;
        return 0;
    },
    // Drink effects scale with the concentration they are read at, as the real parsers do
    parseArtisanBonus: (drinks, itemDetailMap, concentration = 0) => {
        state.parsedDrinks = drinks;
        return state.artisan * (1 + concentration);
    },
    parseGourmetBonus: (drinks, itemDetailMap, concentration = 0) => state.gourmet * (1 + concentration),
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid, options) => {
        const level = options?.enhancementLevel || 0;
        if (level > 0 && state.pricesByLevel[`${hrid}::${level}`] !== undefined) {
            return state.pricesByLevel[`${hrid}::${level}`];
        }
        return state.prices[hrid] ?? null;
    },
}));
vi.mock('../../utils/chunked-history.js', () => ({
    timeChunkId: (t) => new Date(t).toISOString().slice(0, 7),
    createChunkedHistory: () => ({
        load: vi.fn(async () => state.stored.map((row) => ({ ...row }))),
        save: vi.fn(async (charId, rows) => {
            state.saved = { charId, rows: rows.map((row) => ({ ...row })) };
            return true;
        }),
        forget: vi.fn(),
    }),
}));

const { default: recorder } = await import('./production-income-recorder.js');
const { localDayId } = await import('./gold-sources.js');

const TODAY = localDayId(Date.now());

/** A cooking action that turns 2 milk into 1 cheese */
const COOKING = {
    type: '/action_types/cooking',
    outputItems: [{ itemHrid: '/items/cheese', count: 1 }],
    inputItems: [{ itemHrid: '/items/milk', count: 2 }],
};

beforeEach(() => {
    state.charId = 'char1';
    state.settingOn = true;
    state.quota = false;
    state.actionDetails = { '/actions/cooking/cheese': COOKING };
    state.prices = { '/items/cheese': 100, '/items/milk': 40 };
    state.pricesByLevel = {};
    state.stored = [];
    state.saved = null;
    state.artisan = 0;
    state.gourmet = 0;
    state.personalGourmet = 0;
    state.queue = [];
    state.equipment = new Map();
    state.drinkSlots = {};
    state.inventory = [];
    state.parsedDrinks = null;
    state.parsedEquipment = null;
    state.talismanBonuses = null;
    recorder._forget();
});

describe('recording production', () => {
    test('records outputs and inputs apart, so the day is a margin and not a gross', async () => {
        await recorder._onActionCompleted({
            endCharacterAction: { id: 1, actionHrid: '/actions/cooking/cheese', currentCount: 1 },
        });

        const row = state.saved.rows.find((entry) => entry.d === TODAY);
        expect(row.outputValue).toBe(100);
        expect(row.inputValue).toBe(80);
        expect(row.actions).toBe(1);
    });

    test('the upgrade item is charged one per action, on top of an input of the same item', async () => {
        state.actionDetails['/actions/crafting/advanced_charm'] = {
            type: '/action_types/crafting',
            outputItems: [{ itemHrid: '/items/advanced_charm', count: 1 }],
            inputItems: [{ itemHrid: '/items/basic_charm', count: 8 }],
            upgradeItemHrid: '/items/basic_charm',
        };
        state.prices['/items/advanced_charm'] = 1000;
        state.prices['/items/basic_charm'] = 100;
        await recorder._onActionCompleted({
            endCharacterAction: { id: 11, actionHrid: '/actions/crafting/advanced_charm', currentCount: 1 },
        });

        const row = state.saved.rows.find((entry) => entry.d === TODAY);
        // 8 inputs + 1 upgrade: the craft lost 100, it did not make 200
        expect(row.inputValue).toBe(900);
        expect(row.outputValue).toBe(1000);
    });

    test('the upgrade item is priced at the enhancement level the action selected', async () => {
        state.actionDetails['/actions/crafting/rainbow_sword'] = {
            type: '/action_types/crafting',
            outputItems: [{ itemHrid: '/items/rainbow_hilt', count: 1 }],
            inputItems: [{ itemHrid: '/items/milk', count: 2 }],
            upgradeItemHrid: '/items/rainbow_sword',
        };
        state.pricesByLevel['/items/rainbow_hilt::3'] = 5000;
        state.pricesByLevel['/items/rainbow_hilt::4'] = 5000;
        state.prices['/items/rainbow_sword'] = 100; // +0 price, should NOT be used
        state.pricesByLevel['/items/rainbow_sword::5'] = 1000; // +5 price, should be used

        await recorder._onActionCompleted({
            endCharacterAction: {
                id: 21,
                actionHrid: '/actions/crafting/rainbow_sword',
                currentCount: 1,
                primaryItemHash: 'char1::/item_locations/inventory::/items/rainbow_sword::5',
            },
        });

        const row = state.saved.rows.find((entry) => entry.d === TODAY);
        // 2 milk (80) + one +5 upgrade stack (1000), not the +0 price (100)
        expect(row.inputValue).toBe(1080);
    });

    describe('the output carries the upgrade item level over', () => {
        const SWORD = '/items/holy_sword';
        const REFINED = '/items/holy_sword_refined';
        const craft = async ({ level, currentCount = 1, retainAll = false, items, id = 31 }) => {
            state.actionDetails['/actions/crafting/holy_sword_refined'] = {
                type: '/action_types/crafting',
                outputItems: [{ itemHrid: REFINED, count: 1 }],
                inputItems: [{ itemHrid: '/items/milk', count: 1 }],
                upgradeItemHrid: SWORD,
                retainAllEnhancement: retainAll,
            };
            state.prices['/items/milk'] = 40;
            await recorder._onActionCompleted({
                endCharacterAction: {
                    id,
                    actionHrid: '/actions/crafting/holy_sword_refined',
                    currentCount,
                    primaryItemHash: `char1::/item_locations/inventory::${SWORD}::${level}`,
                },
                ...(items ? { endCharacterItems: items } : {}),
            });
            return state.saved.rows.find((entry) => entry.d === TODAY);
        };
        const made = (level) => ({ itemHrid: REFINED, enhancementLevel: level, count: 1 });
        const spent = (level) => ({ itemHrid: SWORD, enhancementLevel: level, count: 0 });

        test('a refined +10 comes out at +10, not as a loss of the whole enhancement', async () => {
            state.prices[REFINED] = 1000;
            state.pricesByLevel[`${SWORD}::10`] = 90_000;
            state.pricesByLevel[`${REFINED}::10`] = 95_000;
            const row = await craft({ level: 10, retainAll: true });
            expect(row.outputValue - row.inputValue).toBe(95_000 - 90_000 - 40);
        });

        test('any other upgrade keeps 70%: the message says which of the two levels it was', async () => {
            state.pricesByLevel[`${SWORD}::5`] = 900;
            state.pricesByLevel[`${REFINED}::3`] = 1000;
            state.pricesByLevel[`${REFINED}::4`] = 1600;
            expect((await craft({ level: 5, items: [spent(5), made(4)] })).outputValue).toBe(1600);
            // The next one made a +3
            expect((await craft({ level: 5, currentCount: 2, items: [spent(5), made(3)] })).outputValue).toBe(2600);
            // A batch of three that made both, and a message that lists nothing: by their chances
            const both = await craft({ level: 5, currentCount: 5, items: [spent(5), made(3), made(4)] });
            expect(both.outputValue).toBeCloseTo(2600 + 3 * 1300);
        });

        test('a carried-over level with no price leaves the action unvalued, never at the +0 price', async () => {
            state.prices[REFINED] = 1000;
            state.pricesByLevel[`${SWORD}::10`] = 90_000;
            state.pricesByLevel[`${REFINED}::10`] = null;
            expect(await craft({ level: 10, retainAll: true })).toMatchObject({
                outputValue: 0,
                inputValue: 0,
                unpricedActions: 1,
            });
        });
    });

    test('an unpriced upgrade item leaves the action unvalued rather than free', async () => {
        state.actionDetails['/actions/crafting/holy_sword'] = {
            type: '/action_types/crafting',
            outputItems: [{ itemHrid: '/items/holy_sword', count: 1 }],
            inputItems: [{ itemHrid: '/items/milk', count: 2 }],
            upgradeItemHrid: '/items/rainbow_sword',
        };
        state.prices['/items/holy_sword'] = 5000;
        await recorder._onActionCompleted({
            endCharacterAction: { id: 12, actionHrid: '/actions/crafting/holy_sword', currentCount: 1 },
        });

        expect(state.saved.rows[0]).toMatchObject({ outputValue: 0, inputValue: 0, unpricedActions: 1 });
    });

    test('artisan reduces the inputs and gourmet adds output, as expected values', async () => {
        state.artisan = 0.1;
        state.gourmet = 0.12;
        state.personalGourmet = 0.03;
        await recorder._onActionCompleted({
            endCharacterAction: { id: 13, actionHrid: '/actions/cooking/cheese', currentCount: 1 },
        });

        const row = state.saved.rows.find((entry) => entry.d === TODAY);
        expect(row.inputValue).toBeCloseTo(72); // 2 × 40 × 0.9
        expect(row.outputValue).toBeCloseTo(115); // 100 × 1.15
    });

    test('Invigoration on cooking weights artisan and gourmet by its doubled outcome (E72)', async () => {
        state.artisan = 0.1;
        state.gourmet = 0.12;
        state.personalGourmet = 0.03;
        // A 50% chance to double the drinks' effects; Drink Concentration 0, so the doubled read is at 1
        state.talismanBonuses = { noncombat: { invigoration: 0.5 }, buffs: {}, combat: {} };
        await recorder._onActionCompleted({
            endCharacterAction: { id: 16, actionHrid: '/actions/cooking/cheese', currentCount: 1 },
        });

        const row = state.saved.rows.find((entry) => entry.d === TODAY);
        // Artisan 0.5 × 0.1 + 0.5 × 0.2 = 0.15 → 2 × 40 × 0.85
        expect(row.inputValue).toBeCloseTo(68);
        // Gourmet 0.5 × 0.12 + 0.5 × 0.24 = 0.18, plus the flat 0.03 outside the mix → 100 × 1.21
        expect(row.outputValue).toBeCloseTo(121);
    });

    test('Invigoration does nothing off cooking and brewing', async () => {
        state.actionDetails = { '/actions/crafting/thing': { ...COOKING, type: '/action_types/crafting' } };
        state.artisan = 0.1;
        state.talismanBonuses = { noncombat: { invigoration: 0.5 }, buffs: {}, combat: {} };
        await recorder._onActionCompleted({
            endCharacterAction: { id: 17, actionHrid: '/actions/crafting/thing', currentCount: 1 },
        });

        const row = state.saved.rows.find((entry) => entry.d === TODAY);
        expect(row.inputValue).toBeCloseTo(72);
    });

    test('buffs come from what is worn at completion, never a saved loadout the run did not use', async () => {
        const tool = {
            itemLocationHrid: '/equipment_types/main_hand',
            itemHrid: '/items/holy_spatula',
            enhancementLevel: 5,
        };
        state.equipment = new Map([['/equipment_types/main_hand', tool]]);
        state.drinkSlots = {
            '/action_types/cooking': [
                { itemHrid: '/items/gourmet_tea', isActive: true, duration: 0 },
                // Out of stock and its buff has run out: brews nothing
                { itemHrid: '/items/efficiency_tea', isActive: false, duration: 0 },
                null,
            ],
        };
        state.inventory = [{ itemHrid: '/items/gourmet_tea', count: 12 }];
        await recorder._onActionCompleted({
            endCharacterAction: { id: 14, actionHrid: '/actions/cooking/cheese', currentCount: 1 },
        });

        expect(state.parsedDrinks.map((d) => d.itemHrid)).toEqual(['/items/gourmet_tea']);
        expect([...state.parsedEquipment.keys()]).toEqual(['/equipment_types/main_hand']);
    });

    test('a drink out of stock still counts while its last buff is running', async () => {
        state.drinkSlots = {
            '/action_types/cooking': [{ itemHrid: '/items/artisan_tea', isActive: true, duration: 300e9 }],
        };
        await recorder._onActionCompleted({
            endCharacterAction: { id: 15, actionHrid: '/actions/cooking/cheese', currentCount: 1 },
        });

        expect(state.parsedDrinks.map((d) => d.itemHrid)).toEqual(['/items/artisan_tea']);
    });

    test('a jump in the action counter counts every action it covers', async () => {
        const action = { id: 7, actionHrid: '/actions/cooking/cheese', currentCount: 1 };
        await recorder._onActionCompleted({ endCharacterAction: action });
        await recorder._onActionCompleted({ endCharacterAction: { ...action, currentCount: 5 } });

        const row = state.saved.rows.find((entry) => entry.d === TODAY);
        // One for the first message, four for the jump
        expect(row.actions).toBe(5);
        expect(row.outputValue).toBe(500);
    });

    test('a counter that went backwards is a new action, counted once', async () => {
        const action = { id: 9, actionHrid: '/actions/cooking/cheese', currentCount: 40 };
        await recorder._onActionCompleted({ endCharacterAction: action });
        await recorder._onActionCompleted({ endCharacterAction: { ...action, currentCount: 1 } });
        expect(state.saved.rows.find((entry) => entry.d === TODAY).actions).toBe(2);
    });

    test('combat, gathering and enhancing are left to the recorders that already have them', async () => {
        state.actionDetails['/actions/combat/cow'] = { type: '/action_types/combat', outputItems: [] };
        state.actionDetails['/actions/milking/cow'] = {
            type: '/action_types/milking',
            outputItems: [{ itemHrid: '/items/milk', count: 1 }],
        };

        await recorder._onActionCompleted({
            endCharacterAction: { id: 2, actionHrid: '/actions/combat/cow', currentCount: 1 },
        });
        await recorder._onActionCompleted({
            endCharacterAction: { id: 3, actionHrid: '/actions/milking/cow', currentCount: 1 },
        });

        expect(state.saved).toBeNull();
    });

    test('nothing is recorded while the setting is off', async () => {
        state.settingOn = false;
        await recorder._onActionCompleted({
            endCharacterAction: { id: 4, actionHrid: '/actions/cooking/cheese', currentCount: 1 },
        });
        expect(state.saved).toBeNull();
    });

    test('nothing is recorded once storage has refused a write', async () => {
        state.quota = true;
        await recorder._onActionCompleted({
            endCharacterAction: { id: 5, actionHrid: '/actions/cooking/cheese', currentCount: 1 },
        });
        expect(state.saved).toBeNull();
    });

    test('an unpriceable recipe is counted as uncounted rather than valued', async () => {
        state.prices = {};
        await recorder._onActionCompleted({
            endCharacterAction: { id: 6, actionHrid: '/actions/cooking/cheese', currentCount: 1 },
        });

        // Not valued — nothing is added to either half — but recorded as an
        // action the day's figure is short by, so the panel can say so
        const [row] = state.saved.rows;
        expect(row).toMatchObject({ outputValue: 0, inputValue: 0, actions: 0, unpricedActions: 1 });
    });

    test('an input with no price does not let its outputs be counted as income', async () => {
        // The whole reason this recorder exists: counting the gross of a recipe
        // whose inputs could not be priced reports a crafting day as several
        // times the profit it was
        state.prices = { '/items/cheese': 10 };
        await recorder._onActionCompleted({
            endCharacterAction: { id: 61, actionHrid: '/actions/cooking/cheese', currentCount: 1 },
        });

        const [row] = state.saved.rows;
        expect(row.outputValue).toBe(0);
        expect(row.unpricedActions).toBe(1);
    });
});

describe('a run’s first message', () => {
    test('a batch in the first message after login is counted in full from the queued counter', async () => {
        const queued = { id: 20, actionHrid: '/actions/cooking/cheese', currentCount: 10 };
        recorder._onCharacterInitialized({ characterActions: [queued], offlineItems: [] });
        await recorder._onActionCompleted({ endCharacterAction: { ...queued, currentCount: 13 } });

        // Three completions (efficiency repeats batched into one message), not one
        expect(state.saved.rows.find((entry) => entry.d === TODAY).actions).toBe(3);
    });

    test('an action added to the queue mid-session is baselined when it arrives', async () => {
        recorder._seedCounts([{ id: 21, actionHrid: '/actions/cooking/cheese', currentCount: 0 }]);
        await recorder._onActionCompleted({
            endCharacterAction: { id: 21, actionHrid: '/actions/cooking/cheese', currentCount: 3 },
        });
        expect(state.saved.rows.find((entry) => entry.d === TODAY).actions).toBe(3);
    });

    test('a baseline already running is not overwritten by a later queue update', async () => {
        const action = { id: 22, actionHrid: '/actions/cooking/cheese', currentCount: 0 };
        recorder._seedCounts([action]);
        await recorder._onActionCompleted({ endCharacterAction: { ...action, currentCount: 2 } });
        recorder._seedCounts([{ ...action, currentCount: 0 }]);
        await recorder._onActionCompleted({ endCharacterAction: { ...action, currentCount: 4 } });
        expect(state.saved.rows.find((entry) => entry.d === TODAY).actions).toBe(4);
    });
});

describe('the action-counter map', () => {
    test('a long-running action is not evicted by two hundred short ones', async () => {
        const long = { id: 'long', actionHrid: '/actions/cooking/cheese', currentCount: 1 };
        await recorder._onActionCompleted({ endCharacterAction: long });

        // Two hundred other actions go past, each touching the map once
        for (let i = 0; i < 200; i += 1) {
            await recorder._onActionCompleted({
                endCharacterAction: { id: `other${i}`, actionHrid: '/actions/cooking/cheese', currentCount: 1 },
            });
            // …and the long one ticks between them, which must move it to the
            // end of the eviction order rather than leaving it first-seen
            await recorder._onActionCompleted({ endCharacterAction: { ...long, currentCount: 2 + i } });
        }

        state.saved = null;
        await recorder._onActionCompleted({ endCharacterAction: { ...long, currentCount: 300 } });

        // 300 minus the 201 already counted for it, not a re-baselined 1
        const row = state.saved.rows.find((entry) => entry.d === TODAY);
        expect(row.actions).toBeGreaterThan(0);
        expect(recorder._completedSince({ ...long, currentCount: 305 })).toBe(5);
    });
});

describe('a character switch mid-read', () => {
    test('the departing character’s rows are never adopted by the arriving one', async () => {
        // The read is in flight when the switch lands
        const load = recorder.load();
        recorder._forget();
        await load;

        expect(recorder._rows).toEqual([]);
    });
});

describe('not losing what is already stored', () => {
    test('the stored months are read before the first write, so the save cannot delete them', async () => {
        state.stored = [
            { d: '2026-01-01', outputValue: 5, inputValue: 1, actions: 1, offlineProfit: 0 },
            { d: '2026-02-01', outputValue: 7, inputValue: 2, actions: 1, offlineProfit: 0 },
        ];

        await recorder._onActionCompleted({
            endCharacterAction: { id: 11, actionHrid: '/actions/cooking/cheese', currentCount: 1 },
        });

        const days = state.saved.rows.map((row) => row.d);
        expect(days).toContain('2026-01-01');
        expect(days).toContain('2026-02-01');
        expect(days).toContain(TODAY);
    });

    test('a day past retention is dropped', async () => {
        state.stored = [{ d: '2020-01-01', outputValue: 5, inputValue: 1, actions: 1, offlineProfit: 0 }];
        await recorder._onActionCompleted({
            endCharacterAction: { id: 12, actionHrid: '/actions/cooking/cheese', currentCount: 1 },
        });
        expect(state.saved.rows.map((row) => row.d)).not.toContain('2020-01-01');
    });

    test('nothing is written before login, when there is no character to write it under', async () => {
        state.charId = null;
        await recorder._onActionCompleted({
            endCharacterAction: { id: 13, actionHrid: '/actions/cooking/cheese', currentCount: 1 },
        });
        expect(state.saved).toBeNull();
    });
});

describe('offline income', () => {
    test('is valued with absurd asks held, as the online rows it is stored beside are', async () => {
        const marketValues = await import('../../utils/market-values.js');
        marketValues.adoptStoredRangeState(true, Date.now());
        onTestFinished(() => marketValues.adoptStoredRangeState(false, Date.now() + 1));
        state.offlineHeld.length = 0;

        recorder._onCharacterInitialized({
            character: { id: 'char1', lastOfflineTime: '2026-03-01T00:00:00Z' },
            currentTimestamp: new Date().toISOString(),
            offlineItems: [{ itemHrid: '/items/cheese', offlineCount: 3 }],
        });
        await vi.waitFor(() => expect(state.offlineHeld).toEqual([true]));
    });

    test('is recorded on its own row, apart from production', async () => {
        recorder._onCharacterInitialized({
            offlineItems: [{ itemHrid: '/items/cheese', offlineCount: 3 }],
            currentTimestamp: new Date().toISOString(),
            character: { lastOfflineTime: new Date(Date.now() - 3600_000).toISOString() },
        });
        await vi.waitFor(() => expect(state.saved).not.toBeNull());

        const row = state.saved.rows.find((entry) => entry.d === TODAY);
        expect(row.offlineProfit).toBe(1000);
        expect(row.outputValue).toBe(0);
    });

    test('two sessions on one day are kept apart, and the same session twice counts once', async () => {
        const login = (hours) => ({
            offlineItems: [{ itemHrid: '/items/cheese', offlineCount: 3 }],
            currentTimestamp: new Date().toISOString(),
            character: { lastOfflineTime: new Date(Date.now() - hours * 3600_000).toISOString() },
        });
        const sessionCount = () =>
            Object.keys(state.saved?.rows.find((entry) => entry.d === TODAY)?.offlineSessions ?? {}).length;
        const first = login(3);
        recorder._onCharacterInitialized(first);
        await vi.waitFor(() => expect(sessionCount()).toBe(1));
        state.stored = state.saved.rows;
        recorder._onCharacterInitialized(login(1));
        await vi.waitFor(() => expect(sessionCount()).toBe(2));
        state.stored = state.saved.rows;
        recorder._onCharacterInitialized(first);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(sessionCount()).toBe(2);
        const row = state.saved.rows.find((entry) => entry.d === TODAY);
        expect(row.offlineProfit).toBe(2000);
    });

    test('a session with an unpriced item is saved flagged, a whole one is not', async () => {
        const login = (hours, items) => ({
            offlineItems: items,
            currentTimestamp: new Date().toISOString(),
            character: { lastOfflineTime: new Date(Date.now() - hours * 3600_000).toISOString() },
        });
        recorder._onCharacterInitialized(login(3, [{ itemHrid: '/items/cheese', offlineCount: 3 }]));
        await vi.waitFor(() => expect(state.saved).not.toBeNull());
        let row = state.saved.rows.find((entry) => entry.d === TODAY);
        expect(row.offlinePartial).toBeUndefined();
        state.stored = state.saved.rows;
        recorder._onCharacterInitialized(login(1, [{ itemHrid: '/items/unpriced', offlineCount: 1, partial: true }]));
        await vi.waitFor(() => expect(Object.keys(state.saved.rows[0].offlineSessions)).toHaveLength(2));
        row = state.saved.rows.find((entry) => entry.d === TODAY);
        expect(Object.keys(row.offlinePartial)).toHaveLength(1);
        expect(row.offlineProfit).toBe(2000);
    });

    test('what an enhanced item’s levels were counted at is saved with its session', async () => {
        const levels = { '/items/cheese_brush': { 0: 1000, 2: null } };
        recorder._onCharacterInitialized({
            offlineItems: [{ itemHrid: '/items/cheese_brush', offlineCount: 1, levels }],
            currentTimestamp: new Date().toISOString(),
            character: { lastOfflineTime: new Date(Date.now() - 3600_000).toISOString() },
        });
        await vi.waitFor(() => expect(state.saved).not.toBeNull());
        const row = state.saved.rows.find((entry) => entry.d === TODAY);
        expect(row.offlineLevels).toEqual({ [Object.keys(row.offlineSessions)[0]]: levels });
    });

    test('a login with no offline session records nothing', async () => {
        recorder._onCharacterInitialized({ offlineItems: [], currentTimestamp: new Date().toISOString() });
        expect(state.saved).toBeNull();
    });
});

describe('offline income of the login that opened the page', () => {
    // The recorder is started once the page has drawn, after `character_initialized` has already fired
    const login = (id = 'char1') => ({
        offlineItems: [{ itemHrid: '/items/cheese', offlineCount: 3 }],
        currentTimestamp: new Date().toISOString(),
        character: { id, lastOfflineTime: new Date(Date.now() - 3600_000).toISOString() },
    });
    const offline = () => state.saved?.rows.find((entry) => entry.d === TODAY)?.offlineProfit ?? 0;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

    beforeEach(() => {
        recorder.cleanup();
        recorder._forget();
    });
    afterEach(() => {
        recorder.cleanup();
        state.login = null;
        state.containers = null;
    });

    test('is recorded when the recorder starts, and once however often it is read', async () => {
        state.login = login();
        await recorder.initialize();
        await vi.waitFor(() => expect(offline()).toBe(1000));

        // Turned off and on again, and the same login delivered as an event
        state.stored = state.saved.rows;
        recorder.cleanup();
        await recorder.initialize();
        recorder._onCharacterInitialized(state.login);
        await settle();
        expect(offline()).toBe(1000);
        expect(Object.keys(state.saved.rows.at(-1).offlineSessions)).toHaveLength(1);
    });

    test('is not recorded from a login of another character, or with recording off', async () => {
        state.login = login('char2');
        await recorder.initialize();
        await settle();
        recorder.cleanup();
        state.login = login();
        state.settingOn = false;
        await recorder.initialize();
        await settle();
        expect(state.saved).toBeNull();
    });

    test('is recorded for a character whose predecessor’s rows are still held', async () => {
        // Read while not recording, so nothing cleared them at the switch; the load itself drops them
        await recorder.load();
        state.charId = 'char2';
        state.login = login('char2');
        await recorder.initialize();
        await vi.waitFor(() => expect(offline()).toBe(1000));
        expect(state.saved.charId).toBe('char2');
    });

    test.each(['the chest values', 'the saved days'])(
        'two logins back to back are both recorded, the second landing while the first waits for %s',
        async (waitsFor) => {
            state.stored = [{ d: TODAY, outputValue: 7, inputValue: 0, actions: 1, offlineProfit: 0 }];
            const releases = [];
            const gate = () => new Promise((resolve) => releases.push(resolve));
            const storeLoad = recorder._store.load;
            onTestFinished(() => {
                recorder._store.load = storeLoad;
            });
            if (waitsFor === 'the chest values') state.containers = { initialize: gate };
            else {
                recorder._store.load = vi.fn(async (charId) => {
                    await gate();
                    return storeLoad(charId);
                });
            }
            const second = login();
            second.character.lastOfflineTime = new Date(Date.now() - 600_000).toISOString();

            recorder._onCharacterInitialized(login());
            await settle();
            recorder._onCharacterInitialized(second);
            await settle();
            // In either order
            for (const release of releases.splice(0).reverse()) release();
            await settle();
            for (const release of releases.splice(0)) release();
            await vi.waitFor(() => expect(offline()).toBe(2000));

            const row = state.saved.rows.find((entry) => entry.d === TODAY);
            expect(Object.keys(row.offlineSessions)).toHaveLength(2);
            expect(row.outputValue).toBe(7);
        }
    );

    test('a session still waiting at a switch is not filed under the arriving character', async () => {
        let ready;
        state.containers = { initialize: () => new Promise((resolve) => (ready = resolve)) };
        recorder._onCharacterInitialized(login());
        recorder._forget();
        state.charId = 'char2';
        await recorder.load();
        ready(true);
        await settle();
        expect(state.saved).toBeNull();
    });

    test('waits for the chest values it will be priced with', async () => {
        let ready;
        state.containers = { initialize: () => new Promise((resolve) => (ready = resolve)) };
        state.login = login();
        await recorder.initialize();
        await settle();
        expect(state.saved).toBeNull();
        ready(true);
        await vi.waitFor(() => expect(offline()).toBe(1000));
    });
});

describe('an offline session recorded across a character switch', () => {
    test('is never filed under the character who arrived while the rows were read', async () => {
        // The Welcome Back payload is read, then the rows behind it — and a
        // switch lands inside that read
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const storeLoad = recorder._store.load;
        recorder._store.load = vi.fn(async (charId) => {
            await gate;
            return storeLoad(charId);
        });

        recorder._onCharacterInitialized({
            offlineItems: [{ itemHrid: '/items/cheese', offlineCount: 3 }],
            currentTimestamp: new Date().toISOString(),
            character: { lastOfflineTime: new Date(Date.now() - 3600_000).toISOString() },
        });

        recorder._forget();
        state.charId = 'char2';
        // The arriving character starts its own read, so `_charId` names them
        const arriving = recorder.load();
        release();
        await arriving;
        await new Promise((resolve) => setTimeout(resolve, 0));

        // char1's offline profit must not be written, least of all under char2
        expect(state.saved).toBeNull();

        recorder._store.load = storeLoad;
    });
});
