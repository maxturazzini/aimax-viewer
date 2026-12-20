import * as fs from 'fs';
import * as path from 'path';
import { isInsideFolder } from './server-guard';

// What a Claude Bridge "edit" run may touch: the page it was started from and
// the files that page pulls in (scripts, stylesheets, frames, and the paths its
// scripts load: includes, data files, modules). Nothing else. The run gets these
// as Edit(...) permission rules, so any other write is refused by Claude Code.

// Text files worth editing. Anything else a page references (images, fonts,
// media) is not where the words on the page live.
const EDITABLE_EXT = new Set([
    '.html', '.htm', '.js', '.mjs', '.cjs', '.json', '.css', '.md', '.markdown',
    '.txt', '.csv', '.tsv', '.yaml', '.yml', '.svg', '.xml'
]);
// Files whose own references are followed.
const SCANNED_EXT = new Set(['.html', '.htm', '.js', '.mjs', '.cjs']);

const MAX_FILES = 40;
const MAX_DEPTH = 3;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;

// <script src>, <link href>, <iframe|frame|embed src>, <object data>, <img src>
// (kept only when it is an .svg). <a href> is navigation, not part of the page.
const TAG_REF_RE = /<(script|link|iframe|frame|embed|object|img)\b[^>]*?\s(?:src|href|data)\s*=\s*["']([^"']+)["']/gi;
// Quoted relative or root paths ending in an editable extension, as scripts
// write them: fetch('data/items.json?v=2'), import './mod.js', load('/partials/x.html').
const LITERAL_REF_RE = /["'`]((?:\.{1,2}\/|\/)?[\w@%+\-./ ]*\.(?:html?|m?js|cjs|json|css|md|markdown|txt|csv|tsv|ya?ml|svg|xml))(?:[?#][^"'`\s]*)?["'`]/g;
const INLINE_SCRIPT_RE = /<script\b(?![^>]*\ssrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;

function refsIn(file: string, text: string): string[] {
    const ext = path.extname(file).toLowerCase();
    const out: string[] = [];
    if (ext === '.html' || ext === '.htm') {
        for (const m of text.matchAll(TAG_REF_RE)) {
            if (m[1].toLowerCase() === 'img' && !/\.svg$/i.test(m[2].split(/[?#]/)[0])) continue;
            out.push(m[2]);
        }
        for (const s of text.matchAll(INLINE_SCRIPT_RE)) {
            for (const m of s[1].matchAll(LITERAL_REF_RE)) out.push(m[1]);
        }
    } else {
        for (const m of text.matchAll(LITERAL_REF_RE)) out.push(m[1]);
    }
    return out;
}

// A reference resolves against the file that makes it; a leading "/" is the
// server root, i.e. the workspace root. URLs with a scheme or protocol-relative
// ones are someone else's files.
function resolveRef(ref: string, fromFile: string, root: string): string | null {
    let r = ref.trim().split(/[?#]/)[0];
    if (!r || r.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(r)) return null;
    try { r = decodeURIComponent(r); } catch { return null; }
    const abs = r.startsWith('/') ? path.resolve(root, '.' + r) : path.resolve(path.dirname(fromFile), r);
    return abs;
}

function eligible(abs: string, root: string): boolean {
    if (!isInsideFolder(abs, root)) return false;
    const rel = path.relative(root, abs);
    // No dotfiles or dot-folders (.git, .env, .vscode), no dependencies.
    if (rel.split(path.sep).some(seg => seg.startsWith('.') || seg === 'node_modules')) return false;
    if (!EDITABLE_EXT.has(path.extname(abs).toLowerCase())) return false;
    try { return fs.statSync(abs).isFile(); } catch { return false; }
}

// The pages themselves come first, then what they reference, breadth-first.
// Every returned path is an existing file inside `root`.
export function collectRelatedFiles(pages: string[], root: string): string[] {
    const found: string[] = [];
    const seen = new Set<string>();
    let frontier: string[] = [];
    for (const p of pages) {
        const abs = path.resolve(p);
        if (seen.has(abs) || !eligible(abs, root)) continue;
        seen.add(abs);
        found.push(abs);
        frontier.push(abs);
    }
    for (let depth = 0; depth < MAX_DEPTH && frontier.length && found.length < MAX_FILES; depth++) {
        const next: string[] = [];
        for (const file of frontier) {
            if (!SCANNED_EXT.has(path.extname(file).toLowerCase())) continue;
            let text: string;
            try {
                if (fs.statSync(file).size > MAX_SCAN_BYTES) continue;
                text = fs.readFileSync(file, 'utf8');
            } catch { continue; }
            for (const ref of refsIn(file, text)) {
                const abs = resolveRef(ref, file, root);
                if (!abs || seen.has(abs)) continue;
                seen.add(abs);
                if (!eligible(abs, root)) continue;
                found.push(abs);
                next.push(abs);
                if (found.length >= MAX_FILES) return found;
            }
        }
        frontier = next;
    }
    return found;
}

// Edit(...) rules for these files, in Claude Code's permission syntax: "//" is
// an absolute path, the path is a gitignore pattern, so glob characters are
// escaped. Claude Code checks the real path, so a file reached through a
// symlinked folder (OneDrive is one) gets a rule for both spellings.
export function editRulesFor(files: string[]): string[] {
    const rules = new Set<string>();
    const rule = (p: string) => 'Edit(/' + p.replace(/\\/g, '/').replace(/[*?[\]]/g, c => '\\' + c) + ')';
    for (const f of files) {
        rules.add(rule(f));
        try {
            const real = fs.realpathSync(f);
            if (real !== f) rules.add(rule(real));
        } catch { /* gone since collected: its rule is harmless */ }
    }
    return [...rules];
}
