import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { generateApiKey, hashApiKey } from '../../src/auth/api-key.js';

describe('hashApiKey', () => {
  it('is deterministic for a given pepper', () => {
    expect(hashApiKey('sk_a', 'pepper-0123456789')).toBe(hashApiKey('sk_a', 'pepper-0123456789'));
    expect(hashApiKey('sk_a', 'pepper-0123456789')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is keyed: a different pepper gives a different hash, and neither is a bare SHA-256', () => {
    const bare = createHash('sha256').update('sk_a').digest('hex');
    expect(hashApiKey('sk_a', 'pepper-0123456789')).not.toBe(hashApiKey('sk_a', 'pepper-9876543210'));
    expect(hashApiKey('sk_a', '')).not.toBe(bare);
  });

  it('agrees with the hash generateApiKey stores', () => {
    const key = generateApiKey();
    expect(key.plaintext.startsWith(`sk_${key.prefix}_`)).toBe(true);
    expect(hashApiKey(key.plaintext)).toBe(key.hash);
  });
});
