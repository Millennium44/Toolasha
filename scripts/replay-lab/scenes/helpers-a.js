/**
 * What the R4a scene files share. A scene is plain data plus two kinds of Node functions:
 *
 *     {id, folder, panels, inputs, expect, open(open), steps: [{name, run(open), expect}]}
 *
 * `inputs` is JSON: `{size, settings?, records?, body?, login?, addItems?, messages?, seed?, firstRun?}`. `open` is the
 * handle `openScene` returns (R5 may call `open.run`, `open.send`, `open.picture`). `expect` states what only this
 * state can show: `{root, minText, marks, read?}`. `root` is the CSS selector of the panel, `marks` are strings that
 * must be in its text, `read` names a page reading added to that text (`chart`, `checked`, `fonts`, `labels`). A scene whose root is
 * missing, already there before `open`, short of `minText` or short of a mark is not covered.
 *
 * Nothing here imports from src or Node, and nothing passed to `open.run` closes over anything.
 */
import { buildLogin } from '../data/login.js';
import { seeds } from '../data/history.js';
import { buildPrices } from '../data/prices.js';
import { LONGEST_KNOWN_ITEM } from '../data/items.js';
import { CHARACTER_ID, DAY_MS, iso, SCENE_NOW, SIZES } from '../data/scene.js';

export { CHARACTER_ID, DAY_MS, iso, LONGEST_KNOWN_ITEM, SCENE_NOW, SIZES };

export const LONG_ITEM_NAME = 'Grandmaster Cheesesmithing Charm';

/**
 * @param {Object} scene - A scene of these files
 * @param {Object} gameData - `init_client_data`
 * @returns {Object} What `openScene` takes
 */
export function toLabScene(scene, gameData, { sprite = 'items_sprite.svg' } = {}) {
    const { size, settings = {}, records = {}, body, login: over = {}, addItems = [], seed, firstRun } = scene.inputs;
    const login = { ...buildLogin(size, { gameData }), ...over };
    if (addItems.length) login.characterItems = [...login.characterItems, ...addItems];
    // Every skill of a `huge` character is at the level cap, where Remaining XP has nothing to draw and says it
    // failed to start. Milking, the one skill the page's navigation names, is left short of the cap.
    if (size === 'huge') {
        login.characterSkills = login.characterSkills.map((row) =>
            row.skillHrid === '/skills/milking' ? { ...row, level: 100, experience: 10_000_000 } : row
        );
    }
    const stored = {};
    for (const { store, key, value } of seeds(size)) (stored[store] ??= {})[key] = value;
    for (const [store, values] of Object.entries(records)) Object.assign((stored[store] ??= {}), values);
    return {
        id: scene.id,
        now: SCENE_NOW,
        gameData,
        login,
        prices: buildPrices(size, { gameData }),
        // A table that opens itself over the panel under test; its own scenes turn it back on
        settings: { market_overbidPanel: false, ...settings },
        records: stored,
        // The game's page has its item sheet on it, which is where the script learns the address for its icons
        body: `${body ?? ''}<svg style="display:none"><use href="/static/media/items_sprite.svg#coin"></use></svg>`.replaceAll(
            'items_sprite.svg',
            sprite
        ),
        seed,
        firstRun,
    };
}

