import { describe, it, expect } from 'vitest';
import { scanSource, indexGame, analyze, applyAllowlist, formatReport } from './audit-game-names.mjs';

const GAME_JS = `
  const a = "Item_item__2De2O", b = "Item_actionMenu__abcd1";
  const c = "MarketplacePanel_marketItems__x1Y2z";
  const el = document.getElementById("root");
`;
const GAME_CSS = '.Tooltip_tooltip__q9Zr1 { color: red } #game-only-id { top: 0 }';

const game = (wsTypes = []) =>
    indexGame({ js: [GAME_JS], css: [GAME_CSS], html: ['<div id="root"></div>'] }, new Set(wsTypes));
const run = (files, { declared = [], wsTypes = [], gameIndex = game(wsTypes), shared = new Map() } = {}) => {
    const facts = Object.entries(files).map(([name, src]) => scanSource(src, name, shared));
    return analyze(facts, gameIndex, new Set(declared));
};
const names = (items) => items.map((i) => i.name);

describe('game classes', () => {
    it('reports a prefix no game class matches, and one that is only a prefix of something longer', () => {
        const r = run({
            'a.js': `
                document.querySelector('[class*="Item_item"]');
                document.querySelector('[class*="Gone_component"]');
                document.querySelector('[class*="Item_act"]');
            `,
        });
        expect(names(r.classes.missing)).toEqual(['Gone_component']);
        expect(names(r.classes.prefixOnly)).toEqual(['Item_act']);
        expect(r.classes.prefixOnly[0].detail).toContain('Item_actionMenu');
    });

    it('ignores a class that is mentioned only in a comment', () => {
        const r = run({
            'a.js': `
                // the old spelling was Gone_component
                /* Gone_other and Gone_third */
                const x = 1;
            `,
        });
        expect(r.classes.missing).toEqual([]);
        expect(r.classes.total).toBe(0);
    });

    it('reads a class inside a template literal, with and without an expression', () => {
        const r = run({
            'a.js': 'const s = `[class*="Gone_template"] > .x-${n} [class*="Item_item"]`; const t = `Gone_tail${n}`;',
        });
        expect(names(r.classes.missing)).toEqual(['Gone_tail', 'Gone_template']);
    });

    it('does not take the first argument of domObserver.onClass or onReady for a class', () => {
        const r = run({
            'a.js': `
                domObserver.onClass('MyFeature_watcher', 'Item_item', () => {});
                domObserver.onReady('MyFeature_ready', () => {});
            `,
        });
        expect(r.classes.missing).toEqual([]);
    });
});

describe('setting keys', () => {
    it('reports an undeclared key that is read and a declared key nothing reads', () => {
        const r = run(
            {
                'a.js': `
                    config.getSetting('known_key');
                    config.getSettingValue('typo_key', 1);
                    config.isFeatureEnabled('feature_toggle');
                `,
            },
            { declared: ['known_key', 'feature_toggle', 'dead_key'] }
        );
        expect(names(r.settings.undeclared)).toEqual(['typo_key']);
        expect(r.settings.undeclared[0].sites[0]).toBe('a.js:3 getSettingValue');
        expect(names(r.settings.unread)).toEqual(['dead_key']);
    });

    it('resolves a key held in a same-file constant and in an imported one', () => {
        const r = run(
            {
                'a.js': `
                    const LOCAL = 'local_missing';
                    config.getSetting(LOCAL);
                    config.getSetting(IMPORTED);
                    config.getSetting(someFunction());
                    config.getSetting(\`dyn_\${x}\`);
                `,
            },
            { shared: new Map([['IMPORTED', 'imported_missing']]) }
        );
        expect(names(r.settings.undeclared)).toEqual(['imported_missing', 'local_missing']);
        expect(r.settings.unresolved).toBe(2);
    });

    it('does not count the schema or presets as a reader, but any other file that names the key', () => {
        const r = run(
            {
                'src/core/settings-schema.js': `export const x = { only_schema: { id: 'only_schema' } };`,
                'src/core/setting-presets.js': `export const P = ['only_preset'];`,
                'src/features/f.js': `registry.push({ setting: 'read_elsewhere' });`,
            },
            { declared: ['only_schema', 'only_preset', 'read_elsewhere'] }
        );
        expect(names(r.settings.unread)).toEqual(['only_preset', 'only_schema']);
    });

    it('treats a feature toggle key as declared and reports a toggle naming an undeclared setting', () => {
        const r = run(
            {
                'a.js': `
                    const features = { myToggle: { enabled: true, settingKey: 'real_setting' }, orphan: { enabled: true, settingKey: 'gone_setting' } };
                    config.isFeatureEnabled('myToggle');
                    config.isFeatureEnabled('orphan');
                `,
            },
            { declared: ['real_setting'] }
        );
        expect(r.settings.undeclared).toEqual([]);
        expect(names(r.settings.toggleOrphans)).toEqual(['orphan -> gone_setting']);
    });
});

