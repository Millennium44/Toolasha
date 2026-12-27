/**
 * The battle-panel name read is a fallback, and costs a page-wide search.
 *
 * `recoverMonsterNames` names monsters off the drawn tiles for a fight nothing
 * announced (a reload mid-run). Its result is only ever used for a slot that has
 * no name yet, so a tick whose slots are all named must not pay for the read.
 * It did, on every tick of every fight: the first tick after each `new_battle`
 * resets `announced`, so the gate on it alone never closed (live profile
 * 2026-12-14, about 3 ms a tick).
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const listeners = vi.hoisted(() => ({}));
const panel = vi.hoisted(() => ({ names: {}, reads: 0 }));

vi.mock('../../utils/battle-panel-monsters.js', () => ({
    recoverMonsterNames: (mMap) => {
        panel.reads += 1;
        const out = {};
        for (const index of Object.keys(mMap || {})) {
            if (panel.names[index]) out[index] = panel.names[index];
        }
        return out;
    },
}));
vi.mock('../../core/profile-manager.js', () => ({ sharedClassEvidenceFor: () => null }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ abilityDetailMap: {}, itemDetailMap: {} }),
        getCurrentCharacterName: () => null,
    },
}));
vi.mock('./labyrinth-activity.js', () => ({ isLabyrinthFightActive: () => false }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => (listeners[type] = handler),
        off: (type) => delete listeners[type],
    },
}));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({
    default: { getLatestData: () => null },
}));

const tracker = await import('./damage-tracker.js');

/** A tick of one battle, carrying the given monster slots */
const tick = (battleId, mMap) => ({ battleId, pMap: { 0: { cHP: 1000, mHP: 1000, cMP: 500 } }, mMap });

describe('reading monster names off the battle panel', () => {
    beforeEach(() => {
        panel.names = {};
        panel.reads = 0;
        tracker.default.initialize();
    });

    afterEach(() => {
        tracker.default.cleanup();
    });

    test('an announced fight with every slot named never reads the panel', () => {
        listeners.new_battle({
            combatStartTime: '2026-12-14T01:00:00Z',
            players: [{ name: 'Ann' }],
            monsters: {
                0: { name: 'Eyes', currentHitpoints: 900, combatDetails: { maxHitpoints: 900 } },
                1: { name: 'Eyes', currentHitpoints: 900, combatDetails: { maxHitpoints: 900 } },
                2: { name: 'Veyes', currentHitpoints: 1200, combatDetails: { maxHitpoints: 1200 } },
            },
        });
        // The first tick carries a battle id the tracker has not seen, which is what used to reopen the gate
        for (let i = 0; i < 20; i++) {
            listeners.battle_updated(tick(7, { [i % 3]: { cHP: 800 - i, mHP: 900, dmgCounter: i + 1 } }));
        }
        expect(panel.reads).toBe(0);
    });

    test('a fight joined after a reload still reads names, slot by slot, until each is named', () => {
        panel.names = { 0: 'Eyes', 1: 'Veyes' };
        // No `new_battle`: the page was reloaded mid-fight
        listeners.battle_updated(tick(9, { 0: { cHP: 500, mHP: 900 } }));
        expect(panel.reads).toBe(1);
        // Slot 0 is named now, so a tick on it alone needs no read
        listeners.battle_updated(tick(9, { 0: { cHP: 450, mHP: 900 } }));
        expect(panel.reads).toBe(1);
        // A wave arrives one monster at a time: slot 1 is new and unnamed
        listeners.battle_updated(tick(9, { 1: { cHP: 1000, mHP: 1200 } }));
        expect(panel.reads).toBe(2);
        // A slot the panel cannot name keeps being asked about, as before
        listeners.battle_updated(tick(9, { 2: { cHP: 70, mHP: 70 } }));
        listeners.battle_updated(tick(9, { 2: { cHP: 60, mHP: 70 } }));
        expect(panel.reads).toBe(4);
    });

    test('an announced slot the payload could not name is still read from the panel', () => {
        panel.names = { 1: 'Mystery' };
        listeners.new_battle({
            combatStartTime: '2026-12-14T02:00:00Z',
            players: [{ name: 'Ann' }],
            monsters: {
                0: { name: 'Eyes', currentHitpoints: 900, combatDetails: { maxHitpoints: 900 } },
                // Neither a name nor an hrid: monsterName() has nothing to go on
                1: { currentHitpoints: 300, combatDetails: { maxHitpoints: 300 } },
            },
        });
        listeners.battle_updated(tick(11, { 0: { cHP: 850, mHP: 900 } }));
        expect(panel.reads).toBe(0);
        listeners.battle_updated(tick(11, { 1: { cHP: 250, mHP: 300 } }));
        expect(panel.reads).toBe(1);
    });

    /** The wave before the one nothing announces: one named Eyes, hit once */
    const announcedFight = (battleId) => {
        listeners.new_battle({
            combatStartTime: '2026-12-14T03:00:00Z',
            players: [{ name: 'Ann' }],
            monsters: { 0: { name: 'Eyes', currentHitpoints: 900, combatDetails: { maxHitpoints: 900 } } },
        });
        listeners.battle_updated(hit(battleId, 1, 850, 900));
    };
    const hit = (battleId, swings, cHP, mHP) => ({
        battleId,
        pMap: { 0: { cHP: 1000, mHP: 1000, cMP: 500, atkCounter: swings, isAutoAtk: true } },
        mMap: { 0: { cHP, mHP, dmgCounter: swings } },
    });
    const damageBy = () =>
        Object.fromEntries(tracker.damageBreakdown().enemies.map((enemy) => [enemy.name, enemy.damage]));

    test('a wave a reconnect joined without its new_battle is not filed under the last wave’s monster', () => {
        announcedFight(7);
        panel.names = { 0: 'Veyes' };
        listeners.battle_updated(hit(8, 2, 5000, 5000));
        listeners.battle_updated(hit(8, 3, 4000, 5000));

        expect(damageBy()).toEqual({ Eyes: 50, Veyes: 1000 });
        // The new monster's bar is not taken for the old one's either
        expect(tracker.damageBreakdown().enemies.find((enemy) => enemy.name === 'Eyes').maxHP).toBe(900);
    });

    test('nor when the last fight kept its battle id, as every labyrinth room does', () => {
        announcedFight(1);
        // A second fight announced under the same id: its first tick moves no id
        announcedFight(1);
        panel.names = { 0: 'Veyes' };
        listeners.battle_updated(hit(2, 2, 5000, 5000));
        listeners.battle_updated(hit(2, 3, 4000, 5000));

        expect(damageBy()).toEqual({ Eyes: 100, Veyes: 1000 });
    });
});
