#!/usr/bin/env python3
"""
Create the MCHB Prebid order, line items and creative in Google Ad Manager.

  pip install googleads
  python create_line_items.py --dry-run                  # writes line_items.csv, touches nothing
  python create_line_items.py --yaml ~/googleads.yaml    # creates everything (order left as DRAFT)

The price buckets come from ../config/config.json, so GAM always matches
what Prebid sends in hb_pb. Line items are priced in USD (your network's
secondary currency); pass --currency INR only if you also switch Prebid to INR.

Re-running is safe: keys/values/advertiser/order/creative are reused when they
already exist, and line items whose names already exist in the order are skipped.
"""
import argparse
import csv
import json
import os
import sys
from decimal import Decimal, ROUND_FLOOR

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG = os.path.join(HERE, "..", "config", "config.json")
CREATIVE = os.path.join(HERE, "creative.html")

FREEFORM_KEYS = ["hb_adid", "hb_bidder", "hb_size", "hb_deal"]


def price_values(buckets):
    """Every hb_pb string Prebid can emit for these custom buckets (excluding 0.00)."""
    vals, lo = [], Decimal("0")
    for b in buckets:
        hi, inc = Decimal(str(b["max"])), Decimal(str(b["increment"]))
        v = lo
        while v <= hi:
            if v > 0:
                vals.append(v.quantize(Decimal("0.01"), rounding=ROUND_FLOOR))
            v += inc
        lo = hi
    out = sorted(set(vals))
    return ["%.2f" % v for v in out]


