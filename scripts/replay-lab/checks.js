/**
 * Automatic layout checks of the replay lab. Runs inside the page, so it uses nothing but the DOM and one file serves
 * every browser. Plain rows come back; a row is a pointer to a picture, never a verdict.
 *
 * How the plan's table (C1 to C8) is read here, fixed before any page of the five stop-test bugs was measured:
 * - Text is measured by its lines, cut to the height of its letters, so tight line heights do not count as cut.
 * - C2: an ellipsis is fine while at least 6 letters AND 40% of the text are left.
 * - C3: the edge of a box is its border. A box with side padding of 8 px or more also has a margin the design gave it:
 *   text of a child block that runs into that margin is out of its box too.
 * - C5: a sideways scroller is fine when all its text is in one table, or on one line (a strip of tabs).
 * - A harvested page (layer H) was built where every box measures 0, so a box placed by `left` or `top` in pixels says
 *   nothing about where it would sit. There only its size is held against the window.
 */

const SURFACE = '[data-toolasha-surface]';
const NOT_TEXT = 'script,style,title,noscript,option,select,textarea,template';
const CLOSE_TEXT = /^(×|✕|✖|x|close|save|done|cancel)$/i;
const CLOSE_LABEL = /^(close|save)\b/i;
/** Scripts that break between any two letters */
const BREAKS_ANYWHERE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const WORD = /[\p{L}\p{N}]/u;
/** The game's own classes: `Panel_part__hash` */
const GAME_CLASS = /^[A-Z]\w*_\w+__\w+$/;

const scrolls = (overflow) => overflow === 'auto' || overflow === 'scroll';
const px = (value) => parseFloat(value) || 0;
const round = (value) => Math.round(value * 10) / 10;

/** Everything the checks ask of one page, worked out once */
class Page {
    constructor(document, view) {
        this.document = document;
        this.window = document.defaultView;
        this.view = view;
        this.width = this.window.innerWidth;
        this.height = this.window.innerHeight;
        this.styles = new Map();
        this.rows = [];
        this.surfaces = this._surfaces();
        this.roots = this._roots();
        this.texts = this._texts();
        if (view.layer === 'H') this._dropUnmeasured();
    }

    style(el) {
        if (!this.styles.has(el)) this.styles.set(el, this.window.getComputedStyle(el));
        return this.styles.get(el);
    }

    visible(el) {
        if (this.lost?.some((root) => root.contains(el))) return false;
        return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    }

