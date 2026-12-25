/** @vitest-environment happy-dom */
/* global process */

/**
 * The task statistics panel's arithmetic.
 *
 * Two figures in here were wrong in ways that read as confident:
 *
 * - The seven-day reward value used task claim counts as Task Points, even
 *   though the game awards one Task Point per task token rewarded.
 * - A task whose action could not be priced arrived as `totalValue: null` (from
 *   gathering) or `totalProfit: null` (from production), and a `||` chain turned
 *   both into 0 — drawn green as a break-even and summed into the totals, while
 *   the N/A rendering that existed for exactly this case never fired.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    quests: [],
    characterInfo: null,
    forecastInput: null,
    forecastResult: {},
    valuation: { tokenValue: 2000, giftPerTaskPoint: 10000, error: null },
    /** Per action hrid: what calculateTaskProfit hands back as `action` */
    actionProfits: {},
    completions: null,
    rerollHistory: [],
    /** Every claim the completion tracker has, for the per-type payout card */
    claimLog: [],
    /** itemHrid → coins per unit after tax; anything absent is unpriced */
    itemPrices: {},
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => {},
        COLOR_TEXT_PRIMARY: '#fff',
        COLOR_TEXT_SECONDARY: '#888',
        COLOR_ACCENT: '#0af',
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
        COLOR_ESSENCE: '#a0f',
        COLOR_GOLD: '#fa0',
    },
}));

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../api/marketplace.js', () => ({ default: {} }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        get characterQuests() {
            return game.quests;
        },
        get characterData() {
            return { characterInfo: game.characterInfo };
        },
        on: () => {},
        off: () => {},
        getInitClientData: () => ({
            actionDetailMap: {
                '/actions/foraging/egg': { name: 'Egg', type: '/action_types/foraging' },
                '/actions/cooking/stew': { name: 'Stew', type: '/action_types/cooking' },
            },
            combatMonsterDetailMap: {},
        }),
    },
}));

// Mocked outright rather than through importOriginal: the real module pulls in
// the market and enhancement stack, which is not what this panel is being
// tested for. The producer's Task Point arithmetic is exercised directly in
// task-profit-calculator.test.js; this factory keeps the panel's wiring local.
vi.mock('./task-profit-calculator.js', () => ({
    // Exercise the "≥" wiring without duplicating the real module's own
    // rounding/pluralisation — that belongs to its test file.
    formatTokenFigure: (value, tokenData) =>
        `${tokenData?.isPartial ? '≥ ' : ''}${tokenData?.isEstimated ? '~' : ''}${Math.round(value)}`,
    valueTaskRewards: (tokenData, { coins = 0, tokens = 0 } = {}) => {
        if (!tokenData || tokenData.error || !Number.isFinite(tokenData.tokenValue)) return null;
        const giftPerTaskPoint = Number.isFinite(tokenData.giftPerTaskPoint) ? tokenData.giftPerTaskPoint : 0;
        return coins + tokens * tokenData.tokenValue + tokens * giftPerTaskPoint;
    },
    calculateTaskTokenValue: () => game.valuation,
    calculateTaskRewardValue: (coins, tokens) =>
        game.valuation.error
            ? { coins, taskTokens: 0, purpleGift: 0, total: coins, breakdown: {}, error: game.valuation.error }
            : {
                  coins,
                  taskTokens: tokens * game.valuation.tokenValue,
                  purpleGift: tokens * game.valuation.giftPerTaskPoint,
                  total: coins + tokens * game.valuation.tokenValue + tokens * game.valuation.giftPerTaskPoint,
                  breakdown: {},
                  error: null,
              },
    calculateTaskProfit: async (taskData) => ({ action: game.actionProfits[taskData.description] ?? null }),
    getCowbellValue: () => 200000,
    // Null, not zero, for an item nothing can price — the payout card has to be
    // able to leave those out rather than average them in as worthless
    valueOfRewardItem: (itemHrid) => game.itemPrices[itemHrid] ?? null,
}));

vi.mock('./task-profit-display.js', () => ({
    calculateTaskCompletionSeconds: () => 3600,
}));

vi.mock('./task-completion-tracker.js', () => ({
    default: {
        summary: async () => game.completions,
        getCompletions: async () => game.claimLog,
        initialize: () => {},
    },
}));

vi.mock('./task-reroll-tracker.js', () => ({
    default: {
        taskRerollData: new Map(),
        loadHistory: async () => game.rerollHistory,
        calculateGoldSpent: () => 0,
        calculateCowbellSpent: () => 0,
    },
}));

