const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const FULL_DEV_ENV = 'QCT_DEV_FULL';
const INSTALLED_APP_ENV = 'QCT_INSTALLED_APP_PATH';
const PREFERRED_DEV_PORT = 5179;
const ENGINE_FILES = [
    'main.js',
    'preload.js',
    'dev-mode.js',
    'app-update.js',
    'calendar-schedules.js',
    'chrome-tab-bridge.js',
    'chrome-window-focus.js',
    'sync-queue.js',
    'sync-merge.js',
    'selective-sync.js',
    'firebase-client.js',
    'firebase-patch.js',
    'firebase-hash.js',
];

function registerDevMode({ app, ipcMain, dialog, getMainWindow }) {
    let child = null;
    let active = process.env[FULL_DEV_ENV] === '1';
    let fullSource = process.env[FULL_DEV_ENV] === '1';
    let busy = false;
    let snapshot = null;
    let fullDevUrl = null;
    let activeRoot = null;
    let stopping = false;
    let restarting = false;
    let restartTimer = null;
    let restartAttempts = 0;
    let lastRestartAt = 0;
    const watchedWindows = new WeakSet();
    const installedUrl = pathToFileURL(path.join(app.getAppPath(), 'dist', 'index.html')).href;
    const handoffFile = () => path.join(app.getPath('userData'), 'dev-storage-handoff.json');

    const stop = () => {
        stopping = true;
        if (restartTimer) {
            clearTimeout(restartTimer);
            restartTimer = null;
        }
        if (child) {
            try { child.kill(); } catch { /* ignore */ }
            child = null;
        }
    };
    app.on('will-quit', stop);

    const validRoot = (root) =>
        Boolean(root) &&
        fs.existsSync(path.join(root, 'package.json')) &&
        fs.existsSync(path.join(root, 'vite.config.ts')) &&
        fs.existsSync(path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'));

    const resolveCandidate = (base) => {
        if (!base) return null;
        return [base, path.join(base, 'Project')].find(validRoot) || null;
    };

    const findRoot = () => {
        const candidates = [];
        try {
            const saved = fs.readFileSync(path.join(app.getPath('userData'), 'project-root.txt'), 'utf8').trim();
            if (saved) candidates.push(saved);
        } catch { /* ignore */ }
        try {
            const meta = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'project-meta.json'), 'utf8'));
            if (meta?.projectRoot) candidates.push(meta.projectRoot);
        } catch { /* ignore */ }
        candidates.push(app.getAppPath());
        for (const candidate of candidates) {
            const found = resolveCandidate(candidate);
            if (found) return found;
        }
        return null;
    };

    const getElectronBinary = (root) => {
        if (!root) return null;
        const bin = process.platform === 'darwin'
            ? path.join(root, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
            : path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
        return fs.existsSync(bin) ? bin : null;
    };

    const getInstalledAppPath = () => {
        if (process.env[INSTALLED_APP_ENV] && fs.existsSync(process.env[INSTALLED_APP_ENV])) {
            return process.env[INSTALLED_APP_ENV];
        }
        if (app.isPackaged) {
            return process.platform === 'darwin'
                ? path.resolve(process.execPath, '../../..')
                : process.execPath;
        }
        return null;
    };

    const fileHash = (filePath) => {
        try {
            if (!fs.existsSync(filePath)) return 'missing';
            return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
        } catch {
            return 'error';
        }
    };

    const baselineRoot = app.getAppPath();
    const baselineHashes = new Map(
        ENGINE_FILES.map((rel) => [rel, fileHash(path.join(baselineRoot, rel))])
    );

    const hasEngineChanges = (root = findRoot()) => {
        if (!root) return false;
        return ENGINE_FILES.some((rel) => {
            const base = baselineHashes.get(rel);
            const live = fileHash(path.join(root, rel));
            return base !== live;
        });
    };

    const saveStorageHandoff = (storage) => {
        if (!storage || typeof storage !== 'object') return;
        try {
            fs.writeFileSync(handoffFile(), JSON.stringify(storage), 'utf8');
        } catch { /* ignore */ }
    };

    const readAndClearStorageHandoff = () => {
        try {
            const fp = handoffFile();
            if (!fs.existsSync(fp)) return null;
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            fs.unlinkSync(fp);
            return parsed;
        } catch {
            return null;
        }
    };

    const isPortAvailable = (port) => new Promise((resolve) => {
        const server = net.createServer();
        server.once('error', () => resolve(false));
        server.listen(port, '127.0.0.1', () => {
            server.close(() => resolve(true));
        });
    });

    const freePort = () => new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });

    const pickDevPort = async (preferredPort = PREFERRED_DEV_PORT) => {
        if (preferredPort > 0 && await isPortAvailable(preferredPort)) {
            return preferredPort;
        }
        return freePort();
    };

    const waitForServer = (port, processRef) => new Promise((resolve, reject) => {
        const deadline = Date.now() + 30000;
        let ended = false;
        let pollTimer = null;
        let retryScheduled = false;

        const finish = (err) => {
            if (ended) return;
            ended = true;
            if (pollTimer) {
                clearTimeout(pollTimer);
                pollTimer = null;
            }
            if (err) reject(err);
            else resolve();
        };

        const scheduleRetry = (delayMs) => {
            if (ended || retryScheduled) return;
            retryScheduled = true;
            pollTimer = setTimeout(() => {
                pollTimer = null;
                retryScheduled = false;
                poll();
            }, delayMs);
        };

        const poll = () => {
            if (ended) return;
            if (stopping) {
                return finish(new Error('تم إيقاف خادم التطوير.'));
            }
            if (processRef.exitCode !== null || processRef.signalCode !== null) {
                return finish(new Error('توقف خادم التطوير قبل بدء التشغيل.'));
            }
            if (Date.now() > deadline) {
                return finish(new Error('انتهت مهلة تشغيل وضع التطوير.'));
            }
            const request = http.get(
                { hostname: '127.0.0.1', port, path: '/', agent: false, headers: { Connection: 'close' } },
                (response) => {
                    response.resume();
                    if (response.statusCode === 200) {
                        finish();
                    } else {
                        scheduleRetry(200);
                    }
                }
            );
            request.setTimeout(5000, () => {
                request.destroy();
                scheduleRetry(200);
            });
            request.on('error', () => scheduleRetry(100));
        };
        poll();
    });

    const attachWindowRecovery = (win) => {
        if (!win || !win.webContents || watchedWindows.has(win)) return;
        watchedWindows.add(win);
        win.webContents.on('did-fail-load', (_event, errorCode, _desc, validatedURL) => {
            if (!active || stopping || restarting) return;
            // -102 = ERR_CONNECTION_REFUSED
            if (errorCode === -102 && typeof validatedURL === 'string' && validatedURL.startsWith('http://127.0.0.1:')) {
                scheduleViteRecovery();
            }
        });
    };

    const scheduleViteRecovery = () => {
        if (stopping || !active || restarting || !activeRoot) return;
        const now = Date.now();
        if (now - lastRestartAt > 30000) restartAttempts = 0;
        if (restartAttempts >= 5) return;
        restartAttempts++;
        lastRestartAt = now;
        const delayMs = Math.min(3000, 400 * restartAttempts);
        if (restartTimer) clearTimeout(restartTimer);
        restartTimer = setTimeout(async () => {
            restartTimer = null;
            if (stopping || !active || restarting || !activeRoot) return;
            restarting = true;
            try {
                const newUrl = await startViteServer(activeRoot);
                fullDevUrl = newUrl;
                const win = getMainWindow();
                if (win && !win.isDestroyed() && active && !stopping) {
                    attachWindowRecovery(win);
                    await win.loadURL(newUrl);
                }
            } catch {
                // Retry on next failure window if still active
            } finally {
                restarting = false;
            }
        }, delayMs);
    };

    const startViteServer = async (root) => {
        stop();
        stopping = false;
        activeRoot = root;
        const port = await pickDevPort();
        const spawned = spawn(
            process.execPath,
            [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
            {
                cwd: root,
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
                stdio: 'ignore',
                windowsHide: true,
            }
        );
        child = spawned;
        spawned.on('error', () => { /* ignore */ });
        spawned.once('exit', () => {
            if (child === spawned) {
                child = null;
                scheduleViteRecovery();
            }
        });
        await waitForServer(port, spawned);
        const win = getMainWindow();
        if (win) attachWindowRecovery(win);
        return `http://127.0.0.1:${port}/`;
    };

    const delayedSpawn = (cmd, args, cwd, envObj) => {
        const helperScript = `
          const { spawn } = require('child_process');
          const cfg = JSON.parse(process.argv[1]);
          setTimeout(() => {
            try {
              const p = spawn(cfg.cmd, cfg.args, { cwd: cfg.cwd, env: cfg.env, detached: true, stdio: 'ignore', windowsHide: false });
              p.unref();
            } catch {}
          }, 400);
        `;
        const launcher = spawn(
            process.execPath,
            ['-e', helperScript, JSON.stringify({ cmd, args, cwd, env: envObj })],
            {
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
            }
        );
        launcher.unref();
    };

    const launchFullSourceProcess = (root, storage) => {
        const electronBin = getElectronBinary(root);
        if (!electronBin) return false;
        saveStorageHandoff(storage);
        const installedAppPath = getInstalledAppPath();
        const childEnv = { ...process.env, [FULL_DEV_ENV]: '1' };
        delete childEnv.ELECTRON_RUN_AS_NODE;
        delete childEnv.VITE_DEV_SERVER_URL;
        if (installedAppPath) childEnv[INSTALLED_APP_ENV] = installedAppPath;
        stop();
        try { app.releaseSingleInstanceLock?.(); } catch { /* ignore */ }
        delayedSpawn(electronBin, ['.'], root, childEnv);
        setTimeout(() => app.exit(0), 60);
        return true;
    };

    const launchInstalledProcess = (storage) => {
        const installedAppPath = getInstalledAppPath();
        if (!installedAppPath) return false;
        saveStorageHandoff(storage);
        const childEnv = { ...process.env };
        delete childEnv.ELECTRON_RUN_AS_NODE;
        delete childEnv[FULL_DEV_ENV];
        delete childEnv[INSTALLED_APP_ENV];
        delete childEnv.VITE_DEV_SERVER_URL;
        stop();
        try { app.releaseSingleInstanceLock?.(); } catch { /* ignore */ }
        if (process.platform === 'darwin') {
            delayedSpawn('open', ['-n', installedAppPath], process.cwd(), childEnv);
        } else {
            delayedSpawn(installedAppPath, [], path.dirname(installedAppPath), childEnv);
        }
        setTimeout(() => app.exit(0), 60);
        return true;
    };

    const resolveProjectRootWithDialog = async (win) => {
        let root = findRoot();
        if (root) return { root };
        const choice = await dialog.showOpenDialog(win || undefined, {
            title: 'اختر مجلد مشروع Quran Classes Tracker',
            properties: ['openDirectory'],
        });
        if (choice.canceled) return { canceled: true };
        root = resolveCandidate(choice.filePaths[0]);
        if (!root) {
            return { error: 'مجلد المشروع غير صالح أو اعتماديات التطوير غير مثبتة.' };
        }
        fs.writeFileSync(path.join(app.getPath('userData'), 'project-root.txt'), root, 'utf8');
        return { root };
    };

    const clearProjectCache = (root) => {
        const normalizedRoot = path.resolve(root) + path.sep;
        const nmPrefix = path.join(root, 'node_modules') + path.sep;
        for (const cachedKey of Object.keys(require.cache)) {
            if (cachedKey.startsWith(normalizedRoot) && !cachedKey.startsWith(nmPrefix)) {
                delete require.cache[cachedKey];
            }
        }
    };

    const requireModule = (relPath) => {
        if (active) {
            const root = findRoot();
            if (root) {
                const candidate = path.resolve(root, relPath);
                try {
                    const resolved = require.resolve(candidate);
                    if (fs.existsSync(resolved)) {
                        clearProjectCache(root);
                        return require(resolved);
                    }
                } catch { /* fallback to packaged module */ }
            }
        }
        return require(path.resolve(app.getAppPath(), relPath));
    };

    const isAvailable = () => app.isPackaged || fullSource;

    const getStatus = () => {
        const root = findRoot();
        return {
            available: isAvailable(),
            active,
            fullSource,
            mainOutdated: Boolean(active || fullSource) ? hasEngineChanges(root) : false,
            canRelaunchInstalled: Boolean(getInstalledAppPath()),
        };
    };

    ipcMain.handle('dev-mode:status', () => getStatus());

    ipcMain.handle('dev-mode:restore', () => {
        const mem = snapshot;
        snapshot = null;
        return mem || readAndClearStorageHandoff();
    });

    ipcMain.handle('dev-mode:toggle', async (event, payload) => {
        const win = getMainWindow();
        if (!isAvailable() || !win || event.sender !== win.webContents || busy) {
            return { ok: false, error: 'تعذر تغيير وضع التطوير.' };
        }
        const storage = payload && payload.__isDevAction ? payload.storage : payload;
        const requestedAction = payload && payload.__isDevAction ? payload.action : 'auto';
        busy = true;
        try {
            const resolved = await resolveProjectRootWithDialog(win);
            if (resolved.canceled) return { ok: false, canceled: true };
            if (resolved.error || !resolved.root) return { ok: false, error: resolved.error || 'تعذر تحديد مجلد المشروع.' };
            const { root } = resolved;

            if (requestedAction === 'relaunch-full' || (!active && hasEngineChanges(root) && getElectronBinary(root))) {
                if (launchFullSourceProcess(root, storage)) {
                    return { ok: true, relaunching: true };
                }
            }

            if (active && requestedAction === 'auto' && hasEngineChanges(root) && getElectronBinary(root)) {
                if (launchFullSourceProcess(root, storage)) {
                    return { ok: true, relaunching: true };
                }
            }

            if (active && fullSource) {
                if (launchInstalledProcess(storage)) {
                    return { ok: true, relaunching: true };
                }
                return { ok: false, error: 'تعذر العثور على مسار النسخة المثبتة.' };
            }

            let target = installedUrl;
            if (!active) {
                target = await startViteServer(root);
            }
            snapshot = storage;
            const entering = !active;
            setImmediate(async () => {
                try {
                    active = entering;
                    if (entering) attachWindowRecovery(win);
                    await win.loadURL(target);
                    if (!entering) stop();
                } catch {
                    stop();
                    active = false;
                    try { await win.loadURL(installedUrl); } catch { /* ignore */ }
                    dialog.showErrorBox('وضع التطوير', 'تعذر تحميل الواجهة.');
                } finally {
                    busy = false;
                }
            });
            return { ok: true };
        } catch (error) {
            stop();
            return { ok: false, error: String(error?.message || error) };
        } finally {
            if (!snapshot) busy = false;
        }
    });

    const prepareFullDevUrl = async () => {
        if (!fullSource) return null;
        const root = findRoot();
        if (!root) return null;
        try {
            fullDevUrl = await startViteServer(root);
            return fullDevUrl;
        } catch {
            return null;
        }
    };

    return {
        isActive: () => active,
        isFullSource: () => fullSource,
        requireModule,
        prepareFullDevUrl,
        getOverrideStartUrl: () => fullDevUrl,
    };
}

module.exports = { registerDevMode };