    /** Panels, popups, strips and toasts. A full-window backdrop stands for the boxes on it. */
    _surfaces() {
        const found = new Set();
        const add = (el) => {
            if (!this.visible(el)) return;
            const r = el.getBoundingClientRect();
            const kind = el.getAttribute('data-toolasha-surface');
            const wholeWindow = r.left <= 1 && r.top <= 1 && r.right >= this.width - 1 && r.bottom >= this.height - 1;
            const centers = ['flex', 'grid'].includes(this.style(el).display) || el.children.length === 1;
            if (kind === 'modal' || kind === 'dialog' || (wholeWindow && centers && !this._hasOwnText(el))) {
                for (const child of el.children) if (this.visible(child)) found.add(child);
            } else {
                found.add(el);
            }
        };
        for (const el of this.document.body.querySelectorAll('*')) {
            const { position } = this.style(el);
            const popup = position === 'fixed' || (position === 'absolute' && el.parentElement === this.document.body);
            if (popup || el.matches(SURFACE)) add(el);
        }
        return [...found].filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        });
    }

    /** A panel a test dragged by its corner starts from a size of 0 and ends a few pixels small: nothing to read there */
    _dropUnmeasured() {
        const tiny = (value) => /px$/.test(value) && px(value) < 60;
        this.lost = this.surfaces.filter((el) => tiny(el.style.width) && tiny(el.style.height));
        this.surfaces = this.surfaces.filter((el) => !this.lost.includes(el));
        this.texts = this.texts.filter((item) => !this.lost.some((el) => el.contains(item.el)));
    }

    _hasOwnText(el) {
        return [...el.childNodes].some((node) => node.nodeType === 3 && node.data.trim());
    }

    /** Surfaces, plus whatever a test put straight on the page */
    _roots() {
        const roots = new Set(this.surfaces);
        for (const el of this.document.body.children) {
            if (el.id === 'root' || !this.visible(el) || el.matches(NOT_TEXT)) continue;
            if (![...roots].some((root) => el.contains(root))) roots.add(el);
        }
        return roots;
    }

    rootOf(el) {
        for (let at = el; at; at = at.parentElement) if (this.roots.has(at)) return at;
        return this.document.body;
    }

    /** Text nodes that show, each with its lines cut to the height of the letters */
    _texts() {
        const out = [];
        const walker = this.document.createTreeWalker(this.document.body, 4);
        const range = this.document.createRange();
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const el = node.parentElement;
            if (!node.data.trim() || el.closest(NOT_TEXT) || !this.visible(el)) continue;
            const start = node.data.search(/\S/);
            range.setStart(node, start);
            range.setEnd(node, node.data.trimEnd().length);
            const letters = px(this.style(el).fontSize) * 0.75;
            const lines = [...range.getClientRects()]
                .filter((r) => r.width > 0 && r.height > 0)
                .map((r) => {
                    const cut = Math.max(0, (r.height - letters) / 2);
                    return { left: r.left, right: r.right, top: r.top + cut, bottom: r.bottom - cut };
                });
            if (lines.length) out.push({ node, el, lines, text: node.data.trim().replace(/\s+/g, ' ') });
        }
        return out;
    }

    /** The boxes around `el`, nearest first, that it is laid out in or cut by: a positioned box skips the plain ones */
    *around(el) {
        let { position } = this.style(el);
        for (let at = el.parentElement; at && at !== this.document.documentElement; at = at.parentElement) {
            const style = this.style(at);
            const holdsAll = style.transform !== 'none' || style.filter !== 'none';
            if (position === 'fixed' && !holdsAll) continue;
            if (position === 'absolute' && style.position === 'static' && !holdsAll) continue;
            yield at;
            position = style.position;
        }
    }

    /** Inside the border of `el` */
    inner(el) {
        const r = el.getBoundingClientRect();
        const s = this.style(el);
        return {
            left: r.left + px(s.borderLeftWidth),
            right: r.right - px(s.borderRightWidth),
            top: r.top + px(s.borderTopWidth),
            bottom: r.bottom - px(s.borderBottomWidth),
        };
    }

    /** The part of the window `el` can be seen through: every clipping or scrolling box around it, together */
    seenThrough(el) {
        const area = { left: 0, top: 0, right: this.width, bottom: this.height };
        for (const at of this.around(el)) {
            const s = this.style(at);
            if (at === this.document.body) break;
            const box = this.inner(at);
            if (s.overflowX !== 'visible') {
                area.left = Math.max(area.left, box.left);
                area.right = Math.min(area.right, box.right);
            }
            if (s.overflowY !== 'visible') {
                area.top = Math.max(area.top, box.top);
                area.bottom = Math.min(area.bottom, box.bottom);
            }
        }
        return area;
    }

    /** Ids and classes from the nearest id, or from the panel, down to `el`. Never a position above the panel. */
    path(el) {
        const root = this.rootOf(el);
        const parts = [];
        for (let at = el; at; at = at.parentElement) {
            if (at.id) {
                parts.unshift(`#${at.id}`);
                break;
            }
            const tag = at.tagName.toLowerCase();
            const names = [...at.classList].join('.');
            const twins = [...(at.parentElement?.children ?? [])].filter((other) => other.tagName === at.tagName);
            const place = at === root || twins.length < 2 ? '' : `:nth(${twins.indexOf(at) + 1})`;
            parts.unshift(names ? `${tag}.${names}${place}` : `${tag}${place}`);
            if (at === root) break;
        }
        return parts.join(' > ');
    }

    flag(check, el, text, by, more = {}) {
        const { scene = '', layer = '', engine = '', name = '' } = this.view;
        // A test's stand-in for the game's own box is a few empty elements: how that one is laid out says nothing
        if (layer === 'H' && [...el.classList].some((part) => GAME_CLASS.test(part))) return;
        const r = el.getBoundingClientRect();
        const box = { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height) };
        const row = { scene, layer, engine, view: name, check, path: this.path(el), text: text.slice(0, 80), box };
        this.rows.push({ ...row, by: round(by), ...more });
    }

    /** On a harvested page: which axes of the surface around `el` were placed by a measurement that was all zeros */
    placed(el) {
        if (this.view.layer !== 'H') return { x: false, y: false };
        const s = el.style;
        return { x: /px$/.test(s?.left ?? ''), y: /px$/.test(s?.top ?? '') };
    }
}

