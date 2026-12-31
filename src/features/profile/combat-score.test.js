/**
 * @vitest-environment happy-dom
 *
 * The trigger-condition formatters: turning `{dependencyHrid, conditionHrid,
 * comparatorHrid, value}` into the sentence a player reads on the panel.
 * Pinned here because a renamed HRID or a swapped operand silently reads as
 * a different rule than the one actually configured.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const stub = vi.hoisted(() => ({
    currentCharacterId: 7,
    toggles: 0,
    renders: 0,
    shows: 0,
    hides: 0,
    open: false,
    ownerChanged: false,
    frontmost: true,
    minimized: false,
    expands: 0,
    storedFormat: null,
    /** What another tab last wrote to the shared `currentProfileId` key */
    storedProfileId: null,
    /** The profile id each Metz / Shykai / Milkonomy export was built for */
    exportIds: [],
    metzExport: { source: 'metz' },
    shykaiExport: { exportObj: { player: {}, source: 'shykai' } },
    shykaiParty: null,
    /** characterData.characterTalismans: null = never delivered */
    ownedTalismans: null,
    snapshots: [],
    profileList: [],
    /** When an array, each profile-list read waits here until a test releases it */
    profileListGate: null,
    partyMembers: [],
    /** Arguments of every describePartyProfiles call */
    describeCalls: [],
    teamCalls: [],
}));

vi.mock('../../core/config.js', () => ({
    default: {
        onSettingChange: () => {},
        getSetting: () => false,
        COLOR_TEXT_SECONDARY: '#999',
        COLOR_ACCENT: '#5b8def',
        COLOR_LOSS: '#e03131',
        COLOR_PROFIT: '#4ade80',
        COLOR_WARNING: '#ffa500',
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => stub.currentCharacterId,
        getInitClientData: () => ({ abilityDetailMap: {} }),
        hasTalismansLoaded: () => stub.ownedTalismans !== null,
        getCharacterTalismans: () => stub.ownedTalismans || [],
        characterData: { character: { id: 7, name: 'Me' }, characterAbilities: [] },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key) => (key === 'currentProfileId' ? stub.storedProfileId : stub.storedFormat),
        set: async (key, value) => {
            stub.storedFormat = value;
        },
        getJSON: async () => null,
        setJSON: async () => {},
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('./score-calculator.js', () => ({ calculateCombatScore: () => ({}) }));
vi.mock('../combat/combat-sim-export.js', () => ({
    constructExportObject: async (profileId, singlePlayer) => {
        stub.exportIds.push(['shykai', profileId]);
        return singlePlayer === false ? stub.shykaiParty : stub.shykaiExport;
    },
    getProfileList: () =>
        stub.profileListGate
            ? new Promise((resolve) => stub.profileListGate.push(() => resolve(stub.profileList)))
            : Promise.resolve(stub.profileList),
}));
vi.mock('../combat/combat-sim-export-metz.js', () => ({
    constructMetzCharacterExport: async (profileId) => {
        stub.exportIds.push(['metz', profileId]);
        return stub.metzExport;
    },
    applyLoadoutOverrideToMetzCharacter: (character, override) => ({ ...character, override }),
    constructMetzTeamExport: async (expectedCharacterId, options) => {
        stub.teamCalls.push({ expectedCharacterId, options });
        stub.onTeamBuild?.();
        return [{ name: 'Me', override: options?.selfLoadoutOverride }, { name: 'Teammate' }];
    },
    describePartyProfiles: (...args) => {
        stub.describeCalls.push(args);
        return stub.partyMembers;
    },
}));
vi.mock('../combat/milkonomy-export.js', () => ({
    constructMilkonomyExport: (profileId) => {
        stub.exportIds.push(['milkonomy', profileId]);
        return {};
    },
}));
vi.mock('./character-card-button.js', () => ({
    handleViewCardClick: () => {},
    handleViewCardFromSnapshot: () => {},
}));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('../../utils/timer-registry.js', () => ({
    createTimerRegistry: () => ({
        registerTimeout: () => {},
        scheduleTimeout: (fn, ms) => setTimeout(fn, ms),
        cancelTimeout: (id) => clearTimeout(id),
        clearAll: () => {},
    }),
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: {
        getAllSnapshots: () => stub.snapshots,
        resolveEquipment: () => ({}),
    },
}));
vi.mock('../combat-sim/combat-sim-ui.js', () => ({ default: {} }));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,
    buildPlayerDTOFromProfile: () => ({}),
}));
vi.mock('../../utils/enhancement-worker-manager.js', () => ({ terminateWorkerPool: () => {} }));
// Modelled on the real panel api rather than on what the caller happens to
// reach for. The old stub offered `panel`, `render` and `toggle` only, so a
// caller asking the reliable question -- is it actually on the page -- got a
// stub that could not answer, and a caller trusting the raw handle looked
// correct here while doing nothing on a real page. `isOpen` reports document
// membership, exactly as `simple-panel.js` does.
vi.mock('./build-score-panel.js', () => ({
    buildScorePanel: {
        panel: null,
        isOpen: () => stub.open,
        isFrontmost: () => stub.open && stub.frontmost,
        isMinimized: () => stub.open && stub.minimized,
        expand: () => {
            stub.expands += 1;
            stub.minimized = false;
        },
        render: () => {
            stub.renders += 1;
        },
        show: () => {
            stub.shows += 1;
            stub.open = true;
        },
        hide: () => {
            stub.hides += 1;
            stub.open = false;
        },
        toggle: () => {
            stub.toggles += 1;
            stub.open = !stub.open;
        },
    },
    setScoreSource: () => stub.ownerChanged,
}));
vi.mock('./build-score-row.js', () => ({ readOwnScore: () => null }));

const combatScore = (await import('./combat-score.js')).default;

describe('formatDependency', () => {
    test('known dependencies read as short labels', () => {
        expect(combatScore.formatDependency('/combat_trigger_dependencies/self')).toBe('Self');
        expect(combatScore.formatDependency('/combat_trigger_dependencies/targeted_enemy')).toBe('Target');
        expect(combatScore.formatDependency('/combat_trigger_dependencies/all_enemies')).toBe('All Enemies');
        expect(combatScore.formatDependency('/combat_trigger_dependencies/all_allies')).toBe('All Allies');
    });

    test('an unknown dependency falls back to a de-slugged tail', () => {
        expect(combatScore.formatDependency('/combat_trigger_dependencies/random_ally')).toBe('random ally');
    });
});

