/**
 * Iron Cow mode's snapshot key, and when it is decided.
 *
 * `disable()` reads the snapshot, restores every managed setting from it and
 * then deletes it. The read and the delete are separated by awaits, and the key
 * is per-character — so a key derived after those awaits is derived against
 * whichever character the pointer names *then*. A player toggling the mode off
 * as a character switch lands would have the departing character's snapshot
 * left behind and the arriving character's deleted.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const world = vi.hoisted(() => ({
    characterId: 'char1',
    /** `storeName::key` → value */
    store: new Map(),
    /** Every key `delete` was called with, in order */
    deleted: [],
    /** Settings written back by `disable()` */
    restored: [],
    /** Whether a storage read lands a character switch */
    switchOnRead: true,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => world.characterId,
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: vi.fn(async (key, store = 'settings') => {
            const k = `${store}::${key}`;
            if (world.readFails) return null;
            const found = world.store.has(k);
            if (world.switchOnRead) world.characterId = 'char2';
            return { found, value: found ? world.store.get(k) : null };
        }),
        damagedRecords: () => world.damaged || [],
        parseJSON: (raw, key, fallback = null) => (raw == null ? fallback : raw),
        getJSON: vi.fn(async (key, store = 'settings', fallback = null) => {
            const k = `${store}::${key}`;
            if (world.store.get(k) === null) return fallback;
            // The read is where the switch lands: the player clicked the toggle
            // and the character pointer moved while IndexedDB was answering.
            const value = world.store.has(k) ? world.store.get(k) : fallback;
            if (world.switchOnRead) world.characterId = 'char2';
            return value;
        }),
        setJSON: vi.fn(async (key, value, store = 'settings') => {
            if (world.writeFails) return false;
            world.store.set(`${store}::${key}`, value);
            if (world.switchOnWrite) world.characterId = 'char2';
            world.onWrite?.();
            return true;
        }),
        // A clear is a stored null (sync carries whole keys); reads see it as absent
        set: vi.fn(async (key, value, store = 'settings') => {
            if (value === null) world.deleted.push(key);
            world.store.set(`${store}::${key}`, value);
            return true;
        }),
        delete: vi.fn(async (key, store = 'settings') => {
            world.deleted.push(key);
            world.store.delete(`${store}::${key}`);
            return true;
        }),
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        settingsMap: {
            invWorth: { type: 'checkbox', isTrue: true },
            market_showOrderTotals: { type: 'checkbox', isTrue: true },
            market_listingDateFormat: { type: 'select', value: 'MM-DD' },
            market_listingTimeFormat: { type: 'select', value: '24hour' },
            market_listingAge: { type: 'select', value: 'both' },
            inv_valueBadges: { type: 'select', value: 'alwaysAsk' },
            itemTooltip_selfUseAlchemy: { type: 'checkbox', isTrue: true },
            sellQueue: { type: 'checkbox', isTrue: true },
            market_itemHop: { type: 'checkbox', isTrue: false },
            guildCreditExchangeAdvisor: { type: 'checkbox', isTrue: true },
            actionPanel_showPricingMode: { type: 'checkbox', isTrue: true },
            actionPanel_showCraftToggle: { type: 'checkbox', isTrue: false },
            actionPanel_showSellTaxToggle: { type: 'checkbox', isTrue: true },
        },
        getSetting: () => world.enabled !== false,
        setSetting: (id, value) => {
            if (id === 'ironCow_enabled') world.enabled = value;
            else world.restored.push([id, value]);
        },
        setSettingValue: (id, value) => world.restored.push([id, value]),
    },
}));

const { default: ironCowMode, IRON_COW_SETTINGS } = await import('./iron-cow-mode.js');