/** The character panel's Inventory tab, as much of it as the custom tabs read: a strip and one category of tiles */
export const inventoryPage = (items) => {
    const tile = ([name, id, count, level]) =>
        `<div class="Item_itemContainer__lab"><div><div class="Item_item__lab" style="width:60px;height:60px;position:relative;background:#2f3057">` +
        `<svg aria-label="${name}" width="40" height="40"><use href="/static/media/items_sprite.svg#${id}"></use></svg>` +
        (level ? `<div class="Item_enhancementLevel__lab">+${level}</div>` : '') +
        `<div class="Item_count__lab">${count}</div></div></div></div>`;
    return (
        '<div class="GamePage_characterManagementPanel__lab" style="position:fixed;left:12px;top:100px;width:min(380px,95vw);height:600px;overflow:auto;background:#1e1f3a">' +
        '<div class="CharacterManagement_characterManagement__lab"><div class="CharacterManagement_tabsComponentContainer__lab">' +
        '<div class="TabsComponent_tabsComponent__lab">' +
        '<div class="TabsComponent_tabsContainer__lab"><div role="tablist" style="display:flex">' +
        '<button role="tab" class="MuiTab-root" aria-selected="true"><span class="TabsComponent_badge__lab">Inventory</span></button>' +
        '<button role="tab" class="MuiTab-root" aria-selected="false"><span class="TabsComponent_badge__lab">Equipment</span></button></div></div>' +
        '<div class="TabsComponent_tabPanelsContainer__lab"><div class="TabPanel_tabPanel__lab">' +
        '<div class="Inventory_items__lab"><div><div class="Inventory_label__lab"><span class="Inventory_categoryButton__lab">Resources</span></div>' +
        `<div class="Inventory_itemGrid__lab" style="display:flex;flex-wrap:wrap;gap:4px">${items.map(tile).join('')}</div>` +
        '</div></div></div></div></div></div></div></div>'
    );
};

export const TILES = [
    ['Milk', 'milk', '98K', 0],
    ['Cheese', 'cheese', '300', 0],
    ['Cheese Sword', 'cheese_sword', '1', 10],
];

/** The script reads parts of the game's page as they are put on it: put one back once the features are running */
export const remount = (selector) => async (open) => {
    await rest(open, 500);
    await open.run((selector) => {
        const node = document.querySelector(selector);
        node.parentElement.prepend(node);
    }, selector);
    await rest(open, 1500);
};

/** One inventory row as the login carries it */
export function itemRow(id, itemHrid, count, { level = 0, location = 'inventory' } = {}) {
    const place = `/item_locations/${location}`;
    return {
        id,
        characterID: CHARACTER_ID,
        itemLocationHrid: place,
        itemHrid,
        enhancementLevel: level,
        count,
        offlineCount: 0,
        hash: `${CHARACTER_ID}::${place}::${itemHrid}::${level}`,
        createdAt: iso(SCENE_NOW - DAY_MS),
        updatedAt: iso(SCENE_NOW - DAY_MS),
    };
}

/** One market listing row, the captured shape of src/__fixtures__/wire/market.js */
export function listing(n, extra = {}) {
    return {
        id: 900500 + n,
        characterID: CHARACTER_ID,
        status: '/market_listing_status/active',
        isSell: true,
        itemHrid: '/items/cheese',
        enhancementLevel: 0,
        orderQuantity: 10,
        filledQuantity: 0,
        price: 584,
        coinsAvailable: 0,
        taxTaken: 0,
        unclaimedItemCount: 0,
        unclaimedCoinCount: 0,
        createdTimestamp: iso(SCENE_NOW - n * DAY_MS),
        expirationTimestamp: iso(SCENE_NOW + 20 * DAY_MS),
        ...extra,
    };
}

/** Wait in the page for something that takes real time (the page's clock stands still, its timers run) */
export const rest = (open, ms = 700) => open.run((wait) => new Promise((done) => setTimeout(done, wait)), ms);

/** `open()` for a panel the command palette offers */
export const command =
    (name, ms = 900) =>
    async (open) => {
        const found = await open.run(async (wanted) => {
            const one = window.Toolasha.Utils.commandRegistry.registeredCommands().find((c) => c.name === wanted);
            if (!one) return false;
            await one.run();
            return true;
        }, name);
        if (!found) throw new Error(`no command ${name}`);
        await rest(open, ms);
    };

/** A press on the first visible element that matches, optionally by its text */
export async function press(open, selector, text = null, ms = 700) {
    const pressed = await open.run(
        (css, words) => {
            const found = [...document.querySelectorAll(css)].find(
                (el) => el.checkVisibility() && (words === null || el.textContent.trim() === words)
            );
            found?.click();
            return Boolean(found);
        },
        selector,
        text
    );
    if (!pressed) throw new Error(`nothing to press: ${selector}${text ? ` "${text}"` : ''}`);
    await rest(open, ms);
}

