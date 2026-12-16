import { describe, expect, it } from 'vitest';
import type { AppState } from '../../state.js';
import { createMarketplaceServiceImpl } from './marketplace.js';

const YEAR = 31_536_000;

const service = createMarketplaceServiceImpl({
  config: {
    sui: { gasBudget: 1, globalRegistryId: '0x1', packageId: '0x2' },
    as: { isdAsId: '1-ff00:0:111', asRegistryId: '0x3', asAuthCapId: '0x4', sellerAuthTokenId: '0x5' },
    market: { coinType: '0x2::sui::SUI', coinExponent: 9 },
  },
  client: {
    getCoinMetadata: async () => ({ coinMetadata: { symbol: 'SUI', decimals: 9 } }),
    // Reached only by assets that passed the checks.
    getObjects: async () => { throw new Error('checks passed'); },
  },
} as unknown as AppState) as any;

const publish = (endsInSecs: number) => {
  const now = Math.floor(Date.now() / 1000);
  return service.publishAsset({
    asset: {
      ifIdIngress: 1, bandwidth: 100, bandwidthMin: 1, bandwidthMax: 100, price: 1,
      timeGranularity: 1, timeMinDuration: 1, timeMaxDuration: 3600,
      startsAt: { seconds: BigInt(now) }, stopsAt: { seconds: BigInt(now + endsInSecs) },
    },
  });
};

describe('asset_validity_max', () => {
  it('is one year', async () => {
    expect((await service.info({})).assetValidityMax).toBe(YEAR);
  });

  it('limits when a published asset may end', async () => {
    await expect(publish(YEAR + 60)).rejects.toThrow(/at most one year/);
    await expect(publish(YEAR - 60)).rejects.toThrow('checks passed');
  });
});
