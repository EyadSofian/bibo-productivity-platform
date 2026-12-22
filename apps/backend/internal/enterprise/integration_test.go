package enterprise_test

// Real-protocol tests against OpenLDAP + Postgres. Start the environment with
//
//	cd apps/backend/testdata/enterprise && ./gen-certs.sh && docker compose -p bibo-ldap-test up -d
//
// then run with TEST_DATABASE_URL and LDAP_TEST_HOST set (see docs/enterprise/LDAP_SETUP.md).
// Skipped when either is unset.

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"ctracking/backend/internal/enterprise"
	"ctracking/backend/internal/store"
	"ctracking/backend/internal/testutil"
)

const testKey = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=" // 32 bytes, test only

func ldapEnv(t *testing.T) (host string, ldapsPort, startTLSPort int, ca, rogue string) {
	t.Helper()
	host = os.Getenv("LDAP_TEST_HOST")
	if host == "" {
		t.Skip("LDAP_TEST_HOST is unset; skipping OpenLDAP integration test")
	}
	ldapsPort, _ = strconv.Atoi(envOr("LDAP_TEST_LDAPS_PORT", "10636"))
	startTLSPort, _ = strconv.Atoi(envOr("LDAP_TEST_STARTTLS_PORT", "10389"))
	_, file, _, _ := runtime.Caller(0)
	certs := filepath.Join(filepath.Dir(file), "..", "..", "testdata", "enterprise", "certs")
	caB, err := os.ReadFile(filepath.Join(certs, "ca.crt"))
	if err != nil {
		t.Fatalf("read CA (run gen-certs.sh): %v", err)
	}
	rogueB, _ := os.ReadFile(filepath.Join(certs, "rogue.crt"))
	return host, ldapsPort, startTLSPort, string(caB), string(rogueB)
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

type fixture struct {
	st    *store.Store
	svc   *enterprise.Service
	box   *enterprise.SecretBox
	owner store.User
	biz   store.Business
	conn  store.LDAPConnection
}

func baseConn(host string, port int, ca string) store.LDAPConnection {
	return store.LDAPConnection{Connectivity: "direct", Host: host, Port: port, Security: "ldaps",
		BaseDN: "dc=example,dc=org", UserSearchBase: "dc=example,dc=org", GroupSearchBase: "ou=groups,dc=example,dc=org",
		BindDN:     "cn=bibo-reader,dc=example,dc=org",
		UserFilter: "(&(objectClass=inetOrgPerson)(uid={username}))", UserListFilter: "(objectClass=inetOrgPerson)",
		GroupFilter: "(objectClass=groupOfNames)", UserDisabledFilter: "(employeeType=disabled)",
		AttrUsername: "uid", AttrEmail: "mail", AttrDisplayName: "cn", AttrEmployeeID: "employeeNumber",
		AttrImmutableID: "entryUUID", AttrMemberOf: "memberOf", AttrGroupMember: "member", AttrGroupName: "cn",
		AttrDepartment: "departmentNumber", AttrManager: "manager", CACertPEM: ca, ConnectTimeoutS: 5, SearchTimeoutS: 10,
		AllowedGroups: []string{"cn=bibo-users,ou=groups,dc=example,dc=org"}, AutoProvision: true, AutoDeactivate: true, Enabled: true}
}

func setup(t *testing.T, st *store.Store, name string, mutate func(*store.LDAPConnection)) fixture {
	t.Helper()
	ctx := context.Background()
	host, port, _, ca, _ := ldapEnv(t)
	box, err := enterprise.NewSecretBox(testKey)
	if err != nil {
		t.Fatal(err)
	}
	owner, err := st.CreateUser(ctx, name+"-owner@example.test", "", "x", "Owner "+name, "")
	if err != nil {
		t.Fatal(err)
	}
	biz, err := st.CreateBusiness(ctx, owner.ID, name, "team")
	if err != nil {
		t.Fatal(err)
	}
	c := baseConn(host, port, ca)
	c.BusinessID = biz.ID
	if mutate != nil {
		mutate(&c)
	}
	sealed, _ := box.Seal([]byte("reader-test-only"), enterprise.BindAAD(biz.ID))
	saved, err := st.SaveLDAPConnection(ctx, owner.ID, c, sealed, false)
	if err != nil {
		t.Fatal(err)
	}
	set := store.DefaultAuthSettings(biz.ID)
	set.AuthMode, set.JoinCodeEnabled = "ldap", false
	if _, err := st.SaveAuthSettings(ctx, owner.ID, set); err != nil {
		t.Fatal(err)
	}
	svc := enterprise.NewService(st, box, enterprise.NewConnectorHub(), enterprise.Options{AllowPrivateTargets: true, AllowedPorts: []int{10636, 10389}})
	return fixture{st: st, svc: svc, box: box, owner: owner, biz: biz, conn: saved}
}

func login(f fixture, user, pw string) (enterprise.LoginResult, string) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	res, err := f.svc.LDAPLogin(ctx, enterprise.LoginRequest{BusinessID: f.biz.ID, Username: user, Password: pw})
	var le *enterprise.LoginError
	if errors.As(err, &le) {
		return res, le.Code
	}
	if err != nil {
		return res, "ERR:" + err.Error()
	}
	return res, ""
}

