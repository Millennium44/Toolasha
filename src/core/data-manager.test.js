/**
 * Tests for DataManager event forwarding
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { runningAction } from '../utils/combat-actions.js';
import { buildActionCompleted } from '../__fixtures__/wire/action-completed.js';
import { buildItemsUpdated } from '../__fixtures__/wire/items-updated.js';
import { buildCharacterAction } from '../__fixtures__/wire/character-actions.js';
import { buildCollectionRow, buildCollectionsUpdated } from '../__fixtures__/wire/collections-updated.js';
import { buildSkillRow, buildSkillsUpdated } from '../__fixtures__/wire/skills-updated.js';
import { buildQuest, buildQuestDiscarded } from '../__fixtures__/wire/quests-updated.js';
import { buildCharacterStatsUpdated } from '../__fixtures__/wire/character-stats-updated.js';
import { buildNewBattle } from '../__fixtures__/wire/new-battle.js';
import { buildPartyUpdated } from '../__fixtures__/wire/party-updated.js';

let webSocketHandlers = new Map();

import { buildGuildLeftUpdated } from '../__fixtures__/wire/guild.js';
vi.mock('./websocket.js', () => {
    webSocketHandlers = new Map();

    return {
        default: {
            on: vi.fn((event, handler) => {
                webSocketHandlers.set(event, handler);
            }),
            off: vi.fn((event, handler) => {
                if (webSocketHandlers.get(event) === handler) {
                    webSocketHandlers.delete(event);
                }
            }),
            onSocketEvent: vi.fn(),
            offSocketEvent: vi.fn(),
            saveCombatSimSnapshot: vi.fn(() => true),
        },
    };
});

const storageMock = vi.hoisted(() => ({
    data: new Map(),
    getJSON: null,
    setJSON: null,
    get: null,
    set: null,
    flushAll: null,
}));

/** Namespaced key so the plain and JSON stores in the mock cannot collide */
const storeKey = (storeName, key) => `${storeName}::${key}`;

vi.mock('./storage.js', () => ({
    default: {
        getJSON: (key, storeName, fallback) => storageMock.getJSON(key, storeName, fallback),
        setJSON: (key, value, storeName) => storageMock.setJSON(key, value, storeName),
        get: (key, storeName, fallback) => storageMock.get(key, storeName, fallback),
        set: (key, value, storeName) => storageMock.set(key, value, storeName),
        flushAll: () => storageMock.flushAll(),
        update: async (key, mutate) => {
            const current = storageMock.data.get(key);
            const next = mutate(current, current !== undefined);
            if (next === undefined) return { written: false, value: current };
            storageMock.data.set(key, next);
            return { written: true, value: next };
        },
    },
}));

beforeEach(() => {
    storageMock.data = new Map();
    storageMock.getJSON = vi.fn(async (key, _storeName, fallback) =>
        storageMock.data.has(key) ? storageMock.data.get(key) : fallback
    );
    storageMock.setJSON = vi.fn(async (key, value) => {
        storageMock.data.set(key, value);
        return true;
    });
    storageMock.get = vi.fn(async (key, storeName = 'settings', fallback = null) => {
        const k = storeKey(storeName, key);
        return storageMock.data.has(k) ? storageMock.data.get(k) : fallback;
    });
    storageMock.set = vi.fn(async (key, value, storeName = 'settings') => {
        storageMock.data.set(storeKey(storeName, key), value);
        return true;
    });
    storageMock.flushAll = vi.fn(async () => {});
});

// The DataManager under test is a singleton shared by every test in this file, so
// whatever one test leaves on it is what the next one starts from. The one that
// bites is `activeSocket`: the stale-socket tests bind a socket to it, and every
// character-scoped handler afterwards rejects messages that arrive with no socket
// context — which is how the rest of the file drives them — so the handler silently
// does nothing and the assertion reads the untouched state. Fake timers are the
// same story from the other direction.
beforeEach(async () => {
    vi.useRealTimers();
    const { default: dataManager } = await import('./data-manager.js');
    resetCharacter(dataManager);
});

/** A minimal init_character_data payload. */
const initPayload = (overrides = {}) => ({
    character: { id: 'char-1', name: 'Tester' },
    characterSkills: [],
    characterItems: [],
    characterActions: [],
    characterQuests: [],
    ...overrides,
});

/**
 * Put the singleton back to a first-login state so a test is not reading
 * whatever the previous one left behind.
 * @param {Object} dataManager - The singleton
 */
function resetCharacter(dataManager) {
    dataManager.currentCharacterId = null;
    dataManager.currentCharacterName = null;
    dataManager.characterData = null;
    dataManager.characterGuildBuffMap = {};
    dataManager.guildBuildingLevelMap = {};
    dataManager.guildShrineCapturedAt = null;
    dataManager.guildShrineHydrated = false;
    dataManager.guildShrineHydration = null;
    dataManager.guildShrineGuildId = null;
    dataManager.activeSocket = null;
}

describe('DataManager', () => {
    test('forwards market item order book updates', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const listener = vi.fn();
        const payload = {
            marketItemOrderBooks: {
                itemHrid: '/items/gourmet_tea',
            },
        };

        dataManager.on('market_item_order_books_updated', listener);

        const handler = webSocketHandlers.get('market_item_order_books_updated');
        expect(typeof handler).toBe('function');

        handler(payload);

        // Wait for deferred emit (setTimeout in emit())
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(listener).toHaveBeenCalledWith(payload);
    });

    test('keeps the latest order book push for a feature that starts after it', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const handler = webSocketHandlers.get('market_item_order_books_updated');
        const first = { marketItemOrderBooks: { itemHrid: '/items/cheese' } };
        const second = { marketItemOrderBooks: { itemHrid: '/items/milk' } };

        handler(first);
        expect(dataManager.getLastOrderBooks()).toBe(first);
        handler(second);
        expect(dataManager.getLastOrderBooks()).toBe(second);
        // A push with no book in it is not an order book to remember
        handler({});
        expect(dataManager.getLastOrderBooks()).toBe(second);
    });

    test('forwards market item value updates unguarded by socket ownership', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const listener = vi.fn();
        const payload = { marketValuesVersion: 12, marketItemValues: { '/items/log': { 0: 200 } } };

        dataManager.on('market_item_values_updated', listener);

        const handler = webSocketHandlers.get('market_item_values_updated');
        expect(typeof handler).toBe('function');

        handler(payload);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(listener).toHaveBeenCalledWith(payload);
        dataManager.off('market_item_values_updated', listener);
    });

    test('community_buffs_updated refreshes the levels getCommunityBuffLevel reads', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterData = {
            communityBuffs: [{ hrid: '/community_buff_types/experience', level: 3 }],
        };

        const handler = webSocketHandlers.get('community_buffs_updated');
        expect(typeof handler).toBe('function');

        handler({ communityBuffs: [{ hrid: '/community_buff_types/experience', level: 4 }] });

        expect(dataManager.getCommunityBuffLevel('/community_buff_types/experience')).toBe(4);
    });

    test('merges market listings updates and emits updated list', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const listener = vi.fn();
        const payload = {
            endMarketListings: [
                { id: 2, price: 250, isSell: true },
                { id: 3, price: 300, isSell: false },
            ],
        };

        dataManager.characterData = {
            myMarketListings: [
                { id: 1, price: 100, isSell: true },
                { id: 2, price: 200, isSell: true },
            ],
        };

        dataManager.on('market_listings_updated', listener);

        const handler = webSocketHandlers.get('market_listings_updated');
        expect(typeof handler).toBe('function');

        handler(payload);

        // Wait for deferred emit (setTimeout in emit())
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(dataManager.getMarketListings()).toEqual([
            { id: 1, price: 100, isSell: true },
            { id: 2, price: 250, isSell: true },
            { id: 3, price: 300, isSell: false },
        ]);
        expect(listener).toHaveBeenCalledWith({
            ...payload,
            myMarketListings: [
                { id: 1, price: 100, isSell: true },
                { id: 2, price: 250, isSell: true },
                { id: 3, price: 300, isSell: false },
            ],
        });
    });
});

/**
 * Item marks (Favorite / Lock). A locked item cannot be sold to the shop or
 * listed on the market; `isItemLocked`/`isItemFavorite` are the shared read
 * every sell path (bulk-sell-assistant, sell-queue) checks against.
 *
 * `characterItemMarks` arrives as part of `init_character_data` itself — it is
 * just another field on `characterData`, like `myMarketListings` — so there is
 * no dedicated init test here beyond confirming the helpers read that field.
 * `item_marks_updated` is the one with its own handler, tested below.
 */
describe('item marks (Favorite / Lock)', () => {
    test('no marks at all leaves both helpers false, unchanged from today', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterData = { characterItemMarks: [] };

        expect(dataManager.isItemLocked('/items/cheese')).toBe(false);
        expect(dataManager.isItemFavorite('/items/cheese')).toBe(false);
    });

    test('no characterData at all (pre-login) leaves both helpers false', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterData = null;

        expect(dataManager.isItemLocked('/items/cheese')).toBe(false);
        expect(dataManager.isItemFavorite('/items/cheese')).toBe(false);
    });

    test('a single-level lock (this_level scope) locks only that level', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterData = {
            characterItemMarks: [
                { itemHrid: '/items/cheese', kind: 'lock', minEnhancementLevel: 3, maxEnhancementLevel: 3 },
            ],
        };

        expect(dataManager.isItemLocked('/items/cheese', 3)).toBe(true);
        expect(dataManager.isItemLocked('/items/cheese', 0)).toBe(false);
        expect(dataManager.isItemLocked('/items/cheese', 4)).toBe(false);
        expect(dataManager.isItemLocked('/items/other', 3)).toBe(false);
    });

    test('an all-levels lock (all_levels scope, min 0 max 1000) locks every level', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterData = {
            characterItemMarks: [
                { itemHrid: '/items/cheese', kind: 'lock', minEnhancementLevel: 0, maxEnhancementLevel: 1000 },
            ],
        };

        expect(dataManager.isItemLocked('/items/cheese', 0)).toBe(true);
        expect(dataManager.isItemLocked('/items/cheese', 10)).toBe(true);
        expect(dataManager.isItemLocked('/items/cheese', 1000)).toBe(true);
    });

    test('a favorite mark does not read as locked, and vice versa', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterData = {
            characterItemMarks: [
                { itemHrid: '/items/cheese', kind: 'favorite', minEnhancementLevel: 0, maxEnhancementLevel: 1000 },
            ],
        };

        expect(dataManager.isItemFavorite('/items/cheese')).toBe(true);
        expect(dataManager.isItemLocked('/items/cheese')).toBe(false);
    });

    test('item_marks_updated replaces the mark list', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterData = {
            characterItemMarks: [
                { itemHrid: '/items/cheese', kind: 'lock', minEnhancementLevel: 0, maxEnhancementLevel: 1000 },
            ],
        };

        const handler = webSocketHandlers.get('item_marks_updated');
        expect(typeof handler).toBe('function');

        handler({
            characterItemMarks: [
                { itemHrid: '/items/wine', kind: 'lock', minEnhancementLevel: 0, maxEnhancementLevel: 1000 },
            ],
        });

        // The old lock is gone, replaced wholesale by the new list
        expect(dataManager.isItemLocked('/items/cheese')).toBe(false);
        expect(dataManager.isItemLocked('/items/wine')).toBe(true);
    });

    test('an unrecognised item_marks_updated shape is ignored, not thrown, and leaves marks as they were', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterData = {
            characterItemMarks: [
                { itemHrid: '/items/cheese', kind: 'lock', minEnhancementLevel: 0, maxEnhancementLevel: 1000 },
            ],
        };

        const handler = webSocketHandlers.get('item_marks_updated');
        expect(() => handler({ someOtherShape: true })).not.toThrow();

        expect(dataManager.isItemLocked('/items/cheese')).toBe(true);
    });
});

/**
 * The desync the labyrinth produces.
 *
 * The lab equips a loadout per room and restores on exit. Equipment tracked
 * those swaps because `items_updated` was handled; abilities did not, because
 * nothing applied `abilities_updated` at all — so the equipped kit stayed frozen
 * at whatever login reported and the combat sim simulated a kit the character
 * had not been wearing for hours.
 *
 * These replay the message sequence rather than testing the reconciler, which
 * has its own tests: what is being checked here is that the handlers are wired
 * and that the view the sim reads is the view the messages update.
 */
