/**
 * Tests for Material Calculator Utility
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { attachTalismanBonuses } from './talisman-bonuses.js';

const state = vi.hoisted(() => ({
    settings: {},
    gameData: null,
    inventory: [],
    currentActions: [],
    equipment: new Map(),
    drinks: [],
    enhancingParams: { enhancingLevel: 1, houseLevel: 0, toolBonus: 0, speedBonus: 0, teas: {}, guzzlingBonus: 1 },
    enhancementResult: { attempts: 1, protectionCount: 0 },
    marketListings: [],
    loadoutContext: null,
}));

vi.mock('../core/config.js', () => ({
    default: {
        getSettingValue: (key, fallback) => (key in state.settings ? state.settings[key] : fallback),
    },
}));

vi.mock('../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => state.gameData,
        getInventory: () => state.inventory,
        getItemDetails: (hrid) => state.gameData?.itemDetailMap?.[hrid] || null,
        getCurrentActions: () => state.currentActions,
        getActionDetails: (hrid) => state.gameData?.actionDetailMap?.[hrid] || null,
        getActionDrinkSlots: () => state.drinks,
        getMarketListings: () => state.marketListings,
    },
}));

vi.mock('./action-context.js', () => {
    const mod = {
        resolveActionContext: () => ({ equipment: state.equipment, drinks: state.drinks }),
    };
    return {
        ...mod,
        resolveLoadoutContext: (actionTypeHrid, id, options) =>
            state.loadoutContext?.(actionTypeHrid, id, options) ?? mod.resolveActionContext(actionTypeHrid),
    };
});

vi.mock('./enhancement-config.js', () => ({
    getEnhancingParams: () => state.enhancingParams,
}));

vi.mock('./enhancement-calculator.js', () => ({
    calculateEnhancement: (run) => state.enhancementRun?.(run) ?? state.enhancementResult,
    protectionKeepChance: () => 0,
    blessedMirrorChance: () => 0,
    mirrorLandingOdds: (usedMirror) => usedMirror.map(() => 1),
}));

/**
 * The reservation ledger, doubled. `utils/inventory-reservations.test.js` owns
 * its arithmetic; what matters here is that a caller with no owner id — which
 * is every caller that existed before the ledger — gets the numbers it always
 * got, and that a caller with one is never charged its own claim.
 */
const ledger = vi.hoisted(() => ({ claims: {} }));
vi.mock('./inventory-reservations.js', () => ({
    onReservationsChanged: () => () => {},
    INVENTORY_LOCATION: '/item_locations/inventory',
    reservedElsewhere: (itemHrid, level, { excludeOwner } = {}) => {
        let total = 0;
        for (const [owner, byItem] of Object.entries(ledger.claims)) {
            if (owner === excludeOwner) continue;
            total += byItem[itemHrid] || 0;
        }
        return total;
    },
    effectiveInventory: (itemHrid, level, { excludeOwner, held } = {}) => {
        let reserved = 0;
        for (const [owner, byItem] of Object.entries(ledger.claims)) {
            if (owner === excludeOwner) continue;
            reserved += byItem[itemHrid] || 0;
        }
        return Math.max(0, held - reserved);
    },
    shortfallNote: (short, itemHrid, level = 0) =>
        `${short} short — reserved elsewhere (${itemHrid}${level > 0 ? ` +${level}` : ''})`,
}));

const {
    calculateMaterialRequirements,
    mergeMaterialsByItem,
    calculateQueuedMaterialsForAction,
    calculateArtisanBonus,
    isArtisanTeaOutOfStock,
    calculateEnhancementMaterialRequirements,
    ARTISAN_MATERIAL_MODE,
    affordableActions,
} = await import('./material-calculator.js');

beforeEach(() => {
    state.settings = {};
    state.gameData = {
        itemDetailMap: {
            '/items/plank': { name: 'Plank', isTradable: true },
            '/items/nail': { name: 'Nail', isTradable: true },
            '/items/table': { name: 'Table', isTradable: true },
            '/items/protection_scroll': { name: 'Protection Scroll', isTradable: true },
        },
        actionDetailMap: {
            '/actions/crafting/table': {
                type: '/action_types/crafting',
                inputItems: [
                    { itemHrid: '/items/plank', count: 4 },
                    { itemHrid: '/items/nail', count: 2 },
                ],
            },
        },
    };
    state.inventory = [];
    state.currentActions = [];
    state.equipment = new Map();
    state.drinks = [];
    state.marketListings = [];
    state.loadoutContext = null;
    ledger.claims = {};
});

describe('affordableActions', () => {
    test('floors a genuinely partial action down', () => {
        expect(affordableActions(129, 10)).toBe(12);
        expect(affordableActions(65, 4.5)).toBe(14);
    });

    test('an exact multiple of a fractional cost is not read one short', () => {
        // 8880 / 8.88 evaluates to 999.9999999999999 in IEEE arithmetic; a
        // plain floor answered 999 for a bag holding exactly 1000 actions
        expect(8880 / 8.88).toBeLessThan(1000); // the trap this guards against
        expect(affordableActions(8880, 8.88)).toBe(1000);
        expect(affordableActions(888, 0.888)).toBe(1000);
        expect(affordableActions(9, 0.9)).toBe(10);
    });

    test('a cost of zero affords infinitely many actions', () => {
        expect(affordableActions(5, 0)).toBe(Infinity);
    });

    test('inverts the expected-mode requirement: ceil(perAction × N) never exceeds the stack', () => {
        for (const [available, perAction] of [
            [8880, 8.88],
            [129, 10],
            [65, 4.5],
            [7, 0.7],
        ]) {
            const actions = affordableActions(available, perAction);
            expect(Math.ceil(perAction * actions)).toBeLessThanOrEqual(available);
            expect(perAction * (actions + 1)).toBeGreaterThan(available);
        }
    });
});

