module hummingbird::hummingbird_asset {
    use sui::event;
    use std::{u32,u64};
    use hummingbird::registry::{AsAuthCap, cap_isd_as_id};
    use sui::clock::{Clock};


    const EInvalidTimeInterval: u64 = 0;
    const EInvalidBandwidth: u64 = 1;
    const EInvalidTimeGranularity: u64 = 2;
    const EAssetMismatch: u64 = 3;
    const EUnauthorized: u64 = 7;
    const EWrongInterfaceFuse: u64 = 4;
    const ENonOverlappingAssets: u64 = 6;
    const EAssetError: u64 = 8;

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
        issuer: address,
    }

    /// Wraps an ingress+egress pair sent to the AS for data-plane key delivery.
    public struct RedeemRequest has key {
        id: UID,
        ingress_egress_asset: HummingbirdAsset,
        public_key: vector<u8>,
        buyer: address,
    }

    /// Reservation recipt used to persist and query obtained reservations
    public struct Reservation has key, store {
        id: UID,
        isd_as_id: u64,
        ingress_id: u32,
        egress_id: u32,
        start_time: u64,
        end_time: u64,
        bandwidth: u32,
        dataplane_encoding: u32,
        encrypted_reservation: vector<u8>,
    }

    public struct RedeemRequestReceived has copy, drop {
        redeem_request_id: ID,
        issuer: address,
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

    public fun get_isd_as_id(a: &HummingbirdAsset): u64 { a.isd_as_id }
    public fun get_ingress_id(a: &HummingbirdAsset): Option<u32> { a.if_ingress_id }
    public fun get_egress_id(a: &HummingbirdAsset): Option<u32> { a.if_egress_id }
    public fun get_bandwidth(a: &HummingbirdAsset): u32 { a.bandwidth }
    public fun get_start_time(a: &HummingbirdAsset): u64 { a.start_time }
    public fun get_exp_time(a: &HummingbirdAsset): u64 { a.exp_time }
    public fun get_time_granularity(a: &HummingbirdAsset): u64 { a.time_granularity }
    public fun get_time_min_duration(a: &HummingbirdAsset): u64 { a.time_min_duration }
    public fun get_time_max_duration(a: &HummingbirdAsset): u64 { a.time_max_duration }
    public fun get_bandwidth_min(a: &HummingbirdAsset): u32 { a.bandwidth_min }
    public fun get_bandwidth_max(a: &HummingbirdAsset): u32 { a.bandwidth_max}
    public fun get_issuer(a: &HummingbirdAsset): address { a.issuer }
    public fun get_router_only(a: &HummingbirdAsset): bool { a.router_only }

    // --- Issue / destroy ---

    public fun issue(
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
        issuer: address,
        clock: &Clock,
        ctx: &mut TxContext,
    ): HummingbirdAsset {
        assert!(cap_isd_as_id(cap) == isd_as_id && cap.cap_exp() >= clock.timestamp_ms() / 1000, EUnauthorized);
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
            issuer,
        }
    }

    public fun destroy(a: HummingbirdAsset) {
        let HummingbirdAsset {
            id, isd_as_id: _, if_ingress_id: _, if_egress_id: _,
            bandwidth: _, start_time: _, exp_time: _, router_only: _,
            time_granularity: _, 
            time_min_duration: _, 
            time_max_duration:_, bandwidth_min: _, bandwidth_max: _, issuer: _,
        } = a;
        object::delete(id);
    }

    public fun destroy_reservation(r: Reservation) {
        let Reservation {
            id, isd_as_id: _, ingress_id: _, egress_id: _,start_time:_, end_time:_, bandwidth:_, dataplane_encoding: _, encrypted_reservation: _
        } = r;
        object::delete(id)
    }

    // --- Split ---

    /// Returned split contains [start_time, split_time); original maintains rest [split_time, exp_time).
    public fun split_time(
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
            issuer: a.issuer,
        };
        a.start_time = split_time;
        right
    }

    /// Returned asset covers [0, split_bw]; original asset keeps remainder (split_bw, B].
    public fun split_bandwidth(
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
            issuer: a.issuer,
        };
        a.bandwidth = a.bandwidth - split_bw;
        upper
    }

    /// Fuse two assets in time (contiguous windows, same interface, identical bandwidth).
    public fun fuse_time(first: &mut HummingbirdAsset, second: HummingbirdAsset) {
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
            bandwidth_min: smin, bandwidth_max: smax, issuer: _,
        } = second;
        object::delete(sid);
        first.start_time = u64::min(first.start_time, sst);
        first.exp_time   = u64::max(first.exp_time, set);
        combine_redemption_bounds(first, sgran, smindur, smaxdur, smin, smax, sro);
    }

    /// Fuse two assets in bandwidth (identical time windows, same interface).
    public fun fuse_bandwidth(first: &mut HummingbirdAsset, second: HummingbirdAsset) {
        assert!(is_same_interface(first, &second), EWrongInterfaceFuse);
        assert!(are_overlapping(first, &second), ENonOverlappingAssets);
        let HummingbirdAsset {
            id: sid, isd_as_id: _, if_ingress_id: _, if_egress_id: _,
            bandwidth: sbw, start_time: sst, exp_time: set, router_only: sro,
            time_granularity: sgran, time_min_duration: smindur, time_max_duration: smaxdur,
            bandwidth_min: smin, bandwidth_max: smax, issuer: _,
        } = second;
        object::delete(sid);
        first.start_time = u64::max(first.start_time, sst);
        first.exp_time   = u64::min(first.exp_time, set);
        first.bandwidth  = first.bandwidth + sbw;
        combine_redemption_bounds(first, sgran, smindur, smaxdur, smin, smax, sro);
    }

    public fun fuse_assets(first: &mut HummingbirdAsset, second: HummingbirdAsset) {
        assert!(is_same_interface(first, &second), EWrongInterfaceFuse);
        assert!(are_consecutive(first, &second) || are_overlapping(first, &second), EAssetError);

        if(are_consecutive(first,  &second)){
            fuse_time(first, second)
        }else{
            fuse_bandwidth(first, second)
        }
    }

    // --- Redeem flow ---

    /// Buyer sends ingress + egress pair to the AS for data-plane key exchange.
    public fun redeem(
        mut ingress_asset: HummingbirdAsset,
        egress_asset: HummingbirdAsset,
        public_key: vector<u8>,
        ctx: &mut TxContext,
    ) {
        assert!(
            ingress_asset.isd_as_id == egress_asset.isd_as_id
                && ingress_asset.issuer == egress_asset.issuer
                && option::is_some(&ingress_asset.if_ingress_id)
                && option::is_some(&egress_asset.if_egress_id)
                && ingress_asset.start_time == egress_asset.start_time
                && ingress_asset.exp_time == egress_asset.exp_time
                && ingress_asset.bandwidth == egress_asset.bandwidth,
            EAssetMismatch
        );
        ingress_asset.if_egress_id = egress_asset.if_egress_id;
        let issuer_addr = ingress_asset.issuer;
        let req = RedeemRequest {
            id: object::new(ctx),
            ingress_egress_asset: ingress_asset,
            public_key,
            buyer: tx_context::sender(ctx),
        };
        event::emit(RedeemRequestReceived {
            redeem_request_id: object::id(&req),
            issuer: issuer_addr,
        });
        transfer::transfer(req, issuer_addr);
        destroy(egress_asset);
    }

    public fun redeem_pair(
        ingress_egress_asset: HummingbirdAsset,
        public_key: vector<u8>,
        ctx: &mut TxContext,
    ){
        assert!(
            option::is_some(&ingress_egress_asset.if_ingress_id)
            && option::is_some(&ingress_egress_asset.if_egress_id),
            EAssetMismatch);
        assert!(ingress_egress_asset.bandwidth_max >= ingress_egress_asset.bandwidth && ingress_egress_asset.bandwidth>=ingress_egress_asset.bandwidth_min, EInvalidBandwidth);
        let duration = ingress_egress_asset.exp_time - ingress_egress_asset.start_time;
        assert!(ingress_egress_asset.time_max_duration >= duration && duration >=ingress_egress_asset.time_min_duration, EInvalidTimeInterval);
            
        let issuer_addr = ingress_egress_asset.issuer;
        let req = RedeemRequest {
            id: object::new(ctx),
            ingress_egress_asset,
            public_key,
            buyer: tx_context::sender(ctx),
        };
        event::emit(RedeemRequestReceived {
            redeem_request_id: object::id(&req),
            issuer: issuer_addr,
        });
        transfer::transfer(req, issuer_addr);
        
    }

    /// AS delivers encrypted data-plane keys, destroys both assets, and transfers a Reservation to the buyer.
    public entry fun deliver_reservation(
        req: RedeemRequest,
        encrypted_reservation: vector<u8>,
        res_id: u64,
        bw_rounded: u64,
        bw_dataplane_encoding: u32,
        ctx: &mut TxContext,
    ) {
        let redeem_request_id = object::id(&req);
        let RedeemRequest { id: wid, ingress_egress_asset, public_key, buyer: _ } = req;
        let isd_as_id = ingress_egress_asset.isd_as_id;
        object::delete(wid);
        /*let reservation = Reservation {
            id: object::new(ctx),
            isd_as_id: isd_as_id,
            ingress_id: option::extract(&mut ingress_egress_asset.if_ingress_id),
            egress_id: option::extract(&mut ingress_egress_asset.if_egress_id),
            start_time: ingress_egress_asset.start_time,
            end_time: ingress_egress_asset.exp_time,
            bandwidth: ingress_egress_asset.bandwidth,
            encrypted_reservation: encrypted_reservation,
        };*/
        destroy(ingress_egress_asset);
        event::emit(ReservationDelivered { 
            isd_as_id, 
            redeem_request_id, 
            public_key, 
            encrypted_reservation,
            res_id,
            bw_rounded,
            bw_dataplane_encoding });
        //TODO decide if Reservation recepit necessary or not
        //transfer::transfer(reservation, buyer);
    }

    // --- Private helpers ---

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
            && a.issuer == b.issuer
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
            time_max_duration, bandwidth_min: 10, bandwidth_max: 1000, issuer: @0xA,
        }
    }

    #[test]
    fun fuse_time_combines_bounds() {
        let ctx = &mut tx_context::dummy();
        let mut a = new_for_testing(100, 0, 600, 4, 120, 3600, false, ctx);
        let b = new_for_testing(100, 600, 1200, 6, 60, 1800, true, ctx);
        fuse_assets(&mut a, b);
        assert!(a.start_time == 0 && a.exp_time == 1200 && a.bandwidth == 100);
        assert!(a.time_granularity == 12 && a.time_min_duration == 120 && a.time_max_duration == 1800);
        assert!(a.router_only);
        destroy(a);
    }

    #[test]
    fun fuse_bandwidth_combines_bounds() {
        let ctx = &mut tx_context::dummy();
        let mut a = new_for_testing(100, 0, 600, 10, 120, 3600, false, ctx);
        let b = new_for_testing(50, 0, 600, 15, 300, 7200, false, ctx);
        fuse_assets(&mut a, b);
        assert!(a.bandwidth == 150 && a.time_granularity == 30);
        assert!(a.time_min_duration == 300 && a.time_max_duration == 3600 && !a.router_only);
        destroy(a);
    }

    #[test, expected_failure(abort_code = EInvalidBandwidth)]
    fun fuse_time_rejects_different_bandwidth() {
        let ctx = &mut tx_context::dummy();
        let mut a = new_for_testing(100, 0, 600, 60, 120, 3600, false, ctx);
        let b = new_for_testing(50, 600, 1200, 60, 120, 3600, false, ctx);
        fuse_assets(&mut a, b);
        destroy(a);
    }
}
