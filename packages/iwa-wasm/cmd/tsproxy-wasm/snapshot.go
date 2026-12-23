//go:build js && wasm

package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net/netip"
	"slices"
	"strings"
	"syscall/js"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/tailcfg"
	"tailscale.com/tailcfg/nodecap"
	"tailscale.com/tsconst"
	"tailscale.com/version"
)

type wasmExitNodeRef struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

type wasmSnapshot struct {
	BackendState     string           `json:"backendState"`
	ControlURL       string           `json:"controlUrl"`
	TailscaleVersion string           `json:"tailscaleVersion,omitempty"`
	TailnetName      string           `json:"tailnetName,omitempty"`
	MagicDNSSuffix   string           `json:"magicDnsSuffix"`
	SearchDomains    []string         `json:"searchDomains"`
	SplitDNSDomains  []string         `json:"splitDnsDomains,omitempty"`
	DerpHosts        []string         `json:"derpHosts"`
	SelfNode         *wasmPeerInfo    `json:"selfNode"`
	Peers            []wasmPeerInfo   `json:"peers"`
	AcceptedSubnets  []string         `json:"acceptedSubnets"`
	ActiveExitNode   *wasmExitNodeRef `json:"activeExitNode"`
	BrowseToURL      *string          `json:"browseToUrl"`
	HealthWarnings   []string         `json:"healthWarnings,omitempty"`
	ErrorMessage     *string          `json:"errorMessage"`
}

type wasmPingResponse struct {
	PeerID    string `json:"peerId"`
	LatencyMs int    `json:"latencyMs,omitempty"`
	Via       string `json:"via,omitempty"`
	Error     string `json:"error,omitempty"`
}

type wasmRefreshResult struct {
	Changed  bool `json:"changed"`
	HasIP    bool `json:"hasIP"`
	ResetRan bool `json:"resetRan"`
	Healthy  bool `json:"healthy"`
}

func (e *wasmEngine) triggerStatusPush() {
	select {
	case e.statusTrigger <- struct{}{}:
	default:
	}
}

func (e *wasmEngine) statusLoop() {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()

	e.emitSnapshot()

	for {
		select {
		case <-e.stopCh:
			return
		case <-ticker.C:
			e.emitSnapshot()
		case <-e.statusTrigger:
			// Debounce rapid state transitions during startup/login.
			select {
			case <-e.stopCh:
				return
			case <-time.After(50 * time.Millisecond):
			}
			// Drain any duplicate trigger queued during debounce.
			select {
			case <-e.statusTrigger:
			default:
			}
			e.emitSnapshot()
		}
	}
}

func (e *wasmEngine) isReconnecting() bool {
	e.notifyMu.Lock()
	defer e.notifyMu.Unlock()
	return !e.reconnectingUntil.IsZero() && time.Now().Before(e.reconnectingUntil)
}

func (e *wasmEngine) emitSnapshot() {
	if e.isReconnecting() {
		st := e.lb.Status()
		prefs := e.lb.Prefs()
		if prefs.Valid() && prefs.WantRunning() && st != nil &&
			st.BackendState != "Running" &&
			st.BackendState != "NeedsLogin" &&
			st.BackendState != "NeedsMachineAuth" {
			return
		}
	}
	snap := e.buildSnapshot()
	raw, err := json.Marshal(snap)
	if err != nil {
		return
	}
	if fn := e.callbacks.Get("onSnapshot"); fn.Type() == js.TypeFunction {
		fn.Invoke(string(raw))
	}
}

