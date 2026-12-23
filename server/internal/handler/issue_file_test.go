package handler

import (
	"bytes"
	"mime/multipart"
	"net/http/httptest"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

// 2026-12-21 coder(lq): A visible project is not sufficient to download another issue's files or pending comment drafts.
func TestMissionV2IssueFileBinding(t *testing.T) {
	original := testHandler.Storage
	testHandler.Storage = &mockStorage{}
	defer func() { testHandler.Storage = original }()
	issue := createTestIssue(t, "V2 attachment", "todo", "medium")
	other := createTestIssue(t, "V2 other", "todo", "medium")
	defer deleteTestIssue(t, issue)
	defer deleteTestIssue(t, other)
	var file AttachmentResponse
	for _, target := range []string{other, issue} {
		var data bytes.Buffer
		writer := multipart.NewWriter(&data)
		for name, value := range map[string]string{"issue_id": target, "comment_draft": "true"} {
			if err := writer.WriteField(name, value); err != nil {
				t.Fatal(err)
			}
		}
		part, err := writer.CreateFormFile("file", "report.txt")
		if err != nil {
			t.Fatal(err)
		}
		if _, err = part.Write([]byte("report contents")); err != nil {
			t.Fatal(err)
		}
		if err = writer.Close(); err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest("POST", "/api/issues/"+issue+"/attachments/draft", &data)
		req.Header.Set("Content-Type", writer.FormDataContentType())
		req.Header.Set("X-User-ID", testUserID)
		req.Header.Set("X-Workspace-ID", testWorkspaceID)
		result := testutil.Call(t, testHandler.UploadFile, withURLParam(req, "id", issue))
		if target != issue {
			result.Want(400)
			continue
		}
		result.Want(200).JSON(&file)
	}
	if file.ID == "" || file.IssueID == nil || *file.IssueID != issue {
		t.Fatal("missing issue binding")
	}
	read := func(target string, status int) {
		t.Helper()
		req := newRequest("GET", "/api/issues/"+target+"/attachments/"+file.ID, nil)
		w := httptest.NewRecorder()
		testHandler.DownloadIssueFile(w, withURLParams(req, "id", target, "fileID", file.ID))
		if w.Code != status || status == 200 && w.Body.String() != "report contents" {
			t.Fatalf("download: %d %s", w.Code, w.Body.String())
		}
	}
	read(issue, 404)
	var revision struct {
		Revision int64 `json:"revision"`
	}
	probe := func() int64 {
		req := newRequest("GET", "/api/issues/"+issue+"?view=v2-revision", nil)
		testutil.Call(t, testHandler.GetIssue, withURLParam(req, "id", issue)).Want(200).JSON(&revision)
		return revision.Revision
	}
	before := probe()
	req := newRequest("POST", "/api/issues/"+issue+"/comments", map[string]any{"content": "/note 普通评论", "attachment_ids": []string{file.ID}})
	var posted CommentResponse
	testutil.Call(t, testHandler.CreateComment, withURLParam(req, "id", issue)).Want(201).JSON(&posted)
	if len(posted.Attachments) != 1 || posted.Attachments[0].ID != file.ID || probe() <= before {
		t.Fatal("missing attachment or unchanged revision")
	}
	read(other, 404)
	read(issue, 200)
}
