import type { SuiGraphQLClient } from './sui-client.js';
import { SuiTransactionError } from './errors.js';

/** A redeem request whose assets are still in escrow. */
export interface OpenRedeemRequest {
  requestObjectId: string;
  issuer: string;
  buyer: string;
  ia: bigint;
  ingressId: number;
  egressId: number;
  bandwidth: number;
  startTime: bigint;
  expTime: bigint;
  accepted: boolean;
  /** Chain time from which the buyer can take the assets back. */
  reclaimableAtMs: number;
}

// Requests are standalone shared objects, so nothing on chain lists them by buyer or AS. They are
// deleted when they end, though, so all live objects of their type are exactly the open requests.
const OPEN_REQUESTS_QUERY = `
  query OpenRedeemRequests($type: String!, $cursor: String) {
    checkpoint { timestamp }
    objects(filter: { type: $type, ownerKind: SHARED }, first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { address asMoveObject { contents { json } } }
    }
  }
`;

interface OpenRequestsPage {
  checkpoint: { timestamp: string };
  objects: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: { address: string; asMoveObject: { contents: { json: RawRequest } } }[];
  };
}

interface RawAsset {
  isd_as_id: string;
  if_ingress_id: number;
  if_egress_id: number | null;
  bandwidth: number;
  start_time: string;
  exp_time: string;
  issuer: string;
}

interface RawRequest {
  asset: RawAsset;
  /** null for a request with an interface-pair asset. */
  egress_asset: RawAsset | null;
  buyer: string;
  accepted: boolean;
  reclaimable_at_ms: string;
}

/**
 * The redeem requests in escrow that match the filter. asOfMs is the chain time of the state
 * they were read from, because the indexer trails the chain by a second or so.
 */
export async function listOpenRedeemRequests(
  client: SuiGraphQLClient,
  typePackageId: string,
  filter: (request: OpenRedeemRequest) => boolean,
): Promise<{ requests: OpenRedeemRequest[]; asOfMs: number }> {
  const requests: OpenRedeemRequest[] = [];
  let asOfMs = Infinity;
  let cursor: string | null = null;
  for (;;) {
    const { data, errors }: { data?: unknown; errors?: readonly { message: string }[] } = await client.query({
      query: OPEN_REQUESTS_QUERY,
      variables: { type: `${typePackageId}::hummingbird_asset::RedeemRequest`, cursor },
    });
    const page = data as OpenRequestsPage | undefined;
    if (errors?.length || !page) {
      throw new SuiTransactionError(`Cannot list redeem requests: ${errors?.[0]?.message ?? 'no data returned'}`);
    }
    asOfMs = Math.min(asOfMs, Date.parse(page.checkpoint.timestamp));
    for (const node of page.objects.nodes) {
      const { asset, egress_asset, buyer, accepted, reclaimable_at_ms } = node.asMoveObject.contents.json;
      const request: OpenRedeemRequest = {
        requestObjectId: node.address,
        issuer: asset.issuer,
        buyer,
        ia: BigInt(asset.isd_as_id),
        ingressId: asset.if_ingress_id,
        egressId: (egress_asset ?? asset).if_egress_id!,
        bandwidth: asset.bandwidth,
        startTime: BigInt(asset.start_time),
        expTime: BigInt(asset.exp_time),
        accepted,
        reclaimableAtMs: Number(reclaimable_at_ms),
      };
      if (filter(request)) requests.push(request);
    }
    if (!page.objects.pageInfo.hasNextPage) return { requests, asOfMs };
    cursor = page.objects.pageInfo.endCursor;
  }
}
