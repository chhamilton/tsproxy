package main

import (
	"context"
	"errors"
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
