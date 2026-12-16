package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"

	"connectrpc.com/connect"
	v1 "github.com/scionproto/scion/hummingbird/auth-server/gen/hummingbird/v1"
	"github.com/scionproto/scion/hummingbird/auth-server/gen/hummingbird/v1/hummingbirdconnect"
	"github.com/scionproto/scion/hummingbird/auth-server/internal/challenge"
	"github.com/scionproto/scion/hummingbird/auth-server/internal/config"
	"github.com/scionproto/scion/hummingbird/auth-server/internal/sui"
	"github.com/scionproto/scion/hummingbird/auth-server/internal/trust"
	"github.com/scionproto/scion/pkg/addr"
)

// AccountServiceRegisterASProcedure is the Connect RPC procedure the AS client
// includes as associated data when signing the challenge.
const AccountServiceRegisterASProcedure = "/proto.hummingbird.v1.AccountService/RegisterAS"

// Handler implements ASRegistrationServiceHandler.
type Handler struct {
	hummingbirdconnect.UnimplementedASRegistrationServiceHandler
	cfg        *config.Config
	challenges *challenge.Store
	sui        *sui.Client
	verifier   trust.Verifier
}

func New(cfg *config.Config, challenges *challenge.Store, suiClient *sui.Client, verifier trust.Verifier) *Handler {
	return &Handler{cfg: cfg, challenges: challenges, sui: suiClient, verifier: verifier}
}

func (h *Handler) CreateChallenge(
	_ context.Context,
	req *connect.Request[v1.ShimCreateChallengeRequest],
) (*connect.Response[v1.ShimCreateChallengeResponse], error) {

	if req.Msg.SuiAddress == "" {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("sui_address is required"))
	}

	id, nonce, err := h.challenges.Create(req.Msg.Ia, req.Msg.SuiAddress)

	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}

	return connect.NewResponse(&v1.ShimCreateChallengeResponse{
		Id:    id,
		Value: nonce,
	}), nil
}

func (h *Handler) RegisterAS(
	ctx context.Context,
	req *connect.Request[v1.ShimRegisterASRequest],
) (*connect.Response[v1.ShimRegisterASResponse], error) {
	sm := req.Msg.SignedChallenge

	if sm == nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, fmt.Errorf("signed_challenge is required"))
	}

	// --- 1. Consume the challenge, which says what the AS had to sign ---
	entry := h.challenges.Consume(req.Msg.Id)
	if entry == nil {
		return nil, connect.NewError(connect.CodeNotFound,
			fmt.Errorf("challenge not found or expired"))
	}
	ia := addr.IA(entry.IsdAsID)

	// --- 2. Verify that the AS signed the nonce ---
	body, err := h.verifier.Verify(ctx, ia, sm, []byte(req.Msg.Authority), []byte(AccountServiceRegisterASProcedure))
	if errors.Is(err, trust.ErrUnavailable) {
		log.Printf("registration of %s: %v", ia, err)
		return nil, connect.NewError(connect.CodeUnavailable,
			fmt.Errorf("cannot check the signature of %s at the moment: %w", ia, err))
	}
	if err != nil {
		log.Printf("registration of %s refused: %v", ia, err)
		return nil, connect.NewError(connect.CodeUnauthenticated,
			fmt.Errorf("no valid signature of %s: %w", ia, err))
	}
	if !bytes.Equal(body, entry.Nonce) {
		return nil, connect.NewError(connect.CodeInvalidArgument,
			fmt.Errorf("signed body does not match challenge nonce"))
	}

	// --- 3. On-chain registration ---
	asAuthCapID, err := h.sui.RegisterAsFor(
		h.cfg.Sui.PackageID,
		h.cfg.Sui.OriginalPackageID,
		h.cfg.Sui.GlobalRegistryID,
		h.cfg.Sui.MarketAdminCapID,
		entry.IsdAsID,
		entry.SuiAddress,
	)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal,
			fmt.Errorf("on-chain registration failed: %w", err))
	}
	log.Printf("registered %s: new AsAuthCap %s", ia, asAuthCapID)

	return connect.NewResponse(&v1.ShimRegisterASResponse{AuthCapId: asAuthCapID, IsdAsId: entry.IsdAsID}), nil
}