vi.mock('./task-slot-forecast.js', async (importOriginal) => ({
    ...(await importOriginal()),
    forecastTaskSlots: (input) => {
        game.forecastInput = input;
        return game.forecastResult;
    },
}));

const { default: taskStatistics } = await import('./task-statistics.js');

/**
 * A random task in progress.
 * @param {Object} fields - Overrides
 * @returns {Object} A quest
 */
function task({ coins = 0, tokens = 0, actionHrid = null, ...rest } = {}) {
    return {
        id: rest.id ?? Math.random(),
        category: '/quest_category/random_task',
        status: '/quest_status/in_progress',
        type: actionHrid ? '/quest_type/action' : '/quest_type/monster',
        actionHrid: actionHrid || '',
        goalCount: 100,
        currentCount: 0,
        itemRewardsJSON: JSON.stringify([
            { itemHrid: '/items/coin', count: coins },
            { itemHrid: '/items/task_token', count: tokens },
        ]),
        ...rest,
    };
}

beforeEach(() => {
    game.quests = [];
    game.characterInfo = null;
    game.forecastInput = null;
    game.forecastResult = {};
    game.valuation = { tokenValue: 2000, giftPerTaskPoint: 10000, error: null };
    game.actionProfits = {};
    game.completions = null;
    game.rerollHistory = [];
    game.claimLog = [];
    game.itemPrices = {};
});

describe('task slot occupancy', () => {
    test('a completed unclaimed task occupies a slot but is not an unfinished task', () => {
        game.characterInfo = { unreadTaskCount: 0, taskSlotCap: 48 };
        game.quests = Array.from({ length: 47 }, (_, id) => task({ id }));
        game.quests.push(task({ id: 48, status: '/quest_status/completed', currentCount: 73, goalCount: 73 }));

        expect(taskStatistics.getActiveTasks()).toHaveLength(47);
        expect(taskStatistics.calculateSlotStatus()).toEqual({ used: 48, total: 48, unread: 0, active: 48 });

        game.forecastResult = {
            ok: true,
            wastesAt: 1,
            msUntilWaste: 1,
            slotCap: 48,
            cooldownHours: 8,
            usedSlots: 48,
            freeSlots: 0,
        };
        taskStatistics.calculateOverflowTime();
        expect(game.forecastInput.activeTaskCount).toBe(48);
    });

    test('a full board labels the countdown as the first task wasted', () => {
        const msUntilWaste = 2 * 3_600_000 + 21 * 60_000 + 48_000;
        game.characterInfo = { unreadTaskCount: 0, taskSlotCap: 48 };
        game.quests = Array.from({ length: 48 }, (_, id) => task({ id }));
        game.forecastResult = {
            ok: true,
            wastesAt: Date.now() + msUntilWaste,
            msUntilWaste,
            slotCap: 48,
            cooldownHours: 3,
            usedSlots: 48,
            freeSlots: 0,
        };

        const overflow = taskStatistics.calculateOverflowTime();
        const section = taskStatistics.createOverflowSection(overflow, '#fff');

        expect(section.textContent).toContain('48 / 48');
        expect(section.textContent).toContain('First task wasted in');
        expect(section.textContent).toContain('2h 21m 48s');
        expect(section.textContent).toContain('First task wasted at');
        expect(section.textContent).not.toContain('Full in');
        expect(section.textContent).not.toContain('Full at');
    });
});

describe('a finished task waiting to be claimed', () => {
    const done = (fields) => task({ status: '/quest_status/completed', currentCount: 100, ...fields });

    test('its reward counts, and it owes no action profit or time', async () => {
        game.quests = [
            task({ id: 1, coins: 1000, tokens: 2, actionHrid: '/actions/foraging/egg' }),
            done({ id: 2, coins: 5000, tokens: 4, actionHrid: '/actions/cooking/stew', coinRerollCount: 1 }),
            done({ id: 3, coins: 300, tokens: 3 }),
            task({ id: 4, coins: 9999, tokens: 9, status: '/quest_status/claimed' }),
        ];
        game.actionProfits['Foraging - Egg'] = { totalValue: 700, hasMissingPrices: false };
        // Nothing can price the finished one's action, which must not make the total a floor
        game.actionProfits['Cooking - Stew'] = { totalProfit: null, hasMissingPrices: true };
        const spend = vi.spyOn(taskStatistics, 'calculateRerollSpend');

        const rewards = await taskStatistics.calculateRewardsSummary();

        expect(rewards.totalCoins).toBe(6300);
        expect(rewards.totalTokens).toBe(9);
        expect(rewards.taskDetails.map((detail) => detail.actionProfit)).toEqual([700, 0, null]);
        expect(rewards.taskDetails.map((detail) => detail.completionSeconds)).toEqual([3600, 0, null]);
        expect(rewards.totalActionProfit).toBe(700);
        expect(rewards.unpricedActionTasks).toBe(0);
        expect(spend.mock.calls[0][0].map((quest) => quest.id)).toEqual([1, 2, 3]);
        spend.mockRestore();
    });
});

