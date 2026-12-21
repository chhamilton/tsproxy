package main

import (
	"net/netip"
	"slices"
	"testing"

	"tailscale.com/ipn"
)

func TestValidateDialTarget(t *testing.T) {
	tests := []struct {
		name    string
		host    string
		port    int
		want    string
		wantErr bool
	}{
		{name: "valid ipv4", host: "100.64.0.1", port: 22, want: "100.64.0.1"},
		{name: "valid ipv6 bracketed", host: "[fd7a:115c:a1e0::1]", port: 443, want: "fd7a:115c:a1e0::1"},
		{name: "valid ipv4-mapped tailnet", host: "::ffff:100.64.0.1", port: 80, want: "::ffff:100.64.0.1"},
		{name: "valid fqdn", host: "nas.tail-test.ts.net.", port: 8080, want: "nas.tail-test.ts.net"},
		{name: "port zero", host: "100.64.0.1", port: 0, wantErr: true},
		{name: "port negative", host: "100.64.0.1", port: -1, wantErr: true},
		{name: "port too high", host: "100.64.0.1", port: 65536, wantErr: true},
		{name: "empty host", host: "   ", port: 22, wantErr: true},
		{name: "localhost", host: "localhost", port: 22, wantErr: true},
		{name: "localhost uppercase trailing dot", host: "LOCALHOST.", port: 22, wantErr: true},
		{name: "sub localhost trailing dot", host: "sub.localhost.", port: 22, wantErr: true},
		{name: "127.0.0.1", host: "127.0.0.1", port: 22, wantErr: true},
		{name: "127.42.0.1", host: "127.42.0.1", port: 22, wantErr: true},
		{name: "0.0.0.0", host: "0.0.0.0", port: 22, wantErr: true},
		{name: "::", host: "::", port: 22, wantErr: true},
		{name: "::1", host: "::1", port: 22, wantErr: true},
		{name: "[::1]", host: "[::1]", port: 22, wantErr: true},
		{name: "[::1].", host: "[::1].", port: 22, wantErr: true},
		{name: "::1%lo", host: "::1%lo", port: 22, wantErr: true},
		{name: "[::1%eth0]", host: "[::1%eth0]", port: 22, wantErr: true},
		{name: "expanded ipv6 loopback", host: "0:0:0:0:0:0:0:1", port: 22, wantErr: true},
		{name: "mapped dotted loopback", host: "::ffff:127.0.0.1", port: 22, wantErr: true},
		{name: "mapped hex loopback", host: "::ffff:7f00:1", port: 22, wantErr: true},
		{name: "mapped dotted unspecified", host: "::ffff:0.0.0.0", port: 22, wantErr: true},
		{name: "mapped hex unspecified", host: "::ffff:0:0", port: 22, wantErr: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := validateDialTarget(tc.host, tc.port)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error for (%q, %d), got %q", tc.host, tc.port, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error for (%q, %d): %v", tc.host, tc.port, err)
			}
			if got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestIsBlockedDialIP(t *testing.T) {
	blocked := []string{"127.0.0.1", "0.0.0.0", "::1", "::", "::ffff:127.0.0.1", "::ffff:0.0.0.0"}
	for _, raw := range blocked {
		if !isBlockedDialIP(netip.MustParseAddr(raw)) {
			t.Errorf("expected %s to be blocked", raw)
		}
	}
	allowed := []string{"100.64.0.1", "192.168.1.10", "fd7a:115c:a1e0::1", "::ffff:100.64.0.1"}
	for _, raw := range allowed {
		if isBlockedDialIP(netip.MustParseAddr(raw)) {
			t.Errorf("expected %s to be allowed", raw)
		}
	}
}

func TestNormalizeControlURL(t *testing.T) {
	if got := normalizeControlURL(""); got != ipn.DefaultControlURL {
		t.Fatalf("empty got %q", got)
	}
	if got := normalizeControlURL("  HTTPS://ControlPlane.Tailscale.com/ "); got != ipn.DefaultControlURL {
		t.Fatalf("default variant got %q", got)
	}
	if got := normalizeControlURL("  https://hs.example.org/ "); got != "https://hs.example.org/" {
		t.Fatalf("custom got %q", got)
	}
}

func TestTailnetNodeLabel(t *testing.T) {
	if got := tailnetNodeLabel("nas.tail-test.ts.net.", "ubuntu", "tail-test.ts.net", "n1"); got != "nas" {
		t.Fatalf("magic dns got %q", got)
	}
	if got := tailnetNodeLabel("friend.other.ts.net.", "friend-box", "tail-test.ts.net", "n2"); got != "friend.other.ts.net" {
		t.Fatalf("external tailnet got %q", got)
	}
	if got := tailnetNodeLabel("router.example.org", "router", "", "n3"); got != "router" {
		t.Fatalf("empty suffix got %q", got)
	}
	if got := tailnetNodeLabel("", "Gateway", "tail-test.ts.net", "n4"); got != "Gateway" {
		t.Fatalf("hostname fallback got %q", got)
	}
	if got := tailnetNodeLabel("", "  ", "tail-test.ts.net", "n5"); got != "n5" {
		t.Fatalf("id fallback got %q", got)
	}
}

func TestExtractProbeHost(t *testing.T) {
	if got := extractProbeHost(""); got != "" {
		t.Fatalf("empty got %q", got)
	}
	if got := extractProbeHost("https://hs.example.org:8443/path"); got != "hs.example.org" {
		t.Fatalf("url got %q", got)
	}
	if got := extractProbeHost("  10.0.0.1  "); got != "10.0.0.1" {
		t.Fatalf("bare host got %q", got)
	}
}

func TestDiffSortedLocalIPs(t *testing.T) {
	v4 := netip.MustParseAddr("192.168.1.50")
	v6 := netip.MustParseAddr("2001:db8::1")
	mapped := netip.MustParseAddr("::ffff:192.168.1.50")

	first, changed := diffSortedLocalIPs(nil, []netip.Addr{v6, mapped, v4})
	if !changed {
		t.Fatal("expected initial list to report changed")
	}
	want := []netip.Addr{v4, v6}
	if !slices.Equal(first, want) {
		t.Fatalf("first got %v, want %v", first, want)
	}

	// Reversed arrival order with duplicate mapped IP must report changed == false
	second, changed := diffSortedLocalIPs(first, []netip.Addr{v4, v6, mapped})
	if changed {
		t.Fatalf("expected reversed/duplicate list to report unchanged (got %v)", second)
	}

	// Actual IP swap reports changed == true
	v4New := netip.MustParseAddr("10.0.0.25")
	third, changed := diffSortedLocalIPs(first, []netip.Addr{v6, v4New})
	if !changed || !slices.Equal(third, []netip.Addr{v4New, v6}) {
		t.Fatalf("swap got (%v, %v)", third, changed)
	}
}
