const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { once } = require('node:events');
const puppeteer = require('puppeteer');
const { createChromeTabBridge } = require('../chrome-tab-bridge');

test('Chrome extension finds an existing tab and rejects a different URL', { timeout: 45000 }, async () => {
    const focusedTitles = [];
    const bridge = createChromeTabBridge({ onFocus: title => focusedTitles.push(title), port: 0 });
    const bridgeServer = bridge.start();
    await once(bridgeServer, 'listening');
    const bridgePort = bridgeServer.address().port;
    const site = http.createServer((_req, res) => res.end('lesson'));
    await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${site.address().port}/lesson`;
    const extension = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-extension-test-'));
    for (const file of ['manifest.json', 'background.js']) {
        const source = fs.readFileSync(path.resolve(__dirname, '../chrome-tab-extension', file), 'utf8');
        fs.writeFileSync(path.join(extension, file), source.replaceAll('39271', String(bridgePort)));
    }
    let browser;
    try {
        browser = await puppeteer.launch({
            headless: true,
            pipe: true,
            enableExtensions: [extension],
        });
        const page = await browser.newPage();
        await page.goto(url);
        await page.evaluate(() => { document.title = 'Tracker lesson test'; });
        await browser.waitForTarget(target => target.type() === 'service_worker' && target.url().includes('fglnbaanfedkjkciegfabjnfnocbggeh'));
        let found = false;
        for (let i = 0; i < 30 && !found; i++) {
            await new Promise(resolve => setTimeout(resolve, 200));
            found = await bridge.focusExisting(url);
        }
        assert.equal(found, true);
        assert.deepEqual(focusedTitles, ['Tracker lesson test']);

        // Allow the extension to reconnect its long poll after returning the result.
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.equal(await bridge.focusExisting(`${url}-different`), false);

        const portal = await browser.newPage();
        await portal.setRequestInterception(true);
        portal.on('request', request => request.respond({ status: 200, body: 'portal' }));
        await portal.goto('https://quranreport.vercel.app/student?_ts=1');
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.equal(await bridge.focusExisting('https://quranreport.vercel.app/student?_ts=2'), true);
        await portal.waitForFunction(() => location.search.includes('_ts=2'));
        assert.equal((await browser.pages()).filter(item => item.url().startsWith('https://quranreport.vercel.app/student')).length, 1);

        // Google Sheets document ID reuse across ?gid=0#gid=0 and ?usp=sharing.
        const sheet = await browser.newPage();
        await sheet.setRequestInterception(true);
        sheet.on('request', request => request.respond({ status: 200, contentType: 'text/html', body: '<title>Student Sheet - Google Sheets</title>' }));
        await sheet.goto('https://docs.google.com/spreadsheets/d/abc123XYZ/edit?gid=0#gid=0');
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.equal(await bridge.focusExisting('https://docs.google.com/spreadsheets/d/abc123XYZ/edit?usp=sharing'), true);
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.equal(await bridge.focusExisting('https://docs.google.com/spreadsheets/d/def456UVW/edit?usp=sharing'), false);

        // Academy portal subpath reuse.
        const academy = await browser.newPage();
        await academy.setRequestInterception(true);
        academy.on('request', request => request.respond({ status: 200, contentType: 'text/html', body: '<title>Aya Institute</title>' }));
        await academy.goto('https://system.ayainstitute.com/teacher/classes');
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.equal(await bridge.focusExisting('https://system.ayainstitute.com/teacher/home'), true);

        const denied = await fetch(`http://127.0.0.1:${bridgePort}/next`, { method: 'POST' });
        assert.equal(denied.status, 403);
    } catch (error) {
        console.error(error);
        throw error;
    } finally {
        if (browser) await browser.close();
        bridge.stop();
        site.closeAllConnections();
        await new Promise(resolve => site.close(resolve));
        fs.unlinkSync(path.join(extension, 'manifest.json'));
        fs.unlinkSync(path.join(extension, 'background.js'));
        fs.rmdirSync(extension);
    }
});

test('Chrome tab bridge dispatches across multiple waiters and invokes onFocus even with empty title', { timeout: 15000 }, async () => {
    const focusCalls = [];
    const bridge = createChromeTabBridge({
        onFocus: (title, meta) => focusCalls.push({ title, meta }),
        port: 0,
    });
    const bridgeServer = bridge.start();
    await once(bridgeServer, 'listening');
    const bridgePort = bridgeServer.address().port;
    const headers = {
        Origin: 'chrome-extension://fglnbaanfedkjkciegfabjnfnocbggeh',
        'X-Tracker-Extension': '1',
    };
    const targetUrl = 'https://system.ayainstitute.com/teacher/home';

    try {
        const waiter1Promise = fetch(`http://127.0.0.1:${bridgePort}/next`, { method: 'POST', headers }).then(r => r.json());
        const waiter2Promise = fetch(`http://127.0.0.1:${bridgePort}/next`, { method: 'POST', headers }).then(r => r.json());

        const focusPromise = bridge.focusExisting(targetUrl);
        const [job1, job2] = await Promise.all([waiter1Promise, waiter2Promise]);

        await fetch(`http://127.0.0.1:${bridgePort}/result`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ id: job1.id, found: false, title: '' }),
        });
        await fetch(`http://127.0.0.1:${bridgePort}/result`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ id: job2.id, found: true, title: '', url: targetUrl }),
        });

        assert.equal(await focusPromise, true);
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.deepEqual(focusCalls, [{ title: '', meta: { url: targetUrl } }]);
    } finally {
        bridge.stop();
    }
});
