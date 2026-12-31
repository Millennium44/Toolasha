#!/usr/bin/env node
/**
 * Bundle-sharing check.
 *
 * The production build splits the script into several iife bundles, and any
 * `src/utils/**` module that two bundles both reach is silently copied into
 * each of them unless `rollup.config.js` declares it external (the
 * `utilsExternalGlobals` map) and `src/libraries/utils.js` exports it. Two
 * copies means divergent state — the config's own comments record the
 * casualties (duplicated watch timers, stale geometry caches, a second toast
 * stack) — and nothing used to notice until a panel misbehaved.
 *
 * The same hazard exists for `src/core/**`, whose modules are constructed
 * singletons meant to be reached through `Toolasha.Core.*` — a second copy
 * there registers a second set of WebSocket/DOM observers and runs a second
 * state machine.
 *
 * This script makes the rule executable: it walks the static import graph from
 * every production bundle entry, using the same `external` predicates the
 * build itself uses, and fails loudly on any module under a policed prefix
 * (see POLICED_PREFIXES) that ends up bundled inline into two or more bundles
 * without being allowlisted.
 *
 * What "inline" means here: a module an `external` predicate exempts is not
 * traversed for that bundle — it arrives at runtime through the shared
 * `Toolasha.*` global, which is the whole point. A module the predicate does
 * not exempt is compiled into the bundle, so reaching it from two bundles is
 * two copies.
 *
 * Deliberately out of scope:
 * - `?worker` imports: a Web Worker is its own realm with no `window.Toolasha`,
 *   so its graph is bundled inline per worker by design and cannot share.
 * - `?raw` imports: CSS text, no graph behind it.
 * - bare specifiers (node_modules): vendored per bundle on purpose; only
 *   `src/utils/**` sharing is this script's business.
 * - `rollup.config.enhancement.js`: the standalone enhancement build is a
 *   separate script, not one of the cooperating production bundles.
 *
 * Run standalone: `node scripts/check-bundle-sharing.mjs`
 * Wired into: `npm run build` (runs before rollup).
 */

import { readFileSync, existsSync } from 'fs';
import { dirname, join, normalize, relative, basename, sep } from 'path';
import { fileURLToPath } from 'url';
import { init as initLexer, parse as parseModule } from 'es-module-lexer';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, '..');

/**
 * Modules that are allowed to be bundled inline into more than one bundle.
 *
 * Every entry needs a justification. The bar: the module must be stateless by
 * design (constants or pure functions, no module-level mutable state, no DOM
 * or storage side effects at import time), so a second copy is only weight —
 * never a second, divergent truth. Anything stateful belongs in the externals
 * map instead.
 *
 * Keys are project-relative paths with forward slashes.
 */
/**
 * Stateful feature modules that must never be carried inline by two bundles.
 *
 * The sweep below polices only POLICED_PREFIXES — feature modules can and do get
 * duplicated freely, and most of that is benign (dead fallback copies behind
 * bundle-bridge accessors, or pure math). These are the ones a second copy has
 * actually broken: each holds module-level state that a user-facing surface in
 * another bundle read or wrote through the wrong copy (the Treasure tile drew
 * blank from a never-initialized duplicate; the settings scroll popup saved
 * emptiness over the real record; the tax toggle flipped a flag nothing read).
 * Each is in an externals map now; this list keeps a future import from
 * quietly re-inlining one.
 *
 * Keys are project-relative paths with forward slashes.
 */
const SINGLE_COPY_FEATURES = new Set([
    'src/features/inventory/treasure-tracker.js',
    'src/features/combat-stats/sales-tax-view.js',
    'src/features/combat/combat-record-control.js',
    'src/features/combat/scroll-simulator-ui.js',
    'src/features/market/network-alert.js',
    // The guild bundle collects the session profiles, while the trial simulator reads them.
    // A private store in each bundle would discard the collected guild roster.
    'src/features/guild/guild-trial-simulation-inputs.js',
    // The saved meter history keeps its index and body caches, load queues and list ui state at module
    // scope, with no class for the singleton sweep to see. The combat bundle owns it; the guild bundle's
    // trial scoreboard and trial history read it through Toolasha.Combat.meterHistory.
    'src/features/combat/meter-history.js',
    // The inventory badge pipeline: registered providers, the processed-item set
    // and the price caches the dots, category totals and custom tabs all read.
    // The sim bundle used to reach it through combat-sim-ui's bundled watchlist
    // fallback and carry a second copy — dead only because every live inventory
    // surface happens to sit in the market bundle. That fallback is gone; this
    // keeps a future import from quietly bringing the copy back.
    'src/features/inventory/inventory-badge-manager.js',
    // Reached the same way, and stateful for the same reason: the watchlist's
    // entries, zones and chests live at module scope, and only the market
    // bundle's copy backs the panel. Cross-bundle callers use the bridge.
    'src/features/inventory/watchlist.js',
    'src/features/inventory/equipment-savings-row.js',
    // Mirrors the inventory and folds gathering/key/drink movements into it as they
    // happen; initialized once by networth/index.js. A second, never-initialized copy
    // in the actions or ui bundle sits with isActive false and answers null forever,
    // indistinguishable from "nothing recorded" — which is exactly how the action
    // bar's "so far this run" row read "started before recording" on a run the owner
    // copy was actively recording.
    'src/features/networth/item-flow-recorder.js',
]);