describe('calculateMaterialRequirements', () => {
    test('returns [] for an unknown action', () => {
        expect(calculateMaterialRequirements('/actions/crafting/unknown', 10)).toEqual([]);
    });

    test('computes required, have, and missing with no artisan bonus', () => {
        state.inventory = [{ itemHrid: '/items/plank', count: 10 }];
        const result = calculateMaterialRequirements('/actions/crafting/table', 5);

        const plank = result.find((m) => m.itemHrid === '/items/plank');
        expect(plank.required).toBe(20); // 4 * 5
        expect(plank.have).toBe(10);
        expect(plank.missing).toBe(10);

        const nail = result.find((m) => m.itemHrid === '/items/nail');
        expect(nail.required).toBe(10);
        expect(nail.have).toBe(0);
        expect(nail.missing).toBe(10);
    });

    test('a copy worn or listed on the market is not stock the craft can spend', () => {
        // `getInventory()` mixes bag, equipped and listed rows. Counting the worn
        // table as held said nothing was missing for two upgrade crafts, and the
        // second one never ran.
        state.gameData.actionDetailMap['/actions/crafting/table'].upgradeItemHrid = '/items/table';
        state.inventory = [
            { itemHrid: '/items/table', count: 1, itemLocationHrid: '/item_locations/inventory' },
            { itemHrid: '/items/table', count: 1, itemLocationHrid: '/item_locations/main_hand' },
            { itemHrid: '/items/plank', count: 4, itemLocationHrid: '/item_locations/inventory' },
            { itemHrid: '/items/plank', count: 4, itemLocationHrid: '/item_locations/marketplace' },
        ];
        const result = calculateMaterialRequirements('/actions/crafting/table', 2);

        const upgrade = result.find((m) => m.isUpgradeItem);
        expect(upgrade).toMatchObject({ have: 1, missing: 1 });
        const plank = result.find((m) => m.itemHrid === '/items/plank' && !m.isUpgradeItem);
        expect(plank).toMatchObject({ required: 8, have: 4, missing: 4 });
    });

    describe('the upgrade line counts the stack the panel slot shows', () => {
        const IN = '/item_locations/inventory';
        const upgrade = (opts) => {
            state.gameData.actionDetailMap['/actions/crafting/table'].upgradeItemHrid = '/items/table';
            return calculateMaterialRequirements('/actions/crafting/table', 2, false, opts).find(
                (m) => m.isUpgradeItem
            );
        };
        // +0 and +3 of the same item, plus a worn +3 that no craft can spend
        const stacks = () => [
            { itemHrid: '/items/table', count: 1, enhancementLevel: 0, itemLocationHrid: IN },
            { itemHrid: '/items/table', count: 5, enhancementLevel: 3, itemLocationHrid: IN },
            { itemHrid: '/items/table', count: 9, enhancementLevel: 3, itemLocationHrid: '/item_locations/main_hand' },
        ];

        test('a slot at +3 is stock at +3, not at +0', () => {
            state.inventory = stacks();
            expect(upgrade({ upgradeItemLevel: 3 })).toMatchObject({ required: 2, have: 5, missing: 0 });
        });

        test('no level (or +0) keeps counting the +0 stack', () => {
            state.inventory = stacks();
            expect(upgrade({})).toMatchObject({ have: 1, missing: 1 });
            expect(upgrade({ upgradeItemLevel: 0 })).toMatchObject({ have: 1, missing: 1 });
        });

        test('held only at another level reads as missing', () => {
            state.inventory = [{ itemHrid: '/items/table', count: 5, enhancementLevel: 3, itemLocationHrid: IN }];
            expect(upgrade({ upgradeItemLevel: 0 })).toMatchObject({ have: 0, missing: 2 });
            expect(upgrade({ upgradeItemLevel: 4 })).toMatchObject({ have: 0, missing: 2 });
        });

        test('an empty slot (null) holds nothing even when the +0 stack is full', () => {
            state.inventory = stacks();
            expect(upgrade({ upgradeItemLevel: null })).toMatchObject({ have: 0, missing: 2 });
        });

        test('an item that is also a regular input: the +3 slot does not eat the +0 input stock', () => {
            state.gameData.actionDetailMap['/actions/crafting/table'].upgradeItemHrid = '/items/table';
            state.gameData.actionDetailMap['/actions/crafting/table'].inputItems = [
                { itemHrid: '/items/table', count: 3 },
            ];
            state.inventory = stacks();
            const result = calculateMaterialRequirements('/actions/crafting/table', 1, false, { upgradeItemLevel: 3 });
            expect(result.find((m) => !m.isUpgradeItem)).toMatchObject({ required: 3, have: 1, missing: 2 });
            expect(result.find((m) => m.isUpgradeItem)).toMatchObject({ required: 1, have: 5, missing: 0 });
        });

        test('a levelled line carries no +0 queue figure and reads reservations at its level', () => {
            state.gameData.actionDetailMap['/actions/crafting/table'].upgradeItemHrid = '/items/table';
            state.inventory = stacks();
            state.currentActions = [
                {
                    actionHrid: '/actions/crafting/table',
                    hasMaxCount: true,
                    maxCount: 4,
                    currentCount: 0,
                },
            ];
            const line = calculateMaterialRequirements('/actions/crafting/table', 2, true, {
                upgradeItemLevel: 3,
            }).find((m) => m.isUpgradeItem);
            expect(line.queued).toBe(0);
        });

        test("a levelled slot's reservation note names the claims at its level, not +0", () => {
            state.inventory = stacks();
            // Another plan claims all five +3 tables the slot draws from (the double reads claims by item)
            ledger.claims = { other: { '/items/table': 5 } };
            const line = upgrade({ upgradeItemLevel: 3, ownerId: 'me' });
            expect(line).toMatchObject({ required: 2, have: 5, missing: 2, reserved: 5 });
            expect(line.reservedNote).toBe('2 short — reserved elsewhere (/items/table +3)');
        });

        test('queued upgrade crafts are deducted at the level their hash names', () => {
            state.gameData.actionDetailMap['/actions/crafting/table'].upgradeItemHrid = '/items/table';
            state.inventory = stacks();
            const queued = (extra) => ({
                actionHrid: '/actions/crafting/table',
                hasMaxCount: true,
                maxCount: 3,
                currentCount: 0,
                ...extra,
            });
            state.currentActions = [
                queued({ primaryItemHash: 'c::/item_locations/inventory::/items/table::3' }),
                queued({}),
            ];
            const at = (level) =>
                calculateMaterialRequirements('/actions/crafting/table', 1, true, { upgradeItemLevel: level }).find(
                    (m) => m.isUpgradeItem
                );
            expect(at(3)).toMatchObject({ queued: 3, available: 2, enhancementLevel: 3 });
            expect(at(0)).toMatchObject({ queued: 3, available: 0 });
            expect(at(0)).not.toHaveProperty('enhancementLevel');
        });
    });

    test('excludes enhanced copies from the "have" count', () => {
        state.inventory = [{ itemHrid: '/items/plank', count: 5, enhancementLevel: 3 }];
        const result = calculateMaterialRequirements('/actions/crafting/table', 1);
        const plank = result.find((m) => m.itemHrid === '/items/plank');
        expect(plank.have).toBe(0);
    });

    test('accounts for queued materials when accountForQueue is true', () => {
        state.inventory = [{ itemHrid: '/items/plank', count: 20 }];
        state.currentActions = [
            {
                actionHrid: '/actions/crafting/table',
                hasMaxCount: true,
                maxCount: 10,
                currentCount: 0,
            },
        ];
        const result = calculateMaterialRequirements('/actions/crafting/table', 1, true);
        const plank = result.find((m) => m.itemHrid === '/items/plank');
        // queued = 4*10=40, have=20 => available = max(0, 20-40) = 0
        expect(plank.available).toBe(0);
        expect(plank.missing).toBe(4); // required 4, available 0
    });

    test('applies expected (average) artisan mode by default', () => {
        state.drinks = [{ itemHrid: '/items/artisan_tea' }];
        state.gameData.itemDetailMap['/items/artisan_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1 }] },
        };
        // 4 * (1-0.1) = 3.6 per action * 5 = 18, ceil = 18
        const result = calculateMaterialRequirements('/actions/crafting/table', 5);
        const plank = result.find((m) => m.itemHrid === '/items/plank');
        expect(plank.required).toBe(18);
    });

    test('worst-case artisan mode rounds up per action before multiplying', () => {
        state.settings['actions_artisanMaterialMode'] = ARTISAN_MATERIAL_MODE.WORST_CASE;
        state.drinks = [{ itemHrid: '/items/artisan_tea' }];
        state.gameData.itemDetailMap['/items/artisan_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1 }] },
        };
        // per-action: 4*(1-0.1)=3.6 -> ceil = 4 per action * 5 = 20 (vs. 18 in expected mode)
        const result = calculateMaterialRequirements('/actions/crafting/table', 5);
        const plank = result.find((m) => m.itemHrid === '/items/plank');
        expect(plank.required).toBe(20);
    });

    describe('hybrid artisan mode', () => {
        // 4 planks/action with a 0.1 artisan bonus = 3.6/action: expected ceils the product,
        // worst-case ceils each craft to 4. Hybrid must agree with whichever mode is right at
        // each end of the range, so these assertions pin it against both.
        beforeEach(() => {
            state.settings['actions_artisanMaterialMode'] = ARTISAN_MATERIAL_MODE.HYBRID;
            state.drinks = [{ itemHrid: '/items/artisan_tea' }];
            state.gameData.itemDetailMap['/items/artisan_tea'] = {
                consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1 }] },
            };
        });

        const planksFor = (numActions) =>
            calculateMaterialRequirements('/actions/crafting/table', numActions).find(
                (m) => m.itemHrid === '/items/plank'
            ).required;

        test('matches worst-case below the 100-action threshold', () => {
            expect(planksFor(5)).toBe(20); // ceil(3.6) * 5
            expect(planksFor(99)).toBe(396); // ceil(3.6) * 99
        });

        test('matches expected value at exactly the threshold and above', () => {
            expect(planksFor(100)).toBe(360); // ceil(3.6 * 100)
            expect(planksFor(250)).toBe(900); // ceil(3.6 * 250)
        });

        test('an unbounded queue takes expected-value rounding', () => {
            expect(planksFor(Infinity)).toBe(Infinity);
        });
    });

    test('an unrecognized mode value falls back to expected value', () => {
        state.settings['actions_artisanMaterialMode'] = 'not-a-real-mode';
        state.drinks = [{ itemHrid: '/items/artisan_tea' }];
        state.gameData.itemDetailMap['/items/artisan_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1 }] },
        };
        const result = calculateMaterialRequirements('/actions/crafting/table', 5);
        expect(result.find((m) => m.itemHrid === '/items/plank').required).toBe(18);
    });

    test('includes the upgrade item at 1-per-action with no artisan reduction', () => {
        state.gameData.actionDetailMap['/actions/crafting/table'].upgradeItemHrid = '/items/table';
        const result = calculateMaterialRequirements('/actions/crafting/table', 5);
        const upgrade = result.find((m) => m.isUpgradeItem);
        expect(upgrade.itemHrid).toBe('/items/table');
        expect(upgrade.required).toBe(5);
    });

    test('counts unclaimed buy-order fills toward the upgrade item, same as a regular input', () => {
        // Regular inputs already count unclaimedBoughtCount(); the upgrade item
        // used to skip it, leaving "Missing" stuck high even after a buy order
        // for the upgrade item partially filled.
        state.gameData.actionDetailMap['/actions/crafting/table'].upgradeItemHrid = '/items/table';
        state.marketListings = [{ itemHrid: '/items/table', isSell: false, unclaimedItemCount: 3 }];
        const result = calculateMaterialRequirements('/actions/crafting/table', 5);
        const upgrade = result.find((m) => m.isUpgradeItem);
        expect(upgrade.have).toBe(3);
        expect(upgrade.missing).toBe(2);
    });

    describe('an upgrade item that is also one of the regular inputs (every advanced+ charm)', () => {
        beforeEach(() => {
            state.gameData.itemDetailMap['/items/basic_attack_charm'] = {
                name: 'Basic Attack Charm',
                isTradable: true,
            };
            state.gameData.actionDetailMap['/actions/crafting/advanced_attack_charm'] = {
                type: '/action_types/crafting',
                inputItems: [{ itemHrid: '/items/basic_attack_charm', count: 8 }],
                upgradeItemHrid: '/items/basic_attack_charm',
            };
        });

        test('16 held basic charms are 2 short of 2 crafts (18 needed: 16 input + 2 upgrade)', () => {
            // Before the fix, the input line and the upgrade line each checked the
            // full 16 held independently and both read "enough" — hiding that the
            // craft actually needs 8×2 + 1×2 = 18.
            state.inventory = [{ itemHrid: '/items/basic_attack_charm', count: 16 }];
            const result = calculateMaterialRequirements('/actions/crafting/advanced_attack_charm', 2);

            const input = result.find((m) => !m.isUpgradeItem);
            const upgrade = result.find((m) => m.isUpgradeItem);
            expect(input).toMatchObject({ required: 16, have: 16, missing: 0 });
            // The upgrade line sees only what the input line left of the shared 16.
            expect(upgrade).toMatchObject({ required: 2, have: 16, available: 0, missing: 2 });
        });

        test('18 held basic charms are exactly enough for 2 crafts', () => {
            state.inventory = [{ itemHrid: '/items/basic_attack_charm', count: 18 }];
            const result = calculateMaterialRequirements('/actions/crafting/advanced_attack_charm', 2);
            expect(result.find((m) => !m.isUpgradeItem).missing).toBe(0);
            expect(result.find((m) => m.isUpgradeItem).missing).toBe(0);
        });
    });
});

