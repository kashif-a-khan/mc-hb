#!/usr/bin/env node
// Joins Prebid build + config + wrapper into dist/mchb.js
// usage: node build/bundle.js <path-to-prebid.js>
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const prebidPath = process.argv[2] || path.join(root, "dist", "prebid.js");
const cfg = JSON.parse(fs.readFileSync(path.join(root, "config", "config.json"), "utf8"));
const wrapper = fs.readFileSync(path.join(root, "src", "wrapper.js"), "utf8");
const prebid = fs.readFileSync(prebidPath, "utf8");

const out = [
  `/*! MCHB ${cfg.version} | built ${new Date().toISOString()} */`,
  `window.MCHB_CONFIG=window.MCHB_CONFIG||${JSON.stringify(cfg)};`,
  wrapper,
  prebid,
].join("\n");

fs.mkdirSync(path.join(root, "dist"), { recursive: true });
fs.writeFileSync(path.join(root, "dist", "mchb.js"), out);
console.log(`dist/mchb.js  ${(out.length / 1024).toFixed(1)} KB`);
