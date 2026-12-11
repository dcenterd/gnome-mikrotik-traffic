import St from 'gi://St';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Soup from 'gi://Soup';
import Clutter from 'gi://Clutter';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {SnmpClient, OID_HC_IN_OCTETS, OID_HC_OUT_OCTETS, withTimeout} from './snmp.js';

const HISTORY_SECONDS = 3600; // keep one hour of samples
const RX_COLOR = [0.208, 0.518, 0.894]; // #3584e4
const TX_COLOR = [0.180, 0.761, 0.494]; // #2ec27e
const RX_HEX = '#3584e4';
const TX_HEX = '#2ec27e';
const GRAPH_HEIGHT = 100;
// A poll still running after this long is abandoned so polling can resume.
const SNMP_POLL_DEADLINE_MS = 15000;
// REST requests older than this are cancelled and retried.
const REST_STALE_SECONDS = 10;

function formatBits(bps) {
    if (bps === null || bps === undefined || isNaN(bps))
        return '--';
    const units = ['bps', 'Kbps', 'Mbps', 'Gbps'];
    let v = Math.abs(bps);
    let i = 0;
    while (v >= 1000 && i < units.length - 1) {
        v /= 1000;
        i++;
    }
    return `${v.toFixed(1)}${units[i]}`;
}

function niceMax(v) {
    const exp = Math.pow(10, Math.floor(Math.log10(v)));
    const f = v / exp;
    const n = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
    return n * exp;
}

function formatSpan(seconds) {
    if (seconds >= 3540)
        return '1h ago';
    if (seconds >= 120)
        return `${Math.round(seconds / 60)}m ago`;
    return `${Math.round(seconds)}s ago`;
}

// Reduce samples to at most `width` points (averaging per pixel column).
function decimate(pts, t0, span, width) {
    const out = [];
    if (pts.length <= width) {
        for (const p of pts) {
            if (p.t >= t0)
                out.push({t: p.t, x: ((p.t - t0) / span) * width, v: p.v});
        }
        return out;
    }
    const sum = new Array(width).fill(0);
    const cnt = new Array(width).fill(0);
    const tsum = new Array(width).fill(0);
    for (const p of pts) {
        if (p.t < t0)
            continue;
        const c = Math.min(width - 1, Math.floor(((p.t - t0) / span) * width));
        sum[c] += p.v;
        tsum[c] += p.t;
        cnt[c]++;
    }
    for (let c = 0; c < width; c++) {
        if (cnt[c] > 0)
            out.push({t: tsum[c] / cnt[c], x: c + 0.5, v: sum[c] / cnt[c]});
    }
    return out;
}

