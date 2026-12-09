package config

import "testing"

// 前端节奏与超时都从这里取：既要有兜底默认，也要能被环境变量覆盖。
func TestRuntimeDefaultsAndOverride(t *testing.T) {
	for _, name := range []string{"UI_TASK_POLL_SECS", "UI_TASK_SAVE_SECS", "UI_TASK_QUERY_TIMEOUT_SECS", "UI_HTTP_TIMEOUT_SECS", "UI_HTTP_LONG_TIMEOUT_SECS"} {
		t.Setenv(name, "")
	}

	cfg := &Config{}
	got := cfg.Runtime()
	want := map[string]int{
		"task_poll_secs":          3,
		"task_save_secs":          5,
		"task_query_timeout_secs": 15,
		"http_timeout_secs":       30,
		"http_long_timeout_secs":  120,
	}
	for key, value := range want {
		if got[key] != value {
			t.Errorf("Runtime()[%q] = %v, want %d", key, got[key], value)
		}
	}

	t.Setenv("UI_TASK_POLL_SECS", "5")
	if cfg.Runtime()["task_poll_secs"] != 5 {
		t.Errorf("UI_TASK_POLL_SECS 覆盖后 = %v, want 5", cfg.Runtime()["task_poll_secs"])
	}
}
