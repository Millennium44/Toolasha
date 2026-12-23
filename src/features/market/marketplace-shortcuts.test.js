/**
 * @vitest-environment happy-dom
 *
 * The 8/13/2026 update made marketplace quantity/price fields typable text
 * inputs instead of number inputs, which means their displayed value can carry
 * a thousands separator (e.g. "45,000,000"). A few spots in this file read
 * those fields with raw `parseInt`, which stops at the first comma — silently
 * truncating a value to a tiny fraction of what was typed or displayed.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        onReady: (_name, callback) => {
            callback();
            return () => {};
        },
    },
}));
const inventory = vi.hoisted(() => []);
vi.mock('../../core/data-manager.js', () => ({ default: { characterItems: inventory } }));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: () => {} }));

const settingsMock = vi.hoisted(() => ({ market_quickInputButtons: true, market_multiplierButtons: true }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => settingsMock[key] ?? false,
        getSettingValue: (key, fallback) => settingsMock[key] ?? fallback,
        onSettingChange: () => {},
    },
}));

const { default: marketplaceShortcuts } = await import('./marketplace-shortcuts.js');

beforeEach(() => {
    document.body.innerHTML = '';
    marketplaceShortcuts.addMode = false;
    marketplaceShortcuts.pendingQuantity = null;
});

describe('executeAction reads the submenu quantity as a comma-formatted number', () => {
    test('a thousands-separated amount is not truncated at the comma', async () => {
        vi.useFakeTimers();
        try {
            document.body.innerHTML = `<div class="Item_amountInputContainer"><input value="12,000" /></div>`;

            // executeAction goes on to navigate + poll the marketplace DOM for a
            // listing button that never appears here; only the quantity capture
            // (synchronous, before any of that) matters for this regression.
            const p = marketplaceShortcuts.executeAction('sell-listing', '/items/whatever', 0);
            expect(marketplaceShortcuts.pendingQuantity).toBe(12000);

            const settled = p.catch(() => {});
            await vi.runAllTimersAsync();
            await settled;
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('Marketplace Action dropdown portal', () => {
    function actionMenu() {
        const menu = document.createElement('div');
        menu.className = 'Item_actionMenu__liveHash';
        menu.style.overflow = 'hidden';
        menu.innerHTML = '<button class="Button_button__liveHash">View Marketplace</button>';
        document.body.appendChild(menu);
        return menu;
    }

    test("renders the panel under its toggle in <body>, outside the game's clipped menu", () => {
        const menu = actionMenu();
        const dropdown = marketplaceShortcuts.buildDropdown(menu, '/items/cheese', 0);
        menu.appendChild(dropdown);
        const toggle = dropdown.querySelector('.mwi-marketplace-dropdown-toggle');
        vi.spyOn(toggle, 'getBoundingClientRect').mockReturnValue({ left: 80, bottom: 144, width: 220 });

        toggle.click();

        const panel = dropdown._dropdownPanel;
        expect(panel.parentElement).toBe(document.body);
        expect(menu.contains(panel)).toBe(false);
        expect(panel.style.position).toBe('fixed');
        expect(panel.style.top).toBe('148px');
        expect(panel.style.left).toBe('80px');
        expect(panel.style.minWidth).toBe('220px');
        expect(panel.getAttribute('data-toolasha-surface')).toBe('popover');
        expect(panel.style.display).toBe('flex');
    });

    test("press events on a panel button stay out of the game's click-away listener", () => {
        const menu = actionMenu();
        const dropdown = marketplaceShortcuts.buildDropdown(menu, '/items/cheese', 0);
        menu.appendChild(dropdown);
        dropdown.querySelector('.mwi-marketplace-dropdown-toggle').click();
        const panel = document.querySelector('.mwi-marketplace-dropdown-panel');
        const seen = [];
        const types = ['touchstart', 'touchend', 'mousedown', 'mouseup', 'pointerdown', 'pointerup'];
        for (const type of types) document.addEventListener(type, () => seen.push(type));
        const option = panel.querySelector('button');
        for (const type of types) option.dispatchEvent(new Event(type, { bubbles: true }));
        expect(seen).toEqual([]);
        expect(panel.isConnected).toBe(true);
        document.body.dispatchEvent(new Event('touchend', { bubbles: true }));
        expect(seen).toEqual(['touchend']);
    });

    test('disable removes the portaled panel as well as its native-menu toggle', () => {
        const menu = actionMenu();
        const dropdown = marketplaceShortcuts.buildDropdown(menu, '/items/cheese', 0);
        menu.appendChild(dropdown);

        marketplaceShortcuts.disable();

        expect(document.querySelector('.mwi-marketplace-dropdown')).toBeNull();
        expect(document.querySelector('.mwi-marketplace-dropdown-panel')).toBeNull();
        marketplaceShortcuts.initialize();
    });

    test('opening a second item menu closes the first portaled panel', () => {
        const firstMenu = actionMenu();
        const first = marketplaceShortcuts.buildDropdown(firstMenu, '/items/cheese', 0);
        firstMenu.appendChild(first);
        const secondMenu = actionMenu();
        const second = marketplaceShortcuts.buildDropdown(secondMenu, '/items/milk', 0);
        secondMenu.appendChild(second);
        first.querySelector('.mwi-marketplace-dropdown-toggle').click();
        second.querySelector('.mwi-marketplace-dropdown-toggle').click();

        expect(first._dropdownPanel.style.display).toBe('none');
        expect(second._dropdownPanel.style.display).toBe('flex');
    });

    test('an outside click closes the open portal and it reopens in one click', () => {
        const menu = actionMenu();
        const dropdown = marketplaceShortcuts.buildDropdown(menu, '/items/cheese', 0);
        menu.appendChild(dropdown);
        const toggle = dropdown.querySelector('.mwi-marketplace-dropdown-toggle');
        toggle.click();
        expect(dropdown._dropdownPanel.style.display).toBe('flex');

        document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));

        expect(dropdown._dropdownPanel.style.display).toBe('none');

        toggle.click();
        expect(dropdown._dropdownPanel.style.display).toBe('flex');
    });

    test('Escape closes the portal and it reopens in one click', () => {
        const menu = actionMenu();
        const dropdown = marketplaceShortcuts.buildDropdown(menu, '/items/cheese', 0);
        menu.appendChild(dropdown);
        const toggle = dropdown.querySelector('.mwi-marketplace-dropdown-toggle');
        toggle.click();

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

        expect(dropdown._dropdownPanel.style.display).toBe('none');
        toggle.click();
        expect(dropdown._dropdownPanel.style.display).toBe('flex');
    });

    test('Escape is spent on an open portal, and left alone when none is open', () => {
        const menu = actionMenu();
        const dropdown = marketplaceShortcuts.buildDropdown(menu, '/items/cheese', 0);
        menu.appendChild(dropdown);
        dropdown.querySelector('.mwi-marketplace-dropdown-toggle').click();
        const press = () => {
            const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
            document.dispatchEvent(event);
            return event.defaultPrevented;
        };

        expect(press()).toBe(true);
        expect(press()).toBe(false);
    });

    test('watches the document only while a portaled panel is open', async () => {
        marketplaceShortcuts.closeAllDropdowns();
        const menu = actionMenu();
        const dropdown = marketplaceShortcuts.buildDropdown(menu, '/items/cheese', 0);
        menu.appendChild(dropdown);
        const toggle = dropdown.querySelector('.mwi-marketplace-dropdown-toggle');
        expect(marketplaceShortcuts.portalObserver).toBeNull();

        toggle.click();
        expect(marketplaceShortcuts.portalObserver).not.toBeNull();
        expect(marketplaceShortcuts.scrollHandler).not.toBeNull();

        toggle.click();
        expect(marketplaceShortcuts.portalObserver).toBeNull();
        expect(marketplaceShortcuts.scrollHandler).toBeNull();
        expect(marketplaceShortcuts.resizeHandler).toBeNull();

        toggle.click();
        document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(marketplaceShortcuts.portalObserver).toBeNull();

        // The game removing an open panel's menu also ends the watch
        toggle.click();
        menu.remove();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(marketplaceShortcuts.portalObserver).toBeNull();
    });

    test('a toggle near the bottom of the viewport opens the panel above it', () => {
        const menu = actionMenu();
        const dropdown = marketplaceShortcuts.buildDropdown(menu, '/items/cheese', 0);
        menu.appendChild(dropdown);
        const toggle = dropdown.querySelector('.mwi-marketplace-dropdown-toggle');
        const bottom = window.innerHeight - 10;
        vi.spyOn(toggle, 'getBoundingClientRect').mockReturnValue({
            left: 80,
            top: bottom - 30,
            bottom,
            width: 220,
        });
        vi.spyOn(dropdown._dropdownPanel, 'getBoundingClientRect').mockReturnValue({ height: 140 });

        toggle.click();

        expect(dropdown._dropdownPanel.style.top).toBe(`${bottom - 30 - 4 - 140}px`);
    });

    test('a toggle near the right edge keeps the panel inside the viewport', () => {
        const menu = actionMenu();
        const dropdown = marketplaceShortcuts.buildDropdown(menu, '/items/cheese', 0);
        menu.appendChild(dropdown);
        const toggle = dropdown.querySelector('.mwi-marketplace-dropdown-toggle');
        vi.spyOn(toggle, 'getBoundingClientRect').mockReturnValue({
            left: window.innerWidth - 100,
            top: 100,
            bottom: 130,
            width: 220,
        });

        toggle.click();

        expect(dropdown._dropdownPanel.style.left).toBe(`${window.innerWidth - 220}px`);
    });

    test('scrolling the menu that holds the toggle closes the panel, other scrolling does not', () => {
        const menu = actionMenu();
        const dropdown = marketplaceShortcuts.buildDropdown(menu, '/items/cheese', 0);
        menu.appendChild(dropdown);
        const chat = document.createElement('div');
        document.body.appendChild(chat);
        dropdown.querySelector('.mwi-marketplace-dropdown-toggle').click();

        chat.dispatchEvent(new Event('scroll'));
        expect(dropdown._dropdownPanel.style.display).toBe('flex');

        menu.dispatchEvent(new Event('scroll'));
        expect(dropdown._dropdownPanel.style.display).toBe('none');
    });

    test("removing the game's item menu removes its portaled panel", async () => {
        const menu = actionMenu();
        const dropdown = marketplaceShortcuts.buildDropdown(menu, '/items/cheese', 0);
        menu.appendChild(dropdown);
        dropdown.querySelector('.mwi-marketplace-dropdown-toggle').click();

        menu.remove();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(dropdown._dropdownPanel.isConnected).toBe(false);
    });
});

describe('teardown cancels delayed marketplace work', () => {
    test('a shortcut does not resume into a marketplace click after disable', async () => {
        vi.useFakeTimers();
        const click = vi.spyOn(marketplaceShortcuts, 'clickInstantActionButton').mockResolvedValue();
        try {
            const pending = marketplaceShortcuts.executeAction('buy', '/items/whatever', 0);

            marketplaceShortcuts.disable();
            await vi.advanceTimersByTimeAsync(300);
            await pending;

            expect(click).not.toHaveBeenCalled();
        } finally {
            click.mockRestore();
            marketplaceShortcuts.initialize();
            vi.useRealTimers();
        }
    });

    test('disable clears a captured quantity before another character can reuse it', () => {
        marketplaceShortcuts.pendingQuantity = 250;

        marketplaceShortcuts.disable();

        expect(marketplaceShortcuts.pendingQuantity).toBeNull();
        marketplaceShortcuts.initialize();
    });

    test('disable cancels queued modal injections', () => {
        vi.useFakeTimers();
        try {
            const modal = document.createElement('div');
            modal.innerHTML = `
                <div class="MarketplacePanel_header__x">Buy Listing</div>
                <div class="outer">
                    <div class="wrapper">
                        <div class="MarketplacePanel_quantityInputs__x"><input value="5" /></div>
                    </div>
                </div>`;
            document.body.appendChild(modal);

            marketplaceShortcuts.injectQuickInputButtons(modal);
            marketplaceShortcuts.disable();
            vi.advanceTimersByTime(150);

            expect(modal.querySelector('.mwi-mp-quick-input')).toBeNull();
        } finally {
            marketplaceShortcuts.initialize();
            vi.useRealTimers();
        }
    });
});

describe('quick-input preset buttons read the quantity field as a comma-formatted number', () => {
    test('accumulating a preset onto a comma-formatted quantity adds to the real value', () => {
        vi.useFakeTimers();
        try {
            const modal = document.createElement('div');
            modal.innerHTML = `
                <div class="MarketplacePanel_header__x">Buy Listing</div>
                <div class="outer">
                    <div class="wrapper">
                        <div class="MarketplacePanel_quantityInputs__x"><input value="5,000" /></div>
                    </div>
                </div>`;
            document.body.appendChild(modal);

            marketplaceShortcuts.addMode = true;
            marketplaceShortcuts.injectQuickInputButtons(modal);
            vi.advanceTimersByTime(150);

            const quantityInput = modal.querySelector('input');
            const presetButton = Array.from(modal.querySelectorAll('.mwi-quick-input-btn')).find(
                (btn) => btn.textContent === '1,000'
            );
            expect(presetButton).toBeTruthy();
            presetButton.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));

            // Without the fix: parseInt("5,000") === 5, so this would read "1,005"
            expect(quantityInput.value).toBe('6000');
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('the ÷2 / ×2 multiplier buttons read price and quantity as comma-formatted numbers', () => {
    const priceModal = () => {
        const modal = document.createElement('div');
        modal.innerHTML = `
            <div class="MarketplacePanel_header__x">Sell Listing</div>
            <div class="MarketplacePanel_priceInputs__x">
                <input value="45,000,000" />
                <div class="MarketplacePanel_buttonContainer__a"><button class="btn">1</button></div>
                <div class="MarketplacePanel_buttonContainer__b"><button class="btn">Max</button></div>
            </div>`;
        document.body.appendChild(modal);
        return modal;
    };

    test('÷2 halves a large comma-formatted price instead of collapsing it to near-zero', () => {
        vi.useFakeTimers();
        try {
            const modal = priceModal();
            marketplaceShortcuts.injectMultiplierButtons(modal);
            vi.advanceTimersByTime(100);

            const divideBtn = Array.from(modal.querySelectorAll('button')).find((b) => b.textContent === '÷2');
            expect(divideBtn).toBeTruthy();
            divideBtn.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));

            const input = modal.querySelector('input');
            // Without the fix: parseInt("45,000,000") === 45, floor(45/2) === 22
            expect(input.value).toBe('22500000');
        } finally {
            vi.useRealTimers();
        }
    });

    test('×2 doubles a large comma-formatted price instead of doubling a truncated one', () => {
        vi.useFakeTimers();
        try {
            const modal = priceModal();
            marketplaceShortcuts.injectMultiplierButtons(modal);
            vi.advanceTimersByTime(100);

            const multiplyBtn = Array.from(modal.querySelectorAll('button')).find((b) => b.textContent === '×2');
            expect(multiplyBtn).toBeTruthy();
            multiplyBtn.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));

            const input = modal.querySelector('input');
            // Without the fix: parseInt("45,000,000") === 45, 45 * 2 === 90
            expect(input.value).toBe('90000000');
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('÷2 and ×2 on an empty box', () => {
    test.each(['÷2', '×2'])('%s writes nothing', (label) => {
        vi.useFakeTimers();
        try {
            const modal = document.createElement('div');
            modal.innerHTML = `
                <div class="MarketplacePanel_header__x">Sell Listing</div>
                <div class="MarketplacePanel_priceInputs__x">
                    <input value="" />
                    <div class="MarketplacePanel_buttonContainer__a"><button class="btn">1</button></div>
                    <div class="MarketplacePanel_buttonContainer__b"><button class="btn">Max</button></div>
                </div>`;
            document.body.appendChild(modal);
            marketplaceShortcuts.injectMultiplierButtons(modal);
            vi.advanceTimersByTime(100);

            Array.from(modal.querySelectorAll('button'))
                .find((button) => button.textContent === label)
                .click();

            expect(modal.querySelector('input').value).toBe('');
        } finally {
            vi.useRealTimers();
        }
    });
});

/*
 * `findQuantityInput` used to end in `return allInputs[0]`. In a Sell Now modal
 * whose price field has been woken into a real input, the first input IS the
 * price — so a modal whose labels the walk could not read handed the caller a
 * price. The one caller that matters is the Bulk Sell strip's Confirm guard,
 * which compares that number to the queued count before pressing the game's own
 * sell button: a fail-open shape on the one feature that sells for you.
 */
