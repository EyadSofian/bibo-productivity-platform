package directory

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/go-ldap/ldap/v3"
)

// Client is the direct LDAP implementation of Directory.
type Client struct {
	cfg Config
}

// NewClient validates the configuration and returns a client. No network I/O.
func NewClient(cfg Config) (*Client, error) {
	if err := ValidateConnection(cfg); err != nil {
		return nil, err
	}
	if err := ValidateMapping(cfg.Mapping); err != nil {
		return nil, err
	}
	if cfg.Mapping.BaseDN == "" {
		cfg.Mapping.BaseDN = cfg.BaseDN
	}
	return &Client{cfg: cfg}, nil
}

func (c *Client) searchTimeout() time.Duration {
	return time.Duration(clamp(c.cfg.SearchTimeoutS, 1, 120, 15)) * time.Second
}

func (c *Client) tlsConfig() (*tls.Config, error) {
	tc := &tls.Config{
		ServerName: c.cfg.Host,
		MinVersion: tls.VersionTLS12,
	}
	if strings.TrimSpace(c.cfg.CACertPEM) != "" {
		pool, err := x509.SystemCertPool()
		if err != nil || pool == nil {
			pool = x509.NewCertPool()
		}
		if _, err := ParseCAPool(c.cfg.CACertPEM); err != nil {
			return nil, fmt.Errorf("%w: %v", ErrConfig, err)
		}
		// Custom CA is added to (not substituted for) the system roots.
		for _, cert := range extraCerts(c.cfg.CACertPEM) {
			pool.AddCert(cert)
		}
		tc.RootCAs = pool
	}
	return tc, nil
}

func extraCerts(pemText string) []*x509.Certificate {
	var out []*x509.Certificate
	rest := []byte(pemText)
	for {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			return out
		}
		if block.Type != "CERTIFICATE" {
			continue
		}
		if cert, err := x509.ParseCertificate(block.Bytes); err == nil {
			out = append(out, cert)
		}
	}
}

// connect opens a TLS-protected, not-yet-bound connection.
func (c *Client) connect(ctx context.Context) (*ldap.Conn, *tls.ConnectionState, error) {
	tc, err := c.tlsConfig()
	if err != nil {
		return nil, nil, err
	}
	raw, err := safeDial(ctx, c.cfg)
	if err != nil {
		return nil, nil, err
	}
	deadline := time.Now().Add(time.Duration(clamp(c.cfg.ConnectTimeoutS, 1, 60, 10)) * time.Second)
	switch c.cfg.Security {
	case SecurityLDAPS:
		tconn := tls.Client(raw, tc)
		_ = tconn.SetDeadline(deadline)
		if err := tconn.HandshakeContext(ctx); err != nil {
			_ = raw.Close()
			return nil, nil, classifyTLS(err)
		}
		_ = tconn.SetDeadline(time.Time{})
		conn := ldap.NewConn(tconn, true)
		conn.Start()
		conn.SetTimeout(c.searchTimeout())
		st := tconn.ConnectionState()
		return conn, &st, nil
	case SecurityStartTLS:
		conn := ldap.NewConn(raw, false)
		conn.Start()
		conn.SetTimeout(c.searchTimeout())
		if err := conn.StartTLS(tc); err != nil {
			conn.Close()
			return nil, nil, classifyTLS(err)
		}
		st, ok := conn.TLSConnectionState()
		if !ok {
			conn.Close()
			return nil, nil, fmt.Errorf("%w: StartTLS did not establish TLS", ErrTLS)
		}
		return conn, &st, nil
	default:
		_ = raw.Close()
		return nil, nil, fmt.Errorf("%w: unsupported security mode", ErrConfig)
	}
}

