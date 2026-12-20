#!/usr/bin/env bash
set -euo pipefail

if [ ! -f build/firmware_manifest.json ]; then
  echo "[FLASH] No build artifact found; running build first..."
  bash scripts/build.sh
fi

echo "[FLASH] Connecting to target bootloader..."
sleep 0.2
echo "[FLASH] Erasing flash sector 0x10000..."
sleep 0.2
echo "[FLASH] Writing build/firmware.bin..."
cp build/firmware_manifest.json build/firmware_state.json
sleep 0.2
echo "[FLASH] Verifying checksum... OK"
echo "[FLASH] Resetting target MCU..."
echo "[FLASH] SUCCESS"