describe('findQuantityInput refuses rather than guessing positionally', () => {
    /**
     * A modal with two inputs and no readable labels — the shape the walk
     * cannot identify.
     * @returns {HTMLElement}
     */
    function unlabelledModal() {
        const modal = document.createElement('div');
        modal.innerHTML = `
            <div><div><input value="45,000,000" /></div></div>
            <div><div><input value="7" /></div></div>
        `;
        return modal;
    }

    test('an unidentifiable quantity field is null, not the price', () => {
        const modal = unlabelledModal();
        const found = marketplaceShortcuts.findQuantityInput(modal);
        expect(found).toBeNull();
        // Specifically not the price, which is what the positional fallback gave
        expect(found?.value).not.toBe('45,000,000');
    });

    test("the game's own quantity row is still identification enough", () => {
        const modal = document.createElement('div');
        modal.innerHTML = `
            <div class="MarketplacePanel_priceInputs__x"><input value="45,000,000" /></div>
            <div class="MarketplacePanel_quantityInputs__y"><input value="7" /></div>
        `;
        expect(marketplaceShortcuts.findQuantityInput(modal).value).toBe('7');
    });

    test('a labelled field is still found by walking outward to the label', () => {
        const modal = document.createElement('div');
        modal.innerHTML = `
            <div>Price<div><input value="45,000,000" /></div></div>
            <div>Quantity<div><input value="7" /></div></div>
        `;
        expect(marketplaceShortcuts.findQuantityInput(modal).value).toBe('7');
    });

    test('a modal with a single input is identified, not guessed', () => {
        // The price control sleeps as a display div until it is clicked, so a
        // freshly opened sell modal really does carry the quantity field alone
        const modal = document.createElement('div');
        modal.innerHTML = `
            <div class="MarketplacePanel_priceDisplay__z">45,000,000</div>
            <div><div><input value="7" /></div></div>
        `;
        expect(marketplaceShortcuts.findQuantityInput(modal).value).toBe('7');
    });
});

