# MCHB 1.0.0 – test report

## Automated tests (run, all passing)

`node test/wrapper.test.js` runs `src/wrapper.js` against simulated GPT, Prebid and A9 in Node. These tests check the wrapper's logic. They make **no** real bidder, GPT or GAM requests.

| # | What is checked | Result |
|---|---|---|
| 1 | `display()` calls are batched into one auction and one GAM call per batch; ad units are built correctly (PubMatic size slots, IX per ad unit with case-insensitive matching and one size each); disabled bidder skipped | pass |
| 2 | The page's `refresh()` goes through an auction | pass |
| 3 | Prebid never answers: the failsafe calls GAM once | pass |
| 4 | Wrapper loads after the page queued its GPT setup: `disableInitialLoad` still runs before `enableServices` | pass |
| 5 | A9 through OWT: batch waits for A9; A9-only batch; A9 already done; A9 never answers (failsafe) | pass |
| 6 | `MCHB_onLoad` is called once, also with `mchb_off`; OWT functions exist even when off | pass |
| 7 | Slot already in an auction is not auctioned twice; equal refresh options share a batch | pass |
| 8 | Slot destroyed during an auction is not refreshed | pass |
| 9 | Mock bids refused on production, allowed on localhost | pass |
| 10 | R2-01: one slot's ad unit fails to build → the rest are auctioned and the broken slot still reaches GAM | pass |
| 11 | R2-02: Prebid becomes ready after the failsafe → no outdated `requestBids` | pass |
| 12 | R2-03: Prebid did not finish → no `setTargetingForGPTAsync`, old `hb_*` cleared, `amzn*` and page keys kept; normal finish sets targeting | pass |
| 13 | R2-04: size mapping returns `[]` → no auction, no fallback to all sizes, slot still handed to GAM | pass |
| 14 | R2-05: Prebid throws while A9 is pending → waits for A9, no Prebid targeting | pass |
| 15 | Slot destroyed and recreated with the same id mid-auction → one auction, one GAM call, targeting on the live slot, no lock left | pass |
| 16 | A9 group never notified → released by timed expiry; repeated refreshes leave no locks | pass |
| 17 | GPT services never enabled → queue dropped after the wait limit with a warning; no endless polling | pass |
| 18 | R2-01: unexpected error while setting up an auction → one fallback GAM call | pass |

The panel's rollback button (all partners off) was also checked in headless Chrome, in demo mode.

## Not tested yet – needs staging or the live site

These need real bidders, GPT and GAM:

- Real bid requests per partner: IDs accepted, request count per slot, sizes and placements (PubMatic adSlot, Magnite zones, OpenX units, Kargo, the Jambojar/SmartHub alias, Rediads).
- GAM 360 header bidding trafficking: bidders detected under the `mcpbjs` global, bids competing, rendering, reporting.
- The page's real A9 code: timing, `setDisplayBids` before notify, late callbacks, background tabs.
- Real size mappings on desktop, tablet and mobile.
- Slot destroy/recreate behaviour on the actual templates.
- Rollback: all partners off → A9-only delivery confirmed in GAM.
- Latency on real devices and networks.
- Privacy/legal sign-off for the regions served and for storage and user syncs. This is a release dependency outside the code.

## Assumptions

- `requestBids` calls `bidsBackHandler(bids, timedOut, auctionId)`, and `setTargetingForGPTAsync(codes)` sets the latest auction's winners for those codes. Both are Prebid's documented behaviour, but should be confirmed on staging with 11.15.0.
- With header bidding trafficking, GAM reads bids from Prebid itself. Whether GAM also uses the `hb_*` keys, and how it treats a bid from an auction that finished after the failsafe, needs checking on staging.
