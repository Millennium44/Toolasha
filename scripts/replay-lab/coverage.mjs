/**
 * Which panels the replay lab looked at, and which fields of the login it does not build. Lines for the contact sheet,
 * never a failure: a new panel or a new field is "not checked".
 *
 * A panel is a file under src/features that builds a floating panel or modal. It is covered by a scene that names it
 * (`panels: ['market/x.js']`), by a harvested page of its own test file, or by a stated reason.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Copied from src/utils/panel-command-coverage.test.js, which cannot be imported: keep the two alike */
export const PANEL_SHAPES = [
    /\bcreatePanel\(/,
    /\bmakeResizable\b/,
    /\bmakeDraggable\b/,
    /\bregisterFloatingPanel\b/,
    /\battachMinimize\b/,
    /\bZ_FLOATING_PANEL\b/,
    /\bsaveGeometry\b/,
    /\brestoreGeometry\b/,
    /\bZ_MODAL\b/,
    /simple-panel\.js/,
    /position:\s*fixed/,
];

const FEATURES = 'src/features/';

/**
 * Read as `characterData.<field>` but never part of the login: the data manager's own flag, the client's React state
 * name for `labyrinth`, and fields of the profile shapes that share the variable name
 */
export const NOT_LOGIN_FIELDS = new Set([
    '_isCharacterSwitch',
    'characterLabyrinth',
    'characterEquipment',
    'combatConsumables',
    'equippedAbilities',
    'sharableCharacter',
    'wearableItemMap',
]);

/**
 * @param {string} root - Checkout
 * @returns {Map<string, string>} Every non-test `.js` file under `src`, by path from the root
 */
export function readSources(root) {
    const out = new Map();
    const walk = (dir) => {
        for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
            const path = `${dir}/${entry.name}`;
            if (entry.isDirectory()) walk(path);
            else if (path.endsWith('.js') && !path.endsWith('.test.js')) {
                out.set(path, readFileSync(join(root, path), 'utf8'));
            }
        }
    };
    walk('src');
    return out;
}

/**
 * @param {Map<string, string>} sources
 * @returns {string[]} Panel files, as paths under `src/features`, sorted
 */
export function panelFiles(sources) {
    return [...sources]
        .filter(([path, source]) => path.startsWith(FEATURES) && PANEL_SHAPES.some((shape) => shape.test(source)))
        .map(([path]) => path.slice(FEATURES.length))
        .sort();
}

/** A page of `x.test.js` or `x.<topic>.test.js` beside `x.js`, with something drawn on it */
function hasPage(panel, pages, minLetters) {
    const stem = `${FEATURES}${panel.slice(0, -'.js'.length)}.`;
    return pages.some(
        (page) =>
            !page.error && page.letters >= minLetters && page.file.startsWith(stem) && page.file.endsWith('.test.js')
    );
}

/**
 * The fields read as `characterData.<field>` that the login lacks. At least these: a read through another name (the
 * init handler's `data.<field>`, an alias) is not seen.
 * @param {Map<string, string>} sources
 * @param {Object} login - A built login message
 * @returns {string[]}
 */
export function missingLoginFields(sources, login) {
    const read = new Set();
    for (const source of sources.values()) {
        for (const match of source.matchAll(/\bcharacterData\??\.([A-Za-z_]\w*)/g)) read.add(match[1]);
    }
    return [...read].filter((field) => !NOT_LOGIN_FIELDS.has(field) && !(field in login)).sort();
}

/**
 * @param {Object} input
 * @param {Map<string, string>} input.sources - From `readSources`, or a made-up tree
 * @param {Array<{id: string, panels?: string[]}>} [input.scenes] - Only scenes that did show their panel
 * @param {Array<{file: string, letters: number, error?: string}>} [input.pages] - Harvested pages
 * @param {Object<string, string>} [input.reasons] - Panel path -> why it is not drawn
 * @param {Object} [input.login] - For the missing fields
 * @param {number} [input.minLetters] - A page with less text than this covers nothing
 */
export function coverage({ sources, scenes = [], pages = [], reasons = {}, login = null, minLetters = 1 }) {
    const panels = panelFiles(sources);
    const checked = [];
    const excused = [];
    const unchecked = [];
    for (const panel of panels) {
        const by = [];
        if (scenes.some((scene) => scene.panels?.includes(panel))) by.push('scene');
        if (hasPage(panel, pages, minLetters)) by.push('page');
        if (by.length) checked.push({ panel, by });
        else if (reasons[panel]?.trim()) excused.push({ panel, reason: reasons[panel] });
        else unchecked.push(panel);
    }
    return {
        summary: `checked ${checked.length} of ${panels.length} panels`,
        checked,
        excused,
        unchecked,
        staleReasons: Object.keys(reasons).filter((panel) => !panels.includes(panel)),
        missingFields: login ? missingLoginFields(sources, login) : [],
    };
}
