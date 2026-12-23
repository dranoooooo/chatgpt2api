package config

import (
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"gopkg.in/yaml.v3"
)

type Config struct {
	APIKey         string                `yaml:"api-key" json:"-"`
	DatabaseURL    string                `yaml:"-" json:"-"`
	BaseURL        string                `yaml:"base_url" json:"base_url"`
	Proxy          string                `yaml:"proxy" json:"proxy"`
	SystemPrompt   string                `yaml:"global_system_prompt" json:"global_system_prompt"`
	DefaultModel   string                `yaml:"default_upstream_model_name" json:"default_upstream_model_name"`
	ThinkingEffort string                `yaml:"default_thinking_effort" json:"default_thinking_effort"`
	ImageModelName string                `yaml:"image_model_name" json:"image_model_name"`
	Account        AccountSettings       `yaml:"account" json:"account"`
	Image          ImageSettings         `yaml:"image" json:"image"`
	ProxyRuntime   ProxyRuntime          `yaml:"proxy_runtime" json:"proxy_runtime"`
	Cache          CacheSettings         `yaml:"chat_completion_cache" json:"chat_completion_cache"`
	AccountBackup  AccountBackupSettings `yaml:"account_backup" json:"account_backup"`
	MaxUploadMB    int64                 `yaml:"max_upload_mb" json:"max_upload_mb"`
	Port           string                `yaml:"-" json:"-"`
	Bind           string                `yaml:"-" json:"-"`
	Version        string                `yaml:"-" json:"-"`
	path           string
	raw            map[string]any
	mu             sync.RWMutex
}

// 未配置对外生图模型名称时使用的名称
const defaultImageModelName = "gpt-image-2.6"

type AccountSettings struct {
	RefreshIntervalMinute int  `yaml:"refresh_interval_minute" json:"refresh_interval_minute"`
	AutoRemoveInvalid     bool `yaml:"auto_remove_invalid" json:"auto_remove_invalid"`
	RemoveConversation    bool `yaml:"remove_conversation_after_result" json:"remove_conversation_after_result"`
}

type ImageSettings struct {
	RetentionDays          int          `yaml:"retention_days" json:"retention_days"`
	PollTimeoutSeconds     int          `yaml:"poll_timeout_secs" json:"poll_timeout_secs"`
	PollIntervalSeconds    float64      `yaml:"poll_interval_secs" json:"poll_interval_secs"`
	PollInitialWaitSeconds float64      `yaml:"poll_initial_wait_secs" json:"poll_initial_wait_secs"`
	AccountConcurrency     int          `yaml:"account_concurrency" json:"account_concurrency"`
	AccountRetries         int          `yaml:"account_retries" json:"account_retries"`
	AccountDailyLimit      int          `yaml:"account_daily_limit" json:"account_daily_limit"`
	// AccountWaitSeconds 账号全在冷却/占满时，一张图最多排队等多久（秒）。等不到才报"账号都忙"。
	AccountWaitSeconds     int          `yaml:"account_wait_seconds" json:"account_wait_seconds"`
	CodexModel             string       `yaml:"codex_model" json:"codex_model"`
	CodexImageModel        string       `yaml:"codex_image_model" json:"codex_image_model"`
	MinFreeMB              int          `yaml:"min_free_mb" json:"min_free_mb"`
	Storage                ImageStorage `yaml:"storage" json:"storage"`
}

type ImageStorage struct {
	Enabled        bool   `yaml:"enabled" json:"enabled"`
	Mode           string `yaml:"mode" json:"mode"`
	WebDAVURL      string `yaml:"webdav_url" json:"webdav_url"`
	WebDAVUsername string `yaml:"webdav_username" json:"webdav_username"`
	WebDAVPassword string `yaml:"webdav_password" json:"-"`
	WebDAVRootPath string `yaml:"webdav_root_path" json:"webdav_root_path"`
	PublicBaseURL  string `yaml:"public_base_url" json:"public_base_url"`
}

type ProxyRuntime struct {
	Enabled          bool              `yaml:"enabled" json:"enabled"`
	EgressMode       string            `yaml:"egress_mode" json:"egress_mode"`
	ProxyURL         string            `yaml:"proxy_url" json:"proxy_url"`
	ResourceProxyURL string            `yaml:"resource_proxy_url" json:"resource_proxy_url"`
	Clearance        ClearanceSettings `yaml:"clearance" json:"clearance"`
}

