package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/netip"
	"strings"
	"time"

	dnsmessage "golang.org/x/net/dns/dnsmessage"
	"tailscale.com/feature/buildfeatures"
	"tailscale.com/ipn/ipnlocal"
	"tailscale.com/tsd"
	"tailscale.com/types/netmap"
	"tailscale.com/util/dnsname"
	"tailscale.com/wgengine/netstack"
)

func filterBlockedDialIPs(ips []netip.Addr, port uint16) ([]netip.AddrPort, error) {
	out := make([]netip.AddrPort, 0, len(ips))
	for _, ip := range ips {
		if isBlockedDialIP(ip) {
			continue
		}
		out = append(out, netip.AddrPortFrom(ip.Unmap(), port))
	}
	if len(out) == 0 && len(ips) > 0 {
		return nil, errors.New("not allowed: resolved to blocked loopback or unspecified IP")
	}
	return out, nil
}

func newUserDialResolver(
	lb *ipnlocal.LocalBackend,
	sys *tsd.System,
	ns *netstack.Impl,
) func(ctx context.Context, network, host string, port uint16) ([]netip.AddrPort, error) {
	return func(ctx context.Context, network, host string, port uint16) ([]netip.AddrPort, error) {
		ips, err := resolveHostIPs(ctx, lb, sys, ns, network, host)
		if err != nil {
			return nil, err
		}
		return filterBlockedDialIPs(ips, port)
	}
}

type tcpDialFunc func(ctx context.Context, addr netip.AddrPort) (net.Conn, error)

type resolveHostDeps struct {
	netMap      *netmap.NetworkMap
	hasExitNode bool
	queryDNS    func(ctx context.Context, name string, qtype dnsmessage.Type) ([]byte, error)
	hasDNSRoute func(fqdn dnsname.FQDN) bool
	dialExitTCP tcpDialFunc
}

func resolveHostIPs(
	ctx context.Context,
	lb *ipnlocal.LocalBackend,
	sys *tsd.System,
	ns *netstack.Impl,
	network string,
	host string,
) ([]netip.Addr, error) {
	deps := resolveHostDeps{
		netMap:      lb.NetMapWithPeers(),
		hasExitNode: !lb.Prefs().ExitNodeID().IsZero(),
		queryDNS: func(qCtx context.Context, name string, qtype dnsmessage.Type) ([]byte, error) {
			raw, _, err := lb.QueryDNS(qCtx, name, qtype)
			return raw, err
		},
		hasDNSRoute: func(fqdn dnsname.FQDN) bool {
			return hasConfiguredDNSRoute(sys, fqdn)
		},
		dialExitTCP: func(dCtx context.Context, addr netip.AddrPort) (net.Conn, error) {
			return ns.DialContextTCP(dCtx, addr)
		},
	}
	return resolveHostIPsWithDeps(ctx, deps, network, host)
}

func resolveHostIPsWithDeps(
	ctx context.Context,
	deps resolveHostDeps,
	network string,
	host string,
) ([]netip.Addr, error) {
	host = strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(host, "["), "]"))
	if host == "" {
		return nil, &net.DNSError{Err: "empty hostname", Name: host, IsNotFound: true}
	}

	family := "ip"
	switch {
	case strings.HasSuffix(network, "4"):
		family = "ip4"
	case strings.HasSuffix(network, "6"):
		family = "ip6"
	}

	if ip, err := netip.ParseAddr(strings.TrimSuffix(host, ".")); err == nil {
		ip = ip.Unmap()
		if (family == "ip4" && ip.Is6()) || (family == "ip6" && ip.Is4()) {
			return nil, &net.DNSError{Err: "address family mismatch", Name: host, IsNotFound: true}
		}
		return []netip.Addr{ip}, nil
	}

	candidates, err := buildSearchCandidates(host, searchDomainsFromNetmap(deps.netMap))
	if err != nil {
		return nil, &net.DNSError{Err: err.Error(), Name: host, IsNotFound: true}
	}

	var lastErr error
	for _, fqdn := range candidates {
		if err := ctx.Err(); err != nil {
			return nil, err
		}

		ips, qErr := queryCandidateDNSWithFn(ctx, deps.queryDNS, family, fqdn)
		if len(ips) > 0 {
			return ips, nil
		}

		routed := deps.hasDNSRoute(fqdn)
		if !routed && deps.hasExitNode {
			exitIPs, exitErr := queryViaExitNodeTCP(ctx, deps.dialExitTCP, fqdn, family)
			if len(exitIPs) > 0 {
				return exitIPs, nil
			}
			if exitErr != nil {
				lastErr = exitErr
			}
		}

		if qErr != nil {
			lastErr = qErr
		}
	}

	if lastErr != nil {
		return nil, fmt.Errorf("resolve %q: %w", host, lastErr)
	}
	return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
}