/** Typing into a field the way the script hears it */
export async function type(open, selector, value, ms = 700) {
    const typed = await open.run(
        (css, text) => {
            const field = [...document.querySelectorAll(css)].find((el) => el.checkVisibility());
            if (!field) return false;
            field.focus();
            field.value = text;
            field.dispatchEvent(new Event('input', { bubbles: true }));
            field.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        },
        selector,
        value
    );
    if (!typed) throw new Error(`no field: ${selector}`);
    await rest(open, ms);
}

/**
 * Runs in the page: what the panel shows now.
 * @returns {{found: boolean, width: number, height: number, text: string}}
 */
export function readPanel(root, read) {
    const el = [...document.querySelectorAll(root)].find(
        (one) => one.checkVisibility() && one.getBoundingClientRect().width > 0
    );
    if (!el) return { found: false, width: 0, height: 0, text: '' };
    const box = el.getBoundingClientRect();
    // A list's choices are read by name: Firefox leaves them out of innerText
    let text = [el.innerText, ...[...el.querySelectorAll('option')].map((one) => one.textContent)].join('\n');
    if (read === 'chart') {
        // A canvas has no text: what it was given to draw, with the points it drew
        for (const chart of Object.values(window.Chart.instances)) {
            const sets = chart.data.datasets.map((set, i) => {
                const drawn = chart.getDatasetMeta(i).data.filter((p) => Number.isFinite(p.y)).length;
                const top = Math.max(...set.data.map((p) => Number(p?.y ?? p) || 0));
                return `${set.label}: ${drawn} points, top ${top}`;
            });
            text += `\n${sets.join('\n')}`;
        }
    }
    if (read === 'labels') {
        const named = [...el.querySelectorAll('[title], [aria-label], [placeholder], use')].map(
            (one) =>
                one.getAttribute('aria-label') ||
                one.getAttribute('title') ||
                one.getAttribute('placeholder') ||
                one.getAttribute('href')?.split('#')[1]
        );
        text += `\n${named.join(' ')}`;
    }
    if (read === 'checked') {
        const ticked = [...el.querySelectorAll('input[type="checkbox"]:checked')].map((box) =>
            box.parentElement.textContent.trim()
        );
        text += `\nticked ${ticked.length}: ${ticked.join(' | ')}`;
    }
    if (read === 'fonts') {
        const sizes = new Set([el, ...el.querySelectorAll('*')].map((one) => getComputedStyle(one).fontSize));
        text += `\nfont sizes ${[...sizes].sort().join(' ')} zoom ${getComputedStyle(el).zoom}`;
    }
    return {
        found: true,
        width: Math.round(box.width),
        height: Math.round(box.height),
        text: text.replace(/\s+/g, ' ').trim(),
    };
}

/**
 * @param {{found: boolean, text: string}} seen - From `readPanel`
 * @param {Object} expect - `{root, minText, marks}`
 * @returns {string[]} Why the panel does not count; empty when it does
 */
export function shortfall(seen, expect) {
    if (!seen.found) return [`no visible panel at ${expect.root}`];
    const wrong = [];
    if (seen.text.length < expect.minText) wrong.push(`${seen.text.length} letters of ${expect.minText}`);
    for (const mark of expect.marks) if (!seen.text.includes(mark)) wrong.push(`no "${mark}"`);
    return wrong;
}

/**
 * The scenes of one panel, one per state it can tell apart.
 * @param {Object} shared - `{folder, panel, name, root, open, read?, inputs?, steps?, unsettled?, standing?, asks?}`
 * @param {Object} states - `{size: {marks, minText, inputs?, open?, steps?, root?}}`
 */
export function family(shared, states) {
    const { folder, panel, name, root, read, inputs: base = {}, open, steps = [], ...flags } = shared;
    return Object.entries(states).map(([size, state]) => ({
        id: `${folder}/${name}-${size}`,
        group: `${folder}/${name}`,
        folder,
        panels: [panel],
        inputs: { size, ...base, ...state.inputs, settings: { ...base.settings, ...state.inputs?.settings } },
        ...flags,
        open: state.open ?? open,
        expect: { root: state.root ?? root, minText: state.minText, marks: state.marks, read },
        steps: state.steps ?? steps,
    }));
}
