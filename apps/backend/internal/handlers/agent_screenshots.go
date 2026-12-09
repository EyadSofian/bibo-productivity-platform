package handlers

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"ctracking/backend/internal/filestore"
	"ctracking/backend/internal/store"
)

// AgentScreenshotHandler lets an outside agent (Qodo's employee brief) show
// the owner the screenshots behind one person's activity, without an owner
// session.
//
//   - GET /v1/agent/screenshots?user_id=&from=&to=&limit=  — Bearer: a BiBo AI
//     agent key (ai.mcp_keys). Only that key's business, one person, one time
//     window. Each row carries a signed image link.
//   - GET /v1/agent/shots/:id?exp=&sig=  — the image, for a link this server
//     signed (HMAC-SHA256 with the server's signing secret over the id and the
//     expiry). No key needed: the link itself is the permission, and it
//     expires.
//
// The BiBo AI service (and its model) still cannot read screenshots: its
// database role has no grant on them. Images leave only through this backend.
type AgentScreenshotHandler struct {
	store   *store.Store
	files   *filestore.Store
	secret  []byte
	baseURL string
	ttl     time.Duration
	now     func() time.Time
}

// AgentShotLinkTTL is how long a signed image link works.
const AgentShotLinkTTL = 72 * time.Hour

var agentShotID = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// NewAgentScreenshotHandler wires the handler. baseURL (PUBLIC_BASE_URL) makes
// links absolute; without it they are built from the request's host.
func NewAgentScreenshotHandler(s *store.Store, files *filestore.Store, secret, baseURL string) *AgentScreenshotHandler {
	return &AgentScreenshotHandler{store: s, files: files, secret: []byte(secret), baseURL: strings.TrimRight(baseURL, "/"), ttl: AgentShotLinkTTL, now: time.Now}
}

func (h *AgentScreenshotHandler) sign(id string, exp int64) string {
	mac := hmac.New(sha256.New, h.secret)
	mac.Write([]byte("agent-shot:" + strings.ToLower(id) + ":" + strconv.FormatInt(exp, 10)))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (h *AgentScreenshotHandler) verify(id, expText, sig string) bool {
	exp, err := strconv.ParseInt(expText, 10, 64)
	if err != nil || h.now().Unix() > exp {
		return false
	}
	return hmac.Equal([]byte(sig), []byte(h.sign(id, exp)))
}

func (h *AgentScreenshotHandler) origin(c *gin.Context) string {
	if h.baseURL != "" {
		return h.baseURL
	}
	proto := c.GetHeader("X-Forwarded-Proto")
	if proto == "" {
		proto = "https"
		if c.Request.TLS == nil && strings.HasPrefix(c.Request.Host, "localhost") {
			proto = "http"
		}
	}
	return proto + "://" + c.Request.Host
}

// List answers the screenshots of one person in a window, with signed links.
func (h *AgentScreenshotHandler) List(c *gin.Context) {
	token := strings.TrimSpace(strings.TrimPrefix(c.GetHeader("Authorization"), "Bearer"))
	businessID, err := h.store.AgentKeyBusiness(c.Request.Context(), token)
	if errors.Is(err, store.ErrNotFound) {
		c.JSON(http.StatusUnauthorized, gin.H{"error": "unauthorized"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	userID := c.Query("user_id")
	if !agentShotID.MatchString(userID) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "user_id must be a BiBo user id"})
		return
	}
	from := parseInt64(c.Query("from"), 0)
	to := parseInt64(c.Query("to"), 0)
	if from <= 0 || to < from || to-from > 2*24*3600 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "from/to must be unix seconds, at most two days apart"})
		return
	}
	limit := clampInt(c.Query("limit"), 200, 1, 500)
	shots, err := h.store.AgentScreenshots(c.Request.Context(), businessID, userID, from, to, limit)
	if err != nil {
		serverError(c, err)
		return
	}
	exp := h.now().Add(h.ttl).Unix()
	origin := h.origin(c)
	type row struct {
		store.AgentScreenshot
		ImageURL string `json:"image_url"`
	}
	out := make([]row, 0, len(shots))
	for _, shot := range shots {
		id := strings.ToLower(shot.ClientUUID)
		out = append(out, row{shot, origin + "/v1/agent/shots/" + id + "?exp=" + strconv.FormatInt(exp, 10) + "&sig=" + h.sign(id, exp)})
	}
	c.JSON(http.StatusOK, gin.H{"screenshots": out, "expires_at": exp})
}

// Image streams one screenshot for a valid, unexpired signed link.
func (h *AgentScreenshotHandler) Image(c *gin.Context) {
	id := strings.ToLower(c.Param("id"))
	if !agentShotID.MatchString(id) || !h.verify(id, c.Query("exp"), c.Query("sig")) {
		c.JSON(http.StatusForbidden, gin.H{"error": "link expired or invalid"})
		return
	}
	relPath, err := h.store.ScreenshotPathByUUID(c.Request.Context(), id)
	if errors.Is(err, store.ErrNotFound) {
		c.JSON(http.StatusNotFound, gin.H{"error": "not found"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	f, err := h.files.Open(relPath)
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "not found"})
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		serverError(c, err)
		return
	}
	c.Header("Cache-Control", "private, max-age=86400")
	c.Header("X-Content-Type-Options", "nosniff")
	c.DataFromReader(http.StatusOK, fi.Size(), "image/webp", f, nil)
}
