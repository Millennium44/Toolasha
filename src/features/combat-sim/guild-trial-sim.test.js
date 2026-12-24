/** @vitest-environment happy-dom */
import { beforeEach, afterEach, describe, expect, test, vi } from 'vitest';
const harness = vi.hoisted(() => ({
    imported: null,
    enabled: true,
    char: '1',
    listeners: {},
    ws: {},
    activeSocket: null,
    entries: [],
    capturedProfiles: [],
    loadoutBuilder: vi.fn(),
    worker: vi.fn(),
    initializedPanel: null,
    savedRead: vi.fn(),
    saveCapture: vi.fn(),
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => harness.enabled } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: { character: { name: 'Current' } },
        guildBuildingLevelMap: {},
        getCurrentCharacterId: () => harness.char,
        getInitClientData: () => ({ guildTrialDetailMap: {} }),
        isFromActiveSocket: (context) => !harness.activeSocket || context?.socket === harness.activeSocket,
        on: (key, cb) => {
            harness.listeners[key] = cb;
        },
        off: (key) => {
            delete harness.listeners[key];
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        onReady: (_key, cb) => {
            cb();
            return () => {};
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (key, cb) => {
            harness.ws[key] = cb;
        },
        off: (key) => {
            delete harness.ws[key];
        },
    },
}));
vi.mock('../../utils/command-registry.js', () => ({ registerCommand: vi.fn(), unregisterCommand: vi.fn() }));
vi.mock('../../utils/view-loadout.js', () => ({
    getLoadouts: () => harness.entries,
    getLoadout: () => null,
    VIEW_LOADOUT_CONTEXT: { GuildTrial: 'guild_trial' },
}));
vi.mock('../../core/storage.js', () => ({ default: { getJSON: async () => [], setJSON: async () => true } }));
vi.mock('../guild/guild-trial-simulation-inputs.js', async (importOriginal) => ({
    ...(await importOriginal()),
    trialSimulationProfiles: () => harness.capturedProfiles,
    trialSimulationLoadouts: () => harness.entries,
    loadSavedTrialInputBundles: (...args) => harness.savedRead(...args),
    saveTrialInputBundle: (...args) => harness.saveCapture(...args),
}));
vi.mock('../../utils/simple-panel.js', () => ({
    createPanel: ({ draw }) => {
        const shell = document.createElement('section');
        shell.id = 'toolasha-guild-trial-sim';
        document.body.appendChild(shell);
        const panel = {
            render: () => {
                shell.replaceChildren();
                draw(shell);
            },
            toggle: () => panel.render(),
            destroy: () => shell.remove(),
        };
        harness.initializedPanel = panel;
        return panel;
    },
    panelCard: (parent, text) => {
        const el = document.createElement('div');
        el.textContent = text;
        parent.appendChild(el);
        return el;
    },
    panelNote: (text) => {
        const el = document.createElement('p');
        el.textContent = text;
        return el;
    },
    panelLine: (label, text) => {
        const el = document.createElement('div');
        el.textContent = `${label}: ${text}`;
        return el;
    },
}));
vi.mock('./combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,

    buildPlayerDTO: () => build(),
    buildPlayerDTOFromLoadout: (...args) => harness.loadoutBuilder(...args),
    parseShykaiImport: () => harness.imported ?? null,
    getCommunityBuffs: () => ({}),
    buildGameDataPayload: () => ({ combatMonsterDetailMap: {} }),
}));
vi.mock('./combat-sim-runner.js', () => ({
    buildExtraBuffs: () => [],
    runWorkerChunk: (...args) => harness.worker(...args),
}));
vi.mock('./guild-trial-runner.js', () => ({ runGuildTrialSimulation: (...args) => harness.worker(...args) }));
import dataManager from '../../core/data-manager.js';
import { GuildTrialSim } from './guild-trial-sim.js';
import { GUILD_SKILLING_TICKS } from '../guild/guild-trial-messages.fixture.js';

function build() {
    return {
        staminaLevel: 100,
        intelligenceLevel: 100,
        attackLevel: 100,
        defenseLevel: 100,
        meleeLevel: 100,
        rangedLevel: 100,
        magicLevel: 100,
        equipment: {},
        houseRooms: {},
        food: [],
        drinks: [],
        abilities: [],
    };
}
let feature;
beforeEach(() => {
    document.body.replaceChildren();
    harness.enabled = true;
    harness.char = '1';
    harness.entries = [];
    harness.capturedProfiles = [];
    harness.listeners = {};
    harness.ws = {};
    harness.activeSocket = null;
    harness.worker.mockReset();
    harness.loadoutBuilder.mockReset();
    harness.savedRead.mockReset().mockResolvedValue([]);
    harness.saveCapture.mockReset().mockImplementation(async (capture) => capture);
    feature = new GuildTrialSim();
    feature.initialize();
});
afterEach(() => {
    feature.disable();
    document.body.replaceChildren();
    vi.restoreAllMocks();
});
const text = () => document.body.textContent;
const press = (label) =>
    Array.from(document.querySelectorAll('button'))
        .find((b) => b.textContent === label)
        .click();

