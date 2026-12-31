/** @vitest-environment happy-dom
 *
 * That the panel actually draws a plan.
 *
 * The arithmetic is tested against fixtures in `goal-planner.test.js`; nothing
 * here re-checks a number. What this catches is the other failure — a renamed
 * helper, a property read off something that stopped having it — which no
 * arithmetic test can see, because the panel swallows per-goal errors so one
 * bad goal does not blank the rest. `could not be drawn` on screen is the
 * symptom, so it is the assertion.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const store = vi.hoisted(() => ({ data: {}, onGet: null, failWrites: false, held: null }));
// Mutable so a test can simulate a character switch mid-await; every other
// test leaves it at the default and never notices it exists.
const character = vi.hoisted(() => ({ id: 'char1' }));
/**
 * The reservation ledger, doubled at the seam. Its arithmetic belongs to
 * `utils/inventory-reservations.test.js`; what matters here is which character
 * a claim is written under.
 */
const ledger = vi.hoisted(() => ({ enabled: false, reserved: [], swept: [], onSweep: null, writes: 0 }));
const roadmap = vi.hoisted(() => ({ made: 0, destroyed: 0 }));
// The view itself is tested in `roadmap-ui.test.js`; here, only when the panel makes it and drops it
vi.mock('../roadmap/roadmap-ui.js', () => ({
    createRoadmapView: (container) => {
        roadmap.made += 1;
        container.textContent = 'roadmap view';
        return { destroy: () => (roadmap.destroyed += 1) };
    },
}));
vi.mock('../../utils/inventory-reservations.js', () => ({
    onReservationsChanged: () => () => {},
    reservationsEnabled: () => ledger.enabled,
    effectiveInventory: (_hrid, _level, { held = 0 } = {}) => held,
    shortfallNote: () => '',
    releaseMissing: async (prefix, live) => {
        ledger.swept.push({ prefix, live: [...live] });
        await ledger.onSweep?.();
        return 0;
    },
    // One call is one ledger write: `writes` is what the player waits on
    release: async (ownerId) => {
        (ledger.released ||= []).push(ownerId);
    },
    reserveMany: async (entries, { abandoned, ...options } = {}) => {
        if (abandoned?.()) return false;
        (ledger.asked ||= []).push({ owners: entries.map((entry) => entry.ownerId), ...options });
        ledger.writes += 1;
        for (const { ownerId, label, lines, enhances } of entries) {
            ledger.reserved.push({ ownerId, label, lines, character: character.id, enhances });
        }
        return true;
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        Z_FLOATING_PANEL: 1100,
        getSetting: (key) =>
            key === 'ironCow_enabled' ? ledger.ironCow === true : !(key === 'goalPlanner' && ledger.plannerOff),
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: (key, callback) => {
            (ledger.settingListeners ||= {})[key] = callback;
            return () => {};
        },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(true),
        get: async (key, _name, fallback = null) => {
            const value = store.data[key] ?? fallback;
            await store.onGet?.(key);
            return value;
        },
        tryGet: async (key) =>
            store.failReads
                ? null
                : store.data[key] != null
                  ? { found: true, value: store.data[key] }
                  : { found: false, value: null },
        set: async (key, value, _name, _immediate, options = {}) => {
            // A debounced write that has not been sent: it answers when the test sends it
            if (store.held) await new Promise((send) => store.held.push(send));
            if (store.failWrites) return false;
            const folded = options?.fold ? options.fold(store.data[key] ?? undefined, value) : undefined;
            store.data[key] = folded === undefined ? value : folded;
            return true;
        },
        delete: async (key) => {
            delete store.data[key];
            return true;
        },
        getAllKeys: async () => Object.keys(store.data),
        getJSON: async (key, _name, fallback) => store.data[key] ?? fallback,
        setJSON: async (key, value) => {
            store.data[key] = value;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => character.id,
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/sinister_cape': { name: 'Sinister Cape', equipmentDetail: { type: '/equipment_types/back' } },
            },
            houseRoomDetailMap: { '/house_rooms/observatory': { name: 'Observatory' } },
        }),
        getSkills: () => [{ skillHrid: '/skills/enhancing', level: 90, experience: 90_000 }],
        getHouseRoomLevel: (roomHrid) => character.rooms?.[roomHrid] || 0,
        getInventory: () => character.items || [],
        on: (event, listener) => (character.listeners ||= new Map()).set(event, listener),
        off: () => {},
    },
}));
// Only the two functions the planner calls; the real one reaches the market
vi.mock('../../utils/experience-calculator.js', () => ({
    includeUpgradeCrafts: (experience) => experience,
    upgradeCraftsNote: () => '',
    calculateMultiLevelProgress: (currentLevel, _currentXP, targetLevel, _eff, actionTime, xpPerAction) => ({
        actionsNeeded: (targetLevel - currentLevel) * 100,
        timeNeeded: (targetLevel - currentLevel) * 100 * actionTime * (xpPerAction > 0 ? 1 : 1),
    }),
}));

// The two marketplace hand-offs. Both reach the live DOM and the game's own
// panels; what this file is about is that a buy step *offers* the trip, not
// what the marketplace does when it gets there.
const shopping = vi.hoisted(() => ({ calls: [] }));
vi.mock('../actions/missing-materials-button.js', () => ({
    openMissingMaterials: (actionHrid, numActions) => shopping.calls.push({ kind: 'action', actionHrid, numActions }),
}));
vi.mock('../../utils/shopping-list.js', () => ({
    openShoppingList: (items, options) => shopping.calls.push({ kind: 'list', items, options }),
}));

// The game's own navigation, which reaches the React root
const navigation = vi.hoisted(() => ({ calls: [], answer: true }));
vi.mock('../../utils/item-navigation.js', () => ({
    navigateToEnhanceItem: () => false,
    navigateToAction: (actionHrid) => {
        navigation.calls.push(actionHrid);
        return navigation.answer;
    },
}));

// A combat destination cannot go through navigateToAction alone (it only opens
// the Combat Zones list) — it goes through this instead, which is its own
// module's job to test; here only that the planner reaches for it, with what.
const combatZone = vi.hoisted(() => ({ calls: [], opened: true }));
vi.mock('../../utils/combat-zone-open.js', () => ({
    openCombatZoneAtTier: (zoneHrid, tier) => {
        combatZone.calls.push({ zoneHrid, tier });
        return Promise.resolve({ opened: combatZone.opened, tierConfirmed: combatZone.opened, filled: false });
    },
}));

const plannerContext = vi.hoisted(() => ({
    value: null,
    builds: 0,
    onBuild: null,
    onPlan: null,
    asked: false,
    coins: undefined,
}));
vi.mock('./goal-planner-context.js', () => ({
    buildPlannerContext: async (options) => {
        plannerContext.builds += 1;
        if (plannerContext.onBuild) return plannerContext.onBuild(options);
        return plannerContext.value;
    },
    planWithVolumes: async (goalsNow, context, options) => {
        const { planGoals } = await import('./goal-planner.js');
        plannerContext.lastOptions = options;
        await plannerContext.onPlan?.(options, context);
        return { plans: planGoals(goalsNow(), context), asked: plannerContext.asked === true };
    },
    goalNames: {
        itemName: (hrid) => `Name of ${hrid}`,
        skillName: (hrid) => `Name of ${hrid}`,
        houseRoomName: (hrid) => `Name of ${hrid}`,
    },
    coinsHeld: () => plannerContext.coins ?? 50_000_000,
}));

const { goalPlannerPanel } = await import('./goal-planner-ui.js');
const { MAX_GOALS, _resetGoalsRecord } = await import('./goal-planner-store.js');

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const text = () => document.getElementById('toolasha-goal-planner-panel')?.textContent ?? '';

/**
 * A context that can answer every goal the test asks for.
 * @returns {Object} A planning context
 */
function fixtureContext() {
    return {
        now: 1_700_000_000_000,
        gold: 50_000_000,
        levelExperienceTable: Array.from({ length: 201 }, (_, level) => level * 1000),
        pricingNote: 'Priced at 10:00.',
        itemName: () => 'Sinister Cape',
        skillName: () => 'Enhancing',
        houseRoomName: () => 'Observatory',
        skill: () => ({ level: 90, experience: 90_000 }),
        owned: () => 0,
        ownedEnhancementLevel: () => -1,
        houseLevel: () => 6,
        goldRates: () => [{ label: 'Milking: Cow', goldPerHour: 4_000_000, actionHrid: '/actions/milking/cow' }],
        xpRates: () => [
            {
                label: 'Cheese Sword +0 → +5',
                requiredLevel: 1,
                xpPerHour: 500_000,
                xpPerAction: 250,
                actionTime: 10,
                totalEfficiency: 0,
                flatRate: true,
                goldPerHour: -1_000_000,
            },
        ],
        acquire: () => ({
            strategy: 'buy',
            totalCost: 12_000_000,
            unitCost: 12_000_000,
            buyPrice: 12_000_000,
            craftCost: 15_000_000,
            requires: [],
        }),
        enhance: () => ({
            attempts: 41.3,
            totalTimeSeconds: 3600,
            materialCost: 30_000_000,
            protectionCost: 5_000_000,
            protectionCount: 3,
            protectFrom: 4,
            baseCost: 12_000_000,
            totalCost: 47_000_000,
            materialBill: [
                {
                    itemHrid: '/items/mystical_charm',
                    name: 'Mystical Charm',
                    count: 41.3,
                    unitPrice: 700_000,
                    totalCost: 28_910_000,
                    kind: 'material',
                },
                {
                    itemHrid: '/items/mirror_of_protection',
                    name: 'Mirror of Protection',
                    count: 2.4,
                    unitPrice: 2_000_000,
                    totalCost: 4_800_000,
                    kind: 'protection',
                },
            ],
        }),
        houseCost: () => ({
            coins: 20_000_000,
            totalValue: 60_000_000,
            materials: [
                { itemHrid: '/items/log', name: 'Log', count: 500, marketPrice: 80_000, totalValue: 40_000_000 },
            ],
        }),
    };
}

beforeEach(() => {
    character.id = 'char1';
    ledger.enabled = false;
    ledger.reserved = [];
    ledger.writes = 0;
    ledger.swept = [];
    ledger.onSweep = null;
    shopping.calls = [];
    navigation.calls = [];
    navigation.answer = true;
    combatZone.calls = [];
    combatZone.opened = true;
    plannerContext.builds = 0;
    plannerContext.onPlan = null;
    plannerContext.asked = false;
    plannerContext.onBuild = null;
    store.onGet = null;
    store.data = {
        goalPlannerGoals_char1: [
            { id: 'g-gold', type: 'gold', amount: 500_000_000 },
            { id: 'g-cape', type: 'equipment', itemHrid: '/items/sinister_cape', enhancementLevel: 10 },
            { id: 'g-enh', type: 'skill', skillHrid: '/skills/enhancing', targetLevel: 110 },
            { id: 'g-obs', type: 'house', roomHrid: '/house_rooms/observatory', targetLevel: 8 },
        ],
    };
    plannerContext.value = fixtureContext();
});

