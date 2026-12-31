#!/usr/bin/python3
"""Provide org.kde.StatusNotifierWatcher on the session bus.

Chromium looks for this service when it creates a tray icon, so start the
watcher before the app, and wait for the line "ready" on stdout. The watcher
doesn't draw anything. Its RegisteredStatusNotifierItems property lists each icon
as the bus name followed by the object path, such as ":1.42/StatusNotifierItem".
The list keeps the entries of icons that are gone.

Needs the packages python3-dbus and python3-gi.
"""

import sys

import dbus
import dbus.mainloop.glib
import dbus.service
from gi.repository import GLib

NAME = 'org.kde.StatusNotifierWatcher'
PATH = '/StatusNotifierWatcher'


class Watcher(dbus.service.Object):
    def __init__(self, bus):
        super().__init__(bus, PATH)
        self.items = []

    @dbus.service.method(NAME, in_signature='s', sender_keyword='sender')
    def RegisterStatusNotifierItem(self, service, sender=None):
        # Apps pass a bus name, an object path, or both joined together.
        if service.startswith('/'):
            item = sender + service
        elif '/' in service:
            item = str(service)
        else:
            item = service + '/StatusNotifierItem'
        if item not in self.items:
            self.items.append(item)

    @dbus.service.method(dbus.PROPERTIES_IFACE, in_signature='ss', out_signature='v')
    def Get(self, interface, name):
        return self.GetAll(interface)[name]

    @dbus.service.method(dbus.PROPERTIES_IFACE, in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface):
        return {
            # Chromium doesn't register its icon unless this is true.
            'IsStatusNotifierHostRegistered': True,
            'ProtocolVersion': dbus.Int32(0),
            'RegisteredStatusNotifierItems': dbus.Array(self.items, signature='s'),
        }


def main():
    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    try:
        name = dbus.service.BusName(NAME, bus, do_not_queue=True)
    except dbus.exceptions.NameExistsException:
        sys.exit(f'{NAME} already has an owner')
    watcher = Watcher(bus)
    print('ready', flush=True)
    GLib.MainLoop().run()
    # The bus name and the object must stay referenced while the loop runs.
    del name, watcher


if __name__ == '__main__':
    main()