describe('calculateQueuedMaterialsForAction', () => {
    test('returns an empty map with no queued actions', () => {
        expect(calculateQueuedMaterialsForAction().size).toBe(0);
    });

    test('skips infinite (no maxCount) actions', () => {
        state.currentActions = [{ actionHrid: '/actions/crafting/table', hasMaxCount: false }];
        expect(calculateQueuedMaterialsForAction().size).toBe(0);
    });

    test('sums materials for the remaining count (maxCount - currentCount)', () => {
        state.currentActions = [
            { actionHrid: '/actions/crafting/table', hasMaxCount: true, maxCount: 10, currentCount: 4 },
        ];
        const map = calculateQueuedMaterialsForAction();
        expect(map.get('/items/plank')).toBe(24); // 4 * (10-4)
    });

    describe('queued alchemy and enhancing spend the same stock a craft bill counts', () => {
        const hash = (hrid, level = 0) => `char1::/item_locations/inventory::${hrid}::${level}`;
        const queued = (actionHrid, over = {}) => ({
            actionHrid,
            hasMaxCount: true,
            maxCount: 10,
            currentCount: 4,
            ...over,
        });

        test('alchemy counts its item (bulk multiplier) and catalyst, an enhanced copy under its own key', () => {
            state.gameData.itemDetailMap['/items/milk'] = { name: 'Milk', alchemyDetail: { bulkMultiplier: 2 } };
            state.gameData.actionDetailMap['/actions/alchemy/decompose'] = { type: '/action_types/alchemy' };
            state.currentActions = [
                // 6 left x 2 = 12 milk, 6 catalysts
                queued('/actions/alchemy/decompose', {
                    primaryItemHash: hash('/items/milk'),
                    secondaryItemHash: hash('/items/prime_catalyst'),
                }),
                // The same milk at +3 is a different stack; a second entry adds to the first
                queued('/actions/alchemy/decompose', { primaryItemHash: hash('/items/milk', 3), maxCount: 6 }),
                queued('/actions/alchemy/decompose', { primaryItemHash: hash('/items/milk'), maxCount: 5 }),
                // Infinite entries are skipped
                queued('/actions/alchemy/decompose', { primaryItemHash: hash('/items/milk'), hasMaxCount: false }),
            ];
            const map = calculateQueuedMaterialsForAction();
            expect(map.get('/items/milk')).toBe(12 + 2);
            expect(map.get('/items/milk@3')).toBe(4);
            expect(map.get('/items/prime_catalyst')).toBe(6);
        });

        test('neither is tied to its action, which is the same one for every item; a craft is', () => {
            state.gameData.itemDetailMap['/items/sword'] = {
                name: 'Sword',
                enhancementCosts: [{ itemHrid: '/items/plank', count: 3 }],
            };
            state.gameData.actionDetailMap['/actions/enhancing/enhance'] = { type: '/action_types/enhancing' };
            state.currentActions = [
                queued('/actions/enhancing/enhance', { primaryItemHash: hash('/items/sword', 4) }),
                queued('/actions/alchemy/coinify', { primaryItemHash: hash('/items/plank') }),
                queued('/actions/crafting/table', { maxCount: 2, currentCount: 0 }),
            ];
            const map = calculateQueuedMaterialsForAction();
            expect(map.get('/items/plank')).toBe(18 + 6 + 8);
            expect(map.byAction('/items/plank')).toEqual({ '/actions/crafting/table': 8 });
            expect(map.byAction('/items/sword@4')).toEqual({});
        });

        test('alchemy is counted even when the action has no details of its own', () => {
            state.currentActions = [queued('/actions/alchemy/coinify', { primaryItemHash: hash('/items/egg') })];
            expect(calculateQueuedMaterialsForAction().get('/items/egg')).toBe(6);
        });

        test('enhancing counts the item once, its per-attempt materials and its protection item', () => {
            state.gameData.itemDetailMap['/items/sword'] = {
                name: 'Sword',
                enhancementCosts: [
                    { itemHrid: '/items/coin', count: 100 },
                    { itemHrid: '/items/plank', count: 3 },
                ],
            };
            state.gameData.actionDetailMap['/actions/enhancing/enhance'] = { type: '/action_types/enhancing' };
            state.currentActions = [
                queued('/actions/enhancing/enhance', {
                    primaryItemHash: hash('/items/sword', 4),
                    secondaryItemHash: hash('/items/protection_scroll'),
                }),
                // Crafting still adds its own inputs on top
                queued('/actions/crafting/table', { maxCount: 2, currentCount: 0 }),
            ];
            const map = calculateQueuedMaterialsForAction();
            expect(map.get('/items/sword@4')).toBe(1);
            expect(map.get('/items/plank')).toBe(3 * 6 + 4 * 2);
            expect(map.get('/items/protection_scroll')).toBe(6);
            expect(map.get('/items/nail')).toBe(4);
        });

        test('an enhancing entry with no readable item, or nothing left, adds nothing', () => {
            state.gameData.actionDetailMap['/actions/enhancing/enhance'] = { type: '/action_types/enhancing' };
            state.currentActions = [
                queued('/actions/enhancing/enhance', { primaryItemHash: null }),
                queued('/actions/enhancing/enhance', { primaryItemHash: hash('/items/sword'), currentCount: 10 }),
            ];
            expect(calculateQueuedMaterialsForAction().size).toBe(0);
        });
    });

    test('a queued entry is billed with the drinks of the loadout it was queued under', () => {
        // The per-skill pick (what a fresh craft would start with) has no tea; the queued entry's own
        // loadout slots Artisan Tea, and the entry running now reads the worn kit (also no tea here)
        state.gameData.itemDetailMap['/items/artisan_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1 }] },
        };
        const calls = [];
        state.loadoutContext = (type, id, { running } = {}) => {
            calls.push({ id, running });
            return id === 7 && !running
                ? { equipment: new Map(), drinks: [{ itemHrid: '/items/artisan_tea' }] }
                : { equipment: new Map(), drinks: [] };
        };
        state.currentActions = [
            // Insertion order: the queued entry first, the running one (lower ordinal) second
            {
                id: 2,
                ordinal: 5,
                actionHrid: '/actions/crafting/table',
                hasMaxCount: true,
                maxCount: 10,
                currentCount: 0,
                characterLoadoutID: 7,
            },
            {
                id: 1,
                ordinal: 1,
                actionHrid: '/actions/crafting/table',
                hasMaxCount: true,
                maxCount: 10,
                currentCount: 0,
                characterLoadoutID: 0,
            },
        ];
        const map = calculateQueuedMaterialsForAction();
        // Running: 10 x 4 = 40 planks; queued under the tea loadout: 10 x 3.6 = 36
        expect(map.get('/items/plank')).toBe(40 + 36);
        expect(calls).toEqual([
            { id: 7, running: false },
            { id: 0, running: true },
        ]);
    });

    test('filters to a specific actionHrid when provided', () => {
        state.currentActions = [
            { actionHrid: '/actions/crafting/table', hasMaxCount: true, maxCount: 5, currentCount: 0 },
            { actionHrid: '/actions/crafting/other', hasMaxCount: true, maxCount: 5, currentCount: 0 },
        ];
        const map = calculateQueuedMaterialsForAction('/actions/crafting/other');
        expect(map.has('/items/plank')).toBe(false);
    });
});

describe('calculateArtisanBonus', () => {
    test('returns 0 without game data', () => {
        state.gameData = null;
        expect(calculateArtisanBonus({ type: '/action_types/crafting' })).toBe(0);
    });

    test('reads artisan bonus from active drinks', () => {
        state.drinks = [{ itemHrid: '/items/artisan_tea' }];
        state.gameData.itemDetailMap['/items/artisan_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1 }] },
        };
        expect(calculateArtisanBonus({ type: '/action_types/crafting' })).toBeCloseTo(0.1, 6);
    });
});

describe('Invigoration (talisman: a chance to double the active drinks on cooking and brewing)', () => {
    // Artisan Tea 10%: 0.1 as it is, 0.2 doubled. 10 flour per craft: 9 normal, 8 doubled.
    const setupCooking = (invigoration) => {
        state.gameData.itemDetailMap['/items/flour'] = { name: 'Flour', isTradable: true };
        state.gameData.itemDetailMap['/items/artisan_tea'] = {
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1 }] },
        };
        state.gameData.actionDetailMap['/actions/cooking/bread'] = {
            type: '/action_types/cooking',
            inputItems: [{ itemHrid: '/items/flour', count: 10 }],
        };
        state.drinks = [{ itemHrid: '/items/artisan_tea' }];
        state.equipment = attachTalismanBonuses(new Map(), {
            noncombat: invigoration ? { invigoration } : {},
            buffs: {},
            combat: {},
        });
    };
    const flour = (numActions) =>
        calculateMaterialRequirements('/actions/cooking/bread', numActions).find((m) => m.itemHrid === '/items/flour')
            .required;

    test.each([
        ['G1', 0.03],
        ['G6', 0.12],
    ])('%s expected mode: the reduction is the weighted mix, 10 x (1 - (1 - p) 0.1 - p 0.2) per craft', (_n, p) => {
        setupCooking(p);
        expect(calculateArtisanBonus({ type: '/action_types/cooking' })).toBeCloseTo((1 - p) * 0.1 + p * 0.2, 9);
        expect(flour(1000)).toBe(Math.ceil(1000 * 10 * (1 - ((1 - p) * 0.1 + p * 0.2)) - 1e-9));
    });

    test('worst-case mode bills the outcome that saves least: 9 flour a craft, a proc only ever saves more', () => {
        state.settings['actions_artisanMaterialMode'] = ARTISAN_MATERIAL_MODE.WORST_CASE;
        setupCooking(0.12);
        expect(flour(5)).toBe(45);
        expect(calculateArtisanBonus({ type: '/action_types/cooking' }, { worstCase: true })).toBeCloseTo(0.1, 9);
    });

    test('hybrid reads worst-case below 100 crafts and the mix from 100', () => {
        state.settings['actions_artisanMaterialMode'] = ARTISAN_MATERIAL_MODE.HYBRID;
        setupCooking(0.12);
        expect(flour(99)).toBe(99 * 9);
        expect(flour(100)).toBe(Math.ceil(100 * 10 * (1 - (0.88 * 0.1 + 0.12 * 0.2)) - 1e-9));
    });

    test('absent, and on an action type it does not touch, the reduction is the plain 10%', () => {
        setupCooking(0);
        expect(flour(100)).toBe(900);
        setupCooking(0.12);
        expect(calculateArtisanBonus({ type: '/action_types/crafting' })).toBeCloseTo(0.1, 9);
    });

    test('no drinks: no reduction whatever the line', () => {
        setupCooking(0.12);
        state.drinks = [];
        expect(calculateArtisanBonus({ type: '/action_types/cooking' })).toBe(0);
    });
});

