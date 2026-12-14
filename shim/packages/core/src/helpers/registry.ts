import { deriveObjectID } from '@mysten/sui/utils';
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

export async function getAllInterfacesOf(asRegistryId: string, client: SuiGraphQLClient): Promise<string[]> {
    const registryObj = await getObjectIfExists(client, asRegistryId);
    if(!registryObj) return []
    const registryJson = registryObj.json;
    if (!registryJson) return [];

    const interfacesBag = registryJson['interfaces'] as { id: string } | undefined;
    const bagId = interfacesBag?.id;
    if (!bagId) return [];

    const interfaceIds: string[] = [];
    let cursor: string | null = null;
    while (true) {
        const result: SuiClientTypes.ListDynamicFieldsResponse = await client.listDynamicFields({ parentId: bagId, cursor });
        interfaceIds.push(...result.dynamicFields.map(f => {
            return deriveObjectID(asRegistryId, 'u32', f.name.bcs);
        }));
        if (!result.hasNextPage) break;
        cursor = result.cursor;
    }

    return interfaceIds;
}

export async function getAllRegistries(globalRegistryId: string, client: SuiGraphQLClient): Promise<string[]> {
    const registryObj = await client.getObject({ objectId: globalRegistryId, include: { json: true } });
    const registryJson = registryObj.object.json;
    if (!registryJson) return [];

    const asRegistriesBag = registryJson['as_registries'] as { id: string } | undefined;
    const bagId = asRegistriesBag?.id;
    if (!bagId) return [];

    const registryIds: string[] = [];
    let cursor: string | null = null;
    while (true) {
        const result: SuiClientTypes.ListDynamicFieldsResponse = await client.listDynamicFields({ parentId: bagId, cursor });
        registryIds.push(...result.dynamicFields.map(f =>
            deriveObjectID(globalRegistryId, 'u64', f.name.bcs)
        ));
        if (!result.hasNextPage) break;
        cursor = result.cursor;
    }

    return registryIds;
}
