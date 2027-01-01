/** @vitest-environment happy-dom */
/**
 * Tests for Choice Dialog
 */
import { describe, test, it, expect, afterEach, vi } from 'vitest';
import { askChoice } from './choice-dialog.js';
import { GAME_COLORS, GAME_FRAME } from './game-look.js';

function backdrop() {
    return document.body.querySelector('div');
}

afterEach(() => {
    document.body.innerHTML = '';
});

describe('askChoice', () => {
    test('resolves with the value of the clicked choice', async () => {
        const promise = askChoice({
            title: 'Add or replace?',
            choices: [
                { value: 'add', label: 'Add' },
                { value: 'replace', label: 'Replace' },
            ],
        });

        const buttons = document.body.querySelectorAll('button');
        expect(buttons).toHaveLength(2);
        expect(buttons[0].textContent).toBe('Add');
        buttons[1].dispatchEvent(new Event('click', { bubbles: true }));

        expect(await promise).toBe('replace');
    });

    it.each([
        ['a finger', true, '40px'],
        ['a mouse', false, '1.875rem'],
    ])('%s: every choice is at least %s tall', (_name, coarse, height) => {
        vi.stubGlobal('matchMedia', (query) => ({ matches: coarse && query === '(pointer: coarse)' }));
        askChoice({
            title: 'T',
            choices: [
                { value: 'a', label: 'A', tone: 'primary' },
                { value: 'b', label: 'B', tone: 'danger' },
            ],
        });
        for (const button of document.body.querySelectorAll('button')) expect(button.style.minHeight).toBe(height);
        vi.unstubAllGlobals();
    });

    test('removes the dialog from the DOM after resolving', async () => {
        const promise = askChoice({ title: 'T', choices: [{ value: 'x', label: 'X' }] });
        document.body.querySelector('button').click();
        await promise;
        expect(document.body.children).toHaveLength(0);
    });

    test('resolves null when Escape is pressed', async () => {
        const promise = askChoice({ title: 'T', choices: [{ value: 'x', label: 'X' }] });
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(await promise).toBeNull();
    });

    test('resolves null on clicking the backdrop but not the dialog body', async () => {
        const promise = askChoice({ title: 'T', message: 'body text', choices: [{ value: 'x', label: 'X' }] });
        const backdropEl = backdrop();
        // Click directly on backdrop (event.target === backdrop)
        backdropEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        expect(await promise).toBeNull();
    });

    test('clicking inside the dialog does not dismiss it', async () => {
        const promise = askChoice({ title: 'T', choices: [{ value: 'x', label: 'X' }] });
        const dialogInner = backdrop().firstElementChild; // the dialog box itself
        dialogInner.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));

        // Still pending: resolve for real via button click
        const button = document.body.querySelector('button');
        button.click();
        expect(await promise).toBe('x');
    });

    test('only resolves once even if triggered multiple times', async () => {
        const promise = askChoice({
            title: 'T',
            choices: [
                { value: 'a', label: 'A' },
                { value: 'b', label: 'B' },
            ],
        });
        const buttons = document.body.querySelectorAll('button');
        buttons[0].click();
        buttons[1].click(); // second click should be ignored (already settled)
        expect(await promise).toBe('a');
    });

    test('renders a hint as the button title attribute', async () => {
        const promise = askChoice({
            title: 'T',
            choices: [{ value: 'x', label: 'X', hint: 'Explains X' }],
        });
        expect(document.body.querySelector('button').title).toBe('Explains X');
        document.body.querySelector('button').click();
        await promise;
    });
});

describe('askChoice look', () => {
    test('the dialog uses the game frame and a white title', async () => {
        const promise = askChoice({ title: 'Restore?', message: 'm', choices: [{ value: 'x', label: 'X' }] });
        const dialog = backdrop().firstElementChild;
        expect(dialog.style.background).toBe(GAME_FRAME.background);
        expect(dialog.style.border).toContain('1px solid');
        expect(dialog.style.boxShadow).not.toBe('');
        expect(dialog.firstElementChild.style.color).toBe(GAME_COLORS.text);
        document.body.querySelector('button').click();
        await promise;
    });

    test('a danger choice is filled in the game warning color, the others blue, and the first stays focused', async () => {
        const promise = askChoice({
            title: 'T',
            choices: [
                { value: 'keep', label: 'Keep' },
                { value: 'main', label: 'Main', tone: 'primary' },
                { value: 'wipe', label: 'Wipe', tone: 'danger' },
            ],
        });
        const [keep, main, wipe] = document.body.querySelectorAll('button');
        expect(wipe.style.background).toContain('--color-warning');
        expect(keep.style.background).toContain('--color-space-800');
        expect(main.style.background).toContain('--color-primary');
        wipe.dispatchEvent(new Event('mouseover'));
        expect(wipe.style.background).toContain('--color-warning-hover');
        wipe.dispatchEvent(new Event('mouseout'));
        expect(wipe.style.background).toContain('--color-warning, ');
        expect(document.activeElement).toBe(keep);
        wipe.click();
        expect(await promise).toBe('wipe');
    });
});

describe('askChoice checkboxes', () => {
    test('ticked boxes are written into the passed set whichever button is pressed', async () => {
        const checked = new Set();
        const promise = askChoice({
            title: 'T',
            checkboxes: [
                { value: 'a', label: 'A' },
                { value: 'b', label: 'B', hint: 'second' },
            ],
            checked,
            choices: [{ value: 'go', label: 'Go' }],
        });
        const boxes = document.body.querySelectorAll('input[type="checkbox"]');
        expect(boxes).toHaveLength(2);
        boxes[1].click();
        document.body.querySelector('button').click();
        expect(await promise).toBe('go');
        expect([...checked]).toEqual(['b']);
    });

    test('a needsTick button is disabled until a box is ticked, and again when it is cleared', async () => {
        const promise = askChoice({
            title: 'T',
            checkboxes: [{ value: 'a', label: 'A' }],
            choices: [
                { value: 'keep', label: 'Keep' },
                { value: 'go', label: 'Go', needsTick: true },
            ],
        });
        const [keep, go] = document.body.querySelectorAll('button');
        const box = document.body.querySelector('input[type="checkbox"]');
        expect(keep.disabled).toBe(false);
        expect(go.disabled).toBe(true);
        box.click();
        expect(go.disabled).toBe(false);
        box.click();
        expect(go.disabled).toBe(true);
        keep.click();
        expect(await promise).toBe('keep');
    });

    test('a box ticked beforehand enables a needsTick button from the start', async () => {
        const promise = askChoice({
            title: 'T',
            checkboxes: [{ value: 'a', label: 'A' }],
            checked: new Set(['a']),
            choices: [{ value: 'go', label: 'Go', needsTick: true }],
        });
        const go = document.body.querySelector('button');
        expect(go.disabled).toBe(false);
        go.click();
        expect(await promise).toBe('go');
    });
});

describe('a choice already in force, and a caller that gives up', () => {
    test('focuses the named choice, and aborting answers as a dismissal does', async () => {
        const leaving = new AbortController();
        const promise = askChoice({
            title: 'Which?',
            choices: [
                { value: 'a', label: 'A' },
                { value: 'b', label: 'B' },
            ],
            focus: 'b',
            signal: leaving.signal,
        });
        expect(document.activeElement.textContent).toBe('B');

        leaving.abort();
        await expect(promise).resolves.toBeNull();
        expect(document.body.children).toHaveLength(0);
    });
});
