/**
 * Dungeon token spend planner.
 *
 * "What should I buy with these tokens?" — the token tooltip ranks the shop by
 * gold per token, but the best-ranked item may trade a handful a week, and a
 * stack of fifty of it is not fifty sales. This panel plans the whole stack:
 * the most net gold it can buy, each item held to what the market could take
 * from you in a window (a share of the pooled history's traded volume, the
 * measurement the liquidity cap already uses), and says what is left over.
 *
 * ## Toolasha never buys
 *
 * A plan row opens the Shop on its Dungeon tab, opens the item's card (which
 * only shows the game's buy dialog — no game action) and types the quantity.
 * Pressing Buy is the player's click. When the card cannot be found the
 * quantity stays armed for the dialog the player opens; when the shop cannot be
 * reached the panel says the number to type instead.
 *
 * ## Values
 *
 * Unit values are a patient sale's: the current ask, one tick lower when
 * Sell: Patient −1 is chosen, or the player's custom price, less the market tax `calculatePriceAfterTax`
 * applies, which follows the server's patch gate. They are current sell prices,
 * not a walk down the order book — the panel says so.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import domObserver from '../../core/dom-observer.js';
import { formatKMB, formatWithSeparator } from '../../utils/formatters.js';
import { itemDailyVolume } from '../../utils/liquidity-cap.js';
import { createAutofillManager, findQuantityInput } from '../../utils/marketplace-autofill.js';
import { calculatePriceAfterTax, outputTaxRate } from '../../utils/profit-helpers.js';
import { createPanel, panelNote } from '../../utils/simple-panel.js';
import { styleGameButton } from '../../utils/game-look.js';
import { setReactInputValue } from '../../utils/react-input.js';
import { createTimerRegistry } from '../../utils/timer-registry.js';
import { tokenPriceOf, tokenPricingSide } from '../../utils/token-valuation.js';
import { isPatientTickOn } from '../../utils/patient-tick.js';

import { openShopTab, setShopFilter } from '../../utils/tester-shop-nav.js';
import { availableDungeonTokens, dungeonShopOffers, ownedTokenCount } from './dungeon-shop-offers.js';
import {
    DEFAULT_CAP_DAYS,
    DEFAULT_CAP_SHARE_PERCENT,
    DEFAULT_HOLD_PERCENT,
    planTokenSpend,
    volumeCap,
} from './dungeon-shop-plan.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';

/** The feature's switch; also gates the tooltip hint line */
export const PLANNER_SETTING = 'dungeonShopPlanner';
export const DAYS_SETTING = 'dungeonShopPlanner_days';
export const SHARE_SETTING = 'dungeonShopPlanner_sharePercent';
export const UNMEASURED_SETTING = 'dungeonShopPlanner_includeUnmeasured';
export const HOLD_SETTING = 'dungeonShopPlanner_holdPercent';
export const SKIP_ESSENCE_SETTING = 'dungeonShopPlanner_skipEssence';

/** The Shop tab the dungeon items are sold on */
export const DUNGEON_TAB_LABEL = /^\s*dungeons?\s*$/i;

const BUTTON_CLASS = 'toolasha-dungeon-plan-spend';
const MUTED = 'rgba(232, 236, 245, 0.5)';
const WARN = '#ffb74d';

const timerRegistry = createTimerRegistry();

/** Resolve after `ms`, through the registry so a teardown cancels it */
function wait(ms) {
    return new Promise((resolve) => {
        timerRegistry.scheduleTimeout(resolve, ms);
    });
}

const PRICING_KEYS = ['profitCalc_pricingMode', 'expectedValue_respectPricingMode'];

/**
 * Whether the plan sells one tick under the ask: the Sell dropdown is on Patient −1 and shop prices follow it.
 * @returns {boolean}
 */
function sellsOneTickLower() {
    return tokenPricingSide(...PRICING_KEYS) === 'ask' && isPatientTickOn('sell');
}

/**
 * The plan's pricer. The plan is about selling over days, so it reads the ask whatever the Sell dropdown says;
 * when that dropdown is a patient one, its −1 tick counts, as it does on the token tooltip and the badge.
 * @returns {function(string): number|null}
 */
function planPriceOf() {
    return sellsOneTickLower() ? tokenPriceOf(...PRICING_KEYS) : tokenPriceOf(...PRICING_KEYS, 'ask');
}

