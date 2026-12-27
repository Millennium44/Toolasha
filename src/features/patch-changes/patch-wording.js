/**
 * A changed field of the game's tables in plain words: "stab accuracy: 18% -> 21%".
 *
 * A field this does not know is shown under its own name with its plain numbers. Nothing is called better or worse.
 */

/** Stats that are plain numbers; the others the pattern knows are fractions, shown as a percentage */
const FLAT = new Set([
    'armor',
    'waterResistance',
    'natureResistance',
    'fireResistance',
    'tenacity',
    'threat',
    'maxHitpoints',
    'maxManapoints',
    'abilityHaste',
    'foodSlots',
    'drinkSlots',
    'talismanSlots',
]);
const FRACTION =
    /(Accuracy|Damage|Evasion|Amplify|Penetration|Experience|Speed|Efficiency|Find|Success|Regen|Per10|Haste|Rate|Quantity|Concentration|Steal|Leech|Progress|Power|Ratio|Chance|Cap)$|^(blaze|bloom|ripple|curse|fury|pierce|weaken|mayhem|parry|finisher)$/;
/** Nanoseconds in the game's data */
const TIME = /(Interval|Duration|TimeCost)$/;

const LABELS = {
    sellPrice: 'vendor price',
    hitpointRestore: 'hitpoints restored',
    manapointRestore: 'mana restored',
    cooldownDuration: 'cooldown',
    castDuration: 'cast time',
    recoveryDuration: 'recovery time',
    baseTimeCost: 'time per action',
    manaCost: 'mana cost',
    baseDamageFlat: 'flat damage',
    baseDamageRatio: 'damage ratio',
    hpDrainRatio: 'life drain',
};
/** Parts of a path that only say where in the entry a field sits */
const STRUCTURE = new Set([
    'equipmentDetail',
    'combatStats',
    'noncombatStats',
    'consumableDetail',
    'abilityEffects',
    'buffs',
]);

/** @returns {string} A field name or the end of an hrid as words */
const words = (text) =>
    String(text)
        .split('/')
        .pop()
        .replace(/_/g, ' ')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase();

/** @returns {'%'|'s'|''} The unit of a field */
export function unitOf(field) {
    const base = field.replace(/LevelBonus$/, '');
    if (TIME.test(base)) return 's';
    return !FLAT.has(base) && (FRACTION.test(base) || base === 'ratioBoost') ? '%' : '';
}

/**
 * @param {number} value
 * @param {string} unit - As {@link unitOf}
 * @returns {string}
 */
export function amountText(value, unit) {
    const trim = (number) => Number(number.toPrecision(6)).toLocaleString('en-US', { maximumFractionDigits: 6 });
    if (unit === '%') return `${trim(value * 100)}%`;
    if (unit === 's') return `${trim(value / 1e9)} s`;
    return trim(value);
}

/**
 * A change of a stat, from and to.
 * @param {string} label
 * @param {number} before
 * @param {number} after
 * @param {string} unit
 * @returns {string}
 */
export const changeText = (label, before, after, unit) =>
    `${label}: ${amountText(before, unit)} -> ${amountText(after, unit)}`;

/** @returns {string} A stat's name in words */
export const statLabel = (stat) => LABELS[stat] || words(stat);

/**
 * One field change, described.
 * @param {{path: string[], before: *, after: *}} change - As `diffValue` gives it
 * @param {(hrid: string) => string} name
 * @returns {string}
 */
export function describeChange({ path, before, after }, name) {
    const field = path.at(-1);
    const item = path.find((part) => part.startsWith('/items/'));
    const skill = path.find((part) => part.startsWith('/skills/'));
    const buff = path.find((part) => part.startsWith('/buff_uniques/'));
    const base = field.replace(/LevelBonus$/, '');
    const perLevel = base !== field ? ' per level' : '';

    let label;
    if (path[0] === 'enhancementCosts') label = `enhancing cost${item ? `, ${name(item)}` : ''}`;
    else if (skill) label = `${words(skill)} level needed`;
    else if (buff && field !== buff) {
        label = `${words(buff)}${/Boost$/.test(base) ? '' : ` ${statLabel(base)}`}${perLevel}`;
    } else if (buff) label = `${words(buff)} buff`;
    else {
        // The kind of an ability's effect is said only when the whole effect came or went
        const said = path.filter((part, at) => !STRUCTURE.has(part) && (at === path.length - 1 || part[0] !== '/'));
        label = said.length ? said.map((part) => statLabel(part.replace(/LevelBonus$/, ''))).join(' ') : words(field);
        label += perLevel;
    }

    // A flat boost is a share, unless it counts levels
    const levels = [before, after].some((v) => typeof v === 'number' && Math.abs(v) >= 1);
    const unit = base === 'flatBoost' ? (levels ? '' : '%') : unitOf(field);
    const text = (value) => {
        // The copies leave a 0 out, so a number with nothing on one side came from 0
        if (value === undefined) return typeof (before ?? after) === 'number' ? amountText(0, unit) : 'none';
        if (typeof value === 'number') return amountText(value, unit);
        if (typeof value === 'string') return value.startsWith('/') ? words(value) : value;
        if (Array.isArray(value)) return value.map(text).join(', ') || 'none';
        if (typeof value === 'object') return typeof value.count === 'number' ? amountText(value.count, '') : 'new';
        return value ? 'yes' : 'no';
    };
    if (after === undefined && typeof before === 'object') return `${label}: removed`;
    if (before === undefined && typeof after === 'object' && !Array.isArray(after) && after.count === undefined) {
        return `${label}: new`;
    }
    return `${label}: ${text(before)} -> ${text(after)}`;
}
