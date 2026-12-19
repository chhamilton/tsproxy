#!/usr/bin/env bash
set -euo pipefail

if [[ -f /certs/ca.crt ]]; then
  cp /certs/ca.crt /usr/local/share/ca-certificates/tsproxy-e2e.crt
  update-ca-certificates >/dev/null

  mkdir -p /root/.pki/nssdb
  if [[ ! -f /root/.pki/nssdb/cert9.db ]]; then
    certutil -d sql:/root/.pki/nssdb -N --empty-password
  fi
  certutil -d sql:/root/.pki/nssdb -A -t "C,," -n "tsproxy-e2e-ca" -i /certs/ca.crt || true
  export NODE_EXTRA_CA_CERTS=/certs/ca.crt
fi

for URL in "https://control.e2e.test/e2e/health" "https://control2.e2e.test/e2e/health"; do
  echo "Waiting for ${URL} ..."
  for i in $(seq 1 45); do
    if curl -fsS --cacert /certs/ca.crt "${URL}" >/tmp/e2e-health.json 2>/dev/null; then
      echo "Tailnet ready (${URL}): $(cat /tmp/e2e-health.json)"
      break
    fi
    if [[ "$i" -eq 45 ]]; then
      echo "Timed out waiting for ${URL}" >&2
      exit 1
    fi
    sleep 1
  done
done

rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
Xvfb :99 -screen 0 1280x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!
trap 'kill "$XVFB_PID" 2>/dev/null || true' EXIT

for i in $(seq 1 50); do
  if [[ -S /tmp/.X11-unix/X99 ]]; then
    break
  fi
  if [[ "$i" -eq 50 ]]; then
    echo "Xvfb failed to start:" >&2
    cat /tmp/xvfb.log >&2 || true
    exit 1
  fi
  sleep 0.1
done

export DISPLAY=:99
node /e2e/tests/run-suite.mjs