describe('equipped abilities through a labyrinth run', () => {
    /**
     * Log in with a kit.
     * @param {Object} dataManager - The singleton
     * @param {Array<Object>} combatAbilities - Equipped abilities at login
     */
    async function login(dataManager, combatAbilities) {
        resetCharacter(dataManager);
        // The handler queues its body behind a promise chain, so two inits cannot
        // interleave mid-teardown; awaiting it is what makes the state visible here
        return webSocketHandlers.get('init_character_data')(
            initPayload({
                characterAbilities: combatAbilities.map((a) => ({ ...a, experience: 0 })),
                combatUnit: { combatAbilities },
            })
        );
    }

    const NORMAL = [
        { abilityHrid: '/abilities/aura', slotNumber: 1, level: 10 },
        { abilityHrid: '/abilities/cleave', slotNumber: 2, level: 10 },
        { abilityHrid: '/abilities/toughness', slotNumber: 3, level: 10 },
    ];

    test('a loadouts_updated message keeps the login copy of the loadouts current', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        await login(dataManager, NORMAL);
        const characterLoadoutMap = { 39837: { id: 39837, name: 'Melee - Stab', wearableMap: {} } };

        webSocketHandlers.get('loadouts_updated')({ characterLoadoutMap });
        expect(dataManager.characterData.characterLoadoutMap).toBe(characterLoadoutMap);

        // A message with no map says nothing about the loadouts
        webSocketHandlers.get('loadouts_updated')({});
        expect(dataManager.characterData.characterLoadoutMap).toBe(characterLoadoutMap);
    });

    test('a lab loadout replaces the kit and leaving restores it', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        await login(dataManager, NORMAL);

        expect(dataManager.getEquippedAbilities().map((a) => a.abilityHrid)).toEqual([
            '/abilities/aura',
            '/abilities/cleave',
            '/abilities/toughness',
        ]);

        // Entering the labyrinth: the room loadout swaps two of the three slots.
        // The server reports the ability that left with slotNumber 0.
        webSocketHandlers.get('abilities_updated')({
            endCharacterAbilities: [
                { abilityHrid: '/abilities/cleave', slotNumber: 0 },
                { abilityHrid: '/abilities/toughness', slotNumber: 0 },
                { abilityHrid: '/abilities/fireball', slotNumber: 2, level: 8 },
                { abilityHrid: '/abilities/frost_surge', slotNumber: 3, level: 8 },
            ],
        });

        expect(dataManager.getEquippedAbilities().map((a) => a.abilityHrid)).toEqual([
            '/abilities/aura',
            '/abilities/fireball',
            '/abilities/frost_surge',
        ]);

        // Leaving the labyrinth: the normal loadout comes back
        webSocketHandlers.get('abilities_updated')({
            endCharacterAbilities: [
                { abilityHrid: '/abilities/fireball', slotNumber: 0 },
                { abilityHrid: '/abilities/frost_surge', slotNumber: 0 },
                { abilityHrid: '/abilities/cleave', slotNumber: 2, level: 10 },
                { abilityHrid: '/abilities/toughness', slotNumber: 3, level: 10 },
            ],
        });

        expect(dataManager.getEquippedAbilities().map((a) => a.abilityHrid)).toEqual([
            '/abilities/aura',
            '/abilities/cleave',
            '/abilities/toughness',
        ]);
        // And the lab abilities are gone, not merely reordered behind them
        expect(dataManager.getEquippedAbilities()).toHaveLength(3);
    });

    test('the raw characterData field the sim reads is the one that moved', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        await login(dataManager, NORMAL);

        webSocketHandlers.get('abilities_updated')({
            endCharacterAbilities: [{ abilityHrid: '/abilities/cleave', slotNumber: 0 }],
        });

        expect(dataManager.characterData.combatUnit.combatAbilities.map((a) => a.abilityHrid)).toEqual([
            '/abilities/aura',
            '/abilities/toughness',
        ]);
    });

    test('a battle settles the kit even when no update message was understood', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        await login(dataManager, NORMAL);

        webSocketHandlers.get('new_battle')({
            players: [
                {
                    character: { id: 'char-1', name: 'Tester' },
                    // Real shape: the kit sits on the player, not under combatDetails
                    combatAbilities: [
                        { abilityHrid: '/abilities/aura', slotNumber: 1, level: 10 },
                        { abilityHrid: '/abilities/smack', slotNumber: 2, level: 3 },
                    ],
                },
                {
                    character: { id: 'char-9', name: 'Somebody Else' },
                    combatAbilities: [{ abilityHrid: '/abilities/impale', slotNumber: 1 }],
                },
            ],
        });

        expect(dataManager.getEquippedAbilities().map((a) => a.abilityHrid)).toEqual([
            '/abilities/aura',
            '/abilities/smack',
        ]);
    });

    describe('a captured battle, whose kit rows carry no slotNumber', () => {
        /** The captured message, made to be about the logged-in character */
        function capturedBattle() {
            const battle = buildNewBattle();
            battle.players[0].character = { id: 'char-1', name: 'Tester' };
            return battle;
        }

        test('the slots survive, so a later equip displaces the occupant of its slot', async () => {
            const { default: dataManager } = await import('./data-manager.js');
            const battle = capturedBattle();
            const kit = battle.players[0].combatAbilities;
            expect(kit.every((a) => a.slotNumber === undefined)).toBe(true);
            await login(
                dataManager,
                kit.map((a, i) => ({ abilityHrid: a.abilityHrid, slotNumber: i + 1, level: a.level }))
            );

            webSocketHandlers.get('new_battle')(battle);
            // Slot 2 is taken by a new ability; the one that sat there must leave
            webSocketHandlers.get('abilities_updated')({
                endCharacterAbilities: [{ abilityHrid: '/abilities/fireball', slotNumber: 2, level: 5 }],
            });

            const equipped = dataManager.getEquippedAbilities().map((a) => a.abilityHrid);
            expect(equipped).toHaveLength(kit.length);
            expect(equipped).toContain('/abilities/fireball');
            expect(equipped).not.toContain(kit[1].abilityHrid);
        });

        test('with no slot known anywhere, the server order numbers them', async () => {
            const { default: dataManager } = await import('./data-manager.js');
            const battle = capturedBattle();
            const kit = battle.players[0].combatAbilities;
            await login(dataManager, [{ abilityHrid: '/abilities/stale', level: 1 }]);

            webSocketHandlers.get('new_battle')(battle);

            expect(dataManager.getEquippedAbilities().map((a) => a.slotNumber)).toEqual(kit.map((_, i) => i + 1));
        });
    });

    test('experience ticks raise a level without disturbing the kit', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        await login(dataManager, NORMAL);

        webSocketHandlers.get('action_completed')({
            endCharacterAction: { id: 1, isDone: true },
            endCharacterAbilities: [{ abilityHrid: '/abilities/cleave', level: 11, experience: 5000 }],
        });

        expect(dataManager.getEquippedAbilities()).toHaveLength(3);
        expect(dataManager.getEquippedAbilities().find((a) => a.abilityHrid === '/abilities/cleave').level).toBe(11);
        expect(dataManager.getLearnedAbilities().find((a) => a.abilityHrid === '/abilities/cleave').experience).toBe(
            5000
        );
    });
});

/**
 * Guild shrine levels reaching the client at all.
 *
 * They ride on guild traffic that a session may never see, which is why the
 * upgrade advisor keeps having to say it does not know whether a shrine can
 * support a level. Capture is by shape and persistence is per character, so the
 * next login starts with the last reading rather than with nothing.
 */
describe('guild shrine levels', () => {
    test('are captured off whatever message carries them, and persisted', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        await webSocketHandlers.get('init_character_data')(initPayload());

        expect(dataManager.getGuildBuildingLevel('/guild_shrines/force')).toBe(0);

        webSocketHandlers.get('*')({
            type: 'guild_updated',
            guild: { id: 'g1' },
            characterGuildBuffMap: {
                '/guild_buffs/force_combat': { guildBuffHrid: '/guild_buffs/force_combat', level: 4 },
            },
            guildBuildingLevelMap: { '/guild_shrines/force': 6 },
        });

        expect(dataManager.getCharacterGuildBuffLevel('/guild_buffs/force_combat')).toBe(4);
        expect(dataManager.getGuildBuildingLevel('/guild_shrines/force')).toBe(6);
        expect(dataManager.isGuildBuildingMapKnown()).toBe(true);
        expect(dataManager.getGuildShrineCapturedAt()).toBeGreaterThan(0);
        expect(dataManager.isGuildShrineHydrated()).toBe(false);

        await dataManager.persistGuildShrineLevels();
        expect(storageMock.setJSON).toHaveBeenCalled();
    });

    test('a message carrying one map does not erase the other', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        await webSocketHandlers.get('init_character_data')(initPayload());

        webSocketHandlers.get('*')({ guildBuildingLevelMap: { '/guild_shrines/force': 6 } });
        webSocketHandlers.get('*')({ characterGuildBuffMap: { '/guild_buffs/force_combat': { level: 2 } } });

        expect(dataManager.getGuildBuildingLevel('/guild_shrines/force')).toBe(6);
        expect(dataManager.getCharacterGuildBuffLevel('/guild_buffs/force_combat')).toBe(2);
    });

    test('a login with no guild data hydrates the last reading, marked as old', async () => {
        const { default: dataManager } = await import('./data-manager.js');

        storageMock.data.set('guildShrineLevels_char-1', {
            characterGuildBuffMap: { '/guild_buffs/force_combat': { level: 4 } },
            guildBuildingLevelMap: { '/guild_shrines/force': 6 },
            guildId: 'g1',
            capturedAt: 1_700_000_000_000,
        });

        resetCharacter(dataManager);
        await webSocketHandlers.get('init_character_data')(initPayload());
        await dataManager.whenGuildShrineLevelsReady();

        expect(dataManager.getGuildBuildingLevel('/guild_shrines/force')).toBe(6);
        expect(dataManager.getCharacterGuildBuffLevel('/guild_buffs/force_combat')).toBe(4);
        expect(dataManager.isGuildShrineHydrated()).toBe(true);
        expect(dataManager.getGuildShrineCapturedAt()).toBe(1_700_000_000_000);
    });

    test('a leave empties the stored building levels, and keeps the stored buff levels', async () => {
        const { default: dataManager } = await import('./data-manager.js');

        resetCharacter(dataManager);
        await webSocketHandlers.get('init_character_data')(initPayload());
        await dataManager.whenGuildShrineLevelsReady();
        webSocketHandlers.get('*')({ guildBuildingLevelMap: { '/guild_shrines/force': 6 } });
        // A reading made earlier holds buff levels this session was never told
        storageMock.data.set('guildShrineLevels_char-1', {
            characterGuildBuffMap: { '/guild_buffs/force_combat': { level: 4 } },
            guildBuildingLevelMap: { '/guild_shrines/force': 6 },
            guildId: 'g1',
            capturedAt: 1_700_000_000_000,
        });

        webSocketHandlers.get('*')(buildGuildLeftUpdated());
        await new Promise((resolve) => setTimeout(resolve, 0));

        const record = storageMock.data.get('guildShrineLevels_char-1');
        expect(record.guildBuildingLevelMap).toEqual({});
        expect(record.characterGuildBuffMap['/guild_buffs/force_combat'].level).toBe(4);
    });

    test('a live message wins over the hydrated reading', async () => {
        const { default: dataManager } = await import('./data-manager.js');

        storageMock.data.set('guildShrineLevels_char-1', {
            characterGuildBuffMap: {},
            guildBuildingLevelMap: { '/guild_shrines/force': 6 },
            capturedAt: 1_700_000_000_000,
        });

        resetCharacter(dataManager);
        await webSocketHandlers.get('init_character_data')(initPayload());
        await dataManager.whenGuildShrineLevelsReady();
        expect(dataManager.getGuildBuildingLevel('/guild_shrines/force')).toBe(6);

        webSocketHandlers.get('*')({ guildBuildingLevelMap: { '/guild_shrines/force': 8 } });

        expect(dataManager.getGuildBuildingLevel('/guild_shrines/force')).toBe(8);
        expect(dataManager.isGuildShrineHydrated()).toBe(false);
    });

    test('login data that does carry the levels is not overwritten by an older reading', async () => {
        const { default: dataManager } = await import('./data-manager.js');

        storageMock.data.set('guildShrineLevels_char-1', {
            characterGuildBuffMap: { '/guild_buffs/force_combat': { level: 1 } },
            guildBuildingLevelMap: { '/guild_shrines/force': 1 },
            capturedAt: 1_600_000_000_000,
        });

        resetCharacter(dataManager);
        await webSocketHandlers.get('init_character_data')(
            initPayload({
                characterGuildBuffMap: { '/guild_buffs/force_combat': { level: 9 } },
                guildBuildingLevelMap: { '/guild_shrines/force': 10 },
            })
        );
        await dataManager.whenGuildShrineLevelsReady();

        expect(dataManager.getCharacterGuildBuffLevel('/guild_buffs/force_combat')).toBe(9);
        expect(dataManager.getGuildBuildingLevel('/guild_shrines/force')).toBe(10);
        expect(dataManager.isGuildShrineHydrated()).toBe(false);
    });

    test('a login that says the guild has built nothing is not filled from a guild the character left', async () => {
        const { default: dataManager } = await import('./data-manager.js');

        storageMock.data.set('guildShrineLevels_char-1', {
            characterGuildBuffMap: { '/guild_buffs/force_combat': { level: 4 } },
            guildBuildingLevelMap: { '/guild_shrines/force': 6, '/guild_buildings/builders_hall': 17 },
            capturedAt: 1_700_000_000_000,
        });

        resetCharacter(dataManager);
        await webSocketHandlers.get('init_character_data')(
            initPayload({ characterGuildBuffMap: {}, guildBuildingLevelMap: {} })
        );
        await dataManager.whenGuildShrineLevelsReady();

        expect(dataManager.guildBuildingLevelMap).toEqual({});
        expect(dataManager.getCharacterGuildBuffLevel('/guild_buffs/force_combat')).toBe(0);
        expect(dataManager.isGuildShrineHydrated()).toBe(false);

        // One map left out is still filled on its own
        resetCharacter(dataManager);
        await webSocketHandlers.get('init_character_data')(initPayload({ guildBuildingLevelMap: {} }));
        await dataManager.whenGuildShrineLevelsReady();
        expect(dataManager.guildBuildingLevelMap).toEqual({});
        expect(dataManager.getCharacterGuildBuffLevel('/guild_buffs/force_combat')).toBe(4);
    });

    test('the simulator snapshot drops the shrine buffs of a guild the character has left', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        await webSocketHandlers.get('init_character_data')(
            initPayload({ characterGuildBuffMap: { '/guild_buffs/force_combat': { level: 4 } } })
        );
        const { default: webSocketHook } = await import('./websocket.js');
        const saved = () => {
            webSocketHook.saveCombatSimSnapshot.mockClear();
            expect(dataManager.saveSimulatorSnapshot()).toBe(true);
            return webSocketHook.saveCombatSimSnapshot.mock.calls[0][0].characterGuildBuffMap;
        };
        expect(saved()).toEqual({ '/guild_buffs/force_combat': { level: 4 } });

        webSocketHandlers.get('*')({ characterGuildBuffMap: {} });
        expect(saved()).toEqual({});
    });

    test.each([
        ['the same guild', 'g1', { '/guild_shrines/force': 6 }],
        ['another guild', 'g2', {}],
    ])('a live message during the hydration read, from %s', async (_label, liveGuild, buildings) => {
        const { default: dataManager } = await import('./data-manager.js');
        storageMock.data.set('guildShrineLevels_char-1', {
            characterGuildBuffMap: { '/guild_buffs/force_combat': { level: 4 } },
            guildBuildingLevelMap: { '/guild_shrines/force': 6 },
            guildId: 'g1',
            capturedAt: 1_700_000_000_000,
        });

        // The read resolves with what was stored when it began, after the live message has saved over it
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        storageMock.getJSON = vi.fn(async (key, _storeName, fallback) => {
            const value = storageMock.data.has(key) ? storageMock.data.get(key) : fallback;
            await gate;
            return value;
        });

        resetCharacter(dataManager);
        await webSocketHandlers.get('init_character_data')(initPayload());
        webSocketHandlers.get('*')({
            guildID: liveGuild,
            characterGuildBuffMap: { '/guild_buffs/force_combat': { level: 7 } },
        });
        release();
        await dataManager.whenGuildShrineLevelsReady();

        expect(storageMock.data.get('guildShrineLevels_char-1')).toMatchObject({
            characterGuildBuffMap: { '/guild_buffs/force_combat': { level: 7 } },
            guildBuildingLevelMap: buildings,
            guildId: liveGuild,
        });
        expect(dataManager.getCharacterGuildBuffLevel('/guild_buffs/force_combat')).toBe(7);
        expect(dataManager.guildBuildingLevelMap).toEqual(buildings);
        expect(dataManager.guildShrineGuildId).toBe(liveGuild);
    });

    test('a hydration read that lands after a later switch does not stamp one character/guild onto another', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);

        // Character A's own persisted reading: no guild buffs personally bought
        // (an ordinary case — most players never buy any), but the guild itself
        // has built its shrine, which is what makes `guildBuildingLevelMap` carry
        // no per-row owner to check.
        storageMock.data.set('guildShrineLevels_char-A', {
            characterGuildBuffMap: {},
            guildBuildingLevelMap: { '/guild_shrines/force': 9 },
            capturedAt: 1_700_000_000_000,
        });

        // Gate the read for A's key so it stays in flight until released below,
        // simulating a slow IndexedDB read that overlaps a second switch.
        let releaseA;
        const gate = new Promise((resolve) => {
            releaseA = resolve;
        });
        const realGetJSON = storageMock.getJSON;
        storageMock.getJSON = vi.fn(async (key, storeName, fallback) => {
            if (key === 'guildShrineLevels_char-A') {
                await gate;
            }
            return realGetJSON(key, storeName, fallback);
        });

        // Character A logs in; its hydration read starts but is gated.
        await webSocketHandlers.get('init_character_data')(initPayload({ character: { id: 'char-A', name: 'Alpha' } }));
        const aHydration = dataManager.guildShrineHydration;

        // Before A's read resolves, the user switches to a different character
        // (in a different guild, or none) with no shrine reading of its own.
        await webSocketHandlers.get('init_character_data')(initPayload({ character: { id: 'char-B', name: 'Beta' } }));

        expect(dataManager.getCurrentCharacterId()).toBe('char-B');
        expect(dataManager.getGuildBuildingLevel('/guild_shrines/force')).toBe(0);

        // Now let A's stale read land.
        releaseA();
        await aHydration;

        // A's guild's shrine levels must not have leaked onto B.
        expect(dataManager.getCurrentCharacterId()).toBe('char-B');
        expect(dataManager.getGuildBuildingLevel('/guild_shrines/force')).toBe(0);
        expect(dataManager.isGuildShrineHydrated()).toBe(false);

        // The singleton's clock otherwise carries into later tests (see the
        // identical reset in 'overlapping character switches' below) and would
        // make their own A→B switch look rapid too.
        dataManager.lastCharacterSwitchTime = 0;
    });
});

