import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Code, ConnectError } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppState } from '../../state.js';
import { ASRegistrationService } from '../gen/hummingbird/v1/registration_connect.js';
import { createRegistrationServiceImpl } from './registration.js';

const server = createServer(connectNodeAdapter({
  routes: router => router.service(ASRegistrationService, {
    createChallenge() { throw new ConnectError('cannot check the signature', Code.Unavailable); },
  }),
}));

/** Resolves to the error that the shim reports for a challenge. */
async function challengeError(port: number): Promise<ConnectError> {
  const state = {
    authServerUrl: `http://127.0.0.1:${port}`,
    asSigner: { getPublicKey: () => ({ toSuiAddress: () => '0x1' }) },
  } as unknown as AppState;
  const call = async () => createRegistrationServiceImpl(state).createChallenge({ ia: 1n } as never, {} as never);
  return call().then(() => { throw new Error('no error'); }, ConnectError.from);
}

describe('errors of the auth-server', () => {
  afterEach(() => { server.close(); });

  it('tells an error it returns from one while connecting to it', async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const answered = await challengeError(port);
    expect(answered).toMatchObject({ code: Code.Unavailable, rawMessage: 'auth-server: cannot check the signature' });

    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    const unreachable = await challengeError(port);
    expect(unreachable).toMatchObject({ code: Code.Unavailable });
    expect(unreachable.rawMessage).toContain('Failed to reach the auth server');
  });
});
