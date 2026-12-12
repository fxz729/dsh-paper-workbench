// Local-only PDF checks. Never start OCR, translation, or any network fallback.
import { lstat, open, realpath, mkdir, rename, unlink, link } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { resolve, parse, join, extname, dirname, basename } from 'node:path';
import { editionPaths, languageCode, languages, targets, targetCode } from './translation-languages.js';
import { existsSync } from 'node:fs';
const cache = new Map();
const healthLocks = new Map();
const MAX_BYTES = 256 * 1024 * 1024;
const signature = s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
async function safeNode(file) {
    const absolute = resolve(file);
    const root = parse(absolute).root;
    let current = root;
    for (const part of absolute.slice(root.length).split(/[\\/]/).filter(Boolean)) {
        current = join(current, part);
        const st = await lstat(current, { bigint: true });
        if (st.isSymbolicLink()) throw Object.assign(new Error('Linked PDF rejected'), { code: 'LINK' });
    }
    const st = await lstat(absolute, { bigint: true });
    // Catch junction/reparse redirection as well as explicit symbolic links.
    if (resolve(await realpath(absolute)).toLowerCase() !== absolute.toLowerCase()) throw Object.assign(new Error('Redirected PDF rejected'), { code: 'LINK' });
    return st;
}
async function safeStat(file) {
    const st = await safeNode(file);
    if (!st.isFile()) throw Object.assign(new Error('Not a regular file'), { code: 'LINK' });
    return st;
}
async function safeDirectory(dir) {
    if (!(await safeNode(dir)).isDirectory()) throw new Error('Not a safe directory');
}
// Fresh streaming hash for financial authority checks; no exists-only or stat-only shortcut.
export async function sourceFingerprint(ref) {
    if (typeof ref?.pdfPath !== 'string') return null;
    let handle;
    try {
        const before = await safeStat(ref.pdfPath);
        if (before.size > BigInt(MAX_BYTES)) return null;
        const key = signature(before);
        handle = await open(ref.pdfPath, 'r');
        if (signature(await handle.stat({bigint:true})) !== key) return null;
        const hash = createHash('sha256');
        for await (const chunk of handle.createReadStream({autoClose:false})) hash.update(chunk);
        if (signature(await handle.stat({bigint:true})) !== key || signature(await safeStat(ref.pdfPath)) !== key) return null;
        return hash.digest('hex');
    } catch { return null; }
    finally { await handle?.close().catch(() => {}); }
}
function relationPath(ref) {
    const stem = basename(ref.pdfPath, extname(ref.pdfPath));
    const dir = join(dirname(resolve(ref.pdfPath)), '.dpr-health');
    return { dir, file:join(dir, createHash('sha256').update(stem).digest('hex') + '.json') };
}
async function readRelationship(ref) {
    const location = relationPath(ref);
    try { await safeDirectory(location.dir); }
    catch (e) { if (e.code === 'ENOENT') return {...location, old:null}; throw e; }
    let handle;
    try {
        let st;
        try { st = await safeStat(location.file); }
        catch (e) { if (e.code === 'ENOENT') return {...location, old:null}; throw e; }
        if (st.size > 65536n) throw new Error('Invalid health metadata');
        handle = await open(location.file,'r');
        if (signature(await handle.stat({bigint:true})) !== signature(st)) throw new Error('Changed health metadata');
        const old = JSON.parse(await handle.readFile('utf8'));
        if (signature(await safeStat(location.file)) !== signature(st)) throw new Error('Changed health metadata');
        const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
        const valid = row => row && hash(row.source) && Array.isArray(row.outputs) && row.outputs.length === 2 && row.outputs.every(v => hash(v) || ['missing','invalid','unknown'].includes(v));
        if (old.version !== 1 || !valid(old) || (old.editions && Object.entries(old.editions).some(([key,row]) => !targets.includes(key) || key === 'zh' || !valid(row)))) throw new Error('Invalid health metadata');
        return {...location, old};
    } finally { await handle?.close().catch(() => {}); }
}
async function saveRelationship(location, relationship, {exclusive = false} = {}) {
    let tmp, handle;
    try {
        await safeDirectory(dirname(location.dir));
        try { await mkdir(location.dir, {mode:0o700}); } catch (e) { if(e.code !== 'EEXIST') throw e; }
        await safeDirectory(location.dir);
        try { await safeStat(location.file); } catch(e) { if(e.code !== 'ENOENT') throw e; }
        tmp = join(location.dir, '.' + randomUUID() + '.tmp');
        handle = await open(tmp,'wx',0o600);
        await handle.writeFile(JSON.stringify({version:1,...relationship}),'utf8');
        await handle.sync(); await handle.close(); handle = null;
        await safeDirectory(location.dir);
        try { await safeStat(location.file); } catch(e) { if(e.code !== 'ENOENT') throw e; }
        if (exclusive) {
            // Atomic no-clobber publication: unlike rename, link cannot replace an existing target.
            await link(tmp,location.file); await unlink(tmp); tmp = null;
        } else { await rename(tmp,location.file); tmp = null; }
    } finally {
        await handle?.close().catch(() => {});
        if(tmp) { try { await safeDirectory(location.dir); await unlink(tmp); } catch {} }
    }
}
// Called by host before same-topic PDF rename. Keep the old record as a conservative recovery trail.
export async function preserveTranslationHealth(ref, newName) {
    if (typeof ref?.pdfPath !== 'string' || typeof newName !== 'string' || !newName || newName.length > 240 || newName !== newName.trim() || newName.startsWith('.') || newName.includes('..') || /[\\/\x00-\x1f\x7f]/.test(newName)) throw new Error('文献名称无效');
    const key = resolve(ref.pdfPath);
    const previous = healthLocks.get(key) || Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
        await safeStat(ref.pdfPath);
        const old = await readRelationship(ref);
        if (!old.old) return;
        const target = relationPath({pdfPath:join(dirname(key),newName + extname(key))});
        if (target.file === old.file) return;
        await saveRelationship(target,old.old,{exclusive:true});
    }).catch(() => { throw new Error('无法保留译本健康记录，请检查元数据或目标名称冲突'); });
    healthLocks.set(key,task);
    try { await task; }
    finally { if (healthLocks.get(key) === task) healthLocks.delete(key); }
}
async function localPDF(file) {
    let before;
    try { before = await safeStat(file); }
    catch (e) { return { state: e.code === 'ENOENT' ? 'missing' : e.code === 'LINK' ? 'invalid' : 'unknown' }; }
    const key = signature(before);
    const old = cache.get(file);
    if (old?.key === key) return old.value;
    let value;
    if (before.size < 8n) value = { state: 'invalid' };
    else if (before.size > BigInt(MAX_BYTES)) value = { state: 'unknown' };
    else {
        let handle, task;
        try {
            handle = await open(file, 'r');
            if (signature(await handle.stat({ bigint: true })) !== key) return { state: 'unknown' };
            const data = new Uint8Array(await handle.readFile());
            const fingerprint = createHash('sha256').update(data).digest('hex');
            if (!Buffer.from(data.subarray(0, 1024)).includes(Buffer.from('%PDF-'))) value = { state: 'invalid' };
            else {
                let engine;
                try { engine = await import('pdfjs-dist/legacy/build/pdf.mjs'); }
                catch { return { state: 'unknown' }; }
                task = engine.getDocument({ data, disableFontFace: true, isEvalSupported: false, useSystemFonts: false, verbosity: 0 });
                const doc = await task.promise;
                if (!Number.isInteger(doc.numPages) || doc.numPages < 1) throw new Error('No pages');
                const texts = [];
                // Endpoints validate actual page content; first three pages provide conservative language evidence.
                for (const n of new Set([1, Math.min(2, doc.numPages), Math.min(3, doc.numPages), doc.numPages, Math.ceil(doc.numPages/2)])) {
                    const page = await doc.getPage(n);
                    await page.getOperatorList();
                    const content = await page.getTextContent();
                    texts.push(content.items.map(i => typeof i.str === 'string' ? i.str : '').join(' '));
                    page.cleanup();
                }
                value = { state: 'valid', text: texts.slice(0,4).join('\n'), samples:texts, fingerprint };
            }
        } catch (e) {
            value = { state: ['InvalidPDFException', 'FormatError'].includes(e?.name) || /No pages/.test(e?.message || '') ? 'invalid' : 'unknown' };
        } finally {
            await task?.destroy().catch(() => {});
            await handle?.close().catch(() => {});
        }
    }
    try { if (signature(await safeStat(file)) !== key) return { state: 'unknown' }; }
    catch { return { state: 'unknown' }; }
    value.statSignature = key;
    cache.set(file, { key, value });
    if (cache.size > 256) cache.delete(cache.keys().next().value);
    return value;
}
// Validate the full staged PDF before committing a paid retranslation.
export async function readableOutput(path) { return (await localPDF(path)).state === 'valid'; }

