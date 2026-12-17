import { SuiGraphQLClient } from '@mysten/sui/graphql';
import { SuiGrpcClient, GrpcWebFetchTransport } from '@mysten/sui/grpc';
import { GrpcTransport } from '@protobuf-ts/grpc-transport';
import { ChannelCredentials } from '@grpc/grpc-js';
import type { GraphQLEndpoint } from './config.js';
import { failoverFetch } from './failover-fetch.js';
import type { Network } from './package/manifest.js';

export type { SuiGraphQLClient, SuiGrpcClient };

const GRAPHQL_URLS: Record<Network, string> = {
  mainnet: 'https://graphql.mainnet.sui.io/graphql',
  testnet: 'https://graphql.testnet.sui.io/graphql',
  devnet:  'https://sui-devnet.mystenlabs.com/graphql',
  localnet: 'http://127.0.0.1:9125/graphql',
};

const GRPC_FALLBACK_URLS: Record<Network, string> = {
  mainnet: 'https://fullnode.mainnet.sui.io',
  testnet: 'https://fullnode.testnet.sui.io',
  devnet:  'https://fullnode.devnet.sui.io',
  localnet: 'http://127.0.0.1:9000',
};

/** Return a SuiGraphQLClient for the given endpoints, or for the network's public one if there are none. */
export function createSuiClient(network: Network, endpoints?: GraphQLEndpoint[]): SuiGraphQLClient {
  if (!endpoints?.length) return new SuiGraphQLClient({ url: GRAPHQL_URLS[network], network });
  return new SuiGraphQLClient({ url: endpoints[0]!.url, network, fetch: failoverFetch(endpoints) });
}

/**
 * Return a SuiGrpcClient for the given network.
 * If grpcUrl is provided (e.g. "fullnode.testnet.sui.io:443"), uses native gRPC over TLS;
 * a URL starting with "http://" (e.g. "http://127.0.0.1:9000" for a local network) uses
 * plaintext gRPC. Otherwise falls back to the SDK's default gRPC-web transport.
 */
export function createSuiGrpcClient(network: Network, grpcUrl?: string): SuiGrpcClient {
  if (grpcUrl) {
    const plaintext = grpcUrl.startsWith('http://');
    const transport = new GrpcTransport({
      host: plaintext ? grpcUrl.slice('http://'.length) : grpcUrl,
      channelCredentials: plaintext ? ChannelCredentials.createInsecure() : ChannelCredentials.createSsl(),
    });
    return new SuiGrpcClient({ network, transport });
  }
  const transport = new GrpcWebFetchTransport({ baseUrl: GRPC_FALLBACK_URLS[network] });
  return new SuiGrpcClient({ network, transport });
}
