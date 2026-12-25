/**
 * @vitest-environment happy-dom
 *
 * The Trial Abilities panel, exercised rather than reasoned about.
 *
 * The load-bearing assertion is the dull one: the panel draws every section
 * and none of them reports a failure. Beyond that, the panel's claims are what
 * matter — an honest denominator before the roster is fully captured,
 * `MISSING` only after, and a stat-only sighting drawn as unavailable rather
 * than empty.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

/** The game data the panel reads, swapped between tests */
const game = vi.hoisted(() => ({ abilityDetailMap: {} }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ abilityDetailMap: game.abilityDetailMap }),
        getCurrentCharacterId: () => 'me',
        on: () => {},
        off: () => {},
    },
}));

/** What a sync pull stored, by key; everything else reads as absent */
const pulledDisk = vi.hoisted(() => ({ keys: {}, refuse: false, gate: null, commitGate: null }));

// Sessions and geometry live in IndexedDB, which is not what this file is about
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key) => pulledDisk.keys[key] ?? null,
        set: async () => {},
        getJSON: async () => null,
        setJSON: async () => {},
        tryGet: async (key) => ({ found: key in pulledDisk.keys, value: pulledDisk.keys[key] ?? null }),
        update: async (key, mutate) => {
            if (pulledDisk.gate) await pulledDisk.gate;
            // A failed transaction: nothing read, nothing written, nothing queued
            if (pulledDisk.refuse) return null;
            const next = mutate(pulledDisk.keys[key], key in pulledDisk.keys);
            if (next !== undefined) pulledDisk.keys[key] = next;
            if (pulledDisk.commitGate) await pulledDisk.commitGate;
            return { written: next !== undefined, value: pulledDisk.keys[key] };
        },
    },
}));

vi.mock('../../utils/panel-geometry.js', () => ({
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
    restoreGeometry: () => {},
    saveGeometry: () => {},
    saveOpenState: async () => {},
    wasOpen: async () => false,
    reopenIfLeftOpen: async () => {},
    markPanelInteracted: () => {},
}));

/** The loadout capture, reduced to the two calls the panel makes */
const capture = vi.hoisted(() => ({ listeners: [], players: {} }));

vi.mock('./guild-loadout-capture.js', () => ({
    default: {
        onCaptured: (listener) => {
            capture.listeners.push(listener);
            return () => {
                capture.listeners = capture.listeners.filter((entry) => entry !== listener);
            };
        },
        forPlayer: (name) =>
            capture.players[
                String(name || '')
                    .trim()
                    .toLowerCase()
            ] || null,
    },
}));

/** The View Loadout game core, swapped between tests (null = unavailable) */
const viewLoadoutState = vi.hoisted(() => ({ core: null }));

vi.mock('../../utils/profile-command.js', async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, getGameCore: () => viewLoadoutState.core };
});

const { guildTrialAbilities, SESSION_MAX_AGE_MS } = await import('./guild-trial-abilities.js');
const feature = (await import('./guild-trial-abilities-ui.js')).default;
const {
    guildTrialAbilitiesPanel,
    setControls,
    openTrialAbilitiesPanel,
    openNextTrialUnit,
    retryTrialUnit,
    resetTrialUnitRequests,
    resetControls,
    tierRangeLabel,
    headerLine,
    completionLine,
    staleSessionNote,
    classTagText,
    openTrialUnitFor,
    isAwaitingCapture,
    auraGapText,
    CHIP_LIMIT,
    offPlanExportText,
    snapshotFromViewLoadout,
    captureSourceLabel,
    COMBAT_TRIAL_KIND,
} = await import('./guild-trial-abilities-ui.js');
const { resetPlanUi, resetChipUi, resetFetchNext, resetPretrialUi } = await import('./guild-trial-abilities-ui.js');
const { guildXPTracker } = await import('./guild-xp-tracker.js');
const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
const guildTrialPlan = (await import('./guild-trial-plan.js')).default;
const { flushPersistedRecords } = await import('../../utils/persisted-record.js');
const { REQUEST_TIMEOUT_MS } = await import('./guild-member-skills.js');
const memberSkills = (await import('./guild-member-skills.js')).default;
const { handleLoadoutShared, _resetViewLoadout, fetchLoadout, VIEW_LOADOUT_CONTEXT } =
    await import('../../utils/view-loadout.js');

/** A `loadout_shared` reply for a guild-trial capture, in the shape measured on the test server */
function loadoutReply(characterId, name, abilities = []) {
    return {
        type: 'loadout_shared',
        loadout: {
            sharableCharacter: { name },
            hasLoadout: true,
            wearableItemMap: {},
            equippedAbilities: abilities.map((ability, index) => ({
                abilityHrid: ability.hrid,
                level: ability.level,
                slotNumber: index,
                characterID: characterId,
            })),
            combatConsumables: [],
            abilityCombatTriggersMap: {},
            consumableCombatTriggersMap: {},
        },
    };
}

const NOW = 1_800_000_000_000;

const aura = (name) => ({
    name,
    isSpecialAbility: true,
    abilityEffects: [{ effectType: '/ability_effect_types/buff', targetType: 'allAllies', buffs: [{}] }],
});

/** A snapshot as the loadout store would hand it back */
function snapshot(name, characterId, abilities, over = {}) {
    return {
        name,
        characterId,
        abilities,
        abilitiesAuthoritative: true,
        source: 'battle_unit_fetched',
        at: NOW,
        ...over,
    };
}

/** Tell the listeners a sheet landed, whatever the store now holds for them */
function announce(event) {
    for (const listener of [...capture.listeners]) {
        listener({ abilitiesAuthoritative: true, characterId: null, ...event });
    }
}

/** Put a snapshot in the store and announce it, as a landed sheet would */
function land(snap) {
    capture.players[snap.name.toLowerCase()] = snap;
    announce({
        characterId: snap.characterId ?? null,
        name: snap.name,
        source: snap.source,
        abilitiesAuthoritative: snap.abilitiesAuthoritative === true,
        at: snap.at,
    });
}

const text = () => guildTrialAbilitiesPanel.panel.textContent;
const FAILED = 'could not be drawn';

/** The card whose heading starts with the given text */
function card(title) {
    for (const heading of guildTrialAbilitiesPanel.panel.querySelectorAll('div')) {
        // Collapsible headings carry a ▾/▸ state marker before the title
        const text = (heading.firstChild?.textContent || '').replace(/^[▾▸]\s*/, '');
        if (text.startsWith(title)) return heading;
    }
    return null;
}

const button = (label) =>
    [...guildTrialAbilitiesPanel.panel.querySelectorAll('button')].find((el) => el.textContent === label);