function captureBundle() {
    const at = Date.parse('2026-10-04T16:00:00Z');
    const coverage = [
        { characterId: '2', name: 'Ada', trials: { combat: '/guild_combat/badger' } },
        { characterId: '3', name: 'Bob', trials: { combat: '/guild_combat/badger' } },
        { characterId: '4', name: 'Cam', trials: { combat: '/guild_combat/badger' } },
        { characterId: '5', name: 'Dan', trials: { combat: '/guild_combat/swarm' } },
    ];
    return {
        format: 'toolasha-guild-trial-inputs',
        version: 1,
        host: location.hostname,
        guildName: 'SuperMoo',
        weekStartAt: '2026-10-04T00:00:00Z',
        exportedAt: new Date(at).toISOString(),
        capturedSince: at - 1000,
        coverage,
        simulationInputs: {
            version: 1,
            ownerCharacterId: '1',
            capturedAt: at,
            viewLoadouts: coverage
                .filter((member) => member.characterId !== '4')
                .map((member) => ({
                    ownerCharacterId: '1',
                    characterId: member.characterId,
                    name: member.name,
                    context: 'guild_trial',
                    kind: 'combat',
                    capturedAt: at,
                    hasLoadout: member.characterId !== '3',
                    loadout: {
                        wearableItemMap: {},
                        equippedAbilities: [],
                        combatConsumables: [],
                        abilityCombatTriggersMap: {},
                        consumableCombatTriggersMap: {},
                    },
                })),
            profiles: coverage.map((member) => ({
                characterID: Number(member.characterId),
                characterName: member.name,
                timestamp: at,
                profile: {
                    sharableCharacter: { id: Number(member.characterId), name: member.name },
                    characterSkills: ['stamina', 'intelligence', 'attack', 'defense', 'melee', 'ranged', 'magic'].map(
                        (skill) => ({
                            characterID: Number(member.characterId),
                            skillHrid: `/skills/${skill}`,
                            level: 100,
                        })
                    ),
                    characterHouseRoomMap: {},
                    guildBuffLevelMap: {},
                },
            })),
            guildBuildingLevelMap: { '/guild_buildings/builders_hall': 20, '/guild_buildings/treasury': 3 },
            guildBuildingDetailMap: {},
            guildBuffDetailMap: {},
            guildTrialDetailMap: {},
            buffTypeDetailMap: {},
        },
    };
}

