# Folder Notification Control for Thunderbird

Choose which mail folders trigger Thunderbird's native notifications, sounds and badge counter.

Folder Notification Control is a MailExtension for Thunderbird 162.x. Select individual folders in the add-on's options to control native unread counts and new-mail alerts. It uses Thunderbird's notification services and retains its native operating-system badge integration.

## Install

1. Download the generic XPI from the latest GitHub release.
2. In Thunderbird, open Add-ons and Themes, choose the gear menu and Install Add-on From File.
3. Accept the Experiment API permission prompt, open the add-on's options, select your folders and save.
4. Set Thunderbird's native alert and sound preferences to your liking. Use unread-message mode (`mail.biff.use_new_count_in_badge=false`).

The generic package starts with an empty folder selection. Enable the native application badge if desired. For IMAP folders, make sure the folders are synchronized and checked for new messages.

## Uninstall

Disable or remove the add-on in Add-ons and Themes. It restores the native notification and badge behavior. The saved folder selection can optionally be cleared by resetting `extensions.folder-notification-control.selectedFolders` in Thunderbird's Config Editor.

## Build and test

```sh
python3 build.py
bash tests/run.sh
bash tests/integration/run.sh
```

`config/default.json` is the generic preset. An example preset for development is available in `config/example-work.json`; use `python3 build.py --config config/example-work.json` to build with it.

The tests use Thunderbird's installed native JavaScript modules and require Node.js and Python 3. Set `TB_OMNI` to the path to `omni.ja` and `TB_BINARY` to the executable if using a different installation. Integration additionally requires D-Bus, PyGObject and Gio and uses an isolated offline profile with synthetic messages.

## Compatibility and limitations

- The add-on requires Thunderbird 162.x because Experiment APIs depend on internal services. Full Thunderbird access is requested by the Experiment API.
- Folder selections are exact; selecting a parent does not automatically include its children. Special and virtual folders are excluded.
- IMAP synchronization follows Thunderbird's normal schedule. Ubuntu Dock can display a pending GNOME notification count when Thunderbird's own count is zero.
- The add-on is designed for use with Thunderbird's native notifications. Other add-ons that manipulate the same native services may conflict.
- The automated tests cover native counting, selection, the notification pipeline, persistence and disable/re-enable behavior. Visual, audible and live IMAP acceptance checks should be performed for each installation.
