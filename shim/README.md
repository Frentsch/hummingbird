# Development

## Requirements
- Node 22 or 24 (see `.nvmrc`). Node 26 is not supported: `better-sqlite3` 11 does not build on it.
- pnpm
- Sui CLI (tested with 1.86.0)
- Go, for the auth-server and the scion `marketplace_client`

Install the dependencies and generate the protobuf code:

```
cd shim
pnpm install
pnpm proto:gen
```

## Publishing new contracts
```
cd contracts
rm Published.toml
sui client publish
```
Publishing on testnet costs about 1.13 SUI. On a local network (`sui start`), `sui client publish` refuses
environments that `Move.toml` does not declare; use `sui client test-publish --build-env testnet` instead.

Then copy the PackageID and GlobalRegistry ObjectID into `shim/shim.toml` (`sui.packageId`, `sui.globalRegistryId`),
and copy the PackageID, GlobalRegistry ObjectID and MarketAdminCap ObjectId into `auth-server/auth-server.json`.
The publishing wallet owns the MarketAdminCap, so it is the wallet the auth-server signs with.
The auth-server can only sign with Ed25519 keys; if the publishing key is another type (Sui CLI 1.86 creates
ML-DSA-65 keys by default), transfer the MarketAdminCap to an Ed25519 address. It pays gas from the wallet's
SUI address balance, where faucet payouts and `sui client send-funds` land, when that covers `sui.gasBudget`,
and from a SUI coin object otherwise.

The publishing wallet also gets the UpgradeCap and the VersionCap. Whoever holds them controls the contracts, so move
both to a multisig address right away (see below). The MarketAdminCap stays with the auth-server.

## Keeping the UpgradeCap and VersionCap in a multisig
For example with three keys of which two must sign. Each signer needs an Ed25519, secp256k1 or secp256r1 key and
passes on only its public key (`publicBase64Key` in `sui keytool list`):

```
sui keytool multi-sig-address --pks <pk1> <pk2> <pk3> --weights 1 1 1 --threshold 2
sui client transfer --object-id <UpgradeCap> --to <multisig address>
sui client transfer --object-id <VersionCap> --to <multisig address>
```
Keep the list of public keys, their order, the weights and the threshold: every signature needs them, and the address
can't be recovered without them. The multisig address pays the gas for what it sends, so it needs some SUI.

To send a transaction from the multisig, add `--sender <multisig address> --serialize-unsigned-transaction` to the
`sui client` command. It prints the transaction bytes instead of sending them. Then:

```
sui keytool sign --address <signer> --data <tx bytes>          # each signer, gives a suiSignature
sui keytool multi-sig-combine-partial-sig --pks <pk1> <pk2> <pk3> --weights 1 1 1 --threshold 2 --sigs <sig1> <sig2>
sui client execute-signed-tx --tx-bytes <tx bytes> --signatures <multisigSerialized>
```

## Upgrading the contracts
An upgrade keeps all objects (listings, assets, registrations), unlike publishing again. Sui only accepts it if all
structs and the signatures of all `public` functions stay the same. Other functions can change, which is why only
functions that other packages may need are `public`.

The old version of the contracts stays callable forever. The `GlobalRegistry` therefore holds the version that may
change the market, and functions such as `buy`, `create_listing` and `redeem` compare it with the `VERSION` constant
of their package. The functions that end a redemption (accept, deliver, reject, reclaim) and `destroy_reservation` work
in every version, so that an upgrade never leaves assets in escrow.

1. Raise `VERSION` in `contracts/sources/registry.move` by one.
2. Keep `Published.toml` and run `sui client upgrade --upgrade-capability <UpgradeCap>` in `contracts`, as a multisig
   transaction if the UpgradeCap is in one. The CLI then doesn't see the result: set `published-at` to the new package
   ID and raise `version` in `Published.toml` yourself, and leave `original-id` as it is.
3. Switch the market to the new version, from the address that holds the VersionCap:
   `sui client call --package <new package ID> --module registry --function migrate --args <GlobalRegistry> <VersionCap>`.
   Until then only the old version works, afterwards only the new one. This can't be undone.
4. In `shim.toml` and `auth-server.json`, set `packageId` to the new ID and `originalPackageId` to the ID of the first
   version, and restart. A shim with the old ID can still search and finish open redemptions. Everything else fails
   with a message that the contracts have another version.

Types that a later version adds have the ID of that version in their name, not `originalPackageId`.

## Creating a wallet and a config
```
pnpm exec sui-shim init --package-id <id> --global-registry-id <id> [--network testnet] [--config shim.toml]
```
creates a wallet in `sui.keystore` and a config that uses it for both buying and the AS, and prints the address to send
SUI to. Both files go next to each other, and existing ones are never overwritten: if there is a config already, choose
another file with `--config`; an existing keystore is used as it is. `--keystore` selects another keystore, for example
the one of the Sui CLI. After an upgrade of the contracts, also pass `--original-package-id`.

