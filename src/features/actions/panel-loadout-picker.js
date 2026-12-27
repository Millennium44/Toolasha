/**
 * Reads the action panel's own Loadout picker through React.
 */

import { loadoutStore } from '../skilling-optimizer/skilling-setup.js';

/** The values of a picker's options, however the game nests them */
function optionValues(children, out = []) {
    if (Array.isArray(children)) children.forEach((child) => optionValues(child, out));
    else if (children && typeof children === 'object') out.push(children.props?.value);
    return out;
}

/** The option values of a fiber that is the Loadout picker, else null */
function pickerValues(fiber, known) {
    const props = fiber.memoizedProps;
    if (typeof props?.onChange !== 'function') return null;
    if (props.value === '' || props.value === null || !Number.isFinite(Number(props.value))) return null;
    const values = optionValues(props.children).map(String);
    if (!values.some((value) => known.has(value))) return null;
    return values.every((value) => value === '0' || known.has(value)) ? values : null;
}

function rootFiber() {
    const container = document.getElementById('root')?._reactRootContainer;
    return container?.current || container?._internalRoot?.current || null;
}

/** The first DOM element a fiber renders */
function hostOf(fiber) {
    let host = fiber;
    while (host && !(host.stateNode instanceof Element)) host = host.child;
    return host?.stateNode || null;
}

/** The fiber a remembered path leads to in the tree on screen now (a kept fiber may be a stale alternate) */
function follow(path) {
    let fiber = rootFiber();
    for (const index of path) {
        fiber = fiber?.child;
        for (let i = 0; i < index; i++) fiber = fiber?.sibling;
    }
    return fiber || null;
}

/** Walk the whole tree for the picker under a panel: the fiber, its option values and the path to it */
function search(panel, known) {
    const stack = [{ fiber: rootFiber(), trail: null, inside: false }];
    let guard = 0;
    while (stack.length && guard++ < 500000) {
        const { fiber, trail, inside } = stack.pop();
        if (!fiber) continue;
        const values = inside ? pickerValues(fiber, known) : null;
        if (values) {
            const path = [];
            for (let step = trail; step; step = step.up) path.unshift(step.index);
            return { fiber, values, path };
        }
        if (fiber.sibling && trail) {
            stack.push({ fiber: fiber.sibling, trail: { index: trail.index + 1, up: trail.up }, inside });
        }
        stack.push({ fiber: fiber.child, trail: { index: 0, up: trail }, inside: inside || fiber.stateNode === panel });
    }
    return null;
}

/**
 * The action panel's own Loadout picker: the one controlled component under the panel whose options are saved
 * loadout ids (and 0, "No Loadout"). Found by those values, so the game's language does not matter. This is the only
 * place that knows the picker's shape; null when it cannot be told apart.
 *
 * @param {Element} panel
 * @param {WeakMap<Element, Object>} [found] - Where earlier searches ended, so a redraw does not walk the whole tree.
 *   A panel with no picker is remembered too, until its entry is deleted
 * @returns {{id: number, offered: Set<string>, element: Element|null, choose: function(number): void}|null}
 */
export function readPanelLoadoutChoice(panel, found = new WeakMap()) {
    const known = new Set(
        loadoutStore()
            .getAllSnapshots()
            .map((snapshot) => String(snapshot.id))
    );
    if (!known.size) return null;
    const last = found.get(panel);
    if (last && !last.path) return null;

    let fiber = last ? follow(last.path) : null;
    let values = fiber ? pickerValues(fiber, known) : null;
    if (!values || hostOf(fiber) !== last.element || !panel.contains(last.element)) {
        const hit = search(panel, known);
        if (!hit) {
            found.set(panel, {});
            return null;
        }
        ({ fiber, values } = hit);
        found.set(panel, { path: hit.path, element: hostOf(fiber) });
    }
    const props = fiber.memoizedProps;
    return {
        id: Number(props.value),
        offered: new Set(values),
        element: hostOf(fiber),
        choose: (id) => props.onChange({ target: { value: id } }, null),
    };
}
