package handler

import (
	"errors"
	"net/http"

	"github.com/basketikun/chatgpt2api/internal/config"
	"github.com/basketikun/chatgpt2api/internal/service"
	"github.com/gin-gonic/gin"
)

type SystemHandler struct {
	config *config.Config
	proxy  *service.ProxyService
}

func NewSystemHandler(config *config.Config, proxy *service.ProxyService) *SystemHandler {
	return &SystemHandler{config: config, proxy: proxy}
}

func (h *SystemHandler) RegisterVersion(router *gin.Engine) { router.GET("/version", h.version) }

func (h *SystemHandler) RegisterRoutes(router *gin.RouterGroup) {
	router.GET("/runtime", h.runtime)
	router.GET("/settings", h.settings)
	router.POST("/settings", h.updateSettings)
	router.POST("/proxy/test", h.testProxy)
	router.POST("/proxy/clearance/test", h.testClearance)
}

// runtime 给前端下发轮询间隔、落库节流与请求超时，避免这些节奏写死在前端代码里。
func (h *SystemHandler) runtime(c *gin.Context) { c.JSON(http.StatusOK, h.config.Runtime()) }

func (h *SystemHandler) testProxy(c *gin.Context) {
	var body ProxyTestRequest
	if err := c.ShouldBindJSON(&body); err != nil {
		writeError(c, http.StatusBadRequest, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"result": h.proxy.Test(c.Request.Context(), body.URL)})
}
func (h *SystemHandler) testClearance(c *gin.Context) {
	var body ClearanceTestRequest
	if err := c.ShouldBindJSON(&body); err != nil {
		writeError(c, http.StatusBadRequest, err)
		return
	}
	bundle, err := h.proxy.RefreshClearance(c.Request.Context(), body.TargetURL)
	if err != nil {
		writeResult(c, nil, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"result": gin.H{"ok": true, "cookie_count": len(bundle.Cookies), "expires_at": bundle.ExpiresAt}})
}

func (h *SystemHandler) version(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"version": h.config.Version})
}

func (h *SystemHandler) settings(c *gin.Context) {
	// environment 只是只读清单：每个环境变量管什么、当前生效值是多少。
	// 根目录只读导致设置页保存不落盘，这份清单是唯一能在界面上核对配置来源的地方。
	c.JSON(http.StatusOK, gin.H{"config": h.config.Public(), "environment": h.config.Environment()})
}

func (h *SystemHandler) updateSettings(c *gin.Context) {
	var body map[string]any
	if err := c.ShouldBindJSON(&body); err != nil {
		writeError(c, http.StatusBadRequest, errors.New("设置内容格式不正确"))
		return
	}
	result, err := h.config.Update(body)
	writeResult(c, gin.H{"config": result}, err)
}

type ProxyTestRequest struct {
	URL string `json:"url"`
}
type ClearanceTestRequest struct {
	TargetURL string `json:"target_url" binding:"required"`
}
