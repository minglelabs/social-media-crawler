import { toNetscape } from './cookies.js';

const NATIVE_HOST = 'com.minglelabs.social_media_crawler';

const PLATFORM_HOSTS = {
  instagram: 'instagram.com', youtube: 'youtube.com', tiktok: 'tiktok.com', facebook: 'facebook.com',
  twitter: 'x.com', pinterest: 'pinterest.com', threads: 'threads.', linkedin: 'linkedin.com',
};

function platformOf(url) {
  const host = new URL(url).hostname;
  if (host.includes('twitter.com')) return 'twitter';
  return Object.entries(PLATFORM_HOSTS).find(([, h]) => host.includes(h))?.[0] ?? 'misc';
}

// instagram.com for www.instagram.com, x.com for x.com; good enough for the supported sites.
function registrableDomain(url) {
  return new URL(url).hostname.split('.').slice(-2).join('.');
}

// Highest-resolution variant of a CDN image URL, where the CDN allows it without re-signing.
function bestImageUrl(url) {
  const u = new URL(url);
  if (u.hostname === 'pbs.twimg.com') {
    u.searchParams.set('name', 'orig');
    return u.toString();
  }
  if (u.hostname === 'i.pinimg.com') return url.replace(/\/\d+x\//, '/originals/');
  return url;
}

function filenameFor(url, platform, kind) {
  const base = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'media').replace(/[^\w.-]+/g, '_');
  const hasExt = /\.[a-z0-9]{2,4}$/i.test(base);
  // Straight into the Downloads folder; the platform prefix keeps files from different sites apart.
  return `${platform}_${hasExt ? base : `${base}.${kind === 'video' ? 'mp4' : 'jpg'}`}`;
}

function directUrl({ kind, mediaUrl }) {
  if (!mediaUrl || !/^https?:/.test(mediaUrl)) return null; // blob:/data: need the helper
  if (kind === 'image') return bestImageUrl(mediaUrl);
  return /\.mp4(\?|$)/i.test(mediaUrl) ? mediaUrl : null; // HLS/DASH segments need the helper
}

const REPO = 'https://github.com/minglelabs/social-media-crawler';

// Shown once, after the first successful download. Store installs get a review link; GitHub/unpacked installs
// get the repo link only. The user can dismiss it and it never comes back.
async function maybeNudge() {
  const { downloads = 0, nudged = false } = await chrome.storage.local.get(['downloads', 'nudged']);
  await chrome.storage.local.set({ downloads: downloads + 1 });
  if (nudged) return null;
  await chrome.storage.local.set({ nudged: true });
  const fromStore = Boolean(chrome.runtime.getManifest().update_url);
  return { github: REPO, review: fromStore ? `https://chromewebstore.google.com/detail/${chrome.runtime.id}/reviews` : null };
}

// The toast's Cancel button stops the downloads running for that tab. A job collects what has to be stopped:
// the helper port (closing it makes the helper kill yt-dlp/gallery-dl) and the browser downloads.
const jobs = new Map(); // tabId -> Set of jobs
const CANCELLED = { ok: false, cancelled: true, error: 'Cancelled' };
function newJob() {
  return { cancelled: false, stops: new Set() };
}
function cancelJob(job) {
  if (!job || job.cancelled) return;
  job.cancelled = true;
  for (const stop of job.stops) stop();
}

// chrome.downloads.download() resolves as soon as the download starts, so wait for it to finish (or fail)
// before telling the user it was saved.
async function saveDirect(url, filename, job) {
  if (job?.cancelled) return CANCELLED;
  const id = await chrome.downloads.download({ url, filename, conflictAction: 'uniquify' });
  const stop = () => chrome.downloads.cancel(id).catch(() => {});
  job?.stops.add(stop);
  if (job?.cancelled) stop();
  const res = await new Promise((resolve) => {
    const done = (r) => {
      chrome.downloads.onChanged.removeListener(listener);
      resolve(r);
    };
    const listener = (d) => {
      if (d.id !== id || !d.state) return;
      if (d.state.current === 'complete') done({ ok: true, via: 'browser' });
      else if (d.state.current === 'interrupted') done({ ok: false, error: d.error?.current ?? 'interrupted' });
    };
    chrome.downloads.onChanged.addListener(listener);
    chrome.downloads.search({ id }).then(([d]) => {
      if (d?.state === 'complete') done({ ok: true, via: 'browser' });
      else if (d?.state === 'interrupted') done({ ok: false, error: d.error ?? 'interrupted' });
    });
  });
  job?.stops.delete(stop);
  return job?.cancelled && !res.ok ? CANCELLED : res;
}

