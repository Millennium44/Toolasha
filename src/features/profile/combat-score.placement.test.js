import { describe, test, expect } from 'vitest';
import { placeProfileCards } from './profile-card-placement.js';

const desktop = { width: 1900, height: 1000 };
const win = { left: 700, top: 100, width: 500, height: 600 };
const score = { width: 220, height: 300, minWidth: 206 };
const abilities = { width: 400, height: 200, minWidth: 326 };

// Measured live: this window leaves 166px under it for a card 356px tall
const live = { viewport: { width: 1880, height: 1010 }, window: { left: 740, top: 222, width: 400, height: 604 } };
const phone = { viewport: { width: 412, height: 924 }, window: { left: 16, top: 62, width: 380, height: 800 } };
const open = { height: 356, expanded: true };

describe('placeProfileCards', () => {
    test.each([
        ['default: score left, abilities under', {}, [472, 100], [750, 708]],
        ['one on each side', { layout: 'sides' }, [472, 100], [1208, 100]],
        ['both on the left, under the score', { layout: 'left' }, [472, 100], [292, 408]],
        [
            'left, a taller score pushes abilities down',
            { layout: 'left', score: { height: 500 } },
            [472, 100],
            [292, 608],
        ],
        // No side room: the score goes under the window and the abilities card under the score
        [
            'phone with room under',
            { viewport: { width: 412, height: 924 }, window: { left: 16, top: 16, width: 380, height: 500 } },
            [96, 524],
            [10, null],
        ],
        ['a window filling the screen pins to the bottom', { window: { left: 5, top: 5, width: 1890, height: 990 } }],
        ['a dragged card follows the window', { score: { offset: { dx: -50, dy: 20 } } }, [650, 120], [750, 708]],
        ['expanded: beside the window', { ...live, abilities: open }, undefined, [1148, 222], 778],
        [
            'expanded: left of the window when the score card is on the right',
            { ...live, score: { offset: { dx: 408, dy: 0 } }, abilities: open },
            undefined,
            [332, 222],
            778,
        ],
        [
            'expanded in the left layout: the free right side',
            { ...live, layout: 'left', score: { height: 600 }, abilities: open },
            undefined,
            [1148, 222],
            778,
        ],
        ['expanded on a phone: under the title and tabs', { ...phone, abilities: open }, undefined, [10, 558], 356],
        [
            'expanded after a drag: grows where it is',
            { ...live, abilities: { ...open, offset: { dx: 0, dy: 600 } } },
            undefined,
            [740, 822],
            178,
        ],
        [
            'expanded after a resize: not moved',
            { ...live, abilities: { ...open, sized: true } },
            undefined,
            [740, 834],
            166,
        ],
    ])('%s', (_name, change, scoreAt, abilitiesAt, room) => {
        const sizes = { ...score, ...change.score };
        const view = change.viewport || desktop;
        const shown = { ...abilities, ...change.abilities };
        const spots = placeProfileCards({
            window: change.window || win,
            viewport: view,
            layout: change.layout || 'below',
            score: sizes,
            abilities: shown,
        });
        if (room) expect(spots.abilities.maxHeight).toBe(room);
        for (const [spot, at, card] of [
            [spots.score, scoreAt, sizes],
            [spots.abilities, abilitiesAt, shown],
        ]) {
            if (at === undefined) continue;
            if (at) {
                expect(spot.left).toBe(at[0]);
                if (at[1] !== null) expect(spot.top).toBe(at[1]);
            } else {
                // Pinned: against the bottom edge, clear of the title and tabs
                expect(spot.top).toBeGreaterThanOrEqual(790);
            }
            // Never taller than the screen allows
            expect(spot.top + Math.min(spot.maxHeight, card.height)).toBeLessThanOrEqual(view.height);
        }
    });

    test('two cards pinned over a full-height window do not cover each other or its title', () => {
        const { score: one, abilities: two } = placeProfileCards({
            window: { left: 11, top: 62, width: 390, height: 800 },
            viewport: { width: 412, height: 924 },
            layout: 'below',
            score: { ...score, height: 900 },
            abilities: { ...abilities, height: 110 },
        });
        expect(two.top + 110).toBeLessThanOrEqual(one.top);
        expect(two.top).toBeGreaterThan(62 + 120);
    });

    test('opening a card does not move it to another place', () => {
        const tight = { left: 700, top: 270, width: 500, height: 612 };
        const at = (height) => {
            const { left, top } = placeProfileCards({
                window: tight,
                viewport: desktop,
                layout: 'below',
                score,
                abilities: { ...abilities, height },
            }).abilities;
            return { left, side: top < tight.top ? 'above' : 'below' };
        };
        expect(at(75)).toEqual(at(200));
    });

    test('a score card taller than the screen is limited to it', () => {
        const spots = placeProfileCards({
            window: win,
            viewport: desktop,
            layout: 'below',
            score: { ...score, height: 1400 },
        });
        expect(spots.score).toMatchObject({ top: 100, maxHeight: 890 });
    });

    test('a window with no box places nothing', () => {
        const empty = { left: 0, top: 0, width: 0, height: 0 };
        expect(placeProfileCards({ window: empty, viewport: desktop, layout: 'below', score })).toBeNull();
    });
});
