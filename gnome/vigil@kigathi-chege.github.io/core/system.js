// Whole-machine numbers: CPU, memory, swap, disk, network, uptime, and pressure (PSI).
import Gio from 'gi://Gio';

import {host, now, readPressure, readText} from './host.js';

const PAGE_BYTES = 4096;

function parseMeminfo() {
    const out = {};
    for (const line of (readText(`${host.proc}/meminfo`) ?? '').split('\n')) {
        const m = line.match(/^(\w+):\s+(\d+)/);
        if (m)
            out[m[1]] = Number(m[2]);
    }
    return out;
}

function parseVmstat() {
    const out = {};
    for (const line of (readText(`${host.proc}/vmstat`) ?? '').split('\n')) {
        const [k, v] = line.split(' ');
        if (k === 'pswpin' || k === 'pswpout')
            out[k] = Number(v);
    }
    return out;
}

export function cpuCount() {
    const text = readText(`${host.proc}/stat`) ?? '';
    return Math.max(1, (text.match(/^cpu\d+ /gm) ?? []).length);
}

export class SystemSampler {
    constructor() {
        this._cpu = null;
        this._net = null;
        this._swap = null;
        this.cores = cpuCount();
    }

    sample() {
        const t = now();

        const fields = (readText(`${host.proc}/stat`) ?? '').split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number);
        const idle = fields[3] + fields[4];
        const total = fields.reduce((a, b) => a + b, 0);
        // Sampled again within the same tick (e.g. a settings change): keep the last reading.
        let cpu = this._lastCpu ?? null;
        if (!this._cpu || total - this._cpu.total >= 10) {
            if (this._cpu)
                cpu = this._lastCpu = 100 * (1 - (idle - this._cpu.idle) / (total - this._cpu.total));
            this._cpu = {idle, total};
        }

        const mem = parseMeminfo();
        const memTotal = mem.MemTotal * 1024;
        const memUsed = (mem.MemTotal - mem.MemAvailable) * 1024;
        const swapTotal = mem.SwapTotal * 1024;
        const swapUsed = (mem.SwapTotal - mem.SwapFree) * 1024;

        // Swap traffic, not just swap use: pages read back in per second is what makes a desktop stall.
        const vm = parseVmstat();
        let swapInRate = null, swapOutRate = null;
        if (this._swap && t > this._swap.time && vm.pswpin !== undefined) {
            swapInRate = Math.max(0, (vm.pswpin - this._swap.in) * PAGE_BYTES / (t - this._swap.time));
            swapOutRate = Math.max(0, (vm.pswpout - this._swap.out) * PAGE_BYTES / (t - this._swap.time));
        }
        if (vm.pswpin !== undefined)
            this._swap = {in: vm.pswpin, out: vm.pswpout, time: t};

        // Physical interfaces only: Docker bridges and veths would double-count container traffic.
        let rx = 0, tx = 0;
        for (const line of (readText(`${host.proc}/net/dev`) ?? '').split('\n').slice(2)) {
            const [iface, data] = line.split(':');
            if (!data || /^(lo|docker|veth|br-|virbr)/.test(iface.trim()))
                continue;
            const f = data.trim().split(/\s+/).map(Number);
            rx += f[0];
            tx += f[8];
        }
        let rxRate = null, txRate = null;
        if (this._net && t > this._net.time) {
            rxRate = Math.max(0, (rx - this._net.rx) / (t - this._net.time));
            txRate = Math.max(0, (tx - this._net.tx) / (t - this._net.time));
        }
        this._net = {rx, tx, time: t};

        let diskSize = 0, diskUsed = 0;
        try {
            const info = Gio.File.new_for_path('/').query_filesystem_info('filesystem::size,filesystem::free', null);
            diskSize = info.get_attribute_uint64('filesystem::size');
            diskUsed = diskSize - info.get_attribute_uint64('filesystem::free');
        } catch {}

        return {
            time: t,
            cores: this.cores,
            cpu,
            memTotal, memUsed, memPercent: memTotal ? 100 * memUsed / memTotal : 0,
            swapTotal, swapUsed, swapPercent: swapTotal ? 100 * swapUsed / swapTotal : 0,
            swapInRate, swapOutRate,
            pressure: {
                cpu: readPressure(`${host.proc}/pressure/cpu`),
                memory: readPressure(`${host.proc}/pressure/memory`),
                io: readPressure(`${host.proc}/pressure/io`),
            },
            diskSize, diskUsed,
            rxRate, txRate,
            uptime: Number((readText(`${host.proc}/uptime`) ?? '0').split(' ')[0]),
            memTotalKb: mem.MemTotal,
        };
    }
}