describe('isArtisanTeaOutOfStock', () => {
    test('returns false for an unknown action', () => {
        expect(isArtisanTeaOutOfStock('/actions/crafting/unknown')).toBe(false);
    });

    test('returns false when no artisan tea is slotted at all', () => {
        expect(isArtisanTeaOutOfStock('/actions/crafting/table')).toBe(false);
    });
});

describe('calculateEnhancementMaterialRequirements', () => {
    beforeEach(() => {
        state.gameData.itemDetailMap['/items/sword'] = {
            name: 'Sword',
            itemLevel: 10,
            enhancementCosts: [
                { itemHrid: '/items/coin', count: 100 },
                { itemHrid: '/items/nail', count: 2 },
            ],
        };
        state.enhancementResult = { attempts: 10, protectionCount: 0 };
    });

    test('returns [] for an unknown item', () => {
        expect(calculateEnhancementMaterialRequirements('/items/unknown', 0, 5, null, 0)).toEqual([]);
    });

    test('excludes coins from the material list', () => {
        const result = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, null, 0);
        expect(result.find((m) => m.itemHrid === '/items/coin')).toBeUndefined();
    });

    test('scales material cost by expected attempts from the Markov chain result', () => {
        const result = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, null, 0);
        const nail = result.find((m) => m.itemHrid === '/items/nail');
        expect(nail.required).toBe(20); // 2 * 10 attempts
    });

    test('a huge bill stays plain digits: one line total is never past the largest exact integer', () => {
        // 2 per attempt x 1e9 attempts x 1e9 copies = 2e18, and a larger cost passes 1e21
        state.gameData.itemDetailMap['/items/sword'].enhancementCosts.push({ itemHrid: '/items/nail', count: 5e6 });
        const result = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, null, 0, 1e9, null, 1e9);
        for (const line of result) {
            expect(line.required).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
            expect(String(line.missing)).toMatch(/^\d+$/);
            expect(parseInt(String(line.missing), 10)).toBe(line.missing);
        }
        // An ordinary bill is untouched by the cap
        const small = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, null, 0, 123456, null, 20000);
        expect(small.find((m) => m.itemHrid === '/items/nail').required).toBe(2 * 123456 * 20000);
    });

    test('respects an explicit repeatCount override instead of the calculated attempts', () => {
        const result = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, null, 0, 3);
        const nail = result.find((m) => m.itemHrid === '/items/nail');
        expect(nail.required).toBe(6); // 2 * 3
    });

    test('infinite repeat buys whole attempts: a level-80 quiver +0 to +1 at 53.06% success', () => {
        // Maintainer's live case: 1 / 0.5306 = 1.885 expected attempts. Costs scale from whole
        // attempts (2 of them), never from the fractional 1.885.
        state.gameData.itemDetailMap['/items/chimerical_quiver'] = {
            name: 'Chimerical Quiver',
            itemLevel: 80,
            enhancementCosts: [
                { itemHrid: '/items/coin', count: 5000 },
                { itemHrid: '/items/chimerical_essence', count: 8 },
                { itemHrid: '/items/aqua_essence', count: 2000 },
                { itemHrid: '/items/eyessence', count: 2000 },
            ],
        };
        for (const hrid of ['chimerical_essence', 'aqua_essence', 'eyessence']) {
            state.gameData.itemDetailMap[`/items/${hrid}`] = { name: hrid, isTradable: true };
        }
        state.enhancementResult = { attempts: 1 / 0.5306, protectionCount: 0 };
        const held = (itemHrid, count) => ({
            itemLocationHrid: '/item_locations/inventory',
            itemHrid,
            enhancementLevel: 0,
            count,
        });
        state.inventory = [
            held('/items/chimerical_essence', 8),
            held('/items/aqua_essence', 1770),
            held('/items/eyessence', 2267),
        ];

        const result = calculateEnhancementMaterialRequirements('/items/chimerical_quiver', 0, 1, null, 0, null);
        const byHrid = Object.fromEntries(result.map((m) => [m.itemHrid, m]));
        expect(byHrid['/items/chimerical_essence']).toMatchObject({ required: 16, missing: 8 });
        expect(byHrid['/items/aqua_essence']).toMatchObject({ required: 4000, missing: 2230 });
        expect(byHrid['/items/eyessence']).toMatchObject({ required: 4000, missing: 1733 });
        state.inventory = [];
    });

    test('a whole expected attempt count is not bumped by float noise', () => {
        state.enhancementResult = { attempts: 10 + 1e-12, protectionCount: 0 };
        const result = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, null, 0);
        expect(result.find((m) => m.itemHrid === '/items/nail').required).toBe(20);
    });

    test('copies multiply the totals and protection, and what is held counts once', () => {
        state.enhancementResult = { attempts: 10, protectionCount: 2.5 };
        state.gameData.itemDetailMap['/items/nail'] = { name: 'Nail', isTradable: true };
        state.gameData.itemDetailMap['/items/protection_scroll'] = { name: 'Protection Scroll', isTradable: true };
        const held = (itemHrid, count) => ({
            itemLocationHrid: '/item_locations/inventory',
            itemHrid,
            enhancementLevel: 0,
            count,
        });
        state.inventory = [held('/items/nail', 5), held('/items/protection_scroll', 2)];

        const one = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, '/items/protection_scroll', 2);
        const three = calculateEnhancementMaterialRequirements(
            '/items/sword',
            0,
            5,
            '/items/protection_scroll',
            2,
            4,
            null,
            3
        );
        const pick = (list, hrid) => list.find((m) => m.itemHrid === hrid);
        expect(pick(one, '/items/nail')).toMatchObject({ required: 20 }); // default: one copy, 10 attempts
        // Attempts stay per copy: 2 nails * 4 attempts * 3 copies = 24, with the 5 held counted once
        expect(pick(three, '/items/nail')).toMatchObject({ required: 24, have: 5, missing: 19 });
        // 2.5 expected protections over 10 attempts is 1 at 4 attempts: 3 in all, with the 2 held counted once
        expect(pick(three, '/items/protection_scroll')).toMatchObject({ required: 3, missing: 1 });
        state.inventory = [];
    });

    test('protection scales with the attempts bought for, and not at all when they are the expected ones', () => {
        state.enhancementResult = { attempts: 100, protectionCount: 4 };
        state.gameData.itemDetailMap['/items/protection_scroll'] = { name: 'Protection Scroll', isTradable: true };
        const prot = (repeat, copies = 1) =>
            calculateEnhancementMaterialRequirements(
                '/items/sword',
                0,
                5,
                '/items/protection_scroll',
                2,
                repeat,
                null,
                copies
            ).find((m) => m.itemHrid === '/items/protection_scroll').required;
        expect(prot(null)).toBe(4);
        expect(prot(100)).toBe(4); // expected attempts: float noise must not buy a spare
        expect(prot(500)).toBe(20);
        expect(prot(50, 2)).toBe(4); // 2 per copy, two copies
    });

    test('an attempts override changes the quantities; one copy reproduces the default', () => {
        const base = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, null, 0, null);
        const explicit = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, null, 0, null, null, 1);
        expect(explicit).toEqual(base);
        const override = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, null, 0, 25);
        expect(override.find((m) => m.itemHrid === '/items/nail').required).toBe(50);
    });

    test('adds a protection item entry when protectionCount > 0', () => {
        state.enhancementResult = { attempts: 10, protectionCount: 2.5 };
        state.gameData.itemDetailMap['/items/protection_scroll'] = { name: 'Protection Scroll', isTradable: true };
        const result = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, '/items/protection_scroll', 2);
        const protection = result.find((m) => m.itemHrid === '/items/protection_scroll');
        expect(protection.required).toBe(3); // ceil(2.5)
    });

    test('does not count the unenhanced item on the bench as spare self-protection stock', () => {
        state.enhancementResult = { attempts: 10, protectionCount: 1 };
        state.gameData.itemDetailMap['/items/sword'].isTradable = true;
        state.inventory = [
            {
                itemLocationHrid: '/item_locations/inventory',
                itemHrid: '/items/sword',
                enhancementLevel: 0,
                count: 1,
            },
        ];

        const result = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, '/items/sword', 2);
        const protection = result.find((material) => material.itemHrid === '/items/sword');

        expect(protection.have).toBe(0);
        expect(protection.missing).toBe(1);
    });

    test('with several copies the item as its own protection sets aside one bench copy per copy', () => {
        state.enhancementResult = { attempts: 10, protectionCount: 1 };
        state.inventory = [
            {
                itemLocationHrid: '/item_locations/inventory',
                itemHrid: '/items/sword',
                enhancementLevel: 0,
                count: 3,
            },
        ];

        const result = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, '/items/sword', 2, null, null, 3);
        const protection = result.find((material) => material.itemHrid === '/items/sword');

        // Three swords are held and three copies each need one on the bench: none is left to spend
        expect(protection.required).toBe(3);
        expect(protection.have).toBe(0);
        expect(protection.missing).toBe(3);
    });

    test('an item enhanced with more of itself does not count the copies on the bench as material', () => {
        // The Trainee charms: each attempt costs one more of the same charm
        state.enhancementResult = { attempts: 5, protectionCount: 0 };
        state.gameData.itemDetailMap['/items/charm'] = {
            name: 'Trainee Attack Charm',
            enhancementCosts: [{ itemHrid: '/items/charm', count: 1 }],
        };
        const bag = (count, enhancementLevel = 0) => ({
            itemLocationHrid: '/item_locations/inventory',
            itemHrid: '/items/charm',
            enhancementLevel,
            count,
        });
        const line = (start, copies) =>
            calculateEnhancementMaterialRequirements('/items/charm', start, 5, null, 0, null, null, copies)[0];

        state.inventory = [bag(6)];
        expect(line(0, 1)).toMatchObject({ required: 5, have: 5, missing: 0 });
        state.inventory = [bag(5)];
        expect(line(0, 1)).toMatchObject({ required: 5, have: 4, missing: 1 });
        expect(line(0, 3)).toMatchObject({ required: 15, have: 2, missing: 13 });
        // From +1 the bench holds the +1 copy, which was never in the +0 stack
        state.inventory = [bag(5), bag(1, 1)];
        expect(line(1, 1)).toMatchObject({ required: 5, have: 5, missing: 0 });
        state.inventory = [];
        expect(line(0, 1)).toMatchObject({ required: 5, have: 0, missing: 5 });
    });

    test('one stock is not promised both as material and as protection', () => {
        state.enhancementResult = { attempts: 5, protectionCount: 3 };
        state.gameData.itemDetailMap['/items/charm'] = {
            name: 'Trainee Attack Charm',
            enhancementCosts: [{ itemHrid: '/items/charm', count: 1 }],
        };
        state.inventory = [
            {
                itemLocationHrid: '/item_locations/inventory',
                itemHrid: '/items/charm',
                enhancementLevel: 0,
                count: 7,
            },
        ];
        const lines = calculateEnhancementMaterialRequirements('/items/charm', 0, 5, '/items/charm', 2);

        // One on the bench, five for the attempts, one left for the three failures
        expect(lines.map((l) => [l.required, l.available, l.missing])).toEqual([
            [5, 6, 0],
            [3, 1, 2],
        ]);
    });

    test('keeps protection have as owned stock and applies other claims to available only for an owner', () => {
        state.enhancementResult = { attempts: 10, protectionCount: 1 };
        state.gameData.itemDetailMap['/items/protection_scroll'] = { name: 'Protection Scroll', isTradable: true };
        state.inventory = [
            {
                itemLocationHrid: '/item_locations/inventory',
                itemHrid: '/items/protection_scroll',
                enhancementLevel: 0,
                count: 1,
            },
        ];
        ledger.claims = { 'goal:other': { '/items/protection_scroll': 1 } };

        const withoutOwner = calculateEnhancementMaterialRequirements(
            '/items/sword',
            0,
            5,
            '/items/protection_scroll',
            2
        );
        const unclaimed = withoutOwner.find((material) => material.itemHrid === '/items/protection_scroll');
        expect(unclaimed).toMatchObject({ have: 1, available: 1, missing: 0 });

        const result = calculateEnhancementMaterialRequirements(
            '/items/sword',
            0,
            5,
            '/items/protection_scroll',
            2,
            undefined,
            'missingMats'
        );
        const protection = result.find((material) => material.itemHrid === '/items/protection_scroll');
        expect(protection).toMatchObject({ have: 1, available: 0, missing: 1, reserved: 1 });
        expect(protection.reservedNote).toContain('reserved elsewhere');
    });

    test('does not deduct the current owner’s open enhancement bill from its own available stock', () => {
        state.enhancementResult = { attempts: 10, protectionCount: 1 };
        state.gameData.itemDetailMap['/items/protection_scroll'] = { name: 'Protection Scroll', isTradable: true };
        state.inventory = [
            {
                itemLocationHrid: '/item_locations/inventory',
                itemHrid: '/items/protection_scroll',
                enhancementLevel: 0,
                count: 1,
            },
        ];
        ledger.claims = { missingMats: { '/items/protection_scroll': 1 } };

        const result = calculateEnhancementMaterialRequirements(
            '/items/sword',
            0,
            5,
            '/items/protection_scroll',
            2,
            undefined,
            'missingMats'
        );
        const protection = result.find((material) => material.itemHrid === '/items/protection_scroll');

        expect(protection).toMatchObject({ have: 1, available: 1, missing: 0 });
        expect(protection.reserved).toBeUndefined();
    });

    test("never lists Philosopher's Mirror as a consumed protection item", () => {
        state.enhancementResult = { attempts: 10, protectionCount: 3 };
        const result = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, '/items/philosophers_mirror', 2);
        expect(result.find((m) => m.itemHrid === '/items/philosophers_mirror')).toBeUndefined();
    });

    test('counts unclaimed buy-order fills toward the protection item, same as a regular enhancement cost', () => {
        state.enhancementResult = { attempts: 10, protectionCount: 2.5 };
        state.gameData.itemDetailMap['/items/protection_scroll'] = { name: 'Protection Scroll', isTradable: true };
        state.marketListings = [{ itemHrid: '/items/protection_scroll', isSell: false, unclaimedItemCount: 1 }];
        const result = calculateEnhancementMaterialRequirements('/items/sword', 0, 5, '/items/protection_scroll', 2);
        const protection = result.find((m) => m.itemHrid === '/items/protection_scroll');
        expect(protection.have).toBe(1);
        expect(protection.missing).toBe(2); // ceil(2.5) - 1
    });
});

