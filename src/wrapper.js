/*!
 * MCHB – Moneycontrol header bidding wrapper
 * Hooks GPT display()/refresh() so every eligible slot runs a Prebid auction
 * before GAM is called. Banner only. Needs window.MCHB_CONFIG and the Prebid
 * build (global name = config.prebidGlobal) on the page.
 *
 * Load order on the page: this bundle must load BEFORE the page's own GPT
 * setup code (before googletag.enableServices()).
 */
(function (w) {
  "use strict";

  if (w.MCHB && w.MCHB.loaded) return;

  /* External bidders (e.g. Amazon A9). Same API as OpenWrap's OWT object, so
   * existing page code keeps working:
   *   id = OWT.registerExternalBidders([elementId, ...]);
   *   ... apstag.setDisplayBids(); OWT.notifyExternalBiddingComplete(id);
   * An auction waits for registered external bidders on its slots (up to the failsafe). */
  var ext = {}, extSeq = 0;
  var OWT = w.OWT = w.OWT || {};
  OWT.registerExternalBidders = function (slotIds) {
    var id = "mchb_ext_" + (++extSeq);
    ext[id] = { slots: (slotIds || []).slice(), done: false, waiters: [] };
    return id;
  };
  OWT.notifyExternalBiddingComplete = function (id) {
    var e = ext[id];
    if (!e || e.done) return;
    e.done = true;
    e.waiters.splice(0).forEach(function (f) { try { f(); } catch (x) {} });
  };

  /* Page hook: set window.MCHB_onLoad = loadGpt before this script, so GPT is
   * only loaded after the wrapper (as OpenWrap's PWT.jsLoaded did). */
  function ready() {
    var f = w.MCHB_onLoad;
    if (typeof f === "function") { w.MCHB_onLoad = null; try { f(); } catch (e) {} }
  }

  var CFG = w.MCHB_CONFIG;
  if (!CFG) { if (w.console) console.warn("[MCHB] MCHB_CONFIG missing – wrapper disabled"); ready(); return; }

  var qs = "";
  try { qs = w.location.search || ""; } catch (e) {}
  function flag(name) {
    if (new RegExp("[?&]" + name + "=1").test(qs)) return true;
    try { return w.localStorage.getItem(name) === "1"; } catch (e) { return false; }
  }
  var DEBUG = flag("mchb_debug");
  var MOCK = flag("mchb_mock");
  var DISABLED = flag("mchb_off");

  function log() {
    if (!DEBUG || !w.console) return;
    var a = Array.prototype.slice.call(arguments);
    a.unshift("%c[MCHB]", "color:#0a7;font-weight:bold");
    console.log.apply(console, a);
  }

  var PB_NAME = CFG.prebidGlobal || "mcpbjs";
  var pb = w[PB_NAME] = w[PB_NAME] || {};
  pb.que = pb.que || [];
  var gt = w.googletag = w.googletag || {};
  gt.cmd = gt.cmd || [];

  var api = w.MCHB = {
    loaded: true,
    version: CFG.version,
    config: CFG,
    auctions: [],
    log: log
  };

  if (DISABLED) { log("disabled via mchb_off=1"); ready(); return; }

  /* ---------------- Prebid config ---------------- */

  function assign(t) {
    for (var i = 1; i < arguments.length; i++) {
      var s = arguments[i];
      if (s) for (var k in s) if (Object.prototype.hasOwnProperty.call(s, k)) t[k] = s[k];
    }
    return t;
  }

  pb.que.push(function () {
    var c = assign({}, CFG.prebidConfig || {}, {
      priceGranularity: CFG.priceGranularity,
      userSync: CFG.userSync
    });
    if (DEBUG) c.debug = true;
    pb.setConfig(c);

    pb.bidderSettings = pb.bidderSettings || {};
    (CFG.storageAllowed || []).forEach(function (b) {
      pb.bidderSettings[b] = assign({}, pb.bidderSettings[b], { storageAllowed: true });
    });

    if (MOCK) {
      // Needs the "debugging" module in the Prebid build.
      pb.setConfig({
        debugging: {
          enabled: true,
          intercept: [{
            when: {},
            then: {
              cpm: 1.5,
              ad: '<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;' +
                  'background:#e8f5e9;border:1px dashed #0a7;font:600 13px sans-serif;color:#0a7">MCHB mock bid</div>'
            }
          }]
        }
      });
      log("mock bids ON (mchb_mock=1)");
    }
    log("Prebid configured", pb.version || "");
  });

  /* ---------------- slot → ad unit ---------------- */

  // GAM ad unit codes are case-insensitive (pages use both MC_ENG_DESKTOP and MC_ENG_Desktop)
  function profileFor(path) {
    var ps = CFG.profiles || [], lp = path.toLowerCase();
    for (var i = 0; i < ps.length; i++) if (lp.indexOf(String(ps[i].pathPrefix).toLowerCase()) === 0) return ps[i];
    return null;
  }

  // byAdUnit keys are "<ad unit path>@<W>x<H>" (as in OpenWrap); index them lower-cased once
  function adUnitIndex(b) {
    if (!b._idx) {
      b._idx = {};
      for (var k in b.byAdUnit) if (Object.prototype.hasOwnProperty.call(b.byAdUnit, k)) b._idx[k.toLowerCase()] = b.byAdUnit[k];
    }
    return b._idx;
  }

  function slotSizes(slot) {
    var raw = [];
    try { raw = slot.getSizes(w.innerWidth, w.innerHeight) || []; } catch (e) {}
    if (!raw.length) { try { raw = slot.getSizes() || []; } catch (e) {} }
    var out = [];
    raw.forEach(function (s) {
      if (s && typeof s.getWidth === "function") out.push([s.getWidth(), s.getHeight()]);
    });
    return out;
  }

  function buildAdUnit(slot) {
    var path = slot.getAdUnitPath();
    var prof = profileFor(path);
    if (!prof) return null;
    var allowed = {};
    (prof.sizes || []).forEach(function (s) { allowed[s[0] + "x" + s[1]] = true; });
    var sizes = slotSizes(slot).filter(function (s) { return allowed[s[0] + "x" + s[1]]; });
    if (!sizes.length) return null;

    var bids = [];
    var bidders = prof.bidders || {};
    Object.keys(bidders).forEach(function (code) {
      var b = bidders[code];
      if (!b || b.enabled === false) return;
      if (b.byAdUnit || b.bySize || b.adSlotFromSize) {
        // one bid per size: ad-unit specific IDs first, then size IDs
        var idx = b.byAdUnit ? adUnitIndex(b) : null;
        sizes.forEach(function (s) {
          var sz = s[0] + "x" + s[1];
          var p = (idx && idx[(path + "@" + sz).toLowerCase()]) || (b.bySize && b.bySize[sz]) ||
                  (b.adSlotFromSize ? { adSlot: sz + "@" + sz } : null); // PubMatic OpenWrap-style adSlot
          if (p) bids.push({ bidder: code, params: assign({}, b.params, p) });
        });
      } else if (b.params) {
        bids.push({ bidder: code, params: assign({}, b.params) });
      }
    });
    if (!bids.length) return null;

    return {
      code: slot.getSlotElementId(),
      mediaTypes: { banner: { sizes: sizes } },
      bids: bids,
      _profile: prof.name,
      _path: path
    };
  }

  /* ---------------- auction ---------------- */

  var origRefresh = null;
  var pubads = null;

  function callGam(slots, opts) {
    if (!slots.length) return;
    log("GAM refresh", slots.map(function (s) { return s.getSlotElementId(); }));
    if (opts === undefined) origRefresh.call(pubads, slots);
    else origRefresh.call(pubads, slots, opts);
  }

  function pendingExtFor(ids) {
    return Object.keys(ext).map(function (k) { return ext[k]; }).filter(function (e) {
      return !e.done && e.slots.some(function (id) { return ids.indexOf(id) !== -1; });
    });
  }

  function runAuction(slots, opts) {
    var units = [], waitSlots = [], now = [];
    slots.forEach(function (s) {
      var u = buildAdUnit(s);
      if (u) { units.push(u); waitSlots.push(s); }
      else if (pendingExtFor([s.getSlotElementId()]).length) waitSlots.push(s); // A9-only slot
      else now.push(s);
    });
    if (now.length) callGam(now, opts);
    if (!waitSlots.length) return;

    var codes = units.map(function (u) { return u.code; });
    var ids = waitSlots.map(function (s) { return s.getSlotElementId(); });
    var rec = { at: Date.now(), codes: codes, profiles: units.map(function (u) { return u._profile; }), state: "running" };
    api.auctions.push(rec);
    if (api.auctions.length > 50) api.auctions.shift();
    log("auction start", codes, "slots", ids);

    var finished = false;
    function finish(reason) {
      if (finished) return;
      finished = true;
      clearTimeout(failsafe);
      rec.state = reason;
      rec.ms = Date.now() - rec.at;
      try {
        if (codes.length && typeof pb.setTargetingForGPTAsync === "function") pb.setTargetingForGPTAsync(codes);
      } catch (e) { log("setTargeting failed", e); }
      log("auction " + reason + " in " + rec.ms + "ms");
      callGam(waitSlots, opts);
    }
    var failsafe = setTimeout(function () { finish("failsafe"); }, CFG.failsafeTimeout || 2500);

    // wait for Prebid (if any HB units) + external bidders (A9) registered for these slots
    var pendingExt = pendingExtFor(ids);
    var waiting = (units.length ? 1 : 0) + pendingExt.length;
    if (pendingExt.length) log("waiting for " + pendingExt.length + " external bidder group(s)");
    function partDone() { if (--waiting === 0) finish("done"); }
    pendingExt.forEach(function (e) { e.waiters.push(partDone); });
    if (!units.length) return;

    pb.que.push(function () {
      try {
        pb.removeAdUnit(codes);
        var clean = units.map(function (u) {
          return { code: u.code, mediaTypes: u.mediaTypes, bids: u.bids };
        });
        pb.requestBids({
          adUnits: clean,
          timeout: CFG.timeout || 1200,
          bidsBackHandler: function () { partDone(); }
        });
      } catch (e) {
        log("requestBids failed", e);
        finish("error");
      }
    });
  }

  /* ---------------- batching ---------------- */

  var queue = [], timer = null;

  function enqueue(slots, opts) {
    slots.forEach(function (s) { queue.push({ slot: s, opts: opts }); });
    if (!timer) timer = setTimeout(flush, CFG.batchDelay || 30);
  }

  function flush() {
    timer = null;
    if (!gt.pubadsReady) { timer = setTimeout(flush, 50); return; }
    var items = queue; queue = [];
    var groups = [];
    items.forEach(function (it) {
      var g = null;
      for (var i = 0; i < groups.length; i++) if (groups[i].opts === it.opts) { g = groups[i]; break; }
      if (!g) { g = { opts: it.opts, slots: [] }; groups.push(g); }
      if (g.slots.indexOf(it.slot) === -1) g.slots.push(it.slot);
    });
    groups.forEach(function (g) { runAuction(g.slots, g.opts); });
  }

  /* ---------------- GPT hooks ---------------- */

  function findSlots(arg) {
    var all = pubads.getSlots();
    if (!arg) return [];
    if (typeof arg.getSlotElementId === "function") return [arg];
    var id = typeof arg === "string" ? arg : arg.id;
    return all.filter(function (s) { return s.getSlotElementId() === id; });
  }

  function hookGpt() {
    pubads = gt.pubads();
    if (gt.pubadsReady && !pubads.isInitialLoadDisabled()) {
      if (w.console) console.warn("[MCHB] loaded after enableServices(); first ads will load without header bidding");
    }
    pubads.disableInitialLoad();
    origRefresh = pubads.refresh;

    pubads.refresh = function (slots, opts) {
      var list = slots ? slots.slice() : pubads.getSlots().slice();
      enqueue(list, opts);
    };

    var origDisplay = gt.display;
    gt.display = function (arg) {
      var r = origDisplay.apply(this, arguments);
      try { enqueue(findSlots(arg)); } catch (e) { log("display hook error", e); }
      return r;
    };

    api.refresh = function (slots, opts) { enqueue(slots || pubads.getSlots().slice(), opts); };
    log("GPT hooked (v" + CFG.version + ")");
  }
  // Run before anything the page already queued (so disableInitialLoad comes
  // before the page's enableServices), or immediately if GPT is already up.
  if (Array.isArray(gt.cmd)) gt.cmd.unshift(hookGpt); else gt.cmd.push(hookGpt);

  ready();
})(window);
