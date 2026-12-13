import {
  generatePublicId,
  PUBLIC_ID_LENGTH,
  PUBLIC_ID_PATTERN,
} from './public-id.util';

describe('generatePublicId (unit)', () => {
  it('emits exactly 12 characters', () => {
    expect(generatePublicId()).toHaveLength(PUBLIC_ID_LENGTH);
  });

  it('emits base64url characters only', () => {
    for (let i = 0; i < 200; i++) {
      expect(generatePublicId()).toMatch(PUBLIC_ID_PATTERN);
    }
  });

  it('never emits the characters base64url must exclude', () => {
    const ids = Array.from({ length: 500 }, () => generatePublicId());

    for (const id of ids) {
      expect(id).not.toContain('+');
      expect(id).not.toContain('/');
      expect(id).not.toContain('=');
    }
  });

  it('produces no collision across consecutive batches', () => {
    const ids = new Set<string>();

    for (let i = 0; i < 10_000; i++) {
      ids.add(generatePublicId());
    }

    expect(ids.size).toBe(10_000);
  });

  it('produces a different value on every call', () => {
    expect(generatePublicId()).not.toBe(generatePublicId());
  });
});