describe('iron cow mode — the snapshot key survives a mid-teardown character switch', () => {
    beforeEach(() => {
        world.characterId = 'char1';
        world.store = new Map();
        world.deleted = [];
        world.restored = [];
        world.switchOnRead = false;
        world.enabled = true;
    });

    test('disable() leaves both characters alone when one arrives while the snapshot is read', async () => {
        world.switchOnRead = true;
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {
            invWorth: { type: 'checkbox', value: true },
        });
        world.store.set('settings::toolasha_ironCowSnapshot_char2', {
            invWorth: { type: 'checkbox', value: false },
        });

        await ironCowMode.disable();

        // The settings in hand are the arriving character's: the departing one's are not put onto them
        expect(world.restored).toEqual([]);
        expect(world.enabled).toBe(true);
        expect(world.deleted).toEqual([]);
        expect(world.store.get('settings::toolasha_ironCowSnapshot_char1')).toEqual({
            invWorth: { type: 'checkbox', value: true },
        });
    });

    test('disable() clears the snapshot it restored from to null, so a pull cannot bring it back', async () => {
        world.store.set('settings::toolasha_ironCowSnapshot_char1', { invWorth: { type: 'checkbox', value: true } });

        expect(await ironCowMode.disable()).toBe(true);

        expect(world.restored).toEqual([['invWorth', true]]);
        expect(world.enabled).toBe(false);
        expect(world.store.get('settings::toolasha_ironCowSnapshot_char1')).toBeNull();
    });
});

describe('iron cow mode never loses the original settings to a failed read or save', () => {
    const KEY = 'settings::toolasha_ironCowSnapshot_char1';
    const originals = { invWorth: { type: 'checkbox', value: true } };

    beforeEach(() => {
        Object.assign(world, {
            characterId: 'char1',
            store: new Map(),
            deleted: [],
            restored: [],
            switchOnRead: false,
            switchOnWrite: false,
            readFails: false,
            writeFails: false,
            damaged: null,
            onWrite: null,
            enabled: true,
        });
    });
    afterEach(() => {
        Object.assign(world, {
            readFails: false,
            writeFails: false,
            switchOnWrite: false,
            damaged: null,
            onWrite: null,
        });
    });

    test('a snapshot that could not be read leaves the mode on and everything as it was', async () => {
        world.store.set(KEY, originals);
        world.readFails = true;

        expect(await ironCowMode.disable()).toBe(false);

        expect(world.enabled).toBe(true);
        expect(world.restored).toEqual([]);
        expect(world.store.get(KEY)).toEqual(originals);
    });

    test('a snapshot that is genuinely absent still turns the mode off', async () => {
        expect(await ironCowMode.disable()).toBe(true);
        expect(world.enabled).toBe(false);
    });

    test('turning on forces nothing when the snapshot could not be saved', async () => {
        world.enabled = false;
        world.writeFails = true;

        expect(await ironCowMode.enable()).toBe(false);

        expect(world.enabled).toBe(false);
        expect(world.restored).toEqual([]);
    });

    test('turning on never writes over a snapshot that could not be read', async () => {
        world.enabled = false;
        world.store.set(KEY, originals);
        world.readFails = true;

        expect(await ironCowMode.enable()).toBe(false);

        expect(world.store.get(KEY)).toEqual(originals);
        expect(world.restored).toEqual([]);
        expect(world.enabled).toBe(false);
    });

    test('turning on changes nothing for a character who arrives while the snapshot is saved', async () => {
        world.enabled = false;
        world.switchOnWrite = true;

        expect(await ironCowMode.enable()).toBeNull();

        expect(world.enabled).toBe(false);
        expect(world.restored).toEqual([]);
    });

    test('a setting changed while the snapshot is being saved is in the snapshot', async () => {
        const { default: config } = await import('../../core/config.js');
        world.enabled = false;
        let edited = false;
        world.onWrite = () => {
            if (edited) return;
            edited = true;
            config.settingsMap.market_itemHop.isTrue = true;
        };
        try {
            expect(await ironCowMode.enable()).toBe(true);
            expect(world.store.get(KEY).market_itemHop.value).toBe(true);
        } finally {
            config.settingsMap.market_itemHop.isTrue = false;
        }
    });

    test('only a snapshot known to be damaged can be left behind, and it is kept', async () => {
        world.store.set(KEY, originals);
        world.damaged = [{ store: 'settings', key: 'toolasha_ironCowSnapshot_char2' }];
        expect(ironCowMode.disableWithoutRestoring()).toBe(false);
        expect(world.enabled).toBe(true);

        world.damaged = [{ store: 'settings', key: 'toolasha_ironCowSnapshot_char1' }];
        expect(ironCowMode.disableWithoutRestoring()).toBe(true);
        expect(world.enabled).toBe(false);
        expect(world.restored).toEqual([]);
        expect(world.store.get(KEY)).toEqual(originals);
    });
});

