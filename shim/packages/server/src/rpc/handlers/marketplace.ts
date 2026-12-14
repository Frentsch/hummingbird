import { Code, ConnectError } from '@connectrpc/connect';
import type { ServiceImpl } from '@connectrpc/connect';
import type { MarketplaceService as IMarketplaceService } from '../gen/hummingbird/v1/marketplace_connect.js';
import {
  MarketplaceInfoResponse,
  PublishAssetResponse,
  SearchAssetsRequest,
  SearchAssetsResponse,
  SearchAsset,
  BuyAssetsResponse,
  BoughtAsset,
  RedeemAssetResponse,
  FetchReservationsRequest,
  FetchReservationsResponse,
  SplitAssetResponse,
  CombineAssetResponse,
  Reservation,
  PricingStrategy,
  UpdateAssetsResponse,
  UpdateAssetResult,
  PublisherAsset,
} from '../gen/hummingbird/v1/marketplace_pb.js';
import { Timestamp } from '@bufbuild/protobuf';
import { Transaction } from '@mysten/sui/transactions';
import { SimulationError } from '@mysten/sui/client';
import { normalizeStructTag, SUI_TYPE_ARG } from '@mysten/sui/utils';
import {
  buildCreateListing,
  addBuyAndTake,
  buildRedeem,
  executeTransaction,
  getObjectType,
  extractCreatedObjectId,
  getObjectFields,
  getAllListingsOf,
  getAllInterfacesOf,
  getAllRegistries,
  DeliveryTimeoutError,
  insertReservation,
  queryReservations,
  buildCreateInterface,
  isdAsIdToU64,
  buildRedeemPair,
  getHummingbirdAsset,
  parseHummingbirdAssetFields,
  openSealed,
  deriveIfIdFromAS,
  deriveRegistryId,
  buildDelistAndDestroy,
  addReturnChange,
} from '@sui-shim/core';
import type { HummingbirdAsset, ReservationFilter, ReservationRow, TxResult } from '@sui-shim/core';
import type { AppState } from '../../state.js';
import { bytesToSuiHex, ListingToQueryAsset, suiHexToBytes, SuiToRpcAsset } from '../helpers.js';

const API_MAJOR_VERSION = 0;
const API_MINOR_VERSION = 1;

/**
 * Read assets created or changed by a transaction. Transaction effects do not say which
 * command produced which object, so callers order the assets by their fields.
 */
async function readAssets(state: AppState, ids: string[]): Promise<{ id: string; asset: HummingbirdAsset }[]> {
  if (ids.length === 0) return [];
  const { objects } = await state.client.getObjects({ objectIds: ids, include: { json: true } });
  return objects.map((obj, i) => {
    if (obj instanceof Error || !obj.json) throw new ConnectError(`Failed to read asset ${ids[i]}: ${obj}`, Code.Internal);
    return { id: ids[i]!, asset: parseHummingbirdAssetFields(obj.json) };
  });
}

/**
 * Check an asset against the redemption limits the AS enforces (API spec): bandwidth and
 * duration within the asset's bounds, and a duration that is a multiple of its time
 * granularity. Checking before the redeem transaction gives a clear error and spares the
 * buyer a transaction the AS would reject. Returns the problem, or undefined.
 */
function redemptionLimitProblem(asset: HummingbirdAsset): string | undefined {
  const duration = asset.expTime - asset.startTime;
  if (asset.bandwidth < BigInt(asset.minBandwidth) || asset.bandwidth > BigInt(asset.maxBandwidth))
    return `bandwidth ${asset.bandwidth} kbps is outside the redeemable range ${asset.minBandwidth}-${asset.maxBandwidth} kbps`;
  if (duration < BigInt(asset.timeMinDuration) || duration > BigInt(asset.timeMaxDuration))
    return `duration ${duration} s is outside the redeemable range ${asset.timeMinDuration}-${asset.timeMaxDuration} s`;
  if (asset.timeGranularity > 0n && duration % asset.timeGranularity !== 0n)
    return `duration ${duration} s is not a multiple of the time granularity ${asset.timeGranularity} s`;
  return undefined;
}

function checkRedeemable(label: string, asset: HummingbirdAsset): void {
  const problem = redemptionLimitProblem(asset);
  if (problem) throw new ConnectError(`Cannot redeem ${label}: ${problem}`, Code.FailedPrecondition);
}

