/**
 * Give the page a React root whose fiber tree keys each `<tr>` of a tbody the way the game's
 * My Listings table does (measured live: key = listing id string, tr.return = the tbody).
 * @param {Element} tbody - A tbody attached to the document
 * @param {Map<Element, string|null>|Array<[Element, string|null]>} keys - Row to key (null = no key)
 */
export function installRowKeys(tbody, keys) {
    let root = document.getElementById('root');
    if (!root) {
        root = document.createElement('div');
        root.id = 'root';
        document.body.append(root);
    }
    const tbodyFiber = { tag: 5, stateNode: tbody, key: null, child: null, sibling: null };
    let prev = null;
    for (const [row, key] of keys) {
        const fiber = { tag: 5, stateNode: row, key, child: null, sibling: null, return: tbodyFiber };
        if (prev) prev.sibling = fiber;
        else tbodyFiber.child = fiber;
        prev = fiber;
    }
    const rootFiber = { tag: 3, stateNode: root, child: tbodyFiber, sibling: null };
    tbodyFiber.return = rootFiber;
    root._reactRootContainer = { current: rootFiber };
}

/** Remove the fake React root again. */
export function removeRowKeys() {
    const root = document.getElementById('root');
    if (root) delete root._reactRootContainer;
}
