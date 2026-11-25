// Declarative plugin authority, separate from registering and running effects.
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { isObject, isPluginId } from './validate.js';

const assetPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}\.(?:m?js|css)$/;
const permissions = /** @type {const} */ (['storage', 'migrate', 'hooks', 'tasks', 'catalog', 'routes', 'ui', 'provide:agent', 'provide:storage', 'provide:prompt']);
export const serviceSlots = Object.freeze(/** @type {const} */ (['agent', 'storage', 'promptBuilder']));
export const defaultUiSlots = Object.freeze(/** @type {const} */ (['character-sidebar', 'thread-selector', 'main-view']));
const slots = /** @type {const} */ (['sidebar', 'message-actions', 'toolbar', ...defaultUiSlots]);
export const overrideSlots = Object.freeze(/** @type {const} */ ([...serviceSlots, ...defaultUiSlots]));

/** @typedef {typeof permissions[number]} Permission */
/** @typedef {typeof slots[number]} SlotName */
/** @typedef {typeof defaultUiSlots[number]} DefaultUiSlot */
/** @typedef {typeof overrideSlots[number]} OverrideSlot */
/** @typedef {{id:string,name:string,version:string,entry:string,slots:SlotName[],permissions:Permission[],overrides?:OverrideSlot[],hides?:DefaultUiSlot[]}} PluginManifest */
/** @typedef {{tag:string,entry:string,style?:string}} SlotDescriptor */

/** @param {unknown} value @returns {PluginManifest | undefined} */
export function parsePluginManifest(value) {
    if (!isObject(value)) return undefined;
    const { id, name, version, entry, slots: declaredSlots, permissions: declaredPermissions } = value;
    if (!isPluginId(id) || typeof name !== 'string' || !name.trim() || name.length > 80
        || typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i.test(version) || version.length > 40
        || !isAsset(entry, 'js') || !uniqueMembers(declaredSlots, slots) || !uniqueMembers(declaredPermissions, permissions)) {
        return undefined;
    }
    const overrides = value.overrides === undefined ? [] : value.overrides;
    const hides = value.hides === undefined ? [] : value.hides;
    if (!uniqueMembers(overrides, overrideSlots) || !uniqueMembers(hides, defaultUiSlots)
        || hides.some(slot => overrides.includes(slot))
        || overrides.some(slot => isDefaultUiSlot(slot)
            ? !declaredSlots.includes(slot) || !declaredPermissions.includes('ui')
            : !declaredPermissions.includes(servicePermission(slot)))
        || (hides.length && !declaredPermissions.includes('ui'))
        || defaultUiSlots.some(slot => declaredSlots.includes(slot) && !overrides.includes(slot))) return undefined;
    return { id, name, version, entry, slots: [...declaredSlots], permissions: [...declaredPermissions],
        overrides: [...overrides], hides: [...hides] };
}

/** @param {string} slot @returns {slot is DefaultUiSlot} */
export function isDefaultUiSlot(slot) {
    return defaultUiSlots.some(candidate => candidate === slot);
}

/** @param {typeof serviceSlots[number]} name @returns {Permission} */
export function servicePermission(name) {
    return name === 'promptBuilder' ? 'provide:prompt' : name === 'agent' ? 'provide:agent' : 'provide:storage';
}

/**
 * Resolves a known direct file only. Symlinks and junctions are rejected even
 * when they point inside the plugin tree.
 * @param {string} directory @param {string} filename @returns {Promise<string>}
 */
export async function verifiedPluginFile(directory, filename) {
    if (basename(filename) !== filename || /[\\/:]/.test(filename)) throw new Error('File name rejected');
    const path = join(directory, filename);
    const entry = await lstat(path);
    const canonical = await realpath(path);
    if (!entry.isFile() || entry.isSymbolicLink() || relative(directory, dirname(canonical)) || basename(canonical) !== filename) {
        throw new Error('Plugin file rejected');
    }
    return canonical;
}

/** @template {string} T @param {unknown} value @param {readonly T[]} known @returns {value is T[]} */
function uniqueMembers(value, known) {
    return Array.isArray(value) && value.length <= known.length && new Set(value).size === value.length
        && value.every(member => known.includes(member));
}

/** @param {unknown} entry @param {'js'|'css'} kind @returns {entry is string} */
function isAsset(entry, kind) {
    return typeof entry === 'string' && assetPattern.test(entry)
        && (kind === 'js' ? /\.m?js$/.test(entry) : entry.endsWith('.css'));
}

/** @param {unknown} descriptor @param {string} id @returns {descriptor is SlotDescriptor} */
export function isDescriptor(descriptor, id) {
    return isObject(descriptor) && typeof descriptor.tag === 'string'
        && descriptor.tag.startsWith(id + '-') && !descriptor.tag.startsWith('write-') && isPluginId(descriptor.tag)
        && isAsset(descriptor.entry, 'js') && (descriptor.style === undefined || isAsset(descriptor.style, 'css'));
}

/** @param {typeof serviceSlots[number]} name @param {unknown} value */
export function validService(name, value) {
    if (name === 'promptBuilder') return typeof value === 'function';
    if (!isObject(value)) return false;
    if (name === 'agent') return isPluginId(value.id) && typeof value.run === 'function'
        && (!('stream' in value.run) || value.run.stream === undefined || typeof value.run.stream === 'function')
        && (value.stateless === undefined || typeof value.stateless === 'boolean');
    const { characters, threads, archive } = value;
    return isRecordStore(characters) && (threads === undefined || isRecordStore(threads))
        && (archive === undefined || (isObject(archive) && typeof archive.read === 'function'))
        && typeof value.namespace === 'function' && typeof value.readLegacyField === 'function'
        && (value.hasTimeline === undefined || typeof value.hasTimeline === 'function')
        && (value.hasCharacter === undefined || typeof value.hasCharacter === 'function');
}

/** @param {unknown} value */
function isRecordStore(value) {
    return isObject(value) && ['get', 'list', 'save', 'delete'].every(member => typeof value[member] === 'function');
}