describe('material requirements and the reservation ledger', () => {
    beforeEach(() => {
        state.inventory = [
            { itemHrid: '/items/plank', count: 100, enhancementLevel: 0 },
            { itemHrid: '/items/nail', count: 100, enhancementLevel: 0 },
        ];
    });

    /**
     * @param {Array<Object>} materials - Lines from calculateMaterialRequirements
     * @returns {Object} The plank line
     */
    const plank = (materials) => materials.find((material) => material.itemHrid === '/items/plank');

    test('a caller with no owner id gets what it always got, claims or no claims', () => {
        ledger.claims = { 'goal:a': { '/items/plank': 60 } };
        const materials = calculateMaterialRequirements('/actions/crafting/table', 10);

        // 40 planks wanted, 100 held — the ledger is not consulted without an
        // owner id, and every field is the object this has always returned
        expect(plank(materials)).toEqual({
            itemHrid: '/items/plank',
            itemName: 'Plank',
            required: 40,
            have: 100,
            queued: 0,
            available: 100,
            missing: 0,
            isTradeable: true,
            isUpgradeItem: false,
        });
    });

    test('another owner’s claim is not available, and the line says who has it', () => {
        ledger.claims = { 'goal:a': { '/items/plank': 80 } };
        const materials = calculateMaterialRequirements('/actions/crafting/table', 10, false, {
            ownerId: 'missingMats',
        });

        expect(plank(materials).available).toBe(20);
        expect(plank(materials).missing).toBe(20);
        expect(plank(materials).reserved).toBe(80);
        expect(plank(materials).reservedNote).toBe('20 short — reserved elsewhere (/items/plank)');
    });

    test('an owner is not charged its own claim', () => {
        ledger.claims = { missingMats: { '/items/plank': 80 } };
        const materials = calculateMaterialRequirements('/actions/crafting/table', 10, false, {
            ownerId: 'missingMats',
        });

        expect(plank(materials).available).toBe(100);
        expect(plank(materials).missing).toBe(0);
        expect(plank(materials).reserved).toBeUndefined();
    });

    test('an ordinary shortfall carries no note — an empty bag needs no explanation', () => {
        state.inventory = [{ itemHrid: '/items/plank', count: 10, enhancementLevel: 0 }];
        ledger.claims = { 'goal:a': { '/items/plank': 5 } };
        const materials = calculateMaterialRequirements('/actions/crafting/table', 10, false, {
            ownerId: 'missingMats',
        });

        expect(plank(materials).missing).toBe(35);
        expect(plank(materials).reserved).toBe(5);
        expect(plank(materials).reservedNote).toBeUndefined();
    });

    test('a bag that holds exactly what is needed, all of it claimed, says so', () => {
        // The commonest shape the note exists for: nothing is missing from the
        // bag, and the whole shortfall is somebody else's claim
        ledger.claims = { 'goal:a': { '/items/plank': 100 } };
        const materials = calculateMaterialRequirements('/actions/crafting/table', 25, false, {
            ownerId: 'missingMats',
        });

        expect(plank(materials).required).toBe(100);
        expect(plank(materials).have).toBe(100);
        expect(plank(materials).missing).toBe(100);
        expect(plank(materials).reservedNote).toBe('100 short — reserved elsewhere (/items/plank)');
    });

    test('a claim and the action queue both come off, and neither twice', () => {
        state.currentActions = [
            { actionHrid: '/actions/crafting/table', hasMaxCount: true, maxCount: 5, currentCount: 0 },
        ];
        ledger.claims = { 'goal:a': { '/items/plank': 30 } };
        const materials = calculateMaterialRequirements('/actions/crafting/table', 10, true, {
            ownerId: 'missingMats',
        });

        // 100 held, 20 queued for the five queued crafts, 30 claimed elsewhere
        expect(plank(materials).queued).toBe(20);
        expect(plank(materials).available).toBe(50);
    });
});

