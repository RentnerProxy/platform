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

func TestTransportDialsOnlyConfiguredNumericAddresses(t *testing.T) {
	const member = "backend.invalid:8443"
	approved := netip.MustParseAddr("198.51.100.73")
	transport := &pinnedhttp.Transport{
		ApprovedAddresses: map[string][]netip.Addr{member: {approved}},
	}
	if err := transport.Provision(caddy.Context{}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = transport.Cleanup() })
	if transport.Transport.Proxy != nil {
		t.Fatal("pinned connections must use the direct transport")
	}
	// A cancelled dial reports the chosen remote endpoint without opening a socket.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := transport.Transport.DialContext(ctx, "tcp", member)
	var failure reverseproxy.DialError
	if !errors.As(err, &failure) || !strings.Contains(err.Error(), "198.51.100.73:8443") {
		t.Fatalf("expected the approved numeric endpoint, got %v", err)
	}
	if _, err := transport.Transport.DialContext(ctx, "tcp", "unlisted.invalid:8443"); err == nil || err.Error() != "unapproved HTTP upstream" {
		t.Fatalf("unexpected dial for an unlisted member: %v", err)
	}
}

func TestTLSUsesSelectedMemberIdentity(t *testing.T) {
	first, second := "first.invalid", "second.invalid"
	transport := &pinnedhttp.Transport{
		HTTPTransport: reverseproxy.HTTPTransport{TLS: &reverseproxy.TLSConfig{}},
		ApprovedAddresses: map[string][]netip.Addr{
			net.JoinHostPort(first, "8443"):  {netip.MustParseAddr("198.51.100.73")},
			net.JoinHostPort(second, "8443"): {netip.MustParseAddr("198.51.100.74")},
		},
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
