#!/usr/bin/env node
// Chrome native messaging host: 4-byte little-endian length prefix + UTF-8 JSON, over stdin/stdout.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { downloadMedia, cancelAll } from '@minglelabs/smc-core';

function send(obj) {
  const body = Buffer.from(JSON.stringify(obj));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([head, body]));
}

// Failures are otherwise invisible (the browser only shows a toast): keep a short log to diagnose them.
const LOG = path.join(os.homedir(), 'Library', 'Logs', 'SocialMediaCrawler', 'helper.log');
function log(line) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 1_000_000) fs.renameSync(LOG, `${LOG}.1`);
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}

// Download into a scratch dir and serve it on 127.0.0.1 so the browser saves (and lists) the files itself.
async function handoff(url, opts) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'smc-out-'));
  let result;
  try {
    result = await downloadMedia(url, { ...opts, outDir: out });
  } catch (err) {
    fs.rmSync(out, { recursive: true, force: true });
    throw err;
  }
  const files = result.files.filter((f) => fs.existsSync(f));
  const flat = fs.mkdtempSync(path.join(os.tmpdir(), 'smc-serve-'));
  const names = files.map((f, i) => {
    const name = files.length > 1 ? `${i}_${path.basename(f)}` : path.basename(f);
    fs.renameSync(f, path.join(flat, name));
    return name;
  });
  fs.rmSync(out, { recursive: true, force: true });
  if (!names.length) throw new Error('no files were produced');
  const token = crypto.randomBytes(16).toString('hex');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./serve.js', import.meta.url)), flat, token], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const port = await new Promise((resolve, reject) => {
    child.stdout.once('data', (d) => resolve(Number(String(d).trim())));
    child.once('error', reject);
  });
  child.unref();
  child.stdout.destroy();
  return {
    ok: true,
    via: result.engine,
    serve: names.map((n) => ({ url: `http://127.0.0.1:${port}/${token}/${encodeURIComponent(n)}`, name: n.replace(/^\d+_/, '') })),
  };
}

async function handle(msg) {
  if (msg?.type !== 'download' || typeof msg.url !== 'string') return { ok: false, error: 'bad request' };
  let dir;
  try {
    // Progress goes back over the same port as {type:'progress'} messages, at most once a second.
    let last = 0;
    const onProgress = (percent) => {
      const now = Date.now();
      if (now - last < 1000 && percent < 100) return;
      last = now;
      send({ type: 'progress', percent });
    };
    const opts = { cookiesFromBrowser: process.env.SMC_COOKIES_BROWSER, onProgress };
    log(`start ${msg.url}`);
    if (typeof msg.cookies === 'string' && msg.cookies) {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smc-'));
      opts.cookiesFile = path.join(dir, 'cookies.txt');
      fs.writeFileSync(opts.cookiesFile, msg.cookies, { mode: 0o600 });
    }
    if (msg.handoff) {
      const res = await handoff(msg.url, opts);
      log(`ok ${msg.url} via ${res.via}`);
      return res;
    }
    const result = await downloadMedia(msg.url, opts);
    return { ok: true, via: result.engine, files: result.files };
  } catch (err) {
    log(`fail ${msg.url} ${err.message.replace(/\s+/g, ' ')}`);
    return { ok: false, error: err.message };
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

let buf = Buffer.alloc(0);
let inFlight = 0;
let ended = false;
process.stdin.on('data', async (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
    const len = buf.readUInt32LE(0);
    const msg = JSON.parse(buf.subarray(4, 4 + len).toString());
    buf = buf.subarray(4 + len);
    inFlight++;
    const res = await handle(msg);
    inFlight--;
    if (!ended) send(res);
    else if (!inFlight) process.exit(0);
  }
});
// The extension closes the port when it has the answer, or early when the user cancels: stop whatever is still
// running, let it clean up (scratch dir, temp cookie file), then exit.
process.stdin.on('end', () => {
  ended = true;
  if (!inFlight) process.exit(0);
  log('cancelled');
  cancelAll();
});
