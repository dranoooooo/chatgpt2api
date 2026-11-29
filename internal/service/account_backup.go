package service

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/basketikun/chatgpt2api/internal/config"
	"github.com/basketikun/chatgpt2api/internal/repository"
)

var errBackupNotFound = errors.New("backup file not found")

// backupHTTPClient 给备份 API 加超时，避免免费档低 CPU 下请求挂住。
var backupHTTPClient = &http.Client{Timeout: 15 * time.Second}

// backupAccount 是备份文件里的账号结构，只保留恢复账号所需字段，
// 不包含自增 ID 和运行态的并发占用计数。
type backupAccount struct {
	AccessToken   string  `json:"access_token"`
	RefreshToken  string  `json:"refresh_token"`
	IDToken       string  `json:"id_token"`
	Email         *string `json:"email,omitempty"`
	UserID        *string `json:"user_id,omitempty"`
	AccountID     string  `json:"account_id"`
	Type          string  `json:"type"`
	IsCodex       bool    `json:"is_codex"`
	Status        string  `json:"status"`
	Quota         int     `json:"quota"`
	Proxy         string  `json:"proxy"`
	Remaining     int     `json:"remaining"`
	ResetAfter    *string `json:"reset_after,omitempty"`
	Success       int     `json:"success"`
	Fail          int     `json:"fail"`
	LastUsedAt    *string `json:"last_used_at,omitempty"`
	LastRefreshAt *string `json:"last_refresh_at,omitempty"`
	LastError     *string `json:"last_error,omitempty"`
	CreatedAt     string  `json:"created_at"`
}

func toBackupAccount(item repository.Account) backupAccount {
	return backupAccount{
		AccessToken:   item.AccessToken,
		RefreshToken:  item.RefreshToken,
		IDToken:       item.IDToken,
		Email:         item.Email,
		UserID:        item.UserID,
		AccountID:     item.AccountID,
		Type:          item.Type,
		IsCodex:       item.IsCodex,
		Status:        item.Status,
		Quota:         item.Quota,
		Proxy:         item.Proxy,
		Remaining:     item.Remaining,
		ResetAfter:    item.ResetAfter,
		Success:       item.Success,
		Fail:          item.Fail,
		LastUsedAt:    item.LastUsedAt,
		LastRefreshAt: item.LastRefreshAt,
		LastError:     item.LastError,
		CreatedAt:     item.CreatedAt,
	}
}

func (item backupAccount) toAccount() repository.Account {
	return repository.Account{
		AccessToken:   item.AccessToken,
		RefreshToken:  item.RefreshToken,
		IDToken:       item.IDToken,
		Email:         item.Email,
		UserID:        item.UserID,
		AccountID:     item.AccountID,
		Type:          item.Type,
		IsCodex:       item.IsCodex,
		Status:        item.Status,
		Quota:         item.Quota,
		Proxy:         item.Proxy,
		Remaining:     item.Remaining,
		ResetAfter:    item.ResetAfter,
		Success:       item.Success,
		Fail:          item.Fail,
		LastUsedAt:    item.LastUsedAt,
		LastRefreshAt: item.LastRefreshAt,
		LastError:     item.LastError,
		CreatedAt:     item.CreatedAt,
	}
}

func backupAccountsToRepos(items []backupAccount) []repository.Account {
	result := make([]repository.Account, 0, len(items))
	for _, item := range items {
		result = append(result, item.toAccount())
	}
	return result
}

type githubContentResponse struct {
	SHA      string `json:"sha"`
	Content  string `json:"content"`
	Encoding string `json:"encoding"`
}

type githubBackupClient struct {
	repo  string
	path  string
	token string
}

func (c *githubBackupClient) url() string {
	return "https://api.github.com/repos/" + c.repo + "/contents/" + c.path
}

func (c *githubBackupClient) fetchContent(ctx context.Context) (*githubContentResponse, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.url(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/vnd.github+json")
	resp, err := backupHTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, errBackupNotFound
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("github backup GET 状态码 %d", resp.StatusCode)
	}
	var content githubContentResponse
	if err := json.NewDecoder(resp.Body).Decode(&content); err != nil {
		return nil, err
	}
	return &content, nil
}