// A market display that is a dropdown rather than a switch still has to go off.
// "Disabled" for a select is its schema default, which is right for a row whose
// default is off and wrong for the merged listing-age row, whose default shows
// the order book — an Iron Cow character would have kept a marketplace column.
describe('iron cow mode turns the merged market dropdowns off, not to their defaults', () => {
    beforeEach(() => {
        world.characterId = 'char1';
        world.store = new Map();
        world.deleted = [];
        world.restored = [];
        world.switchOnRead = false;
        world.enabled = true;
    });

    test('the listing-age and value-badge rows are forced to their off value', async () => {
        await ironCowMode.enable();

        const written = Object.fromEntries(world.restored);
        expect(written.market_listingAge).toBe('off');
        expect(written.inv_valueBadges).toBe('off');
    });

    test('and both are managed by the mode in the first place', () => {
        expect(IRON_COW_SETTINGS.has('market_listingAge')).toBe(true);
        expect(IRON_COW_SETTINGS.has('inv_valueBadges')).toBe(true);
    });

    test('the self-use Keep chip is locked off with the features it serves', () => {
        expect(IRON_COW_SETTINGS.has('itemTooltip_selfUseKeepChip')).toBe(true);
    });

    test('marketplace-only buttons are locked off too', () => {
        expect(IRON_COW_SETTINGS.has('enhanceSim_protectionMarketplaceButton')).toBe(true);
        expect(IRON_COW_SETTINGS.has('labyrinthMissingSuppliesButton')).toBe(true);
        expect(IRON_COW_SETTINGS.has('combatBuySuppliesButton')).toBe(true);
        expect(IRON_COW_SETTINGS.has('skillingBuySuppliesButton')).toBe(true);
    });
});

// The market_ prefix on the date/time format preferences is legacy naming: they are
// read by formatDateTime, the Character Activity collector and Pop-out Chat, none of
// which an Iron Cow character loses. Forcing them to schema defaults reset the
// player's clock and date display every time the mode was toggled.
describe('iron cow mode leaves the date and time display formats alone', () => {
    beforeEach(() => {
        world.characterId = 'char1';
        world.store = new Map();
        world.deleted = [];
        world.restored = [];
        world.switchOnRead = false;
        world.enabled = true;
    });

    test('neither format setting is managed by the mode', () => {
        expect(IRON_COW_SETTINGS.has('market_listingDateFormat')).toBe(false);
        expect(IRON_COW_SETTINGS.has('market_listingTimeFormat')).toBe(false);
        // A genuinely marketplace-only neighbour still is
        expect(IRON_COW_SETTINGS.has('market_showOrderTotals')).toBe(true);
    });

    test('a snapshot an older build wrote does not write the formats back', async () => {
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {
            market_showOrderTotals: { type: 'checkbox', value: true },
            market_listingDateFormat: { type: 'select', value: 'MM-DD' },
            market_listingTimeFormat: { type: 'select', value: '24hour' },
        });

        await ironCowMode.disable();

        expect(world.restored).toEqual([['market_showOrderTotals', true]]);
    });
});

// The self-use alchemy tooltip lines are priced off the market, so an Iron Cow
// character has nothing for them to say; hidden the same way as the multi-action
// profit line. The mode forces the setting only while it is on and keeps the
// player's own value in the snapshot for when it is turned off.
describe('iron cow mode hides the self-use alchemy tooltip lines', () => {
    beforeEach(() => {
        world.characterId = 'char1';
        world.store = new Map();
        world.deleted = [];
        world.restored = [];
        world.switchOnRead = false;
        world.enabled = true;
    });

    test('the setting is managed alongside the multi-action profit line', () => {
        expect(IRON_COW_SETTINGS.has('itemTooltip_multiActionProfit')).toBe(true);
        expect(IRON_COW_SETTINGS.has('itemTooltip_selfUseAlchemy')).toBe(true);
    });

    test('enabling the mode forces it off and snapshots the player own value', async () => {
        await ironCowMode.enable();

        expect(Object.fromEntries(world.restored).itemTooltip_selfUseAlchemy).toBe(false);
        expect(world.store.get('settings::toolasha_ironCowSnapshot_char1').itemTooltip_selfUseAlchemy).toEqual({
            type: 'checkbox',
            value: true,
        });
    });

    test('disabling the mode puts the player own value back', async () => {
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {
            itemTooltip_selfUseAlchemy: { type: 'checkbox', value: true },
        });

        await ironCowMode.disable();

        expect(world.restored).toEqual([['itemTooltip_selfUseAlchemy', true]]);
    });

    test('a snapshot that was cleared reads as absent: disabling again restores nothing and writes nothing', async () => {
        world.store.set('settings::toolasha_ironCowSnapshot_char1', null);

        await ironCowMode.disable();

        expect(world.restored).toEqual([]);
        expect(world.deleted).toEqual([]);
    });

    test('a character who never enabled the mode has nothing written to it', async () => {
        await ironCowMode.disable();

        expect(world.restored).toEqual([]);
    });
});

