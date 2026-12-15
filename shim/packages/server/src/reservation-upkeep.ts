import { deleteExpiredReservations, syncReservations } from '@sui-shim/core';
import type { AppState } from './state.js';

const INTERVAL_MS = 60 * 60 * 1000;

/**
 * Store on-chain reservations that the database misses and delete expired ones from the chain,
 * now and then once an hour.
 */
export function startReservationUpkeep(state: AppState): void {
  // Reported once per run, not every hour.
  const reported = new Set<string>();

  const run = async () => {
    const params = {
      client: state.client,
      db: state.db,
      packageId: state.config.sui.packageId,
      signer: state.clientSigner,
    };
    try {
      const { stored, unreadable } = await syncReservations({ ...params, authKeypair: state.authKeypair });
      if (stored > 0) console.log(`[Reservations] Stored ${stored} reservation(s) from the chain that the database did not have`);
      const fresh = unreadable.filter(id => !reported.has(id));
      fresh.forEach(id => reported.add(id));
      if (fresh.length > 0) {
        console.warn(`[Reservations] Cannot decrypt ${fresh.length} reservation(s). They were made for another key than the one in ${state.config.client.encryptionKeyPath}: ${fresh.join(', ')}`);
      }
      const deleted = await deleteExpiredReservations(params);
      if (deleted > 0) console.log(`[Reservations] Deleted ${deleted} expired reservation(s) from the chain; the database keeps them`);
    } catch (err) {
      console.error('[Reservations] Upkeep failed, trying again in an hour:', err);
    }
  };

  void run();
  setInterval(() => void run(), INTERVAL_MS);
}
