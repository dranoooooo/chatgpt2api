package service

import (
	"errors"
	"net/http"
	"testing"
	"time"

	chatgpt "github.com/basketikun/chatgpt2api/internal/upstream"
)

func TestNewImageErrorUsesStatusCode(t *testing.T) {
	cases := []struct {
		name      string
		err       error
		status    int
		code      string
		retryable bool
	}{
		{"rate limited", &chatgpt.UpstreamHTTPError{Context: "/backend-api/f/conversation", StatusCode: http.StatusTooManyRequests, Body: `{"detail":"rate limited"}`}, 429, "insufficient_quota", true},
		{"policy by body", &chatgpt.UpstreamHTTPError{Context: "/backend-api/f/conversation", StatusCode: http.StatusBadRequest, Body: `{"detail":"This request violates the content policy"}`}, 400, "content_policy_violation", false},
		{"bad request without policy", &chatgpt.UpstreamHTTPError{Context: "/backend-api/f/conversation", StatusCode: http.StatusBadRequest, Body: `{"detail":"bad"}`}, 502, "upstream_error", true},
		{"unauthorized", &chatgpt.UpstreamHTTPError{Context: "/backend-api/files", StatusCode: http.StatusUnauthorized, Body: "expired"}, 401, "upstream_auth_failed", true},
	}
	for _, item := range cases {
		imageErr := newImageError(item.err)
		if imageErr.Status != item.status || imageErr.Code != item.code {
			t.Fatalf("%s: status=%d code=%q", item.name, imageErr.Status, imageErr.Code)
		}
		if imageRetryable(imageErr) != item.retryable {
			t.Fatalf("%s: retryable=%v", item.name, imageRetryable(imageErr))
		}
	}
}

var errReadOnly = errors.New("mkdir /app/data: read-only file system")

func TestImageStorageFailureIsNotRetryable(t *testing.T) {
	imageErr := &ImageError{Err: errReadOnly, Status: http.StatusInternalServerError, Type: "server_error", Code: "image_storage_failed"}
	if imageRetryable(imageErr) {
		t.Fatal("storage failure must not switch accounts")
	}
}

// cleanupDue 用于确认读接口不再每次都跑过期删除。
func TestCleanupDueThrottles(t *testing.T) {
	task := &TaskService{}
	if !task.cleanupDue() {
		t.Fatal("first call should run cleanup")
	}
	if task.cleanupDue() {
		t.Fatal("second call within one minute must be skipped")
	}
	task.lastCleanup = time.Now().Add(-2 * time.Minute)
	if !task.cleanupDue() {
		t.Fatal("cleanup should run again after the window")
	}
}
