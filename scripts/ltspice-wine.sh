#!/bin/sh
# Portable Linux LTspice-over-Wine wrapper for SpiceHappy regression & CI.
# Usage:
#   SPICEHAPPY_LTSPICE=./scripts/ltspice-wine.sh npm run bench:native -- --ref=ltspice
#   sh scripts/ltspice-wine.sh --check
set -eu

export WINEPREFIX="${WINEPREFIX:-$HOME/.local/wineprefix}"
export WINEDEBUG="${WINEDEBUG:--all}"

# Auto-detect LTspice.exe
find_ltspice() {
  if [ -n "${LTSPICE_EXE:-}" ] && [ -f "$LTSPICE_EXE" ]; then
    printf '%s\n' "$LTSPICE_EXE"
    return 0
  fi
  for p in \
    "$HOME/.local/ltspice/app/LTspice.exe" \
    "$WINEPREFIX/drive_c/Program Files/ADI/LTspice/LTspice.exe" \
    "$WINEPREFIX/drive_c/Program Files/LTC/LTspiceXVII/XVIIx64.exe" \
    "$WINEPREFIX/drive_c/users/${USER:-root}/AppData/Local/Programs/ADI/LTspice/LTspice.exe"
  do
    if [ -f "$p" ]; then
      printf '%s\n' "$p"
      return 0
    fi
  done
  return 1
}

LTSPICE_BIN="$(find_ltspice || true)"

if [ "${1:-}" = "--check" ]; then
  echo "wine:       $(command -v wine || echo MISSING)"
  echo "Xvfb:       $(command -v Xvfb || echo MISSING)"
  echo "WINEPREFIX: $WINEPREFIX"
  if [ -n "$LTSPICE_BIN" ]; then
    echo "LTspice:    $LTSPICE_BIN (OK)"
    exit 0
  else
    echo "LTspice:    NOT FOUND (set LTSPICE_EXE=/path/to/LTspice.exe)"
    exit 1
  fi
fi

if [ -z "$LTSPICE_BIN" ]; then
  echo "ltspice-wine: LTspice.exe not found (set LTSPICE_EXE)" >&2
  exit 127
fi

# Start headless Xvfb :99 if DISPLAY is unset
if [ -z "${DISPLAY:-}" ]; then
  export DISPLAY=:99
  if [ ! -e /tmp/.X99-lock ]; then
    if command -v Xvfb >/dev/null 2>&1; then
      Xvfb :99 -screen 0 1024x768x16 >/dev/null 2>&1 &
      sleep 0.3
    fi
  fi
fi

# Translate POSIX file arguments to Wine Z:\ paths, strip -Run
# Build arguments safely in POSIX sh using set --
first=1
for arg in "$@"; do
  if [ "$first" = 1 ]; then
    set --
    first=0
  fi
  case "$arg" in
    -Run|-run) continue ;;
    -*) set -- "$@" "$arg" ;;
    *)
      if [ -e "$arg" ]; then
        abs="$(cd "$(dirname "$arg")" && pwd)/$(basename "$arg")"
        winpath="Z:$(printf '%s' "$abs" | tr '/' '\\')"
        set -- "$@" "$winpath"
      else
        set -- "$@" "$arg"
      fi
      ;;
  esac
done

exec wine "$LTSPICE_BIN" "$@"
