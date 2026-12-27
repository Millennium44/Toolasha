/** @vitest-environment happy-dom */

/**
 * A full Recommend run over a table mixing skilling and combat rooms, with the
 * searches mocked: every row has to end the run carrying its Rec badge, even
 * when the inputs change under the run (a lab loadout swap mid-search).
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const settings = vi.hoisted(() => ({ map: new Map() }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: vi.fn(() => true),
        setSetting: vi.fn(),
        getSettingValue: (key, fallback) => (settings.map.has(key) ? settings.map.get(key) : fallback),
        setSettingValue: (key, value) => settings.map.set(key, value),
        Z_NOTIFICATION: 10500,
        Z_FLOATING_PANEL: 10100,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: vi.fn(),
        register: vi.fn(),
        onReady: vi.fn((name, cb) => {
            cb();
            return () => {};
        }),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: vi.fn(),
        off: vi.fn(),
        getCurrentCharacterId: vi.fn(() => 'me'),
        getCurrentCharacterGameMode: vi.fn(() => 'standard'),
        getSkills: vi.fn(() => []),
        getInitClientData: vi.fn(() => null),
        getCommunityBuffLevel: () => 0,
        getCharacterGuildBuffLevel: () => 0,
        getInventory: () => null,
        characterData: null,
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,

    buildPlayerDTO: vi.fn(),
    buildGameDataPayload: vi.fn(),
    applyLoadoutSnapshotToDTO: vi.fn(),
    getCommunityBuffs: () => ({ mooPass: false, comExp: 0, comDrop: 0 }),
    getGuildBuffDetailMap: () => ({}),
    getLabyrinthMonsters: () => [],
    applyGuildBuffLevel: (buffs) => buffs,
}));
vi.mock('../combat-sim/combat-sim-runner.js', () => ({
    getMaxWorkers: vi.fn(() => 1),
    runLabyrinthSimulation: vi.fn(),
    runBlindBuffProbe: vi.fn(),
    runPlayerStatProbe: vi.fn(),
    cancelSimulation: vi.fn(),
}));
vi.mock('../../api/marketplace.js', () => ({ default: { isLoaded: () => false, getPrice: () => null } }));
vi.mock('./loadout-snapshot.js', () => ({
    default: {
        snapshots: {},
        snapshotsReady: true,
        whenReady: () => Promise.resolve(true),
        onUpdate: () => {},
        offUpdate: () => {},
        resolveEquipment: (snapshot) => snapshot?.equipment || [],
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, store, fallback = null) => fallback,
        getJSON: async (key, store, fallback = null) => fallback,
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
        setJSON: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));

const { default: panel } = await import('./labyrinth-clear-rate.js');

const SKILLS = ['/skills/milking', '/skills/foraging', '/skills/cooking'];
const MONSTERS = ['/monsters/pyre_hunter', '/monsters/frost_sniper', '/monsters/siren'];
const ALL = [...SKILLS, ...MONSTERS];

describe('Recommend run over skilling and combat rooms', () => {
    let fingerprint;

    const buildTable = () => {
        for (const hrid of ALL) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_skipThreshold_abc';
            cell.setAttribute('data-hrid', hrid);
            document.body.appendChild(cell);
        }
        vi.spyOn(panel, 'extractRoomHrid').mockImplementation((el) => el.getAttribute('data-hrid'));
        vi.spyOn(panel, 'getSkipThreshold').mockReturnValue(5);
        vi.spyOn(panel, 'getCombatSkipThreshold').mockReturnValue(5);
        vi.spyOn(panel, '_hasSkipSetting').mockReturnValue(true);
        vi.spyOn(panel, 'getEffectiveLevel').mockReturnValue(100);
        vi.spyOn(panel, 'computeSkillingClear').mockReturnValue({ clearChance: 0.5, expectedSeconds: 60 });
        vi.spyOn(panel, 'computeEnhancingClear').mockReturnValue({ clearChance: 0.5, expectedSeconds: 60 });
    };

    const badgedRooms = () =>
        [...document.querySelectorAll('.mwi-labyrinth-recommend')].map((badge) =>
            badge.closest('[data-hrid]').getAttribute('data-hrid')
        );

    /** The lab equips the next room's loadout: equipment_buffs_updated → invalidation */
    const inputsChange = (next) => {
        fingerprint = next;
        panel._invalidateIfInputsChanged();
    };

    beforeEach(() => {
        settings.map.clear();
        document.body.innerHTML = '';
        fingerprint = 'gear-a';
        vi.spyOn(panel, '_snapshotContentFingerprint').mockImplementation(() => fingerprint);
        vi.spyOn(panel, '_recommendSettingsFingerprint').mockReturnValue('settings');
        vi.spyOn(panel, '_clearPersistedCombatCache').mockImplementation(() => {});
    });

    afterEach(() => {
        panel.recommendations.clear();
        panel.recommendRunning = false;
        panel._settingsFingerprint = null;
        panel._snapshotFingerprint = null;
        document.body.innerHTML = '';
        settings.map.clear();
        vi.restoreAllMocks();
    });

    test('an input change mid-run leaves every row, skilling and combat, with its badge', async () => {
        buildTable();
        vi.spyOn(panel, 'findRecommendedThreshold').mockReturnValue(8);
        let searched = 0;
        vi.spyOn(panel, 'findRecommendedThresholdCombat').mockImplementation(async () => {
            // While the second combat room is being searched the inputs move,
            // and the table redraws its badges from whatever the map holds
            if (++searched === 2) {
                inputsChange('gear-b');
                panel.injectRecommendationBadges();
            }
            return 6;
        });

        await panel.runRecommendations();

        expect(badgedRooms().sort()).toEqual([...ALL].sort());
        for (const hrid of ALL) {
            expect(Number.isFinite(panel.recommendations.get(hrid)?.threshold)).toBe(true);
        }
    });

    test('a time run keeps every row through the same mid-run change', async () => {
        buildTable();
        vi.spyOn(panel, 'findRecommendedThresholdSeconds').mockResolvedValue({
            threshold: 8,
            seconds: 90,
            qualifies: true,
        });
        let searched = 0;
        vi.spyOn(panel, 'findRecommendedThresholdSecondsCombat').mockImplementation(async () => {
            if (++searched === 2) inputsChange('gear-b');
            return { threshold: 6, seconds: 200, qualifies: true };
        });

        await panel.runRecommendations('seconds');

        expect(badgedRooms().sort()).toEqual([...ALL].sort());
    });

    test('skilling rooms are searched again against the inputs that changed under the run', async () => {
        buildTable();
        let level = 8;
        vi.spyOn(panel, 'findRecommendedThreshold').mockImplementation(() => level);
        vi.spyOn(panel, 'findRecommendedThresholdCombat').mockImplementation(async (hrid) => {
            if (hrid === MONSTERS[1]) {
                level = 12;
                inputsChange('gear-b');
            }
            return 6;
        });

        await panel.runRecommendations();

        for (const hrid of SKILLS) expect(panel.recommendations.get(hrid).threshold).toBe(12);
        expect(panel._recommendInputsChangedMidRun).toBe(false);
    });

    test('combat rooms searched before a mid-run change are searched again, so no run mixes two sets of gear', async () => {
        buildTable();
        vi.spyOn(panel, 'findRecommendedThreshold').mockReturnValue(8);
        let gearLevel = 6;
        const calls = [];
        vi.spyOn(panel, 'findRecommendedThresholdCombat').mockImplementation(async (hrid) => {
            calls.push(hrid);
            const answer = gearLevel;
            // The gear changes while the second combat room is being searched
            if (calls.length === 2) {
                gearLevel = 9;
                inputsChange('gear-b');
            }
            return answer;
        });

        await panel.runRecommendations();

        for (const hrid of MONSTERS) expect(panel.recommendations.get(hrid).threshold).toBe(9);
        // The room searched wholly after the change is not searched twice
        expect(calls.filter((hrid) => hrid === MONSTERS[2])).toHaveLength(1);
    });

    test('a change during the recovery pass runs another pass until the inputs hold still', async () => {
        buildTable();
        vi.spyOn(panel, 'findRecommendedThreshold').mockReturnValue(8);
        let gearLevel = 6;
        let calls = 0;
        vi.spyOn(panel, 'findRecommendedThresholdCombat').mockImplementation(async () => {
            calls++;
            const answer = gearLevel;
            // First change while the second room is searched; a second one while the
            // recovery pass re-searches the first room
            if (calls === 2 || calls === 4) {
                gearLevel += 3;
                inputsChange(`gear-${calls}`);
            }
            return answer;
        });

        await panel.runRecommendations();

        for (const hrid of MONSTERS) expect(panel.recommendations.get(hrid).threshold).toBe(gearLevel);
    });

    test('a time retry that cannot run drops the record it was retrying', async () => {
        buildTable();
        vi.spyOn(panel, 'findRecommendedThresholdSeconds').mockResolvedValue({
            threshold: 8,
            seconds: 90,
            qualifies: true,
        });
        let calls = 0;
        vi.spyOn(panel, 'findRecommendedThresholdSecondsCombat').mockImplementation(async () => {
            calls++;
            if (calls === 2) inputsChange('gear-b');
            // The recovery retry of the first room cannot run
            if (calls > MONSTERS.length) return null;
            return { threshold: 6, seconds: 200, qualifies: true };
        });

        await panel.runRecommendations('seconds');

        expect(panel.recommendations.has(MONSTERS[0])).toBe(false);
    });

    test('cancelling after a mid-run change drops the records settled before it', async () => {
        buildTable();
        vi.spyOn(panel, 'findRecommendedThreshold').mockReturnValue(8);
        let calls = 0;
        vi.spyOn(panel, 'findRecommendedThresholdCombat').mockImplementation(async () => {
            calls++;
            if (calls === 2) inputsChange('gear-b');
            // The player presses Cancel while the last room is searched
            if (calls === MONSTERS.length) vi.spyOn(panel, 'simCancelled').mockReturnValue(true);
            return 6;
        });

        await panel.runRecommendations();

        for (const hrid of SKILLS) expect(panel.recommendations.has(hrid)).toBe(false);
        expect(panel.recommendations.has(MONSTERS[0])).toBe(false);
        expect(panel.recommendations.has(MONSTERS[1])).toBe(false);
    });

    test('a change between runs still drops the recommendations it made stale', async () => {
        buildTable();
        vi.spyOn(panel, 'findRecommendedThreshold').mockReturnValue(8);
        vi.spyOn(panel, 'findRecommendedThresholdCombat').mockResolvedValue(6);
        await panel.runRecommendations();
        expect(panel.recommendations.size).toBe(ALL.length);

        fingerprint = 'gear-b';
        expect(panel._invalidateIfInputsChanged()).toBe(true);
        expect(panel.recommendations.size).toBe(0);
    });

    test('a combat probe that could not run abandons the win-rate search instead of scoring a miss', async () => {
        vi.spyOn(panel, 'getPlayerEffectiveCombatLevel').mockReturnValue(100);
        vi.spyOn(panel, 'automationSimOptions').mockReturnValue({});
        let probes = 0;
        // The first probe (threshold 0) fails to run; every room actually clears.
        // Scored as a 0% clear it pushed the search down to -1.
        vi.spyOn(panel, 'computeCombatClear').mockImplementation(async () =>
            ++probes === 1
                ? { clearChance: 0, expectedSeconds: Infinity, failed: true }
                : { clearChance: 1, expectedSeconds: 10 }
        );
        panel.beginSimBatch();
        expect(await panel.findRecommendedThresholdCombat('/monsters/imp', 0.3)).toBeNull();
    });
    test('a time search never probes below the lowest skip threshold the game accepts', async () => {
        const rooms = [];
        await panel._searchSeconds(5000, 300, (room) => {
            rooms.push(room);
            return { seconds: 1000 };
        });
        // Room = 5000 + threshold - 1, threshold >= -999
        expect(Math.min(...rooms)).toBe(5000 - 999 - 1);
    });

    describe('Fill with a saved threshold of zero', () => {
        test('fills 0 when the key is saved, and nothing when it was never saved', async () => {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_skipThreshold_abc';
            cell.setAttribute('data-hrid', '/skills/milking');
            const input = document.createElement('input');
            const button = document.createElement('button');
            button.textContent = 'Edit';
            cell.append(input, button);
            document.body.appendChild(cell);
            vi.spyOn(panel, 'extractRoomHrid').mockReturnValue('/skills/milking');
            vi.spyOn(panel, 'getCurrentRecommendation').mockReturnValue(null);
            vi.spyOn(panel, 'getSkipThreshold').mockReturnValue(0);

            const has = vi.spyOn(panel, '_hasSkipSetting').mockReturnValue(false);
            input.value = 'x';
            panel.onSkipEditClick({ target: button });
            await new Promise((resolve) => setTimeout(resolve, 10));
            expect(input.value).toBe('x');

            has.mockReturnValue(true);
            panel.onSkipEditClick({ target: button });
            await new Promise((resolve) => setTimeout(resolve, 10));
            expect(input.value).toBe('0');
        });
    });

    describe('Fill on a client that is not in English', () => {
        const press = async (label, { open = false, className = '' } = {}) => {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_skipThreshold_abc';
            const button = document.createElement('button');
            button.textContent = label;
            button.className = className;
            const input = document.createElement('input');
            input.value = 'x';
            cell.append(button);
            if (open) cell.append(input);
            document.body.appendChild(cell);
            vi.spyOn(panel, 'extractRoomHrid').mockReturnValue('/skills/milking');
            vi.spyOn(panel, 'getCurrentRecommendation').mockReturnValue({ threshold: 4 });
            panel.onSkipEditClick({ target: button });
            if (!open) cell.append(input);
            await new Promise((resolve) => setTimeout(resolve, 10));
            cell.remove();
            return input.value;
        };

        test('fills from the Chinese label, or any game button while no input is open', async () => {
            expect(await press('编辑', { open: true })).toBe('4');
            expect(await press('Bearbeiten')).toBe('4');
        });

        test('leaves Save, Cancel and our own buttons alone', async () => {
            expect(await press('保存', { open: true })).toBe('x');
            expect(await press('Best', { className: 'mwi-labyrinth-best' })).toBe('x');
        });
    });

    describe('readers while a run has seen its inputs change', () => {
        const cellOf = (hrid) => document.querySelector(`[data-hrid="${hrid}"]`);
        const autofill = async (hrid) => {
            const cell = cellOf(hrid);
            const input = document.createElement('input');
            const button = document.createElement('button');
            button.textContent = 'Edit';
            cell.append(input, button);
            panel.onSkipEditClick({ target: button });
            await new Promise((resolve) => setTimeout(resolve, 10));
            const filled = input.value;
            input.remove();
            button.remove();
            return filled;
        };

        test('pre-change records read as absent to badges, autofill and the Lab Sim level until re-searched', async () => {
            buildTable();
            vi.spyOn(panel, 'getPlayerEffectiveCombatLevel').mockReturnValue(100);
            vi.spyOn(panel, 'findRecommendedThreshold').mockReturnValue(8);
            let call = 0;
            const seen = {};
            vi.spyOn(panel, 'findRecommendedThresholdCombat').mockImplementation(async () => {
                call++;
                // Rooms 1 and 2 search before the change (call 2 changes the gear);
                // the third room is searched wholly under the new gear
                if (call === 2) inputsChange('gear-b');
                // First re-search call: the skilling rooms were redone, the two
                // combat rooms searched at or before the change are still old
                if (call === 4) {
                    panel.injectRecommendationBadges();
                    seen.badged = badgedRooms().sort();
                    seen.levels = MONSTERS.map((hrid) => panel.getRecommendedCombatRoomLevel(hrid));
                    seen.fillStale = await autofill(MONSTERS[0]);
                    seen.fillFresh = await autofill(MONSTERS[2]);
                    seen.running = panel.recommendRunning && panel._recommendInputsChangedMidRun;
                }
                return 20 + call;
            });

            await panel.runRecommendations();

            expect(seen.running).toBe(true);
            expect(seen.badged).toEqual([...SKILLS, MONSTERS[2]].sort());
            // Lab Sim falls back to the configured skip (0 here) for the stale rooms only
            expect(seen.levels).toEqual([0, 0, 100 + 23 - 1]);
            // The stale room's field gets the configured threshold, not the old record's
            expect(seen.fillStale).toBe('5');
            expect(seen.fillFresh).toBe('23');
            // Once the run settles every record answers for the current inputs
            expect(badgedRooms().sort()).toEqual([...ALL].sort());
            expect(panel.getRecommendedCombatRoomLevel(MONSTERS[0])).toBeGreaterThan(0);
        });

        test('with no change mid-run every record reads normally, and a finished run clears the stale view', () => {
            buildTable();
            vi.spyOn(panel, 'getPlayerEffectiveCombatLevel').mockReturnValue(100);
            panel.recommendations.set(MONSTERS[0], { threshold: 4, basis: 'winRate' });
            panel.recommendRunning = true;
            panel._recommendInputsChangedMidRun = false;
            expect(panel.getRecommendedCombatRoomLevel(MONSTERS[0])).toBe(103);
            panel._recommendInputsChangedMidRun = true;
            panel._recommendChangeSerial = 1;
            panel._recommendRecordSerial = new Map([[MONSTERS[0], 0]]);
            expect(panel.getRecommendedCombatRoomLevel(MONSTERS[0])).toBe(0);
            panel.recommendRunning = false;
            expect(panel.getRecommendedCombatRoomLevel(MONSTERS[0])).toBe(103);
            panel._recommendInputsChangedMidRun = false;
        });
    });
});

