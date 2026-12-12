// A per-profile pointer. The original directory remains an untouched recovery copy.
// Never silently initialize an empty library when a removable drive is unavailable.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { canonicalRoot } from './collection-paths.js';
import { CATALOG_FILENAME } from './paper-catalog.js';

const fold = path => process.platform === 'win32' ? path.toLowerCase() : path;
const id = path => {
    const st = lstatSync(canonicalRoot(path), { bigint: true });
    return String(st.dev) + ':' + String(st.ino);
};
function settings(configured, home) {
    const base = resolve(configured ?? process.env.DSH_PAPER_READER_DATA ?? join(homedir(), '.dsh-paper-reader', 'data'));
    const key = createHash('sha256').update(fold(base)).digest('hex').slice(0, 24);
    return { base, file: join(home, '.dsh-paper-reader', 'location-' + key + '.json') };
}
export function dataLocation(configured, home) {
    const { base, file } = settings(configured, home);
    let st;
    try { st = lstatSync(file); }
    catch (error) {
        if (error.code === 'ENOENT') return { path: base, previous: [], file, base };
        throw error;
    }
    try {
        if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > 1024 * 1024) throw Error();
        const record = JSON.parse(readFileSync(file, 'utf8'));
        if (record.version !== 1 || fold(record.base) !== fold(base) || !isAbsolute(record.path)
            || id(record.path) !== record.identity || !Array.isArray(record.previous)
            || !record.previous.every(p => typeof p === 'string' && isAbsolute(p))) throw Error();
        const catalog = lstatSync(join(record.path, CATALOG_FILENAME));
        if (!catalog.isFile() || catalog.isSymbolicLink() || catalog.nlink !== 1) throw Error();
        return { file, base, path: record.path, previous: record.previous };
    } catch {
        throw Error('文献目录无法访问或身份已变化，请重新连接存储设备并重启 DSH。已停止写入以保护原文献。');
    }
}

export async function publishDataLocation(configured, home, source, target, signal) {
    const current = dataLocation(configured, home);
    const { base, file } = current;
    if (fold(current.path) !== fold(source)) throw Error('文献目录已经变更');
    const record = { version: 1, base, path: target, identity: id(target),
        previous: [...new Set([source, ...current.previous])].slice(0, 12) };
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = file + '.tmp-' + randomUUID();
    const handle = await open(temporary, 'wx', 0o600);
    try {
        try { await handle.writeFile(JSON.stringify(record) + '\n'); await handle.sync(); }
        finally { await handle.close(); }
        signal?.throwIfAborted();
        if (fold(dataLocation(configured, home).path) !== fold(source) || id(target) !== record.identity) throw Error('目录已变化');
        await rename(temporary, file);
        return record;
    } catch (error) {
        await unlink(temporary).catch(() => {});
        throw error;
    }
}

// Cordis passes the same plugin config to the tool and HTTP registrations. Keep
// each call on a single runtime, including headless calls and pending approvals.
const owners = new WeakMap();
export function libraryAccess(config, factory) {
    if (owners.has(config)) return owners.get(config);
    const access = {
        ...factory(), busy: false, calls: 0,
        wrap(fn) {
            return async (...args) => {
                if (access.busy) throw Error('正在迁移文献库，请完成后重试');
                access.calls++;
                try { return await fn({ dataDir: access.dataDir, runtime: access.runtime }, ...args); }
                finally { access.calls--; }
            };
        },
    };
    owners.set(config, access);
    return access;
}
