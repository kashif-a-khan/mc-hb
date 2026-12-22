# Moneycontrol homepage – switching from OpenWrap to MCHB

Based on the homepage source as of 15 Dec 2026.

## What's on the page today

| What | Where | Keep? |
|---|---|---|
| **PubMatic OpenWrap** (Prebid-based wrapper): profile `8278` web / `8300` WAP, publisher `113941`. It loads `pwt.js`, and its `PWT.jsLoaded` callback loads GPT | head, "PubMatic OpenWrap Script" block | **Remove** – MCHB replaces it |
| `PWT.requestBids(...)` call after `googletag.enableServices()` | `define_dfp_slot()`, "OpenWrap code START/END" | **Remove** |
| **Amazon A9 / TAM** (`apstag`, pubID `779bdaf2-…`). Registers its slots with `OWT.registerExternalBidders` and calls `OWT.notifyExternalBiddingComplete` | `define_dfp_slot()`, "A9 Script" | **Keep unchanged** – MCHB provides the same `OWT` functions and waits for A9 the way OpenWrap did |
| GPT slot definitions, targeting, lazy load (`googletag.setConfig({lazyLoad})`), `display()` calls | everywhere | **Keep unchanged** – MCHB hooks `display()`/`refresh()` |
| andbeyond (`normal_dfp`, `prod-global-32339.js`) | `launch_dfp_ads()` | Already off (`is_andbeyond_script = false`) – leave it |
| Taboola | body | Content widget, not header bidding – leave it |

There is no Prebid of our own on the page yet, and no `disableInitialLoad` in page code: OpenWrap did that internally. MCHB now does it.

## Change 1 – replace the OpenWrap block

Remove everything from `/* PubMatic OpenWrap Script -> Start */` to `/* End <- PubMatic OpenWrap Script */`. That covers `var PWT = {}`, `profile_id`, `publisher_id`, the `pwt.js` loader, `loadGpt` and `setTimeout( loadGpt, 500 )`.

Put this in its place:

```js
/* MCHB header bidding -> Start */
var gptRan = false;
var loadGpt = function() {
	if( gptRan ) { return; }
	gptRan = true;
	var gads = document.createElement( 'script' );
	gads.async = true;
	gads.src = 'https://securepubads.g.doubleclick.net/tag/js/gpt.js';
	var node = document.getElementsByTagName( 'script' )[0];
	node.parentNode.insertBefore( gads, node );
};
window.MCHB_onLoad = loadGpt;	/* MCHB calls this once it has loaded, like PWT.jsLoaded */
(function() {
	var hb = document.createElement( 'script' );
	hb.async = true;
	hb.src = 'https://cdn.jsdelivr.net/gh/kashif-a-khan/mc-hb@main/dist/mchb.js';
	hb.onerror = loadGpt;	/* CDN down -> ads still load, without header bidding */
	var node = document.getElementsByTagName( 'script' )[0];
	node.parentNode.insertBefore( hb, node );
})();
setTimeout( loadGpt, 1500 );	/* Failsafe to call gpt */
/* End <- MCHB header bidding */
```

Notes:
- GPT now loads from `securepubads.g.doubleclick.net`, Google's current URL. The old `www.googletagservices.com` still redirects there.
- The failsafe is 1.5 s instead of 0.5 s, because the bundle is bigger than `pwt.js`. Ads for normal users start at least 1 s after the entitlement call anyway, so this adds no delay.
- If GPT does load before MCHB, nothing breaks: MCHB still hooks in as long as it arrives before `enableServices()`.

## Change 2 – remove the OpenWrap auction call

In `define_dfp_slot()`, after `googletag.enableServices();` and the ad-lite `display` loop, delete:

```js
/* OpenWrap code START here */
	if(typeof PWT.requestBids === 'function'){
		PWT.requestBids(
			PWT.generateConfForGPT(googletag.pubads().getSlots()),
			function(adUnitsArray) {
				PWT.addKeyValuePairsToGPTSlots(adUnitsArray);
				PWT.ow_BidsReceived = true;
				/* initAdserver(false); */
			}
		);
	}
	/* No need to handle "else" part as we have A9 wrapper on page */
/* OpenWrap code END here */
```

## Change 3 (recommended) – A9 block

The A9 code works as it is. Two small improvements:

```js
apstag.fetchBids({
	slots: slots_list,
	timeout: 1500	/* was 2e3 – keep it below MCHB's failsafe (2000 ms) */
}, function(bids) { ... unchanged ... });
```

```js
googletag.cmd.push( function() {
	if( window.OWT ) { notifyId = window.OWT.registerExternalBidders( register_external_bidders ); }
});
```

The `if( window.OWT )` guard stops a console error if MCHB ever fails to load.

## What happens after the change

1. MCHB loads, hooks GPT (`disableInitialLoad`), then loads GPT.
2. The page defines slots. A9 registers its slots via `OWT.registerExternalBidders` and starts `fetchBids`.
3. The page calls `display()`. MCHB batches the slots:
   - slots with any of the 12 configured banner sizes get a Prebid auction (728x90, 970x90, 990x90, 468x60, 300x250, 300x600, 336x280, 250x250, 300x300, 320x50, 300x50, 375x50);
   - slots that are only in A9's list (1x1, 210x70, 300x150 …) just wait for A9;
   - other slots in the same batch wait and go to GAM in the same request (keeps roadblocks / companion ads working);
   - a batch with no header bidding or A9 slots goes to GAM straight away.
4. When Prebid and A9 are both done (or after 2 s), MCHB sets the `hb_*` keys (A9 has already set its `amzn*` keys) and calls GAM, with all slots of the batch in one request, as OpenWrap did.

## GAM housekeeping after the switch

- **Old OpenWrap line items:** OpenWrap's line items (targeting `pwtecp` / `pwtpb` / `pwtsid`) stop matching once OpenWrap is removed. Pause them after the switch.
- **Header bidding trafficking:** OpenWrap is Prebid-based, so the *Bidders → Header bidding* tab may already list bidders from it. After the switch the bidders come from MCHB; check the same tab.
- **SSP IDs:** done. `config/config.json` holds the IDs from OpenWrap profiles 8278 (v38) and 8300 (v28). If PubMatic changes the profiles later, re-run `tools/openwrap-convert.js`.

## Rollback

Use the panel's **All partners off (A9 only)** button. It needs no page change, and A9 keeps working because MCHB still waits for it before calling GAM. See README → Rollback for the other options and why removing the script on its own weakens A9.
