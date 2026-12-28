/* ==========================================================================
   TripVibz build

   Two jobs:
     1. Minify JS/CSS (including the inline blocks in each page).
     2. PRE-RENDER. Pull content from Supabase and write real HTML at real
        paths, so crawlers get the article text instead of "Loading…".

   Why pre-rendering matters here: every page fetches its content client-side.
   Before this, article.html shipped 45 characters of static text and the whole
   site was 6 URLs behind query strings — which Google collapses into one
   document per file. Pre-rendering turns that into ~70 indexable pages.

   The client script still runs and re-renders the same content into #root,
   so voting and contributing keep working. The static markup is what the
   crawler indexes; the hydrated version is what the user interacts with.

   This is a size/SEO step. It is not a security boundary — everything here
   still ships to the browser.
   ========================================================================== */

import { execFileSync } from "node:child_process";
import { readdir, readFile, writeFile, mkdir, rm, stat } from "node:fs/promises";
import { join, extname, dirname } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { blockedArea } from "./lib/blocked-areas.mjs";

// Dynamic so a missing dependency produces an instruction rather than a
// module-resolution stack trace.
let transform, bundle;
try {
  ({ transform, build: bundle } = await import("esbuild"));
} catch {
  console.error("\n  esbuild isn't installed.\n");
  console.error("  Run this first:\n");
  console.error("      npm install\n");
  process.exit(1);
}

const SRC = ".";
const OUT = "dist";
// www is the host Cloudflare actually serves; the apex redirects to it.
// Canonicals must name the served host or Google indexes a redirect.
// The apex (tripvibz.com) does not serve this site (it 404s), so a SITE_URL
// pointing at it would send Facebook's crawler and Google to a dead host via
// og:url, og:image and canonicals. Force www for the apex.
const SITE = (process.env.SITE_URL || "https://www.tripvibz.com").replace(/\/$/, "")
  .replace(/^https?:\/\/tripvibz\.com$/, "https://www.tripvibz.com");
// Which build this is: the deploy's commit (Cloudflare Pages / GitHub Actions set it; a local build asks git).
// Shown in every page's footer and in /build.json, so "am I looking at the new version?" has an answer.
const BUILD = (process.env.CF_PAGES_COMMIT_SHA || process.env.GITHUB_SHA || (() => {
  try { return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; }
})()).slice(0, 12) || `dev-${Date.now().toString(36)}`;
const BUILT_AT = new Date();
const BUILD_LABEL = `Build ${BUILD.slice(0, 7)} · ${new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(BUILT_AT)} ET`;

const SUPABASE_URL = "https://nkxorlktzbgwqnfwmuus.supabase.co";
const SUPABASE_KEY = "sb_publishable_5UOevsS8KmWWGrQYNWsabg_0sVOIPmB";

// "functions" stays out: Cloudflare Pages compiles it from the project root,
// so copying it into the output would upload the handler as a static asset.
const SKIP = new Set([
  "dist", "node_modules", ".git", "supabase", ".github", "functions",
  "build.mjs", "package.json", "package-lock.json", "lighthouserc.json", "lighthouserc.mobile.json",
  // Maintenance scripts, bundle sources and docs are not site content; never publish them.
  "scripts", "lib", "data", "tests", "README.md", "CLAUDE.md", "docs", "vote.html", "add.html", "vibe.html"
]);

const THEMES = {
  what_not_to_do: {
    slug: "what-not-to-do",
    nav: "What not to do",
    chip: "What not to do",
    title: c => `What not to do in ${c}`,
    lede: c => `What to skip in ${c}, from people who know it well. Ranked by how many people say it's true.`,
    desc: c => `Local advice on what not to do in ${c} — the mistakes visitors make, written and ranked by people who live there.`
  },
  worst_times: {
    slug: "worst-times-to-visit",
    nav: "Worst times to visit",
    chip: "Worst times",
    title: c => `Worst times to visit ${c}`,
    lede: c => `The weeks, days and hours people who know ${c} would steer a friend away from — and what to do instead.`,
    desc: c => `The worst times to visit ${c}, month by month — festivals, seasons and weeks to avoid.`
  },
  hidden_gem: {
    slug: "what-locals-do",
    nav: "What locals actually do",
    chip: "What locals do",
    title: c => `What locals actually do in ${c}`,
    lede: c => `Where people who know ${c} take their friends — the parts that don't show up on the top-ten lists.`,
    desc: c => `What locals actually do in ${c} — the spots and habits that never make the top-ten lists.`
  }
};

const esc = s => String(s ?? "").replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const bytes = n => (n / 1024).toFixed(1) + "kb";
const report = [];
const pages = [];   // { path, lastmod, priority } for the sitemap

/* ---------------- data ---------------- */

async function fetchTable(name, query = "") {
  const url = `${SUPABASE_URL}/rest/v1/${name}?${query}`;
  const res = await fetch(url, {
    headers: { apikey: SUPABASE_KEY, authorization: `Bearer ${SUPABASE_KEY}` }
  });
  if (!res.ok) throw new Error(`${name}: ${res.status} ${await res.text()}`);
  return res.json();
}

async function loadContent() {
  try {
    // Tables from a migration that may not have landed yet come back empty rather than failing the build.
    const maybe = (name, query) => fetchTable(name, query).catch(() => []);
    const [cities, posts, events, eats, picks, localChecks, pickers, postVibes, restVibes, places] = await Promise.all([
      fetchTable("cities", "select=id,name,state,slug,photo,blurb,lat,lng&order=sort"),
      fetchTable("posts", "select=id,title,body,type,ups,downs,created_at,city_id,author_id,place_id"),
      fetchTable("city_events", "select=id,name,blurb,kind,severity,start_month,end_month,city_id"),
      maybe("city_top_restaurants", "select=*"),
      maybe("top3_picks", "select=user_id,city_id,rank,restaurant_id,why"),
      maybe("local_checks", "select=user_id,city_id,verified,revoked&verified=is.true"),
      maybe("profiles", "select=id,display_name,username"),
      maybe("post_vibes", "select=post_id,city_id,vibe,people"),
      maybe("restaurant_vibes", "select=restaurant_id,city_id,vibe,people"),
      // The spots takes point at (posts.place_id), for the Guide map.
      maybe("places", "select=id,name,category,lat,lng,city_id")
    ]);
    return { cities, posts, events, eats, picks, localChecks, pickers, postVibes, restVibes, places };
  } catch (err) {
    // Offline fallback for local development only. It is gitignored, so CI
    // and Cloudflare always build from live data — a stale snapshot must
    // never be what ships.
    try {
      const fixture = JSON.parse(await readFile("content.fixture.json", "utf8"));
      console.warn("\n  !! Supabase unreachable — building from content.fixture.json");
      console.warn("  !! LOCAL PREVIEW ONLY. Never deploy this output.\n");
      return fixture;
    } catch {
      console.error("\n  Supabase unreachable and no local fixture present.");
      throw err;
    }
  }
}

/* ---------------- page shell ---------------- */

const MONTHS = ["January","February","March","April","May","June","July",
                "August","September","October","November","December"];

/* assets/v2.js, loaded once for the build: the vibe list (VIBES, mirrored by the
   migration's public.vibes rows) and the "Best / Avoid / Peak crowds" summary on
   the worst-times calendar (whenSummary). One copy of each rule for the browser
   and the build, so the two never drift. */
const V2 = (() => {
  const noop = () => {};
  const ctx = { window: {}, document: { addEventListener: noop, body: { appendChild: noop } } };
  ctx.window.TV = { sb: null, auth: null, escapeHtml: s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])) };
  vm.runInNewContext(readFileSync("assets/v2.js", "utf8"), ctx);
  return ctx.window.TV2;
})();
/* assets/guide.js: the Guide tab's rules and markup, the same file the browser runs. */
const GUIDE = (() => { const ctx = {}; vm.runInNewContext(readFileSync("assets/guide.js", "utf8"), ctx); return ctx.TVGuide; })();
const VIBE_PAGE_INDEX_MIN = 3;   // a vibe page goes into Google (and the sitemap) at 3 entries
const WHEN = { summary: V2.whenSummary };
// HTML fragment -> plain text. Tags are stripped until none are left (a single
// pass can leave a tag behind, e.g. "<<b>script>"), then entities are decoded
// in one pass so "&amp;#39;" stays "&#39;" instead of being decoded twice.
// The result is plain text; head() escapes it again for the meta tag.
const ENTITY = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
function plainText(html) {
  let s = String(html ?? ""), prev;
  do { prev = s; s = s.replace(/<[^<>]*>/g, ""); } while (s !== prev);
  return s.replace(/[<>]/g, "").replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ENTITY[e]);
}
// Plain-text "Best …. Avoid …." for meta descriptions (search snippets).
function whenText(events) {
  const html = WHEN.summary(events);
  const lines = [...html.matchAll(/<em>([^<]+)<\/em>(.*?)<\/div><\/div>/g)]
    .filter(m => m[1] === "Best" || m[1] === "Avoid")
    .map(m => `${m[1] === "Best" ? "Best months" : "Avoid"}: ` + m[2].split("<br>").map(x => {
      const t = plainText(x);
      return t.includes(" · ") ? t.replace(" · ", " (") + ")" : t;
    }).join("; "));
  return lines.length ? lines.join(". ") + "." : "";
}

let REMOVED_META = "";   // set once data/removed-cities.json is read (below)
function head({ title, desc, canonical, image, noindex, og = {}, preloadImage }) {
  const ogTitle = og.title || title, ogDesc = og.desc || desc;
  return `<title>${esc(title)}</title>
${noindex ? `<meta name="robots" content="noindex,follow" />` : ""}
${preloadImage ? `<link rel="preload" as="image" href="${esc(preloadImage.href)}"${preloadImage.srcset ? ` imagesrcset="${esc(preloadImage.srcset)}" imagesizes="${esc(preloadImage.sizes)}"` : ""} fetchpriority="high" />` : ""}
<meta name="description" content="${esc(desc)}" />
${REMOVED_META}<link rel="canonical" href="${esc(canonical)}" />
<meta property="og:type" content="article" />
<meta property="og:site_name" content="TripVibz" />
<meta property="og:title" content="${esc(ogTitle)}" />
<meta property="og:description" content="${esc(ogDesc)}" />
<meta property="og:url" content="${esc(canonical)}" />
${image ? `<meta property="og:image" content="${esc(image)}" />` : ""}
${og.card ? `<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta property="og:image:type" content="image/jpeg" />
<meta property="og:image:alt" content="${esc(ogTitle)}" />` : ""}
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${esc(ogTitle)}" />
<meta name="twitter:description" content="${esc(ogDesc)}" />
${image ? `<meta name="twitter:image" content="${esc(image)}" />` : ""}`;
}

// Find <div id="X"> and replace its contents, walking nested divs to find the
// matching close. Regex alone can't do this reliably for mounts that already
// contain markup.
function injectInto(html, id, content) {
  const open = new RegExp(`<div[^>]*\\bid="${id}"[^>]*>`);
  const m = open.exec(html);
  if (!m) throw new Error(`injectInto: no #${id}`);

  const start = m.index + m[0].length;
  let depth = 1, i = start;
  const tag = /<\/?div\b[^>]*>/g;
  tag.lastIndex = start;
  let t;
  while ((t = tag.exec(html))) {
    depth += t[0][1] === "/" ? -1 : 1;
    if (depth === 0) { i = t.index; break; }
  }
  return html.slice(0, start) + content + html.slice(i);
}