afterEach(() => {
    // A panel remembers which form was open between openings, which is right
    // for a panel and wrong for a test
    goalPlannerPanel.disable();
    goalPlannerPanel.formType = null;
    goalPlannerPanel.goals = [];
    goalPlannerPanel.plans = [];
    goalPlannerPanel.pricedAt = null;
    goalPlannerPanel.loaded = null;
    goalPlannerPanel.context = null;
    goalPlannerPanel.notice = null;
});

describe('drawing a plan', () => {
    test('every goal type renders without a section failing', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('Goal Planner');
        expect(text()).toContain('Have 500.0M coins');
        expect(text()).toContain('Own Sinister Cape +10');
        expect(text()).toContain('Enhancing 110');
        expect(text()).toContain('Observatory 8');
    });

    test('an unavailable material price renders as unknown rather than free', async () => {
        store.data.goalPlannerGoals_char1 = [
            { id: 'g-obs', type: 'house', roomHrid: '/house_rooms/observatory', targetLevel: 8 },
        ];
        plannerContext.value.houseCost = () => ({
            coins: 1000,
            materials: [{ itemHrid: '/items/log', name: 'Log', count: 500, marketPrice: 0, totalValue: 0 }],
        });

        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('price unknown');
        expect(text()).toContain('≤');
    });

    test('a goal planned after an unpriced one shows its own free coins as a bound', async () => {
        store.data.goalPlannerGoals_char1 = [
            { id: 'g-obs', type: 'house', roomHrid: '/house_rooms/observatory', targetLevel: 8 },
            { id: 'g-gold', type: 'gold', amount: 100_000_000 },
        ];
        plannerContext.value.houseCost = () => ({
            coins: 1000,
            materials: [{ itemHrid: '/items/log', name: 'Log', count: 500, marketPrice: 0, totalValue: 0 }],
        });

        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(text()).not.toContain('could not be drawn');
        const [obsPlan, goldPlan] = goalPlannerPanel.plans;
        expect(obsPlan.totals.costKnown).toBe(false);
        expect(goldPlan.totals.costKnown).not.toBe(false);
        expect(goldPlan.totals.fundingBound).toBe(true);
        expect(goldPlan.totals.fundingBoundBecause).toEqual([obsPlan.title]);
        expect(goldPlan.warnings.join(' ')).toContain(obsPlan.title);
    });

    test('the steps of a plan are on screen, in order, with their bill', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        const body = text();
        expect(body).toContain('Buy Sinister Cape');
        expect(body).toContain('Enhance Sinister Cape +0 → +10');
        // Spending 47M against 50M held needs no grind first; the house goal does
        expect(body).toContain('Earn');
        expect(body).toContain('Priced at 10:00.');
    });

    test('a satisfied step is struck through rather than dropped', async () => {
        plannerContext.value.ownedEnhancementLevel = () => 0;
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(text()).toContain('Already hold Sinister Cape');
        const struck = [...document.querySelectorAll('#toolasha-goal-planner-panel *')].some(
            (element) => element.style.textDecoration === 'line-through'
        );
        expect(struck).toBe(true);
    });

    test('a context that answers nothing still draws every goal', async () => {
        // Everything absent is the ordinary state before the market has loaded,
        // and it must degrade to warnings rather than to a blank panel
        plannerContext.value = { gold: 0, levelExperienceTable: null };
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('⚠');
    });
});

describe('the character-switch boundary', () => {
    test('opened while the goals are read, it says so and not that there are none', async () => {
        const gate = Promise.withResolvers();
        store.onGet = async (key) => {
            if (key === 'goalPlannerSnapshot_char1') await gate.promise;
        };
        goalPlannerPanel.show();
        expect(goalPlannerPanel.bodyEl.textContent).toContain('Reading your goals');
        expect(goalPlannerPanel.bodyEl.textContent).not.toContain('No goals yet');

        store.data.goalPlannerGoals_char1 = [];
        gate.resolve();
        await goalPlannerPanel.loaded;
        expect(goalPlannerPanel.reading).toBe(false);
        expect(goalPlannerPanel.bodyEl.textContent).not.toContain('Reading your goals');
    });

    test('goals that could not be read are not called none, until they are', async () => {
        store.data.goalPlannerGoals_char1 = [];
        store.failReads = true;
        try {
            goalPlannerPanel.show();
            await goalPlannerPanel.loaded;
        } finally {
            store.failReads = false;
        }
        expect(goalPlannerPanel.bodyEl.textContent).toContain('could not be read');
        expect(goalPlannerPanel.bodyEl.textContent).not.toContain('No goals yet');

        await goalPlannerPanel.load();
        expect(goalPlannerPanel.bodyEl.textContent).toContain('No goals yet');
    });

    test('a late snapshot cannot replace the arriving character plans', async () => {
        const gate = Promise.withResolvers();
        const reading = Promise.withResolvers();
        store.data.goalPlannerSnapshot_char1 = { plans: [{ goalId: 'departing' }], computedAt: 10 };
        store.onGet = async (key) => {
            if (key !== 'goalPlannerSnapshot_char1') return;
            reading.resolve();
            await gate.promise;
        };
        const loading = goalPlannerPanel.load();
        await reading.promise;
        goalPlannerPanel.disable();
        character.id = 'char2';
        store.data.goalPlannerGoals_char2 = [{ id: 'arriving', type: 'gold', amount: 100 }];
        store.data.goalPlannerSnapshot_char2 = { plans: [{ goalId: 'arriving' }], computedAt: 20 };
        await goalPlannerPanel.load();
        gate.resolve();
        await loading;

        expect(goalPlannerPanel.goals.map((goal) => goal.id)).toEqual(['arriving']);
        expect(goalPlannerPanel.plans).toEqual([{ goalId: 'arriving' }]);
        expect(goalPlannerPanel.pricedAt).toBe(20);
    });

    test('an add finishing after a switch cannot plan the departing list for the arriving character', async () => {
        await goalPlannerPanel.load();
        const adding = goalPlannerPanel.addGoal({ type: 'gold', amount: 123 });
        goalPlannerPanel.disable();
        character.id = 'char2';
        goalPlannerPanel.goals = [{ id: 'arriving', type: 'gold', amount: 200 }];
        await adding;

        expect(goalPlannerPanel.goals.map((goal) => goal.id)).toEqual(['arriving']);
        expect(plannerContext.builds).toBe(0);
        expect(store.data.goalPlannerSnapshot_char2).toBeUndefined();
    });

    test('a removal finishing after a switch cannot replace the arriving list', async () => {
        await goalPlannerPanel.load();
        goalPlannerPanel.context = fixtureContext();
        const removing = goalPlannerPanel.removeGoal('g-gold');
        goalPlannerPanel.disable();
        character.id = 'char2';
        goalPlannerPanel.goals = [{ id: 'arriving', type: 'gold', amount: 200 }];
        await removing;

        expect(goalPlannerPanel.goals.map((goal) => goal.id)).toEqual(['arriving']);
        expect(store.data.goalPlannerSnapshot_char2).toBeUndefined();
    });

    test('disable releases pricing and rejects an old result even after returning to the same character', async () => {
        const oldPrice = Promise.withResolvers();
        const newPrice = Promise.withResolvers();
        plannerContext.onBuild = () => oldPrice.promise;
        const oldRun = goalPlannerPanel.refresh();
        goalPlannerPanel.disable();
        const released = !goalPlannerPanel.busy;

        plannerContext.onBuild = () => newPrice.promise;
        const newRun = goalPlannerPanel.refresh();
        oldPrice.resolve(fixtureContext());
        await oldRun;
        const afterOld = {
            context: goalPlannerPanel.context,
            busy: goalPlannerPanel.busy,
            snapshot: store.data.goalPlannerSnapshot_char1,
        };

        const fresh = fixtureContext();
        newPrice.resolve(fresh);
        await newRun;
        expect(released).toBe(true);
        expect(afterOld).toEqual({ context: null, busy: true, snapshot: undefined });
        expect(goalPlannerPanel.context).toBe(fresh);
        expect(goalPlannerPanel.busy).toBe(false);
    });

    test('disable clears the priced context and plans, so the next character does not inherit them', async () => {
        // Build up everything a priced session accumulates
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(goalPlannerPanel.context).not.toBeNull();
        expect(goalPlannerPanel.plans.length).toBeGreaterThan(0);
        expect(goalPlannerPanel.pricedAt).not.toBeNull();

        // feature-registry calls this on every character_switching event
        goalPlannerPanel.disable();

        // A context still in hand would let the next replan() (add/remove a
        // goal without a Refresh) quote a new goal against this character's
        // ranked income and cached prices instead of the next one's
        expect(goalPlannerPanel.context).toBeNull();
        expect(goalPlannerPanel.plans).toEqual([]);
        expect(goalPlannerPanel.rateNotes).toEqual([]);
        expect(goalPlannerPanel.combatStatus).toBeNull();
        expect(goalPlannerPanel.pricedAt).toBeNull();
    });

    test('a replan after disable prices a fresh context rather than reusing the old one', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();
        expect(plannerContext.builds).toBe(1);

        goalPlannerPanel.disable();
        goalPlannerPanel.goals = [];
        await goalPlannerPanel.addGoal({ type: 'gold', amount: 1 });

        // Without a context in hand, replan() has to reprice rather than reuse
        expect(plannerContext.builds).toBe(2);
    });

    /*
     * A claim can only be removed by rewriting the record it lives in, so a
     * sweep refused while the setting is off leaves a deleted goal holding
     * stock — invisible until the player switches the ledger back on, when it
     * comes back as a phantom claiming materials for a goal that is gone. The
     * ledger's own release paths run either way for this reason; so must the
     * caller that is the only thing able to see which goals still exist.
     */
    test('the orphan sweep runs while the ledger is off, so a deleted goal leaves nothing behind', async () => {
        ledger.enabled = false;

        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(ledger.swept).toHaveLength(1);
        // ...and nothing is claimed while it is off
        expect(ledger.reserved).toEqual([]);
    });

    test('every goal, same-named ones included, is claimed in a single ledger write', async () => {
        ledger.enabled = true;
        // Four gold goals for the same amount: same title, distinct ids
        store.data.goalPlannerGoals_char1 = Array.from({ length: 4 }, (_, index) => ({
            id: `dup${index}`,
            type: 'gold',
            amount: 5_000_000,
            createdAt: index,
        }));
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(goalPlannerPanel.plans.length).toBeGreaterThanOrEqual(4);
        expect(ledger.writes).toBe(1);
        expect(ledger.reserved.map((entry) => entry.ownerId)).toEqual(
            goalPlannerPanel.plans.map((plan) => `goal:${plan.goalId}`)
        );
        expect(ledger.reserved.map((entry) => entry.label)).toEqual(
            goalPlannerPanel.plans.map((plan) => `Goal: ${plan.title}`)
        );
    });

    test('two goals on one house room reserve their materials once', async () => {
        ledger.enabled = true;
        const plan = (targetLevel, count) => ({
            goalId: `gym${targetLevel}`,
            title: `Gym ${targetLevel}`,
            goal: { type: 'house', roomHrid: '/house_rooms/gym', targetLevel },
            steps: [{ id: 'materials', details: { allMaterials: [{ itemHrid: '/items/log', count }] } }],
        });
        goalPlannerPanel.plans = [plan(5, 200), plan(8, 500)];
        await goalPlannerPanel._recordReservations(() => false);

        expect(ledger.reserved.map(({ ownerId, lines }) => [ownerId, lines])).toEqual([
            ['goal:gym5', []],
            ['goal:gym8', [{ itemHrid: '/items/log', count: 500 }]],
        ]);
    });

    test('no goals still sweeps but writes no claims', async () => {
        ledger.enabled = true;
        store.data.goalPlannerGoals_char1 = [];
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(ledger.swept).toHaveLength(1);
        expect(ledger.reserved).toEqual([]);
    });

    test('a switch during the reservation write leaves no claim under the arriving character', async () => {
        ledger.enabled = true;
        // The switch lands inside the orphan sweep — after replan() checked
        // `gone()` for the snapshot, before a single claim has been written
        ledger.onSweep = () => {
            character.id = 'char2';
        };

        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(ledger.swept).toHaveLength(1);
        expect(ledger.reserved).toEqual([]);
    });

    test('removing a goal before anything is priced does not write under whoever switches in mid-removal', async () => {
        // No refresh yet: `this.context` is null, so removeGoal() takes the
        // early-return branch that saves the snapshot itself instead of
        // handing off to replan(). char2 has never had a snapshot of its own.
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        expect(goalPlannerPanel.context).toBeNull();

        const removal = goalPlannerPanel.removeGoal('g-gold');
        // The switch lands after removeGoal() has read `getCurrentCharacterId()`
        // for its own owner check but before the store round trip resolves —
        // the same window `replan()` guards with its own captured `owner`.
        character.id = 'char2';
        await removal;

        expect(store.data.goalPlannerSnapshot_char2).toBeUndefined();
        // char1's own list is untouched too: the store-level guard already
        // aborted the removal itself once it saw the switch
        expect(store.data.goalPlannerGoals_char1).toHaveLength(4);
    });
});

