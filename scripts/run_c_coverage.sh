#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/aquacare_c_cov.XXXXXX")"
trap 'rm -rf "$BUILD_DIR"' EXIT

CFLAGS="-Wall -Wextra -std=c11 -O0 --coverage -I${ROOT_DIR}"
LDFLAGS="--coverage -pthread -lm"

CORE_MODULES=(
    tcp_stream
    device
    discovery
    auth
    control
    device_connection
    device_log
    pond
)

echo "=== Building core C modules with --coverage ==="
for mod in "${CORE_MODULES[@]}"; do
    gcc $CFLAGS -c "${ROOT_DIR}/${mod}.c" -o "${BUILD_DIR}/${mod}.o"
done

echo "=== Building 8 C unit test binaries ==="
gcc $CFLAGS "${ROOT_DIR}/test_tcp_stream.c" \
    "${BUILD_DIR}/tcp_stream.o" \
    -o "${BUILD_DIR}/test_tcp_stream" $LDFLAGS

gcc $CFLAGS "${ROOT_DIR}/test_device.c" \
    "${BUILD_DIR}/device.o" \
    -o "${BUILD_DIR}/test_device" $LDFLAGS

gcc $CFLAGS "${ROOT_DIR}/test_discovery.c" \
    "${BUILD_DIR}/device.o" "${BUILD_DIR}/discovery.o" \
    -o "${BUILD_DIR}/test_discovery" $LDFLAGS

gcc $CFLAGS "${ROOT_DIR}/test_auth.c" \
    "${BUILD_DIR}/tcp_stream.o" "${BUILD_DIR}/device.o" "${BUILD_DIR}/auth.o" \
    -o "${BUILD_DIR}/test_auth" $LDFLAGS

gcc $CFLAGS "${ROOT_DIR}/test_connection.c" \
    "${BUILD_DIR}/tcp_stream.o" "${BUILD_DIR}/device.o" \
    "${BUILD_DIR}/auth.o" "${BUILD_DIR}/device_connection.o" \
    -o "${BUILD_DIR}/test_connection" $LDFLAGS

gcc $CFLAGS "${ROOT_DIR}/test_control.c" \
    "${BUILD_DIR}/tcp_stream.o" "${BUILD_DIR}/device.o" \
    "${BUILD_DIR}/auth.o" "${BUILD_DIR}/control.o" \
    -o "${BUILD_DIR}/test_control" $LDFLAGS

gcc $CFLAGS "${ROOT_DIR}/test_device_log.c" \
    "${BUILD_DIR}/device.o" "${BUILD_DIR}/device_log.o" \
    -o "${BUILD_DIR}/test_device_log" $LDFLAGS

gcc $CFLAGS "${ROOT_DIR}/test_pond.c" \
    "${BUILD_DIR}/device.o" "${BUILD_DIR}/auth.o" "${BUILD_DIR}/pond.o" \
    -o "${BUILD_DIR}/test_pond" $LDFLAGS

TESTS=(
    test_tcp_stream
    test_device
    test_discovery
    test_auth
    test_connection
    test_control
    test_device_log
    test_pond
)

echo "=== Running C unit tests ==="
for t in "${TESTS[@]}"; do
    echo "-> ${t}"
    "${BUILD_DIR}/${t}"
done

echo ""
echo "=== C Unit Test Line Coverage (gcov) ==="
printf "%-24s %10s %10s %10s\n" "Module" "Lines" "Covered" "Coverage"
printf "%-24s %10s %10s %10s\n" "------------------------" "----------" "----------" "----------"

TOTAL_LINES=0
TOTAL_COVERED=0

pushd "$BUILD_DIR" >/dev/null
for mod in "${CORE_MODULES[@]}"; do
    OUT="$(gcov -n -o "$BUILD_DIR" "${ROOT_DIR}/${mod}.c" 2>/dev/null || true)"
    LINE="$(printf "%s\n" "$OUT" | awk -v f="${mod}.c" '
        $0 ~ "File .*" f "'\''" { found=1; next }
        found && /^Lines executed:/ { print; exit }
    ')"
    if [ -z "$LINE" ]; then
        LINE="$(printf "%s\n" "$OUT" | grep -m1 '^Lines executed:' || true)"
    fi
    PCT="$(printf "%s" "$LINE" | sed -E 's/Lines executed:([0-9.]+)% of ([0-9]+)/\1/')"
    CNT="$(printf "%s" "$LINE" | sed -E 's/Lines executed:([0-9.]+)% of ([0-9]+)/\2/')"
    if [ -z "$PCT" ] || [ -z "$CNT" ]; then
        PCT="0.00"
        CNT="0"
    fi
    COV="$(awk -v p="$PCT" -v n="$CNT" 'BEGIN { printf "%d", (p * n / 100.0) + 0.5 }')"
    TOTAL_LINES=$((TOTAL_LINES + CNT))
    TOTAL_COVERED=$((TOTAL_COVERED + COV))
    printf "%-24s %10d %10d %9s%%\n" "${mod}.c" "$CNT" "$COV" "$PCT"
done
popd >/dev/null

OVERALL_PCT="$(awk -v c="$TOTAL_COVERED" -v n="$TOTAL_LINES" 'BEGIN { if (n > 0) printf "%.2f", (c * 100.0) / n; else print "0.00" }')"
printf "%-24s %10s %10s %10s\n" "------------------------" "----------" "----------" "----------"
printf "%-24s %10d %10d %9s%%\n" "OVERALL" "$TOTAL_LINES" "$TOTAL_COVERED" "$OVERALL_PCT"

PASS="$(awk -v p="$OVERALL_PCT" 'BEGIN { print (p >= 90.0) ? 1 : 0 }')"
if [ "$PASS" -ne 1 ]; then
    echo "FAIL: Overall C line coverage (${OVERALL_PCT}%) is below 90.0%" >&2
    exit 1
fi
echo "PASS: All 8 C unit test suites passed with ${OVERALL_PCT}% overall line coverage (>= 90%)."