// Replace the shell's <title> and inject metadata + pre-rendered body.
// The shell's own description is stripped FIRST, so it can't delete the one
// we then inject (that ordering bug shipped pages with no description).
function render(template, { title, desc, canonical, image, body, mount = "root", mounts = {}, jsonLd, noindex, og, preloadImage }) {
  let out = template.replace(/<meta name="description"[^>]*>\s*/g, "");
  const headOut = head({ title, desc, canonical, image, noindex, og, preloadImage });
  out = out.replace(/<title>[\s\S]*?<\/title>/, () => headOut);
  if (jsonLd) out = out.replace(/<\/head>/, () => jsonLd + "</head>");
  if (body) out = injectInto(out, mount, body);
  for (const [id, html] of Object.entries(mounts)) out = injectInto(out, id, html);
  return out;
}

// Resolves a city's og:image. PHOTO_BY_SLUG is filled after content loads;
// falls back to {slug}.webp for cities with no explicit photo filename.
const PHOTO_BY_SLUG = {};

// Social share cards (scripts/og_cards.py): a 1200x630 JPEG with the city's
// hook question over its photo. Facebook shows og:title in bold, so for share
// previews the title is the question itself, aimed at locals.
let OG_CARDS = {};
try { OG_CARDS = JSON.parse(await readFile("assets/og/cards.json", "utf8")); } catch {}
const ogCard = (file, title, desc) => ({ card: true, image: `${SITE}/assets/og/${file}`, title, desc });
const shareCard = city => {
  const c = OG_CARDS[city.slug];
  if (!c) return null;
  return {
    card: true,
    image: `${SITE}/assets/og/${city.slug}.jpg`,
    title: `${c.prompt} (${city.name}, vote)`,
    desc: "One tap to vote, then see how many people agree with you. Plus where people who know the city would take a friend."
  };
};
const photo = slug => `${SUPABASE_URL}/storage/v1/object/public/city-photos/` +
  encodeURIComponent(PHOTO_BY_SLUG[slug] || `${slug}.webp`);

/* ---------------- structured data (JSON-LD) ----------------
   Article + BreadcrumbList + ItemList on theme pages, BreadcrumbList on city
   pages, Organization + WebSite on the home page. Google-supported types only.

   Deliberately NOT emitting Event markup for the calendar: Google's Event
   structured data requires a concrete startDate, and our events are recurring,
   month-level (Fantasy Fest "late October", no year/day). Fabricating dates
   risks a Search Console manual action, so the calendar stays as on-page HTML
   until we track confirmed per-year dates. */

const ORG = {
  "@type": "Organization",
  "@id": `${SITE}/#org`,
  name: "TripVibz",
  url: `${SITE}/`,
  logo: `${SITE}/assets/brand/icon-512.png`,
  description: "A US city guide where people who live in a city say where they'd take a friend."
};
const WEBSITE = {
  "@type": "WebSite",
  "@id": `${SITE}/#website`,
  url: `${SITE}/`,
  name: "TripVibz",
  publisher: { "@id": `${SITE}/#org` },
  inLanguage: "en-US"
};
// Every page's JSON-LD graph carries the Organization and WebSite nodes, so a
// crawler reading one page can resolve the {"@id": …/#org} author/publisher
// references without having seen the home page. Google validates per page.
const siteGraph = (...nodes) => ({ "@context": "https://schema.org", "@graph": [ORG, WEBSITE, ...nodes.filter(Boolean)] });
// When a page has no dated content yet, use the date the current site went
// live rather than the build time, so a rebuild never "republishes" everything.
const CONTENT_EPOCH = "2026-10-17";
const isoDay = d => (d ? String(d) : CONTENT_EPOCH).slice(0, 10);
const placeOf = city => ({ "@type": "Place", name: `${city.name}${city.state ? ", " + city.state : ""}` });

function ld(obj) {
  // JSON in a script tag: escape </ so a "</script>" in data can't break out.
  return `<script type="application/ld+json">` +
    JSON.stringify(obj).replace(/</g, "\\u003c") +
    `</script>`;
}

function homeLd(cities, lastmod) {
  return ld(siteGraph({
    "@type": "WebPage",
    "@id": `${SITE}/#webpage`,
    url: `${SITE}/`,
    name: "TripVibz — where would you take a friend?",
    isPartOf: { "@id": `${SITE}/#website` },
    about: { "@id": `${SITE}/#org` },
    dateModified: isoDay(lastmod),
    inLanguage: "en-US"
  }));
}

// /cities/ — the directory of every city page.
function citiesLd(cities, countsBySlug, lastmod) {
  const url = `${SITE}/cities/`;
  return ld(siteGraph(
    {
      "@type": "CollectionPage",
      "@id": `${url}#webpage`,
      url,
      name: "Every city on TripVibz — where people who know it would take you",
      description: "Browse cities where people who know them say where they'd take a friend, what to skip and when to come.",
      isPartOf: { "@id": `${SITE}/#website` },
      breadcrumb: { "@id": `${url}#breadcrumb` },
      mainEntity: { "@id": `${url}#cities` },
      dateModified: isoDay(lastmod),
      inLanguage: "en-US"
    },
    { ...breadcrumbLd([{ name: "TripVibz", url: `${SITE}/` }, { name: "Cities", url }]), "@id": `${url}#breadcrumb` },
    {
      "@type": "ItemList",
      "@id": `${url}#cities`,
      name: "Cities on TripVibz",
      numberOfItems: cities.length,
      itemListElement: cities.map((c, i) => ({
        "@type": "ListItem", position: i + 1, name: `${c.name}${c.state ? ", " + c.state : ""}`, url: `${SITE}/${c.slug}/`
      }))
    }
  ));
}

function breadcrumbLd(items) {
  return {
    "@type": "BreadcrumbList",
    itemListElement: items.map((it, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: it.name,
      item: it.url
    }))
  };
}

function cityLd(city, url, takes = [], { title, desc, intro = "", nearby = [], lastmod } = {}) {
  const ranked = takes.slice().sort((a, b) => (b.ups - b.downs) - (a.ups - a.downs));
  const page = {
    "@type": "CollectionPage",
    "@id": `${url}#webpage`,
    url,
    name: title,
    description: desc,
    // The editors' intro is the page's own text, written by TripVibz (never a
    // local's take), so it is the page abstract with the Organization as author.
    ...(intro ? { abstract: intro, author: { "@id": `${SITE}/#org` } } : {}),
    isPartOf: { "@id": `${SITE}/#website` },
    publisher: { "@id": `${SITE}/#org` },
    about: placeOf(city),
    breadcrumb: { "@id": `${url}#breadcrumb` },
    ...(ranked.length ? { mainEntity: { "@id": `${url}#takes` } } : {}),
    ...(nearby.length ? { relatedLink: nearby.map(c => `${SITE}/${c.slug}/`) } : {}),
    dateModified: isoDay(lastmod),
    inLanguage: "en-US"
  };
  const crumbs = { ...breadcrumbLd([
    { name: "TripVibz", url: `${SITE}/` },
    { name: "Cities", url: `${SITE}/cities/` },
    { name: city.name, url }
  ]), "@id": `${url}#breadcrumb` };
  // Populated city pages: the ranked takes as an ItemList (same order as the page).
  const list = ranked.length ? {
    "@type": "ItemList",
    "@id": `${url}#takes`,
    name: `Takes on ${city.name} from people who know it`,
    numberOfItems: ranked.length,
    itemListOrder: "https://schema.org/ItemListOrderDescending",
    itemListElement: ranked.map((t, i) => ({
      "@type": "ListItem", position: i + 1, name: t.title, url: `${SITE}/t/${t.id}`
    }))
  } : null;
  return ld(siteGraph(page, crumbs, list));
}

function articleLd(city, theme, takes, url, cfg, image) {
  const dates = takes.map(t => t.created_at).filter(Boolean).sort();
  const published = dates[0] || CONTENT_EPOCH;
  const modified = dates[dates.length - 1] || published;

  const graph = [
    {
      "@type": "Article",
      "@id": `${url}#article`,
      headline: cfg.title(city.name),
      description: cfg.desc(city.name),
      mainEntityOfPage: url,
      isPartOf: { "@id": `${SITE}/#website` },
      inLanguage: "en-US",
      datePublished: published,
      dateModified: modified,
      image: image ? [image] : undefined,
      author: { "@id": `${SITE}/#org` },
      publisher: { "@id": `${SITE}/#org` },
      about: placeOf(city)
    },
    breadcrumbLd([
      { name: "TripVibz", url: `${SITE}/` },
      { name: city.name, url: `${SITE}/${city.slug}/` },
      { name: cfg.nav, url }
    ])
  ];

  // The ranked contributions as an ItemList — the substance of the page.
  const ranked = takes.slice()
    .sort((a, b) => (b.ups - b.downs) - (a.ups - a.downs) ||
                    new Date(a.created_at) - new Date(b.created_at));
  if (ranked.length) {
    graph.push({
      "@type": "ItemList",
      "@id": `${url}#takes`,
      name: cfg.title(city.name),
      numberOfItems: ranked.length,
      itemListOrder: "https://schema.org/ItemListOrderDescending",
      itemListElement: ranked.map((t, i) => ({
        "@type": "ListItem",
        position: i + 1,
        name: t.title,
        url: `${SITE}/t/${t.id}`
      }))
    });
  }

  return ld(siteGraph(...graph));
}

/* ---------------- topic page title + description ----------------
   Search Console (Oct 2026): the worst-times pages earn most of the site's
   impressions — for weather, hurricane and "when to go" searches — at position
   3–7 with no clicks. The snippet now answers the question (best months, months
   to avoid) instead of a generic line, and "by locals" is only claimed when
   locals have actually posted. */
/* The year in search titles is the year people are planning for. From Dec 15
   the titles already say next year: searches for "best time to visit <city>"
   in late December are for next year's trips, and a page built in December
   then doesn't say last year's number all January if nothing rebuilds it
   (Dec 2026: the live titles said "(2026)" with no deploy scheduled after
   Jan 1). tests/static.mjs checks the same rule. */
function titleYear(now = new Date()) {
  const y = now.getFullYear();
  return now.getMonth() === 11 && now.getDate() >= 15 ? y + 1 : y;
}
function pageTitle(t, theme, city, takes, events) {
  const yr = titleYear();
  // Nov 2026: the searches reaching these pages are "<city> weather",
  // "average temps in <city> by month"; the page now carries NOAA's monthly
  // averages, so the title leads with what people type.
  if (theme === "worst_times" && CLIMATE[city.slug])
    // Dec 2026: "best time to visit atlanta" brought 11 impressions at
    // position ~55 to a page whose title only said "worst"; best-time searches
    // are the larger demand, and the page already names the best months.
    return `${city.name} weather by month: best & worst time to visit (${yr})`;
  if (theme === "worst_times" && events.length)
    return `Worst time to visit ${city.name}: month-by-month guide (${yr})`;
  return `${t.title(city.name)} (${yr})${takes.length ? " — by locals" : ""}`;
}
function pageDesc(t, theme, city, takes, events) {
  if (theme === "worst_times" && events.length) {
    const sum = whenText(events);
    if (sum) {
      const full = `${sum} ${city.name} month by month: weather, festivals and price seasons.`;
      return full.length <= 158 ? full : clip(`${sum} Weather, festivals and prices by month.`, 158);
    }
  }
  return t.desc(city.name);
}

/* ---------------- weather by month ----------------
   Search Console (Nov 2026): most impressions on the worst-times pages come
   from "<city> weather by month" / "average temps in <city> in January"
   searches. The page now answers them with NOAA's 1991–2020 climate normals
   (data/climate/normals.json, fetched once; normals change once a decade).
   Pre-rendered only: article.html keeps this block across hydration. */