export async function translationHealth(ref, {expectedSourceSignature, targetLang = ref?.targetLang ?? 'zh'} = {}) {
    if (typeof ref?.pdfPath !== 'string') return {state:'unknown',zh:false,dual:false};
    targetCode(targetLang);
    const key = resolve(ref.pdfPath);
    const previous = healthLocks.get(key) || Promise.resolve();
    const task = previous.catch(() => {}).then(() => inspectTranslation(ref, expectedSourceSignature, targetLang));
    healthLocks.set(key,task);
    try { return await task; }
    finally { if (healthLocks.get(key) === task) healthLocks.delete(key); }
}
async function inspectTranslation(ref, expectedSourceSignature, targetLang) {
    const result = { state: 'unknown', zh: false, dual: false };
    if (typeof ref?.pdfPath !== 'string' || (expectedSourceSignature !== undefined && !/^[a-f0-9]{64}$/.test(expectedSourceSignature))) return result;
    const original = await localPDF(ref.pdfPath);
    result.reviewRevision = reviewRevision([original]);
    if (original.state !== 'valid') return result;
    result.sourceLanguage = sourceLanguage(original);
    result.sourceLang = languageCode(result.sourceLanguage);
    const source = original.fingerprint;
    // Listing polls reuse the parsed SHA256 only while full stat identity is unchanged.
    // Fresh byte hashing remains mandatory at watcher/queue financial authority gates.
    const stableSource = async () => {
        try { return signature(await safeStat(ref.pdfPath)) === original.statSignature; }
        catch { return false; }
    };
    let location;
    try { location = await readRelationship(ref); } catch { return result; }
    const [zh, dual] = await Promise.all(editionPaths(ref, targetLang).map(localPDF));
    result.reviewRevision = reviewRevision([original,zh,dual]);
    result.zh = zh.state === 'valid'; result.dual = dual.state === 'valid';
    if (result.zh || result.dual) {
        const old = targetLang === 'zh' ? location.old : location.old?.editions?.[targetLang];
        const outputs = [zh.fingerprint || zh.state, dual.fingerprint || dual.state];
        // Source byte changes are conservative (including annotations), but mtime-only touches are not.
        // A genuinely rebuilt readable output establishes a fresh relationship.
        const rebuilt = old && outputs.some((value, i) => value !== old.outputs[i] && [zh, dual][i].state === 'valid');
        const relationshipSource = expectedSourceSignature || source;
        result.state = expectedSourceSignature ? (expectedSourceSignature === source ? 'translated' : 'stale') : old && old.source !== source && !rebuilt ? 'stale' : 'translated';
        if (!await stableSource()) return {state:'unknown',zh:false,dual:false};
        if ((result.state === 'translated' || expectedSourceSignature) && (!old || old.source !== relationshipSource || old.sourceLang !== result.sourceLang || outputs.some((v,i) => old.outputs[i] !== v))) {
            const record = {source:relationshipSource, outputs, sourceLang:result.sourceLang};
            const bundle = location.old || {source, outputs:['missing','missing']};
            if (targetLang === 'zh') Object.assign(bundle, record);
            else bundle.editions = {...bundle.editions, [targetLang]:record};
            try { await saveRelationship(location, bundle); }
            catch { return {state:'unknown',zh:result.zh,dual:result.dual}; }
        }
        if (!await stableSource()) return {state:'unknown',zh:false,dual:false};
    } else result.state = [zh.state, dual.state].includes('unknown') ? 'unknown' : [zh.state, dual.state].includes('invalid') ? 'invalid' : 'missing';
    if(result.state==='missing' && !await stableSource())return {state:'unknown',zh:false,dual:false};
    return result;
}
// Acknowledging an alert is local UI state. Invalidate only for new evidence,
// never silence an alert for a replacement PDF or a different failed output.
function reviewRevision(parts) {
    return createHash('sha256').update(JSON.stringify(parts.map(x=>[x.state,x.fingerprint || x.statSignature]))).digest('hex').slice(0,32);
}
export function classifySourceSamples(samples) {
    const pages=samples.map(text=>{
        const t=text.normalize('NFKC'), letters=(t.match(/\p{L}/gu)||[]).length;
        const han=(t.match(/\p{Script=Han}/gu)||[]).length;
        const kana=(t.match(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)||[]).length;
        return {letters,han,kana,t};
    });
    const sum=key=>pages.reduce((n,p)=>n+p[key],0);
    const total=sum('letters'),han=sum('han');
    if(!total)return 'unknown';
    const dense=pages.filter(p=>p.han>=55 && p.han/p.letters>=0.42 && p.kana/p.letters<0.02);
    if(sum('kana')/total<0.02 && ((han>=80 && han/total>=0.32) ||
        (han>=24 && han/total>=0.62) || dense.length>=2))return 'chinese';
    // A mixed-language sample or a scan needs review, not a paid guess.
    const text=pages.map(p=>p.t).join('\n');
    const kana=(text.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu)||[]).length;
    const hangul=(text.match(/\p{Script=Hangul}/gu)||[]).length;
    if (kana >= 35 && kana/total > .16 && hangul/total < .02) return 'japanese';
    if (hangul >= 45 && hangul/total > .36 && kana/total < .02) return 'korean';
    if (total >= 180 && han/total < .03 && sum('kana')/total < .02) {
        const tokens=text.toLowerCase().match(/\p{L}+/gu)||[];
        const scores = Object.entries({
            german:'der des das die für wir einer sie durch zur und von mit ist auf eine werden sich wird aus nicht als sind einem auch den über dem',
            french:'les une pour nous cette du de la dans que et au des qui par sur est sont aux avec entre pas ces leur peut plus',
            spanish:'los las por como nuestro nuestra para se una del de el la los en que con sobre entre son este esta su más estos puede',
        }).map(([language, vocab]) => {
            const common=new Set(vocab.split(' ')), hits=tokens.filter(token=>common.has(token));
            return {language,hits:hits.length,distinct:new Set(hits).size};
        }).sort((a,b)=>b.hits-a.hits);
        if (scores[0].distinct>=7 && scores[0].hits>=tokens.length*.15 && scores[0].hits>scores[1].hits*1.5) return scores[0].language;
    }
    const words=text.toLowerCase().match(/[a-z]{2,}/g) || [];
    const common=new Set('the of and to in is for that with as are this we be by an on from which these have has was were not can our it its at or their using'.split(' '));
    if(total>=180 && (text.match(/[a-zA-Z]/g)||[]).length/total>.90 && words.length>=28 &&
       new Set(words.filter(w=>common.has(w))).size>=5 && dense.length<2)return 'english';
    return 'unknown';
}
function sourceLanguage(pdf) {
    return pdf.language??(pdf.language=classifySourceSamples(pdf.samples || [pdf.text]));
}
export async function detectPaperLanguage(ref) {
    if (typeof ref?.pdfPath !== 'string') return 'unknown';
    const pdf = await localPDF(ref.pdfPath);
    if (pdf.state !== 'valid') return 'unknown';
    if (!['unknown','english'].includes(sourceLanguage(pdf))) return sourceLanguage(pdf);
    const text = pdf.text.normalize('NFKC');
    const letters = text.match(/\p{L}/gu) || [];
    if (letters.length < 300) return 'unknown';
    const ascii = letters.filter(c => /[a-z]/i.test(c)).length / letters.length;
    if (ascii < 0.7) return 'unknown';
    const words = text.toLowerCase().match(/[a-z]+/g) || [];
    const common = new Set('the of and to in is for that with as are this we be by an on from which these have has was were not can our it its a at or their using'.split(' '));
    const hits = words.filter(w => common.has(w));
    if (ascii >= 0.97 && words.length >= 60 && hits.length / words.length >= 0.12 && new Set(hits).size >= 9) return 'english';
    return 'unknown';
}

