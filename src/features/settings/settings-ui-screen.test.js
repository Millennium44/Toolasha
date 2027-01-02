/**
 * @vitest-environment happy-dom
 *
 * The rendered settings tab, driven by its own controls, over the real config, schema and settings storage.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    store: new Map(),
    overrides: {},
    linkListeners: new Set(),
    detected: {},
    skills: undefined,
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => (mocks.store.has(key) ? mocks.store.get(key) : fallback),
        getJSON: async (key, _store, fallback = null) => (mocks.store.has(key) ? mocks.store.get(key) : fallback),
        parseJSON: (raw, _key, fallback) => {
            if (raw == null) return fallback;
            return typeof raw === 'string' ? JSON.parse(raw) : raw;
        },
        set: async (key, value) => {
            mocks.store.set(key, value);
            return true;
        },
        setJSON: async (key, value) => {
            mocks.store.set(key, structuredClone(value));
            return true;
        },
        setMany: async (entries) => {
            for (const [key, value] of Object.entries(entries)) mocks.store.set(key, structuredClone(value));
            return true;
        },
        update: async (key, mutate) => {
            const next = mutate(mocks.store.get(key), mocks.store.has(key));
            if (next !== undefined) mocks.store.set(key, next);
            return { written: next !== undefined, value: mocks.store.get(key) };
        },
        tryGet: async (key) =>
            mocks.store.has(key) ? { found: true, value: mocks.store.get(key) } : { found: false, value: null },
        tryGetAllKeys: async () => [...mocks.store.keys()],
        delete: async (key) => {
            mocks.store.delete(key);
            return true;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'alice',
        getCurrentCharacterName: () => 'Alice',
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/cheese': { name: 'Cheese' },
                '/items/enchanted_gloves': { name: 'Enchanted Gloves', equipmentDetail: { noncombatStats: {} } },
                '/items/explorers_gloves_refined': {
                    name: "Explorer's Gloves \u2605",
                    equipmentDetail: { noncombatStats: {} },
                },
            },
        }),
        getItemDetails: () => null,
        getSkills: () => mocks.skills,
        getHouseRoomLevel: () => 0,
        getHouseRooms: () => new Map(),
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getAchievementBuffRatioBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        getActionDrinkSlots: () => [],
        getEquipment: () => new Map(),
        on: vi.fn(),
        off: vi.fn(),
    },
}));
vi.mock('../sync/sync-manager.js', () => ({
    default: {
        initialize: async () => {},
        describeStatus: async () => 'Not linked.',
        gistLinkState: async () => ({ gistId: null, server: 'test' }),
        onLinkChange: (listener) => {
            mocks.linkListeners.add(listener);
            return () => mocks.linkListeners.delete(listener);
        },
    },
    getSyncTrace: () => [],
    unlinkRewritesKey: () => false,
}));
vi.mock('./custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPriceOverrides: () => mocks.overrides,
    getCustomPriceOverridesAsync: async () => mocks.overrides,
    setCustomPriceOverride: async (hrid, level, buy, sell) => {
        const entry = {};
        if (buy !== null) entry.buy = buy;
        if (sell !== null) entry.sell = sell;
        if (Object.keys(entry).length === 0) delete mocks.overrides[`${hrid}:${level}`];
        else mocks.overrides[`${hrid}:${level}`] = entry;
    },
    removeCustomPriceOverride: async (hrid, level) => {
        delete mocks.overrides[`${hrid}:${level}`];
    },
    initCustomPriceOverrides: async () => {},
}));
vi.mock('../../utils/enhancement-config.js', () => ({
    getDetectedGearSettings: () => mocks.detected,
    getEnhancingParams: () => ({}),
}));

import config from '../../core/config.js';
import { settingsGroups } from '../../core/settings-schema.js';
import settingsStorage from '../../core/settings-storage.js';
import { IRON_COW_SETTINGS } from './iron-cow-mode.js';
import settingsUI, { SEARCH_DEBOUNCE_MS } from './settings-ui.js';

// Each test builds the whole tab from the real schema, which is slow on a loaded machine
vi.setConfig({ testTimeout: 30000 });

const OWN = 'script_settingsMap_alice';
const COW = 'script_settingsMap_bob';

const gear = Object.entries(settingsGroups.enhancementSimulator.settings).find(([, def]) => def.type === 'enhanceGear');

/** The game's settings panel, then the Toolasha tab put into it the way the watcher does */
async function openPanel() {
    // The panel reads storage, so a value set just before has to have landed
    await settingsStorage.whenSaved();
    document.body.innerHTML =
        '<div class="SettingsPanel_tabsComponentContainer_x"><div class="MuiTabs-flexContainer"></div>' +
        '<div class="TabsComponent_tabPanelsContainer_x"></div></div>';
    await settingsUI.injectSettingsTab();
    // The rows are drawn when the tab is first pressed
    document.getElementById('toolasha-settings-tab').click();
    return document.getElementById('toolasha-settings');
}