/** C1: a panel, popup, strip or toast more than 1 px outside the window */
function offScreen(page) {
    for (const el of page.surfaces) {
        const r = el.getBoundingClientRect();
        const reach = { x: false, y: false };
        if (page.style(el).position !== 'fixed') {
            for (const at of page.around(el)) {
                const s = page.style(at);
                reach.x ||= scrolls(s.overflowX) && at !== page.document.body;
                reach.y ||= scrolls(s.overflowY) && at !== page.document.body;
            }
        }
        const placed = page.placed(el);
        const x = placed.x ? r.width - page.width : Math.max(-r.left, r.right - page.width);
        const y = placed.y ? r.height - page.height : Math.max(-r.top, r.bottom - page.height);
        const by = Math.max(reach.x ? 0 : x, reach.y ? 0 : y);
        if (by > 1) page.flag('C1', el, el.textContent.trim(), by, { side: x >= y ? 'x' : 'y' });
    }
}

/** Letters of `node` that end before `edge`, and all of its letters */
function lettersBefore(page, node, edge) {
    const range = page.document.createRange();
    let seen = 0;
    let all = 0;
    for (let i = 0; i < node.data.length; i++) {
        if (/\s/.test(node.data[i])) continue;
        all++;
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const r = range.getBoundingClientRect();
        if (r.width > 0 && r.right <= edge + 0.5) seen++;
    }
    return { seen, all };
}

const dotsWidth = (page, el) => {
    const pen = page.document.createElement('canvas').getContext('2d');
    pen.font = page.style(el).font;
    return pen.measureText('…').width;
};

/** C2: text wider or taller than the nearest clipping box that cannot scroll */
function cutText(page) {
    const cuts = new Map();
    for (const item of page.texts) {
        let xDone = false;
        let yDone = false;
        for (const at of [item.el, ...page.around(item.el)]) {
            const s = page.style(at);
            // An inline box neither clips nor scrolls, whatever its style says
            if (s.display === 'inline' || at === page.document.body) continue;
            const box = page.inner(at);
            // A box folded to nothing hides on purpose
            const folded = box.right - box.left <= 1 || box.bottom - box.top <= 1;
            const note = (axis, by) => {
                if (!cuts.has(at)) cuts.set(at, { axis, by, items: [] });
                const cut = cuts.get(at);
                cut.items.push(item);
                if (by > cut.by) Object.assign(cut, { axis, by });
            };
            if (!xDone && s.overflowX !== 'visible') {
                xDone = true;
                const over = Math.max(...item.lines.map((l) => Math.max(l.right - box.right, box.left - l.left)));
                const hidden = at.scrollWidth - at.clientWidth;
                // An ellipsis may report only the text left of it: then the box itself knows how much is hidden
                const by = s.textOverflow === 'ellipsis' ? Math.max(over, hidden) : over;
                if (!folded && !scrolls(s.overflowX) && by > 1) note('x', by);
            }
            if (!yDone && s.overflowY !== 'visible') {
                yDone = true;
                const over = Math.max(...item.lines.map((l) => Math.max(l.bottom - box.bottom, box.top - l.top)));
                if (!folded && !scrolls(s.overflowY) && over > 2) note('y', over);
            }
            if (folded || (xDone && yDone)) break;
        }
    }
    for (const [at, { axis, by, items }] of cuts) {
        const s = page.style(at);
        const inside = page.texts.filter((item) => at.contains(item.el));
        if (axis === 'x' && s.textOverflow === 'ellipsis') {
            const edge = page.inner(at).right - dotsWidth(page, at);
            const counts = inside.map((item) => lettersBefore(page, item.node, edge));
            const seen = counts.reduce((sum, count) => sum + count.seen, 0);
            const all = counts.reduce((sum, count) => sum + count.all, 0);
            if (seen >= 6 && seen / all >= 0.4) continue;
            page.flag('C2', at, at.textContent.trim(), by, { side: 'x', left: `${seen} of ${all} letters` });
            continue;
        }
        if (axis === 'y' && s.webkitLineClamp && s.webkitLineClamp !== 'none') {
            const lines = inside.flatMap((item) => item.lines);
            const { bottom } = page.inner(at);
            if (lines.filter((line) => line.bottom <= bottom + 2).length / lines.length >= 0.4) continue;
        }
        page.flag('C2', at, items[0].text, by, { side: axis });
    }
}

