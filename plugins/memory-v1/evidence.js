// Model coordinates are explicit story turns. Missing knowledge is not inferred from event time.

/** @typedef {'user'|'cat'} Subject */
/** @typedef {'shared'|Subject} Visibility */
/** @typedef {'active'|'cancelled'|'superseded'|'fulfilled'} TargetStatus */
/** @typedef {Readonly<Partial<Record<Subject, number>>>} KnowledgeTimes */
/** @typedef {Readonly<{
 *   id: string, sourceId: string, subjects: readonly Subject[], visibility: Visibility, branchId: string,
 *   quote?: string, summary?: string, occurredAt: number, knownAtBySubject: KnowledgeTimes, realTime: string,
 *   eventType: string, relatedIds: readonly string[], changesStateOf: string|null, supersedes: string|null,
 *   targetStatus: TargetStatus|null, tags?: readonly string[], source?: string, evidenceVersion?: number
 * }>} Experience */
/** @typedef {Readonly<{branchId: string, parentBranchId: string|null, forkedAt: number|null}>} Branch */

const subjects = /** @type {const} */ (['user', 'cat']);
const visibilities = /** @type {const} */ (['shared', ...subjects]);
const statuses = /** @type {const} */ (['active', 'cancelled', 'superseded', 'fulfilled']);
const experienceFields = new Set([
    'id', 'sourceId', 'subjects', 'visibility', 'branchId', 'quote', 'summary', 'occurredAt', 'knownAtBySubject',
    'realTime', 'eventType', 'relatedIds', 'changesStateOf', 'supersedes', 'targetStatus', 'tags', 'source', 'evidenceVersion',
]);
const branchFields = new Set(['branchId', 'parentBranchId', 'forkedAt']);
const modelId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}(?![\s\S])/;
const utcInstant = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/;
const sourceName = /^(?:desktop|mcp:[A-Za-z0-9][A-Za-z0-9._-]{0,63})(?![\s\S])/;

/** Source labels are transport metadata, not user-supplied narrative. @param {unknown} value @returns {value is string} */
export function isEvidenceSource(value) {
    return typeof value === 'string' && sourceName.test(value);
}

/** Copies ledger evidence without rewriting its original quote or filling unknown knowledge times.
 * @param {unknown} value @returns {Experience}
 */
export function normalizeExperience(value) {
    if (!plainRecord(value) || Object.keys(value).some(key => !experienceFields.has(key))) invalid('experience');
    const id = identifier(value.id, 'id');
    const sourceId = identifier(value.sourceId, 'sourceId');
    const involved = uniqueList(value.subjects, subjects.length, 'subjects', subject => member(subject, subjects, 'subjects'));
    if (!involved.length) invalid('subjects');
    const visibility = member(value.visibility, visibilities, 'visibility');
    const branchId = identifier(value.branchId, 'branchId');
    const quote = value.quote === undefined ? undefined : nonblank(value.quote, 64_000, 'quote');
    const summary = value.summary === undefined ? undefined : nonblank(value.summary, 16_000, 'summary');
    if (quote === undefined && summary === undefined) invalid('quote/summary');
    const occurredAt = storyTurn(value.occurredAt, 'occurredAt');
    const knownAtBySubject = knowledgeTimes(value.knownAtBySubject);
    const realTime = instant(value.realTime);
    const eventType = nonblank(value.eventType, 64, 'eventType');
    const relatedIds = uniqueList(value.relatedIds === undefined ? [] : value.relatedIds, 128, 'relatedIds', key => identifier(key, 'relatedIds'));
    const changesStateOf = value.changesStateOf == null ? null : identifier(value.changesStateOf, 'changesStateOf');
    const supersedes = value.supersedes == null ? null : identifier(value.supersedes, 'supersedes');
    const targetStatus = value.targetStatus == null ? null : member(value.targetStatus, statuses, 'targetStatus');
    if (changesStateOf !== null && targetStatus === null) invalid('targetStatus');
    const tags = value.tags === undefined ? undefined : uniqueList(value.tags, 32, 'tags', tag => nonblank(tag, 96, 'tags'));
    const { source, evidenceVersion } = value;
    if ((source !== undefined || evidenceVersion !== undefined)
        && (!isEvidenceSource(source) || typeof evidenceVersion !== 'number' || !Number.isSafeInteger(evidenceVersion)
            || evidenceVersion < 1)) invalid('provenance');

    return Object.freeze({
        id, sourceId, subjects: involved, visibility, branchId,
        ...(quote === undefined ? {} : { quote }), ...(summary === undefined ? {} : { summary }),
        occurredAt, knownAtBySubject, realTime, eventType, relatedIds, changesStateOf, supersedes, targetStatus,
        ...(tags === undefined ? {} : { tags }),
        ...(typeof source === 'string' && typeof evidenceVersion === 'number' ? { source, evidenceVersion } : {}),
    });
}