describe('formatCondition', () => {
    test('known conditions read as short labels', () => {
        expect(combatScore.formatCondition('/combat_trigger_conditions/current_hp')).toBe('HP');
        expect(combatScore.formatCondition('/combat_trigger_conditions/missing_hp')).toBe('Missing HP');
        expect(combatScore.formatCondition('/combat_trigger_conditions/current_mp')).toBe('MP');
    });

    test('an unknown condition is title-cased from its hrid tail', () => {
        expect(combatScore.formatCondition('/combat_trigger_conditions/enemy_count')).toBe('Enemy Count');
    });
});

describe('formatComparator', () => {
    test('known comparators map to their symbol or phrase', () => {
        expect(combatScore.formatComparator('/combat_trigger_comparators/greater_than_equal')).toBe('≥');
        expect(combatScore.formatComparator('/combat_trigger_comparators/less_than_equal')).toBe('≤');
        expect(combatScore.formatComparator('/combat_trigger_comparators/greater_than')).toBe('>');
        expect(combatScore.formatComparator('/combat_trigger_comparators/less_than')).toBe('<');
        expect(combatScore.formatComparator('/combat_trigger_comparators/equal')).toBe('=');
        expect(combatScore.formatComparator('/combat_trigger_comparators/is_active')).toBe('is active');
        expect(combatScore.formatComparator('/combat_trigger_comparators/is_inactive')).toBe('is inactive');
    });

    test('an unknown comparator falls back to its de-slugged tail', () => {
        expect(combatScore.formatComparator('/combat_trigger_comparators/roughly_equal')).toBe('roughly equal');
    });
});

describe('formatTriggerCondition', () => {
    test('a value comparator reads as dependency: condition comparator value', () => {
        const text = combatScore.formatTriggerCondition({
            dependencyHrid: '/combat_trigger_dependencies/self',
            conditionHrid: '/combat_trigger_conditions/current_hp',
            comparatorHrid: '/combat_trigger_comparators/less_than_equal',
            value: 50,
        });

        expect(text).toBe('Self: HP ≤ 50');
    });

    test('is_active/is_inactive never appends a trailing value', () => {
        const text = combatScore.formatTriggerCondition({
            dependencyHrid: '/combat_trigger_dependencies/targeted_enemy',
            conditionHrid: '/combat_trigger_conditions/current_hp',
            comparatorHrid: '/combat_trigger_comparators/is_active',
            value: 999,
        });

        expect(text).toBe('Target: HP is active');
        expect(text).not.toContain('999');
    });
});

describe('formatTriggers', () => {
    test('no conditions reads as "No trigger", not an empty string', () => {
        expect(combatScore.formatTriggers([])).toBe('No trigger');
        expect(combatScore.formatTriggers(null)).toBe('No trigger');
        expect(combatScore.formatTriggers(undefined)).toBe('No trigger');
    });

    test('multiple conditions are joined with AND, in the given order', () => {
        const text = combatScore.formatTriggers([
            {
                dependencyHrid: '/combat_trigger_dependencies/self',
                conditionHrid: '/combat_trigger_conditions/current_hp',
                comparatorHrid: '/combat_trigger_comparators/less_than',
                value: 30,
            },
            {
                dependencyHrid: '/combat_trigger_dependencies/targeted_enemy',
                conditionHrid: '/combat_trigger_conditions/current_mp',
                comparatorHrid: '/combat_trigger_comparators/greater_than',
                value: 10,
            },
        ]);

        expect(text).toBe('Self: HP < 30 AND Target: MP > 10');
    });
});

describe('getAbilitiesSpriteUrl / getItemsSpriteUrl', () => {
    test('null when no matching sprite sheet is on the page', () => {
        document.body.innerHTML = '';
        expect(combatScore.getAbilitiesSpriteUrl()).toBeNull();
        expect(combatScore.getItemsSpriteUrl()).toBeNull();
    });

    test('reads the sheet path (without the fragment) from the use element', () => {
        document.body.innerHTML = `
            <svg><use href="/sprites/abilities_sprite.svg?v=3#fireball"></use></svg>
            <svg><use href="/sprites/items_sprite.svg?v=3#bronze_bar"></use></svg>
        `;

        expect(combatScore.getAbilitiesSpriteUrl()).toBe('/sprites/abilities_sprite.svg?v=3');
        expect(combatScore.getItemsSpriteUrl()).toBe('/sprites/items_sprite.svg?v=3');
    });
});

describe('buildGuildShrineHTML', () => {
    /**
     * A scored profile with shrine levels read off the current character.
     * @param {Object} overrides - Fields to change
     * @returns {Object} scoreData in the shape `calculateCombatScore` returns
     */
    function scored(overrides = {}) {
        return {
            guildShrineKnown: true,
            guildShrineCombat: 12,
            guildShrineCombatTokens: 340,
            skillerGuildShrine: 3,
            skillerGuildShrineTokens: 60,
            breakdown: { guildShrinesCombat: [{ name: 'Force 4', value: '12.0' }] },
            skillerBreakdown: { guildShrines: [{ name: 'Scholar 2', value: '3.0' }] },
            ...overrides,
        };
    }

    test('the combat line reads the combat figure and lists its shrines', () => {
        const html = combatScore.buildGuildShrineHTML(scored(), 'combat');

        expect(html).toContain('Guild Shrine: 12');
        expect(html).toContain('Force 4');
        expect(html).toContain('id="mwi-guild-shrine-toggle"');
        expect(html).not.toContain('Scholar 2');
    });

    test('the skiller line reads the skilling figure and its own shrines', () => {
        const html = combatScore.buildGuildShrineHTML(scored(), 'skiller');

        expect(html).toContain('Guild Shrine: 3');
        expect(html).toContain('Scholar 2');
        expect(html).toContain('id="mwi-skiller-guild-shrine-toggle"');
        expect(html).not.toContain('Force 4');
    });

    test('tokens are named in the tooltip and never in the score', () => {
        const html = combatScore.buildGuildShrineHTML(scored(), 'combat');

        expect(html).toContain('340 guild tokens');
        expect(html).toContain('Guild Shrine: 12');
    });

    test("another player's profile draws no line at all, rather than a zero", () => {
        const html = combatScore.buildGuildShrineHTML(
            {
                guildShrineKnown: false,
                guildShrineCombat: 0,
                skillerGuildShrine: 0,
                breakdown: {},
                skillerBreakdown: {},
            },
            'combat'
        );

        expect(html).toBe('');
    });

    test('a shared profile missing every shrine field neither throws nor shows a zero', () => {
        expect(combatScore.buildGuildShrineHTML({ breakdown: {}, skillerBreakdown: {} }, 'combat')).toBe('');
        expect(combatScore.buildGuildShrineHTML({}, 'skiller')).toBe('');
        expect(combatScore.buildGuildShrineHTML(null, 'combat')).toBe('');
    });

    test('a character who has bought nothing gets no line either', () => {
        const html = combatScore.buildGuildShrineHTML(
            scored({ guildShrineCombat: 0, guildShrineCombatTokens: 0, breakdown: { guildShrinesCombat: [] } }),
            'combat'
        );

        expect(html).toBe('');
    });
});

