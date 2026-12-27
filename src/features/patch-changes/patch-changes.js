/**
 * What the patch changed: after a game update, what it did to this character.
 *
 * At login, once the start is over, the game's tables are compared with the copy kept from last time
 * (`patch-tables.js`, `patch-record.js`). A difference is kept until the character has read it. The panel is opened
 * from a one-time notice, shown only when something of the character's is touched, and from Ctrl+K.
 *
 * What must never happen is naming a change that is not one. So whatever cannot be compared (a copy that could not be
 * read, half-loaded or older game data, another server) is left alone and said to be unknown.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import marketAPI from '../../api/marketplace.js';
import profitCalculator from '../market/profit-calculator.js';
import { rulesServer } from '../combat/labyrinth-rules.js';
import { runInBackground } from '../../utils/background-work.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { formatKMB } from '../../utils/formatters.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { ROW_COLORS } from '../../utils/overlay-format.js';
import { PRODUCTION_TYPES } from '../../utils/profit-constants.js';
import { createPanel, panelCard, panelNote } from '../../utils/simple-panel.js';
import { showToast } from '../../utils/toast.js';
import { recipeFlips, touching } from './patch-impact.js';
import { collectMine } from './patch-mine.js';
import { advance, mark, openRecord, timeOf, viewOf } from './patch-record.js';
import { cutTables, joinPatches, keptFields, netChanges } from './patch-tables.js';

export const PATCH_CHANGES_SETTING = 'patchChanges';

/** One record for the device. The store is never synced (`DEVICE_ONLY_STORES` in sync-ownership.js) */
export const RECORD_KEY = 'patchChanges';
export const RECORD_STORE = 'actionProgress';

const COMMAND_NAME = 'What the patch changed';
const PANEL_ID = 'patch-changes';

const plural = (count, one) => `${count} ${one}${count === 1 ? '' : 's'}`;

/** @returns {string} The day a build of the game's data was made */
const dayOf = (stamp) =>
    new Date(timeOf(stamp)).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });

/**
 * A recipe's profit an hour at today's prices.
 * @param {Object} recipe - The action detail to cost
 * @returns {Promise<number|null>} Null when it cannot be worked out, or a price is missing or estimated: a sign read
 *   off that is a guess
 */
async function profitPerHour(recipe) {
    try {
        const result = await profitCalculator.calculateProfit(recipe.outputItems[0].itemHrid, {
            actionHrid: recipe.hrid,
            recipe,
        });
        if (!result || result.hasMissingPrices || result.outputPriceEstimated) return null;
        return Number.isFinite(result.profitPerHour) ? result.profitPerHour : null;
    } catch (error) {
        console.error(`[PatchChanges] Costing ${recipe.hrid} failed:`, error);
        return null;
    }
}

export class PatchChanges {
    constructor() {
        this.initialized = false;
        this.panel = null;
        this.toast = null;
        this.report = null;
        this.loading = null;
        this.checked = null;
        this.unsubscribers = [];
        // Counts teardowns: work begun before one must not finish after it
        this.generation = 0;
    }

    initialize() {
        if (this.initialized || !config.getSetting(PATCH_CHANGES_SETTING)) return;
        this.initialized = true;
        registerCommand({
            name: COMMAND_NAME,
            hint: 'What the last game update changed for this character: gear, recipes, plans to recheck',
            run: () => (this.panel?.isOpen() ? this.panel.hide() : this.open()),
        });
        // Before the panel, which may reopen by itself and waits for this
        this.check();
        this.panel = createPanel({
            id: PANEL_ID,
            title: COMMAND_NAME,
            size: { width: 400, height: 480 },
            // Nothing in it moves by itself
            refreshMs: 60_000,
            draw: (body) => this.draw(body),
        });
        // The game sends newer tables than the stored ones a moment after some logins
        const onClientData = () => this.check();
        dataManager.on('client_data_updated', onClientData);
        this.unsubscribers.push(() => dataManager.off('client_data_updated', onClientData));
    }

    disable() {
        this.generation++;
        unregisterCommand(COMMAND_NAME);
        for (const unsubscribe of this.unsubscribers) unsubscribe();
        this.unsubscribers = [];
        this.toast?.dismiss();
        this.panel?.destroy();
        this.toast = this.panel = this.report = this.loading = this.checked = null;
        this.initialized = false;
    }

    /** Whether work begun under `run` is still wanted */
    isCurrent(run) {
        return (
            this.initialized &&
            run.generation === this.generation &&
            String(dataManager.getCurrentCharacterId() ?? '') === run.characterId
        );
    }

    /** Whether the player can read the panel; one folded to its header has shown nothing */
    isShown() {
        return Boolean(this.panel?.isOpen() && !this.panel.isMinimized());
    }

    beginRun() {
        return { generation: this.generation, characterId: String(dataManager.getCurrentCharacterId() ?? '') };
    }