const REASON_TEXT = {
    skipped: 'skipped',
    volume: 'volume cap',
    tokens: 'out of tokens',
    'no-price': 'no market price',
    unprofitable: 'no value',
    'no-volume': 'no volume data',
};

/**
 * The dungeon-shop spend planner: a floating panel, a "Plan spend" button on
 * the Shop's Dungeon tab, and the row click that arms the game's buy dialog.
 */
class DungeonShopPlanner {
    constructor() {
        this.panel = null;
        this.autofill = null;
        this.unregisters = [];
        this.tokenHrid = null;
        /** @type {Map<string, Object>} itemHrid → volume measurement */
        this.volumes = new Map();
        /** @type {Set<string>} itemHrids being measured */
        this.measuring = new Set();
        /** @type {Set<string>} Tokens whose measuring has been started since load or the last source change */
        this.measureAttempted = new Set();
        this.status = '';
        this.lastPlan = null;
        this.initialized = false;
        /** @type {string|null} The token `measure` should be running for once its loop is free */
        this.pendingToken = null;
        /** Whether a `measure` loop is currently running, so a second call joins it rather than racing it */
        this.measureLoopRunning = false;
    }

    /** Set up the button observer and the panel shell */
    initialize() {
        if (this.initialized) return;
        this.initialized = true;
        this.generation = (this.generation || 0) + 1;

        this.autofill = createAutofillManager('DungeonShopPlanner');
        // No token is asked for from the palette, so `open` falls back to the
        // one the character holds most of — the same default the Shop button
        // lands on when it has never been pressed
        registerCommand({
            name: 'Dungeon token spend plan',
            hint: 'How to spend the dungeon tokens you hold, best first',
            run: () => (this.panel?.isOpen?.() ? this.panel.hide() : this.open()),
        });
        this.panel = createPanel({
            id: 'dungeon-shop-planner',
            title: 'Dungeon token spend plan',
            size: { width: 470, height: 440 },
            refreshMs: 5000,
            draw: (body) => this.draw(body),
        });

        this.unregisters.push(
            domObserver.onClass('DungeonShopPlanner_tabs', 'MuiTabs-flexContainer', () => this.scanShopTabs(), {
                debounce: true,
            })
        );
        this.unregisters.push(domObserver.onReady('DungeonShopPlanner_catchUp', () => this.scanShopTabs()));
    }

    /** Undo everything `initialize` did */
    cleanup() {
        unregisterCommand('Dungeon token spend plan');
        for (const unregister of this.unregisters.splice(0)) {
            try {
                unregister?.();
            } catch (error) {
                console.error('[DungeonShopPlanner] Unregister failed:', error);
            }
        }
        document.querySelectorAll(`.${BUTTON_CLASS}`).forEach((el) => el.remove());
        this.panel?.destroy();
        this.panel = null;
        this.autofill?.cleanup();
        this.autofill = null;
        this.volumes.clear();
        this.measuring.clear();
        this.measureAttempted.clear();
        // A fresh initialize must see its first source sync as a change again
        this.volumesSource = undefined;
        this.status = '';
        this.initialized = false;
        this.pendingToken = null;
        timerRegistry.clearAll();
    }

    /**
     * Put a "Plan spend" button beside the Shop's tab strip, shown while the
     * Dungeon tab is the selected one.
     */
    scanShopTabs() {
        for (const strip of document.querySelectorAll('.MuiTabs-flexContainer[role="tablist"]')) {
            const dungeonTab = findDungeonTab(strip);
            if (!dungeonTab || !strip.closest('[class*="ShopPanel"]')) continue;

            const tabsRoot = strip.closest('.MuiTabs-root') || strip;
            let button = tabsRoot.nextElementSibling;
            if (!button?.classList?.contains(BUTTON_CLASS)) {
                button = createPlanButton(() => this.open());
                tabsRoot.insertAdjacentElement('afterend', button);
                // Selecting a tab re-renders only the panel below, not the
                // strip, so visibility follows clicks on the strip itself
                const onTabClick = () => setTimeout(() => syncButton(strip, button), 50);
                strip.addEventListener('click', onTabClick);
                // A disable leaves the Shop mounted; the listener must not outlive the button
                this.unregisters.push(() => strip.removeEventListener('click', onTabClick));
            }
            syncButton(strip, button);
        }
    }