// A long-lived port (unlike sendNativeMessage) keeps the service worker alive while a long video downloads.
// Disconnecting it closes the helper's stdin, which makes the helper stop its download and clean up.
function askHelper(msg, onProgress, job) {
  if (job?.cancelled) return Promise.resolve(CANCELLED);
  return new Promise((resolve) => {
    const port = chrome.runtime.connectNative(NATIVE_HOST);
    const stop = () => {
      port.disconnect();
      resolve(CANCELLED);
    };
    job?.stops.add(stop);
    const finish = (res) => {
      job?.stops.delete(stop);
      resolve(res);
    };
    port.onMessage.addListener((res) => {
      if (res?.type === 'progress') return onProgress?.(res.percent);
      finish(res);
      port.disconnect();
    });
    port.onDisconnect.addListener(() =>
      finish({ ok: false, error: chrome.runtime.lastError?.message ?? 'helper disconnected' }));
    port.postMessage(msg);
  });
}

// Facebook shows photos as small resized copies (a grid thumbnail is ~400px); the photo page itself has the
// original, which the helper (gallery-dl) can fetch. Try that first and keep the on-screen copy as a fallback.
const FB_PHOTO = /facebook\.com\/(photo\.php|photo\/\?)/;

async function download(msg, tabId, job) {
  const platform = platformOf(msg.pageUrl);
  const direct = directUrl(msg);
  if (direct && msg.kind === 'image' && FB_PHOTO.test(msg.permalink ?? '')) {
    const res = await viaHelper(msg, platform, tabId, job);
    if (res?.ok || job.cancelled) return res;
    return saveDirect(direct, filenameFor(direct, platform, msg.kind), job);
  }
  if (direct) {
    const res = await saveDirect(direct, filenameFor(direct, platform, msg.kind), job);
    if (res.ok || job.cancelled) return res;
    // The browser refused or the CDN rejected the request; the helper can still fetch the post itself.
  }
  return viaHelper(msg, platform, tabId, job);
}

// Streams/blob media: hand the post URL to the local yt-dlp/gallery-dl helper, together with this browser's
// login cookies for the site (Instagram reels/stories, private posts) so the helper sees what the user sees.
async function viaHelper(msg, platform, tabId, job) {
  const url = msg.permalink ?? msg.pageUrl;
  const cookies = toNetscape(await chrome.cookies.getAll({ domain: registrableDomain(url) }));
  const progress = (percent) => tabId != null && chrome.tabs.sendMessage(tabId, { type: 'progress', percent }).catch(() => {});
  const res = await askHelper({ type: 'download', url, cookies, handoff: true }, progress, job);
  if (!res?.ok || !res.serve) return res;
  // The helper serves what it fetched on localhost; saving it through the browser puts it in the download list.
  for (const f of res.serve) {
    const saved = await saveDirect(f.url, f.name.startsWith(`${platform}_`) ? f.name : `${platform}_${f.name}`, job);
    if (!saved.ok) return saved;
  }
  return { ok: true, via: res.via };
}

async function handle(msg, tabId) {
  const job = newJob();
  if (!jobs.has(tabId)) jobs.set(tabId, new Set());
  jobs.get(tabId).add(job);
  try {
    const res = await download(msg, tabId, job);
    if (job.cancelled) return CANCELLED;
    return res?.ok ? { ...res, nudge: await maybeNudge() } : res;
  } finally {
    jobs.get(tabId)?.delete(job);
    if (!jobs.get(tabId)?.size) jobs.delete(tabId);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'cancel') {
    for (const job of jobs.get(sender.tab?.id) ?? []) cancelJob(job);
    return false;
  }
  if (msg?.type !== 'download') return false;
  handle(msg, sender.tab?.id).then(sendResponse, (err) => sendResponse({ ok: false, error: String(err.message ?? err) }));
  return true;
});

// Content scripts only load on page load, so tabs opened before an install/update would keep a dead copy
// ("Cannot read properties of undefined (reading 'sendMessage')"). Inject the current scripts into them.
chrome.runtime.onInstalled.addListener(async () => {
  for (const cs of chrome.runtime.getManifest().content_scripts ?? []) {
    const tabs = await chrome.tabs.query({ url: cs.matches });
    for (const tab of tabs) {
      chrome.scripting
        .executeScript({ target: { tabId: tab.id }, files: cs.js, world: cs.world ?? 'ISOLATED' })
        .catch(() => {}); // discarded / not yet loaded tabs pick the scripts up on their next load
    }
  }
});