describe("Purple's Gift across a week of claims", () => {
    test('the gift is prorated per rewarded token, independent of claim grouping', async () => {
        // 10 tasks claimed, paying 40 tokens and 500,000 coins between them
        game.completions = {
            rates: {
                week: { completions: 10, tokens: 40, coins: 500000, spanMs: 3600000 },
                session: null,
            },
            recent: [],
        };

        const result = await taskStatistics.calculateCompletions(0);

        // 500,000 + 40 × 2,000 + 40 Task Points × 10,000
        expect(result.rewardValue).toBe(500000 + 40 * 2000 + 40 * 10000);
    });

    test('an unpriceable token leaves the reward value null rather than zero', async () => {
        game.valuation = { tokenValue: null, giftPerTaskPoint: null, error: 'Market data not loaded' };
        game.completions = {
            rates: { week: { completions: 3, tokens: 6, coins: 1000, spanMs: 1000 }, session: null },
            recent: [],
        };

        const result = await taskStatistics.calculateCompletions(0);

        expect(result.rewardValue).toBe(null);
        expect(result.netValue).toBe(null);
    });
});

describe('an action sold at a price guessed from its crafting cost', () => {
    const board = async (quantity) => {
        game.quests = [
            task({ id: 1, coins: 100, tokens: 1, actionHrid: '/actions/foraging/egg' }),
            task({ id: 2, coins: 100, tokens: 1, actionHrid: '/actions/cooking/stew' }),
        ];
        game.actionProfits['Foraging - Egg'] = { totalValue: 700, hasMissingPrices: false };
        game.actionProfits['Cooking - Stew'] = {
            totalProfit: 300,
            hasMissingPrices: false,
            outputPriceEstimated: true,
            breakdown: { quantity },
        };
        const rewards = await taskStatistics.calculateRewardsSummary();
        rewards.rerollSpend = { gold: 1000, cowbells: 0, cowbellValue: 0, totalValue: 1000 };
        const rows = [...taskStatistics.createActionProfitSection(rewards).children].map((row) => row.textContent);
        return (label) => rows.find((text) => text.startsWith(label));
    };

    test('its row and every sum holding it carry the mark, the firm row does not', async () => {
        const row = await board(5);

        expect(row('Total Action Profit')).toContain('⚠');
        expect(row('Combined Total')).toContain('⚠');
        expect(row('Net of Rerolls')).toContain('⚠');
        expect(row('Stew')).toContain('⚠');
        expect(row('Egg')).not.toContain('⚠');
    });

    test('nothing left to make leaves nothing guessed', async () => {
        const row = await board(0);

        expect(row('Total Action Profit')).not.toContain('⚠');
        expect(row('Stew')).not.toContain('⚠');
    });
});

