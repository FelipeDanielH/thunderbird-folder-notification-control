# Folder Notification Control

**Choose which mail folders trigger Thunderbird's native notifications, sounds and unread badge.**

[![Download XPI](https://img.shields.io/badge/Download-XPI-2563eb?style=for-the-badge)](https://github.com/FelipeDanielH/thunderbird-folder-notification-control/releases/latest) [![Thunderbird](https://img.shields.io/badge/Thunderbird-162.x-334155?style=for-the-badge)](https://www.thunderbird.net/)

## Why use it?

If you manage personal and work email in Thunderbird, you may want alerts only for important folders. Select the folders you care about and let Thunderbird handle the rest using its own notification settings.

![Example showing three unread work messages contributing to the badge while five Inbox messages are excluded](docs/how-it-works.svg)

- **Badge:** count unread messages only in selected folders, without double-counting copies.
- **Notifications and sounds:** receive native new-mail alerts for selected folders.
- **Folder selection:** customize your list in the add-on options. Your choices persist across restarts.

## Getting started

1. [Download the latest `.xpi` file](https://github.com/FelipeDanielH/thunderbird-folder-notification-control/releases/latest).
2. In Thunderbird, open **Add-ons and Themes**, click the gear, and choose **Install Add-on From File**.
3. Accept the Experiment API permission prompt, open the add-on options, select your folders, and save.
4. Enable Thunderbird's native alerts, sounds and application badge as desired. Make sure your badge uses unread-message mode (`mail.biff.use_new_count_in_badge=false`).

The initial folder selection is empty. For IMAP folders, enable synchronization and new-mail checks for the folders you select.

## What to know

- Designed for **Thunderbird 162.x**. It uses internal notification services and requires Experiment API permissions.
- Selecting a parent folder does not select its children. Special and virtual folders are excluded.
- IMAP updates follow Thunderbird's normal synchronization schedule.
- Ubuntu Dock can display a pending GNOME notification count when Thunderbird's native unread count is zero.
- Other extensions that manipulate the same native services may conflict.

To uninstall, disable or remove the add-on in **Add-ons and Themes**. Thunderbird's original notification behavior is restored. Optionally reset `extensions.folder-notification-control.selectedFolders` to clear the saved selection.

## Development

```sh
python3 build.py
bash tests/run.sh
bash tests/integration/run.sh
```

The default build produces a generic XPI. Use `--config config/example-work.json` for a sample preset.

Tests require Node.js, Python 3 and the installed Thunderbird modules. Integration tests use an isolated offline profile with synthetic messages and require D-Bus, PyGObject and Gio. Override the installed paths using `TB_OMNI` and `TB_BINARY` when needed.