type ClearanceSettings struct {
	Mode            string `yaml:"mode" json:"mode"`
	CFCookies       string `yaml:"cf_cookies" json:"-"`
	CFClearance     string `yaml:"cf_clearance" json:"-"`
	UserAgent       string `yaml:"user_agent" json:"user_agent"`
	FlareSolverrURL string `yaml:"flaresolverr_url" json:"flaresolverr_url"`
	TimeoutSeconds  int    `yaml:"timeout_sec" json:"timeout_sec"`
	RefreshInterval int    `yaml:"refresh_interval" json:"refresh_interval"`
}

// AccountBackupSettings 账号备份到私有仓库的配置；Repo 为空表示不备份。
type AccountBackupSettings struct {
	Repo  string `yaml:"repo" json:"repo"`
	Path  string `yaml:"path" json:"path"`
	Token string `yaml:"token" json:"-"`
}

type CacheSettings struct {
	Enabled                bool `yaml:"enabled" json:"enabled"`
	TTLSeconds             int  `yaml:"ttl_seconds" json:"ttl_seconds"`
	MaxEntries             int  `yaml:"max_entries" json:"max_entries"`
	StreamCache            bool `yaml:"stream_cache" json:"stream_cache"`
	NormalizeMessages      bool `yaml:"normalize_messages" json:"normalize_messages"`
	DropAdjacentDuplicates bool `yaml:"drop_adjacent_duplicates" json:"drop_adjacent_duplicates"`
	DropAssistantHistory   bool `yaml:"drop_assistant_history" json:"drop_assistant_history"`
}

func Load(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	cfg := &Config{DefaultModel: "auto", ThinkingEffort: "auto", MaxUploadMB: 50, Port: "3000", Version: "0.0.0", path: path, raw: map[string]any{}, Account: AccountSettings{RefreshIntervalMinute: 5, AutoRemoveInvalid: true}, Image: ImageSettings{AccountWaitSeconds: 60, RetentionDays: 30, PollTimeoutSeconds: 300, PollIntervalSeconds: 5, PollInitialWaitSeconds: 10, AccountConcurrency: 3, AccountRetries: 2, CodexModel: "gpt-6-luna", CodexImageModel: "gpt-image-2.6", MinFreeMB: 500, Storage: ImageStorage{Mode: "local", WebDAVRootPath: "chatgpt2api/images"}}, Cache: CacheSettings{Enabled: true, TTLSeconds: 60, MaxEntries: 256, StreamCache: true, NormalizeMessages: true, DropAdjacentDuplicates: true}}
	if len(data) > 0 {
		if err := yaml.Unmarshal(data, cfg); err != nil {
			return nil, err
		}
		if err := yaml.Unmarshal(data, &cfg.raw); err != nil {
			return nil, err
		}
	}
	if cfg.ImageModelName == "" {
		cfg.ImageModelName = defaultImageModelName
	}
	cfg.DatabaseURL = os.Getenv("DATABASE_URL")
	if cfg.DatabaseURL == "" {
		cfg.DatabaseURL = "sqlite:///" + filepath.Join("data", "chatgpt2api.db")
	}
	cfg.AccountBackup.Repo = strings.TrimSpace(os.Getenv("ACCOUNT_BACKUP_REPO"))
	cfg.AccountBackup.Path = strings.TrimSpace(os.Getenv("ACCOUNT_BACKUP_PATH"))
	cfg.AccountBackup.Token = strings.TrimSpace(os.Getenv("ACCOUNT_BACKUP_TOKEN"))
	if cfg.AccountBackup.Path == "" {
		cfg.AccountBackup.Path = "accounts.json"
	}
	if value := os.Getenv("CHATGPT2API_AUTH_KEY"); value != "" {
		cfg.APIKey = value
	}
	if value := os.Getenv("PORT"); value != "" {
		cfg.Port = value
	}
	// 监听地址。默认空 = 监听全部网卡(0.0.0.0)，与历史行为一致。
	// 需要收紧到回环时设 BIND_ADDR=127.0.0.1；端口仍由 PORT 决定，不要写进 BIND_ADDR。
	if value := strings.TrimSpace(os.Getenv("BIND_ADDR")); value != "" {
		if err := validateBind(value); err != nil {
			return nil, err
		}
		cfg.Bind = value
	}
	applyImageEnv(cfg)
	if data, err := os.ReadFile("VERSION"); err == nil && strings.TrimSpace(string(data)) != "" {
		cfg.Version = strings.TrimSpace(string(data))
	}
	if cfg.APIKey == "" {
		return nil, errors.New("请先在 config.yaml 或 CHATGPT2API_AUTH_KEY 中设置管理员密钥")
	}
	return cfg, nil
}