describe('trial abilities panel', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        document.body.replaceChildren();
        game.abilityDetailMap = {
            '/abilities/fierce_aura': aura('Fierce Aura'),
            '/abilities/aqua_aura': aura('Aqua Aura'),
            '/abilities/sweep': { name: 'Sweep', isSpecialAbility: false, abilityEffects: [] },
        };
        capture.listeners = [];
        capture.players = {};
        _resetViewLoadout();
        viewLoadoutState.core = null;
        resetTrialUnitRequests();
        resetPlanUi();
        resetChipUi();
        resetFetchNext();
        resetPretrialUi();
        guildXPTracker.memberMeta = {};
        guildXPTracker.currentWeekStartAt = null;
        // `controls` is module state: a test that wires its own openNext /
        // retryCurrent / captureFor replaces the built-in action for every
        // test that follows, so a chip press lands in the previous test's spy
        // instead of clicking a unit box
        resetControls();
        pulledDisk.keys = {};
    });

    afterEach(() => {
        vi.restoreAllMocks();
        feature.cleanup();
        // A panel remembers its state between openings; a test must not
        guildTrialAbilities.session = null;
        guildTrialAbilities.roster = [];
        guildTrialAbilities.guildName = null;
        guildTrialAbilities.currentTier = null;
        guildTrialAbilities.casts = {};
        guildTrialPlan.record?.set({});
        guildTrialPlan.cache = null;
        vi.useRealTimers();
    });

    test('header counts the roster and hedges the coverage while collecting', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice', 'Bob', 'Cara']);
        guildTrialAbilities.setTier(4);
        guildTrialAbilities.recordCapture(snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]));

        openTrialAbilitiesPanel();
        expect(text()).toContain('Trial abilities — 1/3 captured');
        expect(text()).toContain('2 players still need Battle Info');
        expect(text()).toContain('Aura coverage is read against the 1 captured so far');
        expect(text()).toContain('T4');
        expect(text()).not.toContain(FAILED);
    });

    test('a complete single-tier roster reads "on T4"; mixed tiers read "across"', () => {
        expect(completionLine({ complete: true, capturedCount: 2, rosterCount: 2, capturedTiers: [4] })).toBe(
            '2/2 captured on T4'
        );
        expect(
            completionLine({ complete: true, capturedCount: 5, rosterCount: 5, capturedTiers: [4, 5], captureTier: 4 })
        ).toBe('5/5 captured across T4-T5');
        expect(completionLine({ complete: false })).toBeNull();
        expect(tierRangeLabel([5, 4, 5])).toBe('T4-T5');
        expect(headerLine({ capturedCount: 42, rosterCount: 50 })).toBe('Trial abilities — 42/50 captured');
    });

    test('a session outliving the trial hour is named as the last trial’s', async () => {
        // The trial ended and the panel is opened afterwards: the completed
        // roster stays viewable, headed as the last trial's rather than posing
        // as a capture of one that is not running
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice']);
        guildTrialAbilities.setTier(4);
        guildTrialAbilities.recordCapture(snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]));

        vi.setSystemTime(NOW + SESSION_MAX_AGE_MS + 30 * 60_000);
        openTrialAbilitiesPanel();

        expect(text()).toContain('From the last trial');
        expect(text()).toContain('1/1 captured');
        expect(text()).toContain('Fierce Aura');
        expect(text()).not.toContain(FAILED);
    });

    test('staleSessionNote speaks only past the trial hour', () => {
        expect(staleSessionNote({ startedAt: NOW }, NOW + SESSION_MAX_AGE_MS - 1)).toBeNull();
        expect(staleSessionNote({ startedAt: null }, NOW)).toBeNull();
        expect(staleSessionNote(null, NOW)).toBeNull();

        const note = staleSessionNote({ startedAt: NOW }, NOW + 2 * 60 * 60_000);
        expect(note).toContain('From the last trial');
        expect(note).toContain('2h');
    });

    test('coverage names its denominator before completion and MISSING only after', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice', 'Bob']);
        guildTrialAbilities.recordCapture(snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 78 }]));

        guildTrialAbilitiesPanel.show();
        const coverage = () => card('Equipped aura coverage').textContent;
        expect(coverage()).toContain('Lv78 — Alice');
        // The partial claim, said in full rather than as a shrug: what was
        // looked at, and what was not
        expect(coverage()).toContain('none among 1 captured · 1 unseen');
        expect(coverage()).not.toContain('MISSING');

        guildTrialAbilities.recordCapture(snapshot('Bob', 2, [{ hrid: '/abilities/sweep', level: 50 }]));
        guildTrialAbilitiesPanel.render();
        expect(coverage()).toContain('MISSING');
        expect(coverage()).not.toContain('unseen');
        expect(text()).toContain('2/2 captured');
        expect(text()).not.toContain(FAILED);
    });

    test('the partial coverage row counts the captured, never waiting on the last player', () => {
        // 31 of 50 is the shape that made the old wording useless: `unknown`
        // for the whole hour because the fiftieth click never came
        const partial = auraGapText({ capturedCount: 31, rosterCount: 50, complete: false });
        expect(partial.text).toBe('none among 31 captured · 19 unseen');
        expect(partial.title).toContain('No provider among the 31 captured; 19 unseen');
        expect(partial.title).toContain('not MISSING');

        const done = auraGapText({ capturedCount: 50, rosterCount: 50, complete: true });
        expect(done.text).toBe('MISSING');
        expect(done.title).toBe('Every participant is captured and nobody equips it.');

        // A roster with nothing outstanding is complete however it is flagged
        expect(auraGapText({ capturedCount: 3, rosterCount: 3 }).text).toBe('MISSING');
    });

    test('no roster at all is not proof that nobody equips the aura', () => {
        // `unseen === 0` was doing the work of "everybody has been captured",
        // and an empty roster satisfies it trivially: nothing outstanding
        // because there is nothing. Opening the panel outside a trial, or
        // before the first roster message lands, drew every aura as a red
        // MISSING titled "Every participant is captured and nobody equips it"
        // — the exact false claim the partial wording exists to avoid.
        const empty = auraGapText({ capturedCount: 0, rosterCount: 0, complete: false });
        expect(empty.text).not.toBe('MISSING');
        expect(empty.title).not.toContain('Every participant is captured');
    });

    test('a duplicated aura names its redundant copies without double-counting', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice', 'Bob']);
        guildTrialAbilities.recordCapture(snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 78 }]));
        guildTrialAbilities.recordCapture(snapshot('Bob', 2, [{ hrid: '/abilities/fierce_aura', level: 40 }]));

        guildTrialAbilitiesPanel.show();
        const coverage = card('Equipped aura coverage').textContent;
        expect(coverage).toContain('Lv78 — Alice');
        expect(coverage).toContain('1 redundant copy');
        expect(text()).not.toContain(FAILED);
    });

    test('a stat-only capture draws as unavailable, not as an empty kit', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice']);
        guildTrialAbilities.recordCapture(snapshot('Alice', 1, [], { abilitiesAuthoritative: false, source: 'popup' }));

        guildTrialAbilitiesPanel.show();
        expect(text()).toContain('abilities unavailable');
        expect(text()).not.toContain('no abilities equipped');
        expect(text()).toContain('0/1 captured');
        expect(text()).not.toContain(FAILED);
    });

    test('an authoritative empty kit draws as captured with none equipped', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice']);
        guildTrialAbilities.recordCapture(snapshot('Alice', 1, []));

        guildTrialAbilitiesPanel.show();
        expect(text()).toContain('no abilities equipped');
        expect(text()).toContain('1/1 captured');
        expect(text()).not.toContain(FAILED);
    });

    test('outstanding players sort first while collecting, alphabetical when complete', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Ann', 'Zed']);
        guildTrialAbilities.recordCapture(snapshot('Ann', 1, []));

        guildTrialAbilitiesPanel.show();
        let players = card('Players (').textContent;
        expect(players.indexOf('Zed')).toBeLessThan(players.indexOf('Ann'));

        guildTrialAbilities.recordCapture(snapshot('Zed', 2, []));
        guildTrialAbilitiesPanel.render();
        players = card('Players (').textContent;
        expect(players.indexOf('Ann')).toBeLessThan(players.indexOf('Zed'));
        expect(text()).not.toContain(FAILED);
    });

    /** A unit box as the game draws one, recording clicks into `log` */
    function unitBox(kind, name, log) {
        const box = document.createElement('div');
        box.className = kind === 'combat' ? 'CombatUnit_combatUnit__1m3XT' : 'MiniUnit_miniUnit__379cK';
        const nameEl = document.createElement('div');
        nameEl.className = kind === 'combat' ? 'CombatUnit_name__1SlO1' : 'MiniUnit_name__3Rczb';
        nameEl.textContent = name;
        box.appendChild(nameEl);
        box.addEventListener('click', () => log.push(name));
        return box;
    }

    /**
     * A spectated trial fight, structured as the real DOM draws it: the
     * watcher's own full card plus mini units in the players area, and a
     * "Trial …" boss in the monsters grid anchoring the whole thing.
     * @returns {{clicks: string[]}} The clicks the units received
     */
    function fightView(miniNames, { boss = 'Trial Chameleon', self = null } = {}) {
        const clicks = [];
        const panel = document.createElement('div');
        panel.className = 'BattlePanel_battlePanel__1yPCP';

        const players = document.createElement('div');
        if (self) players.appendChild(unitBox('combat', self, clicks));
        for (const name of miniNames) players.appendChild(unitBox('mini', name, clicks));

        const monsters = document.createElement('div');
        monsters.className = 'BattlePanel_combatUnitGrid__2hTAM';
        if (boss) monsters.appendChild(unitBox('combat', boss, clicks));

        panel.append(players, monsters);
        document.body.appendChild(panel);
        return { clicks };
    }

    // The defaults are what is under test here; `resetControls()` in the
    // beforeEach puts them back whatever an earlier test wired up
    test('the default controls click outstanding fighters even when the roster store holds fresh sheets', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Me', 'Ada']);
        // The roster feature would call both of these "fresh" — a new_battle
        // kit and a stat-only popup sighting, seconds old — and its cycler
        // would therefore never click either. The trial session accepts
        // neither source, so the trial's own cycler must still click them,
        // the watcher's own full card included.
        capture.players.me = snapshot('Me', 1, [], { source: 'new_battle' });
        capture.players.ada = snapshot('Ada', 2, [], { abilitiesAuthoritative: false, source: 'popup' });
        const { clicks } = fightView(['Ada'], { self: 'Me' });

        guildTrialAbilitiesPanel.show();
        button('Open next Battle Info').click();
        button('Open next Battle Info').click();
        expect(clicks).toEqual(['Me', 'Ada']);
        expect(text()).not.toContain(FAILED);
    });

    test('a captured player is skipped; an unanswered request is retried after its window, never skipped', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Ann', 'Bob']);
        guildTrialAbilities.recordCapture(snapshot('Ann', 1, []));
        const { clicks } = fightView(['Ann', 'Bob']);

        expect(openNextTrialUnit(NOW)).toMatchObject({ opened: 'Bob', how: 'unit' });
        // Asked a moment ago: in flight, so neither re-clicked nor skipped
        expect(openNextTrialUnit(NOW + 1000)).toMatchObject({ opened: null, how: 'awaiting' });
        // The window lapsed with no sheet: the same player is offered again
        expect(openNextTrialUnit(NOW + REQUEST_TIMEOUT_MS)).toMatchObject({ opened: 'Bob', how: 'unit' });
        expect(clicks).toEqual(['Bob', 'Bob']);
    });

    test('retry re-asks at once, and a landed sheet both captures and clears the in-flight window', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Bob', 'Cara']);
        const { clicks } = fightView(['Bob', 'Cara']);

        expect(openNextTrialUnit(NOW)).toMatchObject({ opened: 'Bob', how: 'unit' });
        // The retry button's gesture: the request window is ignored
        expect(retryTrialUnit('Bob', NOW + 1000)).toMatchObject({ opened: 'Bob', how: 'unit' });

        guildTrialAbilitiesPanel.show();
        land(snapshot('Bob', 1, []));
        // Bob answered: captured, out of the cycle; the next click moves on
        expect(text()).toContain('1/2 captured');
        expect(openNextTrialUnit(NOW + 2000)).toMatchObject({ opened: 'Cara', how: 'unit' });
        expect(clicks).toEqual(['Bob', 'Bob', 'Cara']);
    });

    test('with no fight on screen the cycler answers no-unit and clicks nothing', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Ann']);
        vi.spyOn(memberSkills, 'openNextUnit').mockReturnValue({ opened: null, how: 'no-unit', logged: 0, total: 0 });
        expect(openNextTrialUnit(NOW)).toEqual({ opened: null, how: 'no-unit' });
        expect(retryTrialUnit('Ann', NOW)).toEqual({ opened: null, how: 'no-unit' });
    });

    test('when the trial finder sees no units, the roster opener is reused as the fallback', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Ann', 'Bob']);
        // No fight view fixture: findBattleUnits genuinely finds nothing, as
        // observed at a live trial where the roster button still worked
        const openNextUnit = vi
            .spyOn(memberSkills, 'openNextUnit')
            .mockReturnValue({ opened: 'Ann', how: 'unit', logged: 0, total: 2 });

        expect(openNextTrialUnit(NOW)).toEqual({ opened: 'Ann', how: 'unit' });
        expect(openNextUnit).toHaveBeenCalledWith(NOW);

        // The fallback click starts the trial's own request window: when the
        // finder does see units again, Ann is in flight, not re-asked
        openNextUnit.mockReturnValue({ opened: null, how: 'no-unit', logged: 0, total: 2 });
        const { clicks } = fightView(['Ann', 'Bob']);
        expect(openNextTrialUnit(NOW + 1000)).toEqual({ opened: 'Bob', how: 'unit' });
        expect(clicks).toEqual(['Bob']);
        // ...and the window lapsing offers Ann again, never skips her
        expect(openNextTrialUnit(NOW + REQUEST_TIMEOUT_MS)).toEqual({ opened: 'Ann', how: 'unit' });
    });

    test('the fallback is not consulted while the trial finder is offering units', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Ann']);
        const openNextUnit = vi.spyOn(memberSkills, 'openNextUnit');
        const { clicks } = fightView(['Ann']);

        expect(openNextTrialUnit(NOW)).toEqual({ opened: 'Ann', how: 'unit' });
        // Ann is in flight: the answer is a wait, not a detour through the
        // roster cycler's freshness rules
        expect(openNextTrialUnit(NOW + 1000)).toEqual({ opened: null, how: 'awaiting' });
        expect(openNextUnit).not.toHaveBeenCalled();
        expect(clicks).toEqual(['Ann']);
    });

    test('the controls invoke their callbacks, and retry names the outstanding player', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice', 'Bob']);
        guildTrialAbilities.recordCapture(snapshot('Bob', 2, []));

        const openNext = vi.fn();
        const retryCurrent = vi.fn();
        setControls({ openNext, retryCurrent });

        guildTrialAbilitiesPanel.show();
        button('Open next Battle Info').click();
        expect(openNext).toHaveBeenCalledTimes(1);

        button('Retry current player').click();
        expect(retryCurrent).toHaveBeenCalledWith('Alice');
        expect(text()).not.toContain(FAILED);
    });

    /** Every outstanding-player chip the header is drawing, in order */
    const chips = () => [...guildTrialAbilitiesPanel.panel.querySelectorAll('[data-trial-chip]')];

    /** The chip bearing this name */
    const chip = (name) => chips().find((el) => el.dataset.trialChip === name.toLowerCase());

    test('every outstanding player gets a chip, and a captured one loses it', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Ann', 'Bob', 'Cara']);
        guildTrialAbilities.recordCapture(snapshot('Bob', 2, []));

        openTrialAbilitiesPanel();
        expect(chips().map((el) => el.textContent)).toEqual(['Ann', 'Cara']);
        expect(chip('Ann').title).toContain("Open Ann's Battle Info");
        expect(text()).toContain('2 players still need Battle Info');

        land(snapshot('Ann', 1, []));
        expect(chips().map((el) => el.textContent)).toEqual(['Cara']);
        expect(text()).not.toContain(FAILED);
    });

    test('a chip asks for its own player and for nobody else', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Ann', 'Bob', 'Cara']);
        const { clicks } = fightView(['Ann', 'Bob', 'Cara']);

        guildTrialAbilitiesPanel.show();
        // The third chip, which the fixed order would have reached last
        chip('Cara').click();
        expect(clicks).toEqual(['Cara']);

        chip('Bob').click();
        expect(clicks).toEqual(['Cara', 'Bob']);
        expect(text()).not.toContain(FAILED);
    });

    test('a chip whose request is in flight is inert until the window lapses', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Ann', 'Bob']);
        const { clicks } = fightView(['Ann', 'Bob']);

        guildTrialAbilitiesPanel.show();
        chip('Ann').click();
        expect(clicks).toEqual(['Ann']);
        expect(isAwaitingCapture('Ann', Date.now())).toBe(true);

        // Drawn as pending, and pressing it again inside the window asks nothing
        expect(chip('Ann').getAttribute('aria-disabled')).toBe('true');
        expect(chip('Ann').title).toContain('waiting for the sheet');
        chip('Ann').click();
        chip('Ann').click();
        expect(clicks).toEqual(['Ann']);

        // The window lapsing offers the same player again — never a skip
        vi.setSystemTime(NOW + REQUEST_TIMEOUT_MS);
        guildTrialAbilitiesPanel.render();
        expect(chip('Ann').getAttribute('aria-disabled')).toBe('false');
        chip('Ann').click();
        expect(clicks).toEqual(['Ann', 'Ann']);
    });

    test('the targeted opener honours the shared request window and never opens a stand-in', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Ann', 'Bob']);
        const { clicks } = fightView(['Ann', 'Bob']);

        expect(openTrialUnitFor('Bob', NOW)).toEqual({ opened: 'Bob', how: 'unit' });
        expect(openTrialUnitFor('Bob', NOW + 1000)).toEqual({ opened: null, how: 'awaiting' });
        expect(openTrialUnitFor('Bob', NOW + REQUEST_TIMEOUT_MS)).toEqual({ opened: 'Bob', how: 'unit' });
        // Not outstanding, not on screen, not named: nothing is opened in their
        // place — a chip must never fetch somebody else's sheet
        guildTrialAbilities.recordCapture(snapshot('Ann', 1, []));
        expect(openTrialUnitFor('Ann', NOW)).toEqual({ opened: null, how: 'no-unit' });
        expect(openTrialUnitFor('Nobody', NOW)).toEqual({ opened: null, how: 'no-unit' });
        expect(openTrialUnitFor('', NOW)).toEqual({ opened: null, how: 'no-unit' });
        expect(clicks).toEqual(['Bob', 'Bob']);
    });

    test('a chip press moves focus to the next askable player, and a capture keeps it there', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Ann', 'Bob', 'Cara']);
        fightView(['Ann', 'Bob', 'Cara']);

        guildTrialAbilitiesPanel.show();
        chip('Ann').click();
        // Ann is in flight and inert; the press-press-press rhythm needs the
        // focus already on the next player
        expect(document.activeElement).toBe(chip('Bob'));

        chip('Bob').click();
        expect(document.activeElement).toBe(chip('Cara'));

        // The sheet lands and the whole block is rebuilt: focus comes back by
        // name, not by element identity
        land(snapshot('Bob', 2, []));
        expect(chips().map((el) => el.textContent)).toEqual(['Ann', 'Cara']);
        expect(document.activeElement).toBe(chip('Cara'));
    });

    test('focus lands where a captured chip stood when its name is gone', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Ann', 'Bob', 'Cara']);
        fightView(['Ann', 'Bob', 'Cara']);

        guildTrialAbilitiesPanel.show();
        chip('Cara').focus();
        expect(document.activeElement).toBe(chip('Cara'));

        // Cara answered: her chip is gone, and focus takes the place it held
        // (the row's end) rather than jumping back to the start
        land(snapshot('Cara', 3, []));
        expect(chips().map((el) => el.textContent)).toEqual(['Ann', 'Bob']);
        expect(document.activeElement).toBe(chip('Bob'));
    });

    test('the chips take no focus from a reader who never touched them', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Ann', 'Bob']);

        guildTrialAbilitiesPanel.show();
        expect(chips()).toHaveLength(2);
        expect(document.activeElement).not.toBe(chip('Ann'));

        land(snapshot('Ann', 1, []));
        expect(document.activeElement).not.toBe(chip('Bob'));
    });

    test('a player name is drawn as text, never as markup', async () => {
        await feature.initialize('Cats');
        const nasty = '<img src=x onerror=alert(1)>';
        guildTrialAbilities.setRoster([nasty, 'Ann & Bob']);

        openTrialAbilitiesPanel();
        const drawn = chips().map((el) => el.textContent);
        expect(drawn).toContain(nasty);
        // Written, not parsed: no element came out of the name, and the
        // ampersand is still an ampersand rather than an entity
        expect(chip(nasty).querySelectorAll('*')).toHaveLength(0);
        expect(chip(nasty).innerHTML).not.toContain('<img');
        expect(drawn).toContain('Ann & Bob');
        expect(text()).not.toContain(FAILED);
    });

    test('a big roster shows the front of the queue and folds the rest behind "+N more"', async () => {
        await feature.initialize('Cats');
        const roster = Array.from({ length: 50 }, (_, index) => `P${String(index).padStart(2, '0')}`);
        guildTrialAbilities.setRoster(roster);

        openTrialAbilitiesPanel();
        expect(chips()).toHaveLength(CHIP_LIMIT);
        const more = button(`+${50 - CHIP_LIMIT} more`);
        expect(more).toBeTruthy();

        more.click();
        expect(chips()).toHaveLength(50);
        expect(button(`+${50 - CHIP_LIMIT} more`)).toBeUndefined();
        expect(text()).not.toContain(FAILED);
    });

    test('the chip press goes through the wired control, once per press', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Ann', 'Bob']);
        const captureFor = vi.fn();
        setControls({ captureFor });

        guildTrialAbilitiesPanel.show();
        chip('Bob').click();
        expect(captureFor).toHaveBeenCalledTimes(1);
        expect(captureFor).toHaveBeenCalledWith('Bob');
    });

    test('recapture throws the session away from the panel', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice']);
        guildTrialAbilities.recordCapture(snapshot('Alice', 1, []));

        guildTrialAbilitiesPanel.show();
        expect(text()).toContain('1/1 captured');
        button('Recapture trial roster').click();
        expect(text()).toContain('0/1 captured');
        expect(text()).toContain('needs Battle Info');
        expect(text()).not.toContain(FAILED);
    });

    test('a landed sheet re-renders the panel through onCaptured', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice']);

        guildTrialAbilitiesPanel.show();
        expect(text()).toContain('0/1 captured');

        land(snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]));
        expect(text()).toContain('1/1 captured');
        expect(card('Equipped aura coverage').textContent).toContain('Lv70 — Alice');
        expect(text()).not.toContain(FAILED);
    });

    test('a Battle Info sheet a later new_battle folded over is still captured', async () => {
        // The reported symptom, exactly: three popups opened, three sheets on
        // disk, the panel still saying "needs Battle Info". The event names the
        // popup; the store is read back a moment later and by then a wave of
        // `new_battle` has taken over the entry's `source`, and the read-back's
        // source was what the panel judged the capture by
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice']);
        capture.players.alice = snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }], {
            source: 'new_battle',
            at: NOW + 500,
            abilitiesAt: NOW,
        });
        announce({ name: 'Alice', characterId: 1, source: 'battle_unit_fetched', at: NOW });

        openTrialAbilitiesPanel();
        expect(text()).toContain('1/1 captured');
        expect(card('Equipped aura coverage').textContent).toContain('Lv70 — Alice');
        expect(text()).not.toContain(FAILED);
    });

    test('a new_battle event is still refused, whatever the store holds', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice']);
        land(snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }], { source: 'new_battle' }));

        openTrialAbilitiesPanel();
        expect(text()).toContain('0/1 captured');
        expect(text()).not.toContain(FAILED);
    });

    test('a sheet landing while the session is still being restored is heard', async () => {
        // The subscription used to be made after the restore's storage read had
        // been awaited, so a popup answered during the read reached the store
        // and nothing else
        const pending = feature.initialize('Cats');
        expect(capture.listeners).toHaveLength(1);
        land(snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]));
        await pending;

        expect(guildTrialAbilities.session?.players['id:1']?.abilitiesAuthoritative).toBe(true);
    });

    test('a saved plan draws verdict lines and a header status, and stays quiet about the unplanned', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice', 'Bob', 'Cara', 'Dana']);
        guildTrialAbilities.recordCapture(
            snapshot('Alice', 1, [
                { hrid: '/abilities/fierce_aura', level: 200 },
                { hrid: '/abilities/sweep', level: 40 },
            ])
        );
        guildTrialAbilities.recordCapture(snapshot('Bob', 2, [{ hrid: '/abilities/sweep', level: 50 }]));
        guildTrialAbilities.recordCapture(snapshot('Cara', 3, [{ hrid: '/abilities/aqua_aura', level: 90 }]));
        guildTrialAbilities.recordCapture(snapshot('Dana', 4, [{ hrid: '/abilities/sweep', level: 10 }]));

        openTrialAbilitiesPanel();
        const box = guildTrialAbilitiesPanel.panel.querySelector('textarea');
        box.value = [
            '# the plan',
            'Alice: Fierce Aura 200',
            'Bob: Aqua Aura',
            'Cara: Aqua Aura 150',
            'Zed: Flurry',
        ].join('\n');
        box.dispatchEvent(new Event('input'));
        button('Save plan').click();
        await vi.waitFor(() => expect(text()).toContain('on plan'));

        const status = card('Plan').textContent;
        expect(status).toContain('1/3 on plan');
        expect(status).toContain('1 with no plan');
        expect(status).toContain('1 not in trial');
        expect(status).toContain('1 unrecognised ability: Flurry');

        const players = card('Players (').textContent;
        expect(players).toContain('missing: Aqua Aura');
        expect(players).toContain('under level: Aqua Aura 90 < 150');
        expect(players).toContain('on plan · extra: Sweep');
        // Dana is on nobody's plan, so her row says nothing about one
        expect(players.slice(players.indexOf('Dana'))).not.toContain('on plan');
        expect(text()).not.toContain(FAILED);
    });

    test('the Controls card draws first, above the summary', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice']);

        openTrialAbilitiesPanel();
        const content = text();
        expect(content.indexOf('Controls')).toBeGreaterThan(-1);
        expect(content.indexOf('Controls')).toBeLessThan(content.indexOf('Trial abilities —'));
        expect(content).not.toContain(FAILED);
    });

    test('offPlanExportText lists every deviation under a counted header, and stays null with nothing to say', () => {
        const state = {
            capturedTiers: [4],
            captureTier: 4,
            startedAt: NOW,
            planCompare: {
                verdicts: [
                    { name: 'Alice', status: 'ok', missing: [], underLevel: [], extra: ['Sweep'] },
                    { name: 'Bob', status: 'missing', missing: ['Aqua Aura'], underLevel: [], extra: [] },
                    {
                        name: 'Cara',
                        status: 'missing',
                        missing: ['Fierce Aura'],
                        underLevel: [{ name: 'Aqua Aura', level: 90, required: 150 }],
                        extra: [],
                    },
                    { name: 'Dana', status: 'uncaptured', missing: [], underLevel: [], extra: [] },
                ],
                summary: { planLines: 4, plannedPlayers: 4, onPlan: 1 },
            },
        };

        expect(offPlanExportText(state)).toBe(
            [
                `Off plan 3/4 (T4, ${new Date(NOW).toISOString().slice(0, 10)})`,
                'Bob — missing: Aqua Aura',
                'Cara — missing: Fierce Aura · under level: Aqua Aura 90 < 150',
                'Dana — not captured — needs Battle Info',
            ].join('\n')
        );

        // Everyone on plan, and no plan at all, are both a null — the button
        // speaks instead of copying an empty list
        expect(
            offPlanExportText({
                planCompare: {
                    verdicts: [{ name: 'Alice', status: 'ok', missing: [], underLevel: [], extra: [] }],
                    summary: { planLines: 1, plannedPlayers: 1, onPlan: 1 },
                },
            })
        ).toBeNull();
        expect(
            offPlanExportText({ planCompare: { verdicts: [], summary: { planLines: 0, plannedPlayers: 0 } } })
        ).toBeNull();
        expect(offPlanExportText(null)).toBeNull();
    });

    test('the Plan heading’s export button copies the off-plan list and flashes Copied', async () => {
        let copied = null;
        vi.spyOn(navigator.clipboard, 'writeText').mockImplementation((value) => {
            copied = value;
            return Promise.resolve();
        });

        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice', 'Bob']);
        guildTrialAbilities.setTier(4);
        guildTrialAbilities.recordCapture(snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 200 }]));
        guildTrialAbilities.recordCapture(snapshot('Bob', 2, [{ hrid: '/abilities/sweep', level: 50 }]));
        await guildTrialPlan.setText('Alice: Fierce Aura 200\nBob: Aqua Aura');

        openTrialAbilitiesPanel();
        const exportButton = button('Export off-plan');
        // In the heading row, so it is pressable with the card folded
        expect(card('Plan').contains(exportButton)).toBe(true);

        exportButton.click();
        await vi.waitFor(() => expect(exportButton.textContent).toBe('Copied ✓'));
        expect(copied).toContain('Off plan 1/2 (T4,');
        expect(copied).toContain('Bob — missing: Aqua Aura');
        expect(copied).not.toContain('Alice');

        // The flash gives the label back
        vi.advanceTimersByTime(2000);
        expect(button('Export off-plan')).toBeTruthy();
        expect(text()).not.toContain(FAILED);
    });

    test('with everyone on plan the export says so instead of copying', async () => {
        const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();

        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice']);
        guildTrialAbilities.recordCapture(snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 200 }]));
        await guildTrialPlan.setText('Alice: Fierce Aura');

        openTrialAbilitiesPanel();
        button('Export off-plan').click();
        await vi.waitFor(() =>
            expect(
                [...guildTrialAbilitiesPanel.panel.querySelectorAll('button')].some(
                    (el) => el.textContent === 'All on plan ✓'
                )
            ).toBe(true)
        );
        expect(writeText).not.toHaveBeenCalled();
    });

    test('a plan naming nobody who turned up does not report everyone on plan', async () => {
        // The lead wrote the plan for last week's roster: every line matches a
        // name not in this trial, so nothing was compared. "All on plan ✓" is
        // the one thing that must not be said about it
        const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();

        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice']);
        guildTrialAbilities.recordCapture(snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 200 }]));
        await guildTrialPlan.setText('Zed: Fierce Aura');

        openTrialAbilitiesPanel();
        button('Export off-plan').click();
        await vi.waitFor(() =>
            expect(
                [...guildTrialAbilitiesPanel.panel.querySelectorAll('button')].some(
                    (el) => el.textContent === 'Nobody planned is here'
                )
            ).toBe(true)
        );
        expect(writeText).not.toHaveBeenCalled();
    });

    test('a guild switch drops an unsaved plan draft instead of leaking it onto the new guild', async () => {
        // One account running a main plus alts sees this mid-session: the lead
        // starts typing a plan, then the trial's guild name resolves to (or the
        // character switches to) a different guild before "Save plan" is clicked.
        // The draft used to survive the redraw regardless of guild, so the box
        // kept showing the old guild's half-written text over the new guild's
        // saved plan — and clicking Save would have written it there.
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice']);
        await guildTrialPlan.setText('Alice: Sweep');

        openTrialAbilitiesPanel();
        const box = () => guildTrialAbilitiesPanel.panel.querySelector('textarea');
        expect(box().value).toBe('Alice: Sweep');
        box().value = 'Alice: Fierce Aura 200 (not saved yet)';
        box().dispatchEvent(new Event('input'));

        await guildTrialAbilities.setGuildName('Dogs');
        guildTrialAbilitiesPanel.render();

        // Dogs has no saved plan, and the stale Cats draft must not stand in for it
        expect(box().value).toBe('');
        expect(text()).not.toContain(FAILED);
    });

    test('the Plan card reports what the save changed, and says nothing on the first save', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice', 'Bob']);

        openTrialAbilitiesPanel();
        const box = () => guildTrialAbilitiesPanel.panel.querySelector('textarea');
        box().value = 'Alice: Fierce Aura 150';
        box().dispatchEvent(new Event('input'));
        button('Save plan').click();
        await vi.waitFor(() => expect(text()).toContain('on plan'));
        // Nothing preceded this save, so there is no change to report
        expect(card('Plan').textContent).not.toContain('Since last save');

        box().value = ['Alice: Fierce Aura 200, Sweep', 'Bob: Aqua Aura'].join('\n');
        box().dispatchEvent(new Event('input'));
        button('Save plan').click();
        await vi.waitFor(() => expect(card('Plan').textContent).toContain('Since last save'));

        const plan = card('Plan').textContent;
        expect(plan).toContain('1 changed (Alice: +Sweep Fierce Aura 150→200)');
        expect(plan).toContain('1 added');
        expect(text()).not.toContain(FAILED);
    });

    test('the export carries the plan and each captured player’s verdict', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice']);
        guildTrialAbilities.recordCapture(snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]));
        await guildTrialPlan.setText('Alice: Fierce Aura 200');

        const exported = guildTrialAbilities.exportSnapshot(game.abilityDetailMap);
        expect(exported.plan.text).toBe('Alice: Fierce Aura 200');
        expect(exported.plan.summary).toMatchObject({ plannedPlayers: 1, onPlan: 0 });
        expect(exported.players['1'].planVerdict).toMatchObject({
            status: 'underLevel',
            underLevel: [{ name: 'Fierce Aura', level: 70, required: 200 }],
        });
    });

    test('cleanup unsubscribes from the capture events', async () => {
        await feature.initialize('Cats');
        expect(capture.listeners).toHaveLength(1);
        feature.cleanup();
        expect(capture.listeners).toHaveLength(0);
    });

    describe('trial loadouts (View Loadout)', () => {
        test('snapshotFromViewLoadout maps equippedAbilities into recordCapture shape, slot-ordered', () => {
            const entry = {
                characterId: '5',
                name: 'Alice',
                hasLoadout: true,
                capturedAt: NOW,
                loadout: {
                    sharableCharacter: { name: 'Alice' },
                    equippedAbilities: [
                        { abilityHrid: '/abilities/sweep', level: 50, slotNumber: 1 },
                        { abilityHrid: '/abilities/fierce_aura', level: 90, slotNumber: 0 },
                    ],
                },
            };
            expect(snapshotFromViewLoadout(entry)).toEqual({
                characterId: '5',
                name: 'Alice',
                abilities: [
                    { hrid: '/abilities/fierce_aura', level: 90 },
                    { hrid: '/abilities/sweep', level: 50 },
                ],
                abilitiesAuthoritative: true,
                source: 'view_loadout',
                at: NOW,
                stats: null,
            });
        });

        test('a skilling loadout says nothing about combat abilities', () => {
            const entry = {
                characterId: '5',
                name: 'Alice',
                hasLoadout: true,
                capturedAt: NOW,
                loadout: {
                    sharableCharacter: { name: 'Alice' },
                    actionTypeHrid: '/action_types/woodcutting',
                    equippedAbilities: [],
                },
            };
            expect(snapshotFromViewLoadout(entry)).toBeNull();
        });

        test('an All Skills loadout (empty type) says nothing about combat abilities', () => {
            const entry = {
                characterId: '5',
                name: 'Alice',
                hasLoadout: true,
                capturedAt: NOW,
                loadout: { sharableCharacter: { name: 'Alice' }, actionTypeHrid: '', equippedAbilities: [] },
            };
            expect(snapshotFromViewLoadout(entry)).toBeNull();
        });

        test('hasLoadout:false is not treated as a proven-empty kit', () => {
            const entry = {
                characterId: '5',
                name: 'Alice',
                hasLoadout: false,
                capturedAt: NOW,
                loadout: { sharableCharacter: { name: 'Alice' }, equippedAbilities: [] },
            };
            expect(snapshotFromViewLoadout(entry).abilitiesAuthoritative).toBe(false);
            // Nothing learned, so it must not relabel an earlier capture as a trial loadout
            expect(snapshotFromViewLoadout(entry).source).toBeUndefined();
        });

        test('a captured trial loadout drives the plan check: match and mismatch', async () => {
            await feature.initialize('Cats');
            guildTrialAbilities.setRoster([
                { characterId: 5, name: 'Alice' },
                { characterId: 6, name: 'Bob' },
            ]);
            await guildTrialPlan.setText('Alice: Fierce Aura 100\nBob: Fierce Aura 100');

            // Fed the same way a Fetch click or a passive roster capture would:
            // a `CapturedLoadout` converted to a `recordCapture` snapshot
            const matched = snapshotFromViewLoadout({
                characterId: '5',
                name: 'Alice',
                hasLoadout: true,
                capturedAt: NOW,
                loadout: loadoutReply(5, 'Alice', [{ hrid: '/abilities/fierce_aura', level: 120 }]).loadout,
            });
            const mismatched = snapshotFromViewLoadout({
                characterId: '6',
                name: 'Bob',
                hasLoadout: true,
                capturedAt: NOW,
                loadout: loadoutReply(6, 'Bob', [{ hrid: '/abilities/sweep', level: 50 }]).loadout,
            });
            guildTrialAbilities.recordCapture(matched, { at: NOW, now: NOW });
            guildTrialAbilities.recordCapture(mismatched, { at: NOW, now: NOW });

            openTrialAbilitiesPanel();
            expect(text()).toContain('on plan');
            expect(text()).toContain('missing: Fierce Aura 100');
            expect(text()).toContain('trial loadout');
            expect(text()).not.toContain(FAILED);
        });

        test('a skilling-kind loadout fetched after the combat one does not evict it', async () => {
            // Regression: view-loadout's store was keyed by context and player only, so the
            // skilling loadout (same player, same guild_trial context) replaced the combat
            // kit, and adoptViewLoadoutCaptures then found a skilling entry it must refuse
            viewLoadoutState.core = {
                handleViewProfile: () => {},
                handleViewLoadout: vi.fn((characterId, context, kind) => {
                    const reply =
                        kind === 'skilling'
                            ? loadoutReply(characterId, 'Alice', [])
                            : loadoutReply(characterId, 'Alice', [{ hrid: '/abilities/fierce_aura', level: 120 }]);
                    reply.loadout.actionTypeHrid =
                        kind === 'skilling' ? '/action_types/woodcutting' : '/action_types/combat';
                    setTimeout(() => handleLoadoutShared(reply), 10);
                }),
            };
            for (const kind of [COMBAT_TRIAL_KIND, 'skilling']) {
                const run = fetchLoadout({ characterId: 5, name: 'Alice' }, VIEW_LOADOUT_CONTEXT.GuildTrial, kind, {
                    closeGameModal: false,
                });
                await vi.advanceTimersByTimeAsync(10);
                await run;
            }

            await feature.initialize('Cats');
            guildTrialAbilities.setRoster([{ characterId: 5, name: 'Alice' }]);
            vi.setSystemTime(NOW + 6000);
            openTrialAbilitiesPanel();

            expect(guildTrialAbilities.state().capturedCount).toBe(1);
        });

        test('a skilling-kind capture is not folded into the combat session by the live listener', async () => {
            await feature.initialize('Cats');
            guildTrialAbilities.setRoster([{ characterId: 5, name: 'Alice' }]);
            viewLoadoutState.core = {
                handleViewProfile: () => {},
                handleViewLoadout: vi.fn((characterId) => {
                    // A reply without an action type: only the request's kind says it is not combat
                    setTimeout(
                        () =>
                            handleLoadoutShared(
                                loadoutReply(characterId, 'Alice', [{ hrid: '/abilities/fierce_aura', level: 120 }])
                            ),
                        10
                    );
                }),
            };
            const run = fetchLoadout({ characterId: 5, name: 'Alice' }, VIEW_LOADOUT_CONTEXT.GuildTrial, 'skilling', {
                closeGameModal: false,
            });
            await vi.advanceTimersByTimeAsync(10);
            await run;

            expect(guildTrialAbilities.state().capturedCount).toBe(0);
        });

        test('Fetch is offered only when View Loadout is available, sends exactly one request per click', async () => {
            viewLoadoutState.core = null;
            await feature.initialize('Cats');
            guildTrialAbilities.setRoster([{ characterId: 5, name: 'Alice' }]);
            openTrialAbilitiesPanel();
            expect(button('Fetch')).toBeUndefined();

            viewLoadoutState.core = {
                handleViewProfile: () => {},
                handleViewLoadout: vi.fn((characterId) => {
                    setTimeout(() => {
                        handleLoadoutShared(
                            loadoutReply(characterId, 'Alice', [{ hrid: '/abilities/fierce_aura', level: 80 }])
                        );
                    }, 20);
                }),
            };
            // Availability is cached briefly so every redraw does not walk the
            // fiber tree; advance past it now that a core has appeared
            vi.setSystemTime(NOW + 6000);
            guildTrialAbilitiesPanel.render();
            const fetchButton = button('Fetch');
            expect(fetchButton).toBeTruthy();
            expect(fetchButton.disabled).toBe(false);

            fetchButton.click();
            expect(viewLoadoutState.core.handleViewLoadout).toHaveBeenCalledTimes(1);
            expect(viewLoadoutState.core.handleViewLoadout).toHaveBeenLastCalledWith(
                5,
                'guild_trial',
                COMBAT_TRIAL_KIND
            );

            await vi.advanceTimersByTimeAsync(3000);
            expect(text()).toContain('1/1 captured');
            expect(text()).toContain('Fierce Aura');
            expect(text()).toContain('trial loadout');

            // A second press does not send a second request while the first
            // (or its close-modal wait) is still settling — one click, one ask
            expect(viewLoadoutState.core.handleViewLoadout).toHaveBeenCalledTimes(1);
        });

        test('a player with no known character id gets a disabled Fetch control, hinted', async () => {
            viewLoadoutState.core = {
                handleViewProfile: () => {},
                handleViewLoadout: vi.fn(),
            };
            await feature.initialize('Cats');
            guildTrialAbilities.setRoster(['Alice']); // a bare name: the roster fed no id
            openTrialAbilitiesPanel();

            const fetchButton = button('Fetch');
            expect(fetchButton).toBeTruthy();
            expect(fetchButton.disabled).toBe(true);
            expect(fetchButton.title).toContain('No character id known');

            fetchButton.click();
            expect(viewLoadoutState.core.handleViewLoadout).not.toHaveBeenCalled();
        });

        test('with no trial-loadout capture, the panel behaves exactly as before', async () => {
            viewLoadoutState.core = null;
            await feature.initialize('Cats');
            guildTrialAbilities.setRoster(['Alice']);
            guildTrialAbilities.recordCapture(snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]));

            openTrialAbilitiesPanel();
            expect(text()).toContain('1/1 captured');
            expect(text()).toContain('Battle Info');
            expect(text()).not.toContain('trial loadout');
            expect(button('Fetch')).toBeUndefined();
            expect(text()).not.toContain(FAILED);
        });

        describe('Fetch next', () => {
            const fetchNextButton = () =>
                [...guildTrialAbilitiesPanel.panel.querySelectorAll('button')].find((el) =>
                    el.textContent.startsWith('Fetch next:')
                ) ||
                [...guildTrialAbilitiesPanel.panel.querySelectorAll('button')].find(
                    (el) => el.textContent === 'All fetched' || el.textContent.startsWith('Fetching ')
                );

            test('one click fetches the first missing player, the next click targets the next, and the row settles on "All fetched"', async () => {
                viewLoadoutState.core = {
                    handleViewProfile: () => {},
                    handleViewLoadout: vi.fn((characterId) => {
                        const name = characterId === 1 ? 'Alice' : 'Bob';
                        setTimeout(() => {
                            handleLoadoutShared(
                                loadoutReply(characterId, name, [{ hrid: '/abilities/fierce_aura', level: 80 }])
                            );
                        }, 20);
                    }),
                };
                await feature.initialize('Cats');
                guildTrialAbilities.setRoster([
                    { characterId: 1, name: 'Alice' },
                    { characterId: 2, name: 'Bob' },
                    { characterId: null, name: 'Cara' },
                ]);
                vi.setSystemTime(NOW + 6000);
                openTrialAbilitiesPanel();

                expect(text()).toContain('0/3 fetched');
                expect(text()).toContain('1 needs opening from the roster');
                let control = fetchNextButton();
                expect(control.textContent).toBe('Fetch next: Alice');
                expect(control.disabled).toBe(false);

                control.click();
                // Disabled and named for who is in flight the instant the click lands
                control = fetchNextButton();
                expect(control.textContent).toBe('Fetching Alice…');
                expect(control.disabled).toBe(true);
                expect(viewLoadoutState.core.handleViewLoadout).toHaveBeenCalledTimes(1);
                expect(viewLoadoutState.core.handleViewLoadout).toHaveBeenLastCalledWith(
                    1,
                    'guild_trial',
                    COMBAT_TRIAL_KIND
                );

                await vi.advanceTimersByTimeAsync(3000);
                expect(text()).toContain('1/3 fetched');
                control = fetchNextButton();
                expect(control.textContent).toBe('Fetch next: Bob');
                expect(control.disabled).toBe(false);

                control.click();
                await vi.advanceTimersByTimeAsync(3000);
                expect(viewLoadoutState.core.handleViewLoadout).toHaveBeenCalledTimes(2);
                expect(viewLoadoutState.core.handleViewLoadout).toHaveBeenLastCalledWith(
                    2,
                    'guild_trial',
                    COMBAT_TRIAL_KIND
                );
                expect(text()).toContain('2/3 fetched');

                // Cara has no id — never a target, and still counted separately
                control = fetchNextButton();
                expect(control.textContent).toBe('All fetched');
                expect(control.disabled).toBe(true);
                expect(text()).toContain('1 needs opening from the roster');
            });

            test('a player who answers with no trial loadout is not asked again by Fetch next', async () => {
                viewLoadoutState.core = {
                    handleViewProfile: () => {},
                    handleViewLoadout: vi.fn((characterId) => {
                        const name = characterId === 1 ? 'Alice' : 'Bob';
                        const reply = loadoutReply(characterId, name, []);
                        if (characterId === 1) {
                            reply.loadout.hasLoadout = false;
                            // An empty reply has no rows, so it is matched by name
                        }
                        setTimeout(() => handleLoadoutShared(reply), 20);
                    }),
                };
                await feature.initialize('Cats');
                guildTrialAbilities.setRoster([
                    { characterId: 1, name: 'Alice' },
                    { characterId: 2, name: 'Bob' },
                ]);
                vi.setSystemTime(NOW + 6000);
                openTrialAbilitiesPanel();

                fetchNextButton().click();
                await vi.advanceTimersByTimeAsync(3000);

                // Alice has none set; the next press goes to Bob, not Alice again
                expect(fetchNextButton().textContent).toBe('Fetch next: Bob');
            });

            test('a no-loadout answer captured before this panel existed is adopted, and skipped the same way', async () => {
                // Regression: the live capture listener added a no-loadout name to the
                // skip set, but adoptViewLoadoutCaptures — the path that picks up a
                // capture already sitting in the store when the panel's own listener
                // was not yet wired (a reload, or a click made before this session) —
                // did not, so Fetch next kept re-asking for a player who had already
                // answered "nothing to use".
                viewLoadoutState.core = {
                    handleViewProfile: () => {},
                    handleViewLoadout: vi.fn((characterId) => {
                        const reply = loadoutReply(characterId, 'Alice', []);
                        reply.loadout.hasLoadout = false;
                        setTimeout(() => handleLoadoutShared(reply), 10);
                    }),
                };

                // Captured before this panel's feature.initialize() ever ran, so the
                // live onViewLoadoutCaptured listener was not subscribed to see it.
                const early = fetchLoadout(
                    { characterId: 1, name: 'Alice' },
                    VIEW_LOADOUT_CONTEXT.GuildTrial,
                    COMBAT_TRIAL_KIND,
                    { closeGameModal: false }
                );
                await vi.advanceTimersByTimeAsync(10);
                await early;

                await feature.initialize('Cats');
                guildTrialAbilities.setRoster([
                    { characterId: 1, name: 'Alice' },
                    { characterId: 2, name: 'Bob' },
                ]);
                vi.setSystemTime(NOW + 6000);
                openTrialAbilitiesPanel();

                // Adopted on the first draw: Fetch next moves straight to Bob
                expect(fetchNextButton().textContent).toBe('Fetch next: Bob');
            });

            /** A two-player trial: Alice captured, Bob answered that he has no trial loadout */
            async function trialWithOneNoLoadoutPlayer() {
                viewLoadoutState.core = {
                    handleViewProfile: () => {},
                    handleViewLoadout: vi.fn((characterId) => {
                        const reply = loadoutReply(characterId, characterId === 1 ? 'Alice' : 'Bob', [
                            { hrid: '/abilities/fierce_aura', level: 120 },
                        ]);
                        if (characterId === 2) {
                            reply.loadout.hasLoadout = false;
                            reply.loadout.equippedAbilities = [];
                        }
                        setTimeout(() => handleLoadoutShared(reply), 20);
                    }),
                };
                await feature.initialize('Cats');
                guildTrialAbilities.setRoster([
                    { characterId: 1, name: 'Alice' },
                    { characterId: 2, name: 'Bob' },
                ]);
                openTrialAbilitiesPanel();
                fetchNextButton().click();
                await vi.advanceTimersByTimeAsync(3000);
                fetchNextButton().click();
                await vi.advanceTimersByTimeAsync(3000);
                expect(text()).toContain('1/2 captured');
                guildTrialAbilitiesPanel.hide();
            }

            test('reopening the panel hours later keeps a finished trial one player has no loadout for', async () => {
                await trialWithOneNoLoadoutPlayer();
                const startedAt = guildTrialAbilities.session.startedAt;

                vi.setSystemTime(NOW + 3 * SESSION_MAX_AGE_MS);
                openTrialAbilitiesPanel();

                expect(text()).toContain('1/2 captured');
                expect(text()).toContain('From the last trial');
                expect(guildTrialAbilities.session.startedAt).toBe(startedAt);
            });

            test('looking at a finished trial does not keep it current when the next one starts', async () => {
                await trialWithOneNoLoadoutPlayer();

                // Looked at an hour on, and the next trial starts half an hour after that
                vi.setSystemTime(NOW + 60 * 60 * 1000);
                openTrialAbilitiesPanel();
                guildTrialAbilities.noteTrialActivity(NOW + 90 * 60 * 1000);

                expect(guildTrialAbilities.state().capturedCount).toBe(0);
            });

            test('a no-loadout answer that itself rolls the session over is not wiped by that same rollover', async () => {
                // Regression: onViewLoadoutCaptured added the answering player to
                // the skip set BEFORE calling recordCapture, but recordCapture can
                // itself start a fresh trial session (a capture arriving more than
                // SESSION_MAX_AGE_MS after the last one). The render() called right
                // after then hit the rollover check and cleared the whole skip set
                // in the same synchronous handler, wiping out the entry that was
                // just added for the very capture that caused the rollover.
                //
                // Fetched directly rather than through the "Fetch next" button, so
                // the button's own extra render (fired immediately on click, before
                // the reply lands) cannot itself run into the store's stale entries
                // at a session boundary and muddy what this test is isolating.
                viewLoadoutState.core = {
                    handleViewProfile: () => {},
                    handleViewLoadout: vi.fn((characterId) => {
                        const name = characterId === 1 ? 'Alice' : 'Bob';
                        const reply = loadoutReply(characterId, name, []);
                        reply.loadout.hasLoadout = false;
                        setTimeout(() => handleLoadoutShared(reply), 10);
                    }),
                };
                await feature.initialize('Cats');
                guildTrialAbilities.setRoster([
                    { characterId: 1, name: 'Alice' },
                    { characterId: 2, name: 'Bob' },
                ]);
                vi.setSystemTime(NOW + 6000);
                openTrialAbilitiesPanel();

                // Alice answers "nothing to use" first, opening the session
                const aliceFetch = fetchLoadout(
                    { characterId: 1, name: 'Alice' },
                    VIEW_LOADOUT_CONTEXT.GuildTrial,
                    COMBAT_TRIAL_KIND,
                    { closeGameModal: false }
                );
                await vi.advanceTimersByTimeAsync(10);
                await aliceFetch;
                expect(fetchNextButton().textContent).toBe('Fetch next: Bob');

                // Long enough later that Bob's answer rolls the session over —
                // recordCapture starts a fresh session inside the very handler
                // that is about to add Bob to the skip set.
                vi.setSystemTime(NOW + 6000 + SESSION_MAX_AGE_MS + 60_000);
                const bobFetch = fetchLoadout(
                    { characterId: 2, name: 'Bob' },
                    VIEW_LOADOUT_CONTEXT.GuildTrial,
                    COMBAT_TRIAL_KIND,
                    { closeGameModal: false }
                );
                await vi.advanceTimersByTimeAsync(10);
                await bobFetch;

                // Alice's answer belonged to the session that just ended and is
                // correctly forgotten — she is a candidate again. Bob's answer
                // belongs to the new session and must survive the rollover it
                // caused: he must not be offered again. Roster order always
                // offers Alice first regardless, so capture her for real too and
                // check what is left — if Bob's answer was wiped, he reappears.
                expect(fetchNextButton().textContent).toBe('Fetch next: Alice');
                viewLoadoutState.core.handleViewLoadout.mockImplementation((characterId) => {
                    setTimeout(() => {
                        handleLoadoutShared(
                            loadoutReply(characterId, 'Alice', [{ hrid: '/abilities/fierce_aura', level: 80 }])
                        );
                    }, 10);
                });
                fetchNextButton().click();
                await vi.advanceTimersByTimeAsync(3000);

                expect(fetchNextButton().textContent).toBe('All fetched');
            });

            test('is not offered when View Loadout is unavailable', async () => {
                viewLoadoutState.core = null;
                await feature.initialize('Cats');
                guildTrialAbilities.setRoster([{ characterId: 1, name: 'Alice' }]);
                openTrialAbilitiesPanel();
                expect(fetchNextButton()).toBeUndefined();
            });
        });

        test('captureSourceLabel names the source and age', () => {
            expect(captureSourceLabel(null)).toBeNull();
            expect(captureSourceLabel({ source: 'view_loadout', capturedAt: NOW - 60_000 }, NOW)).toBe(
                'trial loadout, 1m ago'
            );
            expect(captureSourceLabel({ source: 'battle_unit_fetched', capturedAt: NOW - 60_000 }, NOW)).toBe(
                'Battle Info, 1m ago'
            );
        });
    });
});

