import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class OptimusManagerPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;

        const page = new Adw.PreferencesPage();
        const backendGroup = new Adw.PreferencesGroup({title: _('GPU switching')});
        page.add(backendGroup);
        const backends = ['auto', 'optimus-manager', 'envycontrol', 'prime-select'];
        const labels = [_('Automatic'), 'optimus-manager', 'envycontrol', 'prime-select'];
        const backendRow = new Adw.ComboRow({
            title: _('Switching tool'),
            subtitle: _('Automatic tries optimus-manager, then envycontrol, then prime-select'),
            model: Gtk.StringList.new(labels),
        });
        backendRow.selected = Math.max(0, backends.indexOf(settings.get_string('backend')));
        backendRow.connect('notify::selected', () =>
            settings.set_string('backend', backends[backendRow.selected]));
        backendGroup.add(backendRow);

        const attachRow = new Adw.SwitchRow({
            title: _('Fix external monitors at login'),
            subtitle: _('Re-attach the NVIDIA GPU if GNOME Shell failed to open it, so HDMI/DisplayPort work without rebooting. Needs the helper installed by install.sh.'),
        });
        settings.bind('auto-attach-gpu', attachRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        backendGroup.add(attachRow);

        const group = new Adw.PreferencesGroup({
            title: _('Panel'),
            description: _('Changes apply immediately.'),
        });
        page.add(group);

        const locations = ['panel', 'quick-settings'];
        const locationRow = new Adw.ComboRow({
            title: _('Indicator location'),
            subtitle: _('Show it in the top bar, or as a tile in the Quick Settings menu'),
            model: Gtk.StringList.new([_('Top bar'), _('Quick Settings')]),
        });
        locationRow.selected = Math.max(0, locations.indexOf(settings.get_string('indicator-location')));
        locationRow.connect('notify::selected', () =>
            settings.set_string('indicator-location', locations[locationRow.selected]));
        group.add(locationRow);

        const rows = [
            ['forced-mode', _('Always show GPU stats'),
                _('Show stats even if no GPU switching tool is detected or the mode is unknown')],
            ['show-gpu-temperature', _('Show GPU Temperature'), null],
            ['show-gpu-utilization', _('Show GPU Utilization'), null],
            ['show-gpu-memory-utilization', _('Show GPU Memory Utilization'), null],
            ['dynamic-hybrid-icon', _('Dynamic icon in hybrid mode'),
                _('Show the NVIDIA icon only while the GPU is in use')],
        ];

        for (const [key, title, subtitle] of rows) {
            const row = new Adw.SwitchRow({title});
            if (subtitle)
                row.subtitle = subtitle;
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            group.add(row);
        }

        window.add(page);
    }
}