func (c *githubBackupClient) fetchAccounts(ctx context.Context) ([]repository.Account, error) {
	content, err := c.fetchContent(ctx)
	if errors.Is(err, errBackupNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(content.Content))
	if err != nil {
		return nil, err
	}
	var items []backupAccount
	if err := json.Unmarshal(raw, &items); err == nil {
		return backupAccountsToRepos(items), nil
	}
	var wrapper struct {
		Items []backupAccount `json:"items"`
	}
	if err := json.Unmarshal(raw, &wrapper); err != nil {
		return nil, err
	}
	return backupAccountsToRepos(wrapper.Items), nil
}

func (c *githubBackupClient) uploadAccounts(ctx context.Context, accounts []repository.Account) error {
	items := make([]backupAccount, 0, len(accounts))
	for _, account := range accounts {
		items = append(items, toBackupAccount(account))
	}
	payload, err := json.MarshalIndent(items, "", "  ")
	if err != nil {
		return err
	}
	sha := ""
	if content, err := c.fetchContent(ctx); err == nil {
		sha = content.SHA
	} else if !errors.Is(err, errBackupNotFound) {
		return err
	}
	body := map[string]any{
		"message": "sync account backup",
		"content": base64.StdEncoding.EncodeToString(payload),
	}
	if sha != "" {
		body["sha"] = sha
	}
	bodyBytes, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, c.url(), strings.NewReader(string(bodyBytes)))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("Content-Type", "application/json")
	resp, err := backupHTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("github backup PUT 状态码 %d", resp.StatusCode)
	}
	return nil
}

// AccountBackup 在本地 SQLite 之外，把账号凭证快照备份到私有 GitHub 仓库。
// 未配置环境变量时返回 nil，所有方法调用都安全跳过。
type AccountBackup struct {
	repo   *repository.Repository
	client *githubBackupClient
	mu     sync.Mutex
	dirty  bool
}

func NewAccountBackup(repo *repository.Repository, cfg *config.Config) *AccountBackup {
	if cfg == nil || strings.TrimSpace(cfg.AccountBackup.Repo) == "" || strings.TrimSpace(cfg.AccountBackup.Token) == "" {
		return nil
	}
	path := strings.TrimSpace(cfg.AccountBackup.Path)
	if path == "" {
		path = "accounts.json"
	}
	return &AccountBackup{
		repo: repo,
		client: &githubBackupClient{
			repo:  strings.TrimSpace(cfg.AccountBackup.Repo),
			path:  path,
			token: strings.TrimSpace(cfg.AccountBackup.Token),
		},
	}
}

// MarkDirty 标记账号数据已变更，等待后台定时回写。
func (b *AccountBackup) MarkDirty() {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.dirty = true
	b.mu.Unlock()
}

// LoadRemote 启动时从备份仓库导入账号；本地已有账号时不覆盖。
func (b *AccountBackup) LoadRemote(ctx context.Context) {
	if b == nil {
		return
	}
	accounts, err := b.client.fetchAccounts(ctx)
	if err != nil {
		log.Printf("[account-backup] 拉取备份失败: %v", err)
		return
	}
	if len(accounts) == 0 {
		return
	}
	existing, err := b.repo.Accounts(ctx)
	if err != nil {
		log.Printf("[account-backup] 查询本地账号失败: %v", err)
		return
	}
	if len(existing) > 0 {
		return
	}
	if _, _, err := b.repo.SaveAccounts(ctx, accounts); err != nil {
		log.Printf("[account-backup] 导入备份账号失败: %v", err)
		return
	}
	log.Printf("[account-backup] 已从备份导入 %d 个账号", len(accounts))
}

// SyncIfDirty 有未回写的变更时，把全量账号上传到备份仓库。
func (b *AccountBackup) SyncIfDirty(ctx context.Context) {
	if b == nil {
		return
	}
	b.mu.Lock()
	dirty := b.dirty
	b.mu.Unlock()
	if !dirty {
		return
	}
	accounts, err := b.repo.Accounts(ctx)
	if err != nil {
		log.Printf("[account-backup] 回写前查询账号失败: %v", err)
		return
	}
	// 本地为空时不覆盖远程备份，避免临时故障或误清空把仓库里的账号快照抹掉。
	if len(accounts) == 0 {
		b.mu.Lock()
		b.dirty = false
		b.mu.Unlock()
		return
	}
	if err := b.client.uploadAccounts(ctx, accounts); err != nil {
		log.Printf("[account-backup] 回写账号备份失败: %v", err)
		return
	}
	b.mu.Lock()
	b.dirty = false
	b.mu.Unlock()
}
//（注：内容由AI生成）
