/**
 * Toolasha Entrypoint
 * Minimal bootstrap script that loads libraries and initializes features
 *
 * Libraries are loaded via @require in userscript header:
 * - Core (core modules, API)
 * - Utils (all utilities)
 * - Sim (combat simulation engine)
 * - Market (market, inventory, economy)
 * - Actions (production, gathering, alchemy)
 * - Combat (combat, stats, abilities)
 * - Guild (guild XP, credits, roster, trials, the Trial Sim, chat, the talisman window)
 * - UI (tasks, skills, settings, misc)
 */

// ---------------------------------------------------------------------------
// Library-load guard.
//
// The @require bundles populate window.Toolasha.{Core,Utils,…}. They load as raw
// repository content from a CDN, so a GitHub or CDN outage can leave one or more
// unset — and every read below would then throw a cryptic "window.Toolasha is
// undefined" with no hint why. Catch that here, tell the user what actually
// happened using nothing from the libraries (they are the thing missing), and —
// check GitHub's status page as one useful signal. It lives on separate
// infrastructure and stays up during a GitHub outage. (2026-08-17: a GitHub
// incident that 50%-errored raw content downloads
// broke the @require loads for everyone, presenting only as this cryptic throw.)
// ---------------------------------------------------------------------------

const REQUIRED_LIBRARIES = ['Core', 'Utils', 'Sim', 'SimUI', 'Market', 'Actions', 'Combat', 'Guild', 'UI'];

// toolasha-simui has no namespace of its own: it adds the simulator's interface to the Toolasha.Sim the
// engine library made, so it counts as loaded once its Combat Sim is there. A throw inside it would
// otherwise leave Toolasha.Sim looking whole and start the registry with no simulator.
const LIBRARY_LOADED = { SimUI: (ns) => Boolean(ns.Sim?.combatSim) };

/** Which required Toolasha bundle globals did not load. */
function missingLibraries(ns) {
    return REQUIRED_LIBRARIES.filter((lib) => !ns || !(LIBRARY_LOADED[lib] ? LIBRARY_LOADED[lib](ns) : ns[lib]));
}

/**
 * The console notice for a Chart.js that did not load, or null when it did.
 * Charts are optional: every chart site already skips drawing without it, so a
 * missing Chart.js must not stop startup. (On the simulator pages a UMD build
 * can also register through the page's AMD loader instead of the global.)
 */
function chartUnavailableNotice(chartGlobal) {
    if (chartGlobal) return null;
    return '[Toolasha] Chart.js did not load — charts are unavailable, everything else still works. Refresh to retry.';
}

