#!/usr/bin/env bash
set -euo pipefail

mkdir -p build

HZ=$(grep -E '#define\s+I2C_CLOCK_HZ\s+[0-9]+' src/config.h | awk '{print $3}' | head -n1 || echo "1000000")
VER=$(grep -E '#define\s+FIRMWARE_VERSION' src/config.h | sed -E 's/.*"([^"]+)".*/\1/' | head -n1 || echo "1.0.0")
FIXED="false"
if [ "$HZ" -le 400000 ]; then
  FIXED="true"
  VER="${VER}-fixed"
else
  VER="${VER}-buggy"
fi

echo "[BUILD] Compiling Demo MCU Sensor Node firmware..."
echo "[BUILD] Source: src/main.c, src/config.h"
echo "[BUILD] Detected I2C_CLOCK_HZ=${HZ} (within 400kHz spec: ${FIXED})"

cat > build/firmware_manifest.json <<EOF
{
  "version": "${VER}",
  "i2cClockHz": ${HZ},
  "sensorAddr": "0x76",
  "fixed": ${FIXED},
  "builtAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF

echo "DEMO_BIN_V1:${VER}:${HZ}" > build/firmware.bin
echo "[BUILD] Output: build/firmware.bin ($(wc -c < build/firmware.bin) bytes)"
echo "[BUILD] SUCCESS"