/** A root has no fork coordinate; a child must explicitly supply both parent and fork coordinate.
 * @param {unknown} value @returns {Branch}
 */
export function normalizeBranch(value) {
    if (!plainRecord(value) || Object.keys(value).some(key => !branchFields.has(key))) invalid('branch');
    const branchId = identifier(value.branchId, 'branchId');
    const parentBranchId = value.parentBranchId === null ? null : identifier(value.parentBranchId, 'parentBranchId');
    const forkedAt = parentBranchId === null && value.forkedAt === null ? null : storyTurn(value.forkedAt, 'forkedAt');
    if (parentBranchId === null && forkedAt !== null) invalid('root forkedAt');
    return Object.freeze({ branchId, parentBranchId, forkedAt });
}

/** Validates a normalized forest regardless of row order, without recursive ancestry walks.
 * @param {readonly Branch[]} branches
 */
export function validateBranches(branches) {
    const parents = new Map(branches.map(({ branchId, parentBranchId }) => [branchId, parentBranchId]));
    if (parents.size !== branches.length) invalid('duplicate branchId');
    const complete = new Set();

    for (const { branchId } of branches) {
        const visiting = new Set();
        let cursor = branchId;
        while (cursor !== null && !complete.has(cursor)) {
            if (visiting.has(cursor)) invalid('branch cycle');
            visiting.add(cursor);
            const parent = parents.get(cursor);
            if (parent === undefined) invalid('missing parentBranchId');
            cursor = parent;
        }
        for (const id of visiting) complete.add(id);
    }
}

/** Links resolve to already committed evidence or an earlier row in the same append batch.
 * Branch and viewpoint visibility are evaluated separately when reading evidence.
 * @param {Experience} exp @param {ReadonlyMap<string, Experience>} byId
 */
export function validateExperienceLinks(exp, byId) {
    if (byId.has(exp.id)) invalid('duplicate experience id');
    for (const id of [...exp.relatedIds, exp.changesStateOf, exp.supersedes]) {
        if (id !== null && (id === exp.id || !byId.has(id))) invalid('missing or self-referencing experience link');
    }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function plainRecord(value) {
    if (value === null || typeof value !== 'object') return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/** @param {unknown} value @param {string} field */
function identifier(value, field) {
    // IDs are model keys, not paths. Avoid legacy object-property names even in future indexes.
    if (typeof value !== 'string' || !modelId.test(value) || Object.hasOwn(Object.prototype, value)) invalid(field);
    return value;
}

/** @param {unknown} value @param {string} field */
function storyTurn(value, field) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(field);
    return value === 0 ? 0 : value;
}

/** @param {unknown} value @returns {KnowledgeTimes} */
function knowledgeTimes(value) {
    if (!plainRecord(value) || Object.keys(value).some(key => !subjects.some(subject => subject === key))) invalid('knownAtBySubject');
    /** @type {Partial<Record<Subject, number>>} */
    const result = {};
    for (const subject of subjects) {
        if (Object.hasOwn(value, subject)) result[subject] = storyTurn(value[subject], 'knownAtBySubject.' + subject);
    }
    return Object.freeze(result);
}

/** @param {unknown} value */
function instant(value) {
    const match = typeof value === 'string' ? utcInstant.exec(value) : null;
    if (!match || match[0] !== value) invalid('realTime');
    const canonical = match[1] + '.' + (match[2] ?? '').padEnd(3, '0') + 'Z';
    const milliseconds = Date.parse(canonical);
    if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== canonical) invalid('realTime');
    return canonical;
}

/** @template {string} T @param {unknown} value @param {readonly T[]} choices @param {string} field */
function member(value, choices, field) {
    const choice = choices.find(item => item === value);
    if (choice === undefined) invalid(field);
    return choice;
}

/** @param {unknown} value @param {number} maximum @param {string} field */
function nonblank(value, maximum, field) {
    if (typeof value !== 'string' || value.length > maximum || !value.trim()) invalid(field);
    return value;
}

/** @template T @param {unknown} value @param {number} maximum @param {string} field
 * @param {(item: unknown) => T} normalize @returns {readonly T[]}
 */
function uniqueList(value, maximum, field, normalize) {
    if (!Array.isArray(value) || value.length > maximum) invalid(field);
    const result = Array.from(value, normalize);
    if (new Set(result).size !== result.length) invalid(field);
    return Object.freeze(result);
}

/** @param {string} field @returns {never} */
function invalid(field) {
    throw new TypeError('Invalid memory evidence: ' + field);
}
