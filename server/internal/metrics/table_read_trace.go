package metrics

import (
	"context"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type tableReadKey struct{}
type traceStartKey struct{}
type tableReadTimes struct{ pool, sql atomic.Int64 }

// 2026-12-08 coder(lq): Scope driver measurements to actual table loads, including
// bypasses and timeouts. Query time includes reading rows, not just server CPU.
func (m *ReadCacheMetrics) TraceTableRead(ctx context.Context) (context.Context, func()) {
	if m == nil {
		return ctx, func() {}
	}
	times := new(tableReadTimes)
	return context.WithValue(ctx, tableReadKey{}, times), func() {
		m.TableDB.WithLabelValues("acquire").Observe(time.Duration(times.pool.Load()).Seconds())
		m.TableDB.WithLabelValues("query").Observe(time.Duration(times.sql.Load()).Seconds())
	}
}

type TableReadTracer struct{}

func startTableSpan(ctx context.Context) context.Context {
	if ctx.Value(tableReadKey{}) == nil {
		return ctx
	}
	return context.WithValue(ctx, traceStartKey{}, time.Now())
}
func (TableReadTracer) TraceAcquireStart(ctx context.Context, _ *pgxpool.Pool, _ pgxpool.TraceAcquireStartData) context.Context {
	return startTableSpan(ctx)
}
func (TableReadTracer) TraceAcquireEnd(ctx context.Context, _ *pgxpool.Pool, _ pgxpool.TraceAcquireEndData) {
	if t, ok := ctx.Value(tableReadKey{}).(*tableReadTimes); ok {
		t.pool.Add(int64(time.Since(ctx.Value(traceStartKey{}).(time.Time))))
	}
}
func (TableReadTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	return startTableSpan(ctx)
}
func (TableReadTracer) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryEndData) {
	if t, ok := ctx.Value(tableReadKey{}).(*tableReadTimes); ok {
		t.sql.Add(int64(time.Since(ctx.Value(traceStartKey{}).(time.Time))))
	}
}
