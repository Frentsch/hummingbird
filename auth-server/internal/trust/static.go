package trust

import (
	"context"
	"crypto/x509"
	"fmt"
	"path/filepath"
	"time"

	"github.com/scionproto/scion/pkg/addr"
	cppb "github.com/scionproto/scion/pkg/proto/control_plane"
	cryptopb "github.com/scionproto/scion/pkg/proto/crypto"
	"github.com/scionproto/scion/pkg/scrypto/cppki"
	"github.com/scionproto/scion/pkg/scrypto/signed"
	"google.golang.org/protobuf/proto"
)

// StaticVerifier trusts the AS certificates found in a directory, without checking who issued
// them or whether they were replaced.
type StaticVerifier struct {
	certs map[staticKey]*x509.Certificate
}

type staticKey struct {
	ia   addr.IA
	skid string
}

// LoadStatic reads the AS certificates from all *.pem files in dir. Other certificates in the
// files, such as the CA certificate of a chain, are ignored.
func LoadStatic(dir string) (*StaticVerifier, error) {
	files, err := filepath.Glob(filepath.Join(dir, "*.pem"))
	if err != nil {
		return nil, fmt.Errorf("list %s: %w", dir, err)
	}
	v := &StaticVerifier{certs: make(map[staticKey]*x509.Certificate)}
	for _, file := range files {
		certs, err := cppki.ReadPEMCerts(file)
		if err != nil {
			return nil, fmt.Errorf("read certificates in %s: %w", file, err)
		}
		for _, cert := range certs {
			if t, err := cppki.ValidateCert(cert); err != nil {
				return nil, fmt.Errorf("certificate in %s: %w", file, err)
			} else if t != cppki.AS {
				continue
			}
			ia, err := cppki.ExtractIA(cert.Subject)
			if err != nil {
				return nil, fmt.Errorf("certificate in %s: %w", file, err)
			}
			v.certs[staticKey{ia, string(cert.SubjectKeyId)}] = cert
		}
	}
	if len(v.certs) == 0 {
		return nil, fmt.Errorf("no AS certificates in %s", dir)
	}
	return v, nil
}

// Verify implements Verifier.
func (v *StaticVerifier) Verify(
	_ context.Context, ia addr.IA, msg *cryptopb.SignedMessage, associatedData ...[]byte,
) ([]byte, error) {
	keyID, err := unverifiedKeyID(msg)
	if err != nil {
		return nil, err
	}
	if signer := addr.IA(keyID.IsdAs); signer != ia {
		return nil, fmt.Errorf("signed by %s instead of %s", signer, ia)
	}
	cert := v.certs[staticKey{ia, string(keyID.SubjectKeyId)}]
	if cert == nil {
		return nil, fmt.Errorf("no trusted certificate of %s with subject key ID %x", ia, keyID.SubjectKeyId)
	}
	if now := time.Now(); now.Before(cert.NotBefore) || now.After(cert.NotAfter) {
		return nil, fmt.Errorf("certificate of %s is only valid from %s to %s", ia, cert.NotBefore, cert.NotAfter)
	}
	verified, err := signed.Verify(msg, cert.PublicKey, associatedData...)
	if err != nil {
		return nil, err
	}
	return verified.Body, nil
}

func unverifiedKeyID(msg *cryptopb.SignedMessage) (*cppb.VerificationKeyID, error) {
	hdr, err := signed.ExtractUnverifiedHeader(msg)
	if err != nil {
		return nil, err
	}
	var keyID cppb.VerificationKeyID
	if err := proto.Unmarshal(hdr.VerificationKeyID, &keyID); err != nil {
		return nil, fmt.Errorf("parse verification key ID: %w", err)
	}
	return &keyID, nil
}
