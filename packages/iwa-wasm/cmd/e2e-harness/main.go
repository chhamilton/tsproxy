//go:build !js

package main

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	dnsmessage "golang.org/x/net/dns/dnsmessage"
	"tailscale.com/derp/derpserver"
	"tailscale.com/ipn"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/net/stun"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/key"
)

func main() {
	mode := flag.String("mode", "tailnet", "Harness mode: tailnet or echo-http")
	listen := flag.String("listen", ":80", "Listen address for echo-http mode")
	name := flag.String("name", "echo", "Server identity name for echo-http mode")

	tlsCert := flag.String("tls-cert", "/certs/server.crt", "TLS certificate path")
	tlsKey := flag.String("tls-key", "/certs/server.key", "TLS key path")
	controlHost := flag.String("control-host", "control.e2e.test", "Control plane hostname")
	derpHost := flag.String("derp-host", "derp.e2e.test", "DERP hostname")
	derpIP := flag.String("derp-ip", "", "Optional IPv4 address advertised on the DERP/STUN node")
	stunPort := flag.Int("stun-port", -1, "STUN UDP port advertised in DERPMap (-1 disables STUN)")
	stunListen := flag.Bool("stun-listen", true, "Whether to listen and answer STUN requests on --stun-port")
	magicDNS := flag.String("magic-dns", "tail-e2e.ts.net", "MagicDNS suffix")
	publicIP := flag.String("public-ip", "198.51.100.30", "Echo target IP on public net")
	exitPublicIP := flag.String("exit-public-ip", "203.0.113.30", "Simulated remote public IP returned by exit-node DNS for public.e2e.test")
	subnetIP := flag.String("subnet-ip", "10.77.0.10", "Echo target IP on private subnet")
	lanIP := flag.String("lan-ip", "172.30.0.40", "Echo target IP on LAN net")
	subnetCIDR := flag.String("subnet-cidr", "10.77.0.0/24", "Advertised subnet CIDR")
	extraSubnets := flag.String("extra-subnets", "", "Comma-separated extra subnet CIDRs advertised by exit-router")
	peerName := flag.String("peer-name", "peer-alpha", "Hostname of the helper HTTP peer")
	requireAuth := flag.Bool("require-auth", true, "Require interactive browser auth for new nodes after bootstrap")
	authKey := flag.String("auth-key", "tskey-e2e-test", "Pre-auth key used in authkey mode")
	flag.Parse()

	switch *mode {
	case "echo-http":
		runEchoHTTP(*listen, *name)
	case "tailnet":
		runTailnet(tailnetConfig{
			tlsCert:      *tlsCert,
			tlsKey:       *tlsKey,
			controlHost:  *controlHost,
			derpHost:     *derpHost,
			derpIP:       *derpIP,
			stunPort:     *stunPort,
			stunListen:   *stunListen,
			magicDNS:     *magicDNS,
			publicIP:     *publicIP,
			exitPublicIP: *exitPublicIP,
			subnetIP:     *subnetIP,
			lanIP:        *lanIP,
			subnetCIDR:   *subnetCIDR,
			extraSubnets: *extraSubnets,
			peerName:     *peerName,
			requireAuth:  *requireAuth,
			authKey:      *authKey,
		})
	default:
		log.Fatalf("unknown --mode %q", *mode)
	}
}

func runEchoHTTP(listenAddr, name string) {
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		clientIP := r.RemoteAddr
		if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
			clientIP = host
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Connection", "close")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"name":     name,
			"host":     r.Host,
			"path":     r.URL.Path,
			"clientIp": clientIP,
		})
	})
	log.Printf("[echo-http:%s] listening on %s", name, listenAddr)
	log.Fatal(http.ListenAndServe(listenAddr, mux))
}

