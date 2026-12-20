"""Own Unity's well-known name on the private test bus and record its signals."""
import json
import time
from gi.repository import Gio, GLib

bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
result = bus.call_sync(
    'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
    'RequestName', GLib.Variant('(su)', ('com.canonical.Unity', 0)),
    GLib.VariantType.new('(u)'), Gio.DBusCallFlags.NONE, 5000, None,
)
assert result.unpack() == (1,), "Private test bus name unavailable"


def on_signal(_connection, sender, path, interface, signal, parameters):
    application, properties = parameters.unpack()
    if application == 'application://thunderbird_thunderbird.desktop':
        print(json.dumps({
            'time': time.time_ns() // 1_000_000,
            'sender': sender, 'path': path, 'interface': interface,
            'member': signal, 'application': application,
            'properties': properties,
        }), flush=True)


bus.signal_subscribe(
    None, 'com.canonical.Unity.LauncherEntry', 'Update', None, None,
    Gio.DBusSignalFlags.NONE, on_signal,
)
print('READY', flush=True)
GLib.MainLoop().run()
