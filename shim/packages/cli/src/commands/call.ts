import { Command } from 'commander';
import {
  buildRegisterSeller,
  buildCreateInterface,
  buildCreateListing,
  buildBuyAndTake,
  buildRedeem,
  buildDeliverReservation,
  buildAcceptRedemption,
  buildRejectRedemption,
  buildReclaimAssets,
  redeemFromAs,
  redeemableOverlap,
  listOpenRedeemRequests,
  buildDelistAndTake,
  DEFAULT_COIN_TYPE,
  extractCreatedObjectId,
  getObjectType,
  saveState,
  listingInterfaceId,
  DeliveryListener,
  createSuiGrpcClient,
  openDB,
  insertReservation,
  getObjectFields,
  listAllOwnedObjects,
  getHummingbirdAsset,
  isdAsIdToU64,
  deriveRegistryId,
  deriveIfIdFromAS,
  deriveEncryptionKeypair,
  openSealed,
  typePackageId,
} from '@sui-shim/core';
import type { SuiClientTypes } from '@mysten/sui/client';
import { makeCtx, runTx } from '../ctx.js';
import { getDefaultAddress } from './keys.js';

function configOpt(cmd: Command): Command {
  return cmd.option('-c, --config <path>', 'Path to shim.toml config file', 'shim.toml');
}

function coinTypeOpt(cmd: Command): Command {
  return cmd.option('--coin-type <type>', 'Coin type for the Move call', DEFAULT_COIN_TYPE);
}

function resolve(cliVal: string | undefined, configVal: string | undefined, flag: string): string {
  const v = cliVal ?? configVal;
  if (!v) throw new Error(`--${flag} is required (or set it in shim.toml)`);
  return v;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) throw new Error(`Odd-length hex string: ${hex}`);
  return new Uint8Array(Buffer.from(clean, 'hex'));
}