## Configuration (`shim.toml`)
- `[sui]`: network (`testnet`, `mainnet`, `devnet`, `localnet`), optional `grpcUrl` (`host:port` for TLS,
  `http://host:port` for plaintext), optional GraphQL endpoints (see below), keystore path, package and GlobalRegistry IDs. After an upgrade of the contracts,
  `packageId` is the current version and `originalPackageId` the first one, whose ID stays in all type and event names.
  Without `originalPackageId`, the two are the same.
- `[as]`: the AS operator wallet (`walletAddress`).
- `[client]`: the buyer wallet (`walletAddress`), redemption timeout.
- `[market]`: auth-server URL, the address and port the shim listens on (`listenAddress`, `grpcPort`), reservation
  database, coin type.

The shim doesn't check who calls it, so anyone who can reach its port can spend the wallets' funds. By default it
therefore only listens on `127.0.0.1`. If the AS or the client runs on another machine, set `listenAddress` to an
address that only they can reach, or `0.0.0.0` for all interfaces behind a firewall.

### State file
Registering the AS writes `isdAsId`, `asRegistryId`, `asAuthCapId` and `sellerAuthTokenId` to a file next to the config:
`shim.state.json` for `shim.toml`. The shim never changes the config itself. Configs from before that have these values
under `[as]` still work, but the state file takes precedence. The state belongs to one deployment of the contracts: if
`globalRegistryId` changes, it is ignored, and the AS must register again.

### GraphQL endpoints
By default, the shim uses the public GraphQL endpoint of the network. To use others, list them in the order to try them:

```
[[sui.graphql]]
url = "https://sui.provider.example/graphql"
apiKey = "..."
apiKeyHeader = "x-api-key"   # the default

[[sui.graphql]]
url = "https://graphql.testnet.sui.io/graphql"
```
The next endpoint is used if one can't be reached, answers with an error such as 429 (too many requests), or takes longer
than 10 s. After a minute, the shim tries the first one again. The public endpoint is only a fallback if it is in the
list. An API key is only sent to its own endpoint. This doesn't apply to gRPC, which only uses `grpcUrl`.

Use different wallets for the auth-server and the AS: a wallet used by two processes can make one of them
build a transaction with an outdated gas coin.

# Run
## 1. Start the daemon
cd shim
pnpm exec sui-shim daemon [--config shim.toml]

## 2. Start the auth server
cd auth-server
go build cmd/auth-server/main.go
./main [--trust trc|static] [auth-server.json]

An AS proves with its SCION certificate that it may register. `--trust` selects how the auth-server checks that
certificate:

- `trc` (default): the certificate must be valid under the current TRC of the AS's ISD. The auth-server gets both from a
  SCION control service, which fetches the certificates of other ASes over the SCION network. Set
  `trust.controlService` to its AS-internal address, listed under `control_service` in the `topology.json` of the AS
  that the auth-server runs in. That service must know the TRCs of all ISDs whose ASes should be able to register.
- `static`: accepts the AS certificates in `trustedCertsDir`, without asking anyone whether they are still valid.
  Only for tests without a SCION network. `data/certs` contains one for 1-ff00:0:111.

The mode is logged at startup and never changes on its own: if the control service can't be reached, registering fails.

The control service is trusted for the first TRC of an ISD. The auth-server keeps it in `trust.trcDir` and only accepts
updates that are signed as that TRC requires. To not rely on the control service for the first one, put the TRC file
(`ISD1-B1-S1.trc`) there before starting. If an ISD starts over with a new base TRC, delete its files from this
directory.

## 2b. (testing only) Start MockAS instead of a real AS
Answers every RedeemAssetFromASRequest with a canned response, useful for
exercising the redemption flow without a real AS redemption service.
It connects to the shim on `market.grpcPort` of the config in `SHIM_CONFIG` (default `mock-as.toml`).

cd shim
pnpm --filter @sui-shim/mock-as start

`MOCK_AS_DELAY_MS=8000` makes it answer late and `MOCK_AS_ERROR="no capacity"` makes it answer with an error.

## 3. Register AS
./marketplace_client --register
With `--trust static`, the AS certificate must be in auth-server/data/certs.
Follow the steps for registration as outlined in Justins tool (marketplace_account_client). Set marketplace_account_api to http://localhost:9091
Note that the jwt tokens returned are not needed since the local shim holds all crpytographic materials needed to interact with the marketplace.

## 4. Use Justin's tool to interact with the blockchain.
marketplace_client/main.go
marketplace is located at http://localhost:9091
Publish assets as the AS or buy assets as a client

