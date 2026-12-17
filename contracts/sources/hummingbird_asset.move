module hummingbird::hummingbird_asset {
    use sui::event;
    use std::{u32,u64};
    use hummingbird::registry::{Self, AsAuthCap, GlobalRegistry, cap_isd_as_id};
    use sui::clock::{Clock};
    use std::string::String;


    const EInvalidTimeInterval: u64 = 0;
    const EInvalidBandwidth: u64 = 1;
    const EInvalidTimeGranularity: u64 = 2;
    const EAssetMismatch: u64 = 3;
    const EUnauthorized: u64 = 7;
    const EWrongInterfaceFuse: u64 = 4;
    const ENonOverlappingAssets: u64 = 6;
    const EAssetError: u64 = 8;
    const EAcceptWindowClosed: u64 = 9;
    const EAlreadyAccepted: u64 = 10;
    const ENotAccepted: u64 = 11;
    const ENotReclaimable: u64 = 12;

    /// How long the AS has to accept a redeem request before the buyer can reclaim the assets.
    const ACCEPT_WINDOW_MS: u64 = 10_000;
    /// How long an accepted request stays locked, so that the AS can create and deliver the
    /// reservation without the buyer reclaiming the assets in the meantime.
    const ACCEPT_LOCK_MS: u64 = 10_000;

    /// Bandwidth is in multiples of 1 kbps.
    public struct HummingbirdAsset has key, store {
        id: UID,
        isd_as_id: u64,
        if_ingress_id: Option<u32>,
        if_egress_id: Option<u32>,
        bandwidth: u32,
        start_time: u64,
        exp_time: u64,
        router_only: bool,
        time_granularity: u64,
        time_min_duration: u64,
        time_max_duration: u64,
        bandwidth_min: u32,
        bandwidth_max: u32,
    }

    /// Shared escrow holding the assets being redeemed, unchanged, until one of these ends it:
    ///   - deliver: the AS, after accepting, hands over the reservation; the assets are destroyed
    ///   - reject:  the AS declines; the assets go back to the buyer
    ///   - reclaim: the AS was too slow to accept or deliver; the buyer takes the assets back
    /// Sui orders the transactions on a shared object, so exactly one of them takes effect.
    public struct RedeemRequest has key {
        id: UID,
        /// The ingress asset, or an interface-pair asset if egress_asset is none.
        asset: HummingbirdAsset,
        egress_asset: Option<HummingbirdAsset>,
        public_key: vector<u8>,
        buyer: address,
        accepted: bool,
        /// The buyer can reclaim the assets from this time on.
        reclaimable_at_ms: u64,
    }

    /// Delivered reservation, owned by the buyer, who can recover it from here at any time.
    /// Has no `store`, so it cannot be transferred: only the buyer can decrypt it.
    /// Deleting it refunds its storage fee to the sender.
    public struct Reservation has key {
        id: UID,
        redeem_request_id: ID,
        isd_as_id: u64,
        ingress_id: u32,
        egress_id: u32,
        start_time: u64,
        exp_time: u64,
        res_id: u64,
        bw_rounded: u64,
        bw_dataplane_encoding: u32,
        /// The buyer's key that encrypted_reservation is encrypted for.
        public_key: vector<u8>,
        encrypted_reservation: vector<u8>,
    }

    /// Carries everything the AS needs to create the reservation, so that it doesn't have
    /// to spend part of the accept window on reading the request object.
    public struct RedeemRequestReceived has copy, drop {
        redeem_request_id: ID,
        isd_as_id: u64,
        buyer: address,
        public_key: vector<u8>,
        ingress_id: u32,
        egress_id: u32,
        bandwidth: u32,
        start_time: u64,
        exp_time: u64,
        reclaimable_at_ms: u64,
        accept_window_ms: u64,
        accept_lock_ms: u64,
    }

    public struct RedeemRequestAccepted has copy, drop {
        redeem_request_id: ID,
        reclaimable_at_ms: u64,
    }

    /// The AS declined the request and the assets went back to the buyer.
    public struct RedeemRequestRejected has copy, drop {
        redeem_request_id: ID,
        error: String,
    }

    /// The buyer took the assets back.
    public struct RedeemRequestReclaimed has copy, drop {
        redeem_request_id: ID,
    }

    public struct ReservationDelivered has copy, drop {
        isd_as_id: u64,
        redeem_request_id: ID,
        public_key: vector<u8>,
        encrypted_reservation: vector<u8>,
        res_id: u64,
        bw_rounded: u64,
        bw_dataplane_encoding: u32,
    }

    // --- Getters ---

    public(package) fun get_isd_as_id(a: &HummingbirdAsset): u64 { a.isd_as_id }
    public(package) fun get_ingress_id(a: &HummingbirdAsset): Option<u32> { a.if_ingress_id }
    public(package) fun get_egress_id(a: &HummingbirdAsset): Option<u32> { a.if_egress_id }
    public(package) fun get_bandwidth(a: &HummingbirdAsset): u32 { a.bandwidth }
    public(package) fun get_start_time(a: &HummingbirdAsset): u64 { a.start_time }
    public(package) fun get_exp_time(a: &HummingbirdAsset): u64 { a.exp_time }
    public(package) fun get_time_granularity(a: &HummingbirdAsset): u64 { a.time_granularity }
    public(package) fun get_bandwidth_min(a: &HummingbirdAsset): u32 { a.bandwidth_min }
    public(package) fun get_bandwidth_max(a: &HummingbirdAsset): u32 { a.bandwidth_max}

    // --- Issue / destroy ---

    public fun issue(
        global: &GlobalRegistry,
        cap: &AsAuthCap,
        isd_as_id: u64,
        if_ingress_id: Option<u32>,
        if_egress_id: Option<u32>,
        bandwidth: u32,
        start_time: u64,
        exp_time: u64,
        router_only: bool,
        time_granularity: u64,
        time_min_duration: u64,
        time_max_duration: u64,
        bandwidth_min: u32,
        bandwidth_max: u32,
        clock: &Clock,
        ctx: &mut TxContext,
    ): HummingbirdAsset {
        registry::assert_version(global);
        assert_valid_cap(cap, isd_as_id, clock);
        let duration = exp_time - start_time;
        assert!(exp_time > start_time &&  time_max_duration >= time_min_duration && duration >= time_min_duration, EInvalidTimeInterval);
        assert!(bandwidth_max >= bandwidth_min && bandwidth >= bandwidth_min && bandwidth_min > 0, EInvalidBandwidth);
        assert!(
            time_granularity > 0,
            EInvalidTimeGranularity
        );
        assert!(option::is_some(&if_ingress_id) || option::is_some(&if_egress_id), EAssetError);
        HummingbirdAsset {
            id: object::new(ctx),
            isd_as_id,
            if_ingress_id,
            if_egress_id,
            bandwidth,
            start_time,
            exp_time,
            router_only,
            time_granularity,
            time_min_duration,
            time_max_duration,
            bandwidth_min,
            bandwidth_max,
        }
    }

    public fun destroy(a: HummingbirdAsset) {
        let HummingbirdAsset {
            id, isd_as_id: _, if_ingress_id: _, if_egress_id: _,
            bandwidth: _, start_time: _, exp_time: _, router_only: _,
            time_granularity: _, 
            time_min_duration: _, 
            time_max_duration:_, bandwidth_min: _, bandwidth_max: _,
        } = a;
        object::delete(id);
    }

    entry fun destroy_reservation(r: Reservation) {
        let Reservation { id, .. } = r;
        object::delete(id)
    }

    // --- Split ---

    /// Returned split contains [start_time, split_time); original maintains rest [split_time, exp_time).
    public fun split_time(
        global: &GlobalRegistry,
        a: &mut HummingbirdAsset,
        split_time: u64,
        ctx: &mut TxContext,
    ): HummingbirdAsset {
        registry::assert_version(global);
        split_time_unchecked(a, split_time, ctx)
    }

    public(package) fun split_time_unchecked(
        a: &mut HummingbirdAsset,
        split_time: u64,
        ctx: &mut TxContext,
    ): HummingbirdAsset {
        assert!(
            split_time > a.start_time
                && split_time < a.exp_time,
            EInvalidTimeInterval
        );
        let right = HummingbirdAsset {
            id: object::new(ctx),
            isd_as_id: a.isd_as_id,
            if_ingress_id: a.if_ingress_id,
            if_egress_id: a.if_egress_id,
            bandwidth: a.bandwidth,
            start_time: a.start_time,
            exp_time: split_time,
            router_only: a.router_only,
            time_granularity: a.time_granularity,
            time_min_duration: a.time_min_duration,
            time_max_duration: a.time_max_duration,
            bandwidth_min: a.bandwidth_min,
            bandwidth_max: a.bandwidth_max,
        };
        a.start_time = split_time;
        right
    }

    /// Returned asset covers [0, split_bw]; original asset keeps remainder (split_bw, B].
    public fun split_bandwidth(
        global: &GlobalRegistry,
        a: &mut HummingbirdAsset,
        split_bw: u32,
        ctx: &mut TxContext,
    ): HummingbirdAsset {
        registry::assert_version(global);
        split_bandwidth_unchecked(a, split_bw, ctx)
    }

    public(package) fun split_bandwidth_unchecked(
        a: &mut HummingbirdAsset,
        split_bw: u32,
        ctx: &mut TxContext,
    ): HummingbirdAsset {
        assert!(
            split_bw < a.bandwidth
                && split_bw > 0,
            EInvalidBandwidth
        );
        let upper = HummingbirdAsset {
            id: object::new(ctx),
            isd_as_id: a.isd_as_id,
            if_ingress_id: a.if_ingress_id,
            if_egress_id: a.if_egress_id,
            bandwidth: split_bw,
            start_time: a.start_time,
            exp_time: a.exp_time,
            router_only: a.router_only,
            time_granularity: a.time_granularity,
            time_min_duration: a.time_min_duration,
            time_max_duration: a.time_max_duration,
            bandwidth_min: a.bandwidth_min,
            bandwidth_max: a.bandwidth_max,
        };
        a.bandwidth = a.bandwidth - split_bw;
        upper
    }

    /// Fuse two assets in time (contiguous windows, same interface, identical bandwidth).
    fun fuse_time(first: &mut HummingbirdAsset, second: HummingbirdAsset) {
        assert!(is_same_interface(first, &second), EWrongInterfaceFuse);
        assert!(
            are_consecutive(first, &second),
            ENonOverlappingAssets
        );
        // Combining different bandwidths would silently drop the difference.
        assert!(first.bandwidth == second.bandwidth, EInvalidBandwidth);

        let HummingbirdAsset {
            id: sid, isd_as_id: _, if_ingress_id: _, if_egress_id: _,
            bandwidth: _, start_time: sst, exp_time: set, router_only: sro,
            time_granularity: sgran, time_min_duration: smindur, time_max_duration: smaxdur,
            bandwidth_min: smin, bandwidth_max: smax,
        } = second;
        object::delete(sid);
        first.start_time = u64::min(first.start_time, sst);
        first.exp_time   = u64::max(first.exp_time, set);
        combine_redemption_bounds(first, sgran, smindur, smaxdur, smin, smax, sro);
    }

    /// Fuse two assets in bandwidth (identical time windows, same interface).
    fun fuse_bandwidth(first: &mut HummingbirdAsset, second: HummingbirdAsset) {
        assert!(is_same_interface(first, &second), EWrongInterfaceFuse);
        assert!(are_overlapping(first, &second), ENonOverlappingAssets);
        let HummingbirdAsset {
            id: sid, isd_as_id: _, if_ingress_id: _, if_egress_id: _,
            bandwidth: sbw, start_time: sst, exp_time: set, router_only: sro,
            time_granularity: sgran, time_min_duration: smindur, time_max_duration: smaxdur,
            bandwidth_min: smin, bandwidth_max: smax,
        } = second;
        object::delete(sid);
        first.start_time = u64::max(first.start_time, sst);
        first.exp_time   = u64::min(first.exp_time, set);
        first.bandwidth  = first.bandwidth + sbw;
        combine_redemption_bounds(first, sgran, smindur, smaxdur, smin, smax, sro);
    }

    public fun fuse_assets(global: &GlobalRegistry, first: &mut HummingbirdAsset, second: HummingbirdAsset) {
        registry::assert_version(global);
        assert!(is_same_interface(first, &second), EWrongInterfaceFuse);
        assert!(are_consecutive(first, &second) || are_overlapping(first, &second), EAssetError);

        if(are_consecutive(first,  &second)){
            fuse_time(first, second)
        }else{
            fuse_bandwidth(first, second)
        }
    }

    // --- Redeem flow ---
    //
    // Redeeming doesn't check the bandwidth and duration limits stored in the asset. The AS decides
    // what it accepts, and its limits can have changed since it issued the asset.
    //
    // Opening a request checks the package version. Everything that ends one works in any version,
    // so that an upgrade never leaves assets stuck in escrow.
    //
    // An AS answers with a valid AsAuthCap for the AS of the assets, from whichever wallet holds it.
    // If it has several, it must make sure itself that only one of them answers a request: the
    // arguments of a transaction are public even if it aborts, so a second answer could give the
    // buyer two keys for one asset.

    /// Buyer puts an ingress + egress pair in escrow and asks the AS for a reservation.
    ///
    /// An interface-pair asset can't be one of them: it was sold only for its own pair, and the AS
    /// wouldn't see that its other interface was ignored.
    public fun redeem(
        global: &GlobalRegistry,
        ingress_asset: HummingbirdAsset,
        egress_asset: HummingbirdAsset,
        public_key: vector<u8>,
        clock: &Clock,
        ctx: &mut TxContext,
    ) {
        registry::assert_version(global);
        assert!(
            ingress_asset.isd_as_id == egress_asset.isd_as_id
                && option::is_some(&ingress_asset.if_ingress_id)
                && option::is_none(&ingress_asset.if_egress_id)
                && option::is_some(&egress_asset.if_egress_id)
                && option::is_none(&egress_asset.if_ingress_id)
                && ingress_asset.start_time == egress_asset.start_time
                && ingress_asset.exp_time == egress_asset.exp_time
                && ingress_asset.bandwidth == egress_asset.bandwidth,
            EAssetMismatch
        );
        let egress_id = *option::borrow(&egress_asset.if_egress_id);
        open_request(ingress_asset, option::some(egress_asset), egress_id, public_key, clock, ctx);
    }

    public fun redeem_pair(
        global: &GlobalRegistry,
        ingress_egress_asset: HummingbirdAsset,
        public_key: vector<u8>,
        clock: &Clock,
        ctx: &mut TxContext,
    ){
        registry::assert_version(global);
        assert!(
            option::is_some(&ingress_egress_asset.if_ingress_id)
            && option::is_some(&ingress_egress_asset.if_egress_id),
            EAssetMismatch);
        let egress_id = *option::borrow(&ingress_egress_asset.if_egress_id);
        open_request(ingress_egress_asset, option::none(), egress_id, public_key, clock, ctx);
    }

    /// AS commits to answering the request: the buyer cannot reclaim the assets for the next
    /// ACCEPT_LOCK_MS. Works once per request, so the AS cannot hold the assets back by
    /// accepting again. The AS should create the reservation only after this succeeded.
    entry fun accept_redemption(req: &mut RedeemRequest, cap: &AsAuthCap, clock: &Clock) {
        assert_valid_cap(cap, req.asset.isd_as_id, clock);
        assert!(!req.accepted, EAlreadyAccepted);
        let now = clock.timestamp_ms();
        assert!(now < req.reclaimable_at_ms, EAcceptWindowClosed);
        req.accepted = true;
        req.reclaimable_at_ms = now + ACCEPT_LOCK_MS;
        event::emit(RedeemRequestAccepted {
            redeem_request_id: object::id(req),
            reclaimable_at_ms: req.reclaimable_at_ms,
        });
    }

    /// AS delivers the encrypted data-plane key to the buyer, as a Reservation and as an event for
    /// a buyer that is waiting. This destroys the assets. An accepted request
    /// can still be delivered after its lock ended, as long as the buyer hasn't reclaimed it.
    ///
    /// The arguments of a transaction are public even if it aborts. A delivery that loses
    /// against reclaim would leave the buyer with both the key and the assets, so the AS must
    /// not submit one close to the end of the lock.
    entry fun deliver_reservation(
        req: RedeemRequest,
        cap: &AsAuthCap,
        encrypted_reservation: vector<u8>,
        res_id: u64,
        bw_rounded: u64,
        bw_dataplane_encoding: u32,
        clock: &Clock,
        ctx: &mut TxContext,
    ) {
        assert_valid_cap(cap, req.asset.isd_as_id, clock);
        assert!(req.accepted, ENotAccepted);
        let redeem_request_id = object::id(&req);
        let RedeemRequest { id, asset, egress_asset, public_key, buyer, .. } = req;
        object::delete(id);
        let isd_as_id = asset.isd_as_id;
        let egress_id = if (egress_asset.is_some()) egress_asset.borrow().if_egress_id else asset.if_egress_id;
        transfer::transfer(Reservation {
            id: object::new(ctx),
            redeem_request_id,
            isd_as_id,
            ingress_id: *asset.if_ingress_id.borrow(),
            egress_id: *egress_id.borrow(),
            start_time: asset.start_time,
            exp_time: asset.exp_time,
            res_id,
            bw_rounded,
            bw_dataplane_encoding,
            public_key,
            encrypted_reservation,
        }, buyer);
        destroy(asset);
        egress_asset.do!(|a| destroy(a));
        event::emit(ReservationDelivered { 
            isd_as_id, 
            redeem_request_id, 
            public_key, 
            encrypted_reservation,
            res_id,
            bw_rounded,
            bw_dataplane_encoding });
    }

    /// AS declines the request; the buyer gets the assets back right away.
    entry fun reject_redemption(req: RedeemRequest, cap: &AsAuthCap, error: String, clock: &Clock) {
        assert_valid_cap(cap, req.asset.isd_as_id, clock);
        event::emit(RedeemRequestRejected { redeem_request_id: object::id(&req), error });
        return_assets(req);
    }

    /// Buyer takes the assets back after the AS failed to accept or deliver in time.
    entry fun reclaim_assets(req: RedeemRequest, clock: &Clock, ctx: &TxContext) {
        assert!(ctx.sender() == req.buyer, EUnauthorized);
        assert!(clock.timestamp_ms() >= req.reclaimable_at_ms, ENotReclaimable);
        event::emit(RedeemRequestReclaimed { redeem_request_id: object::id(&req) });
        return_assets(req);
    }

    // --- Private helpers ---

    fun assert_valid_cap(cap: &AsAuthCap, isd_as_id: u64, clock: &Clock) {
        assert!(cap_isd_as_id(cap) == isd_as_id && cap.cap_exp() >= clock.timestamp_ms() / 1000, EUnauthorized);
    }

    fun open_request(
        asset: HummingbirdAsset,
        egress_asset: Option<HummingbirdAsset>,
        egress_id: u32,
        public_key: vector<u8>,
        clock: &Clock,
        ctx: &mut TxContext,
    ) {
        let req = RedeemRequest {
            id: object::new(ctx),
            asset,
            egress_asset,
            public_key,
            buyer: ctx.sender(),
            accepted: false,
            reclaimable_at_ms: clock.timestamp_ms() + ACCEPT_WINDOW_MS,
        };
        event::emit(RedeemRequestReceived {
            redeem_request_id: object::id(&req),
            isd_as_id: req.asset.isd_as_id,
            buyer: req.buyer,
            public_key,
            ingress_id: *option::borrow(&req.asset.if_ingress_id),
            egress_id,
            bandwidth: req.asset.bandwidth,
            start_time: req.asset.start_time,
            exp_time: req.asset.exp_time,
            reclaimable_at_ms: req.reclaimable_at_ms,
            accept_window_ms: ACCEPT_WINDOW_MS,
            accept_lock_ms: ACCEPT_LOCK_MS,
        });
        transfer::share_object(req);
    }

    fun return_assets(req: RedeemRequest) {
        let RedeemRequest { id, asset, egress_asset, buyer, .. } = req;
        object::delete(id);
        transfer::transfer(asset, buyer);
        egress_asset.do!(|a| transfer::transfer(a, buyer));
    }

    /// Combine the redemption bounds of a fused asset as the API spec defines: the stricter
    /// of each bound, the least common multiple of the time granularities, and router_only
    /// if either asset has it.
    fun combine_redemption_bounds(
        first: &mut HummingbirdAsset,
        time_granularity: u64,
        time_min_duration: u64,
        time_max_duration: u64,
        bandwidth_min: u32,
        bandwidth_max: u32,
        router_only: bool,
    ) {
        first.time_granularity  = lcm(first.time_granularity, time_granularity);
        first.time_min_duration = u64::max(first.time_min_duration, time_min_duration);
        first.time_max_duration = u64::min(first.time_max_duration, time_max_duration);
        first.bandwidth_min = u32::max(first.bandwidth_min, bandwidth_min);
        first.bandwidth_max = u32::min(first.bandwidth_max, bandwidth_max);
        first.router_only = first.router_only || router_only;
    }

    /// Least common multiple; issue() guarantees granularities are positive.
    fun lcm(a: u64, b: u64): u64 {
        let (mut x, mut y) = (a, b);
        while (y != 0) {
            let r = x % y;
            x = y;
            y = r;
        };
        a / x * b
    }

    fun is_same_interface(a: &HummingbirdAsset, b: &HummingbirdAsset): bool {
        a.isd_as_id == b.isd_as_id
            && a.if_ingress_id == b.if_ingress_id
            && a.if_egress_id == b.if_egress_id
    }

    fun are_overlapping(a: &HummingbirdAsset, b: &HummingbirdAsset): bool {
        a.start_time == b.start_time && a.exp_time == b.exp_time
    }

    fun are_consecutive(a: &HummingbirdAsset, b: &HummingbirdAsset): bool {
        a.exp_time == b.start_time || a.start_time == b.exp_time
    }

    // --- Tests ---

    #[test_only]
    fun new_for_testing(
        bandwidth: u32, start_time: u64, exp_time: u64, time_granularity: u64,
        time_min_duration: u64, time_max_duration: u64, router_only: bool, ctx: &mut TxContext,
    ): HummingbirdAsset {
        HummingbirdAsset {
            id: object::new(ctx), isd_as_id: 1, if_ingress_id: option::some(1), if_egress_id: option::none(),
            bandwidth, start_time, exp_time, router_only, time_granularity, time_min_duration,
            time_max_duration, bandwidth_min: 10, bandwidth_max: 1000,
        }
    }

    #[test]
    fun fuse_time_combines_bounds() {
        let ctx = &mut tx_context::dummy();
        let global = registry::global_for_testing(false, ctx);
        let mut a = new_for_testing(100, 0, 600, 4, 120, 3600, false, ctx);
        let b = new_for_testing(100, 600, 1200, 6, 60, 1800, true, ctx);
        fuse_assets(&global, &mut a, b);
        assert!(a.start_time == 0 && a.exp_time == 1200 && a.bandwidth == 100);
        assert!(a.time_granularity == 12 && a.time_min_duration == 120 && a.time_max_duration == 1800);
        assert!(a.router_only);
        destroy(a);
        std::unit_test::destroy(global);
    }

    #[test]
    fun fuse_bandwidth_combines_bounds() {
        let ctx = &mut tx_context::dummy();
        let global = registry::global_for_testing(false, ctx);
        let mut a = new_for_testing(100, 0, 600, 10, 120, 3600, false, ctx);
        let b = new_for_testing(50, 0, 600, 15, 300, 7200, false, ctx);
        fuse_assets(&global, &mut a, b);
        assert!(a.bandwidth == 150 && a.time_granularity == 30);
        assert!(a.time_min_duration == 300 && a.time_max_duration == 3600 && !a.router_only);
        destroy(a);
        std::unit_test::destroy(global);
    }

    #[test, expected_failure(abort_code = EInvalidBandwidth)]
    fun fuse_time_rejects_different_bandwidth() {
        let ctx = &mut tx_context::dummy();
        let global = registry::global_for_testing(false, ctx);
        let mut a = new_for_testing(100, 0, 600, 60, 120, 3600, false, ctx);
        let b = new_for_testing(50, 600, 1200, 60, 120, 3600, false, ctx);
        fuse_assets(&global, &mut a, b);
        destroy(a);
        std::unit_test::destroy(global);
    }

    #[test_only] const AS: address = @0xA;
    #[test_only] const BUYER: address = @0xB;

    /// Runs redeem as BUYER at time 0; the request is available in the next transaction.
    #[test_only]
    fun redeem_for_testing(clock: &Clock): sui::test_scenario::Scenario {
        let mut sc = sui::test_scenario::begin(BUYER);
        let ingress = new_for_testing(100, 0, 600, 60, 120, 3600, false, sc.ctx());
        let mut egress = new_for_testing(100, 0, 600, 60, 120, 3600, false, sc.ctx());
        egress.if_ingress_id = option::none();
        egress.if_egress_id = option::some(2);
        let global = registry::global_for_testing(false, sc.ctx());
        redeem(&global, ingress, egress, b"key", clock, sc.ctx());
        std::unit_test::destroy(global);
        sc
    }

    /// The buyer got back both assets as they were before redeeming.
    #[test_only]
    fun assert_assets_returned(sc: &mut sui::test_scenario::Scenario) {
        sc.next_tx(BUYER);
        let a = sc.take_from_sender<HummingbirdAsset>();
        let b = sc.take_from_sender<HummingbirdAsset>();
        let (ingress, egress) = if (a.if_ingress_id.is_some()) (a, b) else (b, a);
        assert!(ingress.if_ingress_id == option::some(1) && ingress.if_egress_id.is_none());
        assert!(egress.if_ingress_id.is_none() && egress.if_egress_id == option::some(2));
        destroy(ingress);
        destroy(egress);
        assert!(!sui::test_scenario::has_most_recent_shared<RedeemRequest>());
    }

    #[test]
    fun accept_then_deliver_destroys_assets() {
        let mut clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        sc.next_tx(AS);
        let cap = registry::cap_for_testing(1, 60, sc.ctx());
        clock.set_for_testing(ACCEPT_WINDOW_MS - 1);
        let mut req = sc.take_shared<RedeemRequest>();
        accept_redemption(&mut req, &cap, &clock);
        assert!(req.reclaimable_at_ms == ACCEPT_WINDOW_MS - 1 + ACCEPT_LOCK_MS);
        deliver_reservation(req, &cap, b"sealed", 1, 100, 5, &clock, sc.ctx());
        let effects = sc.next_tx(BUYER);
        assert!(effects.num_user_events() == 2);
        assert!(!sc.has_most_recent_for_sender<HummingbirdAsset>());
        let r = sc.take_from_sender<Reservation>();
        assert!(r.isd_as_id == 1 && r.ingress_id == 1 && r.egress_id == 2);
        assert!(r.start_time == 0 && r.exp_time == 600);
        assert!(r.res_id == 1 && r.bw_rounded == 100 && r.bw_dataplane_encoding == 5);
        assert!(r.public_key == b"key" && r.encrypted_reservation == b"sealed");
        destroy_reservation(r);
        clock.destroy_for_testing();
        std::unit_test::destroy(cap);
        sc.end();
    }

    #[test]
    fun redeem_ignores_the_limits_of_the_asset() {
        let clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = sui::test_scenario::begin(BUYER);
        let global = registry::global_for_testing(false, sc.ctx());
        // Below the minimum bandwidth of 10 and the minimum duration of 120.
        let mut pair = new_for_testing(5, 0, 60, 60, 120, 3600, false, sc.ctx());
        pair.if_egress_id = option::some(7);
        redeem_pair(&global, pair, b"key", &clock, sc.ctx());
        let ingress = new_for_testing(5, 0, 60, 60, 120, 3600, false, sc.ctx());
        let mut egress = new_for_testing(5, 0, 60, 60, 120, 3600, false, sc.ctx());
        egress.if_ingress_id = option::none();
        egress.if_egress_id = option::some(7);
        redeem(&global, ingress, egress, b"key", &clock, sc.ctx());
        sc.next_tx(AS);
        let cap = registry::cap_for_testing(1, 1, sc.ctx());
        2u64.do!(|_| reject_redemption(sc.take_shared<RedeemRequest>(), &cap, b"too small".to_string(), &clock));
        clock.destroy_for_testing();
        std::unit_test::destroy(cap);
        std::unit_test::destroy(global);
        sc.end();
    }

    /// Redeems an asset for interface 1 to egress_of_first and one for ingress_of_second to 2.
    #[test_only]
    fun redeem_as_halves(egress_of_first: Option<u32>, ingress_of_second: Option<u32>) {
        let ctx = &mut tx_context::dummy();
        let clock = sui::clock::create_for_testing(ctx);
        let global = registry::global_for_testing(false, ctx);
        let mut first = new_for_testing(100, 0, 600, 60, 120, 3600, false, ctx);
        first.if_egress_id = egress_of_first;
        let mut second = new_for_testing(100, 0, 600, 60, 120, 3600, false, ctx);
        second.if_ingress_id = ingress_of_second;
        second.if_egress_id = option::some(2);
        redeem(&global, first, second, b"key", &clock, ctx);
        clock.destroy_for_testing();
        std::unit_test::destroy(global);
    }

    #[test]
    fun redeem_takes_one_sided_assets() { redeem_as_halves(option::none(), option::none()) }

    #[test, expected_failure(abort_code = EAssetMismatch)]
    fun redeem_refuses_a_pair_as_ingress_asset() { redeem_as_halves(option::some(6), option::none()) }

    #[test, expected_failure(abort_code = EAssetMismatch)]
    fun redeem_refuses_a_pair_as_egress_asset() { redeem_as_halves(option::none(), option::some(0)) }

    #[test]
    fun deliver_pair_asset() {
        let clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = sui::test_scenario::begin(BUYER);
        let global = registry::global_for_testing(false, sc.ctx());
        let mut asset = new_for_testing(100, 0, 600, 60, 120, 3600, false, sc.ctx());
        asset.if_egress_id = option::some(7);
        redeem_pair(&global, asset, b"key", &clock, sc.ctx());
        sc.next_tx(AS);
        let cap = registry::cap_for_testing(1, 1, sc.ctx());
        let mut req = sc.take_shared<RedeemRequest>();
        accept_redemption(&mut req, &cap, &clock);
        deliver_reservation(req, &cap, b"sealed", 1, 100, 5, &clock, sc.ctx());
        sc.next_tx(BUYER);
        let r = sc.take_from_sender<Reservation>();
        assert!(r.ingress_id == 1 && r.egress_id == 7);
        destroy_reservation(r);
        clock.destroy_for_testing();
        std::unit_test::destroy(cap);
        std::unit_test::destroy(global);
        sc.end();
    }

    #[test]
    fun reclaim_returns_assets_after_window() {
        let mut clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        sc.next_tx(BUYER);
        clock.set_for_testing(ACCEPT_WINDOW_MS);
        reclaim_assets(sc.take_shared<RedeemRequest>(), &clock, sc.ctx());
        assert_assets_returned(&mut sc);
        clock.destroy_for_testing();
        sc.end();
    }

    #[test]
    fun reject_returns_assets() {
        let clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        sc.next_tx(AS);
        let cap = registry::cap_for_testing(1, 1, sc.ctx());
        reject_redemption(sc.take_shared<RedeemRequest>(), &cap, b"no capacity".to_string(), &clock);
        assert_assets_returned(&mut sc);
        clock.destroy_for_testing();
        std::unit_test::destroy(cap);
        sc.end();
    }

    #[test]
    fun reclaim_after_lock_ended() {
        let mut clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        sc.next_tx(AS);
        let cap = registry::cap_for_testing(1, 1, sc.ctx());
        let mut req = sc.take_shared<RedeemRequest>();
        accept_redemption(&mut req, &cap, &clock);
        sui::test_scenario::return_shared(req);
        sc.next_tx(BUYER);
        clock.set_for_testing(ACCEPT_LOCK_MS);
        reclaim_assets(sc.take_shared<RedeemRequest>(), &clock, sc.ctx());
        assert_assets_returned(&mut sc);
        clock.destroy_for_testing();
        std::unit_test::destroy(cap);
        sc.end();
    }

    #[test, expected_failure(abort_code = ENotReclaimable)]
    fun reclaim_fails_before_window_ends() {
        let mut clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        sc.next_tx(BUYER);
        clock.set_for_testing(ACCEPT_WINDOW_MS - 1);
        reclaim_assets(sc.take_shared<RedeemRequest>(), &clock, sc.ctx());
        abort
    }

    #[test, expected_failure(abort_code = ENotReclaimable)]
    fun reclaim_fails_while_accepted() {
        let mut clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        sc.next_tx(AS);
        let cap = registry::cap_for_testing(1, 60, sc.ctx());
        clock.set_for_testing(ACCEPT_WINDOW_MS - 1);
        let mut req = sc.take_shared<RedeemRequest>();
        accept_redemption(&mut req, &cap, &clock);
        sui::test_scenario::return_shared(req);
        sc.next_tx(BUYER);
        clock.set_for_testing(ACCEPT_WINDOW_MS);
        reclaim_assets(sc.take_shared<RedeemRequest>(), &clock, sc.ctx());
        abort
    }

    #[test, expected_failure(abort_code = EUnauthorized)]
    fun reclaim_fails_for_others() {
        let mut clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        sc.next_tx(@0xC);
        clock.set_for_testing(ACCEPT_WINDOW_MS);
        reclaim_assets(sc.take_shared<RedeemRequest>(), &clock, sc.ctx());
        abort
    }

    #[test, expected_failure(abort_code = EAcceptWindowClosed)]
    fun accept_fails_after_window() {
        let mut clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        sc.next_tx(AS);
        let cap = registry::cap_for_testing(1, 60, sc.ctx());
        clock.set_for_testing(ACCEPT_WINDOW_MS);
        accept_redemption(&mut sc.take_shared<RedeemRequest>(), &cap, &clock);
        abort
    }

    #[test, expected_failure(abort_code = EAlreadyAccepted)]
    fun accept_fails_twice() {
        let clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        sc.next_tx(AS);
        let cap = registry::cap_for_testing(1, 1, sc.ctx());
        let mut req = sc.take_shared<RedeemRequest>();
        accept_redemption(&mut req, &cap, &clock);
        accept_redemption(&mut req, &cap, &clock);
        abort
    }

    #[test, expected_failure(abort_code = EUnauthorized)]
    fun accept_fails_with_the_cap_of_another_as() {
        let clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        sc.next_tx(AS);
        let cap = registry::cap_for_testing(2, 1, sc.ctx());
        accept_redemption(&mut sc.take_shared<RedeemRequest>(), &cap, &clock);
        abort
    }

    #[test, expected_failure(abort_code = ENotAccepted)]
    fun deliver_fails_without_accept() {
        let clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        sc.next_tx(AS);
        let cap = registry::cap_for_testing(1, 1, sc.ctx());
        deliver_reservation(sc.take_shared<RedeemRequest>(), &cap, b"sealed", 1, 100, 5, &clock, sc.ctx());
        abort
    }

    #[test, expected_failure(abort_code = EUnauthorized)]
    fun deliver_fails_with_the_cap_of_another_as() {
        let clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        sc.next_tx(AS);
        let cap = registry::cap_for_testing(2, 1, sc.ctx());
        deliver_reservation(sc.take_shared<RedeemRequest>(), &cap, b"sealed", 1, 100, 5, &clock, sc.ctx());
        abort
    }

    #[test, expected_failure(abort_code = EUnauthorized)]
    fun reject_fails_with_the_cap_of_another_as() {
        let clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        sc.next_tx(AS);
        let cap = registry::cap_for_testing(2, 1, sc.ctx());
        reject_redemption(sc.take_shared<RedeemRequest>(), &cap, b"no".to_string(), &clock);
        abort
    }

    /// An AS can have several caps, in any wallet, also one that never issued the asset.
    #[test]
    fun each_cap_of_the_as_can_answer() {
        let mut clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        // Seconds, the last one in which the cap is valid.
        clock.set_for_testing(1_999);
        sc.next_tx(@0xC);
        let first = registry::cap_for_testing(1, 1, sc.ctx());
        let mut req = sc.take_shared<RedeemRequest>();
        accept_redemption(&mut req, &first, &clock);
        sui::test_scenario::return_shared(req);
        sc.next_tx(@0xD);
        let second = registry::cap_for_testing(1, 1, sc.ctx());
        deliver_reservation(sc.take_shared<RedeemRequest>(), &second, b"sealed", 1, 100, 5, &clock, sc.ctx());
        sc.next_tx(BUYER);
        destroy_reservation(sc.take_from_sender<Reservation>());
        clock.destroy_for_testing();
        std::unit_test::destroy(first);
        std::unit_test::destroy(second);
        sc.end();
    }

    #[test, expected_failure(abort_code = EUnauthorized)]
    fun accept_fails_with_an_expired_cap() {
        let mut clock = sui::clock::create_for_testing(&mut tx_context::dummy());
        let mut sc = redeem_for_testing(&clock);
        clock.set_for_testing(2_000);
        sc.next_tx(AS);
        let cap = registry::cap_for_testing(1, 1, sc.ctx());
        accept_redemption(&mut sc.take_shared<RedeemRequest>(), &cap, &clock);
        abort
    }

    #[test, expected_failure(abort_code = hummingbird::registry::EWrongVersion)]
    fun old_version_cannot_split_time() {
        let ctx = &mut tx_context::dummy();
        let global = registry::global_for_testing(true, ctx);
        let mut a = new_for_testing(100, 0, 600, 60, 120, 3600, false, ctx);
        destroy(split_time(&global, &mut a, 300, ctx));
        abort
    }

    #[test, expected_failure(abort_code = hummingbird::registry::EWrongVersion)]
    fun old_version_cannot_split_bandwidth() {
        let ctx = &mut tx_context::dummy();
        let global = registry::global_for_testing(true, ctx);
        let mut a = new_for_testing(100, 0, 600, 60, 120, 3600, false, ctx);
        destroy(split_bandwidth(&global, &mut a, 50, ctx));
        abort
    }

    #[test, expected_failure(abort_code = hummingbird::registry::EWrongVersion)]
    fun old_version_cannot_fuse_assets() {
        let ctx = &mut tx_context::dummy();
        let global = registry::global_for_testing(true, ctx);
        let mut a = new_for_testing(100, 0, 600, 60, 120, 3600, false, ctx);
        let b = new_for_testing(100, 0, 600, 60, 120, 3600, false, ctx);
        fuse_assets(&global, &mut a, b);
        abort
    }

    #[test, expected_failure(abort_code = hummingbird::registry::EWrongVersion)]
    fun old_version_cannot_redeem() {
        let ctx = &mut tx_context::dummy();
        let global = registry::global_for_testing(true, ctx);
        let a = new_for_testing(100, 0, 600, 60, 120, 3600, false, ctx);
        let b = new_for_testing(100, 0, 600, 60, 120, 3600, false, ctx);
        let clock = sui::clock::create_for_testing(ctx);
        redeem(&global, a, b, b"key", &clock, ctx);
        abort
    }

    #[test, expected_failure(abort_code = hummingbird::registry::EWrongVersion)]
    fun old_version_cannot_redeem_pairs() {
        let ctx = &mut tx_context::dummy();
        let global = registry::global_for_testing(true, ctx);
        let a = new_for_testing(100, 0, 600, 60, 120, 3600, false, ctx);
        let clock = sui::clock::create_for_testing(ctx);
        redeem_pair(&global, a, b"key", &clock, ctx);
        abort
    }

    #[test, expected_failure(abort_code = hummingbird::registry::EWrongVersion)]
    fun old_version_cannot_issue() {
        let ctx = &mut tx_context::dummy();
        let global = registry::global_for_testing(true, ctx);
        let clock = sui::clock::create_for_testing(ctx);
        let cap = registry::cap_for_testing(1, 1, ctx);
        destroy(issue(&global, &cap, 1, option::some(1), option::none(), 100, 0, 600, false, 60, 60, 600, 1, 100, &clock, ctx));
        abort
    }
}
