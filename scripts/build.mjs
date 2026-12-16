#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const FORCE = args.includes('--force');
const srcIdx = args.indexOf('--src');
const SRC = path.resolve(ROOT, srcIdx >= 0 ? args[srcIdx + 1] : 'tools-src');
const OUT = path.join(ROOT, 'tools');
const ITER = 600000;
const MIN_PASS = 12;

const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
const posix = p => p.split(path.sep).join('/');
const urlOf = rel => '/' + rel.split('/').map(encodeURIComponent).join('/');
const die = msg => { console.error('\nERROR: ' + msg); process.exit(1); };

function encryptBytes(key, plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, ct, c.getAuthTag()]);
}
function decryptBytes(key, blob) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
  d.setAuthTag(blob.subarray(blob.length - 16));
  return Buffer.concat([d.update(blob.subarray(12, blob.length - 16)), d.final()]);
}
const derive = (pass, salt, iter) => crypto.pbkdf2Sync(pass, salt, iter, 32, 'sha256');

function ask(question, hidden = false) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = s => { if (!rl.muted) rl.output.write(s); };
    }
    rl.question(question, answer => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(answer); });
    if (hidden) rl.muted = true;
  });
}

const RES_EXT = /\.(?:js|mjs|css|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|json|wasm|mp3|ogg|wav)$/i;
const CDN_HOSTS = /^(?:cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|unpkg\.com|raw\.githubusercontent\.com|fonts\.googleapis\.com|fonts\.gstatic\.com|ajax\.googleapis\.com|esm\.sh|cdn\.skypack\.dev)$/;
function findExternals(text) {
  const found = new Set();
  for (const m of text.matchAll(/https?:\/\/[^\s"'`<>()\\]+/g)) {
    const raw = m[0].replace(/[.,;]+$/, '');
    if (raw.includes('${') || raw.includes('{{') || raw.includes('...')) continue;
    try {
      const u = new URL(raw);
      u.hash = '';
      if (CDN_HOSTS.test(u.hostname) || RES_EXT.test(u.pathname)) found.add(u.href);
    } catch {}
  }
  return found;
}

function parseTool(text) {
  const m = text.match(/^﻿?\s*<!--([\s\S]*?)-->\s*/);
  if (m && m[1].trim() && !/^\s*doctype/i.test(m[1])) {
    return { name: m[1].replace(/\s+/g, ' ').trim(), html: text.slice(m[0].length) };
  }
  return { name: null, html: text.replace(/^﻿/, '') };
}

(async () => {
  if (!fs.existsSync(SRC)) {
    fs.mkdirSync(SRC, { recursive: true });
    die(`Created ${SRC}. Put your plain .html tools in it, then run the build again.`);
  }

  let pass = process.env.VAULT_PASS;
  const interactive = !pass;
  if (interactive) {
    if (!process.stdin.isTTY) die('No terminal to ask for a passphrase. Set VAULT_PASS or run this in a terminal.');
    pass = await ask('Passphrase: ', true);
  }
  if (!pass || pass.length < MIN_PASS) die(`Passphrase must be at least ${MIN_PASS} characters.`);

  let old = null;
  const vjPath = path.join(ROOT, 'vault.json');
  const vePath = path.join(ROOT, 'vault.enc');
  let salt, key, iter = ITER, mustConfirmNew = true;
  if (fs.existsSync(vjPath) && fs.existsSync(vePath)) {
    try {
      const params = JSON.parse(fs.readFileSync(vjPath, 'utf8'));
      const k = derive(pass, Buffer.from(params.salt, 'base64'), params.iter);
      const data = JSON.parse(decryptBytes(k, fs.readFileSync(vePath)).toString('utf8'));
      old = { data };
      salt = Buffer.from(params.salt, 'base64'); iter = params.iter; key = k; mustConfirmNew = false;
    } catch {
      console.log('\nA vault already exists, but this passphrase does not open it.');
      if (!FORCE) {
        if (!interactive) die('Refusing to re-encrypt with a different passphrase. Use the same one, or pass --force.');
        const a = await ask('Re-encrypt EVERYTHING with this new passphrase? (y/N) ');
        if (!/^y(es)?$/i.test(a.trim())) die('Cancelled. Nothing was changed.');
      }
    }
  }
  if (!old) {
    if (interactive && mustConfirmNew) {
      const again = await ask('Repeat passphrase: ', true);
      if (again !== pass) die('Passphrases do not match.');
    }
    salt = crypto.randomBytes(16);
    key = derive(pass, salt, iter);
  }

  const oldTools = new Map();
  (function walk(nodes) {
    for (const n of nodes || []) n.children ? walk(n.children) : oldTools.set(n.path, n);
  })(old && old.data.tools);

  const files = [];
  const warnings = [];
  const seenOut = new Set();
  const now = new Date().toISOString();
  const externalsAll = new Set();

  function toolNode(abs, relParts) {
    const raw = fs.readFileSync(abs, 'utf8');
    const parsed = parseTool(raw);
    const rel = relParts.join('/');
    let name = parsed.name;
    if (!name) {
      const t = parsed.html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const base = relParts[relParts.length - 1].replace(/\.html?$/i, '');
      name = (t && t[1].trim()) || (/^index$/i.test(base) && relParts.length > 1 ? relParts[relParts.length - 2] : base);
      warnings.push(`${rel}: no "<!-- Page name -->" on the first line, using "${name}"`);
    }
    const outPath = 'tools/' + rel.replace(/\.html?$/i, '') + '.enc';
    if (seenOut.has(outPath)) die(`Two source files would produce ${outPath}. Rename one.`);
    seenOut.add(outPath);
    const html = parsed.html;
    const hash = sha(html);
    for (const u of findExternals(html)) externalsAll.add(u);
    files.push({ outPath, html, hash });
    const prev = oldTools.get(outPath);
    return { type: 'tool', name, path: outPath, dateAdded: prev ? prev.dateAdded : now, sha: hash };
  }

  function scan(dir, relParts) {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter(e => !e.name.startsWith('.') && !e.name.startsWith('_'))
      .sort((a, b) => a.name.localeCompare(b.name));
    const htmls = entries.filter(e => e.isFile() && /\.html?$/i.test(e.name));
    const nodes = htmls.map(f => toolNode(path.join(dir, f.name), [...relParts, f.name]));
    let subCount = 0;
    for (const d of entries.filter(e => e.isDirectory())) {
      const sub = scan(path.join(dir, d.name), [...relParts, d.name]);
      if (!sub.nodes.length) continue;
      subCount++;
      if (sub.directHtml === 1 && sub.subCount === 0) nodes.push(sub.nodes[0]);
      else nodes.push({ type: 'category', name: d.name, folder: d.name, children: sub.nodes });
    }
    return { nodes, directHtml: htmls.length, subCount };
  }

  const tree = scan(SRC, []).nodes;
  if (!files.length) die(`No .html files found in ${SRC}`);

  const extra = path.join(SRC, '_extra-urls.txt');
  if (fs.existsSync(extra)) {
    for (const line of fs.readFileSync(extra, 'utf8').split(/\r?\n/)) {
      const l = line.trim();
      if (l && !l.startsWith('#')) externalsAll.add(l);
    }
  }

  let written = 0, kept = 0;
  const expected = new Set();
  for (const f of files) {
    const out = path.join(ROOT, f.outPath);
    expected.add(path.resolve(out));
    const prev = oldTools.get(f.outPath);
    if (old && prev && prev.sha === f.hash && fs.existsSync(out)) { kept++; continue; }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, encryptBytes(key, Buffer.from(f.html, 'utf8')));
    written++;
  }

  let removed = 0;
  (function prune(dir) {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { prune(p); if (!fs.readdirSync(p).length) fs.rmdirSync(p); }
      else if (!e.name.startsWith('.') && !expected.has(path.resolve(p))) { fs.unlinkSync(p); removed++; }
    }
  })(OUT);

  const shellExternals = new Set();
  const cssDir = path.join(ROOT, 'css');
  const shellTexts = [fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')];
  const listFiles = dir => !fs.existsSync(dir) ? [] : fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.name.startsWith('.')) return [];
    return e.isDirectory() ? listFiles(p) : [p];
  });
  const cssFiles = listFiles(cssDir).filter(p => /\.css$/i.test(p));
  for (const p of cssFiles) shellTexts.push(fs.readFileSync(p, 'utf8'));
  for (const t of shellTexts) for (const u of findExternals(t)) shellExternals.add(u);

  const core = { v: 1, tools: tree, externals: [...externalsAll].sort() };
  const coreJson = JSON.stringify(core);
  const oldCoreJson = old ? JSON.stringify({ v: old.data.v, tools: old.data.tools, externals: old.data.externals }) : null;
  let vaultChanged = false;
  if (coreJson !== oldCoreJson) {
    fs.writeFileSync(vePath, encryptBytes(key, Buffer.from(JSON.stringify({ ...core, built: now }), 'utf8')));
    vaultChanged = true;
  }
  if (!old) {
    fs.writeFileSync(vjPath, JSON.stringify({ v: 1, kdf: 'PBKDF2-HMAC-SHA256', iter, salt: salt.toString('base64') }, null, 2) + '\n');
  }

  const localList = [];
  const add = (urlPath, rel) => { if (fs.existsSync(path.join(ROOT, rel))) localList.push({ url: urlPath, rel }); };
  add('/', 'index.html');
  add('/index.html', 'index.html');
  add('/manifest.json', 'manifest.json');
  add('/icon.png', 'icon.png');
  add('/vault.json', 'vault.json');
  add('/vault.enc', 'vault.enc');
  for (const dirName of ['css', 'assets']) {
    for (const p of listFiles(path.join(ROOT, dirName))) {
      if (/^readme/i.test(path.basename(p))) continue;
      const rel = posix(path.relative(ROOT, p));
      localList.push({ url: urlOf(rel), rel });
    }
  }
  for (const p of listFiles(OUT)) {
    const rel = posix(path.relative(ROOT, p));
    localList.push({ url: urlOf(rel), rel });
  }
  const version = sha(localList.map(f => f.url + ':' + sha(fs.readFileSync(path.join(ROOT, f.rel)))).join('\n')).slice(0, 12);
  const tpl = fs.readFileSync(path.join(ROOT, 'scripts', 'sw.template.js'), 'utf8');
  const sw = tpl
    .replace('__VERSION__', () => version)
    .replace('__PRECACHE__', () => JSON.stringify(localList.map(f => f.url), null, 2))
    .replace('__EXTERNAL__', () => JSON.stringify([...shellExternals].sort(), null, 2));
  fs.writeFileSync(path.join(ROOT, 'service-worker.js'), sw);

  const countTools = n => n.reduce((s, x) => s + (x.children ? countTools(x.children) : 1), 0);
  const show = (nodes, indent = '  ') => nodes.forEach(n => {
    if (n.children) { console.log(`${indent}[${n.name}]`); show(n.children, indent + '  '); }
    else console.log(`${indent}${n.name}   <- ${n.path}`);
  });
  console.log('\nLibrary:');
  show(tree);
  console.log(`\n${countTools(tree)} tools  |  ${written} encrypted, ${kept} unchanged, ${removed} removed`);
  console.log(`vault.enc ${vaultChanged ? 'updated' : 'unchanged'}  |  cache version ${version}  |  ${localList.length} files precached, ${externalsAll.size} external files tracked`);
  if (!fs.existsSync(path.join(ROOT, 'icon.png'))) warnings.push('icon.png is missing in the repo root (needed to install the PWA)');
  if (!cssFiles.some(p => path.basename(p) === 'nako.css')) warnings.push('css/nako.css not found. Copy it from your public repo, otherwise the page falls back to the CDN copy (needs internet the first time)');
  if (warnings.length) console.log('\nWarnings:\n' + warnings.map(w => '  - ' + w).join('\n'));
  console.log('\nDone. Commit and push: tools/, vault.json, vault.enc, service-worker.js (and anything else that changed).');
})();
