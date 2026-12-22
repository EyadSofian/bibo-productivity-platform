package auth

import (
	"errors"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// Token kinds. Access tokens authorize API calls; refresh tokens mint new access
// tokens. Each token carries its kind so one can't be used in place of the other.
const (
	kindAccess  = "access"
	kindRefresh = "refresh"
)

const (
	accessTTL  = 15 * time.Minute
	refreshTTL = 30 * 24 * time.Hour
)

// ErrInvalidToken is returned for any malformed, expired, or wrong-kind token.
var ErrInvalidToken = errors.New("invalid token")

// Manager issues and verifies JWTs with a shared secret.
type Manager struct {
	secret  []byte
	checker SessionChecker
	cache   *sessionCache
}

// NewManager builds a token manager from the configured signing secret.
func NewManager(secret string) *Manager {
	return &Manager{secret: []byte(secret)}
}

type claims struct {
	Kind string `json:"kind"`
	// Sid binds the token to a server-side authentication session
	// (authentication_sessions). Absent on tokens minted before sessions
	// existed; those keep working and are upgraded on their next refresh.
	Sid string `json:"sid,omitempty"`
	jwt.RegisteredClaims
}

// Claims is the verified content of a token.
type Claims struct {
	UserID    string
	SessionID string // "" for legacy tokens
	TokenID   string // refresh jti; set on both tokens of a session-bound pair
}

// SessionSpec describes the server-side session a token pair is bound to.
type SessionSpec struct {
	SessionID  string
	RefreshJTI string
	RefreshTTL time.Duration // <= 0 uses the default 30 days
}

// TokenPair is what login/refresh return to the client.
type TokenPair struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	ExpiresIn    int    `json:"expires_in"` // access token lifetime, seconds
}

// Issue mints a fresh access + refresh pair for the given user id.
func (m *Manager) Issue(userID string) (TokenPair, error) {
	access, err := m.sign(userID, kindAccess, accessTTL)
	if err != nil {
		return TokenPair{}, err
	}
	refresh, err := m.sign(userID, kindRefresh, refreshTTL)
	if err != nil {
		return TokenPair{}, err
	}
	return TokenPair{
		AccessToken:  access,
		RefreshToken: refresh,
		ExpiresIn:    int(accessTTL.Seconds()),
	}, nil
}

// IssueSession mints a pair bound to a server-side session. The refresh token
// carries the session's current refresh jti so rotation and reuse can be
// detected; the access token carries it too, so its first use proves the client
// received the pair.
func (m *Manager) IssueSession(userID string, spec SessionSpec) (TokenPair, error) {
	ttl := spec.RefreshTTL
	if ttl <= 0 || ttl > refreshTTL*3 {
		ttl = refreshTTL
	}
	access, err := m.signWith(userID, kindAccess, accessTTL, spec.SessionID, spec.RefreshJTI)
	if err != nil {
		return TokenPair{}, err
	}
	refresh, err := m.signWith(userID, kindRefresh, ttl, spec.SessionID, spec.RefreshJTI)
	if err != nil {
		return TokenPair{}, err
	}
	return TokenPair{AccessToken: access, RefreshToken: refresh, ExpiresIn: int(accessTTL.Seconds())}, nil
}

func (m *Manager) sign(userID, kind string, ttl time.Duration) (string, error) {
	return m.signWith(userID, kind, ttl, "", "")
}

func (m *Manager) signWith(userID, kind string, ttl time.Duration, sid, jti string) (string, error) {
	now := time.Now()
	t := jwt.NewWithClaims(jwt.SigningMethodHS256, claims{
		Kind: kind,
		Sid:  sid,
		RegisteredClaims: jwt.RegisteredClaims{
			Subject:   userID,
			ID:        jti,
			IssuedAt:  jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(now.Add(ttl)),
		},
	})
	return t.SignedString(m.secret)
}

// ParseAccessClaims validates an access token and returns its claims.
func (m *Manager) ParseAccessClaims(token string) (Claims, error) {
	return m.parseClaims(token, kindAccess)
}

// ParseRefreshClaims validates a refresh token and returns its claims.
func (m *Manager) ParseRefreshClaims(token string) (Claims, error) {
	return m.parseClaims(token, kindRefresh)
}

// ParseAccess validates an access token and returns its user id.
func (m *Manager) ParseAccess(token string) (string, error) {
	return m.parse(token, kindAccess)
}

// ParseRefresh validates a refresh token and returns its user id.
func (m *Manager) ParseRefresh(token string) (string, error) {
	return m.parse(token, kindRefresh)
}

func (m *Manager) parse(token, wantKind string) (string, error) {
	c, err := m.parseClaims(token, wantKind)
	return c.UserID, err
}

func (m *Manager) parseClaims(token, wantKind string) (Claims, error) {
	c := &claims{}
	parsed, err := jwt.ParseWithClaims(token, c, func(t *jwt.Token) (any, error) {
		if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok {
			return nil, ErrInvalidToken
		}
		return m.secret, nil
	})
	if err != nil || !parsed.Valid || c.Kind != wantKind || c.Subject == "" {
		return Claims{}, ErrInvalidToken
	}
	return Claims{UserID: c.Subject, SessionID: c.Sid, TokenID: c.ID}, nil
}
