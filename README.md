# MCHB – Moneycontrol header bidding

Prebid.js 11 + a small wrapper for Moneycontrol web and WAP, using GAM for ad serving.
Display ads only (banner). The wrapper never adds video or native.

| Profile | GAM path prefix | Sizes |
|---|---|---|
| desktop | `/1039154/MC_ENG_DESKTOP/` | 728x90, 970x90, 990x90, 468x60, 300x250, 300x600, 336x280, 250x250, 300x300, 320x50, 300x50, 375x50 |
| wap | `/1039154/MC_ENG_PWA/` | same list |

Any slot under those paths gets an auction. Its auction only includes the sizes listed above. Every other slot goes straight to GAM.

## Files

```
config/config.json            all settings: timeouts, price buckets, bidders per profile + size
src/wrapper.js                hooks googletag.display()/refresh(), runs the auction, sets targeting
panel/index.html              standalone panel: partner on/off + timeout (via GitHub), per-partner stats from a GAM report CSV
build/modules.json            Prebid modules in the build
PAGE_CHANGES.md               what to remove/add on the Moneycontrol homepage (OpenWrap -> MCHB)
build/bundle.js               joins the Prebid build, the config and the wrapper into dist/mchb.js
.github/workflows/build.yml   builds dist/mchb.js on every push and publishes it via jsDelivr
gam/creative.html             the creative for the GAM line items (SafeFrame OFF)
gam/create_line_items.py      creates the order, 214 line items, key-values and the creative
gam/line_items.csv            dry-run output of the script, for review
test/index.html               test page (mock bids, targeting viewer, render without GAM)
test/wrapper.test.js          node tests for the wrapper logic
```

## 1. SSP IDs

`config/config.json` already holds the live IDs from the OpenWrap profiles: **8278** for desktop and **8300** for WAP, publisher 113941, as of 22 Dec 2026.

| Bidder | IDs | Keyed by |
|---|---|---|
| pubmatic | publisherId 113941, adSlot `WxH@WxH` | size (generated) |
| ix | siteId | **ad unit + size** (`byAdUnit`, 191 desktop / 356 WAP entries) |
| rubicon | accountId 19840, siteId 540968, zoneId | size |
| openx | delDomain moneycontrol-d.openx.net, unit | size |
| kargo | placementId | size |
| taboola | publisherId 2022164, tagId | size |
| teads | pageId 176506, placementId 191508 | size (300x250 only) |
| adkernel | host cpm.jambojar.com, zoneId | size |
| inmobi | plc | size |
| jambojar | seat, token (SmartHub adapter alias) | size |
| rediads | site / account_id 9009 | size |

How the IDs are applied:
- **Order of lookup:** for each slot size, the wrapper uses the bidder's `byAdUnit["<ad unit path>@WxH"]` entry first, then `bySize["WxH"]`. Matching ignores case, because GAM paths appear as both `MC_ENG_DESKTOP` and `MC_ENG_Desktop`.
- **Missing IDs:** if a bidder has no ID for a size, it doesn't bid on that size.
- **Sizes:** only the sizes in each profile's `sizes` list are auctioned. These are the same 12 banner sizes the homepage slots use under OpenWrap. Partners with IDs for other sizes (970x250, 160x600, 320x100…) bid on them as soon as you add them to `sizes`.
- **Partner on/off:** switch partners in the panel, or with `"enabled"` in `config.json`.
- **New partner:**
  1. Add its adapter to `build/modules.json`.
  2. Add a block for it in `config.json`.
  3. Add its code to `storageAllowed`.
  4. Add its ads.txt line.

To regenerate the bidder blocks from fresh OpenWrap profile files: `node tools/openwrap-convert.js <pwt-8278.js> <pwt-8300.js> config/config.json`.

## 2. Build and host

Push the repo to GitHub (e.g. `kashif-a-khan/mc-hb`). The Action then:
1. Builds Prebid 11.15.0 with global name `mcpbjs`.
2. Bundles it into `dist/mchb.js`.
3. Commits the bundle and tags `v<version>`.
4. Purges the jsDelivr cache.

URLs:
- Live site: `https://cdn.jsdelivr.net/gh/kashif-a-khan/mc-hb@main/dist/mchb.js`. Use `@main` so changes from the panel go live without editing the page. The Action purges jsDelivr after each build.
- Rollback: every build is also tagged, e.g. `@v1.0.4`. Point the page at an older tag to roll back instantly.