describe('a step that says buy can go and buy', () => {
    /**
     * Click a button by its label, on the step whose text contains `within`.
     * @param {string} label - Button text
     * @param {string} [within] - Text the step row must contain
     * @returns {boolean} Whether one was found
     */
    function press(label, within = '') {
        const found = [...document.querySelectorAll('#toolasha-goal-planner-panel button')].find(
            (element) =>
                element.textContent === label && (!within || element.parentElement?.textContent.includes(within))
        );
        found?.click();
        return Boolean(found);
    }

    test('house materials go across as a shopping list of what is missing', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        // Named by the room rather than by the word "material": the enhance step
        // says "in materials" too, and now has a Buy button of its own
        expect(press('Buy', 'Observatory')).toBe(true);
        const list = shopping.calls.find((call) => call.kind === 'list');
        expect(list.items).toEqual([{ itemHrid: '/items/log', name: 'Log', count: 500 }]);
    });

    test('a single purchase goes the same way, named and counted', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(press('Buy', 'Buy Sinister Cape')).toBe(true);
        expect(shopping.calls[0].items).toEqual([
            { itemHrid: '/items/sinister_cape', name: 'Sinister Cape', count: 1 },
        ]);
    });

    test('switching Iron Cow Mode redraws the open panel, and nothing offers to buy', async () => {
        await goalPlannerPanel.initialize();
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();
        expect(text()).toContain('Buy 1 material');

        ledger.ironCow = true;
        plannerContext.value.noMarket = () => true;
        ledger.settingListeners.ironCow_enabled();

        await vi.waitFor(() => expect(text()).toContain('Gather or get 1 material'));
        expect(press('Buy', 'Observatory')).toBe(false);
        expect(text()).not.toMatch(/priced|market|price/i);
        expect(goalPlannerPanel.refreshEl.title).not.toMatch(/market|price/i);
        ledger.ironCow = false;
    });

    test('a craft hands the action to the missing-materials machinery', async () => {
        plannerContext.value.acquire = () => ({
            strategy: 'craft',
            totalCost: 9_000_000,
            craftCost: 9_000_000,
            buyPrice: 12_000_000,
            actionHrid: '/actions/crafting/sinister_cape',
            actionsNeeded: 3,
            requires: [],
        });
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(press('Buy mats')).toBe(true);
        expect(shopping.calls[0]).toEqual({
            kind: 'action',
            actionHrid: '/actions/crafting/sinister_cape',
            numActions: 3,
        });
    });

    test('an enhance step offers its expected materials, rounded up and named as an estimate', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(press('Buy', 'Enhance Sinister Cape')).toBe(true);
        const list = shopping.calls.find((call) => call.kind === 'list');
        expect(list.items).toEqual([
            { itemHrid: '/items/mystical_charm', name: 'Mystical Charm', count: 42 },
            { itemHrid: '/items/mirror_of_protection', name: 'Mirror of Protection', count: 3 },
        ]);
        // The marketplace is where somebody decides how many to actually buy, so
        // the tab bar has to carry the caveat as well as the button's tooltip
        expect(list.options.heading).toContain('expected materials — enhancing is random');
    });

    test('an enhance step with no bill offers no button rather than an empty marketplace', async () => {
        const run = plannerContext.value.enhance();
        plannerContext.value.enhance = () => ({ ...run, materialBill: [] });
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(press('Buy', 'Enhance Sinister Cape')).toBe(false);
    });

    test('a step that is already satisfied offers no trip to the marketplace', async () => {
        plannerContext.value.owned = () => 10_000;
        plannerContext.value.ownedEnhancementLevel = () => 10;
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(press('Buy mats')).toBe(false);
    });
});

describe('reading the plan', () => {
    test('a step is wrapped rather than cut off, so no tooltip has to cover the plan', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        const clipped = [...document.querySelectorAll('#toolasha-goal-planner-panel *')].filter(
            // The header's one-line status is not part of the plan, and carries its text in its title
            (element) => element.style.textOverflow === 'ellipsis' && element !== goalPlannerPanel.statusEl
        );
        expect(clipped).toEqual([]);
    });

    test('a method an earlier goal already spent is named under the step that lost it', async () => {
        // Two gold goals against one crossbow: the first takes it, and the second
        // has to say why it is milking cows rather than appearing to change its mind
        store.data.goalPlannerGoals_char1 = [
            { id: 'g1', type: 'gold', amount: 800_000_000 },
            { id: 'g2', type: 'gold', amount: 800_000_000 },
        ];
        plannerContext.value.goldRates = () => [
            { label: 'Milk a Cow', kind: 'gathering', goldPerHour: 10_000_000 },
            {
                label: 'Decompose Sundering Crossbow ★',
                kind: 'alchemy',
                itemHrid: '/items/sundering_crossbow',
                goldPerHour: 437_900_000_000,
                sustainable: {
                    gold: 800_000_000,
                    goldPerUnit: 800_000_000,
                    units: 1,
                    unitLabel: 'Sundering Crossbow ★',
                    verb: 'Decompose',
                },
            },
        ];
        plannerContext.value.gold = 0;

        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain("Sundering Crossbow ★ already spent by 'Have 800.0M coins'");
    });

    test('the pricing note is said once for the panel, not once per goal', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        const occurrences = text().split('Priced at 10:00.').length - 1;
        expect(occurrences).toBe(1);
    });

    test('the bottom line says which two figures it is the difference of', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(text()).toContain('Left to do');
        expect(text()).toContain('earn');
        expect(text()).toContain('spend');
    });

    test('one combat loadout is not a choice, and is not offered as one', async () => {
        plannerContext.value.combatStatus = { loadoutName: 'Fighting', loadoutChoices: ['Fighting'] };
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(text()).not.toContain('Combat rates judged against');
    });

    test('two combat loadouts are a guess, so the guess can be corrected', async () => {
        plannerContext.value.combatStatus = { loadoutName: 'Ranged', loadoutChoices: ['Fighting', 'Ranged'] };
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(text()).toContain('Combat rates judged against');
        const picker = document.querySelector('#toolasha-goal-planner-panel select');
        expect(picker.value).toBe('Ranged');
    });
});