func TestLDAPLoginAgainstOpenLDAP(t *testing.T) {
	ldapEnv(t)
	st := store.New(testutil.Pool(t))
	f := setup(t, st, "acme", nil)
	ctx := context.Background()

	first, code := login(f, "alice", "Alice-Passw0rd!")
	if code != "" || !first.Provisioned || first.UserID == "" {
		t.Fatalf("alice first login: code=%q res=%+v", code, first)
	}
	again, code := login(f, "alice", "Alice-Passw0rd!")
	if code != "" || again.Provisioned || again.UserID != first.UserID {
		t.Fatalf("alice second login must reuse the account: code=%q res=%+v", code, again)
	}

	for name, tc := range map[string]struct{ user, pw, want string }{
		"wrong password":       {"alice", "nope", "INVALID_CREDENTIALS"},
		"empty password":       {"alice", "", "INVALID_CREDENTIALS"},
		"unknown user":         {"nobody", "whatever", "INVALID_CREDENTIALS"},
		"wildcard injection":   {"*", "Alice-Passw0rd!", "INVALID_CREDENTIALS"},
		"filter injection":     {"alice)(uid=*", "Alice-Passw0rd!", "INVALID_CREDENTIALS"},
		"duplicate entries":    {"dupuser", "Dup-Passw0rd!", "INVALID_CREDENTIALS"},
		"not in allowed group": {"carol", "Carol-Passw0rd!", "NOT_ELIGIBLE"},
		"disabled in LDAP":     {"dave", "Dave-Passw0rd!", "ACCOUNT_DISABLED"},
	} {
		if _, got := login(f, tc.user, tc.pw); got != tc.want {
			t.Errorf("%s: got %q want %q", name, got, tc.want)
		}
	}

	// Suspended by the owner: password is right, access is still denied.
	if _, err := st.SetMemberStatus(ctx, f.biz.ID, first.UserID, "suspended", "test"); err != nil {
		t.Fatal(err)
	}
	if _, code := login(f, "alice", "Alice-Passw0rd!"); code != "ACCOUNT_SUSPENDED" {
		t.Fatalf("suspended: got %q", code)
	}
	if _, err := st.SetMemberStatus(ctx, f.biz.ID, first.UserID, "active", "test"); err != nil {
		t.Fatal(err)
	}

	// Local login must be refused for directory-mode employees.
	if _, err := st.LocalLoginPolicy(ctx, first.UserID, &f.biz.ID); !errors.Is(err, store.ErrLocalAuthDisabled) {
		t.Fatalf("local login for ldap employee: %v", err)
	}
	// ...but the owner keeps break-glass access.
	if _, err := st.LocalLoginPolicy(ctx, f.owner.ID, &f.biz.ID); err != nil {
		t.Fatalf("owner break-glass: %v", err)
	}
}

func TestExistingAccountIsNeverMergedAutomatically(t *testing.T) {
	ldapEnv(t)
	ctx := context.Background()
	st := store.New(testutil.Pool(t))
	f := setup(t, st, "linkco", nil)
	bID := f.biz.ID
	emp, _, err := st.CreateEmployee(ctx, f.owner.ID, &bID, "erin@example.org", "", "x", "Erin (local)")
	if err != nil {
		t.Fatal(err)
	}
	if _, code := login(f, "erin", "Erin-Passw0rd!"); code != "ACCOUNT_PENDING_REVIEW" {
		t.Fatalf("email match must go to review, got %q", code)
	}
	users, _, err := st.ListDirectoryUsers(ctx, f.biz.ID, store.DirectoryUserQuery{LinkState: "link_pending"})
	if err != nil || len(users) != 1 || users[0].CandidateUserID == nil || *users[0].CandidateUserID != emp.ID {
		t.Fatalf("pending link not listed: %v %+v", err, users)
	}
	if err := st.LinkIdentity(ctx, f.biz.ID, users[0].IdentityID, emp.ID); err != nil {
		t.Fatal(err)
	}
	res, code := login(f, "erin", "Erin-Passw0rd!")
	if code != "" || res.UserID != emp.ID {
		t.Fatalf("after admin link: code=%q user=%s want %s", code, res.UserID, emp.ID)
	}
}

