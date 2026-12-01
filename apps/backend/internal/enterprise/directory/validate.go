package directory

import (
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"net"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/go-ldap/ldap/v3"
)

// attrRe is an LDAP attribute description: a descriptor or a numeric OID,
// optionally with options (e.g. "cn;lang-en"). Anything else is rejected so an
// attribute name can never smuggle filter syntax.
var attrRe = regexp.MustCompile(`^([A-Za-z][A-Za-z0-9-]{0,63}|[0-9]+(\.[0-9]+){1,40})(;[A-Za-z0-9-]{1,32}){0,4}$`)

// hostRe accepts DNS names; IP literals are checked separately.
var hostRe = regexp.MustCompile(`^(?i)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$`)

const usernamePlaceholder = "{username}"

// MaxUsernameLen bounds directory login names.
const MaxUsernameLen = 256

// ValidAttr reports whether s is a safe attribute description.
func ValidAttr(s string) bool { return attrRe.MatchString(s) }

// ValidateConnection checks the transport half of a Config.
func ValidateConnection(c Config) error {
	var errs []string
	host := strings.TrimSpace(c.Host)
	if host == "" {
		errs = append(errs, "host is required")
	} else if ip := net.ParseIP(host); ip == nil && !hostRe.MatchString(host) {
		errs = append(errs, "host must be a DNS name or IP address")
	}
	if c.Port < 1 || c.Port > 65535 {
		errs = append(errs, "port must be 1-65535")
	}
	if c.Security != SecurityLDAPS && c.Security != SecurityStartTLS {
		errs = append(errs, "security must be ldaps or starttls (plaintext LDAP is not supported)")
	}
	if strings.TrimSpace(c.CACertPEM) != "" {
		if _, err := ParseCAPool(c.CACertPEM); err != nil {
			errs = append(errs, err.Error())
		}
	}
	if c.BindDN != "" {
		if _, err := ldap.ParseDN(c.BindDN); err != nil {
			errs = append(errs, "bind DN is not a valid DN")
		}
	}
	if len(errs) > 0 {
		return fmt.Errorf("%w: %s", ErrConfig, strings.Join(errs, "; "))
	}
	return nil
}

// ValidateMapping checks every attribute name, DN and filter template.
func ValidateMapping(m Mapping) error {
	var errs []string
	attrs := map[string]string{
		"username attribute":     m.AttrUsername,
		"immutable id attribute": m.AttrImmutableID,
		"group name attribute":   m.AttrGroupName,
	}
	optional := map[string]string{
		"email attribute":        m.AttrEmail,
		"display name attribute": m.AttrDisplayName,
		"employee id attribute":  m.AttrEmployeeID,
		"member-of attribute":    m.AttrMemberOf,
		"group member attribute": m.AttrGroupMember,
		"department attribute":   m.AttrDepartment,
		"manager attribute":      m.AttrManager,
	}
	for label, v := range attrs {
		if !ValidAttr(v) {
			errs = append(errs, label+" is required and must be a valid attribute name")
		}
	}
	for label, v := range optional {
		if v != "" && !ValidAttr(v) {
			errs = append(errs, label+" is not a valid attribute name")
		}
	}
	if m.AttrMemberOf == "" && m.AttrGroupMember == "" {
		errs = append(errs, "either a member-of attribute or a group member attribute is required")
	}
	for label, dn := range map[string]string{"base DN": m.BaseDN, "user search base": m.UserSearchBase, "group search base": m.GroupSearchBase} {
		if dn == "" {
			if label == "base DN" {
				errs = append(errs, "base DN is required")
			}
			continue
		}
		if _, err := ldap.ParseDN(dn); err != nil {
			errs = append(errs, label+" is not a valid DN")
		}
	}
	if strings.Count(m.UserFilter, usernamePlaceholder) < 1 {
		errs = append(errs, "user filter must contain {username}")
	} else if _, err := ldap.CompileFilter(strings.ReplaceAll(m.UserFilter, usernamePlaceholder, "x")); err != nil {
		errs = append(errs, "user filter is not a valid LDAP filter")
	}
	for label, f := range map[string]string{"user list filter": m.UserListFilter, "group filter": m.GroupFilter} {
		if _, err := ldap.CompileFilter(f); err != nil {
			errs = append(errs, label+" is not a valid LDAP filter")
		}
	}
	if m.UserDisabledFilter != "" {
		if _, err := ldap.CompileFilter(m.UserDisabledFilter); err != nil {
			errs = append(errs, "disabled-user filter is not a valid LDAP filter")
		}
	}
	if len(errs) > 0 {
		return fmt.Errorf("%w: %s", ErrConfig, strings.Join(errs, "; "))
	}
	return nil
}

// ValidUsername rejects input that has no business in a directory login name.
// Escaping already neutralizes filter metacharacters; this is defence in depth
// and keeps NUL/control bytes out of the wire protocol and the logs.
func ValidUsername(u string) bool {
	if u == "" || len(u) > MaxUsernameLen || !utf8.ValidString(u) {
		return false
	}
	for _, r := range u {
		if unicode.IsControl(r) {
			return false
		}
	}
	return strings.TrimSpace(u) == u
}

// UserFilter substitutes an escaped username into the configured template.
func UserFilter(template, username string) (string, error) {
	if !ValidUsername(username) {
		return "", ErrInvalidCredentials
	}
	f := strings.ReplaceAll(template, usernamePlaceholder, ldap.EscapeFilter(username))
	if _, err := ldap.CompileFilter(f); err != nil {
		return "", fmt.Errorf("%w: user filter", ErrConfig)
	}
	return f, nil
}

// ParseCAPool parses one or more PEM certificates.
func ParseCAPool(pemText string) (*x509.CertPool, error) {
	pool := x509.NewCertPool()
	rest := []byte(pemText)
	n := 0
	for {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			break
		}
		if block.Type != "CERTIFICATE" {
			continue
		}
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			return nil, fmt.Errorf("CA certificate is not a valid X.509 certificate")
		}
		pool.AddCert(cert)
		n++
	}
	if n == 0 {
		return nil, fmt.Errorf("CA certificate must contain at least one PEM CERTIFICATE block")
	}
	return pool, nil
}

// NormalizeDN lowercases attribute types and values and removes insignificant
// whitespace so group DNs can be compared reliably. Unparseable input falls
// back to a lowercase trim (it will simply never match a valid DN).
func NormalizeDN(dn string) string {
	parsed, err := ldap.ParseDN(dn)
	if err != nil {
		return strings.ToLower(strings.TrimSpace(dn))
	}
	rdns := make([]string, 0, len(parsed.RDNs))
	for _, rdn := range parsed.RDNs {
		parts := make([]string, 0, len(rdn.Attributes))
		for _, a := range rdn.Attributes {
			parts = append(parts, strings.ToLower(a.Type)+"="+strings.ToLower(a.Value))
		}
		rdns = append(rdns, strings.Join(parts, "+"))
	}
	return strings.Join(rdns, ",")
}

// UnderBase reports whether dn is equal to or beneath base.
func UnderBase(dn, base string) bool {
	d, b := NormalizeDN(dn), NormalizeDN(base)
	if b == "" {
		return false
	}
	return d == b || strings.HasSuffix(d, ","+b)
}
