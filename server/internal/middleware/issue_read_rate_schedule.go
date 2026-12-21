package middleware

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// IssueReadRateSchedule maps local wall-clock windows to a per-user token
// refill rate (requests per second). A rate of zero means unlimited. Windows
// use [start, end); an end <= start wraps across midnight. The first matching
// window wins, and unmatched time falls back to fallback.
type IssueReadRateSchedule struct {
	location *time.Location
	windows  []issueReadRateWindow
	fallback float64
}

type issueReadRateWindow struct {
	startMinute int
	endMinute   int
	rate        float64
}

func NewIssueReadRateSchedule(spec string, fallback float64, location *time.Location) (*IssueReadRateSchedule, error) {
	if location == nil {
		location = time.Local
	}
	schedule := &IssueReadRateSchedule{location: location, fallback: fallback}
	for _, raw := range strings.Split(spec, ",") {
		part := strings.TrimSpace(raw)
		if part == "" {
			continue
		}
		window, err := parseIssueReadRateWindow(part)
		if err != nil {
			return nil, err
		}
		schedule.windows = append(schedule.windows, window)
	}
	return schedule, nil
}

func parseIssueReadRateWindow(part string) (issueReadRateWindow, error) {
	eq := strings.LastIndex(part, "=")
	if eq <= 0 || eq == len(part)-1 {
		return issueReadRateWindow{}, fmt.Errorf("expected HH:MM-HH:MM=rate, got %q", part)
	}
	span := strings.TrimSpace(part[:eq])
	rateText := strings.TrimSpace(part[eq+1:])
	rateText = strings.TrimSuffix(rateText, "/s")
	rate, err := strconv.ParseFloat(strings.TrimSpace(rateText), 64)
	if err != nil || rate < 0 {
		return issueReadRateWindow{}, fmt.Errorf("invalid rate in %q", part)
	}
	bounds := strings.SplitN(span, "-", 2)
	if len(bounds) != 2 {
		return issueReadRateWindow{}, fmt.Errorf("expected HH:MM-HH:MM=rate, got %q", part)
	}
	start, err := parseIssueReadClock(bounds[0])
	if err != nil {
		return issueReadRateWindow{}, fmt.Errorf("invalid start in %q: %w", part, err)
	}
	end, err := parseIssueReadClock(bounds[1])
	if err != nil {
		return issueReadRateWindow{}, fmt.Errorf("invalid end in %q: %w", part, err)
	}
	if start >= 24*60 {
		return issueReadRateWindow{}, fmt.Errorf("start must be before 24:00 in %q", part)
	}
	return issueReadRateWindow{startMinute: start, endMinute: end, rate: rate}, nil
}

func parseIssueReadClock(value string) (int, error) {
	value = strings.TrimSpace(value)
	if value == "24:00" {
		return 24 * 60, nil
	}
	parsed, err := time.Parse("15:04", value)
	if err != nil {
		return 0, err
	}
	return parsed.Hour()*60 + parsed.Minute(), nil
}

// RateAt returns the effective per-user rate at now. Zero means unlimited.
func (s *IssueReadRateSchedule) RateAt(now time.Time) float64 {
	if s == nil {
		return 0
	}
	local := now.In(s.location)
	minute := local.Hour()*60 + local.Minute()
	for _, window := range s.windows {
		if minuteInIssueReadWindow(minute, window) {
			return window.rate
		}
	}
	return s.fallback
}

func minuteInIssueReadWindow(minute int, window issueReadRateWindow) bool {
	switch {
	case window.startMinute < window.endMinute:
		return minute >= window.startMinute && minute < window.endMinute
	case window.startMinute > window.endMinute:
		return minute >= window.startMinute || minute < window.endMinute
	default:
		// A full-day window (for example 00:00-24:00 has start 0 < end 1440;
		// an equal pair like 09:00-09:00 is treated as full-day as well).
		return true
	}
}