describe('buy autofocus respects mobile and deliberate editing', () => {
    function modal(title = 'Buy Now') {
        const element = document.createElement('div');
        element.innerHTML = `
            <div class="MarketplacePanel_header__fixture">${title}</div>
            <div class="MarketplacePanel_priceInputs__fixture"><input value="3276"></div>
            <div class="MarketplacePanel_quantityInputs__fixture"><input value="1"></div>`;
        document.body.append(element);
        return {
            element,
            price: element.querySelector('input'),
            quantity: element.querySelectorAll('input')[1],
        };
    }

    beforeEach(() => {
        vi.useFakeTimers();
        settingsMock.mobileMode = 'auto';
        vi.stubGlobal(
            'matchMedia',
            vi.fn(() => ({ matches: true }))
        );
    });
    afterEach(() => {
        marketplaceShortcuts.disable();
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        delete settingsMock.mobileMode;
    });

    test.each(['Buy Now', 'Buy Listing'])('keeps %s autofill without focusing or selecting on touch', (title) => {
        const { element, quantity } = modal(title);
        const focus = vi.spyOn(quantity, 'focus');
        const select = vi.spyOn(quantity, 'select');
        const input = vi.fn();
        quantity.addEventListener('input', input);
        marketplaceShortcuts.pendingQuantity = 1472;
        marketplaceShortcuts.autofillQuantity(element);
        marketplaceShortcuts.focusQuantityInput(element);
        vi.advanceTimersByTime(150);
        expect(quantity.value).toBe('1472');
        expect(input).toHaveBeenCalledOnce();
        expect(focus).not.toHaveBeenCalled();
        expect(select).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(document.body);
    });

    test('desktop still focuses/selects an untouched buy quantity', () => {
        matchMedia.mockReturnValue({ matches: false });
        const { element, quantity } = modal();
        marketplaceShortcuts.focusQuantityInput(element);
        vi.advanceTimersByTime(150);
        expect(document.activeElement).toBe(quantity);
        expect(quantity.selectionStart).toBe(0);
        expect(quantity.selectionEnd).toBe(quantity.value.length);
    });

    test.each(['quantity', 'price'])('does not blur or reselect an intentional mobile %s edit', (field) => {
        const fields = modal();
        marketplaceShortcuts.focusQuantityInput(fields.element);
        fields[field].focus();
        fields[field].value = '12345';
        fields[field].setSelectionRange(2, 2);
        vi.advanceTimersByTime(150);
        expect(document.activeElement).toBe(fields[field]);
        expect(fields[field].value).toBe('12345');
        expect(fields[field].selectionStart).toBe(2);
        expect(fields[field].selectionEnd).toBe(2);
    });

    test('desktop still selects the quantity when it already holds focus', () => {
        matchMedia.mockReturnValue({ matches: false });
        const { element, quantity } = modal();
        quantity.focus();
        quantity.setSelectionRange(1, 1);
        marketplaceShortcuts.focusQuantityInput(element);
        vi.advanceTimersByTime(150);
        expect(document.activeElement).toBe(quantity);
        expect(quantity.selectionStart).toBe(0);
        expect(quantity.selectionEnd).toBe(quantity.value.length);
    });

    test('desktop also respects an editor chosen during the delay', () => {
        matchMedia.mockReturnValue({ matches: false });
        const { element, price } = modal();
        marketplaceShortcuts.focusQuantityInput(element);
        price.focus();
        vi.advanceTimersByTime(150);
        expect(document.activeElement).toBe(price);
    });

    test('checks mobile mode at execution time and honors the explicit override', () => {
        matchMedia.mockReturnValue({ matches: false });
        const { element, quantity } = modal();
        marketplaceShortcuts.focusQuantityInput(element);
        settingsMock.mobileMode = 'on';
        vi.advanceTimersByTime(150);
        expect(document.activeElement).not.toBe(quantity);
        settingsMock.mobileMode = 'off';
        matchMedia.mockReturnValue({ matches: true });
        marketplaceShortcuts.focusQuantityInput(element);
        vi.advanceTimersByTime(150);
        expect(document.activeElement).toBe(quantity);
    });

    test.each(['detach', 'disable'])('cancels pending focus after %s', (action) => {
        matchMedia.mockReturnValue({ matches: false });
        const { element, quantity } = modal();
        const focus = vi.spyOn(quantity, 'focus');
        marketplaceShortcuts.focusQuantityInput(element);
        if (action === 'detach') element.remove();
        else marketplaceShortcuts.disable();
        vi.advanceTimersByTime(150);
        expect(focus).not.toHaveBeenCalled();
    });

    test('does not add autofocus to sell modals or unidentifiable buy fields', () => {
        matchMedia.mockReturnValue({ matches: false });
        const { element, quantity } = modal('Sell Now');
        const focus = vi.spyOn(quantity, 'focus');
        marketplaceShortcuts.focusQuantityInput(element);
        vi.advanceTimersByTime(150);
        expect(focus).not.toHaveBeenCalled();
        element.firstElementChild.textContent = 'Buy Now';
        element.querySelector('[class*="quantityInputs"]').className = '';
        element.querySelector('[class*="priceInputs"]').className = '';
        marketplaceShortcuts.focusQuantityInput(element);
        vi.advanceTimersByTime(150);
        expect(focus).not.toHaveBeenCalled();
    });
});