describe('buildAbilitiesTriggersHTML', () => {
    test('empty when the profile has no abilities and no triggers at all', () => {
        document.body.innerHTML = '';
        expect(combatScore.buildAbilitiesTriggersHTML({ profile: {} })).toBe('');
    });

    test('an ability with no configured trigger reads as "No trigger"', () => {
        document.body.innerHTML = `<svg><use href="/sprites/abilities_sprite.svg#fireball"></use></svg>`;

        const html = combatScore.buildAbilitiesTriggersHTML({
            profile: { equippedAbilities: [{ abilityHrid: '/abilities/fireball' }] },
        });

        expect(html).toContain('No trigger');
        expect(html).toContain('#fireball');
    });

    test('an ability with a configured trigger renders the formatted condition', () => {
        document.body.innerHTML = `<svg><use href="/sprites/abilities_sprite.svg#fireball"></use></svg>`;

        const html = combatScore.buildAbilitiesTriggersHTML({
            profile: {
                equippedAbilities: [{ abilityHrid: '/abilities/fireball' }],
                abilityCombatTriggersMap: {
                    '/abilities/fireball': [
                        {
                            dependencyHrid: '/combat_trigger_dependencies/targeted_enemy',
                            conditionHrid: '/combat_trigger_conditions/current_hp',
                            comparatorHrid: '/combat_trigger_comparators/less_than_equal',
                            value: 50,
                        },
                    ],
                },
            },
        });

        expect(html).toContain('Target: HP ≤ 50');
    });

    test('without the abilities sprite on the page, abilities are skipped even if present', () => {
        document.body.innerHTML = '';

        const html = combatScore.buildAbilitiesTriggersHTML({
            profile: { equippedAbilities: [{ abilityHrid: '/abilities/fireball' }] },
        });

        expect(html).not.toContain('fireball');
    });

    test('a "Food & Drinks" heading only appears when abilities are also present', () => {
        document.body.innerHTML = `
            <svg><use href="/sprites/abilities_sprite.svg#fireball"></use></svg>
            <svg><use href="/sprites/items_sprite.svg#tea"></use></svg>
        `;

        const html = combatScore.buildAbilitiesTriggersHTML({
            profile: {
                equippedAbilities: [{ abilityHrid: '/abilities/fireball' }],
                consumableTriggers: {},
                consumableCombatTriggersMap: { '/items/tea': [] },
            },
        });

        expect(html).toContain('Food & Drinks');

        const withoutAbilities = combatScore.buildAbilitiesTriggersHTML({
            profile: { consumableCombatTriggersMap: { '/items/tea': [] } },
        });

        expect(withoutAbilities).not.toContain('Food & Drinks');
    });
});

