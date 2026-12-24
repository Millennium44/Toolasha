/**
 * "Simulate with test-server rules" — the Combat Sim's view of the test server's game data
 *
 * When the setting is on (live servers only), the Combat Sim, and only the Combat Sim, runs on a copy of the game
 * data with the test-minus-live patch laid over it (test-rules-patch.js; the patch rides in the `testrules` @require
 * library). Nothing else sees the copy: the data manager keeps the live data, `isTestServer()` answers as before, and the Lab, guild trial and labyrinth sims keep calling `buildGameDataPayload()` with no
 * argument, which is the live data.
 *
 * Between test patches the library ships no data (`scripts/build-test-rules-patch.mjs --none`): nothing is offered
 * and a stored "on" does nothing.
 *
 * The decision is read once per run, by the caller, and carried with what it produced: a run started with the
 * setting on stays a test-rules run if the setting is turned off before it ends, and is marked so.
 *
 * Nothing here is keyed by mode: the one cache holds an overlay per base object (a WeakMap), so the live data and
 * the overlay never share an entry, and a reload's new base builds a new overlay.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { applyTestRulesPatch, baseMapHashes, costDivergentHrids, testRulesBaseMismatch } from './test-rules-patch.js';

/** The setting's id */
export const TEST_RULES_SETTING = 'combatSim_testServerRules';

/** What a test-rules result is labeled with, wherever it is shown or copied */
export const TEST_RULES_LABEL = 'Test-server rules';

/** The parsed patch, keyed by the JSON string it came from */
let parsed = { json: null, patch: null, error: null };

/** Overlays by base object: {patch, overlay, mismatch} */
const overlays = new WeakMap();

/** Why a base does not fit, by base object: {patch, mismatch}. Hashing every covered map is done once */
const mismatches = new WeakMap();

/** A decoded live initClientData standing in for the base (Toolasha.debug.testRulesBase); null normally */
let debugBase = null;

/**
 * The page global the libraries publish on.
 * @returns {Object|null}
 */
function toolashaRoot() {
    if (typeof unsafeWindow !== 'undefined' && unsafeWindow?.Toolasha) return unsafeWindow.Toolasha;
    if (typeof window !== 'undefined' && window?.Toolasha) return window.Toolasha;
    return null;
}

/**
 * The patch the `testrules` library published, parsed once.
 * @param {Object} [root] - The Toolasha global (tests)
 * @returns {Object|null} Null when the library did not load or its data does not parse
 */
export function loadTestRulesPatch(root = toolashaRoot()) {
    const json = root?.Testrules?.patchJson;
    if (typeof json !== 'string' || !json) return null;
    if (parsed.json !== json) {
        try {
            parsed = { json, patch: JSON.parse(json), error: null };
        } catch (error) {
            console.error('[TestRules] The test-server rules data does not parse:', error);
            parsed = { json, patch: null, error };
        }
    }
    return parsed.patch;
}

/** The detail map an hrid's kind is named in */
const NAME_MAPS = [
    ['/items/', 'itemDetailMap'],
    ['/abilities/', 'abilityDetailMap'],
    ['/monsters/', 'combatMonsterDetailMap'],
    ['/actions/', 'actionDetailMap'],
];

/**
 * What the Combat Sim calls an item, ability, monster or zone: the run's own game data first (the test-server rules
 * overlay, when the run was on it), then the page's, then the entry the test-server rules patch adds (for a helper
 * that is not handed the run's data, naming something only the test server has). Null when none names it, so the
 * caller keeps its own fallback. Names outside the sim are never read from here.
 * @param {string} hrid
 * @param {Object|null} [gameData] - The run's payload or client data
 * @returns {string|null}
 */
export function simName(hrid, gameData) {
    const key = String(hrid || '');
    const mapName = NAME_MAPS.find(([prefix]) => key.startsWith(prefix))?.[1];
    if (!mapName) return null;
    const fromRun = gameData?.[mapName]?.[key]?.name;
    if (fromRun) return fromRun;
    const page =
        mapName === 'itemDetailMap'
            ? dataManager.getItemDetails?.(key)?.name
            : dataManager.getInitClientData?.()?.[mapName]?.[key]?.name;
    if (page) return page;
    try {
        return loadTestRulesPatch()?.maps?.[mapName]?.set?.[key]?.name || null;
    } catch {
        return null;
    }
}

