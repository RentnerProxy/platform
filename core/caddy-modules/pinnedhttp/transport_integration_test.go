package pinnedhttp_test

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/RentnerProxy/platform/core/caddy-modules/pinnedhttp"
	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/modules/caddyhttp/reverseproxy"
)

type resolverFunc func(context.Context, string, string) ([]netip.Addr, error)

func (resolve resolverFunc) LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error) {
	return resolve(ctx, network, host)
}

func TestTransportResolvesEachNewDialAndUsesOnlyPermittedNumericAddresses(t *testing.T) {
	const member = "backend.invalid:8443"
	first := netip.MustParseAddr("198.51.100.73")
	second := netip.MustParseAddr("198.51.100.74")
	denied := netip.MustParsePrefix("192.0.2.0/24")
	calls := 0
	unresolved := errors.New("fixture DNS unavailable")
	transport := &pinnedhttp.Transport{
		AllowedUpstreams: []string{member},
		DeniedNetworks:   []netip.Prefix{denied},
		AddressResolver: resolverFunc(func(ctx context.Context, network, host string) ([]netip.Addr, error) {
			if network != "ip" || host != "backend.invalid" {
				t.Fatalf("unexpected lookup of %s %s", network, host)
			}
			if _, ok := ctx.Deadline(); !ok {
				t.Fatal("lookups require a deadline")
			}
			calls++
			switch calls {
			case 1:
				return []netip.Addr{first}, nil
			case 2:
				return []netip.Addr{second}, nil
			case 3:
				return nil, unresolved
			default:
				return []netip.Addr{second, netip.MustParseAddr("192.0.2.4")}, nil
			}
		}),
	}
	if err := transport.Provision(caddy.Context{}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = transport.Cleanup() })
	if transport.Transport.Proxy != nil {
		t.Fatal("pinned connections must use the direct transport")
	}
	if calls != 0 {
		t.Fatal("provisioning must not perform DNS lookups")
	}
	if _, err := transport.Transport.DialContext(t.Context(), "udp", member); err == nil || err.Error() != "unapproved HTTP upstream" {
		t.Fatalf("unexpected dial for a non-TCP upstream: %v", err)
	}
	if calls != 0 {
		t.Fatal("unapproved dials must not perform DNS lookups")
	}
	// A cancelled dial reports the chosen remote endpoint without opening a socket.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for _, expected := range []netip.Addr{first, second} {
		_, err := transport.Transport.DialContext(ctx, "tcp", member)
		var failure reverseproxy.DialError
		if !errors.As(err, &failure) || !strings.Contains(err.Error(), net.JoinHostPort(expected.String(), "8443")) {
			t.Fatalf("expected the current approved numeric endpoint, got %v", err)
		}
	}
	if _, err := transport.Transport.DialContext(ctx, "tcp", member); err == nil || !strings.Contains(err.Error(), unresolved.Error()) {
		t.Fatalf("expected DNS failure without a stale dial, got %v", err)
	}
	if _, err := transport.Transport.DialContext(ctx, "tcp", member); err == nil || err.Error() != "unavailable HTTP upstream" {
		t.Fatalf("unexpected dial after an inadmissible lookup result: %v", err)
	}
	if _, err := transport.Transport.DialContext(ctx, "tcp", "unlisted.invalid:8443"); err == nil || err.Error() != "unapproved HTTP upstream" {
		t.Fatalf("unexpected dial for an unlisted member: %v", err)
	}
}

func TestTLSUsesSelectedMemberIdentity(t *testing.T) {
	first, second := "first.invalid", "second.invalid"
	transport := &pinnedhttp.Transport{
		HTTPTransport:    reverseproxy.HTTPTransport{TLS: &reverseproxy.TLSConfig{}},
		AllowedUpstreams: []string{net.JoinHostPort(first, "8443"), net.JoinHostPort(second, "8443")},
		DeniedNetworks:   []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")},
	}
	if err := transport.Provision(caddy.Context{}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = transport.Cleanup() })
	// Observe the first TLS handshake record in memory for each selected member.
	// The production socket selection is covered by the numeric-dial test.
	names := make(chan string, 2)
	transport.Transport.DialContext = func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			_ = server.SetDeadline(time.Now().Add(2 * time.Second))
			conn := tls.Server(server, &tls.Config{GetCertificate: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
				names <- hello.ServerName
				return nil, errors.New("finished observing server name")
			}})
			_ = conn.Handshake()
		}()
		return client, nil
	}
	for _, host := range []string{first, second} {
		req, err := http.NewRequestWithContext(t.Context(), http.MethodHead, "https://"+host+":8443/", nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := transport.RoundTrip(req); err == nil {
			t.Fatal("expected the fixture to close its handshake")
		}
		select {
		case name := <-names:
			if name != host {
				t.Fatalf("TLS server name = %q, want %q", name, host)
			}
		default:
			t.Fatal("missing TLS server name")
		}
	}
}
