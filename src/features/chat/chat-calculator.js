/**
 * Chat Calculator
 * Press Tab in the chat input and the arithmetic word before the cursor (or the
 * selected text) is replaced by its result: "3k*4" becomes "12,000". A trailing
 * "=" keeps the expression and appends the result: "3k*4=" becomes "3k*4=12,000".
 *
 * Tab is only taken when the text is a whole valid expression with at least one
 * binary operator. Plain words, a lone number, a half-typed sum, a division by
 * zero all leave Tab to the game and the browser. The calculator never sends a
 * message; it only rewrites the input's text.
 *
 * The idea comes from Ranged Way Idle's chat calculator (AlphB, CC-BY-NC-SA-4.0);
 * this is an independent implementation with its own parser (no eval, no Function).
 */

import { formatWithSeparator } from '../../utils/formatters.js';
import { gameNumberSeparators } from '../../utils/number-parser.js';
import { setReactInputValue } from '../../utils/react-input.js';

const CHAT_INPUT_SELECTOR = '[class*="Chat_chatInput__"]';
const MAX_DEPTH = 50;
const MAX_LENGTH = 200;

/** A number with grouping/decimal separators and at most one magnitude suffix, e.g. 1,500 / 1.5k / 2M. */
const NUMBER_TOKEN = /\d[\d.,]*(?:[kmbtq](?![a-z0-9]))?/iy;

const SUFFIX_MULTIPLIERS = { k: 1e3, m: 1e6, b: 1e9, t: 1e12, q: 1e15 };

/**
 * Read one operand: digits with at most one kind of grouping and one decimal
 * point, then an optional magnitude suffix.
 *
 * A calculator operand is not an item count: "0.125" and the calculator's own
 * "0.001" are decimals, which the item-count parser would read as thousands
 * grouping. So a lone separator is the decimal point unless it is the game's
 * own grouping character between a non-zero lead and exactly three digits
 * ("1,500" in English, "1.500" in German). Two different separators are
 * grouping then decimal ("1,234.5", "1.234,5"); one separator used more than
 * once is grouping ("1,000,000").
 *
 * @param {string} token - A match of {@link NUMBER_TOKEN}
 * @returns {number} The value, or NaN when it is not a well-formed number
 */
export function parseOperand(token) {
    const suffixMatch = /[kmbtq]$/i.exec(token);
    const multiplier = suffixMatch ? SUFFIX_MULTIPLIERS[suffixMatch[0].toLowerCase()] : 1;
    const body = suffixMatch ? token.slice(0, -1) : token;
    const separators = [...new Set(body.replace(/\d/g, ''))];
    const isGrouped = (parts) => /^[1-9]\d{0,2}$/.test(parts[0]) && parts.slice(1).every((p) => /^\d{3}$/.test(p));
    let plain;
    if (separators.length === 0) {
        plain = body;
    } else if (separators.length === 1) {
        const sep = separators[0];
        const parts = body.split(sep);
        if (parts.length > 2) {
            if (!isGrouped(parts)) return NaN;
            plain = parts.join('');
        } else if (sep === gameNumberSeparators().group && isGrouped(parts)) {
            plain = parts.join('');
        } else {
            if (!parts[0] || !parts[1]) return NaN;
            plain = `${parts[0]}.${parts[1]}`;
        }
    } else if (separators.length === 2) {
        const decimalSep = body.match(/[.,]/g).pop();
        const groupSep = separators.find((s) => s !== decimalSep);
        const [whole, fraction, ...rest] = body.split(decimalSep);
        if (rest.length || !fraction) return NaN;
        const groups = whole.split(groupSep);
        if (!isGrouped(groups)) return NaN;
        plain = `${groups.join('')}.${fraction}`;
    } else {
        return NaN;
    }
    const n = Number(plain) * multiplier;
    return Number.isFinite(n) ? n : NaN;
}

/**
 * Evaluate a plain arithmetic expression.
 *
 * Numbers take the game's separators and k/m/b/t/q suffixes; operators are
 * + - * / % ^ and parentheses, with unary minus and plus. % is modulo and ^ is
 * a right-associative power.
 *
 * @param {string} text - The expression
 * @returns {{value: number, operators: number}|null} The result and how many
 *   binary operators it used, or null for anything invalid, non-finite or a
 *   division or modulo by zero
 */
