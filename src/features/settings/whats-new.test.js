/**
 * The first-run dialogs, exercised where the wrong answer costs the most.
 *
 * Two people land in `applyPolicy`'s first-run branch: a fresh install, which
 * gets a preset picker with Defaults as its safe answer, and a returning user
 * whose settings arrived from another build, who gets a picker whose safe answer
 * is "change nothing". The failure that matters is the returning user's config
 * being rewritten when they asked for it to be left alone — including when they
 * dismiss the dialog unread — so that is what these tests pin down.
 *
 * The dialog itself is mocked: `askChoice` returns whatever the test decides,
 * and records the choice list it was handed, so the assertions are about which
 * settings got written and which options were offered, not about pixels.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { Window } from 'happy-dom';

// The popup-rendering tests need a DOM. A file-level `@vitest-environment
// happy-dom` directive would put the whole file in a browser-like environment,
// where Vitest's virtual-module mocks (fork-changelog / fork-overview) fail to
// resolve — so the DOM is registered as globals here instead, keeping the file
// in the node environment the first-run tests rely on.
const domWindow = new Window();
globalThis.window = domWindow;
globalThis.document = domWindow.document;

const mocks = vi.hoisted(() => ({
    answer: null,
    tick: [],
    lastChoiceOptions: null,
    written: [],
    appliedPresets: [],
    // What the spied applyPreset returns; null models an unsaved undo snapshot
    presetResult: {},
    // Character the data-manager mock reports; a test can move it mid-apply
    characterId: 'char-1',
    switchOnApply: null,
    // Setting definitions the mocked schema knows about; only their shape
    // matters — conservativeOverrides forces off the checkboxes that ship on.
    definitions: {},
    // Copy-from-character seams.
    candidates: [],
    copiedFrom: null,
    copySucceeds: true,
    knownCount: 1,
    openSettingsCalls: [],
    // The what's-new state read: null = the read failed, else {found, value}.
    stateRead: { found: false, value: null },
    // The saved-settings read: {readable, ids}.
    idsRead: { readable: true, ids: null },
    saved: [],
    updated: [],
    // Whether config's settings map was read from storage this load.
    settingsLoaded: true,
    // What config.getSetting answers per id (anything absent reads as off)
    settingValues: {},
    // Ids the player has changed (stamped), and whether that record could be read
    playerChanged: { readable: true, ids: new Set() },
    /** Device-wide setting ids, and the other characters' stored records by key (null: the list cannot be read) */
    sharedIds: [],
    otherStates: {},
}));

vi.mock('../../utils/choice-dialog.js', () => ({
    askChoice: async (options) => {
        mocks.lastChoiceOptions = options;
        for (const id of mocks.tick) options.checked?.add(id);
        return mocks.answer;
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        setSetting: (id, value) => {
            mocks.written.push([id, value]);
        },
        getSetting: (id) => mocks.settingValues[id] ?? false,
        get characterSettingsLoaded() {
            return mocks.settingsLoaded;
        },
        getSettingValue: () => 0,
        Z_FLOATING_PANEL: 1000,
        charactersWithSettings: async () => mocks.candidates,
        copySettingsFromCharacter: async (id, modeManagedIds) => {
            mocks.copiedFrom = id;
            mocks.copyHeld = modeManagedIds;
            return { success: mocks.copySucceeds };
        },
        getKnownCharacterCount: async () => mocks.knownCount,
        tryStoredSettingIds: async () => mocks.idsRead,
        tryPlayerChangedSettingIds: async () => mocks.playerChanged,
        storedSettingIds: async () => mocks.idsRead.ids,
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async () => (mocks.stateRead?.found ? mocks.stateRead.value : null),
        setJSON: async (...args) => {
            mocks.saved.push(args);
        },
        tryGet: async (key) => {
            if (!mocks.otherStates || !Object.hasOwn(mocks.otherStates, key)) return mocks.stateRead;
            return mocks.otherStates[key] && { found: true, value: mocks.otherStates[key] };
        },
        tryGetAllKeys: async () =>
            mocks.otherStates && ['whatsNew_state_char-1', 'networth', ...Object.keys(mocks.otherStates)],
        // One read-merge-write over the stored record, as the real update runs it
        update: async (key, mutate) => {
            const next = mutate(
                mocks.stateRead?.found ? mocks.stateRead.value : undefined,
                Boolean(mocks.stateRead?.found)
            );
            mocks.updated.push([key, next]);
            if (next !== undefined) mocks.stateRead = { found: true, value: next };
            return { written: next !== undefined, value: next };
        },
        parseJSON: (raw) => (typeof raw === 'string' ? JSON.parse(raw) : raw),
    },
}));

vi.mock('../../core/settings-storage.js', () => ({
    default: { sharedSettingIds: () => mocks.sharedIds },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => mocks.characterId,
    },
}));

// The schema is reduced to the definitions a test sets: conservativeOverrides
// (real, pure) reads these to decide which new switches ship on.
vi.mock('../../core/settings-schema.js', () => ({
    getAllSettingIds: () => Object.keys(mocks.definitions),
    getSettingDefinition: (id) => mocks.definitions[id] || null,
}));

// setting-presets is used for real — the returning-user picker must offer the
// genuine SETTING_PRESETS — but applyPreset is spied so a test can see it was
// called (or not) without reaching config/storage.
vi.mock('./setting-presets.js', async (importOriginal) => {
    const actual = await importOriginal();
    return {
        ...actual,
        applyPresets: async (ids) => {
            mocks.appliedPresets.push(ids.length === 1 ? ids[0] : ids.join('+'));
            if (mocks.switchOnApply) mocks.characterId = mocks.switchOnApply;
            return mocks.presetResult;
        },
    };
});

// The fork changelog is a build-time virtual module; the first-run tests never
// render the popup, so an empty string is enough to let the import resolve. The
// renderer tests pass their own markdown in directly. Held in a mutable ref
// rather than a fixed string so the "Copy changelog" test can give the popup
// something to copy.
const virtualChangelog = vi.hoisted(() => ({ text: '' }));
vi.mock('virtual:fork-changelog', () => ({
    get default() {
        return virtualChangelog.text;
    },
}));

// The newcomer overview is the other build-time virtual module. A distinctive
// marker lets the popup tests tell "the overview is on screen" from "it isn't".
vi.mock('virtual:fork-overview', () => ({
    default: '### Combat & simulators\n\n- Live DPS overview-marker-text read off your own fights.\n',
}));

// The floating-panel registry reaches into a shared z-index store; the popup
// tests only care that the panel's content is right, so it is stubbed away.
vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: () => {},
    unregisterFloatingPanel: () => {},
    bringPanelToFront: () => {},
}));

// openSettings drives the real game's DOM to switch tabs and scroll a row into
// view — none of which exists here, so the fallback-control test drives this
// mock instead of the real settings panel.
vi.mock('../ui/command-palette.js', () => ({
    openSettings: async (...args) => {
        mocks.openSettingsCalls.push(args);
    },
}));

const { default: whatsNew, renderForkMarkdown, COPY_FROM_CHARACTER, NO_CHANGE } = await import('./whats-new.js');
const { DEFAULT_PRESET_ID } = await import('./setting-presets.js');
const { conservativeOverrides } = await import('./whats-new-core.js');

const CURRENT = { fork: 'Toollennium', version: '2.90.0' };

/**
 * A schema where `onById` are checkboxes shipping on (the conservative policy's
 * targets) and `offById` are checkboxes shipping off.
 */
function defineSchema(onIds = [], offIds = []) {
    mocks.definitions = {};
    for (const id of onIds) mocks.definitions[id] = { type: 'checkbox', default: true };
    for (const id of offIds) mocks.definitions[id] = { type: 'checkbox', default: false };
}

