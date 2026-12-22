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
