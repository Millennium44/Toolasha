/** @vitest-environment happy-dom
 *
 * Chat calculator: the parser, and Tab in the chat input driven through real
 * key events.
 */

import { describe, test, expect, afterEach, beforeEach } from 'vitest';
import calculatorFeature, { evaluateExpression, calculate, formatResult } from './chat-calculator.js';
import { _resetGameNumberSeparators } from '../../utils/number-parser.js';

const value = (text) => evaluateExpression(text)?.value ?? null;

describe('evaluateExpression', () => {
    test('arithmetic and precedence', () => {
        expect(value('2+3*4')).toBe(14);
        expect(value('(2+3)*4')).toBe(20);
        expect(value('10-4-3')).toBe(3);
        expect(value('100/5/2')).toBe(10);
        expect(value('7%4')).toBe(3);
        expect(value('2^3^2')).toBe(512);
        expect(value('-2^2')).toBe(-4);
        expect(value('2^-1')).toBe(0.5);
    });

    test('suffixes and separators', () => {
        expect(value('3k*4')).toBe(12000);
        expect(value('1.5m+500k')).toBe(2000000);
        expect(value('2B/4')).toBe(500000000);
        expect(value('1,500+1')).toBe(1501);
        expect(value('1,000,000*2')).toBe(2000000);
    });

    test('three-place decimals stay decimals, and the calculator reads its own output back', () => {
        expect(value('0.125*8')).toBe(1);
        expect(value('2.125*8')).toBe(17);
        expect(value('1/1000')).toBe(0.001);
        expect(value(formatResult(1 / 1000) + '+1')).toBe(1.001);
        expect(value('1,234.5*2')).toBe(2469);
        expect(value('1,500.25+0.75')).toBe(1501);
        expect(value('1,50+1')).toBe(2.5);
        expect(value('1,5000+1')).toBe(2.5);
        expect(value('1.2.3+1')).toBe(null);
    });

    test('results are written in the game locale, so they read back the same in the next sum', () => {
        localStorage.setItem('i18nextLng', 'de');
        _resetGameNumberSeparators();
        try {
            expect(formatResult(1234)).toBe('1.234');
            expect(value(formatResult(1234) + '+1')).toBe(1235);
            expect(value(formatResult(1234.5) + '+0,5')).toBe(1235);
        } finally {
            localStorage.removeItem('i18nextLng');
            _resetGameNumberSeparators();
        }
    });

    test('negative numbers and whitespace', () => {
        expect(value('-5+3')).toBe(-2);
        expect(value('5*-3')).toBe(-15);
        expect(value('--5+1')).toBe(6);
        expect(value('(-2)*(-3)')).toBe(6);
        expect(value(' 2 + 3 ')).toBe(5);
    });

    test('invalid input is null', () => {
        for (const bad of [
            '',
            '   ',
            'abc',
            '2+',
            '+',
            '*3',
            '(2+3',
            '2+3)',
            '2++*3',
            '1.2.3+1',
            '3x+1',
            '5kk+1',
            '2 3',
            '2+foo',
        ]) {
            expect(evaluateExpression(bad), bad).toBeNull();
        }
    });

    test('divide and modulo by zero, and overflow, are null', () => {
        expect(evaluateExpression('1/0')).toBeNull();
        expect(evaluateExpression('5%0')).toBeNull();
        expect(evaluateExpression('1/(2-2)')).toBeNull();
        expect(evaluateExpression('10^400')).toBeNull();
    });

    test('deep nesting is refused rather than overflowing the stack', () => {
        expect(evaluateExpression(`${'('.repeat(500)}1${')'.repeat(500)}+1`)).toBeNull();
        expect(evaluateExpression(`${'-'.repeat(500)}1+1`)).toBeNull();
    });

    test('counts binary operators only', () => {
        expect(evaluateExpression('-5').operators).toBe(0);
        expect(evaluateExpression('(5)').operators).toBe(0);
        expect(evaluateExpression('-5+3').operators).toBe(1);
    });
});

describe('calculate', () => {
    test('replaces or appends', () => {
        expect(calculate('3k*4')).toBe('12,000');
        expect(calculate('3k*4=')).toBe('3k*4=12,000');
        expect(calculate('2+3 =')).toBe('2+3=5');
    });

    test('no operator, invalid or zero division is not a calculation', () => {
        expect(calculate('5k')).toBeNull();
        expect(calculate('-5')).toBeNull();
        expect(calculate('(5)')).toBeNull();
        expect(calculate('hello')).toBeNull();
        expect(calculate('1/0')).toBeNull();
        expect(calculate('1/0=')).toBeNull();
        expect(calculate('=')).toBeNull();
    });

    test('formats decimals sensibly', () => {
        expect(formatResult(0.1 + 0.2)).toBe('0.3');
        expect(formatResult(1 / 3)).toBe('0.333');
        expect(formatResult(-1500.5)).toBe('-1,500.5');
        expect(formatResult(0.00001)).toBe('0.00001');
    });

    test('a zero never carries a minus sign', () => {
        expect(calculate('0*-5')).toBe('0');
        expect(calculate('-5*0=')).toBe('-5*0=0');
        expect(calculate('0/-3')).toBe('0');
        expect(formatResult(-0.00001)).toBe('-0.00001');
    });

    test('a result past twelve digits keeps every digit', () => {
        expect(calculate('1234567890123-1')).toBe('1,234,567,890,122');
        expect(calculate('9007199254740990+1')).toBe('9,007,199,254,740,991');
        expect(calculate('1234567890.125+1')).toBe('1,234,567,891.125');
        expect(calculate('4.35*100')).toBe('435');
        expect(calculate('1/3*3')).toBe('1');
    });
});

