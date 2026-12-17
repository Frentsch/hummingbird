#!/usr/bin/env node
import { Command } from 'commander';
import { errorMessage } from '@sui-shim/core';
import { makeDaemonCommand } from './commands/daemon.js';
import { makeInitCommand } from './commands/init.js';
import { makeCallCommand } from './commands/call.js';
import { makeKeysCommand } from './commands/keys.js';
import { createReservationsCommand } from './commands/reservations.js';

const program = new Command('sui-shim')
  .description('Hummingbird Sui shim — daemon and tooling for AS operators')
  .version('0.0.1');

program.addCommand(makeInitCommand());
program.addCommand(makeDaemonCommand());
program.addCommand(makeCallCommand());
program.addCommand(makeKeysCommand());
program.addCommand(createReservationsCommand());

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error('Error:', errorMessage(err));
  process.exit(1);
});