beforeEach(() => {
    mocks.updated = [];
    whatsNew._unshown = null;
    mocks.answer = null;
    mocks.tick = [];
    mocks.lastChoiceOptions = null;
    mocks.written = [];
    mocks.appliedPresets = [];
    mocks.presetResult = {};
    mocks.characterId = 'char-1';
    mocks.switchOnApply = null;
    mocks.candidates = [];
    mocks.copiedFrom = null;
    mocks.copySucceeds = true;
    mocks.knownCount = 1;
    mocks.openSettingsCalls = [];
    mocks.stateRead = { found: false, value: null };
    mocks.idsRead = { readable: true, ids: null };
    mocks.saved = [];
    mocks.settingsLoaded = true;
    mocks.settingValues = {};
    mocks.playerChanged = { readable: true, ids: new Set() };
    mocks.sharedIds = [];
    mocks.otherStates = {};
    whatsNew._pending = null;
    virtualChangelog.text = '';
    delete whatsNew._pickSourceCharacter; // restore the real method if a test replaced it
    delete whatsNew._writeClipboard; // restore the real method if a test replaced it
    defineSchema();
});

describe('the returning-user picker', () => {
    test('keepCurrent applies no preset and holds the conservative policy', async () => {
        defineSchema(['newFeatureA', 'newFeatureB'], ['newTuning']);
        const inherited = ['newFeatureA', 'newFeatureB', 'newTuning'];
        const conservative = conservativeOverrides(inherited, (id) => mocks.definitions[id] || null);
        mocks.answer = 'keepCurrent';

        await whatsNew._offerFirstRunChoice(inherited, CURRENT);

        expect(mocks.appliedPresets).toEqual([]);
        const written = Object.fromEntries(mocks.written);
        expect(written.whatsNew_newDefaultsOff).toBe(true);
        for (const id of conservative) expect(written[id]).toBe(false);
        // Every conservative id was switched off, and nothing else was set true
        expect(mocks.written.filter(([, value]) => value === true).map(([id]) => id)).toEqual([
            'whatsNew_newDefaultsOff',
        ]);
        expect(whatsNew._pending.newIds).toEqual(inherited);
        expect(whatsNew._pending.turnedOff).toEqual(new Set(conservative));
    });

    test('dismissal (null) holds the conservative policy for this update, but does not persist the "new defaults off" switch itself', async () => {
        // A plain dismissal — Escape, or a click outside the dialog — must not
        // switch anything on by itself, including whatsNew_newDefaultsOff: the
        // person who closes a dialog unread never chose "always keep new
        // defaults off", only "not now". Before this fix, applyPolicy's next
        // run would find that setting on and hold back every future on-by-default
        // feature this person never opted out of.
        defineSchema(['newFeatureA'], ['newTuning']);
        const inherited = ['newFeatureA', 'newTuning'];
        const conservative = conservativeOverrides(inherited, (id) => mocks.definitions[id] || null);
        mocks.answer = null;

        await whatsNew._offerFirstRunChoice(inherited, CURRENT);

        expect(mocks.appliedPresets).toEqual([]);
        const written = Object.fromEntries(mocks.written);
        expect(written.whatsNew_newDefaultsOff).toBeUndefined();
        expect(mocks.written.some(([id]) => id === 'whatsNew_newDefaultsOff')).toBe(false);
        // This update's own genuinely-new on-by-default switches still stay off
        for (const id of conservative) expect(written[id]).toBe(false);
        expect(whatsNew._pending.turnedOff).toEqual(new Set(conservative));
    });

    test('a real preset is applied and the conservative policy is not', async () => {
        defineSchema(['newFeatureA', 'newFeatureB'], []);
        const inherited = ['newFeatureA', 'newFeatureB'];
        mocks.answer = 'combat';

        await whatsNew._offerFirstRunChoice(inherited, CURRENT);

        expect(mocks.appliedPresets).toEqual(['combat']);
        // The user asked for this configuration, so nothing is force-disabled
        // and whatsNew_newDefaultsOff is left untouched
        expect(mocks.written).toEqual([]);
        expect(whatsNew._pending.newIds).toEqual([]);
        expect(whatsNew._pending.turnedOff).toEqual(new Set());
    });

    test('a preset that could not be applied is not announced, and the keep-current path runs', async () => {
        defineSchema(['newFeatureA'], []);
        mocks.answer = 'combat';
        mocks.presetResult = null;

        await whatsNew._offerFirstRunChoice(['newFeatureA'], CURRENT);

        expect(whatsNew._pending.headline).not.toContain('preset');
        expect(whatsNew._pending.newIds).toEqual(['newFeatureA']);
        expect(mocks.written.some(([id]) => id === 'whatsNew_newDefaultsOff')).toBe(true);
    });

    test('a preset that finished for another character announces nothing', async () => {
        defineSchema(['newFeatureA'], []);
        mocks.answer = 'combat';
        mocks.switchOnApply = 'char-2';
        whatsNew._pending = null;

        await whatsNew._offerFirstRunChoice(['newFeatureA'], CURRENT);

        expect(whatsNew._pending).toBe(null);
        expect(mocks.written).toEqual([]);
    });

    test('Apply ticked waits for a tick box in the first-run question', async () => {
        mocks.answer = 'keepCurrent';
        await whatsNew._offerFirstRunChoice(['newFeatureA'], CURRENT);
        const apply = mocks.lastChoiceOptions.choices.find((choice) => choice.value === 'applyTicked');
        expect(apply.needsTick).toBe(true);
        expect(mocks.lastChoiceOptions.choices.filter((choice) => choice.needsTick)).toHaveLength(1);
    });

    test('keepCurrent is the first, primary option and every preset follows', async () => {
        mocks.answer = 'keepCurrent';
        await whatsNew._offerFirstRunChoice(['newFeatureA'], CURRENT);

        const choices = mocks.lastChoiceOptions.choices;
        expect(choices[0].value).toBe('keepCurrent');
        expect(choices[0].tone).toBe('primary');

        const values = choices.map((choice) => choice.value);
        // keepCurrent, Essentials, the apply-ticked button and Defaults; Combat, Market and Guild are tick boxes
        expect(values).toEqual(['keepCurrent', 'essentials', 'applyTicked', DEFAULT_PRESET_ID]);
        expect(mocks.lastChoiceOptions.checkboxes.map((box) => box.value)).toEqual(['combat', 'market', 'guild']);
        // Exactly one primary button, the safe one
        expect(choices.filter((choice) => choice.tone === 'primary').map((choice) => choice.value)).toEqual([
            'keepCurrent',
        ]);
    });
});

describe('the markdown renderer', () => {
    function render(markdown) {
        const root = document.createElement('div');
        renderForkMarkdown(root, markdown);
        return root;
    }

    test('strips markup and decodes entities, leaving no literal ## ** or backticks', () => {
        const root = render(
            '## Unreleased — branch `x`\n' +
                '### Heading &lt;tag&gt;\n' +
                '- A **bold** bullet with `code` and &lt;name&gt;\n'
        );
        const text = root.textContent;
        expect(text).not.toContain('##');
        expect(text).not.toContain('**');
        expect(text).not.toContain('`');
        // &lt; became a real '<', and no escaped entity survived
        expect(text).toContain('<tag>');
        expect(text).toContain('<name>');
        expect(text).not.toContain('&lt;');
        // The "## Unreleased" section heading is skipped entirely
        expect(text).not.toContain('Unreleased');
    });

    test('renders ### headings and - bullets as readable text', () => {
        const root = render('### Combat\n\n- First thing\n- Second thing\n');
        const text = root.textContent;
        expect(text).toContain('Combat');
        expect(text).toContain('First thing');
        expect(text).toContain('Second thing');
        // Bullets are prefixed with a real bullet glyph, not a hyphen
        expect(text).toContain('• First thing');
    });
});

describe('the popup shows the overview only to newcomers', () => {
    const base = { headline: 'x', forkChanged: false, newIds: [], turnedOff: new Set() };

    test('a newcomer popup includes the overview', () => {
        whatsNew._buildPanel({ ...base, isNewcomer: true });
        expect(whatsNew.panel.textContent).toContain('overview-marker-text');
        expect(whatsNew.panel.textContent).toContain('Toollennium — at a glance');
        whatsNew.close();
    });

    test('a plain version update does not include the overview', () => {
        whatsNew._buildPanel({ ...base, isNewcomer: false });
        expect(whatsNew.panel.textContent).not.toContain('overview-marker-text');
        expect(whatsNew.panel.textContent).not.toContain('Toollennium — at a glance');
        whatsNew.close();
    });
});

