// Masks secrets in command lines before they are stored, copied or sent anywhere. Environment
// variables are never read by Vigil at all; this covers what people put on command lines.

const MASK = '•••';
const SECRET_WORDS = /(pass(word|wd)?|secret|token|api[-_]?key|apikey|auth|credential|private[-_]?key|access[-_]?key|session[-_]?key|bearer)/i;

const PATTERNS = [
    // --password=x, --api-key=x, --token x (value as the next word is handled below)
    [/(--?[\w-]*(?:pass(?:word|wd)?|secret|token|api[-_]?key|apikey|auth|credential|access[-_]?key)[\w-]*=)\S+/gi, `$1${MASK}`],
    // KEY=value where the key looks secret
    [/\b([A-Z0-9_]*(?:PASS(?:WORD|WD)?|SECRET|TOKEN|API_?KEY|AUTH|CREDENTIAL|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*=)\S+/g, `$1${MASK}`],
    // user:password@ in URLs
    [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, `$1${MASK}@`],
    // Authorization: Bearer xyz
    [/(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${MASK}`],
    // Well-known key shapes
    [/\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,})/g, MASK],
    [/\b(gh[pousr]_[A-Za-z0-9]{20,})/g, MASK],
    [/\b(github_pat_[A-Za-z0-9_]{20,})/g, MASK],
    [/\b(xox[abposr]-[A-Za-z0-9-]{10,})/g, MASK],
    [/\b(AKIA[0-9A-Z]{16})\b/g, MASK],
    [/\b(AIza[0-9A-Za-z_-]{30,})\b/g, MASK],
    [/\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})/g, MASK],
    [/\b(mu_|nt_)[A-Za-z0-9_-]{16,}/g, MASK],
    // Long hex or base64-looking blobs (40+ chars) are almost never meaningful to a person.
    [/\b[A-Fa-f0-9]{40,}\b/g, MASK],
    [/\b[A-Za-z0-9+/]{48,}={0,2}(?=\s|$)/g, MASK],
];

export function redact(text) {
    if (!text)
        return text;
    let out = String(text);
    for (const [re, rep] of PATTERNS)
        out = out.replace(re, rep);
    // mysql -pSECRET: only for the MySQL family, where -p glued to a value is the password.
    if (/(^|\/)(mysql|mariadb|mysqldump|mysqladmin)\b/.test(out))
        out = out.replace(/(\s-p)[^\s-]\S*/g, `$1${MASK}`);
    // "--token VALUE" / "--password VALUE": mask the word after a secret-looking flag.
    const words = out.split(' ');
    for (let i = 0; i < words.length - 1; i++) {
        if (/^--?[\w-]+$/.test(words[i]) && SECRET_WORDS.test(words[i]) && !words[i + 1].startsWith('-'))
            words[i + 1] = MASK;
    }
    return words.join(' ');
}

// Redacts every string field named in `keys`, recursively, in a copy of `value`.
export function redactDeep(value, keys = ['cmd', 'name', 'detail', 'text', 'sentence']) {
    if (Array.isArray(value))
        return value.map(v => redactDeep(v, keys));
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value))
            out[k] = typeof v === 'string' && keys.includes(k) ? redact(v) : redactDeep(v, keys);
        return out;
    }
    return value;
}