Local build instead (Node 20):
```
git clone --depth 1 --branch 11.15.0 https://github.com/prebid/Prebid.js.git prebid
cd prebid && npm pkg set globalVarName=mcpbjs && npm ci && npx gulp build --modules=../build/modules.json && cd ..
node build/bundle.js prebid/build/dist/prebid.js
```

## 3. Put it on the page

For the Moneycontrol homepage, see **PAGE_CHANGES.md**: the exact code that replaces OpenWrap. It loads GPT after MCHB, like `PWT.jsLoaded` did. Amazon A9 keeps working through the same `OWT` functions.

On a page without another wrapper, the minimum is:
```html
<script async src="https://cdn.jsdelivr.net/gh/kashif-a-khan/mc-hb@main/dist/mchb.js"></script>
```
It must be in place before the page calls `googletag.enableServices()`.

The wrapper:
- calls `disableInitialLoad()`. Its hook goes to the front of `googletag.cmd`, so it runs first even if the page queued its setup earlier;
- catches `googletag.display()` and every `pubads().refresh()` call;
- batches slots that arrive within 30 ms;
- runs Prebid for eligible slots and waits for external bidders registered via `OWT.registerExternalBidders` (Amazon A9);
- sets the `hb_*` keys and calls GAM.

If Prebid or A9 hangs, GAM is still called after `failsafeTimeout` (2 s).

**Failure principle:** if Prebid fails, A9 and GAM still deliver. If A9 fails, Prebid and GAM still deliver. If both fail, GAM still delivers. See `TEST_REPORT.md` for the tested failure paths.

Other behaviour:
- **When `display()` loads an ad:**
  - On pages that rely on GPT's initial load, like the Moneycontrol homepage, `display()` loads the ad.
  - On pages that call `disableInitialLoad()` themselves (lazy load), `display()` only registers the slot, and the page's own `refresh()` loads it.
  - To force either behaviour, set `config.displayLoads` to `true` or `false`.
- **One size per request:** each slot becomes one single-size Prebid ad unit per size. These "twin" units all share the slot's element id as code, so each bidder request carries exactly one size.
- **Slots without header bidding or A9:**
  - They go to GAM at once.
  - On pages using `enableSingleRequest` (SRA), they wait and go in the same request as the rest of the batch.
  - To force either behaviour, use `config.holdNonHbSlots`.
- **Consent:** TCF and GPP modules are built in (`prebidConfig.consentManagement`). They only act when a consent platform is on the page. Network18 still needs legal sign-off for the regions served, including India's DPDP Act.
- **Currency:** the currency module converts non-USD bids to USD.
- **One GAM request per batch:** all slots in a batch go to GAM together, including those without header bidding, so roadblocks and companion ads keep working.
- **No overlapping auctions:** a slot that is already in a running auction is skipped. The running auction refreshes it.
- **Removed slots:** slots destroyed during an auction are not refreshed.

Optional: set `window.MCHB_onLoad = loadGpt` before the script, and MCHB calls it once it has loaded.

## 4. GAM – header bidding trafficking (recommended, GAM 360)

No line items, no creative. GAM reads the Prebid bids from the page and lets each bid compete at its real price.

1. Put MCHB live on at least some traffic (step 3), so GAM can detect the bidders.
2. GAM → **Delivery → Bidders → Header bidding** → **Get started**.
3. Review each bidder GAM has detected:
   - **SafeFrame:** your choice. Header bidding trafficking renders the ad itself, so SafeFrame doesn't break it the way it breaks `creative.html`.
   - **Optimized Private Auction deals:** turn on if you have deals with that SSP.
   - **Child-directed requests:** leave off.
4. **Continue → Run Prebid on entire network → Finish.** Alternatively, choose **Run experiment** to try it on a share of traffic first.
5. New SSPs added to `config.json` later are detected automatically. Review them on the same tab.

Requirements, which MCHB meets:
- GPT must find the Prebid global object.
- `getEvents()` must work.
- Each Prebid ad unit must match a GPT slot. MCHB uses the slot's element ID.

Header bidding trafficking supports banner display only, which is what MCHB runs.

Check on staging that GAM detects bidders with the renamed global (`mcpbjs`). If it doesn't, change `prebidGlobal` in `config.json` and `PREBID_GLOBAL` in the workflow to `pbjs`, and rebuild.

### Fallback: Price Priority line items (any GAM edition)

Use this only if header bidding trafficking isn't available, or as a backup during an experiment:

```
pip install googleads
python gam/create_line_items.py --dry-run           # review gam/line_items.csv
python gam/create_line_items.py --yaml ~/googleads.yaml
```

