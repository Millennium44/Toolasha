/** @vitest-environment happy-dom */

/**
 * The best saved loadout line in a skilling trial's sign-up window. The gear is resolved by the real
 * `getLoadoutEquipmentBuffs` and loadout store over the measured figures in the wire fixture. The window itself
 * is constructed: how the game names its trial and builds its picker has not been read in a browser.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import guildTrialBestLoadout, {
    TRIAL_TIER_SECONDS,
    expectedTrialWork,
    reachedTier,
    trialLoadoutStats,
    winnerStretches,
} from './guild-trial-best-loadout.js';
import labyrinthClearRate from '../combat/labyrinth-clear-rate.js';
import loadoutSnapshot from '../combat/loadout-snapshot.js';
import { memberTierRates } from '../combat-sim/guild-trial-assign.js';
import { trialFromHrid } from './guild-trials-math.js';
import { FOREIGN_CYCLE_REASON } from './guild-trial-history.js';
import { trialResultsHistory, trialResultsOf } from './guild-trial-results.js';
import { archiveCycle, emptyRecord, recordServerTiers, tileKey } from './guild-trials-store.js';
import { settingsGroups } from '../../core/settings-schema.js';
import {
    BUFF_MAPS,
    BUILDING_DETAIL_MAP,
    FORAGING_LEVEL,
    GARDEN_HRID,
    GARDEN_LEVEL,
    ITEM_DETAILS,
    TRIAL_ACTION_MS,
    TRIAL_DOUBLE_CHANCE,
    TRIAL_END_SECONDS,
    TRIAL_TIERS,
    loadoutPieces,
} from '../../__fixtures__/wire/skilling-trial-loadouts.js';
import { ENHANCEMENT_TABLE } from '../../__fixtures__/wire/enhancement-scaling.js';

const game = vi.hoisted(() => ({
    settings: {},
    listeners: {},
    events: {},
    modal: null,
    character: 7,
    characterData: null,
    clientData: null,
    buildings: {},
    worn: [],
    meta: null,
    lab: true,
    buildingsKnown: true,
    metaChanged: null,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => (key in game.settings ? game.settings[key] : (fallback ?? true)),
        getSettingValue: (key, fallback) => fallback,
        setSettingValue: () => {},
        onSettingChange: (key, callback) => {
            game.listeners[key] = callback;
            return () => delete game.listeners[key];
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (id, className, callback) => {
            if (id === 'GuildTrialBestLoadout') game.modal = callback;
            return () => (game.modal = null);
        },
        register: () => () => {},
        onReady: () => () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        get characterData() {
            return game.characterData;
        },
        isCharacterSwitching: false,
        getCurrentCharacterId: () => game.character,
        getCurrentCharacterName: () => null,
        getCurrentCharacterGameMode: () => 'standard',
        getSkills: () => [
            { skillHrid: '/skills/foraging', level: 109 },
            { skillHrid: '/skills/cooking', level: 109 },
        ],
        getInitClientData: () => game.clientData,
        getGuildBuildingLevel: (hrid) => game.buildings[hrid] || 0,
        isGuildBuildingMapKnown: () => game.buildingsKnown,
        getEquipment: () => new Map(game.worn.map((item) => [item.itemLocationHrid, item])),
        getInventory: () => [],
        getCharacterTalismans: () => [],
        getSlottedTalismans: () => [],
        noteLoadoutsChanged: () => {},
        on: (event, callback) => (game.events[event] = callback),
        off: (event) => delete game.events[event],
    },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    labyrinthClearRate: () => (game.lab ? labyrinthClearRate : null),
    loadoutSnapshot: () => loadoutSnapshot,
    guildXpTracker: () => ({
        getMemberMeta: () => game.meta,
        getCurrentWeekStartAt: () => '2026-12-27T00:00:00Z',
        onMetaChanged: (callback) => {
            game.metaChanged = callback;
            return () => (game.metaChanged = null);
        },
    }),
}));

const CHEF = { body: 'fixture_chef_top' };
const FORAGER = { body: 'fixture_forager_top' };

/** Save loadouts into the store and the server's map; `[id, name, pieces, actionType]` */
function save(...rows) {
    loadoutSnapshot.snapshots = {};
    const map = {};
    rows.forEach(([id, name, pieces, actionTypeHrid = '/action_types/foraging'], ordinal) => {
        loadoutSnapshot.snapshots[id] = {
            id: String(id),
            name,
            actionTypeHrid,
            ordinal,
            useExactEnhancement: true,
            equipment: loadoutPieces(pieces),
        };
        map[id] = { name };
    });
    game.characterData.characterLoadoutMap = map;
}

