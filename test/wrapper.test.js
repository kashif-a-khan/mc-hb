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

function makeEnv({ prebidHangs = false, gptLater = false, onLoad = null, search = "", hostname = "www.moneycontrol.com", debugCalls = null } = {}) {
  const beacons = [];
  let mockSet = false;
  const handlers = {};
  const gamCalls = [];
  const requests = [];
  const targeting = {};
  function Size(w, h) { return { getWidth: () => w, getHeight: () => h }; }
  function Slot(p, id, sizes) {
    return {
      getAdUnitPath: () => p, getSlotElementId: () => id,
      getSizes: () => sizes.map(s => (s === "fluid" ? "fluid" : Size(s[0], s[1]))),
    };
  }
  const slots = [
    Slot("/1039154/MC_ENG_DESKTOP/home/atf", "d1", [[728, 90], [970, 90], [970, 250]]),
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
    refresh(s) { gamCalls.push((s || slots).map(x => x.getSlotElementId()).sort()); },
  };
  const order = [];
  const googletag = {
    cmd: gptLater ? [() => { order.push("page:enableServices"); googletag.pubadsReady = true; }] : { push: f => f() },
    pubadsReady: false,
    pubads: () => pubads, display() {},
  };
  const origDisable = pubads.disableInitialLoad;
  pubads.disableInitialLoad = () => { order.push("mchb:disableInitialLoad"); origDisable(); };
  const pbjs = {
    que: [],
    setConfig(c) { if (c && c.debugging) mockSet = true; }, bidderSettings: {},
    removeAdUnit() {},
    requestBids(o) {
      requests.push(o.adUnits);
      if (!prebidHangs) setTimeout(o.bidsBackHandler, 20);
    },
    setTargetingForGPTAsync(codes) { codes.forEach(c => (targeting[c] = true)); },
    onEvent(name, fn) { handlers[name] = fn; },
  };
  const c2 = JSON.parse(JSON.stringify(cfg));
  const win = {
    addEventListener() {},
    MCHB_CONFIG: c2, googletag, mcpbjs: pbjs, innerWidth: 1280, innerHeight: 800,
    location: { search, hostname }, MCHB_onLoad: onLoad, localStorage: { getItem: () => null }, console,
  };
  const navigator = { sendBeacon: (url, blob) => { beacons.push(blob); return true; } };
  vm.runInNewContext(src, { window: win, setTimeout, clearTimeout, setInterval: () => 0, console, Date, Math,
    navigator, Blob, document: { visibilityState: "visible" } });
  if (gptLater) { const q = googletag.cmd; googletag.cmd = { push: f => f() }; q.forEach(f => f()); }
  else googletag.pubadsReady = true; // page called enableServices()
  // simulate Prebid loading: drain que, then make push synchronous
  pbjs.que.forEach(f => f()); pbjs.que.push = f => f();
  return { get mockSet() { return mockSet; }, order, win, slots, gamCalls, requests, targeting, pubads, googletag, isDisabled: () => initialDisabled };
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
    assert.strictEqual(e.gamCalls.length, 0, "no slot goes to GAM before the auction");
    await wait(50);
    assert.strictEqual(e.requests.length, 1, "single auction");
    const units = e.requests[0];
    assert.deepStrictEqual(J(units.map(u => u.code).sort()), ["d1", "d2", "m1"]);
    const d1 = units.find(u => u.code === "d1");
    assert.deepStrictEqual(J(d1.mediaTypes.banner.sizes), [[728, 90], [970, 90]], "970x250 filtered out");
    assert.deepStrictEqual(J(d1.bids), [
      { bidder: "pubmatic", params: { publisherId: "113941", adSlot: "728x90@728x90" } },
      { bidder: "pubmatic", params: { publisherId: "113941", adSlot: "970x90@970x90" } },
      { bidder: "ix", params: { siteId: "TEST728", size: [728, 90] } }
    ], "pubmatic per size, ix only where the ad unit has an ID (case-insensitive)");
    const m1 = units.find(u => u.code === "m1");
    assert(m1.bids.some(b => b.params.adSlot === "320x50@320x50"), "wap profile used");
    assert(!units[0].bids.some(b => b.bidder === "rubicon"), "disabled bidder skipped");
    await wait(40);
    assert.deepStrictEqual(J(e.gamCalls), [["d1", "d2", "d3", "m1", "x1"]], "whole batch in one GAM call after auction");
    assert(e.targeting.d1 && e.targeting.m1, "targeting set before refresh");
    console.log("ok 1 display batching + ad units");
  }

  // 2. page refresh() of all slots goes through auction again
  {
    const e = makeEnv();
    e.pubads.refresh();
    await wait(80);
    assert.strictEqual(e.requests.length, 1);
    assert.strictEqual(e.gamCalls.length, 1);
    e.pubads.refresh([e.slots[1]]);
    await wait(80);
    assert.strictEqual(e.requests.length, 2);
    assert.deepStrictEqual(J(e.requests[1].map(u => u.code)), ["d2"]);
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
    assert.deepStrictEqual(J(e.gamCalls), [], "still waiting for A9");
    OWT.notifyExternalBiddingComplete(id);
    await wait(10);
    assert.deepStrictEqual(J(e.gamCalls), [["d1", "d2", "d3", "x1"]], "released together after A9 notify");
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
    assert.deepStrictEqual(J(e.requests[1].map(u => u.code).sort()), ["d2", "m1"]);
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
  console.log("all wrapper tests passed");
})().catch(e => { console.error(e); process.exit(1); });