/**
 * Order `found` to follow `wanted`: each wanted entry takes the first unused entry it matches.
 * Identical entries are interchangeable, so their order does not matter. Entries nothing
 * matched are appended rather than dropped, so the caller still learns about every asset.
 */
function matchInOrder<W, F>(wanted: W[], found: F[], matches: (w: W, f: F) => boolean): F[] {
  const left = [...found];
  const ordered: F[] = [];
  for (const w of wanted) {
    const i = left.findIndex(f => matches(w, f));
    if (i >= 0) ordered.push(...left.splice(i, 1));
  }
  if (left.length > 0) console.warn(`${left.length} asset(s) did not match the request; appending them unordered`);
  return [...ordered, ...left];
}

function filterAsset(asset: SearchAsset, req: SearchAssetsRequest): boolean {
  if (req.ia              !== undefined && asset.ia          !== req.ia)              return false;
  if (req.ifIdIngress     !== undefined && asset.ifIdIngress !== req.ifIdIngress)     return false;
  if (req.ifIdEgress      !== undefined && asset.ifIdEgress  !== req.ifIdEgress)      return false;
  if (req.minRequiredBw   !== undefined && asset.bandwidth          <  req.minRequiredBw)   return false;
  if (req.price           !== undefined && asset.price       >  req.price)            return false;
  if (req.startsAtLatest  !== undefined && asset.startsAt    !== undefined &&
      asset.startsAt.seconds > req.startsAtLatest.seconds)                            return false;
  if (req.stopsAtEarliest !== undefined && asset.stopsAt     !== undefined &&
      asset.stopsAt.seconds  < req.stopsAtEarliest.seconds)                           return false;
  return true;
}

function filterReservation(r: Reservation, req: FetchReservationsRequest): boolean {
  if (req.ia        !== undefined && r.ia        !== req.ia)        return false;
  if (req.ingressId !== undefined && r.ingressId !== req.ingressId) return false;
  if (req.egressId  !== undefined && r.egressId  !== req.egressId)  return false;
  if (req.bandwidth        !== undefined && r.bandwidth        !== req.bandwidth)        return false;
  if (req.startsAt  !== undefined && r.startsAt  !== undefined &&
      r.startsAt.seconds < req.startsAt.seconds)                    return false;
  if (req.stopsAt   !== undefined && r.stopsAt   !== undefined &&
      r.stopsAt.seconds  > req.stopsAt.seconds)                     return false;
  return true;
}

