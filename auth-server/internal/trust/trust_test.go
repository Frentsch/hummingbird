package trust

import (
	"bytes"
	"context"
	"crypto"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	cstrustconnect "github.com/scionproto/scion/control/trust/connect"
	cstrustgrpc "github.com/scionproto/scion/control/trust/grpc"
	"github.com/scionproto/scion/pkg/addr"
	libconnect "github.com/scionproto/scion/pkg/connect"
	"github.com/scionproto/scion/pkg/proto/control_plane/v1/control_planeconnect"
	cryptopb "github.com/scionproto/scion/pkg/proto/crypto"
	"github.com/scionproto/scion/pkg/scrypto/cppki"
	"github.com/scionproto/scion/private/app/command"
	"github.com/scionproto/scion/private/trust"
	"github.com/scionproto/scion/scion-pki/testcrypto"
	"golang.org/x/net/http2"
	"golang.org/x/net/http2/h2c"
)

var (
	ia110 = addr.MustParseIA("1-ff00:0:110")
	ia111 = addr.MustParseIA("1-ff00:0:111")
	nonce = []byte("nonce")
)

// pki is the test PKI of an ISD with the issuer 110 and the AS 111.
type pki struct{ dir string }

func newPKI(t *testing.T) pki {
	t.Helper()
	p := pki{dir: filepath.Join(t.TempDir(), "gen")}
	topo := filepath.Join(t.TempDir(), "test.topo")
	err := os.WriteFile(topo, []byte(`ASes:
  "1-ff00:0:110": {core: true, voting: true, authoritative: true, issuing: true}
  "1-ff00:0:111": {cert_issuer: 1-ff00:0:110}
`), 0o600)
	if err != nil {
		t.Fatal(err)
	}
	p.run(t, "-t", topo, "-o", p.dir)
	return p
}

func (p pki) run(t *testing.T, args ...string) {
	t.Helper()
	cmd := testcrypto.Cmd(command.StringPather("test"))
	cmd.SetArgs(args)
	cmd.SetOut(io.Discard)
	if err := cmd.Execute(); err != nil {
		t.Fatal(err)
	}
}

func (p pki) trcDir() string { return filepath.Join(p.dir, "trcs") }

func (p pki) certDir(ia addr.IA) string {
	return filepath.Join(p.dir, "AS"+addr.FormatAS(ia.AS(), addr.WithFileSeparator()), "crypto", "as")
}

