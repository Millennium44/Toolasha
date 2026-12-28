/** R4a scenes: the net worth panels */
import { command, family, inventoryPage, press, rest, TILES, type } from './helpers-a.js';

const gold = family(
    {
        folder: 'networth',
        panel: 'networth/gold-sources-panel.js',
        name: 'gold-sources',
        root: '#toolasha-goldSources-panel',
        open: command('Where the Gold Came From', 1500),
    },
    {
        empty: { marks: ['There are not two net worth snapshots'], minText: 150 },
        normal: { marks: ['Net worth changed by 51.50M'], minText: 200 },
        huge: { marks: ['the recordings account for 384.00T'], minText: 200 },
    }
);

const chart = family(
    {
        folder: 'networth',
        panel: 'networth/networth-history-chart.js',
        name: 'history-chart',
        root: '#mwi-nw-chart-modal',
        read: 'chart',
        inputs: { settings: { networth_forecast: true } },
        open: command('Net worth history', 1500),
        steps: [
            {
                name: 'forecast open',
                run: (open) => press(open, '.mwi-nw-forecast-toggle', null, 1500),
                expect: {
                    root: '#mwi-nw-chart-modal .mwi-nw-forecast-body',
                    minText: 20,
                    marks: ['Horizon:', 'p50 day 30'],
                },
            },
        ],
    },
    {
        empty: { marks: ['No data available for this range'], minText: 100, steps: [] },
        normal: { marks: ['Total Net Worth: ', 'All-Time High: 575.00M'], minText: 200 },
        huge: { marks: ['Current: 700000240223.41Q', 'Total Net Worth: '], minText: 200 },
    }
);

const openExclusions = async (open) => {
    await rest(open, 1500);
    await press(open, '#mwi-networth-exclusions-btn', null, 1000);
};

const exclusions = family(
    {
        folder: 'networth',
        panel: 'networth/networth-exclusion-popup.js',
        name: 'exclusions',
        root: '#mwi-networth-exclusion-popup',
        inputs: { body: inventoryPage(TILES) },
        open: openExclusions,
    },
    {
        empty: { marks: ['NO EXCLUSIONS CONFIGURED', 'No results'], minText: 40 },
        normal: { marks: ['Dairy Barn', '+ Exclude'], minText: 200 },
        huge: { marks: ['Q + Exclude'], minText: 200 },
        long: {
            marks: ['Grandmaster Cheesesmithing Charm', '+ Exclude'],
            minText: 60,
            // The list is cut at the largest entries: the long name is found by searching for it
            open: async (open) => {
                await openExclusions(open);
                await type(open, '#mwi-networth-exclusion-popup input', 'Grandmaster');
            },
        },
    }
);

export default [...gold, ...chart, ...exclusions];
