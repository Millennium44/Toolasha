/** @vitest-environment happy-dom
 *
 * Ctrl+K "Market History" has to open the history window, not land on a settings row whose label is near.
 */
import { describe, test, expect, vi, afterEach } from 'vitest';

vi.mock('../../core/storage.js', () => ({
    default: {
        get: vi.fn(async (key, store, fallback = null) => fallback),
        set: vi.fn(async () => true),
        tryGet: vi.fn(async () => ({ found: false, value: null })),
        getJSON: vi.fn(async (key, store, fallback = null) => fallback),
        setJSON: vi.fn(async () => true),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'c1',
        getIsCharacterSwitching: () => false,
        getCurrentCharacterGameMode: () => 'standard',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: () => () => {},
        Z_MODAL: 1000,
    },
}));
vi.mock('./estimated-listing-age.js', () => ({ default: {} }));
vi.mock('./trade-ledger-store.js', () => ({ default: {} }));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    navigateToMarketplace: vi.fn(),
    visibleTabsContainer: vi.fn(() => null),
    insertTabInOrder: vi.fn(),
}));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('../ui/overlay-panel.js', () => ({ default: { settings: {}, listLayouts: async () => [] } }));

const { default: marketHistoryViewer } = await import('./market-history-viewer.js');
const { default: commandPalette } = await import('../ui/command-palette.js');

function typeAndEnter(query) {
    commandPalette.open();
    commandPalette.input.value = query;
    commandPalette.input.dispatchEvent(new Event('input', { bubbles: true }));
    commandPalette.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
}

afterEach(() => {
    commandPalette.close();
    marketHistoryViewer.disable();
    vi.restoreAllMocks();
});

describe('Market History from Ctrl+K', () => {
    test('Enter opens the history window while the feature is on', async () => {
        const open = vi.spyOn(marketHistoryViewer, 'openModal').mockResolvedValue();
        await marketHistoryViewer.initialize();

        typeAndEnter('Market History');

        expect(open).toHaveBeenCalledTimes(1);
    });

    test('a disabled viewer is no longer offered', async () => {
        const open = vi.spyOn(marketHistoryViewer, 'openModal').mockResolvedValue();
        await marketHistoryViewer.initialize();
        marketHistoryViewer.disable();

        commandPalette.open();

        expect(commandPalette.commands.map((c) => c.label)).not.toContain('Market History');
        expect(open).not.toHaveBeenCalled();
    });
});
