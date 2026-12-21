//go:build js && wasm

package main

import (
	"cmp"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall/js"
	"time"

	"tailscale.com/control/controlclient"
	"tailscale.com/health"
	"tailscale.com/hostinfo"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnauth"
	"tailscale.com/ipn/ipnlocal"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/netmon"
	"tailscale.com/net/netns"
	"tailscale.com/net/tsdial"
	"tailscale.com/tailcfg"
	"tailscale.com/tailcfg/nodecap"
	"tailscale.com/tsconst"
	"tailscale.com/tsd"
	"tailscale.com/types/logid"
	"tailscale.com/types/nettype"
	"tailscale.com/version"
	"tailscale.com/wgengine"
	"tailscale.com/wgengine/netstack"
)

// AppVersion is stamped at build time via -ldflags "-X main.AppVersion=...".
var AppVersion = "0.0.0-dev"

const maxReadChunkSize = 64 * 1024

var bufPool = sync.Pool{
	New: func() any {
		b := make([]byte, maxReadChunkSize)
		return &b
	},
}

func main() {
	js.Global().Set("__tsproxyCreateEngine", js.FuncOf(func(this js.Value, args []js.Value) any {
		if len(args) != 1 {
			return makePromise(func() (any, error) {
				return nil, errors.New("Usage: __tsproxyCreateEngine(config)")
			})
		}
		cfg := args[0]
		return makePromise(func() (any, error) {
			return createWasmEngine(cfg)
		})
	}))
	js.Global().Set("__tsproxyWasmReady", js.ValueOf(true))
	if cb := js.Global().Get("__tsproxyOnWasmLoaded"); cb.Type() == js.TypeFunction {
		cb.Invoke()
	}
	select {}
}

type jsStateStore struct {
	jsStorage js.Value
}

func (s *jsStateStore) ReadState(id ipn.StateKey) ([]byte, error) {
	v := s.jsStorage.Call("getState", string(id))
	if v.Type() != js.TypeString || v.String() == "" {
		return nil, ipn.ErrStateNotExist
	}
	return hex.DecodeString(v.String())
}

func (s *jsStateStore) WriteState(id ipn.StateKey, bs []byte) error {
	s.jsStorage.Call("setState", string(id), hex.EncodeToString(bs))
	return nil
}

func getOrCreatePrivateLogID(store ipn.StateStore) (logid.PrivateID, error) {
	const key = "tsproxy-log-id"
	if bs, err := store.ReadState(key); err == nil && len(bs) == 32 {
		var id logid.PrivateID
		copy(id[:], bs)
		return id, nil
	}
	id, err := logid.NewPrivateID()
	if err != nil {
		return logid.PrivateID{}, err
	}
	_ = store.WriteState(key, id[:])
	return id, nil
}

func makePromise(f func() (any, error)) js.Value {
	handler := js.FuncOf(func(this js.Value, args []js.Value) any {
		resolve := args[0]
		reject := args[1]
		go func() {
			res, err := f()
			if err != nil {
				reject.Invoke(err.Error())
				return
			}
			if res == nil {
				resolve.Invoke(js.Null())
				return
			}
			resolve.Invoke(res)
		}()
		return nil
	})
	defer handler.Release() // Promise executor runs synchronously before New() returns.
	return js.Global().Get("Promise").New(handler)
}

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

type wasmExitNodeRef struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