describe('a shortcut intent cannot outlive the action that made it', () => {
    test('when no opener succeeds the stored quantity is cleared and never fills a later manual form', async () => {
        vi.useFakeTimers();
        const instant = vi
            .spyOn(marketplaceShortcuts, 'clickInstantActionButton')
            .mockRejectedValue(new Error('Timeout'));
        const listing = vi.spyOn(marketplaceShortcuts, 'clickListingButton').mockRejectedValue(new Error('Timeout'));
        try {
            document.body.innerHTML = `<div class="Item_amountInputContainer"><input value="500" /></div>`;
            const pending = marketplaceShortcuts.executeAction('sell', '/items/a', 0);
            await vi.advanceTimersByTimeAsync(300);
            await pending;
            expect(marketplaceShortcuts.pendingQuantity).toBeNull();

            const modal = document.createElement('div');
            modal.innerHTML = `
                <div class="MarketplacePanel_header__x">Buy Now</div>
                <div class="MarketplacePanel_quantityInputs__x"><input value="1" /></div>`;
            document.body.appendChild(modal);
            marketplaceShortcuts.autofillQuantity(modal);
            await vi.advanceTimersByTimeAsync(200);
            expect(modal.querySelector('input').value).toBe('1');
        } finally {
            instant.mockRestore();
            listing.mockRestore();
            vi.useRealTimers();
        }
    });

    test('a newer shortcut revokes the older one before it clicks anything', async () => {
        vi.useFakeTimers();
        const instant = vi.spyOn(marketplaceShortcuts, 'clickInstantActionButton').mockResolvedValue();
        try {
            const first = marketplaceShortcuts.executeAction('sell', '/items/a', 0);
            const second = marketplaceShortcuts.executeAction('buy', '/items/b', 0);
            await vi.advanceTimersByTimeAsync(300);
            await Promise.all([first, second]);
            expect(instant).toHaveBeenCalledTimes(1);
            expect(instant.mock.calls[0][0]).toBe('Buy');
        } finally {
            instant.mockRestore();
            vi.useRealTimers();
        }
    });

    test('a quantity left after a successful open is dropped once the window passes', async () => {
        vi.useFakeTimers();
        const instant = vi.spyOn(marketplaceShortcuts, 'clickInstantActionButton').mockResolvedValue();
        try {
            document.body.innerHTML = `<div class="Item_amountInputContainer"><input value="7" /></div>`;
            const pending = marketplaceShortcuts.executeAction('buy', '/items/a', 0);
            await vi.advanceTimersByTimeAsync(300);
            await pending;
            expect(marketplaceShortcuts.pendingQuantity).toBe(7);
            await vi.advanceTimersByTimeAsync(3100);
            expect(marketplaceShortcuts.pendingQuantity).toBeNull();
        } finally {
            instant.mockRestore();
            vi.useRealTimers();
        }
    });
});

