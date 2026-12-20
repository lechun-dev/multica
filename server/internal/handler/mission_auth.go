package handler

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// ExchangeDingTalkReadToken is mounted only behind MissionExchangeAuth.
// IDs originate from the trusted caller-key gateway, never the external caller.
func (h *Handler) ExchangeDingTalkReadToken(w http.ResponseWriter, r *http.Request) {
	var input struct {
		DingUserID  string `json:"ding_user_id"`
		WorkspaceID string `json:"workspace_id"`
		Purpose     string `json:"purpose"`
	}
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil || strings.TrimSpace(input.DingUserID) == "" || len(input.DingUserID) > 256 {
		writeError(w, http.StatusBadRequest, "invalid identity exchange request")
		return
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		writeError(w, http.StatusBadRequest, "invalid identity exchange request")
		return
	}
	if purpose := strings.TrimSpace(input.Purpose); purpose != "" && purpose != "agent_task_read" {
		writeError(w, http.StatusBadRequest, "invalid identity exchange purpose")
		return
	}
	ws, ok := parseUUIDOrBadRequest(w, input.WorkspaceID, "workspace_id")
	if !ok {
		return
	}
	rows, err := h.DB.Query(r.Context(), `SELECT DISTINCT multica_user_id
FROM dingtalk_notify_identities WHERE active = true AND ding_user_id = $1
AND multica_user_id <> '' LIMIT 2`, input.DingUserID)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "identity mapping unavailable")
		return
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			writeError(w, http.StatusServiceUnavailable, "identity mapping unavailable")
			return
		}
		ids = append(ids, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "identity mapping unavailable")
		return
	}
	if len(ids) == 0 {
		writeError(w, http.StatusForbidden, "mission identity not bound")
		return
	}
	if len(ids) != 1 {
		writeError(w, http.StatusConflict, "mission identity mapping ambiguous")
		return
	}
	userID, err := util.ParseUUID(ids[0])
	if err != nil {
		writeError(w, http.StatusConflict, "mission identity mapping invalid")
		return
	}
	h.issueMissionGrant(w, r, userID, ws, "", nil)
}

// 2026-12-20 coder(lq): Only called behind MissionExchangeAuth with a dedicated V2 key.
// Never create accounts or choose a candidate when normalized addresses collide.
func (h *Handler) MissionV2Exchange(workspaces string) http.HandlerFunc {
	allowed := make(map[string]bool)
	for _, value := range strings.Split(workspaces, ",") {
		id, err := util.ParseUUID(strings.TrimSpace(value))
		if err == nil && id.Valid {
			allowed[uuidToString(id)] = true
		}
	}
	return func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Email     string `json:"email"`
			Workspace string `json:"workspace_id"`
			Purpose   string `json:"purpose"`
		}
		decoder := json.NewDecoder(r.Body)
		decoder.DisallowUnknownFields()
		if decoder.Decode(&in) != nil || decoder.Decode(&struct{}{}) != io.EOF || !(in.Purpose == "workspaces" && in.Workspace == "" || in.Purpose == "" && allowed[in.Workspace]) {
			writeError(w, http.StatusBadRequest, "invalid V2 exchange")
			return
		}
		var ws pgtype.UUID
		if in.Purpose == "" {
			var ok bool
			ws, ok = parseUUIDOrBadRequest(w, in.Workspace, "workspace_id")
			if !ok {
				return
			}
		}
		email := strings.ToLower(strings.TrimSpace(in.Email))
		if len(email) > 254 || strings.Count(email, "@") != 1 || strings.HasPrefix(email, "@") || strings.HasSuffix(email, "@") || strings.ContainsAny(email, " \r\n\t") {
			writeError(w, http.StatusBadRequest, "invalid enterprise email")
			return
		}
		rows, err := h.DB.Query(r.Context(), `SELECT id FROM "user" WHERE lower(btrim(email))=$1 LIMIT 2`, email)
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, "identity lookup unavailable")
			return
		}
		id, err := pgx.CollectExactlyOneRow(rows, pgx.RowTo[pgtype.UUID])
		if errors.Is(err, pgx.ErrNoRows) || errors.Is(err, pgx.ErrTooManyRows) {
			writeError(w, http.StatusForbidden, "no unique member")
			return
		}
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, "identity lookup unavailable")
			return
		}
		h.issueMissionGrant(w, r, id, ws, email, allowed)
	}
}

func (h *Handler) issueMissionGrant(w http.ResponseWriter, r *http.Request, userID, ws pgtype.UUID, v2Email string, allowed map[string]bool) {
	user, err := h.Queries.GetUser(r.Context(), userID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusForbidden, "mission user unavailable")
		return
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "mission user unavailable")
		return
	}
	if user.AccountDisabledAt.Valid || auth.IsTemporarilyDisabledUser(uuidToString(user.ID), user.Email) || (v2Email != "" && strings.ToLower(strings.TrimSpace(user.Email)) != v2Email) {
		writeError(w, http.StatusForbidden, auth.TemporarilyDisabledUserError)
		return
	}
	// 2026-12-20 coder(lq): Discovery returns names only, never an unscoped grant or a global directory.
	if v2Email != "" && !ws.Valid {
		rows, err := h.Queries.ListDaemonWorkspaces(r.Context(), user.ID)
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, "membership unavailable")
			return
		}
		spaces := make([]map[string]string, 0)
		for _, row := range rows {
			id := uuidToString(row.ID)
			if allowed[id] {
				spaces = append(spaces, map[string]string{"id": id, "name": row.Name})
			}
		}
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, map[string]any{"workspaces": spaces})
		return
	}
	member, err := h.Queries.GetMemberByUserAndWorkspace(r.Context(), db.GetMemberByUserAndWorkspaceParams{UserID: user.ID, WorkspaceID: ws})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusForbidden, "not a workspace member")
		return
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "membership unavailable")
		return
	}
	scope := auth.MissionTaskReadScope
	if member.Role == "owner" {
		scope = auth.MissionOwnerReadScope
	}
	claims := auth.MissionReadClaimsWithScope(uuidToString(user.ID), user.Email, uuidToString(ws), scope, time.Now())
	if v2Email != "" {
		scope = auth.MissionV2Scope
		claims["aud"] = auth.MissionV2Audience
		claims["scope"] = scope
	}
	claims["session_version"] = user.SessionVersion
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	signed, err := token.SignedString(auth.JWTSecret())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "token exchange failed")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"access_token": signed, "expires_in": int(auth.MissionReadTTL.Seconds()), "workspace_id": uuidToString(ws), "user_id": uuidToString(user.ID), "role": member.Role, "scope": scope})
}
