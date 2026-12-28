/**
 * The replay lab's plain functions: which flags are new, which pictures changed, and the contact sheet's HTML.
 * No browser, no file system and no `src` import, so the suite can test them.
 */
import { inflateSync } from 'node:zlib';

/** What the ten-bug proof found (`proof/`). Said on every sheet and by `--help`: the lab is a picture tool */
export const PROOF = [
    'A picture tool, with no verdict: tried on ten past bugs put back one at a time, it caught 3 of 10.',
    'No "worth a look" note does not mean no fault, and nothing here blocks a landing.',
];

/** Positions in a list are not a flag's identity: the same fault one row further down is the same fault */
export const barePath = (path) => path.replace(/:nth\([^)]*\)/g, '');

/** What makes two rows the same flag. Never its size, box or text: those move with the figures on screen */
export const flagKey = (row) => `${row.scene}|${row.check}|${row.side ?? ''}|${barePath(row.path)}`;

/** A browser and a screen, `chrome/phone` */
export const placeOf = (row) => `${row.engine}/${row.view}`;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * @param {Array} entries - The content of `known-flags.json`
 * @returns {string[]} What is wrong with it; empty when nothing is
 */
export function knownProblems(entries) {
    if (!Array.isArray(entries)) return ['known-flags.json is not a list'];
    const wrong = [];
    entries.forEach((entry, i) => {
        const say = (what) => wrong.push(`entry ${i + 1} (${entry?.check ?? '?'} ${entry?.path ?? '?'}): ${what}`);
        if (!entry?.check || !entry.path) say('needs a check and a path');
        if (typeof entry?.reason !== 'string' || !entry.reason.trim()) say('has no reason');
        const date = entry?.date;
        const real =
            DATE.test(date ?? '') && !Number.isNaN(Date.parse(date)) && new Date(date).toISOString().startsWith(date);
        if (!real) say('has no date (YYYY-MM-DD)');
    });
    return wrong;
}

/** An entry names a check and a path, and may narrow itself to a scene, side, view or browser */
export function isKnown(row, entries) {
    return entries.some(
        (entry) =>
            entry.check === row.check &&
            barePath(entry.path) === barePath(row.path) &&
            ['scene', 'side', 'view', 'engine'].every(
                (field) => entry[field] === undefined || entry[field] === row[field]
            )
    );
}

/**
 * The flags of this build against the other one, each counted once however often and wherever it was seen.
 *
 * @param {Object} input
 * @param {Object[]} input.current - Rows of this build: `{scene, engine, view, check, side?, path, ...}`
 * @param {Object[]} input.other - Rows of the other build
 * @param {Set<string>} input.compared - `scene|engine/view` where both builds were measured
 * @param {Set<string>} input.measured - `scene|engine/view` where this build was measured
 * @param {Object[]} [input.known]
 * @returns {{fresh: Object[], gone: Object[], same: Object[], known: Object[]}} Each `{key, row, places, uncompared}`.
 *   A flag stands in `fresh` if it is new at any place; `uncompared` are places where the other build gave nothing to
 *   hold it against, which also count as new.
 */
export function sortFlags({ current, other, compared, measured, known = [] }) {
    const collect = (rows) => {
        const out = new Map();
        for (const row of rows) {
            const key = flagKey(row);
            if (!out.has(key)) out.set(key, { key, places: new Map() });
            const places = out.get(key).places;
            if (!places.has(placeOf(row))) places.set(placeOf(row), row);
        }
        return out;
    };
    const now = collect(current);
    const before = collect(other);
    const result = { fresh: [], gone: [], same: [], known: [] };
    const entry = (flag, places, uncompared = []) => ({
        key: flag.key,
        row: flag.places.get(places[0]),
        places,
        uncompared,
    });
    for (const flag of now.values()) {
        const places = [...flag.places.keys()];
        if (places.every((place) => isKnown(flag.places.get(place), known))) {
            result.known.push(entry(flag, places));
            continue;
        }
        const there = before.get(flag.key)?.places;
        const isNew = places.filter((place) => !isKnown(flag.places.get(place), known) && !there?.has(place));
        if (!isNew.length) {
            result.same.push(entry(flag, places));
            continue;
        }
        const scene = flag.places.get(isNew[0]).scene;
        result.fresh.push(
            entry(
                flag,
                isNew,
                isNew.filter((place) => !compared.has(`${scene}|${place}`))
            )
        );
    }
    for (const flag of before.values()) {
        const here = now.get(flag.key)?.places;
        // Only where this build was looked at: a scene that failed has lost no flag
        const places = [...flag.places.keys()].filter(
            (place) => !here?.has(place) && measured.has(`${flag.places.get(place).scene}|${place}`)
        );
        if (places.length) result.gone.push(entry(flag, places));
    }
    return result;
}

