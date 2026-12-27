/**
 * @vitest-environment happy-dom
 *
 * Driven the way combat-battle-counter.test.js is: build the header DOM, feed
 * websocket/data-manager events, read the injected span back out. The pure
 * arithmetic (battles-to-boss, rolling average, formatting) is already
 * covered in utils/boss-eta.test.js — this file is about wiring: which
 * events reset the tracker, which guards suppress the chip, and that the
 * average survives across battles within one zone.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    setting: true,
    actions: [],
    actionDetails: {},
    wsHandlers: {},
    dmHandlers: {},
    domObserverCallback: null,
    throwOnUnregister: false,
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => game.setting },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler) => {
            game.wsHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.wsHandlers[event] === handler) delete game.wsHandlers[event];
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (id, className, callback) => {
            game.domObserverCallback = callback;
            return () => {
                game.domObserverCallback = null;
                if (game.throwOnUnregister) throw new Error('boom');
            };
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => game.actions,
        getActionDetails: (hrid) => game.actionDetails[hrid],
        on: (event, handler) => {
            game.dmHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.dmHandlers[event] === handler) delete game.dmHandlers[event];
        },
    },
}));

const combatBossEta = (await import('./combat-boss-eta.js')).default;

/** Build the header shape the module injects into. */
function buildHeader(actionName) {
    document.body.innerHTML = '';
    const currentAction = document.createElement('div');
    currentAction.className = 'Header_currentAction_x';
    const nameRow = document.createElement('div');
    nameRow.className = 'Header_actionName_x';
    nameRow.textContent = actionName;
    currentAction.appendChild(nameRow);
    document.body.appendChild(currentAction);
    return nameRow;
}

function etaText() {
    return document.getElementById('mwi-boss-eta')?.textContent ?? null;
}

const BOSS_ZONE = '/actions/combat/boss_zone';
const bossZoneDetail = { combatZoneInfo: { isDungeon: false, fightInfo: { battlesPerBoss: 10, bossSpawns: [{}] } } };

