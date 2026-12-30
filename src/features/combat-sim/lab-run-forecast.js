/**
 * The Run tab of the Lab Sim: a forecast of a labyrinth run on the setup the character has now.
 *
 * Fight chances are simulated once per setup and kept in memory; the runs are then walked in background slices. It
 * stops when a labyrinth fight starts, and it never writes the tile cache, a setting or a record.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { labyrinthClearRate } from '../../utils/bundle-bridge.js';
import { GAME_COLORS } from '../../utils/game-look.js';
import { simBuild } from '../../utils/script-version.js';
import bundledLabyrinthClearRate from '../combat/labyrinth-clear-rate.js';
import engine from '../combat/labyrinth-run-engine.js';
import {
    MEASURED_ERA,
    fightKey,
    fightProbe,
    readForecastInputs,
    runSettings,
    runSetup,
    skillKey,
    skillProbe,
    tableRange,
} from './lab-run-inputs.js';
import { compareHtml, forecastHtml, messageHtml } from './lab-run-view.js';

/** Measured runs a forecast is checked against */
const MIN_CHECK_RUNS = 3;
/** Fights at a monster before its results are held against the table */
const MIN_FIGHTS = 30;
const MISMATCH = 0.1;
const SEED = 1;
const BLOCKED = 'Changes are not compared.';

const clearRateOf = () => labyrinthClearRate() || bundledLabyrinthClearRate;

const FIELD = `width:52px; background:${GAME_COLORS.inputBackground}; color:#e0e0e0; border:1px solid ${GAME_COLORS.inputBorder}; border-radius:4px; padding:3px 4px;`;
const BUTTON =
    'padding:4px 12px; cursor:pointer; border-radius:4px; border:1px solid rgba(74,158,255,0.4); background:rgba(74,158,255,0.2); color:#e0e0e0;';

/** Whether a run is seen to have ended for want of supplies; a record cannot otherwise tell one left by hand */
const ranOut = (run) => run.endedOn?.torch === 0 || (run.endedOn?.shroud === 0 && Number(run.start?.shroud) > 0);

/**
 * How many measured runs, on which floors, and whether there are enough to check the forecast against.
 * @param {{status: string, runs: Object[]}} ledger - Runs newest first
 * @param {{server: string|null}} rules
 */
export function calibration(ledger, rules) {
    if (ledger.status !== 'ok') return { status: ledger.status, floors: [], runs: [], checked: false };
    const runs = engine
        .measuredRuns(ledger.runs)
        .filter((run) => !engine.countedBeforePatch(run.startedMs ?? run.endedAt, rules.server))
        .map((run) => ({ floor: Number(run.endedOn?.floor ?? run.floor), ranOut: ranOut(run) }))
        .filter((run) => run.floor > 0);
    return { status: 'ok', runs, floors: runs.map((run) => run.floor), checked: runs.length >= MIN_CHECK_RUNS };
}

/**
 * The last three runs against the forecast's depth. A run that went deeper disagrees however it ended; a shallower one
 * only when it ran out, since one left by hand says nothing.
 * @returns {{disagrees: boolean, cannotTell: number}} `cannotTell` counts the short runs that keep the check from
 *   passing
 */
export function againstRuns(check, depth) {
    if (!check.checked) return { disagrees: false, cannotTell: 0 };
    const recent = check.runs.slice(0, 3);
    const wrong = recent.filter((run) => run.floor > depth.high || (run.floor < depth.low && run.ranOut)).length;
    const unsure = recent.filter((run) => run.floor < depth.low && !run.ranOut).length;
    return { disagrees: wrong >= 2, cannotTell: wrong < 2 && wrong + unsure >= 2 ? unsure : 0 };
}

