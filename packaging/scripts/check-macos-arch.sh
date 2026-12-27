#!/usr/bin/env bash
# T-066: prove a packaged macOS app's main binary is built for the expected architecture.
# The macos-arm64 jobs are cross-built on an Intel runner (GitHub's arm64 macOS pool kept failing to
# start a job, which lost releases v1.24.10 and v1.24.11), so check the output, not the runner.
# Usage: check-macos-arch.sh <dist dir> <x64|arm64>
set -euo pipefail
dir="${1:?dist dir}"
want="${2:?expected arch}"
[ "$want" = "x64" ] && want="x86_64"
bins=()
while IFS= read -r f; do bins+=("$f"); done < <(find "$dir" -path '*.app/Contents/MacOS/*' -type f 2>/dev/null)
if [ ${#bins[@]} -eq 0 ]; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  found_zip=0
  for z in "$dir"/*.zip; do
    [ -f "$z" ] || continue
    found_zip=1
    ditto -x -k "$z" "$tmp/$(basename "$z" .zip)"
  done
  [ "$found_zip" = 1 ] || { echo "::error::no .app and no .zip under $dir"; exit 1; }
  while IFS= read -r f; do bins+=("$f"); done < <(find "$tmp" -path '*.app/Contents/MacOS/*' -type f)
fi
[ ${#bins[@]} -gt 0 ] || { echo "::error::no app binary found under $dir"; exit 1; }
bad=0
checked=0
for b in "${bins[@]}"; do
  # Not every file under Contents/MacOS is a Mach-O binary; skip those, but require at least one.
  archs="$(lipo -archs "$b" 2>/dev/null)" || { echo "skip (not Mach-O): $b"; continue; }
  checked=$((checked + 1))
  echo "$b: $archs"
  [ "$archs" = "$want" ] || { echo "::error::$b is '$archs', expected '$want'"; bad=1; }
done
[ "$checked" -gt 0 ] || { echo "::error::no Mach-O binary found under $dir"; exit 1; }
exit "$bad"