// EnvEntry 设置页"环境变量"面板的一行。
// key 非空表示这一项同时是 config 字段，可以在面板里直接改（保存只影响本次运行）；
// key 为空表示只能通过平台环境变量设置，面板只展示。
type EnvEntry struct {
	Name   string `json:"name"`
	Group  string `json:"group"`
	Value  string `json:"value"`
	Source string `json:"source"`
	Note   string `json:"note"`
	Key    string `json:"key"`
	Kind   string `json:"kind"`
	Unit   string `json:"unit"`
	EnvSet bool   `json:"env_set"`
}

// Environment 汇总每个配置项当前的来源与生效值，供设置页只读或就地修改。
// 这台机器根目录可能只读，写 config.yaml 不一定成功；因此面板保存只承诺"本次运行生效"，
// 重启后仍以环境变量为准。密钥类只显示是否已设置，永不回显内容。
// Runtime 暴露给前端的运行参数。节奏、节流与超时都在这里读环境变量，
// 前端不再写死具体秒数：改平台变量重启即可生效，代码里只保留兜底默认值。
func (c *Config) Runtime() map[string]any {
	return map[string]any{
		"task_poll_secs":          EnvInt("UI_TASK_POLL_SECS", 3),
		"task_save_secs":          EnvInt("UI_TASK_SAVE_SECS", 5),
		"http_timeout_secs":       EnvInt("UI_HTTP_TIMEOUT_SECS", 30),
		"http_long_timeout_secs":  EnvInt("UI_HTTP_LONG_TIMEOUT_SECS", 120),
		"task_query_timeout_secs": EnvInt("UI_TASK_QUERY_TIMEOUT_SECS", 15),
	}
}

