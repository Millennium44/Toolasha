/**
 * Advisory audit: do the NAMES Toolasha relies on still exist?
 *
 * A game patch that renames something breaks Toolasha without an error: a CSS-module class prefix that no longer
 * exists matches nothing, a setting key nothing declares reads as undefined, a listener for a message nobody sends
 * never fires. This compares four kinds of names with what actually exists:
 *
 *   1. Game classes   `Component_name` prefixes used in src vs the classes in the game's JS and CSS
 *   2. Setting keys   keys read in src vs settings-schema.js, and declared keys nothing reads
 *   3. Element ids    ids src looks up vs ids src creates or the game's files contain
 *   4. Events         websocket message types, internal events and custom DOM events src listens for vs senders
 *
 * Usage (NOT part of gates/CI; always exits 0 unless the script itself fails):
 *   node scripts/audit-game-names.mjs --bundle <main.chunk.js>   # + the chunks/CSS its index.html names, if beside it
 *   node scripts/audit-game-names.mjs --game-dir <dir>           # every .js/.css/.html in a folder
 *   node scripts/audit-game-names.mjs --fetch                    # test.milkywayidle.com only, cached in .cache/
 *   --all    also print findings the ALLOWLIST below hides
 *
 * Method: src files are parsed with acorn so comments are never read and only string literals, template literals
 * and call arguments count. The game side is text-matched, except the websocket handler table, which reuses
 * audit-game-handlers.mjs. See the limits printed at the foot of the report.
 *
 * hrids (`/items/...`) are not checked: the game's item, action and buff tables are not in its JS bundle (they
 * arrive in `init_client_data`), and the repo's fixtures hold only the few rows each test needs.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
    parse,
    eachChild,
    parseGameHandlers,
    collectSharedStringConsts,
    fetchGamePage,
    cachedDownload,
    CACHE_DIR,
} from './audit-game-handlers.mjs';

/**
 * Findings that were read in the code and are fine. Each entry needs a one-line reason. Keys are
 * `<section>:<name>`; sections are class, setting-undeclared, setting-unread, id, ws-type, event, dom-event.
 * Only add what was verified by reading the code; a real bug stays out so it keeps printing.
 */
export const ALLOWLIST = {
    // classes: strings that are not (or deliberately not exactly) a game class
    'class:ChatMessage_username': 'old spelling kept beside the new one in a selector list (dungeon-tracker.js)',
    'class:Collection_collections': 'old spelling kept in case it returns (collection-navigation.js comment)',
    'class:GuildPanel_inProgressContent': 'one of several guessed names tried in turn (guild-trials-scrape.js)',
    'class:ScrollPlanner_menu': 'OBSERVER_NAME, the first argument of domObserver.onClass: a watcher name',
    'class:Toolasha_customPriceOverrides': 'a storage key (custom-price-overrides.js, sync-ownership.js)',
    'class:Toolasha_marketAPI': 'a storage key prefix (sync-ownership.js, sync-payload.js)',
    // classes used as `[class*="..."]` partial matches on purpose
    'class-prefix:Collection_tooltip': 'partial match in a [class*=] selector (tooltip-prices.js)',
    'class-prefix:GuildPanel_tile': 'partial match in a [class*=] selector, excluding tileSummary (guild)',
    'class-prefix:SkillActionDetail_enhancing': 'partial match in a [class*=] selector (enhancement-item-selector.js)',
    'class-prefix:SkillActionDetail_essence': 'partial match in a [class*=] selector (alchemy-profit.js)',
    'class-prefix:SkillActionDetail_rare': 'partial match in a [class*=] selector (alchemy-profit.js)',
    'class-prefix:TabsComponent_tab': 'partial match in a [class*=] selector next to [role=tab] (guild)',
    // settings with a dedicated control that stores its value elsewhere
    'setting-unread:profitCalc_pricingSideBuy':
        'type pricingSide: writes the pricing-mode settings (pricing-side-select.js)',
    'setting-unread:profitCalc_pricingSideSell':
        'type pricingSide: writes the pricing-mode settings (pricing-side-select.js)',
    'setting-unread:profitCalc_customPriceOverrides': 'own type; stored under Toolasha_customPriceOverrides',
    // ids
    'id-file:src/features/combat/combat-sim-integration.js': 'runs on the external simulator page, not the game',
    'id:cost-details-merged': 'built as cost-details-${session.id}; the merged session has id "merged"',
    'id:mwi-wipe-': 'built as ${eventId}-body from `mwi-wipe-${wi}` (combat-sim-ui.js)',
};