const buttonNamed = (text, root = document) =>
    [...root.querySelectorAll('button')].find((el) => el.textContent.trim() === text);

function change(input, value) {
    input.value = value;
    input.dispatchEvent(new Event('change', { bubbles: true }));
}

beforeEach(async () => {
    mocks.store.clear();
    mocks.overrides = {};
    settingsUI.collapsedGroups = new Set();
    settingsUI.panelStateReady = null;
    vi.stubGlobal('confirm', () => true);
    vi.stubGlobal('alert', vi.fn());
    await config.loadSettings();
});

afterEach(() => {
    settingsUI.cleanupDOM();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
});

describe('an enhancing gear level', () => {
    test.each([
        ['99', 20],
        ['-3', 0],
    ])('typed as %s is saved and shown within the box limits', async (typed, saved) => {
        const [id] = gear;
        await openPanel();
        const level = document.getElementById(`${id}_level`);

        change(level, typed);

        await vi.waitFor(() => expect(config.settingsMap[id].value.level).toBe(saved));
        expect(level.value).toBe(String(saved));
    });

    test('emptied keeps the stored level instead of saving +0', async () => {
        const [id] = gear;
        config.setSettingValue(id, { ...config.settingsMap[id].value, level: 7 });
        await openPanel();
        const level = document.getElementById(`${id}_level`);

        change(level, '');

        await vi.waitFor(() => expect(level.value).toBe('7'));
        expect(config.settingsMap[id].value.level).toBe(7);
    });
});

describe('gear rows after a bulk write turns auto-detect off', () => {
    test('All Off puts the stored values back on screen', async () => {
        config.setSetting('enhanceSim_autoDetect', true);
        const [id] = gear;
        mocks.detected = { [id]: { enabled: true, level: 14 } };
        config.setSettingValue(id, { ...config.settingsMap[id].value, level: 3 });
        const panel = await openPanel();
        const level = document.getElementById(`${id}_level`);
        expect(level.value).toBe('14');

        buttonNamed('All Off', panel).click();

        await vi.waitFor(() => expect(level.value).toBe('3'));
        expect(config.settingsMap.enhanceSim_autoDetect.isTrue).toBe(false);
    });
});

describe('the bench while Pro rates use it', () => {
    test('ticking auto-detect neither shows nor saves detected gear, and the fields stay editable', async () => {
        const id = 'enhanceSim_gear_gloves';
        mocks.detected = { [id]: { enabled: true, level: 3 }, enhanceSim_enhancingLevel: 42 };
        config.setSetting('enhanceSim_proCustom', true);
        // A stored former default: shown as the pro value it stands for
        config.setSettingValue('enhanceSim_enhancingLevel', 140);
        const panel = await openPanel();
        const autoDetect = panel.querySelector('[data-setting-id="enhanceSim_autoDetect"] input[type="checkbox"]');
        const stored = () => [config.settingsMap[id].value, config.settingsMap.enhanceSim_enhancingLevel.value];
        const before = structuredClone(stored());

        autoDetect.click();

        await vi.waitFor(() => expect(config.settingsMap.enhanceSim_autoDetect.isTrue).toBe(true));
        expect(document.getElementById('enhanceSim_enhancingLevel').value).toBe('145');
        expect(document.getElementById(`${id}_level`).value).not.toBe('3');
        expect(panel.querySelector(`.toolasha-setting[data-setting-id="${id}"]`).style.pointerEvents).toBe('');
        expect(stored()).toEqual(before);

        // Switched off, auto-detect takes the display back and still saves nothing
        panel.querySelector('[data-setting-id="enhanceSim_proCustom"] input[type="checkbox"]').click();
        await vi.waitFor(() => expect(document.getElementById(`${id}_level`).value).toBe('3'));
        expect(stored()).toEqual(before);
    });
});