const ALLOWLIST = new Map([
    [
        'src/features/alchemy/alchemy-history-filters.js',
        // Alchemy History (actions) and Enhancing History (ui)
        'stateless: DOM builders and pure functions; all state is passed in by the caller',
    ],
    [
        'src/features/alchemy/history-totals-table.js',
        // Alchemy History (actions) and Enhancing History (ui)
        'stateless: DOM builders and pure functions; all state is passed in by the caller',
    ],
    [
        'src/features/alchemy/history-window.js',
        // Alchemy History (actions) and Enhancing History (ui)
        'stateless: DOM builders and pure functions; all state is passed in by the caller',
    ],
    [
        'src/utils/alchemy-buys.js',
        // What the volume cap buys for an alchemy row: Best Items (actions) and the tooltip and Lookup (market)
        'stateless: constants and functions that read the game data and held stock through shared modules',
    ],
    [
        'src/utils/action-press.js',
        'Stateless: one function that adds a listener to the button handed to it. A copy per bundle is harmless.',
    ],
    [
        'src/utils/follow-anchor.js',
        // Moves a popup with its button; each caller holds its own stop function
        'stateless: every call keeps its own state in a closure, no module state',
    ],
    [
        'src/utils/trialmaxxing-dom.js',
        // The guild pages (guild) and the token shop shortcut (ui) look for another script's elements
        'stateless: names and DOM reads, no module state',
    ],
    [
        'src/utils/upgrade-slot.js',
        // The action panels (actions) and View Action (ui) read the stack an upgrade slot shows
        'stateless: DOM reads and a dataManager lookup, no module state',
    ],
    [
        'src/utils/scroll-buff.js',
        // The scroll planner (market) and the party scroll badges (combat) read the same time left
        'stateless: two reads of dataManager, no module state',
    ],
    [
        'src/utils/held-stock.js',
        // The volume cap (utils) and the alchemy tables (actions) read the one rule
        'stateless: a constant and a pure function',
    ],
    [
        'src/utils/touch-target.js',
        // applyTouchTarget only writes styles on the elements passed in; it reads mobile.js, which is shared
        'stateless: styles the elements it is handed',
    ],
    [
        'src/utils/reflect-state.js',
        // The damage and rotation trackers and the replay check (combat) and combat text (ui) tell a reflect by it
        'Constants, pure functions and a factory; each reader makes its own state, so no module state to share.',
    ],
    [
        'src/utils/session-marks.js',
        // The enhancement session store reads and writes the marks; a backup restore and the legacy claim stamp them
        'Pure functions over the marks map handed in; no module state to share.',
    ],
    [
        'src/core/device-local-settings.js',
        // Settings import (core) and the sync payload (ui) both skip these ids
        'A constant list of setting ids; no module state to share.',
    ],
    [
        'src/utils/self-use-alchemy.js',
        // The item tooltips and the Lookup tab (market) and the Best Items self-use box (actions) value a run with it
        'Pure arithmetic over a calculator result and the price readers handed to it; no module state to share.',
    ],
    [
        'src/utils/alchemy-buyers.js',
        // The dots, tooltip lines, Lookup and tab sort (market) and Best Items, the walk and the panel (actions)
        'Pure reads of the market and arithmetic; the prices a pass reads live on the object it is handed, not here.',
    ],
    [
        'src/utils/queue-slots.js',
        // The Iron Bell queue walk (ui) and the transmute queue walk (actions) read the queue header through it
        'One pure DOM read; no module state to share.',
    ],
    [
        'src/utils/transmute-queue-items.js',
        // The custom tab header (market) and the transmute queue walk (actions) sort a tab's items with it
        'Pure functions over the data manager, the belt alias table and a calculator handed in; no module state.',
    ],
    [
        'src/utils/open-loot-items.js',
        // The custom tab header (market) and the Open loot walk (actions) sort a tab's items with it
        'Pure reads of the data manager; no module state to share.',
    ],
    [
        'src/utils/read-book-items.js',
        // The custom tab header (market) and the Read books walk (actions) sort a tab's items with it
        'Pure reads of the data manager; no module state to share.',
    ],
    [
        'src/utils/book-transmute.js',
        // The Item Dictionary calculator, the tooltip pointer and the Best Items Lookup tab
        'Pure arithmetic over the game item map. Its only state is two target indexes memoized on the itemDetailMap object they were built from; every copy rebuilds the same indexes from the same map, so copies cannot disagree.',
    ],
    [
        'src/utils/rank-badge-data.js',
        // The leaderboard rank badges and the chat history extender and persistence (both guild) skip the badge text
        'Frozen constants and pure parsing functions; no module state to share.',
    ],
    [
        'src/utils/patch-gate.js',
        // The payload's patch marker
        'A pure predicate over its argument; no module state to share.',
    ],
    [
        'src/utils/patch-markers.js',
        // Imported by the sim worker's talisman maths as well as the main thread
        'A pure predicate over its argument; no module state to share.',
    ],
    [
        'src/utils/talisman-belt-aliases.js',
        // Every reader of a stored belt hrid (talisman maths, sim engine, editor, advisor, loadout check)
        'Two pure lookup functions over a frozen alias table; no module state to share.',
    ],
    [
        'src/utils/owed-edits.js',
        // Every feature that saves a record another tab may write (tasks, actions, alchemy, market, combat, sim)
        'Factories and pure functions only; each feature makes its own ledger, so no module state to share.',
    ],
    [
        'src/utils/combat-run-clock.js',
        // The combat stats rows (combat) and the combat and loot panels (ui) time a live run through it
        'One pure function over a snapshot and the shared action queue; no module state to share.',
    ],
    [
        'src/utils/chest-value-minimum.js',
        // The loot log (ui) and the dungeon ROI board (combat) mark a chest valued on real prices alone
        'Pure functions over an expected-value result and two string constants; no module state to share.',
    ],
    [
        'src/utils/skilling-success.js',
        // The labyrinth rooms (combat), the guild trial model (guild, run in workers too) and the skilling sim read it
        'Pure functions over the hostname and a stat table; no module state to share.',
    ],
    [
        'src/utils/deletion-tombstones.js',
        // The sync merges of the goal list (actions), watchlist (market and utils) and overlay layouts (ui) all read it
        'Pure functions over a tombstone map and a constant; no module state to share.',
    ],
    [
        'src/utils/restored-curated-records.js',
        // The settings import (core) and the full-backup restore (sync, in ui) both stamp restored curated lists
        'Pure functions over a key name and a stored value; no module state to share.',
    ],
    [
        'src/utils/mutation-filter.js',
        // The DOM observer's `touchesSelector` (core), the market and actions watchers and the alchemy and optimizer
        // tab watchers all run a mutation batch through it
        'A pure predicate over a mutation batch and a selector; no module state to share.',
    ],
    [
        'src/utils/restored-tab-config.js',
        // The settings import (core) and the full-backup restore (sync, in ui) both stamp a restored tab config
        'Pure functions over a config value and a key name; no module state to share.',
    ],
    [
        'src/utils/action-experience.js',
        // The experience parser (utils), the enhancing config and panel (actions, ui), the tea optimizer and the
        // enhancement XP formulas (market) all fold Wisdom and skill experience through it
        'Pure functions over two percentages and the page hostname; no module state to share.',
    ],
    [
        'src/utils/talisman-bonuses.js',
        'Pure talisman arithmetic and constants; the bonus set rides on the equipment Map under a Symbol.for key, which every bundle resolves to the same symbol, so no module state exists to diverge.',
    ],
    [
        'src/utils/talisman-reroll-solver.js',
        // The reroll advisor (ui) and the Combat Sim's talisman line ranking (combat) both solve with it
        'Pure solver: functions over a problem object and frozen measured odds; no module state to share.',
    ],
    [
        'src/utils/talisman-appearance.js',
        // Read by the Optimizer's Talismans section (actions), the Combat Sim ranking (combat/sim) and the loadout check
        'Pure functions over a talisman record; the sprite sheet cache it reads lives in overlay-format, which is shared.',
    ],
    [
        'src/utils/talisman-line-sets.js',
        // The Combat Sim's Talisman lines (combat) and the Skilling Optimizer's Talismans section (actions)
        'Pure set building and skilling ranking over what each call is handed; no module state to share.',
    ],
    [
        'src/utils/talisman-ranking-record.js',
        // The Combat Sim ranking (combat) and the Skilling Optimizer's Talismans section (actions) write it; the reroll advisor (ui) reads it
        'Stateless record building and one storage key per character and type, written through the shared storage module; no module state to share.',
    ],
    [
        'src/utils/talisman-orb-costs.js',
        'An orb-cost solver class whose cache lives on each instance the caller makes; no module state to share.',
    ],
    [
        'src/utils/talisman-worth.js',
        // The build score (combat) and the Combat Sim's party template tuner (simui), both through score-calculator
        'Pure maths; its two caches are keyed by every input, so copies cannot disagree.',
    ],
    [
        'src/utils/talisman-orb-weights.js',
        'Stateless orb weighing over prices read on each call; no module state to share.',
    ],
    [
        'src/utils/talisman-orb-recipe-cost.js',
        'Its only state is an index of actions by output, memoized on the actionDetailMap object it was built from; every copy rebuilds the same index from the same map, so copies cannot disagree.',
    ],
    [
        'src/utils/html-escape.js',
        // A tiny pure string transformation, with no imports, shared state, or DOM dependencies.
        'stateless HTML escaping; no runtime identity or state to share',
    ],
    [
        'src/utils/gear-mismatch.js',
        'A constant rule table and reads of the data manager and worn gear; no module state, so copies cannot disagree.',
    ],
    [
        'src/utils/item-requirements.js',
        'Stateless local-character requirement reads and markup; no module state or import-time side effects.',
    ],
    [
        'src/utils/enhancement-steps.js',
        // A constant table and two pure functions, no imports and no module state: the game's enhancement
        // step count and the task speed a worn item gives. Core's data manager and the utils bundle both read it.
        'stateless table and arithmetic; no module state to share',
    ],
    [
        'src/utils/enhancement-scale-bug.js',
        // Constants and pure predicates over a stored record; no imports, no module state. The badge
        // (actions/ui) and the calibration panel (ui) each filter their own read of the ledger.
        'stateless version/time-window predicates for records written by 3.76.0; no module state to share',
    ],
    [
        'src/utils/price-change.js',
        // One pure predicate, no imports and no module state: whether a market notification moved a
        // price. The price listeners in several bundles (inventory, net worth, EV, house, shop) ask it.
        'stateless reading of a market change descriptor; no module state to share',
    ],
    [
        'src/utils/responsive-dock.js',
        // No module-level mutable state or import-time DOM effects. Each call owns its
        // element, observer, listener, and cleanup closure; copies share no registry.
        'Per-element responsive docking factory; all lifecycle state is owned by the caller.',
    ],
    [
        'src/utils/damage-taken.js',
        // Pure functions over a state object the caller owns (newTakenState); no module-level state
        // and no import of mutable modules. The combat bundle's Damage Taken tracker and the ui
        // bundle's Death Recap each keep their own state, so a second copy is only weight.
        'Pure incoming-damage attribution; every caller passes its own state object.',
    ],
    [
        'src/utils/gathering-source.js',
        // Pure functions over the action detail map passed in, no module state: which gathering action an item
        // belongs to. Market sort (market), the collection filters (ui) and item navigation (utils) each call it;
        // the caches live with their callers.
        'stateless gathering-source choice; no module state to share',
    ],
    [
        'src/utils/alchemy-level.js',
        // One pure function, no imports and no module state: the alchemy item-level requirement. The
        // action bar (ui bundle) and the queue summaries (actions bundle) both read it.
        'stateless alchemy item-level lookup; no module state to share',
    ],
    [
        'src/utils/market-modal.js',
        // Pure DOM readers of the game's marketplace order modal and one selector constant, no imports and no
        // module state. The Consumables panel's Buy walk (ui bundle) and the shrine walk's buy press (guild
        // bundle) both check a buy form before pressing its confirm.
        'stateless buy-form DOM readers; no module state to share',
    ],
    [
        'src/utils/server-notices.js',
        // Frozen key lists and a subscribe helper; each subscription keeps its listener in its own closure
        // and registers on the shared core websocket hook, so a second copy has no state of its own. Bulk
        // Sell (market bundle) and the Consumables panel's Buy walk (ui bundle) both watch for refusals.
        'stateless notice normalizing and per-call subscriptions on the core socket hook; no module state',
    ],
    [
        'src/utils/token-worth.js',
        // Two constants and two pure arithmetic functions, no imports and no module state. The token
        // tooltip (market bundle) totals a held stack with it and the combat sim (sim bundle) prices scrolls.
        'stateless token arithmetic; no module state to share',
    ],
    [
        'src/utils/achievement-combat-buffs.js',
        // Constants and pure functions, no module state. The combat sim (sim bundle) derives achievement
        // combat buffs with it and the achievement tier finisher (market bundle) labels tier rewards.
        'stateless achievement tier buff catalog; no module state to share',
    ],
    [
        'src/utils/enhancement-breakpoints.js',
        // Frozen breakpoint lists, a constant set of jewelry slots and one pure picker, no imports and no
        // module state. Craft & Enhance (actions bundle) and the upgrade advisor (sim bundle) read them.
        'stateless enhancement breakpoint lists; no module state to share',
    ],
    [
        'src/utils/xp-series-sync.js',
        // One pure fold over two XP series maps, no imports and no module state.
        // The combat bundle (guild XP tracker) and the ui bundle (skill XP
        // tracker) each register their sync pull fold with it.
        'stateless XP series pull fold; no module state to share',
    ],
    [
        'src/utils/leaderboard-revision.js',
        // A key builder and a factory: every gate keeps its own revisions in the closure of the
        // createRevisionGate() call, and the module holds no state of its own. The leaderboard recorder
        // (combat bundle) and the guild XP tracker (ui bundle) each make their own gate.
        'stateless factory; each gate keeps its state per call, none at module level',
    ],
    [
        'src/utils/wrap-long-value.js',
        // One constant and one pure style helper, no imports and no module state.
        // Panels in several bundles (ironcow, ui, combat) draw label and value rows with it.
        'stateless style helper; no module state to share',
    ],
    [
        'src/utils/points-from-count.js',
        // The game's count-to-points ladder: two pure functions, no imports and
        // no module state. The utils bundle (the Bestiary, through bestiary.js)
        // and the market bundle (the Collection Points optimizer) both score with it.
        'stateless points ladder; no module state to share',
    ],
    [
        'src/utils/dungeon-run-result.js',
        // Run-result constants and pure predicates/summaries over stored runs,
        // no imports and no module state. The combat bundle (dungeon tracker)
        // and the ui bundle (tracker panel and history) each classify runs with it.
        'stateless run-result predicates and summary; no module state to share',
    ],
    [
        'src/utils/tile-badge-text.js',
        // Two CSS custom-property names, two zoom caps and one pure CSS-string
        // builder; no module state. The market bundle (stack-value badge in
        // inventory sort) and the ui bundle (ask/bid price badges) both style
        // tile badges with it.
        'stateless tile-badge CSS constants and builder; no module state to share',
    ],
    [
        'src/utils/battle-bridge-keys.js',
        // GM key names and one key-building function, no module state. The core
        // bundle (battle bridge writer) and the combat bundle (simulator export
        // reader) must agree on the names, and they do by sharing this source.
        'stateless GM key constants and builder; no module state to share',
    ],
    [
        'src/core/character-abilities.js',
        // Pure reducers over ability lists plus the new_battle own-player
        // lookup; no module state. The core bundle (data manager) and the
        // combat bundle (mana tracker) each find the local player with it.
        'stateless ability reducers and battle-player lookup; no module state to share',
    ],
    [
        'src/utils/item-hash.js',
        // One pure string parser over an action's item hash, no module state.
        // The ui bundle (action time display) and the market bundle (production
        // income recorder) each read the upgrade stack's level with it.
        'stateless item-hash parser; no module state to share',
    ],
    [
        'src/utils/gathering-processing.js',
        // Processing estimates are pure arithmetic over one drop-table row and
        // its bonuses. Actions and market bundle copies share the same source
        // and cannot diverge through module state.
        'stateless whole-stack processing estimator; no module state to share',
    ],
    [
        'src/utils/ironcow-valuation.js',
        // Constants and pure functions that read the setting and the current
        // character from config and dataManager (both shared globals) at call
        // time; nothing is cached here. Imported by market-data and by the raw
        // price readers in actions, combat, market, sim, ui and utils, and every
        // copy answers the same valuation for the same character.
        'stateless Iron Cow valuation; setting and game mode are read at call time from shared core',
    ],
    [
        'src/utils/combat-actions.js',
        // Pure functions over the actions array they are handed, no module
        // state. Imported wherever a feature asks "which action is running" —
        // combat, sim, actions, alchemy, tasks, character-activity and the
        // queue monitor; every copy picks the same running action.
        'stateless running-action selectors; no module state to share',
    ],
    [
        'src/utils/skilling-consumables.js',
        // Pure functions over game state read at call time from shared core
        // (drink slots, inventory, the character's concentration) and shared
        // utils; nothing is cached here. Imported by the Consumables panel (ui)
        // and the overlay's Consumables tile (combat), and every copy answers
        // the same forecast for the same character.
        'stateless skilling tea forecast; game state is read at call time from shared core',
    ],
    [
        'src/utils/sell-tax-marker.js',
        // Three pure string helpers and a setting name, with no state. Imported by the
        // actions bundle's tiles and the combat bundle's Total Profit tile.
        'stateless sell-tax marker strings',
    ],
    [
        'src/utils/action-type-order.js',
        // Sorts action type hrids by the game's own sortIndex, read at call time
        // from the shared data manager; nothing is cached here. Imported by the
        // actions, combat and ui pickers, and every copy sorts alike.
        'stateless action type sorter; sort index is read at call time from shared core',
    ],
    [
        'src/utils/calendar-days.js',
        // Pure date arithmetic (calendar-day windows that step across DST);
        // no module state. Imported by the task statistics (ui) and the task
        // completion tracker (market); every copy computes the same window.
        'stateless calendar-day window helper; no module state to share',
    ],
    [
        'src/utils/artisan-bonus.js',
        // One function that reads the current drinks and equipment from
        // dataManager (shared core) at call time; nothing is cached here.
        // Imported by the networth calculator (market) and the networth worker
        // manager (utils), and every copy answers the same bonus.
        'stateless Artisan bonus lookup; drinks and equipment are read at call time from shared core',
    ],
    [
        'src/utils/init-ownership.js',
        // Two pure functions and a teardown counter kept on the owner object
        // under a `Symbol.for` key, not in this module — so every inlined copy
        // reads and writes the same counter on the same feature instance, and
        // a second copy is only weight. Imported wherever an initialize()
        // awaits before registering: combat, alchemy, enhancement, inventory.
        'stateless ownership tickets; the generation lives on the owner, not here',
    ],
    [
        'src/utils/stable-stringify.js',
        // One exported pure function over its argument, no module state: the
        // combat recorder signs a build with it and the settings inspector
        // compares two saved values with it, and two copies produce byte-for-
        // byte the same text.
        'stateless single-function JSON serializer; no module state to share',
    ],
    [
        'src/utils/labyrinth-session.js',
        // Pure functions over a state object the caller owns (the damage trackers each hold their own) and
        // the run-stamp normalizer; nothing is kept in the module, so a second copy computes the same name.
        'stateless labyrinth run-session folds and run-stamp normalizer; no module state to share',
    ],
    [
        'src/utils/yield-to-browser.js',
        // One exported function, closes over nothing: a duplicated copy
        // behaves identically to a shared one.
        'stateless single-function macrotask yield; no module state to share',
    ],
    [
        'src/utils/surface-marker.js',
        // One attribute name, one constant list and one function that sets the
        // attribute on its argument: no module state, and two copies stamp the
        // same attribute that text-appearance.js selects on.
        'stateless attribute stamp; no module state to share',
    ],
    [
        'src/utils/acquisition-route.js',
        'pure explicit-context acquisition accounting and selection; no module state to share',
    ],
    [
        'src/utils/mirror-route.js',
        // Two constants and one pure function over its arguments (the Philosopher's Mirror
        // ladder arithmetic): no module state, so the enhancement panel's copy and the
        // upgrade advisor's copy compute the same thing.
        'stateless mirror-ladder arithmetic; no module state to share',
    ],
    [
        'src/utils/async-pool.js',
        // One exported function over its own arguments, no module state; the
        // politeness bound it enforces is per call site, so two copies bound
        // their own sweeps identically to one.
        'stateless single-function concurrency pool; no module state to share',
    ],
    [
        'src/utils/game-server.js',
        // Pure hostname checks (isTestServer and friends), no module state.
        // Imported by core/settings-schema.js to hide a test-server-only
        // setting off the test server; core loads before utils so it cannot
        // reach Toolasha.Utils.gameServer — the copy in core is harmless.
        'stateless hostname predicates; core loads before utils and must carry its own copy',
    ],
    [
        'src/utils/market-listings.js',
        // One exported pure function (mergeMarketListings), no module state.
        // Imported by core/data-manager.js, and the core bundle loads before
        // the utils bundle so it cannot reference Toolasha.Utils.* — the copy
        // in core is unavoidable and harmless.
        'stateless pure function; core loads before utils and must carry its own copy',
    ],
    [
        'src/utils/scroll-buff-values.js',
        // Exported constants only. Same core-loads-first situation as
        // market-listings: data-manager needs it before the utils bundle exists.
        'constants only; core loads before utils and must carry its own copy',
    ],
    [
        'src/utils/bundle-bridge.js',
        // Null-safe accessors over window.Toolasha with no state of their own —
        // every call reads the live namespace, so each copy gives identical
        // answers. core/settings-schema.js uses it and core loads before the
        // utils bundle, so the copy in core is unavoidable.
        'stateless accessors over the live namespace; core loads before utils and must carry its own copy',
    ],
    [
        'src/utils/panel-minimize.js',
        // attachMinimize is a pure factory: all its state is per-call closure
        // state on the panel it is given, and the only persistence goes through
        // panel-geometry (itself a shared external, so one source of truth). No
        // module-level mutable state, no import-time side effects. Imported by
        // panels across every bundle, so a copy in each is only weight.
        'stateless factory; persistence delegated to the shared panel-geometry global',
    ],
    [
        'src/utils/class-inference.js',
        // Constants (the bucket table) and pure functions over arguments the
        // caller owns: newCastLog hands back a plain object, noteCast mutates
        // the one it is given, and inferClass reads game data passed in. No
        // module-level mutable state and no import-time side effects — the
        // accumulated evidence lives on guildTrialAbilities, which is a single
        // instance in the combat bundle. The trial panels are in the ui bundle
        // and the trial stream is in combat, so both reach it.
        'constants and pure functions; the accumulated state lives on the caller, not here',
    ],
    [
        'src/utils/item-picker-pins.js',
        // togglePin/orderTiles/sameOrder/mergePins each take their bucket map
        // or tile list as an argument and return a new value; nothing is kept
        // between calls. Used by alchemy item pins (actions bundle) and
        // enhancement item pins (ui bundle).
        'pure functions operating only on their arguments; no module state',
    ],
    [
        'src/utils/item-selector-dom.js',
        // tileItemHrid/menuTiles read the DOM node handed to them and nothing
        // else; MENU_SELECTOR/TILE_SELECTOR are constants. Used by the
        // alchemy and enhancement item selector finders (actions and ui
        // bundles respectively).
        'pure functions and constants; no module state',
    ],
    [
        'src/utils/combat-players.js',
        // One exported function over the players array it is handed, no
        // module state: every copy answers the same question the same way.
        // Reached from the combat bundle (dungeon ROI board, drop luck) and
        // the market bundle (net worth's gold-source attribution).
        'stateless player-attribution selector; no module state to share',
    ],
    [
        'src/utils/loadout-equipment.js',
        // Three pure functions lifted out of features/combat/loadout-snapshot.js
        // (which re-exports two of them for its own existing callers): a
        // string parser, a Map built fresh from whatever inventory it is
        // handed (or the live one, read through the already-external
        // dataManager singleton) each call, and a resolver over its
        // arguments. None keep state of their own, so every inlined copy
        // answers the same question the same way. Reached from the combat
        // bundle (loadout-snapshot.js's own equipment resolution) and the
        // market bundle (tooltip-prices.js's loadout marks, which needs the
        // same "what would this loadout actually equip" answer without
        // importing that module's stateful snapshot store and WebSocket
        // subscription).
        'stateless loadout-equipment resolvers; no module state to share',
    ],
    [
        'src/utils/trial-signup.js',
        // Reads one member row and a week stamp: the sign-up alert and gear guard (guild), the tooltip (market)
        'stateless: one pure function, no module state',
    ],
    [
        'src/utils/dps-graph-svg.js',
        // Two constants and three functions that turn the series they are handed into SVG/HTML text; no
        // module state, no import-time side effects. The combat bundle's DPS graphs and the guild bundle's
        // trial DPS graph each draw with it.
        'pure SVG builders over their arguments; no module state',
    ],
    [
        'src/utils/live-session-persist.js',
        // Constants, pure helpers and a factory (createLiveSessionPersister) whose timers and pending
        // snapshot live in the closure it returns to each caller; the saved sessions live in storage. The
        // combat bundle's meters and the guild bundle's trial damage stream each build their own persister.
        'constants, pure helpers and a per-caller factory; state is per persister and in storage',
    ],
]);

