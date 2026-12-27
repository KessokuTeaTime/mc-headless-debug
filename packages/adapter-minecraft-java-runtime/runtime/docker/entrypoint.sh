#!/bin/sh
set -eu

if [ -z "${MCHD_PORT:-}" ]; then
  echo "MCHD_PORT is required" >&2
  exit 64
fi
if [ -z "${MCHD_PROXY_PORT:-}" ]; then
  echo "MCHD_PROXY_PORT is required" >&2
  exit 64
fi
case "${MCHD_DISPLAY:-99}" in
  *[!0-9]*|'')
    echo "MCHD_DISPLAY must be a non-negative display number" >&2
    exit 64
    ;;
esac

# Keep every desktop and audio endpoint private to this container. The host also
# assigns a different display number so diagnostics remain unambiguous.
display_number="${MCHD_DISPLAY:-99}"
display=":${display_number}"
export DISPLAY="$display"
export ALSOFT_DRIVERS=null SDL_AUDIODRIVER=dummy SDL_AUDIO_DRIVER=dummy

socat "TCP-LISTEN:${MCHD_PROXY_PORT},bind=0.0.0.0,reuseaddr,fork" "TCP:127.0.0.1:${MCHD_PORT}" &
socat_pid=$!
Xvfb "$display" -screen 0 1280x1024x24 -nolisten tcp -noreset &
xvfb_pid=$!
app_pid=

cleanup() {
  trap - INT TERM EXIT
  if [ -n "$app_pid" ]; then
    kill -TERM "$app_pid" 2>/dev/null || true
  fi
  kill -TERM "$socat_pid" "$xvfb_pid" 2>/dev/null || true
  wait "$app_pid" 2>/dev/null || true
  wait "$socat_pid" "$xvfb_pid" 2>/dev/null || true
}
trap cleanup INT TERM EXIT

for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if [ -S "/tmp/.X11-unix/X${display_number}" ]; then
    break
  fi
  if ! kill -0 "$xvfb_pid" 2>/dev/null; then
    echo "Xvfb failed to start" >&2
    exit 1
  fi
  sleep 1
done
if [ ! -S "/tmp/.X11-unix/X${display_number}" ]; then
  echo "Xvfb did not become ready" >&2
  exit 1
fi

"$@" &
app_pid=$!
set +e
wait "$app_pid"
status=$?
set -e
app_pid=
exit "$status"