describe('trial simulator controls and ownership', () => {
    test('does not substitute level 1 for a skill missing from an imported profile', async () => {
        const capture = captureBundle();
        capture.simulationInputs.profiles[0].profile.characterSkills.pop();
        harness.loadoutBuilder.mockResolvedValue({ dto: build(), levelsFrom: 'profile' });
        await feature.selectInputCapture(capture);
        expect(feature.combatMembers).toEqual([]);
        expect(feature.participantCount).toBe(3);
        expect(feature.notice).toContain('2 lack a usable');
    });
    test('loads only this boss’s captured signups and scales for no-loadout and missing members', async () => {
        harness.loadoutBuilder.mockResolvedValue({ dto: build(), levelsFrom: 'profile', profileCapturedAt: 1234 });
        await feature.selectInputCapture(captureBundle());
        expect(feature.combatMembers.map((member) => member.name)).toEqual(['Ada']);
        expect(feature.makeScenario().participantCount).toBe(3);
        expect(feature.hallLevel).toBe(20);
        expect(feature.treasuryLevel).toBe(3);
        expect(harness.loadoutBuilder).toHaveBeenCalledWith(
            expect.objectContaining({ characterId: '2' }),
            expect.any(Array),
            { onlyProvidedProfiles: true }
        );
        expect(feature.notice).toContain('1 have no selected trial loadout');
        expect(feature.notice).toContain('1 lack a usable');
        expect(text()).toContain('Import capture JSON');
        expect(text()).toContain('capture');
        const trial = [...document.querySelectorAll('label')]
            .find((label) => label.firstChild.textContent === 'Trial')
            .querySelector('select');
        trial.value = '/guild_combat/swarm';
        trial.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(feature.loading).toBe(false));
        expect(feature.combatMembers.map((member) => member.name)).toEqual(['Dan']);
        expect(feature.makeScenario().participantCount).toBe(1);
    });
    test('a delayed imported profile cannot restore a departing character’s roster', async () => {
        let finish;
        harness.loadoutBuilder.mockImplementation(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                })
        );
        const pending = feature.selectInputCapture(captureBundle());
        harness.char = '9';
        harness.listeners.character_switched();
        finish({ dto: build(), levelsFrom: 'profile' });
        await pending;
        expect(feature.inputCapture).toBeNull();
        expect(feature.combatMembers).toEqual([]);
        expect(feature.participantCount).toBeNull();
    });
    test('ignores saved captures read across a character switch', async () => {
        let finish;
        harness.savedRead.mockImplementation(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                })
        );
        const pending = feature.loadSavedCaptures();
        harness.char = '9';
        harness.listeners.character_switched();
        finish([captureBundle()]);
        await pending;
        expect(feature.savedCaptures).toEqual([]);
        expect(feature.loading).toBe(false);
    });
    test('imports an over-2-MB capture file through the file control and saves it locally', async () => {
        const capture = { ...captureBundle(), padding: 'x'.repeat(3_000_000) };
        harness.loadoutBuilder.mockResolvedValue({ dto: build(), levelsFrom: 'profile' });
        let chooser;
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function () {
            chooser = this;
        });
        feature.panel.render();
        press('Import capture JSON');
        Object.defineProperty(chooser, 'files', {
            value: [{ size: 3_010_000, text: async () => JSON.stringify(capture) }],
        });
        chooser.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(feature.loading).toBe(false));
        expect(harness.saveCapture).toHaveBeenCalledWith(expect.objectContaining({ guildName: 'SuperMoo' }));
        expect(feature.combatMembers.map((member) => member.id)).toEqual(['2']);
        expect(feature.error).toBe('');
    });
    test('imports a pasted capture larger than a build export and saves its signup roster', async () => {
        const capture = { ...captureBundle(), padding: 'x'.repeat(3_000_000) };
        harness.loadoutBuilder.mockResolvedValue({ dto: build(), levelsFrom: 'profile' });
        feature.importText = JSON.stringify(capture);

        await feature.importSetup(feature.importText);

        expect(harness.saveCapture).toHaveBeenCalledWith(expect.objectContaining({ guildName: 'SuperMoo' }));
        expect(feature.combatMembers.map((member) => member.id)).toEqual(['2']);
        expect(feature.participantCount).toBe(3);
        expect(feature.importText).toBeNull();
        expect(feature.error).toBe('');
    });
    test('ignores a pasted capture saved across a character switch', async () => {
        let finish;
        harness.saveCapture.mockImplementation(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                })
        );
        const pending = feature.importSetup(JSON.stringify(captureBundle()));
        expect(feature.loading).toBe(true);

        harness.char = '9';
        harness.listeners.character_switched();
        finish();
        await pending;

        expect(feature.combatMembers).toEqual([]);
        expect(feature.inputCapture).toBeNull();
        expect(feature.loading).toBe(false);
    });
    test('rejects a mismatched capture without replacing the existing setup', async () => {
        feature.addCurrentBuild();
        const before = feature.makeScenario();
        const wrong = captureBundle();
        wrong.simulationInputs.profiles[0].profile.sharableCharacter.id = 99;
        await feature.selectInputCapture(wrong);
        expect(feature.makeScenario()).toEqual(before);
        expect(feature.error).toContain('mismatched');
    });
    test('places Trial Sim in the visible Guild tab row instead of below all trial content', () => {
        feature.disable();
        const guild = document.createElement('div');
        guild.className = 'GuildPanel_guildPanel__1IIto';
        const container = document.createElement('div');
        container.className = 'GuildPanel_tabsComponentContainer__1JjQu';
        const tabs = document.createElement('div');
        tabs.setAttribute('role', 'tablist');
        const content = document.createElement('div');
        content.className = 'GuildPanel_trialsContent__2xzbO';
        container.append(tabs, content);
        guild.appendChild(container);
        document.body.appendChild(guild);
        feature.initialize();
        expect(document.querySelector('.toolasha-guild-trial-sim-button').parentElement).toBe(tabs);
    });
    test('draws both modes and catches missing dependencies in the panel', () => {
        feature.panel.render();
        expect(text()).toContain('Combat roster');
        expect(text()).not.toContain('could not be drawn');
        feature.kind = 'skilling';
        feature.panel.render();
        press('Add member');
        expect(text()).toContain('Skilling roster');
        expect(text()).toContain('Work power');
        expect(text()).not.toContain('could not be drawn');
    });
    test('does not start when disabled', () => {
        feature.disable();
        harness.enabled = false;
        feature.initialize();
        expect(feature.initialized).toBe(false);
        expect(harness.ws).toEqual({});
    });
    test('deduplicates the current build without changing equipment', () => {
        feature.addCurrentBuild();
        feature.addCurrentBuild();
        expect(feature.combatMembers).toHaveLength(1);
        expect(feature.makeScenario().members[0].dto.equipment).toEqual({});
    });
    test('imports only trial-context combat builds with known profile levels', async () => {
        harness.entries = [
            { context: 'party', kind: 'combat', hasLoadout: true },
            { context: 'guild_trial', kind: 'combat', hasLoadout: true, characterId: '2', name: 'Known' },
            { context: 'guild_trial', kind: 'combat', hasLoadout: true, characterId: '3', name: 'Unknown' },
        ];
        harness.loadoutBuilder
            .mockResolvedValueOnce({ dto: build(), levelsFrom: 'profile' })
            .mockResolvedValueOnce({ dto: build(), levelsFrom: null });
        await feature.addCapturedBuilds();
        expect(feature.combatMembers.map((m) => m.name)).toEqual(['Known']);
        expect(feature.notice).toContain('1 skipped');
    });
    test('a captured build whose profile lacks levels says so on the roster, and how to get them', async () => {
        harness.entries = [
            { context: 'guild_trial', kind: 'combat', hasLoadout: true, characterId: '2', name: 'Ann' },
            { context: 'guild_trial', kind: 'combat', hasLoadout: true, characterId: '3', name: 'Bea' },
        ];
        harness.loadoutBuilder
            .mockResolvedValueOnce({ dto: { ...build(), unknownLevels: ['attackLevel'] }, levelsFrom: 'profile' })
            .mockResolvedValueOnce({ dto: build(), levelsFrom: 'profile' });
        await feature.addCapturedBuilds();
        const body = document.createElement('div');
        feature.draw(body);
        expect(body.textContent).toContain('Ann’s build does not say their attack level');
        expect(body.textContent).toContain('View their profile, then add the captured builds again');
        expect(body.textContent).not.toContain('Bea’s build does not say');
    });
    test('a late profile read cannot leak into another character', async () => {
        harness.entries = [
            { context: 'guild_trial', kind: 'combat', hasLoadout: true, characterId: '2', name: 'Other' },
        ];
        let finish;
        harness.loadoutBuilder.mockReturnValue(
            new Promise((resolve) => {
                finish = resolve;
            })
        );
        const adding = feature.addCapturedBuilds();
        harness.listeners.character_switched();
        finish({ dto: build(), levelsFrom: 'profile' });
        await adding;
        expect(feature.combatMembers).toEqual([]);
        expect(feature.loading).toBe(false);
    });
    test('adds the full captured roster after the general cache has evicted its first profile', async () => {
        harness.entries = Array.from({ length: 21 }, (_, index) => ({
            context: 'guild_trial',
            kind: 'combat',
            hasLoadout: true,
            characterId: String(index + 2),
            name: `Member ${index + 2}`,
        }));
        harness.capturedProfiles = harness.entries.map((entry) => ({
            characterID: entry.characterId,
            characterName: entry.name,
            timestamp: 1234,
            profile: { characterSkills: [{ skillHrid: '/skills/magic', level: 100 }] },
        }));
        const cachedIds = new Set(harness.entries.slice(1).map((entry) => entry.characterId));
        harness.loadoutBuilder.mockImplementation(async (entry, sessionProfiles = []) => ({
            dto: build(),
            levelsFrom:
                cachedIds.has(entry.characterId) ||
                sessionProfiles.some((profile) => String(profile.characterID) === entry.characterId)
                    ? 'profile'
                    : null,
            profileCapturedAt: 1234,
        }));

        await feature.addCapturedBuilds();

        expect(feature.combatMembers).toHaveLength(21);
        expect(feature.combatMembers[0]).toMatchObject({ id: '2', profileCapturedAt: 1234 });
        expect(feature.notice).toContain('21 trial builds added');
        expect(feature.notice).not.toContain('skipped');
    });
    test('keeps the actual per-member reading precision and observed pool', () => {
        feature.kind = 'skilling';
        // The recorded footer (8% at tier 10) was read under a 0.8 base; 7% is the same level under 0.7
        const reading = { ...GUILD_SKILLING_TICKS[0], successRate: 0.07 };
        harness.ws.guild_skilling_updated(reading);
        feature.addReading();
        expect(feature.settings.startTier).toBe(10);
        expect(feature.settings.baseWork).toBeCloseTo(40000);
        expect(feature.skillingMembers[0].actionSeconds).toBe(4.464);
        expect(feature.notice).toContain('17 participants');
        feature.panel.render();
        // 7% at tier 10 (level 190) anchors the game curve at effective level 100, no bonus.
        const level = Array.from(document.querySelectorAll('label')).find((label) =>
            label.textContent.includes('Effective skill level')
        );
        expect(level.querySelector('input').value).toBe('100');
        expect(feature.skillingMembers[0].successBonus).toBe(0);
        expect(feature.skillingMembers[0].successRate).toBe(reading.successRate);
    });
    test('scales skilling work by the reading’s signups, editable beside the roster', () => {
        feature.kind = 'skilling';
        const reading = { ...GUILD_SKILLING_TICKS[0], participantIds: [1, 2, 3, 4, 5, 6] };
        reading.targetWorkValue = 40000 * 1.9 * 1.06;
        harness.ws.guild_skilling_updated(reading);
        feature.addReading();
        expect(feature.skillingMembers).toHaveLength(1);
        expect(feature.makeScenario().participantCount).toBe(6);
        feature.panel.render();
        const input = Array.from(document.querySelectorAll('label'))
            .find((label) => label.textContent.includes('Participants for work scaling'))
            .querySelector('input');
        expect(input.value).toBe('6');
        input.value = '9';
        input.dispatchEvent(new Event('input'));
        expect(feature.makeScenario().participantCount).toBe(9);
    });
    test('a cleared number box keeps the last value instead of becoming 0', () => {
        feature.kind = 'skilling';
        feature.skillingMembers = [{ name: 'A', referenceTier: 1, successRate: 0.8, workPower: 100, actionSeconds: 5 }];
        feature.skillingParticipantCount = 4;
        feature.panel.render();
        const input = Array.from(document.querySelectorAll('label'))
            .find((label) => label.textContent.includes('Participants for work scaling'))
            .querySelector('input');
        for (const text of ['', '-', '1e']) {
            input.value = text;
            input.dispatchEvent(new Event('input'));
        }
        expect(feature.skillingParticipantCount).toBe(4);
    });
    test('switching to the game curve keeps the measured success instead of resetting to the base', () => {
        feature.kind = 'skilling';
        feature.skillingMembers = [
            {
                name: 'Linear',
                referenceTier: 1,
                successRate: 0.7245,
                successLossPerTier: 0.08,
                workPower: 100,
                actionSeconds: 5,
                doubleChance: 0,
            },
        ];
        feature.panel.render();
        const model = Array.from(document.querySelectorAll('label'))
            .find((label) => label.textContent.includes('Success model'))
            .querySelector('select');
        model.value = 'curve';
        model.dispatchEvent(new Event('change'));
        expect(feature.skillingMembers[0].effectiveLevel).toBeCloseTo(107);
        expect(feature.skillingMembers[0].successBonus).toBe(0);
    });
    test('switching a capped Enhancing reading to the game curve keeps it a lower bound', () => {
        feature.kind = 'skilling';
        feature.skillingTrial = '/guild_skilling/enhancing';
        feature.skillingMembers = [
            {
                name: 'Capped',
                referenceTier: 1,
                successRate: 1,
                successLossPerTier: 0,
                workPower: 100,
                actionSeconds: 5,
                doubleChance: 0,
            },
        ];
        feature.panel.render();
        const model = Array.from(document.querySelectorAll('label'))
            .find((label) => label.textContent.includes('Success model'))
            .querySelector('select');
        model.value = 'curve';
        model.dispatchEvent(new Event('change'));
        expect(feature.skillingMembers[0].successBonus).toBeGreaterThan(0);
        expect(feature.skillingMembers[0].successLowerBound).toBe(true);
    });
    test('marks tiers and points as a lower bound after a capped reading', async () => {
        feature.kind = 'skilling';
        harness.ws.guild_skilling_updated({ ...GUILD_SKILLING_TICKS[0], tier: 2, successRate: 1 });
        feature.addReading();
        expect(feature.skillingMembers[0].successLowerBound).toBe(true);
        harness.worker.mockResolvedValue({
            kind: 'skilling',
            seed: 1,
            runs: 1,
            participants: 1,
            workParticipants: 17,
            startTier: 2,
            medianHighestTier: 4,
            lowHighestTier: 4,
            highHighestTier: 4,
            meanHighestTier: 4,
            meanBasePoints: 400,
            meanPartialBasePoints: 0,
            outcomes: { defeat: 0, timeout: 1, 'max-tier': 0 },
            tiers: [],
            warnings: [],
            lowerBound: true,
        });
        await feature.run();
        expect(text()).toContain('Lower bound: a capped reading');
        expect(text()).toContain('Median highest banked tier: T4 (lower bound)');
        expect(text()).toMatch(/Mean Guild Points: [\d,.]+ \(lower bound\)/);
        // Entering the effective level replaces the bound.
        const level = Array.from(document.querySelectorAll('label'))
            .find((label) => label.textContent.includes('Effective skill level'))
            .querySelector('input');
        level.value = '200';
        level.dispatchEvent(new Event('input'));
        expect(feature.makeScenario().members[0].successLowerBound).toBe(false);
    });
    test('pre-fills Builder’s Hall and Treasury from the guild, keeping a typed level', async () => {
        dataManager.guildBuildingLevelMap = {
            '/guild_buildings/builders_hall': 7,
            '/guild_buildings/treasury': 4,
            '/guild_buildings/shrine': 9,
        };
        try {
            feature.addCurrentBuild();
            harness.worker.mockResolvedValue({
                kind: 'combat',
                seed: 1,
                runs: 1,
                participants: 1,
                bossParticipants: 1,
                startTier: 1,
                medianHighestTier: 4,
                lowHighestTier: 4,
                highHighestTier: 4,
                meanHighestTier: 4,
                meanBasePoints: 400,
                meanPartialBasePoints: 0,
                outcomes: { defeat: 1, timeout: 0, 'max-tier': 0 },
                tiers: [],
                warnings: [],
            });
            await feature.run();
            const input = (name) =>
                Array.from(document.querySelectorAll('label'))
                    .find((label) => label.textContent.includes(name))
                    .querySelector('input');
            expect(input('Builder’s Hall level').value).toBe('7');
            expect(input('Treasury level').value).toBe('4');
            expect(text()).toContain('Mean Guild Points: 456'); // 400 x (1 + 0.02 x 7)
            expect(text()).toContain('Eligible member token contribution: 216'); // 400 x 0.5 x 1.08
            const hall = input('Builder’s Hall level');
            hall.value = '2';
            hall.dispatchEvent(new Event('input'));
            dataManager.guildBuildingLevelMap = {
                '/guild_buildings/builders_hall': 9,
                '/guild_buildings/treasury': 5,
            };
            feature.panel.render();
            expect(input('Builder’s Hall level').value).toBe('2');
            expect(input('Treasury level').value).toBe('5');
            expect(text()).toContain('Mean Guild Points: 416');
        } finally {
            dataManager.guildBuildingLevelMap = {};
        }
    });
    test('ignores personal readings from a departed character socket', () => {
        const currentSocket = {};
        const previousSocket = {};
        harness.activeSocket = currentSocket;
        feature.kind = 'skilling';
        const current = GUILD_SKILLING_TICKS[0];
        harness.ws.guild_skilling_updated(current, { socket: currentSocket });
        harness.ws.guild_skilling_updated(
            { ...current, tier: 11, successRate: 0.2, progressPerAction: current.progressPerAction * 2 },
            { socket: previousSocket }
        );

        feature.addReading();

        expect(feature.settings.startTier).toBe(current.tier);
        expect(feature.skillingMembers[0].workPower).toBe(current.progressPerAction);
        expect(feature.skillingMembers[0].successRate).toBe(current.successRate);
        expect(Object.keys(feature.successReadings[current.trialHrid])).toEqual([String(current.tier)]);
    });
    test('uses multiple recorded tiers to calibrate the success bend, and forgets it for the next run', () => {
        feature.kind = 'skilling';
        for (const [tier, successRate] of [
            [1, 0.7245],
            [2, 0.679],
        ]) {
            harness.ws.guild_skilling_updated({ ...GUILD_SKILLING_TICKS[0], tier, successRate });
        }
        feature.addReading();
        expect(feature.skillingMembers[0].effectiveLevel).toBeCloseTo(107);
        expect(feature.skillingMembers[0].successBonus).toBeCloseTo(0);
        feature.panel.render();
        expect(text()).toContain('Effective skill level');
        harness.ws.guild_skilling_updated({ ...GUILD_SKILLING_TICKS[0], tier: 1, successRate: 0.735 });
        feature.addReading();
        // The lower tier starts a new run: only its own reading anchors the curve.
        expect(feature.skillingMembers[0].effectiveLevel).toBeCloseTo(110);
        expect(feature.skillingMembers[0].successBonus).toBe(0);
    });
    test('clears the curve cache when the trial deadline changes between observed tiers', () => {
        feature.kind = 'skilling';
        harness.ws.guild_skilling_updated({
            ...GUILD_SKILLING_TICKS[0],
            tier: 1,
            successRate: 0.7245,
            timeoutAt: '2026-08-21T16:00:00.000Z',
        });
        harness.ws.guild_skilling_updated({
            ...GUILD_SKILLING_TICKS[0],
            tier: 2,
            successRate: 0.672,
            timeoutAt: '2026-08-28T16:00:00.000Z',
        });

        feature.addReading();

        // Only the new deadline's tier-2 reading anchors the curve; the stale tier 1 is not fitted.
        expect(feature.skillingMembers[0].effectiveLevel).toBeCloseTo(106);
        expect(feature.skillingMembers[0].successBonus).toBe(0);
        expect(Object.keys(feature.successReadings[GUILD_SKILLING_TICKS[0].trialHrid])).toEqual(['2']);
    });
    test('imports a setup atomically and preserves its captured buffs on round-trip', () => {
        feature.addCurrentBuild();
        const scenario = feature.makeScenario();
        scenario.buildingBuffs = [{ typeHrid: '/buff_types/damage', flatBoost: 0, ratioBoost: 0.2 }];
        feature.importSetup(JSON.stringify({ toolashaGuildTrialSimulation: 1, scenario }));
        expect(feature.makeScenario().buildingBuffs[0].ratioBoost).toBe(0.2);
        const before = structuredClone(feature.combatMembers);
        feature.importSetup('{bad');
        expect(feature.combatMembers).toEqual(before);
        expect(feature.error).toContain('Import failed');
    });
    test('a combat export that was clamped says what it adjusted', () => {
        harness.imported = {
            players: [build()],
            names: ['Ann'],
            skipped: [],
            notes: [{ slot: 1, text: 'Ann: level brought inside the game limits' }],
        };
        feature.importSetup('{"1":"export"}');
        expect(feature.error).toBeFalsy();
        expect(feature.notice).toContain('1 combat builds added.');
        expect(feature.notice).toContain('Adjusted on import: Ann: level brought inside the game limits.');
        harness.imported = null;
    });
    test('a pasted build with levels missing says so on the roster, a complete one does not', () => {
        harness.imported = {
            players: [{ ...build(), unknownLevels: ['attackLevel', 'magicLevel'] }, build()],
            names: ['Ann', 'Bea'],
            skipped: [],
            notes: [],
        };
        feature.importSetup('{"1":"export"}');
        harness.imported = null;
        const body = document.createElement('div');
        feature.draw(body);
        expect(body.textContent).toContain('Ann’s build does not say their attack, magic levels');
        expect(body.textContent).not.toContain('Bea’s build does not say');
    });
    test('aborts only its own request and ignores a late result after character switch', async () => {
        feature.addCurrentBuild();
        let finish;
        let signal;
        harness.worker.mockImplementation((_message, _progress, options) => {
            signal = options.signal;
            return new Promise((resolve) => {
                finish = resolve;
            });
        });
        const running = feature.run();
        expect(signal.aborted).toBe(false);
        feature.contextOverrides = { buildingBuffs: [{ typeHrid: '/buff_types/damage', ratioBoost: 0.2 }] };
        harness.listeners.character_switched();
        expect(signal.aborted).toBe(true);
        finish({ kind: 'combat' });
        await running;
        expect(feature.result).toBeNull();
        expect(feature.combatMembers).toEqual([]);
        expect(feature.contextOverrides).toBeNull();
    });
    test('updates progress without replacing inputs, losing focus or resetting roster scroll', async () => {
        feature.addCurrentBuild();
        let progress;
        let finish;
        harness.worker.mockImplementation((_message, notify) => {
            progress = notify;
            return new Promise((resolve) => (finish = resolve));
        });
        const running = feature.run();
        const renders = vi.spyOn(feature.panel, 'render');
        const input = Array.from(document.querySelectorAll('label'))
            .find((label) => label.textContent === 'Member 1 name')
            .querySelector('input');
        const roster = input.closest('[style*="max-height"]');
        roster.scrollTop = 45;
        const cancel = Array.from(document.querySelectorAll('button')).find(
            (button) => button.textContent === 'Cancel'
        );
        cancel.focus();
        progress(25);
        progress(50);
        expect(renders).not.toHaveBeenCalled();
        expect(input.isConnected).toBe(true);
        expect(document.activeElement).toBe(cancel);
        expect(roster.scrollTop).toBe(45);
        expect(feature.runButton.textContent).toBe('Simulating… 50%');
        feature.controller.abort();
        progress(99);
        expect(feature.runButton.textContent).toBe('Simulating… 50%');
        finish(null);
        await running;
        expect(feature.runButton.textContent).toBe('Simulate trial');
        expect(feature.result).toBeNull();
    });
    test('removes old result claims immediately when an input changes', () => {
        feature.panel.render();
        const old = document.createElement('div');
        old.dataset.trialSimResults = 'true';
        document.getElementById('toolasha-guild-trial-sim').appendChild(old);
        feature.result = { kind: 'combat' };
        feature.changed();
        expect(old.isConnected).toBe(false);
        expect(feature.result).toBeNull();
    });
});