/**
 * The window as read off the test server on 2026-12-27: the trial and the pick are state of a class component 16
 * above the modal, and the picker is a controlled select of number values. The fibers between are stand-ins.
 * @returns {{modal: Element, picker: Element}}
 */
function openWindow({
    trial = '/guild_skilling/foraging',
    picked = 101,
    picker = true,
    held = undefined,
    above = {},
} = {}) {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    root.id = 'root';
    const modal = document.createElement('div');
    modal.className = 'GuildPanel_signupModal__x';
    const select = document.createElement('select');
    const members = document.createElement('div');
    members.className = 'GuildPanel_memberList__x';
    const buttons = document.createElement('div');
    buttons.className = 'GuildPanel_buttonsContainer__x';
    modal.append(...(picker ? [select] : []), members, buttons);
    root.append(modal);
    document.body.append(root);

    const options = Object.keys(game.characterData?.characterLoadoutMap || {}).map((id) => ({
        props: { value: Number(id) },
    }));
    const pickerFiber = picker
        ? {
              memoizedProps: { value: picked, onChange() {}, children: [{ props: { value: 0 } }, options] },
              child: { stateNode: select, memoizedProps: {} },
          }
        : null;
    const modalFiber = { stateNode: modal, memoizedProps: {}, child: pickerFiber };
    const state = trial ? { selectedTrialHrid: trial, signupLoadoutId: held, trialLoadoutPrefs: {} } : {};
    let top = modalFiber;
    for (let hops = 1; hops <= 16; hops++) {
        const fiber = { memoizedProps: hops === 3 ? above : {}, child: top };
        if (hops === 16) fiber.stateNode = { state };
        top.return = fiber;
        top = fiber;
    }
    root._reactRootContainer = { current: top };
    game.fiber = pickerFiber;
    return { modal, picker: select };
}

function open(options) {
    const view = openWindow(options);
    guildTrialBestLoadout.initialize();
    return view;
}

const line = () => document.querySelector('.mwi-trial-best-loadout');
const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));

/** The trials record after these cycles, made by the store's own writers; `[trial name, tier, done]` per tile */
function recordOf(cycles, { guildName = 'Ours' } = {}) {
    let record = emptyRecord(Date.parse('2026-11-01T00:00:00Z'), { guildName });
    cycles.forEach((tiles, index) => {
        const at = Date.parse('2026-11-01T00:00:00Z') + index * 3600_000;
        for (const [skill, tier, done = true] of tiles) {
            const { name, kind } = trialFromHrid(`/guild_skilling/${skill.toLowerCase()}`);
            const create = { name, kind };
            record = recordServerTiers(record, tileKey(create), { bankedTier: tier, done, at, create });
        }
        record = archiveCycle(record, 'an earlier cycle of this week', at, { cycleFrom: at });
    });
    return record;
}
const historyOf = (record) => trialResultsHistory(trialResultsOf(record));
const held = (cycles) => () => historyOf(recordOf(cycles));

/** A tool of efficiency against a tool of Challenge Success: the first leads early, the second late */
function lateWinner() {
    game.clientData.itemDetailMap = {
        ...ITEM_DETAILS,
        '/items/plain_tool': { equipmentDetail: { noncombatStats: { foragingEfficiency: 0.3 } } },
        '/items/lucky_tool': { equipmentDetail: { noncombatStats: { foragingChallengeSuccess: 0.6 } } },
    };
    save([101, 'Plain', { body: null, tool: 'plain_tool' }], [102, 'Lucky', { body: null, tool: 'lucky_tool' }]);
}