let CLIMATE = {};
function climateHtml(city) {
  const c = CLIMATE[city.slug];
  if (!c || !Array.isArray(c.months) || c.months.length !== 12) return "";
  const M = c.months;
  const hot = M.reduce((b, m, i) => m[0] > M[b][0] ? i : b, 0);
  const cold = M.reduce((b, m, i) => m[1] < M[b][1] ? i : b, 0);
  const wet = M.reduce((b, m, i) => m[2] > M[b][2] ? i : b, 0);
  const rows = M.map((m, i) => `<tr><th scope="row">${MONTHS[i].slice(0, 3)}</th><td>${m[0]}°</td><td>${m[1]}°</td><td>${m[2].toFixed(1)}</td><td>${m[3] ?? "–"}</td></tr>`).join("");
  return `<section class="climate" id="tv-climate" aria-labelledby="climate-h"><h2 id="climate-h">Average weather in ${esc(city.name)} by month</h2>
<p class="sub">Warmest: ${MONTHS[hot]} (avg high ${M[hot][0]}°F). Coolest nights: ${MONTHS[cold]} (avg low ${M[cold][1]}°F). Wettest: ${MONTHS[wet]} (${M[wet][2].toFixed(1)} in of rain).</p>
<div class="clim-wrap"><table class="clim"><thead><tr><th scope="col">Month</th><th scope="col">High °F</th><th scope="col">Low °F</th><th scope="col">Rain (in)</th><th scope="col">Rainy days</th></tr></thead><tbody>${rows}</tbody></table></div>
<p class="src">Averages for 1991–2020 at ${esc(c.station_label)}, from NOAA's U.S. Climate Normals. Not a forecast. Rainy days = days with at least 0.1 in.</p></section>`;
}

/* Weather by month in nearby cities (worst-times pages only).
   Search Console (Nov 2026): the worst-times pages hold almost all of the
   site's impressions, but each one linked only to its own city's pages. These
   links let Google and readers move between the weather pages (Fort Lauderdale
   -> Miami, Naples...). Same nearby rule as the city pages (same state, then
   distance), limited to cities that have NOAA data. Pre-rendered; article.html
   keeps it across hydration. */
function nearbyWeatherHtml(list) {
  const withData = list.filter(c => CLIMATE[c.slug] && Array.isArray(CLIMATE[c.slug].months) && CLIMATE[c.slug].months.length === 12);
  if (!withData.length) return "";
  return `<nav class="nearby" id="tv-nearby-weather" aria-labelledby="nw-h"><h2 id="nw-h">Weather by month nearby</h2><div class="nearby-list">${
    withData.map(c => {
      const highs = CLIMATE[c.slug].months.map(m => m[0]);
      return `<a href="/${esc(c.slug)}/worst-times-to-visit/">${esc(c.name)}<span>highs ${Math.min(...highs)}–${Math.max(...highs)}°F</span></a>`;
    }).join("")
  }</div></nav>`;
}

/* ---------------- article body ---------------- */

function articleBody(city, theme, takes, events, nearby = []) {
  const t = THEMES[theme];
  const list = takes
    .slice()
    .sort((a, b) => (b.ups - b.downs) - (a.ups - a.downs) ||
                    new Date(a.created_at) - new Date(b.created_at));

  const entries = list.length
    ? `<ol class="entries">${list.map(p => `<li class="entry"><a class="t" href="/t/${esc(p.id)}">${esc(p.title)}</a>${
        p.body ? `<div class="more">${esc(p.body)}</div>` : ""
      }<div class="foot"><span class="who">${p.ups} say true</span></div></li>`).join("")}</ol>`
    : `<div class="empty-article"><b>A friend is visiting ${esc(city.name)}. Where do you take them?</b>
       <p>Say it here and visitors will actually read it. One sentence is enough.</p>
       <a class="btn coral" href="/${esc(city.slug)}/add/?kind=${theme}">Add your take</a></div>`;

  const cal = theme === "worst_times" && events.length
    ? `<section class="cal"><div class="cal-head"><h2>${esc(city.name)} month by month</h2><p class="sub">Festivals, conventions, weather and price seasons that change what a visit is like. <b>Researched by the TripVibz editors</b> from official event and weather sources, and checked monthly. Dates shift year to year, so confirm the exact weekend before you book.</p></div><div class="when-t cal-sum">${WHEN.summary(events)}</div>${
        MONTHS.map((m, i) => {
          const inM = events.filter(e => e.start_month <= e.end_month
            ? (i + 1 >= e.start_month && i + 1 <= e.end_month)
            : (i + 1 >= e.start_month || i + 1 <= e.end_month));
          if (!inM.length) return "";
          return `<div class="ev"><h3>${m}</h3>${inM.map(e =>
            `<p><b>${esc(e.name)}</b> — ${esc(e.severity)}${e.blurb ? `. ${esc(e.blurb)}` : ""}</p>`).join("")}</div>`;
        }).join("")
      }</section>`
    : "";

  const clim = theme === "worst_times" ? climateHtml(city) : "";

  return `<a class="back" href="/${esc(city.slug)}/">← ${esc(city.name)}</a>
${heroImg(city, { short: true })}
<div class="hd">
  <div class="kicker">${esc(city.name)}${city.state ? ", " + esc(city.state) : ""}</div>
  <h1>${esc(t.title(city.name))}</h1>
  <p class="lede">${esc(t.lede(city.name))}</p>
  <div class="by">${list.length} take${list.length === 1 ? "" : "s"}</div>
</div>
${cal}
${clim}
<nav class="chips" aria-label="Show"><a class="chip" href="/${esc(city.slug)}/" aria-pressed="false">Everything</a>${Object.keys(THEMES).map(k =>
  `<a class="chip" href="/${esc(city.slug)}/${THEMES[k].slug}/" aria-pressed="${k === theme}">${esc(THEMES[k].chip)}</a>`).join("")}</nav>
${entries}
${theme === "worst_times" ? nearbyWeatherHtml(nearby) : ""}`;
}

// Without these, every city and article page is orphaned: the home page and
// city index build their grids in JS, so a crawler following links finds
// nothing beyond the two shells. Pre-render real <a> tags.
//
// The markup and ORDER here match what the page scripts produce, so when the
// live data arrives the scripts update text in place instead of replacing the
// grid. (Replacing it moved different photos into the viewport a second time,
// and that late paint — not the hero — became the page's Largest Contentful
// Paint, ~3.5 s on a phone.) The first two tiles are the LCP candidates on
// phones, so they are fetched at high priority.

// Home: every city, emptiest first — the gap is the invitation (index.html renderNeeds).
function cityGrid(cities, countsBySlug) {
  // Cities with takes first (most first), so a new visitor sees real advice before the empty cities.
  const ordered = cities.slice().sort((a, b) => (countsBySlug[b.slug] || 0) - (countsBySlug[a.slug] || 0) || a.name.localeCompare(b.name));
  return ordered.map((c, i) => {
    const n = countsBySlug[c.slug] || 0;
    return `<a class="need" href="/${esc(c.slug)}/what-not-to-do/" data-slug="${esc(c.slug)}">
      ${gridImg(c, i, "(max-width: 640px) calc(50vw - 22px), 180px", { width: 336, height: 132 })}
      <span class="scrim"></span>
      <span class="txt"><b>${esc(c.name)}</b>
      <span class="s">${esc(c.state || "")}</span>
      <span class="n${n ? "" : " thin"}">${n ? `${n} take${n === 1 ? "" : "s"}` : "Be the first"}</span></span></a>`;
  }).join("");
}

// Home: the three counters above the grid (index.html renderStats).
// "10 takes · 1 contributor" reads as a one-person site, so below
// STATS_MIN_CONTRIBUTORS the counters are written hidden (index.html hides the
// row with them). The page script only updates numbers in place, so the row
// stays hidden until a build with enough contributors.
const STATS_MIN_CONTRIBUTORS = 5;
function homeStats(cities, posts) {
  const locals = new Set(posts.map(p => p.author_id).filter(Boolean)).size;
  const hid = locals < STATS_MIN_CONTRIBUTORS ? " hidden" : "";
  return `<div class="stat"${hid}><b>${posts.length}</b><span>${posts.length === 1 ? "take" : "takes"}</span></div>
      <div class="stat"${hid}><b>${locals}</b><span>${locals === 1 ? "contributor" : "contributors"}</span></div>
      <div class="stat"${hid}><b>${cities.length}</b><span>${cities.length === 1 ? "city open" : "cities open"}</span></div>`;
}

// /cities/: the same card places.html draws (its card()), split into the
// "Live now" and "Open for takes" grids the way its render() does.
function hueFor(name) { let h = 0; for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360; return h; }
function cityCard(c, i, n) {
  const live = n > 0, h = hueFor(c.name);
  return `<a class="city-card${live ? "" : " is-thin"}" href="/${esc(c.slug)}/" data-slug="${esc(c.slug)}">
      <div class="city-top" style="background:linear-gradient(135deg, hsl(${h} 55% 52%), hsl(${(h + 38) % 360} 60% 42%))">
        ${gridImg(c, i, "(max-width: 640px) calc(100vw - 42px), 256px", { cls: "city-img", width: 232, height: 104, tile: true, eager: CITIES_EAGER_TILES })}
        <span class="pin">📍</span>
        <span class="city-state">${esc(c.state || "US")}</span>
      </div>
      <div class="city-body">
        <h3>${esc(c.name)}</h3>
        <p>${esc(c.blurb || "")}</p>
        <div class="city-foot${live ? "" : " soon"}">${live ? `${n} take${n === 1 ? "" : "s"}` : "No takes yet — be the first"}</div>
      </div></a>`;
}
// /cities/ quick picks: the state chips the page script draws (places.html
// renderChips), in the HTML so the grid doesn't drop when the script adds
// them after the city list loads (that shift was the page's whole CLS, Nov 2026).
// "Near you" and recently viewed depend on the visitor, so only the script adds those.
await import("./assets/search.js");
function stateChips(cities) {
  return globalThis.TVSearch.stateCounts(cities).filter(s => s.count > 1)
    .map(s => `<button type="button" class="qchip" data-state="${esc(s.name)}" aria-pressed="false">${esc(s.name)} <span class="n">${s.count}</span></button>`).join("");
}
function cityLists(cities, countsBySlug) {
  // Most takes first, like the home grid and the page script (places.html render).
  const live = cities.filter(c => (countsBySlug[c.slug] || 0) > 0).sort((a, b) => (countsBySlug[b.slug] || 0) - (countsBySlug[a.slug] || 0));
  const soon = cities.filter(c => !((countsBySlug[c.slug] || 0) > 0));
  // Tile index runs across both grids: the first rows on the page are eager whichever grid they sit in.
  let i = 0;
  return {
    live: live.map(c => cityCard(c, i++, countsBySlug[c.slug] || 0)).join(""),
    soon: soon.map(c => cityCard(c, i++, countsBySlug[c.slug] || 0)).join(""),
    hasLive: live.length > 0, hasSoon: soon.length > 0
  };
}

/* ---------------- editorial intros + nearby cities ----------------
   Empty city pages get a short intro clearly labeled as written by the
   TripVibz editors (never presented as a local's take). Sources are kept in
   the growth log, not on the page. Shown until the city has 3+ takes. */
const INTRO_MIN_TAKES = 3;
// Trim to a whole word under n characters for meta descriptions.
function clip(text, n) {
  const t = String(text).replace(/\s+/g, " ").trim();
  if (t.length <= n) return t;
  return t.slice(0, n - 1).replace(/[\s,;:.]+\S*$/, "") + "…";
}
// One sentence per line reads faster than a paragraph. "St." and friends don't end a sentence.
function introPoints(intro) {
  return String(intro).split(/(?<![A-Z]\.)(?<!\bSt\.)(?<!\bMt\.)(?<!\bFt\.)(?<=[.!?])\s+(?=[A-Z0-9])/).map(s => s.trim()).filter(Boolean);
}
function editorsHtml(city, intro) {
  if (!intro) return "";
  return `<section class="editors" id="tv-editors" aria-labelledby="tv-editors-h">
<div class="editors-k">From the TripVibz editors</div>
<h2 class="editors-h" id="tv-editors-h">Good to know about ${esc(city.name)}</h2>
<ul>${introPoints(intro).map(s => `<li>${esc(s)}</li>`).join("")}</ul>
<div class="editors-note">Written by TripVibz, not by locals. Know ${esc(city.name)}? <a href="/${esc(city.slug)}/add/">Add your take</a> and tell us what we missed.</div>
</section>`;
}