describe('an action nobody can price', () => {
    test('a token valuation failure cannot turn a board total into its coins alone', async () => {
        game.valuation = { tokenValue: null, giftPerTaskPoint: null, error: 'Market data not loaded' };
        game.quests = [task({ id: 1, coins: 5000, tokens: 4, actionHrid: '/actions/foraging/egg' })];
        game.actionProfits['Foraging - Egg'] = { totalValue: 30000, hasMissingPrices: false };

        const rewards = await taskStatistics.calculateRewardsSummary();
        rewards.rerollSpend = { gold: 1000, cowbells: 0, cowbellValue: 200000, totalValue: 1000 };
        const section = taskStatistics.createActionProfitSection(rewards);

        expect(rewards.rewardValue.total).toBe(5000); // fallback still records the known coins
        expect(rewards.combinedTotal).toBe(null);
        expect(rewards.netTotal).toBe(null);
        expect(section.textContent).toContain('Combined TotalN/A (token value unavailable)');
        expect(section.textContent).toContain('Net of RerollsN/A (token value unavailable)');
    });

    test('gathering’s null total stays null instead of becoming a break-even zero', async () => {
        game.quests = [task({ id: 1, actionHrid: '/actions/foraging/egg' })];
        game.actionProfits['Foraging - Egg'] = { totalValue: null, hasMissingPrices: true };

        const rewards = await taskStatistics.calculateRewardsSummary();

        expect(rewards.taskDetails[0].actionProfit).toBe(null);
        expect(rewards.totalActionProfit).toBe(null);
        expect(rewards.unpricedActionTasks).toBe(1);
    });

    test('production’s null total, on its own key, does the same', async () => {
        game.quests = [task({ id: 1, actionHrid: '/actions/cooking/stew' })];
        game.actionProfits['Cooking - Stew'] = { totalProfit: null, hasMissingPrices: true };

        const rewards = await taskStatistics.calculateRewardsSummary();

        expect(rewards.taskDetails[0].actionProfit).toBe(null);
        expect(rewards.unpricedActionTasks).toBe(1);
    });

    test('a real zero is still a zero', async () => {
        game.quests = [task({ id: 1, actionHrid: '/actions/foraging/egg' })];
        game.actionProfits['Foraging - Egg'] = { totalValue: 0, hasMissingPrices: false };

        const rewards = await taskStatistics.calculateRewardsSummary();

        expect(rewards.taskDetails[0].actionProfit).toBe(0);
        expect(rewards.unpricedActionTasks).toBe(0);
    });

    test('an unpriced task is left out of the total rather than counted as nothing', async () => {
        game.quests = [
            task({ id: 1, actionHrid: '/actions/foraging/egg' }),
            task({ id: 2, actionHrid: '/actions/cooking/stew' }),
        ];
        game.actionProfits['Foraging - Egg'] = { totalValue: 30000, hasMissingPrices: false };
        game.actionProfits['Cooking - Stew'] = { totalProfit: null, hasMissingPrices: true };

        const rewards = await taskStatistics.calculateRewardsSummary();

        expect(rewards.totalActionProfit).toBe(30000);
        expect(rewards.unpricedActionTasks).toBe(1);
    });

    test('a combat task is not an unpriced one — it has no action to price', async () => {
        game.quests = [task({ id: 1, monsterHrid: '/monsters/cow' })];

        const rewards = await taskStatistics.calculateRewardsSummary();

        expect(rewards.unpricedActionTasks).toBe(0);
    });

    test('the totals are drawn as the floor they are, and the per-task row as N/A', async () => {
        game.quests = [
            task({ id: 1, coins: 1000, tokens: 1, actionHrid: '/actions/foraging/egg' }),
            task({ id: 2, coins: 1000, tokens: 1, actionHrid: '/actions/cooking/stew' }),
        ];
        game.actionProfits['Foraging - Egg'] = { totalValue: 30000, hasMissingPrices: false };
        game.actionProfits['Cooking - Stew'] = { totalProfit: null, hasMissingPrices: true };

        const rewards = await taskStatistics.calculateRewardsSummary();
        const section = taskStatistics.createActionProfitSection(rewards);

        expect(section.textContent).toContain('N/A');
        expect(section.textContent).toContain('≥');
        expect(section.textContent).toContain('1 unpriced');
    });

    test('a fully priced board carries no floor marker', async () => {
        game.quests = [task({ id: 1, coins: 1000, tokens: 1, actionHrid: '/actions/foraging/egg' })];
        game.actionProfits['Foraging - Egg'] = { totalValue: 30000, hasMissingPrices: false };

        const rewards = await taskStatistics.calculateRewardsSummary();
        const section = taskStatistics.createActionProfitSection(rewards);

        expect(section.textContent).not.toContain('≥');
        expect(section.textContent).not.toContain('unpriced');
    });

    test('a partially priced task token makes the combined total a floor too', async () => {
        game.valuation = { tokenValue: 2000, giftPerTaskPoint: 10000, isPartial: true, partialDrops: 1, error: null };
        game.quests = [task({ id: 1, coins: 1000, tokens: 1, actionHrid: '/actions/foraging/egg' })];
        game.actionProfits['Foraging - Egg'] = { totalValue: 30000, hasMissingPrices: false };

        const rewards = await taskStatistics.calculateRewardsSummary();
        rewards.rerollSpend = { gold: 1000, cowbells: 0, cowbellValue: 200000, totalValue: 1000 };
        rewards.netTotal = rewards.combinedTotal - rewards.rerollSpend.totalValue;
        const section = taskStatistics.createActionProfitSection(rewards);

        expect(section.textContent).toContain('Combined Total≥');
        expect(section.textContent).toContain('Net of Rerolls≥');
    });

    test('a token resting on value-map prices marks every total it enters, and none it does not', async () => {
        game.valuation = { tokenValue: 2000, giftPerTaskPoint: 10000, giftIsEstimated: true, error: null };
        game.actionProfits['Foraging - Egg'] = { totalValue: 30000, hasMissingPrices: false };
        const draw = async (tokens) => {
            game.quests = [task({ id: 1, coins: 1000, tokens, actionHrid: '/actions/foraging/egg' })];
            const rewards = await taskStatistics.calculateRewardsSummary();
            rewards.rerollSpend = { gold: 1000, cowbells: 0, cowbellValue: 200000, totalValue: 1000 };
            rewards.netTotal = rewards.combinedTotal - rewards.rerollSpend.totalValue;
            return (
                taskStatistics.createActionProfitSection(rewards).textContent +
                taskStatistics.createRewardsSection(rewards, '#fff').textContent
            );
        };

        const text = await draw(1);
        for (const label of ['Combined Total', 'Net of Rerolls', "Purple's Gift", 'Total Reward Value']) {
            expect(text).toContain(`${label}~`);
        }
        // The shop line itself is priced from the book
        expect(text).toContain('Tokens Value2000');
        expect(await draw(0)).not.toContain('~');
    });

    test('a partial Task Shop line does not float a board with no tokens on it', async () => {
        // The shop's best line is a partial chest, but this board claimed no
        // tokens at all — the partial line never enters the combined total
        game.valuation = { tokenValue: 2000, giftPerTaskPoint: 10000, isPartial: true, partialDrops: 1, error: null };
        game.quests = [task({ id: 1, coins: 1000, tokens: 0, actionHrid: '/actions/foraging/egg' })];
        game.actionProfits['Foraging - Egg'] = { totalValue: 30000, hasMissingPrices: false };

        const rewards = await taskStatistics.calculateRewardsSummary();
        rewards.rerollSpend = { gold: 0, cowbells: 0, cowbellValue: 200000, totalValue: 0 };
        const section = taskStatistics.createActionProfitSection(rewards);

        expect(section.textContent).not.toContain('Combined Total≥');
        expect(section.textContent).not.toContain('unpriced');
    });

    test("an unpriced Purple's Gift floors the combined total when Task Points are earned", async () => {
        game.valuation = {
            tokenValue: 2000,
            giftPerTaskPoint: 0,
            giftIsPartial: true,
            giftPartialDrops: 1,
            error: null,
        };
        game.quests = [task({ id: 1, coins: 1000, tokens: 1, actionHrid: '/actions/foraging/egg' })];
        game.actionProfits['Foraging - Egg'] = { totalValue: 30000, hasMissingPrices: false };

        const rewards = await taskStatistics.calculateRewardsSummary();
        rewards.rerollSpend = { gold: 0, cowbells: 0, cowbellValue: 200000, totalValue: 0 };
        const section = taskStatistics.createActionProfitSection(rewards);

        // The "≥" must carry a reason — never a bare bound with nothing named
        expect(section.textContent).toContain('Combined Total≥');
        expect(section.textContent).toContain('1 unpriced');
    });

    test('an unpriced Gift cannot make a board with no rewarded tokens partial', async () => {
        game.valuation = {
            tokenValue: 2000,
            giftPerTaskPoint: 0,
            giftIsPartial: true,
            giftPartialDrops: 1,
            error: null,
        };
        game.quests = [task({ id: 1, coins: 1000, tokens: 0, actionHrid: '/actions/foraging/egg' })];
        game.actionProfits['Foraging - Egg'] = { totalValue: 30000, hasMissingPrices: false };

        const rewards = await taskStatistics.calculateRewardsSummary();
        const section = taskStatistics.createActionProfitSection(rewards);

        expect(section.textContent).not.toContain('Combined Total≥');
        expect(section.textContent).not.toContain('1 unpriced');
    });
});