describe('the breakdown link', () => {
    /**
     * A scored profile, in the shape `showScorePanel` draws.
     * @param {number} characterId - Whose profile this is
     * @returns {{profileData: Object, scoreData: Object}}
     */
    function profile(characterId) {
        return {
            profileData: { profile: { sharableCharacter: { id: characterId, name: 'Someone' } } },
            scoreData: {
                total: 300,
                house: 50,
                ability: 100,
                equipment: 150,
                skillerTotal: 90,
                skillerEquipment: 90,
                equipmentHidden: false,
                hasEquipmentData: true,
                breakdown: { houses: [], abilities: [], equipment: [] },
                skillerBreakdown: { equipment: [] },
            },
        };
    }

    beforeEach(() => {
        document.body.innerHTML = '';
        stub.currentCharacterId = 7;
        stub.toggles = 0;
        stub.renders = 0;
        stub.shows = 0;
        stub.hides = 0;
        stub.open = false;
        stub.ownerChanged = false;
        stub.frontmost = true;
        stub.minimized = false;
        stub.expands = 0;
        combatScore.currentPanel = null;
    });

    test.each([
        ['unknown', { talismanCombat: 40 }, ''],
        ['none slotted', { talismanKnown: true, talismanCombat: 0 }, ''],
        ['some', { talismanKnown: true, talismanCombat: 40 }, 'Without talismans: 260'],
        ['incomplete', { talismanKnown: true, talismanCombat: 40, incomplete: true }, 'Without talismans: ≥ 260'],
    ])(
        'the total without talismans, %s: on hover and after a redraw, not under Talismans',
        (_name, extra, expected) => {
            const { profileData, scoreData } = profile(8);
            Object.assign(scoreData, extra);
            combatScore.showScorePanel(profileData, scoreData, document.createElement('div'));
            const total = document.querySelector('#mwi-score-toggle');
            expect(total.title).toBe(expected);

            total.click();
            expect(total.title).toBe(expected);
            const talismans = document.querySelector('#mwi-talisman-breakdown')?.textContent.trim() ?? '';
            expect(talismans).toBe('');
        }
    );

    test('hidden equipment is named on the skiller score too, folded and unfolded', () => {
        const { profileData, scoreData } = profile(8);
        Object.assign(scoreData, { equipmentHidden: true, hasEquipmentData: false, skillerTotal: 0 });
        combatScore.showScorePanel(profileData, scoreData, document.createElement('div'));
        const toggle = document.querySelector('#mwi-skiller-score-toggle');

        expect(toggle.textContent).toContain('(Equipment hidden)');
        toggle.click();
        expect(toggle.textContent).toContain('(Equipment hidden)');
    });

    test('a hidden equipment row says so rather than reading 0.0, folded and unfolded', () => {
        const { profileData, scoreData } = profile(8);
        Object.assign(scoreData, {
            equipmentHidden: true,
            hasEquipmentData: false,
            equipment: 0,
            skillerEquipment: 0,
        });
        combatScore.showScorePanel(profileData, scoreData, document.createElement('div'));

        for (const id of ['#mwi-equipment-toggle', '#mwi-skiller-equipment-toggle']) {
            const row = document.querySelector(id);
            expect(row.textContent.trim()).toBe('+ Equipment: hidden');
            row.click();
            expect(row.textContent.trim()).toBe('- Equipment: hidden');
        }
    });

    test('your own profile offers a way through to the breakdown', () => {
        const { profileData, scoreData } = profile(7);
        combatScore.showScorePanel(profileData, scoreData, document.createElement('div'));

        expect(document.querySelector('#mwi-score-breakdown-link')).not.toBeNull();
    });

    test('the first click opens it, even when a stale handle is left behind', () => {
        // The reported failure: the link did nothing at all. `openBreakdown`
        // redrew whenever the owner changed and a `panel` handle existed, but
        // the handle outlives an element torn off the page, so it redrew
        // something invisible and returned. Measured live, the panel toggled
        // cleanly once built and only the first press was swallowed.
        stub.open = false;
        stub.ownerChanged = true;
        const { profileData, scoreData } = profile(7);
        combatScore.showScorePanel(profileData, scoreData, document.createElement('div'));

        document.querySelector('#mwi-score-breakdown-link').click();

        expect(stub.shows).toBe(1);
        expect(stub.renders).toBe(0);
    });

    test('clicking it again on the same profile puts it away', () => {
        stub.open = true;
        stub.ownerChanged = false;
        const { profileData, scoreData } = profile(7);
        combatScore.showScorePanel(profileData, scoreData, document.createElement('div'));

        document.querySelector('#mwi-score-breakdown-link').click();

        expect(stub.hides).toBe(1);
    });

    test('a press on a panel the user cannot see shows it instead of putting it away', () => {
        // Restored open after a refresh, underneath another panel at the same
        // default position: hiding it here is indistinguishable from the link
        // doing nothing, which is exactly how this was reported
        stub.open = true;
        stub.ownerChanged = false;
        stub.frontmost = false;
        const { profileData, scoreData } = profile(7);
        combatScore.showScorePanel(profileData, scoreData, document.createElement('div'));

        document.querySelector('#mwi-score-breakdown-link').click();

        expect(stub.hides).toBe(0);
        expect(stub.shows).toBe(1);
    });

    test('a press on a minimized panel unfolds it instead of putting it away', () => {
        stub.open = true;
        stub.ownerChanged = false;
        stub.minimized = true;
        const { profileData, scoreData } = profile(7);
        combatScore.showScorePanel(profileData, scoreData, document.createElement('div'));

        document.querySelector('#mwi-score-breakdown-link').click();

        expect(stub.hides).toBe(0);
        expect(stub.expands).toBe(1);
    });

    test('an open panel pointed at another profile redraws, and is raised, rather than closing', () => {
        // Closing here would read as the link failing, on the press where the
        // player most expects to see something
        stub.open = true;
        stub.ownerChanged = true;
        const { profileData, scoreData } = profile(99);
        combatScore.showScorePanel(profileData, scoreData, document.createElement('div'));

        document.querySelector('#mwi-score-breakdown-link').click();

        expect(stub.renders).toBe(1);
        expect(stub.hides).toBe(0);
        // Redrawing a buried panel is the same nothing as closing one
        expect(stub.shows).toBe(1);
    });

    test("another player's profile offers the same link, named after them", () => {
        const { profileData, scoreData } = profile(99);
        combatScore.showScorePanel(profileData, scoreData, document.createElement('div'));

        const link = document.querySelector('#mwi-score-breakdown-link');
        expect(link).not.toBeNull();
        expect(link.title).toContain("Someone's score");
    });

    test('a payload with no character id at all is not treated as yours', () => {
        expect(combatScore.isOwnProfile({ profile: {} })).toBe(false);
        expect(combatScore.isOwnProfile(null)).toBe(false);
    });

    test('the id is found wherever the payload happens to carry it', () => {
        expect(combatScore.isOwnProfile({ profile: { characterSkills: [{ characterID: 7 }] } })).toBe(true);
        expect(combatScore.isOwnProfile({ profile: { character: { id: 7 } } })).toBe(true);
        expect(combatScore.isOwnProfile({ profile: { character: { id: 8 } } })).toBe(false);
    });
});