/** Why the changes are not compared; null when they are */
export function compareRefusal(inputs, check, depth) {
    const { rules, tally } = inputs;
    if (rules.stale || !rules.era) {
        return 'The labyrinth rules in this tab cannot be told (reload the page), so changes are not compared.';
    }
    if (rules.era !== MEASURED_ERA) {
        return 'The labyrinth rules differ from the ones this forecast was measured on, so changes are not compared.';
    }
    if (tally) {
        const drift = engine.floorTallyDrift(tally);
        if (!drift.ok) {
            return `The rooms you have seen do not match how floors were built (${drift.reason}), so changes are not compared.`;
        }
    }
    if (inputs.compareBlocks?.length) return `${BLOCKED} ${inputs.compareBlocks.join(' ')}`;
    if (againstRuns(check, depth).disagrees) {
        const floors = check.floors.slice(0, 3).join(', ');
        return `Compare is withdrawn: your last runs ended on floors ${floors}, against this forecast's ${depth.low}-${depth.high}.`;
    }
    return null;
}

/**
 * Monsters whose recorded results do not agree with what the sim gave them when they were fought, over the levels
 * it gave 20% to 80%. Judged at the odds of the time, so a change of gear is no miss.
 *
 * Only a miss of the sim behind this forecast's table is worth a warning. A level whose last prediction names another
 * script version is left out; one that names none counts, since nothing tells.
 */
export async function fightMismatches(inputs) {
    const clearRate = clearRateOf();
    if (!clearRate.observedOutcome) return [];
    await clearRate.loadOutcomes?.();
    const { minLevel, maxLevel } = tableRange();
    const build = simBuild();
    const out = [];
    for (const hrid of inputs.monsters) {
        let attempts = 0;
        let clears = 0;
        let expected = 0;
        for (let level = minLevel; level <= maxLevel; level++) {
            const record = clearRate.observedOutcome(hrid, level);
            const then = record?.then;
            if (!(then?.judged > 0)) continue;
            if (build && record.predictedBy && record.predictedBy !== build) continue;
            const chance = then.expected / then.judged;
            if (chance < 0.2 || chance > 0.8) continue;
            attempts += then.judged;
            clears += then.clears;
            expected += then.expected;
        }
        if (attempts < MIN_FIGHTS) continue;
        const observed = clears / attempts;
        const forecast = expected / attempts;
        if (Math.abs(observed - forecast) > MISMATCH) {
            out.push({ hrid, name: inputs.nameOf(hrid), attempts, observed, expected: forecast });
        }
    }
    return out;
}

const tierLabel = ({ tier, notOwned }) => {
    const name = tier === 'none' ? 'No crates' : `${tier[0].toUpperCase()}${tier.slice(1)} crates`;
    return notOwned.length ? `${name} (not owned)` : name;
};

/**
 * The changed setups Compare plays, one changed thing each.
 * @returns {Array<{label: string, tier?: Object, supplies?: Object, rushFloor?: number}>}
 */
export function compareVariants(inputs, chosen) {
    const variants = [];
    if (chosen.compareCrates) {
        for (const tier of inputs.crateTiers || []) {
            const same = ['tea', 'coffee', 'food'].every((slot) => tier.crates[slot] === inputs.crates[slot]);
            if (!same) variants.push({ label: tierLabel(tier), tier });
        }
    }
    if (chosen.compareRush && chosen.compareRushFloor !== null && chosen.compareRushFloor !== chosen.rushFloor) {
        variants.push({ label: `Rush to floor ${chosen.compareRushFloor}`, rushFloor: chosen.compareRushFloor });
    }
    if (chosen.compareSupplies) {
        const { supplies, caps, picked } = inputs;
        const change = (label, over) => variants.push({ label, supplies: { ...supplies, ...over } });
        if (supplies.torch < caps.torch) change(`${caps.torch} torches`, { torch: caps.torch });
        // With none picked neither the tier nor its price is known, so no row guesses one
        for (const kind of ['shroud', 'beacon'].filter((k) => picked?.[k])) {
            if (supplies[kind] < caps[kind]) change(`${caps[kind]} ${kind}s`, { [kind]: caps[kind] });
            if (supplies[kind] >= 2) {
                const half = Math.floor(supplies[kind] / 2);
                change(`${half} ${kind}${half === 1 ? '' : 's'}`, { [kind]: half });
            }
        }
    }
    return variants;
}