describe('the Expected Rewards section', () => {
    test("an unpriced Purple's Gift is marked a floor when tokens earn Task Points", async () => {
        game.valuation = {
            tokenValue: 2000,
            giftPerTaskPoint: 0,
            giftIsPartial: true,
            giftPartialDrops: 1,
            error: null,
        };
        game.quests = [task({ id: 1, coins: 1000, tokens: 1, actionHrid: '/actions/foraging/egg' })];

        const rewards = await taskStatistics.calculateRewardsSummary();
        const section = taskStatistics.createRewardsSection(rewards, '#fff');

        expect(section.textContent).toContain("Purple's Gift≥");
    });

    test('a fully priced gift carries no floor marker on its own row', async () => {
        game.quests = [task({ id: 1, coins: 1000, tokens: 0, actionHrid: '/actions/foraging/egg' })];

        const rewards = await taskStatistics.calculateRewardsSummary();
        const section = taskStatistics.createRewardsSection(rewards, '#fff');

        expect(section.textContent).not.toContain("Purple's Gift≥");
    });

    test('a partial shop line does not float the tokens-received row when none were received', async () => {
        game.valuation = { tokenValue: 2000, giftPerTaskPoint: 10000, isPartial: true, partialDrops: 1, error: null };
        game.quests = [task({ id: 1, coins: 1000, tokens: 0, actionHrid: '/actions/foraging/egg' })];

        const rewards = await taskStatistics.calculateRewardsSummary();
        const section = taskStatistics.createRewardsSection(rewards, '#fff');

        // The per-token figure is still shown as a floor — that row is not about
        // how many were received — but the received-tokens row is exactly 0
        expect(section.textContent).toContain('Token Value≥');
        expect(section.textContent).not.toContain('Tokens Value≥');
    });
});