describe('iron cow mode already on when a setting joins its list', () => {
    beforeEach(() => {
        world.characterId = 'char1';
        world.store = new Map();
        world.deleted = [];
        world.restored = [];
        world.enabled = true;
        world.switchOnRead = false;
        world.switchOnWrite = false;
        world.readFails = false;
        world.writeFails = false;
    });

    test('startup records the new setting as the player left it and forces it off', async () => {
        // A snapshot written by a build that did not manage the self-use lines yet
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {
            invWorth: { type: 'checkbox', value: false },
        });

        await ironCowMode.reconcile();

        const snapshot = world.store.get('settings::toolasha_ironCowSnapshot_char1');
        expect(snapshot.itemTooltip_selfUseAlchemy).toEqual({ type: 'checkbox', value: true });
        // What was already snapshotted keeps the player's original, not the forced value
        expect(snapshot.invWorth).toEqual({ type: 'checkbox', value: false });
        expect(Object.fromEntries(world.restored).itemTooltip_selfUseAlchemy).toBe(false);
    });

    test('nothing is written when every managed setting is already snapshotted', async () => {
        const full = {};
        for (const id of IRON_COW_SETTINGS) full[id] = { type: 'checkbox', value: true };
        world.store.set('settings::toolasha_ironCowSnapshot_char1', full);

        await ironCowMode.reconcile();

        expect(world.restored).toEqual([]);
    });

    test('a character switch during the read leaves both characters alone', async () => {
        world.switchOnRead = true;
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {});

        await ironCowMode.reconcile();

        expect(world.restored).toEqual([]);
        expect(world.store.get('settings::toolasha_ironCowSnapshot_char1')).toEqual({});
    });

    test('an unreadable snapshot is left alone, not rebuilt from the forced values', async () => {
        world.readFails = true;
        world.store.set('settings::toolasha_ironCowSnapshot_char1', { invWorth: { type: 'checkbox', value: false } });

        await ironCowMode.reconcile();

        expect(world.store.get('settings::toolasha_ironCowSnapshot_char1')).toEqual({
            invWorth: { type: 'checkbox', value: false },
        });
        expect(world.restored).toEqual([]);
    });

    test('a character switch while the snapshot is written forces nothing on the arriving character', async () => {
        world.switchOnWrite = true;
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {});

        await ironCowMode.reconcile();

        expect(world.store.get('settings::toolasha_ironCowSnapshot_char1').itemTooltip_selfUseAlchemy).toEqual({
            type: 'checkbox',
            value: true,
        });
        expect(world.restored).toEqual([]);
    });

    test('a failed snapshot write forces nothing', async () => {
        world.writeFails = true;
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {});

        await ironCowMode.reconcile();

        expect(world.restored).toEqual([]);
    });
});

