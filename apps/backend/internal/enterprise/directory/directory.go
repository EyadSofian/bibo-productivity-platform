// Package directory is a vendor-neutral LDAP client used both by the backend
// (direct mode) and by the Enterprise Directory Connector (private networks).
//
// Nothing here assumes a particular server: every attribute and filter comes
// from Config, so OpenLDAP (uid/mail/entryUUID), 389 Directory Server
// (uid/mail/nsUniqueId), FreeIPA (ipaUniqueID) and others are all configuration.
//
// Security rules enforced in this package, not left to callers:
//   - transport is LDAPS or StartTLS, certificates are always verified;
//   - user input is escaped before it reaches a filter;
//   - an empty password never reaches a bind (it would be an unauthenticated bind);
//   - a user search must match exactly one entry;
//   - the user's bind runs on its own connection, never the service connection.
package directory

import (
	"context"
	"errors"
	"fmt"
	"strings"
)

// Security modes. Plain LDAP is intentionally not representable.
const (
	SecurityLDAPS    = "ldaps"
	SecurityStartTLS = "starttls"
)

// Typed failures. Callers map these to user-facing outcomes; the distinction
// between "unavailable" and "invalid credentials" is what keeps an outage from
// looking like a wave of bad passwords (and from ever failing open).
var (
	ErrUnavailable        = errors.New("directory unavailable")
	ErrTLS                = errors.New("directory TLS verification failed")
	ErrServiceBind        = errors.New("directory service bind rejected")
	ErrInvalidCredentials = errors.New("invalid credentials")
	ErrUserNotFound       = errors.New("directory user not found")
	ErrAmbiguous          = errors.New("directory search matched more than one entry")
	ErrConfig             = errors.New("invalid directory configuration")
	ErrMissingImmutableID = errors.New("directory entry has no immutable identifier")
)

// Config is everything needed to talk to one directory. BindPassword is the
// only secret; it is never serialized by this package.
type Config struct {
	Host      string `json:"host"`
	Port      int    `json:"port"`
	Security  string `json:"security"`
	CACertPEM string `json:"ca_cert_pem"`

	BindDN       string `json:"bind_dn"`
	BindPassword string `json:"-"`

	BaseDN          string `json:"base_dn"`
	UserSearchBase  string `json:"user_search_base"`
	GroupSearchBase string `json:"group_search_base"`

	Mapping Mapping `json:"mapping"`

	ConnectTimeoutS int `json:"connect_timeout_s"`
	SearchTimeoutS  int `json:"search_timeout_s"`

	// Network policy. Direct mode from a cloud host refuses private targets;
	// the connector (inside the customer network) allows them.
	AllowPrivateTargets bool  `json:"-"`
	AllowedPorts        []int `json:"-"`
}

// Mapping is the non-secret, per-tenant schema description. It is what the
// backend sends to a connector with each operation.
type Mapping struct {
	UserFilter         string `json:"user_filter"`      // must contain {username}
	UserListFilter     string `json:"user_list_filter"` // for sync / preview
	GroupFilter        string `json:"group_filter"`
	UserDisabledFilter string `json:"user_disabled_filter"` // optional
	AttrUsername       string `json:"attr_username"`
	AttrEmail          string `json:"attr_email"`
	AttrDisplayName    string `json:"attr_display_name"`
	AttrEmployeeID     string `json:"attr_employee_id"`
	AttrImmutableID    string `json:"attr_immutable_id"`
	AttrMemberOf       string `json:"attr_member_of"`
	AttrGroupMember    string `json:"attr_group_member"`
	AttrGroupName      string `json:"attr_group_name"`
	AttrDepartment     string `json:"attr_department"`
	AttrManager        string `json:"attr_manager"`
	UserSearchBase     string `json:"user_search_base"`
	GroupSearchBase    string `json:"group_search_base"`
	BaseDN             string `json:"base_dn"`
}

// Entry is a directory user with mapped attributes.
type Entry struct {
	DN             string   `json:"dn"`
	ExternalID     string   `json:"external_id"`
	Username       string   `json:"username"`
	Email          string   `json:"email"`
	DisplayName    string   `json:"display_name"`
	EmployeeNumber string   `json:"employee_number"`
	Department     string   `json:"department"`
	Manager        string   `json:"manager"`
	Groups         []string `json:"groups"`
	Disabled       bool     `json:"disabled"`
}

