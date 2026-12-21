// Package missionevents keeps a small, content-free change stream for the
// restricted V2 integration. Events carry only locators and a monotonic cursor
// per workspace; callers still read the authoritative resource through the
// normal permission-checked APIs.
package missionevents

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// MaxSpaces bounds retained workspace buffers in one process.
	MaxSpaces = 256
	// MaxEventsPerSpace bounds replay history per workspace.
	MaxEventsPerSpace = 512
	// MaxEventsPerPage bounds one long-poll response.
	MaxEventsPerPage = 100
)

// Locator is the only shape that leaves MissionOS for a V2 notification.
type Locator struct {
	Type      string   `json:"type"`
	Workspace string   `json:"workspace_id,omitempty"`
	Projects  []string `json:"project_ids,omitempty"`
	Issue     string   `json:"issue_id,omitempty"`
	Comment   string   `json:"comment_id,omitempty"`
	Task      string   `json:"task_id,omitempty"`
	Revision  string   `json:"revision,omitempty"`
}

// Event is a locator plus its recipient restriction.
type Event struct {
	Locator
	Private  bool
	Audience []string
}

// Page is one long-poll response.
type Page struct {
	Cursor string    `json:"cursor"`
	Reset  bool      `json:"reset"`
	Events []Locator `json:"events"`
}

// Hub is an in-process, bounded per-workspace event buffer.
type Hub struct {
	mu     sync.Mutex
	epoch  string
	spaces map[string]*space
}

type entry struct {
	seq   uint64
	event Event
}

type space struct {
	events   []entry
	next     uint64
	changed  chan struct{}
	waiters  int
	lastUsed time.Time
}

// New creates a hub with a fresh cursor epoch. A restart therefore turns an
// old cursor into a reset instead of silently skipping events.
func New() *Hub {
	raw := make([]byte, 8)
	if _, err := rand.Read(raw); err != nil {
		// A unique epoch is a safety property, not a secrecy boundary; a
		// nanosecond-derived value still avoids accidental cursor continuity.
		return &Hub{epoch: strconv.FormatInt(time.Now().UnixNano(), 16), spaces: map[string]*space{}}
	}
	return &Hub{epoch: hex.EncodeToString(raw), spaces: map[string]*space{}}
}