export class LabRunForecast {
    /**
     * @param {HTMLElement} container - The tab's content element
     * @param {Object} [options]
     * @param {number} [options.runs] - Runs per setup (tests use fewer)
     * @param {() => boolean} [options.busyElsewhere] - Another Lab Sim run is going
     * @param {() => void} [options.onBusyChange]
     */
    constructor(container, { runs = engine.STEADY_RUNS, busyElsewhere = () => false, onBusyChange } = {}) {
        this.container = container;
        this.runs = runs;
        this.busyElsewhere = busyElsewhere;
        this.onBusyChange = onBusyChange;
        this._token = 0;
        this._running = false;
        this._stopWhy = null;
        this._tables = new Map();
        this._ownerId = dataManager.getCurrentCharacterId();
        this._edited = new Set();
        this._render();
    }

    isBusy() {
        return this._running;
    }

    progressText() {
        return this._running ? this._q('#mwi-labsim-forecast-progress')?.textContent || null : null;
    }

    /** Called when the tab is shown: a switched character's figures are cleared and the game's settings read again */
    show() {
        this._dropIfSwitched();
        this._prefill();
    }

    destroy() {
        this._token++;
        this._stopWhy = 'closed';
        this._running = false;
        this._tables.clear();
        this.container = null;
    }

    _q(selector) {
        return this.container?.querySelector(selector) ?? null;
    }

    _dropIfSwitched() {
        const id = dataManager.getCurrentCharacterId();
        if (id === this._ownerId) return;
        this._ownerId = id;
        this._token++;
        this._running = false;
        this._tables.clear();
        this._edited.clear();
        this._used = null;
        this._markStale();
        for (const selector of ['#mwi-labsim-forecast-results', '#mwi-labsim-forecast-compare-results']) {
            const box = this._q(selector);
            if (box) box.innerHTML = '';
        }
        this._setRunning(false);
    }

    _render() {
        const labelled = (text, control) =>
            `<label style="display:inline-flex; align-items:center; gap:4px;">${text}${control}</label>`;
        const check = (id, text) =>
            `<label style="display:inline-flex; align-items:center; gap:4px;">` +
            `<input type="checkbox" id="${id}" checked style="margin:0;">${text}</label>`;
        this.container.innerHTML = `
            <div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center; font-size:12px;">
                ${labelled(
                    'Walk',
                    `<select class="toolasha-select" id="mwi-labsim-forecast-walk">
                        <option value="both">Automation, then Next</option>
                        <option value="automation">Automation only</option>
                    </select>`
                )}
                ${labelled('Rush to floor', `<input type="number" id="mwi-labsim-forecast-rush" min="0" step="1" style="${FIELD}">`)}
                ${labelled('Give up under %', `<input type="number" id="mwi-labsim-forecast-pct" min="1" max="100" step="1" style="${FIELD}">`)}
                ${labelled('Hours for a run', `<input type="number" id="mwi-labsim-forecast-hours" min="0" step="any" placeholder="none" style="${FIELD}">`)}
                <button id="mwi-labsim-forecast-go" style="${BUTTON}">Forecast</button>
                <button id="mwi-labsim-forecast-stop" style="${BUTTON} display:none;">Stop</button>
            </div>
            <div id="mwi-labsim-forecast-progress" style="font-size:11px; color:${GAME_COLORS.textDim};"></div>
            <div id="mwi-labsim-forecast-stale" style="display:none; font-size:12px; margin-top:6px; color:#e0a84a;">
                The settings above have changed since this forecast.
            </div>
            <div id="mwi-labsim-forecast-results" style="font-size:12px; margin-top:6px;"></div>
            <div style="display:flex; flex-wrap:wrap; gap:8px; align-items:center; font-size:12px; margin-top:10px; border-top:1px solid ${GAME_COLORS.border}; padding-top:8px;">
                <b>Compare</b>
                ${check('mwi-labsim-forecast-crates', 'Crates')}
                ${check('mwi-labsim-forecast-rushrow', 'Rush floor to')}
                <input type="number" id="mwi-labsim-forecast-rush2" min="0" step="1" style="${FIELD}">
                ${check('mwi-labsim-forecast-supplies', 'Supplies')}
                <button id="mwi-labsim-forecast-compare" style="${BUTTON}">Compare</button>
            </div>
            <div id="mwi-labsim-forecast-compare-results" style="font-size:12px;"></div>`;
        this._q('#mwi-labsim-forecast-go').addEventListener('click', () => void this.run(false));
        this._q('#mwi-labsim-forecast-compare').addEventListener('click', () => void this.run(true));
        this._q('#mwi-labsim-forecast-stop').addEventListener('click', () => this.stop());
        for (const id of ['rush', 'pct', 'rush2']) {
            this._q(`#mwi-labsim-forecast-${id}`).addEventListener('input', () => this._edited.add(id));
        }
        for (const id of ['walk', 'rush', 'pct', 'hours']) {
            for (const event of ['input', 'change']) {
                this._q(`#mwi-labsim-forecast-${id}`).addEventListener(event, () => this._markStale());
            }
        }
        this._prefill();
    }

