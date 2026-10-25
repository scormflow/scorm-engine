/**
 * Guard against prototype-pollution when a client-supplied string is used as an
 * object key. Assigning `obj[key] = value` with `key` of `__proto__`,
 * `constructor` or `prototype` can corrupt the prototype chain, so reject those
 * before writing any key that originates from untrusted input.
 */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeKey(key: string): boolean {
  return !UNSAFE_KEYS.has(key);
}