describe('the fallback control for a non-inline-editable setting', () => {
    const base = { headline: 'x', forkChanged: false, turnedOff: new Set(), isNewcomer: false };

    test('a button type gets a clickable control that closes the dialog and opens settings', async () => {
        mocks.definitions = { enhanceSim_resetProDefaults: { type: 'button', label: 'Reset to defaults' } };

        whatsNew._buildPanel({ ...base, newIds: ['enhanceSim_resetProDefaults'] });
        // The header's × and the footer's Close button are also <button>s, so
        // find the row's control by its own text rather than the first match
        const control = [...whatsNew.panel.querySelectorAll('button')].find(
            (button) => button.textContent === 'Open in Settings'
        );
        // The row's control is a real button, not a dead span
        expect(control).toBeTruthy();
        expect(control.textContent).not.toBe('in Settings');

        control.click();

        // Closing happens synchronously, before openSettings is even awaited
        expect(whatsNew.panel).toBeNull();
        expect(mocks.openSettingsCalls).toEqual([['', 'enhanceSim_resetProDefaults']]);
    });
});

describe('the changelog copy button', () => {
    const base = { headline: 'x', forkChanged: false, newIds: [], turnedOff: new Set(), isNewcomer: false };

    test('is not offered when there is no changelog to copy', () => {
        virtualChangelog.text = '';
        whatsNew._buildPanel(base);
        expect(whatsNew.panel.querySelector('.toolasha-whats-new-copy-changelog')).toBeNull();
        whatsNew.close();
    });

    test('copies the raw changelog markdown, and reports success on the button', async () => {
        virtualChangelog.text = '### Combat\n\n- Something changed\n';
        let copied = null;
        whatsNew._writeClipboard = async (text) => {
            copied = text;
            return true;
        };

        whatsNew._buildPanel(base);
        const button = whatsNew.panel.querySelector('.toolasha-whats-new-copy-changelog');
        expect(button).not.toBeNull();
        button.click();
        await Promise.resolve();

        expect(copied).toBe('### Combat\n\n- Something changed');
        expect(button.textContent).toBe('Copied ✓');
        whatsNew.close();
    });

    test('says so when nothing accepted the text', async () => {
        virtualChangelog.text = '- Something changed\n';
        whatsNew._writeClipboard = async () => false;

        whatsNew._buildPanel(base);
        const button = whatsNew.panel.querySelector('.toolasha-whats-new-copy-changelog');
        button.click();
        await Promise.resolve();

        expect(button.textContent).toBe('Copy failed');
        whatsNew.close();
    });
});

describe('reopening the update popup', () => {
    const base = { headline: 'x', forkChanged: false, newIds: [], turnedOff: new Set(), isNewcomer: false };

    test('reopen rebuilds the last shown popup from the cached contents', async () => {
        whatsNew._shownData = { ...base, isNewcomer: true };
        await whatsNew.reopen();
        expect(whatsNew.panel).toBeTruthy();
        expect(whatsNew.panel.textContent).toContain('Toollennium — at a glance'); // the newcomer overview
        whatsNew.close();
        whatsNew._shownData = null;
    });

    test('reopen with nothing cached still opens, so the button is never dead', async () => {
        whatsNew._shownData = null; // and the mocked storage returns no snapshot
        await whatsNew.reopen();
        expect(whatsNew.panel).toBeTruthy();
        whatsNew.close();
    });
});

describe('ticked presets in the first-run questions', () => {
    test('Apply ticked applies the ticked boxes together, in schema order', async () => {
        mocks.answer = 'applyTicked';
        mocks.tick = ['market', 'combat'];
        await whatsNew._offerFirstRunPreset(CURRENT);
        expect(mocks.appliedPresets).toEqual(['combat+market']);
        expect(whatsNew._pending.headline).toContain('Combat + Market & trading preset');
    });

    test('Apply ticked with nothing ticked applies Essentials', async () => {
        mocks.answer = 'applyTicked';
        mocks.tick = [];
        await whatsNew._offerFirstRunPreset(CURRENT);
        expect(mocks.appliedPresets).toEqual(['essentials']);
    });

    test('the returning-user question combines too', async () => {
        mocks.answer = 'applyTicked';
        mocks.tick = ['guild', 'combat'];
        await whatsNew._offerFirstRunChoice(['newFeatureA'], CURRENT);
        expect(mocks.appliedPresets).toEqual(['combat+guild']);
    });
});

describe('the fresh-install picker', () => {
    test('Defaults comes first and is primary, No change follows, then the other presets', async () => {
        mocks.answer = DEFAULT_PRESET_ID;
        await whatsNew._offerFirstRunPreset(CURRENT);

        const choices = mocks.lastChoiceOptions.choices;
        const values = choices.map((choice) => choice.value);
        expect(values).toEqual([DEFAULT_PRESET_ID, NO_CHANGE, 'essentials', 'applyTicked']);
        expect(mocks.lastChoiceOptions.checkboxes.map((box) => box.value)).toEqual(['combat', 'market', 'guild']);

        const primary = choices.filter((choice) => choice.tone === 'primary').map((choice) => choice.value);
        expect(primary).toEqual([DEFAULT_PRESET_ID]);

        // Choosing Defaults explicitly applies it
        expect(mocks.appliedPresets).toEqual([DEFAULT_PRESET_ID]);
    });

    test('a fresh-install preset that could not be applied is announced as no change', async () => {
        mocks.answer = 'combat';
        mocks.presetResult = null;
        await whatsNew._offerFirstRunPreset(CURRENT);
        expect(whatsNew._pending.headline).not.toContain('preset');
        expect(mocks.written).toEqual([]);
    });

    test('a fresh-install preset that finished for another character announces nothing', async () => {
        mocks.answer = 'combat';
        mocks.switchOnApply = 'char-2';
        whatsNew._pending = null;
        await whatsNew._offerFirstRunPreset(CURRENT);
        expect(whatsNew._pending).toBe(null);
    });

    test('No change applies nothing and touches no setting', async () => {
        mocks.answer = NO_CHANGE;
        await whatsNew._offerFirstRunPreset(CURRENT);
        expect(mocks.appliedPresets).toEqual([]);
        expect(mocks.written).toEqual([]);
    });

    test('dismissal (null) is No change — never a settings reset', async () => {
        mocks.answer = null;
        await whatsNew._offerFirstRunPreset(CURRENT);
        expect(mocks.appliedPresets).toEqual([]);
        expect(mocks.written).toEqual([]);
    });
});

