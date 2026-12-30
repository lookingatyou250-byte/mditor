const { app, BrowserWindow, Menu, dialog, ipcMain, shell, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { fileURLToPath, pathToFileURL } = require('url');
const { execFile } = require('child_process');
const { randomUUID } = require('node:crypto');
const fileTypes = require('./js/core/fileTypes');
const review = require('./js/core/review-store');

// Opt-in, isolated CDP smoke tests only. Refuse mismatched arguments rather
// than opening a test document or taking a lock in the user's real profile.
function configureHiddenQA() {
    if (!process.argv.includes('--mditor-qa-hidden')) return false;
    const value = name => app.commandLine.getSwitchValue(name);
    const profile = value('user-data-dir'), port = Number(value('remote-debugging-port'));
    if (!path.isAbsolute(profile) || value('remote-debugging-address') !== '127.0.0.1' ||
        !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid isolated QA switches');
    const temp = fs.realpathSync(os.tmpdir());
    const parts = path.relative(os.tmpdir(), profile).split(path.sep);
    const names = parts[0] === '..' ? path.relative(temp, profile).split(path.sep) : parts;
    if (names.length < 2 || !/^mditor-qa-[\w-]{4,}$/.test(names[0]) || names.some(n => !/^[\w-]+$/.test(n))) {
        throw new Error('Expected an isolated temporary QA profile');
    }
    let dir = temp;
    for (const [index, name] of names.entries()) {
        dir = path.join(dir, name);
        if (index && !fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
        const stat = fs.lstatSync(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid &&
            (stat.uid !== process.getuid() || (!index && (stat.mode & 0o077))))) {
            throw new Error('Unexpected QA profile location');
        }
    }
    app.setPath('userData', dir);
    app.setPath('sessionData', dir);
    if (process.platform === 'darwin') app.dock.hide();
    return true;
}
let hiddenQA;
try { hiddenQA = configureHiddenQA(); } catch { app.exit(1); }
const recordRecent = file => { if (!hiddenQA) app.addRecentDocument(file); };

const reviewHistory = require('./js/core/review-history').createHistory(app.getPath('userData'));
const reviewRequests = require('./js/core/review-requests').createRequests(app.getPath('temp'), sendToDsh);
const { applyToBase } = require('./js/core/review-diff');

function bindFile(state, file, content, diskHash) {
    if (!state) return;
    if (state.filePath !== file) reviewRequests.close(state);
    state.filePath = file;
    state.logicalHash = review.isMarkdown(file) && typeof content === 'string' ? review.hash(content) : null;
    state.fileHash = diskHash || state.logicalHash;
    state.reviewToken = null;
}

// Peers explicitly reload; never advance their optimistic token on a notice.
function notifyReviewChange(senderId, file) {
    for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed() || win.webContents.id === senderId) continue;
        const target = windowStates.get(win.webContents.id)?.filePath;
        if (target && path.resolve(target) === path.resolve(file)) {
            try { win.webContents.send('review-changed', { filePath: target }); } catch { /* window closed */ }
        }
    }
}

function reviewWindow(event, file) {
    const state = windowStates.get(event.sender.id);
    if (!state || !event.senderFrame || event.senderFrame !== event.sender.mainFrame) throw new Error('无效的文件窗口');
    review.bound(state.filePath, file);
    return state;
}

function reviewIPC(operation, event, file, ...args) {
    try {
        const state = reviewWindow(event, file);
        if (operation === 'save' && (!state.reviewToken || state.reviewToken !== args[0])) throw new Error('修订版本已过期，请重新打开文件。');
        const result = operation === 'load' ? review.load(state.filePath, file, args[0])
            : review.save(state.filePath, file, args[0], args[1], args[2], args[3], reviewHistory.snapshot);
        state.reviewToken = result.token;
        const source = operation === 'load' ? args[0] : args[2];
        state.logicalHash = review.hash(source);
        state.fileHash = result.diskHash;
        delete result.diskHash;
        if (operation === 'save') {
            if (args[1] !== source) state.lastSelfWriteTime = Date.now();
            if (args[0] !== result.token) notifyReviewChange(event.sender.id, file);
        }
        return result;
    } catch (e) {
        return { ok: false, token: null, ...(operation === 'load' ? { items: [] } : {}), error: e.message };
    }
}
ipcMain.handle('review-load', (event, ...args) => reviewIPC('load', event, ...args));
ipcMain.handle('review-save', (event, ...args) => reviewIPC('save', event, ...args));

function historyIPC(operation, event, file, id) {
    try {
        reviewWindow(event, file);
        if (operation === 'list') return { ok: true, versions: reviewHistory.list(file) };
        if (operation === 'read') return { ok: true, ...reviewHistory.read(file, id) };
        reviewHistory.clear(file);
        return { ok: true };
    } catch {
        return { ok: false, ...(operation === 'list' ? { versions: [] } : {}),
            error: operation === 'clear' ? '未能清空当前文档的本地版本。' : '本地版本不可用，请检查当前文档。' };
    }
}
ipcMain.handle('review-versions', (event, file) => historyIPC('list', event, file));
ipcMain.handle('review-version', (event, file, id) => historyIPC('read', event, file, id));
ipcMain.handle('review-clear-versions', (event, file) => historyIPC('clear', event, file));