const isOpaque = (page, el) => {
    const s = page.style(el);
    if (s.backgroundImage !== 'none') return true;
    const alpha = /rgba\([^)]*,\s*([\d.]+)\)/.exec(s.backgroundColor);
    return alpha ? Number(alpha[1]) > 0.5 : s.backgroundColor !== 'transparent';
};

/** C3: text, canvas or image past its panel's or its parent's edge */
function outOfBox(page) {
    const media = [...page.document.body.querySelectorAll('canvas,img,svg,video')]
        .filter((el) => page.visible(el) && !el.closest('#root') && !el.parentElement.closest('svg'))
        .map((el) => ({
            el,
            isMedia: true,
            text: `<${el.tagName.toLowerCase()}>`,
            lines: [el.getBoundingClientRect()],
        }))
        .filter((item) => item.lines[0].width > 0 && item.lines[0].height > 0);
    const found = new Map();
    for (const item of [...page.texts, ...media]) {
        const root = page.rootOf(item.el);
        const reach = {
            left: Math.min(...item.lines.map((l) => l.left)),
            right: Math.max(...item.lines.map((l) => l.right)),
            top: Math.min(...item.lines.map((l) => l.top)),
            bottom: Math.max(...item.lines.map((l) => l.bottom)),
        };
        let xOpen = true;
        let yOpen = true;
        // A badge or a tooltip hangs outside its parent on purpose: it answers to its panel only
        let floating = false;
        let pulled = false;
        const chain = item.isMedia ? [...page.around(item.el)] : [item.el, ...page.around(item.el)];
        let below = item.el;
        for (const at of chain) {
            const s = page.style(at);
            const from = page.style(below);
            if (below !== at) {
                floating ||= from.position === 'absolute' || from.position === 'fixed';
                pulled ||= px(from.marginLeft) < 0 || px(from.marginRight) < 0;
            }
            below = at;
            if (at === page.document.body) break;
            if (floating && at !== root && s.position === 'absolute' && isOpaque(page, at)) break;
            if (s.display === 'inline' || s.display === 'contents') continue;
            const box = page.inner(at);
            const moves = {
                x: scrolls(s.overflowX) && at.scrollWidth > at.clientWidth + 1,
                y: scrolls(s.overflowY) && at.scrollHeight > at.clientHeight + 1,
            };
            if (!floating || at === root) {
                const past = {
                    left: xOpen && !moves.x ? box.left - reach.left : 0,
                    right: xOpen && !moves.x ? reach.right - box.right : 0,
                    top: yOpen && !moves.y ? box.top - reach.top : 0,
                    bottom: yOpen && !moves.y ? reach.bottom - box.bottom : 0,
                };
                const padding = { left: px(s.paddingLeft), right: px(s.paddingRight) };
                const block = at !== item.el && !item.isMedia && !pulled && !at.closest('button');
                for (const side of ['left', 'right']) {
                    if (block && xOpen && !moves.x && padding[side] >= 8) past[side] += padding[side];
                }
                // What the box hides is C2's
                if (s.overflowX !== 'visible' && !scrolls(s.overflowX)) past.left = past.right = 0;
                if (s.overflowY !== 'visible' && !scrolls(s.overflowY)) past.top = past.bottom = 0;
                const [side, by] = Object.entries(past).sort((a, b) => b[1] - a[1])[0];
                if (by > 2) {
                    const key = `${side}`;
                    if (!found.has(at)) found.set(at, new Map());
                    const known = found.get(at).get(key);
                    if (!known || by > known.by) found.get(at).set(key, { by, item, n: (known?.n ?? 0) + 1 });
                    else known.n++;
                    break;
                }
            }
            if (s.overflowX !== 'visible') xOpen = false;
            if (s.overflowY !== 'visible') yOpen = false;
            if (at === root || (!xOpen && !yOpen)) break;
        }
    }
    for (const [at, sides] of found) {
        for (const [side, { by, item, n }] of sides) {
            page.flag('C3', at, item.text, by, { side, what: page.path(item.el), items: n });
        }
    }
}