async function publishAsset(state: AppState, tx: Transaction, asset: PublisherAsset) : Promise<TxResult> {
  if(!state.config.as.isdAsId || !state.config.as.asRegistryId || !state.config.as.asAuthCapId || !state.config.as.sellerAuthTokenId) throw new ConnectError('AS not registered.', Code.Unauthenticated);
      
      if(!state.config.sui.globalRegistryId) throw new ConnectError('No marketplace configured. Set the globalRegistryId in the config', Code.NotFound);
      if (asset.ifIdIngress === undefined && asset.ifIdEgress === undefined) {
        throw new ConnectError('At least one of if_id_ingress or if_id_egress must be set', Code.InvalidArgument);
      }
      if(asset.bandwidth<=0) throw new ConnectError('Bandwidth must be at least 1', Code.FailedPrecondition);
      if(!asset.startsAt || !asset.stopsAt) throw new ConnectError('Must specify start and end time', Code.FailedPrecondition);
      if(asset.bandwidthMin>asset.bandwidth) throw new ConnectError('Min bandwidth may not exceed bandwidth', Code.FailedPrecondition);
      if(asset.timeMinDuration>asset.stopsAt.seconds-asset.startsAt.seconds) throw new ConnectError('Min time duration must be at most the total duration', Code.FailedPrecondition);
      const isdAsId = state.config.as.isdAsId;

      //create interface if not exists
      const ifId = asset.ifIdIngress ?? asset.ifIdEgress!;
      const interfaceObjectId = deriveIfIdFromAS(state.config.as.asRegistryId,ifId);

      const { objects: [interfaceResult] } = await state.client.getObjects({ objectIds: [interfaceObjectId] });
      if (interfaceResult instanceof Error) {
        try{
          console.log(`generating new interface for ${ifId}`);
          await executeTransaction(state.client, state.asSigner,
            buildCreateInterface({
              packageId: state.config.sui.packageId,
              asRegistryId: state.config.as.asRegistryId,
              asAuthCapId: state.config.as.asAuthCapId!,
              interfaceId: ifId,
            })
          );
        }catch(error){
          console.log(error);
          if (error instanceof SimulationError && error.executionError?.$kind === 'MoveAbort') {
            const {abortCode} = error.executionError.MoveAbort;
            
            if(abortCode=="2") throw new ConnectError('Unauthorized: invalid auth cap. Set the correct auth cap in the config', Code.FailedPrecondition);
          }else throw error;
        }
      }

      return executeTransaction(state.client, state.asSigner, buildCreateListing(tx, {
        packageId: state.config.sui.packageId,
        interfaceObjectId,
        ingressId: asset.ifIdIngress,
        egressId: asset.ifIdEgress,
        asAuthCapId: state.config.as.asAuthCapId,
        sellerAuthTokenId: state.config.as.sellerAuthTokenId,
        isdAsId: isdAsIdToU64(isdAsId),
        bandwidth: asset.bandwidth,
        startTime: asset.startsAt.seconds,
        expTime: asset.stopsAt.seconds,
        routerOnly: false,
        timeGranularity: BigInt(asset.timeGranularity),
        timeMinDuration: BigInt(asset.timeMinDuration),
        timeMaxDuration: BigInt(asset.timeMaxDuration),
        minBandwidth: asset.bandwidthMin,
        maxBandwidth: asset.bandwidthMax,
        price: BigInt(asset.price),
        issuer: state.asSigner.getPublicKey().toSuiAddress(),
        coinType: state.config.market.coinType,
      }));
    
}


