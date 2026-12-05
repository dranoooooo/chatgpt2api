package service

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strconv"
	"sync"
	"time"

	"github.com/basketikun/chatgpt2api/internal/config"
	"github.com/basketikun/chatgpt2api/internal/repository"
)

const maxActiveTasks = 20

var ErrTooManyTasks = errors.New("进行中的任务太多了，请等一部分完成后再提交")

type TaskService struct {
	repo   *repository.Repository
	ai     *AIService
	config *config.Config

	cleanupMu   sync.Mutex
	lastCleanup time.Time
}

func NewTaskService(repo *repository.Repository, ai *AIService, config *config.Config) *TaskService {
	return &TaskService{repo: repo, ai: ai, config: config}
}

func (s *TaskService) List(ctx context.Context, ownerID string, ids []int64, types []string) ([]repository.Task, []int64, error) {
	// 清理按分钟节流：前端每秒轮询一次，不能每次都跑一遍过期删除。
	// 清理失败也不该让读接口报错，记一条日志继续返回数据。
	if s.cleanupDue() {
		if err := s.CleanupExpired(ctx); err != nil {
			log.Printf("[task] 过期任务清理失败: %v", err)
		}
	}
	items, err := s.repo.Tasks(ctx, ownerID, ids, types)
	if err != nil {
		return nil, nil, err
	}
	found := map[int64]bool{}
	for _, item := range items {
		found[item.ID] = true
	}
	missing := []int64{}
	for _, id := range ids {
		if !found[id] {
			missing = append(missing, id)
		}
	}
	return items, missing, nil
}

func (s *TaskService) SubmitImage(ctx context.Context, identity Identity, request ImageRequest, historyID *int64, turnID *int64, kind string) (repository.Task, error) {
	if request.Model == "" || request.Model == "auto" {
		request.Model = s.config.ImageModelName
	}
	staleCutoff := time.Now().UTC().Add(-time.Duration((s.config.Image.PollTimeoutSeconds+config.EnvInt("IMAGE_POLL_EXTEND_SECS", 90))*2) * time.Second)
	_ = s.repo.FailStaleActiveTasks(ctx, staleCutoff, "生图任务长时间无更新，已中断")
	active, err := s.repo.CountActiveTasks(ctx, identity.ID)
	if err != nil {
		return repository.Task{}, err
	}
	if active >= maxActiveTasks {
		return repository.Task{}, ErrTooManyTasks
	}
	if s.config.BaseURL != "" {
		request.BaseURL = s.config.BaseURL
	}
	taskTitle := title(request.Prompt)
	if historyID != nil {
		if history, err := s.repo.Task(ctx, identity.ID, *historyID); err == nil {
			taskTitle = history.Title
		}
	}
	now := time.Now().UTC()
	item := repository.Task{OwnerID: identity.ID, HistoryID: historyID, TurnID: turnID, Title: taskTitle, Type: kind, Status: "queued", Prompt: request.Prompt, Model: request.Model, Size: request.Size, Quality: request.Quality, OutputCount: request.Count, BaseURL: request.BaseURL, CreatedAt: now, UpdatedAt: now}
	item, err = s.repo.SaveTask(ctx, item)
	if err != nil {
		return item, err
	}
	if item.HistoryID == nil {
		item.HistoryID = &item.ID
	}
	if item.TurnID == nil {
		item.TurnID = &item.ID
	}
	item, err = s.repo.SaveTask(ctx, item)
	if err == nil {
		go s.runImage(identity, item, request)
	}
	return item, err
}