func TestTenantIsolationAndSync(t *testing.T) {
	ldapEnv(t)
	ctx := context.Background()
	st := store.New(testutil.Pool(t))
	a := setup(t, st, "tenant-a", nil)
	b := setup(t, st, "tenant-b", nil)
	ra, _ := login(a, "bob", "Bob-Passw0rd!")
	rb, _ := login(b, "bob", "Bob-Passw0rd!")
	if ra.UserID == "" || rb.UserID == "" || ra.UserID == rb.UserID {
		t.Fatalf("same directory user in two tenants must map to two accounts: %q %q", ra.UserID, rb.UserID)
	}

	out, err := a.svc.RunSync(ctx, a.biz.ID, "manual", nil, false)
	if err != nil || out.Status != "succeeded" {
		t.Fatalf("sync: %v %+v", err, out)
	}
	// alice, frank, erin and the two distinct dupuser entries are provisioned (bob
	// existed); dave is disabled and carol ineligible, so neither gets an account.
	if out.Stats.Provisioned != 5 {
		t.Errorf("provisioned = %d, want 5 (%+v)", out.Stats.Provisioned, out.Stats)
	}
	again, err := a.svc.RunSync(ctx, a.biz.ID, "manual", nil, false)
	if err != nil || again.Status != "succeeded" || again.Stats.Provisioned != 0 || again.Stats.Deactivated != 0 {
		t.Fatalf("second sync must be a no-op: %v %+v", err, again)
	}

	// A broken filter returns zero users: nobody may be deactivated without confirmation.
	broken := a.conn
	broken.UserListFilter = "(uid=no-such-user-anywhere)"
	if _, err := st.SaveLDAPConnection(ctx, a.owner.ID, broken, nil, false); err != nil {
		t.Fatal(err)
	}
	guarded, err := a.svc.RunSync(ctx, a.biz.ID, "manual", nil, false)
	if err != nil || guarded.Status != "aborted" || guarded.Code != "MASS_DEACTIVATION_GUARD" {
		t.Fatalf("empty snapshot must abort: %v %+v", err, guarded)
	}
	if _, code := login(a, "bob", "Bob-Passw0rd!"); code != "" {
		t.Fatalf("guarded sync must not have changed accounts, bob got %q", code)
	}
}

func TestTransportFailuresFailClosed(t *testing.T) {
	_, _, startTLSPort, _, rogue := ldapEnv(t)
	st := store.New(testutil.Pool(t))

	st1 := setup(t, st, "starttls", func(c *store.LDAPConnection) { c.Security, c.Port = "starttls", startTLSPort })
	if _, code := login(st1, "alice", "Alice-Passw0rd!"); code != "" {
		t.Fatalf("StartTLS login failed: %q", code)
	}
	badCA := setup(t, st, "badca", func(c *store.LDAPConnection) { c.CACertPEM = rogue })
	if _, code := login(badCA, "alice", "Alice-Passw0rd!"); code != "DIRECTORY_UNAVAILABLE" {
		t.Fatalf("untrusted certificate must fail closed, got %q", code)
	}
	down := setup(t, st, "down", func(c *store.LDAPConnection) { c.Port = 10389; c.Security = "ldaps" }) // TLS against plaintext port
	if _, code := login(down, "alice", "Alice-Passw0rd!"); code != "DIRECTORY_UNAVAILABLE" {
		t.Fatalf("broken transport must fail closed, got %q", code)
	}
}

