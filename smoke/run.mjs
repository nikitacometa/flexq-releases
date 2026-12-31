// Smoke test of the Windows build. Prints PASS or FAIL per check; exits 1 when any check fails.
//   node smoke/run.mjs network <new app.asar> <previous app.asar> <electron>
//   node smoke/run.mjs app <FlexQ.exe> <version>
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'smoke-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const HOSTS = ['generativelanguage.googleapis.com', 'eu.i.posthog.com', 'api.flexq.app'];
let failed = 0;
let passed = 0;
const check = (name, ok, detail) => { ok ? passed++ : failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`); };
const env = extra => {
    const e = { ...process.env, ...extra };
    for (const k of Object.keys(e)) if (/TOKEN|SECRET|PASSWORD|^ACTIONS_|^FLEXQ_|^NODE_|^ELECTRON_|proxy$/i.test(k)) delete e[k];
    return e;
};
const kill = child => (process.platform === 'win32' ? spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F']) : child.kill('SIGKILL'));
const ended = (child, ms) => new Promise(ok => {
    if (child.exitCode !== null) return ok(child.exitCode);
    const t = setTimeout(() => ok('running'), ms);
    child.on('exit', c => { clearTimeout(t); ok(c ?? 'killed'); });
    child.on('error', e => { clearTimeout(t); ok(e.message); });
});

let n = 0;
async function request(electron, asar, delay) {
    const out = join(work, `net-${++n}.json`);
    const child = spawn(electron, [join(here, 'net.cjs')], { stdio: 'ignore', env: env({ JOB: JSON.stringify({ asar, delay, hosts: HOSTS, tmp: join(work, `p${n}`), out }) }) });
    if ((await ended(child, 110_000)) === 'running') kill(child);
    if (!existsSync(out)) throw new Error('Electron left no result');
    const r = JSON.parse(readFileSync(out, 'utf8'));
    if (r.fatal) throw new Error(r.fatal);
    return r;
}
const told = r => (r.ok ? `HTTP ${r.status}` : `no connection (${r.codes.join(', ')})`) + ` after ${r.ms} ms`;

async function network(now, before, electron) {
    const plain = await request(electron, now, 0);
    check('build under test', plain.entryRan === true && plain.results.length === HOSTS.length, plain.version);
    for (const r of plain.results) check(`${plain.version}, normal network, ${r.host}`, r.ok, told(r));
    for (const delay of [350, 900]) {
        for (const asar of [before, now]) {
            const run = await request(electron, asar, delay);
            for (const r of run.results) {
                const name = `${run.version}, connections ${delay} ms late, ${r.host} (${r.ipv4} IPv4 addresses)`;
                if (asar === now) check(name, r.ok && r.opened > 0 && !r.tooEarly, told(r));
                else check(`${name}, expected not to connect`, !r.ok, told(r)); // shows that the test can tell the two builds apart
            }
        }
    }
}

async function page(port) {
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
        const list = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) }).then(r => r.json()).catch(() => []);
        const target = list.find(t => t.type === 'page' && t.title === 'FlexQ');
        if (target) {
            const ws = new WebSocket(target.webSocketDebuggerUrl);
            await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('cannot reach the window')); });
            let id = 0;
            const send = (method, params) => new Promise((ok, no) => {
                const mine = ++id;
                const t = setTimeout(() => no(new Error(`${method}: no answer`)), 20_000);
                ws.addEventListener('message', function on(m) {
                    const d = JSON.parse(m.data);
                    if (d.id !== mine) return;
                    clearTimeout(t);
                    ws.removeEventListener('message', on);
                    d.error || d.result.exceptionDetails ? no(new Error(`${method}: error in the page`)) : ok(d.result);
                });
                ws.send(JSON.stringify({ id: mine, method, params }));
            });
            return { send, eval: async expression => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value };
        }
        await sleep(500);
    }
    throw new Error('no FlexQ window after 60 s');
}

async function start(exe, version) {
    const profile = join(work, 'profile');
    mkdirSync(profile);
    const port = await new Promise(ok => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
    const from = Date.now();
    const child = spawn(exe, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`], { stdio: 'ignore', env: env() });
    try {
        const p = await page(port);
        let seen = false;
        while (!seen && Date.now() - from < 90_000) {
            seen = await p.eval(`(() => { const e = document.querySelector('#login-email'); return !!e && e.getBoundingClientRect().height > 0 && !document.querySelector('[role=alert]'); })()`);
            if (!seen) await sleep(500);
        }
        check('sign-in screen', seen, seen ? `shown ${Date.now() - from} ms after the start, no error on it` : 'not shown, or an error is shown');
        await sleep(1500);
        writeFileSync('sign-in.png', Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
        const plans = await p.eval(`window.flexq.getBillingPlans().then(r => r.ok && !r.stale ? r.plans.length : 0)`);
        check('the app reaches api.flexq.app', plans > 0, `public price list, ${plans} plans`);
        while (Date.now() - from < 60_000 && child.exitCode === null) await sleep(250);
        check('still running after 60 s', child.exitCode === null && (await p.eval('1 + 1')) === 2, 'the window answers');
        await p.eval('(window.flexq.quit().catch(() => {}), true)').catch(() => {});
        const code = await ended(child, 25_000);
        check('normal quit', code === 0, `exit code ${code}`);
    } finally {
        if (child.exitCode === null) kill(child);
    }
    const file = join(profile, 'logs', 'main.log');
    const log = existsSync(file) ? readFileSync(file, 'utf8') : '';
    check('version', log.includes(`launch ${version} `), log.includes(`launch ${version} `) ? version : 'another version, or no log');
    check('no startup failure', !!log && !/startup failed/i.test(log) && !existsSync(join(profile, 'startup-failure.json')), 'as recorded by the app');
    check('launch event sent', /posthog_flush_ok reason=app_launched\b/.test(log), 'as recorded by the app');
}

const [step, ...args] = process.argv.slice(2);
try {
    await { network, app: start }[step](...args);
} catch (e) {
    check(step, false, `stopped: ${e.message}`);
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