func (c *Config) Environment() []EnvEntry {
	lookup := func(name string) (string, bool) {
		value := strings.TrimSpace(os.Getenv(name))
		return value, value != ""
	}
	entries := make([]EnvEntry, 0, 27)
	item := func(group, name, note, fallback, key, kind, unit string, secret bool) {
		entry := EnvEntry{Name: name, Group: group, Note: note, Key: key, Kind: kind, Unit: unit, Source: "配置默认"}
		value, ok := lookup(name)
		entry.EnvSet = ok
		switch {
		case secret:
			// 密钥类只回是否已设置，值本身永远不出服务端。
			entry.Value = "—"
			entry.Source = "未设置"
			if ok {
				entry.Value = "已设置（不回显）"
				entry.Source = "环境变量"
			}
		case key != "":
			// 能在面板里改的项，值一律取运行中的真实值，再标出它的来源：
			// 和环境变量一致 = 环境变量；被面板改过 = 面板已改（重启会被环境变量覆盖）。
			entry.Value = fallback
			switch {
			case ok && value == fallback:
				entry.Source = "环境变量"
			case ok:
				entry.Source = "面板已改"
			default:
				entry.Source = "配置默认"
			}
		case ok:
			entry.Value = value
			entry.Source = "环境变量"
		case strings.TrimSpace(fallback) == "":
			// 既没有环境变量、也没有任何兜底值，直接标成未设置，别留空白让人以为坏了。
			entry.Source = "未设置"
			entry.Value = "—"
		default:
			entry.Value = fallback
		}
		entries = append(entries, entry)
	}
	number := func(value int) string { return strconv.Itoa(value) }
	decimal := func(value float64) string { return strconv.FormatFloat(value, 'f', -1, 64) }
	toggle := func(value bool) string {
		if value {
			return "开启"
		}
		return "关闭"
	}

	item("运行环境", "CHATGPT2API_AUTH_KEY", "管理员登录和 API 调用共用的密钥，必填。面板改不了，只能在平台环境变量里设置。", "", "", "", "", true)
	item("运行环境", "PORT", "服务监听端口，容器里由平台注入，默认 3000。改这里无效，只能改平台变量。", c.Port, "", "", "", false)
	item("运行环境", "BIND_ADDR", "监听地址。留空表示监听全部网卡；只想本机访问时填 127.0.0.1。只能改平台变量。", defaultString(c.Bind, "0.0.0.0（全部网卡）"), "", "", "", false)
	item("运行环境", "DATABASE_URL", "数据库连接串，默认 sqlite。换 Postgres 时改这里；只能改平台变量。", c.DatabaseURL, "", "", "", false)

	item("图片生成", "IMAGE_TMP_DIR", "生成图片的落盘目录；不设则用系统临时目录。容器重建会丢，长期归档靠 Telegram 或图床。只能改平台变量。", "", "", "", "", false)
	item("图片生成", "IMAGE_RETENTION_DAYS", "本地图片保留天数，超过由清理任务删除，默认 30 天。", number(c.Image.RetentionDays), "image_retention_days", "number", "天", false)
	item("图片生成", "IMAGE_POLL_TIMEOUT_SECS", "单轮等待上游出图的上限，默认 180 秒。免费账号单张通常 20–35 秒，出图排队时建议调到 300。", number(c.Image.PollTimeoutSeconds), "image_poll_timeout_secs", "number", "秒", false)
	item("图片生成", "IMAGE_POLL_INITIAL_WAIT_SECS", "提交后先等多久才开始轮询，默认 5 秒。上游高峰时调大到 10 秒可少发无效请求。", decimal(c.Image.PollInitialWaitSeconds), "image_poll_initial_wait_secs", "number", "秒", false)
	item("图片生成", "IMAGE_POLL_INTERVAL_SECS", "两次轮询之间的间隔，默认 3 秒。越小越及时，但对上游请求越多。", decimal(c.Image.PollIntervalSeconds), "image_poll_interval_secs", "number", "秒", false)
	item("图片生成", "IMAGE_ACCOUNT_CONCURRENCY", "单个账号同时进行的图片任务上限，默认 3。账号少、额度紧时设 1，避免同一账号被压多张。", number(c.Image.AccountConcurrency), "image_account_concurrency", "number", "个", false)
	item("图片生成", "IMAGE_ACCOUNT_WAIT_SECONDS", "账号都在冷却或占满时，一张图最多排队等多久，默认 60 秒；等不到才报“账号都忙”。高峰想少失败就调大。", number(c.Image.AccountWaitSeconds), "image_account_wait_seconds", "number", "秒", false)
	item("图片生成", "IMAGE_ACCOUNT_RETRIES", "失败后换号重试的次数，默认 1；设 0 表示失败即返回、不再换号。", number(c.Image.AccountRetries), "image_account_retries", "number", "次", false)
	item("界面与请求", "UI_TASK_POLL_SECS", "生图任务轮询间隔，默认 3 秒。调小更跟手但请求更多；调大更省流量。只能改平台变量。", number(EnvInt("UI_TASK_POLL_SECS", 3)), "", "", "", false)
	item("界面与请求", "UI_TASK_SAVE_SECS", "生图进度落库节流，默认 5 秒一次；任务收尾和离开会话时仍会立即落库。只能改平台变量。", number(EnvInt("UI_TASK_SAVE_SECS", 5)), "", "", "", false)
	item("界面与请求", "UI_TASK_QUERY_TIMEOUT_SECS", "查询任务状态的请求超时，默认 15 秒。只能改平台变量。", number(EnvInt("UI_TASK_QUERY_TIMEOUT_SECS", 15)), "", "", "", false)
	item("界面与请求", "UI_HTTP_TIMEOUT_SECS", "普通查询与保存的请求超时，默认 30 秒。只能改平台变量。", number(EnvInt("UI_HTTP_TIMEOUT_SECS", 30)), "", "", "", false)
	item("界面与请求", "UI_HTTP_LONG_TIMEOUT_SECS", "生图提交、上传等长请求的超时，默认 120 秒。只能改平台变量。", number(EnvInt("UI_HTTP_LONG_TIMEOUT_SECS", 120)), "", "", "", false)
	item("图片生成", "REMOVE_CONVERSATION_AFTER_RESULT", "出图后是否删除上游会话，默认关闭。开启可少占上游资源，但出问题时不方便回看对话。", toggle(c.Account.RemoveConversation), "remove_conversation_after_result", "toggle", "", false)

	item("账号备份", "ACCOUNT_BACKUP_REPO", "存账号备份的私有仓库，格式 owner/repo；不设则不备份。只能改平台变量。", defaultString(c.AccountBackup.Repo, ""), "", "", "", false)
	item("账号备份", "ACCOUNT_BACKUP_PATH", "备份文件在仓库里的路径，默认 accounts.json。只能改平台变量。", defaultString(c.AccountBackup.Path, "accounts.json"), "", "", "", false)
	item("账号备份", "ACCOUNT_BACKUP_TOKEN", "写入备份仓库用的 token，需要该仓库的写权限。", "", "", "", "", true)

	item("Telegram 归档", "TELEGRAM_BOT_TOKEN", "BotFather 给的机器人 token；填了才会把生成图推到 Telegram。", "", "", "", "", true)
	item("Telegram 归档", "TELEGRAM_CHAT_ID", "接收图片的频道或群 chat id，形如 -1001234567890 或 @channelname。", "", "", "", "", true)
	item("Telegram 归档", "TELEGRAM_SEND_AS", "推送方式：photo 按图片发（会被压缩），document 按原文件发（不压缩，更清楚）。只能改平台变量。", defaultString(c.telegramSendAs(), "photo"), "", "", "", false)
	item("Telegram 归档", "TELEGRAM_CAPTION", "图片说明文字；留空则推送时不带说明。只能改平台变量。", defaultString(strings.TrimSpace(os.Getenv("TELEGRAM_CAPTION")), "（空）"), "", "", "", false)
	item("Telegram 归档", "TELEGRAM_API_BASE", "Telegram API 地址，默认 https://api.telegram.org；直连不稳时换成反代地址。只能改平台变量。", defaultString(strings.TrimSpace(os.Getenv("TELEGRAM_API_BASE")), "https://api.telegram.org"), "", "", "", false)
	return entries
}