/** The nearest box around `el` that is lifted off the page */
const layerOf = (page, el) => {
    for (let at = el; at; at = at.parentElement) {
        if (['absolute', 'fixed', 'sticky'].includes(page.style(at).position)) return at;
    }
    return page.document.body;
};

/** C4: two texts on top of each other, or a button whose center belongs to another element */
function covered(page) {
    const lines = [];
    for (const item of page.texts) {
        const area = page.seenThrough(item.el);
        const own = page.style(item.el);
        if (own.overflowX !== 'visible' && own.display !== 'inline') {
            const box = page.inner(item.el);
            area.left = Math.max(area.left, box.left);
            area.right = Math.min(area.right, box.right);
        }
        for (const l of item.lines) {
            const seen = {
                left: Math.max(l.left, area.left),
                right: Math.min(l.right, area.right),
                top: Math.max(l.top, area.top),
                bottom: Math.min(l.bottom, area.bottom),
            };
            if (seen.right - seen.left > 2 && seen.bottom - seen.top > 2) lines.push({ ...seen, item });
        }
    }
    lines.sort((a, b) => a.top - b.top);
    const done = new Set();
    for (let i = 0; i < lines.length; i++) {
        for (let j = i + 1; j < lines.length && lines[j].top < lines[i].bottom - 2; j++) {
            const [a, b] = [lines[i], lines[j]];
            const wide = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const tall = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (wide <= 2 || tall <= 2 || a.item === b.item) continue;
            const [one, two] = [a.item.el, b.item.el];
            if (one !== two && (one.contains(two) || two.contains(one))) continue;
            if (page.view.layer === 'H' && page.rootOf(one) !== page.rootOf(two)) continue;
            // Numbers that float up and away start in one place; the lab holds them still
            const floats = (el) => page.style(el).position === 'absolute' && page.style(el).pointerEvents === 'none';
            if (one.className === two.className && floats(one) && floats(two)) continue;
            const layers = [layerOf(page, one), layerOf(page, two)];
            if (layers[0] !== layers[1]) {
                const x = Math.max(a.left, b.left) + wide / 2;
                const y = Math.max(a.top, b.top) + tall / 2;
                const top = page.document.elementFromPoint(x, y);
                // Of two layers one inside the other, the inner one lies in front
                const under = layers.filter((layer) => layer.contains(top));
                const front = under.find((layer) => !under.some((other) => other !== layer && layer.contains(other)));
                let hides = false;
                for (let at = top; at && front; at = at.parentElement) {
                    hides ||= isOpaque(page, at);
                    if (at === front) break;
                }
                if (hides) continue;
            }
            const key = `${page.path(one)}|${page.path(two)}`;
            if (done.has(key)) continue;
            done.add(key);
            page.flag('C4', one, `${a.item.text} / ${b.item.text}`, Math.min(wide, tall), { other: page.path(two) });
        }
    }
    for (const el of page.document.body.querySelectorAll('button,[role="button"]')) {
        if (!page.visible(el) || page.style(el).pointerEvents === 'none' || el.closest('#root')) continue;
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const area = page.seenThrough(el);
        if (r.width === 0 || x <= area.left || x >= area.right || y <= area.top || y >= area.bottom) continue;
        const hit = page.document.elementFromPoint(x, y);
        if (!hit || el.contains(hit) || hit.contains(el)) continue;
        const above = page.rootOf(hit);
        if (above !== page.rootOf(el)) {
            // Harvested panels sit where a measurement of zeros put them; and a dialog covers what is under it
            if (page.view.layer === 'H' || above.closest('[data-toolasha-surface="modal"]')) continue;
        }
        page.flag('C4', el, el.textContent.trim() || el.title, 0, { other: page.path(hit) });
    }
}

