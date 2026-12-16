package trust

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"log"
	"net"
	"sync"
	"time"

	"github.com/scionproto/scion/pkg/addr"
	libgrpc "github.com/scionproto/scion/pkg/grpc"
	cppb "github.com/scionproto/scion/pkg/proto/control_plane"
	cryptopb "github.com/scionproto/scion/pkg/proto/crypto"
	"github.com/scionproto/scion/pkg/scrypto/cppki"
	"github.com/scionproto/scion/private/trust"
	trustgrpc "github.com/scionproto/scion/private/trust/grpc"
)

// fetchTimeout limits all requests to the control service for one signature.
const fetchTimeout = 10 * time.Second

// TRCVerifier accepts signatures of ASes whose certificate chain is valid under the TRC of their
// ISD. It fetches TRCs and chains from a control service, which in turn gets the chains of other
// ASes over the SCION network.
//
// The control service is only believed about the first TRC of an ISD, which is then kept on disk.
// Each later TRC must be signed as the one before requires, and chains must be valid under the
// current TRC, so a wrong answer can't make a signature valid.
type TRCVerifier struct {
	controlService string
	trcs           *trcStore
	// mu makes sure that only one TRC of an ISD is ever taken as the first one.
	mu sync.Mutex
}

// NewTRCVerifier uses the control service at the given host:port, the address that the topology
// file of its AS lists under control_service. TRCs are kept in trcDir.
func NewTRCVerifier(ctx context.Context, controlService, trcDir string) (*TRCVerifier, error) {
	if _, _, err := net.SplitHostPort(controlService); err != nil {
		return nil, fmt.Errorf("control service address: %w", err)
	}
	trcs, err := loadTRCs(ctx, trcDir)
	if err != nil {
		return nil, err
	}
	return &TRCVerifier{controlService: controlService, trcs: trcs}, nil
}

// Verify implements Verifier.
func (v *TRCVerifier) Verify(
	ctx context.Context, ia addr.IA, msg *cryptopb.SignedMessage, associatedData ...[]byte,
) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, fetchTimeout)
	defer cancel()

	server, err := net.ResolveTCPAddr("tcp", v.controlService)
	if err != nil {
		return nil, fmt.Errorf("%w: control service address: %w", ErrUnavailable, err)
	}
	fetcher := &fetcher{Fetcher: trustgrpc.Fetcher{Dialer: libgrpc.SimpleDialer{}}}
	engine := trust.FetchingProvider{DB: v.trcs, Recurser: trust.LocalOnlyRecurser{}, Fetcher: fetcher}
	if err := v.updateTRC(ctx, engine, fetcher, ia.ISD(), server); err != nil {
		return nil, err
	}

	now := time.Now()
	verified, err := trust.Verifier{
		BoundIA:       ia,
		BoundServer:   server,
		BoundValidity: cppki.Validity{NotBefore: now, NotAfter: now},
		Engine:        engine,
	}.Verify(ctx, msg, associatedData...)
	if fetcher.err != nil {
		return nil, fmt.Errorf("%w: control service %s: %w", ErrUnavailable, server, fetcher.err)
	}
	if err != nil {
		return nil, err
	}
	return verified.Body, nil
}

// updateTRC gets the latest TRC of the ISD. The verifier alone would only look for the one that
// the signer names, which can be outdated.
func (v *TRCVerifier) updateTRC(
	ctx context.Context, engine trust.FetchingProvider, fetcher *fetcher, isd addr.ISD, server net.Addr,
) error {
	v.mu.Lock()
	defer v.mu.Unlock()

	latest, err := fetcher.latestTRC(ctx, isd, server)
	if err != nil {
		return fmt.Errorf("%w: latest TRC of ISD %d from control service %s: %w", ErrUnavailable, isd, server, err)
	}
	if v.trcs.knows(isd) {
		if err := engine.NotifyTRC(ctx, latest.TRC.ID, trust.Server(server)); err != nil {
			return fmt.Errorf("%w: update the TRC of ISD %d: %w", ErrUnavailable, isd, err)
		}
		return nil
	}
	// Right after an update, chains that are only valid under the TRC before are still accepted.
	if latest.TRC.InGracePeriod(time.Now()) {
		id := latest.TRC.ID
		id.Serial--
		previous, err := fetcher.TRC(ctx, id, server)
		if err != nil {
			return fmt.Errorf("%w: TRC %s from control service %s: %w", ErrUnavailable, id, server, err)
		}
		if err := latest.Verify(&previous.TRC); err != nil {
			return fmt.Errorf("%w: TRC %s is no valid update: %w", ErrUnavailable, latest.TRC.ID, err)
		}
		if _, err := v.trcs.InsertTRC(ctx, previous); err != nil {
			return fmt.Errorf("%w: %w", ErrUnavailable, err)
		}
	}
	if _, err := v.trcs.InsertTRC(ctx, latest); err != nil {
		return fmt.Errorf("%w: %w", ErrUnavailable, err)
	}
	log.Printf("trusting TRC %s from control service %s as the first one of ISD %d", latest.TRC.ID, server, isd)
	return nil
}

// fetcher remembers whether a request failed, to tell that from a signature that isn't valid.
type fetcher struct {
	trustgrpc.Fetcher
	err error
}

func (f *fetcher) Chains(ctx context.Context, q trust.ChainQuery, server net.Addr) ([][]*x509.Certificate, error) {
	chains, err := f.Fetcher.Chains(ctx, q, server)
	f.err = errors.Join(f.err, err)
	return chains, err
}

func (f *fetcher) TRC(ctx context.Context, id cppki.TRCID, server net.Addr) (cppki.SignedTRC, error) {
	trc, err := f.Fetcher.TRC(ctx, id, server)
	f.err = errors.Join(f.err, err)
	return trc, err
}

func (f *fetcher) latestTRC(ctx context.Context, isd addr.ISD, server net.Addr) (cppki.SignedTRC, error) {
	conn, err := f.Dialer.Dial(ctx, server)
	if err != nil {
		return cppki.SignedTRC{}, err
	}
	defer conn.Close()
	// No base and serial number means the latest TRC.
	rep, err := cppb.NewTrustMaterialServiceClient(conn).TRC(ctx, &cppb.TRCRequest{Isd: uint32(isd)})
	if err != nil {
		return cppki.SignedTRC{}, err
	}
	if len(rep.Trc) == 0 {
		return cppki.SignedTRC{}, errors.New("it doesn't know this ISD")
	}
	trc, err := cppki.DecodeSignedTRC(rep.Trc)
	if err != nil {
		return cppki.SignedTRC{}, err
	}
	if trc.TRC.ID.ISD != isd {
		return cppki.SignedTRC{}, fmt.Errorf("it returned a TRC of ISD %d", trc.TRC.ID.ISD)
	}
	return trc, nil
}