// Group is a directory group.
type Group struct {
	DN          string `json:"dn"`
	Name        string `json:"name"`
	MemberCount int    `json:"member_count"`
}

// TestKind enumerates the admin diagnostics.
type TestKind string

const (
	TestConnection  TestKind = "connection"
	TestTLS         TestKind = "tls"
	TestServiceBind TestKind = "service_bind"
	TestUserSearch  TestKind = "user_search"
	TestGroupSearch TestKind = "group_search"
	TestMapping     TestKind = "mapping"
)

// TestResult is a sanitized diagnostic. Detail never contains a credential.
type TestResult struct {
	Kind    TestKind `json:"kind"`
	OK      bool     `json:"ok"`
	Code    string   `json:"code,omitempty"`
	Detail  string   `json:"detail"`
	Entries []Entry  `json:"entries,omitempty"`
	Groups  []Group  `json:"groups,omitempty"`
	TLS     *TLSInfo `json:"tls,omitempty"`
	Missing []string `json:"missing_attributes,omitempty"`
}

// TLSInfo describes the verified server certificate.
type TLSInfo struct {
	Subject  string   `json:"subject"`
	Issuer   string   `json:"issuer"`
	NotAfter string   `json:"not_after"`
	DNSNames []string `json:"dns_names"`
	Version  string   `json:"version"`
}

// Directory is implemented by the direct LDAP client and by the connector
// proxy, so the identity service is agnostic to how the directory is reached.
type Directory interface {
	Authenticate(ctx context.Context, username, password string) (Entry, error)
	LookupUser(ctx context.Context, username string) (Entry, error)
	ListUsers(ctx context.Context, limit int) ([]Entry, error)
	ListGroups(ctx context.Context, limit int) ([]Group, error)
	Test(ctx context.Context, kind TestKind, username string) (TestResult, error)
}

// Code maps an error to a stable machine-readable code.
func Code(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, ErrTLS):
		return "DIRECTORY_TLS_FAILED"
	case errors.Is(err, ErrServiceBind):
		return "DIRECTORY_SERVICE_BIND_FAILED"
	case errors.Is(err, ErrUnavailable):
		return "DIRECTORY_UNAVAILABLE"
	case errors.Is(err, ErrInvalidCredentials), errors.Is(err, ErrUserNotFound):
		return "INVALID_CREDENTIALS"
	case errors.Is(err, ErrAmbiguous):
		return "DIRECTORY_AMBIGUOUS"
	case errors.Is(err, ErrConfig):
		return "DIRECTORY_CONFIG_INVALID"
	case errors.Is(err, ErrMissingImmutableID):
		return "DIRECTORY_IMMUTABLE_ID_MISSING"
	default:
		return "DIRECTORY_ERROR"
	}
}

// FromCode is the inverse of Code, used by the connector proxy to turn a
// remote failure back into the same sentinel.
func FromCode(code, msg string) error {
	var base error
	switch code {
	case "DIRECTORY_TLS_FAILED":
		base = ErrTLS
	case "DIRECTORY_SERVICE_BIND_FAILED":
		base = ErrServiceBind
	case "DIRECTORY_UNAVAILABLE":
		base = ErrUnavailable
	case "INVALID_CREDENTIALS":
		base = ErrInvalidCredentials
	case "DIRECTORY_AMBIGUOUS":
		base = ErrAmbiguous
	case "DIRECTORY_CONFIG_INVALID":
		base = ErrConfig
	case "DIRECTORY_IMMUTABLE_ID_MISSING":
		base = ErrMissingImmutableID
	default:
		base = ErrUnavailable
	}
	if msg == "" {
		return base
	}
	return fmt.Errorf("%w: %s", base, sanitize(msg))
}

// sanitize keeps error text short and single-line for logs and the admin UI.
func sanitize(s string) string {
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, s)
	if len(s) > 300 {
		s = s[:300]
	}
	return s
}