describe('copy from another character', () => {
    test('the fresh-install picker offers copy after Defaults and No change', async () => {
        mocks.answer = DEFAULT_PRESET_ID;
        await whatsNew._offerFirstRunPreset(CURRENT, true);

        const values = mocks.lastChoiceOptions.choices.map((choice) => choice.value);
        expect(values).toEqual([DEFAULT_PRESET_ID, NO_CHANGE, COPY_FROM_CHARACTER, 'essentials', 'applyTicked']);
    });

    test('the returning-user picker offers copy after keepCurrent, before the presets', async () => {
        mocks.answer = 'keepCurrent';
        await whatsNew._offerFirstRunChoice(['newFeatureA'], CURRENT, true);

        const values = mocks.lastChoiceOptions.choices.map((choice) => choice.value);
        expect(values).toEqual(['keepCurrent', COPY_FROM_CHARACTER, 'essentials', 'applyTicked', DEFAULT_PRESET_ID]);
    });

    test('choosing copy in the fresh-install picker copies the picked source, no preset', async () => {
        mocks.candidates = [{ id: 'main', name: 'Main' }];
        mocks.answer = COPY_FROM_CHARACTER;
        whatsNew._pickSourceCharacter = async () => 'main';

        await whatsNew._offerFirstRunPreset(CURRENT, true);

        expect(mocks.copiedFrom).toBe('main');

        expect(mocks.copyHeld?.has('ironCow_enabled')).toBe(false);

        expect(mocks.copyHeld?.size).toBeGreaterThan(0);
        expect(mocks.appliedPresets).toEqual([]);
        expect(whatsNew._pending.headline).toContain('Main');
    });

    test('choosing copy in the returning-user picker copies and skips keep/preset', async () => {
        defineSchema(['newFeatureA'], []);
        mocks.candidates = [{ id: 'alt', name: 'Alt' }];
        mocks.answer = COPY_FROM_CHARACTER;
        whatsNew._pickSourceCharacter = async () => 'alt';

        await whatsNew._offerFirstRunChoice(['newFeatureA'], CURRENT, true);

        expect(mocks.copiedFrom).toBe('alt');
        expect(mocks.appliedPresets).toEqual([]);
        expect(mocks.written).toEqual([]); // no conservative policy, no keep writes
        expect(whatsNew._pending.headline).toContain('Alt');
    });

    test('cancelling the pick is No change — no preset, no writes (fresh install)', async () => {
        mocks.candidates = [{ id: 'main', name: 'Main' }];
        mocks.answer = COPY_FROM_CHARACTER;
        whatsNew._pickSourceCharacter = async () => null; // cancelled

        await whatsNew._offerFirstRunPreset(CURRENT, true);

        expect(mocks.copiedFrom).toBeNull();
        expect(mocks.appliedPresets).toEqual([]);
        expect(mocks.written).toEqual([]);
    });

    test('cancelling the pick keeps current settings (returning user)', async () => {
        defineSchema(['newFeatureA'], []);
        mocks.candidates = [{ id: 'main', name: 'Main' }];
        mocks.answer = COPY_FROM_CHARACTER;
        whatsNew._pickSourceCharacter = async () => null;

        await whatsNew._offerFirstRunChoice(['newFeatureA'], CURRENT, true);

        expect(mocks.copiedFrom).toBeNull();
        expect(mocks.appliedPresets).toEqual([]);
        expect(Object.fromEntries(mocks.written).whatsNew_newDefaultsOff).toBe(true);
    });

    test('copy is a no-op leaving settings untouched when no character has settings', async () => {
        mocks.candidates = [];
        mocks.answer = COPY_FROM_CHARACTER;

        await whatsNew._offerFirstRunPreset(CURRENT, true);

        expect(mocks.copiedFrom).toBeNull();
        expect(mocks.appliedPresets).toEqual([]);
        expect(mocks.written).toEqual([]);
    });

    test('the copy-only prompt copies when asked and no-ops on keep', async () => {
        mocks.candidates = [{ id: 'alt', name: 'Alt' }];

        mocks.answer = 'keep';
        await whatsNew._offerCopyOnly(CURRENT);
        expect(mocks.copiedFrom).toBeNull();

        mocks.answer = COPY_FROM_CHARACTER;
        whatsNew._pickSourceCharacter = async () => 'alt';
        await whatsNew._offerCopyOnly(CURRENT);
        expect(mocks.copiedFrom).toBe('alt');
    });

    test('no copy option is offered when there is nothing to copy from', async () => {
        mocks.answer = DEFAULT_PRESET_ID;
        await whatsNew._offerFirstRunPreset(CURRENT, false);
        const values = mocks.lastChoiceOptions.choices.map((choice) => choice.value);
        expect(values).not.toContain(COPY_FROM_CHARACTER);
    });
});

describe('the changelog the popup draws', () => {
    const base = { headline: 'x', forkChanged: false, newIds: [], turnedOff: new Set(), isNewcomer: false };

    /** A slice with one released entry behind a marker and one still unreleased. */
    const MARKED = [
        '## Unreleased — branch `main`',
        '',
        '### Written since the release',
        '',
        'Body.',
        '',
        '<!-- shipped in 3.47.0 -->',
        '',
        '### Went out in 3.47.0',
        '',
        'Body.',
        '',
    ].join('\n');

    test('shows only what is newer than the build the player was running', () => {
        virtualChangelog.text = MARKED;
        whatsNew._buildPanel({ ...base, sinceVersion: '3.47.0' });
        const text = whatsNew.panel.textContent;
        expect(text).toContain('Written since the release');
        expect(text).not.toContain('Went out in 3.47.0');
        whatsNew.close();
    });

    test('shows everything when the stored version predates every marker', () => {
        virtualChangelog.text = MARKED;
        whatsNew._buildPanel({ ...base, sinceVersion: '3.1.0' });
        expect(whatsNew.panel.textContent).toContain('Went out in 3.47.0');
        whatsNew.close();
    });

    test('never draws a marker', () => {
        virtualChangelog.text = MARKED;
        for (const sinceVersion of [null, '3.1.0', '3.47.0']) {
            whatsNew._buildPanel({ ...base, sinceVersion });
            expect(whatsNew.panel.textContent).not.toContain('shipped in');
            whatsNew.close();
        }
    });

    test('an unmarked changelog draws exactly as it does today', () => {
        virtualChangelog.text = '### Combat\n\n- Something changed\n';
        whatsNew._buildPanel({ ...base, sinceVersion: '3.40.0' });
        const filtered = whatsNew.panel.textContent;
        whatsNew.close();
        whatsNew._buildPanel({ ...base, sinceVersion: null });
        expect(whatsNew.panel.textContent).toBe(filtered);
        whatsNew.close();
    });

    test('the copy button copies what is on screen, not the whole slice', async () => {
        virtualChangelog.text = MARKED;
        let copied = null;
        whatsNew._writeClipboard = async (text) => {
            copied = text;
            return true;
        };
        whatsNew._buildPanel({ ...base, sinceVersion: '3.47.0' });
        whatsNew.panel.querySelector('.toolasha-whats-new-copy-changelog').click();
        await Promise.resolve();
        expect(copied).toContain('### Written since the release');
        expect(copied).not.toContain('### Went out in 3.47.0');
        expect(copied).not.toContain('shipped in');
        whatsNew.close();
    });
});

describe('the changelog pages when there is more than one screen of it', () => {
    const base = { headline: 'x', forkChanged: false, newIds: [], turnedOff: new Set(), isNewcomer: false };

    /** `count` whole `###` entries, numbered so a test can name which ones survived. */
    function manyEntries(count) {
        const parts = [];
        for (let i = 1; i <= count; i++) parts.push(`### Entry ${i}\n\nBody text ${i}.`);
        return `${parts.join('\n\n')}\n`;
    }

    function nextButton() {
        return whatsNew.panel.querySelector('.toolasha-whats-new-page-next');
    }
    function prevButton() {
        return whatsNew.panel.querySelector('.toolasha-whats-new-page-prev');
    }
    function pageLabel() {
        return whatsNew.panel.querySelector('.toolasha-whats-new-page-label')?.textContent;
    }

    test('controls are not offered for thirty entries or fewer', () => {
        virtualChangelog.text = manyEntries(30);
        whatsNew._buildPanel(base);
        expect(nextButton()).toBeNull();
        expect(prevButton()).toBeNull();
        expect(whatsNew.panel.textContent).toContain('Entry 30');
        whatsNew.close();
    });

    test('sixty-five entries split into three pages of thirty, thirty and five', () => {
        virtualChangelog.text = manyEntries(65);
        whatsNew._buildPanel(base);

        expect(pageLabel()).toBe('Page 1 of 3');
        expect(whatsNew.panel.textContent).toContain('Entry 1');
        expect(whatsNew.panel.textContent).toContain('Entry 30');
        expect(whatsNew.panel.textContent).not.toContain('Entry 31');

        nextButton().click();
        expect(pageLabel()).toBe('Page 2 of 3');
        expect(whatsNew.panel.textContent).not.toContain('Entry 1\n');
        expect(whatsNew.panel.textContent).toContain('Entry 31');
        expect(whatsNew.panel.textContent).toContain('Entry 60');
        expect(whatsNew.panel.textContent).not.toContain('Entry 61');

        nextButton().click();
        expect(pageLabel()).toBe('Page 3 of 3');
        expect(whatsNew.panel.textContent).toContain('Entry 61');
        expect(whatsNew.panel.textContent).toContain('Entry 65');
        expect(nextButton().disabled).toBe(true);

        prevButton().click();
        expect(pageLabel()).toBe('Page 2 of 3');
        expect(prevButton().disabled).toBe(false);
        whatsNew.close();
    });

    test('Prev is disabled on the first page', () => {
        virtualChangelog.text = manyEntries(65);
        whatsNew._buildPanel(base);
        expect(prevButton().disabled).toBe(true);
        whatsNew.close();
    });

    test('the omission line rides only on the last page', () => {
        virtualChangelog.text = `${manyEntries(40)}\n10 more changes are not shown here — the full list is in CHANGELOG.md on GitHub.\n`;
        whatsNew._buildPanel(base);

        expect(pageLabel()).toBe('Page 1 of 2');
        expect(whatsNew.panel.textContent).not.toContain('not shown here');

        nextButton().click();
        expect(pageLabel()).toBe('Page 2 of 2');
        expect(whatsNew.panel.textContent).toContain('10 more changes are not shown here');
        whatsNew.close();
    });

    test('reopening the popup resets to page 1', () => {
        virtualChangelog.text = manyEntries(65);
        whatsNew._buildPanel(base);
        nextButton().click();
        expect(pageLabel()).toBe('Page 2 of 3');
        whatsNew.close();

        whatsNew._buildPanel(base);
        expect(pageLabel()).toBe('Page 1 of 3');
        whatsNew.close();
    });

    test('a page change scrolls the popup body back to the top', () => {
        virtualChangelog.text = manyEntries(65);
        whatsNew._buildPanel(base);
        const body = whatsNew.panel.children[1]; // header, body, footer, in that order
        body.scrollTop = 400;
        nextButton().click();
        expect(body.scrollTop).toBe(0);
        whatsNew.close();
    });

    test('the copy button still copies every entry, not just the page on screen', async () => {
        virtualChangelog.text = manyEntries(65);
        let copied = null;
        whatsNew._writeClipboard = async (text) => {
            copied = text;
            return true;
        };
        whatsNew._buildPanel(base);
        nextButton().click(); // now on page 2
        whatsNew.panel.querySelector('.toolasha-whats-new-copy-changelog').click();
        await Promise.resolve();

        expect(copied).toContain('### Entry 1\n');
        expect(copied).toContain('### Entry 65\n');
        whatsNew.close();
    });
});