const (
	perCandidateDNSTimeout = 5 * time.Second
	dualStackGracePeriod   = 150 * time.Millisecond
)

type dnsFamilyResult struct {
	ips []netip.Addr
	err error
}

func resolveDualStack(
	ctx context.Context,
	family string,
	queryV4Fn func(ctx context.Context) ([]netip.Addr, error),
	queryV6Fn func(ctx context.Context) ([]netip.Addr, error),
) ([]netip.Addr, error) {
	qCtx, cancel := context.WithTimeout(ctx, perCandidateDNSTimeout)
	defer cancel()

	var (
		v4Ch, v6Ch       <-chan dnsFamilyResult
		pending          int
		v4IPs, v6IPs     []netip.Addr
		v4Err, v6Err     error
		graceTimer       *time.Timer
		graceTimerC      <-chan time.Time
	)

	if family != "ip6" {
		ch := make(chan dnsFamilyResult, 1)
		v4Ch = ch
		pending++
		go func() {
			ips, err := queryV4Fn(qCtx)
			ch <- dnsFamilyResult{ips: ips, err: err}
		}()
	}
	if family != "ip4" {
		ch := make(chan dnsFamilyResult, 1)
		v6Ch = ch
		pending++
		go func() {
			ips, err := queryV6Fn(qCtx)
			ch <- dnsFamilyResult{ips: ips, err: err}
		}()
	}

	defer func() {
		if graceTimer != nil {
			graceTimer.Stop()
		}
	}()

	startGraceIfReady := func() {
		if pending > 0 && graceTimer == nil && (len(v4IPs) > 0 || len(v6IPs) > 0) {
			graceTimer = time.NewTimer(dualStackGracePeriod)
			graceTimerC = graceTimer.C
		}
	}

	for pending > 0 {
		select {
		case res := <-v4Ch:
			v4Ch = nil
			pending--
			v4IPs = res.ips
			v4Err = res.err
			startGraceIfReady()
		case res := <-v6Ch:
			v6Ch = nil
			pending--
			v6IPs = res.ips
			v6Err = res.err
			startGraceIfReady()
		case <-graceTimerC:
			pending = 0
		}
	}

	ips := make([]netip.Addr, 0, len(v4IPs)+len(v6IPs))
	ips = append(ips, v4IPs...)
	ips = append(ips, v6IPs...)
	if len(ips) > 0 {
		return ips, nil
	}
	if v4Err != nil {
		return nil, v4Err
	}
	return nil, v6Err
}

func queryCandidateDNSWithFn(
	ctx context.Context,
	queryDNS func(ctx context.Context, name string, qtype dnsmessage.Type) ([]byte, error),
	family string,
	fqdn dnsname.FQDN,
) ([]netip.Addr, error) {
	name := fqdn.WithoutTrailingDot()
	return resolveDualStack(
		ctx,
		family,
		func(qCtx context.Context) ([]netip.Addr, error) {
			raw, err := queryDNS(qCtx, name, dnsmessage.TypeA)
			if err != nil {
				return nil, err
			}
			return extractIPsFromDNSResponse(raw, dnsmessage.TypeA)
		},
		func(qCtx context.Context) ([]netip.Addr, error) {
			raw, err := queryDNS(qCtx, name, dnsmessage.TypeAAAA)
			if err != nil {
				return nil, err
			}
			return extractIPsFromDNSResponse(raw, dnsmessage.TypeAAAA)
		},
	)
}

