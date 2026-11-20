# CNKI Newspaper PDF Userscript Design

## Intent

Build an installable Tampermonkey userscript for CNKI newspaper date pages. It helps a user collect and download only PDF files that the current browser session can already access. It must not automate login, solve verification challenges, synthesize entitlement tokens, or bypass payment and access controls.

## Observed current behavior

- The newspaper index exposes central and local levels, then opens a newspaper detail page.
- A current detail page uses `#yearlist`, `.jcDate`, `#articleData`, and `table.tableStyle`. A selected date produces article rows with 题名、作者、版号、栏目、下载次数.
- The listing is paginated at 20 rows and its own public page code posts visible page parameters to `/knavi/newspapers/date/articles`.
- The inspected date page did not expose a verified whole-issue or layout-page PDF control. A row is therefore an article record even when several rows share one printed 版号.
- PDF download controls are expected on article detail pages. Historical/current selectors vary, so detection must combine explicit link labels with selector fallbacks.

## Goals

- Scan the selected date, including ordinary CNKI pagination when the current live parameters are available.
- Distinguish `整期`, `版面`, `文章`, and `未分类` solely from the PDF control's own label and local row context.
- Offer select-all, deselect-all, per-item download, batch download, pause/resume, cancel, bounded retries, conservative serial pacing, progress, and clear errors.
- Resolve an article's PDF link only by following its visible detail link and an explicit PDF control on that page.
- Validate HTTP status, final CNKI host, response type, size, and `%PDF-` signature before saving.
- Stop the queue on login, payment, CAPTCHA, quota, or access-denied responses.
- Produce deterministic, safe Chinese filenames and retain an original-link/manual path when automation is unavailable.
- Detect SPA/AJAX DOM replacement and tell the user when a rescan is needed.

## Non-goals and anti-goals

- No CAPTCHA solving, login automation, credential handling, WebVPN rewriting, mirror sites, token synthesis, paywall avoidance, or retry storms.
- No claim that multiple article PDFs form a whole issue.
- No automatic execution of opaque `javascript:` download controls.
- No scraping beyond the selected date or automatically turning pages in the UI; the same visible date-list endpoint may be read in the background only when its parameters are present in the page.
- No promise of compatibility with future CNKI changes or an authenticated PDF download that was not exercised during development.

## Approach

Three approaches were considered:

1. Click every existing control in the page. This is simple but cannot reliably report completion, is blocked by popup/download limits, and cannot distinguish a genuine PDF from a login page.
2. Reverse-engineer hidden download endpoints and construct URLs. This is brittle and conflicts with the access-control constraint.
3. **Chosen:** discover visible article/detail/PDF links, use the same ordinary date-pagination request as the live page when available, resolve one selected article at a time, validate returned bytes, then save the verified blob. This adds requests but preserves the site's normal access decisions and yields reliable errors.

## Architecture

- One self-contained `.user.js` file with a small CommonJS export branch for dependency-free Node tests.
- Pure helpers cover URL allow-listing, classification, response/access detection, retry parsing, and filename generation.
- DOM adapters use a current selector strategy, a historical/generic table-header strategy, and explicit-PDF-link fallback.
- A serial queue owns pause, cancel, active request/download handles, retry state, and host-wide delays.
- A Shadow DOM panel isolates styles and renders all scraped text escaped.
- Settings are limited to interval, retry count, Save As, and all-pages scanning. Signed URLs and scan results are kept in memory, not persisted.

## Compatibility and limits

- Automatic requests are restricted to HTTPS CNKI hosts. A university proxy or non-CNKI host is surfaced as manual-only unless the user deliberately adapts metadata and host checks.
- Parsed HTML with an opaque JavaScript-only PDF button is manual-only.
- Old Tampermonkey versions that cannot save a Blob fall back to a user-clicked temporary download link when possible.
- If current hidden date parameters are missing, the script scans only the currently rendered table and labels that compatibility mode.