describe('a skilling recommendation follows the inputs it was searched under', () => {
    const MILKING = '/skills/milking';
    let level;
    let speed;

    beforeEach(async () => {
        settings.map.clear();
        document.body.innerHTML = '';
        const cell = document.createElement('div');
        cell.className = 'LabyrinthPanel_skipThreshold_abc';
        document.body.appendChild(cell);
        level = 100;
        speed = 0.5;
        vi.spyOn(panel, 'extractRoomHrid').mockReturnValue(MILKING);
        vi.spyOn(panel, 'getSkipThreshold').mockReturnValue(5);
        vi.spyOn(panel, '_hasSkipSetting').mockReturnValue(true);
        vi.spyOn(panel, '_snapshotContentFingerprint').mockReturnValue('gear-a');
        vi.spyOn(panel, '_recommendSettingsFingerprint').mockReturnValue('settings');
        const { default: dataManager } = await import('../../core/data-manager.js');
        dataManager.getSkills.mockImplementation(() => [{ skillHrid: MILKING, level }]);
        vi.spyOn(panel, 'getSkillingMetrics').mockImplementation(() => ({
            skillLevelBonus: 0,
            efficiencyBonus: 0.3,
            actionSpeedBonus: speed,
            successBonus: 0,
            doubleProgressBonus: 0.1,
            gatheringBonus: 0,
            experienceBonus: 0,
        }));
    });

    afterEach(async () => {
        panel.recommendations.clear();
        const { default: dataManager } = await import('../../core/data-manager.js');
        dataManager.getSkills.mockImplementation(() => []);
        document.body.innerHTML = '';
        vi.restoreAllMocks();
    });

    const shown = () => document.querySelector('.mwi-labyrinth-recommend')?.textContent;
    const label = (threshold) => `Rec: ${threshold >= 0 ? '+' : ''}${threshold}`;

    test.each(['winRate', 'seconds'])('a worn tool change searches the room again (%s)', async (basis) => {
        await panel.runRecommendations(basis);
        const before = panel.getCurrentRecommendation(MILKING).threshold;
        expect(shown()).toBe(label(before));

        speed = 1.5;
        await panel._onBuffInputsChanged();

        const fresh = await (basis === 'seconds'
            ? panel.findRecommendedThresholdSeconds(MILKING, panel.getRecommendTargetSeconds())
            : { threshold: panel.findRecommendedThreshold(MILKING, panel.getRecommendTargetPct() / 100) });
        expect(fresh.threshold).toBeGreaterThan(before);
        expect(panel.getCurrentRecommendation(MILKING)).toMatchObject({ threshold: fresh.threshold, basis });
        expect(shown()).toBe(label(fresh.threshold));
    });

    test('an event that changes nothing searches nothing, and the last of two quick changes wins', async () => {
        await panel.runRecommendations('seconds');
        const search = vi.spyOn(panel, 'findRecommendedThresholdSeconds');
        await panel._onBuffInputsChanged();
        expect(search).not.toHaveBeenCalled();

        speed = 1.5;
        const first = panel._onBuffInputsChanged();
        level = 140;
        const second = panel._onBuffInputsChanged();
        await Promise.all([first, second]);
        const fresh = await panel.findRecommendedThresholdSeconds(MILKING, panel.getRecommendTargetSeconds());
        expect(panel.getCurrentRecommendation(MILKING).threshold).toBe(fresh.threshold);
    });

    test('a build change that drops the recommendations takes their badges down too', async () => {
        await panel.runRecommendations();
        expect(shown()).toMatch(/^Rec: /);
        panel._snapshotContentFingerprint.mockReturnValue('gear-b');
        await panel._onBuffInputsChanged();
        expect(panel.recommendations.size).toBe(0);
        expect(shown()).toBeUndefined();
    });

    test('a refresh that lands after the map was cleared puts nothing back', async () => {
        await panel.runRecommendations('seconds');
        speed = 1.5;
        const refresh = panel._onBuffInputsChanged();
        panel.recommendations.clear();
        await refresh;
        expect(panel.recommendations.size).toBe(0);
    });
});
