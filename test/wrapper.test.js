// node test/wrapper.test.js – exercises wrapper.js against stubbed GPT + Prebid
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const root = path.join(__dirname, "..");
const cfg = JSON.parse(fs.readFileSync(path.join(root, "config/config.json"), "utf8"));
// enable two bidders for the test
// test with pubmatic + ix + rubicon only (rubicon switched off to test "enabled")
cfg.profiles.forEach(p => {
  Object.keys(p.bidders).forEach(b => { if (!["pubmatic", "ix", "rubicon"].includes(b)) delete p.bidders[b]; });
  p.bidders.rubicon.enabled = false;
});
// an IX entry written with OpenWrap's casing, to check case-insensitive matching
cfg.profiles[0].bidders.ix.byAdUnit["/1039154/MC_ENG_Desktop/home/atf@728x90"] = { siteId: "TEST728" };
const src = fs.readFileSync(path.join(root, "src/wrapper.js"), "utf8");

function makeEnv({ sra = false, pageDisables = false, prebidHangs = false, prebidLate = false, removeThrows = false, gptLater = false, gptNever = false, onLoad = null, search = "", hostname = "www.moneycontrol.com", cfgPatch = null } = {}) {
  const beacons = [];
  let mockSet = false;
  const handlers = {};
  const gamCalls = [];
  const requests = [];
  const targeting = {};
  const setTargetingCalls = [];
  function Size(w, h) { return { getWidth: () => w, getHeight: () => h }; }
  function Slot(p, id, sizes, viewportSizes) {
    const t = {};
    return {
      getAdUnitPath: () => p, getSlotElementId: () => id,
      getSizes: (vw, vh) => (vw !== undefined && viewportSizes ? viewportSizes : sizes).map(s => (s === "fluid" ? "fluid" : Size(s[0], s[1]))),
      setTargeting(k, v) { t[k] = [].concat(v); return this; },
      getTargeting: k => t[k] || [],
      getTargetingKeys: () => Object.keys(t),
      clearTargeting(k) { delete t[k]; return this; },
      _t: t,
    };
  }
  const slots = [
    Slot("/1039154/MC_ENG_DESKTOP/home/atf", "d1", [[728, 90], [970, 90], [970, 66]]),
    Slot("/1039154/MC_ENG_DESKTOP/home/rhs", "d2", [[300, 250], "fluid"]),
    Slot("/1039154/MC_ENG_PWA/article/top", "m1", [[320, 50], [300, 250]]),
    Slot("/1039154/OTHER/unit", "x1", [[300, 250]]),
    Slot("/1039154/MC_ENG_DESKTOP/home/skin", "d3", [[1, 1]]),
  ];
  let initialDisabled = false;
  const pubads = {
    disableInitialLoad() { initialDisabled = true; },
    isInitialLoadDisabled: () => initialDisabled,
    getSlots: () => slots,
    enableSingleRequest() { return true; },
    refresh(s) { gamCalls.push((s || slots).map(x => x.getSlotElementId()).sort()); },
  };
  const order = [];
  const googletag = {
    cmd: gptLater ? [() => { order.push("page:enableServices"); googletag.pubadsReady = true; }] : { push: f => f() },
    _pageSetup() { if (sra) pubads.enableSingleRequest(); if (pageDisables) pubads.disableInitialLoad(); },
    pubadsReady: false,
    pubads: () => pubads, display() {},
  };
  const origDisable = pubads.disableInitialLoad;
  pubads.disableInitialLoad = () => { order.push("mchb:disableInitialLoad"); origDisable(); };
  const pbjs = {
    que: [],
    setConfig(c) { if (c && c.debugging) mockSet = true; }, bidderSettings: {},
    removeAdUnit() { if (removeThrows) throw new Error("boom"); },
    requestBids(o) {
      requests.push(o.adUnits);
      if (!prebidHangs) setTimeout(o.bidsBackHandler, 20);
    },
    setTargetingForGPTAsync(codes) {
      setTargetingCalls.push(codes.slice());
      codes.forEach(c => { targeting[c] = true; slots.filter(x => x.getSlotElementId() === c).forEach(x => x.setTargeting("hb_pb", "1.00")); });
    },
    onEvent(name, fn) { handlers[name] = fn; },
  };
  const c2 = JSON.parse(JSON.stringify(cfg));
  if (cfgPatch) Object.assign(c2, cfgPatch);
  const win = {
    addEventListener() {},
    MCHB_CONFIG: c2, googletag, mcpbjs: pbjs, innerWidth: 1280, innerHeight: 800,
    location: { search, hostname }, MCHB_onLoad: onLoad, localStorage: { getItem: () => null }, console,
  };
  const navigator = { sendBeacon: (url, blob) => { beacons.push(blob); return true; } };
  vm.runInNewContext(src, { window: win, setTimeout, clearTimeout, setInterval: () => 0, console, Date, Math,
    navigator, Blob, document: { visibilityState: "visible" } });
  googletag._pageSetup();
  if (gptLater) { const q = googletag.cmd; googletag.cmd = { push: f => f() }; q.forEach(f => f()); }
  else if (!gptNever) googletag.pubadsReady = true; // page called enableServices()
  // simulate Prebid loading: drain que, then make push synchronous
  const drainPrebid = () => { const q = pbjs.que; pbjs.que = { push: f => f() }; q.forEach(f => f()); };
  if (!prebidLate) drainPrebid();
  return { Slot, drainPrebid, setTargetingCalls, get mockSet() { return mockSet; }, order, win, slots, gamCalls, requests, targeting, pubads, googletag, isDisabled: () => initialDisabled };
}

