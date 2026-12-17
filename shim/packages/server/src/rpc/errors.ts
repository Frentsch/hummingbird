import { Code, ConnectError } from '@connectrpc/connect';
import type { Interceptor } from '@connectrpc/connect';
import { explainError, RedemptionRejectedError, RedemptionTimeoutError, ValidationError } from '@sui-shim/core';

/** Connect reports any error that isn't a ConnectError as "internal error", without its message. */
export function toConnectError(err: unknown): ConnectError {
  if (err instanceof ConnectError) return err;
  if (err instanceof RedemptionTimeoutError) return new ConnectError(err.message, Code.DeadlineExceeded);
  if (err instanceof RedemptionRejectedError) return new ConnectError(err.message, Code.Aborted);
  if (err instanceof ValidationError) return new ConnectError(err.message, Code.InvalidArgument);
  const explained = explainError(err);
  if (explained) return new ConnectError(explained.message, Code[explained.kind], undefined, undefined, err);
  return new ConnectError(err instanceof Error ? err.message : String(err), Code.Internal, undefined, undefined, err);
}

/** Gives every failed call an error message that says what went wrong. */
export const errorInterceptor: Interceptor = (next) => async (req) => {
  try {
    return await next(req);
  } catch (err) {
    // The client gets the message; the log keeps the original error and its stack.
    if (!(err instanceof ConnectError)) console.error(`[RPC] ${req.method.name} failed:`, err);
    throw toConnectError(err);
  }
};