describe('sim export split button', () => {
    /**
     * A scored profile in the shape `showScorePanel` needs to draw without throwing.
     * @param {number} characterId - Whose profile this is
     * @returns {Object} profileData
     */
    function profileData(characterId) {
        return { profile: { sharableCharacter: { id: characterId, name: 'Someone' } } };
    }

    const scoreData = {
        total: 0,
        house: 0,
        ability: 0,
        equipment: 0,
        skillerTotal: 0,
        skillerEquipment: 0,
        equipmentHidden: false,
        hasEquipmentData: true,
        breakdown: { houses: [], abilities: [], equipment: [] },
        skillerBreakdown: { equipment: [] },
    };

    let clipboardText;

    /**
     * Let the microtask queue drain so the async format lookup (`getSimExportFormat`)
     * and export handlers settle before assertions run.
     */
    async function flush() {
        for (let i = 0; i < 5; i++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
    }

    beforeEach(() => {
        document.body.innerHTML = '';
        stub.currentCharacterId = 7;
        stub.storedFormat = null;
        stub.storedProfileId = null;
        stub.exportIds = [];
        stub.metzExport = { source: 'metz' };
        stub.shykaiExport = { exportObj: { player: {}, source: 'shykai' } };
        stub.snapshots = [];
        combatScore.currentPanel = null;
        clipboardText = null;
        Object.defineProperty(navigator, 'clipboard', {
            value: {
                writeText: async (text) => {
                    clipboardText = text;
                },
            },
            configurable: true,
        });
    });

    test('default copies the Metz JSON', async () => {
        combatScore.showScorePanel(profileData(99), scoreData, document.createElement('div'));
        await flush();

        document.querySelector('#mwi-combat-sim-export-btn').click();
        await flush();

        expect(clipboardText).toBe(JSON.stringify(stub.metzExport));
    });

    test('the panel carries the party list, a format change redraws it and disable stops it', async () => {
        const mount = vi.spyOn(combatScore.partyList, 'mount');
        const refresh = vi.spyOn(combatScore.partyList, 'refresh');
        const stop = vi.spyOn(combatScore.partyList, 'stop');
        combatScore.showScorePanel(profileData(99), scoreData, document.createElement('div'));
        await flush();

        const element = document.querySelector('#mwi-combat-score-panel #mwi-party-export-list');
        expect(mount).toHaveBeenCalledWith(element, expect.objectContaining({ characterID: 99 }));

        document.querySelector('#mwi-combat-sim-format-btn').click();
        document.querySelector('.mwi-combat-sim-format-option[data-format="shykai"]').click();
        await flush();
        expect(refresh).toHaveBeenCalled();

        combatScore.disable();
        expect(stop).toHaveBeenCalled();
        expect(element.isConnected).toBe(false);
        vi.restoreAllMocks();
    });

    test('every export copies the profile the panel shows, not the one another tab opened last', async () => {
        combatScore.showScorePanel(profileData(99), scoreData, document.createElement('div'));
        await flush();
        // Another tab, on another character, opened a different profile: the key is shared by every tab
        stub.storedProfileId = 55;
        stub.exportIds = [];

        document.querySelector('#mwi-combat-sim-export-btn').click();
        await flush();
        document.querySelector('#mwi-combat-sim-format-btn').click();
        document.querySelector('.mwi-combat-sim-format-option[data-format="shykai"]').click();
        await flush();
        document.querySelector('#mwi-milkonomy-export-btn').click();
        await flush();

        expect(stub.exportIds).toEqual([
            ['metz', 99],
            ['shykai', 99],
            ['milkonomy', 99],
        ]);
    });

    test.each([
        ['hides their equipment', { hideWearableItems: true, wearableItemMap: {} }, '✓ Copied, no gear'],
        [
            'shows gear',
            { wearableItemMap: { '/item_locations/head': { itemHrid: '/items/red_culinary_hat' } } },
            '✓ Copied',
        ],
    ])('every export of a profile that %s says what was copied', async (_name, profile, status) => {
        stub.profileList = [{ characterID: 99, characterName: 'Other', timestamp: Date.now(), profile }];
        combatScore.showScorePanel(profileData(99), scoreData, document.createElement('div'));
        await flush();

        const sim = document.querySelector('#mwi-combat-sim-export-btn');
        const milkonomy = document.querySelector('#mwi-milkonomy-export-btn');
        for (const button of [sim, milkonomy]) {
            button.click();
            await flush();
            expect(button.textContent).toBe(status);
        }
        stub.profileList = [];
    });

    test('pressing an export twice before its status clears still puts the button label back', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const settle = () => vi.advanceTimersByTimeAsync(0);
            combatScore.showScorePanel(profileData(99), scoreData, document.createElement('div'));
            await settle();
            const sim = document.querySelector('#mwi-combat-sim-export-btn');
            const milkonomy = document.querySelector('#mwi-milkonomy-export-btn');

            for (const button of [sim, milkonomy]) {
                button.click();
                await settle();
                expect(button.textContent).toBe('✓ Copied');
                await vi.advanceTimersByTimeAsync(1000);
                // A second press while the first status is still showing
                button.click();
                await settle();
            }
            await vi.advanceTimersByTimeAsync(5000);

            expect(sim.textContent).toBe('Metz Sim Export');
            expect(milkonomy.textContent).toBe('Milkonomy Export');
        } finally {
            vi.useRealTimers();
        }
    });

    test('changing the format while a status shows leaves the new format named on the button', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const settle = () => vi.advanceTimersByTimeAsync(0);
            combatScore.showScorePanel(profileData(99), scoreData, document.createElement('div'));
            await settle();
            const sim = document.querySelector('#mwi-combat-sim-export-btn');
            sim.click();
            await settle();
            await vi.advanceTimersByTimeAsync(1000);
            document.querySelector('#mwi-combat-sim-format-btn').click();
            document.querySelector('.mwi-combat-sim-format-option[data-format="shykai"]').click();
            await settle();
            await vi.advanceTimersByTimeAsync(5000);
            expect(sim.textContent).not.toBe('Metz Sim Export');
            expect(sim.textContent).toContain('Shykai');
        } finally {
            vi.useRealTimers();
        }
    });

    test('choosing Shykai copies the single-player export shape and persists the choice', async () => {
        combatScore.showScorePanel(profileData(99), scoreData, document.createElement('div'));
        await flush();

        document.querySelector('#mwi-combat-sim-format-btn').click();
        document.querySelector('.mwi-combat-sim-format-option[data-format="shykai"]').click();
        await flush();

        expect(clipboardText).toBe(JSON.stringify(stub.shykaiExport.exportObj));
        expect(stub.storedFormat).toBe('shykai');
    });

    test('a stored Shykai choice is honored on the next panel', async () => {
        stub.storedFormat = 'shykai';
        combatScore.showScorePanel(profileData(99), scoreData, document.createElement('div'));
        await flush();

        expect(document.querySelector('#mwi-combat-sim-export-btn').textContent).toBe('Shykai Sim Export');

        document.querySelector('#mwi-combat-sim-export-btn').click();
        await flush();

        expect(clipboardText).toBe(JSON.stringify(stub.shykaiExport.exportObj));
    });

    test('the loadout-override path honors each format', async () => {
        const snapshot = {
            name: 'Raid',
            actionTypeHrid: '/action_types/combat',
            abilities: [{ abilityHrid: '/abilities/fireball', slot: 1 }],
            food: [],
            drinks: [],
            abilityCombatTriggersMap: {},
            consumableCombatTriggersMap: {},
        };

        const metzResult = await combatScore.buildSnapshotExportString('metz', snapshot);
        expect(JSON.parse(metzResult)).toMatchObject({ source: 'metz', override: expect.any(Object) });

        const shykaiResult = await combatScore.buildSnapshotExportString('shykai', snapshot);
        const parsedShykai = JSON.parse(shykaiResult);
        expect(parsedShykai.source).toBe('shykai');
        // slot 1 (1-based) maps to the sim's normal-ability index 1, matching the
        // pre-Metz-port Shykai override that this format restores exactly.
        expect(parsedShykai.abilities[1]).toEqual({ abilityHrid: '/abilities/fireball', level: 1 });
    });

    test('own profile shows exactly one caret, with FORMAT and loadout sections in its menu', async () => {
        stub.snapshots = [
            {
                name: 'Raid',
                actionTypeHrid: '/action_types/combat',
                abilities: [],
                food: [],
                drinks: [],
                abilityCombatTriggersMap: {},
                consumableCombatTriggersMap: {},
            },
        ];
        combatScore.showScorePanel(profileData(stub.currentCharacterId), scoreData, document.createElement('div'));
        await flush();

        // The export button plus exactly one caret -- the old separate loadout
        // caret next to it is gone.
        const carets = document.querySelectorAll('#mwi-combat-sim-wrapper > button');
        expect(carets.length).toBe(2);

        const dropdown = document.querySelector('#mwi-combat-sim-format-dropdown');
        expect(dropdown.querySelectorAll('.mwi-combat-sim-format-option').length).toBe(2);

        const loadoutSection = document.querySelector('#mwi-combat-sim-loadout-section');
        expect(loadoutSection.style.display).toBe('block');
        const loadoutOptions = dropdown.querySelectorAll('.mwi-combat-sim-loadout-option');
        expect(loadoutOptions.length).toBe(1);
        expect(loadoutOptions[0].textContent).toBe('Raid');
    });

    test("another player's menu has only the FORMAT section, even with saved loadouts of your own", async () => {
        stub.snapshots = [
            {
                name: 'Raid',
                actionTypeHrid: '/action_types/combat',
                abilities: [],
                food: [],
                drinks: [],
                abilityCombatTriggersMap: {},
                consumableCombatTriggersMap: {},
            },
        ];
        combatScore.showScorePanel(profileData(99), scoreData, document.createElement('div'));
        await flush();

        const dropdown = document.querySelector('#mwi-combat-sim-format-dropdown');
        expect(dropdown.querySelectorAll('.mwi-combat-sim-format-option').length).toBe(2);

        const loadoutSection = document.querySelector('#mwi-combat-sim-loadout-section');
        expect(loadoutSection.style.display).toBe('none');
        expect(dropdown.querySelectorAll('.mwi-combat-sim-loadout-option').length).toBe(0);
    });

    test('a loadout item exports in whichever format is currently chosen', async () => {
        const snapshot = {
            name: 'Raid',
            actionTypeHrid: '/action_types/combat',
            abilities: [{ abilityHrid: '/abilities/fireball', slot: 1 }],
            food: [],
            drinks: [],
            abilityCombatTriggersMap: {},
            consumableCombatTriggersMap: {},
        };
        stub.snapshots = [snapshot];
        combatScore.showScorePanel(profileData(stub.currentCharacterId), scoreData, document.createElement('div'));
        await flush();

        document.querySelector('#mwi-combat-sim-format-btn').click();
        document.querySelector('.mwi-combat-sim-loadout-option[data-name="Raid"]').click();
        await flush();
        expect(JSON.parse(clipboardText)).toMatchObject({ source: 'metz', override: expect.any(Object) });

        // Switch format -- the option click above also exports immediately, so
        // clear the clipboard before reading the loadout export that follows.
        document.querySelector('#mwi-combat-sim-format-btn').click();
        document.querySelector('.mwi-combat-sim-format-option[data-format="shykai"]').click();
        await flush();
        clipboardText = null;

        document.querySelector('#mwi-combat-sim-format-btn').click();
        document.querySelector('.mwi-combat-sim-loadout-option[data-name="Raid"]').click();
        await flush();
        expect(JSON.parse(clipboardText).source).toBe('shykai');
    });

    describe('export full party', () => {
        const raid = {
            name: 'Raid',
            actionTypeHrid: '/action_types/combat',
            abilities: [{ abilityHrid: '/abilities/fireball', slot: 2 }],
            food: [],
            drinks: [],
            abilityCombatTriggersMap: {},
            consumableCombatTriggersMap: {},
        };

        beforeEach(() => {
            stub.snapshots = [raid];
            stub.teamCalls = [];
            stub.profileListGate = null;
            stub.partyMembers = [
                {
                    characterId: 'party-1',
                    name: 'Teammate',
                    profile: {},
                    status: { found: true, ageMs: 5 * 60 * 1000, gearless: false, stale: false },
                    warning: null,
                },
                {
                    characterId: 'party-2',
                    name: 'Ghost',
                    profile: null,
                    status: { found: false, ageMs: null, gearless: true, stale: true },
                    warning: { level: 'missing', text: 'Ghost: no cached profile, left out.' },
                },
            ];
        });

        test('each saved loadout offers a party export in either format', async () => {
            combatScore.showScorePanel(profileData(stub.currentCharacterId), scoreData, document.createElement('div'));
            await flush();

            const partyBtn = document.querySelector('.mwi-combat-sim-party-export-option[data-name="Raid"]');
            expect(partyBtn).not.toBeNull();
            expect(partyBtn.style.display).toBe('');

            document.querySelector('#mwi-combat-sim-format-btn').click();
            document.querySelector('.mwi-combat-sim-format-option[data-format="shykai"]').click();
            await flush();
            expect(partyBtn.style.display).toBe('');
        });

        describe('in the Shykai format', () => {
            // As the group builder emits a slot: no name inside it, names travel in playerIDs
            const slotPlayer = () =>
                JSON.stringify({
                    player: {
                        equipment: [
                            { itemLocationHrid: '/item_locations/head', itemHrid: '/items/hat', enhancementLevel: 0 },
                        ],
                    },
                    abilities: [{ abilityHrid: '/abilities/old', level: 1 }],
                    triggerMap: {},
                });
            const BLANK = '{"player":{"equipment":[]},"blank":true}';

            beforeEach(() => {
                stub.shykaiParty = {
                    exportObj: { 1: slotPlayer(), 2: slotPlayer(), 3: BLANK, 4: BLANK, 5: BLANK },
                    playerIDs: ['Teammate', 'Me', 'Player 3', 'Player 4', 'Player 5'],
                    importedPlayerPositions: [true, true, false, false, false],
                    yourSlotIndex: 2,
                };
            });

            test('copying exports the Group Combat slot map with the loadout worn in your slot only', async () => {
                combatScore.showScorePanel(
                    profileData(stub.currentCharacterId),
                    scoreData,
                    document.createElement('div')
                );
                await flush();
                document.querySelector('#mwi-combat-sim-format-btn').click();
                document.querySelector('.mwi-combat-sim-format-option[data-format="shykai"]').click();
                await flush();

                document.querySelector('.mwi-combat-sim-party-export-option[data-name="Raid"]').click();
                await flush();
                expect(document.querySelector('#mwi-party-export-preview').textContent).toContain('All players import');
                document.querySelector('#mwi-party-export-copy-btn').click();
                await flush();

                expect(stub.teamCalls).toHaveLength(0);
                const map = JSON.parse(clipboardText);
                expect(Object.keys(map)).toEqual(['1', '2', '3', '4', '5']);
                for (const slot of Object.values(map)) expect(typeof slot).toBe('string');
                expect(JSON.parse(map[1])).toEqual({ ...JSON.parse(stub.shykaiParty.exportObj[1]), name: 'Teammate' });
                expect(map[3]).toBe(BLANK);
                const mine = JSON.parse(map[2]);
                expect(mine.name).toBe('Me');
                expect(mine.abilities[1]).toEqual({ abilityHrid: '/abilities/fireball', level: 1 });
                expect(mine.player.equipment).toEqual({});
            });

            test('a roster without you in it copies nothing rather than overwriting slot 1', async () => {
                // As the builder reports it: a teammate seated in slot 1, and no slot of yours
                stub.shykaiParty.importedPlayerPositions = [true, false, false, false, false];
                stub.shykaiParty.yourSlotIndex = null;
                combatScore.showScorePanel(
                    profileData(stub.currentCharacterId),
                    scoreData,
                    document.createElement('div')
                );
                await flush();
                document.querySelector('#mwi-combat-sim-format-btn').click();
                document.querySelector('.mwi-combat-sim-format-option[data-format="shykai"]').click();
                await flush();

                document.querySelector('.mwi-combat-sim-party-export-option[data-name="Raid"]').click();
                await flush();
                clipboardText = null;
                document.querySelector('#mwi-party-export-copy-btn').click();
                await flush();

                expect(clipboardText).toBeNull();
            });
        });

        test('the preview lists every member with their profile age before anything is copied', async () => {
            combatScore.showScorePanel(profileData(stub.currentCharacterId), scoreData, document.createElement('div'));
            await flush();

            document.querySelector('.mwi-combat-sim-party-export-option[data-name="Raid"]').click();
            await flush();

            const preview = document.querySelector('#mwi-party-export-preview');
            expect(preview).not.toBeNull();
            expect(preview.textContent).toContain('Me');
            expect(preview.textContent).toContain('Raid');
            expect(preview.textContent).toContain('Teammate');
            expect(preview.textContent).toContain('5 min old');
            expect(preview.textContent).toContain('Ghost');
            expect(preview.textContent).toContain('missing, left out');
            expect(clipboardText).toBeNull();
            expect(stub.teamCalls).toHaveLength(0);
        });

        test('the Metz preview names a member exported in their View Loadout; the Shykai one does not weigh it', async () => {
            stub.describeCalls = [];
            stub.partyMembers = [
                {
                    characterId: 'party-1',
                    name: 'Teammate',
                    profile: {},
                    status: { found: true, ageMs: 2 * 60 * 60 * 1000, gearless: false, stale: false },
                    gearSource: 'loadout',
                    loadoutCapturedAt: Date.now() - 10 * 60 * 1000,
                    warning: { level: 'loadout', text: 'Teammate: gear from their View Loadout (10 min old).' },
                },
            ];
            combatScore.showScorePanel(profileData(stub.currentCharacterId), scoreData, document.createElement('div'));
            await flush();

            document.querySelector('.mwi-combat-sim-party-export-option[data-name="Raid"]').click();
            await flush();
            const preview = document.querySelector('#mwi-party-export-preview');
            expect(preview.textContent).toContain('View Loadout, 10 min old');
            // An informational source note is not a problem to fix
            expect(preview.textContent).not.toContain('refresh it');
            expect(stub.describeCalls.at(-1)[3]).toEqual({ sharedLoadouts: true });

            document.querySelector('#mwi-combat-sim-format-btn').click();
            document.querySelector('.mwi-combat-sim-format-option[data-format="shykai"]').click();
            await flush();
            document.querySelector('.mwi-combat-sim-party-export-option[data-name="Raid"]').click();
            await flush();
            expect(stub.describeCalls.at(-1)[3]).toEqual({ sharedLoadouts: false });
        });

        test('a party that changed after the preview was drawn is shown again, not copied', async () => {
            combatScore.showScorePanel(profileData(stub.currentCharacterId), scoreData, document.createElement('div'));
            await flush();

            document.querySelector('.mwi-combat-sim-party-export-option[data-name="Raid"]').click();
            await flush();
            // Someone joins after the preview was drawn
            stub.partyMembers = [
                ...stub.partyMembers,
                {
                    characterId: 'party-3',
                    name: 'Newcomer',
                    profile: {},
                    status: { found: true, ageMs: 60 * 1000, gearless: false, stale: false },
                    warning: null,
                },
            ];
            document.querySelector('#mwi-party-export-copy-btn').click();
            await flush();

            expect(stub.teamCalls).toHaveLength(0);
            expect(clipboardText).toBeNull();
            expect(document.querySelector('#mwi-party-export-preview').textContent).toContain('Newcomer');
        });

        test('a party that changes while the export is being built is not copied either', async () => {
            combatScore.showScorePanel(profileData(stub.currentCharacterId), scoreData, document.createElement('div'));
            await flush();

            document.querySelector('.mwi-combat-sim-party-export-option[data-name="Raid"]').click();
            await flush();
            // Someone joins while the export reads the party again
            stub.onTeamBuild = () => {
                stub.partyMembers = [
                    ...stub.partyMembers,
                    {
                        characterId: 'party-3',
                        name: 'Newcomer',
                        profile: {},
                        status: { found: true, ageMs: 60 * 1000, gearless: false, stale: false },
                        warning: null,
                    },
                ];
            };
            try {
                document.querySelector('#mwi-party-export-copy-btn').click();
                await flush();

                expect(clipboardText).toBeNull();
                expect(document.querySelector('#mwi-party-export-preview').textContent).toContain('Newcomer');
            } finally {
                stub.onTeamBuild = null;
            }
        });

        test('copying exports the team for this character with the saved loadout on yourself', async () => {
            combatScore.showScorePanel(profileData(stub.currentCharacterId), scoreData, document.createElement('div'));
            await flush();

            document.querySelector('.mwi-combat-sim-party-export-option[data-name="Raid"]').click();
            await flush();
            document.querySelector('#mwi-party-export-copy-btn').click();
            await flush();

            expect(stub.teamCalls).toHaveLength(1);
            expect(stub.teamCalls[0].expectedCharacterId).toBe(stub.currentCharacterId);
            const override = stub.teamCalls[0].options.selfLoadoutOverride;
            // Saved slot 2 lands in native slot index 1, hole in front kept
            expect(override.abilities[0]).toBeNull();
            expect(override.abilities[1]).toEqual({ abilityHrid: '/abilities/fireball', level: 1 });
            expect(JSON.parse(clipboardText).map((entry) => entry.name)).toEqual(['Me', 'Teammate']);
        });

        test('two loadouts clicked before profiles load show the later one, whichever read lands last', async () => {
            stub.snapshots = [raid, { ...raid, name: 'Solo' }];
            combatScore.showScorePanel(profileData(stub.currentCharacterId), scoreData, document.createElement('div'));
            await flush();
            stub.profileListGate = [];

            document.querySelector('.mwi-combat-sim-party-export-option[data-name="Raid"]').click();
            document.querySelector('.mwi-combat-sim-party-export-option[data-name="Solo"]').click();
            await flush();
            const [releaseRaid, releaseSolo] = stub.profileListGate;
            releaseSolo();
            await flush();
            releaseRaid();
            await flush();

            const previews = document.querySelectorAll('#mwi-party-export-preview');
            expect(previews).toHaveLength(1);
            expect(previews[0].textContent).toContain('Solo');
            expect(previews[0].textContent).not.toContain('Raid');
        });

        test('two loadouts sharing a name export the row that was clicked, by id', async () => {
            stub.snapshots = [
                { ...raid, id: '11' },
                { ...raid, id: '22', abilities: [{ abilityHrid: '/abilities/fireball', slot: 3 }] },
            ];
            combatScore.showScorePanel(profileData(stub.currentCharacterId), scoreData, document.createElement('div'));
            await flush();

            document.querySelectorAll('.mwi-combat-sim-party-export-option[data-name="Raid"]')[1].click();
            await flush();
            document.querySelector('#mwi-party-export-copy-btn').click();
            await flush();

            const override = stub.teamCalls[0].options.selfLoadoutOverride;
            // The second row's ability sits in slot 3, not the first row's slot 2
            expect(override.abilities[1]).toBeNull();
            expect(override.abilities[2]).toEqual({ abilityHrid: '/abilities/fireball', level: 1 });
        });

        test('a character switch before copying exports nothing', async () => {
            combatScore.showScorePanel(profileData(stub.currentCharacterId), scoreData, document.createElement('div'));
            await flush();

            document.querySelector('.mwi-combat-sim-party-export-option[data-name="Raid"]').click();
            await flush();
            stub.currentCharacterId = 8;
            document.querySelector('#mwi-party-export-copy-btn').click();
            await flush();

            expect(stub.teamCalls).toHaveLength(0);
            expect(clipboardText).toBeNull();
        });

        test('closing the panel removes the preview and its listeners', async () => {
            combatScore.showScorePanel(profileData(stub.currentCharacterId), scoreData, document.createElement('div'));
            await flush();
            document.querySelector('.mwi-combat-sim-party-export-option[data-name="Raid"]').click();
            await flush();

            document.querySelector('#mwi-score-close-btn').click();

            expect(document.querySelector('#mwi-party-export-preview')).toBeNull();
        });
    });

    test('the menu is gone after teardown', async () => {
        combatScore.showScorePanel(profileData(99), scoreData, document.createElement('div'));
        await flush();

        const removeSpy = vi.spyOn(document, 'removeEventListener');

        document.querySelector('#mwi-score-close-btn').click();

        expect(document.getElementById('mwi-combat-sim-format-dropdown')).toBeNull();
        expect(removeSpy).toHaveBeenCalledWith('click', expect.any(Function));
        expect(removeSpy).toHaveBeenCalledWith('keydown', expect.any(Function));

        removeSpy.mockRestore();
    });
});

