package service

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/basketikun/chatgpt2api/internal/config"
	"github.com/basketikun/chatgpt2api/internal/protocol"
	"github.com/basketikun/chatgpt2api/internal/repository"
	chatgpt "github.com/basketikun/chatgpt2api/internal/upstream"
	"github.com/disintegration/imaging"
)

type AIService struct {
	accounts *AccountService
	catalog  *CatalogService
	images   *ImageService
	logs     *LogService
	proxy    *ProxyService
	config   *config.Config
	cacheMu  sync.Mutex
	cache    map[string]cachedProtocol
}
type cachedProtocol struct {
	Value     json.RawMessage
	ExpiresAt time.Time
}

type ImageRequest struct {
	Prompt         string
	Model          string
	Count          int
	Size           string
	Quality        string
	ResponseFormat string
	BaseURL        string
	Stream         bool
	HistoryID      *int64
	TurnID         *int64
	Images         [][]byte
	ImageNames     []string
	ImageMIMEs     []string
	Masks          [][]byte
	MaskNames      []string
	MaskMIMEs      []string
	// Progress 上报当前阶段文案，前端卡片靠它显示"正在确认账号额度"这类进度。
	Progress func(string)
}
type ImageResult struct {
	B64 string
	URL string
	// Error 单张图失败的原因；一批多张时只要有一张出图，其余失败项用这个字段带回，
	// 不再把整批成功结果一起丢掉。
	Error         string
	RevisedPrompt string
}
type ImageError struct {
	Err            error
	Status         int
	Type           string
	Code           string
	Param          any
	ConversationID string
	AccountEmail   string
	RetryAfter     int
}

func (e *ImageError) Error() string { return e.Err.Error() }

func NewAIService(accounts *AccountService, catalog *CatalogService, images *ImageService, logs *LogService, proxy *ProxyService, config *config.Config) *AIService {
	return &AIService{accounts: accounts, catalog: catalog, images: images, logs: logs, proxy: proxy, config: config, cache: map[string]cachedProtocol{}}
}

func (s *AIService) Text(ctx context.Context, modelName string, messages []map[string]any, effort string, search bool, delta func(string) error, callLog *CallLog) (string, error) {
	if modelName == "" {
		modelName = s.config.DefaultModel
	}
	callLog.Update(map[string]any{"model": modelName})
	backendModel := modelName
	if search {
		backendModel = s.config.DefaultModel
	}
	output := strings.Builder{}
	var err error
	accountTypes := map[string]bool(nil)
	if backendModel != "auto" {
		accountTypes, err = s.catalog.AccountTypesForModel(ctx, backendModel)
		if err != nil {
			return "", err
		}
	}
	if plans := callLog.identity.Plans; len(plans) > 0 {
		allowed := map[string]bool{}
		for _, plan := range plans {
			allowed[plan] = accountTypes == nil || accountTypes[plan]
		}
		accountTypes = allowed
	}
	attempted, conversationID, email := map[string]bool{}, "", ""
	for {
		token, tokenErr := s.accounts.TextTokenForModel(ctx, attempted, accountTypes, backendModel)
		if tokenErr != nil {
			err = tokenErr
			break
		}
		attempted[token] = true
		account, accountErr := s.accounts.Account(ctx, token)
		if accountErr != nil {
			err = accountErr
			break
		}
		email = ""
		if account.Email != nil {
			email = *account.Email
		}
		callLog.Update(map[string]any{"account_email": email})
		callLog.Add("已选择上游账号", map[string]any{"account_email": email})
		client := chatgpt.NewOpenAIBackendAPI(token, account.Proxy, s.proxy, s.config).WithAccountID(account.AccountID)
		emitted := false
		callLog.Add("开始准备上游请求", map[string]any{"model": backendModel, "thinking_effort": effort, "search": search})
		raw, clean := "", ""
		conversationID, err = client.StartConversation(ctx, messages, backendModel, effort, nil, search, func(value string) error {
			emitted = true
			if search {
				raw += value
				next := protocol.CleanSearchText(raw)
				if !strings.HasPrefix(next, clean) {
					return nil
				}
				value = strings.TrimPrefix(next, clean)
				clean = next
				if value == "" {
					return nil
				}
			}
			output.WriteString(value)
			if delta != nil {
				return delta(value)
			}
			return nil
		})
		if err == nil {
			s.accounts.MarkTextUsed(ctx, token)
			if s.config.Account.RemoveConversation && conversationID != "" {
				client.DeleteConversation(context.Background(), conversationID)
			}
			break
		}
		s.accounts.RecordTextError(ctx, token, err)
		callLog.Add("上游调用失败", map[string]any{"error": err.Error(), "response_started": emitted})
		if emitted || !invalidTokenError(err) {
			break
		}
		refreshed, refreshErr := s.accounts.RefreshToken(ctx, token, true)
		if refreshErr == nil && refreshed != "" && refreshed != token && !attempted[refreshed] {
			continue
		}
		s.accounts.RemoveInvalid(ctx, token)
	}
	if err == nil {
		callLog.Update(map[string]any{"conversation_id": conversationID})
		callLog.Add("上游 SSE 已完成", map[string]any{"conversation_id": conversationID, "output_chars": output.Len()})
	}
	if err != nil {
		callLog.Save("调用失败", "failed", map[string]any{"error": err.Error(), "account_email": email, "conversation_id": conversationID})
	} else {
		callLog.Save("调用完成", "success", map[string]any{"account_email": email, "conversation_id": conversationID})
	}
	return output.String(), err
}

