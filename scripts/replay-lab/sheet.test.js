import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { describe, expect, test } from 'vitest';
import { decodePng, flagKey, knownProblems, pictureDiff, PROOF, renderSheet, sortFlags } from './sheet.js';

const row = (more = {}) => ({
    scene: 'm/one/normal',
    engine: 'chrome',
    view: 'phone',
    check: 'C3',
    side: 'right',
    path: '#panel > div.row:nth(2)',
    text: 'Total',
    box: { x: 10, y: 20, w: 30, h: 40 },
    by: 12,
    ...more,
});
const at = (...places) => new Set(places.map((place) => `m/one/normal|${place}`));
const both = at('chrome/phone', 'chrome/desktop', 'firefox/phone');
const sort = (current, other, more = {}) => sortFlags({ current, other, compared: both, measured: both, ...more });

describe('sortFlags', () => {
    test('a flag the other build has not is new, one only it has is gone', () => {
        const result = sort([row()], [row({ check: 'C2' })]);
        expect(result.fresh.map((f) => f.row.check)).toEqual(['C3']);
        expect(result.gone.map((f) => f.row.check)).toEqual(['C2']);
        expect(result.same).toEqual([]);
    });

    test('the same flag twice counts once, over measurements, list positions, browsers and screens', () => {
        const rows = [
            row(),
            row({ by: 14, text: 'Total 2' }),
            row({ path: '#panel > div.row:nth(5)' }),
            row({ view: 'desktop' }),
            row({ engine: 'firefox' }),
        ];
        const result = sort(rows, []);
        expect(result.fresh).toHaveLength(1);
        expect(result.fresh[0].places).toEqual(['chrome/phone', 'chrome/desktop', 'firefox/phone']);
    });

    test('a flag new on one screen only is new there, though it was on another before', () => {
        const result = sort([row(), row({ view: 'desktop' })], [row({ view: 'desktop' })]);
        expect(result.fresh[0].places).toEqual(['chrome/phone']);
        expect(result.same).toEqual([]);
    });

    test('a flag both builds have is as before, however much it moved', () => {
        const result = sort([row({ by: 30 })], [row()]);
        expect(result.same).toHaveLength(1);
        expect(result.fresh).toEqual([]);
        expect(result.gone).toEqual([]);
    });

    test('a known flag is known, new or not; known on one screen is not known on another', () => {
        const known = [{ check: 'C3', path: '#panel > div.row', view: 'phone', reason: 'r', date: '2026-12-28' }];
        expect(sort([row()], [], { known }).known).toHaveLength(1);
        const wider = sort([row(), row({ view: 'desktop' })], [], { known });
        expect(wider.fresh[0].places).toEqual(['chrome/desktop']);
    });

    test('with nothing to compare against, a flag is new and says so', () => {
        const result = sort([row()], [], { compared: new Set() });
        expect(result.fresh[0].uncompared).toEqual(['chrome/phone']);
    });

    test('a scene that failed here has lost no flag', () => {
        const result = sort([], [row()], { measured: new Set() });
        expect(result.gone).toEqual([]);
    });

    test('nothing at all', () => {
        expect(sort([], [])).toEqual({ fresh: [], gone: [], same: [], known: [] });
    });

    test('two scenes, checks or sides are two flags', () => {
        expect(
            new Set([row(), row({ scene: 'b' }), row({ check: 'C2' }), row({ side: 'left' })].map(flagKey)).size
        ).toBe(4);
    });
});

describe('known flags', () => {
    const good = { check: 'C2', path: '#a > b', reason: 'the game cuts it too', date: '2026-12-28' };

    test('the file as it stands has a reason and a date on every entry', () => {
        const file = fileURLToPath(new URL('known-flags.json', import.meta.url));
        expect(knownProblems(JSON.parse(readFileSync(file, 'utf8')))).toEqual([]);
    });

    test.each([
        ['no reason', { ...good, reason: undefined }, 'reason'],
        ['an empty reason', { ...good, reason: '  ' }, 'reason'],
        ['no date', { ...good, date: undefined }, 'date'],
        ['a date of another shape', { ...good, date: '28/12/2026' }, 'date'],
        ['a date there is not', { ...good, date: '2026-02-30' }, 'date'],
        ['no path', { ...good, path: '' }, 'path'],
    ])('refuses an entry with %s', (_, entry, word) => {
        expect(knownProblems([good, entry]).join()).toMatch(new RegExp(`entry 2 .*${word}`));
    });

    test('refuses a file that is no list, and takes an empty or a good one', () => {
        expect(knownProblems({})).not.toEqual([]);
        expect(knownProblems([])).toEqual([]);
        expect(knownProblems([good])).toEqual([]);
    });
});

