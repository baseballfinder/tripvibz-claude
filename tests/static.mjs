// Checks on the built site (dist/) and the repo, run on every pull request
// and merge. No browser; fast. `node build.mjs && node tests/static.mjs`
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const SB = "https://nkxorlktzbgwqnfwmuus.supabase.co";
const KEY = "sb_publishable_5UOevsS8KmWWGrQYNWsabg_0sVOIPmB";
const api = async p => (await fetch(`${SB}/rest/v1/${p}`, { headers: { apikey: KEY } })).json();
const exists = async p => { try { await stat(p); return true; } catch { return false; } };
async function files(dir, pred = () => true) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...await files(p, pred)); else if (pred(p)) out.push(p);
  }
  return out;
}

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(["PASS", name]); }
  catch (e) { results.push(["FAIL", name, String(e.message || e).split("\n")[0]]); }
}
const assert = (c, msg) => { if (!c) throw new Error(msg); };

async function htmlFiles(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...await htmlFiles(p));
    else if (p.endsWith(".html")) out.push(p);
  }
  return out;
}

const pages = await htmlFiles("dist");
// Cities removed from the site may still be in the database until their migration runs.
let REMOVED = {}; try { REMOVED = JSON.parse(await readFile("data/removed-cities.json", "utf8")); } catch {}
const cities = (await api("cities?select=id,slug&order=sort")).filter(c => !REMOVED[c.slug]);
const qs = await api("questions?select=city_id,sort,prompt,options&active=eq.true");

await test("Every city has a page, a vote page and an add page", async () => {
  for (const c of cities)
    for (const p of [`${c.slug}/index.html`, `${c.slug}/vote/index.html`, `${c.slug}/add/index.html`])
      assert(await exists(join("dist", p)), `missing dist/${p}`);
});

await test("Every page has a title, favicon and the logo link", async () => {
  for (const f of pages) {
    const h = await readFile(f, "utf8");
    assert(/<title>[^<]+<\/title>/.test(h), `${f}: no title`);
    assert(h.includes('rel="icon"'), `${f}: no favicon`);
  }
});

await test("No links to the dead apex domain (tripvibz.com without www)", async () => {
  for (const f of pages) {
    const h = await readFile(f, "utf8");
    assert(!/https:\/\/tripvibz\.com/.test(h), `${f} links to https://tripvibz.com`);
  }
});

