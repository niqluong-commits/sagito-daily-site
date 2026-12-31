#!/usr/bin/env node
// Builds the website's news pages (for search engines) from the published editions: news/, sitemap.xml and robots.txt.
//
//   node scripts/news-pages.mjs --out <folder holding the rendered site>
//
// It runs in the public site repo (niqluong-commits/sagito-daily-site) from a scheduled GitHub Action, so a new approval
// appears without anyone doing anything; scripts/publish-site.mjs copies it there. That is why it uses nothing but Node
// itself and the public content API: no imports from this repo.
//
// Rules: only editor-approved editions are used; the same story in both age editions appears once; no source links
// (only the attribution wording a licence requires); no scripts, cookies or trackers on any page.
// news/articles.json remembers every article, because the API only lists the last 30 editions, and keeps each address
// fixed even if the headline is edited.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const ORIGIN = 'https://www.sagitodaily.app';
export const API = 'https://api.sagitodaily.app';
/** The 12-14 edition comes first, so its wording wins when the two differ. */
const READERS = ['reader', 'reader-16'];
const RECENT_DAYS = 14;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const slugify = (s) => {
  const t = String(s).normalize('NFKD').replace(/[\u0300-\u036f'’]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (t.length <= 80 ? t : t.slice(0, 81).replace(/-[^-]*$/, '').slice(0, 80)) || 'story'; // cut between words
};
const longDate = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const monthName = (m) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const clip = (s, n) => {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1).replace(/\s+\S*$/, '').replace(/[,;:.]$/, '')}…`;
};
const keyOf = (story) => createHash('sha256').update(story.source?.url || story.headline).digest('hex').slice(0, 16);
const hasText = (s) => typeof s?.headline === 'string' && s.headline.trim() && typeof s.body === 'string' && s.body.trim();

/** Every approved story the API lists, by edition date: { date: [{ key, headline, body, whyItMatters, attribution, approvedAt }] }. Throws if anything cannot be read, so a bad run changes nothing. */
export async function fetchEditions({ api = API, fetchJson = defaultFetch } = {}) {
  const days = {};
  for (const reader of READERS) {
    const { editions } = await fetchJson(`${api}/api/editions/${reader}`);
    if (!editions?.length) throw new Error(`no editions listed for ${reader}`);
    for (const { id } of editions) {
      if (!DAY.test(id)) continue; // samples and trial runs
      const e = await fetchJson(`${api}/${reader}/${id}/edition.json`);
      if (!e.curation?.approvedAt) continue;
      const stories = [].concat(e.news ?? []).filter(hasText);
      days[id] ??= [];
      days[id].push(...stories.map((s) => ({ key: keyOf(s), headline: s.headline.trim(), body: s.body.trim(), whyItMatters: s.whyItMatters?.trim() ?? '', attribution: s.source?.attribution?.trim() ?? '', approvedAt: e.curation.approvedAt })));
    }
  }
  return days;
}

async function defaultFetch(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { 'user-agent': 'sagito-daily-news-pages' } });
  if (!res.ok) throw new Error(`${res.status} from ${url}`);
  return res.json();
}

/**
 * The stored articles brought up to date. A date the API still lists is replaced by what it says now (so a story the editor
 * took out goes); older dates are kept as they are. A story is filed once, under the first date it appeared.
 */
export function mergeArticles(stored, days) {
  const old = new Map(stored.map((a) => [a.key, a]));
  const out = new Map(stored.filter((a) => !(a.date in days)).map((a) => [a.key, a]));
  const slugs = new Set([...out.values()].map((a) => `${a.date}/${a.slug}`));
  for (const date of Object.keys(days).sort()) {
    for (const s of days[date]) {
      if (out.has(s.key)) continue;
      const before = old.get(s.key);
      let slug = before?.date === date ? before.slug : slugify(s.headline);
      for (let n = 2; slugs.has(`${date}/${slug}`); n++) slug = `${slugify(s.headline)}-${n}`;
      slugs.add(`${date}/${slug}`);
      out.set(s.key, { ...s, date, slug });
    }
  }
  // Newest day first; within a day, the edition's own order (lead first).
  return [...out.values()].sort((a, b) => b.date.localeCompare(a.date));
}

const pathOf = (a) => `/news/${a.date}/${a.slug}/`;

const NEWS_STYLE = `<style>
.top{display:flex;align-items:center;justify-content:space-between;gap:16px}
.top .brand{width:min(200px,55vw);margin:0}
.top a.navlink{font-weight:600;font-size:18px;text-decoration:none}
article h1{font-size:clamp(28px,5.5vw,38px)}
.date{color:var(--muted);font-size:15px;margin:0 0 6px}
.why{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin:22px 0}
.why h2{margin:0 0 6px;font-size:18px}.why p{margin:0}
.stories{list-style:none;padding:0;margin:0}
.stories li{margin:0 0 18px}
.stories a{font-weight:600;font-size:19px;text-decoration:none}
.stories p{margin:4px 0 0;color:var(--muted)}
.credit{font-size:14px;color:var(--muted)}
</style>`;

/** The pieces lifted from the rendered home page, so the news pages follow its design and store links. */
function fromHome(html) {
  const grab = (re, what) => {
    const m = html.match(re);
    if (!m) throw new Error(`index.html no longer has the ${what}; update news-pages.mjs`);
    return m[0];
  };
  return {
    style: grab(/<style>[\s\S]*?<\/style>/, '<style> block'),
    stores: grab(/<div class="get">[\s\S]*?<\/div>/, 'store buttons'),
    footer: grab(/<footer>[\s\S]*?<\/footer>/, 'footer'),
  };
}

function page(home, { title, description, path, type = 'website', published, ld, body }) {
  const url = `${ORIGIN}${path}`;
  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${url}">
<link rel="icon" href="/assets/favicon.png" type="image/png">
<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">
<meta name="theme-color" content="#2F6FD0">
<meta property="og:type" content="${type}">
<meta property="og:site_name" content="Sagito Daily">
<meta property="og:locale" content="en_GB">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${ORIGIN}/assets/share.png">
<meta name="twitter:card" content="summary">
${published ? `<meta property="article:published_time" content="${esc(published)}">\n` : ''}<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>
${home.style}
${NEWS_STYLE}
</head>
<body>
<div class="wrap">
<nav class="top">
<a href="/"><picture><source srcset="/assets/logo-dark.svg" media="(prefers-color-scheme:dark)"><img class="brand" src="/assets/logo.svg" alt="Sagito Daily" width="260" height="73"></picture></a>
<a class="navlink" href="/news/">News</a>
</nav>
${body}
${home.footer}
</div>
</body>
</html>
`;
}