describe('the realized-payout-by-type card', () => {
    beforeEach(() => {
        // The card is reached through calculateAllStatistics, which also builds
        // the seven-day section; give that one something valid so its own
        // failure path is not what these tests are watching
        game.completions = {
            rates: { week: { completions: 0, tokens: 0, coins: 0, spanMs: 0 }, session: null },
            recent: [],
        };
    });

    /**
     * `n` claims in one category.
     * @param {Object} params - Inputs
     * @param {string} params.category - Category slug
     * @param {number} params.n - How many
     * @param {number} params.coins - Coins per claim
     * @param {number} [params.startId] - First quest id
     * @param {Array<Object>} [params.items] - Item rewards on each claim
     * @returns {Array<Object>} Completion entries
     */
    function claims({ category, n, coins, startId = 1, items = [], tokens = 1 }) {
        return Array.from({ length: n }, (_, index) => ({
            questId: startId + index,
            name: 'Task',
            category,
            taskHrid: '/actions/foraging/egg',
            tokens,
            coins,
            items,
            goalCount: 100,
            progressMet: true,
            completedAt: 1_700_000_000_000,
        }));
    }

    /** The rendered text of the payout card, or '' when it was not drawn. */
    function cardText(stats) {
        const section = taskStatistics.createTypePayoutSection(stats.payouts, '#fff');
        return section.textContent;
    }

    test('the card is built rather than silently dropped when there are claims', async () => {
        game.claimLog = claims({ category: 'combat', n: 6, coins: 1000 });
        const stats = await taskStatistics.calculateAllStatistics();

        expect(stats.payouts).not.toBeNull();
        expect(stats.payouts.rows).toHaveLength(1);
        const text = cardText(stats);
        expect(text).toContain('Combat');
        expect(text).not.toContain('undefined');
        expect(text).not.toContain('NaN');
    });

    test('no claims at all leaves the card off entirely rather than drawing an empty one', async () => {
        game.claimLog = [];
        const stats = await taskStatistics.calculateAllStatistics();
        expect(stats.payouts).toBeNull();
    });

    test('prices item rewards at today’s post-tax price and says so on the card', async () => {
        game.itemPrices = { '/items/cheese': 300 };
        game.claimLog = claims({
            category: 'combat',
            n: 6,
            coins: 0,
            items: [{ itemHrid: '/items/cheese', count: 2 }],
        });

        const stats = await taskStatistics.calculateAllStatistics();
        // 0 coins + 1 token x 2000 + 1 gift x 10000 + 2 x 300 items
        expect(stats.payouts.rows[0].medianPayout).toBe(12600);
        expect(cardText(stats)).toContain('today');
    });

    test('excludes an unpriced reward and reports the count instead of valuing it at zero', async () => {
        game.itemPrices = {};
        game.claimLog = claims({
            category: 'combat',
            n: 6,
            coins: 0,
            items: [{ itemHrid: '/items/mystery', count: 5 }],
        });

        const stats = await taskStatistics.calculateAllStatistics();
        expect(stats.payouts.rows[0].medianPayout).toBe(12000);
        expect(stats.payouts.unpricedStacks).toBe(6);
        expect(cardText(stats)).toContain('excluded');
    });

    test('gates a thin category out of the ranking but still names its claim count', async () => {
        game.claimLog = [
            ...claims({ category: 'combat', n: 6, coins: 1000, startId: 1 }),
            ...claims({ category: 'brewing', n: 2, coins: 90000, startId: 100 }),
        ];

        const stats = await taskStatistics.calculateAllStatistics();
        expect(stats.payouts.rows.map((row) => row.category)).toEqual(['combat']);
        const text = cardText(stats);
        expect(text).toContain('Brewing (2)');
        expect(text).toContain('too few to rank');
    });

    test('nets attributable reroll spend, valuing cowbells through the panel’s own rate', async () => {
        game.claimLog = claims({ category: 'combat', n: 6, coins: 1000, startId: 1 });
        game.rerollHistory = [1, 2, 3, 4, 5, 6].map((taskId) => ({
            taskId,
            goldSpent: 10000,
            cowbellsSpent: 1,
        }));

        const stats = await taskStatistics.calculateAllStatistics();
        const row = stats.payouts.rows[0];
        // 1000 + 2000 token + 10000 gift = 13000 gross; 10000 gold + 1 cowbell at 200000
        expect(row.medianPayout).toBe(13000);
        expect(row.netMedian).toBe(13000 - 210000);
        expect(row.attributed).toBe(6);
        expect(cardText(stats)).toContain('net of rerolls');
    });

    test('says outright that there is no per-hour figure', async () => {
        game.claimLog = claims({ category: 'combat', n: 6, coins: 1000 });
        const stats = await taskStatistics.calculateAllStatistics();
        const text = cardText(stats);
        expect(text).toContain('No per-hour figure');
        expect(text).toContain('no duration');
        expect(text).not.toContain('/ hr');
    });

    test('names a best and worst payer once two categories qualify', async () => {
        game.claimLog = [
            ...claims({ category: 'combat', n: 6, coins: 1000, startId: 1 }),
            ...claims({ category: 'cooking', n: 6, coins: 90000, startId: 100 }),
        ];

        const stats = await taskStatistics.calculateAllStatistics();
        expect(cardText(stats)).toContain('Cooking / Combat');
    });

    test('marks payouts that rest on value-map prices and still ranks them', async () => {
        game.valuation = { tokenValue: 2000, giftPerTaskPoint: 8000, isEstimated: true, error: null };
        game.claimLog = [
            ...claims({ category: 'combat', n: 6, coins: 1000, startId: 1 }),
            ...claims({ category: 'cooking', n: 6, coins: 90000, startId: 100, tokens: 0 }),
        ];

        const stats = await taskStatistics.calculateAllStatistics();
        const text = cardText(stats);
        expect(text).toContain('Combat (6)~');
        expect(text).not.toContain('Cooking (6)~');
        expect(stats.payouts.rankingWithheld).toBe(false);
    });

    test('labels partial Gift valuations as floors and withholds category ranking', async () => {
        // This is the producer shape returned by calculateTaskTokenValue when
        // the Gift EV has two drops that could not be priced.
        game.valuation = {
            tokenValue: 2000,
            giftPerTaskPoint: 8000,
            giftIsPartial: true,
            giftPartialDrops: 2,
            error: null,
        };
        game.claimLog = [
            ...claims({ category: 'combat', n: 6, coins: 1000, startId: 1 }),
            ...claims({ category: 'cooking', n: 6, coins: 90000, startId: 100, tokens: 0 }),
        ];

        const stats = await taskStatistics.calculateAllStatistics();
        const combat = stats.payouts.rows.find((row) => row.category === 'combat');
        expect(combat.isPartial).toBe(true);
        expect(stats.payouts.rankingWithheld).toBe(true);
        expect(stats.payouts.best).toBeNull();
        expect(stats.payouts.worst).toBeNull();

        const text = cardText(stats);
        expect(text).toContain('≥');
        expect(text).toContain('Ranking withheld');
        expect(text).not.toContain('Best / worst payer');
    });

    test('an unpriceable token drops the whole card rather than reporting zeroes', async () => {
        game.valuation = { tokenValue: null, giftPerTaskPoint: null, error: 'Market data not loaded' };
        game.claimLog = claims({ category: 'combat', n: 6, coins: 1000 });

        const stats = await taskStatistics.calculateAllStatistics();
        expect(stats.payouts.rows).toHaveLength(0);
        expect(stats.payouts.valuedClaims).toBe(0);
        // Six claims of one type are enough; it is the price that is missing
        expect(cardText(stats)).not.toContain('Not enough claims yet');
        expect(cardText(stats)).toContain('6 claimed, but the task token value is unavailable');
    });
});

