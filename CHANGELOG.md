# Changelog

## 1.0.0 – 22 Dec 2026
First production version.
- **Prebid:** 11.60.0 under the `mcpbjs` name, banner only.
- **Bidders:** 11 (PubMatic, Index Exchange, Magnite, OpenX, Kargo, Taboola, Teads, AdKernel, InMobi, Jambojar, Rediads), with the IDs taken from OpenWrap profiles 8278 (desktop) and 8300 (WAP).
- **Sizes:** 17 banner sizes for both desktop and WAP: the 12 homepage sizes plus 970x250, 160x600, 120x600, 320x480 and 320x100.
- **Amazon A9:** works through OpenWrap-compatible `OWT.registerExternalBidders` / `notifyExternalBiddingComplete`. Registrations are cleaned up once used and expire after 30 s.
- **GPT:** hooked before the page's `enableServices`. Slots from `display()` and `refresh()` are batched over 30 ms, and each batch goes to GAM in one request after the auction (keeps SRA, roadblocks and companion ads working).
- **Auction lock:** a slot already in a running auction is skipped. Slots destroyed during an auction are not refreshed.
- **Timing:** Prebid timeout 1200 ms, failsafe 2000 ms.
- **Mock bids:** only on `mockHosts`. `mchb_off` turns header bidding off for one page view.
- **Failure isolation** (round 2 review). If Prebid fails, A9 and GAM still deliver. If A9 fails, Prebid and GAM still deliver. If both fail, GAM still delivers.
  - A slot whose ad unit can't be built goes to GAM without header bidding. The rest of its batch is still auctioned.
  - Any error while setting up an auction, before the failsafe is armed, falls back to one GAM call for that batch, made exactly once.
  - If Prebid becomes ready only after the auction ended, no outdated auction is started.
  - `hb_*` targeting is set only when this auction's Prebid part completed. On failsafe or error, old `hb_*` keys are cleared and A9 (`amzn*`) and page keys are left alone.
  - A Prebid error while A9 is pending keeps waiting for A9. Each participant counts as finished only once.
  - An empty size mapping at the current viewport is respected: the slot gets no header bidding auction and no fallback to all sizes.
- **Same-id slots:** the lock is per element id. A slot destroyed and recreated with the same id during an auction is added to that auction's GAM call, and the targeting goes to the live slot.
- **A9 expiry:** groups never notified expire on a timer after 30 s and release anything waiting on them.
- **GPT wait:** the wait for GPT services is capped at 30 s, after which the queue is dropped with a console warning.
- **Panel rollback:** a new "All partners off (A9 only)" button.
- **Round 3 review:**
  - **Lazy-load pages:** if the page calls `disableInitialLoad()` itself, `display()` only registers the slot, and the page's own `refresh()` loads it. Pages that rely on GPT's initial load, like the Moneycontrol homepage, keep loading on `display()`. This can be forced with `config.displayLoads`.
  - **One size per request:** each slot now becomes one single-size Prebid ad unit per size. These "twin" units all share the slot's element id as code, so bidders get one size per request, size-level reporting is clean, and GAM header bidding still sees one code per slot.
  - **Non-HB slots:** slots with neither header bidding nor A9 only wait for the auction if the page uses SRA (`enableSingleRequest`). Otherwise they go to GAM at once. This can be forced with `config.holdNonHbSlots`.
  - **Consent:** TCF (`consentManagementTcf` + `tcfControl`) and GPP (`consentManagementGpp` + `gppControl_usnat` / `gppControl_usstates`) modules added, configured with 1 s timeouts and `defaultGdprScope: false`. If a consent platform is present, consent strings reach bidders and storage and user syncs are restricted. With no consent platform the auction is unaffected.
  - **Currency:** the currency module is added with `adServerCurrency: USD`. Bids in INR or any other currency are converted instead of being read as USD.
  - **More sizes:** 970x250, 160x600, 120x600, 320x480 and 320x100 added. Bidders hold IDs for these from OpenWrap, and they only matter where a page uses them.
  - **MCM paths:** ad unit paths like `/1039154,<child>/...` are treated as `/1039154/...` for matching.
  - **Prebid:** build moved from 11.15.0 to 11.60.0.
