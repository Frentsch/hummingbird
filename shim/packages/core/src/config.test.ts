import { describe, it, expect } from 'vitest';
import { writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from './config.js';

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
