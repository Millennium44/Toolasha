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
const TIME = /([Ii]nterval|[Dd]uration|TimeCost)$/;

/** Buffs whose flat boost is a plain number (points or levels); the flat boost of every other one is a share */
const FLAT_BUFF = /^\/buff_types\/(armor|tenacity|threat|\w+_resistance|\w+_level)$/;

const LABELS = {
    sellPrice: 'vendor price',
    hitpointRestore: 'hitpoints restored',
    manapointRestore: 'mana restored',
    cooldownDuration: 'cooldown',
    castDuration: 'cast time',
    recoveryDuration: 'recovery time',
    baseTimeCost: 'time per action',
    manaCost: 'mana cost',
    maxHitpoints: 'max hitpoints',
    baseDamageFlat: 'flat damage',
    itemLevel: 'item level',
    bulkMultiplier: 'items per action',
    isCoinifiable: 'can be coinified',
    transmuteSuccessRate: 'transmute success',
    decomposeItems: 'decompose',
    transmuteDropTable: 'transmute',
    unrefineDetail: 'unrefine',
    baseItemHrid: 'item',
    shardReturn: 'shards',
    hpRegenPer10: 'hp regen per 10 s',
    mpRegenPer10: 'mp regen per 10 s',
    count: 'amount',
    minCount: 'least amount',
    maxCount: 'most amount',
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
    'alchemyDetail',
]);

/** @returns {string} A field name or the end of an hrid as words */
const words = (text) =>
    String(text)
        .split('/')
        .pop()
        .replace(/_/g, ' ')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase();

/** @returns {string} An hrid's end in words; other text as it is */
const hridWords = (value) => (value.startsWith('/') ? words(value) : value);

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

/** The rows of a list as {@link describeChange} says them when a whole one came or went */
function rowText(row) {
    if (typeof row?.dropRate === 'number') return amountText(row.dropRate, '%');
    if (typeof row?.count === 'number') return amountText(row.count, '');
    return '';
}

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
    const buff = path.find((part) => part.includes('/buff_types/'));
    const base = field.replace(/LevelBonus$/, '');
    const perLevel = base !== field ? ' per level' : '';

    let label;
    if (path[0] === 'enhancementCosts') label = `enhancing cost${item ? `, ${name(item)}` : ''}`;
    else if (skill) label = `${words(skill)} level needed`;
    else if (buff && field !== buff) {
        label = `${words(buff)}${/Boost$/.test(base) ? '' : ` ${statLabel(base)}`}${perLevel}`;
    } else if (buff) label = `${words(buff)} buff`;
    else {
        // An amount of an item is said by the item's name; the kind of an effect only when all of it came or went
        const said = path.filter(
            (part) => part[0] !== '/' && !STRUCTURE.has(part) && !(item && /^(dropRate|count)$/.test(part))
        );
        label = said.map((part) => statLabel(part.replace(/LevelBonus$/, ''))).join(' ');
        if (item) label += `${label && ', '}${name(item)}`;
        label = label || words(field);
        label += perLevel;
    }

    const flat = base === 'flatBoost' && FLAT_BUFF.test(buff?.split('|').pop() ?? '');
    const unit = base === 'flatBoost' ? (flat ? '' : '%') : unitOf(field);
    const text = (value) => {
        // The copies leave out what is 0 or false
        if (value === undefined) {
            const kind = typeof (before ?? after);
            return kind === 'number' ? amountText(0, unit) : kind === 'boolean' ? 'no' : 'none';
        }
        if (typeof value === 'number') return amountText(value, unit);
        if (typeof value === 'string') return value.startsWith('/items/') ? name(value) : hridWords(value);
        if (Array.isArray(value)) return value.map(text).join(', ') || 'none';
        if (typeof value === 'object') return rowText(value) || 'some';
        return value ? 'yes' : 'no';
    };
    const isRow = (value) => value && typeof value === 'object' && !Array.isArray(value);
    if (after === undefined && isRow(before)) return `${label}: removed`;
    if (before === undefined && isRow(after)) {
        const amount = rowText(after);
        return `${label}: new${amount ? ` (${amount})` : ''}`;
    }
    return `${label}: ${text(before)} -> ${text(after)}`;
}
