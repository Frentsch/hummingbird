import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, loadKeypairs } from '@sui-shim/core';
import { makeInitCommand } from './init.js';

const PACKAGE = `0x${'1'.repeat(64)}`;
const REGISTRY = `0x${'2'.repeat(64)}`;

describe('init', () => {
  let dir: string;
  let output: string;
  const init = (config: string, ...args: string[]) => makeInitCommand().exitOverride().parseAsync(
    ['--config', join(dir, config), '--package-id', PACKAGE, '--global-registry-id', REGISTRY, ...args], { from: 'user' });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'shim-init-test-'));
    output = '';
    vi.spyOn(console, 'log').mockImplementation((line: string) => { output += `${line}\n`; });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true });
  });

  it('creates a wallet and a config that the shim can load', async () => {
    await init('shim.toml');
    const config = await loadConfig(join(dir, 'shim.toml'));
    const [wallet, ...others] = await loadKeypairs({ path: config.sui.keystorePath });
    const address = wallet!.toSuiAddress();
    expect(others).toEqual([]);
    expect(config.sui).toMatchObject({ network: 'testnet', packageId: PACKAGE, globalRegistryId: REGISTRY });
    expect(config.sui.originalPackageId).toBeUndefined();
    expect([config.as.walletAddress, config.client.walletAddress]).toEqual([address, address]);
    expect(config.market.dbPath).toBe(join(dir, 'reservations.db'));
    expect(output).toContain(`https://faucet.sui.io/?address=${address}`);
    expect((await stat(config.sui.keystorePath)).mode & 0o777).toBe(0o600);
  });

  it('never overwrites a config, and uses an existing keystore', async () => {
    await init('shim.toml');
    const files = async () => Promise.all(['shim.toml', 'sui.keystore'].map(f => readFile(join(dir, f), 'utf-8')));
    const before = await files();
    await expect(init('shim.toml')).rejects.toThrow(/already exists/);
    await init('second.toml', '--network', 'mainnet', '--original-package-id', REGISTRY);
    expect(await files()).toEqual(before);
    const [first, second] = await Promise.all(['shim.toml', 'second.toml'].map(f => loadConfig(join(dir, f))));
    expect(second!.as.walletAddress).toBe(first!.as.walletAddress);
    expect(second!.sui).toMatchObject({ network: 'mainnet', originalPackageId: REGISTRY });
  });

  it('refuses invalid IDs before creating anything', async () => {
    await expect(init('shim.toml', '--package-id', 'nonsense')).rejects.toThrow(/Not a Sui object ID/);
    await expect(stat(join(dir, 'sui.keystore'))).rejects.toThrow();
  });
});