func defaultString(value string, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return value
}

func (c *Config) telegramSendAs() string {
	value := strings.ToLower(strings.TrimSpace(os.Getenv("TELEGRAM_SEND_AS")))
	if value == "" {
		return "未设置（按 photo 发送）"
	}
	return value
}

// validateBind 只接受裸的监听地址（IP 或主机名），端口必须通过 PORT 配置。
// 否则 net.JoinHostPort 会把 "127.0.0.1:8080" 当成主机名，启动时只报难以理解的解析错误。
func envInt(name string, current int) int {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		if parsed, err := strconv.Atoi(value); err == nil && parsed >= 0 {
			return parsed
		}
	}
	return current
}

func envFloat(name string, current float64) float64 {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		if parsed, err := strconv.ParseFloat(value, 64); err == nil && parsed >= 0 {
			return parsed
		}
	}
	return current
}

func envBool(name string, current bool) bool {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		if parsed, err := strconv.ParseBool(value); err == nil {
			return parsed
		}
	}
	return current
}

// applyImageEnv 用平台环境变量覆盖图片相关设置：容器的根目录通常只读，
// config.yaml 改不了，这类部署只能靠环境变量调参。
func applyImageEnv(cfg *Config) {
	cfg.Image.RetentionDays = envInt("IMAGE_RETENTION_DAYS", cfg.Image.RetentionDays)
	cfg.Image.PollTimeoutSeconds = envInt("IMAGE_POLL_TIMEOUT_SECS", cfg.Image.PollTimeoutSeconds)
	cfg.Image.PollIntervalSeconds = envFloat("IMAGE_POLL_INTERVAL_SECS", cfg.Image.PollIntervalSeconds)
	cfg.Image.PollInitialWaitSeconds = envFloat("IMAGE_POLL_INITIAL_WAIT_SECS", cfg.Image.PollInitialWaitSeconds)
	cfg.Image.AccountConcurrency = envInt("IMAGE_ACCOUNT_CONCURRENCY", cfg.Image.AccountConcurrency)
	cfg.Image.AccountRetries = envInt("IMAGE_ACCOUNT_RETRIES", cfg.Image.AccountRetries)
	cfg.Image.AccountDailyLimit = envInt("IMAGE_ACCOUNT_DAILY_LIMIT", cfg.Image.AccountDailyLimit)
	cfg.Image.AccountWaitSeconds = envInt("IMAGE_ACCOUNT_WAIT_SECONDS", cfg.Image.AccountWaitSeconds)
	cfg.Image.MinFreeMB = envInt("IMAGE_MIN_FREE_MB", cfg.Image.MinFreeMB)
	cfg.Account.RemoveConversation = envBool("REMOVE_CONVERSATION_AFTER_RESULT", cfg.Account.RemoveConversation)
}