describe('a step that names an activity can take you to it', () => {
    /**
     * Click the description of the first step whose text contains `within`.
     * @param {string} within - Text the step's description must contain
     * @returns {boolean} Whether one was found and it was clickable
     */
    function clickStep(within) {
        const found = [...document.querySelectorAll('#toolasha-goal-planner-panel span')].find((element) =>
            element.textContent.includes(within)
        );
        if (!found || found.style.cursor !== 'pointer') return false;
        found.click();
        return true;
    }

    test('a training step opens the action it was costed from', async () => {
        plannerContext.value.xpRates = () => [
            {
                actionHrid: '/actions/cheesesmithing/griffin_bulwark',
                label: 'Griffin Bulwark ★',
                requiredLevel: 1,
                xpPerHour: 500_000,
                xpPerAction: 250,
                actionTime: 10,
                totalEfficiency: 0,
                flatRate: true,
                goldPerHour: 0,
            },
        ];
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(clickStep('Train Enhancing')).toBe(true);
        expect(navigation.calls).toEqual(['/actions/cheesesmithing/griffin_bulwark']);
    });

    test('an earning step opens the action it would have you do', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(clickStep('Earn 450.0M coins')).toBe(true);
        expect(navigation.calls).toEqual(['/actions/milking/cow']);
    });

    // `navigateToAction('/actions/combat/*')` opens the Combat Zones list, not
    // the zone's own panel — the earning step must not send a combat rate
    // through it the same way it sends every other rate. Without the fix in
    // `_goTo`/`navigationFor` this test fails because the click reaches
    // `navigation.calls` instead of `combatZone.calls`.
    test('an earning step whose best rate is a combat zone opens the zone panel, not the list', async () => {
        plannerContext.value.goldRates = () => [
            {
                label: 'Aqua Planet T2 — from your all-zones run 3h ago',
                goldPerHour: 9_000_000,
                actionHrid: '/actions/combat/aqua_planet',
                kind: 'combat',
                difficultyTier: 2,
            },
        ];
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(clickStep('Earn 450.0M coins')).toBe(true);
        await settled();

        expect(navigation.calls).toEqual([]);
        expect(combatZone.calls).toEqual([{ zoneHrid: '/actions/combat/aqua_planet', tier: 2 }]);
    });

    test('an enhance step opens the enhancing screen', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(clickStep('Enhance Sinister Cape')).toBe(true);
        expect(navigation.calls).toEqual(['/actions/enhancing/enhance']);
    });

    test('a craft step opens the craft', async () => {
        plannerContext.value.acquire = () => ({
            strategy: 'craft',
            totalCost: 9_000_000,
            craftCost: 9_000_000,
            buyPrice: 12_000_000,
            actionHrid: '/actions/crafting/sinister_cape',
            actionsNeeded: 3,
            requires: [],
        });
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(clickStep('Craft Sinister Cape')).toBe(true);
        expect(navigation.calls).toEqual(['/actions/crafting/sinister_cape']);
    });

    test('a house upgrade has nowhere to go, and does not pretend to', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(clickStep('Upgrade Observatory')).toBe(false);
        expect(navigation.calls).toEqual([]);
    });

    test('a game that will not navigate says so on the panel rather than silently', async () => {
        navigation.answer = false;
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        clickStep('Enhance Sinister Cape');
        expect(text()).toContain('would not navigate');
    });
});

describe('adding and removing a goal', () => {
    test('an added goal is planned and on screen without pressing Refresh', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();
        const pricedBuilds = plannerContext.builds;

        await goalPlannerPanel.addGoal({ type: 'gold', amount: 900_000_000 });

        expect(text()).toContain('Have 900.0M coins');
        expect(text()).not.toContain('Not priced yet');
        // and it did not go back to the market to do it
        expect(plannerContext.builds).toBe(pricedBuilds);
    });

    test('an added goal during a finishing refresh is planned after that refresh settles', async () => {
        const gate = Promise.withResolvers();
        const sweeping = Promise.withResolvers();
        ledger.onSweep = async () => {
            sweeping.resolve();
            await gate.promise;
        };
        goalPlannerPanel.show();
        await goalPlannerPanel.load();

        const refreshing = goalPlannerPanel.refresh();
        await sweeping.promise;
        await goalPlannerPanel.addGoal({ type: 'gold', amount: 900_000_000 });
        expect(goalPlannerPanel.plans.some((plan) => plan.title === 'Have 900.0M coins')).toBe(false);

        ledger.onSweep = null;
        gate.resolve();
        await refreshing;
        expect(goalPlannerPanel.plans.some((plan) => plan.title === 'Have 900.0M coins')).toBe(true);
        expect(plannerContext.builds).toBe(1);
    });

    test('a pricing is told which goals it is for, so their costs are made from the same prices', async () => {
        let asked = null;
        plannerContext.onBuild = async ({ goalsNow, gone }) => {
            asked = { goals: goalsNow().length, gone: gone() };
            return plannerContext.value;
        };
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(goalPlannerPanel.goals.length).toBeGreaterThan(0);
        expect(asked).toEqual({ goals: goalPlannerPanel.goals.length, gone: false });
    });

    describe('while market volumes are looked up', () => {
        const statusText = () => goalPlannerPanel.statusEl.textContent;

        test('the plans on screen keep the time of the prices they were made from until the new ones are ready', async () => {
            plannerContext.value = { ...fixtureContext(), pricedAt: 1_000 };
            goalPlannerPanel.show();
            await goalPlannerPanel.load();
            await goalPlannerPanel.refresh();
            const oldContext = goalPlannerPanel.context;

            const gate = Promise.withResolvers();
            const asking = Promise.withResolvers();
            plannerContext.value = { ...fixtureContext(), pricedAt: 2_000 };
            plannerContext.onPlan = async () => {
                asking.resolve();
                await gate.promise;
            };
            const refreshing = goalPlannerPanel.refresh();
            await asking.promise;
            expect(goalPlannerPanel.pricedAt).toBe(1_000);
            expect(goalPlannerPanel.context).toBe(oldContext);

            gate.resolve();
            await refreshing;
            expect(goalPlannerPanel.pricedAt).toBe(2_000);
        });

        test('the status line counts the lookups and goes back to normal when pricing ends', async () => {
            goalPlannerPanel.show();
            await goalPlannerPanel.load();
            const gate = Promise.withResolvers();
            const building = Promise.withResolvers();
            plannerContext.onPlan = async ({ onProgress }) => {
                onProgress({ done: 40, total: 500 });
                building.resolve();
                await gate.promise;
            };

            const refreshing = goalPlannerPanel.refresh();
            await building.promise;
            expect(statusText()).toBe('Pricing 40 of 500…');

            // A redraw in the middle of pricing keeps the count rather than resetting it
            goalPlannerPanel._render();
            expect(statusText()).toBe('Pricing 40 of 500…');

            gate.resolve();
            await refreshing;
            expect(statusText()).not.toContain(' of ');
        });

        test('a sweep with nothing to wait for never shows a count', async () => {
            goalPlannerPanel.show();
            await goalPlannerPanel.load();
            await goalPlannerPanel.refresh();
            expect(statusText()).not.toContain(' of ');
        });

        test('a report that arrives after pricing ended, or from an older pass, is dropped', async () => {
            goalPlannerPanel.show();
            await goalPlannerPanel.load();
            await goalPlannerPanel.refresh();
            const staleReport = plannerContext.lastOptions.onProgress;

            staleReport({ done: 3, total: 9 });
            expect(statusText()).not.toContain('3 of 9');

            // A newer pass starts; the older pass's late report must not overwrite its status
            const gate = Promise.withResolvers();
            const building = Promise.withResolvers();
            plannerContext.onPlan = async () => {
                building.resolve();
                await gate.promise;
            };
            const refreshing = goalPlannerPanel.refresh();
            await building.promise;
            staleReport({ done: 3, total: 9 });
            expect(statusText()).not.toContain('3 of 9');
            gate.resolve();
            await refreshing;
        });

        test('a report after the panel is disabled does nothing and does not throw', async () => {
            goalPlannerPanel.show();
            await goalPlannerPanel.load();
            const gate = Promise.withResolvers();
            const building = Promise.withResolvers();
            plannerContext.onPlan = async ({ onProgress }) => {
                building.resolve();
                await gate.promise;
                onProgress({ done: 1, total: 2 });
            };
            const refreshing = goalPlannerPanel.refresh();
            await building.promise;
            goalPlannerPanel.disable();
            gate.resolve();
            await expect(refreshing).resolves.toBeUndefined();
            expect(goalPlannerPanel.pricingProgress ?? null).toBeNull();
        });
    });

    test('a goal added while a refresh fails to price retries the pricing, not the stale prices', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();
        const gate = Promise.withResolvers();
        const building = Promise.withResolvers();
        plannerContext.onBuild = async () => {
            building.resolve();
            await gate.promise;
            throw new Error('market down');
        };

        const refreshing = goalPlannerPanel.refresh();
        await building.promise;
        await goalPlannerPanel.addGoal({ type: 'gold', amount: 900_000_000 });
        plannerContext.onBuild = null;
        gate.resolve();
        await refreshing;

        // priced once, failed once, retried once
        expect(plannerContext.builds).toBe(3);
        expect(goalPlannerPanel.plans.some((plan) => plan.title === 'Have 900.0M coins')).toBe(true);
        expect(text()).not.toContain('Pricing failed');
    });

    test('a retried pricing that fails again keeps the failure on screen', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();
        const gate = Promise.withResolvers();
        const building = Promise.withResolvers();
        plannerContext.onBuild = async () => {
            building.resolve();
            await gate.promise;
            throw new Error('market down');
        };

        const refreshing = goalPlannerPanel.refresh();
        await building.promise;
        await goalPlannerPanel.addGoal({ type: 'gold', amount: 900_000_000 });
        gate.resolve();
        await refreshing;

        expect(text()).toContain('Pricing failed');
        plannerContext.onBuild = null;
    });

    test('a goal nothing has priced yet is named as the game names it, not by its id', async () => {
        store.data.goalPlannerGoals_char1 = [
            { id: 'i', type: 'equipment', itemHrid: '/items/cheese_sword', enhancementLevel: 0, createdAt: 1 },
            { id: 's', type: 'skill', skillHrid: '/skills/cooking', targetLevel: 90, createdAt: 2 },
            { id: 'h', type: 'house', roomHrid: '/house_rooms/dairy_barn', targetLevel: 3, createdAt: 3 },
        ];
        goalPlannerPanel.show();
        await goalPlannerPanel.load();

        expect(text()).toContain('Not priced yet');
        expect(text()).toContain('Own Name of /items/cheese_sword');
        expect(text()).toContain('Name of /skills/cooking 90');
        expect(text()).toContain('Name of /house_rooms/dairy_barn');
    });

    test('a goal added before anything was priced prices once, rather than showing nothing', async () => {
        store.data = {};
        goalPlannerPanel.show();
        await goalPlannerPanel.load();

        await goalPlannerPanel.addGoal({ type: 'gold', amount: 900_000_000 });

        expect(plannerContext.builds).toBe(1);
        expect(text()).toContain('Have 900.0M coins');
        expect(text()).not.toContain('Not priced yet');
    });

    test('prices loaded from a 3 h old market snapshot are stamped with the snapshot time and shown as old', async () => {
        const threeHoursAgo = Date.now() - 3 * 3600 * 1000;
        plannerContext.value = { ...fixtureContext(), pricedAt: threeHoursAgo };
        store.data = {};
        goalPlannerPanel.show();
        await goalPlannerPanel.load();

        await goalPlannerPanel.addGoal({ type: 'gold', amount: 900_000_000 });

        expect(goalPlannerPanel.pricedAt).toBe(threeHoursAgo);
        expect(store.data.goalPlannerSnapshot_char1.pricedAt).toBe(threeHoursAgo);
        expect(text()).toContain('3h ago');
    });

    test('a plan saved days ago shows no price age but the one in the header', async () => {
        store.data = {};
        const note =
            'Priced against market data from prices 51m old. Costs move with the book — re-price before committing.';
        plannerContext.value = { ...fixtureContext(), pricingNote: note, pricedAt: Date.now() - 75 * 3600 * 1000 };
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.addGoal({ type: 'gold', amount: 900_000_000 });
        await goalPlannerPanel.load();

        expect(text()).toContain('3d 3h ago');
        expect(text()).not.toContain('51m old');
        expect(text()).toContain('Costs move with the book');
    });

    test('a fresh fetch stamps pricedAt with the fetch time and shows no age', async () => {
        const fetchedAt = Date.now() - 1000;
        plannerContext.value = { ...fixtureContext(), pricedAt: fetchedAt };
        store.data = {};
        goalPlannerPanel.show();
        await goalPlannerPanel.load();

        await goalPlannerPanel.addGoal({ type: 'gold', amount: 900_000_000 });

        expect(goalPlannerPanel.pricedAt).toBe(fetchedAt);
        expect(text()).not.toContain('ago');
    });

    test('removing a goal gives its windfall back to the goal below it', async () => {
        // Two gold goals against one crossbow: the first has it, the second is
        // milking cows and saying so. Remove the first and the second should
        // claim it — which only happens if the ledger is run again.
        store.data.goalPlannerGoals_char1 = [
            { id: 'g1', type: 'gold', amount: 800_000_000 },
            { id: 'g2', type: 'gold', amount: 800_000_000 },
        ];
        plannerContext.value.gold = 0;
        plannerContext.value.goldRates = () => [
            { label: 'Milk a Cow', kind: 'gathering', goldPerHour: 10_000_000, actionHrid: '/actions/milking/cow' },
            {
                label: 'Decompose Sundering Crossbow ★',
                kind: 'alchemy',
                itemHrid: '/items/sundering_crossbow',
                goldPerHour: 437_900_000_000,
                sustainable: {
                    gold: 800_000_000,
                    goldPerUnit: 800_000_000,
                    units: 1,
                    unitLabel: 'Sundering Crossbow ★',
                    verb: 'Decompose',
                },
            },
        ];

        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();
        expect(text()).toContain('already spent by');

        await goalPlannerPanel.removeGoal('g1');

        expect(text()).not.toContain('already spent by');
        expect(text()).toContain('Decompose 1 Sundering Crossbow ★');
        // Reallocating did not cost a trip to the market either
        expect(plannerContext.builds).toBe(1);
    });

    test('a replan that fails says so, and the redraw does not wipe the message', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        plannerContext.value = null;
        await goalPlannerPanel.refresh();

        // The message used to be written to the header and then overwritten by
        // the redraw in the same tick, so a failed refresh looked like a
        // successful one that found nothing
        expect(text()).toContain('Pricing failed');
    });

    test('removing before anything was priced says what to press rather than pricing', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();

        await goalPlannerPanel.removeGoal('g-obs');

        expect(plannerContext.builds).toBe(0);
        expect(text()).toContain('press Refresh');
    });
});

