/** @vitest-environment happy-dom */
import { beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({
    handlers: new Map(),
    crate: '',
    run: null,
    socket: new Map(),
    skills: [{ skillHrid: '/skills/milking', level: 100 }],
}));

const crateBuffs = (levels) => [{ typeHrid: '/buff_types/milking_level', ratioBoost: 0, flatBoost: levels }];

vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, handler) => game.handlers.set(event, handler),
        off: (event, handler) => game.handlers.get(event) === handler && game.handlers.delete(event),
        getSkills: () => game.skills,
        get characterData() {
            return { characterSetting: { labyrinthTeaCrateHrid: game.crate }, labyrinth: game.run };
        },
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/basic_tea_crate': { name: 'Basic Tea Crate' },
                '/items/expert_tea_crate': { name: 'Expert Tea Crate' },
            },
            // Values read off the test server 2026-12-12
            labyrinthCrateDetailMap: {
                '/items/basic_tea_crate': crateBuffs(5),
                '/items/expert_tea_crate': crateBuffs(15),
            },
        }),
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => game.socket.set(type, handler),
        off: (type, handler) => game.socket.get(type) === handler && game.socket.delete(type),
    },
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, onReady: () => () => {} } }));
vi.mock('./labyrinth-tracker.js', () => ({
    default: { onUpdate: () => {}, offUpdate: () => {}, getBestLevel: () => 120 },
}));

const { default: bestLevel } = await import('./labyrinth-best-level.js');

/** The badge drawn for a best level of 120 on the milking row */
function badge(roomHrid = '/skills/milking') {
    document.body.innerHTML = '<div id="cell"></div>';
    bestLevel.injectBadge(document.getElementById('cell'), 120, roomHrid);
    return document.querySelector('.mwi-labyrinth-best');
}

beforeEach(() => {
    game.crate = '';
    game.run = null;
    game.socket.clear();
});

describe('the gap beside a best level', () => {
    test.each([
        ['/items/expert_tea_crate', 'Best: 120 (+5)', 'Expert Tea Crate: +15'],
        ['/items/basic_tea_crate', 'Best: 120 (+15)', 'Basic Tea Crate: +5'],
        ['', 'Best: 120 (+20)', 'No tea crate: +0'],
    ])('counts the crate picked for the run (%s)', (crate, text, line) => {
        game.crate = crate;
        const el = badge();
        expect(el.textContent).toBe(text);
        expect(el.title).toContain(line);
    });

    test('picking another crate redraws the rows on screen, until the feature is off', () => {
        game.crate = '/items/basic_tea_crate';
        bestLevel.initialize();
        document.body.innerHTML =
            '<table><tr><td><div class="LabyrinthPanel_roomLabel"><svg><use href="/static/media/skills_sprite.svg#milking"></use></svg></div></td>' +
            '<td><div class="LabyrinthPanel_skipThreshold"></div></td></tr></table>';
        bestLevel.refreshAll();
        const text = () => document.querySelector('.mwi-labyrinth-best')?.textContent;
        expect(text()).toBe('Best: 120 (+15)');

        game.crate = '/items/expert_tea_crate';
        game.handlers.get('setting_updated')();
        expect(text()).toBe('Best: 120 (+5)');

        bestLevel.disable();
        expect(game.handlers.has('setting_updated')).toBe(false);
    });

    test('an open run keeps the crate it was entered with, whatever is picked now', () => {
        // Entered with the Expert crate (+15), then Basic (+5) was picked for the next run
        game.crate = '/items/basic_tea_crate';
        game.run = { isActive: true, teaCrateItemHrid: '/items/expert_tea_crate' };
        const el = badge();
        expect(el.textContent).toBe('Best: 120 (+5)');
        expect(el.title).toContain('Expert Tea Crate: +15');
    });

    test('an ended run leaves the picked crate in force', () => {
        game.crate = '/items/basic_tea_crate';
        game.run = { isActive: false, teaCrateItemHrid: '/items/expert_tea_crate' };
        expect(badge().textContent).toBe('Best: 120 (+15)');
    });

    test('a run starting and ending redraws the rows on screen', () => {
        game.crate = '/items/basic_tea_crate';
        bestLevel.initialize();
        document.body.innerHTML =
            '<table><tr><td><div class="LabyrinthPanel_roomLabel"><svg><use href="/static/media/skills_sprite.svg#milking"></use></svg></div></td>' +
            '<td><div class="LabyrinthPanel_skipThreshold"></div></td></tr></table>';
        bestLevel.refreshAll();
        const text = () => document.querySelector('.mwi-labyrinth-best')?.textContent;
        expect(text()).toBe('Best: 120 (+15)');

        game.run = { isActive: true, teaCrateItemHrid: '/items/expert_tea_crate' };
        game.socket.get('labyrinth_updated')({ labyrinth: game.run });
        expect(text()).toBe('Best: 120 (+5)');

        game.run = { isActive: false, teaCrateItemHrid: '/items/expert_tea_crate' };
        game.socket.get('labyrinth_updated')({ labyrinth: game.run });
        expect(text()).toBe('Best: 120 (+15)');

        bestLevel.disable();
        expect(game.socket.has('labyrinth_updated')).toBe(false);
    });

    test('a monster room shows no gap', () => {
        expect(badge('/monsters/siren').textContent).toBe('Best: 120');
    });
});