describe('event listener snapshots (upstream 03204a5)', () => {
    test('character switching calls every listener when listeners remove themselves', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const calls = [];

        const first = () => {
            calls.push('first');
            dataManager.off('character_switching', first);
        };
        const second = () => {
            calls.push('second');
            dataManager.off('character_switching', second);
        };
        const third = () => {
            calls.push('third');
            dataManager.off('character_switching', third);
        };

        dataManager.on('character_switching', first);
        dataManager.on('character_switching', second);
        dataManager.on('character_switching', third);

        dataManager.emit('character_switching', {});

        expect(calls).toEqual(['first', 'second', 'third']);
    });

    test('a deferred event goes to listeners registered at emit time and still registered at delivery', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const stays = vi.fn();
        const leaves = vi.fn();
        const late = vi.fn();

        dataManager.on('snapshot_test', stays);
        dataManager.on('snapshot_test', leaves);
        dataManager.emit('snapshot_test', { id: 1 });

        // Unregistered in the gap between emit and the deferred delivery — the
        // shape a character switch produces, where a feature is torn down while
        // an event is already in flight. Calling it would hand a cleaned-up
        // feature an event it can no longer service.
        dataManager.off('snapshot_test', leaves);
        // Registered in the same gap: it did not exist when the event happened.
        dataManager.on('snapshot_test', late);

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(stays).toHaveBeenCalledWith({ id: 1 });
        expect(leaves).not.toHaveBeenCalled();
        expect(late).not.toHaveBeenCalled();

        dataManager.off('snapshot_test', stays);
        dataManager.off('snapshot_test', late);
    });

    test('a listener that unregisters others mid-delivery does not skip the rest', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const calls = [];
        const second = () => calls.push('second');
        const first = () => {
            calls.push('first');
            // Already-snapshotted and still registered when the loop reaches it
            dataManager.off('mid_delivery_test', first);
        };
        const third = () => calls.push('third');

        dataManager.on('mid_delivery_test', first);
        dataManager.on('mid_delivery_test', second);
        dataManager.on('mid_delivery_test', third);
        dataManager.emit('mid_delivery_test', {});

        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(calls).toEqual(['first', 'second', 'third']);
        dataManager.off('mid_delivery_test', second);
        dataManager.off('mid_delivery_test', third);
    });
});

describe('inventory index', () => {
    test('items_updated updates, removes and appends by id without rescanning', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const { default: webSocketHook } = await import('./websocket.js');
        webSocketHook.saveCombatSimSnapshot.mockClear();
        dataManager.characterItems = [
            { id: 'a', count: 1, itemLocationHrid: '/item_locations/inventory' },
            { id: 'b', count: 2, itemLocationHrid: '/item_locations/inventory' },
            { id: 'c', count: 3, itemLocationHrid: '/item_locations/inventory' },
        ];
        dataManager._itemIndexById = null;

        const handler = webSocketHandlers.get('items_updated');
        handler({
            endCharacterItems: [
                { id: 'b', count: 20 },
                { id: 'a', count: 0 },
                { id: 'd', count: 7 },
            ],
        });

        expect(dataManager.characterItems.map((i) => i.id)).toEqual(['b', 'c', 'd']);
        expect(dataManager.characterItems.find((i) => i.id === 'b').count).toBe(20);
        expect(dataManager.characterItems.find((i) => i.id === 'd').count).toBe(7);
        // Inventory ticks stay in memory; the simulator snapshot is written only when a
        // simulator is opened, not on every action for every player
        expect(webSocketHook.saveCombatSimSnapshot).not.toHaveBeenCalled();
    });

    test('the index recovers when characterItems is replaced behind its back', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterItems = [{ id: 'x', count: 1 }];
        dataManager._itemIndexById = null;
        expect(dataManager._itemIndexOf('x')).toBe(0);

        // Something outside the update paths reorders the array
        dataManager.characterItems = [
            { id: 'y', count: 5 },
            { id: 'x', count: 1 },
        ];
        expect(dataManager._itemIndexOf('x')).toBe(1);
        expect(dataManager._itemIndexOf('y')).toBe(0);
        expect(dataManager._itemIndexOf('nope')).toBe(-1);
    });

    test('action_completed removes a stack it used up, and the rest stay findable', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const at = (id, count) => ({
            id,
            count,
            itemHrid: `/items/${id}`,
            itemLocationHrid: '/item_locations/inventory',
        });
        dataManager.characterItems = [at('cotton_fabric', 10), at('egg', 5)];
        dataManager._itemIndexById = null;
        dataManager.characterActions = [];

        webSocketHandlers.get('action_completed')(
            buildActionCompleted({
                endCharacterAction: buildCharacterAction({ id: 99, isDone: true }),
                endCharacterItems: [at('cotton_fabric', 0), at('cotton_hat', 1), at('egg', 7), at('never_held', 0)],
            })
        );

        expect(dataManager.characterItems.map((i) => [i.id, i.count])).toEqual([
            ['egg', 7],
            ['cotton_hat', 1],
        ]);
    });

    test('action_completed moves the progress of the task it advanced, and leaves the others', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const quest = (id, currentCount, status = '/quest_status/in_progress') => ({
            id,
            category: '/quest_category/random_task',
            actionHrid: `/actions/foraging/${id}`,
            currentCount,
            goalCount: 236,
            status,
        });
        dataManager.characterItems = [];
        dataManager.characterActions = [];
        dataManager.characterQuests = [quest('misty_forest', 0), quest('egg', 4)];
        const complete = (endCharacterQuests) =>
            webSocketHandlers.get('action_completed')(
                buildActionCompleted({
                    endCharacterAction: buildCharacterAction({ id: 99, isDone: true }),
                    endCharacterItems: [],
                    endCharacterQuests,
                })
            );

        complete([quest('misty_forest', 1)]);
        complete([]);
        complete(null);
        expect(dataManager.characterQuests.map((q) => [q.id, q.currentCount])).toEqual([
            ['misty_forest', 1],
            ['egg', 4],
        ]);

        // Finished: no longer a running task, but still on the board to claim
        complete([quest('misty_forest', 236, '/quest_status/completed')]);
        expect(dataManager.getActiveTaskActionHrids()).toEqual(['/actions/foraging/egg']);
        expect(dataManager.characterQuests).toHaveLength(2);

        // Between two characters both lists are cleared, and a late action is the old character's
        dataManager.characterItems = null;
        dataManager.characterQuests = [];
        complete([quest('misty_forest', 1)]);
        expect(dataManager.characterQuests).toEqual([]);
    });

    test('action_completed inventory updates go through the same index', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const { default: webSocketHook } = await import('./websocket.js');
        webSocketHook.saveCombatSimSnapshot.mockClear();
        dataManager.characterItems = [{ id: 'a', count: 1, itemLocationHrid: '/item_locations/inventory' }];
        dataManager._itemIndexById = null;
        dataManager.characterActions = [];

        const handler = webSocketHandlers.get('action_completed');
        handler(
            buildActionCompleted({
                endCharacterAction: buildCharacterAction({ id: 99, isDone: true }),
                endCharacterItems: [
                    { id: 'a', count: 9, itemLocationHrid: '/item_locations/inventory' },
                    { id: 'z', count: 4, itemLocationHrid: '/item_locations/inventory' },
                    { id: 'ignored', count: 4, itemLocationHrid: '/item_locations/bank' },
                ],
            })
        );

        expect(dataManager.characterItems.map((i) => [i.id, i.count])).toEqual([
            ['a', 9],
            ['z', 4],
        ]);
        // Inventory ticks stay in memory; the simulator snapshot is written only when a
        // simulator is opened, not on every action for every player
        expect(webSocketHook.saveCombatSimSnapshot).not.toHaveBeenCalled();
    });
});

describe('saveSimulatorSnapshot', () => {
    test('writes the live inventory, abilities and drink slots stamped for the current character', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const { default: webSocketHook } = await import('./websocket.js');
        webSocketHook.saveCombatSimSnapshot.mockClear();
        dataManager.currentCharacterId = 'char-snap';
        dataManager.currentCharacterName = 'Snap';
        dataManager.isCharacterSwitching = false;
        dataManager.characterData = {
            character: { id: 'char-snap' },
            characterItems: [{ id: 'login', count: 1 }],
            characterAbilities: [{ abilityHrid: '/abilities/poke', level: 12 }],
            actionTypeDrinkSlotsMap: { '/action_types/combat': [] },
        };
        dataManager.characterItems = [{ id: 'now', count: 3 }];
        dataManager.actionTypeDrinkSlotsMap = new Map([['/action_types/combat', [{ itemHrid: '/items/tea' }]]]);

        expect(dataManager.saveSimulatorSnapshot()).toBe(true);

        const [snapshot, owner] = webSocketHook.saveCombatSimSnapshot.mock.calls[0];
        expect(owner).toEqual({ characterId: 'char-snap', characterName: 'Snap' });
        expect(snapshot.characterItems).toEqual([{ id: 'now', count: 3 }]);
        expect(snapshot.characterAbilities).toEqual([{ abilityHrid: '/abilities/poke', level: 12 }]);
        expect(snapshot.actionTypeDrinkSlotsMap).toEqual({ '/action_types/combat': [{ itemHrid: '/items/tea' }] });
        // The live characterData object is not rewritten by taking a snapshot of it
        expect(dataManager.characterData.characterItems).toEqual([{ id: 'login', count: 1 }]);
    });

    test('carries skills, food, shrine levels and party changed since login', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const { default: webSocketHook } = await import('./websocket.js');
        webSocketHook.saveCombatSimSnapshot.mockClear();
        dataManager.currentCharacterId = 'char-snap';
        dataManager.currentCharacterName = 'Snap';
        dataManager.isCharacterSwitching = false;
        const loginSkills = [{ skillHrid: '/skills/attack', level: 90 }];
        dataManager.characterSkills = loginSkills;
        dataManager.characterData = {
            character: { id: 'char-snap' },
            characterSkills: loginSkills,
            actionTypeFoodSlotsMap: { '/action_types/combat': [{ itemHrid: '/items/apple' }] },
            characterGuildBuffMap: {},
            partyInfo: {
                partySlotMap: {
                    1: { characterID: 'char-snap', characterName: 'Snap' },
                    2: { characterID: 'char-left', characterName: 'Gone' },
                },
            },
        };

        webSocketHandlers.get('skills_updated')(
            buildSkillsUpdated({ endCharacterSkills: [buildSkillRow('/skills/attack', 91, 0)] })
        );
        webSocketHandlers.get('action_type_consumable_slots_updated')({
            actionTypeFoodSlotsMap: { '/action_types/combat': [{ itemHrid: '/items/star_fruit_yogurt' }] },
            actionTypeDrinkSlotsMap: { '/action_types/combat': [{ itemHrid: '/items/super_power_coffee' }] },
        });
        dataManager.characterGuildBuffMap = { '/guild_buffs/force_combat': { level: 5 } };
        dataManager.battlePartyRoster = {
            members: [{ characterID: 'char-snap', characterName: 'Snap' }],
            updatedAt: Date.now(),
        };

        expect(dataManager.saveSimulatorSnapshot()).toBe(true);

        const [snapshot] = webSocketHook.saveCombatSimSnapshot.mock.calls[0];
        expect(snapshot.characterSkills).toEqual([{ skillHrid: '/skills/attack', level: 91, experience: 0 }]);
        expect(snapshot.actionTypeFoodSlotsMap['/action_types/combat']).toEqual([
            { itemHrid: '/items/star_fruit_yogurt' },
        ]);
        expect(snapshot.actionTypeDrinkSlotsMap['/action_types/combat']).toEqual([
            { itemHrid: '/items/super_power_coffee' },
        ]);
        expect(snapshot.characterGuildBuffMap).toEqual({ '/guild_buffs/force_combat': { level: 5 } });
        expect(Object.values(snapshot.partyInfo.partySlotMap).map((member) => member.characterID)).toEqual([
            'char-snap',
        ]);
        // The login party map on the live object is left as the game sent it
        expect(Object.keys(dataManager.characterData.partyInfo.partySlotMap)).toHaveLength(2);
        dataManager.battlePartyRoster = null;
    });

    test('keeps the login party map when no fight has named the party since', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const { default: webSocketHook } = await import('./websocket.js');
        webSocketHook.saveCombatSimSnapshot.mockClear();
        dataManager.currentCharacterId = 'char-snap';
        dataManager.isCharacterSwitching = false;
        dataManager.battlePartyRoster = null;
        const partyInfo = { partySlotMap: { 1: { characterID: 'char-snap' }, 2: { characterID: 'char-mate' } } };
        dataManager.characterData = { character: { id: 'char-snap' }, partyInfo };

        dataManager.saveSimulatorSnapshot();

        const [snapshot] = webSocketHook.saveCombatSimSnapshot.mock.calls[0];
        expect(snapshot.partyInfo).toBe(partyInfo);
    });

    test('keeps each slot loadout id when a fight names the party', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const { default: webSocketHook } = await import('./websocket.js');
        webSocketHook.saveCombatSimSnapshot.mockClear();
        dataManager.currentCharacterId = 'char-snap';
        dataManager.isCharacterSwitching = false;
        dataManager.characterData = {
            character: { id: 'char-snap' },
            partyInfo: {
                partySlotMap: {
                    1: { characterID: 'char-mate', characterLoadoutID: 0 },
                    2: { characterID: 'char-snap', characterLoadoutID: 31 },
                },
            },
        };
        dataManager.battlePartyRoster = {
            members: [
                { characterID: 'char-snap', characterName: 'Snap' },
                { characterID: 'char-mate', characterName: 'Mate' },
            ],
            updatedAt: Date.now() + 1000,
        };

        dataManager.saveSimulatorSnapshot();

        const [snapshot] = webSocketHook.saveCombatSimSnapshot.mock.calls[0];
        expect(Object.values(snapshot.partyInfo.partySlotMap)).toEqual([
            { characterID: 'char-snap', characterName: 'Snap', characterLoadoutID: 31 },
            { characterID: 'char-mate', characterName: 'Mate' },
        ]);
        dataManager.battlePartyRoster = null;
    });

    test('carries the running combat action as the party zone and tier', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const { default: webSocketHook } = await import('./websocket.js');
        webSocketHook.saveCombatSimSnapshot.mockClear();
        dataManager.currentCharacterId = 'char-snap';
        dataManager.isCharacterSwitching = false;
        dataManager.battlePartyRoster = null;
        const partyInfo = {
            partySlotMap: { 1: { characterID: 'char-snap' } },
            party: { actionHrid: '/actions/combat/fly', difficultyTier: 0, id: 7 },
        };
        dataManager.characterData = { character: { id: 'char-snap' }, partyInfo };
        dataManager.characterActions = [
            { id: 1, actionHrid: '/actions/combat/zombie_outbreak', difficultyTier: 2, isDone: false, ordinal: 1 },
        ];

        dataManager.saveSimulatorSnapshot();

        const [snapshot] = webSocketHook.saveCombatSimSnapshot.mock.calls[0];
        expect(snapshot.partyInfo.party).toEqual({
            actionHrid: '/actions/combat/zombie_outbreak',
            difficultyTier: 2,
            id: 7,
        });
        expect(snapshot.partyInfo.partySlotMap).toBe(partyInfo.partySlotMap);
        // Login's party on the live object is left as the game sent it
        expect(dataManager.characterData.partyInfo.party.actionHrid).toBe('/actions/combat/fly');
        dataManager.characterActions = [];
    });

    test('leaves the login party zone alone when no combat action is running', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const { default: webSocketHook } = await import('./websocket.js');
        webSocketHook.saveCombatSimSnapshot.mockClear();
        dataManager.currentCharacterId = 'char-snap';
        dataManager.isCharacterSwitching = false;
        dataManager.battlePartyRoster = null;
        const partyInfo = { party: { actionHrid: '/actions/combat/fly', difficultyTier: 1 } };
        dataManager.characterData = { character: { id: 'char-snap' }, partyInfo };
        dataManager.characterActions = [
            { id: 2, actionHrid: '/actions/foraging/cow', difficultyTier: 0, isDone: false, ordinal: 1 },
        ];

        dataManager.saveSimulatorSnapshot();

        const [snapshot] = webSocketHook.saveCombatSimSnapshot.mock.calls[0];
        expect(snapshot.partyInfo).toBe(partyInfo);
        dataManager.characterActions = [];
    });

    test('writes nothing mid character switch', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const { default: webSocketHook } = await import('./websocket.js');
        webSocketHook.saveCombatSimSnapshot.mockClear();
        dataManager.characterData = { character: { id: 'char-snap' } };
        dataManager.currentCharacterId = 'char-snap';
        dataManager.isCharacterSwitching = true;

        expect(dataManager.saveSimulatorSnapshot()).toBe(false);
        expect(webSocketHook.saveCombatSimSnapshot).not.toHaveBeenCalled();
        dataManager.isCharacterSwitching = false;
    });
});