describe('Tab in the chat input', () => {
    let input;

    const press = (key = 'Tab', target = input, init = {}) => {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
        target.dispatchEvent(event);
        return event;
    };
    const type = (text, selStart = text.length, selEnd = selStart) => {
        input.value = text;
        input.setSelectionRange(selStart, selEnd);
    };

    beforeEach(() => {
        input = document.createElement('input');
        input.className = 'Chat_chatInput__16dhX';
        document.body.appendChild(input);
        input.focus();
        calculatorFeature.initialize();
    });

    afterEach(() => {
        calculatorFeature.cleanup();
        document.body.innerHTML = '';
    });

    test('evaluates the word before the cursor', () => {
        type('hello 3k*4');
        const event = press();
        expect(event.defaultPrevented).toBe(true);
        expect(input.value).toBe('hello 12,000');
        expect(input.selectionStart).toBe(input.value.length);
    });

    test('only the word before the cursor, keeping the text after it', () => {
        type('a 2+3 b', 5);
        press();
        expect(input.value).toBe('a 5 b');
        expect(input.selectionStart).toBe(3);
    });

    test('a trailing = keeps the expression', () => {
        type('2+3=');
        press();
        expect(input.value).toBe('2+3=5');
    });

    test('evaluates the selection, spaces and all', () => {
        type('x 2 + 3 y', 2, 7);
        press();
        expect(input.value).toBe('x 5 y');
        expect(input.selectionStart).toBe(3);
    });

    test('selection with a trailing =', () => {
        type('x 2 * 3 = y', 2, 9);
        press();
        expect(input.value).toBe('x 2 * 3=6 y');
    });

    test('plain text is not intercepted', () => {
        type('hello world');
        const event = press();
        expect(event.defaultPrevented).toBe(false);
        expect(input.value).toBe('hello world');
    });

    test('a lone number, an unfinished sum and a zero division are not intercepted', () => {
        for (const text of ['5k', '2+', '1/0', '']) {
            type(text);
            expect(press().defaultPrevented, text).toBe(false);
            expect(input.value).toBe(text);
        }
    });

    test('cursor right after a space is not intercepted', () => {
        type('2+3 ');
        expect(press().defaultPrevented).toBe(false);
    });

    test('other keys, modifiers and other inputs are not intercepted', () => {
        type('2+3');
        expect(press('Enter').defaultPrevented).toBe(false);
        expect(press('Tab', input, { shiftKey: true }).defaultPrevented).toBe(false);
        const other = document.createElement('input');
        other.className = 'Something_else';
        document.body.appendChild(other);
        other.value = '2+3';
        other.setSelectionRange(3, 3);
        expect(press('Tab', other).defaultPrevented).toBe(false);
        expect(other.value).toBe('2+3');
    });

    test('a result that would not fit the input is left alone', () => {
        input.maxLength = 5;
        type('2+3');
        expect(press().defaultPrevented).toBe(true);
        type('9,000*9,000');
        input.maxLength = 8;
        expect(press().defaultPrevented).toBe(false);
    });

    test('dispatches an input event so the game sees the change', () => {
        const seen = [];
        input.addEventListener('input', () => seen.push(input.value));
        type('2+3');
        press();
        expect(seen).toEqual(['5']);
    });

    test('with the mention popup open Tab is still evaluated and the popup is untouched', async () => {
        const popup = document.createElement('div');
        popup.id = 'mwi-mention-popup';
        document.body.appendChild(popup);
        type('2+3');
        press();
        expect(input.value).toBe('5');
        expect(document.getElementById('mwi-mention-popup')).toBe(popup);
    });

    test('disable removes the listener and enable is idempotent', () => {
        calculatorFeature.initialize();
        calculatorFeature.cleanup();
        type('2+3');
        expect(press().defaultPrevented).toBe(false);
        expect(input.value).toBe('2+3');
        calculatorFeature.initialize();
        calculatorFeature.initialize();
        expect(press().defaultPrevented).toBe(true);
        expect(input.value).toBe('5');
    });
});