beforeEach(() => {
    game.settings = {};
    game.character = 7;
    game.lab = true;
    game.buildingsKnown = true;
    game.meta = null;
    game.worn = [];
    game.buildings = { [GARDEN_HRID]: GARDEN_LEVEL };
    game.clientData = {
        itemDetailMap: ITEM_DETAILS,
        enhancementLevelTotalBonusMultiplierTable: ENHANCEMENT_TABLE,
        guildBuildingDetailMap: BUILDING_DETAIL_MAP,
    };
    game.characterData = { ...BUFF_MAPS };
    globalThis.__TRIAL_MAXING__ = {};
    loadoutSnapshot.snapshotsReady = true;
    save([101, 'Chef kit', CHEF], [102, 'Forager kit', FORAGER]);
});

afterEach(() => {
    guildTrialBestLoadout.cleanup();
    delete globalThis.__TRIAL_MAXING__;
    document.body.innerHTML = '';
});

describe('the measured trial', () => {
    test.each([
        [101, 0.74, 241],
        [102, 0.94, 269],
    ])('loadout %i reproduces the game figures, without teas', (id, efficiency, progress) => {
        const stats = trialLoadoutStats(id, 'foraging');
        expect(stats.effectiveLevel).toBe(139);
        expect(stats.efficiency).toBeCloseTo(efficiency, 10);
        expect(Math.floor(stats.workPower)).toBe(progress);
        expect(stats.actionMs).toBe(TRIAL_ACTION_MS);
        expect(stats.doubleChance).toBeCloseTo(TRIAL_DOUBLE_CHANCE, 10);
    });

    test('gives the 21 success rates the game stated', () => {
        const stats = trialLoadoutStats(102, 'foraging');
        const rates = memberTierRates(stats);
        TRIAL_TIERS.forEach(([, , , success], index) => {
            const got = (rates[index + 1] * stats.actionSeconds) / (269 * (1 + stats.doubleChance));
            expect(got, `tier ${index + 1}`).toBeCloseTo(success, 3);
        });
    });

    test('weighs each tier by the seconds it took', () => {
        const ends = [...TRIAL_TIERS.slice(1).map((tier) => tier[0]), TRIAL_END_SECONDS];
        expect([...TRIAL_TIER_SECONDS]).toEqual(TRIAL_TIERS.map(([start], index) => ends[index] - start));
    });

    test('the skill level is the plain one without the building table or level', () => {
        game.buildings = {};
        expect(trialLoadoutStats(101, 'foraging').effectiveLevel).toBe(FORAGING_LEVEL);
        delete game.clientData.guildBuildingDetailMap;
        expect(trialLoadoutStats(101, 'foraging').effectiveLevel).toBe(FORAGING_LEVEL);
    });

    test('a non-gathering skill gets no gathering double chance', () => {
        game.characterData.communityActionTypeBuffsMap = {
            '/action_types/cooking': [{ typeHrid: '/buff_types/gathering', flatBoost: 0.3 }],
        };
        expect(trialLoadoutStats(101, 'cooking').doubleChance).toBe(0);
    });

    test('success is Challenge Success alone, not the gear stat the labyrinth also counts', () => {
        game.clientData.itemDetailMap = {
            ...ITEM_DETAILS,
            '/items/fixture_gloves': { equipmentDetail: { noncombatStats: { foragingSuccess: 0.1 } } },
        };
        expect(trialLoadoutStats(102, 'foraging').successBonus).toBeCloseTo(0.6792, 10);
    });

    test('a loadout with every slot blank wears what is worn', () => {
        save([101, 'Nothing saved', { body: null, tool: null }]);
        loadoutSnapshot.snapshots[101].equipment = [];
        game.worn = loadoutPieces(FORAGER);
        expect(trialLoadoutStats(101, 'foraging').efficiency).toBeCloseTo(0.94, 10);
    });

    test('a blank slot keeps the worn piece', () => {
        save([101, 'Blank body', { body: null }]);
        game.worn = loadoutPieces(FORAGER).filter((item) => item.itemLocationHrid === '/item_locations/body');
        expect(trialLoadoutStats(101, 'foraging').efficiency).toBeCloseTo(0.94, 10);
        game.worn = [];
        expect(trialLoadoutStats(101, 'foraging').efficiency).toBeCloseTo(0.74, 10);
    });
});