describe('the goal list', () => {
    test('an empty list says so instead of drawing nothing', async () => {
        store.data = {};
        goalPlannerPanel.show();
        await goalPlannerPanel.load();

        expect(text()).toContain('No goals yet');
    });

    test('every goal type offers a creation form that draws', async () => {
        goalPlannerPanel.show();
        await settled();

        for (const type of ['gold', 'equipment', 'skill', 'house']) {
            goalPlannerPanel.formType = type;
            goalPlannerPanel._render();
            expect(text()).not.toContain('could not be drawn');
            expect(document.querySelectorAll(`#${'toolasha-goal-planner-panel'} input`).length).toBeGreaterThan(0);
        }
    });

    test('removing a goal takes its plan with it', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();
        expect(text()).toContain('Observatory 8');

        await goalPlannerPanel.removeGoal('g-obs');

        expect(text()).not.toContain('Observatory 8');
        expect(text()).toContain('Have 500.0M coins');
    });
});

describe('whether the panel was open', () => {
    test('opening it is remembered, and closing it is', async () => {
        const { wasOpen } = await import('../../utils/panel-geometry.js');

        goalPlannerPanel.show();
        await settled();
        await expect(wasOpen('goalPlannerPanel')).resolves.toBe(true);

        goalPlannerPanel.hide();
        await settled();
        await expect(wasOpen('goalPlannerPanel')).resolves.toBe(false);
    });
});

describe('starting beside the other features', () => {
    test('turned off while its goals are read, it leaves no command and no panel', async () => {
        const { registeredCommands } = await import('../../utils/command-registry.js');
        const gate = Promise.withResolvers();
        const reading = Promise.withResolvers();
        store.onGet = async (key) => {
            if (key !== 'goalPlannerSnapshot_char1') return;
            reading.resolve();
            await gate.promise;
        };
        const starting = goalPlannerPanel.initialize();
        await reading.promise;
        goalPlannerPanel.disable();
        gate.resolve();
        await starting;

        expect(registeredCommands().some((command) => command.name === 'Goal Planner')).toBe(false);
        expect(goalPlannerPanel.panel).toBeNull();
    });
});

describe('when the saved plans were priced', () => {
    test('adding a goal re-saves the plans without restamping old prices as fresh', async () => {
        // The save time moves on every replan, but a replan after adding a goal reuses the
        // prices already loaded; the panel reopened later must still say when they were read
        const clock = vi.spyOn(Date, 'now');
        clock.mockReturnValue(1_000);
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        clock.mockReturnValue(9_000);
        await goalPlannerPanel.addGoal({ type: 'gold', amount: 123 });
        const saved = store.data.goalPlannerSnapshot_char1;
        clock.mockRestore();

        expect(plannerContext.builds).toBe(1);
        expect(saved.computedAt).toBe(9_000);
        expect(saved.pricedAt).toBe(1_000);

        goalPlannerPanel.disable();
        await goalPlannerPanel.load();
        expect(goalPlannerPanel.pricedAt).toBe(1_000);
    });

    test('removing a goal before anything is priced this session keeps the original price time', async () => {
        store.data.goalPlannerSnapshot_char1 = { plans: [], computedAt: 5_000, pricedAt: 2_000 };
        await goalPlannerPanel.load();
        expect(goalPlannerPanel.pricedAt).toBe(2_000);

        await goalPlannerPanel.removeGoal('g-gold');

        expect(store.data.goalPlannerSnapshot_char1.pricedAt).toBe(2_000);
        expect(goalPlannerPanel.pricedAt).toBe(2_000);
    });
});