/**
 * The pixels of an 8-bit RGB or RGBA PNG, which is what both browsers write.
 * @param {Buffer} png
 * @returns {{width: number, height: number, channels: number, data: Buffer}}
 */
export function decodePng(png) {
    let width = 0;
    let height = 0;
    let channels = 0;
    const packed = [];
    for (let at = 8; at < png.length;) {
        const length = png.readUInt32BE(at);
        const type = png.toString('latin1', at + 4, at + 8);
        const body = png.subarray(at + 8, at + 8 + length);
        if (type === 'IHDR') {
            width = body.readUInt32BE(0);
            height = body.readUInt32BE(4);
            const [depth, color, , , interlace] = body.subarray(8, 13);
            channels = color === 6 ? 4 : color === 2 ? 3 : 0;
            if (depth !== 8 || !channels || interlace) throw new Error('replay lab: a PNG of a kind not read here');
        } else if (type === 'IDAT') packed.push(body);
        at += length + 12;
    }
    const raw = inflateSync(Buffer.concat(packed));
    const stride = width * channels;
    const data = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y++) {
        const filter = raw[y * (stride + 1)];
        const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
        const start = y * stride;
        for (let x = 0; x < stride; x++) {
            const left = x >= channels ? data[start + x - channels] : 0;
            const up = y ? data[start + x - stride] : 0;
            const corner = y && x >= channels ? data[start + x - stride - channels] : 0;
            let add = 0;
            if (filter === 1) add = left;
            else if (filter === 2) add = up;
            else if (filter === 3) add = (left + up) >> 1;
            else if (filter === 4) {
                const p = left + up - corner;
                const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
                add = a <= b && a <= c ? left : b <= c ? up : corner;
            }
            data[start + x] = (line[x] + add) & 255;
        }
    }
    return { width, height, channels, data };
}

/** A channel this far off is a change; less is how edges get smoothed */
const PIXEL_TOLERANCE = 8;
/** Fewer changed pixels than this is not a changed picture */
const PIXELS_ALLOWED = 20;

/**
 * @param {Buffer} one - PNG
 * @param {Buffer} two - PNG
 * @returns {{changed: boolean, pixels: number}} Byte-equal files are not decoded
 */
export function pictureDiff(one, two) {
    if (one.equals(two)) return { changed: false, pixels: 0 };
    const [a, b] = [decodePng(one), decodePng(two)];
    if (a.width !== b.width || a.height !== b.height) return { changed: true, pixels: a.width * a.height };
    let pixels = 0;
    for (let i = 0; i < a.width * a.height; i++) {
        for (let channel = 0; channel < 3; channel++) {
            const off = Math.abs(a.data[i * a.channels + channel] - b.data[i * b.channels + channel]);
            if (off > PIXEL_TOLERANCE) {
                pixels++;
                break;
            }
        }
    }
    return { changed: pixels >= PIXELS_ALLOWED, pixels };
}

const escape = (value) =>
    String(value).replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );

const STYLE = `body{background:#14151f;color:#e6e6ee;font:14px/1.4 system-ui,sans-serif;margin:16px}
h1{font-size:19px;margin:0 0 4px}h2{font-size:16px;margin:24px 0 8px;border-bottom:1px solid #444}
h3{font-size:14px;margin:16px 0 4px}.red{color:#ff6b6b}.warn{color:#ffc14d}.dim{color:#9a9ab0}
table{border-collapse:collapse}td,th{border:1px solid #33354a;padding:4px;vertical-align:top;text-align:left}
tr.failed td{background:#4a1c24}.shot{position:relative;display:inline-block}.shot img{display:block;max-width:360px;height:auto}
.box{position:absolute;outline:2px solid #ff3b3b;background:rgba(255,59,59,.12);min-width:4px;min-height:4px}
#filters{position:sticky;top:0;background:#14151f;padding:6px 0;z-index:2}`;

