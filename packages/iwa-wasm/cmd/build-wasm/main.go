//go:build !js

package main

import (
	"compress/gzip"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	tailscaleroot "tailscale.com"
	"tailscale.com/feature/featuretags"
)

var validChromeVersion = regexp.MustCompile(`^\d+\.\d+\.\d+(\.\d+)?$`)

var keepFeatures = []featuretags.FeatureTag{
	"c2n",
	"dns",
	"health",
	"ipnbus",
	"nattraversal",
	"netstack",
	"peerapiclient",
	"udptransport",
	"useexitnode",
	"useroutes",
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	outPath := flag.String("out", "../iwa/public/wasm/tsproxy.wasm.gz", "Output path for compiled WebAssembly binary (.gz compresses output)")
	wasmExecOut := flag.String("wasm-exec", "../iwa/src/wasm/wasm_exec.js", "Output path for Go wasm_exec.js helper")
	versionFile := flag.String("version-file", "../../VERSION", "Path to root VERSION file")
	flag.Parse()

	verBytes, err := os.ReadFile(*versionFile)
	if err != nil {
		return fmt.Errorf("read -version-file %s: %w", *versionFile, err)
	}
	ver := strings.TrimSpace(string(verBytes))
	if !validChromeVersion.MatchString(ver) {
		return fmt.Errorf("invalid VERSION %q in %s", ver, *versionFile)
	}

	absOut, err := filepath.Abs(*outPath)
	if err != nil {
		return fmt.Errorf("resolve -out path: %w", err)
	}
	absWasmExecOut, err := filepath.Abs(*wasmExecOut)
	if err != nil {
		return fmt.Errorf("resolve -wasm-exec path: %w", err)
	}

	if err := os.MkdirAll(filepath.Dir(absOut), 0o755); err != nil {
		return fmt.Errorf("create wasm output dir: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(absWasmExecOut), 0o755); err != nil {
		return fmt.Errorf("create wasm_exec output dir: %w", err)
	}

	for _, ft := range keepFeatures {
		if _, ok := featuretags.Features[ft]; !ok {
			return fmt.Errorf("unknown tailscale featuretag %q", ft)
		}
	}
	tags := strings.Join(featuretags.MinTags(keepFeatures...), ",")
	tsVer := strings.TrimSpace(tailscaleroot.VersionDotTxt)
	if tsVer == "" {
		return errors.New("empty tailscale.com VersionDotTxt")
	}
	shortStamp := fmt.Sprintf("%s-tsproxy-%s", tsVer, ver)
	longStamp := fmt.Sprintf("%s-tsproxy-%s-wasm", tsVer, ver)
	ldflags := fmt.Sprintf(
		"-s -w -X main.AppVersion=%s -X tailscale.com/version.shortStamp=%s -X tailscale.com/version.longStamp=%s",
		ver, shortStamp, longStamp,
	)

	compressGzip := strings.HasSuffix(absOut, ".gz")
	goOutPath := absOut
	if compressGzip {
		tmpWasm, err := os.CreateTemp(filepath.Dir(absOut), ".tsproxy-*.wasm")
		if err != nil {
			return fmt.Errorf("create temp wasm file: %w", err)
		}
		goOutPath = tmpWasm.Name()
		if err := tmpWasm.Close(); err != nil {
			_ = os.Remove(goOutPath)
			return fmt.Errorf("close temp wasm file: %w", err)
		}
		defer os.Remove(goOutPath)
	}

	goBin := filepath.Join(runtime.GOROOT(), "bin", "go")
	start := time.Now()
	cmd := exec.Command(
		goBin,
		"build",
		"-tags", tags,
		"-trimpath",
		"-ldflags", ldflags,
		"-o", goOutPath,
		"./cmd/tsproxy-wasm",
	)
	cmd.Env = append(os.Environ(), "GOOS=js", "GOARCH=wasm")
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("go build (js/wasm) failed: %w", err)
	}

	if err := copyWasmExec(absWasmExecOut); err != nil {
		return fmt.Errorf("copy wasm_exec.js failed: %w", err)
	}

	if compressGzip {
		rawSt, err := os.Stat(goOutPath)
		if err != nil {
			return fmt.Errorf("stat temp wasm output: %w", err)
		}
		level := gzip.DefaultCompression
		if os.Getenv("TSPROXY_ENV") == "prod" {
			level = gzip.BestCompression
		}
		if err := gzipFileAtomic(goOutPath, absOut, level); err != nil {
			return fmt.Errorf("gzip wasm output failed: %w", err)
		}
		// Remove any stale uncompressed sibling so Vite/pack-swbn never bundle both.
		uncompressedSibling := strings.TrimSuffix(absOut, ".gz")
		if err := os.Remove(uncompressedSibling); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("remove stale uncompressed wasm %s: %w", uncompressedSibling, err)
		}
		gzSt, err := os.Stat(absOut)
		if err != nil {
			return fmt.Errorf("stat gzip wasm output: %w", err)
		}
		rawMB := float64(rawSt.Size()) / (1024.0 * 1024.0)
		gzMB := float64(gzSt.Size()) / (1024.0 * 1024.0)
		pct := 0.0
		if rawSt.Size() > 0 {
			pct = (1.0 - float64(gzSt.Size())/float64(rawSt.Size())) * 100.0
		}
		fmt.Printf("Built %s v%s (tailscale %s, raw %.2f MB -> gzip %.2f MB, -%.1f%%) and %s in %s\n", absOut, ver, tsVer, rawMB, gzMB, pct, absWasmExecOut, time.Since(start).Round(time.Millisecond))
		return nil
	}

	st, err := os.Stat(absOut)
	if err != nil {
		return fmt.Errorf("stat wasm output: %w", err)
	}
	mb := float64(st.Size()) / (1024.0 * 1024.0)
	fmt.Printf("Built %s v%s (tailscale %s, %.2f MB) and %s in %s\n", absOut, ver, tsVer, mb, absWasmExecOut, time.Since(start).Round(time.Millisecond))
	return nil
}

func gzipFileAtomic(srcPath, dstPath string, level int) error {
	src, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer src.Close()

	tmpFile, err := os.CreateTemp(filepath.Dir(dstPath), ".tsproxy-*.wasm.gz")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	keep := false
	defer func() {
		if !keep {
			_ = os.Remove(tmpPath)
		}
	}()

	gzw, err := gzip.NewWriterLevel(tmpFile, level)
	if err != nil {
		_ = tmpFile.Close()
		return err
	}
	if _, err := io.Copy(gzw, src); err != nil {
		_ = gzw.Close()
		_ = tmpFile.Close()
		return err
	}
	if err := gzw.Close(); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		return err
	}
	keep = true
	return nil
}

func copyWasmExec(dstPath string) error {
	candidates := []string{
		filepath.Join(runtime.GOROOT(), "lib", "wasm", "wasm_exec.js"),
		filepath.Join(runtime.GOROOT(), "misc", "wasm", "wasm_exec.js"),
	}
	var srcPath string
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			srcPath = c
			break
		}
	}
	if srcPath == "" {
		return fmt.Errorf("wasm_exec.js not found under GOROOT=%s", runtime.GOROOT())
	}

	src, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer src.Close()

	dst, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	defer dst.Close()

	_, err = io.Copy(dst, src)
	return err
}