describe('a bench value typed in the panel', () => {
    const LEVEL = 'enhanceSim_enhancingLevel';
    const GLOVES = 'enhanceSim_gear_gloves';
    const bench = () => vi.importActual('../../utils/enhancement-config.js');
    const typeLevel = (typed) => () => change(document.getElementById(LEVEL), String(typed));
    const pickEnchanted12 = () => {
        change(document.getElementById(`${GLOVES}_tier`), '');
        change(document.getElementById(`${GLOVES}_level`), '12');
    };

    test.each([
        ['140 on Pro', true, LEVEL, typeLevel(140), 140, 145],
        ['Enchanted +12 on Pro', true, GLOVES, pickEnchanted12, 'gloves', null],
        ['145 on Yours', false, LEVEL, typeLevel(145), 145, 42],
    ])('%s is used and shown until Reset', async (_name, pro, id, edit, typedResult, resetResult) => {
        const { getProRatesParams, getEnhancingParams, resetDetectedSettingsCache } = await bench();
        mocks.skills = [{ skillHrid: '/skills/enhancing', level: 42 }];
        config.setSetting('enhanceSim_proCustom', pro);
        config.setSetting('enhanceSim_autoDetect', false);
        config.setSettingValue(id, id === LEVEL ? 140 : { enabled: true, level: 12 });
        const used = () => {
            const params = pro ? getProRatesParams() : getEnhancingParams();
            if (id === LEVEL) return params.enhancingLevel - params.detectedTeaBonus;
            return params.slotBreakdown.find((slot) => /Gloves/.test(slot.name))?.name;
        };
        await openPanel();
        resetDetectedSettingsCache();
        // Read once before the edit, so a figure kept from before it would show
        used();

        edit();

        const wanted = typedResult === 'gloves' ? 'Enchanted Gloves' : typedResult;
        await vi.waitFor(() => expect(config.settingsMap[id].typed).toBe(true));
        await vi.waitFor(() => expect(used()).toBe(wanted));
        // Stored with the value, and what the panel shows when it is drawn again
        await config.loadSettings();
        expect(config.settingsMap[id].typed).toBe(true);
        settingsUI.cleanupDOM();
        await openPanel();
        if (id === LEVEL) expect(document.getElementById(LEVEL).value).toBe(String(typedResult));
        else {
            expect(document.getElementById(`${GLOVES}_tier`).value).toBe('');
            expect(document.getElementById(`${GLOVES}_level`).value).toBe('12');
        }

        buttonNamed('Reset to pro defaults').click();

        await vi.waitFor(() => expect(config.settingsMap[id].typed).toBeUndefined());
        await vi.waitFor(() => expect(used()).toBe(resetResult ?? "Explorer's Gloves \u2605"));
        if (id === LEVEL) expect(document.getElementById(LEVEL).value).toBe('145');
        mocks.skills = undefined;
    });
});

describe('detected ticks after All Off', () => {
    test('show the stored values once auto-detect is off', async () => {
        const ids = ['enhanceSim_achievement', 'enhanceSim_blessedTea'];
        mocks.detected = Object.fromEntries(ids.map((id) => [id, true]));
        config.setSetting('enhanceSim_autoDetect', true);
        const panel = await openPanel();
        const boxes = ids.map((id) => panel.querySelector(`[data-setting-id="${id}"] input[type="checkbox"]`));
        expect(boxes.map((box) => box.checked)).toEqual([true, true]);

        buttonNamed('All Off', panel).click();

        await vi.waitFor(() => expect(config.settingsMap.enhanceSim_autoDetect.isTrue).toBe(false));
        await vi.waitFor(() =>
            expect(boxes.map((box) => box.checked)).toEqual(ids.map((id) => config.settingsMap[id].isTrue))
        );
    });
});

describe('the gift line', () => {
    test('is the last child of the card, and a search leaves it in place', async () => {
        const panel = await openPanel();
        const card = panel.querySelector('#toolasha-settings-content');
        const line = card.lastElementChild;
        expect(line.className).toBe('toolasha-gift-line');
        expect(buttonNamed('Send a Gift', line)).toBeTruthy();

        const search = panel.querySelector('.toolasha-search-input');
        search.value = 'zzz nothing matches this';
        search.dispatchEvent(new Event('input'));
        await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 20));

        expect(card.lastElementChild).toBe(line);
        expect(line.style.display).toBe('flex');
    });
});