const SCRIPT = `const $=(s)=>[...document.querySelectorAll(s)];
function apply(){const newOnly=document.getElementById('f-new').checked,folder=document.getElementById('f-folder').value,
phone=document.getElementById('f-phone').checked,ff=document.getElementById('f-firefox').checked;
$('section.scene').forEach(s=>s.hidden=(newOnly&&!s.dataset.new)||(folder&&s.dataset.folder!==folder));
$('[data-engine]').forEach(c=>c.hidden=(phone&&!c.dataset.touch)||(ff&&c.dataset.engine!=='firefox'))}
$('#filters input,#filters select').forEach(i=>i.addEventListener('change',apply));`;

/** A picture with a red box on each flag it was measured with */
function shot(picture, view, rows) {
    if (!picture) return '<span class="dim">no picture</span>';
    const boxes = rows
        .filter((row) => row.box)
        .map(({ box, check, by }) => {
            const percent = (value, of) => `${Math.max(0, Math.min(100, (value / of) * 100)).toFixed(2)}%`;
            return `<i class="box" title="${escape(`${check} by ${by}`)}" style="left:${percent(box.x, view.width)};top:${percent(box.y, view.height)};width:${percent(box.w, view.width)};height:${percent(box.h, view.height)}"></i>`;
        });
    return `<a class="shot" href="${escape(picture)}"><img src="${escape(picture)}" loading="lazy" alt="">${boxes.join('')}</a>`;
}

/** One line a flag: what, by how much, on which part, and in which browsers and screens */
function flagLine({ row, places, uncompared }, cls, prefix = '') {
    const where = `${places.join(', ')}${uncompared.length ? ` (nothing to compare with: ${uncompared.join(', ')})` : ''}`;
    return `<li class="${cls}">${prefix}<b>${escape(row.check)}</b> ${escape(row.side ?? '')} by ${escape(row.by)} px: "${escape(row.text ?? '')}" <span class="dim">${escape(row.path)}</span> [${escape(where)}]</li>`;
}

/** New and gone flags in the open; the ones both builds have, or that are known, folded away under them */
function flagList(loud, quiet) {
    const folded = quiet.length
        ? `<details class="dim"><summary>${quiet.length} notes as before or known</summary><ul>${quiet.join('')}</ul></details>`
        : '';
    return `<ul>${loud.join('')}</ul>${folded}`;
}

/**
 * The pictures of one scene, before above after. `phases` of a cell are the looks taken of it (`open`, a step's name,
 * `reopen`); the open one is always shown, another only when it holds a change or a new flag.
 */
function sceneSection(scene, { loud, quiet }, isNew) {
    const phases = [...new Set(scene.cells.flatMap((cell) => cell.phases.map((phase) => phase.name)))];
    const shown = phases.filter(
        (name) =>
            name === 'open' ||
            scene.cells.some((cell) => cell.phases.some((p) => p.name === name && (p.changed || p.boxes.length)))
    );
    const head = scene.cells
        .map(
            (cell) =>
                `<th data-engine="${escape(cell.engine)}"${cell.view.touch ? ' data-touch="1"' : ''}>${escape(cell.engine)} ${escape(cell.view.name)}</th>`
        )
        .join('');
    const row = (label, pick) =>
        `<tr><th>${escape(label)}</th>${scene.cells
            .map(
                (cell) =>
                    `<td data-engine="${escape(cell.engine)}"${cell.view.touch ? ' data-touch="1"' : ''}>${pick(cell)}</td>`
            )
            .join('')}</tr>`;
    const rows = shown.flatMap((name) => {
        const of = (cell) => cell.phases.find((phase) => phase.name === name);
        const label = name === 'open' ? '' : ` (${name})`;
        return [
            row(`before${label}`, (cell) => shot(of(cell)?.before, cell.view, [])),
            row(
                `after${label}`,
                (cell) =>
                    `${shot(of(cell)?.after, cell.view, of(cell)?.boxes ?? [])}${of(cell)?.changed ? '<div class="warn">changed</div>' : ''}`
            ),
        ];
    });
    return `<section class="scene" data-folder="${escape(scene.folder)}"${isNew ? ' data-new="1"' : ''}><h3>${escape(scene.id)}</h3>${flagList(loud, quiet)}<table><tr><th></th>${head}</tr>${rows.join('')}</table></section>`;
}

