/** @vitest-environment happy-dom */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const {
    default: warningHoverTips,
    warningTitleFor,
    explainWarningAt,
    MISSING_PRICE_TITLE,
    ESTIMATED_PRICE_TITLE,
} = await import('./warning-hover-tips.js');

function hover(el) {
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
}

describe('warningTitleFor', () => {
    test.each([
        ['-- ⚠', MISSING_PRICE_TITLE],
        ['Profit/hr: -- ⚠', MISSING_PRICE_TITLE],
        ['123K ⚠', ESTIMATED_PRICE_TITLE],
        ['123K/hr ⚠', ESTIMATED_PRICE_TITLE],
        ['Net: 4.5M⚠', ESTIMATED_PRICE_TITLE],
        ['123K ⚠ (456K/day ⚠)', ESTIMATED_PRICE_TITLE],
    ])('%s -> %s', (text, expected) => {
        expect(warningTitleFor(text)).toBe(expected);
    });

    test.each([
        ['no warning here'],
        ['⚠ Partial - could not value 2 item(s)'],
        ['⚠ Disconnected from game tab'],
        ['  ⚠ Tax: Off'],
        ['Equipped ⚠ (saved Gathering unavailable)'],
        ['Equipped ⚠ saved loadout unavailable'],
    ])('%s needs no extra explanation', (text) => {
        expect(warningTitleFor(text)).toBeNull();
    });
});

describe('warning hover tips', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        warningHoverTips.initialize();
    });

    afterEach(() => {
        warningHoverTips.disable();
    });

    test('explains a missing price on hover', () => {
        document.body.innerHTML = '<div id="a">Revenue: -- ⚠</div>';
        const el = document.getElementById('a');

        hover(el);

        expect(el.title).toBe(MISSING_PRICE_TITLE);
    });

    test('explains an estimated or substituted price on hover', () => {
        document.body.innerHTML = '<div id="a">Revenue: 123K/hr ⚠</div>';
        const el = document.getElementById('a');

        hover(el);

        expect(el.title).toBe(ESTIMATED_PRICE_TITLE);
    });

    test('puts the title on the element that holds the ⚠ when a child is hovered', () => {
        document.body.innerHTML = '<div id="line">Revenue: 123K ⚠<span id="child">detail</span></div>';

        hover(document.getElementById('child'));

        expect(document.getElementById('line').title).toBe(ESTIMATED_PRICE_TITLE);
        expect(document.getElementById('child').title).toBe('');
    });

    test('leaves an element that already has a title alone, and one whose child has its own title', () => {
        document.body.innerHTML = `
            <div id="mine" title="custom">Price 1 ⚠</div>
            <div id="line">Price 2 ⚠<span id="icon" title="icon title">i</span></div>`;

        hover(document.getElementById('mine'));
        hover(document.getElementById('icon'));

        expect(document.getElementById('mine').title).toBe('custom');
        expect(document.getElementById('line').title).toBe('');
    });

    test('does not touch a ⚠ that opens a message or is followed by its own explanation', () => {
        document.body.innerHTML = `
            <div id="a">⚠ Disconnected from game tab</div>
            <div id="b">Equipped ⚠ (saved loadout unavailable)</div>`;

        hover(document.getElementById('a'));
        hover(document.getElementById('b'));

        expect(document.getElementById('a').title).toBe('');
        expect(document.getElementById('b').title).toBe('');
    });

    test('leaves chat, inputs and unrelated elements alone', () => {
        document.body.innerHTML = `
            <div class="Chat_message__x" id="chat">hello 5 ⚠</div>
            <textarea id="box">draft 5 ⚠</textarea>
            <div id="plain">nothing to see</div>`;

        hover(document.getElementById('chat'));
        hover(document.getElementById('box'));
        hover(document.getElementById('plain'));

        expect(document.getElementById('chat').title).toBe('');
        expect(document.getElementById('box').title).toBe('');
        expect(document.getElementById('plain').title).toBe('');
    });

    test('a ⚠ nested more than three levels above the pointer is not reached', () => {
        document.body.innerHTML =
            '<div id="top">Price 1 ⚠<div><div><div><div><span id="deep">x</span></div></div></div></div></div>';

        hover(document.getElementById('deep'));

        expect(document.getElementById('top').title).toBe('');
    });

    test('removes a title it set once the ⚠ is gone, and does not strip anyone elses', () => {
        document.body.innerHTML = '<div id="a">Price 1 ⚠</div><div id="b" title="mine">fine</div>';
        const a = document.getElementById('a');
        hover(a);
        expect(a.title).toBe(ESTIMATED_PRICE_TITLE);

        a.textContent = 'Price 1';
        hover(a);

        expect(a.hasAttribute('title')).toBe(false);
        expect(a.hasAttribute('data-mwi-warning-title')).toBe(false);
        hover(document.getElementById('b'));
        expect(document.getElementById('b').title).toBe('mine');
    });

    test('updates the explanation when the kind of warning changes', () => {
        document.body.innerHTML = '<div id="a">Price 1 ⚠</div>';
        const a = document.getElementById('a');
        hover(a);

        a.textContent = '-- ⚠';
        hover(a);

        expect(a.title).toBe(MISSING_PRICE_TITLE);
    });

    test('explainWarningAt can be called directly', () => {
        document.body.innerHTML = '<div id="a">-- ⚠</div>';

        explainWarningAt(document.getElementById('a'));

        expect(document.getElementById('a').title).toBe(MISSING_PRICE_TITLE);
    });

    test('disable stops listening and removes the titles it set', () => {
        document.body.innerHTML = '<div id="a">Price 1 ⚠</div><div id="b">Price 2 ⚠</div>';
        hover(document.getElementById('a'));
        expect(document.getElementById('a').title).not.toBe('');

        warningHoverTips.disable();
        hover(document.getElementById('b'));

        expect(document.getElementById('a').hasAttribute('title')).toBe(false);
        expect(document.getElementById('b').title).toBe('');
    });

    test('initialize is idempotent', () => {
        warningHoverTips.initialize();
        warningHoverTips.initialize();
        document.body.innerHTML = '<div id="a">-- ⚠</div>';

        hover(document.getElementById('a'));

        expect(document.getElementById('a').title).toBe(MISSING_PRICE_TITLE);
    });
});

describe('marks the fork explains itself', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        warningHoverTips.initialize();
    });

    afterEach(() => {
        warningHoverTips.disable();
    });

    test('the sell-tax marker keeps its own title', () => {
        document.body.innerHTML =
            '<div><span id="m" class="mwi-sell-tax-marker" title="Sell tax excluded">⚠</span></div><span id="t" title="Sell tax excluded">Profit/hr: 5K ⚠</span>';

        hover(document.getElementById('m'));
        hover(document.getElementById('t'));

        expect(document.getElementById('m').title).toBe('Sell tax excluded');
        expect(document.getElementById('t').title).toBe('Sell tax excluded');
    });

    test('a bare ⚠ glyph in its own element is left alone', () => {
        document.body.innerHTML = '<span id="g">⚠</span>';

        hover(document.getElementById('g'));

        expect(document.getElementById('g').hasAttribute('title')).toBe(false);
    });

    test('a nested ⚠ inside a collapsible header is explained on the header text', () => {
        document.body.innerHTML = '<div id="h"><span id="s">Drink Costs: -- ⚠/hr (2 drinks)</span></div>';

        hover(document.getElementById('s'));

        expect(document.getElementById('s').title).toBe(MISSING_PRICE_TITLE);
    });
});
