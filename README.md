# Optimus Manager Indicator

<img src="./example.png" alt="Optimus Manager Indicator" width="250" align="right" />

GNOME Shell extension to Intel/Hybrid/NVIDIA GPU switch and show GPU status only for Arch Based distributions using Optimus Manager


[<img src="https://raw.githubusercontent.com/andyholmes/gnome-shell-extensions-badge/master/get-it-on-ego.svg?sanitize=true" height="100">](https://extensions.gnome.org/extension/2908/optimus-manager-indicator/)

## Install

1. Open [Optimus Manager Indicator] on GNOME Shell Extensions site.
2. Click slider to install extension.

[Optimus Manager Indicator]: https://extensions.gnome.org/extension/2908/optimus-manager-indicator/

### Manual install (from source)

```bash
git clone https://github.com/andr3slelouch/Optimus-Manager-Indicator.git
cd Optimus-Manager-Indicator
./install.sh
```

Then log out and back in (Wayland) or restart GNOME Shell with Alt+F2 → `r` (X11).
To remove it: `./install.sh --uninstall`.

Note: The GPU mode activated doesn't show up in the options, by example: When you turn on the PC you are gonna be in Intel mode so Intel option is not gonna be shown.

### Porting to Gnome 46

- [x] Porting the extension.js to Gnome 46 (Al least the main part)
- [ ] Porting the prefs.hs to Gnome 46
- [ ] Solve memory leaks when deactivate the extension
