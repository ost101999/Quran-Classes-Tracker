const http = require('http');
const { randomUUID } = require('crypto');

const EXTENSION_ORIGIN = 'chrome-extension://fglnbaanfedkjkciegfabjnfnocbggeh';
const PORT = 39271;

// Only the bundled extension can receive URLs. Ordinary web pages cannot read
// responses from this loopback server, including through a CORS preflight.
function createChromeTabBridge({ onFocus, port = PORT } = {}) {
    const waiters = new Set();
    const jobs = new Map();

    function getLiveWaiters() {
        const live = [];
        for (const waiter of waiters) {
            if (waiter.res.destroyed || waiter.res.writableEnded) {
                clearTimeout(waiter.timer);
                waiters.delete(waiter);
            } else {
                live.push(waiter);
            }
        }
        return live;
    }

    const server = http.createServer((req, res) => {
        if (req.headers.origin !== EXTENSION_ORIGIN || req.headers['x-tracker-extension'] !== '1') {
            res.writeHead(403).end();
            return;
        }
        res.setHeader('Access-Control-Allow-Origin', EXTENSION_ORIGIN);
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'POST' && req.url === '/next') {
            const waiter = { res, timer: setTimeout(() => finishWaiter(waiter, null), 20000) };
            waiters.add(waiter);
            req.on('close', () => { clearTimeout(waiter.timer); waiters.delete(waiter); });
        } else if (req.method === 'POST' && req.url === '/result') {
            let body = '';
            req.on('data', chunk => { body += chunk; if (body.length > 4096) req.destroy(); });
            req.on('end', () => {
                try {
                    const result = JSON.parse(body);
                    const job = jobs.get(result.id);
                    if (job) {
                        job.finish({
                            found: result.found === true,
                            title: typeof result.title === 'string' ? result.title : '',
                            url: typeof result.url === 'string' ? result.url : '',
                        });
                    }
                    res.writeHead(204).end();
                } catch { res.writeHead(400).end(); }
            });
        } else {
            res.writeHead(404).end();
        }
    });
    server.on('error', error => console.error('Chrome tab bridge unavailable:', error.message));

    function finishWaiter(waiter, job) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        if (!waiter.res.destroyed && !waiter.res.writableEnded) {
            waiter.res.writeHead(200, { 'Content-Type': 'application/json' });
            waiter.res.end(JSON.stringify(job));
        }
    }

    async function focusExisting(url) {
        // A report may be copied while the extension is reconnecting its poll.
        let activeWaiters = getLiveWaiters();
        for (let i = 0; activeWaiters.length === 0 && i < 30; i++) {
            await new Promise(resolve => setTimeout(resolve, 100));
            activeWaiters = getLiveWaiters();
        }
        if (activeWaiters.length === 0) return false;

        return new Promise(resolve => {
            let settled = false;
            let remaining = activeWaiters.length;
            const jobIds = [];

            const cleanup = () => {
                clearTimeout(timer);
                for (const jobId of jobIds) jobs.delete(jobId);
            };

            const settle = (found) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(found);
            };

            const timer = setTimeout(() => settle(false), 5000);

            for (const waiter of activeWaiters) {
                const id = randomUUID();
                jobIds.push(id);
                jobs.set(id, {
                    finish: (payload) => {
                        jobs.delete(id);
                        if (settled) return;
                        const result = typeof payload === 'object' && payload !== null
                            ? payload
                            : { found: payload === true, title: '', url: '' };
                        if (result.found) {
                            settle(true);
                            if (onFocus) {
                                Promise.resolve()
                                    .then(() => onFocus(result.title || '', { url: result.url || url }))
                                    .catch(error => console.error('Could not bring Chrome to the front:', error));
                            }
                            return;
                        }
                        remaining -= 1;
                        if (remaining <= 0) settle(false);
                    },
                });
            }

            activeWaiters.forEach((waiter, idx) => {
                finishWaiter(waiter, { id: jobIds[idx], url });
            });
        });
    }

    return {
        start: () => server.listen(port, '127.0.0.1'),
        focusExisting,
        stop: () => {
            for (const waiter of Array.from(waiters)) finishWaiter(waiter, null);
            for (const job of Array.from(jobs.values())) job.finish(false);
            jobs.clear();
            server.close();
            server.closeAllConnections();
        }
    };
}

module.exports = { createChromeTabBridge };
