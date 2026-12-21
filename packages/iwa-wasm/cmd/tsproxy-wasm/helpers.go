package main

import (
	"cmp"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"slices"
	"strings"

	"tailscale.com/ipn"
)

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