describe('search over a folded group', () => {
    test('a match is shown, and the fold comes back when the search is cleared', async () => {
        settingsUI.panelStateReady = Promise.resolve();
        settingsUI.collapsedGroups = new Set(['general']);
        const panel = await openPanel();
        const group = panel.querySelector('.toolasha-settings-group[data-group="general"]');
        const label = group.querySelector('.toolasha-setting-label').firstChild.textContent;
        expect(group.classList.contains('collapsed')).toBe(true);

        const search = panel.querySelector('.toolasha-search-input');
        search.value = label;
        search.dispatchEvent(new Event('input'));
        await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 20));

        expect(group.classList.contains('collapsed')).toBe(false);
        panel.querySelector('.toolasha-search-clear').click();
        expect(group.classList.contains('collapsed')).toBe(true);
        expect(settingsUI.collapsedGroups.has('general')).toBe(true);
    });
});

describe('custom price overrides editor', () => {
    async function openEditor() {
        const panel = await openPanel();
        panel.querySelector('.toolasha-custom-price-edit-btn').click();
        await vi.waitFor(() => expect(document.querySelector('.toolasha-cpo-close-btn')).not.toBeNull());
        return document.querySelector('.toolasha-cpo-close-btn').parentElement.parentElement;
    }

    test('a negative price is put back, not saved', async () => {
        mocks.overrides = { '/items/cheese:0': { buy: 10 } };
        const editor = await openEditor();
        const [buy] = editor.querySelectorAll('input[placeholder="--"]');

        change(buy, '-5');
        expect(buy.value).toBe('10');
        buttonNamed('Save', editor).click();

        await vi.waitFor(() => expect(editor.isConnected).toBe(false));
        expect(mocks.overrides['/items/cheese:0'].buy).toBe(10);
    });

    test('text the box cannot read does not clear the price', async () => {
        mocks.overrides = { '/items/cheese:0': { buy: 10 } };
        const editor = await openEditor();
        const [buy] = editor.querySelectorAll('input[placeholder="--"]');
        // What a browser reports for "1,5" in a number box
        Object.defineProperty(buy, 'validity', { value: { badInput: true } });

        change(buy, '');
        buttonNamed('Save', editor).click();

        await vi.waitFor(() => expect(editor.isConnected).toBe(false));
        expect(mocks.overrides['/items/cheese:0'].buy).toBe(10);
    });
});

describe('a text setting holding a character reference', () => {
    test('is shown as stored', async () => {
        const id = Object.values(settingsGroups)
            .flatMap((group) => Object.entries(group.settings))
            .find(([, def]) => def.type === 'password')[0];
        config.setSettingValue(id, 'a&quot;b&amp;c');
        await openPanel();

        expect(document.getElementById(id).value).toBe('a&quot;b&amp;c');
    });
});

describe('the gist box listener', () => {
    test('does not pile up across panel rebuilds, and goes with the panel', async () => {
        for (let i = 0; i < 3; i++) await openPanel();
        expect(mocks.linkListeners.size).toBe(1);

        settingsUI.cleanupDOM();
        expect(mocks.linkListeners.size).toBe(0);
    });
});

describe('copying settings from another character', () => {
    const entry = (id, isTrue) => ({ [id]: { id, isTrue } });

    test.each([
        ['an iron cow pulling from a market character', true, false],
        ['a market character pulling from an iron cow', false, true],
    ])('%s keeps its own mode and the held settings', async (_name, mine, theirs) => {
        mocks.store.set(OWN, { ...entry('ironCow_enabled', mine), ...entry('market_showOrderTotals', !mine) });
        mocks.store.set(COW, { ...entry('ironCow_enabled', theirs), ...entry('market_showOrderTotals', !theirs) });
        await config.loadSettings();

        await config.copySettingsFromCharacter('bob', IRON_COW_SETTINGS);
        await settingsStorage.whenSaved();

        expect(mocks.store.get(OWN).ironCow_enabled.isTrue).toBe(mine);
        expect(mocks.store.get(OWN).market_showOrderTotals.isTrue).toBe(!mine);
    });
});