type tailnetConfig struct {
	tlsCert      string
	tlsKey       string
	controlHost  string
	derpHost     string
	derpIP       string
	stunPort     int
	stunListen   bool
	magicDNS     string
	publicIP     string
	exitPublicIP string
	subnetIP     string
	lanIP        string
	subnetCIDR   string
	extraSubnets string
	peerName     string
	requireAuth  bool
	authKey      string
}

type healthState struct {
	mu           sync.RWMutex
	ready        bool
	peerAlphaIP  string
	exitRouterIP string
}

func runTailnet(cfg tailnetConfig) {
	logf := func(format string, args ...any) {
		log.Printf("[e2e-tailnet] "+format, args...)
	}

	derpSrv := derpserver.New(key.NewNode(), logf)
	derpHandler := derpserver.AddWebSocketSupport(derpSrv, derpserver.Handler(derpSrv))

	if cfg.stunPort > 0 && cfg.stunListen {
		startLocalSTUNServer(cfg.stunPort, logf)
	}

	derpNode := &tailcfg.DERPNode{
		Name:             "1a",
		RegionID:         1,
		HostName:         cfg.derpHost,
		IPv4:             cfg.derpIP,
		DERPPort:         443,
		STUNPort:         cfg.stunPort,
		InsecureForTests: true,
	}

	derpMap := &tailcfg.DERPMap{
		Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
			1: {
				RegionID:   1,
				RegionCode: "e2e",
				RegionName: "E2E Local DERP",
				Nodes:      []*tailcfg.DERPNode{derpNode},
			},
		},
	}

	realPublicAddr := netip.MustParseAddr(cfg.publicIP)
	exitPublicAddr := netip.MustParseAddr(cfg.exitPublicIP)

	dnsRecords := map[string]netip.Addr{
		strings.ToLower(cfg.controlHost) + ".": netip.MustParseAddr("127.0.0.1"),
		strings.ToLower(cfg.derpHost) + ".":    netip.MustParseAddr("127.0.0.1"),
		"public.e2e.test.":                     exitPublicAddr,
		"lan.e2e.test.":                        netip.MustParseAddr(cfg.lanIP),
		"subnet.e2e.test.":                     netip.MustParseAddr(cfg.subnetIP),
	}
	startLocalDNSServer(dnsRecords, logf)

	control := &testcontrol.Server{
		Logf:             logf,
		ExplicitBaseURL:  "https://" + cfg.controlHost,
		DERPMap:          derpMap,
		MagicDNSDomain:   cfg.magicDNS,
		AllOnline:        true,
		AllNodesSameUser: true,
		DNSConfig: &tailcfg.DNSConfig{
			Proxied: true,
			Domains: []string{cfg.magicDNS},
		},
	}

	hs := &healthState{}
	corsWrap := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "*")
			if r.Method == http.MethodOptions {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			next.ServeHTTP(w, r)
		})
	}

	mux := http.NewServeMux()
	mux.Handle("/key", corsWrap(control))
	mux.Handle("/ts2021", control)
	mux.Handle("/machine/", control)
	mux.Handle("/c2n/", control)
	mux.Handle("/derp/probe", corsWrap(http.HandlerFunc(derpserver.ProbeHandler)))
	mux.Handle("/derp/latency-check", corsWrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})))
	mux.Handle("/derp", derpHandler)
	mux.HandleFunc("/auth/", func(w http.ResponseWriter, r *http.Request) {
		ok := control.CompleteAuth(r.URL.Path)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		if ok {
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "<!doctype html><html><body><h1>TsProxy E2E Login Approved</h1></body></html>")
			return
		}
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, "<!doctype html><html><body><h1>Auth Path Not Found</h1></body></html>")
	})
	mux.HandleFunc("/e2e/auth-mode", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "POST required", http.StatusMethodNotAllowed)
			return
		}
		m := r.URL.Query().Get("mode")
		switch m {
		case "interactive":
			control.RequireAuth = true
			control.RequireAuthKey = ""
		case "authkey":
			control.RequireAuth = false
			control.RequireAuthKey = cfg.authKey
		case "open":
			control.RequireAuth = false
			control.RequireAuthKey = ""
		default:
			http.Error(w, "mode must be interactive, authkey, or open", http.StatusBadRequest)
			return
		}
		logf("switched auth mode to %s", m)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"mode": m})
	})
	mux.HandleFunc("/e2e/health", func(w http.ResponseWriter, r *http.Request) {
		hs.mu.RLock()
		ready := hs.ready
		peerIP := hs.peerAlphaIP
		exitIP := hs.exitRouterIP
		hs.mu.RUnlock()
		w.Header().Set("Content-Type", "application/json")
		if !ready {
			w.WriteHeader(http.StatusServiceUnavailable)
			_ = json.NewEncoder(w).Encode(map[string]any{"ready": false})
			return
		}
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ready":          true,
			"peerAlphaIp":    peerIP,
			"exitRouterIp":   exitIP,
			"controlUrl":     "https://" + cfg.controlHost,
			"magicDnsDomain": cfg.magicDNS,
			"authKey":        cfg.authKey,
		})
	})
	mux.HandleFunc("/favicon.ico", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("/", http.NotFound)

	httpSrv := &http.Server{
		Addr:    ":443",
		Handler: mux,
		// Keep HTTP/1.1 cleanly so WebSocket upgrades on /ts2021 and /derp never hit h2 hijack quirks.
		TLSNextProto: make(map[string]func(*http.Server, *tls.Conn, http.Handler)),
	}
	go func() {
		logf("listening on :443 (TLS) for control=%s derp=%s", cfg.controlHost, cfg.derpHost)
		if err := httpSrv.ListenAndServeTLS(cfg.tlsCert, cfg.tlsKey); err != nil && err != http.ErrServerClosed {
			log.Fatalf("ListenAndServeTLS: %v", err)
		}
	}()

	time.Sleep(400 * time.Millisecond)

	peerAlphaDir, err := os.MkdirTemp("", "tsnet-peer-alpha-*")
	if err != nil {
		log.Fatalf("mkdtemp peer-alpha: %v", err)
	}
	defer os.RemoveAll(peerAlphaDir)

	exitRouterDir, err := os.MkdirTemp("", "tsnet-exit-router-*")
	if err != nil {
		log.Fatalf("mkdtemp exit-router: %v", err)
	}
	defer os.RemoveAll(exitRouterDir)

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	controlURL := "https://" + cfg.controlHost

	peerAlpha := &tsnet.Server{
		Dir:        peerAlphaDir,
		ControlURL: controlURL,
		AuthKey:    cfg.authKey,
		Hostname:   cfg.peerName,
		Ephemeral:  true,
		Store:      new(mem.Store),
		Logf:       func(f string, a ...any) { log.Printf("["+cfg.peerName+"] "+f, a...) },
	}
	defer peerAlpha.Close()

	alphaStatus, err := peerAlpha.Up(ctx)
	if err != nil {
		log.Fatalf("%s Up: %v", cfg.peerName, err)
	}
	alphaIP := alphaStatus.TailscaleIPs[0].String()
	alphaLn, err := peerAlpha.Listen("tcp", ":80")
	if err != nil {
		log.Fatalf("%s Listen :80: %v", cfg.peerName, err)
	}
	go func() {
		_ = http.Serve(alphaLn, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Connection", "close")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"peer":     cfg.peerName,
				"magicDns": true,
				"host":     r.Host,
				"path":     r.URL.Path,
			})
		}))
	}()
	logf("%s ready at %s", cfg.peerName, alphaIP)

	exitRouter := &tsnet.Server{
		Dir:        exitRouterDir,
		ControlURL: controlURL,
		AuthKey:    cfg.authKey,
		Hostname:   "exit-router",
		Ephemeral:  true,
		Store:      new(mem.Store),
		Logf:       func(f string, a ...any) { log.Printf("[exit-router] "+f, a...) },
	}
	defer exitRouter.Close()

	exitRouter.RegisterFallbackTCPHandler(func(src, dst netip.AddrPort) (func(net.Conn), bool) {
		addrStr := dst.Addr().String()
		if (addrStr == "1.1.1.1" || addrStr == "8.8.8.8") && dst.Port() == 53 {
			return func(c net.Conn) {
				defer c.Close()
				serveExitDNSOverTCP(c, dnsRecords)
			}, true
		}
		target := dst.String()
		if dst.Addr() == exitPublicAddr {
			target = netip.AddrPortFrom(realPublicAddr, dst.Port()).String()
		}
		return func(c net.Conn) {
			defer c.Close()
			up, err := net.DialTimeout("tcp", target, 5*time.Second)
			if err != nil {
				logf("exit-router dial %s failed: %v", target, err)
				return
			}
			defer up.Close()
			done := make(chan struct{}, 2)
			go func() {
				_, _ = io.Copy(up, c)
				if cw, ok := up.(interface{ CloseWrite() error }); ok {
					_ = cw.CloseWrite()
				}
				done <- struct{}{}
			}()
			go func() {
				_, _ = io.Copy(c, up)
				if cw, ok := c.(interface{ CloseWrite() error }); ok {
					_ = cw.CloseWrite()
				}
				done <- struct{}{}
			}()
			<-done
			<-done
		}, true
	})

	exitStatus, err := exitRouter.Up(ctx)
	if err != nil {
		log.Fatalf("exit-router Up: %v", err)
	}
	exitIP := exitStatus.TailscaleIPs[0].String()

	subnetPrefix := netip.MustParsePrefix(cfg.subnetCIDR)
	advRoutes := []netip.Prefix{
		subnetPrefix,
	}
	for _, raw := range strings.Split(cfg.extraSubnets, ",") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		pfx := netip.MustParsePrefix(raw)
		dup := false
		for _, existing := range advRoutes {
			if existing == pfx {
				dup = true
				break
			}
		}
		if !dup {
			advRoutes = append(advRoutes, pfx)
		}
	}
	advRoutes = append(advRoutes,
		netip.MustParsePrefix("0.0.0.0/0"),
		netip.MustParsePrefix("::/0"),
	)
	lc, err := exitRouter.LocalClient()
	if err != nil {
		log.Fatalf("exit-router LocalClient: %v", err)
	}
	if _, err := lc.EditPrefs(ctx, &ipn.MaskedPrefs{
		Prefs:              ipn.Prefs{AdvertiseRoutes: advRoutes},
		AdvertiseRoutesSet: true,
	}); err != nil {
		log.Fatalf("exit-router EditPrefs AdvertiseRoutes: %v", err)
	}
	control.SetSubnetRoutes(exitStatus.Self.PublicKey, advRoutes)
	logf("exit-router ready at %s advertising %v", exitIP, advRoutes)

	if cfg.requireAuth {
		// Enable interactive auth for browser WASM nodes now that helper peers are registered.
		control.RequireAuth = true
		control.RequireAuthKey = ""
	} else {
		control.RequireAuth = false
		control.RequireAuthKey = cfg.authKey
	}

	hs.mu.Lock()
	hs.ready = true
	hs.peerAlphaIP = alphaIP
	hs.exitRouterIP = exitIP
	hs.mu.Unlock()
	logf("E2E tailnet fully ready (requireAuth=%v)", cfg.requireAuth)

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh
	_ = httpSrv.Shutdown(context.Background())
	derpSrv.Close()
}

