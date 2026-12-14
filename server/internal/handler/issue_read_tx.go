package handler

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

func beginReadWithoutJIT(ctx context.Context, starter txStarter) (pgx.Tx, error) {
	if starter == nil {
		return nil, errors.New("transaction starter is unavailable")
	}
	tx, err := starter.Begin(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, "SET TRANSACTION READ ONLY"); err != nil {
		_ = tx.Rollback(context.Background())
		return nil, err
	}
	// 2026-12-10 coder(lq): ACL plans trigger expensive JIT compilation for
	// short reads. Set this before planning and keep pooled connections unchanged.
	if _, err := tx.Exec(ctx, "SET LOCAL jit = off"); err != nil {
		_ = tx.Rollback(context.Background())
		return nil, err
	}
	return tx, nil
}
