package pinnedhttp

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/modules/caddyhttp/reverseproxy"
)

func TestProvisionRejectsIncompatibleConfiguration(t *testing.T) {
	tests := []struct {
		name string
		set  func(*Transport)
		want string
	}{
		{"missing upstreams", func(tr *Transport) { tr.AllowedUpstreams = nil }, "invalid pinned HTTP transport"},
		{"missing policy", func(tr *Transport) { tr.DeniedNetworks = nil }, "invalid pinned HTTP transport"},
		{"HTTP/3", func(tr *Transport) { tr.Versions = []string{"1.1", "3"} }, "invalid pinned HTTP transport"},
		{"PROXY protocol", func(tr *Transport) { tr.ProxyProtocol = "v2" }, "invalid pinned HTTP transport"},
		{"missing port", func(tr *Transport) { tr.AllowedUpstreams = []string{"backend.invalid"} }, "invalid pinned HTTP upstream"},
		{"invalid port", func(tr *Transport) { tr.AllowedUpstreams = []string{"backend.invalid:65536"} }, "invalid pinned HTTP upstream"},
		{"zero port", func(tr *Transport) { tr.AllowedUpstreams = []string{"backend.invalid:0"} }, "invalid pinned HTTP upstream"},
		{"missing host", func(tr *Transport) { tr.AllowedUpstreams = []string{":443"} }, "invalid pinned HTTP upstream"},
		{"localhost", func(tr *Transport) { tr.AllowedUpstreams = []string{"LoCaLhOsT.:443"} }, "invalid pinned HTTP upstream"},
		{"localhost subdomain", func(tr *Transport) { tr.AllowedUpstreams = []string{"example.localhost:443"} }, "invalid pinned HTTP upstream"},
		{"invalid network", func(tr *Transport) { tr.DeniedNetworks = []netip.Prefix{{}} }, "invalid pinned HTTP address policy"},
		{"mapped network", func(tr *Transport) {
			tr.DeniedNetworks = []netip.Prefix{netip.MustParsePrefix("::ffff:192.0.2.0/120")}
		}, "invalid pinned HTTP address policy"},
		{"unknown HTTP version", func(tr *Transport) { tr.Versions = []string{"5"} }, "unsupported HTTP version: 5"},
		{"custom TLS dialer", func(tr *Transport) {
			tr.TLS = &reverseproxy.TLSConfig{ServerName: "{http.reverse_proxy.upstream.host}"}
		}, "pinned HTTP transport requires the standard TCP dialer"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			tr := &Transport{
				AllowedUpstreams: []string{"backend.invalid:443"},
				DeniedNetworks:   []netip.Prefix{netip.MustParsePrefix("192.0.2.0/24")},
			}
			test.set(tr)
			if err := tr.Provision(caddy.Context{}); err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("Provision() = %v, want %q", err, test.want)
			}
		})
	}
}

func TestModuleFactoryCreatesTransport(t *testing.T) {
	info := (*Transport)(nil).CaddyModule()
	if info.ID != "http.reverse_proxy.transport.rentnerproxy_pinned_http" {
		t.Fatalf("module ID = %q", info.ID)
	}
	if _, ok := info.New().(*Transport); !ok {
		t.Fatal("module factory must return a pinned HTTP transport")
	}
}

func TestNumericUpstreamSkipsResolution(t *testing.T) {
	ip := netip.MustParseAddr("2001:db8::40")
	got, err := resolveAddresses(t.Context(), nil, ip.String())
	if err != nil || !slices.Equal(got, []netip.Addr{ip}) {
		t.Fatalf("resolveAddresses() = %v, %v, want [%v]", got, err, ip)
	}
}

type lookupFunc func(context.Context, string, string) ([]netip.Addr, error)

func (lookup lookupFunc) LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error) {
	return lookup(ctx, network, host)
}

func TestDialRejectsUnusableResolverAnswers(t *testing.T) {
	public := netip.MustParseAddr("198.51.100.40")
	tests := []struct {
		name      string
		addresses []netip.Addr
	}{
		{"empty", nil},
		{"oversized", slices.Repeat([]netip.Addr{public}, maxAddresses+1)},
		{"invalid", []netip.Addr{public, {}}},
		{"zoned", []netip.Addr{public, netip.MustParseAddr("2001:db8::1%test")}},
		{"mapped denied IPv4", []netip.Addr{public, netip.MustParseAddr("::ffff:192.0.2.1")}},
		{"denied IPv6", []netip.Addr{public, netip.MustParseAddr("2001:db8::1")}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			const upstream = "backend.invalid:443"
			tr := &Transport{
				AllowedUpstreams: []string{upstream},
				DeniedNetworks: []netip.Prefix{
					netip.MustParsePrefix("192.0.2.0/24"),
					netip.MustParsePrefix("2001:db8::/32"),
				},
				AddressResolver: lookupFunc(func(context.Context, string, string) ([]netip.Addr, error) {
					return test.addresses, nil
				}),
			}
			if err := tr.Provision(caddy.Context{}); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = tr.Cleanup() })
			ctx, cancel := context.WithCancel(t.Context())
			cancel()
			conn, err := tr.Transport.DialContext(ctx, "tcp", upstream)
			var dialErr reverseproxy.DialError
			if conn != nil || !errors.As(err, &dialErr) || dialErr.Error() != "unavailable HTTP upstream" {
				t.Fatalf("DialContext() = %v, %v, want an unavailable upstream error", conn, err)
			}
		})
	}
}

