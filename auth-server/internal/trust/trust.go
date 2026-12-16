// Package trust checks that a message was signed by the AS that claims to have sent it.
package trust

import (
	"context"
	"errors"

	"github.com/scionproto/scion/pkg/addr"
	cryptopb "github.com/scionproto/scion/pkg/proto/crypto"
)

// Mode selects where the certificates of the ASes come from.
type Mode string

const (
	// ModeTRC fetches TRCs and certificate chains from a SCION control service.
	ModeTRC Mode = "trc"
	// ModeStatic trusts the certificates in a local directory. Only meant for tests.
	ModeStatic Mode = "static"
)

// ErrUnavailable means that a signature could not be checked, so nothing is known about it.
var ErrUnavailable = errors.New("trust material unavailable")

// Verifier checks signatures of ASes.
type Verifier interface {
	// Verify returns the signed payload if ia signed msg and associatedData with the key of a
	// trusted AS certificate. The error wraps ErrUnavailable if that could not be checked.
	Verify(ctx context.Context, ia addr.IA, msg *cryptopb.SignedMessage, associatedData ...[]byte) ([]byte, error)
}