describe('applyPolicy when storage does not answer', () => {
    test('a failed state read shows no dialog, writes no setting and saves no state', async () => {
        mocks.stateRead = null;
        await whatsNew.applyPolicy();
        expect(mocks.lastChoiceOptions).toBeNull();
        expect(mocks.written).toEqual([]);
        expect(mocks.appliedPresets).toEqual([]);
        expect(mocks.saved).toEqual([]);
        expect(whatsNew._pending).toBeNull();
    });

    test('a failed saved-settings read shows no dialog and saves no state', async () => {
        mocks.idsRead = { readable: false, ids: null };
        await whatsNew.applyPolicy();
        expect(mocks.lastChoiceOptions).toBeNull();
        expect(mocks.written).toEqual([]);
        expect(mocks.saved).toEqual([]);
    });

    test('a successful empty read still offers the fresh-install preset and saves state', async () => {
        mocks.answer = NO_CHANGE;
        await whatsNew.applyPolicy();
        expect(mocks.lastChoiceOptions).not.toBeNull();
        expect(mocks.saved.length).toBe(1);
    });

    test('a successful read of existing state reconciles as before', async () => {
        defineSchema(['newFeatureA']);
        mocks.stateRead = { found: true, value: { fork: 'Toollennium', version: '0.0.1', knownIds: [] } };
        await whatsNew.applyPolicy();
        expect(mocks.lastChoiceOptions).toBeNull();
        expect(whatsNew._pending.newIds).toEqual(['newFeatureA']);
        expect(mocks.saved.length).toBe(1);
    });

    test('a hidden setting is not listed, switched off or recorded, and is new once offered', async () => {
        defineSchema(['newFeatureA', 'needsAnotherScript']);
        mocks.definitions.needsAnotherScript.hidden = true;
        mocks.settingValues.whatsNew_newDefaultsOff = true;
        mocks.stateRead = { found: true, value: { fork: 'Toollennium', version: '0.0.1', knownIds: [] } };
        await whatsNew.applyPolicy();
        expect(whatsNew._pending.newIds).toEqual(['newFeatureA']);
        expect(mocks.written.map(([id]) => id)).toEqual(['newFeatureA']);
        const saved = mocks.saved.at(-1)[1];
        expect(saved.knownIds).toEqual(['newFeatureA']);

        // Still hidden on the next load: nothing is announced
        mocks.stateRead = { found: true, value: { ...saved, unshownIds: [], unshownOff: [] } };
        whatsNew._pending = null;
        mocks.written = [];
        await whatsNew.applyPolicy();
        expect(whatsNew._pending).toBeNull();

        delete mocks.definitions.needsAnotherScript.hidden;
        await whatsNew.applyPolicy();
        expect(whatsNew._pending.newIds).toEqual(['needsAnotherScript']);
        expect(mocks.written.map(([id]) => id)).toEqual(['needsAnotherScript']);
    });

    test('a load whose settings fell back to defaults reconciles nothing and saves no state', async () => {
        defineSchema(['newFeatureA']);
        mocks.stateRead = { found: true, value: { fork: 'Toollennium', version: '0.0.1', knownIds: [] } };
        mocks.settingsLoaded = false;
        await whatsNew.applyPolicy();
        expect(mocks.lastChoiceOptions).toBeNull();
        expect(mocks.written).toEqual([]);
        expect(mocks.saved).toEqual([]);
        expect(whatsNew._pending).toBeNull();
    });
});

