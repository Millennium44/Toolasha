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
import { runInBackground, yieldToEventLoop } from '../../utils/background-work.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';
import { formatKMB } from '../../utils/formatters.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { ROW_COLORS } from '../../utils/overlay-format.js';
import { PRODUCTION_TYPES } from '../../utils/profit-constants.js';
import { createPanel, panelCard, panelNote } from '../../utils/simple-panel.js';
import { showToast } from '../../utils/toast.js';
import { recheckLines, recipeFlips, touching } from './patch-impact.js';
import { collectMine } from './patch-mine.js';
import { advance, compareStamp, isUpToDate, mark, openRecord, timeOf, viewOf } from './patch-record.js';
import { cutTables, joinPatches, keptFields, netChanges } from './patch-tables.js';

export const PATCH_CHANGES_SETTING = 'patchChanges';

/** One record for the device. The store is never synced (`DEVICE_ONLY_STORES` in sync-ownership.js) */
export const RECORD_KEY = 'patchChanges';
export const RECORD_STORE = 'actionProgress';

const COMMAND_NAME = 'What the patch changed';
const PANEL_ID = 'patch-changes';

/** Costing recipes hands the page back when it has held it this long */
const SLICE_MS = 12;

/** Alchemy rows written out; a change of every item's numbers would be hundreds */
const MAX_ALCHEMY_ROWS = 30;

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
            const stored = await this.updateRecord(run);
            if (!stored || !this.isCurrent(run)) return;
            this.report = null;
            if (this.isShown()) {
                // An open panel shows it already; load() waits for this check, so it is not awaited here
                queueMicrotask(() => this.isCurrent(run) && this.load());
            } else await this.notify(run, stored);
        });
        this.checked = checked;
        return checked;
    }

    /** The game data in hand, as the record asks about it, its tables not cut yet */
    liveOf(run) {
        return {
            fields: keptFields(),
            stamp: dataManager.getInitClientData()?.versionTimestamp,
            server: rulesServer(),
            characterId: run.characterId,
        };
    }

    /**
     * Bring the record up to the game data in hand. At most logins that is one read: no table is cut or parsed.
     * @returns {Promise<Object|null>} The record as stored afterwards; null when that is not known
     */
    async updateRecord(run) {
        const clientData = dataManager.getInitClientData();
        if (!rulesServer() || !clientData) return null;
        const read = await storage.tryGet(RECORD_KEY, RECORD_STORE);
        // Not read is not absent: writing now would replace a copy nobody has looked at
        if (!read || !this.isCurrent(run)) return null;

        const live = this.liveOf(run);
        if (isUpToDate(read.value, live)) return read.value;
        live.tables = cutTables(clientData);
        // Worked out on what is stored at that moment: another tab may have written it since
        const done = await storage.update(RECORD_KEY, (stored) => advance(stored, live), RECORD_STORE);
        return done?.value ?? null;
    }

    /** How the game data in use stands to the record; only when it is the same can the record speak about it */
    sideOf(record) {
        return compareStamp(dataManager.getInitClientData()?.versionTimestamp, record);
    }

    /** The one-time notice of the updates it has not dealt with yet, when they touch something of this character's */
    async notify(run, stored) {
        // Asked before the tables are parsed: at most logins there is nothing to say
        if (!viewOf(stored, run.characterId).news.length || this.sideOf(stored) !== 'same') return;
        const { state, record } = openRecord(stored);
        if (state !== 'ok') return;
        const view = viewOf(record, run.characterId);
        // The panel adds up everything unread; the notice says only what is new
        const report = await this.buildReport(run, record, view.news);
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
        if (report.alchemy.length) parts.push(plural(report.alchemy.length, 'alchemy item'));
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
            if (report.last) {
                await storage.update(
                    RECORD_KEY,
                    (stored) => mark(stored, run.characterId, report.last, { read: true }),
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
        if (state === 'bad' || record.server !== rulesServer()) {
            // Its text is not looked at when the build is the same, so it is found here, and replaced
            await this.replaceDamaged(run);
            return { state: 'damaged' };
        }
        const side = this.sideOf(record);
        if (side !== 'same') return { state: side === 'older' ? 'older' : 'uncompared', since: record.stamp };
        const view = viewOf(record, run.characterId);
        if (!view.patches.length) return { state: record.lost || 'none', since: record.stamp };
        const report = await this.buildReport(run, record, view.patches);
        return report ? { ...report, last: view.last } : { state: 'failed' };
    }

    /** Start over from the game data in hand; `advance` does so only when what is stored is still damaged */
    async replaceDamaged(run) {
        const live = { ...this.liveOf(run), tables: cutTables(dataManager.getInitClientData()) };
        await storage.update(
            RECORD_KEY,
            (stored) => (openRecord(stored).state === 'bad' ? advance(stored, live) : undefined),
            RECORD_STORE
        );
    }

    /** What these updates did to the character logged in; null when it is no longer that character */
    async buildReport(run, record, patches) {
        const joined = joinPatches(patches);
        const net = netChanges(joined, record);
        const mine = await collectMine(run.characterId);
        if (!this.isCurrent(run)) return null;
        const impact = touching(net, record.tables, mine);
        const recipes = await this.recipes(run, net, joined, mine);
        if (!this.isCurrent(run)) return null;
        return {
            state: 'ok',
            since: patches[0].from,
            unchecked: mine.unchecked,
            recipes,
            ...impact,
        };
    }

    /** The recipe part, or null when it cannot be worked out here */
    async recipes(run, net, joined, mine) {
        if (!net.changed.actions.size || isIronCowCharacter()) return null;
        const clientData = dataManager.getInitClientData();
        if (!marketAPI.isLoaded()) await marketAPI.fetch();
        if (!this.isCurrent(run)) return null;
        let since = performance.now();
        const breathe = async () => {
            if (performance.now() - since < SLICE_MS) return;
            await yieldToEventLoop();
            since = performance.now();
        };
        return recipeFlips(net, {
            clientData,
            fields: (joined.fields.actions || []).filter((field) => keptFields().actions.includes(field)),
            skills: mine.skills,
            types: PRODUCTION_TYPES,
            profitPerHour,
            breathe,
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
        const since = dayOf(report.since);
        const NEXT = 'The next update is compared with a new copy.';
        if (report.state === 'damaged') {
            return say(
                `The saved copy of the game data was damaged, so what the last update changed is unknown. ${NEXT}`
            );
        }
        if (report.state === 'recut') {
            return say(
                `Toollennium now keeps other numbers than before, so what the last update changed is unknown. ${NEXT}`
            );
        }
        if (report.state === 'uncompared') {
            return say(
                `The game data in use could not be compared with the saved copy of ${since}, so whether anything ` +
                    'changed is unknown. Reload to retry.'
            );
        }
        if (report.state === 'older') {
            return say(
                `The game data in use is older than that of ${since}, already seen here. Reload; if this stays, ` +
                    'the update was taken back, and the next one is compared again.'
            );
        }
        if (report.state === 'first')
            return say('Nothing to compare with yet. The next game update will be listed here.');
        if (report.state === 'none') {
            return say(`No change since the game data of ${since}. The next update will be listed here.`);
        }
        this.drawChanges(body, report);
    }

    drawChanges(body, report) {
        const { rows, recheck, recipes, alchemy, fresh } = report;
        body.appendChild(panelNote(`Changed since the game data of ${dayOf(report.since)}`));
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

        if (!rows.length && !recheck.length && !alchemy.length && !recipes?.flipped.length) {
            const nothing = 'Nothing you wear, use or have planned changed.';
            body.appendChild(
                text(report.changed || fresh.items || fresh.actions ? nothing : 'Nothing changed after all.')
            );
        }
        const listCard = (title, list, most = list.length) => {
            if (!list.length) return;
            const card = panelCard(body, title);
            for (const row of list.slice(0, most)) {
                card.appendChild(text(`${row.title} (${row.where})`));
                for (const line of row.lines) indented(card, line);
            }
            if (list.length > most) card.appendChild(panelNote(`and ${list.length - most} more`));
        };
        listCard('What you use', rows);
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
        listCard('Alchemy of items you hold, pinned or queued', alchemy, MAX_ALCHEMY_ROWS);
        if (recheck.length) {
            const card = panelCard(body, 'Recheck');
            for (const line of recheckLines(recheck)) card.appendChild(text(line));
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
