/**
 * What the second half of the replay lab's scenes share (scenes package R4b).
 *
 * A scene is `{id, folder, size, inputs, panels, expect, open, steps}`:
 *
 * - `inputs(gameData)` returns what `openScene` takes besides the id: `now`, the game data, the login, settings,
 *   prices, stored records and stand-ins. It is built only when asked, so the list of scenes needs no game data.
 * - `open(handle)` takes what `openScene` returned, settles it, opens the panel and throws unless the panel shows what
 *   only this scene's state can show (`expect`). A scene that is not refused is a scene that drew.
 * - `steps` are further `{name, run(handle)}` moves after `open`, each refused the same way.
 *
 * Plain ES module: no `src` import. Node only, as it is the driver's side.
 */
import { buildLogin } from '../data/login.js';
import { buildPrices } from '../data/prices.js';
import { seeds } from '../data/history.js';
import { SCENE_NOW, SIZES } from '../data/scene.js';

export { SCENE_NOW, SIZES };

/**
 * @param {string} size
 * @param {Object} [options] - `settings` over the defaults; `login(login, gameData)` to change it; `records` more
 *   stored values, `{store: {key: value}}`; `history: false` leaves the net worth history out; `body`, `gm`, `undrawn`
 * @returns {(gameData: Object) => Object}
 */
export function inputsFor(size, options = {}) {
    return (gameData) => {
        const built = buildLogin(size, { gameData });
        let login = options.login ? options.login(built, gameData) : built;
        // Every skill of a `huge` character is at the level cap, where Remaining XP has nothing to draw and says it
        // failed to start. Milking, the one skill the page's navigation names, is left short of the cap.
        if (size === 'huge') {
            const characterSkills = login.characterSkills.map((row) =>
                row.skillHrid === '/skills/milking' ? { ...row, level: 100, experience: 10_000_000 } : row
            );
            login = { ...login, characterSkills };
        }
        const records = {};
        if (options.history !== false) {
            for (const { store, key, value } of seeds(size)) (records[store] ??= {})[key] = value;
        }
        for (const [store, values] of Object.entries(options.records?.(gameData) ?? {})) {
            records[store] = { ...records[store], ...values };
        }
        return {
            now: SCENE_NOW,
            gameData,
            login,
            prices: buildPrices(size, { gameData }),
            // A table that opens itself over the panel under test
            settings: { market_overbidPanel: false, ...options.settings },
            records,
            body: options.body,
            gm: options.gm,
            undrawn: options.undrawn ?? [],
        };
    };
}

export class SceneRefused extends Error {
    constructor(id, why) {
        super(`replay lab: scene ${id} refused: ${why}`);
        this.name = 'SceneRefused';
        this.why = why;
    }
}

/**
 * Runs in the page. Waits (on the real timers: the scene's clock stands still) for the box to show what is asked for.
 * `popup` reads the body of a window the script opened, kept by `catchPopup`.
 */
async function readShown({ root, min, has = [], match = [], popup, wait }) {
    const sleep = (ms) => new Promise((done) => window.replayLab.native.setTimeout.call(window, done, ms));
    let last = 'no element';
    for (let tries = wait / 100; tries >= 0; tries--) {
        const doc = popup ? window.replayLabPopup?.document : document;
        const box = [...(doc?.querySelectorAll(root) ?? [])].find((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && el.checkVisibility();
        });
        if (box) {
            // What a player reads: inputs' values are text too, and a list's choices, which Firefox leaves out of innerText
            const values = [...box.querySelectorAll('input,textarea,option')].map((el) => el.value || el.textContent);
            values.push(...[...box.querySelectorAll('option')].map((el) => el.textContent));
            const text = [box.innerText, ...values].join(' ').replace(/\s+/g, ' ').trim();
            const missing = [
                ...has.filter((part) => !text.includes(part)),
                ...match.filter((pattern) => !new RegExp(pattern).test(text)),
            ];
            if (text.length >= min && !missing.length) return null;
            last = missing.length
                ? `lacks ${JSON.stringify(missing)} in: ${text.slice(0, 300)}`
                : `holds ${text.length} letters, ${min} asked: ${text.slice(0, 300)}`;
        } else {
            last = `no visible ${root}`;
        }
        await sleep(100);
    }
    return last;
}

/**
 * @param {Object} handle - From `openScene`
 * @param {string} id
 * @param {{root: string, min: number, has?: string[], match?: string[], popup?: boolean, wait?: number}} expect
 *   `has`: texts the box must hold; `match`: patterns (as strings) it must hold
 */
export async function assertShown(handle, id, expect) {
    if (!expect?.root || !(expect.min > 0) || !(expect.has?.length || expect.match?.length)) {
        throw new SceneRefused(id, 'it states no panel, no least text or nothing only its state shows');
    }
    const why = await handle.run(readShown, { wait: 8000, ...expect });
    if (why) throw new SceneRefused(id, why);
}

/** Runs in the page: the palette command of that name */
async function runCommand(name) {
    const command = window.Toolasha.Utils.commandRegistry.registeredCommands().find((c) => c.name === name);
    if (!command) throw new Error(`no command ${name}`);
    await command.run();
}

export const command = (name) => (handle) => handle.run(runCommand, name);

/** Runs in the page: clicks the first button or control inside `root` whose text is exactly `text` */
async function pressText({ root, text }) {
    const sleep = (ms) => new Promise((done) => window.replayLab.native.setTimeout.call(window, done, ms));
    for (let tries = 0; tries < 50; tries++) {
        const found = [...document.querySelectorAll(`${root} button, ${root} [role="tab"], ${root} [data-tab]`)].find(
            (el) => el.textContent.trim() === text
        );
        if (found) return found.click();
        await sleep(100);
    }
    throw new Error(`nothing reading ${text} in ${root}`);
}

export const press = (root, text) => (handle) => handle.run(pressText, { root, text });

/** Sends game messages one by one, moving the page's clock forward by `every` between them */
export async function feed(handle, messages, every = 1000) {
    let at = SCENE_NOW;
    for (const message of messages) {
        await handle.send(message);
        at += every;
        await handle.setClock(at);
    }
}

/**
 * One scene. `drive(handle, scene)` does whatever opens the panel.
 * @returns {Object} See the top of this file
 */
export function defineScene({ folder, name, size, panels, expect, drive, steps = [], ...options }) {
    const id = `${folder}/${name}/${size}`;
    const scene = {
        id,
        folder,
        size,
        panels,
        expect,
        inputs: inputsFor(size, options),
        steps: steps.map((step) => ({
            name: step.name,
            run: async (handle) => {
                await step.drive(handle);
                await assertShown(handle, `${id}#${step.name}`, step.expect);
            },
        })),
        open: async (handle) => {
            await handle.settle();
            await drive(handle, scene);
            await assertShown(handle, id, expect);
        },
    };
    return scene;
}

/**
 * The same panel at several sizes: `bySize` holds, for each size drawn, what differs (at least `expect`).
 * A size left out is a state this panel cannot be given, and the caller says why where it defines the scenes.
 */
export function sizedScenes(common, bySize) {
    return Object.entries(bySize).map(([size, own]) => defineScene({ ...common, ...own, size }));
}

/** Runs in the page: adds stand-in markup after the script has started, so its class watchers see it arrive */
export function insert(markup) {
    const wrap = document.createElement('div');
    wrap.innerHTML = markup;
    document.body.append(...wrap.childNodes);
}
