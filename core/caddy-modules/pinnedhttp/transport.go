// Package pinnedhttp dials only the numeric addresses admitted by the controller.
package pinnedhttp

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"slices"
	"time"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/modules/caddyhttp/reverseproxy"
)

func init() { caddy.RegisterModule(&Transport{}) }

type Transport struct {
	reverseproxy.HTTPTransport
	ApprovedAddresses map[string][]netip.Addr `json:"approved_addresses"`
}

func (*Transport) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{
		ID:  "http.reverse_proxy.transport.rentnerproxy_pinned_http",
		New: func() caddy.Module { return new(Transport) },
	}
}

// Keep cancellation and deadlines. Caddy's ordinary dialer uses request-scoped
// dial metadata to substitute the original DNS name even when passed an IP.
type socketContext struct{ context.Context }

func (socketContext) Value(any) any { return nil }

func (t *Transport) Provision(ctx caddy.Context) error {
	if len(t.ApprovedAddresses) == 0 || slices.Contains(t.Versions, "3") || t.ProxyProtocol != "" {
		return errors.New("invalid pinned HTTP transport")
	}
	if err := t.HTTPTransport.Provision(ctx); err != nil {
		return err
	}
	rt := t.Transport
	if rt.DialContext == nil || rt.DialTLSContext != nil {
		return errors.New("pinned HTTP transport requires the standard TCP dialer")
	}
	dial := rt.DialContext
	rt.Proxy = nil
	rt.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		// The TLS handshake and connection pool retain the requested hostname.
		// Only the socket dial sees the approved numeric endpoint.
		_, port, err := net.SplitHostPort(address)
		approved := t.ApprovedAddresses[address]
		if err != nil || network != "tcp" || len(approved) == 0 {
			return nil, reverseproxy.NewDialError(errors.New("unapproved HTTP upstream"))
		}
		local, err := net.InterfaceAddrs()
		if err != nil {
			return nil, reverseproxy.NewDialError(err)
		}
		deadline, cancel := context.WithTimeout(ctx, time.Duration(t.DialTimeout))
		defer cancel()
		for _, ip := range approved {
			if !ip.IsValid() || ip.Zone() != "" || isLocal(ip, local) {
				return nil, reverseproxy.NewDialError(errors.New("unavailable HTTP upstream"))
			}
		}
		end, _ := deadline.Deadline()
		for i, ip := range approved {
			var conn net.Conn
			attempt, finish := context.WithTimeout(deadline, time.Until(end)/time.Duration(len(approved)-i))
			conn, err = dial(socketContext{attempt}, network, net.JoinHostPort(ip.String(), port))
			finish()
			if err == nil {
				return conn, nil
			}
			if deadline.Err() != nil {
				break
			}
		}
		return nil, err
	}
	return nil
}

// An address approved at apply time may have since been assigned to the appliance.
func isLocal(ip netip.Addr, local []net.Addr) bool {
	ip = ip.Unmap()
	for _, address := range local {
		if network, ok := address.(*net.IPNet); ok {
			if assigned, ok := netip.AddrFromSlice(network.IP); ok && assigned.Unmap() == ip {
				return true
			}
		}
	}
	return false
}