// Publish appends an event to the workspace's bounded buffer and wakes waiters.
func (h *Hub) Publish(workspace string, event Event) {
	if h == nil || workspace == "" {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	sp := h.spaceLocked(workspace)
	if event.Type == "" {
		event.Type = "reset"
	}
	event.Workspace = workspace
	sp.next++
	sp.events = append(sp.events, entry{seq: sp.next, event: event})
	if len(sp.events) > MaxEventsPerSpace {
		sp.events = sp.events[len(sp.events)-MaxEventsPerSpace:]
	}
	sp.lastUsed = time.Now()
	close(sp.changed)
	sp.changed = make(chan struct{})
}

// Reset appends a visible reset event for every workspace reader.
func (h *Hub) Reset(workspace string) {
	h.Publish(workspace, Event{Locator: Locator{Type: "reset"}})
}

// Cursor returns the current boundary for a workspace snapshot.
func (h *Hub) Cursor(workspace string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.cursorLocked(h.spaceLocked(workspace))
}

func (h *Hub) cursorLocked(sp *space) string {
	return h.epoch + ":" + strconv.FormatUint(sp.next, 10)
}

func parseCursor(value string) (string, uint64, bool) {
	if len(value) == 0 || len(value) > 96 {
		return "", 0, false
	}
	index := strings.LastIndexByte(value, ':')
	if index <= 0 || index == len(value)-1 {
		return "", 0, false
	}
	seq, err := strconv.ParseUint(value[index+1:], 10, 64)
	if err != nil {
		return "", 0, false
	}
	return value[:index], seq, true
}

func (h *Hub) spaceLocked(workspace string) *space {
	if sp, ok := h.spaces[workspace]; ok {
		sp.lastUsed = time.Now()
		return sp
	}
	if len(h.spaces) >= MaxSpaces {
		victim := ""
		var oldest time.Time
		for id, sp := range h.spaces {
			if sp.waiters > 0 {
				continue
			}
			if victim == "" || sp.lastUsed.Before(oldest) {
				victim, oldest = id, sp.lastUsed
			}
		}
		if victim != "" {
			close(h.spaces[victim].changed)
			delete(h.spaces, victim)
		}
	}
	sp := &space{changed: make(chan struct{}), lastUsed: time.Now()}
	h.spaces[workspace] = sp
	return sp
}

func visible(event Event, user string) bool {
	if !event.Private {
		return true
	}
	for _, id := range event.Audience {
		if id == user {
			return true
		}
	}
	return false
}

// collectLocked returns ready=true when events (or a reset) are available, or
// when the caller only needs the current empty page boundary. When ready is
// false, changed is the channel to wait on for the next publication.
func (h *Hub) collectLocked(sp *space, user string, after uint64) (Page, chan struct{}, bool) {
	current := h.cursorLocked(sp)
	if after > sp.next {
		return Page{Cursor: current, Reset: true, Events: []Locator{}}, nil, true
	}
	if after == sp.next {
		return Page{Cursor: current, Events: []Locator{}}, sp.changed, false
	}
	first := sp.next + 1
	if len(sp.events) > 0 {
		first = sp.events[0].seq
	}
	if len(sp.events) == 0 || after+1 < first {
		// The requested sequence is older than the retained window.
		return Page{Cursor: current, Reset: true, Events: []Locator{}}, nil, true
	}
	page := Page{Events: []Locator{}}
	lastScanned := after
	for _, item := range sp.events {
		if item.seq <= after {
			continue
		}
		if len(page.Events) < MaxEventsPerPage && visible(item.event, user) {
			page.Events = append(page.Events, item.event.Locator)
		}
		lastScanned = item.seq
		if len(page.Events) >= MaxEventsPerPage {
			break
		}
	}
	if lastScanned == sp.next {
		page.Cursor = current
	} else if lastScanned > after {
		page.Cursor = h.epoch + ":" + strconv.FormatUint(lastScanned, 10)
	} else {
		page.Cursor = current
	}
	return page, nil, true
}

// Wait establishes a boundary for an empty cursor, or waits until an event
// after cursor is visible to user, the wait elapses, or ctx ends. A malformed
// or stale cursor is reported as reset with the current boundary.
func (h *Hub) Wait(ctx context.Context, workspace, user, cursor string, wait time.Duration) Page {
	if h == nil {
		return Page{Reset: true, Events: []Locator{}}
	}
	if wait < 0 {
		wait = 0
	}
	if wait > 15*time.Second {
		wait = 15 * time.Second
	}
	h.mu.Lock()
	sp := h.spaceLocked(workspace)
	if cursor == "" {
		page := Page{Cursor: h.cursorLocked(sp), Events: []Locator{}}
		h.mu.Unlock()
		return page
	}
	epoch, after, ok := parseCursor(cursor)
	if !ok || epoch != h.epoch {
		page := Page{Cursor: h.cursorLocked(sp), Reset: true, Events: []Locator{}}
		h.mu.Unlock()
		return page
	}
	deadline := time.Now().Add(wait)
	for {
		page, changed, ready := h.collectLocked(sp, user, after)
		if ready {
			h.mu.Unlock()
			return page
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			h.mu.Unlock()
			return page
		}
		sp.waiters++
		h.mu.Unlock()
		timer := time.NewTimer(remaining)
		select {
		case <-ctx.Done():
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			h.mu.Lock()
			sp.waiters--
			page, _, _ = h.collectLocked(sp, user, after)
			h.mu.Unlock()
			return page
		case <-changed:
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			h.mu.Lock()
			sp.waiters--
		case <-timer.C:
			h.mu.Lock()
			sp.waiters--
			page, _, _ := h.collectLocked(sp, user, after)
			h.mu.Unlock()
			return page
		}
	}
}
