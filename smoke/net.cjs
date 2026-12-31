// Runs in a stock Electron. Opens a FlexQ build's app.asar, lets its entry file set up the network, then requests public pages.
// JOB = { asar, delay, hosts, tmp, out }. With a delay, every connection opens that many ms late (a slow network),
// long address lists are used, and IPv6 has no route. Without one, nothing is changed.
const { app } = require('electron');
const dns = require('node:dns');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const job = JSON.parse(process.env.JOB);
const out = { results: [] };
const finish = () => { fs.writeFileSync(job.out, JSON.stringify(out)); app.exit(0); };
const fatal = e => { out.fatal = String(e?.message ?? e); finish(); };
process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);
setTimeout(() => fatal('time limit'), 100_000).unref();
app.setPath('userData', job.tmp);
app.disableHardwareAcceleration();
if (process.platform === 'darwin') app.setActivationPolicy('prohibited');

let opened = 0;
let tooEarly = 0;
function slowNetwork() {
    const { TCP } = process.binding('tcp_wrap');
    const noRoute = process.platform === 'win32' ? -4062 : -51;
    TCP.prototype.connect6 = () => noRoute;
    const connect = TCP.prototype.connect;
    TCP.prototype.connect = function (req, ...args) {
        const from = performance.now();
        const done = req.oncomplete;
        const close = this.close;
        let timer;
        this.close = function (...a) { clearTimeout(timer); return close.apply(this, a); };
        req.oncomplete = function (status, ...rest) {
            if (status !== 0) return done.call(req, status, ...rest);
            timer = setTimeout(() => {
                opened++;
                if (performance.now() - from < job.delay - 5) tooEarly++;
                done.call(req, status, ...rest);
            }, job.delay);
        };
        return connect.call(this, req, ...args);
    };
}

async function addresses(host) {
    const v4 = [...new Set([...(await dns.promises.lookup(host, { all: true, family: 4 })).map(a => a.address), ...(await dns.promises.resolve4(host).catch(() => []))])].slice(0, 8);
    const v6 = Array.from({ length: 8 }, (_, i) => `2001:db8::${i + 1}`); // documentation addresses; none is ever contacted
    return [...v4.map(address => ({ address, family: 4 })), ...v6.map(address => ({ address, family: 6 }))];
}

app.whenReady().then(async () => {
    const entry = path.join(job.asar, 'out/main/index.js');
    const load = Module._load;
    Module._load = function (request, parent, ...rest) {
        if (request === './app.js' && parent?.filename === entry) { out.entryRan = true; return {}; } // the app itself is not started here
        return load.call(this, request, parent, ...rest);
    };
    const appRequire = Module.createRequire(entry);
    appRequire(entry);
    Module._load = load;
    appRequire('undici');
    out.version = JSON.parse(fs.readFileSync(path.join(job.asar, 'package.json'), 'utf8')).version;
    if (job.delay) slowNetwork();
    const lookup = dns.lookup;
    for (const host of job.hosts) {
        const list = job.delay ? await addresses(host) : null;
        if (list) dns.lookup = (h, o, cb) => {
            if (h !== host) return lookup(h, o, cb);
            if (typeof o === 'function') { cb = o; o = {}; }
            setImmediate(() => (o.all ? cb(null, list.map(a => ({ ...a }))) : cb(null, list[0].address, list[0].family)));
        };
        opened = tooEarly = 0;
        const from = performance.now();
        const r = { host, ipv4: list?.filter(a => a.family === 4).length };
        try {
            const res = await fetch(`https://${host}/`, { redirect: 'manual', signal: AbortSignal.timeout(20_000) });
            Object.assign(r, { ok: true, status: res.status });
            await res.text();
        } catch (e) {
            const cause = e.cause ?? e;
            Object.assign(r, { ok: false, codes: [...new Set((cause.errors ?? [cause]).map(x => x.code ?? x.name))] });
        }
        Object.assign(r, { ms: Math.round(performance.now() - from), opened, tooEarly });
        out.results.push(r);
        dns.lookup = lookup;
    }
    finish();
}).catch(fatal);