type wasmSnapshot struct {
	BackendState     string           `json:"backendState"`
	ControlURL       string           `json:"controlUrl"`
	TailscaleVersion string           `json:"tailscaleVersion,omitempty"`
	TailnetName      string           `json:"tailnetName,omitempty"`
	MagicDNSSuffix  string           `json:"magicDnsSuffix"`
	SearchDomains   []string         `json:"searchDomains"`
	SplitDNSDomains []string         `json:"splitDnsDomains,omitempty"`
	DerpHosts       []string         `json:"derpHosts"`
	SelfNode        *wasmPeerInfo    `json:"selfNode"`
	Peers           []wasmPeerInfo   `json:"peers"`
	AcceptedSubnets []string         `json:"acceptedSubnets"`
	ActiveExitNode  *wasmExitNodeRef `json:"activeExitNode"`
	BrowseToURL     *string          `json:"browseToUrl"`
	HealthWarnings  []string         `json:"healthWarnings,omitempty"`
	ErrorMessage    *string          `json:"errorMessage"`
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

type wasmEngine struct {
	lb          *ipnlocal.LocalBackend
	dialer      *tsdial.Dialer
	netMon      *netmon.Monitor
	udpListener *jsPacketListener
	magicSock   interface{ ReSTUN(why string) }
	callbacks   js.Value

	refreshMu   sync.Mutex
	lastResetAt time.Time

	notifyMu          sync.Mutex
	lastBrowseToURL   string
	lastNotifyErr     string
	needsAuthNote     bool
	reconnectingUntil time.Time

	statusTrigger chan struct{}
	stopCh        chan struct{}
	stopOnce      sync.Once

	connMu     sync.Mutex
	closed     bool
	nextConnID uint64
	conns      map[uint64]net.Conn
	jsFuncs    []js.Func
}

func createWasmEngine(jsCfg js.Value) (map[string]any, error) {
	netns.SetEnabled(false)

	jsStorage := jsCfg.Get("stateStorage")
	if jsStorage.IsUndefined() || jsStorage.IsNull() {
		return nil, errors.New("missing stateStorage in config")
	}
	store := &jsStateStore{jsStorage: jsStorage}

	jsCallbacks := jsCfg.Get("callbacks")
	if jsCallbacks.IsUndefined() || jsCallbacks.IsNull() {
		return nil, errors.New("missing callbacks in config")
	}

	var initPrefs wasmPrefsInput
	if jsPrefs := jsCfg.Get("prefsJson"); jsPrefs.Type() == js.TypeString && jsPrefs.String() != "" {
		if err := json.Unmarshal([]byte(jsPrefs.String()), &initPrefs); err != nil {
			return nil, fmt.Errorf("parse initial prefsJson: %w", err)
		}
	}
	if strings.TrimSpace(initPrefs.Hostname) == "" {
		initPrefs.Hostname = "chromeos-iwa"
	}

	logf := func(format string, args ...any) {
		log.Printf("[tsproxy-wasm] "+format, args...)
	}

	privLogID, err := getOrCreatePrivateLogID(store)
	if err != nil {
		return nil, fmt.Errorf("create private log ID: %w", err)
	}
	pubLogID := privLogID.Public()

	sys := tsd.NewSystem()
	sys.Set(store)

	dialer := &tsdial.Dialer{Logf: logf}
	dialer.SetBus(sys.Bus.Get())

	var (
		udpListener *jsPacketListener
		packetLn    nettype.PacketListener
	)
	if jsUdp := jsCfg.Get("udpBridge"); jsUdp.Type() == js.TypeObject && !jsUdp.IsNull() {
		udpListener = newJSPacketListener(jsUdp)
		udpListener.registerInterfaces()
		_, _ = udpListener.refreshLocalInterfaces(initPrefs.ControlURL)
		packetLn = udpListener
		logf("Direct Sockets UDPSocket bridge enabled")
	} else {
		netmon.RegisterInterfaceGetter(nil)
		logf("Direct Sockets UDPSocket bridge disabled (DERP-only mode)")
	}

	eng, err := wgengine.NewUserspaceEngine(logf, wgengine.Config{
		Dialer:         dialer,
		SetSubsystem:   sys.Set,
		ControlKnobs:   sys.ControlKnobs(),
		HealthTracker:  sys.HealthTracker.Get(),
		ExtraRootCAs:   sys.ExtraRootCAs,
		Metrics:        sys.UserMetricsRegistry(),
		EventBus:       sys.Bus.Get(),
		PacketListener: packetLn,
	})
	if err != nil {
		return nil, fmt.Errorf("wgengine.NewUserspaceEngine: %w", err)
	}
	sys.Set(eng)

	ns, err := netstack.Create(
		logf,
		sys.Tun.Get(),
		eng,
		sys.MagicSock.Get(),
		dialer,
		sys.DNSManager.Get(),
		sys.ProxyMapper(),
	)
	if err != nil {
		return nil, fmt.Errorf("netstack.Create: %w", err)
	}
	ns.SetMetricsRegistry(sys.UserMetricsRegistry())
	sys.Set(ns)
	ns.ProcessLocalIPs = true
	ns.ProcessSubnets = true

	dialer.UseNetstackForIP = func(ip netip.Addr) bool {
		u := ip.Unmap()
		return !u.IsLoopback() && !u.IsUnspecified()
	}
	dialer.NetstackDialTCP = func(ctx context.Context, dst netip.AddrPort) (net.Conn, error) {
		c, err := ns.DialContextTCP(ctx, dst)
		if err != nil {
			return nil, err
		}
		return c, nil
	}
	dialer.NetstackDialUDP = func(ctx context.Context, dst netip.AddrPort) (net.Conn, error) {
		c, err := ns.DialContextUDP(ctx, dst)
		if err != nil {
			return nil, err
		}
		return c, nil
	}

	sys.NetstackRouter.Set(true)
	sys.Tun.Get().Start()

	hostinfo.SetApp("tsproxy")
	lb, err := ipnlocal.NewLocalBackend(logf, pubLogID, sys, controlclient.LoginDefault)
	if err != nil {
		return nil, fmt.Errorf("ipnlocal.NewLocalBackend: %w", err)
	}
	if err := ns.Start(lb); err != nil {
		return nil, fmt.Errorf("netstack.Start: %w", err)
	}
	dialer.SetUserDialResolver(newUserDialResolver(lb, sys, ns))

	var nm *netmon.Monitor
	if m, ok := sys.NetMon.GetOK(); ok {
		nm = m
	}
	engine := &wasmEngine{
		lb:            lb,
		dialer:        dialer,
		netMon:        nm,
		udpListener:   udpListener,
		magicSock:     sys.MagicSock.Get(),
		callbacks:     jsCallbacks,
		statusTrigger: make(chan struct{}, 1),
		stopCh:        make(chan struct{}),
		conns:         make(map[uint64]net.Conn),
	}

	lb.SetNotifyCallback(func(n ipn.Notify) {
		defer func() {
			if r := recover(); r != nil {
				if fn := jsCallbacks.Get("onPanic"); fn.Type() == js.TypeFunction {
					fn.Invoke(fmt.Sprint(r))
				}
			}
		}()

		engine.notifyMu.Lock()
		if n.BrowseToURL != nil {
			engine.lastBrowseToURL = *n.BrowseToURL
		}
		if n.ErrMessage != nil {
			engine.lastNotifyErr = *n.ErrMessage
		}
		if n.State != nil {
			if *n.State == ipn.Running {
				engine.lastBrowseToURL = ""
				engine.lastNotifyErr = ""
				engine.needsAuthNote = false
				engine.reconnectingUntil = time.Time{}
			} else if *n.State == ipn.NeedsMachineAuth {
				engine.needsAuthNote = true
			} else {
				engine.needsAuthNote = false
			}
		}
		engine.notifyMu.Unlock()

		engine.triggerStatusPush()
	})

	go engine.statusLoop()

	startPrefs := toIpnPrefs(initPrefs)
	go func() {
		if err := lb.Start(ipn.Options{UpdatePrefs: startPrefs}); err != nil {
			engine.notifyMu.Lock()
			engine.lastNotifyErr = fmt.Sprintf("Backend start failed: %v", err)
			engine.notifyMu.Unlock()
			engine.triggerStatusPush()
		}
	}()

	methods := map[string]js.Func{
		"up": js.FuncOf(func(this js.Value, args []js.Value) any {
			return makePromise(func() (any, error) {
				_, err := engine.lb.EditPrefs(&ipn.MaskedPrefs{
					Prefs:          ipn.Prefs{WantRunning: true},
					WantRunningSet: true,
				})
				if err == nil {
					engine.triggerStatusPush()
				}
				return nil, err
			})
		}),
		"down": js.FuncOf(func(this js.Value, args []js.Value) any {
			return makePromise(func() (any, error) {
				_, err := engine.lb.EditPrefs(&ipn.MaskedPrefs{
					Prefs:          ipn.Prefs{WantRunning: false},
					WantRunningSet: true,
				})
				if err == nil {
					engine.triggerStatusPush()
				}
				return nil, err
			})
		}),
		"login": js.FuncOf(func(this js.Value, args []js.Value) any {
			authKey := ""
			if len(args) > 0 && args[0].Type() == js.TypeString {
				authKey = strings.TrimSpace(args[0].String())
			}
			return makePromise(func() (any, error) {
				if authKey != "" {
					prefs := engine.lb.Prefs().AsStruct()
					prefs.WantRunning = true
					prefs.LoggedOut = false
					engine.notifyMu.Lock()
					engine.lastBrowseToURL = ""
					engine.lastNotifyErr = ""
					engine.notifyMu.Unlock()
					if err := engine.lb.Start(ipn.Options{
						UpdatePrefs: prefs,
						AuthKey:     authKey,
					}); err != nil {
						return nil, err
					}
					if err := engine.lb.StartLoginInteractive(context.Background()); err != nil {
						return nil, err
					}
					engine.triggerStatusPush()
					return nil, nil
				}
				if err := engine.lb.StartLoginInteractive(context.Background()); err != nil {
					return nil, err
				}
				engine.triggerStatusPush()
				return nil, nil
			})
		}),
		"logout": js.FuncOf(func(this js.Value, args []js.Value) any {
			return makePromise(func() (any, error) {
				savedPrefs := engine.lb.Prefs().AsStruct()
				ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
				defer cancel()
				engine.lb.Logout(ctx, ipnauth.Self)

				postLogoutPrefs := ipn.NewPrefs()
				postLogoutPrefs.ControlURL = normalizeControlURL(savedPrefs.ControlURL)
				postLogoutPrefs.Hostname = savedPrefs.Hostname
				postLogoutPrefs.RouteAll = savedPrefs.RouteAll
				postLogoutPrefs.CorpDNS = savedPrefs.CorpDNS
				postLogoutPrefs.ExitNodeAllowLANAccess = savedPrefs.ExitNodeAllowLANAccess
				postLogoutPrefs.WantRunning = false
				postLogoutPrefs.LoggedOut = true
				if err := engine.lb.Start(ipn.Options{UpdatePrefs: postLogoutPrefs}); err != nil {
					return nil, err
				}

				engine.notifyMu.Lock()
				engine.lastBrowseToURL = ""
				engine.lastNotifyErr = ""
				engine.notifyMu.Unlock()
				engine.triggerStatusPush()
				return nil, nil
			})
		}),
		"setPrefs": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) != 1 || args[0].Type() != js.TypeString {
				return makePromise(func() (any, error) {
					return nil, errors.New("setPrefs requires JSON string")
				})
			}
			rawJson := args[0].String()
			return makePromise(func() (any, error) {
				var req wasmPrefsInput
				if err := json.Unmarshal([]byte(rawJson), &req); err != nil {
					return nil, fmt.Errorf("invalid prefs JSON: %w", err)
				}
				err := engine.applyPrefs(req)
				if err == nil {
					engine.triggerStatusPush()
				}
				return nil, err
			})
		}),
		"refreshNetwork": js.FuncOf(func(this js.Value, args []js.Value) any {
			reason := "online"
			if len(args) >= 1 && args[0].Type() == js.TypeString && strings.TrimSpace(args[0].String()) != "" {
				reason = strings.TrimSpace(args[0].String())
			}
			forceReset := true
			if len(args) >= 2 && args[1].Type() == js.TypeBoolean {
				forceReset = args[1].Bool()
			}
			return makePromise(func() (any, error) {
				return engine.refreshNetwork(reason, forceReset)
			})
		}),
		"ping": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) != 1 || args[0].Type() != js.TypeString {
				return makePromise(func() (any, error) {
					return nil, errors.New("ping requires peerId string")
				})
			}
			peerID := args[0].String()
			return makePromise(func() (any, error) {
				return engine.pingPeer(peerID)
			})
		}),
		"dial": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) != 2 {
				return makePromise(func() (any, error) {
					return nil, errors.New("dial requires (host, port)")
				})
			}
			host := args[0].String()
			port := args[1].Int()
			return makePromise(func() (any, error) {
				id, err := engine.dial(host, port)
				if err != nil {
					return nil, err
				}
				return float64(id), nil
			})
		}),
		"connRead": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) < 1 {
				return makePromise(func() (any, error) {
					return nil, errors.New("connRead requires (connId, maxBytes)")
				})
			}
			connID := uint64(args[0].Float())
			maxBytes := 32768
			if len(args) >= 2 && args[1].Type() == js.TypeNumber {
				maxBytes = args[1].Int()
			}
			return makePromise(func() (any, error) {
				return engine.connRead(connID, maxBytes)
			})
		}),
		"connWrite": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) != 2 {
				return makePromise(func() (any, error) {
					return nil, errors.New("connWrite requires (connId, uint8Array)")
				})
			}
			connID := uint64(args[0].Float())
			arr := args[1]
			return makePromise(func() (any, error) {
				return engine.connWrite(connID, arr)
			})
		}),
		"connCloseWrite": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) == 1 {
				engine.connCloseWrite(uint64(args[0].Float()))
			}
			return nil
		}),
		"connClose": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) == 1 {
				engine.connClose(uint64(args[0].Float()))
			}
			return nil
		}),
		"shutdown": js.FuncOf(func(this js.Value, args []js.Value) any {
			return makePromise(func() (any, error) {
				engine.shutdown()
				return nil, nil
			})
		}),
	}

	out := make(map[string]any, len(methods))
	funcs := make([]js.Func, 0, len(methods))
	for name, fn := range methods {
		out[name] = fn
		funcs = append(funcs, fn)
	}
	engine.connMu.Lock()
	engine.jsFuncs = funcs
	engine.connMu.Unlock()

	return out, nil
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

func normalizeControlURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.EqualFold(strings.TrimRight(trimmed, "/"), ipn.DefaultControlURL) {
		return ipn.DefaultControlURL
	}
	return trimmed
}

func (e *wasmEngine) applyPrefs(in wasmPrefsInput) error {
	nextControl := normalizeControlURL(in.ControlURL)
	curPrefs := e.lb.Prefs()
	curControl := normalizeControlURL(curPrefs.ControlURL())

	var exitID tailcfg.StableNodeID
	if in.ExitNodeID != nil {
		exitID = tailcfg.StableNodeID(strings.TrimSpace(*in.ExitNodeID))
	}
	hostname := strings.TrimSpace(in.Hostname)
	if hostname == "" {
		hostname = curPrefs.Hostname()
	}

	if nextControl != curControl {
		nextPrefs := curPrefs.AsStruct()
		nextPrefs.ControlURL = nextControl
		nextPrefs.Hostname = hostname
		nextPrefs.ExitNodeID = exitID
		nextPrefs.ExitNodeAllowLANAccess = in.AllowLan
		nextPrefs.CorpDNS = in.AcceptDns
		nextPrefs.RouteAll = in.AcceptRoutes
		if err := e.lb.Start(ipn.Options{UpdatePrefs: nextPrefs}); err != nil {
			return err
		}
		go func() { _, _ = e.refreshNetwork("control-url-change", false) }()
		return nil
	}

	_, err := e.lb.EditPrefs(&ipn.MaskedPrefs{
		Prefs: ipn.Prefs{
			Hostname:               hostname,
			ExitNodeID:             exitID,
			ExitNodeAllowLANAccess: in.AllowLan,
			CorpDNS:                in.AcceptDns,
			RouteAll:               in.AcceptRoutes,
		},
		HostnameSet:               true,
		ExitNodeIDSet:             true,
		ExitNodeAllowLANAccessSet: true,
		CorpDNSSet:                true,
		RouteAllSet:               true,
	})
	return err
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
	if st != nil && st.Self != nil {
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
		MagicDNSSuffix:  magicSuffix,
		SearchDomains:   searchDomains,
		SplitDNSDomains: splitDnsDomains,
		DerpHosts:       derpHosts,
		SelfNode:        selfNode,
		Peers:           peers,
		AcceptedSubnets: acceptedSubnets,
		ActiveExitNode:  activeExit,
		BrowseToURL:     browsePtr,
		HealthWarnings:  healthWarnings,
		ErrorMessage:    errPtr,
	}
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

func (e *wasmEngine) needsTransportRecovery() bool {
	if e.lb.State() != ipn.Running {
		return true
	}
	ht := e.lb.HealthTracker()
	if ht == nil {
		return false
	}
	hs := ht.CurrentState()
	if hs == nil {
		return false
	}
	for _, code := range []health.WarnableCode{
		tsconst.HealthWarnableNotInMapPoll,
		tsconst.HealthWarnableNoDERPConnection,
		tsconst.HealthWarnableDERPTimedOut,
		tsconst.HealthWarnableMapResponseTimeout,
		tsconst.HealthWarnableNetworkStatus,
	} {
		if _, ok := hs.Warnings[code]; ok {
			return true
		}
	}
	return false
}

func (e *wasmEngine) refreshNetwork(reason string, forceReset bool) (string, error) {
	e.refreshMu.Lock()
	defer e.refreshMu.Unlock()

	select {
	case <-e.stopCh:
		raw, _ := json.Marshal(wasmRefreshResult{})
		return string(raw), nil
	default:
	}

	prefs := e.lb.Prefs()
	wantRunning := prefs.Valid() && prefs.WantRunning()
	ctrlURL := ""
	if prefs.Valid() {
		ctrlURL = normalizeControlURL(prefs.ControlURL())
	}

	changed := false
	hasIP := true
	if e.udpListener != nil {
		changed, hasIP = e.udpListener.refreshLocalInterfaces(ctrlURL)
	} else if reason == "offline" {
		hasIP = false
	}

	if e.netMon != nil && (changed || forceReset || reason == "online" || reason == "offline") {
		e.netMon.InjectEvent()
	}

	resetRan := false
	curState := e.lb.State()
	canReset := wantRunning && curState != ipn.NeedsLogin && curState != ipn.Stopped && reason != "offline" && hasIP
	cooldownElapsed := time.Since(e.lastResetAt) >= 2500*time.Millisecond
	shouldReset := canReset && (changed || (forceReset && cooldownElapsed) || (reason == "settle" && e.needsTransportRecovery() && cooldownElapsed))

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

func (e *wasmEngine) dial(host string, port int) (uint64, error) {
	if port <= 0 || port > 65535 {
		return 0, fmt.Errorf("invalid port %d", port)
	}

	cleanHost := strings.TrimRight(strings.TrimSpace(host), ".")
	cleanHost = strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(cleanHost, "["), "]"))
	cleanHost = strings.TrimRight(cleanHost, ".")
	if cleanHost == "" {
		return 0, errors.New("not allowed: empty host")
	}
	lowerHost := strings.ToLower(cleanHost)
	if lowerHost == "localhost" || strings.HasSuffix(lowerHost, ".localhost") {
		return 0, errors.New("not allowed: loopback target blocked")
	}
	addrHost := cleanHost
	if idx := strings.IndexByte(addrHost, '%'); idx >= 0 {
		addrHost = addrHost[:idx]
	}
	if ip, err := netip.ParseAddr(addrHost); err == nil {
		u := ip.Unmap()
		if u.IsLoopback() || u.IsUnspecified() {
			return 0, errors.New("not allowed: loopback or unspecified IP target blocked")
		}
	}

	if st := e.lb.State(); st != ipn.Running {
		return 0, fmt.Errorf("not allowed: Tailscale backend is %s", st)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	addr := net.JoinHostPort(cleanHost, strconv.Itoa(port))
	conn, err := e.dialer.UserDial(ctx, "tcp", addr)
	if err != nil {
		return 0, err
	}

	e.connMu.Lock()
	if e.closed {
		e.connMu.Unlock()
		_ = conn.Close()
		return 0, net.ErrClosed
	}
	e.nextConnID++
	id := e.nextConnID
	e.conns[id] = conn
	e.connMu.Unlock()

	return id, nil
}

func (e *wasmEngine) getConn(id uint64) (net.Conn, bool) {
	e.connMu.Lock()
	defer e.connMu.Unlock()
	c, ok := e.conns[id]
	return c, ok
}

func (e *wasmEngine) connRead(id uint64, maxBytes int) (any, error) {
	c, ok := e.getConn(id)
	if !ok {
		return nil, nil
	}

	if maxBytes <= 0 || maxBytes > maxReadChunkSize {
		maxBytes = 32768
	}

	bufPtr := bufPool.Get().(*[]byte)
	defer bufPool.Put(bufPtr)
	buf := (*bufPtr)[:maxBytes]

	n, err := c.Read(buf)
	if n > 0 {
		out := js.Global().Get("Uint8Array").New(n)
		js.CopyBytesToJS(out, buf[:n])
		return out, nil
	}
	if err != nil {
		if errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
			return nil, nil
		}
		return nil, err
	}
	return nil, nil
}