describe('every way Save plan can end', () => {
    const CATS = 'guildTrialAbilityPlan_Cats';
    const theirs = () => ({ text: 'Bob: Aqua Aura', savedAt: Date.now() });
    const box = () => guildTrialAbilitiesPanel.panel.querySelector('textarea');
    const note = () => card('Plan').textContent;
    const settle = () => vi.advanceTimersByTimeAsync(10);

    function type(value) {
        box().value = value;
        box().dispatchEvent(new Event('input'));
    }

    function save(value) {
        if (value !== undefined) type(value);
        button('Save plan').click();
    }

    /** Hold every write until the returned function is called */
    function holdWrites() {
        let release;
        pulledDisk.gate = new Promise((resolve) => {
            release = resolve;
        });
        return async () => {
            pulledDisk.gate = null;
            release();
            await settle();
        };
    }

    const goTo = async (guild) => {
        await guildTrialAbilities.setGuildName(guild);
        await settle();
        guildTrialAbilitiesPanel.render();
    };

    beforeEach(async () => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        document.body.replaceChildren();
        game.abilityDetailMap = { '/abilities/fierce_aura': aura('Fierce Aura') };
        pulledDisk.keys = {};
        pulledDisk.refuse = false;
        pulledDisk.gate = null;
        pulledDisk.commitGate = null;
        guildTrialPlan.slots?.clear();
        guildTrialPlan.slot = null;
        guildTrialPlan.guildName = null;
        resetPlanUi();
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice']);
        openTrialAbilitiesPanel();
    });

    afterEach(() => {
        feature.cleanup();
        guildTrialAbilities.session = null;
        guildTrialAbilities.roster = [];
        guildTrialAbilities.guildName = null;
        pulledDisk.keys = {};
        guildTrialPlan.slots?.clear();
        guildTrialPlan.slot = null;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    test('stored: nothing is said', async () => {
        save('Alice: Fierce Aura');
        await settle();
        expect(pulledDisk.keys[CATS].text).toBe('Alice: Fierce Aura');
        expect(box().value).toBe('Alice: Fierce Aura');
        expect(note()).not.toContain('Not saved');
    });

    test('refused over another plan: both are shown, and a second press replaces it', async () => {
        pulledDisk.keys[CATS] = theirs();
        save('Alice: Fierce Aura');
        await settle();
        expect(pulledDisk.keys[CATS].text).toBe('Bob: Aqua Aura');
        expect(note()).toContain('different plan');
        expect(note()).toContain('Bob: Aqua Aura');
        expect(box().value).toBe('Alice: Fierce Aura');

        save();
        await settle();
        expect(pulledDisk.keys[CATS].text).toBe('Alice: Fierce Aura');
        expect(note()).not.toContain('Not saved');
    });

    test('write failed: said, kept, and landed by the next flush', async () => {
        pulledDisk.refuse = true;
        save('Alice: Fierce Aura');
        await settle();
        expect(pulledDisk.keys[CATS]).toBeUndefined();
        expect(note()).toContain('Not saved yet');
        expect(box().value).toBe('Alice: Fierce Aura');

        pulledDisk.refuse = false;
        await flushPersistedRecords();
        await settle();
        expect(pulledDisk.keys[CATS].text).toBe('Alice: Fierce Aura');
        expect(note()).not.toContain('Not saved');
    });

    test('write failed: the retry timer lands it too', async () => {
        pulledDisk.refuse = true;
        save('Alice: Fierce Aura');
        await settle();
        pulledDisk.refuse = false;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(pulledDisk.keys[CATS].text).toBe('Alice: Fierce Aura');
    });

    test('write failed, then another plan arrives: the retry does not write over it', async () => {
        pulledDisk.refuse = true;
        save('Alice: Fierce Aura');
        await settle();
        pulledDisk.keys[CATS] = theirs();
        pulledDisk.refuse = false;
        await flushPersistedRecords();
        await settle();
        expect(pulledDisk.keys[CATS].text).toBe('Bob: Aqua Aura');
        expect(note()).toContain('different plan');
        expect(box().value).toBe('Alice: Fierce Aura');
    });

    test.each([
        ['failed', () => (pulledDisk.refuse = true), 'Not saved yet'],
        ['refused', () => (pulledDisk.keys[CATS] = theirs()), 'different plan'],
    ])('%s while the guild changed: said under its own guild only', async (_label, spoil, words) => {
        const release = holdWrites();
        save('Alice: Fierce Aura');
        spoil();
        await goTo('Dogs');
        await release();
        guildTrialAbilitiesPanel.render();
        expect(note()).not.toContain('Not saved');
        expect(box().value).toBe('');

        await goTo('Cats');
        expect(note()).toContain(words);
        expect(box().value).toBe('Alice: Fierce Aura');
    });

    test('refused while the same guild was read again: still said', async () => {
        const release = holdWrites();
        save('Alice: Fierce Aura');
        pulledDisk.keys[CATS] = theirs();
        await guildTrialPlan.initialize('Cats');
        await release();
        expect(note()).toContain('different plan');
        expect(box().value).toBe('Alice: Fierce Aura');
    });

    test('a draft started before another plan arrived and was read is still refused', async () => {
        type('Alice: Fierce Aura');
        pulledDisk.keys[CATS] = theirs();
        await guildTrialPlan.initialize('Cats');
        guildTrialAbilitiesPanel.render();
        save();
        await settle();
        expect(pulledDisk.keys[CATS].text).toBe('Bob: Aqua Aura');
        expect(note()).toContain('different plan');
    });

    test('a box drawn before another plan was read is refused too', async () => {
        pulledDisk.keys[CATS] = theirs();
        await guildTrialPlan.initialize('Cats');
        save();
        await settle();
        expect(pulledDisk.keys[CATS].text).toBe('Bob: Aqua Aura');
        expect(note()).toContain('different plan');
    });

    test('the refusal note follows a later read of the other plan', async () => {
        pulledDisk.keys[CATS] = theirs();
        save('Alice: Fierce Aura');
        await settle();
        pulledDisk.keys[CATS] = { text: 'Cara: Fierce Aura', savedAt: Date.now() + 1000 };
        await guildTrialPlan.initialize('Cats');
        guildTrialAbilitiesPanel.render();
        expect(note()).toContain('Cara: Fierce Aura');
    });

    test('a retry that only puts another plan back does not make it this tab’s own', async () => {
        pulledDisk.refuse = true;
        save('Alice: Fierce Aura');
        await settle();
        pulledDisk.refuse = false;
        save();
        await settle();
        type('Alice: Fierce Aura 200');
        pulledDisk.keys[CATS] = theirs();
        await vi.advanceTimersByTimeAsync(60_000);
        save();
        await settle();
        expect(pulledDisk.keys[CATS].text).toBe('Bob: Aqua Aura');
        expect(note()).toContain('different plan');
    });

    test('a second press while a refusal is committing is refused too', async () => {
        let release;
        pulledDisk.commitGate = new Promise((resolve) => {
            release = resolve;
        });
        pulledDisk.keys[CATS] = theirs();
        save('Alice: Fierce Aura');
        await settle();
        save();
        pulledDisk.commitGate = null;
        release();
        await settle();
        expect(pulledDisk.keys[CATS].text).toBe('Bob: Aqua Aura');
        expect(note()).toContain('different plan');
    });

    test('one press replaces the plan a background retry was refused over', async () => {
        pulledDisk.refuse = true;
        save('Alice: Fierce Aura');
        await settle();
        type('Alice: Fierce Aura 200');
        pulledDisk.keys[CATS] = theirs();
        pulledDisk.refuse = false;
        await flushPersistedRecords();
        await settle();
        expect(note()).toContain('different plan');
        save();
        await settle();
        expect(pulledDisk.keys[CATS].text).toBe('Alice: Fierce Aura 200');
    });

    test('saving unchanged text again makes it the newest, over a later stamp too', async () => {
        save('Alice: Fierce Aura');
        await settle();
        const later = Date.now() + 60 * 60 * 1000;
        pulledDisk.keys[CATS] = { ...pulledDisk.keys[CATS], savedAt: later };
        save();
        await settle();
        expect(pulledDisk.keys[CATS].savedAt).toBeGreaterThan(later);
        expect(note()).not.toContain('Not saved');
    });

    test('a second press after the first has written and before it commits is accepted', async () => {
        let release;
        pulledDisk.commitGate = new Promise((resolve) => {
            release = resolve;
        });
        save('Alice: Fierce Aura');
        await settle();
        save('Alice: Fierce Aura 200');
        pulledDisk.commitGate = null;
        release();
        await settle();
        expect(pulledDisk.keys[CATS].text).toBe('Alice: Fierce Aura 200');
        expect(note()).not.toContain('Not saved');
    });

    test('a second press while the first is in flight is not refused', async () => {
        const release = holdWrites();
        save('Alice: Fierce Aura');
        await settle();
        guildTrialAbilitiesPanel.render();
        save('Alice: Fierce Aura 200');
        await release();
        expect(pulledDisk.keys[CATS].text).toBe('Alice: Fierce Aura 200');
        expect(note()).not.toContain('Not saved');
    });

    test('the same text saved again elsewhere is not a different plan', async () => {
        save('Alice: Fierce Aura');
        await settle();
        pulledDisk.keys[CATS] = { ...pulledDisk.keys[CATS], savedAt: Date.now() + 5000 };
        save('Alice: Fierce Aura 200');
        await settle();
        expect(pulledDisk.keys[CATS].text).toBe('Alice: Fierce Aura 200');
        expect(note()).not.toContain('Not saved');
    });
});

describe('class tags on the players card', () => {
    const fireball = {
        name: 'Fireball',
        abilityEffects: [
            {
                effectType: '/ability_effect_types/damage',
                combatStyleHrid: '/combat_styles/magic',
                damageType: '/damage_types/fire',
            },
        ],
    };

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        document.body.replaceChildren();
        game.abilityDetailMap = { '/abilities/fireball': fireball };
        capture.listeners = [];
        capture.players = {};
        _resetViewLoadout();
        viewLoadoutState.core = null;
        resetTrialUnitRequests();
        resetPlanUi();
        resetChipUi();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        feature.cleanup();
        guildTrialAbilities.session = null;
        guildTrialAbilities.roster = [];
        guildTrialAbilities.guildName = null;
        guildTrialAbilities.currentTier = null;
        guildTrialAbilities.casts = {};
        guildTrialPlan.record?.set({});
        guildTrialPlan.cache = null;
        vi.useRealTimers();
    });

    test('a chip sits beside the name of a player whose casts have been watched', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice', 'Bob']);
        guildTrialAbilities.noteTrialStart(NOW);
        guildTrialAbilities.noteAbilityCast('Alice', '/abilities/fireball');

        openTrialAbilitiesPanel();

        const chips = [...guildTrialAbilitiesPanel.panel.querySelectorAll('span')].filter(
            (span) => span.textContent === 'FIRE'
        );
        expect(chips).toHaveLength(1);
        expect(chips[0].title).toContain('Fire Mage');
        // The evidence, so a reader can check the claim against the person
        expect(chips[0].title).toContain('fireball');
        // Bob cast nothing and gets no chip, rather than a default one
        expect(text()).toContain('Bob');
        expect(text()).not.toContain(FAILED);
    });

    test('the wording says it is an inference, never a capture', () => {
        const tag = classTagText({
            key: 'healer',
            label: 'Healer',
            short: 'HEAL',
            basis: 'an ally heal in the ability stream',
            evidence: ['/abilities/bloom'],
        });

        expect(tag.text).toBe('HEAL');
        expect(tag.title).toContain('inferred from an ally heal in the ability stream: bloom');
        expect(tag.title).toContain('Battle Info capture is the only authority');
    });

    test('no verdict draws nothing at all', () => {
        expect(classTagText(null)).toBeNull();
        expect(classTagText({ label: 'Mage' })).toBeNull();
    });
});