/** A PNG of RGBA pixels, each row with the filter given */
function png(width, height, pixel, filter = 0) {
    const chunk = (type, body) => {
        const head = Buffer.alloc(8);
        head.writeUInt32BE(body.length);
        head.write(type, 4, 'latin1');
        const sum = Buffer.alloc(4);
        sum.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])));
        return Buffer.concat([head, body, sum]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header.set([8, 6, 0, 0, 0], 8);
    const stride = width * 4;
    const plain = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) plain.set(pixel(x, y), y * stride + x * 4);
    const raw = [];
    for (let y = 0; y < height; y++) {
        raw.push(filter);
        for (let x = 0; x < stride; x++) {
            const value = (dx, dy) => (x - dx >= 0 && y - dy >= 0 ? plain[(y - dy) * stride + x - dx] : 0);
            const [a, b, c] = [value(4, 0), value(0, 1), value(4, 1)];
            const p = a + b - c;
            const near = [a, b, c].sort((one, two) => Math.abs(p - one) - Math.abs(p - two))[0];
            const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : near;
            raw.push((plain[y * stride + x] - [0, a, b, (a + b) >> 1, paeth][filter]) & 255);
        }
    }
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(Buffer.from(raw))),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

describe('pictures', () => {
    const shade = (x, y) => [(x * 7) % 256, (y * 11) % 256, (x * y) % 256, 255];

    test.each([0, 1, 2, 3, 4])('reads a row written with filter %i', (filter) => {
        const { data } = decodePng(png(9, 7, shade, filter));
        expect([...data]).toEqual([...decodePng(png(9, 7, shade)).data]);
        expect([...data.subarray(4, 8)]).toEqual(shade(1, 0));
    });

    test('the same pixels in other bytes are not a changed picture', () => {
        expect(pictureDiff(png(20, 20, shade, 0), png(20, 20, shade, 2))).toEqual({ changed: false, pixels: 0 });
    });

    test('faint edges and a handful of pixels are no change; a patch or a size is', () => {
        const plain = () => [10, 10, 10, 255];
        const faint = () => [16, 10, 10, 255];
        const spot = (n) => (x, y) => (y === 0 && x < n ? [200, 10, 10, 255] : plain());
        const base = png(40, 40, plain);
        expect(pictureDiff(base, png(40, 40, faint)).changed).toBe(false);
        expect(pictureDiff(base, png(40, 40, spot(19))).changed).toBe(false);
        expect(pictureDiff(base, png(40, 40, spot(20))).changed).toBe(true);
        expect(pictureDiff(base, png(40, 41, plain)).changed).toBe(true);
    });
});

describe('the sheet', () => {
    const scene = (id, folder, changed = false) => ({
        id,
        folder,
        cells: [
            {
                engine: 'chrome',
                view: { name: 'phone', width: 100, height: 200, touch: true },
                phases: [{ name: 'open', before: 'pics/b.png', after: 'pics/a.png', changed, boxes: [] }],
            },
        ],
    });
    const model = {
        current: 'abc',
        other: 'main def',
        flags: sort([row()], []),
        scenes: [scene('z/quiet', 'z'), scene('y/moved', 'y', true), scene('m/one/normal', 'm')],
        failures: [{ scene: 'm/broken', where: 'chrome phone, after, open', reason: 'no <panel>' }],
        coverage: { summary: 'checked 3 of 9 panels', unchecked: ['a/b.js'], excused: [] },
    };

    test('new flags come first, then changed pictures, then the rest folded', () => {
        const html = renderSheet(model);
        const order = [
            'checked 3 of 9 panels',
            'Not opened',
            '<h3>m/one/normal',
            '<h3>y/moved',
            'The rest',
            '<h3>z/quiet',
        ];
        const places = order.map((text) => html.indexOf(text));
        expect(places).toEqual([...places].sort((a, b) => a - b));
        expect(places).not.toContain(-1);
    });

    test('a scene that did not open is a red row, and panels not looked at are named', () => {
        const html = renderSheet(model);
        expect(html).toContain('<tr class="failed"><td>m/broken</td>');
        expect(html).toContain('no &lt;panel&gt;');
        expect(html).toContain('not checked: 1 panels');
        expect(html).toContain('a/b.js');
    });

    test('every sheet states the proof, and one with nothing to look at gives no verdict', () => {
        const html = renderSheet({ ...model, flags: sort([], []), failures: [] });
        expect(PROOF.join(' ')).toContain('3 of 10');
        expect(PROOF.join(' ')).toContain('does not mean no fault');
        expect(PROOF.join(' ')).toContain('nothing here blocks a landing');
        expect(html).toContain('it caught 3 of 10');
        expect(html).toContain('does not mean no fault');
        expect(html).toContain('Worth a look: 0 new');
        expect(html).not.toMatch(/looks good|passed|no problems/i);
    });
});