describe('a re-offered setting: not new, off for this player, shown once, never switched on', () => {
    const ID = 'simulateScrollEffects';
    // Everything on the shipped list is offered together; this block follows the scroll switch
    const BOOKS = 'networth_abilityBooksAsInventory';
    const PLANNER = 'scrollPlanner';
    const ALL = [ID, BOOKS, PLANNER];
    // What gets recorded: the plain id is round 1, round 2 of the scroll switch adds `#2`
    const KEYS = [ID, `${ID}#2`, BOOKS, PLANNER];
    // The state record, not the snapshot the popup's Reopen reads
    const saved = () => mocks.saved.filter(([key]) => key === 'whatsNew_state_char-1').at(-1)?.[1];
    const state = (extra = {}) => ({ ...CURRENT, knownIds: [ID, BOOKS, PLANNER, 'other'], ...extra });

    beforeEach(() => {
        // A checkboxWithButton in the real schema; shipping on since the default flipped
        mocks.definitions = {
            [ID]: { type: 'checkboxWithButton', default: true, label: 'Simulate', help: 'h' },
            [BOOKS]: { type: 'checkbox', default: true, label: 'Books', help: 'h' },
            [PLANNER]: { type: 'checkbox', default: true, label: 'Planner', help: 'h' },
            other: { type: 'checkbox', default: false },
        };
        domWindow.Toolasha = { ...CURRENT };
    });

    test('an older state with no offered list: a player who has it off is offered it, and it is recorded', async () => {
        mocks.stateRead = { found: true, value: state() };
        mocks.settingValues = { [ID]: false };

        await whatsNew.applyPolicy();

        expect(whatsNew._pending.reoffered).toEqual(ALL);
        expect(whatsNew._pending.newIds).toEqual([]);
        expect(saved().offeredIds).toEqual(KEYS);
        // Never the new-defaults machinery, and no value changed
        expect(mocks.written).toEqual([]);
    });

    test('a legacy record that already offered the plain ids: only round 2 of the scroll switch and the planner come back, once', async () => {
        // What the last build saved: plain ids, no round keys
        mocks.stateRead = { found: true, value: state({ offeredIds: [ID, BOOKS] }) };
        mocks.settingValues = { [ID]: false, [BOOKS]: false, [PLANNER]: false };

        await whatsNew.applyPolicy();

        expect(whatsNew._pending.reoffered).toEqual([ID, PLANNER]);
        // Nothing lost: the legacy plain ids stay, and the new keys are added
        expect(saved().offeredIds).toEqual([ID, BOOKS, `${ID}#2`, PLANNER]);
        expect(mocks.written).toEqual([]);

        // Next start reads what was just saved: nothing again
        mocks.stateRead = { found: true, value: saved() };
        whatsNew._pending = null;
        mocks.saved = [];
        await whatsNew.applyPolicy();
        expect(whatsNew._pending).toBeNull();
        expect(mocks.saved).toEqual([]);
    });

    test('the planner on: not shown but marked; the books switch is never re-shown to someone who saw it', async () => {
        mocks.stateRead = { found: true, value: state({ offeredIds: [ID, BOOKS] }) };
        mocks.settingValues = { [ID]: true, [BOOKS]: false, [PLANNER]: true };

        await whatsNew.applyPolicy();

        expect(whatsNew._pending).toBeNull();
        expect(saved().offeredIds).toEqual(expect.arrayContaining([PLANNER, `${ID}#2`, BOOKS]));
        expect(saved().offeredIds).toHaveLength(4);
    });

    test('a legacy plain-id record is saved with every earlier round, so plain-id readers see it as offered', async () => {
        mocks.stateRead = { found: true, value: state({ offeredIds: [ID] }) };
        await whatsNew.applyPolicy();

        // An older build offers whatever plain id is missing from the record
        expect(saved().offeredIds).toEqual(expect.arrayContaining([ID, BOOKS]));
    });

    test('a re-offer on an unchanged build does not claim a new version; a real update still says so', async () => {
        mocks.stateRead = { found: true, value: state() };
        await whatsNew.applyPolicy();
        expect(whatsNew._pending.headline).toBe('Settings worth another look');
        expect(whatsNew._pending.headline).not.toContain('New in');

        mocks.stateRead = { found: true, value: state({ version: '2.89.0' }) };
        await whatsNew.applyPolicy();
        expect(whatsNew._pending.headline).toBe('Updated 2.89.0 → 2.90.0');
    });

    test('the row says how many scrolls are already selected, since switching it on applies them at once', () => {
        const base = { headline: 'x', forkChanged: false, newIds: [], reoffered: [ID], turnedOff: new Set() };
        const detail = () => whatsNew.panel.querySelector('.toolasha-whats-new-reoffer-detail')?.textContent ?? null;

        domWindow.Toolasha = { ...CURRENT, Combat: { scrollSimulator: { getSelectedScrollCount: () => 3 } } };
        whatsNew._buildPanel(base);
        expect(detail()).toBe('3 scrolls already selected: switching this on applies them to your figures right away.');

        domWindow.Toolasha = { ...CURRENT, Combat: { scrollSimulator: { getSelectedScrollCount: () => 1 } } };
        whatsNew._buildPanel(base);
        expect(detail()).toBe('1 scroll already selected: switching this on applies it to your figures right away.');

        // None chosen, not loaded yet, or the combat bundle absent: no claim either way
        for (const count of [() => 0, () => null]) {
            domWindow.Toolasha = { ...CURRENT, Combat: { scrollSimulator: { getSelectedScrollCount: count } } };
            whatsNew._buildPanel(base);
            expect(detail()).toBeNull();
        }
        domWindow.Toolasha = { ...CURRENT };
        whatsNew._buildPanel(base);
        expect(detail()).toBeNull();
        expect(whatsNew.panel.textContent).toContain('Anything already chosen for it applies as soon as it is on');
        whatsNew.close();
    });

    test('the same build with nothing else new still speaks, once', async () => {
        mocks.stateRead = { found: true, value: state() };
        await whatsNew.applyPolicy();
        expect(whatsNew._pending.reoffered).toEqual(ALL);

        // Next start reads the state just saved
        mocks.stateRead = { found: true, value: saved() };
        whatsNew._pending = null;
        mocks.saved = [];
        await whatsNew.applyPolicy();

        expect(whatsNew._pending).toBeNull();
        expect(mocks.saved).toEqual([]);
    });

    test('it is not offered again after a later update either', async () => {
        mocks.stateRead = { found: true, value: state({ version: '2.89.0', offeredIds: KEYS }) };

        await whatsNew.applyPolicy();

        expect(whatsNew._pending.reoffered).toEqual([]);
        expect(whatsNew._pending.headline).toContain('Updated 2.89.0');
        expect(saved().offeredIds).toEqual(KEYS);
    });

    test('a player who has it on is offered nothing, but it is marked so turning it off later does not offer it', async () => {
        mocks.stateRead = { found: true, value: state() };
        mocks.settingValues = { [ID]: true, [BOOKS]: true, [PLANNER]: true };

        await whatsNew.applyPolicy();

        expect(whatsNew._pending).toBeNull();
        expect(saved().offeredIds).toEqual(KEYS);

        mocks.stateRead = { found: true, value: saved() };
        mocks.settingValues = { [ID]: false, [BOOKS]: false, [PLANNER]: false };
        mocks.saved = [];
        await whatsNew.applyPolicy();
        expect(whatsNew._pending).toBeNull();
    });

    test('a first run (fresh install or fresh alt) is not re-offered anything: it has the current default', async () => {
        mocks.answer = NO_CHANGE;

        await whatsNew.applyPolicy();

        expect(whatsNew._pending?.reoffered ?? []).toEqual([]);
        expect(saved().offeredIds).toEqual(KEYS);
    });

    test('a new version is a normal update with the offer alongside the new settings', async () => {
        mocks.definitions.brandNew = { type: 'checkbox', default: false };
        mocks.stateRead = { found: true, value: state({ version: '2.89.0' }) };

        await whatsNew.applyPolicy();

        expect(whatsNew._pending.newIds).toEqual(['brandNew']);
        expect(whatsNew._pending.reoffered).toEqual(ALL);
    });

    test('the new-settings hold-back never touches it, even with every other new switch held off', async () => {
        mocks.definitions.brandNewOn = { type: 'checkbox', default: true };
        mocks.stateRead = { found: true, value: state({ version: '2.89.0' }) };
        mocks.settingValues = { whatsNew_newDefaultsOff: true, [ID]: false };

        await whatsNew.applyPolicy();

        expect(mocks.written).toEqual([['brandNewOn', false]]);
        expect(whatsNew._pending.reoffered).toEqual(ALL);
        expect(whatsNew._pending.turnedOff).toEqual(new Set(['brandNewOn']));
    });

    test('with the popup turned off nothing is built, the offer is still recorded, and Reopen can show it', async () => {
        mocks.stateRead = { found: true, value: state() };
        mocks.settingValues = { whatsNew_showPopup: false };
        await whatsNew.applyPolicy();

        whatsNew.maybeShow();

        expect(whatsNew.panel).toBeNull();
        expect(saved().offeredIds).toEqual(KEYS);
        expect(whatsNew._shownData.reoffered).toEqual(ALL);
    });

    test('a read that failed, or settings that fell back to defaults, record nothing', async () => {
        mocks.stateRead = null;
        await whatsNew.applyPolicy();
        mocks.stateRead = { found: true, value: state() };
        mocks.settingsLoaded = false;
        await whatsNew.applyPolicy();

        expect(mocks.saved).toEqual([]);
        expect(whatsNew._pending).toBeNull();
    });

    test('an offered list from a newer build that names other ids is kept, not trimmed', async () => {
        mocks.stateRead = { found: true, value: state({ offeredIds: ['futureSetting'] }) };

        await whatsNew.applyPolicy();

        expect(saved().offeredIds).toEqual(['futureSetting', ...KEYS]);
    });

    test('the popup shows it under "Worth another look" with a live switch that changes only that setting', () => {
        whatsNew._buildPanel({
            headline: 'x',
            forkChanged: false,
            newIds: [],
            reoffered: [ID],
            turnedOff: new Set(),
            isNewcomer: false,
        });
        const section = whatsNew.panel.querySelector('.toolasha-whats-new-reoffered');

        expect(section.textContent).toContain('Worth another look');
        expect(section.textContent).toContain('Nothing was changed for you');
        expect(whatsNew.panel.textContent).not.toContain('New settings');
        const box = section.querySelector('input[type="checkbox"]');
        expect(box).toBeTruthy();
        expect(box.checked).toBe(false);
        expect(mocks.written).toEqual([]);

        box.checked = true;
        box.dispatchEvent(new domWindow.Event('change'));

        expect(mocks.written).toEqual([[ID, true]]);
        whatsNew.close();
    });

    test('new settings and the re-offer sit in separate sections, and an empty re-offer draws none', () => {
        const base = { headline: 'x', forkChanged: false, turnedOff: new Set(), isNewcomer: false };

        whatsNew._buildPanel({ ...base, newIds: ['other'], reoffered: [ID] });
        expect(whatsNew.panel.textContent).toContain('New settings');
        expect(whatsNew.panel.querySelectorAll('.toolasha-whats-new-reoffered')).toHaveLength(1);

        whatsNew._buildPanel({ ...base, newIds: ['other'], reoffered: [] });
        expect(whatsNew.panel.querySelector('.toolasha-whats-new-reoffered')).toBeNull();

        whatsNew._buildPanel({ ...base, newIds: ['other'] });
        expect(whatsNew.panel.querySelector('.toolasha-whats-new-reoffered')).toBeNull();
        whatsNew.close();
    });

    test('an id the schema no longer has draws nothing', () => {
        mocks.definitions = {};
        whatsNew._buildPanel({ headline: 'x', forkChanged: false, newIds: [], reoffered: [ID], turnedOff: new Set() });

        expect(whatsNew.panel.querySelector('.toolasha-whats-new-reoffered')).toBeNull();
        whatsNew.close();
    });
});

