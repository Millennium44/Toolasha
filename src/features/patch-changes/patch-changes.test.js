/**
 * @vitest-environment happy-dom
 *
 * What the patch changed, from login to panel: every way it can end, on real rows of the game's data before and
 * after one update. The recipe update is an edit of a real recipe, since that update changed none.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const state = vi.hoisted(() => ({
    enabled: true,
    clientData: null,
    characterId: '1',
    characters: {},
    stored: new Map(),
    unreadable: new Set(),
    refuseWrites: false,
    writes: 0,
    handlers: new Map(),
    pricesLoaded: true,
    prices: {},
    server: 'live',
    ironCow: false,
    failCosting: false,
    costed: [],
    yields: 0,
    reads: 0,
    /** Called with each key read, to act in the middle of the work */
    onRead: null,
    /** Held back until released, to act in the middle of the work */
    gate: null,
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => state.enabled, getSettingValue: (_key, fallback) => fallback, Z_FLOATING_PANEL: 100 },
}));
vi.mock('../../core/data-manager.js', () => {
    const mine = () => state.characters[state.characterId] || {};
    return {
        default: {
            get characterData() {
                return mine().characterData || {};
            },
            get characterItems() {
                return mine().items || [];
            },
            getInitClientData: () => state.clientData,
            getActionDetails: (hrid) => state.clientData.actionDetailMap[hrid] || null,
            getItemDetails: (hrid) => state.clientData.itemDetailMap[hrid] || null,
            getCurrentCharacterId: () => state.characterId,
            getEquipment: () => new Map(Object.entries(mine().worn || {})),
            getEquippedAbilities: () => mine().abilities || [],
            getSlottedTalismans: () => mine().talismans || [],
            getSkills: () => mine().skills || [],
            getCurrentActions: () => mine().queue || [],
            getHouseRoomLevel: () => mine().roomLevel || 0,
            getInventory: () => mine().items || [],
            on: (event, handler) => state.handlers.set(event, [...(state.handlers.get(event) || []), handler]),
            off: (event, handler) =>
                state.handlers.set(
                    event,
                    (state.handlers.get(event) || []).filter((h) => h !== handler)
                ),
        },
    };
});
vi.mock('../../core/storage.js', () => {
    const at = (key, store = 'settings') => `${store}:${key}`;
    return {
        default: {
            tryGet: async (key, store) => {
                state.onRead?.(key);
                if (key === 'patchChanges') state.reads++;
                if (state.unreadable.has(key)) return null;
                const found = state.stored.has(at(key, store));
                return { found, value: found ? structuredClone(state.stored.get(at(key, store))) : null };
            },
            update: async (key, mutate, store) => {
                // It reads what it changes
                if (key === 'patchChanges') state.reads++;
                if (state.refuseWrites || state.unreadable.has(key)) return null;
                const next = mutate(structuredClone(state.stored.get(at(key, store))));
                if (next === undefined) return { written: false, value: state.stored.get(at(key, store)) };
                state.writes++;
                state.stored.set(at(key, store), structuredClone(next));
                return { written: true, value: next };
            },
        },
    };
});
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => state.pricesLoaded, fetch: async () => null },
}));
// Input cost against sale, an hour of 3600 s: what the panel does with the answers is the subject here. That the real
// calculator costs the recipe it is handed is tested in profit-calculator.test.js
vi.mock('../market/profit-calculator.js', () => ({
    default: {
        calculateProfit: async (itemHrid, { actionHrid, recipe }) => {
            if (state.failCosting) throw new Error('no context');
            const action = recipe || state.clientData.actionDetailMap[actionHrid];
            state.costed.push(action);
            const inputs = [...action.inputItems];
            if (action.upgradeItemHrid) inputs.push({ itemHrid: action.upgradeItemHrid, count: 1 });
            const price = (hrid) => state.prices[hrid];
            const cost = inputs.reduce((sum, row) => sum + row.count * (price(row.itemHrid) ?? 0), 0);
            const perHour = 3600 / (action.baseTimeCost / 1e9);
            return {
                profitPerHour: ((price(itemHrid) ?? 0) * action.outputItems[0].count - cost) * perHour,
                hasMissingPrices: [itemHrid, ...inputs.map((row) => row.itemHrid)].some((h) => price(h) === undefined),
            };
        },
    },
}));
vi.mock('../combat/labyrinth-rules.js', () => ({ rulesServer: () => state.server }));
vi.mock('../../utils/ironcow-valuation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isIronCowCharacter: () => state.ironCow,
}));
vi.mock('../../utils/background-work.js', () => ({
    yieldToEventLoop: async () => {
        state.yields++;
    },
    runInBackground: async (_name, work) => {
        await state.gate;
        return work();
    },
}));
vi.mock('../../utils/panel-geometry.js', () => ({
    restoreGeometry: async () => {},
    saveGeometry: async () => {},
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    saveOpenState: async () => {},
    reopenIfLeftOpen: async () => {},
    clampPanelToViewport: () => {},
    markPanelInteracted: () => {},
}));

