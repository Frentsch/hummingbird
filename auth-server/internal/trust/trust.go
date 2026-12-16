// Package trust checks that a message was signed by the AS that claims to have sent it.
package trust

import (
	"context"

	"github.com/scionproto/scion/pkg/addr"
	cryptopb "github.com/scionproto/scion/pkg/proto/crypto"
)

// Verifier checks signatures of ASes.
type Verifier interface {
	// Verify returns the signed payload if ia signed msg and associatedData with the key of a
	// trusted AS certificate.
	Verify(ctx context.Context, ia addr.IA, msg *cryptopb.SignedMessage, associatedData ...[]byte) ([]byte, error)
}
