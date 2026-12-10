const BRIDGE = 'http://127.0.0.1:39271';
const headers = { 'X-Tracker-Extension': '1' };
const STRICT_HOSTS = new Set([
    'docs.google.com',
    'drive.google.com',
    'sheets.google.com',
    'quranreport.vercel.app',
    'o-quran.vercel.app',
    'meet.google.com',
    'zoom.us',
    'teams.microsoft.com',
    'web.whatsapp.com',
    'wa.me',
    'youtube.com',
    'youtu.be',
    'localhost',
    '127.0.0.1',
]);
const IDENTITY_QUERY_PARAMS = new Set([
    'id',
    'student',
    'v',
    'code',
    'token',
    'room',
    'meeting',
    'classid',
    'lessonid',
]);

let polling = false;
let pollStartedAt = 0;
let pollGeneration = 0;
let activePollController = null;

function isStrictHostname(hostname) {
    const host = (hostname || '').toLowerCase();
    return STRICT_HOSTS.has(host) || host === 'zoom.us' || host.endsWith('.zoom.us');
}

function parseGoogleResource(url) {
    const host = url.hostname.toLowerCase();
    if (host === 'docs.google.com') {
        const match = url.pathname.match(/^\/(spreadsheets|document|presentation|forms)\/(?:u\/\d+\/)?d\/([^/]+)/i);
        if (!match) return null;
        const hashMatch = url.hash.match(/gid=(\d+)/i);
        const gid = url.searchParams.get('gid') || (hashMatch ? hashMatch[1] : null);
        return { kind: match[1].toLowerCase(), id: match[2], gid };
    }
    if (host === 'drive.google.com') {
        const folderMatch = url.pathname.match(/^\/drive\/(?:u\/\d+\/)?folders\/([^/?#]+)/i);
        if (folderMatch) return { kind: 'drive-folder', id: folderMatch[1], gid: null };
        const fileMatch = url.pathname.match(/^\/file\/d\/([^/]+)/i);
        if (fileMatch) return { kind: 'drive-file', id: fileMatch[1], gid: null };
    }
    return null;
}

function normalizeComparable(value) {
    try {
        const url = new URL(value);
        if (url.hostname === 'quranreport.vercel.app') url.searchParams.delete('_ts');
        url.searchParams.delete('usp');
        url.searchParams.delete('pli');
        url.searchParams.delete('authuser');
        const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
        const firstSegment = pathname.split('/').filter(Boolean)[0] || '';
        return {
            url,
            hrefWithoutHash: `${url.origin}${pathname}${url.search}`,
            origin: url.origin,
            pathname,
            firstSegment,
            google: parseGoogleResource(url),
            isStrictHost: isStrictHostname(url.hostname),
        };
    } catch {
        return null;
    }
}

function hasIdentityQueryParams(url) {
    for (const key of url.searchParams.keys()) {
        if (IDENTITY_QUERY_PARAMS.has(key.toLowerCase())) return true;
    }
    return false;
}

function scoreTabMatch(tab, target) {
    if (!target) return 0;
    const rawUrl = tab.url || tab.pendingUrl;
    const candidate = normalizeComparable(rawUrl);
    if (!candidate || candidate.origin !== target.origin) return 0;

    if (candidate.hrefWithoutHash === target.hrefWithoutHash) {
        if (
            !target.url.hash ||
            target.url.hash === candidate.url.hash ||
            /^#gid=\d+$/i.test(target.url.hash)
        ) {
            return 4;
        }
    }

    if (target.google && candidate.google) {
        if (target.google.kind === candidate.google.kind && target.google.id === candidate.google.id) {
            return !target.google.gid || target.google.gid === candidate.google.gid ? 4 : 3;
        }
        return 0;
    }

    if (target.url.hostname === 'quranreport.vercel.app') return 0;

    if (candidate.pathname === target.pathname && !hasIdentityQueryParams(target.url)) {
        return 2;
    }

    if (!target.isStrictHost && target.firstSegment && candidate.firstSegment === target.firstSegment) {
        return 1;
    }

    return 0;
}

function findBestMatchingTab(tabs, target) {
    let bestTab = null;
    let bestScore = 0;
    for (const item of tabs) {
        const score = scoreTabMatch(item, target);
        if (score <= 0) continue;
        if (!bestTab || score > bestScore) {
            bestTab = item;
            bestScore = score;
            continue;
        }
        if (score === bestScore) {
            if (item.active && !bestTab.active) {
                bestTab = item;
            } else if (Boolean(item.active) === Boolean(bestTab.active) && !item.discarded && bestTab.discarded) {
                bestTab = item;
            }
        }
    }
    return bestTab;
}

async function fetchWithTimeout(url, options, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function handleJob(job) {
    let found = false;
    let title = '';
    let resolvedUrl = job.url || '';
    try {
        const target = normalizeComparable(job.url);
        const tabs = await chrome.tabs.query({});
        const tab = findBestMatchingTab(tabs, target);
        if (tab && tab.id != null && tab.windowId != null) {
            const previousTitle = tab.title || '';
            // Refresh only the student portal, whose report data may have changed.
            const isPortal = Boolean(target && target.url.hostname === 'quranreport.vercel.app');
            await chrome.tabs.update(tab.id, isPortal ? { active: true, url: job.url } : { active: true });
            const platform = await chrome.runtime.getPlatformInfo().catch(() => null);
            if (platform && platform.os === 'win') {
                await chrome.windows.update(tab.windowId, { focused: true });
            } else {
                const win = await chrome.windows.get(tab.windowId);
                await chrome.windows.update(
                    tab.windowId,
                    win.state === 'minimized' ? { state: 'normal', focused: true } : { focused: true }
                );
            }
            const updatedTab = await chrome.tabs.get(tab.id).catch(() => null);
            title = (updatedTab && updatedTab.title) || previousTitle || '';
            resolvedUrl = (updatedTab && (updatedTab.url || updatedTab.pendingUrl)) || tab.url || tab.pendingUrl || job.url || '';
            found = true;
        }
    } catch (error) { console.error('Could not activate the matching tab:', error); }
    try {
        await fetchWithTimeout(
            `${BRIDGE}/result`,
            { method: 'POST', headers, body: JSON.stringify({ id: job.id, found, title, url: resolvedUrl }) },
            5000
        );
    } catch { /* Ignore transient disconnect when reporting result. */ }
}

async function poll() {
    if (polling) {
        if (Date.now() - pollStartedAt < 35000) return;
        try { activePollController?.abort(); } catch { /* ignore */ }
        polling = false;
    }
    const myGeneration = ++pollGeneration;
    polling = true;
    pollStartedAt = Date.now();
    try {
        while (myGeneration === pollGeneration) {
            pollStartedAt = Date.now();
            const controller = new AbortController();
            activePollController = controller;
            const timer = setTimeout(() => controller.abort(), 25000);
            let response;
            try {
                response = await fetch(`${BRIDGE}/next`, { method: 'POST', headers, signal: controller.signal });
            } finally {
                clearTimeout(timer);
                if (activePollController === controller) activePollController = null;
            }
            if (!response.ok) break;
            const job = await response.json();
            if (job) await handleJob(job);
        }
    } catch { /* The desktop application may not be running or the poll timed out. */ }
    finally {
        if (myGeneration === pollGeneration) {
            polling = false;
            setTimeout(poll, 2000);
        }
    }
}

chrome.alarms.create('reconnect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => poll());
chrome.runtime.onStartup.addListener(() => poll());
chrome.runtime.onInstalled.addListener(() => poll());
chrome.tabs.onActivated.addListener(() => poll());
chrome.windows.onFocusChanged.addListener(() => poll());
poll();