const { AFTER_PATCH, BEFORE_PATCH } = await import('../../__fixtures__/wire/patch-tables.js');
const { PatchChanges, RECORD_KEY, RECORD_STORE } = await import('./patch-changes.js');
const { registeredCommands } = await import('../../utils/command-registry.js');
const { dismissAllToasts } = await import('../../utils/toast.js');

const COMMAND = 'What the patch changed';
const SWORD = '/actions/cheesesmithing/verdant_sword';
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const panelText = () => document.getElementById('toolasha-patch-changes-panel')?.textContent ?? null;
const toastText = () => document.querySelector('.toolasha-toast')?.textContent ?? null;
const record = () => state.stored.get(`${RECORD_STORE}:${RECORD_KEY}`);
const command = () => registeredCommands().find(({ name }) => name === COMMAND);
/** A later build of the newer data with an edit made to it */
const build = (day, edit = () => {}) => {
    const data = structuredClone(AFTER_PATCH);
    data.versionTimestamp = `2026-12-${day}T00:00:00Z`;
    edit(data);
    return data;
};
const loadout = (name, gear, more = {}) => ({
    name,
    actionTypeHrid: '/action_types/combat',
    useExactEnhancement: true,
    wearableMap: {
        '/item_locations/neck': '',
        ...Object.fromEntries(
            Object.entries(gear).map(([slot, [item, level]]) => [
                `/item_locations/${slot}`,
                `1::/item_locations/inventory::/items/${item}::${level}`,
            ])
        ),
    },
    abilityMap: { 1: '', 2: '' },
    foodItemHrids: ['', '', ''],
    drinkItemHrids: ['', '', ''],
    ...more,
});

let feature = null;
/** A login with this game data, on a page loaded again */
async function login(clientData, characterId = '1') {
    feature?.disable();
    dismissAllToasts();
    Object.assign(state, { clientData, characterId });
    feature = new PatchChanges();
    feature.initialize();
    await settle();
}
async function open() {
    command().run();
    await settle();
    return panelText();
}

beforeEach(() => {
    Object.assign(state, {
        enabled: true,
        characters: {
            1: {
                worn: { '/item_locations/two_hand': { itemHrid: '/items/arcane_bow', enhancementLevel: 5 } },
                skills: [{ skillHrid: '/skills/cheesesmithing', level: 50 }],
            },
            2: {},
        },
        stored: new Map(),
        unreadable: new Set(),
        refuseWrites: false,
        writes: 0,
        handlers: new Map(),
        pricesLoaded: true,
        prices: { '/items/verdant_cheese': 100, '/items/cheese_sword': 500, '/items/verdant_sword': 4000 },
        server: 'live',
        ironCow: false,
        failCosting: false,
        costed: [],
        yields: 0,
        reads: 0,
        gate: null,
        onRead: null,
    });
});
afterEach(() => {
    feature?.disable();
    feature = null;
    dismissAllToasts();
    document.body.replaceChildren();
});