describe('new defaults off, and an older build that runs in between', () => {
    const OLD = { fork: 'Toollennium', version: '3.48.0' };
    const NEW = { fork: 'Toollennium', version: '3.96.0' };
    // The re-offered settings, already shown: they would speak on any build otherwise
    const OFFERED = [
        'simulateScrollEffects',
        'simulateScrollEffects#2',
        'networth_abilityBooksAsInventory',
        'scrollPlanner',
    ];
    const lastState = () => mocks.saved.filter(([key]) => key === 'whatsNew_state_char-1').at(-1)?.[1];

    beforeEach(() => {
        mocks.settingValues = { whatsNew_newDefaultsOff: true };
        domWindow.Toolasha = { ...NEW };
    });

    test('a default-on setting the player changed stays on; one they never touched is turned off', async () => {
        defineSchema(['mine', 'untouched']);
        mocks.stateRead = { found: true, value: { ...OLD, knownIds: [] } };
        mocks.playerChanged = { readable: true, ids: new Set(['mine']) };

        await whatsNew.applyPolicy();

        expect(mocks.written).toEqual([['untouched', false]]);
        expect(whatsNew._pending.newIds).toEqual(['mine', 'untouched']);
        expect([...whatsNew._pending.turnedOff]).toEqual(['untouched']);
    });

    test('a change record that cannot be read turns nothing off', async () => {
        defineSchema(['mine', 'untouched']);
        mocks.stateRead = { found: true, value: { ...OLD, knownIds: [] } };
        mocks.playerChanged = { readable: false, ids: new Set() };

        await whatsNew.applyPolicy();

        expect(mocks.written).toEqual([]);
    });

    describe('a device-wide setting, which one character would switch off for all of them', () => {
        const reconcile = async (otherStates) => {
            defineSchema(['shared', 'own']);
            mocks.sharedIds = ['shared'];
            mocks.stateRead = { found: true, value: { ...OLD, knownIds: [] } };
            mocks.otherStates = otherStates;
            await whatsNew.applyPolicy();
            return mocks.written;
        };

        test('stays as it is when another character already runs with it', async () => {
            const others = {
                'whatsNew_state_char-2': { ...NEW, knownIds: [] },
                'whatsNew_state_char-3': { ...NEW, knownIds: ['shared', 'own'] },
            };
            expect(await reconcile(others)).toEqual([['own', false]]);
            expect(whatsNew._pending.newIds).toEqual(['shared', 'own']);
            expect([...whatsNew._pending.turnedOff]).toEqual(['own']);
        });

        test('is held off when it is new to every character', async () => {
            const others = {
                'whatsNew_state_char-2': { ...NEW, knownIds: ['own'] },
                // Not characters: the cached popup, and a run with nobody logged in
                whatsNew_state_lastShown: { knownIds: ['shared'] },
                whatsNew_state_default: { knownIds: ['shared'] },
            };
            expect(await reconcile(others)).toEqual([
                ['shared', false],
                ['own', false],
            ]);
        });

        test('stays as it is when the other records cannot be listed or read', async () => {
            expect(await reconcile(null)).toEqual([['own', false]]);
            mocks.written = [];
            expect(await reconcile({ 'whatsNew_state_char-2': null })).toEqual([['own', false]]);
        });

        test('Keep my current settings on an old alt leaves it too', async () => {
            defineSchema(['shared', 'own']);
            mocks.sharedIds = ['shared'];
            mocks.otherStates = { 'whatsNew_state_char-2': { ...NEW, knownIds: ['shared'] } };
            mocks.answer = 'keepCurrent';
            await whatsNew._offerFirstRunChoice(['shared', 'own'], CURRENT);
            expect(Object.fromEntries(mocks.written)).toEqual({ whatsNew_newDefaultsOff: true, own: false });
            expect([...whatsNew._pending.turnedOff]).toEqual(['own']);
        });
    });

    test('a downgrade then an upgrade announces no old setting and flips nothing', async () => {
        // 3.96 had shown all three; the older build knows only the first
        mocks.stateRead = { found: true, value: { ...NEW, knownIds: ['a', 'b', 'c'], offeredIds: OFFERED } };
        domWindow.Toolasha = { ...OLD };
        defineSchema(['a']);

        await whatsNew.applyPolicy();

        expect(whatsNew._pending).toBeNull();
        expect(mocks.written).toEqual([]);
        // The version follows the build that ran; the known list does not shrink
        expect(lastState().version).toBe('3.48.0');
        expect(lastState().knownIds).toEqual(['a', 'b', 'c']);

        mocks.stateRead = { found: true, value: lastState() };
        mocks.saved = [];
        domWindow.Toolasha = { ...NEW };
        defineSchema(['a', 'b', 'c']);

        await whatsNew.applyPolicy();

        expect(whatsNew._pending.newIds).toEqual([]);
        expect(whatsNew._pending.headline).toBe('Updated 3.48.0 → 3.96.0');
        expect(mocks.written).toEqual([]);
    });

    test('a downgrade that meets a setting it has never seen still announces that one', async () => {
        defineSchema(['a', 'x']);
        mocks.stateRead = { found: true, value: { ...NEW, knownIds: ['a'], offeredIds: OFFERED } };
        domWindow.Toolasha = { ...OLD };

        await whatsNew.applyPolicy();

        expect(whatsNew._pending.newIds).toEqual(['x']);
        expect(whatsNew._pending.headline).toBe('Now running 3.48.0 (was 3.96.0)');
        expect(lastState().knownIds).toEqual(['a', 'x']);
    });

    test('a real upgrade lists what is genuinely new and turns off only the never-set default-on ones', async () => {
        defineSchema(['old', 'fresh', 'freshMine'], ['freshOff']);
        mocks.stateRead = { found: true, value: { ...OLD, knownIds: ['old'] } };
        mocks.playerChanged = { readable: true, ids: new Set(['freshMine']) };

        await whatsNew.applyPolicy();

        expect(whatsNew._pending.newIds).toEqual(['fresh', 'freshMine', 'freshOff']);
        expect(mocks.written).toEqual([['fresh', false]]);
        expect(lastState().knownIds).toEqual(['old', 'fresh', 'freshMine', 'freshOff']);
    });

    test('a saved state written before the list only grew still reconciles', async () => {
        defineSchema(['a', 'b']);
        mocks.stateRead = { found: true, value: { ...OLD } };

        await whatsNew.applyPolicy();

        expect(whatsNew._pending.newIds).toEqual(['a', 'b']);
        expect(lastState().knownIds).toEqual(['a', 'b']);
    });
});

