# Date-page Direct PDF Download Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Download selected newspaper article PDFs from the date list without manually opening article pages.

**Architecture:** Keep the existing date-page queue. Resolve each article detail page in the background, select only the official PDF control, then navigate that official entry through a hidden named iframe created by the date page so the request remains page-native. Existing direct PDF URLs retain byte validation.

**Tech Stack:** Tampermonkey userscript, JavaScript, Node.js built-in test runner.

**Spec:** `docs/superpowers/specs/2026-11-19-date-page-direct-download-design.md`

## Global Constraints

- Do not bypass login, payment, CAPTCHA, quota, or access controls.
- Keep serial pacing, retries, naming, progress, and PDF signature validation.
- Do not open visible article tabs.
- Accept only HTTPS CNKI hosts and reject ad PDF URLs.
- This directory is not a Git repository, so there are no commit steps.

## Review Focus

- An ad PDF appearing before the official control must never win selection.
- A `bar/download/order` URL without a non-empty `id` must be rejected.
- The official download entry must be handed off by a `cnki.net` page navigation, not an extension-origin request.
- Existing direct issue/layout PDF behavior must remain unchanged.
- Login/payment/CAPTCHA responses must still stop the queue.

---

### Task 1: Select the official article PDF entry

**Files:**
- Modify: `tests/core.test.js`
- Modify: `cnki-newspaper-pdf.user.js`

**Interfaces:**
- Produces: `isExcludedArticlePdfUrl(url)`, `isOfficialArticleDownloadUrl(url)`, `selectArticlePdfCandidate(candidates)`.

- [x] Write failing tests for ad exclusion, exact `pdfDown` priority, missing-id rejection, and ad-only pages.
- [x] Run the focused tests and confirm they fail because the selector functions do not exist.
- [x] Implement the smallest pure candidate-selection functions and export them for Node tests.
- [x] Update `resolveArticlePdf()` to use the selected official candidate and return a mode/source descriptor.
- [x] Run the focused tests and the full suite.

### Task 2: Hand the official entry to the browser from the date page

**Files:**
- Modify: `tests/core.test.js`
- Modify: `cnki-newspaper-pdf.user.js`

**Interfaces:**
- Produces: `buildArticleDownloadResolution(candidate, articleUrl)`, `classifyNativeDownloadFrame(snapshot)`, and a page-native iframe handoff path.

- [x] Write failing tests for the page-native resolution descriptor and login/CAPTCHA/source-error frame classification.
- [x] Run the focused tests and confirm they fail for the missing functions.
- [x] Implement the pure descriptor and frame-classification functions.
- [x] Add frame-only startup reporting, a trusted parent message handler, and a hidden article-page iframe handoff for official entries.
- [x] Keep the existing verified request/save path for non-official direct PDF URLs.
- [x] Run focused and full tests.

### Task 3: Package and browser verification

**Files:**
- Modify: `cnki-newspaper-pdf.user.js`
- Modify: `package.json`
- Modify: `README.md`
- Update: user-facing files under the task `outputs/` directory.

**Interfaces:**
- Consumes: the official candidate and referer-aware request path from Tasks 1–2.

- [x] Bump the version and document date-page direct download plus the legal access boundary.
- [x] Run the full test suite and userscript syntax check.
- [ ] Install or inject the updated script in the current browser and test one selected article from the date page.
- [ ] Confirm no article tab is required, the saved file is a real PDF, and no ad PDF is selected.
- [x] Copy the verified script and package to the user-facing `outputs/` directory.