const toRad = d => d * Math.PI / 180;
function miles(a, b) {
  if (a.lat == null || b.lat == null) return Infinity;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 3959 * 2 * Math.asin(Math.sqrt(h));
}
// Same state first, then by distance. Internal links so no city page is a dead end.
function nearbyCities(city, cities, n = 4) {
  return cities.filter(c => c.slug !== city.slug)
    .map(c => ({ c, same: c.state && c.state === city.state ? 0 : 1, d: miles(city, c) }))
    .sort((x, y) => x.same - y.same || x.d - y.d)
    .slice(0, n).map(x => x.c);
}
function nearbyHtml(list) {
  if (!list.length) return "";
  return `<nav class="nearby" id="tv-nearby" aria-label="Nearby on TripVibz"><h2>Nearby on TripVibz</h2><div class="nearby-list">${
    list.map(c => `<a href="/${esc(c.slug)}/">${esc(c.name)}${c.state ? `<span>${esc(c.state)}</span>` : ""}</a>`).join("")
  }</div></nav>`;
}

/* ---------------- Locals' top 3 restaurants ----------------
   Rolled up from top3_picks (migration 20261030140000) through the
   city_top_restaurants view: verified locals' points first, then everyone's.
   The same markup city.html draws (eatsHtml there mirrors this), so the page
   script refreshes it in place. */
const shortName = p => {
  const n = ((p && (p.display_name || p.username)) || "").trim().split(/\s+/);
  return !n[0] ? "A local" : n.length > 1 ? `${n[0]} ${n[n.length - 1][0]}.` : n[0];
};
function eatsHtml(city, { eats, picks, localChecks, pickers, restVibes = [] }) {
  const rvc = {};
  restVibes.filter(x => x.city_id === city.id).forEach(x => { (rvc[x.restaurant_id] = rvc[x.restaurant_id] || {})[x.vibe] = x.people; });
  const verified = new Set(localChecks.filter(l => l.city_id === city.id && l.verified && !l.revoked).map(l => l.user_id));
  const profile = Object.fromEntries(pickers.map(p => [p.id, p]));
  const rows = eats.filter(r => r.city_id === city.id)
    .sort((a, b) => b.verified_points - a.verified_points || b.points - a.points || b.firsts - a.firsts || a.name.localeCompare(b.name))
    .slice(0, 10);
  const cityPicks = picks.filter(p => p.city_id === city.id);
  const people = new Set(cityPicks.map(p => p.user_id)).size;
  const whyFor = id => {
    const w = cityPicks.filter(p => p.restaurant_id === id && p.why)
      .sort((a, b) => (verified.has(b.user_id) - verified.has(a.user_id)) || a.rank - b.rank)[0];
    return w ? `<div class="eat-why">“${esc(w.why)}” <span class="eat-by">— ${esc(shortName(profile[w.user_id]))}${verified.has(w.user_id) ? " ✓" : ""}</span></div>` : "";
  };
  // Directions / call / website / hotels-near, only what the row has (city.html eatLinks mirrors this).
  const links = r => {
    const parts = [];
    if (r.lat && r.lng) parts.push(`<a href="https://www.google.com/maps/dir/?api=1&amp;destination=${encodeURIComponent(r.lat + "," + r.lng)}" target="_blank" rel="noopener">Directions</a>`);
    else if (r.address) parts.push(`<a href="https://www.google.com/maps/dir/?api=1&amp;destination=${encodeURIComponent(r.name + ", " + r.address + ", " + city.name)}" target="_blank" rel="noopener">Directions</a>`);
    if (r.phone) parts.push(`<a href="tel:${esc(String(r.phone).replace(/[^+\d]/g, ""))}">Call</a>`);
    if (r.website) parts.push(`<a href="${esc(r.website)}" target="_blank" rel="noopener nofollow">Website</a>`);
    const hotels = new URLSearchParams({ aid: "tripvibz", address: `${r.name}, ${city.name}${city.state ? ", " + city.state : ""}`, campaign: `tripvibz_top3_${city.slug}`.replace(/-/g, "_") });
    parts.push(`<a href="https://www.stay22.com/allez/roam?${esc(hotels.toString())}" target="_blank" rel="noopener sponsored">Hotels near</a>`);
    return `<div class="eat-links">${parts.join("")}</div>`;
  };
  const list = rows.length ? `<ol class="eats-list">${rows.map(r => `<li>
      <div class="eat-main"><b class="eat-name">${esc(r.name)}</b>${r.address ? `<span class="eat-nb">${esc(r.address)}${r.neighborhood ? ", " + esc(r.neighborhood) : ""}</span>` : r.neighborhood ? `<span class="eat-nb">${esc(r.neighborhood)}</span>` : ""}
      <div class="eat-meta">${r.picks} pick${r.picks === 1 ? "" : "s"}${r.verified_picks ? ` · ${r.verified_picks} verified ✓` : ""}${r.firsts ? ` · #1 for ${r.firsts}` : ""}</div>
      ${V2.vibeTagsHtml(rvc[r.restaurant_id], [])}${whyFor(r.restaurant_id)}${links(r)}</div></li>`).join("")}</ol>
<div class="eats-attrib">Addresses and phone numbers from <a href="https://overturemaps.org/" target="_blank" rel="noopener">Overture Maps</a> (open data); please <a href="/contact/">tell us</a> if one is wrong.</div>`
    : `<div class="empty2"><b>No picks yet</b>Know ${esc(city.name)}? Be the first to name the three places you'd take a friend.</div>`;
  return `<section class="eats" id="tv-eats" aria-labelledby="eats-h">
<div class="eats-h"><h2 id="eats-h">Where they'd take a friend to eat</h2>${people ? `<span class="eats-n">${people} ${people === 1 ? "person" : "people"} picked</span>` : ""}</div>
${list}
<div class="eats-add"><a class="btn2" href="/${esc(city.slug)}/#top3">Know it? Add your top 3</a><span class="eats-note">Sign in and pick three; verified locals' picks lead. <a href="/how-we-verify-locals/">How badges work</a>.</span></div>
</section>`;
}

// When-to-go strip for the pre-render: one cell per month, coloured like the
// client's (assets/v2.js wSev: avoid beats good beats busy; a one-off "avoid"
// event only makes a month busy). The page script adds the written summary.
const WMON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const SEASONAL_KIND = { season: 1, weather: 1 };
function monthSeverity(events, m) {
  const has = {};
  for (const e of events) {
    const covers = e.start_month <= e.end_month ? (m >= e.start_month && m <= e.end_month) : (m >= e.start_month || m <= e.end_month);
    if (covers) has[e.severity === "avoid" && !SEASONAL_KIND[e.kind] ? "busy" : e.severity] = 1;
  }
  return has.avoid ? "avoid" : has.good ? "good" : has.busy ? "busy" : "";
}
function whenHtml(city, events) {
  if (!events.length) return `<div class="empty2"><b>No calendar for ${esc(city.name)} yet</b>We're still checking the seasons and big events here.</div>`;
  return `<a class="when" href="/${esc(city.slug)}/worst-times-to-visit/"><div class="when-k">Best and worst months</div><div class="when-strip">${
    WMON.map((mn, i) => `<span class="${monthSeverity(events, i + 1)}" title="${mn}">${mn[0]}</span>`).join("")
  }</div><div class="when-go">Month-by-month calendar →</div></a>`;
}

/* ---------------- vibe pages ----------------
   /<city>/<vibe>/ lists the takes and restaurants that 2+ people gave a vibe.
   A page exists once it has one entry and is indexed from VIBE_PAGE_INDEX_MIN. */
function cityVibeEntries(city, takes, cityEats, pv, rv) {
  const out = {};
  const shown = n => n >= V2.VIBE_SHOW_AT;
  for (const v of V2.VIBES) out[v.slug] = { vibe: v, takes: [], rests: [] };
  const takeById = Object.fromEntries(takes.map(t => [t.id, t]));
  for (const x of pv) if (shown(x.people) && takeById[x.post_id] && out[x.vibe]) out[x.vibe].takes.push({ ...takeById[x.post_id], people: x.people });
  const restById = Object.fromEntries(cityEats.map(r => [r.restaurant_id, r]));
  for (const x of rv) if (shown(x.people) && restById[x.restaurant_id] && out[x.vibe]) out[x.vibe].rests.push({ ...restById[x.restaurant_id], people: x.people });
  for (const k of Object.keys(out)) {
    out[k].takes.sort((a, b) => b.people - a.people || (b.ups - b.downs) - (a.ups - a.downs));
    out[k].rests.sort((a, b) => b.people - a.people || (b.points || 0) - (a.points || 0));
    out[k].n = out[k].takes.length + out[k].rests.length;
    if (!out[k].n) delete out[k];
  }
  return out;
}
function vibeLinksHtml(city, entries, current) {
  const list = V2.VIBES.filter(v => entries[v.slug] && v.slug !== current);
  return list.length ? `<div class="more-topics vibe-links">${current ? "More vibes" : "By vibe"}: ${list.map(v =>
    `<a href="/${esc(city.slug)}/${v.slug}/">${esc(v.label)}</a>`).join(" · ")}</div>` : "";
}
function vibePageBody(city, e, entries) {
  const v = e.vibe, n = e.n;
  const takes = e.takes.length ? `<section class="vsec"><h2>Takes</h2><ol class="vlist">${e.takes.map(t => `<li><a class="t" href="/t/${esc(t.id)}">${esc(t.title)}</a>
<div class="m">${t.people} people say “${esc(v.label)}”${t.ups ? ` · ${t.ups} true` : ""}</div></li>`).join("")}</ol></section>` : "";
  const rests = e.rests.length ? `<section class="vsec"><h2>Restaurants</h2><ol class="vlist">${e.rests.map(r => `<li id="r-${esc(r.restaurant_id)}"><b class="t">${esc(r.name)}</b>
<div class="m">${[r.address || r.neighborhood || "", `${r.people} people say “${esc(v.label)}”`, r.picks ? `in ${r.picks} top 3 list${r.picks === 1 ? "" : "s"}` : ""].filter(Boolean).map(x => x.includes("“") ? x : esc(x)).join(" · ")}</div></li>`).join("")}</ol></section>` : "";
  return `<a class="back" href="/${esc(city.slug)}/">← ${esc(city.name)}</a>
<div class="hd">
  <div class="kicker">${esc(city.name)}${city.state ? ", " + esc(city.state) : ""}</div>
  <h1>${esc(v.label)} in ${esc(city.name)}</h1>
  <p class="lede">Where people who know ${esc(city.name)} would go for “${esc(v.label.toLowerCase())}”. A place shows here once two different people give it this vibe.</p>
  <div class="by">${n} place${n === 1 ? "" : "s"} and take${n === 1 ? "" : "s"}</div>
</div>
${takes}
${rests}
<div class="vcta"><b>Know a ${esc(v.label.toLowerCase())} spot in ${esc(city.name)}?</b>Add a <a href="/${esc(city.slug)}/add/?kind=hidden_gem">“Do this” take</a> or <a href="/${esc(city.slug)}/#top3">your top 3 restaurants</a> and tag the vibe.</div>
${vibeLinksHtml(city, entries, v.slug).replace("more-topics vibe-links", "vmore")}`;
}
function vibeLd(city, e, url, title, desc) {
  const items = [...e.takes.map(t => ({ name: t.title, url: `${SITE}/t/${t.id}` })), ...e.rests.map(r => ({ name: r.name, url: `${url}#r-${r.restaurant_id}` }))];
  return ld(siteGraph(
    {
      "@type": "CollectionPage", "@id": `${url}#webpage`, url, name: title, description: desc,
      isPartOf: { "@id": `${SITE}/#website` }, about: placeOf(city), inLanguage: "en-US",
      breadcrumb: { "@id": `${url}#breadcrumb` }, mainEntity: { "@id": `${url}#list` }
    },
    { ...breadcrumbLd([{ name: "TripVibz", url: `${SITE}/` }, { name: city.name, url: `${SITE}/${city.slug}/` }, { name: e.vibe.label, url }]), "@id": `${url}#breadcrumb` },
    {
      "@type": "ItemList", "@id": `${url}#list`, name: title, numberOfItems: items.length,
      itemListElement: items.map((it, i) => ({ "@type": "ListItem", position: i + 1, name: it.name, url: it.url }))
    }
  ));
}