/**
 * @param {Object} model
 * @param {string} model.current - What "after" is
 * @param {string} model.other - What "before" is
 * @param {Object} model.flags - From `sortFlags`
 * @param {Array<{id: string, folder: string, cells: Object[]}>} model.scenes - Cells are
 *   `{engine, view, phases: [{name, before, after, changed, boxes}]}`; pictures are paths beside the sheet
 * @param {Array<{scene: string, where: string, reason: string}>} model.failures
 * @param {Object} model.coverage - From `coverage()`
 * @param {string[]} [model.warnings]
 * @param {string[]} [model.notes]
 * @returns {string} The whole document
 */
export function renderSheet(model) {
    const { flags, scenes, failures, coverage, warnings = [], notes = [] } = model;
    const bySceneId = (list) => {
        const out = new Map();
        for (const flag of list) {
            const id = flag.row.scene;
            if (!out.has(id)) out.set(id, []);
            out.get(id).push(flag);
        }
        return out;
    };
    const fresh = bySceneId(flags.fresh);
    const gone = bySceneId(flags.gone);
    const same = bySceneId(flags.same);
    const known = bySceneId(flags.known);
    const listed = (map, id, cls, prefix) => (map.get(id) ?? []).map((flag) => flagLine(flag, cls, prefix));
    const lines = (id) => ({
        loud: [...listed(fresh, id, 'red'), ...listed(gone, id, 'warn', 'gone: ')],
        quiet: [...listed(same, id, 'dim', 'as before: '), ...listed(known, id, 'dim', 'known: ')],
    });
    const changed = (scene) => scene.cells.some((cell) => cell.phases.some((phase) => phase.changed));
    const first = scenes.filter((scene) => fresh.has(scene.id));
    const second = scenes.filter((scene) => !fresh.has(scene.id) && (changed(scene) || gone.has(scene.id)));
    const rest = scenes.filter((scene) => !fresh.has(scene.id) && !second.includes(scene));
    const folders = [...new Set(scenes.map((scene) => scene.folder))].sort();
    const unchecked = coverage.unchecked.length
        ? `<details><summary class="warn">not checked: ${coverage.unchecked.length} panels</summary><p>${coverage.unchecked.map(escape).join(', ')}</p></details>`
        : '';
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Replay lab</title><style>${STYLE}</style></head><body>
<h1>Replay lab: ${escape(coverage.summary)}</h1>
<p class="warn">${PROOF.map(escape).join('<br>')}</p>
<p>${escape(model.other)} (before) vs ${escape(model.current)} (after). <b class="red">Worth a look: ${flags.fresh.length} new</b>, ${flags.gone.length} gone, ${flags.same.length} as before, ${flags.known.length} known. Scenes not looked at in full: ${new Set(failures.map((f) => f.scene)).size}.</p>
<p class="dim">A note points at a picture. This does not replace the in-game check before landing.</p>
${warnings.map((text) => `<p class="warn">${escape(text)}</p>`).join('')}
${unchecked}
${notes.length ? `<details><summary>about this run (${notes.length})</summary><ul>${notes.map((n) => `<li>${escape(n)}</li>`).join('')}</ul></details>` : ''}
<div id="filters"><label><input type="checkbox" id="f-new"> new only</label> <select id="f-folder"><option value="">all folders</option>${folders.map((f) => `<option>${escape(f)}</option>`).join('')}</select> <label><input type="checkbox" id="f-phone"> phone</label> <label><input type="checkbox" id="f-firefox"> firefox</label></div>
${
    failures.length
        ? `<h2 class="red">Not opened, or stopped on the way: not looked at</h2><table><tr><th>scene</th><th>where</th><th>why</th></tr>${failures.map((f) => `<tr class="failed"><td>${escape(f.scene)}</td><td>${escape(f.where)}</td><td>${escape(f.reason)}</td></tr>`).join('')}</table>`
        : ''
}
<h2>Worth a look, new here (${first.length} scenes)</h2>${first.map((s) => sceneSection(s, lines(s.id), true)).join('') || '<p class="dim">none</p>'}
<h2>Changed pictures and notes gone (${second.length} scenes)</h2>${second.map((s) => sceneSection(s, lines(s.id), false)).join('') || '<p class="dim">none</p>'}
<details><summary>The rest (${rest.length} scenes)</summary>${rest.map((s) => sceneSection(s, lines(s.id), false)).join('')}</details>
<script>${SCRIPT}</script></body></html>
`;
}
