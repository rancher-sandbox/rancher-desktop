#!/usr/bin/python3
"""Read or click Rancher Desktop's tray menu with D-Bus calls.

Usage: linux-client.py menu | click LABEL

menu prints "true<TAB>label" for each enabled item and "false<TAB>label" for each
disabled one. It doesn't print anything if there is no tray icon.

Needs linux-watcher.py on the same session bus.
"""

import sys

import dbus

ITEM = 'org.kde.StatusNotifierItem'
WATCHER = 'org.kde.StatusNotifierWatcher'
MENU = 'com.canonical.dbusmenu'

# The errors that D-Bus returns when an icon no longer exists. NoReply isn't one of
# them, because D-Bus also returns it when the app hangs.
GONE = {f'org.freedesktop.DBus.Error.{name}' for name in ('UnknownObject', 'UnknownMethod', 'ServiceUnknown')}


def get_property(bus, service, path, interface, name):
    # Chromium's objects don't support introspection.
    proxy = bus.get_object(service, path, introspect=False)
    return proxy.Get(interface, name, dbus_interface=dbus.PROPERTIES_IFACE)


def find_icon(bus):
    """Return the bus name and object path of the icon, or None."""
    items = get_property(bus, WATCHER, '/StatusNotifierWatcher', WATCHER, 'RegisteredStatusNotifierItems')
    # The newest entry is the last one. The watcher also lists icons that are gone.
    for item in reversed(items):
        service, _, path = item.partition('/')
        try:
            # ToolTip is (icon name, icon pixmaps, title, subtitle).
            title = get_property(bus, service, '/' + path, ITEM, 'ToolTip')[2]
        except dbus.exceptions.DBusException as error:
            if error.get_dbus_name() not in GONE:
                raise
            continue
        if title == 'Rancher Desktop':
            return service, '/' + path
    return None


def main():
    command = sys.argv[1]
    bus = dbus.SessionBus()
    icon = find_icon(bus)
    if icon is None:
        sys.exit(0 if command == 'menu' else 'the app does not have a tray icon')

    service, path = icon
    menu_path = get_property(bus, service, path, ITEM, 'Menu')
    menu = dbus.Interface(bus.get_object(service, menu_path, introspect=False), MENU)
    # 0 is the ID of the root, and 1 leaves out the items of submenus.
    _, (_, _, children) = menu.GetLayout(dbus.Int32(0), dbus.Int32(1), dbus.Array([], signature='s'))
    # Separators don't have a label.
    items = [(item_id, properties) for item_id, properties, _ in children if 'label' in properties]

    if command == 'menu':
        for _, properties in items:
            # An item without this property is enabled.
            enabled = 'true' if properties.get('enabled', True) else 'false'
            print(f'{enabled}\t{properties["label"]}')
    elif command == 'click':
        label = sys.argv[2]
        ids = [item_id for item_id, properties in items if properties['label'] == label]
        if len(ids) != 1:
            sys.exit(f'{len(ids)} items have the label "{label}"')
        menu.Event(dbus.Int32(ids[0]), 'clicked', dbus.String('', variant_level=1), dbus.UInt32(0))
    else:
        sys.exit(f'unknown command {command}')


if __name__ == '__main__':
    main()