// db holds the trust material that a control service of the ISD has.
func (p pki) db(t *testing.T) *chainDB {
	t.Helper()
	// A copy, because the store also writes to its directory.
	dir := t.TempDir()
	files, _ := filepath.Glob(filepath.Join(p.trcDir(), "*.trc"))
	if len(files) == 0 {
		t.Fatalf("no TRCs in %s", p.trcDir())
	}
	for _, file := range files {
		copyFile(t, file, filepath.Join(dir, filepath.Base(file)))
	}
	trcs, err := loadTRCs(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	db := &chainDB{trcStore: trcs}
	for _, ia := range []addr.IA{ia110, ia111} {
		files, _ := filepath.Glob(filepath.Join(p.certDir(ia), "*.pem"))
		if len(files) == 0 {
			t.Fatalf("no certificates in %s", p.certDir(ia))
		}
		for _, file := range files {
			chain, err := cppki.ReadPEMCerts(file)
			if err != nil {
				t.Fatal(err)
			}
			db.chains = append(db.chains, chain)
		}
	}
	return db
}

// sign signs like the registration client of the marketplace.
func (p pki) sign(t *testing.T, ia addr.IA, associatedData ...string) *cryptopb.SignedMessage {
	t.Helper()
	signers, err := trust.SignerGen{
		IA: ia, DB: p.db(t), KeyRing: keyRing(p.certDir(ia)), ExtKeyUsage: x509.ExtKeyUsageClientAuth,
	}.Generate(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	var data [][]byte
	for _, d := range associatedData {
		data = append(data, []byte(d))
	}
	msg, err := signers[0].Sign(t.Context(), nonce, data...)
	if err != nil {
		t.Fatal(err)
	}
	return msg
}

// controlService starts the handler that control services run and returns its address.
func (p pki) controlService(t *testing.T) string {
	t.Helper()
	mux := http.NewServeMux()
	mux.Handle(control_planeconnect.NewTrustMaterialServiceHandler(cstrustconnect.MaterialServer{
		MaterialServer: &cstrustgrpc.MaterialServer{
			IA:       ia110,
			Provider: trust.FetchingProvider{DB: p.db(t), Recurser: trust.NeverRecurser{}},
		},
	}))
	server := httptest.NewServer(h2c.NewHandler(libconnect.AttachPeer(mux), &http2.Server{}))
	t.Cleanup(server.Close)
	return strings.TrimPrefix(server.URL, "http://")
}

func TestTRCVerifier(t *testing.T) {
	p := newPKI(t)
	v := newTRCVerifier(t, p.controlService(t), t.TempDir())

	body, err := v.Verify(t.Context(), ia111, p.sign(t, ia111, "host", "method"), []byte("host"), []byte("method"))
	if err != nil || !bytes.Equal(body, nonce) {
		t.Fatalf("got %q, %v", body, err)
	}
	checkRefusals(t, v, p)

	// A certificate for 111 that another ISD 1 with the same TRC number issued.
	_, err = v.Verify(t.Context(), ia111, newPKI(t).sign(t, ia111))
	if err == nil {
		t.Error("accepted a certificate from another PKI")
	}
}

func TestTRCVerifierUnavailable(t *testing.T) {
	p := newPKI(t)
	for name, v := range map[string]struct {
		server string
		ia     addr.IA
	}{
		"unknown ISD":        {p.controlService(t), addr.MustParseIA("2-ff00:0:211")},
		"no control service": {"127.0.0.1:1", ia111},
	} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			_, err := newTRCVerifier(t, v.server, t.TempDir()).Verify(ctx, v.ia, p.sign(t, ia111))
			if !errors.Is(err, ErrUnavailable) {
				t.Errorf("got %v", err)
			}
		})
	}
}

func TestTRCVerifierKeepsFirstTRC(t *testing.T) {
	p, dir := newPKI(t), t.TempDir()
	if _, err := newTRCVerifier(t, p.controlService(t), dir).Verify(t.Context(), ia111, p.sign(t, ia111)); err != nil {
		t.Fatal(err)
	}
	// After a restart, a control service with a forged TRC and a matching certificate.
	forged := newPKI(t)
	v := newTRCVerifier(t, forged.controlService(t), dir)
	if _, err := v.Verify(t.Context(), ia111, forged.sign(t, ia111)); err == nil {
		t.Error("accepted a certificate under a forged TRC")
	}
	// A forged update doesn't replace the TRC either.
	forged.run(t, "update", "-o", forged.dir)
	v = newTRCVerifier(t, forged.controlService(t), dir)
	if _, err := v.Verify(t.Context(), ia111, forged.sign(t, ia111)); err == nil {
		t.Error("accepted a certificate under a forged TRC update")
	}
	if trc, _ := v.trcs.SignedTRC(t.Context(), cppki.TRCID{ISD: 1}); trc.TRC.ID.Serial != 1 {
		t.Errorf("stored the forged update %s", trc.TRC.ID)
	}
}

func TestTRCVerifierFollowsUpdates(t *testing.T) {
	p, dir := newPKI(t), t.TempDir()
	if _, err := newTRCVerifier(t, p.controlService(t), dir).Verify(t.Context(), ia111, p.sign(t, ia111)); err != nil {
		t.Fatal(err)
	}
	signedBefore := p.sign(t, ia111)
	p.run(t, "update", "-o", p.dir)
	server := p.controlService(t)
	for name, dir := range map[string]string{"known ISD": dir, "new ISD": t.TempDir()} {
		t.Run(name, func(t *testing.T) {
			v := newTRCVerifier(t, server, dir)
			// Even if the signer doesn't know the new TRC yet.
			if _, err := v.Verify(t.Context(), ia111, signedBefore); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(filepath.Join(dir, "ISD1-B1-S2.trc")); err != nil {
				t.Error(err)
			}
		})
	}
}