The script creates:
- **Keys:** `hb_pb` (predefined, with all 214 values), and `hb_adid`, `hb_bidder`, `hb_size`, `hb_deal` (freeform, *report on values* on).
- **Advertiser and order:** advertiser *Prebid - MCHB*, order *MCHB Prebid - Banner*, left in **DRAFT**.
- **Line items:** 214 Price Priority line items, priority 12, in USD, targeting `MC_ENG_DESKTOP` and `MC_ENG_PWA` including their child units.
- **Creative:** one creative (`gam/creative.html`), SafeFrame **off**, attached to every line item.

When a header bidder is competing in an auction, GAM removes the matching Price Priority line items from it, so the two setups don't double count.

## 5. Test

- `node test/wrapper.test.js` tests the wrapper logic with no browser.
- Serve the repo root (`npx serve .`) and open `/test/index.html?mchb_debug=1&mchb_mock=1`:
  - every enabled bidder returns a mock $1.50 bid;
  - the panel shows the `hb_*` targeting on each slot;
  - "Render winning bid without GAM" checks that the creative renders.
- On the live site, add `?mchb_debug=1` for console logs or `?mchb_off=1` to turn header bidding off for that page view.
- Mock bids (`?mchb_mock=1`) only work on hosts listed in `config.json → mockHosts` (localhost and local files by default). Add your staging hostname there, e.g. `"*.stg.moneycontrol.com"`. On production the flag is ignored, so nobody can inject fake $1.50 bids into GAM. `MCHB.auctions` in the console shows the latest auctions and how long each took.

## 6. Panel

`panel/index.html` is a single page with no server. Open the file directly, or host it anywhere: your MC server or GitHub Pages.

**Settings.** Enter the repo (`kashif-a-khan/mc-hb`), the branch (`main`) and a GitHub fine-grained token. To make the token: GitHub → Settings → Developer settings → Fine-grained tokens. Give it access to **only the `mc-hb` repo**, with *Contents: Read and write*. The token is stored in that browser only, so use the panel on your own machine.

**Partners.** An on/off switch per partner for desktop and WAP, plus the auction timeout.
- *Save & publish* commits `config.json` straight to GitHub, e.g. `panel: disable openx (wap) -> v1.0.5 (Kashif)`.
- The Action rebuilds and purges jsDelivr, so the change is live in about 3–5 minutes.
- If someone else changed the config in the meantime, the save is refused and you're asked to reload.
- SSP IDs and other settings are still edited in `config.json`.

**Stats.** Drop in a CSV exported from a GAM report. It shows impressions, revenue in ₹ and $, eCPM, shares and CTR per partner, a Desktop/WAP filter and daily charts. Report setup:
1. Dimensions: **Date**, **Bidder**, and optionally **Ad unit (top level)** for the Desktop/WAP split.
2. Metrics: **Total impressions** and **Total CPM and CPC revenue** (optionally **Total clicks**).
3. Filter: **Demand channel = Header bidding**, then **Export → CSV**.

GAM shows bidders by name (PubMatic, Magnite, Index Exchange…). The panel maps those names to the Prebid codes.

If you use the line-item fallback, use dimension **Key-values** (`hb_bidder=…`) filtered to the MCHB order instead. The panel reads both kinds of report.

The SSP reports remain the billing source.

GAM only sees winning bids, so bids, bid rate and timeouts aren't in the panel. To spot-check them, open the site with `?mchb_debug=1` and look at the console, or run `mcpbjs.getBidResponses()`.

Demo: `panel/index.html?demo=1`.

## 7. Rollback

1. **A9 only, no page change.** In the panel, use **Partners → All partners off (A9 only) → Save & publish**. This is live in about 3–5 minutes. MCHB keeps controlling GPT and waits for A9 before calling GAM, so A9 keeps working exactly as now. To undo, switch the partners back on.
2. **Earlier MCHB build.** Point the page script at a tagged build, e.g. `.../mc-hb@v1.0.0/dist/mchb.js`, instead of `@main`.
3. **For one page view:** add `?mchb_off=1` (debugging only). MCHB then leaves GPT alone, so ads load without waiting for A9.
4. **Removing MCHB from the page.** The A9 code relies on MCHB to hold the first ad request and refresh after A9. Without MCHB, A9 bids arrive after the ads have already loaded. Only remove the script if the page goes back to its own A9 refresh code. The `if (window.OWT)` guard and the `loadGpt` failsafe in PAGE_CHANGES.md keep the page from breaking.