/** C5: a panel body on a phone that scrolls sideways and holds more than one table */
function sidewaysScroll(page) {
    if (!page.view.touch) return;
    for (const el of page.document.body.querySelectorAll('*')) {
        if (!scrolls(page.style(el).overflowX) || el.scrollWidth <= el.clientWidth + 1) continue;
        if (!page.visible(el) || el.closest('#root') || el.matches('textarea,select')) continue;
        const inside = page.texts.filter((item) => el.contains(item.el));
        if (!inside.length) continue;
        if ([...el.querySelectorAll('table')].some((table) => inside.every((item) => table.contains(item.el))))
            continue;
        const lines = inside.flatMap((item) => item.lines);
        if (Math.max(...lines.map((l) => l.top)) < Math.min(...lines.map((l) => l.bottom))) continue;
        page.flag('C5', el, inside[0].text, el.scrollWidth - el.clientWidth);
    }
}

/** C6: a chart, input or list under 24 px tall or wide while its content is larger */
function crushed(page) {
    const least = 24;
    const seen = (el) => page.visible(el) && !el.closest('#root');
    for (const el of page.document.body.querySelectorAll('canvas')) {
        if (!seen(el)) continue;
        const parent = el.parentElement;
        const r = el.getBoundingClientRect();
        const room = { w: Math.min(parent.clientWidth, r.width), h: Math.min(parent.clientHeight, r.height) };
        const wants = { w: Math.max(r.width, el.width / 3), h: Math.max(r.height, el.height / 3) };
        for (const side of ['w', 'h']) {
            if (room[side] < least && wants[side] > room[side] + 2) {
                page.flag('C6', parent, '<canvas>', wants[side] - room[side], { side });
            }
        }
    }
    const fields =
        'input:not([type=checkbox],[type=radio],[type=range],[type=hidden],[type=color],[type=file]),textarea';
    for (const el of page.document.body.querySelectorAll(fields)) {
        if (!seen(el)) continue;
        const wide = el.scrollWidth - el.clientWidth;
        const tall = el.scrollHeight - el.clientHeight;
        if (el.offsetWidth < least && wide > 1) page.flag('C6', el, el.value, wide, { side: 'w' });
        else if (el.offsetHeight < least && tall > 1) page.flag('C6', el, el.value, tall, { side: 'h' });
    }
    for (const el of page.document.body.querySelectorAll('*')) {
        const s = page.style(el);
        if (!scrolls(s.overflowY) || !seen(el) || el.matches('textarea,select')) continue;
        if (el.clientHeight === 0 || !el.textContent.trim()) continue;
        const tall = el.scrollHeight - el.clientHeight;
        const wide = el.scrollWidth - el.clientWidth;
        if (el.clientHeight < least && tall > 2) page.flag('C6', el, el.textContent.trim(), tall, { side: 'h' });
        else if (el.clientWidth < least && wide > 2) page.flag('C6', el, el.textContent.trim(), wide, { side: 'w' });
    }
}

