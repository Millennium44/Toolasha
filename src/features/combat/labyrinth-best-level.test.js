/** @vitest-environment happy-dom */
import { beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({ crate: '', skills: [{ skillHrid: '/skills/milking', level: 100 }] }));

const crateBuffs = (levels) => [{ typeHrid: '/buff_types/milking_level', ratioBoost: 0, flatBoost: levels }];

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getSkills: () => game.skills,
        get characterData() {
            return { characterSetting: { labyrinthTeaCrateHrid: game.crate } };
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
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('./labyrinth-tracker.js', () => ({ default: {} }));

const { default: bestLevel } = await import('./labyrinth-best-level.js');

/** The badge drawn for a best level of 120 on the milking row */
function badge(roomHrid = '/skills/milking') {
    document.body.innerHTML = '<div id="cell"></div>';
    bestLevel.injectBadge(document.getElementById('cell'), 120, roomHrid);
    return document.querySelector('.mwi-labyrinth-best');
}

beforeEach(() => {
    game.crate = '';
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

    test('a monster room shows no gap', () => {
        expect(badge('/monsters/siren').textContent).toBe('Best: 120');
    });
});