    /** The game's rush floor and Toolasha's Path % into the fields the player has not typed in */
    _prefill() {
        const rush = dataManager.characterData?.characterSetting?.labyrinthRushForExitFloor;
        const known = rush !== undefined && rush !== null && rush !== '' && Number.isFinite(Number(rush));
        const set = (id, value) => {
            const field = this._q(`#mwi-labsim-forecast-${id}`);
            if (field && !this._edited.has(id)) field.value = value;
        };
        set('rush', known ? String(Number(rush)) : '');
        set('rush2', known ? String(Number(rush) + 2) : '');
        set('pct', String(config.getSettingValue('labyrinthPathClearThreshold', 70)));
        this._markStale();
    }

    /** What a forecast's block is drawn from in the fields above it, as one comparable string */
    _shownSettings() {
        const { walk, rushFloor, pathPct, hoursLimit } = this._chosen();
        return JSON.stringify([walk, rushFloor, pathPct, hoursLimit]);
    }

    _markStale() {
        const box = this._q('#mwi-labsim-forecast-stale');
        if (box) box.style.display = this._used && this._used !== this._shownSettings() ? '' : 'none';
    }

    _chosen() {
        const number = (id) => {
            const raw = this._q(`#mwi-labsim-forecast-${id}`)?.value;
            return raw === '' || raw === undefined || !Number.isFinite(Number(raw)) ? null : Math.floor(Number(raw));
        };
        const ticked = (id) => !!this._q(`#mwi-labsim-forecast-${id}`)?.checked;
        // Hours may be a fraction; anything but a figure above 0 is no limit, and said
        const field = this._q('#mwi-labsim-forecast-hours');
        const typed = field?.value ?? '';
        const hours = typed === '' ? null : Number(typed);
        const ignored = field?.validity?.badInput ? 'what is typed' : typed !== '' && !(hours > 0) ? typed : null;
        return {
            walk: this._q('#mwi-labsim-forecast-walk')?.value === 'automation' ? 'automation' : 'both',
            rushFloor: number('rush'),
            pathPct: number('pct'),
            hoursLimit: hours > 0 ? hours : null,
            hoursIgnored: ignored,
            compareCrates: ticked('crates'),
            compareRush: ticked('rushrow'),
            compareRushFloor: number('rush2'),
            compareSupplies: ticked('supplies'),
        };
    }

    stop() {
        if (!this._running) return;
        this._stopWhy = 'stopped';
        this._progress('Stopping after the fight being simulated...');
    }

    _progress(text) {
        const box = this._q('#mwi-labsim-forecast-progress');
        if (box) box.textContent = text;
    }

    _setRunning(running) {
        this._running = running;
        const go = this._q('#mwi-labsim-forecast-go');
        const compare = this._q('#mwi-labsim-forecast-compare');
        const stop = this._q('#mwi-labsim-forecast-stop');
        if (go) go.disabled = running;
        if (compare) compare.disabled = running;
        if (stop) stop.style.display = running ? '' : 'none';
        this.onBusyChange?.();
    }

    _show(html, compare = false) {
        const box = this._q(`#mwi-labsim-forecast-${compare ? 'compare-results' : 'results'}`);
        if (box) box.innerHTML = html;
    }

