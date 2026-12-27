/** @vitest-environment happy-dom */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { followAnchorOnScroll } from './follow-anchor.js';

const box = (top, left = 50) => ({ top, bottom: top + 20, left, right: left + 60 });

let scroller;
let other;
let anchor;
let popup;
let stop;

const scroll = (target) => target.dispatchEvent(new Event('scroll'));
const moveTo = (top, left) => (anchor.getBoundingClientRect = () => box(top, left));

beforeEach(() => {
    scroller = document.createElement('div');
    scroller.getBoundingClientRect = () => ({ top: 100, bottom: 300, left: 0, right: 400 });
    other = document.createElement('div');
    anchor = document.createElement('button');
    moveTo(200);
    scroller.appendChild(anchor);
    popup = document.createElement('div');
    popup.innerHTML = '<div></div>';
    popup.style.left = '50px';
    popup.style.top = '225px';
    document.body.append(scroller, other, popup);
    stop = followAnchorOnScroll(popup, anchor);
});

afterEach(() => {
    stop();
    document.body.replaceChildren();
});

describe('followAnchorOnScroll', () => {
    test('moves the popup by as much as the anchor moved, step by step', () => {
        moveTo(170, 40);
        scroll(scroller);
        expect([popup.style.left, popup.style.top]).toEqual(['40px', '195px']);
        moveTo(150, 40);
        scroll(scroller);
        expect(popup.style.top).toBe('175px');
    });

    test('a scroll of the document moves it too', () => {
        moveTo(190);
        scroll(document);
        expect(popup.style.top).toBe('215px');
    });

    test('hides it while the anchor is out of its scroller, and shows it again', () => {
        moveTo(60);
        scroll(scroller);
        expect(popup.style.visibility).toBe('hidden');
        // The page scrolling, with the anchor still inside the window, does not bring it back
        scroll(document);
        expect(popup.style.visibility).toBe('hidden');
        moveTo(120);
        scroll(scroller);
        expect(popup.style.visibility).toBe('');
        expect(popup.style.top).toBe('145px');
    });

    test('ignores a scroller that does not hold the anchor', () => {
        moveTo(120);
        scroll(other);
        expect(popup.style.top).toBe('225px');
    });

    test('a scroll inside the popup does nothing', () => {
        anchor.remove();
        scroll(popup.firstChild);
        scroll(popup);
        expect(popup.style.visibility).toBe('');
        expect(popup.style.top).toBe('225px');
    });

    test('hides it once the anchor has left the page', () => {
        anchor.remove();
        scroll(other);
        expect(popup.style.visibility).toBe('hidden');
    });

    test('follows a replacement a finder hands back', () => {
        stop();
        let current = anchor;
        stop = followAnchorOnScroll(popup, () => current);
        const next = document.createElement('button');
        next.getBoundingClientRect = () => box(180);
        anchor.replaceWith(next);
        current = next;
        scroll(scroller);
        expect(popup.style.top).toBe('205px');
    });

    test('stops listening, and leaves a reused popup visible', () => {
        moveTo(60);
        scroll(scroller);
        stop();
        expect(popup.style.visibility).toBe('');
        const at = popup.style.top;
        moveTo(130);
        scroll(scroller);
        expect(popup.style.top).toBe(at);
    });
});