describe('combat boss eta', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        game.setting = true;
        game.actions = [];
        game.actionDetails = {};
        game.wsHandlers = {};
        game.dmHandlers = {};
        game.throwOnUnregister = false;
        combatBossEta.disable();
        buildHeader('Planet Of The Eyes');
        combatBossEta.initialize();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('disabled by setting, initialize wires nothing', () => {
        combatBossEta.disable();
        game.setting = false;
        combatBossEta.initialize();

        expect(game.wsHandlers.new_battle).toBeUndefined();
    });

    test('shows the battle count alone before an average exists', () => {
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;

        game.wsHandlers.new_battle({ battleId: 323 });

        expect(etaText()).toBe('· 7 to boss');
    });

    test('the re-inject poll does not rewrite an unchanged chip', async () => {
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;
        game.wsHandlers.new_battle({ battleId: 323 });
        expect(etaText()).toBe('· 7 to boss');

        // The header row is watched by the action bar; an identical rewrite still mutates it
        const records = [];
        const watcher = new MutationObserver((batch) => records.push(...batch));
        watcher.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
        for (let i = 0; i < 5; i++) combatBossEta._injectOrUpdate();
        await Promise.resolve();
        watcher.disconnect();

        expect(records).toHaveLength(0);
        expect(etaText()).toBe('· 7 to boss');
    });

    test('the boss-now edge shows "boss now" rather than a battle number', () => {
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;

        game.wsHandlers.new_battle({ battleId: 330 });

        expect(etaText()).toBe('· boss now');
    });

    test('a rolling average appears once a battle gap has been observed', () => {
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;

        game.wsHandlers.new_battle({ battleId: 321 });
        vi.setSystemTime(10_000);
        game.wsHandlers.new_battle({ battleId: 322 });

        // battlesRemaining = 8, one 10s sample so far => (8+1)*10s = 90s
        expect(etaText()).toBe('· 8 to boss · ~1m 30s+ left');
    });

    /** Play battles in order; battle `b` takes `ms(b)`. Ends with battle `to` running. */
    function play(from, to, ms) {
        game.wsHandlers.new_battle({ battleId: from });
        for (let b = from; b < to; b++) {
            vi.advanceTimersByTime(ms(b));
            game.wsHandlers.new_battle({ battleId: b + 1 });
        }
    }
    const bossTakes = (bossMs) => (b) => (b % 10 === 0 ? bossMs : 10_000);
    const inBossZone = () => {
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;
    };

    test('a timed boss fight is counted at its own length, and leaves the normal average alone', () => {
        inBossZone();
        play(8, 19, bossTakes(30_000));

        // 1 to boss: the current 10 s battle, then the 30 s boss
        expect(combatBossEta.getEtaText()).toBe('1 to boss · ~40s left');
        const title = document.getElementById('mwi-boss-eta').title;
        expect(title).toContain('boss fight average');

        vi.advanceTimersByTime(10_000);
        game.wsHandlers.new_battle({ battleId: 20 });
        expect(combatBossEta.getEtaText()).toBe('boss now · ~30s left');
    });

    test('the time left runs down during a battle, and goes once the boss has outrun its average', () => {
        inBossZone();
        play(8, 19, bossTakes(30_000));
        vi.advanceTimersByTime(5_000);
        // 5 of the current 10 s battle, then the 30 s boss
        expect(combatBossEta.getEtaText()).toBe('1 to boss · ~35s left');
        vi.advanceTimersByTime(10_000);
        // Slower than usual: nothing of it is counted, the boss still is
        expect(etaText()).toBe('· 1 to boss · ~30s left');

        game.wsHandlers.new_battle({ battleId: 20 });
        vi.advanceTimersByTime(20_000);
        expect(combatBossEta.getEtaText()).toBe('boss now · ~10s left');
        vi.advanceTimersByTime(12_000);
        expect(etaText()).toBe('· boss now');
    });

    test('two boss fights are averaged', () => {
        inBossZone();
        play(9, 30, (b) => (b === 10 ? 20_000 : b === 20 ? 60_000 : 10_000));

        expect(combatBossEta.getEtaText()).toBe('boss now · ~40s left');
    });

    test('with no boss fight timed the time is marked as a floor', () => {
        inBossZone();
        play(8, 10, bossTakes(30_000));

        expect(combatBossEta.getEtaText()).toBe('boss now · ~10s+ left');
        expect(document.getElementById('mwi-boss-eta').title).toContain('No boss fight timed yet');
    });

    test('a boss fight over two minutes is still timed', () => {
        inBossZone();
        play(10, 20, bossTakes(180_000));

        expect(combatBossEta.getEtaText()).toBe('boss now · ~3m left');
    });

    test('a gap across a jump in battle numbers times nothing', () => {
        inBossZone();
        game.wsHandlers.new_battle({ battleId: 20 });
        vi.advanceTimersByTime(90_000);
        game.wsHandlers.new_battle({ battleId: 27 });

        expect(combatBossEta.getEtaText()).toBe('3 to boss');
    });

    test('a boss battle sent again part way through is timed from its first message', () => {
        inBossZone();
        const start = '2026-10-29T03:10:22.089880544Z';
        const send = (battleId, combatStartTime = start) => game.wsHandlers.new_battle({ battleId, combatStartTime });
        send(10);
        vi.advanceTimersByTime(25_000);
        send(10);
        vi.advanceTimersByTime(5_000);
        send(11);
        send(20);

        expect(combatBossEta.getEtaText()).toBe('boss now · ~30s left');
    });

    test('a dungeon wave sent again adds no wave of its own to the average', () => {
        game.actions = [{ actionHrid: '/actions/combat/a_dungeon', isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails['/actions/combat/a_dungeon'] = {
            combatZoneInfo: { isDungeon: true, dungeonInfo: { maxWaves: 50 }, fightInfo: {} },
        };
        game.wsHandlers.new_battle({ battleId: 1, wave: 48 });
        vi.advanceTimersByTime(8_000);
        game.wsHandlers.new_battle({ battleId: 1, wave: 48 });
        vi.advanceTimersByTime(2_000);
        game.wsHandlers.new_battle({ battleId: 2, wave: 49 });

        // Two waves at 10 s
        expect(combatBossEta.getEtaText()).toBe('1 to boss · ~20s+ left');
    });

    test('a fight restarted at the same battle number is timed from its own start', () => {
        inBossZone();
        game.wsHandlers.new_battle({ battleId: 1, combatStartTime: 'first' });
        vi.advanceTimersByTime(60_000);
        game.wsHandlers.new_battle({ battleId: 1, combatStartTime: 'second' });
        vi.advanceTimersByTime(10_000);
        game.wsHandlers.new_battle({ battleId: 2, combatStartTime: 'second' });

        // 9 battles at 10 s, not at 70 s
        expect(combatBossEta.getEtaText()).toBe('8 to boss · ~1m 30s+ left');
    });

    test('a stalled boss fight leaves the average after three more', () => {
        inBossZone();
        play(9, 50, (b) => (b === 10 ? 300_000 : b % 10 === 0 ? 30_000 : 10_000));

        expect(combatBossEta.getEtaText()).toBe('boss now · ~30s left');
    });

    test('a tier change forgets the boss fights of the old tier', () => {
        inBossZone();
        play(9, 12, bossTakes(30_000));
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 1 }];
        play(18, 19, bossTakes(30_000));

        expect(combatBossEta.getEtaText()).toBe('1 to boss · ~20s+ left');
    });

    test('a party change forgets the pace of the old party', () => {
        inBossZone();
        const me = { character: { id: 1 } };
        const mate = { character: { id: 2 } };
        game.wsHandlers.new_battle({ battleId: 321, players: [me] });
        vi.advanceTimersByTime(20_000);
        game.wsHandlers.new_battle({ battleId: 322, players: [me] });
        expect(combatBossEta.getEtaText()).toContain('~');

        vi.advanceTimersByTime(20_000);
        game.wsHandlers.new_battle({ battleId: 323, players: [me, mate] });
        expect(combatBossEta.getEtaText()).toBe('7 to boss');

        // The same two in another order are the same party
        vi.advanceTimersByTime(10_000);
        game.wsHandlers.new_battle({ battleId: 324, players: [mate, me] });
        expect(combatBossEta.getEtaText()).toContain('~');
    });

    test('a dungeon times its final wave apart from the others', () => {
        game.actions = [{ actionHrid: '/actions/combat/a_dungeon', isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails['/actions/combat/a_dungeon'] = {
            combatZoneInfo: { isDungeon: true, dungeonInfo: { maxWaves: 50 }, fightInfo: {} },
        };
        game.wsHandlers.new_battle({ battleId: 1, wave: 49 });
        vi.advanceTimersByTime(10_000);
        game.wsHandlers.new_battle({ battleId: 2, wave: 50 });
        expect(combatBossEta.getEtaText()).toBe('boss now · ~10s+ left');

        vi.advanceTimersByTime(180_000);
        game.wsHandlers.new_battle({ battleId: 3, wave: 1 });
        vi.advanceTimersByTime(10_000);
        game.wsHandlers.new_battle({ battleId: 4, wave: 49 });

        // 10 s for the wave being fought, then the 3 minute boss
        expect(combatBossEta.getEtaText()).toBe('1 to boss · ~3m 15s left');
    });

    test('the phone stylesheet is installed with the chip and removed with it', () => {
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;
        expect(document.getElementById('mwi-boss-eta-style')).toBeNull();

        game.wsHandlers.new_battle({ battleId: 323 });
        const css = document.getElementById('mwi-boss-eta-style')?.textContent ?? '';
        expect(css).toContain('(max-width: 768px)');
        expect(css).toContain(':has(#mwi-boss-eta) #mwi-battle-counter { display: none; }');
        expect(css).toContain('text-overflow: ellipsis');

        // No second copy on the next tick
        game.wsHandlers.new_battle({ battleId: 324 });
        expect(document.querySelectorAll('#mwi-boss-eta-style')).toHaveLength(1);

        combatBossEta.disable();
        expect(document.getElementById('mwi-boss-eta-style')).toBeNull();
    });

    test('a zone with no boss spawns shows nothing', () => {
        game.actions = [{ actionHrid: '/actions/combat/plain_zone', isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails['/actions/combat/plain_zone'] = {
            combatZoneInfo: { isDungeon: false, fightInfo: { battlesPerBoss: 10, bossSpawns: [] } },
        };

        game.wsHandlers.new_battle({ battleId: 5 });

        expect(etaText()).toBeNull();
    });

    test('a dungeon counts waves to the final-wave boss, ignoring any battlesPerBoss', () => {
        game.actions = [{ actionHrid: '/actions/combat/a_dungeon', isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails['/actions/combat/a_dungeon'] = {
            combatZoneInfo: {
                isDungeon: true,
                dungeonInfo: { maxWaves: 50 },
                // battleId 5 % battlesPerBoss 5 === 0, so the old boss-cycle
                // path would have wrongly said "boss now"; the dungeon must use
                // the wave instead.
                fightInfo: { battlesPerBoss: 5, bossSpawns: [{}] },
            },
        };

        game.wsHandlers.new_battle({ battleId: 5, wave: 45 });

        expect(etaText()).toBe('· 5 to boss');
    });

    test('a dungeon with no maxWaves shows nothing rather than a stale cycle', () => {
        game.actions = [{ actionHrid: '/actions/combat/a_dungeon', isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails['/actions/combat/a_dungeon'] = {
            combatZoneInfo: { isDungeon: true, fightInfo: { battlesPerBoss: 5, bossSpawns: [{}] } },
        };

        game.wsHandlers.new_battle({ battleId: 5, wave: 5 });

        expect(etaText()).toBeNull();
    });

    test('a normal zone queued in front of the running dungeon does not bleed its boss cadence', () => {
        // The queue that produced the "9 to boss on a dungeon" report: a
        // requeued Sorcerer's Tower sits first in the array with the highest
        // ordinal, while the dungeon actually running has a lower ordinal.
        game.actions = [
            { actionHrid: '/actions/combat/sorcerers_tower', isDone: false, ordinal: 8589934588, difficultyTier: 0 },
            { actionHrid: '/actions/combat/chimerical_den', isDone: false, ordinal: 8589934587, difficultyTier: 0 },
        ];
        game.actionDetails['/actions/combat/sorcerers_tower'] = {
            combatZoneInfo: { isDungeon: false, fightInfo: { battlesPerBoss: 10, bossSpawns: [{}] } },
        };
        game.actionDetails['/actions/combat/chimerical_den'] = {
            combatZoneInfo: { isDungeon: true, dungeonInfo: { maxWaves: 50 }, fightInfo: {} },
        };

        // battleId 1 with the stale cadence would read "9 to boss"; the wave
        // says 45, so the dungeon should read 5.
        game.wsHandlers.new_battle({ battleId: 1, wave: 45 });

        expect(etaText()).toBe('· 5 to boss');
    });

    test('a labyrinth fight never shows a boss chip', () => {
        buildHeader('Labyrinth - Chimerical Beast');
        game.wsHandlers.new_battle({ battleId: 330 });

        expect(etaText()).toBeNull();
    });

    test('a skilling action queued up front shows nothing', () => {
        game.actions = [{ actionHrid: '/actions/foraging/something', isDone: false, ordinal: 0 }];
        game.wsHandlers.new_battle({ battleId: 5 });

        expect(etaText()).toBeNull();
    });

    test('getEtaText goes quiet with the chip when a skilling action runs in front of a queued zone', () => {
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;
        game.wsHandlers.new_battle({ battleId: 323 });
        expect(combatBossEta.getEtaText()).toBe('7 to boss');

        // The zone stays queued, so _checkCombatEnded resets nothing
        game.actions = [
            { actionHrid: '/actions/foraging/something', isDone: false, ordinal: -1, currentCount: 3 },
            { actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 },
        ];
        game.dmHandlers.actions_updated({ endCharacterActions: game.actions });

        expect(etaText()).toBeNull();
        expect(combatBossEta.getEtaText()).toBeNull();
    });

    test('getEtaText says nothing on a labyrinth fight, as the chip does', () => {
        buildHeader('Labyrinth - Chimerical Beast');
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;
        game.wsHandlers.new_battle({ battleId: 323 });

        // The running action is a regular zone, so the English title does not make it a labyrinth
        // fight (a labyrinth run stays active while you fight a zone) and the countdown shows
        expect(combatBossEta.getEtaText()).toBe('7 to boss');
    });

    test('a labyrinth fight is told by its running action, whatever language the header is in', () => {
        buildHeader('Chimerical Beast 245');
        game.actions = [{ actionHrid: '/actions/labyrinth/explore', isDone: false, ordinal: 0 }];
        game.actionDetails['/actions/labyrinth/explore'] = { type: '/action_types/labyrinth' };
        game.wsHandlers.new_battle({ battleId: 323 });

        expect(etaText()).toBeNull();
        expect(combatBossEta.getEtaText()).toBeNull();
    });

    test('changing zones resets the rolling average', () => {
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;
        game.wsHandlers.new_battle({ battleId: 321 });
        vi.setSystemTime(10_000);
        game.wsHandlers.new_battle({ battleId: 322 });
        expect(etaText()).toContain('~');

        const OTHER_ZONE = '/actions/combat/other_boss_zone';
        game.actions = [{ actionHrid: OTHER_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[OTHER_ZONE] = bossZoneDetail;
        vi.setSystemTime(20_000);
        game.wsHandlers.new_battle({ battleId: 1 });

        // First battle of the new zone: no gap sample yet, so no time estimate
        expect(etaText()).toBe('· 9 to boss');
    });

    test('the same zone at a different tier also resets the average', () => {
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;
        game.wsHandlers.new_battle({ battleId: 321 });
        vi.setSystemTime(10_000);
        game.wsHandlers.new_battle({ battleId: 322 });
        expect(etaText()).toContain('~');

        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 1 }];
        vi.setSystemTime(20_000);
        game.wsHandlers.new_battle({ battleId: 323 });

        expect(etaText()).toBe('· 7 to boss');
    });

    test('character switching clears tracking and removes the chip', () => {
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;
        game.wsHandlers.new_battle({ battleId: 323 });
        expect(etaText()).toBe('· 7 to boss');

        game.dmHandlers.character_switching();

        expect(etaText()).toBeNull();
    });

    test('combat ending removes the chip', () => {
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;
        game.wsHandlers.new_battle({ battleId: 323 });
        expect(etaText()).toBe('· 7 to boss');

        game.dmHandlers.actions_updated({
            endCharacterActions: [{ isDone: true, actionHrid: BOSS_ZONE }],
        });

        expect(etaText()).toBeNull();
    });

    test('queuing a cooking action behind the running fight keeps the rolling average', () => {
        const fight = { id: 1, actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 };
        game.actions = [fight];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;
        game.wsHandlers.new_battle({ battleId: 321 });
        vi.setSystemTime(10_000);
        game.wsHandlers.new_battle({ battleId: 322 });
        expect(etaText()).toBe('· 8 to boss · ~1m 30s+ left');

        const cooking = {
            id: 2,
            actionHrid: '/actions/cooking/apple_gummy',
            isDone: false,
            ordinal: 1,
            currentCount: 0,
        };
        game.actions = [fight, cooking];
        game.dmHandlers.actions_updated({ endCharacterActions: [cooking] });

        expect(etaText()).toBe('· 8 to boss · ~1m 30s+ left');
    });

    test('removing a queued zone from behind the running fight keeps the rolling average', () => {
        game.actions = [{ id: 1, actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;
        game.wsHandlers.new_battle({ battleId: 321 });
        vi.setSystemTime(10_000);
        game.wsHandlers.new_battle({ battleId: 322 });

        game.dmHandlers.actions_updated({
            endCharacterActions: [{ id: 3, actionHrid: '/actions/combat/other_zone', isDone: true, ordinal: 1 }],
        });

        expect(etaText()).toBe('· 8 to boss · ~1m 30s+ left');
    });

    test('falls back to parsing the battle counter span when new_battle carries no battleId', () => {
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;

        const counterSpan = document.createElement('span');
        counterSpan.id = 'mwi-battle-counter';
        counterSpan.textContent = '· Battle #323';
        document.body.appendChild(counterSpan);

        game.wsHandlers.new_battle({});

        expect(etaText()).toBe('· 7 to boss');
    });

    test('disable removes the chip and resets state', () => {
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;
        game.wsHandlers.new_battle({ battleId: 323 });

        combatBossEta.disable();

        expect(etaText()).toBeNull();
        expect(game.wsHandlers.new_battle).toBeUndefined();
    });

    test('the DOM observer re-injects the chip into a header React replaced', () => {
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;
        game.wsHandlers.new_battle({ battleId: 323 });

        buildHeader('Planet Of The Eyes');
        expect(etaText()).toBeNull();

        game.domObserverCallback();

        expect(etaText()).toBe('· 7 to boss');
    });

    test('disable() stops the re-inject poll even when unregistering the observer throws', () => {
        // The teardown used to be one try block: if unregisterObserver() threw,
        // timers.clearAll() below it never ran, yet `finally` still marked the
        // feature disabled — so a later initialize() started a second poll on
        // top of one nothing had stopped.
        game.actions = [{ actionHrid: BOSS_ZONE, isDone: false, ordinal: 0, difficultyTier: 0 }];
        game.actionDetails[BOSS_ZONE] = bossZoneDetail;
        game.wsHandlers.new_battle({ battleId: 323 });
        expect(etaText()).toBe('· 7 to boss');

        game.throwOnUnregister = true;
        combatBossEta.disable();
        game.throwOnUnregister = false;

        buildHeader('Golem Cave (T2)');
        vi.advanceTimersByTime(5000);

        expect(etaText()).toBeNull();
    });
});