func classifyTLS(err error) error {
	var unknown x509.UnknownAuthorityError
	var host x509.HostnameError
	var invalid x509.CertificateInvalidError
	var verify *tls.CertificateVerificationError
	var rec tls.RecordHeaderError
	switch {
	case errors.As(err, &unknown), errors.As(err, &host), errors.As(err, &invalid), errors.As(err, &verify):
		return fmt.Errorf("%w: %v", ErrTLS, sanitize(err.Error()))
	case errors.As(err, &rec):
		return fmt.Errorf("%w: server did not speak TLS", ErrTLS)
	}
	var ne net.Error
	if errors.As(err, &ne) {
		return fmt.Errorf("%w: %v", ErrUnavailable, sanitize(err.Error()))
	}
	if ldap.IsErrorWithCode(err, ldap.ErrorNetwork) {
		return fmt.Errorf("%w: network", ErrUnavailable)
	}
	if strings.Contains(err.Error(), "certificate") || strings.Contains(err.Error(), "x509") {
		return fmt.Errorf("%w: %v", ErrTLS, sanitize(err.Error()))
	}
	return fmt.Errorf("%w: %v", ErrUnavailable, sanitize(err.Error()))
}

// serviceConn returns a connection bound as the read-only service account.
func (c *Client) serviceConn(ctx context.Context) (*ldap.Conn, *tls.ConnectionState, error) {
	if c.cfg.BindDN == "" || c.cfg.BindPassword == "" {
		return nil, nil, fmt.Errorf("%w: a service bind DN and password are required", ErrConfig)
	}
	conn, st, err := c.connect(ctx)
	if err != nil {
		return nil, nil, err
	}
	if err := conn.Bind(c.cfg.BindDN, c.cfg.BindPassword); err != nil {
		conn.Close()
		if isNetwork(err) {
			return nil, nil, fmt.Errorf("%w: bind", ErrUnavailable)
		}
		return nil, nil, ErrServiceBind
	}
	return conn, st, nil
}

func isNetwork(err error) bool {
	if ldap.IsErrorWithCode(err, ldap.ErrorNetwork) || ldap.IsErrorWithCode(err, ldap.LDAPResultBusy) ||
		ldap.IsErrorWithCode(err, ldap.LDAPResultUnavailable) ||
		ldap.IsErrorWithCode(err, ldap.LDAPResultTimeLimitExceeded) {
		return true
	}
	var ne net.Error
	return errors.As(err, &ne)
}

func (c *Client) userBase() string {
	if c.cfg.Mapping.UserSearchBase != "" {
		return c.cfg.Mapping.UserSearchBase
	}
	return c.cfg.Mapping.BaseDN
}

func (c *Client) groupBase() string {
	if c.cfg.Mapping.GroupSearchBase != "" {
		return c.cfg.Mapping.GroupSearchBase
	}
	return c.cfg.Mapping.BaseDN
}

func (c *Client) userAttrs() []string {
	m := c.cfg.Mapping
	seen := map[string]bool{}
	var out []string
	for _, a := range []string{m.AttrUsername, m.AttrEmail, m.AttrDisplayName, m.AttrEmployeeID,
		m.AttrImmutableID, m.AttrMemberOf, m.AttrDepartment, m.AttrManager} {
		if a != "" && !seen[strings.ToLower(a)] {
			seen[strings.ToLower(a)] = true
			out = append(out, a)
		}
	}
	return out
}

func (c *Client) timeLimitSeconds() int { return int(c.searchTimeout() / time.Second) }

// findUser runs the escaped user filter and requires exactly one match.
func (c *Client) findUser(conn *ldap.Conn, username string) (*ldap.Entry, error) {
	filter, err := UserFilter(c.cfg.Mapping.UserFilter, username)
	if err != nil {
		return nil, err
	}
	req := ldap.NewSearchRequest(c.userBase(), ldap.ScopeWholeSubtree, ldap.NeverDerefAliases,
		2, c.timeLimitSeconds(), false, filter, c.userAttrs(), nil)
	res, err := conn.Search(req)
	if err != nil {
		// Size limit exceeded with limit 2 means at least two entries.
		if ldap.IsErrorWithCode(err, ldap.LDAPResultSizeLimitExceeded) {
			return nil, ErrAmbiguous
		}
		if isNetwork(err) {
			return nil, fmt.Errorf("%w: search", ErrUnavailable)
		}
		if ldap.IsErrorWithCode(err, ldap.LDAPResultNoSuchObject) {
			return nil, fmt.Errorf("%w: user search base does not exist", ErrConfig)
		}
		return nil, fmt.Errorf("%w: search failed", ErrUnavailable)
	}
	switch len(res.Entries) {
	case 0:
		return nil, ErrUserNotFound
	case 1:
		return res.Entries[0], nil
	default:
		return nil, ErrAmbiguous
	}
}