func startLocalSTUNServer(port int, logf func(string, ...any)) {
	addr := fmt.Sprintf(":%d", port)
	pc, err := net.ListenPacket("udp4", addr)
	if err != nil {
		log.Fatalf("listen STUN udp4 %s: %v", addr, err)
	}
	uc, ok := pc.(*net.UDPConn)
	if !ok {
		log.Fatalf("expected *net.UDPConn for STUN listener, got %T", pc)
	}
	go func() {
		buf := make([]byte, 2048)
		for {
			n, src, err := uc.ReadFromUDPAddrPort(buf)
			if err != nil {
				return
			}
			txID, err := stun.ParseBindingRequest(buf[:n])
			if err != nil {
				continue
			}
			resp := stun.Response(txID, netip.AddrPortFrom(src.Addr().Unmap(), src.Port()))
			if len(resp) > 0 {
				_, _ = uc.WriteToUDPAddrPort(resp, src)
			}
		}
	}()
	logf("STUN responder listening on udp4 %s", addr)
}

func startLocalDNSServer(records map[string]netip.Addr, logf func(string, ...any)) {
	pc, err := net.ListenPacket("udp4", "127.0.0.1:53")
	if err != nil {
		log.Fatalf("listen udp4 127.0.0.1:53: %v", err)
	}
	go func() {
		buf := make([]byte, 4096)
		for {
			n, addr, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			if resp, ok := buildDNSResponse(buf[:n], records); ok {
				_, _ = pc.WriteTo(resp, addr)
			}
		}
	}()

	ln, err := net.Listen("tcp4", "127.0.0.1:53")
	if err != nil {
		log.Fatalf("listen tcp4 127.0.0.1:53: %v", err)
	}
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				serveExitDNSOverTCP(c, records)
			}(conn)
		}
	}()

	if err := os.WriteFile("/etc/resolv.conf", []byte("nameserver 127.0.0.1\n"), 0o644); err != nil {
		log.Fatalf("write /etc/resolv.conf: %v", err)
	}
	logf("authoritative local DNS listening on 127.0.0.1:53 (udp+tcp)")
}