/** C7: a line break between two letters or digits of one word */
function brokenWord(page) {
    const range = page.document.createRange();
    for (const { node, el, lines } of page.texts) {
        if (lines.length < 2) continue;
        let before = null;
        for (let i = 0; i < node.data.length; i++) {
            const letter = node.data[i];
            if (!WORD.test(letter) || BREAKS_ANYWHERE.test(letter)) {
                before = null;
                continue;
            }
            range.setStart(node, i);
            range.setEnd(node, i + 1);
            // The first letter after a soft hyphen also has the hyphen's own box, a line higher
            const r = [...range.getClientRects()].pop();
            if (!r?.width) continue;
            if (before && r.top > before.top + r.height / 2) {
                const start = node.data.slice(0, i).search(/\S+$/);
                const word = /^\S+/.exec(node.data.slice(start))[0];
                if (!/[/@\\]|\w\.\w{2,}\./.test(word)) {
                    page.flag('C7', el, word, 0, { cut: `${node.data.slice(start, i)}|${word.slice(i - start)}` });
                    break;
                }
            }
            before = r;
        }
    }
}

/** C8: a close button or Save that cannot be reached after scrolling */
function noWayOut(page) {
    const exits = [...page.document.body.querySelectorAll('button,[role="button"],[title],[aria-label]')].filter(
        (el) => {
            if (!page.visible(el) || el.closest('#root')) return false;
            const label = el.getAttribute('aria-label') || el.title || '';
            // Something a test put straight on the page is not in a panel, and the page around it is not ours to scroll
            if (!page.surfaces.includes(page.rootOf(el))) return false;
            const presses = el.matches('button,[role="button"]') || page.style(el).cursor === 'pointer';
            return presses && (CLOSE_TEXT.test(el.textContent.trim()) || CLOSE_LABEL.test(label));
        }
    );
    for (const el of exits) {
        const moved = [];
        const area = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
        const root = page.rootOf(el);
        for (const at of page.around(el)) {
            if (at === page.document.body) break;
            const s = page.style(at);
            const from = [at.scrollLeft, at.scrollTop];
            const [r, box] = [el.getBoundingClientRect(), page.inner(at)];
            if (scrolls(s.overflowY)) at.scrollTop += (r.top + r.bottom - box.top - box.bottom) / 2;
            if (scrolls(s.overflowX)) at.scrollLeft += (r.left + r.right - box.left - box.right) / 2;
            if (at.scrollLeft !== from[0] || at.scrollTop !== from[1]) moved.push([at, from]);
        }
        for (const at of page.around(el)) {
            if (at === page.document.body) break;
            const [s, box] = [page.style(at), page.inner(at)];
            if (s.overflowX !== 'visible') {
                area.left = Math.max(area.left, box.left);
                area.right = Math.min(area.right, box.right);
            }
            if (s.overflowY !== 'visible') {
                area.top = Math.max(area.top, box.top);
                area.bottom = Math.min(area.bottom, box.bottom);
            }
        }
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const by = { x: Math.max(area.left - x, x - area.right), y: Math.max(area.top - y, y - area.bottom) };
        const placed = page.placed(root);
        const size = root.getBoundingClientRect();
        if (!placed.x || size.width > page.width) by.x = Math.max(by.x, -x, x - page.width);
        if (!placed.y || size.height > page.height) by.y = Math.max(by.y, -y, y - page.height);
        for (const [at, [left, top]] of moved.reverse()) {
            at.scrollLeft = left;
            at.scrollTop = top;
        }
        if (Math.max(by.x, by.y) > 0) {
            page.flag('C8', el, el.textContent.trim() || el.title, Math.max(by.x, by.y), {
                side: by.x > by.y ? 'x' : 'y',
            });
        }
    }
}

/** Buttons under 28 px on a touch screen: listed, never a flag */
function smallTouch(page) {
    if (!page.view.touch) return;
    for (const el of page.document.body.querySelectorAll('button,[role="button"]')) {
        if (!page.visible(el) || el.closest('#root')) continue;
        const r = el.getBoundingClientRect();
        const by = 28 - Math.min(r.width, r.height);
        if (by > 0.5) page.flag('touch', el, el.textContent.trim() || el.title, by, { listed: true });
    }
}