describe('a base bought at a level', () => {
    test('is one line at that level, with no +0 line, and a held +0 does not stand in for it', () => {
        const action = '/actions/crafting/table';
        const base = '/items/protection_scroll';
        state.gameData.actionDetailMap[action].upgradeItemHrid = base;
        state.inventory = [{ itemHrid: base, enhancementLevel: 0, count: 5 }];
        const lines = calculateMaterialRequirements(action, 1, false, {
            upgradeItemLevel: 10,
            upgradeBaseAcquisition: { kind: 'buy', itemHrid: base, startLevel: 10, targetLevel: 10 },
        }).filter((line) => line.itemHrid === base);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({ enhancementLevel: 10, required: 1, have: 0, missing: 1 });
    });
});

describe('route-aware owned base preparation', () => {
    const action = '/actions/crafting/table';
    const base = '/items/table';
    const ownerId = 'missing-materials-panel';
    const upgradeBaseAcquisition = {
        kind: 'owned-enhance',
        itemHrid: base,
        startLevel: 12,
        targetLevel: 13,
        enhancementMaterials: [
            { itemHrid: '/items/plank', count: 10 },
            { itemHrid: '/items/protection_scroll', count: 2 },
        ],
    };
    const options = { ownerId, upgradeBaseAcquisition };
    beforeEach(() => {
        state.gameData.actionDetailMap[action].upgradeItemHrid = base;
        state.inventory = [
            { itemHrid: base, enhancementLevel: 12, count: 3, itemLocationHrid: '/item_locations/inventory' },
            { itemHrid: '/items/plank', count: 9 },
            { itemHrid: '/items/protection_scroll', count: 1 },
        ];
    });
    test('merges shared recipe/enhancement inputs once and keeps protection separate', () => {
        const lines = calculateMaterialRequirements(action, 1, false, options);
        expect(lines.filter((line) => line.itemHrid === '/items/plank')).toHaveLength(1);
        expect(lines.find((line) => line.itemHrid === '/items/plank')).toMatchObject({
            required: 14,
            recipeRequired: 4,
            enhancementRequired: 10,
            have: 9,
            missing: 5,
        });
        expect(lines.find((line) => line.itemHrid === '/items/protection_scroll')).toMatchObject({
            required: 2,
            recipeRequired: 0,
            enhancementRequired: 2,
            have: 1,
            missing: 1,
        });
        expect(lines.find((line) => line.itemHrid === base)).toMatchObject({
            required: 1,
            have: 3,
            missing: 0,
            enhancementLevel: 12,
            requiresEnhancement: true,
        });
    });
    test('reserved bag copies cannot be substituted with the distinct worn copy priced as sold', () => {
        state.inventory.push({ itemHrid: base, enhancementLevel: 12, itemLocationHrid: '/item_locations/main_hand' });
        ledger.claims = { other: { [base]: 3 } };
        expect(
            calculateMaterialRequirements(action, 1, false, {
                ...options,
                upgradeBaseAcquisition: { ...upgradeBaseAcquisition, sourceLocation: '/item_locations/inventory' },
            }).find((line) => line.itemHrid === base)
        ).toMatchObject({ have: 3, missing: 1, acquisitionUnavailable: true });
    });
    test('another plan reserving all three source copies invalidates ownership instead of adding a purchase', () => {
        ledger.claims = { other: { [base]: 3 } };
        expect(
            calculateMaterialRequirements(action, 1, false, options).find((line) => line.itemHrid === base)
        ).toMatchObject({
            have: 3,
            available: 0,
            missing: 1,
            acquisitionUnavailable: true,
            isTradeable: false,
        });
    });
    test('the open panel does not subtract its own base claim a second time', () => {
        ledger.claims = { [ownerId]: { [base]: 3 } };
        expect(
            calculateMaterialRequirements(action, 1, false, options).find((line) => line.itemHrid === base)
        ).toMatchObject({
            available: 3,
            missing: 0,
            acquisitionUnavailable: false,
        });
    });
    test('queued crafts consume the exact source level before this route can claim it', () => {
        state.currentActions = [
            {
                actionHrid: action,
                hasMaxCount: true,
                maxCount: 3,
                currentCount: 0,
                primaryItemHash: '1::/item_locations/inventory::/items/table::12',
            },
        ];
        expect(
            calculateMaterialRequirements(action, 1, true, options).find((line) => line.itemHrid === base)
        ).toMatchObject({
            queued: 3,
            missing: 1,
            acquisitionUnavailable: true,
        });
    });
    test('the descriptor for another action cannot suppress this recipe base', () => {
        expect(
            calculateMaterialRequirements(action, 1, false, {
                upgradeBaseAcquisition: { ...upgradeBaseAcquisition, itemHrid: '/items/nail' },
            }).find((line) => line.itemHrid === base)
        ).toMatchObject({ missing: 1 });
    });
});