func validateBind(value string) error {
	if _, err := netip.ParseAddr(value); err == nil {
		return nil
	}
	if strings.ContainsAny(value, ":/[]") {
		return fmt.Errorf("BIND_ADDR 只填写监听地址（IP 或主机名），不要包含端口或方括号；端口请用 PORT 配置：%q", value)
	}
	if strings.ContainsAny(value, " \t\r\n%") {
		return fmt.Errorf("BIND_ADDR 不是合法的监听地址：%q", value)
	}
	return nil
}

func (c *Config) Public() map[string]any {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.publicLocked()
}

func (c *Config) Update(values map[string]any) (map[string]any, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	// 以当前运行值重建 image / account 两棵子树。
	// 直接复用 c.raw 里的旧值有个坑：配置文件缺失（首次部署、只读文件系统）时
	// raw 里根本没有 image/account，于是回读时只有本次提交的键，其余字段被清零。
	image := structMap(c.Image)
	account := structMap(c.Account)
	imageFields := map[string]string{"image_retention_days": "retention_days", "image_poll_timeout_secs": "poll_timeout_secs", "image_poll_interval_secs": "poll_interval_secs", "image_poll_initial_wait_secs": "poll_initial_wait_secs", "image_account_concurrency": "account_concurrency", "image_account_retries": "account_retries", "image_account_daily_limit": "account_daily_limit", "image_account_wait_seconds": "account_wait_seconds", "image_codex_model": "codex_model", "image_codex_image_model": "codex_image_model", "image_min_free_mb": "min_free_mb"}
	accountFields := map[string]string{"refresh_account_interval_minute": "refresh_interval_minute", "auto_remove_invalid_accounts": "auto_remove_invalid", "remove_conversation_after_result": "remove_conversation_after_result"}
	for field, key := range imageFields {
		if value, ok := values[field]; ok {
			image[key] = value
			delete(values, field)
		}
	}
	for field, key := range accountFields {
		if value, ok := values[field]; ok {
			account[key] = value
			delete(values, field)
		}
	}
	if value, ok := values["image_storage"]; ok {
		if storage, ok := value.(map[string]any); ok {
			previous, _ := image["storage"].(map[string]any)
			if storage["webdav_password"] == nil || storage["webdav_password"] == "" {
				storage["webdav_password"] = previous["webdav_password"]
			}
			delete(storage, "has_webdav_password")
		}
		image["storage"] = value
		delete(values, "image_storage")
	}
	c.raw["image"], c.raw["account"] = image, account
	for key, value := range values {
		if key != "api-key" {
			if key == "proxy_runtime" {
				value = preserveClearance(c.raw[key], value)
			}
			c.raw[key] = value
		}
	}
	data, err := yaml.Marshal(c.raw)
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(c.path, data, 0600); err != nil {
		// 只读文件系统（如免费托管）下无法回写 config.yaml；仍保留本次内存运行值。
	}
	// 回读时以当前值为初值，只覆盖配置文件里确实出现的字段；
	// 否则缺省键会被 yaml 解成零值，把内存里的设置冲掉。
	current := Config{
		BaseURL:        c.BaseURL,
		Proxy:          c.Proxy,
		SystemPrompt:   c.SystemPrompt,
		DefaultModel:   c.DefaultModel,
		ThinkingEffort: c.ThinkingEffort,
		ImageModelName: c.ImageModelName,
		Account:        c.Account,
		Image:          c.Image,
		ProxyRuntime:   c.ProxyRuntime,
		Cache:          c.Cache,
		MaxUploadMB:    c.MaxUploadMB,
	}
	if err := yaml.Unmarshal(data, &current); err != nil {
		return nil, err
	}
	c.Proxy, c.BaseURL, c.SystemPrompt, c.DefaultModel, c.ThinkingEffort, c.Account, c.Image, c.ProxyRuntime, c.Cache = current.Proxy, current.BaseURL, current.SystemPrompt, current.DefaultModel, current.ThinkingEffort, current.Account, current.Image, current.ProxyRuntime, current.Cache
	c.ImageModelName = current.ImageModelName
	if current.MaxUploadMB > 0 {
		c.MaxUploadMB = current.MaxUploadMB
	}
	if c.ImageModelName == "" {
		c.ImageModelName = defaultImageModelName
	}
	return c.publicLocked(), nil
}

