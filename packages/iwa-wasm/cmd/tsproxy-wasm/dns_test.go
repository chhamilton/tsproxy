package main

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"slices"
	"testing"
	"time"

	dnsmessage "golang.org/x/net/dns/dnsmessage"
	"tailscale.com/tailcfg"
	"tailscale.com/types/netmap"
	"tailscale.com/util/dnsname"
)

func buildTestDNSResponse(
	t *testing.T,
	rcode dnsmessage.RCode,
	qname string,
	qtype dnsmessage.Type,
	answers func(b *dnsmessage.Builder) error,
) []byte {
	t.Helper()
	name, err := dnsmessage.NewName(qname)
	if err != nil {
		t.Fatalf("NewName(%q): %v", qname, err)
	}
	b := dnsmessage.NewBuilder(nil, dnsmessage.Header{
		ID:       42,
		Response: true,
		RCode:    rcode,
	})
	if err := b.StartQuestions(); err != nil {
		t.Fatal(err)
	}
	if err := b.Question(dnsmessage.Question{
		Name:  name,
		Type:  qtype,
		Class: dnsmessage.ClassINET,
	}); err != nil {
		t.Fatal(err)
	}
	if answers != nil {
		if err := b.StartAnswers(); err != nil {
			t.Fatal(err)
		}
		if err := answers(&b); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := b.Finish()
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestBuildSearchCandidates(t *testing.T) {
	domains := []dnsname.FQDN{"tail-test.ts.net.", "corp.example.org."}

	// Single-label searches domains first, then bare label
	got, err := buildSearchCandidates("NAS", domains)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := []dnsname.FQDN{"nas.tail-test.ts.net.", "nas.corp.example.org.", "nas."}
	if !slices.Equal(got, want) {
		t.Fatalf("single-label got %v, want %v", got, want)
	}

	// Single-label without search domains
	got, err = buildSearchCandidates("box", nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !slices.Equal(got, []dnsname.FQDN{"box."}) {
		t.Fatalf("single-label no domains got %v", got)
	}

	// Multi-label tries base FQDN first, then search domains
	got, err = buildSearchCandidates("app.internal", []dnsname.FQDN{"corp.example.org."})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want = []dnsname.FQDN{"app.internal.", "app.internal.corp.example.org."}
	if !slices.Equal(got, want) {
		t.Fatalf("multi-label got %v, want %v", got, want)
	}

	// Trailing dot disables search domains
	got, err = buildSearchCandidates("nas.", domains)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !slices.Equal(got, []dnsname.FQDN{"nas."}) {
		t.Fatalf("trailing-dot got %v", got)
	}

	// Case-folding & deduplication
	got, err = buildSearchCandidates("Host", []dnsname.FQDN{"TAIL-TEST.TS.NET.", "tail-test.ts.net."})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want = []dnsname.FQDN{"host.tail-test.ts.net.", "host."}
	if !slices.Equal(got, want) {
		t.Fatalf("dedup got %v, want %v", got, want)
	}
}

func TestExtractIPsFromDNSResponse(t *testing.T) {
	// Empty buffer
	if ips, err := extractIPsFromDNSResponse(nil, dnsmessage.TypeA); err != nil || len(ips) != 0 {
		t.Fatalf("empty got (%v, %v)", ips, err)
	}

	// A + CNAME chain (and ignore AAAA when asking for A)
	aRaw := buildTestDNSResponse(t, dnsmessage.RCodeSuccess, "alias.example.", dnsmessage.TypeA, func(b *dnsmessage.Builder) error {
		alias, _ := dnsmessage.NewName("alias.example.")
		target, _ := dnsmessage.NewName("target.example.")
		if err := b.CNAMEResource(dnsmessage.ResourceHeader{Name: alias, Type: dnsmessage.TypeCNAME, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.CNAMEResource{CNAME: target}); err != nil {
			return err
		}
		if err := b.AAAAResource(dnsmessage.ResourceHeader{Name: target, Type: dnsmessage.TypeAAAA, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AAAAResource{AAAA: [16]byte{0xfd, 0x7a}}); err != nil {
			return err
		}
		return b.AResource(dnsmessage.ResourceHeader{Name: target, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AResource{A: [4]byte{100, 64, 0, 10}})
	})
	ips, err := extractIPsFromDNSResponse(aRaw, dnsmessage.TypeA)
	if err != nil || !slices.Equal(ips, []netip.Addr{netip.MustParseAddr("100.64.0.10")}) {
		t.Fatalf("A extraction got (%v, %v)", ips, err)
	}

	// AAAA extraction filters out A records
	aaaaRaw := buildTestDNSResponse(t, dnsmessage.RCodeSuccess, "dual.example.", dnsmessage.TypeAAAA, func(b *dnsmessage.Builder) error {
		name, _ := dnsmessage.NewName("dual.example.")
		if err := b.AResource(dnsmessage.ResourceHeader{Name: name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AResource{A: [4]byte{1, 2, 3, 4}}); err != nil {
			return err
		}
		return b.AAAAResource(dnsmessage.ResourceHeader{Name: name, Type: dnsmessage.TypeAAAA, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AAAAResource{AAAA: netip.MustParseAddr("fd7a:115c:a1e0::10").As16()})
	})
	ips, err = extractIPsFromDNSResponse(aaaaRaw, dnsmessage.TypeAAAA)
	if err != nil || !slices.Equal(ips, []netip.Addr{netip.MustParseAddr("fd7a:115c:a1e0::10")}) {
		t.Fatalf("AAAA extraction got (%v, %v)", ips, err)
	}

	// NXDOMAIN returns empty slice with nil error
	nxRaw := buildTestDNSResponse(t, dnsmessage.RCodeNameError, "missing.example.", dnsmessage.TypeA, nil)
	if ips, err := extractIPsFromDNSResponse(nxRaw, dnsmessage.TypeA); err != nil || len(ips) != 0 {
		t.Fatalf("NXDOMAIN got (%v, %v)", ips, err)
	}

	// SERVFAIL returns an error
	sfRaw := buildTestDNSResponse(t, dnsmessage.RCodeServerFailure, "broken.example.", dnsmessage.TypeA, nil)
	if _, err := extractIPsFromDNSResponse(sfRaw, dnsmessage.TypeA); err == nil {
		t.Fatal("expected error on SERVFAIL")
	}
}

func TestResolveDualStack(t *testing.T) {
	v4 := netip.MustParseAddr("100.64.0.1")
	v6 := netip.MustParseAddr("fd7a:115c:a1e0::1")

	// Both families fast
	ips, err := resolveDualStack(
		context.Background(),
		"ip",
		func(context.Context) ([]netip.Addr, error) { return []netip.Addr{v4}, nil },
		func(context.Context) ([]netip.Addr, error) { return []netip.Addr{v6}, nil },
	)
	if err != nil || !slices.Equal(ips, []netip.Addr{v4, v6}) {
		t.Fatalf("both fast got (%v, %v)", ips, err)
	}

	// v4 fast + v6 stalled -> returns after ~150ms grace period
	start := time.Now()
	ips, err = resolveDualStack(
		context.Background(),
		"ip",
		func(context.Context) ([]netip.Addr, error) { return []netip.Addr{v4}, nil },
		func(ctx context.Context) ([]netip.Addr, error) {
			<-ctx.Done()
			return nil, ctx.Err()
		},
	)
	elapsed := time.Since(start)
	if err != nil || !slices.Equal(ips, []netip.Addr{v4}) {
		t.Fatalf("stalled v6 got (%v, %v)", ips, err)
	}
	if elapsed > 1*time.Second {
		t.Fatalf("grace period took too long: %v", elapsed)
	}

	// v4 error + v6 ok -> returns v6
	ips, err = resolveDualStack(
		context.Background(),
		"ip",
		func(context.Context) ([]netip.Addr, error) { return nil, errors.New("v4 failed") },
		func(context.Context) ([]netip.Addr, error) { return []netip.Addr{v6}, nil },
	)
	if err != nil || !slices.Equal(ips, []netip.Addr{v6}) {
		t.Fatalf("v4 err + v6 ok got (%v, %v)", ips, err)
	}

	// Both fail -> returns v4Err
	v4Err := errors.New("v4 boom")
	_, err = resolveDualStack(
		context.Background(),
		"ip",
		func(context.Context) ([]netip.Addr, error) { return nil, v4Err },
		func(context.Context) ([]netip.Addr, error) { return nil, errors.New("v6 boom") },
	)
	if !errors.Is(err, v4Err) {
		t.Fatalf("both fail got %v, want %v", err, v4Err)
	}

	// Family filtering skips unused query
	v6Called := false
	ips, err = resolveDualStack(
		context.Background(),
		"ip4",
		func(context.Context) ([]netip.Addr, error) { return []netip.Addr{v4}, nil },
		func(context.Context) ([]netip.Addr, error) { v6Called = true; return []netip.Addr{v6}, nil },
	)
	if err != nil || v6Called || !slices.Equal(ips, []netip.Addr{v4}) {
		t.Fatalf("ip4 filter failed: ips=%v err=%v v6Called=%v", ips, err, v6Called)
	}

	v4Called := false
	ips, err = resolveDualStack(
		context.Background(),
		"ip6",
		func(context.Context) ([]netip.Addr, error) { v4Called = true; return []netip.Addr{v4}, nil },
		func(context.Context) ([]netip.Addr, error) { return []netip.Addr{v6}, nil },
	)
	if err != nil || v4Called || !slices.Equal(ips, []netip.Addr{v6}) {
		t.Fatalf("ip6 filter failed: ips=%v err=%v v4Called=%v", ips, err, v4Called)
	}
}

func TestSearchDomainsFromNetmap(t *testing.T) {
	if got := searchDomainsFromNetmap(nil); len(got) != 0 {
		t.Fatalf("nil netmap got %v", got)
	}

	nm := &netmap.NetworkMap{
		DNS: tailcfg.DNSConfig{
			Domains: []string{"CORP.EXAMPLE.", "tail-test.ts.net", "corp.example"},
			Proxied: true,
		},
		SelfNode: (&tailcfg.Node{Name: "node.tail-test.ts.net."}).View(),
	}
	got := searchDomainsFromNetmap(nm)
	want := []dnsname.FQDN{"corp.example.", "tail-test.ts.net."}
	if !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func makePipeTCPDNSServer(t *testing.T, handler func(q dnsmessage.Question) ([]byte, bool)) tcpDialFunc {
	t.Helper()
	return func(ctx context.Context, addr netip.AddrPort) (net.Conn, error) {
		clientConn, serverConn := net.Pipe()
		go func() {
			defer serverConn.Close()
			var lenBuf [2]byte
			if _, err := io.ReadFull(serverConn, lenBuf[:]); err != nil {
				return
			}
			qLen := binary.BigEndian.Uint16(lenBuf[:])
			qBuf := make([]byte, qLen)
			if _, err := io.ReadFull(serverConn, qBuf); err != nil {
				return
			}
			var parser dnsmessage.Parser
			qHdr, err := parser.Start(qBuf)
			if err != nil {
				return
			}
			q, err := parser.Question()
			if err != nil {
				return
			}
			resp, rawFrame := handler(q)
			if rawFrame {
				_, _ = serverConn.Write(resp)
				return
			}
			if len(resp) >= 2 {
				resp = slices.Clone(resp)
				binary.BigEndian.PutUint16(resp[:2], qHdr.ID)
			}
			frame := make([]byte, 2+len(resp))
			binary.BigEndian.PutUint16(frame[:2], uint16(len(resp)))
			copy(frame[2:], resp)
			_, _ = serverConn.Write(frame)
		}()
		return clientConn, nil
	}
}

func TestQuerySingleTCPDNS(t *testing.T) {
	resolver := netip.MustParseAddrPort("1.1.1.1:53")
	fqdn := dnsname.FQDN("app.example.")

	// 1. Valid A round-trip
	dialA := makePipeTCPDNSServer(t, func(q dnsmessage.Question) ([]byte, bool) {
		if q.Type != dnsmessage.TypeA || q.Name.String() != "app.example." {
			t.Errorf("unexpected question: %+v", q)
		}
		return buildTestDNSResponse(t, dnsmessage.RCodeSuccess, "app.example.", dnsmessage.TypeA, func(b *dnsmessage.Builder) error {
			n, _ := dnsmessage.NewName("app.example.")
			return b.AResource(dnsmessage.ResourceHeader{Name: n, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AResource{A: [4]byte{203, 0, 113, 5}})
		}), false
	})
	ips, err := querySingleTCPDNS(context.Background(), dialA, resolver, fqdn, dnsmessage.TypeA)
	if err != nil || !slices.Equal(ips, []netip.Addr{netip.MustParseAddr("203.0.113.5")}) {
		t.Fatalf("valid A got (%v, %v)", ips, err)
	}

	// 2. Valid AAAA round-trip
	dialAAAA := makePipeTCPDNSServer(t, func(q dnsmessage.Question) ([]byte, bool) {
		return buildTestDNSResponse(t, dnsmessage.RCodeSuccess, "app.example.", dnsmessage.TypeAAAA, func(b *dnsmessage.Builder) error {
			n, _ := dnsmessage.NewName("app.example.")
			return b.AAAAResource(dnsmessage.ResourceHeader{Name: n, Type: dnsmessage.TypeAAAA, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AAAAResource{AAAA: netip.MustParseAddr("2001:db8::5").As16()})
		}), false
	})
	ips, err = querySingleTCPDNS(context.Background(), dialAAAA, resolver, fqdn, dnsmessage.TypeAAAA)
	if err != nil || !slices.Equal(ips, []netip.Addr{netip.MustParseAddr("2001:db8::5")}) {
		t.Fatalf("valid AAAA got (%v, %v)", ips, err)
	}

	// 3. Zero-length TCP DNS response error
	dialZero := makePipeTCPDNSServer(t, func(dnsmessage.Question) ([]byte, bool) {
		return []byte{0x00, 0x00}, true
	})
	if _, err := querySingleTCPDNS(context.Background(), dialZero, resolver, fqdn, dnsmessage.TypeA); err == nil {
		t.Fatal("expected error for zero-length TCP DNS response")
	}

	// 4. Truncated EOF response error
	dialEOF := makePipeTCPDNSServer(t, func(dnsmessage.Question) ([]byte, bool) {
		return []byte{0x00, 0x20, 0x01, 0x02}, true
	})
	if _, err := querySingleTCPDNS(context.Background(), dialEOF, resolver, fqdn, dnsmessage.TypeA); err == nil {
		t.Fatal("expected error for truncated TCP DNS response")
	}

	// 5. SERVFAIL response error
	dialSF := makePipeTCPDNSServer(t, func(dnsmessage.Question) ([]byte, bool) {
		return buildTestDNSResponse(t, dnsmessage.RCodeServerFailure, "app.example.", dnsmessage.TypeA, nil), false
	})
	if _, err := querySingleTCPDNS(context.Background(), dialSF, resolver, fqdn, dnsmessage.TypeA); err == nil {
		t.Fatal("expected error for SERVFAIL")
	}

	// 6. Dial error propagation
	dialErr := errors.New("tcp dial refused")
	_, err = querySingleTCPDNS(context.Background(), func(context.Context, netip.AddrPort) (net.Conn, error) {
		return nil, dialErr
	}, resolver, fqdn, dnsmessage.TypeA)
	if !errors.Is(err, dialErr) {
		t.Fatalf("expected %v, got %v", dialErr, err)
	}
}

func TestQueryViaExitNodeTCP(t *testing.T) {
	fqdn := dnsname.FQDN("public.example.")
	var dialed []string

	// Fallback from 1.1.1.1:53 failure to 8.8.8.8:53 success
	fallbackDial := func(ctx context.Context, addr netip.AddrPort) (net.Conn, error) {
		dialed = append(dialed, addr.String())
		if addr.Addr().String() == "1.1.1.1" {
			return nil, errors.New("primary unreachable")
		}
		return makePipeTCPDNSServer(t, func(q dnsmessage.Question) ([]byte, bool) {
			return buildTestDNSResponse(t, dnsmessage.RCodeSuccess, "public.example.", q.Type, func(b *dnsmessage.Builder) error {
				if q.Type != dnsmessage.TypeA {
					return nil
				}
				n, _ := dnsmessage.NewName("public.example.")
				return b.AResource(dnsmessage.ResourceHeader{Name: n, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AResource{A: [4]byte{198, 51, 100, 9}})
			}), false
		})(ctx, addr)
	}
	ips, err := queryViaExitNodeTCP(context.Background(), fallbackDial, fqdn, "ip4")
	if err != nil || !slices.Equal(ips, []netip.Addr{netip.MustParseAddr("198.51.100.9")}) {
		t.Fatalf("fallback got (%v, %v)", ips, err)
	}
	if !slices.Contains(dialed, "1.1.1.1:53") || !slices.Contains(dialed, "8.8.8.8:53") {
		t.Fatalf("expected both resolvers dialed, got %v", dialed)
	}

	// Both fail -> returns error
	bothFail := func(context.Context, netip.AddrPort) (net.Conn, error) {
		return nil, errors.New("exit down")
	}
	if _, err := queryViaExitNodeTCP(context.Background(), bothFail, fqdn, "ip4"); err == nil {
		t.Fatal("expected error when both exit resolvers fail")
	}
}

func TestResolveHostIPsWithDeps(t *testing.T) {
	// Empty host returns IsNotFound
	_, err := resolveHostIPsWithDeps(context.Background(), resolveHostDeps{}, "tcp", "   ")
	var dnsErr *net.DNSError
	if !errors.As(err, &dnsErr) || !dnsErr.IsNotFound {
		t.Fatalf("empty host got %v", err)
	}

	// Literal IPv4 / bracketed IPv6 / IPv4-mapped / family mismatch
	ips, err := resolveHostIPsWithDeps(context.Background(), resolveHostDeps{}, "tcp4", "::ffff:100.64.0.7")
	if err != nil || !slices.Equal(ips, []netip.Addr{netip.MustParseAddr("100.64.0.7")}) {
		t.Fatalf("mapped v4 got (%v, %v)", ips, err)
	}
	ips, err = resolveHostIPsWithDeps(context.Background(), resolveHostDeps{}, "tcp6", "[fd7a:115c:a1e0::7]")
	if err != nil || !slices.Equal(ips, []netip.Addr{netip.MustParseAddr("fd7a:115c:a1e0::7")}) {
		t.Fatalf("bracketed v6 got (%v, %v)", ips, err)
	}
	if _, err := resolveHostIPsWithDeps(context.Background(), resolveHostDeps{}, "tcp4", "fd7a:115c:a1e0::7"); err == nil {
		t.Fatal("expected family mismatch for tcp4 with v6 literal")
	}
	if _, err := resolveHostIPsWithDeps(context.Background(), resolveHostDeps{}, "tcp6", "100.64.0.7"); err == nil {
		t.Fatal("expected family mismatch for tcp6 with v4 literal")
	}

	// Multi-candidate search domain resolution after NXDOMAIN
	nm := &netmap.NetworkMap{
		DNS: tailcfg.DNSConfig{Domains: []string{"tail-test.ts.net", "corp.example"}},
	}
	var queried []string
	deps := resolveHostDeps{
		netMap: nm,
		queryDNS: func(_ context.Context, name string, qtype dnsmessage.Type) ([]byte, error) {
			if qtype == dnsmessage.TypeA {
				queried = append(queried, name)
			}
			if name == "app.corp.example" && qtype == dnsmessage.TypeA {
				return buildTestDNSResponse(t, dnsmessage.RCodeSuccess, "app.corp.example.", dnsmessage.TypeA, func(b *dnsmessage.Builder) error {
					n, _ := dnsmessage.NewName("app.corp.example.")
					return b.AResource(dnsmessage.ResourceHeader{Name: n, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AResource{A: [4]byte{10, 20, 30, 40}})
				}), nil
			}
			return buildTestDNSResponse(t, dnsmessage.RCodeNameError, name+".", qtype, nil), nil
		},
		hasDNSRoute: func(dnsname.FQDN) bool { return true },
	}
	ips, err = resolveHostIPsWithDeps(context.Background(), deps, "tcp4", "app")
	if err != nil || !slices.Equal(ips, []netip.Addr{netip.MustParseAddr("10.20.30.40")}) {
		t.Fatalf("search domain resolution got (%v, %v)", ips, err)
	}
	if !slices.Equal(queried, []string{"app.tail-test.ts.net", "app.corp.example"}) {
		t.Fatalf("unexpected query order: %v", queried)
	}

	// Exit-node TCP fallback when unrouted vs suppressed when hasDNSRoute is true
	exitDialCalls := 0
	exitDeps := resolveHostDeps{
		hasExitNode: true,
		queryDNS: func(_ context.Context, name string, qtype dnsmessage.Type) ([]byte, error) {
			return buildTestDNSResponse(t, dnsmessage.RCodeNameError, name+".", qtype, nil), nil
		},
		hasDNSRoute: func(dnsname.FQDN) bool { return false },
		dialExitTCP: func(ctx context.Context, addr netip.AddrPort) (net.Conn, error) {
			exitDialCalls++
			return makePipeTCPDNSServer(t, func(q dnsmessage.Question) ([]byte, bool) {
				return buildTestDNSResponse(t, dnsmessage.RCodeSuccess, "ext.example.", q.Type, func(b *dnsmessage.Builder) error {
					n, _ := dnsmessage.NewName("ext.example.")
					return b.AResource(dnsmessage.ResourceHeader{Name: n, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AResource{A: [4]byte{93, 184, 216, 34}})
				}), false
			})(ctx, addr)
		},
	}
	ips, err = resolveHostIPsWithDeps(context.Background(), exitDeps, "tcp4", "ext.example")
	if err != nil || exitDialCalls == 0 || !slices.Equal(ips, []netip.Addr{netip.MustParseAddr("93.184.216.34")}) {
		t.Fatalf("unrouted exit fallback got ips=%v calls=%d err=%v", ips, exitDialCalls, err)
	}

	exitDialCalls = 0
	exitDeps.hasDNSRoute = func(dnsname.FQDN) bool { return true }
	if _, err := resolveHostIPsWithDeps(context.Background(), exitDeps, "tcp4", "ext.example"); err == nil || exitDialCalls != 0 {
		t.Fatalf("routed domain should skip exit fallback: calls=%d err=%v", exitDialCalls, err)
	}

	// Canceled context propagates immediately
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := resolveHostIPsWithDeps(canceledCtx, exitDeps, "tcp4", "ext.example"); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
}

func TestDNSResponseSecurityAndBlockedDialIPs(t *testing.T) {
	// 1. filterBlockedDialIPs drops loopback/unspecified and fails when all blocked
	filtered, err := filterBlockedDialIPs([]netip.Addr{
		netip.MustParseAddr("127.0.0.1"),
		netip.MustParseAddr("0.0.0.0"),
		netip.MustParseAddr("::ffff:127.0.0.1"),
		netip.MustParseAddr("100.64.0.9"),
	}, 443)
	if err != nil || len(filtered) != 1 || filtered[0].String() != "100.64.0.9:443" {
		t.Fatalf("expected only 100.64.0.9:443, got (%v, %v)", filtered, err)
	}
	if _, err := filterBlockedDialIPs([]netip.Addr{netip.MustParseAddr("127.0.0.1")}, 443); err == nil {
		t.Fatal("expected error when all resolved IPs are blocked")
	}

	// 2. extractIPsFromDNSResponse rejects Response=false
	var qb dnsmessage.Builder
	qb = dnsmessage.NewBuilder(nil, dnsmessage.Header{ID: 7, Response: false})
	rawQuery, err := qb.Finish()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := extractIPsFromDNSResponse(rawQuery, dnsmessage.TypeA); err == nil {
		t.Fatal("expected error for DNS message with Response=false")
	}

	// 3. querySingleTCPDNS rejects mismatched transaction ID
	resolver := netip.MustParseAddrPort("1.1.1.1:53")
	fqdn := dnsname.FQDN("app.example.")
	badIDDial := makePipeTCPDNSServer(t, func(q dnsmessage.Question) ([]byte, bool) {
		raw := buildTestDNSResponse(t, dnsmessage.RCodeSuccess, "app.example.", dnsmessage.TypeA, func(b *dnsmessage.Builder) error {
			n, _ := dnsmessage.NewName("app.example.")
			return b.AResource(dnsmessage.ResourceHeader{Name: n, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60}, dnsmessage.AResource{A: [4]byte{203, 0, 113, 5}})
		})
		frame := make([]byte, 2+len(raw))
		binary.BigEndian.PutUint16(frame[:2], uint16(len(raw)))
		copy(frame[2:], raw)
		frame[2] ^= 0xff // flip txID high byte
		return frame, true
	})
	if _, err := querySingleTCPDNS(context.Background(), badIDDial, resolver, fqdn, dnsmessage.TypeA); err == nil {
		t.Fatal("expected error for mismatched DNS transaction ID")
	}
}

func TestQuerySingleTCPDNSUnblocksOnContextCancel(t *testing.T) {
	resolver := netip.MustParseAddrPort("1.1.1.1:53")
	fqdn := dnsname.FQDN("slow.example.")

	stalledDial := func(ctx context.Context, addr netip.AddrPort) (net.Conn, error) {
		client, server := net.Pipe()
		// Drain the query bytes without responding, then wait for close.
		go func() {
			defer server.Close()
			_, _ = io.Copy(io.Discard, server)
		}()
		return client, nil
	}

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(50 * time.Millisecond)
		cancel()
	}()

	start := time.Now()
	_, err := querySingleTCPDNS(ctx, stalledDial, resolver, fqdn, dnsmessage.TypeA)
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("expected error when parent context is canceled")
	}
	if elapsed > time.Second {
		t.Fatalf("expected prompt unblock on context cancel, took %v", elapsed)
	}
}