describe('a base the plan crafts', () => {
    // The game's recipe chains: swords by tier, a refined watch that keeps its level, a charm made from charms.
    // The Verdant Sword's and the watch's own counts are the game's; the others are round figures
    const SWORD = '/actions/cheesesmithing/verdant_sword';
    const BASE_ACTION = '/actions/cheesesmithing/cheese_sword';
    const WATCH = '/actions/crafting/explorers_watch_refined';
    const recipe = (type, name, inputs, upgrade = '', more = {}) => {
        state.gameData.actionDetailMap[`/actions/${type}/${name}`] = {
            type: `/action_types/${type}`,
            inputItems: Object.entries(inputs).map(([item, count]) => ({ itemHrid: `/items/${item}`, count })),
            upgradeItemHrid: upgrade && `/items/${upgrade}`,
            outputItems: [{ itemHrid: `/items/${name}`, count: 1 }],
            ...more,
        };
    };
    const hold = (item, count, enhancementLevel = 0) =>
        state.inventory.push({
            itemHrid: `/items/${item}`,
            count,
            enhancementLevel,
            itemLocationHrid: '/item_locations/inventory',
        });
    const queue = (actionHrid, count, primaryItemHash) =>
        state.currentActions.push({ actionHrid, hasMaxCount: true, maxCount: count, currentCount: 0, primaryItemHash });
    const sword = (baseCrafts = { '/items/cheese_sword': BASE_ACTION }, more = {}) => ({
        kind: 'buy',
        itemHrid: '/items/cheese_sword',
        startLevel: 0,
        targetLevel: 0,
        ...(baseCrafts ? { baseCrafts } : {}),
        ...more,
    });
    const watch = {
        kind: 'fresh-enhance',
        itemHrid: '/items/explorers_watch',
        startLevel: 0,
        targetLevel: 7,
        baseCrafts: { '/items/explorers_watch': '/actions/crafting/explorers_watch' },
        enhancementMaterials: [{ itemHrid: '/items/lumber', count: 5 }],
    };
    const charm = {
        ...sword({ '/items/basic_attack_charm': '/actions/crafting/basic_attack_charm' }),
        itemHrid: '/items/basic_attack_charm',
    };
    const CHARM = '/actions/crafting/advanced_attack_charm';
    const twoTiers = {
        '/items/verdant_sword': SWORD,
        '/items/cheese_sword': BASE_ACTION,
    };
    const AZURE = '/actions/cheesesmithing/azure_sword';
    const azure = { ...sword(twoTiers), itemHrid: '/items/verdant_sword' };

    afterEach(() => {
        delete state.enhancementRun;
    });

    beforeEach(() => {
        // Seven attempts from +0 to +7 and one fewer a level; half the protections are used by +3
        state.enhancementRun = ({ startLevel, targetLevel }) => ({
            attempts: targetLevel - startLevel,
            protectionCount: startLevel < 3 ? 4 : 2,
        });
        recipe('cheesesmithing', 'cheese_sword', { cheese: 18 });
        recipe('cheesesmithing', 'verdant_sword', { verdant_cheese: 27 }, 'cheese_sword');
        recipe('cheesesmithing', 'azure_sword', { azure_cheese: 36, cheese: 2 }, 'verdant_sword');
        recipe('cheesesmithing', 'cheese', { milk: 2 });
        recipe('crafting', 'explorers_watch', { lumber: 10 });
        recipe('crafting', 'explorers_watch_refined', { labyrinth_refinement_shard: 150 }, 'explorers_watch', {
            retainAllEnhancement: true,
        });
        recipe('crafting', 'basic_attack_charm', { lumber: 10 });
        recipe('crafting', 'advanced_attack_charm', { basic_attack_charm: 8 }, 'basic_attack_charm');
        for (const name of [
            ...['cheese', 'milk', 'cheese_sword', 'verdant_cheese', 'verdant_sword', 'azure_cheese', 'lumber'],
            ...['explorers_watch', 'labyrinth_refinement_shard', 'basic_attack_charm'],
        ])
            state.gameData.itemDetailMap[`/items/${name}`] = { name, isTradable: true };
    });

    /** What the list would have the player buy, as item to units; a line at 0 is there too, its tab reads it */
    const toBuy = (lines) =>
        Object.fromEntries(
            mergeMaterialsByItem(lines)
                .filter((line) => !line.crafted)
                .map((line) => [line.itemHrid.slice('/items/'.length), line.missing])
        );

    // Each row: the target, its base, how many, what is in the bag or queue, and what is still to buy
    test.each([
        ['nothing held', SWORD, sword(), 1, () => {}, { verdant_cheese: 27, cheese: 18 }],
        ['a plan that buys the base', SWORD, sword(null), 1, () => {}, { verdant_cheese: 27, cheese_sword: 1 }],
        ['half its materials held', SWORD, sword(), 1, () => hold('cheese', 9), { verdant_cheese: 27, cheese: 9 }],
        ['the base has landed', SWORD, sword(), 1, () => hold('cheese_sword', 1), { verdant_cheese: 27, cheese: 0 }],
        [
            'a +3 copy, which the plan did not count on',
            SWORD,
            sword(),
            1,
            () => hold('cheese_sword', 1, 3),
            { verdant_cheese: 27, cheese: 18 },
        ],
        ['two targets', SWORD, sword(), 2, () => {}, { verdant_cheese: 54, cheese: 36 }],
        ['two targets, one base', SWORD, sword(), 2, () => hold('cheese_sword', 1), { verdant_cheese: 54, cheese: 18 }],
        [
            'its craft queued with the materials bought',
            SWORD,
            sword(),
            1,
            () => hold('cheese', 18) && queue(BASE_ACTION, 1),
            { verdant_cheese: 27, cheese: 0 },
        ],
        [
            'that craft queued twice: the second is not for this',
            SWORD,
            sword(),
            1,
            () => hold('cheese', 18) && queue(BASE_ACTION, 2),
            { verdant_cheese: 27, cheese: 18 },
        ],
        [
            'materials another plan has reserved',
            SWORD,
            sword(),
            1,
            () => hold('cheese', 18) && (ledger.claims = { other: { '/items/cheese': 10 } }),
            { verdant_cheese: 27, cheese: 10 },
        ],
        [
            'a material crafted too, some of it held',
            SWORD,
            sword({ '/items/cheese_sword': BASE_ACTION, '/items/cheese': '/actions/cheesesmithing/cheese' }),
            1,
            () => hold('cheese', 8),
            { verdant_cheese: 27, milk: 20 },
        ],
        [
            'the base has landed, and one more is queued for something else',
            SWORD,
            sword(),
            1,
            () => {
                recipe('cheesesmithing', 'verdant_sword', { cheese: 27 }, 'cheese_sword');
                hold('cheese_sword', 1);
                hold('cheese', 27);
                queue(BASE_ACTION, 1);
            },
            { cheese: 18 },
        ],
        ['two tiers', AZURE, azure, 1, () => {}, { azure_cheese: 36, cheese: 20, verdant_cheese: 27 }],
        [
            'two tiers, the lower one made',
            AZURE,
            azure,
            1,
            () => hold('cheese_sword', 1),
            { azure_cheese: 36, cheese: 2, verdant_cheese: 27 },
        ],
        [
            'two tiers, both made',
            AZURE,
            azure,
            1,
            () => hold('verdant_sword', 1) && hold('cheese', 1),
            { azure_cheese: 36, cheese: 1, verdant_cheese: 0 },
        ],
        ['a kept level', WATCH, watch, 1, () => {}, { labyrinth_refinement_shard: 150, lumber: 15 }],
        [
            'a kept level, the base on its way up',
            WATCH,
            watch,
            1,
            () => hold('explorers_watch', 1, 3),
            { labyrinth_refinement_shard: 150, lumber: 3 },
        ],
        [
            'a kept level, the base at the anvil',
            WATCH,
            watch,
            1,
            () =>
                hold('explorers_watch', 1, 3) &&
                queue('/actions/enhancing/enhance', 1, '1::/item_locations/inventory::/items/explorers_watch::3'),
            { labyrinth_refinement_shard: 150, lumber: 3 },
        ],
        [
            'a kept level, landed one past it on Blessed Tea',
            WATCH,
            watch,
            1,
            () => hold('explorers_watch', 1, 8),
            { labyrinth_refinement_shard: 150, lumber: 0 },
        ],
        [
            'two of them with protection, one there already and one on its way up',
            WATCH,
            {
                ...watch,
                protectionItemHrid: '/items/basic_attack_charm',
                enhancementMaterials: [
                    ...watch.enhancementMaterials,
                    { itemHrid: '/items/basic_attack_charm', count: 4 },
                ],
            },
            2,
            () => hold('explorers_watch', 1, 7) && hold('explorers_watch', 1, 3),
            { labyrinth_refinement_shard: 300, lumber: 3, basic_attack_charm: 2 },
        ],
        ...[watch, { ...watch, baseCrafts: undefined }].map((base) => [
            `its enhance queued with the materials bought, the base ${base.baseCrafts ? 'crafted' : 'bought'}`,
            WATCH,
            base,
            1,
            () => {
                state.gameData.itemDetailMap['/items/explorers_watch'].enhancementCosts = [
                    { itemHrid: '/items/lumber', count: 1 },
                ];
                hold('explorers_watch', 1);
                hold('lumber', 5);
                // More attempts than the list's average: the row still works on this one copy
                queue('/actions/enhancing/enhance', 40, '1::/item_locations/inventory::/items/explorers_watch::0');
            },
            { labyrinth_refinement_shard: 150, lumber: 0, ...(base.baseCrafts ? {} : { explorers_watch: 0 }) },
        ]),
        ['a charm that is an input too', CHARM, charm, 1, () => {}, { basic_attack_charm: 8, lumber: 10 }],
        [
            'that charm, its other copies bought',
            CHARM,
            charm,
            1,
            () => hold('basic_attack_charm', 8),
            { basic_attack_charm: 0, lumber: 10 },
        ],
        [
            'that charm, the base crafted before them',
            CHARM,
            charm,
            1,
            () => hold('basic_attack_charm', 1),
            // Which copy was crafted is not known: the eight inputs take it, and one is made for the base instead
            { basic_attack_charm: 7, lumber: 10 },
        ],
        [
            'that charm, some copies bought and the materials held',
            CHARM,
            charm,
            1,
            () => hold('basic_attack_charm', 3) && hold('lumber', 10),
            { basic_attack_charm: 5, lumber: 0 },
        ],
        [
            'that charm, all of them there',
            CHARM,
            charm,
            1,
            () => hold('basic_attack_charm', 9),
            { basic_attack_charm: 0, lumber: 0 },
        ],
    ])('%s', (_label, action, upgradeBaseAcquisition, count, setup, expected) => {
        setup();
        const lines = calculateMaterialRequirements(action, count, true, { ownerId: 'me', upgradeBaseAcquisition });
        expect(toBuy(lines)).toEqual(expected);
        // The base itself is named for what is left to craft, and is never for sale
        for (const line of lines.filter((row) => row.crafted)) expect(line.isTradeable).toBe(false);
    });

    // The recipe's other materials, crafted where that is cheaper: with any base, or with none
    const cheese = { '/items/cheese': '/actions/cheesesmithing/cheese' };
    const only = (inputCrafts) => ({ kind: 'none', itemHrid: null, startLevel: 0, targetLevel: 0, inputCrafts });
    test.each([
        ['a recipe with no base', BASE_ACTION, only(cheese), 1, () => {}, { milk: 36 }],
        ['some of them held', BASE_ACTION, only(cheese), 2, () => hold('cheese', 10), { milk: 52 }],
        ['all of them held', BASE_ACTION, only(cheese), 1, () => hold('cheese', 18), { milk: 0 }],
        [
            'a craft of them queued',
            BASE_ACTION,
            only(cheese),
            1,
            () => hold('milk', 36) && queue(cheese['/items/cheese'], 18),
            { milk: 0 },
        ],
        [
            'a base to buy',
            AZURE,
            { ...sword(null), itemHrid: '/items/verdant_sword', inputCrafts: cheese },
            1,
            () => {},
            { azure_cheese: 36, milk: 4, verdant_sword: 1 },
        ],
        [
            'a base crafted from them too',
            AZURE,
            { ...azure, baseCrafts: { ...twoTiers, ...cheese }, inputCrafts: cheese },
            1,
            () => hold('cheese', 5),
            { azure_cheese: 36, verdant_cheese: 27, milk: 30 },
        ],
        [
            'a charm made from the charm it upgrades',
            CHARM,
            { ...charm, inputCrafts: charm.baseCrafts },
            1,
            () => hold('basic_attack_charm', 2),
            { lumber: 70 },
        ],
        [
            'that charm, its base held',
            CHARM,
            { ...charm, kind: 'owned', baseCrafts: undefined, inputCrafts: charm.baseCrafts },
            1,
            () => hold('basic_attack_charm', 1),
            { lumber: 80, basic_attack_charm: 0 },
        ],
    ])('materials to craft: %s', (_label, action, upgradeBaseAcquisition, count, setup, expected) => {
        setup();
        const lines = calculateMaterialRequirements(action, count, true, { ownerId: 'me', upgradeBaseAcquisition });
        expect(toBuy(lines)).toEqual(expected);
    });

    test('a craft that needs more of a part after its first copies were held is named after that part', () => {
        recipe('crafting', 'expert_attack_charm', { advanced_attack_charm: 6 }, 'advanced_attack_charm');
        const crafts = { ...charm.baseCrafts, '/items/advanced_attack_charm': CHARM };
        hold('basic_attack_charm', 54);
        const lines = calculateMaterialRequirements('/actions/crafting/expert_attack_charm', 1, true, {
            upgradeBaseAcquisition: { ...sword(crafts), itemHrid: '/items/advanced_attack_charm', inputCrafts: crafts },
        });
        expect(lines.find((line) => line.crafted).craftSteps).toEqual([
            { itemHrid: '/items/basic_attack_charm', count: 9 },
            { itemHrid: '/items/advanced_attack_charm', count: 7 },
        ]);
    });

    test('bought in any portions and any order, the list ends on what it asked at the start', () => {
        // The game's own recipes: what a target buys is also crafted, or used by a craft, for its base
        recipe('cheesesmithing', 'eternal_cheese', { eternal_milk: 2 });
        recipe('tailoring', 'dragon_leather', { dragon_hide: 2 });
        recipe('tailoring', 'ethereal_fabric', { ethereal_fiber: 2 });
        const cloth = { eternal_cheese: 750, dragon_leather: 750, ethereal_fabric: 750 };
        recipe('tailoring', 'dragon_belt', { dragon_claw: 20, ...cloth }, 'talisman_belt');
        const belt = { orions_star: 20, eternal_cheese: 1000, dragon_leather: 1000, ethereal_fabric: 1000 };
        recipe('tailoring', 'orions_belt', belt, 'dragon_belt');
        recipe('crafting', 'advanced_crafting_charm', { basic_crafting_charm: 8 }, 'basic_crafting_charm');
        recipe('crafting', 'expert_crafting_charm', { advanced_crafting_charm: 6 }, 'advanced_crafting_charm');
        recipe('crafting', 'master_crafting_charm', { expert_crafting_charm: 4 }, 'expert_crafting_charm');
        const shield = { griffin_talon: 20, griffin_leather: 10, holy_bulwark: 60, amber: 100 };
        recipe('cheesesmithing', 'griffin_bulwark', shield, 'spiked_bulwark');
        recipe('cheesesmithing', 'holy_bulwark', { holy_cheese: 216 }, 'rainbow_bulwark');
        recipe('cheesesmithing', 'rainbow_bulwark', { rainbow_cheese: 156 }, 'crimson_bulwark');
        recipe('cheesesmithing', 'holy_cheese', { holy_milk: 2 });
        for (const { inputItems, upgradeItemHrid } of Object.values(state.gameData.actionDetailMap))
            for (const hrid of [...inputItems.map((input) => input.itemHrid), upgradeItemHrid].filter(Boolean))
                state.gameData.itemDetailMap[hrid] ??= { name: hrid, isTradable: true };
        const base = (type, ...crafted) => ({
            ...sword(
                Object.fromEntries(crafted.map(([name, by = type]) => [`/items/${name}`, `/actions/${by}/${name}`]))
            ),
            itemHrid: `/items/${crafted[0][0]}`,
        });
        const beltBase = [
            ['dragon_belt'],
            ['eternal_cheese', 'cheesesmithing'],
            ['dragon_leather'],
            ['ethereal_fabric'],
        ];
        const cloths = Object.fromEntries(Object.entries(base('tailoring', ...beltBase).baseCrafts).slice(1));
        const shields = base('cheesesmithing', ['holy_bulwark'], ['rainbow_bulwark'], ['holy_cheese']).baseCrafts;
        const cases = [
            ['/actions/tailoring/orions_belt', base('tailoring', ...beltBase)],
            ['/actions/crafting/expert_crafting_charm', base('crafting', ['advanced_crafting_charm'])],
            [
                '/actions/crafting/master_crafting_charm',
                base('crafting', ['expert_crafting_charm'], ['advanced_crafting_charm']),
            ],
            [SWORD, sword()],
            // Crafted other materials: the belt's cloths, for itself and its base, and a chain of sixty shields
            ['/actions/tailoring/orions_belt', { ...base('tailoring', ...beltBase), inputCrafts: cloths }],
            [
                '/actions/cheesesmithing/griffin_bulwark',
                { ...sword(null), itemHrid: '/items/spiked_bulwark', inputCrafts: shields },
            ],
        ];
        for (const [action, upgradeBaseAcquisition] of cases) {
            for (const count of [1, 3]) {
                const list = () =>
                    toBuy(
                        calculateMaterialRequirements(action, count, true, { ownerId: 'me', upgradeBaseAcquisition })
                    );
                state.inventory = [];
                const asked = list();
                const items = Object.keys(asked);
                // One lot of each item a round, or an item finished before the next is started
                for (const order of [items, [...items].reverse()])
                    for (const share of [0.3, 0.5, 1])
                        for (const inTurn of [true, false]) {
                            state.inventory = [];
                            const bought = Object.fromEntries(items.map((item) => [item, 0]));
                            const buy = (item) => {
                                const lot = Math.ceil(list()[item] * share);
                                if (!lot) return false;
                                bought[item] += lot;
                                state.inventory = [];
                                for (const [name, units] of Object.entries(bought)) if (units) hold(name, units);
                                return true;
                            };
                            for (let round = 0, more = true; more && round < 60; round++) {
                                more = false;
                                for (const item of order) {
                                    if (inTurn) more = buy(item) || more;
                                    else for (let lot = 0; lot < 60 && buy(item); lot++) more = true;
                                }
                            }
                            expect(bought, `${action} x${count}, ${share} a lot`).toEqual(asked);
                        }
            }
        }
    });

    test.each([
        // 18 less a tenth is 16.2 a craft
        [ARTISAN_MATERIAL_MODE.EXPECTED, 33],
        [ARTISAN_MATERIAL_MODE.WORST_CASE, 34],
    ])('Artisan is taken off each craft of the base, for the crafts it takes (%s)', (mode, cheese) => {
        state.settings.actions_artisanMaterialMode = mode;
        state.drinks = [{ itemHrid: '/items/artisan_tea' }];
        state.gameData.itemDetailMap['/items/artisan_tea'] = {
            name: 'Artisan Tea',
            consumableDetail: { buffs: [{ typeHrid: '/buff_types/artisan', flatBoost: 0.1 }] },
        };
        const lines = calculateMaterialRequirements(SWORD, 2, false, { upgradeBaseAcquisition: sword() });
        expect(toBuy(lines).cheese).toBe(cheese);
        expect(lines.find((line) => line.crafted).craftSteps).toEqual([{ itemHrid: '/items/cheese_sword', count: 2 }]);
    });
});