describe('the line in the sign-up window', () => {
    test('says how much more the best does than the picked one, under the picker, with a ranked hover', () => {
        const { picker } = open({ picked: 101 });
        // floor(139 x 1.94) / floor(139 x 1.74)
        expect(line().textContent).toBe('Forager kit does 12% more work than Chef kit');
        expect(picker.nextElementSibling).toBe(line());
        expect(line().title).toContain('1. Forager kit: best\n2. Chef kit: 10');
        expect(line().title).toContain('(picked)');
        expect(line().title).toContain(
            'Teas do not count. House, shrine, achievement and community bonuses are included.'
        );
    });

    test('takes the whole window when a part of it carries the same class prefix', () => {
        const { modal } = openWindow();
        const part = document.createElement('div');
        part.className = 'GuildPanel_signupModalContent__x';
        modal.append(part);
        guildTrialBestLoadout.initialize();
        game.modal(part);
        expect(line()).not.toBeNull();
    });

    test('says the picked one is best, also within half a percent', () => {
        open({ picked: 102 });
        expect(line().textContent).toBe('Best saved loadout for this trial: Forager kit (picked)');
        guildTrialBestLoadout.cleanup();
        save([101, 'Twin', FORAGER], [102, 'Twin', FORAGER]);
        open({ picked: 102 });
        expect(line().textContent).toBe('Best saved loadout for this trial: Twin (picked)');
        expect(line().title).toContain('2. Twin: same (picked)');
    });

    test('lists three, with All Skills counted and combat left out', () => {
        save(
            [101, 'Chef kit', CHEF],
            [102, 'Forager kit', FORAGER],
            [103, 'Anything', { body: 'fixture_forager_top', tool: null }, ''],
            [104, 'Fighter', FORAGER, '/action_types/combat'],
            [105, 'Cook', FORAGER, '/action_types/cooking']
        );
        open({ picked: 0 });
        expect(line().textContent).toBe('Best saved loadout for this trial: Forager kit');
        expect(line().title.split('\n\n')[0].split('\n')).toHaveLength(3);
        expect(line().title).not.toMatch(/Fighter|Cook:/);
    });

    test('success gear can win on the late tiers alone, with a name shown as text', () => {
        lateWinner();
        loadoutSnapshot.snapshots[102].name = '<b>Lucky</b>';
        const [plain, lucky] = [101, 102].map((id) => trialLoadoutStats(id, 'foraging'));
        expect(memberTierRates(plain)[1]).toBeGreaterThan(memberTierRates(lucky)[1]);
        expect(expectedTrialWork(lucky)).toBeGreaterThan(expectedTrialWork(plain));
        guildTrialBestLoadout.initialize(held([[['Foraging', 20]]]));
        game.modal(openWindow({ picked: 101 }).modal);
        expect(line().textContent).toMatch(/^<b>Lucky<\/b> does \d+% more work than Plain$/);
        expect(line().querySelector('b')).toBeNull();
    });

    test('names both when the winner depends on how far the guild gets and that is not known', () => {
        lateWinner();
        open({ picked: 101 });
        const upTo = Number(line().textContent.match(/^Plain up to tier (\d+), Lucky beyond$/)[1]);
        const [plain, lucky] = [101, 102].map((id) => trialLoadoutStats(id, 'foraging'));
        expect(expectedTrialWork(plain, upTo) * 1.005).toBeGreaterThan(expectedTrialWork(lucky, upTo));
        expect(expectedTrialWork(lucky, upTo + 1)).toBeGreaterThan(expectedTrialWork(plain, upTo + 1) * 1.005);
        expect(line().title).toContain('How far your guild gets is not known yet.');
    });

    /** Rows of plain figures: `[efficiency, success bonus]` each */
    const figures = (level, ...rows) =>
        rows.map(([efficiency, successBonus], index) => ({
            id: String(index),
            name: 'ABC'[index],
            stats: {
                effectiveLevel: level,
                successBonus,
                efficiency,
                workPower: level * (1 + efficiency),
                actionMs: 10000,
                actionSeconds: 10,
                doubleChance: 0,
            },
        }));

    test('names a loadout that wins only in the middle tiers', () => {
        const rows = figures(100, [0.95, 0.2], [0.2, 0.75], [0.7, 0.35]);
        const stretches = winnerStretches(rows);
        expect(stretches.map(({ row }) => row.name)).toEqual(['A', 'C', 'B']);
        expect(stretches.at(-1).upTo).toBe(21);
        for (const { row, upTo } of stretches) {
            const top = Math.max(...rows.map((other) => expectedTrialWork(other.stats, upTo)));
            expect(expectedTrialWork(row.stats, upTo) * 1.005).toBeGreaterThan(top);
        }
    });

    test('a loadout that loses the middle and wins again is named twice, not as another one', () => {
        const stretches = winnerStretches(figures(20, [0.1, 0.35], [0, 0.4]));
        expect(stretches.map(({ row }) => row.name)).toEqual(['A', 'B', 'A']);
    });

    test('a trial nobody worked on is not where the guild stopped', () => {
        expect(reachedTier(held([[['Foraging', 9]], [['Foraging', 0]]])(), '/guild_skilling/foraging')).toEqual({
            tier: 9,
            last: true,
        });
        expect(reachedTier(held([[['Foraging', 0]]])(), '/guild_skilling/foraging')).toBeNull();
    });

    test('counts to the tier after the last one this trial finished on', () => {
        lateWinner();
        guildTrialBestLoadout.initialize(held([[['Foraging', 1]], [['Cooking', 20]]]));
        game.modal(openWindow({ picked: 101 }).modal);
        expect(line().textContent).toBe('Best saved loadout for this trial: Plain (picked)');
        expect(line().title).toContain('Counted up to tier 2, where your guild stopped last time.');
        expect(line().title).toContain('\nLucky does the most up to tier 21.');
    });

    test('says which loadout would do the most were the guild to stop at half that tier', () => {
        lateWinner();
        guildTrialBestLoadout.initialize(held([[['Foraging', 2]]]));
        game.modal(openWindow({ picked: 0 }).modal);
        expect(line().textContent).toBe('Best saved loadout for this trial: Lucky');
        expect(line().title).toContain('\nPlain does the most up to tier 1.');
    });

    test('a changed sign-up redraws a frame later', async () => {
        game.meta = {
            signupWeekStartAt: '2026-12-27T00:00:00Z',
            signedUpSkillingTrialHrid: '/guild_skilling/foraging',
            signedUpSkillingLoadoutID: 101,
        };
        open({ picker: false });
        await frame();
        await frame();
        game.meta.signedUpSkillingLoadoutID = 102;
        game.metaChanged();
        await frame();
        expect(line().textContent).toBe('Best saved loadout for this trial: Forager kit (picked)');
    });

    test('takes the median of the other skilling trials, and says so', () => {
        lateWinner();
        guildTrialBestLoadout.initialize(
            held([
                [['Cooking', 4]],
                [
                    ['Milking', 8],
                    ['Brewing', 5],
                ],
            ])
        );
        game.modal(openWindow().modal);
        expect(line().title).toContain("Counted up to tier 6, about where your guild's skilling trials stop.");
    });

    test('takes the newest tier the history table has for this trial', () => {
        const at = (cycles) => reachedTier(held(cycles)(), '/guild_skilling/foraging');
        expect(at([[['Foraging', 9]], [['Foraging', 12]]])).toEqual({ tier: 12, last: true });
        // The table shows a cycle whose card never said it finished, so it counts here too
        expect(at([[['Foraging', 9]], [['Foraging', 11, false]]])).toEqual({ tier: 11, last: true });
        expect(at([[['Foraging', 9]], [['Cooking', 3]]])).toEqual({ tier: 9, last: true });
        expect(at([])).toBeNull();
        expect(reachedTier(null, '/guild_skilling/foraging')).toBeNull();
        // A week put away as another guild's
        const record = recordOf([[['Foraging', 9]]]);
        record.trialResults = [];
        record.history[0] = { ...record.history[0], reason: FOREIGN_CYCLE_REASON };
        expect(reachedTier(historyOf(record), '/guild_skilling/foraging')).toBeNull();
    });

    test('ranks a picked loadout of another skill or of combat, so it is not called best over a stronger one', () => {
        for (const actionType of ['/action_types/cooking', '/action_types/combat']) {
            save([101, 'Chef kit', CHEF], [102, 'Elsewhere', FORAGER, actionType]);
            open({ picked: 102 });
            expect(line().textContent).toBe('Best saved loadout for this trial: Elsewhere (picked)');
            expect(line().title).toContain('1. Elsewhere: best (picked)\n2. Chef kit: 10.');
            guildTrialBestLoadout.cleanup();
        }
    });

    test('uses one equality test and says less in the hover; same names are told apart', () => {
        save([101, 'Kit', CHEF], [102, 'Kit', FORAGER]);
        open({ picked: 101 });
        expect(line().textContent).toMatch(/^Another loadout named Kit does 12% more work than the picked one$/);
        expect(line().title).toMatch(/2\. Kit: 10\.\d% less \(picked\)/);
    });

    test('a pick in a controlled select redraws a frame later, though no attribute changes', async () => {
        const { picker } = open({ picked: 101 });
        // Let the redraw the first drawing asked for pass, or it would pick the new value up
        await frame();
        await frame();
        game.fiber.memoizedProps.value = 102;
        picker.dispatchEvent(new Event('change', { bubbles: true }));
        await frame();
        expect(line().textContent).toBe('Best saved loadout for this trial: Forager kit (picked)');
    });

    test('redraws once a frame, and a hidden page waits until it is shown', async () => {
        open({ picked: 101 });
        const draw = vi.spyOn(guildTrialBestLoadout, '_draw');
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        game.events.items_updated();
        game.events.buffs_updated();
        await frame();
        expect(draw).not.toHaveBeenCalled();
        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event('visibilitychange'));
        game.events.items_updated();
        await frame();
        await frame();
        expect(draw).toHaveBeenCalledTimes(1);
        game.events.items_updated();
        guildTrialBestLoadout.cleanup();
        await frame();
        expect(draw).toHaveBeenCalledTimes(1);
        draw.mockRestore();
        hidden.mockRestore();
    });

    test('with loadout reading off it neither subscribes to the store nor draws', () => {
        game.settings.loadoutSnapshot = false;
        const onUpdate = vi.spyOn(loadoutSnapshot, 'onUpdate');
        open();
        expect(onUpdate).not.toHaveBeenCalled();
        expect(line()).toBeNull();
        onUpdate.mockRestore();
    });

    test('without a picker it takes the sign-up for this trial, above the buttons', () => {
        game.meta = {
            signupWeekStartAt: '2026-12-27T00:00:00Z',
            signedUpSkillingTrialHrid: '/guild_skilling/foraging',
            signedUpSkillingLoadoutID: 102,
        };
        const { modal } = open({ picker: false });
        expect(line().textContent).toBe('Best saved loadout for this trial: Forager kit (picked)');
        expect(line().nextElementSibling).toBe(modal.querySelector('[class*="buttonsContainer"]'));
        guildTrialBestLoadout.cleanup();
        game.meta.signedUpSkillingTrialHrid = '/guild_skilling/cooking';
        open({ picker: false });
        expect(line().textContent).toBe('Best saved loadout for this trial: Forager kit');
    });

    test('reads no other trial-named prop on the way up', () => {
        open({ above: { trialHrid: '/guild_combat/hedgehog' } });
        expect(line()).not.toBeNull();
        guildTrialBestLoadout.cleanup();
        open({ trial: null, above: { trialHrid: '/guild_skilling/foraging' } });
        expect(line()).toBeNull();
    });

    test("without a picker takes the window's own record of the pick", () => {
        open({ picker: false, held: 102 });
        expect(line().textContent).toBe('Best saved loadout for this trial: Forager kit (picked)');
    });

    test('takes the trial from a skill icon when nothing states it', () => {
        const { modal } = openWindow({ trial: null });
        modal.insertAdjacentHTML('afterbegin', '<svg><use href="/static/skills_sprite.abc.svg#foraging"></use></svg>');
        guildTrialBestLoadout.initialize();
        expect(line()).not.toBeNull();
    });

    test.each([
        ['a combat trial', () => ({ trial: '/guild_combat/hedgehog' })],
        ['an unknown trial', () => ({ trial: null })],
        ['no TrialMaxxing', () => void delete globalThis.__TRIAL_MAXING__],
        ['the setting off', () => void (game.settings.guildTrialBestLoadout = false)],
        ['no saved loadout for the skill', () => void save([101, 'Cook', CHEF, '/action_types/cooking'])],
        ['loadouts not loaded', () => void delete game.characterData.characterLoadoutMap],
        ['game data not loaded', () => void (game.clientData = null)],
        ['building levels not loaded', () => void (game.buildingsKnown = false)],
        ['no character', () => void (game.characterData = null)],
        ['the combat bundle absent', () => void (game.lab = false)],
    ])('draws nothing for %s', (_, arrange) => {
        open(arrange() || {});
        expect(line()).toBeNull();
    });

    test('draws nothing for loadouts left in the store from another character', () => {
        game.characterData.characterLoadoutMap = { 900: { name: 'Theirs' } };
        open();
        expect(line()).toBeNull();
    });

    test('is not rewritten when nothing changed, and follows gear, the setting and a new pick', async () => {
        open({ picked: 101 });
        const node = line();
        const writes = [];
        const observer = new MutationObserver((records) => writes.push(...records));
        observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
        game.events.items_updated();
        await frame();
        guildTrialBestLoadout.refresh();
        await frame();
        await frame();
        expect(writes).toEqual([]);
        observer.disconnect();

        game.fiber.memoizedProps.value = 102;
        game.events.items_updated();
        await frame();
        expect(line()).toBe(node);
        expect(node.textContent).toContain('(picked)');

        game.settings.guildTrialBestLoadout = false;
        game.listeners.guildTrialBestLoadout();
        await frame();
        expect(line()).toBeNull();
        game.settings.guildTrialBestLoadout = true;
        game.listeners.guildTrialBestLoadout();
        await frame();
        expect(line()).not.toBeNull();
    });

    test('follows the loadouts being saved again', async () => {
        open({ picked: 101 });
        save([101, 'Renamed', FORAGER], [102, 'Forager kit', CHEF]);
        loadoutSnapshot._emitUpdate();
        await frame();
        expect(line().textContent).toBe('Best saved loadout for this trial: Renamed (picked)');
    });

    test('says nothing while the loadouts are not read, never starts the store, and follows once they are', async () => {
        const initialize = vi.spyOn(loadoutSnapshot, 'initialize').mockResolvedValue();
        loadoutSnapshot.snapshotsReady = false;
        open();
        expect(line()).toBeNull();
        expect(initialize).not.toHaveBeenCalled();
        loadoutSnapshot.snapshotsReady = true;
        loadoutSnapshot._emitUpdate();
        await frame();
        expect(line()).not.toBeNull();
        initialize.mockRestore();
    });

    test('is taken down with the window and on cleanup', async () => {
        const { modal } = open();
        modal.remove();
        game.events.items_updated();
        await frame();
        expect(line()).toBeNull();
        guildTrialBestLoadout.cleanup();
        expect(game.events.items_updated).toBeUndefined();
        expect(game.listeners.guildTrialBestLoadout).toBeUndefined();
    });
});

describe('its setting', () => {
    test('is on by default, needs no prices and is offered only beside TrialMaxxing', () => {
        const setting = Object.values(settingsGroups)
            .map((group) => group.settings.guildTrialBestLoadout)
            .find(Boolean);
        expect(setting).toMatchObject({ default: true, requires: 'guildTrialsInfo' });
        expect(setting.needsPrices).toBeUndefined();
        expect(setting.hidden).toBe(false);
        delete globalThis.__TRIAL_MAXING__;
        expect(setting.hidden).toBe(true);
    });
});
