// backend/utils/jobTitleMatch.js
// Loose Arabic job-title key for matching ERP Pay_Job titles to the 2024 job
// list: unify alef/yaa/ta-marbuta, drop [..]/(..) notes, trailing grade
// digits, tatweel and the space after "و".
export function jobTitleKey(s) {
    return String(s || '')
        .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/ـ/g, '')
        .replace(/\[.*?\]|\(.*?\)/g, ' ')
        .replace(/(^|\s)و\s+/g, '$1و')
        .replace(/\s+\d+(\s*-\s*\d+)?\s*$/, '')
        .replace(/\s+/g, ' ')
        .trim();
}
