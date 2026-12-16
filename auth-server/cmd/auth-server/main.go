package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"time"

	"connectrpc.com/connect"
	"golang.org/x/net/http2"
	"golang.org/x/net/http2/h2c"

	"github.com/scionproto/scion/hummingbird/auth-server/gen/hummingbird/v1/hummingbirdconnect"
	"github.com/scionproto/scion/hummingbird/auth-server/internal/challenge"
	"github.com/scionproto/scion/hummingbird/auth-server/internal/config"
	"github.com/scionproto/scion/hummingbird/auth-server/internal/server"
	"github.com/scionproto/scion/hummingbird/auth-server/internal/sui"
	"github.com/scionproto/scion/hummingbird/auth-server/internal/trust"
)

func main() {
	mode := flag.String("trust", string(trust.ModeTRC), "where the certificates of registering ASes come from:\n"+
		"  trc     verify them with TRCs fetched from a SCION control service (trust.controlService)\n"+
		"  static  trust the files in trustedCertsDir; only for tests\n")
	flag.Usage = func() {
		fmt.Fprintf(flag.CommandLine.Output(), "Usage: %s [--trust trc|static] [auth-server.json]\n", os.Args[0])
		flag.PrintDefaults()
	}
	flag.Parse()
	configPath := "auth-server.json"
	switch flag.NArg() {
	case 0:
	case 1:
		configPath = flag.Arg(0)
	default:
		// Flags after the config path would otherwise be ignored.
		flag.Usage()
		os.Exit(2)
	}

	cfg, err := config.Load(configPath)
	if err != nil {
		log.Fatalf("load config: %v", err)
	}

	keypairs, err := sui.LoadKeypairs(cfg.Keystore.Path)
	if err != nil {
		log.Fatalf("load keystore: %v", err)
	}
	kp, err := sui.ResolveKeypair(keypairs, cfg.Keystore.Address)
	if err != nil {
		log.Fatalf("resolve signer: %v", err)
	}
	log.Printf("signer address: %s", kp.SuiAddress)

	verifier, err := newVerifier(trust.Mode(*mode), cfg)
	if err != nil {
		log.Fatalf("set up --trust %s: %v", *mode, err)
	}

	suiClient := sui.NewClient(cfg.Sui.RPCURL, kp, cfg.Sui.GasBudget)
	store := challenge.New(time.Duration(cfg.Challenge.TTLS) * time.Second)
	handler := server.New(cfg, store, suiClient, verifier)

	path, h := hummingbirdconnect.NewASRegistrationServiceHandler(
		handler,
		connect.WithInterceptors(),
	)
	mux := http.NewServeMux()
	mux.Handle(path, h)

	addr := fmt.Sprintf(":%d", cfg.GRPC.Port)
	log.Printf("auth-server listening on %s", addr)
	if err := http.ListenAndServe(addr, h2c.NewHandler(mux, &http2.Server{})); err != nil {
		log.Fatalf("server error: %v", err)
	}
}

func newVerifier(mode trust.Mode, cfg *config.Config) (trust.Verifier, error) {
	switch mode {
	case trust.ModeTRC:
		if cfg.Trust.ControlService == "" {
			return nil, errors.New("trust.controlService is missing in the config")
		}
		log.Printf("trust mode trc: control service %s, TRCs in %s", cfg.Trust.ControlService, cfg.Trust.TRCDir)
		return trust.NewTRCVerifier(context.Background(), cfg.Trust.ControlService, cfg.Trust.TRCDir)
	case trust.ModeStatic:
		log.Printf("trust mode static: trusting the certificates in %s without a TRC, ONLY FOR TESTS", cfg.TrustedCertsDir)
		return trust.LoadStatic(cfg.TrustedCertsDir)
	default:
		return nil, errors.New("unknown mode, use trc or static")
	}
}