    /**
     * Open the panel, on the token asked for or the one the character holds most of.
     * @param {string} [tokenHrid] - A dungeon token
     */
    open(tokenHrid = null) {
        this.tokenHrid = tokenHrid || this.tokenHrid || mostHeldToken();
        // Marked before the draw, so the draw does not queue a second pass
        // that would interrupt this one and ask for its first item again
        this.syncVolumeSource();
        this.measureAttempted.add(this.tokenHrid);
        this.panel?.show();
        this.measure(this.tokenHrid);
    }

    /** The planner's current inputs, from settings */
    options() {
        return {
            days: clampNumber(config.getSettingValue(DAYS_SETTING, DEFAULT_CAP_DAYS), 0.1, 365, DEFAULT_CAP_DAYS),
            sharePercent: clampNumber(
                config.getSettingValue(SHARE_SETTING, DEFAULT_CAP_SHARE_PERCENT),
                0.1,
                100,
                DEFAULT_CAP_SHARE_PERCENT
            ),
            includeUnmeasured: config.getSetting(UNMEASURED_SETTING, false) === true,
            // 0 is a real, distinct value here (the threshold off) rather than "unset", so it
            // is clamped rather than treated as invalid the way `clampNumber` treats a stored 0
            holdPercent: clampHoldPercent(config.getSettingValue(HOLD_SETTING, DEFAULT_HOLD_PERCENT)),
            skipEssence: config.getSetting(SKIP_ESSENCE_SETTING, false) === true,
        };
    }

    /**
     * Forget measured volumes when the price-history source changes or pooled history
     * is turned on or off: mooket I has no volume at all, and nothing is measured while
     * pooled history is off, so a cap from before the switch must not outlive it.
     */
    syncVolumeSource() {
        // Whether pooled history is on counts too: measured while it was off, every
        // item came back unknown
        const source = `${config.getSetting('market_historySource') ?? ''}|${Boolean(config.getSetting('market_historyVolumeFromMooket2'))}|${Boolean(
            config.getSetting('market_pooledHistory')
        )}`;
        if (source === this.volumesSource) return;
        this.volumesSource = source;
        this.volumes.clear();
        // Lookups still in flight answer for the old source; let them be asked again
        this.measuring.clear();
        // and an open panel re-measures on its next draw under the new source
        this.measureAttempted.clear();
    }

    /**
     * Fetch the traded volume of every priced item this token buys, once each.
     *
     * Serialized across calls: switching the token picker while a previous
     * token's items are still being measured used to start a second loop
     * alongside the first, both racing on the same `volumes`/`measuring`
     * state. A call while a loop is already running only records the token it
     * wants and returns — the running loop picks it up as soon as it is free,
     * so there is ever only one loop in flight.
     *
     * @param {string} tokenHrid - A dungeon token
     * @returns {Promise<void>}
     */
    async measure(tokenHrid) {
        this.pendingToken = tokenHrid;
        if (this.measureLoopRunning) return;

        this.measureLoopRunning = true;
        try {
            while (this.pendingToken) {
                const target = this.pendingToken;
                this.pendingToken = null;
                await this.measureOnce(target);
            }
        } finally {
            this.measureLoopRunning = false;
        }
    }

    /**
     * One pass measuring `tokenHrid`'s items, abandoned early if a newer
     * `measure` call names a different token while it is running.
     * @param {string} tokenHrid - A dungeon token
     * @returns {Promise<void>}
     */
    async measureOnce(tokenHrid) {
        this.syncVolumeSource();
        const wanted = dungeonShopOffers(tokenHrid, planPriceOf()).filter(
            (offer) => offer.askPrice > 0 && !this.volumes.has(offer.itemHrid) && !this.measuring.has(offer.itemHrid)
        );
        for (const offer of wanted) this.measuring.add(offer.itemHrid);
        if (wanted.length) this.panel?.render();

        // One at a time: the pooled-history host has refused bursts before
        const source = this.volumesSource;
        for (const offer of wanted) {
            // A newer target has arrived; let the loop in `measure` move on to
            // it instead of two passes competing for the same state
            if (this.pendingToken) break;
            const volume = await itemDailyVolume(offer.itemHrid, 0);
            if (!this.initialized) break;
            // The source changed while this was measuring: its answers belong to the old one
            if (this.volumesSource !== source) break;
            // Only a measurement is kept; an unknown answer (history off, host down,
            // cooling down) is asked again next time the planner opens
            if (volume?.known) this.volumes.set(offer.itemHrid, volume);
            this.measuring.delete(offer.itemHrid);
            this.panel?.render();
        }
        // Whatever this pass did not get to (abandoned, disabled, source
        // switch) must not stay stuck "measuring" — a later pass has to be
        // free to ask again.
        for (const offer of wanted) this.measuring.delete(offer.itemHrid);
    }

