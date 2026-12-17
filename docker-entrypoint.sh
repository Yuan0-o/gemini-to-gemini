#!/usr/bin/env bash
set -euo pipefail

export PORT="${PORT:-18848}"
export HOST="${HOST:-::}"
export DATA_DIR="${DATA_DIR:-/app/data}"
export NODE_TYPE="${NODE_TYPE:-master}"
export DISPLAY="${DISPLAY:-:77}"
export CHROME_NATIVE_X11="${CHROME_NATIVE_X11:-1}"

mkdir -p "$DATA_DIR" /tmp/.X11-unix

# Remove stale Chrome singleton locks from a previous container instance.
# The lock records a PID from the old container; reclaiming it blindly can
# kill an unrelated process (e.g. Xvfb) after a container swap.
rm -f "$DATA_DIR"/slots/*/profile/SingletonLock "$DATA_DIR"/slots/*/profile/SingletonSocket "$DATA_DIR"/slots/*/profile/SingletonCookie 2>/dev/null || true
chmod 1777 /tmp/.X11-unix 2>/dev/null || true

# Clean up any stale X11 lock left over from an abrupt container stop
DISPLAY_NUM="${DISPLAY#:}"
DISPLAY_NUM="${DISPLAY_NUM%%.*}"
if [ -n "$DISPLAY_NUM" ]; then
  rm -f "/tmp/.X${DISPLAY_NUM}-lock" "/tmp/.X11-unix/X${DISPLAY_NUM}" 2>/dev/null || true
fi

# Clean up stale Chrome /dev/shm caches from previous container runs
rm -rf /dev/shm/gemini-chrome-cache-* /dev/shm/gemini-slot-cache-* /dev/shm/gemini-dl-tmp /dev/shm/gem-x11-clip-* 2>/dev/null || true

start_xvfb() {
  if [ "$CHROME_NATIVE_X11" != "1" ]; then
    echo "[Entrypoint] CHROME_NATIVE_X11=${CHROME_NATIVE_X11} — skipping Xvfb (non-X11 headless mode)"
    return 0
  fi

  if ! command -v Xvfb >/dev/null 2>&1; then
    echo "[Entrypoint] FATAL: CHROME_NATIVE_X11=1 requires Xvfb, but Xvfb binary is not installed." >&2
    exit 1
  fi

  if [ -z "$DISPLAY_NUM" ]; then
    echo "[Entrypoint] FATAL: Invalid DISPLAY='${DISPLAY}' while CHROME_NATIVE_X11=1." >&2
    exit 1
  fi

  echo "[Entrypoint] Starting Xvfb on ${DISPLAY} (1280x800x24)..."
  if [ "$(id -u)" = "0" ]; then
    gosu node Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp -ac >/tmp/xvfb.log 2>&1 &
  else
    Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp -ac >/tmp/xvfb.log 2>&1 &
  fi
  XVFB_PID=$!

  XVFB_READY=0
  for _ in $(seq 1 25); do
    if ! kill -0 "$XVFB_PID" 2>/dev/null; then
      echo "[Entrypoint] FATAL: Xvfb exited prematurely (pid=${XVFB_PID})." >&2
      break
    fi
    if [ -S "/tmp/.X11-unix/X${DISPLAY_NUM}" ]; then
      if command -v xdpyinfo >/dev/null 2>&1; then
        if DISPLAY="$DISPLAY" xdpyinfo >/dev/null 2>&1; then
          XVFB_READY=1
          break
        fi
      else
        XVFB_READY=1
        break
      fi
    fi
    sleep 0.2
  done

  if [ "$XVFB_READY" != "1" ]; then
    echo "[Entrypoint] FATAL: Xvfb failed to become ready on ${DISPLAY} within timeout (CHROME_NATIVE_X11=1)." >&2
    if [ -f /tmp/xvfb.log ]; then
      tail -n 30 /tmp/xvfb.log >&2 || true
    fi
    exit 1
  fi

  echo "[Entrypoint] Xvfb ready on ${DISPLAY} (pid=${XVFB_PID})"
}

if [ "$(id -u)" = "0" ]; then
  chown -R node:node "$DATA_DIR" 2>/dev/null || true
  start_xvfb
  echo "[Entrypoint] Launching gemini-to-gemini (NODE_TYPE=${NODE_TYPE}, PORT=${PORT}, CHROME_NATIVE_X11=${CHROME_NATIVE_X11})..."
  exec gosu node "$@"
else
  start_xvfb
  echo "[Entrypoint] Launching gemini-to-gemini as uid=$(id -u) (NODE_TYPE=${NODE_TYPE}, PORT=${PORT})..."
  exec "$@"
fi