describe('mergeMaterialsByItem', () => {
    const row = (extra) => ({
        itemHrid: '/items/basic_attack_charm',
        itemName: 'Basic Attack Charm',
        required: 16,
        have: 16,
        queued: 0,
        available: 16,
        missing: 0,
        isTradeable: true,
        isUpgradeItem: false,
        ...extra,
    });

    test('the input and upgrade rows of a charm become one row with the combined need and shortfall, held counted once', () => {
        const merged = mergeMaterialsByItem([
            row(),
            row({ required: 2, available: 0, missing: 2, isUpgradeItem: true }),
        ]);
        expect(merged).toHaveLength(1);
        expect(merged[0]).toMatchObject({ required: 18, have: 16, available: 16, missing: 2, isUpgradeItem: false });
    });

    test('through the calculator: 16 held of an 18-unit need is one row, 18 required, 2 missing', () => {
        state.gameData.itemDetailMap['/items/basic_attack_charm'] = { name: 'Basic Attack Charm', isTradable: true };
        state.gameData.actionDetailMap['/actions/crafting/advanced_attack_charm'] = {
            type: '/action_types/crafting',
            inputItems: [{ itemHrid: '/items/basic_attack_charm', count: 8 }],
            upgradeItemHrid: '/items/basic_attack_charm',
        };
        state.inventory = [{ itemHrid: '/items/basic_attack_charm', count: 16 }];
        const merged = mergeMaterialsByItem(
            calculateMaterialRequirements('/actions/crafting/advanced_attack_charm', 2)
        );
        expect(merged).toHaveLength(1);
        expect(merged[0]).toMatchObject({ required: 18, have: 16, missing: 2 });
    });

    test('a third row of the same item folds in too', () => {
        const merged = mergeMaterialsByItem([
            row({ required: 8, available: 8, missing: 0 }),
            row({ required: 8, available: 0, missing: 8 }),
            row({ required: 2, available: 0, missing: 2, isUpgradeItem: true }),
        ]);
        expect(merged).toHaveLength(1);
        expect(merged[0]).toMatchObject({ required: 18, missing: 10 });
    });

    test('the same item at two enhancement levels stays two rows', () => {
        const merged = mergeMaterialsByItem([
            row({ required: 1, missing: 1 }),
            row({ required: 1, missing: 1, enhancementLevel: 10, isUpgradeItem: true }),
        ]);
        expect(merged).toHaveLength(2);
        expect(merged.map((m) => m.enhancementLevel || 0)).toEqual([0, 10]);
    });

    test('nothing missing and zero held both merge without inventing a shortfall or a stock', () => {
        const none = mergeMaterialsByItem([
            row({ required: 2, available: 2, missing: 0 }),
            row({ required: 1, missing: 0 }),
        ]);
        expect(none[0]).toMatchObject({ required: 3, missing: 0 });
        const zero = mergeMaterialsByItem([
            row({ required: 8, have: 0, available: 0, missing: 8 }),
            row({ required: 2, have: 0, available: 0, missing: 2, isUpgradeItem: true }),
        ]);
        expect(zero[0]).toMatchObject({ required: 10, have: 0, missing: 10 });
    });

    test('different items, owned-route rows and an empty list pass through; inputs are not mutated', () => {
        const a = row();
        const owned = row({ acquisition: { kind: 'owned' }, isUpgradeItem: true });
        const other = row({ itemHrid: '/items/other' });
        const out = mergeMaterialsByItem([a, owned, other, row({ required: 2, missing: 2 })]);
        expect(out).toHaveLength(3);
        expect(a.required).toBe(16);
        expect(mergeMaterialsByItem([])).toEqual([]);
    });
});