/**
 * Owned singletons that are knowingly carried inline by a bundle other than their owner.
 *
 * The rule (see findForeignSingletonCopies): a module that rollup.config.js assigns to a library
 * (it is in that library's externals map, so `Toolasha.<Library>.x` is its one live instance) and
 * that constructs a stateful singleton must not be bundled inline into any other library. A second
 * copy is never initialized — the owner's initialize() runs on its own instance only — and answers
 * null/empty forever. PR #671 shipped exactly this: the utils bundle imported the market bundle's
 * expected-value calculator and its function returned null for every player on the release.
 *
 * The dev build is one bundle, so tests never see it; this is the static half of the guard (the
 * other half is scripts/check-bundle-smoke.mjs, which inspects the built libraries).
 *
 * Keys are `module path` → Map of `bundle name` → why that bundle's copy is tolerated. Granularity
 * is per bundle, so a NEW bundle inlining the module fails. The map is empty: every owned singleton
 * is now routed (see `singletonOwnership` in rollup.config.js) — an external when the owner loads
 * before the importing bundle, a lazy stand-in when it loads after — so no bundle but the owner
 * compiles a copy. A tolerated entry would be one of:
 * - "bridge + fallback": the importer reads the owner's live instance through bundle-bridge.js and
 *   imports the module only as the fallback for the single-bundle dev build, so the copy is never
 *   the one consulted in production (prefer routing it through the stand-in instead);
 * - "KNOWN DEBT": the importer uses its inline copy directly. Not safe by design.
 */