describe('how a login can end', () => {
    test('first run: the copy is kept quietly', async () => {
        await login(BEFORE_PATCH);
        expect(toastText()).toBeNull();
        expect(record().patches).toEqual([]);
        expect(await open()).toContain('No change since the game data of Nov 28, 2026');
    });

    test('an update that touches worn gear: one notice, one panel, and the panel again until the next one', async () => {
        await login(BEFORE_PATCH);
        await login(AFTER_PATCH);
        expect(toastText()).toContain('The game update changed 1 thing you use.');

        document.querySelector('.toolasha-toast').click();
        await settle();
        expect(panelText()).toContain('Changed since the game data of Nov 28, 2026');
        expect(panelText()).toContain('Arcane Bow +5 (worn)attack interval: 3.2 s -> 3 s');
        expect(record().chars['1']).toEqual({ base: 0, seen: 1, told: 1 });

        await login(AFTER_PATCH);
        expect(toastText()).toBeNull();
        expect(await open()).toContain('attack interval: 3.2 s -> 3 s');
    });

    test('an unread update stays through reloads, without a second notice', async () => {
        await login(BEFORE_PATCH);
        await login(AFTER_PATCH);
        const { writes } = state;
        await login(AFTER_PATCH);
        expect(toastText()).toBeNull();
        expect(state.writes).toBe(writes);
        expect(record().chars['1'].seen).toBe(0);
    });

    test('an update that touches nothing of the character: no notice, and the panel says so', async () => {
        state.characters[1] = {};
        await login(BEFORE_PATCH);
        await login(AFTER_PATCH);
        expect(toastText()).toBeNull();
        expect(await open()).toContain('Nothing you wear, use or have planned changed.');
    });

    test('a build with the same content', async () => {
        await login(AFTER_PATCH);
        await login(build(28));
        expect(toastText()).toBeNull();
        expect(await open()).toContain('No change since the game data of Dec');
    });

    test('a copy that cannot be read is neither replaced nor compared', async () => {
        await login(BEFORE_PATCH);
        state.unreadable.add(RECORD_KEY);
        await login(AFTER_PATCH);
        expect(toastText()).toBeNull();
        expect(await open()).toContain('could not be read, so what changed is unknown');
        state.unreadable.clear();
        await login(AFTER_PATCH);
        expect(toastText()).toContain('1 thing you use');
    });

    test('a damaged copy starts over and says so', async () => {
        await login(BEFORE_PATCH);
        record().tables = '{"items":';
        await login(AFTER_PATCH);
        expect(toastText()).toBeNull();
        expect(await open()).toContain('was damaged, so what the last update changed is unknown');
    });

    test('a write that fails says nothing now and finds the update at the next login', async () => {
        await login(BEFORE_PATCH);
        state.refuseWrites = true;
        await login(AFTER_PATCH);
        expect(toastText()).toBeNull();
        state.refuseWrites = false;
        await login(AFTER_PATCH);
        expect(toastText()).toContain('1 thing you use');
    });

    test('and an ignored notice is not said again by an update that touches nothing', async () => {
        await login(BEFORE_PATCH);
        await login(AFTER_PATCH);
        await login(build(28, (d) => (d.itemDetailMap['/items/milk'].sellPrice += 1)));
        expect(toastText()).toBeNull();
        const text = await open();
        expect(text).toContain('attack interval: 3.2 s -> 3 s');
    });

    test('a login with nothing new reads the record once and writes nothing', async () => {
        await login(BEFORE_PATCH);
        Object.assign(state, { reads: 0, writes: 0 });
        await login(BEFORE_PATCH);
        expect([state.reads, state.writes]).toEqual([1, 0]);
    });

    test('a damaged copy of the same build is found when the panel opens, and replaced', async () => {
        await login(AFTER_PATCH);
        record().tables = record().tables.slice(0, 900);
        await login(AFTER_PATCH);
        expect(await open()).toContain('was damaged');
        await login(build(28, (d) => (d.itemDetailMap['/items/arcane_bow'].sellPrice += 1)));
        expect(await open()).toContain('Arcane Bow');
    });

    test('a copy cut another way says so, and is compared again from the next update', async () => {
        await login(BEFORE_PATCH);
        record().cut = 0;
        await login(AFTER_PATCH);
        expect(toastText()).toBeNull();
        expect(await open()).toContain('Toollennium now keeps other numbers than before');
        await login(build(28, (d) => (d.itemDetailMap['/items/arcane_bow'].sellPrice += 1)));
        expect(await open()).toContain('Arcane Bow');
    });

    test('an update that could not be saved is unknown, not "no change"', async () => {
        await login(BEFORE_PATCH);
        state.refuseWrites = true;
        await login(AFTER_PATCH);
        const text = await open();
        expect(text).toContain('so whether anything changed is unknown');
        expect(text).not.toContain('No change');
    });

    test('an update taken back is not listed as if it stood', async () => {
        await login(BEFORE_PATCH);
        await login(AFTER_PATCH);
        await login(BEFORE_PATCH);
        expect(toastText()).toBeNull();
        const text = await open();
        expect(text).toContain('The game data in use is older');
        expect(text).not.toContain('Arcane Bow');
        expect(record().chars['1'].seen).toBe(0);
        // Nor to a character the update is still news to
        state.characters[2] = state.characters[1];
        await login(BEFORE_PATCH, '2');
        expect(toastText()).toBeNull();
    });

    test('a page that is not a game server keeps nothing', async () => {
        state.server = null;
        await login(AFTER_PATCH);
        expect(record()).toBeUndefined();
        expect(await open()).toContain('This page is not a game server');
    });

    test('newer data arriving after the login is compared then, and an open panel shows it', async () => {
        await login(BEFORE_PATCH);
        await open();
        state.clientData = AFTER_PATCH;
        for (const handler of state.handlers.get('client_data_updated')) handler();
        await settle();
        expect(panelText()).toContain('attack interval: 3.2 s -> 3 s');
        expect(toastText()).toBeNull();
    });
});

