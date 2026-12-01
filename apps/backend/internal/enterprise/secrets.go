// Package enterprise implements Enterprise Managed Mode: authentication
// providers, LDAP provisioning and sync, the directory connector hub, device
// enrollment helpers, and secret handling. See docs/adr/0005.
package enterprise

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base32"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
)

// ErrNoSecretKey means ENTERPRISE_SECRET_KEY is not configured; anything that
// would store a secret refuses rather than storing it unprotected.
var ErrNoSecretKey = errors.New("ENTERPRISE_SECRET_KEY is not configured")

// ErrSealed means a ciphertext failed authentication (wrong key, tampering,
// or a row copied from another tenant: the AAD binds it to its owner).
var ErrSealed = errors.New("sealed secret could not be opened")

const sealVersion byte = 1

// SecretBox seals small secrets (LDAP bind passwords) with AES-256-GCM.
type SecretBox struct {
	aead cipher.AEAD
}

// NewSecretBox parses a base64 (std or url, padded or not) 32-byte key. An
// empty key returns (nil, nil): the feature is then unable to store secrets.
func NewSecretBox(encoded string) (*SecretBox, error) {
	encoded = strings.TrimSpace(encoded)
	if encoded == "" {
		return nil, nil
	}
	var key []byte
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		if k, err := enc.DecodeString(encoded); err == nil {
			key = k
			break
		}
	}
	if len(key) != 32 {
		return nil, fmt.Errorf("ENTERPRISE_SECRET_KEY must be 32 bytes, base64-encoded")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return &SecretBox{aead: aead}, nil
}

// Seal encrypts plaintext bound to aad (e.g. "business-id|ldap-bind").
func (b *SecretBox) Seal(plaintext []byte, aad string) ([]byte, error) {
	if b == nil {
		return nil, ErrNoSecretKey
	}
	nonce := make([]byte, b.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	out := append([]byte{sealVersion}, nonce...)
	return b.aead.Seal(out, nonce, plaintext, []byte(aad)), nil
}

// Open decrypts a value produced by Seal with the same aad.
func (b *SecretBox) Open(sealed []byte, aad string) ([]byte, error) {
	if b == nil {
		return nil, ErrNoSecretKey
	}
	ns := b.aead.NonceSize()
	if len(sealed) < 1+ns+b.aead.Overhead() || sealed[0] != sealVersion {
		return nil, ErrSealed
	}
	pt, err := b.aead.Open(nil, sealed[1:1+ns], sealed[1+ns:], []byte(aad))
	if err != nil {
		return nil, ErrSealed
	}
	return pt, nil
}

// BindAAD is the associated data for an organization's LDAP bind password.
func BindAAD(businessID string) string { return businessID + "|ldap-bind" }

// Token prefixes make leaked credentials greppable and self-describing.
const (
	PrefixEnrollment = "bet_" // enterprise enrollment token
	PrefixDevice     = "bds_" // device secret
	PrefixConnector  = "bdc_" // directory connector token
)

var tokenEncoding = base32.StdEncoding.WithPadding(base32.NoPadding)

// NewToken returns a random credential (prefix + 160 bits base32), its
// SHA-256 hash for storage, and a short display prefix safe to show in UIs.
func NewToken(prefix string) (token string, hash []byte, display string, err error) {
	raw := make([]byte, 20)
	if _, err = rand.Read(raw); err != nil {
		return "", nil, "", err
	}
	token = prefix + strings.ToLower(tokenEncoding.EncodeToString(raw))
	return token, HashToken(token), token[:len(prefix)+6], nil
}

// HashToken is the storage form of a credential. Tokens are high-entropy, so
// a fast hash is appropriate (no offline guessing is feasible).
func HashToken(token string) []byte {
	h := sha256.Sum256([]byte(strings.TrimSpace(token)))
	return h[:]
}

// HasPrefix reports whether token carries the expected prefix.
func HasPrefix(token, prefix string) bool {
	return strings.HasPrefix(strings.TrimSpace(token), prefix) && len(strings.TrimSpace(token)) > len(prefix)+16
}

// EqualHash compares two hashes in constant time.
func EqualHash(a, b []byte) bool { return subtle.ConstantTimeCompare(a, b) == 1 }