describe('the leveling route', () => {
    const COOKING = '/skills/cooking';
    // Shaped as measureXpRates returns them; Roast opens at 5 and is twice as quick
    const cookingRate = (name, extra = {}) => ({
        actionHrid: `/actions/cooking/${name.toLowerCase()}`,
        label: name,
        requiredLevel: 1,
        teaSkillLevelBonus: 0,
        actionLevelBonus: 0,
        xpPerHour: 3600,
        xpPerAction: 10,
        actionTime: 10,
        totalEfficiency: 0,
        actionsPerHour: 360,
        goldPerHour: -3600,
        drinkCostPerHour: 0,
        upfrontCost: 0,
        goldKnown: true,
        measuredAtLevel: 1,
        ...extra,
    });
    const route = { calls: 0, gate: null, rates: null };

    const buttonNamed = (label) =>
        [...document.querySelectorAll('#toolasha-goal-planner-panel button')].find((b) => b.textContent === label);
    const until = async (condition) => {
        for (let i = 0; i < 200 && !condition(); i += 1) await settled();
    };

    beforeEach(() => {
        route.calls = 0;
        route.gate = null;
        route.rates = [cookingRate('Stew'), cookingRate('Roast', { requiredLevel: 5, actionTime: 5, xpPerHour: 7200 })];
        plannerContext.coins = undefined;
        store.data.goalPlannerGoals_char1 = [{ id: 'g-cook', type: 'skill', skillHrid: COOKING, targetLevel: 10 }];
        const value = fixtureContext();
        value.skill = () => ({ level: 1, experience: 1000 });
        value.skillName = () => 'Cooking';
        value.xpRates = () => [route.rates[0]];
        value.pricedAt = 1_000;
        value.routeRates = async () => {
            route.calls += 1;
            if (route.gate) await route.gate;
            return route.rates;
        };
        plannerContext.value = value;
    });

    const open = async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();
    };

    test('never runs on open, refresh or replan; runs on the button and draws its stages', async () => {
        await open();
        await goalPlannerPanel.replan();
        expect(route.calls).toBe(0);
        expect(buttonNamed('Optimize route')).toBeTruthy();

        buttonNamed('Optimize route').click();
        await until(() => text().includes('Route total'));

        expect(route.calls).toBe(1);
        expect(text()).not.toContain('could not be drawn');
        expect(text()).toContain('Stew: 1 → 5');
        expect(text()).toContain('Roast: 5 → 10');
        expect(text()).toContain('unlocks at 5');
        expect(text()).toContain('Quick estimate (Stew the whole way)');
        for (const label of ['Fastest', 'Cheapest', 'Within budget']) expect(buttonNamed(label)).toBeTruthy();
    });

    test('a route that is the quick estimate says so only when the money is the same too', async () => {
        route.rates = [cookingRate('Stew')];
        await open();
        await goalPlannerPanel.optimizeRoute('g-cook');
        expect(text()).toContain('Route total');
        expect(text()).toContain('Same as the quick estimate: one action the whole way.');
        expect(text()).not.toContain('Quick estimate (Stew the whole way)');
    });

    test('the same single action costed differently is not called the same as the quick estimate', async () => {
        await open();
        // The route search then reads Stew at twice the cost per hour the card's quick estimate was priced at:
        // one stage, one action, two different bottom lines
        route.rates = [cookingRate('Stew', { goldPerHour: -7200 })];
        await goalPlannerPanel.optimizeRoute('g-cook');
        expect(text()).toContain('Route total');
        expect(text()).not.toContain('Same as the quick estimate');
        expect(text()).toContain('Quick estimate (Stew the whole way)');
    });

    test('an identical second press reuses the search; a refresh marks the route out of date', async () => {
        await open();
        await goalPlannerPanel.optimizeRoute('g-cook');
        expect(text()).not.toContain('reused its answer');
        await goalPlannerPanel.optimizeRoute('g-cook');
        expect(text()).toContain('reused its answer');

        plannerContext.value = { ...plannerContext.value, pricedAt: 2_000 };
        await goalPlannerPanel.refresh();
        expect(text()).toContain('Out of date: prices were refreshed since');
    });

    test('a refresh during the search still marks the finished route out of date', async () => {
        await open();
        let release;
        route.gate = new Promise((resolve) => (release = resolve));
        const pending = goalPlannerPanel.optimizeRoute('g-cook');
        await settled();
        plannerContext.value = { ...plannerContext.value, pricedAt: 2_000 };
        await goalPlannerPanel.refresh();
        release();
        await pending;
        expect(text()).toContain('Route total');
        expect(text()).toContain('Out of date: prices were refreshed since');
    });

    test('the budget of a route is what the goals above it have left, not every coin held', async () => {
        store.data.goalPlannerGoals_char1 = [
            { id: 'g-gold', type: 'gold', amount: 30_000_000 },
            { id: 'g-cook', type: 'skill', skillHrid: COOKING, targetLevel: 10 },
        ];
        await open();
        await goalPlannerPanel.optimizeRoute('g-cook');
        // 50M held, 30M kept for the goal above
        expect(goalPlannerPanel.routes.get('g-cook').basis.gold).toBe(20_000_000);
        expect(text()).not.toContain('Out of date');
    });

    test('a change in coins in hand marks the route out of date', async () => {
        await open();
        await goalPlannerPanel.optimizeRoute('g-cook');
        expect(text()).not.toContain('Out of date');
        plannerContext.coins = 1_000;
        goalPlannerPanel._render();
        expect(text()).toContain('Out of date: the coins left for this goal have changed since');
    });

    test('pressed while the first pricing is under way, it waits for it rather than asking for Refresh', async () => {
        let release;
        const gate = new Promise((resolve) => (release = resolve));
        const value = plannerContext.value;
        plannerContext.onBuild = async () => {
            await gate;
            return value;
        };
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        const refreshing = goalPlannerPanel.refresh();
        const optimizing = goalPlannerPanel.optimizeRoute('g-cook');
        await settled();
        release();
        await refreshing;
        await optimizing;
        expect(text()).not.toContain('Prices are not loaded');
        expect(text()).toContain('Route total');
        expect(plannerContext.builds).toBe(1);
    });

    test('a changed input searches again', async () => {
        await open();
        await goalPlannerPanel.optimizeRoute('g-cook');
        route.rates = [cookingRate('Stew', { goldPerHour: -7200 }), route.rates[1]];
        await goalPlannerPanel.optimizeRoute('g-cook');
        expect(text()).not.toContain('reused its answer');
    });

    test('Stop while pricing draws no route', async () => {
        await open();
        let release;
        route.gate = new Promise((resolve) => (release = resolve));
        const pending = goalPlannerPanel.optimizeRoute('g-cook');
        await settled();
        expect(text()).toContain('Pricing every action of this skill');
        buttonNamed('Stop').click();
        release();
        await pending;
        expect(text()).toContain('Stopped — no route was drawn.');
        expect(text()).not.toContain('Route total');
    });

    test('closing the panel stops a search, and reopening says so', async () => {
        await open();
        let release;
        route.gate = new Promise((resolve) => (release = resolve));
        const pending = goalPlannerPanel.optimizeRoute('g-cook');
        await settled();
        goalPlannerPanel.hide();
        release();
        await pending;
        goalPlannerPanel.show();
        expect(text()).toContain('Stopped — no route was drawn.');
    });

    test('a newer press wins over a slower older one', async () => {
        await open();
        let release;
        route.gate = new Promise((resolve) => (release = resolve));
        const older = goalPlannerPanel.optimizeRoute('g-cook');
        await settled();
        route.gate = null;
        const olderRates = route.rates;
        route.rates = [cookingRate('Bake')];
        await goalPlannerPanel.optimizeRoute('g-cook');
        expect(text()).toContain('Bake: 1 → 10');
        route.rates = olderRates;
        release();
        await older;
        expect(text()).toContain('Bake: 1 → 10');
        expect(text()).not.toContain('Roast');
    });

    test('a character switch mid-pricing leaves nothing for the arriving character', async () => {
        await open();
        let release;
        route.gate = new Promise((resolve) => (release = resolve));
        const pending = goalPlannerPanel.optimizeRoute('g-cook');
        await settled();
        character.id = 'char2';
        goalPlannerPanel.disable();
        release();
        await pending;
        expect(goalPlannerPanel.routes.size).toBe(0);
        expect(goalPlannerPanel.routeCache.size).toBe(0);
    });

    test('no action that can be started says so', async () => {
        route.rates = [cookingRate('Roast', { requiredLevel: 5 })];
        await open();
        await goalPlannerPanel.optimizeRoute('g-cook');
        expect(text()).toContain('None of the actions can be started at level 1.');
    });

    test('an unaffordable route shows why under Within budget', async () => {
        route.rates = [cookingRate('Stew', { goldPerHour: -1e12 })];
        await open();
        await goalPlannerPanel.optimizeRoute('g-cook');
        buttonNamed('Within budget').click();
        expect(text()).toContain('No priced route keeps your coins above zero');
    });

    test('an unpriced action keeps the route cost unknown', async () => {
        route.rates = [cookingRate('Stew', { goldPerHour: null, goldKnown: false })];
        await open();
        await goalPlannerPanel.optimizeRoute('g-cook');
        expect(text()).toContain('its cost is unknown');
        buttonNamed('Cheapest').click();
        expect(text()).toContain('No route could be fully priced');
    });

    test('a goal already reached offers no route', async () => {
        plannerContext.value.skill = () => ({ level: 10, experience: 10_000 });
        await open();
        expect(buttonNamed('Optimize route')).toBeUndefined();
    });
});

describe('pricing again after the market-history cool-down', () => {
    // The pool that serves market volumes refuses requests for a while after a burst. A pricing taken then
    // counts those sales at full price and says so; the pool answers again by itself, so the panel asks again.
    const WAIT_MS = 5000;
    const MARGIN_MS = 1500;
    const coolingContext = () => ({ ...fixtureContext(), volumeRetryAt: Date.now() + WAIT_MS });

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    test('prices once more when the cool-down ends, and stops once the volumes are measured', async () => {
        plannerContext.onBuild = () => (plannerContext.builds === 1 ? coolingContext() : fixtureContext());
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();
        expect(plannerContext.builds).toBe(1);

        await vi.advanceTimersByTimeAsync(WAIT_MS + MARGIN_MS - 1);
        expect(plannerContext.builds).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(plannerContext.builds).toBe(2);

        // The second pricing measured everything: nothing further is scheduled
        await vi.advanceTimersByTimeAsync(60_000);
        expect(plannerContext.builds).toBe(2);
        expect(vi.getTimerCount()).toBe(0);
    });

    test('a pool that keeps refusing is asked twice more and then left to the warning and the button', async () => {
        plannerContext.onBuild = () => coolingContext();
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        await vi.advanceTimersByTimeAsync(10 * (WAIT_MS + MARGIN_MS));
        expect(plannerContext.builds).toBe(3);
        expect(vi.getTimerCount()).toBe(0);

        // A press starts the allowance again
        await goalPlannerPanel.refresh();
        expect(plannerContext.builds).toBe(4);
        await vi.advanceTimersByTimeAsync(10 * (WAIT_MS + MARGIN_MS));
        expect(plannerContext.builds).toBe(6);
    });

    test('a pricing that was not waiting on the pool schedules nothing', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        expect(goalPlannerPanel.context.volumeRetryAt).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
    });

    test('closing the panel cancels it', async () => {
        plannerContext.onBuild = () => coolingContext();
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();
        expect(vi.getTimerCount()).toBe(1);

        goalPlannerPanel.hide();
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(plannerContext.builds).toBe(1);
    });

    test('a different character logging in cancels it, and it never prices them', async () => {
        plannerContext.onBuild = () => coolingContext();
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        character.id = 'char2';
        await vi.advanceTimersByTimeAsync(60_000);
        expect(plannerContext.builds).toBe(1);
    });

    test('pooled history being turned off while it waits cancels it', async () => {
        const { default: config } = await import('../../core/config.js');
        plannerContext.onBuild = () => coolingContext();
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        const setting = vi.spyOn(config, 'getSetting').mockReturnValue(false);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(plannerContext.builds).toBe(1);
        setting.mockRestore();
    });

    test('the feature switching off cancels it', async () => {
        plannerContext.onBuild = () => coolingContext();
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        goalPlannerPanel.disable();
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(plannerContext.builds).toBe(1);
    });

    test('reopening the panel arms the pending re-pricing again', async () => {
        plannerContext.onBuild = () => coolingContext();
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();
        goalPlannerPanel.hide();
        expect(vi.getTimerCount()).toBe(0);

        goalPlannerPanel.show();
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(WAIT_MS + MARGIN_MS);
        expect(plannerContext.builds).toBe(2);
    });

    test('a replan on the old prices does not arm a pricing the pricing itself did not ask for', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        // A context left over from an earlier pricing, with the moment the pool was due carried on it
        goalPlannerPanel.context = coolingContext();
        await goalPlannerPanel.addGoal({ type: 'gold', amount: 900_000_000 });

        expect(plannerContext.builds).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    });

    test('adding goals while it waits keeps one timer, not one per replan', async () => {
        plannerContext.onBuild = () => coolingContext();
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        await goalPlannerPanel.addGoal({ type: 'gold', amount: 900_000_000 });
        await goalPlannerPanel.addGoal({ type: 'gold', amount: 950_000_000 });
        expect(vi.getTimerCount()).toBe(1);
    });

    test('a goal whose own lookups the pool refuses arms the wait, even on prices that had none', async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();
        expect(vi.getTimerCount()).toBe(0);

        plannerContext.asked = true;
        plannerContext.onPlan = (_options, context) => {
            context.volumeRetryAt = Date.now() + WAIT_MS;
        };
        await goalPlannerPanel.addGoal({ type: 'gold', amount: 900_000_000 });
        expect(vi.getTimerCount()).toBe(1);
    });

    test('a goal whose lookups all succeed does not drop the wait for the ones refused before', async () => {
        plannerContext.onBuild = () => coolingContext();
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        plannerContext.asked = true;
        plannerContext.onPlan = (_options, context) => {
            context.volumeRetryAt = null;
        };
        await goalPlannerPanel.addGoal({ type: 'gold', amount: 900_000_000 });
        expect(vi.getTimerCount()).toBe(1);
    });

    test('a retry whose pricing fails is reported on the panel and does not throw', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        plannerContext.onBuild = () => {
            if (plannerContext.builds === 1) return coolingContext();
            throw new Error('market down');
        };
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();

        await vi.advanceTimersByTimeAsync(WAIT_MS + MARGIN_MS);
        expect(plannerContext.builds).toBe(2);
        expect(text()).toContain('Pricing failed');
        vi.restoreAllMocks();
    });
});

