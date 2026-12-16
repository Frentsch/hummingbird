import { describe, expect, it } from 'vitest';
import { SimulationError } from '@mysten/sui/client';
import { SuiTransactionError } from './errors.js';
import { errorMessage, explainError } from './explain-error.js';

const abort = (module: string, abortCode: string) =>
  ({ $kind: 'MoveAbort', message: 'abort', MoveAbort: { abortCode, location: { module, functionName: 'f' } } }) as any;

describe('explainError', () => {
  // The texts are the ones the testnet endpoints answer with.
  it.each([
    ['Invalid argument: Unable to perform gas selection due to insufficient SUI balance (in address balance or coins) for account 0xabc to satisfy required budget 5000000.',
      'FailedPrecondition', /wallet 0xabc .* 0\.005 SUI/],
    ['Transaction resolution failed: Error in 1st command, Insufficient coin balance for operation.', 'FailedPrecondition', /enough coins/],
    ['InsufficientCoinBalance in command 0', 'FailedPrecondition', /enough coins/],
    ['Object 0xabc not found', 'NotFound', /0xabc doesn't exist/],
    ['Invalid argument: Transaction fails in simulation: Move Runtime Abort. Location: e689::marketplace::execute_payment (function index 12) at offset 35, Abort Code: 5 in command 1',
      'InvalidArgument', /higher than max_price/],
    ['Invalid argument: Error checking transaction input objects: Transaction was not signed by the correct sender: Object 0xa is owned by account address 0xb, but given owner/signer address is 0xc',
      'PermissionDenied', /0xa belongs to the wallet 0xb, .* wallet 0xc/],
    ['GraphQL request failed: Too Many Requests (429)', 'ResourceExhausted', /limiting/],
    ['GraphQL request failed: Not Found (404)', 'Unavailable', /404/],
    ['No connection established. Last error: Error: connect ECONNREFUSED 127.0.0.1:1.', 'Unavailable', /ECONNREFUSED/],
  ])('%s', (text, kind, message) => {
    const explained = explainError(new Error(text));
    expect(explained?.kind).toBe(kind);
    expect(explained?.message).toMatch(message);
  });

  it('names the reason if the endpoint is unreachable', () => {
    const err = new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND nope.invalid') });
    expect(errorMessage(err)).toBe("Can't reach the Sui endpoint: getaddrinfo ENOTFOUND nope.invalid");
  });

  it('tells equal abort codes of different modules apart', () => {
    const message = (module: string) => errorMessage(new SimulationError('x', { executionError: abort(module, '1') }));
    expect(message('marketplace')).toMatch(/interval/);
    expect(message('hummingbird_asset')).toMatch(/bandwidth/);
    expect(message('registry')).toMatch(/interface already exists/);
    expect(message('balance')).toBe('The contract refused the transaction: abort code 1 in balance::f');
  });

  it('explains aborts that only happened on chain', () => {
    const err = new SuiTransactionError('Transaction failed: x', 'digest', { cause: abort('hummingbird_asset', '12') });
    expect(errorMessage(err)).toMatch(/can't be reclaimed yet/);
  });

  it('leaves other errors as they are', () => {
    expect(explainError(new Error('something else'))).toBeUndefined();
    expect(errorMessage(new Error('something else'))).toBe('something else');
    expect(errorMessage('text')).toBe('text');
  });
});
