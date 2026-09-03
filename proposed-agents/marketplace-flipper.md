# Marketplace Flipper Agent

Daily agent that scans Facebook Marketplace for underpriced items and alerts on resale opportunities.

## Goal

Find listings priced below market value in a target category, estimate profit margin, and either alert the user or send a low offer.

## Data Source Problem

Facebook has **no official Marketplace API**. The Graph API covers Pages, Groups, Ads, Events, and Instagram — but Marketplace is deliberately excluded.

### Options evaluated

| Option | Status |
|--------|--------|
| `kyleronayne/marketplace-api` (free, wraps GraphQL) | Dead — rate limited on every search call, stale `doc_id` values |
| Meta Content Library API | Academic researchers only, application required |
| ScrapeCreators | Paid, 100 free credits, clean JSON endpoints |
| SociaVault | Paid, location search / listing search / item detail |
| Apify Marketplace Scraper Actor | ~$2.60/1k listings, scheduled runs |
| Bright Data | Bulk delivery, higher volume |
| DIY Playwright + logged-in Chrome | Free, requires Chrome open, breaks on Meta frontend changes |

### Recommendation

**ScrapeCreators** for v1 (free tier to prototype). Switch to Apify or DIY Playwright if volume or cost demands it.

## Architecture

```
Daily routine (cron: 0 9 * * *)
  -> marketplace-flipper agent runs
    -> marketplace integration: search_marketplace(query, location)
    -> price-check integration: check_resale_value(title, category)
    -> agent evaluates margin, filters noise
    -> alerts via Telegram/ntfy with listing links + suggested offer
    -> (future) browser integration: auto-send offers via Messenger
```

### Integrations needed

1. **`facebook-marketplace.js`** — MCP server calling ScrapeCreators or SociaVault REST API. Tools: `search_marketplace`, `get_listing_details`.
2. **`price-check.js`** — MCP server for resale valuation. Could use eBay Browse API (sold listings), or a local pricing DB for known categories. Tools: `check_resale_value`, `get_price_history`.

### Agent config

- Category: user-defined (e.g. electronics, furniture, vehicles)
- Location: user-defined (city or zip)
- Budget ceiling: max purchase price to consider
- Margin threshold: minimum estimated profit to trigger alert
- Notification: Telegram or ntfy push

## Risks

- **Facebook account bans** — automated browsing or excessive messaging triggers enforcement. Mitigate with rate limiting and human-in-the-loop for offers.
- **Stale doc_ids / selectors** — free GraphQL wrappers and browser scrapers break on every Meta frontend change. Managed APIs absorb this cost.
- **Pricing accuracy** — bad resale estimates mean bad offers. Need category-specific knowledge or a reference data source.
- **Legal** — scraping publicly visible data has been upheld in US courts (hiQ v. LinkedIn), but violates Facebook ToS. Commercial use should get legal review.

## V1 Scope

- Alert-only (no auto-offer)
- Single category (user picks)
- Single location
- Daily scan, top N opportunities per run
- Telegram/ntfy notification with listing title, price, estimated value, margin, and direct link
