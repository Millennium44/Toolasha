/**
 * @vitest-environment happy-dom
 *
 * The DPS tile, drawn rather than reasoned about.
 *
 * The tile has two shapes — a line per player when the Damage Tracker has
 * attributed something, and a party total when it has not — and the interesting
 * failures are in choosing between them. A tile that silently falls back reports
 * a party figure under a heading that reads as yours.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const tracker = vi.hoisted(() => ({ breakdown: { seconds: 0, startedAt: 0, players: [] } }));
const registered = vi.hoisted(() => ({ row: null }));

const place = vi.hoisted(() => ({ labyrinth: false }));
vi.mock('./labyrinth-activity.js', () => ({ isLabyrinthFightActive: () => place.labyrinth }));
vi.mock('./damage-tracker.js', () => ({
    HIT_TAPE_MS: 60_000,
    recentHits: () => [],
    damageBreakdown: () => tracker.breakdown,
}));
const game = vi.hoisted(() => ({ data: {} }));
vi.mock('../../core/data-manager.js', () => ({ default: { getInitClientData: () => game.data } }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        // The formatters read this to decide between "488" and "488.0"
        getSettingValue: () => 'full',
    },
}));
const hooks = vi.hoisted(() => ({}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: (type, handler) => (hooks[type] = handler), off: (type) => delete hooks[type] },
}));
vi.mock('../../utils/overlay-rows.js', () => ({
    registerRow: (definition) => {
        registered.row = definition;
    },
}));

const combatDPS = (await import('./combat-dps.js')).default;

/** Draw the tile and hand back what it says */
function draw() {
    const container = document.createElement('div');
    registered.row.render(container);
    return container;
}

beforeEach(() => {
    tracker.breakdown = { seconds: 0, startedAt: 0, players: [] };
    combatDPS.reset();
});

describe('with attribution', () => {
    beforeEach(() => {
        tracker.breakdown = {
            seconds: 60,
            startedAt: 0,
            players: [
                { index: '0', name: 'Millennium44', dps: 368, accuracy: 0.94, damage: 22080 },
                { index: '1', name: 'Someone Else', dps: 120, accuracy: null, damage: 7200 },
            ],
            // The credited rows sum to 488; the team is given a different
            // figure below specifically so the total can be told apart from
            // "the rows added up"
            team: { damage: 29880, unattributed: 0, dps: 498 },
        };
    });

    test('a line per player and a total', () => {
        const text = draw().textContent;

        expect(text).toContain('Millennium44');
        expect(text).toContain('Someone Else');
        expect(text).toContain('Total DPS');
    });

    test('the total is the team’s figure, not the sum of the credited lines above it', () => {
        // The Damage Tracker's team total counts every point of health a
        // monster lost, attributed or not — health lost includes bleeds
        // nobody could be credited with, which the rows above leave out
        expect(draw().textContent).toContain('498');
        expect(draw().textContent).not.toContain('488');
    });

    test('with nothing unattributed, the total still equals the credited sum', () => {
        tracker.breakdown.team = { damage: 29280, unattributed: 0, dps: 488 };
        expect(draw().textContent).toContain('488');
    });

    test('no swings seen reads as unmeasured rather than as missing every one', () => {
        const text = draw().textContent;
        expect(text).toContain('94.0%');
        expect(text).toContain('--');
    });

    test('a player with no measurable rate is left out rather than shown as zero', () => {
        tracker.breakdown.players.push({ index: '2', name: 'Just Joined', dps: null, accuracy: null });
        expect(draw().textContent).not.toContain('Just Joined');
    });

    test('clicking a player name fills "/profile <name>" into chat', () => {
        document.body.innerHTML = '<div class="Chat_chatInputContainer__c"><input /></div>';
        const container = draw();

        const nameCell = [...container.children].find((el) => el.textContent === 'Millennium44');
        expect(nameCell.style.cursor).toBe('pointer');

        nameCell.dispatchEvent(new Event('click', { bubbles: true }));
        expect(document.querySelector('input').value).toBe('/profile Millennium44');

        document.body.innerHTML = '';
    });

    test('a name that is not a single token gets no click handler', () => {
        // "Someone Else" cannot be a real MWI name, and "/profile Someone Else"
        // would be a broken command — so the cell stays an ordinary cell
        document.body.innerHTML = '<div class="Chat_chatInputContainer__c"><input /></div>';
        const container = draw();

        const nameCell = [...container.children].find((el) => el.textContent === 'Someone Else');
        expect(nameCell.style.cursor).not.toBe('pointer');

        nameCell.dispatchEvent(new Event('click', { bubbles: true }));
        expect(document.querySelector('input').value).toBe('');

        document.body.innerHTML = '';
    });

    test('the total line is not clickable', () => {
        const container = draw();
        const totalCell = [...container.children].find((el) => el.textContent === 'Total DPS');
        expect(totalCell.style.cursor).not.toBe('pointer');
    });
});

