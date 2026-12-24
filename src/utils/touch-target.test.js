/** @vitest-environment happy-dom */
import { describe, test, expect, vi, afterEach } from 'vitest';
import { applyTouchTarget } from './touch-target.js';

const pointer = (coarse) =>
    vi.stubGlobal('matchMedia', (query) => ({ matches: coarse && query === '(pointer: coarse)' }));

afterEach(() => vi.unstubAllGlobals());

describe('applyTouchTarget', () => {
    test('gives every element a 28px box a crowded row cannot shrink, and skips missing ones', () => {
        pointer(true);
        const a = document.createElement('button');
        const b = document.createElement('button');
        applyTouchTarget(a, null, undefined, b);
        for (const el of [a, b]) {
            expect([el.style.minWidth, el.style.minHeight, el.style.flexShrink]).toEqual(['28px', '28px', '0']);
        }
    });

    test('leaves a cursor-driven screen exactly as it was', () => {
        pointer(false);
        const a = document.createElement('button');
        applyTouchTarget(a);
        expect(a.getAttribute('style')).toBeNull();
    });
});
