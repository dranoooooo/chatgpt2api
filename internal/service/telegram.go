package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime/multipart"
	"net/http"
	"os"
	"strings"
	"time"
)

// Telegram 推送配置全部来自环境变量，设置后生成图会直接发到指定频道/群：
//
//	TELEGRAM_BOT_TOKEN  必填，BotFather 给的 token
//	TELEGRAM_CHAT_ID    必填，频道/群的 chat id（如 -1001234567890 或 @channelname）
//	TELEGRAM_SEND_AS    选填，photo（默认，按图片发，方便在频道里直接看）或 document（按原文件发，不压缩）
//	TELEGRAM_CAPTION    选填，图片说明文字
//	TELEGRAM_API_BASE   选填，默认 https://api.telegram.org
type telegramSettings struct {
	botToken string
	chatID   string
	sendAs   string
	caption  string
	apiBase  string
}

func telegramFromEnv() (telegramSettings, bool) {
	settings := telegramSettings{
		botToken: strings.TrimSpace(os.Getenv("TELEGRAM_BOT_TOKEN")),
		chatID:   strings.TrimSpace(os.Getenv("TELEGRAM_CHAT_ID")),
		sendAs:   strings.ToLower(strings.TrimSpace(os.Getenv("TELEGRAM_SEND_AS"))),
		caption:  strings.TrimSpace(os.Getenv("TELEGRAM_CAPTION")),
		apiBase:  strings.TrimSpace(os.Getenv("TELEGRAM_API_BASE")),
	}
	if settings.botToken == "" || settings.chatID == "" {
		return telegramSettings{}, false
	}
	if settings.sendAs == "" {
		settings.sendAs = "photo"
	}
	if settings.apiBase == "" {
		settings.apiBase = "https://api.telegram.org"
	}
	return settings, true
}

// telegramQueue 单 worker 串行发送：同一 chat 的限流约 1 条/秒，
// 三张图并发直发基本必吃 429，而且回退发文件会再撞一次，图就静默丢了。
var telegramQueue = make(chan telegramJob, 32)

type telegramJob struct {
	data []byte
	name string
}

func init() {
	go func() {
		for job := range telegramQueue {
			settings, ok := telegramFromEnv()
			if !ok {
				continue
			}
			ctx, cancel := context.WithTimeout(context.Background(), 150*time.Second)
			err := sendTelegramImage(ctx, settings, job.data, job.name)
			cancel()
			var apiErr *telegramError
			if errors.As(err, &apiErr) && apiErr.status == http.StatusTooManyRequests {
				wait := time.Duration(apiErr.retryAfter) * time.Second
				if wait <= 0 || wait > 30*time.Second {
					wait = 3 * time.Second
				}
				time.Sleep(wait)
				ctx, cancel = context.WithTimeout(context.Background(), 150*time.Second)
				err = sendTelegramImage(ctx, settings, job.data, job.name)
				cancel()
			}
			if err != nil {
				log.Printf("[telegram] 图片推送失败: %v", err)
			} else {
				log.Printf("[telegram] 图片已推送: %s", job.name)
			}
			// 相邻两条之间留出间隔，避免连续触发限流。
			time.Sleep(time.Second)
		}
	}()
}

// notifyTelegram 把生成好的图片排进推送队列。
// 只做入队，不阻塞生图流程；队列满时直接丢弃并记日志，避免内存随图片堆积。
func (s *ImageService) notifyTelegram(data []byte, name string) {
	if _, ok := telegramFromEnv(); !ok {
		return
	}
	select {
	case telegramQueue <- telegramJob{data: data, name: name}:
	default:
		log.Printf("[telegram] 推送队列已满，跳过: %s", name)
	}
}

func sendTelegramImage(ctx context.Context, settings telegramSettings, data []byte, name string) error {
	if settings.sendAs == "document" {
		return postTelegram(ctx, settings, "sendDocument", "document", data, name)
	}
	// 默认按图片发送；超出图片上限或格式不支持时改为按原文件发送
	if err := postTelegram(ctx, settings, "sendPhoto", "photo", data, name); err != nil {
		log.Printf("[telegram] sendPhoto 失败，改为按文件发送: %v", err)
		return postTelegram(ctx, settings, "sendDocument", "document", data, name)
	}
	return nil
}

type telegramError struct {
	status     int
	retryAfter int
	message    string
}

func (e *telegramError) Error() string {
	return fmt.Sprintf("%s（状态码 %d）", e.message, e.status)
}

func postTelegram(ctx context.Context, settings telegramSettings, method, field string, data []byte, name string) error {
	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)
	if err := writer.WriteField("chat_id", settings.chatID); err != nil {
		return err
	}
	if settings.caption != "" {
		if err := writer.WriteField("caption", settings.caption); err != nil {
			return err
		}
	}
	part, err := writer.CreateFormFile(field, name)
	if err != nil {
		return err
	}
	if _, err := part.Write(data); err != nil {
		return err
	}
	if err := writer.Close(); err != nil {
		return err
	}
	endpoint := fmt.Sprintf("%s/bot%s/%s", strings.TrimSuffix(settings.apiBase, "/"), settings.botToken, method)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, body)
	if err != nil {
		return err
	}
	request.Header.Set("Content-Type", writer.FormDataContentType())
	client := &http.Client{Timeout: 90 * time.Second}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	payload, _ := io.ReadAll(io.LimitReader(response.Body, 1<<16))
	var result struct {
		OK          bool   `json:"ok"`
		Description string `json:"description"`
		Parameters  struct {
			RetryAfter int `json:"retry_after"`
		} `json:"parameters"`
	}
	_ = json.Unmarshal(payload, &result)
	if response.StatusCode != http.StatusOK || !result.OK {
		message := strings.TrimSpace(result.Description)
		if message == "" {
			message = strings.TrimSpace(string(payload))
		}
		return &telegramError{status: response.StatusCode, retryAfter: result.Parameters.RetryAfter, message: method + " " + message}
	}
	return nil
}