# Redemption
Redeeming puts the assets in escrow (a shared `RedeemRequest` object) until it ends in one of three ways:

1. The buyer's shim sends `redeem`. The AS now has 10 s to accept (`ACCEPT_WINDOW_MS` in `hummingbird_asset.move`).
2. The AS's shim asks the AS for a reservation and sends `accept_redemption` together with the delivery in one
   transaction. If the AS hasn't answered after 7 s, the shim sends `accept_redemption` on its own, which locks the
   escrow for another 10 s (`ACCEPT_LOCK_MS`). Accepting works once per request.
3. The escrow ends:
   - `deliver_reservation`: the buyer gets a `Reservation` object and the assets are destroyed.
   - `reject_redemption`: the AS answered with an error, or not at all until 3 s before the
     lock ended (about 14 s after `redeem`). The assets go back to the buyer.
   - `reclaim_assets`: the AS did not accept in time, or did not deliver before the lock ended. The buyer's shim
     takes the assets back.

The AS answers with its `AsAuthCap`, which must be valid for the AS of the assets. It doesn't matter which wallet holds it
or which one issued the assets. Two consequences for an AS:
- Run only one shim per AS. Each running shim with an `AsAuthCap` of the AS answers every request, and since the contents
  of a transaction are public even if it fails, the buyer could get two keys for one asset.
- Once the `AsAuthCap` has expired, the AS can't answer redemptions of assets it already sold, and the buyers' shims take
  the assets back. Register the AS again before that.

`RedeemAsset` therefore returns a reservation, or an error after the assets were returned. If the buyer's shim stops
in between, the assets stay in escrow. On the next start, the daemon looks for escrows of its buyer wallet, waits as
long as the AS still has time, and then stores the reservation or takes the assets back. Without a daemon, find the
request with `call redeem-requests` and take the assets back with `call reclaim-assets`.

The two halves of a reservation can cover different times and bandwidths, because a client buys each of them within that
asset's own limits. The shim then cuts both to what they have in common, in the same transaction as `redeem`, and the
buyer keeps the rest. A half that was cut can have another object ID afterwards, so search for the owned assets again if
the AS rejects the redemption.

A `RedeemRequest` is a standalone object that no other object refers to. It is deleted when the escrow ends, so the
open escrows are all live objects of that type, which is how the shim finds them.

The AS's shim sends no delivery in the last 3 s of the accept window or the lock. A delivery that loses against a reclaim aborts, but its
content is public, so the buyer would have both the key and the assets. An AS answer that comes too late is dropped;
the AS keeps that reservation allocated, because its protocol has no message to release one yet.

## Reservations on chain
The `Reservation` object belongs to the buyer's wallet and holds the key, encrypted for the buyer. The
`ReservationDelivered` event carries the same data for a shim that is waiting. On startup and then once an hour, the
daemon (or `sui-shim reservations sync`):
- stores on-chain reservations that its database doesn't have, for example after the database was lost or because the
  AS delivered while the shim was down
- deletes reservations that expired more than a minute ago from the chain, which refunds their storage fee to the
  buyer. They stay in the database, and one that isn't in the database is never deleted.

The encryption key is derived from the buyer's wallet key, so the wallet is the only secret to back up. Whoever has the
wallet key can also decrypt every reservation key that was ever delivered to that wallet.

# One-shot calls (sign + submit directly, no daemon needed)
AS registration itself goes through the auth-server (step 3). The other steps can be run directly; see `setup.sh`.

pnpm exec sui-shim call register-seller --set-active

pnpm exec sui-shim call create-interface `
  --interface-id 1 `
  --save

pnpm exec sui-shim call create-listing `
--ingress-id 1 `
--bandwidth 100 `
--start-time 1000 `
--exp-time 2000 `
--time-granularity 1 `
--min-bandwidth 1 `
--price 1

pnpm exec sui-shim call list-listings `
--isd-as-id 1-ff00:0:111 `
--interface-id 1

pnpm exec sui-shim call buy-and-take `
--listing-id <id> `
--start-time 1200 `
--exp-time 1800 `
--bandwidth 10 `
--max-price 100000

pnpm exec sui-shim call redeem `
--ingress-asset-id <id> `
--egress-asset-id <id>

Only needed without a daemon, which does all of this by itself:

pnpm exec sui-shim call redeem-requests
pnpm exec sui-shim call accept-redemption --redeem-request-id <id>
pnpm exec sui-shim call reject-redemption --redeem-request-id <id> --error <text>
pnpm exec sui-shim call reclaim-assets --redeem-request-id <id>

pnpm exec sui-shim reservations sync
pnpm exec sui-shim reservations list

# proto

pnpm proto:gen
