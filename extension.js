/**
 * Optimus Manager Indicator for GNOME Shell
 * Copyright (C) 2020 Andrés Andrade <https://github.com/andr3slelouch>
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 **/

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

const REFRESH_SECONDS = 2;

/**
 * Run a command asynchronously and resolve with its trimmed stdout.
 * Resolves with "" if the command is missing or fails.
 */
function run(argv, cancellable = null) {
    return new Promise(resolve => {
        let proc;
        try {
            proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            resolve('');
            return;
        }
        proc.communicate_utf8_async(null, cancellable, (p, res) => {
            try {
                const [, stdout] = p.communicate_utf8_finish(res);
                resolve(p.get_successful() ? (stdout ?? '').trim() : '');
            } catch (e) {
                resolve('');
            }
        });
    });
}

/**
 * Detect which GPU switching tool is installed and the current mode.
 * Returns {tool, mode} where mode is intel|hybrid|nvidia|"" (unknown).
 */
const BACKENDS = {
    'optimus-manager': async c => {
        const out = await run(['optimus-manager', '--print-mode'], c);
        return out.match(/Current GPU mode\s*:\s*(\S+)/i)?.[1] ?? '';
    },
    'envycontrol': async c => (await run(['envycontrol', '--query'], c)).split('\n').pop() ?? '',
    'prime-select': c => run(['prime-select', 'query'], c),
};

/**
 * @param {string} preferred "auto" or a key of BACKENDS
 */
async function detectBackend(preferred, cancellable) {
    const normalize = m => ({
        integrated: 'intel',
        intel: 'intel',
        'on-demand': 'hybrid',
        hybrid: 'hybrid',
        nvidia: 'nvidia',
    })[m.toLowerCase()] ?? '';

    const order = preferred in BACKENDS ? [preferred] : Object.keys(BACKENDS);
    for (const tool of order) {
        if (!GLib.find_program_in_path(tool))
            continue;
        return {tool, mode: normalize(await BACKENDS[tool](cancellable))};
    }
    return {tool: null, mode: ''};
}

function switchCommand(tool, mode) {
    switch (tool) {
    case 'optimus-manager':
        return ['optimus-manager', '--no-confirm', '--switch', mode];
    case 'envycontrol':
        return ['pkexec', 'envycontrol', '-s', mode === 'intel' ? 'integrated' : mode];
    case 'prime-select':
        return ['pkexec', 'prime-select', mode === 'hybrid' ? 'on-demand' : mode];
    default:
        return null;
    }
}

/**
 * Confirmation dialog for switching GPU mode.
 */