func (e *wasmEngine) connWrite(id uint64, uint8Arr js.Value) (any, error) {
	c, ok := e.getConn(id)
	if !ok {
		return 0, net.ErrClosed
	}

	length := uint8Arr.Get("byteLength").Int()
	if length == 0 {
		return 0, nil
	}

	var buf []byte
	var bufPtr *[]byte
	if length <= maxReadChunkSize {
		bufPtr = bufPool.Get().(*[]byte)
		defer bufPool.Put(bufPtr)
		buf = (*bufPtr)[:length]
	} else {
		buf = make([]byte, length)
	}

	js.CopyBytesToGo(buf, uint8Arr)

	written := 0
	for written < length {
		n, err := c.Write(buf[written:])
		written += n
		if err != nil {
			return written, err
		}
		if n == 0 {
			return written, io.ErrShortWrite
		}
	}
	return written, nil
}

func (e *wasmEngine) connCloseWrite(id uint64) {
	c, ok := e.getConn(id)
	if !ok {
		return
	}
	if cw, ok := c.(interface{ CloseWrite() error }); ok {
		_ = cw.CloseWrite()
	}
}

func (e *wasmEngine) connClose(id uint64) {
	e.connMu.Lock()
	c, ok := e.conns[id]
	if ok {
		delete(e.conns, id)
	}
	e.connMu.Unlock()
	if ok && c != nil {
		_ = c.Close()
	}
}

func (e *wasmEngine) shutdown() {
	e.stopOnce.Do(func() {
		close(e.stopCh)

		e.connMu.Lock()
		e.closed = true
		conns := make([]net.Conn, 0, len(e.conns))
		for id, c := range e.conns {
			conns = append(conns, c)
			delete(e.conns, id)
		}
		fns := e.jsFuncs
		e.jsFuncs = nil
		e.connMu.Unlock()

		for _, c := range conns {
			_ = c.Close()
		}
		e.lb.Shutdown()
		if len(fns) > 0 {
			// Release asynchronously after the current shutdown promise handler returns.
			go func() {
				for _, fn := range fns {
					fn.Release()
				}
			}()
		}
	})
}
