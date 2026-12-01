package directory

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"time"
)

// DefaultAllowedPorts are the registered LDAP/LDAPS/global-catalog ports.
var DefaultAllowedPorts = []int{389, 636, 3268, 3269}

var cgnat = netip.MustParsePrefix("100.64.0.0/10")

// forbiddenAlways can never be a directory: link-local (which covers cloud
// metadata at 169.254.169.254), unspecified, multicast, broadcast.
func forbiddenAlways(a netip.Addr) bool {
	a = a.Unmap()
	return a.IsLinkLocalUnicast() || a.IsLinkLocalMulticast() ||
		a.IsUnspecified() || a.IsMulticast() || a.IsInterfaceLocalMulticast() ||
		a == netip.MustParseAddr("255.255.255.255")
}

// isPrivate covers RFC1918/ULA, CGNAT and loopback. Loopback is "private"
// rather than always-forbidden: a connector installed on the directory server
// itself legitimately talks to 127.0.0.1, but a cloud backend in direct mode
// must never reach its own host's services.
func isPrivate(a netip.Addr) bool {
	a = a.Unmap()
	return a.IsPrivate() || cgnat.Contains(a) || a.IsLoopback()
}

// CheckTarget applies the network policy to an already-resolved address.
func CheckTarget(a netip.Addr, port int, allowPrivate bool, allowedPorts []int) error {
	if forbiddenAlways(a) {
		return fmt.Errorf("%w: target address is not permitted", ErrConfig)
	}
	if !allowPrivate && isPrivate(a) {
		return fmt.Errorf("%w: private network targets require the Enterprise Directory Connector", ErrConfig)
	}
	if len(allowedPorts) == 0 {
		allowedPorts = DefaultAllowedPorts
	}
	for _, p := range allowedPorts {
		if p == port {
			return nil
		}
	}
	return fmt.Errorf("%w: port %d is not an allowed LDAP port", ErrConfig, port)
}

// safeDial resolves host and dials the first permitted address. The policy is
// applied to the address actually dialled, after resolution, so a DNS answer
// that changes between validation and use (rebinding) cannot reach a
// forbidden target.
func safeDial(ctx context.Context, cfg Config) (net.Conn, error) {
	timeout := time.Duration(clamp(cfg.ConnectTimeoutS, 1, 60, 10)) * time.Second
	dctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var addrs []netip.Addr
	if ip, err := netip.ParseAddr(cfg.Host); err == nil {
		addrs = []netip.Addr{ip}
	} else {
		resolved, err := net.DefaultResolver.LookupNetIP(dctx, "ip", cfg.Host)
		if err != nil {
			return nil, fmt.Errorf("%w: resolve host", ErrUnavailable)
		}
		addrs = resolved
	}
	var lastErr error = fmt.Errorf("%w: no addresses", ErrUnavailable)
	d := net.Dialer{}
	for _, a := range addrs {
		if err := CheckTarget(a, cfg.Port, cfg.AllowPrivateTargets, cfg.AllowedPorts); err != nil {
			lastErr = err
			continue
		}
		conn, err := d.DialContext(dctx, "tcp", net.JoinHostPort(a.Unmap().String(), strconv.Itoa(cfg.Port)))
		if err != nil {
			lastErr = fmt.Errorf("%w: connect", ErrUnavailable)
			continue
		}
		return conn, nil
	}
	return nil, lastErr
}

func clamp(v, lo, hi, def int) int {
	if v == 0 {
		return def
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}