const OptimusManagerDialog = GObject.registerClass(
class OptimusManagerDialog extends ModalDialog.ModalDialog {
    _init(tool, mode) {
        super._init({styleClass: 'extension-dialog'});
        this._tool = tool;
        this._mode = mode;

        const needsReboot = tool !== 'optimus-manager';
        const content = new ModalDialog.MessageDialogContent({
            title: needsReboot
                ? _('Switch to %s? A reboot is required to apply it.').replace('%s', mode.toUpperCase())
                : _('Restart X server to switch on %s?').replace('%s', mode.toUpperCase()),
        });
        this.contentLayout.add_child(content);

        this.setButtons([
            {label: _('No'), action: () => this.close(), key: Clutter.KEY_Escape},
            {label: _('Yes'), action: () => this._switch(), default: true},
        ]);
    }

    async _switch() {
        this.close();
        const argv = switchCommand(this._tool, this._mode);
        if (!argv)
            return;
        try {
            // optimus-manager: run prime-offload first and wait for it, as before.
            if (this._tool === 'optimus-manager' && GLib.find_program_in_path('prime-offload'))
                await run(['prime-offload']);
            const proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDERR_PIPE);
            const [, , stderr] = await new Promise((resolve, reject) =>
                proc.communicate_utf8_async(null, null, (p, res) => {
                    try {
                        resolve(p.communicate_utf8_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                }));
            if (!proc.get_successful())
                throw new Error(stderr?.trim() || _('Switching failed'));
            if (this._tool !== 'optimus-manager')
                Main.notify(_('Optimus Manager Indicator'),
                    _('Switched to %s. Reboot to apply.').replace('%s', this._mode.toUpperCase()));
        } catch (e) {
            Main.notifyError(_('Optimus Manager Indicator'), e.message);
        }
    }
});

const ATTACH_HELPER = '/usr/local/bin/optimus-manager-indicator-attach-gpu';
const ATTACH_DELAY_SECONDS = 5;
const ATTACH_MAX_TRIES = 4;

function readFile(path) {
    try {
        const [, bytes] = GLib.file_get_contents(path);
        return new TextDecoder().decode(bytes).trim();
    } catch (e) {
        return '';
    }
}

function listDir(path) {
    const names = [];
    try {
        const en = Gio.File.new_for_path(path).enumerate_children(
            'standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let info;
        while ((info = en.next_file(null)))
            names.push(info.get_name());
        en.close(null);
    } catch (e) {}
    return names;
}

/** /dev/dri/cardN paths of NVIDIA GPUs that have display outputs. */
function nvidiaDisplayCards() {
    const all = listDir('/sys/class/drm');
    return all
        .filter(n => /^card\d+$/.test(n))
        .filter(n => readFile(`/sys/class/drm/${n}/device/vendor`) === '0x10de')
        .filter(n => all.some(c => c.startsWith(`${n}-`)))
        .map(n => `/dev/dri/${n}`);
}

/**
 * Whether GNOME Shell (the process we run in) has the device open.
 * Mutter keeps an fd open for every GPU it manages.
 */
function shellHoldsDevice(devPath) {
    return listDir('/proc/self/fd').some(fd => {
        try {
            return GLib.file_read_link(`/proc/self/fd/${fd}`) === devPath;
        } catch (e) {
            return false;
        }
    });
}

/**
 * GPU logic shared by both views: backend detection, stats polling, the
 * NVIDIA re-attach workaround and the menu actions. Views receive a state
 * object through onChanged and supply the PopupMenu to fill.
 */
class GpuController {
    constructor(ext) {
        this._ext = ext;
        this._settings = ext.getSettings();
        this._cancellable = new Gio.Cancellable();
        this._timeoutId = 0;
        this._attachId = 0;
        this._attachTries = 0;
        this._busy = false;
        this._tool = null;
        this._items = null;
        this.onChanged = null;
        this.state = {
            mode: '', icon: 'nvidia',
            showTemp: false, showUtil: false, showMem: false,
            temp: '', util: '', mem: '',
        };

        this._settingsId = this._settings.connect('changed', (_s, key) => {
            if (key === 'backend')
                this._detect().catch(logError);
            else if (key !== 'auto-attach-gpu' && key !== 'indicator-location')
                this._applySettings();
        });
        this._applySettings();
        this._detect().catch(logError);

        if (this._settings.get_boolean('auto-attach-gpu'))
            this._scheduleAttachCheck();
    }

    iconFor(mode) {
        return Gio.icon_new_for_string(`${this._ext.path}/icons/primeindicator${mode}symbolic.svg`);
    }

    fileIcon(file) {
        return Gio.icon_new_for_string(`${this._ext.path}/icons/${file}`);
    }

    _notify() {
        this.onChanged?.(this.state);
    }

    async _detect() {
        const {tool, mode} = await detectBackend(this._settings.get_string('backend'), this._cancellable);
        if (this._cancellable.is_cancelled())
            return;
        this._tool = tool;
        this.state.mode = mode;
        this._updateMenu();
        this._applySettings();
    }

    /* --- Menu --- */

    /** Fill a view's PopupMenu with the GPU actions. Replaces any previous menu. */
    buildMenu(menu) {
        const item = (label, gicon, cb) => {
            const it = new PopupMenu.PopupImageMenuItem(label, gicon);
            it.connect('activate', cb);
            menu.addMenuItem(it);
            return it;
        };

        const items = {};
        items.nvidiaSettings = item(_('NVIDIA Settings'), this.iconFor('nvidia'), () => {
            try {
                Gio.Subprocess.new(['nvidia-settings'], Gio.SubprocessFlags.NONE);
            } catch (e) {
                Main.notifyError(_('Optimus Manager Indicator'), e.message);
            }
        });
        items.detectMonitors = item(_('Detect External Monitors'), this.fileIcon('card-symbolic.svg'), () => {
            if (this._missingCards().length === 0) {
                Main.notify(_('Optimus Manager Indicator'),
                    _('The NVIDIA GPU outputs are already active. Plugged-in monitors should be detected automatically.'));
                return;
            }
            this._attachGpu(true).catch(logError);
        });
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const open = mode => () => new OptimusManagerDialog(this._tool, mode).open(global.get_current_time());
        items.switches = {
            intel: item(_('Switch to INTEL'), this.iconFor('intel'), open('intel')),
            hybrid: item(_('Switch to HYBRID'), this.iconFor('hybrid'), open('hybrid')),
            nvidia: item(_('Switch to NVIDIA'), this.iconFor('nvidia'), open('nvidia')),
        };

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        item(_('Settings'), Gio.ThemedIcon.new('preferences-system-symbolic'),
            () => this._ext.openPreferences());

        this._items = items;
        this._updateMenu();
    }

    /** Called by a view before its menu is destroyed. */
    releaseMenu() {
        this._items = null;
    }

    _updateMenu() {
        if (!this._items)
            return;
        const mode = this.state.mode;
        this._items.detectMonitors.visible = nvidiaDisplayCards().length > 0;
        this._items.nvidiaSettings.visible =
            mode !== 'intel' && !!GLib.find_program_in_path('nvidia-settings');
        for (const [m, it] of Object.entries(this._items.switches))
            it.visible = !!this._tool && m !== mode;
    }

    /* --- Stats --- */

    _applySettings() {
        const s = this._settings;
        const st = this.state;
        // Monitoring only makes sense when the NVIDIA GPU is powered, unless forced.
        const monitor = s.get_boolean('forced-mode') || (st.mode !== 'intel' && st.mode !== '');
        const dynamic = st.mode === 'hybrid' && s.get_boolean('dynamic-hybrid-icon');

        st.showTemp = monitor && s.get_boolean('show-gpu-temperature');
        st.showUtil = monitor && s.get_boolean('show-gpu-utilization');
        st.showMem = monitor && s.get_boolean('show-gpu-memory-utilization');
        if (st.mode && !dynamic)
            st.icon = st.mode;

        const needPolling = st.showTemp || st.showUtil || st.showMem || dynamic;
        if (needPolling && !this._timeoutId) {
            this._refresh();
            this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, REFRESH_SECONDS, () => {
                this._refresh();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!needPolling && this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        this._notify();
    }

    async _refresh() {
        if (this._busy)
            return;
        this._busy = true;
        try {
            const out = await run(['nvidia-smi',
                '--query-gpu=temperature.gpu,utilization.gpu,utilization.memory',
                '--format=csv,noheader,nounits'], this._cancellable);
            if (this._cancellable.is_cancelled())
                return;

            const [temp, util, mem] = (out.split('\n')[0] ?? '').split(',').map(v => v.trim());
            const ok = v => v && /^\d+(\.\d+)?$/.test(v);
            const st = this.state;
            st.temp = ok(temp) ? `${temp}°C` : '--';
            st.util = ok(util) ? `${util}%` : '--';
            st.mem = ok(mem) ? `${mem}%` : '--';

            if (st.mode === 'hybrid' && this._settings.get_boolean('dynamic-hybrid-icon'))
                st.icon = util === '0' && mem === '0' ? 'intel' : 'nvidia';
            this._notify();
        } finally {
            this._busy = false;
        }
    }

    /* --- NVIDIA re-attach workaround --- */

    /** Cards the NVIDIA driver exposes but GNOME Shell failed to open. */
    _missingCards() {
        return nvidiaDisplayCards().filter(c => !shellHoldsDevice(c));
    }

    _scheduleAttachCheck() {
        this._attachId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, ATTACH_DELAY_SECONDS, () => {
            this._attachId = 0;
            if (this._missingCards().length === 0)
                return GLib.SOURCE_REMOVE;
            if (this._attachTries > 0)
                console.warn(`[${this._ext.uuid}] NVIDIA GPU still not attached, retrying`);
            if (this._attachTries++ >= ATTACH_MAX_TRIES) {
                Main.notify(_('Optimus Manager Indicator'),
                    _('Could not attach the NVIDIA GPU. External monitors may not work until reboot.'));
                return GLib.SOURCE_REMOVE;
            }
            if (!GLib.file_test(ATTACH_HELPER, GLib.FileTest.IS_EXECUTABLE))
                return GLib.SOURCE_REMOVE;
            this._attachGpu(false).then(() => {
                if (!this._cancellable.is_cancelled())
                    this._scheduleAttachCheck();
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Ask the root helper to re-announce the NVIDIA card so GNOME Shell adds it.
     * @param {boolean} interactive - report problems to the user
     */
    async _attachGpu(interactive) {
        if (!GLib.file_test(ATTACH_HELPER, GLib.FileTest.IS_EXECUTABLE)) {
            if (interactive)
                Main.notifyError(_('Optimus Manager Indicator'),
                    _('The GPU helper is not installed. Run ./install.sh from the extension source to install it.'));
            return;
        }
        console.log(`[${this._ext.uuid}] re-attaching NVIDIA GPU: ${this._missingCards().join(', ')}`);
        await run(['pkexec', ATTACH_HELPER], this._cancellable);
    }

    destroy() {
        this._cancellable.cancel();
        for (const id of [this._timeoutId, this._attachId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._timeoutId = this._attachId = 0;
        this._settings.disconnect(this._settingsId);
        this._settings = null;
        this._items = null;
        this.onChanged = null;
    }
}

const MODE_NAMES = {intel: 'Intel', hybrid: 'Hybrid', nvidia: 'NVIDIA'};

/** Text like "41°C · 3% · 10%" built from the enabled stats. */
function statsText(st) {
    return [st.showTemp && st.temp, st.showUtil && st.util, st.showMem && st.mem]
        .filter(Boolean).join(' · ');
}

/**
 * Top bar view: icon plus stats labels, with the menu as a dropdown.
 */
const PanelView = GObject.registerClass(
class PanelView extends PanelMenu.Button {
    _init(ctrl) {
        super._init(0.0, 'OptimusManagerIndicator');
        this._ctrl = ctrl;

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        this.add_child(box);

        const label = () => new St.Label({
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'padding: 0 2px;',
        });
        const icon = file => new St.Icon({style_class: 'system-status-icon', gicon: ctrl.fileIcon(file)});

        this._statusIcon = new St.Icon({style_class: 'system-status-icon'});
        this._tempLabel = label();
        this._utilIcon = icon('card-symbolic.svg');
        this._utilLabel = label();
        this._memIcon = icon('ram-symbolic.svg');
        this._memLabel = label();
        [this._statusIcon, this._tempLabel, this._utilIcon, this._utilLabel,
            this._memIcon, this._memLabel].forEach(a => box.add_child(a));

        ctrl.buildMenu(this.menu);
        ctrl.onChanged = st => this._update(st);
        this._update(ctrl.state);
    }

    _update(st) {
        this._statusIcon.gicon = this._ctrl.iconFor(st.icon);
        this._tempLabel.visible = st.showTemp;
        this._utilIcon.visible = this._utilLabel.visible = st.showUtil;
        this._memIcon.visible = this._memLabel.visible = st.showMem;
        this._tempLabel.text = st.temp;
        this._utilLabel.text = st.util;
        this._memLabel.text = st.mem;
    }

    destroy() {
        this._ctrl.onChanged = null;
        this._ctrl.releaseMenu();
        super.destroy();
    }
});

/**
 * Quick Settings tile: shows the mode and stats; clicking it opens the menu.
 */
const GpuToggle = GObject.registerClass(
class GpuToggle extends QuickSettings.QuickMenuToggle {
    _init(ctrl) {
        super._init({title: _('GPU'), toggleMode: false});
        this._ctrl = ctrl;
        this.connect('clicked', () => this.menu.open());
        ctrl.buildMenu(this.menu);
    }

    update(st) {
        const gicon = this._ctrl.iconFor(st.icon);
        const mode = MODE_NAMES[st.mode] ?? _('Unknown');
        const stats = statsText(st);
        this.gicon = gicon;
        this.title = `${_('GPU')}: ${mode}`;
        this.subtitle = stats || null;
        this.checked = st.mode === 'nvidia' || st.icon === 'nvidia';
        this.menu.setHeader(gicon, `${_('GPU')}: ${mode}`, stats || null);
    }

    destroy() {
        this._ctrl.releaseMenu();
        super.destroy();
    }
});

const QuickSettingsView = GObject.registerClass(
class QuickSettingsView extends QuickSettings.SystemIndicator {
    _init(ctrl) {
        super._init();
        this._ctrl = ctrl;
        this._toggle = new GpuToggle(ctrl);
        this.quickSettingsItems.push(this._toggle);
        ctrl.onChanged = st => this._toggle.update(st);
        this._toggle.update(ctrl.state);
    }

    destroy() {
        this._ctrl.onChanged = null;
        this.quickSettingsItems.forEach(i => i.destroy());
        this.quickSettingsItems = [];
        super.destroy();
    }
});

export default class OptimusManagerExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._ctrl = new GpuController(this);
        this._locationId = this._settings.connect('changed::indicator-location',
            () => this._createView());
        this._createView();
    }

    _createView() {
        this._view?.destroy();
        if (this._settings.get_string('indicator-location') === 'quick-settings') {
            this._view = new QuickSettingsView(this._ctrl);
            Main.panel.statusArea.quickSettings.addExternalIndicator(this._view);
        } else {
            this._view = new PanelView(this._ctrl);
            Main.panel.addToStatusArea(this.uuid, this._view);
        }
    }

    disable() {
        this._settings.disconnect(this._locationId);
        this._view?.destroy();
        this._view = null;
        this._ctrl?.destroy();
        this._ctrl = null;
        this._settings = null;
    }
}
