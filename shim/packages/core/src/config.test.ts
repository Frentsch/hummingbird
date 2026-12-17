import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, saveState, statePath } from './config.js';

function makeTempPath(): string {
  return join(tmpdir(), `shim-config-test-${Date.now()}.toml`);
}

const VALID_TOML = `
[sui]
network = "testnet"
keystorePath = "/tmp/sui.keystore"
packageId = "0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890ab"
globalRegistryId = "0x1"

[as]

[client]

[market]
authServerUrl = "http://localhost:9092"
grpcPort = 9090
dbPath = "./reservations.db"
`;

describe('loadConfig', () => {
  it('parses a valid TOML config', async () => {
    const path = makeTempPath();
    await writeFile(path, VALID_TOML, 'utf-8');
    try {
      const cfg = await loadConfig(path);
      expect(cfg.sui.network).toBe('testnet');
      expect(cfg.market.grpcPort).toBe(9090);
      expect(cfg.market.listenAddress).toBe('127.0.0.1');
      expect(cfg.market.coinType).toBe('0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI');
    } finally {
      await unlink(path);
    }
  });

  it('throws on missing file', async () => {
    await expect(loadConfig('/nonexistent/shim.toml')).rejects.toThrow();
  });

  it('throws on invalid network name', async () => {
    const path = makeTempPath();
    await writeFile(path, VALID_TOML.replace('testnet', 'badnet'), 'utf-8');
    try {
      await expect(loadConfig(path)).rejects.toThrow(/Invalid config/);
    } finally {
      await unlink(path);
    }
  });
});

describe('state file', () => {
  let dir: string;
  let path: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'shim-state-test-'));
    path = join(dir, 'my.toml');
    await writeFile(path, VALID_TOML.replace('[as]', '[as]\nwalletAddress = "0xa"\nisdAsId = "1-ff00:0:110"'));
  });
  afterEach(() => rm(dir, { recursive: true }));

  it('keeps the state out of the config file', async () => {
    const before = await readFile(path, 'utf-8');
    const config = await loadConfig(path);
    expect(config.as.isdAsId).toBe('1-ff00:0:110'); // without a state file
    config.as.isdAsId = '1-ff00:0:111';
    config.as.interfaces = ['0x5'];
    await saveState(config, path);

    expect(await readFile(path, 'utf-8')).toBe(before);
    expect((await loadConfig(path)).as).toEqual({ walletAddress: '0xa', isdAsId: '1-ff00:0:111', interfaces: ['0x5'] });
    expect(JSON.parse(await readFile(join(dir, 'my.state.json'), 'utf-8')).as).not.toHaveProperty('walletAddress');
  });

  it('ignores the state of another deployment', async () => {
    const config = await loadConfig(path);
    config.as.asAuthCapId = '0x6';
    await saveState(config, path);
    await writeFile(path, VALID_TOML.replace('globalRegistryId = "0x1"', 'globalRegistryId = "0x2"'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await loadConfig(path)).as).toEqual({});
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('refuses a damaged state file', async () => {
    await writeFile(statePath(path), '{');
    await expect(loadConfig(path)).rejects.toThrow(/Invalid state file/);
  });
});