describe('actions_updated', () => {
    test('replaces existing actions once and drops finished ones', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterActions = [
            { id: 1, isDone: false },
            { id: 2, isDone: false },
            { id: 3, isDone: false },
        ];

        const handler = webSocketHandlers.get('actions_updated');
        handler({
            endCharacterActions: [
                { id: 2, isDone: true },
                { id: 4, isDone: false },
                { id: 1, isDone: false, updated: true },
            ],
        });

        // As the game's handler: a known id is replaced where it stands, a new
        // one is appended
        expect(dataManager.characterActions).toEqual([
            { id: 1, isDone: false, updated: true },
            { id: 3, isDone: false },
            { id: 4, isDone: false },
        ]);
    });

    test('a replacement whose ordinal did not move keeps its place among equals', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterActions = [
            { id: 1, ordinal: 5, isDone: false },
            { id: 2, ordinal: 5, isDone: false },
        ];

        webSocketHandlers.get('actions_updated')({
            endCharacterActions: [{ id: 1, ordinal: 5, isDone: false, currentCount: 3 }],
        });

        expect(dataManager.characterActions.map((action) => action.id)).toEqual([1, 2]);
    });

    test('a repeated id in one message keeps the last copy', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterActions = [];

        const handler = webSocketHandlers.get('actions_updated');
        handler({
            endCharacterActions: [
                { id: 7, isDone: false, take: 'first' },
                { id: 8, isDone: false },
                { id: 7, isDone: false, take: 'second' },
            ],
        });

        // The second copy replaces the first where it was appended
        expect(dataManager.characterActions).toEqual([
            { id: 7, isDone: false, take: 'second' },
            { id: 8, isDone: false },
        ]);
    });
});

describe('the action queue is kept in execution order', () => {
    // The server's arrays are not in ordinal order, and every reader that took
    // the front of the array for the running action read a queued one instead
    // (a craft reordered into slot two during a labyrinth run toasted "stopped").
    const ids = (dataManager) => dataManager.getCurrentActions().map((action) => action.id);

    test('login with out-of-order ordinals comes out sorted, missing ordinal first, ties stable', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterActions = [];
        const characterActions = [
            { id: 1, ordinal: 5, isDone: false },
            { id: 2, ordinal: 1, isDone: false },
            { id: 3, isDone: false },
            { id: 4, ordinal: 1, isDone: false },
        ];

        await webSocketHandlers.get('init_character_data')(initPayload({ characterActions }));

        expect(ids(dataManager)).toEqual([3, 2, 4, 1]);
        // The login snapshot itself is left as the server sent it
        expect(characterActions.map((action) => action.id)).toEqual([1, 2, 3, 4]);
    });

    test('a reorder, whose moved action arrives last, is sorted back into place', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterActions = [
            { id: 1, ordinal: 1, isDone: false },
            { id: 2, ordinal: 2, isDone: false },
            { id: 3, ordinal: 3, isDone: false },
        ];

        // The cape craft moved up to the second slot, behind the running labyrinth
        webSocketHandlers.get('actions_updated')({
            endCharacterActions: [{ id: 3, ordinal: 1.5, isDone: false }],
        });

        expect(ids(dataManager)).toEqual([1, 3, 2]);
    });

    test('a repeat requeued with a higher ordinal by action_completed moves to the back', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterActions = [
            { id: 1, ordinal: 1, isDone: false, currentCount: 0 },
            { id: 2, ordinal: 2, isDone: false, currentCount: 0 },
        ];

        webSocketHandlers.get('action_completed')({
            endCharacterAction: { id: 1, ordinal: 3, isDone: false, currentCount: 0 },
        });

        expect(ids(dataManager)).toEqual([2, 1]);
    });

    describe('the live party-fight drag reorder (MillenniumTest, test server)', () => {
        const PIRATE_COVE = { id: 23384280, actionHrid: '/actions/combat/pirate_cove', ordinal: 0, partyID: 5530 };
        const APPLE_GUMMY = { id: 23502584, actionHrid: '/actions/cooking/apple_gummy', ordinal: 221, partyID: 0 };
        const RING = { id: 3, actionHrid: '/actions/crafting/philosophers_ring', ordinal: 219, partyID: 0 };
        const SPEAR = { id: 4, actionHrid: '/actions/crafting/furious_spear_refined', ordinal: 220, partyID: 0 };
        const live = (action) => ({ ...action, isDone: false });

        test('Apple Gummy dragged to the first queued slot lands behind the fight, as the game lists it', async () => {
            const { default: dataManager } = await import('./data-manager.js');
            dataManager.characterActions = [PIRATE_COVE, RING, SPEAR, APPLE_GUMMY].map(live);

            // The move: strictly lower than the running fight's ordinal
            webSocketHandlers.get('actions_updated')({
                endCharacterActions: [{ ...live(APPLE_GUMMY), ordinal: -4294967077 }],
            });

            expect(ids(dataManager)).toEqual([PIRATE_COVE.id, APPLE_GUMMY.id, RING.id, SPEAR.id]);
            expect(runningAction(dataManager.getCurrentActions()).actionHrid).toBe('/actions/combat/pirate_cove');
        });

        test('the fight ending hands over to Apple Gummy', async () => {
            const { default: dataManager } = await import('./data-manager.js');
            dataManager.characterActions = [
                live(PIRATE_COVE),
                { ...live(APPLE_GUMMY), ordinal: -4294967077 },
                live(RING),
                live(SPEAR),
            ];

            webSocketHandlers.get('actions_updated')({
                endCharacterActions: [{ ...live(PIRATE_COVE), isDone: true }],
            });

            expect(runningAction(dataManager.getCurrentActions()).actionHrid).toBe('/actions/cooking/apple_gummy');
        });

        test('a login snapshot in ordinal order comes out with the party fight first', async () => {
            const { default: dataManager } = await import('./data-manager.js');
            dataManager.characterActions = [];
            const characterActions = [
                { ...live(APPLE_GUMMY), ordinal: -4294967077 },
                live(PIRATE_COVE),
                live(RING),
                live(SPEAR),
            ];

            await webSocketHandlers.get('init_character_data')(initPayload({ characterActions }));

            expect(ids(dataManager)).toEqual([PIRATE_COVE.id, APPLE_GUMMY.id, RING.id, SPEAR.id]);
        });
    });
});

describe('action unit boundary (upstream 9210b4ab)', () => {
    /** An action queue entry, front-most by default */
    const queued = (overrides = {}) => ({
        id: 1,
        ordinal: 0,
        isDone: false,
        actionHrid: '/actions/combat/holy_hammer',
        currentCount: 5,
        ...overrides,
    });

    // Every test here drives the clock; leaving fake timers armed would leak into the rest
    // of the file, which does not expect them.
    afterEach(() => {
        vi.useRealTimers();
    });

    test('an action_completed continuation dates the new unit from that instant', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterActions = [queued()];
        dataManager.actionUnitBoundary = null;

        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-27T12:00:00Z'));

        // First sighting only establishes the pair — nothing is claimed as elapsed yet
        webSocketHandlers.get('action_completed')({ endCharacterAction: queued() });
        expect(dataManager.getElapsedSecondsInCurrentUnit(1, 5, 135)).toBe(0);

        // The continuation for the next unit is the boundary we can actually date
        vi.setSystemTime(new Date('2026-08-27T12:02:15Z'));
        webSocketHandlers.get('action_completed')({ endCharacterAction: queued({ currentCount: 6 }) });

        vi.setSystemTime(new Date('2026-08-27T12:03:15Z'));
        expect(dataManager.getElapsedSecondsInCurrentUnit(1, 6, 135)).toBe(60);
    });

    test('the boundary is not reset while the same unit is still running', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterActions = [queued()];
        dataManager.actionUnitBoundary = null;

        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-27T12:00:00Z'));
        webSocketHandlers.get('actions_updated')({ endCharacterActions: [queued()] });

        // Same (id, currentCount) arriving again is the same in-progress unit; re-anchoring it
        // here is exactly the bug — the ETA would walk later on every message
        vi.setSystemTime(new Date('2026-08-27T12:00:40Z'));
        webSocketHandlers.get('actions_updated')({ endCharacterActions: [queued()] });

        expect(dataManager.getElapsedSecondsInCurrentUnit(1, 5, 135)).toBe(40);
    });

    test('a new action taking the front slot starts its own unit', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterActions = [queued()];
        dataManager.actionUnitBoundary = null;

        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-27T12:00:00Z'));
        webSocketHandlers.get('actions_updated')({ endCharacterActions: [queued()] });

        vi.setSystemTime(new Date('2026-08-27T12:05:00Z'));
        dataManager.characterActions = [];
        webSocketHandlers.get('actions_updated')({
            endCharacterActions: [queued({ id: 2, currentCount: 0 })],
        });

        vi.setSystemTime(new Date('2026-08-27T12:05:10Z'));
        expect(dataManager.getElapsedSecondsInCurrentUnit(2, 0, 135)).toBe(10);
        // The old action's boundary is gone, not merely shadowed
        expect(dataManager.getElapsedSecondsInCurrentUnit(1, 5, 135)).toBe(0);
    });

    test('fails closed for a different action id or a count that moved on', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.actionUnitBoundary = { actionId: 1, currentCount: 5, unitStartTime: Date.now() - 60_000 };

        expect(dataManager.getElapsedSecondsInCurrentUnit(2, 5, 135)).toBe(0);
        expect(dataManager.getElapsedSecondsInCurrentUnit(1, 6, 135)).toBe(0);
        expect(dataManager.getElapsedSecondsInCurrentUnit(1, 5, 135)).toBeCloseTo(60, 0);
    });

    test('fails closed with no boundary at all, and clamps to one unit', async () => {
        const { default: dataManager } = await import('./data-manager.js');

        dataManager.actionUnitBoundary = null;
        expect(dataManager.getElapsedSecondsInCurrentUnit(1, 5, 135)).toBe(0);

        // A boundary older than the unit it describes still cannot claim more than one unit
        dataManager.actionUnitBoundary = { actionId: 1, currentCount: 5, unitStartTime: Date.now() - 10 * 60_000 };
        expect(dataManager.getElapsedSecondsInCurrentUnit(1, 5, 135)).toBe(135);

        // An unusable unit duration is never a licence to subtract anything
        expect(dataManager.getElapsedSecondsInCurrentUnit(1, 5, Infinity)).toBe(0);
        expect(dataManager.getElapsedSecondsInCurrentUnit(1, 5, 0)).toBe(0);
    });

    test('a matching boundary survives a reload, a stale one does not', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        dataManager.characterActions = [];
        dataManager.actionUnitBoundary = null;

        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-27T12:00:00Z'));

        await webSocketHandlers.get('init_character_data')(initPayload({ characterActions: [queued()] }));
        expect(storageMock.set).toHaveBeenCalledWith('char-1', expect.anything(), 'actionProgress');

        // Reload: same character, same action still on its fifth count
        vi.setSystemTime(new Date('2026-08-27T12:01:00Z'));
        resetCharacter(dataManager);
        dataManager.actionUnitBoundary = null;
        dataManager.characterActions = [];
        await webSocketHandlers.get('init_character_data')(initPayload({ characterActions: [queued()] }));

        expect(dataManager.getElapsedSecondsInCurrentUnit(1, 5, 135)).toBe(60);

        // A count that moved on while the page was closed is not something we can date
        vi.setSystemTime(new Date('2026-08-27T12:02:00Z'));
        resetCharacter(dataManager);
        dataManager.actionUnitBoundary = null;
        dataManager.characterActions = [];
        await webSocketHandlers.get('init_character_data')(
            initPayload({ characterActions: [queued({ currentCount: 9 })] })
        );

        expect(dataManager.getElapsedSecondsInCurrentUnit(1, 9, 135)).toBe(0);
    });
});