ipcMain.handle('review-compare-file', async (event, file, dropped) => {
    try {
        const state = reviewWindow(event, file);
        const win = BrowserWindow.fromWebContents(event.sender);
        if (!win || win.isDestroyed()) return { ok: false, error: '窗口不可用。' };
        let other = dropped;
        if (other === undefined) {
            const result = await dialog.showOpenDialog(win, {
                title: '选择另一份 Markdown 稿件', properties: ['openFile'],
                filters: [{ name: 'Markdown', extensions: [...fileTypes.MARKDOWN_EXTS].map(ext => ext.slice(1)) }]
            });
            if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
            if (win.isDestroyed() || reviewWindow(event, file) !== state) return { ok: false, error: '当前文档已切换。' };
            other = result.filePaths[0];
        }
        if (!review.isMarkdown(other) || path.resolve(other) === path.resolve(file)) return { ok: false, error: '请选择另一份 Markdown 稿件。' };
        const { base, items } = review.readForComparison(other);
        return { ok: true, current: applyToBase(base, items), fileName: path.basename(other) };
    } catch {
        return { ok: false, error: '无法比较，请检查当前文档和所选稿件是否为有效的 Markdown 文件。' };
    }
});

async function requestIPC(operation, event, file, value, instruction) {
    try {
        const state = reviewWindow(event, file);
        return await reviewRequests[operation](state, path.resolve(file), value, instruction);
    } catch {
        return { ok: false, error: '无法处理此 AI 请求，请检查当前文档。' };
    }
}
ipcMain.handle('review-ask', (event, file, selection, instruction) => requestIPC('ask', event, file, selection, instruction));
ipcMain.handle('review-reply', (event, file, id) => requestIPC('reply', event, file, id));
ipcMain.handle('review-cancel', (event, file, id) => requestIPC('cancel', event, file, id));
app.on('will-quit', () => reviewRequests.close());

const MAX_TEXT_FILE_BYTES = 20 * 1024 * 1024; // 20 MB 防卡死保护

/**
 * 安全读取纯文本 / Markdown / 代码 / 配置 / CSV 文件，自动拦截二进制文件
 */
function readTextFileSafe(filePath) {
    if (!filePath || !fs.existsSync(filePath)) {
        return { ok: false, error: '文件不存在' };
    }
    if (fileTypes.isKnownBinary(filePath)) {
        return { ok: false, error: '不支持打开二进制或非文本文件' };
    }
    try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) {
            return { ok: false, error: '目标不是普通文件' };
        }
        if (stat.size > MAX_TEXT_FILE_BYTES) {
            return { ok: false, error: '文件超过 20 MB，为保持轻量流畅已跳过打开' };
        }
        const buf = fs.readFileSync(filePath);
        if (fileTypes.isBinaryBuffer(buf)) {
            return { ok: false, error: '检测到二进制内容，不支持打开此类文件' };
        }
        const raw = buf.toString('utf-8');
        if (!review.isMarkdown(filePath)) return { ok: true, content: raw };
        if (!Buffer.from(raw).equals(buf)) throw new Error('Markdown 文件不是有效的 UTF-8 文本。');
        return { ok: true, content: review.decode(raw).base, diskHash: review.hash(buf) };
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

// ========== 单实例模式 ==========
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
    // 已经有一个实例在运行，立即退出
    app.exit(0);
}

/**
 * 判断命令行参数是否为需要打开的目标文档文件（排除 electron/mditor 可执行文件自身与内部包）
 */
function resolveLaunchDocPath(arg, baseDir) {
    const cleaned = String(arg || '').replace(/^"|"$/g, '').trim();
    if (!cleaned || cleaned.startsWith('--') || cleaned.startsWith('-')) return null;
    const lower = cleaned.toLowerCase();
    if (lower.endsWith('.exe') || lower.endsWith('.asar') || lower.endsWith('main.js')) return null;
    try {
        const normalizedPath = baseDir ? path.resolve(baseDir, cleaned) : path.resolve(cleaned);
        if (normalizedPath === process.execPath) return null;
        const stat = fs.statSync(normalizedPath);
        if (stat.isFile()) {
            return normalizedPath;
        }
    } catch {
        return null;
    }
    return null;
}

// 监听第二个实例的启动（只有获得锁的实例会到达这里）
app.on('second-instance', (event, commandLine, workingDirectory) => {
    // 从命令行参数中提取文件路径
    const args = commandLine.slice(1);
    let filePath = null;
    for (const arg of args) {
        const resolved = resolveLaunchDocPath(arg, workingDirectory);
        if (resolved) {
            filePath = resolved;
            break;
        }
    }
    // 创建或复用窗口
    if (filePath) {
        openFileInApp(filePath);
    } else {
        createWindow(null);
    }
});

// ========== 多窗口状态管理 ==========
// 每个窗口维护自己的状态（通过 webContents.id 关联）
const windowStates = new Map();

/**
 * 清理指定窗口的文件监听
 */
function clearWindowWatcher(state) {
    if (!state) return;
    if (state.watchDebounce) {
        clearTimeout(state.watchDebounce);
        state.watchDebounce = null;
    }
    if (state.watcher) {
        try {
            state.watcher.close();
        } catch {
            // ignore
        }
        state.watcher = null;
    }
    state.watchedPath = null;
}

/**
 * 监听当前窗口打开的文件，实现外部修改自动热刷新
 */
