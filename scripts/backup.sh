#!/usr/bin/env bash
# สำรองโปรเจกต์ทั้งหมด (ยกเว้น node_modules/dist/models) ก่อนแก้ไขทุกครั้ง
# ใช้: npm run backup -- <label>
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/../fightverse-boxing-backups"
LABEL="${1:-manual}"
mkdir -p "$DEST"
TS="$(date +%Y%m%d-%H%M%S)"
OUT="$DEST/${TS}-${LABEL}.tar.gz"
tar --exclude=node_modules --exclude=dist --exclude='public/models/*.task' \
    --exclude=public/mediapipe-wasm --exclude=test-artifacts \
    -czf "$OUT" -C "$(dirname "$ROOT")" "$(basename "$ROOT")"
echo "backup: $OUT"