describe('guild shrine capture', () => {
    test('an unchanged map is not treated as a change', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);

        const levels = { '/guild_buildings/shrine': 4 };
        const first = dataManager.captureGuildShrineData({ guildBuildingLevelMap: { ...levels } });
        expect(first).toBe(true);

        const listener = vi.fn();
        dataManager.on('guild_shrine_levels_updated', listener);

        // Same values arriving again on a later message
        const second = dataManager.captureGuildShrineData({ guildBuildingLevelMap: { ...levels } });
        expect(second).toBe(false);

        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(listener).not.toHaveBeenCalled();

        // A real change still gets through
        const third = dataManager.captureGuildShrineData({
            guildBuildingLevelMap: { '/guild_buildings/shrine': 5 },
        });
        expect(third).toBe(true);

        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(listener).toHaveBeenCalledTimes(1);
        dataManager.off('guild_shrine_levels_updated', listener);
    });
});

describe('overlapping character switches', () => {
    test('the switching flag is up before the pre-switch flush suspends the handler', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        await webSocketHandlers.get('init_character_data')(initPayload());

        let releaseFlush;
        storageMock.flushAll = vi.fn(
            () =>
                new Promise((resolve) => {
                    releaseFlush = resolve;
                })
        );

        const pending = webSocketHandlers.get('init_character_data')(
            initPayload({ character: { id: 'char-2', name: 'Two' } })
        );
        await Promise.resolve();

        // Anything arriving while the flush is in flight must see a switch under way,
        // because the arrays it would write into still belong to the departing character
        expect(dataManager.isCharacterSwitching).toBe(true);
        expect(dataManager.getCurrentCharacterId()).toBe('char-1');

        releaseFlush();
        await pending;

        expect(dataManager.isCharacterSwitching).toBe(false);
        expect(dataManager.getCurrentCharacterId()).toBe('char-2');
    });

    test('an item_marks_updated arriving mid-switch is applied to the arriving character, not lost', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        await webSocketHandlers.get('init_character_data')(initPayload());

        let releaseFlush;
        storageMock.flushAll = vi.fn(
            () =>
                new Promise((resolve) => {
                    releaseFlush = resolve;
                })
        );

        // _bindActiveSocket already points ownership at the arriving character
        // synchronously, before this init's own handling — the flush below — ever
        // replaces characterData with char-2's own snapshot
        const pending = webSocketHandlers.get('init_character_data')(
            initPayload({
                character: { id: 'char-2', name: 'Two' },
                characterItemMarks: [
                    { itemHrid: '/items/cheese', kind: 'lock', minEnhancementLevel: 0, maxEnhancementLevel: 1000 },
                ],
            })
        );
        await Promise.resolve();
        expect(dataManager.isCharacterSwitching).toBe(true);

        // A mark update for char-2 lands in the gap — characterData still belongs to
        // (or has just been cleared of) char-1 at this point
        webSocketHandlers.get('item_marks_updated')({
            characterItemMarks: [
                { itemHrid: '/items/wine', kind: 'lock', minEnhancementLevel: 0, maxEnhancementLevel: 1000 },
            ],
        });

        releaseFlush();
        await pending;

        // The stashed update — the newer of the two — wins over the list the init
        // payload carried, rather than being silently overwritten by it
        expect(dataManager.isItemLocked('/items/wine')).toBe(true);
        expect(dataManager.isItemLocked('/items/cheese')).toBe(false);
    });

    test("an item_marks_updated for the second leg of an A→B→C switch is not eaten by B's own handler", async () => {
        // B's own _handleInitCharacterData is still suspended (its flush has not
        // resolved) when C's init_character_data arrives; `_bindActiveSocket` moves
        // `activeSocket` to socketC synchronously, so a mark update from C is
        // accepted and stashed while B is still the next handler in `_switchChain`
        // to look at the stash. Keyed by socket, B must recognise the stash is not
        // its own and leave it for C's own handler, which runs right after it.
        const { default: dataManager } = await import('./data-manager.js');
        const socketB = { id: 'socket-b' };
        const socketC = { id: 'socket-c' };
        await webSocketHandlers.get('init_character_data')(initPayload());

        let releaseFlush;
        let flushCalls = 0;
        storageMock.flushAll = vi.fn(() => {
            flushCalls += 1;
            // Only B's own switch suspends; C's runs straight through once queued
            // behind B in `_switchChain`.
            if (flushCalls === 1) {
                return new Promise((resolve) => {
                    releaseFlush = resolve;
                });
            }
            return Promise.resolve();
        });

        const pendingB = webSocketHandlers.get('init_character_data')(
            initPayload({ character: { id: 'char-2', name: 'Two' } }),
            { socket: socketB }
        );
        await Promise.resolve();
        expect(dataManager.isCharacterSwitching).toBe(true);

        // C arrives while B is still suspended — activeSocket moves to socketC now,
        // synchronously, even though B's own handling has not finished
        const pendingC = webSocketHandlers.get('init_character_data')(
            initPayload({ character: { id: 'char-3', name: 'Three' } }),
            { socket: socketC }
        );
        expect(dataManager.activeSocket).toBe(socketC);

        // A mark update from C's own socket lands in the gap
        webSocketHandlers.get('item_marks_updated')(
            {
                characterItemMarks: [
                    {
                        itemHrid: '/items/wine',
                        characterID: 'char-3',
                        kind: 'lock',
                        minEnhancementLevel: 0,
                        maxEnhancementLevel: 1000,
                    },
                ],
            },
            { socket: socketC }
        );

        // B's flush releases; B's own handler must not consume C's stash
        releaseFlush();
        await pendingB;
        await pendingC;

        // C, the character the mark update actually belongs to, has it — not lost
        // to B eating the stash on its way through
        expect(dataManager.getCurrentCharacterId()).toBe('char-3');
        expect(dataManager.isItemLocked('/items/wine')).toBe(true);
    });

    test('a malformed entry in a mid-switch mark update does not abort the character switch', async () => {
        // The stash is applied inside the switch; a null entry used to throw there and fail the
        // whole init, where before the list was merely stored
        const { default: dataManager } = await import('./data-manager.js');
        const socketB = { id: 'socket-b' };
        await webSocketHandlers.get('init_character_data')(initPayload());

        let releaseFlush;
        storageMock.flushAll = vi.fn(
            () =>
                new Promise((resolve) => {
                    releaseFlush = resolve;
                })
        );
        const pendingB = webSocketHandlers.get('init_character_data')(
            initPayload({ character: { id: 'char-2', name: 'Two' } }),
            { socket: socketB }
        );
        await Promise.resolve();
        webSocketHandlers.get('item_marks_updated')({ characterItemMarks: [null] }, { socket: socketB });
        const initialized = vi.fn();
        dataManager.on('character_initialized', initialized);

        releaseFlush();
        await pendingB;
        // character_initialized is delivered deferred, not inline
        await new Promise((resolve) => setTimeout(resolve, 20));
        dataManager.off('character_initialized', initialized);

        expect(initialized).toHaveBeenCalled();

        expect(dataManager.getCurrentCharacterId()).toBe('char-2');
        expect(dataManager.isCharacterSwitching).toBe(false);
        expect(dataManager.isItemLocked('/items/wine')).toBe(false);
    });

    test('a second init waits for the first to finish rather than interleaving with it', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { default: dataManager } = await import('./data-manager.js');
        const order = [];
        const onSwitching = (event) => order.push(`${event.oldId}->${event.newId}`);

        try {
            vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
            await webSocketHandlers.get('init_character_data')(initPayload());
            dataManager.lastCharacterSwitchTime = 0; // the singleton carries earlier tests' clock

            dataManager.on('character_switching', onSwitching);
            // Suspends the handler part way through the teardown, which is where a
            // second init used to run straight into the departing character's state
            storageMock.flushAll = vi.fn(async () => {
                await Promise.resolve();
                await Promise.resolve();
            });

            const first = webSocketHandlers.get('init_character_data')(
                initPayload({ character: { id: 'char-2', name: 'Two' } })
            );
            vi.setSystemTime(new Date('2026-01-01T00:00:02Z'));
            const second = webSocketHandlers.get('init_character_data')(
                initPayload({ character: { id: 'char-3', name: 'Three' } })
            );
            await Promise.all([first, second]);

            // char-3 departs char-2, not char-1: the first switch had finished before
            // the second started, so neither saw the other's half-torn-down state
            expect(order).toEqual(['char-1->char-2', 'char-2->char-3']);
            expect(dataManager.getCurrentCharacterId()).toBe('char-3');
        } finally {
            dataManager.off('character_switching', onSwitching);
            vi.useRealTimers();
        }
    });
});

describe('rapid character switches', () => {
    /**
     * Record the switch lifecycle a run produces, and put it back afterwards.
     * @param {Object} dataManager - The singleton
     * @param {Function} run - The switches to perform
     * @returns {Promise<{switching: string[], switched: string[]}>} What was emitted
     */
    async function recordLifecycle(dataManager, run) {
        const switching = [];
        const switched = [];
        const onSwitching = (event) => switching.push(`${event.oldId}->${event.newId}`);
        const onSwitched = (event) => switched.push(event.newId);
        dataManager.on('character_switching', onSwitching);
        dataManager.on('character_switched', onSwitched);
        try {
            await run();
            // character_switched is deferred through a setTimeout
            await new Promise((resolve) => setTimeout(resolve, 0));
        } finally {
            dataManager.off('character_switching', onSwitching);
            dataManager.off('character_switched', onSwitched);
        }
        return { switching, switched };
    }

    test('a rapid switch still runs the whole lifecycle, so the new character gets its own settings', async () => {
        // The guard used to skip both events under a 1s window, which meant
        // config never reloaded and char-2 ran on char-1's per-character
        // settings until some later, slower switch happened along.
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        const init = webSocketHandlers.get('init_character_data');

        const { switching, switched } = await recordLifecycle(dataManager, async () => {
            await init(initPayload());
            // Make the next switch land inside the rapid window for certain
            dataManager.lastCharacterSwitchTime = Date.now();
            await init(initPayload({ character: { id: 'char-2', name: 'Two' } }));
        });

        expect(switching).toEqual(['char-1->char-2']);
        expect(switched).toEqual(['char-2']);
        expect(dataManager.getCurrentCharacterId()).toBe('char-2');
        // The departing character's pending writes were drained, not left for
        // after currentCharacterId moved on
        expect(storageMock.flushAll).toHaveBeenCalled();
    });

    test('a rapid A→B→A bounce ends pointing at A, with a lifecycle for each leg', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        const init = webSocketHandlers.get('init_character_data');

        const { switching, switched } = await recordLifecycle(dataManager, async () => {
            await init(initPayload());
            dataManager.lastCharacterSwitchTime = Date.now();
            await init(initPayload({ character: { id: 'char-2', name: 'Two' } }));
            await init(initPayload());
        });

        // Each leg reports the character it actually departed, so a listener
        // persisting "the current character" on switching never misfiles B's
        // state under A or the other way round
        expect(switching).toEqual(['char-1->char-2', 'char-2->char-1']);
        expect(switched).toEqual(['char-2', 'char-1']);
        expect(dataManager.getCurrentCharacterId()).toBe('char-1');
        expect(dataManager.getCurrentCharacterName()).toBe('Tester');
    });

    test('the slow-switch path is unchanged: flush, then switching, then the data update', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { default: dataManager } = await import('./data-manager.js');
        const order = [];
        const onSwitching = () => order.push('switching');
        const init = webSocketHandlers.get('init_character_data');

        try {
            vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
            await init(initPayload());
            dataManager.lastCharacterSwitchTime = 0; // the singleton carries earlier tests' clock

            storageMock.flushAll = vi.fn(async () => {
                order.push('flush');
            });
            dataManager.on('character_switching', onSwitching);

            vi.setSystemTime(new Date('2026-01-01T00:00:10Z'));
            await init(initPayload({ character: { id: 'char-2', name: 'Two' } }));

            expect(order).toEqual(['flush', 'switching']);
            expect(dataManager.getCurrentCharacterId()).toBe('char-2');
            expect(dataManager.getIsCharacterSwitching()).toBe(false);
        } finally {
            dataManager.off('character_switching', onSwitching);
            vi.useRealTimers();
        }
    });
});

/**
 * The old character's socket, still delivering after the switch.
 *
 * Switching character does not swap one connection for another cleanly: the
 * departing character's socket is open, and still sending, while the arriving
 * character's socket delivers its opening state. Nothing in an `items_updated` or
 * a `skills_updated` says whose it is, so before ownership was tracked those late
 * messages were applied to the arriving character as though they were theirs — a
 * misattribution that is not visible on screen and does not go away until the
 * next full init.
 */
