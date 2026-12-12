import { access, lstat, readdir, readFile, realpath, stat, mkdir, rename as renameDir, open, rmdir, statfs, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { existsSync } from 'node:fs';
import { resolve, sep, join, parse, relative, dirname, isAbsolute } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createJournal, JOURNAL_FILENAME } from './library-journal.js';

const labels = { DATA_DIR_EMPTY: 'empty', DATA_DIR_SYSTEM: 'system', DATA_DIR_SYMLINK: 'symlink', DATA_DIR_UNREADABLE: 'unreadable', DATA_DIR_SAME: 'same', DATA_DIR_NESTED: 'nested', DATA_DIR_INVALID: 'invalid' };
export class DataDirError extends Error { constructor(code, path) { const p = path ? resolve(String(path).trim()) : ''; super(`${p} [${labels[code] || 'invalid'}]`); this.name = 'DataDirError'; this.code = code; } }
const fail = (code, path) => { throw new DataDirError(code, path); };
function systemPath(p) { const x = p.toLowerCase(), roots = process.platform === 'win32' ? [resolve(process.env.SystemRoot || 'C:\\Windows'), resolve(process.env.ProgramFiles || 'C:\\Program Files')] : ['/etc', '/usr', '/var', '/bin', '/sbin', '/root']; return roots.some(r => { r = r.toLowerCase(); return x === r || x.startsWith(r + sep); }); }
export async function normalizeDataDir(input) {
  if (typeof input !== 'string' || !input.trim()) fail('DATA_DIR_EMPTY', input);
  const p = resolve(input.trim());
  if (systemPath(p) || p === parse(p).root) fail('DATA_DIR_SYSTEM', p);
  let st; try { st = await lstat(p); } catch (e) { fail(e.code === 'ENOENT' ? 'DATA_DIR_INVALID' : 'DATA_DIR_UNREADABLE', p); }
  if (st.isSymbolicLink()) fail('DATA_DIR_SYMLINK', p); if (!st.isDirectory()) fail('DATA_DIR_INVALID', p); if ((st.mode & 0o444) === 0) fail('DATA_DIR_UNREADABLE', p);
  try { const rp = await realpath(p); if ((process.platform === 'win32' ? rp.toLowerCase() : rp) !== (process.platform === 'win32' ? p.toLowerCase() : p)) fail('DATA_DIR_SYMLINK', p); } catch (e) { if (e instanceof DataDirError) throw e; fail('DATA_DIR_UNREADABLE', p); }
  try { await access(p, constants.R_OK | constants.X_OK); await readdir(p); } catch { fail('DATA_DIR_UNREADABLE', p); }
  return p;
}
export async function validateDataDirectories(sourceDir, targetDir) {
  const source = await normalizeDataDir(sourceDir), target = await normalizeDataDir(targetDir); const sr = await realpath(source), tr = await realpath(target);
  const fold = p => process.platform === 'win32' ? p.toLowerCase() : p;
  const sourcePath = fold(sr), targetPath = fold(tr);
  if (sourcePath === targetPath) fail('DATA_DIR_SAME', sr);
  const sourceFromTarget = relative(targetPath, sourcePath), targetFromSource = relative(sourcePath, targetPath);
  if (sourceFromTarget && !isAbsolute(sourceFromTarget) && !sourceFromTarget.startsWith('..' + sep) && sourceFromTarget !== '..') fail('DATA_DIR_NESTED', sr);
  if (targetFromSource && !isAbsolute(targetFromSource) && !targetFromSource.startsWith('..' + sep) && targetFromSource !== '..') fail('DATA_DIR_NESTED', tr);
  return { source: sr, target: tr };
}
const paperPdf = n => n.toLowerCase().endsWith('.pdf') && !/-(?:en|zh|dual)\.pdf$/i.test(n);
const cacheArtifact = /(?:\.txt|\.pages\.json|\.transcript\.json|\.mineru\.md|\.mineru\.json|\.embeddings\.json|\.study\.json)$/i;
export const MIGRATION_RESERVE = 8 * 1024 * 1024;
export async function inspectDataHealth(input) {
    const root = await normalizeDataDir(input);
    let literatureCount = 0, pdfCount = 0, queueCount = 0, bytes = 0, cache = false;
    async function walk(dir) {
        let entries;
        try { entries = await readdir(dir, { withFileTypes: true }); }
        catch { fail('DATA_DIR_UNREADABLE', dir); }
        const names = new Set(entries.map(item => item.name.toLowerCase()));
        const files = entries.filter(e => e.isFile());
        let next = 0;
        // Bounded stat fan-out keeps a large cache from timing out the settings
        // panel without reading the PDFs or spawning a promise for every file.
        const worker = async () => {
            while (next < files.length) {
                const e = files[next++], p = join(dir, e.name);
                let s;
                try { s = await lstat(p); }
                catch (error) {
                    if (error.code === 'ENOENT') continue; // A transient lock disappeared.
                    fail('DATA_DIR_UNREADABLE', p);
                }
                if (!s.isFile()) continue;
                bytes += s.size;
                if (paperPdf(e.name)) { pdfCount++; literatureCount++; }
                if (cacheArtifact.test(e.name) && s.size > 0 && (!/\.txt$/i.test(e.name)
                    || names.has(e.name.slice(0, -4).toLowerCase() + '.pdf'))) cache = true;
                if (dir === root && /^(?:\.dpr-translation-)?queue\.json$/i.test(e.name)) {
                    try {
                        const q = JSON.parse(await readFile(p, 'utf8'));
                        if (Array.isArray(q.items)) queueCount += q.items.length;
                    } catch { fail('DATA_DIR_UNREADABLE', p); }
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(12, files.length) }, worker));
        for (const e of entries) if (e.isDirectory() && !e.isSymbolicLink()) await walk(join(dir, e.name));
    }
    await walk(root);
    return { directory: { path: root, status: 'ok' }, literatureCount, pdfCount, queueCount,
        bytes, requiredBytes: bytes + MIGRATION_RESERVE, cache };
}
export const healthSummary = inspectDataHealth;