func queryViaExitNodeTCP(
	ctx context.Context,
	dialTCP tcpDialFunc,
	fqdn dnsname.FQDN,
	family string,
) ([]netip.Addr, error) {
	resolvers := []netip.AddrPort{
		netip.MustParseAddrPort("1.1.1.1:53"),
		netip.MustParseAddrPort("8.8.8.8:53"),
	}
	var lastErr error
	for _, resolverAddr := range resolvers {
		ips, err := resolveDualStack(
			ctx,
			family,
			func(qCtx context.Context) ([]netip.Addr, error) {
				return querySingleTCPDNS(qCtx, dialTCP, resolverAddr, fqdn, dnsmessage.TypeA)
			},
			func(qCtx context.Context) ([]netip.Addr, error) {
				return querySingleTCPDNS(qCtx, dialTCP, resolverAddr, fqdn, dnsmessage.TypeAAAA)
			},
		)
		if len(ips) > 0 {
			return ips, nil
		}
		if err != nil {
			lastErr = err
		}
	}
	return nil, lastErr
}

func querySingleTCPDNS(
	ctx context.Context,
	dialTCP tcpDialFunc,
	resolverAddr netip.AddrPort,
	fqdn dnsname.FQDN,
	qtype dnsmessage.Type,
) ([]netip.Addr, error) {
	name, err := dnsmessage.NewName(fqdn.WithTrailingDot())
	if err != nil {
		return nil, err
	}
	txID := uint16(rand.IntN(1 << 16))
	builder := dnsmessage.NewBuilder(nil, dnsmessage.Header{
		ID:               txID,
		RecursionDesired: true,
	})
	builder.StartQuestions()
	if err := builder.Question(dnsmessage.Question{
		Name:  name,
		Type:  qtype,
		Class: dnsmessage.ClassINET,
	}); err != nil {
		return nil, err
	}
	wireQuery, err := builder.Finish()
	if err != nil {
		return nil, err
	}

	dialCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	conn, err := dialTCP(dialCtx, resolverAddr)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	stopClose := context.AfterFunc(dialCtx, func() {
		_ = conn.Close()
	})
	defer stopClose()

	if deadline, ok := dialCtx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}

	frame := make([]byte, 2+len(wireQuery))
	binary.BigEndian.PutUint16(frame[:2], uint16(len(wireQuery)))
	copy(frame[2:], wireQuery)
	if _, err := conn.Write(frame); err != nil {
		return nil, err
	}

	var lenBuf [2]byte
	if _, err := io.ReadFull(conn, lenBuf[:]); err != nil {
		return nil, err
	}
	respLen := int(binary.BigEndian.Uint16(lenBuf[:]))
	if respLen == 0 {
		return nil, errors.New("invalid TCP DNS response length")
	}
	respBuf := make([]byte, respLen)
	if _, err := io.ReadFull(conn, respBuf); err != nil {
		return nil, err
	}
	return extractIPsFromDNSResponseWithCheck(respBuf, qtype, &txID)
}

func extractIPsFromDNSResponse(raw []byte, wantType dnsmessage.Type) ([]netip.Addr, error) {
	return extractIPsFromDNSResponseWithCheck(raw, wantType, nil)
}

