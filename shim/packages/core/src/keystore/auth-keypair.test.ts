import { describe, it, expect } from 'vitest';
import { decodeSuiPrivateKey } from '@mysten/sui/cryptography';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { MLDSA65Keypair } from '@mysten/sui/keypairs/mldsa65';
import { Secp256k1Keypair } from '@mysten/sui/keypairs/secp256k1';
import { Secp256r1Keypair } from '@mysten/sui/keypairs/secp256r1';
import { deriveEncryptionKeypair, openSealed, sealToPublicKey } from './auth-keypair.js';

describe('deriveEncryptionKeypair', () => {
  // If this fails, the shim can no longer decrypt reservations that are already on chain.
  it('always derives the same key', async () => {
    const wallet = Ed25519Keypair.fromSecretKey(new Uint8Array(32).fill(1));
    const { publicKey } = await deriveEncryptionKeypair(wallet);
    expect(Buffer.from(publicKey).toString('hex')).toBe('c29eb677c92b05308de824022c9a4d5468047e477e792411966fa3f18ecbeb44');
  });

  it.each([Ed25519Keypair, Secp256k1Keypair, Secp256r1Keypair, MLDSA65Keypair])('opens reservations after restoring a wallet (%o)', async (Scheme) => {
    const wallet = new Scheme();
    const restored = Scheme.fromSecretKey(decodeSuiPrivateKey(wallet.getSecretKey()).secretKey);
    const sealed = await sealToPublicKey((await deriveEncryptionKeypair(wallet)).publicKey, new Uint8Array([1, 2, 3]));
    expect(await openSealed(await deriveEncryptionKeypair(restored), sealed)).toEqual(new Uint8Array([1, 2, 3]));
    await expect(openSealed(await deriveEncryptionKeypair(new Scheme()), sealed)).rejects.toThrow();
  });
});