export const FOREIGN_COPY_ALLOWLIST = new Map([]);

/**
 * Class singletons that no library owns and that several bundles still carry, each with why that is safe.
 *
 * The bar is the one the SINGLE_COPY_FEATURES list states in reverse: a copy per bundle must not be a
 * second truth. That holds only when the module keeps no per-copy state that matters — its state lives
 * outside the instance (on `globalThis`, in storage, in the shared config) or the class has none.
 * Anything with real instance state (listeners, caches, a loaded record) belongs in
 * `singletonOwnership` in rollup.config.js instead, so one library owns it.
 *
 * Keys are project-relative paths with forward slashes.
 */
export const UNOWNED_SINGLETON_ALLOWLIST = new Map([
    [
        'src/features/notifications/notification-service.js',
        // The cooldown map, the digest buffer, the "already watching settings" flag and the notice log all live
        // on `globalThis` under shared keys (sharedState() in the module; notice-log.js the same), precisely
        // because every bundle that notifies carries a copy. The instance holds only the cooldown override and
        // the focus-listener undo for a title flash it started itself.
        'state lives on globalThis (sharedState); the instance keeps only a test override and its own flash undo',
    ],
    [
        'src/features/chat/chat-profile-link.js',
        // The delegated click listener acts on shared DOM, so activation is guarded by a flag on `globalThis`
        // (see _ensureActive) and a second copy's listener is never attached. The observer each copy registers
        // decorates names idempotently.
        'activation guarded by a globalThis flag; decorating a name twice is idempotent',
    ],
    [
        'src/features/settings/iron-cow-mode.js',
        // A class with no constructor and no instance fields: it reads and writes the shared config, the
        // storage snapshot and the current character through core singletons at call time, so every copy does
        // the same thing to the same state.
        'no instance state; everything is read and written through shared core at call time',
    ],
]);