function watchWindowFile(win, filePath) {
    if (!win || win.isDestroyed()) return;
    const state = windowStates.get(win.webContents.id);
    if (!state) return;

    if (!filePath || !fs.existsSync(filePath)) {
        clearWindowWatcher(state);
        return;
    }

    const normalized = path.normalize(filePath);
    if (state.watchedPath === normalized && state.watcher) {
        return;
    }

    clearWindowWatcher(state);
    state.watchedPath = normalized;

    const dir = path.dirname(normalized);
    const targetName = path.basename(normalized).toLowerCase();

    try {
        // 监听所在目录比直接监听单文件更稳健（兼容原子保存 / 先写临时文件再 rename）
        state.watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
            if (filename && path.basename(filename.toString()).toLowerCase() !== targetName) {
                return;
            }
            if (state.watchDebounce) {
                clearTimeout(state.watchDebounce);
            }
            state.watchDebounce = setTimeout(() => {
                if (win.isDestroyed()) return;
                if (!fs.existsSync(normalized)) return;
                try {
                    const result = readTextFileSafe(normalized);
                    if (review.isMarkdown(normalized)) {
                        if (result.diskHash === state.fileHash) return;
                        // Pending-only changes can leave the logical base identical.
                        // Never advance this window's optimistic baseline on a notification.
                        if (!result.ok || review.hash(result.content) === state.logicalHash) {
                            win.webContents.send('review-changed', { filePath: normalized });
                            return;
                        }
                    } else if (Date.now() - (state.lastSelfWriteTime || 0) < 900) return;
                    if (!result.ok) return;
                    const content = result.content;
                    win.webContents.send('file-externally-changed', {
                        filePath: normalized,
                        fileName: path.basename(normalized),
                        content
                    });
                } catch {
                    // 文件可能正处于写入中，忽略瞬时读取错误
                }
            }, 250);
        });
        state.watcher.on('error', () => {
            clearWindowWatcher(state);
        });
    } catch (e) {
        console.error('Failed to watch file:', e);
        clearWindowWatcher(state);
    }
}

// ========== 全局主题状态 ==========
const settingsPath = path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
    try {
        if (fs.existsSync(settingsPath)) {
            return JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
        }
    } catch (e) {
        console.error('Failed to load settings:', e);
    }
    return { theme: 'light' };
}

function saveSettings(settings) {
    try {
        fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    } catch (e) {
        console.error('Failed to save settings:', e);
    }
}

let globalSettings = loadSettings();

// ========== 捕获启动参数 ==========
let launchFilePath = null;
{
    const args = process.argv.slice(app.isPackaged ? 1 : 2);
    for (const arg of args) {
        const resolved = resolveLaunchDocPath(arg, process.cwd());
        if (resolved) {
            launchFilePath = resolved;
            break;
        }
    }
}

/**
 * 在已有空闲窗口打开文件或创建新窗口
 */
function openFileInApp(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return;
    const normalized = path.normalize(filePath);

    // 1. 若已有窗口正打开同一文件，直接聚焦该窗口
    for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue;
        const state = windowStates.get(win.webContents.id);
        if (state && state.filePath === normalized) {
            if (hiddenQA) return;
            if (win.isMinimized()) win.restore();
            win.focus();
            return;
        }
    }

    // An unassociated window can contain a live untitled draft. Never replace it.
    // Open Finder/Explorer requests in a separate window unless already open.
    createWindow(normalized);
}

// macOS: open-file 事件
app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (app.isReady()) {
        openFileInApp(filePath);
    } else {
        launchFilePath = filePath;
    }
});

const THEME_BG_COLORS = {
    light: '#F4F1EA',
    paper: '#FCFCFB',
    sage: '#EDF2EC',
    dark: '#21201C',
    midnight: '#161B22',
    pine: '#19231E'
};

// ========== 窗口创建 ==========
function createWindow(filePathToOpen = null) {
    const win = new BrowserWindow({
        width: 1060,
        height: 740,
        minWidth: 600,
        minHeight: 400,
        frame: false,  // 无边框窗口
        titleBarStyle: 'hidden',
        trafficLightPosition: { x: 14, y: 11 },  // macOS 红绿灯垂直居中于 38px 标题栏
        backgroundColor: THEME_BG_COLORS[globalSettings.theme] || '#F4F1EA',  // 匹配当前主题背景防止启动闪烁
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            preload: path.join(__dirname, 'preload.js')
        },
        icon: path.join(__dirname, 'assets/icon.png'),
        show: false
    });

    // 初始化窗口状态
    windowStates.set(win.webContents.id, {
        filePath: filePathToOpen,
        pendingFile: filePathToOpen,
        watcher: null,
        watchedPath: null,
        watchDebounce: null,
        lastSelfWriteTime: 0
    });

    // 拦截外部链接与意外导航，防止窗口离开 index.html 导致卡死或唤起系统记事本
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (url && (url.startsWith('https://') || url.startsWith('http://') || url.startsWith('mailto:'))) {
            shell.openExternal(url);
        }
        return { action: 'deny' };
    });

    win.webContents.on('will-navigate', (event, url) => {
        // 只允许应用自身的 index.html（如刷新），阻止任何其他页面/本地文件导航
        const indexUrl = pathToFileURL(path.join(__dirname, 'index.html')).href;
        if (url === indexUrl || url.startsWith(indexUrl + '#') || url.startsWith(indexUrl + '?')) {
            return;
        }
        event.preventDefault();
        if (url && (url.startsWith('https://') || url.startsWith('http://') || url.startsWith('mailto:'))) {
            shell.openExternal(url);
        }
    });

    win.loadFile('index.html');

    win.once('ready-to-show', () => {
        if (!hiddenQA) win.show();
    });

    // 保存 ID 用于清理（因为 closed 事件时 webContents 已销毁）
    const webContentsId = win.webContents.id;

    // A second close during an async save/prompt must not bypass the first.
    let closePending = false;
    win.on('close', async (e) => {
        e.preventDefault();
        if (closePending) return;
        closePending = true;
        try {
            const canClose = await win.webContents.executeJavaScript(
                '(window.app && typeof window.app._handleWindowClose === "function") ? window.app._handleWindowClose() : true'
            );
            if (canClose === true && !win.isDestroyed()) win.destroy();
        } catch (error) {
            console.error('检查关闭条件失败，已保留窗口:', error);
        } finally { closePending = false; }
    });

    // 窗口关闭时清理状态和文件监听
    win.on('closed', () => {
        const state = windowStates.get(webContentsId);
        if (state) reviewRequests.close(state);
        clearWindowWatcher(state);
        windowStates.delete(webContentsId);
    });

    // 全屏状态变化通知渲染进程（用于 macOS 红绿灯占位内边距调整）
    win.on('enter-full-screen', () => {
        if (!win.isDestroyed()) {
            win.webContents.send('fullscreen-changed', true);
        }
    });

    win.on('leave-full-screen', () => {
        if (!win.isDestroyed()) {
            win.webContents.send('fullscreen-changed', false);
        }
    });

    // 隐藏菜单栏（Windows/Linux）
    if (process.platform !== 'darwin') {
        win.setMenuBarVisibility(false);
        win.setAutoHideMenuBar(true);
    }

    return win;
}

