import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PLATFORMS, detectPlatform } from './platforms.js';

const DEFAULT_OUT = path.join(os.homedir(), 'Downloads', 'SocialMediaCrawler');
// Homebrew/pip bins are often missing from the PATH of GUI-launched processes (e.g. native messaging hosts).
const EXTRA_PATH = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin')];

// Running engine processes, so a cancelled download can stop them (with their ffmpeg children: each runs in
// its own process group).
const running = new Set();
let cancelled = false;
export function cancelAll() {
  cancelled = true;
  for (const child of running) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {}
  }
}

// onLine (optional) sees each stdout line as it arrives, for progress reporting.
function run(cmd, args, onLine) {
  if (cancelled) return Promise.resolve({ code: -1, stdout: '', stderr: 'Cancelled' });
  return new Promise((resolve) => {
    const env = { ...process.env, PATH: [process.env.PATH, ...EXTRA_PATH].filter(Boolean).join(':') };
    const child = spawn(cmd, args, { env, detached: true });
    running.add(child);
    child.on('close', () => running.delete(child));
    let stdout = '';
    let stderr = '';
    let partial = '';
    child.stdout.on('data', (d) => {
      stdout += d;
      if (!onLine) return;
      const lines = (partial + d).split('\n');
      partial = lines.pop();
      lines.forEach(onLine);
    });
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: String(err.message) }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// When a site changes its player (YouTube's signature/"n" challenge), yt-dlp fails until it is updated, and
// upstream usually ships the fix within days. On such an error update yt-dlp once (at most every 6 hours) and
// retry, so users do not have to know about yt-dlp at all.
const STALE_YTDLP = /Requested format is not available|challenge solving failed|[Ss]ignature extraction failed|Unable to extract|Please report this issue/;
const UPDATE_STAMP = path.join(os.tmpdir(), 'smc-ytdlp-update');
async function updateYtDlp() {
  try {
    if (Date.now() - fs.statSync(UPDATE_STAMP).mtimeMs < 6 * 3600 * 1000) return false;
  } catch {}
  fs.writeFileSync(UPDATE_STAMP, '');
  const before = (await run('yt-dlp', ['--version'])).stdout.trim();
  const which = (await run('/usr/bin/which', ['yt-dlp'])).stdout;
  // Homebrew builds refuse "yt-dlp -U"; everything else (standalone binary, pip) supports it.
  if (/homebrew|Cellar|linuxbrew/.test(which)) await run('brew', ['upgrade', 'yt-dlp']);
  else await run('yt-dlp', ['-U']);
  return (await run('yt-dlp', ['--version'])).stdout.trim() !== before;
}

// A cookies.txt (Netscape format) handed over by the extension wins over reading a browser's cookie store.
function cookieArgs({ cookiesFile, cookiesFromBrowser }) {
  if (cookiesFile) return ['--cookies', cookiesFile];
  return cookiesFromBrowser ? ['--cookies-from-browser', cookiesFromBrowser] : [];
}

function enginesFor(url) {
  const platform = detectPlatform(url);
  if (!platform) throw new Error(`Unsupported URL: ${url}`);
  const engines = PLATFORMS[platform].engines;
  if (!engines.length) {
    throw new Error(`${platform} has no CLI engine; use the browser extension overlay on the page instead`);
  }
  return { platform, engines };
}

async function listWith(engine, url, opts) {
  if (engine === 'yt-dlp') {
    const r = await run('yt-dlp', ['-J', '--no-warnings', '--no-playlist', ...cookieArgs(opts), url]);
    if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || 'yt-dlp failed');
    const info = JSON.parse(r.stdout);
    const entries = info.entries ?? [info];
    return entries.filter(Boolean).map((e) => ({
      type: 'video',
      title: e.title ?? null,
      ext: e.ext ?? null,
      pageUrl: e.webpage_url ?? url,
    }));
  }
  const r = await run('gallery-dl', ['-j', ...cookieArgs(opts), url]);
  if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || 'gallery-dl failed');
  // gallery-dl -j emits [[2, {...}], [3, "https://...", {...}], ...]; type 3 = file URL.
  return JSON.parse(r.stdout)
    .filter((row) => row[0] === 3)
    .map(([, mediaUrl, meta]) => ({
      type: /\.(mp4|webm|mov|m4v)(\?|$)/i.test(mediaUrl) ? 'video' : 'image',
      url: mediaUrl,
      ext: meta?.extension ?? null,
      pageUrl: url,
    }));
}