// Display-only cache. Never used to authorize queueing, charging, or a PDF write.
// Compare the three current files with a previously verified health record.
// Do not instantiate three PDF renderers just to list one unchanged paper.
const summaries=new Map();
async function stampForList(file) {
    try { return signature(await safeStat(file)); }
    catch(e){ if(e.code==='ENOENT')return 'missing'; throw e; }
}
export async function displayHealth(ref) {
    const source=ref.pdfPath, stem=source.slice(0,-extname(source).length);
    const files=[source,stem+'-zh.pdf',stem+'-dual.pdf'];
    const stamps=await Promise.all(files.map(stampForList));
    if(stamps[0]==='missing')return {state:'unknown',zh:false,dual:false};
    const identity=stamps.join('|');
    const previous=summaries.get(source);
    if(previous?.identity===identity && previous.until>Date.now())return previous.result;
    let result;
    if(stamps[1]!=='missing'||stamps[2]!=='missing'){
        const {old}=await readRelationship(ref);
        if(old){
            const expected=[old.source,...old.outputs];
            const hashes=[];
            for(let i=0;i<files.length;i++) {
                if(stamps[i]==='missing'){hashes.push('missing');continue;}
                if(!/^[a-f0-9]{64}$/.test(expected[i]))break;
                const digest=await sourceFingerprint({pdfPath:files[i]});
                if(digest!==expected[i])break;
                hashes.push(digest);
            }
            if(hashes.length===3 && hashes.every((digest,i)=>digest===expected[i])){
                let sourceLang = old.sourceLang;
                if(!sourceLang) {
                    const parsed=await localPDF(source);
                    sourceLang=parsed.state==='valid' ? languageCode(sourceLanguage(parsed)) : 'unknown';
                }
                result={state:'translated',zh:hashes[1]!=='missing',dual:hashes[2]!=='missing',sourceLang:languageCode(sourceLang),sourceLanguage:languages[languageCode(sourceLang)]||'unknown',
                    reviewRevision:reviewRevision(hashes.map(fingerprint=>({state:fingerprint==='missing'?'missing':'valid',fingerprint})))};
            }
        }
    }
    if(!result)result=await translationHealth(ref);
    const after=await Promise.all(files.map(stampForList));
    if(after.join('|')!==identity)return {state:'unknown',zh:false,dual:false};
    if(result.state!=='unknown'){
        summaries.set(source,{identity,result,until:Date.now()+300000});
        if(summaries.size>3000)summaries.delete(summaries.keys().next().value);
    }
    return result;
}

// Only the display path scans all editions. Charge checks and retries always
// verify one requested language using translationHealth and a fresh signature.
export async function editionHealth(ref, display = false) {
    const primary = await (display ? displayHealth(ref) : translationHealth(ref));
    const targetStates = {zh:primary.state};
    const verified = primary.state === 'translated' ? ['zh'] : [];
    for (const code of targets) {
        if (code === 'zh' || !editionPaths(ref, code).some(existsSync)) continue;
        const entry = await translationHealth(ref, {targetLang:code});
        targetStates[code] = entry.state;
        if (entry.state === 'translated') verified.push(code);
    }
    return {...primary, targetStates, targets:verified};
}