func TestIsLocalMatchesAddressesAssignedToInterfaces(t *testing.T) {
	ipv4 := netip.MustParseAddr("192.0.2.12")
	ipv6 := netip.MustParseAddr("2001:db8::12")
	local := []net.Addr{
		&net.UnixAddr{Name: "ignored", Net: "unix"},
		&net.IPNet{IP: net.IP(ipv4.AsSlice()), Mask: net.CIDRMask(24, 32)},
		&net.IPAddr{IP: net.IP(ipv6.AsSlice())},
	}
	for _, ip := range []netip.Addr{ipv4, netip.MustParseAddr("::ffff:192.0.2.12"), ipv6} {
		if !isLocal(ip, local) {
			t.Errorf("isLocal(%v) = false, want true", ip)
		}
	}
	if ip := netip.MustParseAddr("192.0.2.13"); isLocal(ip, local) {
		t.Errorf("isLocal(%v) = true for an unassigned address in the interface subnet", ip)
	}
}

func TestDialApprovedBoundsAttemptsAndUsesNumericAddresses(t *testing.T) {
	addresses := []netip.Addr{
		netip.MustParseAddr("::ffff:198.51.100.40"),
		netip.MustParseAddr("2001:db8::40"),
		netip.MustParseAddr("198.51.100.41"),
	}
	endpoints := []string{"198.51.100.40:8443", "[2001:db8::40]:8443", "198.51.100.41:8443"}
	refused := errors.New("fixture connection refused")
	unreachable := errors.New("fixture address unreachable")
	tests := []struct {
		name     string
		success  int
		cancel   int
		attempts int
		wantErr  error
	}{
		{name: "fallback succeeds", success: 2, attempts: 2},
		{name: "all fail", attempts: 3, wantErr: unreachable},
		{name: "cancelled", cancel: 1, attempts: 1, wantErr: context.Canceled},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			type contextKey struct{}
			ctx := context.WithValue(t.Context(), contextKey{}, "request metadata")
			ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
			defer cancel()
			deadline, _ := ctx.Deadline()
			client, server := net.Pipe()
			t.Cleanup(func() {
				_ = client.Close()
				_ = server.Close()
			})
			var attempts []context.Context
			dial := func(attempt context.Context, network, address string) (net.Conn, error) {
				index := len(attempts)
				if index >= test.attempts || network != "tcp" || address != endpoints[index] {
					t.Fatalf("unexpected dial %d to %q %q", index+1, network, address)
				}
				if attempt.Value(contextKey{}) != nil {
					t.Fatal("socket dial received request metadata")
				}
				attemptEnd, ok := attempt.Deadline()
				now := time.Now()
				budgetEnd := now.Add(deadline.Sub(now) / time.Duration(len(addresses)-index))
				latest := budgetEnd.Add(time.Second)
				if deadline.Before(latest) {
					latest = deadline
				}
				if !ok || !attemptEnd.After(now) || attemptEnd.After(latest) {
					t.Fatalf("attempt %d deadline = %v, want a deadline between %v and %v", index+1, attemptEnd, now, latest)
				}
				attempts = append(attempts, attempt)
				switch index + 1 {
				case test.cancel:
					cancel()
					return nil, attempt.Err()
				case test.success:
					return client, nil
				case len(addresses):
					return nil, unreachable
				default:
					return nil, refused
				}
			}
			var wantConn net.Conn
			if test.success != 0 {
				wantConn = client
			}
			conn, err := dialApproved(ctx, dial, "tcp", "8443", addresses)
			if conn != wantConn || !errors.Is(err, test.wantErr) || len(attempts) != test.attempts {
				t.Fatalf("dialApproved() = %v, %v after %d attempts, want %v, %v after %d", conn, err, len(attempts), wantConn, test.wantErr, test.attempts)
			}
			for i, attempt := range attempts {
				if err := attempt.Err(); !errors.Is(err, context.Canceled) {
					t.Errorf("attempt %d context error = %v, want cancellation", i+1, err)
				}
			}
		})
	}
}
