package trust

import (
	"context"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"

	"github.com/scionproto/scion/pkg/addr"
	"github.com/scionproto/scion/pkg/scrypto/cppki"
	"github.com/scionproto/scion/private/trust"
)

// trcStore keeps TRCs in memory and as files in a directory, named as in the configuration of a
// control service. It implements trust.DB, but stores no chains, so that those are always fetched.
type trcStore struct {
	dir  string
	mu   sync.Mutex
	trcs map[cppki.TRCID]cppki.SignedTRC
}

var _ trust.DB = (*trcStore)(nil)

func loadTRCs(ctx context.Context, dir string) (*trcStore, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("create TRC directory: %w", err)
	}
	s := &trcStore{dir: dir, trcs: make(map[cppki.TRCID]cppki.SignedTRC)}
	loader := trust.TRCLoader{Dir: dir, DB: s}
	result, err := loader.Load(ctx)
	if err != nil {
		return nil, fmt.Errorf("load TRCs from %s: %w", dir, err)
	}
	for file, err := range result.Ignored {
		log.Printf("ignoring TRC %s: %v", file, err)
	}
	return s, nil
}

func (s *trcStore) knows(isd addr.ISD) bool {
	trc, _ := s.SignedTRC(context.Background(), cppki.TRCID{ISD: isd})
	return !trc.IsZero()
}

// SignedTRC returns the TRC with the ID, the latest one if it has no base and serial number, or
// the zero value if there is none.
func (s *trcStore) SignedTRC(_ context.Context, id cppki.TRCID) (cppki.SignedTRC, error) {
	if id.Base.IsLatest() != id.Serial.IsLatest() {
		return cppki.SignedTRC{}, fmt.Errorf("unsupported TRC ID %s", id)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !id.Base.IsLatest() {
		return s.trcs[id], nil
	}
	var latest cppki.SignedTRC
	for _, trc := range s.trcs {
		if a, b := trc.TRC.ID, latest.TRC.ID; a.ISD == id.ISD && (a.Base > b.Base || a.Base == b.Base && a.Serial > b.Serial) {
			latest = trc
		}
	}
	return latest, nil
}

// InsertTRC also writes the file. An error means that the TRC isn't used: if it was forgotten at
// the next start, another one could take its place.
func (s *trcStore) InsertTRC(_ context.Context, trc cppki.SignedTRC) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := trc.TRC.ID
	if _, ok := s.trcs[id]; ok {
		return false, nil
	}
	file := filepath.Join(s.dir, fmt.Sprintf("ISD%d-B%d-S%d.trc", id.ISD, id.Base, id.Serial))
	if _, err := os.Stat(file); errors.Is(err, os.ErrNotExist) {
		// Via a temporary file, so that a crash never leaves half a TRC behind.
		tmp := file + ".tmp"
		if err := os.WriteFile(tmp, pem.EncodeToMemory(&pem.Block{Type: "TRC", Bytes: trc.Raw}), 0o644); err != nil {
			return false, fmt.Errorf("store TRC: %w", err)
		}
		if err := os.Rename(tmp, file); err != nil {
			return false, fmt.Errorf("store TRC: %w", err)
		}
	} else if err != nil {
		return false, fmt.Errorf("store TRC: %w", err)
	}
	s.trcs[id] = trc
	return true, nil
}

// Chains implements trust.DB.
func (s *trcStore) Chains(context.Context, trust.ChainQuery) ([][]*x509.Certificate, error) {
	return nil, nil
}

// InsertChain implements trust.DB.
func (s *trcStore) InsertChain(context.Context, []*x509.Certificate) (bool, error) {
	return false, nil
}
