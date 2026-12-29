// Builds ytspot's landing page into site/dist. No packages, needs Node 18 or later. Same kit as the owner's
// other products: it's published at https://chaitanyashahare.com/ytspot/ from another repository, whose
// _tools/add-product.mjs takes site/dist as it is. Links are relative, so it works at any address.
//   node site/build.mjs            build
//   node site/build.mjs --serve    build, then serve it at http://localhost:4173/ytspot/
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as analytics from './analytics.mjs';

const root = dirname(fileURLToPath(import.meta.url)), out = join(root, 'dist');
const site = 'https://chaitanyashahare.com/ytspot';
const repo = 'https://github.com/Chaitanya-Shahare/ytspot';
const zip = `${repo}/releases/latest/download/ytspot-mac-arm64.zip`; // always the newest release
// When each page's own words last changed. Change a date only when that page's words change.
const changed = { '/': '2026-12-29', '/privacy/': '2026-12-29' };

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const tokens = {
  zip, address: site.replace('https://', ''),
  // A phone can't run the app, so there the button sends the page to a Mac instead.
  get: `<a class="get on-mac" data-track="download_click" href="${zip}">Download for Mac</a><a class="alt on-mac" href="#install">or use Homebrew</a><button type="button" class="get on-phone" data-send data-track="send_to_mac">Send to my Mac</button>`,
  analytics: analytics.privacy('ytspot', 'when you click a download, copy, send or GitHub button'),
};
const fill = (text, base) => text.replace(/{{(\w+)}}/g, (_, k) => {
  const v = { ...tokens, base }[k];
  if (v === undefined) throw new Error(`Unknown {{${k}}}`);
  return v;
});
const read = (f) => readFileSync(join(root, f), 'utf8');
const css = (base) => fill(read('styles.css'), base).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s*\n\s*/g, '');

function frame({ path, title, description, body, cls = '', index = true, schema }) {
  const base = path.endsWith('/') ? '../'.repeat(path.split('/').length - 2) : '', home = base || './';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<script>if(/iPhone|iPad|Android|Mobi/.test(navigator.userAgent)||(/Macintosh/.test(navigator.userAgent)&&navigator.maxTouchPoints>1))document.documentElement.dataset.device='phone'</script>
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
${index ? '' : '<meta name="robots" content="noindex">\n'}<meta name="theme-color" content="#297da4">
<link rel="canonical" href="${site}${path}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="ytspot">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${site}${path}">
<meta property="og:image" content="${site}/assets/social.jpg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="ytspot on a Mac, showing a song’s lyrics with the current line lit">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
<meta name="twitter:image" content="${site}/assets/social.jpg">
<link rel="icon" type="image/png" href="${base}assets/icon-48.png">
<link rel="apple-touch-icon" href="${base}assets/icon-180.png">
<link rel="preload" href="${base}assets/figtree-latin-800-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="${base}assets/figtree-latin-500-normal.woff2" as="font" type="font/woff2" crossorigin>
<style>${css(base)}</style>
${schema ? `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', ...schema }).replace(/</g, '\\u003c')}</script>\n` : ''}</head>
<body class="${cls}">
<header><div class="wrap"><a class="mark" href="${home}"><img src="${base}assets/icon-180.png" width="40" height="40" alt="">ytspot</a><nav aria-label="Main"><a href="${path === '/' ? '' : home}#install">Install</a><a data-track="github_click" href="${repo}">GitHub</a></nav></div></header>
<main${cls === 'doc' ? ' class="wrap"' : ''}>${fill(body, base)}</main>
<footer><div class="wrap"><nav aria-label="More"><a data-track="github_click" href="${repo}">Source on GitHub</a><a href="${repo}/issues">Report a problem</a><a href="${base}privacy/">Privacy</a></nav>
<p>ytspot is an independent, unofficial project. It is not affiliated with, endorsed by or sponsored by YouTube, Google or Spotify. Their names are trademarks of their owners. The songs in the pictures are traditional; the recordings and covers belong to their artists.</p></div></footer>
<script>${analytics.script('ytspot')}</script>
<script>${read('page.js').replace(/^\s*\/\/.*\n/gm, '')}</script>
</body>
</html>`;
}
function write(path, text) {
  const file = join(out, path.endsWith('/') ? `${path}index.html` : path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(root, 'assets'), join(out, 'assets'), { recursive: true });
const about = 'A free YouTube Music desktop app for Mac that works like Spotify: same layout and shortcuts, no ads, synced lyrics, offline downloads and Spotify import.';
write('/', frame({
  path: '/', cls: 'home', title: 'ytspot: a free YouTube Music app for Mac that works like Spotify', description: about, body: read('pages/home.html'),
  // No rating, review or price offer: there is nothing on sale.
  schema: { '@type': 'SoftwareApplication', name: 'ytspot', description: about, url: `${site}/`, image: `${site}/assets/social.jpg`, operatingSystem: 'macOS 13 or later (Apple silicon)', applicationCategory: 'MultimediaApplication', isAccessibleForFree: true, license: 'https://opensource.org/license/mit', downloadUrl: zip, sameAs: repo, author: { '@type': 'Person', name: 'Chaitanya Shahare' } },
}));
const day = new Date(`${changed['/privacy/']}T12:00:00Z`).toLocaleDateString('en-US', { dateStyle: 'long', timeZone: 'UTC' });
write('/privacy/', frame({ path: '/privacy/', cls: 'doc', title: 'Privacy | ytspot', description: 'What ytspot’s web pages count, and what the app connects to.', body: `<article><h1>Privacy</h1><p class="date">Updated ${day}</p>${read('pages/privacy.html')}</article>` }));
write('/sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${Object.entries(changed).map(([p, d]) => `<url><loc>${site}${p}</loc><lastmod>${d}</lastmod></url>`).join('')}</urlset>\n`);
console.log('Built site/dist');

// Preview server, on this computer only, under /ytspot/ as when published. Answers byte ranges, which Safari needs for video.
if (process.argv.includes('--serve')) {
  const types = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.mp4': 'video/mp4', '.woff2': 'font/woff2', '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8' };
  const port = Number(process.env.PORT ?? 4173);
  createServer((req, res) => {
    const path = join('/', decodeURIComponent(new URL(req.url, 'http://x').pathname)); // join() removes any ../
    const file = join(out, path.replace(/^\/ytspot(?=\/)/, ''), path.endsWith('/') ? 'index.html' : '');
    if (!path.startsWith('/ytspot/') || !existsSync(file) || !statSync(file).isFile()) return res.writeHead(404).end('Not found. The page is at /ytspot/');
    const data = readFileSync(file), type = types[extname(file)] ?? 'application/octet-stream';
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    if (m) {
      const a = Number(m[1]), b = Math.min(m[2] ? Number(m[2]) : data.length - 1, data.length - 1);
      res.writeHead(206, { 'content-type': type, 'accept-ranges': 'bytes', 'content-range': `bytes ${a}-${b}/${data.length}`, 'content-length': b - a + 1 });
      return res.end(data.subarray(a, b + 1));
    }
    res.writeHead(200, { 'content-type': type, 'accept-ranges': 'bytes', 'content-length': data.length });
    res.end(data);
  }).listen(port, '127.0.0.1', () => console.log(`Preview: http://localhost:${port}/ytspot/`));
}