describe('a full goal list', () => {
    const seedGoals = (count) => {
        store.data.goalPlannerGoals_char1 = Array.from({ length: count }, (_, index) => ({
            id: `g${index}`,
            type: 'gold',
            amount: 1_000_000 + index,
            createdAt: index,
        }));
    };
    const openForm = async () => {
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        goalPlannerPanel.formType = 'gold';
        goalPlannerPanel._render();
    };

    test('the press that finds no room says so under the form, keeps the form open and replans nothing', async () => {
        seedGoals(MAX_GOALS);
        await openForm();

        await goalPlannerPanel.addGoal({ type: 'gold', amount: 7_000_000_000 });

        expect(text()).toContain(
            `The goal list is full (${MAX_GOALS} goals, limit ${MAX_GOALS}). Remove one to make room.`
        );
        expect(text()).toContain('a goal you remove can come back from another device');
        expect(goalPlannerPanel.formType).toBe('gold');
        expect(goalPlannerPanel.goals).toHaveLength(MAX_GOALS);
        expect(plannerContext.builds).toBe(0);
        expect(store.data.goalPlannerGoals_char1).toHaveLength(MAX_GOALS);
    });

    test('a list a sync grew past the limit reports its real count', async () => {
        seedGoals(MAX_GOALS + 3);
        await openForm();

        await goalPlannerPanel.addGoal({ type: 'gold', amount: 7_000_000_000 });

        expect(text()).toContain(`(${MAX_GOALS + 3} goals, limit ${MAX_GOALS})`);
    });

    test('the full notice keeps what was typed in the form', async () => {
        seedGoals(MAX_GOALS);
        await openForm();
        const field = document.querySelector('#toolasha-goal-planner-panel [data-goal-add] input');
        field.value = '7B';

        await goalPlannerPanel.addGoal({ type: 'gold', amount: 7_000_000_000 });

        expect(text()).toContain('goal list is full');
        expect(document.querySelector('#toolasha-goal-planner-panel [data-goal-add] input').value).toBe('7B');
    });

    test('a refused press that loads a changed list replans it, keeping the notice and what was typed', async () => {
        seedGoals(MAX_GOALS - 1);
        await openForm();
        const buildsBefore = plannerContext.builds;
        const field = document.querySelector('#toolasha-goal-planner-panel [data-goal-add] input');
        field.value = '7B';
        // Another tab or a pull fills the list while this panel is open
        seedGoals(MAX_GOALS);

        await goalPlannerPanel.addGoal({ type: 'gold', amount: 7_000_000_000 });

        expect(goalPlannerPanel.goals).toHaveLength(MAX_GOALS);
        expect(plannerContext.builds).toBeGreaterThan(buildsBefore);
        expect(goalPlannerPanel.plans.map((plan) => plan.goalId)).toContain(`g${MAX_GOALS - 1}`);
        expect(text()).toContain('goal list is full');
        expect(goalPlannerPanel.formType).toBe('gold');
        expect(document.querySelector('#toolasha-goal-planner-panel [data-goal-add] input').value).toBe('7B');
        expect(store.data.goalPlannerGoals_char1).toHaveLength(MAX_GOALS);
    });

    test('a goal whose save failed is not reported as added: the notice says so and the form stays open', async () => {
        // A failed write stays asked for and folds into that key's next write, by design. Its own character
        // keeps it out of every other test's list.
        character.id = 'char-unsaved';
        await openForm();
        store.failWrites = true;
        try {
            const field = document.querySelector('#toolasha-goal-planner-panel [data-goal-add] input');
            field.value = '7B';

            await goalPlannerPanel.addGoal({ type: 'gold', amount: 7_000_000_000 });

            expect(text()).toContain('could not be saved');
            expect(goalPlannerPanel.formType).toBe('gold');
            expect(document.querySelector('#toolasha-goal-planner-panel [data-goal-add] input').value).toBe('7B');
            expect(store.data['goalPlannerGoals_char-unsaved']).toBeUndefined();
            // Still held and planned for this session, so the next save carries it
            expect(goalPlannerPanel.goals).toHaveLength(1);
        } finally {
            store.failWrites = false;
            _resetGoalsRecord();
        }
    });

    test('the press that takes the last place adds, closes the form and shows no warning', async () => {
        seedGoals(MAX_GOALS - 1);
        await openForm();

        await goalPlannerPanel.addGoal({ type: 'gold', amount: 7_000_000_000 });

        expect(text()).not.toContain('goal list is full');
        expect(goalPlannerPanel.formType).toBeNull();
        expect(goalPlannerPanel.goals).toHaveLength(MAX_GOALS);
    });

    test('removing a goal, or switching form, takes the warning away', async () => {
        seedGoals(MAX_GOALS);
        await openForm();
        await goalPlannerPanel.addGoal({ type: 'gold', amount: 7_000_000_000 });
        expect(text()).toContain('goal list is full');

        await goalPlannerPanel.removeGoal('g0');
        expect(text()).not.toContain('goal list is full');

        // Full again, then the form chip is pressed: the old warning must not outlive the form
        await goalPlannerPanel.addGoal({ type: 'gold', amount: 7_000_000_000 });
        goalPlannerPanel.formType = 'gold';
        await goalPlannerPanel.addGoal({ type: 'gold', amount: 8_000_000_000 });
        expect(text()).toContain('goal list is full');
        const chip = [...document.querySelectorAll('#toolasha-goal-planner-panel button')].find(
            (button) => button.textContent === 'Gold target'
        );
        chip.click();
        expect(goalPlannerPanel.formType).toBeNull();
        expect(text()).not.toContain('goal list is full');
    });

    test('a repeat of a goal already on a full list is not reported as full', async () => {
        seedGoals(MAX_GOALS);
        await openForm();

        await goalPlannerPanel.addGoal({ type: 'gold', amount: 1_000_000 });

        expect(text()).not.toContain('goal list is full');
    });
});

describe('the list follows the press, not the write', () => {
    const titles = () => goalPlannerPanel.goals.map((goal) => goal.id);
    const card = (title) =>
        [...goalPlannerPanel.bodyEl.children].find((element) => element.textContent.includes(title));
    const press = (element, label) =>
        [...element.querySelectorAll('button')].find((button) => button.textContent === label).click();
    const remove = (title) => press(card(title), '✕');
    const addGold = (amount) => {
        const chips = goalPlannerPanel.bodyEl.querySelector('[data-goal-add]');
        if (!goalPlannerPanel.formType) press(chips, 'Gold target');
        const form = goalPlannerPanel.bodyEl.querySelector('[data-goal-add]');
        form.querySelector('input').value = amount;
        press(form, 'Add');
    };
    /** Send every held write, and let what it wakes run */
    const send = async () => {
        for (let round = 0; round < 8; round += 1) {
            for (const release of store.held?.splice(0) ?? []) release();
            await vi.advanceTimersByTimeAsync(10);
        }
    };

    beforeEach(async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        _resetGoalsRecord();
        store.failWrites = false;
        goalPlannerPanel.show();
        await goalPlannerPanel.load();
        await goalPlannerPanel.refresh();
        store.held = [];
    });

    afterEach(async () => {
        store.failWrites = false;
        await send();
        store.held = null;
        vi.useRealTimers();
    });

    test('a removed goal is gone before anything is saved', async () => {
        remove('Observatory 8');

        expect(text()).not.toContain('Observatory 8');
        await send();
        expect(text()).not.toContain('Observatory 8');
        expect(store.data.goalPlannerGoals_char1.filter((goal) => goal.type === 'house')).toEqual([]);
    });

    test('an added goal is listed before anything is saved, and priced after', async () => {
        addGold('900000000');

        expect(text()).toContain('Have 900.0M coins');
        expect(text()).not.toContain('press Refresh');
        await send();
        expect(card('Have 900.0M coins').textContent).toContain('steps');
    });

    test('both show at once while a pricing runs, and its finish brings nothing back', async () => {
        store.held = null;
        const gate = Promise.withResolvers();
        plannerContext.onBuild = async () => {
            await gate.promise;
            return plannerContext.value;
        };
        const refreshing = goalPlannerPanel.refresh();
        store.held = [];

        remove('Observatory 8');
        addGold('900000000');

        expect(text()).not.toContain('Observatory 8');
        expect(text()).toContain('Have 900.0M coins');
        await send();
        expect(text()).not.toContain('Observatory 8');
        gate.resolve();
        await send();
        await refreshing;
        expect(text()).not.toContain('Observatory 8');
        expect(text()).toContain('Have 900.0M coins');
        expect(goalPlannerPanel.plans.map((plan) => plan.goalId)).toEqual(titles());
    });

    test('two quick removals both stick', async () => {
        remove('Observatory 8');
        remove('Enhancing 110');

        expect(text()).not.toContain('Observatory 8');
        expect(text()).not.toContain('Enhancing 110');
        await send();
        expect(titles().sort()).toEqual(['g-cape', 'g-gold']);
        const stored = store.data.goalPlannerGoals_char1.filter((goal) => goal.type);
        expect(stored.map((goal) => goal.id).sort()).toEqual(['g-cape', 'g-gold']);
    });

    test('two quick additions are both kept', async () => {
        addGold('900000000');
        addGold('800000000');

        expect(text()).toContain('Have 900.0M coins');
        expect(text()).toContain('Have 800.0M coins');
        await send();
        const amounts = store.data.goalPlannerGoals_char1.filter((goal) => goal.type === 'gold').map((g) => g.amount);
        expect(amounts.sort()).toEqual([500_000_000, 800_000_000, 900_000_000]);
        expect(goalPlannerPanel.goals).toHaveLength(6);
    });

    test('a removal waiting behind an add still happens when the planner is turned off', async () => {
        addGold('900000000');
        remove('900.0M');
        goalPlannerPanel.disable();
        await send();

        const amounts = store.data.goalPlannerGoals_char1.filter((goal) => goal.type === 'gold').map((g) => g.amount);
        expect(amounts).toEqual([500_000_000]);
        // Turned off: nothing it finishes may fill the panel again
        expect(goalPlannerPanel.goals).toEqual([]);
    });

    test('a planner turned back on mid-save lists what the save leaves', async () => {
        addGold('900000000');
        remove('900.0M');
        goalPlannerPanel.disable();
        const loading = goalPlannerPanel.load();
        await send();
        await loading;

        expect(titles().sort()).toEqual(['g-cape', 'g-enh', 'g-gold', 'g-obs']);
    });

    test('an edit waiting when the character changes is not made on the arriving list', async () => {
        addGold('900000000');
        addGold('800000000');
        goalPlannerPanel.disable();
        character.id = 'char2';
        await send();

        expect(store.data.goalPlannerGoals_char2).toBeUndefined();
        character.id = 'char1';
    });

    test('a removal that cannot be saved says so and stays off the list', async () => {
        store.failWrites = true;
        remove('Observatory 8');
        await send();

        expect(text()).toContain('removed but that could not be saved');
        expect(text()).not.toContain('Observatory 8');

        // The notice goes only once a later save has carried the failed removal with it
        store.failWrites = false;
        // Sent as made from here: this double does not fold a later write of a key over the one waiting
        store.held = null;
        remove('Enhancing 110');
        await send();
        expect(text()).not.toContain('could not be saved');
        const stored = store.data.goalPlannerGoals_char1.filter((goal) => goal.type);
        expect(stored.map((goal) => goal.id).sort()).toEqual(['g-cape', 'g-gold']);
    });

    test('an addition that cannot be saved says so under the reopened form', async () => {
        store.failWrites = true;
        addGold('900000000');
        await send();

        expect(text()).toContain('could not be saved');
        expect(text()).toContain('Have 900.0M coins');
        expect(goalPlannerPanel.formType).toBe('gold');
    });
});