/**
 * The class a source file instantiates at module scope as its singleton, or null when it does not
 * construct one. Covers `export default new Foo()` and `const x = new Foo();` for a class declared in
 * the same file — the shape every stateful manager here uses. Object-literal modules with module-level
 * `let` state are not detected (see the header of FOREIGN_COPY_ALLOWLIST for why the net is this wide).
 * @param {string} source - Module source
 * @returns {string|null} The class name
 */
export function singletonClassName(source) {
    const classes = [...source.matchAll(/^(?:export\s+)?class\s+(\w+)/gm)].map((m) => m[1]);
    for (const name of classes) {
        const instance = new RegExp(
            `^(?:export\\s+default\\s+new\\s+${name}\\b|(?:export\\s+)?(?:const|let)\\s+\\w+\\s*=\\s*new\\s+${name}\\b)`,
            'm'
        );
        if (instance.test(source)) return name;
    }
    const direct = source.match(/^export\s+default\s+new\s+([A-Z]\w*)/m);
    return direct ? direct[1] : null;
}

/**
 * Which library owns each module that rollup replaces with a `Toolasha.<Library>.*` global.
 * @param {Array<Object>} configs - The production rollup config array
 * @param {Map<string, {global: string}>} [ownership] - rollup.config.js's `singletonOwnership`: owned
 *   singletons that every importer may reach through a stand-in, so no bundle's `globals` names them
 * @param {Map<string, string>} [overrides] - rollup.config.js's `libraryOwnerOverrides`: modules whose global names
 *   one library's namespace but which another library owns (the simui library fills `Toolasha.Sim`)
 * @returns {Map<string, Set<string>>} Normalized absolute module path → owning bundle names
 */