describe('opening the popup while a build is still in flight', () => {
    /**
     * Holds `calculateAllStatistics` open until released, the way the awaits across the market fetch and the
     * per-task profit calculation hold it in the game.
     * @returns {{release: Function}} Releases every build held so far
     */
    function holdBuilds() {
        const waiting = [];
        vi.spyOn(taskStatistics, 'calculateAllStatistics').mockImplementation(
            () =>
                new Promise((resolve) => {
                    waiting.push(() =>
                        resolve({ overflow: { error: 'x' }, slots: {}, rewards: {}, completions: null })
                    );
                })
        );
        vi.spyOn(taskStatistics, 'createPopup').mockImplementation(function () {
            const overlay = document.createElement('div');
            overlay.className = 'toolasha-task-stats-overlay';
            document.body.appendChild(overlay);
            this.overlay = overlay;
        });
        return { release: () => waiting.forEach((resolve) => resolve()) };
    }

    beforeEach(async () => {
        const { default: marketAPI } = await import('../../api/marketplace.js');
        marketAPI.isLoaded = () => true;
        document.body.innerHTML = '';
        taskStatistics.closePopup();
    });

    test('two presses leave one popup, which closes', async () => {
        const held = holdBuilds();

        const first = taskStatistics.showPopup();
        const second = taskStatistics.showPopup();
        held.release();
        await Promise.all([first, second]);

        expect(document.querySelectorAll('.toolasha-task-stats-overlay')).toHaveLength(1);
        taskStatistics.closePopup();
        expect(document.querySelectorAll('.toolasha-task-stats-overlay')).toHaveLength(0);
    });

    test('a popup closed or switched off during the build is not drawn afterwards', async () => {
        const held = holdBuilds();

        const opening = taskStatistics.showPopup();
        taskStatistics.disable();
        held.release();
        await opening;

        expect(document.querySelectorAll('.toolasha-task-stats-overlay')).toHaveLength(0);
    });
});

