//go:build js && wasm

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"strconv"
	"syscall/js"
	"time"

	"tailscale.com/ipn"
)

func parseJSIntRange(v js.Value, minVal, maxVal int64) (int64, bool) {
	if v.Type() != js.TypeNumber {
		return 0, false
	}
	f := v.Float()
	if math.IsNaN(f) || math.IsInf(f, 0) || math.Trunc(f) != f || f < float64(minVal) || f > float64(maxVal) {
		return 0, false
	}
	return int64(f), true
}

func parseConnID(v js.Value) (uint64, bool) {
	n, ok := parseJSIntRange(v, 1, (1<<53)-1)
	if !ok {
		return 0, false
	}
	return uint64(n), true
}

func (e *wasmEngine) dial(host string, port int) (uint64, error) {
	cleanHost, err := validateDialTarget(host, port)
	if err != nil {
		return 0, err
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

	bl, ok := parseJSIntRange(uint8Arr.Get("byteLength"), 0, (1<<53)-1)
	if !ok {
		return 0, errors.New("connWrite requires Uint8Array with valid numeric byteLength")
	}
	length := int(bl)
	if length == 0 {
		return 0, nil
	}

	bufPtr := bufPool.Get().(*[]byte)
	defer bufPool.Put(bufPtr)

	totalWritten := 0
	for offset := 0; offset < length; offset += maxReadChunkSize {
		chunkLen := min(maxReadChunkSize, length-offset)
		chunk := (*bufPtr)[:chunkLen]
		src := uint8Arr
		if length > maxReadChunkSize {
			src = uint8Arr.Call("subarray", offset, offset+chunkLen)
		}
		js.CopyBytesToGo(chunk, src)

		written := 0
		for written < chunkLen {
			n, err := c.Write(chunk[written:])
			written += n
			totalWritten += n
			if err != nil {
				return totalWritten, err
			}
			if n == 0 {
				return totalWritten, io.ErrShortWrite
			}
		}
	}
	return totalWritten, nil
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
