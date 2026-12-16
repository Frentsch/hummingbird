import { describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { RedemptionRejectedError } from '@sui-shim/core';
import { toConnectError } from './errors.js';

describe('toConnectError', () => {
  it('maps explained errors to their code', () => {
    expect(toConnectError(new Error('Object 0xabc not found')).code).toBe(Code.NotFound);
    expect(toConnectError(new RedemptionRejectedError('no capacity')).code).toBe(Code.Aborted);
  });

  it('keeps ConnectErrors and the message of unknown errors', () => {
    const err = new ConnectError('x', Code.InvalidArgument);
    expect(toConnectError(err)).toBe(err);
    expect(toConnectError(new Error('disk full')).message).toBe('[internal] disk full');
  });
});
