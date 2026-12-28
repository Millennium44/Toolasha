/** R4a scenes: the settings tab, the what's new box and the first-run question */
import { CHARACTER_ID, family, press, rest, remount } from './helpers-a.js';

/** The game's settings page as far as the script reads it: its tab strip and the box its tabs' pages sit in */
const PAGE =
    '<div class="SettingsPanel_settingsPanel__lab" style="max-width:640px">' +
    '<div class="SettingsPanel_tabsComponentContainer__lab"><div class="TabsComponent_tabsComponent__lab">' +
    '<div class="TabsComponent_tabsContainer__lab"><div class="MuiTabs-flexContainer" role="tablist" style="display:flex">' +
    '<button role="tab" class="MuiTab-root" aria-selected="true"><span class="TabsComponent_badge__lab">Profile</span></button>' +
    '</div></div>' +
    '<div class="TabsComponent_tabPanelsContainer__lab"><div class="TabPanel_tabPanel__lab">Profile</div></div>' +
    '</div></div></div>';

const openTab = async (open) => {
    await remount('.SettingsPanel_tabsComponentContainer__lab')(open);
    await press(open, '#toolasha-settings-tab', null, 2000);
};

const tab = family(
    {
        folder: 'settings',
        panel: 'settings/settings-ui.js',
        name: 'tab',
        root: '#toolasha-settings',
        inputs: { body: PAGE },
        open: openTab,
        steps: [
            {
                name: 'diagnostics open',
                run: async (open) => {
                    await open.run(() => {
                        const named = [...document.querySelectorAll('#toolasha-settings *')];
                        named
                            .findLast((el) => /Diagnostics/.test(el.textContent) && el.matches('h3, h4, div'))
                            ?.click();
                    });
                    await rest(open);
                },
                expect: { root: '#toolasha-settings', minText: 200, marks: ['Copy report', 'Run checks'] },
            },
        ],
    },
    // Every setting's own words: one state
    { normal: { marks: ['Diagnostics', 'Game text size'], minText: 2000 } }
);

const news = family(
    {
        folder: 'settings',
        panel: 'settings/whats-new.js',
        name: 'whats-new',
        root: '#toolasha-whats-new',
        standing: true,
        open: rest,
    },
    {
        normal: {
            marks: ['3.0.0', 'New settings'],
            minText: 80,
            inputs: {
                records: {
                    settings: {
                        [`whatsNew_state_${CHARACTER_ID}`]: {
                            version: '3.0.0',
                            fork: 'Millennium44/Toolasha',
                            knownIds: [],
                            seenAt: 0,
                        },
                    },
                },
            },
        },
    }
);

const firstRun = family(
    {
        folder: 'settings',
        panel: 'settings/whats-new.js',
        name: 'first-run',
        root: '[data-toolasha-surface="dialog"]',
        standing: true,
        asks: true,
        open: rest,
    },
    { normal: { marks: ['Welcome to', 'Pick a starting point'], minText: 80, inputs: { firstRun: true } } }
);

export default [...tab, ...news, ...firstRun];