func extractIPsFromDNSResponseWithCheck(
	raw []byte,
	wantType dnsmessage.Type,
	expectedID *uint16,
) ([]netip.Addr, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var parser dnsmessage.Parser
	hdr, err := parser.Start(raw)
	if err != nil {
		return nil, err
	}
	if !hdr.Response {
		return nil, errors.New("dns message is not a response")
	}
	if expectedID != nil && hdr.ID != *expectedID {
		return nil, fmt.Errorf("dns transaction id mismatch: got %d, want %d", hdr.ID, *expectedID)
	}
	if err := parser.SkipAllQuestions(); err != nil {
		return nil, err
	}
	if hdr.RCode != dnsmessage.RCodeSuccess && hdr.RCode != dnsmessage.RCodeNameError {
		return nil, fmt.Errorf("dns rcode %v", hdr.RCode)
	}

	var out []netip.Addr
	for {
		rh, err := parser.AnswerHeader()
		if err == dnsmessage.ErrSectionDone {
			break
		}
		if err != nil {
			return out, err
		}
		if rh.Type == dnsmessage.TypeA && wantType == dnsmessage.TypeA {
			a, err := parser.AResource()
			if err != nil {
				return out, err
			}
			out = append(out, netip.AddrFrom4(a.A))
		} else if rh.Type == dnsmessage.TypeAAAA && wantType == dnsmessage.TypeAAAA {
			aaaa, err := parser.AAAAResource()
			if err != nil {
				return out, err
			}
			out = append(out, netip.AddrFrom16(aaaa.AAAA))
		} else {
			if err := parser.SkipAnswer(); err != nil {
				return out, err
			}
		}
	}
	return out, nil
}

func hasConfiguredDNSRoute(sys *tsd.System, fqdn dnsname.FQDN) bool {
	if !buildfeatures.HasDNS || sys == nil {
		return false
	}
	dm, ok := sys.DNSManager.GetOK()
	if !ok || dm == nil {
		return false
	}
	return dm.Resolver().HasConfiguredRouteFor(fqdn)
}

func searchDomainsFromNetmap(nm *netmap.NetworkMap) []dnsname.FQDN {
	if nm == nil {
		return nil
	}
	var out []dnsname.FQDN
	seen := make(map[dnsname.FQDN]struct{})
	add := func(raw string) {
		fqdn, err := dnsname.ToFQDN(raw)
		if err != nil || fqdn == "." {
			return
		}
		lower := dnsname.FQDN(strings.ToLower(string(fqdn)))
		if _, exists := seen[lower]; !exists {
			seen[lower] = struct{}{}
			out = append(out, lower)
		}
	}
	for _, d := range nm.DNS.Domains {
		add(d)
	}
	if nm.DNS.Proxied {
		if sfx := nm.MagicDNSSuffix(); sfx != "" {
			add(sfx)
		}
	}
	return out
}

func buildSearchCandidates(host string, searchDomains []dnsname.FQDN) ([]dnsname.FQDN, error) {
	hasTrailingDot := strings.HasSuffix(host, ".")
	trimmed := strings.TrimSuffix(host, ".")
	isSingleLabel := !strings.Contains(trimmed, ".") && !hasTrailingDot

	baseFQDN, err := dnsname.ToFQDN(trimmed)
	if err != nil {
		return nil, err
	}

	if hasTrailingDot {
		return []dnsname.FQDN{baseFQDN}, nil
	}

	var out []dnsname.FQDN
	seen := make(map[dnsname.FQDN]struct{})
	add := func(f dnsname.FQDN) {
		lower := dnsname.FQDN(strings.ToLower(string(f)))
		if _, ok := seen[lower]; !ok {
			seen[lower] = struct{}{}
			out = append(out, lower)
		}
	}

	if !isSingleLabel {
		add(baseFQDN)
	}
	for _, sd := range searchDomains {
		joined := baseFQDN.WithoutTrailingDot() + "." + sd.WithTrailingDot()
		if f, err := dnsname.ToFQDN(joined); err == nil {
			add(f)
		}
	}
	if isSingleLabel {
		add(baseFQDN)
	}
	return out, nil
}
