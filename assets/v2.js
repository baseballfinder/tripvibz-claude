/* ==========================================================================
   TripVibz feed v2 — shared data + rendering for the city feed, vote page,
   post page and thread. Load AFTER tv.js. Exposes window.TV2.
   ========================================================================== */
(function () {
  "use strict";
  var TV = window.TV;
  var sb = TV.sb, esc = TV.escapeHtml, auth = TV.auth;

  var KIND = {
    what_not_to_do: { label: "Don’t do this", sub: "A mistake visitors make",
      starters: function (c) { return ["Never ___ in " + c + ", because ___.", "Skip ___. Go to ___ instead.", "Visitors always ___. Don’t."]; } },
    worst_times: { label: "When to go", sub: "Best and worst times to come",
      starters: function (c) { return ["Avoid " + c + " in ___, because ___.", "___ is the worst week. Come ___ instead.", "Don’t go to ___ on ___."]; } },
    hidden_gem: { label: "Do this", sub: "Where you'd take a friend",
      starters: function (c) { return ["I'd take a friend to ___ for ___.", "Instead of ___, try ___.", "Nobody visiting knows about ___."]; } },
    // "It depends" answers to questions (Only on weekdays, Depends on the night…). Not offered on the add page.
    take: { label: "It depends", sub: "Worth it, with a catch", answerOnly: true,
      starters: function (c) { return ["Only if ___.", "Worth it, but ___.", "Go on ___, not ___."]; } }
  };

  // Which kind a question answer is, so its card says "Do this", "Don't do this",
  // "It depends" or "When to go" instead of always "Don't do this".
  var TIMING_Q = /^(best|worst) time|^when (should|to)|month|season/i;
  var DONT = /^(skip|avoid|stay away|bad idea|a mistake|not worth|over(priced|hyped|rated|blown|done)|tourist trap|too crowded|the worst part|just avoid|real problem|a tourist thing|neither|better (beaches|views)|go somewhere|go to (a different|another)|wait|just a photo|just look|once is enough|one block is enough|no, )/i;
  var DEPENDS = /^(only|depends|go on a weekday|weekdays only|weeknights only|mornings only|better in the daytime|just (one night|a day|for a day|the parade|walk|for)|plan around|do it once|fun once|worth seeing once|quick stop|part of a longer|go at sunrise|leave before|calle ocho only|once, then|rent one for|drive one way)/i;
  function answerKind(prompt, label) {
    if (TIMING_Q.test(prompt || "")) return "worst_times";
    if (DONT.test(label || "")) return "what_not_to_do";
    if (DEPENDS.test(label || "")) return "take";
    return "hidden_gem";
  }

  var TENURE = {
    "lt1": "Under 1 year", "1-5": "1–5 years", "5-10": "5–10 years", "10+": "10+ years",
    "grew_up": "Grew up here", "visitor": "I visit often"
  };
  function tenureBadge(t) {
    if (!t) return "Local";
    if (t === "visitor") return "Regular visitor";
    if (t === "grew_up") return "Local · grew up here";
    return "Local · " + ({ "lt1": "<1 yr", "1-5": "1–5 yrs", "5-10": "5–10 yrs", "10+": "10+ yrs" })[t];
  }

  var MON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  function monthsLabel(m) {
    if (!m || !m.length) return "";
    var s = m.slice().sort(function (a, b) { return a - b; });
    // collapse runs: Mar–May
    var out = [], i = 0;
    while (i < s.length) {
      var j = i;
      while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
      out.push(j - i >= 2 ? MON[s[i] - 1] + "–" + MON[s[j] - 1] : s.slice(i, j + 1).map(function (x) { return MON[x - 1]; }).join(" · "));
      i = j + 1;
    }
    return out.join(" · ");
  }

  function shortName(p) {
    var n = (p && (p.display_name || p.username)) || "";
    var parts = n.trim().split(/\s+/);
    if (!parts[0]) return "A local";
    return parts.length > 1 ? parts[0] + " " + parts[parts.length - 1][0] + "." : parts[0];
  }

  var ICON = {
    pin: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="M12 21s7-6.5 7-12a7 7 0 1 0-14 0c0 5.5 7 12 7 12z"/><circle cx="12" cy="9" r="2.5"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M5 13l4 4L19 7"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    chat: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>',
    share: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3M7 8l5-5 5 5"/><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/></svg>'
  };

  /* ---------- data ---------- */

  async function loadCity(slug) {
    var r = await sb.from("cities").select("id,name,state,slug,lat,lng,photo").eq("slug", slug).maybeSingle();
    if (r.data) window.__tvCityName = r.data.name;
    return r.data || null;
  }

  // Everything the feed / thread needs about a set of posts.
  // extraAuthors: verified commenters on a thread, whose names and badges we also need.
  async function hydrate(posts, cityId, extraAuthors) {
    var ids = posts.map(function (p) { return p.id; });
    var authors = Array.from(new Set(posts.filter(function (p) { return p.author_verified && p.author_id; }).map(function (p) { return p.author_id; }).concat(extraAuthors || [])));
    var placeIds = Array.from(new Set(posts.map(function (p) { return p.place_id; }).filter(Boolean)));
    var res = await Promise.all([
      authors.length ? sb.from("profiles").select("id,display_name,username").in("id", authors) : { data: [] },
      authors.length && cityId ? sb.from("city_tenure").select("user_id,tenure").eq("city_id", cityId).in("user_id", authors) : { data: [] },
      cityId ? sb.from("city_founders").select("author_id,rank").eq("city_id", cityId) : { data: [] },
      placeIds.length ? sb.from("places").select("id,name,category,lat,lng").in("id", placeIds) : { data: [] },
      auth.me && ids.length ? sb.from("votes").select("post_id,value").eq("user_id", auth.me.id).in("post_id", ids) : { data: [] },
      // "Signed in nearby" (functions/api/locate.js). Missing table before the
      // migration runs just means no checkmarks.
      // Verified ✓ / revoked for this city (functions/api/locate.js records presence; the
      // database decides "verified"). Only those two columns are public; see /how-we-verify-locals/.
      authors.length && cityId ? sb.from("local_checks").select("user_id,verified,revoked").eq("city_id", cityId).in("user_id", authors) : { data: [] },
      // Vibes (migration 20261105200000): counts per take + my own. Missing tables = none.
      ids.length ? sb.from("post_vibes").select("post_id,vibe,people").in("post_id", ids) : { data: [] },
      auth.me && ids.length ? sb.from("vibe_tags").select("post_id,vibe").eq("user_id", auth.me.id).in("post_id", ids) : { data: [] }
    ]);
    var ctx = { profiles: {}, tenure: {}, founders: {}, places: {}, placeRows: {}, myVotes: {}, local: {}, vibes: {}, myVibes: {} };
    (res[0].data || []).forEach(function (x) { ctx.profiles[x.id] = x; });
    (res[1].data || []).forEach(function (x) { ctx.tenure[x.user_id] = x.tenure; });
    (res[2].data || []).forEach(function (x) { ctx.founders[x.author_id] = x.rank; });
    (res[3].data || []).forEach(function (x) { ctx.places[x.id] = x.name; ctx.placeRows[x.id] = x; });
    (res[4].data || []).forEach(function (x) { ctx.myVotes[x.post_id] = x.value; });
    ((res[5] && res[5].data) || []).forEach(function (x) { ctx.local[x.user_id] = x; });
    ((res[6] && res[6].data) || []).forEach(function (x) { (ctx.vibes[x.post_id] = ctx.vibes[x.post_id] || {})[x.vibe] = x.people; });
    ((res[7] && res[7].data) || []).forEach(function (x) { (ctx.myVibes[x.post_id] = ctx.myVibes[x.post_id] || []).push(x.vibe); });
    ctx.founderCount = Object.keys(ctx.founders).length;
    return ctx;
  }

  var POST_COLS = "id,title,body,type,ups,downs,comment_count,created_at,author_id,author_verified,place_id,place_label,months,city_id,status";
  var POST_COLS_X = POST_COLS + ",topic,question_id";

  // A city's takes. Asks for topic/question_id too, and quietly drops them if
  // the database hasn't been migrated yet, so the feed never comes up empty.
  async function loadPosts(cityId, types) {
    var q = function (cols) { var x = sb.from("posts").select(cols).eq("city_id", cityId); return types ? x.in("type", types) : x; };
    var r = await q(POST_COLS_X);
    if (r.error) r = await q(POST_COLS);
    return r.data || [];
  }

  function placeOf(p, ctx) { return p.place_label || (p.place_id && ctx.places[p.place_id]) || ""; }
  function isSplit(p) { var t = p.ups + p.downs; return t >= 10 && Math.min(p.ups, p.downs) / t >= 0.35; }

  // Ranking: net agreement, verified takes weighted double; "hot" decays with age.
  function score(p) { return (p.ups - p.downs) * (p.author_verified ? 2 : 1); }
  function hot(p) {
    var hrs = (Date.now() - new Date(p.created_at).getTime()) / 36e5;
    return (score(p) + 1) / Math.pow(hrs + 2, 1.5);
  }
  function sortPosts(list, mode) {
    var a = list.slice();
    if (mode === "new") a.sort(function (x, y) { return new Date(y.created_at) - new Date(x.created_at); });
    else if (mode === "hot") a.sort(function (x, y) { return hot(y) - hot(x); });
    else a.sort(function (x, y) { return score(y) - score(x) || new Date(x.created_at) - new Date(y.created_at); });
    return a;
  }

  /* ---------- rendering ---------- */

  function ago(iso) { var t = TV.timeAgo(iso); return /now/.test(t) ? t : t + " ago"; }

  /* Three tiers, same everywhere (feed, thread, take page):
       ✓  Verified local — seen near the city on several days over weeks (the database
          sets local_checks.verified; the method is on /how-we-verify-locals/).
       Local · unverified — signed in and says they're local; presence not established yet.
       Unverified — anonymous, or an admin revoked the badge for this city.
     The tenure they picked ("10+ yrs", "grew up here") shows in both local tiers; it is
     self-reported and the badge never presents it as checked. */
  var VERIFY_URL = "/how-we-verify-locals/";
  function localBadge(authorId, ctx) {
    var chk = ctx.local && ctx.local[authorId];
    var tenure = ctx.tenure && ctx.tenure[authorId];
    if (chk && chk.revoked) return '<span class="bdg unv" title="Local badge removed for this city">Unverified</span>';
    var base = tenureBadge(tenure);
    if (chk && chk.verified) {
      return '<a class="bdg local ok" href="' + VERIFY_URL + '" title="Verified: signed in from near this city on several days over several weeks">' +
        esc(base) + ' ✓</a>';
    }
    return '<a class="bdg local pending" href="' + VERIFY_URL + '" title="Says they\'re local; not verified yet (how we verify)">' +
      esc(base) + ' · unverified</a>';
  }

  function authorHtml(p, ctx) {
    if (!p.author_verified || !p.author_id) {
      return '<b>Anonymous</b><span class="bdg unv">Unverified</span>';
    }
    var me = auth.me && p.author_id === auth.me.id;
    var name = me ? "You" : shortName(ctx.profiles[p.author_id]);
    var html = "<b>" + esc(name) + "</b>" + localBadge(p.author_id, ctx);
    if (ctx.founders[p.author_id]) html += '<span class="bdg found">Founding local</span>';
    return html;
  }

  // One take, slim: a kicker line (kind · place · months · age), the title, the
  // author line and two buttons. Replies and share are quiet text. The agreement
  // bar shows once there are enough votes to mean something; the hotel link
  // that used to sit in every card lives in the city page's Guide tab instead.
  var KIND_CLASS = { what_not_to_do: "k-dont", hidden_gem: "k-do", take: "k-dep", worst_times: "k-when" };
  function takeHtml(p, ctx, opts) {
    opts = opts || {};
    var v = ctx.myVotes[p.id] || 0;
    var total = p.ups + p.downs, pct = total ? Math.round(100 * p.ups / total) : 0;
    var place = placeOf(p, ctx), when = monthsLabel(p.months);
    var href = TV.routes.thread(p.id);
    var kicker = [
      KIND[p.type] ? '<span class="tk-kind ' + (KIND_CLASS[p.type] || "") + '">' + esc(KIND[p.type].label) + "</span>" : "",
      place ? esc(place) : "",
      when ? esc(when) : "",
      ago(p.created_at)
    ].filter(Boolean).join(" · ");
    return '<article class="take' + (p.status === "pending" ? " is-pending" : "") + '" data-id="' + p.id + '">' +
      '<div class="tk">' + kicker +
        (isSplit(p) ? ' <span class="tag2 split">People are split</span>' : "") +
        (p.status === "pending" ? ' <span class="tag2 pending">Waiting for review · only you can see it</span>' : "") +
      "</div>" +
      (opts.noLink ? '<h1 class="tt" style="font-size:23px">' + esc(p.title) + "</h1>" : '<a class="tt" href="' + href + '">' + esc(p.title) + "</a>") +
      (p.body ? '<div class="more">' + esc(p.body) + "</div>" : "") +
      (p.topic ? '<div class="on">On: ' + esc(p.topic) + "</div>" : "") +
      '<div class="who">' + authorHtml(p, ctx) + "</div>" +
      vibeRowHtml(p, ctx) +
      (opts.noBar ? "" : (total >= 5 ? '<div class="bar" aria-hidden="true"><i style="width:' + pct + '%"></i></div>' : "") +
      '<div class="tv-actions">' +
        '<button class="tvb yes" data-vote="1" data-id="' + p.id + '" aria-pressed="' + (v === 1) + '">' + ICON.check + "True" + (p.ups ? " · " + p.ups : "") + "</button>" +
        '<button class="tvb no" data-vote="-1" data-id="' + p.id + '" aria-pressed="' + (v === -1) + '">' + ICON.x + "Nope" + (p.downs ? " · " + p.downs : "") + "</button>" +
        '<button class="tv-share" data-share-take="' + p.id + '" aria-label="Share this take" title="Share">' + ICON.share + "</button>" +
        '<span class="tv-meta"><a class="replies-link" href="' + href + '">' + (p.comment_count ? p.comment_count + (p.comment_count === 1 ? " reply" : " replies") : "Reply") + "</a></span>" +
      "</div>") +
    "</article>";
  }

  // Toggle a True/Nope vote on a post object in place, then persist.
  async function castVote(p, ctx, value) {
    var prev = ctx.myVotes[p.id] || 0;
    var next = prev === value ? 0 : value;
    if (prev === 1) p.ups--; else if (prev === -1) p.downs--;
    if (next === 1) p.ups++; else if (next === -1) p.downs++;
    ctx.myVotes[p.id] = next;
    await TV.persistVote(p.id, next);
  }

  /* ---------- questions ---------- */

  async function loadQuestions(cityId) {
    var q = await sb.from("questions").select("id,prompt,options,place_label,sort").eq("city_id", cityId).eq("active", true).order("sort");
    var qs = q.data || [];
    if (!qs.length) return [];
    var ids = qs.map(function (x) { return x.id; });
    var r = await Promise.all([
      sb.rpc("question_results", { qids: ids }),
      auth.me ? sb.from("question_votes").select("question_id,option_id").eq("user_id", auth.me.id).in("question_id", ids) : { data: [] }
    ]);
    var counts = {}, mine = {};
    (r[0].data || []).forEach(function (x) { (counts[x.question_id] = counts[x.question_id] || {})[x.option_id] = Number(x.n); });
    (r[1].data || []).forEach(function (x) { mine[x.question_id] = x.option_id; });
    qs.forEach(function (x) { x.counts = counts[x.id] || {}; x.mine = mine[x.id] || null; });
    return qs;
  }

  function qTotal(q) { return Object.keys(q.counts).reduce(function (s, k) { return s + q.counts[k]; }, 0); }

  async function answer(q, optionId) {
    if (!(await auth.session())) { TV.toast("That vote didn't save"); return false; }
    var prev = q.mine;
    if (prev === optionId) return true;
    if (prev) q.counts[prev] = Math.max(0, (q.counts[prev] || 1) - 1);
    q.counts[optionId] = (q.counts[optionId] || 0) + 1;
    q.mine = optionId;
    var r = await sb.from("question_votes").upsert({ question_id: q.id, user_id: auth.me.id, option_id: optionId }, { onConflict: "question_id,user_id" });
    if (r.error) { console.error(r.error); TV.toast("That vote didn't save"); return false; }
    // Saved. assets/next-trip.js listens for this on the question page.
    document.dispatchEvent(new CustomEvent("tv:answered", { detail: { question: q.id } }));
    return true;
  }

  function qOptionsHtml(q, asLinks, base) {
    var total = qTotal(q), voted = !!q.mine;
    return q.options.map(function (o) {
      var n = q.counts[o.id] || 0, pct = total ? Math.round(100 * n / total) : 0, mine = q.mine === o.id;
      var inner = '<span class="fill" style="width:' + (voted ? pct : 0) + '%"></span>' +
        "<span>" + esc(o.label) + (mine ? '<span class="you">You</span>' : "") + "</span>" +
        (voted ? '<span style="font-family:Archivo;font-weight:800">' + pct + "%</span>" : "");
      return asLinks
        ? '<a class="qopt' + (mine ? " mine" : "") + '" href="' + base + "?q=" + q.id + "&a=" + encodeURIComponent(o.id) + '">' + inner + "</a>"
        : '<button class="qopt' + (mine ? " mine" : "") + '" data-opt="' + esc(o.id) + '" aria-pressed="' + mine + '">' + inner + "</button>";
    }).join("");
  }

  /* ---------- claim: move anonymous work to a Google account ---------- */

  var CLAIM_KEY = "tv_claim";
  async function prepareClaim() {
    if (!auth.me || !auth.me.is_anonymous) return;
    var r = await sb.rpc("create_claim");
    if (!r.error && r.data) { try { localStorage.setItem(CLAIM_KEY, r.data); } catch (e) {} }
  }
  async function finishClaim() {
    var t = null;
    try { t = localStorage.getItem(CLAIM_KEY); } catch (e) {}
    if (!t || !auth.me || auth.me.is_anonymous) return 0;
    var r = await sb.rpc("redeem_claim", { tok: t });
    try { localStorage.removeItem(CLAIM_KEY); } catch (e) {}
    if (r.error) { console.error(r.error); return 0; }
    return r.data || 0;
  }
  // Open the sign-in popup, keeping anonymous takes claimable.
  async function signInForBadge(opts) {
    await prepareClaim();
    TV.openLogin(opts || {});
  }

  async function saveTenure(cityId, tenure) {
    if (!auth.me || !tenure) return;
    await sb.from("city_tenure").upsert({ user_id: auth.me.id, city_id: cityId, tenure: tenure }, { onConflict: "user_id,city_id" });
  }

  /* ---------- share card (canvas → PNG) ---------- */

  function wrapLines(ctx2, text, maxW) {
    var words = text.split(/\s+/), lines = [], line = "";
    words.forEach(function (w) {
      var t = line ? line + " " + w : w;
      if (ctx2.measureText(t).width > maxW && line) { lines.push(line); line = w; } else line = t;
    });
    if (line) lines.push(line);
    return lines;
  }

  async function drawShareCard(canvas, d) {
    // 1080x1920 story; d = {city, text, place, badge, ups, downs, url}
    try { await document.fonts.load('900 64px "Archivo"'); } catch (e) {}
    var W = 1080, H = 1920, c = canvas.getContext("2d");
    canvas.width = W; canvas.height = H;
    c.fillStyle = "#16130e"; c.fillRect(0, 0, W, H);
    c.fillStyle = "#e8492a"; c.beginPath(); c.arc(110, 150, 16, 0, Math.PI * 2); c.fill();
    c.fillStyle = "#fff"; c.font = '900 54px "Archivo", sans-serif'; c.fillText("TripVibz", 142, 168);
    c.fillStyle = "#ff9b80"; c.font = '800 36px "Archivo", sans-serif';
    c.fillText(("A " + d.city + " local says").toUpperCase(), 90, 420);
    c.fillStyle = "#fff"; c.font = '900 92px "Archivo", sans-serif';
    var lines = wrapLines(c, d.text, 900).slice(0, 8), y = 540;
    lines.forEach(function (l) { c.fillText(l, 90, y); y += 108; });
    y += 20;
    c.font = '700 36px "Public Sans", sans-serif';
    [d.place, d.badge].filter(Boolean).forEach(function (t) {
      var w = c.measureText(t).width + 56;
      c.fillStyle = "#2c2821"; roundRect(c, 90, y, w, 72, 36); c.fill();
      c.fillStyle = "#fff"; c.fillText(t, 118, y + 49); y += 92;
    });
    var tot = d.ups + d.downs;
    if (tot) {
      c.fillStyle = "#fff"; c.font = '700 38px "Public Sans", sans-serif';
      c.fillText(d.ups + " locals: true", 90, 1490);
      c.textAlign = "right"; c.fillText(d.downs + ": nope", 990, 1490); c.textAlign = "left";
      c.fillStyle = "#6d8fd6"; roundRect(c, 90, 1520, 900, 22, 11); c.fill();
      c.fillStyle = "#fff"; roundRect(c, 90, 1520, Math.max(22, 900 * d.ups / tot), 22, 11); c.fill();
    }
    c.fillStyle = "#fff"; roundRect(c, 90, 1600, 440, 130, 34); c.fill();
    c.fillStyle = "#e8492a"; roundRect(c, 550, 1600, 440, 130, 34); c.fill();
    c.fillStyle = "#16130e"; c.font = '800 52px "Archivo", sans-serif'; c.textAlign = "center";
    c.fillText("True", 310, 1682); c.fillText("Nope", 770, 1682);
    c.fillStyle = "#c9c2b4"; c.font = '600 36px "Public Sans", sans-serif';
    c.fillText(d.url.replace(/^https?:\/\//, ""), 540, 1820); c.textAlign = "left";
  }
  function roundRect(c, x, y, w, h, r) {
    c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
  }

  async function shareCard(canvas, d) {
    var blob = await new Promise(function (res) { canvas.toBlob(res, "image/png"); });
    var file = blob ? new File([blob], "tripvibz-take.png", { type: "image/png" }) : null;
    var text = "A " + d.city + " local says: “" + d.text + "” True or nope?";
    if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], text: text, url: d.url }); return "shared"; } catch (e) { return "cancelled"; }
    }
    if (navigator.share) { try { await navigator.share({ text: text, url: d.url }); return "shared"; } catch (e) { return "cancelled"; } }
    if (blob) { var a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "tripvibz-take.png"; a.click(); return "downloaded"; }
    return "none";
  }

  /* ---------- sharing ---------- */

  var SITE = "https://www.tripvibz.com";
  function track(name, params) { try { if (window.gtag) window.gtag("event", name, params || {}); } catch (e) {} }

  function takeShare(p, cityName) {
    return {
      url: SITE + "/t/" + p.id,
      text: (cityName ? "A " + cityName + " local says: " : "A local says: ") + "\u201c" + p.title + "\u201d True or nope?",
      kind: "take", id: p.id
    };
  }
  function questionShare(q, city, pickedLabel) {
    return {
      url: SITE + "/" + city.slug + "/vote/?q=" + q.id,
      text: "Settle this for " + city.name + ": " + q.prompt + (pickedLabel ? " I said \u201c" + pickedLabel + ".\u201d You?" : ""),
      kind: "question", id: q.id
    };
  }

  // One tap on phones (the system share sheet: Messages, WhatsApp, Instagram, Facebook…);
  // a small menu on desktop, where there is no share sheet.
  async function share(d) {
    track("share_open", { kind: d.kind, id: d.id });
    // iPads report a desktop browser, so a touch screen counts as a phone too.
    if (navigator.share && (/Mobi|Android|iPhone|iPad/i.test(navigator.userAgent) || navigator.maxTouchPoints > 1)) {
      try { await navigator.share({ text: d.text, url: d.url }); track("share_done", { kind: d.kind, method: "native" }); return; }
      catch (e) { if (e && e.name === "AbortError") return; }   // closed the sheet on purpose; anything else falls back to the menu
    }
    shareSheet(d);
  }

  function shareLinks(d) {
    var u = encodeURIComponent(d.url), t = encodeURIComponent(d.text), both = encodeURIComponent(d.text + " " + d.url);
    return [
      ["copy", "Copy link", null],
      ["sms", "Text message", "sms:?&body=" + both],
      ["whatsapp", "WhatsApp", "https://wa.me/?text=" + both],
      ["facebook", "Facebook", "https://www.facebook.com/sharer/sharer.php?u=" + u],
      ["x", "X", "https://twitter.com/intent/tweet?text=" + t + "&url=" + u],
      ["email", "Email", "mailto:?subject=" + encodeURIComponent("True or nope?") + "&body=" + both]
    ];
  }

  function shareSheet(d) {
    var old = document.getElementById("sharesheet"); if (old) old.remove();
    var wrap = document.createElement("div");
    wrap.id = "sharesheet"; wrap.className = "sheet-wrap";
    wrap.innerHTML = '<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-h">' +
      '<div class="sheet-h" id="sheet-h">Do your friends agree?</div>' +
      '<div class="sheet-q">' + esc(d.text) + "</div>" +
      '<div class="sheet-grid">' + shareLinks(d).map(function (l) {
        return l[2]
          ? '<a class="sheet-b" data-m="' + l[0] + '" href="' + l[2] + '" target="_blank" rel="noopener">' + l[1] + "</a>"
          : '<button class="sheet-b" data-m="' + l[0] + '">' + l[1] + "</button>";
      }).join("") + "</div>" +
      '<button class="sheet-x" aria-label="Close">Close</button></div>';
    document.body.appendChild(wrap);
    function close() { wrap.remove(); document.removeEventListener("keydown", onKey); }
    function onKey(e) { if (e.key === "Escape") close(); }
    document.addEventListener("keydown", onKey);
    wrap.addEventListener("click", async function (e) {
      if (e.target === wrap || e.target.closest(".sheet-x")) return close();
      var b = e.target.closest("[data-m]"); if (!b) return;
      track("share_done", { kind: d.kind, method: b.dataset.m });
      if (b.dataset.m === "copy") {
        e.preventDefault();
        try { await navigator.clipboard.writeText(d.text + " " + d.url); TV.toast("Link copied. Paste it anywhere."); }
        catch (err) { TV.toast(d.url); }
      }
      close();
    });
    var first = wrap.querySelector(".sheet-b"); if (first) first.focus();
  }

  // Any take card on any page: the share button finds its take and city.
  document.addEventListener("click", function (e) {
    var b = e.target.closest("[data-share-take]"); if (!b) return;
    e.preventDefault();
    var card = b.closest(".take");
    var title = card ? (card.querySelector(".tt") || {}).textContent : "";
    share(takeShare({ id: b.dataset.shareTake, title: (title || "").trim() }, b.dataset.city || window.__tvCityName || ""));
  });

  /* ---------- "When to go" summary from the editors' calendar (city_events) ----------
     Month colour: avoid beats good, good beats busy. A one-off event (CES,
     Fantasy Fest) marks its month busy at most; only a season or weather can
     mark a whole month "avoid". Each line names the reason. */
  var WMON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  var SEASONAL = { season: 1, weather: 1 };
  function wCovers(e, m) { return e.start_month <= e.end_month ? (m >= e.start_month && m <= e.end_month) : (m >= e.start_month || m <= e.end_month); }
  function wMonths(e) { var out = []; for (var m = 1; m <= 12; m++) if (wCovers(e, m)) out.push(m); return out; }
  function wSev(events, m) {
    var has = {};
    (events || []).forEach(function (e) { if (wCovers(e, m)) has[e.severity === "avoid" && !SEASONAL[e.kind] ? "busy" : e.severity] = 1; });
    return has.avoid ? "avoid" : has.good ? "good" : has.busy ? "busy" : null;
  }
  function wSpan(a, b) { return a === b ? WMON[a - 1] : WMON[a - 1] + "–" + WMON[b - 1]; }
  function wRuns(events, sev) {
    var ms = [], out = [], a = null, b = null;
    for (var m = 1; m <= 12; m++) if (wSev(events, m) === sev) ms.push(m);
    ms.forEach(function (m) { if (a && m === b + 1) b = m; else { if (a) out.push([a, b]); a = b = m; } });
    if (a) out.push([a, b]);
    // join a run ending in December with one starting in January (Nov–Feb)
    if (out.length > 1 && out[0][0] === 1 && out[out.length - 1][1] === 12) { var last = out.pop(); out[0] = [last[0], out[0][1]]; }
    return out;
  }
  function wInRun(run, m) { return run[0] <= run[1] ? (m >= run[0] && m <= run[1]) : (m >= run[0] || m <= run[1]); }
  // The entries behind a run of months: most overlap first, at most two names.
  function wWhy(events, run, pick) {
    return events.filter(pick).map(function (e) {
      return { e: e, n: wMonths(e).filter(function (m) { return wInRun(run, m); }).length };
    }).filter(function (x) { return x.n; }).sort(function (x, y) { return y.n - x.n; })
      .slice(0, 2).map(function (x) { return x.e.name; });
  }
  function wLine(cls, label, items) {
    return '<div class="wl"><i class="' + cls + '"></i><div><em>' + label + "</em>" + items.join("<br>") + "</div></div>";
  }
  function whenSummary(events) {
    events = events || [];
    var lines = [];
    var best = wRuns(events, "good").map(function (r) {
      var why = wWhy(events, r, function (e) { return e.severity === "good"; });
      return "<b>" + wSpan(r[0], r[1]) + "</b>" + (why.length ? " · " + esc(why.join(", ")) : "");
    });
    var worst = wRuns(events, "avoid").map(function (r) {
      var why = wWhy(events, r, function (e) { return e.severity === "avoid" && SEASONAL[e.kind]; });
      return "<b>" + wSpan(r[0], r[1]) + "</b>" + (why.length ? " · " + esc(why.join(", ")) : "");
    });
    // Big one-off events worth planning around: the ones the editors marked avoid first.
    var plan = events.filter(function (e) { return !SEASONAL[e.kind] && (e.severity === "avoid" || e.severity === "busy"); })
      .sort(function (x, y) { return (y.severity === "avoid") - (x.severity === "avoid") || x.start_month - y.start_month; })
      .slice(0, 3).sort(function (x, y) { return x.start_month - y.start_month; })
      .map(function (e) { return "<b>" + wSpan(e.start_month, e.end_month) + "</b> · " + esc(e.name); });
    // Busy seasons that are a draw in their own right (fall leaf season, summer peak).
    var peak = events.filter(function (e) { return e.kind === "season" && e.severity === "busy"; })
      .sort(function (x, y) { return wMonths(x).length - wMonths(y).length; }).slice(0, 2)
      .sort(function (x, y) { return x.start_month - y.start_month; })
      .map(function (e) { return "<b>" + wSpan(e.start_month, e.end_month) + "</b> · " + esc(e.name); });
    if (best.length) lines.push(wLine("good", "Best", best));
    if (worst.length) lines.push(wLine("avoid", "Avoid", worst));
    if (peak.length) lines.push(wLine("busy", "Peak crowds", peak));
    // Weather that's a risk rather than a reason to stay away (red tide, sargassum, May Gray).
    var watch = events.filter(function (e) { return e.kind === "weather" && e.severity === "busy"; }).slice(0, 2)
      .map(function (e) { return "<b>" + wSpan(e.start_month, e.end_month) + "</b> · " + esc(e.name); });
    if (watch.length) lines.push(wLine("busy", "Watch for", watch));
    if (plan.length) lines.push(wLine("busy", "Plan around", plan));
    return lines.join("");
  }
  function whenStrip(events) {
    return WMON.map(function (mn, i) { var v = wSev(events, i + 1); return '<span class="' + (v || "") + '" title="' + mn + '">' + mn[0] + "</span>"; }).join("");
  }

  /* ---------- Stay22 (hotel maps + deep links) ----------
     Paid per booking. TripVibz has its OWN Stay22 account (aid "tripvibz");
     never use Miami Take's. Every placement carries a campaign label so the
     Stay22 dashboard shows which page and city a booking came from:
     tripvibz_<placement>_<city>, underscores only (Stay22 splits on hyphens). */
  var STAY22_AID = "tripvibz";
  var STAY22_COLOR = "c4391b";
  function s22campaign(placement, city) {
    return ["tripvibz", placement, city.slug].join("_").replace(/-/g, "_");
  }
  function s22where(city) { return city.name + (city.state ? ", " + city.state : ""); }
  function nextDates(month) {
    // First Friday of that month (this year, or next if it's past), 3 nights.
    var now = new Date(), y = now.getFullYear();
    if (month < now.getMonth() + 1 || (month === now.getMonth() + 1 && now.getDate() > 20)) y++;
    var d = new Date(Date.UTC(y, month - 1, 1));
    while (d.getUTCDay() !== 5) d.setUTCDate(d.getUTCDate() + 1);
    var out = new Date(d); out.setUTCDate(out.getUTCDate() + 3);
    var f = function (x) { return x.toISOString().slice(0, 10); };
    return { checkin: f(d), checkout: f(out) };
  }
  // The first month after the ones a "when to go" take warns about.
  function betterMonth(months) {
    if (!months || !months.length || months.length >= 12) return null;
    var last = Math.max.apply(null, months);
    for (var i = 1; i <= 12; i++) { var m = ((last - 1 + i) % 12) + 1; if (months.indexOf(m) < 0) return m; }
    return null;
  }
  function stay22Link(city, opts) {
    if (!STAY22_AID || !city || !city.slug) return null;
    opts = opts || {};
    var q = new URLSearchParams({ aid: STAY22_AID });
    var specific = opts.place && !/^Whole (city|island)$/i.test(opts.place);
    if (specific) q.set("address", opts.place + ", " + s22where(city));
    else if (city.lat && city.lng) { q.set("lat", city.lat); q.set("lng", city.lng); }
    else q.set("address", s22where(city));
    if (opts.checkin) { q.set("checkin", opts.checkin); q.set("checkout", opts.checkout); }
    q.set("campaign", s22campaign(opts.placement || "link", city));
    return "https://www.stay22.com/allez/roam?" + q.toString();
  }
  function stay22MapSrc(city, placement) {
    if (!STAY22_AID || !city || !city.slug) return null;
    var q = new URLSearchParams({ aid: STAY22_AID, maincolor: STAY22_COLOR, zoom: "12", campaign: s22campaign(placement, city) });
    if (city.lat && city.lng) { q.set("lat", city.lat); q.set("lng", city.lng); }
    else q.set("address", s22where(city));
    return "https://www.stay22.com/embed/gm?" + q.toString();
  }
  // Map section; the iframe only loads when scrolled near, so pages stay fast.
  function stay22MapHtml(city, placement, heading) {
    var src = stay22MapSrc(city, placement);
    if (!src) return "";
    return '<section class="s22"><h2>' + esc(heading || ("Where to stay in " + city.name)) + "</h2>" +
      "<p>Prices and availability from Booking.com, Expedia and more. TripVibz may earn a commission when you book.</p>" +
      '<div class="s22-map" data-s22-src="' + esc(src) + '"><span>Loading hotel map…</span></div></section>';
  }
  function mountStay22(root) {
    var els = (root || document).querySelectorAll("[data-s22-src]:not([data-loaded])");
    if (!els.length) return;
    var load = function (el) {
      if (el.dataset.loaded) return; el.dataset.loaded = "1";
      el.innerHTML = '<iframe title="Hotel map" loading="lazy" src="' + el.dataset.s22Src + '"></iframe>';
    };
    if (!("IntersectionObserver" in window)) { els.forEach(load); return; }
    var io = new IntersectionObserver(function (ents) {
      ents.forEach(function (e) { if (e.isIntersecting) { load(e.target); io.unobserve(e.target); } });
    }, { rootMargin: "400px" });
    els.forEach(function (el) { io.observe(el); });
  }
  // Inline hotel link on a take: dates in a better month for "when to go"
  // takes, "hotels near <place>" for place-tagged ones.
  function stay22TakeLink(p, ctx, city, placement) {
    if (!STAY22_AID || !city) return "";
    var place = placeOf(p, ctx) || "";
    var bm = p.type === "worst_times" ? betterMonth(p.months) : null;
    var href, label;
    if (bm) {
      var d = nextDates(bm);
      href = stay22Link(city, { place: place, checkin: d.checkin, checkout: d.checkout, placement: placement });
      label = "Hotels for " + MON[bm - 1] + " instead";
    } else if (place && !/^Whole (city|island)$/i.test(place)) {
      href = stay22Link(city, { place: place, placement: placement });
      label = "Hotels near " + place;
    } else return "";
    return '<a class="s22-link" href="' + esc(href) + '" target="_blank" rel="sponsored noopener">' +
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M3 21V8l9-5 9 5v13"/><path d="M9 21v-6h6v6"/></svg>' + esc(label) + "</a>";
  }

  /* ---------- email signup (newsletter) ----------
     The box only calls the email_signup() database function. An hourly job adds
     the address to Kit with a city tag. Pressing the button is the opt-in.
     The source says where the box was and, when the visit came from one of our
     emails or posts, its utm_campaign ("add_vote__abc-a-miami"), so Kit's
     "Source:" tag tells an email's sign-ups apart. Only [a-z0-9_-], at most 40
     characters, which is what email_signup() accepts. */
  var SIGNED_UP = {};
  function signupSource(placement, search) {
    var p = String(placement || "site").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 20) || "site", c = "";
    try { c = new URLSearchParams(search == null ? location.search : search).get("utm_campaign") || ""; } catch (e) {}
    c = String(c).toLowerCase().replace(/[^a-z0-9_-]/g, "");
    return c ? (p + "__" + c).slice(0, 40) : p;
  }
  function emailSignupHtml(city, source) {
    var key = (city && city.id) || "all";
    var name = city ? city.name : "your next trip";
    if (SIGNED_UP[key]) {
      return '<section class="box signup" data-signup="' + esc(source) + '"><div class="signup-done"><b>You\'re on the list.</b> We\'ll email you when ' +
        (city ? "people add something worth knowing about " + esc(name) : "there's something worth knowing") + ".</div></section>";
    }
    return '<section class="box signup" data-signup="' + esc(source) + '">' +
      '<h2>Get ' + esc(name) + ' tips by email</h2>' +
      '<div class="signup-sub">The best new takes and questions about ' + esc(name) + '. Occasional emails, unsubscribe anytime.</div>' +
      '<form class="signup-f" novalidate>' +
      '<input class="inp" type="email" name="email" autocomplete="email" inputmode="email" placeholder="you@example.com" aria-label="Email address" maxlength="254" required>' +
      '<button class="signup-btn" type="submit">Sign me up</button></form>' +
      '<div class="signup-msg" hidden></div>' +
      '<div class="signup-fine">Your email is never shown on the site. <a href="/privacy/">Privacy</a></div></section>';
  }
  function mountEmailSignup(root, city) {
    var box = root && root.querySelector("[data-signup]");
    if (!box) return;
    var form = box.querySelector("form");
    if (!form) return;
    var input = form.querySelector("input"), btn = form.querySelector("button"), msg = box.querySelector(".signup-msg");
    try {
      // Session is read locally (no network call); prefill only for real sign-ins.
      TV.sb.auth.getSession().then(function (r) {
        var u = r && r.data && r.data.session && r.data.session.user;
        if (u && !u.is_anonymous && u.email && !input.value) input.value = u.email;
      }).catch(function () {});
    } catch (e) {}
    form.onsubmit = async function (ev) {
      ev.preventDefault();
      var email = (input.value || "").trim();
      msg.hidden = false; msg.className = "signup-msg";
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { msg.textContent = "That email doesn't look right."; msg.className = "signup-msg err"; input.focus(); return; }
      btn.disabled = true; msg.textContent = "Signing you up…";
      try {
        if (!(await TV.auth.session())) throw new Error("no session");
        var source = signupSource(box.getAttribute("data-signup"));
        var out = await TV.sb.rpc("email_signup", { p_email: email, p_city: city ? city.id : null, p_source: source });
        if (out.error) throw out.error;
        SIGNED_UP[(city && city.id) || "all"] = true;
        track("email_signup", { city: city ? city.slug : "", source: source });
        box.outerHTML = emailSignupHtml(city, box.getAttribute("data-signup") || "site");
      } catch (e) {
        console.error(e);
        btn.disabled = false;
        msg.className = "signup-msg err";
        msg.textContent = /RATE_LIMITED/.test(String(e && e.message)) ? "That's enough signups for today. Try again tomorrow."
          : /BAD_EMAIL/.test(String(e && e.message)) ? "That email doesn't look right."
          : "That didn't go through. Try again in a minute.";
      }
    };
  }

  /* ---------- vibes ----------
     Who a recommendation is for and what kind of time it is (migration
     20261105200000_vibes.sql; the list below mirrors public.vibes and
     tests/static.mjs checks they match). Only "Do this" takes and "It depends"
     answers take a vibe, and restaurants through the Top 3 picker; warnings and
     timing never do. A vibe shows on an item once VIBE_SHOW_AT different people
     gave it; your own vibes always show to you. Before the migration runs the
     tables are missing, the queries come back empty and nothing shows. */
  var VIBES = [
    { slug: "first-timer",    label: "First-timer",    kind: "who",  takes: true,  rests: true },
    { slug: "date-night",     label: "Date night",     kind: "who",  takes: true,  rests: true },
    { slug: "with-the-kids",  label: "With the kids",  kind: "who",  takes: true,  rests: true },
    { slug: "the-parents",    label: "The parents",    kind: "who",  takes: true,  rests: true },
    { slug: "the-group-chat", label: "The group chat", kind: "who",  takes: true,  rests: true },
    { slug: "solo",           label: "Solo",           kind: "who",  takes: true,  rests: true },
    { slug: "chill",          label: "Chill",          kind: "mood", takes: true,  rests: true },
    { slug: "loud-and-late",  label: "Loud and late",  kind: "mood", takes: true,  rests: true },
    { slug: "dressy",         label: "Dressy",         kind: "mood", takes: false, rests: true },
    { slug: "cheap-and-good", label: "Cheap and good", kind: "mood", takes: true,  rests: true },
    { slug: "old-school",     label: "Old-school",     kind: "mood", takes: true,  rests: true },
    { slug: "worth-the-wait", label: "Worth the wait", kind: "mood", takes: false, rests: true }
  ];
  var VIBE_BY = {}; VIBES.forEach(function (v, i) { v.sort = i; VIBE_BY[v.slug] = v; });
  var VIBE_KINDS = { hidden_gem: 1, take: 1 };
  var VIBE_SHOW_AT = 2, VIBE_MAX = 2;
  function vibesFor(target) { return VIBES.filter(function (v) { return target === "restaurant" ? v.rests : v.takes; }); }
  // counts {slug: people}, mine [slug] -> what shows, most people first.
  function vibeShown(counts, mine) {
    counts = counts || {}; mine = mine || [];
    return VIBES.filter(function (v) { return (counts[v.slug] || 0) >= VIBE_SHOW_AT || mine.indexOf(v.slug) >= 0; })
      .map(function (v) { return { v: v, n: counts[v.slug] || 0, mine: mine.indexOf(v.slug) >= 0 }; })
      .sort(function (a, b) { return b.n - a.n || a.v.sort - b.v.sort; });
  }
  // Read-only chips ("Date night · 4") for restaurants and pre-rendered lists.
  function vibeTagsHtml(counts, mine, max) {
    var s = vibeShown(counts, mine).slice(0, max || 3);
    return s.length ? '<div class="vibes ro">' + s.map(function (x) {
      return '<span class="vibe">' + esc(x.v.label) + (x.n ? " · " + x.n : "") + "</span>"; }).join("") + "</div>" : "";
  }
  // A chip row to pick up to two vibes (add page, Top 3 picker). data-pick-vibe="<key>:<slug>".
  function vibePickHtml(key, selected, target) {
    selected = selected || [];
    var all = vibesFor(target);
    var who = all.filter(function (v) { return v.kind === "who"; }), mood = all.filter(function (v) { return v.kind === "mood"; });
    var chip = function (v) { return '<button type="button" class="vibe pick" data-pick-vibe="' + esc(key) + ":" + v.slug + '" aria-pressed="' + (selected.indexOf(v.slug) >= 0) + '">' + esc(v.label) + "</button>"; };
    var moodOpen = selected.some(function (sl) { return VIBE_BY[sl] && VIBE_BY[sl].kind === "mood"; });
    return '<div class="vibes pickrow" data-vibe-key="' + esc(key) + '">' + who.map(chip).join("") +
      (moodOpen ? mood.map(chip).join("") : '<button type="button" class="vibe more" data-more-vibes="' + esc(key) + '">More…</button>') + "</div>";
  }
  // Toggle a slug in a picked list, max two. Returns the new list, or null when full.
  function togglePick(list, slug) {
    list = (list || []).slice();
    var i = list.indexOf(slug);
    if (i >= 0) { list.splice(i, 1); return list; }
    if (list.length >= VIBE_MAX) return null;
    list.push(slug); return list;
  }
  // Pre-pick mood row expansion lives on the row itself (no re-render needed).
  function expandMood(btn, target) {
    var row = btn.closest(".pickrow"); if (!row) return;
    var key = row.dataset.vibeKey, picked = [];
    row.querySelectorAll("[aria-pressed=true]").forEach(function (b) { picked.push(b.dataset.pickVibe.split(":")[1]); });
    var html = vibePickHtml(key, picked, target);
    var tmp = document.createElement("div"); tmp.innerHTML = html;
    var fresh = tmp.firstChild;
    fresh.querySelector(".more") && fresh.querySelector(".more").remove();
    vibesFor(target).filter(function (v) { return v.kind === "mood"; }).forEach(function (v) {
      if (!fresh.querySelector('[data-pick-vibe="' + key + ":" + v.slug + '"]')) {
        var b = document.createElement("button"); b.type = "button"; b.className = "vibe pick";
        b.dataset.pickVibe = key + ":" + v.slug; b.setAttribute("aria-pressed", "false"); b.textContent = v.label; fresh.appendChild(b);
      }
    });
    row.replaceWith(fresh);
  }

  // On a take card: what shows, plus a button to add yours.
  var VREG = {};
  function vibeRowHtml(p, ctx) {
    if (!VIBE_KINDS[p.type] || p.status === "pending") return "";
    VREG[p.id] = { p: p, ctx: ctx };
    var counts = (ctx.vibes && ctx.vibes[p.id]) || {}, mine = (ctx.myVibes && ctx.myVibes[p.id]) || [];
    var open = ctx._vibeOpen === p.id;
    var list = open ? vibesFor("take").map(function (v) { return { v: v, n: counts[v.slug] || 0, mine: mine.indexOf(v.slug) >= 0 }; }) : vibeShown(counts, mine);
    return '<div class="vibes" data-vibes-for="' + p.id + '">' + list.map(function (x) {
      return '<button type="button" class="vibe" data-vibe="' + x.v.slug + '" data-vid="' + p.id + '" aria-pressed="' + x.mine + '">' +
        esc(x.v.label) + (x.n >= VIBE_SHOW_AT ? ' <span class="vn">' + x.n + "</span>" : "") + "</button>"; }).join("") +
      '<button type="button" class="vibe add" data-vibe-more="' + p.id + '" aria-expanded="' + open + '">' +
        (open ? "Done" : list.length ? "+ Vibe" : "What's the vibe?") + "</button></div>";
  }
  function redrawVibes(id) {
    var r = VREG[id]; if (!r) return;
    document.querySelectorAll('[data-vibes-for="' + id + '"]').forEach(function (el) { el.outerHTML = vibeRowHtml(r.p, r.ctx); });
  }
  async function castVibe(p, ctx, slug) {
    ctx.vibes = ctx.vibes || {}; ctx.myVibes = ctx.myVibes || {};
    var mine = ctx.myVibes[p.id] || [], had = mine.indexOf(slug) >= 0;
    if (!had && mine.length >= VIBE_MAX) { TV.toast("Two vibes each. Tap one of yours to swap it."); return; }
    if (!(await auth.session())) { TV.toast("That vibe didn't save"); return; }
    var counts = ctx.vibes[p.id] = ctx.vibes[p.id] || {};
    ctx.myVibes[p.id] = had ? mine.filter(function (x) { return x !== slug; }) : mine.concat(slug);
    counts[slug] = Math.max(0, (counts[slug] || 0) + (had ? -1 : 1));
    redrawVibes(p.id);
    var r = had
      ? await sb.from("vibe_tags").delete().eq("user_id", auth.me.id).eq("post_id", p.id).eq("vibe", slug)
      : await sb.from("vibe_tags").insert({ user_id: auth.me.id, vibe: slug, post_id: p.id });
    if (r.error) {
      console.error(r.error);
      ctx.myVibes[p.id] = mine; counts[slug] = Math.max(0, (counts[slug] || 0) + (had ? 1 : -1)); redrawVibes(p.id);
      TV.toast(/RATE_LIMITED/.test(r.error.message || "") ? "That's a lot of vibes for one day. Try tomorrow." : "That vibe didn't save");
      return;
    }
    track("vibe_tag", { vibe: slug, on: "take", off: had ? 1 : 0 });
  }
  document.addEventListener("click", function (e) {
    var more = e.target.closest("[data-vibe-more]");
    if (more) { var r = VREG[more.dataset.vibeMore]; if (!r) return; r.ctx._vibeOpen = r.ctx._vibeOpen === r.p.id ? null : r.p.id; redrawVibes(r.p.id); return; }
    var b = e.target.closest("[data-vibe]");
    if (b) { var x = VREG[b.dataset.vid]; if (x) castVibe(x.p, x.ctx, b.dataset.vibe); }
  });
  // Restaurant tags for a city: counts per restaurant + my own.
  async function loadRestaurantVibes(cityId) {
    var r = await Promise.all([
      sb.from("restaurant_vibes").select("restaurant_id,vibe,people").eq("city_id", cityId),
      auth.me ? sb.from("vibe_tags").select("restaurant_id,vibe").eq("user_id", auth.me.id).eq("city_id", cityId).not("restaurant_id", "is", null) : { data: [] }
    ]);
    var out = { counts: {}, mine: {} };
    (r[0].data || []).forEach(function (x) { (out.counts[x.restaurant_id] = out.counts[x.restaurant_id] || {})[x.vibe] = x.people; });
    (r[1].data || []).forEach(function (x) { (out.mine[x.restaurant_id] = out.mine[x.restaurant_id] || []).push(x.vibe); });
    return out;
  }
  // Replace my vibes on a set of items (Top 3 save, a new take). want: {itemId: [slug]}; col: post_id | restaurant_id.
  async function saveMyVibes(col, want, cityId) {
    if (!auth.me) return true;
    var ids = Object.keys(want);
    var cur = col === "restaurant_id" && cityId
      ? await sb.from("vibe_tags").select("id,restaurant_id,vibe").eq("user_id", auth.me.id).eq("city_id", cityId).not("restaurant_id", "is", null)
      : ids.length ? await sb.from("vibe_tags").select("id," + col + ",vibe").eq("user_id", auth.me.id).in(col, ids) : { data: [] };
    if (cur.error) return false;              // tables not there yet
    var have = cur.data || [];
    var drop = have.filter(function (x) { return (want[x[col]] || []).indexOf(x.vibe) < 0; }).map(function (x) { return x.id; });
    var add = [];
    ids.forEach(function (id) { (want[id] || []).forEach(function (sl) {
      if (!have.some(function (x) { return x[col] === id && x.vibe === sl; })) { var row = { user_id: auth.me.id, vibe: sl }; row[col] = id; add.push(row); } }); });
    if (drop.length) { var d = await sb.from("vibe_tags").delete().in("id", drop); if (d.error) return false; }
    if (add.length) { var a = await sb.from("vibe_tags").insert(add); if (a.error) { console.error(a.error); return false; } }
    if (add.length) track("vibe_tag", { on: col === "post_id" ? "take" : "restaurant", n: add.length });
    return true;
  }

  window.TV2 = {
    emailSignupHtml: emailSignupHtml, mountEmailSignup: mountEmailSignup, signupSource: signupSource,
    KIND: KIND, TENURE: TENURE, MON: MON, ICON: ICON, POST_COLS: POST_COLS,
    tenureBadge: tenureBadge, localBadge: localBadge, monthsLabel: monthsLabel, shortName: shortName,
    loadCity: loadCity, hydrate: hydrate, sortPosts: sortPosts, isSplit: isSplit, placeOf: placeOf,
    takeHtml: takeHtml, castVote: castVote, stay22Link: stay22Link, stay22TakeLink: stay22TakeLink, stay22MapHtml: stay22MapHtml, mountStay22: mountStay22, whenSummary: whenSummary, whenStrip: whenStrip, monthSeverity: wSev,
    loadQuestions: loadQuestions, qTotal: qTotal, answer: answer, qOptionsHtml: qOptionsHtml,
    prepareClaim: prepareClaim, finishClaim: finishClaim, signInForBadge: signInForBadge, saveTenure: saveTenure,
    drawShareCard: drawShareCard, shareCard: shareCard, ago: ago, answerKind: answerKind, loadPosts: loadPosts, POST_COLS_X: POST_COLS_X,
    share: share, takeShare: takeShare, questionShare: questionShare, shareLinks: shareLinks, track: track,
    VIBES: VIBES, VIBE_BY: VIBE_BY, VIBE_KINDS: VIBE_KINDS, VIBE_SHOW_AT: VIBE_SHOW_AT, vibesFor: vibesFor, vibeShown: vibeShown, vibeTagsHtml: vibeTagsHtml,
    vibePickHtml: vibePickHtml, togglePick: togglePick, expandMood: expandMood, loadRestaurantVibes: loadRestaurantVibes, saveMyVibes: saveMyVibes
  };
})();