describe('loadout export talismans', async () => {
    const { SLOTTED_TALISMANS } = await import('../../__fixtures__/talisman-3a-30404.js');
    const liveSlotted = SLOTTED_TALISMANS.map(({ id: _id, ...row }) => row);
    const loadout = (extra = {}) => ({
        name: 'Raid',
        actionTypeHrid: '/action_types/combat',
        abilities: [],
        food: [],
        drinks: [],
        abilityCombatTriggersMap: {},
        consumableCombatTriggersMap: {},
        ...extra,
    });

    beforeEach(() => {
        stub.ownedTalismans = SLOTTED_TALISMANS;
        stub.shykaiExport = { exportObj: { player: { slottedTalismans: liveSlotted }, source: 'shykai' } };
    });

    test('wearing a loadout exports its own talismans, not the ones slotted now', async () => {
        // The loadout slots only the talisman that is in slot 2 right now, into its slot 1
        const result = JSON.parse(
            await combatScore.buildSnapshotExportString('shykai', loadout({ talismanIdMap: { 1: 2804, 2: 0, 3: 0 } }))
        );
        expect(result.player.slottedTalismans).toEqual([
            { talismanTypeHrid: '/talisman_types/combat', modifiers: SLOTTED_TALISMANS[1].modifiers, slotIndex: 1 },
        ]);
    });

    test('a loadout that names no talismans wears none', async () => {
        const result = JSON.parse(await combatScore.buildSnapshotExportString('shykai', loadout()));
        expect(result.player.slottedTalismans).toEqual([]);
    });

    test('a server that never sent talismans gets no field', async () => {
        stub.ownedTalismans = null;
        const result = JSON.parse(await combatScore.buildSnapshotExportString('shykai', loadout()));
        expect('slottedTalismans' in result.player).toBe(false);
    });

    test('the Metz override carries the loadout talismans in its own slots', () => {
        const slots = (extra) => combatScore.buildMetzSnapshotOverride(loadout(extra)).talismans;

        expect(slots({ talismanIdMap: { 1: 2804, 2: 0, 3: 2907 } })).toEqual([
            { talismanTypeHrid: '/talisman_types/combat', modifiers: SLOTTED_TALISMANS[1].modifiers, slotIndex: 1 },
            { talismanTypeHrid: '/talisman_types/combat', modifiers: SLOTTED_TALISMANS[0].modifiers, slotIndex: 3 },
        ]);
        expect(slots()).toEqual([]);
        stub.ownedTalismans = null;
        expect(slots({ talismanIdMap: { 1: 2804 } })).toEqual([]);
    });

    test('the full-party path swaps only your own slot', async () => {
        const slot = (name) => JSON.stringify({ player: { slottedTalismans: liveSlotted }, name, triggerMap: {} });
        stub.shykaiParty = {
            exportObj: { 1: slot('Teammate'), 2: slot('Me') },
            playerIDs: ['Teammate', 'Me', 'P3', 'P4', 'P5'],
            importedPlayerPositions: [true, true, false, false, false],
            yourSlotIndex: 2,
        };
        const map = await combatScore.buildShykaiPartyExport(loadout({ talismanIdMap: { 1: 2804 } }));
        expect(JSON.parse(map[2]).player.slottedTalismans.map((t) => t.slotIndex)).toEqual([1]);
        expect(JSON.parse(map[1]).player.slottedTalismans).toEqual(liveSlotted);
    });
});