func TestConnectorPath(t *testing.T) {
	host, port, _, ca, _ := ldapEnv(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	st := store.New(testutil.Pool(t))
	f := setup(t, st, "conn", nil)
	_, hash, prefix, _ := enterprise.NewToken(enterprise.PrefixConnector)
	cn, err := st.CreateConnector(ctx, f.owner.ID, f.biz.ID, "office", hash, prefix)
	if err != nil {
		t.Fatal(err)
	}
	c := f.conn
	c.Connectivity, c.ConnectorID, c.Host, c.BindDN = "connector", &cn.ID, "", ""
	if _, err := st.SaveLDAPConnection(ctx, f.owner.ID, c, nil, true); err != nil {
		t.Fatal(err)
	}
	// Simulated connector process: same code path as cmd/directory-connector.
	local := baseConn(host, port, ca)
	localCfg := f.svc.ConfigOf(local)
	localCfg.BindPassword = "reader-test-only"
	hub := f.svc.Hub()
	go func() {
		for ctx.Err() == nil {
			if j := hub.Poll(ctx, cn.ID, time.Second); j != nil {
				hub.Complete(cn.ID, j.ID, enterprise.ExecuteJob(ctx, localCfg, *j))
			}
		}
	}()
	time.Sleep(50 * time.Millisecond)
	res, code := login(f, "frank", "Frank-Passw0rd!")
	if code != "" || res.UserID == "" {
		t.Fatalf("login through connector: %q", code)
	}
	if _, code := login(f, "frank", "wrong"); code != "INVALID_CREDENTIALS" {
		t.Fatalf("connector bad password: %q", code)
	}
	// Another connector cannot complete this connector's jobs.
	if hub.Complete("00000000-0000-0000-0000-000000000000", "anything", enterprise.ConnectorResult{OK: true}) {
		t.Fatal("foreign completion accepted")
	}
}

func TestSessionRotationAndRevocation(t *testing.T) {
	ctx := context.Background()
	pool := testutil.Pool(t)
	st := store.New(pool)
	u, err := st.CreateUser(ctx, "rot@example.test", "", "x", "Rot", "")
	if err != nil {
		t.Fatal(err)
	}
	sid, jti, err := st.CreateAuthSession(ctx, store.NewSessionInput{UserID: u.ID, AuthMethod: "local", TTL: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	first, err := st.RotateAuthSession(ctx, sid, jti)
	if err != nil {
		t.Fatal(err)
	}
	// Presenting the just-rotated token within the grace window is tolerated.
	if _, err := st.RotateAuthSession(ctx, sid, jti); err != nil {
		t.Fatalf("grace reuse: %v", err)
	}
	// The responses kept getting lost for longer than the grace window (ticket
	// 171): the client never confirmed the new pair, so every retry with the old
	// token still works and returns the same current token.
	age := func() {
		t.Helper()
		if _, err := pool.Exec(ctx, `UPDATE authentication_sessions SET rotated_at = now() - interval '1 hour' WHERE id = $1`, sid); err != nil {
			t.Fatal(err)
		}
	}
	age()
	for i := 0; i < 3; i++ {
		again, err := st.RotateAuthSession(ctx, sid, jti)
		if err != nil || again.NewJTI != first.NewJTI || again.ExpiresAt.IsZero() {
			t.Fatalf("lost-response retry %d: %+v %v", i, again, err)
		}
	}
	// The delivered token rotates normally.
	second, err := st.RotateAuthSession(ctx, sid, first.NewJTI)
	if err != nil || second.NewJTI == first.NewJTI {
		t.Fatalf("rotate after retries: %+v %v", second, err)
	}
	// Confirming a superseded pair must not count for the current one.
	if err := st.ConfirmRefresh(ctx, sid, first.NewJTI); err != nil {
		t.Fatal(err)
	}
	age()
	if _, err := st.RotateAuthSession(ctx, sid, first.NewJTI); err != nil {
		t.Fatalf("stale confirmation closed the retry window: %v", err)
	}
	// Once the client has used the current pair, the old token is theft.
	if err := st.ConfirmRefresh(ctx, sid, second.NewJTI); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RotateAuthSession(ctx, sid, first.NewJTI); !errors.Is(err, store.ErrRefreshReuse) {
		t.Fatalf("old token after confirmation: %v", err)
	}
	if ok, _ := st.SessionActive(ctx, sid); ok {
		t.Fatal("session must be revoked after reuse")
	}

	sid, _, err = st.CreateAuthSession(ctx, store.NewSessionInput{UserID: u.ID, AuthMethod: "local", TTL: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	// Any unknown token is theft too: the whole session is revoked.
	if _, err := st.RotateAuthSession(ctx, sid, "00000000-0000-4000-8000-000000000001"); !errors.Is(err, store.ErrRefreshReuse) {
		t.Fatalf("stale token: %v", err)
	}
	if ok, _ := st.SessionActive(ctx, sid); ok {
		t.Fatal("session must be revoked after reuse")
	}
}

// enrollTestDevice mints an enrollment token, consumes it, and returns a working
// device credential for the fixture's organization.
func enrollTestDevice(t *testing.T, f fixture) (deviceID, deviceSecret string) {
	t.Helper()
	ctx := context.Background()
	entToken, entHash, _, err := enterprise.NewToken(enterprise.PrefixEnrollment)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.st.CreateEnrollmentToken(ctx, f.owner.ID, f.biz.ID, "test", "stable", time.Hour, 10, entHash, enterprise.PrefixEnrollment); err != nil {
		t.Fatal(err)
	}
	secret, secretHash, _, err := enterprise.NewToken(enterprise.PrefixDevice)
	if err != nil {
		t.Fatal(err)
	}
	deviceID = uuid.NewString()
	if _, err := f.st.EnrollDevice(ctx, store.EnrollInput{TokenHash: entHash, DeviceID: deviceID, SecretHash: secretHash}); err != nil {
		t.Fatal(err)
	}
	_ = entToken
	return deviceID, secret
}

func loginPwless(f fixture, osUser, deviceID, deviceSecret string) (enterprise.LoginResult, string) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	res, err := f.svc.LDAPLogin(ctx, enterprise.LoginRequest{BusinessID: f.biz.ID, Username: osUser, OSUser: osUser,
		DeviceID: deviceID, DeviceSecret: deviceSecret})
	var le *enterprise.LoginError
	if errors.As(err, &le) {
		return res, le.Code
	}
	if err != nil {
		return res, "ERR:" + err.Error()
	}
	return res, ""
}

// TestManagedPasswordlessLogin covers Mode B (ADR 0005 §6): an enrolled managed
// device signs in the directory user of its current OS login with no password,
// while every account-eligibility rule still holds and the device secret is the
// non-negotiable gate.
func TestManagedPasswordlessLogin(t *testing.T) {
	ldapEnv(t)
	ctx := context.Background()
	st := store.New(testutil.Pool(t))
	f := setup(t, st, "pwless", nil)

	deviceID, deviceSecret := enrollTestDevice(t, f)

	// Disabled by default: even an enrolled device cannot skip the password.
	if _, code := loginPwless(f, "alice", deviceID, deviceSecret); code != "PASSWORDLESS_NOT_ENABLED" {
		t.Fatalf("passwordless must be off by default: got %q", code)
	}

	set := store.DefaultAuthSettings(f.biz.ID)
	set.AuthMode, set.JoinCodeEnabled, set.ManagedPasswordless = "ldap", false, true
	if _, err := st.SaveAuthSettings(ctx, f.owner.ID, set); err != nil {
		t.Fatal(err)
	}

	// Happy path: alice signs in with no password, provisioned on first contact.
	first, code := loginPwless(f, "alice", deviceID, deviceSecret)
	if code != "" || !first.Provisioned || first.UserID == "" {
		t.Fatalf("alice passwordless login: code=%q res=%+v", code, first)
	}
	if first.DeviceID == nil || *first.DeviceID != deviceID {
		t.Fatalf("passwordless session must be device-bound: %+v", first)
	}
	again, code := loginPwless(f, "alice", deviceID, deviceSecret)
	if code != "" || again.Provisioned || again.UserID != first.UserID {
		t.Fatalf("second passwordless login must reuse the account: code=%q res=%+v", code, again)
	}

	// Without a device credential there is no proof of identity at all.
	if _, c := login(f, "alice", ""); c != "INVALID_CREDENTIALS" {
		t.Errorf("passwordless without device: got %q", c)
	}
	// A wrong device secret is rejected like an unenrolled machine.
	if _, c := loginPwless(f, "alice", deviceID, "bds_wrongsecretwrongsecret"); c != "DEVICE_NOT_ENROLLED" {
		t.Errorf("passwordless with bad device secret: got %q", c)
	}
	// Directory rules still apply with no password.
	if _, c := loginPwless(f, "carol", deviceID, deviceSecret); c != "NOT_ELIGIBLE" {
		t.Errorf("passwordless carol (not in group): got %q", c)
	}
	if _, c := loginPwless(f, "dave", deviceID, deviceSecret); c != "ACCOUNT_DISABLED" {
		t.Errorf("passwordless dave (disabled): got %q", c)
	}
	if _, c := loginPwless(f, "nobody", deviceID, deviceSecret); c != "INVALID_CREDENTIALS" {
		t.Errorf("passwordless unknown user: got %q", c)
	}
	if _, c := loginPwless(f, "alice)(uid=*", deviceID, deviceSecret); c != "INVALID_CREDENTIALS" {
		t.Errorf("passwordless filter injection: got %q", c)
	}
}