// Authenticate implements the directory half of the sign-in flow: service
// bind, escaped single-match search, then a separate bind as the user.
func (c *Client) Authenticate(ctx context.Context, username, password string) (Entry, error) {
	// An empty password is an unauthenticated bind (RFC 4513 §5.1.2), which
	// many servers answer with success. Reject it before any I/O.
	if password == "" || !ValidUsername(username) {
		return Entry{}, ErrInvalidCredentials
	}
	svc, _, err := c.serviceConn(ctx)
	if err != nil {
		return Entry{}, err
	}
	defer svc.Close()
	raw, err := c.findUser(svc, username)
	if err != nil {
		if errors.Is(err, ErrUserNotFound) {
			return Entry{}, ErrInvalidCredentials
		}
		return Entry{}, err
	}
	if raw.DN == "" {
		return Entry{}, ErrInvalidCredentials
	}

	// Separate connection for the user's bind: the service connection's bind
	// identity is never changed, and a failed user bind cannot poison it.
	userConn, _, err := c.connect(ctx)
	if err != nil {
		return Entry{}, err
	}
	defer userConn.Close()
	if err := userConn.Bind(raw.DN, password); err != nil {
		if isNetwork(err) {
			return Entry{}, fmt.Errorf("%w: bind", ErrUnavailable)
		}
		return Entry{}, ErrInvalidCredentials
	}
	// Belt and braces: confirm the server really authenticated the bind.
	if who, err := userConn.WhoAmI(nil); err == nil && who != nil && strings.TrimSpace(who.AuthzID) == "" {
		return Entry{}, ErrInvalidCredentials
	}

	return c.enrich(svc, raw)
}

// LookupUser resolves a user without authenticating them (sync, admin tests).
func (c *Client) LookupUser(ctx context.Context, username string) (Entry, error) {
	svc, _, err := c.serviceConn(ctx)
	if err != nil {
		return Entry{}, err
	}
	defer svc.Close()
	raw, err := c.findUser(svc, username)
	if err != nil {
		return Entry{}, err
	}
	return c.enrich(svc, raw)
}

func (c *Client) enrich(svc *ldap.Conn, raw *ldap.Entry) (Entry, error) {
	e, err := c.mapEntry(raw)
	if err != nil {
		return Entry{}, err
	}
	if len(e.Groups) == 0 && c.cfg.Mapping.AttrGroupMember != "" {
		groups, err := c.groupsOf(svc, raw.DN)
		if err != nil {
			return Entry{}, err
		}
		e.Groups = groups
	}
	if c.cfg.Mapping.UserDisabledFilter != "" {
		disabled, err := c.matchesBase(svc, raw.DN, c.cfg.Mapping.UserDisabledFilter)
		if err != nil {
			return Entry{}, err
		}
		e.Disabled = disabled
	}
	return e, nil
}

func (c *Client) matchesBase(conn *ldap.Conn, dn, filter string) (bool, error) {
	req := ldap.NewSearchRequest(dn, ldap.ScopeBaseObject, ldap.NeverDerefAliases, 1,
		c.timeLimitSeconds(), false, filter, []string{"1.1"}, nil)
	res, err := conn.Search(req)
	if err != nil {
		if ldap.IsErrorWithCode(err, ldap.LDAPResultNoSuchObject) {
			return false, nil
		}
		if isNetwork(err) {
			return false, fmt.Errorf("%w: search", ErrUnavailable)
		}
		return false, fmt.Errorf("%w: disabled-user filter search failed", ErrConfig)
	}
	return len(res.Entries) > 0, nil
}

func (c *Client) groupsOf(conn *ldap.Conn, userDN string) ([]string, error) {
	m := c.cfg.Mapping
	filter := fmt.Sprintf("(&%s(%s=%s))", m.GroupFilter, m.AttrGroupMember, ldap.EscapeFilter(userDN))
	req := ldap.NewSearchRequest(c.groupBase(), ldap.ScopeWholeSubtree, ldap.NeverDerefAliases,
		0, c.timeLimitSeconds(), false, filter, []string{"1.1"}, nil)
	res, err := conn.SearchWithPaging(req, 500)
	if err != nil {
		if isNetwork(err) {
			return nil, fmt.Errorf("%w: group search", ErrUnavailable)
		}
		return nil, fmt.Errorf("%w: group search failed", ErrConfig)
	}
	out := make([]string, 0, len(res.Entries))
	for _, g := range res.Entries {
		out = append(out, g.DN)
	}
	sort.Strings(out)
	return out, nil
}