// ========== IPC 处理 ==========
// Renderer 拉取初始文件
ipcMain.handle('get-initial-file', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const state = windowStates.get(event.sender.id);
    if (state && state.pendingFile && fs.existsSync(state.pendingFile)) {
        const target = state.pendingFile;
        state.pendingFile = null;  // 消费一次
        const readRes = readTextFileSafe(target);
        if (!readRes.ok) {
            state.filePath = null;
            return { error: readRes.error };
        }
        bindFile(state, target, readRes.content, readRes.diskHash);
        recordRecent(state.filePath);
        watchWindowFile(win, state.filePath);
        return {
            content: readRes.content,
            fileName: path.basename(target),
            filePath: target
        };
    }
    return null;
});

// 打开文件对话框（支持 Markdown、代码、配置、日志、CSV 等所有纯文本）
ipcMain.handle('open-file-dialog', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win, {
        properties: ['openFile'],
        filters: [
            { name: '所有文本与代码', extensions: fileTypes.getAllSupportedExtensions() },
            { name: 'Markdown 文档', extensions: ['md', 'markdown', 'mdx', 'mkd'] },
            { name: '代码与配置', extensions: ['js', 'ts', 'jsx', 'tsx', 'json', 'py', 'sh', 'css', 'html', 'yml', 'yaml', 'toml', 'sql', 'swift', 'go', 'rs'] },
            { name: '纯文本 / 日志 / 表格', extensions: ['txt', 'log', 'csv', 'tsv', 'ini', 'conf', 'env'] },
            { name: '所有文件', extensions: ['*'] }
        ]
    });

    if (!result.canceled && result.filePaths.length > 0) {
        const filePath = result.filePaths[0];
        const readRes = readTextFileSafe(filePath);
        if (!readRes.ok) {
            return { error: readRes.error };
        }
        const state = windowStates.get(event.sender.id);
        bindFile(state, filePath, readRes.content, readRes.diskHash);
        recordRecent(filePath);
        watchWindowFile(win, filePath);
        return {
            content: readRes.content,
            fileName: path.basename(filePath),
            filePath
        };
    }
    return null;
});

// 打开文件夹对话框
ipcMain.handle('open-folder-dialog', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win, {
        properties: ['openDirectory']
    });

    if (!result.canceled && result.filePaths.length > 0) {
        return { folderPath: result.filePaths[0] };
    }
    return null;
});

// 检查路径类型（用于拖拽文件或文件夹）
ipcMain.handle('stat-path', async (_event, targetPath) => {
    try {
        if (!targetPath || !fs.existsSync(targetPath)) return null;
        const stat = fs.statSync(targetPath);
        return {
            isFile: stat.isFile(),
            isDirectory: stat.isDirectory(),
            path: path.normalize(targetPath),
            name: path.basename(targetPath),
            ...(stat.isFile() ? { size: stat.size, modifiedAt: stat.mtime.toISOString() } : {})
        };
    } catch {
        return null;
    }
});

// 递归列出指定目录下的 Markdown 与纯文本/代码文件（用于 Cmd/Ctrl+P 快速跳转）
ipcMain.handle('list-markdown-files', async (_event, rootDir) => {
    if (!rootDir || !fs.existsSync(rootDir)) return [];
    const ignoredDirs = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.cache', '.obsidian', '.claude', '__pycache__', '.venv', 'venv', 'target']);
    const results = [];
    const maxFiles = 600;
    const maxDepth = 4;

    function walk(dir, depth) {
        if (depth > maxDepth || results.length >= maxFiles) return;
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (results.length >= maxFiles) break;
            if (entry.name.startsWith('.') && entry.name !== '.env' && entry.name !== '.gitignore') continue;
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!ignoredDirs.has(entry.name)) {
                    walk(fullPath, depth + 1);
                }
            } else if (entry.isFile()) {
                if (fileTypes.isSupportedTextFile(entry.name)) {
                    results.push({
                        name: entry.name,
                        path: fullPath,
                        relativePath: path.relative(rootDir, fullPath)
                    });
                }
            }
        }
    }

    walk(rootDir, 0);
    return results;
});