export function moduleOwners(configs, ownership = new Map(), overrides = new Map()) {
    const bundles = new Set(configs.map((config) => basename(config.input, '.js')));
    const owners = new Map();
    for (const config of configs) {
        for (const [modulePath, global] of Object.entries(config.output?.globals || {})) {
            const library =
                overrides.get(normalize(modulePath)) || global.match(/^Toolasha\.([A-Za-z]+)/)?.[1]?.toLowerCase();
            if (!library || !bundles.has(library)) continue;
            const key = normalize(modulePath);
            if (!owners.has(key)) owners.set(key, new Set());
            owners.get(key).add(library);
        }
    }
    for (const [modulePath, { global }] of ownership) {
        const library = global.match(/^Toolasha\.([A-Za-z]+)/)?.[1]?.toLowerCase();
        if (!library || !bundles.has(library)) continue;
        const key = normalize(modulePath);
        if (!owners.has(key)) owners.set(key, new Set());
        owners.get(key).add(library);
    }
    return owners;
}

/**
 * Every module a library owns that constructs a stateful singleton, with the class it constructs.
 * @param {Array<Object>} configs - The production rollup config array
 * @param {Map<string, {global: string}>} [ownership] - rollup.config.js's `singletonOwnership`
 * @param {Map<string, string>} [overrides] - rollup.config.js's `libraryOwnerOverrides`
 * @returns {Array<{modulePath: string, className: string, owners: Set<string>}>} Owned singletons
 */
export function ownedSingletons(configs, ownership = new Map(), overrides = new Map()) {
    const found = [];
    for (const [absolutePath, owners] of moduleOwners(configs, ownership, overrides)) {
        if (!absolutePath.endsWith('.js') || !existsSync(absolutePath)) continue;
        const className = singletonClassName(readFileSync(absolutePath, 'utf-8'));
        if (!className) continue;
        found.push({ modulePath: relative(projectRoot, absolutePath).split('\\').join('/'), className, owners });
    }
    return found;
}

/**
 * Owned stateful singletons that some other bundle carries inline.
 * @param {Map<string, Set<string>>} inlineByModule - Absolute module path → bundles carrying it inline
 * @param {Map<string, Set<string>>} owners - From moduleOwners
 * @param {(absolutePath: string) => string|null} classNameOf - singletonClassName of that module's source
 * @param {Map<string, Map<string, string>>} [allowlist] - Tolerated copies
 * @returns {Array<{modulePath: string, className: string, owners: string[], bundles: string[]}>} Violations
 */
export function findForeignSingletonCopies(inlineByModule, owners, classNameOf, allowlist = FOREIGN_COPY_ALLOWLIST) {
    const found = [];
    for (const [absolutePath, bundles] of inlineByModule) {
        const owning = owners.get(absolutePath);
        if (!owning) continue;
        const relPath = relative(projectRoot, absolutePath).split('\\').join('/');
        const foreign = [...bundles].filter((bundle) => !owning.has(bundle) && !allowlist.get(relPath)?.has(bundle));
        if (foreign.length === 0) continue;
        const className = classNameOf(absolutePath);
        if (!className) continue;
        found.push({ modulePath: relPath, className, owners: [...owning].sort(), bundles: foreign.sort() });
    }
    return found.sort((a, b) => a.modulePath.localeCompare(b.modulePath));
}

/**
 * Stateful class singletons that no library owns yet several bundles carry: every copy is a separately
 * constructed, separately initialized instance, so a listener, cache or loaded record lives once per copy.
 * @param {Map<string, Set<string>>} inlineByModule - Absolute module path → bundles carrying it inline
 * @param {Map<string, Set<string>>} owners - From moduleOwners
 * @param {(absolutePath: string) => string|null} classNameOf - singletonClassName of that module's source
 * @param {Map<string, string>} [allowlist] - Module path → why per-bundle copies are safe
 * @returns {Array<{modulePath: string, className: string, bundles: string[]}>} Violations
 */
export function findUnownedSingletonCopies(
    inlineByModule,
    owners,
    classNameOf,
    allowlist = UNOWNED_SINGLETON_ALLOWLIST
) {
    const found = [];
    for (const [absolutePath, bundles] of inlineByModule) {
        if (bundles.size < 2 || owners.has(absolutePath)) continue;
        const relPath = relative(projectRoot, absolutePath).split('\\').join('/');
        if (allowlist.has(relPath)) continue;
        const className = classNameOf(absolutePath);
        if (!className) continue;
        found.push({ modulePath: relPath, className, bundles: [...bundles].sort() });
    }
    return found.sort((a, b) => a.modulePath.localeCompare(b.modulePath));
}

/**
 * Directory prefixes the sweep polices.
 *
 * `src/utils` is the historical scope. `src/core` joined it because the same
 * failure lives there and is worse: every module under it is a constructed
 * singleton exported as a default instance, so a second copy is a second
 * observer registration and a second state machine — not merely extra weight.
 * The core bundle loads first and every later bundle is meant to reach these
 * through `Toolasha.Core.*` (coreExternalGlobals in rollup.config.js), so the
 * fix for a violation here is always the externals map, never the allowlist.
 *
 * Paths use forward slashes.
 */
const POLICED_PREFIXES = ['src/utils/', 'src/core/'];

/** Import suffixes handled by custom rollup plugins; their targets are not part of the shared JS graph */
const PLUGIN_SUFFIXES = ['?raw', '?worker'];

/**
 * Extract static import/re-export specifiers from a module's source.
 * @param {string} filePath - Absolute path of the module
 * @returns {string[]} Raw specifiers as written
 */
export function importSpecifiers(filePath) {
    const source = readFileSync(filePath, 'utf-8');
    const [imports] = parseModule(source, filePath);
    const specifiers = [];
    for (const record of imports) {
        // record.n is the specifier when statically analysable; dynamic
        // import(expr) has no n and the codebase has none in src/
        if (record.n) specifiers.push(record.n);
    }
    return specifiers;
}

/**
 * What an import or re-export statement takes from its module.
 * @param {string} statement - The statement's source text, e.g. `import x, { a as b } from './m.js'`
 * @returns {{defaultImport: boolean, namespace: boolean, named: string[]}} The shapes it uses
 */
export function importedNames(statement) {
    const text = statement.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const clause = text.match(/^\s*(?:import|export)\s+(?:type\s+)?([\s\S]*?)\s*(?:from\s*)?['"][^'"]+['"]/);
    const out = { defaultImport: false, namespace: false, named: [] };
    if (!clause || !clause[1].trim()) return out; // side-effect import
    let body = clause[1].trim();
    if (text.trimStart().startsWith('export') && body.startsWith('*')) {
        return { ...out, namespace: true };
    }
    const braces = body.match(/\{([\s\S]*)\}/);
    if (braces) {
        for (const part of braces[1].split(',')) {
            const name = part
                .trim()
                .split(/\s+as\s+/)[0]
                .trim();
            if (name) out.named.push(name);
        }
        body = body.replace(braces[0], '');
    }
    if (/\*\s*as\s+\w+/.test(body)) out.namespace = true;
    else if (/[\w$]/.test(body.replace(/,/g, '').trim())) out.defaultImport = true;
    return out;
}

