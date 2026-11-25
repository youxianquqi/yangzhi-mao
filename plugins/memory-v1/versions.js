/** @typedef {Record<string, number>} Counters */
/** @typedef {{userCardVersion:number, factVersions:Counters, experienceVersions:Counters, branchVersion:Counters}} EvidenceVersions */
/** @typedef {{userCard?:boolean, facts?:string[], experiences?:string[], branches?:string[]}} VersionScope */
/** @typedef {Partial<EvidenceVersions>} VersionSnapshot */

/** @returns {EvidenceVersions} Independent counters, with unseen keys at version zero. */
export function createVersions() {
    return { userCardVersion: 0, factVersions: dictionary(), experienceVersions: dictionary(), branchVersion: dictionary() };
}

/** @param {EvidenceVersions} versions @param {VersionScope} scope @returns {EvidenceVersions} */
export function bumpVersions(versions, scope) {
    return {
        userCardVersion: scope.userCard ? increment(versions.userCardVersion) : versions.userCardVersion,
        factVersions: bumpKeys(versions.factVersions, scope.facts),
        experienceVersions: bumpKeys(versions.experienceVersions, scope.experiences),
        branchVersion: bumpKeys(versions.branchVersion, scope.branches),
    };
}

/** Captures only the facts, experiences and branches the task actually depends on.
 * @param {EvidenceVersions} versions @param {VersionScope} scope @returns {VersionSnapshot}
 */
export function captureVersions(versions, scope) {
    /** @type {VersionSnapshot} */
    const snapshot = {};
    if (scope.userCard) snapshot.userCardVersion = versions.userCardVersion;
    if (scope.facts?.length) snapshot.factVersions = captureKeys(versions.factVersions, scope.facts);
    if (scope.experiences?.length) snapshot.experienceVersions = captureKeys(versions.experienceVersions, scope.experiences);
    if (scope.branches?.length) snapshot.branchVersion = captureKeys(versions.branchVersion, scope.branches);
    return snapshot;
}

/** @param {EvidenceVersions} versions @param {VersionSnapshot} snapshot @returns {boolean} */
export function versionsMatch(versions, snapshot) {
    return (snapshot.userCardVersion === undefined || versions.userCardVersion === snapshot.userCardVersion)
        && matchKeys(versions.factVersions, snapshot.factVersions)
        && matchKeys(versions.experienceVersions, snapshot.experienceVersions)
        && matchKeys(versions.branchVersion, snapshot.branchVersion);
}

/** @param {Counters} [source] @returns {Counters} */
function dictionary(source) {
    return Object.assign(Object.create(null), source);
}

/** @param {Counters} counters @param {string} key */
function version(counters, key) {
    return Object.hasOwn(counters, key) ? counters[key] : 0;
}

/** @param {number} previous */
function increment(previous) {
    if (!Number.isSafeInteger(previous) || previous < 0 || previous === Number.MAX_SAFE_INTEGER) {
        throw new RangeError('Invalid memory version counter');
    }
    return previous + 1;
}

/** @param {Counters} counters @param {string[]} [keys] */
function bumpKeys(counters, keys) {
    if (!keys?.length) return counters;
    const next = dictionary(counters);
    for (const key of new Set(keys)) next[key] = increment(version(counters, key));
    return next;
}

/** @param {Counters} counters @param {string[]} keys */
function captureKeys(counters, keys) {
    const snapshot = dictionary();
    for (const key of keys) snapshot[key] = version(counters, key);
    return snapshot;
}

/** @param {Counters} counters @param {Counters} [snapshot] */
function matchKeys(counters, snapshot) {
    return !snapshot || Object.entries(snapshot).every(([key, value]) => version(counters, key) === value);
}