describe('a shortcut follows the item and the player it was pressed for', () => {
    const showing = (iconName, level = 0) => {
        document.querySelector('.MarketplacePanel_currentItem__x')?.remove();
        const el = document.createElement('div');
        el.className = 'MarketplacePanel_currentItem__x';
        el.innerHTML =
            `<svg><use href="/s.svg#${iconName}"></use></svg>` +
            (level ? `<div class="Item_enhancementLevel__x">+${level}</div>` : '');
        document.body.appendChild(el);
    };
    const buttons = () =>
        `<div class="MarketplacePanel_actionButtonText__x">Sell</div>`.replace(
            /^(.*)$/,
            '<button class="b">$1</button>'
        );
    const modal = (title) => {
        const el = document.createElement('div');
        el.innerHTML = `
            <div class="MarketplacePanel_header__x">${title}</div>
            <div class="MarketplacePanel_quantityInputs__x"><input value="1" /></div>`;
        document.body.appendChild(el);
        return el;
    };
    const trusted = (type) => {
        const event = new Event(type, { bubbles: true });
        Object.defineProperty(event, 'isTrusted', { value: true });
        return event;
    };

    beforeEach(() => {
        vi.useFakeTimers();
        marketplaceShortcuts.pendingIntent = null;
    });
    afterEach(() => vi.useRealTimers());

    test('native navigation to another item revokes the opener, which presses nothing', async () => {
        showing('a');
        document.body.insertAdjacentHTML(
            'beforeend',
            `<div class="Item_amountInputContainer"><input value="500" /></div>`
        );
        const press = vi.fn();
        document.body.insertAdjacentHTML('beforeend', buttons());
        document.querySelector('.b').addEventListener('click', press);

        const pending = marketplaceShortcuts.executeAction('sell', '/items/a', 0);
        await vi.advanceTimersByTimeAsync(100);
        showing('b'); // the player picks B by hand
        await vi.advanceTimersByTimeAsync(400);
        await pending;

        expect(press).not.toHaveBeenCalled();
        expect(marketplaceShortcuts.pendingQuantity).toBeNull();
    });

    test('a button is held while the page still shows the previous item, then pressed once it arrives', async () => {
        showing('old');
        document.body.insertAdjacentHTML('beforeend', buttons());
        const press = vi.fn();
        document.querySelector('.b').addEventListener('click', press);

        const pending = marketplaceShortcuts.executeAction('sell', '/items/a', 0);
        await vi.advanceTimersByTimeAsync(400);
        expect(press).not.toHaveBeenCalled();
        showing('a');
        await vi.advanceTimersByTimeAsync(200);
        await pending;
        expect(press).toHaveBeenCalledTimes(1);
    });

    test('the same item at another enhancement level is another item', async () => {
        showing('a', 3);
        document.body.insertAdjacentHTML('beforeend', buttons());
        const press = vi.fn();
        document.querySelector('.b').addEventListener('click', press);

        const pending = marketplaceShortcuts.executeAction('sell', '/items/a', 0);
        await vi.advanceTimersByTimeAsync(7000);
        await pending;
        expect(press).not.toHaveBeenCalled();
    });

    test('a modal for the other side never consumes the quantity', () => {
        marketplaceShortcuts.pendingQuantity = 500;
        marketplaceShortcuts.pendingIntent = { itemHrid: '/items/a', enhancementLevel: 0, sell: true, seq: 1 };
        const buy = modal('Buy Now');
        marketplaceShortcuts.autofillQuantity(buy);
        vi.advanceTimersByTime(200);
        expect(buy.querySelector('input').value).toBe('1');
        expect(marketplaceShortcuts.pendingQuantity).toBe(500);

        const sell = modal('Sell Now');
        marketplaceShortcuts.autofillQuantity(sell);
        vi.advanceTimersByTime(200);
        expect(sell.querySelector('input').value).toBe('500');
    });

    test('a modal while the page shows another item drops the quantity', () => {
        showing('b');
        marketplaceShortcuts.pendingQuantity = 500;
        marketplaceShortcuts.pendingIntent = { itemHrid: '/items/a', enhancementLevel: 0, sell: true, seq: 1 };
        const sell = modal('Sell Now');
        marketplaceShortcuts.autofillQuantity(sell);
        vi.advanceTimersByTime(200);
        expect(sell.querySelector('input').value).toBe('1');
        expect(marketplaceShortcuts.pendingQuantity).toBeNull();
    });

    test('a quantity the player types before the fill lands is kept', () => {
        marketplaceShortcuts.pendingQuantity = 500;
        const sell = modal('Sell Now');
        marketplaceShortcuts.autofillQuantity(sell);
        const input = sell.querySelector('input');
        input.value = '7';
        input.dispatchEvent(trusted('input'));
        vi.advanceTimersByTime(200);
        expect(input.value).toBe('7');
    });

    test('script-made input events do not stop the fill, and a closed modal is left alone', () => {
        marketplaceShortcuts.pendingQuantity = 500;
        const sell = modal('Sell Now');
        marketplaceShortcuts.autofillQuantity(sell);
        sell.querySelector('input').dispatchEvent(new Event('input', { bubbles: true }));
        vi.advanceTimersByTime(200);
        expect(sell.querySelector('input').value).toBe('500');

        marketplaceShortcuts.pendingQuantity = 9;
        const closing = modal('Sell Now');
        marketplaceShortcuts.autofillQuantity(closing);
        closing.remove();
        vi.advanceTimersByTime(200);
        expect(closing.querySelector('input').value).toBe('1');
    });
});