// Crawler-readable version of the city page; the page script replaces it
// (keeping the hero, the editors' intro, the top 3 and nearby links, see
// city.html). Same skeleton as the script draws: hero band, four tabs, panels.
const CITY_TABS = [["takes", "Takes"], ["eat", "Eat"], ["when", "When to go"], ["guide", "Guide"]];

// The Guide panel (assets/guide.js draws it in the browser too): map data, the top 3
// restaurants with how many people picked them and their reviews, the take spots, then hotels.
function guidePanelHtml(city, takes, { eats, picks, localChecks, pickers }, cityPlaces) {
  const verified = new Set(localChecks.filter(l => l.city_id === city.id && l.verified && !l.revoked).map(l => l.user_id));
  const profile = Object.fromEntries(pickers.map(p => [p.id, p]));
  const cityPicks = picks.filter(p => p.city_id === city.id);
  const top = GUIDE.topEats(eats.filter(r => r.city_id === city.id), cityPicks, verified, id => shortName(profile[id]), 3);
  const spots = GUIDE.spots(takes, cityPlaces);
  const where = `${city.name}${city.state ? ", " + city.state : ""}`;
  const hotelsNear = name => `https://www.stay22.com/allez/roam?${new URLSearchParams({ aid: "tripvibz", address: `${name}, ${where}`, campaign: `tripvibz_guide_${city.slug}`.replace(/-/g, "_") })}`;
  return GUIDE.html(city, spots, top, {
    pickers: new Set(cityPicks.map(p => p.user_id)).size, hotelsNear,
    stayHtml: `<section class="s22"><h2>Where to stay in ${esc(city.name)}</h2><p>Prices and availability from Booking.com, Expedia and more. TripVibz may earn a commission when you book.</p></section>`,
    addHref: `/${city.slug}/add/`
  });
}
// "0 true · 0 nope" on every card reads as an empty site: the tally shows once a take has a vote.
function voteLine(p) {
  return (p.ups || 0) + (p.downs || 0) ? `<div class="who">${p.ups} true · ${p.downs} nope</div>` : "";
}
function cityBody(city, counts, takes, intro = "", nearby = [], eatsData = null, events = [], vibeEntries = {}, cityPlaces = []) {
  const ranked = takes.slice().sort((a, b) => (b.ups - b.downs) - (a.ups - a.downs));
  const n = takes.length;
  const panel = (id, html) => `<section class="panel" id="panel-${id}" role="tabpanel" aria-labelledby="tab-${id}"${id === "takes" ? "" : " hidden"}>${html}</section>`;
  return `<div class="hero-band">${heroImg(city, { band: true })}<div class="hero-txt"><div class="kicker">${esc(city.name)}${city.state ? ", " + esc(city.state) : ""}</div>
<h1>Know ${esc(city.name)}?</h1>
<div class="hero-n">${n ? `${n} take${n === 1 ? "" : "s"} from people who know it` : "Be the first to weigh in"}</div></div></div>
<div class="tabs" role="tablist" aria-label="Sections">${CITY_TABS.map(([id, l]) =>
    `<button role="tab" id="tab-${id}" data-tab="${id}" aria-selected="${id === "takes"}" aria-controls="panel-${id}" tabindex="${id === "takes" ? 0 : -1}">${l}</button>`).join("")}</div>
${panel("takes", `<div class="feed">${ranked.length ? ranked.map(p => `<article class="take"><a class="tt" href="/t/${esc(p.id)}">${esc(p.title)}</a>${
    p.body ? `<div class="more">${esc(p.body)}</div>` : ""}${voteLine(p)}</article>`).join("")
  : `<div class="empty2"><b>No takes here yet</b>Know ${esc(city.name)}? <a href="/${esc(city.slug)}/add/">Tell a friend where you'd take them.</a></div>`}</div>
${editorsHtml(city, intro)}
${n ? `<div class="more-topics">By topic: ${Object.keys(THEMES).filter(k => counts[k]).map(k =>
    `<a href="/${esc(city.slug)}/${THEMES[k].slug}/">${esc(THEMES[k].nav)}</a>`).join(" · ")}</div>` : ""}
${vibeLinksHtml(city, vibeEntries)}`)}
${panel("eat", eatsData ? eatsHtml(city, eatsData) : "")}
${panel("when", whenHtml(city, events))}
${panel("guide", eatsData ? guidePanelHtml(city, takes, eatsData, cityPlaces) : "")}
${nearbyHtml(nearby)}
<div class="cta-bar"><div class="cta-t">Know ${esc(city.name)}?</div><a class="cta-btn" href="/${esc(city.slug)}/add/">Add your take</a></div>`;
}

/* ---------------- inline CSS ----------------
   site.css and v2.css are ~27 KB raw / ~6 KB compressed. As <link> tags they
   were two render-blocking round trips (~440 ms on a phone connection,
   PageSpeed Oct 2026); inlined, the page paints as soon as the HTML arrives.
   The files are still emitted for anything that links them directly. */
const INLINE_CSS = {};
for (const f of ["site.css", "v2.css"]) {
  const r = await transform(await readFile(join("assets", f), "utf8"), { loader: "css", minify: true });
  INLINE_CSS[f] = r.code;
}
const inlineCss = html => html.replace(/<link rel="stylesheet" href="\/assets\/(site|v2)\.css">/g, (m, f) => `<style>${INLINE_CSS[f + ".css"]}</style>`);

/* ---------------- city photos ----------------
   The hero and grid photos used to load straight from Supabase storage: a
   third origin, no cache header, and one 800×500 file for every screen. The
   build now downloads each city's photo and emits 480 px and 800 px WebP
   copies under /assets/city/, so phones get the small one (srcset) and the
   hero is in the HTML with fetchpriority=high — the single biggest Largest
   Contentful Paint fix on city pages. If a photo can't be fetched the page
   falls back to the Supabase URL, so a storage hiccup never breaks a build. */
// Measured rendered widths (tests/README.md "Photos"): grid tiles 171-256 px on
// desktop and 315-700 device px on phones; heroes 608 px on desktop and
// 650-720 device px on phones. One file per step, nothing larger than the
// 800 px originals.
const PHOTO_SIZES = [256, 360, 480, 640, 720, 800];
// Topic pages show a short 8:3 strip of the photo; a pre-cropped copy avoids
// downloading the 16:10 height that is never displayed.
const SHORT_SIZES = [720, 800];
// City pages put the title on a 2:1 photo band; a matching crop means phones
// don't download the 16:10 rows the band never shows (Lighthouse
// uses-responsive-images is an error in the mobile run).
const BAND_SIZES = [360, 480, 640, 720, 800];
const HERO_SIZES = "(max-width: 640px) calc(100vw - 32px), 608px";
const SHORT_HERO_SIZES = "(max-width: 640px) calc(100vw - 32px), 680px";
const PHOTO_QUALITY = 72;
// Cities page cards show a wide strip of the photo: 104 px tall, the full
// column wide (370x104 on a phone, about 3.5:1). The 16:10 copies made phones
// download ~2.5x the pixels they show (PageSpeed "Improve image delivery",
// 435 KiB, Nov 2026), so the cards get their own 3:1 crop. The file name
// carries a hash of the photo and the crop settings, so _headers can let
// browsers keep these a year (/assets/city/t/*): a new photo is a new name.
const TILE_SIZES = [256, 360, 480, 640, 720];
const TILE_QUALITY = 62;
const TILE_DIR = "/assets/city/t";
const TILE_PHOTO = {};    // slug -> "<base>-<hash>", once cropped
const LOCAL_PHOTO = {};   // slug -> base name, once resized
let sharpMod = null;
try { sharpMod = (await import("sharp")).default; } catch { console.warn("  (sharp not installed — city photos stay on Supabase storage)"); }
async function resizeCityPhotos(cities) {
  if (!sharpMod) return;
  let ok = 0;
  await Promise.all(cities.map(async city => {
    const name = city.photo || `${city.slug}.webp`;
    const base = name.replace(/\.[a-z0-9]+$/i, "");
    try {
      const r = await fetch(photo(city.slug));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      for (const w of PHOTO_SIZES) {
        const out = await sharpMod(buf).resize({ width: w, withoutEnlargement: true }).webp({ quality: PHOTO_QUALITY }).toBuffer();
        await emit(`assets/city/${base}-${w}.webp`, out);
      }
      for (const w of SHORT_SIZES) {
        const out = await sharpMod(buf).resize({ width: w, height: Math.round(w * 3 / 8), fit: "cover", position: "attention", withoutEnlargement: true }).webp({ quality: PHOTO_QUALITY }).toBuffer();
        await emit(`assets/city/${base}-short-${w}.webp`, out);
      }
      for (const w of BAND_SIZES) {
        const out = await sharpMod(buf).resize({ width: w, height: w / 2, fit: "cover", position: "attention", withoutEnlargement: true }).webp({ quality: PHOTO_QUALITY }).toBuffer();
        await emit(`assets/city/${base}-band-${w}.webp`, out);
      }
      const tileName = `${base}-${createHash("sha256").update(buf).update(`tile:${TILE_SIZES}:${TILE_QUALITY}:3x1:e6`).digest("hex").slice(0, 8)}`;
      for (const w of TILE_SIZES) {
        const out = await sharpMod(buf).resize({ width: w, height: Math.round(w / 3), fit: "cover", position: "attention", withoutEnlargement: true }).webp({ quality: TILE_QUALITY, effort: 6 }).toBuffer();
        await emit(`${TILE_DIR.slice(1)}/${tileName}-${w}.webp`, out);
      }
      TILE_PHOTO[city.slug] = tileName;
      LOCAL_PHOTO[city.slug] = base;
      ok++;
    } catch (e) { console.warn(`  photo ${name}: ${e.message} — using the Supabase URL`); }
  }));
  console.log(`  ${ok}/${cities.length} city photos resized to ${PHOTO_SIZES.join("/")} px`);
}
function heroSources(city, { short = false, band = false } = {}) {
  const base = LOCAL_PHOTO[city.slug];
  if (!base) return { href: photo(city.slug) };
  const file = w => `/assets/city/${base}${band ? "-band" : short ? "-short" : ""}-${w}.webp`;
  const sizes = band ? BAND_SIZES : short ? SHORT_SIZES : PHOTO_SIZES;
  return { href: file(800), srcset: sizes.map(w => `${file(w)} ${w}w`).join(", "), sizes: short ? SHORT_HERO_SIZES : HERO_SIZES };
}
// Grid tiles: same attributes assets/tv.js cityPhotoAttrs() produces, so the
// script's re-render reuses the already-loaded files. The first rows are eager
// (one of them is usually the largest thing on the page); the rest lazy.
const EAGER_TILES = 8;
// On a phone the grid is two columns, so the first two tiles are the ones that
// can be the Largest Contentful Paint: ask for them first.
const PRIORITY_TILES = 2;
// The Cities page cards are taller (photo + blurb), so a phone shows two or
// three and a laptop one row of four: only that first row is eager there, so
// the photos below don't share the phone's bandwidth with the LCP tile.
const CITIES_EAGER_TILES = 4;
function gridImg(city, i, sizes, { cls = "", width, height, tile = false, eager = EAGER_TILES } = {}) {
  const base = LOCAL_PHOTO[city.slug];
  const remote = photo(city.slug);
  const t = tile && TILE_PHOTO[city.slug];
  const srcAttrs = t
    ? `src="${TILE_DIR}/${esc(t)}-480.webp" srcset="${TILE_SIZES.map(w => `${TILE_DIR}/${esc(t)}-${w}.webp ${w}w`).join(", ")}" sizes="${esc(sizes)}" data-fallback="${esc(remote)}"`
      + ` data-err="remove"`
    : base
    ? `src="/assets/city/${esc(base)}-800.webp" srcset="${PHOTO_SIZES.map(w => `/assets/city/${esc(base)}-${w}.webp ${w}w`).join(", ")}" sizes="${esc(sizes)}" data-fallback="${esc(remote)}"`
      + ` data-err="remove"`
    : `src="${esc(remote)}" data-err="remove"`;
  return `<img${cls ? ` class="${cls}"` : ""} ${srcAttrs} alt="${esc(city.name)}" width="${width}" height="${height}" loading="${i < eager ? "eager" : "lazy"}"${i < PRIORITY_TILES ? ` fetchpriority="high"` : ""} decoding="async">`;
}

