/**
 * Vitest setup file of the replay lab: saves the page every DOM test leaves behind.
 *
 * harvest.config.mjs adds it after the suite's own setup, with hooks in `list` order so this one runs before the test
 * file's own clean-up. A failed test's page is saved like any other: with a fix put back, that fix's test fails.
 *
 * `REPLAY_LAB_VIEW` (width, height, touch) makes happy-dom that screen before any module loads, since panels choose
 * their phone layout while they are built. A test that sets its own screen still wins.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach } from 'vitest';

const out = process.env.REPLAY_LAB_OUT;
const view = JSON.parse(process.env.REPLAY_LAB_VIEW || 'null');
const pages = [];
const seen = new Map();
let file = '';

if (typeof document !== 'undefined' && view) {
    window.happyDOM.setViewport({ width: view.width, height: view.height });
    window.innerWidth = view.width;
    window.innerHeight = view.height;
    Object.defineProperty(navigator, 'maxTouchPoints', { value: view.touch ? 5 : 0, configurable: true });
    const phone = matchMedia('(pointer: coarse)').matches;
    const width =
        matchMedia(`(max-width: ${view.width}px)`).matches && matchMedia(`(min-width: ${view.width}px)`).matches;
    if (phone !== Boolean(view.touch) || !width)
        throw new Error('replay lab: happy-dom did not become the asked screen');
}

/**
 * What the code wrote into each inline style, word for word.
 *
 * happy-dom keeps only values its own parser knows: `width: min(500px, 92vw)` is dropped whole, and a panel saved
 * without it is laid out as wide as its text. So every write is noted here beside happy-dom's, whose result the test
 * goes on reading.
 */
const written = new WeakMap();

function parseDeclarations(text) {
    const out = new Map();
    let depth = 0;
    let part = '';
    // A comment may hold colons and semicolons of its own
    for (const letter of `${text.replace(/\/\*[\s\S]*?\*\//g, '')};`) {
        if (letter === '(') depth++;
        if (letter === ')') depth--;
        if (letter !== ';' || depth > 0) {
            part += letter;
            continue;
        }
        const colon = part.indexOf(':');
        const name = part.slice(0, colon).trim().toLowerCase();
        if (colon > 0 && name) {
            out.delete(name);
            out.set(name, part.slice(colon + 1).trim());
        }
        part = '';
    }
    return out;
}

const styleText = (declarations) => [...declarations].map(([name, value]) => `${name}: ${value};`).join(' ');

function watchStyles() {
    const sample = document.createElement('div').style;
    let proto = Object.getPrototypeOf(sample);
    while (proto && !Object.hasOwn(proto, 'setProperty')) proto = Object.getPrototypeOf(proto);
    const cssText = proto && Object.getOwnPropertyDescriptor(proto, 'cssText');
    if (!cssText?.set) throw new Error('replay lab: happy-dom keeps inline styles in a new way');
    const { setProperty, removeProperty } = proto;
    // The element is under a private symbol, seen only from inside: `this` there is the bare style object
    let elementOf = null;
    const note = (style, run, change) => {
        elementOf ??= Object.getOwnPropertySymbols(style).find((symbol) => style[symbol]?.tagName);
        const el = elementOf && style[elementOf];
        if (!el) return run();
        const now = el.getAttribute('style') ?? '';
        const known = written.get(el);
        // Set as an attribute since (or by the markup itself): that text is what counts
        const declarations = known?.result === now ? known.declarations : parseDeclarations(now);
        const result = run();
        written.set(el, { declarations: change(declarations), result: el.getAttribute('style') ?? '' });
        return result;
    };
    const without = (declarations, name) => {
        for (const key of [...declarations.keys()])
            if (key === name || key.startsWith(`${name}-`)) declarations.delete(key);
        return declarations;
    };
    Object.defineProperty(proto, 'cssText', {
        ...cssText,
        set(text) {
            note(
                this,
                () => cssText.set.call(this, text),
                () => parseDeclarations(String(text))
            );
        },
    });
    proto.setProperty = function (name, value, priority) {
        const run = () => setProperty.call(this, name, value, priority);
        return note(this, run, (declarations) => {
            const text = String(value).trim();
            without(declarations, name);
            return text ? declarations.set(name, priority ? `${text} !important` : text) : declarations;
        });
    };
    proto.removeProperty = function (name) {
        return note(
            this,
            () => removeProperty.call(this, name),
            (declarations) => without(declarations, name)
        );
    };
    sample.width = 'min(1px, 2vw)';
    if (!elementOf) throw new Error('replay lab: happy-dom keeps inline styles in a new way');
}

if (typeof document !== 'undefined' && out) watchStyles();

/** The page as it stands, with what was typed and picked written into it: a saved page keeps attributes only */
function savePage() {
    for (const el of document.querySelectorAll('input')) {
        if (el.type === 'checkbox' || el.type === 'radio') el.toggleAttribute('checked', el.checked);
        else if (el.type !== 'file') el.setAttribute('value', el.value);
    }
    for (const el of document.querySelectorAll('option')) el.toggleAttribute('selected', el.selected);
    for (const el of document.querySelectorAll('textarea')) if (!el.children.length) el.textContent = el.value;
    const styles = [...document.head.querySelectorAll('style')]
        .map((el) => `<style>${el.textContent}</style>`)
        .join('\n');
    const copy = document.body.cloneNode(true);
    const copies = [copy, ...copy.querySelectorAll('*')];
    [document.body, ...document.body.querySelectorAll('*')].forEach((el, i) => {
        const known = written.get(el);
        if (known && known.result === (el.getAttribute('style') ?? '')) {
            copies[i].setAttribute('style', styleText(known.declarations));
        }
    });
    for (const el of copy.querySelectorAll('script,link,iframe,object,embed,base,meta')) el.remove();
    const attributes = Object.fromEntries([...copy.attributes].map((a) => [a.name, a.value]));
    return { styles, body: copy.innerHTML, attributes, letters: copy.textContent.replace(/\s+/g, '').length };
}

const fullName = (task) => {
    const names = [];
    for (let at = task; at?.name && at !== at.file; at = at.suite) names.unshift(at.name);
    return names.join(' > ');
};

afterEach((context) => {
    if (!out || typeof document === 'undefined' || !document.body) return;
    file = context.task.file.name.replaceAll('\\', '/');
    const name = fullName(context.task);
    const repeat = (seen.get(name) ?? 0) + 1;
    seen.set(name, repeat);
    let page;
    try {
        page = savePage();
    } catch (error) {
        page = { styles: '', body: '', attributes: {}, letters: 0, error: String(error) };
    }
    pages.push({ scene: `${file} :: ${name}${repeat > 1 ? ` #${repeat}` : ''}`, file, ...page });
});

afterAll(() => {
    if (!out || !pages.length) return;
    mkdirSync(out, { recursive: true });
    const name = `${file.split('/').pop()}-${createHash('sha1').update(file).digest('hex').slice(0, 8)}.json`;
    writeFileSync(join(out, name), JSON.stringify(pages));
});
