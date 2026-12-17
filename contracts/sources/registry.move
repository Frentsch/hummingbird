module hummingbird::registry {
    use sui::bag::{Self, Bag};
    use sui::event;
    use sui::party;
    use sui::derived_object;
    use sui::object_bag::{Self, ObjectBag};
    use sui::clock::{Clock};

    const EAsAlreadyRegistered: u64 = 0;
    const EInterfaceAlreadyExists: u64 = 1;
    const EUnauthorized: u64 = 2;
    const EWrongVersion: u64 = 3;
    const ENotNewer: u64 = 4;

    /// Version of this package. Raise it with every upgrade, publish, then call migrate.
    ///
    /// Every published version of a package stays callable forever. Each function that changes
    /// the market therefore compares this constant with the version in the GlobalRegistry, so
    /// that versions from before the last migration are refused. Functions that end a redemption
    /// don't check it: an upgrade must never leave assets stuck in escrow.
    const VERSION: u64 = 1;

    /// Capability held by the off-chain auth server that authorises it to
    /// register ASes on behalf of SCION operators.
    public struct MarketAdminCap has key, store {
        id: UID,
    }

    /// Capability to switch off the older versions of this package after an upgrade. Keep it with
    /// the UpgradeCap, not with the MarketAdminCap, which the auth server uses all the time.
    public struct VersionCap has key, store {
        id: UID,
    }

    /// Root shared object. Single instance, ID known at deploy time.
    public struct GlobalRegistry has key {
        id: UID,
        /// The only package version that may change the market.
        version: u64,
        as_registries: Bag,  // isd_as_id (u64) -> AsRegistry object ID
    }

    /// Per-AS shared object. ID recorded in GlobalRegistry.
    public struct AsRegistry has key {
        id: UID,
        isd_as_id: u64,
        interfaces: Bag,  // interface_id (u16) -> Interface object ID
    }

    // Interface holding its listings. Uniquely identified by isd_as_id & interface_id
    public struct Interface has key {
        id: UID,
        isd_as_id: u64,
        interface_id: u32,
        listings: ObjectBag,
    }

    /// Capability that authorises the holder to register interfaces and create
    /// root listings under a specific AS.
    public struct AsAuthCap has key, store {
        id: UID,
        isd_as_id: u64,
        exp: u64,
    }

    public struct InterfaceRegistered has copy, drop {
        isd_as_id: u64,
        interface_object_id: ID,
        interface_id: u32,
    }

    // --- Bootstrap ---

    fun init(ctx: &mut TxContext) {
        transfer::share_object(GlobalRegistry {
            id: object::new(ctx),
            version: VERSION,
            as_registries: bag::new(ctx),
        });
        transfer::transfer(MarketAdminCap { id: object::new(ctx) }, ctx.sender());
        transfer::transfer(VersionCap { id: object::new(ctx) }, ctx.sender());
    }

    // --- Versioning ---

    public(package) fun assert_version(global: &GlobalRegistry) {
        assert!(global.version == VERSION, EWrongVersion);
    }

    /// Make this package version the only one that may change the market. Call it from the new
    /// version after an upgrade.
    entry fun migrate(global: &mut GlobalRegistry, _cap: &VersionCap) {
        assert!(global.version < VERSION, ENotNewer);
        global.version = VERSION;
    }

    // --- AS registration ---

    fun create_as_registry(
        global: &mut GlobalRegistry,
        isd_as_id: u64, 
        ctx: &mut TxContext
    ){
        assert!(!bag::contains(&global.as_registries, isd_as_id), EAsAlreadyRegistered);
        let registry = AsRegistry {
            id: derived_object::claim(&mut global.id, isd_as_id),
            isd_as_id,
            interfaces: bag::new(ctx),
        };
        let registry_id = object::id(&registry);
        bag::add(&mut global.as_registries, isd_as_id, registry_id);
        transfer::share_object(registry);
    }

    /// Register a new AS. Returns an AsAuthCap transferred to the caller.
    /// TODO merge this with register_as_for
    fun register_as(
        global: &mut GlobalRegistry,
        isd_as_id: u64,
        exp: u64,
        ctx: &mut TxContext,
    ): AsAuthCap {
        if(!bag::contains(&global.as_registries, isd_as_id)){
            create_as_registry(global, isd_as_id, ctx);
        };
        AsAuthCap { id: object::new(ctx), isd_as_id, exp }
    }

    /// Register an AS on behalf of `recipient`. Only callable by the holder
    /// of `MarketAdminCap`, which is the off-chain auth server.
    ///
    /// The cap is a party object: each transaction that uses an ordinary owned object gives it a new
    /// version, even if it only reads it, so an AS couldn't answer several redemptions at once.
    entry fun register_as_for(
        _cap: &MarketAdminCap,
        global: &mut GlobalRegistry,
        isd_as_id: u64,
        exp: u64,
        recipient: address,
        ctx: &mut TxContext,
    ) {
        assert_version(global);
        let cap = register_as(global, isd_as_id, exp, ctx);
        transfer::public_party_transfer(cap, party::single_owner(recipient));
    }

    // --- Create new interface ---

    entry fun create_interface(
        global: &GlobalRegistry,
        as_registry: &mut AsRegistry,
        cap: &AsAuthCap,
        interface_id: u32,
        clock: &Clock,
        ctx: &mut TxContext,
    ) {
        assert_version(global);
        assert!(cap.isd_as_id == as_registry.isd_as_id && cap.exp >= clock.timestamp_ms() / 1000, EUnauthorized);
        assert!(!bag::contains(&as_registry.interfaces, interface_id), EInterfaceAlreadyExists);
        let interface = Interface {
            id: derived_object::claim(&mut as_registry.id, interface_id),
            isd_as_id: as_registry.isd_as_id,
            interface_id,
            listings: object_bag::new(ctx)
        };
        let interface_object_id = object::id(&interface);
        bag::add(&mut as_registry.interfaces, interface_id, interface_object_id);
        event::emit(InterfaceRegistered {
            isd_as_id: as_registry.isd_as_id,
            interface_object_id,
            interface_id,
        });
        transfer::share_object(interface);
    }

    // --- Helpers for the other modules ---

    public(package) fun cap_isd_as_id(cap: &AsAuthCap): u64 { cap.isd_as_id }
    public(package) fun cap_exp(cap: &AsAuthCap): u64 { cap.exp }
    public(package) fun interface_isd_as_id(inter: &Interface): u64 { inter.isd_as_id }
    public(package) fun interface_id(inter: &Interface): u32 { inter.interface_id }
    /// Never make this public: whoever can call it can take any listing out of the market.
    public(package) fun interface_listings(inter: &mut Interface): &mut ObjectBag { &mut inter.listings }

    // --- Tests ---

    /// As this package sees it if `newer` is true: a market that migrated to a later version.
    #[test_only]
    public(package) fun global_for_testing(newer: bool, ctx: &mut TxContext): GlobalRegistry {
        GlobalRegistry {
            id: object::new(ctx),
            version: if (newer) VERSION + 1 else VERSION,
            as_registries: bag::new(ctx),
        }
    }

    #[test_only]
    public(package) fun interface_for_testing(isd_as_id: u64, interface_id: u32, ctx: &mut TxContext): Interface {
        Interface { id: object::new(ctx), isd_as_id, interface_id, listings: object_bag::new(ctx) }
    }

    #[test_only]
    public(package) fun cap_for_testing(isd_as_id: u64, exp: u64, ctx: &mut TxContext): AsAuthCap {
        AsAuthCap { id: object::new(ctx), isd_as_id, exp }
    }

    #[test, expected_failure(abort_code = EWrongVersion)]
    fun old_version_cannot_register_ases() {
        let ctx = &mut tx_context::dummy();
        let admin = MarketAdminCap { id: object::new(ctx) };
        register_as_for(&admin, &mut global_for_testing(true, ctx), 1, 1, @0xA, ctx);
        abort
    }

    #[test, expected_failure(abort_code = EWrongVersion)]
    fun old_version_cannot_create_interfaces() {
        let ctx = &mut tx_context::dummy();
        let mut as_registry = AsRegistry { id: object::new(ctx), isd_as_id: 1, interfaces: bag::new(ctx) };
        let clock = sui::clock::create_for_testing(ctx);
        create_interface(&global_for_testing(true, ctx), &mut as_registry, &cap_for_testing(1, 1, ctx), 1, &clock, ctx);
        abort
    }

    #[test]
    fun migrate_switches_to_this_version() {
        let mut sc = sui::test_scenario::begin(@0xA);
        init(sc.ctx());
        sc.next_tx(@0xA);
        let mut global = sc.take_shared<GlobalRegistry>();
        let cap = sc.take_from_sender<VersionCap>();
        global.version = VERSION - 1;
        migrate(&mut global, &cap);
        assert_version(&global);
        sui::test_scenario::return_shared(global);
        sc.return_to_sender(cap);
        sc.end();
    }

    #[test, expected_failure(abort_code = ENotNewer)]
    fun migrate_never_goes_back() {
        let mut sc = sui::test_scenario::begin(@0xA);
        init(sc.ctx());
        sc.next_tx(@0xA);
        let mut global = sc.take_shared<GlobalRegistry>();
        let cap = sc.take_from_sender<VersionCap>();
        global.version = VERSION + 1;
        migrate(&mut global, &cap);
        abort
    }
}
