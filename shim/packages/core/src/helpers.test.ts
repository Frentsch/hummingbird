import { describe, it, expect } from 'vitest';
import { listAllOwnedObjects } from './helpers.js';
import type { SuiGraphQLClient } from './sui-client.js';

describe('listAllOwnedObjects', () => {
  it('reads every page', async () => {
    const pages: Record<string, unknown> = {
      first: { objects: [{ objectId: 'a' }, { objectId: 'b' }], hasNextPage: true, cursor: 'second' },
      second: { objects: [{ objectId: 'c' }], hasNextPage: false, cursor: null },
    };
    const client = {
      listOwnedObjects: async ({ cursor }: { cursor: string | null }) => pages[cursor ?? 'first'],
    } as unknown as SuiGraphQLClient;
    const objects = await listAllOwnedObjects(client, '0x1', '0x2::m::T');
    expect(objects.map(o => o.objectId)).toEqual(['a', 'b', 'c']);
  });
});
