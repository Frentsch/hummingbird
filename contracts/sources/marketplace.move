module hummingbird::marketplace {
    use sui::coin::{Self, Coin};
    use sui::object_bag::{Self};
    use sui::clock::{Clock};
    use hummingbird::hummingbird_asset::{Self, HummingbirdAsset};
    use hummingbird::registry::{Self, AsAuthCap, GlobalRegistry, Interface};

    const EUnauthorized: u64 = 0;
    const EInvalidInterval: u64 = 1;
    const EInvalidBandwidth: u64 = 2;
    const EAuthExpired: u64 = 3;
    const EInsufficientPayment: u64 = 5;
    const ENotSeller: u64 = 6;
    const EListingNotExpired: u64 = 7;

    // --- Core structs ---


    public struct Seller has copy, drop, store {
        token_id: ID,
        payment_address: address,
    }

    /// Listing wrapping a HummingbirdAsset inside the interfaces's ObjectBag.
    public struct AssetListing<phantom COIN> has key, store {
        id: UID,
        interface: ID,
        asset: HummingbirdAsset,
        price: u64,
        seller: Seller,
    }

    /// Owned capability identifying a seller and their payment address.
    public struct SellerAuthToken has key, store {
        id: UID,
        payment_address: address,
    }


    // --- Seller registration ---

    entry fun register_seller(payment_address: address, ctx: &mut TxContext) {
        transfer::transfer(SellerAuthToken { id: object::new(ctx), payment_address }, ctx.sender());
    }

    // --- Root listing creation ---

    /// Wraps an already-issued HummingbirdAsset into a listing stored in the
    /// interface's ObjectBag. Open to anyone; validates that the asset belongs
    /// to this interface (matching isd_as_id and interface_id).
    public fun create_listing<COIN>(
        global: &GlobalRegistry,
        interface: &mut Interface,
        asset: HummingbirdAsset,
        price: u64,
        seller_token: &SellerAuthToken,
        ctx: &mut TxContext,
    ): ID {
        registry::assert_version(global);
        let mut ingress_id = hummingbird_asset::get_ingress_id(&asset);
        let mut egress_id = hummingbird_asset::get_egress_id(&asset);
        assert!(
            hummingbird_asset::get_isd_as_id(&asset) == registry::interface_isd_as_id(interface)
                && (
                    (option::is_some(&ingress_id)&& option::extract(&mut ingress_id) == registry::interface_id(interface))
                    ||(option::is_some(&egress_id)&& option::extract(&mut egress_id)==registry::interface_id(interface))
                ),
            EUnauthorized
        );

        let id = object::new(ctx);
        let listing_id   = object::uid_to_inner(&id);
        let interface_address    = object::id(interface);
        object_bag::add(
            registry::interface_listings(interface),
            listing_id,
            AssetListing<COIN> { id, interface: interface_address, asset, price, seller: Seller { token_id: object::id(seller_token), payment_address: seller_token.payment_address} },
        );
        listing_id
    }


    // --- Buy ---

    public fun buy<COIN>(
        global: &GlobalRegistry,
        interface: &mut Interface,
        listing_id: ID,
        start_time: u64,
        exp_time: u64,
        bandwidth: u32,
        payment: &mut Coin<COIN>,
        ctx: &mut TxContext,
    ): HummingbirdAsset {
        registry::assert_version(global);
        let mut listing = object_bag::remove<ID, AssetListing<COIN>>(registry::interface_listings(interface), listing_id);

        listing = extract_by_time(interface, listing, start_time, exp_time, ctx);

        if (bandwidth != hummingbird_asset::get_bandwidth(&listing.asset)) {
            let kept = split_listing_bandwidth(&mut listing, bandwidth, ctx);
            interface.interface_listings().add(object::id(&listing), listing);
            listing = kept;
        };

        execute_payment(listing, payment, ctx)
    }

    // --- Delist ---

    public fun delist<COIN>(
        global: &GlobalRegistry,
        interface: &mut Interface,
        listing_id: ID,
        seller_token: &SellerAuthToken,
    ): HummingbirdAsset {
        registry::assert_version(global);
        let AssetListing<COIN> {
            id, interface: _, asset, price: _, seller,
        } = object_bag::remove<ID, AssetListing<COIN>>(registry::interface_listings(interface), listing_id);
        assert!(seller.token_id == object::id(seller_token), ENotSeller);
        object::delete(id);
        asset
    }

    // --- Admin cleanup ---

    entry fun remove_expired_listing<COIN>(
        global: &GlobalRegistry,
        interface: &mut Interface,
        listing_id: ID,
        cap: &AsAuthCap,
        clock: &Clock,
    ) {
        registry::assert_version(global);
        assert!(registry::cap_isd_as_id(cap) == registry::interface_isd_as_id(interface), EUnauthorized);
        assert!(cap.cap_exp() >= clock.timestamp_ms() / 1000, EAuthExpired);
        let AssetListing<COIN> {
            id, interface: _, asset, price: _, seller: _,
        } = object_bag::remove<ID, AssetListing<COIN>>(registry::interface_listings(interface), listing_id);
        assert!(clock.timestamp_ms() / 1000 >= hummingbird_asset::get_exp_time(&asset), EListingNotExpired);
        object::delete(id);
        hummingbird_asset::destroy(asset);
    }

    // --- Internal helpers ---

    fun split_listing_time<COIN>(
        listing: &mut AssetListing<COIN>,
        split_time: u64,
        ctx: &mut TxContext,
    ): AssetListing<COIN> {
        let old_start = hummingbird_asset::get_start_time(&listing.asset);
        let old_exp   = hummingbird_asset::get_exp_time(&listing.asset);
        assert!(
            split_time > old_start
                && split_time < old_exp
                && (split_time - old_start) % hummingbird_asset::get_time_granularity(&listing.asset) == 0,
            EInvalidInterval
        );
        let left_asset = hummingbird_asset::split_time_unchecked(&mut listing.asset, split_time, ctx);
        AssetListing<COIN> {
            id: object::new(ctx),
            interface: listing.interface,
            asset: left_asset,
            price: listing.price,
            seller: listing.seller,
        }
    }

    fun split_listing_bandwidth<COIN>(
        listing: &mut AssetListing<COIN>,
        split_bw: u32,
        ctx: &mut TxContext,
    ): AssetListing<COIN> {
        let old_bw = hummingbird_asset::get_bandwidth(&listing.asset);
        let min_bw = hummingbird_asset::get_bandwidth_min(&listing.asset);
        let max_bw = hummingbird_asset::get_bandwidth_max(&listing.asset);
        assert!(
            split_bw < old_bw
                && split_bw >= min_bw
                && max_bw >= split_bw
                && old_bw - split_bw >= min_bw,
            EInvalidBandwidth
        );
        let lower_asset = hummingbird_asset::split_bandwidth_unchecked(&mut listing.asset, split_bw, ctx);
        AssetListing<COIN> {
            id: object::new(ctx),
            interface: listing.interface,
            asset: lower_asset,
            price: listing.price,
            seller: listing.seller,
        }
    }

    /// Splits time boundaries off `listing` and adds the remainder slices to the bag.
    /// Returns `listing` trimmed to exactly [start_time, exp_time].
    fun extract_by_time<COIN>(
        interface: &mut Interface,
        mut listing: AssetListing<COIN>,
        start_time: u64,
        exp_time: u64,
        ctx: &mut TxContext,
    ): AssetListing<COIN> {
        let old_start = hummingbird_asset::get_start_time(&listing.asset);
        let old_exp   = hummingbird_asset::get_exp_time(&listing.asset);
        assert!(
            old_exp >= exp_time && old_start <= start_time && start_time < exp_time,
            EInvalidInterval
        );

        if (exp_time < old_exp) {
            let kept = split_listing_time(&mut listing, exp_time, ctx);
            interface.interface_listings().add(object::id(&listing), listing);
            listing = kept;
        };

        if (start_time > old_start) {
            let leftover = split_listing_time(&mut listing, start_time, ctx);
            interface.interface_listings().add(object::id(&leftover), leftover);
        };

        listing
    }

    /// Destroy the listing wrapper, pay the seller, return the asset and coin change.
    fun execute_payment<COIN>(
        listing: AssetListing<COIN>,
        payment: &mut Coin<COIN>,
        ctx: &mut TxContext,
    ): HummingbirdAsset {
        let AssetListing<COIN> {
            id, interface: _, asset, price, seller,
        } = listing;
        object::delete(id);
        let duration        = hummingbird_asset::get_exp_time(&asset) - hummingbird_asset::get_start_time(&asset);
        let bw              = hummingbird_asset::get_bandwidth(&asset);
        let effective_price = duration * (bw as u64) * price;
        assert!(coin::value(payment) >= effective_price, EInsufficientPayment);
        let payment_coin = coin::split(payment, effective_price, ctx);
        // Credit the seller's address balance instead of creating a coin object per sale.
        coin::send_funds(payment_coin, seller.payment_address);
        asset
    }

    // --- Tests ---

    #[test_only]
    const SELLER: address = @0xA;

    /// Lists 100 kbps on interface 1 from 0 to 600 at price 1 and calls `f` with the market.
    #[test_only]
    macro fun with_listing(
        $newer: bool,
        $f: |&GlobalRegistry, &mut Interface, &SellerAuthToken, ID, &mut TxContext|,
    ) {
        let ctx = &mut tx_context::dummy();
        let clock = sui::clock::create_for_testing(ctx);
        let current = registry::global_for_testing(false, ctx);
        let cap = registry::cap_for_testing(1, 1, ctx);
        let token = SellerAuthToken { id: object::new(ctx), payment_address: SELLER };
        let mut interface = registry::interface_for_testing(1, 1, ctx);
        let asset = hummingbird_asset::issue(
            &current, &cap, 1, option::some(1), option::none(), 100, 0, 600, false, 60, 60, 600, 10, 100, SELLER, &clock, ctx,
        );
        let listing = create_listing<sui::sui::SUI>(&current, &mut interface, asset, 1, &token, ctx);
        let global = registry::global_for_testing($newer, ctx);
        $f(&global, &mut interface, &token, listing, ctx);
        clock.destroy_for_testing();
        std::unit_test::destroy(current);
        std::unit_test::destroy(global);
        std::unit_test::destroy(cap);
        std::unit_test::destroy(token);
        std::unit_test::destroy(interface);
    }

    #[test]
    fun buy_takes_a_slice_and_lists_the_rest() {
        with_listing!(false, |global, interface, token, listing, ctx| {
            let mut payment = coin::mint_for_testing<sui::sui::SUI>(10_000, ctx);
            let asset = buy(global, interface, listing, 60, 180, 40, &mut payment, ctx);
            assert!(hummingbird_asset::get_start_time(&asset) == 60 && hummingbird_asset::get_exp_time(&asset) == 180);
            assert!(hummingbird_asset::get_bandwidth(&asset) == 40);
            assert!(payment.burn_for_testing() == 10_000 - 120 * 40);
            // Before, after, and the remaining bandwidth of the bought interval.
            assert!(registry::interface_listings(interface).length() == 3);
            hummingbird_asset::destroy(asset);
            let _ = token;
        });
    }

    #[test]
    fun delist_returns_the_asset() {
        with_listing!(false, |global, interface, token, listing, _ctx| {
            hummingbird_asset::destroy(delist<sui::sui::SUI>(global, interface, listing, token));
            assert!(registry::interface_listings(interface).is_empty());
        });
    }

    #[test, expected_failure(abort_code = hummingbird::registry::EWrongVersion)]
    fun old_version_cannot_create_listings() {
        with_listing!(false, |global, interface, token, listing, ctx| {
            let asset = delist<sui::sui::SUI>(global, interface, listing, token);
            let newer = registry::global_for_testing(true, ctx);
            create_listing<sui::sui::SUI>(&newer, interface, asset, 1, token, ctx);
            std::unit_test::destroy(newer);
        });
    }

    #[test, expected_failure(abort_code = hummingbird::registry::EWrongVersion)]
    fun old_version_cannot_buy() {
        with_listing!(true, |global, interface, _token, listing, ctx| {
            let mut payment = coin::mint_for_testing<sui::sui::SUI>(60_000, ctx);
            hummingbird_asset::destroy(buy(global, interface, listing, 0, 600, 100, &mut payment, ctx));
            payment.burn_for_testing();
        });
    }

    #[test, expected_failure(abort_code = hummingbird::registry::EWrongVersion)]
    fun old_version_cannot_delist() {
        with_listing!(true, |global, interface, token, listing, _ctx| {
            hummingbird_asset::destroy(delist<sui::sui::SUI>(global, interface, listing, token));
        });
    }

    #[test, expected_failure(abort_code = hummingbird::registry::EWrongVersion)]
    fun old_version_cannot_remove_expired_listings() {
        with_listing!(true, |global, interface, _token, listing, ctx| {
            let mut clock = sui::clock::create_for_testing(ctx);
            clock.set_for_testing(600_000);
            let cap = registry::cap_for_testing(1, 600, ctx);
            remove_expired_listing<sui::sui::SUI>(global, interface, listing, &cap, &clock);
            std::unit_test::destroy(cap);
            clock.destroy_for_testing();
        });
    }
}