describe('what is the character’s', () => {
    test('gear at each level it is used at, loadouts, abilities, drinks and talismans', async () => {
        state.characters[1] = {
            worn: { '/item_locations/body': { itemHrid: '/items/anchorbound_plate_body', enhancementLevel: 10 } },
            abilities: [{ abilityHrid: '/abilities/shield_bash' }],
            characterData: {
                actionTypeDrinkSlotsMap: { '/action_types/milking': [{ itemHrid: '/items/processing_tea' }, null] },
                characterLoadoutMap: {
                    7: loadout(
                        'Tank',
                        { body: ['anchorbound_plate_body', 0] },
                        { abilityMap: { 1: '/abilities/provoke' } }
                    ),
                    8: loadout('Tank', { body: ['anchorbound_plate_body', 10] }),
                    9: loadout('Milk', { body: ['alchemists_top', 0] }, { drinkItemHrids: ['', '', ''] }),
                },
            },
        };
        await login(BEFORE_PATCH);
        await login(AFTER_PATCH);
        const text = await open();
        expect(text).toContain('Anchorbound Plate Body +10 (worn; in loadout Tank)');
        expect(text).toContain('Anchorbound Plate Body (in loadout Tank)auto attack damage: 8% -> 9%');
        expect(text).toContain('Shield Bash (equipped)');
        expect(text).toContain('Provoke (in loadout Tank)expose buff: new');
        expect(text).toContain('Processing Tea (in your food and drink slots)processing: 15% -> 12%');
        expect(text).toContain("Loadout: Milk: Alchemist's Top changed");
    });

    test('loadouts to recheck for the same reason share a line, others keep their own', async () => {
        const set = (name, ...items) => loadout(name, Object.fromEntries(items));
        const plate = ['body', ['anchorbound_plate_body', 0]];
        const top = ['body', ['alchemists_top', 0]];
        state.characters[1] = {
            characterData: {
                characterLoadoutMap: { 1: set('Tank', plate), 2: set('Milk', top), 3: set('Boss', plate) },
            },
        };
        await login(BEFORE_PATCH);
        await login(AFTER_PATCH);
        expect(toastText()).toContain('3 plans or loadouts to recheck');
        const text = await open();
        expect(text).toContain('2 loadouts: Anchorbound Plate Body changed (Tank, Boss)');
        expect(text.match(/Anchorbound Plate Body changed/g)).toHaveLength(1);
        expect(text).toContain("Loadout: Milk: Alchemist's Top changed");
    });

    test('a talisman line at the grade it has', async () => {
        const talismans = [{ modifiers: [{ hrid: '/talisman_modifiers/magic_damage', grade: 3 }] }];
        state.characters[1] = { talismans };
        const grade = (at) => (d) =>
            (d.talismanModifierDetailMap['/talisman_modifiers/magic_damage'].gradeValues[at] = 0.08);
        await login(AFTER_PATCH);
        await login(build(27, grade(0)));
        expect(await open()).toContain('Nothing you wear');
        await login(build(28, grade(2)));
        expect(await open()).toContain('Magic Damage (talisman line in your belt)at grade 3: 6% -> 8%');
    });

    test('plans, queue and pins that use something changed or gone', async () => {
        state.stored.set('settings:goalPlannerGoals_1', [
            { id: 'a', type: 'equipment', itemHrid: '/items/arcane_bow', enhancementLevel: 10 },
            { id: 'b', removedAt: 5 },
            { id: 'c', type: 'house', roomHrid: '/house_rooms/brewery', targetLevel: 2 },
        ]);
        state.stored.set('settings:equipmentSavings_1', {
            targets: { '/items/verdant_sword::5': { itemHrid: '/items/verdant_sword' } },
            abilities: { '/abilities/provoke': {} },
        });
        state.stored.set('settings:pinnedActions_1', JSON.stringify(['/actions/milking/cow', SWORD]));
        state.characters[1] = { queue: [{ actionHrid: SWORD }, { actionHrid: SWORD, isDone: true }], roomLevel: 1 };
        const edit = (d) => {
            delete d.actionDetailMap['/actions/milking/cow'];
            d.actionDetailMap[SWORD].inputItems[0].count = 30;
            // Level 3 is not in the plan; level 1 is built
            for (const level of [1, 3]) d.houseRoomDetailMap['/house_rooms/brewery'].upgradeCostsMap[level][0].count++;
        };
        await login(BEFORE_PATCH);
        await login(build(28, edit));
        const text = await open();
        expect(text).toContain('Goal: Arcane Bow: Arcane Bow changed');
        expect(text).toContain('Goal: Verdant Sword: its recipe changed');
        expect(text).toContain('Goal: Provoke: Provoke changed');
        expect(text).toContain('Pinned: Cow: no longer in the game');
        expect(text).toContain('Pinned: Verdant Sword: the action changed');
        expect(text.match(/Queued: Verdant Sword/g)).toHaveLength(1);
        expect(text).not.toContain('Brewery');
    });

    test('a plan that cannot be read is named, not passed over', async () => {
        state.unreadable.add('goalPlannerGoals_1');
        await login(BEFORE_PATCH);
        await login(AFTER_PATCH);
        expect(await open()).toContain('Could not be read, so not checked: Goal Planner goals');
    });

    test('new items and actions are one count', async () => {
        const without = structuredClone(BEFORE_PATCH);
        delete without.itemDetailMap['/items/milk'];
        delete without.itemDetailMap['/items/cheese'];
        delete without.actionDetailMap['/actions/milking/cow'];
        await login(without);
        await login(AFTER_PATCH);
        expect(await open()).toContain('2 new items and 1 new action');
    });

    test('each character sees its own, from the same update', async () => {
        state.characters[2].abilities = [{ abilityHrid: '/abilities/provoke' }];
        await login(BEFORE_PATCH, '1');
        await login(AFTER_PATCH, '1');
        await open();
        await login(AFTER_PATCH, '2');
        expect(toastText()).toContain('1 thing you use');
        const text = await open();
        expect(text).toContain('Provoke (equipped)');
        expect(text).not.toContain('Arcane Bow');
    });
});