const ORG = { '@type': 'Organization', name: 'Sagito Daily', url: `${ORIGIN}/`, logo: { '@type': 'ImageObject', url: `${ORIGIN}/assets/apple-touch-icon.png` } };

/** Stories under a heading for each day. */
const listing = (articles) => [...new Set(articles.map((a) => a.date))].map((date) => `<h2>${longDate(date)}</h2>
<ul class="stories">
${articles.filter((a) => a.date === date).map((a) => `<li><a href="${pathOf(a)}">${esc(a.headline)}</a><p>${esc(clip(a.body, 150))}</p></li>`).join('\n')}
</ul>`).join('\n');

/** Writes news/, sitemap.xml and robots.txt into `out`, which must already hold the rendered index.html. */
export function writeNews({ out, articles, credit = '' }) {
  const home = fromHome(readFileSync(join(out, 'index.html'), 'utf8'));
  const dir = join(out, 'news');
  rmSync(dir, { recursive: true, force: true });
  const put = (path, html) => {
    mkdirSync(join(out, path), { recursive: true });
    writeFileSync(join(out, path, 'index.html'), html);
  };
  const creditLine = credit ? `<p class="credit">${esc(credit)}</p>` : '';
  const get = `<h2>Get Sagito Daily</h2>
<p>The news in plain words, a quiz, a comic and a country game. Free, with no ads and no account.</p>
${home.stores}`;

  const months = [...new Set(articles.map((a) => a.date.slice(0, 7)))];
  const monthLinks = months.length ? `<h2>Archive</h2>\n<ul>\n${months.map((m) => `<li><a href="/news/${m}/">News from ${monthName(m)}</a></li>`).join('\n')}\n</ul>` : '';
  const recent = [...new Set(articles.map((a) => a.date))].slice(0, RECENT_DAYS);
  const list = (path, name, description, items) => ({
    '@context': 'https://schema.org', '@type': 'CollectionPage', name, description, url: `${ORIGIN}${path}`, publisher: ORG,
    mainEntity: { '@type': 'ItemList', itemListElement: items.map((a, i) => ({ '@type': 'ListItem', position: i + 1, url: `${ORIGIN}${pathOf(a)}`, name: a.headline })) },
  });

  const about = 'Daily news for teenagers, written in plain words and checked by a human editor before it appears.';
  const shown = articles.filter((a) => recent.includes(a.date));
  put('news', page(home, {
    title: 'News for teenagers, in plain words | Sagito Daily',
    description: about,
    path: '/news/',
    ld: list('/news/', 'Sagito Daily news', about, shown),
    body: `<h1>The news, in plain words.</h1>\n<p class="lede">${about}</p>\n${listing(shown)}\n${monthLinks}\n${get}\n${creditLine}`,
  }));
  for (const m of months) {
    const items = articles.filter((a) => a.date.startsWith(m));
    const description = `Every Sagito Daily news story from ${monthName(m)}, in plain words for teenagers.`;
    put(`news/${m}`, page(home, {
      title: `News from ${monthName(m)} | Sagito Daily`,
      description,
      path: `/news/${m}/`,
      ld: list(`/news/${m}/`, `News from ${monthName(m)}`, description, items),
      body: `<h1>News from ${monthName(m)}</h1>\n${listing(items)}\n<p><a href="/news/">Latest news</a></p>\n${creditLine}`,
    }));
  }
  for (const a of articles) {
    const path = pathOf(a);
    const description = clip(a.body, 155);
    const others = articles.filter((b) => b.date === a.date && b !== a);
    put(`news/${a.date}/${a.slug}`, page(home, {
      title: `${a.headline} | Sagito Daily`,
      description,
      path,
      type: 'article',
      published: a.approvedAt,
      ld: {
        '@context': 'https://schema.org', '@type': 'NewsArticle', headline: clip(a.headline, 110), description,
        datePublished: a.approvedAt, dateModified: a.approvedAt, mainEntityOfPage: `${ORIGIN}${path}`, image: [`${ORIGIN}/assets/share.png`],
        author: ORG, publisher: ORG, isAccessibleForFree: true, inLanguage: 'en-GB',
      },
      body: `<article>
<h1>${esc(a.headline)}</h1>
<p class="date"><time datetime="${a.date}">${longDate(a.date)}</time></p>
${a.body.split(/\n{2,}/).map((p) => `<p>${esc(p.trim())}</p>`).join('\n')}
${a.whyItMatters ? `<div class="why"><h2>Why it matters</h2><p>${esc(a.whyItMatters)}</p></div>` : ''}
${a.attribution ? `<p class="credit">${esc(a.attribution)}</p>` : ''}
${creditLine}
</article>
${others.length ? `<h2>More from that day</h2>\n<ul>\n${others.map((b) => `<li><a href="${pathOf(b)}">${esc(b.headline)}</a></li>`).join('\n')}\n</ul>` : ''}
<p><a href="/news/">All news</a></p>
${get}`,
    }));
  }

  const lastmod = (items) => items.map((a) => a.approvedAt.slice(0, 10)).sort().at(-1);
  const urls = [
    ['/'], ['/privacy/'], ['/support/'],
    ['/news/', lastmod(articles)],
    ...months.map((m) => [`/news/${m}/`, lastmod(articles.filter((a) => a.date.startsWith(m)))]),
    ...articles.map((a) => [pathOf(a), a.approvedAt.slice(0, 10)]),
  ];
  writeFileSync(join(out, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(([p, d]) => `<url><loc>${ORIGIN}${p}</loc>${d ? `<lastmod>${d}</lastmod>` : ''}</url>`).join('\n')}
</urlset>
`);
  writeFileSync(join(out, 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/sitemap.xml\n`);
  writeFileSync(join(dir, 'articles.json'), `${JSON.stringify(articles, null, 1)}\n`);
}

export async function buildNews({ out, api = API, fetchJson = defaultFetch }) {
  const store = join(out, 'news', 'articles.json');
  const stored = existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : [];
  const articles = mergeArticles(stored, await fetchEditions({ api, fetchJson }));
  // The same credit the app's Me tab shows for the news, so the wording is changed in one place (credits/credits.json).
  const { lines } = await fetchJson(`${api}/credits.json`);
  writeNews({ out, articles, credit: lines?.find((l) => l.title === 'News')?.text ?? '' });
  return articles.length;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const i = process.argv.indexOf('--out');
  if (i < 0 || !process.argv[i + 1]) { console.error('usage: node news-pages.mjs --out <rendered site folder>'); process.exit(1); }
  const n = await buildNews({ out: resolve(process.argv[i + 1]) });
  console.log(`${n} news articles built.`);
}