/**
 * Do what the script's own `clampPanelToViewport` (src/utils/panel-geometry.js) could not while a harvested page was
 * built, every box measuring 0: a registered panel is made no larger than the window and moved inside it. A panel
 * whose test replaced the registering module lacks the marker; it is known by the header it is dragged by.
 * @param {Document} document
 */
export function settlePanels(document) {
    const { innerWidth, innerHeight, getComputedStyle } = document.defaultView;
    for (const el of document.body.querySelectorAll('*')) {
        const style = getComputedStyle(el);
        if (style.position !== 'fixed' || style.transform !== 'none') continue;
        const drags = [...el.children].some((child) => getComputedStyle(child).cursor === 'move');
        if (el.getAttribute('data-toolasha-surface') !== 'panel' && !drags) continue;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        if (r.width > innerWidth) el.style.width = `${innerWidth}px`;
        if (r.height > innerHeight) el.style.height = `${innerHeight}px`;
        const now = el.getBoundingClientRect();
        const left = Math.max(0, Math.min(now.left, innerWidth - now.width));
        const top = Math.max(0, Math.min(now.top, innerHeight - now.height));
        if (Math.round(left) === Math.round(now.left) && Math.round(top) === Math.round(now.top)) continue;
        Object.assign(el.style, { left: `${left}px`, top: `${top}px`, right: 'auto', bottom: 'auto' });
    }
}

const NTH = /:nth\((\d+|\*)\)$/;

/** Two paths that differ in one position only, as the rows of one list do: that position as `*`, else null */
export function samePlace(one, two) {
    const [a, b] = [one.split(' > '), two.split(' > ')];
    if (a.length !== b.length) return null;
    let differ = 0;
    const joined = a.map((part, i) => {
        if (part === b[i]) return part;
        const bare = part.replace(NTH, '');
        if (bare !== b[i].replace(NTH, '') || !NTH.test(part) || !NTH.test(b[i])) differ = 2;
        else differ++;
        return `${bare}:nth(*)`;
    });
    return differ <= 1 ? joined.join(' > ') : null;
}

/** One fault repeated down a list is one flag: the worst of them, with how many there were */
function merge(rows) {
    const out = [];
    for (const row of rows) {
        const twin = out.find((r) => r.check === row.check && r.side === row.side && samePlace(r.path, row.path));
        if (!twin) {
            out.push({ items: 1, ...row });
            continue;
        }
        const both = { path: samePlace(twin.path, row.path), items: twin.items + (row.items ?? 1) };
        Object.assign(twin, row.by > twin.by ? row : {}, both);
    }
    return out;
}

export const CHECKS = {
    C1: offScreen,
    C2: cutText,
    C3: outOfBox,
    C4: covered,
    C5: sidewaysScroll,
    C6: crushed,
    C7: brokenWord,
    C8: noWayOut,
    touch: smallTouch,
};

/**
 * @param {Document} document - The page to look at, laid out and with its fonts loaded
 * @param {{scene?: string, layer?: 'H'|'L', engine?: string, name?: string, touch?: boolean}} view
 * @returns {Array<Object>} Rows `{scene, layer, engine, view, check, path, text, box, by}`; `listed` ones are no flags
 */
export function runChecks(document, view = {}) {
    const page = new Page(document, view);
    for (const check of Object.values(CHECKS)) check(page);
    return merge(page.rows);
}

/** The paths of these elements, spelled as the rows spell them */
export function pathsOf(document, elements) {
    const page = new Page(document, {});
    return elements.filter(Boolean).map((el) => page.path(el));
}

/**
 * How much there is to look at: a page with next to nothing on it was not checked, whatever the rows say.
 * @param {Document} document
 * @returns {{letters: number, surfaces: number}}
 */
export function measureContent(document) {
    const page = new Page(document, {});
    return { letters: page.texts.reduce((sum, item) => sum + item.text.length, 0), surfaces: page.surfaces.length };
}
