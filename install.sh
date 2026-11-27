#!/usr/bin/env bash
# Install (or uninstall) Optimus Manager Indicator for the current user.
#
# Usage:
#   ./install.sh              install the extension and the GPU helper (asks for sudo)
#   ./install.sh --no-system  install only the extension (no root needed)
#   ./install.sh --uninstall  remove the extension and the GPU helper
#
# The GPU helper lets the extension re-attach the NVIDIA GPU when GNOME Shell
# fails to open it at login, which otherwise leaves HDMI/DisplayPort ports
# wired to the NVIDIA GPU unusable until reboot.
set -euo pipefail

UUID="optimus-manager-indicator@andr3slelouch.github.com"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER_SRC="$SRC_DIR/system/optimus-manager-indicator-attach-gpu"
HELPER_DST="/usr/local/bin/optimus-manager-indicator-attach-gpu"
POLICY_SRC="$SRC_DIR/system/com.github.andr3slelouch.optimus-manager-indicator.policy"
POLICY_DST="/usr/share/polkit-1/actions/com.github.andr3slelouch.optimus-manager-indicator.policy"

die()  { echo "Error: $*" >&2; exit 1; }
warn() { echo "Warning: $*" >&2; }

command -v gnome-extensions >/dev/null || die "gnome-extensions not found. Is GNOME Shell installed?"

install_system=1
case "${1:-}" in
    "") ;;
    --no-system) install_system=0 ;;
    --uninstall)
        gnome-extensions disable "$UUID" 2>/dev/null || true
        gnome-extensions uninstall "$UUID" 2>/dev/null && echo "Uninstalled $UUID."
        if [[ -e "$HELPER_DST" || -e "$POLICY_DST" ]]; then
            echo "Removing the GPU helper (needs sudo)..."
            sudo rm -f "$HELPER_DST" "$POLICY_DST" && echo "Removed the GPU helper."
        fi
        exit 0 ;;
    *) die "unknown option '$1'. Usage: $0 [--no-system|--uninstall]" ;;
esac

# Check GNOME Shell version against metadata.json.
if command -v gnome-shell >/dev/null; then
    shell_major="$(gnome-shell --version | grep -oE '[0-9]+' | head -n1)"
    if ! grep -q "\"$shell_major\"" "$SRC_DIR/metadata.json"; then
        warn "GNOME Shell $shell_major is not listed in metadata.json; the extension may be marked out of date."
    fi
fi

# Check runtime dependencies.
if ! command -v optimus-manager >/dev/null && ! command -v envycontrol >/dev/null \
    && ! command -v prime-select >/dev/null; then
    warn "none of optimus-manager, envycontrol or prime-select found; GPU switching will be unavailable."
fi
command -v nvidia-smi >/dev/null || warn "nvidia-smi not found; GPU temperature will not be shown."

# Build the extension bundle (compiles the GSettings schema too).
build_dir="$(mktemp -d)"
trap 'rm -rf "$build_dir"' EXIT

gnome-extensions pack "$SRC_DIR" \
    --force \
    --out-dir="$build_dir" \
    --extra-source=prime.js \
    --extra-source=icons \
    --extra-source=locale \
    --extra-source=LICENSE

gnome-extensions install --force "$build_dir/$UUID.shell-extension.zip"
echo "Installed $UUID."

if (( install_system )); then
    echo "Installing the GPU helper and its polkit policy (needs sudo)..."
    sudo install -Dm755 -o root -g root "$HELPER_SRC" "$HELPER_DST"
    sudo install -Dm644 -o root -g root "$POLICY_SRC" "$POLICY_DST"
    echo "Installed $HELPER_DST and $POLICY_DST."
fi

# Enabling only works right away if the running shell already knows the extension.
if gnome-extensions enable "$UUID" 2>/dev/null; then
    echo "Enabled $UUID."
else
    echo "Run 'gnome-extensions enable $UUID' after logging back in."
fi

if [[ "${XDG_SESSION_TYPE:-}" == "wayland" ]]; then
    echo "Log out and back in to load the new version."
else
    echo "Press Alt+F2, type 'r' and hit Enter to restart GNOME Shell and load the new version."
fi