// 导出当前文档为 PDF
ipcMain.handle('export-pdf', async (event, defaultName) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return { success: false, error: '窗口不可用' };

    const state = windowStates.get(event.sender.id);
    const baseName = (defaultName || (state?.filePath ? path.basename(state.filePath, path.extname(state.filePath)) : 'document')).replace(/\.[^.]+$/, '');
    const defaultDir = state?.filePath ? path.dirname(state.filePath) : app.getPath('documents');

    const saveResult = await dialog.showSaveDialog(win, {
        title: '导出为 PDF',
        defaultPath: path.join(defaultDir, `${baseName}.pdf`),
        filters: [{ name: 'PDF 文档', extensions: ['pdf'] }]
    });

    if (saveResult.canceled || !saveResult.filePath) {
        return { success: false, canceled: true };
    }

    try {
        const pdfBuffer = await win.webContents.printToPDF({
            printBackground: true,
            pageSize: 'A4',
            margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 }
        });
        if (path.extname(saveResult.filePath).toLowerCase() !== '.pdf') throw new Error('导出文件必须使用 .pdf 扩展名。');
        review.guardOrdinary(saveResult.filePath);
        fs.writeFileSync(saveResult.filePath, pdfBuffer);
        return {
            success: true,
            filePath: saveResult.filePath,
            fileName: path.basename(saveResult.filePath)
        };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// 保存文件
ipcMain.handle('save-file', async (event, { content, forceDialog, expectedPath }) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const state = windowStates.get(event.sender.id);
    const currentPath = state?.filePath;
    if (!state || (expectedPath !== undefined && expectedPath !== currentPath)) return { success: false, error: '当前文件已切换，未保存。' };
    const initialHash = state.fileHash, initialToken = state.reviewToken;
    try {
        if (currentPath && forceDialog) review.transferSource(currentPath, initialHash, initialToken, content);
        else {
            review.guardOrdinary(currentPath);
            if (currentPath) review.guardBaseline(currentPath, initialHash, initialToken);
        }
    } catch (e) { return { success: false, error: e.message }; }

    // 如果有当前文件路径且不强制弹窗，直接保存
    if (currentPath && !forceDialog) {
        try {
            review.writeOrdinary(currentPath, content, state.fileHash);
            bindFile(state, currentPath, content);
            state.lastSelfWriteTime = Date.now();
            watchWindowFile(win, currentPath);
            return { success: true, filePath: currentPath, fileName: path.basename(currentPath) };
        } catch (e) {
            return { success: false, error: e.message };
        }
    }

    // 否则弹出另存为对话框
    const result = await dialog.showSaveDialog(win, {
        defaultPath: currentPath || 'untitled.md',
        filters: [
            { name: 'Markdown', extensions: ['md'] },
            { name: 'All Files', extensions: ['*'] }
        ]
    });

    if (result.canceled) {
        return { success: false, canceled: true };
    }

    try {
        if (state.filePath !== currentPath || state.fileHash !== initialHash || state.reviewToken !== initialToken) throw new Error('文件在另存过程中发生变更，请重新操作。');
        const raw = currentPath ? review.transferSource(currentPath, initialHash, initialToken, content) : null;
        if (raw !== null) {
            const token = review.copyMarked(currentPath, result.filePath, raw);
            bindFile(state, result.filePath, content, initialHash);
            state.reviewToken = token;
        } else {
            review.writeOrdinary(result.filePath, content, result.filePath === currentPath ? state.fileHash : undefined);
            bindFile(state, result.filePath, content);
        }
        state.lastSelfWriteTime = Date.now();
        recordRecent(result.filePath);
        watchWindowFile(win, result.filePath);
        return { success: true, filePath: result.filePath, fileName: path.basename(result.filePath) };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// 同步当前窗口文件路径（拖拽打开 / 新建空白文件时调用）
ipcMain.handle('set-current-file', async (event, filePath) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const state = windowStates.get(event.sender.id);
    if (!state) return false;

    if (filePath && fs.existsSync(filePath)) {
        const readRes = readTextFileSafe(filePath);
        if (!readRes.ok) return false;
        bindFile(state, path.normalize(filePath), readRes.content, readRes.diskHash);
        recordRecent(state.filePath);
        watchWindowFile(win, state.filePath);
        return true;
    }

    bindFile(state, null, null);
    clearWindowWatcher(state);
    return true;
});

// 获取应用版本号
ipcMain.handle('get-app-version', () => {
    return require('./package.json').version;
});

// 新建窗口
ipcMain.on('new-window', () => {
    createWindow();
});

// 打开外部链接
ipcMain.handle('open-external', async (event, url) => {
    if (url && (url.startsWith('https://') || url.startsWith('http://') || url.startsWith('mailto:'))) {
        await shell.openExternal(url);
        return true;
    }
    return false;
});

// 解析并打开文档内部的本地链接（.md 链接在 mditor 内直接打开，非 md 文件交由系统打开）
ipcMain.handle('open-local-link', async (event, { href, baseDir, openInNewWindow }) => {
    if (!href) return { ok: false, error: '无效链接' };

    const win = BrowserWindow.fromWebContents(event.sender);
    const state = windowStates.get(event.sender.id);
    const rawHref = String(href).trim();

    // 分离 #锚点 和 ?查询参数
    let pathPart = rawHref;
    let hash = '';
    const hashIdx = pathPart.indexOf('#');
    if (hashIdx >= 0) {
        hash = pathPart.slice(hashIdx + 1);
        pathPart = pathPart.slice(0, hashIdx);
    }
    const queryIdx = pathPart.indexOf('?');
    if (queryIdx >= 0) {
        pathPart = pathPart.slice(0, queryIdx);
    }

    let resolvedPath = null;
    try {
        if (/^file:/i.test(pathPart)) {
            resolvedPath = fileURLToPath(pathPart);
        } else {
            let decoded = pathPart;
            try {
                decoded = decodeURIComponent(pathPart);
            } catch {
                decoded = pathPart;
            }
            if (path.isAbsolute(decoded) || /^[a-zA-Z]:[\\/]/.test(decoded)) {
                resolvedPath = path.normalize(decoded);
            } else {
                const anchorDir = baseDir || (state?.filePath ? path.dirname(state.filePath) : null);
                if (!anchorDir) {
                    return { ok: false, error: '当前文档尚未保存，无法解析相对路径链接' };
                }
                resolvedPath = path.resolve(anchorDir, decoded);
            }
        }
    } catch (e) {
        return { ok: false, error: `链接路径无效: ${e.message}` };
    }

    // 如果路径不带扩展名但存在同名 .md 文件，自动补全 .md
    if (!fs.existsSync(resolvedPath) && fs.existsSync(`${resolvedPath}.md`)) {
        resolvedPath = `${resolvedPath}.md`;
    }

    if (!fs.existsSync(resolvedPath)) {
        return { ok: false, error: `找不到链接目标: ${path.basename(resolvedPath)}` };
    }

    let stat;
    try {
        stat = fs.statSync(resolvedPath);
    } catch (e) {
        return { ok: false, error: e.message };
    }

    if (stat.isDirectory()) {
        return { ok: true, kind: 'directory', folderPath: resolvedPath };
    }

    if (fileTypes.isSupportedTextFile(resolvedPath)) {
        if (openInNewWindow) {
            createWindow(resolvedPath);
            return { ok: true, kind: 'new-window', filePath: resolvedPath };
        }
        const readRes = readTextFileSafe(resolvedPath);
        if (!readRes.ok) {
            return { ok: false, error: readRes.error };
        }
        bindFile(state, resolvedPath, readRes.content, readRes.diskHash);
        recordRecent(resolvedPath);
        watchWindowFile(win, resolvedPath);
        return {
            ok: true,
            kind: 'markdown',
            content: readRes.content,
            fileName: path.basename(resolvedPath),
            filePath: resolvedPath,
            hash: hash ? decodeURIComponent(hash) : ''
        };
    }

    // 非文本文件（如 PDF / 图片 / DOCX 等）交由系统默认应用安全打开
    const errMsg = await shell.openPath(resolvedPath);
    if (errMsg) {
        return { ok: false, error: `无法打开文件: ${errMsg}` };
    }
    return { ok: true, kind: 'external-file', filePath: resolvedPath };
});

// 复制文本到系统剪贴板
ipcMain.handle('copy-text', async (_event, text) => {
    try {
        clipboard.writeText(String(text || ''));
        return { success: true };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// 定位随安装包附带的本机 AI（DSH）桥接插件目录（供新电脑快速配置）
function resolveDshBridgePluginDir() {
    const candidates = [
        path.join(process.resourcesPath || '', 'dsh-plugin'),
        path.join(__dirname, 'dsh-plugin')
    ];
    for (const dir of candidates) {
        if (dir && fs.existsSync(path.join(dir, 'package.json'))) {
            return dir;
        }
    }
    return null;
}

ipcMain.handle('get-ai-bridge-info', async () => {
    const dir = resolveDshBridgePluginDir();
    const inboxDir = path.join(os.homedir(), '.mditor', 'dsh-inbox');
    return {
        success: Boolean(dir),
        pluginDir: dir || '',
        inboxDir,
        platform: process.platform,
        appVersion: require('./package.json').version,
        error: dir ? null : '未找到内置桥接插件目录'
    };
});

ipcMain.handle('reveal-ai-bridge-plugin', async () => {
    const dir = resolveDshBridgePluginDir();
    if (!dir) {
        return { success: false, error: '未找到内置桥接插件目录' };
    }
    shell.showItemInFolder(path.join(dir, 'package.json'));
    clipboard.writeText(dir);
    return { success: true, dir };
});

// 一键发送到本机 AI；只有旧版普通引用使用剪贴板兜底，修订选区仅投递草稿。
ipcMain.handle('send-to-dsh', (_event, payload) => sendToDsh(payload));

function withdrawDraft(file, checksum, size) {
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (info?.isFile() && info.nlink === 1 && info.size === size && review.hash(fs.readFileSync(file)) === checksum) {
        fs.unlinkSync(file);
    }
}

async function sendToDsh(payload, { id = `mditor-${Date.now()}-${randomUUID()}`, copy = true, onQueued } = {}) {
    const prompt = String(payload?.prompt || '').trim();
    if (!prompt) {
        return { success: false, error: '内容为空' };
    }

    const filePath = payload?.filePath || null;
    const cwd = payload?.cwd || (filePath ? path.dirname(filePath) : null);

    try {
        if (copy && !hiddenQA) clipboard.writeText(prompt);

        // 2. 原子写入 ~/.mditor/dsh-inbox/*.json，由 DSH mditor-bridge 插件即时消费并填入新对话草稿
        const inboxDir = hiddenQA ? path.join(app.getPath('userData'), 'dsh-inbox')
            : path.join(os.homedir(), '.mditor', 'dsh-inbox');
        fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
        if (!fs.lstatSync(inboxDir).isDirectory()) throw new Error('草稿目录不可用。');
        const tmpFile = path.join(inboxDir, `${id}.tmp`);
        const jsonFile = path.join(inboxDir, `${id}.json`);
        const data = {
            id,
            prompt,
            filePath,
            cwd,
            createdAt: Date.now()
        };
        const raw = JSON.stringify(data, null, 2);
        const fd = fs.openSync(tmpFile, 'wx', 0o600);
        try {
            try { fs.writeFileSync(fd, raw, 'utf8'); } finally { fs.closeSync(fd); }
            fs.renameSync(tmpFile, jsonFile);
        } catch (error) {
            try { fs.unlinkSync(tmpFile); } catch { /* already moved */ }
            throw error;
        }
        if (onQueued) {
            const checksum = review.hash(raw), size = Buffer.byteLength(raw);
            onQueued(() => withdrawDraft(jsonFile, checksum, size));
        }
        if (hiddenQA) return { success: true, id, opened: false };

        // 3. 通过 dsh://open 唤起本机 DeepSeek Harness 窗口（macOS / Windows 原生支持）
        let opened = false;
        try {
            await shell.openExternal('dsh://open');
            opened = true;
        } catch {
            opened = false;
        }

        if (!opened && process.platform === 'darwin') {
            execFile('open', ['-a', 'DeepSeek Harness'], () => {});
            opened = true;
        }

        return { success: true, id, opened };
    } catch (e) {
        return { success: false, error: e.message };
    }
}

// 读取目录结构（用于文件树）
ipcMain.handle('read-directory', async (event, dirPath) => {
    try {
        const items = fs.readdirSync(dirPath, { withFileTypes: true });
        return items
            .filter(item => !item.name.startsWith('.'))  // 隐藏文件
            .map(item => ({
                name: item.name,
                path: path.join(dirPath, item.name),
                isDirectory: item.isDirectory(),
                ext: item.isFile() ? path.extname(item.name).toLowerCase() : null
            }))
            .sort((a, b) => {
                // 文件夹在前，然后按名称排序
                if (a.isDirectory && !b.isDirectory) return -1;
                if (!a.isDirectory && b.isDirectory) return 1;
                return a.name.localeCompare(b.name);
            });
    } catch (e) {
        return [];
    }
});

// 重命名文件
ipcMain.handle('rename-file', async (event, { oldPath, newName }) => {
    try {
        const state = windowStates.get(event.sender.id);
        if (!state?.filePath || path.resolve(oldPath) !== path.resolve(state.filePath)) throw new Error('只能重命名当前文件');
        if (!newName || newName === '.' || newName === '..' || /[\\/]/.test(newName)) throw new Error('文件名无效');
        const dir = path.dirname(oldPath);
        const newPath = path.join(dir, newName);
        const marked = review.transferSource(oldPath, state.fileHash, state.reviewToken);
        if (marked !== null && !review.isMarkdown(newPath)) throw new Error('带修订文档必须保留 Markdown 扩展名。');
        if (newPath !== oldPath) review.guardOrdinary(newPath);

        // 检查新文件名是否已存在
        if (fs.existsSync(newPath) && newPath !== oldPath) {
            return { success: false, error: '文件名已存在' };
        }

        fs.renameSync(oldPath, newPath);

        // 更新窗口状态与文件监听
        const win = BrowserWindow.fromWebContents(event.sender);
        state.lastSelfWriteTime = Date.now();
        reviewRequests.close(state);
        state.filePath = newPath;
        state.reviewToken = null;
        if (review.isMarkdown(newPath) && !review.isMarkdown(oldPath)) state.fileHash = review.hash(fs.readFileSync(newPath));
        watchWindowFile(win, newPath);

        return { success: true, filePath: newPath, fileName: newName };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// 在文件夹中显示
ipcMain.handle('show-in-folder', async (event, filePath) => {
    if (filePath && fs.existsSync(filePath)) {
        shell.showItemInFolder(filePath);
        return true;
    }
    return false;
});

// 读取文件内容（用于文件树点击打开）
ipcMain.handle('read-file', async (event, filePath) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const readRes = readTextFileSafe(filePath);
    if (!readRes.ok) {
        return { error: readRes.error };
    }
    const state = windowStates.get(event.sender.id);
    bindFile(state, filePath, readRes.content, readRes.diskHash);
    recordRecent(filePath);
    watchWindowFile(win, filePath);
    return {
        content: readRes.content,
        fileName: path.basename(filePath),
        filePath
    };
});

// 获取当前文件所在目录
ipcMain.handle('get-current-directory', async (event) => {
    const state = windowStates.get(event.sender.id);
    if (state?.filePath) {
        return path.dirname(state.filePath);
    }
    return null;
});

// 获取父目录
ipcMain.handle('get-parent-directory', async (event, dirPath) => {
    const parent = path.dirname(dirPath);
    // 检查是否到达根目录
    if (parent === dirPath) {
        return null;  // 已经是根目录
    }
    return parent;
});

// 窗口控制（最小化/最大化/关闭）
ipcMain.on('window-minimize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    win?.minimize();
});

ipcMain.on('window-maximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) {
        if (win.isMaximized()) {
            win.unmaximize();
        } else {
            win.maximize();
        }
    }
});

ipcMain.on('window-close', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    win?.close();
});

// 检查窗口是否最大化
ipcMain.handle('is-maximized', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win?.isMaximized() || false;
});

// 获取主题
ipcMain.handle('get-theme', () => {
    return globalSettings.theme;
});

// 设置主题（并广播给所有窗口）
ipcMain.handle('set-theme', (event, theme) => {
    globalSettings.theme = theme;
    saveSettings(globalSettings);

    // 广播给所有窗口
    BrowserWindow.getAllWindows().forEach(win => {
        if (win.isDestroyed()) return;
        if (win.webContents.id !== event.sender.id) {
            win.webContents.send('theme-changed', theme);
        }
    });

    return true;
});

// 检查更新
ipcMain.handle('check-for-updates', async () => {
    try {
        const https = require('https');
        const currentVersion = require('./package.json').version;

        return new Promise((resolve) => {
            const options = {
                hostname: 'api.github.com',
                path: '/repos/lookingatyou250-byte/mditor/releases/latest',
                headers: { 'User-Agent': 'mditor' }
            };

            https.get(options, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try {
                        const release = JSON.parse(data);
                        const latestVersion = release.tag_name?.replace('v', '') || '';
                        const hasUpdate = latestVersion && latestVersion !== currentVersion;
                        resolve({
                            hasUpdate,
                            version: latestVersion,
                            downloadUrl: release.html_url || 'https://github.com/lookingatyou250-byte/mditor/releases'
                        });
                    } catch {
                        resolve({ hasUpdate: false });
                    }
                });
            }).on('error', () => {
                resolve({ hasUpdate: false });
            });
        });
    } catch {
        return { hasUpdate: false };
    }
});

