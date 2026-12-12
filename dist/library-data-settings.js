import { access, lstat, readdir, readFile, realpath, stat, mkdir, rename as renameDir, cp, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { existsSync, lstatSync } from 'node:fs';
import { resolve, sep, join, parse, relative, dirname, basename } from 'node:path';
import { randomUUID } from 'node:crypto';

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
  if (sourceFromTarget && !sourceFromTarget.startsWith('..' + sep) && sourceFromTarget !== '..') fail('DATA_DIR_NESTED', sr);
  if (targetFromSource && !targetFromSource.startsWith('..' + sep) && targetFromSource !== '..') fail('DATA_DIR_NESTED', tr);
  return { source: sr, target: tr };
}
const paperPdf = n => n.toLowerCase().endsWith('.pdf') && !/-(?:en|zh|dual)\.pdf$/i.test(n);
const cacheArtifact = /(?:\.txt|\.pages\.json|\.transcript\.json|\.mineru\.md|\.mineru\.json|\.embeddings\.json|\.study\.json)$/i;
export async function inspectDataHealth(input) {
  const root = await normalizeDataDir(input); let literatureCount = 0, pdfCount = 0, queueCount = 0, bytes = 0, cache = false;
  async function walk(dir) {
    let entries; try { entries = await readdir(dir, { withFileTypes: true }); } catch { fail('DATA_DIR_UNREADABLE', dir); }
    for (const e of entries) {
      const p = join(dir, e.name); if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { await walk(p); continue; }
      if (!e.isFile()) continue;
      let s; try { s = await stat(p); } catch { fail('DATA_DIR_UNREADABLE', p); }
      bytes += s.size; if (paperPdf(e.name)) { pdfCount++; literatureCount++; }
      const isTxtCache = /\.txt$/i.test(e.name) && existsSync(join(dir, e.name.slice(0, -4) + '.pdf'));
      if ((isTxtCache || cacheArtifact.test(e.name) && !/\.txt$/i.test(e.name)) && s.size > 0) cache = true;
      if (/queue/i.test(e.name) && /\.json$/i.test(e.name)) {
        let raw; try { raw = await readFile(p, 'utf8'); } catch { fail('DATA_DIR_UNREADABLE', p); }
        let q; try { q = JSON.parse(raw); } catch { fail('DATA_DIR_UNREADABLE', p); }
        if (Array.isArray(q.items)) queueCount += q.items.length;
      }
    }
  }
  await walk(root); return { directory: { path: root, status: 'ok' }, literatureCount, pdfCount, queueCount, bytes, cache };
}
export const healthSummary = inspectDataHealth;

import { createHash } from 'node:crypto';

async function digestTree(root) {
  const rows = [];
  async function walk(dir) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isSymbolicLink()) throw new DataDirError('DATA_DIR_SYMLINK', p);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) {
        if (e.name.endsWith('.lock')) continue;
        const content = await readFile(p), hash = createHash('sha256').update(content).digest('hex');
        rows.push({ relative: relative(root, p), hash, size: content.length });
      }
    }
  }
  await walk(root); return rows.sort((a, b) => a.relative.localeCompare(b.relative));
}
export async function migrateDataDirectory(sourceDir, targetDir, options = {}) {
  const { source, target } = await validateDataDirectories(sourceDir, targetDir);
  const targetEntries = await readdir(target);
  if (targetEntries.length && !options.allowExisting) fail('DATA_DIR_TARGET_NOT_EMPTY', target);
  const stamp = `${Date.now()}-${randomUUID()}`;
  const staging = join(dirname(target), `.${basename(target)}.staging-${stamp}`);
  const backup = join(dirname(source), `.${basename(source)}.backup-${stamp}`);
  await mkdir(staging, { recursive: false });
  try {
    await cp(source, staging, { recursive: true, dereference: false, filter: (src) => {
      if (src === source) return true;
      if (src.startsWith(staging) || src.startsWith(backup)) return false;
      if (basename(src).endsWith('.lock')) return false;
      if (lstatSync(src).isSymbolicLink()) throw new DataDirError('DATA_DIR_SYMLINK', src);
      return true;
    } });
    const before = await digestTree(source), after = await digestTree(staging);
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new DataDirError('DATA_DIR_VERIFY_FAILED', staging);
    const catalogFiles = after.filter(x => /catalog/i.test(x.relative) && /\.json$/i.test(x.relative));
    for (const row of catalogFiles) {
      let value; try { value = JSON.parse(await readFile(join(staging, row.relative), 'utf8')); } catch { fail('DATA_DIR_VERIFY_FAILED', staging); }
      const papers = Array.isArray(value) ? value : Object.values(value.papers || value.items || {});
      for (const p of papers) if (p?.pdfPath) {
        if (typeof p.pdfPath !== 'string' || resolve(staging, p.pdfPath) !== join(staging, p.pdfPath) || p.pdfPath.includes('\\') || p.pdfPath.startsWith('/') || /^[A-Za-z]:/.test(p.pdfPath)) fail('DATA_DIR_VERIFY_FAILED', staging);
        const pdf = resolve(staging, p.pdfPath); if (!pdf.startsWith(staging + sep) || !existsSync(pdf) || lstatSync(pdf).isSymbolicLink()) fail('DATA_DIR_VERIFY_FAILED', staging);
      }
    }
    await cp(source, backup, { recursive: true, dereference: false });
    const backupDigest = await digestTree(backup); if (JSON.stringify(before) !== JSON.stringify(backupDigest)) fail('DATA_DIR_VERIFY_FAILED', backup);
    await rm(target, { recursive: true, force: true });
    await renameDir(staging, target);
    return { status: 'ready', path: target, staging, backup, backupRetained: true, files: after.length };
  } catch (error) {
    // Keep failed staging for forensic review and retry; never promote a partial tree.
    throw error;
  }
}