/**
 * Importers inside a bundle that take something from a routed singleton that the routing cannot provide.
 *
 * A routed singleton reaches the bundle as the owner's published global — the INSTANCE for a default
 * export, or the module namespace when the entry lists `named`. A named or namespace import from a module
 * whose global is the instance resolves to `undefined` in the release (the instance has no such property),
 * and a feature's try/catch turns that into a section that silently vanishes. The dev build is one bundle
 * and keeps the real module, so only the released script shows it. PR #685 shipped exactly this for the
 * labyrinth run ledger's pure helpers.
 *
 * @param {Object} args
 * @param {string} args.bundle - Bundle name
 * @param {Map<string, {global: string, named?: string[]}>} args.routed - Module path → ownership entry, for
 *   every module this bundle reaches through an external or stand-in
 * @param {Set<string>} args.inline - Absolute paths of the modules this bundle compiles
 * @param {(filePath: string) => Array<{specifier: string, statement: string}>} args.statements - Import statements
 * @param {(specifier: string, importer: string) => string|null} args.resolve - Specifier resolver
 * @returns {Array<{bundle: string, importer: string, modulePath: string, unsupported: string[]}>} Violations
 */
export function findRoutedImportMisuse({ bundle, routed, inline, statements, resolve }) {
    const found = [];
    for (const importer of inline) {
        for (const { specifier, statement } of statements(importer)) {
            const resolved = resolve(specifier, importer);
            const entry = resolved && routed.get(resolved);
            if (!entry) continue;
            const used = importedNames(statement);
            const allowed = new Set(entry.named || []);
            const unsupported = [...used.named.filter((name) => !allowed.has(name))];
            if (used.namespace && allowed.size === 0) unsupported.push('* (namespace)');
            if (unsupported.length === 0) continue;
            found.push({
                bundle,
                importer: relative(projectRoot, importer).split(sep).join('/'),
                modulePath: relative(projectRoot, resolved).split(sep).join('/'),
                unsupported,
            });
        }
    }
    return found.sort((a, b) => a.importer.localeCompare(b.importer));
}

/**
 * Every import statement of a module, with its text.
 * @param {string} filePath - Absolute path
 * @returns {Array<{specifier: string, statement: string}>} Statements with a static specifier
 */
export function importStatements(filePath) {
    const source = readFileSync(filePath, 'utf-8');
    const [imports] = parseModule(source, filePath);
    return imports
        .filter((record) => record.n)
        .map((record) => ({ specifier: record.n, statement: source.slice(record.ss, record.se) }));
}

/**
 * Resolve a specifier relative to its importer, or null when it is not part
 * of the bundled project graph (bare, virtual, or plugin-suffixed).
 * @param {string} specifier - As written in the import statement
 * @param {string} importer - Absolute path of the importing module
 * @returns {string|null} Absolute path, or null to skip
 */
export function resolveSpecifier(specifier, importer) {
    if (PLUGIN_SUFFIXES.some((suffix) => specifier.endsWith(suffix))) return null;
    if (!specifier.startsWith('.')) return null; // bare (node_modules) or virtual: module
    const resolved = normalize(join(dirname(importer), specifier));
    if (!existsSync(resolved)) {
        console.warn(`[check-bundle-sharing] Unresolvable import '${specifier}' in ${relative(projectRoot, importer)}`);
        return null;
    }
    return resolved;
}

/**
 * Walk one bundle's import graph, honoring its external predicate.
 * @param {string} entry - Absolute path of the bundle entry module
 * @param {(id: string) => boolean} isExternal - The bundle's external predicate
 * @returns {Set<string>} Absolute paths of every module bundled inline
 */
export function walkBundle(entry, isExternal) {
    const inline = new Set();
    const queue = [entry];
    while (queue.length > 0) {
        const current = queue.pop();
        if (inline.has(current)) continue;
        inline.add(current);
        for (const specifier of importSpecifiers(current)) {
            const resolved = resolveSpecifier(specifier, current);
            if (!resolved) continue;
            if (isExternal(resolved)) continue; // arrives via the shared global
            if (!inline.has(resolved)) queue.push(resolved);
        }
    }
    return inline;
}

/**
 * Run every sharing analysis against the real production rollup config.
 * Exported so a vitest test can run the identical check without a build.
 * @returns {Promise<{inlineIn: Map, violations: Array, foreignCopies: Array, unownedCopies: Array, routedMisuse: Array}>} Findings
 */
export async function analyze() {
    await initLexer;

    // The real build config, so the check can never drift from what rollup
    // actually does. BUILD_MODE selects the multi-bundle production array.
    process.env.BUILD_MODE = 'production';
    const rollupConfig = await import('../rollup.config.js');
    const configs = rollupConfig.default;
    const { singletonOwnership, singletonRouting, libraryOwnerOverrides } = rollupConfig;
    if (!Array.isArray(configs)) {
        throw new Error('[check-bundle-sharing] Expected the production config array from rollup.config.js');
    }

    // module path -> Set of bundle names that carry it inline
    const inlineIn = new Map();
    // every module (absolute path) -> bundle names that carry it inline, for the singleton-ownership sweep
    const allInline = new Map();
    // bundle name -> { inline: modules it compiles, routed: owned singletons it reaches through the owner }
    const perBundle = new Map();

    for (const config of configs) {
        const entry = normalize(join(projectRoot, config.input));
        const bundleName = basename(config.input, '.js');
        const declaredExternal = typeof config.external === 'function' ? config.external : () => false;
        // An import the build routes to a stand-in (the owner loads after this bundle) compiles no copy
        const { standIns } = singletonRouting(bundleName);
        const isExternal = (id) => declaredExternal(id) || standIns.has(normalize(id));
        const inlineModules = walkBundle(entry, isExternal);
        const { externals: routedExternals } = singletonRouting(bundleName);
        const routed = new Map();
        for (const modulePath of [...routedExternals.keys(), ...standIns.keys()]) {
            routed.set(modulePath, singletonOwnership.get(modulePath));
        }
        perBundle.set(bundleName, { inline: inlineModules, routed });
        for (const modulePath of inlineModules) {
            if (!allInline.has(modulePath)) allInline.set(modulePath, new Set());
            allInline.get(modulePath).add(bundleName);
            const relPath = relative(projectRoot, modulePath).split('\\').join('/');
            if (!POLICED_PREFIXES.some((prefix) => relPath.startsWith(prefix)) && !SINGLE_COPY_FEATURES.has(relPath))
                continue;
            if (!inlineIn.has(relPath)) inlineIn.set(relPath, new Set());
            inlineIn.get(relPath).add(bundleName);
        }
    }

    const violations = [];
    for (const [modulePath, bundles] of inlineIn) {
        if (bundles.size < 2) continue;
        // The single-copy feature list takes no allowlisting — an entry there
        // is stateful by definition and belongs in an externals map
        if (ALLOWLIST.has(modulePath) && !SINGLE_COPY_FEATURES.has(modulePath)) continue;
        violations.push({ modulePath, bundles: [...bundles].sort() });
    }
    violations.sort((a, b) => a.modulePath.localeCompare(b.modulePath));

    const classNames = new Map();
    const classNameOf = (absolutePath) => {
        if (!classNames.has(absolutePath)) {
            classNames.set(absolutePath, singletonClassName(readFileSync(absolutePath, 'utf-8')));
        }
        return classNames.get(absolutePath);
    };
    const owners = moduleOwners(configs, singletonOwnership, libraryOwnerOverrides);
    const foreignCopies = findForeignSingletonCopies(allInline, owners, classNameOf);
    const unownedCopies = findUnownedSingletonCopies(allInline, owners, classNameOf);
    const routedMisuse = [...perBundle].flatMap(([bundle, { inline, routed }]) =>
        findRoutedImportMisuse({
            bundle,
            routed,
            inline,
            statements: importStatements,
            resolve: resolveSpecifier,
        })
    );

    // The simulator is two libraries. A module both compile inline is the engine (or a shared helper) carried
    // twice, with two copies of its state: the interface library must reach it through a `Toolasha.Sim.*` global
    // (simUiCrossingGlobals in rollup.config.js), whatever directory the module sits in.
    const simSplitOverlap = [...allInline]
        .filter(([, bundles]) => bundles.has('sim') && bundles.has('simui'))
        .map(([modulePath]) => relative(projectRoot, modulePath).split('\\').join('/'))
        .sort();

    return { inlineIn, violations, foreignCopies, unownedCopies, routedMisuse, simSplitOverlap };
}

