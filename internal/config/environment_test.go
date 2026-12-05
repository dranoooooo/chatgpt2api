package config

import "testing"

// 设置页"环境变量"面板要能一眼分清三种状态：来自环境变量、走默认值、压根没设置。
func TestEnvironmentSources(t *testing.T) {
	t.Setenv("IMAGE_TMP_DIR", "")
	t.Setenv("IMAGE_POLL_EXTEND_SECS", "")
	t.Setenv("TELEGRAM_BOT_TOKEN", "")
	t.Setenv("PORT", "39307")

	cfg := &Config{Port: "39307", Image: ImageSettings{PollTimeoutSeconds: 180}}
	entries := map[string]EnvEntry{}
	for _, entry := range cfg.Environment() {
		entries[entry.Name] = entry
	}

	if entry := entries["PORT"]; entry.Source != "环境变量" || entry.Value != "39307" {
		t.Errorf("PORT = %+v, want 环境变量/39307", entry)
	}
	if entry := entries["IMAGE_POLL_TIMEOUT_SECS"]; entry.Source != "配置默认" || entry.Value != "180" {
		t.Errorf("IMAGE_POLL_TIMEOUT_SECS = %+v, want 配置默认/180", entry)
	}
	if entry := entries["IMAGE_POLL_EXTEND_SECS"]; entry.Source != "配置默认" || entry.Value != "90" {
		t.Errorf("IMAGE_POLL_EXTEND_SECS = %+v, want 配置默认/90", entry)
	}
	if entry := entries["IMAGE_TMP_DIR"]; entry.Source != "未设置" || entry.Value != "—" {
		t.Errorf("IMAGE_TMP_DIR = %+v, want 未设置/—", entry)
	}
	// 密钥类只回"是否已设置"，永远不回显内容。
	if entry := entries["TELEGRAM_BOT_TOKEN"]; entry.Source != "未设置" || entry.Value != "—" {
		t.Errorf("TELEGRAM_BOT_TOKEN = %+v, want 未设置/—", entry)
	}

	t.Setenv("TELEGRAM_BOT_TOKEN", "123456:secret")
	cfg = &Config{}
	for _, entry := range cfg.Environment() {
		if entry.Name == "TELEGRAM_BOT_TOKEN" {
			if entry.Source != "环境变量" || entry.Value != "已设置（不回显）" {
				t.Errorf("set secret = %+v", entry)
			}
		}
	}
}
