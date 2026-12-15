import { Command } from 'commander';
import {
  deleteExpiredReservations,
  loadConfig,
  loadOrCreateEncryptionKeypair,
  openDB,
  queryReservations,
  syncReservations,
} from '@sui-shim/core';
import type { ReservationFilter } from '@sui-shim/core';
import { makeCtx } from '../ctx.js';

export function createReservationsCommand(): Command {
  const reservations = new Command('reservations').description('Manage stored reservations');

  reservations.addCommand(
    new Command('list')
      .description('List reservations stored in the local database')
      .option('-c, --config <path>', 'Path to shim.toml config file', 'shim.toml')
      .option('--ia <n>', 'Filter by ISD-AS id (u64)', BigInt)
      .option('--ingress-id <n>', 'Filter by ingress interface id', parseInt)
      .option('--egress-id <n>', 'Filter by egress interface id', parseInt)
      .option('--bw <n>', 'Filter by bandwidth (kbps)', parseInt)
      .option('--starts-at <ISO>', 'Filter by starts_at (exact match, ISO 8601)')
      .option('--stops-at <ISO>', 'Filter by stops_at (exact match, ISO 8601)')
      .action(async (opts: {
        config: string;
        ia?: bigint;
        ingressId?: number;
        egressId?: number;
        bw?: number;
        startsAt?: string;
        stopsAt?: string;
      }) => {
        const config = await loadConfig(opts.config);
        const db = openDB(config.market.dbPath);

        const filter: ReservationFilter = {};
        if (opts.ia        !== undefined) filter.ia        = opts.ia;
        if (opts.ingressId !== undefined) filter.ingressId = opts.ingressId;
        if (opts.egressId  !== undefined) filter.egressId  = opts.egressId;
        if (opts.bw        !== undefined) filter.bw        = opts.bw;
        if (opts.startsAt  !== undefined) filter.startsAt  = BigInt(Math.floor(new Date(opts.startsAt).getTime() / 1000));
        if (opts.stopsAt   !== undefined) filter.stopsAt   = BigInt(Math.floor(new Date(opts.stopsAt).getTime() / 1000));

        const rows = queryReservations(db, filter);
        db.close();

        if (rows.length === 0) {
          console.log('No reservations found.');
          return;
        }

        const COL = { key: 6, resId: 20, ia: 20, ingress: 10, egress: 10, bw: 14, enc: 10, startsAt: 24, stopsAt: 24, ak: 20 };
        const header = [
          'Key'.padEnd(COL.key),
          'Res ID'.padEnd(COL.resId),
          'IA'.padEnd(COL.ia),
          'Ingress'.padEnd(COL.ingress),
          'Egress'.padEnd(COL.egress),
          'BW (kbps)'.padEnd(COL.bw),
          'Encoding'.padEnd(COL.enc),
          'Starts At'.padEnd(COL.startsAt),
          'Stops At'.padEnd(COL.stopsAt),
          'AK',
        ].join(' | ');
        const separator = '-'.repeat(header.length);
        console.log(separator);
        console.log(header);
        console.log(separator);

        for (const r of rows) {
          console.log([
            String(r.key).padEnd(COL.key),
            String(r.resId).padEnd(COL.resId),
            String(r.ia).padEnd(COL.ia),
            String(r.ingressId).padEnd(COL.ingress),
            String(r.egressId).padEnd(COL.egress),
            String(r.bw).padEnd(COL.bw),
            String(r.bwEncoding).padEnd(COL.enc),
            new Date(Number(r.startsAt) * 1000).toISOString().padEnd(COL.startsAt),
            new Date(Number(r.stopsAt) * 1000).toISOString().padEnd(COL.stopsAt),
            Buffer.from(r.ak).toString('hex'),
          ].join(' | '));
        }
        console.log(separator);
        console.log(`Total: ${rows.length} reservation(s).`);
      }),
  );

  reservations.addCommand(
    new Command('sync')
      .description('Store on-chain reservations missing in the local database, and delete expired ones from the chain. The daemon does this by itself')
      .option('-c, --config <path>', 'Path to shim.toml config file', 'shim.toml')
      .action(async (opts: { config: string }) => {
        const ctx = await makeCtx(opts.config);
        const authKeypair = await loadOrCreateEncryptionKeypair(ctx.config.client.encryptionKeyPath);
        const db = openDB(ctx.config.market.dbPath);
        const params = { client: ctx.client, db, packageId: ctx.config.sui.packageId, signer: ctx.clientSigner };
        const { stored, unreadable } = await syncReservations({ ...params, authKeypair });
        console.log(`Stored ${stored} new reservation(s)`);
        for (const id of unreadable) console.log(`Cannot decrypt ${id}: made for another key than the one in ${ctx.config.client.encryptionKeyPath}`);
        console.log(`Deleted ${await deleteExpiredReservations(params)} expired reservation(s) from the chain`);
        db.close();
      }),
  );

  return reservations;
}
