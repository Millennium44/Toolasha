/** @vitest-environment happy-dom */
import { describe, test, expect } from 'vitest';
import { resolveHours, readHoursBox, readWholeNumberBox } from './sim-hours-input.js';

const box = (value) => {
    const el = document.createElement('input');
    el.type = 'text';
    el.value = value;
    return el;
};

describe('resolveHours', () => {
    const limits = { fallback: 100, max: 10000 };

    test('a blank box runs the default and a zero runs the minimum, not the default', () => {
        expect(resolveHours('', limits)).toBe(100);
        expect(resolveHours('   ', limits)).toBe(100);
        expect(resolveHours('abc', limits)).toBe(100);
        expect(resolveHours('0', limits)).toBe(1);
        expect(resolveHours('-5', limits)).toBe(1);
    });

    test('scientific notation reads as the number it spells, held to the maximum', () => {
        expect(resolveHours('1e3', limits)).toBe(1000);
        expect(resolveHours('1e9', limits)).toBe(10000);
    });

    test('a fraction is cut to whole hours, never below one', () => {
        expect(resolveHours('2.9', limits)).toBe(2);
        expect(resolveHours('0.5', limits)).toBe(1);
    });

    test('a fallback outside the limits is held to them too', () => {
        expect(resolveHours('', { fallback: 50000, max: 10000 })).toBe(10000);
    });
});

describe('readHoursBox', () => {
    test('rewrites the box to the hours that will run', () => {
        const el = box('1e3');
        expect(readHoursBox(el, { fallback: 100, max: 10000 })).toBe(1000);
        expect(el.value).toBe('1000');

        el.value = '';
        expect(readHoursBox(el, { fallback: 24 })).toBe(24);
        expect(el.value).toBe('24');

        el.value = '0';
        expect(readHoursBox(el, { fallback: 24 })).toBe(1);
        expect(el.value).toBe('1');
    });

    test('a missing box still answers', () => {
        expect(readHoursBox(null, { fallback: 24 })).toBe(24);
    });

    test('a level box is held to 1-1300', () => {
        const el = box('5000');
        expect(readWholeNumberBox(el, { fallback: 100, min: 1, max: 1300 })).toBe(1300);
        expect(el.value).toBe('1300');
        el.value = '0';
        expect(readWholeNumberBox(el, { fallback: 100, min: 1, max: 1300 })).toBe(1);
    });
});