const messages = {
    DATA_DIR_EMPTY: '请指定新的空文件夹。',
    DATA_DIR_SYSTEM: '请选择普通文档目录，不能使用系统目录或磁盘根目录。',
    DATA_DIR_INVALID: '请输入本地文件夹的完整绝对路径。',
    DATA_DIR_NESTED: '新旧目录不能相互包含。',
    DATA_DIR_SAME: '所选位置与当前目录相同。',
    DATA_DIR_SYMLINK: '迁移不支持符号链接、目录联接或重定向路径。',
    DATA_DIR_UNREADABLE: '目录或文件无法读取，请确认本机访问权限。',
    DATA_DIR_VERIFY_FAILED: '迁移校验失败，原目录仍在使用。',
    DATA_DIR_CHANGED: '复制时检测到文件变化，请停止外部编辑或同步后重试。',
    DATA_DIR_TARGET_NOT_EMPTY: '目标文件夹已有内容，请新建空文件夹后再试。',
    DATA_DIR_BUSY: '仍有任务或文件占用文献库，请稍后重试。',
    DATA_DIR_REVIEW: '文献库仍有未完成的文件变更，请先核对操作记录。',
    DATA_DIR_PICKER: '当前环境无法打开文件夹选择器，可直接填写路径。',
    DATA_DIR_ABORT: '迁移已中断，原目录仍在使用。',
    ENOSPC: '目标磁盘可用空间不足，请更换磁盘或释放空间。',
    EBUSY: '文件正被占用，请关闭外部编辑器后重试。',
    EACCES: '当前目录没有读写权限，请检查权限后重试。',
    EPERM: '请确认目标目录可写且磁盘支持硬链接（如 NTFS）。',
    ENAMETOOLONG: '目录路径过长，请选择更短的目标路径。',
    'journal-invalid': '文献库日志校验未通过，已保留原目录。',
    conflict: '文献库正在执行其他操作，请稍后重试。',
};
export function migrationError(error) {
    return messages[error?.code] || (error?.name === 'AbortError' ? messages.DATA_DIR_ABORT : '迁移未完成，已保留原目录。请检查文件占用、目标路径与磁盘权限。');
}