func (e *wasmEngine) buildSnapshot() wasmSnapshot {
	st := e.lb.Status()
	nm := e.lb.NetMapWithPeers()
	prefs := e.lb.Prefs()

	e.notifyMu.Lock()
	browseURL := e.lastBrowseToURL
	notifyErr := e.lastNotifyErr
	needsAuthNote := e.needsAuthNote
	e.notifyMu.Unlock()

	if st != nil && st.AuthURL != "" {
		browseURL = st.AuthURL
	}

	rawState := "Stopped"
	if st != nil && st.BackendState != "" {
		rawState = st.BackendState
	}

	backendState := "Stopped"
	switch rawState {
	case "Running":
		backendState = "Running"
	case "Starting":
		backendState = "Starting"
	case "NeedsLogin":
		backendState = "NeedsLogin"
	case "NeedsMachineAuth":
		backendState = "NeedsLogin"
		if notifyErr == "" {
			notifyErr = "Machine awaiting approval in your tailnet admin console."
		}
	case "Stopped", "NoState":
		backendState = "Stopped"
	default:
		backendState = "Stopped"
	}
	if needsAuthNote && notifyErr == "" {
		notifyErr = "Machine awaiting approval in your tailnet admin console."
	}

	var selfNode *wasmPeerInfo
	if st != nil && hasAuthenticatedSelfNode(st.Self) {
		converted := convertPeerStatus(st.Self, true)
		selfNode = &converted
	}

	magicSuffix := ""
	tailnetName := ""
	if st != nil {
		magicSuffix = strings.TrimSuffix(st.MagicDNSSuffix, ".")
		if st.CurrentTailnet != nil {
			tailnetName = st.CurrentTailnet.Name
			if s := strings.TrimSuffix(st.CurrentTailnet.MagicDNSSuffix, "."); s != "" {
				magicSuffix = s
			}
		}
	}

	pqCapableByID := make(map[tailcfg.StableNodeID]bool)
	if nm != nil {
		for _, np := range nm.Peers {
			if !np.Valid() {
				continue
			}
			pqCapableByID[np.StableID()] = np.Cap() >= 152 && !np.HasCap(nodecap.DisableHybridHandshakes)
		}
	}

	peers := make([]wasmPeerInfo, 0)
	subnetSet := make(map[string]struct{})
	peerLabelByID := make(map[string]string)

	if st != nil {
		for _, p := range st.Peer {
			if p == nil {
				continue
			}
			converted := convertPeerStatus(p, pqCapableByID[p.ID])
			peers = append(peers, converted)
			peerLabelByID[converted.ID] = tailnetNodeLabel(converted.DNSName, converted.HostName, magicSuffix, converted.ID)
			if prefs.RouteAll() {
				for _, r := range converted.PrimaryRoutes {
					subnetSet[r] = struct{}{}
				}
			}
		}
	}
	slices.SortFunc(peers, func(a, b wasmPeerInfo) int {
		aLabel := strings.ToLower(tailnetNodeLabel(a.DNSName, a.HostName, magicSuffix, a.ID))
		bLabel := strings.ToLower(tailnetNodeLabel(b.DNSName, b.HostName, magicSuffix, b.ID))
		if c := strings.Compare(aLabel, bLabel); c != 0 {
			return c
		}
		return strings.Compare(a.ID, b.ID)
	})

	acceptedSubnets := make([]string, 0, len(subnetSet))
	for s := range subnetSet {
		acceptedSubnets = append(acceptedSubnets, s)
	}
	slices.Sort(acceptedSubnets)

	var activeExit *wasmExitNodeRef
	if exitID := prefs.ExitNodeID(); !exitID.IsZero() {
		idStr := string(exitID)
		label := cmp.Or(peerLabelByID[idStr], idStr)
		activeExit = &wasmExitNodeRef{ID: idStr, Label: label}
	} else if st != nil && st.ExitNodeStatus != nil && !st.ExitNodeStatus.ID.IsZero() {
		idStr := string(st.ExitNodeStatus.ID)
		label := cmp.Or(peerLabelByID[idStr], idStr)
		activeExit = &wasmExitNodeRef{ID: idStr, Label: label}
	}

	searchDomains := make([]string, 0)
	splitDnsDomains := make([]string, 0)
	derpHosts := make([]string, 0)
	if nm != nil {
		for _, d := range nm.DNS.Domains {
			clean := strings.TrimSuffix(strings.TrimSpace(d), ".")
			if clean != "" && !slices.Contains(searchDomains, clean) {
				searchDomains = append(searchDomains, clean)
			}
		}
		if len(nm.DNS.Routes) > 0 {
			seenSplit := make(map[string]struct{}, len(nm.DNS.Routes))
			for rawDomain := range nm.DNS.Routes {
				clean := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(rawDomain), "."))
				if clean == "" {
					continue
				}
				if _, ok := seenSplit[clean]; !ok {
					seenSplit[clean] = struct{}{}
					splitDnsDomains = append(splitDnsDomains, clean)
				}
			}
			slices.Sort(splitDnsDomains)
		}
		if nm.DERPMap != nil {
			seenDerp := make(map[string]struct{})
			for _, region := range nm.DERPMap.Regions {
				if region == nil {
					continue
				}
				for _, node := range region.Nodes {
					if node == nil || node.HostName == "" {
						continue
					}
					h := strings.ToLower(strings.TrimSpace(node.HostName))
					if _, ok := seenDerp[h]; !ok {
						seenDerp[h] = struct{}{}
						derpHosts = append(derpHosts, h)
					}
				}
			}
			slices.Sort(derpHosts)
		}
	}

	var suppressedHealthText string
	if ht := e.lb.HealthTracker(); ht != nil {
		if hs := ht.CurrentState(); hs != nil {
			if u, ok := hs.Warnings[tsconst.HealthWarnableIsUsingUnstableVersion]; ok {
				suppressedHealthText = u.Text
			}
		}
	}
	var healthWarnings []string
	if st != nil && len(st.Health) > 0 {
		for _, w := range st.Health {
			if suppressedHealthText != "" && w == suppressedHealthText {
				continue
			}
			healthWarnings = append(healthWarnings, w)
		}
	}

	var browsePtr *string
	if browseURL != "" {
		b := browseURL
		browsePtr = &b
	}
	var errPtr *string
	if notifyErr != "" {
		em := notifyErr
		errPtr = &em
	}

	return wasmSnapshot{
		BackendState:     backendState,
		ControlURL:       normalizeControlURL(prefs.ControlURL()),
		TailscaleVersion: version.Long(),
		TailnetName:      tailnetName,
		MagicDNSSuffix:   magicSuffix,
		SearchDomains:    searchDomains,
		SplitDNSDomains:  splitDnsDomains,
		DerpHosts:        derpHosts,
		SelfNode:         selfNode,
		Peers:            peers,
		AcceptedSubnets:  acceptedSubnets,
		ActiveExitNode:   activeExit,
		BrowseToURL:      browsePtr,
		HealthWarnings:   healthWarnings,
		ErrorMessage:     errPtr,
	}
}