/** GM's cross-origin request, whichever grant this manager exposes, or null. */
function gmRequest() {
    if (typeof GM_xmlhttpRequest !== 'undefined') return GM_xmlhttpRequest;
    if (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function') return GM.xmlHttpRequest;
    return null;
}

/** A self-contained banner — the libraries' own toast may be the thing missing. */
function showLoadErrorBanner(html) {
    try {
        let el = document.getElementById('toolasha-load-error');
        if (!el) {
            el = document.createElement('div');
            el.id = 'toolasha-load-error';
            el.style.cssText =
                'position:fixed; top:12px; left:50%; transform:translateX(-50%); z-index:2147483647; ' +
                // The game's plain frame (values from utils/game-look.js; this banner runs before the
                // libraries load and cannot import it), with the error hue on the edge only
                'max-width:min(92vw,520px); padding:12px 16px; border-radius:0.25rem; background:rgb(19, 20, 25); ' +
                'border:1px solid rgba(255, 82, 82, 0.8); color:#e7e7e7; font:13px/1.5 system-ui,sans-serif; ' +
                'box-shadow:0 4px 12px rgba(0, 0, 0, 0.4);';
            (document.body || document.documentElement).appendChild(el);
        }
        el.innerHTML = html;
        return el;
    } catch {
        return null;
    }
}

/** The line the banner settles on, given GitHub's status indicator. */
function githubOutageLine(indicator, description) {
    if (!indicator) {
        return (
            'GitHub’s status could not be confirmed. The failed dependency may be due to your network, the CDN, ' +
            'or an invalid cached response. Refresh in a minute or two; if it continues, update or reinstall Toolasha.'
        );
    }
    if (indicator && indicator !== 'none') {
        return (
            '<b>GitHub is reporting an incident right now</b>' +
            (description ? ` (${description})` : '') +
            ' — it may be preventing Toollennium’s code bundles from loading. Refresh once services recover.'
        );
    }
    return (
        'GitHub reports no current incident. The failed dependency may be due to your network, the CDN, ' +
        'or an invalid cached response. Refresh in a minute or two; if it continues, update or reinstall Toolasha.'
    );
}

/**
 * Explain a failed dependency load and check whether GitHub currently reports
 * an incident. Best-effort and self-contained; never throws.
 * @param {string[]} missing - The library globals that did not load
 */
function reportLibraryLoadFailure(missing) {
    const heading = '<div style="font-weight:600; margin-bottom:4px;">Toollennium didn’t load</div>';
    const link = '<a href="https://www.githubstatus.com" target="_blank" style="color:#ffb3b3;">githubstatus.com</a>';
    showLoadErrorBanner(
        heading +
            `<div>Its code bundles (${missing.join(', ')}) did not finish loading. A network/CDN failure or ` +
            `an incompatible response can cause this. See ${link} for current incidents.</div>`
    );
    const request = gmRequest();
    if (!request) return;
    try {
        request({
            method: 'GET',
            url: 'https://www.githubstatus.com/api/v2/status.json',
            timeout: 8000,
            onload: (response) => {
                try {
                    const data = JSON.parse(response?.responseText || '{}');
                    const line = githubOutageLine(data?.status?.indicator, data?.status?.description);
                    showLoadErrorBanner(`${heading}<div>${line} ${link}</div>`);
                } catch {
                    /* the base message stands */
                }
            },
            onerror: () => {},
            ontimeout: () => {},
        });
    } catch {
        /* the base message stands */
    }
}

// Access libraries from the global namespace — resolved from window, or from
// unsafeWindow on a manager that isolates the page context.
const toolashaNamespace =
    (typeof window !== 'undefined' && window.Toolasha) ||
    (typeof unsafeWindow !== 'undefined' && unsafeWindow.Toolasha) ||
    null;

const missingLibs = missingLibraries(toolashaNamespace);
if (missingLibs.length) {
    reportLibraryLoadFailure(missingLibs);
    throw new Error(
        `Toollennium libraries failed to load (${missingLibs.join(', ')}). See the on-page notice and refresh shortly.`
    );
}

const chartNotice = chartUnavailableNotice(typeof Chart !== 'undefined' ? Chart : null);
if (chartNotice) console.warn(chartNotice);

const Core = toolashaNamespace.Core;
const Utils = toolashaNamespace.Utils;
const Market = toolashaNamespace.Market;
const Actions = toolashaNamespace.Actions;
const Combat = toolashaNamespace.Combat;
const Guild = toolashaNamespace.Guild;
const UI = toolashaNamespace.UI;

// Destructure core modules
const {
    storage,
    config,
    webSocketHook,
    domObserver,
    dataManager,
    featureRegistry,
    performanceMonitor,
    marketAPI,
    errorLog,
    dualInstallGuard,
    settingsMirror,
    settingsHistory,
    reloadLog,
} = Core;

// The reload log's on/off switch. Until this runs, prompts are recorded (the setting's default is on)
reloadLog?.setEnabledProvider?.(() => config.getSetting('reloadLog_enabled', false) === true);

const combatSimulatorSite = isCombatSimulatorPage();

// One-shot: read here, and cleared by reading, so the next plain reload is a plain start.
// Not consumed on simulator pages, which have no features to skip. Read before any page hook
// below, so Safe start can skip every one of them.
const startupModeRequest = combatSimulatorSite ? null : Core.startupMode?.consumeMode?.() || null;
const safeStart = startupModeRequest === 'safe';

// Claim the page before anything else can. Two Toolasha userscripts share one
// database and one settings map, and the loser of that race has its settings
// and custom tabs deleted — so the earliest possible moment is the right one to
// find out. See dual-install-guard.js for what each signal can and cannot see.
let dualInstallClaimed = false;
try {
    // Safe start reads and writes no settings, so it has nothing to claim
    dualInstallClaimed = safeStart ? false : dualInstallGuard?.claimPage?.() || false;
} catch (error) {
    console.error('[Toolasha] Dual-install claim failed:', error);
}

/** Say it once, however many signals fired */
let dualInstallWarned = false;
function warnDualInstall() {
    if (dualInstallWarned) return;
    dualInstallWarned = true;
    console.warn(`[Toolasha] ${dualInstallGuard.DUAL_INSTALL_MESSAGE}`);
    // duration 0 — this one stays until the user dismisses it, because the
    // damage keeps happening for as long as both copies are enabled
    try {
        showToast(dualInstallGuard.DUAL_INSTALL_MESSAGE, { kind: 'error', duration: 0 });
    } catch (error) {
        console.error('[Toolasha] Dual-install warning could not be shown:', error);
    }
}

/**
 * Say it once per page load, no matter how many character switches follow.
 *
 * MWITools does not share Toolasha's database, so this is not the settings-loss
 * emergency the dual-install warning is — a plain once-per-session toast is
 * enough, with no persisted mute: the two scripts still duplicate each other's
 * task sorting, market filters, DPS panel, net worth tracking, and tooltips
 * for as long as both stay enabled, which the user finds out about once and
 * then acts on or ignores for the rest of the session.
 */
let mwiToolsWarned = false;
function warnMwiTools() {
    if (mwiToolsWarned) return;
    mwiToolsWarned = true;
    console.warn(`[Toolasha] ${dualInstallGuard.MWI_TOOLS_MESSAGE}`);
    try {
        showToast(dualInstallGuard.MWI_TOOLS_MESSAGE, { kind: 'error', duration: 0 });
    } catch (error) {
        console.error('[Toolasha] MWITools warning could not be shown:', error);
    }
}

/**
 * Delays (ms) after the first check at which {@link checkMwiToolsWithRetries}
 * tries again, for as long as MWITools still has not been seen.
 */
const MWI_TOOLS_RETRY_DELAYS_MS = [1000, 3000, 7000];

/**
 * Check for MWITools now, then again a few times over the following seconds
 * if the first check found nothing.
 *
 * The call site below runs once, from the settled block of startup — already
 * well past where both scripts' own boot code normally lands, per its own
 * comment. "Normally" is not a guarantee, though: a userscript manager does
 * not order two independent scripts against each other, and MWITools' own
 * public-api module can just as easily sit behind an async chain gated on the
 * same kind of game-ready signal this startup block is. If that chain happens
 * to settle after this point, a single check finding nothing is
 * indistinguishable from MWITools not being installed — and since the caller
 * only ever calls this once per page load, that miss would otherwise last the
 * whole session. Retrying a few times over the following seconds closes that
 * window without turning this into an open-ended poll.
 * @returns {void}
 */
function checkMwiToolsWithRetries() {
    const check = () => {
        try {
            if (dualInstallGuard.detectMwiTools()) {
                warnMwiTools();
                return true;
            }
        } catch (error) {
            console.error('[Toolasha] MWITools check failed:', error);
        }
        return false;
    };

    if (check()) return;
    const retry = () => {
        if (mwiToolsWarned) return;
        check();
    };
    for (const delay of MWI_TOOLS_RETRY_DELAYS_MS) {
        setTimeout(retry, delay);
    }
}

// Start catching our own errors before anything below can produce one. The
// hooks only ever record and never throw, so nothing here is made riskier by
// installing them first; a Core bundle without the module (a stale cache of an
// older library) just leaves the Diagnostics section's error list empty.
if (!safeStart) errorLog?.install?.();

const { setupScrollTooltipDismissal, addStyles } = Utils.dom;
const { showToast } = Utils.toast;
const { GAME } = Utils.selectors;

// Every native <select> the script injects carries the `toolasha-select` class
// (see AGENTS.md / the select-option-contrast sweep). Firefox's open dropdown
// renders on its own native popup rather than picking up the select's inline
// dark background, so an option with only its `color` set (light, to match
// the closed control) reads as light-on-white — unreadable except for the
// highlighted row. Options need an explicit background *and* text color of
// their own; setting both here (rather than per-select inline styles) covers
// every current and future `toolasha-select` from one rule, and reads
// correctly whether the platform's native popup default is light or dark.
if (!safeStart) {
    addStyles(
        // Fill is GAME_COLORS.inputBackground (utils/game-look.js); this runs before the bundle is loaded
        '.toolasha-select option { background-color: rgb(19, 20, 25); color: #e0e0e0; }',
        'toolasha-select-option-contrast'
    );
}

// Publishes --toolasha-visual-viewport-height/-offset-top on <html> so panel
// CSS can size against the visible viewport rather than the layout one, which
// does not shrink for the mobile on-screen keyboard. `<html>` exists at
// document-start, so this needs no delay; never torn down, since it runs for
// the life of the page the same as the select-option-contrast style above.
if (!safeStart) Utils.visualViewport?.initVisualViewportTracking?.();

/**
 * Detect if running on a supported Combat Simulator page.
 *
 * Kept inline rather than imported: this bundle imports nothing from `src/` (it reads the
 * @require'd libraries off `window.Toolasha`, which are not loaded on a simulator page).
 * The canonical list lives in `src/features/combat/combat-sim-targets.js`, and
 * `combat-sim-targets.test.js` asserts this copy stays in sync with it.
 *
 * @returns {'shykai'|'szerra'|'metz'|null} Simulator site, or null on a game page
 */
function isCombatSimulatorPage() {
    let url;
    try {
        url = new URL(window.location.href);
    } catch {
        return null;
    }
    if (url.origin === 'https://shykai.github.io' && url.pathname.startsWith('/MWICombatSimulatorTest/dist/'))
        return 'shykai';
    if (url.origin === 'https://shykai.github.io' && url.pathname.startsWith('/MWICombatSimulatorTest/Test/'))
        return 'shykai';
    if (url.origin === 'https://szerra.github.io' && url.pathname.startsWith('/mwi-shrine-combat-simulator/'))
        return 'szerra';
    if (url.origin === 'https://metzlii.github.io' && url.pathname.startsWith('/metz-combat-simulator/')) return 'metz';
    return null;
}

/* ------------------------------------------------------------------------- *
 * Health checks
 *
 * `featureRegistry.checkFeatureHealth()` has run since the beginning and has
 * always found nothing, because it skips any feature without a `healthCheck`
 * and no feature had one. The registry entry is the right place to put them:
 * a check belongs to how the feature is wired into the page, not to the module,
 * and writing them here keeps ~150 feature modules untouched.
 *
 * The contract the registry expects, from `checkFeatureHealth`:
 *
 *   true   — healthy
 *   false  — broken; the feature is retried once and then reported
 *   null   — cannot tell right now; ignored
 *
 * The registry has already skipped anything switched off (`customCheck`, or
 * `config.isFeatureEnabled(key)`) before calling these, so a check never has to
 * ask whether its own feature is on. It does have to ask about the sub-settings
 * that gate what gets drawn — `actionBar_enabled` under `actionTimeDisplay`,
 * for instance — because a feature whose output the player turned off is not a
 * feature that failed. Those cases return true.
 *
 * Every check is the same shape: *given the game has drawn the thing this
 * feature attaches to, did the feature's own mark appear on it?* No anchor
 * means the panel is not open, which is not evidence of anything — null. The
 * predicates, feature by feature:
 *
 *   networth              header total-level block exists  → .mwi-networth-header
 *   marketOrderTotals     header total-level block exists  → .mwi-market-order-totals
 *   actionTimeDisplay     header action-name block exists  → #mwi-action-time-display
 *   taskIcons             a task card is on screen         → [data-mwi-task-processed]
 *   taskStatistics        the Tasks tab strip exists       → .toolasha-task-stats-btn
 *   overlayTabButton      the tab strip holding Inventory  → #toolasha-overlay-tab
 *   skillExpPercentage    a nav XP bar with a width        → .mwi-exp-percentage
 *   skillRemainingXP      a nav XP bar with a label        → .mwi-remaining-xp
 *   inventoryBadgeManager inventory item containers        → [data-ask-value] on one
 *   inventoryBadgePrices  an item priced above zero        → .mwi-badge-price-ask/bid
 *   itemCountDisplay      marketplace item tiles           → .mwi-item-count
 *   zoneIndices           combat zone tab buttons          → span.script_mapIndex
 *   combatScore           a profile overview tab is open   → #mwi-combat-score-panel
 *
 * None of the above can catch the game renaming its own classes wholesale — an
 * absent anchor just reads as "null, ignored" everywhere above. `checkAnchorCanaries`
 * is the separate check for that: a handful of selectors for elements that exist
 * on any loaded game page no matter which panel is open (the header, the page's
 * own wrapper, the persistent skill nav bars). It runs once, on the same delay as
 * the health pass, and reports through the same `UI.healthStatus.reportFailures`
 * channel with reason "selector missing — game update?".
 *
 * `UI.schemaCanary` is the third of these, and the one that looks at neither the
 * page nor the features but at the game's own data: the top-level maps this
 * script indexes by literal key, the item and buff-type hrids it matches by
 * literal string, and the dungeon wave counts it falls back to. Those fail even
 * more quietly than a selector does — a renamed map is `{}`, a renamed hrid is
 * `null` — so it runs beside the selector canary and reports through the same
 * channel with reason "data shape changed — game update?".
 * ------------------------------------------------------------------------- */

/**
 * The shape every check shares: no anchor is no evidence, an anchor without the
 * mark is a failure.
 *
 * @param {string} anchor - Selector for the game element the feature attaches to
 * @param {string} marker - Selector for what the feature injects
 * @returns {boolean|null} true healthy, false broken, null undecidable
 */
function injectedInto(anchor, marker) {
    if (!document.querySelector(anchor)) return null;
    return Boolean(document.querySelector(marker));
}

/**
 * A check that only applies while a sub-setting is on.
 *
 * A switched-off readout must never read as a broken one — that is the failure
 * mode that would make the whole health pass noise the moment anybody turned
 * something off.
 *
 * @param {string} setting - Setting key gating the visible output
 * @param {Function} check - The predicate to run when it is on
 * @returns {boolean|null} true when the setting is off, else the predicate
 */
function whenSetting(setting, check) {
    if (!config.getSetting(setting)) return true;
    return check();
}

/**
 * The character panel's tab strip, identified by holding an Inventory tab —
 * every tab strip in the game shares the same classes.
 * @returns {HTMLElement|null} The strip, or null if it is not drawn
 */
function findCharacterTabList() {
    for (const list of document.querySelectorAll('[role="tablist"]')) {
        for (const tab of list.querySelectorAll('[role="tab"]')) {
            if (tab.textContent.trim() === 'Inventory') return list;
        }
    }
    // A game in another language has no tab labelled "Inventory": the strip holding Toolasha's own
    // Optimizer tab, else the first strip in the character panel (as utils/character-panel.js finds it)
    const own = document.querySelector('.toolasha-skilling-opt-tab')?.closest('[role="tablist"]');
    if (own) return own;
    return (
        document.querySelector('[class*="GamePage_characterManagementPanel"]')?.querySelector('[role="tablist"]') ??
        null
    );
}

/**
 * One list of failures from several, with each feature named once.
 *
 * A feature whose initializer threw will usually also fail its health check, and
 * a toast that says "2 features failed" about one feature is a toast nobody
 * trusts the next time. The first reason wins, because the throw says more than
 * "its mark is missing" does.
 *
 * @param {...Array<{key: string, name: string, reason: string}>} lists - Failure lists
 * @returns {Array<{key: string, name: string, reason: string}>} Deduplicated by key
 */
function mergeFailures(...lists) {
    const byKey = new Map();
    for (const list of lists) {
        for (const failure of list || []) {
            if (!byKey.has(failure.key)) byKey.set(failure.key, failure);
        }
    }
    return [...byKey.values()];
}

/**
 * The failed-features half of the startup health pass: wait for the DOM to
 * settle, check health, retry what still looks broken once, and report
 * whatever survives that.
 *
 * Shared between boot and a character switch's `initializeFeatures()`. Boot
 * has always had this — a health check, one retry pass, and a user-facing
 * toast for what does not come back — but the switch handler used to discard
 * `initializeFeatures()`'s return value entirely, so a feature that threw
 * during a character switch stayed dead, silently, until the page was
 * reloaded. Routing both paths through the same function means a feature that
 * fails a switch's init gets exactly the recovery boot gives it.
 *
 * @param {Array<{key: string, name: string, reason: string}>} initFailures - What initializeFeatures() reported
 * @returns {void}
 */
function scheduleFailedFeatureRecovery(initFailures) {
    setTimeout(async () => {
        const failedFeatures = mergeFailures(initFailures, featureRegistry.checkFeatureHealth());
        if (failedFeatures.length === 0) return;

        console.warn(
            '[Toolasha] Health check found failed features:',
            failedFeatures.map((f) => f.name)
        );

        setTimeout(async () => {
            // What the retry could not fix, plus whatever the second health
            // pass still objects to. A feature that came up on the second
            // attempt — usually because the panel it anchors to had not been
            // drawn yet — is not worth interrupting anybody about.
            const retryFailures = await featureRegistry.retryFailedFeatures(failedFeatures);
            const stillFailed = mergeFailures(retryFailures, featureRegistry.checkFeatureHealth());

            if (stillFailed.length > 0) {
                console.warn(
                    '[Toolasha] These features could not initialize:',
                    stillFailed.map((f) => f.name)
                );
                console.warn('[Toolasha] Try refreshing the page or reopening the relevant game panels');
                UI.healthStatus.reportFailures(stillFailed);
            }
        }, 1000);
    }, 500);
}

/**
 * The popups a start may owe the player, one at a time so they never overlap.
 *
 * Never awaited: each may wait on an answer that comes in an hour, and the health checks after it must not.
 * @returns {Promise<void>}
 */
async function showStartupPopups() {
    try {
        // A backup restore the page closed on: said first, since the rest is about data it may have left half replaced
        await UI.unfinishedRestoreNotice.maybeShow();

        // Offer a full backup before the What's New popup can change any
        // settings, so a first-time fork user keeps a restore point of
        // their pre-fork state
        await UI.forkBackupPrompt.maybeShow();

        await UI.whatsNew.maybeShow();
    } catch (error) {
        console.error('[Toolasha] Showing the startup popups failed:', error);
    }
}

/**
 * The selectors that should exist on a loaded game page, checked once, well
 * after startup, to catch the one failure a per-feature health check cannot:
 * the game renaming its classes out from under every selector at once. A
 * missing feature mark says "reopen the panel"; a missing anchor says the game
 * updated.
 *
 * Two kinds of entry:
 *
 * - **Ungated** (the first four): anchors that exist on any loaded page no
 *   matter which panel is open — the header, the page's own wrapper, the
 *   persistent skill nav bars. Their absence is always evidence.
 * - **Gated** (`when`): the highest-fanout hashed-class selectors in the
 *   codebase — `Item_itemContainer` alone is load-bearing in twenty-odd files
 *   — which only exist on particular screens. Each is checked only while its
 *   `when` selector matches: an element from the same screen that cannot be
 *   drawn without the canaried one. A closed panel therefore reads as "no
 *   evidence" rather than as a failure, which is what keeps this from being
 *   noise on every page where a panel is legitimately shut.
 *
 * Gates are taken from a *different* CSS-module component wherever one
 * co-exists (Inventory_↔Item_, Chat_→ChatMessage_, BattlePanel_→CombatUnit_,
 * [role="tablist"]→TabsComponent_), so a whole component renaming still trips
 * the canary whose gate survived. Where no cross-component witness exists
 * (SkillActionDetail, RandomTask) the pair gates on a sibling class: a rename
 * of one class in the component is caught, a rename of the whole component
 * falls back to the ungated four.
 *
 * The name half of the SkillActionDetail pair gates on the *regular* component
 * (`SkillActionDetail_regularComponent`) rather than the shared detail wrapper,
 * because the alchemy and enhancing panels reuse that wrapper but draw no name
 * heading — gating on the wrapper alarmed on every alchemy or enhancing screen.
 * Detection of a real `_name` rename survives: the regular panel still carries
 * the name, so a rename there trips it as before.
 *
 * Left out on purpose, despite their fanout: `Item_enhancementLevel` (only
 * drawn when an enhanced item happens to be on screen — no screen guarantees
 * one, so its absence is never evidence) and `ProgressBar_text` (absent
 * whenever the action queue is empty, and only one file leans on it).
 *
 * Left out for want of a gate: `GuildPanel_exchangeModalContent`, the guild
 * credit exchange modal the exchange advisor hangs off. Every witness available
 * for "that modal is open" is satisfied on screens where it is not — the guild
 * panel is open far more often than the modal is, the shared `Modal_` wrapper
 * belongs to every modal in the game, and the item selector inside it is drawn
 * by other guild modals too — so any gate would alarm on a healthy screen. Its
 * own class is the only thing that witnesses it, which is not a canary. Same
 * reasoning for `ItemSelector_menu`, handled below by canarying the picker it
 * belongs to rather than the dropdown itself.
 *
 * @returns {Array<{key: string, name: string, reason: string}>} One entry per missing anchor
 */
function checkAnchorCanaries() {
    // A disconnected game is not a broken one. When the socket drops (another
    // tab logs the account in, a server restart), the game replaces itself
    // with a full-screen connection message and tears the header and nav down
    // — three ungated anchors gone at once, none of them evidence of a game
    // update. No anchor means anything until the game is back.
    if (document.querySelector(GAME.CONNECTION_MESSAGE)) return [];
    const ANCHORS = [
        { key: 'canaryHeaderTotalLevel', name: 'Header (total level)', selector: GAME.TOTAL_LEVEL },
        { key: 'canaryGamePanel', name: 'Game panel wrapper', selector: GAME.GAME_PANEL },
        { key: 'canaryNavLevel', name: 'Navigation bar (skill levels)', selector: GAME.NAV_LEVEL },
        { key: 'canaryNavExperience', name: 'Navigation bar (skill XP)', selector: GAME.NAV_CURRENT_EXPERIENCE },
        // Gated: checked only while `when` matches
        { key: 'canaryNavBar', name: 'Navigation bar (nav entries)', selector: GAME.NAV_BAR, when: GAME.NAV_LEVEL },
        {
            key: 'canaryTabsContainer',
            name: 'Tab strip (container)',
            selector: GAME.TABS_CONTAINER,
            when: '[role="tablist"]',
        },
        { key: 'canaryTabBadge', name: 'Tab strip (badges)', selector: GAME.TAB_BADGE, when: GAME.TABS_CONTAINER },
        {
            key: 'canaryItemContainer',
            name: 'Item tiles',
            selector: GAME.ITEM_CONTAINER,
            when: GAME.INVENTORY_ITEMS,
        },
        {
            key: 'canaryInventoryItems',
            name: 'Inventory item grid',
            selector: GAME.INVENTORY_ITEMS,
            when: GAME.ITEM_CONTAINER,
        },
        {
            key: 'canaryItemName',
            name: 'Item names (requirements list)',
            selector: GAME.ITEM_NAME,
            when: GAME.SKILL_ACTION_ITEM_REQUIREMENTS,
        },
        {
            key: 'canarySkillActionDetail',
            name: 'Skill action panel',
            selector: GAME.SKILL_ACTION_DETAIL,
            when: GAME.SKILL_ACTION_NAME,
        },
        {
            key: 'canarySkillActionName',
            name: 'Skill action panel (name)',
            selector: GAME.SKILL_ACTION_NAME,
            // Gated on the regular component, not the shared detail wrapper: the
            // alchemy and enhancing panels reuse that wrapper but draw no name,
            // so gating on the wrapper false-alarms whenever one is on screen.
            when: GAME.SKILL_ACTION_DETAIL_REGULAR,
        },
        { key: 'canaryTaskCard', name: 'Task cards', selector: GAME.TASK_CARD, when: GAME.TASK_NAME },
        {
            key: 'canaryChatMessage',
            name: 'Chat messages',
            selector: GAME.CHAT_MESSAGE,
            // Gated on a history holding a real message, not just the input box:
            // a fresh character whose selected channel (e.g. Party) has no
            // messages yet has the input but nothing to render, which is not
            // evidence of anything. Toolasha's own `.mwi-history-buffer` child
            // is excluded so its presence alone does not arm the canary.
            when: GAME.CHAT_HISTORY_WITH_MESSAGE,
        },
        {
            key: 'canaryCombatUnit',
            name: 'Combat units',
            selector: GAME.COMBAT_UNIT,
            when: GAME.BATTLE_MONSTERS_AREA,
        },
        // Marketplace anchors. The item grid is present whenever the panel is
        // open; the current-item and order-books halves only appear once an item
        // is selected, so they gate on each other (a mirrored pair: renaming
        // either one is caught by the other, as long as the sibling survives).
        {
            key: 'canaryMarketItems',
            name: 'Marketplace item grid',
            selector: GAME.MARKETPLACE_ITEMS,
            when: GAME.MARKETPLACE_PANEL,
        },
        {
            key: 'canaryMarketCurrentItem',
            name: 'Marketplace current item',
            selector: GAME.MARKETPLACE_CURRENT_ITEM,
            when: GAME.MARKETPLACE_ORDER_BOOKS,
        },
        {
            key: 'canaryMarketOrderBooks',
            name: 'Marketplace order books',
            selector: GAME.MARKETPLACE_ORDER_BOOKS,
            when: GAME.MARKETPLACE_CURRENT_ITEM,
        },
        {
            key: 'canaryMarketNewListingButtons',
            name: 'Marketplace new-listing buttons',
            selector: GAME.MARKETPLACE_NEW_LISTING_BUTTONS,
            when: GAME.MARKETPLACE_CURRENT_ITEM,
        },
        // Header current-action anchors, another mirrored pair. The community
        // buff row is drawn inside the action-info block, so the two always
        // render together and either one renaming is caught by the other. They
        // are gated on each other rather than on the header as a whole because
        // the action block is not drawn on every screen the header is.
        {
            key: 'canaryHeaderActionInfo',
            name: 'Header (current action block)',
            selector: GAME.HEADER_ACTION_INFO,
            when: GAME.HEADER_COMMUNITY_BUFFS,
        },
        {
            key: 'canaryHeaderCommunityBuffs',
            name: 'Header (community buff row)',
            selector: GAME.HEADER_COMMUNITY_BUFFS,
            when: GAME.HEADER_ACTION_INFO,
        },
        // The leaderboard table, read by both the standalone leaderboard's XP
        // tracker and the guild panel's. Gated on the panel's own content
        // wrapper — a sibling class, the SkillActionDetail case: the table is
        // reached from it with closest(), so an open leaderboard always has
        // both, and a closed one has neither.
        {
            key: 'canaryLeaderboardTable',
            name: 'Leaderboard table',
            selector: GAME.LEADERBOARD_TABLE,
            when: GAME.LEADERBOARD_CONTENT,
        },
        // The item-picker component behind alchemy's and enhancing's pins and
        // dimming, and the guild exchange advisor's read of what is selected.
        // `ItemSelector_menu` — the class those features actually name — is the
        // dropdown, drawn only while the player holds one open, and nothing
        // else on the page witnesses that; canarying it would alarm on every
        // screen. The component is caught one level out instead: the alchemy
        // panel's primary slot container (a SkillActionDetail_ class, so a
        // cross-component gate) always holds a picker, drawn as an empty slot
        // until an item is in it and as a filled selector after. Either shape
        // satisfies it; the component renaming leaves neither.
        {
            key: 'canaryItemSelector',
            name: 'Item picker (skill action slot)',
            selector: `${GAME.ITEM_SELECTOR_SLOT}, ${GAME.ITEM_SELECTOR_EMPTY_SLOT}`,
            when: GAME.SKILL_ACTION_PRIMARY_ITEM_SELECTOR,
        },
        // Character names in the post-trial stats modal — the only place this
        // script reads the class. The name is where the exact `data-name` lives,
        // and a rename empties every row's name, which the scraper drops
        // silently. Gated on the modal's own table (a different component's
        // class in the same modal): the rows are inside it, so the table on
        // screen with no name in it is the rename.
        {
            key: 'canaryTrialStatsName',
            name: 'Guild trial stats (member names)',
            selector: GAME.CHARACTER_NAME,
            when: GAME.GUILD_TRIAL_STATS_TABLE,
        },
    ];

    const failures = [];
    for (const { key, name, selector, when } of ANCHORS) {
        if (when && !document.querySelector(when)) continue;
        if (!document.querySelector(selector)) {
            failures.push({ key, name, reason: 'selector missing — game update?' });
        }
    }

    // The React fiber root. Fifteen features climb it for game methods
    // (profile popups, marketplace navigation, chat commands, task tools),
    // every one via the legacy `_reactRootContainer` key — which a React 18
    // createRoot migration renames to `__reactContainer$<random>` in one
    // stroke, failing all of them to null with no error. Not a selector, so
    // it cannot ride the ANCHORS table; gated on the game page having
    // rendered (the panel wrapper), the same way the table gates on `when`.
    const rootEl = document.getElementById('root');
    if (rootEl && document.querySelector(GAME.GAME_PANEL)) {
        const fiber = rootEl._reactRootContainer?.current || rootEl._reactRootContainer?._internalRoot?.current;
        if (!fiber) {
            failures.push({
                key: 'canaryFiberRoot',
                name: 'React fiber root (game internals)',
                reason: 'fiber key missing — game React update?',
            });
        }
    }
    return failures;
}

/**
 * Is any element matching `selector` carrying a value above zero in `field`?
 * @param {string} selector - Element selector
 * @param {string} field - dataset key
 * @returns {boolean} True if at least one is positive
 */
function anyPositiveDataset(selector, field) {
    for (const el of document.querySelectorAll(selector)) {
        if (parseFloat(el.dataset[field]) > 0) return true;
    }
    return false;
}

/**
 * Register all features from libraries into the feature registry
 */
function registerFeatures() {
    // Started ahead of everything else, in this order. Guild Trials is the one
    // feature whose first paint the player waits on at login (the game's own
    // trial view is up within a couple of seconds), and it used to start after
    // ~22 serial async features, five seconds later. It is `concurrent`, so
    // starting first costs nothing: its synchronous half runs, its record load
    // overlaps the rest. The XP tracker rides in front of it because both listen
    // to the same guild socket events and Guild Trials reads the tracker's guild
    // name, id and roster inside its own handler; registered the other way round
    // it would see the previous message's values.
    const leadFeatures = [
        {
            key: 'guildXPTracker',
            name: 'Guild XP Tracker',
            category: 'Guild',
            module: Guild.guildXPTracker,
            async: false,
            // The key switches only the XP history (its reads, samples and writes), which
            // the tracker checks itself. The member metadata the trials features read —
            // sign-ups above all, for the pre-trial loadout check — rides on the same
            // module, so gating the module on this key took it away too.
            customCheck: () => true,
        },
        {
            key: 'guildTrialsInfo',
            name: 'Guild Trials',
            category: 'Guild',
            module: Guild.guildTrials,
            async: true,
            // Registers every observer and handler before its first await by
            // design; what it then waits on is its own trial record.
            concurrent: true,
            // It gates on `guildTrialsInfo` itself, after watching that setting
            // — deliberately, so turning it on takes effect without a refresh
            // and turning it off takes the drawn blocks down. That watch only
            // exists if the module starts, so it starts regardless.
            customCheck: () => true,
        },
    ];

    // Market Features
    const marketFeatures = [
        {
            key: 'tooltipPrices',
            name: 'Tooltip Prices',
            category: 'Market',
            module: Market.tooltipPrices,
            async: true,
            // Start the feature when ANY tooltip section is on, not just
            // prices/pin-to-top — otherwise the registry skips it and never
            // calls initialize for a profit/EV/enhancement-only setup.
            customCheck: () => Market.tooltipPrices.shouldEnable(),
        },
        {
            key: 'expectedValueCalculator',
            name: 'Expected Value Calculator',
            category: 'Market',
            module: Market.expectedValueCalculator,
            async: true,
            // The `itemTooltip_expectedValue` setting is the tooltip row only. The
            // calculator also prices openable containers for net worth, inventory
            // badges, combat stats, the loot log and task values, none of which
            // check that setting, so gating the module on it left those figures
            // depending on whether some other panel happened to start it. It
            // always runs; the tooltip section checks the setting itself. No
            // liveStop either, so switching the tooltip row off never tears it down.
            customCheck: () => true,
        },
        {
            key: 'tooltipConsumables',
            name: 'Tooltip Consumables',
            category: 'Market',
            module: Market.tooltipConsumables,
            async: true,
        },
        {
            key: 'dungeonTokenTooltips',
            name: 'Dungeon Token Tooltips',
            category: 'Inventory',
            module: Market.dungeonTokenTooltips,
            async: true,
            liveStop: true,
        },
        {
            key: 'itemTooltip_wheelScroll',
            name: 'Tooltip Wheel Scroll',
            category: 'Inventory',
            module: Market.tooltipWheelScroll,
            async: true,
            liveStop: true,
        },
        {
            key: 'inventoryTooltipBeside',
            name: 'Inventory Tooltip Beside',
            category: 'Inventory',
            module: Market.inventoryTooltipBeside,
            async: true,
            // Always starts: keeping a tooltip on screen is a bug fix with no setting. The module reads the
            // key itself and gates only its move beside the item on it.
            customCheck: () => true,
        },
        {
            key: 'dungeonShopPlanner',
            name: 'Dungeon Shop Planner',
            category: 'Inventory',
            module: Guild.dungeonShopPlanner,
            async: false,
            liveStop: true,
        },
        {
            key: 'marketFilter',
            name: 'Market Filter',
            category: 'Market',
            module: Market.marketFilter,
            async: false,
            liveStop: true,
        },
        { key: 'marketSort', name: 'Market Sort', category: 'Market', module: Market.marketSort, async: false },
        {
            key: 'autoFillPrice',
            name: 'Auto Fill Price',
            category: 'Market',
            module: Market.autoFillPrice,
            async: false,
        },
        {
            key: 'autoClickMax',
            name: 'Auto Click Max',
            category: 'Market',
            module: Market.autoClickMax,
            async: false,
        },
        {
            key: 'itemCountDisplay',
            name: 'Item Count Display',
            category: 'Market',
            module: Market.itemCountDisplay,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'market_visibleItemCount',
            liveStop: true,
            healthCheck: () =>
                whenSetting('market_visibleItemCount', () =>
                    injectedInto('[class*="MarketplacePanel_marketItems"] use', '.mwi-item-count')
                ),
        },
        {
            key: 'estimatedListingAge',
            name: 'Estimated Listing Age',
            category: 'Market',
            module: Market.estimatedListingAge,
            async: true,
        },
        {
            key: 'listingPriceDisplay',
            name: 'Listing Price Display',
            category: 'Market',
            module: Market.listingPriceDisplay,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'market_showListingPrices',
            liveStop: true,
        },
        {
            key: 'market_listingDragOrder',
            name: 'Listing Drag Order',
            category: 'Market',
            module: Market.listingDragOrder,
            async: true,
        },
        {
            key: 'market_listingPins',
            name: 'Listing Pins',
            category: 'Market',
            module: Market.listingPins,
            async: true,
            setting: 'market_listingPins',
            liveStop: true,
        },
        {
            key: 'collectableListingsSort',
            name: 'Collectable Listings Sort',
            category: 'Market',
            module: Market.collectableListingsSort,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'market_collectableListingsToTop',
            liveStop: true,
        },
        {
            key: 'marketplaceBadgeFilter',
            name: 'Marketplace Badge Filter',
            category: 'Market',
            module: Market.marketplaceBadgeFilter,
            async: false,
            // Either setting is reason to listen; the module returns early when both are off, so the gate follows it (live start and stop)
            setting: ['market_badgeOnlyWhenFinished', 'notifications_marketListingFilled'],
            liveStop: true,
        },
        {
            key: 'marketHistoryPanel',
            name: 'Market History Panel',
            category: 'Market',
            module: Market.marketHistoryPanel,
            async: true,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'market_pooledHistory',
            liveStop: true,
        },
        {
            key: 'myListingsPriceRefresh',
            name: 'My Listings Mooket Price Refresh',
            category: 'Market',
            module: Market.myListingsPriceRefresh,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'market_pooledHistory',
            liveStop: true,
        },
        {
            key: 'queueLengthEstimator',
            name: 'Queue Length Estimator',
            category: 'Market',
            module: Market.queueLengthEstimator,
            async: false,
            // The module bails in initialize() on this setting, so the gate follows it (live start and stop)
            setting: 'market_showQueueLength',
            liveStop: true,
        },
        {
            key: 'marketDepthCap',
            name: 'Market Depth Cap',
            category: 'Market',
            module: Market.marketDepthCap,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'market_depthCapEnabled',
            liveStop: true,
        },
        {
            key: 'instantOrderGap',
            name: 'Instant Order Gap',
            category: 'Market',
            module: Market.instantOrderGap,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'market_instantOrderGap',
            liveStop: true,
        },
        {
            key: 'priceSlipCheck',
            name: 'Price Slip Check',
            category: 'Market',
            module: Market.priceSlipCheck,
            async: false,
            setting: 'market_priceSlipCheck',
            liveStop: true,
        },
        {
            key: 'proBidCheck',
            name: 'Pro Bid Check',
            category: 'Market',
            module: Market.proBidCheck,
            async: false,
            // Rides the enhancement path setting: it is that path's Pro figures
            setting: 'itemTooltip_enhancementPath',
            liveStop: true,
        },
        {
            key: 'market_enhanceProfitPerHour',
            name: 'Enhance-to-sell Profit/h Column',
            category: 'Market',
            module: Market.enhanceProfitColumn,
            async: false,
        },
        {
            key: 'market_enhanceProfitAllLevels',
            name: 'Enhance-to-sell Profit on All Levels',
            category: 'Market',
            module: Market.enhanceProfitAllLevels,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'market_enhanceProfitAllLevels',
            liveStop: true,
        },
        {
            key: 'marketVolumeStats',
            name: 'Market Volume Stats',
            category: 'Market',
            module: Market.marketVolumeStats,
            async: true,
        },
        {
            key: 'marketOrderTotals',
            name: 'Market Order Totals',
            category: 'Market',
            module: Market.marketOrderTotals,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'market_showOrderTotals',
            liveStop: true,
            healthCheck: () =>
                whenSetting('market_showOrderTotals', () =>
                    injectedInto('[class*="Header_totalLevel"]', '.mwi-market-order-totals')
                ),
        },
        {
            key: 'marketHistoryViewer',
            name: 'Market History Viewer',
            category: 'Market',
            module: Market.marketHistoryViewer,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'market_showHistoryViewer',
            liveStop: true,
            // Waits only on its own table settings and filters. Its market tab takes its place from the fixed
            // tab order (`insertTabInOrder`), whichever tab is added first, and the subscription it adds is its own.
            concurrent: true,
        },
        {
            key: 'listingRefreshNavigator',
            name: 'Listing Refresh Navigator',
            category: 'Market',
            module: Market.listingRefreshNavigator,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'market_listingRefreshNavigator',
            liveStop: true,
        },
        {
            key: 'listingNextNavigator',
            name: 'Listing Next Navigator',
            category: 'Market',
            module: Market.listingNextNavigator,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'market_listingRefreshNavigator',
            liveStop: true,
        },
        {
            key: 'marketItemHop',
            name: 'Market Item Hop',
            category: 'Market',
            module: Market.marketItemHop,
            async: false,
            liveStop: true,
        },
        {
            key: 'refinedVersionToggle',
            name: 'Refined Version Toggle',
            category: 'Market',
            module: Market.refinedVersionToggle,
            async: false,
            setting: 'market_refinedVersionToggle',
            liveStop: true,
        },
        {
            key: 'marketBackButton',
            name: 'Market Back Button',
            category: 'Market',
            module: Market.marketBackButton,
            async: false,
            setting: 'market_backButton',
            liveStop: true,
        },
        {
            key: 'marketNavShortLabels',
            name: 'Market Nav Short Labels',
            category: 'Market',
            module: Market.marketNavShortLabels,
            async: false,
            setting: 'market_navShortLabels',
            liveStop: true,
        },
        {
            key: 'marketPricingControls',
            name: 'Market Pricing Controls',
            category: 'Market',
            module: Market.marketPricingControls,
            async: false,
            // Switched off mid-session, the dropdowns come off the title at once
            liveStop: true,
        },
        {
            key: 'bulkSellAssistant',
            name: 'Bulk Sell Assistant',
            category: 'Market',
            module: Market.bulkSellAssistant,
            async: true,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'market_bulkSellAssistant',
            liveStop: true,
            // Waits only on where its panel was left. Its market tab takes its place from the fixed tab order,
            // and its order book and sell window handlers do nothing until a run is started from that panel.
            concurrent: true,
        },
        {
            key: 'philoCalculator',
            name: 'Philo Calculator',
            category: 'Market',
            module: Market.philoCalculator,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'market_showPhiloCalculator',
            liveStop: true,
        },
        {
            key: 'tradeHistory',
            name: 'Trade History',
            category: 'Market',
            module: Market.tradeHistory,
            async: false,
            // Waits only on its own prices. The one later feature that needs them, Trade History Display, starts
            // beside it, so an order book can come first: the display draws the open item again once they are read.
            concurrent: true,
        },
        {
            key: 'tradeLedgerStore',
            name: 'Trade Ledger',
            category: 'Market',
            module: Market.tradeLedgerStore,
            async: false,
            // Waits only on its own ledger, whose saves fold into what is stored. The Trade Ledger and Market History
            // tables can be opened before it is read: each says it is loading and draws again through `onceLoaded`.
            concurrent: true,
        },
        {
            key: 'tradeLedgerView',
            name: 'Trade Ledger View',
            category: 'Market',
            module: Market.tradeLedgerView,
            async: false,
        },
        {
            key: 'staleCapitalView',
            name: 'Stale Capital View',
            category: 'Market',
            module: Market.staleCapitalView,
            async: false,
        },
        {
            key: 'overbidPanel',
            name: 'Overbid Panel',
            category: 'Market',
            module: Market.overbidPanel,
            async: false,
            // Not a schema/feature key, so without this the registry treats it as always enabled and records
            // it as started even when the setting is off
            setting: 'market_overbidPanel',
            liveStop: true,
            // Its panel, command and listeners are all in place before the wait, which is for its own hidden and
            // silenced rows. Nothing else reads those two records.
            concurrent: true,
        },
        {
            key: 'tradeHistoryDisplay',
            name: 'Trade History Display',
            category: 'Market',
            module: Market.tradeHistoryDisplay,
            async: false,
            // The module bails in initialize() on this setting, so the gate follows it (live start and stop)
            setting: 'market_tradeHistory',
            liveStop: true,
        },
        {
            key: 'sellQueue',
            name: 'Sell Queue',
            category: 'Market',
            module: Market.sellQueue,
            async: false,
        },
        {
            key: 'networth',
            name: 'Net Worth',
            category: 'Economy',
            module: Market.networthFeature,
            async: false,
            healthCheck: () => injectedInto('[class*="Header_totalLevel"]', '.mwi-networth-header'),
        },
        {
            key: 'offlineProgressEconomics',
            name: 'Offline Progress Economics',
            category: 'Economy',
            module: Market.offlineProgressEconomics,
            async: false,
        },
        {
            key: 'inventoryBadgeManager',
            name: 'Inventory Badge Manager',
            category: 'Inventory',
            module: Market.inventoryBadgeManager,
            async: false,
            // The manager prices item containers, but only when a badge provider
            // drives a render — which is asynchronous, throttled, and may not
            // have run (or the price-badge provider may be off entirely) by the
            // time the health pass fires. A drawn-but-unpriced inventory is
            // "not yet", not "broken", so this confirms health when a priced
            // container exists and otherwise stands down — it must never report
            // `false`, or it cries wolf on every marketplace/mobile open. The
            // real badge output is health-checked by inventoryBadgePrices, which
            // handles the not-yet case the same way.
            healthCheck: () => {
                if (!document.querySelector('[class*="Inventory_items"] [class*="Item_itemContainer"]')) return null;
                return document.querySelector(
                    '[class*="Inventory_items"] [class*="Item_itemContainer"][data-ask-value]'
                )
                    ? true
                    : null;
            },
        },
        {
            key: 'treasureTracker',
            name: 'Treasure Tracker',
            category: 'Inventory',
            module: Market.treasureTracker,
            async: true,
            // Waits only on its own ledger and settings record; the sole
            // loot_opened listener, and consumers read it lazily at render time.
            concurrent: true,
        },
        {
            key: 'combatText',
            name: 'Combat Text',
            category: 'UI',
            module: UI.combatText,
            async: false,
            // Either half being on is enough; the module subscribes to nothing
            // when both are off
            setting: ['combatText_floating', 'combatText_scrolling'],
            liveStop: true,
        },
        {
            key: 'inventoryTransmuteDots',
            name: 'Transmute Dots',
            category: 'Inventory',
            module: Market.transmuteDots,
            async: false,
            setting: ['inventory_transmuteDots', 'inventory_craftDots'],
            liveStop: true,
        },
        {
            key: 'inventoryQueueDots',
            name: 'Queue Dots',
            category: 'Inventory',
            module: Market.queueDots,
            async: false,
            setting: 'inventory_queueDots',
            liveStop: true,
        },
        {
            key: 'watchlist',
            name: 'Watchlist',
            category: 'Inventory',
            module: Market.watchlist,
            async: false,
        },
        {
            // The list itself is always live — the overlay tile and the panel
            // read it whatever this says. What the switch turns on is only the
            // button in the game's own item menu.
            key: 'equipmentSavings_menuButton',
            name: 'Equipment Savings',
            category: 'Inventory',
            module: Market.equipmentSavings,
            async: false,
            customCheck: () => true,
        },
        {
            key: 'inventorySort',
            name: 'Inventory Sort',
            category: 'Inventory',
            module: Market.inventorySort,
            async: false,
        },
        {
            key: 'inventoryBadgePrices',
            name: 'Inventory Badge Prices',
            category: 'Inventory',
            module: Market.inventoryBadgePrices,
            async: false,
            // A badge is only drawn for an item worth something, so the anchor is
            // not "an inventory" but "an item the manager has priced above zero"
            healthCheck: () => {
                // One value of the shared badge setting, not a switch of its own
                if (config.getSettingValue('inv_valueBadges', 'off') !== 'prices') return true;
                const items = '[class*="Inventory_items"] [class*="Item_itemContainer"]';
                if (!anyPositiveDataset(items, 'askPrice')) return null;
                return Boolean(document.querySelector('.mwi-badge-price-ask, .mwi-badge-price-bid'));
            },
        },
        {
            key: 'invCategoryTotals',
            name: 'Inventory Category Totals',
            category: 'Inventory',
            module: Market.inventoryCategoryTotals,
            async: false,
            // disable() unregisters the badge provider, drops its listeners and removes every total it drew
            liveStop: true,
        },
        {
            key: 'autoAllButton',
            name: 'Auto All Button',
            category: 'Inventory',
            module: Market.autoAllButton,
            async: false,
            liveStop: true,
        },
        {
            key: 'scrollPlanner',
            name: 'Scroll Planner',
            category: 'Inventory',
            module: Market.scrollPlanner,
            async: false,
            // Switched off mid-run, the progress bar and the menu buttons come off at once
            liveStop: true,
        },
        {
            key: 'inventoryTabs',
            name: 'Custom Inventory Tabs',
            category: 'Inventory',
            module: Market.customTabsFeature,
            async: true,
        },
    ];

    // Actions Features
    const actionsFeatures = [
        {
            key: 'actionTimeDisplay',
            name: 'Action Time Display',
            category: 'Actions',
            module: Actions.actionTimeDisplay,
            async: false,
            // The queued-actions annotations run with the action bar display off
            customCheck: () => Actions.actionTimeDisplay.shouldEnable(),
            healthCheck: () =>
                whenSetting('actionBar_enabled', () =>
                    injectedInto('div[class*="Header_actionName"]', '#mwi-action-time-display')
                ),
        },
        {
            key: 'actionCountdown',
            name: 'Action Bar Countdown',
            category: 'Actions',
            module: Actions.actionCountdown,
            async: false,
        },
        {
            // Off by default: a diagnostic that measures rather than draws, and one
            // the maintainer turns on to chase a report. Its storage read is its own
            // and nothing downstream is ordered against it.
            key: 'actionTimingMonitor',
            name: 'Action Timing Monitor',
            category: 'Actions',
            module: Actions.actionTimingMonitor,
            async: true,
            concurrent: true,
        },
        {
            key: 'actionPanelLayout',
            name: 'Action Panel Layout',
            category: 'Actions',
            module: Actions.actionPanelLayout,
            async: false,
            liveStop: true,
        },
        {
            key: 'quickInputButtons',
            name: 'Quick Input Buttons',
            category: 'Actions',
            module: Actions.quickInputButtons,
            async: false,
            // Any of the three sections it can draw being on is enough; each
            // section is gated on its own setting inside the module.
            setting: [
                'actionPanel_totalTime_quickInputs',
                'actionPanel_showSpeedTime',
                'actionPanel_showLevelProgress',
            ],
            // Left false deliberately: disable() removes every `.mwi-collapsible-section` on the page, which the profit display and scroll chips also draw, so a live stop would take their sections off an open panel.
            liveStop: false,
        },
        {
            key: 'outputTotals',
            name: 'Output Totals',
            category: 'Actions',
            module: Actions.outputTotals,
            async: false,
            // The module bails in initialize() on this setting, so the gate follows it (live start and stop)
            setting: 'actionPanel_outputTotals',
            liveStop: true,
        },
        {
            key: 'maxProduceable',
            name: 'Max Produceable',
            category: 'Actions',
            module: Actions.maxProduceable,
            async: true,
            // Half a second of it is the shared sort manager's storage read,
            // which nothing after this feature is ordered against; the counts
            // it draws are absolutely positioned, so the observer landing later
            // does not move them.
            concurrent: true,
        },
        {
            key: 'gatheringStats',
            name: 'Gathering Stats',
            category: 'Actions',
            module: Actions.gatheringStats,
            async: true,
            // Waits on the same sort-manager read as max produceable, and
            // overlaps it rather than queueing behind it.
            concurrent: true,
            // The module returns early from initialize() when neither per-hour line nor negative-profit hiding is on
            setting: [
                'actionPanel_showProfitPerHour_gathering',
                'actionPanel_showExpPerHour_gathering',
                'actionPanel_hideNegativeProfit',
            ],
            liveStop: true,
        },
        {
            key: 'requiredMaterials',
            name: 'Required Materials',
            category: 'Actions',
            module: Actions.requiredMaterials,
            async: false,
            // Its disable() tears down what initialize() adds, so a live setting
            // change can stop it the same way a character switch does.
            liveStop: true,
        },
        {
            key: 'drinkTimer',
            name: 'Drink Timer',
            category: 'Actions',
            module: Actions.drinkTimer,
            async: false,
            liveStop: true,
        },
        {
            key: 'loadoutGearWarning',
            name: 'Loadout Gear Warning',
            category: 'Actions',
            module: Actions.loadoutGearWarning,
            async: false,
            setting: 'loadoutGearWarning',
            liveStop: true,
        },
        {
            key: 'missingMaterialsButton',
            name: 'Missing Materials Button',
            category: 'Actions',
            module: Actions.missingMaterialsButton,
            async: false,
        },
        {
            key: 'budgetCalculator',
            name: 'Budget Calculator',
            category: 'Actions',
            module: Actions.budgetCalculator,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'actions_budgetCalculator',
            liveStop: true,
        },
        {
            key: 'costSummary',
            name: 'Cost Summary',
            category: 'Actions',
            module: Actions.costSummary,
            async: false,
        },
        {
            key: 'scrollChipsPanel',
            name: 'Scroll Chips',
            category: 'Actions',
            module: Actions.scrollChipsPanel,
            async: false,
            // The chips are the way into the scroll simulation, so they follow its switch both ways
            setting: 'simulateScrollEffects',
            liveStop: true,
        },
        {
            key: 'craftingPlan',
            name: 'Crafting Plan',
            category: 'Actions',
            module: Actions.craftingPlan,
            async: false,
            // The plan panel and the guided walk each bail on their own setting in initialize(), so the gate follows it (live start and stop)
            setting: ['actionPanel_bestCraftingPlan', 'craftingPlan_guidedWalk', 'tasks_mergedCraftingWalk'],
            liveStop: true,
        },
        {
            key: 'productionArbitrageBoard',
            name: 'Production Arbitrage Board',
            category: 'Actions',
            module: Actions.productionArbitrageBoard,
            async: false,
            setting: 'actions_arbitrageBoard',
            liveStop: true,
            // The button only belongs on a production skill page, so a gathering
            // page (which shares the title class) is not a verdict either way
            healthCheck: () =>
                whenSetting('actions_arbitrageBoard', () => {
                    const title = document.querySelector('[class*="GatheringProductionSkillPanel_title"]');
                    if (!title) return null;
                    const production = ['Cheesesmithing', 'Crafting', 'Tailoring', 'Cooking', 'Brewing'];
                    if (!production.some((name) => title.textContent.includes(name))) return null;
                    return Boolean(title.querySelector('.mwi-arbitrage-open'));
                }),
        },
        {
            key: 'craftEnhanceBoard',
            name: 'Craft & Enhance Window',
            category: 'Actions',
            module: Actions.craftEnhanceBoard,
            async: false,
            setting: 'actions_craftEnhance',
            liveStop: true,
            // The button only belongs on a gear-making skill page, so any other page is not a verdict either way
            healthCheck: () =>
                whenSetting('actions_craftEnhance', () => {
                    const title = document.querySelector('[class*="GatheringProductionSkillPanel_title"]');
                    if (!title) return null;
                    const gear = ['Cheesesmithing', 'Crafting', 'Tailoring'];
                    if (!gear.some((name) => title.textContent.includes(name))) return null;
                    // An Iron Cow character has no window and no button (initialize declined), which is not a failure
                    if (!Actions.craftEnhanceBoard.initialized) return null;
                    return Boolean(title.querySelector('.mwi-craft-enhance-open'));
                }),
        },
        {
            key: 'alchemyProfitDisplay',
            name: 'Alchemy Profit Display',
            category: 'Alchemy',
            module: Actions.alchemyProfitDisplay,
            async: false,
            // The module bails in initialize() on this setting, so the gate follows it (live start and stop)
            setting: 'alchemy_profitDisplay',
            liveStop: true,
        },
        {
            key: 'alchemyBestItems',
            name: 'Alchemy Best Items',
            category: 'Alchemy',
            module: Actions.alchemyBestItems,
            async: false,
            setting: 'alchemy_bestItems',
            liveStop: true,
        },
        {
            key: 'alchemyItemPins',
            name: 'Alchemy Item Pins',
            category: 'Alchemy',
            module: Actions.alchemyItemPins,
            async: true,
            // Waits only on its own pin record. The menu observer it registers
            // afterwards shares a class with alchemy item dimming, which styles
            // individual items rather than reordering them, so which of the two
            // registers first does not show.
            concurrent: true,
        },
        {
            key: 'alchemyItemSort',
            name: 'Alchemy Item Sort',
            category: 'Alchemy',
            module: Actions.alchemyItemSort,
            async: true,
            // Waits only on its own order-choice record, same shape as
            // Alchemy Item Pins above; the two share the picker but each owns
            // its own reorder pass, so registration order between them does
            // not matter either.
            concurrent: true,
        },
        {
            key: 'alchemy_openBestAction',
            name: 'Alchemize Opens Best Action',
            category: 'Alchemy',
            module: Actions.alchemyOpenBest,
            async: false,
            liveStop: true,
        },
        {
            key: 'alchemyCatalystMark',
            name: 'Alchemy Catalyst Mark',
            category: 'Alchemy',
            module: Actions.alchemyCatalystMark,
            async: false,
            liveStop: true,
        },
        {
            key: 'alchemyCatalystCheck',
            name: 'Alchemy Catalyst Check',
            category: 'Alchemy',
            module: Actions.alchemyCatalystCheck,
            async: false,
            // One module holds the press for both; either setting alone starts it
            setting: ['alchemyCatalystCheck', 'alchemyLossCheck'],
            // It holds button presses, so clearing both settings must take its listener off at once
            liveStop: true,
        },
        {
            key: 'teaRecommendation',
            name: 'Tea Recommendation',
            category: 'Actions',
            module: Actions.teaRecommendation,
            async: false,
        },
        {
            key: 'lootLogStats',
            name: 'Loot Log Statistics',
            category: 'Actions',
            module: UI.lootLogStats,
            async: true,
            // lootLogHistory (persisting and displaying older entries) does not
            // need the statistics overlays lootLogStats controls, and vice versa.
            setting: ['lootLogStats', 'lootLogHistory'],
            // Left false: the module already follows both of its settings live (syncParts), so nothing stays on screen when they go off.
            liveStop: false,
        },
        {
            key: 'lootLogUnsaved',
            name: 'Loot Log Unsaved Count',
            category: 'Actions',
            module: UI.lootLogUnsaved,
            async: true,
            // Without saved history an opening saves nothing, so both switches must be on
            customCheck: () => Boolean(config.getSetting('lootLogUnsavedCount') && config.getSetting('lootLogHistory')),
            liveStop: true,
        },
        {
            key: 'lootLogPivot',
            name: 'Loot Log Analytics',
            category: 'Actions',
            module: UI.lootLogPivot,
            async: true,
        },
        {
            key: 'inventoryCountDisplay',
            name: 'Inventory Count Display',
            category: 'Actions',
            module: Actions.inventoryCountDisplay,
            async: false,
            // The module checks its own setting, and registers the listener that
            // turns it back on live *before* that check — a listener that only
            // exists once the switch is on can never see it being switched on.
            // So it has to start whatever the switch says.
            customCheck: () => true,
        },
        {
            key: 'pinnedActionsPage',
            name: 'Pinned Actions Page',
            category: 'Actions',
            module: Actions.pinnedActionsPage,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'actions_pinnedPage',
            liveStop: true,
        },
        {
            key: 'skillingOptimizer',
            name: 'Skilling Optimizer',
            category: 'Actions',
            module: Actions.skillingOptimizer,
            async: false,
            liveStop: true,
        },
        {
            key: 'goalPlanner',
            name: 'Goal Planner',
            category: 'General',
            module: Actions.goalPlanner,
            async: true,
            liveStop: true,
            // Waits only on its own goals and last plans; Ctrl+K lists its command by name, so when it is
            // registered does not show.
            concurrent: true,
        },
        {
            key: 'craftPlanner',
            name: 'Craft Planner',
            category: 'General',
            module: Guild.craftPlanner,
            async: false,
            setting: 'craftPlanner',
            liveStop: true,
        },
    ];

    // Combat Features
    const combatFeatures = [
        {
            key: 'damageTracker',
            name: 'Damage Tracker',
            category: 'Combat',
            // `.default` because the global is the module namespace — see
            // the note in libraries/combat.js
            module: Combat.damageTracker.default,
            async: false,
            liveStop: true,
        },
        {
            key: 'damageTakenTracker',
            name: 'Damage Taken Tracker',
            category: 'Combat',
            module: Combat.damageTakenTracker.default,
            async: false,
            liveStop: true,
        },
        {
            key: 'stunPersistenceWatch',
            name: 'Stun Persistence',
            category: 'Combat',
            module: Combat.stunPersistence,
            async: true,
            liveStop: true,
        },
        {
            key: 'waveGapWatch',
            name: 'Wave Gap',
            category: 'Combat',
            module: Combat.waveGap,
            async: true,
            liveStop: true,
        },
        {
            key: 'tickPeriodWatch',
            name: 'Tick Period',
            category: 'Combat',
            module: Combat.tickPeriod,
            async: true,
            liveStop: true,
        },
        {
            key: 'combatRecorder_autoStart',
            name: 'Combat Recorder',
            category: 'Combat',
            module: Combat.combatRecorder,
            async: false,
            // The module is always reachable from the Damage panel's Record
            // button; what this switch turns on is only the automatic start
            customCheck: () => true,
        },
        {
            key: 'manaTracker',
            name: 'Mana Tracker',
            category: 'Combat',
            module: Combat.manaTracker,
            async: false,
        },
        {
            key: 'abilityBookCalculator',
            name: 'Ability Book Calculator',
            category: 'Combat',
            module: Combat.abilityBookCalculator,
            async: false,
        },
        {
            key: 'abilityTooltipTiming',
            name: 'Ability Tooltip Timing',
            category: 'Combat',
            module: Combat.abilityTooltipTiming,
            async: false,
            setting: 'abilityTooltip_effectiveTiming',
            liveStop: true,
        },
        {
            key: 'abilityDictionaryButton',
            name: 'Ability Dictionary Button',
            category: 'Combat',
            module: Combat.abilityDictionaryButton,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'abilities_dictionaryButton',
            liveStop: true,
        },
        {
            key: 'chestKeyMarketButton',
            name: 'Chest Key Market Button',
            category: 'Combat',
            module: Combat.chestKeyMarketButton,
            async: false,
            liveStop: true,
        },
        {
            key: 'zoneIndices',
            name: 'Zone Indices',
            category: 'Combat',
            module: Combat.zoneIndices,
            async: false,
            // Either numbering is reason to run: the module reads mapIndex and taskMapIndex and returns
            // early only when both are off. Its own listeners start and stop it on either, so the registry
            // never stops it (liveStop: false).
            setting: ['mapIndex', 'taskMapIndex'],
            liveStop: false,
            // The health check only asks about the map numbering — every zone button gets one. The task
            // numbering only applies to combat tasks, so with just that on there is nothing to look for.
            healthCheck: () =>
                whenSetting('mapIndex', () =>
                    injectedInto(
                        'div.MainPanel_subPanelContainer__1i-H9 div.CombatPanel_tabsComponentContainer__GsQlg ' +
                            'div.MuiTabs-root.MuiTabs-vertical button.MuiButtonBase-root.MuiTab-root span.MuiBadge-root',
                        'span.script_mapIndex'
                    )
                ),
        },
        {
            key: 'combatScore',
            name: 'Combat Score',
            category: 'Profile',
            module: Combat.combatScore,
            async: false,
            // combatScore only hides the score display; abilitiesTriggers renders
            // its own panel from the same module. Either alone must still run it.
            setting: ['combatScore', 'abilitiesTriggers'],
            liveStop: true,
            // Prefix-matched: anchoring this on the same hashed selector the
            // feature itself uses meant a game rehash blinded check and feature
            // together — the one failure the health pass exists to catch
            healthCheck: () => injectedInto('div[class*="SharableProfile_overviewTab"]', '#mwi-combat-score-panel'),
        },
        {
            key: 'characterCardButton',
            name: 'Character Card Button',
            category: 'Profile',
            module: Combat.characterCardButton,
            async: false,
        },
        {
            key: 'eliteAchievementReminder',
            name: 'Elite Achievement Reminder',
            category: 'Profile',
            module: Combat.eliteAchievementReminder,
            async: false,
        },
        {
            key: 'loadoutEnhancementDisplay',
            name: 'Loadout Enhancement Display',
            category: 'Combat',
            module: Combat.loadoutEnhancementDisplay,
            async: false,
        },
        {
            key: 'loadoutTalismanCheck',
            name: 'Loadout Talisman Check',
            category: 'Combat',
            module: Combat.loadoutTalismanCheck,
            async: false,
        },
        {
            key: 'dungeonTracker',
            name: 'Dungeon Tracker',
            category: 'Combat',
            module: Combat.dungeonTracker,
            async: false,
        },
        {
            key: 'dungeonTrackerUI',
            name: 'Dungeon Tracker UI',
            category: 'Combat',
            module: Combat.dungeonTrackerUI,
            async: false,
            // The panel checks `dungeonTrackerUI` itself, per update, and hides
            // when it is off — but the same handler is what kicks the chat
            // annotations after a completed run, which is deliberately not
            // gated on the panel's switch. Starting it regardless keeps that.
            customCheck: () => true,
        },
        {
            key: 'dungeonTrackerChatAnnotations',
            name: 'Dungeon Tracker Chat',
            category: 'Combat',
            module: Combat.dungeonTrackerChatAnnotations,
            async: false,
            // Waits on nothing: the run history (a scrub plus a full read) is
            // loaded after feature startup. What it installs is a chat observer
            // and a batch pass, and the module already guards its own ordering
            // rather than relying on the registry's: `annotateAllMessages` waits
            // on that load before it touches anything, messages carry `data-processed`, and
            // `chatRunsInCumulative` decides double-counting from the totals
            // that exist now. It has to be order-agnostic anyway - the same
            // paths re-run on a character switch and on every party-tab click.
            //
            // A chat message that lands before the observer is caught by the
            // 1.5 s batch pass over what is already on screen, which is the
            // path restored history arrives on regardless.
            concurrent: true,
        },
        {
            key: 'combatBattleCounter',
            name: 'Combat Battle Counter',
            category: 'Combat',
            module: Combat.combatBattleCounter,
            async: false,
            liveStop: true,
        },
        {
            key: 'combatBossEta',
            name: 'Combat Boss ETA',
            category: 'Combat',
            module: Combat.combatBossEta,
            async: false,
            liveStop: true,
        },
        {
            key: 'combatSummary',
            name: 'Combat Summary',
            category: 'Combat',
            module: Combat.combatSummary,
            async: false,
        },
        {
            key: 'combatDropLuck',
            name: 'Combat Drop Luck',
            category: 'Combat',
            // `.default` because the global is the module namespace — see
            // the note in libraries/combat.js
            module: Combat.combatDropLuck,
            async: false,
        },
        {
            key: 'combatDps',
            name: 'Combat DPS',
            category: 'Combat',
            module: Combat.combatDPS,
            async: false,
            liveStop: true,
        },
        {
            key: 'portraitDps',
            name: 'Portrait DPS',
            category: 'Combat',
            module: Combat.portraitDps,
            async: false,
            liveStop: true,
        },
        {
            key: 'portraitXp',
            name: 'Portrait XP',
            category: 'Combat',
            module: Combat.portraitXp,
            async: false,
            setting: 'portraitXp',
            liveStop: true,
        },
        {
            key: 'combatUnitBadges',
            name: 'Combat Unit Badges',
            category: 'Combat',
            module: Combat.combatUnitBadges,
            async: false,
            liveStop: true,
        },
        {
            key: 'combatUnitBuffBars',
            name: 'Combat Unit Buff Bars',
            category: 'Combat',
            module: Combat.combatUnitBuffBars,
            async: false,
            liveStop: true,
        },
        {
            key: 'combatPartyScrollBadges',
            name: 'Party Scroll Badges',
            category: 'Combat',
            module: Combat.partyScrollBadges,
            async: false,
            liveStop: true,
        },
        {
            key: 'combatConsumableRunway',
            name: 'Combat Consumable Runway',
            category: 'Combat',
            module: Combat.combatConsumableRunway,
            async: false,
            liveStop: true,
        },
        {
            key: 'combatDpsPanel',
            name: 'Combat DPS Panel',
            category: 'Combat',
            module: Combat.combatDpsPanel,
            async: false,
        },
        {
            key: 'partyProfileButton',
            name: 'Party Profile Button',
            category: 'Combat',
            module: Combat.partyProfileButton,
            async: false,
            setting: 'combatProfileButton',
            liveStop: true,
        },
        {
            key: 'combatStats',
            name: 'Combat Stats',
            category: 'Combat',
            module: Combat.combatStats,
            async: false,
            // The single largest blocking startup await in the script - 606 ms
            // of IndexedDB and half a millisecond of our own code - and every
            // combat feature after it was queued behind that read.
            //
            // It waits only on its own two records (the consumable trackers and
            // the last run's snapshot). What it registers afterwards is a socket
            // listener pair and a tab button, and neither is order-bound:
            // `new_battle` is re-sent throughout a fight, so a frame missed in
            // the window is superseded rather than lost; and the Statistics tab
            // is appended on a 1 s timer, which stays behind combat-sim's
            // observer-driven button either way.
            //
            // Nothing downstream reads the collector at its own initialize.
            // Every reader - the consumables and party-loot panels, dungeon ROI,
            // party luck, the consumable alerts - calls `getLatestData()` on a
            // render or a tick and is written for it returning null, which is
            // the same state it is in before any fight has happened.
            concurrent: true,
        },
        {
            key: 'labyrinthTracker',
            name: 'Labyrinth Tracker',
            category: 'Combat',
            module: Combat.labyrinthTracker,
            async: false,
            // Waits only on its own best-levels record, then adds one
            // `labyrinth_updated` listener whose first message is a seed
            // (`prevRoomData` starts null and nothing is diffed against it), so
            // arriving a beat later costs nothing.
            //
            // Its one dependent, labyrinth-best-level, registers through
            // `onUpdate` - a list this initialize never clears, only `disable`
            // does - and re-reads the bests on a 500 ms catch-up timer, four
            // times the load it would be racing.
            concurrent: true,
            liveStop: true,
        },
        {
            key: 'labyrinthRunLedger',
            name: 'Labyrinth Run Ledger',
            category: 'Combat',
            module: Combat.labyrinthRunLedger,
            async: false,
        },
        {
            key: 'labyrinthTorchWarning',
            name: 'Labyrinth Torch Warning',
            category: 'Combat',
            module: Combat.labyrinthTorchWarning,
            async: false,
            // The line in the bar and the notification: either one alone needs the module
            setting: ['labyrinthTorchWarning', 'notifications_labyrinthTorches'],
            liveStop: true,
        },
        {
            key: 'labyrinthBestLevel',
            name: 'Labyrinth Best Level',
            category: 'Combat',
            module: Combat.labyrinthBestLevel,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'labyrinthTracker',
            liveStop: true,
        },
        {
            key: 'labyrinthShopPrices',
            name: 'Labyrinth Shop Prices',
            category: 'Combat',
            module: Combat.labyrinthShopPrices,
            async: false,
        },
        {
            key: 'labyrinthClearRate',
            name: 'Labyrinth Clear Rate',
            category: 'Combat',
            module: Combat.labyrinthClearRate,
            async: false,
            // The module carries two features on two settings — the room-tile
            // calculator and the live clear chance — and the live one must run
            // with the calculator off. Each half starts on its own setting, and
            // `isRunning` sends the registry back in when the second is switched
            // on after the first brought the module up.
            setting: ['labyrinthClearRate', 'labyrinthLiveProgress'],
            // Left false: the module already follows both halves live (watchHalfSettings), so nothing stays on screen when they go off.
            liveStop: false,
            isRunning: () => Combat.labyrinthClearRate.isRunning(),
        },
        {
            key: 'labyrinthMissingSuppliesButton',
            name: 'Labyrinth Missing Supplies Button',
            category: 'Combat',
            module: Combat.labyrinthMissingSupplies,
            async: false,
            liveStop: true,
        },
        {
            key: 'combatBuySuppliesButton',
            name: 'Combat Buy Supplies Button',
            category: 'Combat',
            module: Combat.combatBuySupplies,
            async: false,
            liveStop: true,
        },
        {
            key: 'skillingBuySuppliesButton',
            name: 'Skilling Buy Supplies Button',
            category: 'Actions',
            module: Actions.skillingBuySupplies,
            async: false,
            liveStop: true,
        },
        {
            // Registered under the control switch, but the module also applies the saved size with the
            // stepper hidden, so the gate is always open and the module reads both settings itself.
            key: 'labyrinthGridScaleControl',
            name: 'Labyrinth Grid Scale',
            category: 'Combat',
            module: Combat.labyrinthGridScale,
            async: false,
            customCheck: () => true,
        },
        {
            key: 'labyrinthMonsterStatCheck',
            name: 'Monster Stat Check',
            category: 'Combat',
            module: Combat.monsterStatCheckUI,
            async: false,
            // Its module takes itself down when the switch goes off but leaves
            // switching back on to the registry, so the registry has to ask
            // rather than remember that it once started it
            isRunning: () => Combat.monsterStatCheckUI.isRunning(),
        },
        {
            key: 'labyrinthRoomLogs',
            name: 'Labyrinth Room Logs',
            category: 'Combat',
            module: Combat.labyrinthRoomLogs,
            async: true,
            // Waits only on its own record; its tab re-asserts its place after
            // the Lab Sim button itself, so registration order does not decide it.
            concurrent: true,
        },
        {
            key: 'loadoutSnapshot',
            name: 'Loadout Snapshots',
            category: 'Combat',
            module: Combat.loadoutSnapshot,
            async: true,
        },
        {
            key: 'metzLoadoutPublisher',
            name: 'Metz Loadout Publisher',
            category: 'Combat',
            module: Combat.metzLoadoutPublisher,
            async: true,
            // Copies the saved loadouts to GM storage for the Metz site; needs the store it reads
            customCheck: () => config.isFeatureEnabled('loadoutSnapshot'),
        },
        {
            key: 'metzPartyLoadoutPublisher',
            name: 'Metz Party Loadout Publisher',
            category: 'Combat',
            module: Combat.metzPartyLoadoutPublisher,
            // Copies partymates' View Loadouts to GM storage for the Metz team import. No setting of its
            // own, like the capture it reads: a loadout the user opened is one they asked to see.
        },
        {
            key: 'scrollSimulatorUI',
            name: 'Scroll Simulator UI',
            category: 'Combat',
            module: Combat.scrollSimulatorUI,
            async: false,
        },
        {
            key: 'combatSim',
            name: 'Combat Simulator',
            category: 'Combat',
            module: Combat.combatSim,
            async: false,
        },
        {
            key: 'labSim',
            name: 'Lab Simulator',
            category: 'Combat',
            module: Combat.labSim,
            async: false,
        },
    ];

    // UI Features
    const uiFeatures = [
        {
            key: 'equipmentLevelDisplay',
            name: 'Equipment Level Display',
            category: 'UI',
            module: UI.equipmentLevelDisplay,
            async: false,
            // Either half being on is enough; each draws under its own setting
            // inside the module (itemIconLevel for equipment/ability-book text,
            // showsKeyInfoInIcon for key/fragment zone text).
            setting: ['itemIconLevel', 'showsKeyInfoInIcon'],
            liveStop: true,
        },
        {
            key: 'alchemyItemDimming',
            name: 'Alchemy Item Dimming',
            category: 'UI',
            module: UI.alchemyItemDimming,
            async: false,
        },
        {
            key: 'skillExperiencePercentage',
            name: 'Skill Experience Percentage',
            category: 'UI',
            module: UI.skillExperiencePercentage,
            async: false,
            // The percentage is read off the bar's inline width, so a bar
            // without one is not yet something the feature could have acted on
            healthCheck: () =>
                injectedInto('[class*="NavigationBar_currentExperience"][style*="width"]', '.mwi-exp-percentage'),
        },
        {
            key: 'combatLevelProgress',
            name: 'Decimal Combat Level',
            category: 'UI',
            module: UI.combatLevelProgress,
            async: false,
            healthCheck: () =>
                injectedInto(
                    '[class*="NavigationBar_nav__"]:has(svg[aria-label="navigationBar.combat"]) [class*="NavigationBar_level"]',
                    '.mwi-combat-level-precise'
                ),
        },
        {
            key: 'externalLinks',
            name: 'External Links',
            category: 'UI',
            module: UI.externalLinks,
            async: false,
            // The module bails in initialize() on this setting, so the gate follows it (live start and stop)
            setting: 'ui_externalLinks',
            liveStop: true,
        },
        {
            key: 'equipmentMismatchWarning',
            name: 'Equipment Mismatch Warning',
            category: 'UI',
            module: UI.equipmentMismatchWarning,
            async: false,
            liveStop: true,
        },
        {
            key: 'talismanWindowValues',
            name: 'Talisman Window Values',
            category: 'UI',
            module: Guild.talismanWindowValues,
            async: false,
            liveStop: true,
        },
        {
            key: 'talismanTooltip',
            name: 'Talisman Tooltip',
            category: 'UI',
            module: Guild.talismanTooltip,
            async: false,
            liveStop: true,
        },
        {
            key: 'talismanRollButtonNames',
            name: 'Talisman Roll Button Names',
            category: 'UI',
            module: Guild.talismanRollButtons,
            async: false,
            liveStop: true,
        },
        {
            key: 'talismanRerollAdvisor',
            name: 'Talisman Reroll Advisor',
            category: 'UI',
            module: Guild.talismanRerollAdvisor,
            async: false,
            liveStop: true,
        },
        {
            key: 'hideLabyrinthBadge',
            name: 'Hide Labyrinth Badge',
            category: 'UI',
            module: UI.hideLabyrinthBadge,
            async: false,
            liveStop: true,
        },
        {
            key: 'hideGuildBadge',
            name: 'Hide Guild Badge',
            category: 'UI',
            module: UI.hideGuildBadge,
            async: false,
            liveStop: true,
        },
        {
            // Always on: no setting, it only adds a title where an element has none
            key: 'warningHoverTips',
            name: 'Warning Hover Tips',
            category: 'UI',
            module: UI.warningHoverTips,
            customCheck: () => true,
            async: false,
            liveStop: true,
        },
        {
            key: 'hideGatheringPrompts',
            name: 'Hide Gathering Prompts',
            category: 'UI',
            module: UI.hideGatheringPrompts,
            async: false,
            liveStop: true,
        },
        {
            key: 'combatScale',
            name: 'Combat Panel Scale',
            category: 'UI',
            module: UI.combatPanelScale,
            async: false,
        },
        {
            // Text size and font for Toolasha's own surfaces. No master switch:
            // at the defaults it writes no stylesheet at all, and every setting
            // it reads applies live through its own listeners.
            key: 'textAppearance',
            name: 'Text Appearance',
            category: 'UI',
            module: UI.textAppearance,
            async: false,
            customCheck: () => true,
        },
        {
            key: 'updateCheck',
            name: 'Update Check',
            category: 'UI',
            module: UI.updateCheck,
            async: false,
            // Always initialized: with the setting off it says once, ever, that
            // the opt-in exists; the setting gates the actual checking inside
            customCheck: () => true,
        },
        {
            // The select gates behavior inside (off opens no channel), so the
            // module always initializes
            key: 'tabVersionSync',
            name: 'Tab Version Sync',
            category: 'UI',
            module: UI.tabVersionSync,
            async: false,
            customCheck: () => true,
        },
        {
            // A `max-height` fix for a Firefox-only layout bug in three game
            // dialogs (see modal-scroll-caps.js) — not a togglable feature, so
            // no settings-schema entry: always on, same as updateCheck above.
            key: 'modalScrollCaps',
            name: 'Modal Scroll Caps',
            category: 'UI',
            module: UI.modalScrollCaps,
            async: false,
            customCheck: () => true,
        },
        {
            // Firefox only (see bar-glide.js): the game's stat bars glide on the compositor
            // instead of by a width transition. Looks the same, so no setting.
            key: 'barGlide',
            name: 'Bar Glide',
            category: 'UI',
            module: UI.barGlide,
            async: false,
            customCheck: () => true,
        },
        {
            // Keep native and injected Combat tabs reachable in narrow panes.
            key: 'combatTabsLayout',
            name: 'Combat Tabs Layout',
            category: 'UI',
            module: UI.combatTabsLayout,
            async: false,
            customCheck: () => true,
        },
        {
            // Bound the Tasks strip and wrap injected board controls in narrow panes.
            key: 'tasksPanelLayout',
            name: 'Tasks Panel Layout',
            category: 'UI',
            module: UI.tasksPanelLayout,
            async: false,
            customCheck: () => true,
        },
        {
            // Puts back the exact dragged inventory/chat width the game
            // truncates on reload (see drag-size-restore.js) — a fix, not a
            // togglable feature, so always on.
            key: 'dragSizeRestore',
            name: 'Drag Size Restore',
            category: 'UI',
            module: UI.dragSizeRestore,
            async: false,
            customCheck: () => true,
        },
        {
            key: 'panelSizeMemory',
            name: 'Panel Size Memory',
            category: 'UI',
            module: UI.panelSizeMemory,
            async: false,
            liveStop: true,
        },
        {
            key: 'tabReorder',
            name: 'Tab Reorder',
            category: 'UI',
            module: UI.tabReorder,
            async: true,
            // Waits only on its own stored order and applies it by CSS order
            // with a deferred re-apply; nothing later shares the strip.
            concurrent: true,
            liveStop: true,
        },
        {
            key: 'overlayPanel',
            name: 'Overlay Panel',
            category: 'Interface',
            module: UI.overlayPanel,
            async: true,
            // The row list it resolves after its await is built at *import*
            // time - `utils/overlay-rows.js` is registered into at module scope
            // - so it does not depend on which features have initialized, and
            // `resolveRows` appends anything registered later at draw time.
            //
            // The two other things it does post-await are order-free by
            // construction: the palette entry, because `registeredCommands`
            // sorts by name precisely so registration order cannot show; and
            // the panel itself, which registers `managedZ: false` and so takes
            // no part in the z-order or the cascade. The tab button that
            // mirrors its open state re-syncs off `VISIBILITY_EVENT`, so it
            // reads the panel correctly whichever of the two lands first.
            concurrent: true,
            liveStop: true,
        },
        {
            key: 'overlayTabButton',
            name: 'Overlay Tab Button',
            category: 'Interface',
            module: UI.overlayTabButton,
            async: false,
            // The button is a switch for the overlay, so the overlay's own setting
            // is part of the gate: switching the overlay off live-stops the button
            // too (left up, a click would redraw a disabled overlay), and switching
            // it on starts a button the module refused at page load.
            customCheck: () => Boolean(config.getSetting('overlayTabButton') && config.getSetting('overlayPanel')),
            // The button is a switch for the overlay and the module refuses to
            // draw one when the overlay itself is off
            healthCheck: () =>
                whenSetting('overlayPanel', () => {
                    if (!findCharacterTabList()) return null;
                    return Boolean(document.getElementById('toolasha-overlay-tab'));
                }),
            liveStop: true,
        },
        {
            key: 'commandPalette',
            name: 'Command Palette',
            category: 'Interface',
            module: UI.commandPalette,
            async: false,
            // No entry in config's own feature map, so the schema switch is what
            // decides — without this the palette would be on regardless
            setting: 'commandPalette',
            liveStop: true,
        },
        {
            key: 'draggableModals',
            name: 'Draggable Modals',
            category: 'UI',
            module: UI.draggableModals,
            async: true,
            // Waits only on its own offsets record and then registers one
            // `Modal_modalContent` watcher. The class has other watchers, but
            // nothing they do collides: the drag bar is always prepended to the
            // content element, so where it sits does not depend on who ran
            // first, and everything it touches happens when a modal opens,
            // long after any startup batch.
            concurrent: true,
            liveStop: true,
        },
        {
            key: 'orderFormTopRow',
            name: 'Order Form Placement',
            category: 'UI',
            module: UI.orderFormPlacement,
            async: false,
            setting: 'orderFormTopRow',
            liveStop: true,
        },
        {
            key: 'altClickNavigation',
            name: 'Alt+Click Navigation',
            category: 'Navigation',
            module: UI.altClickNavigation,
            async: false,
        },
        {
            key: 'inventoryDoubleClickMarket',
            name: 'Inventory Double-Click to Marketplace',
            category: 'Navigation',
            module: UI.inventoryMarketDoubleClick,
            async: false,
            // Its module only listens while this is on; disable() removes the listener
            setting: 'inventoryDoubleClickMarket',
            liveStop: true,
        },
        {
            key: 'tokenShopShortcuts',
            name: 'Token Shop Shortcuts',
            category: 'Navigation',
            module: UI.tokenShopShortcuts,
            async: false,
            liveStop: true,
        },
        {
            key: 'collectionNavigation',
            name: 'Collection Navigation',
            category: 'Navigation',
            module: UI.collectionNavigation,
            async: false,
            liveStop: true,
        },
        {
            key: 'collectionFilters',
            name: 'Collection Filters',
            category: 'Collection',
            module: UI.collectionFilters,
            async: true,
            // Injects its stylesheet *before* its await, so the one thing here
            // with a document order keeps it. The await is its own filter
            // record; afterwards it registers two class watchers it is the sole
            // watcher of, and a `character_initialized` handler that re-reads
            // the same record. Nothing outside the module imports it.
            concurrent: true,
            customCheck: () =>
                config.isFeatureEnabled('collectionFilters') ||
                config.isFeatureEnabled('collectionFavorites') ||
                config.getSetting('collectionFilters_skillingBadges'),
        },
        {
            key: 'collectionOptimizer',
            name: 'Collection Points Optimizer',
            category: 'Collection',
            module: Market.collectionOptimizer,
            async: false,
            // Its disable() removes the panel and drops the priced routes, so a
            // live setting change can stop it the same way a character switch does.
            liveStop: true,
        },
        {
            key: 'itemFinder',
            name: 'Item Finder',
            category: 'Market',
            module: Market.itemFinder,
            async: false,
            setting: 'market_itemFinder',
            // Its disable() unregisters the command, destroys the panel and abandons any build in flight
            liveStop: true,
        },
        {
            key: 'achievementFinisher',
            name: 'Achievement Hints',
            category: 'Collection',
            module: Guild.achievementFinisher,
            async: false,
            // Always loaded: the "Toolasha hints" checkbox on the Achievements tab must exist to turn
            // the hints back on, so the module gates the card hints on the setting itself
            customCheck: () => true,
            // Its disable() removes the hints, the checkbox and its listeners
            liveStop: true,
        },
        { key: 'chatCommands', name: 'Chat Commands', category: 'Chat', module: Guild.chatCommands, async: true },
        {
            key: 'chatProfileLink',
            name: 'Chat Profile Link',
            category: 'Chat',
            module: Guild.chatProfileLink,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'chat_profileLink',
            liveStop: true,
        },
        {
            key: 'partyBadgeSplit',
            name: 'Party Badge Split',
            category: 'Chat',
            module: Guild.partyBadgeSplit,
            async: true,
            // initialize() bails on this setting, so the gate follows it; disable() removes every node, style and listener
            setting: 'chat_partyBadgeSplit',
            liveStop: true,
        },
        {
            key: 'whisperBack',
            name: 'Whisper Back',
            category: 'Chat',
            module: Guild.whisperBack,
            async: false,
            // initialize() bails on this setting, so the gate follows it; disable() removes every listener and fill
            setting: 'chat_whisperBack',
            liveStop: true,
        },
        {
            key: 'mentionTracker',
            name: 'Mention Tracker',
            category: 'Chat',
            module: Guild.mentionTracker,
            async: true,
            // The module bails in initialize() on this setting, so the gate follows it (live start and stop)
            setting: 'chat_mentionTracker',
            liveStop: true,
        },
        {
            key: 'popOutChat',
            name: 'Pop-Out Chat',
            category: 'Chat',
            module: Guild.popOutChat,
            async: true,
            // The module bails in initialize() on this setting, so the gate follows it (live start and stop)
            setting: 'chat_popOut',
            liveStop: true,
        },
        { key: 'chatBlockList', name: 'Chat Block List', category: 'Chat', module: Guild.chatBlockList, async: false },
        {
            key: 'chat_24hrTimestamps',
            name: 'Chat 24hr Timestamps',
            category: 'Chat',
            module: Guild.chat24hrTimestamps,
            async: false,
            liveStop: true,
        },
        {
            key: 'chatCalculator',
            name: 'Chat Calculator',
            category: 'Chat',
            module: Guild.chatCalculator,
            async: false,
            // The module adds one document listener and its disable() removes it
            setting: 'chat_calculator',
            liveStop: true,
        },
        {
            key: 'chatLeftColumn',
            name: 'Chat Left Column',
            category: 'Chat',
            module: Guild.chatLeftColumn,
            async: true,
            // initialize() bails on this setting, so the gate follows it; disable() removes the style, class,
            // handle and listeners
            setting: 'chat_leftColumn',
            liveStop: true,
        },
        {
            key: 'shop_maxBuyButton',
            name: 'Shop Max Buy Button',
            category: 'Shop',
            module: UI.shopMaxBuyButton,
            async: false,
            liveStop: true,
        },
        {
            key: 'shopTokenValues',
            name: 'Shop Token Values',
            category: 'Shop',
            module: UI.shopTokenValues,
            async: false,
            liveStop: true,
        },
        {
            key: 'chatHistoryExtender',
            name: 'Chat History Extender',
            category: 'Chat',
            module: Guild.chatHistoryExtender,
            async: false,
            // Not concurrent because the flag would buy nothing. Its
            // `initialize()` has no await in it at all - the 52 ms it spends is
            // 45 ms of its own code (hydrating the messages already on screen,
            // building tab handlers), and the restore it does start is fired
            // unawaited on purpose. Deferring a promise that is already
            // resolved moves no work off the critical path; the CPU is the
            // cost, and it is paid wherever the call happens.
        },
        {
            key: 'taskProfitDisplay',
            name: 'Task Profit Display',
            category: 'Tasks',
            module: UI.taskProfitDisplay,
            async: false,
            // The module's own list, so the gate and its switch-off teardown cannot drift apart
            customCheck: () => UI.taskProfitDisplay.shouldEnable(),
        },
        {
            key: 'taskRerollTracker',
            name: 'Task Reroll Tracker',
            category: 'Tasks',
            module: UI.taskRerollTracker,
            async: false,
            concurrent: true,
            // Waits only on its own IndexedDB reroll map. Everything it
            // registers after that await is late-safe: the WebSocket
            // `quests_updated` handler and the `character_initialized` handler
            // both merge with Math.max and the latter re-reads
            // `dataManager.characterData` if the event has already fired, and
            // its two DOM observers are backed by `updateAllTaskDisplays()`,
            // which re-scans every card on the page rather than relying on
            // having seen them appear.
            //
            // Its one visible insertion - the "Reroll spent:" line at the top
            // of a task card - shares that slot with task-profit-display.js,
            // which is registered earlier and so already wins it; deferring
            // this one further cannot reorder them. And what it installs is a
            // readout, not a guard before an irreversible action (compare
            // alchemy_actionProtection below, left serial for that reason).
            //
            // The one blocker was task-reroll-badge.js reading
            // `taskRerollData` with no fallback; it now falls back to the
            // server payload the way task-statistics.js does.
            liveStop: true,
        },
        {
            key: 'taskSorter',
            name: 'Task Sorter',
            category: 'Tasks',
            module: UI.taskSorter,
            async: false,
            liveStop: true,
        },
        {
            key: 'taskIcons',
            name: 'Task Icons',
            category: 'Tasks',
            module: UI.taskIcons,
            async: false,
            // The attribute rather than `.mwi-task-icon`: it is stamped on every
            // card the feature has looked at, whereas an icon depends on a sprite
            // resolving, and a missing sprite is a different complaint
            healthCheck: () =>
                injectedInto(
                    '[class*="TasksPanel_taskList"] [class*="RandomTask_randomTask"]',
                    '[class*="RandomTask_randomTask"][data-mwi-task-processed]'
                ),
        },
        {
            key: 'taskInventoryHighlighter',
            name: 'Task Inventory Highlighter',
            category: 'Tasks',
            module: UI.taskInventoryHighlighter,
            async: false,
            liveStop: true,
        },
        {
            key: 'taskStatistics',
            name: 'Task Statistics',
            category: 'Tasks',
            module: UI.taskStatistics,
            async: false,
            healthCheck: () =>
                injectedInto(
                    '[class*="TasksPanel_tabsComponentContainer"] [class*="TabsComponent_tabsContainer"]',
                    '.toolasha-task-stats-btn'
                ),
        },
        {
            key: 'taskClaimCollector',
            name: 'Task Claim Collector',
            category: 'Tasks',
            module: UI.taskClaimCollector,
            async: false,
            liveStop: true,
        },
        {
            key: 'taskClaimToast',
            name: 'Task Claim Toast',
            category: 'Tasks',
            module: UI.taskClaimToast,
            async: false,
        },
        {
            key: 'taskRerollSpendBadge',
            name: 'Task Reroll Spend Badge',
            category: 'Tasks',
            module: UI.taskRerollBadge,
            async: false,
        },
        {
            key: 'taskRerollProtection',
            name: 'Task Reroll Protection',
            category: 'Tasks',
            module: UI.taskRerollProtection,
            async: true,
        },
        {
            key: 'taskAutoReroll',
            name: 'Task Auto-Reroll Reminder',
            category: 'Tasks',
            module: UI.taskAutoReroll,
            async: true,
        },
        {
            key: 'tasks_rerollWalk',
            name: 'Task Reroll Walk',
            category: 'Tasks',
            module: UI.taskRerollWalk,
            async: true,
            // Last of the task-panel features: waits only on its own records and
            // nothing after it touches the task panel header.
            concurrent: true,
        },
        {
            key: 'tasks_mergedCraftingWalk',
            name: 'Merged Crafting Walk',
            category: 'Tasks',
            // From the actions bundle, where the crafting plan and the walk it
            // drives already live; registered here because the task board is the
            // surface it attaches to. Gated on its own setting inside, like the
            // reroll walk above.
            module: Actions.taskCraftingTrain,
            async: false,
        },
        {
            key: 'skillRemainingXP',
            name: 'Remaining XP',
            category: 'Skills',
            module: UI.remainingXP,
            async: false,
            // Needs a nav entry that both has an XP bar and names its skill — the skill icon
            // (or, failing that, the label) is what the remaining figure is computed from
            healthCheck: () => {
                const bars = [...document.querySelectorAll('[class*="NavigationBar_currentExperience"]')];
                const named = bars.some((bar) =>
                    bar
                        .closest('[class*="NavigationBar_nav"]')
                        ?.querySelector('use[href*="skills_sprite"], [class*="NavigationBar_label"]')
                );
                if (!named) return null;
                if (document.querySelector('.mwi-remaining-xp')) return true;
                // At the level cap nothing has XP left, so nothing is drawn and that is not a failure
                return UI.remainingXP.expectsDisplay() ? false : null;
            },
            liveStop: true,
        },
        {
            key: 'xpTracker',
            name: 'XP/hr Tracker',
            category: 'Skills',
            module: UI.xpTracker,
            async: false,
            // The key is only the sidebar rate's switch; the tooltip's time to
            // level has its own, and the module gates each part itself. Gating
            // on the key alone took the tooltip away from anyone who hid the
            // sidebar rates.
            setting: ['xpTracker', 'xpTracker_timeTillLevel'],
            // Left false deliberately: a live stop and restart rebuilds the combat session baseline (its rate for the fight in progress) and leaves a gap in the recorded history.
            liveStop: false,
            // Every listener it owns - `character_initialized`,
            // `action_completed`, `actions_updated` - is registered
            // *before* its first await, so deferring the wait
            // cannot widen a recording window. What is left after the await is
            // the nav-bar rate spans and the skill-tooltip watcher, both of
            // which find or create their own anchors rather than appending in
            // turn, and neither of which anything else reads.
            concurrent: true,
        },
        {
            key: 'skillCheckpoints',
            name: 'Skill Checkpoints',
            category: 'Skills',
            module: UI.skillCheckpoints,
            async: false,
            // A daily recorder with no switch of its own: the skill tooltip's
            // "This month" line reads it, so it records whatever the tooltip
            // settings say. Unregistered from 2026-08-30 until now, which left
            // that line blank for everyone.
            customCheck: () => true,
            // Every listener is on before the wait, which is today's reading going into its own record; the
            // tooltip reads that record on hover.
            concurrent: true,
        },
        {
            key: 'abilityCheckpoints',
            name: 'Ability Checkpoints',
            category: 'Skills',
            module: Market.abilityCheckpoints,
            async: false,
            // The ability book panel's XP rate reads this daily recorder; like
            // skillCheckpoints it has no switch and was never registered.
            customCheck: () => true,
        },
        {
            key: 'housePanelObserver',
            name: 'House Panel Observer',
            category: 'House',
            module: UI.housePanelObserver,
            async: true,
        },
        {
            key: 'transmuteRates',
            name: 'Transmute Rates',
            category: 'Dictionary',
            module: UI.transmuteRates,
            async: false,
        },
        {
            key: 'alchemy_transmuteHistory',
            name: 'Transmute History Tracker',
            category: 'Alchemy',
            module: Actions.transmuteHistoryTracker,
            async: false,
        },
        {
            key: 'alchemy_transmuteHistoryViewer',
            name: 'Transmute History Viewer',
            category: 'Alchemy',
            module: Actions.transmuteHistoryViewer,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'alchemy_transmuteHistory',
            liveStop: true,
        },
        {
            key: 'alchemy_coinifyHistory',
            name: 'Coinify History Tracker',
            category: 'Alchemy',
            module: Actions.coinifyHistoryTracker,
            async: false,
        },
        {
            key: 'alchemy_coinifyHistoryViewer',
            name: 'Coinify History Viewer',
            category: 'Alchemy',
            module: Actions.coinifyHistoryViewer,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'alchemy_coinifyHistory',
            liveStop: true,
        },
        {
            key: 'alchemy_decomposeHistory',
            name: 'Decompose History Tracker',
            category: 'Alchemy',
            module: Actions.decomposeHistoryTracker,
            async: false,
        },
        {
            key: 'alchemy_decomposeHistoryViewer',
            name: 'Decompose History Viewer',
            category: 'Alchemy',
            module: Actions.decomposeHistoryViewer,
            async: false,
            // Its module only does anything while this is on; the gate lets a live switch-on start it
            setting: 'alchemy_decomposeHistory',
            liveStop: true,
        },
        {
            key: 'alchemy_actionProtection',
            name: 'Alchemy Action Protection',
            category: 'Alchemy',
            module: Actions.alchemyActionProtection,
            async: true,
            // Deliberately NOT concurrent, though it satisfies the ordering
            // rule the flag is about (it waits only on its own protection map,
            // the other users of its anchor are registered earlier, and its
            // click guard is its own).
            //
            // What it registers after that await is an interlock: the
            // double-confirm that stands between a Decompose click and an
            // irreversible loss of protected items. Deferring it moves that
            // guard from "up shortly after this feature's own storage read" to
            // "up when the slowest member of the whole concurrent batch has
            // finished", which is several hundred milliseconds later on a cold
            // start. Every other flagged feature pays for a late arrival in a
            // readout that fills in a moment; this one pays in an item the
            // player cannot get back. Its await is a single settings read, so
            // it is one of the cheapest members of the batch to give up.
        },
        {
            key: 'enhancementFeature',
            name: 'Enhancement Tracker',
            category: 'Enhancement',
            module: UI.enhancementFeature,
            async: false,
            // The registry key has no setting of its own. A canceled startup must
            // be restartable, and switching off retires its pending reads and UI.
            setting: 'enhancementTracker',
            isRunning: () => UI.enhancementFeature.isInitialized,
            liveStop: true,
        },
        {
            key: 'enhancementXPH',
            name: 'Enhancing Calculator',
            category: 'Enhancement',
            module: UI.xphCalculator,
            async: false,
            liveStop: true,
        },
        {
            key: 'enhanceSim_protectionMarketplaceButton',
            name: 'Enhancement Protection Marketplace Button',
            category: 'Enhancement',
            module: UI.enhancementProtectionMarketplace,
            async: false,
            liveStop: true,
        },
        {
            key: 'enhancementItemPins',
            name: 'Enhancement Item Pins',
            category: 'Enhancement',
            module: UI.enhancementItemPins,
            async: true,
            // Waits only on its own pin record; the menu observer it
            // registers afterwards does not race anything else on the panel.
            concurrent: true,
            liveStop: true,
        },
        {
            key: 'wideEnhancingPanel',
            name: 'Wider Enhancing Panel',
            category: 'Enhancement',
            module: UI.wideEnhancingPanel,
            async: false,
            setting: 'enhancingPanel_wide',
            liveStop: true,
        },
        {
            key: 'riskOfRuin',
            name: 'Risk of Ruin Calculator',
            category: 'Risk of Ruin',
            module: Guild.riskOfRuinUI,
            async: false,
        },
        {
            key: 'patchChanges',
            name: 'What the Patch Changed',
            category: 'Insights',
            module: Guild.patchChanges,
            async: false,
            setting: 'patchChanges',
            liveStop: true,
        },
        {
            key: 'guildXPDisplay',
            name: 'Guild XP Display',
            category: 'Guild',
            module: Guild.guildXPDisplay,
            async: false,
            // The key switches only the XP/hr rates, rankings and weekly chart, which the
            // render paths check themselves. The Overview idle-members list, the Trials-tab
            // unsigned roster/whisper template, and the Members-table extras (game mode,
            // joined date, activity) ride on the same module under their own settings, so
            // gating the module on this key took them away too.
            customCheck: () => true,
        },
        {
            key: 'guildCreditValue',
            name: 'Guild Credit Value',
            category: 'Guild',
            module: Guild.guildCreditValue,
            async: false,
            // The key switches only the credit table and the shrine block, which
            // check it themselves. The trial tier badges, the signup Copy List
            // button and the token-exchange reading ride on the same module and
            // run whatever it says, so gating the module on it took them away too.
            customCheck: () => true,
        },
        {
            key: 'guildRoster',
            name: 'Guild Roster',
            category: 'Guild',
            module: Guild.guildRosterView,
            async: false,
        },
        {
            key: 'profileGuildBackButton',
            name: 'Guild Profile Back Button',
            category: 'Guild',
            module: Guild.guildProfileBack,
            async: false,
            setting: 'profileGuildBackButton',
            // disable() removes the button, both listeners and the observer
            liveStop: true,
        },
        {
            key: 'guildTrialLedger',
            name: 'Guild Trial Ledger',
            category: 'Guild',
            module: Guild.guildTrialLedgerView,
            async: true,
            // Its row, command and guild listener are on before the wait, which reads what the ledger table shows for
            // its own panel alone. Reading the trial record may heal it, a write that folds in whatever was stored
            // since; the only other writer is Guild Trials, which this already ran beside.
            concurrent: true,
        },
        {
            key: 'guildTrialSim',
            name: 'Guild Trial Simulator',
            category: 'Guild',
            module: Guild.guildTrialSim,
            async: false,
            // Its disable() removes the Trial Sim tab button, the panel and its
            // command, and aborts a run, so turning it off takes effect live.
            liveStop: true,
        },
        {
            key: 'insights_calibration',
            name: 'Prediction Calibration',
            category: 'Insights',
            module: UI.predictionCalibration,
            async: true,
        },
        {
            key: 'leaderboardXPTracker',
            name: 'Leaderboard XP Tracker',
            category: 'Leaderboard',
            module: Guild.leaderboardXPTracker,
            async: false,
            liveStop: true,
        },
        {
            key: 'leaderboardXPDisplay',
            name: 'Leaderboard XP Display',
            category: 'Leaderboard',
            module: Guild.leaderboardXPDisplay,
            async: false,
        },
        {
            key: 'leaderboardRankBadges',
            name: 'Leaderboard Rank Badges',
            category: 'Leaderboard',
            module: Guild.leaderboardRankBadges,
            async: true,
            // A select, not a switch: the module reads its own setting and
            // watches it, so changing the dropdown takes effect without a
            // refresh. Off starts nothing beyond that watch.
            customCheck: () => true,
        },
        {
            key: 'emptyQueueNotification',
            name: 'Empty Queue Notification',
            category: 'Notifications',
            module: UI.emptyQueueNotification,
            async: true,
            // No feature-map entry under this key, so the gate used to be always open: the schema setting is
            // the real switch, and without this it neither started live nor could be stopped live.
            setting: ['notifiEmptyAction', 'notifiQueueThresholds'],
            liveStop: true,
        },
        {
            key: 'communityBuffAlerts',
            name: 'Community Buff Expiry Alerts',
            category: 'Notifications',
            module: UI.communityBuffAlerts,
            async: true,
            // No entry in config's feature map, so the schema setting is the
            // only gate — an unknown registry key would otherwise default to on
            setting: 'notifications_communityBuffExpiring',
            liveStop: true,
        },
        {
            key: 'labyrinthRunAlerts',
            name: 'Labyrinth Stopped Alerts',
            category: 'Notifications',
            module: UI.labyrinthRunAlerts,
            async: true,
            // As above: no feature-map entry, so the schema setting is the only
            // gate and an unknown registry key would otherwise default to on
            setting: 'notifications_labyrinthRunFinished',
            liveStop: true,
        },
        {
            key: 'combatConsumableAlerts',
            name: 'Combat Consumable Alerts',
            category: 'Notifications',
            module: UI.combatConsumableAlerts,
            async: true,
            // Schema setting is the only gate; no feature-map entry
            setting: 'notifications_combatConsumableLow',
            liveStop: true,
        },
        {
            key: 'labyrinthEntryAlerts',
            name: 'Labyrinth Entry Alerts',
            category: 'Notifications',
            module: UI.labyrinthEntryAlerts,
            async: true,
            // Schema setting is the only gate; no feature-map entry.
            setting: 'notifications_labyrinthEntryAvailable',
            liveStop: true,
        },
        {
            key: 'combatDeathAlerts',
            name: 'Combat Death Alerts',
            category: 'Notifications',
            module: UI.combatDeathAlerts,
            async: true,
            setting: 'notifications_combatDeath',
            liveStop: true,
        },
        {
            key: 'combatDeathRecap',
            name: 'Death Recap',
            category: 'Combat',
            module: UI.combatDeathRecap,
            async: true,
            setting: 'combatDeathRecap',
            liveStop: true,
        },
        {
            key: 'skillLevelUpAlerts',
            name: 'Skill Milestone Alerts',
            category: 'Notifications',
            module: UI.skillLevelUpAlerts,
            async: true,
            // Schema setting is the only gate; no feature-map entry.
            setting: 'notifications_skillLevelUp',
            liveStop: true,
        },
        {
            key: 'ttlTargetAlerts',
            name: 'Time-to-Level Target Alerts',
            category: 'Notifications',
            module: UI.ttlTargetAlerts,
            async: true,
            // Schema setting is the only gate; no feature-map entry.
            setting: 'notifications_ttlTargetReached',
            liveStop: true,
        },
        {
            key: 'bestiaryPointsAlerts',
            name: 'Bestiary Points Alerts',
            category: 'Notifications',
            module: UI.bestiaryPointsAlerts,
            async: true,
            // Schema setting is the only gate; no feature-map entry.
            setting: 'notifications_bestiaryPointsTarget',
            // Clearing the setting must take the combat handlers down: left installed they keep
            // crediting kills while check() returns early, and re-enabling announces an old crossing.
            liveStop: true,
            // Every listener is on before the wait, which is for its own two records; nothing else reads them.
            concurrent: true,
        },
        {
            key: 'marketUndercutAlerts',
            name: 'Market Undercut Alerts',
            category: 'Notifications',
            module: UI.marketUndercutAlerts,
            async: true,
            // The overbid table reads the same observations, so it keeps the module running too
            setting: ['notifications_marketListingUndercut', 'market_overbidPanel'],
            // Both consumers (the notification and the overbid table) can be switched off mid-session; once
            // neither wants the price observations the module must stop gathering them, not wait for a reload.
            // Switching either on is already a live start: the gate opens and the registry initializes it.
            liveStop: true,
        },
        {
            key: 'savingsGoalAlerts',
            name: 'Savings Goal Alerts',
            category: 'Notifications',
            // In the Market bundle rather than the UI one: it reads the
            // Equipment Savings panel's costed lists, which live there.
            module: Market.savingsGoalAlerts,
            async: true,
            setting: 'notifications_savingsGoalReached',
            // Its armed bits only follow the market while the check runs; switching it off must drop them,
            // or re-enabling inherits a bit set before the goal was spent and re-saved for, and says nothing.
            liveStop: true,
        },
        {
            key: 'priceTargetAlerts',
            name: 'Price Target Alerts',
            category: 'Notifications',
            // In the Market bundle for the same reason as the savings-goal
            // alert: it reads the price panel's pins and that panel's pooled
            // dataset, both of which live there.
            module: Market.priceTargetAlerts,
            async: true,
            setting: 'notifications_priceTargetReached',
            // As the savings-goal alert: the armed bits and the refresh timer must not outlive the setting.
            liveStop: true,
        },
        {
            key: 'enhancementTargetAlerts',
            name: 'Enhancement Target Alerts',
            category: 'Notifications',
            module: UI.enhancementTargetAlerts,
            async: true,
            setting: 'notifications_enhancementTarget',
            liveStop: true,
        },
        {
            key: 'philoStoneAlerts',
            name: 'Philosopher’s Stone Alerts',
            category: 'Notifications',
            module: UI.philoStoneAlerts,
            async: true,
            setting: 'notifications_philosophersStone',
            liveStop: true,
        },
        {
            key: 'partyStatusAlerts',
            name: 'Party Status Alerts',
            category: 'Notifications',
            module: UI.partyStatusAlerts,
            async: true,
            // Schema setting is the only gate; no feature-map entry
            setting: 'notifications_partyStatus',
            liveStop: true,
        },
        {
            key: 'trialGearGuard',
            name: 'Trial Gear Guard',
            category: 'Guild',
            module: Guild.trialGearGuard,
            async: false,
            setting: 'notifications_trialGearGuard',
            liveStop: true,
        },
        {
            key: 'taskSlotAlerts',
            name: 'Task Slot Alerts',
            category: 'Notifications',
            module: UI.taskSlotAlerts,
            async: true,
            setting: 'notifications_taskSlotsFull',
            liveStop: true,
        },
        {
            // Reads the stored notices for this character, so the panel, the tile and the Welcome Back
            // count show them after a reload rather than only once a new notice arrives. Ahead of the
            // session briefing, which reads the count, so not `concurrent`.
            key: 'noticeLogPanel',
            name: 'Notice Log',
            category: 'Notifications',
            module: UI.noticeLogPanel,
            async: true,
            // The log has no switch: notices are recorded and the panel is always reachable
            customCheck: () => true,
        },
        {
            key: 'queueMonitor',
            name: 'Queue Monitor',
            category: 'General',
            module: UI.queueMonitor,
            async: false,
            // `queueMonitor` switches the panel only. The module's initialize
            // also starts the cross-character queue snapshot and the idle
            // alerts — the latter on its own separate setting — and registers
            // the listener that opens the panel live. None of that may be
            // skipped because the panel itself is off.
            customCheck: () => true,
        },
        {
            key: 'takeoverAutoReload',
            name: 'Takeover Auto-Reload',
            category: 'General',
            module: UI.takeoverAutoReload,
            async: false,
            // A select, not a checkbox: 'off' is a truthy string, so the plain
            // config switch would always read as on
            customCheck: () => {
                const minutes = Number(config.getSettingValue('takeoverAutoReload', 'off'));
                return Number.isFinite(minutes) && minutes > 0;
            },
            liveStop: true,
        },
        {
            key: 'dataChangeAutoReload',
            name: 'Data-Change Auto-Reload',
            category: 'General',
            module: UI.dataChangeAutoReload,
            async: false,
            // A select, not a checkbox: 'off' is a truthy string
            customCheck: () => {
                const seconds = Number(config.getSettingValue('dataChangeAutoReload', 'off'));
                return Number.isFinite(seconds) && seconds > 0;
            },
            liveStop: true,
        },
        {
            key: 'characterActivityStatus',
            name: 'Character Activity Status',
            category: 'General',
            module: Actions.characterActivity,
            async: true,
            // Writes only this character's own projection record; nothing else reads it while
            // the game is running
            concurrent: true,
        },
        {
            key: 'sessionBriefing',
            name: 'Session Briefing',
            category: 'General',
            module: UI.sessionBriefing,
            async: true,
            // Awaits only its own stored listing snapshot before drawing into
            // the game's Welcome Back modal; nothing else reads or writes either.
            concurrent: true,
            liveStop: true,
        },
        {
            // Registry key stays ironCowFarm (persisted enable/disable state);
            // the display name is "Iron Bell Farming".
            key: 'ironCowFarm',
            name: 'Iron Bell Farming',
            category: 'General',
            module: Guild.ironCowFarmPanel,
            async: true,
            // Waits only on its own stored loop and overrides, and reopens its
            // own panel; nothing else touches either.
            concurrent: true,
            liveStop: true,
        },
        {
            key: 'accountView',
            name: 'Account View',
            category: 'General',
            module: UI.accountView,
            async: true,
            // Last in the registry and waits only on its own character record,
            // so nothing is ordered after what it does.
            concurrent: true,
            // No entry in settings-schema yet, so `getSetting`'s own default is
            // what decides — an unknown key returns whatever is passed here
            customCheck: () => config.getSetting('accountView', true),
        },
    ];

    // Combine all features
    const allFeatures = [...leadFeatures, ...marketFeatures, ...actionsFeatures, ...combatFeatures, ...uiFeatures];

    // Convert to feature registry format
    const features = allFeatures.map((feature) => {
        // Modules may export either disable() or cleanup() as their teardown;
        // some cleanup(instance) implementations expect the instance returned by initialize().
        const teardown =
            typeof feature.module.disable === 'function'
                ? (instance) => feature.module.disable(instance)
                : typeof feature.module.cleanup === 'function'
                  ? (instance) => feature.module.cleanup(instance)
                  : undefined;
        let instance = null;
        // Bumped by every teardown, so a late-landing initialize() can tell that
        // the instance slot it is about to fill is no longer its own.
        let teardownGeneration = 0;
        return {
            key: feature.key,
            name: feature.name,
            category: feature.category,
            // Always await: modules whose initialize() is async but were
            // registered without the async flag would otherwise store a
            // pending Promise as the instance and escape error handling
            initialize: async () => {
                const generation = teardownGeneration;
                const started = await feature.module.initialize();
                // A `character_switching` teardown that lands while this is in
                // flight — now up to fifteen initializers wide, since the
                // concurrent batch defers all of their awaits to the end — has
                // already read the slot and handed what it found to the module.
                // Writing the late result in anyway leaves the departing
                // character's instance sitting where the *arriving* character's
                // disable() will find it, and hand it to a `cleanup(instance)`
                // that expects its own. Drop it: the module keeps whatever
                // internal state it built, and the switch's re-initialise is
                // what puts a live instance back in the slot.
                if (generation !== teardownGeneration) return;
                instance = started;
            },
            disable: teardown
                ? () => {
                      teardownGeneration += 1;
                      const current = instance;
                      instance = null;
                      return teardown(current);
                  }
                : undefined,
            // Forwarded, and it has to be listed here: this mapping builds each
            // registry entry from an explicit field list, so anything the
            // definitions above set and this object does not name is dropped on
            // the way in. `concurrent` was dropped for its whole life —
            // `initializeFeatures` read `feature.concurrent`, found `undefined`
            // on every entry, and awaited all sixteen flagged features one after
            // another, which is the ~1.3 s of blocking startup the flag exists
            // to remove. `src/entrypoint.test.js` now derives the field list
            // from what `feature-registry.js` actually reads, so the next field
            // added there fails a test instead of arriving dead.
            //
            // (`async:` used to be forwarded here too. Nothing has ever read it
            // off a registry entry — the registry decides on the returned value,
            // not on a flag — so it is not carried across. The annotations on
            // the definitions above are left as documentation of which module
            // initializers are async.)
            concurrent: feature.concurrent || undefined,
            customCheck: feature.customCheck || undefined,
            // A settings-schema id (or any-of array) the registry derives the gate from; see `evaluateGate`
            setting: feature.setting || undefined,
            isRunning: feature.isRunning || undefined,
            // Without this the checks above would be dropped on the way into the
            // registry, and `checkFeatureHealth` would go on finding nothing
            healthCheck: feature.healthCheck || undefined,
            // Opts a feature into `runLiveStops()`: a setting change that closes
            // its gate disables it live through the `teardown` built above,
            // instead of only ever starting it.
            liveStop: feature.liveStop || undefined,
        };
    });

    // Replace feature registry's features array
    featureRegistry.replaceFeatures(features);
}

/**
 * Menu commands and the on-page notice for a one-shot startup mode (safe start / startup log).
 * Never throws: a failure here must not stop the script from starting.
 * @param {'safe'|'debug'|null} mode - The mode this load was started in
 */
function setupStartupModeUi(mode) {
    const startupMode = Core.startupMode;
    if (!startupMode) return;
    try {
        const onDownload = () =>
            startupMode.downloadStartupLog(
                startupMode.buildStartupLog({
                    mode,
                    performanceMonitor,
                    errorLog,
                    version: Utils.scriptVersion?.scriptVersion?.() || null,
                })
            );
        startupMode.registerMenuCommands({ mode, onDownload });
        if (mode) startupMode.showModeNotice({ mode, onDownload });
    } catch (error) {
        console.error('[Toolasha] Startup mode setup failed:', error);
    }
}

if (combatSimulatorSite === 'metz') {
    Combat.combatSimIntegrationMetz.initialize();

    // Skip all other initialization
} else if (combatSimulatorSite) {
    // Initialize combat sim integration only
    Combat.combatSimIntegration.initialize();

    // Skip all other initialization
} else if (safeStart) {
    // Safe start: no feature runs. Deliberately no websocket hook, no DOM observer, no storage or
    // config initialization and no registry - the game gets a page with nothing of ours attached
    // (the websocket hook patches the socket the game opens, which is the most invasive thing we
    // do, and the whole point of this mode is to rule us out). Only the menu command and the
    // notice, which need nothing from the game. Settings and data are never read or written.
    setupStartupModeUi('safe');
} else {
    setupStartupModeUi(startupModeRequest);
    // A debug start also keeps the stall ledger running from the first moment
    if (startupModeRequest === 'debug') {
        // Recording is off by default; without it stalls carry no suspects or recent events
        performanceMonitor.enabled = true;
        performanceMonitor.startStallWatch?.();
    }

    // CRITICAL: Install WebSocket hook FIRST, before game connects
    webSocketHook.install();

    // CRITICAL: Start centralized DOM observer SECOND, before features initialize
    domObserver.start();

    // Always-on character-select watcher. Registered here rather than through the feature
    // registry because character select can be the very first screen of a session, with no
    // character initialized and so no feature lifecycle running to start it.
    Actions.characterSelectRenderer.startWatching();

    // Set up scroll listener to dismiss stuck tooltips
    setupScrollTooltipDismissal();

    // Hide Toolasha's panels while the game shows its Disconnected screen. Page-level, not a
    // registry feature: a page that loads straight into Disconnected needs it before any feature runs.
    UI.disconnectPanelGuard?.initialize();

    // Initialize network alert (must be early, before market features)
    Market.networkAlert.initialize();

    // Remember every loadout the game shares (View Loadout). Not a registry feature: a loadout the
    // user opens before settings load, or with every sim feature off, is still one they opened.
    Utils.viewLoadout?.startLoadoutCapture?.();

    // Start capturing client data from localStorage (for Combat Sim export)
    webSocketHook.captureClientDataFromLocalStorage();

    // From here on, every interval the script creates reports into the rolling
    // stats while measuring is on — the stall ledger's attribution net
    Core.installIntervalTracing?.();

    // Long-lived tabs need a caller to re-check the 15-minute snapshot cache even when
    // no optional market watcher is enabled. The API timer uses unforced fetches and the
    // shared in-flight dedup, so other refresh callers cannot create a request burst.
    marketAPI.startAutoRefresh();

    performanceMonitor.mark('script:start');

    // Register all features from libraries
    registerFeatures();

    // Initialize action panel observer (special case - not a regular feature)
    Actions.initActionPanelObserver();

    // Initialize storage and config THIRD (async)
    // Store the promise so character_initialized can wait for storage readiness
    const storageReady = (async () => {
        try {
            // Initialize storage (opens IndexedDB)
            await storage.initialize();
            performanceMonitor.mark('storage:open');

            // Party View Loadouts saved before the reload. Not awaited: nothing below needs them,
            // and the sim redraws when they land (view-loadout.js, onPartyLoadoutsRestored)
            Utils.viewLoadout?.restorePartyLoadouts?.();

            // Initialize config (loads settings from storage)
            await config.initialize();
            performanceMonitor.mark('config:loaded');

            // Best-effort and fire-and-forget: not on the critical path for
            // anything below, and guarded to never throw or surface an error
            // to the player. See its own docs for why it exists.
            //
            // storage-persistence.js's requestPersistence() is deliberately
            // NOT called here any more — it used to fire unprompted at every
            // boot, which is silent on Chrome but raises a visible permission
            // doorhanger on Firefox with no explanation attached. It is now
            // only reachable from a settings-panel notice that explains first
            // and asks on a user gesture (settings-ui.js, near the backup
            // controls).
            settingsMirror.startMirroring();

            // Flush pending writes on every way a page can go away.
            //
            // `beforeunload` alone is not enough: a mobile tab that is
            // backgrounded and then killed, or a bfcache-eligible navigation,
            // never fires it, and up to three seconds of debounced writes go
            // with the page. `pagehide` covers the bfcache case and
            // `visibilitychange`→hidden covers backgrounding, which is the last
            // event a discarded tab reliably gets.
            //
            // Only one of the three also gives the IndexedDB connection back,
            // and the difference between them is the difference between a page
            // that is ending and a page that might not be:
            //
            // - `visibilitychange`→hidden fires every time the tab is
            //   backgrounded, which is constantly, and the page keeps running.
            //   Closing here would leave a tab the user comes back to with no
            //   database. Flush only.
            // - `beforeunload` fires when a navigation *starts*, and that
            //   navigation can still be called off — any handler on the page
            //   that asks for a confirmation gives the user a Stay button, and a
            //   page that stays must still have a database. Flush only. Nothing
            //   is lost by waiting: when the unload does go through, `pagehide`
            //   follows it, and `pagehide` cannot be cancelled.
            // - `pagehide` is the page ending, in both of its endings — thrown
            //   away, or frozen into the bfcache. Both want the connection
            //   given back (see `storage.closeForTeardown()`), and the second
            //   one gets it again on `pageshow`.
            const flushPendingWrites = () => {
                storage.flushAll();
            };
            window.addEventListener('beforeunload', flushPendingWrites);
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'hidden') flushPendingWrites();
            });
            window.addEventListener('pagehide', () => {
                storage.closeForTeardown('pagehide');
            });
            // Unconditional rather than gated on `event.persisted`: a `pageshow`
            // that follows a `pagehide` in the same page's life is a restore
            // however it is labelled, and `reopenAfterRestore()` is a no-op
            // unless `pagehide` actually closed the connection.
            window.addEventListener('pageshow', () => {
                storage.reopenAfterRestore();
            });

            // Initialize Data Manager immediately
            // Don't wait for localStorageUtil - it handles missing data gracefully
            dataManager.initialize();
        } catch (error) {
            console.error('[Toolasha] Storage/config initialization failed:', error);
            // Initialize anyway
            dataManager.initialize();
        }
    })();

    // Setup character switch handler once (NOT inside character_initialized listener).
    // scheduleFailedFeatureRecovery gives a switch's initializeFeatures() the same
    // health-check/retry/report treatment boot gives its own initializeFeatures().
    featureRegistry.setupCharacterSwitchHandler(scheduleFailedFeatureRecovery, (characterId, characterName) =>
        UI.settingsMirrorRestore.maybeOffer(characterId, characterName)
    );

    // A setting switched on mid-session starts the features its gate opens,
    // with the same recovery for what fails to come up.
    featureRegistry.setupLiveFeatureStart(scheduleFailedFeatureRecovery);

    // Whether the one-time startup block below has already run this page load.
    //
    // `init_character_data` arrives again whenever the game opens a new socket
    // for a character that is already loaded — a reconnect, or a trip out to
    // character select and straight back into the same character. Data-manager
    // compares the incoming id against `currentCharacterId`, finds them equal,
    // and so emits neither `character_switching` nor `character_switched`; what
    // it does emit is `character_initialized` with `_isCharacterSwitch: false`,
    // which is indistinguishable from the first login.
    //
    // Without this guard the whole block ran a second time with nothing having
    // taken the first run down — teardown only ever runs off `character_switching`
    // — so every feature's `initialize()` executed over the top of a live one:
    // observers and `config.onSettingChange` callbacks registered twice, panels
    // built twice, and the instance the first run stored dropped where no later
    // `disable()` could reach it. A same-character re-init needs nothing from
    // here; a different character is a switch, which feature-registry owns.
    let startupBegun = false;
    // Whether the startup canary has run, so a later game data swap reruns the schema half
    let schemaCanaryRan = false;

    // The same check for a character switched to later. Late enough that the
    // new character's stats message has landed; the check itself skips a
    // switch still under way and any character it has already compared.
    dataManager.on('character_switched', () => {
        setTimeout(() => UI.gearStatsCheck?.runGearStatsCheck?.(), 3000);
    });

    // The schema canary again for game data swapped in after its startup run: the copy a
    // game patch brings is the one most likely to have a new shape. Before that run there
    // is nothing to do, since the startup run reads whatever copy is held by then.
    dataManager.on('client_data_updated', () => {
        if (!schemaCanaryRan) return;
        try {
            const failures = UI.schemaCanary.runSchemaCanary();
            if (failures.length > 0) {
                console.warn(
                    '[Toolasha] Schema canary found missing game data after a game data update:',
                    failures.map((f) => f.name)
                );
                UI.healthStatus.reportFailures(failures);
            }
        } catch (error) {
            console.error('[Toolasha] Schema canary after a game data update failed:', error);
        }
    });

    dataManager.on('character_initialized', (_data) => {
        performanceMonitor.mark('character:data');
        // Skip full initialization during character switches
        // The character_switched handler in feature-registry already handles reinitialization
        if (_data._isCharacterSwitch) {
            return;
        }

        if (startupBegun) {
            return;
        }
        startupBegun = true;

        // Initialize all features using the feature registry
        setTimeout(async () => {
            try {
                // Ensure storage/config are initialized before loading character settings
                // On Steam, character data can arrive before IndexedDB is open
                await storageReady;
                // Sub-mark inside the character:data → settings:character gap: this
                // one says whether storageReady was still pending (should not be —
                // storage:open/config:loaded land within the first ~100ms) or whether
                // the setTimeout below it had to wait for a busy main thread before
                // this line even ran. A trace where this sits right after
                // character:data means the delay was all in config.loadSettings();
                // one where it doesn't means the machine was contended before this
                // code got a turn at all.
                performanceMonitor.mark('settings:storageReady');

                // Start the one startup market load now, not awaited: the
                // first market feature used to force a fresh fetch inside its
                // initializer and every feature after it waited behind that
                // network round trip. Kicked off here — storage is open and the
                // socket is connected, the two things the fetch needs — it
                // overlaps the settings load and the features that follow;
                // callers that need it join the in-flight request.
                marketAPI.fetch().catch((error) => {
                    console.error('[Toolasha] Startup market fetch failed:', error);
                });

                // Offer to restore this character's settings from the
                // GM-side mirror before the character's own load, when the
                // live map turns out to be missing — see
                // settings-mirror-restore.js. Awaited only for the offer to
                // start; maybeOffer() does not itself wait on the player's
                // answer, so an unanswered dialog never holds up the feature
                // layer below. An acceptance answered later reaches the
                // settings map through its own loadSettings() call, made from
                // inside settings-mirror-restore.js once the player answers.
                await UI.settingsMirrorRestore.maybeOffer(
                    dataManager.getCurrentCharacterId(),
                    dataManager.getCurrentCharacterName()
                );

                // Reload config settings with character-specific data
                await config.loadSettings();
                // Isolates config.loadSettings() itself — the IndexedDB reads for
                // the character's settings key and the one-time-rewrite flag — from
                // applyColorSettings() and everything after settings:character.
                performanceMonitor.mark('settings:loaded');
                config.applyColorSettings();
                performanceMonitor.mark('settings:character');

                // Both dual-install signals, once the settings map has been
                // read: the page claim (a second copy that ran before or after
                // this one) and the fingerprint (setting ids that vanished from
                // the stored map between two loads of this same build, which
                // only another script sharing the storage can do).
                // Started here, so it reads the stored ids and this character's key before any feature runs,
                // but not awaited: it only ever warns, and its read and immediate write queue behind startup's
                // large storage writes. Awaited, it held every feature back by up to 8 s on a load.
                let fingerprintKey = null;
                let storedIdsRead = null;
                try {
                    fingerprintKey = Core.settingsStorage.getCharacterStorageKey();
                    storedIdsRead = config.storedSettingIds();
                } catch (error) {
                    console.error('[Toolasha] Dual-install check failed:', error);
                }
                void (async () => {
                    try {
                        if (!storedIdsRead) return;
                        const missing = await dualInstallGuard.checkSettingsFingerprint(
                            fingerprintKey,
                            await storedIdsRead,
                            Utils.scriptVersion.scriptVersion() || 'unknown',
                            Core.getAllSettingIds()
                        );
                        // Settings the history can bring back get its own notice (settings-ui.js), which offers
                        // that; saying the same event twice would bury it
                        const recoverable = missing.length > 0 && Boolean(await settingsHistory?.settled?.());
                        if (
                            dualInstallClaimed ||
                            dualInstallGuard.claimLost() ||
                            (missing.length > 0 && !recoverable)
                        ) {
                            warnDualInstall();
                        }
                    } catch (error) {
                        console.error('[Toolasha] Dual-install check failed:', error);
                    }
                    performanceMonitor.mark('startup:dualInstallChecked');
                })();

                // MWITools, checked here rather than at import time for the same
                // reason as the signals above: its own public-api and
                // mobile-viewport-fix modules need a turn to run first, and this
                // point — after the settings load that follows character init —
                // is well past that in the common case. checkMwiToolsWithRetries
                // covers the uncommon one, where MWITools' own boot is gated
                // behind a similar async chain and has not settled yet.
                checkMwiToolsWithRetries();

                // Before features initialise: the conservative-defaults policy
                // has to turn a new switch off before anything reads it — a
                // feature switched off after startup has already run once
                await UI.whatsNew.applyPolicy();
                performanceMonitor.mark('startup:whatsNewPolicy');

                // Start the Settings UI now and let it settle alongside the
                // scroll-simulator read rather than ahead of it: its synchronous
                // half (styles, the panel observer) runs at once, the custom
                // price overrides read it still owes the features overlaps
                // the read below, and its panel-only state loads on first
                // panel open.
                const settingsUIReady = UI.settingsUI.initialize().catch((error) => {
                    console.error('[Toolasha] Settings UI initialization failed:', error);
                });

                // Initialize scroll simulator storage (character-specific)
                await Combat.scrollSimulator.initialize().catch((error) => {
                    console.error('[Toolasha] Scroll simulator initialization failed:', error);
                });
                performanceMonitor.mark('startup:scrollSimulator');

                // The overrides read is the one thing features expect settled
                await settingsUIReady;
                performanceMonitor.mark('startup:settingsUI');

                const initFailures = await featureRegistry.initializeFeatures();
                if (startupModeRequest === 'debug') Core.startupMode?.recordInitFailures?.(initFailures);
                performanceMonitor.mark('startup:complete');

                void showStartupPopups();

                // Health check after initialization. The failed-features half
                // (health check, one retry, report) is shared with the
                // character-switch path — see scheduleFailedFeatureRecovery.
                scheduleFailedFeatureRecovery(initFailures);

                // Selector canary: runs regardless of whether any single feature
                // reported unhealthy, because a game update can rename every
                // class at once without a single per-feature check noticing —
                // each one's anchor is just "not open," which reads as null.
                //
                // The schema canary is the same argument one layer down: the
                // script hardcodes the game's own data keys and hrids, and a
                // renamed one produces empty maps and null lookups rather
                // than an error. Both are reported together — two toasts
                // about the same game update is one toast too many.
                //
                // Note: Settings tab health check removed - tab only appears when user opens settings panel
                setTimeout(() => {
                    schemaCanaryRan = true;
                    const canaryFailures = [...checkAnchorCanaries(), ...UI.schemaCanary.runSchemaCanary()];
                    if (canaryFailures.length > 0) {
                        console.warn(
                            '[Toolasha] Canary found missing anchors or game data — the game may have updated:',
                            canaryFailures.map((f) => f.name)
                        );
                        UI.healthStatus.reportFailures(canaryFailures);
                    }
                }, 500); // Wait 500ms after initialization to check health

                // Worn-gear figures against the game's own stats, once for this
                // character (runGearStatsCheck never throws and stays silent
                // unless ours comes out higher than the game's)
                setTimeout(() => UI.gearStatsCheck?.runGearStatsCheck?.(), 1500);
            } catch (error) {
                // Nothing below this point ran, so the console was the only place
                // that said so — and a script that silently did not start is
                // indistinguishable from one that was never installed
                console.error('[Toolasha] Feature initialization failed:', error);
                showToast(`Toollennium failed to start: ${error.message}`, {
                    kind: 'error',
                    duration: 0,
                    action: {
                        label: 'Diagnostics',
                        onClick: () =>
                            UI.healthStatus.showHealthStatus([
                                {
                                    key: 'startup',
                                    name: 'Toollennium startup',
                                    reason: error.message || String(error),
                                },
                            ]),
                    },
                });
            }
        }, 100);
    });

    // Expose minimal user-facing API
    const targetWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

    targetWindow.Toolasha.version = '3.111.0';
    // Which fork this build came from. Version numbers are shared with
    // upstream, so the what's-new popup keys on the (fork, version) pair —
    // the same number on a different fork is still an update.
    targetWindow.Toolasha.fork = 'Millennium44/Toolasha';

    // Feature toggle API (for users to manage settings via console)
    targetWindow.Toolasha.features = {
        list: () => config.getFeaturesByCategory(),
        enable: (key) => config.setFeatureEnabled(key, true),
        disable: (key) => config.setFeatureEnabled(key, false),
        toggle: (key) => config.toggleFeature(key),
        status: (key) => config.isFeatureEnabled(key),
        info: (key) => config.getFeatureInfo(key),
    };

    // Guild XP data management
    targetWindow.Toolasha.guild = {
        resetMemberXP: () => Guild.guildXPTracker.resetMemberData(),
        memberSample: (name) => Guild.guildXPTracker.getRawMemberSample(name),
    };

    // The per-player trial panel, so the command palette can reach it the way it
    // reaches every other panel — through the page rather than through an import
    targetWindow.Toolasha.guildTrialScoreboard = Guild.guildTrialScoreboard;

    // Another userscript sharing this database can opt some of its own keys in
    // the settings store into the cross-device sync — small settings and live
    // state, not caches. Validated and remembered by
    // features/sync/sync-external-keys.js; reached through the UI library so the
    // split build has one registry, the one the sync reads.
    //   window.Toolasha.sync.registerKeys({ owner: 'some-script', prefixes: ['someScriptPrefs_'] })
    //   window.Toolasha.sync.unregisterKeys({ owner: 'some-script' }) — all of its prefixes, or name some
    // Set here, after the libraries load: a script that runs first has to wait for it.
    // All three return promises: each waits for this device's saved registrations to load.
    targetWindow.Toolasha.sync = {
        registerKeys: (registration) => UI.syncKeys.register(registration),
        unregisterKeys: (registration) => UI.syncKeys.unregister(registration),
        registeredKeys: () => UI.syncKeys.list(),
    };

    // Debug utilities (for diagnosing issues via console)
    targetWindow.Toolasha.debug = {
        storage: () => {
            const diag = storage.diagnostics();
            console.log('=== Storage Diagnostics ===');
            console.log('DB connection exists:', diag.dbExists);
            console.log('Storage available:', diag.available);
            console.log('DB name:', diag.dbName);
            console.log('DB version:', diag.dbVersion);
            console.log('Reconnecting:', diag.reconnecting);
            console.log('Last null reason:', diag.lastNullReason || 'never');
            console.log('Pending writes:', diag.pendingWrites);
            console.log('Active timers:', diag.activeTimers);
            return diag;
        },
        // The errors this script's own code has logged or thrown this session,
        // newest first — what the settings panel's Diagnostics section shows
        errors: () => errorLog?.getEntries?.() || [],
        // This tab's cross-device sync events: leadership, the schedule, and why each tick did what it did
        syncTrace: () => UI.syncTrace?.() || [],
        // Which game tab leads sync, from any tab: every tab answers with its character. Logs and returns the text
        syncLeader: async () => {
            const text = (await UI.syncLeader?.()) ?? 'not in this build';
            console.log(text);
            return text;
        },
        clearErrors: () => errorLog?.clear?.(),
        // The selector canary, callable directly for a spot-check without
        // waiting for the delayed health pass to run it on its own.
        canary: checkAnchorCanaries,
        // Diff the whole selector registry against the game's stylesheets —
        // the after-a-game-update sweep, without visiting a single screen.
        // Extra selectors (a feature's private ones) can be handed in.
        selectorAudit: (extra) => UI.selectorAudit.runSelectorAudit(extra),
        // The same, for the shape of the game data rather than the page
        schema: () => UI.schemaCanary.runSchemaCanary(),
        // The health report on demand, rather than only when a startup toast
        // leads to it. Assembles the failures the delayed pass would — minus the
        // startup-only init failures, which are not available once the page is
        // running — refreshes the storage numbers so the report is current,
        // logs it so it is copyable straight from the console, and opens the
        // panel with its Copy button. Returns the report text, or null on error.
        // Live-check helpers: what a button would do, from the console, with nothing clicked.
        // The card link for the character as worn, or for a saved loadout by id or name; nothing opens.
        cardLink: (loadout) => Combat.characterCardButton?.cardLink?.(loadout) ?? Promise.resolve(null),
        // Add or remove one Equipment Watch target exactly as the Watch button does; returns whether
        // it is watched afterward. Changes the watch list (it syncs), so use it on test characters.
        watch: (itemHrid, enhancementLevel = 0) => {
            Market.watchTarget?.(itemHrid, enhancementLevel);
            return Boolean(Market.isTargeted?.(itemHrid, enhancementLevel));
        },
        unwatch: (itemHrid, enhancementLevel = 0) => {
            Market.unwatchTarget?.(itemHrid, enhancementLevel);
            return Boolean(Market.isTargeted?.(itemHrid, enhancementLevel));
        },
        health: async () => {
            try {
                const failures = mergeFailures(featureRegistry.checkFeatureHealth(), [
                    ...checkAnchorCanaries(),
                    ...UI.schemaCanary.runSchemaCanary(),
                ]);
                await UI.healthStatus.refreshStorageFacts();
                const report = UI.healthStatus.buildDiagnosticReport(failures);
                console.log(report);
                UI.healthStatus.showHealthStatus(failures);
                return report;
            } catch (error) {
                console.error('[Toolasha] Building the health report failed:', error);
                return null;
            }
        },
    };
}

/**
 * Test-only seams. `entrypoint.js` otherwise runs for side effects, but the
 * dependency guard executes during import and `checkMwiToolsWithRetries`
 * schedules real timers from inside a one-shot startup sequence. Exporting the
 * pure decisions lets tests exercise the production paths without duplicating
 * them or attempting to boot the script twice.
 */
export {
    checkMwiToolsWithRetries as _checkMwiToolsWithRetries,
    chartUnavailableNotice as _chartUnavailableNotice,
    githubOutageLine as _githubOutageLine,
    missingLibraries as _missingLibraries,
};
