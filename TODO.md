# Open points

## Next deployment
- [ ] Publish the contracts on testnet again (about 1.14 SUI) and update the IDs in `shim/shim.toml`,
      `auth-server/auth-server.json` and its example. The published package is from before the version check, so this
      shim doesn't work with it. Its listings and assets don't carry over, and ASes must register again.
- [ ] Before moving to mainnet: define the multisig for the UpgradeCap and VersionCap (who holds the keys; 2 of 3 is the
      plan), and move both there right after publishing (see `shim/README.md`).

## Easier setup
- [x] Approved: Listen only on localhost by default. The shim's port is open on all interfaces without authentication, so anyone
      who can reach it can spend the wallet's funds.
- [x] Approved: `sui-shim init`: create the wallet and the config, and show the address to fund.
- [ ] Ship the contract IDs per network with the shim, so that users don't copy them.
- [ ] Require `authServerUrl` and the AS wallet only from ASes, not from buyers.
- [x] Approved: Keep the state that registration writes (object IDs) in its own file instead of rewriting `shim.toml`.
- [ ] Publish a Docker image and an npm package with compiled code instead of running the sources with tsx.
- [ ] Replace `better-sqlite3` with Node's built-in SQLite: it needs a build per Node version and fails on Node 26.
- [ ] `bin/sui-shim.js` starts a child process that keeps running when its parent is killed.

## Auth-server
- [ ] Run one central auth-server as the marketplace operator, so that ASes only need the shim.
- [ ] Only accept a signature that was made for this marketplace. The AS signs the challenge together with the host name
      it connected to, but the auth-server takes that name from the request. If an AS registers at a malicious
      marketplace, that one can pass on our challenge and register the AS here with its own Sui address.
- [ ] Remove the compiled binary `auth-server/main` (16 MB) from the repository.
- [ ] Retry a registration that fails because the node hasn't processed the previous transaction yet
      ("object … is unavailable for consumption").

## Sui endpoints
- [x] Approved: Make the GraphQL URL configurable (hard-coded in `shim/packages/core/src/sui-client.ts`, only `grpcUrl` can be
      set), with an optional API key and a fallback endpoint.
- [ ] Decide on the defaults. Proposal: public endpoints for buyers, an own provider or node for ASes. Check the
      providers' free quotas against the measured requests first (buying a pair takes 11, redeeming 9 for buyer and
      AS together, an idle daemon about 1 in 30 s plus one open stream).
- [x] Approved: Search with one GraphQL query for all listings instead of walking through every AS and interface (12 requests
      for 76 listings, 2 with one query).

## To discuss with the scion maintainers
- [ ] A message to release a reservation that arrives too late. The AS keeps it allocated today, although the buyer
      got the assets back.
- [ ] An idempotent `request_id` in the redemption request, so that the shim can ask again without getting a second
      reservation.
- [ ] The API spec fields that the protos don't have. Branch `api-spec-fields` implements them; it conflicts with
      `master` in the marketplace and redemption handlers.
- [ ] The spec's wording of `max_price`.

## Later
- [ ] Statistics (on hold): needs a purchase event in the contracts.
- [ ] Authenticator rotation.
- [ ] A search for only an egress interface doesn't find assets for an interface pair (parked).
- [ ] Set the gas budget from an estimate instead of the fixed `gasBudget`.
- [ ] Enforce the limits of an asset (minimum bandwidth, durations) when redeeming. Neither the shim nor the contracts
      do, because the AS decides. Look at this again once it is known how the AS handles changed limits.
