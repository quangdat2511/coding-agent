export type SettingsObject = Record<string, unknown>;

export const isPlainObject = (value: unknown): value is Readonly<SettingsObject> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const NOT_AN_OBJECT: unique symbol = Symbol("the parent is not an object");

export const keySegments = (key: string): readonly string[] => key.split(".");

export function readPath(root: Readonly<SettingsObject>, segments: readonly string[]): unknown {
  let current: unknown = root;
  for (const segment of segments) {
    if (current === undefined) return undefined;
    if (!isPlainObject(current)) return NOT_AN_OBJECT;
    current = Object.hasOwn(current, segment) ? current[segment] : undefined;
  }
  return current;
}

const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export const isUnsafeKey = (key: string): boolean => UNSAFE_KEYS.has(key);

export function cloneSettings<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneSettings(item)) as T;
  if (!isPlainObject(value)) return value;
  const copy: SettingsObject = {};
  for (const [key, item] of Object.entries(value)) {
    if (!isUnsafeKey(key)) copy[key] = cloneSettings(item);
  }
  return copy as T;
}

export function freezeSettings<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) freezeSettings(item);
  } else if (isPlainObject(value)) {
    for (const item of Object.values(value)) freezeSettings(item);
  }
  return Object.freeze(value);
}

export function mergeSettings(
  base: Readonly<SettingsObject>,
  override: Readonly<SettingsObject>,
): SettingsObject {
  const merged = cloneSettings(base) as SettingsObject;
  for (const [key, value] of Object.entries(override)) {
    if (isUnsafeKey(key)) continue;
    const current = Object.hasOwn(merged, key) ? merged[key] : undefined;
    merged[key] =
      isPlainObject(current) && isPlainObject(value)
        ? mergeSettings(current, value)
        : cloneSettings(value);
  }
  return merged;
}

export const DELETE: unique symbol = Symbol("delete the key");

export function applyPatch(
  root: SettingsObject,
  segments: readonly string[],
  value: unknown,
): void {
  const leaf = segments.at(-1);
  if (leaf === undefined || segments.some(isUnsafeKey)) return;
  if (value === DELETE) {
    deleteLeafAndEmptiedParents(root, segments);
    return;
  }
  let parent = root;
  for (const segment of segments.slice(0, -1)) {
    const next = Object.hasOwn(parent, segment) ? parent[segment] : undefined;
    if (isPlainObject(next)) {
      parent = next as SettingsObject;
    } else {
      const created: SettingsObject = {};
      parent[segment] = created;
      parent = created;
    }
  }
  parent[leaf] = value;
}

function deleteLeafAndEmptiedParents(root: SettingsObject, segments: readonly string[]): void {
  const chain: SettingsObject[] = [root];
  let parent = root;
  for (const segment of segments.slice(0, -1)) {
    const next = Object.hasOwn(parent, segment) ? parent[segment] : undefined;
    if (!isPlainObject(next)) return;
    parent = next as SettingsObject;
    chain.push(parent);
  }
  const leaf = segments.at(-1);
  if (leaf === undefined || !Object.hasOwn(parent, leaf)) return;
  Reflect.deleteProperty(parent, leaf);
  for (let depth = chain.length - 1; depth > 0; depth--) {
    const emptied = chain[depth];
    const holder = chain[depth - 1];
    const name = segments[depth - 1];
    if (emptied === undefined || holder === undefined || name === undefined) return;
    if (Object.keys(emptied).length > 0) return;
    Reflect.deleteProperty(holder, name);
  }
}