// The hero <img>: in the HTML (discoverable at once, fetchpriority=high) and
// kept by city.html across hydration (id tv-hero) so it is never re-fetched.
function heroImg(city, { short = false, band = false } = {}) {
  const src = heroSources(city, { short, band });
  const attrs = src.srcset
    ? `src="${esc(src.href)}" srcset="${esc(src.srcset)}" sizes="${esc(src.sizes)}" data-fallback="${esc(photo(city.slug))}"`
      + ` data-err="remove"`
    : `src="${esc(src.href)}" data-err="remove"`;
  return `<img class="city-hero${short ? " short" : ""}${band ? " band" : ""}" id="tv-hero" ${attrs} alt="${esc(city.name)}" width="800" height="${short ? 300 : band ? 400 : 500}" fetchpriority="high" decoding="async">`;
}

/* ---------------- minify ---------------- */

// Page scripts build links in template literals (`<a href="${routes.city(slug)}">`).
// Some crawlers read scripts as if they were HTML and fetch "/${o.slug}/" as a real
// address: most of the site log's 404s (Nov-Dec 2026). \x3d is "=" to JavaScript,
// so the page gets the same link, but the source no longer reads as one.
// `.href="…"` (an assignment, not markup) is left alone.
function hideTemplateLinks(code) {
  return code.replace(/(?<![.\w-])(href|src|action)=(?=(["'])(?:(?!\2)[^\s`])*?\$\{)/g, "$1\\x3d");
}

async function minifyHtml(html, label) {
  // Self-hosted fonts go in before comments are stripped (the marker is a comment).
  html = html.replace("<!--fonts-->", () => FONT_HEAD);
  html = inlineCss(html);
  let out = html;
  for (const m of [...out.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g)]) {
    const [full, attrs, code] = m;
    if (!code.trim()) continue;
    // JSON-LD is data, not JavaScript — the js loader would choke on a bare
    // object literal. Leave it as-is (JSON.stringify already produced it tight).
    if (/type\s*=\s*["']application\/ld\+json["']/i.test(attrs)) continue;
    const r = await transform(code, { loader: "js", minify: true, target: "es2020" });
    // Replacement must be a FUNCTION. Minified JS routinely contains $& (e.g.
    // a variable renamed to $ followed by &&), and String.replace treats that
    // as "insert the whole match" — which silently re-injects the original
    // <script> block after the minified one and breaks the page.
    const scriptOut = `<script${attrs}>${hideTemplateLinks(r.code.trim())}</script>`;
    out = out.replace(full, () => scriptOut);
  }
  for (const m of [...out.matchAll(/<style([^>]*)>([\s\S]*?)<\/style>/g)]) {
    const [full, attrs, css] = m;
    if (!css.trim()) continue;
    const r = await transform(css, { loader: "css", minify: true });
    const styleOut = `<style${attrs}>${r.code.trim()}</style>`;
    out = out.replace(full, () => styleOut);
  }
  out = out.replace(/<!--(?!\[if)[\s\S]*?-->/g, "").replace(/\n{2,}/g, "\n");

  // Minifying must never grow a file or change how many scripts it has.
  // Both are symptoms of a replacement-string bug rather than a size win.
  const before = (html.match(/<script/g) || []).length;
  const after = (out.match(/<script/g) || []).length;
  if (after !== before) {
    throw new Error(`minify: ${label || "page"} script count changed ${before} -> ${after}`);
  }
  if (out.length > html.length) {
    throw new Error(`minify: ${label || "page"} grew ${html.length} -> ${out.length} bytes`);
  }

  if (label) report.push([label, html.length, out.length]);
  return out;
}

// Browsers keep /assets/* for a day (see _headers), so a changed tv.js or
// site.css would otherwise reach returning visitors up to a day late. Every
// HTML file gets ?v=<content hash> on its asset URLs: same file, same URL
// (still cached); changed file, new URL (fetched immediately).
const ASSET_VERSION = {};
for (const e of await readdir("assets", { withFileTypes: true })) {
  if (!e.isFile()) continue;
  const f = e.name;
  ASSET_VERSION[f] = createHash("sha256").update(await readFile(join("assets", f))).digest("hex").slice(0, 10);
}

/* ---------------- vendored Supabase client ----------------
   The pages used to load supabase-js from a CDN at a floating "@2" version with
   no integrity hash: whatever the CDN served ran on every page, the admin page
   included. It is bundled here instead from the pinned npm dependencies
   (package-lock.json), served as /assets/supabase.js with the same content-hash
   versioning as the site's own scripts, and the CDN is no longer in the CSP.
   lib/supabase-client.mjs builds the client from the PostgREST and Auth
   packages only — the Realtime, Storage and Functions clients the pages never
   call stayed out, halving the script (57 → 28 KB gzipped). */
const SUPABASE_BUNDLE = (await bundle({
  entryPoints: ["lib/supabase-client.mjs"],
  bundle: true, format: "iife", globalName: "supabase", minify: true, target: "es2020",
  platform: "browser", write: false, logLevel: "silent", legalComments: "none"
})).outputFiles[0].text;
ASSET_VERSION["supabase.js"] = createHash("sha256").update(SUPABASE_BUNDLE).digest("hex").slice(0, 10);

/* ---------------- self-hosted fonts ----------------
   Archivo and Public Sans used to come from Google Fonts: a render-blocking
   stylesheet from a third-party origin (~300 ms on every page in Lighthouse),
   plus a second origin for the font files. They are now the variable-font
   builds from npm (@fontsource-variable/*, pinned in package-lock.json),
   latin subset only, served from /assets/fonts/ with a content hash in the
   name so they can be cached for a year. The @font-face rules are inlined into
   every page's <head> at the <!--fonts--> marker, so there is no font CSS
   request at all, and the two upright files are preloaded. */
const LATIN = "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";
const FONT_FILES = [
  { family: "Archivo",     style: "normal", from: "node_modules/@fontsource-variable/archivo/files/archivo-latin-wght-normal.woff2",         preload: true },
  { family: "Public Sans", style: "normal", from: "node_modules/@fontsource-variable/public-sans/files/public-sans-latin-wght-normal.woff2", preload: true },
  { family: "Public Sans", style: "italic", from: "node_modules/@fontsource-variable/public-sans/files/public-sans-latin-wght-italic.woff2", preload: false }
];
const FONTS = [];
for (const f of FONT_FILES) {
  const data = await readFile(f.from);
  const hash = createHash("sha256").update(data).digest("hex").slice(0, 10);
  const name = `${f.family.toLowerCase().replace(/\s+/g, "-")}-${f.style}-${hash}.woff2`;
  FONTS.push({ ...f, data, path: `assets/fonts/${name}`, url: `/assets/fonts/${name}` });
}
const FONT_HEAD =
  FONTS.filter(f => f.preload).map(f => `<link rel="preload" href="${f.url}" as="font" type="font/woff2" crossorigin>`).join("") +
  `<style>${FONTS.map(f =>
    `@font-face{font-family:"${f.family}";font-style:${f.style};font-weight:100 900;font-display:swap;src:url(${f.url}) format("woff2-variations"),url(${f.url}) format("woff2");unicode-range:${LATIN}}`
  ).join("")}</style>`;
const versionAssets = html => html.replace(/(["'])\/assets\/([\w.-]+)\1/g,
  (m, q, f) => ASSET_VERSION[f] ? `${q}/assets/${f}?v=${ASSET_VERSION[f]}${q}` : m);

// Logo / favicon links for every page (files: scripts/brand_assets.py).
/* ---------------- inline script hashes (CSP without 'unsafe-inline') ----------------
   Every page's inline <script> is hashed as it is emitted; the set goes into
   the Content-Security-Policy (dist/_headers via functions/_security.js, and
   functions/_inline-hashes.js for the Functions that render HTML). A script
   the hash list doesn't cover does not run — tests/csp.mjs loads every page
   type with the policy enforced, so a new inline script shows up there first.
   Inline on*= handlers are not allowed at all, so photo fallbacks use data-
   attributes and this one head script (one hash for all pages). */
const IMG_ERROR_SCRIPT = `<script>document.addEventListener("error",function(e){var t=e.target;if(!t||t.tagName!=="IMG")return;if(t.dataset.fallback){t.srcset="";t.src=t.dataset.fallback;delete t.dataset.fallback;return}if(t.dataset.err==="remove")t.remove();else if(t.dataset.err==="hide")t.style.visibility="hidden"},true)</script>`;
const INLINE_SCRIPT_HASHES = new Set();
function collectInlineHashes(html) {
  // Same end-tag rule as the HTML parser ("</script" then whitespace, attributes or ">"), so the
  // hashed text is exactly what the browser executes.
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi)) {
    if (/\bsrc\s*=/i.test(m[1]) || /ld\+json/i.test(m[1])) continue;   // external scripts: by origin; JSON-LD: never executed
    INLINE_SCRIPT_HASHES.add(`'sha256-${createHash("sha256").update(m[2]).digest("base64")}'`);
  }
}

const ICON_LINKS = `<link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" href="/assets/brand/favicon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/assets/brand/apple-touch-icon.png"><link rel="manifest" href="/site.webmanifest"><meta name="theme-color" content="#ff5630">`
  // Installed from the home screen, the site opens full-screen like an app (site.webmanifest; these are the iOS equivalents).
  + `<meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="TripVibz"><meta name="apple-mobile-web-app-status-bar-style" content="default">`;
// Service-worker registration + the "add to home screen" offer (assets/pwa.js), deferred, on every page.
const PWA_SCRIPT = `<script src="/assets/pwa.js" defer></script>`;

// One footer on every public page (About, Privacy, Terms, contact). Pages that
// carried their own footer get this one instead; the admin page gets none.
const SITE_FOOTER = `<footer class="site-foot"><div class="wrap">
<div class="sf-brand"><b>TripVibz</b><span class="tagline">Ask someone who knows.</span></div>
<nav class="sf-links" aria-label="Site"><a href="/cities/">Cities</a><a href="/about/">About</a><a href="/how-we-verify-locals/">Local badges</a><a href="/contact/">Contact</a><a href="/privacy/">Privacy</a><a href="/terms/">Terms</a></nav>
<div class="sf-note">© ${new Date().getFullYear()} TripVibz · A city guide written by the people who live there.</div>
<div class="sf-build" id="tv-build" data-build="${BUILD}">${BUILD_LABEL}</div>
</div></footer>`;

async function emit(path, html) {
  if (typeof html === "string" && path.endsWith(".html") && !/(^|\/)admin\.html$/.test(path) && /<\/body>/i.test(html)) {
    html = html.replace(/<footer[\s\S]*?<\/footer>\s*/gi, "").replace(/<\/body>/i, () => SITE_FOOTER + "</body>");
  }
  if (typeof html === "string" && path.endsWith(".html")) {
    if (!html.includes('rel="icon"')) html = html.replace(/<\/head>/i, () => ICON_LINKS + "</head>");
    if (!html.includes("/assets/pwa.js") && !/(^|\/)admin\.html$/.test(path)) html = html.replace(/<\/head>/i, () => PWA_SCRIPT + "</head>");
    // Photo fallback handler first in <head>, before any <img> can fail.
    if (!html.includes(IMG_ERROR_SCRIPT)) html = /<meta charset=[^>]*>/i.test(html)
      ? html.replace(/<meta charset=[^>]*>/i, m => m + IMG_ERROR_SCRIPT)
      : html.replace(/<head>/i, () => "<head>" + IMG_ERROR_SCRIPT);
    html = versionAssets(html);
    collectInlineHashes(html);
  }
  const full = join(OUT, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, html);
}

/* ---------------- static assets ---------------- */

async function walk(dir, rel = "") {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name) || e.name.startsWith(".")) continue;
    const from = join(dir, e.name);
    const relPath = rel ? `${rel}/${e.name}` : e.name;

    if (e.isDirectory()) { await walk(from, relPath); continue; }

    const ext = extname(e.name).toLowerCase();
    const raw = await readFile(from);

    if (ext === ".html") {
      await emit(relPath, await minifyHtml(raw.toString("utf8"), relPath));
    } else if (ext === ".js" || ext === ".mjs") {
      const src = raw.toString("utf8");
      const r = await transform(src, { loader: "js", minify: true, target: "es2020" });
      await emit(relPath, r.code);
      report.push([relPath, src.length, r.code.length]);
    } else if (ext === ".css") {
      const src = raw.toString("utf8");
      const r = await transform(src, { loader: "css", minify: true });
      await emit(relPath, r.code);
      report.push([relPath, src.length, r.code.length]);
    } else {
      await emit(relPath, raw);
    }
  }
}

/* ---------------- run ---------------- */

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
await walk(SRC);
await emit("assets/supabase.js", SUPABASE_BUNDLE);
// The Guide map (assets/guide.js loads these on demand). Version in the name, so the
// one-year immutable cache is safe; tests/perf.mjs keeps it out of every page's HTML.
const LEAFLET_VERSION = JSON.parse(readFileSync("node_modules/leaflet/package.json", "utf8")).version;
if (!GUIDE.MAP_JS.includes(LEAFLET_VERSION)) throw new Error(`assets/guide.js loads ${GUIDE.MAP_JS} but leaflet ${LEAFLET_VERSION} is installed`);
await emit(GUIDE.MAP_JS.slice(1), readFileSync("node_modules/leaflet/dist/leaflet.js", "utf8").replace(/\n\/\/# sourceMappingURL=.*\s*$/, "\n"));
await emit(GUIDE.MAP_CSS.slice(1), readFileSync("node_modules/leaflet/dist/leaflet.css", "utf8"));
for (const f of FONTS) await emit(f.path, f.data);
report.push(["assets/supabase.js (vendor)", SUPABASE_BUNDLE.length, SUPABASE_BUNDLE.length]);


console.log("\n  fetching content…");
const content = await loadContent();
// Cities taken off the site (data/removed-cities.json: slug -> where its old
// URLs go). Their database rows are deleted by a migration; this list keeps a
// build that runs before that migration from re-publishing them, and writes
// the redirects so old links and search results land somewhere useful.
let REMOVED = {};
try { REMOVED = Object.fromEntries(Object.entries(JSON.parse(await readFile("data/removed-cities.json", "utf8"))).filter(([k]) => !k.startsWith("_"))); } catch {}
// Areas the site does not cover (data/blocked-areas.json). The database refuses
// a city there; this keeps one from being published even if a row slips in.
let BLOCKED_AREAS = [];
try { BLOCKED_AREAS = JSON.parse(await readFile("data/blocked-areas.json", "utf8")).areas || []; } catch {}
const offSite = c => REMOVED[c.slug] || blockedArea(c, BLOCKED_AREAS);
const blockedCount = content.cities.filter(c => !REMOVED[c.slug] && blockedArea(c, BLOCKED_AREAS)).length;
if (blockedCount) console.log(`  (${blockedCount} ${blockedCount === 1 ? "city" : "cities"} inside an area the site does not cover left out)`);
const removedCount = content.cities.filter(c => REMOVED[c.slug]).length;
const cities = content.cities.filter(c => !offSite(c));
const removedIds = new Set(content.cities.filter(offSite).map(c => c.id));
const posts = content.posts.filter(p => !removedIds.has(p.city_id)), events = content.events.filter(e => !removedIds.has(e.city_id));
const { eats = [], picks = [], localChecks = [], pickers = [], postVibes = [], restVibes = [], places = [] } = content;
if (removedCount) console.log(`  (${removedCount} removed ${removedCount === 1 ? "city" : "cities"} left out: ${Object.keys(REMOVED).join(", ")})`);
// Pages hydrate their city lists from the database; this tells assets/tv.js which slugs to drop.
REMOVED_META = Object.keys(REMOVED).length ? `<meta name="tv-removed" content="${esc(Object.keys(REMOVED).join(","))}" />\n` : "";
cities.forEach(c => { if (c.photo) PHOTO_BY_SLUG[c.slug] = c.photo; });
console.log(`  ${cities.length} cities · ${posts.length} posts · ${events.length} events`);
await resizeCityPhotos(cities);

let INTROS = {};
try { INTROS = JSON.parse(await readFile("data/editorial/intros.json", "utf8")); }
catch { console.warn("  (no data/editorial/intros.json — city pages build without editor intros)"); }
try { CLIMATE = JSON.parse(await readFile("data/climate/normals.json", "utf8")).cities || {}; }
catch { console.warn("  (no data/climate/normals.json — worst-times pages build without the weather table)"); }

const articleTpl = await readFile("article.html", "utf8");
const cityTpl = await readFile("city.html", "utf8");
const voteTpl = await readFile("vote.html", "utf8");
const addTpl = await readFile("add.html", "utf8");
const ADD_LOADING = `<main class="v2" id="root"><div class="state"><b>Loading…</b></div></main>`;
const ADD_SUB = "One tap each. Add a sentence if you want to say why. People planning a trip see what locals picked.";
const indexTpl = await readFile("index.html", "utf8");
const placesTpl = await readFile("places.html", "utf8");
const vibeTpl = await readFile("vibe.html", "utf8");
let vibePageCount = 0;

const countsBySlug = {};
for (const c of cities) {
  countsBySlug[c.slug] = posts.filter(p => p.city_id === c.id).length;
}

const newest = rows => rows.length
  ? rows.map(r => r.created_at).sort().slice(-1)[0].slice(0, 10)
  : new Date().toISOString().slice(0, 10);

// home + cities index
pages.push({ path: "/", lastmod: newest(posts), priority: "1.0" });
await emit("index.html", await minifyHtml(render(indexTpl, {
  title: "TripVibz — where would you take a friend?",
  desc: "Ask the people who live in a city where they'd take a friend, and what they'd tell them to skip.",
  canonical: `${SITE}/`,
  image: `${SITE}/assets/og/home.jpg`,
  og: ogCard("home.jpg", "Where would you take a friend?",
    `${cities.length} cities and counting. One-tap questions like “Navy Pier: worth it, or skip it?” See what people who know the city say before you book.`),
  body: cityGrid(cities, countsBySlug),
  mount: "needs",
  mounts: { stats: homeStats(cities, posts) },
  jsonLd: homeLd(cities, newest(posts))
}), null));

pages.push({ path: "/cities/", lastmod: newest(posts), priority: "0.8" });
pages.push({ path: "/about/", lastmod: CONTENT_EPOCH, priority: "0.3" });
pages.push({ path: "/how-we-verify-locals/", lastmod: "2026-10-30", priority: "0.3" });
pages.push({ path: "/contact/", lastmod: "2026-11-17", priority: "0.3" });
const lists = cityLists(cities, countsBySlug);
await emit("cities/index.html", await minifyHtml(render(placesTpl, {
  title: "Every city on TripVibz — where people who know it would take you",
  desc: "Browse cities where people who know them say where they'd take a friend, what to skip and when to come.",
  canonical: `${SITE}/cities/`,
  image: `${SITE}/assets/og/cities.jpg`,
  og: ogCard("cities.jpg", "Pick your city: where would you take a friend?",
    `${cities.length} cities. Say where you'd take a friend. Don't see yours? One tap to ask for it.`),
  mounts: { "live-grid": lists.live, "soon-grid": lists.soon, quick: stateChips(cities) },
  jsonLd: citiesLd(cities, countsBySlug, newest(posts))
})
  // Section labels: shown for the grids that have cities, worded as the script words them.
  .replace(/<h2 class="section-label" id="live-label" hidden>/, lists.hasLive ? `<h2 class="section-label" id="live-label">` : `<h2 class="section-label" id="live-label" hidden>`)
  .replace(/<h2 class="section-label" id="soon-label" hidden>[^<]*<\/h2>/, `<h2 class="section-label" id="soon-label"${lists.hasSoon ? "" : " hidden"}>Open for takes</h2>`), null));

let cityCount = 0, articleCount = 0;
for (const city of cities) {
  const cityPosts = posts.filter(p => p.city_id === city.id);
  const cityEvents = events.filter(e => e.city_id === city.id);
  const counts = {};
  cityPosts.forEach(p => { counts[p.type] = (counts[p.type] || 0) + 1; });
  const feedTakes = cityPosts.filter(p => THEMES[p.type]);
  const intro = cityPosts.length < INTRO_MIN_TAKES && typeof INTROS[city.slug] === "string" ? INTROS[city.slug] : "";
  // Indexable once there's something real: the editors' intro or 3+ takes.
  const cityIndexable = !!intro || cityPosts.length >= INTRO_MIN_TAKES;

  const cityTitle = `${city.name}${city.state ? ", " + city.state : ""} — where to go, what to skip, when to come`;
  // A city-specific description (from the editors' intro) beats one template
  // line repeated across 27 pages.
  const cityDesc = intro ? clip(intro, 155) : `Where people who know ${city.name} would take a friend, what they'd skip and when they'd come.`;
  const nearby = nearbyCities(city, cities);
  const vibeEntries = cityVibeEntries(city, cityPosts.filter(p => V2.VIBE_KINDS[p.type]), eats.filter(r => r.city_id === city.id),
    postVibes.filter(x => x.city_id === city.id), restVibes.filter(x => x.city_id === city.id));
  // Last change: the newest take, else the date the intros were last edited
  // (data/editorial/intros.json "_updated"), never the build time.
  const cityLastmod = cityPosts.length ? newest(cityPosts) : isoDay(INTROS._updated);
  await emit(`${city.slug}/index.html`, await minifyHtml(render(cityTpl, {
    title: cityTitle,
    desc: cityDesc,
    canonical: `${SITE}/${city.slug}/`,
    image: shareCard(city) ? shareCard(city).image : photo(city.slug),
    og: shareCard(city) || undefined,
    body: cityBody(city, counts, feedTakes, intro, nearby, { eats, picks, localChecks, pickers, restVibes }, cityEvents, vibeEntries, places.filter(p => p.city_id === city.id)),
    mount: "city",
    preloadImage: heroSources(city, { band: true }),
    jsonLd: cityLd(city, `${SITE}/${city.slug}/`, feedTakes, { title: cityTitle, desc: cityDesc, intro, nearby, lastmod: cityLastmod }),
    // Empty pages stay reachable for people (links, email, social) but out of
    // Google until there is something real on them: the editors' intro or
    // 3+ takes. Thin pages drag the whole site's quality down.
    noindex: !cityIndexable
  }), null));
  if (cityIndexable) pages.push({ path: `/${city.slug}/`, lastmod: cityLastmod, priority: "0.8" });
  cityCount++;

  // App pages: one-tap voting (email links land here) and posting. Not for Google.
  await emit(`${city.slug}/vote/index.html`, await minifyHtml(render(voteTpl, {
    title: `Settle this: ${city.name} · TripVibz`,
    desc: `Quick questions for people who know ${city.name}. One tap each.`,
    canonical: `${SITE}/${city.slug}/`, image: shareCard(city) ? shareCard(city).image : photo(city.slug),
    og: shareCard(city) || undefined, noindex: true
  }), null));
  // The headline is in the HTML, not drawn by the script after five database calls: on a phone it is
  // the largest thing on screen, and waiting for the data put it at 5.9 s (PageSpeed, Nov 12 2026).
  // Same markup and words as questionsPage() in add.html (tests/perf.mjs keeps the two in step), which
  // fills #add-body and leaves this block as it is (tests/e2e.mjs checks the headline is not redrawn).
  const addHead = `<div class="row-between" style="min-height:40px;margin-top:4px"><a class="back" href="/${esc(city.slug)}/">← ${esc(city.name)}</a>
        <span class="progress" id="add-progress"></span></div>
      <h1 class="add-h1" data-built>Know ${esc(city.name)}? Settle these.</h1>
      <p class="add-sub">${ADD_SUB}</p>
      <div id="add-body"><div class="state"><b>Loading…</b></div></div>`;
  if (!addTpl.includes(ADD_LOADING)) throw new Error("add.html: the Loading… placeholder inside #root has changed; update ADD_LOADING");
  await emit(`${city.slug}/add/index.html`, await minifyHtml(render(addTpl.replace(ADD_LOADING, () => `<main class="v2" id="root">${addHead}</main>`), {
    title: `A friend is visiting ${city.name}. What do you tell them? · TripVibz`,
    desc: `Where would you take a friend in ${city.name}? One sentence is enough.`,
    canonical: `${SITE}/${city.slug}/`, image: `${SITE}/assets/og/${city.slug}-add.jpg`, noindex: true,
    og: ogCard(`${city.slug}-add.jpg`, `A friend is visiting ${city.name}. Where do you take them?`,
      "Say it in one sentence. Others vote it True or Nope. The first 10 verified locals to post become founding locals.")
  }), null));

  for (const theme of Object.keys(THEMES)) {
    const takes = cityPosts.filter(p => p.type === theme);
    const t = THEMES[theme];
    // The worst-times calendar is real content on its own.
    const hasContent = takes.length > 0 || (theme === "worst_times" && cityEvents.length > 0);
    await emit(`${city.slug}/${t.slug}/index.html`, await minifyHtml(render(articleTpl, {
      title: pageTitle(t, theme, city, takes, cityEvents),
      desc: pageDesc(t, theme, city, takes, cityEvents),
      canonical: `${SITE}/${city.slug}/${t.slug}/`,
      image: `${SITE}/assets/og/${city.slug}-${t.slug}.jpg`,
      og: ogCard(`${city.slug}-${t.slug}.jpg`, `${t.title(city.name)}, according to locals`,
        takes.length
          ? `“${[...takes].sort((a, b) => (b.ups - b.downs) - (a.ups - a.downs))[0].title}” and ${takes.length > 1 ? `${takes.length - 1} more` : "more"} from locals. True or nope?`
          : t.desc(city.name)),
      body: articleBody(city, theme, takes, cityEvents, nearbyCities(city, cities, 6).filter(c => CLIMATE[c.slug]).slice(0, 4)),
      preloadImage: heroSources(city, { short: true }),
      jsonLd: articleLd(city, theme, takes, `${SITE}/${city.slug}/${t.slug}/`, t, photo(city.slug)),
      noindex: !hasContent
    }), null));
    if (hasContent) pages.push({
      path: `/${city.slug}/${t.slug}/`,
      lastmod: newest(takes.length ? takes : cityPosts),
      priority: takes.length ? "0.9" : "0.6"
    });
    articleCount++;
  }

  // Vibe pages: only for vibes with at least one entry; into Google from VIBE_PAGE_INDEX_MIN.
  for (const e of Object.values(vibeEntries)) {
    const url = `${SITE}/${city.slug}/${e.vibe.slug}/`;
    const title = `${e.vibe.label} in ${city.name}: where people who know it would go`;
    const names = [...e.takes.map(t => t.title), ...e.rests.map(r => r.name)].slice(0, 3);
    const desc = clip(`${e.n} ${e.n === 1 ? "pick" : "picks"} tagged “${e.vibe.label}” by people who know ${city.name}: ${names.join("; ")}.`, 158);
    const indexable = e.n >= VIBE_PAGE_INDEX_MIN;
    await emit(`${city.slug}/${e.vibe.slug}/index.html`, await minifyHtml(render(vibeTpl, {
      title, desc, canonical: url,
      image: shareCard(city) ? shareCard(city).image : photo(city.slug),
      og: shareCard(city) ? ogCard(`${city.slug}.jpg`, `${e.vibe.label} in ${city.name}`, desc) : undefined,
      body: vibePageBody(city, e, vibeEntries),
      jsonLd: vibeLd(city, e, url, title, desc),
      noindex: !indexable
    }), null));
    if (indexable) pages.push({ path: `/${city.slug}/${e.vibe.slug}/`, lastmod: newest([...e.takes, ...cityPosts]), priority: "0.7" });
    vibePageCount++;
  }
}

// sitemap + robots
const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages.map(p => `  <url>
    <loc>${SITE}${p.path}</loc>
    <lastmod>${p.lastmod}</lastmod>
    <priority>${p.priority}</priority>
  </url>`).join("\n")}
</urlset>
`;
/* ---------------- CSP inline-script hashes ----------------
   Written before functions/_security.js is imported below, so dist/_headers and
   the Functions carry the same list. Committed to git (Pages bundles functions/
   from the checkout); tests/security.mjs fails when it is stale. */
const hashList = [...INLINE_SCRIPT_HASHES].sort();
await writeFile("functions/_inline-hashes.js", `// Generated by build.mjs — sha256 of every inline <script> in the built pages.
// Do not edit: run \`node build.mjs\` after changing a page template.
export const INLINE_SCRIPT_HASHES = ${JSON.stringify(hashList, null, 2)};
`);

/* ---------------- _headers ----------------
   Security headers come from functions/_security.js (shared with the Functions
   that render HTML). Cloudflare combines every matching rule, so the more
   specific cache rules detach ("! Cache-Control") the generic one first —
   otherwise assets were served with two contradictory Cache-Control values. */
const { SECURITY_HEADERS } = await import("./functions/_security.js");
const secLines = Object.entries(SECURITY_HEADERS).map(([k, v]) => `  ${k}: ${v}`).join("\n");
await emit("_headers", `# Generated by build.mjs — edit functions/_security.js, not this file.
# Note: city photos come from Supabase, so their cache-control is set there.

# Every page and asset: security headers + a short HTML cache so pre-rendered
# content updates propagate on rebuild.
/*
${secLines}
  Cache-Control: public, max-age=600, must-revalidate

# Same-origin assets carry ?v=<content hash> in page HTML, so they can be kept a day.
/assets/*
  ! Cache-Control
  Cache-Control: public, max-age=86400, stale-while-revalidate=604800

# Scripts and stylesheets are always linked with ?v=<content hash>, fonts carry
# the hash in their name: a changed file is a new URL, so these can live a year.
/assets/*.js
  ! Cache-Control
  Cache-Control: public, max-age=31536000, immutable

/assets/*.css
  ! Cache-Control
  Cache-Control: public, max-age=31536000, immutable

/assets/fonts/*
  ! Cache-Control
  Cache-Control: public, max-age=31536000, immutable

# The service worker must never be served stale: a deploy is only live for
# installed copies once the browser sees the new sw.js.
/sw.js
  ! Cache-Control
  Cache-Control: no-cache

/*.webp
  ! Cache-Control
  Cache-Control: public, max-age=604800

/*.svg
  ! Cache-Control
  Cache-Control: public, max-age=604800

# Cities page tiles carry a hash of the photo in their name (build.mjs TILE_PHOTO),
# so a changed photo is a new URL. Last, so it replaces the /*.webp week above.
${TILE_DIR}/*
  ! Cache-Control
  Cache-Control: public, max-age=31536000, immutable
`);

await emit("sitemap.xml", sitemap);
await emit("build.json", JSON.stringify({ build: BUILD, built_at: BUILT_AT.toISOString(), branch: process.env.CF_PAGES_BRANCH || process.env.GITHUB_REF_NAME || null }) + "\n");

/* ---------------- service worker (lib/sw.js) ----------------
   BUILD is the deploy's commit (Cloudflare Pages / GitHub Actions set it), so
   every deploy installs a fresh worker and drops the previous build's caches.
   SHELL is what gets saved up front: the home and cities pages, the offline
   page, the manifest, the scripts (with their content hashes) and the fonts. */
const SHELL = [
  "/", "/cities/", "/offline/", "/site.webmanifest", "/assets/brand/icon-192.png", "/assets/brand/mark.svg",
  ...["tv.js", "v2.js", "city.js", "supabase.js", "analytics.js", "pwa.js"].map(f => `/assets/${f}?v=${ASSET_VERSION[f]}`),
  ...FONTS.map(f => f.url)
];
for (const u of SHELL) {
  const file = u === "/" ? "index.html" : u.replace(/\?.*$/, "").replace(/\/$/, "/index.html").replace(/^\//, "");
  await stat(join(OUT, file)).catch(() => { throw new Error(`sw.js precache: ${u} is not in dist (${file})`); });
}
const swSrc = (await readFile("lib/sw.js", "utf8")).replaceAll("__BUILD__", BUILD).replaceAll("__SHELL__", JSON.stringify(SHELL));
await emit("sw.js", (await transform(swSrc, { loader: "js", minify: true, target: "es2020" })).code);
console.log(`  service worker: build ${BUILD}, ${SHELL.length} shell files`);

await emit("robots.txt", `User-agent: *
Allow: /

# Query-string pages are the interactive fallbacks; the canonical content
# lives at the clean paths listed in the sitemap.
Disallow: /*?add=
Disallow: /place.html
Disallow: /admin.html

Sitemap: ${SITE}/sitemap.xml
`);

await emit("_redirects", `# Old query-param URLs -> clean paths
/article.html  /  301
/city.html     /cities/  301
/places.html   /cities/  301
/map.html      /cities/  301
/map           /cities/  301
${Object.entries(REMOVED).map(([slug, to]) => `# ${slug} was removed from the site\n/${slug}  ${to}  301\n/${slug}/*  ${to}  301`).join("\n")}
`);

/* ---------------- _routes.json ----------------
   functions/_middleware.js (the cover page during database updates) has to see
   every page load, so Functions run on everything except /assets/*: scripts,
   styles, fonts and images are served straight from the edge and never pay
   for a Function call. */
await writeFile(join(OUT, "_routes.json"), JSON.stringify({ version: 1, include: ["/*"], exclude: ["/assets/*"] }, null, 2) + "\n");

let before = 0, after = 0;
console.log("\n  file                     before     after    saved");
console.log("  " + "-".repeat(52));
for (const [name, b, a] of report.sort((x, y) => y[1] - x[1])) {
  before += b; after += a;
  console.log(`  ${name.padEnd(24)} ${bytes(b).padStart(8)} ${bytes(a).padStart(9)}  ${String(Math.round((1 - a / b) * 100)).padStart(4)}%`);
}
console.log("  " + "-".repeat(52));
console.log(`  ${"assets total".padEnd(24)} ${bytes(before).padStart(8)} ${bytes(after).padStart(9)}  ${String(Math.round((1 - after / before) * 100)).padStart(4)}%`);
console.log(`\n  pre-rendered: ${cityCount} city pages, ${articleCount} articles, ${vibePageCount} vibe pages`);
console.log(`  sitemap:      ${pages.length} URLs\n`);