describe('new settings a load recorded but never showed', () => {
    const OLD = { fork: 'Toollennium', version: '3.99.0' };
    const NEW = { fork: 'Toollennium', version: '3.100.0' };
    const OFFERED = [
        'simulateScrollEffects',
        'simulateScrollEffects#2',
        'networth_abilityBooksAsInventory',
        'scrollPlanner',
    ];
    const lastState = () => mocks.saved.filter(([key]) => key === 'whatsNew_state_char-1').at(-1)?.[1];
    beforeEach(() => {
        domWindow.Toolasha = { ...NEW };
        // Skip drawing: the popup's own tests cover it, and an opted-out popup still counts as delivered
        mocks.settingValues = { whatsNew_showPopup: false };
    });

    test('a same-version build (a dev build) that closes before its popup lists the setting on the next load', async () => {
        defineSchema(['old'], ['dot', 'hint']);
        mocks.stateRead = { found: true, value: { ...NEW, knownIds: ['old'], offeredIds: OFFERED } };

        await whatsNew.applyPolicy();
        expect(whatsNew._pending.newIds).toEqual(['dot', 'hint']);
        expect(lastState().knownIds).toEqual(['old', 'dot', 'hint']);
        expect(lastState().unshownIds).toEqual(['dot', 'hint']);

        // The page reloads before maybeShow: nothing is new any more, the record still says unshown
        mocks.stateRead = { found: true, value: lastState() };
        mocks.saved = [];
        whatsNew._pending = null;
        await whatsNew.applyPolicy();

        expect(whatsNew._pending.newIds).toEqual(['dot', 'hint']);
        expect(whatsNew._pending.headline).not.toBe('Settings worth another look');
        expect(lastState().unshownIds).toEqual(['dot', 'hint']);
    });

    test('the popup clears them, and the load after it is quiet', async () => {
        defineSchema(['old'], ['dot']);
        mocks.stateRead = { found: true, value: { ...NEW, knownIds: ['old'], offeredIds: OFFERED } };
        await whatsNew.applyPolicy();
        mocks.stateRead = { found: true, value: lastState() };

        whatsNew.maybeShow();
        await Promise.resolve();

        expect(mocks.updated).toHaveLength(1);
        expect(mocks.updated[0][0]).toBe('whatsNew_state_char-1');
        expect(mocks.updated[0][1].unshownIds).toEqual([]);
        expect(mocks.updated[0][1].knownIds).toEqual(['old', 'dot']);

        mocks.saved = [];
        mocks.updated = [];
        whatsNew._pending = null;
        await whatsNew.applyPolicy();
        expect(whatsNew._pending).toBeNull();
        expect(mocks.saved).toEqual([]);
    });

    test('a setting the policy turned off is not turned off again, and still reads "kept off"', async () => {
        mocks.settingValues = { whatsNew_showPopup: false, whatsNew_newDefaultsOff: true };
        mocks.playerChanged = { readable: true, ids: new Set() };
        defineSchema(['old', 'loud']);
        mocks.stateRead = { found: true, value: { ...OLD, knownIds: ['old'], offeredIds: OFFERED } };

        await whatsNew.applyPolicy();
        expect(mocks.written).toEqual([['loud', false]]);
        expect(lastState().unshownOff).toEqual(['loud']);

        // The player switches it back on before the reload that finally shows the popup
        mocks.written = [];
        mocks.stateRead = { found: true, value: lastState() };
        mocks.saved = [];
        whatsNew._pending = null;
        await whatsNew.applyPolicy();

        expect(mocks.written).toEqual([]);
        expect(whatsNew._pending.newIds).toEqual(['loud']);
        expect([...whatsNew._pending.turnedOff]).toEqual(['loud']);
    });

    test('one shown while another tab recorded a newer one clears only what was shown', async () => {
        defineSchema(['old'], ['dot']);
        mocks.stateRead = { found: true, value: { ...NEW, knownIds: ['old'], offeredIds: OFFERED } };
        await whatsNew.applyPolicy();
        // Another tab's newer build recorded its own unshown setting meanwhile
        mocks.stateRead = {
            found: true,
            value: {
                ...lastState(),
                knownIds: ['old', 'dot', 'other'],
                unshownIds: ['dot', 'other'],
                unshownOff: ['other'],
            },
        };

        whatsNew.maybeShow();
        await Promise.resolve();

        expect(mocks.updated[0][1].unshownIds).toEqual(['other']);
        expect(mocks.updated[0][1].unshownOff).toEqual(['other']);
    });

    test('a record an older build wrote (no unshown list) works as before', async () => {
        defineSchema(['old'], []);
        mocks.stateRead = { found: true, value: { ...NEW, knownIds: ['old'], offeredIds: OFFERED } };
        await whatsNew.applyPolicy();
        expect(whatsNew._pending).toBeNull();
        expect(mocks.saved).toEqual([]);
    });

    test('an unshown setting this build does not have is kept for the build that has it; junk is ignored', async () => {
        defineSchema(['old', 'dot'], []);
        mocks.stateRead = {
            found: true,
            value: {
                ...NEW,
                knownIds: ['old', 'dot', 'later'],
                offeredIds: OFFERED,
                unshownIds: ['later', 'dot', 7, 'dot'],
                unshownOff: ['later'],
            },
        };
        await whatsNew.applyPolicy();
        expect(whatsNew._pending.newIds).toEqual(['dot']);
        expect(lastState().unshownIds).toEqual(['later', 'dot']);
        expect(lastState().unshownOff).toEqual(['later']);
    });

    test('an older build in between, then the newer one: the setting is still listed', async () => {
        // The newer build recorded 'dot' and closed before its popup
        defineSchema(['old'], ['dot']);
        mocks.stateRead = { found: true, value: { ...NEW, knownIds: ['old'], offeredIds: OFFERED } };
        await whatsNew.applyPolicy();
        whatsNew._unshown = null;

        // An older build (without 'dot') runs, rewrites the record and shows its own popup
        domWindow.Toolasha = { ...OLD };
        defineSchema(['old'], []);
        mocks.stateRead = { found: true, value: lastState() };
        mocks.saved = [];
        whatsNew._pending = null;
        await whatsNew.applyPolicy();
        expect(lastState().unshownIds).toEqual(['dot']);
        whatsNew.maybeShow();
        await Promise.resolve();
        expect(mocks.updated).toEqual([]);

        // The newer build again
        domWindow.Toolasha = { ...NEW };
        defineSchema(['old'], ['dot']);
        mocks.stateRead = { found: true, value: lastState() };
        mocks.saved = [];
        whatsNew._pending = null;
        await whatsNew.applyPolicy();
        expect(whatsNew._pending.newIds).toEqual(['dot']);
    });

    test('a popup that lists other settings (the setup button) clears none of the unshown ones', async () => {
        defineSchema(['old'], ['dot']);
        mocks.stateRead = { found: true, value: { ...NEW, knownIds: ['old'], offeredIds: OFFERED } };
        await whatsNew.applyPolicy();
        mocks.stateRead = { found: true, value: lastState() };
        whatsNew._pending = { ...whatsNew._pending, newIds: [] };

        whatsNew.maybeShow();
        await Promise.resolve();

        expect(mocks.updated).toEqual([]);
    });

    test('the record is written under the key it was read from, even if the character changes meanwhile', async () => {
        defineSchema(['old'], ['dot']);
        mocks.stateRead = { found: true, value: { ...NEW, knownIds: ['old'], offeredIds: OFFERED } };
        const save = whatsNew._saveState;
        whatsNew._saveState = function (...args) {
            mocks.characterId = 'char-2';
            return save.apply(this, args);
        };
        try {
            await whatsNew.applyPolicy();
        } finally {
            whatsNew._saveState = save;
        }
        expect(mocks.saved.map(([key]) => key)).toEqual(['whatsNew_state_char-1']);
    });
});

describe('the close button under a finger', () => {
    test('is at least 28px each way', () => {
        vi.stubGlobal('matchMedia', (query) => ({ matches: query === '(pointer: coarse)' }));
        whatsNew._buildPanel({ headline: 'h', forkChanged: false, newIds: [], turnedOff: new Set() });
        const close = [...document.querySelectorAll('button')].find((b) => b.textContent === '×');
        expect([close.style.minWidth, close.style.minHeight]).toEqual(['28px', '28px']);
        whatsNew.close();
        vi.unstubAllGlobals();
    });
});