const SETTING_METHODS = new Set([
    'getSetting',
    'getSettingValue',
    'isFeatureEnabled',
    'onSettingChange',
    'setSetting',
    'setSettingValue',
]);
const WS_OBJECTS = new Set(['webSocketHook', 'wsHook']);
const EMITTER_OBJECTS = new Set(['dataManager', 'marketAPI', 'connectionState', 'connectionStateRef']);
const SELECTOR_METHODS = new Set(['querySelector', 'querySelectorAll', 'closest', 'matches']);
/** Files whose mention of a key does not count as reading it. */
const NOT_READERS = /(^|\/)(settings-schema|setting-presets)\.js$/;
const HOLE = '\u0000';

/** DOM events that need no sender in src (the browser or the game sends them). */
const STANDARD_DOM_EVENTS = new Set(
    (
        'click dblclick contextmenu auxclick mousedown mouseup mousemove mouseenter mouseleave mouseover mouseout ' +
        'pointerdown pointerup pointermove pointerenter pointerleave pointerover pointerout pointercancel ' +
        'gotpointercapture lostpointercapture touchstart touchend touchmove touchcancel wheel scroll scrollend ' +
        'keydown keyup keypress input change beforeinput submit reset invalid select focus blur focusin focusout ' +
        'drag dragstart dragend dragenter dragleave dragover drop copy cut paste resize load unload beforeunload ' +
        'pagehide pageshow visibilitychange DOMContentLoaded readystatechange error abort message open close ' +
        'storage online offline popstate hashchange toggle animationstart animationend animationiteration ' +
        'transitionend transitionstart transitionrun transitioncancel unhandledrejection messageerror ' +
        'fullscreenchange selectionchange compositionstart compositionend compositionupdate canplay loadeddata ' +
        'loadedmetadata play pause ended timeupdate durationchange volumechange'
    ).split(' ')
);

const rel = (p) => p.split(path.sep).join('/');
const sortedList = (m) => [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
const push = (map, key, site) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(site);
};

/**
 * Static text of an expression with `HOLE` where the value is not known; null when it is no string at all.
 * @param {Object} n - AST node
 * @param {Map<string,string>} consts
 * @returns {string|null}
 */
function staticText(n, consts) {
    if (!n) return null;
    if (n.type === 'Literal') return typeof n.value === 'string' ? n.value : null;
    if (n.type === 'TemplateLiteral') {
        let s = '';
        n.quasis.forEach((q, i) => {
            s += q.value.cooked ?? q.value.raw;
            if (i < n.quasis.length - 1) s += HOLE;
        });
        return s;
    }
    if (n.type === 'Identifier') return consts.get(n.name) ?? null;
    if (n.type === 'BinaryExpression' && n.operator === '+') {
        const l = staticText(n.left, consts);
        const r = staticText(n.right, consts);
        if (l === null && r === null) return null;
        return (l ?? HOLE) + (r ?? HOLE);
    }
    return null;
}

/** Tokens that look like a CSS-module `Component_name` class prefix. */
const CLASS_TOKEN = /(?<![A-Za-z0-9_/-])([A-Z][a-z][A-Za-z0-9]*_[a-z][A-Za-z0-9]*)(?=_{0,2}(?:$|[^A-Za-z0-9_-]))/g;