func (s *AIService) PrepareMessages(messages []map[string]any) []map[string]any {
	if s.config.SystemPrompt != "" {
		messages = append([]map[string]any{{"role": "system", "content": s.config.SystemPrompt}}, messages...)
	}
	if !s.config.Cache.NormalizeMessages {
		return messages
	}
	result := make([]map[string]any, 0, len(messages))
	previous := ""
	for _, message := range messages {
		if s.config.Cache.DropAssistantHistory && message["role"] == "assistant" {
			continue
		}
		data, _ := json.Marshal(message)
		signature := string(data)
		if s.config.Cache.DropAdjacentDuplicates && signature == previous {
			continue
		}
		result = append(result, message)
		previous = signature
	}
	return result
}

// ProtocolCacheKey 按接口协议分区缓存：/v1/chat/completions 与 /v1/responses
// 归一化后的 messages 可能完全相同，key 里必须带协议，否则会互相命中对方的响应格式。
func (s *AIService) ProtocolCacheKey(protocol string, body map[string]any, messages []map[string]any, stream bool) string {
	keys := []string{"frequency_penalty", "max_completion_tokens", "max_tokens", "metadata", "model", "presence_penalty", "reasoning_effort", "response_format", "seed", "stop", "stream_options", "temperature", "thinking_effort", "tool_choice", "tools", "top_p", "user", "reasoning"}
	payload := map[string]any{"protocol": protocol, "messages": messages, "stream": stream}
	for _, key := range keys {
		if value, ok := body[key]; ok {
			payload[key] = value
		}
	}
	data, _ := json.Marshal(payload)
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (s *AIService) CachedProtocol(key string, stream bool, target any) bool {
	if !s.config.Cache.Enabled || s.config.Cache.TTLSeconds <= 0 || stream && !s.config.Cache.StreamCache {
		return false
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	item, ok := s.cache[key]
	if !ok || time.Now().After(item.ExpiresAt) {
		delete(s.cache, key)
		return false
	}
	return json.Unmarshal(item.Value, target) == nil
}

func (s *AIService) StoreProtocol(key string, stream bool, value any) {
	if !s.config.Cache.Enabled || s.config.Cache.TTLSeconds <= 0 || stream && !s.config.Cache.StreamCache {
		return
	}
	data, err := json.Marshal(value)
	if err != nil {
		return
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	now := time.Now()
	for current, item := range s.cache {
		if now.After(item.ExpiresAt) {
			delete(s.cache, current)
		}
	}
	for len(s.cache) >= max(1, s.config.Cache.MaxEntries) {
		oldest := ""
		for current, item := range s.cache {
			if oldest == "" || item.ExpiresAt.Before(s.cache[oldest].ExpiresAt) {
				oldest = current
			}
		}
		delete(s.cache, oldest)
	}
	s.cache[key] = cachedProtocol{Value: data, ExpiresAt: now.Add(time.Duration(s.config.Cache.TTLSeconds) * time.Second)}
}

// generateImage 选一个账号生成一张图；accountSwitched 表示因账号限流/上传429/401需切换其他账号，retryable 表示换号重试可能成功。
func (s *AIService) generateImage(ctx context.Context, request ImageRequest, callLog *CallLog, index int, excludedIDs []int64) (ImageResult, int64, bool, bool, error) {
	// progress 只负责把阶段文案送出去；没接回调（例如直连 /v1 接口）时就静默跳过。
	progress := func(text string) {
		if request.Progress != nil {
			request.Progress(text)
		}
	}
	progress("正在确认账号额度")
	needUpload := len(request.Images) > 0
	// 账号可能全在冷却/占满，租约最多会等十几秒，期间一直停在同一句文案上会让人以为卡死：
	// 等超过几秒就把等待时长报上去，卡片上的文字会跟着跳。
	waitStarted := time.Now()
	waitStop := make(chan struct{})
	var waitOnce sync.Once
	stopWait := func() { waitOnce.Do(func() { close(waitStop) }) }
	go func() {
		ticker := time.NewTicker(3 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-waitStop:
				return
			case <-ticker.C:
				progress(fmt.Sprintf("正在确认账号额度（等空闲账号 %d 秒）", int(time.Since(waitStarted).Seconds())))
			}
		}
	}()
	lease, err := s.accounts.AcquireImageLease(ctx, callLog.identity.Routes, callLog.identity.Plans, needUpload, excludedIDs)
	stopWait()
	if err != nil {
		imageErr := newImageError(err)
		if imageErr.Code == "no_authorized_image_account" {
			callLog.Add("无符合该密钥授权套餐/线路的可用账号", map[string]any{
				"position": index,
				"plans":    callLog.identity.Plans,
				"routes":   callLog.identity.Routes,
				"error":    imageErr.Error(),
			})
		}
		return ImageResult{}, 0, false, false, imageErr
	}
	outcome := repository.ImageOutcome{Kind: repository.ImageOutcomeFail}
	defer func() {
		outcome.Now = time.Now().UTC()
		s.accounts.FinishImageLease(context.Background(), lease, outcome)
	}()

	codex := lease.IsCodex && slices.Contains(callLog.identity.Routes, "codex")
	email := lease.Email
	activeToken := lease.AccessToken
	callLog.Update(map[string]any{"account_email": email})
	callLog.Add("已选择上游账号", map[string]any{"account_email": email, "position": index})
	progress("已选择账号，正在准备请求")

	var data []byte
	conversationID := ""

	if codex {
		encoded := make([]string, 0, len(request.Images))
		for _, image := range request.Images {
			encoded = append(encoded, base64.StdEncoding.EncodeToString(image))
		}
		progress("正在向上游提交生图请求")
		callLog.Add("请求 Codex 图片生成", map[string]any{"position": index})
		data, err = chatgpt.NewCodexAPI(activeToken, chatgpt.CodexBaseURL, lease.Proxy, s.proxy).WithAccountID(lease.AccountIDHeader).StartImageGen(ctx, request.Prompt, s.config.Image.CodexModel, s.config.Image.CodexImageModel, encoded, defaultString(request.Size, "2048x2048"), defaultString(request.Quality, "auto"))
		if err != nil && invalidTokenError(err) {
			refreshed, authFailed, refreshErr := s.accounts.RefreshTokenAfter401(ctx, lease)
			if refreshErr == nil && refreshed != "" && refreshed != activeToken {
				activeToken = refreshed
				data, err = chatgpt.NewCodexAPI(activeToken, chatgpt.CodexBaseURL, lease.Proxy, s.proxy).WithAccountID(lease.AccountIDHeader).StartImageGen(ctx, request.Prompt, s.config.Image.CodexModel, s.config.Image.CodexImageModel, encoded, defaultString(request.Size, "2048x2048"), defaultString(request.Quality, "auto"))
			} else if authFailed {
				s.accounts.MarkInvalidIfTokenMatches(ctx, lease.AccountID, activeToken, err.Error())
				imageErr := newImageError(err)
				imageErr.AccountEmail = email
				return ImageResult{}, lease.AccountID, true, true, imageErr
			} else {
				// 刷新遇瞬时网络/代理错误或未确认令牌失效，绝不标异常或删号，保留可换号重试。
				imageErr := newImageError(err)
				imageErr.AccountEmail = email
				return ImageResult{}, lease.AccountID, false, true, imageErr
			}
		}
		if err != nil {
			if invalidTokenError(err) {
				s.accounts.MarkInvalidIfTokenMatches(ctx, lease.AccountID, activeToken, err.Error())
				imageErr := newImageError(err)
				imageErr.AccountEmail = email
				return ImageResult{}, lease.AccountID, true, true, imageErr
			}
			if decision := ClassifyUpstreamLimitError(err, time.Now().UTC()); decision.Matched {
				if decision.OutcomeKind != 0 {
					outcome = repository.ImageOutcome{
						Kind:            decision.OutcomeKind,
						CooldownUntil:   decision.CooldownUntil,
						DefaultBackoffs: decision.DefaultBackoffs,
						Reason:          decision.Reason,
					}
				}
				imageErr := &ImageError{
					Err:          err,
					Status:       decision.HTTPStatus,
					Type:         decision.ErrorType,
					Code:         decision.ErrorCode,
					AccountEmail: email,
					RetryAfter:   decision.RetryAfterSecs,
				}
				return ImageResult{}, lease.AccountID, decision.OutcomeKind != 0, decision.Retryable, imageErr
			}
			imageErr := newImageError(err)
			imageErr.AccountEmail = email
			// Codex 仅对明确的 HTTP 建连前/非2xx 错误换号重试，避免流中途断开导致重复生图。
			var httpErr *chatgpt.UpstreamHTTPError
			codexRetryable := errors.As(err, &httpErr) && imageRetryable(imageErr)
			return ImageResult{}, lease.AccountID, false, codexRetryable, imageErr
		}
		callLog.Add("Codex 图片生成完成", map[string]any{"position": index})
	} else {
		buildMessage := func() map[string]any {
			content := []any{map[string]any{"type": "text", "text": imagePrompt(request.Prompt, request.Size, request.Quality)}}
			for imageIndex, image := range request.Images {
				content = append(content, map[string]any{"type": "image", "data": image, "name": imageValue(request.ImageNames, imageIndex, "image.png"), "mime": imageValue(request.ImageMIMEs, imageIndex, "image/png")})
			}
			msg := map[string]any{"role": "user", "content": content}
			if settings := imageGenerationSettings(request.Size); settings != nil {
				msg["image_generation_settings"] = settings
			}
			return msg
		}
		client := chatgpt.NewOpenAIBackendAPI(activeToken, lease.Proxy, s.proxy, s.config).WithAccountID(lease.AccountIDHeader)
		progress("正在向上游提交生图请求")
		callLog.Add("请求上游对话", map[string]any{"position": index, "model": s.config.DefaultModel})
		policyText := strings.Builder{}
		conversationID, err = client.StartConversation(ctx, []map[string]any{buildMessage()}, s.config.DefaultModel, "", []string{"picture_v2"}, false, func(value string) error {
			policyText.WriteString(value)
			return nil
		})
		if err != nil && conversationID == "" && invalidTokenError(err) {
			refreshed, authFailed, refreshErr := s.accounts.RefreshTokenAfter401(ctx, lease)
			if refreshErr == nil && refreshed != "" && refreshed != activeToken {
				activeToken = refreshed
				client = chatgpt.NewOpenAIBackendAPI(activeToken, lease.Proxy, s.proxy, s.config).WithAccountID(lease.AccountIDHeader)
				policyText.Reset()
				conversationID, err = client.StartConversation(ctx, []map[string]any{buildMessage()}, s.config.DefaultModel, "", []string{"picture_v2"}, false, func(value string) error {
					policyText.WriteString(value)
					return nil
				})
			} else if authFailed {
				s.accounts.MarkInvalidIfTokenMatches(ctx, lease.AccountID, activeToken, err.Error())
				imageErr := newImageError(err)
				imageErr.AccountEmail = email
				return ImageResult{}, lease.AccountID, true, true, imageErr
			} else {
				// 刷新遇瞬时网络/代理错误或未确认令牌失效，绝不标异常或删号，保留可换号重试。
				imageErr := newImageError(err)
				imageErr.AccountEmail = email
				return ImageResult{}, lease.AccountID, false, conversationID == "", imageErr
			}
		}
		if err != nil {
			if invalidTokenError(err) {
				s.accounts.MarkInvalidIfTokenMatches(ctx, lease.AccountID, activeToken, err.Error())
				imageErr := newImageError(err)
				imageErr.AccountEmail = email
				return ImageResult{}, lease.AccountID, true, conversationID == "", imageErr
			}
			if decision := ClassifyUpstreamLimitError(err, time.Now().UTC()); decision.Matched {
				if decision.OutcomeKind != 0 {
					outcome = repository.ImageOutcome{
						Kind:            decision.OutcomeKind,
						CooldownUntil:   decision.CooldownUntil,
						DefaultBackoffs: decision.DefaultBackoffs,
						Reason:          decision.Reason,
					}
				}
				imageErr := &ImageError{
					Err:          err,
					Status:       decision.HTTPStatus,
					Type:         decision.ErrorType,
					Code:         decision.ErrorCode,
					AccountEmail: email,
					RetryAfter:   decision.RetryAfterSecs,
				}
				return ImageResult{}, lease.AccountID, decision.OutcomeKind != 0, decision.Retryable, imageErr
			}
			imageErr := newImageError(err)
			imageErr.ConversationID, imageErr.AccountEmail = conversationID, email
			return ImageResult{}, lease.AccountID, false, conversationID == "" && imageRetryable(imageErr), imageErr
		}

		var ids []string
		if policyText.Len() > 0 {
			textDecision := ClassifyAssistantNoImageText(policyText.String(), time.Now().UTC())
			if textDecision.Kind != AssistantTextUnknown {
				// 明确识别到拒图/限流/故障文案后，先核实一次会话中确实没有图片，再做精准分类与冷却
				ids, err = client.ImageIDs(ctx, conversationID)
				if err == nil && len(ids) == 0 {
					switch textDecision.Kind {
					case AssistantTextContentPolicy:
						imageErr := &ImageError{Err: errors.New(policyText.String()), Status: http.StatusBadRequest, Type: "invalid_request_error", Code: "content_policy_violation", AccountEmail: email}
						return ImageResult{}, lease.AccountID, false, false, imageErr
					case AssistantTextImageQuota:
						outcome = repository.ImageOutcome{
							Kind:            repository.ImageOutcomeImageCooldown,
							CooldownUntil:   textDecision.CooldownUntil,
							DefaultBackoffs: textDecision.DefaultBackoffs,
							Reason:          textDecision.Reason,
						}
						imageErr := &ImageError{Err: errors.New(policyText.String()), Status: http.StatusTooManyRequests, Type: "insufficient_quota", Code: "insufficient_quota", AccountEmail: email, RetryAfter: textDecision.RetryAfterSecs}
						return ImageResult{}, lease.AccountID, true, true, imageErr
					case AssistantTextImageRateLimit:
						outcome = repository.ImageOutcome{
							Kind:            repository.ImageOutcomeImageCooldown,
							CooldownUntil:   textDecision.CooldownUntil,
							DefaultBackoffs: textDecision.DefaultBackoffs,
							Reason:          textDecision.Reason,
						}
						imageErr := &ImageError{Err: errors.New(policyText.String()), Status: http.StatusTooManyRequests, Type: "rate_limit_error", Code: "rate_limit_exceeded", AccountEmail: email, RetryAfter: textDecision.RetryAfterSecs}
						return ImageResult{}, lease.AccountID, true, true, imageErr
					case AssistantTextTechnicalError:
						imageErr := &ImageError{Err: errors.New(policyText.String()), Status: http.StatusBadGateway, Type: "server_error", Code: "upstream_error", AccountEmail: email}
						return ImageResult{}, lease.AccountID, false, true, imageErr
					}
				}
			}
		}

		if err == nil {
			callLog.Update(map[string]any{"conversation_id": conversationID})
			callLog.Add("上游对话已结束", map[string]any{"conversation_id": conversationID, "position": index})
			if len(ids) == 0 {
				progress("等待上游出图")
				callLog.Add("开始轮询上游图片", map[string]any{"conversation_id": conversationID, "position": index})
				waitStarted := time.Now()
				ids, err = client.PollImages(ctx, conversationID)
				if err != nil && strings.Contains(err.Error(), "生图超时") && ctx.Err() == nil {
					// 上游没出图时先看它最后一句说了什么：如果已经明确是额度/限流，
					// 再等下去也没用，直接让这个账号进冷却、换号重试。
					hint := clipText(client.LastAssistantText(ctx, conversationID), 160)
					if hint != "" && imageLimitHint(hint) {
						outcome = repository.ImageOutcome{Kind: repository.ImageOutcomeImageCooldown, Reason: hint}
						callLog.Add("上游提示额度受限，直接换号", map[string]any{"conversation_id": conversationID, "text": hint, "position": index})
						imageErr := &ImageError{
							Err:            fmt.Errorf("上游提示额度受限，等待 %d 秒后不再继续等：%s", int(time.Since(waitStarted).Seconds()), hint),
							Status:         http.StatusTooManyRequests,
							Type:           "insufficient_quota",
							Code:           "insufficient_quota",
							ConversationID: conversationID,
							AccountEmail:   email,
							RetryAfter:     5,
						}
						return ImageResult{}, lease.AccountID, true, true, imageErr
					}
					// 把"等了多久"和"上游最后回了什么"都写进错误，别只给一句超时。
					err = fmt.Errorf("%w（本次共等 %d 秒）", err, int(time.Since(waitStarted).Seconds()))
					if hint != "" {
						callLog.Add("上游未出图，最后一条回复", map[string]any{"conversation_id": conversationID, "text": hint, "position": index})
						err = fmt.Errorf("%w；上游最后一条回复：%s", err, hint)
					}
				}
			}
			if err == nil {
				progress("正在下载图片")
				callLog.Add("获取到上游图片", map[string]any{"conversation_id": conversationID, "image_ids": ids, "position": index})
				data, err = client.Download(ctx, conversationID, ids[0])
			} else if policyText.Len() > 0 {
				// 未知助手文案经过完整轮询后仍无图片，返回原文本但不盲目重复生图
				imageErr := &ImageError{Err: errors.New(policyText.String()), Status: http.StatusBadGateway, Type: "server_error", Code: "upstream_error", ConversationID: conversationID, AccountEmail: email}
				return ImageResult{}, lease.AccountID, false, false, imageErr
			}
		}
	}

	if err != nil {
		imageErr := newImageError(err)
		imageErr.ConversationID, imageErr.AccountEmail = conversationID, email
		return ImageResult{}, lease.AccountID, false, conversationID == "" && imageRetryable(imageErr), imageErr
	}
	progress("正在保存图片")
	stored, err := s.images.Save(ctx, data, request.BaseURL, request.Prompt)
	if err != nil {
		// 图已经生成出来了，只是写盘/写库失败；换账号重试等于再向上游要一张图，白烧额度。
		imageErr := newImageError(err)
		imageErr.Status, imageErr.Type, imageErr.Code = http.StatusInternalServerError, "server_error", "image_storage_failed"
		imageErr.Err = fmt.Errorf("图片已生成但保存失败：%w", err)
		imageErr.ConversationID, imageErr.AccountEmail = conversationID, email
		return ImageResult{}, lease.AccountID, false, false, imageErr
	}
	result := ImageResult{B64: base64.StdEncoding.EncodeToString(data), URL: stored.URL, RevisedPrompt: request.Prompt}
	callLog.Add("图片已保存", map[string]any{"position": index, "url": stored.URL})
	outcome = repository.ImageOutcome{Kind: repository.ImageOutcomeSuccess}
	return result, lease.AccountID, false, false, nil
}

func (s *AIService) Images(ctx context.Context, request ImageRequest, callLog *CallLog) ([]ImageResult, error) {
	if request.Model == "" || request.Model == "auto" {
		request.Model = s.config.ImageModelName
	}
	if !s.IsImageModel(request.Model) {
		err := newImageError(fmt.Errorf("unsupported image model, supported models: %s", s.config.ImageModelName))
		callLog.Save("调用失败", "failed", map[string]any{"error": err.Error()})
		return nil, err
	}
	if request.Count < 1 || request.Count > 4 {
		err := errors.New("n must be between 1 and 4")
		callLog.Save("调用失败", "failed", map[string]any{"error": err.Error()})
		return nil, err
	}
	if s.config.BaseURL != "" {
		request.BaseURL = s.config.BaseURL
	}
	request.Images = applyMasks(request.Images, request.Masks)
	results := make([]ImageResult, request.Count)
	errs := make(chan error, request.Count)
	var wait sync.WaitGroup
	for index := range request.Count {
		wait.Add(1)
		go func(index int) {
			defer wait.Done()
			excludedIDs := []int64{}
			excludedSet := map[int64]bool{}
			accountSwitches := 0
			transientAttempts := 0
			maxAccountSwitches := max(10, s.config.Image.AccountRetries+1)
			var lastLimitErr *ImageError
			for {
				result, accountID, accountSwitched, retryable, err := s.generateImage(ctx, request, callLog, index, excludedIDs)
				if err == nil {
					results[index] = result
					return
				}
				if accountID > 0 && !excludedSet[accountID] {
					excludedSet[accountID] = true
					excludedIDs = append(excludedIDs, accountID)
				}
				var ie *ImageError
				if errors.As(err, &ie) && ie.Status == http.StatusTooManyRequests {
					lastLimitErr = ie
				}
				if !retryable || ctx.Err() != nil {
					if ie != nil && ie.Code == "insufficient_quota" && ie.RetryAfter == 0 && lastLimitErr != nil && lastLimitErr.RetryAfter > 0 {
						ie.RetryAfter = lastLimitErr.RetryAfter
					}
					// 记下这一张的失败原因，若同批其他张成功，就只把这张标红。
					results[index].Error = err.Error()
					errs <- err
					return
				}
				if accountSwitched {
					accountSwitches++
					if accountSwitches >= maxAccountSwitches {
						results[index].Error = err.Error()
						errs <- err
						return
					}
					callLog.Add("账号限流切换其他账号重试", map[string]any{"position": index, "switch": accountSwitches, "error": err.Error()})
					continue
				}
				if transientAttempts >= s.config.Image.AccountRetries {
					results[index].Error = err.Error()
					errs <- err
					return
				}
				transientAttempts++
				callLog.Add("更换账号重试", map[string]any{"position": index, "attempt": transientAttempts, "error": err.Error()})
			}
		}(index)
	}
	wait.Wait()
	close(errs)
	// 一批里只要有一张出图就算部分成功：成功的照常返回，失败的用 Error 带回，
	// 不再因为一张失败就把整批已生成好的图丢掉。
	failure := error(nil)
	for item := range errs {
		if failure == nil {
			failure = item
		}
	}
	urls := make([]string, 0, len(results))
	reasons := make([]string, 0, len(results))
	for _, result := range results {
		if result.URL != "" {
			urls = append(urls, result.URL)
			continue
		}
		if result.Error != "" {
			reasons = append(reasons, result.Error)
		}
	}
	if len(urls) == 0 {
		detail := map[string]any{"error": ""}
		if failure != nil {
			detail["error"] = failure.Error()
			var imageErr *ImageError
			if errors.As(failure, &imageErr) {
				detail["account_email"], detail["conversation_id"] = imageErr.AccountEmail, imageErr.ConversationID
			}
		}
		callLog.Save("调用失败", "failed", detail)
		if failure == nil {
			failure = errors.New("没有生成出图片，请重试")
		}
		return nil, failure
	}
	if len(reasons) > 0 {
		callLog.Save("部分成功", "success", map[string]any{"urls": urls, "requested": request.Count, "success": len(urls), "failed": reasons})
	} else {
		callLog.Save("调用完成", "success", map[string]any{"urls": urls})
	}
	return results, nil
}

func (s *AIService) IsImageModel(model string) bool { return model == s.config.ImageModelName }

func newImageError(err error) *ImageError {
	var imageErr *ImageError
	if errors.As(err, &imageErr) {
		return imageErr
	}
	// 优先看 HTTP 状态码：上游换措辞时字符串匹配会误判，把内容违规当成可重试，
	// 结果是换账号再打一次、白烧一次额度。
	var upstreamErr *chatgpt.UpstreamHTTPError
	if errors.As(err, &upstreamErr) {
		switch {
		case upstreamErr.Context == "/backend-api/f/conversation/prepare" && (upstreamErr.StatusCode == http.StatusBadRequest || upstreamErr.StatusCode == http.StatusUnprocessableEntity):
			// 会话准备参数被拒与账号无关，换号没有意义。
			return &ImageError{Err: err, Status: http.StatusUnprocessableEntity, Type: "invalid_request_error", Code: "upstream_prepare_rejected"}
		case upstreamErr.StatusCode == http.StatusTooManyRequests:
			// 走到这里的 429 没被限流分类器识别，仍按"额度/限流"处理，文案要能区分。
			return &ImageError{Err: fmt.Errorf("上游返回 429（额度用尽或临时限流）：%s", clipText(upstreamErr.Body, 80)), Status: http.StatusTooManyRequests, Type: "insufficient_quota", Code: "insufficient_quota"}
		case upstreamErr.StatusCode == http.StatusUnauthorized || upstreamErr.StatusCode == http.StatusForbidden:
			return &ImageError{Err: err, Status: upstreamErr.StatusCode, Type: "invalid_request_error", Code: "upstream_auth_failed"}
		case upstreamErr.StatusCode == http.StatusBadRequest && strings.Contains(strings.ToLower(upstreamErr.Body), "policy"):
			return &ImageError{Err: err, Status: http.StatusBadRequest, Type: "invalid_request_error", Code: "content_policy_violation"}
		}
	}
	message := strings.ToLower(err.Error())
	if strings.Contains(message, "图片额度") || strings.Contains(message, "no available") && strings.Contains(message, "image quota") {
		return &ImageError{Err: errors.New("no available image quota"), Status: 429, Type: "insufficient_quota", Code: "insufficient_quota"}
	}
	if strings.Contains(message, "content policy") || strings.Contains(message, "content_policy") || strings.Contains(message, "safety policy") {
		return &ImageError{Err: err, Status: 400, Type: "invalid_request_error", Code: "content_policy_violation"}
	}
	return &ImageError{Err: err, Status: 502, Type: "server_error", Code: "upstream_error"}
}

// clipText 按字符截断，用于把上游回复塞进错误文案又不撑爆卡片。
func clipText(value string, limit int) string {
	value = strings.TrimSpace(strings.Join(strings.Fields(value), " "))
	runes := []rune(value)
	if len(runes) <= limit {
		return value
	}
	return string(runes[:limit]) + "…"
}

// imageLimitHint 判断上游最后一句是不是在说"额度用完了/被限流了"。
// 只匹配额度类措辞，不匹配内容拒答，避免把"这张图违规"误判成可换号重试。
func imageLimitHint(text string) bool {
	message := strings.ToLower(text)
	if message == "" {
		return false
	}
	for _, hint := range []string{
		"image generation limit", "generation limit", "reached the limit", "limit for image",
		"too many requests", "rate limit", "try again later", "quota", "额度", "限流",
	} {
		if strings.Contains(message, hint) {
			return true
		}
	}
	return false
}

// imageRetryable 判断换账号重试是否有意义：内容违规和上游准备参数被拒绝都与账号无关。
func imageRetryable(err *ImageError) bool {
	switch err.Code {
	case "content_policy_violation", "upstream_prepare_rejected", "image_storage_failed":
		return false
	}
	return true
}

func imageValue(values []string, index int, fallback string) string {
	if index < len(values) && values[index] != "" {
		return values[index]
	}
	return fallback
}

func applyMasks(images [][]byte, masks [][]byte) [][]byte {
	if len(masks) == 0 {
		return images
	}
	result := make([][]byte, 0, len(images))
	for index, data := range images {
		source, err := imaging.Decode(bytes.NewReader(data))
		if err != nil {
			result = append(result, data)
			continue
		}
		maskData := masks[min(index, len(masks)-1)]
		mask, err := imaging.Decode(bytes.NewReader(maskData))
		if err != nil {
			result = append(result, data)
			continue
		}
		bounds := source.Bounds()
		resized := imaging.Resize(mask, bounds.Dx(), bounds.Dy(), imaging.Lanczos)
		alpha := image.NewAlpha(bounds)
		for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
			for x := bounds.Min.X; x < bounds.Max.X; x++ {
				alpha.SetAlpha(x, y, color.Alpha{A: color.GrayModel.Convert(resized.At(x, y)).(color.Gray).Y})
			}
		}
		output := image.NewNRGBA(bounds)
		draw.DrawMask(output, bounds, source, bounds.Min, alpha, bounds.Min, draw.Src)
		buffer := bytes.NewBuffer(nil)
		if png.Encode(buffer, output) == nil {
			result = append(result, buffer.Bytes())
		} else {
			result = append(result, data)
		}
	}
	return result
}

// imagePrompt 现在只把质量提示写进正文；尺寸改由 message.metadata.image_generation_settings
// 的 aspect_ratio 表达，避免把 "2048x2048" 这类客户端参数直接塞给模型。
func imagePrompt(prompt string, size string, quality string) string {
	hints := []string{}
	if quality != "" && quality != "auto" {
		hints = append(hints, "输出图片质量为 "+quality+"。")
	}
	if len(hints) == 0 {
		return prompt
	}
	return prompt + "\n\n" + strings.Join(hints, "")
}

// imageGenerationSettings 把尺寸换算成网页端支持的宽高比枚举。
func imageGenerationSettings(size string) map[string]any {
	parts := strings.Split(strings.ToLower(strings.TrimSpace(size)), "x")
	if len(parts) != 2 {
		return nil
	}
	width, widthErr := strconv.Atoi(strings.TrimSpace(parts[0]))
	height, heightErr := strconv.Atoi(strings.TrimSpace(parts[1]))
	if widthErr != nil || heightErr != nil || width <= 0 || height <= 0 {
		return nil
	}
	ratio := float64(width) / float64(height)
	options := []struct {
		label string
		value float64
	}{{"1:1", 1}, {"4:3", 4.0 / 3}, {"3:4", 3.0 / 4}, {"16:9", 16.0 / 9}, {"9:16", 9.0 / 16}}
	best, bestDiff := "", math.MaxFloat64
	for _, option := range options {
		diff := math.Abs(math.Log(ratio / option.value))
		if diff < bestDiff {
			best, bestDiff = option.label, diff
		}
	}
	return map[string]any{"aspect_ratio": best, "image_count": 1}
}
func defaultString(value string, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}
func NewID(prefix string) string {
	return prefix + strings.ReplaceAll(fmt.Sprint(time.Now().UnixNano()), "-", "")
}
