//go:build js && wasm

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"syscall/js"
	"time"

	"tailscale.com/net/netmon"
	"tailscale.com/types/nettype"
)

type udpPacket struct {
	data []byte
	from netip.AddrPort
}

type jsPacketListener struct {
	bridge js.Value

	mu       sync.RWMutex
	localIPs []netip.Addr
}

var (
	_ nettype.PacketListener = (*jsPacketListener)(nil)
	_ nettype.PacketConn     = (*jsPacketConn)(nil)
	_ net.PacketConn         = (*jsPacketConn)(nil)
)

func newJSPacketListener(bridge js.Value) *jsPacketListener {
	return &jsPacketListener{bridge: bridge}
}

func (l *jsPacketListener) registerInterfaces() {
	netmon.RegisterInterfaceGetter(l.getInterfaces)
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

func (l *jsPacketListener) hasLocalIPs() bool {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return len(l.localIPs) > 0
}

func (l *jsPacketListener) refreshLocalInterfaces(controlURL string) (changed bool, hasIP bool) {
	extra := js.Global().Get("Array").New()
	if host := extractProbeHost(controlURL); host != "" {
		extra.Call("push", host)
	}
	res, err := awaitJSPromise(context.Background(), l.bridge.Call("probeLocalIps", extra))
	if err != nil || res.Type() != js.TypeObject {
		return false, l.hasLocalIPs()
	}

	n := res.Length()
	var parsed []netip.Addr
	for i := range n {
		raw := strings.TrimSpace(res.Index(i).String())
		ip, err := netip.ParseAddr(raw)
		if err != nil {
			continue
		}
		parsed = append(parsed, ip.Unmap())
	}
	slices.SortFunc(parsed, netip.Addr.Compare)

	l.mu.Lock()
	changed = len(parsed) != len(l.localIPs)
	if !changed {
		for i := range parsed {
			if parsed[i] != l.localIPs[i] {
				changed = true
				break
			}
		}
	}
	l.localIPs = parsed
	l.mu.Unlock()
	return changed, len(parsed) > 0
}

func (l *jsPacketListener) getInterfaces() ([]netmon.Interface, error) {
	l.mu.RLock()
	ips := make([]netip.Addr, len(l.localIPs))
	copy(ips, l.localIPs)
	l.mu.RUnlock()

	ifaces := []netmon.Interface{
		{
			Interface: &net.Interface{
				Index: 1,
				MTU:   65536,
				Name:  "lo",
				Flags: net.FlagUp | net.FlagLoopback | net.FlagRunning,
			},
			AltAddrs: []net.Addr{
				&net.IPNet{IP: net.IPv4(127, 0, 0, 1).To4(), Mask: net.CIDRMask(8, 32)},
				&net.IPNet{IP: net.IPv6loopback, Mask: net.CIDRMask(128, 128)},
			},
		},
	}

	if len(ips) > 0 {
		addrs := make([]net.Addr, 0, len(ips))
		for _, ip := range ips {
			if ip.Is4() {
				addrs = append(addrs, &net.IPNet{IP: ip.AsSlice(), Mask: net.CIDRMask(32, 32)})
			} else if ip.Is6() {
				addrs = append(addrs, &net.IPNet{IP: ip.AsSlice(), Mask: net.CIDRMask(128, 128)})
			}
		}
		ifaces = append(ifaces, netmon.Interface{
			Interface: &net.Interface{
				Index: 2,
				MTU:   1500,
				Name:  "direct0",
				Flags: net.FlagUp | net.FlagRunning,
			},
			AltAddrs: addrs,
		})
	}
	return ifaces, nil
}

func awaitJSPromise(ctx context.Context, promise js.Value) (js.Value, error) {
	val, err, _ := awaitJSPromiseCtx(ctx, promise, nil, nil)
	return val, err
}

func awaitJSPromiseCtx(
	ctx context.Context,
	promise js.Value,
	onLateResolve func(js.Value),
	onLateReject func(error),
) (js.Value, error, bool) {
	type result struct {
		val js.Value
		err error
	}
	ch := make(chan result, 1)
	var thenFn, catchFn js.Func
	var releaseOnce sync.Once
	releaseCallbacks := func() {
		releaseOnce.Do(func() {
			// Release asynchronously after the JS promise callback finishes returning.
			go func() {
				thenFn.Release()
				catchFn.Release()
			}()
		})
	}
	thenFn = js.FuncOf(func(this js.Value, args []js.Value) any {
		var v js.Value
		if len(args) > 0 {
			v = args[0]
		}
		select {
		case ch <- result{val: v}:
		default:
		}
		releaseCallbacks()
		return nil
	})
	catchFn = js.FuncOf(func(this js.Value, args []js.Value) any {
		msg := "JS promise rejected"
		if len(args) > 0 {
			if args[0].Type() == js.TypeObject && !args[0].IsNull() {
				if m := args[0].Get("message"); m.Type() == js.TypeString && m.String() != "" {
					msg = m.String()
				} else {
					msg = args[0].Call("toString").String()
				}
			} else {
				msg = args[0].String()
			}
		}
		select {
		case ch <- result{err: errors.New(msg)}:
		default:
		}
		releaseCallbacks()
		return nil
	})

	promise.Call("then", thenFn, catchFn)

	select {
	case res := <-ch:
		return res.val, res.err, false
	case <-ctx.Done():
		if onLateResolve != nil || onLateReject != nil {
			go func() {
				res := <-ch
				if res.err != nil {
					if onLateReject != nil {
						onLateReject(res.err)
					}
				} else if onLateResolve != nil {
					onLateResolve(res.val)
				}
			}()
		}
		return js.Undefined(), ctx.Err(), true
	}
}

func (l *jsPacketListener) ListenPacket(ctx context.Context, network, address string) (net.PacketConn, error) {
	switch network {
	case "udp", "udp4", "udp6":
	default:
		return nil, fmt.Errorf("jsPacketListener: unsupported network %q", network)
	}
	if network == "udp" {
		network = "udp4"
	}

	host, portStr, err := net.SplitHostPort(address)
	if err != nil {
		return nil, fmt.Errorf("jsPacketListener: invalid address %q: %w", address, err)
	}
	port := 0
	if portStr != "" {
		p, err := net.LookupPort("udp", portStr)
		if err != nil {
			return nil, fmt.Errorf("jsPacketListener: invalid port %q: %w", portStr, err)
		}
		port = p
	}

	pc := &jsPacketConn{
		bridge:    l.bridge,
		rxCh:      make(chan udpPacket, 256),
		closeCh:   make(chan struct{}),
		readWake:  make(chan struct{}, 1),
		network:   network,
		localAddr: &net.UDPAddr{IP: net.IPv4zero, Port: port},
	}

	pc.onPacketFn = js.FuncOf(func(this js.Value, args []js.Value) any {
		pc.mu.Lock()
		closed := pc.closed
		pc.mu.Unlock()
		if closed || len(args) < 3 {
			return nil
		}
		arr := args[0]
		remoteIP, err := netip.ParseAddr(strings.TrimSpace(args[1].String()))
		if err != nil {
			return nil
		}
		remotePort := args[2].Int()
		if remotePort <= 0 || remotePort > 65535 {
			return nil
		}
		n := arr.Get("byteLength").Int()
		if n <= 0 {
			return nil
		}
		buf := make([]byte, n)
		js.CopyBytesToGo(buf, arr)
		pkt := udpPacket{
			data: buf,
			from: netip.AddrPortFrom(remoteIP.Unmap(), uint16(remotePort)),
		}
		select {
		case pc.rxCh <- pkt:
		default:
			if fn := pc.bridge.Get("recordRxDrop"); fn.Type() == js.TypeFunction {
				fn.Invoke()
			}
		}
		return nil
	})

	pc.onCloseFn = js.FuncOf(func(this js.Value, args []js.Value) any {
		pc.markClosed(true)
		pc.releaseCallbacks()
		return nil
	})

	res, err, cancelled := awaitJSPromiseCtx(
		ctx,
		l.bridge.Call("openSocket", network, host, port, pc.onPacketFn, pc.onCloseFn),
		func(val js.Value) {
			if val.Type() == js.TypeObject && !val.IsNull() {
				if id := val.Get("id").Int(); id > 0 {
					l.bridge.Call("closeSocket", id)
					return
				}
			}
			pc.releaseCallbacks()
		},
		func(error) {
			pc.releaseCallbacks()
		},
	)
	if err != nil {
		if !cancelled {
			pc.releaseCallbacks()
		}
		return nil, err
	}

	pc.id = res.Get("id").Int()
	boundPort := res.Get("localPort").Int()
	boundIPStr := strings.TrimSpace(res.Get("localAddress").String())
	if boundIP, err := netip.ParseAddr(boundIPStr); err == nil {
		pc.localAddr = &net.UDPAddr{IP: net.IP(boundIP.AsSlice()), Port: boundPort}
	} else if network == "udp6" {
		pc.localAddr = &net.UDPAddr{IP: net.IPv6unspecified, Port: boundPort}
	} else {
		pc.localAddr = &net.UDPAddr{IP: net.IPv4zero, Port: boundPort}
	}
	return pc, nil
}

type jsPacketConn struct {
	bridge    js.Value
	id        int
	network   string
	localAddr *net.UDPAddr

	rxCh     chan udpPacket
	closeCh  chan struct{}
	readWake chan struct{}

	mu             sync.Mutex
	closed         bool
	closedByBridge bool
	readDeadline   time.Time
	closeOnce      sync.Once
	releaseOnce    sync.Once
	onPacketFn     js.Func
	onCloseFn      js.Func
}

func (c *jsPacketConn) markClosed(byBridge bool) {
	c.closeOnce.Do(func() {
		c.mu.Lock()
		c.closed = true
		if byBridge {
			c.closedByBridge = true
		}
		c.mu.Unlock()
		close(c.closeCh)
	})
}

func (c *jsPacketConn) releaseCallbacks() {
	c.releaseOnce.Do(func() {
		// Release asynchronously after the JS onClose callback finishes returning.
		go func() {
			c.onPacketFn.Release()
			c.onCloseFn.Release()
		}()
	})
}

func (c *jsPacketConn) ReadFromUDPAddrPort(b []byte) (int, netip.AddrPort, error) {
	for {
		c.mu.Lock()
		closed := c.closed
		dl := c.readDeadline
		c.mu.Unlock()
		if closed {
			return 0, netip.AddrPort{}, net.ErrClosed
		}

		// Fast path: non-blocking read if data is already queued.
		select {
		case pkt := <-c.rxCh:
			n := copy(b, pkt.data)
			return n, pkt.from, nil
		default:
		}

		var timer *time.Timer
		var timeoutCh <-chan time.Time
		if !dl.IsZero() {
			wait := time.Until(dl)
			if wait <= 0 {
				return 0, netip.AddrPort{}, os.ErrDeadlineExceeded
			}
			timer = time.NewTimer(wait)
			timeoutCh = timer.C
		}

		select {
		case pkt := <-c.rxCh:
			if timer != nil {
				timer.Stop()
			}
			n := copy(b, pkt.data)
			return n, pkt.from, nil
		case <-c.closeCh:
			if timer != nil {
				timer.Stop()
			}
			return 0, netip.AddrPort{}, net.ErrClosed
		case <-c.readWake:
			if timer != nil {
				timer.Stop()
			}
			continue
		case <-timeoutCh:
			return 0, netip.AddrPort{}, os.ErrDeadlineExceeded
		}
	}
}

func (c *jsPacketConn) ReadFrom(p []byte) (int, net.Addr, error) {
	n, ap, err := c.ReadFromUDPAddrPort(p)
	if err != nil {
		return 0, nil, err
	}
	return n, net.UDPAddrFromAddrPort(ap), nil
}

func (c *jsPacketConn) WriteToUDPAddrPort(b []byte, addr netip.AddrPort) (int, error) {
	c.mu.Lock()
	closed := c.closed
	closedByBridge := c.closedByBridge
	c.mu.Unlock()
	if closed {
		if closedByBridge {
			return 0, fmt.Errorf("udp socket closed by bridge: %w (%w)", io.ErrClosedPipe, net.ErrClosed)
		}
		return 0, net.ErrClosed
	}
	if !addr.IsValid() {
		return 0, errors.New("jsPacketConn: invalid destination address")
	}
	out := js.Global().Get("Uint8Array").New(len(b))
	js.CopyBytesToJS(out, b)
	c.bridge.Call("send", c.id, out, addr.Addr().Unmap().String(), int(addr.Port()))
	return len(b), nil
}

func (c *jsPacketConn) WriteTo(p []byte, addr net.Addr) (int, error) {
	ua, ok := addr.(*net.UDPAddr)
	if !ok {
		return 0, fmt.Errorf("jsPacketConn: unsupported addr type %T", addr)
	}
	return c.WriteToUDPAddrPort(p, ua.AddrPort())
}

func (c *jsPacketConn) LocalAddr() net.Addr {
	return c.localAddr
}

func (c *jsPacketConn) Close() error {
	c.mu.Lock()
	alreadyClosed := c.closed
	id := c.id
	c.mu.Unlock()
	if !alreadyClosed {
		c.markClosed(false)
		if id > 0 {
			c.bridge.Call("closeSocket", id)
		}
	}
	return nil
}

func (c *jsPacketConn) SetDeadline(t time.Time) error {
	return c.SetReadDeadline(t)
}

func (c *jsPacketConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	c.readDeadline = t
	c.mu.Unlock()
	select {
	case c.readWake <- struct{}{}:
	default:
	}
	return nil
}

func (c *jsPacketConn) SetWriteDeadline(t time.Time) error {
	return nil
}