export function makeCallCommand(): Command {
  const call = new Command('call').description('Build and submit a Move transaction');


  // register-seller
  call.addCommand(
    configOpt(
      new Command('register-seller')
        .description('Register as a seller and receive a SellerAuthToken')
        .option('--payment-address <addr>', 'Address to receive listing payments')
        .option('--set-active'),
    ).action(async (opts: { config: string; paymentAddress: string; setActive: boolean}) => {
      const ctx = await makeCtx(opts.config);
      const addr = opts.paymentAddress ?? getDefaultAddress(ctx);
      const result = await runTx(ctx, buildRegisterSeller({ packageId: ctx.config.sui.packageId, paymentAddress: addr}));
      const sellerToken = extractCreatedObjectId(result, getObjectType(typePackageId(ctx.config),"marketplace","SellerAuthToken"));
      console.log(`Created Seller Token at ${sellerToken} for Address ${addr}`);

      if(opts.setActive){
        ctx.config.as.sellerAuthTokenId = sellerToken;
        await saveState(ctx.config, opts.config);
      }
    }),
  );

  // create-interface
  call.addCommand(
    coinTypeOpt(
      configOpt(
        new Command('create-interface')
          .description('Create a new Interface object for this AS')
          .option('--as-registry-id <id>', 'AsRegistry shared object ID (fallback: package.globalRegistryId in config)')
          .option('--as-auth-cap-id <id>', 'AsAuthCap object ID (fallback: as.asAuthCapId in config)')
          .option('--save', 'Save to the interface list in the state file')
          .requiredOption('--interface-id <n>', 'Interface identifier (u16)', parseInt),
      ),
    ).action(
      async (opts: { config: string; asRegistryId?: string; asAuthCapId?: string; save: boolean; interfaceId: number; coinType: string;}) => {
        const ctx = await makeCtx(opts.config);
        const asRegistryId = resolve(opts.asRegistryId, ctx.config.as?.asRegistryId, 'as-registry-id');
        const asAuthCapId = resolve(opts.asAuthCapId, ctx.config.as?.asAuthCapId, 'as-auth-cap-id');

        const result = await runTx(
          ctx,
          buildCreateInterface({
            packageId: ctx.config.sui.packageId,
            globalRegistryId: ctx.config.sui.globalRegistryId,
            asRegistryId,
            asAuthCapId,
            interfaceId: opts.interfaceId,
          }),
        );

        const interfaceObjId = extractCreatedObjectId(result, getObjectType(typePackageId(ctx.config), "registry","Interface"));
        console.log(`Created new Interface for ${ctx.config.as.isdAsId} at ${interfaceObjId}`);

        if(opts.save){
          (ctx.config.as.interfaces ??= []).push(interfaceObjId);
          await saveState(ctx.config, opts.config);
        }
      },
    ),
  );

  // create-listing
  call.addCommand(
    coinTypeOpt(
      configOpt(
        new Command('create-listing')
          .description('Issue a HummingbirdAsset and create a listing on an Interface')
          .option('--ingress-id <id>', 'Ingress Id', parseInt)
          .option('--egress-id <id>', 'Egress Id', parseInt)
          .option('--as-auth-cap-id <id>', 'AsAuthCap object ID (fallback: as.asAuthCapId in config)')
          .option('--seller-auth-token-id <id>', 'SellerAuthToken object ID (fallback: as.sellerAuthTokenId in config)')
          .requiredOption('--bandwidth <n>', 'Total bandwidth in kb/s (u64)', parseInt)
          .requiredOption('--start-time <s>', 'Start epoch seconds (u64)', parseInt)
          .requiredOption('--exp-time <s>', 'Expiry epoch seconds (u64)', parseInt)
          .requiredOption('--time-granularity <n>', 'Minimum time slice in seconds (u64)', parseInt)
          .option('--time-min-duration <n>', 'Minimum purchasable duration in seconds (u64, defaults to --time-granularity)', parseInt)
          .option('--time-max-duration <n>', 'Maximum purchasable duration in seconds (u64, defaults to the whole validity)', parseInt)
          .requiredOption('--min-bandwidth <n>', 'Minimum bandwidth slice in kb/s (u32)', parseInt)
          .option('--max-bandwidth <n>', 'Maximum bandwidth slice in kb/s (u32, defaults to --bandwidth)', parseInt)
          .requiredOption('--price <n>', 'Price in coin base units per unit bandwidth per time (u64)', parseInt),
      ),
    ).action(
      async (opts: {
        config: string;
        ingressId?: number;
        egressId?: number;
        asAuthCapId?: string;
        sellerAuthTokenId?: string;
        bandwidth: number;
        startTime: number;
        expTime: number;
        timeGranularity: number;
        timeMinDuration?: number;
        timeMaxDuration?: number;
        minBandwidth: number;
        maxBandwidth?: number;
        price: number;
        coinType: string;
      }) => {
        const ctx = await makeCtx(opts.config);
        const asAuthCapId = resolve(opts.asAuthCapId, ctx.config.as?.asAuthCapId, 'as-auth-cap-id');
        const sellerAuthTokenId = resolve(opts.sellerAuthTokenId, ctx.config.as?.sellerAuthTokenId, 'seller-auth-token-id');
        const asRegistryId = resolve(undefined, ctx.config.as.asRegistryId, 'as-registry-id');
        const ifId = opts.ingressId ?? opts.egressId;
        const interfaceObjectId = ifId !== undefined
          ? deriveIfIdFromAS(asRegistryId, ifId)
          : ctx.config.as.interfaces?.[0];
        if (!interfaceObjectId) {
          console.log("Must specify one of --ingress-id, --egress-id or create an interface with --save");
          return;
        }
        // Fetch interface object to get isd_as_id.
        const interfaceObj = await ctx.client.getObject({
          objectId: interfaceObjectId,
          include: { json: true },
        });
        const interfaceFields = getObjectFields(interfaceObj);
        const isdAsId = BigInt(interfaceFields.isd_as_id as string);

        const result = await runTx(
          ctx,
          buildCreateListing(undefined, {
            packageId: ctx.config.sui.packageId,
            globalRegistryId: ctx.config.sui.globalRegistryId,
            interfaceObjectId,
            ingressId: opts.ingressId,
            egressId: opts.egressId,
            asAuthCapId,
            sellerAuthTokenId,
            isdAsId,
            bandwidth: opts.bandwidth,
            startTime: BigInt(opts.startTime),
            expTime: BigInt(opts.expTime),
            routerOnly: false,
            timeGranularity: BigInt(opts.timeGranularity),
            timeMinDuration: BigInt(opts.timeMinDuration ?? opts.timeGranularity),
            timeMaxDuration: BigInt(opts.timeMaxDuration ?? opts.expTime - opts.startTime),
            minBandwidth: opts.minBandwidth,
            maxBandwidth: opts.maxBandwidth ?? opts.bandwidth,
            price: BigInt(opts.price),
            coinType: opts.coinType,
          }),
        );
        console.log(`Successfully published listing at ${extractCreatedObjectId(result, getObjectType(typePackageId(ctx.config), "marketplace", `AssetListing<${opts.coinType.toString()}>`))}`)
      },
    ),
  );

  // buy-and-take
  call.addCommand(
    coinTypeOpt(
      configOpt(
        new Command('buy-and-take')
          .description('Buy a listing slice and transfer the resulting asset to the signer')
          .requiredOption('--listing-id <id>', 'Listing ID (ObjectBag key)')
          .requiredOption('--start-time <s>', 'Desired start time (u64)', parseInt)
          .requiredOption('--exp-time <s>', 'Desired expiry time (u64)', parseInt)
          .requiredOption('--bandwidth <n>', 'Desired bandwidth (u64)', parseInt)
          .requiredOption('--max-price <n>', 'Max price to pay for this asset (u64)', parseInt)
          .option('--payment-coin-id <id>', 'Coin object ID to pay with (omit to pay from the buyer\'s balance)'),
      ),
    ).action(
      async (opts: {
        config: string;
        listingId: string;
        startTime: number;
        expTime: number;
        bandwidth: number;
        maxPrice: number;
        paymentCoinId: string;
        coinType: string;
      }) => {
        const ctx = await makeCtx(opts.config);
        const listing = await ctx.client.getObject({ objectId: opts.listingId, include: { json: true } });
        const interfaceObjectId = listingInterfaceId(listing);

        const result = await runTx(
          ctx,
          buildBuyAndTake({
            packageId: ctx.config.sui.packageId,
            globalRegistryId: ctx.config.sui.globalRegistryId,
            interfaceObjectId: interfaceObjectId,
            listingId: opts.listingId,
            startTime: BigInt(opts.startTime),
            expTime: BigInt(opts.expTime),
            bandwidth: opts.bandwidth,
            maxPrice: BigInt(opts.maxPrice),
            coinType: opts.coinType,
            buyer: ctx.clientSigner.toSuiAddress(),
            paymentCoinId: opts.paymentCoinId,
          }),
          ctx.clientSigner,
        );
        console.log(`Purchased asset ${extractCreatedObjectId(result,getObjectType(typePackageId(ctx.config),"hummingbird_asset","HummingbirdAsset"))}`);
      },
    ),
  );

  // redeem
  call.addCommand(
    configOpt(
      new Command('redeem')
        .description('Redeem ingress + egress assets with the buyer wallet, wait for delivery, and store the reservation')
        .requiredOption('--ingress-asset-id <id>', 'Ingress HummingbirdAsset object ID')
        .requiredOption('--egress-asset-id <id>', 'Egress HummingbirdAsset object ID'),
    ).action(
      async (opts: { config: string; ingressAssetId: string; egressAssetId: string }) => {
        const ctx = await makeCtx(opts.config);
        const authKeypair = await deriveEncryptionKeypair(ctx.clientSigner);

        const ingressAsset = getHummingbirdAsset(await ctx.client.getObject({ objectId: opts.ingressAssetId, include: { json: true } }));
        const egressAsset = getHummingbirdAsset(await ctx.client.getObject({ objectId: opts.egressAssetId, include: { json: true } }));
        const overlap = redeemableOverlap(ingressAsset, egressAsset);

        const grpcClient = createSuiGrpcClient(ctx.config.sui.network, ctx.config.sui.grpcUrl);
        console.log('Redeeming and waiting for the AS to deliver the reservation…');
        const delivery = await redeemFromAs({
          client: ctx.client,
          listener: new DeliveryListener(grpcClient),
          signer: ctx.clientSigner,
          packageId: ctx.config.sui.packageId,
          typePackageId: typePackageId(ctx.config),
          tx: buildRedeem({
            packageId: ctx.config.sui.packageId,
            globalRegistryId: ctx.config.sui.globalRegistryId,
            ingress: ingressAsset,
            egress: egressAsset,
            buyer: ctx.clientSigner.toSuiAddress(),
            publicKey: authKeypair.publicKey,
          }),
          timeoutMs: ctx.config.client.timeoutSecs * 1000,
        });

        const ak = new Uint8Array(await openSealed(authKeypair, delivery.encryptedReservation));

        const db = openDB(ctx.config.market.dbPath);
        insertReservation(db, {
          requestId: delivery.requestObjectId,
          resId:     delivery.resId,
          ia:        ingressAsset.isdAsId,
          ingressId: ingressAsset.ifIngressId!,
          egressId:  egressAsset.ifEgressId!,
          bw:        delivery.bwRounded,
          bwEncoding: delivery.bwDataplaneEncoding,
          startsAt:  overlap.startTime,
          stopsAt:   overlap.expTime,
          ak,
        });
        db.close();

        console.log(`✓ Reservation stored`);
        console.log(`  res_id   : ${delivery.resId}`);
        console.log(`  bw       : ${delivery.bwRounded}`);
        console.log(`  encoding : ${delivery.bwDataplaneEncoding}`);
        console.log(`  ak       : ${Buffer.from(ak).toString('hex')}`);
      },
    ),
  );

  // accept-redemption
  call.addCommand(
    configOpt(
      new Command('accept-redemption')
        .description('Accept a redeem request as the AS, so that the buyer cannot reclaim the assets for now')
        .requiredOption('--redeem-request-id <id>', 'RedeemRequest object ID')
        .option('--as-auth-cap-id <id>', 'AsAuthCap object ID (fallback: as.asAuthCapId in config)'),
    ).action(async (opts: { config: string; redeemRequestId: string; asAuthCapId?: string }) => {
      const ctx = await makeCtx(opts.config);
      const asAuthCapId = resolve(opts.asAuthCapId, ctx.config.as.asAuthCapId, 'as-auth-cap-id');
      await runTx(ctx, buildAcceptRedemption({ packageId: ctx.config.sui.packageId, redeemRequestId: opts.redeemRequestId, asAuthCapId }));
    }),
  );

  // reject-redemption
  call.addCommand(
    configOpt(
      new Command('reject-redemption')
        .description('Decline a redeem request as the AS, which returns the assets to the buyer')
        .requiredOption('--redeem-request-id <id>', 'RedeemRequest object ID')
        .requiredOption('--error <text>', 'Reason shown to the buyer')
        .option('--as-auth-cap-id <id>', 'AsAuthCap object ID (fallback: as.asAuthCapId in config)'),
    ).action(async (opts: { config: string; redeemRequestId: string; error: string; asAuthCapId?: string }) => {
      const ctx = await makeCtx(opts.config);
      const asAuthCapId = resolve(opts.asAuthCapId, ctx.config.as.asAuthCapId, 'as-auth-cap-id');
      await runTx(ctx, buildRejectRedemption({ packageId: ctx.config.sui.packageId, redeemRequestId: opts.redeemRequestId, asAuthCapId, error: opts.error }));
    }),
  );

  // reclaim-assets
  call.addCommand(
    configOpt(
      new Command('reclaim-assets')
        .description('Take the assets back from a redeem request that the AS did not answer in time (buyer wallet)')
        .requiredOption('--redeem-request-id <id>', 'RedeemRequest object ID'),
    ).action(async (opts: { config: string; redeemRequestId: string }) => {
      const ctx = await makeCtx(opts.config);
      await runTx(ctx, buildReclaimAssets({ packageId: ctx.config.sui.packageId, redeemRequestId: opts.redeemRequestId }), ctx.clientSigner);
    }),
  );

  // deliver-reservation
  call.addCommand(
    configOpt(
      new Command('deliver-reservation')
        .description('Deliver an encrypted reservation to an accepted redeem request')
        .requiredOption('--redeem-request-id <id>', 'RedeemRequest object ID')
        .requiredOption('--encrypted-reservation <hex>', 'Encrypted reservation bytes as hex')
        .requiredOption('--res-id <id>', 'Per AS Reservation Id')
        .requiredOption('--bw-rounded <num>', 'Rounded BW')
        .requiredOption('--bw-dataplane-encoding <enc>', 'Dataplane representation')
        .option('--as-auth-cap-id <id>', 'AsAuthCap object ID (fallback: as.asAuthCapId in config)'),
    ).action(
      async (opts: { config: string; redeemRequestId: string; encryptedReservation: string; resId: string; bwRounded: string; bwDataplaneEncoding: string; asAuthCapId?: string; }) => {
        const ctx = await makeCtx(opts.config);
        await runTx(
          ctx,
          buildDeliverReservation({
            packageId: ctx.config.sui.packageId,
            redeemRequestId: opts.redeemRequestId,
            asAuthCapId: resolve(opts.asAuthCapId, ctx.config.as.asAuthCapId, 'as-auth-cap-id'),
            encryptedReservation: hexToBytes(opts.encryptedReservation),
            resId: BigInt(opts.resId),
            bwRounded: BigInt(opts.bwRounded),
            bwDataplaneEncoding: Number(opts.bwDataplaneEncoding),
          }),
        );
      },
    ),
  );

  // delist-and-take
  call.addCommand(
    coinTypeOpt(
      configOpt(
        new Command('delist-and-take')
          .description('Remove a listing and return the wrapped asset to the signer')
          .requiredOption('--interface-object-id <id>', 'Interface object ID')
          .requiredOption('--listing-id <id>', 'Listing ID (ObjectBag key)')
          .option('--seller-auth-token-id <id>', 'SellerAuthToken object ID (fallback: as.sellerAuthTokenId in config)'),
      ),
    ).action(
      async (opts: {
        config: string;
        interfaceObjectId: string;
        listingId: string;
        sellerAuthTokenId?: string;
        coinType: string;
      }) => {
        const ctx = await makeCtx(opts.config);
        const sellerAuthTokenId = resolve(opts.sellerAuthTokenId, ctx.config.as?.sellerAuthTokenId, 'seller-auth-token-id');
        await runTx(
          ctx,
          buildDelistAndTake({
            packageId: ctx.config.sui.packageId,
            globalRegistryId: ctx.config.sui.globalRegistryId,
            interfaceObjectId: opts.interfaceObjectId,
            listingId: opts.listingId,
            sellerAuthTokenId,
            coinType: opts.coinType,
            owner: ctx.signer.toSuiAddress(),
          }),
        );
      },
    ),
  );

  // list-listings
  call.addCommand(
    configOpt(
      new Command('list-listings')
        .description('List all listings for a given AS interface')
        .requiredOption('--isd-as-id <ia>', 'ISD-AS identifier (e.g. 1-ff00:0:1)')
        .requiredOption('--interface-id <n>', 'Interface identifier (u16)', parseInt),
    ).action(async (opts: { config: string; isdAsId: string; interfaceId: number }) => {
      const ctx = await makeCtx(opts.config);
      const asRegistryId = deriveRegistryId(ctx.config.sui.globalRegistryId, isdAsIdToU64(opts.isdAsId));
      const interfaceObjId = deriveIfIdFromAS(asRegistryId, opts.interfaceId);
      console.log(`Interface: ${interfaceObjId}`);

      // GraphQL JSON: Bag { id: UID } → `id` is a canonical address string.
      const interfaceObj = await ctx.client.getObject({ objectId: interfaceObjId, include: { json: true } });
      const ifaceJson = interfaceObj.object.json;
      if (!ifaceJson) {
        throw new Error(`Interface object not found at derived ID ${interfaceObjId}`);
      }

      const bagId = (ifaceJson['listings'] as { id: string } | undefined)?.id;
      if (!bagId) {
        throw new Error(`Could not locate listings bag in interface. Raw json:\n${JSON.stringify(ifaceJson, null, 2)}`);
      }

      let cursor: string | null = null;
      let total = 0;
      while (true) {
        const page: SuiClientTypes.ListDynamicFieldsResponse = await ctx.client.listDynamicFields({ parentId: bagId, cursor });
        for (const entry of page.dynamicFields) {
          total++;
          const objectId = entry.$kind === 'DynamicObject' ? entry.childId : entry.fieldId;
          const listingObj = await ctx.client.getObject({ objectId, include: { json: true } });
          console.log(`\nListing ${objectId}:`);
          console.log(JSON.stringify(listingObj.object.json, null, 2));
        }
        if (!page.hasNextPage) break;
        cursor = page.cursor;
      }

      if (total === 0) console.log('No listings found.');
      else console.log(`\nTotal: ${total} listing(s).`);
    }),
  );

  // owned-assets
  call.addCommand(
    configOpt(
      new Command('owned-assets')
        .description('List all assets owned by the buyer wallet'),
    ).action(async (opts: { config: string; }) => {
      const ctx = await makeCtx(opts.config);

      const objects = await listAllOwnedObjects(
        ctx.client,
        ctx.clientSigner.toSuiAddress(),
        getObjectType(typePackageId(ctx.config), "hummingbird_asset", "HummingbirdAsset"),
      );

      if (objects.length === 0) {
        console.log("No objects found");
        return;
      }

      const COL = { objectId: 66, isdAsId: 20, ingress: 9, egress: 9, start: 20, end: 20, bw: 12 };
      const header = [
        'Object ID'.padEnd(COL.objectId),
        'ISD-AS ID'.padEnd(COL.isdAsId),
        'Ingress'.padEnd(COL.ingress),
        'Egress'.padEnd(COL.egress),
        'Start Time'.padEnd(COL.start),
        'End Time'.padEnd(COL.end),
        'BW (kbps)'.padEnd(COL.bw),
      ].join(' | ');
      const separator = '-'.repeat(header.length);
      console.log(separator);
      console.log(header);
      console.log(separator);

      objects.forEach((object) => {
        const fields = object.json as Record<string, unknown> ?? {};
        console.log([
          object.objectId.padEnd(COL.objectId),
          String(fields.isd_as_id ?? '?').padEnd(COL.isdAsId),
          String(fields.if_ingress_id ?? '-').padEnd(COL.ingress),
          String(fields.if_egress_id ?? '-').padEnd(COL.egress),
          String(fields.start_time ?? '?').padEnd(COL.start),
          String(fields.exp_time ?? '?').padEnd(COL.end),
          String(fields.bandwidth ?? '?').padEnd(COL.bw),
        ].join(' | '));
      });
      console.log(separator);
    }),
  );

  // redeem-requests
  call.addCommand(
    configOpt(
      new Command('redeem-requests')
        .description('Show redeem requests in escrow that this AS should answer or this buyer opened'),
    ).action(async (opts: { config: string; }) => {
      const ctx = await makeCtx(opts.config);

      const ownIa = ctx.config.as.isdAsId ? isdAsIdToU64(ctx.config.as.isdAsId) : undefined;
      const buyer = ctx.clientSigner.toSuiAddress();
      const { requests } = await listOpenRedeemRequests(ctx.client, typePackageId(ctx.config),
        r => r.ia === ownIa || r.buyer === buyer);

      if (requests.length === 0) {
        console.log("No objects found");
        return;
      }

      const COL = { objectId: 66, ingress: 10, egress: 10, bandwidth: 10, accepted: 8, reclaimable: 24, buyer: 66};
      const header = [
        'Object ID'.padEnd(COL.objectId),
        'Ingress'.padEnd(COL.ingress),
        'Egress'.padEnd(COL.egress),
        'Bandwidth'.padEnd(COL.bandwidth),
        'Accepted'.padEnd(COL.accepted),
        'Reclaimable from'.padEnd(COL.reclaimable),
        'Buyer'.padEnd(COL.buyer),
      ].join(' | ');
      const separator = '-'.repeat(header.length);
      console.log(separator);
      console.log(header);
      console.log(separator);

      requests.forEach((r) => {
        console.log([
          r.requestObjectId.padEnd(COL.objectId),
          String(r.ingressId).padEnd(COL.ingress),
          String(r.egressId).padEnd(COL.egress),
          String(r.bandwidth).padEnd(COL.bandwidth),
          (r.accepted ? 'yes' : 'no').padEnd(COL.accepted),
          new Date(r.reclaimableAtMs).toISOString().padEnd(COL.reclaimable),
          r.buyer.padEnd(COL.buyer),
        ].join(' | '));
      });
      console.log(separator);
    }),
  );

  return call;
}
