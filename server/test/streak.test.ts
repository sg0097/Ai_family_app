import { describe, expect, it } from 'vitest';
import { streak } from '../src/conversation/processor.js';

const tx = (statuses: string[]) => ({ routineOccurrence: { findMany: async () => statuses.map((status) => ({ status })) } }) as never;

describe('streak', () => {
  it('counts consecutive done days, newest first', async () => {
    expect(await streak(tx(['DONE', 'DONE', 'DONE', 'NO_RESPONSE', 'DONE']), 'r')).toBe(3);
  });
  it('is zero when the latest is not done', async () => {
    expect(await streak(tx(['NOT_DONE', 'DONE']), 'r')).toBe(0);
    expect(await streak(tx([]), 'r')).toBe(0);
  });
});