describe('socket ownership across a character switch', () => {
    /** Two connections that are distinguishable and nothing else. */
    const socketA = { url: 'wss://api.milkywayidle.com/ws', id: 'A' };
    const socketB = { url: 'wss://api.milkywayidle.com/ws', id: 'B' };

    /**
     * Log in as one character on one socket.
     * @param {Object} character - `{id, name}`
     * @param {Object} socket - The socket the init arrived on
     * @returns {Promise<void>}
     */
    async function loginOn(character, socket) {
        await webSocketHandlers.get('init_character_data')(initPayload({ character }), { socket });
    }

    test('a late update from the old socket is rejected by every character-scoped handler', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        dataManager.lastCharacterSwitchTime = 0;

        await loginOn({ id: 'char-1', name: 'One' }, socketA);
        dataManager.lastCharacterSwitchTime = 0;
        await loginOn({ id: 'char-2', name: 'Two' }, socketB);

        const stale = { socket: socketA };

        // Inventory: char-1's last gather, arriving after char-2 is live
        dataManager.characterItems = [];
        webSocketHandlers.get('items_updated')(buildItemsUpdated(), stale);
        expect(dataManager.characterItems).toEqual([]);

        // Skills: char-1's levels would otherwise overwrite char-2's wholesale
        dataManager.characterSkills = [{ skillHrid: '/skills/milking', level: 10 }];
        webSocketHandlers.get('skills_updated')(
            buildSkillsUpdated({ endCharacterSkills: [buildSkillRow('/skills/milking', 99, 0)] }),
            stale
        );
        expect(dataManager.characterSkills).toEqual([{ skillHrid: '/skills/milking', level: 10 }]);

        // The action queue, which drives every ETA on screen
        dataManager.characterActions = [];
        webSocketHandlers.get('actions_updated')(
            { endCharacterActions: [{ id: 'a-1', isDone: false, ordinal: 1 }] },
            stale
        );
        expect(dataManager.characterActions).toEqual([]);

        // Quests, character info and settings, none of which name a character
        dataManager.characterQuests = [];
        webSocketHandlers.get('quests_updated')(
            { endCharacterQuests: [{ id: 'q-1', status: '/quest_status/active' }] },
            stale
        );
        expect(dataManager.characterQuests).toEqual([]);

        dataManager.characterData = { characterInfo: { taskSlots: 1 }, characterSetting: { crate: 'none' } };
        webSocketHandlers.get('character_info_updated')({ characterInfo: { taskSlots: 8 } }, stale);
        webSocketHandlers.get('setting_updated')({ characterSetting: { crate: 'all' } }, stale);
        expect(dataManager.characterData.characterInfo).toEqual({ taskSlots: 1 });
        expect(dataManager.characterData.characterSetting).toEqual({ crate: 'none' });

        // And the combat baseline the sim exports
        dataManager.battleData = null;
        webSocketHandlers.get('new_battle')({ combatMonsterHrid: '/monsters/abyssal_imp' }, stale);
        expect(dataManager.battleData).toBeNull();
    });

    test('the new socket owns the character, and its own messages are applied', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        dataManager.lastCharacterSwitchTime = 0;

        await loginOn({ id: 'char-1', name: 'One' }, socketA);
        dataManager.lastCharacterSwitchTime = 0;
        await loginOn({ id: 'char-2', name: 'Two' }, socketB);

        dataManager.characterSkills = [{ skillHrid: '/skills/milking', level: 10 }];
        webSocketHandlers.get('skills_updated')(
            buildSkillsUpdated({ endCharacterSkills: [buildSkillRow('/skills/milking', 11, 0)] }),
            { socket: socketB }
        );

        expect(dataManager.characterSkills).toEqual([{ skillHrid: '/skills/milking', level: 11, experience: 0 }]);
    });

    test('a battle is timed on receipt, and a switch clears the time with the battle', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        dataManager.lastCharacterSwitchTime = 0;
        await loginOn({ id: 'char-1', name: 'One' }, socketA);

        const before = Date.now();
        webSocketHandlers.get('new_battle')(
            { combatStartTime: '2020-01-01T00:00:00Z', players: [] },
            { socket: socketA }
        );
        expect(dataManager.battleDataReceivedAt).toBeGreaterThanOrEqual(before);

        dataManager.lastCharacterSwitchTime = 0;
        await loginOn({ id: 'char-2', name: 'Two' }, socketB);
        expect(dataManager.battleData).toBeNull();
        expect(dataManager.battleDataReceivedAt).toBeNull();
    });

    test('a discarded quest leaves characterQuests like a claimed one, and a live one stays', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        dataManager.lastCharacterSwitchTime = 0;
        await loginOn({ id: 'char-1', name: 'One' }, socketA);

        // The exact message the test server sent when task 1469689 was discarded
        const live = buildQuest({ id: 2 });
        const discarded = buildQuest({ id: 1469689, actionHrid: '/actions/milking/crimson_cow' });
        dataManager.characterQuests = [discarded, live, buildQuest({ id: 3 })];
        const message = buildQuestDiscarded();
        message.endCharacterQuests = [
            { ...discarded, status: '/quest_status/discarded' },
            buildQuest({ id: 3, status: '/quest_status/claimed' }),
        ];
        webSocketHandlers.get('quests_updated')(message, { socket: socketA });

        expect(dataManager.characterQuests).toEqual([live]);
    });

    test('binding happens before the switch chain drains, not inside it', async () => {
        // The init handler queues its body behind _switchChain, which suspends on a
        // storage flush and on awaited character_switching listeners. Everything the
        // old socket delivers during that drain would still be accepted if ownership
        // were bound inside the handler — which is the window this closes.
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        dataManager.lastCharacterSwitchTime = 0;

        await loginOn({ id: 'char-1', name: 'One' }, socketA);
        dataManager.lastCharacterSwitchTime = 0;

        // Deliberately NOT awaited: the switch is still in flight
        const pending = webSocketHandlers.get('init_character_data')(
            initPayload({ character: { id: 'char-2', name: 'Two' } }),
            { socket: socketB }
        );

        expect(dataManager.activeSocket).toBe(socketB);

        dataManager.characterSkills = [{ skillHrid: '/skills/milking', level: 10 }];
        webSocketHandlers.get('skills_updated')(
            buildSkillsUpdated({ endCharacterSkills: [buildSkillRow('/skills/milking', 99, 0)] }),
            { socket: socketA }
        );
        expect(dataManager.characterSkills).toEqual([{ skillHrid: '/skills/milking', level: 10 }]);

        await pending;
    });

    test('a switch with no socket context unbinds rather than keeping the old owner', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        dataManager.lastCharacterSwitchTime = 0;

        await loginOn({ id: 'char-1', name: 'One' }, socketA);
        expect(dataManager.activeSocket).toBe(socketA);

        dataManager.lastCharacterSwitchTime = 0;
        await webSocketHandlers.get('init_character_data')(initPayload({ character: { id: 'char-2', name: 'Two' } }));

        // Keeping socketA bound would mean accepting exactly the messages this is
        // here to reject. Unknown ownership is permissive, but it is not wrong.
        expect(dataManager.activeSocket).toBeNull();
    });

    test('with no socket ever bound, handlers called without a context are accepted', async () => {
        // The check is permissive until ownership is actually known: an install that
        // never sees a socket behaves exactly as it did before, which is what keeps
        // every existing test — all of which drive these handlers with the payload
        // alone — passing unchanged
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        dataManager.lastCharacterSwitchTime = 0;

        await webSocketHandlers.get('init_character_data')(initPayload({ character: { id: 'char-1', name: 'One' } }));
        expect(dataManager.activeSocket).toBeNull();

        dataManager.characterSkills = [{ skillHrid: '/skills/milking', level: 10 }];
        webSocketHandlers.get('skills_updated')(
            buildSkillsUpdated({ endCharacterSkills: [buildSkillRow('/skills/milking', 11, 0)] })
        );

        expect(dataManager.characterSkills).toEqual([{ skillHrid: '/skills/milking', level: 11, experience: 0 }]);
    });

    test('global data is exempt: order books and community buffs come from any socket', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        dataManager.lastCharacterSwitchTime = 0;

        await loginOn({ id: 'char-1', name: 'One' }, socketB);

        const listener = vi.fn();
        dataManager.on('market_item_order_books_updated', listener);
        const payload = { marketItemOrderBooks: { itemHrid: '/items/gourmet_tea' } };
        webSocketHandlers.get('market_item_order_books_updated')(payload, { socket: socketA });
        await new Promise((resolve) => setTimeout(resolve, 0));
        dataManager.off('market_item_order_books_updated', listener);
        expect(listener).toHaveBeenCalledWith(payload);

        dataManager.characterData = { communityBuffs: [{ hrid: '/community_buff_types/experience', level: 3 }] };
        webSocketHandlers.get('community_buffs_updated')(
            { communityBuffs: [{ hrid: '/community_buff_types/experience', level: 4 }] },
            { socket: socketA }
        );
        expect(dataManager.getCommunityBuffLevel('/community_buff_types/experience')).toBe(4);
    });
});

describe('live buff state mirroring', () => {
    let dataManager;
    const socketA = { id: 'socket-a' };

    beforeEach(async () => {
        dataManager = (await import('./data-manager.js')).default;
        resetCharacter(dataManager);
        dataManager.activeSocket = socketA;
        dataManager.characterData = {
            houseActionTypeBuffsMap: {
                '/action_types/enhancing': [{ typeHrid: '/buff_types/action_speed', flatBoost: 0.01 }],
            },
            achievementActionTypeBuffsMap: { '/action_types/enhancing': [] },
            equipmentActionTypeBuffsMap: { '/action_types/enhancing': [] },
            guildActionTypeBuffsMap: { '/action_types/enhancing': [] },
            mooPassActionTypeBuffsMap: {},
            communityActionTypeBuffsMap: {},
            consumableActionTypeBuffsMap: {},
        };
    });

    // Every derived buff map used to be written once at init and never again, so a house
    // upgrade / achievement / re-equip / guild purchase left every consumer of
    // characterData.*ActionTypeBuffsMap reading login-time buffs for the whole session.
    const cases = [
        ['house_rooms_updated', 'houseActionTypeBuffsMap'],
        ['achievement_buffs_updated', 'achievementActionTypeBuffsMap'],
        ['equipment_buffs_updated', 'equipmentActionTypeBuffsMap'],
        ['guild_buffs_updated', 'guildActionTypeBuffsMap'],
        ['moo_pass_buffs_updated', 'mooPassActionTypeBuffsMap'],
        ['consumable_buffs_updated', 'consumableActionTypeBuffsMap'],
    ];

    test.each(cases)('%s replaces %s on characterData', (messageType, mapField) => {
        const fresh = { '/action_types/enhancing': [{ typeHrid: '/buff_types/action_speed', flatBoost: 0.42 }] };
        const handler = webSocketHandlers.get(messageType);
        expect(handler).toBeTypeOf('function');
        handler({ [mapField]: fresh }, { socket: socketA });
        expect(dataManager.characterData[mapField]).toEqual(fresh);
    });

    test('an emptied map is stored rather than ignored as falsy', () => {
        webSocketHandlers.get('equipment_buffs_updated')({ equipmentActionTypeBuffsMap: {} }, { socket: socketA });
        expect(dataManager.characterData.equipmentActionTypeBuffsMap).toEqual({});
    });

    test('community_buffs_updated mirrors its action-type map too', () => {
        const fresh = { '/action_types/enhancing': [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }] };
        webSocketHandlers.get('community_buffs_updated')({ communityActionTypeBuffsMap: fresh }, { socket: socketA });
        expect(dataManager.characterData.communityActionTypeBuffsMap).toEqual(fresh);
    });

    /**
     * `house_rooms_updated` names the rooms that changed, not the whole house, which is
     * why `updateHouseRoomMap` merges. Assigning the payload over
     * `characterData.characterHouseRoomMap` afterwards dropped every room the message did
     * not mention — and the simulators' player DTO reads that map.
     */
    test('a house upgrade keeps the rooms its message did not mention', () => {
        dataManager.characterData.characterHouseRoomMap = {
            '/house_rooms/dairy_barn': { houseRoomHrid: '/house_rooms/dairy_barn', level: 5 },
            '/house_rooms/garden': { houseRoomHrid: '/house_rooms/garden', level: 3 },
        };

        webSocketHandlers.get('house_rooms_updated')(
            {
                characterHouseRoomMap: {
                    '/house_rooms/garden': { houseRoomHrid: '/house_rooms/garden', level: 4 },
                },
            },
            { socket: socketA }
        );

        expect(dataManager.characterData.characterHouseRoomMap['/house_rooms/garden'].level).toBe(4);
        expect(dataManager.characterData.characterHouseRoomMap['/house_rooms/dairy_barn']).toEqual({
            houseRoomHrid: '/house_rooms/dairy_barn',
            level: 5,
        });
        // The map the efficiency and profit figures read keeps it too
        expect(dataManager.getHouseRoomLevel('/house_rooms/garden')).toBe(4);
        expect(dataManager.getHouseRoomLevel('/house_rooms/dairy_barn')).toBe(5);
    });

    test('a message from a foreign socket is ignored', () => {
        const before = dataManager.characterData.guildActionTypeBuffsMap;
        webSocketHandlers.get('guild_buffs_updated')(
            { guildActionTypeBuffsMap: { '/action_types/enhancing': [{ flatBoost: 9 }] } },
            { socket: { id: 'other' } }
        );
        expect(dataManager.characterData.guildActionTypeBuffsMap).toBe(before);
    });
});

/**
 * `taskDamage` pays only against the monster your combat task names, and the
 * combat sim runs headless in a worker — so the monsters have to be read here
 * and marshalled in as data. A combat task names a monster where a skilling
 * task names an action, which is why this is a sibling of
 * `getActiveTaskActionHrids` rather than the same list.
 */
describe('the monsters the active combat tasks name', () => {
    let taskManager;

    beforeEach(async () => {
        taskManager = (await import('./data-manager.js')).default;
        taskManager.characterQuests = [];
    });

    test('are the in-progress random tasks that carry a monster', () => {
        taskManager.characterQuests = [
            {
                category: '/quest_category/random_task',
                status: '/quest_status/in_progress',
                monsterHrid: '/monsters/jungle_sprite',
            },
            {
                category: '/quest_category/random_task',
                status: '/quest_status/in_progress',
                monsterHrid: '/monsters/myconid',
            },
            // A skilling task names an action, not a monster
            {
                category: '/quest_category/random_task',
                status: '/quest_status/in_progress',
                actionHrid: '/actions/milking/cow',
            },
        ];

        expect(taskManager.getActiveTaskMonsterHrids()).toEqual(['/monsters/jungle_sprite', '/monsters/myconid']);
    });

    test('leave out tasks that are claimed, and quests that are not tasks', () => {
        taskManager.characterQuests = [
            {
                category: '/quest_category/random_task',
                status: '/quest_status/claimed',
                monsterHrid: '/monsters/jungle_sprite',
            },
            {
                category: '/quest_category/community',
                status: '/quest_status/in_progress',
                monsterHrid: '/monsters/myconid',
            },
        ];

        expect(taskManager.getActiveTaskMonsterHrids()).toEqual([]);
    });

    test('carry how many kills each one still wants, not its goal', () => {
        // The simulator's bonus stops when the task does, so what it needs is
        // what is left — and two tasks naming one monster add up.
        taskManager.characterQuests = [
            {
                category: '/quest_category/random_task',
                status: '/quest_status/in_progress',
                monsterHrid: '/monsters/jungle_sprite',
                goalCount: 200,
                currentCount: 75,
            },
            {
                category: '/quest_category/random_task',
                status: '/quest_status/in_progress',
                monsterHrid: '/monsters/jungle_sprite',
                goalCount: 50,
                currentCount: 0,
            },
            // Already met but not yet claimed: nothing left to pay for
            {
                category: '/quest_category/random_task',
                status: '/quest_status/in_progress',
                monsterHrid: '/monsters/myconid',
                goalCount: 30,
                currentCount: 44,
            },
        ];

        expect(taskManager.getActiveTaskMonsterRemaining()).toEqual({
            '/monsters/jungle_sprite': 175,
            '/monsters/myconid': 0,
        });
    });

    test('are empty before the quest list has arrived', () => {
        taskManager.characterQuests = null;
        expect(taskManager.getActiveTaskMonsterRemaining()).toEqual({});
        expect(taskManager.getActiveTaskMonsterHrids()).toEqual([]);
    });
});

