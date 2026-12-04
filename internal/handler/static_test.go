package handler

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/gin-gonic/gin"
)

// 静态目录是唯一直接读本地文件的地方，目录穿越和未知路径的兜底必须有回归测试。
func TestStaticServesIndexAndRejectsTraversal(t *testing.T) {
	gin.SetMode(gin.TestMode)
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "index.html"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(root), "secret.txt"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	engine := gin.New()
	engine.NoRoute(Static(root))

	cases := []struct {
		method string
		path   string
		want   int
	}{
		{http.MethodGet, "/", http.StatusOK},
		{http.MethodGet, "/chat", http.StatusOK},
		{http.MethodGet, "/../secret.txt", http.StatusNotFound},
		{http.MethodGet, "/assets/missing.js", http.StatusNotFound},
		{http.MethodPost, "/", http.StatusNotFound},
	}
	for _, item := range cases {
		recorder := httptest.NewRecorder()
		engine.ServeHTTP(recorder, httptest.NewRequest(item.method, item.path, nil))
		if recorder.Code != item.want {
			t.Fatalf("%s %s: got %d, want %d", item.method, item.path, recorder.Code, item.want)
		}
		if item.path == "/../secret.txt" && recorder.Body.String() == "secret" {
			t.Fatal("目录穿越读到了静态目录之外的文件")
		}
	}
}