await test("Asset links resolve (every /assets/ file a page references exists)", async () => {
  for (const f of pages) {
    const h = await readFile(f, "utf8");
    // Plain src/href values and every candidate inside a srcset ("… 480w, …").
    for (const m of h.matchAll(/(?:["']|,\s*)(\/assets\/[^"'?#\s,]+)/g))
      assert(await exists(join("dist", m[1])), `${f} -> ${m[1]} missing`);
  }
});

await test("Share cards: each city with questions has a 1200x630 card and og tags", async () => {
  const withQ = new Set(qs.map(q => q.city_id));
  for (const c of cities.filter(c => withQ.has(c.id))) {
    const h = await readFile(join("dist", c.slug, "index.html"), "utf8");
    assert(h.includes(`https://www.tripvibz.com/assets/og/${c.slug}.jpg`), `${c.slug}: og:image is not its card`);
    assert(await exists(join("dist", "assets", "og", `${c.slug}.jpg`)), `${c.slug}: card file missing`);
    const buf = await readFile(join("dist", "assets", "og", `${c.slug}.jpg`));
    let i = 2, w = 0, hgt = 0;                       // read JPEG SOF for dimensions
    while (i < buf.length) { if (buf[i] !== 0xff) break; const mk = buf[i + 1], len = buf.readUInt16BE(i + 2);
      if (mk >= 0xc0 && mk <= 0xc3) { hgt = buf.readUInt16BE(i + 5); w = buf.readUInt16BE(i + 7); break; } i += 2 + len; }
    assert(w === 1200 && hgt === 630, `${c.slug}: card is ${w}x${hgt}`);
  }
});

await test("Email cards: each city with questions has a 1200x630 card for the top of its email, and the card script draws no answer pills on it", async () => {
  const withQ = new Set(qs.map(q => q.city_id));
  for (const c of cities.filter(c => withQ.has(c.id))) {
    const f = join("dist", "assets", "og", `${c.slug}-email.jpg`);
    assert(await exists(f), `${c.slug}: email card missing (run python3 scripts/og_cards.py ${c.slug} and commit assets/og/)`);
    const buf = await readFile(f);
    let i = 2, w = 0, hgt = 0;
    while (i < buf.length) { if (buf[i] !== 0xff) break; const mk = buf[i + 1], len = buf.readUInt16BE(i + 2);
      if (mk >= 0xc0 && mk <= 0xc3) { hgt = buf.readUInt16BE(i + 5); w = buf.readUInt16BE(i + 7); break; } i += 2 + len; }
    assert(w === 1200 && hgt === 630, `${c.slug}: email card is ${w}x${hgt}`);
  }
  // An email image is one link: pills drawn on it can't be tapped, so the email card must not have them.
  const src = await readFile("scripts/og_cards.py", "utf8");
  const fn = (src.match(/def card_email\([\s\S]*?\n\n\n/) || [""])[0];
  assert(fn && /headline\(/.test(fn) && !/chips\(/.test(fn), "card_email should draw the question and no answer pills");
  assert(/save\(card_email\(/.test(src), "the card script no longer writes <slug>-email.jpg");
});

await test("Card photos match the place: every city's lead question is recorded in data/card-photos/index.json against its current wording, a 'place' entry has its photo, and the card script uses it", async () => {
  const idx = JSON.parse(await readFile("data/card-photos/index.json", "utf8"));
  const src = await readFile("scripts/og_cards.py", "utf8");
  assert(/CARD_PHOTOS/.test(src) && /card_question\(c, mine\[0\], qb\)/.test(src) && /card_email\(c, mine\[0\], qb\)/.test(src), "the card script no longer draws the lead-question cards over the place photo");
  const lead = new Map();
  for (const q of qs.slice().sort((a, b) => (a.sort || 0) - (b.sort || 0))) if (!lead.has(q.city_id)) lead.set(q.city_id, q.prompt);
  const withLead = cities.filter(c => lead.has(c.id));
  for (const c of withLead) {
    const e = idx[c.slug];
    assert(e && ["place", "city", "needed"].includes(e.photo), `${c.slug}: no entry in data/card-photos/index.json. Look at its card: does the photo show what the lead question is about? Record place, city or needed`);
    assert(e.prompt === lead.get(c.id), `${c.slug}: the lead question is now "${lead.get(c.id)}" but its card photo was checked against "${e.prompt}". Check the photo still matches, update index.json and re-run scripts/og_cards.py ${c.slug}`);
    assert(e.note && e.note.length > 8, `${c.slug}: say in "note" what the photo shows or what is needed`);
    const has = await exists(join("data/card-photos", `${c.slug}.jpg`));
    assert(has === (e.photo === "place"), `${c.slug}: index.json says "${e.photo}" but data/card-photos/${c.slug}.jpg ${has ? "exists" : "is missing"}`);
    if (has) assert((await readFile(join("data/card-photos", `${c.slug}.jpg`))).length > 20000, `${c.slug}: card photo is too small to be a real photo`);
  }
  const known = new Set(withLead.map(c => c.slug));
  for (const slug of Object.keys(idx)) assert(known.has(slug), `data/card-photos/index.json lists "${slug}", which is not a city with questions`);
});

await test("Share cards read in Facebook's comment preview: on the home, cities and city cards every word sits inside the middle square", async () => {
  // A link in a Facebook comment shows a square cut from the middle of the card. Left-aligned cards read "...would / ...ke a / ?" there (19 Nov 2026).
  const out = execFileSync("python3", ["-c", `
import sys, json, io
sys.path.insert(0, "scripts")
import og_cards as og
from PIL import Image, ImageDraw
d = ImageDraw.Draw(Image.new("RGB", (og.W, og.H)))
longest = "Party wagons and pedal taverns: part of the fun, or the worst part of downtown?"
widest = 0
for size in (64, 52, 40):
    f, ls, s = og.fit(d, longest, og.SAFE_W, 6, (size,))
    widest = max(widest, max(d.textlength(l, font=f) for l in ls))
rows = og.chip_rows(d, ["Skip both, see the real Orlando", "Disney World", "Universal"], og.font(26, 700))
buf = io.BytesIO(); Image.new("RGB", (1600, 900), (90, 120, 150)).save(buf, "JPEG")
card = og.card_question({"name": "Fort Lauderdale"}, {"prompt": longest, "options": [{"label": "Part of the fun"}, {"label": "The worst part"}, {"label": "Just avoid those streets"}]}, buf.getvalue())
# Anything pure white (type, pill outlines) outside the middle square means words would be cut off.
px = card.load(); x0 = (og.W - og.SAFE) // 2
stray = sum(1 for x in list(range(0, x0)) + list(range(x0 + og.SAFE, og.W)) for y in range(og.H) if px[x, y] == (255, 255, 255))
print(json.dumps(dict(safe=og.SAFE, safe_w=og.SAFE_W, widest=widest, row_w=max(w for _, w in rows), rows=len(rows), stray=stray, size=card.size)))
`]).toString();
  const r = JSON.parse(out);
  assert(r.safe === 630 && r.safe_w <= 600, `the safe square should be the card's height (630) with a margin, got ${r.safe}/${r.safe_w}`);
  assert(r.widest <= r.safe_w, `a headline line is ${Math.round(r.widest)}px wide, wider than the safe ${r.safe_w}px`);
  assert(r.row_w <= r.safe_w && r.rows >= 2, `answer pills should wrap into rows inside the safe width (widest row ${Math.round(r.row_w)}px)`);
  assert(r.stray === 0, `${r.stray} white pixels of type sit outside the middle square of a city card`);
  assert(r.size[0] === 1200 && r.size[1] === 630, "cards stay 1200x630");
  const src = await readFile("scripts/og_cards.py", "utf8");
  for (const fn of ["card_question", "card_home", "card_cities"]) {
    const body = src.slice(src.indexOf(`def ${fn}(`), src.indexOf("\ndef ", src.indexOf(`def ${fn}(`) + 5));
    assert(/c_headline\(/.test(body) && !/[^_]headline\(d, /.test(body) && !/\bkicker\(d, /.test(body.replace(/c_kicker/g, "")), `${fn} should use the centred helpers, not the left-aligned ones`);
  }
});

await test("Share cards for every page type exist and are wired up", async () => {
  const want = [["index.html", "home.jpg"], ["cities/index.html", "cities.jpg"]];
  for (const c of cities) {
    want.push([`${c.slug}/add/index.html`, `${c.slug}-add.jpg`]);
    for (const t of ["what-not-to-do", "worst-times-to-visit", "what-locals-do"]) want.push([`${c.slug}/${t}/index.html`, `${c.slug}-${t}.jpg`]);
    assert(await exists(join("dist", "assets", "og", `${c.slug}-take.jpg`)), `${c.slug}-take.jpg missing (shared takes use it)`);
  }
  for (const [page, card] of want) {
    const h = await readFile(join("dist", page), "utf8");
    assert(h.includes(`https://www.tripvibz.com/assets/og/${card}`), `${page}: og:image is not ${card}`);
    assert(await exists(join("dist", "assets", "og", card)), `${card} missing`);
  }
  assert(await exists("functions/t/[id].js"), "shared-take preview function missing");
});

await test("Questions: every city has 5 active, numbered 1-5, with 2-4 short options", async () => {
  for (const c of cities) {
    const mine = qs.filter(q => q.city_id === c.id).sort((a, b) => a.sort - b.sort);
    assert(mine.length === 5, `${c.slug}: ${mine.length} active questions`);
    assert(mine.map(q => q.sort).join() === "1,2,3,4,5", `${c.slug}: sorts ${mine.map(q => q.sort)}`);
    for (const q of mine) {
      assert(q.options.length >= 2 && q.options.length <= 4, `${c.slug}: "${q.prompt}" has ${q.options.length} options`);
      for (const o of q.options) assert(o.label.length <= 32, `${c.slug}: option "${o.label}" too long for a button`);
    }
  }
});

await test("Questions in the database match scripts/questions/spec.py", async () => {
  const out = execFileSync("python3", ["-c",
    "import sys,json;sys.path.insert(0,'scripts/questions');import spec;print(json.dumps({k:[q['prompt'] for q in v] for k,v in spec.CITIES.items()}))"]).toString();
  const want = JSON.parse(out);
  for (const c of cities) {
    if (!want[c.slug]) continue;
    const live = qs.filter(q => q.city_id === c.id).sort((a, b) => a.sort - b.sort).map(q => q.prompt);
    assert(JSON.stringify(live) === JSON.stringify(want[c.slug]), `${c.slug}: live questions differ from spec.py (run research.py sql)`);
  }
});

await test("Auto-correct tidies typed takes and replies", async () => {
  const src = await readFile("assets/tv.js", "utf8");
  const code = src.slice(src.indexOf("// --- tidy:start ---"), src.indexOf("// --- tidy:end ---"));
  const tidy = new Function(code + "; return tidyText;")();
  const cases = [
    ["dont bother the traffic in miami is mad max", "Don't bother the traffic in miami is mad max."],
    ["i think its great.  im going back", "I think its great. I'm going back."],
    ["Alot of tourists , wierd restaraunts!!!", "A lot of tourists, weird restaurants!"],
    ["Worth it. Get there by 7.30am", "Worth it. Get there by 7.30am."],
    ["Great coffee. The $1,000 suite is not worth it?", "Great coffee. The $1,000 suite is not worth it?"],
  ];
  for (const [a, b] of cases) assert(tidy(a) === b, `"${a}" -> "${tidy(a)}", wanted "${b}"`);
});

await test("Question answers get the right label (Do this / Don't do this / It depends / When to go)", async () => {
  const src = await readFile("assets/v2.js", "utf8");
  const code = src.slice(src.indexOf("var TIMING_Q"), src.indexOf('return "hidden_gem";') + 24);
  const kind = new Function(code + "; return answerKind;")();
  const cases = [["Best time to visit Miami?", "Winter", "worst_times"], ["Visiting Miami without a car?", "Doable", "hidden_gem"],
    ["Wynwood Walls: worth it?", "Worth it", "hidden_gem"], ["Wynwood Walls: worth it?", "Tourist trap", "what_not_to_do"],
    ["Neyland Stadium on game day?", "Only if you have tickets", "take"], ["Old City at night?", "Depends on the night", "take"]];
  for (const [q, o, want] of cases) assert(kind(q, o) === want, `"${q}" / "${o}" -> ${kind(q, o)}, wanted ${want}`);
});

await test("Sign-in: privacy + terms pages, TikTok bridge, providers off until set up", async () => {
  for (const p of ["privacy/index.html", "terms/index.html"]) assert(await exists(join("dist", p)), `dist/${p} missing (Meta and TikTok require it)`);
  const tv = await readFile("assets/tv.js", "utf8");
  assert(/var SIGNIN = \{ facebook: false, tiktok: false \}/.test(tv) || /var SIGNIN = \{[^}]*\}/.test(tv), "SIGNIN switches missing");
  for (const f of ["functions/api/auth/tiktok/start.js", "functions/api/auth/tiktok/callback.js", "functions/api/auth/tiktok/_shared.js"]) {
    const src = await readFile(f, "utf8");
    await import("esbuild").then(e => e.transform(src, { loader: "js", format: "esm" }));   // syntax check
  }
  const cb = await readFile("functions/api/auth/tiktok/callback.js", "utf8");
  assert(cb.includes('cookie(request, "tt_state")'), "TikTok callback must check state");
});

await test("Phone notifications: visit, error and new-take notifiers present, never sent from local", async () => {
  for (const f of ["functions/api/log.js", "functions/api/_log.js", "functions/api/_notify.js", "functions/_config.js"]) {
    const src = await readFile(f, "utf8");
    await import("esbuild").then(e => e.transform(src, { loader: "js", format: "esm" }));
  }
  const take = await readFile("functions/api/take.js", "utf8");
  assert(take.includes("notify(context.env"), "take function no longer notifies");
  const a = await readFile("assets/analytics.js", "utf8");
  assert(a.indexOf("/api/log") > a.indexOf("if (isLocal)"), "the site-log beacon must sit after the localhost skip");
});

await test("Site log, server side: what each kind stores and pushes; bots, scanners and the log's own address stay out; nothing personal in a row", async () => {
  const { build } = await import("esbuild");
  const load = async entry => {
    const out = await build({ entryPoints: [entry], bundle: true, write: false, format: "esm", platform: "neutral" });
    return import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
  };
  const log = await load("functions/api/_log.js"), note = await load("functions/api/_notify.js"), mw = await load("functions/_middleware.js");

  // device and source, in words
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
  const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/141.0 Safari/537.36";
  assert(log.device(IPHONE) === "phone" && log.device(MAC) === "desktop" && log.device("Mozilla/5.0 (iPad; CPU OS 18_0)") === "tablet"
    && log.device("Mozilla/5.0 (Linux; Android 15; SM-X710) Safari/537.36") === "tablet" && log.device("Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile Safari/537.36") === "phone"
    && log.device("Googlebot/2.1") === "bot" && log.device("") === "bot", "device() mislabels a browser");
  const src = (ref, tag) => log.sourceOf(ref, tag, "www.tripvibz.com");
  assert(src("https://www.google.com/", "") === "Google", src("https://www.google.com/", ""));
  assert(src("https://www.bing.com/search?q=worst+time+to+visit+miami", "") === 'Bing · searched "worst time to visit miami"', "search words missing");
  assert(src("https://l.facebook.com/l.php?u=x", "") === "Facebook" && src("", "") === "Direct" && src("https://www.tripvibz.com/miami/", "") === "Direct", "source names wrong");
  assert(src("", "kit / tv-miami-pilot") === "kit / tv-miami-pilot" && src("https://blog.example.org/post", "") === "blog.example.org", "tags or plain sites wrong");
  assert(src("https://www.google.com/", "<script>") === "Google (script)" && src("not a url", "").length <= 120, "tags are not cleaned");

  // one row, cut to the table's limits, with only the table's columns (no IP, no account)
  const row = log.clean({ kind: "error", session_id: "abc123def4567890", path: "/miami/", message: "x".repeat(900), detail: "y".repeat(2000), place: "Tampa, FL, US", device: "phone", ip: "1.2.3.4", user_id: "u", status: 99999, ms: -5 });
  assert(row && row.message.length === 300 && row.detail.length === 800 && row.status === 999 && row.ms === null, "clean() does not cut to the limits");
  const mig = await readFile("supabase/migrations/20261117190000_site_log.sql", "utf8");
  const cols = [...mig.match(/create table if not exists public\.site_log \(([\s\S]*?)\n\);/)[1].matchAll(/^\s+(\w+)\s/gm)].map(m => m[1]);
  assert(Object.keys(row).every(k => cols.includes(k)), `clean() returns a field the table lacks: ${Object.keys(row).filter(k => !cols.includes(k))}`);
  assert(!cols.some(c => /ip|user|email|name|agent/.test(c)), `site_log must hold nothing personal; columns: ${cols}`);
  // The newest migration that sets the table's list of kinds is the one in force.
  const kindLists = [];
  for (const f of (await readdir("supabase/migrations")).filter(f => f.endsWith(".sql")).sort()) {
    const sql = await readFile(join("supabase/migrations", f), "utf8");
    if (/public\.site_log/.test(sql)) for (const m of sql.matchAll(/check \(kind in \(([^)]*)\)\)/g)) kindLists.push([...m[1].matchAll(/'(\w+)'/g)].map(x => x[1]));
  }
  assert(kindLists.length >= 2, "expected the site log's list of kinds in its migrations");
  assert(kindLists.pop().sort().join() === log.KINDS.slice().sort().join(), "the logger's kinds and the table's allowed kinds differ");
  assert(log.clean({ kind: "nonsense", path: "/" }) === null && log.clean({ kind: "page", path: "javascript:alert(1)" }) === null, "a made-up kind or a non-path must be dropped");
  assert(log.clean({ kind: "page", path: "/", session_id: "DROP TABLE" }).session_id === null, "a malformed session id must be dropped");

  // store(): secret key on the apikey header, no key = nothing sent, a dead database = false, never a throw
  const calls = [];
  const ok = await log.store({ SUPABASE_SERVICE_ROLE_KEY: "sb_secret_x" }, { kind: "page", path: "/miami/" }, async (url, init) => { calls.push({ url, init }); return new Response(null, { status: 201 }); });
  assert(ok && calls.length === 1 && calls[0].url.endsWith("/rest/v1/site_log") && calls[0].init.headers.apikey === "sb_secret_x" && calls[0].init.signal, "store() should post one row with the secret key and a time limit");
  assert(await log.store({}, { kind: "page", path: "/" }, async () => { throw new Error("must not be called"); }) === false, "no key: nothing is sent");
  assert(await log.store({ SUPABASE_SERVICE_ROLE_KEY: "k" }, { kind: "page", path: "/" }, async () => { throw new Error("down"); }) === false, "a dead database must not throw");

  // which kinds buzz the phone
  const push = e => note.pushFor({ path: "/miami/", device: "phone", place: "Tampa, FL, US", ...e });
  assert(push({ kind: "visit", source: "Google" }).title === "New visit: /miami/" && /From Google\nPhone near Tampa/.test(push({ kind: "visit", source: "Google" }).message), "visit push wording");
  assert(push({ kind: "visit", device: "bot" }) === null && push({ kind: "page" }) === null && push({ kind: "leave" }) === null && push({ kind: "slow" }) === null && push({ kind: "hotel", message: "tripvibz_next_trip_miami" }) === null, "bots, page views, leaves, slow answers and hotel taps are stored, not pushed");
  assert(push({ kind: "error", message: "boom" }) && push({ kind: "function_error", message: "boom" }) && push({ kind: "request_failed", detail: "POST votes", status: 403 }), "errors must push");
  assert(/POST votes answered 403/.test(push({ kind: "request_failed", detail: "POST votes", status: 403 }).message) && /got no answer/.test(push({ kind: "request_failed", detail: "POST votes", status: 0 }).message), "failed-save wording");
  assert(push({ kind: "not_found", source: "/miami/" }) && push({ kind: "not_found", source: "evil.example" }) === null && push({ kind: "not_found", source: null }) === null, "only a broken link on TripVibz itself pushes");

  // the middleware's verdict on a response
  const req = (path, { method = "GET", accept = "text/html", ua = MAC, referer } = {}) => new Request("https://www.tripvibz.com" + path, { method, headers: { accept, "user-agent": ua, ...(referer ? { referer } : {}) } });
  const verdict = (r, status, ms = 20) => mw.logEntryFor(r, new Response(null, { status }), ms);
  assert(verdict(req("/miami/"), 200) === null && verdict(req("/api/near", { accept: "application/json" }), 200) === null, "a normal answer is not logged");
  let v = verdict(req("/old-page/", { referer: "https://www.tripvibz.com/miami/" }), 404);
  assert(v && v.kind === "not_found" && v.source === "/miami/" && v.path === "/old-page/", "a missing page should log with the TripVibz page that linked it");
  v = verdict(req("/old-page/", { referer: "https://www.google.com/search?q=secret" }), 404);
  assert(v.source === "www.google.com", "another site's link is logged by site name only, never its full address");
  for (const p of ["/wp-login.php", "/.env", "/.git/config", "/wp-admin/setup-config.php", "/backup.zip", "/xmlrpc.php"]) assert(verdict(req(p), 404) === null, `scanner address ${p} should not be logged`);
  assert(verdict(req("/assets/missing.js", { accept: "*/*" }), 404) === null && verdict(req("/x", { method: "POST" }), 404) === null, "only page loads count as missing pages");
  assert(verdict(req("/api/take", { method: "POST" }), 500).kind === "function_error" && verdict(req("/t/abc"), 502).kind === "function_error", "a Function answering 5xx is an error");
  assert(verdict(req("/api/take", { method: "POST" }), 200, 4200).kind === "slow" && verdict(req("/api/take", { method: "POST" }), 200, 2900) === null, "slow means 3 s or more");
  assert(verdict(req("/api/log", { method: "POST" }), 500, 9000) === null, "the log must never log itself");
  assert(verdict(req("/missing/", { ua: "Googlebot/2.1" }), 404).device === "bot", "a crawler's missing page is kept, marked as a bot");

  // a Function that throws: logged once, and the error still surfaces
  const sent = [];
  const realFetch = globalThis.fetch; globalThis.fetch = async (url, init) => { sent.push({ url: String(url), init }); return new Response(null, { status: 201 }); };
  try {
    const waits = [];
    let threw = false;
    try { await mw.onRequest({ request: req("/api/take", { method: "POST", accept: "application/json" }), env: { SUPABASE_SERVICE_ROLE_KEY: "k", NTFY_TOPIC: "t" }, next: async () => { throw new Error("kaboom"); }, waitUntil: p => waits.push(p) }); }
    catch (e) { threw = e.message === "kaboom"; }
    await Promise.all(waits);
    assert(threw, "the middleware swallowed a Function's error");
    const saved = sent.filter(c => c.url.includes("/rest/v1/site_log")).map(c => JSON.parse(c.init.body));
    assert(saved.length === 1 && saved[0].kind === "function_error" && /kaboom/.test(saved[0].message), `a thrown error should be stored once: ${JSON.stringify(saved)}`);
    assert(sent.some(c => c.url.includes("ntfy.sh")), "a thrown error should reach the phone");
  } finally { globalThis.fetch = realFetch; }

  // 30 days, as the Privacy page says
  const maint = await readFile(".github/workflows/maintenance.yml", "utf8");
  assert(/delete from public\.site_log where at < now\(\) - interval '30 days'/.test(maint), "the nightly job must delete site log entries after 30 days");
  const privacy = (await readFile("privacy/index.html", "utf8")).replace(/<[^>]+>/g, " ");
  assert(/which hotel links you tap/.test(privacy), "Privacy must say the site log records hotel-link taps");
  assert(/visit and error log/.test(privacy) && /deleted after 30 days/.test(privacy) && /no IP address/.test(privacy), "Privacy must describe the site log and its 30 days");
  assert(/enable row level security/.test(mig) && !/create policy/i.test(mig) && /revoke all on public\.site_log from public, anon, authenticated/.test(mig) && !/grant[^;]*on public\.site_log[^;]*to[^;]*(anon|authenticated)/i.test(mig.replace(/--.*$/gm, "")),
    "site_log: no policy and no grant for visitors or signed-in people");
  assert(/where public\.is_admin\(\)/.test(mig) && /revoke execute on function public\.admin_site_log\(bigint, timestamptz, integer\) from public, anon/.test(mig), "admin_site_log must be admins only");
});

await test("Site log, browser side: one visit per tab, page trail, time on page, own errors, failed saves (not failed reads); the admin switch turns it off", async () => {
  const vm = await import("node:vm");
  const src = await readFile("assets/analytics.js", "utf8");
  function open({ path = "/miami/", search = "", referrer = "", session = new Map(), local = new Map(), respond, cookie = "" } = {}) {
    const beacons = [], listeners = {};
    const store = m => ({ getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: k => { m.delete(k); } });
    const document = { readyState: "complete", referrer, visibilityState: "visible", cookie, createElement: () => ({}), head: { appendChild() {} }, getElementsByTagName: () => [{ parentNode: { insertBefore() {} } }] };
    const window = {
      document, console, URL, URLSearchParams, JSON, Math, Date, Promise, String,
      location: { hostname: "www.tripvibz.com", protocol: "https:", pathname: path, search, href: "https://www.tripvibz.com" + path + search },
      navigator: { sendBeacon: (url, blob) => { beacons.push({ url, ...JSON.parse(blob.parts[0]) }); return true; } },
      Blob: class { constructor(parts) { this.parts = parts; } },
      sessionStorage: store(session), localStorage: store(local),
      fetch: async (url, init) => respond(String(url), init),
      setTimeout: () => {}, addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); }, removeEventListener() {},
    };
    window.window = window;
    vm.runInNewContext(src, window);
    return { beacons, window, session, local, fire: (t, e = {}) => (listeners[t] || []).slice().forEach(fn => fn({ type: t, ...e })) };
  }
  const settle = () => new Promise(r => setTimeout(r, 20));

  // first page of a visit, then a second page in the same tab
  let p = open({ search: "?utm_source=kit&utm_campaign=tv-miami-pilot", referrer: "https://www.google.com/" });
  assert(p.beacons.length === 1 && p.beacons[0].url === "/api/log", "one beacon to /api/log on page open");
  const first = p.beacons[0];
  assert(first.k === "page" && first.first === true && first.path === "/miami/" && first.ref === "https://www.google.com/" && first.tag === "kit / tv-miami-pilot" && /^[a-z0-9]{16}$/.test(first.sid), `first page beacon: ${JSON.stringify(first)}`);
  const p2 = open({ path: "/miami/add/", session: p.session, referrer: "https://www.tripvibz.com/miami/" });
  assert(p2.beacons[0].sid === first.sid && !p2.beacons[0].first && !("ref" in p2.beacons[0]), "the next page in the tab belongs to the same visit and is not a new one");
  // leaving: time on page, once
  p2.fire("pagehide"); p2.fire("pagehide");
  const leaves = p2.beacons.filter(b => b.k === "leave");
  assert(leaves.length === 1 && typeof leaves[0].ms === "number" && leaves[0].ms >= 0 && leaves[0].rec === "", "one leave beacon with the time on the page, and no recording when Clarity set no cookies");
  // With Clarity's cookies present, the leave beacon carries the recording's ids (visitor/session), and nothing else from the cookies.
  const p3 = open({ cookie: "_ga=GA1.1.123; _clck=yc5trg%7C2%7Cfx1%7C0%7C1700; _clsk=7a3hd8%7C1792283045000%7C3%7C1%7Ck.clarity.ms%2Fcollect; sb=secret" });
  p3.fire("pagehide");
  assert(p3.beacons.find(b => b.k === "leave").rec === "yc5trg/7a3hd8" && !JSON.stringify(p3.beacons).includes("secret") && !JSON.stringify(p3.beacons).includes("GA1"), "the leave beacon should carry only Clarity's visitor and session ids");

  // errors: each message once, three at most
  p = open();
  for (const m of ["a", "a", "b", "c", "d"]) p.fire("error", { message: m, filename: "https://www.tripvibz.com/assets/tv.js", lineno: 3, error: { stack: "at https://www.tripvibz.com/assets/tv.js:3" } });
  p.fire("unhandledrejection", { reason: { message: "e" } });
  const errs = p.beacons.filter(b => b.k === "error");
  assert(errs.length === 3 && errs.map(e => e.msg).join() === "a,b,c" && errs[0].src.endsWith("tv.js:3"), `errors: ${JSON.stringify(errs)}`);

  // failed saves and requests
  const SB = "https://nkxorlktzbgwqnfwmuus.supabase.co";
  const answers = {
    [`${SB}/rest/v1/question_votes`]: () => new Response(JSON.stringify({ code: "42501", message: "new row violates row-level security policy" }), { status: 403 }),
    [`${SB}/rest/v1/posts?select=id&id=eq.x`]: () => new Response("{}", { status: 406 }),
    [`${SB}/rest/v1/cities?select=id`]: () => new Response("{}", { status: 503 }),
    [`${SB}/rest/v1/rpc/search_places`]: () => new Response("[]", { status: 200 }),
    "/api/take": () => { throw new TypeError("Failed to fetch"); },
    "/api/log": () => new Response(null, { status: 500 }),
    "https://www.google-analytics.com/g/collect": () => new Response(null, { status: 500 }),
  };
  p = open({ respond: async url => answers[url]() });
  const f = p.window.fetch;
  const res = await f(`${SB}/rest/v1/question_votes`, { method: "POST", body: JSON.stringify({ option_id: "secret answer" }) });
  assert(res.status === 403 && (await res.json()).code === "42501", "the page must still get the untouched response");
  await f(`${SB}/rest/v1/posts?select=id&id=eq.x`);                       // a read that finds nothing: normal
  await f(`${SB}/rest/v1/cities?select=id`);                              // a read the server failed: logged
  await f(`${SB}/rest/v1/rpc/search_places`, { method: "POST" });         // fine
  let rejected = false; try { await f("/api/take", { method: "POST" }); } catch { rejected = true; }
  assert(rejected, "a request that never got an answer must still reject for the page");
  await f("/api/log", { method: "POST" }); await f("https://www.google-analytics.com/g/collect", { method: "POST" });
  await settle();
  const fails = p.beacons.filter(b => b.k === "request_failed");
  assert(fails.length === 3, `expected 3 failed requests, got ${JSON.stringify(fails)}`);
  const of = t => fails.find(x => x.target === t) || {};
  assert(of("POST question_votes").status === 403 && /row-level security/.test(of("POST question_votes").msg), JSON.stringify(fails));
  assert(of("GET cities").status === 503 && of("POST /api/take").status === 0, JSON.stringify(fails));
  assert(!JSON.stringify(p.beacons).includes("secret answer") && !JSON.stringify(p.beacons).includes("eq.x"), "what was being saved, and the filters of a read, never go into the log");
  // five per page, and nothing once the visitor is leaving
  p = open({ respond: async () => new Response("{}", { status: 500 }) });
  for (let i = 0; i < 8; i++) await p.window.fetch(`${SB}/rest/v1/votes`, { method: "POST" });
  await settle();
  assert(p.beacons.filter(b => b.k === "request_failed").length === 5, "at most five failed requests per page view");

  // hotel links: a tap or a middle click on a partner link, with its campaign label; nothing for any other link
  const hotel = href => ({ target: { closest: sel => (sel === "a[href]" && href ? { href } : null) } });
  p = open({ path: "/miami/add/" });
  p.fire("click", hotel("https://www.stay22.com/allez/roam?aid=tripvibz&address=Savannah%2C+GA&campaign=tripvibz_next_trip_savannah"));
  p.fire("auxclick", { ...hotel("https://www.stay22.com/allez/roam?aid=tripvibz&campaign=tripvibz_top3_miami"), button: 1 });
  p.fire("auxclick", { ...hotel("https://www.stay22.com/allez/roam?aid=tripvibz&campaign=tripvibz_top3_miami"), button: 2 });
  for (const other of ["https://www.tripvibz.com/miami/", "https://stay22.com.evil.example/?campaign=x", "mailto:hello@tripvibz.com", ""]) p.fire("click", hotel(other));
  p.fire("click", { target: null });
  const taps = p.beacons.filter(b => b.k === "hotel");
  assert(taps.length === 2 && taps[0].label === "tripvibz_next_trip_savannah" && taps[1].label === "tripvibz_top3_miami" && taps[0].path === "/miami/add/" && taps[0].sid === p.beacons[0].sid, `hotel taps: ${JSON.stringify(taps)}`);
  assert(!JSON.stringify(taps).includes("address"), "only the link's label goes into the log, not where it leads or for which dates");
  for (let i = 0; i < 20; i++) p.fire("click", hotel("https://www.stay22.com/allez/roam?campaign=tripvibz_guide_miami"));
  assert(p.beacons.filter(b => b.k === "hotel").length === 10, "at most ten hotel taps per page view");

  // the admin page's switch
  p = open({ local: new Map([["tv_nolog", "1"]]), respond: async () => new Response("{}", { status: 500 }) });
  p.fire("click", hotel("https://www.stay22.com/allez/roam?campaign=tripvibz_guide_miami"));
  p.fire("error", { message: "x", filename: "https://www.tripvibz.com/assets/tv.js" });
  await p.window.fetch(`${SB}/rest/v1/votes`, { method: "POST" }); await settle();
  assert(p.beacons.length === 0, "with 'Leave out this browser's visits' on, nothing is sent");

  // the admin page's reading of the rows
  const ctx = { window: {}, document: {}, console, Date, JSON, Math, Object, String, setInterval() {}, clearInterval() {} };
  vm.runInNewContext(await readFile("assets/sitelog.js", "utf8"), ctx);
  const L = ctx.window.TVLog, t0 = Date.parse("2026-11-17T15:00:00Z"), at = s => new Date(t0 + s * 1000).toISOString();
  const rows = [
    { id: 1, at: at(0), kind: "visit", session_id: "aaaaaaaa", path: "/miami/", source: "Google", place: "Tampa, FL, US", device: "phone" },
    { id: 2, at: at(40), kind: "page", session_id: "aaaaaaaa", path: "/miami/add/", device: "phone" },
    { id: 3, at: at(55), kind: "request_failed", session_id: "aaaaaaaa", path: "/miami/add/", detail: "POST question_votes", status: 403 },
    { id: 4, at: at(95), kind: "leave", session_id: "aaaaaaaa", path: "/miami/add/", ms: 55000 },
    { id: 5, at: at(100), kind: "visit", session_id: "bbbbbbbb", path: "/", source: "Direct", device: "desktop" },
    { id: 6, at: at(110), kind: "not_found", session_id: null, path: "/boston/", source: "/cities/", device: "desktop" },
    { id: 7, at: at(120), kind: "visit", session_id: "cccccccc", path: "/", source: "Direct", device: "bot" },
  ];
  const visits = L.groupVisits(rows.slice().reverse());
  assert(visits.length === 3 && visits[0].id === "cccccccc" && visits[2].id === "aaaaaaaa", "visits come newest first, whatever order the rows arrive in");
  const a = visits[2];
  assert(a.source === "Google" && a.pages.join(" > ") === "/miami/ > /miami/add/" && a.errors === 1 && a.last - a.start === 95000 && a.place === "Tampa, FL, US", JSON.stringify(a));
  const sum = L.summary(rows, t0 + 398 * 1000);   // 303 s after the first visit's last row, 298 s after the second's
  assert(sum.visits === 2 && sum.errors === 1 && sum.missing === 1 && sum.now === 1, `summary (bots left out; "now" = active in the last 5 minutes): ${JSON.stringify(sum)}`);
  // Hotel taps show on their visit and in the numbers, bots left out, and a label is escaped like everything else.
  const tapRows = rows.concat([{ id: 8, at: at(90), kind: "hotel", session_id: "aaaaaaaa", path: "/miami/add/", message: "tripvibz_next_trip_new_orleans", device: "phone" },
    { id: 9, at: at(92), kind: "hotel", session_id: "aaaaaaaa", path: "/miami/", message: null, device: "phone" }, { id: 10, at: at(125), kind: "hotel", session_id: "cccccccc", path: "/", message: "<b>x</b>", device: "bot" }]);
  const tapped = L.groupVisits(tapRows).find(v => v.id === "aaaaaaaa"), tapHtml = L.visitHtml(tapped, t0);
  assert(L.summary(tapRows, t0).hotels === 2 && tapped.errors === 1 && tapped.pages.length === 2 && /2 hotel taps/.test(tapHtml) && /Hotel links tapped: next trip new orleans, no label/.test(tapHtml), `hotel taps on the admin page: ${tapHtml}`);
  assert(!L.visitHtml(L.groupVisits(tapRows).find(v => v.id === "cccccccc"), t0).includes("<b>x</b>") && !/hotel tap/i.test(L.visitHtml(a, t0)), "a tap's label is escaped, and a visit without taps says nothing about them");
  // A visit loaded from Clarity says so and links its recording; a live visit links the recording its leave row brought;
  // any other address in that field is not turned into a link.
  const PLAYER = "https://clarity.microsoft.com/player/xpi9uwoqof/";
  const clar = L.groupVisits([{ id: 1, at: at(0), kind: "visit", session_id: "clabc12345", path: "/miami/", source: "Google", message: "Imported from Clarity", detail: PLAYER + "abc/def" }])[0];
  const clarHtml = L.visitHtml(clar, t0 + 86400000);
  assert(clar.recording && clar.imported && /From Clarity/.test(clarHtml) && clarHtml.includes(`href="${PLAYER}abc/def"`) && /Watch the Clarity recording/.test(clarHtml), "a Clarity visit should be labeled and link its recording");
  const liveRec = L.groupVisits([{ id: 1, at: at(0), kind: "visit", session_id: "aaaaaaaa", path: "/", source: "Direct" }, { id: 2, at: at(30), kind: "leave", session_id: "aaaaaaaa", path: "/", ms: 30000, detail: PLAYER + "u1/s1" }])[0];
  assert(liveRec.recording === PLAYER + "u1/s1" && !liveRec.imported && /Watch the Clarity recording/.test(L.visitHtml(liveRec, t0)) && !/From Clarity/.test(L.visitHtml(liveRec, t0)), "a live visit links its recording without the imported label");
  assert(/still preparing/.test(L.visitHtml(liveRec, t0 + 60000)) && !/still preparing/.test(L.visitHtml(liveRec, t0 + 3 * 3600 * 1000)), "a recording from the last two hours says Clarity may still be preparing it");
  assert(/data-k="vaaaaaaaa"/.test(L.visitHtml(liveRec, t0)) && /data-k="e9"/.test(L.errorHtml({ id: 9, at: at(0), kind: "error", path: "/x", message: "m" })), "each row carries a key, so an update can keep its opened boxes");
  const notClar = L.groupVisits([{ id: 1, at: at(0), kind: "visit", session_id: "aaaaaaaa", path: "/", detail: "https://evil.example/clarity.microsoft.com/player/" },
    { id: 2, at: at(1), kind: "error", session_id: "aaaaaaaa", path: "/", message: "x", detail: PLAYER + "in/astack" }])[0];
  assert(!notClar.recording && !/evil\.example|Clarity recording/i.test(L.visitHtml(notClar, t0)), "only a Clarity player address on a visit or leave row becomes a recording link");
  assert(!/From Clarity|Clarity recording/.test(L.visitHtml(a, t0)), "a visit without a recording carries no Clarity link");

  // Filters: place in parts, one name per source, and the choices each filter offers.
  const pp = x => JSON.stringify(L.parsePlace(x));
  assert(pp("Tampa, FL, US") === '{"city":"Tampa","region":"FL","country":"US"}' && pp("FL, US") === '{"city":"","region":"FL","country":"US"}'
    && pp("Dublin, IE") === '{"city":"Dublin","region":"","country":"IE"}' && pp("US") === '{"city":"","region":"","country":"US"}' && pp("") === '{"city":"","region":"","country":""}', "parsePlace splits city, region, country");
  assert(L.sourceBase('Bing · searched "miami in july"') === "Bing" && L.sourceBase("Google (kit / tv-miami)") === "Google" && L.sourceBase("kit / tv-miami-pilot") === "kit / tv-miami-pilot" && L.sourceBase("Direct") === "Direct", "sourceBase gives one name per source");
  const fv = L.groupVisits([
    { id: 1, at: at(0), kind: "visit", session_id: "v1v1v1v1", path: "/", source: 'Google · searched "x"', place: "Tampa, FL, US", device: "phone" },
    { id: 2, at: at(1), kind: "visit", session_id: "v2v2v2v2", path: "/", source: "Google (kit / a)", place: "Miami, FL, US", device: "desktop" },
    { id: 3, at: at(2), kind: "visit", session_id: "v3v3v3v3", path: "/", source: "Facebook", place: "Austin, TX, US", device: "phone" },
    { id: 4, at: at(3), kind: "visit", session_id: "v4v4v4v4", path: "/", source: "Direct", message: "Imported from Clarity", detail: PLAYER + "a/b" },
  ]);
  const ids = f => L.filterVisits(fv, { device: "", source: "", country: "", region: "", city: "", recording: false, ...f }).map(v => v.id).sort().join();
  assert(ids({}) === "v1v1v1v1,v2v2v2v2,v3v3v3v3,v4v4v4v4" && ids({ source: "Google" }) === "v1v1v1v1,v2v2v2v2" && ids({ device: "phone" }) === "v1v1v1v1,v3v3v3v3"
    && ids({ region: "FL" }) === "v1v1v1v1,v2v2v2v2" && ids({ city: "Austin" }) === "v3v3v3v3" && ids({ country: "US", device: "desktop" }) === "v2v2v2v2"
    && ids({ device: "unknown" }) === "v4v4v4v4" && ids({ recording: true }) === "v4v4v4v4" && ids({ source: "Google", region: "TX" }) === "", "filters combine, and a visit with no device counts as unknown");
  const fc = L.facets(fv);
  assert(JSON.stringify(fc.source) === '[["Google",2],["Direct",1],["Facebook",1]]' && JSON.stringify(fc.device) === '[["phone",2],["desktop",1],["unknown",1]]'
    && JSON.stringify(fc.region) === '[["FL",2],["TX",1]]' && JSON.stringify(fc.country) === '[["US",3]]' && fc.city.length === 3, `filter choices with counts, most first: ${JSON.stringify(fc)}`);
  assert(L.duration(45000) === "45 s" && L.duration(180000) === "3 min" && L.duration(4320000) === "1 h 12 min", "durations in words");
  const html = L.visitHtml({ ...a, source: '<img src=x onerror=alert(1)>', pages: ['/"><script>'] }, t0) + L.errorHtml({ id: 9, at: at(0), kind: "error", path: "/x", message: "<b>boom</b>", detail: "<script>" });
  assert(!/<img|<script|<b>boom/i.test(html), "the panel must escape everything it shows");
  const admin = await readFile("admin.html", "utf8");
  assert(admin.includes('src="/assets/sitelog.js"') && admin.includes('id="sitelog"') && admin.indexOf("TVLog.mount") > admin.indexOf("amAdmin())){ gate(true)"), "the admin page mounts the log only after the admin check");
});

await test("New tables and views in migrations come with explicit grants (Supabase, from Oct 30 2026)", async () => {
  const dirs = ["supabase/migrations", "supabase/applied-by-hand"];
  for (const dir of dirs) for (const f of (await readdir(dir)).filter(f => f.endsWith(".sql") && f.slice(0, 8) > "20261020")) {
    const sql = (await readFile(join(dir, f), "utf8")).replace(/--.*$/gm, "");
    for (const m of sql.matchAll(/create\s+(?:or\s+replace\s+)?(?:table|view|materialized\s+view)\s+(?:if\s+not\s+exists\s+)?(?:public\.)?"?(\w+)"?/gi)) {
      const name = m[1];
      assert(new RegExp(`grant\\s[^;]*\\son\\s+(?:table\\s+)?(?:public\\.)?"?${name}"?\\b`, "i").test(sql),
        `${f}: ${name} has no grant (see supabase/migrations/README.md)`);
    }
  }
});

await test("Local verification: 40-mile rule, presence recorded server-side only, hosting networks never count, no coordinates stored", async () => {
  const src = await readFile("functions/api/locate.js", "utf8");
  const { build } = await import("esbuild");   // bundle so ./_supabase.js and ./_networks.js resolve
  const out = await build({ entryPoints: ["functions/api/locate.js"], bundle: true, write: false, format: "esm", platform: "neutral" });
  const m = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
  assert(m.band(m.miles(40.7128, -74.0060, 40.7357, -74.1724)) === "near", "Newark should count as near New York");
  assert(m.band(m.miles(40.7128, -74.0060, 39.9526, -75.1652)) === "region", "Philadelphia is region, not near, for New York");
  assert(m.band(m.miles(25.7617, -80.1918, 41.8781, -87.6298)) === "far", "Miami to Chicago is far");
  // Everything the Function sends to the database goes through record_presence (the day-count rule lives there).
  const sent = src.slice(src.indexOf("rpc/record_presence"), src.lastIndexOf("return { cities:"));
  assert(/p_user|p_city|p_near|p_band/.test(sent) && !/lat|lng|latitude|longitude|\bip\b/i.test(sent), "record_presence must get user/city/near/band only — no coordinates or IP");
  assert(!/rest\/v1\/local_checks\?[^`]*method:\s*"POST"/.test(src) && !/on_conflict=user_id,city_id/.test(src), "locate.js must not write local_checks directly (record_presence owns the counting)");
  assert(/isHostingNetwork\(cf\)/.test(src) && /p_near:\s*!hosting/.test(src), "hosting/VPN networks must never count as presence");
  assert((await readFile("functions/api/take.js", "utf8")).includes('from "./locate.js"'), "posting a take should record presence too");
  // The network list: residential and mobile carriers are never on it.
  const n = await import("../functions/api/_networks.js");
  for (const [asn, org] of [[7922, "Comcast Cable Communications"], [21928, "T-Mobile USA"], [22394, "Cellco Partnership DBA Verizon Wireless"], [20115, "Charter Communications"], [7018, "AT&T Services"], [6167, "Verizon Business"], [701, "UUNET"]])
    assert(!n.isHostingNetwork({ asn, asOrganization: org }), `${org} must not be treated as a hosting network`);
  for (const [asn, org] of [[16509, "Amazon.com, Inc."], [14061, "DigitalOcean, LLC"], [13335, "Cloudflare, Inc."], [99999, "Acme VPN Services"]])
    assert(n.isHostingNetwork({ asn, asOrganization: org }), `${org} should be treated as a hosting network`);
});

await test("Locals' top 3 restaurants: section pre-rendered on every city page; picker and roll-up wired", async () => {
  for (const c of cities) {
    const h = await readFile(join("dist", c.slug, "index.html"), "utf8");
    assert(h.includes('<section class="eats" id="tv-eats"') && /Where they'd take a friend to eat/.test(h), `${c.slug}: top-3 section missing`);
    assert(h.includes("/how-we-verify-locals/"), `${c.slug}: top-3 section should link to how badges work`);
  }
  const city = (await readFile("city.html", "utf8")) + (await readFile("assets/city.js", "utf8"));
  assert(/from\("city_top_restaurants"\)/.test(city) && /from\("top3_picks"\)\.delete\(\)/.test(city) && /from\("restaurants"\)\.insert\(/.test(city), "city page must read the roll-up and replace the person's list wholesale");
  assert(/created_by: me\.id/.test(city), "new restaurant rows must carry created_by (RLS requires it)");
  assert(/const nameKey = /.test(city) && /\[\^a-z0-9\]\+/.test(city), "client must match names with the same key the database uses");
  const mig = await readFile("supabase/migrations/20261030140000_top3_restaurants.sql", "utf8");
  assert(/jwt_is_verified\(\) and created_by = auth\.uid\(\)/.test(mig) && /jwt_is_verified\(\) and user_id = auth\.uid\(\)/.test(mig), "anonymous sessions must not be able to add restaurants or picks");
  assert(/moderation_guard\(\)/.test(mig) && /moderation_violation\(new\.why\)/.test(mig), "names and whys must go through the content screen");
  assert(/n >= 10 then raise exception 'RATE_LIMITED'/.test(mig), "new restaurant rows must be rate-limited per person");
  assert((await readFile("admin.html", "utf8")).includes('from("restaurants").update(patch)'), "admin page must be able to hide/rename/merge restaurants");
  // The places catalogue: searched from the picker, written only by the bot/service role; a catalogue
  // pick becomes a restaurant row server-side so clients never supply address/phone.
  assert(/rpc\("search_places"/.test(city) && /rpc\("ensure_restaurant_from_place"/.test(city), "picker must search the catalogue and create catalogue picks through the database function");
  const cat = await readFile("supabase/migrations/20261030160000_places_catalog.sql", "utf8");
  assert(/create table if not exists public\.places_catalog/.test(cat) && /grant select on public\.places_catalog to anon, authenticated/.test(cat)
    && /grant select, insert, update, delete on public\.places_catalog to tripvibz_bot/.test(cat) && !/grant[^;]*on public\.places_catalog to authenticated/.test(cat.replace(/grant select on public\.places_catalog to anon, authenticated/, "")),
    "places_catalog: readable by all, writable by the bot and service role only");
  assert(/revoke execute on function public\.ensure_restaurant_from_place\(text\) from public, anon/.test(cat), "ensure_restaurant_from_place must not be callable anonymously");
  assert(/drop view if exists public\.city_top_restaurants;\s*create view/.test(cat), "the roll-up view adds columns in the middle, so it must be dropped and recreated");
  const pop = await readFile("supabase/migrations/20261030180000_places_popularity.sql", "utf8");
  assert(/drop function if exists public\.search_places\(uuid, text\);\s*create function/.test(pop), "search_places changes its return type, so it must be dropped and recreated");
  assert(/c\.review_count desc nulls last,\s*coalesce\(pk\.picks, 0\) desc/.test(pop), "suggestions must sort by review count, then TripVibz picks");
  assert(/rpc\("popular_places"/.test(city) && /Best known in/.test(city), "the picker should offer the best-known places before typing");
  assert(/insert \(city_id, name, neighborhood, created_by\) on public\.restaurants to authenticated/.test(mig), "clients may insert only name/neighborhood on restaurants (address, phone, place_id come from the catalogue)");
  const loader = await readFile("scripts/places_catalog.py", "utf8");
  assert(/overturemaps-us-west-2/.test(loader) && /CDLA-Permissive/.test(loader) && /operating_status/.test(loader), "catalogue loader must read Overture places and note the licence");
  assert((await readFile(".github/workflows/places-catalog.yml", "utf8")).includes("scripts/places_catalog.py"), "monthly catalogue workflow missing");
  // Shown with the list wherever it is drawn: the page script (assets/city.js) and the pre-render (build.mjs eatsHtml).
  for (const f of ["assets/city.js", "build.mjs"]) assert(/<a href="https:\/\/overturemaps\.org\/"[^>]*>Overture Maps<\/a>/.test(await readFile(f, "utf8")), `${f}: Overture attribution missing from the top-3 list`);
});

await test("A new city gets its places without being asked: the loader can load only cities that have none, and the workflow runs that daily and after a merge that opens a city", async () => {
  // Atlanta opened on 19 Nov 2026 with nothing to pick in "top 3 restaurants" and an empty Guide: the catalogue only loaded monthly.
  const out = execFileSync("python3", ["-c", `
import sys, types, json, importlib.util
for m in ("duckdb", "psycopg"): sys.modules[m] = types.ModuleType(m)
spec = importlib.util.spec_from_file_location("pc", "scripts/places_catalog.py"); pc = importlib.util.module_from_spec(spec); spec.loader.exec_module(pc)
C = [dict(id="1", slug="miami"), dict(id="2", slug="atlanta"), dict(id="3", slug="tulsa")]
s = lambda cs: [c["slug"] for c in cs]
print(json.dumps(dict(missing=s(pc.cities_to_load(C, "--missing", {"1"})), none_missing=s(pc.cities_to_load(C, "--missing", {"1", "2", "3"})),
  everything=s(pc.cities_to_load(C, None, {"1"})), one=s(pc.cities_to_load(C, "atlanta", {"1", "2"})), unknown=s(pc.cities_to_load(C, "nowhere", set())))))
`]).toString();
  const r = JSON.parse(out);
  assert(JSON.stringify(r.missing) === '["atlanta","tulsa"]', `--missing should pick the cities with no places, got ${r.missing}`);
  assert(r.none_missing.length === 0, "--missing with every city loaded should pick nothing");
  assert(r.everything.length === 3 && JSON.stringify(r.one) === '["atlanta"]' && r.unknown.length === 0, "no argument loads every city; a slug loads that city only");
  const loader = await readFile("scripts/places_catalog.py", "utf8");
  assert(loader.indexOf("cities_to_load(cities_all, only, have)") < loader.indexOf("release = latest_release()"), "the loader should decide which cities to load before it reaches for Overture, so the daily run is cheap when nothing is missing");
  const wf = await readFile(".github/workflows/places-catalog.yml", "utf8");
  assert((wf.match(/- cron:/g) || []).length === 2 && /cron: "\d+ \d+ \* \* \*"/.test(wf), "places-catalog.yml needs a daily run besides the monthly one");
  assert(/push:\s*\n\s*branches: \[main\]\s*\n\s*paths:[\s\S]*assets\/og\/cards\.json/.test(wf), "places-catalog.yml should run when a merge opens a city (its share cards change)");
  assert(/'--missing'/.test(wf) && /github\.event_name == 'push'/.test(wf) && /python3 scripts\/places_catalog\.py "\$ONLY"/.test(wf), "merges and the daily run must load only cities with no places");
});

await test("Catalogue city limits: islands keep only their own localities (Miami Beach, Key West + Stock Island), Miami claims its barrier-island towns, metro cities take the nearest, nothing outside the US", async () => {
  const limits = JSON.parse(await readFile("data/city-localities.json", "utf8"));
  const slugs = new Set(cities.map(c => c.slug));
  for (const [slug, rule] of Object.entries(limits)) {
    if (slug.startsWith("_")) continue;
    assert(slugs.has(slug), `data/city-localities.json: "${slug}" is not a city on the site`);
    assert(rule && typeof rule === "object" && Object.keys(rule).every(k => k === "only" || k === "also" || k === "exclude") && Object.values(rule).every(v => Array.isArray(v) && v.length && v.every(x => typeof x === "string" && x.trim())),
      `data/city-localities.json: "${slug}" needs non-empty "only", "also" and/or "exclude" lists of locality names`);
  }
  assert(limits["miami-beach"] && limits["miami-beach"].only.includes("Miami Beach"), "Miami Beach must be an island-only city");
  assert(limits["san-francisco"] && limits["san-francisco"].only.includes("San Francisco") && limits["seattle"] && limits["seattle"].only.includes("Seattle"), "San Francisco and Seattle keep to the city (Oakland, Bellevue are their own places)");
  assert(limits["tampa"] && limits["tampa"].exclude.some(x => /St\.? Petersburg/.test(x)) && limits["sarasota"] && limits["sarasota"].exclude.includes("Bradenton"), "Tampa and Sarasota must keep the destinations across the bay out");
  assert(limits["key-west"] && limits["key-west"].only.includes("Key West") && limits["key-west"].only.includes("Stock Island"), "Key West must keep Stock Island with it");
  for (const b of ["New York", "Brooklyn", "Bronx", "Staten Island", "Astoria", "Flushing", "Jamaica", "Long Island City", "Far Rockaway"]) assert(limits["new-york"] && limits["new-york"].only.includes(b), `New York must cover the five boroughs, including Queens' postal names (${b})`);
  // The loader's assignment, run on real coordinates with a stub for the database libraries.
  const out = execFileSync("python3", ["-c", `
import sys, types, json, importlib.util
for m in ("duckdb", "psycopg"): sys.modules[m] = types.ModuleType(m)
spec = importlib.util.spec_from_file_location("pc", "scripts/places_catalog.py"); pc = importlib.util.module_from_spec(spec); spec.loader.exec_module(pc)
limits = pc.load_limits("data/city-localities.json")
C = [dict(id="mb", slug="miami-beach", name="Miami Beach", lat=25.7907, lng=-80.1300), dict(id="mia", slug="miami", name="Miami", lat=25.7617, lng=-80.1918),
     dict(id="ftl", slug="fort-lauderdale", name="Fort Lauderdale", lat=26.1224, lng=-80.1373), dict(id="kw", slug="key-west", name="Key West", lat=24.5551, lng=-81.7800),
     dict(id="sd", slug="san-diego", name="San Diego", lat=32.7157, lng=-117.1611), dict(id="nyc", slug="new-york", name="New York", lat=40.7128, lng=-74.0060),
     dict(id="sf", slug="san-francisco", name="San Francisco", lat=37.7749, lng=-122.4194), dict(id="sea", slug="seattle", name="Seattle", lat=47.6062, lng=-122.3321),
     dict(id="tpa", slug="tampa", name="Tampa", lat=27.9506, lng=-82.4572), dict(id="srq", slug="sarasota", name="Sarasota", lat=27.3364, lng=-82.5307)]
def a(lat, lng, loc, country="US"):
    c = pc.assign_city(C, limits, lat, lng, loc, country); return c and c["id"]
print(json.dumps({
  "south_beach": a(25.7826, -80.1341, "Miami Beach"),
  "aventura": a(25.9565, -80.1392, "Aventura"),
  "sunny_isles": a(25.9507, -80.1226, "Sunny Isles Beach"),
  "north_miami": a(25.8901, -80.1868, "North Miami"),
  "hollywood": a(26.0112, -80.1495, "Hollywood"),
  "wynwood": a(25.8010, -80.1994, "Miami"),
  "no_address_on_island": a(25.8000, -80.1300, None),
  "stock_island": a(24.5672, -81.7384, "Stock Island"),
  "key_west": a(24.5560, -81.8010, "Key West"),
  "big_pine": a(24.6697, -81.3540, "Big Pine Key"),
  "tijuana": a(32.5149, -117.0382, "Tijuana", "MX"),
  "chula_vista": a(32.6401, -117.0842, "Chula Vista"),
  "astoria": a(40.7644, -73.9235, "Astoria"), "brooklyn_caps": a(40.6782, -73.9442, "BROOKLYN"), "st_albans": a(40.6895, -73.7644, "Saint Albans"),
  "jersey_city": a(40.7178, -74.0431, "Jersey City"), "hoboken": a(40.7440, -74.0324, "Hoboken"), "yonkers": a(40.9312, -73.8988, "Yonkers"), "great_neck": a(40.7868, -73.7279, "Great Neck"),
  "mission": a(37.7599, -122.4148, "San Francisco"), "oakland": a(37.8044, -122.2712, "Oakland"), "berkeley": a(37.8716, -122.2727, "Berkeley"),
  "capitol_hill": a(47.6253, -122.3222, "Seattle"), "bellevue": a(47.6101, -122.2015, "Bellevue"),
  "ybor": a(27.9600, -82.4370, "Tampa"), "brandon": a(27.9378, -82.2859, "Brandon"), "st_pete": a(27.7676, -82.6403, "St Petersburg"), "st_pete_dot": a(27.7700, -82.6400, "St. Petersburg"),
  "siesta": a(27.2673, -82.5465, "Sarasota"), "bradenton": a(27.4989, -82.5748, "Bradenton"),
  "boca_under_ftl": a(26.3400, -80.1000, "Boca Raton"), "north_dade_miami_addr": a(25.9600, -80.1700, "Miami"),
  "norm": [pc.norm_locality("St. Augustine"), pc.norm_locality("Lauderdale-by-the-Sea "), pc.norm_locality("Saint Albans")]
}))`]).toString();
  const r = JSON.parse(out);
  assert(r.south_beach === "mb", "a Miami Beach address belongs to Miami Beach");
  assert(r.aventura === "mia" && r.sunny_isles === "mia" && r.north_miami === "mia", `Aventura, Sunny Isles and North Miami go to Miami, not Miami Beach: ${JSON.stringify(r)}`);
  assert(r.hollywood === "ftl" && r.wynwood === "mia", "metro places still go to the nearest city");
  assert(r.no_address_on_island === "mia", "a place with no address never lands in an island-only city");
  assert(r.stock_island === "kw" && r.key_west === "kw" && r.big_pine === null, "Stock Island stays with Key West; Big Pine Key is out of range");
  assert(r.tijuana === null && r.chula_vista === "sd", "places outside the US are never loaded; US suburbs still are");
  assert(r.astoria === "nyc" && r.brooklyn_caps === "nyc" && r.st_albans === "nyc", `the five boroughs belong to New York whatever the spelling: ${JSON.stringify(r)}`);
  assert(r.jersey_city === null && r.hoboken === null && r.yonkers === null && r.great_neck === null, `New Jersey, Westchester and Nassau stay out of New York's catalogue: ${JSON.stringify(r)}`);
  assert(r.mission === "sf" && r.oakland === null && r.berkeley === null, `San Francisco keeps to the city; Oakland and Berkeley are their own: ${JSON.stringify(r)}`);
  assert(r.capitol_hill === "sea" && r.bellevue === null, "Seattle keeps to the city; Bellevue stays out");
  assert(r.ybor === "tpa" && r.brandon === "tpa" && r.st_pete === null && r.st_pete_dot === null, `Tampa keeps Brandon but not St. Petersburg (either spelling): ${JSON.stringify(r)}`);
  assert(r.siesta === "srq" && r.bradenton === null, "Sarasota keeps Siesta Key addresses, not Bradenton");
  assert(r.boca_under_ftl === null && r.north_dade_miami_addr === "mia", "Boca Raton never lands under Fort Lauderdale; a Miami-addressed place nearer Fort Lauderdale still goes to Miami");
  assert(r.norm.join("|") === "st augustine|lauderdale-by-the-sea|st albans", "locality names fold punctuation, spacing and Saint/St before matching");
  // The re-run must drop rows it no longer writes for a city (moved or gone), not just rows from another release.
  const loader = await readFile("scripts/places_catalog.py", "utf8");
  assert(/delete from public\.places_catalog where city_id = %s and \(release <> %s or updated_at < %s\)/.test(loader), "loader must delete catalogue rows the run did not touch");
  assert(/addresses\[1\]\.country as country/.test(loader) && /assign_city\(/.test(loader), "loader must read the address country and assign through assign_city");
});

await test("How-we-verify-locals page: exists, linked, describes the method without the exact thresholds", async () => {
  const h = await readFile("dist/how-we-verify-locals/index.html", "utf8");
  for (const t of ["Verified local", "unverified", "Founding local", "several different days", "VPN", "remove", "What we store", "privacy"])
    assert(h.includes(t), `verify page should mention "${t}"`);
  // The method is public; the numbers that would help someone game it are not.
  assert(!/\b(3|three|five|5) (separate |distinct |different )?days\b/i.test(h) && !/\b(21|14|28|30) days\b/.test(h) && !/\bthree weeks\b/i.test(h),
    "verify page must not state the exact day-count or span thresholds");
  assert(!/near_days|record_presence|asn\b|HOSTING_ASNS/i.test(h), "verify page must not leak implementation names");
  assert((await readFile("dist/sitemap.xml", "utf8")).includes("/how-we-verify-locals/"), "verify page missing from the sitemap");
  for (const f of ["dist/index.html", "dist/about/index.html", "dist/privacy/index.html", "dist/miami/index.html"])
    assert((await readFile(f, "utf8")).includes("/how-we-verify-locals/"), `${f} should link to the verify page`);
  // The badge tiers the scripts draw match the page.
  const v2 = await readFile("assets/v2.js", "utf8");
  assert(/function localBadge\(/.test(v2) && v2.includes("· unverified") && v2.includes(" ✓") && v2.includes("/how-we-verify-locals/"), "v2.js localBadge must draw the three tiers and link the page");
  assert(/select\("user_id,verified,revoked"\)/.test(v2) && !/select\("user_id,near,revoked"\)/.test(v2), "the feed must read verified/revoked, not the raw nearby flag");
  assert((await readFile("thread.html", "utf8")).includes("T2.localBadge("), "thread replies must use the shared badge");
  assert((await readFile("admin.html", "utf8")).includes('rpc("admin_local_checks"'), "admin page must read presence detail through the admin RPC");
});

await test("Secret key goes on the apikey header only (new sb_secret keys are rejected as Bearer)", async () => {
  for (const f of ["functions/api/locate.js", "functions/api/auth/tiktok/callback.js", "functions/api/auth/tiktok/start.js"]) {
    const src = await readFile(f, "utf8");
    assert(!/[Bb]earer[^\n]*SERVICE_ROLE_KEY/.test(src), `${f} sends the secret key as a Bearer token`);
  }
  const { transform } = await import("esbuild");
  const { code } = await transform(await readFile("functions/api/_supabase.js", "utf8"), { loader: "js", format: "esm" });
  const m = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  assert(!m.adminHeaders("sb_secret_x").authorization, "new secret keys must not be sent as Bearer");
  assert(m.adminHeaders("eyJ.legacy").authorization === "Bearer eyJ.legacy", "legacy keys keep working");
});

await test("Unknown pages are real 404s; old take links redirect to /t/<id>", async () => {
  assert(await exists("dist/404.html"), "dist/404.html missing (without it Cloudflare serves the home page for every bad URL)");
  const nf = await readFile("dist/404.html", "utf8");
  assert(/noindex/.test(nf), "404 page must be noindex");
  const t = await readFile("functions/t/[id].js", "utf8");
  assert(/status: 404/.test(t), "/t/<id> must return 404 for missing takes");
  const th = await readFile("functions/thread.js", "utf8");
  assert(/301/.test(th) && th.includes("/t/${id}"), "thread.html?id= should 301 to /t/<id>");
  const robots = await readFile("dist/robots.txt", "utf8");
  assert(!/Disallow: \/thread\.html/.test(robots), "robots.txt must not block thread.html (Google needs to see the redirect)");
});

await test("No page shows crawlers a fake link: script template links (href=\"${…}\") are hidden, and every inline script still parses", async () => {
  const { transform } = await import("esbuild");
  let hidden = 0;
  const seen = new Set();
  for (const f of pages) {
    const h = await readFile(f, "utf8");
    const bad = h.match(/(?<![.\w-])(?:href|src|action)=["'][^"'\s>]*\$\{[^>]{0,40}/);
    assert(!bad, `${f}: crawlers will fetch ${bad && bad[0]} as a page`);
    for (const [, attrs, code] of h.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g)) {
      if (/ld\+json/.test(attrs) || !code.trim() || seen.has(code)) continue;
      seen.add(code);
      hidden += (code.match(/(?:href|src|action)\\x3d["']/g) || []).length;
      await transform(code, { loader: "js" });
    }
  }
  assert(hidden > 10, `expected the page scripts' links to be hidden, found ${hidden}`);
});

await test("Every public page has the site footer with About, Privacy and Terms", async () => {
  assert(await exists("dist/about/index.html"), "about page missing");
  for (const f of pages) {
    if (/admin\.html$/.test(f)) continue;
    const h = await readFile(f, "utf8");
    assert((h.match(/class="site-foot"/g) || []).length === 1, `${f}: needs exactly one site footer`);
    for (const href of ["/about/", "/privacy/", "/terms/"]) assert(h.includes(`href="${href}"`), `${f}: footer missing ${href}`);
    assert(!/@miamitake\.com/i.test(h), `${f}: use a tripvibz.com address, not a Miami Take one`);
  }
});

await test("Home page search description: plain wording, not the old three-part line, and a length search results show whole", async () => {
  const h = await readFile("dist/index.html", "utf8");
  const desc = (h.match(/<meta name="description" content="([^"]*)"/) || [])[1];
  assert(desc, "home page has no meta description");
  assert(!/what to skip and when to come/i.test(desc), "home description still uses the old three-part line (rewritten Nov 2026)");
  assert(desc.length >= 50 && desc.length <= 160, `home description should be 50 to 160 characters (is ${desc.length})`);
  const org = (h.match(/"@type":"Organization"[^}]*"description":"([^"]*)"/) || [])[1];
  assert(!org || !/what to skip and when to come/i.test(org), "Organization description still uses the old three-part line");
});

await test("Migrations are named the way the Supabase GitHub integration expects", async () => {
  const files = (await readdir("supabase/migrations")).filter(f => f.endsWith(".sql"));
  const seen = new Set();
  for (const f of files) {
    assert(/^\d{14}_[a-z0-9_]+\.sql$/.test(f), `${f}: name it YYYYMMDDHHMMSS_name.sql (see supabase/migrations/README.md)`);
    const v = f.slice(0, 14);
    assert(!seen.has(v), `${f}: two migrations share version ${v}`);
    seen.add(v);
  }
  assert(files.length >= 23, "the 23 placeholders for already-applied migrations must stay");
});

await test("Stay22: TripVibz's own affiliate ID, never Miami Take's; campaign labels use underscores", async () => {
  const v2 = await readFile("assets/v2.js", "utf8");
  assert(/var STAY22_AID = "tripvibz";/.test(v2), "Stay22 ID should be tripvibz");
  for (const f of pages) assert(!/aid=miamitake|STAY22_AID = "miamitake"/i.test(await readFile(f, "utf8")), `${f}: Miami Take's Stay22 ID`);
  assert(/\.replace\(\/-\/g, "_"\)/.test(v2), "campaign labels must not contain hyphens (Stay22 splits on them)");
  for (const f of ["assets/city.js", "article.html"]) assert((await readFile(f, "utf8")).includes("stay22MapHtml"), `${f}: hotel map missing`);
});

await test("Going somewhere next?: suggests three live cities other than the one on screen, starts on a future Friday, refuses dates that make no sense, says the links are paid, and waits for a saved answer", async () => {
  const vm = await import("node:vm");
  const ctx = { window: {}, document: { getElementById: () => null }, Date, String, Array };
  vm.runInNewContext(await readFile("assets/next-trip.js", "utf8"), ctx);
  const N = ctx.window.TVNextTrip;
  const live = (await api("cities?select=slug,name,state")).filter(c => !REMOVED[c.slug]);
  for (const s of N.SUGGESTED) assert(live.some(c => c.slug === s.slug && c.name === s.name && c.state === s.state), `suggested city ${s.name}, ${s.state} (${s.slug}) isn't on the site under that name`);
  for (const slug of ["miami", ...N.SUGGESTED.map(s => s.slug)]) {
    const s = N.suggestions(slug);
    assert(s.length === 3 && !s.some(c => c.slug === slug), `${slug}: expected three other cities, got ${s.map(c => c.slug)}`);
    const h = N.blockHtml(slug);
    assert((h.match(/data-nx="/g) || []).length === 3 && /All cities/.test(h) && /Paid links: TripVibz may earn a commission when you book\./.test(h) && !/<a /.test(h), `${slug}: block markup: ${h}`);
  }
  // Friday to Monday, three to four weeks out, across a year end and a clock change.
  for (const [y, m, d, want] of [[2027, 0, 12, "2027-02-05 2027-02-08"], [2026, 11, 28, "2027-01-22 2027-01-25"], [2027, 1, 19, "2027-03-12 2027-03-15"]]) {
    const got = N.startDates(new Date(y, m, d, 23, 30));
    assert(`${got.checkin} ${got.checkout}` === want, `dates from ${y}-${m + 1}-${d}: ${got.checkin} to ${got.checkout}, expected ${want}`);
  }
  const clean = (a, b) => { const r = N.cleanDates({ checkin: a, checkout: b }, "2027-01-12"); return r && `${r.checkin} ${r.checkout}`; };
  assert(clean("2027-02-05", "2027-02-08") === "2027-02-05 2027-02-08" && clean("2027-02-28", "2027-02-20") === "2027-02-28 2027-03-01" && clean("2027-02-05", "") === "2027-02-05 2027-02-06", "check-out moves to the night after check-in when it isn't later");
  assert(clean("2027-01-11", "2027-01-13") === null && clean("", "2027-02-08") === null, "a past or missing check-in is refused");
  // Only the question page loads it, and only a vote that saved announces itself.
  const withIt = [];
  for (const f of pages) if (/\/assets\/next-trip\.js/.test(await readFile(f, "utf8"))) withIt.push(f);
  assert(withIt.length >= cities.length && withIt.every(f => /(^|\/)add(\/index)?\.html$/.test(f)), `next-trip.js belongs on question pages only: ${withIt.filter(f => !/(^|\/)add(\/index)?\.html$/.test(f)).slice(0, 3)}`);
  const v2 = await readFile("assets/v2.js", "utf8"), ans = v2.slice(v2.indexOf("async function answer("), v2.indexOf("function qOptionsHtml("));
  assert(ans.indexOf("tv:answered") > ans.indexOf("if (r.error)"), "the answer must be saved before the page hears about it");
});

await test("Old UI is gone (no Cosign / Add to this article)", async () => {
  for (const f of pages) {
    const h = await readFile(f, "utf8");
    assert(!/Cosign|Add to this article|Add my take|Back to feed|Start in South Florida/.test(h), `${f} still has old UI text`);
  }
});

await test("Structured data: theme pages link each take; take pages carry DiscussionForumPosting", async () => {
  const fn = await readFile("functions/t/[id].js", "utf8");
  assert(/"DiscussionForumPosting"/.test(fn) && /interactionStatistic/.test(fn), "take page schema missing");
  assert(/main#root/.test(fn), "take text not pre-rendered for crawlers");
  const b = await readFile("build.mjs", "utf8");
  assert(/url: `\$\{SITE\}\/t\/\$\{t\.id\}`/.test(b), "ItemList items need take URLs");
  assert(!/thread\.html\?id=/.test(b), "crawlable links should use /t/<id>");
});

await test("City pages: editors' intro is labeled, never a take; index rule = intro or 3+ takes; nearby links", async () => {
  const intros = JSON.parse(await readFile("data/editorial/intros.json", "utf8"));
  const posts = await api("posts?select=city_id");
  const sm = await readFile("dist/sitemap.xml", "utf8");
  const descs = new Set();
  for (const c of cities) {
    const html = await readFile(join("dist", c.slug, "index.html"), "utf8");
    const n = posts.filter(p => p.city_id === c.id).length;
    const hasIntro = n < 3 && typeof intros[c.slug] === "string";
    if (hasIntro) {
      assert(html.includes('id="tv-editors"') && html.includes("From the TripVibz editors"), `${c.slug}: intro box missing or unlabeled`);
      assert(html.includes("Written by TripVibz, not by locals"), `${c.slug}: intro must say it is not from locals`);
      // Shown as short points under the takes, with every word of the intro still on the page.
      const box = (html.match(/<section class="editors"[\s\S]*?<\/section>/) || [""])[0];
      const points = [...box.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(m => m[1]);
      assert(points.length >= 2 && points.length <= 5, `${c.slug}: intro should be 2 to 5 short points, got ${points.length}`);
      const plain = t => t.replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();   // &amp; last, so nothing is unescaped twice
      assert(plain(points.join(" ")) === plain(intros[c.slug]), `${c.slug}: splitting the intro into points changed its words`);
      assert(/<h2 class="editors-h"[^>]*>Good to know about /.test(box), `${c.slug}: intro box needs its heading`);
      assert(html.indexOf('class="feed"') < html.indexOf('id="tv-editors"'), `${c.slug}: intro box goes under the takes, not above them`);
      assert(!/class="take"[^>]*>[^<]*From the TripVibz editors/.test(html), `${c.slug}: intro rendered as a take`);
    } else assert(!html.includes('id="tv-editors"'), `${c.slug}: intro shown on a city with 3+ takes`);
    const indexable = hasIntro || n >= 3;
    assert(/name="robots" content="noindex/.test(html) === !indexable, `${c.slug}: robots tag doesn't match the intro-or-3-takes rule`);
    assert(sm.includes(`/${c.slug}/</loc>`) === indexable, `${c.slug}: sitemap doesn't match the index rule`);
    assert((html.match(/id="tv-nearby"[\s\S]*?<\/nav>/) || [""])[0].split("<a ").length - 1 >= 3, `${c.slug}: fewer than 3 nearby-city links`);
    const d = (html.match(/<meta name="description" content="([^"]*)"/) || [])[1];
    if (indexable) { assert(d && !descs.has(d), `${c.slug}: description missing or duplicated`); descs.add(d); }
  }
  const city = (await readFile("city.html", "utf8")) + (await readFile("assets/city.js", "utf8"));
  assert(city.includes('keep("tv-editors")') && city.includes("EDITORS_HTML"), "city.html must keep the editors' intro after hydration");
});

await test("Sitemap and robots point at www", async () => {
  const sm = await readFile("dist/sitemap.xml", "utf8"), rb = await readFile("dist/robots.txt", "utf8");
  assert(sm.includes("https://www.tripvibz.com/"), "sitemap not on www");
  assert(rb.includes("Sitemap: https://www.tripvibz.com/sitemap.xml"), "robots sitemap line wrong");
});

await test("Logo files present (favicon, app icons, manifest)", async () => {
  for (const p of ["favicon.ico", "site.webmanifest", "assets/brand/favicon.svg", "assets/brand/apple-touch-icon.png",
    "assets/brand/icon-192.png", "assets/brand/icon-512.png", "assets/brand/logo.svg"])
    assert(await exists(join("dist", p)), `dist/${p} missing`);
});

await test("Installable (PWA): manifest, service worker with a build id and an existing shell, offline page, home-screen tags, pwa.js on every page", async () => {
  const m = JSON.parse(await readFile("dist/site.webmanifest", "utf8"));
  assert(m.id === "/" && m.scope === "/" && /^\//.test(m.start_url) && m.display === "standalone", "manifest needs id, scope, start_url and display=standalone");
  assert(m.name && m.short_name && m.theme_color && m.background_color, "manifest needs name, short_name, theme_color, background_color");
  for (const size of ["192x192", "512x512"]) assert(m.icons.some(i => i.sizes === size && !i.purpose), `manifest needs a ${size} any-purpose icon`);
  assert(m.icons.some(i => i.purpose === "maskable" && /maskable/.test(i.src)), "manifest needs a dedicated maskable icon (the full-bleed one gets cropped)");
  for (const i of m.icons) assert(await exists(join("dist", i.src)), `manifest icon ${i.src} missing from dist`);
  const sw = await readFile("dist/sw.js", "utf8");
  const build = (sw.match(/BUILD="([^"]+)"/) || [])[1];
  assert(build && build !== "__BUILD__", "sw.js must carry the build id (lib/sw.js __BUILD__ was not filled in)");
  const shell = JSON.parse((sw.match(/SHELL=(\[[^\]]*\])/) || [])[1] || "null");
  assert(Array.isArray(shell) && shell.includes("/") && shell.includes("/offline/") && shell.some(u => /\/assets\/tv\.js\?v=/.test(u)) && shell.some(u => /\/assets\/fonts\//.test(u)),
    "sw.js shell must precache the home page, the offline page, the versioned scripts and the fonts");
  for (const u of shell) {
    const file = u === "/" ? "index.html" : u.replace(/\?.*$/, "").replace(/\/$/, "/index.html").replace(/^\//, "");
    assert(await exists(join("dist", file)), `sw.js precaches ${u} but dist/${file} does not exist (install would fail)`);
  }
  const swSrc = await readFile("lib/sw.js", "utf8");   // the minifier rewrites the conditions, so read the intent from the source
  assert(/url\.origin !== self\.location\.origin\) return;/.test(swSrc), "lib/sw.js must leave cross-origin requests (Supabase, analytics) alone");
  assert(/url\.pathname\.startsWith\("\/api\/"\)\) return;/.test(swSrc), "lib/sw.js must leave /api/* alone");
  assert(/req\.method !== "GET"\) return;/.test(swSrc), "lib/sw.js must only ever handle GET");
  assert(/\/sw\.js\n\s+! Cache-Control\n\s+Cache-Control: no-cache/.test(await readFile("dist/_headers", "utf8")), "_headers must serve /sw.js with no-cache so deploys reach installed copies");
  const off = await readFile("dist/offline/index.html", "utf8");
  assert(/noindex/.test(off) && /You're offline/.test(off), "offline page must be noindex and say so");
  assert(!(await readFile("dist/sitemap.xml", "utf8")).includes("/offline/"), "offline page must not be in the sitemap");
  const pages = (await files("dist", p => p.endsWith(".html"))).filter(p => !/\/admin\.html$/.test(p));
  for (const f of pages) {
    const h = await readFile(f, "utf8");
    assert(/<script src="\/assets\/pwa\.js\?v=[0-9a-f]+" defer><\/script>/.test(h), `${f}: pwa.js missing`);
    if (h.includes('rel="manifest"')) assert(/apple-mobile-web-app-title/.test(h) && /mobile-web-app-capable/.test(h), `${f}: home-screen metas missing`);
  }
  assert((await readFile("dist/index.html", "utf8")).includes('rel="manifest" href="/site.webmanifest"'), "home page must link the manifest");
});

await test("Worst-times pages answer the search: titled for weather-by-month searches, best/avoid months in the description, summary above the takes; 'by locals' only with takes", async () => {
  const titles = new Set();
  for (const c of cities) {
    const h = await readFile(`dist/${c.slug}/worst-times-to-visit/index.html`, "utf8");
    const title = (h.match(/<title>([^<]*)<\/title>/) || [])[1] || "";
    const desc = (h.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
    assert(!titles.has(title), `${c.slug}: duplicate title ${title}`); titles.add(title);
    if (h.includes('id="tv-climate"')) assert(/^.+ weather by month: best (&amp;|&) worst time to visit \(\d{4}\)$/.test(title), `${c.slug}: title ${title}`);
    else if (h.includes('class="cal"')) assert(/^Worst time to visit .+: month-by-month guide \(\d{4}\)$/.test(title), `${c.slug}: title ${title}`);
    if (h.includes('class="cal"')) {
      assert(/^(Best months|Avoid):/.test(desc) && desc.length <= 170, `${c.slug}: description ${desc}`);
      assert(h.indexOf("cal-sum") > 0 && h.indexOf("cal-sum") < h.indexOf('class="chips"'), `${c.slug}: summary not above the takes`);
    }
  }
  for (const f of pages.filter(f => /\/(what-not-to-do|what-locals-do)\/index\.html$/.test(f))) {
    const h = await readFile(f, "utf8");
    if (/— by locals<\/title>/.test(h)) assert(/class="entry"/.test(h), `${f}: claims "by locals" with no takes`);
  }
});

await test("Worst-times pages carry NOAA's weather by month for every city: 12 rows matching data/climate/normals.json, sane values, labeled as NOAA averages", async () => {
  const N = JSON.parse(await readFile("data/climate/normals.json", "utf8")).cities;
  for (const c of cities) {
    const n = N[c.slug];
    assert(n, `${c.slug}: no NOAA normals in data/climate/normals.json (add the nearest NOAA station when a city is added)`);
    assert(Array.isArray(n.months) && n.months.length === 12, `${c.slug}: needs 12 months`);
    for (const [hi, lo, pr, days] of n.months) {
      assert(hi > lo && hi < 125 && lo > -30 && pr >= 0 && pr < 30 && (days == null || (days >= 0 && days <= 31)), `${c.slug}: implausible month ${[hi, lo, pr, days]}`);
    }
    const h = await readFile(`dist/${c.slug}/worst-times-to-visit/index.html`, "utf8");
    const sec = (h.match(/<section class="climate" id="tv-climate"[\s\S]*?<\/section>/) || [])[0] || "";
    assert(sec, `${c.slug}: weather table missing`);
    assert((sec.match(/<tr><th scope="row">/g) || []).length === 12, `${c.slug}: weather table should have 12 month rows`);
    assert(sec.includes(`<th scope="row">Jul</th><td>${n.months[6][0]}°</td><td>${n.months[6][1]}°</td>`), `${c.slug}: July row doesn't match the NOAA data`);
    assert(sec.includes("NOAA") && sec.includes("1991–2020") && sec.includes("Not a forecast"), `${c.slug}: weather table must say it is NOAA averages, not a forecast`);
    if (h.includes('class="cal"')) assert(h.indexOf('class="cal"') < h.indexOf('id="tv-climate"') && h.indexOf('id="tv-climate"') < h.indexOf('class="chips"'), `${c.slug}: weather table should sit between the calendar and the takes`);
  }
  for (const f of pages.filter(f => /\/(what-not-to-do|what-locals-do)\/index\.html$/.test(f)))
    assert(!(await readFile(f, "utf8")).includes('id="tv-climate"'), `${f}: weather table belongs on worst-times pages only`);
});

await test("Worst-times pages link to nearby cities' weather pages: up to 4, each an existing, indexable worst-times page with NOAA data, never the page itself", async () => {
  const N = JSON.parse(await readFile("data/climate/normals.json", "utf8")).cities;
  for (const c of cities) {
    const h = await readFile(`dist/${c.slug}/worst-times-to-visit/index.html`, "utf8");
    const nav = (h.match(/<nav class="nearby" id="tv-nearby-weather"[\s\S]*?<\/nav>/) || [])[0] || "";
    assert(nav, `${c.slug}: no "Weather by month nearby" links`);
    const hrefs = [...nav.matchAll(/href="\/([a-z-]+)\/worst-times-to-visit\/"/g)].map(m => m[1]);
    assert(hrefs.length >= 1 && hrefs.length <= 4, `${c.slug}: expected 1-4 nearby weather links, got ${hrefs.length}`);
    assert(new Set(hrefs).size === hrefs.length && !hrefs.includes(c.slug), `${c.slug}: duplicate or self link in nearby weather`);
    for (const s of hrefs) {
      assert(N[s], `${c.slug}: links to ${s}, which has no NOAA data`);
      const t = await readFile(`dist/${s}/worst-times-to-visit/index.html`, "utf8");
      assert(!/name="robots" content="[^"]*noindex/.test(t), `${c.slug}: links to ${s}'s weather page, which is noindex`);
      const hi = N[s].months.map(m => m[0]);
      assert(nav.includes(`highs ${Math.min(...hi)}–${Math.max(...hi)}°F`), `${c.slug}: ${s} label doesn't match NOAA highs`);
    }
    assert(h.indexOf('id="tv-nearby-weather"') > h.indexOf('id="tv-climate"'), `${c.slug}: nearby weather links belong below the weather table`);
  }
  for (const f of pages.filter(f => /\/(what-not-to-do|what-locals-do)\/index\.html$/.test(f)))
    assert(!(await readFile(f, "utf8")).includes('id="tv-nearby-weather"'), `${f}: nearby weather links belong on worst-times pages only`);
});

await test("Search titles carry the planning year: this year, or next year from Dec 15", async () => {
  const now = new Date();
  const want = now.getFullYear() + (now.getMonth() === 11 && now.getDate() >= 15 ? 1 : 0);
  let n = 0;
  for (const f of pages.filter(f => /\/(worst-times-to-visit|what-not-to-do|what-locals-do)\/index\.html$/.test(f))) {
    const title = ((await readFile(f, "utf8")).match(/<title>([^<]*)<\/title>/) || [])[1] || "";
    const y = (title.match(/\((\d{4})\)/) || [])[1];
    if (!y) continue;
    n++;
    assert(+y === want, `${f}: title says ${y}, expected ${want}: ${title}`);
  }
  assert(n > 20, `expected dated topic-page titles, found ${n}`);
});

await test("Daily rebuild: the workflow posts to the Pages deploy hook only when the secret is set, read-only, no other secrets", async () => {
  const y = await readFile(".github/workflows/daily-rebuild.yml", "utf8");
  assert(/schedule:\s*\n\s*- cron: "[^"]+"/.test(y), "daily-rebuild.yml needs a daily schedule");
  assert(/permissions:\s*\n\s*contents: read/.test(y), "daily-rebuild.yml must be read-only");
  const secrets = [...y.matchAll(/secrets\.(\w+)/g)].map(m => m[1]);
  assert(secrets.length === 1 && secrets[0] === "CF_PAGES_DEPLOY_HOOK", `daily-rebuild.yml should use only CF_PAGES_DEPLOY_HOOK, found ${secrets.join(", ")}`);
  assert(/if: env\.HOOK != ''/.test(y) && /if: env\.HOOK == ''/.test(y), "daily-rebuild.yml must skip cleanly until the hook secret exists");
  assert(/--max-time \d+/.test(y), "the deploy-hook call needs a time limit");
});

await test("Schema snapshot says which migrations it contains, so a test database can be rebuilt from it (tests/db/start.mjs)", async () => {
  const head = (await readFile("supabase/schema.sql", "utf8")).split("\n").slice(0, 6).join("\n");
  const through = (head.match(/^-- Includes migrations through (\d{14})\b/m) || [])[1];
  assert(through, "supabase/schema.sql needs a '-- Includes migrations through <version>' line in its header (the schema-snapshot workflow writes it)");
  const versions = (await readdir("supabase/migrations")).filter(f => /^\d{14}_/.test(f)).map(f => f.slice(0, 14));
  assert(versions.includes(through), `supabase/schema.sql says it includes migrations through ${through}, which is not a file in supabase/migrations/`);
  assert((await readFile(".github/workflows/schema-snapshot.yml", "utf8")).includes("Includes migrations through $THROUGH"), "the schema-snapshot workflow must keep writing the 'Includes migrations through' line");
});

await test("Cover page during database updates: page loads get a 503 cover while the switch is on; APIs, assets, admin and ?preview=live never do; fails open; /assets/* skips Functions", async () => {
  const mw = await import("../functions/_middleware.js");
  const NOW = Date.parse("2026-11-05T22:00:00Z");
  const sw = row => async () => new Response(JSON.stringify(row ? [row] : []), { status: 200 });
  const req = (path, accept = "text/html,application/xhtml+xml", extra = {}) =>
    new Request("https://www.tripvibz.com" + path, { headers: { accept, ...(extra.cookie ? { cookie: extra.cookie } : {}) }, method: extra.method || "GET" });
  const real = () => new Response("real site", { status: 200, headers: { "content-type": "text/html" } });
  const run = async (request, row, opts = {}) => { mw._resetCache(); return mw.onRequest({ request, next: async () => real() }, { now: NOW, fetchImpl: opts.fetchImpl || sw(row) }); };
  const on = { maintenance: true, until: new Date(NOW + 10 * 60000).toISOString() };

  let r = await run(req("/miami/"), on);
  assert(r.status === 503 && r.headers.get("retry-after") === "300" && r.headers.get("cache-control") === "no-store", "a page load should get the 503 cover with Retry-After");
  const html = await r.text();
  assert(/Back in a few minutes/.test(html) && /http-equiv="refresh"/.test(html) && !/<script/i.test(html), "cover page: wording, self-refresh, no scripts (CSP)");
  assert(r.headers.get("content-security-policy"), "cover page must carry the security headers");
  assert((await run(req("/miami/", "text/html", { method: "HEAD" }), on)).status === 503, "HEAD gets the cover too");

  for (const [path, why, accept] of [["/api/health", "the API", "application/json"], ["/api/health", "the API, even asked for HTML", "text/html"], ["/admin.html", "the admin page", "text/html"],
      ["/assets/v2.js", "assets", "*/*"], ["/sw.js", "the service worker", "*/*"], ["/miami/", "fetch() calls that don't ask for HTML", "application/json"]])
    assert((await run(req(path, accept), on)).status === 200, `${why} must never get the cover`);
  assert((await run(new Request("https://www.tripvibz.com/miami/", { method: "POST", headers: { accept: "text/html" } }), on)).status === 200, "only GET/HEAD are covered");
  const passed = await run(req("/miami/"), { maintenance: false });
  assert(passed.headers.get("content-security-policy") && passed.headers.get("strict-transport-security"), "pages passed through keep the security headers (CSP, HSTS)");

  r = await run(req("/miami/?preview=live"), on);
  assert(r.status === 200 && /tv_live=1/.test(r.headers.get("set-cookie") || ""), "?preview=live shows the real site and sets the one-hour cookie");
  assert((await run(req("/miami/", "text/html", { cookie: "a=b; tv_live=1" }), on)).status === 200, "the preview cookie shows the real site");

  assert((await run(req("/miami/"), { maintenance: false, until: null })).status === 200, "switch off: real site");
  assert((await run(req("/miami/"), { maintenance: true, until: new Date(NOW - 1000).toISOString() })).status === 200, "past its end time: real site, even if the switch was left on");
  assert((await run(req("/miami/"), { maintenance: true, until: null })).status === 503, "on with no end time (manual): covered");
  assert((await run(req("/miami/"), null)).status === 200, "no row: real site");
  assert((await run(req("/miami/"), on, { fetchImpl: async () => new Response("relation does not exist", { status: 404 }) })).status === 200, "table missing: real site");
  assert((await run(req("/miami/"), on, { fetchImpl: async () => { throw new Error("network"); } })).status === 200, "Supabase unreachable: real site (fails open)");

  const routes = JSON.parse(await readFile("dist/_routes.json", "utf8"));
  assert(routes.version === 1 && routes.include.join() === "/*" && routes.exclude.join() === "/assets/*", "dist/_routes.json: Functions on every page, never on /assets/*");
  const mig = await readFile("supabase/migrations/20261105190000_site_status.sql", "utf8");
  assert(/grant select \(id, maintenance, until\) on public\.site_status to anon, authenticated;/.test(mig) && !/grant (insert|update|delete|all)[^;]*to anon/i.test(mig), "site_status: public read only, nobody writes it through the API");
  const wf = await readFile(".github/workflows/maintenance-cover.yml", "utf8");
  assert(/paths: \["supabase\/migrations\/\*\*"\]/.test(wf) && /if: always\(\) && env\.ACTION != 'on'/.test(wf), "workflow: runs on migration merges only and always switches the cover off");
});

await test("Vibes: the list in assets/v2.js matches the migration; recommendations only; tags can't be edited or spoofed; vibe pages indexed from 3 entries", async () => {
  const mig = await readFile("supabase/migrations/20261105200000_vibes.sql", "utf8");
  const seed = [...mig.matchAll(/\('([a-z-]+)',\s*'([^']+)',\s*'(who|mood)',\s*\d+,\s*(true|false),\s*(true|false)\)/g)]
    .map(m => [m[1], m[2], m[3], m[4] === "true", m[5] === "true"].join("|"));
  const v2 = await readFile("assets/v2.js", "utf8");
  const list = [...v2.matchAll(/\{ slug: "([a-z-]+)",\s*label: "([^"]+)",\s*kind: "(who|mood)",\s*takes: (true|false),\s*rests: (true|false) \}/g)]
    .map(m => [m[1], m[2], m[3], m[4] === "true", m[5] === "true"].join("|"));
  assert(seed.length === 12 && seed.join() === list.join(), `vibe list differs between the migration and assets/v2.js:\n${seed.join("\n")}\nvs\n${list.join("\n")}`);
  assert(/var VIBE_KINDS = \{ hidden_gem: 1, take: 1 \}/.test(v2), "only 'Do this' and 'It depends' takes may carry a vibe (client)");
  assert(/t not in \('hidden_gem', 'take'\)/.test(mig), "only 'Do this' and 'It depends' takes may carry a vibe (database)");
  assert(/VIBE_TWO_MAX/.test(mig) && /n >= 40 then raise exception 'RATE_LIMITED'/.test(mig), "two vibes per person per item and a daily cap");
  assert(/new\.city_id := c;/.test(mig), "city_id must come from the tagged item");
  assert(/grant insert \(user_id, vibe, post_id, restaurant_id\), delete on public\.vibe_tags to authenticated;/.test(mig) && !/grant[^;]*update[^;]*vibe_tags/i.test(mig), "tags: insert own columns and delete only, never update");
  assert(/with check \(auth\.uid\(\) = user_id\)/.test(mig), "a tag must carry the tagger's own id");
  const built = await readFile("build.mjs", "utf8");
  assert(/const VIBE_PAGE_INDEX_MIN = 3;/.test(built), "vibe pages go into Google at 3 entries");
  const sitemap = await readFile("dist/sitemap.xml", "utf8");
  const slugs = list.map(x => x.split("|")[0]);
  let pagesSeen = 0;
  for (const c of cities) for (const v of slugs) {
    const f = join("dist", c.slug, v, "index.html");
    if (!(await exists(f))) { assert(!sitemap.includes(`/${c.slug}/${v}/`), `${c.slug}/${v}: in the sitemap with no page`); continue; }
    pagesSeen++;
    const h = await readFile(f, "utf8");
    const n = (h.match(/<li[ >]/g) || []).length;
    assert(n >= 1, `${c.slug}/${v}: empty vibe page`);
    const noindex = /<meta name="robots" content="noindex/.test(h);
    assert(noindex === (n < 3), `${c.slug}/${v}: ${n} entries but noindex=${noindex}`);
    assert(sitemap.includes(`/${c.slug}/${v}/`) === !noindex, `${c.slug}/${v}: sitemap and robots disagree`);
    assert(h.includes(`href="/${c.slug}/${v}/"`) || (await readFile(join("dist", c.slug, "index.html"), "utf8")).includes(`href="/${c.slug}/${v}/"`), `${c.slug}/${v}: not linked from the city page`);
  }
  console.log(`      (${pagesSeen} vibe pages checked)`);
});

await test("Launch: no empty counters — home stats hidden under 5 contributors, no '0 true · 0 nope' on built cards or /t/ pages", async () => {
  const MIN = 5;
  const authors = new Set((await api("posts?select=author_id")).map(p => p.author_id).filter(Boolean)).size;
  const h = await readFile("dist/index.html", "utf8");
  // Built counters only (a number in <b>); the page script's own template also contains '<div class="stat"><b>${v}'.
  const stats = [...h.matchAll(/<div class="stat"( hidden)?><b>\d+<\/b>/g)];
  assert(stats.length === 3, `home page should carry 3 counters, found ${stats.length}`);
  const hidden = stats.filter(m => m[1]).length;
  if (authors < MIN) assert(hidden === 3, `${authors} contributor(s): the home counters must be written hidden`);
  else assert(hidden === 0, `${authors} contributors: the home counters should show`);
  assert(/\.stats:has\(>\s*\.stat\[hidden\]\)\s*\{\s*display:\s*none/.test(h), "home page CSS must hide the row when the counters are hidden");
  const bad = [];
  for (const f of pages) if (/>0 true · 0 nope</.test(await readFile(f, "utf8"))) bad.push(f);
  assert(!bad.length, `"0 true · 0 nope" is pre-rendered on: ${bad.slice(0, 5).join(", ")}`);
  const fn = await readFile("functions/t/[id].js", "utf8");
  assert(/post\.ups \+ post\.downs \? ` · \$\{post\.ups\} true/.test(fn), "/t/<id> must show the true/nope tally only once a take has a vote");
  const v2 = await readFile("assets/v2.js", "utf8");
  assert(v2.includes('"True" + (p.ups ? " · " + p.ups : "")') && v2.includes('"Nope" + (p.downs ? " · " + p.downs : "")'), "vote buttons must drop the count at zero");
  assert(v2.includes(': "Reply")'), "a take with no replies links \"Reply\", not \"0 replies\"");
});

await test("Home page: cities with takes come first in the grid; counters say '1 contributor', not '1 contributors'", async () => {
  const h = await readFile("dist/index.html", "utf8");
  const grid = h.slice(h.indexOf('id="needs"'));
  const counts = [...grid.matchAll(/<a class="need"[^>]*data-slug="([^"]+)"[\s\S]*?<span class="n[^"]*">([^<]*)<\/span>/g)].map(m => [m[1], /^(\d+) take/.test(m[2]) ? Number(m[2].match(/^\d+/)[0]) : 0]);
  assert(counts.length === cities.length, `grid shows ${counts.length} of ${cities.length} cities`);
  for (let i = 1; i < counts.length; i++) assert(counts[i - 1][1] >= counts[i][1], `grid order: ${counts[i - 1][0]} (${counts[i - 1][1]}) before ${counts[i][0]} (${counts[i][1]})`);
  for (const [, n, label] of h.matchAll(/<div class="stat"><b>(\d+)<\/b><span>([^<]+)<\/span>/g))
    assert((n === "1") === !/s( open)?$/.test(label) || label === "cities open" && n !== "1", `counter "${n} ${label}"`);
  const page = await readFile("index.html", "utf8");
  assert(/sort\(\(a,b\)=>\(COUNTS\[b\.id\]\|\|0\)-\(COUNTS\[a\.id\]\|\|0\)/.test(page) && /STAT_LABELS/.test(page), "page script: same order as the build, labels follow the numbers");
});

await test("New code comes with tests: the tests-included rule (scripts/tests-included.mjs) on real pull requests", async () => {
  const { check, LABEL } = await import("../scripts/tests-included.mjs");
  const ok = (files, labels) => check(files, labels).ok;
  // Pass: code with a test (#70, #75), no code at all (#76, dependency bumps, robot PRs, wording pages, styles).
  assert(ok(["build.mjs", "tests/static.mjs"]), "#70: build change with a static test");
  assert(ok(["build.mjs", "index.html", "functions/_inline-hashes.js", "tests/static.mjs"]), "#75: home page with a test");
  assert(ok(["lighthouserc.json", "lighthouserc.mobile.json"]), "#76: test settings only");
  assert(ok(["package.json", "package-lock.json", ".github/workflows/tests.yml"]), "dependency bump");
  assert(ok(["supabase/schema.sql"]), "schema snapshot robot PR");
  assert(ok(["assets/og/tulsa.jpg", "data/editorial/intros.json"]), "city-request robot PR");
  assert(ok(["about/index.html", "privacy/index.html", "assets/v2.css"]), "wording pages and styles");
  // Fail: code with no test, or only the coverage table.
  assert(!ok(["functions/api/new.js"]), "a new function with no test");
  assert(!ok(["supabase/migrations/20261201000000_x.sql"]), "a migration with no test");
  assert(!ok(["assets/v2.js", "tests/README.md"]), "the coverage table alone is not a test");
  assert(!ok(["city.html", "assets/v2.css"]), "#74 (an app page) needed a test or the label");
  // The label is the way out, and only that label.
  assert(ok(["city.html", "assets/v2.css"], [LABEL]) && !ok(["city.html"], ["automated"]), `only the "${LABEL}" label skips the rule`);
  const wf = await readFile(".github/workflows/tests-required.yml", "utf8");
  assert(/types: \[opened, synchronize, reopened, labeled, unlabeled\]/.test(wf) && /node scripts\/tests-included\.mjs/.test(wf), "workflow re-runs on label changes and uses the same rule");
  const claude = await readFile("CLAUDE.md", "utf8");
  assert(/tests\/README\.md/.test(claude) && claude.includes(LABEL), "CLAUDE.md states the rule");
  assert(claude.includes("docs/ARCHITECTURE.md") && (await exists("docs/ARCHITECTURE.md")), "CLAUDE.md points to the architecture rules");
});

await test("City search (assets/search.js): states by name, nicknames, Saint/Fort, typos, ranking; /api/near returns only a rounded position and is never cached", async () => {
  const vm = await import("node:vm");
  const ctx = { window: {} }; vm.runInNewContext(await readFile("assets/search.js", "utf8"), ctx);
  const S = ctx.window.TVSearch;
  const C = [
    { slug: "fort-lauderdale", name: "Fort Lauderdale", state: "FL", take_count: 6, lat: 26.12, lng: -80.14 },
    { slug: "miami", name: "Miami", state: "FL", take_count: 4, lat: 25.76, lng: -80.19 },
    { slug: "miami-beach", name: "Miami Beach", state: "FL", take_count: 0 },
    { slug: "st-augustine", name: "St. Augustine", state: "FL", take_count: 0 },
    { slug: "charleston", name: "Charleston", state: "SC", take_count: 0, lat: 32.78, lng: -79.93 },
    { slug: "nashville", name: "Nashville", state: "TN", take_count: 0, lat: 36.16, lng: -86.78 },
    { slug: "memphis", name: "Memphis", state: "TN", take_count: 5, lat: 35.15, lng: -90.05 },
    { slug: "new-york", name: "New York", state: "NY", take_count: 0 },
    { slug: "savannah", name: "Savannah", state: "GA", take_count: 0, lat: 32.08, lng: -81.09 }
  ];
  const R = [{ slug: "philadelphia", name: "Philadelphia", state: "PA" }, { slug: "tulsa", name: "Tulsa", state: "OK" }];
  const first = q => { const r = S.search(q, C, R).results[0]; return r && r.item.slug; };
  for (const [q, want] of [["florida", "fort-lauderdale"], ["FL", "fort-lauderdale"], ["saint augustine", "st-augustine"], ["st augustine", "st-augustine"],
      ["St. Augustine", "st-augustine"], ["ft lauderdale", "fort-lauderdale"], ["nyc", "new-york"], ["charlston", "charleston"], ["savanah", "savannah"],
      ["nashvile", "nashville"], ["philly", "philadelphia"], ["tuls", "tulsa"], ["miami", "miami"]])
    assert(first(q) === want, `"${q}" -> ${first(q)}, want ${want}`);
  const fl = S.search("Florida", C, R);
  assert(fl.state && fl.state.count === 4 && fl.results.length === 4, "a state name lists its cities");
  assert(fl.results[0].item.slug === "fort-lauderdale" && fl.results[1].item.slug === "miami", "within a state, most takes first");
  assert(S.search("miami", C, R).results.map(r => r.item.slug).join() === "miami,miami-beach", "exact name before longer names");
  const tn = S.search("Tennessee", C, R).results.map(r => r.item.slug).join();
  assert(tn === "memphis,nashville", `state results by takes: ${tn}`);
  assert(!S.search("xyzzy", C, R).results.length && !S.search("", C, R).results.length, "no match and empty query return nothing");
  assert(S.search("ny", C, R).results.length <= 2, "two letters: no typo guessing");
  assert(S.search("phil", C, R).results.every(r => r.kind === "request"), "cities not open yet come back as requests");
  const near = S.nearest(32.1, -81.1, C, 150, 2).map(x => x.item.slug);
  assert(near[0] === "savannah" && near[1] === "charleston", `nearest: ${near}`);
  assert(S.stateCounts(C)[0].code === "FL" && S.stateCounts(C)[0].count === 4, "state quick picks: most cities first");
  // /api/near: rounded, per visitor, nothing else.
  const near_ = await import("../functions/api/near.js");
  assert(JSON.stringify(near_.roughPosition({ latitude: "35.96342", longitude: "-83.92071" })) === '{"lat":36,"lng":-83.9}', "position is rounded to 0.1 degree");
  assert(near_.roughPosition({}) === null && near_.roughPosition({ latitude: 0, longitude: 0 }) === null, "no location -> null");
  let r = await near_.onRequestGet({ request: { cf: { latitude: "35.96", longitude: "-83.92" } } });
  assert(r.status === 200 && /no-store/.test(r.headers.get("cache-control")) && Object.keys(await r.json()).join() === "lat,lng", "returns only lat/lng, never cached");
  r = await near_.onRequestGet({ request: {} });
  assert(r.status === 204, "no location -> 204");
  const src = await readFile("functions/api/near.js", "utf8");
  assert(!/fetch\(|SUPABASE|localStorage|notify/.test(src.replace(/\/\*[\s\S]*?\*\//g, "")), "near.js stores and sends nothing");
  const pg = await readFile("places.html", "utf8");
  assert(/\.search input\{[^}]*font-size:16px/.test(pg) && pg.includes('src="/assets/search.js"'), "Cities page: 16px search box and the shared search script");
});

// The state chips used to appear only once the script had the city list, pushing
// the grid down 40 px (PageSpeed CLS 0.026, Nov 2026).
await test("Cities page: the state quick picks are in the HTML, exactly as the script draws them", async () => {
  const vm = await import("node:vm");
  const ctx = { window: {} }; vm.runInNewContext(await readFile("assets/search.js", "utf8"), ctx);
  const rows = (await api("cities?select=slug,state")).filter(c => cities.some(x => x.slug === c.slug));
  const want = ctx.window.TVSearch.stateCounts(rows).filter(s => s.count > 1);
  assert(want.length, "expected at least one state with two or more cities");
  const h = await readFile("dist/cities/index.html", "utf8");
  const quick = (h.match(/<div class="quick" id="quick"[^>]*>([\s\S]*?)<\/div>/) || [])[1];
  assert(quick !== undefined, "#quick missing from the Cities page");
  const got = [...quick.matchAll(/<button type="button" class="qchip" data-state="([^"]+)" aria-pressed="false">([^<]+) <span class="n">(\d+)<\/span><\/button>/g)].map(m => [m[1], m[2], +m[3]]);
  assert(JSON.stringify(got) === JSON.stringify(want.map(s => [s.name, s.name, s.count])), `built chips ${JSON.stringify(got)} should be ${JSON.stringify(want.map(s => [s.name, s.count]))}`);
  // The script's chip markup must match what the build wrote, or replacing them repaints the row.
  const pg = await readFile("places.html", "utf8");
  assert(pg.includes('<button type="button" class="qchip" data-state="${escapeHtml(s.name)}" aria-pressed="false">${escapeHtml(s.name)} <span class="n">${s.count}</span></button>'),
    "places.html renderChips changed its state chip markup; update build.mjs stateChips and this test together");
});

await test("Guide tab (assets/guide.js): take spots grouped and ranked, top 3 restaurants with how many people picked each and their reviews, escaped markup; map library pinned and loaded on demand; spot loader keeps one copy per name", async () => {
  const vm = await import("node:vm");
  const ctx = {}; vm.runInNewContext(await readFile("assets/guide.js", "utf8"), ctx);
  const G = ctx.TVGuide;
  const places = [
    { id: "p1", name: "Market Square", lat: 35.9656, lng: -83.9198 }, { id: "p2", name: "Neyland Stadium", lat: 35.955, lng: -83.9251 },
    { id: "p3", name: "No position" }, { id: "p4", name: "Whole city", lat: 35.96, lng: -83.92 }
  ];
  const posts = [
    { id: "t1", title: "Market Square on a Saturday", place_id: "p1", ups: 1, downs: 0 },
    { id: "t2", title: "Market Square <b>at night</b>", place_id: "p1", ups: 5, downs: 0 },
    { id: "t3", title: "Neyland on game day", place_id: "p2" }, { id: "t4", title: "nowhere", place_id: "p3" },
    { id: "t5", title: "the whole city", place_id: "p4" }, { id: "t6", title: "waiting", place_id: "p2", status: "pending" }, { id: "t7", title: "no place" }
  ];
  const sp = G.spots(posts, places);
  assert(sp.map(g => g.place.name).join() === "Market Square,Neyland Stadium", `spots: ${sp.map(g => g.place.name)}`);
  assert(sp[0].takes.map(t => t.id).join() === "t2,t1" && sp[1].takes.length === 1, "most takes first, best-voted take first, pending takes left out");
  const rows = [
    { restaurant_id: "r1", name: "A Dopo", picks: 3, verified_points: 3, points: 7, lat: 35.97, lng: -83.92, address: "516 Williams St" },
    { restaurant_id: "r2", name: "Stock & Barrel", picks: 2, verified_points: 0, points: 5, lat: 35.966, lng: -83.919 },
    { restaurant_id: "r3", name: "Soccer Taco", picks: 1, verified_points: 0, points: 1 },
    { restaurant_id: "r4", name: "Fourth place", picks: 1, verified_points: 0, points: 0 }
  ];
  const picks = [
    { user_id: "u1", restaurant_id: "r1", rank: 1, why: "Best crust in town" }, { user_id: "u2", restaurant_id: "r1", rank: 2, why: "  " },
    { user_id: "u3", restaurant_id: "r1", rank: 1, why: "Order the <script>alert(1)</script> pie" },
    { user_id: "u2", restaurant_id: "r2", rank: 1, why: "Burgers" }, { user_id: "u3", restaurant_id: "r2", rank: 3, why: null }, { user_id: "u1", restaurant_id: "r3", rank: 3 }
  ];
  const verified = new Set(["u3"]);
  const top = G.topEats(rows, picks, verified, id => ({ u1: "Ana R.", u2: "Ben T.", u3: "Cy L." })[id], 3);
  assert(top.length === 3 && top.map(e => e.row.restaurant_id).join() === "r1,r2,r3", "the top 3, in the Eat tab's order");
  assert(top[0].people === 3 && top[0].verifiedPeople === 1 && top[1].people === 2 && top[2].people === 1, "people counted once each, verified counted");
  assert(top[0].reviews.length === 2 && top[0].reviews[0].by === "Cy L." && top[0].reviews[0].verified, "blank reasons skipped, verified locals' reviews first");
  const html = G.html({ name: "Nashville", slug: "nashville" }, sp, top, { pickers: 3, hotelsNear: n => "https://www.stay22.com/allez/roam?x=" + encodeURIComponent(n), stayHtml: '<section class="s22">hotels</section>' });
  for (const want of ["Guide to Nashville", "Picked by 3 people · 1 verified ✓", "Picked by 2 people", "Picked by 1 person", "“Best crust in town”", "Spots in the takes", "2 takes", "data-guide-map", "OpenStreetMap", '<section class="s22">hotels</section>', 'href="/t/t2"', "Hotels near", "No reviews yet"])
    assert(html.includes(want), `Guide markup is missing ${want}`);
  assert(!html.toLowerCase().includes("<script") && !html.includes("<b>at night") && html.includes("&lt;script&gt;"), "names, reviews and titles are escaped");
  assert(html.indexOf("Top restaurants") < html.indexOf("Spots in the takes") && html.indexOf("Spots in the takes") < html.indexOf('class="s22"'), "order: map, restaurants, spots, hotels");
  const pts = G.points(sp, top);
  assert(pts.filter(p => p.k === "eat").length === 2 && pts.filter(p => p.k === "spot").length === 2, "map pins: restaurants with a position and every spot");
  const empty = G.html({ name: "Tulsa", slug: "tulsa" }, [], [], {});
  assert(!empty.includes("data-guide-map") && /No restaurant picks yet/.test(empty) && /No spots pinned yet/.test(empty), "an empty city gets no map and two clear empty states");
  // The map library: pinned in package.json, matches what guide.js loads, emitted by the build, never named in a page.
  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  assert(/^\d+\.\d+\.\d+$/.test(pkg.dependencies.leaflet) && G.MAP_JS === `/assets/leaflet-${pkg.dependencies.leaflet}.js`, "Leaflet is pinned to an exact version and guide.js loads that one");
  await stat(join("dist", G.MAP_JS)); await stat(join("dist", G.MAP_CSS));
  assert(!/sourceMappingURL/.test(await readFile(join("dist", G.MAP_JS), "utf8")), "the emitted map script points at no source map");
  const city = await readFile("dist/fort-lauderdale/index.html", "utf8");
  assert(!city.includes(G.MAP_JS) && !city.includes(G.MAP_CSS) && city.includes('id="tab-guide"') && !city.includes('id="tab-stay"') && city.includes('id="tv-guide"'), "city pages: Guide tab pre-rendered, no Stay tab, map library not loaded with the page");
  assert(/data-guide-src="\/assets\/guide\.js\?v=[0-9a-f]{10}"/.test(city) && !/<script[^>]*src="\/assets\/guide\.js/.test(city), "guide.js loads on demand, from a versioned address (a changed file must reach returning visitors)");
  const cityJs = await readFile("assets/city.js", "utf8");
  assert(/h === "stay" \? "guide"/.test(cityJs), "old #stay links open the Guide");
  // Spot loader (scripts/places_catalog.py): one copy per name, the one in the middle of the group.
  const out = execFileSync("python3", ["-c", `
import sys, types, json, importlib.util
for m in ("duckdb", "psycopg"): sys.modules[m] = types.ModuleType(m)
spec = importlib.util.spec_from_file_location("pc", "scripts/places_catalog.py"); pc = importlib.util.module_from_spec(spec); spec.loader.exec_module(pc)
row = lambda i, name, lat, lng: (i, "c", name, "beach", None, None, None, lat, lng, None, None, None, 0.9, None, "spot")
rows = [row("a", "Fort Lauderdale Beach", 26.1449, -80.2291), row("b", "Fort Lauderdale Beach", 26.1406, -80.1020), row("c", "Fort. Lauderdale Beach", 26.1343, -80.1030),
        row("d", "Fort Lauderdale Beach", 26.1577, -80.1012), row("e", "Las Olas Beach", 26.1203, -80.1102)]
kept = pc.keep_one_per_name(rows)
print(json.dumps({"kept": sorted(r[0] for r in kept), "noise": [bool(pc.SPOT_NOISE_RE.search(n)) for n in ["Las Olas Regency Apartments", "Wynwood Lofts", "Market Square", "Old City"]],
                  "key": pc.name_key("The Old City!")}))`]).toString();
  const r = JSON.parse(out);
  assert(r.kept.join() === "b,e", `one Fort Lauderdale Beach kept, on the beach (not the inland copy): ${r.kept}`);
  assert(r.noise.join() === "true,true,false,false" && r.key === "old city", "apartment blocks are never spots; names fold like the database's name_key");
});

/* ---------------- info pages follow the features ----------------
   About, Privacy and Terms have to describe the site as it is. These checks
   tie them to the code, so a change that adds an outside service, starts
   storing something new, or retires wording fails here until the pages
   catch up (CLAUDE.md, "Keep the info pages current"). */
await test("Info pages follow the features: Privacy covers every outside service (without naming the site's own systems) and every kind of thing people store; no retired wording anywhere; About lists the main features", async () => {
  const privacy = (await readFile("privacy/index.html", "utf8")).replace(/<[^>]+>/g, " ");
  const about = (await readFile("about/index.html", "utf8")).replace(/<[^>]+>/g, " ");
  // 1. Every outside host the browser may load (CSP) or the server calls (functions/) -> what Privacy says about it.
  //    A new host fails until the Privacy page says what it does and it is listed here.
  //    The companies behind the site's own systems are described by their job, not named (James, Nov 17 2026:
  //    naming them makes the site easier to target). Google sign-in, Google Analytics and Microsoft Clarity
  //    stay named: people see Google at sign-in, and both analytics tools' terms require the disclosure.
  for (const name of [/supabase/i, /cloudflare/i, /ntfy/i, /\bKit\b/, /stay22/i, /openstreetmap/i, /overture/i, /improvmx/i, /github/i])
    assert(!name.test(privacy), `Privacy page names a system the site runs on (${name}); describe what it does instead`);
  const SERVICES = [
    [/(^|\.)supabase\.co$/, "stores the database"], [/(^|\.)(googletagmanager\.com|google-analytics\.com|analytics\.google\.com)$/, "Google Analytics"],
    [/(^|\.)clarity\.ms$|^c\.bing\.com$|^clarity\.microsoft\.com$/, "Microsoft Clarity"], [/^accounts\.google\.com$/, "Google handles sign-in"],
    [/(^|\.)stay22\.com$/, "hotel booking partner"], [/^ntfy\.sh$/, "notification service"], [/(^|\.)(tiktok\.com|tiktokapis\.com)$/, "TikTok"],
    [/^(www\.)?tripvibz\.com$|^schema\.org$/, null]   // the site itself; a vocabulary URL, not a service
  ];
  const sec = await readFile("functions/_security.js", "utf8");
  const fnFiles = (await readdir("functions", { recursive: true })).filter(f => f.endsWith(".js") && !f.includes("_inline-hashes")).map(f => join("functions", f));
  const hosts = new Set([...sec.matchAll(/(?:https|wss):\/\/(?:\*\.)?([a-z0-9.-]+\.[a-z]{2,})/g)].map(m => m[1]));
  for (const f of fnFiles) for (const m of (await readFile(f, "utf8")).matchAll(/https:\/\/([a-z0-9.-]+\.[a-z]{2,})/g)) hosts.add(m[1]);
  for (const h of hosts) {
    const hit = SERVICES.find(([re]) => re.test(h));
    assert(hit, `outside service ${h}: say what it does on the Privacy page ("Who else handles it") and add it to SERVICES in tests/static.mjs`);
    if (hit[1]) assert(privacy.includes(hit[1]), `Privacy page doesn't mention ${hit[1]} (${h})`);
  }
  // 2. Every table that stores something a person entered -> where Privacy says so.
  const COVERED = {
    posts: "your takes", comments: "replies", votes: "votes", question_votes: "answers to city questions",
    top3_picks: "top 3 restaurant picks", restaurants: "top 3 restaurant picks", vibe_tags: "vibes you tag",
    city_tenure: "how long you've lived", local_checks: "Whether you're near a city", contributor_locality: "Rough location when you post",
    email_signups: "If you sign up for email", city_requests: "cities you ask us to add", city_events: "events you suggest",
    claims: "anonymous ID", profiles: "name, profile photo", reviews: "your takes"   // reviews: retired June feature, no new rows
  };
  // Migrations first, so a table keeps the dated migration that created it even once the schema snapshot has it too;
  // schema.sql last, for tables that were only ever made by hand.
  const sqlFiles = [...(await readdir("supabase/migrations")).map(f => join("supabase/migrations", f)), "supabase/schema.sql"];
  const userTables = new Map();
  for (const f of sqlFiles) {
    const sql = await readFile(f, "utf8");
    for (const m of sql.matchAll(/create table (?:if not exists )?(?:"?public"?\.)?"?([a-z0-9_]+)"?\s*\(([\s\S]*?)(?=\n(?:create|alter|comment|grant|revoke|insert|drop|--|$))/gi))
      if (/\b(user_id|author_id|created_by|anon_user_id|email)\b/.test(m[2]) && !userTables.has(m[1])) userTables.set(m[1], f);
  }
  for (const t of ["posts", "votes", "top3_picks", "vibe_tags", "email_signups"]) assert(userTables.has(t), `parser missed ${t}`);
  for (const [t, f] of userTables) {
    assert(COVERED[t], `table ${t} (${f}) stores what people enter: say so on the Privacy page ("What we collect") and add it to COVERED in tests/static.mjs`);
    assert(privacy.includes(COVERED[t]), `Privacy page should mention "${COVERED[t]}" (table ${t})`);
  }
  // Privacy must be dated on or after the newest migration that adds such a table.
  const upd = Date.parse((privacy.match(/Last updated ([A-Z][a-z]+ \d{1,2}, \d{4})/) || [])[1]);
  const newest = Math.max(...[...userTables.values()].map(f => (f.match(/(\d{8})\d{6}_/) || [])[1]).filter(Boolean).map(d => Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`)));
  assert(Number.isFinite(newest), "no migration found that creates a table storing user data; the date check has nothing to compare");
  assert(upd && upd >= newest, `Privacy "Last updated" is older than the newest table that stores user data (${new Date(newest).toISOString().slice(0, 10)})`);
  // 3. Wording retired with the "Where would you take a friend?" hook (Nov 2026), and the founding-local rule.
  const RETIRED = [/what (do )?(tourists|visitors) (get|keep getting) wrong/i, /tell visitors what they get wrong/i, /local take on every city/i,
    /locals, settle this/i, /what locals say about/i, /drives you crazy/i, /what locals know that travel sites/i,
    /first 10 (signed-in )?locals (to post )?(there )?become/i, /\bLIVE IN \{/,
    /\b100 (largest|biggest)\b|\btop[- ]100 (us )?cities\b/i];   // which cities can be requested stays private
  const files = [...pages.filter(f => !f.includes("/assets/")), ...["about/index.html", "privacy/index.html", "terms/index.html", "how-we-verify-locals/index.html",
    "index.html", "city.html", "add.html", "vote.html", "article.html", "places.html", "thread.html", "vibe.html", "assets/v2.js", "assets/city.js", "build.mjs", "scripts/og_cards.py"]];
  for (const f of [...new Set(files)]) {
    const txt = await readFile(f, "utf8");
    for (const re of RETIRED) assert(!re.test(txt), `${f}: retired wording ${re}`);
  }
  // 4. About lists the main features (add one here when a feature ships).
  for (const k of ["Questions.", "Takes.", "Suggest it", "top 3 restaurants", "The Guide.", "Vibes.", "Local badges.", "month-by-month calendar", "Well-rated hotels", "Going somewhere next?"])
    assert(about.includes(k), `About page doesn't describe: ${k}`);
  // 5. Outside services the page scripts load on their own (not in the CSP host list): the Guide's map tiles.
  const guideSrc = await readFile("assets/guide.js", "utf8");
  if (guideSrc.includes('"https://tile.openstreetmap.org/')) assert(/open map service/.test(privacy) && /Guide/.test(privacy), "the Guide loads map images from an outside map service: the Privacy page must say so");
});

await test("Contact page: its own page, linked from every footer, in the sitemap, with a prefilled email link per reason and the addresses readable on the page", async () => {
  const h = await readFile("dist/contact/index.html", "utf8");
  const text = h.replace(/<[^>]+>/g, " ");
  for (const a of ["hello@tripvibz.com", "privacy@tripvibz.com"]) {
    assert(text.includes(a), `contact page should show ${a} as text, for people with no mail app`);
    assert(new RegExp(`href="mailto:${a.replace(".", "\\.")}\\?subject=[^"]+"`).test(h), `contact page needs an email link to ${a} with the subject filled in`);
  }
  assert(h.includes('href="/cities/#request"') && (await readFile("dist/cities/index.html", "utf8")).includes('id="request"'), "city requests should point at the request box on the Cities page");
  assert(h.includes('href="/privacy/"'), "the data section should link the privacy page");
  assert((await readFile("dist/sitemap.xml", "utf8")).includes("/contact/"), "contact page missing from the sitemap");
  for (const f of pages) {
    if (/admin\.html$/.test(f)) continue;
    const page = await readFile(f, "utf8");
    assert(page.includes('<a href="/contact/">Contact</a>'), `${f}: footer should link the contact page`);
    assert(!page.includes("/about/#contact"), `${f}: still links the old Contact section on About`);
  }
});

await test("Lead-question candidates: every candidate place belongs to a city on the site, none twice, none in the blocked region, and the Bing pull includes them", async () => {
  const out = execFileSync("python3", ["-c", `
import sys, csv
sys.path.insert(0, "scripts/questions")
import research, spec
allrows = list(csv.DictReader(open("scripts/questions/candidates.csv")))
rows = research.candidate_rows()
assert len(allrows) >= 100, "candidates.csv looks empty"
assert len(rows) == len(allrows), "a candidate names a city that is not in spec.py"
assert len(set(rows)) == len(rows), "a candidate place is listed twice for one city"
print("\\n".join(k for k, _ in rows))
`], { encoding: "utf8" });
  assert(!/knoxville|asheville|smok(y|ies)|gatlinburg|pigeon forge|biltmore|blue ridge/i.test(out), "a candidate place is in the blocked region");
  const src = await readFile("scripts/questions/research.py", "utf8");
  assert(/for k, slug in candidate_rows\(\):[\s\S]{0,200}"candidate"/.test(src), "research.py seeds must add the candidate places to the Bing pull");
});

await test("Guide hotels (assets/guide.js): five picked by closeness to the recommended spots, each with its nearest spot, rating, reviews and price; labeled as paid links; only the partner's links; nothing shown when there are none", async () => {
  const vm = await import("node:vm");
  const ctx = {}; vm.runInNewContext(await readFile("assets/guide.js", "utf8"), ctx);
  const G = ctx.TVGuide;
  const pts = [{ name: "Navy Pier", lat: 41.8917, lng: -87.6086 }, { name: "The Bean", lat: 41.8827, lng: -87.6233 }];
  const H = (name, lat, lng, extra = {}) => ({ name, lat, lng, url: "https://www.stay22.com/allez/roam/" + encodeURIComponent(name), rating: 8.5, reviews: 500, price: 200, ...extra });
  const hotels = [H("Airport Inn", 41.97, -87.9), H("Pier <b>Hotel</b>", 41.8905, -87.6100, { stars: 4, cancel: true, reviews: 12400, price: 1899 }), H("Loop Hotel", 41.8830, -87.6240, { rating: 9.1 }),
    H("River Hotel", 41.8880, -87.6200), H("North Hotel", 41.9000, -87.6250), H("South Hotel", 41.8700, -87.6250), H("West Hotel", 41.8850, -87.6500),
    H("Fake Partner", 41.8880, -87.6190, { url: "https://stay22.com.evil.example/x" }), H("No Place", null, null), null];
  const picked = G.pickHotels(hotels, pts, 5);
  assert(picked.length === 5 && picked.map(h => h.letter).join("") === "ABCDE", "five hotels, lettered A to E");
  assert(!picked.some(h => /Airport|Fake|No Place/.test(h.name)), `the far one, the non-partner link and the one with no position are left out: ${picked.map(h => h.name)}`);
  assert(["Loop Hotel", "River Hotel", "Pier <b>Hotel</b>"].every(n => picked.slice(0, 3).some(h => h.name === n)), `the three between the spots come first, got ${picked.map(h => h.name)}`);
  assert(G.pickHotels([hotels[0], hotels[3]], pts, 5)[0].name === "River Hotel", "closer on average beats farther");
  const pier = picked.find(h => /Pier/.test(h.name));
  assert(pier.near.name === "Navy Pier" && pier.near.mi <= 0.2, `nearest spot and miles: ${JSON.stringify(pier.near)}`);
  assert(G.pickHotels(hotels.slice(0, 7), [], 5)[0].name === "Loop Hotel", "with no spots yet, best rated first");
  const html = G.hotelsHtml({ name: "Chicago", slug: "chicago" }, picked, { checkin: "2026-12-11" });
  assert(html.includes("Pier &lt;b&gt;Hotel&lt;/b&gt;") && !html.includes("<b>Hotel"), "hotel names must be escaped");
  assert(/8\.5 guest rating · 12,400 reviews · 4-star/.test(html) && /From \$1,899 a night · free cancellation/.test(html), "rating, review count, stars and nightly price shown");
  assert(/one night, Fri, Dec 11, for two adults/.test(html), "the card says which night the price is for");
  assert(/mi from (Navy Pier|The Bean)|Next to (Navy Pier|The Bean)/.test(html), "distance to the nearest recommended spot shown");
  assert(/Paid links: TripVibz may earn a commission/.test(html), "hotel links must be labeled as paid");
  const links = [...html.matchAll(/<a href="([^"]+)"[^>]*rel="([^"]+)"/g)];
  assert(links.length === 5 && links.every(m => m[1].startsWith("https://www.stay22.com/") && /sponsored/.test(m[2]) && /noopener/.test(m[2])), "five booking links, all to the partner, marked sponsored");
  assert(G.hotelsHtml({ name: "Chicago", slug: "chicago" }, [{ ...picked[0], price: null }], {}).includes("Check the price for your dates"), "no price is 'check', never $0");
  assert(G.hotelsHtml({ name: "Chicago", slug: "chicago" }, [], {}) === "", "no hotels, no section");
  // A hotel pin's card carries the same photo, numbers and booking link.
  const pop = G.hotelPopup({ ...picked[0], name: "Pier <b>Hotel</b>", img: "/api/hotels?city=chicago&photo=1.0", price: 189 });
  assert(/<img class="g-pop-img" src="\/api\/hotels\?city=chicago&amp;photo=1\.0" alt="" width="190" height="110"/.test(pop) && pop.includes("Pier &lt;b&gt;Hotel&lt;/b&gt;") && /From \$189 a night/.test(pop)
    && /<a href="https:\/\/www\.stay22\.com\/[^"]*" target="_blank" rel="noopener sponsored nofollow">See rooms<\/a>/.test(pop), `pin card: ${pop}`);
  assert(!/<img/.test(G.hotelPopup({ ...picked[0], img: "https://elsewhere.example/a.jpg" })) && !/<a /.test(G.hotelPopup({ ...picked[0], url: "https://example.com/x" })), "a pin card shows only our own photo path and only the partner's link");
  // Date pickers sit under the heading, set to the dates the prices are for.
  assert(/<form class="g-dates" data-hotel-dates>.*<input type="date" name="checkin" value="2026-12-11"[^>]*>.*<input type="date" name="checkout" value="2026-12-12"/.test(html), "check-in and check-out pickers, set to the priced night");
  const long = G.hotelsHtml({ name: "Chicago", slug: "chicago" }, picked, { checkin: "2026-12-24", checkout: "2026-12-27", nights: 3 });
  assert(/Prices are per night for a 3-night stay, Thu, Dec 24 to Sun, Dec 27, for two adults/.test(long) && /name="checkout" value="2026-12-27" min="2026-12-25" max="2027-01-07"/.test(long), "a longer stay says so, and check-out is limited to 1 to 14 nights after check-in");
  const withPic = G.hotelsHtml({ name: "Chicago", slug: "chicago" }, [{ ...picked[0], img: "/api/hotels?city=chicago&photo=1.0" }, { ...picked[1], img: "https://elsewhere.example/a.jpg" }], {});
  assert((withPic.match(/<img /g) || []).length === 1 && /<img src="\/api\/hotels\?city=chicago&amp;photo=1\.0" alt="" width="96" height="96" loading="lazy"/.test(withPic), "a photo shows only from our own /api/hotels path, sized and lazy");
  // The slot is in the pre-rendered Guide and empty until the page fills it.
  assert(/<div data-guide-hotels data-city="chicago"><\/div>/.test(await readFile("dist/chicago/index.html", "utf8")), "Guide should carry the empty hotels slot");
});

await test("Build number: every page's footer names the build, /build.json says the same, and the service worker belongs to it", async () => {
  const info = JSON.parse(await readFile("dist/build.json", "utf8"));
  assert(/^([0-9a-f]{12}|dev-[a-z0-9]+)$/.test(info.build) && !Number.isNaN(Date.parse(info.built_at)), `build.json: ${JSON.stringify(info)}`);
  for (const f of pages) {
    if (/admin\.html$/.test(f)) continue;
    const m = (await readFile(f, "utf8")).match(/<div class="sf-build" id="tv-build" data-build="([^"]+)">Build ([0-9a-z-]+) · [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2}\s?[AP]M ET<\/div>/);
    assert(m && m[1] === info.build && info.build.startsWith(m[2]), `${f}: footer should show this build (${info.build})`);
  }
  const sw = await readFile("dist/sw.js", "utf8");
  assert(sw.includes(info.build), "the service worker should carry the same build");
  // The line uses the footer's own text colour at full strength: fading it fails the contrast check on every page.
  const rule = ((await readFile("assets/site.css", "utf8")).match(/\.site-foot \.sf-build\{[^}]*\}/) || [""])[0];
  assert(rule && !/opacity|color:/.test(rule), `the build line must not be faded or recoloured: ${rule}`);
});

await test("Share cards: the brand line reads TripVibz.com, so a card seen without its link still says where to go", async () => {
  const src = await readFile("scripts/og_cards.py", "utf8");
  const drawn = [...src.matchAll(/d\.text\([^\n]*"(TripVibz[^"]*)"/g)].map(m => m[1]);
  assert(drawn.length >= 2 && drawn.every(t => t === "TripVibz.com"), `every brand line on a card should read TripVibz.com, found: ${drawn}`);
});

await test("Research data and scripts are not published", async () => {
  assert(!(await exists("dist/data")) && !(await exists("dist/scripts")), "dist/ contains data/ or scripts/");
  for (const f of ["README.md", "CLAUDE.md", "package.json", "docs"]) assert(!(await exists(`dist/${f}`)), `dist/ contains ${f}`);
});

await test("Python tools compile; workflows parse", async () => {
  execFileSync("python3", ["-m", "py_compile", "scripts/questions/research.py", "scripts/questions/spec.py", "scripts/questions/intent.py",
    "scripts/city_requests_bot.py", "scripts/take_review_bot.py", "scripts/og_cards.py", "scripts/keywords/bing_keywords.py", "scripts/places_catalog.py"]);
  execFileSync("python3", ["-c", "import yaml,glob;[yaml.safe_load(open(f)) for f in glob.glob('.github/workflows/*.yml')]"]);
});

for (const r of results) console.log(r.join("  "));
await test("Removed cities and blocked areas: Knoxville and Asheville are gone and redirect, no city inside a blocked area is published, and the database, build and robot share one rule", async () => {
  const { blockedArea } = await import("../lib/blocked-areas.mjs");
  const areas = JSON.parse(await readFile("data/blocked-areas.json", "utf8")).areas;
  const B = (state, lng) => !!blockedArea({ state, lng }, areas);
  // Inside: Knoxville, Chattanooga, Johnson City, Gatlinburg; Asheville, Boone, Cherokee. Outside: Nashville, Memphis, Cookeville's neighbours to the west, Charlotte, Raleigh.
  for (const [st, lng] of [["TN", -83.92], ["TN", -85.31], ["TN", -82.35], ["TN", -83.51], ["NC", -82.55], ["NC", -81.67], ["NC", -83.31], ["tn", -83.92]])
    assert(B(st, lng), `${st} ${lng} should be blocked`);
  for (const [st, lng] of [["TN", -86.78], ["TN", -90.05], ["NC", -80.84], ["NC", -78.64], ["GA", -83.9], ["SC", -82.4], ["VA", -82.2]])
    assert(!B(st, lng), `${st} ${lng} should be allowed`);
  assert(blockedArea({ state: "TN" }, areas) === null, "a city without coordinates is not guessed at");
  // The database trigger uses the same lines as the file.
  const mig = await readFile("supabase/migrations/20261113150000_remove_knoxville_asheville_block_area.sql", "utf8");
  const tn = areas.find(a => a.state === "TN"), nc = areas.find(a => a.state === "NC");
  assert(mig.includes(`upper(new.state) = 'TN' and new.lng > ${tn.lng_east_of}`) && mig.includes(`upper(new.state) = 'NC' and new.lng < ${nc.lng_west_of.toFixed(1)}`), "the trigger and data/blocked-areas.json disagree");
  assert(/create trigger trg_cities_block_area before insert or update[^;]*on public\.cities/.test(mig) && /create trigger trg_city_candidates_block_area before insert or update[^;]*on public\.city_candidates/.test(mig), "both tables need the trigger");
  assert(/revoke execute on function public\.tv_block_area\(\) from public, anon, authenticated/.test(mig), "the trigger function must not be callable through the API");
  // The robot reads the same file.
  const bot = await readFile("scripts/city_requests_bot.py", "utf8");
  assert(/blocked-areas\.json/.test(bot) && /if blocked_area\(state, lng\):/.test(bot), "the city-request robot must refuse a blocked area before opening a city");
  const py = execFileSync("python3", ["-c", "import sys, importlib.util as u\nsys.modules['psycopg'] = type(sys)('psycopg')\ns = u.spec_from_file_location('b', 'scripts/city_requests_bot.py'); m = u.module_from_spec(s); s.loader.exec_module(m)\nprint(m.blocked_area('TN', -83.92), m.blocked_area('NC', -82.55), m.blocked_area('TN', -86.78), m.blocked_area('NC', -80.84))"], { encoding: "utf8" }).trim();
  assert(py === "True True False False", `robot rule: ${py}`);
  // The built site: both cities gone, their old addresses redirect, nothing published or offered from the area.
  const removed = JSON.parse(await readFile("data/removed-cities.json", "utf8"));
  const redirects = await readFile("dist/_redirects", "utf8"), sitemap = await readFile("dist/sitemap.xml", "utf8");
  for (const slug of ["knoxville", "asheville"]) {
    assert(removed[slug] === "/cities/", `${slug} should be on the removed list`);
    assert(!(await exists(`dist/${slug}`)), `${slug} is still published`);
    assert(redirects.includes(`/${slug}  /cities/  301`) && redirects.includes(`/${slug}/*  /cities/  301`), `${slug} has no redirect`);
    assert(!sitemap.includes(`/${slug}/`), `${slug} is still in the sitemap`);
    assert(!(await exists(`assets/og/${slug}.jpg`)), `${slug} share image should be deleted`);
    assert(await exists(`data/removed/${slug}-2026-11-13.json`), `${slug} backup missing`);
  }
  const live = await api("cities?select=slug,state,lng");
  for (const c of live.filter(c => blockedArea(c, areas))) assert(!(await exists(`dist/${c.slug}`)), `${c.slug} is inside a blocked area and was published`);
  const home = await readFile("dist/index.html", "utf8"), list = await readFile("dist/cities/index.html", "utf8");
  for (const [name, html] of [["home", home], ["cities", list]]) assert(!/Knoxville|Asheville/.test(html), `${name} page still names a removed city`);
  for (const f of ["assets/search.js", "scripts/questions/spec.py", "scripts/questions/intent.py", "data/climate/normals.json", "data/editorial/intros.json", "assets/og/cards.json"])
    assert(!/knoxville|asheville/i.test(await readFile(f, "utf8")), `${f} still lists a removed city`);
  const cand = await api("city_request_counts?select=slug,state&state=in.(TN,NC)");
  assert(Array.isArray(cand), "could not read the request list");
});

const failed = results.filter(r => r[0] === "FAIL");
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