export function evaluateExpression(text) {
    const source = String(text ?? '');
    if (!source.trim() || source.length > MAX_LENGTH) return null;

    let pos = 0;
    let operators = 0;
    let depth = 0;

    const skipSpace = () => {
        while (pos < source.length && /\s/.test(source[pos])) pos++;
    };
    const peek = () => {
        skipSpace();
        return source[pos];
    };

    // Each parse function returns a number, or NaN once anything is wrong.
    const parseAtom = () => {
        const ch = peek();
        if (ch === '(') {
            pos++;
            if (++depth > MAX_DEPTH) return NaN;
            const inner = parseExpression();
            depth--;
            if (peek() !== ')') return NaN;
            pos++;
            return inner;
        }
        NUMBER_TOKEN.lastIndex = pos;
        const match = NUMBER_TOKEN.exec(source);
        if (!match) return NaN;
        pos += match[0].length;
        return parseOperand(match[0]);
    };

    const parseUnary = () => {
        const ch = peek();
        if (ch === '-' || ch === '+') {
            pos++;
            if (++depth > MAX_DEPTH) return NaN;
            const operand = parseUnary();
            depth--;
            return ch === '-' ? -operand : operand;
        }
        return parsePower();
    };

    const parsePower = () => {
        const base = parseAtom();
        if (peek() === '^') {
            pos++;
            operators++;
            if (++depth > MAX_DEPTH) return NaN;
            const exponent = parseUnary();
            depth--;
            return base ** exponent;
        }
        return base;
    };

    const parseTerm = () => {
        let left = parseUnary();
        for (let ch = peek(); ch === '*' || ch === '/' || ch === '%'; ch = peek()) {
            pos++;
            operators++;
            const right = parseUnary();
            if (ch === '*') left *= right;
            else if (right === 0) return NaN;
            else left = ch === '/' ? left / right : left % right;
        }
        return left;
    };

    function parseExpression() {
        let left = parseTerm();
        for (let ch = peek(); ch === '+' || ch === '-'; ch = peek()) {
            pos++;
            operators++;
            const right = parseTerm();
            left = ch === '+' ? left + right : left - right;
        }
        return left;
    }

    const value = parseExpression();
    skipSpace();
    if (pos < source.length || !Number.isFinite(value)) return null;
    return { value, operators };
}

/**
 * Format a result for chat: grouped, trimmed of float noise, three decimals at most.
 * @param {number} value - A finite number
 * @returns {string}
 */
export function formatResult(value) {
    // Twelve digits trims float noise off a small number, but would round a large one: keep every whole digit and
    // the three decimals shown, up to the fifteen a double holds. A whole number is exact as it stands
    const wholeDigits = Math.trunc(Math.abs(value)).toLocaleString('en-US', { useGrouping: false }).length;
    const digits = Math.min(15, Math.max(12, wholeDigits + 3));
    // Adding 0 turns the -0 of "0*-5" into 0, which would otherwise print as "-0"
    const clean = (Number.isSafeInteger(value) ? value : Number(value.toPrecision(digits))) + 0;
    // The game's locale, the same one parseOperand reads separators by, so a result typed into the next sum
    // reads back as the same number even when the browser's own locale groups differently.
    let text;
    try {
        text = new Intl.NumberFormat(gameNumberSeparators().locale, { maximumFractionDigits: 3 }).format(clean);
    } catch {
        text = formatWithSeparator(clean);
    }
    if (Number.isInteger(clean)) return text;
    // A real but tiny value would round to a misleading 0 at three decimals
    return /^-?0$/.test(text) ? String(clean) : text;
}

/**
 * What Tab should turn a piece of chat text into.
 * @param {string} text - The expression, optionally ending in "="
 * @returns {string|null} The replacement, or null when the text is not a calculation
 */
export function calculate(text) {
    const trimmed = String(text ?? '').trim();
    const withEquals = trimmed.endsWith('=');
    const expression = withEquals ? trimmed.slice(0, -1).trimEnd() : trimmed;
    const result = evaluateExpression(expression);
    // No operator means a plain number or "(5)": leave Tab alone rather than reformat it
    if (!result || result.operators === 0) return null;
    const formatted = formatResult(result.value);
    return withEquals ? `${expression}=${formatted}` : formatted;
}

let keydownHandler = null;

function onKeydown(event) {
    if (event.key !== 'Tab' || event.isComposing) return;
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    const input = event.target;
    if (!input?.matches?.(CHAT_INPUT_SELECTOR)) return;

    const value = input.value;
    const start = input.selectionStart;
    const end = input.selectionEnd;
    if (start === null || end === null) return;

    let from;
    let to;
    if (start !== end) {
        from = start;
        to = end;
    } else {
        // The word before the cursor: back to the previous space
        to = start;
        from = value.lastIndexOf(' ', to - 1) + 1;
    }
    if (from >= to) return;

    const replacement = calculate(value.slice(from, to));
    if (replacement === null) return;
    const newValue = value.slice(0, from) + replacement + value.slice(to);
    if (input.maxLength > 0 && newValue.length > input.maxLength) return;

    event.preventDefault();
    const cursor = from + replacement.length;
    setReactInputValue(input, newValue);
    input.setSelectionRange(cursor, cursor);
}

/** Start listening for Tab in the chat input. Idempotent. */
export function enable() {
    if (keydownHandler) return;
    keydownHandler = onKeydown;
    // Capture, so the game's own handlers on the input see Tab only when it was not a calculation
    document.addEventListener('keydown', keydownHandler, true);
}

/** Stop listening. */
export function disable() {
    if (!keydownHandler) return;
    document.removeEventListener('keydown', keydownHandler, true);
    keydownHandler = null;
}

export default {
    name: 'Chat Calculator',
    initialize: () => enable(),
    cleanup: () => disable(),
    disable: () => disable(),
};
