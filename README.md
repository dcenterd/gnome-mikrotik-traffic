# MikroTik Traffic Monitor

A GNOME Shell extension that displays live receive (RX) and transmit (TX) traffic for a MikroTik RouterOS interface in the top panel.

Each monitored interface gets its own live graph (RX and TX) covering up to the last hour. Several interfaces can be monitored at once.

![MikroTik Traffic Monitor popup](screenshot/popup.png)

## Requirements

- GNOME Shell 45, 46, 47, or 48
- MikroTik RouterOS with either the REST API or SNMP enabled
- REST: a RouterOS user with read-only access and API permissions
- SNMP: SNMP v2c enabled with a read-only community

## Installation

From the extension directory:

```bash
glib-compile-schemas schemas
mkdir -p ~/.local/share/gnome-shell/extensions/gnome-mikrotik-traffic@dcenterd.github.io
cp extension.js snmp.js metadata.json prefs.js stylesheet.css ~/.local/share/gnome-shell/extensions/gnome-mikrotik-traffic@dcenterd.github.io/
cp -r schemas ~/.local/share/gnome-shell/extensions/gnome-mikrotik-traffic@dcenterd.github.io/
```

Enable the extension:

```bash
gnome-extensions enable gnome-mikrotik-traffic@dcenterd.github.io
```

On X11, press `Alt+F2`, enter `r`, and press Enter to reload GNOME Shell. On Wayland, log out and back in.

## RouterOS setup

1. Enable the `www-ssl` service under **IP > Services**.
2. Create a dedicated RouterOS user.
3. Give the user the `read` and `api` permissions.
4. Note the router address, REST API port, username, and password.

The default REST API port is `443` with HTTPS enabled. The extension supports plain HTTP when HTTPS is disabled.

### SNMP setup (alternative to REST)

1. Run `/snmp set enabled=yes` on the router.
2. Add a read-only community under **/snmp community**, restricted to your PC's address.
3. In the extension preferences, set **Read traffic via** to **SNMP v2c**.

The extension reads `ifHCInOctets` / `ifHCOutOctets` and computes bits per second from the difference between polls, so the first sample after applying settings shows no rate. Only SNMP v2c is supported. The community string is sent in clear text and stored in plain text in GNOME settings.

## Configuration

Open the preferences window:

```bash
gnome-extensions prefs gnome-mikrotik-traffic@dcenterd.github.io
```

Configure:

- Data source (REST API or SNMP v2c)
- Router host or IP address
- REST API port
- SNMP port and community
- HTTPS usage
- Certificate validation behavior
- RouterOS username and password
- Interface name(s), comma-separated, such as `ether1` or `ether1, wlan1`
- Whether to monitor received traffic (RX)
- Whether to monitor transmitted traffic (TX)
- Poll interval from 1 to 300 seconds
- Graph width from 200 to 600 pixels

The default poll interval is 1 second. The password is stored in plain text in GNOME settings, so use a dedicated read-only RouterOS account.

Use the **Apply** button in the preferences window to save changes and restart traffic collection immediately. At least one of RX or TX must be enabled.

## Usage

The top-panel indicator shows the current RX and TX rates of the first interface in the list. Click it to view:

- Connection status
- One section per monitored interface with its current RX/TX rates and a graph of the last hour (RX in blue, TX in green, with an auto-scaling vertical axis)
- A manual **Refresh now** action
- A shortcut to the extension settings

## Troubleshooting

Check that:

- The router is reachable from the computer running GNOME Shell.
- The selected RouterOS interface name is correct.
- The REST API service is enabled on the configured port.
- The username has `read` and `api` permissions.
- For SNMP: UDP port 161 is reachable, the community matches, and the router's community address filter allows your PC.
- HTTPS certificate errors are either fixed or intentionally ignored in the preferences.

To inspect the extension state:

```bash
gnome-extensions info gnome-mikrotik-traffic@dcenterd.github.io
```

To disable and re-enable it:

```bash
gnome-extensions disable gnome-mikrotik-traffic@dcenterd.github.io
gnome-extensions enable gnome-mikrotik-traffic@dcenterd.github.io
```

## Changelog

### 1.2.0

- Monitor multiple interfaces at once (comma-separated list in preferences), each with its own section in the menu.
- Replaced the text sparkline with a real drawn graph: filled RX/TX lines, auto-scaling axis and time labels.
- The graph width setting is now in pixels (200-600); a previously saved value resets to the default of 320.
- Fixed the indicator sometimes freezing until a setting was changed: SNMP requests now have a hard timeout plus a poll watchdog, and REST mode keeps at most one request per interface in flight instead of letting them pile up.

### 1.1.0

- Added SNMP v2c as an alternative data source to the RouterOS REST API (`ifHCInOctets` / `ifHCOutOctets`).
- New preferences: data source, SNMP port, and SNMP community.
- Added `snmp.js`, a pure-GJS SNMP client (no external dependencies).

### 1.0.0

- Added an **Apply** button to preferences and separate RX/TX monitoring options.
- Initial release: live RX/TX rates in the top panel with a one-hour text graph, via the RouterOS REST API.

## Author and license

Developed by Zareh Kasparian.

Released under the [MIT License](LICENSE).
