/** @vitest-environment happy-dom */
/** Which inventory tiles the queue dots mark; the queue is read by the real material calculator */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const world = vi.hoisted(() => ({
    settings: {},
    actions: [],
    inventory: [],
    listeners: new Map(),
    providers: new Map(),
    details: {
        '/actions/crafting/bow': {
            type: '/action_types/crafting',
            inputItems: [{ itemHrid: '/items/log', count: 3 }],
        },
        '/actions/crafting/refine': { type: '/action_types/crafting', upgradeItemHrid: '/items/sword' },
        '/actions/enhancing/enhance': { type: '/action_types/enhancing' },
        '/actions/alchemy/transmute': { type: '/action_types/alchemy' },
        '/actions/combat/den': {
            type: '/action_types/combat',
            combatZoneInfo: { dungeonInfo: { keyItemHrid: '/items/den_key' } },
        },
    },
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (key) => world.settings[key], getSettingValue: (_key, fallback) => fallback },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => world.actions,
        getInventory: () => world.inventory,
        getActionDetails: (hrid) => world.details[hrid],
        getItemDetails: (hrid) =>
            ({
                '/items/sword': {
                    enhancementCosts: [
                        { itemHrid: '/items/shard', count: 2 },
                        { itemHrid: '/items/coin', count: 9 },
                    ],
                },
                '/items/gem': { sellPrice: 1000, alchemyDetail: { bulkMultiplier: 1 } },
            })[hrid] || {},
        getInitClientData: () => ({
            itemDetailMap: Object.fromEntries(
                ['log', 'sword', 'shard', 'mirror', 'gem', 'catalyst', 'coin', 'den_key'].map((id) => [
                    `/items/${id}`,
                    {},
                ])
            ),
        }),
        on: (event, cb) => world.listeners.set(event, cb),
        off: (event) => world.listeners.delete(event),
    },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: {
        onUpdate: (cb) => world.listeners.set('loadouts', cb),
        offUpdate: () => world.listeners.delete('loadouts'),
    },
}));
vi.mock('./inventory-badge-manager.js', () => ({
    default: {
        registerProvider: (name, fn) => world.providers.set(name, fn),
        unregisterProvider: (name) => world.providers.delete(name),
    },
}));
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map(), drinks: [] }),
    resolveLoadoutContext: () => ({ equipment: new Map(), drinks: [] }),
    loadoutDrinks: () => [],
}));

const { default: queueDots } = await import('./queue-dots.js');

const STACKS = [
    ['log', 0, 100],
    ['sword', 0, 1],
    ['sword', 5, 1],
    ['shard', 0, 4],
    ['mirror', 0, 50],
    ['gem', 0, 20],
    ['catalyst', 0, 9],
    ['coin', 0, 5000],
    ['den_key', 0, 7],
];

const tile = (id, level) =>
    `<div class="Item_itemContainer__a" data-key="${id}${level ? `+${level}` : ''}">` +
    `<div class="Item_item__b"><svg><use href="#${id}"></use></svg>` +
    `<div class="Item_enhancementLevel__c">${level ? `+${level}` : ''}</div></div></div>`;

const hovers = () =>
    Object.fromEntries(
        [...document.querySelectorAll('.toolasha-queue-dot')].map((dot) => [
            dot.closest('[data-key]').dataset.key,
            dot.title,
        ])
    );

const craft = (fields) => ({ actionHrid: '/actions/crafting/bow', currentCount: 0, ...fields });
const counted = (maxCount) => ({ hasMaxCount: true, maxCount });
const forever = 'Your queue uses this until it runs out.';

beforeEach(() => {
    vi.useFakeTimers();
    world.settings = { inventory_queueDots: true };
    world.actions = [];
    world.inventory = STACKS.map(([id, enhancementLevel, count]) => ({
        itemHrid: `/items/${id}`,
        enhancementLevel,
        count,
        itemLocationHrid: '/item_locations/inventory',
    }));
    document.body.innerHTML = `<div class="Inventory_items__x">${STACKS.map(([id, level]) => tile(id, level)).join('')}</div>`;
});

afterEach(() => {
    queueDots.cleanup();
    vi.useRealTimers();
});

describe('queue dots', () => {
    test.each([
        ['nothing queued', [], {}],
        ['a counted craft', [craft(counted(400))], { log: 'Your queue needs 1,200, you hold 100.' }],
        ['a craft within stock', [craft(counted(10))], { log: 'Your queue uses 30 of the 100 you hold.' }],
        ['an unlimited craft', [craft({})], { log: forever }],
        ['a finished row', [craft({ ...counted(10), currentCount: 10 })], {}],
        [
            'an unlimited upgrade of a +5 copy',
            [
                {
                    actionHrid: '/actions/crafting/refine',
                    primaryItemHash: '1::/item_locations/inventory::/items/sword::5',
                },
            ],
            { 'sword+5': forever },
        ],
        [
            'an unlimited +5 enhance',
            [
                {
                    actionHrid: '/actions/enhancing/enhance',
                    primaryItemHash: '1::/item_locations/inventory::/items/sword::5',
                    secondaryItemHash: '1::/item_locations/inventory::/items/mirror::0',
                },
            ],
            { 'sword+5': forever, shard: forever, mirror: forever },
        ],
        [
            'a transmute with a catalyst',
            [
                {
                    actionHrid: '/actions/alchemy/transmute',
                    ...counted(5),
                    currentCount: 0,
                    primaryItemHash: '1::/item_locations/inventory::/items/gem::0',
                    secondaryItemHash: '1::/item_locations/inventory::/items/catalyst::0',
                },
            ],
            {
                gem: 'Your queue uses 5 of the 20 you hold.',
                catalyst: 'Your queue uses up to 5 of the 9 you hold.',
            },
        ],
        [
            'a dungeon row',
            [{ actionHrid: '/actions/combat/den', ...counted(3), currentCount: 1 }],
            { den_key: "Your queue's dungeon runs use this." },
        ],
        [
            'a counted +5 enhance',
            [
                {
                    actionHrid: '/actions/enhancing/enhance',
                    ...counted(10),
                    currentCount: 0,
                    primaryItemHash: '1::/item_locations/inventory::/items/sword::5',
                    secondaryItemHash: '1::/item_locations/inventory::/items/mirror::0',
                },
            ],
            {
                'sword+5': 'Your queue uses 1 of the 1 you hold.',
                shard: 'Your queue needs up to 20, you hold 4.',
                mirror: 'Your queue uses up to 10 of the 50 you hold.',
            },
        ],
        ['a done row without a count', [craft({ isDone: true })], {}],
        ['a plain combat row', [{ actionHrid: '/actions/combat/fly', currentCount: 0 }], {}],
    ])('%s', (_name, actions, expected) => {
        world.actions = actions;
        queueDots.initialize();
        vi.runAllTimers();
        expect(hovers()).toEqual(expected);
    });

    test.each(['actions_updated', 'talismans_updated', 'loadouts'])(
        'follows %s and leaves nothing behind when turned off',
        (event) => {
            queueDots.initialize();
            vi.runAllTimers();
            world.actions = [craft({})];
            world.listeners.get(event)();
            vi.runAllTimers();
            expect(hovers()).toEqual({ log: forever });

            queueDots.cleanup();
            expect(hovers()).toEqual({});
            expect(world.listeners.size).toBe(0);
            expect(world.providers.size).toBe(0);
        }
    );
});