describe('iron cow mode locks the marketplace-screen tools', () => {
    const MARKET_TOOLS = ['sellQueue', 'market_itemHop', 'guildCreditExchangeAdvisor'];

    beforeEach(() => {
        world.characterId = 'char1';
        world.store = new Map();
        world.deleted = [];
        world.restored = [];
        world.enabled = true;
        world.switchOnRead = false;
        world.switchOnWrite = false;
        world.readFails = false;
        world.writeFails = false;
    });

    test('every marketplace tool is on the locked list, valued trackers are not', () => {
        for (const id of [
            'sellQueue',
            'market_multiplierButtons',
            'market_showOwnedInBuyModal',
            'market_listingRefreshNavigator',
            'market_itemHop',
            'market_tradeLedger',
            'market_staleCapital',
            'market_overbidPanel',
            'market_depthCapEnabled',
            'market_collectableListingsToTop',
            'market_raiseBuyPriceToCoverQuantity',
            'market_consumableBuyOpenRecommended',
            'chestKeyMarketButton',
            'guildCreditExchangeAdvisor',
        ]) {
            expect(IRON_COW_SETTINGS.has(id), id).toBe(true);
        }
        for (const id of ['lootLogStats', 'treasureTracker', 'watchlist', 'enhanceSim', 'goalPlanner']) {
            expect(IRON_COW_SETTINGS.has(id), id).toBe(false);
        }
    });

    test('turning the mode on snapshots the player value then forces the tools off; turning it off restores', async () => {
        await ironCowMode.enable();
        const snapshot = world.store.get('settings::toolasha_ironCowSnapshot_char1');
        expect(snapshot.sellQueue).toEqual({ type: 'checkbox', value: true });
        expect(snapshot.market_itemHop).toEqual({ type: 'checkbox', value: false });
        const forced = Object.fromEntries(world.restored);
        for (const id of MARKET_TOOLS) expect(forced[id], id).toBe(false);

        world.restored = [];
        await ironCowMode.disable();
        const back = Object.fromEntries(world.restored);
        expect(back.sellQueue).toBe(true);
        expect(back.market_itemHop).toBe(false);
        expect(back.guildCreditExchangeAdvisor).toBe(true);
    });

    test('a mode already on at upgrade snapshots the newly locked tools before forcing them, and restores them', async () => {
        // Snapshot written by a build whose list lacked the marketplace tools
        world.store.set('settings::toolasha_ironCowSnapshot_char1', { invWorth: { type: 'checkbox', value: false } });

        await ironCowMode.reconcile();

        const snapshot = world.store.get('settings::toolasha_ironCowSnapshot_char1');
        expect(snapshot.sellQueue).toEqual({ type: 'checkbox', value: true });
        expect(snapshot.guildCreditExchangeAdvisor).toEqual({ type: 'checkbox', value: true });
        const forced = Object.fromEntries(world.restored);
        for (const id of MARKET_TOOLS) expect(forced[id], id).toBe(false);

        world.restored = [];
        await ironCowMode.disable();
        const back = Object.fromEntries(world.restored);
        expect(back.sellQueue).toBe(true);
        expect(back.guildCreditExchangeAdvisor).toBe(true);
    });
});

describe('iron cow mode locks the skill-page pricing buttons', () => {
    const BUTTONS = ['actionPanel_showPricingMode', 'actionPanel_showCraftToggle', 'actionPanel_showSellTaxToggle'];

    beforeEach(() => {
        world.characterId = 'char1';
        world.store = new Map();
        world.deleted = [];
        world.restored = [];
        world.enabled = true;
        world.switchOnRead = false;
        world.switchOnWrite = false;
        world.readFails = false;
        world.writeFails = false;
    });

    test('the buttons are on the locked list', () => {
        for (const id of BUTTONS) expect(IRON_COW_SETTINGS.has(id), id).toBe(true);
    });

    test('turning the mode on snapshots the player value then forces the buttons off; turning it off restores', async () => {
        await ironCowMode.enable();
        const snapshot = world.store.get('settings::toolasha_ironCowSnapshot_char1');
        expect(snapshot.actionPanel_showPricingMode).toEqual({ type: 'checkbox', value: true });
        expect(snapshot.actionPanel_showCraftToggle).toEqual({ type: 'checkbox', value: false });
        const forced = Object.fromEntries(world.restored);
        for (const id of BUTTONS) expect(forced[id], id).toBe(false);

        world.restored = [];
        await ironCowMode.disable();
        const back = Object.fromEntries(world.restored);
        expect(back.actionPanel_showPricingMode).toBe(true);
        expect(back.actionPanel_showCraftToggle).toBe(false);
        expect(back.actionPanel_showSellTaxToggle).toBe(true);
    });

    test('a mode already on at upgrade snapshots the buttons before forcing them, and restores them', async () => {
        world.store.set('settings::toolasha_ironCowSnapshot_char1', { invWorth: { type: 'checkbox', value: false } });

        await ironCowMode.reconcile();

        const snapshot = world.store.get('settings::toolasha_ironCowSnapshot_char1');
        expect(snapshot.actionPanel_showPricingMode).toEqual({ type: 'checkbox', value: true });
        expect(snapshot.actionPanel_showSellTaxToggle).toEqual({ type: 'checkbox', value: true });
        const forced = Object.fromEntries(world.restored);
        for (const id of BUTTONS) expect(forced[id], id).toBe(false);

        world.restored = [];
        await ironCowMode.disable();
        const back = Object.fromEntries(world.restored);
        expect(back.actionPanel_showPricingMode).toBe(true);
        expect(back.actionPanel_showSellTaxToggle).toBe(true);
    });
});
