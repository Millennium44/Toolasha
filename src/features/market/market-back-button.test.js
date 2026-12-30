/** @vitest-environment happy-dom */
import { afterEach, describe, expect, it, vi } from 'vitest';

const live = vi.hoisted(() => ({ handlers: {}, navigate: null }));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, fn) => (live.handlers[event] = fn),
        off: (event) => delete live.handlers[event],
        getInitClientData: () => null,
        getItemDetails: () => ({ name: 'Dragon Belt' }),
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: (...args) => live.navigate(...args),
    canOpenInMarketplace: () => true,
}));

const { default: feature, createPageHistory, BACK_BUTTON_ID, HISTORY_LIMIT } = await import('./market-back-button.js');

/** 'a', 'a5' (item a at +5), '-' (no item showing), '<' (press Back, the page follows) */
function run(steps) {
    const history = createPageHistory();
    const page = (step) => ({ hrid: step[0], level: Number(step.slice(1) || 0) });
    for (const step of steps.split(' ')) {
        if (step === '-') history.see(null);
        else if (step === '!') history.clear();
        else if (step === '<') {
            let opened = null;
            history.back((target) => !!(opened = target));
            history.see(opened);
        } else history.see(page(step));
    }
    const target = history.target();
    return target ? `${target.hrid}${target.level || ''}` : null;
}

const many = Array.from({ length: HISTORY_LIMIT + 5 }, (_, i) => `x${i}`).join(' ');

describe('page history', () => {
    it.each([
        ['one page', 'a', null],
        ['two levels of one item are two pages', 'a a5', 'a'],
        ['a repeat visit is one step', 'a b b', 'a'],
        ['grid and back to the same page is one step', 'a b - b', 'a'],
        ['grid showing: the page open last', 'a b -', 'b'],
        ['back does not ping-pong', 'a b c <', 'a'],
        ['twice back', 'a b c < <', null],
        ['back from the grid opens the last page and keeps it', 'a b - <', 'a'],
        ['something new after going back', 'a b c < d', 'b'],
        ['cap', `${many} ${'< '.repeat(HISTORY_LIMIT - 2).trim()}`, 'x5'],
        ['cleared', 'a b !', null],
    ])('%s', (_name, steps, expected) => {
        expect(run(steps)).toBe(expected);
    });
});

/** The game's marketplace, with `show` standing in for handleGoToMarketplace */
function mountMarket() {
    document.body.innerHTML = `
        <div class="MarketplacePanel_marketplacePanel__x">
            <h1 class="MarketplacePanel_title__x"><div>Marketplace</div><div class="MarketplacePanel_guideTooltipContainer__x"><svg></svg></div></h1>
            <div class="MarketplacePanel_currentItem__x">
                <svg><use href="/sprite.svg#belt"></use></svg><div class="Item_enhancementLevel__x"></div>
            </div>
        </div>`;
    return (hrid, level = 0) => {
        const panel = [...document.querySelectorAll('[class*="MarketplacePanel_marketplacePanel"]')].pop();
        panel.querySelector('use').setAttribute('href', `/sprite.svg#${hrid.split('/').pop()}`);
        panel.querySelector('[class*="Item_enhancementLevel"]').textContent = level ? `+${level}` : '';
    };
}
const settle = () => new Promise((resolve) => queueMicrotask(resolve));
const button = () => document.getElementById(BACK_BUTTON_ID);

describe('the button', () => {
    afterEach(() => {
        feature.disable();
        document.body.innerHTML = '';
    });

    it('appears with somewhere to go, opens it once, waits for dialogs and leaves with disable', async () => {
        const show = mountMarket();
        show('/items/belt', 5);
        // A retained copy behind a hidden game tab, earlier in the document, feeds nothing
        const stale = document.createElement('div');
        stale.className = 'TabPanel_tabPanel__x TabPanel_hidden__x';
        stale.appendChild(document.querySelector('[class*="MarketplacePanel_marketplacePanel"]').cloneNode(true));
        stale.querySelector('use').setAttribute('href', '/sprite.svg#junk');
        document.body.prepend(stale);
        live.navigate = vi.fn((hrid, level) => {
            show(hrid, level);
            return true;
        });
        feature.initialize();
        expect(button()).toBeNull();

        show('/items/cloth');
        await settle();
        expect(button().title).toBe('Back to Dragon Belt +5');
        // On the name's own line: beside that full-width div it takes a line and pushes the name down
        expect(button().parentElement.parentElement.textContent).toMatch(/Marketplace$/);
        expect(button().parentElement.parentElement.tagName).toBe('DIV');

        const modal = document.body.appendChild(document.createElement('div'));
        modal.className = 'Modal_modalContainer__x';
        button().click();
        expect(live.navigate).not.toHaveBeenCalled();
        modal.remove();

        button().click();
        await settle();
        expect(live.navigate.mock.calls).toEqual([['/items/belt', 5]]);
        expect(button()).toBeNull();

        show('/items/cloth');
        await settle();
        expect(button()).not.toBeNull();
        feature.disable();
        expect(button()).toBeNull();
    });
});