func (c *Client) mapEntry(raw *ldap.Entry) (Entry, error) {
	m := c.cfg.Mapping
	get := func(attr string) string {
		if attr == "" {
			return ""
		}
		return strings.TrimSpace(raw.GetAttributeValue(attr))
	}
	id := immutableID(raw, m.AttrImmutableID)
	if id == "" {
		return Entry{}, ErrMissingImmutableID
	}
	e := Entry{
		DN:             raw.DN,
		ExternalID:     id,
		Username:       get(m.AttrUsername),
		Email:          strings.ToLower(get(m.AttrEmail)),
		DisplayName:    get(m.AttrDisplayName),
		EmployeeNumber: get(m.AttrEmployeeID),
		Department:     get(m.AttrDepartment),
		Manager:        get(m.AttrManager),
	}
	if m.AttrMemberOf != "" {
		e.Groups = append(e.Groups, raw.GetAttributeValues(m.AttrMemberOf)...)
		sort.Strings(e.Groups)
	}
	if e.DisplayName == "" {
		e.DisplayName = e.Username
	}
	return e, nil
}

// immutableID returns the identifier as text. Binary identifiers (objectGUID,
// some nsUniqueId deployments) are hex-encoded so they are stable and printable.
func immutableID(raw *ldap.Entry, attr string) string {
	b := raw.GetRawAttributeValue(attr)
	if len(b) == 0 {
		return ""
	}
	if utf8.Valid(b) && printable(string(b)) {
		return strings.TrimSpace(string(b))
	}
	return "hex:" + hex.EncodeToString(b)
}

func printable(s string) bool {
	for _, r := range s {
		if !unicode.IsPrint(r) {
			return false
		}
	}
	return true
}

// ListUsers pages through every user matching the list filter.
func (c *Client) ListUsers(ctx context.Context, limit int) ([]Entry, error) {
	svc, _, err := c.serviceConn(ctx)
	if err != nil {
		return nil, err
	}
	defer svc.Close()
	return c.listUsers(svc, limit)
}

func (c *Client) listUsers(svc *ldap.Conn, limit int) ([]Entry, error) {
	m := c.cfg.Mapping
	req := ldap.NewSearchRequest(c.userBase(), ldap.ScopeWholeSubtree, ldap.NeverDerefAliases,
		0, c.timeLimitSeconds()*4, false, m.UserListFilter, c.userAttrs(), nil)
	res, err := svc.SearchWithPaging(req, 500)
	if err != nil {
		if isNetwork(err) {
			return nil, fmt.Errorf("%w: user listing", ErrUnavailable)
		}
		if ldap.IsErrorWithCode(err, ldap.LDAPResultNoSuchObject) {
			return nil, fmt.Errorf("%w: user search base does not exist", ErrConfig)
		}
		return nil, fmt.Errorf("%w: user listing failed", ErrUnavailable)
	}
	disabled := map[string]bool{}
	if m.UserDisabledFilter != "" {
		dreq := ldap.NewSearchRequest(c.userBase(), ldap.ScopeWholeSubtree, ldap.NeverDerefAliases,
			0, c.timeLimitSeconds()*4, false, fmt.Sprintf("(&%s%s)", m.UserListFilter, m.UserDisabledFilter),
			[]string{"1.1"}, nil)
		dres, err := svc.SearchWithPaging(dreq, 500)
		if err != nil {
			if isNetwork(err) {
				return nil, fmt.Errorf("%w: disabled listing", ErrUnavailable)
			}
			return nil, fmt.Errorf("%w: disabled-user filter search failed", ErrConfig)
		}
		for _, e := range dres.Entries {
			disabled[NormalizeDN(e.DN)] = true
		}
	}
	// When membership comes from groups rather than memberOf, build the
	// reverse index once instead of one search per user.
	var memberIndex map[string][]string
	if m.AttrMemberOf == "" || !c.hasMemberOf(res.Entries) {
		if m.AttrGroupMember != "" {
			memberIndex, err = c.memberIndex(svc)
			if err != nil {
				return nil, err
			}
		}
	}
	out := make([]Entry, 0, len(res.Entries))
	for _, raw := range res.Entries {
		e, err := c.mapEntry(raw)
		if err != nil {
			// An entry without the immutable id cannot be safely tracked; skip
			// it rather than invent a key from mutable attributes.
			continue
		}
		if len(e.Groups) == 0 && memberIndex != nil {
			e.Groups = memberIndex[NormalizeDN(raw.DN)]
		}
		e.Disabled = disabled[NormalizeDN(raw.DN)]
		out = append(out, e)
		if limit > 0 && len(out) >= limit {
			break
		}
	}
	return out, nil
}