func (c *Config) publicLocked() map[string]any {
	result := publicCopy(c.raw)
	delete(result, "image")
	delete(result, "account")
	result["image_model_name"] = c.ImageModelName
	result["image_retention_days"] = c.Image.RetentionDays
	result["image_poll_timeout_secs"] = c.Image.PollTimeoutSeconds
	result["image_poll_interval_secs"] = c.Image.PollIntervalSeconds
	result["image_poll_initial_wait_secs"] = c.Image.PollInitialWaitSeconds
	result["image_account_concurrency"] = c.Image.AccountConcurrency
	result["image_account_retries"] = c.Image.AccountRetries
	result["image_account_daily_limit"] = c.Image.AccountDailyLimit
	result["image_account_wait_seconds"] = c.Image.AccountWaitSeconds
	result["image_codex_model"] = c.Image.CodexModel
	result["image_codex_image_model"] = c.Image.CodexImageModel
	result["image_min_free_mb"] = c.Image.MinFreeMB
	result["refresh_account_interval_minute"] = c.Account.RefreshIntervalMinute
	result["auto_remove_invalid_accounts"] = c.Account.AutoRemoveInvalid
	result["remove_conversation_after_result"] = c.Account.RemoveConversation
	storage := map[string]any{}
	data, _ := yaml.Marshal(c.Image.Storage)
	yaml.Unmarshal(data, &storage)
	storage["has_webdav_password"] = c.Image.Storage.WebDAVPassword != ""
	delete(storage, "webdav_password")
	result["image_storage"] = storage
	maskSecrets(result)
	return result
}
func publicCopy(values map[string]any) map[string]any {
	data, _ := yaml.Marshal(values)
	result := map[string]any{}
	yaml.Unmarshal(data, &result)
	delete(result, "api-key")
	return result
}
func maskSecrets(values map[string]any) {
	if runtime, ok := values["proxy_runtime"].(map[string]any); ok {
		if clearance, ok := runtime["clearance"].(map[string]any); ok {
			cookies, _ := clearance["cf_cookies"].(string)
			token, _ := clearance["cf_clearance"].(string)
			clearance["has_cf_cookies"] = cookies != ""
			clearance["has_cf_clearance"] = token != ""
			delete(clearance, "cf_cookies")
			delete(clearance, "cf_clearance")
		}
	}
}
func preserveClearance(current any, incoming any) any {
	next, ok := incoming.(map[string]any)
	if !ok {
		return incoming
	}
	previous, _ := current.(map[string]any)
	previousClearance, _ := previous["clearance"].(map[string]any)
	clearance, _ := next["clearance"].(map[string]any)
	if clearance == nil {
		return incoming
	}
	if clearance["has_cf_cookies"] == true && clearance["cf_cookies"] == nil {
		clearance["cf_cookies"] = previousClearance["cf_cookies"]
	}
	if clearance["has_cf_clearance"] == true && clearance["cf_clearance"] == nil {
		clearance["cf_clearance"] = previousClearance["cf_clearance"]
	}
	delete(clearance, "has_cf_cookies")
	delete(clearance, "has_cf_clearance")
	return next
}

// EnvInt 读取运行期可调的整型环境变量：值有效且 >=0 才生效，否则用 fallback。
// 处理一次性任务的长耗时参数（延长等待、容错次数）走这里，避免写死在代码里。
func EnvInt(name string, fallback int) int { return envInt(name, fallback) }

// structMap 把任意结构体转成 map，用于"以运行值重建配置子树"，避免依赖 raw 里是否残留旧键。
func structMap(value any) map[string]any {
	result := map[string]any{}
	data, err := yaml.Marshal(value)
	if err != nil {
		return result
	}
	_ = yaml.Unmarshal(data, &result)
	return result
}