describe('alchemy', () => {
    const LOG = { itemHrid: '/items/arcane_log', count: 5 };

    test('items held, pinned or queued, with the numbers as they were and are', async () => {
        state.stored.set('settings:alchemyItemPins_1', { transmute: ['/items/arcane_log'], decompose: [] });
        state.characters[1] = {
            items: [LOG, { itemHrid: '/items/red_panda_fluff', count: 0 }, { itemHrid: '/items/milk', count: 9 }],
            queue: [
                {
                    actionHrid: '/actions/alchemy/decompose',
                    primaryItemHash: '1::/item_locations/inventory::/items/red_panda_fluff::0',
                },
            ],
        };
        await login(BEFORE_PATCH);
        await login(AFTER_PATCH);
        expect(toastText()).toContain('changed 2 alchemy items, 1 plan or loadout to recheck.');
        const text = await open();
        expect(text).toContain('Alchemy of items you hold, pinned or queued');
        expect(text).toContain('Red Panda Fluff (queued)decompose, Bear Essence: 1,000 -> 4,000');
        expect(text).toContain(
            'Arcane Log (pinned, held)transmute, Redwood Log: 25% -> 20%transmute, Ancient Log: new (5%)'
        );
        expect(text).not.toContain('Milk');
        expect(text).toContain('Red Panda Fluff changed');
    });

    test('what the character does not have is not named, and worn gear keeps its stats apart', async () => {
        state.characters[1].items = [];
        const edit = (d) => (d.itemDetailMap['/items/arcane_bow'].alchemyDetail.transmuteSuccessRate = 0.6);
        await login(AFTER_PATCH);
        await login(build(28, edit));
        expect(toastText()).toBeNull();
        expect(await open()).toContain('Nothing you wear');
    });

    test('coinify: the vendor price counts, and whether it can be done at all', async () => {
        state.characters[1].items = [{ itemHrid: '/items/milk', count: 1 }];
        await login(AFTER_PATCH);
        await login(
            build(28, (d) => {
                Object.assign(d.itemDetailMap['/items/milk'], { sellPrice: 30, itemLevel: 2 });
                d.itemDetailMap['/items/milk'].alchemyDetail.bulkMultiplier = 4;
            })
        );
        const text = await open();
        expect(text).toContain('Milk (held)item level: 1 -> 2items per action: 2 -> 4');
        // 5 times the vendor price for each of the items an action takes
        expect(text).toMatch(/coinify, coins made on success: \d+ -> 600/);
        await login(build(29, (d) => (d.itemDetailMap['/items/milk'].alchemyDetail.isCoinifiable = false)));
        expect(await open()).toContain('can be coinified: yes -> no');
        await login(build(30, (d) => (d.itemDetailMap['/items/milk'].alchemyDetail.isCoinifiable = false)));
        // What the vendor pays is no alchemy of an item that cannot be coinified
        await login(
            build(31, (d) => {
                d.itemDetailMap['/items/milk'].alchemyDetail.isCoinifiable = false;
                d.itemDetailMap['/items/milk'].sellPrice += 7;
            })
        );
        expect(await open()).not.toContain('coinify, coins');
    });

    test('the coins a transmute and a decompose cost, by what the game bills them on', async () => {
        state.characters[1].items = [LOG, { itemHrid: '/items/red_panda_fluff', count: 1 }];
        await login(AFTER_PATCH);
        await login(
            build(28, (d) => {
                Object.assign(d.itemDetailMap['/items/arcane_log'], { sellPrice: 1000 });
                Object.assign(d.itemDetailMap['/items/red_panda_fluff'], { itemLevel: 90 });
            })
        );
        const text = await open();
        const bulk = (hrid) => AFTER_PATCH.itemDetailMap[hrid].alchemyDetail.bulkMultiplier;
        // A fifth of the vendor price, and 5 times the item level and 10, for each item an action takes
        expect(text).toContain(`-> ${(200 * bulk('/items/arcane_log')).toLocaleString('en-US')}`);
        const [was, is] = [80, 90].map((level) => (10 + level) * 5 * bulk('/items/red_panda_fluff'));
        expect(text).toContain(
            `decompose, coins paid: ${was.toLocaleString('en-US')} -> ${is.toLocaleString('en-US')}`
        );
        expect(text).toContain('transmute, coins paid');
    });

    test('more than fits is counted', async () => {
        const rows = Array.from({ length: 33 }, (_, at) => `/items/arcane_log_${at}`);
        const many = (day, dropRate) =>
            build(day, (d) => {
                for (const hrid of rows) {
                    d.itemDetailMap[hrid] = structuredClone(d.itemDetailMap['/items/arcane_log']);
                    d.itemDetailMap[hrid].hrid = hrid;
                    d.itemDetailMap[hrid].alchemyDetail.transmuteDropTable[0].dropRate = dropRate;
                }
            });
        state.characters[1].items = rows.map((itemHrid) => ({ itemHrid, count: 1 }));
        await login(many(28, 0.3));
        await login(many(29, 0.4));
        expect(toastText()).toContain('33 alchemy items');
        expect(await open()).toContain('and 3 more');
    });
});