/**
 * The party roster, and why it cannot come from the login payload alone.
 *
 * `characterData.partyInfo` is whatever `init_character_data` carried and is
 * never sent again, so a party joined or left after the page loaded is invisible
 * to it — which is how the Combat Sim kept offering last session's members until
 * a reload. `new_battle` names every player in the fight with their character
 * id, which is the same pair the slot map carries, so it can stand in for it.
 */
describe('the party roster', () => {
    /** The singleton, put back to a character in a two-person login party. */
    async function loggedIn(partySlotMap = null) {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        dataManager.battlePartyRoster = null;
        dataManager.partyInfoReceivedAt = null;
        dataManager.currentCharacterId = 'me';
        dataManager.currentCharacterName = 'Milkman';
        dataManager.characterData = { character: { id: 'me', name: 'Milkman' } };
        if (partySlotMap) dataManager.characterData.partyInfo = { partySlotMap };
        return dataManager;
    }

    const battle = (...ids) => ({
        players: ids.map((id) => ({ character: { id, name: id.toUpperCase() } })),
    });

    test('falls back to the login slot map before any fight', async () => {
        const dataManager = await loggedIn({
            1: { characterID: 'me', characterName: 'Milkman' },
            2: { characterID: 'old', characterName: 'Oldfriend' },
        });

        const { members, source } = dataManager.getPartyMembers();
        expect(members.map((member) => member.characterID)).toEqual(['me', 'old']);
        expect(source).toBe('login');
    });

    test('a fight with a new party replaces it without a reload', async () => {
        const dataManager = await loggedIn({
            1: { characterID: 'me', characterName: 'Milkman' },
            2: { characterID: 'old', characterName: 'Oldfriend' },
        });

        webSocketHandlers.get('new_battle')(battle('me', 'a', 'b', 'c', 'd'));

        const { members, source } = dataManager.getPartyMembers();
        expect(members.map((member) => member.characterID)).toEqual(['me', 'a', 'b', 'c', 'd']);
        expect(source).toBe('battle');
    });

    test('a solo fight says so, even though the login map still names a party', async () => {
        const dataManager = await loggedIn({
            1: { characterID: 'me', characterName: 'Milkman' },
            2: { characterID: 'old', characterName: 'Oldfriend' },
        });

        webSocketHandlers.get('new_battle')(battle('me'));

        expect(dataManager.getPartyMembers().members).toHaveLength(1);
    });

    test('a fight this character is not in is not this character’s party', async () => {
        const dataManager = await loggedIn();

        webSocketHandlers.get('new_battle')(battle('someone', 'else'));

        expect(dataManager.battlePartyRoster).toBeNull();
        expect(dataManager.getPartyMembers()).toMatchObject({ members: [], source: 'none' });
    });

    test('a roster that cannot be keyed whole is not taken in part', async () => {
        const dataManager = await loggedIn();

        webSocketHandlers.get('new_battle')({
            players: [{ character: { id: 'me', name: 'Milkman' } }, { character: { name: 'Nameless' } }],
        });

        expect(dataManager.battlePartyRoster).toBeNull();
    });

    test('the event fires on a membership change and not on every tick of one fight', async () => {
        const dataManager = await loggedIn();
        const listener = vi.fn();
        dataManager.on('party_roster_updated', listener);

        webSocketHandlers.get('new_battle')(battle('me', 'a'));
        webSocketHandlers.get('new_battle')(battle('me', 'a'));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(listener).toHaveBeenCalledTimes(1);

        webSocketHandlers.get('new_battle')(battle('me', 'a', 'b'));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(listener).toHaveBeenCalledTimes(2);

        dataManager.off('party_roster_updated', listener);
    });

    /**
     * A login payload re-sent to the same character (a reconnect, not a reload)
     * carries the party as it stands now, so a party changed while idle is seen
     * there before any fight says so. Mid-dungeon the same payload's slot map is
     * `{}`, which says nothing about who is in the party.
     */
    describe('a login payload re-sent after the last fight', () => {
        const slot = (characterID, characterName) => ({ characterID, characterName });

        async function foughtThenReconnected(partySlotMap) {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(Date.parse('2026-10-02T10:00:00.000Z'));
            const { default: dataManager } = await import('./data-manager.js');
            dataManager.battlePartyRoster = null;
            const me = { character: { id: 'me', name: 'Milkman' } };
            await webSocketHandlers.get('init_character_data')(
                initPayload({ ...me, partyInfo: { partySlotMap: { 1: slot('me', 'Milkman'), 2: slot('old', 'OLD') } } })
            );

            vi.setSystemTime(Date.parse('2026-10-02T10:05:00.000Z'));
            webSocketHandlers.get('new_battle')(battle('me', 'old'));

            vi.setSystemTime(Date.parse('2026-10-02T10:30:00.000Z'));
            await webSocketHandlers.get('init_character_data')(initPayload({ ...me, partyInfo: { partySlotMap } }));
            return dataManager;
        }

        test('naming a party changed while idle, replaces the last fight’s roster', async () => {
            const dataManager = await foughtThenReconnected({
                1: slot('me', 'Milkman'),
                2: slot('new', 'Newfriend'),
                3: slot('b', 'B'),
            });

            const { members, source, updatedAt } = dataManager.getPartyMembers();
            expect(members.map((member) => member.characterID)).toEqual(['me', 'new', 'b']);
            expect(source).toBe('login');
            expect(updatedAt).toBe(Date.parse('2026-10-02T10:30:00.000Z'));
        });

        test('naming only this character after the party was left, is solo', async () => {
            const dataManager = await foughtThenReconnected({ 1: slot('me', 'Milkman') });

            expect(dataManager.getPartyMembers().members.map((member) => member.characterID)).toEqual(['me']);
        });

        test('emptied mid-dungeon, leaves the fight’s roster standing', async () => {
            const dataManager = await foughtThenReconnected({});

            const { members, source } = dataManager.getPartyMembers();
            expect(members.map((member) => member.characterID)).toEqual(['me', 'old']);
            expect(source).toBe('battle');
        });

        test('is overtaken in turn by the next fight', async () => {
            const dataManager = await foughtThenReconnected({ 1: slot('me', 'Milkman'), 2: slot('new', 'Newfriend') });

            vi.setSystemTime(Date.parse('2026-10-02T10:31:00.000Z'));
            webSocketHandlers.get('new_battle')(battle('me', 'new', 'c'));

            const { members, source } = dataManager.getPartyMembers();
            expect(members.map((member) => member.characterID)).toEqual(['me', 'new', 'c']);
            expect(source).toBe('battle');
        });
    });
});

/**
 * The Collections log arrives as `collections_updated` when the Achievements →
 * Collections tab is opened: one row per collected item, an uncollected item
 * absent. It belongs to the character that fetched it.
 */
describe('collections_updated', () => {
    const payload = buildCollectionsUpdated();

    test('is stored, timestamped and re-emitted', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const listener = vi.fn();
        dataManager.on('collections_updated', listener);
        webSocketHandlers.get('collections_updated')(payload);
        // Wait for deferred emit (setTimeout in emit())
        await new Promise((resolve) => setTimeout(resolve, 0));
        dataManager.off('collections_updated', listener);

        expect(dataManager.getCharacterCollections()).toEqual(payload.collections);
        expect(dataManager.characterCollectionsAt).toBeGreaterThan(0);
        expect(listener).toHaveBeenCalledWith(payload);
    });

    test('a message without a collections list is ignored', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterCollections = null;
        webSocketHandlers.get('collections_updated')({ type: 'collections_updated' });
        expect(dataManager.getCharacterCollections()).toBeNull();
    });

    test("a character switch clears the previous character's collections", async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.lastCharacterSwitchTime = 0;
        await webSocketHandlers.get('init_character_data')(initPayload({ character: { id: 'char-A', name: 'Alpha' } }));
        webSocketHandlers.get('collections_updated')(payload);
        expect(dataManager.getCharacterCollections()).toHaveLength(1);

        await webSocketHandlers.get('init_character_data')(initPayload({ character: { id: 'char-B', name: 'Beta' } }));
        expect(dataManager.getCurrentCharacterId()).toBe('char-B');
        expect(dataManager.getCharacterCollections()).toBeNull();
        dataManager.lastCharacterSwitchTime = 0;
    });
});

/**
 * Trigger and achievement updates mirrored into characterData, where the sim exports
 * (combat-sim-export, combat-sim-adapter, milkonomy-export) and getCombinedData read them.
 */
describe('combat triggers and achievements stay live', () => {
    const socketA = { id: 'socket-a' };
    const socketB = { id: 'socket-b' };
    const fire = (type, data, context = { socket: socketA }) => webSocketHandlers.get(type)(data, context);

    async function login() {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        dataManager.lastCharacterSwitchTime = 0;
        await webSocketHandlers.get('init_character_data')(
            initPayload({
                abilityCombatTriggersMap: { '/abilities/poke': [{ value: 1 }] },
                consumableCombatTriggersMap: { '/items/stamina_coffee': [{ value: 2 }] },
                characterAchievements: [{ achievementHrid: '/achievements/a', isCompleted: false }],
            }),
            { socket: socketA }
        );
        dataManager.lastCharacterSwitchTime = 0;
        return dataManager;
    }

    test('all_combat_triggers_updated replaces both maps', async () => {
        const dataManager = await login();
        fire('all_combat_triggers_updated', {
            abilityCombatTriggersMap: { '/abilities/fireball': [{ value: 3 }] },
            consumableCombatTriggersMap: { '/items/mana_coffee': [{ value: 4 }] },
        });
        expect(dataManager.characterData.abilityCombatTriggersMap).toEqual({ '/abilities/fireball': [{ value: 3 }] });
        expect(dataManager.characterData.consumableCombatTriggersMap).toEqual({
            '/items/mana_coffee': [{ value: 4 }],
        });
    });

    test('combat_triggers_updated edits one ability or one consumable', async () => {
        const dataManager = await login();
        fire('combat_triggers_updated', {
            combatTriggerTypeHrid: '/combat_trigger_types/ability',
            abilityHrid: '/abilities/poke',
            itemHrid: '',
            combatTriggers: [{ value: 9 }],
        });
        fire('combat_triggers_updated', {
            combatTriggerTypeHrid: '/combat_trigger_types/consumable',
            abilityHrid: '',
            itemHrid: '/items/stamina_coffee',
            combatTriggers: [],
        });
        expect(dataManager.characterData.abilityCombatTriggersMap).toEqual({ '/abilities/poke': [{ value: 9 }] });
        expect(dataManager.characterData.consumableCombatTriggersMap).toEqual({ '/items/stamina_coffee': [] });
    });

    test('achievements_updated merges by hrid', async () => {
        const dataManager = await login();
        fire('achievements_updated', {
            achievements: [
                { achievementHrid: '/achievements/a', isCompleted: true },
                { achievementHrid: '/achievements/b', isCompleted: true },
            ],
        });
        expect(dataManager.characterData.characterAchievements).toEqual([
            { achievementHrid: '/achievements/a', isCompleted: true },
            { achievementHrid: '/achievements/b', isCompleted: true },
        ]);
    });

    test('updates from the departed character socket are ignored after a switch', async () => {
        const dataManager = await login();
        await webSocketHandlers.get('init_character_data')(
            initPayload({
                character: { id: 'char-2', name: 'Two' },
                abilityCombatTriggersMap: { '/abilities/heal': [] },
                consumableCombatTriggersMap: {},
                characterAchievements: [],
            }),
            { socket: socketB }
        );
        dataManager.lastCharacterSwitchTime = 0;
        expect(dataManager.getCurrentCharacterId()).toBe('char-2');

        fire('all_combat_triggers_updated', { abilityCombatTriggersMap: { '/abilities/poke': [] } });
        fire('combat_triggers_updated', {
            combatTriggerTypeHrid: '/combat_trigger_types/consumable',
            itemHrid: '/items/stamina_coffee',
            combatTriggers: [{ value: 1 }],
        });
        fire('achievements_updated', { achievements: [{ achievementHrid: '/achievements/a', isCompleted: true }] });

        expect(dataManager.characterData.abilityCombatTriggersMap).toEqual({ '/abilities/heal': [] });
        expect(dataManager.characterData.consumableCombatTriggersMap).toEqual({});
        expect(dataManager.characterData.characterAchievements).toEqual([]);

        // The arriving character's own socket is applied
        fire(
            'achievements_updated',
            { achievements: [{ achievementHrid: '/achievements/c', isCompleted: true }] },
            { socket: socketB }
        );
        expect(dataManager.characterData.characterAchievements).toEqual([
            { achievementHrid: '/achievements/c', isCompleted: true },
        ]);
    });
});

/**
 * The game's own handlers read `endCharacterSkills` / `endCharacterAbilities` from skills_updated and
 * merge `collections` into the held rows by itemHrid; both are deltas, not whole lists.
 */