    /**
     * The plan for a token, from what is known right now.
     * @param {string} tokenHrid - A dungeon token
     * @returns {Object} `planTokenSpend`'s result plus `tokens` and `measuring`
     */
    plan(tokenHrid) {
        this.syncVolumeSource();
        const options = this.options();
        const offers = dungeonShopOffers(tokenHrid, planPriceOf()).map((offer) => ({
            itemHrid: offer.itemHrid,
            name: offer.name,
            cost: offer.cost,
            outputCount: offer.outputCount,
            netValue: offer.askPrice > 0 ? calculatePriceAfterTax(offer.askPrice) * (offer.outputCount || 1) : null,
        }));
        const caps = {};
        for (const offer of offers) {
            if (this.volumes.has(offer.itemHrid)) {
                caps[offer.itemHrid] = volumeCap(this.volumes.get(offer.itemHrid), options);
            } else if (!this.measuring.has(offer.itemHrid)) {
                // Asked and not answered: unknown this time, and asked again on the next open
                caps[offer.itemHrid] = volumeCap({ itemHrid: offer.itemHrid, unitsPerDay: 0, known: false }, options);
            }
        }
        const tokens = ownedTokenCount(tokenHrid);
        return {
            ...planTokenSpend({
                offers,
                tokens,
                caps,
                holdPercent: options.holdPercent,
                skip: options.skipEssence ? offers.filter((o) => isEssence(o.itemHrid)).map((o) => o.itemHrid) : null,
            }),
            tokens,
            options,
            measuring: offers.filter((offer) => this.measuring.has(offer.itemHrid)).length,
        };
    }

    /**
     * Draw the panel body.
     * @param {HTMLElement} body - The panel's body
     */
    draw(body) {
        const tokenHrid = this.tokenHrid || mostHeldToken();
        this.tokenHrid = tokenHrid;
        // A panel left open is reopened on page load by the panel shell itself,
        // which never goes through `open()` — so nothing was ever measured and
        // every row read "no volume data". Measure a token the first time it is
        // drawn; after that, retries stay on the explicit open/picker paths so
        // the 5 s refresh cannot hammer the history host.
        // Synced first: its first run (or a source change) clears the attempts,
        // and doing that after recording one would queue the measure twice
        this.syncVolumeSource();
        if (tokenHrid && !this.measureAttempted.has(tokenHrid)) {
            this.measureAttempted.add(tokenHrid);
            // Deferred past this draw: `measure` renders synchronously before
            // its first await, and a render nested inside this draw would clear
            // and refill the body, then this draw would append a second copy
            queueMicrotask(() => {
                if (this.initialized) this.measure(tokenHrid);
            });
        }
        const result = this.plan(tokenHrid);
        this.lastPlan = result;

        body.appendChild(this.drawControls(tokenHrid, result.options));

        const held = document.createElement('div');
        held.textContent = `${formatWithSeparator(result.tokens)} ${itemName(tokenHrid)}s held`;
        body.appendChild(held);

        if (!result.rows.length) {
            body.appendChild(panelNote('The Dungeon shop sells nothing for this token, or game data is not loaded.'));
            return;
        }

        body.appendChild(this.drawTable(result));

        const summary = document.createElement('div');
        summary.style.fontWeight = 'bold';
        let summaryText = `Spend ${formatWithSeparator(result.spent)} → ~${formatKMB(result.gold)} gold after tax`;
        if (result.held > 0) {
            summaryText +=
                ` · ${formatWithSeparator(result.held)} held for next run` +
                ` (below ${result.options.holdPercent}% of the best gold/token)`;
        }
        if (result.leftover > 0 || result.held === 0) {
            summaryText += ` · ${formatWithSeparator(result.leftover)} left over`;
        }
        summary.textContent = summaryText;
        body.appendChild(summary);

        const next = result.rows.find((row) => row.quantity > 0);
        if (next) {
            const openNext = document.createElement('button');
            openNext.type = 'button';
            openNext.className = 'toolasha-dungeon-plan-open-next';
            openNext.textContent = `Buy best: ${next.name} × ${formatWithSeparator(next.quantity)}`;
            openNext.title = 'Opens its buy dialog in the Dungeon shop with the quantity filled in. You press Buy.';
            styleGameButton(openNext, 'primary', true);
            openNext.style.margin = '4px 0';
            openNext.addEventListener('click', () => this.openInShop(next));
            body.appendChild(openNext);
        }

        if (result.measuring > 0) {
            body.appendChild(panelNote(`Measuring traded volume for ${result.measuring} item(s)…`));
        }
        if (result.rows.some((row) => row.reason === 'no-volume')) {
            body.appendChild(
                panelNote('Items with no volume data are capped at 0. Tick "include unmeasured" to plan them uncapped.')
            );
        }
        if (this.status) {
            const status = document.createElement('div');
            status.style.color = WARN;
            status.textContent = this.status;
            body.appendChild(status);
        }

        const taxPercent = Math.round(outputTaxRate() * 1000) / 10;
        body.appendChild(
            panelNote(
                `Values are current ask prices${sellsOneTickLower() ? ' one tick lower' : ''}, or your custom prices, less ${taxPercent}% market tax — sell prices, not a walk down the ` +
                    `order book. Caps: ${result.options.sharePercent}% of ${result.options.days} day(s) of traded ` +
                    'volume. The plan is for the most gold in all, so an item with less gold per token is picked when it ' +
                    "uses your tokens better. Buy opens the item's buy dialog with the quantity filled in; you press Buy there."
            )
        );
    }