describe('pre-trial loadout check', () => {
    const WEEK = '2026-09-28T00:00:00Z';
    const FAILED_DRAW = 'could not be drawn';
    const panelText = () => guildTrialAbilitiesPanel.panel.textContent;
    const choose = (label) =>
        [...guildTrialAbilitiesPanel.panel.querySelectorAll('button')].find((el) => el.textContent === label);

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        document.body.replaceChildren();
        game.abilityDetailMap = {
            '/abilities/fierce_aura': aura('Fierce Aura'),
            '/abilities/sweep': { name: 'Sweep', isSpecialAbility: false, abilityEffects: [] },
        };
        capture.listeners = [];
        capture.players = {};
        _resetViewLoadout();
        resetFetchNext();
        resetPretrialUi();
        guildXPTracker.currentWeekStartAt = WEEK;
        guildXPTracker.memberMeta = {
            1: { name: 'Alice', signedUpCombatTrialHrid: '/guild_combat/badger', signupWeekStartAt: WEEK },
            2: { name: 'Bob', signedUpCombatTrialHrid: '/guild_combat/swarm', signupWeekStartAt: WEEK },
        };
        viewLoadoutState.core = {
            handleViewProfile: () => {},
            handleViewLoadout: vi.fn((characterId) => {
                const name = String(characterId) === '1' ? 'Alice' : 'Bob';
                const ability = name === 'Alice' ? '/abilities/fierce_aura' : '/abilities/sweep';
                setTimeout(
                    () => handleLoadoutShared(loadoutReply(characterId, name, [{ hrid: ability, level: 9 }])),
                    10
                );
            }),
        };
    });

    afterEach(() => {
        feature.cleanup();
        guildTrialAbilities.session = null;
        guildTrialAbilities.roster = [];
        guildTrialAbilities.guildName = null;
        guildTrialPlan.record?.set({});
        guildTrialPlan.cache = null;
        guildXPTracker.memberMeta = {};
        guildXPTracker.currentWeekStartAt = null;
        vi.useRealTimers();
    });

    test('the picker offers the live trial and the sign-up trials, and checks one against its plan section', async () => {
        await feature.initialize('Cats');
        await guildTrialPlan.setText(
            ['== Trial Badger ==', 'Alice: Fierce Aura', '== Trial Swarm ==', 'Alice: Sweep', 'Bob: Sweep'].join('\n')
        );
        openTrialAbilitiesPanel();
        expect(choose('Live trial')).toBeDefined();
        expect(choose('Badger')).toBeDefined();
        expect(choose('Swarm')).toBeDefined();

        choose('Badger').click();
        // Only the members signed up for Badger
        expect(panelText()).toContain('Alice');
        expect(panelText()).not.toContain('Bob');

        // One click, one request
        const fetchNext = button('Fetch next: Alice');
        fetchNext.click();
        await vi.advanceTimersByTimeAsync(2000);
        expect(viewLoadoutState.core.handleViewLoadout).toHaveBeenCalledTimes(1);
        expect(panelText()).toContain('on plan');
        expect(panelText()).not.toContain(FAILED_DRAW);
    });

    test('a pre-trial capture stays out of the live session, so the trial going live cannot wipe it', async () => {
        await feature.initialize('Cats');
        openTrialAbilitiesPanel();
        choose('Badger').click();
        button('Fetch next: Alice').click();
        await vi.advanceTimersByTimeAsync(2000);

        expect(guildTrialAbilities.session).toBeNull();
        // Trial goes live: no session to wipe, and the check is still there for either trial
        guildTrialAbilities.noteTrialStart(NOW + 60_000);
        expect(panelText()).toContain('trial loadout');
        choose('Live trial').click();
        expect(panelText()).not.toContain(FAILED_DRAW);
    });

    test('a reply lands in the mode that asked, even if the picker moved meanwhile', async () => {
        await feature.initialize('Cats');
        openTrialAbilitiesPanel();
        choose('Badger').click();
        button('Fetch next: Alice').click();
        // Back to the live view before the reply arrives
        choose('Live trial').click();
        await vi.advanceTimersByTimeAsync(2000);

        expect(guildTrialAbilities.session).toBeNull();
    });

    test('a live fetch is recorded in the live session even if the picker moved to a pre-trial check', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster([{ characterId: 1, name: 'Alice' }]);
        openTrialAbilitiesPanel();
        button('Fetch next: Alice').click();
        choose('Badger').click();
        await vi.advanceTimersByTimeAsync(2000);

        expect(guildTrialAbilities.state().capturedCount).toBe(1);
    });

    test('a Fetch press refused as busy does not disturb the mode the outstanding request is waiting on', async () => {
        guildXPTracker.memberMeta[3] = {
            name: 'Cara',
            signedUpCombatTrialHrid: '/guild_combat/badger',
            signupWeekStartAt: WEEK,
        };
        await feature.initialize('Cats');
        openTrialAbilitiesPanel();
        choose('Badger').click();
        button('Fetch next: Alice').click();
        // A second row's Fetch while the first is outstanding: refused as busy
        const rowFetches = [...guildTrialAbilitiesPanel.panel.querySelectorAll('button')].filter(
            (el) => el.textContent === 'Fetch'
        );
        rowFetches[rowFetches.length - 1].click();
        choose('Live trial').click();
        await vi.advanceTimersByTimeAsync(2000);

        expect(viewLoadoutState.core.handleViewLoadout).toHaveBeenCalledTimes(1);
        // Alice's reply belongs to the pre-trial check that asked for it
        expect(guildTrialAbilities.session).toBeNull();
    });
});

