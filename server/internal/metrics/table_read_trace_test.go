package metrics

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	dto "github.com/prometheus/client_model/go"
)

func TestTableReadTrace(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		m := NewReadCacheMetrics()
		tr := TableReadTracer{}
		plain := context.Background()
		if tr.TraceQueryStart(plain, nil, pgx.TraceQueryStartData{}) != plain || tr.TraceAcquireStart(plain, nil, pgxpool.TraceAcquireStartData{}) != plain {
			t.Fatal("unexpected trace for unrelated query")
		}
		ctx, finish := m.TraceTableRead(plain)
		acq := tr.TraceAcquireStart(ctx, nil, pgxpool.TraceAcquireStartData{})
		time.Sleep(2 * time.Second)
		tr.TraceAcquireEnd(acq, nil, pgxpool.TraceAcquireEndData{})
		for _, err := range []error{nil, errors.New("timeout")} {
			sql := tr.TraceQueryStart(ctx, nil, pgx.TraceQueryStartData{})
			time.Sleep(3 * time.Second)
			tr.TraceQueryEnd(sql, nil, pgx.TraceQueryEndData{Err: err})
		}
		finish()
		for phase, want := range map[string]float64{"acquire": 2, "query": 6} {
			var sample dto.Metric
			if err := m.TableDB.WithLabelValues(phase).(prometheus.Metric).Write(&sample); err != nil {
				t.Fatal(err)
			}
			if h := sample.GetHistogram(); h.GetSampleCount() != 1 || h.GetSampleSum() != want {
				t.Errorf("%s: count=%d sum=%v", phase, h.GetSampleCount(), h.GetSampleSum())
			}
		}
	})
}
