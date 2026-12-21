package middleware

import (
	"context"
	"testing"
	"time"
)

func TestUserTokenBucketLimiterBurstAndWait(t *testing.T) {
	limiter := NewUserTokenBucketLimiter(2)
	ctx := context.Background()
	for i := 0; i < 2; i++ {
		if err := limiter.Wait(ctx, "user-1", 50); err != nil {
			t.Fatalf("burst request %d: %v", i, err)
		}
	}
	short, cancel := context.WithTimeout(ctx, 5*time.Millisecond)
	defer cancel()
	if err := limiter.Wait(short, "user-1", 50); err == nil {
		t.Fatal("expected wait to be cancelled")
	}
	wait, cancelWait := context.WithTimeout(ctx, 300*time.Millisecond)
	defer cancelWait()
	if err := limiter.Wait(wait, "user-1", 50); err != nil {
		t.Fatalf("expected token after refill: %v", err)
	}
}

func TestUserTokenBucketLimiterIsPerUserAndZeroRateIsUnlimited(t *testing.T) {
	limiter := NewUserTokenBucketLimiter(1)
	ctx := context.Background()
	if err := limiter.Wait(ctx, "user-1", 1); err != nil {
		t.Fatal(err)
	}
	if err := limiter.Wait(ctx, "user-2", 1); err != nil {
		t.Fatalf("other users must have independent buckets: %v", err)
	}
	if err := limiter.Wait(ctx, "user-1", 0); err != nil {
		t.Fatalf("zero rate must be unlimited: %v", err)
	}
}

func TestIssueReadRateScheduleWindows(t *testing.T) {
	schedule, err := NewIssueReadRateSchedule("09:00-20:00=20,20:00-09:00=0", 10, time.UTC)
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		hour int
		min  int
		want float64
	}{
		{8, 59, 0},
		{9, 0, 20},
		{19, 59, 20},
		{20, 0, 0},
		{23, 59, 0},
		{0, 0, 0},
	}
	for _, tc := range cases {
		got := schedule.RateAt(time.Date(2026, 12, 21, tc.hour, tc.min, 0, 0, time.UTC))
		if got != tc.want {
			t.Errorf("%02d:%02d rate = %v, want %v", tc.hour, tc.min, got, tc.want)
		}
	}
}

func TestIssueReadRateScheduleDefaultsAndInvalidSpec(t *testing.T) {
	schedule, err := NewIssueReadRateSchedule("", 20, time.UTC)
	if err != nil {
		t.Fatal(err)
	}
	if got := schedule.RateAt(time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)); got != 20 {
		t.Fatalf("fallback rate = %v, want 20", got)
	}
	if _, err := NewIssueReadRateSchedule("09:00-20:00=bad", 20, time.UTC); err == nil {
		t.Fatal("invalid schedule must fail")
	}
}