describe('tracking a health-diff run', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('a battleId that drops back down starts a new run instead of blending into the last one', () => {
        // First run: battleId 5, a monster drops 80 health over one second
        combatDPS._onBattleUpdated({ battleId: 5, mMap: { 0: { cHP: 100 } }, pMap: {} });
        vi.setSystemTime(1000);
        combatDPS._onBattleUpdated({ battleId: 5, mMap: { 0: { cHP: 20 } }, pMap: {} });
        expect(combatDPS.damage).toBe(80);

        // A new run starts and the game's battleId drops back down — the same
        // signal combat-stats-data-collector's shouldResetTracking treats as a
        // reset. A wave change within a run only ever increases battleId, so
        // this is not a false positive on ordinary wave progression.
        vi.setSystemTime(2000);
        combatDPS._onBattleUpdated({ battleId: 1, mMap: { 0: { cHP: 100 } }, pMap: {} });
        vi.setSystemTime(3000);
        combatDPS._onBattleUpdated({ battleId: 1, mMap: { 0: { cHP: 90 } }, pMap: {} });

        // Only the new run's 10 damage over 1 second, not the first run's 80
        // still sitting in the total
        expect(combatDPS.damage).toBe(10);
        expect(combatDPS.seconds).toBeCloseTo(1);
    });
});

describe('seeding a battle from new_battle', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('the first hit is counted rather than becoming the baseline', () => {
        // Without a seed the monster's first mMap entry — already at 900 —
        // would be read as full health and the 100 that got it there lost
        combatDPS._onNewBattle({ monsters: { 0: { currentHitpoints: 1000 } }, players: {} });
        combatDPS._onBattleUpdated({ battleId: 5, mMap: { 0: { cHP: 900 } }, pMap: {} });
        expect(combatDPS.damage).toBe(100);
    });

    test('a battle nothing announced still starts from nothing', () => {
        // No new_battle seen — a reload mid-fight — so the first tick is the
        // baseline, same as before this fix
        combatDPS._onBattleUpdated({ battleId: 5, mMap: { 0: { cHP: 900 } }, pMap: {} });
        expect(combatDPS.damage).toBe(0);
    });

    test('the seed survives the battleId change it announces, and no other', () => {
        combatDPS._onNewBattle({ monsters: { 0: { currentHitpoints: 1000 } }, players: {} });
        combatDPS._onBattleUpdated({ battleId: 5, mMap: { 0: { cHP: 1000 } }, pMap: {} });
        vi.setSystemTime(1000);
        combatDPS._onBattleUpdated({ battleId: 5, mMap: { 0: { cHP: 900 } }, pMap: {} });
        expect(combatDPS.damage).toBe(100);

        // A second battleId change nothing announced: last battle's health has
        // nothing to do with this one, and must not be diffed against it
        vi.setSystemTime(2000);
        combatDPS._onBattleUpdated({ battleId: 6, mMap: { 0: { cHP: 1000 } }, pMap: {} });
        expect(combatDPS.damage).toBe(100);
    });
});

describe('health spent on an ability by its own caster', () => {
    test('is neither dealt nor taken', () => {
        game.data = {
            abilityDetailMap: {
                '/abilities/insanity': {
                    abilityEffects: [
                        { targetType: 'self', effectType: '/ability_effect_types/spend_hp', spendHpRatio: 0.3 },
                    ],
                },
            },
        };
        const casting = {
            currentHitpoints: 1000,
            attackAttemptCounter: 1,
            preparingAbilityHrid: '/abilities/insanity',
        };
        combatDPS._onNewBattle({ monsters: { 0: casting }, players: { 0: casting } });
        const spent = { cHP: 650, atkCounter: 2, isAutoAtk: true };
        combatDPS._onBattleUpdated({ battleId: 5, mMap: { 0: spent }, pMap: { 0: spent } });
        game.data = {};

        // 300 of the 350 was the caster's own
        expect(combatDPS.damage).toBe(50);
        expect(combatDPS.taken).toBe(50);
    });
});

describe('party size for the fallback figure', () => {
    test('taken from new_battle’s roster rather than one sparse pMap tick', () => {
        // pMap is actor-grouped: a five-player party averages about one entry
        // per tick, so a single tick's key count is not the party
        combatDPS._onNewBattle({
            players: { 0: {}, 1: {}, 2: {}, 3: {}, 4: {} },
            monsters: {},
        });
        combatDPS._onBattleUpdated({ battleId: 5, mMap: {}, pMap: { 0: { cHP: 100 } } });

        expect(combatDPS.partySize).toBe(5);
    });

    test('before any new_battle, the fallback converges on distinct slots seen', () => {
        combatDPS._onBattleUpdated({ battleId: 5, mMap: {}, pMap: { 0: { cHP: 100 } } });
        expect(combatDPS.partySize).toBe(1);

        combatDPS._onBattleUpdated({ battleId: 5, mMap: {}, pMap: { 1: { cHP: 100 } } });
        expect(combatDPS.partySize).toBe(2);

        // A tick that only mentions one of them again does not shrink it back
        combatDPS._onBattleUpdated({ battleId: 5, mMap: {}, pMap: { 0: { cHP: 90 } } });
        expect(combatDPS.partySize).toBe(2);
    });
});