describe('recipes', () => {
    /** The real sword costs 27 cheese and a sword: 3200 against a sale of 4000 */
    const costs = (count) => (d) => (d.actionDetailMap[SWORD].inputItems[0].count = count);

    beforeEach(() => {
        state.characters[1] = { skills: [{ skillHrid: '/skills/cheesesmithing', level: 50 }] };
    });

    test('one that stopped being profitable, both sides at today’s prices', async () => {
        await login(AFTER_PATCH);
        await login(build(28, costs(40)));
        expect(toastText()).toContain('The game update changed 1 recipe.');
        const text = await open();
        expect(text).toContain('Verdant Sword stopped being profitable');
        expect(text).toMatch(/274\.3K\/h -> -171\.4K\/h/);
    });

    test('a price move alone is no change, nor one that keeps its side', async () => {
        await login(AFTER_PATCH);
        state.prices['/items/verdant_cheese'] = 200;
        await login(build(28));
        expect(toastText()).toBeNull();
        await login(build(29, costs(28)));
        expect(toastText()).toBeNull();
        expect(await open()).toContain('1 other changed recipe: still on the same side of zero');
    });

    test('both sides are costed as the game’s own action is written, but for what changed', async () => {
        await login(AFTER_PATCH);
        await login(build(28, costs(40)));
        const own = state.clientData.actionDetailMap[SWORD];
        // The copy leaves out what is false; every reader takes that and null alike
        const shape = { ...own, retainAllEnhancement: null };
        const was = { ...shape, inputItems: [{ ...own.inputItems[0], count: 27 }] };
        expect(state.costed).toEqual([was, shape]);
    });

    test('a recipe that cannot be costed is unpriced, and the rest is still shown', async () => {
        state.characters[1].worn = {
            '/item_locations/two_hand': { itemHrid: '/items/arcane_bow', enhancementLevel: 0 },
        };
        state.failCosting = true;
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await login(BEFORE_PATCH);
        await login(build(28, costs(40)));
        const text = await open();
        vi.restoreAllMocks();
        expect(text).toContain('Changed but unpriced: Verdant Sword');
        expect(text).toContain('Arcane Bow (worn)');
    });

    test('an unpriced one says so and claims nothing', async () => {
        delete state.prices['/items/cheese_sword'];
        await login(AFTER_PATCH);
        await login(build(28, costs(40)));
        expect(toastText()).toBeNull();
        expect(await open()).toContain('Changed but unpriced: Verdant Sword');
    });

    test('one whose old input is no longer in the game is unpriced, not cheap', async () => {
        await login(AFTER_PATCH);
        await login(
            build(28, (d) => {
                delete d.itemDetailMap['/items/verdant_cheese'];
                d.actionDetailMap[SWORD].inputItems = [{ itemHrid: '/items/cheese', count: 40 }];
            })
        );
        state.prices['/items/cheese'] = 1;
        const text = await open();
        expect(text).toContain('Changed but unpriced: Verdant Sword');
        expect(text).not.toContain('became');
    });

    test('one above the character’s level is left out, and an Iron Cow gets none', async () => {
        state.characters[1].skills[0].level = 10;
        await login(AFTER_PATCH);
        await login(build(28, costs(40)));
        expect(await open()).not.toContain('Recipes');
        state.characters[1].skills[0].level = 50;
        state.ironCow = true;
        expect((command().run(), await open())).not.toContain('Recipes');
    });

    test('one whose old rare drop is no longer in the game is unpriced as well', async () => {
        await login(AFTER_PATCH);
        await login(
            build(28, (d) => {
                delete d.itemDetailMap['/items/small_artisans_crate'];
                d.actionDetailMap[SWORD].rareDropTable = [];
            })
        );
        expect(await open()).toContain('Changed but unpriced: Verdant Sword');
    });

    test('costing many recipes hands the page back in between', async () => {
        let clock = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => (clock += 20));
        await login(AFTER_PATCH);
        await login(build(28, costs(28)));
        vi.restoreAllMocks();
        expect(state.yields).toBeGreaterThan(0);
    });
});

