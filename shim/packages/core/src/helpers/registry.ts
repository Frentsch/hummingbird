import type { SuiClientTypes } from '@mysten/sui/client';
import type { SuiGraphQLClient } from '../sui-client.js';

/**
 * Read an object with its JSON content, or undefined if it does not exist (for example an
 * interface or AS registry that was never created). Any other failure, such as a network
 * error, is thrown, so callers do not mistake it for "no listings".
 */
async function getObjectIfExists(client: SuiGraphQLClient, objectId: string) {
    const { objects: [obj] } = await client.getObjects({ objectIds: [objectId], include: { json: true } });
    if (obj instanceof Error) return undefined;
    return obj;
}


export async function getAllListingsOf(interfaceId: string, coinType: string, client: SuiGraphQLClient): Promise<any[]> {
    const interfaceObj = await getObjectIfExists(client, interfaceId);
    if(!interfaceObj) return [];
    const interfaceJson = interfaceObj.json;
    if (!interfaceJson) return [];

    const listingsBag = interfaceJson['listings'] as { id: string } | undefined;
    const bagId = listingsBag?.id;
    if (!bagId) return [];

    const listingIds: string[] = [];
    let cursor: string | null = null;
    while (true) {
        const result: SuiClientTypes.ListDynamicFieldsResponse = await client.listDynamicFields({ parentId: bagId, cursor });
        listingIds.push(...result.dynamicFields.map(f =>
            f.$kind === 'DynamicObject' ? f.childId : f.fieldId
        ));
        if (!result.hasNextPage) break;
        cursor = result.cursor;
    }

    if (listingIds.length === 0) return [];

    const { objects } = await client.getObjects({
        objectIds: listingIds,
        include: { json: true },
    });
    return objects.filter(obj => !(obj instanceof Error) && obj.type.includes(coinType));
}

// Listings are created in the bag of their interface and only leave it when they are destroyed, so
// all live objects of their type are exactly the listings on the market.
const LISTINGS_QUERY = `
  query Listings($type: String!, $cursor: String) {
    objects(filter: { type: $type }, first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { address asMoveObject { contents { json } } }
    }
  }
`;

interface ListingsPage {
    objects: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: { address: string; asMoveObject: { contents: { json: Record<string, unknown> } } }[];
    };
}

/** The listings of all ASes and interfaces, 50 per request. */
export async function getAllListings(
    typePackageId: string,
    coinType: string,
    client: SuiGraphQLClient,
): Promise<{ objectId: string; json: Record<string, unknown> }[]> {
    const type = `${typePackageId}::marketplace::AssetListing<${coinType}>`;
    const listings: { objectId: string; json: Record<string, unknown> }[] = [];
    let cursor: string | null = null;
    while (true) {
        const { data, errors }: { data?: unknown; errors?: readonly { message: string }[] } =
            await client.query({ query: LISTINGS_QUERY, variables: { type, cursor } });
        const page = data as ListingsPage | undefined;
        if (errors?.length || !page) {
            throw new Error(`Cannot list the assets on the market: ${errors?.[0]?.message ?? 'no data returned'}`);
        }
        listings.push(...page.objects.nodes.map(n => ({ objectId: n.address, json: n.asMoveObject.contents.json })));
        if (!page.objects.pageInfo.hasNextPage) return listings;
        cursor = page.objects.pageInfo.endCursor;
    }
}