func (c *Client) hasMemberOf(entries []*ldap.Entry) bool {
	for _, e := range entries {
		if len(e.GetAttributeValues(c.cfg.Mapping.AttrMemberOf)) > 0 {
			return true
		}
	}
	return false
}

func (c *Client) memberIndex(svc *ldap.Conn) (map[string][]string, error) {
	m := c.cfg.Mapping
	req := ldap.NewSearchRequest(c.groupBase(), ldap.ScopeWholeSubtree, ldap.NeverDerefAliases,
		0, c.timeLimitSeconds()*4, false, m.GroupFilter, []string{m.AttrGroupMember}, nil)
	res, err := svc.SearchWithPaging(req, 500)
	if err != nil {
		if isNetwork(err) {
			return nil, fmt.Errorf("%w: group listing", ErrUnavailable)
		}
		return nil, fmt.Errorf("%w: group listing failed", ErrConfig)
	}
	idx := map[string][]string{}
	for _, g := range res.Entries {
		for _, member := range g.GetAttributeValues(m.AttrGroupMember) {
			k := NormalizeDN(member)
			idx[k] = append(idx[k], g.DN)
		}
	}
	return idx, nil
}

// ListGroups pages through groups matching the group filter.
func (c *Client) ListGroups(ctx context.Context, limit int) ([]Group, error) {
	svc, _, err := c.serviceConn(ctx)
	if err != nil {
		return nil, err
	}
	defer svc.Close()
	return c.listGroups(svc, limit)
}

func (c *Client) listGroups(svc *ldap.Conn, limit int) ([]Group, error) {
	m := c.cfg.Mapping
	attrs := []string{m.AttrGroupName}
	if m.AttrGroupMember != "" {
		attrs = append(attrs, m.AttrGroupMember)
	}
	req := ldap.NewSearchRequest(c.groupBase(), ldap.ScopeWholeSubtree, ldap.NeverDerefAliases,
		0, c.timeLimitSeconds()*4, false, m.GroupFilter, attrs, nil)
	res, err := svc.SearchWithPaging(req, 500)
	if err != nil {
		if isNetwork(err) {
			return nil, fmt.Errorf("%w: group listing", ErrUnavailable)
		}
		if ldap.IsErrorWithCode(err, ldap.LDAPResultNoSuchObject) {
			return nil, fmt.Errorf("%w: group search base does not exist", ErrConfig)
		}
		return nil, fmt.Errorf("%w: group listing failed", ErrUnavailable)
	}
	out := make([]Group, 0, len(res.Entries))
	for _, g := range res.Entries {
		name := g.GetAttributeValue(m.AttrGroupName)
		if name == "" {
			name = g.DN
		}
		count := 0
		if m.AttrGroupMember != "" {
			count = len(g.GetAttributeValues(m.AttrGroupMember))
		}
		out = append(out, Group{DN: g.DN, Name: name, MemberCount: count})
		if limit > 0 && len(out) >= limit {
			break
		}
	}
	return out, nil
}