describe('copying to or from a character with nothing stored', () => {
    const held = (map) => [map?.ironCow_enabled?.isTrue, map?.market_showOrderTotals?.isTrue];

    test('push and pull leave the mode off and the held settings at their defaults, not missing', async () => {
        const fallback = Object.values(settingsGroups).find((group) => group.settings.market_showOrderTotals).settings
            .market_showOrderTotals.default;
        const cow = { ironCow_enabled: { id: 'ironCow_enabled', isTrue: true } };
        cow.market_showOrderTotals = { id: 'market_showOrderTotals', isTrue: !fallback };

        await settingsStorage.syncSettingsToAllCharacters(cow, ['bob'], IRON_COW_SETTINGS);
        expect(held(mocks.store.get(COW))).toEqual([false, fallback]);

        mocks.store.set(COW, cow);
        mocks.store.delete(OWN);
        await config.copySettingsFromCharacter('bob', IRON_COW_SETTINGS);
        expect(held(mocks.store.get(OWN))).toEqual([false, fallback]);
    });

    beforeEach(() => {
        mocks.store.set('known_character_ids', [
            { id: 'alice', name: 'Alice' },
            { id: 'bob', name: 'Bob' },
        ]);
        mocks.store.delete(COW);
    });
});

describe('copying to a character with an older map', () => {
    test('leaves the ids it lacks missing, with no choice stamped on them', async () => {
        const lacked = [
            'market_enhanceProfitPerHour',
            'labyrinthMissingSuppliesButton',
            'market_showQueueLength',
            'networth_abilityBooksAsInventory',
        ];
        const whole = structuredClone(config.settingsMap);
        const older = structuredClone(whole);
        for (const id of lacked) delete older[id];
        older.ironCow_enabled = { id: 'ironCow_enabled', isTrue: true };
        mocks.store.set(COW, older);
        mocks.store.set('known_character_ids', [{ id: 'bob', name: 'Bob' }]);

        await settingsStorage.syncSettingsToAllCharacters(whole, ['bob'], new Set([...IRON_COW_SETTINGS, ...lacked]));

        const map = mocks.store.get(COW);
        const stamps = mocks.store.get(`settings_changedAt_${COW}`) ?? {};
        expect(lacked.filter((id) => map[id] || stamps[id])).toEqual([]);
    });
});

describe('copying settings to another character', () => {
    async function copyToAll() {
        const panel = await openPanel();
        buttonNamed('Copy Settings to All Characters', panel).click();
        await vi.waitFor(() => expect(document.querySelector('.toolasha-copy-settings-dialog')).not.toBeNull());
        buttonNamed('Copy Settings', document.querySelector('.toolasha-copy-settings-dialog')).click();
        await vi.waitFor(() => expect(globalThis.alert).toHaveBeenCalled());
    }

    beforeEach(() => {
        mocks.store.set('known_character_ids', [
            { id: 'alice', name: 'Alice' },
            { id: 'bob', name: 'Bob' },
        ]);
    });

    test('an iron cow keeps its mode and the settings the mode holds off', async () => {
        config.setSetting('market_showOrderTotals', true);
        config.setSetting('chatCommands', false);
        mocks.store.set(COW, {
            ironCow_enabled: { id: 'ironCow_enabled', isTrue: true },
            market_showOrderTotals: { id: 'market_showOrderTotals', isTrue: false },
        });

        await copyToAll();

        const map = mocks.store.get(COW);
        expect(map.ironCow_enabled.isTrue).toBe(true);
        expect(map.market_showOrderTotals.isTrue).toBe(false);
        expect(map.chatCommands.isTrue).toBe(false);
    });

    test('an iron cow source neither switches the mode on nor carries what it holds off', async () => {
        config.setSetting('ironCow_enabled', true);
        config.setSetting('market_showOrderTotals', false);
        mocks.store.set(COW, {
            ironCow_enabled: { id: 'ironCow_enabled', isTrue: false },
            market_showOrderTotals: { id: 'market_showOrderTotals', isTrue: true },
        });

        await copyToAll();

        expect(mocks.store.get(COW).ironCow_enabled.isTrue).toBe(false);
        expect(mocks.store.get(COW).market_showOrderTotals.isTrue).toBe(true);
        expect(mocks.store.get(OWN).ironCow_enabled.isTrue).toBe(true);
    });
});