def chunks(seq, n):
    for i in range(0, len(seq), n):
        yield seq[i:i + n]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--yaml", default=os.path.expanduser("~/googleads.yaml"))
    ap.add_argument("--api-version", default=None, help="e.g. v202511; default = newest in your googleads lib")
    ap.add_argument("--advertiser", default="Prebid - MCHB")
    ap.add_argument("--order", default="MCHB Prebid - Banner")
    ap.add_argument("--ad-unit", action="append", default=None,
                    help="Ad unit NAME to target incl. children (repeatable). Default: MC_ENG_DESKTOP, MC_ENG_PWA")
    ap.add_argument("--currency", default="USD")
    ap.add_argument("--priority", type=int, default=12)
    ap.add_argument("--sizes", default="728x90,970x90,990x90,468x60,300x250,300x600,336x280,250x250,300x300,320x50,300x50,375x50")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    cfg = json.load(open(CONFIG))
    values = price_values(cfg["priceGranularity"]["buckets"])
    sizes = [tuple(int(x) for x in s.split("x")) for s in a.sizes.split(",")]
    ad_units = a.ad_unit or ["MC_ENG_DESKTOP", "MC_ENG_PWA"]
    names = ["%s %s" % ("HB", v) for v in values]

    print("%d line items (%s ... %s) in order '%s', %s, priority %d" %
          (len(values), values[0], values[-1], a.order, a.currency, a.priority))
    if len(values) > 450:
        sys.exit("GAM allows max 450 line items per order – reduce buckets or split orders.")

    if a.dry_run:
        path = os.path.join(HERE, "line_items.csv")
        with open(path, "w", newline="") as f:
            wr = csv.writer(f)
            wr.writerow(["line_item_name", "type", "priority", "rate", "currency", "hb_pb", "ad_units", "sizes"])
            for n, v in zip(names, values):
                wr.writerow([n, "PRICE_PRIORITY", a.priority, v, a.currency, v,
                             "|".join(ad_units), "|".join("%dx%d" % s for s in sizes)])
        print("wrote", path)
        return

    from googleads import ad_manager

    client = ad_manager.AdManagerClient.LoadFromStorage(a.yaml)
    ver = a.api_version or sorted(getattr(ad_manager, "_SUPPORTED_VERSIONS", []))[-1]
    print("API", ver)
    svc = lambda name: client.GetService(name, version=ver)

    def query(service, method, where, **binds):
        st = ad_manager.StatementBuilder(version=ver).Where(where)
        for k, v in binds.items():
            st.WithBindVariable(k, v)
        res, out = None, []
        while True:
            res = getattr(service, method)(st.ToStatement())
            rows = res["results"] if res and "results" in res else []
            out.extend(rows)
            if len(rows) < st.limit:
                return out
            st.offset += st.limit

    user_id = svc("UserService").getCurrentUser()["id"]
    inv = svc("InventoryService")
    cts = svc("CustomTargetingService")
    companies = svc("CompanyService")
    orders = svc("OrderService")
    lis = svc("LineItemService")
    creatives = svc("CreativeService")
    licas = svc("LineItemCreativeAssociationService")

    # ad units
    unit_ids = []
    for n in ad_units:
        rows = query(inv, "getAdUnitsByStatement", "name = :n", n=n)
        if not rows:
            sys.exit("ad unit not found: " + n)
        unit_ids.append(rows[0]["id"])
        print("ad unit", n, rows[0]["id"])

    # keys
    def ensure_key(name, kind):
        rows = query(cts, "getCustomTargetingKeysByStatement", "name = :n", n=name)
        if rows:
            return rows[0]["id"]
        k = cts.createCustomTargetingKeys([{"name": name, "displayName": name, "type": kind,
                                           "reportableType": "ON"}])[0]
        print("created key", name)
        return k["id"]

    pb_key = ensure_key("hb_pb", "PREDEFINED")
    # hb_bidder must be reportable for the panel's GAM report (Key-values dimension).
    # If it already existed, check in GAM: Inventory > Key-values > hb_bidder > "Report on values".
    for k in FREEFORM_KEYS:
        ensure_key(k, "FREEFORM")

    existing = {r["name"]: r["id"] for r in
                query(cts, "getCustomTargetingValuesByStatement", "customTargetingKeyId = :k", k=pb_key)}
    missing = [v for v in values if v not in existing]
    for part in chunks(missing, 200):
        for r in cts.createCustomTargetingValues(
                [{"customTargetingKeyId": pb_key, "name": v, "displayName": v, "matchType": "EXACT"} for v in part]):
            existing[r["name"]] = r["id"]
    print("hb_pb values ready (%d new)" % len(missing))

    # advertiser
    rows = query(companies, "getCompaniesByStatement", "name = :n", n=a.advertiser)
    adv_id = rows[0]["id"] if rows else companies.createCompanies(
        [{"name": a.advertiser, "type": "ADVERTISER"}])[0]["id"]

    # order
    rows = query(orders, "getOrdersByStatement", "name = :n", n=a.order)
    order_id = rows[0]["id"] if rows else orders.createOrders(
        [{"name": a.order, "advertiserId": adv_id, "traffickerId": user_id}])[0]["id"]
    print("order", order_id)

    # creative
    cname = "MCHB Prebid creative"
    rows = query(creatives, "getCreativesByStatement", "name = :n AND advertiserId = :a", n=cname, a=adv_id)
    if rows:
        creative_id = rows[0]["id"]
    else:
        creative_id = creatives.createCreatives([{
            "xsi_type": "ThirdPartyCreative",
            "name": cname,
            "advertiserId": adv_id,
            "size": {"width": 1, "height": 1},
            "snippet": open(CREATIVE).read(),
            "isSafeFrameCompatible": False,
        }])[0]["id"]
    print("creative", creative_id)

    # line items
    have = {r["name"] for r in query(lis, "getLineItemsByStatement", "orderId = :o", o=order_id)}
    todo = [(n, v) for n, v in zip(names, values) if n not in have]
    placeholders = [{"size": {"width": w, "height": h}} for w, h in sizes]
    created = []
    for part in chunks(todo, 50):
        batch = []
        for n, v in part:
            batch.append({
                "name": n,
                "orderId": order_id,
                "lineItemType": "PRICE_PRIORITY",
                "priority": a.priority,
                "costType": "CPM",
                "costPerUnit": {"currencyCode": a.currency, "microAmount": int(Decimal(v) * 1000000)},
                "primaryGoal": {"goalType": "NONE", "unitType": "IMPRESSIONS", "units": -1},
                "startDateTimeType": "IMMEDIATELY",
                "unlimitedEndDateTime": True,
                "creativeRotationType": "EVEN",
                "roadblockingType": "ONE_OR_MORE",
                "skipInventoryCheck": True,
                "creativePlaceholders": placeholders,
                "targeting": {
                    "inventoryTargeting": {
                        "targetedAdUnits": [{"adUnitId": u, "includeDescendants": True} for u in unit_ids]
                    },
                    "customTargeting": {
                        "xsi_type": "CustomCriteriaSet",
                        "logicalOperator": "AND",
                        "children": [{
                            "xsi_type": "CustomCriteria",
                            "keyId": pb_key,
                            "valueIds": [existing[v]],
                            "operator": "IS",
                        }],
                    },
                },
            })
        created.extend(lis.createLineItems(batch))
        print("line items created:", len(created), "/", len(todo))

    for part in chunks(created, 100):
        licas.createLineItemCreativeAssociations([{
            "lineItemId": li["id"],
            "creativeId": creative_id,
            "sizes": [{"width": w, "height": h} for w, h in sizes],
        } for li in part])
    print("done. Order %s is DRAFT – review in GAM, then approve it." % order_id)


if __name__ == "__main__":
    main()
