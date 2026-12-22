package service

import (
	"context"
	"time"

	"github.com/basketikun/chatgpt2api/internal/config"
)

type Scheduler struct {
	accounts *AccountService
	images   *ImageService
	uploads  *UploadService
	tasks    *TaskService
	logs     *LogService
	config   *config.Config
	backup   *AccountBackup
}

func NewScheduler(accounts *AccountService, images *ImageService, uploads *UploadService, tasks *TaskService, logs *LogService, config *config.Config, backup *AccountBackup) *Scheduler {
	return &Scheduler{accounts: accounts, images: images, uploads: uploads, tasks: tasks, logs: logs, config: config, backup: backup}
}
func (s *Scheduler) Run(ctx context.Context) {
	go s.refreshAccounts(ctx)
	go s.cleanupImages(ctx)
	go s.syncAccountBackup(ctx)
}

// syncAccountBackup 定时把有变更的账号全量回写到备份仓库；未配置备份时直接退出。
func (s *Scheduler) syncAccountBackup(ctx context.Context) {
	if s.backup == nil {
		return
	}
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		s.backup.SyncIfDirty(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
func (s *Scheduler) refreshAccounts(ctx context.Context) {
	ticker := time.NewTicker(time.Duration(s.config.Account.RefreshIntervalMinute) * time.Minute)
	defer ticker.Stop()
	for {
		s.accounts.RefreshScheduled(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
func (s *Scheduler) cleanupImages(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Minute)
	defer ticker.Stop()
	for {
		s.images.CleanupExpired(ctx)
		if s.uploads != nil {
			s.uploads.CleanupExpired(ctx)
		}
		s.images.Cleanup(ctx, int64(s.config.Image.MinFreeMB), false)
		s.tasks.CleanupExpired(ctx)
		s.logs.CleanupExpired(ctx, time.Now().AddDate(0, 0, -s.config.Image.RetentionDays))
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