describe('whose reservations a house room’s are', () => {
    test('every goal for that room, and no other', () => {
        goalPlannerPanel.goals = [
            { id: 'a', type: 'house', roomHrid: '/house_rooms/library', targetLevel: 4 },
            { id: 'b', type: 'house', roomHrid: '/house_rooms/garden', targetLevel: 4 },
            { id: 'c', type: 'skill', roomHrid: '/house_rooms/library' },
            { id: 'd', type: 'house', roomHrid: '/house_rooms/library', targetLevel: 8 },
        ];
        expect(goalPlannerPanel.houseClaimOwners('/house_rooms/library')).toEqual(['goal:a', 'goal:d']);
        goalPlannerPanel.goals = [];
        expect(goalPlannerPanel.houseClaimOwners('/house_rooms/library')).toEqual([]);
    });
});

describe('an enhancing goal’s claim', () => {
    test('records which item it is for, so the enhancing panel can tell', async () => {
        ledger.enabled = true;
        const run = (done) => ({ kind: 'enhance', done, details: { itemHrid: '/items/cape' } });
        const log = { kind: 'acquire', done: false, details: { materials: [{ itemHrid: '/items/log', count: 2 }] } };
        goalPlannerPanel.plans = [
            { goalId: 'a', title: 'x', goal: { id: 'a' }, steps: [log, run(false)] },
            { goalId: 'b', title: 'y', goal: { id: 'b' }, steps: [log, run(true)] },
        ];
        ledger.reserved = [];
        await goalPlannerPanel._recordReservations(() => false);
        expect(ledger.reserved.map((claim) => claim.enhances)).toEqual(['/items/cape', undefined]);
        goalPlannerPanel.plans = [];
        ledger.enabled = false;
    });
});

describe('goal claims are let go without a pricing', () => {
    const house = (id, targetLevel) => ({ id, type: 'house', roomHrid: '/house_rooms/library', targetLevel });
    const plan = (goal) => ({
        goalId: goal.id,
        goal,
        title: goal.id,
        steps: [{ id: 'm', kind: 'acquire', details: { materials: [{ itemHrid: '/items/log', count: 3 }] } }],
    });

    test('loading lets go the claims of goals reached or gone, and puts back a missing one', async () => {
        ledger.enabled = true;
        const open = house('open', 8);
        const reached = { id: 'reached', type: 'skill', skillHrid: '/skills/enhancing', targetLevel: 50 };
        const cape = { id: 'cape', type: 'equipment', itemHrid: '/items/cape', enhancementLevel: 5 };
        store.data.goalPlannerGoals_char1 = [open, cape, reached];
        store.data.goalPlannerSnapshot_char1 = { plans: [plan(open), plan(cape)], computedAt: 1 };
        goalPlannerPanel.goals = [];
        ledger.swept = [];
        ledger.reserved = [];
        await goalPlannerPanel.initialize();
        expect(ledger.swept.at(-1).live).toContain('goal:open');
        expect(ledger.swept.at(-1).live).not.toContain('goal:reached');
        expect(ledger.reserved.map((claim) => claim.ownerId)).toContain('goal:open');
        ledger.enabled = false;
    });

    test('turning the planner off lets every goal claim go; a character switch does not', () => {
        ledger.swept = [];
        goalPlannerPanel.disable();
        expect(ledger.swept).toEqual([]);
        ledger.plannerOff = true;
        goalPlannerPanel.disable();
        ledger.plannerOff = false;
        expect(ledger.swept).toEqual([{ prefix: 'goal:', live: [] }]);
    });

    test('removing a goal before anything is priced lets its claim go', async () => {
        store.data.goalPlannerGoals_char1 = [house('a', 8), house('b', 8)];
        await goalPlannerPanel.initialize();
        goalPlannerPanel.context = null;
        ledger.swept = [];
        await goalPlannerPanel.removeGoal('a');
        expect(ledger.swept.at(-1).live).toEqual(['goal:b']);
    });

    test('a house or piece counts as reached only at the asked level or above', async () => {
        const cape = (id, enhancementLevel) => ({
            id,
            type: 'equipment',
            itemHrid: '/items/sinister_cape',
            enhancementLevel,
        });
        const row = (enhancementLevel, itemLocationHrid = '/item_locations/inventory', count = 1) => ({
            itemHrid: '/items/sinister_cape',
            enhancementLevel,
            itemLocationHrid,
            count,
        });
        character.rooms = { '/house_rooms/library': 6 };
        character.items = [
            row(7, '/item_locations/back'),
            row(10, '/item_locations/market_listing'),
            row(10, undefined, 0),
        ];
        store.data.goalPlannerGoals_char1 = [
            house('room-done', 6),
            house('room-open', 7),
            cape('cape-done', 7),
            cape('cape-open', 8),
        ];
        try {
            ledger.swept = [];
            await goalPlannerPanel.initialize();
            expect(ledger.swept.at(-1).live).toEqual(['goal:room-open', 'goal:cape-open']);
        } finally {
            character.rooms = undefined;
            character.items = undefined;
        }
    });

    const shared = (id, targetLevel, count) => ({
        ...plan(house(id, targetLevel)),
        steps: [{ id: 'm', kind: 'acquire', details: { materials: [{ itemHrid: '/items/log', count }] } }],
    });

    test('removing before a pricing claims only for the goal taking over the shared claim', async () => {
        const other = { id: 'other', type: 'skill', skillHrid: '/skills/enhancing', targetLevel: 99 };
        store.data.goalPlannerGoals_char1 = [house('a', 8), house('b', 7), other];
        store.data.goalPlannerSnapshot_char1 = {
            plans: [shared('a', 8, 30), shared('b', 7, 10), plan(other)],
            computedAt: 1,
        };
        goalPlannerPanel.goals = [];
        ledger.enabled = true;
        await goalPlannerPanel.initialize();
        goalPlannerPanel.context = null;
        ledger.asked = [];
        await goalPlannerPanel.removeGoal('a');
        ledger.enabled = false;
        expect(ledger.asked).toEqual([{ owners: ['goal:b'], missingOnly: true, evenReleased: true }]);
    });

    test('turning the planner off and on claims again, a plain load does not override releases', async () => {
        store.data.goalPlannerGoals_char1 = [house('a', 8)];
        store.data.goalPlannerSnapshot_char1 = { plans: [plan(house('a', 8))], computedAt: 1 };
        goalPlannerPanel.goals = [];
        ledger.enabled = true;
        await goalPlannerPanel.initialize();
        ledger.plannerOff = true;
        goalPlannerPanel.disable();
        ledger.plannerOff = false;
        ledger.asked = [];
        await goalPlannerPanel.initialize();
        goalPlannerPanel.disable();
        await goalPlannerPanel.initialize();
        ledger.enabled = false;
        expect(ledger.asked.map((call) => call.evenReleased)).toEqual([true, false]);
    });

    test('a goal reached while the game runs lets its claim go then', async () => {
        character.rooms = { '/house_rooms/library': 6 };
        store.data.goalPlannerGoals_char1 = [house('a', 7), house('done', 6)];
        try {
            await goalPlannerPanel.initialize();
            ledger.released = [];
            character.listeners.get('house_rooms_updated')();
            expect(ledger.released).toEqual([]);
            character.rooms = { '/house_rooms/library': 7 };
            character.listeners.get('house_rooms_updated')();
            character.listeners.get('items_updated')();
            expect(ledger.released).toEqual(['goal:a']);
        } finally {
            character.rooms = undefined;
        }
    });
});

describe('the roadmap switch', () => {
    const view = () => goalPlannerPanel.panel.querySelector('[data-roadmap]');
    const chip = (name) => goalPlannerPanel.panel.querySelector(`[data-view="${name}"]`);
    let commands;
    const command = () => commands().find((entry) => entry.name === 'Roadmap');

    beforeEach(async () => {
        commands = (await import('../../utils/command-registry.js')).registeredCommands;
        goalPlannerPanel.disable();
        roadmap.made = 0;
        roadmap.destroyed = 0;
    });
    afterEach(() => goalPlannerPanel.disable());

    test('the switch shows one view at a time and makes the roadmap once', () => {
        goalPlannerPanel.show();
        expect(roadmap.made).toBe(0);
        expect(view().style.display).toBe('none');

        chip('roadmap').click();
        expect(view().style.display).toBe('');
        expect(goalPlannerPanel.bodyEl.style.display).toBe('none');
        expect(goalPlannerPanel.statusEl.style.display).toBe('none');
        chip('goals').click();
        chip('roadmap').click();
        expect(roadmap.made).toBe(1);
        expect(roadmap.destroyed).toBe(0);
    });

    test('closing the panel drops the roadmap, and it opens on the goals again', () => {
        goalPlannerPanel.show();
        chip('roadmap').click();
        goalPlannerPanel.hide();
        expect(roadmap.destroyed).toBe(1);
        goalPlannerPanel.show();
        expect(view().style.display).toBe('none');
        expect(goalPlannerPanel.bodyEl.style.display).toBe('');
    });

    test('Ctrl+K opens the roadmap; turning the planner off drops it, and on again offers it again', async () => {
        await goalPlannerPanel.initialize();
        expect(command().row).toEqual(['goalNextStep']);
        command().run();
        expect(view().style.display).toBe('');
        expect(roadmap.made).toBe(1);

        goalPlannerPanel.disable();
        expect(roadmap.destroyed).toBe(1);
        expect(command()).toBeUndefined();

        await goalPlannerPanel.initialize();
        command().run();
        expect(roadmap.made).toBe(2);
        command().run();
        expect(goalPlannerPanel.panel).toBeNull();
    });
});
