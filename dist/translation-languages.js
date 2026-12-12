// All external values pass through the same finite allowlist before they can
// become CLI arguments, filenames, queue identities or annotation keys.
import { extname } from 'node:path';

export const languages = Object.freeze({
    zh: 'chinese', en: 'english', ja: 'japanese', ko: 'korean',
    de: 'german', fr: 'french', es: 'spanish',
});
export const targets = Object.freeze(Object.keys(languages));
export function targetCode(value = 'zh') {
    if (typeof value !== 'string' || !Object.hasOwn(languages, value)) throw new Error('请选择支持的目标语言');
    return value;
}
export function languagePair({ sourceLang = 'en', targetLang = 'zh' } = {}, allowAuto = true) {
    targetCode(targetLang);
    if (!(allowAuto && sourceLang === 'auto')) targetCode(sourceLang);
    if (sourceLang === targetLang) throw new Error('原文与目标语言不能相同');
    return { sourceLang, targetLang };
}
export function languageCode(value) {
    return targets.find(code => code === value || languages[code] === value) || 'unknown';
}
export const babelCode = value => targetCode(value) === 'zh' ? 'zh-CN' : value;

// Keep Chinese outputs backward compatible. The extra -zh stem before
// -en/-dual is reserved by the catalog: it can never be another user's
// source paper, even for legacy papers with arbitrary dotted filenames.
export function editionStem(targetLang = 'zh') {
    return targetCode(targetLang) === 'zh' ? '' : '.dpr-' + targetLang + '-zh';
}
export function editionSuffixes(targetLang) {
    const stem = editionStem(targetLang);
    return [stem + (stem ? '-en' : '-zh'), stem + '-dual'];
}
export function editionPaths(ref, targetLang = ref.targetLang) {
    const stem = ref.pdfPath.slice(0, -extname(ref.pdfPath).length);
    return editionSuffixes(targetLang).map(suffix => stem + suffix + '.pdf');
}
export function decodeVariant(value) {
    if (value == null || value === 'orig') return { kind: 'orig', targetLang: 'zh' };
    if (typeof value !== 'string') throw new Error('PDF 版本无效');
    const result = /^(zh|dual)(?:-([a-z]{2}))?$/.exec(value);
    if (!result || result[2] === 'zh') throw new Error('PDF 版本无效');
    return { kind: result[1], targetLang: targetCode(result[2]) };
}