const J = x => JSON.parse(JSON.stringify(x));
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // 1. display() of all slots -> one auction, one GAM call for the whole batch
  {
    const e = makeEnv();
    assert(e.isDisabled(), "initial load disabled");
    ["d1", "d2", "m1", "x1", "d3"].forEach(id => e.googletag.display(id));
    await wait(10);
    assert.strictEqual(e.requests.length, 0, "batched, not yet sent");
    assert.strictEqual(e.gamCalls.length, 0, "nothing goes to GAM before the batch window closes");
    await wait(50);
    assert.strictEqual(e.requests.length, 1, "single auction");
    const units = e.requests[0];
    assert.deepStrictEqual([...new Set(units.map(u => u.code))].sort(), ["d1", "d2", "m1"]);
    const d1 = units.filter(u => u.code === "d1");
    assert.deepStrictEqual(J(d1.map(u => u.mediaTypes.banner.sizes)), [[[728, 90]], [[970, 90]]], "one single-size twin unit per size; 970x66 (not in the size list) filtered out");
    assert.deepStrictEqual(J(d1[0].bids), [
      { bidder: "pubmatic", params: { publisherId: "113941", adSlot: "728x90@728x90" } },
      { bidder: "ix", params: { siteId: "TEST728", size: [728, 90] } }
    ], "728 unit: pubmatic + ix (case-insensitive ad unit match)");
    assert.deepStrictEqual(J(d1[1].bids), [{ bidder: "pubmatic", params: { publisherId: "113941", adSlot: "970x90@970x90" } }], "970 unit: no ix id for that size");
    assert(units.some(u => u.code === "m1" && u.bids.some(b => b.params.adSlot === "320x50@320x50")), "wap profile used");
    assert(!units.some(u => u.bids.some(b => b.bidder === "rubicon")), "disabled bidder skipped");
    await wait(40);
    assert.deepStrictEqual(J(e.gamCalls), [["d3", "x1"], ["d1", "d2", "m1"]], "no SRA: slots without HB go at once, HB slots after the auction");
    // with SRA the whole batch goes together
    const s = makeEnv({ sra: true });
    ["d1", "d2", "m1", "x1", "d3"].forEach(id => s.googletag.display(id));
    await wait(80);
    assert.deepStrictEqual(J(s.gamCalls), [["d1", "d2", "d3", "m1", "x1"]], "SRA page: one GAM call for the batch");
    assert(e.targeting.d1 && e.targeting.m1, "targeting set before refresh");
    console.log("ok 1 display batching + ad units");
  }

  // 2. page refresh() of all slots goes through auction again
  {
    const e = makeEnv();
    e.pubads.refresh();
    await wait(80);
    assert.strictEqual(e.requests.length, 1);
    assert.strictEqual(e.gamCalls.length, 2, "non-HB slots at once + HB slots after the auction");
    e.pubads.refresh([e.slots[1]]);
    await wait(80);
    assert.strictEqual(e.requests.length, 2);
    assert.deepStrictEqual([...new Set(e.requests[1].map(u => u.code))], ["d2"]);
    console.log("ok 2 refresh hook");
  }

  // 3. Prebid never answers -> failsafe still calls GAM once
  {
    const e = makeEnv({ prebidHangs: true });
    e.googletag.display("d1");
    await wait(cfg.failsafeTimeout + 150);
    assert.deepStrictEqual(J(e.gamCalls), [["d1"]], "failsafe refresh");
    assert.strictEqual(e.win.MCHB.auctions[0].state, "failsafe");
    console.log("ok 3 failsafe");
  }
  // 4. wrapper loads after the page queued its GPT setup -> still disables initial load first
  {
    const e = makeEnv({ gptLater: true });
    assert.deepStrictEqual(e.order, ["mchb:disableInitialLoad", "page:enableServices"]);
    console.log("ok 4 hook runs before page enableServices");
  }

  // 5. A9 via OWT: batch waits for A9 as well as Prebid; registry is cleaned up
  {
    const e = makeEnv();
    const OWT = e.win.OWT;
    const id = OWT.registerExternalBidders(["d1", "d3"]);   // d1 = HB slot, d3 = 1x1 (A9 only)
    ["d1", "d2", "d3", "x1"].forEach(s => e.googletag.display(s));
    await wait(100);                                         // prebid done after ~20ms
    assert.deepStrictEqual(J(e.gamCalls), [["x1"]], "x1 (no HB, no A9) not held back");
    OWT.notifyExternalBiddingComplete(id);
    await wait(10);
    assert.deepStrictEqual(J(e.gamCalls[1]), ["d1", "d2", "d3"], "HB + A9 slots released together after A9 notify");
    assert(e.targeting.d1 && !e.targeting.d3, "prebid targeting only on HB slots");
    // A9-only batch (no HB slot) also waits for A9
    const e3 = makeEnv();
    const id3 = e3.win.OWT.registerExternalBidders(["d3"]);
    e3.googletag.display("d3");
    await wait(60);
    assert.deepStrictEqual(J(e3.gamCalls), []);
    e3.win.OWT.notifyExternalBiddingComplete(id3);
    assert.deepStrictEqual(J(e3.gamCalls), [["d3"]]);
    // notified before the auction -> nothing to wait for
    const e4 = makeEnv();
    const id4 = e4.win.OWT.registerExternalBidders(["d3"]);
    e4.win.OWT.notifyExternalBiddingComplete(id4);
    e4.googletag.display("d3");
    await wait(60);
    assert.deepStrictEqual(J(e4.gamCalls), [["d3"]], "A9 already done");
    // A9 never answers -> failsafe
    const e2 = makeEnv();
    e2.win.OWT.registerExternalBidders(["m1"]);
    e2.googletag.display("m1");
    await wait(cfg.failsafeTimeout + 150);
    assert.deepStrictEqual(J(e2.gamCalls), [["m1"]]);
    assert.strictEqual(e2.win.MCHB.auctions[0].state, "failsafe");
    console.log("ok 5 A9 / OWT external bidders");
  }

  // 6. MCHB_onLoad (loads GPT) is called once, also when HB is switched off
  {
    let n = 0;
    makeEnv({ onLoad: () => n++ });
    assert.strictEqual(n, 1);
    let m = 0;
    const off = makeEnv({ onLoad: () => m++, search: "?mchb_off=1" });
    assert.strictEqual(m, 1, "onLoad still called with mchb_off");
    assert(typeof off.win.OWT.registerExternalBidders === "function", "OWT shim present even when off");
    console.log("ok 6 onLoad callback");
  }
  // 7. overlapping calls for a slot in a running auction are dropped; equal opts share a batch
  {
    const e = makeEnv({ prebidHangs: true });
    e.googletag.display("d1");
    await wait(60);                                   // auction for d1 running (prebid hangs)
    e.pubads.refresh([e.slots[0]]);                   // page refreshes d1 again
    e.pubads.refresh([e.slots[1]], { changeCorrelator: false });
    e.pubads.refresh([e.slots[2]], { changeCorrelator: false });   // different object, same value
    await wait(60);
    assert.strictEqual(e.requests.length, 2, "d1 not auctioned twice; d2+m1 in one auction");
    assert.deepStrictEqual([...new Set(e.requests[1].map(u => u.code))].sort(), ["d2", "m1"]);
    await wait(cfg.failsafeTimeout + 100);
    const d1Calls = e.gamCalls.filter(c => c.includes("d1")).length;
    assert.strictEqual(d1Calls, 1, "d1 sent to GAM once");
    console.log("ok 7 auction lock + option grouping");
  }

  // 8. slot destroyed during the auction is not refreshed
  {
    const e = makeEnv();
    e.googletag.display("d1"); e.googletag.display("d2");
    await wait(35);                                   // auction started
    e.slots.splice(1, 1);                             // d2 destroyed
    await wait(60);
    assert.deepStrictEqual(J(e.gamCalls), [["d1"]]);
    console.log("ok 8 destroyed slot skipped");
  }

  // 9. mock bids only on QA hosts
  {
    const warn = console.warn; console.warn = () => {};
    const live = makeEnv({ search: "?mchb_mock=1", hostname: "www.moneycontrol.com" });
    const qa = makeEnv({ search: "?mchb_mock=1", hostname: "localhost" });
    console.warn = warn;
    assert.strictEqual(live.mockSet, false, "mock refused on production host");
    assert.strictEqual(qa.mockSet, true, "mock allowed on localhost");
    console.log("ok 9 mock restricted to QA hosts");
  }
  // ---------- round 2: failure isolation ----------

  // 10. R2-01: one slot's ad unit fails to build -> others still auctioned, failing slot still reaches GAM
  {
    const e = makeEnv();
    e.slots[1].getAdUnitPath = () => { throw new Error("bad slot"); };
    ["d1", "d2", "m1"].forEach(s => e.googletag.display(s));
    await wait(80);
    assert.deepStrictEqual([...new Set(e.requests[0].map(u => u.code))].sort(), ["d1", "m1"]);
    assert.deepStrictEqual(J(e.gamCalls), [["d2"], ["d1", "m1"]], "broken slot still delivered by GAM");
    console.log("ok 10 R2-01 slot build failure isolated");
  }

  // 11. R2-02: Prebid loads after the failsafe -> GAM already called, no obsolete auction starts
  {
    const e = makeEnv({ prebidLate: true });
    e.googletag.display("d1");
    await wait(cfg.failsafeTimeout + 100);
    assert.deepStrictEqual(J(e.gamCalls), [["d1"]], "failsafe delivered");
    e.drainPrebid();
    assert.strictEqual(e.requests.length, 0, "no requestBids after the auction ended");
    console.log("ok 11 R2-02 late Prebid does not start an obsolete auction");
  }

  // 12. R2-03: Prebid did not complete -> no targeting from it; old hb_* cleared, A9/page keys kept
  {
    const e = makeEnv({ prebidHangs: true });
    const d1 = e.slots[0];
    d1.setTargeting("hb_pb", "5.00").setTargeting("hb_adid", "old").setTargeting("amznbid", "x").setTargeting("section", "home");
    e.googletag.display("d1");
    await wait(cfg.failsafeTimeout + 100);
    assert.strictEqual(e.setTargetingCalls.length, 0, "setTargetingForGPTAsync not called on failsafe");
    assert.deepStrictEqual(Object.keys(d1._t).sort(), ["amznbid", "section"], "stale hb_* removed, others kept");
    // and on normal completion targeting IS set
    const e2 = makeEnv();
    e2.googletag.display("d1");
    await wait(80);
    assert.deepStrictEqual(J(e2.setTargetingCalls), [["d1"]]);
    console.log("ok 12 R2-03 targeting only from a completed Prebid auction");
  }

  // 13. R2-04: size mapping returns [] at this viewport -> slot is not offered to HB (no fallback)
  {
    const e = makeEnv();
    e.slots.push(e.Slot("/1039154/MC_ENG_DESKTOP/home/mob_only", "d9", [[320, 50]], []));
    e.googletag.display("d9");
    await wait(60);
    assert.strictEqual(e.requests.length, 0, "no auction for a slot switched off by size mapping");
    assert.deepStrictEqual(J(e.gamCalls), [["d9"]], "still handed to GAM (GPT applies its own mapping)");
    console.log("ok 13 R2-04 empty size mapping respected");
  }

  // 14. R2-05: Prebid throws while A9 is pending -> keep waiting for A9, then deliver
  {
    const e = makeEnv({ removeThrows: true });
    const id = e.win.OWT.registerExternalBidders(["d1"]);
    e.googletag.display("d1");
    await wait(80);
    assert.deepStrictEqual(J(e.gamCalls), [], "still waiting for A9 after Prebid error");
    e.win.OWT.notifyExternalBiddingComplete(id);
    assert.deepStrictEqual(J(e.gamCalls), [["d1"]]);
    assert.strictEqual(e.setTargetingCalls.length, 0, "no Prebid targeting after Prebid error");
    assert.strictEqual(e.win.MCHB.auctions[0].state, "done");
    console.log("ok 14 R2-05 Prebid error keeps A9");
  }

  // 15. destroyed + recreated slot with the same id during an auction
  {
    const e = makeEnv();
    const id = e.win.OWT.registerExternalBidders(["d1"]);   // hold the auction open
    e.googletag.display("d1");
    await wait(60);
    const old = e.slots[0];
    const fresh = e.Slot("/1039154/MC_ENG_DESKTOP/home/atf", "d1", [[728, 90]]);
    e.slots[0] = fresh;                                     // page destroyed and redefined d1
    e.googletag.display(fresh);
    await wait(60);
    assert.strictEqual(e.requests.length, 1, "no second auction for the same element id");
    e.win.OWT.notifyExternalBiddingComplete(id);
    assert.deepStrictEqual(J(e.gamCalls), [["d1"]], "one GAM call");
    assert(fresh._t.hb_pb && !old._t.hb_pb, "targeting landed on the live slot");
    assert.deepStrictEqual(J(e.win.MCHB.running()), [], "no lock left behind");
    console.log("ok 15 same-id slot recreated mid-auction");
  }

  // 16. A9 group never notified expires on a timer and releases waiters; long page keeps no locks
  {
    const e = makeEnv({ cfgPatch: { externalExpiry: 150, failsafeTimeout: 5000 } });
    e.win.OWT.registerExternalBidders(["m1"]);
    e.googletag.display("m1");
    await wait(250);
    assert.deepStrictEqual(J(e.gamCalls), [["m1"]], "released by A9 expiry, before the failsafe");
    for (let i = 0; i < 5; i++) { e.pubads.refresh([e.slots[2]]); await wait(60); }
    assert.strictEqual(e.gamCalls.length, 6);
    assert.deepStrictEqual(J(e.win.MCHB.running()), [], "no accumulated locks");
    console.log("ok 16 A9 timed expiry + no lock build-up");
  }

  // 17. GPT never enables services -> queue dropped after the wait limit, no endless polling
  {
    const warn = console.warn; let warned = false; console.warn = () => { warned = true; };
    const e = makeEnv({ gptNever: true, cfgPatch: { gptReadyMaxWait: 150 } });
    e.googletag.display("d1");
    await wait(300);
    console.warn = warn;
    assert(warned, "warned about GPT not ready");
    e.googletag.pubadsReady = true;
    await wait(100);
    assert.strictEqual(e.gamCalls.length, 0, "dropped queue not replayed");
    console.log("ok 17 bounded wait for GPT");
  }
  // 18. R2-01: unexpected error while setting up the auction -> group still delivered, exactly once
  {
    const e = makeEnv();
    e.win.MCHB.auctions.push = () => { throw new Error("unexpected"); };
    ["d1", "m1"].forEach(s => e.googletag.display(s));
    await wait(cfg.failsafeTimeout + 100);
    assert.deepStrictEqual(J(e.gamCalls), [["d1", "m1"]], "fallback GAM call, once");
    assert.strictEqual(e.requests.length, 0);
    console.log("ok 18 R2-01 setup error falls back to GAM exactly once");
  }
  // ---------- round 3 ----------

  // 19. page disabled initial load itself (lazy load): display() only registers, refresh() loads
  {
    const e = makeEnv({ pageDisables: true });
    ["d1", "d2", "m1", "x1", "d3"].forEach(id => e.googletag.display(id));
    await wait(60);
    assert.strictEqual(e.requests.length, 0, "no auction from display()");
    assert.strictEqual(e.gamCalls.length, 0, "no GAM request from display()");
    e.pubads.refresh([e.slots[0]]);            // page lazy-loads one slot
    await wait(80);
    assert.deepStrictEqual([...new Set(e.requests[0].map(u => u.code))], ["d1"], "only the refreshed slot auctioned");
    assert.deepStrictEqual(J(e.gamCalls), [["d1"]]);
    // page that relies on initial load (Moneycontrol homepage): display() loads
    const m = makeEnv();
    m.googletag.display("d1");
    await wait(80);
    assert.deepStrictEqual(J(m.gamCalls), [["d1"]]);
    console.log("ok 19 lazy-load pages: display() only registers");
  }

  // 20. MCM-style path /1039154,<child>/... gets header bidding
  {
    const e = makeEnv();
    e.slots.push(e.Slot("/1039154,21751243814/MC_ENG_DESKTOP/home/x", "d7", [[728, 90]]));
    e.googletag.display("d7");
    await wait(80);
    assert.deepStrictEqual([...new Set(e.requests[0].map(u => u.code))], ["d7"]);
    console.log("ok 20 MCM child-network path matched");
  }
  console.log("all wrapper tests passed");
})().catch(e => { console.error(e); process.exit(1); });
