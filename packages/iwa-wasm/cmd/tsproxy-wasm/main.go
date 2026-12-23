//go:build js && wasm

package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"syscall/js"
	"time"

	"tailscale.com/control/controlclient"
	"tailscale.com/hostinfo"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnauth"
	"tailscale.com/ipn/ipnlocal"
	"tailscale.com/net/netmon"
	"tailscale.com/net/netns"
	"tailscale.com/net/tsdial"
	"tailscale.com/tailcfg"
	"tailscale.com/tsd"
	"tailscale.com/types/logid"
	"tailscale.com/types/nettype"
	"tailscale.com/wgengine"
	"tailscale.com/wgengine/netstack"
)

// AppVersion is stamped at build time via -ldflags "-X main.AppVersion=...".
var AppVersion = "0.0.0-dev"

var configuredHostname atomic.Pointer[string]

func setConfiguredHostname(name string) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		trimmed = "chromeos-iwa"
	}
	configuredHostname.Store(&trimmed)
}

func getConfiguredHostname() (string, error) {
	if p := configuredHostname.Load(); p != nil && *p != "" {
		return *p, nil
	}
	return "chromeos-iwa", nil
}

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
	return makePromiseWithPanic(nil, f)
}

func makePromiseWithPanic(onPanic func(string), f func() (any, error)) js.Value {
	handler := js.FuncOf(func(this js.Value, args []js.Value) any {
		resolve := args[0]
		reject := args[1]
		go func() {
			defer func() {
				if r := recover(); r != nil {
					msg := fmt.Sprint(r)
					if onPanic != nil {
						onPanic(msg)
					}
					reject.Invoke("panic: " + msg)
				}
			}()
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

func (e *wasmEngine) makePromise(f func() (any, error)) js.Value {
	return makePromiseWithPanic(func(msg string) {
		if fn := e.callbacks.Get("onPanic"); fn.Type() == js.TypeFunction {
			fn.Invoke(msg)
		}
	}, f)
}

func (e *wasmEngine) waitStarted() {
	select {
	case <-e.startDone:
	case <-e.stopCh:
	}
}

type wasmEngine struct {
	lb          *ipnlocal.LocalBackend
	dialer      *tsdial.Dialer
	netMon      *netmon.Monitor
	udpListener *jsPacketListener
	magicSock   interface {
		ReSTUN(why string)
		SetNetworkUp(up bool)
	}
	callbacks   js.Value

	refreshMu   sync.Mutex
	lastResetAt time.Time

	notifyMu          sync.Mutex
	lastBrowseToURL   string
	lastNotifyErr     string
	needsAuthNote     bool
	reconnectingUntil time.Time

	statusTrigger chan struct{}
	startDone     chan struct{}
	stopCtx       context.Context
	stopCancel    context.CancelFunc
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
	setConfiguredHostname(initPrefs.Hostname)
	hostinfo.SetHostnameFn(getConfiguredHostname)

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
		_, _ = udpListener.refreshLocalInterfaces(context.Background(), initPrefs.ControlURL)
		packetLn = udpListener
		logf("Direct Sockets UDPSocket bridge enabled")
	} else {
		netmon.RegisterInterfaceGetter(nil)
		logf("Direct Sockets UDPSocket bridge disabled (DERP-only mode)")
	}

	initOK := false
	var (
		eng wgengine.Engine
		ns  *netstack.Impl
		lb  *ipnlocal.LocalBackend
	)
	defer func() {
		if initOK {
			return
		}
		if lb != nil {
			lb.Shutdown()
		} else {
			if ns != nil {
				_ = ns.Close()
			}
			if eng != nil {
				eng.Close()
			}
		}
	}()

	eng, err = wgengine.NewUserspaceEngine(logf, wgengine.Config{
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

	ns, err = netstack.Create(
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
		return !isBlockedDialIP(ip)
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
	lb, err = ipnlocal.NewLocalBackend(logf, pubLogID, sys, controlclient.LoginDefault)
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
	stopCtx, stopCancel := context.WithCancel(context.Background())
	engine := &wasmEngine{
		lb:            lb,
		dialer:        dialer,
		netMon:        nm,
		udpListener:   udpListener,
		magicSock:     sys.MagicSock.Get(),
		callbacks:     jsCallbacks,
		statusTrigger: make(chan struct{}, 1),
		startDone:     make(chan struct{}),
		stopCtx:       stopCtx,
		stopCancel:    stopCancel,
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
		defer close(engine.startDone)
		select {
		case <-engine.stopCh:
			return
		default:
		}
		if err := lb.Start(ipn.Options{UpdatePrefs: startPrefs}); err != nil {
			engine.notifyMu.Lock()
			engine.lastNotifyErr = fmt.Sprintf("Backend start failed: %v", err)
			engine.notifyMu.Unlock()
			engine.triggerStatusPush()
		}
	}()

	methods := map[string]js.Func{
		"up": js.FuncOf(func(this js.Value, args []js.Value) any {
			return engine.makePromise(func() (any, error) {
				engine.waitStarted()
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
			return engine.makePromise(func() (any, error) {
				engine.waitStarted()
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
			return engine.makePromise(func() (any, error) {
				engine.waitStarted()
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
			return engine.makePromise(func() (any, error) {
				engine.waitStarted()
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
				return engine.makePromise(func() (any, error) {
					return nil, errors.New("setPrefs requires JSON string")
				})
			}
			rawJson := args[0].String()
			return engine.makePromise(func() (any, error) {
				engine.waitStarted()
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
			return engine.makePromise(func() (any, error) {
				return engine.refreshNetwork(reason, forceReset)
			})
		}),
		"ping": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) != 1 || args[0].Type() != js.TypeString {
				return engine.makePromise(func() (any, error) {
					return nil, errors.New("ping requires peerId string")
				})
			}
			peerID := args[0].String()
			return engine.makePromise(func() (any, error) {
				return engine.pingPeer(peerID)
			})
		}),
		"dial": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) != 2 || args[0].Type() != js.TypeString || args[1].Type() != js.TypeNumber {
				return engine.makePromise(func() (any, error) {
					return nil, errors.New("dial requires (host: string, port: number)")
				})
			}
			host := args[0].String()
			portFloat := args[1].Float()
			if math.IsNaN(portFloat) || math.IsInf(portFloat, 0) || math.Trunc(portFloat) != portFloat || portFloat < 1 || portFloat > 65535 {
				return engine.makePromise(func() (any, error) {
					return nil, errors.New("dial port must be an integer between 1 and 65535")
				})
			}
			port := int(portFloat)
			return engine.makePromise(func() (any, error) {
				id, err := engine.dial(host, port)
				if err != nil {
					return nil, err
				}
				return float64(id), nil
			})
		}),
		"connRead": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) < 1 {
				return engine.makePromise(func() (any, error) {
					return nil, errors.New("connRead requires (connId, maxBytes)")
				})
			}
			connID, ok := parseConnID(args[0])
			if !ok {
				return engine.makePromise(func() (any, error) {
					return nil, errors.New("invalid connId")
				})
			}
			maxBytes := 32768
			if len(args) >= 2 && args[1].Type() == js.TypeNumber {
				mbFloat := args[1].Float()
				if !math.IsNaN(mbFloat) && !math.IsInf(mbFloat, 0) && mbFloat >= 1 && mbFloat <= maxReadChunkSize && math.Trunc(mbFloat) == mbFloat {
					maxBytes = int(mbFloat)
				}
			}
			return engine.makePromise(func() (any, error) {
				return engine.connRead(connID, maxBytes)
			})
		}),
		"connWrite": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) != 2 {
				return engine.makePromise(func() (any, error) {
					return nil, errors.New("connWrite requires (connId, uint8Array)")
				})
			}
			connID, ok := parseConnID(args[0])
			if !ok {
				return engine.makePromise(func() (any, error) {
					return nil, errors.New("invalid connId")
				})
			}
			arr := args[1]
			if arr.Type() != js.TypeObject || arr.IsNull() || arr.Get("byteLength").Type() != js.TypeNumber {
				return engine.makePromise(func() (any, error) {
					return nil, errors.New("connWrite requires Uint8Array")
				})
			}
			return engine.makePromise(func() (any, error) {
				return engine.connWrite(connID, arr)
			})
		}),
		"connCloseWrite": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) == 1 {
				if connID, ok := parseConnID(args[0]); ok {
					engine.connCloseWrite(connID)
				}
			}
			return nil
		}),
		"connClose": js.FuncOf(func(this js.Value, args []js.Value) any {
			if len(args) == 1 {
				if connID, ok := parseConnID(args[0]); ok {
					engine.connClose(connID)
				}
			}
			return nil
		}),
		"shutdown": js.FuncOf(func(this js.Value, args []js.Value) any {
			return engine.makePromise(func() (any, error) {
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

	initOK = true
	return out, nil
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
	setConfiguredHostname(hostname)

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

func (e *wasmEngine) shutdown() {
	e.stopOnce.Do(func() {
		close(e.stopCh)
		e.stopCancel()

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
		<-e.startDone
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