/** The leading name of a dynamic id token: `foo-${x}` -> prefix `foo-`. */
function idToken(raw) {
    const cut = raw.indexOf(HOLE);
    return cut < 0 ? { id: raw, prefix: false } : { id: raw.slice(0, cut), prefix: true };
}

/**
 * Everything one source file says about names.
 * @param {string} src
 * @param {string} file
 * @param {Map<string,string>} [sharedConsts] - String constants of other files (imports)
 */
export function scanSource(src, file, sharedConsts = new Map()) {
    const ast = parse(src, true);
    const local = new Map();
    const ambiguous = new Set();
    const collect = (n) => {
        if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init) {
            const v = n.init.type === 'Literal' && typeof n.init.value === 'string' ? n.init.value : null;
            if (v !== null) {
                if (local.has(n.id.name) && local.get(n.id.name) !== v) ambiguous.add(n.id.name);
                local.set(n.id.name, v);
            }
        }
        eachChild(n, collect);
    };
    collect(ast);
    for (const a of ambiguous) local.delete(a);
    const consts = new Map(sharedConsts);
    for (const [k, v] of local) consts.set(k, v);

    const f = {
        file,
        classes: new Map(), // token -> sites
        settingUses: [], // {method, key, site}
        settingUnresolved: 0,
        strings: new Set(), // every static string, for "is this key mentioned anywhere"
        plainStrings: new Set(), // strings that are not a lookup argument: an id passed to a helper or a constant
        features: new Map(), // feature toggle key -> settingKey, from objects like `{ enabled, settingKey }`
        idLookups: [], // {id, prefix, site}
        idUnresolved: 0,
        created: { exact: new Set(), prefixes: new Set() },
        wsListens: [], // {type, site}
        wsUnresolved: 0,
        emitterListens: [], // {object, event, site}
        emitterUnresolved: 0,
        emits: new Set(),
        emitsUnresolved: 0,
        domListens: [], // {name, site}
        domDispatches: new Set(),
        domUnresolved: 0,
    };
    const site = (n) => `${file}:${n.loc.start.line}`;
    const create = (text) => {
        if (text === null || text === undefined) return;
        const { id, prefix } = idToken(text);
        if (!id) return;
        (prefix ? f.created.prefixes : f.created.exact).add(id);
    };

    // `domObserver.onClass(name, classNames, cb)` and `onReady(name, cb)`: the first argument names the watcher.
    // `getElementById(x)`: the argument is a lookup, not evidence that x exists.
    const observerNames = new Set();
    const lookupArgs = new Set();

    const addLeaf = (text, n) => {
        if (!text) return;
        const clean = text.replaceAll(HOLE, ' ');
        f.strings.add(clean.trim());
        if (!lookupArgs.has(n)) f.plainStrings.add(clean.trim());
        if (observerNames.has(n)) return;
        for (const m of clean.matchAll(CLASS_TOKEN)) push(f.classes, m[1], site(n));
    };

    const addLookup = (text, n) => {
        const noAttr = text.replace(/\[[^\]]*\]/g, '');
        for (const m of noAttr.matchAll(/#([A-Za-z_][\w\u0000-]*)/g)) {
            const t = idToken(m[1]);
            if (t.id) f.idLookups.push({ ...t, site: site(n) });
        }
    };

    const visit = (n) => {
        switch (n.type) {
            case 'Literal':
                if (typeof n.value === 'string') {
                    addLeaf(n.value, n);
                    for (const m of n.value.matchAll(/\bid\s*=\s*["']?([A-Za-z_][\w-]*)/g)) create(m[1]);
                }
                break;
            case 'TemplateLiteral': {
                n.quasis.forEach((q) => addLeaf(q.value.cooked ?? q.value.raw, q));
                const text = staticText(n, consts);
                for (const m of text.matchAll(/\bid\s*=\s*["']?([A-Za-z_][\w\u0000-]*)/g)) create(m[1]);
                break;
            }
            case 'BinaryExpression':
                if (n.operator === '+') {
                    const text = staticText(n, consts);
                    if (text) for (const m of text.matchAll(/\bid\s*=\s*["']?([A-Za-z_][\w\u0000-]*)/g)) create(m[1]);
                }
                break;
            case 'AssignmentExpression':
                if (n.left.type === 'MemberExpression' && !n.left.computed && n.left.property.name === 'id') {
                    create(staticText(n.right, consts));
                }
                break;
            case 'Property':
                if (!n.computed && n.value.type === 'ObjectExpression') {
                    const prop = (k) =>
                        n.value.properties.find(
                            (p) => p.type === 'Property' && !p.computed && (p.key.name ?? p.key.value) === k
                        );
                    const sk = prop('settingKey');
                    if (sk?.value.type === 'Literal' && typeof sk.value.value === 'string' && prop('enabled')) {
                        f.features.set(n.key.name ?? String(n.key.value), {
                            settingKey: sk.value.value,
                            site: site(sk),
                        });
                    }
                }
                if (
                    !n.computed &&
                    ((n.key.type === 'Identifier' && n.key.name === 'id') ||
                        (n.key.type === 'Literal' && n.key.value === 'id'))
                ) {
                    create(staticText(n.value, consts));
                }
                break;
            case 'NewExpression':
                if (n.callee.type === 'Identifier' && (n.callee.name === 'CustomEvent' || n.callee.name === 'Event')) {
                    const t = staticText(n.arguments[0], consts);
                    if (t && !t.includes(HOLE)) f.domDispatches.add(t);
                    else f.domUnresolved++;
                }
                break;
            case 'CallExpression': {
                const c = n.callee;
                if (c.type === 'MemberExpression' && !c.computed && c.property.type === 'Identifier') {
                    const name = c.property.name;
                    const obj = c.object.type === 'Identifier' ? c.object.name : (c.object.property?.name ?? '');
                    const a0 = n.arguments[0];
                    const t0 = staticText(a0, consts);
                    if ((name === 'onClass' || name === 'onReady') && a0?.type === 'Literal') observerNames.add(a0);
                    if (name === 'getElementById' && a0?.type === 'Literal') lookupArgs.add(a0);
                    if (name === 'addStyles' && n.arguments[1]) create(staticText(n.arguments[1], consts));
                    if (SETTING_METHODS.has(name)) {
                        if (t0 && !t0.includes(HOLE)) f.settingUses.push({ method: name, key: t0, site: site(n) });
                        else f.settingUnresolved++;
                    }
                    if (name === 'getElementById') {
                        if (t0 && t0 !== HOLE) f.idLookups.push({ ...idToken(t0), site: site(n) });
                        else f.idUnresolved++;
                    }
                    if (SELECTOR_METHODS.has(name) && t0) addLookup(t0, n);
                    if (name === 'setAttribute' && t0 === 'id') create(staticText(n.arguments[1], consts));
                    if (name === 'on' && WS_OBJECTS.has(obj)) {
                        if (t0 && !t0.includes(HOLE)) f.wsListens.push({ type: t0, site: site(n) });
                        else f.wsUnresolved++;
                    } else if (name === 'on' && EMITTER_OBJECTS.has(obj)) {
                        if (t0 && !t0.includes(HOLE)) f.emitterListens.push({ object: obj, event: t0, site: site(n) });
                        else f.emitterUnresolved++;
                    }
                    if (name === 'emit' || name === 'dispatch') {
                        if (t0 && !t0.includes(HOLE)) f.emits.add(t0);
                        else if (a0 && a0.type !== 'ObjectExpression') f.emitsUnresolved++;
                    }
                    if (name === 'addEventListener') {
                        if (t0 && !t0.includes(HOLE)) f.domListens.push({ name: t0, site: site(n) });
                        else f.domUnresolved++;
                    }
                }
                break;
            }
            default:
        }
        eachChild(n, visit);
    };
    visit(ast);
    return f;
}

/**
 * Index the game's text: CSS-module classes, every short quoted string (for ids), and the websocket handler types.
 * @param {{js?:string[], css?:string[], html?:string[]}} texts
 * @param {Set<string>} [wsTypes] - Handler types, when already parsed
 */
export function indexGame({ js = [], css = [], html = [] }, wsTypes = new Set()) {
    const classes = new Set();
    const strings = new Set();
    for (const t of [...js, ...css, ...html]) {
        for (const m of t.matchAll(/\b([A-Z][A-Za-z0-9]*_[A-Za-z0-9]+)__[A-Za-z0-9_-]{4,6}/g)) classes.add(m[1]);
        for (const m of t.matchAll(/["']([A-Za-z_][\w-]{0,60})["']/g)) strings.add(m[1]);
    }
    for (const t of css) for (const m of t.matchAll(/#([A-Za-z_][\w-]*)/g)) strings.add(m[1]);
    for (const t of html) for (const m of t.matchAll(/\bid=["']?([A-Za-z_][\w-]*)/g)) strings.add(m[1]);
    return { classes, strings, wsTypes };
}

const merge = (maps) => {
    const out = new Map();
    for (const m of maps) for (const [k, v] of m) for (const s of v) push(out, k, s);
    return out;
};

/**
 * Compare the scanned source with the game and the settings schema.
 * @param {ReturnType<typeof scanSource>[]} facts
 * @param {ReturnType<typeof indexGame>} game
 * @param {Set<string>} declared - Setting ids from settings-schema.js
 */
export function analyze(facts, game, declared) {
    const out = {};

    // 1. classes
    const missing = [];
    const prefixOnly = [];
    const gameList = [...game.classes];
    for (const [name, sites] of sortedList(merge(facts.map((f) => f.classes)))) {
        if (game.classes.has(name)) continue;
        const hits = gameList.filter((g) => g.startsWith(name) || g.includes(name));
        if (hits.length) prefixOnly.push({ name, sites, detail: hits.slice(0, 4).join(', ') });
        else missing.push({ name, sites });
    }
    out.classes = { missing, prefixOnly, total: merge(facts.map((f) => f.classes)).size };

    // 2. settings
    const features = new Map();
    for (const f of facts) for (const [k, v] of f.features) features.set(k, v);
    const used = new Map();
    for (const f of facts) {
        for (const u of f.settingUses) {
            // isFeatureEnabled takes a feature toggle key (config.js) or, failing that, a setting id
            if (u.method === 'isFeatureEnabled' && features.has(u.key)) continue;
            push(used, u.key, `${u.site} ${u.method}`);
        }
    }
    const undeclared = sortedList(used)
        .filter(([k]) => !declared.has(k))
        .map(([name, sites]) => ({ name, sites }));
    const mentioned = new Set();
    for (const f of facts) if (!NOT_READERS.test(f.file)) for (const s of f.strings) mentioned.add(s);
    const unread = [...declared]
        .filter((k) => !mentioned.has(k))
        .sort()
        .map((name) => ({ name, sites: [] }));
    // a feature toggle whose settingKey the schema does not declare reads as "legacy setting absent"
    const toggleOrphans = [...features]
        .filter(([, v]) => !declared.has(v.settingKey))
        .map(([k, v]) => ({ name: `${k} -> ${v.settingKey}`, sites: [v.site] }));
    out.settings = {
        undeclared,
        unread,
        toggleOrphans,
        unresolved: facts.reduce((n, f) => n + f.settingUnresolved, 0),
        resolved: used.size,
    };

    // 3. ids
    const exact = new Set();
    const prefixes = new Set();
    for (const f of facts) {
        for (const e of f.created.exact) exact.add(e);
        for (const p of f.created.prefixes) prefixes.add(p);
    }
    const plain = new Set();
    for (const f of facts) for (const s of f.plainStrings) plain.add(s);
    const gameStrings = [...game.strings];
    const idMissing = new Map();
    for (const f of facts) {
        for (const l of f.idLookups) {
            let found;
            if (l.prefix) {
                found =
                    [...exact].some((e) => e.startsWith(l.id)) ||
                    [...prefixes].some((p) => p.startsWith(l.id) || l.id.startsWith(p)) ||
                    gameStrings.some((g) => g.startsWith(l.id));
            } else {
                found =
                    exact.has(l.id) ||
                    plain.has(l.id) ||
                    [...prefixes].some((p) => l.id.startsWith(p)) ||
                    game.strings.has(l.id);
            }
            if (!found) push(idMissing, l.id, l.site);
        }
    }
    out.ids = {
        missing: sortedList(idMissing).map(([name, sites]) => ({ name, sites })),
        unresolved: facts.reduce((n, f) => n + f.idUnresolved, 0),
    };

    // 4. events
    const wsMap = new Map();
    for (const f of facts) for (const l of f.wsListens) push(wsMap, l.type, l.site);
    const emitted = new Set();
    for (const f of facts) for (const e of f.emits) emitted.add(e);
    const wsNoSender = sortedList(wsMap)
        .filter(([t]) => t !== '*' && !game.wsTypes.has(t) && !emitted.has(t))
        .map(([name, sites]) => ({ name, sites }));
    const emitterMap = new Map();
    for (const f of facts) for (const l of f.emitterListens) push(emitterMap, l.event, `${l.site} ${l.object}`);
    const emitterNoSender = sortedList(emitterMap)
        .filter(([e]) => !emitted.has(e))
        .map(([name, sites]) => ({ name, sites }));
    const dispatched = new Set();
    for (const f of facts) for (const d of f.domDispatches) dispatched.add(d);
    const domMap = new Map();
    for (const f of facts) for (const l of f.domListens) push(domMap, l.name, l.site);
    const domNoSender = sortedList(domMap)
        .filter(([e]) => !STANDARD_DOM_EVENTS.has(e) && !dispatched.has(e))
        .map(([name, sites]) => ({ name, sites }));
    out.events = {
        wsNoSender,
        emitterNoSender,
        domNoSender,
        unresolved: facts.reduce(
            (n, f) => n + f.wsUnresolved + f.emitterUnresolved + f.domUnresolved + f.emitsUnresolved,
            0
        ),
        wsListened: wsMap.size,
        gameTypes: game.wsTypes.size,
    };
    return out;
}

/**
 * Drop findings the allowlist covers.
 * @param {ReturnType<typeof analyze>} report
 * @param {Record<string,string>} allowlist - `<section>:<name>` -> reason
 * @returns {{report: ReturnType<typeof analyze>, hidden: number, stale: string[]}}
 */
export function applyAllowlist(report, allowlist = ALLOWLIST) {
    const seen = new Set();
    let hidden = 0;
    const keep = (section) => (item) => {
        const key = `${section}:${item.name}`;
        if (key in allowlist) {
            seen.add(key);
            hidden++;
            return false;
        }
        if (section === 'id' && item.sites.length) {
            const files = item.sites.map((s) => s.slice(0, s.lastIndexOf(':')));
            const fileKeys = files.map((x) => `id-file:${x}`);
            if (fileKeys.every((k) => k in allowlist)) {
                for (const k of fileKeys) seen.add(k);
                hidden++;
                return false;
            }
        }
        return true;
    };
    const out = {
        classes: {
            ...report.classes,
            missing: report.classes.missing.filter(keep('class')),
            prefixOnly: report.classes.prefixOnly.filter(keep('class-prefix')),
        },
        settings: {
            ...report.settings,
            undeclared: report.settings.undeclared.filter(keep('setting-undeclared')),
            unread: report.settings.unread.filter(keep('setting-unread')),
            toggleOrphans: report.settings.toggleOrphans.filter(keep('setting-toggle')),
        },
        ids: { ...report.ids, missing: report.ids.missing.filter(keep('id')) },
        events: {
            ...report.events,
            wsNoSender: report.events.wsNoSender.filter(keep('ws-type')),
            emitterNoSender: report.events.emitterNoSender.filter(keep('event')),
            domNoSender: report.events.domNoSender.filter(keep('dom-event')),
        },
    };
    const stale = Object.keys(allowlist).filter((k) => !seen.has(k));
    return { report: out, hidden, stale };
}

/**
 * @param {ReturnType<typeof analyze>} report
 * @param {{hidden?:number, stale?:string[]}} [extra]
 */
export function formatReport(report, { hidden = 0, stale = [] } = {}) {
    const lines = [];
    const list = (title, items, withDetail = false) => {
        lines.push(`${title} (${items.length})`);
        if (!items.length) lines.push('  (none)');
        for (const i of items) {
            const where = i.sites.length
                ? `  at ${i.sites.slice(0, 3).join(', ')}${i.sites.length > 3 ? ' ...' : ''}`
                : '';
            lines.push(`  ${i.name}${withDetail && i.detail ? `  -> ${i.detail}` : ''}${where}`);
        }
        lines.push('');
    };
    lines.push('== 1. Game classes ==');
    list('Used in src, no game class matches', report.classes.missing);
    list(
        'Used in src, matches only as a prefix of something longer (some are deliberate)',
        report.classes.prefixOnly,
        true
    );
    lines.push('== 2. Setting keys ==');
    list('Read in src, not declared in settings-schema.js', report.settings.undeclared);
    list('Declared, never mentioned outside the schema and presets', report.settings.unread);
    list('Feature toggle (config.js) whose settingKey the schema does not declare', report.settings.toggleOrphans);
    lines.push(
        `  (${report.settings.resolved} keys resolved; ${report.settings.unresolved} calls with a key not resolvable)`
    );
    lines.push('');
    lines.push('== 3. Element ids ==');
    list('Looked up in src, never created in src and not in the game files', report.ids.missing);
    lines.push(`  (${report.ids.unresolved} getElementById calls with a dynamic id not checked)`);
    lines.push('');
    lines.push('== 4. Events ==');
    list('Websocket types listened for: no game handler and nothing in src emits them', report.events.wsNoSender);
    list('dataManager / marketAPI / connectionState events listened for, never emitted', report.events.emitterNoSender);
    list('Custom DOM events listened for, never dispatched in src', report.events.domNoSender);
    lines.push(`  (${report.events.unresolved} listeners, emits or dispatches with a non-literal name not checked)`);
    lines.push('');
    lines.push(`Allowlisted findings hidden: ${hidden}${hidden ? ' (--all shows them)' : ''}`);
    if (stale.length) lines.push(`Allowlist entries that no longer match anything (remove them): ${stale.join(', ')}`);
    lines.push('');
    lines.push(
        'Limits: only string literals, template literals and `+` concatenations are read; a name built from a variable',
        'or looked up through a helper is counted, not checked. Classes: a name used as a plain string anywhere is',
        'taken as a class prefix, so a non-class `Foo_bar` string would be a false finding; the game side is a text',
        'match over its files, so a class built at run time is invisible. Settings: "read" means the key appears as',
        'a string anywhere outside the schema and presets, so a key listed in another table counts as read; keys',
        'held in a same-file or imported top-level string constant are resolved, arrays and computed keys are not.',
        'Ids: created = `.id =`, `id:`, setAttribute and `id="..."` in markup strings; an id built from a prefix',
        'matches by prefix; the game side matches any quoted string, so a common word hides a missing id.',
        'Events: emits are matched by name across ALL emitters (one `emit("x")` anywhere clears a listener for "x");',
        'the websocket side compares with the handler table only, so a message the game sends but does not handle',
        'is reported. hrids are not checked (the game data is not in its bundle).'
    );
    return lines.join('\n');
}

function listSourceFiles(dir) {
    const files = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
            if (ent.name !== '__fixtures__') files.push(...listSourceFiles(p));
        } else if (ent.name.endsWith('.js') && !ent.name.includes('.test.')) files.push(p);
    }
    return files;
}

/** The files an index.html names, found beside it (or the html alone). */
function filesNamedBy(htmlPath) {
    const dir = path.dirname(htmlPath);
    const html = fs.readFileSync(htmlPath, 'utf8');
    const names = [...html.matchAll(/(?:src|href)="\/?static\/(?:js|css)\/([^"]+\.(?:js|css))"/g)].map((m) => m[1]);
    return [htmlPath, ...names.map((n) => path.join(dir, n)).filter((p) => fs.existsSync(p))];
}

async function fetchGameFiles() {
    const { html, rel: mainRel } = await fetchGamePage();
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const htmlPath = path.join(CACHE_DIR, 'index.html');
    fs.writeFileSync(htmlPath, html);
    const rels = new Set([mainRel]);
    for (const m of html.matchAll(/(?:src|href)="\/?(static\/(?:js|css)\/[^"]+\.(?:js|css))"/g)) rels.add(m[1]);
    const files = [htmlPath];
    for (const r of rels) files.push(await cachedDownload(r));
    return files;
}

function readGameFiles(files) {
    const texts = { js: [], css: [], html: [] };
    for (const f of files) {
        const kind = f.endsWith('.css') ? 'css' : f.endsWith('.html') ? 'html' : 'js';
        texts[kind].push(fs.readFileSync(f, 'utf8'));
    }
    return texts;
}

async function main(argv) {
    const arg = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
    const srcDir = arg('--src') ?? 'src';
    let files = null;
    if (arg('--bundle')) {
        const main = arg('--bundle');
        const html = path.join(path.dirname(main), 'index.html');
        files = fs.existsSync(html) ? [...new Set([main, ...filesNamedBy(html)].map((p) => path.resolve(p)))] : [main];
    } else if (arg('--game-dir')) {
        const dir = arg('--game-dir');
        files = fs
            .readdirSync(dir)
            .filter((n) => /\.(js|css|html)$/.test(n))
            .map((n) => path.join(dir, n));
    } else if (argv.includes('--fetch')) {
        files = await fetchGameFiles();
    }
    if (!files) {
        console.log(
            'Usage: node scripts/audit-game-names.mjs (--bundle <main.chunk.js> | --game-dir <dir> | --fetch) [--src <dir>] [--all]'
        );
        return;
    }
    console.log(`Game files: ${files.map((f) => path.basename(f)).join(', ')}`);
    const texts = readGameFiles(files);
    const wsTypes = new Set();
    for (const js of texts.js) {
        try {
            for (const t of parseGameHandlers(js).keys()) wsTypes.add(t);
        } catch (error) {
            console.log(`[skip handler parse] ${error.message}`);
        }
    }
    const game = indexGame(texts, wsTypes);

    const srcFiles = listSourceFiles(srcDir);
    const contents = new Map(srcFiles.map((f) => [f, fs.readFileSync(f, 'utf8')]));
    const shared = collectSharedStringConsts([...contents.values()]);
    const facts = [];
    for (const f of srcFiles) {
        try {
            facts.push(scanSource(contents.get(f), rel(f), shared));
        } catch (error) {
            console.log(`[skip] ${f}: ${error.message}`);
        }
    }
    const schemaPath = path.resolve(srcDir, 'core/settings-schema.js');
    const schema = await import(pathToFileURL(schemaPath).href);
    const declared = new Set(schema.getAllSettingIds());
    console.log(
        `src files: ${facts.length}; game classes: ${game.classes.size}; game message types: ${wsTypes.size}; ` +
            `declared settings: ${declared.size}\n`
    );
    const report = analyze(facts, game, declared);
    const showAll = argv.includes('--all');
    const { report: shown, hidden, stale } = applyAllowlist(report, showAll ? {} : ALLOWLIST);
    console.log(formatReport(shown, { hidden: showAll ? 0 : hidden, stale: showAll ? [] : stale }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main(process.argv.slice(2)).catch((error) => {
        console.log(`[audit-game-names] ${error.message}`);
    });
}
