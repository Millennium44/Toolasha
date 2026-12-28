/**
 * Made-up pages for the replay lab's checks: for each check at least one page it must flag and the near misses it must
 * leave alone. stop-test.mjs draws them in a real browser, since none of this can be seen without layout.
 */
const PANEL = 'position:fixed;left:20px;top:20px;box-sizing:border-box;background:#111;color:#eee;font:14px Roboto;';
const panel = (style, body) => `<div id="panel" data-toolasha-surface="panel" style="${PANEL}${style}">${body}</div>`;
const rows = (n, text = 'Cheese 12,345') => Array.from({ length: n }, (_, i) => `<div>${text} ${i}</div>`).join('');
const cells = (n, style = '') => Array.from({ length: n }, () => `<td style="${style}">1,234,567</td>`).join('');

/** `flags`: the check named must give at least one row (`bad`), or none (`near`) */
export const FIXTURES = [
    // C1
    {
        check: 'C1',
        bad: 'centered and wider than the phone',
        view: 'phone',
        html: panel('left:50%;transform:translateX(-50%);width:460px', rows(3)),
    },
    {
        check: 'C1',
        bad: 'taller than a phone on its side',
        view: 'landscape',
        html: panel('top:50%;transform:translateY(-50%);height:420px;width:300px', rows(3)),
    },
    {
        check: 'C1',
        bad: 'a box on a backdrop wider than the phone',
        view: 'phone',
        html: `<div data-toolasha-surface="modal" style="position:fixed;inset:0;display:flex;align-items:center;justify-content:center"><div id="box" style="width:500px;flex:none">${rows(2)}</div></div>`,
    },
    {
        check: 'C1',
        near: 'the same box capped to the window',
        view: 'phone',
        html: panel('left:50%;transform:translateX(-50%);width:460px;max-width:calc(100vw - 16px)', rows(3)),
    },
    {
        check: 'C1',
        near: 'hidden, off to the side',
        view: 'phone',
        html: panel('left:auto;right:-600px;visibility:hidden;width:300px', rows(3)),
    },
    {
        check: 'C1',
        near: 'placed by a measurement that was zero, and small enough',
        view: 'phone',
        html: panel('left:300px;width:300px', rows(3)),
    },
    {
        check: 'C1',
        near: 'a tall box on a backdrop that scrolls',
        view: 'phone',
        html: `<div data-toolasha-surface="modal" style="position:fixed;inset:0;overflow-y:auto"><div id="box" style="height:1500px;width:300px">${rows(2)}</div></div>`,
    },
    // C2
    {
        check: 'C2',
        bad: 'a line cut at the side with nothing to show it',
        view: 'phone',
        html: panel(
            'width:200px',
            '<div class="t" style="overflow:hidden;white-space:nowrap">Grandmaster Cheesesmithing Charm</div>'
        ),
    },
    {
        check: 'C2',
        bad: 'an ellipsis that leaves two letters',
        view: 'phone',
        html: panel(
            'width:200px',
            '<div class="t" style="width:32px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">Grandmaster Cheesesmithing Charm</div>'
        ),
    },
    {
        check: 'C2',
        bad: 'an ellipsis that leaves seven letters of thirty',
        view: 'phone',
        html: panel(
            'width:200px',
            '<div class="t" style="width:78px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">Grandmaster Cheesesmithing Charm</div>'
        ),
    },
    {
        check: 'C2',
        bad: 'lines below a box that cannot scroll',
        view: 'phone',
        html: panel('width:200px', `<div class="t" style="height:50px;overflow:hidden">${rows(6)}</div>`),
    },
    {
        check: 'C2',
        near: 'an ellipsis that leaves most of the name',
        view: 'phone',
        html: panel(
            'width:300px',
            '<div class="t" style="width:170px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">Grandmaster Cheesesmithing Charm</div>'
        ),
    },
    {
        check: 'C2',
        near: 'an ellipsis box whose text fits',
        view: 'phone',
        html: panel(
            'width:300px',
            '<div class="t" style="width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">Axe</div>'
        ),
    },
    {
        check: 'C2',
        near: 'a list that scrolls',
        view: 'phone',
        html: panel('width:200px', `<div style="height:50px;overflow:auto">${rows(6)}</div>`),
    },
    {
        check: 'C2',
        near: 'folded to nothing',
        view: 'phone',
        html: panel('width:200px', `<div style="height:0;overflow:hidden">${rows(6)}</div>`),
    },
    {
        check: 'C2',
        near: 'a line height tighter than the font',
        view: 'phone',
        html: panel('width:200px', '<div style="height:13px;line-height:13px;overflow:hidden">Cheese</div>'),
    },
    // C3
    {
        check: 'C3',
        bad: 'a row of figures that does not wrap',
        view: 'phone',
        html: panel(
            'width:300px;padding:12px',
            '<div id="row" style="display:flex;gap:20px;white-space:nowrap"><span>Total 1,234,567</span><span>High 2,345,678</span><span>Low 1,000,000</span></div>'
        ),
    },
    {
        check: 'C3',
        bad: 'a canvas taller than its box',
        view: 'phone',
        html: panel(
            'width:300px;height:300px',
            '<div style="height:60px"><canvas width="200" height="150"></canvas></div><div>under it</div>'
        ),
    },
    {
        check: 'C3',
        bad: 'a table that eats the margin of its panel',
        view: 'phone',
        html: panel(
            'width:300px;padding:16px',
            `<table style="width:100%;border-collapse:collapse"><tr>${cells(4, 'padding:0;min-width:69px;text-align:right')}</tr></table>`
        ),
    },
    {
        check: 'C3',
        near: 'the same row, wrapping',
        view: 'phone',
        html: panel(
            'width:300px;padding:12px',
            '<div id="row" style="display:flex;flex-wrap:wrap;gap:4px 20px;white-space:nowrap"><span>Total 1,234,567</span><span>High 2,345,678</span><span>Low 1,000,000</span></div>'
        ),
    },
    {
        check: 'C3',
        near: 'a table as wide as the space it has',
        view: 'phone',
        html: panel(
            'width:300px;padding:16px;overflow-y:auto',
            `<table style="width:100%;border-collapse:collapse"><tr>${cells(4, 'padding:0 1px;font-size:12px')}</tr></table>`
        ),
    },
    {
        check: 'C3',
        near: 'a count badge on the corner of a button',
        view: 'phone',
        html: panel(
            'width:300px;padding:12px',
            '<div style="position:relative;width:40px;height:30px">Bag<span style="position:absolute;right:-12px;top:-8px">12</span></div>'
        ),
    },
    {
        check: 'C3',
        near: 'a row that runs edge to edge on purpose',
        view: 'phone',
        html: panel(
            'width:300px;padding:12px',
            '<div style="margin:0 -12px;background:#333">A heading that uses the full width of box</div>'
        ),
    },
    // C4
    {
        check: 'C4',
        bad: 'two texts in one place',
        view: 'phone',
        html: panel(
            'width:300px;height:200px',
            '<div style="height:20px"><div>All-Time High 12,345</div><div style="margin-top:-14px">Lowest 9,876</div></div>'
        ),
    },
    {
        check: 'C4',
        bad: 'a strip over a button',
        view: 'phone',
        html: panel(
            'width:300px;height:200px',
            '<button id="save" style="width:80px;height:30px">Save</button><div style="position:absolute;left:0;top:0;width:200px;height:40px;background:#444"></div>'
        ),
    },
    {
        check: 'C4',
        near: 'an opened menu over a line of text',
        view: 'phone',
        html: panel(
            'width:300px;height:200px',
            '<div>All-Time High 12,345</div><div style="position:absolute;left:0;top:0;background:#222;width:160px">Pick a side</div>'
        ),
    },
    {
        check: 'C4',
        near: 'text beside text',
        view: 'phone',
        html: panel(
            'width:300px;height:200px',
            '<span>High</span><span>Low</span><div>Below</div><button><b>Buy</b></button>'
        ),
    },
    {
        check: 'C4',
        near: 'a button scrolled out of its list',
        view: 'phone',
        html: panel(
            'width:300px;height:200px',
            `<div style="height:60px;overflow:auto">${rows(8)}<button>Buy</button></div><div>Total under the list</div>`
        ),
    },
    // C5
    {
        check: 'C5',
        bad: 'a phone panel with two wide tables',
        view: 'phone',
        html: panel(
            'width:300px;height:400px;overflow:auto',
            `<table><tr>${cells(6)}</tr></table><p>Then</p><table><tr>${cells(6)}</tr></table>`
        ),
    },
    {
        check: 'C5',
        near: 'one wide table in a wrapper of its own',
        view: 'phone',
        html: panel(
            'width:300px',
            `<p>Prices</p><div style="overflow-x:auto"><table><tr>${cells(6)}</tr><tr>${cells(6)}</tr></table></div>`
        ),
    },
    {
        check: 'C5',
        near: 'a strip of tabs',
        view: 'phone',
        html: panel(
            'width:300px',
            `<div style="overflow-x:auto;display:flex">${'<button style="flex:none">Materials</button>'.repeat(8)}</div>`
        ),
    },
    // C6
    {
        check: 'C6',
        bad: 'a chart squeezed flat',
        view: 'phone',
        html: panel(
            'width:300px;height:300px;display:flex;flex-direction:column',
            `<div style="flex:1;min-height:0"><canvas width="280" height="200"></canvas></div><div style="flex:none;height:295px">${rows(3)}</div>`
        ),
    },
    {
        check: 'C6',
        bad: 'a list one line tall',
        view: 'phone',
        html: panel('width:300px;height:300px', `<div style="height:14px;overflow-y:auto">${rows(9)}</div>`),
    },
    {
        check: 'C6',
        near: 'a chart with room',
        view: 'phone',
        html: panel(
            'width:300px;height:300px',
            '<div style="height:200px"><canvas width="280" height="200"></canvas></div>'
        ),
    },
    {
        check: 'C6',
        near: 'a small line chart drawn small',
        view: 'phone',
        html: panel('width:300px', '<div style="height:18px"><canvas width="80" height="18"></canvas></div>'),
    },
    {
        check: 'C6',
        near: 'a folded list',
        view: 'phone',
        html: panel('width:300px', `<div style="height:0;overflow-y:auto">${rows(9)}</div>`),
    },
    // C7
    {
        check: 'C7',
        bad: 'a number cut in two lines',
        view: 'phone',
        html: panel('width:300px', '<div style="width:40px;word-break:break-all">1234567890</div>'),
    },
    {
        check: 'C7',
        near: 'a line that breaks between words',
        view: 'phone',
        html: panel('width:300px', '<div style="width:70px">Total damage dealt to all</div>'),
    },
    {
        check: 'C7',
        near: 'a word that says where it may break',
        view: 'phone',
        html: panel('width:300px', '<div style="width:60px">Cheese&shy;smithing Cheese<wbr>smithing</div>'),
    },
    {
        check: 'C7',
        near: 'an address',
        view: 'phone',
        html: panel('width:300px', '<div style="width:60px;word-break:break-all">milky/way/idle/items/cheese</div>'),
    },
    // C8
    {
        check: 'C8',
        bad: 'Save under the bottom of the window',
        view: 'landscape',
        html: panel(
            'top:50%;transform:translateY(-50%);height:460px;width:300px',
            '<div style="height:410px">Rows</div><button id="save">Save</button>'
        ),
    },
    {
        check: 'C8',
        bad: 'a close button cut away by its header',
        view: 'phone',
        html: panel(
            'width:300px;overflow:hidden',
            '<div style="display:flex;width:420px"><span style="flex:1">Title</span><button id="close">×</button></div>'
        ),
    },
    {
        check: 'C8',
        near: 'Save at the end of a list that scrolls',
        view: 'landscape',
        html: panel('top:10px;height:300px;width:300px;overflow-y:auto', `${rows(40)}<button id="save">Save</button>`),
    },
    { check: 'C8', near: 'a panel with no close button', view: 'phone', html: panel('width:300px', rows(3)) },
];
