package middleware

import (
	"context"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	userTokenBucketMaxBuckets = 10_000
	userTokenBucketIdleTTL    = 10 * time.Minute
)

// UserTokenBucketLimiter is a process-local token bucket keyed by user.
// It blocks until a token is available instead of rejecting a request: a full
// issue scan from one user gets slower, but still completes.
type UserTokenBucketLimiter struct {
	burst   float64
	mu      sync.Mutex
	buckets map[string]*userTokenBucket
	pruned  time.Time
}

type userTokenBucket struct {
	tokens   float64
	updated  time.Time
	lastSeen time.Time
}

func NewUserTokenBucketLimiter(burst int) *UserTokenBucketLimiter {
	if burst <= 0 {
		return nil
	}
	return &UserTokenBucketLimiter{
		burst:   float64(burst),
		buckets: make(map[string]*userTokenBucket),
	}
}

// Wait blocks until the user has a token at ratePerSecond. A rate of zero
// means the current time window is unlimited. A zero-value or disabled limiter
// allows the request. Callers with a cancelled context stop waiting.
func (l *UserTokenBucketLimiter) Wait(ctx context.Context, key string, ratePerSecond float64) error {
	if l == nil || ratePerSecond <= 0 {
		return nil
	}
	key = strings.TrimSpace(key)
	if key == "" {
		return nil
	}
	for {
		delay, allowed := l.take(key, ratePerSecond)
		if allowed {
			return nil
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}

func (l *UserTokenBucketLimiter) take(key string, ratePerSecond float64) (time.Duration, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()

	now := time.Now()
	b := l.buckets[key]
	if b == nil {
		l.pruneLocked(now)
		b = &userTokenBucket{tokens: l.burst, updated: now, lastSeen: now}
		l.buckets[key] = b
	}
	if elapsed := now.Sub(b.updated).Seconds(); elapsed > 0 {
		b.tokens = math.Min(l.burst, b.tokens+elapsed*ratePerSecond)
	}
	b.updated = now
	b.lastSeen = now
	if b.tokens >= 1 {
		b.tokens--
		return 0, true
	}
	waitSeconds := (1 - b.tokens) / ratePerSecond
	wait := time.Duration(waitSeconds * float64(time.Second))
	if wait < time.Millisecond {
		wait = time.Millisecond
	}
	return wait, false
}

func (l *UserTokenBucketLimiter) pruneLocked(now time.Time) {
	if len(l.buckets) < userTokenBucketMaxBuckets || now.Sub(l.pruned) < time.Minute {
		return
	}
	l.pruned = now
	for key, b := range l.buckets {
		if now.Sub(b.lastSeen) > userTokenBucketIdleTTL {
			delete(l.buckets, key)
		}
	}
}

// UserTokenBucketRateLimit applies a per-user limiter to a route. It never
// writes a 429: requests beyond the current refill rate wait for their token.
// rateAt is evaluated per request so time-of-day schedules can change the
// rate without rebuilding bucket state.
func UserTokenBucketRateLimit(limiter *UserTokenBucketLimiter, rateAt func(time.Time) float64) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		if limiter == nil {
			return next
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			userID := strings.TrimSpace(r.Header.Get("X-User-ID"))
			if userID != "" && rateAt != nil {
				rate := rateAt(time.Now())
				if rate > 0 {
					if err := limiter.Wait(r.Context(), userID, rate); err != nil {
						return
					}
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}