describe('the owned count follows the enhancement level the dialog asks for', () => {
    afterEach(() => {
        inventory.length = 0;
        delete settingsMock.market_showOwnedInBuyModal;
        vi.useRealTimers();
    });

    test('typing or pressing a level button recounts that level', () => {
        vi.useFakeTimers();
        const stack = (enhancementLevel, count) => ({
            itemHrid: '/items/cheese_sword',
            itemLocationHrid: '/item_locations/inventory',
            enhancementLevel,
            count,
        });
        settingsMock.market_showOwnedInBuyModal = true;
        inventory.push(stack(0, 4), stack(5, 1), stack(5, 2));
        document.body.innerHTML = `
            <div class="Modal_modalContainer__x">
                <div class="MarketplacePanel_header__x">Buy Listing</div>
                <svg><use href="#cheese_sword"></use></svg>
                <div>Enhancement Level<input id="level" value="0" /><button id="up">+</button></div>
                <div><div><div class="MarketplacePanel_quantityInputs__x"><input value="1" /></div></div></div>
            </div>`;
        const modal = document.body.firstElementChild;
        marketplaceShortcuts.injectOwnedCount(modal);
        vi.advanceTimersByTime(100);
        const owned = () => modal.querySelector('.mwi-owned-count span').textContent;
        expect(owned()).toBe('4');

        const level = modal.querySelector('#level');
        // The game's own button rewrites the field without an input event
        modal.querySelector('#up').addEventListener('click', () => (level.value = '5'));
        modal.querySelector('#up').click();
        vi.advanceTimersByTime(0);
        expect(owned()).toBe('3');

        level.value = '7';
        level.dispatchEvent(new Event('input', { bubbles: true }));
        expect(owned()).toBe('0');
        expect(modal.querySelectorAll('.mwi-owned-count')).toHaveLength(1);
    });
});