describe('skills_updated and collections_updated are deltas', () => {
    test('endCharacterSkills merges by skillHrid into both skill views', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        const skills = [
            { skillHrid: '/skills/milking', level: 10, experience: 100 },
            { skillHrid: '/skills/attack', level: 50, experience: 5 },
        ];
        dataManager.characterSkills = skills;
        dataManager.characterData = { characterSkills: skills };

        webSocketHandlers.get('skills_updated')({
            endCharacterSkills: [
                { skillHrid: '/skills/milking', level: 11, experience: 250 },
                { skillHrid: '/skills/foraging', level: 1, experience: 0 },
            ],
        });

        expect(dataManager.characterSkills.find((s) => s.skillHrid === '/skills/milking')).toMatchObject({
            level: 11,
            experience: 250,
        });
        expect(dataManager.characterSkills.find((s) => s.skillHrid === '/skills/attack').level).toBe(50);
        expect(dataManager.characterSkills).toHaveLength(3);
        expect(dataManager.characterData.characterSkills).toBe(dataManager.characterSkills);
    });

    test('two collections_updated deltas merge by itemHrid, updating a repeated item', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterCollections = null;
        webSocketHandlers.get('collections_updated')(
            buildCollectionsUpdated([buildCollectionRow(), buildCollectionRow({ itemHrid: '/items/cheese', count: 5 })])
        );
        webSocketHandlers.get('collections_updated')(
            buildCollectionsUpdated([
                buildCollectionRow({ itemHrid: '/items/cheese', count: 6 }),
                buildCollectionRow({ itemHrid: '/items/milk', count: 1 }),
            ])
        );
        const rows = dataManager.getCharacterCollections();
        expect(rows.map((r) => r.itemHrid).sort()).toEqual(['/items/cheese', '/items/milk', '/items/umbral_hood']);
        expect(rows.find((r) => r.itemHrid === '/items/cheese').count).toBe(6);
        expect(rows.find((r) => r.itemHrid === '/items/umbral_hood').count).toBe(331);
    });

    test('endCharacterAbilities in skills_updated reaches the ability store', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterSkills = [];
        dataManager.characterData = {
            characterSkills: [],
            characterAbilities: [{ abilityHrid: '/abilities/poke', level: 1, experience: 0 }],
        };
        webSocketHandlers.get('skills_updated')({
            endCharacterAbilities: [{ abilityHrid: '/abilities/poke', level: 2, experience: 7 }],
        });
        expect(dataManager.characterData.characterAbilities[0]).toMatchObject({ level: 2, experience: 7 });
    });

    test('collections delta replaces matching rows and adds new ones; null stays unloaded until given', async () => {
        const { default: dataManager } = await import('./data-manager.js');
        dataManager.characterCollections = null;
        webSocketHandlers.get('collections_updated')({
            collections: [{ itemHrid: '/items/a', count: 1 }],
        });
        expect(dataManager.getCharacterCollections()).toEqual([{ itemHrid: '/items/a', count: 1 }]);

        webSocketHandlers.get('collections_updated')({
            collections: [
                { itemHrid: '/items/a', count: 5 },
                { itemHrid: '/items/b', count: 2 },
            ],
        });
        webSocketHandlers.get('collections_updated')({ collections: [{ itemHrid: '/items/c', count: 3 }] });
        expect(dataManager.getCharacterCollections()).toEqual([
            { itemHrid: '/items/a', count: 5 },
            { itemHrid: '/items/b', count: 2 },
            { itemHrid: '/items/c', count: 3 },
        ]);

        dataManager.characterCollections = [];
        webSocketHandlers.get('collections_updated')({ collections: [{ itemHrid: '/items/z', count: 1 }] });
        expect(dataManager.getCharacterCollections()).toEqual([{ itemHrid: '/items/z', count: 1 }]);
    });
});

describe('party_updated', () => {
    const slot = (characterID) => ({ characterID, characterLoadoutID: 0, isLeader: false });
    const party = (status, ids) => buildPartyUpdated({ status, members: ids.map((id) => ({ id })) });

    async function loggedIn() {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        dataManager.battlePartyRoster = null;
        dataManager.partyInfoReceivedAt = null;
        dataManager.partyInfoSource = 'login';
        dataManager.currentCharacterId = 'me';
        dataManager.characterData = { character: { id: 'me' }, partyInfo: { partySlotMap: { 1: slot('me') } } };
        return dataManager;
    }

    test('replaces partyInfo and a party formed while idle is seen at once', async () => {
        const dataManager = await loggedIn();
        const listener = vi.fn();
        dataManager.on('party_roster_updated', listener);

        webSocketHandlers.get('party_updated')(party('recruiting', ['me', 'a']));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(dataManager.getPartyMembers()).toMatchObject({ source: 'party' });
        expect(dataManager.getPartyMembers().members.map((m) => m.characterID)).toEqual(['me', 'a']);
        expect(listener).toHaveBeenCalledTimes(1);
        dataManager.off('party_roster_updated', listener);
    });

    test('a party disbanded while idle is not kept alive by the last fight roster', async () => {
        const dataManager = await loggedIn();
        webSocketHandlers.get('new_battle')({
            players: [{ character: { id: 'me', name: 'Me' } }, { character: { id: 'a', name: 'A' } }],
        });
        expect(dataManager.getPartyMembers().members).toHaveLength(2);

        webSocketHandlers.get('party_updated')(party('recruiting', ['me']));

        expect(dataManager.getPartyMembers().members.map((m) => m.characterID)).toEqual(['me']);
    });

    test('a solo fight while the party is still forming does not replace the party', async () => {
        const dataManager = await loggedIn();
        const listener = vi.fn();
        webSocketHandlers.get('party_updated')(party('recruiting', ['me', 'a', 'b']));
        dataManager.on('party_roster_updated', listener);

        // The character keeps fighting solo while the party waits for everyone to ready up.
        await new Promise((resolve) => setTimeout(resolve, 2));
        webSocketHandlers.get('new_battle')({ players: [{ character: { id: 'me', name: 'Me' } }] });
        await new Promise((resolve) => setTimeout(resolve, 2));
        webSocketHandlers.get('new_battle')({ players: [{ character: { id: 'me', name: 'Me' } }] });

        expect(dataManager.getPartyMembers().members.map((m) => m.characterID)).toEqual(['me', 'a', 'b']);
        expect(listener).not.toHaveBeenCalled();
        dataManager.off('party_roster_updated', listener);
    });

    test('a party fight roster still wins once the party is battling', async () => {
        const dataManager = await loggedIn();
        webSocketHandlers.get('party_updated')(party('battling', ['me', 'a']));
        await new Promise((resolve) => setTimeout(resolve, 2));
        webSocketHandlers.get('new_battle')({
            players: [
                { character: { id: 'me', name: 'Me' } },
                { character: { id: 'a', name: 'A' } },
                { character: { id: 'b', name: 'B' } },
            ],
        });

        expect(dataManager.getPartyMembers()).toMatchObject({ source: 'battle' });
        expect(dataManager.getPartyMembers().members).toHaveLength(3);
    });

    test('an emptied slot map while battling leaves the fight roster standing', async () => {
        const dataManager = await loggedIn();
        webSocketHandlers.get('new_battle')({
            players: [{ character: { id: 'me', name: 'Me' } }, { character: { id: 'a', name: 'A' } }],
        });

        webSocketHandlers.get('party_updated')(party('battling', []));

        expect(dataManager.getPartyMembers().members).toHaveLength(2);
    });

    test('emits party_status_changed on entering and leaving battling only', async () => {
        const dataManager = await loggedIn();
        const listener = vi.fn();
        dataManager.on('party_status_changed', listener);

        webSocketHandlers.get('party_updated')(party('recruiting', ['me', 'a']));
        webSocketHandlers.get('party_updated')(party('battling', ['me', 'a']));
        webSocketHandlers.get('party_updated')(party('battling', ['me', 'a']));
        webSocketHandlers.get('party_updated')(party('recruiting', ['me', 'a']));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(listener.mock.calls.map(([e]) => [e.started, e.stopped])).toEqual([
            [true, false],
            [false, true],
        ]);
        dataManager.off('party_status_changed', listener);
    });

    test('party_status_changed from a stale socket is never emitted, and the first status carries no earlier one', async () => {
        const dataManager = await loggedIn();
        const listener = vi.fn();
        dataManager.on('party_status_changed', listener);

        // A late message from the departing character's connection
        dataManager.activeSocket = {};
        webSocketHandlers.get('party_updated')(party('recruiting', ['me', 'a']), { socket: {} });
        webSocketHandlers.get('party_updated')(party('battling', ['me', 'a']), { socket: {} });
        dataManager.activeSocket = null;
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(listener).not.toHaveBeenCalled();

        // The login payload above carried a slot map and no party status, so the first status seen has no
        // earlier one: the event says so, and that is what lets a subscriber tell "arrived" from "changed"
        webSocketHandlers.get('party_updated')(party('battling', ['me', 'a']));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(listener.mock.calls.map(([e]) => [e.previousStatus, e.status, e.started])).toEqual([
            [null, 'battling', true],
        ]);
        dataManager.off('party_status_changed', listener);
    });

    test('names come from sharableCharacterMap, then the last fight roster, never the bare slot entry', async () => {
        const dataManager = await loggedIn();
        webSocketHandlers.get('new_battle')({
            players: [{ character: { id: 'me', name: 'Me' } }, { character: { id: 'b', name: 'FromFight' } }],
        });
        const message = buildPartyUpdated({
            status: 'battling',
            members: [{ id: 'me', name: 'Me' }, { id: 'a', name: 'FromMap' }, { id: 'b' }],
        });
        delete message.partyInfo.sharableCharacterMap.b;
        webSocketHandlers.get('party_updated')(message);

        const names = Object.fromEntries(
            dataManager.getPartyMembers().members.map((m) => [m.characterID, m.characterName])
        );
        expect(names).toEqual({ me: 'Me', a: 'FromMap', b: 'FromFight' });
    });

    test('a disbanded party, a null partyInfo and an omitted one all leave an empty roster', async () => {
        for (const message of [
            party('disbanded', ['me', 'a']),
            { type: 'party_updated', partyInfo: null },
            { type: 'party_updated' },
        ]) {
            const dataManager = await loggedIn();
            webSocketHandlers.get('party_updated')(party('recruiting', ['me', 'a']));
            expect(dataManager.getPartyMembers().members).toHaveLength(2);
            webSocketHandlers.get('party_updated')(message);
            expect(dataManager.getPartyMembers().members).toEqual([]);
        }
    });

    test('is not written into a character that is being switched away from', async () => {
        const dataManager = await loggedIn();
        dataManager.isCharacterSwitching = true;
        webSocketHandlers.get('party_updated')(party('recruiting', ['me', 'a']));
        webSocketHandlers.get('character_stats_updated')(buildCharacterStatsUpdated());
        dataManager.isCharacterSwitching = false;
        expect(dataManager.getPartyMembers().members).toHaveLength(1);
        expect(dataManager.characterData.combatUnit).toBeUndefined();
    });

    test('ignores a message from a stale socket', async () => {
        const dataManager = await loggedIn();
        dataManager.activeSocket = {};
        webSocketHandlers.get('party_updated')(party('recruiting', ['me', 'a']), { socket: {} });
        expect(dataManager.getPartyMembers().members).toHaveLength(1);
        dataManager.activeSocket = null;
    });
});

describe('character_stats_updated', () => {
    async function loggedIn(combatUnit) {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        dataManager.characterData = {
            character: { id: 'me' },
            combatUnit,
            noncombatStats: { taskSpeed: 0 },
        };
        return dataManager;
    }

    test('refreshes combatDetails and noncombatStats', async () => {
        const dataManager = await loggedIn({ combatDetails: { combatLevel: 100 }, combatAbilities: [] });
        const listener = vi.fn();
        dataManager.on('character_stats_updated', listener);

        webSocketHandlers.get('character_stats_updated')(buildCharacterStatsUpdated());
        await new Promise((resolve) => setTimeout(resolve, 0));

        const { combatDetails } = dataManager.characterData.combatUnit;
        expect(combatDetails.combatLevel).toBe(153.8);
        expect(combatDetails.combatStats.combatStyleHrids).toEqual(['/combat_styles/magic']);
        expect(dataManager.characterData.noncombatStats.taskSpeed).toBe(0.9);
        expect(listener).toHaveBeenCalledTimes(1);
        dataManager.off('character_stats_updated', listener);
    });

    test('keeps the live-patched equipped kit, and takes the message kit when none is stored', async () => {
        const kit = [{ abilityHrid: '/abilities/live', slotNumber: 1, level: 3 }];
        const dataManager = await loggedIn({ combatDetails: {}, combatAbilities: kit });
        webSocketHandlers.get('character_stats_updated')(buildCharacterStatsUpdated());
        expect(dataManager.characterData.combatUnit.combatAbilities).toBe(kit);

        dataManager.characterData.combatUnit = undefined;
        webSocketHandlers.get('character_stats_updated')(buildCharacterStatsUpdated());
        expect(dataManager.characterData.combatUnit.combatAbilities).toHaveLength(5);
    });
});

describe('DataManager quest tracking', () => {
    const TUTORIAL = '/quest_category/tutorial';
    const RANDOM_TASK = '/quest_category/random_task';

    async function login(characterQuests) {
        const { default: dataManager } = await import('./data-manager.js');
        resetCharacter(dataManager);
        await webSocketHandlers.get('init_character_data')(initPayload({ characterQuests }));
        return dataManager;
    }

    test('hasTutorialQuest is true for an unfinished tutorial quest in any live status', async () => {
        const dataManager = await login([{ id: 1, category: RANDOM_TASK, status: '/quest_status/in_progress' }]);
        expect(dataManager.hasTutorialQuest()).toBe(false);

        for (const status of ['new', 'in_progress', 'completed']) {
            dataManager.characterQuests = [{ id: 2, category: TUTORIAL, status: `/quest_status/${status}` }];
            expect(dataManager.hasTutorialQuest(), status).toBe(true);
        }
    });

    test('hasTutorialQuest treats claimed and discarded as finished, and an empty list as none', async () => {
        const dataManager = await login([]);
        expect(dataManager.hasTutorialQuest()).toBe(false);

        for (const status of ['claimed', 'discarded']) {
            dataManager.characterQuests = [{ id: 2, category: TUTORIAL, status: `/quest_status/${status}` }];
            expect(dataManager.hasTutorialQuest(), status).toBe(false);
        }
        dataManager.characterQuests = null;
        expect(dataManager.hasTutorialQuest()).toBe(false);
    });

    test('a tutorial quest at login is seen without waiting for quests_updated', async () => {
        const dataManager = await login([{ id: 2, category: TUTORIAL, status: '/quest_status/new' }]);
        expect(dataManager.hasTutorialQuest()).toBe(true);
    });

    test('quests_updated applies the update, then tells listeners', async () => {
        vi.useFakeTimers();
        try {
            const dataManager = await login([{ id: 2, category: TUTORIAL, status: '/quest_status/completed' }]);
            const seen = [];
            const listener = () => seen.push(dataManager.hasTutorialQuest());
            dataManager.on('quests_updated', listener);

            webSocketHandlers.get('quests_updated')({
                endCharacterQuests: [{ id: 2, category: TUTORIAL, status: '/quest_status/claimed' }],
            });
            vi.runAllTimers();

            // The listener already sees the claimed quest gone
            expect(seen).toEqual([false]);
            dataManager.off('quests_updated', listener);
        } finally {
            vi.useRealTimers();
        }
    });
});