    /**
     * Forecast the current setup, and with `compare` also each changed setup.
     * @param {boolean} compare
     */
    async run(compare) {
        this._dropIfSwitched();
        if (this._running) return;
        if (this.busyElsewhere()) {
            this._show(messageHtml('Another Lab Sim run is going. Wait for it, or stop it.'), compare);
            return;
        }
        if (clearRateOf().inLabyrinthFight?.()) {
            this._show(messageHtml('A labyrinth fight is running. The forecast waits for it to end.'), compare);
            return;
        }
        const chosen = this._chosen();
        if (chosen.rushFloor === null && dataManager.characterData?.characterSetting) {
            this._show(messageHtml('Your rush floor was not read. Type it in "Rush to floor".'), compare);
            return;
        }
        if (!(chosen.pathPct >= 1 && chosen.pathPct <= 100)) {
            this._show(messageHtml('"Give up under %" needs a figure from 1 to 100.'), compare);
            return;
        }

        const token = ++this._token;
        const ownerId = dataManager.getCurrentCharacterId();
        this._stopWhy = null;
        this._setRunning(true);
        this._progress('Reading your setup...');
        if (!compare) {
            this._used = null;
            this._markStale();
            this._show('');
        }
        this._show('', true);
        const current = () =>
            token === this._token && this.container !== null && dataManager.getCurrentCharacterId() === ownerId;
        const shouldStop = () => {
            if (!current()) return true;
            if (clearRateOf().inLabyrinthFight?.()) this._stopWhy = 'fight';
            return this._stopWhy !== null;
        };
        try {
            await this._forecast({ chosen, compare, current, shouldStop });
        } catch (error) {
            console.error('[LabRunForecast] Forecast failed:', error);
            if (current()) this._show(messageHtml(`The forecast failed: ${error.message}`), compare);
        } finally {
            if (token === this._token && this.container !== null) {
                if (!current()) this._dropIfSwitched();
                else {
                    this._progress('');
                    this._setRunning(false);
                }
            }
        }
    }

    _stopText() {
        if (this._stopWhy === 'fight') return 'Stopped: a labyrinth fight started.';
        if (this._stopWhy === 'cancelled') return 'Stopped: the simulations were cancelled elsewhere.';
        return 'Stopped before the forecast was ready.';
    }

    /** The chance table of one crate set; null when stopped. Kept in memory by the setup it was built from. */
    async _table(inputs, crates, focus, shouldStop, label) {
        const { minLevel, maxLevel } = tableRange();
        const build = async (key, options) => {
            const held = this._tables.get(key);
            if (held) return held;
            const table = await engine.buildChanceTable({
                ...options,
                minLevel,
                maxLevel,
                focusChance: focus,
                shouldStop,
            });
            if (table.stopped || shouldStop()) return null;
            // A table with rooms that could not be simulated is not kept, so the next forecast tries them again
            if (!table.probes.failed) this._tables.set(key, table);
            return table;
        };
        const cancelled = () => {
            this._stopWhy ??= 'cancelled';
        };
        const key = fightKey(inputs, crates, focus);
        const fights = await build(`fight|${key}`, {
            probeFight: fightProbe(inputs, crates, { onCancelled: cancelled }),
            // A room no loadout could be read for stays unknown, and is not a failed probe
            monsters: inputs.monsters.filter((hrid) => inputs.fightDtos[hrid]),
            onProgress: ({ done, total }) => this._progress(`${label}: simulating fights, monster ${done} of ${total}`),
        });
        if (!fights) return null;
        const skills = await build(`skill|${skillKey(inputs, crates)}`, {
            probeSkill: skillProbe(inputs, crates),
            skills: inputs.skills,
            onProgress: ({ done, total }) => this._progress(`${label}: skilling rooms ${done} of ${total}`),
        });
        if (!skills) return null;
        return {
            // Two crate sets with one key were fought on one simulation, so their difference carries no noise of it
            fightKey: key,
            at: (kind, subject, level) => (kind === 'combat' ? fights : skills).at(kind, subject, level),
        };
    }