describe('a sync pull while the panel is open', () => {
    // The session is kept per guild and character (the mocked character is 'me')
    const KEY = 'guildTrialAbilities_Cats__me';

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        document.body.replaceChildren();
        game.abilityDetailMap = {
            '/abilities/fierce_aura': aura('Fierce Aura'),
            '/abilities/aqua_aura': aura('Aqua Aura'),
        };
        capture.listeners = [];
        capture.players = {};
        pulledDisk.keys = {};
        resetControls();
    });

    afterEach(() => {
        feature.cleanup();
        guildTrialAbilities.session = null;
        guildTrialAbilities.roster = [];
        guildTrialAbilities.guildName = null;
        pulledDisk.keys = {};
        vi.useRealTimers();
    });

    /** Let the fire-and-forget listener's read and redraw run */
    async function settle() {
        for (let i = 0; i < 10; i++) await Promise.resolve();
    }

    test('a guildmate’s capture the pull brought is drawn without a reload', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice', 'Bob']);
        guildTrialAbilities.recordCapture(snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]));
        openTrialAbilitiesPanel();
        expect(text()).toContain('1/2 captured');

        const held = guildTrialAbilities.session;
        pulledDisk.keys[KEY] = {
            ...held,
            players: {
                ...held.players,
                'id:2': { ...snapshot('Bob', 2, [{ hrid: '/abilities/aqua_aura', level: 60 }]), capturedAt: NOW },
            },
        };
        announceSyncPullApplied({ guildHistory: [KEY] });
        await settle();

        expect(text()).toContain('2/2 captured');
        expect(text()).not.toContain(FAILED);
    });

    test('after cleanup a pull is not taken in', async () => {
        await feature.initialize('Cats');
        guildTrialAbilities.setRoster(['Alice', 'Bob']);
        guildTrialAbilities.recordCapture(snapshot('Alice', 1, [{ hrid: '/abilities/fierce_aura', level: 70 }]));
        const spy = vi.spyOn(guildTrialAbilities, 'adoptPulled');
        feature.cleanup();

        announceSyncPullApplied({ guildHistory: [KEY] });
        await settle();

        expect(spy).not.toHaveBeenCalled();
    });
});

describe('switched off while it is still starting', () => {
    test('a tick after the stop is not listened to, and one start is left after off and on', async () => {
        const { default: webSocketHook } = await import('../../core/websocket.js');
        const on = vi.spyOn(webSocketHook, 'on');
        const off = vi.spyOn(webSocketHook, 'off');
        const listening = () =>
            on.mock.calls.filter(([type]) => type === 'new_guild_battle').length -
            off.mock.calls.filter(([type]) => type === 'new_guild_battle').length;
        try {
            const starting = feature.initialize('Cats');
            feature.cleanup();
            await starting;
            expect(listening()).toBe(0);

            const first = feature.initialize('Cats');
            feature.cleanup();
            await Promise.all([first, feature.initialize('Cats')]);
            expect(listening()).toBe(1);
        } finally {
            on.mockRestore();
            off.mockRestore();
        }
    });
});
