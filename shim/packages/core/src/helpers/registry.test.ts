import { describe, expect, it } from 'vitest';
import type { SuiGraphQLClient } from '../sui-client.js';
import { getAllListings } from './registry.js';

const node = (address: string) => ({ address, asMoveObject: { contents: { json: { price: '1' } } } });

describe('getAllListings', () => {
  it('reads all pages of the listing type', async () => {
    const asked: unknown[] = [];
    const client = {
      query: async ({ variables }: { variables: { type: string; cursor: string | null } }) => {
        asked.push(variables);
        return { data: { objects: variables.cursor === null
          ? { pageInfo: { hasNextPage: true, endCursor: 'c' }, nodes: [node('0xa')] }
          : { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node('0xb')] } } };
      },
    } as unknown as SuiGraphQLClient;
    expect(await getAllListings('0x1', '0x2::sui::SUI', client)).toEqual([
      { objectId: '0xa', json: { price: '1' } },
      { objectId: '0xb', json: { price: '1' } },
    ]);
    const type = '0x1::marketplace::AssetListing<0x2::sui::SUI>';
    expect(asked).toEqual([{ type, cursor: null }, { type, cursor: 'c' }]);
  });

  it('reports errors instead of an empty market', async () => {
    const client = { query: async () => ({ errors: [{ message: 'timeout' }] }) } as unknown as SuiGraphQLClient;
    await expect(getAllListings('0x1', '0x2::sui::SUI', client)).rejects.toThrow(/timeout/);
  });
});