    async _forecast({ chosen, compare, current, shouldStop }) {
        const read = await readForecastInputs();
        if (!current()) return;
        if (!read.ok) {
            this._show(messageHtml(read.refusal), compare);
            return;
        }
        const { inputs } = read;
        const focus = chosen.pathPct / 100;
        const table = await this._table(inputs, inputs.crates, focus, shouldStop, 'This setup');
        if (!current()) return;
        if (!table) {
            this._show(messageHtml(this._stopText()), compare);
            return;
        }
        const base = { setup: runSetup(inputs), table, settings: runSettings(inputs, chosen) };
        const result = await engine.simulateRuns({
            ...base,
            runs: this.runs,
            seed: SEED,
            shouldStop,
            onProgress: ({ done, total }) => this._progress(`Playing runs ${done} of ${total}`),
        });
        if (!current()) return;
        if (!result.runs) {
            this._show(messageHtml(this._stopText()), compare);
            return;
        }
        const check = calibration(inputs.ledger, inputs.rules);
        const mismatches = await fightMismatches(inputs);
        if (!current()) return;
        const notices = [];
        if (result.stopped && this._stopWhy === 'fight') notices.push('Stopped: a labyrinth fight started.');
        const refusal = compareRefusal(inputs, check, result.depth);
        // The settings that close Compare are listed in the block itself
        if (refusal && !refusal.startsWith(BLOCKED)) notices.push(refusal);
        const against = againstRuns(check, result.depth);
        const view = { inputs, chosen, crates: inputs.crates, result, check, against, mismatches, notices };
        this._show(forecastHtml(view));
        this._used = JSON.stringify([chosen.walk, chosen.rushFloor, chosen.pathPct, chosen.hoursLimit]);
        this._markStale();
        if (!compare || result.stopped) return;
        if (refusal) {
            this._show(messageHtml(refusal), true);
            return;
        }
        const checked = check.checked && !against.cannotTell;
        await this._compare({ inputs, chosen, base, checked, current, shouldStop, focus });
    }

    async _compare({ inputs, chosen, base, checked, current, shouldStop, focus }) {
        const variants = [];
        const skipped = [];
        let unowned = false;
        const unpicked = ['shroud', 'beacon'].filter((kind) => !inputs.picked?.[kind]);
        if (chosen.compareSupplies && unpicked.length) {
            skipped.push(`No ${unpicked.join(' or ')} is picked, so those supply rows are left out.`);
        }
        for (const change of compareVariants(inputs, chosen)) {
            const variant = { label: change.label };
            if (change.tier) {
                const { crates, skipLevels, cost, notOwned } = change.tier;
                const table = await this._table(inputs, crates, focus, shouldStop, change.label);
                if (!current()) return;
                if (!table) break;
                if (!skipLevels) {
                    skipped.push(`${change.label}: skip levels could not be worked out.`);
                    continue;
                }
                if (cost === null) skipped.push(`${change.label}: a crate has no price, so its cost is unknown.`);
                if (notOwned.length) unowned = true;
                variant.table = table;
                variant.settings = runSettings(inputs, chosen, skipLevels);
                variant.setup = runSetup(inputs, { cost });
            }
            if (change.supplies) variant.setup = runSetup(inputs, { supplies: change.supplies });
            if (change.rushFloor !== undefined) {
                variant.settings = runSettings(inputs, { ...chosen, rushFloor: change.rushFloor });
            }
            variants.push(variant);
        }
        if (unowned) skipped.push('Rows marked "not owned" need crates you do not have: buy them before such a run.');
        const outcome = await engine.compareRuns(
            {
                ...base,
                runs: this.runs,
                seed: SEED,
                shouldStop,
                onProgress: ({ done, total }) => this._progress(`Comparing, runs ${done} of ${total}`),
            },
            variants
        );
        if (!current()) return;
        const stopped = outcome.stopped || this._stopWhy !== null;
        // A row the stop cut short is left out: its runs do not match the base's
        const rows = outcome.rows.filter((row) => !row.result.stopped);
        this._show(compareHtml({ rows, checked, stopped, skipped }), true);
    }
}
