/* ==========================================================================
   TripVibz — "Going somewhere next?" on the question page (add.html only).

   People who answer a city's questions mostly live there, so hotels in that
   city are no use to them. After their first answer of the visit, a small block
   under that question asks where they're going next and opens hotels there for
   the dates they pick. Shown once per page, never before an answer.

   assets/v2.js says when an answer was saved (the "tv:answered" event). The
   question page redraws its list on every tap; the block is put back under the
   same question each time, so a picked city and dates survive.
   ========================================================================== */
(function () {
  "use strict";

  // First three that aren't the city on screen. tests/static.mjs checks each against the live list.
  var SUGGESTED = [
    { slug: "savannah", name: "Savannah", state: "GA" }, { slug: "new-orleans", name: "New Orleans", state: "LA" },
    { slug: "new-york", name: "New York", state: "NY" }, { slug: "nashville", name: "Nashville", state: "TN" }
  ];
  var PLACEMENT = "next_trip";      // campaign label: tripvibz_next_trip_<city>
  var AHEAD_DAYS = 21, NIGHTS = 3;  // dates to start from: the first Friday at least three weeks out, three nights

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function iso(d) { return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2); }
  function isDay(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")); }
  function addDays(day, n) { var p = day.split("-"); return iso(new Date(+p[0], +p[1] - 1, +p[2] + n)); }

  function suggestions(slug) { return SUGGESTED.filter(function (c) { return c.slug !== slug; }).slice(0, 3); }
  function startDates(now) {
    var d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + AHEAD_DAYS);
    while (d.getDay() !== 5) d.setDate(d.getDate() + 1);
    return { checkin: iso(d), checkout: addDays(iso(d), NIGHTS) };
  }
  // A stay that makes sense, or null: check-in today or later, check-out after it.
  function cleanDates(d, today) {
    if (!d || !isDay(d.checkin) || d.checkin < today) return null;
    return { checkin: d.checkin, checkout: isDay(d.checkout) && d.checkout > d.checkin ? d.checkout : addDays(d.checkin, 1) };
  }

  function blockHtml(slug) {
    return '<div class="nx-k">Going somewhere next?</div>' +
      '<p class="nx-sub">Pick a city to see hotels for your dates.</p>' +
      '<div class="wrapchips">' + suggestions(slug).map(function (c) {
        return '<button type="button" class="chip" data-nx="' + esc(c.slug) + '" aria-pressed="false">' + esc(c.name) + "</button>";
      }).join("") + '<button type="button" class="chip" data-nx-all aria-pressed="false">All cities</button></div>' +
      '<div class="nx-all" hidden></div><div class="nx-pick" hidden></div>' +
      '<p class="nx-fine">Paid links: TripVibz may earn a commission when you book.</p>';
  }
  function pickHtml(city, dates, today) {
    return '<div class="nx-dates"><label>Check-in<input type="date" name="checkin" value="' + dates.checkin + '" min="' + today + '"></label>' +
      '<label>Check-out<input type="date" name="checkout" value="' + dates.checkout + '" min="' + addDays(dates.checkin, 1) + '"></label></div>' +
      '<a class="btn-primary nx-go" target="_blank" rel="noopener sponsored">See hotels in ' + esc(city.name) + "</a>";
  }

  function mount(TV, T2, here) {
    var box = document.createElement("section");
    box.className = "card nx"; box.id = "next-trip"; box.setAttribute("aria-label", "Going somewhere next?");
    box.innerHTML = blockHtml(here);
    var all = box.querySelector(".nx-all"), pick = box.querySelector(".nx-pick");
    var known = {}, city = null, today = iso(new Date()), dates = startDates(new Date());
    SUGGESTED.forEach(function (c) { known[c.slug] = c; });

    function link() {
      var a = pick.querySelector("a"), url = city && T2.stay22Link(city, { placement: PLACEMENT, checkin: dates.checkin, checkout: dates.checkout });
      if (a && url) a.href = url;
    }
    function press(b) { Array.prototype.forEach.call(box.querySelectorAll(".chip"), function (x) { x.setAttribute("aria-pressed", String(x === b)); }); }
    function choose(slug) {
      city = known[slug] || null;
      pick.hidden = !city;
      if (!city) { pick.innerHTML = ""; return; }
      pick.innerHTML = pickHtml(city, dates, today);
      link();
      T2.track("next_trip_city", { city: here, to: city.slug });
    }
    // Every city on the site, asked for only when someone wants it.
    async function showAll(b) {
      press(b); choose(""); all.hidden = false;
      if (all.querySelector("select")) { choose(all.querySelector("select").value); return; }
      all.textContent = "Loading cities…";
      var r = null;
      try { r = await TV.sb.from("cities").select("name,state,slug").order("name"); } catch (e) { /* no answer: said below */ }
      var list = TV.liveCities((r && r.data) || []).filter(function (c) { return c.slug !== here; });
      if (!list.length) { all.textContent = "The list didn't load. Tap All cities to try again."; return; }
      list.forEach(function (c) { known[c.slug] = { slug: c.slug, name: c.name, state: c.state }; });
      all.innerHTML = '<select class="nx-select" aria-label="Where are you going?"><option value="">Choose a city</option>' + list.map(function (c) {
        return '<option value="' + esc(c.slug) + '">' + esc(c.name + (c.state ? ", " + c.state : "")) + "</option>";
      }).join("") + "</select>";
    }

    box.addEventListener("click", function (e) {
      var b = e.target.closest("button"); if (!b) return;
      if (b.hasAttribute("data-nx-all")) { showAll(b); return; }
      if (b.hasAttribute("data-nx")) { press(b); all.hidden = true; choose(b.getAttribute("data-nx")); }
    });
    box.addEventListener("change", function (e) {
      if (e.target.matches("select")) { choose(e.target.value); return; }
      var cin = pick.querySelector('[name="checkin"]'), cout = pick.querySelector('[name="checkout"]');
      if (!cin || !cout) return;
      var d = cleanDates({ checkin: cin.value, checkout: cout.value }, today);
      if (!d) { cin.value = dates.checkin; return; }   // cleared or in the past: keep the dates that worked
      dates = d; cout.min = addDays(d.checkin, 1); cout.value = d.checkout;
      link();
    });
    return box;
  }

  window.TVNextTrip = { SUGGESTED: SUGGESTED, suggestions: suggestions, startDates: startDates, cleanDates: cleanDates, blockHtml: blockHtml };

  var TV = window.TV, T2 = window.TV2, root = document.getElementById("root");
  if (!TV || !T2 || !root || !("MutationObserver" in window)) return;
  var box = null, under = null;
  function place() {
    var card = under && Array.prototype.find.call(root.querySelectorAll("#qlist [data-q]"), function (c) { return c.getAttribute("data-q") === under; });
    if (card && card.nextElementSibling !== box) card.after(box);
  }
  document.addEventListener("tv:answered", function (e) {
    if (box) return;   // once per page, under the first question answered
    under = String(e.detail && e.detail.question || "");
    if (!under) return;
    box = mount(TV, T2, TV.parseRoute().city);
    place();
    new MutationObserver(place).observe(root, { childList: true, subtree: true });
  });
})();
