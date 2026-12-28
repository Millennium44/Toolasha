/** @vitest-environment happy-dom */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({ setting: true, onClass: null, onConfirm: null }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (id) => id === 'talismanRollButtonNames' && game.setting },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, cls, callback) => {
            const key = cls.startsWith('TalismanModal') ? 'onClass' : 'onConfirm';
            game[key] = callback;
            return () => {
                game[key] = null;
            };
        },
    },
}));

const { default: feature, rollButtonName } = await import('./talisman-roll-buttons.js');

const observed = () => new Promise((resolve) => setTimeout(resolve, 0));
const names = () => [...document.querySelectorAll('button')].map((button) => button.textContent);

function openWindow(html = '<button>Reroll</button>') {
    document.body.innerHTML = `<div class="TalismanModal_talismanModal__1ocVR">${html}<div id="roll"></div></div>`;
    game.onClass?.(document.body.firstElementChild);
}
/** The game draws the pair in a nested section once a roll waits for an answer */
const roll = (keep = 'Keep Current', use = 'Use New Roll') => {
    document.getElementById('roll').innerHTML =
        `<div role="dialog"><button>${use}</button><button>${keep}<span></span></button></div>`;
};

/** As live: a second window on the body, outside the talisman's own */
function openConfirm() {
    document.body.insertAdjacentHTML(
        'beforeend',
        '<div class="MuiDialog-root DialogModal_dialogModal__1KGzv"><h2>Keep current modifiers?</h2>' +
            '<p>Total modifier grades: 13 → 10</p><button>Back to Comparison</button><button>Keep Current</button></div>'
    );
    const confirm = document.body.lastElementChild;
    game.onConfirm?.(confirm);
    return confirm;
}

beforeEach(() => {
    game.setting = true;
    feature.initialize();
});
afterEach(() => {
    feature.disable();
    document.body.innerHTML = '';
});

describe('the reroll buttons', () => {
    test('are renamed when a roll arrives, on every roll, with the game’s name in the hover', async () => {
        openWindow();
        for (let i = 0; i < 2; i++) {
            roll();
            await observed();
            expect(names()).toEqual(['Reroll', 'Take New Roll', 'Discard New Roll']);
        }
        const [, take, discard] = document.querySelectorAll('button');
        expect(take.title).toContain('Use New Roll');
        expect(discard.title).toMatch(/throws the new roll away.*Keep Current/);
        // Left alone from here on: a write of ours is not a reason for another
        expect(feature.renamed.size).toBe(2);
    });

    test('keep the button, its text node and what a press does', async () => {
        openWindow();
        roll();
        const button = document.querySelectorAll('button')[2];
        const text = button.firstChild;
        const pressed = vi.fn();
        button.addEventListener('click', pressed);
        await observed();
        expect(document.querySelectorAll('button')[2]).toBe(button);
        expect(button.firstChild).toBe(text);
        expect(button.children).toHaveLength(1);
        button.click();
        expect(pressed).toHaveBeenCalledTimes(1);
    });

    test('text the game writes over a renamed one is renamed in turn, or left when it is another button', async () => {
        openWindow();
        roll();
        await observed();
        const text = document.querySelectorAll('button')[2].firstChild;
        text.nodeValue = 'Keep Current';
        await observed();
        expect(text.nodeValue).toBe('Discard New Roll');
        text.nodeValue = 'Close';
        await observed();
        expect(text.nodeValue).toBe('Close');
        expect(text.parentElement.title).toBe('');
    });

    test('another language keeps its own words', async () => {
        openWindow();
        roll('保留当前', '使用新结果');
        await observed();
        expect(names()).toEqual(['Reroll', '使用新结果', '保留当前']);
    });

    test('the same words outside the talisman window are not touched', async () => {
        openWindow();
        document.body.insertAdjacentHTML('beforeend', '<button>Keep Current</button>');
        roll();
        await observed();
        expect(names().at(-1)).toBe('Keep Current');
    });
});

describe('the window that asks before a better roll is thrown away', () => {
    test('says the same as the button that opened it, and gets the game’s words back when turned off', () => {
        openWindow();
        roll();
        const confirm = openConfirm();
        expect(confirm.querySelector('h2').textContent).toBe('Discard the new roll?');
        expect(confirm.querySelector('h2').title).toBe('');
        expect([...confirm.querySelectorAll('button')].map((b) => b.textContent)).toEqual([
            'Back to Comparison',
            'Discard New Roll',
        ]);
        expect(confirm.querySelector('p').textContent).toBe('Total modifier grades: 13 → 10');
        feature.disable();
        expect(confirm.querySelector('h2').textContent).toBe('Keep current modifiers?');
        expect(confirm.querySelectorAll('button')[1].textContent).toBe('Keep Current');
        feature.initialize();
        expect(confirm.querySelector('h2').textContent).toBe('Discard the new roll?');
    });

    test('the talisman window is still followed after it, and closed windows are let go', async () => {
        openWindow();
        roll();
        openConfirm().remove();
        openConfirm().remove();
        openConfirm();
        expect(feature.watched.size).toBe(2);
        roll();
        await observed();
        expect(names()).toContain('Take New Roll');
        expect(names()).not.toContain('Use New Roll');
    });

    test('a question with no talisman window open is left alone', () => {
        document.body.innerHTML = '';
        expect(openConfirm().querySelector('h2').textContent).toBe('Keep current modifiers?');
    });
});

describe('turning it off and on', () => {
    test('puts the game’s words back in an open window, and names it again when turned on', async () => {
        openWindow();
        roll();
        await observed();
        feature.disable();
        expect(names()).toEqual(['Reroll', 'Use New Roll', 'Keep Current']);
        expect(document.querySelector('[title]')).toBeNull();
        roll();
        await observed();
        expect(names()).toEqual(['Reroll', 'Use New Roll', 'Keep Current']);
        feature.initialize();
        expect(names()).toEqual(['Reroll', 'Take New Roll', 'Discard New Roll']);
    });

    test('off from the start, nothing is watched and advice uses the game’s names', () => {
        expect(rollButtonName('Keep Current')).toBe('Discard New Roll');
        feature.disable();
        game.setting = false;
        feature.initialize();
        expect(game.onClass).toBeNull();
        expect(game.onConfirm).toBeNull();
        expect(rollButtonName('Keep Current')).toBe('Keep Current');
        expect(rollButtonName('Use New Roll')).toBe('Use New Roll');
    });
});
