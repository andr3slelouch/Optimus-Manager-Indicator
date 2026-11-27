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

/**
 * Panel indicator.
 */
const OptimusManagerIndicator = GObject.registerClass(
class OptimusManagerIndicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.0, 'OptimusManagerIndicator');
        this._ext = ext;
        this._settings = ext.getSettings();
        this._cancellable = new Gio.Cancellable();
        this._timeoutId = 0;
        this._busy = false;
        this._tool = null;
        this._mode = '';

        this._box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        this.add_child(this._box);

        this._statusIcon = new St.Icon({style_class: 'system-status-icon'});
        this._tempLabel = this._makeLabel();
        this._utilIcon = this._makeIcon('card-symbolic.svg');
        this._utilLabel = this._makeLabel();
        this._memIcon = this._makeIcon('ram-symbolic.svg');
        this._memLabel = this._makeLabel();
        [this._statusIcon, this._tempLabel, this._utilIcon, this._utilLabel,
            this._memIcon, this._memLabel].forEach(a => this._box.add_child(a));

        this._setIcon('nvidia');
        this._buildMenu();

        this._settingsId = this._settings.connect('changed', (_s, key) => {
            if (key === 'backend')
                this._init_async().catch(logError);
            else
                this._applySettings();
        });
        this._applySettings();

        this._init_async().catch(logError);
    }

    async _init_async() {
        const {tool, mode} = await detectBackend(this._settings.get_string('backend'), this._cancellable);
        if (this._cancellable.is_cancelled())
            return;
        this._tool = tool;
        this._mode = mode;
        if (mode)
            this._setIcon(mode);
        this._updateMenu();
        this._applySettings();
    }

    _makeLabel() {
        return new St.Label({
            y_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            text: '',
            style: 'padding: 0 2px;',
        });
    }

    _makeIcon(file) {
        return new St.Icon({
            style_class: 'system-status-icon',
            gicon: Gio.icon_new_for_string(`${this._ext.path}/icons/${file}`),
        });
    }

    _setIcon(mode) {
        this._statusIcon.gicon = Gio.icon_new_for_string(
            `${this._ext.path}/icons/primeindicator${mode}symbolic.svg`);
    }

    _buildMenu() {
        const item = (label, icon, cb) => {
            const it = new PopupMenu.PopupImageMenuItem(label,
                Gio.icon_new_for_string(`${this._ext.path}/icons/${icon}`));
            it.connect('activate', cb);
            this.menu.addMenuItem(it);
            return it;
        };

        this._nvidiaSettingsItem = item(_('NVIDIA Settings'), 'primeindicatornvidiasymbolic.svg', () => {
            try {
                Gio.Subprocess.new(['nvidia-settings'], Gio.SubprocessFlags.NONE);
            } catch (e) {
                Main.notifyError(_('Optimus Manager Indicator'), e.message);
            }
        });
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const open = mode => () => new OptimusManagerDialog(this._tool, mode).open(global.get_current_time());
        this._switchItems = {
            intel: item(_('Switch to INTEL'), 'primeindicatorintelsymbolic.svg', open('intel')),
            hybrid: item(_('Switch to HYBRID'), 'primeindicatorhybridsymbolic.svg', open('hybrid')),
            nvidia: item(_('Switch to NVIDIA'), 'primeindicatornvidiasymbolic.svg', open('nvidia')),
        };
        this._updateMenu();
    }

    _updateMenu() {
        this._nvidiaSettingsItem.visible =
            this._mode !== 'intel' && !!GLib.find_program_in_path('nvidia-settings');
        for (const [mode, it] of Object.entries(this._switchItems))
            it.visible = !!this._tool && mode !== this._mode;
    }

    _applySettings() {
        const s = this._settings;
        // Monitoring only makes sense when the NVIDIA GPU is powered, unless forced.
        const monitor = s.get_boolean('forced-mode') || (this._mode !== 'intel' && this._mode !== '');

        this._tempLabel.visible = monitor && s.get_boolean('show-gpu-temperature');
        this._utilIcon.visible = this._utilLabel.visible = monitor && s.get_boolean('show-gpu-utilization');
        this._memIcon.visible = this._memLabel.visible = monitor && s.get_boolean('show-gpu-memory-utilization');

        if (this._mode && !(this._mode === 'hybrid' && s.get_boolean('dynamic-hybrid-icon')))
            this._setIcon(this._mode);

        const needPolling = this._tempLabel.visible || this._utilLabel.visible ||
            this._memLabel.visible || (this._mode === 'hybrid' && s.get_boolean('dynamic-hybrid-icon'));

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

            this._tempLabel.text = ok(temp) ? `${temp}°C` : '--';
            this._utilLabel.text = ok(util) ? `${util}%` : '--';
            this._memLabel.text = ok(mem) ? `${mem}%` : '--';

            if (this._mode === 'hybrid' && this._settings.get_boolean('dynamic-hybrid-icon'))
                this._setIcon(util === '0' && mem === '0' ? 'intel' : 'nvidia');
        } finally {
            this._busy = false;
        }
    }

    destroy() {
        this._cancellable.cancel();
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        if (this._settingsId) {
            this._settings.disconnect(this._settingsId);
            this._settingsId = 0;
        }
        this._settings = null;
        super.destroy();
    }
});

export default class OptimusManagerExtension extends Extension {
    enable() {
        this._indicator = new OptimusManagerIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