    /**
     * Token picker, window, share and the unmeasured switch.
     * @param {string} tokenHrid - The token shown
     * @param {Object} options - Current planner options
     * @returns {HTMLElement}
     */
    drawControls(tokenHrid, options) {
        const row = document.createElement('div');
        Object.assign(row.style, { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' });

        const select = document.createElement('select');
        select.className = 'toolasha-dungeon-plan-token';
        for (const hrid of availableDungeonTokens()) {
            const option = document.createElement('option');
            option.value = hrid;
            option.textContent = `${itemName(hrid)} (${formatWithSeparator(ownedTokenCount(hrid))})`;
            option.selected = hrid === tokenHrid;
            select.appendChild(option);
        }
        select.addEventListener('change', () => {
            this.tokenHrid = select.value;
            this.status = '';
            // As in open(): this path measures explicitly, the draw must not too
            this.syncVolumeSource();
            this.measureAttempted.add(select.value);
            this.panel?.render();
            this.measure(select.value);
        });
        row.appendChild(select);

        row.appendChild(
            numberField('Days', options.days, 'toolasha-dungeon-plan-days', (value) => {
                config.setSettingValue(DAYS_SETTING, value);
                this.panel?.render();
            })
        );
        row.appendChild(
            numberField('% of volume', options.sharePercent, 'toolasha-dungeon-plan-share', (value) => {
                config.setSettingValue(SHARE_SETTING, value);
                this.panel?.render();
            })
        );
        row.appendChild(
            numberField(
                '% of best',
                options.holdPercent,
                'toolasha-dungeon-plan-hold',
                (value) => {
                    config.setSettingValue(HOLD_SETTING, value);
                    this.panel?.render();
                },
                { allowZero: true }
            )
        );

        const label = document.createElement('label');
        Object.assign(label.style, { display: 'flex', gap: '3px', alignItems: 'center', cursor: 'pointer' });
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.className = 'toolasha-dungeon-plan-unmeasured';
        box.checked = options.includeUnmeasured;
        box.addEventListener('change', () => {
            config.setSetting(UNMEASURED_SETTING, box.checked);
            this.panel?.render();
        });
        label.append(box, document.createTextNode('include unmeasured'));
        row.appendChild(label);

        row.appendChild(
            checkboxField('skip essence', options.skipEssence, 'toolasha-dungeon-plan-skip-essence', (checked) => {
                config.setSetting(SKIP_ESSENCE_SETTING, checked);
                this.panel?.render();
            })
        );

        return row;
    }

    /**
     * The plan table.
     * @param {Object} result - The plan
     * @returns {HTMLElement}
     */
    drawTable(result) {
        const table = document.createElement('table');
        Object.assign(table.style, { width: '100%', borderCollapse: 'collapse' });
        const head = table.insertRow();
        for (const [text, align] of [
            ['Item', 'left'],
            ['Qty', 'right'],
            ['Tokens', 'right'],
            ['Gold', 'right'],
            ['Gold/Token', 'right'],
            ['Cap', 'right'],
            ['', 'right'],
        ]) {
            const th = document.createElement('th');
            th.textContent = text;
            Object.assign(th.style, { textAlign: align, padding: '2px 4px', color: MUTED, fontWeight: 'normal' });
            head.appendChild(th);
        }

        for (const planRow of result.rows) {
            const tr = table.insertRow();
            tr.className = 'toolasha-dungeon-plan-row';
            tr.dataset.itemHrid = planRow.itemHrid;
            const planned = planRow.quantity > 0;
            if (!planned) tr.style.color = MUTED;
            if (planned) {
                tr.style.cursor = 'pointer';
                tr.title = `Open ${planRow.name} in the Dungeon shop with ${planRow.quantity} filled in`;
                tr.addEventListener('click', () => this.openInShop(planRow));
            }

            const cells = [
                planRow.name,
                planned ? formatWithSeparator(planRow.quantity) : '—',
                planned ? formatWithSeparator(planRow.tokens) : '',
                planned ? formatKMB(planRow.gold) : '',
                planRow.goldPerToken > 0 ? formatKMB(planRow.goldPerToken) : '',
                this.capText(planRow, result.options.holdPercent),
            ];
            cells.forEach((text, index) => {
                const td = tr.insertCell();
                td.textContent = text;
                Object.assign(td.style, { padding: '2px 4px', textAlign: index === 0 ? 'left' : 'right' });
                if (index === 5 && planRow.measured === false && planRow.cap === Number.POSITIVE_INFINITY) {
                    td.style.color = WARN;
                }
            });
            const action = tr.insertCell();
            action.style.padding = '2px 0 2px 4px';
            if (planned) {
                const buy = document.createElement('button');
                buy.type = 'button';
                buy.className = 'toolasha-dungeon-plan-buy';
                buy.textContent = 'Buy';
                buy.title = tr.title;
                styleGameButton(buy, 'quiet', true);
                buy.addEventListener('click', (event) => {
                    // The row's own click would open it a second time
                    event.stopPropagation();
                    this.openInShop(planRow);
                });
                action.appendChild(buy);
            }
        }
        return table;
    }

    /**
     * What the Cap cell says for a row.
     * @param {Object} planRow - One plan row
     * @param {number} holdPercent - The hold threshold in effect, for the below-threshold note
     * @returns {string}
     */
    capText(planRow, holdPercent) {
        if (planRow.reason === 'skipped') return REASON_TEXT.skipped;
        if (this.measuring.has(planRow.itemHrid)) return 'measuring…';
        if (planRow.reason === 'no-price' || planRow.reason === 'unprofitable') return REASON_TEXT[planRow.reason];
        if (!planRow.measured && planRow.reason !== 'below-threshold') {
            return planRow.cap === Number.POSITIVE_INFINITY ? 'unmeasured, uncapped' : REASON_TEXT['no-volume'];
        }
        const capNote = planRow.measured
            ? `${formatWithSeparator(planRow.cap)} (~${
                  planRow.unitsPerDay >= 1 ? Math.round(planRow.unitsPerDay) : planRow.unitsPerDay.toFixed(2)
              }/day)`
            : 'unmeasured, uncapped';
        if (planRow.reason === 'below-threshold') {
            return `${capNote} · below ${holdPercent}% of best`;
        }
        const suffix = planRow.reason === 'volume' ? ' ◂' : '';
        return `${capNote}${suffix}`;
    }

    /**
     * Open a planned item in the Shop's Dungeon tab with its quantity armed.
     * Never presses the card or Buy.
     * @param {Object} planRow - One plan row with a quantity
     * @returns {Promise<void>}
     */
    async openInShop(planRow) {
        const quantity = planRow.quantity;
        // A character switch during the shop wait re-initializes the feature; this click
        // then belongs to the character who left and must not arm the new one's buy box
        const generation = this.generation;
        this.status = `Opening the Dungeon shop for ${planRow.name}…`;
        this.panel?.render();

        let tab = null;
        try {
            tab = await openShopTab(DUNGEON_TAB_LABEL, () => !this.initialized || this.generation !== generation);
        } catch (error) {
            console.error('[DungeonShopPlanner] Opening the shop failed:', error);
        }
        if (!this.initialized || this.generation !== generation) return;
        if (!tab) {
            this.status = `Shop not found — buy ${planRow.name} and type ${quantity} in the quantity box.`;
            this.panel?.render();
            return;
        }

        // Armed after the tab is selected: selecting a shop tab is what clears
        // an armed quantity. Kept as the fallback for a card this cannot find.
        const filtered = setShopFilter(planRow.name);
        this.autofill.initialize();
        this.autofill.setQuantity(quantity, { itemHrid: planRow.itemHrid });

        // Open the item's card: that only shows the game's buy dialog, it buys nothing
        let card = findShopCard(planRow.itemHrid);
        for (let i = 0; i < 20 && !card; i++) {
            await wait(100);
            if (!this.initialized || this.generation !== generation) return;
            card = findShopCard(planRow.itemHrid);
        }
        if (!card) {
            this.status =
                `${filtered ? 'Shop filtered to' : 'Find'} ${planRow.name}: click its card and the quantity box will ` +
                `read ${quantity} (if not, type it). Press Buy yourself.`;
            this.panel?.render();
            return;
        }
        card.scrollIntoView?.({ block: 'center' });
        card.click();

        let modal = null;
        for (let i = 0; i < 20 && !modal; i++) {
            await wait(100);
            if (!this.initialized || this.generation !== generation) return;
            modal = openBuyDialog();
        }
        const input = modal ? findQuantityInput(modal) : null;
        if (!input) {
            this.status = `Click ${planRow.name}'s card and type ${quantity} in the quantity box. Press Buy yourself.`;
            this.panel?.render();
            return;
        }
        // The autofill may have filled it already; writing it again is harmless
        if (input.value !== String(quantity)) {
            setReactInputValue(input, String(quantity), { dispatchInput: true, dispatchChange: true });
        }
        // Filled for this one dialog; a later one for the same item is the player's own
        this.autofill.clearQuantity();
        this.status = `${planRow.name} × ${formatWithSeparator(quantity)} is in the buy dialog. Press Buy yourself.`;
        this.panel?.render();
    }
}

/**
 * The Dungeon tab in a tab strip.
 * @param {Element} strip - A MUI tab strip
 * @returns {HTMLElement|null}
 */
function findDungeonTab(strip) {
    return Array.from(strip.children).find((el) => DUNGEON_TAB_LABEL.test(el.textContent || '')) || null;
}

/**
 * Whether an item is a dungeon essence (the cheap per-token filler the shop sells).
 * @param {string} itemHrid - An item
 * @returns {boolean}
 */
export function isEssence(itemHrid) {
    return /_essence$/.test(itemHrid || '');
}

/**
 * The Shop's card for an item, on screen, found by its icon sprite rather than
 * its name, which the game may show in another language.
 * @param {string} itemHrid - An item
 * @returns {HTMLElement|null}
 */
export function findShopCard(itemHrid) {
    const slug = String(itemHrid || '')
        .split('/')
        .pop();
    if (!slug) return null;
    for (const card of document.querySelectorAll('[class*="ShopPanel_shopItem__"]')) {
        if (card.offsetParent === null) continue;
        const use = card.querySelector('[class*="ShopPanel_itemContainer"] use') || card.querySelector('use');
        const href = use?.getAttribute('href') || use?.getAttribute('xlink:href') || '';
        if (href.split('#')[1] === slug) return card;
    }
    return null;
}

/**
 * The buy dialog on screen. Fixed-position, so `offsetParent` is null even
 * when shown; being drawn is the test.
 * @returns {HTMLElement|null}
 */
function openBuyDialog() {
    return (
        Array.from(document.querySelectorAll('[class*="Modal_modalContainer"]')).find(
            (el) => el.getClientRects().length > 0 && /quantity/i.test(el.textContent || '')
        ) || null
    );
}

/**
 * A labelled checkbox that reports on change.
 * @param {string} labelText - Label
 * @param {boolean} checked - Current state
 * @param {string} className - For tests and styling
 * @param {Function} onChange - `(boolean) => void`
 * @returns {HTMLElement}
 */
function checkboxField(labelText, checked, className, onChange) {
    const label = document.createElement('label');
    Object.assign(label.style, { display: 'flex', gap: '3px', alignItems: 'center', cursor: 'pointer' });
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = className;
    box.checked = checked;
    box.addEventListener('change', () => onChange(box.checked));
    label.append(box, document.createTextNode(labelText));
    return label;
}

/**
 * Show the button only while the Dungeon tab is selected.
 * @param {Element} strip - The Shop's tab strip
 * @param {HTMLElement} button - The Plan spend button
 */
function syncButton(strip, button) {
    const tab = findDungeonTab(strip);
    button.style.display = tab?.getAttribute('aria-selected') === 'true' ? '' : 'none';
}

/**
 * @param {Function} onClick - Opens the panel
 * @returns {HTMLButtonElement}
 */
function createPlanButton(onClick) {
    const button = document.createElement('button');
    button.className = BUTTON_CLASS;
    button.type = 'button';
    button.textContent = 'Plan spend';
    button.title = 'Plan what to buy with your dungeon tokens, capped by market volume';
    styleGameButton(button, 'primary', true);
    button.style.margin = '4px 8px';
    button.addEventListener('click', (event) => {
        event.stopPropagation();
        onClick();
    });
    return button;
}

/**
 * A small labelled number box that reports on change.
 * @param {string} labelText - Label
 * @param {number} value - Current value
 * @param {string} className - For tests and styling
 * @param {Function} onChange - `(number) => void`, only for a valid value
 * @param {Object} [options]
 * @param {boolean} [options.allowZero=false] - Accept 0 as a real value instead of discarding it
 * @returns {HTMLElement}
 */
function numberField(labelText, value, className, onChange, { allowZero = false } = {}) {
    const label = document.createElement('label');
    Object.assign(label.style, { display: 'flex', gap: '3px', alignItems: 'center' });
    const input = document.createElement('input');
    input.type = 'number';
    input.className = className;
    input.value = String(value);
    input.min = '0';
    input.step = 'any';
    input.style.width = '52px';
    input.addEventListener('change', () => {
        // A cleared box reads as '' and Number('') is 0, which allowZero fields take as "off"
        const next = input.value.trim() === '' ? NaN : Number(input.value);
        if (Number.isFinite(next) && (next > 0 || (allowZero && next === 0))) onChange(next);
        else input.value = String(value);
    });
    label.append(document.createTextNode(labelText), input);
    return label;
}

/**
 * @param {*} value - A stored setting
 * @param {number} min - Lowest allowed
 * @param {number} max - Highest allowed
 * @param {number} fallback - When the stored value is not a number
 * @returns {number}
 */
function clampNumber(value, min, max, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return fallback;
    return Math.min(max, Math.max(min, number));
}

/**
 * Like `clampNumber`, but 0 is a real, distinct value (the hold threshold off)
 * rather than "unset" — only a non-finite stored value falls back to the default.
 * @param {*} value - A stored setting
 * @returns {number} Clamped to [0, 100]
 */
function clampHoldPercent(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return DEFAULT_HOLD_PERCENT;
    return Math.min(100, Math.max(0, number));
}

/** The dungeon token the character holds most of, the first one when none */
function mostHeldToken() {
    const tokens = availableDungeonTokens();
    let best = tokens[0];
    let bestCount = -1;
    for (const hrid of tokens) {
        const count = ownedTokenCount(hrid);
        if (count > bestCount) {
            best = hrid;
            bestCount = count;
        }
    }
    return best;
}

/**
 * @param {string} hrid - An item
 * @returns {string} Its display name
 */
function itemName(hrid) {
    return dataManager.getInitClientData?.()?.itemDetailMap?.[hrid]?.name || hrid.split('/').pop();
}

const dungeonShopPlanner = new DungeonShopPlanner();

export { dungeonShopPlanner };

export default {
    name: 'Dungeon Shop Planner',
    initialize: async () => {
        dungeonShopPlanner.initialize();
    },
    cleanup: () => {
        dungeonShopPlanner.cleanup();
    },
    disable: () => {
        dungeonShopPlanner.cleanup();
    },
};