describe('Assign skilling view', () => {
    test('draws the planner, follows the drawn trials off guild_updated, and resets on a switch', () => {
        feature.kind = 'assign';
        harness.ws.guild_updated({
            guildWeeklyTrialSet: {
                skillHrids: ['/guild_skilling/crafting', '/guild_skilling/milking'],
                combatHrids: ['/guild_combat/badger'],
            },
        });
        harness.initializedPanel.render();
        expect(text()).toContain('Recommend sign-ups');
        expect(text()).toContain('Trials from the guild update.');
        expect(text()).not.toContain('Simulate trial');
        feature.assign.pins['2'] = 'bench';
        harness.listeners.character_switched();
        expect(feature.assign.pins).toEqual({});
        expect(feature.assign.weeklyTrialSet).toBeNull();
        expect(feature.kind).toBe('combat');
    });

    test('ignores a trial set from an inactive socket', () => {
        harness.activeSocket = 'live';
        harness.ws.guild_updated(
            { guildWeeklyTrialSet: { skillHrids: ['/guild_skilling/crafting'] } },
            { socket: 'old' }
        );
        expect(feature.assign.weeklyTrialSet).toBeNull();
    });
});

describe('Assign skilling view while the planner runs', () => {
    test('the mode select is disabled while a search or check is running', () => {
        feature.kind = 'assign';
        feature.assign.controller = new AbortController();
        harness.initializedPanel.render();
        const mode = Array.from(document.querySelectorAll('select')).find((s) =>
            Array.from(s.options).some((o) => o.value === 'assign')
        );
        expect(mode.disabled).toBe(true);
        feature.assign.controller = null;
    });

    test('a guild update carries the sign-up level map to the planner', () => {
        const map = { 10013: { combatLevel: 152, skillingTrialLevel: 154 } };
        harness.ws.guild_updated({ guildTrialSignupLevelMap: map });
        expect(feature.assign.signupLevelMap).toBe(map);
    });

    test('a sign-up change drops that member’s sign-up level, keeping the rest', () => {
        const map = {
            10013: { combatLevel: 152, skillingTrialLevel: 154 },
            11519: { combatLevel: 158, skillingTrialLevel: 105 },
        };
        harness.ws.guild_updated({ guildTrialSignupLevelMap: map });
        // A combat-only change, then the same skilling trial again: the level stands
        harness.ws.guild_trial_signup_updated({
            characterId: 10013,
            signedUpSkillingTrialHrid: '/guild_skilling/enhancing',
            signedUpCombatTrialHrid: '/guild_combat/badger',
        });
        harness.ws.guild_trial_signup_updated({
            characterId: 10013,
            signedUpSkillingTrialHrid: '/guild_skilling/enhancing',
            signedUpCombatTrialHrid: '/guild_combat/chameleon',
        });
        expect(feature.assign.signupLevelMap).toBe(map);
        // A move to another skilling trial drops it
        harness.ws.guild_trial_signup_updated({
            characterId: 10013,
            signedUpSkillingTrialHrid: '/guild_skilling/brewing',
        });
        expect(feature.assign.signupLevelMap).toEqual({ 11519: { combatLevel: 158, skillingTrialLevel: 105 } });
    });

    test('a sign-up message that carries a level adds it for a member not yet in the map', () => {
        harness.ws.guild_updated({
            guildTrialSignupLevelMap: { 11519: { combatLevel: 158, skillingTrialLevel: 105 } },
        });
        harness.ws.guild_trial_signup_updated({
            characterId: 20001,
            signedUpSkillingTrialHrid: '/guild_skilling/cooking',
            trialSignupLevels: { combatLevel: 150, skillingTrialLevel: 140 },
        });
        expect(feature.assign.signupLevelMap[20001]).toEqual({ combatLevel: 150, skillingTrialLevel: 140 });
        expect(feature.assign.signupLevelMap[11519].skillingTrialLevel).toBe(105);
    });

    test('a member moving skilling trial gets the game’s new level, not a dropped entry', () => {
        harness.ws.guild_updated({
            guildTrialSignupLevelMap: { 10013: { combatLevel: 152, skillingTrialLevel: 154 } },
        });
        harness.ws.guild_trial_signup_updated({
            characterId: 10013,
            signedUpSkillingTrialHrid: '/guild_skilling/brewing',
            trialSignupLevels: { combatLevel: 152, skillingTrialLevel: 131 },
        });
        expect(feature.assign.signupLevelMap).toEqual({ 10013: { combatLevel: 152, skillingTrialLevel: 131 } });
    });

    test('a top-level skilling level on a sign-up message is still read as a fallback', () => {
        harness.ws.guild_trial_signup_updated({
            characterId: 20001,
            signedUpSkillingTrialHrid: '/guild_skilling/cooking',
            skillingTrialLevel: 140,
        });
        expect(feature.assign.signupLevelMap[20001]).toEqual({ skillingTrialLevel: 140 });
    });

    test('guild_characters_updated replaces the sign-up level map, as the game does', () => {
        harness.ws.guild_updated({ guildTrialSignupLevelMap: { 1: { combatLevel: 1, skillingTrialLevel: 1 } } });
        const map = { 10013: { combatLevel: 152, skillingTrialLevel: 160 } };
        harness.ws.guild_characters_updated({ guildTrialSignupLevelMap: map });
        expect(feature.assign.signupLevelMap).toBe(map);
        harness.ws.guild_characters_updated({});
        expect(feature.assign.signupLevelMap).toEqual({});
    });

    test('a guild update carries the trial minimum levels to the planner', () => {
        harness.ws.guild_updated({ guild: { trialMinLevelsData: '{"/guild_skilling/crafting":120}' } });
        expect(feature.assign.trialMinLevelsData).toBe('{"/guild_skilling/crafting":120}');
    });
});

