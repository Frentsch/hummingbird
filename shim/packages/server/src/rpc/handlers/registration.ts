import { ConnectError, Code, createClient } from '@connectrpc/connect';
import type { HandlerContext, ServiceImpl } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { AccountService } from '../gen/hummingbird/v1/account_connect.js';
import { CreateChallengeResponse, RegisterASResponse } from '../gen/hummingbird/v1/account_pb.js';
import { ASRegistrationService } from '../gen/hummingbird/v1/registration_connect.js';
import { ShimCreateChallengeRequest, ShimRegisterASRequest } from '../gen/hummingbird/v1/registration_pb.js';
import { buildRegisterSeller, executeTransaction, extractCreatedObjectId, getObjectType, saveConfig, typePackageId, u64ToIsdAsId } from '@sui-shim/core';
import type { AppState } from '../../state.js';
import { toConnectError } from '../errors.js';
import { deriveObjectID } from '@mysten/sui/utils';
import { bcs } from '@mysten/sui/bcs';

function extractAuthority(ctx: HandlerContext): string {
  // HTTP/2 uses :authority; HTTP/1.1 uses Host.
  return ctx.requestHeader.get('authority') ?? ctx.requestHeader.get('host') ?? '';
}

export function createRegistrationServiceImpl(
  state: AppState,
): Pick<ServiceImpl<typeof AccountService>, 'createChallenge' | 'registerAS'> {
  if (!state.authServerUrl) {
    return {
      createChallenge() {
        throw new ConnectError(
          'auth-server not configured (set market.authServerUrl in shim.toml)',
          Code.Unimplemented,
        );
      },
      registerAS() {
        throw new ConnectError(
          'auth-server not configured (set market.authServerUrl in shim.toml)',
          Code.Unimplemented,
        );
      },
    };
  }

  const suiAddress = state.asSigner.getPublicKey().toSuiAddress();
  const transport = createConnectTransport({ baseUrl: state.authServerUrl, httpVersion: '1.1' });
  const authServerClient = createClient(ASRegistrationService, transport);

  return {
    async createChallenge(req) {
      try{
        const result = await authServerClient.createChallenge(
          new ShimCreateChallengeRequest({ ia: req.ia, suiAddress }),
        );
        return new CreateChallengeResponse({
          id: result.id,
          value: result.value,
        });
      }catch (error){
        throw authServerError(error);
      }
    },

    async registerAS(req, ctx) {
      const sm = req.signedChallenge;
      if (!sm) {
        throw new ConnectError('signed_challenge is required', Code.InvalidArgument);
      }

      try{
        let result;
        try {
          result = await authServerClient.registerAS(
            new ShimRegisterASRequest({
              id: req.id,
              signedChallenge: sm,
              authority: extractAuthority(ctx),
            }),
          );
        } catch (error) {
          throw authServerError(error);
        }

        const asAuthCapId = result.authCapId;
        if(asAuthCapId != ""){
          state.config.as.asAuthCapId = asAuthCapId;
          state.config.as.isdAsId = u64ToIsdAsId(result.isdAsId);
          state.config.as.asRegistryId = deriveObjectID(state.config.sui.globalRegistryId!, 'u64',  bcs.U64.serialize(result.isdAsId).toBytes());
          await saveConfig(state.config, state.configPath);
        }
        
        //create seller auth token if not exists
        const sellerAuthTokenType = getObjectType(typePackageId(state.config), 'marketplace', 'SellerAuthToken');
        const { objects: sellerTokens } = await state.client.listOwnedObjects({
          owner: state.asSigner.getPublicKey().toSuiAddress(),
          type: sellerAuthTokenType,
        });
        if (sellerTokens.length === 0) {
          console.log("registering new seller");
          const sellerResult = await executeTransaction(state.client, state.asSigner,
            buildRegisterSeller({
              packageId: state.config.sui.packageId,
              paymentAddress: state.asSigner.getPublicKey().toSuiAddress(),
            })
          );
          const sellerAuthTokenId = extractCreatedObjectId(sellerResult, sellerAuthTokenType);
          state.config.as.sellerAuthTokenId = sellerAuthTokenId;
          await saveConfig(state.config, state.configPath);
        } else if (!sellerTokens.some(token => token.objectId === state.config.as.sellerAuthTokenId)) {
          // For example after the config was set up again for the same wallet or a new deployment.
          state.config.as.sellerAuthTokenId = sellerTokens[0]!.objectId;
          await saveConfig(state.config, state.configPath);
        }
              
        return new RegisterASResponse({ jwtPublisher: 'dummy-token', jwtRedemption: 'dummy-token' });
      }catch(error) {
        if (error instanceof ConnectError) throw error;
        // The AS itself is registered by now; its config or seller token is missing.
        const { rawMessage, code } = toConnectError(error);
        throw new ConnectError(`The AS is registered, but finishing the setup failed: ${rawMessage}. Register again once this is fixed`, code);
      }
    },
  };
}

// An auth-server that cannot be reached is reported as Unavailable; errors the
// auth-server itself returns (bad signature, failed on-chain registration, ...)
// keep their code and message.
function authServerError(error: unknown): ConnectError {
  const err = ConnectError.from(error);
  // Only connection errors have a cause. The auth-server itself also answers with Unavailable,
  // when it can't get the trust material to check the AS's signature.
  if (err.cause !== undefined && (err.code === Code.Unavailable || err.code === Code.Unknown)) {
    return new ConnectError(`Failed to reach the auth server: ${err.rawMessage}. Make sure it is running`, Code.Unavailable);
  }
  return new ConnectError(`auth-server: ${err.rawMessage}`, err.code);
}
