import sodium from 'libsodium-wrappers';
import { hkdfSync } from 'node:crypto';
import { decodeSuiPrivateKey } from '@mysten/sui/cryptography';
import type { Keypair } from '@mysten/sui/cryptography';

/** X25519 key pair that the AS encrypts reservation keys for. */
export interface AuthKeypair {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

// Never change this: the key would be a different one, and reservations that are already on
// chain could no longer be decrypted. A new version would have to try both.
const DERIVATION_LABEL = 'hummingbird/reservation-encryption/v1';

/**
 * Derive the buyer's encryption key from its Sui wallet, so that the wallet is the only secret
 * to back up. Works for every key scheme, as it uses the private key and not a signature:
 * ML-DSA-65 signatures are different each time.
 */
export async function deriveEncryptionKeypair(wallet: Keypair): Promise<AuthKeypair> {
  await sodium.ready;
  const { secretKey } = decodeSuiPrivateKey(wallet.getSecretKey());
  const seed = new Uint8Array(hkdfSync('sha256', secretKey, '', DERIVATION_LABEL, sodium.crypto_box_SEEDBYTES));
  const { publicKey, privateKey } = sodium.crypto_box_seed_keypair(seed);
  return { publicKey, privateKey };
}

export async function sealToPublicKey(publicKey: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  await sodium.ready;
  return sodium.crypto_box_seal(message, publicKey);
}

export async function openSealed(keypair: AuthKeypair, ciphertext: Uint8Array): Promise<Uint8Array> {
  await sodium.ready;
  return sodium.crypto_box_seal_open(ciphertext, keypair.publicKey, keypair.privateKey);
}