describe('the reroll spend window', () => {
    test('covers the same seven calendar days as the claims, across a spring-forward', async () => {
        const originalTZ = process.env.TZ;
        process.env.TZ = 'America/New_York';
        try {
            game.completions = { rates: { week: { completions: 0, tokens: 0, coins: 0 }, session: null }, recent: [] };
            // 2026-03-08 is the spring-forward day, inside the week before the 12th
            const now = new Date(2026, 2, 12, 12, 0, 0).getTime();
            game.rerollHistory = [
                // Half an hour more than seven days back
                { taskId: 1, retiredAt: new Date(2026, 2, 5, 11, 30, 0).getTime(), goldSpent: 10000 },
                { taskId: 2, retiredAt: new Date(2026, 2, 5, 12, 30, 0).getTime(), goldSpent: 20000 },
            ];

            const result = await taskStatistics.calculateCompletions(now);

            expect(result.rerollSpend.gold).toBe(20000);
        } finally {
            if (originalTZ === undefined) delete process.env.TZ;
            else process.env.TZ = originalTZ;
        }
    });

    test('a history that could not be read withholds the net instead of showing no reroll cost', async () => {
        game.completions = {
            rates: {
                week: {
                    completions: 3,
                    tokens: 6,
                    coins: 100000,
                    spanMs: 3600000,
                    tokensPerHour: 3,
                    coinsPerHour: 50000,
                },
                session: null,
            },
            recent: [],
        };
        game.rerollHistory = null;

        const result = await taskStatistics.calculateCompletions(0);

        expect(result.rerollSpend.unavailable).toBe(true);
        expect(result.netValue).toBe(null);
        expect(result.rewardValue).not.toBe(null);
        expect(taskStatistics.createCompletionsSection(result, '#fff').textContent).toContain('Unavailable');
    });
});