    /** Compare the tables with the kept copy when the page is idle, then say so once if it concerns this character */
    check() {
        const run = this.beginRun();
        const before = this.checked;
        const checked = runInBackground('patchChanges', async () => {
            await before;
            if (!run.characterId || !this.isCurrent(run)) return;
            if (!(await this.updateRecord(run)) || !this.isCurrent(run)) return;
            this.report = null;
            if (this.isShown()) {
                // An open panel shows it already; load() waits for this check, so it is not awaited here
                queueMicrotask(() => this.isCurrent(run) && this.load());
            } else await this.notify(run);
        });
        this.checked = checked;
        return checked;
    }

    /**
     * Bring the record up to the game data in hand.
     * @returns {Promise<boolean>} Whether the record can be read afterwards
     */
    async updateRecord(run) {
        const server = rulesServer();
        const clientData = dataManager.getInitClientData();
        if (!server || !clientData) return false;
        const read = await storage.tryGet(RECORD_KEY, RECORD_STORE);
        // Not read is not absent: writing now would replace a copy nobody has looked at
        if (!read || !this.isCurrent(run)) return false;

        const live = {
            tables: cutTables(clientData),
            fields: keptFields(),
            stamp: clientData.versionTimestamp,
            server,
            characterId: run.characterId,
        };
        // Worked out first without a write, since at most logins there is none to make
        if (advance(read.value, live) === undefined) return Boolean(read.found);
        // Again on what is stored at that moment: another tab may have written it since
        const done = await storage.update(RECORD_KEY, (stored) => advance(stored, live), RECORD_STORE);
        return Boolean(done);
    }

    /** The one-time notice, when the update touches something of this character's */
    async notify(run) {
        const read = await storage.tryGet(RECORD_KEY, RECORD_STORE);
        const { state, record } = openRecord(read?.value);
        if (state !== 'ok' || !this.isCurrent(run)) return;
        const view = viewOf(record, run.characterId);
        if (!view.untold) return;
        const report = await this.buildReport(run, record, view);
        if (!report || !this.isCurrent(run)) return;
        // Asked again now, in the store: another tab may have said it meanwhile
        const told = await storage.update(
            RECORD_KEY,
            (stored) => mark(stored, run.characterId, view.last, { read: false }),
            RECORD_STORE
        );
        if (!told?.written || !this.isCurrent(run) || this.isShown()) return;
        const parts = [];
        if (report.rows.length) parts.push(`${plural(report.rows.length, 'thing')} you use`);
        if (report.recipes?.flipped.length) parts.push(plural(report.recipes.flipped.length, 'recipe'));
        const { length: plans } = report.recheck;
        if (plans) parts.push(`${plans} ${plans === 1 ? 'plan or loadout' : 'plans or loadouts'} to recheck`);
        if (!parts.length) return;
        this.toast = showToast(`The game update changed ${parts.join(', ')}.`, {
            duration: 20_000,
            action: { label: COMMAND_NAME, onClick: () => this.open() },
        });
    }

    open() {
        if (!this.panel) return;
        this.toast?.dismiss();
        this.report = null;
        // Drawing an empty panel starts the reading
        if (!this.panel.isOpen()) this.panel.show();
        this.panel.expand();
        if (!this.loading) this.load();
    }

    /** Read and work out what the panel shows, once per opening */
    load() {
        const run = this.beginRun();
        const loading = (async () => {
            let report = null;
            try {
                await this.checked;
                if (!this.isCurrent(run)) return;
                report = await this.readReport(run);
            } catch (error) {
                console.error('[PatchChanges] Working out the update failed:', error);
                report = { state: 'failed' };
            }
            // A newer load, or a teardown, owns the panel now
            if (this.loading !== loading || !this.isCurrent(run)) return;
            this.loading = null;
            // Folded meanwhile: unfolding draws, and an empty draw reads again and counts as read then
            if (!this.isShown()) return;
            this.report = report;
            this.panel.render();
            if (report.view?.last) {
                await storage.update(
                    RECORD_KEY,
                    (stored) => mark(stored, run.characterId, report.view.last, { read: true }),
                    RECORD_STORE
                );
            }
        })();
        this.loading = loading;
        return loading;
    }

    /** @returns {Promise<Object>} What the panel says: a `state`, and for `ok` the changes */
    async readReport(run) {
        if (!rulesServer()) return { state: 'off' };
        const read = await storage.tryGet(RECORD_KEY, RECORD_STORE);
        if (!read) return { state: 'unreadable' };
        const { state, record } = openRecord(read.value);
        if (state === 'none') return { state: 'first' };
        if (state === 'bad' || record.server !== rulesServer()) return { state: 'lost' };
        const view = viewOf(record, run.characterId);
        if (!view.patches.length) return { state: record.lost ? 'lost' : 'none', stamp: record.stamp };
        return (await this.buildReport(run, record, view)) || { state: 'failed' };
    }