func TestStaticVerifier(t *testing.T) {
	p, dir := newPKI(t), t.TempDir()
	if _, err := LoadStatic(dir); err == nil {
		t.Error("no error without certificates")
	}
	for _, ia := range []addr.IA{ia110, ia111} {
		files, _ := filepath.Glob(filepath.Join(p.certDir(ia), "*.pem"))
		copyFile(t, files[0], filepath.Join(dir, filepath.Base(files[0])))
	}
	v, err := LoadStatic(dir)
	if err != nil {
		t.Fatal(err)
	}
	body, err := v.Verify(t.Context(), ia111, p.sign(t, ia111, "host", "method"), []byte("host"), []byte("method"))
	if err != nil || !bytes.Equal(body, nonce) {
		t.Fatalf("got %q, %v", body, err)
	}
	checkRefusals(t, v, p)
}

// The certificate that the repository ships for tests.
func TestStaticVerifierLoadsShippedCertificate(t *testing.T) {
	v, err := LoadStatic("../../data/certs")
	if err != nil {
		t.Fatal(err)
	}
	for key := range v.certs {
		if key.ia != ia111 {
			t.Errorf("trusts a certificate of %s", key.ia)
		}
	}
}

// checkRefusals checks what no verifier may accept, although it knows the certificates involved.
func checkRefusals(t *testing.T, v Verifier, p pki) {
	t.Helper()
	tampered := p.sign(t, ia111)
	tampered.Signature[len(tampered.Signature)-1] ^= 1
	for name, c := range map[string]struct {
		ia   addr.IA
		msg  *cryptopb.SignedMessage
		data string
	}{
		"another AS":            {ia110, p.sign(t, ia111), ""},
		"other associated data": {ia111, p.sign(t, ia111, "host"), "evil"},
		"tampered signature":    {ia111, tampered, ""},
		"empty message":         {ia111, &cryptopb.SignedMessage{}, ""},
	} {
		_, err := v.Verify(t.Context(), c.ia, c.msg, []byte(c.data))
		if err == nil {
			t.Errorf("%s: accepted", name)
		} else if errors.Is(err, ErrUnavailable) {
			t.Errorf("%s: reported as unavailable: %v", name, err)
		}
	}
}

func newTRCVerifier(t *testing.T, server, dir string) *TRCVerifier {
	t.Helper()
	v, err := NewTRCVerifier(t.Context(), server, dir)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func copyFile(t *testing.T, from, to string) {
	t.Helper()
	raw, err := os.ReadFile(from)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(to, raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

// chainDB also stores chains, unlike trcStore.
type chainDB struct {
	*trcStore
	chains [][]*x509.Certificate
}

func (db *chainDB) Chains(_ context.Context, q trust.ChainQuery) ([][]*x509.Certificate, error) {
	var found [][]*x509.Certificate
	for _, chain := range db.chains {
		if ia, err := cppki.ExtractIA(chain[0].Subject); err != nil || ia != q.IA {
			continue
		}
		if bytes.Equal(chain[0].SubjectKeyId, q.SubjectKeyID) {
			found = append(found, chain)
		}
	}
	return found, nil
}

// keyRing is a directory with private keys.
type keyRing string

func (r keyRing) PrivateKeys(context.Context) ([]crypto.Signer, error) {
	files, err := filepath.Glob(filepath.Join(string(r), "*.key"))
	if err != nil {
		return nil, err
	}
	var keys []crypto.Signer
	for _, file := range files {
		raw, err := os.ReadFile(file)
		if err != nil {
			return nil, err
		}
		block, _ := pem.Decode(raw)
		key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		if err != nil {
			return nil, err
		}
		keys = append(keys, key.(crypto.Signer))
	}
	return keys, nil
}
