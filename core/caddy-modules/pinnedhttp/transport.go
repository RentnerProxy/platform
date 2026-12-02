// Package pinnedhttp validates and pins each new connection to a numeric address.
package pinnedhttp

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/modules/caddyhttp/reverseproxy"
)

func init() { caddy.RegisterModule(&Transport{}) }

const (
	maxAddresses   = 16
	resolveTimeout = 3 * time.Second
)

// AddressResolver resolves configured hostnames under the dial deadline.
type AddressResolver interface {
	LookupNetIP(context.Context, string, string) ([]netip.Addr, error)
}

type Transport struct {
	reverseproxy.HTTPTransport
	AllowedUpstreams []string        `json:"allowed_upstreams"`
	DeniedNetworks   []netip.Prefix  `json:"denied_networks"`
	AddressResolver  AddressResolver `json:"-"`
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
	if len(t.AllowedUpstreams) == 0 || len(t.DeniedNetworks) == 0 ||
		slices.Contains(t.Versions, "3") || t.ProxyProtocol != "" {
		return errors.New("invalid pinned HTTP transport")
	}
	members := make(map[string]struct{}, len(t.AllowedUpstreams))
	for _, address := range t.AllowedUpstreams {
		host, port, err := net.SplitHostPort(address)
		number, portErr := strconv.ParseUint(port, 10, 16)
		if err != nil || portErr != nil || number == 0 || !allowedName(host) {
			return errors.New("invalid pinned HTTP upstream")
		}
		members[address] = struct{}{}
	}
	denied := slices.Clone(t.DeniedNetworks)
	for _, network := range denied {
		if !network.IsValid() || network.Addr().Is4In6() {
			return errors.New("invalid pinned HTTP address policy")
		}
	}
	resolver := t.AddressResolver
	if resolver == nil {
		// Native Go DNS uses the system resolver policy without an uncancellable
		// libc lookup. A temporary error in either IP family fails the lookup.
		resolver = &net.Resolver{PreferGo: true, StrictErrors: true}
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
		if _, ok := members[address]; !ok || network != "tcp" {
			return nil, reverseproxy.NewDialError(errors.New("unapproved HTTP upstream"))
		}
		host, port, _ := net.SplitHostPort(address)
		deadline, cancel := context.WithTimeout(ctx, time.Duration(t.DialTimeout))
		defer cancel()
		lookup, finishLookup := context.WithTimeout(deadline, resolveTimeout)
		approved, err := resolveAddresses(lookup, resolver, host)
		finishLookup()
		if err != nil {
			return nil, reverseproxy.NewDialError(err)
		}
		local, err := net.InterfaceAddrs()
		if err != nil {
			return nil, reverseproxy.NewDialError(err)
		}
		for _, ip := range approved {
			if !allowedAddress(ip, denied) || isLocal(ip, local) {
				return nil, reverseproxy.NewDialError(errors.New("unavailable HTTP upstream"))
			}
		}
		// The TLS handshake and pool retain the selected hostname. Only the
		// socket dial sees an approved numeric endpoint.
		return dialApproved(deadline, dial, network, port, approved)
	}
	return nil
}

func dialApproved(ctx context.Context, dial func(context.Context, string, string) (net.Conn, error), network, port string, approved []netip.Addr) (net.Conn, error) {
	end, _ := ctx.Deadline()
	var err error
	for i, ip := range approved {
		attempt, finish := context.WithTimeout(ctx, time.Until(end)/time.Duration(len(approved)-i))
		var conn net.Conn
		conn, err = dial(socketContext{attempt}, network, net.JoinHostPort(ip.Unmap().String(), port))
		finish()
		if err == nil {
			return conn, nil
		}
		if ctx.Err() != nil {
			break
		}
	}
	return nil, err
}

func allowedName(host string) bool {
	name := strings.ToLower(strings.TrimSuffix(host, "."))
	return name != "" && name != "localhost" && !strings.HasSuffix(name, ".localhost")
}

func resolveAddresses(ctx context.Context, resolver AddressResolver, host string) ([]netip.Addr, error) {
	if ip, err := netip.ParseAddr(host); err == nil {
		return []netip.Addr{ip}, nil
	}
	addresses, err := resolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	if len(addresses) == 0 || len(addresses) > maxAddresses {
		return nil, errors.New("unavailable HTTP upstream")
	}
	return addresses, nil
}

func allowedAddress(ip netip.Addr, denied []netip.Prefix) bool {
	if !ip.IsValid() || ip.Zone() != "" {
		return false
	}
	ip = ip.Unmap()
	return !slices.ContainsFunc(denied, func(network netip.Prefix) bool {
		return network.Contains(ip)
	})
}

func isLocal(ip netip.Addr, local []net.Addr) bool {
	ip = ip.Unmap()
	for _, address := range local {
		var raw net.IP
		switch address := address.(type) {
		case *net.IPNet:
			raw = address.IP
		case *net.IPAddr:
			raw = address.IP
		}
		if assigned, ok := netip.AddrFromSlice(raw); ok && assigned.Unmap() == ip {
			return true
		}
	}
	return false
}
