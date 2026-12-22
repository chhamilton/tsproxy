package main

import (
	"errors"
	"io"
	"net"
	"net/netip"
	"slices"
	"testing"

	"tailscale.com/health"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/tsconst"
	"tailscale.com/types/views"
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

func TestToIpnPrefs(t *testing.T) {
	exitID := "  nExit123  "
	p := toIpnPrefs(wasmPrefsInput{
		ControlURL:   "  https://controlplane.tailscale.com/ ",
		Hostname:     "  chromebook-iwa  ",
		ExitNodeID:   &exitID,
		AllowLan:     true,
		AcceptDns:    false,
		AcceptRoutes: true,
	})
	if p.ControlURL != ipn.DefaultControlURL {
		t.Fatalf("ControlURL got %q, want %q", p.ControlURL, ipn.DefaultControlURL)
	}
	if p.Hostname != "chromebook-iwa" {
		t.Fatalf("Hostname got %q", p.Hostname)
	}
	if !p.WantRunning || !p.RouteAll || p.CorpDNS || !p.ExitNodeAllowLANAccess {
		t.Fatalf("unexpected bool prefs: WantRunning=%v RouteAll=%v CorpDNS=%v AllowLAN=%v", p.WantRunning, p.RouteAll, p.CorpDNS, p.ExitNodeAllowLANAccess)
	}
	if p.ExitNodeID != tailcfg.StableNodeID("nExit123") {
		t.Fatalf("ExitNodeID got %q", p.ExitNodeID)
	}

	pNil := toIpnPrefs(wasmPrefsInput{
		ControlURL: "https://hs.example.org",
		Hostname:   "node",
		ExitNodeID: nil,
	})
	if pNil.ControlURL != "https://hs.example.org" || pNil.ExitNodeID != "" {
		t.Fatalf("nil exit node prefs got ControlURL=%q ExitNodeID=%q", pNil.ControlURL, pNil.ExitNodeID)
	}
}

func TestConvertPeerStatus(t *testing.T) {
	routes := views.SliceOf([]netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/0"),
		netip.MustParsePrefix("::/0"),
		netip.MustParsePrefix("192.168.10.0/24"),
	})
	tags := views.SliceOf([]string{"tag:server", "tag:prod"})
	got := convertPeerStatus(&ipnstate.PeerStatus{
		ID:             tailcfg.StableNodeID("n1"),
		HostName:       "raw-host",
		DNSName:        "nas.tail-test.ts.net.",
		TailscaleIPs:   []netip.Addr{netip.MustParseAddr("100.64.0.5")},
		OS:             "linux",
		Online:         true,
		ExitNodeOption: true,
		ExitNode:       false,
		PrimaryRoutes:  &routes,
		Tags:           &tags,
		CurAddr:        "198.51.100.10:41641",
		Relay:          "nyc",
		LastProtocol:   "wireguard",
	}, true)

	if got.DNSName != "nas.tail-test.ts.net" {
		t.Fatalf("DNSName got %q", got.DNSName)
	}
	if !slices.Equal(got.PrimaryRoutes, []string{"192.168.10.0/24"}) {
		t.Fatalf("PrimaryRoutes got %v", got.PrimaryRoutes)
	}
	if !slices.Equal(got.Tags, []string{"tag:server", "tag:prod"}) {
		t.Fatalf("Tags got %v", got.Tags)
	}
	if got.Protocol != "wireguard" || !got.PQCapable {
		t.Fatalf("Protocol=%q PQCapable=%v", got.Protocol, got.PQCapable)
	}

	// Explicit Protocol wins over LastProtocol; nil routes/tags yield empty slices
	minimal := convertPeerStatus(&ipnstate.PeerStatus{
		ID:           tailcfg.StableNodeID("n2"),
		Protocol:     "wg-v2",
		LastProtocol: "old",
	}, false)
	if minimal.Protocol != "wg-v2" || len(minimal.PrimaryRoutes) != 0 || minimal.Tags != nil {
		t.Fatalf("minimal got %+v", minimal)
	}
}

func TestHasTransportRecoveryWarning(t *testing.T) {
	if !hasTransportRecoveryWarning(ipn.Stopped, nil) {
		t.Fatal("expected Stopped state to trigger recovery")
	}
	if hasTransportRecoveryWarning(ipn.Running, nil) {
		t.Fatal("expected Running with nil health state to be healthy")
	}
	unrelated := &health.State{
		Warnings: map[health.WarnableCode]health.UnhealthyState{
			tsconst.HealthWarnableIsUsingUnstableVersion: {},
		},
	}
	if hasTransportRecoveryWarning(ipn.Running, unrelated) {
		t.Fatal("expected unrelated warning not to trigger recovery")
	}

	for _, code := range []health.WarnableCode{
		tsconst.HealthWarnableNotInMapPoll,
		tsconst.HealthWarnableNoDERPConnection,
		tsconst.HealthWarnableDERPTimedOut,
		tsconst.HealthWarnableMapResponseTimeout,
		tsconst.HealthWarnableNetworkStatus,
		tsconst.HealthWarnableNoUDP4Bind,
	} {
		hs := &health.State{
			Warnings: map[health.WarnableCode]health.UnhealthyState{code: {}},
		}
		if !hasTransportRecoveryWarning(ipn.Running, hs) {
			t.Errorf("expected %s to trigger recovery", code)
		}
	}
}

func TestClosedPacketConnErr(t *testing.T) {
	bridgeErr := closedPacketConnErr(true)
	if !errors.Is(bridgeErr, io.ErrClosedPipe) {
		t.Fatalf("expected closedPacketConnErr(true) to match io.ErrClosedPipe, got %v", bridgeErr)
	}
	if errors.Is(bridgeErr, net.ErrClosed) {
		t.Fatalf("expected closedPacketConnErr(true) NOT to match net.ErrClosed, got %v", bridgeErr)
	}

	callerErr := closedPacketConnErr(false)
	if !errors.Is(callerErr, net.ErrClosed) {
		t.Fatalf("expected closedPacketConnErr(false) to match net.ErrClosed, got %v", callerErr)
	}
	if errors.Is(callerErr, io.ErrClosedPipe) {
		t.Fatalf("expected closedPacketConnErr(false) NOT to match io.ErrClosedPipe, got %v", callerErr)
	}
}

func TestHasAuthenticatedSelfNode(t *testing.T) {
	if hasAuthenticatedSelfNode(nil) {
		t.Fatal("expected nil self node to be false")
	}
	if hasAuthenticatedSelfNode(&ipnstate.PeerStatus{HostName: "js", InNetworkMap: false}) {
		t.Fatal("expected pre-auth js self node to be false")
	}
	if !hasAuthenticatedSelfNode(&ipnstate.PeerStatus{InNetworkMap: true}) {
		t.Fatal("expected InNetworkMap=true self node to be true")
	}
	if !hasAuthenticatedSelfNode(&ipnstate.PeerStatus{TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.1")}}) {
		t.Fatal("expected self node with TailscaleIPs to be true")
	}
	if !hasAuthenticatedSelfNode(&ipnstate.PeerStatus{DNSName: "chromebook.tail-test.ts.net."}) {
		t.Fatal("expected self node with DNSName to be true")
	}
}