// Test runs one admin diagnostic. Failures are reported in the result (OK
// false, Code set) rather than as an error so the UI can show what failed.
func (c *Client) Test(ctx context.Context, kind TestKind, username string) (TestResult, error) {
	r := TestResult{Kind: kind}
	fail := func(err error) (TestResult, error) {
		r.OK, r.Code, r.Detail = false, Code(err), sanitize(err.Error())
		return r, nil
	}
	switch kind {
	case TestConnection, TestTLS:
		conn, st, err := c.connect(ctx)
		if err != nil {
			return fail(err)
		}
		conn.Close()
		r.OK = true
		r.TLS = tlsInfo(st)
		r.Detail = "TLS connection established and certificate verified"
		return r, nil
	case TestServiceBind:
		conn, st, err := c.serviceConn(ctx)
		if err != nil {
			return fail(err)
		}
		conn.Close()
		r.OK, r.TLS, r.Detail = true, tlsInfo(st), "service account bind succeeded"
		return r, nil
	case TestUserSearch, TestMapping:
		svc, _, err := c.serviceConn(ctx)
		if err != nil {
			return fail(err)
		}
		defer svc.Close()
		var entries []Entry
		if username != "" {
			raw, err := c.findUser(svc, username)
			if err != nil {
				return fail(err)
			}
			e, err := c.enrich(svc, raw)
			if err != nil {
				return fail(err)
			}
			entries = []Entry{e}
		} else {
			entries, err = c.listUsers(svc, 10)
			if err != nil {
				return fail(err)
			}
		}
		r.Entries = entries
		if kind == TestMapping {
			r.Missing = missingMappings(entries, c.cfg.Mapping)
			r.OK = len(entries) > 0 && !contains(r.Missing, c.cfg.Mapping.AttrImmutableID) && !contains(r.Missing, c.cfg.Mapping.AttrUsername)
			if r.OK {
				r.Detail = fmt.Sprintf("%d sample entries mapped", len(entries))
			} else if len(entries) == 0 {
				r.Code, r.Detail = "DIRECTORY_NO_USERS", "no users matched the user filter"
			} else {
				r.Code, r.Detail = "DIRECTORY_MAPPING_INCOMPLETE", "required attributes are missing on sample entries"
			}
			return r, nil
		}
		r.OK = len(entries) > 0
		r.Detail = fmt.Sprintf("%d user(s) found", len(entries))
		if !r.OK {
			r.Code = "DIRECTORY_NO_USERS"
		}
		return r, nil
	case TestGroupSearch:
		svc, _, err := c.serviceConn(ctx)
		if err != nil {
			return fail(err)
		}
		defer svc.Close()
		groups, err := c.listGroups(svc, 25)
		if err != nil {
			return fail(err)
		}
		r.OK, r.Groups, r.Detail = true, groups, fmt.Sprintf("%d group(s) found", len(groups))
		return r, nil
	default:
		return fail(fmt.Errorf("%w: unknown test", ErrConfig))
	}
}

func contains(list []string, v string) bool {
	for _, s := range list {
		if strings.EqualFold(s, v) {
			return true
		}
	}
	return false
}

func missingMappings(entries []Entry, m Mapping) []string {
	if len(entries) == 0 {
		return nil
	}
	checks := []struct {
		attr string
		get  func(Entry) string
	}{
		{m.AttrImmutableID, func(e Entry) string { return e.ExternalID }},
		{m.AttrUsername, func(e Entry) string { return e.Username }},
		{m.AttrEmail, func(e Entry) string { return e.Email }},
		{m.AttrDisplayName, func(e Entry) string { return e.DisplayName }},
		{m.AttrEmployeeID, func(e Entry) string { return e.EmployeeNumber }},
		{m.AttrDepartment, func(e Entry) string { return e.Department }},
		{m.AttrManager, func(e Entry) string { return e.Manager }},
	}
	var missing []string
	for _, ch := range checks {
		if ch.attr == "" {
			continue
		}
		found := false
		for _, e := range entries {
			if ch.get(e) != "" {
				found = true
				break
			}
		}
		if !found {
			missing = append(missing, ch.attr)
		}
	}
	return missing
}

func tlsInfo(st *tls.ConnectionState) *TLSInfo {
	if st == nil || len(st.PeerCertificates) == 0 {
		return nil
	}
	leaf := st.PeerCertificates[0]
	return &TLSInfo{
		Subject:  leaf.Subject.String(),
		Issuer:   leaf.Issuer.String(),
		NotAfter: leaf.NotAfter.UTC().Format(time.RFC3339),
		DNSNames: leaf.DNSNames,
		Version:  tls.VersionName(st.Version),
	}
}

var _ Directory = (*Client)(nil)