describe('element ids', () => {
    it('finds an id created by innerHTML, assignment, setAttribute, a property or a helper argument', () => {
        const r = run({
            'a.js': `
                box.innerHTML = '<div id="from-html"></div>';
                el.id = 'from-assign';
                other.setAttribute('id', 'from-attr');
                make({ id: 'from-prop' });
                addStyles(css, 'from-styles');
                const HELPER_ID = 'from-helper';
                button('from-helper2', 'Go');
                for (const id of ['from-html', 'from-assign', 'from-attr', 'from-prop', 'from-styles', 'from-helper', 'from-helper2']) {
                    document.getElementById(id);
                }
                document.getElementById('from-html');
                document.getElementById('from-assign');
                document.getElementById('from-attr');
                document.getElementById('from-prop');
                document.getElementById('from-styles');
                document.querySelector('#from-helper2');
            `,
        });
        expect(r.ids.missing).toEqual([]);
    });

    it('reports an id nothing creates, and accepts one the game files contain', () => {
        const r = run({
            'a.js': `
                document.getElementById('nobody-makes-this');
                document.querySelector('#nobody-selector');
                document.querySelector('a[href="#in-attribute"]');
                document.getElementById('root');
                document.querySelector('#game-only-id');
            `,
        });
        expect(names(r.ids.missing)).toEqual(['nobody-makes-this', 'nobody-selector']);
    });

    it('matches an id built from a prefix and counts a fully dynamic lookup as unresolved', () => {
        const r = run({
            'a.js': `
                list.innerHTML = \`<li id="row-\${n}"></li>\`;
                document.getElementById(\`row-\${n}\`);
                document.getElementById(\`lost-\${n}\`);
                document.getElementById(someId);
            `,
        });
        expect(names(r.ids.missing)).toEqual(['lost-']);
        expect(r.ids.unresolved).toBe(1);
    });
});

describe('events', () => {
    it('reports a websocket type with no game handler and no sender, and accepts a game type', () => {
        const r = run(
            {
                'a.js': `
                    webSocketHook.on('known_message', h);
                    webSocketHook.on('client_only_message', h);
                    webSocketHook.on('synthetic', h);
                    webSocketHook.on('*', h);
                    this.emit('synthetic', {});
                `,
            },
            { wsTypes: ['known_message'] }
        );
        expect(names(r.events.wsNoSender)).toEqual(['client_only_message']);
    });

    it('reports an internal event and a custom DOM event that nothing sends', () => {
        const r = run({
            'a.js': `
                dataManager.on('sent_event', h);
                dataManager.on('lonely_event', h);
                dataManager.emit('sent_event', {});
                document.addEventListener('mwi-sent', h);
                document.addEventListener('mwi-lonely', h);
                document.addEventListener('click', h);
                document.dispatchEvent(new CustomEvent('mwi-sent'));
            `,
        });
        expect(names(r.events.emitterNoSender)).toEqual(['lonely_event']);
        expect(names(r.events.domNoSender)).toEqual(['mwi-lonely']);
    });

    it('resolves a listener whose type is held in a constant', () => {
        const r = run(
            { 'a.js': `webSocketHook.on(SOME_TYPE, h); webSocketHook.on(unknownThing, h);` },
            { shared: new Map([['SOME_TYPE', 'const_message']]) }
        );
        expect(names(r.events.wsNoSender)).toEqual(['const_message']);
        expect(r.events.unresolved).toBe(1);
    });
});

describe('allowlist', () => {
    const report = () => run({ 'a.js': `document.querySelector('[class*="Gone_one"], [class*="Gone_two"]');` });

    it('hides listed findings, counts them, and keeps the new ones', () => {
        const { report: shown, hidden, stale } = applyAllowlist(report(), { 'class:Gone_one': 'verified harmless' });
        expect(names(shown.classes.missing)).toEqual(['Gone_two']);
        expect(hidden).toBe(1);
        expect(stale).toEqual([]);
    });

    it('names an entry that no longer matches anything', () => {
        const { stale } = applyAllowlist(report(), { 'class:Gone_one': 'a', 'class:Renamed_away': 'b' });
        expect(stale).toEqual(['class:Renamed_away']);
    });

    it('hides an id finding when every site is in an allowlisted file', () => {
        const r = run({
            'sim.js': `document.getElementById('sim-only');`,
            'a.js': `document.getElementById('sim-only'); document.getElementById('other-missing');`,
            'b.js': `document.getElementById('sim-only2');`,
        });
        const { report: shown } = applyAllowlist(r, { 'id-file:b.js': 'external page' });
        expect(names(shown.ids.missing)).toEqual(['other-missing', 'sim-only']);
    });

    it('formats a report with each section and the hidden count', () => {
        const { report: shown, hidden, stale } = applyAllowlist(report(), { 'class:Gone_one': 'x' });
        const text = formatReport(shown, { hidden, stale });
        expect(text).toContain('== 1. Game classes ==');
        expect(text).toContain('Gone_two');
        expect(text).not.toContain('Gone_one  at');
        expect(text).toContain('Allowlisted findings hidden: 1');
    });
});
