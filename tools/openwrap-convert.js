#!/usr/bin/env node
// Rebuild the bidder blocks in config.json from OpenWrap profile files.
// usage: node tools/openwrap-convert.js <pwt-8278.js (web)> <pwt-8300.js (WAP)> config/config.json
const fs = require("fs"), vm = require("vm");

function extract(file) {
  const s = fs.readFileSync(file, "utf8");
  const grab = marker => {
    const i = s.indexOf(marker); if (i < 0) throw new Error(file + ": " + marker + " not found");
    let d = 0, q = null;
    for (let k = i + marker.length - 1; k < s.length; k++) {
      const c = s[k];
      if (q) { if (c === "\\") { k++; continue; } if (c === q) q = null; continue; }
      if (c === '"' || c === "'") { q = c; continue; }
      if (c === "{") d++; else if (c === "}" && --d === 0) return s.slice(i + marker.length - 1, k + 1);
    }
  };
  // object literals only – evaluated in an empty sandbox
  return { pwt: vm.runInNewContext("(" + grab("e.pwt={") + ")", {}), adapters: vm.runInNewContext("(" + grab("e.adapters={") + ")", {}) };
}

const SKIP = new Set(["0x0"]);
const sizeMap = (klm, fn) => {
  const out = {};
  for (const [k, p] of Object.entries(klm || {})) { const sz = k.split("@")[0]; if (!SKIP.has(sz)) out[sz] = fn(p); }
  return out;
};

function bidders(A, prefixRe) {
  const b = {}, has = n => A[n];
  if (has("pubmatic")) b.pubmatic = { enabled: true, params: { publisherId: A.pubmatic.publisherId }, adSlotFromSize: true };
  if (has("ix")) {
    const m = {};
    for (const [k, p] of Object.entries(A.ix.klm || {})) if (prefixRe.test(k)) m[k] = { siteId: String(p.siteID) };
    b.ix = { enabled: true, sizeParam: true, byAdUnit: m };
  }
  if (has("rubicon")) b.rubicon = { enabled: true, params: { accountId: Number(A.rubicon.accountId) }, bySize: sizeMap(A.rubicon.klm, p => ({ siteId: Number(p.siteId), zoneId: Number(p.zoneId) })) };
  if (has("openx")) b.openx = { enabled: true, params: { delDomain: A.openx.delDomain }, bySize: sizeMap(A.openx.klm, p => ({ unit: String(p.unit) })) };
  if (has("kargo")) b.kargo = { enabled: true, bySize: sizeMap(A.kargo.klm, p => ({ placementId: p.placementId })) };
  if (has("taboola")) b.taboola = { enabled: true, params: { publisherId: String(A.taboola.publisherId) }, bySize: sizeMap(A.taboola.klm, p => ({ tagId: p.tagId })) };
  if (has("teads")) b.teads = { enabled: true, bySize: sizeMap(A.teads.klm, p => ({ placementId: Number(p.placementId), pageId: Number(p.pageId) })) };
  if (has("adkernel")) b.adkernel = { enabled: true, params: { host: A.adkernel.host }, bySize: sizeMap(A.adkernel.klm, p => ({ zoneId: Number(p.zoneId) })) };
  if (has("inmobi")) b.inmobi = { enabled: true, bySize: sizeMap(A.inmobi.klm, p => ({ plc: String(p.plc) })) };
  if (has("jambojar")) b.jambojar = { enabled: true, bySize: sizeMap(A.jambojar.klm, p => ({ seat: p.seat, token: p.token })) };
  if (has("rediads")) {
    const rd = {};
    for (const r of A.rediads.klm_rx || []) rd[r.rx.SIZE] = { site: r.rx_config.site, account_id: r.rx_config.account_id };
    b.rediads = { enabled: true, bySize: rd };
  }
  const unknown = Object.keys(A).filter(k => !(k in b));
  if (unknown.length) console.warn("not converted (add by hand):", unknown.join(", "));
  return b;
}

const [, , webFile, wapFile, cfgPath] = process.argv;
if (!cfgPath) { console.error("usage: node tools/openwrap-convert.js <web pwt.js> <wap pwt.js> config/config.json"); process.exit(1); }
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const web = extract(webFile), wap = extract(wapFile);
console.log("web profile", web.pwt.pid, "v" + web.pwt.pdvid, "| wap profile", wap.pwt.pid, "v" + wap.pwt.pdvid);
const desk = cfg.profiles.find(p => p.name === "desktop"), wp = cfg.profiles.find(p => p.name === "wap");
// keep each partner's current on/off switch
const keep = (old, neu) => { for (const k in neu) if (old && old[k] && old[k].enabled === false) neu[k].enabled = false; return neu; };
desk.bidders = keep(desk.bidders, bidders(web.adapters, /^\/1039154\/MC_ENG_DESKTOP\//i));
wp.bidders = keep(wp.bidders, bidders(wap.adapters, /^\/1039154\/MC_ENG_PWA\//i));
cfg.storageAllowed = [...new Set([...Object.keys(desk.bidders), ...Object.keys(wp.bidders)])];
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
for (const p of [desk, wp]) console.log(p.name + ":", Object.entries(p.bidders).map(([k, v]) => k + "(" + Object.keys(v.bySize || v.byAdUnit || {}).length + ")").join(" "));