async function downloadWith(engine, url, opts) {
  // One folder per platform, files directly inside (same layout as the extension): <out>/<platform>/<file>
  const outDir = path.join(opts.outDir ?? DEFAULT_OUT, enginesFor(url).platform);
  if (engine === 'yt-dlp') {
    const base = [
      '-o', path.join(outDir, '%(uploader)s_%(id)s.%(ext)s'),
      '--no-warnings', '--print', 'after_move:filepath',
      // Progress lines ("SMC <percent>") on stdout, next to the printed file paths.
      '--progress', '--newline', '--progress-template', 'download:SMC %(progress._percent_str)s',
      // A watch URL opened from a mix/playlist carries list=...; the user clicked one video, not the whole list.
      '--no-playlist',
      // Up to 1080p (4K is ~5x the size and minutes longer); at a given resolution prefer plain https over HLS
      // (~4x faster on YouTube), then H.264/AAC merged into .mp4 so it plays everywhere (QuickTime included).
      '-S', 'res:1080,proto,vcodec:h264,acodec:m4a', '--merge-output-format', 'mp4', '-N', '4',
    ];
    // Logged-in YouTube sessions get stream URLs that are cut off with 403 partway through (missing PO token),
    // while anonymous ones download fine; so on YouTube try without cookies first, with them only as a fallback
    // (age-restricted / members-only videos).
    const attempts = [[...base, ...cookieArgs(opts), url]];
    if (enginesFor(url).platform === 'youtube' && cookieArgs(opts).length) attempts.unshift([...base, url]);
    // Video and audio are fetched one after the other, so the percentage restarts once; good enough for a toast.
    const onLine = (line) => {
      const m = /^SMC\s+([\d.]+)%/.exec(line.trim());
      if (m && opts.onProgress) opts.onProgress(Number(m[1]));
    };
    const exec = (args) => run('yt-dlp', args, onLine);
    let r;
    for (const args of attempts) {
      r = await exec(args);
      // YouTube now and then hands out stream URLs that answer 403; a fresh extraction gets working ones.
      for (let i = 0; i < 2 && r.code !== 0 && /HTTP Error 403/.test(r.stderr); i++) r = await exec(args);
      if (r.code === 0) break;
    }
    if (r.code !== 0 && STALE_YTDLP.test(r.stderr) && (await updateYtDlp())) {
      for (const args of attempts) {
        r = await exec(args);
        if (r.code === 0) break;
      }
    }
    if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || 'yt-dlp failed');
    return r.stdout.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('SMC '));
  }
  const r = await run('gallery-dl', ['-D', outDir, ...cookieArgs(opts), url]);
  if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || 'gallery-dl failed');
  // Skipped (already downloaded) files are prefixed with "# ".
  return r.stdout.split('\n').map((l) => l.replace(/^# /, '').trim()).filter(Boolean);
}

async function withFallback(url, opts, fn) {
  const { platform, engines } = enginesFor(url);
  const errors = [];
  for (const engine of engines) {
    try {
      return { platform, engine, ...(await fn(engine, url, opts)) };
    } catch (err) {
      errors.push(`${engine}: ${err.message}`);
    }
  }
  throw new Error(`All engines failed for ${url}\n${errors.join('\n')}`);
}

export const listMedia = (url, opts = {}) =>
  withFallback(url, opts, async (engine) => ({ items: await listWith(engine, url, opts) }));

export const downloadMedia = (url, opts = {}) =>
  withFallback(url, opts, async (engine) => {
    const files = await downloadWith(engine, url, opts);
    // gallery-dl exits 0 with "No results" for some posts (e.g. X videos); let the next engine try.
    if (!files.length) throw new Error('no files');
    return { files };
  });

export async function doctor() {
  const check = async (cmd, args) => {
    const r = await run(cmd, args);
    return r.code === 0 ? { ok: true, version: r.stdout.trim().split('\n')[0] } : { ok: false, error: r.stderr.trim() };
  };
  return {
    'yt-dlp': await check('yt-dlp', ['--version']),
    'gallery-dl': await check('gallery-dl', ['--version']),
    outDir: DEFAULT_OUT,
  };
}