    /** What the updates in `view` did to the character logged in; null when it is no longer that character */
    async buildReport(run, record, view) {
        const joined = joinPatches(view.patches);
        const net = netChanges(joined, record.tables);
        const mine = await collectMine(run.characterId);
        if (!this.isCurrent(run)) return null;
        const impact = touching(net, record.tables, mine);
        const recipes = await this.recipes(run, net, record, joined, mine);
        if (!this.isCurrent(run)) return null;
        return {
            state: 'ok',
            view,
            count: view.patches.length,
            stamp: view.patches.at(-1).stamp,
            unchecked: mine.unchecked,
            recipes,
            ...impact,
        };
    }

    /** The recipe part, or null when it cannot be worked out here */
    async recipes(run, net, record, joined, mine) {
        if (!net.changed.actions.size || isIronCowCharacter()) return null;
        const clientData = dataManager.getInitClientData();
        // The new side is costed from the game's own data, so it must be the data the copy was cut from
        if (!clientData || clientData.versionTimestamp !== record.stamp) return null;
        if (!marketAPI.isLoaded()) await marketAPI.fetch();
        if (!this.isCurrent(run)) return null;
        return recipeFlips(net, {
            clientData,
            fields: joined.fields.actions,
            skills: mine.skills,
            types: PRODUCTION_TYPES,
            profitPerHour,
        });
    }

    draw(body) {
        const { report } = this;
        if (!report) {
            body.appendChild(panelNote('Reading what changed...'));
            if (!this.loading) this.load();
            return;
        }
        const say = (text) => body.appendChild(panelNote(text));
        if (report.state === 'off') return say('This page is not a game server, so there is nothing to compare.');
        if (report.state === 'failed') return say('What changed could not be worked out. Close and open to try again.');
        if (report.state === 'unreadable') {
            return say(
                'The saved copy of the game data could not be read, so what changed is unknown. Reload to retry.'
            );
        }
        if (report.state === 'lost') {
            return say(
                'The saved copy of the game data was damaged, so what the last update changed is unknown. ' +
                    'The next update is compared with a new copy.'
            );
        }
        if (report.state === 'first')
            return say('Nothing to compare with yet. The next game update will be listed here.');
        if (report.state === 'none') {
            return say(`No change since the game data of ${dayOf(report.stamp)}. The next update will be listed here.`);
        }
        this.drawChanges(body, report);
    }

    drawChanges(body, report) {
        const { rows, recheck, recipes, fresh } = report;
        const day = dayOf(report.stamp);
        body.appendChild(
            panelNote(
                report.count === 1
                    ? `Game update of ${day}`
                    : `${report.count} game updates together, the last of ${day}`
            )
        );
        const text = (value, color = ROW_COLORS.neutral) => {
            const line = document.createElement('div');
            line.textContent = value;
            line.style.color = color;
            line.style.overflowWrap = 'anywhere';
            return line;
        };

        const indented = (card, value) => {
            card.appendChild(text(value, ROW_COLORS.dim)).style.paddingLeft = '10px';
        };

        if (!rows.length && !recheck.length && !recipes?.flipped.length) {
            const nothing = 'Nothing you wear, use or have planned changed.';
            body.appendChild(
                text(report.changed || fresh.items || fresh.actions ? nothing : 'Nothing changed after all.')
            );
        }
        if (rows.length) {
            const card = panelCard(body, 'What you use');
            for (const row of rows) {
                card.appendChild(text(`${row.title} (${row.where})`));
                for (const line of row.lines) indented(card, line);
            }
        }
        if (recipes?.flipped.length || recipes?.unpriced.length || recipes?.same) {
            const card = panelCard(body, "Recipes, both sides at today's prices");
            for (const { name, before, after } of recipes.flipped) {
                const good = after > 0;
                const said = `${name} ${good ? 'became profitable' : 'stopped being profitable'}`;
                card.appendChild(text(said, good ? ROW_COLORS.good : ROW_COLORS.bad));
                indented(card, `${formatKMB(before)}/h -> ${formatKMB(after)}/h`);
            }
            if (recipes.same) {
                const which = plural(recipes.same, 'other changed recipe');
                card.appendChild(panelNote(`${which}: still on the same side of zero`));
            }
            if (recipes.unpriced.length) {
                card.appendChild(panelNote(`Changed but unpriced: ${recipes.unpriced.join(', ')}`));
            }
        }
        if (recheck.length) {
            const card = panelCard(body, 'Recheck');
            for (const { what, why } of recheck) card.appendChild(text(`${what}: ${why}`));
        }
        const added = [];
        if (fresh.items) added.push(plural(fresh.items, 'new item'));
        if (fresh.actions) added.push(plural(fresh.actions, 'new action'));
        if (added.length) body.appendChild(panelNote(added.join(' and ')));
        if (report.unchecked.length) {
            body.appendChild(panelNote(`Could not be read, so not checked: ${report.unchecked.join(', ')}`));
        }
    }
}

export default new PatchChanges();