// ========== 原生菜单配置（macOS 原生菜单栏与系统快捷键支持） ==========
function sendMenuAction(action) {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    if (win && !win.isDestroyed()) {
        win.webContents.send('menu-action', action);
    }
}

function setupApplicationMenu() {
    if (process.platform !== 'darwin') {
        Menu.setApplicationMenu(null);
        return;
    }

    const template = [
        {
            label: app.name,
            submenu: [
                { role: 'about', label: '关于 mditor' },
                { type: 'separator' },
                {
                    label: '设置...',
                    accelerator: 'CmdOrCtrl+,',
                    click: () => sendMenuAction('open-settings')
                },
                { type: 'separator' },
                { role: 'services', label: '服务' },
                { type: 'separator' },
                { role: 'hide', label: '隐藏 mditor' },
                { role: 'hideOthers', label: '隐藏其他' },
                { role: 'unhide', label: '全部显示' },
                { type: 'separator' },
                { role: 'quit', label: '退出 mditor' }
            ]
        },
        {
            label: '文件',
            submenu: [
                {
                    label: '新建文档',
                    accelerator: 'CmdOrCtrl+N',
                    click: () => sendMenuAction('new-file')
                },
                {
                    label: '新建窗口',
                    accelerator: 'CmdOrCtrl+Shift+N',
                    click: () => createWindow()
                },
                { type: 'separator' },
                {
                    label: '打开文件...',
                    accelerator: 'CmdOrCtrl+O',
                    click: () => sendMenuAction('open-file')
                },
                {
                    label: '打开文件夹...',
                    accelerator: 'CmdOrCtrl+Shift+O',
                    click: () => sendMenuAction('open-folder')
                },
                {
                    label: '快速跳转文件...',
                    accelerator: 'CmdOrCtrl+P',
                    click: () => sendMenuAction('quick-open')
                },
                { type: 'separator' },
                {
                    label: '保存',
                    accelerator: 'CmdOrCtrl+S',
                    click: () => sendMenuAction('save')
                },
                {
                    label: '另存为...',
                    accelerator: 'CmdOrCtrl+Shift+S',
                    click: () => sendMenuAction('save-as')
                },
                {
                    label: '导出为 PDF...',
                    accelerator: 'CmdOrCtrl+Alt+E',
                    click: () => sendMenuAction('export-pdf')
                },
                { type: 'separator' },
                { role: 'close', label: '关闭窗口' }
            ]
        },
        {
            label: '编辑',
            submenu: [
                { role: 'undo', label: '撤销' },
                { role: 'redo', label: '重做' },
                { type: 'separator' },
                { role: 'cut', label: '剪切' },
                { role: 'copy', label: '复制' },
                { role: 'paste', label: '粘贴' },
                { role: 'selectAll', label: '全选' },
                { type: 'separator' },
                {
                    label: '页内查找...',
                    accelerator: 'CmdOrCtrl+F',
                    click: () => sendMenuAction('find')
                },
                {
                    label: '高亮选中内容',
                    accelerator: 'Ctrl+H',
                    click: () => sendMenuAction('highlight')
                },
                {
                    label: '引用选中文字发给 AI',
                    accelerator: 'CmdOrCtrl+L',
                    click: () => sendMenuAction('quote-to-ai')
                },
                {
                    label: '发送暂存引用发给 AI',
                    accelerator: 'CmdOrCtrl+Shift+L',
                    click: () => sendMenuAction('send-staged-ai')
                }
            ]
        },
        {
            label: '视图',
            submenu: [
                {
                    label: '切换阅读 / 编辑模式',
                    accelerator: 'CmdOrCtrl+E',
                    click: () => sendMenuAction('toggle-mode')
                },
                {
                    label: '切换侧边栏',
                    accelerator: 'CmdOrCtrl+\\',
                    click: () => sendMenuAction('toggle-sidebar')
                },
                {
                    label: '切换聚焦模式',
                    accelerator: 'CmdOrCtrl+Shift+F',
                    click: () => sendMenuAction('toggle-focus')
                },
                {
                    label: '切换配色主题',
                    accelerator: 'CmdOrCtrl+Shift+D',
                    click: () => sendMenuAction('toggle-theme')
                },
                { type: 'separator' },
                {
                    label: '放大字号',
                    accelerator: 'CmdOrCtrl+Plus',
                    click: () => sendMenuAction('zoom-in')
                },
                {
                    label: '缩小字号',
                    accelerator: 'CmdOrCtrl+-',
                    click: () => sendMenuAction('zoom-out')
                },
                {
                    label: '实际字号',
                    accelerator: 'CmdOrCtrl+0',
                    click: () => sendMenuAction('zoom-reset')
                },
                { type: 'separator' },
                { role: 'togglefullscreen', label: '进入全屏' }
            ]
        },
        {
            label: '窗口',
            submenu: [
                { role: 'minimize', label: '最小化' },
                { role: 'zoom', label: '缩放' },
                { type: 'separator' },
                { role: 'front', label: '前置全部窗口' }
            ]
        }
    ];

    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
}

// ========== 应用生命周期 ==========
// 注意：这些只有在获取到单实例锁时才执行（由于前面的 if (!gotTheLock) 会 quit）
app.whenReady().then(() => {
    setupApplicationMenu();

    createWindow(launchFilePath);

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});