/**
 * An entry only the test server has, as the test-server rules patch adds it (null when the library is not loaded or
 * the patch does not add it). For drawing a test-server zone the page's own data lacks.
 * @param {string} mapName - e.g. `actionDetailMap`
 * @param {string} hrid
 * @returns {Object|null}
 */
export function testRulesAddedEntry(mapName, hrid) {
    try {
        return loadTestRulesPatch()?.maps?.[mapName]?.set?.[hrid] || null;
    } catch {
        return null;
    }
}

/**
 * Whether the setting can show at all: a patch is shipped (not the empty one) and it fits the data it would be laid
 * over. Not offered otherwise, so a stored "on" is ignored rather than refusing every run: between test patches,
 * once live has moved past the patch's base, and on the test server, whose data is not that base. A debug base
 * (see {@link setTestRulesDebugBase}) offers any shipped patch, for checking the wiring and its refusals.
 * @returns {boolean}
 */
export function testRulesOffered() {
    const patch = loadTestRulesPatch();
    if (!patch || !Object.keys(patch.maps || {}).length) return false;
    if (debugBase !== null) return true;
    const base = dataManager.getInitClientData?.();
    return Boolean(base) && !mismatchFor(base, patch);
}

/**
 * Whether the player asked for test rules: the setting on, where it is offered.
 * @returns {boolean}
 */
export function testRulesRequested() {
    return testRulesOffered() && Boolean(config.getSetting?.(TEST_RULES_SETTING));
}

/**
 * Whether the patch fits this base, without building the overlay: asked on every banner and settings redraw,
 * including by players who have the setting off.
 * @param {Object} base - The live initClientData
 * @param {Object} patch
 * @returns {Object|null} {@link testRulesBaseMismatch}
 */
function mismatchFor(base, patch) {
    const hit = mismatches.get(base);
    if (hit && hit.patch === patch) return hit.mismatch;
    const mismatch = testRulesBaseMismatch(base, patch);
    mismatches.set(base, { patch, mismatch });
    return mismatch;
}

/**
 * The overlay for one base, built once and kept for as long as the base object lives.
 * @param {Object|null} base - The live initClientData
 * @param {Object|null} patch
 * @returns {{overlay: Object|null, mismatch: Object|null}}
 */
export function overlayFor(base, patch) {
    if (!base || typeof base !== 'object') return { overlay: null, mismatch: testRulesBaseMismatch(base, patch) };
    const hit = overlays.get(base);
    if (hit && hit.patch === patch) return hit;
    const mismatch = mismatchFor(base, patch);
    const entry = { patch, mismatch, overlay: null };
    if (!mismatch) {
        const overlay = applyTestRulesPatch(base, patch);
        // Read by the payload and the stamps below: what this data is and which patch made it
        overlay.testRulesPreview = {
            baseVersionTimestamp: patch.base.versionTimestamp,
            targetVersionTimestamp: patch.target?.versionTimestamp ?? null,
        };
        // Which hrids cost something else on the test server (see costDivergentHrids). Not enumerable: it is read by
        // the Upgrade analysis beside the payload and never travels in a worker message or a stored record
        Object.defineProperty(overlay.testRulesPreview, 'costDivergent', {
            value: costDivergentHrids(base, overlay),
            enumerable: false,
        });
        entry.overlay = overlay;
    }
    overlays.set(base, entry);
    return entry;
}

/**
 * Where the Combat Sim stands right now.
 *
 * - `{on: false}`: live rules (the setting is off, or not offered here);
 * - `{on: true, ok: true, clientData}`: test rules, on this overlaid copy;
 * - `{on: true, ok: false, code, message}`: asked for but refused (the patch did not load, or the data is not the
 *   one it was built from). The caller says so and runs nothing.
 *
 * @param {Object} [options]
 * @param {boolean} [options.requested] - Override the setting (tests)
 * @param {Object|null} [options.base] - Override the live data (tests)
 * @param {Object|null} [options.patch] - Override the patch (tests)
 * @returns {{on: boolean, ok?: boolean, clientData?: Object, code?: string, message?: string, maps?: string[]}}
 */
