/** @vitest-environment happy-dom */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({ game: null, typed: [] }));

vi.mock('../../utils/item-navigation.js', () => ({ getGameObject: () => mocks.game }));
vi.mock('../../utils/react-input.js', () => ({
    setReactInputValue: (input, value) => {
        mocks.typed.push(value);
        input.value = value;
    },
}));

import { cancelSupportGiftWait, createSupportGiftLine } from './support-gift.js';

function showWindow({ value = '', withInput = true } = {}) {
    const modal = document.createElement('div');
    modal.className = 'GiftModal_modal__x';
    if (withInput) {
        modal.innerHTML = '<div class="GiftModal_recipientInput__x"><input type="text"></div>';
        modal.querySelector('input').value = value;
    }
    document.body.appendChild(modal);
    return modal;
}

function mountButton() {
    const line = createSupportGiftLine();
    document.body.appendChild(line);
    return line.querySelector('button');
}

let writeText;

beforeEach(() => {
    vi.useFakeTimers();
    mocks.typed = [];
    mocks.game = { handleOpenGift: vi.fn() };
    writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    cancelSupportGiftWait();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
});

describe('the gift line', () => {
    test('says who the gift goes to', () => {
        mountButton();
        expect(document.querySelector('.toolasha-gift-line span').textContent).toBe(
            'Enjoying Toollennium? You can send Millennium44 a gift.'
        );
    });

    test('is not built in the Steam client', () => {
        vi.stubGlobal('electronAPI', { isSteam: true });
        expect(createSupportGiftLine()).toBeNull();
    });

    test('opens the window without a recipient and types the name once it is drawn', async () => {
        const button = mountButton();
        button.click();
        expect(mocks.game.handleOpenGift.mock.calls).toEqual([['']]);

        await vi.advanceTimersByTimeAsync(300);
        showWindow();
        await vi.advanceTimersByTimeAsync(100);

        expect(document.querySelector('input').value).toBe('Millennium44');
        expect(vi.getTimerCount()).toBe(0);
        expect(writeText).not.toHaveBeenCalled();
    });

    test('presses in a row open once and wait once', () => {
        const button = mountButton();
        button.click();
        button.click();
        button.click();
        expect(mocks.game.handleOpenGift).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(1);
    });

    test('a name the player typed in an open window is not overwritten', () => {
        showWindow({ value: 'SomeoneElse' });
        mountButton().click();
        expect(document.querySelector('input').value).toBe('SomeoneElse');
        expect(mocks.typed).toEqual([]);
        expect(mocks.game.handleOpenGift).not.toHaveBeenCalled();
    });

    test('an open window with an empty box is filled without opening it again', () => {
        showWindow();
        mountButton().click();
        expect(document.querySelector('input').value).toBe('Millennium44');
        expect(mocks.game.handleOpenGift).not.toHaveBeenCalled();
    });

    test('closing the window before the box appears ends the wait quietly', async () => {
        const button = mountButton();
        button.click();
        const modal = showWindow({ withInput: false });
        await vi.advanceTimersByTimeAsync(100);
        modal.remove();
        await vi.advanceTimersByTimeAsync(100);

        expect(vi.getTimerCount()).toBe(0);
        expect(writeText).not.toHaveBeenCalled();
        expect(button.textContent).toBe('Send a Gift');
    });

    test.each([
        ['no window ever appears', false],
        ['the window has no name box', true],
    ])('after 2 s, when %s, the name is copied and the wait ends', async (_name, shown) => {
        const button = mountButton();
        button.click();
        if (shown) showWindow({ withInput: false });
        await vi.advanceTimersByTimeAsync(1900);
        expect(writeText).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100);

        expect(writeText).toHaveBeenCalledWith('Millennium44');
        expect(button.textContent).toBe('Name copied');
        await vi.advanceTimersByTimeAsync(3000);
        expect(button.textContent).toBe('Send a Gift');
        expect(vi.getTimerCount()).toBe(0);
    });

    test.each([
        ['there is no game object', () => null],
        ['the game has no gift handler', () => ({})],
        [
            'the handler throws',
            () => ({
                handleOpenGift: () => {
                    throw new Error('no');
                },
            }),
        ],
    ])('when %s the name is copied', async (_name, game) => {
        mocks.game = game();
        const button = mountButton();
        button.click();
        await vi.advanceTimersByTimeAsync(0);

        expect(writeText).toHaveBeenCalledWith('Millennium44');
        expect(button.textContent).toBe('Name copied');
        await vi.advanceTimersByTimeAsync(3000);
        expect(button.textContent).toBe('Send a Gift');
    });

    test('when copying fails too the button says so', async () => {
        mocks.game = null;
        writeText.mockRejectedValue(new Error('denied'));
        const button = mountButton();
        button.click();
        await vi.advanceTimersByTimeAsync(0);

        expect(button.textContent).toBe('Could not open the gift window');
        await vi.advanceTimersByTimeAsync(3000);
        expect(button.textContent).toBe('Send a Gift');
    });

    test('canceling stops a pending wait', async () => {
        const button = mountButton();
        button.click();
        cancelSupportGiftWait();
        showWindow();
        await vi.advanceTimersByTimeAsync(3000);

        expect(document.querySelector('input').value).toBe('');
        expect(writeText).not.toHaveBeenCalled();
    });
});