func (e *wasmEngine) needsTransportRecovery() bool {
	ht := e.lb.HealthTracker()
	if ht == nil {
		return hasTransportRecoveryWarning(e.lb.State(), nil)
	}
	return hasTransportRecoveryWarning(e.lb.State(), ht.CurrentState())
}

func (e *wasmEngine) refreshNetwork(reason string, forceReset bool) (string, error) {
	e.waitStarted()
	e.refreshMu.Lock()
	defer e.refreshMu.Unlock()

	if e.stopCtx.Err() != nil {
		raw, _ := json.Marshal(wasmRefreshResult{})
		return string(raw), nil
	}

	prefs := e.lb.Prefs()
	wantRunning := prefs.Valid() && prefs.WantRunning()
	ctrlURL := ""
	if prefs.Valid() {
		ctrlURL = normalizeControlURL(prefs.ControlURL())
	}

	changed := false
	hasIP := true
	if reason == "offline" {
		hasIP = false
	} else if e.udpListener != nil {
		changed, hasIP = e.udpListener.refreshLocalInterfaces(e.stopCtx, ctrlURL)
	}

	if e.stopCtx.Err() != nil {
		raw, _ := json.Marshal(wasmRefreshResult{})
		return string(raw), nil
	}

	if e.netMon != nil && (changed || forceReset || reason == "online" || reason == "offline") {
		e.netMon.InjectEvent()
	}

	if hasIP && reason != "offline" && e.magicSock != nil {
		// Ensure magicsock doesn't stay stuck with networkUp=false behind netmon.debounce()'s
		// 1000ms sleep after a brief offline->online Wi-Fi transition.
		e.magicSock.SetNetworkUp(true)
	}

	resetRan := false
	curState := e.lb.State()
	canReset := wantRunning && curState != ipn.NeedsLogin && curState != ipn.Stopped && reason != "offline" && hasIP
	cooldownElapsed := time.Since(e.lastResetAt) >= 2500*time.Millisecond
	pollCooldownElapsed := time.Since(e.lastResetAt) >= 15*time.Second
	healthReset := e.needsTransportRecovery() &&
		(((reason == "settle" || reason == "visible") && cooldownElapsed) || (reason == "poll" && pollCooldownElapsed))
	shouldReset := canReset && (changed || (forceReset && cooldownElapsed) || healthReset)

	if shouldReset {
		log.Printf("[tsproxy-wasm] refreshNetwork(%s): resetting UDP, DERP, and control connections (ipChanged=%v, force=%v)", reason, changed, forceReset)
		e.lastResetAt = time.Now()
		e.notifyMu.Lock()
		e.reconnectingUntil = time.Now().Add(10 * time.Second)
		e.notifyMu.Unlock()

		if err := e.lb.DebugRebind(); err != nil {
			log.Printf("[tsproxy-wasm] refreshNetwork(%s): DebugRebind error: %v", reason, err)
		}
		if err := e.lb.DebugBreakDERPConns(); err != nil {
			log.Printf("[tsproxy-wasm] refreshNetwork(%s): DebugBreakDERPConns error: %v", reason, err)
		}
		if err := e.lb.Start(ipn.Options{}); err != nil {
			log.Printf("[tsproxy-wasm] refreshNetwork(%s): Start restart error: %v", reason, err)
		}
		if e.magicSock != nil {
			e.magicSock.ReSTUN(reason)
		}
		e.triggerStatusPush()
		resetRan = true
	} else if reason != "poll" && reason != "offline" && e.magicSock != nil && hasIP {
		e.magicSock.ReSTUN(reason)
	}

	raw, err := json.Marshal(wasmRefreshResult{
		Changed:  changed,
		HasIP:    hasIP,
		ResetRan: resetRan,
		Healthy:  !e.needsTransportRecovery(),
	})
	return string(raw), err
}