describe('without attribution', () => {
    test('nothing measured at all draws nothing', () => {
        expect(draw().textContent).toBe('');
    });

    test('it falls back to the party figure and says which it is', () => {
        // The health-diff path cannot say who struck, so the label must not
        // imply it is yours
        combatDPS.damage = 6000;
        combatDPS.taken = 600;
        combatDPS.seconds = 60;
        combatDPS.partySize = 3;

        const container = draw();
        expect(container.textContent).toContain('Party DPS');
        expect(container.textContent).toContain('Taken');
        expect(container.title).toContain('who struck');
    });

    test('a zone fought after a labyrinth run starts its own total, though both fights are battle 1', () => {
        const fight = (from, to, at) => {
            combatDPS._onNewBattle({ battleId: 1, monsters: [{ currentHitpoints: from }], players: [] });
            vi.setSystemTime(at);
            combatDPS._onBattleUpdated({ battleId: 1, mMap: { 0: { cHP: from } }, pMap: {} });
            vi.setSystemTime(at + 1000);
            combatDPS._onBattleUpdated({ battleId: 1, mMap: { 0: { cHP: to } }, pMap: {} });
        };
        place.labyrinth = true;
        fight(500, 100, 10_000);
        fight(500, 100, 12_000);
        // Two rooms of one run stay one total
        expect(combatDPS.damage).toBe(800);

        place.labyrinth = false;
        fight(100, 90, 20_000);
        expect(combatDPS.damage).toBe(10);
        // The battle was announced at 13 s and its last tick came at 21 s
        expect(combatDPS.seconds).toBeCloseTo(8);
    });
});

describe('two runs that are both on battle 1', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        place.labyrinth = false;
        combatDPS.labyrinth = { active: false, key: null };
    });

    afterEach(() => {
        vi.useRealTimers();
        place.labyrinth = false;
    });

    // Three players against two of the same monster
    const fight = (combatStartTime, to, at) => {
        const players = [{ currentHitpoints: 100 }, { currentHitpoints: 100 }, { currentHitpoints: 100 }];
        const monsters = [{ currentHitpoints: 500 }, { currentHitpoints: 500 }];
        combatDPS._onNewBattle({ battleId: 1, combatStartTime, monsters, players });
        vi.setSystemTime(at + 1000);
        combatDPS._onBattleUpdated({ battleId: 1, mMap: { 0: { cHP: to }, 1: { cHP: to } }, pMap: {} });
    };

    test('the session’s first labyrinth run keeps a room announced before its update', () => {
        combatDPS.initialize();
        place.labyrinth = true;
        fight('2026-12-22T10:00:01Z', 100, 0);
        hooks.labyrinth_updated({ labyrinth: { isActive: true, startedAt: '2026-12-22T10:00:00Z' } });
        fight('2026-12-22T10:01:00Z', 100, 2000);
        expect(combatDPS.damage).toBe(1600);
        combatDPS.disable();
    });

    test('a zone started again without a reload starts its own total', () => {
        fight('2026-12-22T10:00:00Z', 100, 0);
        fight('2026-12-22T11:00:00Z', 490, 10_000);
        expect(combatDPS.damage).toBe(20);
        expect(combatDPS.partySize).toBe(3);
    });

    test('the same run stated twice keeps its total', () => {
        fight('2026-12-22T10:00:00Z', 100, 0);
        fight('2026-12-22T10:00:00Z', 490, 10_000);
        expect(combatDPS.damage).toBe(820);
    });

    test('a second labyrinth run starts its own total, its rooms do not', () => {
        place.labyrinth = true;
        combatDPS.initialize();
        const run = (startedAt) => hooks.labyrinth_updated({ labyrinth: { startedAt } });
        run('2026-12-22T10:00:00Z');
        fight('2026-12-22T10:00:01Z', 100, 0);
        fight('2026-12-22T10:01:00Z', 100, 2000);
        expect(combatDPS.damage).toBe(1600);
        run('2026-12-22T12:00:00Z');
        fight('2026-12-22T12:00:01Z', 490, 10_000);
        expect(combatDPS.damage).toBe(20);

        // The run ends, and the next one's first room is announced before its own update
        hooks.labyrinth_updated({ labyrinth: { isActive: false, startedAt: '2026-12-22T12:00:00Z' } });
        fight('2026-12-22T13:00:01Z', 100, 20_000);
        run('2026-12-22T13:00:00Z');
        fight('2026-12-22T13:01:00Z', 490, 22_000);
        expect(combatDPS.damage).toBe(820);
        combatDPS.disable();
        expect(hooks.labyrinth_updated).toBeUndefined();
    });
});