func (s *TaskService) runImage(identity Identity, task repository.Task, request ImageRequest) {
	// 数据库写入用独立的 context：整单超时后 runCtx 会被取消，不能拿它写库。
	dbCtx := context.Background()
	var mu sync.Mutex
	snapshot := func() repository.Task {
		mu.Lock()
		defer mu.Unlock()
		return task
	}
	defer func() {
		if value := recover(); value != nil {
			now := time.Now().UTC()
			mu.Lock()
			task.Status, task.Error, task.Progress, task.EndedAt, task.UpdatedAt = "error", fmt.Sprintf("生成过程异常，请重试：%v", value), "", &now, now
			item := task
			mu.Unlock()
			s.repo.SaveTask(dbCtx, item)
			log.Printf("[task] 生图任务 panic: %v", value)
		}
	}()

	// 整单超时按"每次尝试的预算 × 尝试次数"算：单次预算 = 轮询超时 + 90 秒延长等待。
	// 这样既不会把只是慢的上游判死，也不会让挂住的任务无限占着账号。
	budget := time.Duration(max(1, s.config.Image.PollTimeoutSeconds)+max(0, config.EnvInt("IMAGE_POLL_EXTEND_SECS", 90))) * time.Second
	timeout := budget*time.Duration(max(0, s.config.Image.AccountRetries)+1) + 2*time.Minute
	if timeout < 8*time.Minute {
		timeout = 8 * time.Minute
	}
	if timeout > 25*time.Minute {
		timeout = 25 * time.Minute
	}
	runCtx, cancel := context.WithTimeout(dbCtx, timeout)
	defer cancel()

	now := time.Now().UTC()
	mu.Lock()
	task.Status, task.Progress, task.StartedAt, task.UpdatedAt = "running", "正在排队", &now, now
	mu.Unlock()
	s.repo.SaveTask(dbCtx, snapshot())
	started := time.Now()
	callLog := s.ai.logs.NewCallLog(identity, map[string]string{"image_generation": "/api/tasks/image-generation", "image_edit": "/api/tasks/image-edit"}[task.Type], task.Model, task.Type+" ", task.Prompt, started)
	// 多张图是并行生成的，进度回调用锁保护共享的任务状态，避免并发写出现跳回旧文案。
	// 同时记下最后停留的阶段：出错时能直接看出是卡在选账号、提交、等出图还是下载。
	stage := "正在排队"
	request.Progress = func(value string) {
		mu.Lock()
		stage = value
		task.Progress = value
		task.UpdatedAt = time.Now().UTC()
		item := task
		mu.Unlock()
		s.repo.SaveTask(dbCtx, item)
	}
	results, err := s.ai.Images(runCtx, request, callLog)
	ended := time.Now().UTC()
	duration := int(time.Since(started).Milliseconds())
	mu.Lock()
	task.EndedAt, task.UpdatedAt, task.DurationMS = &ended, ended, &duration
	mu.Unlock()
	if err != nil {
		message := err.Error()
		// 带上失败时停留的阶段和错误码，下次再有"成功率下降"能直接看出是哪一环出的问题。
		var imageErr *ImageError
		if errors.As(err, &imageErr) {
			if imageErr.Code != "" {
				message = fmt.Sprintf("%s（%s）", message, imageErr.Code)
			}
		}
		message = fmt.Sprintf("在「%s」阶段失败：%s", stage, message)
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			message = fmt.Sprintf("生成超时（超过 %d 秒），停在「%s」：%s", int(timeout.Seconds()), stage, err.Error())
		}
		mu.Lock()
		if imageErr != nil {
			task.ConversationID = imageErr.ConversationID
			task.AccountEmail = imageErr.AccountEmail
		}
		task.Status, task.Error, task.Progress = "error", message, ""
		mu.Unlock()
		s.repo.SaveTask(dbCtx, snapshot())
		return
	}
	// 部分成功：成功的张数照常写入结果，失败张只记为错误说明，不再让整批变红。
	output := make([]repository.TaskResult, 0, len(results))
	failures := make([]string, 0, len(results))
	for _, result := range results {
		if result.URL == "" {
			if result.Error != "" {
				failures = append(failures, result.Error)
			}
			continue
		}
		output = append(output, repository.TaskResult{TaskID: task.ID, Position: len(output), Type: "image", Name: "image-" + strconv.Itoa(len(output)+1) + ".png", URL: result.URL, RevisedPrompt: result.RevisedPrompt, ContentType: "image/png", Width: result.Width, Height: result.Height})
	}
	if len(output) == 0 {
		mu.Lock()
		task.Status, task.Error, task.Progress = "error", "没有生成出图片，请重试", ""
		mu.Unlock()
		s.repo.SaveTask(dbCtx, snapshot())
		return
	}
	s.repo.ReplaceTaskResults(dbCtx, task.ID, output)
	input, outputTokens, total := imageTaskUsage(request, results)
	mu.Lock()
	task.InputTokens, task.OutputTokens, task.TotalTokens = input, outputTokens, total
	task.Status, task.Progress = "success", ""
	if len(failures) > 0 {
		task.Error = fmt.Sprintf("有 %d 张没生成成功：%s", len(failures), failures[0])
	}
	mu.Unlock()
	s.repo.SaveTask(dbCtx, snapshot())
}

// cleanupDue 每分钟最多清理一次，返回本次是否轮到清理。
func (s *TaskService) cleanupDue() bool {
	s.cleanupMu.Lock()
	defer s.cleanupMu.Unlock()
	if time.Since(s.lastCleanup) < time.Minute {
		return false
	}
	s.lastCleanup = time.Now()
	return true
}

func (s *TaskService) CleanupExpired(ctx context.Context) error {
	return s.repo.DeleteFinishedTasksBefore(ctx, time.Now().AddDate(0, 0, -s.config.Image.RetentionDays))
}
func title(value string) string {
	runes := []rune(value)
	if len(runes) > 24 {
		return string(runes[:24])
	}
	return value
}