export function testRulesState({ requested, base, patch } = {}) {
    const wanted = requested === undefined ? testRulesRequested() : requested;
    if (!wanted) return { on: false };
    const thePatch = patch === undefined ? loadTestRulesPatch() : patch;
    if (!thePatch) {
        return {
            on: true,
            ok: false,
            code: 'no-patch',
            message: 'The test-server rules data did not load. Reload the page to try again.',
        };
    }
    const theBase = base === undefined ? (debugBase ?? dataManager.getInitClientData?.() ?? null) : base;
    const { overlay, mismatch } = overlayFor(theBase, thePatch);
    if (mismatch || !overlay) {
        return { on: true, ok: false, ...(mismatch || { code: 'no-data', message: 'Game data has not loaded yet.' }) };
    }
    return { on: true, ok: true, clientData: overlay };
}

/**
 * The game data the Combat Sim reads: the overlay under test rules, the live data otherwise. Null when test rules
 * were asked for and refused, so a caller never falls back to live figures labeled as a preview (or the reverse).
 * @param {Object} [state] - From {@link testRulesState}
 * @returns {Object|null}
 */
export function simClientData(state = testRulesState()) {
    if (!state.on) return dataManager.getInitClientData?.() ?? null;
    return state.ok ? state.clientData : null;
}

/**
 * Whether a game-data payload (or initClientData) is a test-rules overlay.
 * @param {Object|null|undefined} data
 * @returns {boolean}
 */
export function isTestRulesData(data) {
    return Boolean(data?.testRulesPreview);
}

/**
 * The identity to fold into a cache key or stamp: null for live data, the patch's target for an overlay. A cache
 * that keys on this never serves a test-rules result to a live run or the reverse.
 * @param {Object|null|undefined} data - A payload or initClientData
 * @returns {string|null}
 */
export function testRulesStamp(data) {
    const preview = data?.testRulesPreview;
    return preview
        ? `test-rules:${preview.targetVersionTimestamp ?? '?'}@${preview.baseVersionTimestamp ?? '?'}`
        : null;
}

/**
 * The hrids only the test server has (added items, abilities and combat zones): the list the `testrules` library
 * publishes, or, handed a patch, the patch's own. Empty when neither is there: then nothing test-only can have
 * reached a build, since the overlay never applied.
 * @param {Object|null} [patch]
 * @returns {Set<string>}
 */
export function testOnlyHrids(patch) {
    if (patch === undefined) {
        const published = toolashaRoot()?.Testrules?.onlyHrids;
        if (Array.isArray(published)) return new Set(published);
        patch = loadTestRulesPatch();
    }
    const out = new Set();
    for (const name of ['itemDetailMap', 'abilityDetailMap', 'actionDetailMap']) {
        for (const hrid of Object.keys(patch?.maps?.[name]?.set || {})) out.add(hrid);
    }
    return out;
}

/**
 * The test-server-only items, abilities and zones a run would meet that its game data lacks.
 *
 * A build edited under test-server rules can wear a test-server item (a belt, new gear), use a new ability or sit in
 * a new zone; with the setting then turned off, the engine would meet an hrid the live data cannot resolve. The run
 * is refused with these names instead. Only hrids the patch adds are checked: anything else is the live data's own.
 *
 * @param {Array<Object>} dtos - Player DTOs (`equipment` by type `{hrid}`, `abilities`/`food`/`drinks` `[{hrid}]`)
 * @param {Object|null} gameData - The payload the run would use
 * @param {Object} [options]
 * @param {string[]} [options.zones] - Zone hrids the run would fight in
 * @param {Set<string>} [options.testOnly] - From {@link testOnlyHrids}
 * @returns {string[]} The missing hrids, each once
 */
