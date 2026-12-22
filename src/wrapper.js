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
  var ext = {}, extSeq = 0, EXT_TTL = (w.MCHB_CONFIG && w.MCHB_CONFIG.externalExpiry) || 30000;
  var OWT = w.OWT = w.OWT || {};
  OWT.registerExternalBidders = function (slotIds) {
    var id = "mchb_ext_" + (++extSeq);
    ext[id] = { slots: (slotIds || []).slice(), at: Date.now(), waiters: [] };
    // never notified (page error, background tab): settle it ourselves so nothing waits on it forever
    setTimeout(function () {
      if (ext[id]) { log("external bidder group " + id + " expired without notify"); OWT.notifyExternalBiddingComplete(id); }
    }, EXT_TTL);
    return id;
  };
  OWT.notifyExternalBiddingComplete = function (id) {
    var e = ext[id];
    if (!e) return;
    delete ext[id];               // done: nothing needs it any more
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
  function qaHost(list) {
    var h = "";
    try { h = String(w.location.hostname || ""); } catch (e) {}
    return list.some(function (p) {
      p = String(p);
      return p.indexOf("*.") === 0 ? (h === p.slice(2) || h.slice(-(p.length - 1)) === p.slice(1)) : h === p;
    });
  }
  function flag(name) {
    if (new RegExp("[?&]" + name + "=1").test(qs)) return true;
    try { return w.localStorage.getItem(name) === "1"; } catch (e) { return false; }
  }
  var DEBUG = flag("mchb_debug");
  var MOCK = flag("mchb_mock");
  if (MOCK && !qaHost(CFG.mockHosts || ["localhost", "127.0.0.1", ""])) {
    MOCK = false;
    if (w.console) console.warn("[MCHB] mchb_mock ignored on this host (only allowed on config.mockHosts)");
  }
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
  // "/1039154,21751243814/..." (MCM child network) -> "/1039154/..."
  function normPath(path) { return String(path || "").replace(/^\/(\d+),\d+\//, "/$1/"); }

  function profileFor(path) {
    var ps = CFG.profiles || [], lp = normPath(path).toLowerCase();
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
    // Viewport-aware sizes (size mapping). An EMPTY array is valid: the page has switched the
    // slot off at this viewport, so don't fall back. Fall back only if the call fails.
    var raw = null;
    try { raw = slot.getSizes(w.innerWidth, w.innerHeight); } catch (e) { raw = null; }
    if (!Array.isArray(raw)) { try { raw = slot.getSizes(); } catch (e) { raw = null; } }
    if (!Array.isArray(raw)) raw = [];
    var out = [];
    raw.forEach(function (s) {
      if (s && typeof s.getWidth === "function") out.push([s.getWidth(), s.getHeight()]);
    });
    return out;
  }

  // Returns Prebid ad units for a slot: one single-size unit per size, all sharing the slot's
  // element id as code ("twin" ad units), so each bidder request carries exactly one size and
  // GAM header bidding still sees one code per GPT slot. Returns [] if the slot is not eligible.
  function buildAdUnits(slot) {
    var path = normPath(slot.getAdUnitPath());
    var prof = profileFor(path);
    if (!prof) return [];
    var allowed = {};
    (prof.sizes || []).forEach(function (s) { allowed[s[0] + "x" + s[1]] = true; });
    var sizes = slotSizes(slot).filter(function (s) { return allowed[s[0] + "x" + s[1]]; });
    if (!sizes.length) return [];

    var code = slot.getSlotElementId();
    var perSize = {}, anySize = [];
    sizes.forEach(function (s) { perSize[s[0] + "x" + s[1]] = []; });
    var bidders = prof.bidders || {};
    Object.keys(bidders).forEach(function (bc) {
      var b = bidders[bc];
      if (!b || b.enabled === false) return;
      if (b.byAdUnit || b.bySize || b.adSlotFromSize) {
        // ad-unit specific IDs first, then size IDs
        var idx = b.byAdUnit ? adUnitIndex(b) : null;
        sizes.forEach(function (s) {
          var sz = s[0] + "x" + s[1];
          var p = (idx && idx[(path + "@" + sz).toLowerCase()]) || (b.bySize && b.bySize[sz]) ||
                  (b.adSlotFromSize ? { adSlot: sz + "@" + sz } : null); // PubMatic OpenWrap-style adSlot
          if (p) {
            var prm = assign({}, b.params, p);
            if (b.sizeParam) prm.size = [s[0], s[1]];
            perSize[sz].push({ bidder: bc, params: prm });
          }
        });
      } else if (b.params) {
        anySize.push({ bidder: bc, params: assign({}, b.params) });   // bidder without size IDs: all sizes
      }
    });

    var units = [];
    sizes.forEach(function (s) {
      var bids = perSize[s[0] + "x" + s[1]];
      if (bids.length) units.push({ code: code, mediaTypes: { banner: { sizes: [s] } }, bids: bids, _profile: prof.name });
    });
    if (anySize.length) units.push({ code: code, mediaTypes: { banner: { sizes: sizes } }, bids: anySize, _profile: prof.name });
    return units;
  }


  /* ---------------- auction ---------------- */

  var origRefresh = null;
  var pubads = null;

  function liveSlots() { try { return pubads.getSlots() || []; } catch (e) { return []; } }
  function slotId(s) { try { return s.getSlotElementId(); } catch (e) { return null; } }

  function callGam(slots, opts) {
    var live = liveSlots();
    slots = slots.filter(function (s) { return live.indexOf(s) !== -1; });   // skip slots destroyed meanwhile
    if (!slots.length) return;
    log("GAM refresh", slots.map(function (s) { return s.getSlotElementId(); }));
    if (opts === undefined) origRefresh.call(pubads, slots);
    else origRefresh.call(pubads, slots, opts);
  }

  function pendingExtFor(ids) {
    return Object.keys(ext).filter(function (k) {
      return ext[k].slots.some(function (id) { return ids.indexOf(id) !== -1; });
    }).map(function (k) { return ext[k]; });
  }

  // Remove Prebid's own keys (hb_*) from slots; A9 (amzn*) and page targeting are untouched.
  function clearHbTargeting(codes) {
    liveSlots().forEach(function (s) {
      if (codes.indexOf(slotId(s)) === -1) return;
      try {
        (s.getTargetingKeys() || []).forEach(function (k) { if (k.indexOf("hb_") === 0) s.clearTargeting(k); });
      } catch (e) {}
    });
  }

  // Element ids with a running auction. A slot asked for again meanwhile (same object, or a
  // destroyed+recreated slot with the same id) is not auctioned twice: it is added to the
  // running auction's GAM call instead.
  var running = {};
  api.running = function () { return Object.keys(running); };

  /* Principle: if Prebid fails, A9 + GAM still deliver; if A9 fails, Prebid + GAM still
   * deliver; if both fail, GAM still delivers. ctx.stage tells flush() what already happened. */
  function runAuction(slots, opts, ctx) {
    var live = liveSlots();
    var batch = [];
    slots.forEach(function (s) {
      if (live.indexOf(s) === -1) return;                     // destroyed before we started
      var id = slotId(s);
      var r = id && running[id];
      if (r) {
        if (r.slots.indexOf(s) === -1 && r.deferred.indexOf(s) === -1) r.deferred.push(s);
        log("defer " + id + ": auction already running");
        return;
      }
      batch.push(s);
    });
    if (!batch.length) { ctx.stage = "gam"; return; }

    var units = [], ids = [], hbIds = {};
    batch.forEach(function (s) {
      var id = slotId(s);
      var before = units.length;
      if (id) ids.push(id);
      try { units = units.concat(buildAdUnits(s)); if (units.length > before) hbIds[id] = true; }
      catch (e) { log("ad unit build failed for " + id + " – sent to GAM without HB", e); }
    });
    var pendingExt = pendingExtFor(ids);

    if (!units.length && !pendingExt.length) { ctx.stage = "gam"; callGam(batch, opts); return; }

    // Slots with neither Prebid nor A9 only wait for the batch if the page uses SRA (one request
    // for all slots, roadblocks); otherwise they go to GAM now instead of waiting ~1.2 s.
    var holdOthers = CFG.holdNonHbSlots != null ? !!CFG.holdNonHbSlots : sra;
    if (!holdOthers) {
      var extIds = {};
      pendingExt.forEach(function (e) { e.slots.forEach(function (x) { extIds[x] = true; }); });
      var others = batch.filter(function (s) { var id = slotId(s); return !hbIds[id] && !extIds[id]; });
      if (others.length) {
        batch = batch.filter(function (s) { return others.indexOf(s) === -1; });
        ids = batch.map(slotId);
        ctx.stage = "gam-partial";
        ctx.remaining = batch;
        callGam(others, opts);
      }
    }

    var codes = [];
    units.forEach(function (u) { if (codes.indexOf(u.code) === -1) codes.push(u.code); });
    var auction = { slots: batch, deferred: [] };
    var rec = { at: Date.now(), codes: codes, units: units.length, slots: ids.length, state: "running" };
    api.auctions.push(rec);
    if (api.auctions.length > 50) api.auctions.shift();
    log("auction start", codes, "batch", ids);

    var finished = false, pbDone = false, settled = {}, waiting = 0;
    function finish(reason) {
      if (finished) return;
      finished = true;
      clearTimeout(failsafe);
      pendingExt.forEach(function (e) { e.waiters = e.waiters.filter(function (f) { return f._auction !== auction; }); });
      ids.forEach(function (id) { if (running[id] === auction) delete running[id]; });
      rec.state = reason;
      rec.ms = Date.now() - rec.at;
      try {
        if (codes.length) {
          if (pbDone) pb.setTargetingForGPTAsync(codes);        // this auction completed: its bids
          else clearHbTargeting(codes);                         // Prebid failed/late: no old hb_* keys
        }
      } catch (e) { log("targeting failed", e); }
      log("auction " + reason + " in " + rec.ms + "ms" + (pbDone || !codes.length ? "" : " (no Prebid targeting)"));
      callGam(batch.concat(auction.deferred), opts);
    }
    function settle(part) {
      if (finished || settled[part]) return;                 // idempotent per participant
      settled[part] = true;
      if (--waiting === 0) finish("done");
    }

    ids.forEach(function (id) { running[id] = auction; });
    var failsafe = setTimeout(function () { finish("failsafe"); }, CFG.failsafeTimeout || 2000);
    ctx.stage = "auction";   // from here on the failsafe guarantees the GAM call

    waiting = (units.length ? 1 : 0) + pendingExt.length;
    if (pendingExt.length) log("waiting for " + pendingExt.length + " external bidder group(s)");
    pendingExt.forEach(function (e, i) {
      var f = function () { settle("ext" + i); };
      f._auction = auction;
      e.waiters.push(f);
    });
    if (!units.length) return;

    pb.que.push(function () {
      if (finished) { log("Prebid ready after the auction ended – not starting an obsolete auction"); return; }
      try {
        pb.removeAdUnit(codes);
        var clean = units.map(function (u) {
          return { code: u.code, mediaTypes: u.mediaTypes, bids: u.bids };
        });
        pb.requestBids({
          adUnits: clean,
          timeout: CFG.timeout || 1200,
          bidsBackHandler: function (bids, timedOut, auctionId) {
            if (finished) return;                              // late: targeting would be stale
            pbDone = true;
            rec.auctionId = auctionId;
            settle("pb");
          }
        });
      } catch (e) {
        log("requestBids failed – continuing with A9/GAM", e);
        settle("pb");                                          // Prebid out; A9 still waited for
      }
    });
  }

  /* ---------------- batching ---------------- */

  var queue = [], timer = null;

  function optsKey(o) { try { return o === undefined ? "" : JSON.stringify(o); } catch (e) { return String(Math.random()); } }

  function enqueue(slots, opts) {
    slots.forEach(function (s) { queue.push({ slot: s, opts: opts, key: optsKey(opts) }); });
    if (!timer) timer = setTimeout(flush, CFG.batchDelay || 30);
  }

  var readyWaitStart = 0, READY_MAX = CFG.gptReadyMaxWait || 30000;

  function flush() {
    timer = null;
    if (!gt.pubadsReady) {
      if (!readyWaitStart) readyWaitStart = Date.now();
      if (Date.now() - readyWaitStart > READY_MAX) {
        if (w.console) console.warn("[MCHB] GPT services not enabled after 30 s – dropping " + queue.length + " queued slot(s)");
        queue = []; readyWaitStart = 0;
        return;
      }
      timer = setTimeout(flush, 50);
      return;
    }
    readyWaitStart = 0;
    var items = queue; queue = [];
    var groups = [];
    items.forEach(function (it) {
      var g = null;
      for (var i = 0; i < groups.length; i++) if (groups[i].key === it.key) { g = groups[i]; break; }
      if (!g) { g = { key: it.key, opts: it.opts, slots: [] }; groups.push(g); }
      if (g.slots.indexOf(it.slot) === -1) g.slots.push(it.slot);
    });
    groups.forEach(function (g) {
      var ctx = { stage: "start" };
      try {
        runAuction(g.slots, g.opts, ctx);
      } catch (e) {
        log("auction setup failed", e);
        // not yet handed to GAM and no failsafe armed -> deliver without header bidding
        var rest = ctx.stage === "start" ? g.slots : ctx.stage === "gam-partial" ? ctx.remaining : null;
        if (rest) { try { callGam(rest, g.opts); } catch (x) { log("GAM refresh failed", x); } }
      }
    });
  }

  /* ---------------- GPT hooks ---------------- */

  function findSlots(arg) {
    var all = pubads.getSlots();
    if (!arg) return [];
    if (typeof arg.getSlotElementId === "function") return [arg];
    var id = typeof arg === "string" ? arg : arg.id;
    return all.filter(function (s) { return s.getSlotElementId() === id; });
  }

  var sra = false;            // page called enableSingleRequest()
  var pageOwnsLoad = false;   // page called disableInitialLoad() itself -> it loads slots with refresh()

  function hookGpt() {
    pubads = gt.pubads();
    var already = false;
    try { already = pubads.isInitialLoadDisabled(); } catch (e) {}
    if (already) pageOwnsLoad = true;   // page disabled initial load before we got here
    if (gt.pubadsReady && !already) {
      if (w.console) console.warn("[MCHB] loaded after enableServices(); first ads will load without header bidding");
    }
    pubads.disableInitialLoad();
    var origDisable = pubads.disableInitialLoad;
    pubads.disableInitialLoad = function () {
      pageOwnsLoad = true;
      log("page disables initial load itself: display() only registers slots, refresh() loads them");
      return origDisable.apply(pubads, arguments);
    };
    if (typeof pubads.enableSingleRequest === "function") {
      var origSra = pubads.enableSingleRequest;
      pubads.enableSingleRequest = function () { sra = true; return origSra.apply(pubads, arguments); };
    }
    origRefresh = pubads.refresh;

    pubads.refresh = function (slots, opts) {
      var list = slots ? slots.slice() : pubads.getSlots().slice();
      enqueue(list, opts);
    };

    var origDisplay = gt.display;
    gt.display = function (arg) {
      var r = origDisplay.apply(this, arguments);
      // display() loads the ad only when the page relies on GPT's initial load (as on Moneycontrol,
      // where OpenWrap did this). If the page disabled initial load itself, it calls refresh() later
      // (lazy load etc.) and we must not request the slot early.
      var mode = CFG.displayLoads == null ? "auto" : CFG.displayLoads;
      var loads = mode === "auto" ? !pageOwnsLoad : !!mode;
      if (loads) { try { enqueue(findSlots(arg)); } catch (e) { log("display hook error", e); } }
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