export function createMarketplaceServiceImpl(state: AppState): Partial<ServiceImpl<typeof IMarketplaceService>> {
  // The market's currency, from the coin's on-chain metadata: its symbol (e.g. SUI, USDC)
  // and decimals, so that prices, max_price and cost in base units read as 10^-decimals of
  // the currency. Read once; on failure fall back to the config and retry on the next call.
  let currency: { name: string; exponent: number } | undefined;
  async function marketCurrency(): Promise<{ name: string; exponent: number }> {
    if (currency) return currency;
    try {
      const { coinMetadata } = await state.client.getCoinMetadata({ coinType: state.config.market.coinType });
      if (!coinMetadata) throw new Error('coin has no metadata');
      currency = { name: coinMetadata.symbol, exponent: coinMetadata.decimals };
      return currency;
    } catch (error) {
      console.warn(`Failed to read metadata of ${state.config.market.coinType}, using the config: ${error}`);
      return { name: state.config.market.coinType, exponent: state.config.market.coinExponent };
    }
  }

  return {
    async info(_req, _ctx) {
      console.log("info request");
      const { name, exponent } = await marketCurrency();
      return new MarketplaceInfoResponse({
        apiMajorVersion: API_MAJOR_VERSION,
        apiMinorVersion: API_MINOR_VERSION,
        currency: name,
        currencyExponent: exponent,
        maxStatisticsGranularity: 1,
        pricingStrategy: PricingStrategy.static_pricing,
        transactionFeeAbsolute: BigInt(state.config.sui.gasBudget),
        transactionFeeRelative: 0,
        splitCombineFeeAbsolute: BigInt(state.config.sui.gasBudget),
        supportsRedemptionDelegation: false,
        delegationHourlyFee: 0n,
        assetValidityMax: 0, 
      });
    },

    async updateAssets(req, _ctx) {
      const assetUpdates = req.assets; 
      var results: UpdateAssetResult[] = []
      const listings = await state.client.getObjects({
        objectIds: req.assets.map(u=>bytesToSuiHex(u.assetId)),
        include: { json: true}
      }).catch(err => {
        console.log(err)
        return undefined
      });
      if(!listings) throw new ConnectError("Failed to fetch listings", Code.Internal);

      for(const update of assetUpdates){
        const operation = update.operation
        const id = bytesToSuiHex(update.assetId)
        const listing = listings.objects.find(obj => !(obj instanceof Error)  && obj.objectId == id)
        if(!listing || listing instanceof Error) {
          results.push({resultType: {case: "error", value: `Did not find listing ${id} on chain`}} as UpdateAssetResult)
          continue;
        }
        const interfaceId = listing.json?listing.json["interface"] as string:undefined;
       
        if (!interfaceId){
          console.log(listing.json);
          results.push({resultType: {case: "error", value: `Did not find interface id of listing ${id} on chain`}} as UpdateAssetResult)
          continue;
        }
        console.log(interfaceId)
        if(operation.case === "remove"){
          await executeTransaction(state.client, state.asSigner, buildDelistAndDestroy({
            packageId: state.config.sui.packageId,
            interfaceObjectId: interfaceId,
            listingId: id,
            sellerAuthTokenId: state.config.as.sellerAuthTokenId!,
            coinType: state.config.market.coinType,
          })).then(_ => results.push({resultType: {case: "newId", value: new Uint8Array()}} as UpdateAssetResult))
            .catch(error => results.push({resultType: {case: "error", value: `failed to complete transaction: ${error}`}} as UpdateAssetResult));
        }else if(operation.case === "update"){
          //update = delete and create new. We could also do an update directly on chain, 
          // but if the interface id changes we would need to not only update the listing, 
          // but move it to a different object bag so this is the simpler option
          const tx = buildDelistAndDestroy({
            packageId: state.config.sui.packageId,
            interfaceObjectId: interfaceId,
            listingId: id,
            sellerAuthTokenId: state.config.as.sellerAuthTokenId!,
            coinType: state.config.market.coinType,
          });
          await publishAsset(state, tx, operation.value)
            .then(result =>  {
                const created = extractCreatedObjectId(
                  result,
                  getObjectType(state.config.sui.packageId, 'marketplace', `AssetListing<${state.config.market.coinType}>`),
                );
                console.log(created);
                results.push({resultType: {case: "newId", value: suiHexToBytes(created)}} as UpdateAssetResult)})
            .catch(error => results.push({resultType: {case: "error", value: `failed to complete transaction: ${error}`}} as UpdateAssetResult));
        }
      }

      return new UpdateAssetsResponse({
        result: results
      })
    },

    async publishAsset(req, _ctx) {
      const asset = req.asset;
      if(!asset) throw new ConnectError("Must specify Asset", Code.FailedPrecondition);
      try{
        const result = await publishAsset(state,new Transaction(),asset);
  
        const created = extractCreatedObjectId(
          result,
          getObjectType(state.config.sui.packageId, 'marketplace', `AssetListing<${state.config.market.coinType}>`),
        );
        
        return new PublishAssetResponse({ assetId: suiHexToBytes(created) });
      }catch(error){
        console.log(error);
        if (error instanceof SimulationError && error.executionError?.$kind === 'MoveAbort') {
            const {abortCode} = error.executionError.MoveAbort;
            
            if(abortCode=="2") throw new ConnectError('Unauthorized: invalid auth cap. Make sure to register first', Code.FailedPrecondition);
          }else throw error;
        throw new ConnectError(`Failed to publish asset: ${error}`, Code.Internal);
      }
    },

    async searchAssets(_req, _ctx) {
      console.log("start asset search");
      var assets: SearchAsset[];
      if (_req.owned) {
        const result = await state.client.listOwnedObjects({
          owner: state.clientSigner.getPublicKey().toSuiAddress(),
          type: getObjectType(state.config.sui.packageId, "hummingbird_asset", "HummingbirdAsset"),
          include: { json: true },
        });

        const ownedAssets: SearchAsset[] = result.objects
          .filter((obj: any) => obj.json != null)
          .map((obj: any) => SuiToRpcAsset(obj))
          .filter((asset: SearchAsset) => filterAsset(asset, _req));

        assets = ownedAssets;
      } else {
        function ListingsToAssets(listings: any[]) {
          return listings
            .filter((obj: any) => !(obj instanceof Error) && obj.json != null)
            .map((obj: any) => ListingToQueryAsset(obj))
            .filter((asset: SearchAsset) => filterAsset(asset, _req));
        }
        var marketListings: any[] = [];
        if (_req.ia) {
          const isdAsId = _req.ia;
          const asRegistryId = deriveRegistryId(state.config.sui.globalRegistryId, isdAsId)
          
          if (_req.ifIdIngress || _req.ifIdEgress) {
            console.log("Find specific Interface");
            const interfaceId = _req.ifIdIngress ?? _req.ifIdEgress;
            if (isdAsId === undefined || interfaceId === undefined) throw new ConnectError("ia and interface id must be specified", Code.InvalidArgument);

            const interfaceObjId = deriveIfIdFromAS(asRegistryId, interfaceId) 
            console.log(`Interface: ${interfaceObjId}`);

            marketListings = await getAllListingsOf(interfaceObjId, state.config.market.coinType,state.client);
            
          } else {
            try {
              const interfaceIds = await getAllInterfacesOf(asRegistryId, state.client);

              const listings: any[] = [];
              for (const interfaceId of interfaceIds) {
                const ls = await getAllListingsOf(interfaceId, state.config.market.coinType,state.client);
                listings.push(...ls);
              }
              marketListings = listings
            } catch (error) {
              console.log(error);
              throw new ConnectError(`Failed to fetch all Listings: ${error}`, Code.Internal);
            }
          }
        } else {
          const result: any[] = [];
          try {
            const asRegistries = await getAllRegistries(state.config.sui.globalRegistryId, state.client);
            for (const asRegistry of asRegistries) {
              const interfaces = await getAllInterfacesOf(asRegistry, state.client);
              for (const interfaceId of interfaces) {
                const listings = await getAllListingsOf(interfaceId, state.config.market.coinType, state.client);
                result.push(...listings);
              }
            }
          } catch (error) {
            console.log(error);
            throw new ConnectError(`Failed to fetch all Listings: ${error}`, Code.Internal);
          }
          marketListings = result
        }
        assets = ListingsToAssets(marketListings)
      }

      const pageSize = _req.maxReturnedAssets ?? 10;
      const end = (_req.page + 1) * pageSize;
      return new SearchAssetsResponse({
        assets: assets.slice(_req.page * pageSize, end),
        hasMore: assets.length > end,
      });
    },

    async buyAssets(req, _ctx) {
      try {
        // TODO find a way to obtain isdAsId without needing to query 

        // Fetch all listing objects and wallet balance in parallel.
        const [listingResults, balanceResult] = await Promise.all([
          Promise.all(req.assets.map(asset => {
            const listingId = bytesToSuiHex(asset.assetId);
            return state.client.getObject({ objectId: listingId, include: { json: true } });
          })),
          state.client.getBalance({ owner: state.clientSigner.toSuiAddress(), coinType: state.config.market.coinType }),
        ]);

        type AssetMeta = { fields: Record<string, any>; interfaceObjectId: string; assetId: string; listingId: string; };
        const metas: AssetMeta[] = req.assets.map((asset, i) => {
          const fields = getObjectFields(listingResults[i]!);
          const interfaceObjectId = fields['interface'] as string;
          const assetId = (fields['asset'] as Record<string, any>)['id'] as string;
          const listingId = bytesToSuiHex(asset.assetId);
          return { fields, interfaceObjectId, assetId, listingId };
        });
        
        const tx = new Transaction();
        const budget = tx.coin({balance: req.maxPrice, type: state.config.market.coinType})

        
        for (const [meta, asset] of metas.map((m, i) => [m, req.assets[i]!] as const)) {
          if(!(asset.startsAtExactly && asset.stopsAtExactly)){
            throw new ConnectError(`Invalid interval for asset ${asset.assetId}`);
          }
          addBuyAndTake(tx, {
            packageId: state.config.sui.packageId,
            interfaceObjectId: meta.interfaceObjectId,
            listingId: bytesToSuiHex(asset.assetId),
            startTime: BigInt(asset.startsAtExactly!.seconds),
            expTime:   BigInt(asset.stopsAtExactly!.seconds),
            bandwidth: asset.bandwidthExact,
            coinType:  state.config.market.coinType,
          }, budget);
        }
        
        addReturnChange(tx, budget, state.config.market.coinType, state.clientSigner.toSuiAddress());

        const result = await executeTransaction(state.client, state.clientSigner, tx);

        // cost is the price paid for the assets, in the market's coin and base unit (the unit
        // max_price and listing prices use). Gas is not part of it: it is always paid in SUI,
        // which need not be the market's coin. When the market's coin is SUI, the buyer's
        // balance change includes the gas, so add it back.
        const buyer = state.clientSigner.toSuiAddress();
        const marketCoin = normalizeStructTag(state.config.market.coinType);
        const balanceChange = result.balanceChanges
          .filter(c => c.address === buyer && normalizeStructTag(c.coinType) === marketCoin)
          .reduce((sum, c) => sum + BigInt(c.amount), 0n);
        let cost = -balanceChange;
        if (marketCoin === normalizeStructTag(SUI_TYPE_ARG)) {
          const gas = result.effects.gasUsed;
          cost -= BigInt(gas.computationCost) + BigInt(gas.storageCost) - BigInt(gas.storageRebate);
        }
        if (cost < 0n) {
          console.warn(`computed a negative purchase cost (${cost}); reporting 0`);
          cost = 0n;
        }
        
        const boughtIds = result.effects.changedObjects
          .filter(obj => result.objectTypes[obj.objectId]?.includes("hummingbird_asset::HummingbirdAsset"))
          .map(obj => obj.objectId);

        // Return the assets in request order (spec): match each requested slice to the
        // bought asset with the same AS, interfaces, interval and bandwidth.
        const ordered = matchInOrder(
          metas.map((meta, i) => ({ listed: parseHummingbirdAssetFields(meta.fields['asset'] as Record<string, unknown>), req: req.assets[i]! })),
          await readAssets(state, boughtIds),
          ({ listed, req: r }, { asset }) =>
            asset.isdAsId === listed.isdAsId
            && asset.ifIngressId === listed.ifIngressId
            && asset.ifEgressId === listed.ifEgressId
            && asset.startTime === r.startsAtExactly!.seconds
            && asset.expTime === r.stopsAtExactly!.seconds
            && asset.bandwidth === BigInt(r.bandwidthExact),
        );
        const bought = ordered.map(({ id }) => new BoughtAsset({ assetId: suiHexToBytes(id) }));
        return new BuyAssetsResponse({ assets: bought, cost});
      } catch (error) {
        console.log(error);
        if (error instanceof SimulationError && error.executionError?.$kind === 'MoveAbort') {
            const {abortCode} = error.executionError.MoveAbort;
            const MARKET_ERRORS: Record<string, string> = {
              '1': "Invalid interval",
              '2': 'Invalid Bandwidth',
              '5': 'Insufficient Balance',
            }
            throw new ConnectError(MARKET_ERRORS[abortCode]??"Failed transaction on Marketplace", Code.InvalidArgument);
          }
        throw error;
      }

    },

    async redeemAsset(req, _ctx) {
      
      try{
      var tx: Transaction;
      //TODO generate and store the private/public key pair somewhere
      const publicKey = state.authKeypair.publicKey;
      var reservation: Record<string, any> = {};
      if(req.interfaces.case == "ifPairAssetId"){
        const interfacePairId = req.interfaces.value;
        
        if(!interfacePairId) throw new ConnectError("Must specify if_pair_asset_id", Code.InvalidArgument);
        const interfacePairAssetId = bytesToSuiHex(interfacePairId);
        const asset = await state.client.getObject({objectId: interfacePairAssetId, include: {json: true}});
        const pairAsset = getHummingbirdAsset(asset);
        checkRedeemable('interface-pair asset', pairAsset);
        reservation.ia = pairAsset.isdAsId;
        reservation.startsAt = pairAsset.startTime;
        reservation.stopsAt     = pairAsset.expTime;
        reservation.ingressId = pairAsset.ifIngressId;
        reservation.egressId = pairAsset.ifEgressId;
        tx  = buildRedeemPair({packageId: state.config.sui.packageId, interfacePairId: interfacePairAssetId, publicKey});

      }else{
        const ingressAssetId = req.interfaces.value!.ingressAssetId;
        const egressAssetId = req.interfaces.value!.egressAssetId;
        if(!(ingressAssetId && egressAssetId)) throw new ConnectError("Must specify ingress and egress Id, or interface pair id", Code.FailedPrecondition);    
          const ingressId = bytesToSuiHex(ingressAssetId);
          const egressId = bytesToSuiHex(egressAssetId);
          
          const ingressObj = await state.client.getObject({ objectId: ingressId, include: { json: true } });
          const ingressAsset = getHummingbirdAsset(ingressObj);
          reservation.ia          = ingressAsset.isdAsId;
          const ingressIfId = ingressAsset.ifIngressId;
          reservation.startsAt    = ingressAsset.startTime;
          reservation.stopsAt     = ingressAsset.expTime;

          const egressObj = await state.client.getObject({ objectId: egressId, include: { json: true } });
          const egressAsset = getHummingbirdAsset(egressObj);
          const egressIfId  = egressAsset.ifEgressId;
          
          // Interface ID 0 is valid (reservations starting or ending in this AS), so test for null.
          if(ingressIfId === null || egressIfId === null) throw new ConnectError("Asset Mismatch. Ingress asset must have ingress id set. Egress asset must have egress id set", Code.FailedPrecondition);
          // The contract requires both halves to describe the same reservation.
          if (ingressAsset.isdAsId !== egressAsset.isdAsId || ingressAsset.issuer !== egressAsset.issuer
              || ingressAsset.startTime !== egressAsset.startTime || ingressAsset.expTime !== egressAsset.expTime
              || ingressAsset.bandwidth !== egressAsset.bandwidth) {
            throw new ConnectError("Asset Mismatch. Ingress and egress asset must have the same AS, interval and bandwidth", Code.FailedPrecondition);
          }
          checkRedeemable('ingress asset', ingressAsset);
          checkRedeemable('egress asset', egressAsset);
          
          tx = buildRedeem({ packageId: state.config.sui.packageId, ingressAssetId: ingressId, egressAssetId: egressId, publicKey });
          reservation.ingressId = ingressIfId;
          reservation.egressId = egressIfId;
      }
        
          // Subscribe to deliveries before submitting the redeem transaction, so the
          // AS's answer cannot arrive before we listen for it.
          const pending = state.deliveryListener.waitForDelivery(
            publicKey,
            state.config.sui.packageId,
            state.config.client.timeoutSecs * 1000,
          );
          let delivery;
          try {
            await pending.ready;
            await executeTransaction(state.client, state.clientSigner, tx);
            delivery = await pending.delivery;
          } catch (err) {
            pending.cancel();
            throw err;
          }

          console.log(`received delivery of reservation ${delivery.resId}`);
          // The AK is raw key material (16 random bytes for a real AS): keep it as bytes.
          const authenticationKey = new Uint8Array(await openSealed(state.authKeypair,delivery.encryptedReservation));
          reservation.resId = delivery.resId;
          reservation.bw = delivery.bwRounded;
          reservation.bwEncoding = delivery.bwDataplaneEncoding;
          reservation.ak = authenticationKey;
          insertReservation(state.db, reservation as ReservationRow);

          return new RedeemAssetResponse({
            authenticationKey,
            reservationId: delivery.resId,
            bandwidthRounded: delivery.bwRounded,
            bwDataplaneEncoding: delivery.bwDataplaneEncoding,
          });
        } catch (err) {
          console.log(err);
          if (err instanceof DeliveryTimeoutError) {
            throw new ConnectError('AS did not deliver reservation in time', Code.DeadlineExceeded);
          }
          throw err;
        }
    },

    fetchReservations(req, _ctx) {
      const filter: ReservationFilter = {};
      if (req.ia        !== undefined) filter.ia        = req.ia;
      if (req.ingressId !== undefined) filter.ingressId = req.ingressId;
      if (req.egressId  !== undefined) filter.egressId  = req.egressId;
      if (req.bandwidth !== undefined) filter.bw = req.bandwidth;
      if (req.startsAt  !== undefined) filter.startsAt  = req.startsAt.seconds;
      if (req.stopsAt   !== undefined) filter.stopsAt   = req.stopsAt.seconds;
      const rows = queryReservations(state.db, filter).filter(r => filterReservation(new Reservation({
        ia: r.ia, ingressId: r.ingressId, egressId: r.egressId, bandwidth: r.bw,
        startsAt: new Timestamp({ seconds: r.startsAt }), stopsAt: new Timestamp({ seconds: r.stopsAt }),
      }), req));
      console.log(rows);
      return new FetchReservationsResponse({
        reservations: rows.map(r => new Reservation({
          reservationId:     r.resId,
          ia:        r.ia,
          ingressId: r.ingressId,
          egressId:  r.egressId,
          bandwidth:        r.bw,
          startsAt:  new Timestamp({ seconds: r.startsAt }),
          stopsAt:   new Timestamp({ seconds: r.stopsAt }),
          dataplaneEncoding: r.bwEncoding,
          authenticationKey: r.ak,
        })),
      });
    },

    async splitAsset(req, _ctx) {
      if (req.splitOption.case === undefined) {
        throw new ConnectError('splitOption is required', Code.InvalidArgument);
      }

      const gasBudget = BigInt(state.config.sui.gasBudget);
      const tx = new Transaction();
      tx.setGasBudget(gasBudget);

      const assetId = bytesToSuiHex(req.assetId);
      const createdBwSplits: number[] = [];
      if (req.splitOption.case === 'timeSplit') {
        for (const split of req.splitOption.value.splits) {
          const newAsset = tx.moveCall({
            target: `${state.config.sui.packageId}::hummingbird_asset::split_time`,
            arguments: [tx.object(assetId), tx.pure.u64(BigInt(split.seconds))],
          });
          tx.transferObjects([newAsset], tx.pure.address(state.clientSigner.toSuiAddress()));
        }
      } else {
        // Each split takes the given bandwidth off the asset. The contract only splits off
        // less than the asset still holds, so when the splits add up to the whole bandwidth
        // the last portion is the original asset itself and needs no split.
        const splits = req.splitOption.value.splits;
        let remaining = Number(getHummingbirdAsset(
          await state.client.getObject({ objectId: assetId, include: { json: true } }),
        ).bandwidth);
        for (const [idx, split] of splits.entries()) {
          const last = idx === splits.length - 1;
          if (split === 0 || split > remaining || (split === remaining && !last)) {
            throw new ConnectError(
              `bandwidth splits must be positive and add up to at most the asset's bandwidth (${remaining} kbps left before split ${idx})`,
              Code.InvalidArgument,
            );
          }
          if (split === remaining) break;
          createdBwSplits.push(split);
          const newAsset = tx.moveCall({
            target: `${state.config.sui.packageId}::hummingbird_asset::split_bandwidth`,
            arguments: [tx.object(assetId), tx.pure.u32(split)],
          });
          tx.transferObjects([newAsset], tx.pure.address(state.clientSigner.toSuiAddress()));
          remaining -= split;
        }
      }
      
      try {
        const result = await executeTransaction(state.client, state.clientSigner, tx);
        console.log(result);
        const created = await readAssets(state,
          result.effects.changedObjects.filter(c => c.idOperation === 'Created').map(c => c.objectId));

        // Return the assets in split order (spec). Each split cuts its piece off the original
        // asset, which keeps the last piece: the latest interval, or the remaining bandwidth.
        const ordered = req.splitOption.case === 'timeSplit'
          ? [...created].sort((a, b) => (a.asset.startTime < b.asset.startTime ? -1 : 1))
          : matchInOrder(createdBwSplits, created, (bw, { asset }) => asset.bandwidth === BigInt(bw));
        return new SplitAssetResponse({ assetIds: [...ordered.map(({ id }) => suiHexToBytes(id)), req.assetId] });
      }catch (error){
        console.log(error)
        throw new ConnectError(`${error}`, Code.Internal)
      }
    },

    async combineAssets(req, _ctx) {
      if (req.assetIds.length < 2) {
        throw new ConnectError("must specify at least 2 assets to combine")
      }
      const mergeAssetId = bytesToSuiHex(req.assetIds[0]!);

      const gasBudget = BigInt(state.config.sui.gasBudget);
      const tx = new Transaction();
      tx.setGasBudget(gasBudget);
      for(const assetId of req.assetIds.slice(1)){
        tx.moveCall({
          target: `${state.config.sui.packageId}::hummingbird_asset::fuse_assets`,
          arguments: [tx.object(mergeAssetId), tx.object(bytesToSuiHex(assetId))],
        });
      }
      try {
        await executeTransaction(state.client, state.clientSigner, tx);

        return new CombineAssetResponse({ assetId: suiHexToBytes(mergeAssetId) });
      }catch (error) {
        console.log(error);
        throw new ConnectError(`${error}`, Code.Internal)
      }
    },
  };
}