export function unknownSimHrids(dtos, gameData, { zones = [], testOnly = testOnlyHrids() } = {}) {
    if (!testOnly.size) return [];
    const missing = new Set();
    const check = (hrid, map) => {
        if (testOnly.has(hrid) && !Object.prototype.hasOwnProperty.call(map || {}, hrid)) missing.add(hrid);
    };
    for (const dto of Array.isArray(dtos) ? dtos : []) {
        for (const slot of Object.values(dto?.equipment || {})) check(slot?.hrid, gameData?.itemDetailMap);
        for (const ability of dto?.abilities || []) check(ability?.hrid, gameData?.abilityDetailMap);
        for (const consumable of [...(dto?.food || []), ...(dto?.drinks || [])]) {
            check(consumable?.hrid, gameData?.itemDetailMap);
        }
    }
    for (const zone of zones) check(zone, gameData?.actionDetailMap);
    return [...missing];
}

/**
 * Use a decoded live initClientData as the base, in place of the page's own data (a test-server tab checking the
 * feature with saved live data). Pass null to go back. Shows the setting on the test server while set.
 * @param {Object|null} base
 */
export function setTestRulesDebugBase(base) {
    debugBase = base && typeof base === 'object' ? base : null;
    for (const listener of [...debugBaseListeners]) {
        try {
            listener();
        } catch (error) {
            console.error('[TestRules] A debug base listener failed:', error);
        }
    }
}

/** Called when the debug base is set or cleared (what is offered changes on the test server) */
const debugBaseListeners = new Set();

/**
 * Be told when the debug base changes. The Combat Sim's checkbox shows on the test server only with one set.
 * @param {Function} listener
 * @returns {Function} Unsubscribe
 */
export function onTestRulesDebugBaseChange(listener) {
    debugBaseListeners.add(listener);
    return () => debugBaseListeners.delete(listener);
}

/**
 * Hang the debug hook off `Toolasha.debug`, additively.
 *
 * `Toolasha.debug.testRulesBase(value)`: an object or JSON string sets the base; null clears it; no argument opens
 * a file picker for a decoded `initClientData` JSON file. Returns what the sim then sees.
 *
 * @returns {boolean} True when attached
 */
export function exposeTestRulesDebug() {
    try {
        const target = toolashaRoot();
        if (!target) return false;
        if (!target.debug) target.debug = {};
        // The settings panel's row asks through the page: the schema sits in the core library and cannot import this
        target.testRulesOffered = testRulesOffered;
        const report = () => {
            const state = testRulesState({ requested: true });
            const result = state.ok
                ? { ok: true, zones: Object.keys(state.clientData.actionDetailMap || {}).length }
                : { ok: false, code: state.code, message: state.message, maps: state.maps };
            console.log('[TestRules] debug base', debugBase ? 'set' : 'cleared', result);
            return result;
        };
        target.debug.testRulesBase = (value) => {
            if (value === null) {
                setTestRulesDebugBase(null);
                return report();
            }
            if (value !== undefined) {
                setTestRulesDebugBase(typeof value === 'string' ? JSON.parse(value) : value);
                return report();
            }
            // In the page (#toolasha-test-rules-base, at the end of the body), so a file-upload tool can fill it too
            return new Promise((resolve, reject) => {
                document.getElementById('toolasha-test-rules-base')?.remove();
                const input = document.createElement('input');
                input.type = 'file';
                input.id = 'toolasha-test-rules-base';
                input.accept = '.json,application/json';
                input.addEventListener('change', async () => {
                    try {
                        const text = await input.files?.[0]?.text();
                        setTestRulesDebugBase(text ? JSON.parse(text) : null);
                        resolve(report());
                    } catch (error) {
                        reject(error);
                    } finally {
                        input.remove();
                    }
                });
                document.body.appendChild(input);
                input.click();
            });
        };
        // The page's own game data against the base the patch was built from, map by map: on live, an empty
        // `moved` is the overlay applying; on the test server, compare with the hashes of a decoded capture
        target.debug.testRulesHashes = () => {
            const patch = loadTestRulesPatch();
            const page = baseMapHashes(dataManager.getInitClientData() || {}, patch?.coveredMaps || []);
            const moved = Object.keys(page).filter((name) => page[name] !== patch?.base?.mapHashes?.[name]);
            return {
                versionTimestamp: dataManager.getInitClientData()?.versionTimestamp ?? null,
                patchBase: patch?.base?.versionTimestamp ?? null,
                moved,
                page,
            };
        };
        return true;
    } catch (error) {
        console.error('[TestRules] Attaching the debug hook failed:', error);
        return false;
    }
}