const MikrotikIndicator = GObject.registerClass(
class MikrotikIndicator extends PanelMenu.Button {
    _init(extensionObject) {
        super._init(0.0, 'MikroTik Traffic Monitor', false);

        this._extension = extensionObject;
        this._settings = extensionObject.getSettings();
        this._session = new Soup.Session();
        this._session.timeout = 8;
        this._timeoutId = null;
        this._generation = 0;
        this._settingsChangedId = this._settings.connect('changed', () => {
            this._applySettings();
        });

        this._names = [];
        this._data = new Map(); // name -> {rx, tx, header, area}
        this._restInflight = new Map(); // name -> {cancellable, started}
        this._resetSnmpState();

        const box = new St.BoxLayout({style_class: 'mikrotik-panel-box'});
        this._label = new St.Label({
            text: '↓-- ↑--',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'mikrotik-panel-label',
        });
        box.add_child(this._label);
        this.add_child(box);

        this._buildMenu();
        this._rebuildInterfaces();

        this._menuOpenId = this.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._queueRepaint();
        });

        this._startPolling();
    }

    _parseInterfaces() {
        const raw = this._settings.get_string('interface-name');
        const names = raw.split(',').map(n => n.trim()).filter(n => n.length > 0);
        return [...new Set(names)];
    }

    _buildMenu() {
        this._statusItem = new PopupMenu.PopupMenuItem('Connecting…', {
            reactive: false,
            style_class: 'mikrotik-status-item',
        });
        this.menu.addMenuItem(this._statusItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._ifaceSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._ifaceSection);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const refreshItem = new PopupMenu.PopupMenuItem('Refresh now');
        refreshItem.connect('activate', () => this._poll());
        this.menu.addMenuItem(refreshItem);

        const settingsItem = new PopupMenu.PopupMenuItem('Settings…');
        settingsItem.connect('activate', () => this._extension.openPreferences());
        this.menu.addMenuItem(settingsItem);
    }

    // One header line + one graph per monitored interface.
    _rebuildInterfaces() {
        this._ifaceSection.removeAll();
        this._data.clear();
        this._names = this._parseInterfaces();

        const width = this._settings.get_int('graph-width');
        for (const name of this._names) {
            const headerItem = new PopupMenu.PopupMenuItem('', {reactive: false});
            headerItem.label.clutter_text.set_markup(
                `<b>${GLib.markup_escape_text(name, -1)}</b>  …`);
            this._ifaceSection.addMenuItem(headerItem);

            const area = new St.DrawingArea({
                width,
                height: GRAPH_HEIGHT,
                x_expand: true,
                style_class: 'mikrotik-graph',
            });
            const entry = {rx: [], tx: [], header: headerItem.label, area};
            area.connect('repaint', () => this._drawGraph(area, entry));

            const areaItem = new PopupMenu.PopupBaseMenuItem({reactive: false});
            areaItem.add_child(area);
            this._ifaceSection.addMenuItem(areaItem);

            this._data.set(name, entry);
        }
    }

    _queueRepaint() {
        if (!this.menu.isOpen)
            return;
        for (const d of this._data.values())
            d.area.queue_repaint();
    }

    _drawGraph(area, d) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const fg = area.get_theme_node().get_foreground_color();
        const fr = fg.red / 255, fgn = fg.green / 255, fb = fg.blue / 255;

        const showRx = this._settings.get_boolean('monitor-rx');
        const showTx = this._settings.get_boolean('monitor-tx');
        const interval = this._settings.get_int('poll-interval');
        const gapLimit = Math.max(30, interval * 5);

        const now = GLib.get_monotonic_time() / 1e6;
        const series = [];
        if (showRx)
            series.push({pts: d.rx, color: RX_COLOR});
        if (showTx)
            series.push({pts: d.tx, color: TX_COLOR});

        let oldest = now;
        for (const s of series) {
            if (s.pts.length > 0)
                oldest = Math.min(oldest, s.pts[0].t);
        }
        const span = Math.min(HISTORY_SECONDS, Math.max(60, now - oldest));
        const t0 = now - span;

        const plotTop = 14;
        const plotBottom = h - 14;
        const plotH = plotBottom - plotTop;

        let peak = 0;
        for (const s of series) {
            s.dec = decimate(s.pts, t0, span, w);
            for (const p of s.dec)
                peak = Math.max(peak, p.v);
        }
        const maxV = niceMax(Math.max(peak, 1000));
        const yOf = v => plotBottom - (v / maxV) * plotH;

        // Grid
        cr.setLineWidth(1);
        cr.setSourceRGBA(fr, fgn, fb, 0.15);
        for (const f of [0, 0.5, 1]) {
            const y = Math.round(plotBottom - f * plotH) + 0.5;
            cr.moveTo(0, y);
            cr.lineTo(w, y);
            cr.stroke();
        }

        // Labels
        cr.selectFontFace('Sans', 0, 0);
        cr.setFontSize(10);
        cr.setSourceRGBA(fr, fgn, fb, 0.65);
        cr.moveTo(2, 10);
        cr.showText(formatBits(maxV));
        cr.moveTo(2, h - 2);
        cr.showText(formatSpan(span));
        const nowExt = cr.textExtents('now');
        cr.moveTo(w - nowExt.width - 2, h - 2);
        cr.showText('now');

        // Series
        for (const s of series) {
            const [r, g, b] = s.color;
            const segs = [];
            let cur = null;
            let prevT = null;
            for (const p of s.dec) {
                if (cur === null || p.t - prevT > gapLimit) {
                    cur = [];
                    segs.push(cur);
                }
                cur.push(p);
                prevT = p.t;
            }
            for (const seg of segs) {
                if (seg.length === 1) {
                    cr.setSourceRGBA(r, g, b, 1);
                    cr.rectangle(seg[0].x - 1, yOf(seg[0].v), 2, 2);
                    cr.fill();
                    continue;
                }
                cr.moveTo(seg[0].x, plotBottom);
                for (const p of seg)
                    cr.lineTo(p.x, yOf(p.v));
                cr.lineTo(seg[seg.length - 1].x, plotBottom);
                cr.closePath();
                cr.setSourceRGBA(r, g, b, 0.18);
                cr.fill();

                cr.moveTo(seg[0].x, yOf(seg[0].v));
                for (const p of seg)
                    cr.lineTo(p.x, yOf(p.v));
                cr.setLineWidth(1.5);
                cr.setSourceRGBA(r, g, b, 1);
                cr.stroke();
            }
        }

        cr.$dispose();
    }

    _startPolling() {
        this._stopPolling();
        this._poll();
        const interval = Math.max(1, this._settings.get_int('poll-interval'));
        this._timeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            interval,
            () => {
                // An exception escaping this callback would remove the
                // timer and stop polling for good, so never let one out.
                try {
                    this._poll();
                } catch (e) {
                    logError(e, 'mikrotik-traffic: poll failed');
                }
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _stopPolling() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = null;
        }
    }

    _resetSnmpState() {
        this._snmpIdx = new Map(); // name -> ifIndex
        this._snmpLast = new Map(); // name -> {t, rx, tx} BigInt counters
        this._snmpBusy = false;
        this._snmpPollToken = 0;
        this._generation++;
    }

    _cancelRest() {
        for (const req of this._restInflight.values())
            req.cancellable.cancel();
        this._restInflight.clear();
    }

    _applySettings() {
        this._cancelRest();
        this._resetSnmpState();
        this._rebuildInterfaces();
        this._label.set_text('↓-- ↑--');
        this._startPolling();
    }

    // Returns false (and shows an error) if the settings are unusable.
    _checkConfig() {
        const host = this._settings.get_string('router-host');
        if (!host || this._names.length === 0) {
            this._onError('Not configured — set host & interface in Settings');
            return false;
        }
        if (!this._settings.get_boolean('monitor-rx') &&
            !this._settings.get_boolean('monitor-tx')) {
            this._onError('Select receive or transmit traffic in Settings');
            return false;
        }
        return true;
    }

    _poll() {
        if (!this._checkConfig())
            return;
        if (this._settings.get_string('data-source') === 'snmp')
            this._pollSnmp();
        else
            this._pollRest();
    }

    async _pollSnmp() {
        if (this._snmpBusy)
            return;

        const host = this._settings.get_string('router-host');
        const names = [...this._names];
        const monitorRx = this._settings.get_boolean('monitor-rx');
        const monitorTx = this._settings.get_boolean('monitor-tx');

        const generation = this._generation;
        // A token per poll: if the watchdog gives up on this poll, its late
        // results (if any ever arrive) are ignored.
        const token = ++this._snmpPollToken;
        const current = () =>
            generation === this._generation && token === this._snmpPollToken;
        this._snmpBusy = true;
        try {
            await withTimeout(
                this._snmpExchange(host, names, monitorRx, monitorTx, current),
                SNMP_POLL_DEADLINE_MS,
                'SNMP poll stalled, retrying');
        } catch (e) {
            if (current()) {
                this._snmpIdx.clear(); // re-resolve next time
                this._onError(e.message);
            }
        } finally {
            if (current()) {
                this._snmpPollToken++; // drop anything still in flight
                this._snmpBusy = false;
            }
        }
    }

    async _snmpExchange(host, names, monitorRx, monitorTx, current) {
        const client = new SnmpClient({
            host,
            port: this._settings.get_int('snmp-port'),
            community: this._settings.get_string('snmp-community'),
        });

        for (const name of names) {
            if (this._snmpIdx.has(name))
                continue;
            const idx = await client.findInterfaceIndex(name);
            if (!current())
                return;
            this._snmpIdx.set(name, idx);
        }

        const oids = [];
        for (const name of names) {
            const idx = this._snmpIdx.get(name);
            oids.push(`${OID_HC_IN_OCTETS}.${idx}`, `${OID_HC_OUT_OCTETS}.${idx}`);
        }
        const vbs = await client.get(oids);
        if (!current())
            return;

        const now = GLib.get_monotonic_time() / 1e6;
        let collecting = false;
        names.forEach((name, i) => {
            const cur = {t: now, rx: vbs[2 * i].value, tx: vbs[2 * i + 1].value};
            const last = this._snmpLast.get(name);
            this._snmpLast.set(name, cur);

            if (!last) {
                collecting = true;
                return;
            }
            const dt = cur.t - last.t;
            if (dt <= 0 || cur.rx < last.rx || cur.tx < last.tx) {
                // Counter reset (e.g. router reboot): skip this sample.
                return;
            }
            const rate = (a, b) => Math.round(Number(a - b) * 8 / dt);
            this._onData(
                name,
                monitorRx ? rate(cur.rx, last.rx) : null,
                monitorTx ? rate(cur.tx, last.tx) : null
            );
        });
        if (collecting)
            this._statusItem.label.set_text('Collecting first SNMP sample…');
    }

    _pollRest() {
        for (const name of this._names)
            this._pollRestInterface(name);
    }

    _pollRestInterface(iface) {
        // At most one request per interface: RouterOS takes about a second
        // to answer monitor-traffic, so with short intervals requests would
        // otherwise pile up and the display would fall further behind.
        const now = GLib.get_monotonic_time() / 1e6;
        const pending = this._restInflight.get(iface);
        if (pending) {
            if (now - pending.started < REST_STALE_SECONDS)
                return;
            pending.cancellable.cancel(); // stuck: give up on it and retry
            this._restInflight.delete(iface);
        }

        const host = this._settings.get_string('router-host');
        const port = this._settings.get_int('router-port');
        const useHttps = this._settings.get_boolean('use-https');
        const user = this._settings.get_string('username');
        const pass = this._settings.get_string('password');
        const ignoreCert = this._settings.get_boolean('ignore-cert-errors');
        const monitorRx = this._settings.get_boolean('monitor-rx');
        const monitorTx = this._settings.get_boolean('monitor-tx');
        const generation = this._generation;

        const scheme = useHttps ? 'https' : 'http';
        const url = `${scheme}://${host}:${port}/rest/interface/monitor-traffic`;

        let msg;
        try {
            msg = Soup.Message.new('POST', url);
        } catch (e) {
            this._onError(`Bad URL: ${e.message}`);
            return;
        }
        if (!msg) {
            this._onError('Bad URL');
            return;
        }

        const bodyStr = JSON.stringify({interface: iface, once: ''});
        msg.set_request_body_from_bytes(
            'application/json',
            new GLib.Bytes(new TextEncoder().encode(bodyStr))
        );

        const authStr = GLib.base64_encode(new TextEncoder().encode(`${user}:${pass}`));
        msg.get_request_headers().append('Authorization', `Basic ${authStr}`);

        if (ignoreCert)
            msg.connect('accept-certificate', () => true);

        const req = {cancellable: new Gio.Cancellable(), started: now};
        this._restInflight.set(iface, req);

        this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, req.cancellable, (session, res) => {
            if (this._restInflight.get(iface) === req)
                this._restInflight.delete(iface);
            let bytes;
            try {
                bytes = session.send_and_read_finish(res);
            } catch (e) {
                if (generation === this._generation && !req.cancellable.is_cancelled())
                    this._onError(e.message, iface);
                return;
            }
            if (generation !== this._generation || req.cancellable.is_cancelled())
                return;
            try {
                const status = msg.get_status();
                if (status !== Soup.Status.OK) {
                    this._onError(`HTTP ${status}`, iface);
                    return;
                }
                const text = new TextDecoder().decode(bytes.get_data());
                const data = JSON.parse(text);
                const entry = Array.isArray(data) ? data[0] : data;
                if (!entry) {
                    this._onError(`Empty response — check interface name "${iface}"`, iface);
                    return;
                }
                const rx = parseInt(entry['rx-bits-per-second'] ?? 0, 10);
                const tx = parseInt(entry['tx-bits-per-second'] ?? 0, 10);
                this._onData(iface, monitorRx ? rx : null, monitorTx ? tx : null);
            } catch (e) {
                this._onError(e.message, iface);
            }
        });
    }

    _headerMarkup(name, rx, tx) {
        let m = `<b>${GLib.markup_escape_text(name, -1)}</b>`;
        if (rx !== null)
            m += `  <span foreground="${RX_HEX}">↓ ${formatBits(rx)}</span>`;
        if (tx !== null)
            m += `  <span foreground="${TX_HEX}">↑ ${formatBits(tx)}</span>`;
        return m;
    }

    _onData(name, rx, tx) {
        const d = this._data.get(name);
        if (!d)
            return;

        const now = GLib.get_monotonic_time() / 1e6;
        if (rx !== null)
            d.rx.push({t: now, v: rx});
        if (tx !== null)
            d.tx.push({t: now, v: tx});

        const cutoff = now - HISTORY_SECONDS;
        while (d.rx.length > 0 && d.rx[0].t < cutoff)
            d.rx.shift();
        while (d.tx.length > 0 && d.tx[0].t < cutoff)
            d.tx.shift();

        d.header.clutter_text.set_markup(this._headerMarkup(name, rx, tx));
        d.area.queue_repaint();

        // The panel shows the first interface.
        if (name === this._names[0]) {
            this._label.set_text(`↓${formatBits(rx)} ↑${formatBits(tx)}`);
            const more = this._names.length - 1;
            this._statusItem.label.set_text(
                more > 0
                    ? `${this._settings.get_string('router-host')} · panel shows ${name} (+${more} more)`
                    : `${this._settings.get_string('router-host')} · ${name}`
            );
        }
    }

    _onError(message, name = null) {
        if (name === null || name === this._names[0])
            this._label.set_text('↓err ↑err');
        if (name !== null && this._data.has(name)) {
            this._data.get(name).header.clutter_text.set_markup(
                `<b>${GLib.markup_escape_text(name, -1)}</b>  ` +
                `<span foreground="#e01b24">${GLib.markup_escape_text(message, -1)}</span>`
            );
        } else {
            this._statusItem.label.set_text(`Error: ${message}`);
        }
    }

    destroy() {
        this._stopPolling();
        this._cancelRest();
        this._generation++; // drop any in-flight results
        if (this._settingsChangedId)
            this._settings.disconnect(this._settingsChangedId);
        if (this._menuOpenId)
            this.menu.disconnect(this._menuOpenId);
        super.destroy();
    }
});

export default class MikrotikTrafficExtension extends Extension {
    enable() {
        this._indicator = new MikrotikIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
