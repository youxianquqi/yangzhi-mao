/** @param {unknown} value @returns {value is Record<string,unknown>} */
export function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is string} */
export function isUuid(value) {
    return typeof value === 'string' && value.length === 36 && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
}

/** Provider and storage namespace IDs may contain consecutive hyphens. @param {unknown} value @returns {value is string} */
export function isProviderId(value) {
    return typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}(?![\s\S])/.test(value) && !Object.hasOwn(Object.prototype, value);
}

/** Manifest and route IDs use nonempty hyphen-separated segments. @param {unknown} value @returns {value is string} */
export function isPluginId(value) {
    return isProviderId(value) && value.length <= 48 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value);
}