const fold = path => process.platform === 'win32' ? path.toLowerCase() : path;
const identity = st => [st.dev, st.ino].join(':');
const version = st => [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
const statNode = path => lstat(path, { bigint: true });
const inside = (parent, child) => {
    const p = relative(fold(parent), fold(child));
    return !isAbsolute(p) && p !== '..' && !p.startsWith('..' + sep);
};
function checkTarget(source, target) {
    if (!isAbsolute(target) || /[\0-\x1f]/.test(target) || (process.platform === 'win32' &&
        (!/^[A-Za-z]:[\\/]/.test(target) || /[<>:"|?*]|[. ](?:[\\/]|$)/.test(target.slice(2))))) fail('DATA_DIR_INVALID');
    if (target === parse(target).root || systemPath(target)) fail('DATA_DIR_SYSTEM');
    if (fold(source) === fold(target)) fail('DATA_DIR_SAME');
    if (inside(source, target) || inside(target, source)) fail('DATA_DIR_NESTED');
}

async function prepareTarget(source, input) {
    if (typeof input !== 'string' || !input.trim()) fail('DATA_DIR_EMPTY');
    if (!isAbsolute(input.trim()) || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(input.trim()))) fail('DATA_DIR_INVALID');
    const target = resolve(input.trim());
    checkTarget(source, target);
    // Validate every existing ancestor before creating any missing component.
    let current = parse(target).root;
    for (const part of target.slice(current.length).split(sep)) {
        current = join(current, part);
        let st;
        try { st = await statNode(current); }
        catch (error) {
            if (error.code !== 'ENOENT') throw error;
            await mkdir(current, { mode: 0o700 });
            st = await statNode(current);
        }
        if (st.isSymbolicLink() || fold(await realpath(current)) !== fold(current)) fail('DATA_DIR_SYMLINK');
        if (!st.isDirectory()) fail('DATA_DIR_INVALID');
    }
    await validateDataDirectories(source, target);
    if ((await readdir(target)).length) fail('DATA_DIR_TARGET_NOT_EMPTY');
    return target;
}

async function inventory(root, signal, omit = new Set()) {
    const files = [], dirs = [];
    async function visit(dir) {
        signal?.throwIfAborted();
        const absolute = join(root, dir);
        const before = await statNode(absolute);
        if (before.isSymbolicLink() || !before.isDirectory() || fold(await realpath(absolute)) !== fold(absolute)) fail('DATA_DIR_SYMLINK');
        dirs.push({ dir, id: identity(before) });
        for (const name of (await readdir(absolute)).sort()) {
            signal?.throwIfAborted();
            const p = join(dir, name);
            if (omit.has(p)) continue;
            const st = await statNode(join(root, p));
            if (st.isSymbolicLink()) fail('DATA_DIR_SYMLINK');
            if (st.isDirectory()) await visit(p);
            else {
                if (!st.isFile()) fail('DATA_DIR_INVALID');
                if (name.endsWith('.lock') && (name.includes('.dpr-') || p.startsWith('.dpr-') || p.startsWith('.dsh-paper-reader'))) fail('DATA_DIR_BUSY');
                files.push({ path: p, version: version(st), size: Number(st.size), mtime: st.mtime });
            }
        }
    }
    await visit('');
    return { dirs, files };
}

async function streamFile(path, row, output, progress, signal) {
    const source = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    let target;
    try {
        if (version(await source.stat({ bigint: true })) !== row.version) fail('DATA_DIR_CHANGED');
        const hash = createHash('sha256');
        if (output) target = await open(output, 'wx', 0o600);
        for await (const chunk of source.createReadStream({ autoClose: false, highWaterMark: 512 * 1024 })) {
            signal?.throwIfAborted();
            hash.update(chunk);
            if (target) await target.writeFile(chunk);
            progress(chunk.length);
        }
        if (version(await source.stat({ bigint: true })) !== row.version) fail('DATA_DIR_CHANGED');
        if (target) { await target.utimes(row.mtime, row.mtime); await target.sync(); }
        return hash.digest('hex');
    } finally { await Promise.all([source.close(), target?.close()]); }
}

async function rebindJournal(staging, state) {
    if (!existsSync(join(staging, JOURNAL_FILENAME))) return;
    // The journal is bound to the physical directory. Completed operations are
    // retained, while unexecuted rename/delete previews reference the old inodes.
    const file = join(staging, JOURNAL_FILENAME);
    const next = { ...state, rootIdentity: identity(await statNode(staging)), plans: {} };
    const h = await open(file, 'r+');
    try { await h.truncate(0); await h.writeFile(JSON.stringify(next)); await h.sync(); }
    finally { await h.close(); }
}

// Hold the official cross-process library lease through cutover. No write is
// made to the source apart from this lease. The source itself is the backup.
export async function migrateDataDirectory(sourceDir, targetDir, options = {}) {
    const source = await normalizeDataDir(sourceDir);
    const { signal, onProgress = () => {}, queueLock, prepare, commit } = options;
    signal?.throwIfAborted();
    const target = await prepareTarget(source, targetDir);
    const targetIdentity = identity(await statNode(target));
    const staging = join(dirname(target), '.dpr-staging-' + randomUUID());
    const omit = new Set([JOURNAL_FILENAME + '.lock']);
    if (queueLock) {
        const lock = '.dpr-translation-queue.json.lock';
        const stat = await statNode(join(source, lock));
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096n) fail('DATA_DIR_BUSY');
        const owner = JSON.parse(await readFile(join(source, lock), 'utf8'));
        if (owner.pid !== process.pid || owner.token !== queueLock.token) fail('DATA_DIR_BUSY');
        omit.add(lock);
    }
    let staged, promoted = false;
    let error;
    const result = await createJournal(source).exclusive(async state => {
        try {
            if (Object.values(state.operations).some(op => !['rolled-back','committed'].includes(op.status)
                || op.status === 'committed' && ['pending','running'].includes(op.post?.state))) fail('DATA_DIR_REVIEW');
            const before = await inventory(source, signal, omit);
            const totalBytes = before.files.reduce((n, file) => n + file.size, 0);
            const space = await statfs(target, { bigint: true });
            if (space.bavail * space.bsize < BigInt(totalBytes + MIGRATION_RESERVE)) fail('ENOSPC');
            await mkdir(staging, { mode: 0o700 });
            staged = identity(await statNode(staging));
            for (const { dir } of before.dirs.slice(1)) await mkdir(join(staging, dir), { mode: 0o700 });
            let completedBytes = 0, phase = 'copying';
            const report = bytes => onProgress({ phase, completedBytes: completedBytes += bytes, totalBytes, files: before.files.length });
            const checksums = new Map();
            report(0);
            for (const file of before.files) {
                signal?.throwIfAborted();
                checksums.set(file.path, await streamFile(join(source, file.path), file, join(staging, file.path), report, signal));
            }
            phase = 'verifying'; completedBytes = 0; report(0);
            const copy = await inventory(staging, signal);
            if (copy.files.length !== before.files.length || copy.dirs.length !== before.dirs.length
                || before.dirs.some((d,i) => d.dir !== copy.dirs[i].dir)) fail('DATA_DIR_VERIFY_FAILED');
            for (const file of copy.files) {
                signal?.throwIfAborted();
                if (checksums.get(file.path) !== await streamFile(join(staging, file.path), file, null, report, signal)) fail('DATA_DIR_VERIFY_FAILED');
            }
            const checkSource = async () => {
                if (JSON.stringify(before) !== JSON.stringify(await inventory(source, signal, omit))) fail('DATA_DIR_CHANGED');
            };
            await checkSource();
            await rebindJournal(staging, state);
            // Exercise the target filesystem's exclusive owner protocol before
            // cutover. A successful file copy alone does not imply hardlink support.
            await createJournal(staging).exclusive(async () => {});
            onProgress({ phase: 'switching' });
            signal?.throwIfAborted();
            if (identity(await statNode(target)) !== targetIdentity || identity(await statNode(staging)) !== staged
                || (await readdir(target)).length) fail('DATA_DIR_TARGET_NOT_EMPTY');
            // rmdir is non-recursive. Never remove files added by another process.
            await rmdir(target);
            try { await renameDir(staging, target); promoted = true; }
            catch (e) { await mkdir(target).catch(() => {}); throw e; }
            const result = { status: 'ready', path: target, backup: source, backupRetained: true, files: copy.files.length, totalBytes };
            await prepare?.(result);
            signal?.throwIfAborted();
            if (identity(await statNode(target)) !== staged) fail('DATA_DIR_CHANGED');
            // Runtime startup may update its own ledgers and create a queue lock.
            // Content verified earlier must retain the same physical identity.
            const mutable = new Set([JOURNAL_FILENAME, '.dpr-library-observer.json', '.dpr-enrichment-queue.json']);
            const stableTree = tree => JSON.stringify({ dirs: tree.dirs, files: tree.files.filter(row => !mutable.has(row.path)) });
            const published = await inventory(target, signal, new Set(['.dpr-translation-queue.json.lock']));
            if (stableTree(published) !== stableTree(copy)) fail('DATA_DIR_CHANGED');
            await checkSource();
            await commit?.(result);
            return result;
        } catch (e) {
            // Preserve application errors across the journal's sanitized error boundary.
            error = e;
            if (staged && !promoted) {
                try {
                    if (identity(await statNode(staging)) === staged && fold(await realpath(staging)) === fold(staging))
                        await rm(staging, { recursive: true, force: true });
                } catch { /* Leave an unpromoted staging folder if its identity is uncertain. */ }
            }
            return null;
        }
    });
    if (error) throw error;
    return result;
}

export async function chooseDataDirectory(forWindow = false) {
    if (process.platform !== 'win32') fail('DATA_DIR_PICKER');
    const script = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        'Add-Type -AssemblyName System.Windows.Forms',
        '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
        forWindow===true ? '$dlg.Description = "选择独立窗口副本的存放位置，将自动创建新文件夹"' : '$dlg.Description = "选择存放文献库的空文件夹"',
        '$form = New-Object System.Windows.Forms.Form',
        '$form.TopMost = $true',
        'try { if ($dlg.ShowDialog($form) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Write($dlg.SelectedPath) } }',
        'finally { $dlg.Dispose(); $form.Dispose() }',
    ].join('\n');
    const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await promisify(execFile)(exe, ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { windowsHide: true, timeout: 300000, maxBuffer: 65536, encoding: 'utf8' });
    return stdout.trim();
}
