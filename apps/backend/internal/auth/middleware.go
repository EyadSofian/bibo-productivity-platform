package auth

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/getsentry/sentry-go"
	sentrygin "github.com/getsentry/sentry-go/gin"
	"github.com/gin-gonic/gin"
)

const (
	contextUserID    = "user_id"
	contextSessionID = "session_id"
)

// SessionChecker reports whether a server-side session is still usable
// (exists, not revoked, not expired, and its membership is still active).
type SessionChecker interface {
	SessionActive(ctx context.Context, sessionID string) (bool, error)
}

// RefreshConfirmer records that a client received the token pair issued with
// refreshJTI. Optional: used when the SessionChecker also implements it.
type RefreshConfirmer interface {
	ConfirmRefresh(ctx context.Context, sessionID, refreshJTI string) error
}

// confirmTimeout bounds the background confirmation write.
const confirmTimeout = 10 * time.Second

// maxConfirmed bounds the remembered confirmations; past it they are dropped
// and simply written again (a no-op in the database).
const maxConfirmed = 10000

// sessionCacheTTL bounds how long a revoked session can keep using an access
// token it already holds. Without a checker the bound is the 15-minute access
// TTL; with one it is this.
const sessionCacheTTL = 30 * time.Second

type sessionCacheEntry struct {
	active  bool
	checked time.Time
}

type sessionCache struct {
	mu      sync.Mutex
	entries map[string]sessionCacheEntry
	last    time.Time
	// confirmed maps a session to the refresh jti last confirmed for it.
	confirmed map[string]string
}

// SetSessionChecker enables revocation checks for sid-bearing access tokens.
func (m *Manager) SetSessionChecker(c SessionChecker) {
	m.checker = c
	m.cache = &sessionCache{entries: map[string]sessionCacheEntry{}, confirmed: map[string]string{}}
}

// ForgetSession drops a cached verdict so a revocation takes effect at once on
// this instance.
func (m *Manager) ForgetSession(sessionID string) {
	if m.cache == nil {
		return
	}
	m.cache.mu.Lock()
	delete(m.cache.entries, sessionID)
	delete(m.cache.confirmed, sessionID)
	m.cache.mu.Unlock()
}

// confirmRefresh records, off the request path, that the client holds the pair
// this access token came from. Losing a confirmation is harmless: the previous
// refresh token just stays usable a little longer.
func (m *Manager) confirmRefresh(sid, jti string) {
	confirmer, ok := m.checker.(RefreshConfirmer)
	if !ok || jti == "" {
		return
	}
	m.cache.mu.Lock()
	if m.cache.confirmed[sid] == jti {
		m.cache.mu.Unlock()
		return
	}
	if len(m.cache.confirmed) >= maxConfirmed {
		clear(m.cache.confirmed)
	}
	m.cache.confirmed[sid] = jti
	m.cache.mu.Unlock()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), confirmTimeout)
		defer cancel()
		if err := confirmer.ConfirmRefresh(ctx, sid, jti); err != nil {
			// Forget it so a later request tries again.
			m.cache.mu.Lock()
			if m.cache.confirmed[sid] == jti {
				delete(m.cache.confirmed, sid)
			}
			m.cache.mu.Unlock()
		}
	}()
}

func (m *Manager) sessionActive(ctx context.Context, sid string) (bool, error) {
	now := time.Now()
	m.cache.mu.Lock()
	if e, ok := m.cache.entries[sid]; ok && now.Sub(e.checked) < sessionCacheTTL {
		m.cache.mu.Unlock()
		return e.active, nil
	}
	// Bounded memory: sweep expired verdicts at most once per TTL.
	if now.Sub(m.cache.last) > sessionCacheTTL {
		for k, e := range m.cache.entries {
			if now.Sub(e.checked) >= sessionCacheTTL {
				delete(m.cache.entries, k)
			}
		}
		m.cache.last = now
	}
	m.cache.mu.Unlock()

	active, err := m.checker.SessionActive(ctx, sid)
	if err != nil {
		return false, err
	}
	m.cache.mu.Lock()
	m.cache.entries[sid] = sessionCacheEntry{active: active, checked: now}
	m.cache.mu.Unlock()
	return active, nil
}

// Required is middleware that rejects requests without a valid access token and
// stores the authenticated user id in the context.
func (m *Manager) Required() gin.HandlerFunc {
	return func(c *gin.Context) {
		header := c.GetHeader("Authorization")
		token, ok := strings.CutPrefix(header, "Bearer ")
		if !ok || token == "" {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "missing bearer token"})
			return
		}
		cl, err := m.ParseAccessClaims(token)
		if err != nil {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "invalid token"})
			return
		}
		if cl.SessionID != "" && m.checker != nil {
			active, err := m.sessionActive(c.Request.Context(), cl.SessionID)
			if err != nil {
				// Fail closed, but retryable: a database blip must not be
				// mistaken by agents for a definitive sign-out.
				c.AbortWithStatusJSON(http.StatusServiceUnavailable, gin.H{"error": "session check unavailable"})
				return
			}
			if !active {
				c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "session revoked"})
				return
			}
			m.confirmRefresh(cl.SessionID, cl.TokenID)
		}
		c.Set(contextUserID, cl.UserID)
		if cl.SessionID != "" {
			c.Set(contextSessionID, cl.SessionID)
		}
		// Tag this request's Sentry scope so any captured error/panic is attributed
		// to the authenticated user. No-op when Sentry is disabled (hub is nil).
		if hub := sentrygin.GetHubFromContext(c); hub != nil {
			hub.Scope().SetUser(sentry.User{ID: cl.UserID})
		}
		c.Next()
	}
}

// UserID returns the authenticated user id set by Required. The bool is false if
// the request was not authenticated.
func UserID(c *gin.Context) (string, bool) {
	v, ok := c.Get(contextUserID)
	if !ok {
		return "", false
	}
	id, ok := v.(string)
	return id, ok
}

// SessionID returns the server-side session id of the access token, or "" for
// legacy tokens.
func SessionID(c *gin.Context) string {
	v, _ := c.Get(contextSessionID)
	s, _ := v.(string)
	return s
}