describe('Assign skilling view and sign-up changes', () => {
    test('a sign-up update reaches the planner after the tracker has read it, active socket only', () => {
        vi.useFakeTimers();
        try {
            const changed = vi.spyOn(feature.assign, 'inputsChanged').mockImplementation(() => {});
            harness.activeSocket = 'live';
            harness.ws.guild_trial_signup_updated({ characterId: 2 }, { socket: 'old' });
            vi.runAllTimers();
            expect(changed).not.toHaveBeenCalled();
            harness.ws.guild_trial_signup_updated({ characterId: 2 }, { socket: 'live' });
            expect(changed).not.toHaveBeenCalled(); // deferred a tick
            vi.runAllTimers();
            expect(changed).toHaveBeenCalledTimes(1);
            harness.ws.guild_characters_updated({}, { socket: 'live' });
            vi.runAllTimers();
            expect(changed).toHaveBeenCalledTimes(2);
            feature.disable();
            expect(harness.ws.guild_trial_signup_updated).toBeUndefined();
            expect(harness.ws.guild_characters_updated).toBeUndefined();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('every input the Assign view reads notifies it', () => {
    test('guild updates, profiles, readings, skills and building levels each reach inputsChanged a tick later', () => {
        vi.useFakeTimers();
        try {
            const changed = vi.spyOn(feature.assign, 'inputsChanged').mockImplementation(() => {});
            const fire = (send) => {
                changed.mockClear();
                send();
                expect(changed).not.toHaveBeenCalled();
                vi.runAllTimers();
                expect(changed).toHaveBeenCalledTimes(1);
            };
            fire(() => harness.ws.guild_updated({ guild: { trialMinLevelsData: '{"/guild_skilling/crafting":130}' } }));
            fire(() =>
                harness.ws.guild_updated({
                    guildWeeklyTrialSet: { skillHrids: ['/guild_skilling/crafting'] },
                    guildBuildingLevelMap: { '/guild_buildings/skilling_encampment': 3 },
                })
            );
            fire(() => harness.ws.profile_shared({ profile: { characterSkills: [] } }));
            fire(() => harness.ws.guild_skilling_updated({ ...GUILD_SKILLING_TICKS[0] }));
            fire(() => harness.listeners.skills_updated({}));
            fire(() => harness.listeners.guild_shrine_levels_updated({}));
            fire(() => harness.ws.action_completed({ endCharacterSkills: [] }));
            // Several in one tick are one notification
            changed.mockClear();
            harness.ws.profile_shared({});
            harness.ws.guild_trial_signup_updated({});
            vi.runAllTimers();
            expect(changed).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    test('messages from an inactive socket do not notify', () => {
        vi.useFakeTimers();
        try {
            const changed = vi.spyOn(feature.assign, 'inputsChanged').mockImplementation(() => {});
            harness.activeSocket = 'live';
            for (const type of ['guild_updated', 'profile_shared', 'guild_skilling_updated', 'action_completed'])
                harness.ws[type]({ trialHrid: '/guild_skilling/crafting' }, { socket: 'old' });
            vi.runAllTimers();
            expect(changed).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('roster changes come from the guild XP tracker', () => {
    test('with the tracker reachable, its change hook notifies and the socket relays are not used', () => {
        vi.useFakeTimers();
        let listener = null;
        const off = vi.fn();
        window.Toolasha = {
            Guild: {
                guildXPTrackerInstance: {
                    onMetaChanged: (callback) => {
                        listener = callback;
                        return off;
                    },
                },
            },
        };
        try {
            feature.disable();
            feature = new GuildTrialSim();
            feature.initialize();
            const changed = vi.spyOn(feature.assign, 'inputsChanged').mockImplementation(() => {});
            // The sign-up message is watched only to drop a stale sign-up level; with none held it
            // leaves the redraw to the tracker's hook
            harness.ws.guild_trial_signup_updated({ characterId: 1 });
            vi.runAllTimers();
            expect(changed).not.toHaveBeenCalled();
            expect(harness.ws.guild_characters_updated).toBeDefined(); // the sign-up level map rides it
            // Fires after the tracker's own (possibly awaited) write
            listener();
            vi.runAllTimers();
            expect(changed).toHaveBeenCalledTimes(1);
            feature.disable();
            expect(off).toHaveBeenCalled();
        } finally {
            delete window.Toolasha;
            vi.useRealTimers();
        }
    });
});

describe('captured skill levels come from the member skill store', () => {
    test('with the store reachable, its change hook notifies and profile_shared is not relayed', () => {
        vi.useFakeTimers();
        let listener = null;
        const off = vi.fn();
        window.Toolasha = {
            Guild: {
                guildMemberSkills: {
                    onChanged: (callback) => {
                        listener = callback;
                        return off;
                    },
                },
            },
        };
        try {
            feature.disable();
            feature = new GuildTrialSim();
            feature.initialize();
            const changed = vi.spyOn(feature.assign, 'inputsChanged').mockImplementation(() => {});
            expect(harness.ws.profile_shared).toBeUndefined();
            listener();
            vi.runAllTimers();
            expect(changed).toHaveBeenCalledTimes(1);
            feature.disable();
            expect(off).toHaveBeenCalled();
        } finally {
            delete window.Toolasha;
            vi.useRealTimers();
        }
    });
});

describe('trial readings belong to one guild', () => {
    test('a guild update for the same guild keeps them; another guild drops them and tells the planner', () => {
        vi.useFakeTimers();
        try {
            harness.ws.guild_updated({ guild: { id: 11, name: 'One' } });
            harness.ws.guild_skilling_updated({ ...GUILD_SKILLING_TICKS[0] });
            expect(feature.readings['/guild_skilling/crafting']).toBeTruthy();
            harness.ws.guild_updated({ guild: { id: 11, name: 'One' } });
            expect(feature.readings['/guild_skilling/crafting']).toBeTruthy();

            const changed = vi.spyOn(feature.assign, 'inputsChanged').mockImplementation(() => {});
            harness.ws.guild_updated({ guild: { id: 22, name: 'Two' } });
            expect(feature.readings).toEqual({});
            expect(feature.successReadings).toEqual({});
            vi.runAllTimers();
            expect(changed).toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    test('the login payload’s guild is the baseline', () => {
        dataManager.characterData.guild = { id: 11 };
        try {
            feature.disable();
            feature = new GuildTrialSim();
            feature.initialize();
            harness.ws.guild_skilling_updated({ ...GUILD_SKILLING_TICKS[0] });
            harness.ws.guild_updated({ guild: { id: 11 } });
            expect(feature.readings['/guild_skilling/crafting']).toBeTruthy();
            harness.ws.guild_updated({ guild: { id: 33 } });
            expect(feature.readings).toEqual({});
        } finally {
            delete dataManager.characterData.guild;
        }
    });
});

describe('a roster build made from a loadout view against the signed-up loadout', () => {
    afterEach(() => {
        delete window.Toolasha;
    });

    const trackerWith = (seen, changedAt) => ({
        Guild: {
            guildXPTrackerInstance: {
                getMemberMeta: (id) => (seen.includes(String(id)) ? { name: 'x' } : null),
                getLoadoutChangedAt: (id) => changedAt[String(id)] ?? null,
            },
        },
    });

    test('stale after the id changed, current before, unknown for an untracked member, none for a plain build', () => {
        const view = { id: '7', viewKind: 'combat', capturedAt: 1000 };
        window.Toolasha = trackerWith(['7'], { 7: 2000 });
        expect(feature.loadoutViewStatusOf(view)).toBe('stale');
        window.Toolasha = trackerWith(['7'], { 7: 900 });
        expect(feature.loadoutViewStatusOf(view)).toBe('current');
        window.Toolasha = trackerWith([], {});
        expect(feature.loadoutViewStatusOf(view)).toBe('unknown');
        expect(feature.loadoutViewStatusOf({ id: '7', capturedAt: 1000 })).toBe('none');
        delete window.Toolasha;
        expect(feature.loadoutViewStatusOf(view)).toBe('unknown');
    });
});
