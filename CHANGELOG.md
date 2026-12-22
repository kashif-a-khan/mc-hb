# Changelog

## 1.0.0 – 22 Dec 2026
First production version.
- **Prebid:** 11.15.0 under the `mcpbjs` name, banner only.
- **Bidders:** 11 (PubMatic, Index Exchange, Magnite, OpenX, Kargo, Taboola, Teads, AdKernel, InMobi, Jambojar, Rediads), with the IDs taken from OpenWrap profiles 8278 (desktop) and 8300 (WAP).
- **Sizes:** the 12 banner sizes from the homepage, for both desktop and WAP.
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