func (e *wasmEngine) pingPeer(peerID string) (string, error) {
	st := e.lb.Status()
	if st == nil {
		return "", errors.New("backend status unavailable")
	}

	var (
		targetIP  netip.Addr
		peerRelay string
	)
	for _, p := range st.Peer {
		if p != nil && string(p.ID) == peerID && len(p.TailscaleIPs) > 0 {
			targetIP = p.TailscaleIPs[0]
			peerRelay = p.Relay
			break
		}
	}
	if !targetIP.IsValid() {
		return "", fmt.Errorf("peer %s not found or has no Tailscale IP", peerID)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	// Use Disco ping when Direct Sockets UDP is enabled so path discovery upgrades to direct UDP;
	// fall back to TSMP ping in DERP-only mode where magicsock disables Disco pings.
	pingType := tailcfg.PingTSMP
	if e.udpListener != nil {
		pingType = tailcfg.PingDisco
	}
	res, err := e.lb.Ping(ctx, targetIP, pingType, 0)
	if err != nil {
		raw, _ := json.Marshal(wasmPingResponse{
			PeerID: peerID,
			Error:  err.Error(),
		})
		return string(raw), nil
	}
	if res.Err != "" {
		raw, _ := json.Marshal(wasmPingResponse{
			PeerID: peerID,
			Error:  res.Err,
		})
		return string(raw), nil
	}

	via := "tsmp"
	switch {
	case res.Endpoint != "":
		via = "direct (" + res.Endpoint + ")"
	case res.PeerRelay != "":
		via = "relay (" + res.PeerRelay + ")"
	case res.DERPRegionCode != "":
		via = "derp-" + res.DERPRegionCode
	case peerRelay != "":
		via = "derp-" + peerRelay
	}

	raw, err := json.Marshal(wasmPingResponse{
		PeerID:    peerID,
		LatencyMs: int(math.Round(res.LatencySeconds * 1000)),
		Via:       via,
	})
	return string(raw), err
}