describe('turned off and switched', () => {
    test('unfolding a panel whose update was worked out while it was folded reads it then', async () => {
        await login(BEFORE_PATCH);
        await login(AFTER_PATCH);
        command().run();
        feature.panel.isMinimized = () => true;
        await settle();
        expect(record().chars['1'].seen).toBe(0);
        feature.panel.isMinimized = () => false;
        feature.panel.render();
        await settle();
        expect(panelText()).toContain('Arcane Bow');
        expect(record().chars['1'].seen).toBe(1);
    });

    test('a panel left folded has shown nothing: the notice comes, and opening it unfolds it', async () => {
        await login(BEFORE_PATCH);
        await open();
        feature.panel.isMinimized = () => true;
        const expand = vi.spyOn(feature.panel, 'expand');
        state.clientData = AFTER_PATCH;
        for (const handler of state.handlers.get('client_data_updated')) handler();
        await settle();
        expect(toastText()).toContain('1 thing you use');
        expect(record().chars['1'].seen).toBe(0);

        feature.panel.isMinimized = () => false;
        document.querySelector('.toolasha-toast').click();
        await settle();
        expect(expand).toHaveBeenCalled();
        expect(panelText()).toContain('Arcane Bow');
        expect(record().chars['1'].seen).toBe(1);
    });

    test('turned off mid-session: the panel, the notice, the command and the listener go', async () => {
        await login(BEFORE_PATCH);
        await login(AFTER_PATCH);
        const notice = document.querySelector('.toolasha-toast');
        expect(notice).not.toBeNull();
        feature.disable();
        expect(notice.isConnected).toBe(false);
        feature.initialize();
        await open();
        feature.disable();
        expect(panelText()).toBeNull();
        expect(command()).toBeUndefined();
        expect(state.handlers.get('client_data_updated')).toEqual([]);

        feature.initialize();
        await settle();
        expect(await open()).toContain('Arcane Bow');
    });

    test('turned off while the comparison waits: nothing is written or shown', async () => {
        let release;
        await login(BEFORE_PATCH);
        state.gate = new Promise((resolve) => (release = resolve));
        await login(AFTER_PATCH);
        feature.disable();
        release();
        await settle();
        expect(record().patches).toEqual([]);
        expect(toastText()).toBeNull();
    });

    test('a character switch while the panel is being worked out marks and shows nothing of the other', async () => {
        await login(BEFORE_PATCH);
        await login(AFTER_PATCH);
        state.onRead = (key) => {
            if (key === 'goalPlannerGoals_1') state.characterId = '2';
        };
        command().run();
        await settle();
        expect(panelText()).toContain('Reading what changed...');
        expect(record().chars['1'].seen).toBe(0);
    });

    test('off from the start: no command and nothing read', async () => {
        state.enabled = false;
        await login(AFTER_PATCH);
        expect(command()).toBeUndefined();
        expect(record()).toBeUndefined();
    });
});
