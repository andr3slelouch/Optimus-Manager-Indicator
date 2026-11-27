import Adw from 'gi://Adw';
import Gio from 'gi://Gio';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class OptimusManagerPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;

        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup({
            title: _('Panel'),
            description: _('Changes apply immediately.'),
        });
        page.add(group);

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