async function main() {
    let result;
    try {
        result = await analyze();
    } catch (error) {
        console.error(error.message);
        process.exit(2);
    }
    const { inlineIn, violations, foreignCopies, unownedCopies, routedMisuse, simSplitOverlap } = result;

    if (routedMisuse.length > 0) {
        console.error('');
        console.error('[check-bundle-sharing] FAILED: a bundle imports names a routed singleton cannot provide.');
        console.error('');
        for (const { bundle, importer, modulePath, unsupported } of routedMisuse) {
            console.error(`  ${importer} (${bundle} bundle) imports ${unsupported.join(', ')} from ${modulePath}`);
        }
        console.error('');
        console.error('That module is routed to its owner published instance, which has none of those names, so in');
        console.error('the release they are undefined. Move the pure helpers into their own module and import them');
        console.error('from there, or list the names in the `named` list in singletonOwnership (rollup.config.js).');
        console.error('');
    }

    if (foreignCopies.length > 0) {
        console.error('');
        console.error('[check-bundle-sharing] FAILED: a singleton is bundled inline outside the bundle that owns it.');
        console.error('');
        for (const { modulePath, className, owners, bundles } of foreignCopies) {
            console.error(`  ${modulePath} (new ${className}())`);
            console.error(`      owned by: ${owners.join(', ')}; also carried inline by: ${bundles.join(', ')}`);
        }
        console.error('');
        console.error('The owner is the only bundle whose copy gets initialize() called; the copy in each bundle');
        console.error('above stays empty and answers null/nothing forever (PR #671: a utils function that');
        console.error('priced a task shop item returned null on the release, invisible to the single-bundle dev');
        console.error('build). Cut the import and read the owner at call time through src/utils/bundle-bridge.js');
        console.error('(add an accessor there if it has none). A bridge read that keeps the import only as a');
        console.error('dev-build fallback, or a documented known debt, goes in FOREIGN_COPY_ALLOWLIST in');
        console.error('scripts/check-bundle-sharing.mjs with the reason.');
        console.error('');
    }

    if (unownedCopies.length > 0) {
        console.error('');
        console.error(
            '[check-bundle-sharing] FAILED: a stateful singleton with no owner is bundled inline more than once.'
        );
        console.error('');
        for (const { modulePath, className, bundles } of unownedCopies) {
            console.error(`  ${modulePath} (new ${className}())`);
            console.error(`      carried inline by: ${bundles.join(', ')}`);
        }
        console.error('');
        console.error('Each bundle above constructs its own instance, with its own listeners, caches and loaded');
        console.error('record. Give it one owner: add it to singletonOwnership in rollup.config.js with the global');
        console.error('its owning library publishes (and export it from that library in src/libraries/) - a');
        console.error('bundle that loads after the owner then references the global, and one that loads before it');
        console.error('gets a lazy stand-in. Only a class whose per-copy state does not matter (it lives on');
        console.error('globalThis, in storage or in shared core) may instead go in UNOWNED_SINGLETON_ALLOWLIST');
        console.error('in scripts/check-bundle-sharing.mjs, with the reason.');
        console.error('');
    }

    if (violations.length > 0) {
        console.error('');
        console.error('[check-bundle-sharing] FAILED: shared modules duplicated across production bundles.');
        console.error('');
        for (const { modulePath, bundles } of violations) {
            console.error(`  ${modulePath}`);
            console.error(`      bundled inline into: ${bundles.join(', ')}`);
        }
        console.error('');
        console.error('Each bundle above carries its own copy, with its own module state.');
        console.error('Fix by sharing one copy (the liquidity-cap entry is the precedent):');
        console.error('  1. add the module to utilsExternalGlobals in rollup.config.js, and');
        console.error('  2. import + export it in src/libraries/utils.js so the global exists.');
        console.error('A src/core module uses coreExternalGlobals and src/libraries/core.js instead.');
        console.error('When the second bundle loads BEFORE the owning one, it cannot reference the');
        console.error('global at all — cut the import instead and read the owner through');
        console.error('src/utils/bundle-bridge.js at call time.');
        console.error('Only a module that is stateless by design may instead be allowlisted');
        console.error('in scripts/check-bundle-sharing.mjs, with a justification.');
        console.error('');
    }

    if (simSplitOverlap.length > 0) {
        console.error('');
        console.error('[check-bundle-sharing] FAILED: the sim and simui libraries both carry these modules inline.');
        console.error('');
        for (const modulePath of simSplitOverlap) console.error(`  ${modulePath}`);
        console.error('');
        console.error('Two copies means two sets of module state. Add each module to simUiCrossingGlobals in');
        console.error('rollup.config.js and import it as a namespace in src/libraries/sim.js, so the simui library');
        console.error("reads the sim library's copy.");
        console.error('');
    }

    if (
        violations.length > 0 ||
        foreignCopies.length > 0 ||
        unownedCopies.length > 0 ||
        routedMisuse.length > 0 ||
        simSplitOverlap.length > 0
    )
        process.exit(1);

    const tolerated = [...FOREIGN_COPY_ALLOWLIST.values()].reduce((n, bundles) => n + bundles.size, 0);
    console.log(
        `[check-bundle-sharing] OK: no unshared cross-bundle src/utils or src/core modules (${inlineIn.size} checked); ` +
            `no owned singleton inline outside its owner beyond the ${tolerated} documented copies; ` +
            `no unowned class singleton carried by two bundles beyond the ${UNOWNED_SINGLETON_ALLOWLIST.size} documented.`
    );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
