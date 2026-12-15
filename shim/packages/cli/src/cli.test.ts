import { describe, it, expect } from 'vitest';
import { Command } from 'commander';
import { makeDaemonCommand } from './commands/daemon.js';
import { makeCallCommand } from './commands/call.js';
import { makeKeysCommand } from './commands/keys.js';

function makeTestProgram(): Command {
  return new Command('sui-shim')
    .exitOverride()
    .addCommand(makeDaemonCommand())
    .addCommand(makeCallCommand())
    .addCommand(makeKeysCommand());
}

describe('CLI command structure', () => {
  it('program has daemon command', () => {
    const prog = makeTestProgram();
    const cmd = prog.commands.find((c) => c.name() === 'daemon');
    expect(cmd).toBeDefined();
  });

  it('program has call command with 13 subcommands', () => {
    const prog = makeTestProgram();
    const call = prog.commands.find((c) => c.name() === 'call');
    expect(call).toBeDefined();
    const subNames = call!.commands.map((c) => c.name());
    // AS registration goes through the auth-server (marketplace_client --register), not a one-shot call.
    expect(subNames).toContain('register-seller');
    expect(subNames).toContain('create-interface');
    expect(subNames).toContain('create-listing');
    expect(subNames).toContain('buy-and-take');
    expect(subNames).toContain('redeem');
    expect(subNames).toContain('deliver-reservation');
    expect(subNames).toContain('accept-redemption');
    expect(subNames).toContain('reject-redemption');
    expect(subNames).toContain('reclaim-assets');
    expect(subNames).toContain('delist-and-take');
    expect(subNames).toContain('list-listings');
    expect(subNames).toContain('owned-assets');
    expect(subNames).toContain('redeem-requests');
    expect(subNames).toHaveLength(13);
  });

  it('program has keys command with list subcommand', () => {
    const prog = makeTestProgram();
    const keys = prog.commands.find((c) => c.name() === 'keys');
    expect(keys).toBeDefined();
    const subNames = keys!.commands.map((c) => c.name());
    expect(subNames).toContain('list');
  });

  it('call create-listing has required options', () => {
    const prog = makeTestProgram();
    const createListing = prog.commands
      .find((c) => c.name() === 'call')!
      .commands.find((c) => c.name() === 'create-listing')!;

    const opts = createListing.options.map((o) => o.long);
    expect(opts).toContain('--ingress-id');
    expect(opts).toContain('--egress-id');
    expect(opts).toContain('--bandwidth');
    expect(opts).toContain('--time-max-duration');
    expect(opts).toContain('--max-bandwidth');
    expect(opts).toContain('--config');
  });

  it('call buy-and-take has required options', () => {
    const prog = makeTestProgram();
    const buyAndTake = prog.commands
      .find((c) => c.name() === 'call')!
      .commands.find((c) => c.name() === 'buy-and-take')!;

    const opts = buyAndTake.options.map((o) => o.long);
    expect(opts).toContain('--listing-id');
    expect(opts).toContain('--max-price');
    expect(opts).toContain('--payment-coin-id');
    expect(opts).toContain('--coin-type');
  });

  it('daemon uses default config path shim.toml', () => {
    const prog = makeTestProgram();
    const daemon = prog.commands.find((c) => c.name() === 'daemon')!;
    const configOpt = daemon.options.find((o) => o.long === '--config');
    expect(configOpt?.defaultValue).toBe('shim.toml');
  });
});
