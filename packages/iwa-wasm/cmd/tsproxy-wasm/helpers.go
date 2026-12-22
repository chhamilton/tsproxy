package main

import (
	"cmp"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"slices"
	"strings"

	"tailscale.com/health"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/tsconst"
)

type wasmPrefsInput struct {
	ControlURL   string  `json:"controlUrl"`
	Hostname     string  `json:"hostname"`
	ExitNodeID   *string `json:"exitNodeId"`
	AllowLan     bool    `json:"allowLan"`
	AcceptDns    bool    `json:"acceptDns"`
	AcceptRoutes bool    `json:"acceptRoutes"`
}

type wasmPeerInfo struct {
	ID             string   `json:"id"`
	HostName       string   `json:"hostName"`
	DNSName        string   `json:"dnsName"`
	TailscaleIPs   []string `json:"tailscaleIps"`
	OS             string   `json:"os"`
	Online         bool     `json:"online"`
	ExitNodeOption bool     `json:"exitNodeOption"`
	ExitNodeActive bool     `json:"exitNodeActive"`
	PrimaryRoutes  []string `json:"primaryRoutes"`
	Tags           []string `json:"tags,omitempty"`
	CurAddr        string   `json:"curAddr,omitempty"`
	Relay          string   `json:"relay,omitempty"`
	Protocol       string   `json:"protocol,omitempty"`
	PQCapable      bool     `json:"pqCapable,omitempty"`
}

func toIpnPrefs(in wasmPrefsInput) *ipn.Prefs {
	p := ipn.NewPrefs()
	p.ControlURL = normalizeControlURL(in.ControlURL)
	p.Hostname = strings.TrimSpace(in.Hostname)
	p.WantRunning = true
	p.RouteAll = in.AcceptRoutes
	p.CorpDNS = in.AcceptDns
	p.ExitNodeAllowLANAccess = in.AllowLan
	if in.ExitNodeID != nil {
		p.ExitNodeID = tailcfg.StableNodeID(strings.TrimSpace(*in.ExitNodeID))
	}
	return p
}

func hasAuthenticatedSelfNode(p *ipnstate.PeerStatus) bool {
	return p != nil && (p.InNetworkMap || len(p.TailscaleIPs) > 0 || strings.TrimSpace(p.DNSName) != "")
}

func convertPeerStatus(p *ipnstate.PeerStatus, pqCapable bool) wasmPeerInfo {
	ips := make([]string, 0, len(p.TailscaleIPs))
	for _, addr := range p.TailscaleIPs {
		ips = append(ips, addr.String())
	}

	routes := make([]string, 0)
	if p.PrimaryRoutes != nil {
		for _, r := range p.PrimaryRoutes.All() {
			if r.Bits() == 0 {
				continue // Exclude 0.0.0.0/0 and ::/0 default exit routes from subnet list.
			}
			routes = append(routes, r.String())
		}
	}

	var tags []string
	if p.Tags != nil && p.Tags.Len() > 0 {
		tags = make([]string, 0, p.Tags.Len())
		for _, t := range p.Tags.All() {
			tags = append(tags, t)
		}
	}

	return wasmPeerInfo{
		ID:             string(p.ID),
		HostName:       p.HostName,
		DNSName:        strings.TrimSuffix(p.DNSName, "."),
		TailscaleIPs:   ips,
		OS:             p.OS,
		Online:         p.Online,
		ExitNodeOption: p.ExitNodeOption,
		ExitNodeActive: p.ExitNode,
		PrimaryRoutes:  routes,
		Tags:           tags,
		CurAddr:        p.CurAddr,
		Relay:          p.Relay,
		Protocol:       cmp.Or(p.Protocol, p.LastProtocol),
		PQCapable:      pqCapable,
	}
}

func closedPacketConnErr(closedByBridge bool) error {
	if closedByBridge {
		return fmt.Errorf("udp socket closed by bridge: %w", io.ErrClosedPipe)
	}
	return net.ErrClosed
}

func hasTransportRecoveryWarning(state ipn.State, hs *health.State) bool {
	if state != ipn.Running {
		return true
	}
	if hs == nil {
		return false
	}
	for _, code := range []health.WarnableCode{
		tsconst.HealthWarnableNotInMapPoll,
		tsconst.HealthWarnableNoDERPConnection,
		tsconst.HealthWarnableDERPTimedOut,
		tsconst.HealthWarnableMapResponseTimeout,
		tsconst.HealthWarnableNetworkStatus,
		tsconst.HealthWarnableNoUDP4Bind,
	} {
		if _, ok := hs.Warnings[code]; ok {
			return true
		}
	}
	return false
}

func normalizeControlURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.EqualFold(strings.TrimRight(trimmed, "/"), ipn.DefaultControlURL) {
		return ipn.DefaultControlURL
	}
	return trimmed
}

func tailnetNodeLabel(dnsName, hostName, magicSuffix, id string) string {
	dns := strings.TrimSuffix(strings.TrimSpace(dnsName), ".")
	sfx := strings.TrimSuffix(strings.TrimSpace(magicSuffix), ".")
	if dns != "" {
		if sfx != "" && strings.HasSuffix(strings.ToLower(dns), "."+strings.ToLower(sfx)) {
			return dns[:len(dns)-len(sfx)-1]
		}
		if sfx == "" {
			if i := strings.IndexByte(dns, '.'); i > 0 {
				return dns[:i]
			}
		}
		return dns
	}
	return cmp.Or(strings.TrimSpace(hostName), id)
}

func extractProbeHost(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return ""
	}
	if u, err := url.Parse(trimmed); err == nil && u.Hostname() != "" {
		return u.Hostname()
	}
	return trimmed
}

func isBlockedDialIP(ip netip.Addr) bool {
	u := ip.Unmap()
	return u.IsLoopback() || u.IsUnspecified()
}

func validateDialTarget(host string, port int) (string, error) {
	if port <= 0 || port > 65535 {
		return "", fmt.Errorf("invalid port %d", port)
	}

	cleanHost := strings.TrimRight(strings.TrimSpace(host), ".")
	cleanHost = strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(cleanHost, "["), "]"))
	cleanHost = strings.TrimRight(cleanHost, ".")
	if cleanHost == "" {
		return "", errors.New("not allowed: empty host")
	}
	lowerHost := strings.ToLower(cleanHost)
	if lowerHost == "localhost" || strings.HasSuffix(lowerHost, ".localhost") {
		return "", errors.New("not allowed: loopback target blocked")
	}
	addrHost := cleanHost
	if idx := strings.IndexByte(addrHost, '%'); idx >= 0 {
		addrHost = addrHost[:idx]
	}
	if ip, err := netip.ParseAddr(addrHost); err == nil && isBlockedDialIP(ip) {
		return "", errors.New("not allowed: loopback or unspecified IP target blocked")
	}
	return cleanHost, nil
}

func diffSortedLocalIPs(prev, raw []netip.Addr) ([]netip.Addr, bool) {
	sorted := make([]netip.Addr, len(raw))
	for i, ip := range raw {
		sorted[i] = ip.Unmap()
	}
	slices.SortFunc(sorted, netip.Addr.Compare)
	sorted = slices.Compact(sorted)
	return sorted, !slices.Equal(sorted, prev)
}