func serveExitDNSOverTCP(conn net.Conn, records map[string]netip.Addr) {
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	var lenBuf [2]byte
	if _, err := io.ReadFull(conn, lenBuf[:]); err != nil {
		return
	}
	qLen := int(binary.BigEndian.Uint16(lenBuf[:]))
	if qLen <= 0 || qLen > 4096 {
		return
	}
	qBuf := make([]byte, qLen)
	if _, err := io.ReadFull(conn, qBuf); err != nil {
		return
	}
	resp, ok := buildDNSResponse(qBuf, records)
	if !ok {
		return
	}
	frame := make([]byte, 2+len(resp))
	binary.BigEndian.PutUint16(frame[:2], uint16(len(resp)))
	copy(frame[2:], resp)
	_, _ = conn.Write(frame)
}

func buildDNSResponse(qBuf []byte, records map[string]netip.Addr) ([]byte, bool) {
	var p dnsmessage.Parser
	hdr, err := p.Start(qBuf)
	if err != nil {
		return nil, false
	}
	q, err := p.Question()
	if err != nil {
		return nil, false
	}

	nameLower := strings.ToLower(q.Name.String())
	ip, ok := records[nameLower]

	rcode := dnsmessage.RCodeSuccess
	if !ok {
		rcode = dnsmessage.RCodeNameError
	}

	b := dnsmessage.NewBuilder(nil, dnsmessage.Header{
		ID:                 hdr.ID,
		Response:           true,
		Authoritative:      true,
		RecursionDesired:   hdr.RecursionDesired,
		RecursionAvailable: true,
		RCode:              rcode,
	})
	_ = b.StartQuestions()
	_ = b.Question(q)
	_ = b.StartAnswers()
	if ok && q.Type == dnsmessage.TypeA && ip.Is4() {
		_ = b.AResource(dnsmessage.ResourceHeader{
			Name:  q.Name,
			Type:  dnsmessage.TypeA,
			Class: dnsmessage.ClassINET,
			TTL:   60,
		}, dnsmessage.AResource{A: ip.As4()})
	}
	resp, err := b.Finish()
	if err != nil {
		return nil, false
	}
	return resp, true
}
